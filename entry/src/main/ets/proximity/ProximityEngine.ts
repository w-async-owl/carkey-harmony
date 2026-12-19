import { ProximityConfig } from './ProximityConfig';
import { Logger } from '../common/Logger';
import { Forensics } from '../common/Forensics';
import { Preferences } from '../common/Preferences';

/**
 * ★ 重点：RSSI 邻近判定引擎（v53 重写信号处理层，状态机骨架沿用 v51）。
 *
 * ── v53 改了什么（每条都有依据，见《方案 v53》§1.2）──────────────────────
 *  ① 补 **EMA**（α=0.4）：此前只有中值窗口，缺最后一级平滑。
 *     Springer 10.1007/s44430-026-00041-5（13 组真机）证明
 *     「中值 → EMA」能把反射尖峰压掉，同时 α=0.4 不牺牲响应速度。
 *  ② near/far/weak **统一用 EMA 判据**（此前 near 用 rawConn、far 用 med，
 *     同一判定两套口径，阈值附近自相矛盾）。
 *  ③ **自适应有效下界**：floor = median(90s 可读样本) - 12dB，夹在 [-100,-80]。
 *     地下车库比露天低 15-25dB，固定 -95 在车库等于「永远无效」。
 *  ④ **消除 [-94,-81] 判定死区**：旧代码 `med===MIN_SAFE_INTEGER → return`
 *     会让这个区间既不解锁也不锁车。v53 改为「用最后可信值 + 超时收敛」。
 *  ⑤ **锁车改概率窗口**：12 轮窗口内 ≥10 轮判远才锁（抗反射尖峰）。
 *  ⑥ **BOOTSTRAP 态**：解决"云端车况拉不到 → UNKNOWN 永久吸收 → 永不锁也不解"。
 *     从未见过 NEAR 时进 BOOTSTRAP，允许在**三条件同时成立**下判远锁车。
 *  ⑦ **actionBusy 改为"仅冻结 FAR 推进"**：控车占用期 RSSI 不可信，
 *     但占用期读到的样本仍进中值/EMA（否则窗口被清空，结束后要重新攒）。
 *
 * ── v53.1 冒烟审查修复 ──────────────────────────────────────────────────
 *  A（P0）**陈旧信号不得产生判定**：断连后 EMA 冻结在断连前的值，旧版会拿
 *     这个冻结值继续喂 nearStreak，把 FAR 拉回 NEAR 误解锁，并与 §① 失联
 *     判远形成解锁/锁车乒乓。现在判定输入必须来自本轮新鲜证据（usable/readable），
 *     无新鲜证据的轮不产生任何 streak，锁车只能靠 §① 失联超时（真实连接证据）。
 *  B（P1）**busy 期窗口双计修复**：旧版 §② 在 busy 期间照常推窗，结束后又把
 *     busyFarHits 追加进 farWindowHits —— 双计会让动作刚结束就满足窗口提前锁车。
 *     busyFarHits 机制整体删除（窗口从未被清空，无需补偿）。
 *
 * 数据源 = GATT 连接态 RSSI（GattProbe 提供），不再读广播。
 */
export enum ProxState {
  NEAR = 'near',
  FAR = 'far',
  UNKNOWN = 'unknown',
  /** ★ v53 新增：冷启动、没有任何历史依据时的降级态。
   *  可判 FAR（需三条件），可判 NEAR（同样三条件），但不参与"曾经靠近过"的假设。 */
  BOOTSTRAP = 'bootstrap',
}

/** ★ v54：趋势窗采样点（EMA 轨迹，用于斜率判定）。 */
interface TrendPt {
  t: number;
  v: number;
}

/** 每轮喂给引擎的输入。 */
export interface ProximityInput {  connected: boolean;       // GattProbe 是否连上
  connRssi: number;         // 连接态 RSSI（无效时 = ProximityConfig.RSSI_INVALID）
  lastAliveAt: number;      // GattProbe 最近一次读回**可用** RSSI 的时刻（0 = 从未）
  actionBusy: boolean;      // 控车执行中 → 冻结 FAR 推进
  enterThreshold: number;   // 进入(解锁)阈值
  exitThreshold: number;    // 离开(锁车)阈值
  roundGapMs: number;       // 本轮距上一轮的时间（冻结检测用）
  /**
   * ★ v53：Preferences.debounceN() —— 此前是死配置（UI 能调、引擎不读）。
   * 可选是为了不破坏既有调用点（RssiRecorder 回放等），缺省时引擎用Config 默认值。
   */
  nearConfirm?: number;
  farConfirm?: number;
  /**
   * ★ 2026-10-26：锁车概率窗口命中数（最近 24 轮内命中几次即判远离，默认 15）。
   * 与「连续 farConfirm 轮」是 OR 关系：两者先到先算。不传则行为与原常量完全一致。
   */
  farWindowHits?: number;
  /** ★ v53：最近一次收到车机下行帧的时刻（0 = 从未）。BOOTSTRAP 判远的三条件之一。 */
  lastFrameAt?: number;
  /** ★ v53：是否有控车正在执行（BOOTSTRAP 判远的三条件之一）。 */
  pendingAction?: boolean;
}

