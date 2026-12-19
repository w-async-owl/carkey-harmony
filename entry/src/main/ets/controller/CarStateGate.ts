/**
 * 车况门控（★ 2.05 新增，移植自安卓 CarStateGate 的核心判据）。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────
 *   2.04 的锁车拦截只有一条：自动链里「15 分钟内见过后备箱开着」。
 *   于是：
 *     · 手动锁车 / 卡片锁车 / 通知锁车 **完全不判门**；
 *     · 四门开着也照发锁车，车机答 code=1 但门其实没锁上；
 *     · 人走远后车况停刷，拦截又因为"数据不新鲜"失效。
 *
 * ── 三条判据（与安卓同源）──────────────────────────────────────────────
 *   ① **长记忆**：15 分钟内亲眼见过「门开着 / 后备箱开着」→ 拒绝锁车。
 *      人走远后车况停刷也照样拦得住（这是记忆而不是"当前帧"）。
 *   ② **新鲜优先**：记忆说开着，但 30 秒内的新车况明确说「四门全关 + 后备箱关」
 *      → 以新鲜为准放行。解决"门明明关好了却锁不上"。
 *   ③ **超时默认执行**：车况过期 / 从没取到 / 字段没上报 → 放行。
 *      锁车是安全动作，宁可多下一次，不能因为"没看到"就永远不锁。
 *
 * ── 设计约束 ────────────────────────────────────────────────────────────
 *   · 纯逻辑，不 import 任何 @kit / 系统 API ⇒ 可在 Node 里直接跑单测
 *     （见 tools/test_car_state_gate.mjs）。
 *   · 只读快照，不主动拉云端；记录由 AppState.updateCarStatus 统一喂入。
 *   · 时间参数全部注入 `now`，便于测试跨零点/跨窗口。
 */

/** 门控只依赖这些字段（CarStatus 结构上满足它）。 */
export interface GateStatus {
  locked: number;
  doorKnownN: number;
  doorOpenN: number;
  trunkClosed: number;
  speedKmh: number;
  movingAt: number;
  updateAt: number;
  /** 车端测量时刻（秒，0=未知）。用于过滤"车机休眠后云端重发的旧帧"。 */
  dataTime: number;
}

export type GateKind = 'pass' | 'block' | 'done';

export interface GateDecision {
  kind: GateKind;
  action: string;
  /** 人类可读原因（直接进台账 / toast）。 */
  why: string;
  /** 判定依据（诊断日志用，可空）。 */
  evidence: string;
}

const YES = 1;
const NO = 0;

export class CarStateGate {
  /** 车况"新鲜"窗口：30 秒（云端轮询 15s 一拍，两拍内算新鲜）。 */
  static readonly FRESH_MS: number = 30 * 1000;
  /** 车门开启记忆：15 分钟（覆盖"开门下车 → 走远 → 车况停刷"）。 */
  static readonly DOOR_MEMO_MS: number = 15 * 60 * 1000;
  /** 后备箱开启记忆：15 分钟（防夹，安卓同值）。 */
  static readonly TRUNK_MEMO_MS: number = 15 * 60 * 1000;
  /** 非锁车动作的运行中阈值（km/h）：2 以内视为静止（传感器抖动）。 */
  static readonly SPEED_BLOCK_KMH: number = 2;

  private static last: GateStatus | null = null;
  private static lastAt: number = 0;
  private static lastDoorOpenAt: number = 0;
  private static lastDoorOpenN: number = 0;
  private static lastTrunkOpenAt: number = 0;

  /** 测试 / 换账号 / 换车时清空。 */
  static reset(): void {
    CarStateGate.last = null;
    CarStateGate.lastAt = 0;
    CarStateGate.lastDoorOpenAt = 0;
    CarStateGate.lastDoorOpenN = 0;
    CarStateGate.lastTrunkOpenAt = 0;
  }

  /**
   * 喂一帧车况。只接受带 updateAt 的帧；**旧帧不能覆盖新帧**
   * （蓝牙帧与云端帧并发到达时，"最后写入者赢"会把新鲜度打回去）。
   */
  static record(s: GateStatus): void {
    if (s === null || s === undefined) {
      return;
    }
    if (s.updateAt <= 0) {
      return;
    }
    if (CarStateGate.lastAt > 0 && s.updateAt < CarStateGate.lastAt) {
      return;
    }
    CarStateGate.last = s;
    CarStateGate.lastAt = s.updateAt;

    const now: number = Date.now();
    const fresh: boolean = now - s.updateAt <= CarStateGate.FRESH_MS;

