/*
 * ══════════════════════════════════════════════════════════════════════
 * DeviceLink.ets —— 手机 ↔ ESP32 车钥匙（CarKeyLink）的业务层
 * ──────────────────────────────────────────────────────────────────────
 * 分两层：
 *   BleCtl.ets    纯通道：扫描 / 连接 / MTU / 分片读写 / Q: 与 P: 的收发
 *   DeviceLink    业务：把扫码会话（scan_*）拼成 P: 配置串、读回、校验
 *
 * 固件侧对应 blectl.cpp 的 doConfigSave()，键名一一对应：
 *   DK 新钥匙   P:legacy=0&dkey=<32hex>&keyNumber=<n>&carMac=<mac>
 *   老钥匙      P:legacy=1&legacyPwd=<28hex>&legacyPhone=<11位>
 *
 * ⚠ 写入能被设备接受的前提：手机**已在系统设置里配对** CarKeyLink。
 *   固件只接受已加密链路，未配对的写入会被静默丢弃（这不是 App 的 bug）。
 * ══════════════════════════════════════════════════════════════════════
 */
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BleCtl } from './BleCtl';
import { Preferences } from '../common/Preferences';

const DOMAIN: number = 0x0C4B;
const TAG: string = 'DeviceLink';

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function toInt(s: string, def: number): number {
  const v: number = Number.parseInt(s, 10);
  return Number.isNaN(v) ? def : v;
}

/**
 * UTF-8 百分号编码（备注名可以是中文）。
 *
 * 为什么不直接用 encodeURIComponent：设备侧的解码是 blectl 里的 urlDec（只认 %XX、
 * 不认 %uXXXX），而鸿蒙这里显式按 UTF-8 逐字节转最稳 —— 中文一个字 3 个 %XX。
 * 只放行 [0-9A-Za-z]，其余全部转义（含逗号，逗号是命令分隔符）。
 */
function pctEnc(s: string): string {
  const enc: util.TextEncoder = new util.TextEncoder();
  const b: Uint8Array = enc.encodeInto(s);
  let o: string = '';
  for (let i = 0; i < b.length; i++) {
    const v: number = b[i] & 0xFF;
    const alnum: boolean = (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122);
    if (alnum) {
      o += String.fromCharCode(v);
    } else {
      const h: string = v.toString(16).toUpperCase();
      o += '%' + (h.length < 2 ? ('0' + h) : h);
    }
  }
  return o;
}

/** 从扁平 JSON 文本里取一个标量字段。只用于界面展示，不参与任何判定。 */
export function jsonStr(json: string, key: string): string {
  const k: string = '"' + key + '":';
  let i: number = json.indexOf(k);
  if (i < 0) {
    return '';
  }
  i += k.length;
  while (i < json.length && json.charAt(i) === ' ') {
    i++;
  }
  if (i >= json.length) {
    return '';
  }
  if (json.charAt(i) === '"') {
    const e: number = json.indexOf('"', i + 1);
    return e < 0 ? '' : json.substring(i + 1, e);
  }
  let e: number = i;
  while (e < json.length) {
    const c: string = json.charAt(e);
    if (c === ',' || c === '}' || c === ']') {
      break;
    }
    e++;
  }
  return json.substring(i, e).trim();
}

/** 扫码授权落在本机的会话（BydKeyAuth 写 scan_*，这里只读） */
export class ScanSession {
  dk: string = '';
  pwd: string = '';
  phone: string = '';
  vin: string = '';
  mac: string = '';
  keyNo: string = '';
  family: string = '';
  keySrc: string = '';
  authAt: number = 0;

  static load(): ScanSession {
    const s: ScanSession = new ScanSession();
    s.dk = Preferences.scanGet('dk').trim();
    s.pwd = Preferences.scanGet('pwd').trim();
    s.phone = Preferences.scanGet('phone').trim();
    if (s.phone.length === 0) {
      s.phone = Preferences.scanGet('cloud_phone').trim();
    }
    s.vin = Preferences.scanGet('vin').trim();
    s.mac = Preferences.scanGet('mac').trim();
    s.keyNo = Preferences.scanGet('key_no').trim();
    s.family = Preferences.scanGet('family').trim();
    s.keySrc = Preferences.scanGet('key_src').trim();
    s.authAt = toInt(Preferences.scanGet('auth_at'), 0);
    return s;
  }

