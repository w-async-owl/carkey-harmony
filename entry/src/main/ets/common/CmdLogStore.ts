import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';
import { Logger } from './Logger';

/**
 * 控车台账（对应安卓 CmdLogStore：每一次控车都留痕，可导出复盘）。
 *
 * 记什么：时间、指令、触发方式（手动/自动·走近/自动·离开）、通道（蓝牙/云端）、
 *         结果、详情、耗时。
 * 存哪：应用沙箱 filesDir/cmd_log.json（环形，最多 500 条），另可导出 CSV。
 * 为什么单独存文件而不是 preferences：台账会持续变长，preferences 更适合放配置项。
 */
const MAX_ENTRIES = 500;

export interface CmdLogEntry {
  ts: number;
  action: string;    // CarAction
  label: string;     // 中文名
  trigger: string;   // 手动 / 自动·走近 / 自动·离开
  channel: string;   // 蓝牙 / 云端 / 无通道
  ok: boolean;
  detail: string;
  costMs: number;
  /** ★ 2026-10-17：指令已下发但没等到车端回执（安卓口径 uncertain，界面上是黄色「未确认」）。 */
  uncertain?: boolean;
  /** ★ 2026-10-17：本该动作、但被门槛挡下（开关关闭/车况门控/冷却…），界面上是灰色「未执行」。 */
  skipped?: boolean;
  /**
   * ★ 2026-10-27（用户：「同一次自动锁车合并为一条日志后，会显示失败」）：
   * 主目标（锁车）已成功、但附加步骤（熄火/关车窗）有失败 → 橙「部分完成」。
   *
   * 为什么必须单独一档：三件套合并成一条后，如果沿用「所有步骤都成功才算成功」，
   * 只要关车窗云端抖一下（拿不到 requestSerial 是常态），整条「锁车动作」就变红
   * 「失败」—— 而车其实已经锁好、熄火了。用户看到红标只会得出一个错误结论：车没锁。
   * 现在 ok 只由**锁车**这一步决定，附加步骤失败只降级为 partial，红/橙语义分明。
   */
  partial?: boolean;
  /**
   * ★ 2026-10-31（用户：「操作日志中每次因为蓝牙信号触发执行的阈值显示在最后」）：
   * 触发本次动作的蓝牙信号值（判定达成时刻的 EMA，取整 dBm，如 -83）。
   * 只对**自动触发**（自动·走近 / 自动·离开）有意义的写入；手动 / 兜底路径为 0
   * （桥层与 H5 对 0 值一律不显示）。H5 详情行尾部渲染为「信号-83dBm」。
   */
  rssi?: number;
}

/** 台账统计（账户页「操作日志」标题下的汇总行）。 */
export interface CmdLogStat {
  total: number;   // 全部条数（含历史，最多 500）
  ok: number;      // 成功
  unc: number;     // 未确认
  skip: number;    // 未执行
  bad: number;     // 真失败
  today: number;   // 今天 0 点之后的条数
  lastTs: number;  // 最近一条的时间（0 = 空台账）
}

class CmdLogStoreImpl {
  private entries: CmdLogEntry[] = [];
  private file: string = '';
  private loaded = false;

  init(ctx: common.UIAbilityContext): void {
    this.file = ctx.filesDir + '/cmd_log.json';
    this.load();
  }

  private load(): void {
    if (this.loaded || !this.file) return;
    this.loaded = true;
    try {
      if (!fs.accessSync(this.file)) return;
      const f = fs.openSync(this.file, fs.OpenMode.READ_ONLY);
      const size = fs.statSync(this.file).size;
      const buf = new ArrayBuffer(size);
      fs.readSync(f.fd, buf);
      fs.closeSync(f);
      // ★ 必须按 UTF-8 解码，不能用 String.fromCharCode 逐字节转 ——
      //   那是 Latin-1 语义：一个中文字符被拆成 3 个字节后会变成 3 个乱码字符。
      //   落盘时 writeSync(string) 默认就是 UTF-8，所以读回来也必须 UTF-8。
      const text = new Uint8Array(buf);
      const dec: util.TextDecoder = util.TextDecoder.create('utf-8');
      const s: string = dec.decodeToString(text);
      const parsed = JSON.parse(s) as CmdLogEntry[];
      if (parsed && parsed.length > 0) {
        this.entries = parsed;
      }
    } catch (e) {
      Logger.add('[台账] 读取历史失败（按空台账继续）：' + (e as Error).message);
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      const f = fs.openSync(this.file, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, JSON.stringify(this.entries));
      fs.closeSync(f);
    } catch (e) {
      Logger.add('[台账] 落盘失败：' + (e as Error).message);
    }
  }

  add(e: CmdLogEntry): void {
    this.entries.push(e);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    this.save();
  }

