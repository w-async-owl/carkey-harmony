import { common } from '@kit.AbilityKit';
import { resourceManager } from '@kit.LocalizationKit';
import { QrGenerator, QrMatrix } from './QrGenerator';
import { WatchChan } from './WatchChan';
import { WatchApiClient } from './WatchApiClient';
import { Logger } from './Logger';
import { Preferences } from './Preferences';

/**
 * BydKeyAuth —— 比亚迪「扫码授权钥匙」流程（逐字移植安卓 WatchQrService.kt）。
 *
 * 全在手机本地跑，只跟比亚迪官方服务器通信，不经任何第三方云端。
 *
 * 时序（与官方手表 App 一致）：
 *   ① 校时 getServerCurrentTime
 *   ② 出码 createQrCode → **服务器签发的 uuid**
 *   ③ 展示二维码 = "watchQRCode://yangwang=SEC_PRE" + uuid
 *   ④ 轮询 getQRCodeStatus，直到 appChannel 非空（= 官方 App 已点确认）
 *   ⑤ getToken(uuid) → signToken / encryToken
 *   ⑥ getVehicleInfo / getWatchBlueInfo → **真实 dk**
 *   ⑦ 落盘 + 会话托管（之后免再扫）
 *
 * ★★ ② 的 uuid 必须来自服务器。本地自造 uuid 时比亚迪 App 扫码必然报「二维码失效」。
 */

/** 协议族（安卓 onWatchQr 的 r.family）。 */
export type AuthFamily = '' | 'dk' | 'legacy';

/** 一次授权会话。 */
export class KeyAuthSession {
  uuid: string = '';               // 服务器签发的 uuid
  content: string = '';            // 二维码内容 = QR_PREFIX + uuid（无分隔符）
  matrix: QrMatrix = new QrMatrix();
  token: string = '';              // encryToken
  signToken: string = '';
  appChannel: string = '';
  dk: string = '';
  blueToothPassword: string = '';
  vin: string = '';
  mac: string = '';
  phone: string = '';
  keyNo: string = '';
  authProto: string = '';
  family: AuthFamily = '';         // dk=新钥匙 / legacy=老钥匙
  // ★ 车辆基础参数（watch 通道 RealTime/控车用，随扫码落盘）
  autoType: string = '';
  energyType: string = '';
  tboxVersion: string = '';
  airType: string = '';

  familyLabel(): string {
    if (this.family === 'dk') return 'DK 新钥匙';
    if (this.family === 'legacy') return 'Legacy 老钥匙';
    return '待云端返回';
  }
}

/** 流程阶段（对齐安卓 emit 的 phase）。 */
export type AuthPhase = 'init' | 'qr' | 'confirm' | 'ok' | 'fail';

/** 进度回调。 */
export interface AuthProgress {
  (phase: AuthPhase, msg: string, session: KeyAuthSession): void;
}

/** 钥匙材料（对齐安卓 fetchKeyMaterial 返回的 JSONObject）。 */
class KeyMaterial {
  dk: string = '';
  pwd: string = '';
  phone: string = '';
  proto: string = '';
  mac: string = '';
  keyNo: string = '';
  vin: string = '';
  family: string = '';
  // ★ 2026-10-17（扫码一次全打通）：车辆基础参数随扫码一并落盘，
  //   之后 watch 通道控车/车况（vehicleRealTimeRequest 等）直接用，
  //   不再每次运行时调 vehicleInfo 补挖（会被风控 code=2 挡）。
  autoType: string = '';
  energyType: string = '';
  tboxVersion: string = '';
  airType: string = '';
}

const POLL_MS: number = 2500;
const ROUND_SECS: number = 110;
const MAX_ROUNDS: number = 6;
const SESSION_KEY: string = 'session';

export class BydKeyAuth {
  static readonly QR_PREFIX: string = 'watchQRCode://yangwang=SEC_PRE';

  private static running: boolean = false;
  /** ★ 会话代际（2026-10-17 真机修复"扫码后永远未绑定"）：
   *  旧实现用共享静态 running 布尔做取消标记 —— cancel() 置 false 后，
   *  新会话 start() 马上又置回 true，老会话醒来一看 running==true 就当自己还活着，
   *  继续轮询旧 uuid、110s 后还继续出新码顶掉界面正在展示的二维码。
   *  真机日志实锤：6 路 getQRCodeStatus 并发不退 + phase=qr 反复推送。
   *  现在：start/cancel 都让 gen 自增，每个会话记住自己的代际，
   *  代际对不上 = 已被新会话顶替，立即退出（不再被新会话"复活"）。 */
  private static gen: number = 0;
  /** ★ 2026-10-18：上一次取材料失败是否属于「会话已死」（9001 被顶 / 9002 过期），
   *  供 start() 给出正确话术，避免把"没扫码成功"说成"云端没给钥匙材料"。 */
  private static lastMaterialDead: boolean = false;
  private static chanReady: boolean = false;
  private static inited: boolean = false;

