import { Preferences } from './Preferences';
import { CarStatus, emptyStatus, UNKNOWN } from '../model/CarStatus';
import { Logger } from './Logger';
import { syncWidgets } from '../widget/WidgetBridge';
import { CarStateGate } from '../controller/CarStateGate';

/**
 * 全局可观察状态（对齐安卓 BleScanService 的 companion 状态 + stateListeners）。
 * UI 通过 addStateListener 订阅；守护每轮 pushState 推给所有监听者。
 */
export interface StateSnapshot {
  rssi: number;          // 连接态 RSSI（无效时 -100）
  rssiAvg: number;       // 去极值/中位平均（NaN → NaN）
  /**
   * ★ 2026-10-17：判定实际用的净化值（EMA 平滑值，对应安卓 bleState.rssiFilt / judged）。
   * 示波器「信号」格与「判定曲线」都读它 —— 缺了这个字段，蓝牙页信号永远 `--`、
   * 判定曲线是一条都不画。
   */
  rssiFilt: number;
  proximity: string;     // "安全区域" / "靠近" / "远离"
  handshakeVerified: boolean;
  keyReady: boolean;     // 钥匙是否就绪（云/蓝牙任一可用）
  scanHealth: string;    // 扫描健康描述
  linkError: string;     // 最近一次连接失败的原始错误（空=无失败）
  daemonRunning: boolean;
  // —— 本轮新增 ——
  carStatus: CarStatus;  // 车况（电量/门锁/窗…）
  lastCmd: string;       // 最近一次控车结果一行摘要
  channelHint: string;   // 当前控车通道说明（蓝牙/云端/未配置）
  vehModel: string;      // 车型名称（如「汉EV 2024款」）—— Hero 卡显示
  vehPlate: string;      // 车牌号
  // —— 车身回执 ——
  lastReceipt: string;   // 最近一次车身回执（空 = 还没核过）
}

type Listener = (s: StateSnapshot) => void;

class AppStateImpl {
  rssi: number = -100;
  rssiAvg: number = Number.NaN;
  rssiFilt: number = Number.NaN;
  proximity: string = '安全区域';
  handshakeVerified: boolean = false;
  keyReady: boolean = false;
  scanHealth: string = '尚未启动';
  linkError: string = '';
  daemonRunning: boolean = false;
  /** ★ v53 夜间省电：App 是否在前台（MainAbility onForeground/onBackground 维护）。
   *  前台时跳过夜间节流 —— 用户正看着 App 准备用车，不能让他等 60s。 */
  appForeground: boolean = false;
  carStatus: CarStatus = emptyStatus();
  lastCmd: string = '';
  channelHint: string = '未配置';
  vehModel: string = '';
  vehPlate: string = '';
  lastReceipt: string = '';
  /**
   * ★ 2026-10-23（对齐上游 3.15.50「后备箱开启拒绝锁车」防夹）：
   * 最近一次**观测到后备箱开启**的本地时刻（epoch ms，0=从未）。
   * 在 updateCarStatus（车况更新唯一入口）里统一记录 —— 云端轮询 / 实时查询 /
   * BLE 解析帧全都经过这里，任何一条路径看到 trunkClosed=NO 都会刷新。
   * 自动锁车在 ProximityConfig.TRUNK_OPEN_LOCK_BLOCK_MS（15 分钟）内据此拒绝执行；
   * 手动锁车不受限（用户明确点按视为知情）。
   * ⚠ 只采信车端测量时刻（dataTime）10 分钟内的帧：车机休眠时云端会重发
   *   停车前旧帧，旧帧里的后备箱状态不应把 15 分钟记忆「续命」。
   */
  lastTrunkOpenAt: number = 0;

  /**
   * ★ 2026-10-24（用户「车况详情中的车窗状态读取云端车辆车窗状态」）：
   * **云端最近一帧**的车窗状态（车况详情「车窗」行专用，不作控制依据）。
   *
   * 为什么要单独存一份：AppState.carStatus 是「最后写入者赢」——蓝牙帧（BleDaemon）
   * 会整帧覆盖云端帧，而蓝牙侧车窗只有聚合三态、还经常缺失 ⇒ 车窗行跟着蓝牙帧
   * 起伏（一会儿「--」一会儿「未全部关闭」）。云端有**逐扇** 0/1，是最准的来源。
   * 云端帧（source 含「云」/「中转」）经过 updateCarStatus 时在此留档；
   * 蓝牙帧不覆盖这份快照。
   */
  cloudWinClosed: number = UNKNOWN;
  cloudWinKnownN: number = -1;
  cloudWinOpenN: number = -1;

  private listeners: Listener[] = [];

  addListener(l: Listener): void {
    if (!this.listeners.includes(l)) this.listeners.push(l);
    // 立刻推一次当前态，避免 UI 空白
    l(this.snapshot());
  }

  removeListener(l: Listener): void {
    const i = this.listeners.indexOf(l);
    if (i >= 0) this.listeners.splice(i, 1);
  }

