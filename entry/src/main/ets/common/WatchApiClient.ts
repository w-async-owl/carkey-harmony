import http from '@ohos.net.http';
import { WatchPy, PyMap } from './WatchPy';
import { WatchCipher } from './WatchCipher';
import { WatchChan } from './WatchChan';
import { Logger } from './Logger';

/**
 * WatchApiClient —— 手表通道 HTTP 客户端（逐字移植安卓 WatchApiClient.kt，已实测可用）。
 *
 * 域名 https://dilinkwatchapp-cn.byd.auto/
 *   createQrCode          watch/watchApp/login/watchLogin/createQrCode
 *   getServerCurrentTime  watch/watchApp/login/watchLogin/getServerCurrentTime
 *   getQRCodeStatus       watch/watchApp/login/watchLogin/getQRCodeStatus
 *   getToken              watch/watchApp/login/watchLogin/getToken
 *   getVehicleInfo        watch/watchApp/login/watchLogin/getVehicleInfo
 *   getWatchBlueInfo      watch/discern/bluetooth/getWatchBlueInfo   ← 拿 dk
 *
 * 传输层：
 *   请求体 {"request": ct.b(body_json)}；请求头 Content-Type / X-Request-id / User-Agent，无 cookie
 *   响应 jc.b()：code 为空则 ct.c(respondData) 解外层，取内层 respondData，再 AES 解一次
 *   解密 key：登录前三步 → watchImei；登录后 → encryToken
 *
 * ★ 全部直连**比亚迪官方服务器**，不经过任何第三方云端。
 */
export class WatchApiError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'WatchApiError';
  }
}

const BASE: string = 'https://dilinkwatchapp-cn.byd.auto/';
const P_CREATE_QR: string = 'watch/watchApp/login/watchLogin/createQrCode';
const P_TIME: string = 'watch/watchApp/login/watchLogin/getServerCurrentTime';
const P_QR_STATUS: string = 'watch/watchApp/login/watchLogin/getQRCodeStatus';
const P_TOKEN: string = 'watch/watchApp/login/watchLogin/getToken';
const P_VEHICLE: string = 'watch/watchApp/login/watchLogin/getVehicleInfo';
const P_BLUE: string = 'watch/discern/bluetooth/getWatchBlueInfo';
// ★ 2026-10-17（用户「扫码一次全打通」）：补齐安卓 WatchApiClient 的云控/车况端点。
//   扫码会话（encryToken）即可直调，**无需账号密码登录**。
const P_STATUS_NOW: string = 'watch/control/rc/getStatusNow';
const P_AWAKE: string = 'watch/control/rc/remoteAwakeRequest';
const P_CONTROL: string = 'watch/control/rc/remoteControl';
const P_CONTROL_RESULT: string = 'watch/control/rc/remoteControlResult';
const P_RT_REQ: string = 'watch/vehicleInfo/vehicle/vehicleRealTimeRequest';
const P_RT_RES: string = 'watch/vehicleInfo/vehicle/vehicleRealTimeResult';
const WATCH_APP_VERSION: string = '470';
const WATCH_OS: string = 'ANDROID';

/** 简易 JSON 取值（ArkTS 严格模式禁动态索引/any）。 */
export class J {
  private map: Map<string, string> = new Map<string, string>();
  private raw: string;

  constructor(raw: string) {
    this.raw = raw;
    let m: Map<string, string> = new Map<string, string>();
    JSON.parse(raw, (key: string, value: Object) => {
      if (key !== '' && value !== null) {
        if (typeof value === 'string') {
          m.set(key, value as string);
        } else if (typeof value === 'number' || typeof value === 'boolean') {
          m.set(key, String(value));
        } else {
          // 嵌套对象/数组 → 保留其 JSON 文本
          m.set(key, JSON.stringify(value));
        }
      }
      return value;
    });
    this.map = m;
  }

  static parse(raw: string): J {
    return new J(raw);
  }

  str(key: string): string {
    let v: string | undefined = this.map.get(key);
    return v === undefined ? '' : v;
  }

  has(key: string): boolean {
    return this.map.get(key) !== undefined;
  }

  /** 全部字段（供 unwrap 合并内层用）。 */
  all(): Map<string, string> {
    return this.map;
  }

  /** 还原成 JSON 文本（供字段深搜用）。 */
  text(): string {
    let parts: string[] = [];
    this.map.forEach((v: string, k: string) => {
      parts.push(WatchPy.quote(k) + ': ' + WatchPy.quote(v));
    });
    return '{' + parts.join(', ') + '}';
  }
}