  static isRunning(): boolean {
    return BydKeyAuth.running;
  }

  /** 初始化加密通道（读 rawfile 物料 + 白盒 shim）。幂等。 */
  static async init(context: common.UIAbilityContext): Promise<boolean> {
    if (BydKeyAuth.inited) {
      return BydKeyAuth.chanReady;
    }
    BydKeyAuth.inited = true;
    try {
      let rm: resourceManager.ResourceManager = context.resourceManager;
      let preBuf: Uint8Array = await rm.getRawFileContent('byd/predata_tables.json');
      let keyBuf: Uint8Array = await rm.getRawFileContent('byd/wb_keys.json');
      WatchChan.initFromText(WatchChan.utf8(preBuf), WatchChan.utf8(keyBuf));
      if (!WatchChan.isReady()) {
        Logger.add('[扫码] 加密通道不可用：' + WatchChan.lastError());
        return false;
      }
      // 通道自检：对拍安卓实测向量，确认「白盒 + 置换 + checkcode」字节级无误
      let selfErr: string = WatchChan.selftest();
      if (selfErr.length > 0) {
        Logger.add('[扫码] ✗ 通道自检未通过：' + selfErr);
        return false;
      }
      BydKeyAuth.chanReady = true;
      Logger.add('[扫码] ✓ 加密通道自检通过（与安卓实测向量一致）');
      // ★ 2026-10-26：白盒三段诊断（A 完整链 / B 缺 out0 / C 裸调），
      //   用于解释启动自检④ 的裸往返为何不可能还原，也便于日后换机复验。
      Logger.add('[白盒诊断] ' + WatchChan.diag());
      return true;
    } catch (e) {
      Logger.add('[扫码] 通道初始化异常：' + (e as Error).message);
      return false;
    }
  }

  /** 本机是否已有扫码会话（决定走静默刷新还是弹授权）。 */
  static hasSession(): boolean {
    return Preferences.scanGet(SESSION_KEY).length > 0;
  }

  /**
   * 启动一次扫码授权（完整真实链路）。
   * @param onProgress 阶段回调（UI 靠它刷新二维码与状态文案）
   * @param onSession 授权成功回调，携带可落盘的会话
   */
  static async start(context: common.UIAbilityContext, onProgress: AuthProgress,
    onSession: (s: KeyAuthSession) => void): Promise<void> {
    if (BydKeyAuth.running) {
      return;
    }
    BydKeyAuth.gen++;
    const myGen: number = BydKeyAuth.gen;
    BydKeyAuth.running = true;
    try {
      await BydKeyAuth.flow(context, onProgress, onSession, myGen);
    } catch (e) {
      let msg: string = (e as Error).message;
      Logger.add('[扫码] 流程异常：' + msg);
      onProgress('fail', '扫码流程异常：' + msg, new KeyAuthSession());
    } finally {
      BydKeyAuth.running = false;
    }
  }

  /** 存活判定：未被 cancel、也未被更新的会话顶替。 */
  private static alive(myGen: number): boolean {
    return BydKeyAuth.running && BydKeyAuth.gen === myGen;
  }