  /** 有 dk 或有 (pwd+phone) 才算拿到了可下发的凭据 */
  usable(): boolean {
    if (this.dk.length > 0) {
      return true;
    }
    return this.pwd.length > 0 && this.phone.length === 11;
  }

  /**
   * ★ 2026-12-13（「清除扫码凭据」）：手机侧那一份凭据整组清掉。
   * 落盘细节在 Preferences.scanClearAll()（那边有逐字段说明）。
   * ⚠ 只清手机不清设备 = 下次「写入设备」又把旧的推回去；两个按钮要一起用。
   */
  static clearAll(): Promise<void> {
    return Preferences.scanClearAll();
  }

  /**
   * ★ 2026-12-13：改写**本机扫码凭据里的车机地址**（`scan_mac`）。
   *
   * 为什么需要：扫码卡和 CarKeyLink 卡显示的都是这一份（凭据里的 carMac）。
   * 如果码是在另一台车（比如老车）上扫的，这里就一直是旧地址，
   * 而「写入设备」也会把旧地址重新推回设备 —— 于是设备连到真车机时不被认。
   * 用户已经确认"当前连的那台才是对的"时，把这份一起改掉，才算真正清干净。
   */
  static setCarMac(mac: string): Promise<void> {
    const m: string = mac.trim().toUpperCase();
    if (m.length < 17) {
      return Promise.resolve();
    }
    return Preferences.scanPut('mac', m);
  }

  /** 微信/截图里能看的脱敏摘要 */  summary(): string {
    if (this.dk.length > 0) {
      return 'DK 新钥匙 · dk ' + this.dk.substring(0, 4) + '…' + this.dk.substring(this.dk.length - 4);
    }
    if (this.pwd.length > 0) {
      const tail: string = this.phone.length >= 4 ? this.phone.substring(this.phone.length - 4) : '----';
      return '老钥匙 · 手机号 ****' + tail;
    }
    return '尚未拿到凭据';
  }
}

/** 设备状态汇总（Q:status + Q:config 的展示用子集） */
export class DeviceInfo {
  connected: boolean = false;
  addr: string = '';
  /** 车机地址（配置里的 carMac；空 = 固件自己扫车机） */
  carMac: string = '';
  /** ★ v1.93：缓存的车机地址（快速重连用，独立于 carMac）。
      「清除车辆信息」后这两项都应为空 —— 只看一个不能说明清干净了。 */
  carAddr: string = '';
  /** ★ 2026-12-13：Q:config 里到底有没有 `carAddr` 这个键。
      空字符串有两种含义：「已清空」和「老固件根本没这个字段」，界面不能混着显示。 */
  hasCarAddr: boolean = false;
  /** 车机对端：设备当前 BLE 链路上真正的车机地址（Q:status 的 ble.addr） */
  peerAddr: string = '';
  /** Q:status / Q:config 是否真的读到了（读失败时界面要说"未读到"，不能显示成"没写"） */
  statusOk: boolean = false;
  cfgOk: boolean = false;
  mtu: number = 0;
  err: string = '';
  ver: string = '';
  chip: string = '';
  heap: string = '';
  up: string = '';
  legacy: boolean = false;
  legacyCred: boolean = false;
  legacyTail: string = '';
  dkeySet: boolean = false;
  unlockEn: boolean = false;
  lockEn: boolean = false;
  leaveSec: number = 15;
  ustab: number = 2;
  txp: number = 7;
  lockActs: number = 1;
  lockOrder: number = 0;
  stepGapMs: number = 2000;
  /** 车机长连接（固件 carKeep）：开着时链路/会话常驻，按键直接发帧 */
  carKeep: boolean = true;
  /** ★ v1.97：OTA 提速开关（固件 otaFast，默认关） */
  otaFast: boolean = false;
  /** 分区槽：当前运行 / 下一个可写（v1.66 起有 otaNext，空=不支持 OTA） */
  otaRun: string = '';
  otaNext: string = '';
  /** v1.73 解锁后自动上电 */
  doorPwr: boolean = false;
  brakePwr: boolean = false;
  /** ★ 1.3.9：微动锁车下电总开关；打开后子开关才可用 */
  doorPreEn: boolean = false;
  /** ★ 1.3.8：已解锁时按门把手微动锁车前，先发熄火/关空调指令 */
  doorPreOff: boolean = false;
  brakePct: number = 8;
  pwrCmd: number = 3;
  /** ★ 2026-12-13：配对窗口剩余秒数（Q:status 的 pairWin，0 = 关着）。
      固件 < 2.0.2 没有这个字段 → 保持 -1，界面据此隐藏「配对开关」按钮。 */
  pairWin: number = -1;
  /** ★ 2026-12-24 / 固件 2.2.15：当前控制链路的加密/可信状态。
      老固件没有这两个字段 → 默认 true，保持原来的加密链路行为。
      未加密链路允许 H:pair 与 Q:log，但不允许读 Q:config / W:list。 */
  linkEnc: boolean = true;
  linkTrust: boolean = true;
  /** 设备侧当前已加密的手机链路数（phone.encN），配对后用来判断系统 HID 是否已加密 */
  phoneEncN: number = 0;
}

