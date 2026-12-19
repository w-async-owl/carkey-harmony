import http from '@ohos.net.http';
import { WatchPy, PyMap } from './WatchPy';
import { WatchCipher } from './WatchCipher';
import { Wbsk } from './Wbsk';
import { Preferences } from './Preferences';
import { Logger } from './Logger';
import { AppState } from './AppState';
import { MqttLink } from '../cloud/MqttLink';

/**
 * 比亚迪中国区 Dilink 云 —— **账号密码登录 + 车况查询**链路。
 * 移植自安卓 `byd/{BydConfig,BydCrypto,BydJson,BydCloud,BydCar}.kt`。
 *
 * ★ 与 WatchApiClient 的区别（两条链路完全不同，别混）：
 *   - WatchApiClient：手表域名 dilinkwatchapp-cn.byd.auto，扫码授权拿车钥匙；
 *   - 本文件：主域名 dilinksuperappserver-cn.byd.auto，账号密码登录拿车况/控车。
 * 本文件的信封是**纯查表白盒**（Wbsk，wbsk_tables.json），**不依赖 .so**。
 *
 * ★ 为什么不能只用手写 WatchCipher：
 *   外层信封（`{"request":"<b64>"}`）走 WBSK 白盒，只有 Wbsk.ts 能出。
 *   内层业务体（encryData / respondData）才走标准 AES-128-CBC。
 */

/** 云端业务错误（带 code，便于 UI 区分鉴权失败 / 网络失败）。 */
export class BydError extends Error {
  code: string = '';
  endpoint: string = '';

  constructor(code: string, endpoint: string, message: string) {
    super(message);
    this.code = code;
    this.endpoint = endpoint;
  }
}

// ── 端点与常量（照 BydCloud.kt）─────────────────────────────────────────
const BASE_URL = 'https://dilinksuperappserver-cn.byd.auto';
const USER_AGENT = 'okhttp/4.12.0';
const EP_LOGIN = '/app/auth/login';
const EP_REALTIME_REQUEST = '/vehicleInfo/vehicle/vehicleRealTimeRequest';
const EP_REALTIME_RESULT = '/vehicleInfo/vehicle/vehicleRealTimeResult';
/** ★ 空调/座舱实时状态 —— realtime 接口**根本不推**空调字段，必须单独查（照安卓 BydCar.fetchHvac）。 */
const EP_STATUS_NOW = '/control/rc/getStatusNow';
/** ★ 唤醒车机：休眠车不唤醒就一直回空壳（照安卓 BydCar.awake / BydLocal 的 5 分钟节流）。 */
const EP_AWAKE = '/control/rc/remoteAwakeRequest';
const EP_VEHICLE_LIST = '/app/auth/getAllListByUserId';
/** ★ v41 探针：官方 MQTT broker 下发接口（海外 pyBYD 同路径，国内待验证）。 */
const EP_EMQ_BROKER = '/app/emqAuth/getEmqBrokerIp';
const EP_REMOTE_CONTROL = '/control/rc/remoteControl';
const EP_REMOTE_RESULT = '/control/remoteControlResult';
const EP_VERIFY_PIN = '/vehicle/vehicleswitch/verifyControlPassword';

/** 「带载荷也当成功」的安全提醒码（照 SECURITY_NOTIFY_CODES）。 */
const SECURITY_NOTIFY_CODES: string[] = ['22'];
/**
 * 会话过期码。
 * ★ 补`20`：云端「登录失效，请重新登录」。它与 1002/1005/1010 同义，
 *   区别只是云端换了个码位——必须在登录后请求里一并识别，
 *   否则调用方无法区分"要重新登录"与"车机离线"。
 */
const SESSION_EXPIRED_CODES: string[] = ['1002', '1005', '1010', '22', '20'];

/**
 * 设备身份。
 * ⚠ 机型/系统这些是安卓侧的**模拟值**（BydConfig 默认值），云端不做机型强校验；
 *   换成真机型号反而可能触发风控，所以保持与安卓一致最稳。
 * ★ `imeiMd5` **不能留全 0** —— 云端会判「异常设备」，登录必回 code=2「网络繁忙」。
 *   唯一参与身份判定的就是这个字段（官方 imei/mac 都是自己写死的假值），
 *   登录时按官方规则覆盖成md5Hex(账号)，见 [BydAccount.login]。
 */
class DeviceProfile {
  ostype = 'and';
  imei = 'BANGCLE01234';
  mac = '00:00:00:00:00:00';
  model = 'POCO F1';
  sdk = '35';
  mod = 'Xiaomi';
  /** 仅作为「未登录态」的占位；实际登录会被覆盖成 md5Hex(账号)。 */
  imeiMd5 = '00000000000000000000000000000000';
  mobileBrand = 'XIAOMI';
  mobileModel = 'POCO F1';
  deviceType = '0';
  networkType = 'wifi';
  osType = '15';
  osVersion = '35';
}

/** 云端配置（照 BydConfig.kt 的默认值）。 */
export class BydConfig {
  username: string = '';
  password: string = '';
  baseUrl: string = BASE_URL;
  appChannel: string = '99';
  cnAppVersion: string = '9.10.2';
  cnAppInnerVersion: string = '502';
  targetBrand: string = '1';
  vehicleBrand: string = '1';
  networkOperator: string = '无';
  brandFlag: string = 'dynasty';
  softType: string = '0';
  tboxVersion: string = '3';
  isAuto: string = '1';
  device: DeviceProfile = new DeviceProfile();
}

/** 登录会话。 */
export class BydSession {
  userId: string = '';
  signToken: string = '';
  encryToken: string = '';
  superId: string = '';
  createdAtMs: number = 0;
  ttlSeconds: number = 3600;
  /** ★ v42：登录响应下发的设备指纹 MD5（token.imeiMd5）—— 注意：MQTT clientId 要用的
   *  是**登录时上报的** imeiMd5 = md5Hex(账号)（见 login:527），不是响应回显值。 */
  imeiMd5: string = '';

  /** contentKey = md5(encryToken)，用作业务体 AES 密钥。 */
  contentKey(): string {
    return WatchCipher.md5Hex(this.encryToken);
  }

  /**
   * ★ 外层报文 identifier / MQTT 用户名：**优先 superId**，为空才退回 userId。
   *
   * ⚠⚠ 这就是「登录成功但后续全部 code=20 登录失效」的根因（对齐安卓
   *   `BydSession.effectiveApiIdentifier`）：登录响应的 token 里同时有
   *   `superId` 与 `superBindRelationDtoMap[targetBrand].userId`（品牌档userId），
   *   两者**不是同一个值**。云端校验会话时认的是 **superId**，
   *   拿品牌 userId 去打业务接口 → 云端查不到该会话 → code=20。
   *   登录本身不用identifier 之外的 token，所以登录能过，一到车况就挂。
   */
  effectiveApiIdentifier(): string {
    return this.superId.length > 0 ? this.superId : this.userId;
  }

  /** signKey = md5(signToken)，用于签名串末尾的 password= 段。 */
  signKey(): string {
    return WatchCipher.md5Hex(this.signToken);
  }

  isExpired(): boolean {
    return (Date.now() - this.createdAtMs) >= this.ttlSeconds * 1000;
  }
}

// ── 加密/签名原语（照 BydCrypto.kt）─────────────────────────────────────

/**
 * 登录密钥 = `md5(md5(password))`。
 *
 * ⚠⚠ 大小写陷阱（踩过）：`md5Hex` 返回**大写**，所以第二次 md5 的输入是
 *   **大写串**。写成 `md5Hex(md5Hex(p).toLowerCase())`（或让 md5Hex 返回小写）
 *   会得到完全不同的密钥 ⇒ encryData 是能自洽解开的乱码，
 *   云端只回笼统的 `code=2 网络繁忙`，极难定位。
 *   基准：pwdLoginKey("TestPwd123") = 07B34DFAE05919776EE934DA00BC3865
 */
function pwdLoginKey(password: string): string {
  return WatchCipher.md5Hex(WatchCipher.md5Hex(password));
}

/**
 * `sha1_mixed`（hashing.py:20）—— 登录签名的核心。
 * 实现放在 WatchCipher.sha1Mixed（与安卓 BydCrypto.sha1Mixed 同源），这里直接转调，
 * 避免两处实现漂移。官方基准：sha1Mixed("qinl-sign-string-test")
 *   = FF3cF68a9735825E553EA3c489e7F9bD2821Bc9
 */
function sha1Mixed(value: string): string {
  return WatchCipher.sha1Mixed(value);
}

/**
 * `build_cn_sign_string`（signing.py:22）：
 * 按 key **字典序**排序，`k=v` 用 `&` 连接，末尾追加 `&password=<signKey>`。
 */
function buildCnSignString(fields: Map<string, string>, password: string): string {
  const keys: string[] = [];
  fields.forEach((_v: string, k: string) => keys.push(k));
  keys.sort();
  let sb = '';
  for (const k of keys) {
    sb += k + '=' + (fields.get(k) === undefined ? 'null' : fields.get(k)) + '&';
  }
  sb += 'password=' + password;
  return sb;
}

/** 外层 checkcode = SHA256(紧凑 JSON)，返回**小写** hex（照 cnCheckcode/sha256Hex）。 */
function cnCheckcode(compactJson: string): string {
  return WatchCipher.sha256Hex(compactJson);
}

// ── 云端客户端 ─────────────────────────────────────────────────────────

/** 响应信封（外层解 WBSK 之后）。 */
class Resp {
  private map: Map<string, string> = new Map<string, string>();

  set(k: string, v: string): void {
    this.map.set(k, v);
  }
  str(k: string, def: string = ''): string {
    const v: string | undefined = this.map.get(k);
    return v === undefined ? def : v;
  }
  /** 失败诊断：云端回包除 respondData 外的全部键值（截断防刷屏）。 */
  diag(): string {
    const parts: string[] = [];
    this.map.forEach((v: string, k: string) => {
      if (k === 'respondData') return;
      parts.push(k + '=' + (v.length > 80 ? v.substring(0, 80) + '…' : v));
    });
    return parts.join(' ');
  }
}

export class BydAccount {
  private config: BydConfig = new BydConfig();
  private session: BydSession | null = null;

  /** 本账号是否必须用 identifierType=2（非车主档）—— 落盘记忆，避免每次重登。 */
  private preferIdt2: boolean = false;

  /**
   * ★ v37：`/control/remoteControlResult` 本轮会话内是否已确认不可用（返 404）。
   *
   * 实测（2026-10-09 21:19/ 21:20 两次云端解锁）：该端点 4 轮全 404，
   * 等于「云端控车执行回执」这条最权威的确认通道在本车上是**死的**。
   * 一旦确认 404，后续控车**直接跳过轮询**（省每次约 5.5s 白等）。
   * 只在内存里记（不落盘）：云端版本升级后端点可能恢复，下次会话重新试即可。
   */
  private remoteResultUnavailable: boolean = false;

  /**
   * ★ v47 空调参数的一次性传递通道（OPENAIR / BOOKINGAIR 用）。
   * 值 = 紧凑 JSON **字符串**（键字母序），由 buildAcParamsJson 生成。
   *
   * ⚠ 必须是 **类级静态**：BydAccount 有多个实例（BleDaemon / ControlChannel /
   *   页面各自 new），而空调控制走 manualControl → ControlChannel → 其内部单例，
   *   参数在哪个实例设置、哪个实例消费不确定 —— 静态保证任一实例发请求都取得到。
   *   空调场景不会并发两条指令，静态无竞争。用后即清。
   */
  private static pendingControlParams: string = '';

  /** 设置下一次控车要携带的 controlParamsMap（JSON 字符串；空串 = 清除）。 */
  static setPendingControlParams(json: string): void {
    BydAccount.pendingControlParams = json;
  }

  /** 待发参数是否为空（executeOnce 据此给空调补默认参数，避免报文非法）。 */
  static pendingControlLen(): number {
    return BydAccount.pendingControlParams.length;
  }

  /** 待发控车参数原文（watch 通道开空调时取温度用，2026-10-17）。 */
  static pendingControlParamsJson(): string {
    return BydAccount.pendingControlParams;
  }

  /**
   * ★ 2026-10-17 限流打点：最近一次云端回 code=224 的时刻（静态，多实例共享）。
   * CloudController 在车况查询/控车结束时检查它 —— 15 秒内命中过就进冷却，
   * 不再继续打请求把风控窗口越撞越长。
   */
  static lastRateLimitAt: number = 0;

  static markRateLimited(): void {
    BydAccount.lastRateLimitAt = Date.now();
  }