  private static async flow(context: common.UIAbilityContext, onProgress: AuthProgress,
    onSession: (s: KeyAuthSession) => void, myGen: number): Promise<void> {
    onProgress('init', '正在准备加密通道…', new KeyAuthSession());
    if (!await BydKeyAuth.init(context)) {
      onProgress('fail', '加密通道不可用：' + WatchChan.lastError(), new KeyAuthSession());
      return;
    }

    for (let ver: number = 1; ver <= MAX_ROUNDS; ver++) {
      if (!BydKeyAuth.alive(myGen)) {
        return;
      }
      let c: WatchApiClient = new WatchApiClient(WatchApiClient.newWatchImei());
      // ★★ 2026-10-18 关键修复（用户「提示云端没给钥匙材料」）：
      //   全新 IMEI 的 client 必须**清空任何残留会话字段**。旧实现这里只 new 了对象，
      //   但 appChannel / signToken / encryToken 可能还带着上一轮的值 —— 后果有两个，
      //   真机日志全都对上了：
      //     ① 轮询判定「已确认」用的是 `c.appChannel.length > 0`，残留值让它在**第 1 次
      //        轮询（codeStatus=10000 未扫码）就误判确认** → 直接跳去取钥匙材料；
      //     ② getToken 用的还是旧 token，云端回 9001（旧手表已被顶），材料当然为空
      //        → 用户看到「云端没给钥匙材料」（其实压根没扫码成功）。
      //   现在：先清空，且"已确认"只认**本轮**轮询里新出现的 appChannel。
      c.appChannel = '';
      c.signToken = '';
      c.encryToken = '';
      c.identifier = '';
      c.identifierType = '';
      c.objective = '';
      c.passWord = '';
      c.support = '';
      try {
        await c.serverTime();
      } catch (e) {
        Logger.add('[扫码] 校时失败（继续）：' + (e as Error).message);
      }

      // ── ② 服务器出码（uuid 由比亚迪服务器签发）──
      let uuid: string = '';
      try {
        uuid = await WatchApiClient.optString(await c.createQrCode(), 'uuid');
      } catch (e) {
        Logger.add('[扫码] 第 ' + ver + ' 轮出码失败：' + (e as Error).message);
        await BydKeyAuth.sleep(3000);
        continue;
      }
      // ★ 2026-10-19（用户「钥匙授权常掉线」）：await 期间用户可能已点取消/重开弹层
      //   （H5 的 openWatchQr 每次都会先 watchQrCancel 再 watchQrStart）。
      //   旧实现只在**每个 await 之前**检查存活，取消后仍会把这一轮跑完 ——
      //   严重的是跑完 getToken 就等于在云端登记了这台"新手表"，把上一张码/上一会话顶掉，
      //   而本地因为流程被打断没有落盘 ⇒ 云端有新会话、本地是旧 token ⇒ 必然 9001。
      //   现在每个网络 await 之后都复核一次，取消即停，绝不越权换 token。
      if (!BydKeyAuth.alive(myGen)) {
        Logger.add('[扫码] 出码返回时流程已被取消 → 丢弃本轮（不换 token，不落盘）');
        return;
      }
      if (uuid.length === 0) {
        Logger.add('[扫码] 第 ' + ver + ' 轮服务器未返回 uuid');
        await BydKeyAuth.sleep(3000);
        continue;
      }

      // ── ③ 出二维码（内容 = QR_PREFIX + uuid，无分隔符）──
      let s: KeyAuthSession = new KeyAuthSession();
      s.uuid = uuid;
      s.content = BydKeyAuth.QR_PREFIX + uuid;
      s.matrix = QrGenerator.generate(s.content, 'M');
      Logger.add('[扫码] 第 ' + ver + ' 轮出码成功 uuid=' + uuid.substring(0, 16) + '… 版本' + s.matrix.version);
      onProgress('qr', '请用「比亚迪官方 App」扫这张码完成授权', s);

      // ── ④ 轮询等确认：判据 = appChannel 非空（对齐安卓）──
      let t0: number = Date.now();
      let lastCs: string = '';
      let confirmed: boolean = false;
      while (Date.now() - t0 < ROUND_SECS * 1000) {
        if (!BydKeyAuth.alive(myGen)) {
          return;
        }
        try {
          let cs: string = WatchApiClient.optString(await c.qrCodeStatus(uuid), 'codeStatus');
          if (cs.length > 0 && cs !== lastCs) {
            lastCs = cs;
            Logger.add('[扫码] 状态 codeStatus=' + cs);
          }
          // ★ 2026-10-18：appChannel 由 qrCodeStatus 内部吸收（只有本轮响应带了才会填），
          //   上面已在进入循环前清空 ⇒ 这里的非空值必然是**本次扫码**产生的，判定可靠。
          if (c.appChannel.length > 0) {
            confirmed = true;
            break;
          }
        } catch (e) {
          Logger.add('[扫码] 轮询异常：' + (e as Error).message);
        }
        await BydKeyAuth.sleep(POLL_MS);
      }
      if (!confirmed) {
        Logger.add('[扫码] 第 ' + ver + ' 轮二维码超时/过期，自动换新码…');
        continue;
      }

      s.appChannel = c.appChannel;
      Logger.add('[扫码] ★ 官方 App 已确认 appChannel=' + c.appChannel);
      onProgress('confirm', '已确认，正在换取蓝牙钥匙…', s);

      // ── ⑤ 换 token（重试 3 次）──
      // ★ 2026-10-19（用户「钥匙授权常掉线」）：**换 token 是不可逆的顶号动作**。
      //   一旦发出，云端就把这台"新手表"登记为当前设备，旧的 encryToken 立刻 9001。
      //   所以这里加一道闸：如果用户在轮询到确认之后、换 token 之前点了取消/重开弹层，
      //   宁可本轮作废（下轮重新出码），也绝不发出一次"本地不会落盘"的 getToken ——
      //   旧实现正是在这种打断下把云端换成了新会话、本地仍是旧 token，
      //   之后每次请求都 9001，用户看到的就是"刚授权完又掉线"。
      if (!BydKeyAuth.alive(myGen)) {
        Logger.add('[扫码] 已确认但流程被取消 → 不换 token（避免云端顶号而本地未落盘）');
        return;
      }
      let tokenOk: boolean = false;
      for (let attempt: number = 1; attempt <= 3; attempt++) {
        if (attempt > 1 && !BydKeyAuth.alive(myGen)) {
          Logger.add('[扫码] 换 token 重试前流程已取消 → 停止重试');
          return;
        }
        try {
          await c.getToken(uuid);
          tokenOk = true;
          break;
        } catch (e) {
          Logger.add('[扫码] 换 token 第 ' + attempt + ' 次失败：' + (e as Error).message);
          await BydKeyAuth.sleep(2000);
        }
      }
      if (!tokenOk) {
        Logger.add('[扫码] 换 token 连续失败，重新出码');
        continue;
      }
      s.token = c.encryToken;
      s.signToken = c.signToken;
      Logger.add('[扫码] token 就绪 encryToken=' + BydKeyAuth.fp(c.encryToken) +
        ' signToken=' + BydKeyAuth.fp(c.signToken));

      // ── ⑥ 取钥匙材料（重试 3 次；两端点都取 + 字段深搜）──
      let km: KeyMaterial | null = null;
      for (let attempt: number = 1; attempt <= 3; attempt++) {
        try {
          km = await BydKeyAuth.fetchKeyMaterial(c);
          if (km !== null && km.family.length > 0) {
            break;
          }
        } catch (e) {
          Logger.add('[扫码] 取钥匙第 ' + attempt + ' 次失败：' + (e as Error).message);
        }
        await BydKeyAuth.sleep(2000);
      }
      if (km === null) {
        Logger.add('[扫码] ✗ 云端没给任何钥匙材料（既无 dk 也无蓝牙密码）');
        // ★ 2026-10-19（用户「钥匙授权常掉线」）：走到这里时 getToken **已经发过**
        //   —— 云端已经把这台设备登记成当前手表，旧 encryToken 此刻必然 9001。
        //   旧实现直接 return，把**旧 session** 留在本地：之后每次取车况都拿它去打云端
        //   → 稳定 9001 → H5 判定"授权已失效"→ 又弹扫码窗。用户感受就是"授权总在掉"。
        //   现在：确认是会话已死（9001/9002）时就把死会话清掉，状态如实回到"需重新扫码"。
        //   dk / 蓝牙密码**不清**（那是长期钥匙，蓝牙解锁不依赖云会话）。
        if (BydKeyAuth.lastMaterialDead) {
          await Preferences.scanPutAll([['session', ''], ['token', ''], ['sign_token', '']]);
          Logger.add('[扫码] 已清掉这次换 token 后的死会话（dk / 蓝牙密码保留，蓝牙解锁不受影响）');
        }
        // ★ 2026-10-18：按真实原因给话术 —— 9001（本机 token 被别的手表顶掉）
        //   和 9002（token 过期）都不是"钥匙链路坏了"，不该让用户去官方 App 折腾钥匙。
        if (BydKeyAuth.lastMaterialDead) {
          onProgress('fail',
            '本次授权没能建立有效会话（云端提示「已在其他手表设备登录」或登录已过期）。\n' +
            '请点「重新出码」，用比亚迪官方 App 重新扫这张新码并在手机上点确认。', s);
        } else {
          onProgress('fail',
            '已确认授权，但云端没给任何钥匙材料：既没有 dk（DK 新钥匙），也没有蓝牙密码（老钥匙）。\n' +
            '① 若这台车已绑过蓝牙钥匙 → 请把日志反馈；\n' +
            '② 若还没绑过 → 先到「比亚迪官方 App」里把蓝牙钥匙开通/绑定一次，再回来扫码。', s);
        }
        return;
      }
      s.dk = km.dk;
      s.blueToothPassword = km.pwd;
      s.phone = km.phone;
      s.vin = km.vin;
      s.mac = km.mac;
      s.keyNo = km.keyNo;
      s.authProto = km.proto;
      s.family = (km.family === 'dk') ? 'dk' : 'legacy';
      s.autoType = km.autoType;
      s.energyType = km.energyType;
      s.tboxVersion = km.tboxVersion;
      s.airType = km.airType;
      let famCn: string = (s.family === 'dk') ? 'DK 新钥匙' : '老钥匙（legacy）';
      Logger.add('[扫码] ★★ 授权完成：协议族=' + famCn + ' dk=' +
        (s.dk.length > 0 ? BydKeyAuth.fp(s.dk) : '无') +
        ' 蓝牙密码=' + (s.blueToothPassword.length > 0 ? s.blueToothPassword.length + '字符' : '无') +
        ' authProto=' + (s.authProto.length > 0 ? s.authProto : '(未给)'));
      Logger.add('[扫码] uid11 手机号 = ' +
        (s.phone.length > 0 ? BydKeyAuth.fp(s.phone) : '(云端未给 → 老钥匙 uid11 会退化)'));

      // ── ⑦ 落盘 ──
      await BydKeyAuth.save(c, s);
      onSession(s);
      onProgress('ok', '授权成功：你的车是「' + famCn + '」，蓝牙解锁会走对应方案', s);
      return;
    }

    onProgress('fail',
      '连续 ' + MAX_ROUNDS + ' 轮二维码都没有被确认。请确认：用比亚迪官方 App 扫码，并在手机上点了「确认」。',
      new KeyAuthSession());
  }