export class ProximityEngine {
  currentState: ProxState = ProxState.UNKNOWN;
  lastRssi: number = -100;
  lastRssiAvg: number = Number.NaN;
  /** ★ v53：EMA 平滑值（真正用于判定的主值）。 */
  lastSmooth: number = Number.NaN;
  /** ★ v53：当前自适应有效下界（供 UI 与取证看）。 */
  lastFloor: number = ProximityConfig.RSSI_VALID_MIN;
  proximity: string = '安全区域';
  nearStreak: number = 0;
  farStreak: number = 0;
  handshakeVerified: boolean = false;
  /** ★ v53：概率窗口内的"判远"命中数。 */
  farWindowHits: number = 0;
  /** ★ v53 修正：真正的滑动窗口（12 位，1=判远 0=其他）。v53 初版只累加不清窗，
   *  等于退化成「累计 10 次判远就锁」，20 轮远离必然打满 12，尖峰完全没被抑制。 */
  private farWindow: boolean[] = [];
  /** ★ v53：BOOTSTRAP 判远连续计数。 */
  bootstrapFarStreak: number = 0;

  /** 靠近 → 解锁；远离 → 锁车。由守护注入实际动作（蓝牙直控优先 → 云端兜底）。 */
  onNear?: () => void;
  onFar?: () => void;

  /**
   * ★ 2026-10-31（用户：「操作日志中每次因为蓝牙信号触发执行的阈值显示在最后」）：
   * 最近一次**判定达成**时刻的触发信号值（EMA 取整，0 = 无有效值）。
   * 在 >>> 靠近 / >>> 远离 落笔的同一瞬间写入 —— autoAction 紧随其后读它，
   * 把这个值写进控车台账（CmdLogEntry.rssi），操作日志详情尾部就能显示
   * 「… · 4.6s · 信号-83dBm」，事后复盘一眼看出这次动作是被哪个信号值触发的。
   * 注意：只在 onNear/onFar 触发前更新；BOOTSTRAP→NEAR 等不触发动作的迁移不动它。
   */
  lastTriggerEma: number = 0;

  private connWindow: number[] = [];
  private floorWindow: number[] = [];
  private ema: number = Number.NaN;
  /** ★ 2026-10-17：波形净化链的状态（抗干扰 → 突变过滤 → 曲率平滑）。 */
  private stepPrev: number = Number.NaN;
  private curvPrev: number = Number.NaN;
  private curvPrev2: number = Number.NaN;
  /** 本轮弯折（dB，二阶差分绝对值）；无样本时 NaN。 */
  private curvNow: number = Number.NaN;
  /** 抗干扰连续丢弃计数：连续丢弃超过 3 轮说明是真突变，清窗重建。 */
  private outlierStreak: number = 0;
  private lastSeenAt: number = 0;
  /** ★ v53：最后一个可用样本（-99..-1），用于死区兜底判定。 */
  private lastUsableRssi: number = Number.NaN;
  private lastUsableAt: number = 0;
  private inHysteresis: boolean = false;
  /** ★ v54：EMA 轨迹窗（TREND_WINDOW_MS），斜率判定数据源。 */
  private trendWin: TrendPt[] = [];
  /** ★ v54：最近一次"强靠近"的 EMA 值与时刻（plunge 守卫的基准）。 */
  private strongNearVal: number = Number.NaN;
  private strongNearAt: number = 0;
  /** ★ v54：车内骤降守卫挂起截止时刻（0 = 未挂起）。挂起期内判远只观察不锁车。 */
  private plungeHoldUntil: number = 0;

  get lastSeenAtValue(): number { return this.lastSeenAt; }
  get hysteresis(): boolean { return this.inHysteresis; }
  /** ★ v54：当前趋势斜率（dB/s，正=信号增强）。样本不足返回 NaN。 */
  get currentSlope(): number { return this.slope(); }

  reset(): void {
    this.currentState = ProxState.UNKNOWN;
    this.lastRssi = -100;
    this.lastRssiAvg = Number.NaN;
    this.lastSmooth = Number.NaN;
    this.lastFloor = ProximityConfig.RSSI_VALID_MIN;
    this.proximity = '安全区域';
    this.nearStreak = 0;
    this.farStreak = 0;
    this.farWindowHits = 0;
    this.farWindow = [];
    this.bootstrapFarStreak = 0;
    this.handshakeVerified = false;
    this.connWindow = [];
    this.floorWindow = [];
    this.ema = Number.NaN;
    this.stepPrev = Number.NaN;
    this.curvPrev = Number.NaN;
    this.curvPrev2 = Number.NaN;
    this.curvNow = Number.NaN;
    this.outlierStreak = 0;
    this.lastSeenAt = 0;
    this.lastUsableRssi = Number.NaN;
    this.lastUsableAt = 0;
    this.inHysteresis = false;
    this.trendWin = [];
    this.strongNearVal = Number.NaN;
    this.strongNearAt = 0;
    this.plungeHoldUntil = 0;
  }

