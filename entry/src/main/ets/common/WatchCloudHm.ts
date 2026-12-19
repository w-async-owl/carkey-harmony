/**
 * WatchCloudHm —— 扫码会话直连云端控车/车况（移植安卓 WatchCloud.kt，2026-10-17）。
 *
 * ★ 核心：**不需要账号密码**。官方 App 扫码授权拿到的会话（encryToken/passWord）
 *   就能直调比亚迪 watch 通道：
 *     statusNow                 车况快照（含空调/温度座舱键）
 *     remoteAwakeRequest        唤醒车机
 *     vehicleRealTimeRequest    触发车端上报（响应带 requestSerial 控车流水号）
 *     remoteControl             云端控车（source=watch，commandPwd=云端下发的 passWord）
 *     remoteControlResult       回执轮询（res=2 车端已确认 / res=3 拒绝）
 *
 * 控车链路（对齐安卓 WatchCloud.command）：
 *   prep(会话+VIN+车辆基础参数) → passWord 校验 → requestSerial（10 分钟缓存）
 *   → remoteAwake（失败不阻断）→ remoteControl → 回执轮询 10 次 × 1.5s。
 */
import { WatchApiClient, WatchApiError, J } from './WatchApiClient';
import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';

const SESSION_KEY: string = 'session';
const VEHBASIC_KEY: string = 'veh_basic';
const SERIAL_TTL_MS: number = 10 * 60 * 1000;
const CTRL_POLL: number = 10;
const CTRL_GAP_MS: number = 1500;
const RT_POLL: number = 6;
const RT_GAP_MS: number = 1200;
/**
 * ★ 2026-12-12 真机定位新增：车况取不到的三处修正（详见 brief / fetchOnce 注释）。
 *  - 首拍探测只给 2 拍：车机醒着时第 1 拍就是真数据，没必要先等满 6 拍（7.2s）才去唤醒。
 *  - 唤醒后给车机 2.5s 起身（照安卓 WatchCloud.AWAKE_SETTLE_MS = 2500）。
 *  - 两次唤醒最小间隔 30s：车机长期离线时别每 15s 叫一次，省电也避风控。
 */
const FAST_POLL: number = 2;
const AWAKE_SETTLE_MS: number = 2500;
const WAKE_GAP_MS: number = 30 * 1000;

/** 一次车况查询结果。 */
export class WatchStatus {
  realtime: string = '';   // vehicleRealTimeResult 明文（主车况）
  hvac: string = '';       // statusNow 明文（空调座舱键，失败为空）
}

/** 车辆基础参数（安卓 VehBasic）：autoType/energyType/tboxVersion/airType。 */
class VehBasic {
  autoType: string = '';
  energyType: string = '0';
  tboxVersion: string = '1';
  airType: string = '';
}

/** 控车结果（对齐安卓 command 的 ack 三态）。 */
export class WatchCtrlResult {
  ack: string = '';        // success / unconfirmed / failed
  detail: string = '';
  ok(): boolean {
    return this.ack === 'success' || this.ack === 'unconfirmed';
  }
}

