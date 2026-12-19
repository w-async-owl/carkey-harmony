import { fileIo as fs } from '@kit.CoreFileKit';
import { Logger } from './Logger';

/**
 * ════════════════════════════════════════════════════════════════════════
 * ★ v53 结构化诊断日志（Forensics）—— **为"下班跑一次、下班后离线分析"设计**
 * ════════════════════════════════════════════════════════════════════════
 *
 * ## 为什么不用普通 Logger 就够了？
 * Logger 是给人看的中文流水（"第 2 次取车况异常：…"），一次测试几百行，
 * 事后要靠人工逐行拼时间线 —— 而我们排查的恰恰是**时序**问题
 * （谁先谁后、隔了多久、哪一轮开始不对）。人眼拼这个非常慢。
 *
 * ## 本模块的定位：机器可读的单行 CSV 事件流
 *   - 每个事件**一行**，形如 `F53|<seq>|<tRelMs>|<EVENT>|<k=v;k=v>`；
 *   - 全部走 `Logger.add`（带 `[F53]` 前缀）**同时**独立落盘一份纯 CSV 文件，
 *     拉文件即可全量分析，不必从 app.log 里剔杂音；
 *   - 字段顺序固定、单位统一（ms / dBm / 三态 -1/0/1）。
 *
 * ## ★ 取证纪律（硬约束，不可放宽）
 *   **只打键名与数值枚举，绝不打敏感值。**
 *   允许：事件名、耗时、RSSI(dBm)、三态(-1/0/1)、轮次计数、云端 code、
 *         通道名、verdict、错误码类别（224/404/超时）。
 *   禁止：PIN、token、VIN、账号、手机号、车牌、dk 密钥、位置坐标。
 *   实现上靠 `num()/enumv()/str()` 三个白名单构造器约束，
 *   任何 str() 都必须显式传 allowlisted=true，编译期不保证但代码审查可查。
 *
 * ## 开关
 *   开启：`Preferences.forensicsOn()`（设置页/Debug 页写入）；默认**关闭**，
 *   关闭时本模块是纯 no-op，零 IO、零日志噪声。
 *   关闭后文件仍在 `files/forensics.csv`，可随时删（不影响功能）。
 */

/** 白名单字符串集合：只有这些值允许原样写入文件。 */
const ALLOW_STR: string[] = [
  // 事件名
  'TICK', 'STATE', 'ACTION', 'RECEIPT', 'BUDGET', 'AUTH', 'CH', 'CLOUD', 'TASK', 'SEED',
  // 通道 / 结论
  'ble', 'cloud', 'none', 'auto', 'bleLocked', 'cloudLocked',
  'confirmed', 'rejected', 'unconfirmed', 'unknown', 'want', 'got',
  // 判定位
  'near', 'far', 'mid', 'weak', 'lost', 'thawed', 'busy', 'none',
  // ★ v54：车内骤降守卫（疑似入车，quickHit 压制期）
  'plunge',
  // DK 认证阶段
  'kick', 'wake', 'apprnd', 'authframe', 'wait2bd8', 'session', 'ctrl', 'busyWait',
  // 错误类别（不含原文，避免夹带敏感串）
  'throttle224', 'http404', 'netTimeout', 'parseErr', 'offline', 'noVin', 'noLogin', 'other',
  // 回执字段名
  'locked', 'windowClosed', 'trunkClosed', 'acOn', 'engineOn',
  // ★ v53.2：ACTION.act 全量指令词（CarAction）—— 旧版漏列导致 CSV 里全是 other
  'unlock', 'lock', 'trunk', 'window', 'flash', 'find', 'start', 'stall',
  'acOn', 'acOff', 'bookingAir',
  // ★ v53.2：ACTION.trig 触发词（BleDaemon 实际传入值）
  '手动', '自动·走近', '自动·离开',
  // ★ v53.2：BLE 直控回执字段（0x24E5 路径不发云端核对，改记 bleAck）
  'bleAck',
];

function fxStr(v: string): string {
  if (ALLOW_STR.indexOf(v) >= 0) return v;
  // 未列入白名单 → 降级成 'other'，绝不原样落盘
  return 'other';
}
function fxNum(v: number): string {
  if (typeof v !== 'number' || isNaN(v)) return 'nan';
  return String(Math.round(v));
}
function fxBool(v: boolean): string { return v ? '1' : '0'; }
function fxTri(v: number): string {
  // 三态白名单：-1/0/1，其余一律 nan
  if (v === -1 || v === 0 || v === 1) return String(v);
  return 'nan';
}

