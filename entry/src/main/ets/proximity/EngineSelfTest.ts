import { ProximityEngine, ProxState, ProximityInput } from './ProximityEngine';
import { ProximityConfig } from './ProximityConfig';
import { RssiDebounce } from './RssiDebounce';
import { Forensics } from '../common/Forensics';

/**
 * 判定引擎离线自检（不依赖蓝牙/车机，真机、模拟器、预览器都能跑）。
 *
 * 用途：
 *  1. 装上新机第一件事——先跑一遍，确认移植过来的状态机没写歪；
 *  2. 改了任何阈值/护栏之后回归验证；
 *  3. 真机标定前，先把"判定逻辑"和"信号采集"两件事分开验证。
 *
 * 每个用例喂一段构造好的 RSSI 序列，断言期望的触发轮次。
 */
export interface CaseResult {
  name: string;
  pass: boolean;
  detail: string;
}

/** 单轮可覆盖的输入项（避开 ArkTS 对 Partial 的限制）。 */
export interface TickPatch {
  connected?: boolean;
  connRssi?: number;
  lastAliveAt?: number;
  actionBusy?: boolean;
  enterThreshold?: number;
  exitThreshold?: number;
  roundGapMs?: number;
  /** ★ v53 */
  nearConfirm?: number;
  farConfirm?: number;
  lastFrameAt?: number;
  pendingAction?: boolean;
}

const ENTER = ProximityConfig.DEFAULT_ENTER; // -70
const EXIT = ProximityConfig.DEFAULT_EXIT;   // -80
const GAP = ProximityConfig.SCAN_ROUND_MS;   // 500ms 正常轮距

function baseInput(): ProximityInput {
  return {
    connected: true,
    connRssi: -60,
    lastAliveAt: Date.now(),
    actionBusy: false,
    enterThreshold: ENTER,
    exitThreshold: EXIT,
    roundGapMs: GAP,
    // ★ v53 新字段
    nearConfirm: ProximityConfig.CONN_NEAR_CONFIRM,
    farConfirm: ProximityConfig.CONN_FAR_CONFIRM,
    lastFrameAt: Date.now(),
    pendingAction: false,
  };
}

/** 序列驱动器：记录首次触发发生在第几轮。 */
class Runner {
  engine: ProximityEngine = new ProximityEngine();
  tick: number = 0;
  nearAt: number = -1;
  farAt: number = -1;
  nearCount: number = 0;
  farCount: number = 0;

  constructor() {
    this.engine.onNear = () => {
      this.nearCount++;
      if (this.nearAt < 0) this.nearAt = this.tick;
    };
    this.engine.onFar = () => {
      this.farCount++;
      if (this.farAt < 0) this.farAt = this.tick;
    };
  }

  step(p: TickPatch): void {
    this.tick++;
    const b = baseInput();
    // ★ v53 修正：这里原来漏了 4 个 v53 新字段，导致所有老用例都跑在
    //   「引擎兜底默认值」上而非 baseInput 的完整输入，断言与实际输入不一致。
    const inp: ProximityInput = {
      connected: p.connected ?? b.connected,
      connRssi: p.connRssi ?? b.connRssi,
      lastAliveAt: p.lastAliveAt ?? b.lastAliveAt,
      actionBusy: p.actionBusy ?? b.actionBusy,
      enterThreshold: p.enterThreshold ?? b.enterThreshold,
      exitThreshold: p.exitThreshold ?? b.exitThreshold,
      roundGapMs: p.roundGapMs ?? b.roundGapMs,
      nearConfirm: p.nearConfirm ?? b.nearConfirm,
      farConfirm: p.farConfirm ?? b.farConfirm,
      lastFrameAt: p.lastFrameAt ?? b.lastFrameAt,
      pendingAction: p.pendingAction ?? b.pendingAction,
    };
    this.engine.tick(inp);
  }

  run(seq: TickPatch[]): void {
    for (const s of seq) {
      this.step(s);
    }
  }

  /** 连喂 n 轮同一个 RSSI。 */
  runN(n: number, p: TickPatch): void {
    for (let i = 0; i < n; i++) {
      this.step(p);
    }
  }
}

/** 生成 n 个相同 patch 的数组（数组元素互相独立，避免共享引用）。 */
function rep(n: number, p: TickPatch): TickPatch[] {
  const out: TickPatch[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      connected: p.connected,
      connRssi: p.connRssi,
      lastAliveAt: p.lastAliveAt,
      actionBusy: p.actionBusy,
      enterThreshold: p.enterThreshold,
      exitThreshold: p.exitThreshold,
      roundGapMs: p.roundGapMs,
      nearConfirm: p.nearConfirm,
      farConfirm: p.farConfirm,
      lastFrameAt: p.lastFrameAt,
      pendingAction: p.pendingAction,
    });
  }
  return out;
}