/**
 * ★ v1.94：已授权手机（钥匙页「已授权手机」卡）—— 来自设备 `W:list`。
 *
 * 固件回的是**每行一个扁平 JSON**（mac/nm/on/tr/ltk/my/age），不是嵌套数组：
 * 鸿蒙侧取值只有 jsonStr 那种扁平实现，啃不了 [{...}]。
 */
export class PhoneClient {
  mac: string = '';
  /** 备注名（空 = 未命名，用户可改，最多 8 个字） */
  name: string = '';
  /** 当前链路在（连上就算，不管加没加密） */
  online: boolean = false;
  /** 可信（用已有绑定密钥加密，或正处在配对窗口内） */
  trusted: boolean = false;
  /** 本次是拿绑定表里的 LTK 加密的（不是现场新配） */
  ltk: boolean = false;
  /** 就是「我的手机」（设备的 cfgTrustAddr） */
  mine: boolean = false;
  /** 本条链路已在线秒数（离线 0） */
  ageSec: number = 0;

  /** 列表左侧显示的名字 */
  display(): string {
    return this.name.length > 0 ? this.name : '未命名';
  }

  /** 右侧状态短标签 */
  stateText(): string {
    if (!this.online) {
      return '离线';
    }
    if (this.mine) {
      return '我的手机';
    }
    return this.trusted ? '在线' : '在线·未验证';
  }

  /** 备注为空时给个能区分人的提示：地址后两段 */
  hint(): string {
    const t: string = this.mac.toUpperCase();
    return t.length >= 17 ? ('尾号 ' + t.substring(t.length - 5)) : '';
  }
}

/** 每次操作的逐行日志（页面直接渲染） */
export class LogBuf {
  lines: string[] = [];

  add(s: string): void {
    const t: string = new Date().toTimeString().substring(0, 8) + '  ' + s;
    this.lines.push(t);
    if (this.lines.length > 120) {
      this.lines.shift();
    }
  }

  text(): string {
    return this.lines.join('\n');
  }

  clear(): void {
    this.lines = [];
  }
}

export class DeviceLink {
  private static inst: DeviceLink | null = null;
  /* ★ 2026-12-12：最近一次成功的响应缓存。
     真机上偶尔某一条 Q:config 会超时（设备主循环忙），界面就会从
     「老钥匙已写入」跳成「未读到配置（点刷新）」。有缓存就用缓存，
     宁可显示上一秒的值，也不要让卡片闪成"没读到"。 */
  private lastStatus: string = '';
  private lastCfg: string = '';

  static get(): DeviceLink {
    if (DeviceLink.inst === null) {
      DeviceLink.inst = new DeviceLink();
    }
    return DeviceLink.inst;
  }

  private ble(): BleCtl {
    return BleCtl.get();
  }

  /** 开始扫描/回连（幂等，重复调用无害） */
  start(): void {
    this.ble().start();
  }

  connected(): boolean {
    return this.ble().isConnected();
  }

  /** ★ 2026-12-14：OTA 独占期（后台任务要据此让路，别抢 GATT） */
  otaActive(): boolean {
    return this.ble().isOtaActive();
  }