    // 车机休眠后云端会重发"停车前最后一帧"，dataTime 很旧 —— 这种帧不能给
    // 15 分钟记忆续命，否则人已经回来关好门，拦截还一直挂着。
    // dataTime 缺失（0）时按"可采信"处理：蓝牙帧没有云端时间戳，宁严勿漏。
    const dtAgeSec: number = s.dataTime > 0 ? (now / 1000 - s.dataTime) : -1;
    const measuredFresh: boolean = dtAgeSec < 0 || dtAgeSec < 10 * 60;
    if (s.doorKnownN > 0 && s.doorOpenN > 0 && measuredFresh) {
      CarStateGate.lastDoorOpenAt = s.updateAt;
      CarStateGate.lastDoorOpenN = s.doorOpenN;
    }
    if (s.trunkClosed === NO && measuredFresh) {
      CarStateGate.lastTrunkOpenAt = s.updateAt;
    }
    // 新鲜帧明确"全关"时清掉后备箱记忆，避免用户关好箱后还要等 15 分钟。
    // 车门记忆不清：它只在"新鲜帧也确认全关"时才被绕过（见 gate），
    // 清掉反而会让随后到来的一帧旧数据重新打开拦截窗口。
    if (fresh && s.trunkClosed === YES) {
      CarStateGate.lastTrunkOpenAt = 0;
    }
  }

  /** 当前快照（诊断 / 测试用）。 */
  static snapshot(): GateStatus | null {
    return CarStateGate.last;
  }

  /**
   * 控车前门控。
   *
   * @param action 与 CarCommands 同名（unlock/lock/trunk_close/...）
   * @param now    注入时钟（默认 Date.now，测试可传固定值）
   */
  static gate(action: string, now: number = Date.now()): GateDecision {
    // ── 1) 非锁车动作：只拦"确认在行驶中" ─────────────────────────────
    //    与 2.04 的 manualControl 同口径：movingAt 只在新鲜帧测到车速>3 时刷新，
    //    停车 75s 后自然放行；powerGear/空调开着都不算"行驶"。
    if (action !== 'lock') {
      const s0: GateStatus | null = CarStateGate.last;
      if (s0 !== null && s0.speedKmh > CarStateGate.SPEED_BLOCK_KMH) {
        return {
          kind: 'block',
          action: action,
          why: '车辆行驶中（' + Math.round(s0.speedKmh) + ' km/h），已拦截',
          evidence: 'speed=' + s0.speedKmh
        };
      }
      return { kind: 'pass', action: action, why: '', evidence: '' };
    }

    const s: GateStatus | null = CarStateGate.last;
    if (s === null) {
      return { kind: 'pass', action: action, why: '', evidence: '无车况' };
    }
    const fresh: boolean = now - s.updateAt <= CarStateGate.FRESH_MS;
    const freshAllClosed: boolean = fresh && s.doorKnownN > 0 && s.doorOpenN === 0 &&
      s.trunkClosed === YES;

    // ── 2) 后备箱（防夹）──────────────────────────────────────────────
    if (CarStateGate.lastTrunkOpenAt > 0 &&
      now - CarStateGate.lastTrunkOpenAt <= CarStateGate.TRUNK_MEMO_MS) {
      const freshTrunkClosed: boolean = fresh && s.trunkClosed === YES;
      if (!freshTrunkClosed) {
        const ago: number = Math.floor((now - CarStateGate.lastTrunkOpenAt) / 1000);
        return {
          kind: 'block',
          action: action,
          why: '后备箱开启中（' + ago + 's 前观测到）→ 不执行锁车，请先关好后备箱',
          evidence: 'trunkOpenAt=' + CarStateGate.lastTrunkOpenAt
        };
      }
    }

    // ── 3) 四门（★ 2.05 新增）─────────────────────────────────────────
    if (CarStateGate.lastDoorOpenAt > 0 &&
      now - CarStateGate.lastDoorOpenAt <= CarStateGate.DOOR_MEMO_MS) {
      const freshDoorsClosed: boolean = fresh && s.doorKnownN > 0 && s.doorOpenN === 0;
      if (!freshDoorsClosed) {
        const ago: number = Math.floor((now - CarStateGate.lastDoorOpenAt) / 1000);
        return {
          kind: 'block',
          action: action,
          why: '车门未关好（' + CarStateGate.lastDoorOpenN + ' 扇开着，' +
            ago + 's 前观测到）→ 不执行锁车，请先关好车门',
          evidence: 'doorOpenN=' + CarStateGate.lastDoorOpenN +
            ' doorOpenAt=' + CarStateGate.lastDoorOpenAt
        };
      }
    }

    // ── 4) 新鲜帧明确"门 + 箱全关" → 放行（记忆作废）──────────────────
    if (freshAllClosed) {
      return { kind: 'pass', action: action, why: '', evidence: 'fresh all closed' };
    }

    // ── 5) 数据过期 / 字段未上报 → 默认放行 ───────────────────────────
    return { kind: 'pass', action: action, why: '', evidence: fresh ? 'fresh unknown' : 'stale' };
  }
}
