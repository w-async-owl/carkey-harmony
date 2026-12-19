import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { Logger } from './Logger';
import { WatchCipher } from './WatchCipher';
import { CmdLogStore } from './CmdLogStore';
import { SecureStore, SecureEntry } from './SecureStore';

/**
 * 配置存储（对齐安卓 CredentialManager / SharedPreferences）。
 * 凭据加密存储本版先用明文占位，正式版迁移到 Asset Store Kit / huks。
 */
const TAG = 'Preferences';
const STORE = 'qinl_store';

// 配置键（与原 App CredentialManager 对齐）
export const KEYS = {
  RSSI_ENTER: 'rssi_enter',          // 进入(解锁)阈值，默认 -70
  RSSI_EXIT: 'rssi_exit',            // 离开(锁车)阈值，默认 -80
  RSSI_MID: 'rssi_mid',              // 中间档参考线，默认 -75（近/中/远 三档）
  DEBOUNCE: 'rssi_debounce',         // 去抖次数 N
  // ★ 2026-10-26（对齐 1.62：「把这几个对应的设置界面做出来，有时候还需要调整」）：
  //   锁车概率窗口此前写死在 ProximityConfig.FAR_WINDOW_HITS（15/24 轮），界面无从调整。
  //   ⚠ 锁车**确认轮数**不在这里再落一个键 —— 它已有真源 adv_far_confirm_ms
  //   （蓝牙页「波形采样调整」卡的 scan.farConfirmMs），见 AdvParams.lockConfirmRounds()。
  //   两边各存一份必然打架：谁后写谁生效，另一个界面变成假开关。
  LOCK_WINDOW_HITS: 'lock_window_hits', // 锁车概率窗口（24 轮内命中数，10~20，默认 15）
  CAL_ANCHOR: 'cal_anchor_rssi',     // ★ v55 标定锚点 EMA 值（0 = 未标定）
  THRESH_MANUAL_FIRST: 'thresh_manual_first', // ★ v57k 手调阈值优先（true=手调覆盖标定）
  AUTO_NEAR: 'auto_near',            // 走近自动解锁
  AUTO_FAR: 'auto_far',              // 离开自动锁车
  LOCK_ALARM_SOUND: 'lock_alarm_sound', // 锁车失败告警音
  BLE_TARGET_MAC: 'ble_target_mac',  // 已绑定车机 MAC
  BLE_TARGET_NAME: 'ble_target_name', // 已绑定车机名
  BYD_ACCOUNT: 'byd_account',
  BYD_PASSWORD: 'byd_password',
  BYD_CTRL_PIN: 'byd_ctrl_pin',
  // —— 本轮新增 ——
  CLOUD_BASE: 'cloud_base',        // 云端服务基址（可自建中转/官方云，留空=未配置）
  KEY_TOKEN: 'key_token',          // 扫码授权得到的钥匙令牌
  KEY_VIN: 'key_vin',              // 车辆 VIN（授权/云端返回）
  KEY_AUTH_AT: 'key_auth_at',      // 授权时间（epoch ms）
  AUTO_START: 'auto_start',        // 进 App 自动启动守护
  SOUND_ON: 'sound_on',            // 提示音 / 告警音总开关
  STATUS_POLL_SEC: 'status_poll',  // 车况轮询间隔（秒，0=不轮询）
  // —— 比亚迪云会话令牌（对齐安卓 BydSessionStore）——
  // ⚠ 存的是令牌不是密码：App 重启后不用重新登录，也能直接拉车况。
  //   少了这组键，用户每次重启 App 都要重新输密码点登录（实测「刷新车况」点了没反应）。
  SESSION_USER_ID: 'byd_session_user_id',
  SESSION_SIGN_TOKEN: 'byd_session_sign_token',
  SESSION_ENCRY_TOKEN: 'byd_session_encry_token',
  SESSION_SUPER_ID: 'byd_session_super_id',
  SESSION_CREATED_AT: 'byd_session_created_at',
  SESSION_IDT2: 'byd_session_idt2', // 本账号是否必须用 identifierType=2（非车主档）
  // —— 车辆档案（照安卓 BydLocal.refreshVehicleInfo）——
  // 从 getAllListByUserId 车辆列表深搜出来的车型名/车牌，首页 Hero 卡显示。
  VEH_MODEL: 'veh_model',          // 车型名称，如「汉EV 2024款」
  VEH_PLATE: 'veh_plate',          // 车牌号
  VEH_INFO_AT: 'veh_info_at',        // 上次取到的epoch ms（用于 1 小时缓存）
  VEH_INFO_OK: 'veh_info_ok',       // 上次是否取成功（失败用短缓存，避免每次刷车况都打一遍）
  VEH_CUSTOM_IMG: 'veh_custom_img', // 用户长按上传的车照（本地文件名，存 filesDir）
  // —— 外观 ——
  THEME_MODE: 'theme_mode',          // 'system' | 'dark' | 'light'
  START_TAB: 'start_tab',            // 上次停留的 Tab
  // ★ 以车身反馈为准的回执（见 cloud/CmdReceipt）：
  //   开启后，受理成功的控车指令会再拉车况核对车身状态，
  //   台账里会多一段「车身反馈：…」；关闭则只记云端受理。
  RECEIPT_ON: 'receipt_on',
  /** ★ v53：结构化诊断日志开关（落 files/forensics.csv）。 */
  FORENSICS_ON: 'forensics_on',
  // —— 自定义车名（顶栏/首页 hero 卡，用户长按车名修改；空=不自定义，用云端车型名）——
  CAR_NAME: 'car_name',
  // —— 三档阈值标定（见 proximity/RssiRecorder）——
  //   实录样本按标签压缩成 "标签:值,值,值|标签:值,值" 存一条，
  //   不用JSON —— ArkTS 的 preferences 存长字符串虽可行，但自己压缩更省空间、
  //   也避免解析异常把整个标定历史丢掉。
  RSSI_CALIB: 'rssi_calib',
  // —— 控车通道偏好（见 controller/ControlChannel）——
  //   auto  = 蓝牙优先，不可用/失败自动落云端
  //   ble   = 强制蓝牙（不回落，用于验证蓝牙链路本身）
  //   cloud = 强制云端（省电/避开车机休眠，用于对照）
  // 存的是"偏好"，不是"实际用的通道" —— 实际通道由当次仲裁结果决定，
  // 台账里会写明「为什么走了这条路」，避免"我明明选了蓝牙怎么走的是云端"这种说不清的情况。
  CHANNEL_PREF: 'channel_pref',
  // —— 夜间省电（v53，2026-10-10 整晚耗电取证后新增）——
  //   夜间窗内：BLE 断连重试 8s→60s、车况轮询≥15min、连接态 RSSI 500ms→3s。
  //   白天行为零变化；时段可自选，支持跨零点（如 23:00 → 06:30）。
  NIGHT_ON: 'night_on',
  NIGHT_START: 'night_start',   // 'HH:mm'
  NIGHT_END: 'night_end',       // 'HH:mm'
  // —— 喂狗节拍（2.02，长时任务 TASK_DETECTION 抽查兜底）——
  //   后台 + 未连接 + 不在车边时，每 N 秒发起一次廉价建链，保证系统每 60s
  //   的「你真在用蓝牙吗」抽查窗口里始终有本应用的 BLE 事件。
  //   关掉 = 回到纯退避（省射频，但系统抽查落空时通知卡片会被摘）。
  DOG_ON: 'dog_on',
  DOG_FEED_SEC: 'dog_feed_sec',  // 15~120 秒，默认 30
  // ★ v42 设备指纹（登录响应 token.imeiMd5，MQTT clientId 原料）——
  //   ASCII 副本曾单独加过，中文源漏了导致两树分叉；v53 补齐对齐。
  IMEI_MD5: 'byd_imei_md5',
  // —— 控车设置（H5 蓝牙页「控车设置」卡，2026-10-17 真机对齐安卓 WebBridge）——
  TEMP_PARK: 'temp_park',        // 临时下车（一次性只锁车）：离开只上锁，不熄火不关窗；走近解锁成功后自动关闭
  // ★ 2026-10-27（用户：「离开自动锁车，锁车、熄火、关窗不再受车辆行驶状态限制，直接执行」）：
  //   离开自动锁车的附加步骤（锁车恒选，不写进值里）：'off'=熄火 / 'windows'=关车窗。
  //   '' = 只锁车；缺省 'windows,off' = 三件套全做。
  LOCK_STEPS: 'lock_steps',
  LOCK_STEPS_SEEDED: 'lock_steps_seeded', // 三件套默认值的一次性播种标记
  //   原因：临时停车不熄火/开着空调离开是最常见的场景，硬拦等于自动锁车永远不会执行；
  //   空调开着本身也不能证明人在车内（远程空调开着、下车取快递都常见）。
  //   需要「车内有人时别锁」的用户，勾上本开关，或用更精确的「临时下车」。
  // ★ 3.16.22：趋势解锁（默认**关**）+ 趋势跨度（秒，5~300，默认 10）。
  //   起因：手机揣兜 / 被身体遮挡会让同一物理位置的信号整体弱 10~15dB，
  //   而判定窗只有 10dB（进 -70 / 离 -80）⇒ 部分用户贴到车边也不解锁（罚站）。
  //   ★ 使用反馈：「好多人是可以用的呀，只是有部分人出现了这个问题，你不能一刀直接切。」
  //     ⇒ 必须做成用户自选，不许内置默认开。
  //   开 = 解锁方向改用「趋势 + 曲率」判定（窗内净提升 ≥ 灵敏度就认走近），
  //        不再要求上穿绝对进入阈值线；**离开（锁车）方向完全不受影响**。
  NEAR_TREND: 'ble_near_trend',
  NEAR_TREND_WIN: 'ble_near_trend_win',
  /* ★ 1.89（移植群友稳定版「锁后 3 分钟兜底熄火」+ 用户要求做成可开关/可调）：
     锁车成功 N 分钟后检查：蓝牙已断 + 车辆仍在启动 → 云端自动补一发熄火。 */
  POST_LOCK_POWER: 'ble_post_lock_power',
  POST_LOCK_POWER_MIN: 'ble_post_lock_power_min',
  // ★ 3.16.28：常连模式（默认**关**）。开 = GATT 常驻连接读信号（受限机型救急）；
  //   关 = 纯广播扫描（省电，3.16.x 现行）。
  ALWAYS_CONN: 'always_conn',
  // —— 蓝牙页「波形采样调整」卡 ——
  DIAG_MODE: 'diag_mode',        // 息屏取样本（对齐安卓 DIAG_MODE_KEY）
  // ★ 2026-10-27（用户：「熄火和关窗不能蓝牙直发，增加蓝牙直发」）：
  //   DK 真机标定补充表（JSON：action → {cmd,ts,note}）。蓝牙页隐藏卡「DK 码标定试验」
  //   里试验通过的码经 dkCalCommit 写进来，DkCarController.supports()/effectiveCmd()
  //   读取后放行蓝牙直发 —— 内置白名单（0x05/07/18/1a/0a）之外的唯一合法扩容口，
  //   码值必须真机验证过，**禁止手工猜测写入**（0x1a 实为开尾箱的前车之鉴）。
  DK_CAL_EXTRA: 'dk_cal_extra',
  // ★ 2026-10-27（用户：「删除媒体蓝牙抑制设置及相关代码」）：
  //   媒体蓝牙抑制整块删除，键 media_bt_mac / media_bt_name / media_bt_suppress 不再读写。
  //   历史值与 BLE 车机地址（ble_target_mac）本来就分属两套，残留不影响绑定/扫描。
  // —— WorkScheduler 周期自检（2026-10-25）：守护被杀后系统拉起扩展判活 → 发一键恢复通知
  SELF_HEAL_ON: 'self_heal_on', // 默认开；关 = 注销周期 work，纯长时任务保活
};