  /**
   * ★ 双协议族识别（对齐安卓 fetchKeyMaterial）：
   *   有 dk                              ⇒ family=dk
   *   无 dk 但有 blueToothPassword        ⇒ family=legacy
   *   无 dk 但 authBluetoothProtocol == 0 ⇒ family=legacy
   *   都没有                              ⇒ null（真失败）
   * 老钥匙车云端根本不下发 dk，这是正常现象，**不能**判失败（安卓 3.14.107 修复的核心）。
   */
  /**
   * 取老钥匙 uid11 用的手机号：显式键表 → 键名含 phone/mobile 的兜底 → 都无则空。
   * 只认**能归一成 11 位手机号**的值，避免把 19 位账号标识（identifier）当成号码。
   */
  private static pickMobile(vText: string, wText: string): string {
    const texts: string[] = [vText, wText];
    for (let t = 0; t < texts.length; t++) {
      const txt: string = texts[t];
      if (txt.length === 0) {
        continue;
      }
      for (let i = 0; i < WphoneKeys.length; i++) {
        const m: string = WatchApiDeep.normMobile(WatchApiDeep.str(txt, WphoneKeys[i]));
        if (m.length > 0) {
          return m;
        }
      }
      const m2: string = WatchApiDeep.mobileByHint(txt);
      if (m2.length > 0) {
        return m2;
      }
    }
    return '';
  }

