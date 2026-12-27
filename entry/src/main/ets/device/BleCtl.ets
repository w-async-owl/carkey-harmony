/*
 * ══════════════════════════════════════════════════════════════════════
 * BleCtl.ets —— 手机 ↔ ESP32 车钥匙 的 BLE 控制通道（鸿蒙版）
 * ──────────────────────────────────────────────────────────────────────
 * 对齐原 Android 实现（CarKeyBle.kt + CarKeyBleIo.kt），协议一字不改：
 *
 *   服务 4259C001-4155-544F-E0A9-E50E24DCCA9E
 *   特征 4259C002-4155-544F-E0A9-E50E24DCCA9E
 *
 *   写一条 ASCII 命令（Q:status / Q:config / Q:log / P:k=v&k=v / A:unlock …）
 *   → 读特征取响应：第一次回 "#<总长>\n" + 首片，之后写 "R<offset>" 再读
 *   → 单次最多 480 字节，offset 是**整包绝对偏移**（含 "#长度\n" 头）。
 *
 * 为什么要自己连一条 GATT 而不是靠系统 HID：
 *   车钥匙是蓝牙键盘（HID）。手机系统连着它时固件会停广播，
 *   所以「扫描找设备」在已连接状态下根本扫不到 —— 必须自己挂 GATT 客户端，
 *   再加一条 ACL 复用同一条链路（固件侧看到的仍是同一台手机）。
 *
 * 先决条件（很重要）：
 *   手机必须**先在系统设置里配对** CarKeyLink（它是键盘，系统会要配对码/确认）。
 *   固件只接受已加密链路：没配对 ⇒ 写入被静默丢弃 ⇒ 这里只能读到状态、写不进去。
 * ══════════════════════════════════════════════════════════════════════
 */
import { ble, constant, connection } from '@kit.ConnectivityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0C4B;
const TAG: string = 'CarKeyBle';

/** 与固件 blectl.h / hid_phone.cpp 必须一致 */
export const CFG_SVC: string = '4259C001-4155-544F-E0A9-E50E24DCCA9E';
export const CFG_CHR: string = '4259C002-4155-544F-E0A9-E50E24DCCA9E';

/** 键盘服务（车钥匙就是靠它被系统自动回连的） */
const HID_SVC: string = '00001812-0000-1000-8000-00805F9B34FB';
const TARGET_NAME: string = 'carkeylink';