  /** 距最近一次 224 的毫秒数（从未命中过返回极大值）。 */
  static sinceRateLimitedMs(): number {
    return BydAccount.lastRateLimitAt === 0
      ? Number.MAX_VALUE : Date.now() - BydAccount.lastRateLimitAt;
  }

  /** ★ v42：MQTT 验证连接（单例）。 */
  private mqttLink: MqttLink = new MqttLink();

  /**
   * 会话被云端作废时的自动重登回调（由 CloudController 注入：读设置页密码重登）。
   * 为 null 时不做自动重登，直接抛错让用户手动登录。
   */
  private reloginFn: (() => Promise<void>) | null = null;

  /**
   * ★ v39自动重登的**冷却时间戳**（上次重登完成的时刻，0 = 从未重登过）。
   *
   * 为什么要去抖（21:37 实测打出来的病根）：
   *   当天「会话失效→自动重登成功」高达 **62 次**，且触发点密集落在**每次控车/车况刷新**上
   *   （20:35、21:19、21:31、21:35…），不是随机网络抖动。
   *   而车况接口在控车之外一直可用（161 次成功解析），偏偏**控车后立刻被打 224**
   *   ⇒ 假设：重登过于频繁本身在触发云端风控窗口，反而加剧了限流。
   *
   * 去抖口径：**距上次重登不足 60s 就直接抛错，不再重登**。
   * 理由：会话刚被重登过还立刻失效，本就不是"会话过期"，
   * 再登一次大概率还是被拒，纯属浪费请求并加深限流。
   *
   * ⚠ 只做去抖、**不改SESSION_EXPIRED_CODES 的语义**（code=22 带不带
   *   respondData 是两种相反语义，安卓有明确记录），那个要先取证再动。
   */
  private lastReloginAt: number = 0;

  /**
   * 距上次自动重登是否还在冷却期内。
   * @param cooldownMs 冷却窗口，默认 60s
   */
  inReloginCooldown(cooldownMs: number = 60000): boolean {
    return this.lastReloginAt > 0 && (Date.now() - this.lastReloginAt) < cooldownMs;
  }

  setReloginFn(fn: (() => Promise<void>) | null): void {
    this.reloginFn = fn;
  }

  /** 退出登录（清会话）。 */
  logout(): void {
    this.session = null;
    this.preferIdt2 = false;
    Preferences.clearSession();
  }

  /**
   * 从落盘恢复会话（对齐安卓 BydSessionStore.load）。
   *
   * ★★ 这是「首页点刷新车况没反应」的根因修复：
   *   之前会话只在内存里，**App 一重启就丢** → [isLoggedIn] 恒false →
   *   CloudController.status() 直接跳过官方通道静默返回 null →
   *   用户看到的就是「按钮点了什么都不发生，也不报错」。
   *   安卓侧有 `BydSessionStore` 落盘，我们漏了。
   *
   * @return true = 恢复了可用会话；false = 无落盘会话或已过期
   */
  restoreSession(): boolean {
    if (this.session !== null) return true;      // 已在内存中，不必读盘
    if (!Preferences.hasSession()) return false;
    const s: BydSession = new BydSession();
    s.userId = Preferences.sessionUserId();
    s.signToken = Preferences.sessionSignToken();
    s.encryToken = Preferences.sessionEncryToken();
    s.superId = Preferences.sessionSuperId();
    s.createdAtMs = Preferences.sessionCreatedAt();
    if (s.userId.length === 0 || s.signToken.length === 0 || s.encryToken.length === 0) {
      return false;
    }
    if (s.createdAtMs <= 0) s.createdAtMs = Date.now();
    this.preferIdt2 = Preferences.sessionIdt2();
    this.session = s;
    Logger.add('[云] 已恢复落盘会话 userId=' + s.userId.substring(0, 6) + '…' +
      ' superId=' + s.superId.substring(0, 6) + '…' +
      (s.isExpired() ? '（本地已过期，将自动重登）' : '（仍有效）'));
    return true;
  }

  isLoggedIn(): boolean {
    // 每次都先尝试恢复 —— status() 的第一道门就是它，不能只在登录时才知道
    this.restoreSession();
    return this.session !== null && !this.session.isExpired();
  }

  getSession(): BydSession | null {
    return this.session;
  }

  setPreferIdt2(v: boolean): void {
    this.preferIdt2 = v;
  }

  hasPreferIdt2(): boolean {
    return this.preferIdt2;
  }

  /**
   * 当前上报给云端的 imeiMd5 前6 位（仅诊断用）。
   * ★ 云端拿这个字段判定设备身份，全 0 会被判「异常设备」→ 登录回 code=2。
   *   登录后应为 md5Hex(账号) 的前 6 位；若还是 000000 说明对齐逻辑没走到。
   */
  deviceImeiMd5Prefix(): string {
    const v: string = this.config.device.imeiMd5;
    return v.length >= 6 ? v.substring(0, 6) : v;
  }

  /**
   * 按账号算出应上报的 imeiMd5 前 6 位（诊断用，可在登录前调用）。
   * 登录时 [BydAccount.login] 会把 config.device.imeiMd5 覆盖成同一个值。
   */
  imeiMd5Of(username: string): string {
    const v: string = WatchCipher.md5Hex(username);
    return v.length >= 6 ? v.substring(0, 6) : v;
  }

  /**
   * 诊断用：从一段 JSON 文本里取指定字段的字符串值。
   * 让自检代码能在真机上直接读出响应的 code/message，不必把长信封打进日志。
   */
  debugExtractField(jsonText: string, key: string): string {
    try {
      return BydAccount.jsonStr(JSON.parse(jsonText) as Object, key);
    } catch (e) {
      return '(解析失败:' + (e as Error).message + ')';
    }
  }

  /**
   * Wbsk 白盒信封自检指纹（诊断用）。
   *
   * ★ 为什么必须单独验：`Wbsk.ts` 是纯 ArkTS 查表实现，与扫码链路用的原生 `.so`
   *   是**两套完全不同的加密**。原来启动自检只覆盖 `.so`（`WbskSelfTest`），
   *   `Wbsk.ts` 从来没在真机上被验证过 —— 一旦它在ArkTS 上的数值/字符处理
   *   与 Node 有偏差，报文会被云端判为非法（code=2），而日志里看不出任何异常。
   *
   * 做法：对一个固定明文做 encode，与 Node 权威基准 `REF_ENC` 比对。
   * 相同返回 `✓ len=76`；不同返回 `✗ got=... want=...`，一眼定位。
   */
  wbskFingerprint(): string {
    const REF_PLAIN: string = '{"a":"1","b":"中文"}';
    const REF_ENC: string =
      '3JTZKgOwY5Xqe4TV7aLW3Vr1ZHVwngrR/rWYBbS0NmJDBwb+jTQ97cfxbcmmKTxocuZPGV1qJWKNab3y4ByyIw==';
    try {
      const got: string = Wbsk.encode(REF_PLAIN);
      if (got === REF_ENC) {
        return '✓ len=' + got.length;
      }
      return '✗ 真机与基准不一致 got(' + got.length + ')=' + got + ' want(' + REF_ENC.length + ')=' + REF_ENC;
    } catch (e) {
      return '✗ Wbsk.encode 抛异常：' + (e as Error).message;
    }
  }

  /** 32 位大写 hex 随机数（照 BydCloud.randomHex）。 */
  private randomHex(): string {
    let s = '';
    for (let i = 0; i < 16; i++) {
      s += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
    }
    return s.toUpperCase();
  }

  // ── 传输（照 postSecure）────────────────────────────────────────────

  /**
   * 外层报文 WBSK 加密 → POST → 解信封。
   *   1. compact(outer)（保序、中文不转义）
   *   2. Wbsk.encode
   *   3. body = {"request":"<b64>"}
   *   4. 响应 {"response":"<b64>"} → Wbsk.decode → 若以 F{/F[ 开头去掉 F
   */
  private async postSecure(endpoint: string, outer: PyMap, extraHeaders: Map<string, string>): Promise<Resp> {
    const encoded: string = Wbsk.encode(WatchPy.mapToJsonCompact(outer));
    const body: string = WatchPy.mapToJsonCompact(WatchPy.one('request', encoded));

    const d: DeviceProfile = this.config.device;
    const headers: Map<string, string> = WatchPy.map();
    headers.set('accept-encoding', 'identity');
    headers.set('content-type', 'application/json; charset=UTF-8');
    headers.set('user-agent', USER_AGENT);
    headers.set('version', this.config.cnAppInnerVersion);
    headers.set('platform', 'ANDROID');
    headers.set('BrandFlag', this.config.brandFlag);
    extraHeaders.forEach((v: string, k: string) => headers.set(k, v));

    const text: string = await BydAccount.doHttp(this.config.baseUrl + endpoint, body, headers);
    return BydAccount.unwrapResp(text, endpoint);
  }

  /** 解外层信封。 */
  private static unwrapResp(text: string, endpoint: string): Resp {
    const obj: Object = JSON.parse(text);
    const response: string = BydAccount.jsonStr(obj, 'response');
    if (response.length === 0) {
      throw new BydError('no_response', endpoint, '响应缺少 response 字段：' + text.substring(0, 120));
    }
    let decoded: string;
    try {
      decoded = Wbsk.decode(response).trim();
    } catch (e) {
      // Wbsk.decode 失败 = 白盒查表在真机上有偏差（或服务端返回的不是标准信封）。
      // 这里必须带上原始 response 前缀，否则无从判断是哪一种。
      throw new BydError('wbsk_decode_fail', endpoint,
        '白盒解码失败：' + (e as Error).message + '｜原始 response(前 80)= ' + response.substring(0, 80));
    }
    if (decoded.startsWith('F{') || decoded.startsWith('F[')) {
      decoded = decoded.substring(1);
    }
    const inner: Object = JSON.parse(decoded);
    const r: Resp = new Resp();
    const m: Map<string, string> = BydAccount.flatten(inner);
    m.forEach((v: string, k: string) => r.set(k, v));
    return r;
  }

  // ── 登录（照 buildCnLoginRequest / parseCnLoginResponse）──────────────

  /**
   * 构造登录外层报文（**在加 checkcode 之前的全部字段**）。
   * ⚠ inner 走 ensure_ascii=True（中文转 \uXXXX），outer 的 checkcode 走
   *   ensure_ascii=False（中文原样）——原版就是这样混着用的，**不可互换**。
   */
  private buildCnLoginRequest(nowMs: number, randomHex: string): PyMap {
    const d: DeviceProfile = this.config.device;
    const reqTimestamp: string = '' + nowMs;

    const inner: PyMap = WatchPy.map();
    inner.set('appInnerVersion', this.config.cnAppInnerVersion);
    inner.set('appVersion', this.config.cnAppVersion);
    inner.set('bluetoothMac', '');
    inner.set('city', '');
    inner.set('configVersion', '10000');
    inner.set('deviceType', d.deviceType);
    inner.set('devicename', d.mobileBrand + d.mobileModel);
    inner.set('imeiMD5', d.imeiMd5);
    inner.set('isAuto', '0');
    inner.set('latitude', '');
    inner.set('longitude', '');
    inner.set('mobileBrand', d.mobileBrand);
    inner.set('mobileModel', d.mobileModel);
    inner.set('networkOperator', this.config.networkOperator);
    inner.set('networkType', d.networkType);
    inner.set('osType', 'Android');
    // ★ 登录用的是 device.osType（不是 os_version）—— 别"改正"
    inner.set('osVersion', d.osType);
    inner.set('random', randomHex);
    inner.set('softType', this.config.softType);
    inner.set('timeStamp', reqTimestamp);

    // inner 走 ensure_ascii=True（★ 紧凑 + ASCII 转义）
    const encryData: string = WatchCipher.aesEncryptHexUpper(
      WatchPy.mapToJsonCompactAscii(inner), pwdLoginKey(this.config.password)
    );

    // 登录签名字段 = inner 的全部字段 + 5 个附加字段（照安卓 LinkedHashMap(inner) 再 put）
    const sf: Map<string, string> = new Map<string, string>();
    inner.forEach((v: string, k: string) => sf.set(k, v));
    sf.set('appChannel', this.config.appChannel);
    sf.set('identifier', this.config.username);
    // ⚠ 签名串用 toString()，Int 0 与 "0" 输出**相同**，故这里用普通字符串即可
    sf.set('loginType', '0');
    sf.set('reqTimestamp', reqTimestamp);
    sf.set('targetBrand', this.config.targetBrand);
    const sign: string = sha1Mixed(
      buildCnSignString(sf, WatchCipher.md5Hex(this.config.password))
    );

    const outer: PyMap = WatchPy.map();
    outer.set('appChannel', this.config.appChannel);
    outer.set('encryData', encryData);
    outer.set('identifier', this.config.username);
    outer.set('imeiMD5', d.imeiMd5);
    outer.set('isAuto', '0');
    // ★ loginType 必须是**数字字面量 0**（安卓是 Int 0）→ 用 NUMV 哨兵去掉引号。
    //   写成 "0" 会让 checkcode 与密文全错，云端只回 code=2「网络繁忙」。
    outer.set('loginType', WatchPy.NUMV + '0');
    outer.set('reqTimestamp', reqTimestamp);
    outer.set('sign', sign);
    outer.set('targetBrand', this.config.targetBrand);
    outer.set('ostype', d.ostype);
    outer.set('imei', d.imei);
    outer.set('mac', d.mac);
    outer.set('model', d.model);
    outer.set('sdk', d.sdk);
    outer.set('mod', d.mod);
    outer.set('serviceTime', '' + nowMs);
    outer.set('checkcode', cnCheckcode(WatchPy.mapToJsonCompact(outer)));
    return outer;
  }

