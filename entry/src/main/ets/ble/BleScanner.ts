import { ble } from '@kit.ConnectivityKit';
import { BydBleConstants } from './BydBleConstants';
import { AdvParser } from './AdvParser';
import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';
import { FoundDevices } from './FoundDevices';

/**
 * BLE 扫描（发现 / 重连，忠实移植安卓 BleScanService 扫描部分）。
 *
 * - 已绑定 MAC → 连接建立就停扫（省电、不抢栈）；未连接时开「持续扫描」（LOW_LATENCY）。
 * - 命中判定：已认车只认本车 MAC；未认车时解析广播 AD 找 BYD 服务 UUID / 厂商 ID，
 *   或设备名含 BYD（鸿蒙 ScanResult 不给 serviceUuids，只能自己拆 data，见 AdvParser）。
 * - 自愈：记录「最后一次任意回调」，超时（熄屏实测约 50s 被掐）即重建。
 *
 * ⚠ API 26 要点（与旧文档不同，已按本机 SDK d.ts 核对）：
 *   startBLEScan(filters: Array<ScanFilter>, options?: ScanOptions) —— 回调不在参数里；
 *   扫描结果通过模块级事件 ble.on('BLEDeviceFind') 收；stopBLEScan() 无参；
 *   dutyMode 类型是 ble.ScanDuty（不是 ScanDutyMode）。
 */
const SCAN_STALL_MS = 50 * 1000;
/**
 * ★ 1.97 远场待机：人车远离时放宽判死阈值。
 *
 * 极弱信号（-100dBm 以下）下车机广播帧本来就稀疏（实测 30~60s 才一帧），
 * 拿 50s 去判「扫描器被系统停掉」会每 20~50s 重建一次扫描 —— 既白耗射频，
 * 又被系统记进耗电账本（power consume event / malicious continuous task check）。
 * 远场时放宽到 90s：真被掐掉也能在下一拍兜住，但不再形成重建风暴。
 */
const SCAN_STALL_FAR_MS = 90 * 1000;
const SCAN_REBUILD_MIN_GAP_MS = 20 * 1000;
/**
 * ★ 1.74：扫描启动配额 —— 30s 窗口内最多 4 次 startBLEScan。
 *
 * 为什么：鸿蒙对「扫描启动次数」有系统级限流（超了会被静默掐掉，表现为扫不到任何
 * 设备、且没有任何错误回调）。我们的启动源有三处会叠加：窗口扫节奏（每 8s 一次，
 * 30s 内 3.75 次）、看门狗重建、"附近设备"手动切换。三者同时发生就会穿过配额，
 * 而且**穿过后自己是不知道的**。这里做自限：宁可少扫一轮，也不让系统把我们掐掉。
 *
 * 沿用 qinl-car 的实测值（4 次/30s），留一次余量给系统的"重复启动"内部计数。
 */
const SCAN_QUOTA_WINDOW_MS = 30 * 1000;
const SCAN_QUOTA_MAX = 4;
/**
 * ★ 1.74：冷启动预热判据（对齐 qinl-car「预热 6s / 稳态 10s」两级看门狗）。
 *
 * 旧实现只有 50s 一级：扫描被系统在切前后台时掐掉后，要 50s 才发现，体感就是
 * 「走到车边没反应」。现在刚进前台/刚起服务时给 6s 预热窗 —— 6s 内一次回调都没有
 * 就立刻重建一次（只重建一次，之后回到 50s 稳态判据，避免车不在身边时反复启动）。
 */
const SCAN_WARMUP_MS = 6 * 1000;

export type ScanHitCallback = (deviceId: string, rssi: number) => void;

/**
 * 扫描模式（供 UI 如实显示扫描健康度，勿再一律报"正在重建"）。
 * - `idle`：没在扫
 * - `window`：**低功耗窗口扫**（未认车时的正常形态）——扫 2s 歇 6s，
 *   每轮结束都会 teardown，所以「注册未生效」是**间歇期的正常状态**，不是故障。
 * - `continuous`：持续扫描（已认车、未连接）
 */
