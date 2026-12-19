import { CarStatus, YES, NO, UNKNOWN } from '../model/CarStatus';
import { CarAction } from '../controller/CarCommands';
import { Logger } from '../common/Logger';
import { Forensics } from '../common/Forensics';

/**
 * 控车回执 —— **以车身反馈为主**（v53 三态化）。
 *
 * ★ 为什么必须单独一层：云端 `remoteControl` 返回的只是**受理**。
 *   code=0 意思是"云端收下了"，不是"车机执行了"。
 *
 * ════════════════════════════════════════════════════════════════════
 * ★ v53 核心修复：**回执假阴性**（12:28 / 14:33 实测两次误报）
 * ════════════════════════════════════════════════════════════════════
 * 旧逻辑两处缺陷叠加，造成「云端已下发、车其实锁/开了，我们却报 rejected
 * 「门锁已开未达成」」：
 *
 *  ① **基线短路**（旧 line 168）：`v===want && baseAlreadyWant` 直接判
 *    confirmed 并写"无需执行"。而基线 `baseVal` 与三轮后的终态 **取自
 *    同一个 realtime 端点**（BleDaemon.grabBaseline → cloud.status）。
 *    TBox 上报有延迟时，基线滞后到和终态一致 → 明明是本次解锁生效，
 *    却报成"下发前已是该状态"。用户看到的是"我的操作没起作用"。
 *  ② **基线不可信也照样短路**：基线可能是 10 小时前的缓存、可能是
 *    224 限流下抓到的半成品，`statusValid` 只检查 updateAt>0。
 *
 * v53 三处修复：
 *  A. **基线可信度前置判定**：`baseTrusted` 为假（未知/陈旧/来源不可靠）
 *     → **禁止**走 baseAlreadyWant 短路，一律走 unconfirmed。
 *  B. **verdict 由二态扩为三态**：confirmed / rejected / **unconfirmed**。
 *     unconfirmed 的含义是"已下发，但本轮无法证明达成"（224/404/字段缺失），
 *     **绝不再冒充 rejected**——谎报失败比不报更糟。
 *  C. **轮次预算由固定 3 轮改为时间窗**（见下）。
 *
 * ## ★ 为什么轮次预算要改（v53 修复 P0-1）
 *   旧代码 `MAX_ROUNDS = POLL_SCHEDULE_MS.length` 写死 = 3。遇 224 时
 *   `roundIdx` 归零切到延长节奏 [3000,5000,8000]，但 for 循环上限仍是 3 →
 *   实际只跑到 3000/5000 两档，**8000ms 那一档永远执行不到**，
 *   注释宣称的"窗口拉长到约 16s"实际只有 8s。
 *   v53 改为**时间窗**驱动（RECEIPT_WINDOW_MS），限流时延长窗口而非重置下标。
 *
 * ## ★ 为什么不能靠"多等"解决（用户纠正）
 *   延长窗口只解决"云端当时取不到"，解决不了"取到的值本身就滞后"。
 *   所以基线可信度（B）与三态（B）才是根治，窗口延长只是配套。
 */

/**
 * 轮询节奏：**先快后慢**。
 *
 * ★ 阶梯而非固定间隔：车机收到指令后 1s 内上报的占绝大多数，
 *   固定等 2.5s 会让"其实已秒回"的指令白等一轮 —— 体感是"点了没反应"。
 */
const POLL_SCHEDULE_MS: number[] = [1200, 2400, 4000];

/**
 * ★ v53：取不到数据（云端限流）时的延长核对节奏。
 * 间隔刻意拉长（3s/5s/8s）：请求越密越难从限流里出来。
 */
const POLL_SCHEDULE_THROTTLED_MS: number[] = [3000, 5000, 8000];

