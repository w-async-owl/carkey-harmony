import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { Logger } from '../common/Logger';
import { BydBleConstants } from './BydBleConstants';

/**
 * 车机下行帧抓取器 —— 回答"车机到底认不认我们"这个问题的唯一实证手段。
 *
 * ════════════════════════════════════════════════════════════════════════
 * ★ 为什么需要它（这是本模块存在的唯一理由）
 *
 *   蓝牙控车卡在 `libJniBtLib.so` 动态段被剥除、且加密核心加壳运行时才解密。
 *   在那之前，所有"车机认不认凭据"的判断都只能是猜。本模块把车机的**真实下行帧**
 *   抓下来摆在界面上，让认/不认、code 是多少，变成**看得见的事实**而不是推测。
 *
 * ════════════════════════════════════════════════════════════════════════
 * 抓得到什么、抓不到什么（边界必须诚实说明，否则会误导判断）
 *
 *   抓得到：
 *     · 0x22版本应答 —— 车机在线、协议版本对齐
 *     · 0x20  KA 应答  —— 车机给出挑战 g2（含 vc随机数），证明"车机愿意跟我们说话"
 *     · 任何车机主动下行的心跳/状态帧（即使我们没发东西，它也可能主动发）
 *     · 0x21E2 / 0x24E5 / 0x2BD8 / 0x3D00 —— **只要车机发了就一定抓得到并解析**
 *
 *   抓不到（不是本模块的问题，是帧造不出来）：
 *     · 我们**主动**触发的 0x21E2 认证应答 —— 需要先发 UserId/Pwd **密文帧**，
 *       密文要`libJniBtLib.so` 的 createAuthenticationFrame，造不出来。
 *     · 同理 0x24E5 执行结果、0x2BD8 阶段标志，也需要先成功认证。
 *     ⇒ 所以本页提供「半握手探测」：**只发明文可用的版本帧 + KA 帧**
 *       （这两帧在三场官方抓包里逐字节一致、车端都回过，造得出来），
 *       用 0x22 / 0x20 来判定"链路通不通、车机在不在"。
 *       认证能不能过，只有等密文帧能造出来的那天才算数。
 */

/** 车机下行帧命令码（对齐安卓 LegacyBleFrames.RSP_*）。 */
export class DownCmd {
  static readonly VERSION = 0x22;      // 版本应答
  static readonly KA = 0x20;           // KA 应答（含车机挑战）
  static readonly AUTH = 0x21;         // 认证应答，后跟 E2 + code
  static readonly AUTH2 = 0x2b;        // 阶段标志，后跟 D8 + flag
  static readonly CTRL = 0x24;         // 执行结果，后跟 E5 xx xx + code
  static readonly CTRL2 = 0x3d;        // 执行确认（部分车型走这条）
  static readonly CHALLENGE = 0x2a;    // DK 握手受理帧 A5 5A 2A D6 ‖ flag ‖ carRandom8(8B)
}

/** 一条下行帧记录。 */
export interface DownFrame {
  ts: number;
  raw: string;       // 完整 hex（含 A5 5A 头 / F5 FA 尾）
  cmd: number;       // 命令码；非协议帧为 -1
  verdict: string;   // 人类可读判定
  good: boolean;     // 是否有积极意义（0x22/0x20/0x21 code=1 等）
  bytes: number;
  /**
   * 全局接收序号（=totalRx 当时的值），单调递增、不受环形缓冲裁剪影响。
   * 半握手探测用它做"发送前水位线"，与数组下标**不同量纲**，不可混用。
   * 历史持久化数据可能没有该字段，读取时按 0 兜底。
   */
  seq?: number;
}

const MAX_FRAMES = 120;
const FILE = 'ble_downlink.json';

export class BleDownlinkImpl {
  private frames: DownFrame[] = [];
  private file: string = '';
  private loaded = false;

  /** 是否处于抓取状态（关闭时不订阅通知，也不解析，省电且不打扰车机）。 */
  private capturing = false;
  private subs: Array<{ serviceUuid: string; characteristicUuid: string }> = [];
  /** 订阅是否已成功（写 CCCD 2902）。false 时只能靠主动读，界面要如实告知。 */
  private notifyOn = false;
  private lastVerdict = '';
  /** 统计 */
  private totalRx = 0;
  private protocolRx = 0;