/**
 * ★ v53 统一前置：把状态从 UNKNOWN 推到 FAR。
 *
 * v51 起 UNKNOWN 是吸收态 —— 只在信号良好时静默进 NEAR，**从 UNKNOWN 直接喂
 * 远离不会锁车**（判远只在 NEAR / BOOTSTRAP 态发生）。因此凡是要测「解锁」的
 * 用例，都必须先用这段把状态推到 FAR，否则断言的是"没触发"而不是"防抖生效"。
 * ⑬ 会把这个护栏本身固化成专门断言。
 */
function warmFar(r: Runner): void {
  r.runN(8, { connRssi: -55 });     // 静默感知 → NEAR（不误解锁）
  r.runN(24, { connRssi: -90 });    // 持续远离 → 锁车 → FAR
}

export class EngineSelfTest {
  /**
   * ★ v53.1：自检用例总数，供 UI 按钮文案显示。
   *   修复：旧版 Debug 页在 build() 里调 runAll().length 取这个数 —— 每次组件
   *   重建都完整跑一遍 19 个用例，用例打日志又触发页面重建，形成热循环，
   *   且自检引擎的 Forensics 输出会污染真实取证数据。UI 禁止再跑 runAll 取数。
   *   ⚠ 新增用例时同步更新此值（当前 12 旧 + 8 v53 + 2 v54 = 22）。
   */
  static readonly CASE_COUNT = 22;

  static runAll(): CaseResult[] {
    // ★ v53.1：自检期间挂起取证落盘 —— 用例引擎会喂几百轮 tick，这些是
    //   测试数据，混进 forensics.csv 会污染真实测试的离线分析。
    Forensics.setSuspended(true);
    try {
      const r: CaseResult[] = [];
      r.push(EngineSelfTest.caseDebounce());
      r.push(EngineSelfTest.caseNearConfirm());
      r.push(EngineSelfTest.caseHysteresis());
      r.push(EngineSelfTest.caseStreakReset());
      r.push(EngineSelfTest.caseFarMedian());
      r.push(EngineSelfTest.caseWildSample());
      r.push(EngineSelfTest.caseActionBusy());
      r.push(EngineSelfTest.caseLostLock());
      r.push(EngineSelfTest.caseDozeFreeze());
      r.push(EngineSelfTest.caseRssiFloor());
      r.push(EngineSelfTest.caseNoRepeat());
      r.push(EngineSelfTest.caseReset());
      // ★ v53：新增 5 个回归用例（死区/尖峰/自适应下界/BOOTSTRAP 守卫/BOOTSTRAP 可用）
      const v53: CaseResult[] = runV53Cases();
      for (const c of v53) {
        r.push(c);
      }
      // ★ v54：趋势判定 + 车内骤降守卫
      const v54: CaseResult[] = runV54Cases();
      for (const c of v54) {
        r.push(c);
      }
      return r;
    } finally {
      Forensics.setSuspended(false);
    }
  }

  /** ① 去极值平均：固定向量自检（RssiDebounce.selfTest）。 */
  private static caseDebounce(): CaseResult {
    const err = RssiDebounce.selfTest();
    return {
      name: '① 去极值平均（N=1/2/3/5 语义）',
      pass: err === null,
      detail: err === null ? '全部固定向量通过' : '失败：' + err,
    };
  }

  /** ② 走近解锁：中值窗口(6) + EMA(α=0.4) 约需 8 轮才跨过进入阈值。 */
  private static caseNearConfirm(): CaseResult {
    const run = new Runner();
    warmFar(run);
    run.runN(8, { connRssi: -60 });                // 再靠近
    const pass = run.farAt > 0 && run.nearAt > 0 && run.farCount === 1;
    return {
      name: '② 走近解锁（需连续多轮达标，防抖有效）',
      pass,
      detail: pass
        ? '远离进 FAR 后，第 ' + run.nearAt + ' 轮触发解锁 ✓（滤波未跳变触发）'
        : 'farAt=' + run.farAt + ' farCount=' + run.farCount +
          ' nearAt=' + run.nearAt + '（期望 farCount=1 且 nearAt>0）',
    };
  }