  /**
   * ★ v53：由守护显式播种初始状态（自愈链用，替代"只能等云端"）。
   * @param state 目标状态
   * @param src来源标记（仅日志/取证）
   */
  seed(state: ProxState, src: string): void {
    if (this.currentState !== ProxState.UNKNOWN &&
      this.currentState !== ProxState.BOOTSTRAP) {
      return;
    }
    this.currentState = state;
    this.proximity = state === ProxState.NEAR ? '靠近'
      : (state === ProxState.FAR ? '远离' : '待定');
    Forensics.seed(src, state === ProxState.NEAR ? 'near'
      : (state === ProxState.FAR ? 'far' : 'bootstrap'));
    Logger.add('[邻近] 播种 ' + state + '（来源 ' + src + '，不触发任何动作）');
  }

  /** ★ v53：进入 BOOTSTRAP 降级态（车况与历史都不可用时的纯 BLE 方案）。 */
  toBootstrap(reason: string): void {
    if (this.currentState !== ProxState.UNKNOWN) return;
    this.currentState = ProxState.BOOTSTRAP;
    this.proximity = '待定';
    Forensics.seed(reason, 'bootstrap');
    Logger.add('[邻近] 进入 BOOTSTRAP 降级态（' + reason +
      '）：改用纯 BLE 判定，锁车需满足连续远+车机帧+无控车三条件');
  }