  /** 读一次 Q:status + Q:config，汇总成 DeviceInfo */
  async refresh(): Promise<DeviceInfo> {
    const d: DeviceInfo = new DeviceInfo();
    const b: BleCtl = this.ble();
    d.connected = b.isConnected();
    d.addr = b.addrText();
    d.mtu = b.mtuValue();
    d.err = b.errText();
    if (!d.connected) {
      return d;
    }
    // ★ 2026-12-12：链路刚连上（或 GATT 操作槽刚被重连清掉）时第一次读会拿不到响应。
    //   重试 3 次、间隔拉长到 1.2 秒 —— 重连本身就要 0.6~1 秒。
    let st: string | null = null;
    for (let i = 0; i < 3; i++) {
      st = await b.request('Q:status');
      /* 必须以 '{' 开头且含 "ver" —— 半截响应（只有 addr 那种）一律重试 */
      if (st !== null && st.charAt(0) === '{' && jsonStr(st, 'ver').length > 0) {
        break;
      }
      st = null;
      await sleep(i === 0 ? 400 : 1200);
    }
    if (st === null && this.lastStatus.length > 2) {
      st = this.lastStatus;     /* 用上一次成功的状态，别让卡片闪成空 */
      hilog.info(DOMAIN, TAG, 'Q:status failed -> cached');
    }
    if (st !== null) {
      d.statusOk = true;
      this.lastStatus = st;
      d.ver = jsonStr(st, 'ver');
      d.chip = jsonStr(st, 'chip');
      d.heap = jsonStr(st, 'heap');
      d.up = jsonStr(st, 'up');
      d.otaRun = jsonStr(st, 'otaRun');
      d.otaNext = jsonStr(st, 'otaNext');
      // ★ 2026-12-12：Q:status 的 ble.addr 是**设备当前连着的车机地址**，
      //   和 Q:config 的 carMac（配置项）不是一回事，两个都留着给界面区分。
      d.peerAddr = jsonStr(st, 'addr');
      /* ★ 2026-12-13：配对窗口剩余秒数（2.0.1 及以前没有这个键 → 保持 -1，
         界面据此隐藏「配对开关」，不会对老固件显示一个按了没用的按钮）。 */
      const pw: string = jsonStr(st, 'pairWin');
      d.pairWin = pw.length > 0 ? toInt(pw, 0) : -1;
      const le: string = jsonStr(st, 'linkEnc');
      d.linkEnc = le.length === 0 ? true : le === 'true';
      const lt: string = jsonStr(st, 'linkTrust');
      d.linkTrust = lt.length === 0 ? true : lt === 'true';
      d.phoneEncN = toInt(jsonStr(st, 'encN'), 0);
    }
    let cfg: string | null = null;
    /* 未加密恢复链路不允许读 Q:config（固件也不放行，dkey 在配置里）。
       以前这里还会重试 3 次等超时，导致未配对设备点「连接设备」卡很久。 */
    if (d.statusOk && d.linkEnc && d.linkTrust) {
      for (let i = 0; i < 3; i++) {
        cfg = await b.request('Q:config');
        /* Q:config 一定带 "legacy" 字段；没有就是半截响应 */
        if (cfg !== null && cfg.charAt(0) === '{' && jsonStr(cfg, 'legacy').length > 0) {
          break;
        }
        cfg = null;
        await sleep(i === 0 ? 400 : 1200);
      }
    }
    if (cfg === null && this.lastCfg.length > 2) {
      cfg = this.lastCfg;       /* 同上：配置读失败就沿用上一次的 */
      hilog.info(DOMAIN, TAG, 'Q:config failed -> cached');
    }
    if (cfg !== null) {
      d.cfgOk = true;
      this.lastCfg = cfg;
      d.legacy = jsonStr(cfg, 'legacy') === 'true';
      d.legacyCred = jsonStr(cfg, 'legacyCred') === 'true';
      d.legacyTail = jsonStr(cfg, 'legacyPhoneTail');
      d.dkeySet = jsonStr(cfg, 'dkey').length > 0;
      d.unlockEn = jsonStr(cfg, 'unlockEn') === 'true';
      d.lockEn = jsonStr(cfg, 'lockEn') === 'true';
      d.leaveSec = toInt(jsonStr(cfg, 'leaveSec'), 15);
      d.ustab = toInt(jsonStr(cfg, 'ustab'), 2);
      d.txp = toInt(jsonStr(cfg, 'txp'), 7);
      d.lockActs = toInt(jsonStr(cfg, 'lockActs'), 1);
      d.lockOrder = toInt(jsonStr(cfg, 'lockOrder'), 0);
      d.stepGapMs = toInt(jsonStr(cfg, 'stepGapMs'), 2000);
      d.carMac = jsonStr(cfg, 'carMac');
      d.carAddr = jsonStr(cfg, 'carAddr');   // v1.93（旧固件没有这个键 → 空串）
      d.hasCarAddr = cfg.indexOf('"carAddr"') >= 0;
      d.carKeep = jsonStr(cfg, 'carKeep') === 'true';
      d.otaFast = jsonStr(cfg, 'otaFast') === 'true';   // v1.97（旧固件没有 → false）
      /* v1.73：解锁后自动上电（老固件没有这几个键 → 默认关） */
      d.doorPwr = jsonStr(cfg, 'doorPwr') === 'true';
      d.brakePwr = jsonStr(cfg, 'brakePwr') === 'true';
      d.doorPreEn = jsonStr(cfg, 'doorPreEn') === 'true';
      d.doorPreOff = d.doorPreEn && jsonStr(cfg, 'doorPreOff') === 'true';
      d.brakePct = toInt(jsonStr(cfg, 'brakePct'), 8);
      d.pwrCmd = toInt(jsonStr(cfg, 'pwrCmd'), 3);
    }
    return d;
  }