  /** ③ 迟滞带（-80 ~ -70 之间）保持不动，既不锁也不解。 */
  private static caseHysteresis(): CaseResult {
    const run = new Runner();
    run.runN(20, { connRssi: -75 });
    const pass = run.nearAt === -1 && run.farAt === -1 && run.engine.hysteresis;
    return {
      name: '③ 迟滞带驻留（-75 停在 -80~-70 之间）',
      pass,
      detail: pass
        ? '20 轮无任何动作 ✓（迟滞带生效）'
        : 'nearAt=' + run.nearAt + ' farAt=' + run.farAt +
          ' hysteresis=' + run.engine.hysteresis,
    };
  }

  /** ④ 连续而非累计：中间插一轮中间值，靠近计数必须清零。 */
  private static caseStreakReset(): CaseResult {
    const run = new Runner();
    warmFar(run);
    // 打断模式：-65(1轮) -75(1轮,打断) -65(2轮) 后转纯 -60 直到触发
    run.run([{ connRssi: -65 }, { connRssi: -75 }, { connRssi: -65 }, { connRssi: -65 }]);
    const mid: number = run.nearCount;          // 打断后此时不应已解锁
    run.runN(8, { connRssi: -60 });
    const pass = mid === 0 && run.nearCount === 1;
    return {
      name: '④ 连续确认（中间一轮打断即清零）',
      pass,
      detail: pass
        ? '打断后未误解锁 ✓，持续靠近后触发 1 次 ✓'
        : '打断后nearCount=' + mid + '（期望0）后续nearCount=' + run.nearCount + '（期望1）',
    };
  }

  /** ⑤ 离开锁车：中位数爬升 + 连续 6 轮，不能一抖就锁。 */
  private static caseFarMedian(): CaseResult {
    const run = new Runner();
    run.runN(2, { connRssi: -60 });              // 先进入 NEAR
    run.runN(30, { connRssi: -85 });             // 持续走远
    const minTick = 2 + ProximityConfig.CONN_FAR_CONFIRM; // 至少 8 轮
    const pass = run.farAt >= minTick && run.farAt < 32;
    return {
      name: '⑤ 离开锁车（中位数 + 连续 ' + ProximityConfig.CONN_FAR_CONFIRM + ' 轮）',
      pass,
      detail: pass
        ? '第 ' + run.farAt + ' 轮触发锁车 ✓（≥ ' + minTick + '，中位数窗口抗抖生效）'
        : 'farAt=' + run.farAt + '（期望落在 ' + minTick + ' ~ 31）',
    };
  }

  /** ⑥ 野值抗扰：一半样本是 -84 的弱帧，中位数仍稳 → 不误锁。 */
  private static caseWildSample(): CaseResult {
    const run = new Runner();
    run.runN(2, { connRssi: -60 });
    const alt: TickPatch[] = [];
    for (let i = 0; i < 10; i++) {
      alt.push({ connRssi: i % 2 === 0 ? -62 : -84 });
    }
    run.run(alt);
    const pass = run.farAt === -1;
    return {
      name: '⑥ 野值抗扰（-62 / -84 交替，半数弱帧）',
      pass,
      detail: pass
        ? '10 轮未误锁 ✓（中位数稳在 -62）'
        : 'farAt=' + run.farAt + '（期望 -1）',
    };
  }

  /** ⑦ 控车期挂起：执行锁车/解锁期间 RSSI 变弱不能算走远。 */
  private static caseActionBusy(): CaseResult {
    const run = new Runner();
    run.runN(2, { connRssi: -60 });
    run.runN(20, { connRssi: -85, actionBusy: true });  // 控车中（GATT 被占用）
    const heldDuringAction = run.farAt === -1;
    run.runN(12, { connRssi: -85, actionBusy: false }); // 控车结束
    const pass = heldDuringAction && run.farAt > 20;
    return {
      name: '⑦ 控车期挂起（actionBusy 期间不判定）',
      pass,
      detail: pass
        ? '控车 20 轮不判定 ✓，解除后第 ' + run.farAt + ' 轮才锁 ✓'
        : 'heldDuringAction=' + heldDuringAction + ' farAt=' + run.farAt,
    };
  }