  private static async fetchKeyMaterial(c: WatchApiClient): Promise<KeyMaterial | null> {
    BydKeyAuth.lastMaterialDead = false;
    let vText: string = '';
    let wText: string = '';
    try {
      vText = await c.vehicleInfoText();
    } catch (e) {
      Logger.add('[扫码] vehicleInfo 通道失败：' + (e as Error).message);
    }
    try {
      wText = await c.watchBlueInfoText();
    } catch (e) {
      Logger.add('[扫码] watchBlueInfo 通道失败：' + (e as Error).message);
    }

    let km: KeyMaterial = new KeyMaterial();
    km.dk = WatchApiClient.pick(vText, WdkKeys, wText, WdkKeys);
    km.pwd = WatchApiClient.pick(vText, WpwdKeys, wText, WpwdKeys);
    km.phone = BydKeyAuth.pickMobile(vText, wText);
    km.proto = WatchApiClient.pick(vText, WprotoKeys, wText, WprotoKeys);
    km.mac = WatchApiClient.pick(vText, WmacKeys, wText, WmacKeys);
    km.keyNo = WatchApiClient.pick(vText, WnoKeys, wText, WnoKeys);
    km.vin = WatchApiClient.pick(vText, WvinKeys, wText, WvinKeys);
    // 车辆基础参数（watch 通道 RealTime/控车报文要用；vehicleInfo 明文里就有）
    km.autoType = WatchApiDeep.str(vText, 'autoType');
    if (km.autoType.length === 0) {
      km.autoType = WatchApiDeep.str(vText, 'auto_type');
    }
    km.energyType = WatchApiDeep.str(vText, 'energyType');
    if (km.energyType.length === 0) {
      km.energyType = WatchApiDeep.str(vText, 'energy_type');
    }
    km.tboxVersion = WatchApiDeep.str(vText, 'tboxVersion');
    if (km.tboxVersion.length === 0) {
      km.tboxVersion = WatchApiDeep.str(vText, 'tbox_version');
    }
    km.airType = WatchApiDeep.str(vText, 'airType');
    if (km.airType.length === 0) {
      km.airType = WatchApiDeep.str(vText, 'air_type');
    }

    if (km.dk.length > 0) {
      km.family = 'dk';
    } else if (km.pwd.length > 0) {
      km.family = 'legacy';
    } else if (km.proto === '0') {
      km.family = 'legacy';
    }
    if (km.family.length === 0) {
      // ★ 区分"会话过期"与"真没材料"—— 9002 时云端必然拿不到材料，
      //   旧提示"云端没给钥匙材料"会误导用户以为钥匙链路坏了（其实只是 token 过期）。
      if (vText.indexOf('9002') >= 0 || wText.indexOf('9002') >= 0) {
        Logger.add('[扫码] ✗ 会话已过期（9002 登录失效）—— 云端 token 约 20 分钟时效，请重新扫码授权');
        BydKeyAuth.lastMaterialDead = true;
      } else if (vText.indexOf('9001') >= 0 || wText.indexOf('9001') >= 0) {
        Logger.add('[扫码] ✗ 会话被顶（9001 已在其他手表设备登录）—— 本机 token 已失效，需重新扫码');
        BydKeyAuth.lastMaterialDead = true;
      } else {
        Logger.add('[扫码] 两个端点都无钥匙材料：dk=空 蓝牙密码=空 authProto=' +
          (km.proto.length > 0 ? km.proto : '(云端未给)'));
        Logger.add('[扫码]   vehicleInfo 原始：' + vText.substring(0, 260));
        Logger.add('[扫码]   watchBlueInfo 原始：' + wText.substring(0, 260));
      }
      return null;
    }
    // ★ 成功也打印原始返回（截断 400 字符）—— keyNumber / 钥匙激活状态 / 多把钥匙
    //   这些字段只在原始 JSON 里可见，成功时不打就永远看不到（DK 认证排障刚需）。
    Logger.add('[扫码] ✓ 材料命中 family=' + km.family + ' keyNo='
      + (km.keyNo.length > 0 ? km.keyNo : '(未给)'));
    Logger.add('[扫码]   vehicleInfo 原始：' + vText.substring(0, 400));
    Logger.add('[扫码]   watchBlueInfo 原始：' + wText.substring(0, 400));
    return km;
  }