function deepStr(text: string, key: string): string {
  let out: string = '';
  let hit: boolean = false;
  if (text.length === 0) {
    return out;
  }
  try {
    JSON.parse(text, (k: string, v: Object) => {
      if (!hit && k === key && v !== null) {
        let s: string = String(v);
        // ★ 2026-10-18：去掉 s!=='0' 过滤——identifierType 合法值就是 "0"，
        //   安卓 optString 保留 "0"（只有 null/空串才算缺）。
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

export class WatchCloudHm {
  private static inst: WatchCloudHm | null = null;

  static shared(): WatchCloudHm {
    if (WatchCloudHm.inst === null) {
      WatchCloudHm.inst = new WatchCloudHm();
    }
    return WatchCloudHm.inst;
  }

  private lastSerial: string = '';
  private lastSerialAt: number = 0;
  /** 上次发 remoteAwake 的时刻（节流用，见 WAKE_GAP_MS）。 */
  private wakeAt: number = 0;
  private basic: VehBasic = new VehBasic();
  private basicLoaded: boolean = false;
  private basicTriedAt: number = 0;

  /** 本机是否有可用扫码会话（signToken+encryToken 齐）。 */
  hasSession(): boolean {
    let js: string = Preferences.scanGet(SESSION_KEY);
    if (js.length === 0) {
      return false;
    }
    return deepStr(js, 'sign_token').length > 0 && deepStr(js, 'encry_token').length > 0;
  }

  /** 会话指纹（encryToken+signToken）：变了 = 用户重新扫码成功过。 */
  sessionKey(): string {
    let js: string = Preferences.scanGet(SESSION_KEY);
    return deepStr(js, 'encry_token') + '|' + deepStr(js, 'sign_token');
  }

  /** 会话里是否有云控口令（没有 ⇒ 控车要走官方账号通道或重新扫码）。 */
  hasPassword(): boolean {
    return deepStr(Preferences.scanGet(SESSION_KEY), 'watch_password').length > 0;
  }

  /** 从落盘会话还原客户端（不校验有效性，调用处自行 try/catch）。 */
  private client(): WatchApiClient | null {
    let js: string = Preferences.scanGet(SESSION_KEY);
    if (js.length === 0) {
      return null;
    }
    let imei: string = deepStr(js, 'watch_imei');
    let encry: string = deepStr(js, 'encry_token');
    if (imei.length === 0 || encry.length === 0) {
      return null;
    }
    let c: WatchApiClient = new WatchApiClient(imei);
    c.signToken = deepStr(js, 'sign_token');
    c.encryToken = encry;
    c.appChannel = deepStr(js, 'app_channel');
    c.identifier = deepStr(js, 'identifier');
    c.identifierType = deepStr(js, 'identifier_type');
    c.objective = deepStr(js, 'objective');
    c.vehicleBrand = deepStr(js, 'vehicle_brand');
    c.appVersion = deepStr(js, 'app_version').length > 0 ? deepStr(js, 'app_version') : '470';
    c.softType = deepStr(js, 'soft_type').length > 0 ? deepStr(js, 'soft_type') : '0';
    c.terminalType = deepStr(js, 'terminal_type');
    c.passWord = deepStr(js, 'watch_password');
    c.support = deepStr(js, 'support');
    return c;
  }

  private vinOf(js: string): string {
    let vin: string = deepStr(js, 'objective').trim();
    if (vin.length > 0) {
      return vin;
    }
    vin = deepStr(js, 'vin').trim();
    if (vin.length > 0) {
      return vin;
    }
    return Preferences.keyVin().trim();
  }

  private loadBasic(): void {
    if (this.basicLoaded) {
      return;
    }
    let js: string = Preferences.scanGet(VEHBASIC_KEY);
    if (js.length > 0) {
      let b: VehBasic = new VehBasic();
      b.autoType = deepStr(js, 'auto_type');
      let et: string = deepStr(js, 'energy_type');
      b.energyType = et.length > 0 ? et : '0';
      let tv: string = deepStr(js, 'tbox_version');
      b.tboxVersion = tv.length > 0 ? tv : '1';
      b.airType = deepStr(js, 'air_type');
      this.basic = b;
    }
    this.basicLoaded = true;
  }

  private async saveBasic(): Promise<void> {
    let b: VehBasic = this.basic;
    let parts: string[] = [
      '"auto_type": "' + b.autoType.replace(/"/g, '') + '"',
      '"energy_type": "' + b.energyType.replace(/"/g, '') + '"',
      '"tbox_version": "' + b.tboxVersion.replace(/"/g, '') + '"',
      '"air_type": "' + b.airType.replace(/"/g, '') + '"'
    ];
    let js: string = '{' + parts.join(', ') + '}';
    await Preferences.scanPut(VEHBASIC_KEY, js);
  }

  /** 补挖车辆基础参数（autoType/energyType/tboxVersion/airType），缓存落盘。
   *  ★ 5 分钟冷却：vehicleInfo 补挖失败会 code=2（风控），不能跟着车况轮询每 15s 撞一次。 */
  private async ensureBasic(c: WatchApiClient): Promise<VehBasic> {
    this.loadBasic();
    if (this.basic.autoType.length > 0) {
      return this.basic;
    }
    if (Date.now() - this.basicTriedAt < 5 * 60 * 1000) {
      return this.basic;
    }
    this.basicTriedAt = Date.now();
    try {
      let text: string = (await c.vehicleInfo()).text();
      let b: VehBasic = new VehBasic();
      b.autoType = deepStr(text, 'autoType');
      if (b.autoType.length === 0) {
        b.autoType = deepStr(text, 'auto_type');
      }
      let et: string = deepStr(text, 'energyType');
      if (et.length === 0) {
        et = deepStr(text, 'energy_type');
      }
      b.energyType = et.length > 0 ? et : '0';
      let tv: string = deepStr(text, 'tboxVersion');
      if (tv.length === 0) {
        tv = deepStr(text, 'tbox_version');
      }
      b.tboxVersion = tv.length > 0 ? tv : '1';
      let at: string = deepStr(text, 'airType');
      if (at.length === 0) {
        at = deepStr(text, 'air_type');
      }
      b.airType = at.trim();
      if (b.autoType.length > 0) {
        this.basic = b;
        this.basicLoaded = true;
        await this.saveBasic();
        Logger.add('[扫码云] 车辆基础参数已缓存 autoType=' + b.autoType +
          ' energyType=' + b.energyType + ' tbox=' + b.tboxVersion);
      }
    } catch (e) {
      Logger.add('[扫码云] 车辆基础参数补挖失败（用缺省继续）：' + (e as Error).message);
    }
    return this.basic;
  }

  private rememberSerial(s: string): void {
    if (s.length > 0) {
      this.lastSerial = s;
      this.lastSerialAt = Date.now();
    }
  }

  private freshSerial(): string {
    if (this.lastSerial.length === 0) {
      return '';
    }
    if (Date.now() - this.lastSerialAt > SERIAL_TTL_MS) {
      return '';
    }
    return this.lastSerial;
  }

  /**
   * 空调参数（照安卓 airParams：温度收敛 17~33，编码 = 温度-16）。
   * ★ 2026-11-05：新增 minutes 参数 —— 以前这里把「运行分钟数」写死成 1（安卓原样照抄），
   *   导致 H5 远程空调面板上选的「持续时长」在扫码云（watch）通道上完全无效。
   *   默认 1：不传时行为与旧版一字不差（锁车勾「熄火」等路径不受影响），
   *   只有面板开空调才按用户选的分钟数下发。
   */
  airParams(temp: number, airType: string, minutes: number = 1): string {
    let t: number = Math.min(Math.max(temp, 17), 33) - 16;
    let at: string = airType.trim();
    let rm: number = 0;
    let ts: number = Math.min(60, Math.max(1, Math.round(minutes)));
    if (at === '3') {
      rm = 4;
    } else if (at === '4') {
      rm = 5;
    }
    let parts: string[] = [
      '"acSwitch": 0', '"airControl": 0', '"airDefrost": 0', '"airFastTempDown": 0',
      '"airFastTempUp": 0', '"airVentilate": 0', '"circleMode": 0',
      '"copilotSettingTemp": ' + t, '"copilotVentilation": 0', '"defrost": 0',
      '"mainSettingTemp": ' + t, '"mainVentilation": 0', '"remoteMode": ' + rm,
      '"timeSpan": ' + ts, '"ventilate": 0', '"windLevel": 0', '"windMode": 0'
    ];
    return '{' + parts.join(', ') + '}';
  }

  /** 非空调指令的空参数（照安卓 ZERO_PARAMS）。 */
  zeroParams(): string {
    let keys: string[] = ['acSwitch', 'airControl', 'airDefrost', 'airFastTempDown',
      'airFastTempUp', 'airVentilate', 'circleMode', 'copilotSettingTemp', 'copilotVentilation',
      'defrost', 'mainSettingTemp', 'mainVentilation', 'remoteMode', 'timeSpan', 'ventilate',
      'windLevel', 'windMode'];
    let parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      parts.push('"' + keys[i] + '": 0');
    }
    return '{' + parts.join(', ') + '}';
  }

  /** 车况快照原文（statusNow 明文 JSON 文本，供 CloudController.parseRealtime 消费）。 */
  async statusNowText(): Promise<string> {
    let c: WatchApiClient | null = this.client();
    if (c === null) {
      throw new WatchApiError('本机没有扫码授权会话');
    }
    let vin: string = this.vinOf(Preferences.scanGet(SESSION_KEY));
    if (vin.length === 0) {
      throw new WatchApiError('扫码会话里没有 VIN');
    }
    let j: J = await c.statusNow(vin);
    return j.text();
  }

  /** 车辆档案原文（vehicleInfo 明文 JSON，供 refreshVehProfile 取 autoType/autoPlate）。 */
  async vehInfoText(): Promise<string> {
    let c: WatchApiClient | null = this.client();
    if (c === null) {
      throw new WatchApiError('本机没有扫码授权会话');
    }
    return await c.vehicleInfoText();
  }

  /**
   * 一次「触发 → 轮询」：拿到**真数据帧**才返回，全是空壳则返回 null。
   *
   * ★★★ 2026-12-12 真机定位的**主因**就在这里。
   *
   * 旧判据是 `res.has('time')`（键存在即认为车端已上报）。但云端空壳帧里**是有
   * `time` 的，只是值为 0**（`emptyStatus` 口径：全 0 字段 + onlineState=-1 +
   * 时间戳 1970，见 BydAccount.isRealtimeReady 注释）。J 类把数字统一存成字符串，
   * `has()` 恒为 true ⇒ **请求发出 0.3 秒后的第一拍就 break，直接把空壳当结果**。
   *
   * 真机日志铁证（app.log 8823 行）：76 个车况周期里 `vehicleRealTimeResult`
   * **恰好只被调用 76 次** —— 每个周期都只查了 1 拍、从未重试；其中 41 次拿到
   * 2337 字符的空壳（全 0），只有 35 次拿到 2444 字符的真帧。
   *
   * 现改为判 `time > 0`（= 车机真把数推上云了），对齐安卓 WatchCloud.brief 的
   * `if (tv == 0L) { delay(1200); continue }`。
   */
  private async fetchOnce(c: WatchApiClient, vin: string, vb: VehBasic,
    version: string, pollMax: number): Promise<J | null> {
    let rt: J = await c.vehicleRealTimeRequest(vin, vb.energyType, version, vb.tboxVersion);
    let serial: string = rt.str('requestSerial');
    this.rememberSerial(serial);
    if (serial.length === 0) {
      throw new WatchApiError('云端没回车况串号（requestSerial）');
    }
    for (let i: number = 0; i < pollMax; i++) {
      let res: J = await c.vehicleRealTimeResult(vin, vb.energyType, vb.tboxVersion, serial,
        version, c.support);
      let tTxt: string = res.str('time');
      let t: number = tTxt.length > 0 ? parseInt(tTxt) : 0;
      if (!isNaN(t) && t > 0) {
        Logger.add('[扫码云] 车况第 ' + (i + 1) + '/' + pollMax + ' 拍拿到真帧（time=' + t +
          ' 串号=' + serial.substring(0, 8) + '…）');
        return res;
      }
      if (i < pollMax - 1) {
        await WatchCloudHm.sleep(RT_GAP_MS);
      }
    }
    Logger.add('[扫码云] 车况 ' + pollMax + ' 拍全是空壳（time=0，车机没把数推上云）串号=' +
      serial.substring(0, 8) + '…');
    return null;
  }

  /**
   * ★★ 完整车况（对齐安卓 WatchCloud.brief）：
   *   ① 先按现状试 2 拍（车机醒着时零成本；真机 35/76 次首拍就是真数据）
   *   ② 全空壳 ⇒ **车机在睡**：remoteAwakeRequest 唤醒 → 等 2.5s → 换新串号再取 6 拍
   *   ③ statusNow 拿空调座舱键（runCatching 口径：失败不影响主车况）
   *
   * ★★★ 2026-12-12：② 是第二个致命缺口 —— 旧 brief() **全程不发唤醒**，
   * 而车机睡着的云端只会回空壳。这也解释了「云端控车好、车况取不到」：
   * control() 里有 remoteAwake（本文件 control 方法），而且控车只要
   * requestSerial + passWord，不要求真数据帧 ⇒ 车能执行指令，车况却是空的。
   *
   * 唤醒口径对齐两处已验证实现：
   *   · 安卓 WatchCloud.brief（3.26.46）：唤醒 + AWAKE_SETTLE_MS(2.5s) 后触发；
   *   · 本工程账号线 BydAccount.fetchStatus：首轮空壳 → 唤醒 → 等 2.5s → 再取一次。
   * 这里取后者（先试后唤醒）：车机醒着时不多发一个唤醒请求，省电也避风控。
   */
  async brief(): Promise<WatchStatus> {
    let c: WatchApiClient | null = this.client();
    if (c === null) {
      throw new WatchApiError('本机没有扫码授权会话');
    }
    let vin: string = this.vinOf(Preferences.scanGet(SESSION_KEY));
    if (vin.length === 0) {
      throw new WatchApiError('扫码会话里没有 VIN');
    }
    let vb: VehBasic = await this.ensureBasic(c);
    // ★★ 2026-10-18 真机实锤：RT 端点必须用 getToken 下发的 appVersion（本车=570）。
    //   写死 470 → code=-1「公共参数缺少或者错误」；对齐安卓 getAppVersion()（会话吸收值）。
    let version: string = c.appVersion.length > 0 ? c.appVersion : '470';
    //   写死 470 → code=-1「公共参数缺少或者错误」；对齐安卓 getAppVersion()（会话吸收值）。

    // ① 先按现状试 2 拍（不唤醒）：车机醒着时第 1 拍就是真帧
    let done: J | null = await this.fetchOnce(c, vin, vb, version, FAST_POLL);

    // ② 全空壳 = 车机在睡 → 唤醒 → 等它起身 → 换新串号再取 6 拍
    if (done === null) {
      if (Date.now() - this.wakeAt >= WAKE_GAP_MS) {
        this.wakeAt = Date.now();
        try {
          await c.remoteAwake(vin);
          Logger.add('[扫码云] 车况全空壳 → 已发唤醒，等 ' + AWAKE_SETTLE_MS + 'ms 让车机起身');
        } catch (e) {
          // 唤醒失败不阻断重取（对齐安卓 runCatching）：车机可能本来就醒着
          Logger.add('[扫码云] 唤醒失败（仍重取一次）：' + (e as Error).message);
        }
        await WatchCloudHm.sleep(AWAKE_SETTLE_MS);
      } else {
        Logger.add('[扫码云] 车况全空壳，但距上次唤醒不足 ' + (WAKE_GAP_MS / 1000) +
          's → 不重复唤醒，直接重取');
      }
      done = await this.fetchOnce(c, vin, vb, version, RT_POLL);
    }
    if (done === null) {
      throw new WatchApiError('车况轮询超时（车机未上报，请稍后重试）');
    }
    let out: WatchStatus = new WatchStatus();
    out.realtime = done.text();
    let serial: string = this.freshSerial();

    // ③ 空调快照（可选，失败不阻断）
    try {
      out.hvac = await this.statusNowText();
    } catch (e) {
      Logger.add('[扫码云] 空调快照失败（不影响车况）：' + (e as Error).message);
    }
    Logger.add('[扫码云] 车况 OK：realtime=' + out.realtime.length + ' 字符 serial=' +
      serial.substring(0, 8) + '… hvac=' + out.hvac.length + ' 字符');
    return out;
  }

  /**
   * 云端控车全链路（对齐安卓 WatchCloud.command）。
   * @param cloudCmd watch 指令名（LOCKDOOR / OPENDOOR / OPENAIR / CLOSEAIR / …）
   * @param params controlParamsMap 原文（空调用 airParams()，其余 zeroParams()）
   * @param tempLabel 日志用的指令中文名
   */
  async control(cloudCmd: string, params: string, tempLabel: string): Promise<WatchCtrlResult> {
    let c: WatchApiClient | null = this.client();
    if (c === null) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'failed';
      r.detail = '本机没有扫码授权会话，请先扫码授权';
      return r;
    }
    let js: string = Preferences.scanGet(SESSION_KEY);
    let vin: string = this.vinOf(js);
    if (vin.length === 0) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'failed';
      r.detail = '扫码会话里没有 VIN，请重新扫码授权';
      return r;
    }
    if (c.passWord.length === 0) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'failed';
      r.detail = '授权记录里没有云控口令（passWord）—— 请重新扫码授权一次';
      return r;
    }
    let vb: VehBasic = await this.ensureBasic(c);
    let version: string = c.appVersion.length > 0 ? c.appVersion : '470';   // ★ 同 brief：用 getToken 下发的 appVersion

    // ① requestSerial：vehicleRealTimeRequest 响应里带，缓存 10 分钟
    let serial: string = this.freshSerial();
    if (serial.length === 0) {
      try {
        let rt: J = await c.vehicleRealTimeRequest(vin, vb.energyType, version, vb.tboxVersion);
        serial = rt.str('requestSerial');
        this.rememberSerial(serial);
        Logger.add('[扫码云] 车况触发 OK：serial=' + serial.substring(0, 12) + '…');
      } catch (e) {
        Logger.add('[扫码云] 车况触发失败（继续控车，无流水号可能被拒）：' + (e as Error).message);
      }
    }
    if (serial.length === 0) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'failed';
      r.detail = '拿不到车况串号（requestSerial），无法云控 —— 车机可能离线，稍后再试';
      return r;
    }

    // ② 唤醒（失败不阻断，对齐安卓）
    try {
      await c.remoteAwake(vin);
    } catch (e) {
      Logger.add('[扫码云] 唤醒失败（继续下发）：' + (e as Error).message);
    }

    // ③ 下发
    let res: J;
    try {
      res = await c.remoteControl(vin, vb.tboxVersion, serial, vb.autoType, c.passWord,
        cloudCmd, params, version, '0');
    } catch (e) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'failed';
      r.detail = '云端下发失败：' + (e as Error).message;
      Logger.add('[扫码云] ' + tempLabel + ' 下发失败：' + r.detail);
      return r;
    }
    let ackUuid: string = res.str('uuid');
    if (ackUuid.length === 0) {
      let r: WatchCtrlResult = new WatchCtrlResult();
      r.ack = 'unconfirmed';
      // ★ 1.96（2026-10-30 用户：「云端已受理（响应无流水号）（199ms）」→「云端已受理」）：
      //   台账文案去掉流水号/耗时的噪声；原始响应仍在下面这行运行日志里可查。
      r.detail = '云端已受理';
      Logger.add('[扫码云] ' + tempLabel + ' → 云端已受理（响应无流水号）：' + res.text().substring(0, 160));
      return r;
    }

    // ④ 回执轮询：10 次 × 1.5s；"res":2 车端已确认 / "res":3 拒绝
    for (let i: number = 0; i < CTRL_POLL; i++) {
      let plain: string = '';
      try {
        plain = await c.remoteControlResultPlain(vin, vb.tboxVersion, ackUuid, cloudCmd, version);
      } catch (e) {
        Logger.add('[扫码云] 回执轮询第 ' + (i + 1) + ' 次异常：' + (e as Error).message);
      }
      if (plain.indexOf('"res":2') >= 0) {
        let r: WatchCtrlResult = new WatchCtrlResult();
        r.ack = 'success';
        r.detail = '车端已确认执行';
        Logger.add('[扫码云] ' + tempLabel + ' → 车端已确认（res=2，第 ' + (i + 1) + ' 轮）');
        return r;
      }
      if (plain.indexOf('"res":3') >= 0) {
        let r: WatchCtrlResult = new WatchCtrlResult();
        r.ack = 'failed';
        r.detail = '车端拒绝或未执行该指令（res=3）—— 车辆可能离线';
        Logger.add('[扫码云] ' + tempLabel + ' → 车端拒绝（res=3）');
        return r;
      }
      if (i < CTRL_POLL - 1) {
        await WatchCloudHm.sleep(CTRL_GAP_MS);
      }
    }
    let r2: WatchCtrlResult = new WatchCtrlResult();
    r2.ack = 'unconfirmed';
    r2.detail = '云端已受理、车端未回执（' + CTRL_POLL + ' 轮超时）';
    Logger.add('[扫码云] ' + tempLabel + ' → ' + r2.detail);
    return r2;
  }

  private static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }
}
