import { webview } from '@kit.ArkWeb';
import { uiMaterial } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { abilityAccessCtrl, common, Permissions, wantAgent, Want, WantAgent, ConfigurationConstant } from '@kit.AbilityKit';
import { bundleManager } from '@kit.AbilityKit';
import { batteryInfo } from '@kit.BasicServicesKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileIo } from '@kit.CoreFileKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { connection, access } from '@kit.ConnectivityKit';
import { ConfigStore } from '../common/ConfigStore';
import { SessionStore } from '../common/SessionStore';
// —— handmi 真实实现（与原生层共用同一套协议）——
import { BleDaemon, ControlOutcome } from '../service/BleDaemon';
import { SoundPlayer } from '../common/SoundPlayer';
import { Logger } from '../common/Logger';
import { SystemBars } from '../common/SystemBars';
import { CloudController } from '../controller/CloudController';
import { AppState, StateSnapshot, setNotifyPermRecheckHook } from '../common/AppState';
import { Theme } from '../common/Theme';
import { Preferences, KEYS } from '../common/Preferences';
import { BydAccount } from '../common/BydAccount';
import { CarAction, COMMANDS } from '../controller/CarCommands';
import { DkCarController, DkTestResult, DkCalEntry } from '../controller/DkCarController';
import { CarStatus, statusBrief, YES, NO, UNKNOWN } from '../model/CarStatus';
import { BydKeyAuth, KeyAuthSession, AuthPhase } from '../common/BydKeyAuth';
import { FoundDevices, FoundDevice } from '../ble/FoundDevices';
import { QrGenerator } from '../common/QrGenerator';
import { AdvParams } from '../proximity/AdvParams';
import { ScopeRecorder } from '../proximity/ScopeRecorder';
// ★ 2.05：报警中心（H5 警示条 / 一键确认）
import { AlarmCenter } from '../service/AlarmCenter';
import { CmdLogStore } from '../common/CmdLogStore';
import { DeviceLogSync } from '../common/DeviceLogSync';
import { DeviceLink, jsonStr } from '../device/DeviceLink';

const TAG = 'CarNativeBridge';

/** ArkTS 严格模式：嵌套对象字面量须由显式 interface 承载（onDiag 更新源回传）。 */
interface DiagUpdatePayload {
  ok: boolean;
  error?: string;
  url?: string;
}

/**
 * ★ 2026-10-26：邻近判定参数（原生 → H5 设置页「邻近判定（高级）」卡）。
 * nearN / farN 为**轮数**口径；winHits 是 24 轮窗口内的命中门槛；
 * enter / exit 只读（仍由蓝牙页波形上长按拖动改）。
 */
interface ProxTuneState {
  nearN: number;
  farN: number;
  winHits: number;
  enter: number;
  exit: number;
}

/** ArkTS 严格模式：嵌套对象字面量须由显式 interface 承载。 */
/**
 * 账户页「操作日志」条目（原生 → H5）。
 * ★ 2026-10-17：字段名按**安卓口径**给（cn / via / cost / uncertain / skipped），
 *   因为 H5 app.js 的 loadCmdLog() 是照安卓 WebBridge 的 JSON 写的，
 *   直接吐 CmdLogEntry（label / channel / costMs）前端一个字段都读不到。
 */
interface CmdLogDto {
  ts: number;
  action: string;
  cn: string;
  trigger: string;
  via: string;
  ok: boolean;
  detail: string;
  cost: number;
  uncertain?: boolean;
  skipped?: boolean;
  partial?: boolean;
  /** ★ 2026-10-31：自动触发时刻的信号 EMA（0/缺省 = 手动或无有效值，H5 不显示）。 */
  rssi?: number;
}

/** 扫码授权进度事件（原生 → Web 的 window.Q.onWatchQr 负载，phase 与 APK app.js 对齐）。 */
interface WatchQrPayload {
  phase: string;
  msg?: string;
  ok?: boolean;
  qr?: string;
  ver?: number;
  family?: string;
  dkFp?: string;
  silent?: boolean;
}

/**
 * 车况 brief（原生 → window.Q.onStatus 的负载，键名与 APK app.js renderStatus 消费口径一致）。
 * ★ 字段缺失 = 未上报（H5 一律 `!= null` 判有无，缺失即隐藏/显示"--"，不编数据）。
 * 口径照安卓 toAppBrief：windows 元素 true=关、door_open_n=开着的门数、
 * door_lock_*_n=锁/未锁的门数、trunk_open=true=开着、温度过滤哨兵后 -1 视为未上报。
 */
interface StatusBrief {
  ts?: number;
  fetch_ts?: number;
  model?: string;
  plate?: string;
  empty?: boolean;
  /** ★ 2026-10-17：本轮是空壳合并帧（沿用上次数值）⇒ 顶栏标「（缓存）」，对齐安卓。 */
  stale?: boolean;
  battery?: number;
  ev_range?: number;
  fuel?: number;
  fuel_range?: number;
  mileage?: number;
  hev_mileage?: number;
  speed?: number;
  consumption?: number;
  in_car_temp?: number;
  out_car_temp?: number;
  ac_set_temp?: number;
  coolant_temp?: number;
  online?: boolean;
  online_known?: boolean;
  locked?: boolean;
  engine_on?: boolean;
  air_on?: boolean;
  charging?: boolean;
  /** 充电分档（安卓 charge_phase 同口径）：charging / gun / off / unknown */
  charge_phase?: string;
  charge_gun?: boolean;
  charge_state_raw?: number;
  charge_rate?: number;
  charge_tip?: string;
  charge_left_min?: number;
  /** powerGear 原值 + 整车状态码（H5 详情页可显示，且是 engine_on 的判定依据） */
  power_gear?: number;
  vehicle_state?: number;
  windows?: Array<boolean>;
  windows_known?: number;
  windows_open_n?: number;
  /** ★ 2026-10-24：车窗聚合态（true=全关 / false=未全关 / 缺省=未上报）。 */
  window_closed?: boolean;
  door_open_known?: number;
  door_open_n?: number;
  door_lock_locked_n?: number;
  door_lock_unlocked_n?: number;
  trunk_open?: boolean;
  tires?: Array<number>;
}

/**
 * 前端 JS 通过 `window.AndroidBridge.<method>(...)` 调用本对象。
 * 命名与原有 WebBridge.kt 保持一致，以便 assets/ui/app.js 无需改动即可复用。
 *
 * 通道类方法（控车/状态/登录/蓝牙）全部转发到 handmi 真实实现：
 * BleDaemon（控车出口，蓝牙优先→云端兜底→车身回执）、AppState（全局车况/状态）、
 * CloudController（云登录/车况）。本地能力（配置/权限/电量/日志导出）由本桥实现。
 * 版本检查：checkUpdateNow / ignoreUpdate / openUpdateUrl 三个接口，
 *   更新源来自 ConfigStore.getUpdateUrl（须为自有 HTTPS）。
 */
export class CarNativeBridge {
  // ★ 2026-10-25：进程启动时刻（类首次加载即记录）——「后台运行」行据此计算连续运行时长。
  //   进程被杀重启后从零累计，如实反映本次连续存活。
  static readonly procStartMs: number = Date.now();

  static readonly METHOD_LIST: Array<string> = [
    'advParams', 'advSet', 'alarmAck', 'alarmState', 'autoStartSteps', 'batteryIgnored', 'bleLock', 'bleState',
    'bleUnlock', 'bleBindDevice', 'bleUnbind', 'carBtPaired',
    'checkUpdateNow', 'chrome', 'chromeReady', 'cmd', 'cmdLog',
    'cmdLogClear', 'cmdLogSyncDevice', 'config', 'dkCalCommit', 'dkCalRemove', 'dkCalSend', 'dkCalState',
    'energy', 'getCarName', 'materialState',
    'haptic', 'hasBlePerm', 'ignoreUpdate', 'isHuaweiLike', 'keepAliveReport', 'keeperStart',
    'getLegacyPhone', 'keeperStop', 'legacyPrepare', 'localMinutes', 'setLegacyPhone', 'loginFlow', 'logoutAccount', 'logUploadNow',
    'openAutoStart', 'openAppDetails', 'openKeepAliveFix', 'openNotifySettings', 'openUpdateUrl', 'notifyPermState', 'permState', 'pickImage',
    'requestBattery', 'requestBlePerm', 'requestPerm', 'runtimeState', 'saveConfig',
    'scopeHistory', 'scopeKeepAwake', 'setAutoAll', 'setAutoFar', 'setAutoNear', 'setBars',
    'setCarName', 'setLockSteps', 'setRssiEnter', 'setRssiExit',
    'setSoundEnabled', 'setTempPark',
    'sndTest', 'getSndVolume', 'setSndVolume',
    'setNearTrend', 'setNearTrendWin', 'setAlwaysConn',
    'setPostLockPower', 'setPostLockPowerMin',
    'setNightMode', 'setNightWindow', 'setDogMode', 'setDogFeed', 'proxTune', 'setProxTune',
    'status', 'statusFresh', 'sysDark',
    'version', 'watchHasSession', 'watchKeyRefresh', 'watchQrCancel', 'watchQrStart',
    'proximityStart', 'proximityStop'
  ];

  private controller: webview.WebviewController;
  private ctx: common.UIAbilityContext | null = null;
  private logs: Array<string> = [];
  /** 扫码授权心跳定时器（期间每 2.5s 喂前端 4s watchdog，防出码网络慢被误判超时强制重启）。 */
  private watchQrHeartbeat: number = -1;
  /** 扫码授权整体超时定时器（出码超时兜底：BydKeyAuth 网络失败 6 轮会静默结束无回调）。 */
  private watchQrTimeout: number = -1;
  /** 当前换码序号（对齐 APK：每轮自动换新码 ver+1）。 */
  private watchQrVer: number = 1;
  /** 上一次推给 Web 的 brief 原文（同一快照不重复跨桥）。 */
  private lastStatusJson: string = '';
  /** 主动刷新防抖：`statusFresh` 被 H5 连点时最多 3 秒触发一次云端查询。 */
  private lastFreshKickAt: number = 0;
  /** 上一次随 bleState 推出的触发标注版本号（不变就不重复塞 triggers，省跨桥带宽）。 */
  private lastTrigRev: number = -1;

  // ★ 1.86（被杀后台排查）：通知授权推送去重（状态没变不重复跨桥；null=强制下一拍必推）
  private lastNotifyPermBlocked: boolean | null = null;

  /** ★ 2026-12-13：正在把设备日志并进台账（Q:status + Q:log 要 1~3 秒，防重入） */
  private devLogSyncing: boolean = false;

  /** ★ 2.05L：原生玻璃壳的状态回调（页面把 H5 推来的 page/dark/mat… 落到 ArkUI 状态）。 */
  private chromeHook: ((payload: string) => void) | null = null;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  /** 注入 UIAbilityContext（权限 / 电量 / 保活等系统能力需要）。 */
  setContext(ctx: common.UIAbilityContext): void {
    this.ctx = ctx;
  }

  /** ★ 2.05L：注册壳状态回调（由 pages/Index 注入）。 */
  setChromeHook(cb: (payload: string) => void): void {
    this.chromeHook = cb;
  }

  /**
   * ★ 2.05L：H5 → 原生壳的状态通道。
   *   H5 在「切页 / 换主题 / 改音效 / 调材质档」时调一次，原生据此重排玻璃壳。
   *   格式：page=home;dark=1;snd=1;mat=2;matoff=0（H5 侧已 encodeURIComponent）。
   */
  chrome(payload: string): string {
    hilog.info(0x0000, TAG, 'chrome %{public}s', payload);
    try {
      const cb = this.chromeHook;
      if (cb !== null) {
        cb(payload);
      }
    } catch (e) {
      hilog.warn(0x0000, TAG, 'chrome hook failed: %{public}s', (e as Error).message);
    }
    return '{"ok":true}';
  }

  /** ★ 2.05L：H5 用它判断"当前是不是原生玻璃壳"，是才隐藏自带顶栏/底栏。 */
  chromeReady(): string {
    return JSON.stringify({ ok: true, native: true });
  }

  /**
   * 查询系统沉浸光感的能力与当前生效档 —— 给 H5「外观与光感」卡片显示说明用。
   *
   * 返回：
   *   supported   设备是否支持沉浸式材质（不支持时 UI 提示会退化为半透明底色）
   *   sysLevel    设备算力档映射：2 高算力 / 1 中算力 / 0 低算力
   *   sysLevelCn  算力档中文名
   *   mode        当前模式 auto/strong/mid/weak/off
   *   level       当前实际用的材质档 0 弱 / 1 均衡 / 2 强
   *   levelCn     当前档位中文名
   *
   * ★ 「跟随系统」时 level 由 getGlobalMaterialLevel 决定 —— 这是系统设置里
   *   沉浸光感开关影响到的部分；应用自己选强/均衡/弱时 level 就是用户选的。
   */
  materialState(): string {
    let supported: boolean = false;
    let sysLevel: number = 1;
    try {
      supported = uiMaterial.isImmersiveMaterialSupported();
    } catch (e) {
      supported = false;
    }
    try {
      const lv: number = uiMaterial.getGlobalMaterialLevel();
      sysLevel = lv === 0 ? 2 : (lv === 1 ? 1 : 0);
    } catch (e) {
      sysLevel = 1;
    }
    const sysCn: string[] = ['低算力', '中算力', '高算力'];
    return JSON.stringify({
      ok: true,
      supported: supported,
      sysLevel: sysLevel,
      sysLevelCn: sysCn[sysLevel],
      device: sysLevel === 2 ? 'exquisite' : (sysLevel === 1 ? 'gentle' : 'smooth')
    });
  }

  private context(): common.UIAbilityContext | null {
    return this.ctx;
  }

  private addLog(line: string): void {
    this.logs.push('[' + new Date().toISOString().slice(11, 19) + '] ' + line);
    if (this.logs.length > 200) {
      this.logs.shift();
    }
  }

  /** 查询单个权限是否已授予（abilityAccessCtrl）。 */
  private checkPerm(perm: Permissions): boolean {
    const ctx = this.context();
    if (ctx === null) {
      return false;
    }
    try {
      const at = abilityAccessCtrl.createAtManager();
      const g = at.checkAccessTokenSync(ctx.applicationInfo.accessTokenId, perm);
      return g === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
    } catch (e) {
      hilog.error(0x0000, TAG, 'checkPerm failed: %{public}s', JSON.stringify(e));
      return false;
    }
  }

