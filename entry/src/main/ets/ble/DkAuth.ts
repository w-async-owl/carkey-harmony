import { ble } from '@kit.ConnectivityKit';
import { Logger } from '../common/Logger';
import { Preferences } from '../common/Preferences';
import { BleDownlink, DownCmd } from './BleDownlink';
import { DkWatchCrypto, DkCmd } from './DkWatchCrypto';
import { Forensics } from '../common/Forensics';

/**
 * DK（手表钥匙）握手认证状态机 —— 照安卓 BydBleSignClient DK 路径时序移植。
 *
 * 流程（全部有安卓真机/btsnoop 实证依据，见各步骤注释）：
 *   ① 连接 + CCCD 由 GattProbe 负责（本函数拿到句柄时已就绪）
 *   ② 反复发 AppRnd 帧（≤8 次）直到车机回 2AD6 flag=01 + carRandom8
 *      —— flag=00 是"车机未就绪"，官方也重试（3.9.43 btsnoop 实证）
 *   ③ WatchBleCrypto.buildAuthFrame(dk, car, app) 发认证帧
 *   ④ 等车机 0x2B D8：data[4]==1 认证通过（0x60=拒）
 *   ⑤ 通过后同会话可直接发车控帧（SK/CK 会话态由 carRnd/appRnd 决定，连接不断就有效）
 *
 * ⚠ 25s 车机存活窗口。★ v53 更正旧注释：原注释写「最坏 ~8s，够用」是**错的** ——
 *   按当前常量实算：wake 500 + AppRnd 8×700 + 认证帧 3×(1200+2000) ≈ **13.3s**。
 *   这也正是 v53 引入「进展感知预算」的现实依据：13s 的算法必须配 12s 硬封顶。
 */

/** DK 认证会话态（认证通过后供车控帧使用）。 */
export class DkSession {
  carRandom8: Uint8Array = new Uint8Array(0);
  appRandom8: Uint8Array = new Uint8Array(0);
  counter: number = 1;       // ctrl 帧计数器（BE16），从 1 起、每帧 +1（安卓同款）
  dkHex: string = '';
}

export interface DkOutcome {
  ok: boolean;
  title: string;
  detail: string;
  session: DkSession | null;
}

/**
 * ★ 2026-10-23（对齐上游 3.16.77）：**复用失败**标记。
 *
 * 上游实证：车机只收一条连接——长连接"看似活着"（isConnected=true）但车机侧
 * 早已不认（休眠/被踢/状态漂移），此时原地重发同一码**永远等不到 0x24E5 回执**。
 * 唯一出路是「立刻新建连接（新连接会踢掉僵尸长连接）+ 重新认证 + 重发同一码」。
 *
 * sendCtrl 里凡是**链路假活类**失败（写入失败 / busy 重试耗尽 / 回执超时）都抛
 * 本类；DkCarController 捕获后触发 GattProbe.forceRebuild 走新建重发。
 * **车机明确拒绝**（0x24E5 code≠1，车机有回应=链路活着、会话有效）仍抛普通
 * Error——重建连接对拒绝无意义，重发同一码只会再被拒一次。
 */
export class DkReuseError extends Error {
  constructor(msg: string) {
    super(msg);
    // ArkTS 下显式设原型链，保证 instanceof 判定可靠
    this.name = 'DkReuseError';
    Object.setPrototypeOf(this, DkReuseError.prototype);
  }
}

/** ★ v53：认证排队等待上限（ms）。 */
const QUEUE_WAIT_MS = 2500;

/** ★ 2026-10-26（移植 B 方案）：4 次足够 —— 实测 96.3% 首轮受理；
 *  8 次会把"车机未就绪"放大成 5.6s 白烧，还容易撞上车机 0x60 反暴力破解。 */
const APPRND_RETRY_MAX = 4;
const APPRND_RETRY_GAP_MS = 700;
/** ★ 2026-10-26：连续「未就绪归还槽位」上限，防真槽位错时死锁在同一格。 */
const NOT_READY_RELEASE_MAX = 3;
const AUTH_WAIT_MS = 2000;