  /**
   * 登录。返回会话；失败抛 BydError。
   * ⚠ code=22「该账号在其他设备登录」——带载荷时按成功处理（会话可能已断，
   *   但要给上层一次重试机会），这是安卓的行为。
   */
  async login(username: string, password: string): Promise<BydSession> {
    this.config.username = username;
    this.config.password = password;
    // ★★照安卓 BydLocal.config()（3.14.85 根因修复）：imeiMd5 必须对齐官方 = md5Hex(账号)。
    //   官方 BydConfig.java:462 就是 imeiMd5 = md5Hex(username)，username 是账号手机号。
    //   官方自己把 imei/mac 写死成假值（BANGCLE01234 / 全 0），说明这俩不参与身份判定，
    //   真正参与的就是 imeiMd5 —— 所以只对齐它。
    //   ⚠ 留全 0 会让云端判「异常设备」→ 登录直接回 code=2「网络繁忙」，
    //     且换账号也没用（安卓项目笔记里踩过两次这个坑）。
    this.config.device.imeiMd5 = WatchCipher.md5Hex(username);
    const nowMs: number = Date.now();
    const outer: PyMap = this.buildCnLoginRequest(nowMs, this.randomHex());
    const resp: Resp = await this.postSecure(EP_LOGIN, outer, WatchPy.map());

    const code: string = resp.str('code');
    const respondData: string = resp.str('respondData');
    if (code !== '0' && SECURITY_NOTIFY_CODES.indexOf(code) < 0) {
      throw new BydError(code, EP_LOGIN,
        '登录失败：code=' + code + ' message=' + resp.str('message', '(云端未给 message)'));
    }
    if (respondData.length === 0) {
      // code=22 且无载荷 = 会话已被新登录顶掉，不能当成功
      if (code === '22') {
        throw new BydError(code, EP_LOGIN, '账号已在其它设备登录，会话被顶掉，请重新登录');
      }
      throw new BydError('no_data', EP_LOGIN, '登录响应缺少 respondData');
    }

    const plaintext: string = WatchCipher.aesDecryptUtf8(respondData, pwdLoginKey(password));
    const innerObj: Object = JSON.parse(plaintext);
    // ★ v42 取证：登录响应的顶层字段名与 token 字段名全量 dump（MQTT 凭证可能随登录下发）
    try {
      const topMap: Map<string, Object> | null = BydAccount.jsonGetCached(innerObj);
      if (topMap !== null) {
        const topKeys: string[] = [];
        topMap.forEach((_v: Object, k: string) => topKeys.push(k));
        Logger.add('[云][v42取证] 登录响应顶层字段: ' + topKeys.join(','));
      }
    } catch (e) {
      // 取证失败不影响登录
    }
    const tokenObj: Object = BydAccount.jsonObj(innerObj, 'token');
    if (tokenObj === null) {
      throw new BydError('no_token', EP_LOGIN, '登录响应缺少 token');
    }
    try {
      const tkMap: Map<string, Object> | null = BydAccount.jsonGetCached(tokenObj);
      if (tkMap !== null) {
        const tkKeys: string[] = [];
        tkMap.forEach((_v: Object, k: string) => tkKeys.push(k));
        Logger.add('[云][v42取证] token 字段: ' + tkKeys.join(','));
      }
    } catch (e) {
      // 取证失败不影响登录
    }
    const signToken: string = BydAccount.jsonStr(tokenObj, 'signToken');
    let encryToken: string = BydAccount.jsonStr(tokenObj, 'encryToken');
    if (encryToken.length === 0) {
      encryToken = BydAccount.jsonStr(tokenObj, 'encryptToken');
    }
    const superId: string = BydAccount.jsonStr(tokenObj, 'superId');
    // ★ v42：设备指纹 MD5（MQTT clientId 原料，pyBYD 公式 client_id = 前缀+imei_md5）
    const imeiMd5: string = BydAccount.jsonStr(tokenObj, 'imeiMd5');
    Preferences.setImeiMd5(imeiMd5);

    // 从 superBindRelationDtoMap[targetBrand].userId 取品牌 userId，缺则用 superId
    let brandUserId: string = '';
    const rel: Object = BydAccount.jsonObj(tokenObj, 'superBindRelationDtoMap');
    if (rel !== null) {
      const entry: Object = BydAccount.jsonObj(rel, this.config.targetBrand);
      if (entry !== null) {
        brandUserId = BydAccount.jsonStr(entry, 'userId');
      }
    }
    const userId: string = brandUserId.length > 0 ? brandUserId : superId;
    if (userId.length === 0 || signToken.length === 0 || encryToken.length === 0) {
      throw new BydError('no_token_fields', EP_LOGIN, '登录响应 token 字段不全');
    }

    const s: BydSession = new BydSession();
    s.userId = userId;
    s.signToken = signToken;
    s.encryToken = encryToken;
    s.superId = superId;
    s.createdAtMs = Date.now();
    this.session = s;
    // ★ 落盘会话令牌（对齐安卓 BydSessionStore.save）：App 重启后不必重新登录，
    //   「刷新车况」才能直接出数据。存的是令牌不是密码。
    Preferences.saveSession(userId, signToken, encryToken, superId, s.createdAtMs);
    return s;
  }

  // ── 登录后通用请求（照 buildCnInnerBase / buildCnTokenOuterEnvelope / postTokenJson）──

  /** 构造 inner 公共字段（照 buildCnInnerBase）。 */
  private buildCnInnerBase(nowMs: number, vin: string, serial: string, randomHex: string): PyMap {
    const d: DeviceProfile = this.config.device;
    const inner: PyMap = WatchPy.map();
    inner.set('deviceName', d.mobileBrand + d.mobileModel);
    inner.set('deviceType', d.deviceType);
    inner.set('imeiMD5', d.imeiMd5);
    inner.set('mobileBrand', d.mobileBrand);
    inner.set('mobileModel', d.mobileModel);
    inner.set('networkOperator', this.config.networkOperator);
    inner.set('networkType', d.networkType);
    inner.set('osType', 'Android');
    inner.set('osVersion', d.osVersion);
    inner.set('random', randomHex);
    inner.set('softType', this.config.softType);
    inner.set('timeStamp', '' + nowMs);
    inner.set('version', this.config.cnAppInnerVersion);
    if (vin.length > 0) inner.set('vin', vin);
    if (serial.length > 0) inner.set('requestSerial', serial);
    return inner;
  }

  /**
   * 构造带token 的外层信封。
   * ⚠ objective / outModelTypes / softType / version 四个键**即使为 null 也必须存在**，
   *   它们参与 checkcode（键集合与键序都影响 SHA256）。
   */
  private buildCnTokenOuterEnvelope(inner: PyMap, nowMs: number, idType: number | null): PyMap {
    const d: DeviceProfile = this.config.device;
    const s: BydSession = this.session as BydSession;
    const reqTimestamp: string = '' + nowMs;
    const contentKey: string = s.contentKey();
    const signKey: string = s.signKey();

    // ★ 同 login：inner 走紧凑 + ensure_ascii=True
    const encryData: string = WatchCipher.aesEncryptHexUpper(
      WatchPy.mapToJsonCompactAscii(inner), contentKey
    );

    const vin: string = inner.has('vin') ? (inner.get('vin') as string) : '';
    const hasVin: boolean = vin.length > 0;
    const useType: number = idType === null ? (hasVin ? 0 : 2) : idType;

    // ★★ identifier 必须是 superId（优先），不是品牌 userId —— 见
    //   [BydSession.effectiveApiIdentifier]。用 userId 会让云端查不到会话 → code=20。
    const apiId: string = s.effectiveApiIdentifier();

    const signFields: Map<string, string> = new Map<string, string>();
    inner.forEach((v: string, k: string) => signFields.set(k, v));
    signFields.set('appChannel', this.config.appChannel);
    signFields.set('identifier', apiId);
    signFields.set('identifierType', '' + useType);
    signFields.set('imeiMD5', d.imeiMd5);
    signFields.set('reqTimestamp', reqTimestamp);
    signFields.set('targetBrand', this.config.targetBrand);
    signFields.set('vehicleBrand', this.config.vehicleBrand);
    if (hasVin) signFields.set('objective', vin);

    const sign: string = sha1Mixed(buildCnSignString(signFields, signKey));

    const outer: PyMap = WatchPy.map();
    outer.set('appChannel', this.config.appChannel);
    outer.set('encryData', encryData);
    outer.set('identifier', apiId);
    // ★ identifierType 在安卓是 **Int**（`"identifierType" to idType`），
    //   必须序列化成数字字面量 0/2；发字符串 "0" 云端解析不出身份 → 会话校验失败。
    outer.set('identifierType', WatchPy.NUMV + '' + useType);
    outer.set('imeiMD5', d.imeiMd5);
    outer.set('objective', hasVin ? vin : WatchPy.NULLV);
    outer.set('outModelTypes', WatchPy.NULLV);
    outer.set('reqTimestamp', reqTimestamp);
    outer.set('sign', sign);
    outer.set('softType', WatchPy.NULLV);
    outer.set('targetBrand', this.config.targetBrand);
    outer.set('vehicleBrand', this.config.vehicleBrand);
    outer.set('version', WatchPy.NULLV);
    outer.set('ostype', d.ostype);
    outer.set('imei', d.imei);
    outer.set('mac', d.mac);
    outer.set('model', d.model);
    outer.set('sdk', d.sdk);
    outer.set('mod', d.mod);
    outer.set('serviceTime', '' + nowMs);
    outer.set('checkcode', cnCheckcode(WatchPy.mapToJsonCompact(outer)));
    return outer;
  }