/** ★ v53：核对总时间窗（ms）。正常 3 轮 7.6s；遇限流每见到一次 224 延长 5s。 */
const RECEIPT_WINDOW_MS = 20000;
const THROTTLE_EXTEND_MS = 5000;
/**
 * ★ v53.1：限流延长的**总量封顶**。旧版持续 224 时每轮都 windowEnd=now+5s，
 * 窗口可被无限续期，回执协程会无限打云端 realtime 端点（加剧限流）。
 * 封顶后最长 t0 + 20s + 120s = 140s，超时按 unconfirmed 收场，交给补查机制。
 */
const THROTTLE_TOTAL_CAP_MS = 120 * 1000;

/** ★ v53：基线新鲜度门槛。超过这个时长的基线一律视为不可信（不再短路）。 */
const BASELINE_FRESH_MS = 5 * 60 * 1000;

/**
 * ★ v53：三态回执结论。
 *  · confirmed   目标状态达成，且基线可信或本轮明确观察到变化
 *  · rejected    车身状态**明确与预期相反**，且基线可信（排除"本来就是这个状态"）
 *  · unconfirmed 已下发，但无法证明达成（限流/404/字段缺失/基线不可信）
 *     —— 新增态，专治"假阴性"。此前这类情况被谎报成 rejected。
 */
export type ReceiptVerdict = 'confirmed' | 'rejected' | 'unconfirmed';

/** 兼容旧调用方：三态里的 unconfirmed 对外就等于 unknown。 */
function legacy(verdict: ReceiptVerdict): 'confirmed' | 'rejected' | 'unknown' {
  if (verdict === 'unconfirmed') return 'unknown';
  return verdict;
}

/** 某条指令该看车身的哪个字段、期望什么值。 */
export interface Expect {
  /** CarStatus 里的字段名（用 switch 取，避免 ArkTS 动态索引）。 */
  field: string;
  /** 期望的终态。 */
  want: number;
  /** 人话描述，用于回执文案。 */
  desc: string;
}

/** ★ v46 导出（后台补核用）：查某指令的期望字段/值/描述；瞬时动作返回 null。 */
export function expectedFieldOf(a: CarAction): Expect | null {
  return expectOf(a);
}

function expectOf(a: CarAction): Expect | null {
  switch (a) {
    case 'unlock': return { field: 'locked', want: NO, desc: '门锁已开' };
    case 'lock': return { field: 'locked', want: YES, desc: '四门已锁' };
    case 'window': return { field: 'windowClosed', want: YES, desc: '四窗已关' };
    case 'trunk': return { field: 'trunkClosed', want: NO, desc: '后备箱已开' };
    // ★ 2026-10-17：trunkClose 是新增指令（此前 trunk_close 被错映射成开尾箱），
    //   漏了这条会落到 default ⇒ "瞬时动作，车身不留痕"，关尾箱永远拿不到回执。
    case 'trunkClose': return { field: 'trunkClosed', want: YES, desc: '后备箱已关' };
    case 'acOn': return { field: 'acOn', want: YES, desc: '空调已开' };
    case 'acOff': return { field: 'acOn', want: NO, desc: '空调已关' };
    case 'start': return { field: 'engineOn', want: YES, desc: '已上电' };
    case 'stall': return { field: 'engineOn', want: NO, desc: '已熄火' };
    // 闪灯/寻车：瞬时动作，车身不留状态，没有可核对字段
    default: return null;
  }
}

/** 取该指令对应字段的当前值（UNKNOWN = 车机没上报）。 */
function fieldOf(s: CarStatus, field: string): number {
  switch (field) {
    case 'locked': return s.locked;
    case 'windowClosed': return s.windowClosed;
    case 'trunkClosed': return s.trunkClosed;
    case 'acOn': return s.acOn;
    case 'engineOn': return s.engineOn;
    default: return UNKNOWN;
  }
}