  /** 每轮（约 0.5s）调用一次，推进判定。 */
  tick(input: ProximityInput): void {
    const now = Date.now();
    const enterThreshold = input.enterThreshold;
    const exitThreshold = input.exitThreshold;
    const nearConfirm = Math.max(1, input.nearConfirm !== undefined
      ? input.nearConfirm : ProximityConfig.CONN_NEAR_CONFIRM);
    const farConfirm = Math.max(1, input.farConfirm !== undefined
      ? input.farConfirm : ProximityConfig.CONN_FAR_CONFIRM);
    /** ★ 2026-10-26：概率窗口命中数可调（默认仍 15/24，不传则行为完全不变）。 */
    const farWindowNeed = Math.max(1, input.farWindowHits !== undefined
      ? input.farWindowHits : ProximityConfig.FAR_WINDOW_HITS);
    const lastFrameAt = input.lastFrameAt !== undefined ? input.lastFrameAt : 0;
    const pendingAction = input.pendingAction !== undefined ? input.pendingAction : false;

    const connOk = input.connected;
    const rawConn = input.connRssi;

    // ── 自适应有效下界（先算，本轮所有判据都用它）─────────────────────
    // 依据：地下车库整体比露天低 15-25dB；PLOS 实测滤波后 σ≈1.6-1.9dB。
    // 样本不足时用固定兜底值，够用后再自适应。
    const floor: number = this.resolveFloor();
    this.lastFloor = floor;

    // 可读：协议层面读到了（-127..-1）；可用：够强能通信（≥ floor）
    const readable: boolean = connOk && rawConn >= -127 && rawConn <= -1;
    const usable: boolean = readable && rawConn >= floor;

    if (usable) {
      this.lastSeenAt = now;
      this.lastUsableRssi = rawConn;
      this.lastUsableAt = now;
      this.pushFloorSample(rawConn);
    }

    // ★ v53 关键修正：**不再提前 return**。
    //   旧代码在 med 无效时直接 return，导致 RSSI 落在 [-94,-81]（比离开阈值弱、
    //   比有效下界强）时既不解锁也不锁车，状态永久冻结。
    //   现在改为：用最后可信值参与判定 + 靠 CONN_LOST_LOCK_MS 兜底收敛。
    // ★ 2026-10-17：波形净化链（安卓 AdvancedConfig 的 4 个滤波参数在鸿蒙端的落点）。
    //   rawConn → ① 抗干扰（脉冲丢弃）→ ② 中值窗 → ③ 突变过滤 → ④ 曲率平滑 → EMA。
    //   顺序不能换：先丢脉冲再做中值，中值窗才不会被一个野值污染 8 轮（2 秒）。
    let med: number = Number.NaN;
    this.curvNow = Number.NaN;
    if (usable) {
      const clean: number = this.outlierGate(rawConn);
      if (!isNaN(clean)) {
        const shaped: number = this.shapeSample(clean);
        med = this.pushConnSample(shaped);
        if (!isNaN(med)) {
          this.ema = isNaN(this.ema) ? med
            : (ProximityConfig.EMA_ALPHA * med + (1 - ProximityConfig.EMA_ALPHA) * this.ema);
        }
      } else {
        // 抗干扰丢弃：本轮没有新样本，EMA 保持上一轮值（不推进判定，但也不算失联）。
        med = Number.NaN;
      }
    }
    const bend: number = isNaN(this.curvNow) ? 0 : this.curvNow;
    // ★ v54：EMA 轨迹进趋势窗（判定斜率用）。
    // ★★★ 3.16.22：趋势解锁开启时窗长按用户设置的「趋势跨度」走（最长 300s），
    //   关闭时仍用固定的 8s 短窗（斜率判定，与优化前完全一致）。
    if (!isNaN(this.ema)) {
      this.trendWin.push({ t: now, v: this.ema });
      const winMs: number = Math.max(ProximityConfig.TREND_WINDOW_MS,
        Preferences.nearTrendEnabled() ? Preferences.nearTrendWinSec() * 1000 : 0);
      while (this.trendWin.length > 1 && now - this.trendWin[0].t > winMs) {
        this.trendWin.shift();
      }
    }

    // ★ v53 修正 + v53.1 细化：无效读数归位 -100；weakEdge（探针口径可通信、
    //   仅被自适应 floor 压住）保留真实读数 —— 它是有效判远证据，取证要能看到。
    const weakEdge: boolean = readable && !usable &&
      rawConn >= ProximityConfig.RSSI_VALID_MIN;
    this.lastRssi = (usable || weakEdge) ? rawConn : -100;
    this.lastRssiAvg = med;
    this.lastSmooth = this.ema;
    this.handshakeVerified = usable;

    const thawed = input.roundGapMs > ProximityConfig.CONN_FREEZE_GAP_MS;

    // ── ① 失联超时 → 判走远 ─────────────────────────────────────────
    // 路径 A：曾经 NEAR（沿用 v12 护栏）
    // 路径 B：BOOTSTRAP 三条件（v53 新增，解决"从没判过就永远不锁"）
    if (!usable && !thawed && input.lastAliveAt > 0) {
      const aliveMs = now - input.lastAliveAt;
      if (aliveMs >= ProximityConfig.CONN_LOST_LOCK_MS) {
        if (this.currentState === ProxState.NEAR) {
          this.transitFar('lost', '连接已失联 ' +
            Math.floor(aliveMs / 1000) + 's ≥ ' +
            (ProximityConfig.CONN_LOST_LOCK_MS / 1000) + 's');
          return;
        }
        if (this.currentState === ProxState.BOOTSTRAP) {
          const hasFrame = lastFrameAt > 0 &&
            (now - lastFrameAt) <= ProximityConfig.BOOTSTRAP_FRAME_WINDOW_MS;
          if (hasFrame && !pendingAction) {
            this.transitFar('lost', 'BOOTSTRAP 失联 ' +
              Math.floor(aliveMs / 1000) + 's + 车机帧新鲜 + 无控车');
            return;
          }
        }
      }
    }

    // ── ② 三段迟滞 + 统一判据（★ v53.1：只信本轮新鲜证据）────────────
    //   usable   → EMA 是本轮刚更新的，用它判 near/far/mid；
    //   weakEdge → 探针口径"可通信"（≥ RSSI_VALID_MIN）但低于自适应 floor：
    //              这是 v53 weakHit 要救的真死区（真远但被 floor 压住），同权 far；
    //   其余     → 含 rawConn < RSSI_VALID_MIN（探针都判"不可通信"，如 -99）：
    //              不产生任何 streak（⑩ 护栏：极弱读数≠走远证据，防人体遮挡误锁），
    //              锁车交给 §① 失联超时（此档 lastAliveAt 不被刷新，30s 照样锁）。
    let flag = 'none';
    if (usable && !isNaN(med)) {
      // ★ v54：强靠近基准更新（plunge 守卫的锚点）。
      if (this.ema >= ProximityConfig.STRONG_NEAR_RSSI) {
        this.strongNearVal = this.ema;
        this.strongNearAt = now;
      }
      // ★ 3.16.22「趋势解锁」旁路：揣兜/遮挡导致 EMA 始终上不到 enterThreshold 时，
      //   只要「净提升 ≥ TREND_NEAR_GAIN_DB + 非单点跳变」也认走近（同样累计 nearStreak）。
      //   只在 FAR 态生效（trendNearHit 内部已卡），且**只影响解锁方向**；
      //   走远锁车仍走下面的 exitThreshold 分支，一点没松。
      const trendNear: boolean = this.ema < enterThreshold && this.trendNearHit();
      if (this.ema >= enterThreshold || trendNear) {
        // ★ 2026-10-17（prox.curvNearMaxDb「走近平滑门限」）：**首次**上穿进入阈值
        //   那一步，若弯折超过门限 ⇒ 判为毛刺穿越，本轮不计靠近（保持 mid 迟滞），
        //   等下一轮形状平顺了再确认。已处于 nearStreak 中的轮次不受影响 ——
        //   门限只拦"跨越那一步"，不拦持续靠近。
        //   趋势旁路已自带曲率门（trendNearHit 内部），不再叠 curvNearMaxDb。
        if (this.nearStreak === 0 && !trendNear && bend > ProximityConfig.CURV_NEAR_MAX_DB) {
          this.nearStreak = 0;
          this.farStreak = 0;
          flag = 'mid';
        } else {
          this.nearStreak++;
          this.farStreak = 0;
          flag = 'near';
          // ★ v54：信号已回到 NEAR 区 → 车内骤降守卫解除（人又贴近了）。
          this.plungeHoldUntil = 0;
        }
      } else if (this.ema <= exitThreshold) {
        // ★ 2026-10-17（prox.curvFarMaxDb「走远平滑门限」）：下穿离开阈值那一步
        //   弯折过大 ⇒ 本轮不记判远。人离开是衰减+遮挡+多径，弯折天然大，
        //   所以默认门限（14dB）比走近端（8dB）宽，避免真走远被误拦导致漏锁。
        if (this.farStreak === 0 && bend > ProximityConfig.CURV_FAR_MAX_DB) {
          this.nearStreak = 0;
          this.farStreak = 0;
          flag = 'mid';
        } else {
          this.farStreak++;
          this.nearStreak = 0;
          flag = 'far';
          // ★ v54：骤降检测——强靠近后短窗内大幅下跌 = 疑似"人坐进车内"
          //   （19:06 实录：-58→-83 十几秒、走远是 1-3 分钟缓降，形态可分）。
          if (this.strongNearAt > 0 && !isNaN(this.strongNearVal)
            && (now - this.strongNearAt) <= ProximityConfig.PLUNGE_WINDOW_MS
            && (this.strongNearVal - this.ema) >= ProximityConfig.PLUNGE_DROP_DB) {
            if (now >= this.plungeHoldUntil) {
              this.plungeHoldUntil = now + ProximityConfig.PLUNGE_HOLD_MS;
              Logger.add('[邻近] ⚠ 检测到骤降（强near ' + num0(this.strongNearVal)
                + ' → ' + num0(this.ema) + '，' + Math.round(now - this.strongNearAt) / 1000
                + 's 内）→ 疑似入车，锁车挂起 ' + (ProximityConfig.PLUNGE_HOLD_MS / 1000) + 's');
              Forensics.state(this.stateName(), this.stateName(), 'plunge', 0);
            }
            this.strongNearAt = 0; // 一次性触发，防每轮重置挂起期
          }
        }
      } else {
        this.nearStreak = 0;
        this.farStreak = 0;
        flag = 'mid';
      }
      this.pushWindow(flag === 'far');
    } else if (weakEdge) {
      this.farStreak++;
      this.nearStreak = 0;
      flag = 'weak';
      this.pushWindow(true);
    } else {
      this.nearStreak = 0;
      this.farStreak = 0;
      flag = 'none';
      // 无效轮同样推窗（推 0），否则窗口会被"冻结"在旧的判远计数上
      this.pushWindow(false);
    }
    this.inHysteresis = flag === 'mid';

    // ★ v53：控车占用期冻结动作推进（§④⑤⑥ 在 busy return 之后，天然不可达）。
    //   样本与窗口照常推进（§② 先于本检查执行）—— v53.1 修复：删除 busyFarHits
    //   补偿机制，旧版窗口已推过一遍、结束后又追加一遍，双计会提前满足窗口。
    if (input.actionBusy) {
      Forensics.tick(this.stateName(), rawConn, med, this.ema, this.nearStreak,
        this.farStreak, floor, 'busy');
      return;
    }

    // ── ③ UNKNOWN 静默感知（v51 修复：UNKNOWN 是吸收态）──────────────
    if (this.currentState === ProxState.UNKNOWN && this.nearStreak >= nearConfirm) {
      this.currentState = ProxState.NEAR;
      this.proximity = '靠近';
      Logger.add('[邻近] 初次感知信号良好（EMA=' + this.ema + '，连续 ' +
        this.nearStreak + ' 轮）→ NEAR（静默感知，不触发解锁）');
      Forensics.state('unknown', 'near', 'seed', 0);
    }

    // ── ④ BOOTSTRAP 判远（三条件）────────────────────────────────────
    if (this.currentState === ProxState.BOOTSTRAP && this.nearStreak >= nearConfirm) {
      // BOOTSTRAP 下"靠近"是可信的（人在车边，信号强），但**不触发解锁**——
      //   解锁必须"曾经远离"，否则 App 一打开人就在车边会误解锁（v12 教训）。
      this.currentState = ProxState.NEAR;
      this.proximity = '靠近';
      Forensics.state('bootstrap', 'near', 'seed', 0);
      Logger.add('[邻近] BOOTSTRAP → NEAR（信号持续良好，判定可恢复；不触发解锁）');
    }
    // ★ v53.1：flag 现在只由本轮新鲜证据产生（far=EMA 新鲜判远 / weak=可读极弱），
    //   无需再查 judgeValid —— 无证据轮 flag='none'，天然不累计。
    if (this.currentState === ProxState.BOOTSTRAP &&
      (flag === 'far' || flag === 'weak')) {
      this.bootstrapFarStreak++;
    } else if (this.currentState === ProxState.BOOTSTRAP) {
      this.bootstrapFarStreak = 0;
    }
    if (this.currentState === ProxState.BOOTSTRAP &&
      this.bootstrapFarStreak >= ProximityConfig.BOOTSTRAP_FAR_CONFIRM) {
      const hasFrame = lastFrameAt > 0 &&
        (now - lastFrameAt) <= ProximityConfig.BOOTSTRAP_FRAME_WINDOW_MS;
      if (hasFrame && !pendingAction) {
        this.bootstrapFarStreak = 0;
        this.transitFar('far', 'BOOTSTRAP 连续 ' +
          ProximityConfig.BOOTSTRAP_FAR_CONFIRM + ' 轮远 + 车机帧新鲜 + 无控车');
        return;
      }
    }

    // ── ⑤ FAR → NEAR 才解锁（v12 护栏，绝不放宽）────────────────────
    // ★ v54：趋势加速——nearStreak 期间斜率 ≥ TREND_UP_MIN（信号增强中，正在
    //   走近）→ 确认轮数减 2（IIFAA 式快速响应）；站定不动（斜率平坦）→ 原节奏。
    //   EMA/中值两级滤波本身提供防抖，快速档不牺牲误解锁安全性。
    if (this.currentState === ProxState.FAR) {
      const slopeNow: number = this.slope();
      const need: number = (!isNaN(slopeNow) && slopeNow >= ProximityConfig.TREND_UP_MIN)
        ? Math.max(1, nearConfirm - 2) : nearConfirm;
      if (this.nearStreak >= need) {
        this.currentState = ProxState.NEAR;
        this.proximity = '靠近';
        this.plungeHoldUntil = 0;
        Forensics.state('far', 'near', 'near', need * ProximityConfig.SCAN_ROUND_MS);
        const byTrend: boolean = this.ema < enterThreshold;
        Logger.add('>>> 靠近（' + (byTrend
          ? '趋势解锁：EMA=' + num0(this.ema) + ' 未到阈值 ' + enterThreshold +
            '，但净提升达标'
          : 'EMA=' + num0(this.ema) + ' ≥ 进入阈值 ' + enterThreshold) +
          '，连续 ' + this.nearStreak + ' 轮（需 ' + need + '），斜率=' +
          (isNaN(slopeNow) ? 'nan' : slopeNow.toFixed(1)) + 'dB/s）→ 解锁 <<<');
        this.lastTriggerEma = isFinite(this.ema) ? Math.round(this.ema) : 0;
        this.onNear?.();
        return;
      }
    }

    // ── ⑥ NEAR → FAR 锁车：概率窗口 OR 快速兜底 ──────────────────────
    if (this.currentState === ProxState.NEAR) {
      const winHit = this.farWindowHits >= farWindowNeed;
      // ★ v54：快速兜底加趋势门控——斜率 ≥ TREND_RECOVER_MIN（信号明显回升，
      //   遮挡恢复/人折返）→ 停用 quickHit，只留概率窗口（窗口对回升轮会推 0，
      //   自然拦住）；真走远时斜率深负，quickHit 照常。
      const slopeNow: number = this.slope();
      const recovering: boolean = !isNaN(slopeNow) && slopeNow >= ProximityConfig.TREND_RECOVER_MIN;
      const quickHit = !recovering &&
        this.farStreak >= Math.max(farConfirm, ProximityConfig.CONN_FAR_CONFIRM);
      if (winHit || quickHit) {
        // ★ v54：车内骤降守卫——怀疑窗内压制 quickHit 快速锁（瞬态遮挡不再
        //   1 秒误锁）；概率窗口（20/24 持续判远 ≈ 6s）不受影响，真走远
        //   最多晚 ~4s 补锁。信号回 NEAR 自动解除。
        if (quickHit && !winHit && now < this.plungeHoldUntil) {
          Forensics.tick(this.stateName(), rawConn, med, this.ema, this.nearStreak,
            this.farStreak, floor, 'plunge');
          return;
        }
        // ★ 2026-10-26：窗口阈值可调后日志带上当前门槛，排障时不用再猜是哪套参数。
        const why: string = winHit ? '概率窗口命中 ' + this.farWindowHits + '/' + farWindowNeed
          : '连续 ' + this.farStreak + ' 轮';
        this.transitFar(flag === 'weak' ? 'weak' : 'far',
          why + '：EMA=' + num0(this.ema) + ' 阈值=' + exitThreshold +
          ' farStreak=' + this.farStreak + ' winHits=' + this.farWindowHits);
        return;
      }
    }

    Forensics.tick(this.stateName(), rawConn, med, this.ema, this.nearStreak,
      this.farStreak, floor, flag);
  }

