import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import { ProximityEngine } from './ProximityEngine';
import { ProximityConfig } from './ProximityConfig';
import { Logger } from '../common/Logger';
import { Preferences } from '../common/Preferences';

/**
 * RSSI 实地采样录制器（三档阈值标定）。
 *
 * 解决的问题：-70 / -80 是安卓版沿用下来的经验值，**每台车、每个车位、
 * 每个装车位置都不同**。用户在 A 车调好的阈值换到 B 车就可能误触发
 * （人在车旁反而不锁车，或走出老远还不锁）。所以必须能自己标定。
 *
 * ## 三档录制
 *   近(near) —— 站在车旁（伸手能开门）
 *   中(mid)  —— 走开几步到车尾/后备箱一带
 *   远(far)  —— 人已经离开，车机信号明显变弱
 *   每档可反复录多条（不同朝向、不同遮挡），统计用**中位数**而非均值 ——
 *   RSSI 抖动是尖峰型的，均值会被一两个野值拽跑，中位数稳。
 *
 * ## 落盘
 * 样本压缩成 "near:-62,-60,...|mid:-74,...|far:-86,..." 一行存 preferences，
 * 重启 App 不丢标定成果（原来只存在内存里，退出即失传）。
 *
 * ## 三种用法
 *  A. 标定录制：贴车 → 记近；中段 → 记中；走远 → 记远
 *  B. 导出 CSV：拉到电脑上画曲线
 *  C. 回放：用真实序列重跑判定引擎，看它在哪个采样点触发解锁/锁车
 */
export interface RssiSample {
  t: number;        // 采集时刻（epoch ms）
  rssi: number;     // 连接态 RSSI（无效 = -100）
  avg: number;      // 引擎算出的中位/去极值平均（NaN 记为 -100）
  proximity: string;
  label: string;    // near / mid / far / lost
}

export interface ReplayResult {
  total: number;
  nearAt: number;   // 第几个样本触发解锁（-1 = 未触发）
  farAt: number;    // 第几个样本触发锁车（-1 = 未触发）
  nearCount: number;
  farCount: number;
}

/** 阈值建议（含三档中位数与迟滞带）。 */
export interface ThresholdAdvice {
  enter: number;
  mid: number;
  exit: number;
  nearMed: number;   // 近档中位数（无样本 = 0）
  midMed: number;
  farMed: number;
  nearN: number;
  midN: number;
  farN: number;
  usable: boolean;
  /** 人话解释这条建议是怎么算出来的（UI 直接显示）。 */
  reason: string;
}

/** 单档统计。 */
export interface BandStat {
  n: number;
  med: number;
  min: number;
  max: number;
}

/** 每档最多留多少条样本（超出丢最旧的；标定不需要无限历史）。 */
const MAX_PER_BAND = 120;
/** 每档少于这么多条不建议给阈值 —— 3 条样本的均值没有意义。 */
const MIN_FOR_ADVICE = 5;
/** 迟滞带最小宽度（dB）：进入与离开之间至少差这么多，防止人在车边反复横跳。 */
const MIN_HYSTERESIS = 12;

class RssiRecorderImpl {
  private near: number[] = [];
  private mid: number[] = [];
  private far: number[] = [];
  /** 内存明细（导出 CSV / 回放用）；落盘只留每档的数值序列。 */
  private detail: RssiSample[] = [];
  private label: string = 'near';
  recording: boolean = false;

  init(): void {
    this.load();
  }

  // ─────────── 标签切换 ───────────

  setLabel(l: string): void {
    this.label = l;
    Logger.add('[录制] 标签切换为 ' + RssiRecorderImpl.labelText(l));
  }

  getLabel(): string {
    return this.label;
  }

  static labelText(l: string): string {
    if (l === 'near') return '近（贴车）';
    if (l === 'mid') return '中（车尾/几步）';
    if (l === 'far') return '远（已离开）';
    if (l === 'lost') return '失联';
    return l;
  }

  /** 实例版（ArkTS 不允许用实例访问静态成员，UI 拿不到就顺手提供一份）。 */
  textOf(l: string): string {
    return RssiRecorderImpl.labelText(l);
  }

  // ─────────── 录制 ───────────

  start(label: string): void {
    this.label = label;
    this.recording = true;
    Logger.add('[录制] ▶ 开始采样，标签=' + RssiRecorderImpl.labelText(label));
  }

