import { abilityAccessCtrl, common, wantAgent, Permissions } from '@kit.AbilityKit';
import { access } from '@kit.ConnectivityKit';
import { backgroundTaskManager, workScheduler } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { BusinessError } from '@kit.BasicServicesKit';
// NotificationRequest.content.contentType / slotType 的声明类型来自 @ohos.notification
// （与 notificationManager.ContentType 是两个不同的枚举，混用会报 10505001 类型不兼容）。
import notification from '@ohos.notification';
import { AppState } from '../common/AppState';
import { Preferences, KEYS } from '../common/Preferences';
import { Logger } from '../common/Logger';
import { CmdLogStore, fmtTime, CmdLogEntry } from '../common/CmdLogStore';
import { initWidgetBridge, pushWidgetsOnLaunch } from '../widget/WidgetBridge';
import { SoundPlayer } from '../common/SoundPlayer';
import { CarStatus, statusBrief, statusValid, statusFresh, statusAgeSec, YES, NO, UNKNOWN } from '../model/CarStatus';
import { CarAction, findCommand, commandLabel } from '../controller/CarCommands';
import { BydBleConstants } from '../ble/BydBleConstants';
import { BleScanner } from '../ble/BleScanner';
import { GattProbe } from '../ble/GattProbe';
import { BleDownlink } from '../ble/BleDownlink';
import { ProximityEngine, ProxState } from '../proximity/ProximityEngine';
import { ProximityConfig } from '../proximity/ProximityConfig';
import { CarController } from '../controller/CarController';
import { DkCarController } from '../controller/DkCarController';
import { CloudController } from '../controller/CloudController';
import { ControlChannel } from '../controller/ControlChannel';
import { CloudCmdQueue } from '../controller/CloudCmdQueue';
import { CmdReceipt, Receipt, expectedFieldOf } from '../cloud/CmdReceipt';
import { RssiRecorder } from '../proximity/RssiRecorder';
import { ScopeRecorder } from '../proximity/ScopeRecorder';
import { Forensics, classifyCloudError } from '../common/Forensics';
// ★ 2026-10-25 WorkScheduler 周期自检（保活·死后复活层）：心跳存证 + 一键恢复通知
import { GuardStore, GUARD_BEAT_WRITE_MS } from './GuardStore';
// ★ 2.05：集中车况门控 + 报警中心（移植安卓 CarStateGate / AlarmCenter 的核心）
import { CarStateGate, GateDecision } from '../controller/CarStateGate';
import { AlarmCenter } from './AlarmCenter';

/**
 * 后台守护（等效安卓 BleScanService + ServiceWatchdog + CarCompanion）。
 *
 * 编排：扫描(发现/重连) → GATT 连接探针(RSSI 数据源) → ProximityEngine 判定 → 自动锁车/解锁。
 * 后台存活：长时任务 + 持久通知（鸿蒙无「前台服务」概念，用 continuousTask 等效）。
 * 扫描自愈：监控最后一次回调，超时即重建（对应安卓 ensureScanAlive）。
 *
 * ⚠ 鸿蒙后台扫描配额/管控以真机为准，阈值沿用安卓实测经验值（50s 自愈）。
 */
const NOTIFICATION_ID = 1;
const ALARM_NOTIFICATION_ID = 2;
// ★ 2026-10-25 长时任务暂停提醒通知（suspend 8 分钟未恢复时发，点击回 App 重新布防）
const SUSPEND_ALERT_ID = 3;
// ★ 2026-10-25 自愈周期 work 的固定 id（stopWork 旧任务 / 注销都要用它）
const GUARD_WORK_ID = 20001;
/**
 * ★ 2026-10-26（用户：「出现多次云端锁车指令」）：自动锁车成功后的**长静默期**。
 *
 * 背景：`LOCK_COOLDOWN_MS`（H5「两次锁车间隔」，默认 30s）太短，挡不住
 * 「闪连→断开→再锁」的循环（当时由「断连 30s 即锁」触发）。10-26 一天 34 次云端上锁，
 * 其中 32 次云端回执「下发前已是该状态，无需执行」——车一整天停着没动。
 * ★ 2026-10-27 断连锁车触发已删除；静默期继续保留，用来防 RSSI 判远在阈值边缘
 *   反复「走远 → 锁车」的抖动。
 *
 * 15 分钟内的重复锁车一律跳过，只有两种证据能放行：
 *   ① 期间有过成功解锁（lastUnlockOkAt 晚于上次锁车）—— 自己刚开的车必须能再锁；
 *   ② 车况明确显示未锁且数据新鲜 —— 防「别人用钥匙开门/车真的没锁」时被静默期漏掉。
 */
const AUTO_LOCK_QUIET_MS = 15 * 60 * 1000;

/**
 * ★ 2026-10-28：「刚开过车」的可信窗口 —— 这段时间内车况 locked=YES 不作数。
 *
 * 行驶中车门会自动落锁，云端回报的 locked 字段因此是 YES；人停车下车开门后，
 * 车况（每 15s 轮询、车端测量时刻也"新鲜"）仍然是那帧 locked=YES。旧实现据此
 * 判定「已锁」跳过上锁 → **每次开完车离开都不锁车**，台账还显示成功
 * （真机实证 2026-10-28 18:10:30：车况 72s 前更新、车端测量 74s 前、locked=YES，
 *  而那 74s 前车辆还在以 16km/h 行驶）。
 *
 * 20 分钟：覆盖「到家/到目的地 → 下车 → 后备箱取物 → 走开」的常见拖尾，
 * 又不会让长期停放的车（movingAt 早已过期）失去「已锁跳过」的省电效果。
 */
const DRIVE_TRUST_MS = 20 * 60 * 1000;

/** 锁车动作结束到「车身复核」的等待：给车机/云端留出上报新状态的窗口（轮询 15s 一帧）。 */
const LOCK_VERIFY_DELAY_MS = 12 * 1000;

/* ★ 1.88（移植群友稳定版 2026-10-27 解冻自愈层）：
 *   THAW_GAP_MS —— 主循环静默超过该值判定「刚从进程冻结中醒来」。冻结期间
 *   Date.now() 照走但定时器不触发、解冻后同一拍集中补跑，「两次主循环的间隔」
 *   是比任何系统事件都可靠的冻结信号；
 *   HEAL_MIN_GAP_MS —— 长时任务自愈尝试最小间隔（防解冻后集中补跑反复申请）。 */
const THAW_GAP_MS: number = 12 * 1000;
const HEAL_MIN_GAP_MS: number = 120 * 1000;

/**
 * ★ 2026-10-28（用户：「日志中的锁车动作改为自动锁车，解锁改为自动解锁，手动点击改为上锁/解锁」）：
 * 台账展示名按**触发来源**区分，不再一律用命令名：
 *   · 自动触发（走近/离开）→「自动解锁」「自动锁车」—— 一眼看出这是 App 自己干的；
 *   · 手动点按 → 沿用命令名「上锁」「解锁」—— 与按钮文案一致；
 *   · 其它动作（熄火/关车窗/闪灯…）保持 commandLabel。
 */
function logLabelFor(action: CarAction, trigger: string): string {
  if (trigger.indexOf('自动') === 0) {
    if (action === 'lock') { return '自动锁车'; }
    if (action === 'unlock') { return '自动解锁'; }
  }
  return commandLabel(action);
}

/**
 * ★ 2026-10-28（用户：「执行成功后括号里边的字不再显示」）：
 * 台账文案去协议噪音 —— 去掉「（0x24E5 code=1）」「（0x24E5 code=1，counter=2）」
 * 这类回执细节。运行日志（Logger）仍保留原文，诊断不受影响。
 */