/** 云端错误消息 → 白名单类别。只看码与关键词，不转发原文。 */
export function classifyCloudError(msg: string): string {
  const m = msg;
  if (m.indexOf('code=224') >= 0) return 'throttle224';
  // ★ 2026-10-17：`code=2 网络繁忙` 是通用拒受理（缺 PIN 会话态 / 报文非法 /
  //   车机休眠），单独记一类 —— 它不是限流，别混进 throttle224 影响排查。
  if (m.indexOf('code=2 ') >= 0 || m.indexOf('网络繁忙') >= 0) return 'busy2';
  if (m.indexOf('HTTP 404') >= 0 || m.indexOf('HTTP404') >= 0) return 'http404';
  if (m.indexOf('timeout') >= 0 || m.indexOf('Timeout') >= 0) return 'netTimeout';
  if (m.indexOf('解析') >= 0 || m.indexOf('JSON') >= 0 || m.indexOf('报文') >= 0) return 'parseErr';
  if (m.indexOf('休眠') >= 0 || m.indexOf('离线') >= 0) return 'offline';
  if (m.indexOf('VIN') >= 0) return 'noVin';
  if (m.indexOf('未登录') >= 0) return 'noLogin';
  return 'other';
}

interface FxFileSink {
  path: string;
}

class ForensicsImpl {
  private enabled: boolean = false;
  private seq: number = 0;
  private t0: number = 0;
  private sink: FxFileSink | null = null;
  /** 环形缓冲（Debug 页实时看用），与落盘同步。 */
  private ringBuf: string[] = [];
  private static readonly RING_CAP = 500;
  private fd: number = -1;
  /** 本次开启后已落盘行数。 */
  private written: number = 0;
  /**
   * ★ v53.1：挂起开关。离线自检运行期间置 true —— 自检会构造引擎喂几百轮
   * tick，这些输出属于测试数据，混进真实取证 CSV 会污染离线分析。
   * 挂起只静默 ev()，不动 fd / enabled / 计数。
   */
  private suspended: boolean = false;
  /**
   * ★ 1.74 降噪：TICK 采样计数 + 上一行状态。
   * 判定循环 250ms 一轮 ⇒ TICK 原本 4 行/秒、一天 30 万行（CSV 33.3MB），
   * 而离线分析真正关心的是「状态何时变、变化前后几轮什么样」。
   * 现在：状态切换那一轮**必记**，状态不变时每 4 轮（约 1s）记一行。
   */
  private tickN: number = 0;
  private lastTickState: string = '';
  /** ★ 1.74：当前文件已写字节数（与 Logger 同款滚动策略，上限 8MB）。 */
  private bytes: number = 0;

  private static readonly MAX_FILE_BYTES = 8 * 1024 * 1024;