export type ScanMode = 'idle' | 'window' | 'continuous';

export class BleScanner {
  private continuous = false;
  private windowBusy = false;
  private scanCallback: ((data: Array<ble.ScanResult>) => void) | null = null;
  private mode: ScanMode = 'idle';
  /** 最近一次**真正扫到东西**的时刻（0 = 从未扫到）。 */
  private lastAnyCbAt = 0;
  private lastScanStartAt = 0;
  /** ★ 1.97：当前「扫描卡住」阈值（默认 50s，远场待机 90s，见 setFarMode）。 */
  private stallMs: number = SCAN_STALL_MS;
  private lastScanRebuildAt = 0;
  private lastWindowScanEndAt = 0;
  private scanRegistered = false;
  /** ★ 1.74：最近 30s 内的扫描启动时刻（配额判定用）。 */
  private startStamps: number[] = [];
  /** 配额用尽的日志去重（否则主循环每 250ms 报一次）。 */
  private quotaDeniedLogAt = 0;
  /** ★ 1.74：预热窗口起点（0 = 不在预热期）。 */
  private warmupAt = 0;
  /** ★ v35：失败日志去重时间戳——蓝牙关闭时 ensureContinuous 每 0.5s 失败一次，
   *  "Bluetooth disabled" 刷屏淹没整个日志（20:33 实测）。10s 内不重复报。 */
  private lastFailLogAt = 0;
  private onHit: ScanHitCallback | null = null;
  /**
   * ★ 2026-10-21：挑设备模式（换绑/附近设备列表）= **全量扫** 的开关。
   * true 时 buildFilters 不按绑定 MAC 过滤；closePicker/endDiscoveryScan 关闭。
   */
  private unfiltered = false;

  mode_(): ScanMode { return this.mode; }

  /** 距上次窗口扫结束多久（ms）；从未扫过 = 很大。 */
  windowIdleMs(): number {
    if (this.lastWindowScanEndAt === 0) return Number.MAX_SAFE_INTEGER;
    return Date.now() - this.lastWindowScanEndAt;
  }

  /** 是否卡住（被系统停掉）。
   *
   * ★ 1.74：两级判据 —— 预热期（刚进前台/刚起守护）6s 无回调即判卡住；
   * 稳态仍用 50s（车不在身边时本来就长时间无回调，用短阈值会把扫描反复重启，
   * 既费电又抢栈）。
   */
  isStalled(): boolean {
    if (this.warmupAt > 0 && Date.now() - this.warmupAt >= SCAN_WARMUP_MS
      && this.lastAnyCbAt < this.warmupAt) {
      return true;
    }
    return this.scanIdleMs() >= this.stallMs;
  }

  /**
   * ★ 1.97：远场待机时放宽「扫描卡住」判据（默认 50s，远场 90s）。
   * 预热窗判据不受影响 —— 那是「刚回前台/刚起守护」的快速兜底。
   */
  setFarMode(on: boolean): void {
    const want: number = on ? SCAN_STALL_FAR_MS : SCAN_STALL_MS;
    if (want !== this.stallMs) {
      this.stallMs = want;
    }
  }

  /** ★ 1.74：起一次预热窗（进前台 / 守护启动时调用）。 */
  armWarmup(): void {
    this.warmupAt = Date.now();
  }

  scanIdleMs(): number {
    const base = this.lastAnyCbAt > 0 ? this.lastAnyCbAt : (this.lastScanStartAt > 0 ? this.lastScanStartAt : Date.now());
    return Date.now() - base;
  }

  isRegistered(): boolean { return this.scanRegistered; }