/** 控车通道偏好取值。 */
export const ChannelPref = {
  AUTO: 'auto',
  BLE: 'ble',
  CLOUD: 'cloud',
} as const;

class Prefs {
  private static pm: preferences.Preferences | null = null;
  private static ctx: common.Context | null = null;

  // ★ 2026-10-25：签名放宽为 common.Context —— WorkScheduler 扩展进程也要 init
  //   （createModuleContext('entry') 返回的是 Context，不是 UIAbilityContext），
  //   目的是对齐主进程的 preferences 存储目录读取 ble_target_mac 等配置。
  static init(ctx: common.Context): void {
    Prefs.ctx = ctx;
    try {
      Prefs.pm = preferences.getPreferencesSync(ctx, { name: STORE });
      //★ 清掉已下线的巴法云 MQTT 遗留键（曾用于小爱语音通道，本项目面向鸿蒙，
      //   该通道已整体移除）。留着只是死数据，但删掉能避免日后误判"配置还在"。
      Prefs.pm?.delete('bemfa_uid');
      Prefs.pm?.delete('mqtt_on');
    } catch (e) {
      Logger.add(`Preferences init failed: ${(e as Error).message}`);
    }
    // ★ 2.05：凭据迁移到 Asset Store。必须在 pm 就绪后、任何业务读取之前做。
    //   读明文 → 写保险箱 → 清明文；Asset 不可用时 SecureStore 自己降级，不影响启动。
    try {
      const entries: Array<SecureEntry> = [];
      for (const key of SecureStore.KEY_LIST) {
        const v: string = Prefs.rawGet(key, '');
        if (v.length > 0) {
          entries.push({ key: key, value: v });
        }
      }
      if (entries.length > 0) {
        SecureStore.init(entries, (k: string): void => {
          try {
            Prefs.pm?.putSync(k, '');
            Prefs.pm?.flushSync();
          } catch (e) {
            Logger.add(`[凭据] 清明文 ${k} 失败: ${(e as Error).message}`);
          }
        });
      } else {
        SecureStore.init([], (_k: string): void => {});
      }
    } catch (e) {
      Logger.add(`[凭据] 迁移异常: ${(e as Error).message}`);
    }
  }

