import { Logger } from '../common/Logger';

/**
 * ★★★ 2026-10-26（移植自 1.62 / handmi v111）：云端控车的**串行队列**。
 *
 * 解决的问题（唐版实测）：
 *
 *   > 多条指令并发打到比亚迪云，风控和抢会话（code=2 网络繁忙 / code=224）全来了；
 *   > 某一条迟迟不回时，没有任何机制放弃它，界面一直转圈。
 *
 * 唐版此前（无队列）：手动点击与自动动作同时触发就是两条 HTTP 并发打出去，
 * 日志里的 `code=224 网络繁忙` 与此直接相关；单条又没有超时放弃机制，
 * 最坏连接 15s + 读取 15s，界面一直转。
 *
 * ## 四条设计（取值照安卓 / handmi，不自己发明）
 *
 * | 项 | 值 | 依据 |
 * |---|---|---|
 * | 单条总时限 | 30 秒（含排队） | 安卓 `cloud.timeoutMs` 默认 |
 * | 排队上限 | 8 条 | 安卓实测"积压 20+ 条、最后一条等 50 秒"的教训 |
 * | 同动作最小间隔 | 仅自动路径生效 | 安卓 3.14.104：手动/语音不受限 |
 * | 撞 224 冷却 | 60 秒，到点自愈 | 越打越黑，但不是永久封死 |
 *
 * ## 与 1.62 的唯一差异：超时后**不提前放开队列锁**
 *
 *   1.62 的实现用 Promise.race 拿到超时结果就 `running = false` 并拉下一条 ——
 *   而被放弃的那次请求其实还在飞。于是"串行"在最坏路径（车机休眠、云侧挂住）
 *   被打破成两条并发，正好是队列要防的事。
 *   这里改成分两段：**调用方 30 秒准点拿到"已取消"**（界面不转圈），
 *   但队列锁要等那次请求真正落地才释放，之后才拉下一条。
 *
 * ## 文案纪律
 *
 *   已经下发到车机、车机正要执行的那一条，撤不回来 —— 界面文案必须写
 *   「已取消（30 秒未返回结果）」，而不是「已撤销」。
 *   所以超时返回的是 `ok:false + cancelled:true`，如实告知，不编成功。
 */

export interface QueueResult {
  ok: boolean;
  detail: string;
  costMs: number;
  cancelled?: boolean;
}

interface QueueItem {
  id: number;
  action: string;
  manual: boolean;
  runner: () => Promise<QueueResult>;
  resolve: (r: QueueResult) => void;
}

/**
 * 真实请求结果的承载盒。
 * 为什么要多这一层：结果是在 runner 的回调里写入的，TS 的控制流分析看不到闭包赋值，
 * 直接读局部变量会被收窄成 `never`（"这个分支不可能发生"）。统一走 getter 读，类型就干净。
 */
interface SettleBox {
  result: QueueResult | null;
}

/** 兜底计时器的句柄盒（同样为了绕开闭包赋值带来的类型收窄）。 */
interface TimerBox {
  id: number;
}

export class CloudCmdQueue {
  /** 单条指令总时限（含排队等待）。到点即放弃等待，如实报「已取消」。 */
  private static readonly TIMEOUT_MS: number = 30000;
  /** 排队上限。超过如实拒绝，不假装"已受理"。 */
  private static readonly MAX_WAITING: number = 8;
  /** 同动作最小间隔（**仅自动路径**）：拦住"走近又走远又走近"的高频重复。 */
  private static readonly GUARD_MS: number = 3000;
  /** 撞 224 / code=2 之后的冷却时长：到点自愈，不会把功能永久焊死。 */
  private static readonly RISK_COOLDOWN_MS: number = 60000;
  /** 调用方超时后，等真实请求落地的额外宽限；超过即强制放开队列锁（防挂死）。 */
  private static readonly RELEASE_GRACE_MS: number = 15000;

  private static running: boolean = false;
  private static waiting: QueueItem[] = [];
  private static seq: number = 0;
  private static lastSubmitAt: Map<string, number> = new Map<string, number>();
  private static riskUntil: Map<string, number> = new Map<string, number>();

  /** 队列是否忙（有在跑的或有在等的）。 */
  static isBusy(): boolean {
    return CloudCmdQueue.running || CloudCmdQueue.waiting.length > 0;
  }

  /** 正在排队的条数（不含正在执行的那条）。 */
  static waitingCount(): number {
    return CloudCmdQueue.waiting.length;
  }