class DkAuthImpl {
  /** 当前有效会话（认证通过后一直有效直到断链；断链由上层清理）。 */
  private session: DkSession | null = null;
  /** ★ v15 认证互斥：布防探测与控车通道可能并发发起握手——挑战帧会互相污染。 */
  private running: boolean = false;
  /**
   * ★ v53：**进展序号**（单调递增）。
   * 每推进一个认证阶段就 +1。DkCarController 的进展感知预算据此判断
   * 「链路还在动」——这是把 6s 预算从"总时长"改成"无进展容忍"的关键信号。
   */
  private progressSeq: number = 0;
  /**
   * ★ v53：**认证排队**（取代 v15 的"并发直接放弃"）。
   * v15 行为：running 时直接 return 失败 → 布防自证与控车通道撞车时，
   * 用户拿到的是硬失败而不是"等一下就好"。实测表现为"偶发点解锁没反应"。
   * v53 行为：等待正在跑的认证结束（上限 QUEUE_WAIT_MS），
   * 若期间对方认证成功 → **直接复用它的会话**（一鱼两吃，省掉整轮认证）。
   */
  private waiters: Array<() => void> = [];
  /** ★ v27 会话保鲜：最近一次认证成功的时刻（epoch ms，0=本次运行未认证过）。
   *  车机实证（18:47-18:57）：会话闲置 ~7 分钟后进入 24s 周期踢线模式——
   *  上层按此时间戳每 5 分钟主动重新认证刷新车机会话。 */
  private lastAuthOkAt: number = 0;
  /** ★ 2026-10-26（移植 B 方案）：连续未就绪归还槽位次数。 */
  private notReadyReleases: number = 0;

  hasSession(): boolean { return this.session !== null; }
  isRunning(): boolean { return this.running; }
  /** ★ v53：进展序号（进展感知预算的信号源）。 */
  getProgressSeq(): number { return this.progressSeq; }
  /** ★ v53：推进阶段（内部用；同时打取证日志）。 */
  private step(phase: string, ok: boolean, t0: number): void {
    this.progressSeq++;
    Forensics.auth(phase, ok, Date.now() - t0);
  }
  getLastAuthOkAt(): number { return this.lastAuthOkAt; }
  getSession(): DkSession | null { return this.session; }
  clearSession(): void {
    // ★ 2026-10-09 v9 诊断：会话被清除必须留痕（09:53:30 认证通过后 2s 内
    //   hasSession 神秘变 false，无人认领——先抓现行再修）。
    if (this.session !== null) {
      Logger.add('[DK] ⚠ 会话被清除（carRnd=' + DkWatchCrypto.bytesHex(this.session.carRandom8) + '）');
    }
    this.session = null;
  }

  /**
   * 执行完整 DK 握手认证。
   *
   * @param dev 已连接 GATT 客户端（服务已发现、CCCD 已开）
   * @param sendChar 上行特征 42590002
   * @param dkHex 云端下发的 dk（32 hex）
   */
  /** ★ v15 认证互斥入口：布防探测（CCCD 回调）与控车通道（DkCarController）
   *  可能同时发起握手——并发跑会互相污染挑战帧。running 标志串行化。 */
  async run(dev: ble.GattClientDevice,
            sendChar: ble.BLECharacteristic,
            dkHex: string): Promise<DkOutcome> {
    // ★ v53：并发时**排队等待**（v15 是直接放弃 → 控车侧拿到硬失败）
    if (this.running) {
      const t0: number = Date.now();
      Logger.add('[DK] 已有认证在跑 → 排队等待（最多 ' + QUEUE_WAIT_MS +
        'ms），期间若对方认证成功则直接复用');
      this.step('busyWait', false, t0);
      const done: boolean = await this.waitForIdle(QUEUE_WAIT_MS);
      if (this.hasSession()) {
        Logger.add('[DK] ✓ 排队期间对方已认证成功 → 直接复用会话（省掉整轮认证）');
        this.step('session', true, t0);
        return { ok: true, title: '复用并发认证的会话',
          detail: '排队 ' + (Date.now() - t0) + 'ms 后复用', session: this.session };
      }
      if (!done) {
        Logger.add('[DK] 排队超时（' + QUEUE_WAIT_MS + 'ms）仍未空闲 → 本次放弃');
        return { ok: false, title: 'DK 认证排队超时（另一调用方占用）',
          detail: '等待 ' + QUEUE_WAIT_MS + 'ms 未空闲', session: null };
      }
      // 空闲了但没会话 → 正常往下跑
    }
    this.running = true;
    try {
      return await this.runImpl(dev, sendChar, dkHex);
    } finally {
      this.running = false;
      this.releaseWaiters();
    }
  }