  /** 不走保险箱的裸读（迁移 / 诊断用）。 */
  static rawGet(key: string, def: string): string {
    if (!Prefs.pm) return def;
    try {
      return Prefs.pm.getSync(key, def) as string;
    } catch (e) {
      Logger.add(`Preferences rawGet(${key}) failed: ${(e as Error).message}`);
      return def;
    }
  }

  // getSync 声明为可能抛异常，ArkTS 要求显式处理（否则编译告警）。
  static get(key: string, def: string): string {
    if (!Prefs.pm) return def;
    // ★ 2.05：敏感键优先读 Asset Store；未迁移/不可用时回落到原存储。
    if (SecureStore.isSensitive(key)) {
      const raw: string = Prefs.rawGet(key, '');
      const secure: string = SecureStore.get(key, raw);
      return secure.length > 0 ? secure : def;
    }
    return Prefs.rawGet(key, def);
  }

  static getInt(key: string, def: number): number {
    if (!Prefs.pm) return def;
    try {
      return Prefs.pm.getSync(key, def) as number;
    } catch (e) {
      Logger.add(`Preferences getInt(${key}) failed: ${(e as Error).message}`);
      return def;
    }
  }

  static getBool(key: string, def: boolean): boolean {
    if (!Prefs.pm) return def;
    try {
      return Prefs.pm.getSync(key, def) as boolean;
    } catch (e) {
      Logger.add(`Preferences getBool(${key}) failed: ${(e as Error).message}`);
      return def;
    }
  }

  static async put(key: string, val: string | number | boolean): Promise<void> {
    if (!Prefs.pm) return;
    try {
      // ★ 2.05：敏感键写保险箱，Preferences 只留空串。
      //   保险箱不可用（set 返回 false）时原样写明文 —— 保证功能不因加密失败而不可用。
      if (SecureStore.isSensitive(key)) {
        const s: string = typeof val === 'string' ? val : String(val);
        const ok: boolean = SecureStore.set(key, s);
        await Prefs.pm.put(key, ok ? '' : s);
        await Prefs.pm.flush();
        return;
      }
      await Prefs.pm.put(key, val);
      await Prefs.pm.flush();
    } catch (e) {
      Logger.add(`Preferences put failed: ${(e as Error).message}`);
    }
  }
}

export class Preferences {
  static init = Prefs.init;

  static get(key: string, def: string): string { return Prefs.get(key, def); }
  static getInt(key: string, def: number): number { return Prefs.getInt(key, def); }
  static getBool(key: string, def: boolean): boolean { return Prefs.getBool(key, def); }
  static put(key: string, val: string | number | boolean): Promise<void> { return Prefs.put(key, val); }

  // —— 报警中心（★ 2.05）——
  /** 当前未处理的报警 JSON（空 = 无）。落盘只为"回前台还能看到"，不参与判定。 */
  static alarmJson(): string { return Prefs.get('alarm_current_json', ''); }
  static setAlarmJson(v: string): Promise<void> { return Prefs.put('alarm_current_json', v); }

  // —— 便捷封装 ——
  static bleTargetMac(): string { return Prefs.get(KEYS.BLE_TARGET_MAC, '').trim(); }
  static setBleTargetMac(mac: string): Promise<void> { return Prefs.put(KEYS.BLE_TARGET_MAC, mac); }
  static bleTargetName(): string { return Prefs.get(KEYS.BLE_TARGET_NAME, '').trim(); }
  static setBleTargetName(name: string): Promise<void> { return Prefs.put(KEYS.BLE_TARGET_NAME, name); }

  static enterThreshold(): number { return Prefs.getInt(KEYS.RSSI_ENTER, ProximityDefaults.ENTER); }
  static exitThreshold(): number { return Prefs.getInt(KEYS.RSSI_EXIT, ProximityDefaults.EXIT); }
  /**
   * ★ 2026-10-17：示波器上长按拖阈值线（H5 `setRssiEnter` / `setRssiExit`）。
   * 与设置页滑条共用同一对存储键，写完全局立即生效（引擎每轮从 resolveThresholds 读）。
   * 取值范围按安卓习惯钳在 -100 ~ -30，并保证 enter > exit（否则迟滞环反向，判定会来回抖）。
   */
  static setEnterThreshold(v: number): Promise<void> {
    const n: number = Math.round(Math.min(-30, Math.max(-100, v)));
    return Prefs.put(KEYS.RSSI_ENTER, n);
  }
  static setExitThreshold(v: number): Promise<void> {
    const n: number = Math.round(Math.min(-30, Math.max(-100, v)));
    return Prefs.put(KEYS.RSSI_EXIT, n);
  }
  /** 息屏取样本（对齐安卓 DIAG_MODE_KEY）：开 = 息屏/后台也持续高频采样。 */
  static diagMode(): boolean { return Prefs.getBool(KEYS.DIAG_MODE, false); }
  static setDiagMode(on: boolean): Promise<void> { return Prefs.put(KEYS.DIAG_MODE, on); }
  /** 中间档参考线：只用于距离尺显示"中"的位置与标定建议，不参与解锁/锁车判定。 */
  static midThreshold(): number { return Prefs.getInt(KEYS.RSSI_MID, ProximityDefaults.MID); }
  static debounceN(): number { return Math.max(1, Prefs.getInt(KEYS.DEBOUNCE, ProximityDefaults.DEBOUNCE)); }

  /**
   * ★ 2026-10-26：单独保存解锁确认轮数（3~7），不再连带改阈值。
   * 旧入口只有 setThresholds / setThresholdsAll（三档一起写），调轮数会顺带把
   * enter/exit 覆盖成调用方传的值 —— 设置页只想改轮数时没法安全落盘。
   */
  static clampDebounceN(v: number): number {
    return Math.min(7, Math.max(3, Math.round(v)));
  }

  static setDebounceN(v: number): Promise<void> {
    return Prefs.put(KEYS.DEBOUNCE, Preferences.clampDebounceN(v));
  }

  /**
   * ★ 2026-10-26：锁车概率窗口（10~20，默认 15）。
   * 24 轮窗口内命中这么多轮即判「远离」（与「连续 3 轮快速兜底」是 OR 关系）。
   * 调小更灵敏、调大更稳；引擎每轮读一次，改完立即生效。
   */
  static lockWindowHits(): number {
    const v: number = Prefs.getInt(KEYS.LOCK_WINDOW_HITS, 15);
    return Preferences.clampLockWindowHits(v);
  }