  /** 落盘：钥匙材料 + 会话托管（之后可静默刷新，免再扫）。 */
  private static async save(c: WatchApiClient, s: KeyAuthSession): Promise<void> {
    // 协议族钉死（两条链路各走各的、不再靠猜）
    let proto: string = s.authProto;
    if (proto.length === 0) {
      proto = s.dk.length > 0 ? '1' : '0';
    }
    // ★ 2026-10-19（用户「钥匙授权常掉线」）：**空值不得覆盖已有钥匙材料**。
    //   触发场景：会话刷新（refreshSilently）时云端只回其中一项（常见是只回
    //   blueToothPassword、dk 字段缺失），旧实现无条件写盘 ⇒ 把上次拿到的 dk
    //   写成空串 ⇒ 下次 BLE 认证无钥匙可用，用户看到"授权还在、车却解不开"。
    //   现在逐字段回退旧值：新值为空就沿用上一次的，只有明确给了新值才覆盖。
    const keepDk: string = s.dk.length > 0 ? s.dk : Preferences.scanGet('dk');
    const keepPwd: string = s.blueToothPassword.length > 0
      ? s.blueToothPassword : Preferences.scanGet('pwd');
    const keepToken: string = s.token.length > 0 ? s.token : Preferences.scanGet('token');
    const keepSign: string = s.signToken.length > 0 ? s.signToken : Preferences.scanGet('sign_token');
    const keepChan: string = s.appChannel.length > 0 ? s.appChannel : Preferences.scanGet('app_channel');
    if (keepDk !== s.dk || keepPwd !== s.blueToothPassword) {
      Logger.add('[扫码] 本次材料不全（dk=' + (s.dk.length > 0 ? '有' : '空') +
        ' 密码=' + (s.blueToothPassword.length > 0 ? '有' : '空') + '）→ 空项沿用旧值，不清钥匙');
    }
    let jobs: Array<[string, string]> = [
      ['dk', keepDk],
      ['pwd', keepPwd],
      ['token', keepToken],
      ['sign_token', keepSign],
      ['app_channel', keepChan],
      ['vin', s.vin],
      ['mac', s.mac],
      ['key_no', s.keyNo],
      ['family', s.family],
      ['proto', proto],
      ['key_src', '扫码授权'],
      ['auth_at', '' + Date.now()]
    ];
    // ★ 2.04-L（Legacy 兼容版）：phone（老钥匙 uid11 手机号）**云端为空时不得覆盖**已存值。
    //   静默刷新每次启动都会跑 save()，旧实现把 ['phone', s.phone] 无条件落盘，
    //   云端不返回手机号 ⇒ scan_phone 被清成空 ⇒ 老钥匙车永远报「缺少 uid11 候选」，
    //   现象就是「授权还在、车机连上了却解不开锁」。只有云端真给了号才更新，
    //   并额外双写 cloud_phone（LegacyFrames.resolveUid11Cands 的第二候选）。
    if (s.phone.trim().length > 0) {
      jobs.push(['phone', s.phone.trim()]);
      jobs.push(['cloud_phone', s.phone.trim()]);
    } else {
      Logger.add('[扫码] ⚠ 云端未下发手机号（uid11）—— 老钥匙认证会缺凭据，'
        + '请在账户页「老钥匙手机号」手填一次');
    }
    // 会话托管：把可复用字段一起存，之后静默刷新免扫码
    jobs.push([SESSION_KEY, WatchApiClient.sessionJson(c, s)]);
    await Preferences.scanPutAll(jobs);
    // ★ 车辆基础参数单独落盘（watch 通道 RealTime/控车报文直接用，免运行时补挖；
    //   键名与 WatchCloudHm.VEHBASIC_KEY 约定一致 = 'veh_basic'）
    if (s.autoType.length > 0 || s.energyType.length > 0 || s.tboxVersion.length > 0) {
      let vbJs: string = '{"auto_type": ' + JSON.stringify(s.autoType) +
        ', "energy_type": ' + JSON.stringify(s.energyType) +
        ', "tbox_version": ' + JSON.stringify(s.tboxVersion) +
        ', "air_type": ' + JSON.stringify(s.airType) + '}';
      await Preferences.scanPut('veh_basic', vbJs);
      Logger.add('[扫码] ✓ 车辆基础参数已落盘 autoType=' + s.autoType +
        ' energyType=' + s.energyType + ' tbox=' + s.tboxVersion);
    }
    // ★ 2026-10-17 真机修复（"当前车机 未绑定"）：车机 MAC 必须落到 **ble_target_mac**
    //   （对齐安卓 WatchQrService.saveKey：`ble_target_mac 为空时用云端权威值直绑，
    //   同时写 ble_car_identity`）—— 旧实现只写进 scan_mac，蓝牙守护/GattProbe 读
    //   bleTargetMac() 永远拿空 ⇒ 授权成功也显示未绑定、BLE 无法连接。
    if (s.mac.trim().length > 0 && Preferences.bleTargetMac().length === 0) {
      await Preferences.setBleTargetMac(s.mac.trim());
      Logger.add('[扫码] ✓ 已按云端权威值绑定车机 ' + s.mac.trim() + '（未绑定时直绑，与登录直取同源）');
    }
    // 同步给既有钥匙授权卡片（设置页展示用）
    // ★ 2026-10-19：key_token 是「是否已授权」的唯一判据（Preferences.keyAuthorized）。
    //   旧实现在 s.token 为空时会把 key_token 写成空 ⇒ 界面瞬间变"未授权"（掉线感）。
    //   这里用回退后的 keepToken，且 vin 为空时保留原值。
    const keepVin: string = s.vin.length > 0 ? s.vin : Preferences.keyVin();
    await Preferences.setKeyAuth(keepToken, keepVin);
    Logger.add('[扫码] 协议族已落盘 authBluetoothProtocol=' + proto +
      (proto === '0' ? '（老钥匙 → uid11 + 蓝牙密码）' : '（DK 新钥匙 → dk 认证）'));
    Logger.add('[扫码] ✓ 钥匙与会话已落盘（下次连接可静默刷新，无需再扫码）');
  }