  /** 由 Ability 注入 filesDir，生成路径并打开文件句柄。 */
  setup(filesDir: string, enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) return;
    // ★ v53.1：重复开启先关旧句柄，防 fd 泄漏（旧版每次 enable 都新开一个）。
    this.closeFile();
    const path = filesDir + '/forensics.csv';
    this.sink = { path: path };
    this.t0 = Date.now();
    this.seq = 0;
    this.written = 0;
    this.tickN = 0;
    this.lastTickState = '';
    this.bytes = 0;
    try {
      const f = fs.openSync(path,
        fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.APPEND);
      this.fd = f.fd;
      try {
        this.bytes = fs.statSync(path).size;
      } catch (e) {
        this.bytes = 0;
      }
      this.raw('META|schema=v53;file=forensics.csv;' +
        'fields=seq,tRel,event,kvs;units=ms/dBm/tri');
      Logger.add('[F53] 诊断日志已开启：' + path);
    } catch (e) {
      // ★ v53.1：打开失败必须把 enabled 拉回 false —— 否则 enableAt 会返回
      //   true，Debug 页显示"已开始"但一个字都没落盘（假成功）。
      this.fd = -1;
      this.enabled = false;
      Logger.add('[F53] 诊断日志开启失败：' + (e as Error).message);
    }
  }

  isOn(): boolean { return this.enabled; }

  /** 已落盘行数（Debug 页显示，避免用户以为没记录）。 */
  writtenLines(): number { return this.written; }

  /** 当前落盘路径（未开启时返回空串）。 */
  path(): string { return this.sink === null ? '' : this.sink.path; }

  /**
   * 运行中开启（Debug 页按钮直接调，无需重启守护）。
   * 复用 setup：重置 t0/seq，本次开启独立计时；文件用 APPEND，历史行保留。
   */
  enableAt(filesDir: string): boolean {
    if (this.enabled) return true;
    this.setup(filesDir, true);
    return this.enabled;
  }

  /** 运行中切换开关（Debug 页用）。★ v53.1：关闭时同步释放文件句柄。 */
  setEnabled(v: boolean): void {
    if (v === this.enabled) return;
    this.enabled = v;
    if (!v) this.closeFile();
    Logger.add('[F53] 诊断日志' + (v ? '已开启' : '已关闭'));
  }

  /** ★ v53.1：挂起/恢复落盘（离线自检运行期间用，防测试数据污染真实取证）。 */
  setSuspended(v: boolean): void { this.suspended = v; }

  /** ★ v53.1：关闭并释放文件句柄（幂等）。 */
  private closeFile(): void {
    if (this.fd >= 0) {
      try {
        fs.closeSync(this.fd);
      } catch (e) {
        Logger.add('[F53] 关闭诊断日志句柄失败：' + (e as Error).message);
      }
      this.fd = -1;
    }
  }

  /**
   * 打一条事件。
   * @param event 事件名（必须已列入 ALLOW_STR）
   * @param kvs   键值串，形如 "rssi=-78;med=-80;sm=-79"
   */
  ev(event: string, kvs: string): void {
    if (!this.enabled || this.suspended) return;
    const line = 'F53|' + fxNum(this.seq++) + '|' +
      fxNum(Date.now() - this.t0) + '|' + fxStr(event) + '|' + kvs;
    this.raw(line);
    // ★ 1.74：TICK **不再双写进 app.log** —— 它 250ms 一条，双写等于把 app.log
    //   撑到几十 MB，还逼着 Logger 每行做一次 open/write/close（前台耗时大头）。
    //   CSV 本身是独立的、可拉取的文件，排障能力不受影响。
    if (fxStr(event) !== 'TICK') {
      Logger.add('[F53] ' + fxStr(event) + ' ' + kvs);
    }
  }

  private raw(line: string): void {
    this.ringBuf.push(line);
    if (this.ringBuf.length > ForensicsImpl.RING_CAP) {
      this.ringBuf.splice(0, this.ringBuf.length - ForensicsImpl.RING_CAP);
    }
    if (this.fd < 0) return;
    try {
      if (this.bytes >= ForensicsImpl.MAX_FILE_BYTES) {
        this.roll();
        if (this.fd < 0) return;
      }
      fs.writeSync(this.fd, line + '\n');
      this.bytes += line.length + 1;
      this.written++;
    } catch (e) {
      // 落盘失败只静音一次，不刷屏（否则日志本身被日志刷爆）
      this.fd = -1;
      Logger.add('[F53] 诊断日志写入失败，已停止落盘（内存仍可用）');
    }
  }

  /** ★ 1.74：CSV 滚动 —— 超过 8MB 时留一份 forensics.1.csv，重建新文件。 */
  private roll(): void {
    const p = this.sink === null ? '' : this.sink.path;
    if (p.length === 0) return;
    this.closeFile();
    const bak = p.replace('.csv', '.1.csv');
    try {
      fs.unlinkSync(bak);
    } catch (e) {
      /* 无旧备份，正常 */
    }
    try {
      fs.renameSync(p, bak);
    } catch (e) {
      /* 改名失败就继续追加原文件 */
    }
    this.bytes = 0;
    try {
      const f = fs.openSync(p, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.APPEND);
      this.fd = f.fd;
    } catch (e) {
      this.fd = -1;
      Logger.add('[F53] 诊断日志滚动后重开失败：' + (e as Error).message);
    }
  }

  /** 追加一条人类可读说明（同样走 CSV，值经 str 白名单）。 */
  note(text: string): void {
    this.ev('ACTION', 'note=' + fxStr(text));
  }

  /** Debug 页快照。 */
  snapshot(lines: number = 200): string[] {
    return this.ringBuf.slice(-lines);
  }

  /** 导出纯 CSV 到 filesDir/forensics_export.csv（用户可自行取）。 */
  exportCsv(): string {
    if (this.sink === null) return '';
    return this.sink.path;
  }

  // ── 便捷构造器（供各层调用，避免到处拼字符串）──────────────────────────

  /** 邻近判定每轮一行（离线分析的主数据源）。 */
  tick(state: string, rssi: number, med: number, smooth: number, ns: number,
    fs_: number, floor: number, flags: string): void {
    // ★ 1.74：状态没变就每 4 轮（≈1s）记一行；变状态那轮必记。
    this.tickN++;
    const changed: boolean = state !== this.lastTickState;
    if (!changed && this.tickN % 4 !== 0) return;
    this.lastTickState = state;
    this.ev('TICK', 'st=' + fxStr(state) + ';rssi=' + fxNum(rssi) + ';med=' + fxNum(med) +
      ';sm=' + fxNum(smooth) + ';ns=' + fxNum(ns) + ';fs=' + fxNum(fs_) +
      ';floor=' + fxNum(floor) + ';f=' + fxStr(flags));
  }

  /** 状态迁移（含触发原因与耗时）。 */
  state(from: string, to: string, reason: string, costMs: number): void {
    this.ev('STATE', 'from=' + fxStr(from) + ';to=' + fxStr(to) + ';why=' + fxStr(reason) +
      ';ms=' + fxNum(costMs));
  }

  /** 控车动作发起。 */
  action(act: string, trigger: string, budget: number): void {
    this.ev('ACTION', 'act=' + fxStr(act) + ';trig=' + fxStr(trigger) + ';budget=' + fxNum(budget));
  }

  /**
   * 进展感知预算的一次判定。
   * @param reason 预算扣减原因：进展类型或 'stale'（无进展）
   */
  budget(phase: string, elapsed: number, remain: number, reason: string): void {
    this.ev('BUDGET', 'ph=' + fxStr(phase) + ';el=' + fxNum(elapsed) +
      ';rem=' + fxNum(remain) + ';why=' + fxStr(reason));
  }

  /** DK 认证阶段推进（进展感知的关键信号源）。 */
  auth(phase: string, ok: boolean, ms: number): void {
    this.ev('AUTH', 'ph=' + fxStr(phase) + ';ok=' + fxBool(ok) + ';ms=' + fxNum(ms));
  }

  /** 通道决策/切换。 */
  channel(route: string, actual: string, switched: boolean, ok: boolean): void {
    this.ev('CH', 'route=' + fxStr(route) + ';actual=' + fxStr(actual) +
      ';sw=' + fxBool(switched) + ';ok=' + fxBool(ok));
  }

  /** 云端请求结果（只打码与耗时，不打原文）。 */
  cloud(what: string, ok: boolean, costMs: number, errKind: string): void {
    this.ev('CLOUD', 'w=' + fxStr(what) + ';ok=' + fxBool(ok) + ';ms=' + fxNum(costMs) +
      ';err=' + fxStr(errKind));
  }

  /** 回执三态结论。 */
  receipt(verdict: string, field: string, baseVal: number, baseTrusted: boolean,
    gotRounds: number, windowMs: number, throttled: boolean, costMs: number): void {
    this.ev('RECEIPT', 'vd=' + fxStr(verdict) + ';fld=' + fxStr(field) +
      ';base=' + fxTri(baseVal) + ';bTrust=' + fxBool(baseTrusted) +
      ';rounds=' + fxNum(gotRounds) + ';win=' + fxNum(windowMs) +
      ';thr=' + fxBool(throttled) + ';ms=' + fxNum(costMs));
  }

  /** 长时任务事件。 */
  task(what: string, ok: boolean): void {
    this.ev('TASK', 'w=' + fxStr(what) + ';ok=' + fxBool(ok));
  }

  /** 状态播种（自愈链用）。 */
  seed(src: string, to: string): void {
    this.ev('SEED', 'src=' + fxStr(src) + ';to=' + fxStr(to));
  }
}

export const Forensics = new ForensicsImpl();

export const FxStr = { fxStr, fxNum, fxBool, fxTri };