  static clampLockWindowHits(v: number): number {
    return Math.min(20, Math.max(10, Math.round(v)));
  }

  static setLockWindowHits(v: number): Promise<void> {
    return Prefs.put(KEYS.LOCK_WINDOW_HITS, Preferences.clampLockWindowHits(v));
  }

  // —— 三档标定样本（落盘，重启不丢）——
  static calibRaw(): string { return Prefs.get(KEYS.RSSI_CALIB, ''); }
  static setCalibRaw(v: string): Promise<void> { return Prefs.put(KEYS.RSSI_CALIB, v); }

  static autoNearEnabled(): boolean { return Prefs.getBool(KEYS.AUTO_NEAR, true); }
  static autoFarEnabled(): boolean { return Prefs.getBool(KEYS.AUTO_FAR, true); }
  /**
   * ★ 2026-10-27（用户：「删除断连 30s 自动锁车设置项」）：开关与背后的断连锁车触发
   * 已整体删除。离开自动锁车只剩「RSSI 判远」一条触发路径
   * （概率窗口 + 连续 N 轮，见 ProximityEngine），断连本身不再排锁车。
   * 历史键 disc_lock_30s 不再读取，旧值残留无副作用。
   */
  static lockAlarmSoundEnabled(): boolean { return Prefs.getBool(KEYS.LOCK_ALARM_SOUND, true); }

  static setAutoNear(on: boolean): Promise<void> { return Prefs.put(KEYS.AUTO_NEAR, on); }
  static setAutoFar(on: boolean): Promise<void> { return Prefs.put(KEYS.AUTO_FAR, on); }
  static setLockAlarmSound(on: boolean): Promise<void> { return Prefs.put(KEYS.LOCK_ALARM_SOUND, on); }
  // —— 离开自动锁车三件套（锁车必选 + 熄火 + 关车窗）——
  /** 三件套默认值：锁车 + 熄火 + 关车窗（用户 2026-10-27 定稿）。 */
  static readonly DEFAULT_LOCK_STEPS: string = 'windows,off';

  /**
   * 离开自动锁车的附加步骤（逗号分隔，不含恒选的 lock）：'off'=熄火 / 'windows'=关车窗。
   * '' = 只锁车（两个复选框都取消）。
   * 历史脏值（'ac_off' / 重复项 / 未知项）一律丢弃 —— 旧版曾有「发关空调来断电」的
   * 熄火候选，用户已明确不要那条路，读到也不许再执行。
   */
  static lockStepsSel(): string {
    return Preferences.normalizeLockSteps(
      Prefs.get(KEYS.LOCK_STEPS, Preferences.DEFAULT_LOCK_STEPS));
  }
  static setLockStepsSel(v: string): Promise<void> {
    return Prefs.put(KEYS.LOCK_STEPS, Preferences.normalizeLockSteps(v));
  }
  /** 是否勾了任何附加步骤（false = 只锁车）。 */
  static lockChainActive(): boolean { return Preferences.lockStepsSel().length > 0; }

  private static normalizeLockSteps(v: string): string {
    const parts: string[] = (v || '').split(',').map((s: string): string => s.trim());
    const keep: string[] = [];
    for (const p of parts) {
      if ((p === 'off' || p === 'windows') && keep.indexOf(p) < 0) { keep.push(p); }
    }
    return keep.join(',');
  }

  /**
   * ★ 2026-10-27：三件套默认值的**一次性播种**。
   *
   * 为什么需要：1.62 曾按用户要求把「锁车动作」整块删掉，设备上 `lock_steps`
   * 可能残留空串（= 只锁车）。升级到本版本后若不处理，用户会看到"功能回来了
   * 但熄火/关窗不执行"。这里只在**从未播种过**时把默认值补上，之后用户的
   * 勾选永远优先（取消勾选后不会再被覆盖回来）。
   */
  static async seedLockStepsOnce(): Promise<void> {
    if (Prefs.getBool(KEYS.LOCK_STEPS_SEEDED, false)) { return; }
    const cur: string = Prefs.get(KEYS.LOCK_STEPS, '');
    if (cur.length === 0) {
      await Prefs.put(KEYS.LOCK_STEPS, Preferences.DEFAULT_LOCK_STEPS);
      Logger.add('[设置] 锁车动作一次性播种为「熄火 + 关车窗」（此前为空/缺失 = 只锁车）');
    }
    await Prefs.put(KEYS.LOCK_STEPS_SEEDED, true);
  }

