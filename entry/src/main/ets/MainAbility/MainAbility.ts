import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { rpc } from '@kit.IPCKit';
import { notificationManager } from '@kit.NotificationKit';
import { ConfigurationConstant } from '@kit.AbilityKit';
import { BleDaemon } from '../service/BleDaemon';
import { fireNotifyPermRecheck } from '../common/AppState';
import { Preferences } from '../common/Preferences';
import { SoundPlayer } from '../common/SoundPlayer';
import { WbskSelfTest } from '../common/WbskSelfTest';
import { WatchSelfTest } from '../common/WatchSelfTest';
import { Theme } from '../common/Theme';
import { SystemBars } from '../common/SystemBars';
import { AppState } from '../common/AppState';
import { CarAction } from '../controller/CarCommands';
import { Logger } from '../common/Logger';
import { AdvParams } from '../proximity/AdvParams';
import { ScopeRecorder } from '../proximity/ScopeRecorder';
import { WatchSessLog } from '../common/WatchSessLog';
// ★ 2.05：报警中心（通知"停止告警"按钮 → 本 Ability 的 alarmAck 参数）
import { AlarmCenter } from '../service/AlarmCenter';
import { CrashGuard } from '../common/CrashGuard';

/**
 * 主 Ability。
 * - 启动即拉起后台守护 BleDaemon（长时任务 + 持久通知，等效安卓前台服务）。
 * - 守护是否真正扫描，由 BleDaemon 内部按权限 / 钥匙就绪状态自行决定。
 */
const TAG = 'MainAbility';

/** Callee 回调必须返回至少一个 Parcelable（否则执行失败），这是最小空实现。 */
class EmptyParcelable implements rpc.Parcelable {
  marshalling(): boolean { return true; }
  unmarshalling(): boolean { return true; }
}