  private buildCallback(): (data: Array<ble.ScanResult>) => void {
    return (data: Array<ble.ScanResult>) => {
      this.lastAnyCbAt = Date.now();
      this.scanRegistered = true;
      if (!data) return;
      const targetMac = Preferences.bleTargetMac();
      for (const r of data) {
        const deviceId = r.deviceId;
        const rssi = r.rssi;
        if (!deviceId || deviceId.length === 0) continue;
        // ★ 不论是否命中，都交给发现层 ——
        //   「附近设备」列表要靠它才能让用户自己挑车机，
        //   原来的"只喂命中项"会把候选全丢掉。
        FoundDevices.ingest(r);
        if (targetMac.length > 0) {
          // ★ 比对前两侧都规范化：落盘的是规范化值，扫描给的是系统原始形态，
          //   直接字符串比会在 `A1:B2:..` 与 `A1B2..` 这种差异上漏命中，
          //   表现为「明明站在车旁却一直连不上」，极难查。
          if (BydBleConstants.normalizeDeviceId(deviceId)
            === BydBleConstants.normalizeDeviceId(targetMac)) {
            this.onHit?.(deviceId, rssi);
          }
          continue;
        }
        // 未认车：解析广播自行识别
        const uuids = AdvParser.parseServiceUuids(r.data);
        const mfrs = AdvParser.parseManufacturerIds(r.data);
        // ScanResult 没有 deviceName 字段（只有 deviceId/address/rssi/data），名字要从广播里拆
        const name = AdvParser.parseLocalName(r.data);
        if (BydBleConstants.isBydCar(uuids, mfrs) || name.toUpperCase().includes('BYD')) {
          this.onHit?.(deviceId, rssi);
        }
      }
    };
  }

  /**
   * 构造扫描过滤器。
   *
   * ⚠ 实测坑：startBLEScan 的 filters **不能传空数组**，否则 native 直接报
   *   `ParseScanFilterParameters: Requires array length > 0` → BusinessError 401。
   *   不做条件过滤时要传「一个空 filter 对象」`[{}]`，而不是 `[]`。
   *
   * ★★★ 2026-10-21（用户：「蓝牙连接策略和官方app对齐……绑定了广播，就只有一个，
   *      不再扫描其他的」）：**已绑定车机 MAC 时按 deviceId 过滤，只收本车广播**。
   *   - 旧实现恒 `[{}]` 全量扫（注释里写的理由是"换车要能扫到别的车"）——
   *     换车场景现在由**挑设备模式**（unfiltered=true，见 forceDiscoveryScan）承接：
   *     只有解绑/换绑、打开附近设备列表时才全量扫。
   *   - 绑定后全量扫的代价不只是功耗：附近每台比亚迪、每只手环都会进回调，
   *     与官方 App「绑定即锁定目标」的行为不一致。
   *   - ⚠ deviceId 必须是 **带冒号** 形式（toConnectId），裸 MAC 会 401 Invalid parameter
   *     —— 与 createGattClientDevice 同一个坑。
   *   - 过滤后车不在旁边时会长时间无回调 → isStalled 每 50s 重建一次扫描，
   *     这是预期行为（重建很轻），不要当成故障。
   */
  private buildFilters(): Array<ble.ScanFilter> {
    // 挑设备模式（换绑/设备列表）：全量扫，让用户能"自己挑"
    if (!this.unfiltered) {
      const target = Preferences.bleTargetMac();
      if (target.length > 0) {
        const id = BydBleConstants.toConnectId(target);
        if (id.length > 0) {
          return [{ deviceId: id }];
        }
      }
    }
    // 不做 UUID 过滤：车机广播未必带完整 128 位服务 UUID，过滤过严会"永远扫不到"；
    // 未绑定时全量扫，命中判定放到回调里做（见 buildCallback）。
    return [{}];
  }

  /**
   * ★ 1.74：申请一次扫描启动配额（30s / 4 次）。
   * @param force true = 用户明确要求（挑设备、看门狗重建），超配额也照发
   *              —— 但照样计入配额，让后续的窗口扫自动让路。
   */
  private reserveStart(force: boolean): boolean {
    const now = Date.now();
    const keep: number[] = [];
    for (const t of this.startStamps) {
      if (now - t < SCAN_QUOTA_WINDOW_MS) keep.push(t);
    }
    this.startStamps = keep;
    if (keep.length >= SCAN_QUOTA_MAX && !force) {
      if (now - this.quotaDeniedLogAt > 30000) {
        this.quotaDeniedLogAt = now;
        Logger.add('[扫描] 30s 内已启动 ' + keep.length + ' 次 → 本轮跳过（自限配额，防被系统掐扫描）');
      }
      return false;
    }
    this.startStamps.push(now);
    return true;
  }