  /** NEAR/BOOTSTRAP/UNKNOWN → FAR 的唯一迁移出口（含日志与取证）。 */
  private transitFar(flag: string, reason: string): void {
    const from: string = this.stateName();
    this.currentState = ProxState.FAR;
    this.proximity = '远离';
    this.nearStreak = 0;
    this.farStreak = 0;
    this.farWindowHits = 0;
    this.farWindow = [];
    this.bootstrapFarStreak = 0;
    Forensics.state(from, 'far', flag, 0);
    Logger.add('>>> 远离（' + reason + '）→ 锁车 <<<');
    this.lastTriggerEma = isFinite(this.ema) ? Math.round(this.ema) : 0;
    this.onFar?.();
  }

  private stateName(): string {
    const n = this.currentState;
    const s = n === ProxState.NEAR ? 'near'
      : n === ProxState.FAR ? 'far'
        : n === ProxState.BOOTSTRAP ? 'bootstrap' : 'unknown';
    return s;
  }

  /**
   * ★ v53 修正：推进判远滑动窗口并重算命中数。
   *
   * v53 初版的 bug：只在"判远轮" `farWindowHits++`，从不因 near/mid 轮回退，
   * 于是语义退化成「累计 10 次判远就锁」—— 只要持续远离，尖峰根本拦不住。
   * 现在改为**每轮必推**（far/weak 推 1，其余推 0），满 12 从头部滑出，
   * 命中数每次重算，"12 轮内 ≥10 轮判远"才是真的窗口语义。
   */
  private pushWindow(isFar: boolean): void {
    this.farWindow.push(isFar);
    while (this.farWindow.length > ProximityConfig.FAR_WINDOW_ROUNDS) {
      this.farWindow.shift();
    }
    let hits = 0;
    for (const h of this.farWindow) {
      if (h) hits++;
    }
    this.farWindowHits = hits;
  }