  /**
   * ★ 2026-10-19（用户：「车辆tab车型图片修改为长按可以自定义车辆图片，双击复原」）：
   * 旧实现是个半成品 —— 只回 {imgSelected:true,size} 通知、从不回图片数据，
   * 而 H5 pickCarImage() 等的是 dataUrl ⇒ 鸿蒙端「长按换图」整条链路从接入那天起就是断的。
   * 现在补全：解码 → 长边压到 2560（与安卓口径一致）→ JPEG 打包（质量自适应，兜到 ≤3.2MB）
   * → util.Base64Helper 编码 → window.Q.onDiag({carImagePicked, dataUrl}) 回传。
   */
  private async readAsDataUrl(uri: string): Promise<void> {
    let src: image.ImageSource | null = null;
    let pm: image.PixelMap | null = null;
    let fd: number = -1;
    try {
      const f = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      fd = f.fd;
      src = image.createImageSource(fd);
      if (src === null) {
        throw new Error('createImageSource 返回空');
      }
      const info: image.ImageInfo = await src.getImageInfo();
      const long: number = Math.max(info.size.width, info.size.height);
      const scale: number = long > 2560 ? 2560 / long : 1;
      const dw: number = Math.round(info.size.width * scale);
      const dh: number = Math.round(info.size.height * scale);
      pm = await src.createPixelMap({ desiredSize: { width: dw, height: dh } });
      const packer: image.ImagePacker = image.createImagePacker();
      let q: number = 95;
      let out: ArrayBuffer = await packer.packing(pm, { format: 'image/jpeg', quality: q });
      while (out.byteLength > 3200000 && q > 55) {
        q -= 20;
        out = await packer.packing(pm, { format: 'image/jpeg', quality: q });
      }
      const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(out));
      const dataUrl: string = 'data:image/jpeg;base64,' + b64;
      hilog.info(0x0000, TAG, 'readAsDataUrl ok %{public}dx%{public}d q%{public}d %{public}dKB',
        dw, dh, q, out.byteLength >> 10);
      this.pushJs('window.Q && window.Q.onDiag && window.Q.onDiag(' +
        JSON.stringify({ carImagePicked: true, dataUrl: dataUrl }) + ');');
    } catch (e) {
      hilog.error(0x0000, TAG, 'readAsDataUrl failed: %{public}s', JSON.stringify(e));
      this.pushJs('window.Q && window.Q.onDiag && window.Q.onDiag(' +
        JSON.stringify({ carImagePicked: false, error: String(e) }) + ');');
    } finally {
      try { pm?.release(); } catch (e) {}
      try { src?.release(); } catch (e) {}
      if (fd >= 0) { try { fileIo.closeSync(fd); } catch (e) {} }
    }
  }

  onAttached(): void {
    hilog.info(0x0000, TAG, 'JSBridge attached (AndroidBridge injected)');
    // ★ 1.86（被杀后台排查）：页面就绪即推送通知授权状态 —— 授权未开时 H5 顶栏
    //   显示引导条（自愈「一键恢复」通知、暂停提醒全依赖通知，授权未开=自愈空转）。
    //   并把复查钩子注册进 AppState（.ts 侧禁 import .ets，经钩子中转；
    //   MainAbility.onForeground fire → 用户在系统设置开完通知回来自动撤条）。
    setNotifyPermRecheckHook((): void => { this.pushNotifyPerm(); });
    this.pushNotifyPerm();
    // ★ 车况推送修复（2026-10-17 真机）：H5 refreshStatus 调完 status/statusFresh 后
    //   等 window.Q.onStatus 回推，旧实现从未推过 → 主界面车况永远空白。
    //   注册 AppState 监听：车况一更新立即推 Web（addListener 会立刻回推当前态）。
    AppState.addListener((snap: StateSnapshot): void => {
      this.pushStatusToWeb(snap.carStatus);
      // ★ 2026-10-17：安卓侧 onBleState 心跳式推送（renderBle 挂在上面），
      //   旧实现从未推 ⇒ 蓝牙页状态/车机绑定显示只在进页面那一刻拉一次。
      //   状态一变即推（推送频率由 AppState.push 的节奏决定，与安卓同源）。
      try {
        this.pushJs('window.Q && window.Q.onBleState && window.Q.onBleState(' +
          this.bleState() + ');');
      } catch (e) {
        hilog.warn(0x0000, TAG, 'push onBleState failed: %{public}s', JSON.stringify(e));
      }
    });
  }

  /**
   * ★ 1.86：H5 启动时主动拉取通知授权状态（同步）。
   * 为什么必须有拉取：onAttached 的推送早于 H5 app.js 求值（真机实测引导条不出现，
   * window.Q && 守卫静默跳过）——推送只兜状态变更，首帧显示靠 H5 init 主动拉。
   */
  notifyPermState(): string {
    try {
      return JSON.stringify({ blocked: !notificationManager.isNotificationEnabledSync() });
    } catch (e) {
      return JSON.stringify({ blocked: false });
    }
  }

  /**
   * ★ 1.86（被杀后台排查·方案A）：通知授权状态查询并推送 H5。
   *
   * 背景：2026-10-30 拉取真机 app.log 实锤 —— 通知授权从未开启（每次启动
   * code=1600001），长时任务暂停提醒（00:50:33 Notification disabled）与
   * WorkScheduler 自愈「一键恢复」通知全部发不出 → 夜间进程被杀后整夜躺尸。
   * 方案A = 授权未开时在 H5 顶栏下方常驻引导条，让自愈层先能「发声」。
   *
   * 去重：状态没变不重复推（pushNotifyPerm 自带 lastNotifyPermBlocked 指纹）。
   */
  pushNotifyPerm(): void {
    try {
      notificationManager.isNotificationEnabled().then((enabled: boolean) => {
        const blocked: boolean = !enabled;
        if (this.lastNotifyPermBlocked === blocked) {
          return;
        }
        this.lastNotifyPermBlocked = blocked;
        hilog.info(0x0000, TAG, 'notifyPerm blocked=%{public}s → push', String(blocked));
        if (blocked) {
          Logger.add('[通知] 授权未开启 —— 暂停提醒/一键恢复通知发不出（顶栏可引导开启）');
        }
        this.pushJs('window.Q && window.Q.onNotifyPerm && window.Q.onNotifyPerm(' +
          JSON.stringify({ blocked: blocked }) + ');');
      }).catch((e: object) => {
        hilog.warn(0x0000, TAG, 'isNotificationEnabled failed: %{public}s', JSON.stringify(e));
      });
    } catch (e) {
      hilog.warn(0x0000, TAG, 'pushNotifyPerm failed: %{public}s', (e as Error).message);
    }
  }

  /**
   * ★ 1.86：H5「去开启」按钮 → 拉起本应用的半模态通知设置页（API13+，stage 模型）。
   * 半模态关闭后自动复查授权并重推（用户在里面开了通知 → 引导条立即消失）。
   */
  openNotifySettings(): string {
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ ok: false, err: 'no context' });
    }
    try {
      notificationManager.openNotificationSettings(ctx).then(() => {
        Logger.add('[通知] 通知设置页已关闭 → 复查授权状态');
        // 关闭后强制重推一拍（状态可能已翻转）
        this.lastNotifyPermBlocked = null;
        setTimeout(() => { this.pushNotifyPerm(); }, 500);
      }).catch((e: object) => {
        Logger.add('[通知] 打开通知设置失败：' + JSON.stringify(e));
      });
      return JSON.stringify({ ok: true });
    } catch (e) {
      return JSON.stringify({ ok: false, err: (e as Error).message });
    }
  }

  /** 三态 → boolean | undefined（未上报就不进 brief，H5 按 != null 判有无）。 */
  private tri(v: number): boolean | undefined {
    if (v === YES) return true;
    if (v === NO) return false;
    return undefined;
  }

  /** 把 CarStatus 按安卓 toAppBrief 口径转 H5 brief 并推 window.Q.onStatus。 */
  private pushStatusToWeb(s: CarStatus): void {
    if (s.updateAt <= 0) {
      return; // 从未取到真实车况不推（推了会让 H5 弹"未配置服务器"红字）
    }
    // ★ 2026-10-17：ts 用**快照时间**而不是 Date.now() —— H5 靠 brief 指纹去重
    //   （"静默轮询回推同一份缓存，指纹不变不重绘"），旧实现每次推都换 ts ⇒
    //   指纹恒变 ⇒ 页面每秒重绘 4 次。同一份车况现在字节完全一致。
    // ★ 2026-10-24（用户「云数据在每次手动下拉界面时同步刷新」）：
    //   fetch_ts 从 dataTime（车端测量时刻，车不重新上报就永不变）改为
    //   「最近一次真实取到云端车况的时刻」（CloudController.lastOkAt）——
    //   每次真取数都会变，顶栏「刷新于」动得起来；静默轮询回推缓存时它不变
    //   ⇒ H5 指纹去重照常工作，不会闪屏。ts 仍用 dataTime（「数据时间」行口径）。
    const dataTs: number = s.dataTime > 0 ? s.dataTime * 1000 : s.updateAt;
    const fetchTs: number = CloudController.shared().lastOkAt() > 0
      ? CloudController.shared().lastOkAt() : dataTs;
    hilog.info(0x0000, TAG, '[桥] pushStatus fetchTs=%{public}s dataTs=%{public}s lastOk=%{public}s',
      String(fetchTs), String(dataTs), String(CloudController.shared().lastOkAt()));
    // ★ 2026-10-17：车型/车牌**实时读盘**（Preferences）优先，AppState 只作兜底。
    //   车型来自「车辆列表」接口，比车况晚回来；旧实现只读 AppState 缓存 ⇒
    //   首次推送时 model 恒空 ⇒ Hero 卡一直显示「BYD 控车」而不是云端车辆名。
    const modelNow: string = Preferences.vehModel();
    const plateNow: string = Preferences.vehPlate();
    const b: StatusBrief = {
      ts: dataTs,
      fetch_ts: fetchTs,
      empty: false,
      model: modelNow.length > 0 ? modelNow : AppState.vehModel,
      plate: plateNow.length > 0 ? plateNow : AppState.vehPlate
    };
    if (s.battery >= 0) b.battery = Math.round(s.battery);
    if (s.rangeKm >= 0) b.ev_range = Math.round(s.rangeKm);
    if (s.fuelPercent >= 0) b.fuel = Math.round(s.fuelPercent);
    if (s.fuelRangeKm >= 0) b.fuel_range = Math.round(s.fuelRangeKm);
    if (s.odometerKm >= 0) b.mileage = Math.round(s.odometerKm);
    if (s.hevMileageKm >= 0) b.hev_mileage = Math.round(s.hevMileageKm);
    if (s.speedKmh >= 0) b.speed = Math.round(s.speedKmh);
    if (s.consume >= 0) b.consumption = Math.round(s.consume);
    if (s.inCarTemp >= 0) b.in_car_temp = s.inCarTemp;
    if (s.outCarTemp >= 0) b.out_car_temp = s.outCarTemp;
    if (s.acSetTemp >= 0) b.ac_set_temp = s.acSetTemp;
    if (s.coolantTemp >= 0) b.coolant_temp = s.coolantTemp;
    if (s.chargeLeftMin >= 0) b.charge_left_min = s.chargeLeftMin;
    const on = this.tri(s.online);
    if (on !== undefined) {
      b.online = on;
      b.online_known = true;
    }
    // ★ 2026-10-17：空壳合并帧 ⇒ 顶栏标「（缓存）」（安卓同款 stale 口径）。
    if (s.staleFrame === true) {
      b.stale = true;
    }
    const lk = this.tri(s.locked);
    if (lk !== undefined) b.locked = lk;
    const eg = this.tri(s.engineOn);
    if (eg !== undefined) b.engine_on = eg;
    const ac = this.tri(s.acOn);
    if (ac !== undefined) b.air_on = ac;
    const cg = this.tri(s.charging);
    if (cg !== undefined) b.charging = cg;
    // ★ 2026-10-17 真机修复（「充电状态反馈不对」/「启动状态反馈不对」）：
    //   H5 的充电文案**优先读 charge_phase**（app.js:835 `b.charge_phase || ...`），
    //   旧实现从没给过 ⇒ 只能退回 b.charging 猜，而原生 charging 又是 `chargeState>0`
    //   的宽口径 ⇒ 插枪未充（15）被显示成「正在充电」。这里按安卓 toAppBrief 补齐：
    //   charge_phase / charge_gun / charge_state_raw / charge_rate / charge_tip。
    if (s.chargePhase.length > 0) b.charge_phase = s.chargePhase;
    const gun = this.tri(s.chargeGun);
    if (gun !== undefined) b.charge_gun = gun;
    if (s.chargeRaw >= 0) b.charge_state_raw = s.chargeRaw;
    if (s.chargeRate >= 0) b.charge_rate = s.chargeRate;
    if (s.chargeTip.length > 0) b.charge_tip = s.chargeTip;
    //   engine_on 同理：安卓只在 powerGear 1/3 时给值，其余为 null（未上报）。
    //   把 power_gear 一并给出，H5 才能显示「挡位」而不是凭一个布尔猜。
    if (s.powerGear >= 0) b.power_gear = s.powerGear;
    if (s.vehState >= 0) b.vehicle_state = s.vehState;
    const tk = this.tri(s.trunkClosed);
    if (tk !== undefined) b.trunk_open = !tk;
    // 车门开合（★ 2.05：优先用逐扇统计，H5 才能显示"N 扇开着"；
    //   旧实现只给 known=1/0，开着时反而没有数量，H5 只能显示一个模糊状态）。
    if (s.doorKnownN > 0) {
      b.door_open_known = s.doorKnownN;
      b.door_open_n = s.doorOpenN >= 0 ? s.doorOpenN : 0;
    } else if (s.doorClosed === YES) {
      b.door_open_known = 4;
      b.door_open_n = 0;
    } else if (s.doorClosed === NO) {
      b.door_open_known = 4;
      b.door_open_n = 1;
    }
    // 门锁（locked=四门锁三态）：已锁=4/0；未锁按 0/4 聚合（H5 显示"N 扇未锁"）
    if (s.locked === YES) {
      b.door_lock_locked_n = 4;
      b.door_lock_unlocked_n = 0;
    } else if (s.locked === NO) {
      b.door_lock_locked_n = 0;
      b.door_lock_unlocked_n = 4;
    }
    // 车窗（windowClosed 三态）：★ 2026-10-24（用户「车况详情中的车窗状态读取云端车辆车窗状态」）
    //   车窗行固定读**云端最近一帧**（AppState.cloudWin*，云端有逐扇 0/1，能如实数出
    //   「N 扇开启」）—— AppState.carStatus 是「最后写入者赢」，蓝牙帧整帧覆盖云端帧
    //   且蓝牙侧车窗只有聚合三态、经常缺失，旧实现车窗行会跟着蓝牙帧起伏。
    //   云端从未给过车窗 → 回退当前快照（老口径，宁缺毋滥）。
    let wc: number = AppState.cloudWinClosed;
    let wo: number = AppState.cloudWinOpenN;
    const wk: number = AppState.cloudWinKnownN;
    if (wc === UNKNOWN) wc = s.windowClosed;
    if (wk < 0) wo = -1;
    if (wc === YES) {
      b.windows = [true, true, true, true];
      b.windows_known = 4;
      b.windows_open_n = 0;
      b.window_closed = true;
    } else if (wc === NO) {
      b.window_closed = false;
      // NO 必然是云端某扇明确报 2（开着）⇒ wo ≥ 1，给 H5「N 扇开启」
      b.windows_known = wk > 0 ? wk : 1;
      b.windows_open_n = wo > 0 ? wo : 1;
    }
    // 胎压（4 轮 kPa，齐全才给，避免半截数组）
    if (s.tireFL >= 0 && s.tireFR >= 0 && s.tireRL >= 0 && s.tireRR >= 0) {
      b.tires = [Math.round(s.tireFL), Math.round(s.tireFR),
        Math.round(s.tireRL), Math.round(s.tireRR)];
    }
    // ★ 2026-10-17 真机修复（"车况刷新失败：读取车况失败"）：
    //   安卓 WebBridge 推的是 {"ok":true,"brief":{...}} 包装（见反编译 WebBridge.java
    //   `var1_1.put("ok",true); var1_1.put("brief",var7_6)`），H5 onStatus 判据正是
    //   `r.ok && r.brief`。旧实现推裸 brief ⇒ 判据永不成立 ⇒ 每次都走失败分支
    //   弹"读取车况失败"。这里补上与安卓一致的包装（字符串拼接规避 ArkTS 类型限制）。
    // ★ 原生侧同样去重：同一份快照不重复跨桥（H5 侧也有一道指纹去重）。
    const body: string = JSON.stringify(b);
    if (body === this.lastStatusJson) {
      return;
    }
    this.lastStatusJson = body;
    this.pushJs('window.Q && window.Q.onStatus && window.Q.onStatus(' +
      '{"ok":true,"brief":' + body + '});');
  }

  /** 向页面 window.Q 推送事件（原生→JS 回传通道）。 */
  /**
   * 向 window.Q.<fn> 推一个 JSON **字符串**（等价安卓 runJavaScript 的转义）。
   *
   * ★ H5 里每个 Q.onXxx 的第一行都是 `json(s, {})` 即 `JSON.parse(s)` ——
   *   传对象字面量会解析失败并静默回落 `{}`（状态栏/蓝牙态永远不更新）。
   */
  private pushJson(fn: string, payloadJson: string): void {
    this.pushJs('window.Q && window.Q.' + fn + ' && window.Q.' + fn + '(' +
      JSON.stringify(payloadJson) + ');');
  }

  private pushJs(js: string): void {
    try {
      this.controller.runJavaScript(js);
    } catch (e) {
      hilog.warn(0x0000, TAG, 'pushJs failed: %{public}s', JSON.stringify(e));
    }
  }

  // ============ 已实现：配置 / 界面 / 设备信息 ============

  /**
   * 版本信息（设置页「关于 → 版本」/ 底部常驻版本行）。
   *
   * ★★★ 2026-10-17 修复（用户：「设置界面的版本号不显示，补充为 1.0(1.0)」）：
   *   旧实现回的是 { versionName, versionCode }，而 H5 renderAboutChangelog() 读的是
   *   `v.name` / `v.code` —— 字段名对不上 ⇒ 界面恒显示 `-- (--)`。
   *   现在两个口径都给（name/code 为主，versionName/versionCode 兼容安卓桥），
   *   并且**不再硬编码**：直接从 bundleManager 读本机安装包的真实版本
   *   （app.json5 的 versionName=1.0 / versionCode=1 ⇒ 界面「1.0(1.0)」），
   *   以后改版本号只改 app.json5 一处，不会出现"包是新的、界面还是旧号"。
   */
  version(): string {
    let name: string = '1.71';
    let code: number = 71;
    try {
      const info = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
      if (info.versionName && info.versionName.length > 0) { name = info.versionName; }
      const c: number = info.versionCode;
      if (c > 0) { code = c; }
    } catch (e) {
      hilog.warn(0x0000, TAG, 'version read failed: %{public}s', (e as Error).message);
    }
    return JSON.stringify({
      ok: true, name: name, code: code,
      versionName: name, versionCode: code,
      platform: 'HarmonyOS', api: '26'
    });
  }

  isHuaweiLike(): string {
    // ★ 2.05：鸿蒙设备本身就是华为/荣耀体系，2.04 这里恒 false 会让
    //   H5 的"保活引导"走错分支（安卓才需要区分厂商）。直接给 true。
    return JSON.stringify({ok:true,value: true});
  }

  /** ★ 2.05：当前未处理的报警（空字符串 = 无）。 */
  alarmState(): string {
    try {
      return AlarmCenter.currentJson();
    } catch (e) {
      return '';
    }
  }

  /** ★ 2.05：用户确认停止报警（H5 警示条上的"知道了"）。 */
  alarmAck(): string {
    try {
      if (this.ctx !== null) {
        AlarmCenter.ack(this.ctx).catch((e: Error) => {
          Logger.add('[报警] H5 停止失败：' + e.message);
        });
      }
      return JSON.stringify({ ok: true });
    } catch (e) {
      return JSON.stringify({ ok: false });
    }
  }

  sysDark(): string {
    // ★ 2.05L：「跟随系统」必须跟着系统走。
    //   2.05 读 ctx.config.colorMode，但那是 ability 创建时的快照 ——
    //   系统在运行中切深浅色，这里不会更新，界面就一直停在旧值。
    //   现在改读 Theme.sysDark（由 Index 里的 environment 监听实时刷新）。
    return JSON.stringify({ ok: true, dark: Theme.systemDark() });
  }

  config(): string {
    // ★ 真机修复（2026-10-17）：H5 首帧同步调本方法、用 byd_user 决定是否启动云轮询。
    //   旧实现同步只回 {ok:true}、异步经 onConfig 回填 —— 但 H5 没实现 onConfig 处理器，
    //   ⇒ byd_user 永远为空 ⇒ 云端轮询永不启动 ⇒ 主界面车况永远空白。
    //   现在：同步返回缓存配置；缓存未热时异步取后仍补推 onConfig 兜底。
    const cached: string = ConfigStore.getCachedRaw();
    if (cached.length > 0) {
      return cached;
    }
    ConfigStore.getRaw().then((raw: string): void => {
      if (raw.length > 0) {
        this.pushJs('window.Q && window.Q.onConfig && window.Q.onConfig(' + raw + ');');
      }
    }).catch((): void => {
      // 忽略：缓存热身后下一次调用即可同步返回
    });
    return JSON.stringify({ok:true});
  }

  saveConfig(json: string): string {
    if (json === undefined || json === '') {
      return JSON.stringify({ok:false,error:'empty config'});
    }
    ConfigStore.setRaw(json).then(() => {
      hilog.info(0x0000, TAG, 'config saved');
    });
    return JSON.stringify({ok:true,saved: true});
  }

  getCarName(): string {
    // Web 端 carNameOv() 直接把返回值当车名显示（不 JSON.parse）——
    // 必须返回纯字符串，否则顶栏会显示 "{ok:true,name:…}" 的原始 JSON。
    //
    // ★ 2026-10-17 真机修复（用户：「车机卡片中的 BYD 控车更新为云端的车辆名称」）：
    //   H5 的约定是 **'' = 未自定义**（app.js:3252 `null=没取过；''=未自定义`），
    //   且自定义名优先级最高（renderCarTitle 第一行 `if (ov) return`）。
    //   旧实现没自定义时兜底回 'BYD 控车' ⇒ H5 把它当成用户自定义名 ⇒
    //   云端车辆名（唐L DM-p）永远显示不出来。必须返回空串让 H5 走车型组合逻辑。
    return Preferences.carName();
  }

  setCarName(name: string): string {
    const v: string = (name || '').trim();
    Preferences.setCarName(v).then(() => {
      hilog.info(0x0000, TAG, '自定义车名已保存 len=%{public}d', v.length);
    });
    return JSON.stringify({ok:true,name: v});
  }

  /**
   * 离开自动锁车的附加步骤落盘（H5 #lockSteps 复选框 → call('setLockSteps','windows,off')）。
   * ★ 2026-10-27：随「三件套」恢复；空串 = 只锁车。脏值（ac_off 等）由
   *   Preferences.setLockStepsSel 统一清洗，这里只做透传 + 回读校验。
   */
  setLockSteps(arg: string): string {
    const raw: string = (arg || '').trim();
    Preferences.setLockStepsSel(raw).then(() => {
      hilog.info(0x0000, TAG, 'lockSteps 已保存: %{public}s', Preferences.lockStepsSel());
    });
    return JSON.stringify({ok:true,steps: Preferences.lockStepsSel()});
  }

  setSoundEnabled(arg: string): string {
    // ★ 1.78 修复：1.75 起这里只回显没落盘，重启后音效开关回默认 —— 现在真正持久化。
    Preferences.setSoundEnabled(arg === '1');
    return JSON.stringify({ok:true,enabled: arg === '1'});
  }

  /**
   * ★ 1.78：提示音音量可调（H5 连点 🔊 5 次弹音量设置，拖动即存）。
   * vol ∈ 0~1，存 snd_volume；SoundPlayer 播放时读内存值，改完下一条提示音立即生效。
   */
  getSndVolume(_arg: string): string {
    return JSON.stringify({ok:true, vol: SoundPlayer.getVolume()});
  }

  setSndVolume(arg: string): string {
    const v: number = parseFloat(arg);
    SoundPlayer.setVolumeUser(v);
    return JSON.stringify({ok:true, vol: SoundPlayer.getVolume()});
  }

  /**
   * ★ 1.75：提示音试听（H5 长按右上角 🔊 触发）。
   * arg = 'unlock' | 'lock'，直接走正式播放通道（SoundPlayer.forAction），
   * 听到的就是控车成功时那一条 —— 不绕道、不用假音源，验证即所见。
   */
  sndTest(arg: string): string {
    const act: string = arg === 'lock' ? 'lock' : 'unlock';
    SoundPlayer.forAction(act).catch((e: Error) => {
      Logger.add('[提示音] 试听异常：' + e.message);
    });
    return JSON.stringify({ok:true, act: act});
  }

  // ★ 2026-10-25（用户）：setMediaStyle 随「通知改媒体形态」开关删除，通知固定普通形态。
  /** 走近自动解锁开关（H5 swNear → call('setAutoNear','1'/'0')；旧版无此方法 ⇒ 点击静默失效）。 */
  setAutoNear(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setAutoNear(on);
    return JSON.stringify({ok:true,autoNear: on});
  }

  /** 离开自动锁车开关（H5 swFar → call('setAutoFar','1'/'0')）。 */
  setAutoFar(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setAutoFar(on);
    return JSON.stringify({ok:true,autoFar: on});
  }

  /**
   * ★ 2.05L：走近自动解锁 + 离开自动锁车 的**总开关**
   *   （首页「车辆控制」标题行右侧的小开关 → H5 swAutoAll → call('setAutoAll','1'/'0')）。
   *
   * ★ 设计要点：**不引入第三份状态**，而是**同时写两个既有开关**
   *   （auto_near / auto_far）。这样：
   *     · BleDaemon 的判定逻辑零改动（它本来就各判各的）；
   *     · 蓝牙页「控车设置」里那两个子开关会自然同步显示；
   *     · 不存在"总开关关了但子开关还是开"的状态不一致。
   *
   * 返回：{ok, autoNear, autoFar} —— 供 H5 立即回显两个子开关的最终状态。
   */
  setAutoAll(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setAutoNear(on);
    Preferences.setAutoFar(on);
    return JSON.stringify({
      ok: true,
      autoNear: on,
      autoFar: on
    });
  }

  /** 临时下车开关（H5 swTempPark → call('setTempPark','1'/'0')）。生效逻辑在 BleDaemon.autoAction。 */
  setTempPark(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setTempPark(on);
    return JSON.stringify({ok:true,tempPark: on});
  }

  /**
   * ★ 3.16.22「趋势解锁」开关（H5 swNearTrend → call('setNearTrend','1'/'0')）。
   *
   * 开 = FAR 态下不再只看「EMA 是否上穿 enter 阈值」，只要
   * 「当前 EMA − 趋势窗内最低值 ≥ 8dB 且不是单点跳变」也认走近（解锁）。
   * 用途：手机揣兜 / 被身体遮挡让信号整体弱 10~15dB，部分用户贴到车边
   * 也上不去阈值（罚站）。**只放宽解锁**（安全方向），走远锁车一点没松。
   */
  setNearTrend(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setNearTrend(on);
    hilog.info(0x0000, TAG, '趋势解锁: %{public}s', on ? '开' : '关');
    return JSON.stringify({ok:true,nearTrend: on});
  }

  /**
   * ★ 3.16.22「趋势解锁」跨度（秒，5~300，默认 10）。
   * 跨度越长越抗噪、判定越慢；越短越灵敏但容易把一次抖动弹升读成走近。
   */
  setNearTrendWin(arg: string): string {
    const n: number = parseInt(arg, 10);
    const sec: number = isNaN(n) ? 10 : n;
    Preferences.setNearTrendWinSec(sec);
    const fixed: number = Preferences.nearTrendWinSec();
    hilog.info(0x0000, TAG, '趋势解锁跨度: %{public}d 秒', fixed);
    return JSON.stringify({ok:true,nearTrendWin: fixed});
  }

  /**
   * ★ 1.89「锁后兜底熄火」开关（H5 swPostLockPower → call('setPostLockPower','1'/'0')）。
   * 开 = 锁车成功 N 分钟后，蓝牙已断且车仍启动 → 云端自动补一发熄火（移植群友稳定版）。
   */
  setPostLockPower(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setPostLockPower(on);
    hilog.info(0x0000, TAG, '锁后兜底熄火: %{public}s', on ? '开' : '关');
    return JSON.stringify({ok:true,postLockPower: on});
  }

  /** ★ 1.89「锁后兜底熄火」延迟（分钟，1~30，默认 3）。 */
  setPostLockPowerMin(arg: string): string {
    const n: number = parseInt(arg, 10);
    const min: number = isNaN(n) ? 3 : n;
    Preferences.setPostLockPowerMin(min);
    const fixed: number = Preferences.postLockPowerMin();
    hilog.info(0x0000, TAG, '锁后兜底熄火延迟: %{public}d 分钟', fixed);
    return JSON.stringify({ok:true,postLockPowerMin: fixed});
  }

  /**
   * ★ 3.16.28「常连模式」开关（H5 swAlwaysConn → call('setAlwaysConn','1'/'0')）。
   *
   * 开 = 连接建立后**不停扫描**、GATT 链路常驻（RSSI 采样放宽到 1.5s）。
   * 挡的是「受限机型后台扫描被系统掐掉」：链接一断就再也扫不到车机，
   * 表现为回家不解锁、必须手动开 App。默认关（多一份扫描功耗）。
   */
  setAlwaysConn(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setAlwaysConn(on);
    hilog.info(0x0000, TAG, '常连模式: %{public}s', on ? '开（扫描常驻＋链路常连）' : '关');
    return JSON.stringify({ok:true,alwaysConn: on});
  }

  /**
   * ★ 2026-10-25（用户：「把夜间省电窗设置加到设置内」）夜间省电开关
   *   （H5 swNight → call('setNightMode','1'/'0')）。引擎判据 Preferences.isNightNow()
   *   每次实时读配置，改完立即生效，无需重启守护。默认开（时段默认 23:00–06:30）。
   */
  setNightMode(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setNightMode(on).then((): void => {
      hilog.info(0x0000, TAG, '夜间省电: %{public}s', on ? '开' : '关');
    });
    return JSON.stringify({ok:true,nightOn: on});
  }

  /**
   * ★ 2026-10-25 夜间省电时段（H5 inpNightStart/inpNightEnd →
   *   call('setNightWindow','HH:mm|HH:mm')）。支持「起>止」跨零点（如 23:00|06:30）；
   *   格式非法或起止相同按失败回，不落盘（isNightNow 对脏数据按"不在夜间"兜底）。
   */
  setNightWindow(arg: string): string {
    const parts: Array<string> = arg.split('|');
    const re: RegExp = /^([01]?\d|2[0-3]):[0-5]\d$/;
    const s: string = (parts.length > 0 ? parts[0] : '').trim();
    const e: string = (parts.length > 1 ? parts[1] : '').trim();
    if (!re.test(s) || !re.test(e) || s === e) {
      return JSON.stringify({ok:false, error:'bad-time'});
    }
    Preferences.setNightWindow(s, e).then((): void => {
      hilog.info(0x0000, TAG, '夜间时段: %{public}s - %{public}s', s, e);
    });
    return JSON.stringify({ok:true,nightStart:s,nightEnd:e});
  }

  /**
   * ★ 2.02（用户：「将喂狗节拍加入后台保活设置中，且节拍可调」）喂狗开关
   *   （H5 swDog → call('setDogMode','1'/'0')）。关闭后 GattProbe.isDogMode 恒 false，
   *   回到 1.100 的纯退避行为（更省射频，但系统抽查落空时通知卡片会被摘）。
   */
  setDogMode(arg: string): string {
    const on: boolean = arg === '1';
    Preferences.setDogMode(on).then((): void => {
      hilog.info(0x0000, TAG, '喂狗节拍: %{public}s', on ? '开' : '关');
    });
    return JSON.stringify({ok:true,dogOn: on});
  }

  /**
   * ★ 2.02 喂狗间隔（H5 inpDogFeed → call('setDogFeed','30')，单位秒）。
   *   原生侧 clamp 到 15~120，回的是**生效值**（H5 拿它回填，避免"填 5 显示 5、实际 15"）。
   */
  setDogFeed(arg: string): string {
    const n: number = parseInt((arg || '').trim(), 10);
    let v: number = isNaN(n) ? 30 : Math.round(n);
    if (v < 15) v = 15;
    if (v > 120) v = 120;
    Preferences.setDogFeedSec(v).then((): void => {
      hilog.info(0x0000, TAG, '喂狗节拍: 每 %{public}s 秒', String(v));
    });
    return JSON.stringify({ok:true,dogFeedSec: v});
  }

  /**
   * ★ 2.04-L：本地时间（当天第几分钟）—— 供 H5「按时间段切主题」使用。
   *
   * 为什么不让 H5 自己 new Date()：ArkWeb 内核的时区/时钟与系统不一定一致
   * （实测按时间段判定会在中午判成深夜）。这里用原生 Date（跟随系统时区）算好再给 H5。
   */
  localMinutes(): string {
    const d = new Date();
    return String(d.getHours() * 60 + d.getMinutes());
  }

  setBars(arg: string): string {
    // ★ 2.04-L：参数格式 '1|#080C14'（深色标志|页面底色）。旧格式 '1'/'0' 仍兼容。
    const raw: string = String(arg === undefined || arg === null ? '' : arg);
    const parts: Array<string> = raw.split('|');
    const dark: boolean = parts[0].trim() === '1';
    const bg: string = parts.length > 1 ? parts[1].trim() : '';
    try {
      SystemBars.applyH5(dark, bg);
    } catch (e) {
      hilog.warn(0x0000, TAG, 'setBars applyH5 failed: %{public}s', (e as Error).message);
    }
    return JSON.stringify({ok:true,bars: arg});
  }

  /**
   * 采样调整卡的参数快照。
   *
   * ★ 2026-10-17（用户「波形采样调整数据一致显示读取中」）：
   *   旧实现回的是 {ok,enter,exit,mid,debounce}，**没有 groups** →
   *   H5 scopeRenderParams 第一行 `!r.groups` 就 return，两张卡永远「读取中…」。
   *   现在交给 AdvParams.snapshot()，结构对齐安卓 AdvancedConfig（groups[].items[]），
   *   只列鸿蒙引擎真正实现、真的会生效的参数。
   */
  advParams(): string {
    return AdvParams.snapshot();
  }

  /**
   * 改一个参数（H5 change → `call('advSet', key, value)` **两参**）。
   * ★ 旧实现单参 + 只认 JSON ⇒ 真实调用 100% 抛异常，改了等于没改。
   */
  advSet(keyArg: string, valArg: string): string {
    const key: string = (keyArg || '').trim();
    const val: string = (valArg || '').trim();
    // 兼容历史的单参 JSON 形态（调试入口）
    if (val.length === 0 && key.startsWith('{')) {
      try {
        const o = JSON.parse(key) as Record<string, string>;
        const k2: string = o['key'] || '';
        const v2: string = o['value'] || '';
        return AdvParams.set(k2, v2);
      } catch (e) {
        return '{"ok":false,"error":"参数解析失败"}';
      }
    }
    const res: string = AdvParams.set(key, val);
    hilog.info(0x0000, TAG, 'advSet %{public}s=%{public}s → %{public}s', key, val, res);
    return res;
  }

  /**
   * ★ 2026-10-26（用户：「把这几个对应的设置界面做出来，有时候还需要调整」）：
   * 邻近判定参数回传 —— 解锁确认轮数 / 锁车确认轮数 / 锁车概率窗口 / 当前阈值。
   *
   * 三项都可调，但**存储位置分两种**（不是重复存，是各有真源）：
   *   nearN   → rssi_debounce（Preferences）
   *   farN    → adv_far_confirm_ms（AdvParams，与蓝牙页「波形采样调整」同一份值）
   *   winHits → lock_window_hits（Preferences，本轮新增）
   * 阈值只读：改它要去蓝牙页波形上长按拖动（那里有上下文，能边看波形边调）。
   */
  proxTune(): string {
    const st: ProxTuneState = {
      nearN: Preferences.debounceN(),
      farN: AdvParams.lockConfirmRounds(),
      winHits: Preferences.lockWindowHits(),
      enter: Preferences.enterThreshold(),
      exit: Preferences.exitThreshold(),
    };
    return JSON.stringify(st);
  }

  /**
   * 保存单项（key: nearN / farN / winHits；val 为字符串数字）。
   * 返回保存后的**全量**，H5 直接拿来回显 —— 两端 clamp 后可能与输入值不同
   * （比如填 99）。
   *
   * ⚠ 回填值用「刚写入的 clamp 结果」而不是再读一遍存储：`Prefs.put()` 是异步的
   *   （put → flush 两步），写完立刻 getSync 有可能仍读到旧值 ⇒ 界面数字"闪回去"。
   *   这里只对**被改的那一项**用作废后的新值，其余项照读存储（它们本来就没变）。
   */
  setProxTune(key: string, val: string): string {
    const n: number = parseInt(val, 10);
    let nearN: number = Preferences.debounceN();
    let farN: number = AdvParams.lockConfirmRounds();
    let winHits: number = Preferences.lockWindowHits();
    if (!isNaN(n)) {
      if (key === 'nearN') {
        nearN = Preferences.clampDebounceN(n);
        Preferences.setDebounceN(n).then((): void => {});
      } else if (key === 'farN') {
        // 这条路内部会 AdvParams.apply()，引擎下一轮即读到新轮数，无需重启守护。
        farN = AdvParams.setLockConfirmRounds(n);
      } else if (key === 'winHits') {
        winHits = Preferences.clampLockWindowHits(n);
        Preferences.setLockWindowHits(n).then((): void => {});
      }
      hilog.info(0x0000, TAG, '邻近参数 %{public}s=%{public}d', key, n);
    }
    const st: ProxTuneState = {
      nearN: nearN,
      farN: farN,
      winHits: winHits,
      enter: Preferences.enterThreshold(),
      exit: Preferences.exitThreshold(),
    };
    return JSON.stringify(st);
  }

  /**
   * 息屏取样本（H5 采样调整卡首行 `swDiagKeep`）。
   * ★ 旧实现只把参数原样回显，等于开关是假的。现在真落盘 DIAG_MODE：
   *   守护侧据此在息屏/后台也保持高频采样（写 ScopeRecorder + 不降频），
   *   并在 bleState.diagMode 回显，重进页面开关状态不丢。
   */
  scopeKeepAwake(arg: string): string {
    const on: boolean = arg === '1' || arg === 'true';
    Preferences.setDiagMode(on).then((): void => {
      hilog.info(0x0000, TAG, '息屏取样本: %{public}s', on ? '开' : '关');
    });
    BleDaemon.setDiagMode(on);
    return JSON.stringify({ ok: true, keepAwake: on, diagMode: on });
  }

  /**
   * 波形历史（H5 进蓝牙页时 `call('scopeHistory')` 拉一次，之后靠 onBleState 心跳追加）。
   * ★ 旧实现返回 `{ok, history: []}` —— 字段名不对（H5 读的是 buf/triggers）且内容恒空，
   *   所以「切走页面再回来」或「App 被杀过重启」时波形永远是空的。
   *   现在返回真实环形缓冲：{ buf:[{t,raw,filt}], triggers:[{t,action}], media:[] }。
   */
  scopeHistory(): string {
    return '{"ok":true,' + ScopeRecorder.toJson().substring(1);
  }

  /**
   * 波形上长按拖「进入阈值」绿线（H5 app.js:4020 动态调用 `setRssiEnter`）。
   * ★ 这两个方法此前**根本没注册**，拖动只会抛 "not a function" 被 H5 的 try 静默吞掉，
   *   手感上就是"拖不动/拖了没反应"。现在落盘 + 立刻生效（引擎每轮读 resolveThresholds）。
   */
  setRssiEnter(arg: string): string {
    const v: number = Number(arg);
    if (!Number.isFinite(v) || v > -1 || v < -120) {
      return JSON.stringify({ ok: false, error: '阈值需在 -120 ~ -1 dBm' });
    }
    Preferences.setEnterThreshold(v).then((): void => {});
    hilog.info(0x0000, TAG, '进入阈值 → %{public}d', Math.round(v));
    return JSON.stringify({ ok: true, rssiEnter: Math.round(v) });
  }

  /** 波形上长按拖「离开阈值」橙线（同上）。 */
  setRssiExit(arg: string): string {
    const v: number = Number(arg);
    if (!Number.isFinite(v) || v > -1 || v < -120) {
      return JSON.stringify({ ok: false, error: '阈值需在 -120 ~ -1 dBm' });
    }
    Preferences.setExitThreshold(v).then((): void => {});
    hilog.info(0x0000, TAG, '离开阈值 → %{public}d', Math.round(v));
    return JSON.stringify({ ok: true, rssiExit: Math.round(v) });
  }

  /**
   * 后台运行事实（H5 保活卡「后台运行」读数行）。
   * ★ 2026-10-25：补上真实运行时长 —— 旧桩只回 {ok,running}，界面恒显示「已连续运行 —」。
   *   stable 恒 true（长时任务 + 持久通知下进程未挂起）；launches 暂无重建计数来源，回 0；
   *   uptimeText = 本次进程连续运行时长（进程被杀重启后从零累计）。
   */
  runtimeState(): string {
    const upSec = Math.max(0, Math.floor((Date.now() - CarNativeBridge.procStartMs) / 1000));
    const d = Math.floor(upSec / 86400);
    const h = Math.floor((upSec % 86400) / 3600);
    const m = Math.floor((upSec % 3600) / 60);
    let upText: string;
    if (d > 0) {
      upText = h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`;
    } else if (h > 0) {
      upText = m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
    } else {
      upText = `${m} 分`;
    }
    return JSON.stringify({ok:true,running:true,stable:true,launches:0,uptimeSec:upSec,uptimeText:upText});
  }

  /**
   * 控车操作日志（账户 tab「操作日志」卡 / 设置页控制日志共用）。
   *
   * ★★★ 2026-10-17 修复（用户：「账户tab操作日志没有记录，修复工作日志统计」）：
   *   旧实现返回 `{ok:true, logs: this.logs}` —— 两个错：
   *     ① this.logs 是**运行日志**的字符串环形缓冲，不是控车台账，且只在 addLog 时才有内容；
   *     ② 外面包了一层对象，而 H5 `loadCmdLog()` 只认裸数组（arr.length / arr.slice），
   *        拿到对象 ⇒ length 为 undefined ⇒ 永远渲染「还没有控车记录」。
   *   ⇒ 现在直读真正的台账 CmdLogStore（外层包对象是为了同时下发统计），
   *     并附 stat：成功 / 未执行 / 未确认 / 失败 / 今日条数。H5 侧已同步兼容对象形态。
   */
  cmdLog(): string {
    const logs: CmdLogDto[] = [];
    for (const e of CmdLogStore.recent(200)) {
      const it: CmdLogDto = {
        ts: e.ts, action: e.action, cn: e.label, trigger: e.trigger, via: e.channel,
        ok: e.ok, detail: e.detail, cost: e.costMs,
      };
      if (e.uncertain === true) { it.uncertain = true; }
      if (e.skipped === true) { it.skipped = true; }
      if (e.partial === true) { it.partial = true; }   // ★ 2026-10-27 部分完成（锁车 ✓、附加步骤 ✗）
      if (e.rssi && e.rssi !== 0) { it.rssi = e.rssi; } // ★ 2026-10-31 触发信号值（自动触发才有）
      logs.push(it);
    }
    const st = CmdLogStore.statObj();
    return JSON.stringify({ ok: true, total: st.total, stat: st, logs: logs });
  }

  /** 清空控车台账（★ 2026-10-17：旧实现只回了一个 cleared，真数据一条没删）。 */
  cmdLogClear(): string {
    CmdLogStore.clear();
    return JSON.stringify({ ok: true, cleared: true });
  }

  /**
   * ★ 2026-12-13（用户：「账户页的操作日志能显示 esp32 的控车日志吗，解锁上锁这些」）：
   * 把设备环形日志（Q:log）里的控车事件并进台账。
   *
   * 为什么要走这条：走近解锁 / 离开锁车 / 门把手切换是**设备自己做的**，
   * 手机没发指令，CmdLogStore 里本来一条都不会有。设备侧的真实记录只在 Q:log 里。
   *
   * 三条实现约束（都是踩过的坑）：
   *   ① 必须异步：一次 Q:status + Q:log 要 1~3 秒，同步返回会把 H5 卡死；
   *   ② 不主动建链：设备没连着就直接返回 busy=false，等用户点「连接设备」或去钥匙页；
   *   ③ 可重入保护：4 秒轮询会反复调，正在读的时候直接忽略。
   * 完成后回调 window.Q.onCmdLogSynced(n)，H5 收到就重绘（有新条数才回调）。
   */
  cmdLogSyncDevice(): string {
    if (this.devLogSyncing) {
      return JSON.stringify({ ok: true, busy: true });
    }
    const dl: DeviceLink = DeviceLink.get();
    /* ★ 2026-12-14（真机：OTA 反复断链、速度掉到 2~4 KB/s）：
       升级期间**绝对不要读设备日志** —— Q:log 一次 ~10KB、要分几十片，
       和 OTA 的 500 字节分片抢同一条 GATT。H5 这边是 4 秒轮询一次的，
       不挡住就等于全程在和升级抢通道。 */
    if (dl.otaActive()) {
      return JSON.stringify({ ok: true, busy: true });
    }
    if (!dl.connected()) {
      /* 设备没连上：不在这里发起扫描/回连 —— 账户页每 4 秒轮询一次，
         在这里建链会和走近判定抢射频，用户还会莫名看到"正在连接"。 */
      return JSON.stringify({ ok: true, busy: false, connected: false });
    }
    this.devLogSyncing = true;
    const self = this;
    (async (): Promise<void> => {
      let n: number = 0;
      try {
        const st: string | null = await dl.cmd('Q:status');
        if (st === null) {
          return;
        }
        const upSec: number = Number.parseInt(jsonStr(st, 'up'), 10) || 0;
        const nowMs: number = Date.now();
        const logText: string | null = await dl.cmd('Q:log');
        if (logText === null || logText.length === 0) {
          return;
        }
        n = DeviceLogSync.merge(logText, upSec, nowMs);
      } catch (e) {
        hilog.warn(0x0C4B, TAG, 'cmdLogSyncDevice 异常：%{public}s', (e as Error).message);
      } finally {
        self.devLogSyncing = false;
      }
      if (n > 0) {
        self.pushJs('window.Q && window.Q.onCmdLogSynced && window.Q.onCmdLogSynced(' +
          n.toString() + ');');
      }
    })();
    return JSON.stringify({ ok: true, started: true });
  }

  /**
   * 触觉反馈。
   * ★ 2026-10-17：H5 是 `call('haptic', type)`（app.js:1049，type = light/medium/heavy），
   *   安卓 WebBridge.haptic(String type) 也是带参；旧实现无参 ⇒ 参数被丢。
   *   这里先如实收下参数（本机未声明 VIBRATE 权限，震动留待后续接入）。
   */
  haptic(type: string): string {
    return JSON.stringify({ ok: true, type: type });
  }

  permState(): string {
    // 权限状态（abilityAccessCtrl）：INTERNET / 蓝牙 / 定位
    const ok: Array<string> = [];
    for (const p of ['ohos.permission.ACCESS_BLUETOOTH', 'ohos.permission.LOCATION',
      'ohos.permission.APPROXIMATELY_LOCATION', 'ohos.permission.INTERNET']) {
      if (this.checkPerm(p as Permissions)) {
        ok.push(p);
      }
    }
    const ble = ok.indexOf('ohos.permission.ACCESS_BLUETOOTH') >= 0;
    const loc = ok.indexOf('ohos.permission.LOCATION') >= 0 ||
      ok.indexOf('ohos.permission.APPROXIMATELY_LOCATION') >= 0;
    // ★ 2026-10-17（用户「蓝牙连接未见蓝牙扫描列表，请复核软件权限」）：
    //   权限自检要连"系统蓝牙开关 / 守护是否在跑 / 已扫到几台"一起给出来，
    //   否则空列表无法区分是「没授权」「蓝牙关了」还是「车机没广播」。
    let btOn: boolean = false;
    try {
      btOn = access.getState() === access.BluetoothState.STATE_ON;
    } catch (e) {
      btOn = false;
    }
    return JSON.stringify({ok:true,allGranted: ble && loc, ble, location: loc, granted: ok,
      btOn: btOn, daemon: AppState.daemonRunning, found: FoundDevices.count()});
  }

  hasBlePerm(): string {
    return JSON.stringify({ok:true,granted: this.checkPerm('ohos.permission.ACCESS_BLUETOOTH' as Permissions)});
  }

  /** 申请权限（requestPermissionsFromUser）。 */
  requestPerm(arg: string): string {
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    const need: Array<Permissions> = [
      'ohos.permission.ACCESS_BLUETOOTH',
      'ohos.permission.APPROXIMATELY_LOCATION',
      'ohos.permission.LOCATION'
    ];
    // 与 handmi BleDaemon 相同写法：createAtManager().requestPermissionsFromUser
    abilityAccessCtrl.createAtManager().requestPermissionsFromUser(ctx, need)
      .then((res) => {
        hilog.info(0x0000, TAG, 'requestPermissions result: %{public}s', JSON.stringify(res));
      })
      .catch((e: Error): void => {
        hilog.error(0x0000, TAG, 'requestPermissions failed: %{public}s', JSON.stringify(e));
      });
    return JSON.stringify({ok:true,requesting: true});
  }

  requestBlePerm(): string {
    return this.requestPerm('');
  }

  /** 电量（batteryInfo.batterySOC 为只读属性，非函数）。 */
  requestBattery(): string {
    let soc = 0;
    try {
      soc = batteryInfo.batterySOC;
    } catch (e) {
      hilog.error(0x0000, TAG, 'battery failed: %{public}s', JSON.stringify(e));
    }
    return JSON.stringify({ok:true,soc, percent: soc});
  }

  /** 选图（PhotoViewPicker）→ 经 onDiag 回传 DataUrl。 */
  pickImage(): string {
    if (this.context() === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    const picker = new photoAccessHelper.PhotoViewPicker();
    const opt = new photoAccessHelper.PhotoSelectOptions();
    opt.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    opt.maxSelectNumber = 1;
    picker.select(opt).then((result: photoAccessHelper.PhotoSelectResult): void => {
      if (result.photoUris.length === 0) {
        return;
      }
      this.readAsDataUrl(result.photoUris[0]);
    }).catch((e: Error): void => {
      hilog.error(0x0000, TAG, 'pickImage failed: %{public}s', JSON.stringify(e));
    });
    return JSON.stringify({ok:true,picking: true});
  }

  // ============ 骨架：通道类方法（需接入真实协议） ============

  /** 前端 action → handmi CarAction 映射（共用同一张指令表）。 */
  private mapAction(a: string): CarAction | null {
    if (a === 'lock') return 'lock';
    if (a === 'unlock') return 'unlock';
    if (a === 'find' || a === 'findcar') return 'find';
    if (a === 'trunk_open') return 'trunk';
    // ★ 2026-10-17 修复：trunk_close 曾被并到 'trunk'（= 开尾箱）⇒ 点「关后备箱」会**开**尾箱。
    if (a === 'trunk_close') return 'trunkClose';
    if (a === 'windows') return 'window';
    // ★ 2026-10-17 修复：界面「车窗透气」发 air_vent，旧表无此动作 ⇒ 一律"未知指令"。
    if (a === 'air_vent') return 'airVent';
    if (a === 'ac_on') return 'acOn';
    if (a === 'ac_off') return 'acOff';
    if (a === 'flash') return 'flash';
    if (a === 'start') return 'start';
    if (a === 'off') return 'stall';
    return null;
  }

  /**
   * 控车入口。
   *
   * ★ 2026-10-17 真机修复（"车辆控制功能还未走通"）——两个断点都在这里：
   *   ① **参数个数**：H5 是 `call('cmd', action, JSON.stringify(args))`（app.js:1044），
   *      安卓 WebBridge 对应 `cmd(String action, String argsJson)`（WebBridge.java:2444）。
   *      旧实现只声明 `cmd(arg)` 且把 arg 当 `{action,pin,vin}` 解析 ⇒ 收到的是
   *      裸动作名 "unlock"，`JSON.parse` 直接抛错 ⇒ 每条指令都被判「参数格式错」，
   *      一条都没下发过。
   *   ② **结果没有回推**：安卓执行完 `push("onCmd", {action, ok, note, confirmed, uncertain})`，
   *      H5 的 onCmd 是唯一结果出口（解除按钮 busy / 弹成败 / 刷车况 / 失败唤起扫码）。
   *      旧实现只用 return 返回值，而 H5 根本不看返回值 ⇒ 按钮永远转圈、"点了没反应"。
   */
  cmd(action: string, argsJson: string): string {
    const act: string = (action || '').trim();
    let args: Record<string, string> = {};
    try {
      const raw: string = (argsJson || '').trim();
      if (raw.length > 0) {
        args = JSON.parse(raw) as Record<string, string>;
      }
    } catch (e) {
      args = {};
    }
    const pin: string = args['pin'] || '';
    if (pin.length > 0) {
      Preferences.put(KEYS.BYD_CTRL_PIN, pin);
    }
    const mapped: CarAction | null = this.mapAction(act);
    if (mapped === null) {
      this.addLog('未知指令：' + act);
      this.pushCmdResult(act, false, '不支持的指令：' + act, '', true, false);
      return JSON.stringify({ ok: false, error: '未知指令：' + act });
    }
    // ac_on 带的 temp/min 只有云端生效（蓝牙帧无温度/时长位），记一条便于排查
    const temp: string = args['temp'] || '';
    const dur: string = args['min'] || '';
    // ★ 2026-11-05（H5 远程空调面板恢复）：把面板选中的温度/时长**真正**塞进
    //   controlParamsMap —— 旧实现只把 temp/min 写进台账，实际下发仍是 CloudController
    //   的兜底默认值（21℃/20 分钟），面板上调了也白调（云回 code=45 时更难查）。
    //   口径与空调页同源：温度档 = ℃ − 16，时长 = timeSpan 分钟，remoteMode=4（OPENAIR）。
    if (act === 'ac_on') {
      const tNum: number = Number.parseFloat(temp);
      const dNum: number = Number.parseFloat(dur);
      const tC: number = (tNum >= 16 && tNum <= 33) ? Math.round(tNum) : 21;
      const dMin: number = (dNum >= 5 && dNum <= 60) ? Math.round(dNum) : 20;
      BydAccount.setPendingControlParams(BydAccount.buildAcParamsJson(tC, dMin, 4, 2, 0));
    }
    BleDaemon.manualControl(mapped, (o: ControlOutcome): void => {
      // ★ 一次性参数用完即清：蓝牙直控成功时云端不会来消费它，留着会被
      //   **下一条无关的云端指令**（比如云端锁车）顺带捎上，报文就不干净了。
      if (mapped === 'acOn') {
        BydAccount.setPendingControlParams('');
      }
      this.pushCmdResult(act, o.ok, o.detail, o.via,
        o.confirmed === undefined ? true : o.confirmed,
        o.uncertain === true);
    });
    this.addLog(`${act} → ${mapped}，通道 ${BleDaemon.channelHint()}` +
      (act === 'ac_on' && temp.length > 0 ? `，温度 ${temp}℃ / ${dur} 分钟（云端生效）` : ''));
    return JSON.stringify({ ok: true, action: mapped, channel: BleDaemon.channelHint(), dispatched: true });
  }

  /**
   * 把一次控车结局推给 H5 的 onCmd（对齐安卓 push("onCmd", ...) 的字段口径）。
   * @param confirmed false = 已下发未确认（H5 走中性黄）；undefined 结果按 true 传
   * @param uncertain true = 指令已发出但没等到车机回执（H5 中性黄，不算失败）
   */
  private pushCmdResult(action: string, ok: boolean, detail: string,
    via: string, confirmed: boolean, uncertain: boolean): void {
    const note: string = via.length > 0 ? via + ' · ' + detail : detail;
    let js: string = '{"action":' + JSON.stringify(action) +
      ',"ok":' + (ok ? 'true' : 'false') +
      ',"detail":' + JSON.stringify(detail) +
      ',"note":' + JSON.stringify(note);
    if (!confirmed || uncertain) {
      js += ',"confirmed":false';
    }
    if (uncertain) {
      js += ',"uncertain":true';
    }
    js += '}';
    this.pushJs('window.Q && window.Q.onCmd && window.Q.onCmd(' + js + ');');
    hilog.info(0x0000, TAG, 'onCmd %{public}s', js);
  }

  bleLock(): string {
    // 真实 BLE 直控（DK 认证会话 + 0x24E5 回执），通道仲裁在 ControlChannel。
    BleDaemon.manualControl('lock');
    return JSON.stringify({ok:true,action: 'lock', channel: BleDaemon.channelHint()});
  }

  bleUnlock(): string {
    BleDaemon.manualControl('unlock');
    return JSON.stringify({ok:true,action: 'unlock', channel: BleDaemon.channelHint()});
  }

  // ────────── DK 真机标定试验（★ 2026-10-27 隐藏调试卡「DK 码标定试验」）──────────
  // 用途：DK 白名单内置 5 码之外的码（如熄火 0x09、关车窗 ?）只能在车边真机验证。
  // 流程：H5 填码 → dkCalSend 经现有 DK 会话直发、onDkCal 回报 0x24E5 回执 →
  //       人眼确认车辆动作符合预期 → dkCalCommit 写入标定表 → supports()/effectiveCmd()
  //       自动放行，该动作此后蓝牙直发（云端兜底不变）。dkCalRemove 可撤销。

  /** 标定工具状态（H5 渲染「DK 会话」行与已标定列表）。 */
  dkCalState(): string {
    const extras: Record<string, DkCalEntry> = DkCarController.calExtras();
    return JSON.stringify({
      ok: true,
      connected: AppState.handshakeVerified,
      session: DkCarController.sessionReady(),
      extras: extras,
      hint: DkCarController.calibratedHint(),
    });
  }

  /**
   * 直发任意 DK 码（真机试验）。同步受理、异步回报：
   * 回执/失败经 `window.Q.onDkCal({ok,code,detail})` 推回 H5。
   */
  dkCalSend(codeArg: string): string {
    const c: number = DkCarController.parseCalCode(codeArg);
    if (c < 0) {
      return JSON.stringify({ ok: false, error: '码值无效：填 1~255 的 16 进制，如 0x09' });
    }
    this.addLog('[DK标定] H5 发起真机试验：0x' + c.toString(16));
    DkCarController.testSend(c).then((r: DkTestResult): void => {
      const js: string = '{"ok":' + (r.ok ? 'true' : 'false') +
        ',"code":' + r.code + ',"detail":' + JSON.stringify(r.detail) + '}';
      this.pushJs('window.Q && window.Q.onDkCal && window.Q.onDkCal(' + js + ');');
      hilog.info(0x0000, TAG, 'onDkCal %{public}s', js);
    }).catch((e: Error): void => {
      const js: string = '{"ok":false,"code":' + c +
        ',"detail":' + JSON.stringify('试验异常：' + e.message) + '}';
      this.pushJs('window.Q && window.Q.onDkCal && window.Q.onDkCal(' + js + ');');
      hilog.info(0x0000, TAG, 'onDkCal 异常 %{public}s', e.message);
    });
    return JSON.stringify({ ok: true, dispatched: true, code: c });
  }

  /**
   * 试验通过后写入标定表（action → 码）。写入即生效：supports()/effectiveCmd()
   * 读持久化表，ControlChannel 路由与 DkCarController 白名单自动放行蓝牙直发。
   */
  dkCalCommit(actionArg: string, codeArg: string, noteArg: string): string {
    const act: string = (actionArg || '').trim();
    let known: boolean = false;
    for (const c of COMMANDS) {
      if (c.action === act) { known = true; break; }
    }
    if (!known) {
      return JSON.stringify({ ok: false, error: '未知动作：' + act });
    }
    const code: number = DkCarController.parseCalCode(codeArg);
    if (code < 0) {
      return JSON.stringify({ ok: false, error: '码值无效：填 1~255 的 16 进制' });
    }
    const note: string = (noteArg || '').trim() || '真机标定通过';
    DkCarController.setCalExtra(act, code, note);
    this.addLog('[DK标定] 已写入标定表：' + act + ' = 0x' + code.toString(16) +
      '（' + note + '）→ 该动作此后蓝牙直发');
    hilog.info(0x0000, TAG, 'dkCalCommit %{public}s=0x%{public}s', act, code.toString(16));
    return this.dkCalState();
  }

  /** 从标定表移除某动作的补充码（回退到指令表内置值/云端兜底）。 */
  dkCalRemove(actionArg: string): string {
    const act: string = (actionArg || '').trim();
    if (act.length === 0) {
      return JSON.stringify({ ok: false, error: '缺少动作名' });
    }
    const removed: boolean = DkCarController.removeCalExtra(act);
    this.addLog('[DK标定] ' + (removed ? '已从标定表移除：' : '标定表无此动作，忽略：') + act);
    return this.dkCalState();
  }

  bleState(): string {
    // 读全局真实状态（BleDaemon 每轮 push 到 AppState）
    // ★ 2026-10-17 真机修复（"当前车机 未绑定"）：安卓 bleState()（WebBridge.java:2115）
    //   返回的是 **mac / name / channel / connected / running / handshake** 这些字段名，
    //   H5 renderBle 读 st.mac / st.name / st.channel —— 旧实现只给 bleMac ⇒
    //   车机卡片永远显示"未绑定"、通道标签/连接按钮判据也失效。字段名逐一对齐安卓。
    const mac: string = Preferences.bleTargetMac();
    const rawName: string = Preferences.bleTargetName();
    const name: string = CarNativeBridge.cleanBtName(rawName);
    /* ★ 2026-10-17 自愈：历史版本把扫描列表里的占位名「(未命名)」当设备名落盘了
       ⇒ 账户页「当前车机」永远显示「（未命名）（15:EA）」。读到脏值就顺手清掉，
       下次显示自然走下面的 BYD 兜底，不用用户重新绑定。 */
    if (name.length === 0 && rawName.length > 0) {
      Preferences.setBleTargetName('');
      hilog.info(0x0000, TAG, '当前车机名称为占位符（%{public}s）→ 已清空，显示兜底 BYD', rawName);
    }
    const connected: boolean = AppState.handshakeVerified; // 握手通过 = 真连上
    const channel: string = connected ? 'ble' : 'cloud';
    // ★ 2026-10-17：triggers 按「版本号变化才带」——心跳 4 次/秒，若每次都塞 200 条标注，
    //   跨桥字符串会涨到十几 KB。H5 侧 `if (st.triggers) 覆盖`，不带就保留上一份，语义正确。
    let trigPart: string = '';
    if (ScopeRecorder.rev !== this.lastTrigRev) {
      this.lastTrigRev = ScopeRecorder.rev;
      trigPart = ',"triggers":' + ScopeRecorder.triggersJson();
    } else if (ScopeRecorder.points.length === 0) {
      trigPart = ',"triggers":[]';
    }
    const base: string = JSON.stringify({ok:true,
      running: AppState.daemonRunning,
      state: AppState.proximity,
      rssi: AppState.rssi,
      rssiAvg: AppState.rssiAvg,
      // ★ 判定实际用的净化值（安卓 rssiFilt / judged）——示波器「信号」格与判定曲线的唯一数据源。
      //   NaN 会被 JSON.stringify 写成 null，H5 用 typeof === 'number' 判，null 自然跳过（不画假点）。
      rssiFilt: AppState.rssiFilt,
      // ★ 波形上两条阈值线的位置 + 采样调整卡回显
      rssiEnter: Preferences.enterThreshold(),
      rssiExit: Preferences.exitThreshold(),
      diagMode: Preferences.diagMode(),
      found: AppState.rssi > -100,
      connected: connected,
      handshake: AppState.handshakeVerified,
      mac: mac,
      bleMac: mac,
      name: name.length > 0 ? name : 'BYD',
      keyReady: AppState.keyReady || Preferences.legacyReady() || Preferences.scanGet('dk').trim().length > 0,
      // ★ 控车设置回显字段（安卓 bleStatus 口径）——缺了这些，H5 蓝牙页
      //   「控车设置」卡的所有开关永远显示关。
      autoNear: Preferences.autoNearEnabled(),
      autoFar: Preferences.autoFarEnabled(),
      tempPark: Preferences.tempParkEnabled(),
      // ★ 3.16.22 / 3.16.28：趋势解锁 + 常连模式回显（缺字段 H5 开关永远显示关）
      nearTrend: Preferences.nearTrendEnabled(),
      nearTrendWin: Preferences.nearTrendWinSec(),
      // ★ 1.89：锁后兜底熄火回显（缺字段 H5 开关永远显示关、分钟数空白）
      postLockPower: Preferences.postLockPowerEnabled(),
      postLockPowerMin: Preferences.postLockPowerMin(),
      alwaysConn: Preferences.alwaysConnEnabled(),
      // ★ 2026-10-25：夜间省电窗回显（设置页保活卡；缺字段 H5 开关永远显示关/时段空白）
      nightOn: Preferences.nightModeEnabled(),
      nightStart: Preferences.nightStart(),
      nightEnd: Preferences.nightEnd(),
      // ★ 2.02：喂狗节拍回显（缺这两个字段，H5 开关永远显示关、秒数空白）
      dogOn: Preferences.dogModeEnabled(),
      dogFeedSec: Preferences.dogFeedSec(),
      // ★ 2026-10-27：锁车动作三件套回显（缺字段 H5 的复选框会永远全是未勾选）
      lockChain: Preferences.lockChainActive(),
      lockSteps: Preferences.lockStepsSel(),
      keySrc: ((): string => {
        const fam = Preferences.resolveKeyFamily();
        if (fam.family === 'dk') { return 'DK 手表钥匙'; }
        if (fam.family === 'legacy') {
          return Preferences.legacyReady() ? '老钥匙·账号直连' : '老钥匙（材料不全）';
        }
        return '未授权';
      })(),
      // ★ 2026-10-27：媒体蓝牙抑制回显四字段（mediaSuppress/mediaBound/mediaBoundName/
      //   mediaLinked）已随功能删除，H5 不再读取。
      // ★ 安卓 bleState 同名字段（H5 有读、缺了会退化成兜底文案）
      sound: Preferences.soundEnabled(),
      bleArmed: connected && Preferences.keyAuthorized(),
      cloud: AppState.keyReady,
      channelText: channel === 'ble' ? '蓝牙优先' : '云端',
      btFamily: 'dk',
      brand: '比亚迪',
      model: AppState.vehModel,
      year: '',
      scanHealth: AppState.scanHealth,
      linkError: AppState.linkError,
      channel: channel,
      channelHint: AppState.channelHint,
      vehModel: AppState.vehModel,
      vehPlate: AppState.vehPlate,
      locked: AppState.carStatus.locked});
    if (trigPart.length === 0) {
      return base;
    }
    return base.substring(0, base.length - 1) + trigPart + '}';
  }

  /** 启动靠近/离开自动判定 —— 接入真实后台守护 BleDaemon。 */
  proximityStart(arg: string): string {
    // 走近自动解锁依赖守护常驻扫描：这里同样强制重启，避免守护被人为停过后永不恢复。
    BleDaemon.restartFromUser();
    return JSON.stringify({ok:true,started: true, reason: '', note: '已接入真实后台守护（BleDaemon，蓝牙长时任务）'});
  }

  proximityStop(): string {
    // 真实守护由设置页开关控制；Web 层不硬停，避免与原生层冲突。
    return JSON.stringify({ok:true,stopped: true, note: '守护由原生设置页控制，Web 层不关闭'});
  }

  /**
   * 蓝牙连接卡「附近设备」点选 → 绑定为 **BLE 车机钥匙**目标。
   *
   * ★ 2026-10-17（用户「蓝牙连接未见蓝牙扫描列表，请复核软件权限」）：
   *   这条链路以前根本不存在 —— 蓝牙页只能靠 autoLearn 自动认车，用户扫到设备也没处点。
   *   ★ 2026-10-27：媒体蓝牙 A2DP 绑定（carBtBind / media_bt_mac）已随媒体蓝牙抑制删除，
   *   这里只写 BLE 车机地址 ble_target_mac，不再有两套 MAC 需要区分。
   */
  /**
   * 车机蓝牙**显示名**清洗（★ 2026-10-17 用户：「当前车机中的（未命名）修改为（BYD）」）。
   *
   * 占位名 "(未命名)" 来自扫描列表 carBtPaired（无名设备兜底），点选绑定时又被原样
   * 落盘到 ble_target_name ⇒ 账户页「当前车机」显示「（未命名）（15:EA）」。
   * 这里把这类占位名一律视同"没有名字"（返回空串），显示层再兜底成 BYD。
   */
  private static cleanBtName(raw: string): string {
    const s: string = (raw || '').trim();
    if (s.length === 0) {
      return '';
    }
    const bare: string = s.replace(/[()（）\s]/g, '');
    if (bare === '未命名' || bare === '未命名设备' || bare === 'unknown' || bare === 'null') {
      return '';
    }
    return s;
  }

  bleBindDevice(macArg: string, nameArg: string): string {
    const mac: string = (macArg || '').trim();
    // ★ 2026-10-17：占位名不入库（见 cleanBtName），绑定后显示走 BYD 兜底。
    const name: string = CarNativeBridge.cleanBtName(nameArg);
    if (mac.length === 0) {
      return JSON.stringify({ ok: false, error: '缺少 mac' });
    }
    BleDaemon.bindDevice(mac, name.length > 0 ? name : mac).then((ok: boolean): void => {
      if (ok) {
        Preferences.setBleTargetName(name);
      }
      hilog.info(0x0000, TAG, 'bleBindDevice %{public}s → %{public}s',
        mac, ok ? '已绑定' : '地址不可用');
    });
    BleDaemon.ensureStarted();
    return JSON.stringify({ ok: true, binding: true, mac: mac, name: name });
  }

  /**
   * 断开并解绑当前 BLE 车机（H5 设备选择弹层「断开并解绑」按钮，2026-10-24 新增）。
   *
   * 对齐官方 App 口径：绑定期只认已配对设备、不扫其他；只有**手动断开**
   * （这里 = 断开 + 解绑）后才回到全量发现扫，重新挑选车机。
   */
  bleUnbind(): string {
    BleDaemon.unbind().then((): void => {
      Preferences.setBleTargetName('');
      hilog.info(0x0000, TAG, 'bleUnbind ✓ 已断开并解绑（回到全量发现扫）');
    });
    return JSON.stringify({ ok: true, unbinding: true });
  }

  /**
   * 附近/已配对蓝牙列表（H5 renderBtList 直接按**数组**遍历）。
   *
   * ★ 2026-10-17 真机修复（用户「蓝牙连接未见蓝牙扫码列表」）：
   *   安卓 WebBridge.carBtPaired → MediaBtProbe.pairedDevicesJson() 返回的是
   *   **JSON 数组** [{name,mac,bound,connected}]；而本实现返回的是
   *   `{ok,paired,mac}` 对象 ⇒ H5 的 `arr.length` 为 undefined ⇒ 列表永远判空、
   *   显示「没读到已配对设备」——功能看起来就是"列表不存在"。
   *
   *   数据来源（本机实测口径）：
   *   ① FoundDevices：本 App **BLE 实扫**到的设备（真实 MAC、带 RSSI），
   *      这是"蓝牙扫描列表"的本体，也是唯一能直接用于连接/绑定的地址；
   *   ② connection.getPairedDevices()：系统已配对设备（补名字，标 connected）。
   *      ⚠ 普通应用没有 GET_BLUETOOTH_PEERS_MAC，API26 起这里拿到的是
   *      **虚拟地址**，不能拿去连接，只作"系统里已经配对过"的展示与去重参考。
   */
  carBtPaired(): string {
    // 点开列表时若守护没跑，先把扫描拉起来（否则永远是空列表）
    if (!AppState.daemonRunning) {
      BleDaemon.restartFromUser();
    }
    const target: string = Preferences.bleTargetMac().toUpperCase();
    const parts: Array<string> = [];
    const seen: Array<string> = [];

    // ⓪ 已绑定的车机 —— 必须排第一：连着的时候扫描会被主动停掉、FoundDevices 里的条目
    //   会过期清空，用户明明连着车却看到"空列表"。这里直接按落盘的 target 补一条。
    // ★ 2026-10-24（用户：「绑定了蓝牙就不再扫描其他蓝牙，仅显示已配对设备，
    //   除非手动断开才再次重新扫描」，对齐官方 App）：**已绑定时只返回这一条** ——
    //   实扫到的其他设备（理论上已被 MAC 过滤）与系统已配对设备（耳机等）一律不再进列表；
    //   解绑（手动断开）后本函数自然回到全量口径。
    if (target.length > 0) {
      const tn0: string = Preferences.bleTargetName();
      const bound0: string = '{"name":' + JSON.stringify(tn0.length > 0 ? tn0 : '当前车机') +
        ',"mac":' + JSON.stringify(target) +
        ',"bound":true' +
        ',"connected":' + (AppState.handshakeVerified ? 'true' : 'false') +
        ',"rssi":' + BleDaemon.advRssiNow() +
        ',"isByd":true' +
        ',"src":"bound"}';
      hilog.info(0x0000, TAG, 'carBtPaired 已绑定 → 仅返回已配对设备 1 条');
      return '[' + bound0 + ']';
    }

    // ① 实扫到的设备（BYD 优先，按 RSSI 降序 —— FoundDevices.list 已排好）
    const found: Array<FoundDevice> = FoundDevices.list();
    for (const d of found) {
      const mac: string = d.mac.toUpperCase();
      if (seen.indexOf(mac) >= 0) {
        continue;
      }
      seen.push(mac);
      parts.push('{"name":' + JSON.stringify(d.name.length > 0 ? d.name : '(未命名)') +
        ',"mac":' + JSON.stringify(mac) +
        ',"bound":' + (mac === target ? 'true' : 'false') +
        ',"connected":' + (mac === target && AppState.handshakeVerified ? 'true' : 'false') +
        ',"rssi":' + d.rssi +
        ',"isByd":' + (d.isByd ? 'true' : 'false') +
        ',"src":"scan"}');
    }

    // ② 系统已配对设备（补进列表；虚拟地址仅展示，不再重复添加同类）
    try {
      const paired: Array<string> = connection.getPairedDevices();
      for (const p of paired) {
        const mac: string = (p || '').toUpperCase();
        if (mac.length === 0 || seen.indexOf(mac) >= 0) {
          continue;
        }
        seen.push(mac);
        let nm: string = '';
        try {
          nm = connection.getRemoteDeviceName(mac);
        } catch (e) {
          nm = '';
        }
        parts.push('{"name":' + JSON.stringify(nm.length > 0 ? nm : '(未命名)') +
          ',"mac":' + JSON.stringify(mac) +
          ',"bound":' + (mac === target ? 'true' : 'false') +
          ',"connected":false' +
          ',"rssi":0' +
          ',"isByd":' + (nm.toUpperCase().indexOf('BYD') >= 0 ||
            nm.indexOf('唐') >= 0 || nm.indexOf('汉') >= 0 || nm.indexOf('秦') >= 0 ||
            nm.indexOf('宋') >= 0 || nm.indexOf('元') >= 0 || nm.indexOf('海豹') >= 0 ? 'true' : 'false') +
          ',"src":"paired"}');
      }
    } catch (e) {
      hilog.warn(0x0000, TAG, 'getPairedDevices 失败（可能蓝牙关闭/无权限）：%{public}s',
        JSON.stringify(e));
    }
    hilog.info(0x0000, TAG, 'carBtPaired 列表 %{public}d 条（实扫 %{public}d）',
      parts.length, found.length);
    // ★ 必须是裸数组 —— H5 直接 arr.forEach，对象会让它判空
    return '[' + parts.join(',') + ']';
  }

  energy(): string {
    const s: CarStatus = AppState.carStatus;
    return JSON.stringify({ok:true,battery: s.battery, rangeKm: s.rangeKm,
      fuelPercent: s.fuelPercent, fuelRangeKm: s.fuelRangeKm,
      charging: s.charging});
  }

  status(): string {
    const s: CarStatus = AppState.carStatus;
    return JSON.stringify({ok:true,valid: s.updateAt > 0,
      locked: s.locked, doorClosed: s.doorClosed, windowClosed: s.windowClosed,
      trunkClosed: s.trunkClosed, engineOn: s.engineOn, acOn: s.acOn,
      battery: s.battery, rangeKm: s.rangeKm, fuelPercent: s.fuelPercent,
      fuelRangeKm: s.fuelRangeKm, odometerKm: s.odometerKm,
      updateAt: s.updateAt, source: s.source,
      brief: statusBrief(s)});
  }

  /**
   * 主动刷新（H5 下拉 / 刷新按钮 → `call('statusFresh')`）。
   *
   * ★ 2026-10-17 真机修复（用户：「云端数据查询慢」）：
   *   旧实现只读 AppState 缓存算了个 ageSec 就返回，**根本没去云端取** ——
   *   H5 调完只能干等后台 5 分钟节流的轮询，表现就是「点了刷新半天不变 / 很慢」。
   *   现在：① 立即返回缓存新鲜度（界面不阻塞）；② 后台真正触发一次**手动刷新**
   *   （isManual=true，绕过节流），完成后由 AppState 监听自动 onStatus 推给 H5。
   *   加 3 秒防抖：H5 可能连点/重复调用，不能把云端打爆。
   */
  statusFresh(): string {
    const s: CarStatus = AppState.carStatus;
    const fresh: boolean = s.updateAt > 0 && (Date.now() - s.updateAt) <= 5 * 60 * 1000;
    const now: number = Date.now();
    if (now - this.lastFreshKickAt >= 3000) {
      this.lastFreshKickAt = now;
      BleDaemon.refreshStatus(true).catch((e: Error): void => {
        hilog.warn(0x0000, TAG, 'statusFresh refresh failed: %{public}s', e.message);
      });
    }
    return JSON.stringify({ok:true,fresh,
      ageSec: s.updateAt > 0 ? Math.floor((Date.now() - s.updateAt) / 1000) : -1,
      kicked: true});
  }

  /**
   * 老钥匙（LEGACY）准备入口 —— H5 在「立即连接」且 keyReady=false 时会调它。
   *
   * 2.04-L：老钥匙材料统一由「扫码授权钥匙」写入（云端 shared_bt_password + uid11 手机号），
   * 这里做四件事：①判族 ②缺号时自动抓取（账号/配置里的手机号）③材料齐 → 重连认证
   * ④不齐 → 明确告诉用户缺什么，而不是笼统「未接入」。
   */
  legacyPrepare(): string {
    const fam = Preferences.resolveKeyFamily();
    const pwd: string = Preferences.scanGet('pwd').trim();
    let phone: string = Preferences.scanGet('phone').trim();
    const mac: string = Preferences.bleTargetMac();
    let ok: boolean = false;
    let msg: string = '';
    if (fam.family === 'dk') {
      ok = true;
      msg = '本车协议族=DK 新钥匙，无需老钥匙准备';
    } else if (pwd.length === 0) {
      msg = '老钥匙材料缺失：请到账户页「扫码授权钥匙」扫一次（云端会下发蓝牙密码）';
    } else if (phone.length === 0) {
      // 自动抓取：①比亚迪账号本身是 11 位手机号 ②配置里存过的 ble_phone
      let auto: string = '';
      const acc: string = Preferences.get(KEYS.BYD_ACCOUNT, '').trim();
      if (this.validPhone(acc)) {
        auto = acc;
      } else {
        const cfg: string = ConfigStore.getCachedRaw();
        if (cfg.length > 0) {
          try {
            const o = JSON.parse(cfg) as Record<string, string>;
            if (this.validPhone((o['ble_phone'] || '').trim())) { auto = o['ble_phone'].trim(); }
          } catch (e) { /* 配置格式坏掉就当没有 */ }
        }
      }
      if (auto.length > 0) {
        phone = auto;
        Preferences.scanPut('phone', auto).catch((): void => {});
        ok = true;
        msg = '已自动抓取授权手机号（' + auto.substring(0, 3) + '****' + auto.substring(7) + '），正在重连认证';
        try { BleDaemon.restartFromUser(); } catch (e) { /* 忽略：守护没起来时重连无意义 */ }
      } else {
        msg = '老钥匙已拿到蓝牙密码，但缺少授权手机号（uid11）—— 请在账户页「老钥匙手机号」里填一次';
      }
    } else if (mac.length === 0) {
      msg = '老钥匙就绪，但还没绑定车机 MAC：请点「立即连接」，扫到车机后自动绑定';
    } else {
      ok = true;
      msg = '老钥匙就绪（材料齐、车机已绑定），正在重连认证';
      try { BleDaemon.restartFromUser(); } catch (e) { /* 同上 */ }
    }
    Logger.add('[老钥匙] 准备：' + msg);
    this.pushJson('onLegacyPrepare', '{"ok":' + (ok ? 'true' : 'false') + ',"msg":' + JSON.stringify(msg) + '}');
    this.pushJson('onBleState', this.bleState());
    return JSON.stringify({ ok: ok, msg: msg, family: fam.family, source: fam.source, why: fam.why });
  }

  private validPhone(p: string): boolean {
    return p.length === 11 && p.charAt(0) === '1' && !isNaN(Number(p));
  }

  /**
   * 老钥匙授权手机号（uid11）读写 —— 老钥匙认证的用户名候选来源。
   *
   * 为什么需要手填：云端 shared_bt_password **不保证**带手机号；扫码没带出来时认证会停在
   * 「缺少 uid11 候选」，现象是车机连上了却解不开锁。这里给一次补录入口。
   */
  getLegacyPhone(): string {
    const fam = Preferences.resolveKeyFamily();
    const phone: string = Preferences.scanGet('phone').trim();
    const pwd: string = Preferences.scanGet('pwd').trim();
    const masked: string = phone.length === 11 ? phone.substring(0, 3) + '****' + phone.substring(7) : '';
    return JSON.stringify({
      ok: true,
      phone: phone,
      masked: masked,
      family: fam.family,
      familyWhy: fam.why,
      hasPwd: pwd.length > 0,
      need: fam.family !== 'dk' && pwd.length > 0 && phone.length === 0
    });
  }

  setLegacyPhone(phone: string): string {
    const p: string = (phone || '').replace(/[^0-9]/g, '');
    if (!this.validPhone(p)) {
      return JSON.stringify({ ok: false, msg: '请填 11 位手机号（老钥匙认证用的 uid11）' });
    }
    Preferences.scanPut('phone', p).catch((): void => {});
    Logger.add('[老钥匙] 手填授权手机号 = ' + p.substring(0, 3) + '****' + p.substring(7));
    this.pushJson('onBleState', this.bleState());
    try { BleDaemon.restartFromUser(); } catch (e) { /* 忽略 */ }
    return JSON.stringify({ ok: true, msg: '已保存，正在用该号码重连认证' });
  }

  loginFlow(arg: string): string {
    /* ★ BYD/carkey-harmony：账号登录整条链路已移除。
       钥匙只走「扫码授权」（BydKeyAuth → scan_* → 钥匙页写入 CarKeyLink）。
       这个方法留着只是为了不改 H5 的桥方法表（漏一个方法 UI 会静默失效），
       一律拒绝 —— 免得任何路径把账号密码写进本机，或让人以为"必须先登录"。 */
    return JSON.stringify({ ok: false, err: 'no_account_login',
      msg: '本版已移除账号登录，请用「扫码授权钥匙」' });
  }

  logoutAccount(): string {
    BleDaemon.logoutAccount();
    SessionStore.clear();
    return JSON.stringify({ok:true,loggedOut: true});
  }

  checkUpdateNow(): string {
    // 更新源须为自有 HTTPS；读取 ConfigStore.updateUrl，未配置则明确报错。
    ConfigStore.getUpdateUrl().then((u: string) => {
      if (u.length === 0) {
        const p: DiagUpdatePayload = { ok: false, error: '未配置更新源（建议配置自有 HTTPS 源）' };
        this.pushJs('window.Q && window.Q.onDiag && window.Q.onDiag(' +
          JSON.stringify({ update: p }) + ');');
        return;
      }
      const p: DiagUpdatePayload = { ok: true, url: u };
      this.pushJs('window.Q && window.Q.onDiag && window.Q.onDiag(' +
        JSON.stringify({ update: p }) + ');');
    });
    return JSON.stringify({ok:true});
  }

  ignoreUpdate(arg: string): string {
    return JSON.stringify({ok:true,ignored: arg});
  }

  openUpdateUrl(): string {
    // 跳转更新源配置（自有 HTTPS）。缺省返回"未配置"，不打开任何明文 HTTP 源。
    ConfigStore.getUpdateUrl().then((u: string) => {
      this.pushJs('window.Q && window.Q.onDiag && window.Q.onDiag(' +
        JSON.stringify({ updateUrl: u.length > 0 ? u : '未配置（请配置自有 HTTPS 更新源）' }) + ');');
    });
    return JSON.stringify({ok:true});
  }

  /**
   * 扫码授权（真实链路）：BydKeyAuth 出码→等官方 App 扫→确认→换钥匙→落盘，
   * 进度经 window.Q.onWatchQr 回 Web（phase: init/qr/confirm/ok/fail）。
   */
  watchQrStart(): string {
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    // 强制重启：上一趟还挂着先 cancel（否则 BydKeyAuth.start 遇 running 直接 return）
    BydKeyAuth.cancel();
    this.stopWatchQrHeartbeat();
    this.watchQrVer = 1;   // 对齐 APK：每趟授权从第 1 张码开始，换码递增
    this.pushWatchQr({ phase: 'init', msg: '正在准备加密通道…' });
    // 出码需网络校时+服务器签发 uuid，可能 >4s —— 心跳喂 watchdog，避免前端误判超时重启
    this.startWatchQrHeartbeat();
    this.startWatchQrTimeout();
    BydKeyAuth.start(ctx,
      (phase: AuthPhase, msg: string, s: KeyAuthSession): void => {
        if (phase === 'init') {
          this.pushWatchQr({ phase: 'init', msg: msg });
          return;
        }
        if (phase === 'qr') {
          // 二维码 RGBA → PNG → base64（异步渲染后回传）；渲染失败非静默，让用户看到
          this.stopWatchQrHeartbeat();
          this.stopWatchQrTimeout();
          // ver = 当前换码序号（对齐 APK：每轮自动换新码 ver+1，Web 显示「第 N 张码 · 自动换新」）
          const ver: number = this.watchQrVer;
          this.watchQrVer++;
          const self = this;
          self.qrToBase64(s).then((b64: string): void => {
            hilog.info(0x0000, TAG, 'QR 渲染成功 base64 %{public}d 字符', b64.length);
            self.pushWatchQr({ phase: 'qr', msg: msg, qr: b64, ver: ver });
          }).catch((e: Error): void => {
            hilog.error(0x0000, TAG, 'QR 渲染失败: %{public}s', e.message);
            self.pushWatchQr({ phase: 'fail', msg: '二维码渲染失败：' + e.message, ok: false });
          });
          return;
        }
        if (phase === 'confirm') {
          this.pushWatchQr({ phase: 'confirm', msg: msg });
          return;
        }
        if (phase === 'ok') {
          this.stopWatchQrHeartbeat();
          this.stopWatchQrTimeout();
          const dkFp: string = s.dk.length > 0 ? BydKeyAuth.fp(s.dk) : '';
          this.pushWatchQr({
            phase: 'ok', msg: msg, ok: true,
            family: s.family.length > 0 ? s.family : '',
            dkFp: dkFp
          });
          return;
        }
        if (phase === 'fail') {
          this.stopWatchQrHeartbeat();
          this.stopWatchQrTimeout();
          this.pushWatchQr({ phase: 'fail', msg: msg, ok: false, silent: msg.indexOf('已取消') >= 0 });
          return;
        }
      },
      (s: KeyAuthSession): void => {
        // 授权成功（BydKeyAuth 内部已 setKeyAuth 落盘）—— 交还 BleDaemon 用新钥匙
        hilog.info(0x0000, TAG, 'Watch 授权成功 uuid=%{public}s family=%{public}s',
          s.uuid.substring(0, 8), s.family);
      });
    return JSON.stringify({ok:true,started:true});
  }

  /** 免扫码刷新（有会话时后台静默，失败不影响手扫）。 */
  watchKeyRefresh(): string {
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    BydKeyAuth.refreshSilently(ctx).then((r: string): void => {
      // ★ 2026-10-17 真机修复：refreshSilently 失败时是 **resolve 错误字符串**（不 reject）——
      //   旧实现把任何返回串都当成功推 phase=ok ⇒ H5 弹假「授权成功」toast 并在 1.8s 后
      //   关掉弹层，把刚出的二维码一起关了（用户永远扫不上）。按前缀区分成败。
      const ok: boolean = r.indexOf('已用托管授权刷新钥匙') === 0;
      this.pushWatchQr({ phase: ok ? 'ok' : 'fail', msg: r, ok: ok, silent: true });
    }).catch((e: Error): void => {
      this.pushWatchQr({ phase: 'fail', msg: '免扫码刷新未成功：' + e.message, silent: true });
    });
    return JSON.stringify({ok:true,refreshing:true});
  }

  watchHasSession(): string {
    return Preferences.keyAuthorized() ? '1' : '0';
  }

  watchQrCancel(): string {
    BydKeyAuth.cancel();
    this.stopWatchQrHeartbeat();
    this.stopWatchQrTimeout();
    this.pushWatchQr({ phase: 'fail', msg: '已取消授权', ok: false, silent: true });
    return JSON.stringify({ok:true,cancelled: true});
  }

  /** 出码期间每 2.5s 喂前端 watchdog（防止网络慢被误判 4s 超时强制重启）。 */
  private startWatchQrHeartbeat(): void {
    this.stopWatchQrHeartbeat();
    // setInterval 返回 number，直接赋值（.ets 禁止 as unknown 断言）
    this.watchQrHeartbeat = setInterval(() => {
      this.pushWatchQr({ phase: 'log', msg: '正在连接云端生成二维码…' });
    }, 2500);
  }

  /** 停止心跳（出码/成功/失败/取消时调用）。 */
  private stopWatchQrHeartbeat(): void {
    if (this.watchQrHeartbeat !== -1) {
      clearInterval(this.watchQrHeartbeat);
      this.watchQrHeartbeat = -1;
    }
  }

  /** 出码整体超时兜底：25s 未出码即取消并报错（BydKeyAuth 网络失败会静默结束，无回调）。 */
  private startWatchQrTimeout(): void {
    this.stopWatchQrTimeout();
    this.watchQrTimeout = setTimeout(() => {
      this.stopWatchQrHeartbeat();
      this.stopWatchQrTimeout();
      BydKeyAuth.cancel();
      this.pushWatchQr({ phase: 'fail', msg: '出码超时：请检查网络后点「重新出码」', ok: false });
    }, 25000);
  }

  /** 停止超时定时器（出码/成功/失败/取消时调用）。 */
  private stopWatchQrTimeout(): void {
    if (this.watchQrTimeout !== -1) {
      clearTimeout(this.watchQrTimeout);
      this.watchQrTimeout = -1;
    }
  }

  /** 把授权进度事件推给 Web 的 window.Q.onWatchQr。 */
  private pushWatchQr(payload: WatchQrPayload): void {
    // ★ 诊断（2026-10-17 真机"二维码不显示"）：推送事件打点，真机日志可核对原生→Web 链路
    try {
      const js = 'window.Q && window.Q.onWatchQr && window.Q.onWatchQr(' +
        JSON.stringify(payload) + ');';
      hilog.info(0x0000, TAG, 'pushWatchQr phase=%{public}s len=%{public}d',
        payload.phase, js.length);
      this.pushJs(js);
    } catch (e) {
      hilog.error(0x0000, TAG, 'pushWatchQr 异常: %{public}s', JSON.stringify(e));
    }
  }

  /** 会话矩阵 → PNG base64（可扫码位图，4 倍缩放 + 4 格 quiet zone）。 */
  private async qrToBase64(s: KeyAuthSession): Promise<string> {
    const rgba = QrGenerator.toRgba(s.matrix, 4, 4);
    const pm: image.PixelMap = await image.createPixelMap(rgba.buffer, {
      size: { width: rgba.width, height: rgba.height },
      pixelFormat: image.PixelMapFormat.RGBA_8888,
      srcPixelFormat: image.PixelMapFormat.RGBA_8888,
      editable: false
    });
    const packer: image.ImagePacker = image.createImagePacker();
    const out: ArrayBuffer = await packer.packing(pm, { format: 'image/png', quality: 100 });
    return this.base64Encode(new Uint8Array(out));
  }

  /** 手写 base64（规避 ArkTS 对 util.Base64Helper 方法名差异的不确定性）。 */
  private base64Encode(u8: Uint8Array): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    let i = 0;
    // ArkTS 禁止 string[index]（arkts-no-props-by-index）—— 用 charAt 取字符
    for (; i + 2 < u8.length; i += 3) {
      const n: number = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
      out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63) +
        chars.charAt((n >> 6) & 63) + chars.charAt(n & 63);
    }
    if (i + 1 === u8.length) {
      const n: number = u8[i] << 16;
      out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63) + '==';
    } else if (i + 2 === u8.length) {
      const n: number = (u8[i] << 16) | (u8[i + 1] << 8);
      out += chars.charAt((n >> 18) & 63) + chars.charAt((n >> 12) & 63) +
        chars.charAt((n >> 6) & 63) + '=';
    }
    return out;
  }

  /* ★★★ 2026-10-17（用户：「账户tab中小爱卡片及巴法云的相关功能删除」）：
     原 cardsTable / cardsEnable / cardsDisable / cardsSaveSel / cardsRefresh 五个桥方法
     **整段删除** —— 它们是巴法云建卡/删卡的空桩（只回 {ok:true}，实际什么都没做），
     H5 侧入口也一并移除。历史遗留的 bemfa_uid 键仍由 Preferences 启动时清理。 */

  logUploadNow(): string {
    // 改为本地导出：把 cmdLog 写为文件返回路径，不内置第三方上报（避免泄露车辆/账号）。
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    try {
      const dir = ctx.cacheDir;
      const path = dir + '/qinl_cmd_log_' + Date.now().toString() + '.txt';
      const f = fileIo.openSync(path, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE);
      fileIo.writeSync(f.fd, this.logs.join('\n'));
      fileIo.closeSync(f);
      return JSON.stringify({ok:true,exported: true, path});
    } catch (e) {
      return JSON.stringify({ok:false,error:'日志导出失败：' + JSON.stringify(e)});
    }
  }

  // ============ 骨架：保活 / 权限 / 系统能力 ============

  keeperStart(): string {
    // 鸿蒙后台保活：申请【蓝牙相关】长时任务，否则退后台不允许蓝牙扫描/后台TCP被断。
    // 真机验证点：Mate70 Pro 上需同时引导用户开启"应用启动管理→允许自启动/关联启动/后台活动"。
    // ★ 崩溃修复（真机 jscrash 2026-10-17）：startBackgroundRunning 第 3 参必须是 WantAgent
    //   对象，旧代码传了 {taskId,delayTime} 普通对象 → 参数校验同步抛 BussinessError 401，
    //   异常穿透到 ArkWeb 桥调用直接杀死进程。现在：先 getWantAgent 再申请，全程 try/catch。
    const ctx = this.context();
    if (ctx === null) {
      return JSON.stringify({ok:false,error:'上下文未就绪'});
    }
    try {
      const bgMode = backgroundTaskManager.BackgroundMode.BLUETOOTH_INTERACTION;
      // ★ 2.04-L 修复：bundleName 不能写死。换包名后写死的旧名会让 WantAgent 失效，
      //   startBackgroundRunning 抛「Invalid wantAgent object.」（系统日志：
      //   BMSCommon: bundle not exist -n com.tangl.car.hmos）→ 长时任务永远起不来。
      const bn: string = ctx.applicationInfo.name;
      if (bn === undefined || bn === null || bn.length === 0) {
        return JSON.stringify({ok:false,error:'取不到本应用包名，无法申请长时任务'});
      }
      const wantObj: Want = { bundleName: bn, abilityName: 'MainAbility' };
      const wants: Array<Want> = [wantObj];
      // ★ 真机修复（2026-10-17 11:57 实锤「wantAgent 构造失败: Invalid input parameter」）：
      //   本 SDK 的 WantAgentInfo 仅给 wants + requestCode 不够，**operationType 必填**
      //   （对齐 BleDaemon.startContinuousTask 的 actionType 写法，它一直没报错）。
      const info: wantAgent.WantAgentInfo = {
        wants: wants,
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      wantAgent.getWantAgent(info).then((wa: WantAgent): void => {
        backgroundTaskManager.startBackgroundRunning(ctx, bgMode, wa).then((): void => {
          hilog.info(0x0000, TAG, '蓝牙长时任务已申请');
        }).catch((e: Error): void => {
          hilog.error(0x0000, TAG, 'keeperStart 申请失败: %{public}s', String(e));
        });
      }).catch((e: Error): void => {
        hilog.error(0x0000, TAG, 'keeperStart wantAgent 构造失败: %{public}s', String(e));
      });
      // ★ 对齐安卓语义：点「立即连接/重新连接」= 重启前台服务（守护+扫描+建链），
      //   不能只申请保活。旧实现只申请长时任务 ⇒ 守护已停/扫描被系统掐掉时
      //   点多少次都没反应（用户「蓝牙不能启动扫描」的根因之一）。
      BleDaemon.restartFromUser();
      return JSON.stringify({ok:true,started: true, note: '已申请蓝牙长时任务（需真机验证 + 手动后台授权）'});
    } catch (e) {
      hilog.error(0x0000, TAG, 'keeperStart 异常: %{public}s', JSON.stringify(e));
      return JSON.stringify({ok:false,error:'长时任务申请异常：' + JSON.stringify(e)});
    }
  }

  keeperStop(): string {
    try {
      const ctx = this.context();
      if (ctx !== null) {
        backgroundTaskManager.stopBackgroundRunning(ctx).catch((): void => {});
      }
    } catch (e) {
      // 忽略停止失败
    }
    // ★「断开」必须真的停守护（含扫描/连接）——旧实现只停长时任务，
    //   守护与扫描照跑，用户点了「断开」实际没断，再点「立即连接」也看不出变化。
    BleDaemon.stop();
    return JSON.stringify({ok:true,stopped: true});
  }

  /**
   * ★ 2026-10-20（用户：「申请电池白名单没有反应」+「打开启动管理提示本机没有找到启动管理入口」）：
   * 旧实现全是未实现桩。鸿蒙没有 Android 的电池优化白名单 / 独立启动管理页，
   * 正确等价落点 = **本应用详情设置页**（系统设置 → 应用 → 本应用），
   * 用系统隐藏 intent `ohos.want.action.app.details` 拉起。
   */
  openAppDetails(): string {
    const ctx = this.ctx;
    if (ctx === null) {
      return '0';
    }
    const bundle: string = ctx.abilityInfo.bundleName;
    // ★ 2026-10-20 真机验证：鸿蒙 NEXT 上 `ohos.want.action.app.details` 隐式 intent
    //   弹「暂无可用打开方式」；正确姿势 = 显式拉系统设置 + uri application_info_entry + pushParams。
    const want: Want = {
      bundleName: 'com.huawei.hmos.settings',
      abilityName: 'com.huawei.hmos.settings.MainAbility',
      uri: 'application_info_entry',
      parameters: { pushParams: bundle }
    };
    try {
      // startAbility 是异步的：同步异常视为失败，异步失败走日志（极少见）。
      ctx.startAbility(want).then((): void => {
        hilog.info(0x0000, TAG, 'openAppDetails ok bundle=%{public}s', bundle);
      }).catch((e: Error): void => {
        hilog.error(0x0000, TAG, 'openAppDetails failed: %{public}s', JSON.stringify(e));
      });
      return '1';
    } catch (e) {
      hilog.error(0x0000, TAG, 'openAppDetails sync failed: %{public}s', JSON.stringify(e));
      return '0';
    }
  }

  /** ★ 2026-10-20：H5「去修保活」按钮的落点也统一到本应用详情页（旧桩恒回失败）。 */
  openKeepAliveFix(): string {
    return this.openAppDetails();
  }

  /** 旧入口保留：与 openAppDetails 同一落点（H5 btnOpenAutoStart 已改走 openAppDetails）。 */
  openAutoStart(): string {
    return this.openAppDetails();
  }

  autoStartSteps(): string {
    return JSON.stringify({ok:true,steps: new Array<string>()});
  }

  /**
   * ★ 2026-10-20（用户：「电池优化白名单显示未加入」）：
   * 鸿蒙没有 Android 的电池优化白名单 —— harmony:true 让 H5 显示「无需设置」，
   * 不再照搬安卓的「未加入（后台可能被杀）」吓用户。
   */
  batteryIgnored(): string {
    return JSON.stringify({ok:true, ignored:false, harmony:true});
  }

  /**
   * ★ 2026-10-20（用户：「开机自启不能用」）：
   * 鸿蒙不给第三方 App 开机自启机制（无 BOOT_COMPLETED 等价广播）——
   * platform:'harmony' + autoStart:'na'，H5 据此显示「鸿蒙不支持自启（靠长时任务保活）」。
   */
  keepAliveReport(): string {
    // ★ 2.05：不再是死桩 —— 返回守护真实状态、启动/被取消/被暂停次数与最后原因。
    //   鸿蒙没有电池白名单/开机自启，字段如实标 na（H5 已有 harmony 分支）。
    try {
      return BleDaemon.keepAliveSnapshot();
    } catch (e) {
      return JSON.stringify({ ok: false, alive: false, platform: 'harmony', autoStart: 'na' });
    }
  }

  // ★ 2026-10-25（用户：「直接删除系统级唤醒」）：companionAssoc / companionDiag
  //   两个桩方法与白名单项随 CDM 面板一并删除（鸿蒙 7.0 三方应用不承诺设备靠近唤醒）。
}