  /** 持续扫描（快档）。已在跑就什么都不做。 */
  ensureContinuous(onHit: ScanHitCallback): void {
    this.startScan(onHit, false);
  }

  private startScan(onHit: ScanHitCallback, force: boolean): void {
    if (this.continuous) return;
    this.onHit = onHit;
    if (!this.reserveStart(force)) return;
    try {
      this.scanCallback = this.buildCallback();
      ble.on('BLEDeviceFind', this.scanCallback);
      const opts: ble.ScanOptions = { dutyMode: ble.ScanDuty.SCAN_MODE_LOW_LATENCY };
      ble.startBLEScan(this.buildFilters(), opts);
      this.continuous = true;
      this.scanRegistered = true;
      this.mode = 'continuous';
      this.lastScanStartAt = Date.now();
      this.lastFailLogAt = 0;
      Logger.add('⚡ 检测到信号 → 切持续扫描（LOW_LATENCY）');
    } catch (e) {
      // ★ 2026-10-19（对齐上游 v60.2）：on 注册成功但 startBLEScan 失败 → 必须摘掉刚挂上的回调。
      //   否则主循环每 0.5s 重试一次就多挂一个 BLEDeviceFind 回调，泄漏只增不减
      //   —— 蓝牙被关掉时最典型：回调栈越堆越多，开回蓝牙后同一帧会被处理 N 次。
      if (this.scanCallback !== null) {
        try {
          ble.off('BLEDeviceFind', this.scanCallback);
        } catch (e2) {
          /* ble.on 本身失败时回调没挂上，off 抛错忽略 */
        }
        this.scanCallback = null;
        this.scanRegistered = false;
      }
      // ★ v35：失败日志 10s 去重——蓝牙关闭时主循环每 0.5s 重试一次，
      //   20:33 实测每 250ms 刷一条"Bluetooth disabled"淹没整个日志。
      const msg: string = (e as Error).message;
      if (Date.now() - this.lastFailLogAt > 10000) {
        this.lastFailLogAt = Date.now();
        Logger.add('持续扫描启动失败（10s 内不重复报）：' + msg);
      }
    }
  }

  /** 退出持续扫描（连接建立后调用）。 */
  stopContinuous(): void {
    if (!this.continuous) return;
    this.continuous = false;
    this.teardownScan();
    Logger.add('⏸ 信号已丢失 → 退出持续扫描');
  }

  /**
   * ★ 用户正在挑设备时的强制持续扫。
   *
   * 为什么要单独一个方法：未绑定车机时主循环只跑**低功耗窗口扫**
   * （扫 2s 歇 6s），用户点开「附近设备」很可能正好落在间歇期 ——
   * 列表空着，看起来像"扫不到设备"，实际是**根本没在扫**。
   * 这里强制切LOW_LATENCY 持续扫，让设备源源不断进来。
   *
   * 退出挑设备时用 stopContinuous()；若随后又有连接建立，
   * 主循环的 `gatt.isConnected()` 分支会自然接管，无需额外恢复。
   */
  forceDiscoveryScan(onHit: ScanHitCallback): void {
    if (this.windowBusy) {
      // 窗口扫正在进行，等它自然收尾（它结束时会 teardown）
      Logger.add('[扫描] 窗口扫进行中 → 等它结束再切持续扫');
      const t = setTimeout(() => {
        this.forceDiscoveryScan(onHit);
      }, 2200);
      return;
    }
    if (this.continuous) {
      // ★ 2026-10-21：即使已在持续扫，挑设备模式也要解除 MAC 过滤，
      //   否则绑定状态下打开设备列表永远只有本车一台。
      this.unfiltered = true;
      this.rebuildWithCurrentFilter(onHit);
      return;
    }
    Logger.add('[扫描] ▶ 用户挑设备 → 强制持续扫（全量，不按绑定 MAC 过滤）');
    this.unfiltered = true;
    this.startScan(onHit, true);
    // 持续扫日志文案区分开，免得把"用户主动挑设备"误读成"检测到信号"
    this.mode = 'continuous';
  }