function tidyLogText(s: string): string {
  if (!s) { return s; }
  return s
    .replace(/（0x24E5[^）]*）?/g, '')
    .replace(/\(0x24E5[^)]*\)?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 一次控车指令的执行结局（回传给 Web 桥 → H5 onCmd）。
 *
 * ★ 三态与 H5 onCmd 的判据严格对应（app.js:2794）：
 *   confirmed=false → 黄色「已下发，未确认」；uncertain=true → 黄色「指令已发出，未收到回执」；
 *   其余 ok=true → 绿色成功；ok=false → 红色失败（detail 里含"重新扫码"还会自动唤起扫码窗）。
 */
export interface ControlOutcome {
  ok: boolean;
  detail: string;
  via: string;
  confirmed?: boolean;
  uncertain?: boolean;
}
// ★ v52 控车结果通知：单调 id（不再取模循环）
// ★ v53 修复：旧实现 `BASE + (seq++ % 5)` 会让第 6 条覆盖第 1 条，
//   而回执是**异步完成**的（可能几秒后才发）—— 5s 内有多次回执完成时，
//   下拉栏里的结论顺序会与实际操作顺序不一致。现在改成单调递增 id（上限封顶 400），
//   保证每条通知都独立可见、顺序可追。
const RESULT_NOTIFICATION_ID_BASE = 100;
const RESULT_NOTIFICATION_ID_MAX = 400;
let resultNotifySeq = 0;
const CHANNEL_ID = 'qinl_ble_service';
const ALARM_CHANNEL_ID = 'qinl_lock_alarm';
const HEARTBEAT_MS = 30 * 1000;
/**
 * ★ 2026-10-17 定版：前台快档轮询上限（秒）。
 *   App 在前台时车况最多 15s 一帧，车辆卡四胶囊（云在线/已锁车/已启动/空调）
 *   跟着云端真值走；退后台再回落到用户设置间隔 + 夜间窗，省电不受影响。
 */
const FG_POLL_SEC: number = 15;
/** 广播样本新鲜期（对齐安卓 45s：车机约 30s 一帧广播，窗太短会让波形断流、判定冻结）。 */
// ★ 2026-10-17：广播帧新鲜期改为「波形采样调整」的 scan.advFallbackMs（默认 45s），
//   不再写死常量 —— 卡片上调多少，这里的口径就是多少。
// ★ 锁后复核改成**分段探测**（对应安卓 3.14.130 的演进版）：
//   原来只有一个 60 秒定时器 —— 用户点了锁车后要整整一分钟才知道成没成，
//   体验上等同于"没反应"。现在 1.5s / 4s / 12s / 30s 逐级加码：
//   真秒回的车机 1.5 秒就有结论；确实需要时间执行的（关窗联动）还有后面几档兜底，
//   一旦某档确认锁上立即收口，不再空等；全部档位走完仍未确认才告警。
const LOCK_VERIFY_STEPS_MS: number[] = [1500, 4000, 12000, 30000];
// 未认车时主循环是 0.5s 一轮，窗口扫自身要跑 2s。若不节流就变成「扫 2s 停 0.5s」的准连续扫描，
// 完全失去"低功耗"意义。设为 8s：扫 2s + 歇 6s。
const WINDOW_SCAN_GAP_MS = 8 * 1000;
// 锁车失败告警：每 10s 响两声，直到确认锁上或用户停掉
const ALARM_RING_GAP_MS = 10 * 1000;
/** ★ v56：告警自熄上限——云端滞后时无限循环蜂鸣太扰人（19:28 实测连响不止）。 */
const ALARM_MAX_MS = 2 * 60 * 1000;
/** ★ 2.05：本进程启动时刻（保活体检显示"连续存活"）。 */
const PROC_START_MS: number = Date.now();

// ★ 2026-10-25（保活加固）：长时任务 suspend/cancel 监听「模块级」注册标志。
//   实例级标志挡不住模块被多个 Ability 加载域各持一份单例 → 监听重复注册
//   （2026-10-25 实测同一秒 suspend 回调 3 次）。模块级只此一份，跨域生效。
let taskListenersRegistered = false;

// HarmonyOS NEXT(API 12+) 用 ACCESS_BLUETOOTH 取代了 BLUETOOTH_SCAN / BLUETOOTH_CONNECT / BLUETOOTH_ADVERTISE，
// 后三者在 SDK 预定义权限清单中不存在，写了会直接构建失败（00303221 Configuration Error）。
// 必须显式标注为 Permissions[]：requestPermissionsFromUser 收的是 Array<Permissions>
// （字符串字面量联合类型），写成 string[] 会类型不匹配。
const PERMS: Permissions[] = [
  'ohos.permission.ACCESS_BLUETOOTH',
  'ohos.permission.LOCATION',
  'ohos.permission.APPROXIMATELY_LOCATION',
];

class BleDaemonImpl {
  private ctx: common.UIAbilityContext | null = null;
  private engine = new ProximityEngine();
  private scanner = new BleScanner();
  // ★ 2026-10-09 v10：必须用 GattProbe.getInstance()（真单例）。
  //   此前 new GattProbe() 造出第二个实例：连接/认证跑在它身上，
  //   而 static getDevice()/getSendChar() 读的是类内私有 instance（僵尸）
  //   → 车控按钮永远拿不到 dev/send，解锁/锁车必然失败。
  private gatt = GattProbe.getInstance();
  // ★ v11（2026-10-09）：蓝牙控车通道从 BydBleKey（.so 占位，恒未就绪）
  //   换成 DkCarController —— DK 协议真机通关路径（布防认证 + sendCtrl）。
  private bleKey = new DkCarController();
  // ★ 2026-10-17 定版：改用全局单例 —— 守护线程的状态轮询、H5 手动控车
  //   （ControlChannel）、调试页三者共享同一份 lastStatus 缓存与限流冷却，
  //   避免「锁车已执行但卡片胶囊被另一实例的旧车况打回已启动」。
  private cloud = CloudController.shared();

  private userStopped = false;
  private isRunning = false;
  /** ★ 2.05：保活可观测（对齐安卓 KeepAliveHelper 的 launch/kill 计数）。 */
  private kaCancelN: number = 0;
  private kaSuspendN: number = 0;
  private actionBusy = false;
  /** ★ 2026-10-17：息屏取样本（H5 采样调整卡 swDiagKeep）。开 = 息屏/后台也持续记波形。 */
  private diagMode: boolean = Preferences.diagMode();
  /** 后台稀释采样时上一次落点时刻。 */
  private lastScopeBgAt: number = 0;
  /** ★ 2026-10-17：最近一次目标车机**广播帧** RSSI / 时刻（波形与判定的第二数据源）。 */
  private advRssi: number = -100;
  private advAt: number = 0;

  /** 目标车机的"当前信号"：连接 RSSI 优先，其次新鲜广播帧，都没有 → -100（无效）。 */
  advRssiNow(): number {
    if (this.gatt.isConnected()) {
      const r: number = this.gatt.getLastConnRssi();
      if (r >= -127 && r <= -1) {
        return r;
      }
    }
    if (Date.now() - this.advAt < ProximityConfig.ADV_FALLBACK_MS) {
      return this.advRssi;
    }
    return -100;
  }
  /** ★ v15 防重：上一次 runAction 的动作与时刻。 */
  private lastRunAction: string = '';
  private lastRunAt: number = 0;
  /** ★ v21 修复 3：最近一次解锁成功时刻（0=本次运行未解锁过）。
   *  护栏 2 的"解锁冷却"依据——自己刚开的车，车况缓存必然过时。 */
  private lastUnlockOkAt: number = 0;
  /** ★ 2026-10-17（H5 采样调整 scan.autoActionCooldownMs）：最近一次**发起**自动动作的时刻。 */
  private lastAutoAt: number = 0;
  /** ★ 2026-10-27：最近一次发起的自动动作方向（unlock / lock）——「两次动作间隔」只约束同方向。 */
  private lastAutoDir: string = '';
  /** ★ 2026-10-17（H5 采样调整 scan.lockCooldownMs）：最近一次**成功**自动锁车的时刻。 */
  private lastAutoLockOkAt: number = 0;
  /** ★ 2026-10-17：本轮回执核对是否已撞到 224（撞了就停止绕过节流，避免放大风控）。 */
  private receiptThrottled: boolean = false;
  private lastTickAt = 0;
  /** ★ 1.90：最近一次「刚从冻结中解冻」的时刻（扫描判死冷却用）。 */
  private lastThawAt = 0;
  /** ★ v55：标定生效日志只打一次的标记。 */
  private calLogDone = false;
  private lastWindowScanAt = 0;
  /**
   * ★ v53：最近一次收到车机下行帧的时刻（epoch ms，0=从未）。
   * BOOTSTRAP 判远的三条件之一 ——「车机在线且链路真实」的客观证据。
   * 不能用"连接状态"代替：连接活着但车机休眠时同样不会有帧。
   */
  private lastFrameAt = 0;
  /** ★ v53：暂停态主动扫描的防抖时刻（避免反复拉起扫描）。 */
  private lastSuspendScanAt = 0;
  private mainTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private lockVerifyTimer: number | null = null;
  private statusTimer: number | null = null;
  /** 前后台切换的「延迟重建」句柄（1.5s 内多次切换合并为一次重建，避免丢拍）。 */
  private pollRestartTimer: number | null = null;

  /** 当前车况轮询定时器实际生效的间隔（秒，0=未开启）；间隔未变时**不重建**定时器。 */
  private statusSec: number = -1;
  private alarmTimer: number | null = null;
  private alarmStopTimer: number | null = null;
  private alarming = false;

  // 动作链互斥 / 最新意向覆盖
  private activeDir = '';
  private activeJob: Promise<void> | null = null;
  /** 用户是否正打开「附近设备」列表——开着时主循环让位给持续扫，避免两个扫描器互相覆盖回调。 */
  private pickerOpen = false;
  /** ★ 1.74：扫描命中日志降噪（同一台设备 30s 内只记一行）。 */
  private lastHitDev: string = '';
  private lastHitLogAt: number = 0;

  init(ctx: common.UIAbilityContext): void {
    this.ctx = ctx;
    Preferences.init(ctx);
    // ★ 2026-10-27：锁车动作三件套的一次性播种（1.62 删过该功能，设备上可能残留空值）
    Preferences.seedLockStepsOnce().catch((e: Error) => {
      Logger.add('[设置] 锁车动作播种失败：' + e.message);
    });
    Logger.setFilePath(ctx.filesDir + '/app.log');
    // ★ 2.05：保活计数从盘上恢复（进程被杀后仍能累计）。
    this.kaCancelN = Preferences.getInt('keepalive_cancel_n', 0);
    this.kaSuspendN = Preferences.getInt('keepalive_suspend_n', 0);
    // ★ 1.75：提示音通道注入（解锁/锁车播 rawfile 官方 mp3 要用 resourceManager）
    SoundPlayer.init(ctx);
    // ★ v53：结构化诊断日志。★ v56d 起改为**常开**（用户决定）——不再读开关，
    //   守护每次启动都自动记录，随时可 hdc 拉取离线复盘；UI 开关已删。
    //   取证纪律不变：只打键名与数值枚举（见 Forensics.ts 头注释），无敏感值。
    // ★ 1.74 降噪（仍常开，只是不再写爆）：TICK 由 4 行/秒降为 1 行/秒（状态切换必记），
    //   TICK 不再双写进 app.log，CSV 超 8MB 滚动成 forensics.1.csv。
    Forensics.setup(ctx.filesDir, true);
    CmdLogStore.init(ctx);
    RssiRecorder.init();
    BleDownlink.init(ctx);
    initWidgetBridge(ctx);
    // ★ 2026-10-23：autoAction 改为 async（临时下车豁免需要现拉一次真实车况，见下），
    //   回调里 fire-and-forget + 兜异常，避免未处理 rejection。
    this.engine.onNear = () => { this.autoAction('unlock').catch((e: Error) => { Logger.add('[自动动作] 异常：' + e.message); }); };
    this.engine.onFar = () => { this.autoAction('lock').catch((e: Error) => { Logger.add('[自动动作] 异常：' + e.message); }); };
    // ★ v50：启动兜底推送 —— 系统定时刷新是 30 分钟档，冷启动先把缓存里的
    //   最近车况推给已添加的卡片（无卡片/无缓存时静默跳过）。
    pushWidgetsOnLaunch(ctx);
    Logger.add('后台守护初始化完成');
  }

  /** 按设置决定是否自动起守护（MainAbility.onForeground 调用）。 */
  autoStartIfEnabled(): void {
    if (!Preferences.autoStartEnabled()) {
      Logger.add('已关闭自动启动，等待手动开启守护');
      return;
    }
    this.ensureStarted();
  }

  /** ★ 1.87：守护是否已在本进程初始化（扩展复活通道判断要不要最小引导）。 */
  isInited(): boolean {
    return this.ctx !== null;
  }

  /**
   * ★ 1.87（用户：「修改为自动恢复守护」）WorkScheduler 扩展复活通道。
   *
   * 背景（2026-10-30 真机取证）：BLE 断连 → CAR_KEY 长时任务 suspend → 宽限窗
   * 耗尽任务被取消 → 系统终止 Ability → 进程被杀，通知授权未开时整夜躺尸；
   * 即便授权已开，「一键恢复」也要用户手点。扩展与 UIAbility 同模块默认同进程，
   * work 到期拉起进程执行 onWorkStart 时**直接把守护拉起来**（无需用户操作）：
   *   - 主进程被杀 → 全新单例（isInited=false）：调用方先做最小引导，这里
   *     ensureStarted = 完整复活；
   *   - 进程活着但守护僵死（isRunning=true 而心跳陈旧，冻结后扫描器被系统掐死）
   *     → 软重启定时器与扫描。⚠ 不走 teardown：不注销自愈 work、不取消云端队列，
   *     只重建循环；
   *   - 复活动作任何一步失败都不抛（扩展进程内崩了会连累 work 回调）。
   * 调用方（GuardWorkScheduler）已做过 GuardStore/Preferences 初始化与心跳判死。
   */
  reviveNow(): void {
    this.userStopped = false;
    if (this.isRunning) {
      Logger.add('[自愈] 心跳陈旧但守护仍在跑 → 软重启（疑似冻结后扫描器被掐）');
      if (this.mainTimer !== null) { clearInterval(this.mainTimer); this.mainTimer = null; }
      if (this.watchdogTimer !== null) { clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
      if (this.lockVerifyTimer !== null) { clearInterval(this.lockVerifyTimer); this.lockVerifyTimer = null; }
      if (this.statusTimer !== null) { clearInterval(this.statusTimer); this.statusTimer = null; }
      this.statusSec = -1;
      if (this.pollRestartTimer !== null) { clearTimeout(this.pollRestartTimer); this.pollRestartTimer = null; }
      try { this.stopLockAlarm(); } catch (e) { /* ignore */ }
      try { this.gatt.stop(); } catch (e) { /* ignore */ }
      try { this.scanner.stopContinuous(); } catch (e) { /* ignore */ }
      this.isRunning = false;
      AppState.daemonRunning = false;
    }
    Logger.add('[自愈] 自动恢复守护…（WorkScheduler 复活通道，无需用户操作）');
    Forensics.task('revive', true);
    this.ensureStarted().catch((e: Error) => {
      Logger.add('[自愈] 复活失败：' + e.message);
    });
    // 立即续心跳（beat 会把 running=true 一并写入），防下一个 work 周期误判
    GuardStore.beat();
  }

  /**
   * ★ 1.74：回前台时的"重新武装"（MainAbility.onForeground 调用）。
   *
   * 为什么需要：切前后台是系统掐扫描的高发点 —— 旧实现只有 50s 一级看门狗，
   * 掐掉后要 50s 才发现，体感是「回到 App 走到车边没反应」。
   * 这里起一个 6s 预热窗（扫描无回调即判卡住并重建），同时把建链退避清零
   * （人刚打开 App，多半正准备用车，不该让省电退避挡着）。
   */
  onAppForeground(): void {
    this.scanner.armWarmup();
    this.gatt.noteCarNearby();
  }

  /** 当前控车通道说明（UI 展示）。★ 显示仲裁结果与原因，不再笼统报"蓝牙直控"。 */
  channelHint(): string {
    const d = ControlChannel.decide();
    if (d.id === 'none') return '无通道';
    // 有备用通道时明确提示"蓝牙不通会自动落云"，让用户知道容错存在
    return d.fallbackId !== null ? d.label + '（不通则落云）' : d.label;
  }

  /** 仲裁详情（通道 + 原因 + 是否可回落），供设置页/蓝牙页解释。 */
  channelDetail(): string {
    const d = ControlChannel.decide();
    return d.label + '：' + d.why;
  }

  /**
   * 登录比亚迪官方云并刷新车况（设置页调用）。
   * 返回提示文案（成功/失败原因）。
   */
  async loginAccount(): Promise<string> {
    const msg: string = await this.cloud.loginAndRefresh();
    if (msg.startsWith('登录成功')) {
      // 车况已由loginAndRefresh 推给 AppState，这里补推一次确保 UI 刷新
      this.pushState();
      this.refreshNotification();
    }
    return msg;
  }

  /** 退出登录。 */
  logoutAccount(): void {
    this.cloud.logoutAccount();
  }

  /**
   * ★ BYD/carkey-harmony：手机直连车机**已停用**。
   *   留这个常量是为了能一键回退做对照（改 true 即恢复旧行为）。
   */
  static readonly DIRECT_BLE: boolean = false;

  async ensureStarted(): Promise<void> {
    if (this.userStopped) return;
    if (this.isRunning) return;
    if (BleDaemonImpl.DIRECT_BLE) {
      await this.ensureBleDaemon();
      return;
    }
    /* ── 纯云端模式 ────────────────────────────────────────────────
       不申请长时任务、不监听蓝牙开关、不扫描、不连车机、不挂 GATT 钩子、
       不注册自愈 work、不推持久通知 —— 只保留两件事：
         ① 云端车况轮询（applyStatusPolling）
         ② 控车队列（CloudCmdQueue，经由 ControlChannel=云端）
       近场解锁/锁车由 ESP32 负责；手机侧不再有任何通往车机的蓝牙链路。 */
    /* 蓝牙权限仍要申请：钥匙页要自己挂 GATT 去写配置（只连 ESP32，不连车机）。 */
    await this.requestPerms();
    this.isRunning = true;
    AppState.daemonRunning = true;
    this.statusSec = this.desiredPollSec();
    this.applyStatusPolling(true);
    this.refreshStatusQuiet();
    Logger.add('[守护] 纯云端模式：不扫描/不连车机，仅轮询云端车况');
  }

  /** 旧版完整守护（手机直连车机）。仅在 DIRECT_BLE=true 时启用。 */
  async ensureBleDaemon(): Promise<void> {
    if (this.userStopped) return;
    if (this.isRunning) return;
    // 申请权限（缺权限扫描/连接会失败，但流程不阻塞）
    await this.requestPerms();
    await this.startContinuousTask();
    // ★ 1.88（移植）：蓝牙适配器开关监听——关/开蓝牙的冻结-解冻循环辅助自愈路径
    this.watchBtState();
    this.isRunning = true;
    AppState.daemonRunning = true;
    // ★ 1.74：起守护即武装 6s 预热窗（扫描刚注册，若系统没真启动要在 6s 内发现）
    this.scanner.armWarmup();
    // ★ 2026-10-27（用户：「删除断连 30s 自动锁车设置项」）：
    //   断连锁车触发（30s 计时 + 闩锁 + 驻留复位）已整体移除。断连回调现在只做两件事：
    //   常连模式下立即恢复扫描；回连时撤掉长时任务暂停提醒。离开自动锁车只走
    //   RSSI 判远一条路径（ProximityEngine，概率窗口 + 连续 N 轮）。
    if (!this.connHookInstalled) {
      this.connHookInstalled = true;
      this.gatt.onDisconnected = (): void => {
        this.onDisconnectFastRecover();
        // ★ 1.90 功能②：断连 → 若在后台则停轮询（按此刻应有效隔重建，后台+未连接=0）
        this.applyStatusPolling(true);
      };
      this.gatt.onConnected = (): void => {
        // ★ 2026-10-25：回连 = 长时任务从暂停态自动恢复 → 撤掉暂停提醒通知
        this.clearSuspendAlert('蓝牙已回连，长时任务恢复');
        // ★ 1.90 功能②：回连 → 恢复后台轮询（按此刻应有效隔重建）
        this.applyStatusPolling(true);
      };
      Logger.add('[守护] 蓝牙钩子已挂：断连 → 常连模式立即恢复扫描；回连 → 撤暂停提醒' +
        '（断连不再触发自动锁车）');
    }
    // ★ v15 A1：启动即自动布防——布防的真实语义是"每个连接窗口自动跑 DK
    //   认证"（只建会话，不主动控车，零副作用），本就该常开。
    //   12:25-14:50 实测账本：v11 重启后布防标志归零无人再开 → 蓝牙通道
    //   全程"无会话"，8 次控车 0 次 BLE 直发。
    if (!GattProbe.isAutoProbeArmed()) {
      GattProbe.armAutoProbe(true);
      Logger.add('[守护] 已自动布防（连接窗口自动跑 DK 认证，随控随用）');
    }
    this.publishPersistentNotification(false);
    // 主循环：每 0.5s 一轮
    this.mainTimer = setInterval(this.mainLoop, ProximityConfig.SCAN_ROUND_MS) as unknown as number;
    this.watchdogTimer = setInterval(this.watchdog, HEARTBEAT_MS) as unknown as number;
    // ★ 2026-10-18：走统一的 applyStatusPolling（带防抖），不再直接 startStatusTimer。
    //   原因：onForeground → autoStartIfEnabled → ensureStarted 这条同步路径会**立刻**
    //   建定时器，绕过 1.5s 合并；紧接着 MainAbility 里 scheduleStatusPollingRestart
    //   又来一次 → 真机日志出现「前台快档 15s」紧跟一句「夜间省电 900s」。
    this.statusSec = this.desiredPollSec();
    this.applyStatusPolling(true);
    Logger.add('后台守护已启动（长时任务 + 持久通知）');
    // 起守护即拉一次车况，首页不用等下一轮轮询
    this.refreshStatusQuiet();
    // ★ 3.16.29 对齐安卓 LoginService：本地存有账号密码但尚未登录（重装 /
    //   清数据 / 会话被清）时，**冷启动自动静默重登** —— 不再要求用户每次
    //   手动到设置页点「保存账户并测试」。失败不阻塞守护，只记日志。
    const acc0: string = Preferences.get(KEYS.BYD_ACCOUNT, '');
    const pwd0: string = Preferences.get(KEYS.BYD_PASSWORD, '');
    if (acc0.length > 0 && pwd0.length > 0 && !this.cloud.accountReady()) {
      Logger.add('[云] 本地存有账号凭据但未登录 → 冷启动自动重登（对齐安卓）');
      this.loginAccount().then((msg: string): void => {
        Logger.add('[云] 冷启动自动登录：' + msg);
      }).catch((e: Error): void => {
        Logger.add('[云] 冷启动自动登录失败：' + e.message);
      });
    }
  }

  /**
   * 前台/后台切换后重建车况轮询定时器。
   * ★ 2026-10-18：保留兼容，内部改走**防抖**路径（见 applyStatusPolling 注释）。
   */
  restartStatusPolling(): void {
    this.scheduleStatusPollingRestart();
  }

  /**
   * ★ 1.90 功能②：回前台立即拉一次车况。
   *   后台且蓝牙未连接时轮询已停（见 desiredPollSec），「打开 App 才刷新」
   *   的即时体感就靠这一拍；15s 快档定时器由 scheduleStatusPollingRestart 重建。
   *   守护未运行时静默跳过（autoStartIfEnabled 若拉起守护，启动流程自带首拉）。
   */
  refreshStatusOnForeground(): void {
    if (!this.isRunning) { return; }
    Logger.add('[车况] 回前台 → 立即拉一次车况');
    this.refreshStatusQuiet();
  }

  /**
   * 前后台切换后「延迟重建」定时器。
   *
   * ★ 2026-10-18：真机日志出现 `前台快档 15s` 与 `夜间省电 900s` 在同一分钟内多次交替
   *   ——系统在切后台/回前台时会连续抛 onBackground → onForeground（卡片、通知、
   *   权限弹窗都会触发），每次都重建定时器就白白丢掉一拍。
   *   这里把重建推迟 1.5 秒并合并：1.5 秒内若又切回来，最后一次状态说了算，
   *   只重建一次。App 真正在后台时 1.5 秒延迟对 120s/900s 的间隔毫无影响。
   */
  scheduleStatusPollingRestart(): void {
    if (!this.isRunning) { return; }
    this.armPollRestart();
  }

  /** 1.5s 合并窗口：多次调用只保留最后一次。 */
  private armPollRestart(): void {
    if (this.pollRestartTimer !== null) {
      clearTimeout(this.pollRestartTimer);
      this.pollRestartTimer = null;
    }
    this.pollRestartTimer = setTimeout(() => {
      this.pollRestartTimer = null;
      // ★★ 1.97 真 bug 修复：这里必须是 immediate=true —— 传 false 会在
      //   applyStatusPolling 里发现「间隔不同 → armPollRestart()」→ 又一次 1.5s 后
      //   回到这里 → **每 1.5 秒自我重排，永远不落地**。
      //   实证（2026-10-30 app-196.log）：全日志「夜间省电：车况轮询」0 次 ——
      //   退后台从未真的降到 120s/夜间 900s、1.90 的「后台+蓝牙未连接停轮询」
      //   也只在那次断连钩子（立即重建路径）生效过一次，后台一直在 15s 拉云端。
      this.applyStatusPolling(true);
    }, 1500) as unknown as number;
  }

  /**
   * 按「此刻应有的间隔」调整车况轮询定时器 —— **所有**重建入口都走这里。
   *
   * ★ 2026-10-18 防抖改写（用户：「夜间窗内只要在前台就保持 15 秒」）：
   *   旧实现每次前后台回调都 clearInterval + setInterval，虽然间隔算对了，但
   *   ① 一 clean 就丢半拍（15s 定时器被打断 → 实际 20~30s 才刷）；
   *   ② 系统切前后台会连抛回调，日志里 15s/900s 反复交替，看着像"没生效"。
   *   现在 **只有间隔真的变了才重建**；并且如果前后台在 1.5s 内抖动回原态，
   *   则一次都不重建。切后台时保留在途的一拍也无害（最多多打一次云端）。
   */
  private applyStatusPolling(immediate: boolean): void {
    if (!this.isRunning) { return; }
    const want: number = this.desiredPollSec();
    if (want === this.statusSec && this.statusTimer !== null) {
      // 间隔没变：什么都不做（抖回来就完全无感）
      if (this.pollRestartTimer !== null) { clearTimeout(this.pollRestartTimer); this.pollRestartTimer = null; }
      return;
    }
    if (!immediate) {
      // 状态确实变了，但仍先等抖动窗口结束再落地
      this.armPollRestart();
      return;
    }
    this.startStatusTimer(want);
  }

  /**
   * 算出「此刻应有的车况轮询间隔（秒）」。定时器建立与每拍复核**必须**共用这一个函数，
   * 否则两处判定不一致就会反复重建定时器（每次 clearInterval 都会漏掉一拍）。
   *
   * 优先级（★ 2026-10-18 用户：「加一条夜间窗内只要在前台就保持 15 秒的优先判定」）：
   *   ① 用户设为 0            → 0（关闭，不轮询）
   *   ② **在前台**            → min(用户设置, 15s) —— 前台永远走快档，
   *                             夜间窗**不再**把它放宽到 900s（人正看着界面就该实时）
   *   ③ 后台 + 夜间窗         → max(用户设置, 900s)（省电）
   *   ④ 后台 + 非夜间         → 用户设置
   * 真机病灶：旧实现两处都先判 `appForeground` 再判夜间，`appForeground` 在前后台切换
   *   瞬间抖动时会在 15s ↔ 900s 之间来回跳，日志出现连续多次「前台快档…」「夜间省电…」
   *   交替重建。现在判定收敛到一处且前台优先，跨夜间窗时前台设备不会被打断。
   */
  private desiredPollSec(): number {
    const userSec = Preferences.statusPollSec();
    if (userSec <= 0) { return 0; }
    // ★ 1.90 功能②（用户：「无蓝牙连接时仅在打开 APP 时才刷新」）：
    //   后台 + 蓝牙未连接 → 停轮询。人不在车边时云端数据没有消费者：
    //     · 失联锁车不依赖车况；已锁跳过本来就要求蓝牙连接才生效；
    //     · 行驶拦截/静默期例外在车况陈旧时全走「放行照锁」保守分支（安全方向）；
    //     · 锁车复核/兜底熄火/锁后校验都是事件驱动独立拉取，不受轮询停止影响。
    //   恢复入口：蓝牙回连钩子 / 回前台（立即拉一次 + 快档重建），见 gatt.onConnected。
    //   残余风险（已评估可接受）：走远后观测不到后备箱被打开，15 分钟防夹长记忆失效
    //   —— 但离开锁车在断连 30s 内已执行完，防夹主要覆盖蓝牙还连着的阶段。
    if (!AppState.appForeground && !this.gatt.isConnected()) {
      return 0;
    }
    // ② 前台优先：夜间窗内也保持快档
    if (AppState.appForeground) { return Math.min(userSec, FG_POLL_SEC); }
    // ③ 后台 + 夜间窗：放宽到至少 15 分钟
    if (Preferences.isNightNow()) { return Math.max(userSec, 900); }
    return userSec;
  }

  /** 车况轮询（设置里可改间隔，0 = 不轮询）。★ v53 夜间窗内自动放宽到 ≥15min（前台除外）。 */
  private startStatusTimer(sec: number): void {
    if (this.statusTimer !== null) { clearInterval(this.statusTimer); this.statusTimer = null; }
    const userSec = Preferences.statusPollSec();
    if (sec !== userSec) {
      if (sec === 0) {
        // 落到下面统一打印「已关闭」
      } else if (AppState.appForeground) {
        Logger.add('前台快档：车况轮询 ' + userSec + 's → ' + sec + 's（前台优先，夜间窗内同样保持）');
      } else {
        Logger.add('夜间省电：车况轮询 ' + userSec + 's → ' + sec + 's');
      }
    }
    if (sec <= 0) {
      this.statusSec = 0;
      // ★ 1.90 功能②：区分「用户关闭」与「蓝牙未连接自动暂停」，排障不再混淆
      if (userSec > 0 && !AppState.appForeground && !this.gatt.isConnected()) {
        Logger.add('蓝牙未连接：后台暂停车况轮询（打开 App / 蓝牙回连自动恢复）');
      } else {
        Logger.add('车况轮询已关闭');
      }
      return;
    }
    this.statusSec = sec;
    this.statusTimer = setInterval(() => {
      this.refreshStatusQuiet();
      // 每拍复核：跨进/跨出夜间窗、前后台切换时按新间隔重建。
      // 与建立时同一个判定函数 ⇒ 不会出现"建立用 15s、复核算 900s"的互相打架。
      // ★ 复核同样走防抖：只有当 want 确实不同于当前 sec 才会排重建。
      this.applyStatusPolling(false);
    }, sec * 1000) as unknown as number;
    Logger.add('车况轮询已开启（每 ' + sec + 's）');
  }

  /**
   * 后台轮询用：静默刷新，只记日志。
   *⚠ 不能直接 `this.refreshStatus()` 裸调 —— 它现在会返回 Promise，
   *   定时器/启动流程里 fire-and-forget 一旦抛错就是**未处理的 rejection**，
   *   鸿蒙上会打警告甚至影响稳定性。这里统一兜住。
   */
  private refreshStatusQuiet(): void {
    this.refreshStatus().catch((e: Error) => {
      Logger.add('车况轮询异常：' + e.message);
    });
  }

  /**
   * 刷新车型名/车牌并推给 UI（Hero 卡顶部显示）。
   * 不抛异常 —— 取不到就保持现状，Hero 卡退回占位车型名。
   */
  async refreshVehProfile(): Promise<string> {
    try {
      const r: string = await this.cloud.refreshVehProfile();
      this.pushState();
      return r;
    } catch (e) {
      Logger.add('车型档案刷新失败：' + (e as Error).message);
      return 'fail';
    }
  }

  /**
   * 拉一次车况并推给 UI（首页车况面板 + 通知文案都读它）。
   *
   * @param isManual true = 用户主动点刷新（允许唤醒休眠的车机；照安卓 BydLocal，
   *                 手动刷新用30 秒节流、后台轮询用 5 分钟节流，防请求放大被云端限流）
   * @return 给 UI 的一句话结果（成功带数值 / 失败带原因）。
   * ★ 必须回结果：原来只 `void`，首页点「刷新车况」只能弹个「正在刷新…」，
   *   之后无论成功失败都没下文，用户完全不知道发生了什么。
   */
  async refreshStatus(isManual: boolean = false): Promise<string> {
    try {
      let s: CarStatus | null = await this.cloud.statusInternal(isManual);
      // ★ 自动重登后的补拉：落盘会话过期时，statusInternal 内部会用设置页账号
      //   自动重登再取一次；但**冷启动首轮**经常赶在重登完成之前就查了，
      //   于是拿到 code=22、车况判空，首页四个指标一直停在"--"，
      //   而日志里明明紧跟着就有"自动重登成功"（真机 07:12:58 实测）。
      //   这里检测到"没取到但通道已就绪"就等一下再拉一次，避免用户白等5 分钟轮询。
      if (s === null && this.cloud.isReady()) {
        const why: string = this.cloud.lastStatusHint();
        if (why.indexOf('会话已失效') >= 0 || why.indexOf('登录') >= 0) {
          Logger.add('[车况] 首轮未取到（' + why + '），等待自动重登后补拉一次');
          await sleep(2500);
          s = await this.cloud.statusInternal(true);
        }
      }
      if (s === null) {
        const why: string = this.cloud.lastStatusHint();
        Logger.add('车况未取到：' + why);
        // ★ v53：车况拉不到 → 立刻走自愈播种链（进 BOOTSTRAP 纯 BLE 降级），
        //   不能像 v52 那样只在成功路径播种（失败 = 永不播种 = 永久瘫痪）。
        this.selfHealSeed('refreshFail');
        this.pushState();
        return '未取到车况：' + why;
      }
      AppState.updateCarStatus(s);
      this.pushState();
      this.refreshNotification();
      this.seedNearIfUnlocked();
      const brief: string = statusBrief(s);
      Logger.add('车况更新：' + brief);
      return '车况已更新 · ' + brief;
    } catch (e) {
      const msg: string = (e as Error).message;
      Logger.add('车况刷新异常：' + msg);
      return '刷新失败：' + msg;
    }
  }

  /**
   * ★ 2026-10-23（对齐上游 3.16.29）：判定用「现拉一次真实车况」，带超时。
   * 走 statusInternal(true)（手动档节流 30s，防止与后台轮询叠加造成请求放大）；
   * 超时或异常一律返回 null —— 调用方（临时下车豁免）对 null 的处置是
   * 「不豁免、照常锁车」，即拉不到绝不阻塞落锁。
   */
  private async fetchFreshStatus(timeoutMs: number): Promise<CarStatus | null> {
    try {
      const fetchP: Promise<CarStatus | null> = this.cloud.statusInternal(true)
        .catch((e: Error) => {
          Logger.add('[临时下车] 实时车况拉取异常：' + e.message);
          return null;
        });
      const timeoutP: Promise<CarStatus | null> = new Promise<CarStatus | null>((resolve) => {
        setTimeout(() => resolve(null), timeoutMs);
      });
      return await Promise.race([fetchP, timeoutP]);
    } catch (e) {
      return null;
    }
  }

/**
 * ★ v53 自愈播种链（重写 v52 的 seedNearIfUnlocked）。
 *
 * ## v52 的缺陷（P0 级，导致「永不锁车也永不解锁」）
 *   ① 只在 refreshStatus() 成功后才调用；车况拉不到（未登录/224）就永不播种；
 *   ② statusValid 只检查 updateAt>0 → **10 小时前的缓存也算有效**，
 *      对一辆真锁着的车会播种 NEAR，随后 FAR 判定可触发**误锁**；
 *   ③ 单一来源。云端一断，引擎永远停在 UNKNOWN（吸收态）→ 整套自动化失效。
 *
 * ## v53 三级降级播种（按可靠度降序，全部不触发动作）
 *   a. 本地记录的最近一次成功解锁 → 人大概率还在车附近（不依赖网络，最可靠）；
 *   b. 云端车况，**加 5 分钟新鲜度门槛**（statusFresh，陈旧缓存不采信）；
 *   c. 都不行 → BOOTSTRAP 降级态：改用纯 BLE 判定，锁车需满足
 *      「连续远 + 车机帧新鲜 + 无控车」三条件（见 ProximityConfig）。
 *
 * ★ 关键改进：(c) 把「车况拉不到」从**永久瘫痪**降级为「退化为纯 BLE 方案」。
 */
  private selfHealSeed(reason: string): void {
    if (this.engine.currentState !== ProxState.UNKNOWN &&
      this.engine.currentState !== ProxState.BOOTSTRAP) {
      return;
    }
    // ① 最近一次成功解锁 → 人大概率还在车附近（纯本地判断）
    if (this.lastUnlockOkAt > 0 && Date.now() - this.lastUnlockOkAt < 30 * 60 * 1000) {
      this.engine.seed(ProxState.NEAR, 'unlock');
      Logger.add('[守护] 播种 NEAR（来源：' + Math.floor((Date.now() - this.lastUnlockOkAt) / 1000) +
        's 前刚解锁过）');
      return;
    }
    // ② 云端车况（**必须新鲜**，v53 新增 statusFresh 门槛）
    // ★ v53.1 修复：旧版"statusValid 但陈旧"分支直接 return，把 ③ BOOTSTRAP
    //   降级也一并短路了 —— 结果是"有过一次旧缓存 + 云端持续不可用"时引擎
    //   永远停在 UNKNOWN，恰是本函数注释里宣称要修的 v52 缺陷 ③ 的残留。
    //   现在陈旧缓存只意味着"不据此播种"，继续落到 ③ 降级。
    const cs: CarStatus = AppState.carStatus;
    if (statusValid(cs)) {
      const age: number = statusAgeSec(cs);
      if (!statusFresh(cs, 5 * 60 * 1000)) {
        Logger.add('[守护] 车况 ' + age + 's 前更新（>5 分钟）→ 陈旧不采信，转 BOOTSTRAP 降级');
      } else if (cs.locked === YES) {
        this.engine.seed(ProxState.FAR, 'cloud');
        Logger.add('[守护] 车况新鲜（' + age + 's 前）且显示已锁 → 播种 FAR');
        return;
      } else if (cs.locked === NO) {
        this.engine.seed(ProxState.NEAR, 'cloud');
        Logger.add('[守护] 车况新鲜（' + age + 's 前）且显示未锁 → 播种 NEAR');
        return;
      } else {
        Logger.add('[守护] 车况新鲜但锁定态未知 → 无法据此播种，转 BOOTSTRAP 降级');
      }
    }
    // ③ 兜底：BOOTSTRAP 纯 BLE 降级态
    this.engine.toBootstrap(reason);
    // BOOTSTRAP 判远需要车机帧作三条件之一，而车机帧要靠认证会话 → 主动布防
    GattProbe.armCaptureIfConnected();
    Logger.add('[守护] 已进 BOOTSTRAP 降级态 → 纯 BLE 判定可用');
  }

  /** 兼容旧调用点（内部转调 selfHealSeed）。 */
  private seedNearIfUnlocked(force: boolean = false): void {
    this.selfHealSeed(force ? 'cloud' : 'refresh');
  }

  /**
   * 申请长时任务（等效安卓前台服务）。
   *
   * ⚠ API 26 事实（已按本机 SDK 核对）：不存在 startContinuousTask/stopContinuousTask，
   * 正确写法是 startBackgroundRunning(context, bgMode, wantAgent)，且**必须**带 WantAgent
   * （系统要用它把通知点击回跳到本应用）。BLUETOOTH_INTERACTION 对应 module.json5 里的
   * backgroundModes: ["bluetoothInteraction"]。
   *
   * ★ v52 保活加固（依据华为官方《长时任务》文档）：
   *   1) 申请 CAR_KEY 子模式（API16+，官方蓝牙车钥匙场景，仅 bluetoothInteraction 下生效）；
   *   2) 注册 on('continuousTaskSuspend')：蓝牙断连时任务进**暂停态**（宽限最长10分钟）
   *      而不是被直接取消 —— 2026-10-10 08:43 实测：走远断连 → 系统终止 Ability；
   *   3) 注册 on('continuousTaskCancel')：任务被取消（含用户滑掉通知）时打日志并
   *      30s 后自动重新申请 —— 等效"通知不可删除"。
   */
  private lastTaskReapplyAt: number = 0;

  /* ===== ★ 1.88 解冻自愈（移植群友稳定版 2026-10-27 层）===== */
  /** 主循环最后一次跑的时刻（解冻检测基准）。 */
  private lastLoopAt: number = 0;
  /** 上次长时任务自愈尝试时刻（HEAL_MIN_GAP_MS 节流）。 */
  private lastHealAt: number = 0;
  /** 蓝牙适配器开关监听是否已注册。 */
  private btStateWatched: boolean = false;
  /** ★ 1.88：本次 suspend 宽限期内是否已重申过长时任务（每集暂停期只重申一次，防叠加）。 */
  private suspendReappliedOnce: boolean = false;
  /* ===== ★ 1.89 锁后兜底熄火（移植群友稳定版 + 用户要求可开关/分钟可调）===== */
  /** 兜底检查定时器句柄。 */
  private postLockPowerTimer: number | null = null;
  /** 排检查时的锁车成功时刻（豁免②「期间又解锁过」的基准）。 */
  private postLockAt: number = 0;

  // ★ 2026-10-25：守护心跳上次写盘时刻（30s 节流，见 loopOnce）
  private lastBeatAt: number = 0;

  // ★ 2026-10-27：蓝牙断连/回连钩子是否已挂（GattProbe 是单例，挂一次即可）
  private connHookInstalled: boolean = false;

  /**
   * ★ 2026-10-25（常连模式补强）：断链快恢复。
   * 常连模式开启时，断链瞬间立即拉起持续扫描（不等主循环下一拍/看门狗），
   * 广播先重新发现车机喂 RSSI；GATT 重连仍交 2s reconnectLoop 节拍（generation
   * 机制统一管理，不在断开回调里另起定时器 —— 那是修过的重连风暴根因）。
   * 非常连模式不动：断链扫描恢复走主循环既有路径。
   */
  private onDisconnectFastRecover(): void {
    if (!this.isRunning) return;
    if (!Preferences.alwaysConnEnabled()) return;
    try {
      this.scanner.ensureContinuous(this.onScanHit);
      Logger.add('[常连] 蓝牙断链 → 立即拉起持续扫描（GATT 重连交 2s 节拍）');
    } catch (e) {
      Logger.add('[常连] 断链快恢复异常：' + (e as Error).message);
    }
  }

  /**
   * ★ 2.04-L 修复（2026-11-05 真机日志实锤）：取**本应用真实包名**，不要写死。
   *
   * 旧代码把 WantAgent 的 bundleName 写死成 `com.tangl.car.hmos`。2.04-L 换了包名
   * （`com.seagull.car.hmos`）后，系统侧日志是：
   *   BMSCommon: bundle not exist -n com.tangl.car.hmos
   *   WantAgent: [PWM52]cannot send / failed reply wantSender
   *   → getWantAgent 抛「Invalid wantAgent object.」
   * 结果：长时任务**一次都没申请成功**（实测 70 次全失败 / 0 次成功）→ 进程被系统
   * 反复冻结（夜间整段静默 25450s）→ 靠近不解锁、远离不锁车（退化成云端锁）。
   *
   * 兜底：applicationInfo 取不到时用 apt 查到的包名常量，仍取不到就返回空串，
   * 调用方据此直接报错（宁可日志里写明，也不要再造一个无效 WantAgent）。
   */
  private selfBundleName(): string {
    try {
      const c: common.UIAbilityContext | null = this.ctx;
      if (c === null) {
        return '';
      }
      const n: string = c.applicationInfo.name;
      return n === undefined || n === null ? '' : n;
    } catch (e) {
      Logger.add('[长时任务] 取包名失败：' + (e as Error).message);
      return '';
    }
  }

  private async startContinuousTask(): Promise<void> {
    if (!this.ctx) return;
    try {
      const bn: string = this.selfBundleName();
      if (bn.length === 0) {
        Logger.add('长时任务启动失败：取不到本应用包名（applicationInfo.name 为空）');
        return;
      }
      const info: wantAgent.WantAgentInfo = {
        wants: [
          {
            bundleName: bn,
            abilityName: 'MainAbility',
          },
        ],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent = await wantAgent.getWantAgent(info);
      this.registerTaskListeners();
      // 优先走 API16+ 的 CAR_KEY 子模式（ContinuousTaskRequest 形态）
      try {
        // ContinuousTaskRequest 是 class（API21），必须 new 后逐字段赋值
        const request = new backgroundTaskManager.ContinuousTaskRequest();
        request.backgroundTaskModes =
          [backgroundTaskManager.BackgroundTaskMode.MODE_BLUETOOTH_INTERACTION];
        request.backgroundTaskSubmodes =
          [backgroundTaskManager.BackgroundTaskSubmode.SUBMODE_CAR_KEY_NORMAL_NOTIFICATION];
        request.wantAgent = agent;
        await backgroundTaskManager.startBackgroundRunning(this.ctx, request);
        Logger.add('长时任务已申请（BLUETOOTH_INTERACTION + CAR_KEY 子模式）');
        this.registerSelfHealWork();
        this.clearSuspendAlert('长时任务重新申请成功');
        return;
      } catch (e) {
        Logger.add('[长时任务] CAR_KEY 子模式申请失败，回退基础模式：' + (e as Error).message);
      }
      await backgroundTaskManager.startBackgroundRunning(
        this.ctx,
        backgroundTaskManager.BackgroundMode.BLUETOOTH_INTERACTION,
        agent
      );
      Logger.add('长时任务已申请（BLUETOOTH_INTERACTION）');
      this.registerSelfHealWork();
      this.clearSuspendAlert('长时任务重新申请成功');
    } catch (e) {
      Logger.add('长时任务启动失败（可在设置中允许后台运行）：' + (e as Error).message);
    }
  }

  /**
   * ★ 2026-10-25（保活加固）：suspend/cancel 监听去重。
   *   实测（2026-10-25 05:23:33 日志）同一秒 suspend 回调重复 3 次 —— 实例级
   *   taskListenersRegistered 挡不住模块被多个 Ability 加载域各持一份单例的场景。
   *   改为**模块级**标志（本文件只此一份）+ suspend 处理 10s 节流双保险。
   */
  private lastSuspendHandledAt: number = 0;

  // ★ 2026-10-25 长时任务暂停提醒：suspend 起点与提醒状态（8 分钟未恢复 → 发提醒通知）
  private suspendSinceAt: number = 0;
  private suspendAlertSent: boolean = false;
  private lastSuspendCheckAt: number = 0;

  private registerTaskListeners(): void {
    if (taskListenersRegistered) return;
    taskListenersRegistered = true;
    try {
      backgroundTaskManager.on('continuousTaskSuspend', (info: backgroundTaskManager.ContinuousTaskSuspendInfo) => {
        // ★ 10s 节流：同一秒重复回调只处理第一拍（日志 + 救援动作都只走一次）。
        const now = Date.now();
        if (now - this.lastSuspendHandledAt < 10 * 1000) {
          return;
        }
        this.lastSuspendHandledAt = now;
        Logger.add('[长时任务] 被系统暂停（蓝牙断连宽限中，恢复连接后自动重新保活）reason=' + info.suspendReason);
        // ★ 2.05：暂停次数落盘，保活体检卡直接读（进程被杀也留得住）。
        this.kaSuspendN++;
        Preferences.put('keepalive_suspend_n', this.kaSuspendN)
          .catch((e: Error) => Logger.add('[保活统计] 写暂停次数失败：' + e.message));
        Preferences.put('keepalive_last_reason', 'suspend:' + info.suspendReason)
          .catch((e: Error) => Logger.add('[保活统计] 写原因失败：' + e.message));
        Preferences.put('keepalive_last_at', Date.now())
          .catch((e: Error) => Logger.add('[保活统计] 写时刻失败：' + e.message));
        Forensics.task('suspend', true);
        // ★ 2026-10-25：记暂停起点（主循环 8 分钟检查点用它判"宽限窗口快耗尽"）
        this.suspendSinceAt = Date.now();
        this.suspendAlertSent = false;
        // ★ 1.88：新的一轮暂停期 → 允许重申一次长时任务（见 onSuspendRescue）
        this.suspendReappliedOnce = false;
        // ★ v53 关键补齐：官方文档（华为开发者联盟 0208223506380880879）明确
        //   「断连后系统允许满足条件的应用在**最长约 10 分钟**内恢复连接时重新保活，
        //    但应用必须**自己 startScan 主动扫描 + connect 恢复**，
        //    否则系统检测不到'蓝牙恢复连接'，10 分钟窗口白白浪费」。
        //   旧代码注释宣称"恢复后自动重新保活"却没有任何 resume 动作 —— 靠等是等不来的。
        this.onSuspendRescue();
      });
    } catch (e) {
      Logger.add('[长时任务] 注册暂停监听失败：' + (e as Error).message);
    }
    /* ★ 1.88（移植）：本 SDK **有** 'continuousTaskActive'（API 20+，ContinuousTaskActiveInfo.id）。
     *   旧注释称"无 resume 事件"有误（事件名不是 Resume 而是 Active）。
     *   用户回前台/蓝牙恢复时系统自动把暂停任务恢复为 active，收到即视为
     *   "刚经历过暂停/冻结"——BLE 栈按新鲜度条件重建，并撤暂停提醒。 */
    try {
      backgroundTaskManager.on('continuousTaskActive',
        (info: backgroundTaskManager.ContinuousTaskActiveInfo) => {
          Logger.add('[长时任务] 被系统恢复为 active（id=' + info.id + '）→ 条件重建 BLE 栈');
          Forensics.task('resume', true);
          this.suspendSinceAt = 0;
          this.suspendAlertSent = false;
          this.suspendReappliedOnce = false;
          this.clearSuspendAlert('长时任务恢复 active');
          this.rebuildBleStack('任务恢复');
        });
    } catch (e) {
      Logger.add('[长时任务] 注册恢复监听失败：' + (e as Error).message);
    }
    try {
      backgroundTaskManager.on('continuousTaskCancel', (info: backgroundTaskManager.ContinuousTaskCancelInfo) => {
        /* ★ 1.88（移植）诊断日志：区分「回调没送达」还是「送达但定时器没跑」还是
           「跑了但申请失败」——① 有 CANCEL-ENTER → 回调送达；② 有 TIMER-FIRE → 定时器执行；
           ③ 有 REAPPLY-RET → 申请有返回。 */
        Logger.add('[任务诊断] CANCEL-ENTER t=' + Date.now() + ' reason=' + info.reason +
          ' isRunning=' + this.isRunning);
        Logger.add('[长时任务] 被系统取消（reason=' + info.reason +
          '，可能是蓝牙断连或通知被滑掉）→ 30s 后查真值补申请');
        // ★ 2.05：取消次数 + 原因落盘（安卓 KeepAliveHelper 的 kills24h 等价物）。
        this.kaCancelN++;
        Preferences.put('keepalive_cancel_n', this.kaCancelN)
          .catch((e: Error) => Logger.add('[保活统计] 写取消次数失败：' + e.message));
        Preferences.put('keepalive_last_reason', 'cancel:' + info.reason)
          .catch((e: Error) => Logger.add('[保活统计] 写原因失败：' + e.message));
        Preferences.put('keepalive_last_at', Date.now())
          .catch((e: Error) => Logger.add('[保活统计] 写时刻失败：' + e.message));
        this.reapplyTaskAfterCancel();
      });
    } catch (e) {
      Logger.add('[长时任务] 注册取消监听失败：' + (e as Error).message);
    }
  }

  /* ================= ★ 1.88 解冻自愈（移植群友稳定版 2026-10-27 层）================= */

  /**
   * 解冻回调：主循环静默超过 THAW_GAP_MS 即判定「刚从冻结里出来」。
   * 冻结期间 Date.now() 照走，但定时器不触发，解冻后一次性补齐——
   * 所以「两次主循环的时间差」是唯一可靠信号。
   */
  private onThawed(gapMs: number): void {
    const sec: number = Math.round(gapMs / 1000);
    Logger.add('[自愈] 检测到解冻：主循环静默 ' + sec + ' 秒（冻结期间 JS 未执行）→ 条件重建 BLE 栈');
    Forensics.task('thaw', true);
    // ★ 1.100：解冻窗口 = 系统刚给了执行机会（真机实证：亮屏那一秒就解冻）。
    //   若正卡在 60s 退避里，这一拍立刻重试一次（内部 2 分钟节流，防冻结抖动弹成风暴）。
    this.gatt.noteAppResume();
    this.rebuildBleStack('解冻');
    this.selfHealContinuousTask('解冻').catch((e: Error): void => {
      Logger.add('[自愈] 自愈流程异常：' + e.message);
    });
  }

  /**
   * 解冻/任务恢复后的 BLE 栈恢复——**条件重建，不动还在工作的链路**。
   * （群友版 2026-10-27 21:38 实测：无条件重建会把刚连上的链路拆掉，制造连断
   *   抖动并打断 RSSI 累计，靠近判定拖了 14 秒。链路"新鲜"就跳过。）
   */
  private rebuildBleStack(tag: string): void {
    const connected: boolean = this.gatt.isConnected();
    const ageMs: number = connected ? (Date.now() - this.gatt.getLastAliveAt()) : -1;
    const fresh: boolean = connected && ageMs >= 0 && ageMs < 30000;
    if (fresh) {
      Logger.add('[自愈] ' + tag + '：链路仍新鲜（' + Math.round(ageMs / 1000) + 's 前有心跳），跳过重建');
      return;
    }
    try {
      this.scanner.stopContinuous();
    } catch (e) { /* 冻结后句柄可能已失效，忽略 */ }
    try {
      this.scanner.ensureContinuous(this.onScanHit);
      this.gatt.ensureStarted();
      Logger.add('[自愈] ' + tag + '：扫描/连接已重建（wasConnected=' + connected +
        '，心跳年龄=' + (ageMs < 0 ? 'N/A' : Math.round(ageMs / 1000) + 's') + '）');
    } catch (e) {
      Logger.add('[自愈] ' + tag + '：重建 BLE 栈失败 ' + (e as Error).message);
    }
  }

  /**
   * 长时任务自愈入口：HEAL_MIN_GAP_MS 节流后走 applyTaskIfNone 查真值补申请。
   * ⚠ 不能盲目 startBackgroundRunning：该 API 是**新建**任务（单应用上限 10 条），
   *   群友版实测盲补一天叠了 30 条任务；且蓝牙恢复时系统会自动 resume 原任务。
   */
  private async selfHealContinuousTask(reason: string): Promise<void> {
    if (!this.ctx) { return; }
    const now: number = Date.now();
    if (this.lastHealAt > 0 && now - this.lastHealAt < HEAL_MIN_GAP_MS) {
      Logger.add('[自愈] ' + reason + '：距上次自愈 ' +
        Math.round((now - this.lastHealAt) / 1000) + 's（< ' + (HEAL_MIN_GAP_MS / 1000) +
        's），跳过');
      return;
    }
    this.lastHealAt = now;
    await this.applyTaskIfNone('解冻自愈·' + reason);
  }

  /**
   * ★ 1.88 真正的「补申请」入口：先查任务真值，**一条都没有**才申请。
   *
   * 所有补申请路径（取消定时器 / 解冻自愈 / 暂停态重申）都必须走这里，
   * 避免「冻结-解冻」与反复取消造成的重复建任务（单应用上限 10 条）。
   *
   * @param reason 触发来源（日志用）
   * @param allowSuspendedOnly 暂停态重申语义：任务记录存在但全部处于暂停态时，
   *   仍允许申请一次以尝试解除暂停（1.87 暂停态重申先例；active 存在则绝不重复申请）。
   */
  private async applyTaskIfNone(reason: string, allowSuspendedOnly: boolean = false): Promise<void> {
    if (!this.ctx) { return; }
    let total: number = 0;
    let active: number = 0;
    let suspended: number = 0;
    let queryOk: boolean = false;
    try {
      const list: backgroundTaskManager.ContinuousTaskInfo[] =
        await backgroundTaskManager.getAllContinuousTasks(this.ctx, true);
      queryOk = true;
      total = list.length;
      for (const t of list) {
        if (t.suspendState) {
          suspended = suspended + 1;
        } else {
          active = active + 1;
        }
      }
    } catch (e) {
      Logger.add('[长时任务] 查询任务真值失败，跳过申请（' + reason + '）：' + (e as Error).message);
    }
    if (!queryOk) { return; }
    if (total === 0) {
      Logger.add('[长时任务] 无任何任务记录 → 补申请（' + reason + '）');
      Forensics.task('selfheal', true);
      await this.startContinuousTask();
      Logger.add('[任务诊断] REAPPLY-RET（' + reason + '）');
      return;
    }
    if (allowSuspendedOnly && active === 0 && suspended > 0) {
      Logger.add('[长时任务] ' + total + ' 条任务全部处于暂停态 → 重申一次以尝试解除（' + reason + '）');
      await this.startContinuousTask();
      Logger.add('[任务诊断] REAPPLY-RET suspend-redeclare（' + reason + '）');
      return;
    }
    Logger.add('[长时任务] 已有 ' + total + ' 条任务（active=' + active +
      ' suspended=' + suspended + '）→ 交给系统 resume，不重复申请（' + reason + '）');
  }

  /**
   * 蓝牙适配器开关监听（辅助自愈路径）。
   * ⚠ 冻结期间该回调是否会被补发无法保证（群友版实测），只作辅助兜底；
   *   真正的判据是主循环解冻检测。
   */
  private watchBtState(): void {
    if (this.btStateWatched) { return; }
    this.btStateWatched = true;
    try {
      access.on('stateChange', (state: access.BluetoothState) => {
        Logger.add('[自愈] 蓝牙状态变更 → state=' + state +
          '（' + (state === access.BluetoothState.STATE_ON ? 'ON' : '非 ON') + '）');
        if (state === access.BluetoothState.STATE_ON) {
          this.rebuildBleStack('蓝牙开启');
          this.selfHealContinuousTask('蓝牙开启').catch((e: Error): void => {
            Logger.add('[自愈] 蓝牙开启自愈异常：' + e.message);
          });
        }
      });
      Logger.add('[自愈] 蓝牙状态监听已注册');
    } catch (e) {
      Logger.add('[自愈] 注册蓝牙状态监听失败：' + (e as Error).message);
    }
  }

  /**
   * ★ v53：暂停态救援 —— 主动扫描找车机。
   *
   * 依据：华为官方《长时任务》说明，断连进入 suspend 后，系统给应用
   * **最长约 10 分钟**的恢复窗口，但**必须应用自己 startScan + connect**，
   * 系统检测到"蓝牙恢复连接"才重新激活暂停的任务。
   * 旧代码只打了个日志 → 窗口到期即被 cancel，等于放弃保活。
   *
   * 节流：60s 一次（扫描本身耗电，10 分钟窗口内扫 10 次足够）。
   */
  private onSuspendRescue(): void {
    const now = Date.now();
    if (now - this.lastSuspendScanAt < 60 * 1000) {
      return;
    }
    this.lastSuspendScanAt = now;
    try {
      if (Preferences.bleTargetMac().length > 0) {
        // 已有绑定目标 → 持续扫 + 让 GattProbe 走重连，两个都要（主循环可能被冻结）
        this.scanner.ensureContinuous(this.onScanHit);
        this.gatt.ensureStarted();
      } else {
        this.scanner.lowPowerWindowScan(this.onScanHit, 2000);
      }
      Logger.add('[长时任务] 暂停态主动扫描已拉起（吃官方 10 分钟恢复窗口）');
      Forensics.task('rescan', true);
      // ★ 1.87→1.88（自动恢复守护 + 防任务叠加）：暂停态下重申长时任务。
      //   改动：① 每轮暂停宽限期只重申一次（suspendReappliedOnce，suspend 回调复位）——
      //   1.87 版每 60s 重申一次，而 startBackgroundRunning 是**新建**任务，
      //   10 分钟宽限窗最多可叠 10 条（单应用上限 10 条，叠满后真申请全失败）；
      //   ② 走 applyTaskIfNone 查真值：已有 active 任务不申请（系统已自动 resume），
      //   全部暂停态才重申一次（1.87 的 23:55:33 重申成功先例保留）。
      if (!this.suspendReappliedOnce) {
        this.suspendReappliedOnce = true;
        this.applyTaskIfNone('暂停态重申', true).catch((e2: Error) => {
          Logger.add('[长时任务] 暂停态重申异常：' + e2.message);
        });
      }
    } catch (e) {
      Logger.add('[长时任务] 暂停态主动扫描异常：' + (e as Error).message);
      Forensics.task('rescan', false);
    }
  }

  /**
   * ★ 2026-10-25 长时任务暂停提醒（每 30s 检查，挂在主循环）。
   *
   * 背景：suspend 进入暂停态后系统只给约 10 分钟宽限（实测约 3 分钟就被回收），
   * 此前被回收前用户**毫无感知**。现在 suspend 持续 8 分钟仍未回连 →
   * 发一条可点击提醒通知（赶在窗口耗尽前），用户点击回 App 即可重新布防。
   * 恢复路径（任一）：蓝牙回连（onConnected）/ 长时任务重新申请成功 → 清状态撤通知。
   */
  private checkSuspendAlert(): void {
    if (this.suspendSinceAt === 0) return;
    const now = Date.now();
    if (now - this.lastSuspendCheckAt < 30 * 1000) return;
    this.lastSuspendCheckAt = now;
    if (this.gatt.isConnected()) {
      this.clearSuspendAlert('蓝牙已回连，长时任务恢复');
      return;
    }
    if (this.suspendAlertSent) return;
    if (now - this.suspendSinceAt < 8 * 60 * 1000) return;
    this.suspendAlertSent = true;
    this.publishSuspendAlert();
  }

  /** 发暂停提醒通知（带 wantAgent，点击冷启动 MainAbility）。失败静默。 */
  private async publishSuspendAlert(): Promise<void> {
    Logger.add('[长时任务] 暂停已 8 分钟未恢复 → 发提醒通知（窗口约剩 2 分钟）');
    const bn: string = this.selfBundleName();
    if (bn.length === 0) {
      Logger.add('[长时任务] 暂停提醒跳过：取不到本应用包名');
      return;
    }
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: bn, abilityName: 'MainAbility' }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent = await wantAgent.getWantAgent(info);
      const req: notificationManager.NotificationRequest = {
        id: SUSPEND_ALERT_ID,
        content: {
          contentType: notification.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: '蓝牙钥匙已暂停',
            text: '走近车辆未自动恢复连接 · 点击打开 App 重新布防（保活窗口即将耗尽）'
          }
        },
        wantAgent: agent
      };
      await notificationManager.publish(req);
    } catch (e) {
      Logger.add('[长时任务] 暂停提醒通知发布失败：' + (e as Error).message);
    }
  }

  /** 清暂停提醒状态并撤通知（回连 / 长时任务重新申请成功 / 停守护时调用）。 */
  private clearSuspendAlert(reason: string): void {
    if (this.suspendSinceAt === 0 && !this.suspendAlertSent) return;
    this.suspendSinceAt = 0;
    this.suspendAlertSent = false;
    try { notificationManager.cancel(SUSPEND_ALERT_ID); } catch (e) { /* ignore */ }
    Logger.add('[长时任务] 暂停提醒已解除：' + reason);
  }

  /**
   * ★ v53：收到车机帧时记时刻（BOOTSTRAP 判远的证据）。
   * 由 BleDownlink 水位线变化推断，挂在主循环里最省事且零侵入。
   */
  private noteFrameProgress(): void {
    const c: number = BleDownlink.rxCursor();
    if (c !== this.lastFrameCursor) {
      this.lastFrameCursor = c;
      this.lastFrameAt = Date.now();
    }
  }
  private lastFrameCursor: number = -1;

  /**
   * 被取消后自动补申请（30s 去抖，等效「通知不可删除」）。
   *
   * ★ v53 修复（P1 级）：旧实现 `lastTaskReapplyAt = now` 写在**设定定时器时**，
   *   不是实际执行时。后果：30s 内被取消两次（用户滑通知 + 系统回收叠加）→
   *   第二次直接 return 且**不再排新定时器** → 长时任务彻底丢失，
   *   守护进程随时被冻结。现在改为**执行时**才写时间戳，且每次都重新排定时器，
   *   保证「无论取消多少次，总有一次会在 30s 后生效」。
   */
  private reapplyTaskAfterCancel(): void {
    const now = Date.now();
    if (now - this.lastTaskReapplyAt < 30 * 1000) {
      Logger.add('[长时任务] 30s 内已补申请过 → 仍会再排一个定时器（v53：不丢重试）');
    } else {
      Logger.add('[长时任务] 安排 30s 后自动重新申请');
    }
    const scheduledAt: number = now;
    setTimeout(() => {
      const firedAt: number = Date.now();
      // ★ 1.88（移植）诊断：定时器真的执行了就一定有这行（区分「没排上」与「迟到」）
      Logger.add('[任务诊断] TIMER-FIRE t=' + firedAt + ' 迟到=' +
        Math.max(0, Math.round((firedAt - scheduledAt - 30 * 1000) / 1000)) + 's isRunning=' + this.isRunning);
      if (!this.isRunning) return;
      // ★ 执行时才写时间戳（v53）
      this.lastTaskReapplyAt = Date.now();
      /* ★ 1.88（移植）：取消后的补申请也先查任务真值——冻结期间定时器不执行、
         解冻后集中补跑时系统很可能已自动 resume 原任务，盲补只会凭空叠一条
         （群友版实测一天叠 30 条，单应用上限 10 条）。 */
      this.applyTaskIfNone('取消定时器').catch((e: Error): void => {
        Logger.add('[任务诊断] REAPPLY-THROW ' + e.message);
      });
    }, 30 * 1000);
  }

  private stopContinuousTask(): void {
    if (!this.ctx) return;
    try {
      backgroundTaskManager.stopBackgroundRunning(this.ctx);
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * ★ 2026-10-25 WorkScheduler 周期自检（保活·死后复活层）。
   *
   * 注册持久化周期 work（isRepeat + isPersisted 跨重启，20 分钟 SDK 硬下限）：
   * 主进程被系统回收后，系统仍会按时拉起 GuardWorkScheduler 扩展 →
   * 读 GuardStore 心跳判活 → 疑似被杀则 2s 快扫判车在场 → 发一键恢复通知。
   */
  /**
   * 注册 WorkScheduler 自愈 work（20 分钟周期 · 持久化跨重启）。
   * ★ 2026-10-25 改为 public + App 启动即调用：兜底不再依赖长时任务申请成功——
   *   即使守护从未启动/首次申请失败，进程死后也有周期判活通道。
   *   守护未运行时扩展读心跳 running=0 秒退，不会误打扰。
   */
  registerSelfHealWork(): void {
    /* ★ 纯云端模式不需要"拉活守护"：没有后台扫描要保活。
       顺带解决真机日志里那条 401（WorkInfo 缺 conditions 被 ArkCompiler 打 ERROR）。 */
    if (!BleDaemonImpl.DIRECT_BLE) return;
    if (!Preferences.guardSelfHealEnabled()) return;
    if (!this.ctx) return;
    try {
      // WorkInfo 的 bundleName/abilityName 是必填字段（v132 SDK 实测）——
      // 指向 GuardWorkScheduler 扩展，系统拉活时按它定位扩展进程。
      const old: workScheduler.WorkInfo = {
        workId: GUARD_WORK_ID,
        bundleName: this.ctx.abilityInfo.bundleName,
        abilityName: 'GuardWorkScheduler'
      };
      try { workScheduler.stopWork(old); } catch (e) { /* 首次注册时没有旧 work */ }
      const work: workScheduler.WorkInfo = {
        workId: GUARD_WORK_ID,
        bundleName: this.ctx.abilityInfo.bundleName,
        abilityName: 'GuardWorkScheduler',
        isRepeat: true,
        isPersisted: true,
        repeatCycleTime: 20 * 60 * 1000, // SDK 硬下限 20 分钟
        parameters: { 'purpose': 'guard_self_heal' }
      };
      workScheduler.startWork(work);
      Logger.add('[自愈] 已注册系统拉活（20 分钟周期 · 持久化跨重启）');
    } catch (e) {
      // 自愈注册失败不影响守护本体（长时任务照常）。
      // ★ v132 经验：`9700005 already added` 是**正常**的——work 已持久化注册、
      //   跨重启有效，降级为一行提示，不当故障。
      const msg: string = (e as Error).message;
      if (msg.indexOf('9700005') >= 0 || msg.indexOf('already added') >= 0) {
        Logger.add('[自愈] 已存在（正常，持久化注册仍有效）');
      } else {
        Logger.add('[自愈] 注册失败（不影响守护本体）：' + msg);
      }
    }
  }

  private unregisterSelfHealWork(): void {
    if (!this.ctx) return;
    try {
      const work: workScheduler.WorkInfo = {
        workId: GUARD_WORK_ID,
        bundleName: this.ctx.abilityInfo.bundleName,
        abilityName: 'GuardWorkScheduler'
      };
      workScheduler.stopWork(work);
      Logger.add('[自愈] 已注销系统拉活');
    } catch (e) {
      /* ignore */
    }
  }

  private async requestPerms(): Promise<void> {
    if (!this.ctx) return;
    try {
      // 鸿蒙没有 UIAbilityContext.requestPermissionsFromUser，
      // 要走 abilityAccessCtrl 的 AtManager（ATM）。
      const atManager = abilityAccessCtrl.createAtManager();
      const res = await atManager.requestPermissionsFromUser(this.ctx, PERMS);
      const granted = res.authResults.every((r: number) => r === 0);
      Logger.add(granted ? '蓝牙/定位权限已授权' : '部分权限未授权：后台扫描可能受限');
    } catch (e) {
      Logger.add('申请权限异常：' + (e as Error).message);
    }
  }

  /** 用户主动停止（对应安卓 BleScanService.stop）。 */
  stop(): void {
    this.userStopped = true;
    this.teardown();
  }

  /**
   * ★ 2.05：保活体检数据（H5 `keepAliveReport` 直接消费）。
   * 口径对齐安卓 KeepAliveHelper.runtime()：启动次数 / 被杀次数 / 最后原因 / 连续存活。
   * 鸿蒙没有"电池优化白名单/自启动"概念，这两项如实标 na，不照搬安卓文案。
   */
  keepAliveSnapshot(): string {
    const now: number = Date.now();
    const lastAt: number = Preferences.getInt('keepalive_last_at', 0);
    return JSON.stringify({
      ok: true,
      alive: this.isRunning,
      platform: 'harmony',
      vendor: 'HarmonyOS',
      autoStart: 'na',
      batteryWhitelist: 'na',
      launches: Preferences.getInt('keepalive_launch_n', 0),
      taskCancels: this.kaCancelN,
      taskSuspends: this.kaSuspendN,
      lastReason: Preferences.get('keepalive_last_reason', ''),
      lastEventAt: lastAt,
      sinceLastEventSec: lastAt > 0 ? Math.floor((now - lastAt) / 1000) : -1,
      procUptimeSec: Math.floor((now - PROC_START_MS) / 1000),
      longTask: this.isRunning ? 'running' : 'stopped'
    });
  }

  /**
   * 用户手动「立即连接 / 重新连接」：**强制重启**守护（含扫描）。
   *
   * ★ 2026-10-17 真机修复（用户「蓝牙不能启动扫描」）：
   *   旧实现 keeperStart 只申请长时任务、proximityStart 只 ensureStarted()，
   *   而 ensureStarted 遇 `userStopped` 直接 return、遇 `isRunning` 也直接 return ——
   *   只要守护被停过一次（或扫描栈被系统掐掉），用户再点「立即连接」永远没反应，
   *   扫描/连接再也起不来。这里复位 userStopped 并 teardown 后重建，
   *   保证点一次就一定重新走「申请长时任务 → 开扫 → 建链」全流程。
   */
  restartFromUser(): void {
    this.userStopped = false;
    if (this.isRunning) {
      Logger.add('[守护] 用户点「连接」→ 强制重启扫描与连接');
      this.teardown();
    }
    this.ensureStarted();
  }

  /**
   * UI 手动控车：任意指令（不受自动化开关限制）。
   *
   * ★ 2026-10-17 真机修复（"车辆控制功能还未走通"）：
   *   安卓 WebBridge.cmd 执行完会 `push("onCmd", {...})` —— H5 的 onCmd 是**唯一**结果出口：
   *   解除按钮 busy、弹成功/失败、刷新车况、失败时唤起扫码窗。鸿蒙侧此前从不推 onCmd，
   *   于是界面永远"点了没反应、按钮一直转圈"。这里把执行结果回传给桥层。
   */
  manualControl(action: CarAction,
    onDone?: (o: ControlOutcome) => void): void {
    // ★ 2.05（移植安卓 CarStateGate）：手动锁车也要过「五门 + 后备箱」门控。
    //   2.04 只拦自动锁车，手动/卡片锁车在门开着时照发 —— 车机回 code=1，
    //   门其实没锁上，用户看到"成功"却被留在车外。
    //   非 lock 动作仍走下面原有的行驶判定（含刚起步时现拉车况复核），不重复拦。
    if (action === 'lock') {
      const g: GateDecision = CarStateGate.gate('lock');
      if (g.kind === 'block') {
        Logger.add('[门控] 手动锁车被拦：' + g.why + '（' + g.evidence + '）');
        this.logSkip(action, '手动', g.why);
        if (this.ctx !== null) {
          AlarmCenter.raise(this.ctx, 'lock_blocked', '⚠ 锁车被阻止', g.why)
            .catch((e: Error) => Logger.add('[报警] 锁车受阻报警失败：' + e.message));
        }
        if (onDone) {
          onDone({ ok: false, via: '', detail: g.why });
        }
        return;
      }
      if (g.evidence.length > 0) {
        Logger.add('[门控] 手动锁车放行（' + g.evidence + '）');
      }
    }
    // ★ 2026-10-23（对齐上游 CarStateGate「speed>0 拒绝一切远程控制」，
    //   用户「按建议动作清单补正」第 3 条）：手动指令补上**行驶中拦截**。
    //   此前车速门控只拦自动锁车，手动在行驶中也能发锁车/关窗/熄火等指令。
    //   判据复用 movingAt 机制（只在「新鲜帧 + dataTime 前进 + 车速>3」时刷新，
    //   停车后 75s 自然放行，车机休眠旧帧不会误拦），并保留「明确停车证据」
    //   （powerGear=1 且同帧无车速）的立即放行 —— 与自动锁车同一套口径。
    const cs: CarStatus = AppState.carStatus;
    const movingRecently: boolean = cs.movingAt > 0 &&
      (Date.now() - cs.movingAt) < ProximityConfig.STOP_CONFIRM_MS;
    const parkedEvidence: boolean = cs.powerGear === 1 && cs.speedKmh <= 3;
    if (movingRecently && !parkedEvidence) {
      const agoS: number = Math.floor((Date.now() - cs.movingAt) / 1000);
      this.manualBlocked(action, onDone,
        agoS + 's 前实测 ' + Math.round(cs.speedKmh) + 'km/h');
      return;
    }
    // ★ 2026-10-27（用户：「行驶过程中手动点熄火实际是拦截的，参考行驶过程中点击
    //   锁车的提示进行提示」）：补上**起步瞬间漏拦**。
    //   实证（10-27 01:25）：走近解锁后 73s 内车况停在旧帧「停车」；01:25:38 行驶中
    //   点熄火 → movingAt 还没记录（云端新帧 01:25:44 才到）→ 判据全过 → 指令直通
    //   云端下发；01:25:47 再点锁车时 movingAt 已记录 → 才被拦截。同一次行驶，
    //   熄火漏拦、锁车被拦 —— 用户看到的「提示不一致」本质是这一条数据滞后。
    //   复核条件（三者同时成立才拉，避免正常场景每次手动都多等一次网络）：
    //     ① 蓝牙仍连接（人在车边/车内；停车过夜 BLE 早断，不会触发）；
    //     ② 车况缓存 updateAt 已超 60s（正常前台轮询 15s 一拍，超时即已断供）；
    //     ③ 上面的既有判据没拦（拦了就不用复核）。
    //   复核动作：现拉一次实时车况（8s 超时，复用临时下车的 fetchFreshStatus），
    //     实测车速>3 → 拦截（提示与锁车拦截**同一句式**：车辆行驶中（实时 xkm/h），已拦截）；
    //     拉不到/非行驶 → 照常执行（不因网络差卡死手动操作）。
    const staleMs: number = cs.updateAt > 0 ? (Date.now() - cs.updateAt) : -1;
    if (this.gatt.isConnected() && staleMs > 60 * 1000) {
      const ageS: number = Math.floor(staleMs / 1000);
      Logger.add('[控车] 车况已 ' + ageS + 's 未更新（刚起步时行驶证据可能还没记进来）' +
        '→ 现拉实时车况复核后再执行');
      this.fetchFreshStatus(8000).then((fetched: CarStatus | null): void => {
        if (!this.isRunning) {
          return;
        }
        if (fetched !== null && fetched.speedKmh > 3) {
          this.manualBlocked(action, onDone, '实时 ' + Math.round(fetched.speedKmh) + 'km/h');
          return;
        }
        if (fetched !== null) {
          Logger.add('[控车] 实时车况 speed=' + fetched.speedKmh + 'km/h → 非行驶，放行');
        } else {
          Logger.add('[控车] 实时车况拉取超时/失败 → 不阻塞手动操作，照常执行');
        }
        this.runAction(action, '手动', onDone).catch((e: Error) => {
          Logger.add('[控车] 手动指令异常：' + e.message);
          if (onDone) {
            onDone({ ok: false, detail: '执行异常：' + e.message, via: '' });
          }
        });
      }).catch((e: Error) => {
        Logger.add('[控车] 行驶复核异常（按放行处理）：' + e.message);
        this.runAction(action, '手动', onDone).catch((e2: Error) => {
          Logger.add('[控车] 手动指令异常：' + e2.message);
          if (onDone) {
            onDone({ ok: false, detail: '执行异常：' + e2.message, via: '' });
          }
        });
      });
      return;
    }
    this.runAction(action, '手动', onDone).catch((e: Error) => {
      Logger.add('[控车] 手动指令异常：' + e.message);
      if (onDone) {
        onDone({ ok: false, detail: '执行异常：' + e.message, via: '' });
      }
    });
  }

  /**
   * 手动指令的「行驶中拦截」统一出口（★ 2026-10-27）。
   *
   * 三件事一次做完：
   *   ① 运行日志（排障用）；
   *   ② 台账记一条 skipped=true「未执行」—— 之前拦截只弹 toast 不进操作日志，
   *      toast 2.6 秒就消失，错过就什么痕迹都没有（用户诉求「参考锁车的提示」，
   *      锁车被拦能查日志、熄火被拦却查不到，这条补齐）；
   *   ③ onDone 回推 H5 → toast「xx失败：车辆行驶中（…），已拦截」，
   *      锁车/解锁/熄火/关窗共用同一句式。
   */
  private manualBlocked(action: CarAction, onDone?: (o: ControlOutcome) => void,
    evidence: string = ''): void {
    Logger.add('[控车] 车辆行驶中（' + evidence + '）→ 拦截手动指令');
    this.logSkip(action, '手动', '车辆行驶中（' + evidence + '），已拦截');
    if (onDone) {
      onDone({ ok: false, via: '',
        detail: '车辆行驶中（' + evidence + '），已拦截' });
    }
  }

  onAppDestroy(): void {
    this.teardown();
  }

  private teardown(): void {
    this.isRunning = false;
    AppState.daemonRunning = false;
    // ★ 2026-10-25：守护停了 → 心跳 running 标志置 0（WorkScheduler 扩展不再打扰）+ 注销自愈 work
    GuardStore.setRunning(false);
    this.unregisterSelfHealWork();
    this.clearSuspendAlert('守护已停止');
    // ★ 2026-10-26：守护停了 → 云端队列里还没下发的条目如实取消（不让它们空等到 30s 超时）
    CloudCmdQueue.clear('后台守护已停止');
    if (this.mainTimer !== null) { clearInterval(this.mainTimer); this.mainTimer = null; }
    if (this.watchdogTimer !== null) { clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    if (this.statusTimer !== null) { clearInterval(this.statusTimer); this.statusTimer = null; }
    this.statusSec = -1;
    if (this.pollRestartTimer !== null) { clearTimeout(this.pollRestartTimer); this.pollRestartTimer = null; }
    this.stopLockAlarm();
    // ★ 1.89：守护停了 → 撤掉锁后兜底熄火检查
    this.cancelPostLockPowerCheck();
    this.gatt.stop();
    this.scanner.stopContinuous();
    this.stopContinuousTask();
    try { notificationManager.cancel(NOTIFICATION_ID); } catch (e) { /* ignore */ }
    Logger.add('后台守护已停止');
  }

  private mainLoop = (): void => {
    // ★ 1.88（移植群友稳定版 2026-10-27）：解冻检测。冻结期间 JS 全停，
    //   解冻后定时器在同一拍集中触发——用「两次主循环的间隔」判断是否刚从
    //   冻结里出来，比任何系统事件都可靠。
    const now: number = Date.now();
    const gap: number = this.lastLoopAt > 0 ? now - this.lastLoopAt : 0;
    this.lastLoopAt = now;
    if (gap > THAW_GAP_MS) {
      this.lastThawAt = now;
      this.onThawed(gap);
    }
    // ★ 1.90：冻结感知喂给 GATT 探针 —— 在途建链遇冻结重新计时，
    //   防止解冻第一拍把正在建立的链误判「超时」杀掉（10-30 真机实证）。
    this.gatt.noteLoopGap(gap);
    try {
      this.loopOnce();
    } catch (e) {
      Logger.add('主循环异常：' + (e as Error).message);
    }
  };

  private loopOnce(): void {
    // ★ 2026-10-25：守护心跳（30s 节流写盘）——WorkScheduler 扩展判活依据。
    //   心跳停更 ≥3 分钟 → 扩展侧判定守护疑似被杀，快扫发一键恢复通知。
    const beatNow = Date.now();
    if (beatNow - this.lastBeatAt >= GUARD_BEAT_WRITE_MS) {
      this.lastBeatAt = beatNow;
      GuardStore.init(this.ctx);
      GuardStore.beat();
    }
    // ★ 2026-10-25：长时任务暂停提醒检查（30s 节流，8 分钟未恢复发提醒）
    this.checkSuspendAlert();
    const mac = Preferences.bleTargetMac();
    if (mac.length === 0) {
      // 未认车：窗口扫（省电，同时喂「附近设备」列表）。
      // ★ 用户主动打开列表时会切持续扫（见 pickerOpen），此时不要抢：
      //   两个扫描器同时 start/stop 会互相覆盖回调注册，导致回调泄漏。
      if (!this.pickerOpen) {
        const now = Date.now();
        if (now - this.lastWindowScanAt >= WINDOW_SCAN_GAP_MS) {
          this.lastWindowScanAt = now;
          this.scanner.lowPowerWindowScan(this.onScanHit, 2000);
        }
      }
    } else {
      // ★ 3.16.28「常连模式」：连接建立后**不再停扫**，扫描保持存活。
      //
      //   为什么：受限机型（一加 / ColorOS 等）把「后台扫描」整段掐掉，
      //   只有一条活着的 GATT 链路能撑住 —— 但车机休眠 / 人走远时长链路会断，
      //   一旦断了就再也扫不到车机（扫描被系统停掉），守护彻底瞎掉，
      //   表现为「离家锁车正常，回家不解锁，必须手动开 App」。
      //   常连模式下扫描常开，链路断了下一拍就能靠广播重新发现车机。
      //   代价：多一份扫描功耗，所以默认关，只给受限机型用户开。
      const always: boolean = Preferences.alwaysConnEnabled();
      if (this.gatt.isConnected()) {
        if (always) {
          this.scanner.ensureContinuous(this.onScanHit);
        } else {
          this.scanner.stopContinuous();
        }
      } else {
        this.scanner.ensureContinuous(this.onScanHit);
        this.gatt.ensureStarted();
      }
      const tickAt = Date.now();
      const roundGapMs = this.lastTickAt > 0 ? tickAt - this.lastTickAt : ProximityConfig.SCAN_ROUND_MS;
      this.lastTickAt = tickAt;
      // ★ v55：阈值解析统一走标定层 —— 标定生效时用锚点相对阈值（enter=锚点-12dB），
      //   未标定时原样返回用户手调值。日志只在标定态首次生效时打一条。
      const th = Preferences.resolveThresholds();
      if (th.calibrated && !this.calLogDone) {
        this.calLogDone = true;
        Logger.add('[邻近] ★ 标定生效：锚点 ' + th.anchor + ' → enter=' + th.enter +
          ' / exit=' + th.exit + '（锚点相对阈值）');
      } else if (!th.calibrated) {
        this.calLogDone = false;
      }
      // ★ 2026-10-17：广播帧兜底 —— GATT 未连接（钥匙会话没建立/车机休眠）但
      //   5 秒内扫到过车机广播时，用广播 RSSI 继续判定与画波形（对齐安卓：
      //   安卓的主要数据源就是扫描回调的广播 RSSI，不依赖 GATT 连接）。
      //   连接 RSSI 永远优先（它更准、更连续），广播只在连接缺席时补位。
      const gattOk: boolean = this.gatt.isConnected();
      const gattRssi: number = this.gatt.getLastConnRssi();
      // ★ 广播新鲜期 45s，对齐安卓 3.15.90 的修复（实测车机约每 30s 才广播一帧，
      //   新鲜期取 3.5s/5s 这种短窗会让两次广播之间 25s+ 被判无样本 ⇒ 波形断流、判定冻结）。
      const advFresh: boolean = Date.now() - this.advAt < ProximityConfig.ADV_FALLBACK_MS;
      const useAdv: boolean = !gattOk && advFresh && this.advRssi >= -120 && this.advRssi <= -1;
      this.engine.tick({
        connected: gattOk || useAdv,
        connRssi: gattOk ? gattRssi : (useAdv ? this.advRssi : -100),
        lastAliveAt: useAdv ? this.advAt : this.gatt.getLastAliveAt(),
        actionBusy: this.actionBusy,
        enterThreshold: th.enter,
        exitThreshold: th.exit,
        roundGapMs,
        // ★ v53：接通 debounceN（此前是死配置 —— UI 能调、引擎不读，调了没效果）
        // ★ v54：拆开"单值双用"遗留 —— UI 的去抖 N 只管解锁确认（nearConfirm）；
        //   锁车确认固定走引擎常量 CONN_FAR_CONFIRM（引擎侧本来就取两者 max，
        //   旧写法让用户把 N 调小会连带把锁车快速兜底也放松，语义混乱）。
        nearConfirm: Preferences.debounceN(),
        // ★ 2026-10-26：锁车确认轮数仍由 CONN_FAR_CONFIRM 承载（真源是蓝牙页
        //   「波形采样调整」卡的 scan.farConfirmMs，AdvParams.apply() 已换算成轮），
        //   设置页只是同一份值的另一种口径，见 AdvParams.lockConfirmRounds()。
        farConfirm: ProximityConfig.CONN_FAR_CONFIRM,
        // ★ 2026-10-26：锁车概率窗口（24 轮内命中数）改为可调，默认 15 与原常量一致。
        farWindowHits: Preferences.lockWindowHits(),
        // ★ v53：BOOTSTRAP 判远三条件所需证据
        lastFrameAt: this.lastFrameAt,
        pendingAction: this.actionBusy || this.activeDir.length > 0,
      });
    }
    this.ensureScanAlive();
    // ★ 无条件喂给标定器：mark()（手动打点）要随时能取到"当前读数"，
    //   与其等录制开始后才开始攒，不如每轮都同步一份。
    //   push 只在 recording=true 时才留样本，所以放在这里是安全的；
    //   录制入口也因此不再依赖「谁在订阅 AppState」（原先只有 Debug 页在订阅时才录，
    //   在蓝牙页点开始录制是收不到样本的）。
    this.noteFrameProgress();
    RssiRecorder.observe(this.engine.lastRssi, this.engine.proximity);
    RssiRecorder.push(this.engine.lastRssi, this.engine.lastRssiAvg, this.engine.proximity);
    // ★ 2026-10-17：示波器波形历史（H5 的 scopeHistory 数据源）。
    //   只在**有活样本**时喂点：断开后引擎把 lastRssi 压成 -100 哨兵值，
    //   照写就会在波形底部拉出一条假平线（安卓 3.15.113 用户明确报过这个现象）。
    //   息屏取样本关着时，后台只记"够画趋势"的低频点（每 3s 一个），省电又不至于断流。
    const _bgThin: boolean = !AppState.appForeground && !this.diagMode;
    if (this.engine.lastRssi > -100) {
      if (!_bgThin || Date.now() - this.lastScopeBgAt >= 3000) {
        this.lastScopeBgAt = Date.now();
        ScopeRecorder.add(Date.now(), this.engine.lastRssi, this.engine.lastSmooth);
      }
    }
    this.pushState();
  }

  /** 扫描命中（目标 MAC 或 BYD 车机）：确保 GattProbe 已起（它要 MAC 才能连）。 */
  private onScanHit = (deviceId: string, rssi: number): void => {
    // ★ 1.74：命中日志降噪 —— 车机约每 30s 一帧、附近设备更多，
    //   旧实现每命中一行（还带一次落盘）。同一台设备 30s 内只记第一帧。
    const hitKey: string = deviceId;
    const hitNow: number = Date.now();
    if (hitKey !== this.lastHitDev || hitNow - this.lastHitLogAt >= 30000) {
      this.lastHitDev = hitKey;
      this.lastHitLogAt = hitNow;
      Logger.add('[扫描] 命中 ' + deviceId + ' ' + rssi + 'dBm');
    }
    // ★ 2026-10-17：命中**目标车机**时记下广播 RSSI —— 它是示波器/判定的第二数据源。
    //   安卓的波形主要就吃广播帧（车钥匙不必保持 GATT 连接也能测距）；
    //   鸿蒙旧实现只吃 GATT 连接态 RSSI ⇒ 钥匙会话没建立时波形永远是空的。
    if (Preferences.bleTargetMac().length > 0 &&
      BydBleConstants.normalizeDeviceId(deviceId) ===
      BydBleConstants.normalizeDeviceId(Preferences.bleTargetMac())) {
      this.advRssi = rssi;
      this.advAt = Date.now();
      // ★ 1.74：车机广播出现 = 车就在附近 → 建链退避清零（省电只在车不在时生效）
      // ★ 1.97：必须带 RSSI —— 极弱广播（-100 以下）不再清零退避，否则「一帧就
      //   把退避打回零」就是远距离 41 分钟 956 次建链失败的风暴源头。
      this.gatt.noteCarNearby(rssi);
    }
    // ★ 只有已绑定目标 MAC 时才起探针。没绑定就起也没用 ——
    //   GattProbe.start() 读不到 MAC 会直接 return，等于白起。
    if (Preferences.bleTargetMac().length > 0) {
      this.gatt.ensureStarted();
    }
  };

  // ══════════════ 设备选择（自主选车机）══════════════

  /**
   * 打开设备列表：未绑定时强制持续扫，让附近的设备源源不断进来。
   *
   * ★ 解决"看起来扫不到设备"的假象：未绑定时主循环只跑窗口扫
   *   （扫 2s 歇 6s），用户点开列表多半落在间歇期。
   * ★ 2026-10-24（用户：「绑定了蓝牙就不再扫描其他蓝牙，仅显示已配对设备，
   *   除非手动断开才再次重新扫描」，对齐官方 App）：**已绑定时不再全量扫** ——
   *   主循环的 ScanFilter 本就只收本车广播（直连模式的"广播监听"），
   *   列表里只会出现已配对那台车；解绑后再打开列表才回到全量发现扫。
   */
  openPicker(): void {
    this.pickerOpen = true;
    if (Preferences.bleTargetMac().length > 0) {
      Logger.add('[发现] 打开设备列表 → 已绑定，仅监听本车广播（不全量扫描）');
      return;
    }
    this.scanner.forceDiscoveryScan(this.onScanHit);
    Logger.add('[发现] 打开附近设备列表（未绑定）→ 强制全量扫');
  }

  /** 关闭设备列表：交回主循环调度（省电）。 */
  closePicker(): void {
    if (!this.pickerOpen) return;
    this.pickerOpen = false;
    this.scanner.endDiscoveryScan();
    Logger.add('[发现] 关闭附近设备列表');
  }

  isPickerOpen(): boolean { return this.pickerOpen; }

  /**
   * 绑定指定 MAC 并立即连接 —— 一键完成"选车机 + 连车机"。
   *
   * ★ 为什么必须重启整个探针而不是只调 connect：
   *   `GattProbe` 在 `start()` 时把 MAC 存进 `this.mac`，之后 `reconnectLoop`
   *   只按 `this.mac` 判断"用户是否换了 MAC"，
   *   换绑时必须走 stop() → start() 让新 MAC 生效，
   *   否则会出现"界面显示已换车，实际还在连旧车"的幽灵状态。
   *
   * @param mac 目标车机 MAC
   * @param label 设备名（仅用于日志）
   * @returns 是否成功（MAC 格式非法时返回 false）
   */
  async bindDevice(mac: string, label: string): Promise<boolean> {
    // ★★ 必须用 toConnectId（补全/保留冒号），**不能用 normalizeDeviceId**。
    //   SDK 要求 deviceId 形如 "11:22:33:AA:BB:FF"（带冒号）。
    //   之前用 normalizeDeviceId 把 `AA:BB:CC:DD:EE:FF` 去成了 `AABBCCDDEEFF`，
    //   createGattClientDevice 直接抛 `BusinessError 401: Invalid parameter`，
    //   每 2 秒失败一次、永不连上 —— 界面上只显示"连接失败"，看不出任何原因。
    const m: string = BydBleConstants.toConnectId(mac);
    if (!BydBleConstants.isUsableDeviceId(m)) {
      Logger.add('[绑定] ✗ 设备标识不可用：raw=' + mac + '（原始长度 ' + mac.length + '）');
      return false;
    }
    // 与系统实际给的形式对齐：落盘带冒号形式，扫描过滤与建连才都对得上
    Logger.add('[绑定] 用户选定：' + label + '｜raw=' + mac + ' → 建连键=' + m);
    // 1) 落盘
    await Preferences.setBleTargetMac(m);
    // 2) 探针整重建，让新 MAC 生效
    this.gatt.stop();
    this.gatt.ensureStarted();
    // 3) 已连接就停扫，省电；没连上则继续扫着等命中
    //    ★ 3.16.28 常连模式：连接态也保持扫描（受限机型断链后能靠广播重新发现）。
    if (this.gatt.isConnected() && !Preferences.alwaysConnEnabled()) {
      this.scanner.stopContinuous();
    } else {
      this.scanner.ensureContinuous(this.onScanHit);
    }
    Logger.add('[绑定] ✓ 已绑定 ' + m + ' → 主动连接已发起');
    return true;
  }

  /** 解绑当前车机（回到"自己挑"状态）。 */
  async unbind(): Promise<void> {
    Logger.add('[绑定] 用户解绑当前车机');
    this.gatt.stop();
    await Preferences.setBleTargetMac('');
    this.lastWindowScanAt = 0; // 让主循环立刻跑一轮窗口扫
    Logger.add('[绑定] ✓ 已解绑 → 回到未认车状态');
  }

  /**
   * 扫描自愈（对应安卓 ensureScanAlive）。
   *
   * ⚠ 只在**持续扫描模式**下判断卡住：窗口扫本来就是「扫 2s 歇 6s」，
   *   间歇期没有回调是设计如此，拿 50s 阈值去判它会每轮都误触发重建，
   *   结果是既费电又抢栈（而且会把 lowPowerWindowScan 的 windowBusy 锁打乱）。
   */
  private ensureScanAlive(): void {
    // ★ 1.90：解冻后 15s 冷却——冻结期间扫描回调堆积/停摆是正常现象，
    //   解冻第一拍就判死重建会形成风暴（10-30 真机：每 20~30s 一次重建抢射频，
    //   干扰同期在途的 GATT 建链）。冷却期内真死了下一拍 watchdog 也会兜住。
    if (this.lastThawAt > 0 && Date.now() - this.lastThawAt < 15 * 1000) {
      return;
    }
    if (this.scanner.mode_() !== 'continuous') return;
    // ★ 1.97 远场待机：人车远离（信号持续 < -95dBm）时把「扫描卡住」阈值放宽到 90s。
    //   极弱信号下广播帧本就稀疏（30~60s 一帧），拿 50s 判死会每 20~50s 重建一次扫描
    //   （10-30 真机 11:56-12:00 实测），既白耗射频又被系统记进耗电账本。
    this.scanner.setFarMode(this.gatt.isFarField());
    if (this.scanner.isStalled()) {
      this.scanner.restart(this.onScanHit);
    }
  }

  private watchdog = (): void => {
    this.ensureScanAlive();
    this.refreshNotification();
  };

  /**
   * 息屏取样本开关（H5 蓝牙页「波形采样调整」卡首行）。
   * 开 = 息屏/后台也按前台同样的节奏记波形点；关 = 后台稀释到每 3 秒一个点（省电）。
   */
  setDiagMode(on: boolean): void {
    this.diagMode = on;
    Logger.add('[采样] 息屏取样本 ' + (on ? '已开启（后台持续采样）' : '已关闭（后台稀释采样）'));
  }

  private pushState(): void {
    AppState.rssi = this.engine.lastRssi;
    AppState.rssiAvg = this.engine.lastRssiAvg;
    // ★ 判定实际用的净化值（EMA）。示波器的「信号」格与「判定曲线」都读它。
    AppState.rssiFilt = this.engine.lastSmooth;
    AppState.proximity = this.engine.proximity;
    AppState.handshakeVerified = this.engine.handshakeVerified;
    AppState.keyReady = this.bleKey.isReady() || this.cloud.isReady();
    AppState.scanHealth = this.scanHealthText();
    AppState.linkError = this.gatt.getLastError();
    AppState.channelHint = this.channelHint();
    // 车型名/车牌（Hero 卡用）。每次都从 Preferences 读 —— 车型刷新在通道层
    // 异步完成，读落盘值最省事，也不必在这里再等一次 IO。
    AppState.vehModel = Preferences.vehModel();
    AppState.vehPlate = Preferences.vehPlate();
    AppState.push();
  }

  /**
   * 扫描健康度文案。
   *
   * ⚠★ 原来这里只有两个分支，导致**未认车时永远显示「注册未生效（正在重建）」**：
   *   未填车机 MAC → 主循环走低功耗窗口扫（扫 2s 歇 6s）→ 每轮结束
   *   `teardownScan()` 把 `scanRegistered` 置 false → 两轮之间的间歇期
   *   `isRegistered()` 就是 false → 报"正在重建"。
   *   那是**低功耗窗口扫的正常形态**，不是故障 —— 文案在骗人，用户以为蓝牙坏了。
   *   现在按 [ScanMode] 分别如实描述。
   */
  private scanHealthText(): string {
    const mode = this.scanner.mode_();
    // 未认车 =窗口扫模式：这一栏要说明"在等车出现"，而不是报警
    if (Preferences.bleTargetMac().length === 0 || mode === 'window') {
      const idleS: number = Math.floor(this.scanner.windowIdleMs() / 1000);
      if (mode === 'window') return '扫描：低功耗窗口扫进行中';
      if (idleS <= 12) return '扫描：低功耗窗口扫（每 8s 一次，等车机广播）';
      return '扫描：等待下次窗口扫（' + (idleS < 60 ? idleS + 's' : '1 分钟内') + '后）';
    }
    if (mode === 'idle') return '扫描：未启动（已连接车机，无需扫描）';
    // 持续扫描模式：这里才谈得上"卡住/重建"
    if (!this.scanner.isRegistered()) {
      return '扫描：未收到广播（刚启动或系统在省电，请稍候）';
    }
    const idle = this.scanner.scanIdleMs();
    if (idle <= 10000) return '扫描：正常（' + Math.floor(idle / 1000) + 's 前收到广播）';
    if (idle < 50 * 1000) return '扫描：无广播（附近可能没有蓝牙设备）';
    return '扫描：异常（' + Math.floor(idle / 1000) + 's 无回调，正在重建）';
  }

  // ───────────────── 自动锁车 / 解锁（对应安卓 autoAction）─────────────────

  /**
   * 记一条「本该动作、但被门槛挡下」的台账（★ 2026-10-17）。
   *
   * 为什么补：autoAction 里的每个 return（开关关 / 临时下车 /
   * 车况守卫 / 已锁跳过 / 链互斥）以前**只写运行日志**，账户页「操作日志」里一片空白 ——
   * 用户只看到「走近了没解锁」，不知道是被谁挡的（用户原话：「操作日志没有记录」）。
   * 台账四态里这类记 skipped=true（界面灰色「未执行」），不算失败。
   */
  private logSkip(action: CarAction, trigger: string, why: string): void {
    // ★ 2026-10-31（用户：「每次因为蓝牙信号触发执行的阈值显示在最后」）：
    // 自动触发的 skip 台账同样带上触发信号值（判定达成瞬间的 EMA）；
    // 手动路径（trigger='手动'）不带 —— 手动与信号无关。
    const autoRssi: number = trigger.indexOf('自动') === 0 ? this.engine.lastTriggerEma : 0;
    const entry: CmdLogEntry = {
      ts: Date.now(),
      action: action,
      label: logLabelFor(action, trigger),
      trigger: trigger,
      channel: '未执行（' + why + '）',
      ok: false,
      detail: why,
      costMs: 0,
      skipped: true,
      rssi: autoRssi,
    };
    CmdLogStore.add(entry);
  }

  /**
   * ★ 2026-10-19（对齐上游 v58a）：本链是否已被反方向新意向取代。
   *
   * 对齐安卓 autoAction 的 `activeActionJob?.cancel()`（转向时取消旧链）——
   * TS 的 Promise 不可强杀，改为**协作式取消**：runAction 在三个关键点自查
   * （抓基线前 / 抓基线后 / 指令发出后），发现被取代就让位中止。
   *
   * 典型事故（本版此前没有这道判定）：
   *   人走远 → 自动锁车下发成功，正在等回执；
   *   人又走回来 → 自动解锁链执行并成功；
   *   上一轮锁车链这时才继续跑「补熄火 / 关窗」→ 刚解锁的车被熄火关窗。
   *
   * ⚠ 只对**自动链**生效：手动控车（H5/卡片点按）不参与方向取代 ——
   *   activeDir 会残留上一次自动方向，若手动也参与，点「解锁」会被判"被锁车取代"。
   */
  private isSuperseded(action: CarAction, trigger: string): boolean {
    if (trigger.indexOf('自动') !== 0) { return false; }
    return this.activeDir.length > 0 && this.activeDir !== action;
  }

  // ★ 2026-10-23：改为 async —— 「临时下车」豁免判定需要对齐上游 3.16.29：
  //   内存车况不新鲜时**现拉一次真实车况**再定豁免（见下方判定块）。
  // ★ 2026-10-27（用户：「离开自动锁车，锁车、熄火、关窗不再受车辆行驶状态限制，
  //   直接执行」）：bypassMoving 参数已删除 —— 现在**所有**离开锁车路径都不判行驶状态，
  //   没必要再区分"跳不跳过"。真正的执行交给 runLeaveLockChain（三件套）。
  private async autoAction(action: CarAction): Promise<void> {
    const isUnlock = action === 'unlock';
    const trig = isUnlock ? '自动·走近' : '自动·离开';
    // ★ 2026-10-17：波形上的「解锁/上锁」竖线在这里标注 —— 对齐安卓 scopeAddTrigger 口径：
    //   记的是**判定达成**这个事实，与后面是否真发起控车（开关关 / 临时下车 /
    //   车况门控…）**解耦**。放在所有 return 之前，否则被挡下的动作在波形上就"没有线"，
    //   看起来像判定没生效。
    ScopeRecorder.addTrigger(Date.now(), isUnlock ? 'unlock' : 'lock');
    // ★ 2026-10-31（用户：「操作日志中每次因为蓝牙信号触发执行的阈值显示在最后」）：
    // 判定达成瞬间（onNear/onFar 回调前）引擎已把触发 EMA 写进 lastTriggerEma，
    // 这里立刻捕获快照并随动作链透传 —— 链是异步的，中途可能被反方向触发覆盖
    // （实测 21:20:12 锁车链执行中被 21:20:14 解锁转向），必须用参数传值而不是
    // 执行中途再读引擎字段，否则合并台账可能挂上**另一次触发**的信号值。
    const trigRssi: number = this.engine.lastTriggerEma;
    // 开关：走近解锁 / 离开锁车可单独关
    if (isUnlock && !Preferences.autoNearEnabled()) {
      Logger.add('走近自动解锁已关闭，跳过');
      this.logSkip(action, trig, '走近自动解锁开关已关闭');
      return;
    }
    if (!isUnlock && !Preferences.autoFarEnabled()) {
      Logger.add('离开自动锁车已关闭，跳过');
      this.logSkip(action, trig, '离开自动锁车开关已关闭');
      return;
    }
    // ★ 2026-10-25（用户：「行车过程中蓝牙信号突变会造成行驶过程车辆解锁」）：
    //   自动解锁补上**行驶中拦截** —— 此前车速门控只拦自动锁车（整个行驶判定块
    //   包在 if (!isUnlock) 里）与手动指令（manualControl），走近解锁是唯一漏网方向。
    //   成因：行车中多径反射/手机位置变化会让 RSSI 瞬时跳变 10~20dB，状态机在
    //   FAR→NEAR 往返间一次向上的尖峰就会误判「走近」→ 发解锁。
    //   判据与手动/自动锁车完全同一套口径（movingAt 75s 宽限 + powerGear 停车证据）：
    //     · movingRecently：STOP_CONFIRM_MS(75s) 内确实观测到过车速>3（movingAt 只在
    //       dataTime 前进的新鲜帧刷新，车停后 75s 自然放行，休眠旧帧不误拦）；
    //     · parkedEvidence：powerGear=1（OFF）且同帧无车速 → 明确停车，立即放行。
    //   正常走近解锁不受影响：走到车边时车必已熄火停车，powerGear=1 同帧放行。
    if (isUnlock) {
      const csU: CarStatus = AppState.carStatus;
      const movingRecently: boolean = csU.movingAt > 0 &&
        (Date.now() - csU.movingAt) < ProximityConfig.STOP_CONFIRM_MS;
      const parkedEvidence: boolean = csU.powerGear === 1 && csU.speedKmh <= 3;
      if (movingRecently && !parkedEvidence) {
        const agoS: number = Math.floor((Date.now() - csU.movingAt) / 1000);
        Logger.add('[自动解锁] ' + agoS + 's 前实测车速 ' + csU.speedKmh +
          'km/h（车辆仍在行驶，疑似信号突变误判走近）→ 拦截自动解锁');
        this.logSkip(action, trig, '车辆行驶中（' + agoS + 's 前实测 ' +
          Math.round(csU.speedKmh) + 'km/h），不自动解锁');
        return;
      }
    }
    // ★ 2026-10-17（波形采样调整 scan.autoActionCooldownMs「两次动作间隔」）：
    //   两次自动动作之间的最小间隔，防信号在阈值附近抖动时来回连发指令。
    //   只约束**自动**，手动点击永远立即执行。
    // ★★★ 2026-10-27 修正（用户：「合并为一条日志后……或者不锁车」；台账实证：
    //   走近解锁 5~6s 后判离开 → 被 8s 间隔拦掉 → 车**真的没锁**，且之后不会再有
    //   新的 far 事件来补，等于永久漏锁）：
    //   旧实现不分方向，解锁 → 离开锁车只看"距上次自动动作 5s < 8s"就跳过。
    //   实际场景极常见：走到车边解锁、发现忘拿东西又走开 —— 应该锁车，却被冷却吞了。
    //   现在**只拦同方向重复动作**（防 same 指令抖动连发）；反向动作（解锁 ↔ 锁车）
    //   放行，但仍要求距上次动作 >= 2s 的极短间隔，避免同一瞬间双向齐发。
    //   安全性由既有护栏兜底：锁车方向有 LOCK_COOLDOWN_MS（30s）+ 15 分钟静默期
    //   + 车况「已锁」跳过；解锁方向有 near 多轮确认。
    const cdAction: number = ProximityConfig.AUTO_ACTION_COOLDOWN_MS;
    if (cdAction > 0 && this.lastAutoAt > 0) {
      const sinceLast: number = Date.now() - this.lastAutoAt;
      const sameDir: boolean = this.lastAutoDir === action;
      const limit: number = sameDir ? cdAction : 2000;
      if (sinceLast < limit) {
        const agoS: number = Math.floor(sinceLast / 1000);
        Logger.add('[自动] 距上次自动动作 ' + agoS + 's < 间隔 ' + (limit / 1000) + 's（' +
          (sameDir ? '同方向' : '反向极短间隔') + '），跳过');
        this.logSkip(action, trig, '距上次自动动作 ' + agoS + 's，未到间隔 ' +
          (limit / 1000) + 's（采样调整·两次动作间隔' + (sameDir ? '' : '·反向放宽') + '）');
        return;
      }
      if (!sameDir) {
        Logger.add('[自动] 反向动作（上次 ' + this.lastAutoDir + ' → 本次 ' + action +
          '，已隔 ' + Math.floor(sinceLast / 1000) + 's）→ 不受「两次动作间隔」约束，照常执行');
      }
    }
    // ★ 2026-10-17（scan.lockCooldownMs「两次锁车间隔」）：锁车不可逆（含关窗/熄火），
    //   成功锁过一次后在冷却期内不再自动锁 —— 防双实例/信号回摆重复补刀。
    if (!isUnlock && ProximityConfig.LOCK_COOLDOWN_MS > 0 && this.lastAutoLockOkAt > 0
      && Date.now() - this.lastAutoLockOkAt < ProximityConfig.LOCK_COOLDOWN_MS) {
      const agoS: number = Math.floor((Date.now() - this.lastAutoLockOkAt) / 1000);
      Logger.add('[自动锁车] ' + agoS + 's 前刚自动锁过，未到间隔 ' +
        (ProximityConfig.LOCK_COOLDOWN_MS / 1000) + 's，跳过');
      this.logSkip(action, trig, agoS + 's 前已自动锁车，未到间隔 ' +
        (ProximityConfig.LOCK_COOLDOWN_MS / 1000) + 's（采样调整·两次锁车间隔）');
      return;
    }
    // ★★★ 2026-10-26（用户：「出现多次云端锁车指令」）：锁车成功后的 15 分钟静默期。
    //   上面那条「两次锁车间隔」默认只有 30s，挡不住「弱信号闪连 → 断开 → 再锁一次」
    //   的循环（10-26 实测一天 34 次云端上锁，32 次回执「下发前已是该状态」）。
    //   断连锁车触发已于 2026-10-27 删除，静默期现在防 RSSI 判远抖动；窗口仍是 15 分钟。
    //   两个必须放行的例外（宁可多问一次车况，也不漏锁）：
    //     ① 上次锁车后有过成功解锁 → 自己刚开的车，必须允许再锁；
    //     ② 车况明确「未锁」且数据新鲜 → 门真开着（含他人用钥匙解锁），照锁。
    if (!isUnlock && this.lastAutoLockOkAt > 0
      && Date.now() - this.lastAutoLockOkAt < AUTO_LOCK_QUIET_MS) {
      const sinceLockS: number = Math.floor((Date.now() - this.lastAutoLockOkAt) / 1000);
      const openedAfter: boolean = this.lastUnlockOkAt > this.lastAutoLockOkAt;
      const csQ: CarStatus = AppState.carStatus;
      const dtQ: number = csQ.dataTime > 0 ? (Date.now() / 1000 - csQ.dataTime) : -1;
      const clearlyUnlocked: boolean = statusValid(csQ) && csQ.locked === NO
        && (Date.now() - csQ.updateAt < 90 * 1000) && dtQ >= 0 && dtQ < 5 * 60;
      // 「可信已锁」才允许跳过：车况 90s 内更新过（云端轮询在线）+ 车端测量 30 分钟内。
      // 车况陈旧/未知一律放行 —— 锁车是安全动作，宁可多下一次也不能漏。
      const trustworthyLocked: boolean = statusValid(csQ) && csQ.locked === YES
        && (Date.now() - csQ.updateAt < 90 * 1000) && dtQ >= 0 && dtQ < 30 * 60;
      if (!openedAfter && !clearlyUnlocked && trustworthyLocked) {
        Logger.add('[自动锁车] ' + sinceLockS + 's 前刚成功锁过 → 15 分钟静默期内跳过' +
          '（期间无解锁、车况可信已锁，防闪连重复补刀）');
        this.logSkip(action, trig, sinceLockS + 's 前已成功锁车，15 分钟静默期内不重复锁车');
        return;
      }
      Logger.add('[自动锁车] 静默期放行（' + (openedAfter ? '期间有成功解锁'
        : (clearlyUnlocked ? '车况明确未锁' : '车况已锁证据不足')) +
        '，距上次锁车 ' + sinceLockS + 's）→ 照常锁车');
    }
    // ★★★ 2026-11-03（用户：「临时下车改成一次性只锁车模式：离开时只上锁，不熄火也不关窗；
    //   走近时照常解锁；走近解锁成功后自动关闭临时下车开关」）——
    //   旧口径（3.15.114 → 3.16.29）：开关开 + 车未熄火 → **整个自动锁车跳过**，
    //   还要现拉一次云端车况判 engineOn（8s 超时）——网络差/车机休眠时判不出，
    //   车就永远不落锁，人走了门还开着。
    //   新口径：开关开 → **离开照常上锁**，但锁车链只做「上锁」一步
    //   （跳过熄火 / 关车窗），并撤掉「锁后兜底熄火」——保证人回来时车还开着、空调还在。
    //   走近解锁不受限；自动解锁成功即自动关闭本开关（一次性语义，见下方 unlock 回调），
    //   不需要用户特意回来取消勾选。
    //   ⇒ 与 engineOn 彻底解耦：不再读车况、不再等云端 —— 「只锁车」在任何车况下都安全，
    //     不存在"取不到车况就不锁"的漏锁口子。
    const tempLockOnly: boolean = !isUnlock && Preferences.tempParkEnabled();
    if (tempLockOnly) {
      Logger.add('[临时下车] 已开启 → 本次离开只上锁（不熄火、不关窗），' +
        '走近解锁成功后自动关闭本开关');
      // ★ 兜底熄火必须同时撤：否则 3 分钟后照样把车熄了，这个模式等于没生效
      this.cancelPostLockPowerCheck();
    }
    // ★ 2026-10-27（用户：「删除媒体蓝牙抑制设置及相关代码」）：
    //   原「开了开关且已绑定车机媒体蓝牙、且 A2DP 连着 ⇒ 不执行自动解锁」的判据已整块删除。
    //   自动解锁不再看任何媒体蓝牙连接态，只看 RSSI 判近。
    // ★ v12/v21 护栏：车辆已是锁定状态 → 无需动作。
    //   ★ v21 修复 3：**5 分钟内有过成功解锁 → 不跳过**——18:01 实测：
    //   17:57 云端解锁成功（车已开），18:01 远离触发时车况缓存还是 4 分钟前
    //   的"已锁" → 误跳过 → 漏锁。自己刚开的车，缓存说什么都不能信。
    //   ★ 2026-10-20：本块顺序重排为「行驶中判定 → 已锁跳过 → 车况守卫」，
    //     原因与两处判据的改写见下方逐条注释。
    // ★ 2026-10-27：车况可信已锁时只跳过「锁车」这一步，勾选的熄火/关窗照常执行
    let lockStepSkip: boolean = false;
    if (!isUnlock) {
      const cs: CarStatus = AppState.carStatus;
      // ★★★ 2.05：把 2.04 的「只判后备箱」升级为完整门控（后备箱 + 四门 + 新鲜优先）。
      //   判据与手动锁车、卡片锁车共用 CarStateGate，不再三处各写一份。
      //   （2.04 的注释：后备箱开启中拒绝自动锁车 —— 15 分钟长记忆，
      //     解决"人走远后车况停刷、当下帧查不到"的漏拦；现在并入 CarStateGate。）
      const gLock: GateDecision = CarStateGate.gate('lock');
      if (gLock.kind === 'block') {
        Logger.add('[自动锁车] 门控拦截：' + gLock.why + '（' + gLock.evidence + '）');
        this.logSkip(action, trig, gLock.why);
        if (this.ctx !== null) {
          AlarmCenter.raise(this.ctx, 'lock_blocked', '⚠ 自动锁车被阻止', gLock.why)
            .catch((e: Error) => Logger.add('[报警] 自动锁车受阻报警失败：' + e.message));
        }
        return;
      }
      if (gLock.evidence.length > 0) {
        Logger.add('[自动锁车] 门控放行（' + gLock.evidence + '）');
      }
      // 车况新鲜（5 分钟内）才有资格当判据；太旧不能证明「现在还开着空调/上着电」。
      // （2026-10-25：原 csFresh 仅被已删除的「车况守卫」使用，随之移除，避免未用变量告警。）
      // ★ 2026-10-17 用户实测：「离开自动锁车不执行，原因是车况守卫：空调开着可能人在车内」。
      //   原 v56 守卫（空调开 OR 已上电 ⇒ 一律放弃锁车）是**硬规则**，等于：
      //   临时停车不熄火 / 开着空调下车 → 自动锁车 100% 不执行。
      //   但「空调开着」根本不能证明人在车内（远程开空调、下车取件、等人都常见），
      //   而且本 App 的锁车链本身就能熄灭车辆 —— 用一个可能不准的推断把主功能堵死，代价太高。
      //   改为：
      //     · 守卫降级为**可选开关**（控车设置「空调开着也锁车」，默认关 = 不拦）；
      //     · ★ 2026-10-27（用户：「离开自动锁车，锁车、熄火、关窗不再受车辆行驶状态限制，
      //       直接执行」）：此前**唯一保留的硬规则「行驶中绝不自动上锁」已整块删除**。
      //       历史包袱（2026-10-20 那套判据，仅作记录）：
      //         · movingAt 只在「dataTime 前进的新鲜帧」且车速>3 时才刷新，
      //           再配 75s 宽限 + powerGear 停车证据，为的是绕开"车机休眠后云端
      //           永远回停车前那一帧 speedKmh=20"的假行驶；
      //         · 代价是「停车后最多要等 75s」才允许锁，人已走远、车还开着门。
      //       现在按用户明确要求改为**不看行驶状态**：走到这里就执行，
      //       锁车 / 熄火 / 关窗三条都不再被车速拦下。
      if (cs.speedKmh > 3 || (cs.movingAt > 0 &&
        Date.now() - cs.movingAt < ProximityConfig.STOP_CONFIRM_MS)) {
        Logger.add('[自动锁车] 车况显示仍在行驶（speed=' + cs.speedKmh + 'km/h）→' +
          ' 按 2026-10-27 口径不再拦截，照常执行锁车/熄火/关窗');
      }
      // ★★★ 2026-10-20（用户：「增加已锁车状态下不执行锁车的机制」）：
      //   「已锁就跳过」这条**提前**到这里，排在「行驶中」之后、车况守卫之前，
      //   并且放宽新鲜度：只要车况有效且明确 locked===YES 就跳过，不再要求
      //   updateAt 在 5 分钟内 —— 否则冷缓存/长时间停车后，云端重复回报的
      //   「已锁」老数据会因为「太旧」而被判无效，于是反复补刀锁车（锁车链还含
      //   关窗/熄火，重复执行既费电又可能触发车机风控）。
      //   两个**必须放行**的例外：
      //     ① 5 分钟内有过成功解锁（lastUnlockOkAt）—— 自己刚开的车，缓存说「已锁」不可信；
      //     ② 5 分钟内有过成功自动锁车（lastAutoLockOkAt）—— 走上面那条冷却逻辑
      //        （它有自己的提示文案），这里不重复拦截，避免误报「已锁定」。
      // ★★★ 2026-10-28（用户：「锁车动作显示车机上锁成功，但实际没有锁车」；app.log 实证
      //   18:10:30 那次离开锁车**根本没发上锁帧**）：
      //   根因：开车回家/到达目的地 → 停车 → 下车走开，此时云端车况仍是**行驶中车门
      //   自动落锁**的 locked=YES（实测：17:37-18:07 一路 16~61km/h，18:10:30 判离开时
      //   车况「72s 前更新、车端测量 74s 前、locked=YES」——那可正是还在开车的时刻）。
      //   旧判据只看「locked=YES + 数据新鲜」，于是判定「已锁」→ 跳过上锁 → 车真的没锁，
      //   而台账仍记「成功」（skipLock 连「跳过上锁」都不写），用户完全看不出来。
      //   行驶中自动落锁 + 下车开门，几乎是**每次开完车**的必经序列，必须按不可信处理。
      //   判据：DRIVE_TRUST_MS 内观测到过车速>3（movingAt 只在 dataTime 前进的新鲜帧刷新，
      //   不会被休眠旧帧误触发）→ locked=YES 一律不信，照常发上锁（幂等，无副作用）。
      const droveRecently: boolean = cs.movingAt > 0 &&
        (Date.now() - cs.movingAt) < DRIVE_TRUST_MS;
      const unlockedRecently: boolean = Date.now() - this.lastUnlockOkAt < 5 * 60 * 1000;
      if (unlockedRecently) {
        Logger.add('[自动锁车] ' + Math.floor((Date.now() - this.lastUnlockOkAt) / 1000)
          + 's 前刚解锁过（车必开着）→ 照常锁车');
      } else if (droveRecently && statusValid(cs) && cs.locked === YES) {
        Logger.add('[自动锁车] ' + Math.floor((Date.now() - cs.movingAt) / 1000) +
          's 前仍在行驶（曾测到车速>3）→ 车况 locked=YES 是**行驶中自动落锁**的旧值，' +
          '不能证明人下车后已锁 → 照常发上锁');
      } else if (statusValid(cs) && cs.locked === YES) {
        // ★ 2026-10-23 加固：车机休眠时云端回停车前旧帧（车速恒 20km/h 同源问题），
        //   locked=YES 可能是几小时前的测量值 → "假新鲜"误跳过 → 漏锁。
        //   补 dataTime（车端测量时刻，秒）校验：测量值也在 5 分钟内才跳过；
        //   太旧/缺失不能证明"现在还锁着" → 照常锁车（重复锁无副作用，漏锁才是真问题）。
        // ★ 2026-10-24（用户：「当蓝牙断开时，即使显示车辆已锁定仍执行锁车熄火命令」）：
        //   蓝牙已断 = 已走远，此时缓存显示"已锁定"也不可信（可能是旧帧/上次会话残留），
        //   一律照常锁车 —— 锁车链带熄火（若勾选），锁车成功后还有 3 分钟兜底熄火；
        //   重复锁车车机幂等无副作用，漏锁/漏熄火才是真风险。蓝牙仍连接时维持原跳过逻辑。
        const dtAge: number = cs.dataTime > 0 ? (Date.now() / 1000 - cs.dataTime) : -1;
        const agoS: number = Math.floor((Date.now() - cs.updateAt) / 1000);
        if (!this.gatt.isConnected()) {
          Logger.add('[自动锁车] 车况显示已锁定（' + agoS + 's 前更新，车端测量 ' +
            (dtAge >= 0 ? Math.floor(dtAge) + 's 前' : '未知') + '），但蓝牙已断开（人已走远）' +
            '→ 照常执行锁车动作（锁车 + 勾选的熄火/关窗）');
        } else if (dtAge >= 0 && dtAge < 5 * 60) {
          Logger.add('[自动锁车] 车辆已处于锁定状态（车况 ' + agoS + 's 前更新，车端测量 ' +
            Math.floor(dtAge) + 's 前，locked=YES，蓝牙已连接）→ 跳过锁车这一步' +
            '（勾选的熄火/关窗照常执行）');
          lockStepSkip = true;
        } else {
          Logger.add('[自动锁车] 车况缓存显示已锁定（' + agoS + 's 前更新），但车端测量时刻' +
            (dtAge >= 0 ? '距今 ' + Math.floor(dtAge) + 's（超过 5 分钟）' : '未知') +
            '，不能证明仍锁着 → 照常锁车');
        }
      }
      // ★ 2026-10-25（用户裁定）：「车况守卫」功能整体删除 —— 自动锁车不再看
      //   空调/上电车况，判定走远就照锁（唯一硬规则是行驶中不锁，见上方 movingRecently）。
      if (cs.acOn === YES) {
        Logger.add('[自动锁车] 提示：本次只锁车、不熄火，空调会继续开着');
      }
    }

    // 动作链互斥 + 最新意向覆盖
    if (this.activeDir.length > 0 && this.activeDir !== action) {
      Logger.add('动作链转向：' + this.activeDir + ' → ' + action);
      this.activeDir = action;
    } else if (this.activeDir === action) {
      Logger.add('动作链已在执行（' + action + '），本次跳过以免重复控车');
      this.logSkip(action, trig, '上一次' + (isUnlock ? '解锁' : '锁车') + '还在执行，本次跳过防重复');
      return;
    }
    this.activeDir = action;
    // 记录本次自动动作发起时刻（「两次动作间隔」的冷却基准）+ 方向（★ 2026-10-27 只拦同方向）
    this.lastAutoAt = Date.now();
    this.lastAutoDir = action;

    // ★ 2026-10-27：离开方向走三件套执行器（锁车 → 熄火 → 关车窗）；
    //   走近方向仍只发一条解锁。
    const job = isUnlock ? this.runAction(action, trig, undefined, undefined, trigRssi)
      : this.runLeaveLockChain(trig, lockStepSkip, trigRssi, tempLockOnly);
    // ★ 2026-11-03（用户：「走近解锁成功后自动关闭临时下车开关」）：
    //   临时下车（一次性只锁车）到此收尾 —— 走近解锁成功即自动关掉开关，
    //   恢复用户原本的「离开锁车（锁车+熄火+关窗）」设置。不需要用户回来手动取消；
    //   解锁失败则保持开启（下次走近再试，模式不丢）。
    //   只认**自动·走近**解锁：手动点按解锁不参与（手动不受本开关影响，也不该替用户改设置）。
    if (isUnlock) {
      job.then((okUnlock: boolean): void => {
        if (!okUnlock || !Preferences.tempParkEnabled()) {
          return;
        }
        Preferences.setTempPark(false).then((): void => {
          Logger.add('[临时下车] 走近解锁成功 → 已自动关闭临时下车开关（一次性模式结束，' +
            '下次离开恢复锁车+熄火+关窗）');
          this.pushState();
        }).catch((e: Error): void => {
          Logger.add('[临时下车] 自动关闭开关失败：' + e.message);
        });
      }).catch((e: Error): void => {
        Logger.add('[临时下车] 解锁结果回调异常：' + e.message);
      });
    }
    // runAction 现在返回 Promise<boolean>（回执确认后的结果）；
    // 这里只把它当"占用标记"，用 .then 抹成 Promise<void>，不改变原有语义。
    // ★ 2026-10-23 修复（用户日志：「上一次解锁还在执行，本次跳过防重复」反复出现）：
    //   activeDir 只在发起时赋值、结束从不清理 ⇒ 残留成"方向闩锁"——同方向后续
    //   触发全被误判「还在执行」而跳过（进程存活期内一直拦）。动作结束必须释放占用：
    //   finally 里仅当方向没被新动作接管时清空；防重复双发仍由 runAction 内
    //   10s 同指令防重 + actionBusy（begin/endAction 配对）兜底，语义不受影响。
    this.activeJob = job.then(() => {}).finally(() => {
      if (this.activeDir === action) {
        this.activeDir = '';
        Logger.add('[动作链] ' + (action === 'unlock' ? '解锁' : '锁车') + '动作结束，占用已释放');
      }
    });
  }

  /**
   * 执行一条控车指令（所有指令的唯一出口）。
   * 通道选择：蓝牙直控优先 → 云端兜底 → 无通道（只记台账，不静默失败）。
   * 无论成败都写台账（CmdLogStore），UI 历史页可复盘。
   *
   * ★ 受理成功 ≠ 执行成功：所以开了「车身反馈回执」后，会再拉一次车况
   *   核对车门/门锁/车窗/空调/电源是否真的变了（见 cloud/CmdReceipt），
   *   回执结论并进台账详情。返回给调用方的 ok 是**回执修正后**的结果。
   */
  /** ★ v11：按触发场景给 BLE 等待预算（三态动态的上限值）。 */
  private bleBudgetFor(trigger: string): number {
    if (trigger === '自动·离开') {
      // 信号弱型（连接活着，RSSI 弱判定）= 4s；失联型（连接已断）= 0.5s 快试。
      // 失联型多等无益：人越走越远，重连不可能成功，立刻让位云端。
      return this.gatt.isConnected()
        ? DkCarController.BUDGET_AUTO_LOCK
        : DkCarController.BUDGET_NO_SIGNAL;
    }
    // 手动 / 自动·走近：人在车边，连接由自动重连维持，值得等满一窗
    return DkCarController.BUDGET_MANUAL;
  }

  /**
   * ★ 2026-10-27（用户：「离开自动锁车会发三条日志，上锁、熄火、关车窗，
   *   将同一次自动锁车动作合并为一条操作日志」）：链级台账缓冲。
   *
   * 非 null 期间（即 runLeaveLockChain 三件套执行中），runAction(锁车) 与
   * runChainStep(熄火/关窗) 的 CmdLogStore.add 一律改为推进此缓冲，
   * 由 runLeaveLockChain 在链结束时经 flushChainLog() 合成**一条**台账落库。
   *
   * 为什么 runAction 里用局部常量捕获引用而不是每次读 this.chainLogBuf：
   *   锁车的「车身反馈回执」是异步的（最快 1.2s、最多 7s），可能晚于链结束才到；
   *   若那时回退到 CmdLogStore.patchLast，会把台账末条 —— 也就是合并后的
   *   三件套记录 —— 覆写成只有锁车的信息。捕获引用后，晚到的回执只改缓冲里
   *   那个已脱离 store 的对象，无害；链结束前到的回执则正常并入合并结果。
   */
  private chainLogBuf: CmdLogEntry[] | null = null;

  /**
   * ★ 2026-10-27：把链缓冲里的各步台账合成**一条**写入（见 chainLogBuf 注释）。
   *
   * 合成规则：
   *   · label 固定「锁车动作」，trigger 沿用链触发源（自动·离开）；
   *   · channel = 各步实际通道去重后用「 + 」连接（如「蓝牙 + 云端」）；
   *   · **ok 只看锁车这一步**（★ 2026-10-27 修正）：锁车成功 ⇒ 整条成功；附加步骤
   *     （熄火/关车窗）有失败 ⇒ partial=true（橙「部分完成」）、ok 仍为 true；
   *     锁车本身失败 ⇒ ok=false（红「失败」）。一条都没执行（全跳过/链被取代）时置
   *     skipped=true，统计口径归「未执行」，不冒充成功也不算失败；
   *   · detail = 各步「标签 ✓/✗ 详情」按序拼接，跳过的步骤、未完成的步骤与中止原因附在尾部；
   *   · 缓冲为空且没有跳过备注 → 不写（与旧行为一致：整链没发出指令就不留痕）。
   */
  private flushChainLog(trig: string, chainStart: number,
    skipNotes: string[], aborted: boolean,
    // ★ 2026-10-31：触发时刻信号 EMA（>0 写进合并台账 rssi，H5 详情尾部显示）。
    trigRssi: number = 0): void {
    const buf = this.chainLogBuf;
    if (buf === null || (buf.length === 0 && skipNotes.length === 0)) {
      return;
    }
    // 先把通道去重算完，再拼各段 —— 否则「单通道还是多通道」的判断会随遍历漂移
    const chans: string[] = [];
    // ★★★ 2026-10-27 修正（用户：「合并为一条日志后，会显示失败，或者不锁车」）：
    //   旧实现 ok = 「所有步骤都成功」，于是**关车窗云端抖一下就整条变红失败**。
    //   真机台账实证（18:15:55 / 18:32:56 / 18:55:23 三轮同形）：
    //     上锁 ✓ 蓝牙 0x24E5 · 熄火 ✓ 蓝牙 0x24E5 · 关车窗 ✗ 云端拿不到 requestSerial
    //   ⇒ 车已锁好、已熄火，界面上却是「失败」。用户看到的红标 = 错误结论「没锁车」。
    //   新口径：**ok 只由锁车这一步决定**；熄火/关窗失败只降级为 partial（橙「部分完成」）。
    //   锁车本身失败 → 仍然是红「失败」，不做任何粉饰。
    let lockOk = true;
    let lockSeen = false;
    const failedSteps: string[] = [];
    for (const e of buf) {
      if (chans.indexOf(e.channel) < 0) { chans.push(e.channel); }
      if (e.action === 'lock') {
        lockSeen = true;
        lockOk = e.ok;
      } else if (!e.ok) {
        failedSteps.push(e.label);
      }
    }
    // ★ 2026-10-28（用户定稿格式）：
    //     「上锁√ 执行成功(蓝牙);熄火√ 执行成功(蓝牙);关窗√ 云端已成功(云端)」
    //   · 每步各自带通道括号（不再用「多通道才标」的旧规则）；
    //   · 成功文案统一：蓝牙 → 执行成功，云端 → 云端已成功；
    //   · 失败保留原始原因（code / 超时 / 未执行原因），不粉饰成「成功」。
    const segs: string[] = [];
    for (const e of buf) {
      segs.push(BleDaemonImpl.chainStepText(e));
    }
    if (skipNotes.length > 0) {
      segs.push('跳过：' + skipNotes.join('、'));
    }
    if (failedSteps.length > 0) {
      segs.push('未完成：' + failedSteps.join('、'));
    }
    if (aborted && buf.length > 0) {
      segs.push('锁车未成功 → 未执行熄火/关车窗');
    }
    // lockSeen=false ⇒ 锁车那步被「已锁」跳过：主目标本已达成，成败看附加步骤有无失败
    // ★ 2026-10-28：但「跳过上锁」绝不能算成功 —— 车况可能骗人（行驶中自动落锁的旧值），
    //   实测就出现了「显示成功、车没锁」。跳过一律降级为 partial（橙「部分完成」），
    //   并在 detail 里明写「上锁未发送」，让人一眼看出这次没有真正落锁指令。
    let lockSkipped: boolean = false;
    if (!lockSeen) {
      for (const n of skipNotes) {
        if (n.indexOf('上锁') === 0) { lockSkipped = true; break; }
      }
    }
    if (lockSkipped) {
      segs.push('注：本次未发送上锁指令（车况显示已锁）');
    }
    const ok: boolean = buf.length > 0 && (lockSeen ? lockOk : true);
    const entry: CmdLogEntry = {
      ts: chainStart,
      action: 'lock',
      // ★ 2026-10-28（用户：「锁车动作改为自动锁车」）：链只由「自动·离开」触发
      label: logLabelFor('lock', trig),
      trigger: trig,
      channel: chans.length > 0 ? chans.join(' + ') : '无通道',
      ok: ok,
      skipped: buf.length === 0,
      partial: ok && (failedSteps.length > 0 || lockSkipped),
      detail: segs.join(';'),
      costMs: Date.now() - chainStart,
      rssi: trigRssi,
    };
    CmdLogStore.add(entry);
    Logger.add('[锁车动作] 台账已合并为一条（' +
      (entry.skipped ? '未执行' : (entry.partial ? '部分完成' : (entry.ok ? '成功' : '失败'))) +
      '）：' + entry.detail);
  }

  /**
   * 合并台账里「单步」的显示文案 —— 用户 2026-10-28 定稿：
   *   上锁√ 执行成功(蓝牙);熄火√ 执行成功(蓝牙);关窗√ 云端已成功(云端)
   *
   * 规则：
   *   · 成功：蓝牙通道写「执行成功」，云端通道写「云端已成功」（云端 ok 只代表云端受理成功，
   *     但口径按用户要求统一为「已成功」，真机未落地的情形仍会由后续复核/补锁发现）；
   *   · 失败：原样保留 detail（车机拒绝的 code、超时、未执行原因），绝不写成成功；
   *   · 通道括号一律附在段末，降级链路（蓝牙不通降级）也如实带出。
   */
  private static chainStepText(e: CmdLogEntry): string {
    const via: string = e.channel.length > 0 ? e.channel : '无通道';
    const isCloud: boolean = via.indexOf('云端') === 0;
    let body: string;
    if (e.ok) {
      body = isCloud ? '云端已成功' : '执行成功';
    } else {
      const d: string = (e.detail || '').trim();
      body = d.length > 0 ? d : '未成功（无详情）';
    }
    return e.label + (e.ok ? '√ ' : '✗ ') + body + '(' + via + ')';
  }

  /**
   * ★ 2026-10-27（用户：「离开自动锁车，锁车、熄火、关窗不再受车辆行驶状态限制，直接执行」）：
   * 离开自动锁车的**三件套执行器**。
   *
   * ── 顺序：锁车 → 熄火 → 关车窗 ──────────────────────────────────────────
   *   · 锁车排第一：安全动作最快落地（有蓝牙时 0x07 直控，1~2 秒），
   *     后面两条即使云端慢/失败，车已经是锁好的；
   *   · 熄火排在关窗前：云端 CLOSEWINDOW 在车仍上电时会回 code=283（早期真机实证），
   *     必须先把车熄掉再关窗 —— 这一点也与旧「锁车动作」界面注释一致；
   *   · 关窗排最后：所有动作做完再关窗，不影响车门落锁结论。
   *
   * ── 与 1.62 之前「联动补漏」的区别（这次要的是确定性，不是"看情况补"）────────
   *   · **不看车速/行驶状态**：旧实现有「最近 75s 观测到车速>3 就放弃锁车」的硬规则，
   *     2026-10-27 已整块删除；现在走到这里就执行。
   *   · 只在「车况 60s 内新鲜且明确已满足」时跳过单步（已熄火 / 四窗已关）——
   *     否则每次离开都要白发两条云端指令，是 224 限流的放大器。
   *   · 勾选即执行、未勾选不执行：界面「锁车动作」三枚复选框是唯一开关。
   *
   * ── 安全边界（刻意保留）────────────────────────────────────────────────
   *   · 锁车失败 → 不再连着发熄火/关窗：同一时刻通道都不通，连发只会把台账刷满；
   *   · 每一步前检查动作方向：人回来了（方向被「解锁」取代）立即收手，
   *     绝不在用户走回车边时熄火/关窗。
   */
  private async runLeaveLockChain(trig: string, skipLock: boolean,
    // ★ 2026-10-31：自动·离开触发时刻的信号 EMA，随链透传到合并台账（见 autoAction 注释）。
    trigRssi?: number,
    // ★ 2026-11-03（用户：「临时下车改成一次性只锁车」）：true = 本链只做上锁，
    //   熄火 / 关车窗一律跳过（不看用户勾选），用于「临时下车」模式。
    lockOnly?: boolean): Promise<boolean> {
    const chainRssi: number = trigRssi != null ? trigRssi : 0;
    const onlyLock: boolean = lockOnly === true;
    const sel: string = Preferences.lockStepsSel();
    const wantStall: boolean = !onlyLock && sel.indexOf('off') >= 0;
    const wantWindow: boolean = !onlyLock && sel.indexOf('windows') >= 0;
    const cs: CarStatus = AppState.carStatus;
    const fresh: boolean = statusValid(cs) && (Date.now() - cs.updateAt < 60 * 1000);
    const chainStart: number = Date.now();
    // ★ 2026-10-27：开启链级台账缓冲 —— 下面各步的落账先进 chainLogBuf，
    //   finally 里 flushChainLog 合成一条写入；skipNotes 收集「跳过/中止」的步骤。
    const skipNotes: string[] = [];
    this.chainLogBuf = [];
    // ★★★ 2026-10-28（用户：「显示车机上锁成功，但实际没有锁车」）：
    //   跳过上锁时**必须**留一条「跳过」备注 —— 旧实现只在运行日志写「(已锁，跳过锁车)」，
    //   台账 detail 里连「上锁」两个字都没有，整条还判 ok=true → 用户看到「成功」，
    //   实际车没锁，且没有任何线索指出"上锁没发"。这是最坏的一类假成功。
    if (skipLock) {
      skipNotes.push('上锁（车况显示已锁，未发送）');
    }
    // ★ 2026-11-03：临时下车（只锁车）→ 明确写出「跳过了什么」，台账一眼看懂为什么没熄火
    if (onlyLock) {
      if (sel.indexOf('off') >= 0) { skipNotes.push('熄火（临时下车·只锁车）'); }
      if (sel.indexOf('windows') >= 0) { skipNotes.push('关车窗（临时下车·只锁车）'); }
    }
    Logger.add('[锁车动作] 本链计划：' + (skipLock ? '(已锁，跳过锁车)' : '锁车') +
      (wantStall ? ' → 熄火' : '') + (wantWindow ? ' → 关车窗' : '') +
      (onlyLock ? '（临时下车·只锁车：熄火/关车窗已跳过）' : '') +
      '（锁车动作勾选="' + sel + '"，不判行驶状态）');
    let lockOk = true;
    try {
      if (!skipLock) {
        lockOk = await this.runAction('lock', trig, undefined, undefined, chainRssi);
        // ★★★ 2026-10-27（用户：「合并为一条日志后……或者不锁车」；台账实证 18:32:56 那条）：
        //   上锁 ✗ 蓝牙未就绪（等了 3235ms 无会话）→ 云端也失败（拿不到 requestSerial）
        //   ⇒ 车真的没锁，而之后不再有新的 far 事件来补救 = 整趟漏锁。
        //   现在锁车失败后补试**一次**（4s 后，仅当方向仍是 lock、人没回来）：
        //     蓝牙会话刚断通常几秒内可重连，云端串号也会很快刷新 —— 一次补试就能救回。
        //   补试用 force=true 绕过 runAction 内部的「同指令 10s 防重」，否则会被自己拦掉。
        if (!lockOk && this.activeDir === 'lock') {
          Logger.add('[锁车动作] 锁车未成功 → 4s 后补试一次（会话/云端串号瞬时不可用，' +
            '一次补试常能救回；期间人回来则放弃）');
          await sleep(4000);
          if (this.activeDir === 'lock') {
            lockOk = await this.runAction('lock', trig, undefined, true, chainRssi);
            Logger.add('[锁车动作] 补试结果：' + (lockOk ? '✓ 成功' : '✗ 仍失败'));
          } else {
            Logger.add('[锁车动作] 补试前方向已转为「' + this.activeDir + '」→ 放弃补试');
          }
        }
        if (!lockOk) {
          Logger.add('[锁车动作] 锁车未成功 → 不再执行熄火/关窗（同一时刻通道不通，连发无意义）');
        }
      }
      if (lockOk) {
        const steps: CarAction[] = [];
        if (wantStall) { steps.push('stall'); }
        if (wantWindow) { steps.push('window'); }
        let stallJustRan: boolean = false;
        for (const a of steps) {
          // 协作式取消：方向被「自动·走近」接管 ⇒ 人已经回来了，后面的步骤不能再做
          if (this.activeDir.length > 0 && this.activeDir !== 'lock') {
            Logger.add('[锁车动作] 动作方向已转为「' + this.activeDir + '」→ 中止后续 ' +
              commandLabel(a) + '（人已回车边，不再熄火/关窗）');
            skipNotes.push(commandLabel(a) + '（人已回车边，中止）');
            break;
          }
          if (a === 'stall' && fresh && cs.engineOn === NO && cs.powerGear === 1) {
            Logger.add('[锁车动作] 车况显示已熄火（powerGear=1，' +
              Math.floor((Date.now() - cs.updateAt) / 1000) + 's 前数据）→ 跳过熄火');
            skipNotes.push('熄火（车况已熄火，跳过）');
            continue;
          }
          if (a === 'window' && fresh && cs.winKnownN > 0 && cs.winOpenN === 0) {
            Logger.add('[锁车动作] 车况显示四窗已关（' + cs.winKnownN + ' 扇明确上报）→ 跳过关车窗');
            skipNotes.push('关车窗（四窗已关，跳过）');
            continue;
          }
          // ★★★ 2026-10-28（真机 app.log 实证 18:10:30）：熄火 0x09 刚回 code=1，
          //   400ms 后关车窗云端就回 code=283「关闭车窗失败，请在车辆熄火状态下使用
          //   远程关闭功能」—— 指令确实是在"熄火状态"下发的，但**车机还没完成熄火切换**，
          //   云端/车端判定仍在上电态。给车辆 4s 进入熄火态再关窗，一次就能成。
          if (a === 'window' && stallJustRan) {
            Logger.add('[锁车动作] 熄火刚执行成功 → 等 4s 让车辆进入熄火态再关车窗' +
              '（否则云端回 code=283）');
            await sleep(4000);
          }
          await this.runChainStep(a, trig);
          stallJustRan = (a === 'stall');
        }
      }
    } finally {
      this.flushChainLog(trig, chainStart, skipNotes, !lockOk, chainRssi);
      this.chainLogBuf = null;
    }
    // ★★★ 2026-10-28（用户：「显示车机上锁成功，但实际没有锁车」）：
    //   「锁车」是我们唯一无法用回执证明的承诺 —— 0x24E5 code=1 是**车机对指令的应答**，
    //   不等于车门真的落锁（门未关好 / 熄火切换中 / 上锁与下电交叉时都可能答了没做）。
    //   这里在链结束后异步做一次**车身复核**（不阻塞链路）：只认车端测量时刻晚于本次
    //   下发的新鲜帧，明确 locked=NO 就补发一次上锁，并在台账里留痕。
    //   旧帧（车机休眠/TBox 断连时的残留）一律不触发，避免误补、避免打爆云端限流。
    this.verifyLockAfterChain(trig, chainStart);
    return lockOk;
  }

  /**
   * 锁车动作结束后的车身复核（异步，不阻塞、不抛错）。
   *
   * 判据刻意从严，宁可不补也不误补：
   *   · 必须是 statusValid 且 carTime（车端测量时刻）晚于本次下发 —— 只有"指令之后
   *     车机重新测过的状态"才算证据，旧帧/休眠帧全部丢弃；
   *   · 明确 locked===NO 才补发；UNKNOWN 一律不动；
   *   · 最多补一次（走 runAction force，绕开 10s 防重），补完记一条独立台账。
   */
  private async verifyLockAfterChain(trig: string, since: number): Promise<void> {
    try {
      await sleep(LOCK_VERIFY_DELAY_MS);
      // ★ 1.90 功能①：复核前主动拉一次车况（onLockOkRefresh 已开热窗，3s 粒度可过）。
      //   旧实现只读缓存，后台轮询 120s/900s 下经常「没有更新的车况 → 无法复核」，
      //   补锁机制形同虚设 —— 现在复核判断永远基于刚刚拉到的新鲜帧。
      try {
        await this.refreshStatus();
      } catch (e) {
        Logger.add('[锁车复核] 复核前拉取车况失败（忽略，按缓存判）：' + (e as Error).message);
      }
      const cs: CarStatus = AppState.carStatus;
      const measuredMs: number = cs.dataTime > 0 ? cs.dataTime * 1000 : 0;
      if (!statusValid(cs) || measuredMs < since) {
        Logger.add('[锁车复核] ' + (LOCK_VERIFY_DELAY_MS / 1000) + 's 内没有更新的车况（车端测量 ' +
          (measuredMs > 0 ? Math.floor((Date.now() - measuredMs) / 1000) + 's 前' : '未知') +
          '）→ 无法复核，按车机回执为准');
        return;
      }
      if (cs.locked !== NO) {
        Logger.add('[锁车复核] ✓ 车身确认已锁（车端测量 ' +
          Math.floor((Date.now() - measuredMs) / 1000) + 's 前）');
        return;
      }
      Logger.add('[锁车复核] ⚠ 车况（车端测量 ' +
        Math.floor((Date.now() - measuredMs) / 1000) + 's 前）明确显示**未锁** → ' +
        '上锁没落地，补发一次');
      await this.runAction('lock', trig + '·复核补锁', undefined, true);
    } catch (e) {
      Logger.add('[锁车复核] 异常（忽略）：' + (e as Error).message);
    }
  }

  /**
   * 三件套里的单步执行（熄火 / 关车窗）。
   *
   * 为什么不复用 runAction：runAction 会为每条指令抓基线 + 异步跑一整轮回执核对
   * （最多 4 轮 × 1.5s 打 realtime 端点）。跟着锁车连发两条，等于把云端请求量翻三倍，
   * 224 限流就是这么被打出来的。这里只做「下发 + 记台账 + 播报通道」，回执交给
   * 用户下一次自己看车况——反正锁车这一步已经有回执了。
   */
  private async runChainStep(a: CarAction, trig: string): Promise<boolean> {
    const label: string = commandLabel(a);
    const t0: number = Date.now();
    let ok = false;
    let detail = '';
    let via = '';
    try {
      // manual=false：自动路径 → 云端串行队列会套「同动作 3s 守卫 + 224 冷却 60s」
      let r = await ControlChannel.run(a, this.bleBudgetFor(trig), false);
      // ★★★ 2026-10-27（用户：「合并后显示失败，或者不锁车」→ 台账实证关窗总是这一条失败）：
      //   真机 3 轮同形：关车窗「拿不到车况串号（requestSerial），无法云控」。
      //   这不是车机离线，而是**云端会话串号刚过期/尚未刷新**的瞬时态 ——
      //   紧接着单独点关窗往往就成功了。链里只有一次机会太脆，这里补试一次（1.2s 后）。
      //   只对「串号/离线」这类**瞬时不可用**补试：224 限流、参数非法、车辆未就绪等
      //   重试无益，反而放大云端请求量，一律不补。
      if (!r.ok && r.detail.indexOf('requestSerial') >= 0) {
        Logger.add('[锁车动作] ' + label + ' 首次下发拿不到车况串号（云端会话瞬时不可用）→ ' +
          '1.2s 后补试一次');
        await sleep(1200);
        r = await ControlChannel.run(a, this.bleBudgetFor(trig), false);
      }
      ok = r.ok;
      detail = r.detail;
      via = r.id === 'ble' ? '蓝牙' : '云端';
      if (r.switched) { via = via + '（蓝牙不通降级）'; }
    } catch (e) {
      detail = (e as Error).message;
    }
    Logger.add('[锁车动作] ' + label + (ok ? ' ✓ ' : ' ✗ ') +
      (via.length > 0 ? via + ' · ' : '') + detail);
    // ★ 2026-10-27：链缓冲非 null → 落进缓冲，由 flushChainLog 合成一条；
    //   null（理论不可达，runChainStep 只被三件套调用）→ 按原样直接落库。
    const stepEntry: CmdLogEntry = {
      ts: t0,
      action: a,
      label: label,
      trigger: trig + '·锁车动作',
      channel: via.length > 0 ? via : '无通道',
      ok: ok,
      detail: tidyLogText(detail),
      costMs: Date.now() - t0,
    };
    if (this.chainLogBuf !== null) {
      this.chainLogBuf.push(stepEntry);
    } else {
      CmdLogStore.add(stepEntry);
    }
    /* ★ 1.85（用户：「执行走近自动解锁时提示音播放解锁音效，执行离开自动锁车时
       提示音播放锁车音效，失败时播放原有提示音」）：
       · 走近自动解锁成功 → snd_unlock.mp3（runAction 成功分支已有，无需改）；
       · 离开自动锁车 → 锁车音效 snd_lock.mp3（锁车步 runAction 播放），
         链内附加步骤（熄火/关车窗）成功时不再各播一声合成蜂鸣 ——
         整条链的成功听感 = 一声锁车音效，不被后续蜂鸣冲掉；
       · 附加步骤失败 → 播原有失败提示音（err 两声低音），与锁/解锁失败口径一致。 */
    if (Preferences.soundEnabled() && !ok) {
      await SoundPlayer.err();
    }
    this.pushState();
    this.refreshNotification();
    return ok;
  }

  private async runAction(action: CarAction, trigger: string,
    onDone?: (o: ControlOutcome) => void,
    // ★ 2026-10-27：force=true 表示「这是失败的**补试**」，跳过下面的同指令 10s 防重。
    //   只有 runLeaveLockChain 的锁车补试用它 —— 那次调用本身就是对上一次失败的重试，
    //   若仍被「10s 内已执行同一指令」拦掉，补试等于没做。
    force?: boolean,
    // ★ 2026-10-31（用户：「操作日志中每次因为蓝牙信号触发执行的阈值显示在最后」）：
    // 自动触发时传入**判定达成时刻**的信号 EMA（>0 才写台账），落到每条台账的
    // rssi 字段，H5 详情行尾部显示「信号-83dBm」。手动路径不传（默认 0 = 不显示）。
    trigRssi?: number): Promise<boolean> {
    const rssiVal: number = trigRssi != null ? trigRssi : 0;
    // ★ 2026-10-27：三件套链执行期间台账先进链缓冲（见 chainLogBuf 注释）。
    //   入口捕获**引用**：锁车的回执异步晚到时，只改缓冲里那个（可能已脱离
    //   store 的）对象，绝不会覆写 flushChainLog 已合并进台账的那条记录。
    const chainBuf = this.chainLogBuf;
    // ★ v15 D：同 action 10s 防重——靠近判定重复回调会双发（14:33:06/08 实录）
    //   ★ 2026-10-27：force（失败补试）不走这条门 —— 补试就是明知刚发过才发的。
    if (!force && this.lastRunAction === action && Date.now() - this.lastRunAt < 10000) {
      Logger.add('[防重] ' + commandLabel(action) + ' 10s 内已执行，本次跳过');
      // 手动点击也回一条，避免按钮 busy 卡死等不到 onCmd（语义仍是"已执行"）
      if (onDone) {
        onDone({ ok: true, detail: '10 秒内已执行同一指令，本次跳过', via: '' });
      }
      return false;
    }
    this.lastRunAction = action;
    this.lastRunAt = Date.now();
    this.receiptThrottled = false;   // 新指令 → 回执重新允许绕过节流
    const t0 = Date.now();
    const isLock = action === 'lock';
    // ★ 2026-10-28：台账/通知用「自动锁车 / 自动解锁 / 上锁 / 解锁」的触发口径
    const label = logLabelFor(action, trigger);
    // ★ v11：BLE 等待预算按触发场景三态化（手动/靠近=6s、自动锁车=4s/0.5s）
    const bleBudget: number = this.bleBudgetFor(trigger);
    Forensics.action(action, trigger, bleBudget);

    // ★ 通道交给 ControlChannel 仲裁：支持 auto/锁定蓝牙/锁定云端三种偏好，
    //   且蓝牙失败会自动补一次云端（车机休眠是常态，不该让遥控钥匙"打不动"）。
    //   旧逻辑是硬二选一，且蓝牙失败直接判失败 —— 见 ControlChannel 头部注释。
    // ★ 2026-10-26（用户：「解除走近解锁只走蓝牙的限制」）：
    //   这里原本有一段**强制改路由**的补丁——只要触发源是「自动·走近」，就把
    //   route 改写成 { id:'ble', fallbackId:null }，并在未绑定车机时直接跳过本次解锁。
    //   当时的理由是「云端解锁仅限手动点击」，实际后果是：
    //     · 车机休眠 / GATT 没连上时，人已经走到车边，解锁要么干等重连（6s 预算用尽），
    //       要么直接判失败 —— 用户看到的就是"站着罚站、门不开"；
    //     · 未绑定车机（新机首次配对前）走近解锁永远不执行，日志里只有一句 skip。
    //   现在与手动解锁走**同一套仲裁**：蓝牙就绪且已连接 → 蓝牙直控；蓝牙未连接但有云端
    //   → 走云端（比等重连快）；蓝牙下发失败在 auto 偏好下还会自动补一次云端。
    //   走近的**判定依据**没变（GATT 连接 RSSI 优先、45s 内广播帧兜底），只是执行通道不再被焊死。
    //   想恢复"只走蓝牙"的旧行为：控车通道偏好选「锁定蓝牙」即可（全局生效、且不回落），
    //   比在每个调用点各写一份特例更清楚。
    const route = ControlChannel.decide();
    const useAny = route.id !== 'none';

    // ★ 基线必须在**下发前**抓：回执要靠"下发前是什么样"来判断命令是否生效。
    const needReceipt = Preferences.receiptEnabled();
    let baseline: CarStatus | null = null;
    // ★ v58a 协作式取消·检查点①：等待期间出现新方向 → 本链让位，
    //   连基线都不抓（不为已放弃的链打云端请求）。
    if (this.isSuperseded(action, trigger)) {
      Logger.add('[动作链] ' + label + ' → 已被新方向（' + this.activeDir + '）取代，本链让位中止');
      return false;
    }
    if (needReceipt && useAny) {
      baseline = await this.grabBaseline();
      // ★ v58a：基线等待（网络往返）期间也可能被转向，再查一次
      if (this.isSuperseded(action, trigger)) {
        Logger.add('[动作链] ' + label + ' 抓基线期间被新方向（' + this.activeDir +
          '）取代 → 本链中止');
        return false;
      }
    }

    this.beginAction();
    let ok = false;
    let detail = '';
    let via = '';
    try {
      if (!useAny) {
        detail = route.why;
        via = '无通道';
      } else {
        // ★ 2026-10-27（用户：「删除熄火兜底」→「删除联动补漏」）：
        //   锁车动作已彻底瘦身为「只发一条 lock」—— 锁后 3 分钟兜底熄火、锁后
        //   异步补关窗/熄火（chainFollowUp）、云端 stall→window→lock 锁前链，三者
        //   全部删除。手动与自动锁车的行为因此完全一致，不再有隐藏的附加指令。
        // ★ 2026-10-26：把「手动 / 自动」一并透传给通道层 —— 云端下发走串行队列，
        //   队列对**自动**路径套「同动作 3s 守卫 + 撞 224 冷却 60s」，手动点按不受限。
        //   判据沿用既有口径：trigger 以「自动」开头即自动（自动·走近 / 自动·离开 / …）。
        const r = await ControlChannel.run(action, bleBudget,
          trigger.indexOf('自动') !== 0);
        ok = r.ok;
        detail = r.detail;
        // 台账里写"实际走的通道 + 为什么"，事后能复盘
        via = r.id === 'ble' ? '蓝牙' : '云端';
        if (r.switched) {
          via = via + '（蓝牙不通降级）';
          detail = route.why + '；' + r.narrative;
        }
        Logger.add('[通道] ' + route.label + ' · ' + route.why + ' → 实际 ' + via +
          (r.switched ? '（发生切换）' : ''));
        Forensics.channel(route.id, r.id === 'ble' ? 'ble' : 'cloud', r.switched, r.ok);
        // ★ v58a 协作式取消·检查点②：指令已发出（无法撤回），但本链全部后续
        //   （回执/台账/通知/告警）交给新方向的链接管，这里静默收场——
        //   对齐安卓协程 cancel 语义（取消即无台账）；安全性由新方向的链兜住：
        //   如旧锁车失败而人已回来，新解锁链本就会执行。
        //   finally 会保证 endAction 配对，不泄漏 actionBusy。
        if (this.isSuperseded(action, trigger)) {
          Logger.add('[动作链] ' + label + ' 指令已发出，但已被新方向（' + this.activeDir +
            '）取代 → 本链后续（回执/播报）交给新链，静默收场');
          return ok;
        }
        // ★ v21 修复 3：解锁成功（蓝牙/云端皆可）→ 记录时刻（解锁冷却依据）。
        if (ok && action === 'unlock') {
          this.lastUnlockOkAt = Date.now();
        }
      }
    } catch (e) {
      detail = (e as Error).message;
    } finally {
      this.endAction();
    }

    // ★ 2.05（对齐安卓 CarActionRunner.refreshStateAfterAction 的"先快后准"）：
    //   蓝牙控车成功 → 先按指令语义本地改车况，卡片/胶囊当秒切换；
    //   后续云端真值回来会整体覆盖（applyLocalAction 内部有 2 分钟防回弹）。
    //   2.04 只在云端通道做了这一步，蓝牙通道要等下一次轮询（最长 15s）。
    if (ok && via.indexOf('蓝牙') === 0) {
      try {
        const opt: CarStatus | null = this.cloud.applyLocalAction(action);
        if (opt !== null) {
          AppState.updateCarStatus(opt);
          Logger.add('[控车] 卡片先行更新（蓝牙·' + label + '）');
        }
      } catch (e) {
        Logger.add('[控车] 本地先行更新失败：' + (e as Error).message);
      }
    }
    // 锁车成功（任何通道）→ 之前那条"锁车被阻止 / 没锁上"的报警自动收掉。
    if (ok && action === 'lock' && this.ctx !== null) {
      AlarmCenter.ackIf(this.ctx, ['lock_blocked', 'lock_failed']);
    }

    // ── 车身反馈回执（以车身状态为准，覆盖云端"已受理"）──
    //
    // ★ v21 修复 1：蓝牙直控成功（车机回 0x24E5 code=1）→ **跳过云端车况核对**。
    //   车机亲口确认执行成功是最高权威回执；云端车况有 TBox 上报延迟——
    //   18:12 实测：24E5 code=1 后云端 3 次核对仍报旧状态"已锁" → 误报
    //   "门锁已开未达成"。蓝牙通道用自己的执行回执，不再二次核对。
    const bleConfirmed: boolean = ok && via.indexOf('蓝牙') === 0 && detail.indexOf('0x24E5') >= 0;
    if (bleConfirmed) {
      // ★ v53.2：蓝牙直控路径此前不发任何 RECEIPT 事件（v21 设计跳过云端核对是对的，
      //   但取证 CSV 里因此整段缺失，离线分析无法区分"回执缺失"与"回执通过"）。
      //   补一条 bleAck 事件：车机 0x24E5 code=1 即最高权威确认，无需车况轮询。
      Forensics.receipt('confirmed', 'bleAck', -1, false, 1,
        Date.now() - t0, false, Date.now() - t0);
      const doneLine = trigger + '·' + label + ' → 蓝牙直控：车机执行成功';
      // ★ 2026-10-27：链缓冲非 null → 推进缓冲（flushChainLog 统一合成一条）
      const bleEntry: CmdLogEntry = {
        ts: t0,
        action: action,
        label: label,
        trigger: trigger,
        channel: '蓝牙',
        ok: true,
        detail: '车机执行成功',
        costMs: Date.now() - t0,
        rssi: rssiVal,
      };
      if (chainBuf !== null) {
        chainBuf.push(bleEntry);
      } else {
        CmdLogStore.add(bleEntry);
      }
      AppState.lastCmd = this.stamp(doneLine);
      AppState.lastReceipt = '车机执行成功';
      // ★ 1.75：解锁/锁车播官方提示音 mp3，其余动作维持合成音
      if (Preferences.soundEnabled()) { SoundPlayer.forAction(action); }
      this.notifyResult(true, label + ' ✓ 成功',
        '蓝牙直控 · 车机执行成功 · ' + trigger);
      this.pushState();
      this.refreshNotification();
      if (onDone) {
        onDone({ ok: true, detail: '车机执行成功', via: via });
      }
      // ★ 2026-10-23 修复（用户：「操作日志中每次解锁上锁都会有两条」）：
      //   本分支此前没有 return，记完台账/通知后掉到方法末尾的兜底台账又记一条
      //   ⇒ 蓝牙直控每条动作出现两条记录（真机 cmd_log.json 实证：ts 完全相同）。
      //   对齐 needReceipt 分支的 return true；自动锁车成功仍需记冷却基准。
      if (isLock && trigger.indexOf('自动') === 0) {
        this.lastAutoLockOkAt = Date.now();
      }
      // ★ 1.89：蓝牙直控锁车成功（0x24E5 已确认）→ 同样排兜底熄火检查
      //   （本分支提前 return，不排的话蓝牙锁车永远走不到末尾那处调度）
      if (isLock) {
        this.schedulePostLockPowerCheck(via);
        // ★ 1.90 功能①：锁车成功 → 开热窗并主动刷新车况
        this.onLockOkRefresh(via);
      }
      return true;
    } else if (needReceipt && ok) {
      // ① 先落一条「已下发」（★ 2026-10-27：链缓冲非 null → 进缓冲，保留对象引用，
      //    异步回执直接改这个对象，见 chainBuf 注释）
      const ackLine = trigger + '·' + label + ' → ' + via + '：已下发（等待车身确认）';
      const ackEntry: CmdLogEntry = {
        ts: t0,
        action: action,
        label: label,
        trigger: trigger,
        channel: via,
        ok: true,
        detail: via + ' 已受理',
        costMs: Date.now() - t0,
        rssi: rssiVal,
      };
      if (chainBuf !== null) {
        chainBuf.push(ackEntry);
      } else {
        CmdLogStore.add(ackEntry);
      }
      AppState.lastCmd = this.stamp(ackLine);
      AppState.lastReceipt = '正在核对车身状态…';
      // ★ 1.75：解锁/锁车播官方提示音 mp3，其余动作维持合成音
      if (Preferences.soundEnabled()) { SoundPlayer.forAction(action); }
      this.pushState();
      this.refreshNotification();
      // 先回一条「已下发」把按钮 busy 收掉，回执出来再回最终结论（两次 onCmd，H5 都支持）
      if (onDone) {
        onDone({ ok: true, confirmed: false, detail: '已下发，正在核对车身状态…', via: via });
      }

      // ② 异步回执（★ v53 三态化，删掉了 v22/v35 那段「rejected 降级 unknown」的补丁）
      CmdReceipt.confirm(action, baseline, () => this.fetchStatusForReceipt()).then((r: Receipt) => {
        // ★ v53：判定已在 CmdReceipt 内完成（基线可信度 + 三态），这里只做展示与告警。
        //   注意 r.isFailure —— 只有**真 rejected** 才是失败；
        //   unconfirmed（224/404/字段缺失/基线不可信）一律不算失败、不响错误音。
        const merged: string = CmdReceipt.merge(detail, r);
        Logger.add('[回执] ' + label + ' → ' + r.verdict + '：' + r.text +
          '（基线可信=' + r.baseTrusted + '）');
        AppState.lastReceipt = r.verdict === 'confirmed'
          ? r.text
          : (r.verdict === 'rejected' ? ('⚠ ' + r.text) : ('✓已下发（未确认）· ' + r.text));
        // 就地改写，不新增记录。★ 2026-10-27：链缓冲非 null → 只改缓冲里
        // 「已下发」那条对象（flush 前到 → 并入合并台账；flush 后到 → 改的是
        // 已脱离 store 的对象，绝不覆写台账末条 = 合并后的三件套记录）。
        if (chainBuf !== null) {
          ackEntry.detail = tidyLogText(merged);
          ackEntry.ok = !r.isFailure;
          ackEntry.costMs = Date.now() - t0;
        } else {
          CmdLogStore.patchLast(tidyLogText(merged), !r.isFailure, Date.now() - t0);
        }
        AppState.lastCmd = this.stamp(trigger + '·' + label + ' → ' + via + '：' +
          (r.verdict === 'confirmed' ? '成功' : (r.verdict === 'rejected' ? '失败' : '已下发（未确认）')) +
          '（' + merged + '）');
        if (r.isFailure && Preferences.soundEnabled()) {
          SoundPlayer.err();
        }
        // 车身已上报状态 → 顺手把 UI 的车况刷新一遍（用户看得到锁态变了）
        this.refreshStatusQuiet();
        this.pushState();
        this.refreshNotification();
        // 锁车且确认没锁上 → 立刻告警
        if (action === 'lock' && r.isFailure) {
          this.startLockAlarm();
        }
        // ★ v53：通知文案统一由 CmdReceipt.notifyText 生成（全 App 唯一口径）
        const nt = CmdReceipt.notifyText(label, r);
        this.notifyResult(nt.ok, nt.title, via + ' · ' + r.text);
        // 回执最终结论 → Web（rejected 才算失败；unconfirmed 走中性档，不谎报成功也不说失败）
        if (onDone) {
          if (r.verdict === 'rejected') {
            onDone({ ok: false, detail: r.text, via: via });
          } else if (r.verdict === 'unconfirmed') {
            onDone({ ok: true, uncertain: true, detail: r.text, via: via });
          } else {
            onDone({ ok: true, confirmed: true, detail: r.text, via: via });
          }
        }
        // ★ v46 后台补核：未确认（224 限流等）→ 延迟 2/5 分钟两次静默补查。
        //   ★ 2026-10-27：三件套链执行期间（chainBuf 非 null）不排补核 ——
        //     补核用 CmdLogStore.patchLast 改「台账末条」，而链结束时末条是
        //     flushChainLog 合并出的三件套记录，覆写会把熄火/关窗信息抹掉。
        //     合并台账里锁车段保留「已受理」口径，回执结论仍走通知/运行日志。
        if (r.verdict === 'unconfirmed' && via.indexOf('云端') === 0 && chainBuf === null) {
          this.scheduleCloudRecheck(action);
        }
        // ★ v53：**锁后复核由回执序列本身承担**，不再另起一套定时器。
        //   旧实现 runAction 在 needReceipt 分支里 `return true`（早于 :943 的
        //   scheduleLockVerify），导致回执路径永远走不到锁后复核；而无回执路径
        //   又会起 scheduleLockVerify，与 CmdReceipt 并行打**同一个 realtime 端点**
        //   —— 两套序列 = 224 的直接放大器。现在只有回执序列在跑，请求数减半。
      }).catch((e: Error) => {
        Logger.add('[回执] 异常：' + e.message);
        AppState.lastReceipt = '回执异常：' + e.message;
        this.notifyResult(false, label + ' ✗ 回执异常', e.message);
      });
      // ★ 1.89：回执路径也是提前 return——锁车指令已受理（含 unconfirmed：
      //   车身状态只是没核对上，兜底检查到点会现场拉车况判断，不会误发）→ 排兜底
      if (isLock) {
        this.schedulePostLockPowerCheck(via);
        // ★ 1.90 功能①：锁车受理成功 → 开热窗并主动刷新车况
        this.onLockOkRefresh(via);
      }
      return true;
    }

    const costMs = Date.now() - t0;
    const line = trigger + '·' + label + ' → ' + via + '：' + (ok ? '成功' : '失败') + '（' + detail + '）';
    Logger.add(line);
    // ★ 2026-10-27：链缓冲非 null → 推进缓冲（flushChainLog 统一合成一条）
    const fbEntry: CmdLogEntry = {
      ts: t0,
      action: action,
      label: label,
      trigger: trigger,
      channel: via,
      ok: ok,
      detail: tidyLogText(detail),
      costMs: costMs,
      rssi: rssiVal,
    };
    if (chainBuf !== null) {
      chainBuf.push(fbEntry);
    } else {
      CmdLogStore.add(fbEntry);
    }
    AppState.lastCmd = this.stamp(line);

    // ★ v52 结果通知（无回执路径：手动云控/失败/无通道，直接给结论）
    this.notifyResult(ok, label + (ok ? ' ✓ 成功' : ' ✗ 失败'),
      via + ' · ' + detail + ' · ' + trigger);

    // 提示音：成功官方音（解锁/锁车 mp3）/ 失败两声低音（设置可关）
    if (Preferences.soundEnabled()) {
      if (ok) { SoundPlayer.forAction(action); } else { SoundPlayer.err(); }
    }

    // 自动锁车成功后安排云端复核 + 告警（手动锁车不复核，用户自己看得见结果）
    if (isLock && ok && trigger === '手动') {
      // 手动锁车：车身回执已经确认过，不需要再等 60 秒复核
    } else if (isLock && ok && bleConfirmed) {
      // ★ v56：车机 0x24E5 确认 = 最高权威「已锁」证据，不再跑云端复核。
      //   旧代码 bleConfirmed 分支没有 return，掉进 scheduleLockVerify ——
      //   云端车况上报滞后数分钟，连查 4 档全是「未锁」→ 19:28 误报循环告警。
      Logger.add('[锁后校验] 车机已 0x24E5 确认执行，跳过云端复核');
    } else if (isLock && ok) {
      this.scheduleLockVerify();
    }
    if (onDone) {
      onDone({ ok: ok, detail: detail, via: via });
    }
    // ★ 2026-10-17：自动锁车成功 → 记时刻（「两次锁车间隔」冷却基准）。
    if (ok && isLock && trigger.indexOf('自动') === 0) {
      this.lastAutoLockOkAt = Date.now();
      Logger.add('[自动锁车] 成功 → 记锁车冷却起点（' +
        (ProximityConfig.LOCK_COOLDOWN_MS / 1000) + 's 内不再自动锁）');
    }
    // ★ 1.89：任何一次锁车成功（含手动）都排「锁后兜底熄火」检查。
    //   手动锁车也在内——人锁了门就走、车还着着，N 分钟后自动替他熄掉。
    //   链里已勾熄火时这里仍会排队，但到点车况显示已熄火 → 豁免，不会重复发。
    if (ok && isLock) {
      this.schedulePostLockPowerCheck(via);
      // ★ 1.90 功能①：锁车成功 → 开热窗并主动刷新车况
      this.onLockOkRefresh(via);
    }
    AppState.push();
    return ok;
  }

  /* ================= ★ 1.89 锁后兜底熄火（移植群友稳定版）================= */

  /* ================= ★ 1.90 车况刷新策略优化 ================= */

  /**
   * ★ 1.90 功能①：锁车成功（任意通道）→ 开云端热窗 + 主动刷新车况。
   *
   * 旧缺口：
   *   · 云端通道成功后只 markHot() 开 90s 热窗，但真正拉取仍要等下一个轮询拍
   *     （后台 120s / 夜间 900s），热窗大概率在下一拍前就过期 —— 卡片更新慢；
   *   · 蓝牙通道成功后 12s 的「锁车复核」只读本地缓存，不主动拉云端 ——
   *     12s 内没有轮询拍落进来就「无法复核，按车机回执为准」，补锁机制形同虚设
   *     （2026-10-28 事故链路）。
   *
   * 做法：markHot()（90s 内节流降到 3s）+ 延时 2.5s 主动拉一次。车端执行完到
   * TBox 上报通常 5~20s：2.5s 这拍先更一次，12s 复核前 verifyLockAfterChain
   * 还会主动补拉一次（同小节），复核不再空手而归。224 退避由 statusInternal
   * 内部处理，热窗内的只读拉取在风控安全区。
   */
  private onLockOkRefresh(via: string): void {
    if (!this.cloud.accountReady()) {
      Logger.add('[车况] 锁车成功（' + via + '）但云端未登录 → 跳过主动刷新');
      return;
    }
    this.cloud.markHot();
    setTimeout((): void => {
      Logger.add('[车况] 锁车成功（' + via + '）→ 开热窗主动刷新车况（3s 粒度）');
      this.refreshStatusQuiet();
    }, 2500) as unknown as number;
  }

  /**
   * 锁车成功后安排「兜底熄火」检查（开关 Preferences.postLockPowerEnabled()，
   * 延迟 Preferences.postLockPowerMin() 分钟，默认 3）。
   * 场景：人锁了门就走、车还着着且蓝牙已断 → N 分钟后自动替他熄掉。
   */
  private schedulePostLockPowerCheck(via: string): void {
    if (!Preferences.postLockPowerEnabled()) {
      return;
    }
    // ★ 2026-11-03（用户：「临时下车…不熄火也不关窗」）：
    //   本模式下锁车是**故意留发动机/空调**的，兜底熄火必须让路 ——
    //   否则 3 分钟后照样把车熄了，"不熄火"等于没做。手动锁车同样按此处理
    //   （模式生效期间统一不排，避免用户以为"只锁车"却半夜被熄火）。
    if (Preferences.tempParkEnabled()) {
      Logger.add('[熄火兜底] 临时下车（只锁车）模式生效中 → 不排兜底熄火');
      this.cancelPostLockPowerCheck();
      return;
    }
    this.cancelPostLockPowerCheck();
    this.postLockAt = Date.now();
    const delay: number = Preferences.postLockPowerMin() * 60 * 1000;
    Logger.add('[熄火兜底] 锁车成功（' + via + '）→ ' + Math.round(delay / 60000) +
      ' 分钟后检查：若蓝牙已断且车辆仍在启动，自动熄火');
    this.postLockPowerTimer = setTimeout((): void => {
      this.postLockPowerTimer = null;
      this.runPostLockPowerCheck().catch((e: Error): void => {
        Logger.add('[熄火兜底] 检查异常：' + e.message);
      });
    }, delay) as unknown as number;
  }

  private cancelPostLockPowerCheck(): void {
    if (this.postLockPowerTimer !== null) {
      clearTimeout(this.postLockPowerTimer);
      this.postLockPowerTimer = null;
    }
    this.postLockAt = 0;
  }

  /** 兜底检查：三重豁免（蓝牙连着 / 期间又解锁过 / 车况取不到）+ 已熄火跳过。 */
  private async runPostLockPowerCheck(): Promise<void> {
    const lockAt: number = this.postLockAt;
    this.postLockAt = 0;
    // 豁免①：蓝牙还连着 = 人没走远，别替他熄火
    if (this.gatt.isConnected()) {
      Logger.add('[熄火兜底] 蓝牙仍连接（人在车边）→ 不执行熄火');
      return;
    }
    // 豁免②：这中间解锁过 = 人回来了
    if (this.lastUnlockOkAt > lockAt) {
      Logger.add('[熄火兜底] 锁车后 ' + Math.floor((this.lastUnlockOkAt - lockAt) / 1000) +
        's 又解锁过（人已回来）→ 不执行熄火');
      return;
    }
    // 现场取一份车况再判——不能用 N 分钟前的缓存（那时车肯定还启动着，必误发）
    let s: CarStatus | null = null;
    try {
      s = await this.cloud.status();
    } catch (e) {
      s = null;
    }
    if (s === null || !statusValid(s)) {
      Logger.add('[熄火兜底] 车况取不到（车机休眠/云端不可用）→ 无法确认是否启动，不执行熄火');
      return;
    }
    if (s.engineOn !== YES) {
      Logger.add('[熄火兜底] 车况显示已熄火（powerGear=' + s.powerGear + '）→ 无需熄火');
      return;
    }
    Logger.add('[熄火兜底] 蓝牙已断 + 车辆仍在启动（powerGear=' + s.powerGear +
      '）→ 执行一键熄火');
    const r = await this.cloud.execute('stall', undefined, false);
    Logger.add('[熄火兜底] 熄火' + (r.ok ? ' ✓ ' : ' ✗ ') + r.detail);
    // 补熄火是「自动兜底」，进台账便于事后复盘（用户可能在操作日志里追问为什么熄火了）
    CmdLogStore.add({
      ts: Date.now(),
      action: 'stall',
      label: commandLabel('stall'),
      trigger: '自动·锁后兜底',
      channel: '云端',
      ok: r.ok,
      detail: r.detail,
      costMs: 0,
    });
  }

  /**
   * 抓一份「下发前」的车况基线。   *
   * ⚠ 这里**不能**用 refreshStatus()：它会把 AppState / 通知 / 台账一起刷一遍，
   *   而基线只是给回执做对照的中间数据，抓不到就算了（返回 null，
   *   回执退化成"只看终态"，绝不为拿基线去制造额外的云端请求风暴）。
   */
  private async grabBaseline(): Promise<CarStatus | null> {
    try {
      const s: CarStatus | null = await this.cloud.status();
      return s;
    } catch (e) {
      Logger.add('[回执] 基线车况抓取失败（回执将只看终态）：' + (e as Error).message);
      return null;
    }
  }

  /**
   * 回执核对时拉一次车况（只取数据，不推 UI —— UI 由 refreshStatus 统一推）。
   *
   * ★ v36（方案 A）：失败时**改为上抛**，让 CmdReceipt 拿到失败原因。
   *   旧写法 `catch { return null }` 把失败原因丢在半路，回执只能笼统说
   *   "车机休眠/离线" —— 20:59 实测云端连续 3 次 code=224，回执却报
   *   "可能休眠/离线"，是**撒谎**：车没休眠，是比亚迪云限流，我们看不见车身数据。
   *
   *   注意 CloudController.statusInternal 内部已try/catch 并把失败原因写进
   *   statusHint（其中含 code=224 原文），所以这里读statusHint 作为归因，
   *   而不是指望异常能冒到上层。
   */
  private async fetchStatusForReceipt(): Promise<CarStatus | null> {
    // ★ 2026-10-17 真机修复（"熄火失败/解锁未确认"的真正原因之一）：
    //   回执核对要看的是**下发之后**的真实车况，而 statusInternal(false) 严守
    //   5 分钟节流 —— 11:23 熄火实录：9 次核对全部命中
    //   「后台车况轮询被节流（36s < 300s）→ 直接返回上次结果」，
    //   取到的是同一份缓存 ⇒ 「9 次核对值与基线恒等（数据疑似未刷新）」⇒ 降级 unconfirmed。
    //   用户看到的就是"指令发了但车没反应"。这里强制绕过节流（与限流探针同一机制），
    //   让每次核对都真的打到云端；若撞 224，CmdReceipt 会自动切拉稀节奏并延长窗口。
    //
    //   ★ 但限流是账号级的：一旦撞到 224 就**停止绕过**（后续吃缓存），
    //     避免 9 次核对把风控窗口越拉越长（11:26 实测：连续核对直接把 realtime 打成 224）。
    if (!this.receiptThrottled) {
      CloudController.bypassThrottle = true;
    }
    const s: CarStatus | null = await this.cloud.status();
    if (s === null) {
      // 把这次失败的真实原因（可能是 code=224 限流、也可能是车机休眠/未登录）
      // 抛给回执层，由它决定文案，不再一律说成"休眠/离线"。
      const hint: string = this.cloud.lastStatusHint();
      // 任何一次取数失败都停止绕过：限流期继续真打只会把风控窗口越拉越长
      // （statusHint 里未必带 "224" 字样，224 只出现在 CloudController 自己的日志里）
      this.receiptThrottled = true;
      Logger.add('[回执] 车况取数失败 → 本轮后续核对改为读缓存（不再放大风控）：' +
        (hint.length > 0 ? hint : '云端未返回车况数据'));
      throw new Error(hint.length > 0 ? hint : '云端未返回车况数据');
    }
    return s;
  }

  // ── ★ v46 后台补核：云端控车未确认 → 延迟 2/5 分钟两次静默补查 ──────────

  private recheckTimers: number[] = [];
  private recheckEntryTs: number = 0;
  private recheckAction: string = '';

  /**
   * 云端控车回执为「未确认」（224 限流等）时安排补核。
   *
   * 时机依据（2026-10-09 实测）：控车触发的云端风控脉冲约 100 秒，之后车况接口
   * 自动恢复（22:16/22:18/22:21/22:24 每 2-3 分钟一次成功解析）→
   * 2 分钟首查 + 5 分钟复查，两次大概率能命中恢复窗口。
   *
   * 防串台：补核回调先比对台账最后一条的 ts —— 若期间用户又发了新指令
   * （台账长了新记录），放弃本次补核，绝不把补核结果写到新指令的记录上。
   */
  private scheduleCloudRecheck(action: CarAction): void {
    // 新指令到来 → 取消上一轮未触发的补核定时器
    for (const t of this.recheckTimers) {
      clearTimeout(t);
    }
    this.recheckTimers = [];
    const exp = expectedFieldOf(action);
    if (exp === null) {
      return; // 瞬时动作（闪灯/寻车）无字段可核
    }
    this.recheckAction = action;
    this.recheckEntryTs = CmdLogStore.lastTs();
    const delays: number[] = [2 * 60 * 1000, 5 * 60 * 1000];
    for (let i = 0; i < delays.length; i++) {
      const round: number = i + 1;
      const t: number = setTimeout(() => {
        this.cloudRecheckOnce(round, exp.field, exp.want, exp.desc);
      }, delays[i]);
      this.recheckTimers.push(t);
    }
    Logger.add('[补核] 已安排后台补核（' + (delays[0] / 60000) + ' 分钟 / ' +
      (delays[1] / 60000) + ' 分钟各一次，指令=' + action + '）');
  }

  /** 单轮补核：拉一次车况，核对目标字段；命中 → 台账就地修正 + 更新首页回执。 */
  private async cloudRecheckOnce(round: number, field: string, want: number, desc: string): Promise<void> {
    // 防串台：期间用户又发了新指令 → 放弃
    if (CmdLogStore.lastTs() !== this.recheckEntryTs) {
      Logger.add('[补核] 第 ' + round + ' 轮跳过（期间有新指令，避免写错台账）');
      return;
    }
    let s: CarStatus | null = null;
    try {
      s = await this.fetchStatusForReceipt();
    } catch (e) {
      Logger.add('[补核] 第 ' + round + ' 轮取车况失败：' + (e as Error).message);
    }
    if (s === null) {
      if (round === 1) {
        Logger.add('[补核] 第 1 轮未取到 → 第 2 轮（5 分钟后）继续');
      } else {
        Logger.add('[补核] 两轮均未取到（云端持续限流）→ 可手动点「刷新车况」补看结果');
      }
      return;
    }
    const v: number = field === 'locked' ? s.locked
      : field === 'windowClosed' ? s.windowClosed
      : field === 'trunkClosed' ? s.trunkClosed
      : field === 'acOn' ? s.acOn
      : field === 'engineOn' ? s.engineOn : -2;
    if (v !== want) {
      if (round === 1) {
        Logger.add('[补核] 第 1 轮核对不符（' + desc + ' 未达成）→ 第 2 轮（5 分钟后）继续');
      } else {
        Logger.add('[补核] 两轮核对均不符 → 指令可能未生效，请实车确认');
        AppState.lastReceipt = '⚠ 补核未通过：' + desc + '未达成，请实车确认';
        this.pushState();
      }
      return;
    }
    // ★ 命中：台账就地修正 + 首页回执更新 + 提示音
    const detail = '已下发 · 后台补核成功：车身反馈：' + desc + '（约 ' +
      (round === 1 ? '2' : '5') + ' 分钟后核对）';
    Logger.add('[补核] ★ 第 ' + round + ' 轮命中：' + desc + ' → 台账已修正');
    CmdLogStore.patchLast(detail, true, 0);
    AppState.lastReceipt = desc + '（后台补核确认）';
    if (Preferences.soundEnabled()) {
      // ★ 1.75：补核只服务于锁车复核 → 播官方锁车音
      SoundPlayer.forAction('lock');
    }
    this.pushState();
    this.refreshNotification();
  }

  private beginAction(): void { this.actionBusy = true; }
  private endAction(): void {
    this.actionBusy = false;
    // 占用期的「没扫到」不是信号变弱的证据，不能算进走远判定
  }

  // ───────────────── 锁后云端复核 + 持续告警（对应安卓 3.14.130）─────────────────

  private scheduleLockVerify(): void {
    if (this.lockVerifyTimer !== null) { clearTimeout(this.lockVerifyTimer); this.lockVerifyTimer = null; }
    let step = 0;
    let lastExplicitNo = false; // ★ v56：只有最后一档明确 NO 才告警
    const fire = (): void => {
      // ★ 2026-10-19（对齐上游 v60.1）：守护已停 → 复核链到此为止。
      //   teardown 清不掉「在途回执回调里重排的下一档」，不加这道门会出现：
      //   用户手动停了守护，几分钟后仍弹「⚠ 车没锁上」并响铃。
      if (!this.isRunning) {
        Logger.add('锁后校验：守护已停 → 中止复核链（不再告警）');
        return;
      }
      if (step >= LOCK_VERIFY_STEPS_MS.length) {
        if (lastExplicitNo) {
          Logger.add('锁后校验：最后一档云端仍明确未锁 → 告警');
          this.startLockAlarm();
        } else {
          //   取不到车况（null）≠ 没锁（车机可能休眠/上报滞后）——旧代码全 null
          //   也告警，12:44 实测车机离线被误报；云端滞后也是 19:28 误报帮凶。
          Logger.add('锁后校验：全部档位走完仍未取得「未锁」的明确证据 → 不告警');
        }
        return;
      }
      const wait: number = LOCK_VERIFY_STEPS_MS[step];
      step++;
      this.lockVerifyTimer = setTimeout(() => {
        // 等待期间守护可能已被停止 → 连这一档云端查询也不必再打。
        if (!this.isRunning) {
          Logger.add('锁后校验：等待期间守护已停 → 不再查询');
          return;
        }
        this.queryLockedFromCloud().then((locked) => {
          if (locked === null) {
            // 车况取不到 ≠ 没锁（车机可能休眠）。继续下一档，别急着告警。
            lastExplicitNo = false;
            Logger.add('锁后校验：车况取不到（车机可能离线）→ 继续下一档');
            fire();
            return;
          }
          if (locked) {
            Logger.add('锁后校验：车已锁 ✓（第 ' + step + ' 档，' + wait + 'ms）');
            this.stopLockAlarm();
            return;
          }
          lastExplicitNo = true;
          Logger.add('锁后校验：第 ' + step + ' 档云端明确未锁 → 继续下一档确认');
          fire();
        });
      }, wait) as unknown as number;
    };
    fire();
  }

  /** 锁后复核：真的去云端查一次车况（查不到返回 null，不能当成"没锁"）。 */
  private async queryLockedFromCloud(): Promise<boolean | null> {
    const s: CarStatus | null = await this.cloud.status();
    if (s === null) return null;
    AppState.updateCarStatus(s);
    if (s.locked === YES) return true;
    if (s.locked === NO) return false;
    return null; // 车况没带锁状态 → 未知，不告警
  }

  private startLockAlarm(): void {
    // ★ 2026-10-19（对齐上游 v60.1）：守护已停不再响铃/发告警。
    //   回执与复核都是异步的，落定时守护可能已被用户停止 —— 那种情况下
    //   再弹「车没锁上」纯属打扰（而且用户已经主动放弃自动守护了）。
    if (!this.isRunning) {
      Logger.add('告警：守护已停 → 不发告警（避免停用后仍然响铃）');
      return;
    }
    // ★ 2.05：通知交给 AlarmCenter（固定 id + "停止告警"按钮 + 状态落盘）。
    //   2.04 这里是一条裸通知：没有按钮、没有状态，进程被杀就丢。
    if (this.ctx !== null) {
      AlarmCenter.raise(this.ctx, 'lock_failed', '⚠ 车没锁上',
        '云端复核发现车辆仍未上锁，请检查车门/后备箱后重试。')
        .catch((e: Error) => Logger.add('[报警] 锁车失败报警失败：' + e.message));
    }
    // 循环告警音（设置里「锁车失败告警音」关闭则只留通知）
    if (!Preferences.lockAlarmSoundEnabled() || !Preferences.soundEnabled()) {
      Logger.add('告警：提示音已关闭，仅保留通知');
      return;
    }
    if (this.alarmTimer !== null) { clearInterval(this.alarmTimer); }
    this.alarming = true;
    this.alarmTimer = setInterval(() => {
      SoundPlayer.beep(2);
    }, ALARM_RING_GAP_MS) as unknown as number;
    SoundPlayer.beep(2);
    // ★ v56：自熄——最多响 2 分钟自动停声（通知保留供查看），防云端滞后期间无限响。
    if (this.alarmStopTimer !== null) { clearTimeout(this.alarmStopTimer); }
    this.alarmStopTimer = setTimeout(() => {
      Logger.add('[告警] 已响 2 分钟 → 声音自熄（通知保留）');
      if (this.alarmTimer !== null) { clearInterval(this.alarmTimer); this.alarmTimer = null; }
      this.alarming = false;
    }, ALARM_MAX_MS) as unknown as number;
    Logger.add('告警：开始循环发声，锁上车或手动停止后自动停');
  }

  private stopLockAlarm(): void {
    if (this.alarmTimer !== null) { clearInterval(this.alarmTimer); this.alarmTimer = null; }
    if (this.alarmStopTimer !== null) { clearTimeout(this.alarmStopTimer); this.alarmStopTimer = null; }
    if (this.alarming) {
      this.alarming = false;
      Logger.add('告警已停止');
    }
    // 2.05：状态与通知都归 AlarmCenter 管，避免两处各自 cancel 后状态残留。
    AlarmCenter.ack(this.ctx !== null ? this.ctx : undefined)
      .catch((e: Error) => Logger.add('[报警] 停止失败：' + e.message));
  }

  /** 供 UI 一键停止告警。 */
  stopAlarmByUser(): void {
    this.stopLockAlarm();
    Logger.add('已手动停止告警');
  }

  // ───────────────── 持久通知（等效安卓前台服务通知）─────────────────

  /**
   * ★ v52.1 控车结果通知（用户要求：日志风格，标题带时间戳）。
   * 标题格式：[HH:mm:ss] 解锁 ✓ 成功；正文：通道 · 结果 · 触发源。
   * 循环 5 个 id，保留最近 5 条；失败默认不可清除需注意——这里允许清除，
   * 真正"不可清除"的是长时任务系统通知（由 cancel 监听自动补申请实现等效）。
   */
  /** v54.9：页面回执卡时间戳前缀（与 notifyResult 同款格式）。 */
  private stamp(line: string): string {
    return '[' + fmtTime(Date.now()) + '] ' + line;
  }

  /**
   * ★ v53：单调 id，不再取模循环（旧实现 5 条后覆盖，且异步回执会让顺序错乱）。
   */
  private notifyResult(ok: boolean, title: string, text: string): void {
    try {
      const id: number = RESULT_NOTIFICATION_ID_BASE +
        Math.min(resultNotifySeq, RESULT_NOTIFICATION_ID_MAX - RESULT_NOTIFICATION_ID_BASE);
      resultNotifySeq++;
      const req = {
        id: id,
        slotType: notification.SlotType.SERVICE_INFORMATION,
        content: {
          contentType: notification.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: '[' + fmtTime(Date.now()) + '] ' + title,
            text: text,
          },
        },
      };
      // ★ v57l publish 是 Promise，未授权被拒时异常在异步里——必须 catch 落日志
      notificationManager.publish(req)
        .catch((e: BusinessError) => Logger.add('结果通知发布失败：code=' + e.code + ' ' + e.message));
    } catch (e) {
      Logger.add('结果通知发布失败：' + (e as Error).message);
    }
  }

  private notificationText(): string {
    const mac = Preferences.bleTargetMac();
    if (mac.length === 0) return this.engine.proximity + ' · 未绑定车机';
    const avg = this.engine.lastRssiAvg;
    const cur = !Number.isNaN(avg) ? avg : (this.engine.lastRssi >= ProximityConfig.RSSI_VALID_MIN ? this.engine.lastRssi : null);
    // ★ v57m 信号量化成 5dB 一档：RSSI 实时 ±1 波动不再触发文本变化（配合发布去重）
    const sig = cur !== null
      ? this.engine.proximity + ' · 信号 ' + Math.round(cur / 5) * 5 + ' dBm'
      : this.engine.proximity + ' · 等待车机';
    // 有车况就顺带带一句（电量/锁态），锁屏一眼能看全
    if (statusValid(AppState.carStatus)) {
      return sig + ' · ' + statusBrief(AppState.carStatus) + ' · 守护中';
    }
    return sig + ' · 守护中';
  }

  /** ★ v57m 上次已发布的持久通知文本——内容没变就跳过 publish（频繁重发会震一下/闪横幅）。 */
  private lastPersistText: string = '';

  /**
   * ★ v57n 自建持久通知停用：CAR_KEY 子模式的长时任务已由**系统**渲染并托管常驻通知
   *   （SUBMODE_CAR_KEY_NORMAL_NOTIFICATION，滑掉会触发 continuousTaskCancel 自动补申请），
   *   自建那条（信号/锁态/守护中）纯属重复，且是频繁闪烁的来源。
   *   保留：系统长时任务通知 + 控车结果通知 + 锁车失败告警通知。
   */
  private publishPersistentNotification(alarmOnly: boolean): void {
    // ★ v57n 全量停用：常驻状态展示交给系统长时任务通知（CAR_KEY 子模式托管）。
    //   alarmOnly 参数历史上未被使用过（告警走独立的 ⚠ 通知），一并作废。
    return;
  }

  private refreshNotification(): void {
    this.publishPersistentNotification(false);
  }
}

export const BleDaemon = new BleDaemonImpl();

/** 等待（ms）。只在需要给云端一次异步重登留时间时用。 */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}