  push(): void {
    const snap = this.snapshot();
    for (const l of this.listeners) {
      // ★ 这里原来 `catch {}` 静默吞异常 —— UI 层监听器一旦抛错（比如 @State 赋值
      //   类型不匹配），车况就已经更新到AppState 了、界面却永远停在旧值，
      //   而日志里什么都看不到，正是「日志说已更新、界面还是 --」最难查的那种故障。
      //   现在把异常打进日志：状态推送失败必须可见。
      try {
        l(snap);
      } catch (e) {
        Logger.add('[状态] UI 监听器抛异常（界面可能不刷新）：' + (e as Error).message);
      }
    }
  }

  snapshot(): StateSnapshot {
    return {
      rssi: this.rssi,
      rssiAvg: this.rssiAvg,
      rssiFilt: this.rssiFilt,
      proximity: this.proximity,
      handshakeVerified: this.handshakeVerified,
      keyReady: this.keyReady,
      scanHealth: this.scanHealth,
      linkError: this.linkError,
      daemonRunning: this.daemonRunning,
      carStatus: this.carStatus,
      lastCmd: this.lastCmd,
      channelHint: this.channelHint,
      vehModel: this.vehModel,
      vehPlate: this.vehPlate,
      lastReceipt: this.lastReceipt,
    };
  }

  /**
   * ★ v50 车况更新的**唯一入口**（原先 3 处直接赋值 AppState.carStatus 已全部收敛到此）。
   * 赋值 + 推 UI + 同步服务卡片（车况落盘 & formProvider 推送，WidgetBridge 内静默容错）。
   */
  updateCarStatus(s: CarStatus): void {
    this.carStatus = s;
    // ★ 2.05：把每一帧车况喂给门控（云端 / 蓝牙 / 中转都走同一入口）。
    //   门控自己按 updateAt 去重（旧帧不覆盖新帧），这里不做判断。
    try {
      CarStateGate.record(s);
    } catch (e) {
      Logger.add('[门控] 记录车况失败：' + (e as Error).message);
    }
    // ★ 2026-10-23：后备箱开启长记忆（防夹）——任何更新路径看到开着的后备箱都记时刻。
    //   只采信 dataTime（车端测量时刻）10 分钟内的帧，防车机休眠旧帧把记忆续命。
    if (s.trunkClosed === 0) {
      const dtAgeSec: number = s.dataTime > 0 ? (Date.now() / 1000 - s.dataTime) : 0;
      if (dtAgeSec < 10 * 60) {
        this.lastTrunkOpenAt = Date.now();
      }
    }
    // ★ 2026-10-24：云端帧在此留档「云端车窗」快照（车况详情车窗行专用，见字段注释）。
    //   source 口径：'比亚迪云' / '比亚迪云(扫码)' / '自建中转' 都算云端；蓝牙帧不进来。
    if (s.source.indexOf('云') >= 0 || s.source.indexOf('中转') >= 0) {
      if (s.windowClosed !== UNKNOWN) this.cloudWinClosed = s.windowClosed;
      if (s.winKnownN >= 0) {
        this.cloudWinKnownN = s.winKnownN;
        this.cloudWinOpenN = s.winOpenN;
      }
    }
    this.vehModel = Preferences.vehModel();
    syncWidgets(s, this.vehModel, this.handshakeVerified);
    this.push();
  }

  /**
   * ★ 2026-10-17：车型/车牌单独同步（用户：「车机卡片中的 BYD 控车更新为云端的车辆名称」）。
   *
   * 为什么需要独立入口：车型来自**另一个接口**（车辆列表），且在车况解析之后才落盘。
   * 旧实现只在 updateCarStatus 里读一次 Preferences ⇒ 车型到达的时刻没有任何推送，
   * Hero 卡标题就一直停在上一次快照的「BYD 控车」，最长要等下一轮车况（2 分钟）才变。
   * 这里在车型落盘后立刻读盘并推一次，标题当秒更新。
   *
   * @return 是否发生变化（无变化不推，避免无意义重绘）
   */
  syncVehProfile(): boolean {
    const model: string = Preferences.vehModel();
    const plate: string = Preferences.vehPlate();
    if (model === this.vehModel && plate === this.vehPlate) {
      return false;
    }
    this.vehModel = model;
    this.vehPlate = plate;
    this.push();
    return true;
  }
}

export const AppState = new AppStateImpl();

// 便捷：从 Preferences 同步一次钥匙就绪（由守护更新）
export function refreshKeyReady(ready: boolean): void {
  AppState.keyReady = ready;
  AppState.push();
}

// ── ★ 1.86（被杀后台排查·方案A）通知授权复查钩子 ──
// .ts 文件禁止 import .ets 模块（ArkTS 规则），而通知授权推送在 CarNativeBridge.ets、
// 复查触发点在 MainAbility.ts —— 用这里的 .ts 中转钩子解耦：
// 桥 onAttached 注册 → 回前台 fire。
type SimpleFn = () => void;
let notifyPermRecheckHook: SimpleFn | null = null;

export function setNotifyPermRecheckHook(fn: SimpleFn | null): void {
  notifyPermRecheckHook = fn;
}

export function fireNotifyPermRecheck(): void {
  try {
    if (notifyPermRecheckHook !== null) {
      notifyPermRecheckHook();
    }
  } catch (e) {
    /* 复查失败不影响前台流程 */
  }
}

export { Preferences };