export interface Receipt {
  verdict: ReceiptVerdict;
  /** 一句话回执，直接进台账与首页提示。 */
  text: string;
  /** 耗时 ms。 */
  costMs: number;
  /** ★ v53：是否构成"可对外报失败"（只有真 rejected 才是）。 */
  isFailure: boolean;
  /** ★ v53：基线是否可信（供上层记账与离线分析）。 */
  baseTrusted: boolean;
}

class CmdReceiptImpl {
  /**
   * 确认一条指令的执行结果。
   *
   * @param action     刚下发的指令
   * @param baseline   下发**之前**的车况（可空）
   * @param fetch      拉一次最新车况（由 BleDaemon 注入）
   */
  async confirm(action: CarAction, baseline: CarStatus | null,
    fetch: () => Promise<CarStatus | null>): Promise<Receipt> {
    const t0: number = Date.now();
    const exp: Expect | null = expectOf(action);
    if (exp === null) {
      return {
        verdict: 'unconfirmed',
        // ★ 1.96（2026-10-30 用户：闪灯台账「…✓已下发（未确认）· 瞬时动作，车身不留痕，以云端受理为准（0ms）」
        //   →「已下发 · 瞬时动作不留痕」）：文案由 merge 统一拼接「 · 」，这里只说事实。
        text: '已下发 · 瞬时动作不留痕',
        costMs: Date.now() - t0,
        isFailure: false,
        baseTrusted: false,
      };
    }
    const want: number = exp.want;
    const baseVal: number = baseline === null ? UNKNOWN : fieldOf(baseline, exp.field);

    // ★ v53 修复 A：**基线可信度前置判定**。
    //   不可信的三种情形：① 根本没抓到；② 抓到但该字段是 UNKNOWN；
    //   ③ 抓到但太旧（>5 分钟，那证明不了"下发前"是什么状态）。
    //   可信时 baseAlreadyWant 短路才允许生效。
    const baseTrusted: boolean = baseline !== null
      && baseVal !== UNKNOWN
      && (Date.now() - baseline.updateAt) <= BASELINE_FRESH_MS;
    const baseAlreadyWant: boolean = baseTrusted && baseVal === want;
    if (baseline !== null && !baseTrusted) {
      Logger.add('[回执] 基线不可信（值=' + baseVal + '，' +
        (baseline.updateAt > 0 ? Math.floor((Date.now() - baseline.updateAt) / 1000) + 's 前更新'
          : '从未更新') + '）→ 禁止"无需执行"短路，本轮只按终态判定');
    }

    let lastKnown: number = baseVal;
    let sawThrottled: boolean = false;   // 见过 224 限流
    let sawFetchError: boolean = false;  // 见过其他异常
    let gotRounds: number = 0;           // 真正取到数据的轮次数
    /**
     * ★ v53.3（P1 修复）：核对期间数据是否"动过"。
     * 19:06 实录：车已被 BLE 解锁，TBox 车况滞后恒报"已锁"，三轮取到的值
     * 与基线一字不差 → 旧逻辑判 rejected「门锁已开未达成」——假阴性。
     * 只要某轮取到的值与基线不同（数据在动），才说明车况是活的、判 rejected 有底；
     * 全程纹丝不动 → 大概率上报滞后，必须降级 unconfirmed。
     */
    let sawChange: boolean = false;
    let schedule: number[] = POLL_SCHEDULE_MS;
    let roundIdx: number = 0;

    // ★ v53 修复 C：**时间窗驱动**，不再是固定 3 轮。
    //   遇 224 → 窗口延长 THROTTLE_EXTEND_MS + 切到拉稀节奏（**不重置 roundIdx**，
    //   否则会把已消耗的下标丢掉，正是旧代码"注释 16s 实际 8s"的成因）。
    let windowEnd: number = t0 + RECEIPT_WINDOW_MS;
    let round: number = 0;

    for (;;) {
      const now: number = Date.now();
      if (now >= windowEnd) break;
      const wait: number = Math.min(schedule[roundIdx % schedule.length],
        windowEnd - now);
      await sleep(Math.max(200, wait));
      roundIdx++;
      round++;

      let s: CarStatus | null = null;
      try {
        s = await fetch();
      } catch (e) {
        const msg: string = (e as Error).message;
        // ★ 2026-10-17：只认真 224。`code=2 网络繁忙` 是通用拒受理（缺 PIN 会话态 /
        //   报文非法 / 车机休眠），被当限流会让回执核对白等到 3s/5s/8s 慢节奏。
        if (msg.indexOf('code=224') >= 0) {
          if (!sawThrottled) {
            sawThrottled = true;
            schedule = POLL_SCHEDULE_THROTTLED_MS;
            Logger.add('[回执] 云端限流（224）→ 后续核对改用拉稀节奏（3s/5s/8s），' +
              '窗口延长（累计上限 ' + (THROTTLE_TOTAL_CAP_MS / 1000) + 's）');
          }
          // ★ v53.1 修复：旧版 windowEnd = now + 5s 会把剩余窗口**截短**
          //   （第 2s 撞限流反而把 18s 剩余缩成 5s，与"延长"语义相反），
          //   且持续 224 时可被无限续期。改为只延不缩 + 总量封顶。
          windowEnd = Math.min(Math.max(windowEnd, now + THROTTLE_EXTEND_MS),
            t0 + RECEIPT_WINDOW_MS + THROTTLE_TOTAL_CAP_MS);
        } else {
          sawFetchError = true;
          Forensics.cloud('receipt', false, Date.now() - now, classify(msg));
        }
        Logger.add('[回执] 第 ' + round + ' 次取车况异常：' + msg);
        Forensics.cloud('fetch', false, 0, classify(msg));
      }
      if (s === null) continue;
      const v: number = fieldOf(s, exp.field);
      if (v === UNKNOWN) continue;    // 车机没上报这个字段，不作数
      gotRounds++;
      if (baseVal !== UNKNOWN && v !== baseVal) {
        sawChange = true;             // 数据动过 → 车况是活的
      }
      lastKnown = v;
      if (v === want) {
        // ★ v53：只有**基线可信**才允许说"下发前已是该状态"。
        //   基线不可信时，措辞必须区分"本次执行达成"与"本来就是这个状态"。
        const text: string = baseAlreadyWant
          ? ('车身反馈：' + exp.desc + '（下发前已是该状态，无需执行）')
          : ('车身反馈：' + exp.desc + (baseTrusted ? '' : '（基线不可信，按终态确认）'));
        Forensics.receipt('confirmed', exp.field, baseVal, baseTrusted, gotRounds,
          Date.now() - t0, sawThrottled, Date.now() - t0);
        return {
          verdict: 'confirmed', text: text, costMs: Date.now() - t0,
          isFailure: false, baseTrusted: baseTrusted,
        };
      }
    }

    const costMs: number = Date.now() - t0;
    // ★ v53 修复 B：一轮数据都没取到 → **unconfirmed**，不再谎报失败。
    if (gotRounds === 0) {
      let why: string;
      if (sawThrottled) {
        why = '已下发 · 云端限流（code=224）暂无法核对，约 2 分钟后自动补核';
      } else if (sawFetchError) {
        why = '已下发 · 云端查询失败暂无法核对，约 2 分钟后自动补核';
      } else {
        why = '已下发 · 车机未上报该状态（可能休眠/离线），无法确认';
      }
      Forensics.receipt('unconfirmed', exp.field, baseVal, baseTrusted, 0,
        costMs, sawThrottled, costMs);
      return {
        verdict: 'unconfirmed', text: why, costMs: costMs,
        isFailure: false, baseTrusted: baseTrusted,
      };
    }
    // ★ v53：取到数据但始终不符 —— **基线不可信时也不能判 rejected**
    //   （那正是 12:28/14:33 的假阴性形态：基线滞后，与终态一致但车其实刚被操作过）。
    if (!baseTrusted) {
      Forensics.receipt('unconfirmed', exp.field, baseVal, baseTrusted, gotRounds,
        costMs, sawThrottled, costMs);
      return {
        verdict: 'unconfirmed',
        text: '已下发 · 车身暂未反馈「' + exp.desc + '」（' + gotRounds + ' 次核对，' +
          '基线不可信无法断定是否生效，请以实际车身为准）',
        costMs: costMs, isFailure: false, baseTrusted: false,
      };
    }
    // ★ v53.3（P1 修复）：**冻结检测**。全程取到的值与基线一字不差（从未变化），
    //   说明车况很可能根本没刷新（TBox 上报滞后）——此时判 rejected 与 12:28/14:33
    //   及 19:06 的假阴性同源。降级 unconfirmed，交给 2/5 分钟补核；判失败必须
    //   以"观察到数据变化且终态不符"为前提（数据在动 = 车况是活的）。
    if (!sawChange && !baseAlreadyWant) {
      Forensics.receipt('unconfirmed', exp.field, baseVal, baseTrusted, gotRounds,
        costMs, sawThrottled, costMs);
      Logger.add('[回执] ' + gotRounds + ' 次核对值与基线恒等（数据疑似未刷新）→ 降级 unconfirmed');
      return {
        verdict: 'unconfirmed',
        text: '已下发 · 车身状态未见变化（可能上报滞后，' + gotRounds + ' 次核对），请以实际车身为准',
        costMs: costMs, isFailure: false, baseTrusted: baseTrusted,
      };
    }
    Forensics.receipt('rejected', exp.field, baseVal, baseTrusted, gotRounds,
      costMs, sawThrottled, costMs);
    return {
      verdict: 'rejected',
      text: '车身反馈：' + exp.desc + '未达成（' + gotRounds + ' 次核对均不符）',
      costMs: costMs, isFailure: true, baseTrusted: true,
    };
  }