  /**
   * 登录后通用请求：加信封 → POST → 解 respondData。
   * ⚠ code=240（需车主认证）或 224（笼统业务码）时，若本账号还没试过
   *   identifierType=2，则降级重试一次；重试成功就**永久记住**该档位
   *   （这就是安卓「重启后又要重新登录」那个 bug 的根治点）。
   *
   * ★★ 2026-10-17 17:4x（用户：「网络繁忙」，真机 17:31 实锤）：
   *   `controlPath=true` 表示**控车写入链路**（verifyControlPassword /
   *   remoteControl / remotePowerOff）。安卓 BydCloud.postTokenJson 对此类链路
   *   有两条硬规则（反编译 470-535 行）：
   *     1) **强制从默认身份（idt=0）起步**，绝不沿用落盘的 preferIdt2；
   *     2) 240/224 降级到 idt=2 重发成功后，`if (ok && !controlPath) setIdt2Preference(true)`
   *        —— 控车链路**不落盘记忆**。
   *   我们此前没有这个区分：一旦读链路把 preferIdt2 记成 true，控车也一直用
   *   idt=2 → 云端对授权档不接受写入，`verifyControlPassword` 与 `remoteControl`
   *   一律回 `code=2 网络繁忙`（车况读取却正常，正是日志里的现象）。
   */
  async postTokenJson(endpoint: string, inner: PyMap, controlPath: boolean = false): Promise<string> {
    const nowMs: number = Date.now();
    // 控车链路：强制默认身份；读链路：沿用落盘档位
    let idtUsed: number | null = controlPath ? null : (this.preferIdt2 ? 2 : null);
    let outer: PyMap = this.buildCnTokenOuterEnvelope(inner, nowMs, idtUsed);
    let resp: Resp = await this.postSecure(endpoint, outer, WatchPy.map());
    let code: string = resp.str('code');

    // ★ 对齐安卓：controlPath 允许降级重发；读链路若已 preferIdt2 则不重复试
    const allowIdt2Fallback: boolean = controlPath ? true : !this.preferIdt2;
    if ((code === '240' || code === '224') && allowIdt2Fallback && idtUsed !== 2) {
      const from240: boolean = code === '240';
      outer = this.buildCnTokenOuterEnvelope(inner, nowMs, 2);
      const retryResp: Resp = await this.postSecure(endpoint, outer, WatchPy.map());
      const retryCode: string = retryResp.str('code');
      const retryOk: boolean = retryCode === '0' || SECURITY_NOTIFY_CODES.indexOf(retryCode) >= 0;
      if (retryOk && !controlPath) {
        this.preferIdt2 = true; // 永久记住（非车主档）——**仅读链路**，控车链路不记
        // ★ 落盘：否则 App 重启后第一轮又退回默认档 → 云端回 224/240 → 卡死
        //   （这正是安卓「每次重启都要重新登录一次」那个 bug 的根治点）
        Preferences.saveSessionIdt2(true);
      }
      if (from240 || retryOk) {
        resp = retryResp;
        code = retryCode;
      }
    }

    // ★★ 会话被云端作废（code=20 / 1002 / 1005 / 1010）时的自愈：
    //   拿设置页里的密码**重登一次**再重发本请求。云端会话寿命比本地 TTL 短得多
    //   （安卓实测 42 分钟就失效），不重登就只能让用户手动再点一次登录。
    //   只重试一次，绝不循环 —— 重登仍失败就如实抛错。
    if (SESSION_EXPIRED_CODES.indexOf(code) >= 0 && this.reloginFn !== null) {
      // ★ v39 去抖：距上次重登不足 60s ⇒ 本次**不重登**，直接把真实 code抛出去。
      //   会话刚重登过还立刻"失效"，多半是云端风控而非会话过期；再登一次
      //   大概率仍被拒，只会多加一次请求、加深限流（当天已实测62 次重登）。
      if (this.inReloginCooldown()) {
        Logger.add('[云] 会话失效但距上次自动重登不足 60s → 本次不再重登' +
          '（避免高频重登触发风控，v39 去抖）；code=' + code);
        throw new BydError(code, endpoint, endpoint + ' 失败：code=' + code +
          ' message=' + resp.str('message', '(云端未给 message)') +
          '；刚重登过仍失效，判定为云端限流，本次不重复登录');
      }
      const relogin = this.reloginFn;
      this.reloginFn = null; // 防重入
      try {
        await relogin();
        this.reloginFn = relogin; // 装回去，供后续请求用
        this.lastReloginAt = Date.now();   // ★ v39 记录重登时刻，供去抖与诊断
        const retryOuter: PyMap = this.buildCnTokenOuterEnvelope(
          inner, Date.now(), controlPath ? null : (this.preferIdt2 ? 2 : null));
        const retryResp: Resp = await this.postSecure(endpoint, retryOuter, WatchPy.map());
        const retryCode: string = retryResp.str('code');
        if (retryCode === '0' || SECURITY_NOTIFY_CODES.indexOf(retryCode) >= 0) {
          const rd: string = retryResp.str('respondData');
          if (rd.length > 0) {
            return WatchCipher.aesDecryptUtf8(rd, (this.session as BydSession).contentKey());
          }
          return '';
        }
        resp = retryResp;
        code = retryCode;
      } catch (e) {
        throw new BydError(code, endpoint, endpoint + ' 失败：code=' + code +
          ' message=' + resp.str('message', '(云端未给 message)') + '；自动重登也失败：' + (e as Error).message);
      }
    }

    if (code !== '0' && SECURITY_NOTIFY_CODES.indexOf(code) < 0) {
      // ★ 2026-10-17：统一在此记录 224 —— CloudController 据此进入限流冷却。
      //   旧实现只在个别 catch 里认 224，realtime 触发端点被限流时（v40 转探针
      //   路径）错误文本到不了 statusHint ⇒ 冷却永远不生效，请求一直白打。
      if (code === '224') {
        BydAccount.markRateLimited();
      }
      // ★ 2026-10-17 17:5x：失败时打云端原始回包（除 respondData）——
      //   code=2「网络繁忙」是笼统拒绝，真实原因常藏在其它字段里。
      Logger.add('[云][原始回包] ' + endpoint + ' → ' + resp.diag());
      throw new BydError(code, endpoint,
        endpoint + ' 失败：code=' + code + ' message=' + resp.str('message', '(云端未给 message)') +
        this.identityHint());
    }

    const respondData: string = resp.str('respondData');
    if (respondData.length === 0) {
      if (SESSION_EXPIRED_CODES.indexOf(code) >= 0) {
        throw new BydError(code, endpoint, '会话已失效（code=' + code + '），请重新登录');
      }
      return '';
    }
    const s: BydSession = this.session as BydSession;
    return WatchCipher.aesDecryptUtf8(respondData, s.contentKey());
  }

  /**
   * 业务请求失败时附带的身份摘要（仅诊断）。
   * code=20/224 这类"会话无效"的码，云端不给细节；把 superId/userId 的
   * 前 6 位打出来，才能一眼判断是不是"identifier 用错了档"（见
   * [BydSession.effectiveApiIdentifier]）。
   */
  identityHint(): string {
    const s: BydSession | null = this.session;
    if (s === null) return '（本地无会话）';
    const api: string = s.effectiveApiIdentifier();
    return '｜身份 superId=' + api.substring(0, 6) + '… userId=' + s.userId.substring(0, 6) +
      '… identifierType=' + (this.preferIdt2 ? '2' : '自动');
  }

  // ── 车况（照 BydCar.buildRealtimeInner + fetchRealtime）──────────────

  /** 拉车辆列表（含 VIN）。 */
  async vehicleList(): Promise<string> {
    const nowMs: number = Date.now();
    const inner: PyMap = this.buildCnInnerBase(nowMs, '', '', this.randomHex());
    return this.postTokenJson(EP_VEHICLE_LIST, inner);
  }

  // ── ★ v41 探针：MQTT broker 下发接口（照 pyBYD 海外版 _mqtt.py）──────────

  /** 探针只打一次的标志（避免每次刷车况都打）。 */
  private static emqProbeDone: boolean = false;

  /**
   * ★ v41 取证探针：调官方 MQTT broker 下发接口（海外版同路径，国内待验证）。
   *
   * 依据（pyBYD _mqtt.py:79-99）：`POST /app/emqAuth/getEmqBrokerIp` →
   *   响应 respondData 内含 `emqBorker`（官方拼写错误）/`emqBroker` 字段 = broker 地址串。
   * 国内对应关系待验证：鸿蒙项目已在用同路径风格的 `/app/auth/login`，故此路径大概率同名。
   * 纯查询接口、无副作用、不消耗 PIN 次数（照 vehicleList 同类请求形态）。
   *
   * @return respondData 原文（截断到 400 字符打日志）；失败返回错误说明
   */
  async fetchEmqBrokerProbe(): Promise<string> {
    const nowMs: number = Date.now();
    const inner: PyMap = this.buildCnInnerBase(nowMs, '', '', this.randomHex());
    const text: string = await this.postTokenJson(EP_EMQ_BROKER, inner);
    const shown: string = text.length > 900 ? (text.substring(0, 900) + '…') : text;
    Logger.add('[云][v41探针] getEmqBrokerIp → ' + (text.length > 0
      ? ('len=' + text.length + ' ' + shown) : '(空载荷)'));
    return text;
  }

  /** ★ v41：一次性触发探针（由 CloudController.statusInternal 在登录态下调）。 */
  async probeEmqBrokerOnce(): Promise<void> {
    if (BydAccount.emqProbeDone) {
      return;
    }
    BydAccount.emqProbeDone = true;
    try {
      const text: string = await this.fetchEmqBrokerProbe();
      // ★ v43b：扫 /app/emqAuth/ 兄弟端点 —— 凭证（username/password）不在 broker 接口里
      //   （实测返回只有 9 个地址字段），但 MQTT 必须认证 → 必有下发凭证的端点，
      //   路径被加固抽掉 → 用已登录会话盲扫候选（纯查询零副作用）。
      const candidates: string[] = ['/app/emqAuth/getEmqToken', '/app/emqAuth/getEmqUser',
        '/app/emqAuth/getEmqInfo', '/app/emqAuth/getMqttInfo', '/app/emqAuth/getMqttConnect',
        '/app/emqAuth/getUserConfig', '/app/emqAuth/getEmqAuth', '/mqtt/getEmqBrokerIp',
        '/app/mqtt/getEmqBrokerIp', '/app/emqAuth'];
      for (const ep of candidates) {
        try {
          const nowMs: number = Date.now();
          const inner: PyMap = this.buildCnInnerBase(nowMs, '', '', this.randomHex());
          const r: string = await this.postTokenJson(ep, inner);
          Logger.add('[云][v43b扫描] ' + ep + ' → len=' + r.length + ' ' +
            r.substring(0, 200));
        } catch (e) {
          Logger.add('[云][v43b扫描] ' + ep + ' → ✗ ' +
            ((e as Error).message.length > 80 ? (e as Error).message.substring(0, 80) : (e as Error).message));
        }
      }
      // ★ v42：解析 broker 并启动 MQTT 验证连接（tsp 主通道优先）。
      //   JSON 字段（实测）：emqBroker / tspEmqBroker / dynastyEmqBroker / bydIOTEmqBroker …
      const hostPort: string = BydAccount.pickBroker(text, ['tspEmqBroker', 'emqBroker']);
      if (hostPort.length === 0) {
        Logger.add('[云][v41探针] 未解析到 emqBroker 字段');
        return;
      }
      const colon: number = hostPort.lastIndexOf(':');
      if (colon <= 0) {
        Logger.add('[云][v41探针] broker 格式异常：' + hostPort);
        return;
      }
      const host: string = hostPort.substring(0, colon);
      const port: number = Number(hostPort.substring(colon + 1));
      const uid: string = Preferences.sessionSuperId().length > 0
        ? Preferences.sessionSuperId() : Preferences.sessionUserId();
      const st: string = Preferences.sessionSignToken();
      // ★ v51b：MQTT 接入已搁置（认证凭证 rc=129 未破，公开社区无国内成功案例）。
      //   停止自动连接：此前每 5s 重连空转（12 变体轮换），白耗电且有风控暴露面。
      //   恢复验证时把下面两行的注释对调即可。
      Logger.add('[云][v51b] MQTT 已搁置，跳过连接（broker=' + host + ':' + port +
        ' username=' + uid + ' signTokenlen=' + st.length + '）');
      // this.mqttLink.start(host, port, uid, uid, st);
    } catch (e) {
      Logger.add('[云][v41探针] getEmqBrokerIp 失败：' + (e as Error).message);
    }
  }

  /** ★ v42：从 getEmqBrokerIp 的 JSON 文本里按字段优先级取 broker（host:port）。 */
  private static pickBroker(text: string, keys: string[]): string {
    for (const k of keys) {
      const i: number = text.indexOf('"' + k + '":"');
      if (i < 0) {
        continue;
      }
      const start: number = i + k.length + 4;
      const end: number = text.indexOf('"', start);
      if (end > start) {
        return text.substring(start, end);
      }
    }
    return '';
  }