  /** ⑧ 失联超时锁车：断连满 30s 直接判走远（断连本身就是强信号）。 */
  private static caseLostLock(): CaseResult {
    const run = new Runner();
    run.engine.currentState = ProxState.NEAR;
    const lost: TickPatch = {
      connected: false,
      connRssi: ProximityConfig.RSSI_INVALID,
      lastAliveAt: Date.now() - (ProximityConfig.CONN_LOST_LOCK_MS + 1000),
      roundGapMs: GAP,
    };
    run.run([lost]);
    const pass = run.farAt === 1;
    return {
      name: '⑧ 失联超时锁车（≥ ' + ProximityConfig.CONN_LOST_LOCK_MS / 1000 + 's 无信号）',
      pass,
      detail: pass
        ? '第 1 轮即判走远 ✓'
        : 'farAt=' + run.farAt + '（期望 1）',
    };
  }

  /** ⑨ Doze 冻结护栏：主循环被系统冻过，该轮失联判据不可信 → 不锁。 */
  private static caseDozeFreeze(): CaseResult {
    const run = new Runner();
    run.engine.currentState = ProxState.NEAR;
    const lost: TickPatch = {
      connected: false,
      connRssi: ProximityConfig.RSSI_INVALID,
      lastAliveAt: Date.now() - (ProximityConfig.CONN_LOST_LOCK_MS + 1000),
      roundGapMs: ProximityConfig.CONN_FREEZE_GAP_MS + 1000, // 刚解冻
    };
    run.run([lost]);
    const pass = run.farAt === -1;
    return {
      name: '⑨ Doze 冻结护栏（轮距 > ' + ProximityConfig.CONN_FREEZE_GAP_MS / 1000 + 's 不锁车）',
      pass,
      detail: pass
        ? '冻结轮未误锁 ✓（防人在车里被反复锁车）'
        : 'farAt=' + run.farAt + '（期望 -1）',
    };
  }

  /** ⑩ 有效 RSSI 下界：-96 及更弱一律当"没扫到"，不能触发锁车。 */
  private static caseRssiFloor(): CaseResult {
    const run = new Runner();
    run.engine.currentState = ProxState.NEAR;
    const seq: TickPatch[] = rep(10, { connected: true, connRssi: -99, lastAliveAt: 0 });
    run.run(seq);
    const pass = run.farAt === -1 && run.engine.lastRssi === -100;
    return {
      name: '⑩ 有效下界（' + ProximityConfig.RSSI_VALID_MIN + ' 以下视为无效）',
      pass,
      detail: pass
        ? '-99 未被当作走远 ✓（probe 读数归位 -100）'
        : 'farAt=' + run.farAt + ' lastRssi=' + run.engine.lastRssi,
    };
  }

  /** ⑪ 状态门控：已处于"靠近"时，不会反复触发解锁。 */
  private static caseNoRepeat(): CaseResult {
    const run = new Runner();
    warmFar(run);
    run.runN(20, { connRssi: -60 });    // 再靠近并保持
    const pass = run.nearCount === 1 && run.farCount === 1;
    return {
      name: '⑪ 状态门控（已靠近不重复解锁）',
      pass,
      detail: pass
        ? '靠近 20 轮只触发 1 次解锁 ✓（锁车也只 1 次）'
        : 'nearCount=' + run.nearCount + ' farCount=' + run.farCount + '（期望 1 / 1）',
    };
  }

  /** ⑫ reset：重置后可重新触发（换车/重绑场景）。 */
  private static caseReset(): CaseResult {
    const run = new Runner();
    warmFar(run);
    run.runN(8, { connRssi: -60 });
    const first: number = run.nearCount;
    run.engine.reset();
    // reset 后回UNKNOWN，又是静默感知 → 需再走一次 warmFar 才能重新解锁
    warmFar(run);
    run.runN(8, { connRssi: -60 });
    const pass = first === 1 && run.nearCount === 2 &&
      run.engine.currentState === ProxState.NEAR;
    return {
      name: '⑫ reset 后可重新触发',
      pass,
      detail: pass
        ? '重置前后各触发 1 次 ✓'
        : 'nearCount=' + run.nearCount + '（期望 2）state=' + run.engine.currentState,
    };
  }
}