  /**
   * ★ 2026-10-17（prox.outlierDb「抗干扰强度」）：脉冲干扰闸门。
   *
   * 判据：新样本与**当前中值窗中位数**偏离超过 OUTLIER_DB ⇒ 判为一次性脉冲
   * （手机翻面、人体遮挡、旁边别的 2.4G 源、多径相消），本轮丢弃、不进中值窗。
   *
   * 防"把真突变当干扰永久拦住"：连续丢弃超过 3 轮 ⇒ 认定是真的环境变化
   * （例如人真的走远了），清空中值窗让它重新收敛，不会卡在旧电平上。
   */
  private outlierGate(v: number): number {
    if (this.connWindow.length < ProximityConfig.CONN_WINDOW) {
      return v;  // 窗还没满，没有可信基准，不拦
    }
    const sorted = [...this.connWindow].sort((a, b) => a - b);
    const cur = sorted[Math.floor(sorted.length / 2)];
    if (Math.abs(v - cur) <= ProximityConfig.OUTLIER_DB) {
      this.outlierStreak = 0;
      return v;
    }
    this.outlierStreak++;
    if (this.outlierStreak > 3) {
      Logger.add('[滤波] 连续 ' + this.outlierStreak + ' 轮偏离中值 ' + Math.round(v - cur) +
        'dB（>' + ProximityConfig.OUTLIER_DB + '）→ 判为真实变化，清窗重建');
      this.connWindow = [];
      this.outlierStreak = 0;
      return v;
    }
    Logger.add('[滤波] 丢弃脉冲样本 ' + v + 'dBm（偏离中值 ' + Math.round(v - cur) +
      'dB > ' + ProximityConfig.OUTLIER_DB + '，连续第 ' + this.outlierStreak + ' 轮）');
    return Number.NaN;
  }