  init(ctx: common.UIAbilityContext): void {
    this.file = ctx.filesDir + '/' + FILE;
    this.load();
  }

  // ── 持久化 ──────────────────────────────────────────────────────────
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
      const dec: util.TextDecoder = util.TextDecoder.create('utf-8');
      const parsed = JSON.parse(dec.decodeToString(new Uint8Array(buf))) as DownFrame[];
      if (parsed && parsed.length > 0) {
        // ★ 2026-10-09 v6：历史帧只留作 UI 展示，seq 一律清零。
        //   此前历史帧带着上一进程的 seq（同样从 1 起）进入环形缓冲，而新进程
        //   totalRx 也从 0 起 —— frameAfter/seenCmd 的「seq > base」会先命中
        //   上一进程的陈旧帧（实测 v5 进程反复取到 v3/v4 时代的 flag=0 陈旧
        //   挑战帧，把车机每条新鲜受理全部遮蔽，认证永远起不来；今晨"车机
        //   回陈旧 carRnd"的假象同源）。seq=0 永远不大于 base ≥ 0，历史帧
        //   从此对探测完全不可见。
        for (let i = 0; i < parsed.length; i++) {
          parsed[i].seq = 0;
        }
        this.frames = parsed;
      }
    } catch (e) {
      Logger.add('[下行] 读取历史失败：' + (e as Error).message);
    }
  }

  // ── ★ 2026-10-19（对齐上游 v60.2）：落盘合批 ──────────────────────────
  //   认证突发期车机 100ms 级连发数帧，旧逻辑每帧同步全量落盘一次
  //   （120 帧数组整个 JSON 序列化 + 重写文件），纯诊断数据不值得这个 IO 开销。
  //   帧先标脏、2s 合并写一次；clear() 这类关键点仍立即落盘。
  //   代价：进程恰好在 2s 窗口内被杀时丢最后几帧诊断记录（frames 加载时 seq
  //   本来就清零，只影响 UI 展示，不影响协议判定），可接受。
  private saveDirty: boolean = false;
  private saveTimer: number | null = null;

  private saveSoon(): void {
    if (!this.file) return;
    this.saveDirty = true;
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.saveDirty) {
        this.saveDirty = false;
        this.save();
      }
    }, 2000) as unknown as number;
  }

  private save(): void {
    if (!this.file) return;
    try {
      const f = fs.openSync(this.file, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, JSON.stringify(this.frames));
      fs.closeSync(f);
    } catch (e) {
      Logger.add('[下行] 落盘失败：' + (e as Error).message);
    }
  }

  // ── 状态查询（UI 用）────────────────────────────────────────────────
  isCapturing(): boolean { return this.capturing; }
  isNotifyOn(): boolean { return this.notifyOn; }
  lastVerdictText(): string { return this.lastVerdict; }
  total(): number { return this.totalRx; }
  protocolCount(): number { return this.protocolRx; }

  /**
   * 当前**最新一帧**的命令码（非协议帧为 -1，没有帧为 -2）。
   * 供半握手探测判定"我要等的那帧到了没有"。
   */
  lastCmd(): number {
    if (this.frames.length === 0) {
      return -2;
    }
    return this.frames[this.frames.length - 1].cmd;
  }

  /**
   * 帧序号游标 —— 供半握手探测取"发送前的水位线"。
   *
   * ★ 为什么不能用 frames.length 当基准（这是踩过的大坑）：
   *   环形缓冲 MAX_FRAMES=120，写满后每次 push 都伴随 splice 掉最老的一帧，
   *   于是 **length 永久卡在 120**。探测若拿 length 当 base，
   *   seenCmd(0x22, 120) 会去扫 i∈[120,120) 这个空区间 → 永远 false。
   *   实测后果：车机明明在 100ms 内回了 0x22（甚至同一秒内），
   *   探测器却报"等待 0x22 超时；期间最后收到 cmd=34"——34 就是 0x22 的十进制。
   *   全天 229 次 0x22 应答被误判成失败（真实成功 60 次两步全通）。
   *   ⇒ 改用单调递增、不受裁剪影响的 totalRx 做水位线，逐帧记录 seq 来比对。
   */
  rxCursor(): number { return this.totalRx; }

  /**
   * 指定命令码是否在「水位线 base 之后」出现过。
   *
   * @param base 发送前用 rxCursor() 取的水位线（不是数组下标！）
   */
  seenCmd(cmd: number, base: number): boolean {
    for (let i = 0; i < this.frames.length; i++) {
      const seq: number = this.frames[i].seq || 0;
      if (seq > base && this.frames[i].cmd === cmd) {
        return true;
      }
    }
    return false;
  }

  /** 帧数组长度（仅供 UI 展示条数，**不可**用作探测基准）。 */
  size(): number { return this.frames.length; }

  /**
   * 找「水位线 base 之后」第一条指定命令码的帧（供探测取 code 字节等细节）。
   * base 用 rxCursor() 取；找不到返回 null。
   */
  frameAfter(cmd: number, base: number): DownFrame | null {
    for (let i = 0; i < this.frames.length; i++) {
      const seq: number = this.frames[i].seq || 0;
      if (seq > base && this.frames[i].cmd === cmd) {
        return this.frames[i];
      }
    }
    return null;
  }

  /** 抓取能力说明（界面上如实告知边界，不含糊）。 */
  capabilityText(): string {
    if (this.notifyOn) {
      return '已订阅车机通知，任何下行帧都会自动抓取并解析。';
    }
    return '未订阅通知（车机一般不主动发），需用「半握手探测」主动问一句才有回音。';
  }

  /** 最近 N 条（新在前）。 */
  recent(n: number): DownFrame[] {
    const all = this.frames;
    const start = all.length > n ? all.length - n : 0;
    const out: DownFrame[] = [];
    for (let i = all.length - 1; i >= start; i--) {
      out.push(all[i]);
    }
    return out;
  }

  /** 记录 GATT 层订阅到的特征（由 GattProbe 调用）。 */
  noteSubscription(ok: boolean, detail: string): void {
    this.notifyOn = ok;
    Logger.add('[下行] 通知订阅 ' + (ok ? '成功' : '失败') + '：' + detail);
  }

  setCapturing(on: boolean): void {
    this.capturing = on;
    Logger.add('[下行] 抓取开关 → ' + (on ? '开' : '关'));
  }

  clear(): void {
    this.frames = [];
    this.lastVerdict = '';
    this.totalRx = 0;
    this.protocolRx = 0;
    // 清空是「关键点」：先撤掉在途的合批定时器，否则 2s 后那次延迟写
    // 会把清空前的帧又写回文件；然后立即写一次空表。
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveDirty = false;
    this.save();
    Logger.add('[下行] 已清空');
  }

  // ── 帧解析 ─────────────────────────────────────────────────────────
  /**
   * 解析一帧车机下行数据。
   *
   * 协议帧结构（安卓 LegacyBleFrames.payload 口径）：
   *   A5 5A | payload… | F5 FA
   * payload 首字节即命令码；认证/执行结果的判定字节在固定位置。
   */
  parse(data: Uint8Array): DownFrame {
    this.totalRx++;
    const raw: string = BleDownlinkImpl.hexOf(data);
    let cmd: number = -1;
    let verdict: string = '';
    let good = false;

    if (data.length < 6 || data[0] !== 0xA5 || data[1] !== 0x5A) {
      verdict = '非 A55A 协议帧（' + data.length + 'B）';
    } else {
      // 尾部 F5 FA 可能缺（部分帧以 notify 单包发出时带尾）
      const hasTail: boolean = data[data.length - 2] === 0xF5 && data[data.length - 1] === 0xFA;
      const end: number = hasTail ? data.length - 2 : data.length;
      if (end <= 2) {
        verdict = 'A55A 帧但无负载';
      } else {
        cmd = data[2];
        // ── 逐命令码判定（字节位置严格按安卓侧解析口径，避免误读）──
        if (cmd === DownCmd.VERSION) {
          good = true;
          verdict = '✓ 版本应答 0x22 —— 车机在线且协议版本对齐';
        } else if (cmd === DownCmd.CHALLENGE) {
          // A5 5A 2A D6 ‖ flag(data[4]) ‖ carRandom8(data[5..13)) ‖ …
          // flag=01 受理（带 8B 车机随机数）；00 未就绪（body 全 FF，正常需重试）
          const flag: number = data.length > 4 ? data[4] : -1;
          good = flag === 1;
          verdict = (flag === 1)
            ? '★★ DK 受理 0x2AD6 flag=1 —— 车机给出 carRandom8，可发认证帧'
            : '· DK 受理 0x2AD6 flag=0x' + BleDownlinkImpl.hexByte(flag)
              + '（00=车机未就绪，需重发 AppRnd）';
        } else if (cmd === DownCmd.KA) {
          good = true;
          const g2: string = BleDownlinkImpl.payloadHex(data, 2);
          verdict = '✓ KA 应答 0x20 —— 车机给出挑战（车机在对话）｜负载 ' + g2;
        } else if (cmd === DownCmd.AUTH) {
          // A5 5A 21 E2 <code> … → code 在 payload[2]（即原始 data[4]）
          const code: number = data.length > 4 ? data[4] : -1;
          good = code === 1;
          verdict = (code === 1)
            ? '★★ 认证应答 0x21E2 code=1 —— 车机认可凭据'
            : '✗ 认证应答 0x21E2 code=' + code + ' —— 车机拒了（凭据/密文不对）';
        } else if (cmd === DownCmd.AUTH2) {
          // A5 5A 2B D8 <flag> … → flag 在 data[4]
          const flag: number = data.length > 4 ? data[4] : -1;
          good = flag === 1;
          verdict = (flag === 1)
            ? '★★ 阶段标志 0x2BD8 flag=1 —— 已进入控车阶段'
            : '· 阶段标志 0x2BD8 flag=0x' + BleDownlinkImpl.hexByte(flag) + '（0x60=车机拒）';
        } else if (cmd === DownCmd.CTRL) {
          // A5 5A 24 E5 xx xx <code> → code 在 payload[3]（即 data[5]）
          const code: number = data.length > 5 ? data[5] : -1;
          good = code === 1;
          verdict = (code === 1)
            ? '★★ 执行结果 0x24E5 code=1 —— 车机执行成功'
            : '✗ 执行结果 0x24E5 code=' + code + ' —— 车机拒绝执行';
        } else if (cmd === DownCmd.CTRL2) {
          good = true;
          verdict = '★★ 执行确认 0x3D00 —— 车机确认已执行';
        } else {
          verdict = '· 未知下行命令码 0x' + BleDownlinkImpl.hexByte(cmd) + '（已留存原始字节）';
        }
      }
    }

    if (cmd >= 0) this.protocolRx++;
    const fr: DownFrame = {
      ts: Date.now(), raw: raw, cmd: cmd, verdict: verdict, good: good,
      bytes: data.length, seq: this.totalRx
    };
    this.frames.push(fr);
    if (this.frames.length > MAX_FRAMES) {
      this.frames.splice(0, this.frames.length - MAX_FRAMES);
    }
    this.lastVerdict = verdict;
    this.saveSoon();   // ★ v60.2：逐帧落盘改 2s 合并（见 saveSoon 注释）
    Logger.add('[下行] << ' + fr.bytes + 'B ' + raw);
    Logger.add('[下行]    ' + verdict);
    return fr;
  }

  // ── 小工具 ─────────────────────────────────────────────────────────
  static hexOf(d: Uint8Array): string {
    let s: string = '';
    for (let i = 0; i < d.length; i++) {
      s += BleDownlinkImpl.hexByte(d[i]);
    }
    return s;
  }

  static hexByte(v: number): string {
    const n: number = v < 0 ? v + 256 : v;
    return n < 16 ? '0' + n.toString(16).toUpperCase() : n.toString(16).toUpperCase();
  }

  /** 取 payload 第from 字节起的 hex（已剥A5 5A 头与 F5 FA 尾）。 */
  static payloadHex(d: Uint8Array, from: number): string {
    const hasTail: boolean = d.length >= 2 && d[d.length - 2] === 0xF5 && d[d.length - 1] === 0xFA;
    const end: number = hasTail ? d.length - 2 : d.length;
    let s: string = '';
    for (let i = from; i < end; i++) {
      s += BleDownlinkImpl.hexByte(d[i]);
    }
    return s.length > 0 ? s : '(空)';
  }

  /** 供 GattProbe 判断是否为目标下行特征。 */
  static isRecvChar(uuid: string): boolean {
    return uuid.toUpperCase() === BydBleConstants.UUID_RECV_CHAR.toUpperCase();
  }

  /** 供 GattProbe 判断是否为目标上行特征。 */
  static isSendChar(uuid: string): boolean {
    return uuid.toUpperCase() === BydBleConstants.UUID_SEND_CHAR.toUpperCase();
  }
}

export const BleDownlink = new BleDownlinkImpl();