  // —— 控车设置：临时下车——
  /**
   * 临时下车开关（默认关）—— ★ 2026-11-03 改为「一次性只锁车」模式：
   *   开 = 离开只上锁（不熄火、不关窗，且不排锁后兜底熄火）；走近照常解锁；
   *   走近自动解锁成功后**自动关闭**本开关（一次性），恢复原本的锁车三件套。
   *   旧口径「车未熄火时暂停自动锁车」已废弃（会把车留在未上锁状态）。
   */
  static tempParkEnabled(): boolean { return Prefs.getBool(KEYS.TEMP_PARK, false); }
  static setTempPark(on: boolean): Promise<void> { return Prefs.put(KEYS.TEMP_PARK, on); }
  // —— ★ 3.16.22 趋势解锁 / 3.16.28 常连模式（对齐安卓 BleRuntime）——
  /** 趋势解锁开关（默认关）：开 = 解锁改用「趋势 + 曲率」判定，不再看上穿绝对阈值线。 */
  static nearTrendEnabled(): boolean { return Prefs.getBool(KEYS.NEAR_TREND, false); }
  static setNearTrend(on: boolean): Promise<void> { return Prefs.put(KEYS.NEAR_TREND, on); }
  /** 趋势跨度（秒，往回看多久取最低信号作基准）；默认 10，夹在 5~300。 */
  static nearTrendWinSec(): number {
    const n: number = Prefs.getInt(KEYS.NEAR_TREND_WIN, 10);
    return n < 5 ? 5 : (n > 300 ? 300 : n);
  }
  static setNearTrendWinSec(sec: number): Promise<void> {
    const n: number = sec < 5 ? 5 : (sec > 300 ? 300 : sec);
    return Prefs.put(KEYS.NEAR_TREND_WIN, n);
  }
  // —— ★ 1.89 锁后兜底熄火（移植群友稳定版 + 用户「设置里加开关、3 分钟可调」）——
  /** 锁后兜底熄火开关（默认关）：锁车成功 N 分钟后蓝牙已断且车仍启动 → 云端补熄火。 */
  static postLockPowerEnabled(): boolean { return Prefs.getBool(KEYS.POST_LOCK_POWER, false); }
  static setPostLockPower(on: boolean): Promise<void> { return Prefs.put(KEYS.POST_LOCK_POWER, on); }
  /** 兜底检查延迟（分钟）；默认 3，夹在 1~30（群友版固定 3 分钟，这里做成可调）。 */
  static postLockPowerMin(): number {
    const n: number = Prefs.getInt(KEYS.POST_LOCK_POWER_MIN, 3);
    return n < 1 ? 1 : (n > 30 ? 30 : n);
  }
  static setPostLockPowerMin(min: number): Promise<void> {
    const n: number = min < 1 ? 1 : (min > 30 ? 30 : min);
    return Prefs.put(KEYS.POST_LOCK_POWER_MIN, n);
  }
  /** 常连模式开关（默认关）：开 = GATT 常驻连接读信号；关 = 纯广播扫描。 */
  static alwaysConnEnabled(): boolean { return Prefs.getBool(KEYS.ALWAYS_CONN, false); }
  static setAlwaysConn(on: boolean): Promise<void> { return Prefs.put(KEYS.ALWAYS_CONN, on); }
  // ★ 2026-10-27：媒体蓝牙抑制（mediaBtMac / mediaBtName / mediaSuppressEnabled /
  //   setMediaSuppress / setMediaBt）已随设置项整体删除，不再有「连着媒体蓝牙就不解锁」判据。
  // —— DK 真机标定补充表（隐藏卡「DK 码标定试验」写入，DkCarController 消费）——
  static dkCalExtra(): string { return Prefs.get(KEYS.DK_CAL_EXTRA, ''); }
  static setDkCalExtra(json: string): Promise<void> { return Prefs.put(KEYS.DK_CAL_EXTRA, json); }
  // —— WorkScheduler 周期自检开关（默认开）——
  static guardSelfHealEnabled(): boolean { return Prefs.getBool(KEYS.SELF_HEAL_ON, true); }
  static setGuardSelfHeal(on: boolean): Promise<void> { return Prefs.put(KEYS.SELF_HEAL_ON, on); }
  // —— 云端服务 ——
  static cloudBase(): string { return Prefs.get(KEYS.CLOUD_BASE, '').trim(); }
  static setCloudBase(v: string): Promise<void> { return Prefs.put(KEYS.CLOUD_BASE, v.trim()); }