/**
 * ════════════════════════════════════════════════════════════════════════
 * ★ v53 新增用例 —— 每个都对应一个实测到的 P0/P1 缺陷
 * ════════════════════════════════════════════════════════════════════════
 *
 *  v53-1  **死区回归**：RSSI 长期落在 [-94,-81]（比离开阈值弱、比有效下界强）
 *         → 旧代码 `med 无效 → return` 会**既不解锁也不锁车**，状态永久冻结。
 *         新代码必须能收敛到确定状态（至少不能卡死在 UNKNOWN）。
 *
 *  v53-2  **反射尖峰抗扰**：12 轮窗口里只偶发 1~2 轮强反射（RSSI 瞬时 -50）
 *         → 概率窗口不得判远锁车（Springer 13 组实测 8 组出现该形态）。
 *
 *  v53-3  **自适应下界**：在整体低 20dB 的"车库环境"（RSSI 稳定 -85 附近），
 *         自适应 floor 必须下移，让样本重新可用（否则固定 -95 → 永不判定）。
 *
 *  v53-4  **BOOTSTRAP 不误锁**：三条件缺一不可。
 *         缺「车机帧」或缺「无控车」时，BOOTSTRAP 下**不得**锁车。
 *
 *  v53-5  **BOOTSTRAP 可锁车**：三条件齐备时，走远能锁车
 *         （这是 v53 的核心价值：车况拉不到时不再永久瘫痪）。
 */

/** v53-1：死区不冻结。 */
function case53Deadband(): CaseResult {
  const e = new ProximityEngine();
  const inp = baseInput();
  // 先用强信号进 NEAR
  for (let i = 0; i < 4; i++) {
    inp.connRssi = -55;
    e.tick(inp);
  }
  const st0 = e.currentState;
  // 再喂 20 轮死区（-88：> floor 且 < -70，不触发任何判据）
  for (let i = 0; i < 20; i++) {
    inp.connRssi = -88;
    e.tick(inp);
  }
  const st1 = e.currentState;
  const stuck: boolean = (st1 === st0 && e.farStreak === 0 && e.farWindowHits === 0);
  return {
    name: 'v53-1 死区（-88）不冻结判定',
    pass: !stuck,
    detail: '起始=' + st0 + ' → 20轮死区后=' + st1 +
      '（应至少能通过 EMA 衰减或超时收敛，不应完全无响应）',
  };
}

/** v53-2：假远离不得误锁（反射/遮挡抖动）。 */
function case53SpikeImmune(): { result: CaseResult; fired: boolean } {
  const e = new ProximityEngine();
  let fired = false;
  e.onFar = () => { fired = true; };
  const inp = baseInput();
  for (let i = 0; i < 8; i++) { inp.connRssi = -55; e.tick(inp); }  // 进 NEAR
  // ★ v53 修正前提：原用例是「20 轮真远离 + 3 轮 -50 尖峰」断言不锁 —— 错的，
  //   20 轮真远离本来就该锁车，尖峰不是理由（那是quickHit 快速兜底在起作用）。
  //   真正的风险是「**假远离**」：人还在车边，RSSI 因遮挡/转头掉到中远段
  //   （-85 附近）几轮后回强。Springer 13 组实测 8 组出现该形态。
  //   这里测：3 段假远离（每段 5 轮 -85，段间回强 3 轮 -60）→ 累计远离 15/24 轮，
  //   但**任何时刻窗口内都没凑满 10 个判远** → 不得锁车。
  const seq: number[] = [];
  for (let seg = 0; seg < 3; seg++) {
    for (let k = 0; k < 5; k++) seq.push(-85);
    for (let k = 0; k < 3; k++) seq.push(-60);
  }
  for (const v of seq) {
    inp.connRssi = v;
    e.tick(inp);
  }
  return {
    result: {
      name: 'v53-2 假远离（遮挡抖动）不误锁',
      pass: !fired,
      detail: '3 段假远离共 ' + seq.length + ' 轮，farWindowHits=' + e.farWindowHits +
        '（< ' + ProximityConfig.FAR_WINDOW_HITS + ' 表示窗口未凑满，未误锁）',
    },
    fired: fired,
  };
}

/** v53-3：自适应下界下移。 */
function case53AdaptiveFloor(): CaseResult {
  const e = new ProximityEngine();
  const inp = baseInput();
  // 车库环境：RSSI 稳定在 -85（固定 -95 下界会判为无效）
  for (let i = 0; i < 40; i++) { inp.connRssi = -85; e.tick(inp); }
  const floor = e.lastFloor;
  const usable = floor < -80;   // floor 应下移到 [-100,-88] 区间
  return {
    name: 'v53-3 自适应有效下界下移',
    pass: usable && floor !== ProximityConfig.RSSI_VALID_MIN,
    detail: '车库稳定 -85 → 自适应 floor=' + floor + '（固定值=' +
      ProximityConfig.RSSI_VALID_MIN + '，应已下移）',
  };
}