  /** 等链路就绪（首次要扫描，3~8 秒） */
  /**
   * ★ 2026-12-13：清掉 Q:status / Q:config 的缓存。
   * OTA 成功重启后必须读**真实**版本 —— 不清缓存的话，`refresh()` 在设备还没
   * 启动完时读失败就会沿用重启前的状态，界面于是显示成"升级成功但版本还是旧的"
   * （真机 09:59 现场：刷完 1.97，卡片显示 1.95）。
   */
  forgetCache(): void {
    this.lastStatus = '';
    this.lastCfg = '';
  }

  /** 等链路就绪（首次要扫描，3~8 秒） */
  async waitReady(ms: number): Promise<boolean> {
    this.start();
    const deadline: number = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.ble().isReady()) {
        return true;
      }
      await sleep(250);
    }
    return this.ble().isReady();
  }

  /** 强制丢弃半死链路并重新枚举配对/扫描（未配对恢复时用） */
  async reconnectAndWait(ms: number): Promise<boolean> {
    return await this.ble().reconnectAndWait(ms);
  }

  /** 发一条原始命令（Q:xxx / A:unlock / P:k=v…） */
  async cmd(c: string): Promise<string | null> {
    return this.ble().request(c);
  }

  /** 写配置：body 不含前导 "P:" */
  async push(body: string): Promise<string | null> {
    hilog.info(DOMAIN, TAG, 'P: len=%{public}d', body.length);
    return this.ble().request('P:' + body);
  }

  /* ── v1.94：已授权手机名单 ─────────────────────────────────────────
     固件侧命令：W:list / W:name,<mac>,<名字> / W:del,<mac>
     （W: 属于高危命令，只在可信链路上放行；本页的链路本来就是加密的） */

  /** 读名单。设备不认这个命令（固件 < v1.94）时返回 null —— 调用方要区分
      「设备不支持」和「名单是空的」，否则会对着 1.92 显示"名单是空的"。 */
  async clients(): Promise<PhoneClient[] | null> {
    const out: PhoneClient[] = [];
    const t: string | null = await this.ble().request('W:list');
    if (t === null || t.length === 0) {
      return out;
    }
    if (t.indexOf('{') < 0) {
      return null;                     // ERR:cmd / ERR:auth 之类
    }
    const lines: string[] = t.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line: string = lines[i].trim();
      if (line.length < 3 || line.charAt(0) !== '{') {
        continue;
      }
      const mac: string = jsonStr(line, 'mac');
      if (mac.length < 17) {
        continue;                      // {"n":0} 这种没有 mac
      }
      const p: PhoneClient = new PhoneClient();
      p.mac = mac.toUpperCase();
      p.name = jsonStr(line, 'nm');
      p.online = jsonStr(line, 'on') === '1';
      p.trusted = jsonStr(line, 'tr') === '1';
      p.ltk = jsonStr(line, 'ltk') === '1';
      p.mine = jsonStr(line, 'my') === '1';
      p.ageSec = toInt(jsonStr(line, 'age'), 0);
      out.push(p);
    }
    return out;
  }

  /** 改备注（空字符串 = 清掉备注）。名字里的中文按 UTF-8 百分号编码发过去。 */
  async renameClient(mac: string, name: string): Promise<boolean> {
    const r: string | null = await this.ble().request(
      'W:name,' + mac.toUpperCase() + ',' + pctEnc(name));
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /** 单台删除：设备会删绑定 + 断开该链路 + 移出名单（之后必须重新配对） */
  async delClient(mac: string): Promise<boolean> {
    const r: string | null = await this.ble().request('W:del,' + mac.toUpperCase());
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /**
   * ★ 2026-12-14（用户：「清除卡片太繁琐，一个按键 + 二次确认直接清 NVS」）：
   * 恢复出厂 —— 固件 `H:wipe`：清车辆密钥 / 车机地址 / 手机名单 / 信任 / 全部蓝牙配对，
   * 然后设备自己重启（空白设备开机自动开 180 秒配对窗口）。
   * 固件 < 2.0.8 不认这条命令（回 ERR:cmd）→ 返回 false。
   */
  async wipeDevice(): Promise<boolean> {
    const r: string | null = await this.ble().request('H:wipe');
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /**
   * ★ 2026-12-13（真机：「扫码卡片显示 C4:66，账户页当前车机却是 4B:64」）：
   * **只清设备里的车机地址**（carMac + 快速重连缓存 caddr），**钥匙材料全部保留**。
   *
   * 什么时候用：钥匙是好的，但设备连错了车机（例如换车后缓存还指着旧车，
   * 表现为「试解锁 no-rand」）。清完设备会重新扫描、按扫描结果找车机。
   * 注意固件语义：carMac 传空 = 清除（v1.93 起同时作废 caddr 与车机长连接）。
   */
  async clearCarAddr(): Promise<boolean> {
    const r: string | null = await this.ble().request('P:carMac=&caddr=');
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /**
   * ★ 2026-12-13（真机：「4B:64 是 DK 车，C4:66 是老车，可设备配的是 C4:66」）：
   * 把设备认的车机**直接改成指定 MAC**（同时写快速重连缓存 caddr）。
   *
   * 为什么必要：`carMac` 以前只能跟着扫码凭据进来。一旦扫错车（在老车上扫的码），
   * 设备就只认那台老车；连长到目标车机（4B:64）时 `isCarBda()` 返回 false，
   * 那条链路被当成陌生手机 —— 先催 SMP 加密、超时后踢掉，
   * 于是 DK 握手在第 4 个钥匙槽位被打断，日志里就是 `no-rand k3` + `kick unenc`。
   */
  async setCarAddr(mac: string): Promise<boolean> {
    const m: string = DeviceLink.normMac(mac);
    if (m.length < 17) {
      return false;
    }
    const r: string | null = await this.ble().request('P:carMac=' + m + '&caddr=' + m);
    return r !== null && r.indexOf('"ok":true') >= 0;
  }

  /**
   * ★ 2026-12-13（真机：手动输入框里多打了几个字符，设备 carMac 就被写成一串垃圾，
   * 之后"老是去连那个地址"）：统一做 MAC 规范化 + 严格校验。
   * 接受 `AA:BB:CC:DD:EE:FF` / `AA-BB-CC-DD-EE-FF` / `AABBCCDDEEFF`，
   * 去掉空格；返回 '' 表示不合法（调用方必须拒绝，不能"长度够就发"）。
   */
  static normMac(raw: string): string {
    let s: string = (raw === undefined || raw === null) ? '' : raw.trim().toUpperCase();
    s = s.replace(/[\s-]/g, ':').replace(/\./g, ':');
    if (s.indexOf(':') < 0 && s.length === 12) {
      let out: string = '';
      for (let i = 0; i < 12; i += 2) {
        out += (i > 0 ? ':' : '') + s.substring(i, i + 2);
      }
      return out;
    }
    /* 允许连写冒号（"AA::BB"）之类的手误：压成一个 */
    while (s.indexOf('::') >= 0) {
      s = s.replace('::', ':');
    }
    if (s.length !== 17) {
      return '';
    }
    for (let i = 0; i < 17; i++) {
      const c: string = s.charAt(i);
      if (i % 3 === 2) {
        if (c !== ':') {
          return '';
        }
      } else {
        const isHex: boolean = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F');
        if (!isHex) {
          return '';
        }
      }
    }
    return s;
  }

  /**
   * ★ 2026-12-13：打开/关闭「配对窗口」（不用再按设备上的 BOOT）。
   *
   * 固件侧 `H:pair=<秒>`（0 = 关掉，20~180 之间夹紧，默认 120）。
   * 鉴权沿用 H 的统一规则：**可信链路 / 窗口已开 / 空白设备**。
   * 最后一条是关键 —— 全新设备（没绑定任何手机）连上来就能开窗口，
   * 所以第一次配手机也不用按 BOOT；但一台已经绑过手机的设备，
   * 只能由「已授权的那台手机」开窗口（不然任何人都能开，等于没锁）。
   *
   * @returns 实际打开的秒数；-1 = 设备不认这条命令（老固件）/ 失败
   */
  async openPairWindow(secs: number): Promise<number> {
    const r: string | null = await this.pairWindowRaw(secs);
    if (r === null) {
      return -1;
    }
    const ok: string = jsonStr(r, 'ok');
    if (ok !== 'true') {
      return -1;
    }
    return toInt(jsonStr(r, 'sec'), 0);
  }

  /** 原始 H:pair 回包：区分无回应（链路/特征未就绪）与固件拒绝（ERR:busy/ERR:ota）。 */
  async pairWindowRaw(secs: number): Promise<string | null> {
    return this.ble().request('H:pair=' + String(secs));
  }

  /**
   * ★ 2.2.9：手动重启设备（固件 H:reboot）。
   * 未配对/未加密连接也可以发；是否允许由固件按 OTA / 配对窗口 / 控车动作 /
   * 车辆上电状态 / 已授权手机是否在线 / 60 秒限频统一裁决。
   * @returns 设备原始回包（成功 {"ok":true,"reboot":1}，拒绝 ERR:xxx）；null = 无回包
   */
  async rebootDevice(): Promise<string | null> {
    return this.ble().request('H:reboot');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * Provision —— 凭据拼装（纯函数，方便单测/排查）
 * ══════════════════════════════════════════════════════════════════════ */
export class Provision {
  /**
   * 云端下发的 blueToothPassword 可能是 28 hex、也可能是 base64：
   * 统一成 28 位 hex。都不是就按官方兜底 md5(密码)[0:14] 算。
   */
  static async pwd14(raw: string): Promise<string> {
    const t: string = raw.trim();
    if (t.length >= 28) {
      let hexOk: boolean = true;
      for (let i = 0; i < 28; i++) {
        const c: string = t.charAt(i);
        const isHex: boolean = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        if (!isHex) {
          hexOk = false;
          break;
        }
      }
      if (hexOk) {
        return t.substring(0, 28).toLowerCase();
      }
    }
    try {
      const b64: util.Base64Helper = new util.Base64Helper();
      const b: Uint8Array = b64.decodeSync(t);
      if (b.length >= 14) {
        return Provision.hex(b, 14);
      }
    } catch (e) {
      // 不是 base64，走 md5 兜底
    }
    return Provision.pwd14FromPassword(t);
  }

  /** 官方兜底：md5(账号密码) 取前 14 字节 → 28 hex */
  static async pwd14FromPassword(pwd: string): Promise<string> {
    const enc: util.TextEncoder = new util.TextEncoder();
    const md: cryptoFramework.Md = cryptoFramework.createMd('MD5');
    const inBlob: cryptoFramework.DataBlob = { data: enc.encodeInto(pwd) };
    await md.update(inBlob);
    const out: cryptoFramework.DataBlob = await md.digest();
    return Provision.hex(out.data, 14);
  }

  static hex(b: Uint8Array, n: number): string {
    const CH: string = '0123456789abcdef';
    let s: string = '';
    const lim: number = n < b.length ? n : b.length;
    for (let i = 0; i < lim; i++) {
      const v: number = b[i] & 0xFF;
      s += CH.charAt(v >> 4) + CH.charAt(v & 0x0F);
    }
    return s;
  }

  /**
   * 老钥匙：legacyPwd 28hex + legacyPhone 11 位（+ carMac）
   *
   * ★ 2026-12-13：`carMac` 改成**永远带**，扫不到就发空值（固件把空值当"清空"）。
   *   以前是「有才带」，于是换车时云端不给 MAC 就一直是上一辆车的地址 ——
   *   设备只认旧车 MAC、或者拿缓存地址直连旧车，表象是"写完解不开"。
   *   宁可让固件自己去扫车机（设备就装在车里，扫到的一定是这台），
   *   也不要把上一辆车的地址留在设备里。
   */
  static legacyBody(phone: string, pwdHex: string, mac: string): string {
    let b: string = 'legacy=1';
    b += '&legacyPwd=' + pwdHex;
    b += '&legacyPhone=' + phone;
    /* ★ 2026-12-13（用户：「点写入设备就按写入的地址连」）：
       写入前先规范化 + 校验 —— 合法地址原样带过去（大写、标准格式），
       非法地址按**空值**处理（= 让固件自己扫车机），绝不能把一个打错的 MAC 写进设备。 */
    /* ★ 2026-12-17：一次写入完整 —— carMac 同时写入快速重连缓存 caddr，
       设备拿到就能按该地址直连，不用再手动填写/等扫描学一遍。 */
    const cm: string = DeviceLink.normMac(mac);
    b += '&carMac=' + cm;
    b += '&caddr=' + cm;
    return b;
  }

  /** DK 新钥匙：dkey 32hex + keyNumber（+ carMac/caddr，规则同上） */
  static dkBody(dk: string, keyNo: string, mac: string): string {
    let b: string = 'legacy=0';
    b += '&dkey=' + dk.trim().toLowerCase();
    const n: number = toInt(keyNo, -1);
    if (n >= 0) {
      b += '&keyNumber=' + n.toString();
    }
    const cm: string = DeviceLink.normMac(mac);
    b += '&carMac=' + cm;
    b += '&caddr=' + cm;
    return b;
  }

  /**
   * ★ 2026-12-13（「清除车辆信息」）：把设备里**跟这辆车相关的东西全清掉**，
   * 但保留手机绑定/信任与行为参数。
   *
   * 逐项为什么这么发：
   *   dkey=            空 = 清 DK 钥匙（固件只认 '' 或 32hex，空就 copyStr 成空）
   *   legacyPwd=       空 = 清老钥匙蓝牙密码
   *   legacyPhone=     空 = 清授权手机号（uid11）
   *   carMac=          空 = 清"指定的车机 MAC"→ 固件改成自己扫车机
   *   caddr=           空 = 清"缓存的车机地址"（固件 ≥ v1.93 才有这个键；
   *                         旧固件会当未知键忽略，不报错）
   *   keyNumber=0      DK 钥匙序号回默认位（配合 dkey 清空）
   *   legacy=1         协议族回默认（老钥匙）。清完之后两种车都能重新写入，
   *                    App 侧写入时会按协议族再写一次，不依赖这里的值。
   *
   * 不清的东西（故意的）：
   *   · 手机绑定 / 「我的手机」信任地址 —— 清了就得按 BOOT 重新配对；
   *   · 锁车链 / 走近离开 / 发射功率等行为参数 —— 那是"这台车怎么用"，不是钥匙；
   *   · 固件与分区表 —— 那是另一件事（OTA / 刷机），不该混在一个按钮里。
   */
  static clearCarBody(): string {
    return 'legacy=1&dkey=&legacyPwd=&legacyPhone=&carMac=&caddr=&keyNumber=0';
  }

  /** 设备行为参数（页面上的滑块/开关拼成一条 P:） */
  static paramsBody(leaveSec: number, ustab: number, txp: number,
                    lockActs: number, lockOrder: number, stepGapMs: number,
                    unlockEn: boolean, lockEn: boolean,
                    doorPwr: boolean, brakePwr: boolean,
                    doorPreEn: boolean = false, doorPreOff: boolean = false): string {
    let b: string = '';
    b += 'leaveSec=' + leaveSec.toString();
    b += '&ustab=' + ustab.toString();
    b += '&txp=' + txp.toString();
    b += '&lockActs=' + lockActs.toString();
    b += '&lockOrder=' + lockOrder.toString();
    b += '&stepGapMs=' + stepGapMs.toString();
    b += '&unlockEn=' + (unlockEn ? '1' : '0');
    b += '&lockEn=' + (lockEn ? '1' : '0');
    /* v1.73：解锁后自动上电（两路触发） */
    b += '&doorPwr=' + (doorPwr ? '1' : '0');
    b += '&brakePwr=' + (brakePwr ? '1' : '0');
    /* ★ 1.3.9：微动锁车下电总开关必须先开，子开关才允许生效 */
    b += '&doorPreEn=' + (doorPreEn ? '1' : '0');
    b += '&doorPreOff=' + (doorPreEn && doorPreOff ? '1' : '0');
    /* 锁车后下电这个开关已从界面移除（改用「锁车时熄火」+「先下电再锁车」）。
       这里固定写 0，把设备里可能残留的旧值清掉。 */
    b += '&lockOff=0';
    /* ★ 2026-12-13：「OTA 提速」不再是开关 —— 固件在 OTA 开头无条件请求快参数，
       App 侧自动选择无响应写/带响应写。这里不再写 otafast。 */
    return b;
  }
}