  /** ★ 2026-10-21：换过滤器后需要 stop+start 才生效 —— 原地重建一次扫描注册。 */
  private rebuildWithCurrentFilter(onHit: ScanHitCallback): void {
    this.teardownScan();
    this.startScan(onHit, true);
    this.mode = 'continuous';
    Logger.add('[扫描] 已解除 MAC 过滤 → 重建扫描（全量收包）');
  }

  /** 挑设备结束：回到省电模式（交回主循环调度）。 */
  endDiscoveryScan(): void {
    if (!this.continuous) { this.unfiltered = false; return; }
    this.unfiltered = false;
    this.teardownScan();
    Logger.add('[扫描]■ 挑设备结束 → 交回主循环（恢复按绑定 MAC 过滤）');
  }

  private teardownScan(): void {
    try {
      ble.stopBLEScan();
    } catch (e) {
      /* ignore */
    }
    if (this.scanCallback) {
      try {
        ble.off('BLEDeviceFind', this.scanCallback);
      } catch (e) {
        /* ignore */
      }
      this.scanCallback = null;
    }
    this.scanRegistered = false;
    if (this.continuous) this.continuous = false;
    if (!this.windowBusy) this.mode = 'idle';
  }

  /**
   * 低功耗窗口扫（人车分离时用）。
   *
   * ⚠ 重入保护：主循环是 0.5s 一轮，而窗口扫本身要跑 durationMs(默认 2s)。
   *   没有这把锁的话会并发起 4 个窗口扫，彼此 teardown 时覆盖掉 this.scanCallback，
   *   导致 ble.off 注销的是别人的回调 → BLEDeviceFind 回调泄漏（日志里 "N callback left" 只增不减），
   *   并且扫描被反复 StartScan/StopScan，功耗反而最高。
   */
  async lowPowerWindowScan(onHit: ScanHitCallback, durationMs: number = 2000): Promise<void> {
    if (this.windowBusy) return;
    // ★ 1.74：窗口扫也走配额。被拒时**不挂回调、不动 windowBusy**，
    //   只把节奏点往前推（调用方按 lastWindowScanEndAt 排下一轮），下一轮自然重试。
    if (!this.reserveStart(false)) {
      this.lastWindowScanEndAt = Date.now();
      return;
    }
    this.windowBusy = true;
    try {
      this.stopContinuous();
      this.onHit = onHit;
      this.scanCallback = this.buildCallback();
      ble.on('BLEDeviceFind', this.scanCallback);
      const opts: ble.ScanOptions = { dutyMode: ble.ScanDuty.SCAN_MODE_LOW_POWER };
      ble.startBLEScan(this.buildFilters(), opts);
      this.lastScanStartAt = Date.now();
      this.mode = 'window';
      await new Promise<void>((resolve: () => void) => {
        setTimeout(() => {
          resolve();
        }, durationMs);
      });
    } catch (e) {
      Logger.add('低功耗窗口扫异常：' + (e as Error).message);
    }
    this.teardownScan();
    this.lastWindowScanEndAt = Date.now();
    this.windowBusy = false;
  }

  /** 强制重建扫描注册（系统掐断后调用）。 */
  restart(onHit: ScanHitCallback): void {
    const now = Date.now();
    if (now - this.lastScanRebuildAt < SCAN_REBUILD_MIN_GAP_MS) return;
    // ★ 1.74：先申请配额再拆 —— 拆了又起不来会白丢一段时间扫描。
    //   预热判据用完即清，避免车不在身边时每轮看门狗都判"卡住"。
    if (!this.reserveStart(true)) return;
    this.lastScanRebuildAt = now;
    this.warmupAt = 0;
    this.teardownScan();
    Logger.add('扫描器疑似被系统停掉 → 强制重建扫描');
    this.startScan(onHit, true);
  }
}