const CHUNK: number = 480;
const POLL_MS: number = 800;
const RECONNECT_MS: number = 3000;
const SCAN_TIMEOUT_MS: number = 12000;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}
/** 给 Promise 套一个超时，避免 GATT 卡住把整条桥拖死 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve: (v: T) => void, reject: (e: Error) => void) => {
    let done: boolean = false;
    const timer: number = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error('timeout'));
      }
    }, ms);
    p.then((v: T) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(v);
      }
    }).catch((e: Error) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(e);
      }
    });
  });
}

export class BleCtl {
  /** UUID 归一化：去横线 + 小写，屏蔽各家格式差异 */
  static normUuid(u: string): string {
    return u.replace(/-/g, '').toLowerCase();
  }

  private static inst: BleCtl | null = null;

  static get(): BleCtl {
    if (BleCtl.inst === null) {
      BleCtl.inst = new BleCtl();
    }
    return BleCtl.inst;
  }

  private client: ble.GattClientDevice | null = null;
  private chr: ble.BLECharacteristic | null = null;
  /** 连接代次：每次 drop/connect 递增；旧链路的异步回调/服务发现回来时直接丢弃，
      避免旧连接的 DISCONNECTED / getServices 结果把新链路清空或写成 no-char。 */
  private connGen: number = 0;
  private scanning: boolean = false;
  private connected: boolean = false;
  private addr: string = '';
  private rssi: number = 0;
  private lastErr: string = '';
  /** 最近一次服务发现拿到的服务 UUID 列表（诊断用，未连上时为空） */
  svcDump: string = '';
  /** 最近一次 getServices 失败原因（诊断用，如 get:2900099 / get:timeout / svc-empty） */
  discErr: string = '';
  private lastStateAt: number = 0;
  private scanAt: number = 0;
  private eventsBound: boolean = false;
  private reconnectTimer: number = -1;
  private pollTimer: number = -1;
  private busy: boolean = false;
  /** 连续 GATT-busy 计数：鸿蒙的 GATT 只有一个操作槽，某次操作超时后
      栈里若一直挂着没完成，之后所有读写都会返回 2900011 —— 只能断链重连清掉。
      2026-12-12 真机日志：连续 90 秒每 3 秒一轮 "gatt busy (try 1..6)"，
      Q:status/Q:config 永远读不到，卡片整块空白。 */
  private wedge: number = 0;
  /** ★ 2026-12-13：OTA 期间"记地址直连"已试了几次（连续 2 次失败就退回扫描） */
  private directTries: number = 0;
  private resetN: number = 0;
  private resetAt: number = 0;
  private mtuNow: number = 23;
  /** OTA 期间暂停所有轮询，独占这条通道 */
  private pollsPaused: boolean = false;
  private lastJobAt: number = 0;

  /** 读回的状态文本 / 配置 JSON 缓存（给 UI 同步取用，避免桥里阻塞） */
  devState: string = '';
  devStateAt: number = 0;
  devConfig: string = '';
  devConfigAt: number = 0;

  isConnected(): boolean {
    return this.connected;
  }

  /** 链路 + 控制特征都就绪才算能读写 */
  isReady(): boolean {
    return this.connected && this.chr !== null && this.client !== null;
  }

  /** ★ 1.3.2：MTU 已到 517 不等于服务发现完成；等控制特征就绪再发 Q:log。 */
  async waitReady(timeoutMs: number): Promise<boolean> {
    const t0: number = Date.now();
    while (!this.isReady() && Date.now() - t0 < timeoutMs) {
      await sleep(200);
    }
    return this.isReady();
  }

  /**
   * 强制丢掉当前（可能是半死/已发现不到控制特征的）链路，重新走
   * 「系统配对设备直连 → 扫描 CarKeyLink」流程。
   * 2026-12-24：未配对恢复必须能扫到新随机地址，不能按旧 addr 直连；
   * 之前这里先 connectTo(旧 addr) 会在手机换随机地址后一直连旧地址。
   */
  async reconnectAndWait(timeoutMs: number): Promise<boolean> {
    this.stopScan();
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }
    this.dropClient();
    this.addr = '';
    this.lastErr = 'scan-recovery';
    await sleep(500);
    /* ★ 2026-12-24：恢复重连直接扫描 CarKeyLink，不再先走系统已配对列表。
       手机侧删配对后随机地址已变，旧配对列表可能残留旧地址，直连旧地址只会
       一直连不上；扫描按设备名找新地址。 */
    this.startScan();
    this.startPoll();
    return await this.waitReady(timeoutMs);
  }

  addrText(): string {
    return this.addr;
  }

  rssiValue(): number {
    return this.rssi;
  }

  mtuValue(): number {
    return this.mtuNow;
  }

  errText(): string {
    return this.lastErr;
  }

  stateAgeSec(): number {
    if (this.devStateAt <= 0) {
      return -1;
    }
    return Math.floor((Date.now() - this.devStateAt) / 1000);
  }

  /** App 起来时调一次：绑事件 + 尝试连接（连不上就扫描） */
  start(): void {
    this.bindEvents();
    if (this.connected || this.scanning) {
      return;
    }
    if (this.client !== null) {
      if (this.lastStateAt === 0 || Date.now() - this.lastStateAt > 3000) {
        this.dropClient();
      } else {
        return;
      }
    }
    if (false) {
      return;
    }
    /* ★ 2026-12-13：OTA 期间有已知地址就直连（不枚举配对、不扫广播）——
       扫一轮最长 12 秒，比直连慢一个数量级。 */
    if (this.pollsPaused && this.addr.length >= 17) {
      this.lastErr = 'direct';
      this.connectTo(this.addr);
      return;
    }
    // ★ 设备被系统 HID 连上后会**停广播**，扫描永远扫不到。
    //   所以先直连「已配对设备」里名字叫 CarKeyLink 的那台。
    if (this.tryPairedDevice()) {
      this.startPoll();
      return;
    }
    this.startScan();
    this.startPoll();
  }

  /**
   * 手动指定的地址直连（系统配对列表拿不到设备时的兜底）。
   * 地址来自手机 设置→蓝牙→CarKeyLink 的详情页，或固件 DSTATUS 里的对端。
   */
  connectManual(addr: string): void {
    const a: string = addr.trim().toUpperCase();
    if (a.length < 17) {
      this.lastErr = 'bad-mac';
      return;
    }
    this.bindEvents();
    if (this.client !== null) {
      this.dropClient();
    }
    this.scanning = false;
    this.lastErr = 'manual';
    this.connectTo(a);
  }

  /** 给界面显示的诊断串（错误码 + 当前地址 + MTU） */
  diagText(): string {
    const e: string = this.lastErr.length > 0 ? this.lastErr : 'none';
    return e + ' | addr=' + (this.addr.length > 0 ? this.addr : '-') + ' | mtu=' + this.mtuNow +
      (this.svcDump.length > 0 ? ' | svc=' + this.svcDump : '') +
      (this.discErr.length > 0 ? ' | disc=' + this.discErr : '');
  }

  /** 系统蓝牙配对列表里是否已经有 CarKeyLink（用于配对窗口期间检测本机是否刚配对成功） */
  hasPairedTarget(): boolean {
    try {
      const addrs: string[] = connection.getPairedDevices();
      for (let i = 0; i < addrs.length; i++) {
        let nm: string = '';
        try {
          nm = connection.getRemoteDeviceName(addrs[i]);
        } catch (e) {
          nm = '';
        }
        const low: string = (nm === undefined || nm === null) ? '' : nm.toLowerCase();
        if (low === TARGET_NAME || low.indexOf('carkey') >= 0) {
          return true;
        }
      }
    } catch (e) {
      // 没有权限或蓝牙服务忙时按未配对处理
    }
    return false;
  }

  /** 从系统配对列表里找 CarKeyLink 直连（不走扫描） */
  private tryPairedDevice(): boolean {
    try {
      const addrs: string[] = connection.getPairedDevices();
      for (let i = 0; i < addrs.length; i++) {
        const a: string = addrs[i];
        let nm: string = '';
        try {
          nm = connection.getRemoteDeviceName(a);
        } catch (e) {
          nm = '';
        }
        const low: string = (nm === undefined || nm === null) ? '' : nm.toLowerCase();
        if (low === TARGET_NAME || low.indexOf('carkey') >= 0) {
          hilog.info(DOMAIN, TAG, 'paired hit %{public}s (%{public}s)', a, nm);
          this.lastErr = 'paired';
          this.connectTo(a);
          return true;
        }
      }
      hilog.info(DOMAIN, TAG, 'paired devices=%{public}d, no CarKeyLink', addrs.length);
    } catch (e) {
      const err = e as BusinessError;
      hilog.warn(DOMAIN, TAG, 'getPairedDevices failed %{public}d', err.code);
    }
    return false;
  }

  private bindEvents(): void {
    if (this.eventsBound) {
      return;
    }
    this.eventsBound = true;
    this.startLinkWatchdog();
    try {
      ble.on('BLEDeviceFind', (results: Array<ble.ScanResult>) => {
        this.onScanResults(results);
      });
    } catch (e) {
      const err = e as BusinessError;
      hilog.error(DOMAIN, TAG, 'ble.on failed %{public}d', err.code);
    }
  }

  /**
   * ★ 2026-12-13：断链看门狗（每 5 秒一拍，独立于 scheduleReconnect）。
   *
   * 真机 OTA 现场（1.92，B: 之后）：链路断了以后，`connectTo()` 既不回调
   * CONNECTED、也不抛错（孤儿连接），而恢复动作只挂在 scheduleReconnect 那个
   * **一次性** timer 上 —— 它 fire 过一次就再没人管了。于是 App 静坐 4 分钟，
   * 设备那边 30 秒收不到分片已经把 OTA 会话作废（最后 `E:` 回 `ERR:idle`）。
   *
   * 这里补一个独立的兜底：链路没连上、且 15 秒没有任何连接事件 → 丢掉客户端重来
   * （配对直连 → 不行就扫描）。OTA 期间同样生效，这正是最需要它的时刻。
   */
  private linkWD: number = -1;

  private startLinkWatchdog(): void {
    if (this.linkWD >= 0) {
      return;
    }
    this.linkWD = setInterval(() => {
      this.linkWatchdogTick();
    }, 5000);
  }

  private linkWatchdogTick(): void {
    if (this.connected) {
      return;
    }
    /* 既没有客户端也没在扫描：交给 start() 重新发起 */
    if (this.client === null) {
      if (!this.scanning && this.reconnectTimer < 0) {
        this.start();
      }
      return;
    }
    const age: number = Date.now() - this.lastStateAt;
    if (this.lastStateAt === 0 || age < 15000) {
      return;
    }
    hilog.warn(DOMAIN, TAG, 'orphan connect %{public}ds -> reset', Math.floor(age / 1000));
    this.lastErr = 'orphan-connect';
    this.dropClient();
    /* ★ 2026-12-13：OTA 期间别走 start()（会先枚举配对再扫广播），直接连已知地址。 */
    if (this.pollsPaused && this.addr.length >= 17) {
      this.connectTo(this.addr);
    } else {
      this.start();
    }
  }

  private onScanResults(results: Array<ble.ScanResult>): void {
    if (this.connected || this.client !== null) {
      return;
    }
    for (let i = 0; i < results.length; i++) {
      const r: ble.ScanResult = results[i];
      const nm: string = (r.deviceName === undefined || r.deviceName === null) ? '' : r.deviceName;
      const low: string = nm.toLowerCase();
      if (low === TARGET_NAME || low.indexOf('carkey') >= 0) {
        this.stopScan();
        this.connectTo(r.deviceId);
        break;
      }
    }
  }

  private startScan(): void {
    if (this.scanning || this.connected || this.client !== null) {
      return;
    }
    this.bindEvents();
    try {
      const filters: Array<ble.ScanFilter> = [{ serviceUuid: HID_SVC }];
      const opts: ble.ScanOptions = {
        dutyMode: ble.ScanDuty.SCAN_MODE_LOW_LATENCY,
        matchMode: ble.MatchMode.MATCH_MODE_AGGRESSIVE
      };
      ble.startBLEScan(filters, opts);
      this.scanning = true;
      this.scanAt = Date.now();
      this.lastErr = 'searching';
      hilog.info(DOMAIN, TAG, 'startBLEScan ok');
    } catch (e) {
      const err = e as BusinessError;
      this.lastErr = 'scan:' + err.code;
      hilog.error(DOMAIN, TAG, 'startBLEScan failed %{public}d %{public}s', err.code, err.message);
      this.scheduleReconnect(3000);
    }
    // 扫描超时：停下来，等下一轮（不无限占用射频）
    setTimeout(() => {
      if (this.scanning && Date.now() - this.scanAt >= SCAN_TIMEOUT_MS) {
        this.stopScan();
        this.lastErr = 'not-found';
        this.scheduleReconnect(5000);
      }
    }, SCAN_TIMEOUT_MS + 200);
  }

  private stopScan(): void {
    if (!this.scanning) {
      return;
    }
    this.scanning = false;
    try {
      ble.stopBLEScan();
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'stopBLEScan failed');
    }
  }

  private scheduleReconnect(ms: number): void {
    if (this.reconnectTimer >= 0) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1;
      if (this.connected || this.client !== null) {
        return;
      }
      // 20 秒没有任何连接事件：丢掉旧 client 重来（对齐 Android 的看门狗）
      if (this.lastStateAt > 0 && Date.now() - this.lastStateAt > 20000) {
        this.dropClient();
        this.lastErr = 'watchdog';
      }
      /* ★ 2026-12-13（真机：一次断链要等 30~100 秒才回连）：
         OTA 期间（pollsPaused）走**记地址直连**快路径 ——
         不枚举配对、不扫广播（扫一轮最长 12 秒），直接连上次那条链路的地址。
         连着失败两次再退回原来的"配对枚举 → 扫描"。 */
      if (this.pollsPaused && this.addr.length >= 17 && this.directTries < 2) {
        this.directTries++;
        this.lastErr = 'direct';
        hilog.info(DOMAIN, TAG, 'ota reconnect direct #%{public}d %{public}s',
          this.directTries, this.addr);
        this.connectTo(this.addr);
        return;
      }
      if (this.tryPairedDevice()) {
        return;
      }
      this.startScan();
    }, ms);
  }

  /**
   * 主动断链重连（带频率限制，避免设备真坏时反复重连耗电）。
   * ★ 2026-12-12：写超时 / GATT 槽卡死都走这里。
   */
  private recoverLink(why: string): void {
    const now: number = Date.now();
    if (this.resetN === 0 || now - this.resetAt > 60000) {
      this.resetN = 0;
      this.resetAt = now;
    }
    this.resetN++;
    /* ★ 2026-12-13：OTA 期间放宽自愈节流（3 → 12 次/分钟）——
       以前撞上 3 次上限就彻底不再重连，只能等看门狗，正好卡在升级中途。 */
    if (this.resetN > (this.pollsPaused ? 12 : 3)) {
      this.lastErr = 'wedge-loop';
      hilog.error(DOMAIN, TAG, 'link recovery loop (%{public}s), stop auto reset', why);
      return;
    }
    this.lastErr = 'reset#' + this.resetN;
    hilog.warn(DOMAIN, TAG, 'reconnect #%{public}d (%{public}s)', this.resetN, why);
    const addr: string = this.addr;
    this.dropClient();
    setTimeout(() => {
      if (addr.length >= 17) {
        this.connectTo(addr);
      } else {
        this.start();
      }
    }, 400);
  }

  /** 记一次 GATT 忙。连续太多次 = 栈里的操作槽卡死，断链重连才能清掉。 */
  private noteGattBusy(): void {
    /* ★★★ 2026-12-12（真机「OTA 第一片就断链」）：OTA 期间绝不能自愈重连。
       升级开头设备在擦 flash / 调连接参数，写会连续失败，18 次忙累计只要约 2 秒，
       于是 App 自己把链路断了 —— 表现就是「READY 之后 2 秒断开，再也回不来」。
       这里直接清零计数，把重试交给 FirmwareUpdater。 */
    if (this.pollsPaused) {
      this.wedge = 0;
      return;
    }
    this.wedge++;
    if (this.wedge < 18) {
      return;
    }
    this.wedge = 0;
    this.recoverLink('gatt-wedged');
  }

  private noteGattOk(): void {
    this.wedge = 0;
  }

  private dropClient(): void {
    this.connGen++;
    const c: ble.GattClientDevice | null = this.client;
    this.client = null;
    this.chr = null;
    this.svcDump = '';
    this.discErr = '';
    this.connected = false;
    this.mtuNow = 23;        /* ★ 必须清掉：否则下次连接会拿上一个链路的 MTU 当 "已协商" */
    if (c !== null) {
      try {
        c.disconnect();
      } catch (e) {
        hilog.warn(DOMAIN, TAG, 'disconnect failed');
      }
      try {
        c.close();
      } catch (e) {
        hilog.warn(DOMAIN, TAG, 'close failed');
      }
    }
  }

  private connectTo(deviceId: string): void {
    if (this.connected || this.client !== null) {
      return;
    }
    this.addr = deviceId;
    this.lastStateAt = Date.now();
    try {
      const c: ble.GattClientDevice = ble.createGattClientDevice(deviceId);
      this.client = c;
      const gen: number = ++this.connGen;
      c.on('BLEConnectionStateChange', (st: ble.BLEConnectionChangeState) => {
        if (gen !== this.connGen || this.client !== c) {
          return;      /* 旧链路的迟到事件，忽略 */
        }
        this.lastStateAt = Date.now();
        if (st.state === constant.ProfileConnectionState.STATE_CONNECTED) {
          this.connected = true;
          this.lastErr = '';
          /* ★ 1.3.6：discoverLater 不再因为 MTU/服务表问题主动断链重连，
             所以这里也不再有 discRetry 计数需要保留/清零。 */
          this.directTries = 0;
          this.mtuNow = 23;      /* 新链路：默认 MTU，等 BLEMtuChange 再更新 */
          this.addr = st.deviceId;
          hilog.info(DOMAIN, TAG, 'connected %{public}s', st.deviceId);
          this.discoverLater(gen);
          this.startPoll();
        } else if (st.state === constant.ProfileConnectionState.STATE_DISCONNECTED) {
          hilog.warn(DOMAIN, TAG, 'disconnected');
          this.connected = false;
          this.chr = null;
          this.client = null;
          this.lastErr = 'disconnected';
          /* ★ 2026-12-13：OTA 期间断链后**立刻**重连（0.6 秒）。
             以前一律等 3 秒 —— 而设备侧会话只有 120 秒窗口，每次断链的
             3 秒 + 重试阶梯最后会吃掉几十秒。断开后马上直连几乎总能成功
             （设备一直在广播），所以 OTA 用 0.6 秒、平时仍用 3 秒。 */
          this.scheduleReconnect(this.pollsPaused ? 600 : RECONNECT_MS);
        }
      });
      c.connect();
      hilog.info(DOMAIN, TAG, 'connecting %{public}s', deviceId);
    } catch (e) {
      const err = e as BusinessError;
      this.lastErr = 'conn:' + err.code;
      hilog.error(DOMAIN, TAG, 'connect failed %{public}d', err.code);
      this.client = null;
      this.scheduleReconnect(3000);
    }
  }

  /** 谈一次 MTU：成功就等事件落地，失败（1.5 秒没动静）就放弃，不再阻塞 */
  private async tryMtu(c: ble.GattClientDevice): Promise<void> {
    if (this.mtuNow > 23) {
      return;
    }
    try {
      c.setBLEMtuSize(517);
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'setBLEMtuSize not supported');
      return;
    }
    const t0: number = Date.now();
    while (this.mtuNow <= 23 && Date.now() - t0 < 1500) {
      await sleep(100);
    }
  }

  private async discoverLater(gen: number): Promise<void> {
    // 服务发现要等链路稳定，错开一拍（固件也是一连上就被系统 HID 抢事件）
    await sleep(800);
    const c: ble.GattClientDevice | null = this.client;
    if (gen !== this.connGen || c === null || !this.connected) {
      return;
    }
    try {
      c.on('BLEMtuChange', (mtu: number) => {
        if (gen !== this.connGen || this.client !== c) return;
        this.mtuNow = mtu;
        hilog.info(DOMAIN, TAG, 'MTU -> %{public}d', mtu);
      });
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'BLEMtuChange not supported');
    }
    /* ★★★ 1.3.6（真机：关掉 App 系统 HID 才正常）：
       **MTU 23 / 服务表为空都不再主动断链重连。**
       之前这两处 dropClient 会把手机系统 HID 那条 ACL 一起断掉，固件日志只看到
       `phone gone ... r=0x13`，手机系统里就是「已配对但无法连接」。
       固件 2.2.10 起 Q:log 在 MTU<100 时只回最新 6KB，MTU 23 也能用；服务表
       发现失败先**在当前连接上多等几轮**，不踢链。只有用户手动点「连接设备」
       或 GATT 真的卡死（noteGattBusy/recoverLink）才允许重连。 */
    /* ★★★ 2026-12-24（真机：删配对后 mtu=517、svc=∅、err=notready）：
       HarmonyOS BLE 文档明确要求 **连接成功后 getServices() 必须优先调用**，
       服务发现完成后才能做特征值/描述符操作。原来这里先 setBLEMtuSize(517) 再
       getServices，GATT 唯一操作槽被 MTU 协商占住，删配对后的新链路服务发现
       拿不到任何服务（旧配对链路因为有系统缓存才侥幸能用）。现在先做服务发现，
       找到控制特征后再协商 MTU 和高速参数。 */
    let names: string = '';
    let found: ble.BLECharacteristic | null = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (gen !== this.connGen || this.client !== c || !this.connected) return;
      try {
        const services: Array<ble.GattService> = await withTimeout<Array<ble.GattService>>(c.getServices(), 8000);
        if (gen !== this.connGen || this.client !== c || !this.connected) return;
        const list: Array<string> = [];
        found = null;
        for (let i = 0; i < services.length; i++) {
          const svc: ble.GattService = services[i];
          list.push(svc.serviceUuid);
          if (BleCtl.normUuid(svc.serviceUuid) !== BleCtl.normUuid(CFG_SVC)) {
            continue;
          }
          for (let k = 0; k < svc.characteristics.length; k++) {
            const ch: ble.BLECharacteristic = svc.characteristics[k];
            if (BleCtl.normUuid(ch.characteristicUuid) === BleCtl.normUuid(CFG_CHR)) {
              found = ch;
              break;
            }
          }
        }
        names = list.join(' | ');
        this.svcDump = names;
        this.discErr = services.length === 0 ? 'svc-empty' : '';
        if (found !== null) {
          /* 服务发现已完成，现在才做 MTU 协商；等 MTU 落定后再标记 chr 就绪，
             避免上层请求和 tryMtu 抢同一个 GATT 操作槽。 */
          await this.tryMtu(c);
          if (gen !== this.connGen || this.client !== c || !this.connected) return;
          this.chr = found;
          await sleep(300);
          if (gen !== this.connGen || this.client !== c) return;
          hilog.info(DOMAIN, TAG, 'control channel ready (mtu=%{public}d)', this.mtuNow);
          this.requestHighSpeedParams();
          return;
        }
      } catch (e) {
        if (gen !== this.connGen || this.client !== c) return;
        const er = e as BusinessError;
        this.discErr = (er.code !== undefined && er.code !== null)
          ? ('get:' + er.code.toString()) : ('get:' + (er.message ? er.message : 'timeout'));
        hilog.warn(DOMAIN, TAG, 'getServices attempt %{public}d failed: %{public}s', attempt, this.discErr);
      }
      await sleep(attempt < 3 ? 700 : 1200);
    }
    if (gen !== this.connGen || this.client !== c) return;
    this.svcDump = names;
    /* ★ 服务表始终拿不到：保留连接，不再自动踢链。
       界面显示 no-char，用户可手动点「连接设备」重试。 */
    this.lastErr = 'no-char' + (this.discErr.length > 0 ? ('(' + this.discErr + ')') : '');
    hilog.warn(DOMAIN, TAG, 'service discovery failed, keep link');
  }

  private startPoll(): void {
    if (this.pollTimer >= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.pollOnce();
    }, POLL_MS);
  }

  private pollOnce(): void {
    if (!this.connected || this.busy || this.pollsPaused) {
      return;
    }
    /* ★ 不再调 getRssiValue()：它会占掉 GATT 唯一那个操作槽，
       于是写入永远拿到 2900011「操作忙」。在场判定用的是 HID 链路，
       根本不需要 RSSI（固件 v1.56 起也不再用信号值判定）。 */
    // 每 3 秒拉一次设备判定状态（与 Android 同节拍）
    if (Date.now() - this.devStateAt > 3000 && Date.now() - this.lastJobAt > 1500) {
      this.refreshState();
    }  }

  /** OTA 期间暂停轮询（否则 Q:status 会和 500 字节的分片抢同一条通道） */
  setPollsPaused(on: boolean): void {
    this.pollsPaused = on;
    hilog.info(DOMAIN, TAG, 'polls paused=%{public}d', on ? 1 : 0);
  }

  /**
   * ★ 2026-12-14：当前是不是 OTA 独占期。
   * 后台任务（设备日志同步、CAN 轮询…）必须据此让路 —— `Q:log` 一次要读 ~10KB、
   * 几十片，和 OTA 的 500 字节分片抢同一条 GATT，实测能把升级拖到 2~4 KB/s
   * 并且引起断链（断链又会丢分片 → ERR:short）。
   */
  isOtaActive(): boolean {
    return this.pollsPaused;
  }

  /** OTA 分片：直接写裸字节（0x01|seq|data），不带文本封装 */
  async writeBinary(data: Uint8Array): Promise<boolean> {
    return this.writeRaw(data);
  }

  /** 最近一次失败的原因（'busy#2' / 'wr-timeout' / 'write:2900016/wr:2900099 mtu=517'） */
  lastErrText(): string {
    return this.lastErr.length > 0 ? this.lastErr : 'unknown';
  }

  /** 拉一次 Q:status 并缓存（不参与任何判定，只给人和诊断看） */
  refreshState(): void {
    if (this.busy || !this.connected || this.pollsPaused) {
      return;
    }
    this.lastJobAt = Date.now();
    this.request('Q:status').then((s: string | null) => {
      if (s !== null && s.length > 0) {
        this.devState = s;
        this.devStateAt = Date.now();
      }
    }).catch((e: Error) => {
      hilog.debug(DOMAIN, TAG, 'Q:status failed');
    });
  }

  private ready(): boolean {
    return this.connected && this.chr !== null && this.client !== null;
  }

  /**
   * ★ 用**服务发现返回的那个特征的 UUID 原串**现造一个带值对象。
   *   不能用 CFG_SVC/CFG_CHR 常量（大小写/格式与栈里登记的未必一致，
   *   对不上时鸿蒙会静默丢弃这次写 —— 表现就是"发送 N 字节但设备收不到"）。
   */
  private charFromDiscovered(value: ArrayBuffer): ble.BLECharacteristic {
    const d: ble.BLECharacteristic | null = this.chr;
    if (d === null) {
      return this.makeChar(value);
    }
    const ch: ble.BLECharacteristic = {
      serviceUuid: d.serviceUuid,
      characteristicUuid: d.characteristicUuid,
      characteristicValue: value,
      descriptors: d.descriptors
    };
    return ch;
  }

  private makeChar(value: ArrayBuffer): ble.BLECharacteristic {
    const ch: ble.BLECharacteristic = {
      serviceUuid: CFG_SVC,
      characteristicUuid: CFG_CHR,
      characteristicValue: value,
      descriptors: []
    };
    return ch;
  }

  private encode(s: string): ArrayBuffer {
    const enc: util.TextEncoder = new util.TextEncoder();
    const u: Uint8Array = enc.encodeInto(s);
    const out: Uint8Array = new Uint8Array(u.length);
    out.set(u);
    return out.buffer;
  }

  async writeRaw(data: Uint8Array): Promise<boolean> {
    const c: ble.GattClientDevice | null = this.client;
    /* ★ 2026-12-13（真机 OTA「传了 155 秒，设备一个字节都没收到」）：
       断链重连后 `connected` 会先变 true，**服务发现还没做完、chr 还是 null**。
       这段时间的写会走 makeChar() 的常量 UUID 发出去 —— 平台照样回"成功"，
       但对端根本收不到（特征句柄对不上）。OTA 就变成往真空里灌 1MB。
       所以这里要求 chr 就绪，不满足就当写失败，让上层继续等。 */
    if (c === null || !this.connected || this.chr === null) {
      this.lastErr = (c === null || !this.connected) ? 'notready' : 'no-char';
      return false;
    }
    const copy: Uint8Array = new Uint8Array(data.length);
    copy.set(data);
    const ab: ArrayBuffer = copy.buffer as ArrayBuffer;
    /* 2900011 = "上一个 GATT 操作还没完成"。刚做完服务发现/MTU 协商时
       队列常是满的，直接写必被拒 —— 退避重试，忙就等，别换类型先。 */
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        /* ★★ 必须**每次新建**一个特征对象来写。
           直接改服务发现返回对象上的 characteristicValue，在 ArkTS 里可能
           静默无效 —— 结果就是发出去一个 **0 字节**的写，
           固件 bctlOnWrite 第一句 `if (!n) return;` 直接丢弃，
           于是"链路就绪、所有命令都没回音、写入计数恒为 0"。
           这是鸿蒙文档给出的标准用法：字面量对象 + characteristicValue。 */
        await withTimeout<void>(c.writeCharacteristicValue(this.charFromDiscovered(ab),
          ble.GattWriteType.WRITE), 3000);
        this.lastErr = '';
        this.noteGattOk();
        return true;
      } catch (e) {
        const err = e as BusinessError;
        if (err.code === undefined || err.code === null) {
          /* ★★★ 2026-12-12（第三次真机定位，11:17）：
             写超时 = **对端没回 ACK**，几乎总是「手机以为连着、设备那头已经断了」
             这种半死链路（设备重启/被车机抢走/省电）。
             以前在这里再等 6 秒重试一次，结果一次刷新要 20 秒、还是失败。
             现在：一超时立刻断链重连，让上层的那次重试落在新链路上。
             代价是单次请求约 3 秒就返回，不会再把 20 秒耗光。 */
          this.lastErr = 'wr-timeout';
          if (this.pollsPaused) {
            /* ★ OTA 期间不自动重连：重连会打断正在进行的升级会话，
               交给 FirmwareUpdater 等链路恢复后从同一偏移重试。 */
            hilog.warn(DOMAIN, TAG, 'write timeout during ota (no reconnect)');
            return false;
          }
          hilog.warn(DOMAIN, TAG, 'write timeout (peer silent) -> reconnect');
          this.recoverLink('wr-timeout');
          return false;
        }
        if (err.code === 2900011) {
          this.lastErr = 'busy#' + attempt;
          this.noteGattBusy();
          hilog.info(DOMAIN, TAG, 'gatt busy, wait 400ms (try %{public}d)', attempt + 1);
          await sleep(400);
          continue;
        }
        // 带响应写被拒 —— 退回无响应写再试一次（有的机型只认这种）
        const c2: ble.GattClientDevice | null = this.client;
        if (c2 === null) {
          return false;
        }
        try {
          await withTimeout<void>(c2.writeCharacteristicValue(this.charFromDiscovered(ab),
            ble.GattWriteType.WRITE_NO_RESPONSE), 3000);
          this.lastErr = '';
          this.noteGattOk();
          return true;
        } catch (e2) {
          const err2 = e2 as BusinessError;
          this.lastErr = 'write:' + err2.code + '/wr:' + err.code + ' mtu=' + this.mtuNow;
          hilog.warn(DOMAIN, TAG, 'write failed code1=%{public}d code2=%{public}d',
            err.code, err2.code);
          this.noteGattBusy();
          if (err2.code === 2900011) {
            await sleep(400);
            continue;
          }
          return false;
        }
      }
    }
    return false;
  }

  /**
   * ★ 2026-12-13：OTA 专用「无响应写」（Write Without Response）。
   *
   * 普通命令继续用带响应写（writeRaw）—— 它们需要可靠。
   * OTA 分片用这个：不等 ATT 应答，单帧 500 字节可以连着灌，吞吐从
   * 3~8 KB/s 提到几十 KB/s（固件特征已加 PROPERTY_WRITE_NR）。
   *
   * ⚠ 返回 true 只代表「本地协议栈已收下」，**不代表设备收到了**。
   *   丢包是静默的，必须靠 FirmwareUpdater 里 otaWr 对账来兜底。
   */
  async writeRawOta(data: Uint8Array): Promise<boolean> {
    const c: ble.GattClientDevice | null = this.client;
    if (c === null || !this.connected || this.chr === null) {
      /* ★ 2026-12-14：这里必须留原因。OTA 探测帧打在这个空窗里时，
         以前 lastErr 还停在上一次重连的 'direct'，界面上看起来像
         「设备拒了无响应写」，其实是「链路还没就绪」—— 两个完全不同的结论。 */
      this.lastErr = (c === null || !this.connected) ? 'notready' : 'no-char';
      return false;
    }
    const copy: Uint8Array = new Uint8Array(data.length);
    copy.set(data);
    const ab: ArrayBuffer = copy.buffer as ArrayBuffer;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await withTimeout<void>(c.writeCharacteristicValue(this.charFromDiscovered(ab),
          ble.GattWriteType.WRITE_NO_RESPONSE), 3000);
        this.noteGattOk();
        return true;
      } catch (e) {
        const err = e as BusinessError;
        /* 2900011 = 上一个 GATT 操作还没完成（发送太快被拒）—— 等一下再来。
           这正是"天然背压"：无响应写并不无限快，控制器缓冲满了就拒。 */
        if (err.code === 2900011) {
          this.lastErr = 'wnr-busy#' + attempt;
          await sleep(30);
          continue;
        }
        this.lastErr = 'wnr:' + (err.code === undefined || err.code === null ? 'x' : err.code);
        return false;
      }
    }
    return false;
  }

  /**
   * ★ 2026-12-13：请求高速参数（尽力而为，失败不影响功能）。
   *
   * HarmonyOS 的 `ConnectionParam` 是**枚举**（LOW_POWER / BALANCED / HIGH），
   * 不是可以传具体间隔的结构体 —— 具体值由系统蓝牙栈决定，只能选档位。
   * 2M PHY 是 API 23+ 的 `setPhy`，老机型会抛，catch 掉即可。
   */
  private async requestHighSpeedParams(): Promise<void> {
    const c: ble.GattClientDevice | null = this.client;
    if (c === null) {
      return;
    }
    try {
      await c.updateConnectionParam(ble.ConnectionParam.HIGH);
      hilog.info(DOMAIN, TAG, 'conn param -> HIGH');
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'updateConnectionParam failed');
    }
    try {
      const phy: ble.PhyValue = {
        txPhy: ble.BlePhy.BLE_PHY_2M,
        rxPhy: ble.BlePhy.BLE_PHY_2M
      };
      await c.setPhy(phy);
      hilog.info(DOMAIN, TAG, 'phy -> 2M requested');
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'setPhy failed (老机型不支持)');
    }
  }

  /**
   * ★ 2026-12-13（真机：「这次 OTA mtu23 太小，自动就拒绝了」）：
   * OTA 前把 MTU 谈上去 —— 最多重连 3 次，每次等它协商。
   *
   * 为什么单独做：正常流程里 MTU 只在服务发现时谈一次（失败重连一次就放弃），
   * 但 OTA 必须有大 MTU（23 时一帧只有 15 字节，1MB 要 7 万帧）。
   * 新链路几乎总能谈到 517，所以"多连几次"比"直接拒绝"划算得多。
   */
  async ensureOtaMtu(minMtu: number): Promise<boolean> {
    if (this.mtuNow >= minMtu) {
      return true;
    }
    for (let i = 0; i < 3; i++) {
      const a: string = this.addr;
      hilog.warn(DOMAIN, TAG, 'mtu %{public}d < %{public}d -> reconnect #%{public}d',
        this.mtuNow, minMtu, i + 1);
      this.dropClient();
      await sleep(500 + i * 500);
      if (a.length >= 17) {
        this.connectTo(a);
      } else {
        this.start();
      }
      const t0: number = Date.now();
      while (Date.now() - t0 < 7000) {
        await sleep(200);
        if (this.mtuNow >= minMtu) {
          return true;
        }
      }
    }
    return this.mtuNow >= minMtu;
  }

  async readRaw(): Promise<Uint8Array | null> {
    const c: ble.GattClientDevice | null = this.client;
    if (c === null || !this.connected || this.chr === null) {
      return null;
    }
    try {
      const res: ble.BLECharacteristic =
        await withTimeout<ble.BLECharacteristic>(c.readCharacteristicValue(this.chr), 3000);
      const buf: ArrayBuffer = res.characteristicValue;
      this.noteGattOk();
      if (buf === null || buf.byteLength === 0) {
        return new Uint8Array(0);
      }
      return new Uint8Array(buf.slice(0));
    } catch (e) {
      /* 读超时/被拒同样说明操作槽可能卡住 —— 计入 wedge，连续多次就重连 */
      this.noteGattBusy();
      return null;
    }
  }

  /**
   * 写命令 + 分片读回完整响应（排队执行，永不因为"忙"被丢掉）。
   * 返回 null = 链路/分片失败（调用方按需重试）。
   *
   * ★★★ 2026-12-12（第二次，真机「有时未读到配置（点刷新）」）：
   *   以前是「忙就等 1.5 秒，等不到直接 return null」。而钥匙页里同时有三个
   *   东西在抢这条 GATT 通道：
   *     · BleCtl 自己的 Q:status 轮询（约 3 秒一次）
   *     · 钥匙页的 Q:canstat 轮询（3 秒一次）
   *     · 界面刷新（Q:status + Q:config，一条要分好几片读）
   *   三者一撞，等 1.5 秒还不够，被挤掉的那条就返回 null ——
   *   界面于是显示「未读到配置（点刷新）」，其实点一下就好。
   *   现在改成**真正的 FIFO 队列**：所有请求排队执行，谁都不会被丢。
   */
  private lockTail: Promise<void> = Promise.resolve();

  async request(cmd: string): Promise<string | null> {
    if (!this.ready()) {
      /* ★ 2026-12-13：链路没就绪时**必须**留一条原因。
         以前直接 return null、lastErr 保持空 ⇒ 上层显示「没回音（unknown）」，
         真机上完全看不出是"链路断了"还是"设备没答"。 */
      this.lastErr = 'notready';
      return null;
    }
    let release: () => void = () => {};
    const gate: Promise<void> = new Promise<void>((resolve: () => void) => {
      release = resolve;
    });
    const prev: Promise<void> = this.lockTail;
    this.lockTail = gate;
    try {
      await prev;            /* 等前面的请求跑完 */
    } catch (e) {
      /* 前一个失败也要继续 */
    }
    try {
      return await this.requestInner(cmd);
    } finally {
      release();
    }
  }

  private async requestInner(cmd: string): Promise<string | null> {
    if (!this.ready()) {
      return null;
    }
    this.busy = true;
    try {
      const ok: boolean = await this.writeRaw(new Uint8Array(this.encode(cmd)));
      if (!ok) {
        return null;
      }
      await sleep(200);

      let head: Uint8Array | null = null;
      let headStr: string = '';
      /* ★★★ 2026-12-12（「有时未读到配置」的真因之一）：
         固件收到命令后，要等它的主循环 bctlLoop() 跑一拍才会生成响应
         （respCommit 里才把 g_respOff 归零）。这期间读特征只能读到
         **上一条响应读完之后剩下的 0 字节**。
         设备主循环偶尔被车机链路 / NVS 写 / CAN 处理占住 —— 所以要耐心等。
         MTU 降回 23 后每次读只有 ~20 字节，第一次读可能正好切在头部中间，
         这里给足 1.7 秒（14×120ms）。 */
      for (let i = 0; i < 14; i++) {
        head = await this.readRaw();
        headStr = head === null ? '' : util.TextDecoder.create('utf-8').decodeToString(head);
        if (headStr.startsWith('#')) {
          break;
        }
        head = null;
        await sleep(120);
      }
      if (head === null) {
        return null;
      }
      const nl: number = headStr.indexOf('\n');
      if (nl <= 1) {
        return null;
      }
      const total: number = Number.parseInt(headStr.substring(1, nl), 10);
      if (Number.isNaN(total) || total < 0) {
        return null;
      }

      const parts: Uint8Array[] = [];
      let got: number = 0;
      if (head.length > nl + 1) {
        const first: Uint8Array = head.slice(nl + 1);
        parts.push(first);
        got += first.length;
      }
      let absOff: number = head.length;
      let guard: number = 0;
      let resync: boolean = false;
      let failStreak: number = 0;
      /* ★ 2026-12-12：固件的读是**自动前进**的（bctlOnRead 里 g_respOff += k），
         所以正常情况下连续 read 就能拿完，不需要每片先写一条 R<off>。
         少了这一半的 GATT 操作，MTU 23 下也从 ~45 次操作降到 ~45 次读（原来 90 次）。
         只有读失败（返回空）时才用 R 重新对齐。 */
      while (got < total && guard < 400) {
        guard++;
        if (resync) {
          const w: boolean = await this.writeRaw(new Uint8Array(this.encode('R' + absOff.toString())));
          if (!w) {
            break;
          }
          await sleep(15);
          resync = false;
        }
        let part: Uint8Array | null = await this.readRaw();
        if (part === null || part.length === 0) {
          if (++failStreak >= 3) {
            break;
          }
          resync = true;
          await sleep(30);
          continue;
        }
        failStreak = 0;
        parts.push(part);
        got += part.length;
        absOff += part.length;
      }
      if (got < total) {
        return null;
      }

      // 拼包后统一按 UTF-8 解码（中文跨片也能正确还原）
      const all: Uint8Array = new Uint8Array(got);
      let off: number = 0;
      for (let i = 0; i < parts.length; i++) {
        all.set(parts[i], off);
        off += parts[i].length;
      }
      const text: string = util.TextDecoder.create('utf-8').decodeToString(all);
      /* ★★★ 2026-12-12：Q: 命令的响应基本都是 JSON，必须以 '{' 开头。
         真机出现过读回来的是一段**中间切片**（偏移量错位）：长度对、但开头不是 '{'，
         于是 jsonStr 只能捞到中间某个字段（例如只拿到 "addr"，拿不到 "ver"/"heap"），
         界面就显示成"连上了但固件/堆是空的"。这里直接判失败让上层重试。
         ★ v1.93：**Q:log 例外** —— 它返回的是纯文本日志行（"[ 12.3] ..."），
         以前被这条校验当成"错位响应"丢掉，界面就报「设备无回应」。 */
      const isLogCmd: boolean = (cmd.length >= 5) && (cmd.substring(0, 5) === 'Q:log');
      if (cmd.charAt(0) === 'Q' && !isLogCmd && text.charAt(0) !== '{') {
        hilog.warn(DOMAIN, TAG, 'bad payload head [%{public}s] len=%{public}d, drop',
          text.substring(0, 12), text.length);
        this.lastErr = 'misaligned';
        return null;
      }
      return text;
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'request failed');
      return null;
    } finally {
      this.busy = false;
    }
  }

  /** 便捷：只要 {"ok":true} 的命令 */
  async act(cmd: string): Promise<boolean> {
    const r: string | null = await this.request(cmd);
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /** 供桥层调用：状态摘要 JSON（字段名对齐 Android bleState 的常用子集） */
  stateJson(): string {
    const conn: boolean = this.connected;
    const link: string = conn ? 'live' : (this.lastErr === 'searching' ? 'down' : 'down');
    const age: number = this.stateAgeSec();
    let s: string = '{';
    s += '"running":true';
    s += ',"connected":' + (conn ? 'true' : 'false');
    s += ',"link":"' + link + '"';
    s += ',"linkText":"' + (conn ? '已连接' : '未连接') + '"';
    s += ',"state":"' + (conn ? 'near' : 'far') + '"';
    s += ',"rssi":' + (this.rssi < 0 ? this.rssi.toString() : 'null');
    s += ',"rssiAvg":' + (this.rssi < 0 ? this.rssi.toString() : 'null');
    s += ',"handshake":' + (conn ? 'true' : 'false');
    s += ',"found":' + (conn ? 'true' : 'false');
    s += ',"mac":"' + this.addr + '"';
    s += ',"addr":"' + this.addr + '"';
    s += ',"devAge":' + age.toString();
    s += ',"error":"' + this.lastErr + '"';
    s += ',"carkeyMode":true';
    s += ',"platform":"harmony"';
    s += '}';
    return s;
  }
}