  /**
   * 用已托管会话静默刷新钥匙（免扫码）。会话失效时返回失败说明，调用方再弹授权。
   */
  static async refreshSilently(context: common.UIAbilityContext): Promise<string> {
    if (!await BydKeyAuth.init(context)) {
      return '加密通道不可用';
    }
    let js: string = Preferences.scanGet(SESSION_KEY);
    if (js.length === 0) {
      return '本机还没有扫码授权记录';
    }
    let imei: string = WatchApiDeep.str(js, 'watch_imei');
    let encry: string = WatchApiDeep.str(js, 'encry_token');
    if (imei.length === 0 || encry.length === 0) {
      return '授权记录缺少关键字段';
    }
    let c: WatchApiClient = new WatchApiClient(imei);
    c.signToken = WatchApiDeep.str(js, 'sign_token');
    c.encryToken = encry;
    c.appChannel = WatchApiDeep.str(js, 'app_channel');
    c.identifier = WatchApiDeep.str(js, 'identifier');
    c.identifierType = WatchApiDeep.str(js, 'identifier_type');
    c.objective = WatchApiDeep.str(js, 'objective');
    c.vehicleBrand = WatchApiDeep.str(js, 'vehicle_brand');
    c.appVersion = WatchApiDeep.str(js, 'app_version');
    c.softType = WatchApiDeep.str(js, 'soft_type');
    c.terminalType = WatchApiDeep.str(js, 'terminal_type');
    try {
      let km: KeyMaterial | null = await BydKeyAuth.fetchKeyMaterial(c);
      if (km === null) {
        return '云端没给钥匙材料（dk 与蓝牙密码都没有）—— 通常是会话已被顶掉或过期，请重新扫码授权';
      }
      let s: KeyAuthSession = new KeyAuthSession();
      s.dk = km.dk;
      s.blueToothPassword = km.pwd;
      s.phone = km.phone;
      s.vin = km.vin;
      s.mac = km.mac;
      s.keyNo = km.keyNo;
      s.authProto = km.proto;
      s.family = (km.family === 'dk') ? 'dk' : 'legacy';
      s.autoType = km.autoType;
      s.energyType = km.energyType;
      s.tboxVersion = km.tboxVersion;
      s.airType = km.airType;
      s.token = c.encryToken;
      s.signToken = c.signToken;
      s.appChannel = c.appChannel;
      await BydKeyAuth.save(c, s);
      let famCn: string = (s.family === 'dk') ? 'DK 新钥匙' : '老钥匙';
      return '已用托管授权刷新钥匙（' + famCn +
        (s.dk.length > 0 ? ' · dk ' + BydKeyAuth.fp(s.dk) : ' · 无 dk') + '），无需再扫码';
    } catch (e) {
      return '刷新失败：' + (e as Error).message;
    }
  }