  // —— 钥匙授权 ——
  static keyToken(): string { return Prefs.get(KEYS.KEY_TOKEN, ''); }
  static keyVin(): string { return Prefs.get(KEYS.KEY_VIN, ''); }
  /** 只写 VIN（来源：账号登录后从云端车辆列表取回）。 */
  static setKeyVin(vin: string): Promise<void> { return Prefs.put(KEYS.KEY_VIN, vin); }
  static keyAuthAt(): number { return Prefs.getInt(KEYS.KEY_AUTH_AT, 0); }
  static keyAuthorized(): boolean { return Prefs.get(KEYS.KEY_TOKEN, '').length > 0; }
  static setKeyAuth(token: string, vin: string): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.KEY_TOKEN, token),
      Prefs.put(KEYS.KEY_VIN, vin),
      Prefs.put(KEYS.KEY_AUTH_AT, Date.now()),
    ]).then(() => {});
  }
  static clearKeyAuth(): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.KEY_TOKEN, ''),
      Prefs.put(KEYS.KEY_VIN, ''),
      Prefs.put(KEYS.KEY_AUTH_AT, 0),
    ]).then(() => {});
  }

  // —— 车辆档案（照安卓 BydLocal.refreshVehicleInfo）——
  static vehModel(): string { return Prefs.get(KEYS.VEH_MODEL, ''); }
  static vehPlate(): string { return Prefs.get(KEYS.VEH_PLATE, ''); }
  static vehInfoOk(): boolean { return Prefs.getBool(KEYS.VEH_INFO_OK, false); }
  /** 落盘车型档案 + 缓存时间戳（1 小时 TTL 见 BydAccount.refreshVehicleInfo）。 */
  static setVehProfile(model: string, plate: string): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.VEH_MODEL, model),
      Prefs.put(KEYS.VEH_PLATE, plate),
      Prefs.put(KEYS.VEH_INFO_AT, Date.now()),
      Prefs.put(KEYS.VEH_INFO_OK, model.length > 0 || plate.length > 0),
    ]).then(() => {});
  }

  // —— 自定义车名（Web 顶栏/首页 hero 卡；空=不自定义，用云端车型名）——
  static carName(): string { return Prefs.get(KEYS.CAR_NAME, ''); }
  static setCarName(v: string): Promise<void> { return Prefs.put(KEYS.CAR_NAME, v); }

  // —— 外观主题 ——
  /** 'system' | 'dark' | 'light' */
  static themeMode(): string { return Prefs.get(KEYS.THEME_MODE, 'dark'); }
  static setThemeMode(m: string): Promise<void> { return Prefs.put(KEYS.THEME_MODE, m); }

  /** 上次停留的 Tab（0 车辆 / 1 蓝牙 / 2 行程 / 3 设置）—— 冷启动直接回到原处。 */
  static startTab(): number { return Prefs.getInt(KEYS.START_TAB, 0); }
  static setStartTab(t: number): Promise<void> { return Prefs.put(KEYS.START_TAB, t); }

  /** 受理成功后是否以车身反馈复核（见 cloud/CmdReceipt）。 */
  static receiptEnabled(): boolean { return Prefs.getBool(KEYS.RECEIPT_ON, true); }
  /** ★ v53：诊断日志开关（默认关 —— 测试时开，用完关）。 */
  static forensicsOn(): boolean { return Prefs.getBool(KEYS.FORENSICS_ON, false); }
  static setForensicsOn(on: boolean): Promise<void> { return Prefs.put(KEYS.FORENSICS_ON, on); }
  static setReceiptEnabled(on: boolean): Promise<void> { return Prefs.put(KEYS.RECEIPT_ON, on); }

  // —— 控车通道偏好 ——
  /** 读通道偏好；非合法值一律按 auto（容错，避免脏数据把控车堵死）。 */
  static channelPref(): string {
    /* ★ BYD/carkey-harmony：本工程**不保留**「手机直连车机」。
       这里不再读用户设置、也不看历史值（旧版可能已经把 CHANNEL_PREF 写成 auto，
       而 auto 是"蓝牙连着就优先蓝牙"）。直接恒返回 CLOUD：
       控车只走云端，近场解锁/锁车由 ESP32 负责。
       设置页里的"控车通道"选项因此不再生效 —— 这是有意的。 */
    const stored = Prefs.get(KEYS.CHANNEL_PREF, ChannelPref.CLOUD).trim();
    const v: string = ChannelPref.CLOUD;
    if (stored !== ChannelPref.CLOUD) {
      // 首次升级时把旧设置纠正过来，免得设置页还显示"蓝牙/自动"
      Prefs.put(KEYS.CHANNEL_PREF, ChannelPref.CLOUD);
    }
    if (v === ChannelPref.BLE || v === ChannelPref.CLOUD || v === ChannelPref.AUTO) return v;
    return ChannelPref.AUTO;
  }
  static setChannelPref(v: string): Promise<void> { return Prefs.put(KEYS.CHANNEL_PREF, v); }

  // —— 扫码授权（比亚迪官方云端钥匙材料 / 会话托管）——
  /** 读扫码授权的任意字段。 */
  // ══════════════════════════════════════════════════════════════════
  // 蓝牙钥匙协议族判定（DK 新钥匙 / LEGACY 老钥匙）
  //
  // 为什么需要：同一条蓝牙链路有两种认证协议 ——
  //   DK    ：手表钥匙密文（云端下发 dk，扫码/登录都能拿到）
  //   LEGACY：老钥匙 CRC 明文（云端只给 shared_bt_password + uid11 手机号）
  // 早期只按「有没有 dk」判族：老钥匙车上若云端顺手下发过 dk 字段，
  // 就会被判成 DK 车、认证永远不过，用户看到的是「连上了但解不开锁」。
  // 现在按 ①扫码结论 ②协议号 ③凭据形态 ④历史台账 依次判定。
  // ══════════════════════════════════════════════════════════════════

  static resolveKeyFamily(): KeyFamilyInfo {
    const fam: string = Prefs.get('scan_family', '').trim().toLowerCase();
    if (fam === 'dk') {
      return { family: 'dk', source: '扫码', why: '扫码授权时云端判定为 DK 新钥匙' };
    }
    if (fam === 'legacy') {
      return { family: 'legacy', source: '扫码', why: '扫码授权时云端判定为老钥匙（legacy）' };
    }
    const proto: string = Prefs.get('scan_proto', '').trim();
    if (proto === '1') {
      return { family: 'dk', source: '协议号', why: 'authBluetoothProtocol=1（DK 密文认证）' };
    }
    if (proto === '0') {
      return { family: 'legacy', source: '协议号', why: 'authBluetoothProtocol=0（老钥匙 CRC 明文）' };
    }
    const dk: string = Prefs.get('scan_dk', '').trim();
    const pwd: string = Prefs.get('scan_pwd', '').trim();
    const phone: string = Prefs.get('scan_phone', '').trim();
    if (dk.length > 0) {
      return { family: 'dk', source: '凭据', why: '本机持有 dk（手表钥匙密文）' };
    }
    if (pwd.length > 0) {
      return { family: 'legacy', source: '凭据', why: '无 dk、有蓝牙密码 → 老钥匙车（云端不下发 dk 属正常）' };
    }
    if (phone.length > 0) {
      return { family: 'legacy', source: '凭据', why: '无 dk、只填了老钥匙 uid11 手机号' };
    }
    const hist: KeyFamilyInfo | null = Preferences.familyFromHistory();
    if (hist !== null) {
      return hist;
    }
    return { family: '', source: '无', why: '本机还没有钥匙材料，也没有可参考的控车记录' };
  }

  static keyFamily(): string {
    return Preferences.resolveKeyFamily().family;
  }

  /** 从控车台账反推协议族（升级用户没落 scan_family 时的旁证）。 */
  private static familyFromHistory(): KeyFamilyInfo | null {
    try {
      const list = CmdLogStore.recent(40);
      let dkHit: number = 0;
      let legacyHit: number = 0;
      for (let i = 0; i < list.length; i++) {
        const blob: string = list[i].channel + ' ' + list[i].detail;
        // ⚠ 「0x24E5」不能当 DK 判据 —— 老钥匙执行成功同样回 0x24E5 code=1。
        if (blob.indexOf('老钥匙') >= 0 || blob.indexOf('Legacy') >= 0 || blob.indexOf('legacy') >= 0) {
          legacyHit++;
        } else if (blob.indexOf('DK') >= 0 || blob.indexOf('手表钥匙') >= 0) {
          dkHit++;
        }
      }
      if (legacyHit > 0 && legacyHit >= dkHit) {
        return { family: 'legacy', source: '历史台账',
          why: '历史控车记录里老钥匙 ' + legacyHit + ' 条 / DK ' + dkHit + ' 条' };
      }
      if (dkHit > 0) {
        return { family: 'dk', source: '历史台账',
          why: '历史控车记录里 DK ' + dkHit + ' 条 / 老钥匙 ' + legacyHit + ' 条' };
      }
    } catch (e) {
      Logger.add('[通道] 历史台账判族失败（忽略）：' + (e as Error).message);
    }
    return null;
  }

  /** 老钥匙是否具备发起认证的最小材料（uid11 手机号 + 蓝牙密码）。 */
  static legacyReady(): boolean {
    const pwd: string = Prefs.get('scan_pwd', '').trim();
    const phone: string = Prefs.get('scan_phone', '').trim();
    return pwd.length > 0 && phone.length > 0;
  }

  static scanGet(key: string): string { return Prefs.get('scan_' + key, ''); }
  /** 写扫码授权的任意字段。 */
  static scanPut(key: string, val: string): Promise<void> { return Prefs.put('scan_' + key, val); }
  /** 批量写扫码授权字段。 */
  static scanPutAll(pairs: Array<[string, string]>): Promise<void> {
    let jobs: Promise<void>[] = [];
    for (let i = 0; i < pairs.length; i++) {
      jobs.push(Prefs.put('scan_' + pairs[i][0], pairs[i][1]));
    }
    return Promise.all(jobs).then(() => {});
  }

  /**
   * ★ 2026-12-13（「清除扫码凭据」）：把扫码授权落盘的东西**整组**清掉。
   *
   * 为什么必须清干净而不是只清设备：凭据是两头一份（手机 scan_* / 设备 NVS）。
   * 只清设备的话，下次点「写入设备」又会把上次那辆车的材料推回去 ——
   * 用户看到的就是"清了又回来"。反过来只清手机也不行（设备里还留着旧钥匙）。
   *
   * 清哪些：钥匙材料（dk/pwd/phone/mac/vin/key_no/family/proto）+ 会话托管
   * （session/token/sign_token/app_channel）+ 授权角标（key_token/key_vin/auth_at）。
   * 不清：设备参数（leaveSec/lockActs/…）、车机绑定（ble_target_mac）、主题等。
   */
  static scanClearAll(): Promise<void> {
    const fields: string[] = [
      'dk', 'pwd', 'phone', 'cloud_phone', 'mac', 'vin', 'key_no', 'family', 'proto',
      'key_src', 'auth_at', 'session', 'token', 'sign_token', 'app_channel', 'veh_basic',
    ];
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < fields.length; i++) {
      pairs.push([fields[i], '']);
    }
    return Promise.all([
      Preferences.scanPutAll(pairs),
      Preferences.clearKeyAuth(),
    ]).then(() => {});
  }

  /**
   * ★ 2026-12-13：「设备日志 → 账户页台账」的同步游标（墙钟毫秒，0 = 还没同步过）。
   * 现在只剩**旧版本迁移**用，新逻辑见下面两个键。
   */
  static devLogLastTs(): number { return Prefs.getInt('devlog_last_ts', 0); }
  static setDevLogLastTs(ts: number): Promise<void> {
    return Prefs.put('devlog_last_ts', Math.floor(ts));
  }

  /**
   * ★ 2026-12-13（用户：「设备日志每 30 秒刷新一次，但会无限增加下去」）：
   * 根因是游标用**墙钟**、而墙钟是每次用 `now - up*1000` 现算的 ——
   * `up` 只精确到秒，两次同步的误差 ±1 秒，已经记过的行会被算出"比游标更晚"，
   * 于是每 30 秒把同一批事件重记一遍。
   *
   * 现在改成两个**设备侧**的量：
   *   devlog_last_up  —— 最后记过的设备开机毫秒（单调，与墙钟无关）
   *   devlog_boot_wall —— 本纪元的 "设备开机时刻" 墙钟估计（同一纪元里**不变**，
   *                       只在设备重启/换设备时重算，这样显示时间也不会跳）
   */
  static devLogLastUp(): number { return Prefs.getInt('devlog_last_up', 0); }
  static setDevLogLastUp(upMs: number): Promise<void> {
    return Prefs.put('devlog_last_up', Math.floor(upMs));
  }
  static devLogBootWall(): number { return Prefs.getInt('devlog_boot_wall', 0); }
  static setDevLogBootWall(ts: number): Promise<void> {
    return Prefs.put('devlog_boot_wall', Math.floor(ts));
  }

  // —— 行为开关 ——
  static autoStartEnabled(): boolean { return Prefs.getBool(KEYS.AUTO_START, true); }
  static setAutoStart(on: boolean): Promise<void> { return Prefs.put(KEYS.AUTO_START, on); }

  static soundEnabled(): boolean { return Prefs.getBool(KEYS.SOUND_ON, true); }
  /** ★ 1.78：🔊 开关持久化（1.75 起桥层漏写，重启即回默认开 —— 本次修复）。 */
  static setSoundEnabled(on: boolean): Promise<void> { return Prefs.put(KEYS.SOUND_ON, on); }

  /**
   * 车况轮询间隔（秒）。
   * ★ 2026-10-17：默认 300 → **120**（用户：「云端数据查询慢」）。
   *   300 秒意味着刚锁车/插枪后首页最长 5 分钟才变；比亚迪官方 App 是几十秒级。
   *   120 秒与云端节流窗口（CloudController.STATUS_THROTTLE_MS）对齐，
   *   用户在设置页仍可 0~900 秒自行调整（0=不轮询）。
   */
  static statusPollSec(): number { return Prefs.getInt(KEYS.STATUS_POLL_SEC, 120); }
  static setStatusPollSec(v: number): Promise<void> { return Prefs.put(KEYS.STATUS_POLL_SEC, v); }

  // —— 夜间省电（v53）——
  static nightModeEnabled(): boolean { return Prefs.getBool(KEYS.NIGHT_ON, true); }
  static setNightMode(on: boolean): Promise<void> { return Prefs.put(KEYS.NIGHT_ON, on); }
  static nightStart(): string { return Prefs.get(KEYS.NIGHT_START, '23:00'); }
  static nightEnd(): string { return Prefs.get(KEYS.NIGHT_END, '06:30'); }
  static setNightWindow(start: string, end: string): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.NIGHT_START, start.trim()),
      Prefs.put(KEYS.NIGHT_END, end.trim()),
    ]).then(() => {});
  }

  // —— 喂狗节拍（2.02）——
  /** 喂狗节拍开关（默认开）。关掉后回到 1.100 的纯退避行为。 */
  static dogModeEnabled(): boolean { return Prefs.getBool(KEYS.DOG_ON, true); }
  static setDogMode(on: boolean): Promise<void> { return Prefs.put(KEYS.DOG_ON, on); }

  /**
   * 喂狗节拍间隔（秒），默认 30。
   * 下限 15s：再密就接近 1.60 的硬重试，射频收益归零；
   * 上限 120s：再稀就跨过 60s 抽查窗，等于关掉喂狗。
   * 脏数据一律回落到默认值，绝不让错误配置把后台节拍搞乱。
   */
  static dogFeedSec(): number {
    const v: number = Prefs.getInt(KEYS.DOG_FEED_SEC, 30);
    if (!(v >= 15 && v <= 120)) return 30;
    return v;
  }
  static setDogFeedSec(v: number): Promise<void> {
    let n: number = Math.round(v);
    if (isNaN(n) || n < 15) n = 15;
    if (n > 120) n = 120;
    return Prefs.put(KEYS.DOG_FEED_SEC, n);
  }

  /**
   * 当前是否处于夜间窗。每次调用实时读配置（读 preferences 内存缓存，开销可忽略），
   * 这样设置页改完时段立刻生效，不需要重启守护。
   * 解析失败（脏数据/没填）一律按"不在夜间"处理，绝不因为设置错误影响白天功能。
   */
  static isNightNow(): boolean {
    if (!Prefs.getBool(KEYS.NIGHT_ON, true)) return false;
    const toMin = (t: string): number => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim());
      if (!m) return -1;
      const hh = parseInt(m[1], 10);
      const mm = parseInt(m[2], 10);
      if (isNaN(hh) || isNaN(mm) || hh > 23 || mm > 59) return -1;
      return hh * 60 + mm;
    };
    const sm = toMin(Prefs.get(KEYS.NIGHT_START, '23:00'));
    const em = toMin(Prefs.get(KEYS.NIGHT_END, '06:30'));
    if (sm < 0 || em < 0 || sm === em) return false;
    const d = new Date();
    const cur = d.getHours() * 60 + d.getMinutes();
    // 跨零点（如 23:00→06:30）：cur>=start 或 cur<end
    return sm < em ? (cur >= sm && cur < em) : (cur >= sm || cur < em);
  }

  static setThresholds(enter: number, exit: number, debounce: number): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.RSSI_ENTER, enter),
      Prefs.put(KEYS.RSSI_EXIT, exit),
      Prefs.put(KEYS.DEBOUNCE, debounce),
    ]).then(() => {});
  }

  /** 连同中间档一起保存（设置页 / 标定建议写回都走这个，保证三档自洽）。 */
  static setThresholdsAll(enter: number, mid: number, exit: number, debounce: number): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.RSSI_ENTER, enter),
      Prefs.put(KEYS.RSSI_MID, mid),
      Prefs.put(KEYS.RSSI_EXIT, exit),
      Prefs.put(KEYS.DEBOUNCE, debounce),
    ]).then(() => {});
  }

  // ── ★ v55 位置标定（锚点相对阈值）────────────────────────────────
  // 19:06 误锁实证：主驾倒车镜是信号最强锚点（EMA≈-58），固定阈值 enter -70
  // 在"贴锚点"与"坐进车内"之间无分辨空间。标定后 enter = 锚点 - 12dB、
  // exit = enter - 8dB（相对化），未标定（anchor=0）完全回退手调阈值。

  /** 标定锚点 EMA 值。0 = 未标定。 */
  static calAnchor(): number { return Prefs.getInt(KEYS.CAL_ANCHOR, 0); }

  static setCalAnchor(v: number): Promise<void> {
    return Prefs.put(KEYS.CAL_ANCHOR, Math.round(v));
  }

  /**
   * 解析当前生效阈值（每轮 tick 调用，无 IO）。
   * ★ v57k 用户裁决：手调优先开关（默认开）——手调值是最高优先级，标定降级为参考；
   *   开关关闭时才走 v55 标定相对阈值。未标定一律手调值。
   */
  static manualThresholdFirst(): boolean { return Prefs.getBool(KEYS.THRESH_MANUAL_FIRST, true); }

  static setManualThresholdFirst(on: boolean): Promise<void> { return Prefs.put(KEYS.THRESH_MANUAL_FIRST, on); }

  /**
   * 解析当前生效阈值（每轮 tick 调用，无 IO）。
   * 标定生效 → 锚点相对阈值（带安全夹取：enter ∈ [-85,-55]）；
   * 未标定 → 用户手调值原样返回。
   */
  static resolveThresholds(): ThresholdPair {
    const userEnter: number = Preferences.enterThreshold();
    const userExit: number = Preferences.exitThreshold();
    const anchor: number = Preferences.calAnchor();
    // ★ v57k：手调优先开关（默认开）——用户手调值最高优先级
    if (Preferences.manualThresholdFirst() || anchor === 0) {
      return { enter: userEnter, exit: userExit, calibrated: false, anchor: anchor };
    }
    let enter: number = anchor - 12;
    if (enter > -55) { enter = -55; }
    if (enter < -85) { enter = -85; }
    return { enter: enter, exit: enter - 8, calibrated: true, anchor: anchor };
  }

  // —— 比亚迪云会话令牌（对齐安卓 BydSessionStore）——
  // ⚠ 只存令牌，**不存密码的副本**；密码仍在 BYD_PASSWORD（沙箱内明文，
  //   正式版迁 HUKS，见 BydSessionStore 的同款说明）。
  static sessionUserId(): string { return Prefs.get(KEYS.SESSION_USER_ID, '').trim(); }
  static sessionSignToken(): string { return Prefs.get(KEYS.SESSION_SIGN_TOKEN, '').trim(); }
  static sessionEncryToken(): string { return Prefs.get(KEYS.SESSION_ENCRY_TOKEN, '').trim(); }
  static sessionSuperId(): string { return Prefs.get(KEYS.SESSION_SUPER_ID, '').trim(); }
  static sessionCreatedAt(): number { return Prefs.getInt(KEYS.SESSION_CREATED_AT, 0); }
  static sessionIdt2(): boolean { return Prefs.getBool(KEYS.SESSION_IDT2, false); }

  /** ★ v42 MQTT：contentKey = md5(encryToken)（与 BydSession.contentKey 同口径，缓存直取）。 */
  static sessionContentKey(): string {
    const et: string = this.sessionEncryToken();
    return et.length > 0 ? WatchCipher.md5Hex(et) : '';
  }

  /** ★ v42 MQTT：clientId 持久化（首次生成后固定，保证 EMQX 会话稳定）。 */
  static mqttClientId(): string { return Prefs.get('byd_mqtt_client_id', '').trim(); }
  static setMqttClientId(id: string): Promise<void> { return Prefs.put('byd_mqtt_client_id', id); }

  /** ★ v42 设备指纹 MD5（登录响应下发，存着备 MQTT/指纹场景用；v53 从 ASCII 副本补齐）。 */
  static imeiMd5(): string { return Prefs.get(KEYS.IMEI_MD5, '').trim(); }
  static setImeiMd5(v: string): Promise<void> { return Prefs.put(KEYS.IMEI_MD5, v.trim()); }

  /** 落盘会话。四个字段缺一即为无效 → 由调用方判null。 */
  static saveSession(userId: string, signToken: string, encryToken: string,
    superId: string, createdAtMs: number): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.SESSION_USER_ID, userId),
      Prefs.put(KEYS.SESSION_SIGN_TOKEN, signToken),
      Prefs.put(KEYS.SESSION_ENCRY_TOKEN, encryToken),
      Prefs.put(KEYS.SESSION_SUPER_ID, superId),
      Prefs.put(KEYS.SESSION_CREATED_AT, createdAtMs),
    ]).then(() => {});
  }

  static saveSessionIdt2(v: boolean): Promise<void> { return Prefs.put(KEYS.SESSION_IDT2, v); }

  /** 清会话（退出登录）。 */
  static clearSession(): Promise<void> {
    return Promise.all([
      Prefs.put(KEYS.SESSION_USER_ID, ''),
      Prefs.put(KEYS.SESSION_SIGN_TOKEN, ''),
      Prefs.put(KEYS.SESSION_ENCRY_TOKEN, ''),
      Prefs.put(KEYS.SESSION_SUPER_ID, ''),
      Prefs.put(KEYS.SESSION_CREATED_AT, 0),
      Prefs.put(KEYS.SESSION_IDT2, false),
    ]).then(() => {});
  }

  /** 有落盘会话？（不判过期，过期由业务侧处理） */
  static hasSession(): boolean {
    return Prefs.get(KEYS.SESSION_USER_ID, '').trim().length > 0 &&
      Prefs.get(KEYS.SESSION_SIGN_TOKEN, '').trim().length > 0 &&
      Prefs.get(KEYS.SESSION_ENCRY_TOKEN, '').trim().length > 0;
  }
}

/** 协议族判定结果（文案直接进日志/界面，不让人猜）。 */
export interface KeyFamilyInfo {
  family: string;
  source: string;
  why: string;
}

// 阈值默认值直接从原 App 搬运
/** ★ v55：解析后的生效阈值对（标定或手调）。 */
export interface ThresholdPair {
  enter: number;
  exit: number;
  /** true = 标定生效；false = 用户手调阈值。 */
  calibrated: boolean;
  /** 生效锚点值（未标定 0）。 */
  anchor: number;
}

export const ProximityDefaults = {
  ENTER: -70,
  MID: -75,
  EXIT: -80,
  DEBOUNCE: 5,
};