  /**
   * 就地改写**最后一条**台账（用于「车身反馈回执」异步回填）。
   *
   * ★ 为什么需要：控车的即时反馈必须先落一条「已下发」给用户看，
   *   等回执（最快 1.2s、最多 7s）回来再补细节。
   *   如果回执另起一条，台账里同一次操作会出现两条记录，
   *   用户会以为控了两次；覆盖写则保持"一次操作一条记录"。
   */
  patchLast(detail: string, ok: boolean, costMs: number): void {
    if (this.entries.length === 0) return;
    const e: CmdLogEntry = this.entries[this.entries.length - 1];
    e.detail = detail;
    e.ok = ok;
    e.costMs = costMs;
    this.save();
  }

  /** ★ v46：最后一条的 ts（补核前记下，回调时比对——防止把补核写到新指令的记录上）。 */
  lastTs(): number {
    if (this.entries.length === 0) return 0;
    return this.entries[this.entries.length - 1].ts;
  }

  /** 最近 N 条（新在前）。 */
  recent(n: number): CmdLogEntry[] {
    const all = this.entries;
    const start = all.length > n ? all.length - n : 0;
    const out: CmdLogEntry[] = [];
    for (let i = all.length - 1; i >= start; i--) {
      out.push(all[i]);
    }
    return out;
  }

  count(): number {
    return this.entries.length;
  }

  /** 成功 / 失败统计。 */
  stat(): string {
    let ok = 0;
    for (const e of this.entries) {
      if (e.ok) ok++;
    }
    return '共 ' + this.entries.length + ' 条 · 成功 ' + ok + ' · 失败 ' + (this.entries.length - ok);
  }

  /**
   * 结构化统计（★ 2026-10-17：账户页「操作日志」的汇总行用）。
   *
   * 四态口径与界面一致，别再用 ok 二分会把「未执行/未确认」算成失败：
   *   ok=true → 成功；skipped=true → 未执行；uncertain=true → 未确认；其余 → 失败。
   * 优先级 skipped > uncertain：被门槛挡下的记录 ok=false 且语义是"没做"，
   * 先判 uncertain 会把它错标成"等回执"。
   */
  statObj(): CmdLogStat {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    const dayStart = d.getTime();
    let ok = 0;
    let unc = 0;
    let skip = 0;
    let bad = 0;
    let today = 0;
    for (const e of this.entries) {
      if (e.ts >= dayStart) today++;
      if (e.ok === true) {
        ok++;
      } else if (e.skipped === true) {
        skip++;
      } else if (e.uncertain === true) {
        unc++;
      } else {
        bad++;
      }
    }
    const last = this.entries.length > 0 ? this.entries[this.entries.length - 1].ts : 0;
    const out: CmdLogStat = {
      total: this.entries.length, ok: ok, unc: unc, skip: skip, bad: bad,
      today: today, lastTs: last,
    };
    return out;
  }

  /**
   * ★ 2026-12-13：只保留某个渠道最近 max 条（其余按时间顺序丢掉最旧的）。
   *
   * 为什么需要：设备侧日志（channel='设备'）是按"设备开机秒"倒进来的，
   * 一台设备一天就可能几十条；台账总共才 500 条，不单独限额的话，
   * 几天后手机自己发起的控车记录就会被挤没 —— 那才是用户真正要复盘的部分。
   */
  trimChannel(channel: string, max: number): void {
    let n = 0;
    for (const e of this.entries) {
      if (e.channel === channel) {
        n++;
      }
    }
    if (n <= max) {
      return;
    }
    let drop = n - max;
    const out: CmdLogEntry[] = [];
    for (const e of this.entries) {
      if (drop > 0 && e.channel === channel) {
        drop--;
        continue;
      }
      out.push(e);
    }
    this.entries = out;
    this.save();
  }

  clear(): void {
    this.entries = [];
    this.save();
    Logger.add('[台账] 已清空');
  }

  exportCsv(ctx: common.UIAbilityContext): string {
    if (this.entries.length === 0) {
      promptAction.showToast({ message: '台账为空', duration: 2000 });
      return '';
    }
    const path = ctx.filesDir + '/cmd_log.csv';
    const sb: string[] = ['时间,指令,触发,通道,结果,耗时ms,详情'];
    for (const e of this.entries) {
      const t = new Date(e.ts).toLocaleString('zh-CN', { hour12: false });
      sb.push([t, e.label, e.trigger, e.channel, e.ok ? '成功' : '失败',
        String(e.costMs), e.detail.replace(',', '，')].join(','));
    }
    try {
      const f = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      // ★ 带UTF-8 BOM：Excel 打开无 BOM 的 UTF-8 CSV 会按本地编码(GBK)猜，
      //   结果中文全是乱码。CSV 是给人用Excel 看的，这一步必须做。
      fs.writeSync(f.fd, '﻿' + sb.join('\n') + '\n');
      fs.closeSync(f);
      Logger.add('[台账] CSV 已导出：' + path);
      promptAction.showToast({ message: '已导出 ' + this.entries.length + ' 条', duration: 2500 });
      return path;
    } catch (e) {
      Logger.add('[台账] 导出失败：' + (e as Error).message);
      return '';
    }
  }
}

export const CmdLogStore = new CmdLogStoreImpl();

/** 时间格式化：MM-DD HH:mm:ss。 */
export function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => (n < 10 ? '0' + n : String(n));
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