  /**
   * ★ 登录后从云端车辆列表自动取回 VIN（免手填）。
   *
   * 数据源同[vehicleList]的 `getAllListByUserId`：车列表藏在 `diLinkAutoInfoList` 里。
   * 整份响应摊平（深度 ≤ 5）后，取第一个**长度 ≥ 17 且键名含 "vin"** 的字符串。
   * 取不到返回空串（上层如实报"账号名下没找到车辆"，**不伪造**）。
   *
   * 逐字对齐安卓 `BydLocal.resolveVinFromCloud`。
   */
  async resolveVin(): Promise<string> {
    let text: string = '';
    try {
      text = await this.vehicleList();
    } catch (e) {
      return '';
    }
    if (text.length === 0) return '';
    let obj: Object;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      return '';
    }
    const maps: Array<Map<string, Object>> = [];
    BydAccount.collectMaps(obj, 0, maps);
    for (const m of maps) {
      const keys: string[] = BydAccount.keysOf(m);
      for (const k of keys) {
        if (k.toLowerCase().indexOf('vin') < 0) continue;
        const raw: Object | undefined = m.get(k);
        if (raw === undefined || raw === null) continue;
        const s: string = ('' + (raw as Object)).trim();
        if (s.length >= 17) return s;
      }
    }
    return '';
  }

  /**
   * 递归摊平 JSON 里所有对象（对齐安卓collect()）。
   * ★ 入口放宽成 `string | Object`：车型档案解析拿到的是**响应原文**，
   *   与 resolveVin 传 Object 不一致，害得每次都要在外面先JSON.parse 一遍。
   */
  private static collectMaps(any: string | Object | null, depth: number, out: Array<Map<string, Object>>): void {
    if (depth > 5 || any === null || any === undefined) return;
    if (typeof any === 'string') {
      let o: Object | null = null;
      try {
        o = JSON.parse(any as string);
      } catch (e) {
        o = null;
      }
      if (o === null) return;
      BydAccount.collectMaps(o, depth, out);
      return;
    }
    if (typeof any !== 'object') return;
    if (Array.isArray(any)) {
      const arr: Array<Object> = any as Array<Object>;
      for (const it of arr) {
        BydAccount.collectMaps(it, depth + 1, out);
      }
      return;
    }
    const m: Map<string, Object> | null = BydAccount.jsonGetCached(any);
    if (m === null) return;
    out.push(m);
    const keys: string[] = BydAccount.keysOf(m);
    for (const k of keys) {
      const v: Object | undefined = m.get(k);
      if (v === undefined || v === null || typeof v !== 'object') continue;
      BydAccount.collectMaps(v, depth + 1, out);
    }
  }

  private static keysOf(m: Map<string, Object>): string[] {
    const ks: string[] = [];
    m.forEach((_v: Object, k: string) => ks.push(k));
    return ks;
  }

  // ════════ ★ v40 取证探针（临时，用于判定「result 端点能否绕过 224 限流」）════════

  /**
   * 最近一次**成功拿到真数据**时的云端 requestSerial。
   * 用途：request 端点被 224 限流时，用它去试 result 端点取数。
   */
  private static lastGoodSerial: string = '';
  /** 最近一次真车况的取得时刻（用于日志里算"数据有多旧"）。 */
  private static lastGoodAt: number = 0;
  /** 探针是否已做过（只做一次，避免反复打云加重限流）。 */
  private static probeDone: boolean = false;

  /**
   * ★ v40 探针：request 端点被 224 时，用**上次成功的 serial** 直接打 result 端点。
   *
   * 要验证的唯一问题（**不能靠猜**）：
   *   **限流期内 `vehicleRealTimeResult` 到底能不能取到数？**
   *   统计背景（2026-10-09）：224 落在 request 端点 **247 次**、result 端点仅 **1 次**
   *   （且那 1 次是 12:28 全天最早时段，**不在限流期内**）
   *   ⇒ 强烈怀疑 result 不被限流，但**从未在限流期实测过**，所以只打一针取证。
   *
   * ⚠ 取证原则：只探**一次**（probeDone 标志），无论成功失败都不再打云——
   *   免得探针本身把限流窗口拖长，结果适得其反。
   *
   * @return 取到真数据则返回报文原文；否则返回空串（调用方按失败处理）
   */
  private async probeResultViaCachedSerial(vin: string): Promise<string> {
    if (BydAccount.probeDone) {
      return '';
    }
    const serial: string = BydAccount.lastGoodSerial;
    if (serial.length === 0) {
      Logger.add('[云][v40探针] 无历史 requestSerial（本次会话还没成功取过车况）→ 探针跳过');
      BydAccount.probeDone = true;
      return '';
    }
    BydAccount.probeDone = true;
    const ageSec: number = BydAccount.lastGoodAt > 0
      ? Math.round((Date.now() - BydAccount.lastGoodAt) / 1000) : -1;
    Logger.add('[云][v40探针] request 端点被限流，改试 result 端点' +
      '（serial=' + serial.substring(0, 8) + '…，取自 ' + ageSec + ' 秒前的成功请求）');
    try {
      const inner: PyMap = this.buildCnInnerBase(Date.now(), vin, serial, this.randomHex());
      inner.set('energyType', '0');
      inner.set('tboxVersion', this.config.tboxVersion);
      const text: string = await this.postTokenJson(EP_REALTIME_RESULT, inner);
      let obj: Object | null = null;
      try {
        obj = JSON.parse(text);
      } catch (e) {
        obj = null;
      }
      if (BydAccount.isRealtimeReady(obj)) {
        Logger.add('[云][v40探针] ★★ result 端点**成功绕过限流取到真数据**！' +
          '⇒ 限流只针对 request（触发）端点，result（取数）端点可用');
        return text;
      }
      Logger.add('[云][v40探针] result 端点返回报文但**不是真数据**（空壳，长度=' +
        text.length + '）→ 该 serial 已过期');
    } catch (e) {
      const c: string = (e as BydError).code;
      Logger.add('[云][v40探针] result 端点**也被限流**（code=' + c + '）' +
        '⇒ 限流是全局的，result 同样不可用 → 下一步只能做熔断退避');
    }
    return '';
  }

  /**
   * ★ 拉车况（电量/续航/里程/车门/车窗/空调）。
   * 官方是**两段式**：先 request 触发，再轮询 result。
   *
   * ⚠ 逐字对齐安卓 BydCar.fetchRealtime 的三条铁律（每条都踩过坑）：
   *   ① **本端先生成 serial** 带上（云端不认本端号，但触发必须带），
   *      随后换成**响应里云端回的 requestSerial** —— 那是取结果的钥匙；
   *   ② 每轮轮询都换新的 nowMs + randomHex（复用同一 nonce 会被云端去重，
   *      轮询 10 次其实只拿到同一份空壳）；
   *   ③ 首帧先用 [isRealtimeReady] 判一次「是不是真有数据」，
   *      全 0 / onlineState=-1 / 时间戳 1970 的空壳不算数 —— 否则界面永远显示 0。
   */
  async fetchRealtime(vin: string, maxPolls: number = 10, pollMs: number = 1500): Promise<string> {
    const nowMs: number = Date.now();
    // inner = buildCnInnerBase + energyType=0 + tboxVersion（本端 serial 先带上）
    let serial: string = BydAccount.newSerial();
    const reqInner: PyMap = this.buildCnInnerBase(nowMs, vin, serial, this.randomHex());
    reqInner.set('energyType', '0');
    reqInner.set('tboxVersion', this.config.tboxVersion);

    // ★ v40：request（触发）端点被 224 限流时，先转去试 result 端点探针。
    //   原本这里直接 await 让异常冒上去 ⇒ 车况查询整体失败（21:44-21:56 连续 224的元凶）。
    let reqText: string = '';
    try {
      reqText = await this.postTokenJson(EP_REALTIME_REQUEST, reqInner);
    } catch (e) {
      const code: string = (e as BydError).code;
      if (code === '224' || code === '2') {
        Logger.add('[云] 车况触发端点被限流（code=' + code + '）');
        return await this.probeResultViaCachedSerial(vin);
      }
      throw e;
    }
    if (reqText.length === 0) {
      return '';
    }

    // ★ 云端回的 requestSerial 才是钥匙 —— 必须换掉本端那个
    let firstObj: Object | null = null;
    try {
      firstObj = JSON.parse(reqText);
    } catch (e) {
      firstObj = null;
    }
    const backSerial: string = BydAccount.pickSerial(firstObj);
    if (backSerial.length > 0 && backSerial !== serial) {
      serial = backSerial;
    }

    // 首帧就有真数据 → 直接返回，不进轮询
    if (BydAccount.isRealtimeReady(firstObj)) {
      // ★ v40：记下这个 serial（探针要用）——只在拿到真数据时记，空壳不算
      BydAccount.rememberGoodSerial(serial);
      return reqText;
    }

    // 第二步：轮询 result（每轮换时间戳 + 随机数，serial 保持不变）
    let last: string = reqText;
    for (let i = 0; i < maxPolls; i++) {
      // ★ 2026-10-17 性能优化：前三轮用更短的等待（1s），命中率最高的就是这几轮；
      //   之后回到 1.5s，避免整体请求密度升高触发云端风控。
      await BydAccount.sleep(i < 3 ? Math.min(pollMs, 1000) : pollMs);
      const t2: number = Date.now();
      const resInner: PyMap = this.buildCnInnerBase(t2, vin, serial, this.randomHex());
      resInner.set('energyType', '0');
      resInner.set('tboxVersion', this.config.tboxVersion);
      let text: string = '';
      try {
        text = await this.postTokenJson(EP_REALTIME_RESULT, resInner);
      } catch (e) {
        // 224/2 = 请求被拒，继续轮询无意义 → 直接上抛，让 UI 如实报错
        const c: string = (e as BydError).code;
        if (c === '224' || c === '2') throw e;
        continue;
      }
      if (text.length === 0) continue;
      last = text;
      let obj: Object | null = null;
      try {
        obj = JSON.parse(text);
      } catch (e) {
        obj = null;
      }
      if (BydAccount.isRealtimeReady(obj)) {
        // ★ v40：轮询取到真数据，同样记 serial（探针要用）
        BydAccount.rememberGoodSerial(serial);
        return text;
      }
    }
    return last;
  }

  /** ★ v40：记录"成功取到真数据"时的 requestSerial 及其时刻，供限流期探针使用。 */
  private static rememberGoodSerial(serial: string): void {
    if (serial.length > 0) {
      BydAccount.lastGoodSerial = serial;
      BydAccount.lastGoodAt = Date.now();
    }
  }

  // ── 车辆档案：车型名 + 车牌（照安卓 BydLocal.refreshVehicleInfo）────────

  private vehAt: number = 0;
  private static readonly VEH_TTL_OK: number = 60 * 60 * 1000;   // 成功缓存 1 小时
  private static readonly VEH_TTL_FAIL: number = 5 * 60 * 1000;  // 失败缓存 5 分钟（别每次刷车况都打一遍）

  /**
   * ★ 取车型名称与车牌（首页 Hero 卡显示）。
   *
   * 数据源与 resolveVin 同一个端点 `getAllListByUserId`，但**光有 VIN 没用** ——
   * 界面上要显示的是「汉EV 2024款」和车牌，这两项藏在车辆列表记录里
   * （安卓 BydLocal.refreshVehicleInfo 就是干这个的，照搬其字段候选与策略）。
   *
   * @return 'ok' | 'cached' | 'fail'
   */
  async refreshVehicleInfo(vin: string): Promise<string> {
    const now: number = Date.now();
    const lastOk: boolean = Preferences.vehInfoOk();
    const ttl: number = lastOk ? BydAccount.VEH_TTL_OK : BydAccount.VEH_TTL_FAIL;
    if (this.vehAt > 0 && now - this.vehAt < ttl) {
      return 'cached';
    }
    this.vehAt = now;
    let text: string = '';
    try {
      text = await this.vehicleList();
    } catch (e) {
      Logger.add('[云] 车辆列表查询失败：' + (e as Error).message);
      return 'fail';
    }
    if (text.length === 0) return 'fail';

    const maps: Array<Map<string, Object>> = [];
    BydAccount.collectMaps(text, 0, maps);

    // 先按 VIN 精确匹配那条记录，取不到再退「第一条有 VIN 的」
    const pick: Map<string, Object> | null =
      BydAccount.pickByVin(maps, vin) ?? BydAccount.pickByVin(maps, '');
    if (pick === null) {
      Logger.add('[云] 车辆列表里没找到车辆记录');
      return 'fail';
    }

    // 键名可能藏在下一层（vehicleInfo 之类）→ 有限深度深搜（照安卓 deep()）
    const plate: string = BydAccount.deepPick(pick,
      ['autoPlate', 'plateNo', 'plateNumber', 'plate', 'licensePlate', 'auto_plate']);
    const model: string = BydAccount.deepPick(pick,
      ['modelName', 'displayModelName', 'vehicleName', 'model', 'model_name', 'carModel']);
    if (model.length === 0 && plate.length === 0) {
      Logger.add('[云] 车辆记录里没有 modelName / autoPlate 字段');
      return 'fail';
    }
    await Preferences.setVehProfile(model, plate);
    // ★ 2026-10-17：车型/车牌落盘后立刻同步到全局状态并推送 —— Hero 卡标题要显示
    //   云端车辆名（「唐L DM-p」），不能等下一轮车况更新（最长 2 分钟）。
    AppState.syncVehProfile();
    Logger.add('[云] ✓ 车型=' + (model.length > 0 ? model : '(空)') +
      ' 车牌=' + (plate.length > 0 ? plate : '(空)'));
    return 'ok';
  }

  /** 在所有摊平后的 Map 里找「含 VIN 且值长度 ≥17」的那条（vin='' 时取第一条）。 */
  private static pickByVin(maps: Array<Map<string, Object>>, wantVin: string): Map<string, Object> | null {
    for (const m of maps) {
      const v: string = BydAccount.vinOf(m);
      if (v.length === 0) continue;
      if (wantVin.length === 0) return m;
      if (v.toUpperCase() === wantVin.toUpperCase()) return m;
    }
    return null;
  }

  private static vinOf(m: Map<string, Object>): string {
    const ks: string[] = BydAccount.keysOf(m);
    for (const k of ks) {
      if (k.toLowerCase().indexOf('vin') < 0) continue;
      const raw: Object | undefined = m.get(k);
      if (raw === undefined || raw === null) continue;
      const s: string = ('' + (raw as Object)).trim();
      if (s.length >= 17) return s;
    }
    return '';
  }

  /** 广度优先深搜：找第一个命中候选键名的非空字符串（照安卓 deep(vararg keys)）。 */
  private static deepPick(root: Map<string, Object>, keys: string[]): string {
    const queue: Array<Map<string, Object>> = [root];
    let guard: number = 0;
    while (queue.length > 0 && guard < 2000) {
      guard++;
      const cur: Map<string, Object> = queue.shift() as Map<string, Object>;
      for (const k of keys) {
        const v: Object | undefined = cur.get(k);
        if (v === undefined || v === null || typeof v === 'object') continue;
        const s: string = ('' + v).trim();
        if (s.length > 0 && s !== 'null') return s;
      }
      const ks: string[] = BydAccount.keysOf(cur);
      for (const k of ks) {
        const v: Object | undefined = cur.get(k);
        if (v === undefined || v === null || typeof v !== 'object') continue;
        const sub: Map<string, Object> | null = BydAccount.jsonGetCached(v);
        if (sub !== null) queue.push(sub);
      }
    }
    return '';
  }

  // ── 唤醒车机（照安卓 BydCar.awake）────────────────────────────────────

  /**
   * ★ 唤醒车机，让它**现在开始上报**。
   *
   * 休眠的车不唤醒就一直回那份「114 字段全0、onlineState=-1、时间戳 1970」的空壳，
   * 轮询 10 次也没用 —— 这正是「点刷新车况什么都没有」的另一半原因。
   * 安卓 `BydLocal` 对此有 5 分钟节流（每次刷新都唤醒 = 请求量爆炸），这里照搬。
   */
  private lastAwakeAt: number = 0;
  private static readonly AWAKE_MIN_GAP_MS: number = 5 * 60 * 1000;

  /** @return 'sent' | 'throttled' | 'failed' */
  async awake(vin: string, force: boolean): Promise<string> {
    const now: number = Date.now();
    if (!force && now - this.lastAwakeAt < BydAccount.AWAKE_MIN_GAP_MS) {
      const wait: number = Math.ceil((BydAccount.AWAKE_MIN_GAP_MS - (now - this.lastAwakeAt)) / 1000);
      return 'throttled(' + wait + 's)';
    }
    this.lastAwakeAt = now;
    try {
      const inner: PyMap = this.buildCnInnerBase(now, vin, BydAccount.newSerial(), this.randomHex());
      await this.postTokenJson(EP_AWAKE, inner);
      return 'sent';
    } catch (e) {
      return 'failed(' + (e as Error).message + ')';
    }
  }

  // ── 控车（官方云 remoteControl）────────────────────────────────────────


  /**
   * ★ 控车 PIN 校验（照安卓 BydCar.verifyPin）。
   *
   * 官方云要求**先校验 PIN 再下发指令**，直接发 remoteControl 会被回
   * `code=2 网络繁忙`（云端在等一个前置校验的会话态）。
   * 该端点是纯校验、无副作用，所以 224 时退避 1 秒重试一次是安全的（照安卓口径）。
   */
  /**
   * 全角字符归一化为半角（照安卓 BydCar.normalizeAsciiFullWidth）。
   * 全角数字/字母（U+FF01..U+FF5E）→ 半角（-65248），全角空格（U+3000）→ 空格。
   * ★ 这是安卓踩过的真坑：中文输入法把 PIN 打成全角，md5 就全错，
   *   云端只会回笼统的 code=2「网络繁忙」。
   */
  static normalizeAsciiFullWidth(s: string): string {
    let hasFull: boolean = false;
    for (let i = 0; i < s.length; i++) {
      const c: number = s.charCodeAt(i);
      if ((c >= 0xFF01 && c < 0xFF5F) || c === 0x3000) {
        hasFull = true;
        break;
      }
    }
    if (!hasFull) return s;
    let out: string = '';
    for (let i = 0; i < s.length; i++) {
      const c: number = s.charCodeAt(i);
      if (c >= 0xFF01 && c < 0xFF5F) {
        out += String.fromCharCode(c - 65248);
      } else if (c === 0x3000) {
        out += ' ';
      } else {
        out += s.charAt(i);
      }
    }
    return out;
  }

  /** PIN 诊断（照安卓 pinDiag，不泄露明文）。 */
  static pinDiag(pin: string): string {
    const p: string = pin.trim();
    const norm: string = BydAccount.normalizeAsciiFullWidth(p);
    let allDigit: boolean = p.length > 0;
    let nonAscii: boolean = false;
    let hasFull: boolean = false;
    for (let i = 0; i < p.length; i++) {
      const c: number = p.charCodeAt(i);
      if (c < 48 || c > 57) allDigit = false;
      if (c > 0x7F) nonAscii = true;
      if ((c >= 0xFF01 && c < 0xFF5F) || c === 0x3000) hasFull = true;
    }
    const md58: string = WatchCipher.md5Hex(norm).substring(0, 8);
    return 'len=' + p.length + '｜纯半角数字=' + (allDigit ? '是' : '否') +
      '｜含非ASCII=' + (nonAscii ? '是' : '否') + '｜含全角=' + (hasFull ? '是' : '否') +
      '｜归一化后md5前8=' + md58;
  }

  async verifyControlPin(vin: string, pwd: string): Promise<string> {
    // ★ 照安卓 commandPwd()：trim → 全角归一化 → md5。中文输入法打出全角数字
    //   是真实高发坑（安卓为此专门写了 normalizeAsciiFullWidth + pinDiag）。
    const pwdHash: string = WatchCipher.md5Hex(BydAccount.normalizeAsciiFullWidth(pwd.trim()));
    const inner: PyMap = this.buildCnInnerBase(Date.now(), vin, '', this.randomHex());
    inner.set('commandPwd', pwdHash);
    inner.set('functionType', 'remoteControl');
    try {
      const ok: string = await this.postTokenJson(EP_VERIFY_PIN, inner, true);
      // ★ 2026-10-17 复核对齐安卓 BydCar.markPinVerified：校验通过记 10 分钟缓存，
      //   期间控车不再重复打 verifyControlPassword —— 每次控车都白打一遍校验
      //   既慢一拍，又徒增被云端限流/拒绝的机会。
      BydAccount.pinOkCache.set(vin + '|' + pwdHash, Date.now());
      return ok;
    } catch (e) {
      const err = e as BydError;
      // ★ 2026-10-17 复核对齐安卓 sendCommand 的 bypassed_240：verifyControlPassword
      //   在默认身份与 idt=2 下**都**回 240（该功能需车主认证）→ 安卓**不阻断**，
      //   仍用真 PIN 的 md5 下发，由云端在 remoteControl 时判定
      //   （BydCar.java:1961 "verify= bypassed_240"）。我们此前直接抛错掐死控车。
      if (err.code === '240') {
        Logger.add('[云] PIN 校验两种身份都回 240（需车主认证）→ 照安卓不阻断，仍下发指令');
        return '';
      }
      // ★ 2026-10-17 17:3x：code=2 也退 1 秒重试一次。真机日志 17:18:49 实锤：
      //   verifyControlPassword 被回 `code=2 网络繁忙`（限流退避尾部的软惩罚 /
      //   会话态未就绪），旧逻辑只对 224 重试 ⇒ 直接抛给上层，控车整链失败
      //   还触发 30s 冷却把后续上锁一起掐了。该校验端点纯校验、无副作用，
      //   code=2 重试一次是安全的（与 224 同口径）。
      // ★ 失败时打 PIN 诊断（照安卓 pinDiag）——分辨"PIN 格式错"还是"云端拒"。
      Logger.add('[云][PIN诊断] ' + BydAccount.pinDiag(pwd) + ' ｜ err=' + err.message);
      if (err.code === '224' || err.code === '2') {
        Logger.add('[云] PIN 校验被回 code=' + err.code + '（网络繁忙）→ 退 1 秒重试一次');
        await BydAccount.sleepMs(1000);
        const inner2: PyMap = this.buildCnInnerBase(Date.now(), vin, '', this.randomHex());
        inner2.set('commandPwd', pwdHash);
        inner2.set('functionType', 'remoteControl');
        return this.postTokenJson(EP_VERIFY_PIN, inner2, true);
      }
      throw e;
    }
  }

  /** PIN 校验通过缓存（key=vin|md5(pwd) → 通过时刻），照安卓 BydCar.PIN_OK_CACHE。 */
  private static pinOkCache: Map<string, number> = new Map<string, number>();
  /** 缓存有效期 10 分钟（安卓 PIN_TTL_MS 默认档）。 */
  private static readonly PIN_TTL_MS: number = 600000;

  /** 10 分钟内校验过同一 PIN → 免重复校验（照安卓 pinVerifiedRecently）。 */
  private pinVerifiedRecently(vin: string, pwdHash: string): boolean {
    const t: number | undefined = BydAccount.pinOkCache.get(vin + '|' + pwdHash);
    return t !== undefined && (Date.now() - t) < BydAccount.PIN_TTL_MS;
  }

  /**
   * 官方云控车受理结果的轮询确认（照安卓 BydCar.pollControlResult）。
   *
   * `/control/rc/remoteControl` 只负责**受理**，真正的终态在
   * `/control/remoteControlResult`，必须用**同一个 requestSerial** 去查。
   *
   * ★★ v36 判定口径逐条照搬安卓（依据 models/control.py:42-47 ControlState、
   *   :70-83 res→controlState 归一化）：
   *
   *   | 字段           | 进行中（继续轮） | 成功（终态） | 失败（终态） |
   *   |----------------|------------------|--------------|--------------|
   *   | `controlState` | 0| 1              | 其他值       |
   *   | `res`          | 1                | ≥2           | 其他值       |
   *
   * ⚠ v36 修掉的真bug：旧判定写成
   *   `if (报文.indexOf('"controlState":1') < 0) return报文;`
   *   ——即「**没有** controlState=1 才返回」，把「还在处理中/字段缺失」统统
   *   当成功返回，于是每次都拿不到真终态（日志恒为"未取到终态"）。
   *   安卓口径恰好相反：**有** controlState=1（或 res≥2）才是成功。
   */
  async pollControlResult(vin: string, serial: string, attempts: number, gapMs: number): Promise<string> {
    // ★ v37 止血：`/control/remoteControlResult` 在这台车/这个云端版本上**持续 404**
    //   （21:19、21:20 两次解锁各 4 轮全 404，实测确认）。继续轮只是白等
    //   4 次约 5.5 秒。首轮就 404 ⇒ 认定该端点对本车不可用，直接返回空串
    //   （= 如实报「未确认」），把核对责任交给车况回执。
    //   ⚠ 与安卓的差异（**故意不照搬**）：安卓把 404 当"云端已受理、暂无结果"
    //   继续轮完；那是安卓那台车没这问题。在已知 404 的车上继续轮纯浪费。
    let last: string = '';
    for (let i = 0; i < attempts; i++) {
      // ★ v36：首轮只等 400ms（照安卓 BydCar.CONTROL_POLL_FIRST_MS）——
      //   车端常常 1 秒内就执行完，旧代码每轮都先等 1.5s 才第一次问，
      //   白等导致 4 轮用掉 6 秒还没问到终态。首轮快问，后续按 gapMs 退避。
      // ⚠ requestSerial 绝不换（它是"同一次触发"的关联键）；
      //   时间戳/随机数每轮都换（复用同一信封会被云端按nonce 去重丢弃）。
      if (i > 0) {
        await BydAccount.sleepMs(gapMs);
      } else {
        await BydAccount.sleepMs(400);
      }
      let txt: string = '';
      try {
        const inner: PyMap = this.buildCnInnerBase(Date.now(), vin, serial, this.randomHex());
        txt = await this.postTokenJson(EP_REMOTE_RESULT, inner, true); // 控车链路（安卓同样是 controlPath=true）
        last = txt;
      } catch (e) {
        const code: string = (e as BydError).code;
        const msg: string = (e as Error).message;
        // ★ v38 修 v37 的死代码：v37 只判 `code === '404'`，但鸿蒙侧 HTTP 层
        //   （httpOhos，BydAccount.ts:1526）抛的是**原生 Error**，没有 code 属性
        //   ⇒ `(e as BydError).code` 恒为 undefined，短路永不触发（21:31 实测：
        //   4 轮全跑完、日志无"不可用"记录）。
        //   ⚠ 这正是"照搬安卓没核实前提"的又一次翻车：安卓 BydCloud 抛的是
        //     `BydException(status.toString())`，code 确实是 "404"；鸿蒙这边不是。
        //   双通道识别：BydError 路径看 code，原生 Error 路径看 message 前缀
        //   （message 实测格式为 `HTTP 404：{...}`）。不动 HTTP 层，避免波及其他 17 处调用。
        const is404: boolean = (code === '404') || (msg.indexOf('HTTP 404') >= 0);
        // 404 = 该云端版本**没有这个端点**，再轮 100 次也是 404 → 立刻放弃
        if (is404) {
          Logger.add('[云] remoteControlResult 返 404 → 该端点对本车不可用，' +
            '跳过剩余 ' + (attempts - i - 1) + ' 轮（省约 ' +
            ((attempts - i - 1) * gapMs / 1000).toFixed(1) + 's），回执改由车况核对');
          this.remoteResultUnavailable = true;
          return '';
        }
        // 224/2 是云端限流，继续轮无意义（照安卓：立刻上抛让上层如实报错）；
        // 其他异常（网络抖动）继续轮。
        Logger.add('[云] 控车结果轮询第 ' + (i + 1) + '/' + attempts + ' 次未取到：' + msg);
        if (code === '224' || code === '2') {
          throw e;
        }
        continue;
      }
      // 该端点这回居然通了 ⇒ 记为可用，清掉短路标志
      this.remoteResultUnavailable = false;
      if (txt.length === 0) {
        // 云端已受理、暂无结果 —— 不是失败，继续轮。
        continue;
      }
      const st: number | null = BydAccount.jsonNum(txt, 'controlState');
      const res: number | null = BydAccount.jsonNum(txt, 'res');
      let why: string = BydAccount.jsonStrFromText(txt, 'message');
      if (why.length === 0) {
        why = BydAccount.jsonStrFromText(txt, 'msg');
      }
      if (st !== null) {
        Logger.add('[云] 控车确认第 ' + (i + 1) + '/' + attempts + ' 轮：controlState=' + st +
          ' res=' + (res === null ? '-' : '' + res));
        if (st === 0) {
          continue;                       // PENDING：命令已收到、还在执行
        }
        if (st === 1) {
          return 'controlState=1 ' + (why.length > 0 ? why : '车端执行成功');
        }
        // 其他值 = 失败终态，如实上抛（不谎报成功）
        throw new BydError('ctrl_failed', EP_REMOTE_RESULT,
          '车端执行失败：' + (why.length > 0 ? why : 'controlState=' + st));
      }
      if (res !== null) {
        Logger.add('[云] 控车确认第 ' + (i + 1) + '/' + attempts + ' 轮：无 controlState，res=' + res);
        if (res >= 2) {
          return 'res=' + res + ' ' + (why.length > 0 ? why : '车端执行成功');
        }
        if (res === 1) {
          continue;                       // 进行中继续轮
        }
        throw new BydError('ctrl_failed', EP_REMOTE_RESULT,
          '车端执行失败：' + (why.length > 0 ? why : 'res=' + res));
      }
      // 既无 controlState 也无 res：报文不含状态字段，记录后继续轮
      Logger.add('[云] 控车确认第 ' + (i + 1) + '/' + attempts + ' 轮：报文无状态字段，继续等');
    }
    Logger.add('[云] 控车结果轮询' + attempts + ' 轮都没等到终态 → 如实报「未确认」');
    return '';
  }

  /**
   * ★ 官方云控车全流程：**唤醒 → PIN 校验 → 下发 → 轮询确认**。
   *
   * 为什么必须有这个全流程（都是安卓版踩出来的）：
   *   1) 车机休眠时指令发不过去 → 先 remoteAwakeRequest（内部有 5 分钟节流）；
   *   2) 官方云要求先校验控车 PIN，否则 remoteControl 回 code=2 网络繁忙；
   *   3) remoteControl 只受理不返回终态，要用同一个 requestSerial 轮询
   *      remoteControlResult 才知道车端到底执行没。
   *
   * ⚠ 绝不能对 remoteControl 本身重试 —— 它一旦受理就真下发了，
   *   重试等于把解锁/熄火真发两遍（照安卓 BydCar 的明确警告）。
   *
   * @param needConfirm 需要确认终态（涉及车辆安全的指令才为true）。
   *   闪灯/寻车这类「受理即生效、无副作用」的指令不做轮询 —— 实测
   *   `/control/remoteControlResult` 在部分车型上返404，白等6 次要9 秒，
   *   而受理本身已经成功。
   * @return 服务端 message 原文（优先取轮询终态）
   */
  async controlViaCloud(vin: string, cloudCmd: string, pin: string, functionNo: string,
                         needConfirm: boolean, ctrlPath: string = ''): Promise<string> {
    if (vin.length === 0) {
      throw new BydError('no_vin', EP_REMOTE_CONTROL, '未识别到车辆 VIN，无法控车');
    }
    // 1) 唤醒（失败不阻塞，只影响成功率）
    await this.awake(vin, false);
    // 2) PIN 校验（needPin=false 的指令跳过，如闪灯/寻车）
    // ★ v31 防烧次数护栏：needPin 指令且 PIN 为空 → **本地直接拒绝，不发任何
    //   请求**——云端 verifyControlPassword/remoteControl 对错误 PIN 有当日次数
    //   限制（2026-10-09 实测："密码错误，您今天还有3次机会"），空 PIN 裸下发
    //   既注定失败又白白消耗次数。让用户先去设置页填对 PIN。
    if (pin.length === 0) {
      Logger.add('[云] ' + cloudCmd + ' 需要控车密码但未设置 → 本地拒绝（不消耗云端尝试次数）');
      throw new BydError('no_pin', EP_REMOTE_CONTROL,
        '未设置控车密码：请到「设置 → 账号」填写控车密码（官方 App 远程控车时输入的 6 位数字）');
    }
    // ★ v47：PIN 校验（verifyControlPassword 单独的云端调用）只对**安全类指令**
    //   （needConfirm=true：解锁/锁车/启动/熄火/尾箱）做 —— commandPwd 本身是
    //   协议必填（下面 1472 行所有指令都带），但校验调用不必每条都发；
    //   闪灯/寻车/空调这类此前 pin 恒为空、在这里必被 no_pin 拒绝 —— 修正后
    //   用户设了 PIN 它们就真正可用了（commandPwd 正确携带）。
    // ★★ 2026-10-17 17:3x（用户：「网络繁忙」，真机日志 17:21:30 / 17:23:33 实锤）：
    //   remoteControl 通道的**所有**指令都要求先有 PIN 校验会话态 —— 官方云对
    //   没校验过 PIN 就直发的 remoteControl 一律回 `code=2 网络繁忙`（本文件
    //   1489 行注释早有预言，但 v47 只给 needConfirm 指令补了校验）⇒ 闪灯/
    //   寻车/空调/关窗这类 needPin=false 的指令**稳定复现 code=2**（三次全败，
    //   而车况查询同时段正常 —— 排除限流，是缺会话态）。
    //   verifyControlPassword 是纯校验、无副作用，统一前置是安全的（安卓
    //   BydCar.sendCommand 也是全指令先 verifyPin）。
    // ★ 2026-10-17 复核：对齐安卓 pinVerifiedRecently —— 10 分钟内校验过同一
    //   PIN 就跳过（verify=cached），不再重复打校验接口。
    const pwdHash: string = WatchCipher.md5Hex(BydAccount.normalizeAsciiFullWidth(pin.trim()));
    if (this.pinVerifiedRecently(vin, pwdHash)) {
      Logger.add('[云] PIN 10 分钟内已校验通过（免校验缓存）→ 跳过重复校验');
    } else {
      await this.verifyControlPin(vin, pin);
    }
    // 3) 下发（只发一次）
    const serial: string = BydAccount.newSerial();
    const inner: PyMap = this.buildCnInnerBase(Date.now(), vin, serial, this.randomHex());
    // ★ 与 verifyControlPin 完全同口径：trim → 全角归一化 → md5
    inner.set('commandPwd', WatchCipher.md5Hex(BydAccount.normalizeAsciiFullWidth(pin.trim())));
    inner.set('commandType', cloudCmd);
    // ⚠ functionNo 不是所有指令都能带：安卓明确记录「开空调带 functionNo 会被云回 code=2」，
    //   所以只在该指令表里配了值时才带上。
    if (functionNo.length > 0) {
      inner.set('functionNo', functionNo);
    }
    // ★ v47 空调参数（OPENAIR/BOOKINGAIR）：controlParamsMap = 紧凑 JSON **字符串**
    //   （键必须字母序）——照安卓 `inner["controlParamsMap"] = BydJson.compact(params.toSortedMap())`。
    //   插入位置也对齐安卓：functionNo 之后、固定三项之前。
    if (BydAccount.pendingControlParams.length > 0) {
      inner.set('controlParamsMap', BydAccount.pendingControlParams);
      Logger.add('[云] 携带 controlParamsMap：' + BydAccount.pendingControlParams);
      BydAccount.pendingControlParams = '';
    }
    // 固定三项（安卓 BydCar.CONTROL_EXTRA）—— 少任何一项官方云都会拒。
    inner.set('source', 'app');
    inner.set('tboxVersion', '3');
    inner.set('asyncControl', '1');
    const accepted: string = await this.postTokenJson(
      ctrlPath.length > 0 ? ctrlPath : EP_REMOTE_CONTROL, inner, true); // 控车链路：默认身份起步
    // 4) 轮询终态（仅安全类指令；受理已成功时轮询失败不算失败）
    if (!needConfirm) {
      return accepted;
    }
    // ★ v37：已确认该端点对本车 404 → 不再白等，直接以「受理」返回
    //   （回执层会如实报"已下发 · 未能核对"，绝不谎报成功）
    if (this.remoteResultUnavailable) {
      Logger.add('[云] 跳过控车结果轮询（该端点已确认404不可用）');
      return accepted;
    }
    const final: string = await this.pollControlResult(vin, serial, 4, 1500);
    return final.length > 0 ? final : accepted;
  }

  // ── 空调（照安卓 BydCar.fetchHvac）────────────────────────────────────

  /**
   * ★ v47 构造空调 controlParamsMap（照安卓 BydCar.acParams 逐字段对齐）：
   *
   *   mainSettingTemp / copilotSettingTemp = 温度档位 = round(℃) − 16，范围 1~17
   *     （17℃→1 档，21℃→5 档，33℃→17 档；默认 21℃ = 5 档）
   *   cycleMode   = 2 默认（内外循环；1/2 可覆盖）
   *   remoteMode  = 4 直接开（OPENAIR）/ 1 预约（BOOKINGAIR）
   *   timeSpan    = 运行分钟数，1~60（默认 20）
   *   bookingTime = 预约开始的**秒级时间戳**（仅 BOOKINGAIR，>0 时带上）
   *
   * 返回**紧凑 JSON 字符串**，键必须字母序：
   *   bookingTime < copilotSettingTemp < cycleMode < mainSettingTemp < remoteMode < timeSpan
   * （安卓 `params.toSortedMap()` 的顺序 —— 官方云按此校验，顺序错会判报文非法。）
   */
  static buildAcParamsJson(tempC: number, minutes: number, remoteMode: number,
                           cycleMode: number, bookingTimeSec: number): string {
    const t: number = Math.min(33, Math.max(17, Math.round(tempC)));
    const scale: number = Math.min(17, Math.max(1, t - 16));
    const m: number = Math.min(60, Math.max(1, Math.round(minutes)));
    const cyc: number = (cycleMode === 1 || cycleMode === 2) ? cycleMode : 2;
    let s: string = '{"copilotSettingTemp":' + scale + ',"cycleMode":' + cyc
      + ',"mainSettingTemp":' + scale
      + ',"remoteMode":' + remoteMode + ',"timeSpan":' + m + '}';
    if (bookingTimeSec > 0) {
      s = '{"bookingTime":' + bookingTimeSec + ',' + s.substring(1);
    }
    return s;
  }

  /**
   * ★ 空调/座舱状态 —— **realtime 接口不推空调**，必须单独打 `/control/rc/getStatusNow`。
   *
   * 失败返回空串（不抛），空调取不到不影响电量/车门等主体车况
   * （照安卓 `runCatching { fetchHvac }.getOrNull()` 的容错口径）。
   */
  async fetchHvac(vin: string): Promise<string> {
    try {
      const inner: PyMap = this.buildCnInnerBase(Date.now(), vin, BydAccount.newSerial(), this.randomHex());
      const txt: string = await this.postTokenJson(EP_STATUS_NOW, inner);
      // 只记长度与温度三字段，别长期打全量报文（含 VIN 等敏感信息）
      Logger.add('[云] getStatusNow 报文长度=' + txt.length);
      return txt;
    } catch (e) {
      Logger.add('[云] 空调状态查询失败（不影响主体车况）：' + (e as Error).message);
      return '';
    }
  }

  /**
   * ★ 一次性取全车况：realtime（主体）+ getStatusNow（空调）+ 必要时唤醒车机。
   *
   * 为什么不拆成两次调用给 UI：休眠车首轮必是空壳，安卓的做法是
   * **「首轮无数据 → 唤醒 → 再取一次」**，这个编排必须整体放在通道层，
   * 否则 UI 每加一个入口就得重写一遍这套编排（安卓当年就踩过这个坑）。
   *
   * @return realtime 报文原文（空调部分以EP_STATUS_NOW_PREFIX 打头，便于上层一次JSON.parse）
   */
  async fetchStatus(vin: string, isManual: boolean): Promise<{ realtime: string; hvac: string; woke: string }> {
    // ★ 2026-10-17 性能修复（用户：「云端数据查询慢」）：
    //   旧实现是**串行**——realtime(可能轮询 10×1.5s) → 唤醒+等 3s → realtime →
    //   getStatusNow → 车辆列表，冷启最坏要 4 个往返 20 秒以上，界面只能干等。
    //   ① 车辆列表只用于车型/车牌展示（内部 1 小时缓存）→ 不再阻塞车况返回；
    //   ② ★ 2026-10-17 限流修复（用户：「远程空调失败 / 充电状态与云端不一致」）：
    //      空调查询**改成 realtime 拿到真数据后再拉**。旧实现两路并行，一次刷新
    //      就是 2 个请求（首页轮询 + 守护 + 探针并发时同一秒 4 个）—— 真机日志里
    //      「成对出现的 224」正是这么来的。realtime 都被限流/空壳时 getStatusNow
    //      必然同样被拒，白打一个请求还把风控窗口撞得更长。
    let realtime: string = await this.fetchRealtime(vin);
    let woke: string = '';
    if (!this.isReadyText(realtime)) {
      // 首轮没真数据 —— 车可能在休眠。唤醒后再来一次（5 分钟节流）。
      woke = await this.awake(vin, isManual);
      Logger.add('[云] 车况首轮是空壳 → 唤醒车机：' + woke);
      await BydAccount.sleep(2500);
      realtime = await this.fetchRealtime(vin);
    }
    // 只有主体车况真有数据时才查空调 —— 拿不到主体就别再往云端多打一个请求。
    const hvac: string = this.isReadyText(realtime) ? await this.fetchHvac(vin) : '';
    // 车型名/车牌顺手刷一次（内部有 1 小时缓存）；**不 await** —— 它不该拖慢车况。
    this.refreshVehicleInfo(vin).catch((e: Error): string => {
      Logger.add('[云] 车辆列表后台刷新失败：' + e.message);
      return '';
    });
    return { realtime: realtime, hvac: hvac, woke: woke };
  }

  /** realtime 报文是不是「真有数据」（把静态 isRealtimeReady包一层给字符串用）。 */
  private isReadyText(text: string): boolean {
    if (text.length === 0) return false;
    let obj: Object | null = null;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      obj = null;
    }
    return BydAccount.isRealtimeReady(obj);
  }

  /** 本端 serial：32 位大写 hex（照安卓 BydCar.newSerial 的 UUID 去横线大写）。 */
  private static newSerial(): string {
    let s: string = '';
    for (let i = 0; i < 16; i++) {
      s += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
    }
    return s.toUpperCase();
  }

  /** 从响应里取 requestSerial（顶层或 data 层）。 */
  private static pickSerial(o: Object | null): string {
    if (o === null) return '';
    const dObj: Object | null = BydAccount.jsonObj(o, 'data');
    if (dObj !== null) {
      const s1: string = BydAccount.jsonStr(dObj, 'requestSerial');
      if (s1.length > 0) return s1;
    }
    return BydAccount.jsonStr(o, 'requestSerial');
  }

  /**
   * ★ 这一帧车况是不是「真有数据」（照安卓 BydCar.isReadyRaw）。
   * 云端在车机还没把数推上去时会回一个**114 个字段全 0、onlineState=-1、时间戳 1970**
   * 的空壳；不判一下就会把它当成功返回，界面显示满屏 0。
   */
  private static isRealtimeReady(o: Object | null): boolean {
    if (o === null) return false;
    const dObj: Object | null = BydAccount.jsonObj(o, 'data');
    const d: Object = dObj !== null ? dObj : o;
    const m: Map<string, Object> | null = BydAccount.jsonGetCached(d);
    if (m === null || m.size === 0) return false;
    if (BydAccount.numOf(m, ['onlineState']) === 2) return false; // 2 = 车机离线
    const tires: string[] = ['leftFrontTirepressure', 'rightFrontTirepressure',
      'leftRearTirepressure', 'rightRearTirepressure'];
    for (const k of tires) {
      if (BydAccount.numOf(m, [k]) > 0) return true;
    }
    if (BydAccount.numOf(m, ['time']) > 0) return true;
    if (BydAccount.numOf(m, ['enduranceMileage']) > 0) return true;
    return false;
  }

  /** 取第一个能解析成数字的键值，缺失/非数返回 0（照安卓 num()）。 */
  private static numOf(m: Map<string, Object>, keys: string[]): number {
    for (const k of keys) {
      const v: Object | undefined = m.get(k);
      if (v === undefined || v === null) continue;
      if (typeof v === 'number') return v as number;
      if (typeof v === 'string') {
        const n: number = Number((v as string).trim());
        if (!isNaN(n)) return n;
      }
    }
    return 0;
  }

  private static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  /** 公开延时（控车轮询要用，同类里其它方法调用得到）。 */
  static sleepMs(ms: number): Promise<void> {
    return BydAccount.sleep(ms);
  }

  // ── 工具：JSON 读取（ArkTS 严格模式无动态索引，统一走这些）─────────────

  private static jsonStr(o: Object, key: string, def: string = ''): string {
    const v: Object = BydAccount.jsonGet(o, key);
    if (v === null || v === undefined) return def;
    if (typeof v === 'string') return v as string;
    if (typeof v === 'number') return '' + v;
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    return def;
  }

  /**
   * ★ v36：从一段 JSON **文本**取字符串字段（解析失败返回 ''，绝不抛）。
   * 供 pollControlResult 读 message/msg 用。
   */
  private static jsonStrFromText(jsonText: string, key: string): string {
    if (jsonText.length === 0) return '';
    try {
      return BydAccount.jsonStr(JSON.parse(jsonText) as Object, key);
    } catch (e) {
      return '';
    }
  }

  /**
   * ★ v36：从一段 JSON **文本**取数值字段（照安卓 numOrNull）。
   *
   * ⚠ 缺失 / 非数值一律返回 **null**，绝不能用 0 兜底 ——
   *   0 是合法的 controlState=PENDING（照安卓 BydCar.numOrNull 注释）。
   */
  private static jsonNum(jsonText: string, key: string): number | null {
    if (jsonText.length === 0) return null;
    try {
      const v: Object = BydAccount.jsonGet(JSON.parse(jsonText) as Object, key);
      if (v === null || v === undefined) return null;
      if (typeof v === 'number') return v as number;
      if (typeof v === 'string') {
        const t: string = (v as string).trim();
        if (t.length === 0) return null;
        const n: number = Number(t);
        return isNaN(n) ? null : n;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  private static jsonObj(o: Object, key: string): Object | null {
    const v: Object = BydAccount.jsonGet(o, key);
    return (v !== null && typeof v === 'object') ? v : null;
  }

  private static jsonGet(o: Object | null, key: string): Object | null {
    if (o === null || o === undefined) return null;
    // ArkTS：JSON.parse 返回对象，用 JSON.stringify 再解析的技巧不必要；
    // 直接用 Object 索引在严格模式受限，这里用反射式的小helper。
    return BydAccount.reflectGet(o, key);
  }

  private static reflectGet(o: Object, key: string): Object | null {
    // ArkTS 严格模式禁止 Record 与动态索引。JSON.parse 结果统一先过
    // objectToMap() 转成 Map<string,Object> 缓存，再按键取值（见 jsonGetCached）。
    const m: Map<string, Object> | null = BydAccount.jsonGetCached(o);
    if (m === null) return null;
    const v: Object | undefined = m.get(key);
    return v === undefined ? null : v;
  }

  /** JSON 对象 → Map 的一次性缓存（ArkTS 严格模式无动态索引）。 */
  private static objMapCache: Map<Object, Map<string, Object>> = new Map<Object, Map<string, Object>>();

  private static jsonGetCached(o: Object): Map<string, Object> | null {
    if (o === null || o === undefined || typeof o !== 'object') return null;
    const cached: Map<string, Object> | undefined = BydAccount.objMapCache.get(o);
    if (cached !== undefined) return cached;
    const m: Map<string, Object> = new Map<string, Object>();
    // ArkTS 严格模式：JSON.parse 的返回值是 JSON 类型，可安全索引访问
    const j: JSON = JSON.parse(JSON.stringify(o)) as JSON;
    const keys: string[] = Object.keys(j);
    for (const k of keys) {
      m.set(k, j[k]);
    }
    // 缓存有上限，避免长轮询累积过多
    if (BydAccount.objMapCache.size > 200) {
      BydAccount.objMapCache.clear();
    }
    BydAccount.objMapCache.set(o, m);
    return m;
  }

  /**
   * 把深层JSON 摊平成 Map<string,string>（键路径拼接），供 code/message/respondData 等快速读取。
   */
  private static flatten(o: Object): Map<string, string> {
    const out: Map<string, string> = new Map<string, string>();
    BydAccount.flattenInto(o, '', out, 0);
    return out;
  }

  private static flattenInto(o: Object | null, prefix: string, out: Map<string, string>, depth: number): void {
    if (o === null || o === undefined || depth > 6) return;
    if (Array.isArray(o)) {
      // 数组：下标作键
      const arr: Object[] = o as Object[];
      for (let i = 0; i < arr.length; i++) {
        BydAccount.flattenInto(arr[i], prefix + '.' + i, out, depth + 1);
      }
      return;
    }
    if (typeof o !== 'object') return;
    const m: Map<string, Object> | null = BydAccount.jsonGetCached(o);
    if (m === null) return;
    m.forEach((v: Object, k: string) => {
      const path: string = prefix.length === 0 ? k : prefix + '.' + k;
      if (v !== null && typeof v === 'object') {
        BydAccount.flattenInto(v, path, out, depth + 1);
      } else {
        let s: string;
        if (v === null || v === undefined) s = '';
        else if (typeof v === 'string') s = v as string;
        else if (typeof v === 'number') s = '' + v;
        else if (typeof v === 'boolean') s = v ? 'true' : 'false';
        else s = '';
        out.set(path, s);
        // 顶层字段再放一份短键（code/message/respondData 直接取）
        if (depth === 0) out.set(k, s);
      }
    });
  }

  /**
   * 注入 HTTP 实现。
   *
   * 默认实现走鸿蒙 `@ohos.net.http`；Node 侧测试时可覆盖为 https 实现。
   * 类型用联合（含 null），ArkTS 严格模式不接受「函数类型 = null」的隐式初始化。
   */
  static httpImpl: ((url: string, body: string, headers: Map<string, string>) => Promise<string>) | null = null;

  /** 取当前 HTTP 实现：优先外部注入，否则用内置的 @ohos.net.http。 */
  private static async doHttp(url: string, body: string, headers: Map<string, string>): Promise<string> {
    const impl = BydAccount.httpImpl;
    if (impl !== null) {
      return impl(url, body, headers);
    }
    return BydAccount.httpOhos(url, body, headers);
  }

  /** 内置实现：@ohos.net.http POST。 */
  private static async httpOhos(url: string, body: string, headers: Map<string, string>): Promise<string> {
    // ⚠ 这里**必须静态导入 http**，不能用 `await import('@kit.NetworkKit')`：
    //   ArkTS 里 kit 动态 import 在运行时返回 undefined → "Cannot read property createHttp of undefined"。
    const httpReq = http.createHttp();
    // ArkTS：header 声明类型是 Object，给对象字面量即可
    const hdr: Object = {
      'Content-Type': 'application/json; charset=UTF-8',
    };
    headers.forEach((v: string, k: string) => {
      // ArkTS 严格模式不支持动态键写入对象字面量，故走 Object 索引
      (hdr as Object)[k] = v;
    });
    try {
      const resp = await httpReq.request(url, {
        method: http.RequestMethod.POST,
        header: hdr,
        extraData: body,
        connectTimeout: 15000,
        readTimeout: 15000,
      });
      if (resp.responseCode !== 200) {
        throw new Error('HTTP ' + resp.responseCode + '：' +
          (typeof resp.result === 'string' ? resp.result.substring(0, 200) : ''));
      }
      return typeof resp.result === 'string' ? resp.result : '';    } finally {
      httpReq.destroy();
    }
  }
}