export class WatchApiClient {
  // ── 会话态 ──
  watchImei: string;
  watchModel: string = 'WATCH';
  watchBrand: string = 'byd';
  watchName: string = 'WATCH';
  timeBase: number = 0;
  signToken: string = '';
  encryToken: string = '';
  appChannel: string = '';
  identifier: string = '';
  identifierType: string = '';
  objective: string = '';
  vehicleBrand: string = '';
  appVersion: string = WATCH_APP_VERSION;
  /** ★ 实测：登录后 softType 必须是 "0"（空串会 code=273）。 */
  softType: string = '0';
  terminalType: string = '';
  /** ★ 云控口令：getToken 时云端随会话下发（安卓 passWord）。watch 通道控车的
   *  commandPwd 就是它 —— 不需要用户输 PIN。缺它 ⇒ 请重新扫码授权一次。 */
  passWord: string = '';
  /** 实时车况能力标记（vehicleRealTimeResult 的 support 参数用）。 */
  support: string = '';
  verbose: boolean = true;

  constructor(watchImei: string) {
    this.watchImei = (watchImei && watchImei.length > 0) ? watchImei : WatchApiClient.newWatchImei();
  }

  /** 对齐 zd.b()：32 个随机字节 → Base64。不是真机 IMEI。 */
  static newWatchImei(): string {
    let b: Uint8Array = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      b[i] = Math.floor(Math.random() * 256);
    }
    return WatchPy.b64Encode(b);
  }

  private log(s: string): void {
    if (this.verbose) {
      Logger.add('[手表] ' + s);
    }
  }

  private reqTs(): string {
    return '' + (this.timeBase + Date.now());
  }

  // ───────────────────────── 底层 HTTP ─────────────────────────

  private async post(path: string, bodyJson: string, serviceTime: string): Promise<string> {
    let inner: string = WatchChan.b(bodyJson, 'F', null, serviceTime);
    let outer: string = WatchPy.mapToJson(WatchPy.one('request', inner));
    let req: http.HttpRequest = http.createHttp();
    try {
      let r: http.HttpResponse = await req.request(BASE + path, {
        method: http.RequestMethod.POST,
        header: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Request-id': 'android-' + WatchApiClient.newUuid(),
          'User-Agent': 'okhttp/4.9.1'
        },
        extraData: outer,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 25000,
        readTimeout: 25000
      });
      let text: string = (r.result && typeof r.result === 'string') ? r.result as string : JSON.stringify(r.result);
      this.log('[<- ' + path.substring(path.lastIndexOf('/') + 1) + '] HTTP ' + r.responseCode + ' ' + text.substring(0, 200));
      return text;
    } finally {
      req.destroy();
    }
  }

  static newUuid(): string {
    let hex: string = '0123456789abcdef';
    let s: string = '';
    for (let i = 0; i < 36; i++) {
      if (i === 8 || i === 13 || i === 18 || i === 23) {
        s += '-';
      } else if (i === 14) {
        s += '4';
      } else if (i === 19) {
        s += hex.charAt(8 + Math.floor(Math.random() * 4));
      } else {
        s += hex.charAt(Math.floor(Math.random() * 16));
      }
    }
    return s;
  }

  /** 对齐 jc.b()：code 为空时 ct.c(respondData) 解外层，取内层 respondData/response。 */
  private unwrap(raw: string): J {
    let res: J;
    try {
      res = J.parse((raw && raw.trim().length > 0) ? raw : '{}');
    } catch (e) {
      return WatchApiClient.badJson(raw);
    }
    let code: string = res.str('code');
    let rdOuter: string = WatchApiClient.firstStr(res, ['respondData', 'response']);
    if (code.length > 0 || rdOuter.length === 0) {
      return res;
    }
    let innerTxt: string;
    try {
      innerTxt = WatchChan.c(rdOuter);
    } catch (e) {
      this.log('解外层失败：' + (e as Error).message);
      return res;
    }
    if (innerTxt.length === 0) {
      return res;
    }
    let inner: J;
    try {
      inner = J.parse(innerTxt);
    } catch (e) {
      return res;
    }
    let rdIn: string = WatchApiClient.firstStr(inner, ['respondData', 'response']);
    // 把内层字段平铺到外层视图
    let merged: Map<string, string> = new Map<string, string>();
    res.all().forEach((v: string, k: string) => merged.set(k, v));
    inner.all().forEach((v: string, k: string) => merged.set(k, v));
    if (rdIn.length > 0) {
      merged.set('respondData', rdIn);
    }
    return WatchApiClient.ofMap(merged);
  }

  static badJson(raw: string): J {
    let m: Map<string, string> = new Map<string, string>();
    m.set('code', 'bad_json');
    m.set('message', raw.substring(0, 300));
    return WatchApiClient.ofMap(m);
  }

  static ofMap(m: Map<string, string>): J {
    let parts: string[] = [];
    m.forEach((v: string, k: string) => {
      parts.push(WatchPy.quote(k) + ': ' + WatchPy.quote(v));
    });
    return new J('{' + parts.join(', ') + '}');
  }

  static firstStr(o: J, keys: string[]): string {
    for (let i = 0; i < keys.length; i++) {
      if (!o.has(keys[i])) {
        continue;
      }
      let v: string = o.str(keys[i]);
      if (v.length > 0) {
        return v;
      }
    }
    return '';
  }

  /** 解出业务 JSON。失败抛 WatchApiError。 */
  private business(raw: string, aesKey: string): J {
    let res: J = this.unwrap(raw);
    let code: string = res.str('code');
    if (code.length > 0 && code !== '0') {
      throw new WatchApiError('code=' + code + ' message=' + res.str('message'));
    }
    let rd: string = WatchApiClient.firstStr(res, ['respondData']);
    if (rd.length === 0) {
      return new J('{}');
    }
    let plain: string = WatchCipher.aes256CbcDecryptBase64Key(rd, aesKey);
    try {
      return J.parse(plain);
    } catch (e) {
      let m: Map<string, string> = new Map<string, string>();
      m.set('_raw', plain);
      return WatchApiClient.ofMap(m);
    }
  }

  // ───────────────────────── body 组装 ─────────────────────────

  private bodyWatchInfo(extra: PyMap | null): string {
    let tm: PyMap = WatchPy.map();
    tm.set('watchImei', this.watchImei);
    tm.set('watchModel', this.watchModel);
    tm.set('watchBrand', this.watchBrand);
    tm.set('watchName', this.watchName);
    tm.set('reqTimestamp', this.reqTs());
    tm.set('watchAppVersion', WATCH_APP_VERSION);
    tm.set('watchOs', WATCH_OS);
    if (extra !== null) {
      extra.forEach((v: string, k: string) => tm.set(k, v));
    }
    tm.set('sign', WatchCipher.buildWatchSign(tm, this.watchImei));
    return WatchPy.mapToJson(tm);
  }

  private bodyParams(innerMap: PyMap, encKey: string, signKey: string,
    withIdentity: boolean, withAppChannel: boolean): string {
    let encryData: string = WatchCipher.aes256CbcEncryptBase64Key(WatchPy.mapToJson(innerMap), encKey);
    let ts: string = this.reqTs();
    let body: PyMap = WatchPy.map();
    body.set('encryData', encryData);
    body.set('reqTimestamp', ts);
    body.set('watchImei', this.watchImei);

    let signMap: PyMap = WatchPy.map();
    innerMap.forEach((v: string, k: string) => signMap.set(k, v));
    signMap.set('watchImei', this.watchImei);
    signMap.set('reqTimestamp', ts);
    if (withIdentity) {
      signMap.set('identifierType', this.identifierType);
      signMap.set('objective', this.objective);
      signMap.set('identifier', this.identifier);
      signMap.set('appChannel', this.appChannel);
      signMap.set('vehicleBrand', this.vehicleBrand);
    } else if (withAppChannel) {
      signMap.set('appChannel', this.appChannel);
    }
    body.set('sign', WatchCipher.buildWatchSign(signMap, signKey));

    // 对齐安卓外层追加（bodyParams 行 171-176）：null 一律跳过——还原会话时
    // 空串会被转成 null ⇒ 安卓外层**不发空字段**（如 identifierType=""）。
    if (withIdentity) {
      if (this.identifier.length > 0) body.set('identifier', this.identifier);
      if (this.identifierType.length > 0) body.set('identifierType', this.identifierType);
      if (this.objective.length > 0) body.set('objective', this.objective);
      if (this.vehicleBrand.length > 0) body.set('vehicleBrand', this.vehicleBrand);
      if (this.appChannel.length > 0) body.set('appChannel', this.appChannel);
    } else if (withAppChannel && this.appChannel.length > 0) {
      body.set('appChannel', this.appChannel);
    }
    return WatchPy.mapToJson(body);
  }

  private bodyLoginParams(): string {
    let inner: PyMap = WatchPy.map();
    inner.set('appVersion', this.appVersion);
    inner.set('softType', this.softType);
    if (this.terminalType.trim().length > 0) {
      inner.set('terminalType', this.terminalType);
    }
    let key: string = this.signToken.length > 0 ? this.signToken : this.watchImei;
    let enc: string = this.encryToken.length > 0 ? this.encryToken : '';
    return this.bodyParams(inner, enc, key, true, true);
  }

  // ───────────────────────── ① 校时 ─────────────────────────

  async serverTime(): Promise<J | null> {
    let extra: PyMap = WatchPy.map();
    extra.set('objective', '');
    extra.set('identifier', '');
    let body: string = this.bodyWatchInfo(extra);
    let raw: string = await this.post(P_TIME, body, '');
    let res: J = this.unwrap(raw);
    let rd: string = WatchApiClient.firstStr(res, ['respondData']);
    if (rd.length === 0) {
      return null;
    }
    let obj: J = J.parse(WatchCipher.aes256CbcDecryptBase64Key(rd, this.watchImei));
    let serverTime: number = parseInt(obj.str('serverTime').length > 0 ? obj.str('serverTime') : '0');
    let timeSpan: number = parseInt(obj.str('timeSpan').length > 0 ? obj.str('timeSpan') : '0');
    if (isNaN(serverTime)) serverTime = 0;
    if (isNaN(timeSpan)) timeSpan = 0;
    if (serverTime !== 0) {
      let diff: number = serverTime - Date.now();
      if (Math.abs(diff) <= timeSpan) {
        diff = 0;
      }
      this.timeBase = diff;
    }
    this.log('校时 serverTime=' + serverTime + ' timeSpan=' + timeSpan + ' offset=' + this.timeBase + 'ms');
    return obj;
  }

  // ───────────────────────── ② 扫码三步 ─────────────────────────

  /** 生成二维码，返回业务 JSON（含 uuid / qrCode）。★ uuid 由服务器签发。 */
  async createQrCode(): Promise<J> {
    let body: string = this.bodyWatchInfo(null);
    let raw: string = await this.post(P_CREATE_QR, body, '');
    return this.business(raw, this.watchImei);
  }

  /** 轮询扫码状态（登录成功后含 appChannel / codeStatus）。 */
  async qrCodeStatus(qrUuid: string): Promise<J> {
    let inner: PyMap = WatchPy.map();
    inner.set('uuid', qrUuid);
    let body: string = this.bodyParams(inner, this.watchImei, this.watchImei, false, false);
    let st: J = this.business(await this.post(P_QR_STATUS, body, ''), this.watchImei);
    let ch: string = st.str('appChannel');
    if (ch.length > 0) {
      this.appChannel = ch;
    }
    return st;
  }

  /** 用 uuid 换 Token（内部自动填充 signToken/encryToken 等）。 */
  async getToken(qrUuid: string): Promise<J> {
    let inner: PyMap = WatchPy.map();
    inner.set('uuid', qrUuid);
    let body: string = this.bodyParams(inner, this.watchImei, this.watchImei, false, true);
    let info: J = this.business(await this.post(P_TOKEN, body, ''), this.watchImei);
    this.absorb(info);
    return info;
  }

  /** 吸收 getToken 返回的会话字段（空值不覆盖）。 */
  private absorb(info: J): void {
    let pairs: string[] = ['signToken', 'encryToken', 'appChannel', 'identifier', 'identifierType',
      'objective', 'vehicleBrand', 'appVersion', 'softType', 'terminalType', 'passWord', 'support'];
    let fields: string[] = ['signToken', 'encryToken', 'appChannel', 'identifier', 'identifierType',
      'objective', 'vehicleBrand', 'appVersion', 'softType', 'terminalType', 'passWord', 'support'];
    for (let i = 0; i < pairs.length; i++) {
      let v: string = info.str(pairs[i]);
      if (v.length === 0) {
        continue;
      }
      if (fields[i] === 'signToken') this.signToken = v;
      else if (fields[i] === 'encryToken') this.encryToken = v;
      else if (fields[i] === 'appChannel') this.appChannel = v;
      else if (fields[i] === 'identifier') this.identifier = v;
      else if (fields[i] === 'identifierType') this.identifierType = v;
      else if (fields[i] === 'objective') this.objective = v;
      else if (fields[i] === 'vehicleBrand') this.vehicleBrand = v;
      else if (fields[i] === 'appVersion') this.appVersion = v;
      else if (fields[i] === 'softType') this.softType = v;
      else if (fields[i] === 'terminalType') this.terminalType = v;
      else if (fields[i] === 'passWord') this.passWord = v;
      else if (fields[i] === 'support') this.support = v;
    }
  }

  // ───────────────────────── ③ 登录后两步 ─────────────────────────

  private requireToken(): void {
    if (this.encryToken.length === 0) {
      throw new WatchApiError('缺 encryToken：请先 getToken()');
    }
  }

  /**
   * ★ 对齐安卓 loginBody：业务请求体 = bodyParams(inner, encryToken,
   *   signToken||watchImei, bl=true, bl2=true)。
   *   ★★ 安卓 loginBody 与 bodyLoginParams 都走 bodyParams$default(n=16) ⇒
   *   bl2 被 n&0x10 置回 **true** —— appChannel 必须进签名与报文，
   *   缺了就是 code=-1「公共参数缺少或者错误」（真机实锤）。
   */
  private loginBody(inner: PyMap): string {
    let enc: string = this.encryToken.length > 0 ? this.encryToken : '';
    let key: string = this.signToken.length > 0 ? this.signToken : this.watchImei;
    return this.bodyParams(inner, enc, key, true, true);
  }

  /** 车况快照（watch 通道的「 getStatusNow」，含空调/温度等座舱键）。 */
  async statusNow(vin: string): Promise<J> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    return this.business(await this.post(P_STATUS_NOW, this.loginBody(inner), ''),
      this.encryToken);
  }

  /** 唤醒车机（车联网休眠时先打一发，失败不阻断控车）。 */
  async remoteAwake(vin: string): Promise<J> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    return this.business(await this.post(P_AWAKE, this.loginBody(inner), ''),
      this.encryToken);
  }

  /** 触发车端上报实时车况；响应里带 requestSerial（控车流水号，缓存 10 分钟复用）。 */
  async vehicleRealTimeRequest(vin: string, energyType: string, version: string,
    tboxVersion: string): Promise<J> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    inner.set('energyType', energyType);
    inner.set('version', version);
    inner.set('tboxVersion', tboxVersion);
    let body: string = this.loginBody(inner);
    return this.business(await this.post(P_RT_REQ, body, ''), this.encryToken);
  }

  /** 拉实时车况结果（配合 vehicleRealTimeRequest 的 requestSerial）。 */
  async vehicleRealTimeResult(vin: string, energyType: string, tboxVersion: string,
    requestSerial: string, version: string, support: string): Promise<J> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    inner.set('energyType', energyType);
    inner.set('tboxVersion', tboxVersion);
    inner.set('requestSerial', requestSerial);
    inner.set('version', version);
    inner.set('support', support);
    return this.business(await this.post(P_RT_RES, this.loginBody(inner), ''),
      this.encryToken);
  }

  /**
   * ★★ 云端控车下发（watch 通道）。
   * commandPwd = getToken 下发的 passWord（不是用户 PIN）。
   * source 固定 'watch'（对齐安卓）；deviceType 缺省 '0'。
   */
  async remoteControl(vin: string, tboxVersion: string, requestSerial: string, autoType: string,
    commandPwd: string, commandType: string, controlParamsMap: string, version: string,
    deviceType: string): Promise<J> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    inner.set('tboxVersion', tboxVersion);
    inner.set('requestSerial', requestSerial);
    inner.set('autoType', autoType);
    inner.set('commandPwd', commandPwd);
    inner.set('commandType', commandType);
    inner.set('controlParamsMap', controlParamsMap);
    inner.set('source', 'watch');
    inner.set('version', version);
    inner.set('deviceType', deviceType);
    return this.business(await this.post(P_CONTROL, this.loginBody(inner), ''),
      this.encryToken);
  }

  /**
   * 控车回执轮询（明文）。车端确认 = 明文含 "res":2；拒绝 = "res":3；
   * 未回执 = 空串/其它。解密 key = encryToken（对齐安卓）。
   */
  async remoteControlResultPlain(vin: string, tboxVersion: string, requestSerial: string,
    commandType: string, version: string): Promise<string> {
    this.requireToken();
    let inner: PyMap = WatchPy.map();
    inner.set('vin', vin);
    inner.set('tboxVersion', tboxVersion);
    inner.set('requestSerial', requestSerial);
    inner.set('commandType', commandType);
    inner.set('version', version);
    inner.set('source', 'watch');
    inner.set('deviceType', '0');
    let raw: string = await this.post(P_CONTROL_RESULT, this.loginBody(inner), '');
    let res: J = this.unwrap(raw);
    let code: string = res.str('code');
    if (code.length > 0 && code !== '0') {
      throw new WatchApiError('code=' + code + ' message=' + res.str('message'));
    }
    let rd: string = WatchApiClient.firstStr(res, ['respondData']);
    if (rd.length === 0) {
      return '';
    }
    return WatchCipher.aes256CbcDecryptBase64Key(rd, this.encryToken);
  }

  async vehicleInfo(): Promise<J> {
    this.requireToken();
    return this.business(await this.post(P_VEHICLE, this.bodyLoginParams(), ''), this.encryToken);
  }

  /** 同 vehicleInfo，但返回业务 JSON 文本（供字段深搜用）。 */
  async vehicleInfoText(): Promise<string> {
    return this.rawOf(await this.vehicleInfo());
  }

  /** ★★ 拿蓝牙数字钥匙 dk。返回 dk / empowerBluetoothKeyNo / blueToothPassword / vin … */
  async watchBlueInfo(): Promise<J> {
    this.requireToken();
    return this.business(await this.post(P_BLUE, this.bodyLoginParams(), ''), this.encryToken);
  }

  /** 同 watchBlueInfo，但返回业务 JSON 文本。 */
  async watchBlueInfoText(): Promise<string> {
    return this.rawOf(await this.watchBlueInfo());
  }

  /** J → JSON 文本（保留原样，深搜时按文本解析）。 */
  private rawOf(j: J): string {
    return j.text();
  }

  /** 从 J 里取字符串字段（ArkTS 无动态索引的替代）。 */
  static optString(j: J, key: string): string {
    return j.str(key);
  }

  /** 优先从 aText 取（命中键名），否则从 bText 取。 */
  static pick(aText: string, aKeys: string[], bText: string, bKeys: string[]): string {
    for (let i = 0; i < aKeys.length; i++) {
      let v: string = WatchApiDeepFirst(aText, aKeys[i]);
      if (v.length > 0) {
        return v;
      }
    }
    for (let i = 0; i < bKeys.length; i++) {
      let v: string = WatchApiDeepFirst(bText, bKeys[i]);
      if (v.length > 0) {
        return v;
      }
    }
    return '';
  }

  /** 会话 JSON（供托管/静默刷新复用）。 */
  static sessionJson(c: WatchApiClient, s: KeyAuthLike): string {
    let pairs: Array<[string, string]> = [
      ['watch_imei', c.watchImei],
      ['sign_token', c.signToken],
      ['encry_token', c.encryToken],
      ['app_channel', c.appChannel],
      ['identifier', c.identifier],
      ['identifier_type', c.identifierType],
      ['objective', s.vin.length > 0 ? s.vin : c.objective],
      ['vehicle_brand', c.vehicleBrand],
      ['app_version', c.appVersion],
      ['soft_type', c.softType],
      ['terminal_type', c.terminalType],
      ['watch_password', c.passWord],
      ['support', c.support]
    ];
    let parts: string[] = [];
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i][1].length > 0) {
        parts.push(WatchPy.quote(pairs[i][0]) + ': ' + WatchPy.quote(pairs[i][1]));
      }
    }
    return '{' + parts.join(', ') + '}';
  }
}

/** 静默刷新只需 vin 字段，避免循环依赖。 */
interface KeyAuthLike {
  vin: string;
}

/** 在 JSON 文本里按键深搜（对齐安卓 deepStr）。 */
function WatchApiDeepFirst(text: string, key: string): string {
  let out: string = '';
  let hit: boolean = false;
  if (text.length === 0) {
    return out;
  }
  try {
    JSON.parse(text, (k: string, v: Object) => {
      if (!hit && k === key && v !== null) {
        let s: string = String(v);
        // ★ 2026-10-18：去掉 s!=='0' 过滤——identifierType 合法值就是 "0"（对齐安卓 optString）
        if (s.length > 0 && s !== 'null') {
          out = s;
          hit = true;
        }
      }
      return v;
    });
  } catch (e) {
    return '';
  }
  return out;
}