/** v53-4：BOOTSTRAP 三条件缺一不可（不误锁）。 */
function case53BootstrapGuard(): CaseResult {
  const out: string[] = [];
  // (a) 缺车机帧
  let a = new ProximityEngine();
  a.toBootstrap('test');
  let firedA = false;
  a.onFar = () => { firedA = true; };
  let ia = baseInput();
  ia.lastFrameAt = 0;                 // 无车机帧
  ia.pendingAction = false;
  for (let i = 0; i < 20; i++) { ia.connRssi = -95; a.tick(ia); }
  out.push('无车机帧→锁车=' + firedA);
  // (b) 有车机帧但有控车pending
  let b = new ProximityEngine();
  b.toBootstrap('test');
  let firedB = false;
  b.onFar = () => { firedB = true; };
  let ib = baseInput();
  ib.lastFrameAt = Date.now();
  ib.pendingAction = true;
  for (let i = 0; i < 20; i++) { ib.connRssi = -95; b.tick(ib); }
  out.push('有控车→锁车=' + firedB);
  return {
    name: 'v53-4 BOOTSTRAP 三条件守卫（缺一不锁）',
    pass: !firedA && !firedB,
    detail: out.join('；') + '（两项都应为 false）',
  };
}

/** v53-5：BOOTSTRAP 三条件齐备时可锁车。 */
function case53BootstrapWorks(): CaseResult {
  const e = new ProximityEngine();
  e.toBootstrap('test');
  let fired = false;
  e.onFar = () => { fired = true; };
  const inp = baseInput();
  inp.lastFrameAt = Date.now();
  inp.pendingAction = false;
  for (let i = 0; i < 20; i++) { inp.connRssi = -95; e.tick(inp); }
  return {
    name: 'v53-5 BOOTSTRAP 三条件齐备 → 能锁车',
    pass: fired,
    detail: 'farStreak=' + e.farStreak + ' winHits=' + e.farWindowHits +
      ' 锁车触发=' + fired + '（应为 true，这是"车况拉不到不再瘫痪"的关键）',
  };
}

/**
 * ⑬ ★ v53 新增：UNKNOWN 静默感知护栏。
 *
 * 这条是 v51 的教训固化成测试：App 刚打开时人可能就站在车边，
 * 此时 RSSI 很强，若直接触发解锁会把车解开（v12真实发生过）。
 * 因此 UNKNOWN 态下首次感知良好**只能进 NEAR，不能触发解锁**；
 * 必须先走远离进 FAR，再回来靠近才解。
 */
function case53SilentSense(): CaseResult {
  const r = new Runner();
  // 从 UNKNOWN 直接持续靠近20 轮
  r.runN(20, { connRssi: -60 });
  const noUnlockCount: number = r.nearCount;
  const noUnlockAtFirst: boolean = noUnlockCount === 0;
  const becameNear: boolean = r.engine.currentState === ProxState.NEAR;
  // 再远离 → 应锁车
  // ★ v56：SCAN_ROUND_MS 500→250 后时间窗口按轮数等比放大（概率窗口 10/12→20/24、
  //   quickHit 2→4），旧 24 轮不够凑满窗口 → ⑬ 实测 FAIL。轮数同步 ×2。
  r.runN(48, { connRssi: -90 });
  const locked: boolean = r.farCount === 1;
  // 再靠近 → 这次才该解锁。
  // ★ 修正（实测真机 FAIL 的唯一原因）：原来只喂 2 轮，不够 ——
  //   中值窗口(6) + EMA(α=0.4) 从 -90 爬回进入阈值 -70 实测需 5~6 轮
  //   （逐轮追踪：第 5 轮 nearStreak=1、第 6 轮才迁移到 NEAR）。
  //   这是滤波的正常响应延迟，不是缺陷；断言必须喂够轮数才成立。
  //   v56：远程 48 轮后 EMA 已稳在 -90，回程留 16 轮余量。
  r.runN(16, { connRssi: -60 });
  const unlockedNow: boolean = r.nearCount === 1;
  const pass = noUnlockAtFirst && becameNear && locked && unlockedNow;
  return {
    name: '⑬ UNKNOWN 静默感知（首触不误解锁）',
    pass,
    detail: '首次靠近20轮 nearCount=' + noUnlockCount +
      '（须0）｜进NEAR=' + becameNear + '｜远离后锁车=' + locked +
      '｜再靠近解锁=' + unlockedNow + '（须 true，回程约需 5~6 轮跨过阈值）',
  };
}