  /** 等待 running 变 false（上限 waitMs）。返回 true=等到空闲, false=超时。 */
  private async waitForIdle(waitMs: number): Promise<boolean> {
    const t0: number = Date.now();
    while (this.running && Date.now() - t0 < waitMs) {
      await new Promise<void>((r) => { setTimeout(() => r(), 150); });
    }
    return !this.running;
  }

  /** 唤醒所有排队者（认证结束/取消时调用）。 */
  private releaseWaiters(): void {
    const ws = this.waiters.splice(0, this.waiters.length);
    for (const w of ws) {
      try { w(); } catch (e) { /* ignore */ }
    }
  }

  /** ★ v53：是否有人在排队（供诊断）。 */
  waitingCount(): number { return this.waiters.length; }

  private async runImpl(dev: ble.GattClientDevice,
            sendChar: ble.BLECharacteristic,
            dkHex: string): Promise<DkOutcome> {
    // ── ② 反复发 AppRnd 直到 2AD6 flag=01 ──
    // ★ [11]=keyNo：优先云端 keyNumber（scan_key_no），缺省走**窗口间轮换** 0→1→2
    //   （云端没给 key_no 时，车机端这把钥匙的编号未知 —— 每个连接窗口试一个，
    //    布防多窗口自动覆盖；命中后 carRnd 从该窗口起固定用命中的号）。
    // ★ dk 换了（重新扫码授权）→ 轮换必须归零重跑：旧 dk 下的轮换结果是无效噪声。
    const keyNoRaw: string = Preferences.scanGet('key_no').trim();
    let keyNo: number = 0;
    if (keyNoRaw.length > 0) {
      const v: number = parseInt(keyNoRaw, 10);
      if (!isNaN(v) && v >= 0 && v <= 255) {
        keyNo = v;
      }
    } else {
      if (DkWatchCrypto.lastDkHex() !== dkHex) {
        DkWatchCrypto.resetKeyNoRotation(dkHex);
        Logger.add('[DK] dk 已变化（指纹 ' + dkHex.substring(0, 6) + '…）→ keyNo 轮换归零，从 0 重跑');
      }
      keyNo = DkWatchCrypto.nextKeyNoCandidate();
    }
    Logger.add('[DK] keyNo=' + keyNo + (keyNoRaw.length > 0 ? '（云端 key_no=' + keyNoRaw + '）'
      : '（轮换候选，第 ' + DkWatchCrypto.keyNoRound() + ' 轮）')
      + '｜dk=' + dkHex.substring(0, 8) + '…（长度 ' + dkHex.length + '）');

    // ★ watchkit §2.6 握手第一步是 wake 帧：`5A A5 D5 00 00 F5 FA`（7B 无 CRC 无负载）。
    //   安卓 3.8.6 曾删掉前置，但那是 so 时代的结论；官方抓包（3.8.1）里 WakeUp 确实存在。
    //   真机实证：不加 wake 也能拿到 2AD6 受理，但认证帧始终不被接受 —— 补上它对齐官方。
    const wake = new Uint8Array(7);
    wake[0] = 0x5A; wake[1] = 0xA5; wake[2] = 0xD5;
    wake[3] = 0x00; wake[4] = 0x00;
    wake[5] = 0xF5; wake[6] = 0xFA;
    try {
      sendChar.characteristicValue = wake.buffer;
      await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
      Logger.add('[DK] >> wake ' + DkWatchCrypto.bytesHex(wake));
      // ★ v53.2（③B 取证）：wake 发送落一条 AUTH 事件——离线分析区分
      //   "wake 都没写进去"与"wake 写了但车机不理"。
      Forensics.auth('wake', true, 0);
    } catch (e) {
      Forensics.auth('wake', false, 0);
      Logger.add('[DK] ⚠ wake 写入失败（继续）：' + (e as Error).message);
    }
    // ★ 等 500ms：车机对 wake 的响应（可能也是一条 2AD6）先落地，
    //   否则它会与 AppRnd 的挑战帧交错 —— carRnd 与 appRnd 配对错乱（真机实证过此坑）。
    await DkAuthImpl.sleep(500);
    let carRandom8: Uint8Array | null = null;
    let appRandom8: Uint8Array | null = null;
    // ★ 2026-10-26（移植 B 方案）：本轮是否收到过任何 2AD6 挑战帧 —— 区分
    //   "车机没就绪(0x00)"与"我们根本没订阅、一个回帧都收不到"，后者不该动 keyNo。
    let sawChallenge: boolean = false;
    for (let round = 1; round <= APPRND_RETRY_MAX; round++) {
      const fr: Uint8Array = DkWatchCrypto.buildAppRndFrame(keyNo);
      appRandom8 = fr.slice(3, 11); // AppRnd 帧 [3..11) 是本次的 appRandom8
      const base: number = BleDownlink.rxCursor();
      try {
        sendChar.characteristicValue = fr.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        Logger.add('[DK] >> AppRnd #' + round + ' keyNo=' + keyNo + ' ' + DkWatchCrypto.bytesHex(fr));
      } catch (e) {
        return {
          ok: false, title: 'DK 握手失败：AppRnd 写特征异常',
          detail: (e as Error).message, session: null,
        };
      }
      // 等车机 2AD6（cmd=0x2A）—— 等满窗口取**最后一条** flag=01 的
      // （车机可能连发多条，最后一条才是对本次 AppRnd 的最终挑战）
      // ★ 2026-10-09 v7：此前实现 frameAfter(base) 反复查"第一条"，注释里
      //   "取最后一条"的意图从未生效。真机对照：过关窗口（09:18/09:31）车机
      //   连发两条受理（wake 的应答在前、AppRnd 的应答在后），用了第二条才过；
      //   被拒窗口（09:43）只拿到 wake 的挑战去答 AppRnd 的题 → 0x60。
      //   现在沿 seq 水位线逐帧走到头，取最后一条 flag=01。
      const t0: number = Date.now();
      let lastFlag: number = -1;
      let lastRaw2: string = '';
      let walk: number = base;
      while (Date.now() - t0 < APPRND_RETRY_GAP_MS) {
        await DkAuthImpl.sleep(80);
        let f = BleDownlink.frameAfter(DownCmd.CHALLENGE, walk);
        while (f !== null) {
          const s: number = f.seq || 0;
          if (s > walk) {
            walk = s;
          } else {
            break; // seq 异常兜底，防死循环
          }
          if (f.raw.length >= 26) {
            lastFlag = DkAuthImpl.byteAt(f.raw, 4);
            lastRaw2 = f.raw;
            if (lastFlag === 0x01) {
              // carRandom8 = data[5..13) → 字节下标 [5,13)
              carRandom8 = DkAuthImpl.hexSlice(f.raw, 5, 13);
            }
          }
          f = BleDownlink.frameAfter(DownCmd.CHALLENGE, walk);
        }
      }
      if (lastFlag >= 0) {
        sawChallenge = true;
        Logger.add('[DK] << 2AD6 flag=' + lastFlag + ' ' + lastRaw2
          + (carRandom8 !== null ? ' → carRnd=' + DkWatchCrypto.bytesHex(carRandom8) : ''));
      }
      // ★ v53.2（③B 取证）：每轮 AppRnd 的受理结果落 AUTH 事件（ok=1 拿到挑战 /
      //   ok=0 全程 flag=00 拒收）。轮次与拒收间隔由 CSV 的 seq/tRel 列离线还原，
      //   不额外打自定义键。拒收轮不推进 progressSeq（不算进展）。
      Forensics.auth('apprnd', carRandom8 !== null, Date.now() - t0);
      if (carRandom8 !== null) {
        break;
      }
    }
    if (carRandom8 === null || appRandom8 === null) {
      // ★★★ 2026-10-26（移植 B 方案，撤回 2026-10-09「8 次未受理 → 清固定」）：
      //   车机回 0x00 只表示"未就绪"，不等于"槽位失效"。清固定会把正确的 keyNo=0
      //   一起清掉（对照日志：误清 8 次后从 3/4/5 空转抽奖，单次认证烧 5.6s）。
      //   真正该清的只有 0x60（车机明确拒绝，见下方 auth 阶段）。
      if (!sawChallenge) {
        Logger.add('[DK] 车机无任何 2AD6 应答（' + APPRND_RETRY_MAX + ' 次写入零回帧）'
          + ' → 疑似通知未订阅/车机休眠，keyNo=' + keyNo + ' 保留不动');
      } else if (keyNoRaw.length > 0) {
        Logger.add('[DK] 固定 keyNo=' + keyNo + ' 未受理 → **保留固定**（未就绪不再误清槽位）');
      }
      // ★ 2026-10-26（移植 B 方案）：轮换模式下归还本次候选 —— 下次仍试同一槽位，
      //   不再 0→1→2→3 挨个空转；上限 3 次，防真槽位错时死锁在同一格。
      if (keyNoRaw.length === 0 && this.notReadyReleases < NOT_READY_RELEASE_MAX) {
        this.notReadyReleases++;
        DkWatchCrypto.releaseKeyNoCandidate();
        Logger.add('[DK] 车机未就绪 → 归还 keyNo=' + keyNo + '（第 '
          + this.notReadyReleases + '/' + NOT_READY_RELEASE_MAX + ' 次），下次仍试同一槽位');
      }
      return {
        ok: false,
        title: 'DK 握手失败：' + APPRND_RETRY_MAX + ' 次 AppRnd 均未受理'
          + (sawChallenge ? '（2AD6 flag=00）' : '（零回帧）'),
        detail: sawChallenge
          ? '车机一直没给 carRandom8（未就绪：休眠/25s 窗口错开/信号弱，RSSI 建议优于 -85dBm）。'
            + '靠近车门重试。'
          : '车机一个回帧都没给：多半是通知未订阅或连接刚建立就被踢，稍后重试或走近车门。',
        session: null,
      };
    }
    // ★ 2026-10-26：车机给出 carRandom8 = 已就绪 → 未就绪归还计数归零。
    this.notReadyReleases = 0;

    // ── ③ 发认证帧（★ 2026-10-08 真机实证：车机对无效认证帧的回应是
    //    "再回一条 2AD6 新挑战"而不是沉默/2BD8 —— 所以认证无应答时要
    //    取新挑战重试，最多 3 轮；20:00 实测三次窗口均此模式）──
    const st: string | null = DkWatchCrypto.selfTest();
    if (st !== null) {
      return { ok: false, title: 'DK 算法自检失败：' + st, detail: '认证帧没发。', session: null };
    }
    const AUTH_RETRY = 3;
    const t1w: number = Date.now(); // ★ v53.2：认证段计时起点（authframe 取证用）
    for (let authRound = 1; authRound <= AUTH_RETRY; authRound++) {
      if (authRound > 1) {
        // 上一轮无应答 —— 车机刚回了新 2AD6，取它的 carRandom8 重试
        // ★ 取「water mark 之后最后一条」2AD6（车机可能连发多条，最后一条才是最新挑战），
        //   并完整打帧，避免此前 3 字节错位（data[5..13) 假设对回应帧不成立）时无声无息。
        const newBase: number = BleDownlink.rxCursor();
        let newCar: Uint8Array | null = null;
        let lastRaw: string = '';
        const tw: number = Date.now();
        while (Date.now() - tw < 1200) {
          await DkAuthImpl.sleep(80);
          const f = BleDownlink.frameAfter(DownCmd.CHALLENGE, newBase);
          if (f !== null && f.raw.length >= 26) {
            lastRaw = f.raw;
            if (DkAuthImpl.byteAt(f.raw, 4) === 0x01) {
              newCar = DkAuthImpl.hexSlice(f.raw, 5, 13);
            }
          }
        }
        if (newCar !== null) {
          carRandom8 = newCar;
          Logger.add('[DK] 认证重试 #' + authRound + '：新挑战帧 ' + lastRaw
            + ' → carRnd=' + DkWatchCrypto.bytesHex(newCar));
        } else {
          Logger.add('[DK] 认证重试 #' + authRound + '：无新 2AD6（最后帧 ' + lastRaw
            + '），沿用原 carRnd');
        }
      }
      let authFr: Uint8Array;
      try {
        authFr = DkWatchCrypto.buildAuthFrame(dkHex, carRandom8!, appRandom8!);
      } catch (e) {
        return { ok: false, title: 'DK 认证帧构造失败', detail: (e as Error).message, session: null };
      }
      const authBase: number = BleDownlink.rxCursor();
      try {
        sendChar.characteristicValue = authFr.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        Logger.add('[DK] >> 认证帧(#' + authRound + ') ' + DkWatchCrypto.bytesHex(authFr));
        // ★ v53.2（③B 取证）：认证帧写出成功落一条（ok=1）。
        Forensics.auth('authframe', true, Date.now() - t1w);
      } catch (e) {
        Forensics.auth('authframe', false, Date.now() - t1w);
        return { ok: false, title: 'DK 认证帧写入失败', detail: (e as Error).message, session: null };
      }

    // ── ④ 等 0x2B D8 ──
    // ★ 2026-10-09 真机实证（09:18:17）：车机可能先回 0x60、同一秒内再跟一条 01
    //   （两帧连发，疑为旧挑战/新挑战两条应答先后冲刷）。因此收到拒绝帧后不立即
    //   定论：宽限 1.5s 继续取「水位线之后」的后续 2BD8，一旦出现 01 立即通过；
    //   宽限期满仍无翻盘帧，才以最后一条拒绝帧定论。
    const REJECT_GRACE_MS = 1500;
    const t1: number = Date.now();
    let cursor: number = authBase;
    let flag: number = -1;
    let result: number = -1;
    let passed: boolean = false;
    let firstRejectAt: number = -1;
    while (Date.now() - t1 < AUTH_WAIT_MS) {
      await DkAuthImpl.sleep(100);
      let f = BleDownlink.frameAfter(DownCmd.AUTH2, cursor);
      while (f !== null && f.raw.length >= 10) {
        if (f.seq > cursor) { cursor = f.seq; }
        flag = DkAuthImpl.byteAt(f.raw, 4);
        result = f.raw.length >= 12 ? DkAuthImpl.byteAt(f.raw, 5) : -1;
        Logger.add('[DK] << 2BD8 data[4]=' + flag + ' data[5]=' + result + ' ' + f.raw);
        // 迁移方案 5.1：2BD8 data[4]=状态 / data[5]=认证结果，==1 通过（两处都判）
        if (flag === 0x01 || result === 0x01) {
          passed = true;
          break;
        }
        if (firstRejectAt < 0) { firstRejectAt = Date.now(); }
        f = BleDownlink.frameAfter(DownCmd.AUTH2, cursor);
      }
      if (passed) { break; }
      if (firstRejectAt > 0 && Date.now() - firstRejectAt >= REJECT_GRACE_MS) { break; }
    }
    // ★ v53.2（③B 取证）：2BD8 等待结果（ok=1 通过 / ok=0 超时或被拒）。
    Forensics.auth('wait2bd8', passed, Date.now() - t1);
    if (passed) {
          // ★ 2026-10-09：命中即固定 —— 把命中的 keyNo 写回 scan_key_no，
          //   后续连接窗口直用这个槽位，不再盲轮换浪费 25s 窗口
          //   （实测 09:18 keyNo=1 通过后轮换还继续走 2/3/4 空槽）。
          Preferences.scanPut('key_no', String(keyNo));
          Logger.add('[DK] ★ keyNo=' + keyNo + ' 命中 → 已固定（后续窗口直用，不再轮换）');
          const s = new DkSession();
          s.carRandom8 = carRandom8!;
          s.appRandom8 = appRandom8!;
          s.counter = 1;
          s.dkHex = dkHex;
          this.session = s;
          this.lastAuthOkAt = Date.now();
          // ★ v9 诊断：确认会话真的挂上了单例。
          Logger.add('[DK] ✓ 会话已挂载（hasSession=' + this.hasSession()
            + ' carRnd=' + DkWatchCrypto.bytesHex(s.carRandom8) + '）');
          return {
            ok: true,
            title: '★★ DK 认证通过（2BD8=01）—— 可以发车控了！',
            detail: '第 ' + authRound + ' 轮。dk=' + dkHex.substring(0, 8) + '…，carRnd='
              + DkWatchCrypto.bytesHex(carRandom8!) + '，appRnd=' + DkWatchCrypto.bytesHex(appRandom8!)
              + '。解锁/锁车按钮已就绪。',
            session: s,
          };
    }
    if (flag >= 0) {
        // 宽限期满仍是拒绝 —— 真拒。
        // ★ 2026-10-09：固定槽位被 0x60 拒（钥匙换了/被重置）→ 清除固定恢复轮换。
        if (flag === 0x60 || result === 0x60) {
          if (keyNoRaw.length > 0) {
            Preferences.scanPut('key_no', '');
            Logger.add('[DK] 固定 keyNo=' + keyNo + ' 被 0x60 拒 → 清除固定，恢复轮换探测');
          }
        }
        return {
          ok: false,
          title: 'DK 认证被拒：2BD8 data[4]=0x' + DkWatchCrypto.hex2(flag)
            + ' data[5]=0x' + DkWatchCrypto.hex2(result),
          detail: flag === 0x60 || result === 0x60
            ? '0x60=车机拒绝（已宽限 ' + REJECT_GRACE_MS + 'ms 等翻盘帧未果）—— dk 与本车机不匹配'
              + '（可能钥匙被重置/换车），请重新扫码授权。'
            : '非常见拒绝码，已宽限等待后续帧未果。',
          session: null,
        };
    }
    }
    return {
      ok: false,
      title: 'DK 认证无应答（' + AUTH_RETRY + ' 轮重试后 2BD8 仍超时）',
      detail: '车机对每轮认证帧都以「再回一条 2AD6 新挑战」回应而不是 2BD8 —— '
        + '典型于 dk 不被本车机认可（如扫码下发的是手表端 dk 而车端等的是手机端 dk）。'
        + '建议：重新扫码授权一次；若仍如此，把日志发我分析帧差异。',
      session: null,
    };
  }