  stop(): number {
    this.recording = false;
    this.save();
    const n: number = this.total();
    Logger.add('[录制] ■ 停止，三档共 ' + n + ' 条（近 ' + this.near.length +
      ' / 中 ' + this.mid.length + ' / 远 ' + this.far.length + '）');
    return n;
  }

  clear(): void {
    this.near = [];
    this.mid = [];
    this.far = [];
    this.detail = [];
    this.save();
    Logger.add('[录制] 已清空全部标定样本');
  }

  total(): number {
    return this.near.length + this.mid.length + this.far.length;
  }

  /** 兼容旧调用（Debug 页用过 count()）。 */
  count(): number {
    return this.total();
  }

  /** 各档样本数（一行摘要）。 */
  countByLabel(): string {
    const parts: string[] = [];
    if (this.near.length > 0) parts.push('近×' + this.near.length);
    if (this.mid.length > 0) parts.push('中×' + this.mid.length);
    if (this.far.length > 0) parts.push('远×' + this.far.length);
    return parts.length > 0 ? parts.join('  ') : '（空）';
  }

  /** 由守护每轮推送的实时读数喂进来（仅录制中才留）。 */
  push(rssi: number, avg: number, proximity: string): void {
    if (!this.recording) return;
    if (rssi <= ProximityConfig.RSSI_VALID_MIN) return; // 无效样本不入档
    this.append(this.label, rssi, avg, proximity);
  }

  /**
   * 手动打点：把当前读数记一条到指定档。
   *
   * ★ 为什么需要 push() 之外的路子：push 只能在"录制中"连续采样，
   *   但实际标定时人是**走动**的 —— 手机放兜里，走到位置点一下更准。
   *   两种方式互补。
   */
  mark(label: string): number {
    const rssi: number = this.lastRssi;
    if (rssi <= ProximityConfig.RSSI_VALID_MIN) {
      Logger.add('[录制] 手动打点失败：当前无有效信号（' + rssi + 'dBm）');
      return 0;
    }
    this.append(label, rssi, Number.NaN, this.lastProximity);
    this.save();
    return rssi;
  }

  private lastRssi: number = -100;
  private lastProximity: string = '';

  /** 由守护无条件调用（不依赖 recording），供 mark() 取当前值。 */
  observe(rssi: number, proximity: string): void {
    this.lastRssi = rssi;
    this.lastProximity = proximity;
  }

  private append(label: string, rssi: number, avg: number, proximity: string): void {
    const v: number = Math.round(rssi);
    const arr: number[] = this.arrOf(label);
    if (arr !== null) {
      arr.push(v);
      while (arr.length > MAX_PER_BAND) {
        arr.shift();
      }
    }
    if (this.detail.length < 4000) {
      this.detail.push({
        t: Date.now(),
        rssi: v,
        avg: Number.isNaN(avg) ? -100 : avg,
        proximity: proximity,
        label: label,
      });
    }
  }

  private arrOf(label: string): number[] | null {
    if (label === 'near') return this.near;
    if (label === 'mid') return this.mid;
    if (label === 'far') return this.far;
    return null;
  }

  /** 各档条数（UI 显示用，避免直接摸数组）。 */
  nNear(): number { return this.near.length; }
  nMid(): number { return this.mid.length; }
  nFar(): number { return this.far.length; }

  // ─────────── 统计 ───────────

  /** 单档中位数/极值（无样本时 med 返回 0）。 */
  statOf(label: string): BandStat {
    const src: number[] = this.arrOf(label);
    if (src === null || src.length === 0) {
      return { n: 0, med: 0, min: 0, max: 0 };
    }
    const s: number[] = src.slice().sort((a: number, b: number) => a - b);
    return {
      n: s.length,
      med: Math.round(s[Math.floor(s.length / 2)]),
      min: s[0],
      max: s[s.length - 1],
    };
  }