export default class MainAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(0x0000, TAG, '%{public}s', 'MainAbility onCreate');
    Preferences.init(this.context);
    // ★ 2.05：崩溃/冻屏/主线程卡顿观测（必须在任何业务初始化之前装好）
    CrashGuard.init(this.context);
    // ★ 2.05：启动次数落盘（保活体检用；进程被杀也能累计）
    try {
      const n: number = Preferences.getInt('keepalive_launch_n', 0) + 1;
      Preferences.put('keepalive_launch_n', n)
        .catch((e: Error) => Logger.add('[保活统计] 写启动次数失败：' + e.message));
    } catch (e) {
      Logger.add('[保活统计] 启动计数异常：' + (e as Error).message);
    }
    // ★ 2026-10-17：把「波形采样调整」落盘的参数应用到引擎常量（必须在守护起扫之前）
    try { AdvParams.apply(); } catch (e0) { Logger.add('[采样参数] 应用失败：' + (e0 as Error).message); }
    // ★ 2026-10-17：示波器波形历史记录器（冷启恢复上次的波形，对齐安卓 scopeLoad）
    try { ScopeRecorder.init(this.context.filesDir); } catch (e1) { Logger.add('[波形] 初始化失败：' + (e1 as Error).message); }
    // ★ 2026-10-24：扫码会话生死事件落盘（掉线复盘用，见 WatchSessLog）
    WatchSessLog.init(this.context);
    // 告诉主题系统系统当前是深色还是浅色（供「跟随系统」用）
    this.syncSystemColorMode();
    WbskSelfTest.run();
    WatchSelfTest.run(this.context);
    BleDaemon.init(this.context);
    // ★ 2026-10-25：App 启动即注册 WorkScheduler 自愈 work（不再依赖长时任务申请成功）。
    //   兜底与守护状态解耦——即使守护从未启动/首次申请失败，进程死后也有 20 分钟周期判活通道；
    //   守护未运行时扩展读心跳 running=0 秒退，不会误打扰。
    BleDaemon.registerSelfHealWork();
    // ★ v57l 通知授权：控车结果通知此前从未申请过授权，publish 异步被拒且静默
    //   （下拉通知栏一直没有记录的根因）。启动时申请一次；已授权/用户拒绝都静默。
    notificationManager.requestEnableNotification(this.context)
      .then(() => Logger.add('[通知] 授权就绪'))
      .catch((e: BusinessError) => {
        Logger.add('[通知] 授权未开（code=' + e.code + '）——结果通知将不入栏，可在系统设置里开启');
      });
    // ★ v54 卡片 router 降级：冷启动带 autoCmd（卡片按钮点击）时补执行
    this.handleCardCmd(want);
    // ★ 2.05：恢复上次未处理的报警状态；若本次是"停止告警"按钮拉起，则直接确认
    AlarmCenter.init(this.context);
    this.handleAlarmAck(want);
    // ★ v57 卡片 call 后台调用：不进 App 执行控车/刷新（WidgetCard.ets send()）
    this.registerCardCallee();
  }

  /**
   * ★ v57 卡片 call 通道注册。
   *   卡片 postCardAction({action:'call'}) → 后台拉起本 Ability（不弹界面）→
   *   params.method 命中此处 → params.message 为指令串（refresh/unlock/lock/trunk/acOn）。
   *   执行体复用 BleDaemon（蓝牙优先、云端兜底），结果走 notifyResult 通知 + 卡片 updateForm。
   *   权限：call 要求应用持有 ohos.permission.KEEP_BACKGROUND_RUNNING（已在 module.json5 声明）。
   */
  private registerCardCallee(): void {
    try {
      this.callee.on('onCardCmd', (data: rpc.MessageSequence): rpc.Parcelable => {
        let cmd = '';
        try {
          // ★ 真机实测（v57）：readString 读到的是完整 JSON（{"method":..,"message":..}），需解析出 message
          const raw = data.readString();
          try {
            const obj = JSON.parse(raw) as Record<string, string>;
            cmd = (typeof obj.message === 'string') ? obj.message : raw;
          } catch (e) {
            cmd = raw;
          }
        } catch (e) {
          Logger.add('[卡片] call 读参失败：' + (e as Error).message);
        }
        Logger.add('[卡片] call 后台指令 ' + cmd);
        this.execCardCmd(cmd);
        return new EmptyParcelable();
      });
      Logger.add('[卡片] call 通道已注册（onCardCmd）');
    } catch (e) {
      Logger.add('[卡片] call 通道注册失败：' + (e as Error).message);
    }
  }

  /** call 指令执行体（与 router 降级路径共用）。 */
  private execCardCmd(cmd: string): void {
    BleDaemon.ensureStarted();
    if (cmd === 'refresh') {
      BleDaemon.refreshStatus(true).catch((e: Error) => {
        Logger.add('[卡片] 刷新失败：' + e.message);
      });
    } else if (cmd === 'unlock' || cmd === 'lock' || cmd === 'trunk' || cmd === 'find') {
      // ★ v57i 卡片第 4 按钮 acOff→find（0x0c 实测无效弃用；寻车 0x0a 已标定）
      BleDaemon.manualControl(cmd as CarAction);
    } else {
      Logger.add('[卡片] 未知指令：' + cmd);
    }
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(0x0000, TAG, '%{public}s', 'onNewWant');
    // ★ v54 卡片 router 降级：热启动带 autoCmd 时补执行
    this.handleCardCmd(want);
    // ★ 2.05：通知栏「停止告警」按钮 → 清报警状态 + 撤通知
    this.handleAlarmAck(want);
  }

  /**
   * ★ 2.05：处理报警通知的"停止告警"按钮。
   * 按钮的 wantAgent 带 parameters.alarmAck='1'，冷/热启动都会走到这里。
   */
  private handleAlarmAck(want: Want): void {
    try {
      const p: Record<string, Object> | undefined = want.parameters;
      if (p === undefined) {
        return;
      }
      const v: Object | undefined = p['alarmAck'];
      if (v !== undefined && String(v) === '1') {
        AlarmCenter.ack(this.context)
          .catch((e: Error) => Logger.add('[报警] 通知按钮停止失败：' + e.message));
      }
    } catch (e) {
      Logger.add('[报警] 解析 want 失败：' + (e as Error).message);
    }
  }

  /**
   * 同步系统深浅色到主题系统。
   * ⚠ COLOR_MODE_NOT_SET(0) **不代表深色**，只有 COLOR_MODE_DARK 才是深色；
   *   判反了会在系统浅色下解析出一整套深色令牌。
   */
  private syncSystemColorMode(): void {
    try {
      const c = this.context.config.colorMode;
      Theme.setSystemDark(c !== ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT);
    } catch (e) {
      Theme.setSystemDark(true);   // 拿不到就按深色（与安卓默认一致）
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    this.syncSystemColorMode();
    // ★ v64：主界面 = APK 原版 Web 前端（pages/Index，全屏），原生层作能力后台/协议执行者。
    //   BleDaemon 已在 onCreate init（长时任务 + 持久通知 + 卡片 call 通道），Web 桥转发真实协议。
    //   系统栏配色必须在 loadContent **之后**绑定：页面起来后，Theme 的订阅者才能第一时间刷到系统栏。
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(0x0000, TAG, 'loadContent failed: %{public}s', JSON.stringify(err));
        return;
      }
      // 导航栏底色刷成页面底色 —— 深色主题下底部不再是一条白带
      windowStage.getMainWindow((wErr: BusinessError, mainWin: window.Window) => {
        if (wErr.code) {
          hilog.error(0x0000, TAG, 'getMainWindow failed: %{public}s', JSON.stringify(wErr));
          return;
        }
        SystemBars.attach(mainWin);
        // 让内容铺满整屏（深色 Web 界面铺到导航条后面，底部不残留浅色带）
        mainWin.setWindowLayoutFullScreen(true).catch((e: Error) => {
          hilog.error(0x0000, TAG, 'setWindowLayoutFullScreen failed: %{public}s', e.message);
        });
      });
    });
  }

  onForeground(): void {
    hilog.info(0x0000, TAG, '%{public}s', 'onForeground');
    // ★ v53 夜间省电：记录前台态（GattProbe 夜间节流在前台时跳过）
    AppState.appForeground = true;
    // 按设置决定是否自动起守护（设置页「进 App 自动启动守护」）
    BleDaemon.autoStartIfEnabled();
    // ★ 1.86（被杀后台排查·方案A）：回前台复查通知授权 —— 用户可能去系统设置
    //   开了通知，回来即自动撤掉 H5 顶栏引导条（AppState 钩子中转，桥未就绪时静默）。
    fireNotifyPermRecheck();
    // ★ 1.74：回前台重新武装扫描预热窗 + 清零建链退避（切前后台是系统掐扫描的高发点）
    BleDaemon.onAppForeground();
    // ★ 2026-10-17（用户：「车辆卡片四个状态胶囊与云端同步慢」）：
    //   回前台把车况轮询加速到 15s（后台恢复用户设置/夜间窗）
    // ★ 2026-10-18：改为「延迟 1.5s 合并重建」——系统切前后台会连抛多次回调，
    //   立刻重建会让 15s/900s 反复交替、白丢一拍（真机日志 23:12 已复现）。
    BleDaemon.scheduleStatusPollingRestart();
    // ★ 1.90 功能②：后台且蓝牙未连接时轮询已停，「打开 App 才刷新」的
    //   即时体感靠这一拍（快档定时器由上面 scheduleStatusPollingRestart 重建）
    BleDaemon.refreshStatusOnForeground();
  }

  /**
   * ★ v54 卡片降级路径：若 message 后台动作在真机上不生效，
   *   卡片按钮会走 router 进 App 并带 autoCmd 参数，这里补执行。
   *   正常路径（message → EntryFormAbility.onFormEvent）优先，两者互不冲突。
   */
  private handleCardCmd(want: Want): void {
    const cmd: string = ((want.parameters?.autoCmd ?? '') as string).trim();
    if (cmd.length === 0) return;
    Logger.add('[卡片] router 降级 autoCmd=' + cmd);
    this.execCardCmd(cmd);
  }

  onBackground(): void {
    hilog.info(0x0000, TAG, '%{public}s', 'onBackground');
    // ★ v53 夜间省电：记录前台态
    AppState.appForeground = false;
    // ★ 2026-10-17：退后台把车况轮询放回用户设置/夜间窗间隔（前台才是 15s 快档）
    // ★ 2026-10-18：同样走延迟合并重建（见 onForeground 注释）
    BleDaemon.scheduleStatusPollingRestart();
    // ★ 2026-10-17（H5 波形采样调整 keepalive.screenScan「息屏保活」）：
    //   开（默认）= 退后台/息屏后仍靠长时任务持续扫描与判定（走近解锁/离开锁车照常）；
    //   关 = 省电优先 —— 退后台即停守护（扫描/连接/判定全停），回前台由
    //        autoStartIfEnabled 自动拉起。关掉后**后台不会有任何自动控车**，
    //        对应安卓该项的语义「省电，但息屏一段时间后判定会失效」。
    if (!AdvParams.screenKeepAlive()) {
      Logger.add('[保活] 息屏保活已关闭 → 退后台停守护（省电，后台不再自动控车）');
      BleDaemon.stop();
    }
  }

  onDestroy(): void {
    hilog.info(0x0000, TAG, '%{public}s', 'onDestroy');
    BleDaemon.onAppDestroy();
    SoundPlayer.release();
  }
}