  /**
   * 发车控帧（须先 run() 认证通过且连接未断）。
   *
   * @param cmd DkCmd.UNLOCK / LOCK / …
   * @returns 成功返回执行结果描述；失败抛异常
   */
  async sendCtrl(dev: ble.GattClientDevice,
                 sendChar: ble.BLECharacteristic,
                 cmd: number): Promise<string> {
    const s: DkSession | null = this.session;
    if (s === null) {
      throw new Error('没有有效 DK 会话（先认证）');
    }
    const fr: Uint8Array = DkWatchCrypto.buildCtrlFrame(
      s.dkHex, s.carRandom8, s.appRandom8, cmd, s.counter);
    const base: number = BleDownlink.rxCursor();
    // ★ v22：busy 重试——CCCD 订阅等并发写会占用 GATT（"operation is busy"，
    //   18:48:56 实测：解锁帧与订阅写同毫秒并发 → 蓝牙直控冤死降级云端）。
    //   车机没收到帧 = counter 未消耗 → **重写同一 counter**，写成功才 ++。
    // ★ v53.3（P2 修复）：19:04-19:05 实录 3×300ms 固定间隔不够（订阅回调
    //   未完成型占用持续 >900ms）→ 改递增退避 300/800/1500ms（总窗 ~2.6s），
    //   预算硬封顶 12s 内占用增量可控。根治版（GATT 写串行队列）留 v54+。
    const BUSY_BACKOFF_MS: number[] = [300, 800, 1500];
    let usedCounter: number = s.counter;
    let written: boolean = false;
    for (let attempt: number = 0; attempt < 3 && !written; attempt++) {
      try {
        sendChar.characteristicValue = fr.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        written = true;
        usedCounter = s.counter;
        s.counter++;
        Logger.add('[DK] >> 车控帧 cmd=0x' + DkWatchCrypto.hex2(cmd)
          + ' counter=' + usedCounter + ' ' + DkWatchCrypto.bytesHex(fr));
      } catch (e) {
        const m: string = (e as Error).message;
        // ★ v23：错误匹配扩展——busy 之外，"only after the previous callback"
        // （订阅回调未完成）同属瞬态占用，都可重写。
        if ((m.indexOf('busy') >= 0 || m.indexOf('only after the previous callback') >= 0)
          && attempt < 2) {
          const gap: number = BUSY_BACKOFF_MS[attempt];
          Logger.add('[DK] 写入瞬态失败（' + m + '），' + gap + 'ms 后重写（第 ' + (attempt + 1) + ' 次）');
          await DkAuthImpl.sleep(gap);
          continue;
        }
        // ★ 3.16.77 对齐：写入层失败（非 busy 瞬态占用）同样按"复用失败"上报，
        //   由上层新建连接补偿 —— 僵尸长连接上原地重试永远写不进去。
        throw new DkReuseError('车控帧写入失败：' + m);
      }
    }
    if (!written) {
      throw new DkReuseError('车控帧写入失败：多次重试仍 busy');
    }
    // 等 0x24 E5：code 在 data[5]（raw[10:12]），**命令回显在 data[4]（raw[8:10]）**
    //
    // ★★★ 2026-10-28（用户：「锁车动作显示车机上锁成功，但实际没有锁车」）：
    //   旧实现取「base 之后第一条 CTRL 帧」就认它的 code —— **从不校验这条回执是不是
    //   本次指令的**（日志里打了 cmdEcho 却没用）。实测真机帧：
    //     上锁 0x07 → A55A24E5 **07** 01 ...    熄火 0x09 → A55A24E5 **09** 01 ...
    //     解锁 0x05 → A55A24E5 **05** 01 ...
    //   一旦上一条指令的迟到回执落进等待窗口（熄火下电、链路重连时很常见），
    //   就会把「解锁已被受理」当成本次「上锁成功」—— 台账写"车机执行成功"，
    //   车其实没锁。这是纯粹的假确认，必须按 cmdEcho 严格配对。
    //   兼容：echo=0x00 视为车机未回显（老固件），此时退回旧行为，只认 code。
    const t0: number = Date.now();
    let cursor: number = base;
    let mismatched: number = 0;
    while (Date.now() - t0 < 3000) {
      await DkAuthImpl.sleep(100);
      const f = BleDownlink.frameAfter(DownCmd.CTRL, cursor);
      if (f === null || f.raw.length < 12) {
        continue;
      }
      // 推进游标：同一帧不再重复判定（frameAfter 是"取第一条"，不推进会死循环）
      cursor = f.seq > 0 ? f.seq : (cursor + 1);
      const echo: number = DkAuthImpl.byteAt(f.raw, 4);
      const code: number = DkAuthImpl.byteAt(f.raw, 5);
      Logger.add('[DK] << 24E5 cmdEcho=0x' + DkWatchCrypto.hex2(echo)
        + ' code=' + code + ' ' + f.raw);
      if (echo !== 0 && echo !== cmd) {
        mismatched++;
        Logger.add('[DK] 丢弃非本次指令的回执（cmdEcho=0x' + DkWatchCrypto.hex2(echo)
          + ' ≠ 本次 0x' + DkWatchCrypto.hex2(cmd) + '，疑似上一条指令的迟到回执）');
        continue;
      }
      if (code === 1) {
        return '车机执行成功（0x24E5 code=1，counter=' + usedCounter + '）';
      }
      throw new Error('车机拒绝执行：code=' + code + '（帧 ' + f.raw + '）');
    }
    // ★ 3.16.77 对齐：连接活着却等不到回执 = 典型"链路假活"（isLive 撒谎），
    //   抛 DkReuseError 让上层走「新建连接+认证+重发同一码」补偿。
    throw new DkReuseError('车机未回执行结果帧（3s 超时' +
      (mismatched > 0 ? '，期间丢弃 ' + mismatched + ' 条非本次指令的回执' : '') +
      '）—— 若是熄火类指令，车已到位时可能幂等无回执');
  }

  static byteAt(rawHex: string, byteIdx: number): number {
    const v: number = parseInt(rawHex.substring(byteIdx * 2, byteIdx * 2 + 2), 16);
    return isNaN(v) ? -1 : v;
  }

  static hexSlice(rawHex: string, fromByte: number, toByte: number): Uint8Array {
    return DkWatchCrypto.hexToBytes(rawHex.substring(fromByte * 2, toByte * 2)) ?? new Uint8Array(0);
  }

  static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }
}

export const DkAuth = new DkAuthImpl();