  /**
   * 给三档阈值建议。
   *
   * 算法（比安卓版更稳）：
   *   进入 = 近档中位数 - 8dB   → 站在车旁稳稳判定为"靠近"，不靠运气
   *   离开 = 远档中位数 + 8dB   → 走开一段才判"远离"，避免边界抖动
   *   中间 = 进入与离开的中点   → 距离尺上"中"档的位置
   * 最后强制 迟滞带 = 进入 - 离开 ≥ MIN_HYSTERESIS，
   * 并把 离开 夹到 [-92, -40]、进入 夹到 [-85, -45] 的物理合理区间内。
   *
   * 中档样本的作用：校验"中"档确实落在两阈值之间；
   * 若中档中位数跑到了进入阈值之上（说明近/中分界不清），
   * 直接判不可用并说明原因，而不是硬给一个错的阈值。
   */
  advice(): ThresholdAdvice {
    const ns: BandStat = this.statOf('near');
    const ms: BandStat = this.statOf('mid');
    const fs: BandStat = this.statOf('far');
    const base: ThresholdAdvice = {
      enter: ProximityConfig.DEFAULT_ENTER,
      mid: ProximityConfig.DEFAULT_MID,
      exit: ProximityConfig.DEFAULT_EXIT,
      nearMed: ns.med,
      midMed: ms.med,
      farMed: fs.med,
      nearN: ns.n,
      midN: ms.n,
      farN: fs.n,
      usable: false,
      reason: '',
    };
    if (ns.n < MIN_FOR_ADVICE || fs.n < MIN_FOR_ADVICE) {
      base.reason = '近档与远档各需 ≥' + MIN_FOR_ADVICE + ' 条（当前 近 ' + ns.n +
        ' / 远 ' + fs.n + '）';
      return base;
    }
    let enter: number = ns.med - 8;
    let exit: number = fs.med + 8;
    if (enter - exit < MIN_HYSTERESIS) {
      // 迟滞带不够：优先保住离开阈值（离车必须判得出来），
      // 把进入阈值往下推，而不是把离开往上抬（会把"人还在车边"判成走远 → 误锁车）。
      enter = exit + MIN_HYSTERESIS;
    }
    enter = clamp(enter, -85, -45);
    exit = clamp(exit, -92, -40);
    if (enter - exit < MIN_HYSTERESIS) {
      // 夹紧后仍不够，说明两头都顶到边界了，如实降级
      base.enter = enter;
      base.exit = exit;
      base.reason = '实测分布太集中（进入 ' + enter + ' / 离开 ' + exit +
        '），建议分开距离多录几条';
      return base;
    }
    const mid: number = Math.round((enter + exit) / 2);
    base.enter = enter;
    base.exit = exit;
    base.mid = mid;
    base.usable = true;
    let reason: string = '近档中位 ' + ns.med + ' −8 → 进入 ' + enter +
      '；远档中位 ' + fs.med + ' +8 → 离开 ' + exit + '；迟滞带 ' + (enter - exit) + 'dB';
    if (ms.n >= MIN_FOR_ADVICE) {
      if (ms.med >= enter) {
        base.usable = false;
        base.reason = '中档中位 ' + ms.med + ' ≥ 进入 ' + enter +
          '，近/中分界不清：走到车尾也算"贴车"了，把中档样本录远一点';
        return base;
      }
      if (ms.med <= exit) {
        base.usable = false;
        base.reason = '中档中位 ' + ms.med + ' ≤ 离开 ' + exit +
          '，中/远分界不清：中档其实已经算走远了，重新录中档';
        return base;
      }
      reason += '；中档 ' + ms.med + ' 落在区间内 ✓';
    } else {
      reason += '；中档样本不足，仅用近/远两档';
    }
    base.reason = reason;
    return base;
  }

  /** 一行摘要，给设置页/历史页看。 */
  summary(): string {
    const a: ThresholdAdvice = this.advice();
    if (!a.usable) {
      return a.reason;
    }
    return '近 ' + a.nearMed + '（' + a.nearN + '条）／中 ' + a.midMed + '（' + a.midN +
      '条）／远 ' + a.farMed + '（' + a.farN + '条）→ 建议 进入 ' + a.enter +
      ' ／ 中 ' + a.mid + ' ／ 离开 ' + a.exit;
  }

  // ─────────── 落盘 ───────────

  private save(): void {
    try {
      Preferences.setCalibRaw(this.encode());
    } catch (e) {
      Logger.add('[录制] 落盘失败：' + (e as Error).message);
    }
  }

  private encode(): string {
    const seg = (arr: number[]): string => arr.join(',');
    return 'near:' + seg(this.near) + '|mid:' + seg(this.mid) + '|far:' + seg(this.far);
  }