  /**
   * ★ 2026-10-17：波形整形（prox.stepJumpDb 突变过滤 + prox.curvFilterDb 曲率平滑）。
   *
   * ① 突变过滤：相邻两个净化样本单步差超过 STEP_JUMP_DB ⇒ 按 ±该值夹住。
   *    拦的是"一步跳 20dB"的形态（翻面/反射/换手），但又**不丢弃** ——
   *    真·快步走近时连续几轮各走 10dB，仍能在几百毫秒内跟上，不会误伤。
   * ② 曲率平滑：二阶差分（弯折）超过 CURV_FILTER_DB ⇒ 向上一帧回拉一半。
   *    这是改**波形本身**（画出来不再有尖峰），不是判定时事后拦。
   *    样本不足 3 帧不生效；门限 ≤ 0 视为关闭。
   *
   * 同时把本轮弯折写进 this.curvNow，供「走近/走远平滑门限」在**穿越阈值那一步**使用。
   */
  private shapeSample(v: number): number {
    let out: number = v;
    // ① 突变过滤
    if (!isNaN(this.stepPrev)) {
      const d: number = out - this.stepPrev;
      const lim: number = ProximityConfig.STEP_JUMP_DB;
      if (Math.abs(d) > lim) {
        out = this.stepPrev + (d > 0 ? lim : -lim);
      }
    }
    // ② 曲率平滑（三帧二阶差分）
    this.curvNow = Number.NaN;
    if (!isNaN(this.curvPrev) && !isNaN(this.curvPrev2)) {
      const curv: number = Math.abs(out - 2 * this.curvPrev + this.curvPrev2);
      this.curvNow = curv;
      const lim2: number = ProximityConfig.CURV_FILTER_DB;
      if (lim2 > 0 && curv > lim2) {
        out = (out + this.curvPrev) / 2;
      }
    }
    this.curvPrev2 = this.curvPrev;
    this.curvPrev = out;
    this.stepPrev = out;
    return out;
  }