  /**
   * 把回执并进详情文案（台账/通知都用它）。
   * ★ v53：unconfirmed 绝不出现"失败"字样，与 confirmed 明确区分。
   * ★ 1.96（2026-10-30 用户简化台账）：两条分支都不再拼耗时，「未确认」标签也不再
   *   重复堆前缀（回执文本自己以「已下发 · …」开头）。目标形态：
   *     confirmed   → 云端已受理 · 车身反馈：已上电
   *     unconfirmed → 云端已受理 · 已下发 · 瞬时动作不留痕
   *   黄色「未确认」语义由台账的 uncertain 标志承担，不靠文案重复。
   */
  merge(detail: string, r: Receipt): string {
    if (r.verdict === 'confirmed') return detail + ' · ' + r.text;
    if (r.verdict === 'unconfirmed') return detail + ' · ' + r.text;
    return detail + ' · ✗' + r.text;
  }

  /** ★ v53：给通知用的一行短结论（统一口径，全 App 只有这一处生成）。 */
  notifyText(label: string, r: Receipt): { title: string; ok: boolean } {
    if (r.verdict === 'confirmed') return { title: label + ' ✓ 成功', ok: true };
    if (r.verdict === 'rejected') return { title: label + ' ✗ 失败', ok: false };
    return { title: label + ' ✓已下发（未确认）', ok: true };
  }

  /** ★ v53：旧口径桥接（给还没升级的调用方）。 */
  legacyVerdict(v: ReceiptVerdict): 'confirmed' | 'rejected' | 'unknown' {
    return legacy(v);
  }
}

function classify(msg: string): string {
  if (msg.indexOf('224') >= 0 || msg.indexOf('繁忙') >= 0) return 'throttle224';
  if (msg.indexOf('404') >= 0) return 'http404';
  if (msg.indexOf('超时') >= 0 || msg.indexOf('timeout') >= 0) return 'netTimeout';
  if (msg.indexOf('解析') >= 0) return 'parseErr';
  return 'other';
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

export const CmdReceipt = new CmdReceiptImpl();