/**
 * ⑭ ★ v53 新增（实测发现的严重缺陷回归）：**自适应 floor 自锁死**。
 *
 * 起因：FLOOR_MAX 原为 -80，而 DEFAULT_EXIT = -76。
 * 一旦曾靠近过车（强信号 -60 把 floor 窗口灌满），floor 被 clamp 到 -80，
 * 此后任何弱于 -80 的读数（含正常走远的 -88/-90）都被判"不可通信"
 * → EMA 断供 → **永远读不到信号 → 再也不会锁车**。
 * 这与 v52"走远不锁车"是同一个坑，自适应 floor 反而放大了它。
 *
 * 断言：喂 20 轮 -60 后，floor 必须仍显著弱于判远阈值，
 *       且随后喂 -90 时 EMA 必须跟随下降（信号没被掐断）。
 */
function case53FloorNoSelfLock(): CaseResult {
  const e = new ProximityEngine();
  const inp = baseInput();
  for (let i = 0; i < 20; i++) { inp.connRssi = -60; e.tick(inp); }
  const floorAfterNear: number = e.lastFloor;
  const cap: number = ProximityConfig.DEFAULT_EXIT - ProximityConfig.FLOOR_EXIT_GAP;
  const floorOk: boolean = floorAfterNear <= cap;
  // 关键：走远时信号必须还读得到（-90 >= floor）
  let moved = false;
  for (let i = 0; i < 20; i++) {
    inp.connRssi = -90;
    e.tick(inp);
    if (e.lastRssi <= -90) { moved = true; break; }
  }
  const pass = floorOk && moved;
  return {
    name: '⑭ 自适应 floor 不自锁死（曾靠近后仍能判远）',
    pass,
    detail: '靠近后 floor=' + floorAfterNear + '（须 ≤ ' + cap + '）｜' +
      '走远 -90 信号仍可读=' + moved + '（须 true，false 即为 v52 那个锁死坑）',
  };
}

/**
 * v53.1-6：weakEdge 分档回归。
 *
 * 背景：v53.1 冒烟修复②曾把"可读但低于 floor"一刀切同权 far —— 结果
 * -99（探针都判"不可通信"）喂 10 轮就凑满 quickHit 锁车，⑩ 护栏被打穿。
 * 正确语义分两档：
 *   A. rawConn < RSSI_VALID_MIN(-95)：不算走远证据（探针口径"不可通信"，
 *      人体遮挡即此档，锁车只能靠 §① 失联超时 —— 此档 lastAliveAt 不刷新）；
 *   B. RSSI_VALID_MIN ≤ rawConn < 自适应 floor：真死区兜底，同权 far。
 * 断言：
 *   - NEAR 态喂 -99（无 lastAliveAt 历史）→ 不得锁车（A 档）；
 *   - 同输入改喂 -93（≥ -95，B 档）→ 应能判远锁车。
 */
function case53WeakEdge(): CaseResult {
  // A 档：-99 不得锁（同 ⑩ 但独立断言 farStreak 不涨）
  const a = new ProximityEngine();
  a.currentState = ProxState.NEAR;
  const ia = baseInput();
  ia.connRssi = -99;
  ia.lastAliveAt = 0;
  for (let i = 0; i < 10; i++) { a.tick(ia); }
  const aOk: boolean = a.currentState === ProxState.NEAR && a.farStreak === 0;
  // B 档：先喂 -60 把自适应 floor 抬到 FLOOR_MAX(-92)、EMA 稳在 -60，
  //       再喂 -93（< floor=-92 但 ≥ -95）→ 必须走 weakEdge 同权 far。
  let b = new ProximityEngine();
  b.currentState = ProxState.NEAR;
  const ib = baseInput();
  for (let i = 0; i < 30; i++) { ib.connRssi = -60; b.tick(ib); }
  const floorB = b.lastFloor;
  ib.connRssi = -93;
  ib.lastAliveAt = 0;
  for (let i = 0; i < 10; i++) { b.tick(ib); }
  // ★ ArkTS 对"直接赋值 NEAR"的属性引用做字面量收窄，=== ProxState.FAR 会报
  //   "no overlap" 编译错 —— 用字符串比较绕开（ProxState 枚举值即字符串）。
  const bOk: boolean = String(b.currentState) === String(ProxState.FAR);
  return {
    name: '⑮ weakEdge 分档（-99 不锁 / -93 同权 far）',
    pass: aOk && bOk,
    detail: 'A 档 -99 保持 NEAR 且 farStreak=0=' + aOk +
      '｜B 档 floor=' + floorB + ' 时 -93 判远=' + bOk + '（两项都须 true）',
  };
}