  /** 把连接态样本喂进中位数窗口，返回当前中位数。 */
  private pushConnSample(v: number): number {
    this.connWindow.push(v);
    while (this.connWindow.length > ProximityConfig.CONN_WINDOW) {
      this.connWindow.shift();
    }
    const sorted = [...this.connWindow].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  /** 自适应下界窗口（90 秒可读样本）。 */
  private pushFloorSample(v: number): void {
    this.floorWindow.push(v);
    while (this.floorWindow.length > ProximityConfig.FLOOR_WINDOW) {
      this.floorWindow.shift();
    }
  }

  /**
   * ★★★ 3.16.22（反馈）：「趋势 + 曲率」解锁判据 —— 只在「趋势解锁」开关打开时生效。
   *
   * 为什么需要：手机**揣兜 / 被身体遮挡**会让同一物理位置的信号整体弱 10~15dB，
   * 而判定窗只有 10dB（进 -70 / 离 -80）⇒ 部分用户贴到车边也上不去阈值（罚站）。
   *
   * 判据（两条都满足才认走近）：
   *   ① 净提升：当前 EMA − 窗内最低值 ≥ TREND_NEAR_GAIN_DB（默认 8dB）；
   *   ② 曲率：这一步不是突变窜过来的 —— 窗内样本数 ≥ 3 且净提升不是
   *      单点跳变（最近一个采样步的涨幅不超过总提升的 80%，防瞬时干扰冒充走近）。
   *
   * ⚠ 只用于**解锁**方向（安全方向）；离开自动锁车仍走阈值 + 持续确认，一点没松。
   *
   * 另外两个硬门（调用点已保证，这里再兜一层，防以后误改）：
   *   · 必须 **FAR → NEAR** 阶段（FAR 态才可能触发解锁，NEAR/BOOTSTRAP/UNKNOWN 不认）；
   *   · 必须接近窗口最长跨度（nearTrendWinSec，默认 10s 起）—— 跨度过短时窗内
   *     最低值几乎是"刚过去的一瞬"，净提升天然虚高，等于没门槛。
   */
  private trendNearHit(): boolean {
    if (!Preferences.nearTrendEnabled() || this.currentState !== ProxState.FAR) {
      return false;
    }
    if (this.trendWin.length < 3 || isNaN(this.ema)) {
      return false;
    }
    // 跨度门：窗内样本必须真的铺开（避免刚启动时 3 个样本挤在 1s 内）
    const spanMs: number = this.trendWin[this.trendWin.length - 1].t - this.trendWin[0].t;
    if (spanMs < Math.min(ProximityConfig.NEAR_TREND_MIN_SPAN_MS,
      Preferences.nearTrendWinSec() * 1000)) {
      return false;
    }
    let lowest: number = this.trendWin[0].v;
    let last: TrendPt = this.trendWin[0];
    for (let i = 1; i < this.trendWin.length; i++) {
      const p: TrendPt = this.trendWin[i];
      if (p.v < lowest) {
        lowest = p.v;
      }
      last = p;
    }
    const gain: number = this.ema - lowest;
    if (gain < ProximityConfig.TREND_NEAR_GAIN_DB) {
      return false;
    }
    // 曲率门：最后一步涨幅不得占掉总提升的绝大部分（>80% = 疑似单点跳变）
    const lastStep: number = this.ema - last.v;
    if (gain > 0 && lastStep / gain > 0.8 && this.trendWin.length <= 4) {
      return false;
    }
    Logger.add('[趋势解锁] 净提升 ' + gain.toFixed(1) + 'dB ≥ ' +
      ProximityConfig.TREND_NEAR_GAIN_DB + 'dB（基准 ' + lowest.toFixed(0) +
      '，当前 ' + this.ema.toFixed(0) + '，样本 ' + this.trendWin.length + '）→ 认走近');
    return true;
  }

  /**
   * 取趋势窗首尾两点做一次差分（窗已限 8s，噪声贡献 < 0.7dB/s）。
   * 样本 < 2 或时间跨度异常时返回 NaN（调用方须判 isNaN 后走保守路径）。
   */
  private slope(): number {
    if (this.trendWin.length < 2 || isNaN(this.ema)) {
      return Number.NaN;
    }
    const first: TrendPt = this.trendWin[0];
    const dtMs: number = Date.now() - first.t;
    if (dtMs < 500) {
      return Number.NaN; // 跨度太短，差分噪声过大
    }
    return (this.ema - first.v) * 1000 / dtMs;
  }

  /**
   * ★ v53 自适应有效下界。
   *
   * 样本 < 20 个时用固定兜底（刚启动还不敢自适应）；
   * 否则 floor = median - 12dB，再夹在 [FLOOR_MIN, FLOOR_MAX]。
   *
   * ★ v53 修正（实测发现的严重缺陷）：**加一道硬约束**——
   *   floor 永远不得高于「判远阈值 - FLOOR_EXIT_GAP」。
   *   起因：强信号（-60）会把 floor 窗口灌满，算出 median-12 = -72，
   *   就算clamp 到 FLOOR_MAX，clamp 值若高于判远阈值就会出现
   *   「越靠近过车，之后走远反而读不到信号」的自锁死循环。
   *   这条约束从结构上排除了「判远路径不可达」的可能。
   */
  private resolveFloor(): number {
    if (this.floorWindow.length < 20) {
      return ProximityConfig.RSSI_VALID_MIN;
    }
    const sorted = [...this.floorWindow].sort((a, b) => a - b);
    const med: number = sorted[Math.floor(sorted.length / 2)];
    let f: number = med - ProximityConfig.FLOOR_OFFSET;
    if (f < ProximityConfig.FLOOR_MIN) f = ProximityConfig.FLOOR_MIN;
    if (f > ProximityConfig.FLOOR_MAX) f = ProximityConfig.FLOOR_MAX;
    // 硬约束：判远阈值下沿再留 8dB 余量，保证「读得到→ 能判远」永远成立
    const hardCap: number = ProximityConfig.DEFAULT_EXIT - ProximityConfig.FLOOR_EXIT_GAP;
    if (f > hardCap) f = hardCap;
    return f;
  }
}

function num0(v: number): string {
  if (typeof v !== 'number' || isNaN(v)) return 'nan';
  return String(Math.round(v));
}