  static cancel(): void {
    // ★ 代际自增：正在跑的老会话会在下一个检查点自行退出（不能只置 running=false，
    //   否则会被紧接着的新 start() 把 running 置回 true 而"复活"——真机已实锤）。
    BydKeyAuth.gen++;
    BydKeyAuth.running = false;
    Logger.add('[扫码] 用户取消了授权');
  }

  /** 脱敏指纹（对齐安卓 fp）。 */
  static fp(s: string): string {
    if (s.length <= 10) {
      return 'len=' + s.length;
    }
    return s.substring(0, 6) + '…' + s.substring(s.length - 4) + '(' + s.length + '字符)';
  }

  private static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }
}

const WdkKeys: string[] = ['dk', 'bluetoothDk', 'watchBlueToothKey', 'empowerBluetoothKey'];
const WpwdKeys: string[] = ['blueToothPassword', 'bluetoothPassword', 'btPassword', 'shared_bt_password'];
/**
 * ★ 2.04-L 修复（2026-11-05 真机日志实锤）：云端 vehicleInfo 里的手机号字段名是
 *   **`phoneNumber`**（实测：{"phoneNumber": "1**********", "teleope…}），旧键表里没有它，
 *   于是 `pick()` 全部落空 → 日志「云端未下发手机号（uid11）」→ 老钥匙认证缺凭据。
 *   这不是"等待时间不够"，是键名漏了。
 */
const WphoneKeys: string[] = ['phoneNumber', 'phone_number', 'shared_bt_phone', 'phone',
  'mobile', 'phoneNo', 'userPhone', 'mobilePhone', 'bluetoothPhone', 'btPhone',
  'sharedBtPhone', 'ownerPhone', 'mobileNo', 'telephone', 'tel', 'account', 'username'];
const WprotoKeys: string[] = ['authBluetoothProtocol', 'bluetoothAuthProtocol', 'bluetooth_protocol'];
const WmacKeys: string[] = ['bluetoothMacAddress', 'btMacAddress'];
const WnoKeys: string[] = ['empowerBluetoothKeyNo', 'keyNumber'];
const WvinKeys: string[] = ['vin'];

/** 在响应全文里按键取值（对齐安卓 deepStr：任意层级深搜）。 */
class WatchApiDeep {
  static str(text: string, key: string): string {
    let out: string = '';
    let hit: boolean = false;
    if (text.length === 0) {
      return out;
    }
    try {
      JSON.parse(text, (k: string, v: Object) => {
        if (!hit && k === key && v !== null) {
          let s: string = String(v);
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

  /**
   * 归一成 11 位大陆手机号；不是手机号返回空串。
   * 兼容 "+86 150…"、"86150…"、"150-8574-1880" 等写法。
   */
  static normMobile(raw: string): string {
    let d: string = String(raw).replace(/[^0-9]/g, '');
    if (d.length > 11 && d.substring(0, 2) === '86') {
      d = d.substring(2);
    }
    if (d.length === 11 && d.substring(0, 1) === '1' && d.substring(1, 2) !== '0') {
      return d;
    }
    return '';
  }

  /**
   * 兜底：任何键名含 phone / mobile 的字段，只要值能归一成手机号就取。
   * 云端字段命名会变（phoneNumber / phone_number / mobilePhone…），写死键表迟早再漏。
   */
  static mobileByHint(text: string): string {
    let out: string = '';
    if (text.length === 0) {
      return out;
    }
    try {
      JSON.parse(text, (k: string, v: Object) => {
        if (out.length === 0 && k.length > 0 && v !== null && /phone|mobile/i.test(k)) {
          const m: string = WatchApiDeep.normMobile(String(v));
          if (m.length > 0) {
            out = m;
          }
        }
        return v;
      });
    } catch (e) {
      return '';
    }
    return out;
  }
}