  private load(): void {
    const raw: string = Preferences.calibRaw();
    if (raw.length === 0) return;
    try {
      const parts: string[] = raw.split('|');
      for (const p of parts) {
        const idx: number = p.indexOf(':');
        if (idx <= 0) continue;
        const label: string = p.substring(0, idx);
        const body: string = p.substring(idx + 1);
        const arr: number[] = this.arrOf(label);
        if (arr === null) continue;
        arr.length = 0;
        if (body.length === 0) continue;
        const vs: string[] = body.split(',');
        for (const v of vs) {
          const n: number = parseInt(v, 10);
          // 只收物理合理的值：-92~0，-999/NaN 一律丢弃
          if (!Number.isNaN(n) && n >= -92 && n <= 0) {
            arr.push(n);
          }
        }
        while (arr.length > MAX_PER_BAND) {
          arr.shift();
        }
      }
      Logger.add('[录制] 已载入标定样本：' + this.countByLabel());
    } catch (e) {
      Logger.add('[录制] 载入失败（按空标定继续）：' + (e as Error).message);
    }
  }

  /** 明细样本（导出/回放用）。 */
  snapshot(): RssiSample[] {
    return this.detail.slice();
  }

  /** 导出 CSV 到应用沙箱 filesDir。 */
  exportCsv(ctx: common.UIAbilityContext): string {
    // 明细为空但三档有值时，用三档值合成一份导出，保证「录了就能带走」
    const rows: RssiSample[] = this.detail.length > 0
      ? this.detail.slice()
      : this.synthRows();
    if (rows.length === 0) {
      promptAction.showToast({ message: '还没有样本，先录制' });
      return '';
    }
    const path: string = ctx.filesDir + '/rssi_samples.csv';
    const sb: string[] = ['time,rssi,avg,proximity,label'];
    for (const s of rows) {
      const ts: string = new Date(s.t).toLocaleTimeString('zh-CN', { hour12: false });
      sb.push(`${ts},${s.rssi},${s.avg},${s.proximity},${s.label}`);
    }
    try {
      const f = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, sb.join('\n') + '\n');
      fs.closeSync(f);
      Logger.add('[录制] CSV 已导出：' + path);
      promptAction.showToast({ message: '已导出 ' + rows.length + ' 条', duration: 2500 });
      return path;
    } catch (e) {
      Logger.add('[录制] 导出失败：' + (e as Error).message);
      promptAction.showToast({ message: '导出失败：' + (e as Error).message });
      return '';
    }
  }

  /** 明细丢失时（三档数值还在）合成一份可导出的行。 */
  private synthRows(): RssiSample[] {
    const out: RssiSample[] = [];
    const now: number = Date.now();
    for (const label of ['near', 'mid', 'far']) {
      const arr: number[] | null = this.arrOf(label);
      if (arr === null) continue;
      for (const v of arr) {
        out.push({ t: now, rssi: v, avg: -100, proximity: '', label: label });
      }
    }
    return out;
  }

  /**
   * 用录到的真实序列重跑判定引擎（用**当前生效**的阈值，不是写死默认值 —— 否则
   * 用户改过阈值再回放，看到的触发点跟实际运行不一致，纯误导）。
   */
  replay(): ReplayResult {
    const engine = new ProximityEngine();
    let index = 0;
    let nearAt = -1;
    let farAt = -1;
    let nearCount = 0;
    let farCount = 0;
    engine.onNear = () => {
      nearCount++;
      if (nearAt < 0) nearAt = index + 1;
    };
    engine.onFar = () => {
      farCount++;
      if (farAt < 0) farAt = index + 1;
    };
    const enter: number = Preferences.enterThreshold();
    const exit: number = Preferences.exitThreshold();
    for (index = 0; index < this.detail.length; index++) {
      const s: RssiSample = this.detail[index];
      engine.tick({
        connected: true,
        connRssi: s.rssi,
        lastAliveAt: s.t,
        actionBusy: false,
        enterThreshold: enter,
        exitThreshold: exit,
        roundGapMs: ProximityConfig.SCAN_ROUND_MS,
      });
    }
    return { total: this.detail.length, nearAt, farAt, nearCount, farCount };
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return Math.round(v);
}

export const RssiRecorder = new RssiRecorderImpl();