  /** 给 UI 用的一句话状态。 */
  static statusText(): string {
    if (CloudCmdQueue.running) {
      return CloudCmdQueue.waiting.length > 0
        ? '云端下发中（还有 ' + CloudCmdQueue.waiting.length + ' 条排队）'
        : '云端下发中';
    }
    return CloudCmdQueue.waiting.length > 0
      ? '排队中（' + CloudCmdQueue.waiting.length + ' 条）'
      : '空闲';
  }

  /**
   * 提交一条云端指令。
   *
   * @param action 动作名（unlock / lock / ...），用于风控守卫与冷却的键
   * @param manual true = 用户手动触发（不受 GUARD_MS 限制）；false = 自动路径（受守卫）
   * @param runner 真正的下发逻辑
   */
  static submit(action: string, manual: boolean,
                runner: () => Promise<QueueResult>): Promise<QueueResult> {
    return new Promise<QueueResult>((resolve: (r: QueueResult) => void) => {
      const now: number = Date.now();

      // ── ① 风控守卫（只拦自动路径）────────────────────────────────────
      if (!manual) {
        const last: number = CloudCmdQueue.lastSubmitAt.get(action) || 0;
        if (last > 0 && now - last < CloudCmdQueue.GUARD_MS) {
          const gap: number = now - last;
          Logger.add('[云队列] ' + action + ' 距上次提交仅 ' + gap + 'ms < '
            + CloudCmdQueue.GUARD_MS + 'ms → 拒绝（防连发撞 224）');
          resolve({
            ok: false,
            detail: '短时间内重复触发（' + Math.floor(gap / 1000) + 's 内），已跳过（防撞云端限流）',
            costMs: 0,
          });
          return;
        }
        const until: number = CloudCmdQueue.riskUntil.get(action) || 0;
        if (now < until) {
          const left: number = Math.ceil((until - now) / 1000);
          Logger.add('[云队列] ' + action + ' 处于风控冷却（剩 ' + left + 's）→ 拒绝');
          resolve({
            ok: false,
            detail: '云端限流冷却中（剩 ' + left + 's），本次未下发',
            costMs: 0,
          });
          return;
        }
      }

      // ── ② 排队上限 ──────────────────────────────────────────────────
      if (CloudCmdQueue.waiting.length >= CloudCmdQueue.MAX_WAITING) {
        Logger.add('[云队列] 排队已满（' + CloudCmdQueue.MAX_WAITING + ' 条）→ 拒绝 ' + action);
        resolve({
          ok: false,
          detail: '前面排队太多（已达 ' + CloudCmdQueue.MAX_WAITING + ' 条），这条没有排队，请稍等几秒',
          costMs: 0,
        });
        return;
      }

      const id: number = ++CloudCmdQueue.seq;
      const item: QueueItem = { id, action, manual, runner, resolve };

      // ── ③ 忙则排队，闲则立即执行 ────────────────────────────────────
      if (CloudCmdQueue.running) {
        CloudCmdQueue.waiting.push(item);
        Logger.add('[云队列] ' + action + ' 入队 #' + id + '（前面 '
          + CloudCmdQueue.waiting.length + ' 条）');
        return;
      }
      CloudCmdQueue.lastSubmitAt.set(action, now);
      CloudCmdQueue.runOne(item);
    });
  }

  /** 读承载盒里的最终结果（见 SettleBox 注释：绕开 TS 闭包收窄）。 */
  private static settled(box: SettleBox): QueueResult | null {
    return box.result;
  }

  /** 纯计时等待（只用于给"等真实请求落地"加硬上限）。 */
  private static sleep(ms: number): Promise<void> {
    return new Promise<void>((res: () => void) => {
      setTimeout(() => { res(); }, ms);
    });
  }