/** 跑全部 v53 用例。 */
export function runV53Cases(): CaseResult[] {
  const spike = case53SpikeImmune();
  return [
    case53Deadband(),
    spike.result,
    case53AdaptiveFloor(),
    case53BootstrapGuard(),
    case53BootstrapWorks(),
    case53SilentSense(),
    case53FloorNoSelfLock(),
    case53WeakEdge(),
  ];
}

/**
 * ════════════════════════════════════════════════════════════════════════
 * ★ v54 新增用例
 * ════════════════════════════════════════════════════════════════════════
 *
 *  v54-1（⑯）**车内骤降守卫**：强靠近（EMA≈-58）后短窗内跳水 ≥15dB
 *          （19:06 误锁形态），v53 下 quickHit 1 秒即误锁；v54 必须压制
 *          quickHit（挂起 10s），且信号回 NEAR 后守卫解除、正常锁车不受影响。
 *
 *  v54-2（⑰）**走远锁车回归**：骤降守卫不得把真走远锁车堵死——远离发生后
 *          持续判远，概率窗口（20/24 轮）必须仍能补锁（最坏晚 ~4s）。
 */

/** ⑯ 车内骤降守卫：强 near 后跳水 → quickHit 被压制不误锁；回 near 后恢复。 */
function case54PlungeGuard(): CaseResult {
  const e = new ProximityEngine();
  let farFired = false;
  e.onFar = () => { farFired = true; };
  e.currentState = ProxState.NEAR;
  const inp = baseInput();
  // 强靠近：-58 × 8 轮（EMA 稳在 -58 附近，≥ STRONG_NEAR_RSSI(-65) 建立基准）
  for (let i = 0; i < 8; i++) { inp.connRssi = -58; e.tick(inp); }
  // 骤降（19:06 形态）：-83 连续喂。EMA 衰减到 ≤ -80 约需 4 轮，之后 farStreak
  // 累积；到第 4 轮判远时 v53 的 quickHit 就会锁车 —— v54 必须被 plunge 压制。
  for (let i = 0; i < 16; i++) { inp.connRssi = -83; e.tick(inp); }
  const heldOk: boolean = !farFired && String(e.currentState) === String(ProxState.NEAR);
  // 信号回升（人从车内起身/开门）：EMA 爬回 NEAR 区 → 守卫解除
  for (let i = 0; i < 12; i++) { inp.connRssi = -58; e.tick(inp); }
  const backNear: boolean = String(e.currentState) === String(ProxState.NEAR);
  // 此后再走远：持续判远 24+ 轮 → 概率窗口必须能补锁（守卫不得堵死真走远）
  for (let i = 0; i < 30; i++) { inp.connRssi = -88; e.tick(inp); }
  const lockOk: boolean = farFired;
  return {
    name: '⑯ 车内骤降守卫（强near跳水压制 quickHit / 回near解除 / 窗口仍可补锁）',
    pass: heldOk && backNear && lockOk,
    detail: '骤降期未误锁=' + heldOk + '（须 true）｜回升恢复=' + backNear +
      '（须 true）｜随后真走远能锁=' + lockOk + '（须 true）',
  };
}

/** ⑰ 普通走远回归：无骤降豁免场景下，持续远离必须仍能锁车（概率窗口补锁）。 */
function case54QuickFarRegression(): CaseResult {
  const r = new Runner();
  r.runN(8, { connRssi: -58 });           // 进 NEAR（信号建立，非骤降场景）
  // 缓走远：-70 → -78 → -88 逐级。注意：从强 near 缓降仍会触发 plunge 怀疑
  // （快速 quickHit 被压制 10s），但概率窗口（24 轮内 ≥20 判远）不受影响，
  // 持续远离必须补锁 —— 这是"守卫不得堵死真走远"的主回归断言。
  r.runN(8, { connRssi: -70 });
  r.runN(8, { connRssi: -78 });
  r.runN(28, { connRssi: -88 });
  const pass = r.farCount === 1 && r.farAt > 0;
  return {
    name: '⑰ 缓走远锁车回归（quickHit 被压制时概率窗口仍能补锁）',
    pass,
    detail: pass ? '第 ' + r.farAt + ' 轮锁车 ✓（窗口路径兜底生效）'
      : 'farCount=' + r.farCount + ' farAt=' + r.farAt + '（期望 farCount=1 且 farAt>0）',
  };
}

/** 跑全部 v54 用例。 */
export function runV54Cases(): CaseResult[] {
  return [
    case54PlungeGuard(),
    case54QuickFarRegression(),
  ];
}