  /**
   * 执行一条，结束后自动拉下一条。
   *
   * 超时语义（与 1.62 的差异，见文件头）：调用方准点拿"已取消"，
   * 但队列锁等到真实请求落地才释放 —— 串行不能在最坏路径上破功。
   */
  private static async runOne(item: QueueItem): Promise<void> {
    CloudCmdQueue.running = true;
    const t0: number = Date.now();
    Logger.add('[云队列] ' + item.action + ' 开始下发 #' + item.id
      + '（前' + (item.manual ? '手动' : '自动') + '｜等待 ' + CloudCmdQueue.waiting.length + ' 条）');

    // 真实请求的最终结果（超时后仍会被填上，用于风控记账）
    const box: SettleBox = { result: null };
    const real: Promise<void> = item.runner().then((r: QueueResult) => {
      box.result = r;
    }).catch((e: Error) => {
      box.result = {
        ok: false,
        detail: '云端下发异常：' + e.message,
        costMs: Date.now() - t0,
      };
    });

    // 调用方视角：到点就如实报"已取消"，界面不再干等。
    // ⚠ Promise.race 只放弃"等待"，不掐断已发出的请求 —— 与安卓语义一致。
    const timerBox: TimerBox = { id: -1 };
    const timer: Promise<void> = new Promise<void>((res: () => void) => {
      timerBox.id = setTimeout(() => { res(); }, CloudCmdQueue.TIMEOUT_MS) as unknown as number;
    });
    await Promise.race([real, timer]);
    // 请求先回来时把兜底计时器撤掉（否则每秒几十条指令会堆一堆空转定时器）
    if (timerBox.id >= 0) {
      clearTimeout(timerBox.id);
      timerBox.id = -1;
    }

    // ⚠ 用 getter 读，不让 TS 把闭包里的赋值当成"不可能发生"而收窄成 never
    const firstLook: QueueResult | null = CloudCmdQueue.settled(box);
    const timedOut: boolean = firstLook === null;
    if (timedOut) {
      const costMs: number = Date.now() - t0;
      Logger.add('[云队列] ' + item.action + ' 超过 ' + (CloudCmdQueue.TIMEOUT_MS / 1000)
        + 's 未返回 → 对调用方报"已取消"，队列锁保留至请求真正落地');
      item.resolve({
        ok: false,
        // ★ 1.77（移植 qinl-car 2.2 超时文案，刻意不判死）：指令已发出、结局未知，
        //   必须提示"可能已下发"，让用户看车况决定要不要重发 —— 防止锁了又解。
        detail: '已取消（' + (CloudCmdQueue.TIMEOUT_MS / 1000)
          + ' 秒未返回结果）——指令可能已下发，请看下车辆状态再决定要不要重发',
        costMs: costMs,
        cancelled: true,
      });
      // 等它真正落地再放开队列锁（不设二次上限：HTTP 自身有 timeout，最坏再多几秒）
      // ★ 但仍给一道硬上限：万一底层真挂死，队列不能永久锁死 —— 到点强制放开并如实记日志。
      await Promise.race([real, CloudCmdQueue.sleep(CloudCmdQueue.RELEASE_GRACE_MS)]);
      if (CloudCmdQueue.settled(box) === null) {
        Logger.add('[云队列] ' + item.action + ' 超时后 ' + (CloudCmdQueue.RELEASE_GRACE_MS / 1000)
          + 's 仍未落地 → 强制释放队列锁（该请求结局未知，车机侧以车况复核为准）');
      }
    }

    const fr: QueueResult | null = CloudCmdQueue.settled(box);
    if (fr !== null && !timedOut) {
      item.resolve(fr);
    }

    const cost: number = Date.now() - t0;
    if (fr !== null) {
      if (fr.costMs === undefined || fr.costMs === 0) { fr.costMs = cost; }
      // ── 撞限流 → 该动作进入冷却（自动路径生效）──────────────────────
      if (!fr.ok) {
        const d: string = fr.detail || '';
        if (d.indexOf('224') >= 0 || d.indexOf('网络繁忙') >= 0 || d.indexOf('code=2') >= 0) {
          CloudCmdQueue.riskUntil.set(item.action, Date.now() + CloudCmdQueue.RISK_COOLDOWN_MS);
          Logger.add('[云队列] ' + item.action + ' 撞限流 → 冷却 '
            + (CloudCmdQueue.RISK_COOLDOWN_MS / 1000) + 's');
        }
      }
    }

    CloudCmdQueue.running = false;
    Logger.add('[云队列] ' + item.action + ' 结束 #' + item.id
      + ' ok=' + (fr !== null && fr.ok ? '1' : '0') + ' ' + cost + 'ms'
      + (timedOut ? '（调用方已超时取消）' : ''));

    // ── 拉下一条 ─────────────────────────────────────────────────────
    const next: QueueItem | undefined = CloudCmdQueue.waiting.shift();
    if (next !== undefined) {
      CloudCmdQueue.lastSubmitAt.set(next.action, Date.now());
      CloudCmdQueue.runOne(next);
    }
  }

  /** 守护停止时清空队列（未执行的如实告知"已取消"）。 */
  static clear(why: string): void {
    if (CloudCmdQueue.waiting.length === 0 && !CloudCmdQueue.running) return;
    const n: number = CloudCmdQueue.waiting.length;
    for (const it of CloudCmdQueue.waiting) {
      it.resolve({ ok: false, detail: '已取消（' + why + '）', costMs: 0, cancelled: true });
    }
    CloudCmdQueue.waiting = [];
    Logger.add('[云队列] 已清空（' + why + '），丢弃待执行 ' + n + ' 条');
  }
}
