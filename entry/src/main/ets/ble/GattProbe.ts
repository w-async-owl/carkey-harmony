import { ble } from '@kit.ConnectivityKit';
import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';
import { BleDownlink, BleDownlinkImpl } from './BleDownlink';
import { BleHandshakeProbe } from './BleHandshakeProbe';
import { DkAuth } from './DkAuth';
import { LegacyAuth, LegacyAuthImpl } from './LegacyAuth';
import { BydBleConstants } from './BydBleConstants';
import { ProximityConfig } from '../proximity/ProximityConfig';
import { AppState } from '../common/AppState';

/**
 * GATT 探针（忠实移植安卓 GattProbe）。
 *
 * 不"听车喊话"（扫广播），改成"跟车保持一通电话"（GATT 连接），
 * 用量到的信号强度当"离得多远"用。
 *
 * - 主动 connect + 每 500ms 读一次 RSSI（判定数据源）
 * - 心跳：每 6s 读一次 Device Name（ATT 读），让链路始终有包，破车机 24s 空闲断链
 * - 断连即 300ms 快重连
 * - 只读不写任何 BYD 私有特征：探针只量信号，绝不发认证/控车帧
 *
 * 对外读数（供 ProximityEngine 直接读）：isConnected / getLastConnRssi() / getLastAliveAt()。
 *
 * ⚠ API 26 要点（已按本机 SDK @ohos.bluetooth.ble.d.ts 核对，旧文档写法全部不成立）：
 *   - 没有模块级 ble.connect / getRssi / getDeviceService / readCharacteristicValue；
 *     必须先 ble.createGattClientDevice(mac) 拿到 GattClientDevice 对象再调方法。
 *   - RSSI 是 device.getRssiValue()（不是 getRssi）。
 *   - connect() 无参数；连接状态走 device.on('connectionStateChange')，
 *     状态字段是 .state（0 断开 / 1 连接中 / 2 已连接 / 3 断开中）。
 *   - 设备名心跳直接用 device.getDeviceName()，无需手工拼特征。
 */
const STATE_DISCONNECTED = 0;
const STATE_CONNECTED = 2;

export class GattProbe {
  private static readonly RSSI_POLL_MS = 500;
  private static readonly ALIVE_POLL_MS = 6000;
  private static readonly RECONNECT_MS = 600;
  private static readonly CONNECT_GIVEUP_MS = 5000;
  /**
   * ★ 1.90（真机实证 2026-10-30 10:15-10:26）：后台/暂停态建链放弃窗口。
   *
   * 病灶：长时任务 suspended / 进程被冻结时（主循环静默 17~32s），connect()
   * 发起后冻结，解冻第一拍墙钟一算「超过 5s」→ 放弃 + closeClient ——
   * **把系统层面正在建立的链亲手杀掉**，再重发起 → 再冻结 → 死循环。
   * 用户走到车边也永远连不上，通知栏一直挂「蓝牙钥匙已暂停」。
   * 证据：10:15-10:18 任务 active 时 gen=26-32 连续「5s 放弃」6 轮后第 7 轮
   * 建链成功 + DK 认证通过 —— 链路本身没问题，是放弃判定太激进
   * （车机休眠边缘建链本来就慢，10-20s 常见）。
   *
   * 取值：后台 30s（覆盖冻结解冻 + 车机慢连）；前台仍 5s（人站车边，失败要快速
   * 反馈给 UI，且前台不冻结、5s 判定是准的）。
   */
  private static readonly CONNECT_GIVEUP_BG_MS = 30 * 1000;
  private static readonly ALIVE_RETRY_MS = 1500;
  private static readonly ALIVE_RETRY_MAX = 2;
  private static readonly INVALID_RSSI = 100;
  /**
   * ★★ 1.97 远场待机（真机实证 2026-10-30 11:20-12:01）。
   *
   * 病灶：手机离车极远（RSSI -103~-105，不可通信）时，旧逻辑仍按「车就在旁边」
   *   死磕：每次扫到一帧极弱广播（noteCarNearby）就把退避清零 → 1.5s 后又发 connect
   *   → 5s 放弃 + closeClient → 再扫到一帧 → 再清零 …… 41 分钟 956 条失败日志。
   *   系统长时任务检测（TASK_DETECTION）因此每轮判「声明了蓝牙交互却没真正用」
   *   （isTransfer:0 reason:disconnect）→ SuspendContinuousTask → 通知卡片被摘除
   *   → 回前台再恢复，卡片反复消失（用户看到的就是「卡片频繁被杀」）。
   *
   * 修法：连续 FAR_HOLD_MS 低于 FAR_RSSI 判为「人车不在可通信距离」→ 进入远场待机：
   *   · 建链退避拉到 60s（不再 1.5s 一次）
   *   · 极弱广播**不再清零退避**（必须 ≥ NEAR_RESET_RSSI 才算「走近了」）
   *   · 扫描判死阈值放宽（BleScanner.setStallMs，见 BleDaemon.ensureScanAlive）
   *   · 建链放弃窗口按后台口径 30s（减少 closeClient 抖动）
   * 回升到 NEAR_RSSI 立刻退出远场、清零退避，走近解锁响应不受影响。
   */
  private static readonly FAR_RSSI = -95;
  private static readonly FAR_HOLD_MS = 3 * 60 * 1000;
  private static readonly NEAR_RSSI = -85;
  /** 广播/读数达到此强度才允许「清零退避、立即重连」（≈10m 内）。 */
  private static readonly NEAR_RESET_RSSI = -90;
  private static readonly FAR_BACKOFF_MS = 60 * 1000;
  /** 连续多久没连上就判远场（不依赖失败计数/广播帧，冻结态也可靠）。 */
  private static readonly FAR_NO_LINK_MS = 5 * 60 * 1000;
  /**
   * ★ 1.100：因信号回升退出远场后的「时间判据冷却期」。
   * 期内不被「连续 5 分钟未连上」重入远场（信号弱/连续失败两个入口仍然有效）。
   */
  private static readonly FAR_EXIT_COOLDOWN_MS = 5 * 60 * 1000;
  /** ★ 1.100：解冻/亮屏窗口清退避的最小间隔（防冻结抖动弹成建链风暴）。 */
  private static readonly WAKE_BUMP_MIN_MS = 2 * 60 * 1000;

  /**
   * ★★ 2.01 喂狗节拍（保卡片的对价，替代 1.60 的"无退避硬重试"）。
   *
   * 病灶（2026-10-30 12:33:25 / 12:34:11 hilog 实证）：
   *   系统 resource_schedule_service 的 TASK_DETECTION 每 ~60s 抽查一次
   *   「声明了 backgroundMode:5（蓝牙交互）的应用，这一分钟到底有没有在用蓝牙」，
   *   判据是**这个窗口内有没有属于本应用 uid 的 BLE 事件**（每次 connect 尝试会留下
   *   deregister→bt data transfer→register 三条账）。窗口内一条都没有 →
   *   `CheckNewTask fail` → `HandleDetectFailed: timer timeout, cancel continous task`
   *   → 长时任务通知卡片被摘除（用户看到的就是"卡片反复被杀"）。
   *
   *   而 1.74 的失败退避（上限 30s）+ 1.91 的后台建链超时 30s + 1.97 的远场 60s 退避
   *   三步叠加后，远离场景的实际尝试间隔变成 36~164s（日志实测），屡屡整窗空白。
   *   对照 1.60（群友稳定版）：无退避表，5s 一轮硬重试 ≈ 12 次/分钟 → 窗口永远有账，
   *   卡片从不被摘 —— 代价是日均 1.5 万次建链的射频消耗。
   *
   * 做法：后台 + 未连接 + 确实不在车边时，强制「每 DOG_FEED_MS（设置页可调，默认 30s）至少发起一次 connect」，
   *   且这次尝试只给 DOG_GIVEUP_MS 就放弃（不占满 60s 窗口，也不动失败档位上限），
   *   相当于给系统检测"喂一口狗粮"。
   *   · 人车可能在一起时不喂（lastNearAt 有近场证据 / 刚断开 2 分钟内 —— 保护车机休眠慢连）
   *   · 前台不喂（检测只在后台做，前台喂纯浪费）
   *   · 连上即退出喂狗（真连接本身就是最硬的"在用蓝牙"证据）
   */
  /** ★ 2.02：喂狗节拍间隔改由设置页决定（Preferences.dogFeedSec，默认 30s，可调 15~120s）。
   *  这里只留一个兜底值，防止 preferences 未初始化时算出 0 导致 250ms 一轮轰炸。 */
  private static readonly DOG_FEED_DEFAULT_SEC = 30;
  private static readonly DOG_GIVEUP_MS = 10 * 1000;
  /** 距最后一次连上超过这么久，才认为"确实连不上"、可以进喂狗模式。
   *  ★ 2.01 实测（13:05:57）：原来 2 分钟 → 切后台后头 2 分钟是裸奔，
   *    系统第一次抽查（60s 一拍）就落空。缩到 60s，把裸奔压到一个窗口内。 */
  private static readonly DOG_ARM_MS = 60 * 1000;
  /** 近场证据（≥ -90dBm 的读数/广播）在这么久内出现过，就不进喂狗模式。 */
  private static readonly DOG_NEAR_QUIET_MS = 60 * 1000;

  /** ★ v53 夜间省电：夜间窗内断连后重试间隔（白天仍 600ms 节拍，行为不变）。 */
  private static readonly NIGHT_RETRY_MS = 60000;
  /** ★ v53 夜间省电：连接态 RSSI 轮询放宽间隔（白天仍 500ms）。 */
  private static readonly RSSI_POLL_NIGHT_MS = 3000;
  /**
   * ★ 3.16.28「常连模式」：保持连接时 RSSI 轮询间隔。
   *
   * 常连模式下链路**故意不断**（受限机型靠广播扫不到车机，只能靠一条活链路），
   * 若仍按 500ms 轮询 RSSI，等于 24 小时每 2 秒一次 ATT 读，功耗与车机侧
   * 连接压力都不划算。放宽到 1.5s：判定轮询仍是 250ms（同一 RSSI 值重复使用），
   * 趋势/阈值判定的时间分辨率几乎不受影响（EMA 8s 窗，1.5s 采样仍够密）。
   */
  private static readonly RSSI_POLL_ALWAYS_MS = 1500;

  /**
   * ★ 1.74 耗电治理：建链失败退避表（ms）。
   *
   * 旧实现是「每 600ms 无条件发起一次 connect，5s 不成放弃，再立刻来一轮」——
   * 实测日均约 1.5 万次建链（车不在身边时全是白耗射频），车机侧也被反复打扰。
   * 现在按连续失败次数退避：600ms 的节拍只负责"看"，真正发 connect 由 nextAttemptAt 控制。
   *
   * ⚠ 刻意保留「真断连后第一拍立即重试」：人往车边走时链路刚断，快恢复比省电重要。
   * 车机广播一出现（noteCarNearby）也会把退避清零，不让人在车边干等。
   */
  private static backoffMs(streak: number): number {
    if (streak <= 1) return 1500;
    if (streak === 2) return 3000;
    if (streak === 3) return 6000;
    if (streak === 4) return 12000;
    return 30000;
  }

  private enabled = false;
  private connected = false;
  private mac = '';
  /** ★ v53 夜间窗内上一次发起建链的时刻（60s 节流；出夜间窗清零）。 */
  private lastNightAttemptAt = 0;

  /**
   * ★ 连接代次（generation）—— 本轮修复"重连风暴"的唯一关键。
   *
   * 现象：日志里 509 次「发起连接」只成功 79 次，且断开总是紧跟一次
   *   「发起连接」之后立刻又报「断开」。
   *
   * 根因：openClient() 第一步就是 closeClient()，而 closeClient() 里的
   *   disconnect() 是**异步**的，它触发的 `BLEConnectionStateChange(0)`
   *   回调会在**下一次 connect() 已经发出之后**才到达。onConnectionStateChange
   *   不认识这是"上一代连接的死信"，于是把刚建立的新连接又判成断开、
   *   再次排重连 —— 形成自激循环，车机侧看到的是每几百毫秒一次的
   *   建链/断链风暴，自然几乎连不上。
   *
   * 修法：每次建链自增 `gen`，回调闭包捕获自己那一代的gen；
   *   收到事件时若 gen !== 当前 gen，说明是上一代设备的死信，直接丢弃。
   */
  private gen = 0;
  /** ★ v35：蓝牙关闭（disabled）日志的去重时间戳——10s 内不重复报。 */
  private lastDisabledLogAt = 0;
  /** 上一次发起建链的时刻，0=当前无在途建链。用于给慢连接留出时间，避免重复 connect。 */
  private connectAt = 0;

  private lastAliveAt = 0;
  private lastConnRssi = GattProbe.INVALID_RSSI;
  /** ★ v52 上一次"无会话重试认证"的时刻（60s 去抖，防止认证一直被车机无视时打爆）。 */
  private lastNoSessAuthAt = 0;

  /** ★ 1.74：连续建链失败次数（连上即清零）—— 退避档位。 */
  private failStreak = 0;
  /** ★ 1.74：早于此刻不发 connect（0 = 立即可发）。 */
  private nextAttemptAt = 0;
  /** ★ 1.97 远场待机：是否已判定「人车不在可通信距离」。 */
  private farField = false;
  /** ★ 1.97：本段「弱信号」的起始时刻（0 = 当前不是弱信号段）。 */
  private weakSince = 0;
  /** ★ 1.98：最后一次成功连上的时刻（0 = 从未）—— 「连续 5 分钟连不上」判远场用。 */
  private lastConnOkAt = 0;
  /**
   * ★ 1.100：最近一次「因信号回升而退出远场」的时刻。
   *
   * 真机 2026-10-30 12:42:31~32 实证的缺陷：信号回升到 -85 退出远场后，
   * **下一秒**又被「连续 5 分钟未建立连接」的时间判据踢了回去（那判据只看
   * lastConnOkAt，不因信号回升复位）→ 退避立刻被打回 60s，走近的信号红利当场作废。
   * 现在：退出后 FAR_EXIT_COOLDOWN_MS 内不再被时间判据重入；
   * 「信号持续 3 分钟弱」与「连续 8 次失败」两个入口保留，不会漏判真远离。
   */
  private farExitAt = 0;
  /** ★ 1.100：解冻/亮屏窗口清退避的节流时刻（每 2 分钟最多一次）。 */
  private lastWakeBumpAt = 0;
  /** ★ 2.01：上一次真正发起 connect 的时刻（喂狗节拍的基准，任何路径发起都在 openClient 里更新）。 */
  private lastAttemptAt = 0;
  /** ★ 2.01：最后一次「近场证据」时刻（读数/广播 ≥ -90dBm）—— 近场不喂狗，保护慢连。 */
  private lastNearAt = 0;
  /** ★ 2.01：连续喂狗次数（日志节流）+ 上一次是否处于喂狗模式（模式切换时打一条）。 */
  private dogFeeds = 0;
  private dogModeOn = false;
  /** ★ 2.02：上一次打进日志的喂狗间隔（秒）—— 用户在设置页改节拍时补一条，避免"改了没生效"的错觉。 */
  private dogLoggedFeedSec = 0;
  /** ★ 1.74：RSSI 逐样本日志降噪 —— 上次落日志的时刻与值。 */
  private lastRssiLogAt = 0;
  private lastRssiLogged = GattProbe.INVALID_RSSI;
  private lastAliveLogged = true;

  private device: ble.GattClientDevice | null = null;
  /** 上行特征（42590002）—— 发版本帧/KA 帧用它。 */
  private sendChar: ble.BLECharacteristic | null = null;
  /** 下行特征（42590003）—— 车机所有回信走这里。 */
  private recvChar: ble.BLECharacteristic | null = null;

  private rssiTimer: number | null = null;
  private aliveTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private aliveRetry = 0;
  private serviceDiscovered = false;
  /** 服务表缓存：开抓取晚于建链时要靠它重新挑特征。 */
  private lastServices: Array<ble.GattService> = [];
  /** 下行监听是否已注册（防重复注册导致同帧被解析两次）。 */
  private rxSubscribed = false;
  /** ★ 2026-10-26（移植 B 方案）：本轮服务发现只自动重试订阅一次。 */
  private subRetried = false;
  /** ★ 2026-10-26：CCCD 是否已成功订阅（订阅重试判断用；断开/重连即复位）。 */
  private notifySubscribed = false;
  /** ★ 2026-10-26：订阅请求在途（防同一轮被 pickControlChars 与补订阅入口重复触发）。 */
  private notifyInFlight = false;
  /** 最近一次连接失败的原始错误（空串=无失败），供 UI 展示。 */
  private lastError: string = '';

  /** 幂等启动：被扫描回调高频调用也不重复初始化。 */
  ensureStarted(): void {
    if (this.enabled) return;
    this.start();
  }

  private start(): void {
    const m = Preferences.bleTargetMac();
    if (m.length === 0) {
      Logger.add('[GATT探针] 等待认车机（MAC 未知）— 车机被扫到后会自动开始');
      return;
    }
    this.mac = BydBleConstants.toConnectId(m);
    this.enabled = true;
    this.aliveRetry = 0;
    this.lastConnRssi = GattProbe.INVALID_RSSI;
    this.lastAliveAt = 0;
    // ★ 1.98：记「最后一次连上的时刻」——5 分钟一直连不上也算远场（见 reconnectLoop）
    this.lastConnOkAt = Date.now();
    Logger.add('[GATT探针] ▶ 启动｜车机=' + m + '｜主动连接＋心跳喂连＋断开自动重连');
    this.openClient();
    this.reconnectTimer = setInterval(this.reconnectLoop, GattProbe.RECONNECT_MS) as unknown as number;
  }

  stop(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.stopPoll();
    this.stopAlive();
    if (this.reconnectTimer !== null) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeClient();
    Logger.add('[GATT探针] ■ 已停止（连接已释放）');
  }

  /**
   * ★ 2026-10-23（对齐上游 3.16.77「谁要新建连接」补偿）：**强制重建连接**。
   *
   * 场景：控车复用长连接失败（写入失败/回执超时 = 链路假活，isConnected 撒谎）。
   * 车机只收一条连接，僵尸长连接上原地重发永远无回执 —— 必须新建连接：
   *   · 新连接会踢掉车机侧残留的旧连接（上游实证：踢掉时进程未必收到回调，
   *     所以这里同时把本地会话态作废，强制走完整重认证）；
   *   · openClient 首步 closeClient + gen++，旧连接的迟到死信全部作废；
   *   · 重建后的服务发现 → CCCD → 连接即认证 由既有自动链路接管，
   *     DkCarController 的 waitSession 会等到新会话再重发同一码。
   *
   * ⚠ 这是**补偿路径专用**：正常情况从不主动断开已认证的长连接（3.16.77 口径），
   *   只有复用失败的当下才允许重建。
   */
  forceRebuild(reason: string): void {
    if (!this.enabled) return;
    Logger.add('[GATT探针] ★ 复用失败 → 强制新建连接（' + reason + '；对齐上游 3.16.77）');
    // 旧会话建立在旧连接的 carRnd/appRnd 上，新连接必须重新握手 —— 立刻作废，
    // 防止 waitSession 拿着旧会话句柄在僵尸状态上"立即发送"。
    DkAuth.clearSession();
    this.connectAt = 0;
    this.openClient();
  }

  isRunning(): boolean { return this.enabled; }
  isConnected(): boolean { return this.enabled && this.connected; }

  /**
   * ★ 2026-10-25：断连回调（BleDaemon：常连模式断链快恢复）。
   * 在 connectionStateChange 的 STATE_DISCONNECTED 分支末尾触发，**仅真断连**；
   * 手动断开（closeClient 路径）不走这里。
   * ★ 2026-10-27：不再用于断连锁车（该触发已删除）。
   */
  public onDisconnected: (() => void) | null = null;

  /**
   * ★ 2026-10-25：回连回调（BleDaemon：撤掉长时任务暂停提醒）。
   * 在 connectionStateChange 的 STATE_CONNECTED 分支触发。
   */
  public onConnected: (() => void) | null = null;
  getLastConnRssi(): number { return this.lastConnRssi; }
  getLastAliveAt(): number { return this.lastAliveAt; }

  /**
   * 最近一次连接失败的**原始错误**（供 UI 如实展示）。
   *
   * ★ 为什么必须暴露到界面：
   *   `createGattClientDevice` / `connect()` 抛的是 BusinessError 401
   *   `Invalid parameter` 这类**没有业务含义**的原生错误 —— 日志里能看到，
   *   但界面只显示「连接失败」，用户完全无从判断是格式问题、设备休眠还是超出距离。
   *   本轮排查binding 失败就是卡在这里：日志已明写401 Invalid parameter，
   *   但界面没有任何线索，只能靠猜。
   *   空串 = 当前没有失败记录。
   */
  getLastError(): string { return this.lastError; }

  private openClient(): void {
    //★★ 建连前最后一道防线：无论落盘的是什么形态，一律转成SDK 要求的
    //   带冒号形式（"11:22:33:AA:BB:FF"）。
    //   这条不能省 —— 早期版本把去分隔符的值落了盘，
    //   createGattClientDevice 抛 `BusinessError 401: Invalid parameter`，
    //   每 2 秒一次、永不连上，而界面只显示"连接失败"，完全看不出是格式问题。
    const m: string = BydBleConstants.toConnectId(this.mac);
    if (m.length === 0) return;
    if (m !== this.mac) {
      Logger.add('[GATT探针] 建连键已补全为带冒号形式：' + this.mac + ' → ' + m);
      this.mac = m;
    }
    this.closeClient();
    // ★ 自增代次：本 device 的所有回调都带上它自己的 gen。
    //   下一轮 closeClient 会再 +1，于是上一代设备的迟到事件全部作废。
    this.gen++;
    const myGen: number = this.gen;
    // ★ 2.01：所有发起路径（正常重连 / forceRebuild / 喂狗）都从这里过，
    //   在这里记"上次真正发起时刻"，喂狗节拍才不会被别的路径打乱。
    this.lastAttemptAt = Date.now();
    try {
      const dev: ble.GattClientDevice = ble.createGattClientDevice(m);
      // ⚠ 事件名是 'BLEConnectionStateChange'（GattClientDevice），
      // 不是 'connectionStateChange' —— 后者属于 GattServer，写错会报 10505001 重载不匹配。
      dev.on('BLEConnectionStateChange', (s: ble.BLEConnectionChangeState) => {
        // 死信闸门：不是本代的连接事件一律不处理（见 gen 字段注释）
        if (myGen !== this.gen) {
          Logger.add('[GATT探针] 丢弃 gen=' + myGen
            + ' 的过期连接事件（当前 gen=' + this.gen + '）state=' + s.state);
          return;
        }
        this.onConnectionStateChange(s);
      });
      // ★ 下行帧监听：车机的认证应答 / 执行结果都从这条事件冒出来。
      // ★★★ 2026-10-26（移植 B 方案）：**必须与「抓取」解耦、无条件注册**。
      //   旧实现只在 isCapturing() 时才挂监听 → 后台"无会话重试认证"不走抓取路径，
      //   等于聋着发 AppRnd：车机即使回了也收不到，8 次全超时后被误判成
      //   "keyNo 不对"（对照日志：47 次握手失败里 35 次是这种纯盲认证）。
      //   收包能力是认证的前提，不是调试功能。
      if (!this.rxSubscribed) {
        dev.on('BLECharacteristicChange', (ch: ble.BLECharacteristic) => {
          this.onCharacteristicChange(ch);
        });
        this.rxSubscribed = true;
        Logger.add('[GATT探针] 已注册下行帧监听');
      }
      this.device = dev;
      this.connectAt = Date.now();
      Logger.add('[GATT探针] 发起连接（gen=' + myGen + '）' + m);
      dev.connect();
    } catch (e) {
      const err: BusinessError = e as BusinessError;
      // ★ 原生错误码没有业务含义，必须带上上下文才有排查价值
      this.lastError = 'code=' + err.code + ' ' + err.message;
      // ★ v35：蓝牙总开关关闭（2900003 Bluetooth disabled）→ 10s 内不重复刷
      //   日志（20:33 实测每 5s 刷"发起连接+connect 异常"淹没整个日志）。
      const msg: string = this.lastError;
      if (msg.indexOf('Bluetooth disabled') >= 0) {
        if (Date.now() - this.lastDisabledLogAt > 10000) {
          this.lastDisabledLogAt = Date.now();
          Logger.add('[GATT探针] 蓝牙已关闭 → 暂停建链（10s 内不重复报；蓝牙恢复后自动续）');
        }
      } else {
        Logger.add('[GATT探针] connect 异常：' + this.lastError
          + '｜建连键=' + m + '（长度 ' + m.length + '）');
      }
    }
  }

  private closeClient(): void {
    const d = this.device;
    this.device = null;
    this.connected = false;
    this.lastConnRssi = GattProbe.INVALID_RSSI;
    this.serviceDiscovered = false;
    this.lastServices = [];
    this.connectAt = 0;
    // ★ 特征句柄随连接失效，必须清空 —— 否则重连后会拿着旧句柄去写，车机收不到。
    this.sendChar = null;
    this.recvChar = null;
    this.rxSubscribed = false;
    this.notifySubscribed = false;
    this.notifyInFlight = false;
    this.subRetried = false;
    if (d) {
      try {
        d.disconnect();
      } catch (e) {
        /* ignore */
      }
      try {
        d.off('BLEConnectionStateChange');
      } catch (e) {
        /* ignore */
      }
      try {
        d.close();
      } catch (e) {
        /* ignore */
      }
    }
  }

  /**
   * ★ 2.01：当前是否该走「喂狗模式」（后台 + 未连接 + 确实不在车边）。
   *
   * 三个必要条件，缺一不可：
   *   ① 后台（前台检测不做，喂了白耗电）；
   *   ② 没连上（连上本身就是"在用蓝牙"的最硬证据）；
   *   ③ 确实连不上车：（远场待机 或 距最后一次连上 > DOG_ARM_MS）
   *      且最近 DOG_NEAR_QUIET_MS 没有近场证据 —— 这一条专门保护
   *      「人站在车边、车机休眠慢连 10~20s」的场景不被 10s 短窗口反复杀掉
   *      （1.90 踩过这个坑：后台 5s 就放弃 → 人走到车边也永远连不上）。
   */
  /**
   * ★ 2.02：喂狗节拍实际间隔（毫秒），来自设置页（15~120s，默认 30s）。
   * 每拍读一次 preferences（内存缓存，getSync 开销与 isNightNow 同级，可忽略），
   * 用户改完立即生效，不需要重启守护。
   */
  private dogFeedMs(): number {
    const sec: number = Preferences.dogFeedSec();
    const s: number = (sec >= 15 && sec <= 120) ? sec : GattProbe.DOG_FEED_DEFAULT_SEC;
    return s * 1000;
  }

  private isDogMode(now: number): boolean {
    if (!Preferences.dogModeEnabled()) return false;
    if (this.connected || AppState.appForeground) return false;
    const noLinkLong: boolean = this.lastConnOkAt === 0
      || now - this.lastConnOkAt >= GattProbe.DOG_ARM_MS;
    const nearQuiet: boolean = this.lastNearAt === 0
      || now - this.lastNearAt >= GattProbe.DOG_NEAR_QUIET_MS;
    return (this.farField || noLinkLong) && nearQuiet;
  }

  private reconnectLoop = (): void => {
    if (!this.enabled) return;
    // 用户在设置页换了车机 MAC → 整个探针重建（调试/换车场景）
    // ★ 两侧都规范化再比：设置页手填可能带 ':' 分隔符或小写，
    //   裸字符串比会认为「没变」，于是探针不重建、界面显示新车机、
    //   实际还在连旧车 —— 幽灵状态的另一种来源。
    const cur = Preferences.bleTargetMac();
    const curNorm = BydBleConstants.normalizeDeviceId(cur);
    const curMac = BydBleConstants.normalizeDeviceId(this.mac);
    if (curNorm.length > 0 && curNorm !== curMac) {
      Logger.add('[GATT探针] 车机已变更（' + this.mac + ' → ' + cur + '）→ 重建探针');
      this.stop();
      this.start();
      return;
    }
    if (!this.connected) {
      // ★ 1.98：连续 5 分钟一次都没连上 → 判远场。
      //   为什么还要这条：后台进程被系统冻结时，主循环一拍几十秒才跑一次、
      //   广播帧也稀疏，"连续 8 次失败"要攒十几分钟（12:09-12:15 实测只攒到 3 次）。
      //   时间判据不依赖 woken 频率，最可靠。
      //   ★ 1.100：刚因信号回升退出远场的 5 分钟内不再被本判据重入（见 farExitAt 注释）。
      const noLinkCooled: boolean = this.farExitAt === 0
        || Date.now() - this.farExitAt >= GattProbe.FAR_EXIT_COOLDOWN_MS;
      if (!this.farField && this.lastConnOkAt > 0 && noLinkCooled
        && Date.now() - this.lastConnOkAt >= GattProbe.FAR_NO_LINK_MS) {
        this.enterFarField('连续 ' + Math.round(GattProbe.FAR_NO_LINK_MS / 60000) + ' 分钟未建立连接');
      }
      // ★★★ P1（2026-10-27）：在途建链的「超时放弃」判定**必须**排在夜间节流之前。
      //   旧顺序是「先夜间节流 return、后判断 connectAt 是否超 5s」：只要命中夜间节流
      //   （23:00-06:30 且 App 在后台），节流分支直接 return，5s 放弃逻辑永远执行不到
      //   → connect() 一直挂在控制器上，直到 HCI 层 30s 连接超时；那条超时回调会被
      //   当成「车刚断线」（见下方 STATE_DISCONNECTED 的 wasConnected 判据）。
      //   注：10-26 23:57 本机事故时「夜间省电」是关的，但 reconnectLoop 在那 30s 里
      //   一次节拍都没有（日志可证），connect() 照样挂到了 30s 超时 —— 两种路径后果一致。
      //   把老化提到节流之前后，任何节流/停摆组合下都不会留下「在途 connect」残骸。
      // ★ 1.90：放弃窗口按前后台区分（后台 30s：覆盖进程冻结 + 车机休眠边缘慢连；
      //   前台 5s：不冻结、判定准，失败快速反馈）。另有 noteLoopGap 冻结感知兜底。
      // ★ 1.97：远场待机时也用 30s 口径 —— 远距离本来就连不上，5s 一 closeClient
      //   只会让系统持续看到 register/deregister 抖动（isTransfer:0 reason:disconnect）。
      // ★ 2.01：喂狗模式判定（后台 + 未连接 + 确实不在车边），见 isDogMode。
      const dogMode: boolean = this.isDogMode(Date.now());
      if (dogMode !== this.dogModeOn) {
        this.dogModeOn = dogMode;
        if (dogMode) { this.dogLoggedFeedSec = Math.round(this.dogFeedMs() / 1000); }
        Logger.add(dogMode
          ? '[喂狗] 进入后台保活节拍：每 ' + Math.round(this.dogFeedMs() / 1000)
            + 's 一次廉价建链（' + Math.round(GattProbe.DOG_GIVEUP_MS / 1000)
            + 's 即放弃），保证系统 TASK_DETECTION 每窗口都有蓝牙账'
          : '[喂狗] 退出后台保活节拍（' + (this.connected ? '已连上'
            : (Preferences.dogModeEnabled() ? '回前台/出现近场信号' : '设置里已关闭')) + '）');
      } else if (dogMode) {
        // ★ 2.02：设置页改了节拍 → 补一条日志，说明从下一拍起按新间隔走
        const feedSec: number = Math.round(this.dogFeedMs() / 1000);
        if (feedSec !== this.dogLoggedFeedSec) {
          this.dogLoggedFeedSec = feedSec;
          Logger.add('[喂狗] 节拍调整为每 ' + feedSec + 's 一次（设置页修改，立即生效）');
        }
      }
      const giveupMs: number = dogMode
        ? GattProbe.DOG_GIVEUP_MS
        : ((AppState.appForeground && !this.farField)
          ? GattProbe.CONNECT_GIVEUP_MS : GattProbe.CONNECT_GIVEUP_BG_MS);
      if (this.connectAt > 0 && Date.now() - this.connectAt >= giveupMs) {
        if (!dogMode || this.dogFeeds <= 3 || this.dogFeeds % 10 === 0) {
          Logger.add('[GATT探针] 建链超过 '
            + giveupMs + 'ms 未成功 → 放弃本轮，重新发起'
            + (dogMode ? '（喂狗节拍·后台）' : (AppState.appForeground ? '' : '（后台口径）')));
        }
        this.connectAt = 0;
        // ★ 1.74：放弃也算一次失败 —— 连着挂死说明车不在/被拒，按退避拉开
        this.noteConnectFailure('建链超时');
      }
      // ★ v53 夜间省电：夜间窗内不连续轰炸 —— 真机取证 04:00-07:00 每隔 ~8s 一次
      //   建链尝试全部失败（车不在身边），3 小时 1944 次白耗射频。夜间改为
      //   60s 试一次（走近车前首次尝试仍即时生效：夜间首次 attempt 不等待）。
      if (!dogMode && Preferences.isNightNow() && !AppState.appForeground) {
        const now = Date.now();
        if (this.lastNightAttemptAt === 0) {
          this.lastNightAttemptAt = now; // 夜间窗第一拍：立即试一次，之后 60s 节流
        } else if (now - this.lastNightAttemptAt < GattProbe.NIGHT_RETRY_MS) {
          return;
        } else {
          this.lastNightAttemptAt = now;
        }
      } else {
        this.lastNightAttemptAt = 0;
      }
      // ★ 在途建链宽限：BLE 从 connect() 到 state=2 通常要 1~3s（实测日志里
      //   有2~4s 的慢连）。若不等就每 600ms 再发一次 connect()，车机侧看到的是
      //   连接请求堆积、且每次新 connect 都会触发上一台的 disconnect() 死信。
      //   只有超过宽限期仍未连上，才允许放弃这一轮重来（老化已在节流之前做过）。
      if (this.connectAt > 0) {
        return;
      }
      // ★ 1.74：退避闸门 —— 连续失败后不再每 600ms 敲一次车机（耗电大头就在这）。
      // ★ 2.01：喂狗模式完全由「上次真正发起 + DOG_FEED_MS」这一个节拍控制。
      //   实测（13:11:48 装包后）若沿用 min(退避, 30s)，失败档位 3~6s 会先到 → 10s 放弃后
      //   立刻重开一个 gen，13:11:48→50→12:00→12:13 出现 10~23s 抖动：
      //   每次重开都 deregister+register 一次，等于亲手踢掉刚才那次还在建立的连接。
      //   现在喂狗期等满 30s 再发，节奏可预测（10s 在途 / 30s 周期 ≈ 33% 占空比）。
      let waitUntil: number = this.nextAttemptAt;
      if (dogMode) {
        waitUntil = this.lastAttemptAt === 0 ? 0 : (this.lastAttemptAt + this.dogFeedMs());
      }
      if (Date.now() < waitUntil) return;
      this.dogFeeds = dogMode ? (this.dogFeeds + 1) : 0;
      this.openClient();
    }
  };

  /** ★ 1.97：当前是否处于「远场待机」（人车远离，降频省电 + 减少系统判失败）。 */
  isFarField(): boolean {
    return this.farField;
  }

  /**
   * ★ 1.97 远场判定：喂一个真实信号读数（广播 RSSI 或连接 RSSI，-127~-1 之外忽略）。
   *
   * 进入：连续 3 分钟 ≤ -95dBm（不可通信下界）
   * 退出：任意读数回升到 ≥ -85dBm（人往回走了，立刻恢复快节奏）
   * 中间区（-95 ~ -85）：只清弱信号计时，不改变状态（防抖动）。
   */
  noteSignal(rssi: number): void {
    if (!(rssi >= -127 && rssi <= -1)) return;
    const now: number = Date.now();
    // ★ 2.01：近场证据记账（喂狗模式的"别杀慢连"护栏，见 isDogMode）。
    if (rssi >= GattProbe.NEAR_RESET_RSSI) {
      this.lastNearAt = now;
    }
    if (rssi >= GattProbe.NEAR_RSSI) {
      this.weakSince = 0;
      if (this.farField) {
        this.farField = false;
        this.failStreak = 0;
        this.nextAttemptAt = 0;
        // ★ 1.100：记下退出时刻 —— 「连续 5 分钟未连上」判据在冷却期内不再把它踢回去
        this.farExitAt = now;
        Logger.add('[GATT探针] 信号回升 ' + rssi + 'dBm → 退出远场待机，恢复快节奏建链'
          + '（5 分钟内不再被"长时间未连上"判据重入）');
      }
      return;
    }
    if (rssi > GattProbe.FAR_RSSI) {
      this.weakSince = 0;
      return;
    }
    if (this.weakSince === 0) { this.weakSince = now; return; }
    if (!this.farField && now - this.weakSince >= GattProbe.FAR_HOLD_MS) {
      this.enterFarField('信号持续 ' + Math.round((now - this.weakSince) / 60000)
        + ' 分钟低于 ' + GattProbe.FAR_RSSI + 'dBm');
    }
  }

  /**
   * ★ 1.100：解冻 / 亮屏窗口——把建链退避清零，立即重试一次。
   *
   * 为什么：真机 2026-10-30 12:40:05 实证，系统 `BEGIN_WAKE_UP`（亮屏）那一秒
   * 应用就被解冻了（主循环 16s 静默当场结束）。但 12:40:17 刚失败 3 次进了 60s
   * 退避，于是这个「用户掏出手机」的宝贵执行窗口被白白等掉。
   *
   * 现在：每次解冻若距上次清退避 ≥ WAKE_BUMP_MIN_MS（2 分钟），就把失败计数与
   * 下次尝试时刻清零 → 这一拍立刻允许一次建链。
   * 不做的事：不退出远场（解冻本身不是「走近」的证据，不能因此放弃省电），
   * 也不改扫描判死阈值——只把这一个窗口用起来。
   */
  noteAppResume(): void {
    const now: number = Date.now();
    if (this.lastWakeBumpAt > 0 && now - this.lastWakeBumpAt < GattProbe.WAKE_BUMP_MIN_MS) return;
    if (this.failStreak === 0 && this.nextAttemptAt === 0) {
      // 本来就没在退避，无需处理（但记时间，避免解冻抖动反复走这里）
      this.lastWakeBumpAt = now;
      return;
    }
    const had: number = this.failStreak;
    const waited: number = this.nextAttemptAt > now ? Math.round((this.nextAttemptAt - now) / 1000) : 0;
    this.failStreak = 0;
    this.nextAttemptAt = 0;
    this.lastWakeBumpAt = now;
    Logger.add('[GATT探针] 解冻/亮屏窗口 → 清空建链退避（此前失败 ' + had + ' 次'
      + (waited > 0 ? '，原需再等 ' + waited + 's' : '') + '）→ 立即重试一次');
  }

  /**
   * 进入远场待机。
   *
   * 两个入口：① 信号持续 3 分钟低于 -95dBm（有读数时走这条）；
   * ② **连续建链失败 ≥ 8 次**（真机 2026-10-30 12:09-12:12 实证：人车远离时
   *   广播帧稀疏到几分钟一帧，后台进程还被系统冻结，根本攒不到 RSSI 样本——
   *   只有"一直连不上"是 100% 可靠、且不依赖进程醒着的证据）。
   */
  private enterFarField(reason: string): void {
    if (this.farField) return;
    this.farField = true;
    // 进入时顺手把下一次尝试推到 15s 后，避免刚判定完又立刻敲一次
    this.nextAttemptAt = Math.max(this.nextAttemptAt, Date.now() + 15000);
    Logger.add('[GATT探针] 进入远场待机（' + reason + '）→ 建链退避 60s，'
      + '弱广播不再清零，扫描判死放宽到 90s');
  }

  /** ★ 1.97：退避档位 —— 远场待机时按 60s 兜底，其余同 1.74 表。 */
  private backoffOf(streak: number): number {
    if (this.farField) {
      if (streak <= 1) return 5000;
      if (streak === 2) return 15000;
      return GattProbe.FAR_BACKOFF_MS;
    }
    return GattProbe.backoffMs(streak);
  }

  /** ★ 1.74：记一次建链失败并按档位退避。 */
  private noteConnectFailure(why: string): void {
    this.failStreak++;
    // ★ 1.97：连续失败 ≥8 次 = 可靠「连不上」证据（不依赖进程醒着、不依赖广播帧）
    if (!this.farField && this.failStreak >= 8) {
      this.enterFarField('连续 ' + this.failStreak + ' 次建链失败');
      this.nextAttemptAt = 0; // 让下面按远场档位重算
    }
    const wait = this.backoffOf(this.failStreak);
    this.nextAttemptAt = Date.now() + wait;
    // ★ 2.01：喂狗模式下闸门会被压到 DOG_FEED_MS，日志按真实生效值报，别误导排查。
    const dog: boolean = this.isDogMode(Date.now());
    const realWait: number = dog ? Math.min(wait, this.dogFeedMs()) : wait;
    // 只在前几次和之后每 20 次报一句，避免把日志又刷爆
    if (this.failStreak <= 3 || this.failStreak % 20 === 0) {
      Logger.add('[GATT探针] 建链失败 ×' + this.failStreak + '（' + why + '）→ '
        + realWait + 'ms 后再试（' + (dog ? '喂狗节拍' : '退避省电' + (this.farField ? '·远场' : '')) + '）');
    }
  }

  /**
   * ★ 1.74：扫到本车广播 → 车就在附近，把失败退避清零，立刻允许一次建链。
   * 这是"退避不牺牲走近解锁"的关键：省电只在车不在时生效。
   *
   * ★★ 1.97 修正：**极弱广播不能清零**。旧实现在 -105dBm（20~30m 外/穿墙）
   *   也照样清零 → 1.5s 一次 connect 的风暴源头（见 FAR_RSSI 注释）。
   *   现在要求 ≥ -90dBm（≈10m 内）才清零；弱广播只当作远场判定样本。
   *   不传参 = 强制清零（回前台「要用车了」场景，见 BleDaemon.onAppForeground）。
   */
  noteCarNearby(rssi?: number): void {
    const r: number = (rssi === undefined) ? GattProbe.NEAR_RSSI : rssi;
    this.noteSignal(r);
    if (r < GattProbe.NEAR_RESET_RSSI) {
      if (this.failStreak === 0 && this.nextAttemptAt === 0) return;
      // 弱广播：保持既有退避，不再「一帧就把退避打回零」
      return;
    }
    if (this.failStreak === 0 && this.nextAttemptAt === 0) return;
    const had: number = this.failStreak;
    this.failStreak = 0;
    this.nextAttemptAt = 0;
    Logger.add('[GATT探针] 扫到本车广播（' + r + 'dBm）→ 退避清零（此前连续失败 '
      + had + ' 次），立即重试建链');
  }

  /**
   * ★ 1.90：冻结感知——主循环每拍把 gap 喂进来。
   *
   * 在途建链期间进程被冻结（gap > 5s）时，墙钟计时被冻结时长污染：解冻第一拍
   * 一算「早已超过放弃窗口」→ closeClient 把可能正在建立的链杀掉（10-30 真机
   * 实证 gen=38-41 连续 4 轮全部死于这个模式）。这里在「connect 在途 + 刚解冻」
   * 时把 connectAt 基准重置为当前时刻 —— 相当于解冻后重新给一个完整放弃窗口，
   * 让系统层面正在进行的连接有机会跑完。
   */
  noteLoopGap(gapMs: number): void {
    if (gapMs > 5000 && this.connectAt > 0 && !this.connected) {
      this.connectAt = Date.now();
      Logger.add('[GATT探针] 检测到进程冻结（主循环停 ' + Math.round(gapMs / 1000)
        + 's）→ 在途建链重新计时，不判超时');
    }
  }

  private onConnectionStateChange(s: ble.BLEConnectionChangeState): void {
    const st = s.state;
    if (st === STATE_CONNECTED) {
      this.connected = true;
      this.connectAt = 0;
      this.aliveRetry = 0;
      this.failStreak = 0;
      this.nextAttemptAt = 0;
      // ★ 1.97：连上了就不算远场（远场只用于「连不上时降频」，不影响已建立的链路）
      this.farField = false;
      this.weakSince = 0;
      this.lastConnOkAt = Date.now();
      // ★ 2.01：连上 = 最强的"在用蓝牙"证据 → 退出喂狗（狗粮停了，改由真实链路喂系统检测）
      this.dogFeeds = 0;
      this.lastNearAt = Date.now();
      this.lastError = ''; // 连上了，清掉历史失败
      Logger.add('[GATT探针] ✓ 已连接（deviceId=' + s.deviceId + '）');
      // ★ 2026-10-25：通知守护层（回连 → 撤长时任务暂停提醒）
      try { if (this.onConnected !== null) { this.onConnected(); } } catch (e) { /* 不阻塞 */ }
      this.startPoll();
      this.startAlive();
      // 稍等再发现服务，避免刚建链发 ATT 请求失败
      setTimeout(() => {
        if (!this.enabled || !this.connected) return;
        this.discoverServices();
      }, 300);
    } else if (st === STATE_DISCONNECTED) {
      // ★★★ P1（2026-10-27）：只有「先连上、再断开」才算真断连。
      //   控制器在 connect() 超时（实测 30s）后同样会上报 STATE_DISCONNECTED ——
      //   此时 this.connected 从来就是 false，链路压根没建立过。
      //   旧实现不区分，把这条失败回调当成「车刚断线」→（当时）断连锁车武装 30s →
      //   人明明在家/在车里，车却被云端上锁（2026-10-26 23:58:19/23:58:49 实证）。
      //   ★ 2026-10-27 断连锁车已删除，但判据继续保留：建链失败不该触发
      //   onDisconnected（常连快恢复/日志语义都需要「真断连」这个前提）。
      const wasConnected: boolean = this.connected;
      this.connected = false;
      // DK 会话态作废（SK/CK 由 carRnd/appRnd 派生，连接断了就必须重新握手认证）
      DkAuth.clearSession();
      // ★ Legacy 同理：车机按连接管理会话，链路一断，会话密钥与序号全部作废
      LegacyAuth.clearSession();
      // 已断开即无在途建链，下一拍可立即重试（否则要干等满 5s 宽限期）
      this.connectAt = 0;
      this.stopPoll();
      this.stopAlive();
      this.serviceDiscovered = false;
      this.aliveRetry = 0;
      this.lastConnRssi = GattProbe.INVALID_RSSI;
      // 断开后特征句柄即失效（这条路径不走 closeClient，要自己清）
      this.sendChar = null;
      this.recvChar = null;
      this.rxSubscribed = false;
      this.notifySubscribed = false;
      this.notifyInFlight = false;
      this.subRetried = false;
      this.lastServices = [];
      Logger.add(wasConnected
        ? '[GATT探针] ✗ 断开（deviceId=' + s.deviceId + '）'
        : '[GATT探针] ✗ 建链失败（从未连上，deviceId=' + s.deviceId + '）→ 不算断连');
      // ★ 1.74：退避策略 —— 真断连允许下一拍立刻重试（人可能正在往车边走）；
      //   从未连上属于"车不在/被拒"，按连续失败次数拉开间隔（省电）。
      if (wasConnected) {
        this.failStreak = 0;
        this.nextAttemptAt = 0;
      } else {
        this.noteConnectFailure('从未连上');
      }
      // ★ 2026-10-25：通知守护层（断链快恢复）—— 仅真断连才通知（P1）
      if (wasConnected) {
        try { if (this.onDisconnected !== null) { this.onDisconnected(); } } catch (e) { /* 不阻塞重连 */ }
      }
      // ★ 不再在这里另起快重连定时器。
      //   原实现在断开回调里 clearInterval + setTimeout(300ms) + 再建setInterval，
      //   与主reconnectLoop(2s) 抢占同一个 reconnectTimer 字段，互相覆盖，
      //   叠加上面的死信问题就变成建链风暴。
      //   现在统一由 reconnectLoop 一个节拍负责，状态单一、时序可预测。
    }
  }

  private discoverServices(): void {
    const d = this.device;
    if (!d) return;
    try {
      d.getServices().then((services: Array<ble.GattService>) => {
        if (!services || services.length === 0) {
          Logger.add('[GATT探针] 服务表为空 → 后续心跳退化为重发服务发现');
          return;
        }
        const names = services.map((s: ble.GattService) => s.serviceUuid.substring(0, 8)).join(' ');
        Logger.add('[GATT探针] 服务表：' + services.length + ' 个 → ' + names);
        this.serviceDiscovered = true;
        this.lastServices = services;
        // ★ 服务表里已带 characteristics，无需另调接口（SDK 没有 getCharacteristics）。
        this.pickControlChars(services);
      }).catch((e: Error) => {
        Logger.add('[GATT探针] 服务发现异常：' + e.message);
      });
    } catch (e) {
      Logger.add('[GATT探针] getServices 异常：' + (e as Error).message);
    }
  }

  /** 从服务表里挑出控车上下行特征（UUID 前缀 42590002 / 42590003）。 */
  private pickControlChars(services: Array<ble.GattService>): void {
    for (const svc of services) {
      const chars = svc.characteristics;
      if (!chars || chars.length === 0) continue;
      for (const c of chars) {
        const u: string = c.characteristicUuid;
        if (BleDownlinkImpl.isSendChar(u)) {
          this.sendChar = c;
          Logger.add('[GATT探针] ✓ 上行特征 42590002 已就位');
        } else if (BleDownlinkImpl.isRecvChar(u)) {
          this.recvChar = c;
          Logger.add('[GATT探针] ✓ 下行特征 42590003 已就位');
        }
      }
    }
    // ★★★ 2026-10-26（移植 B 方案）：通知订阅与「抓取」解耦 ——
    //   DK 认证回包走 notify，不订阅就永远收不到；后台认证同样需要它。
    if (this.recvChar && !this.notifySubscribed) {
      this.subRetried = false;
      this.subscribeNotify();
    }
  }

  /**
   * 订阅下行特征通知。
   *
   * ⚠ 只调 setCharacteristicChangeNotification 不够 —— 车机的 CCCD（0x2902）
   *   必须显式写 1（使能 notify）。两步都做，失败也如实记下来，
   *   界面据此显示"未订阅"，而不是假装在抓。
   */
  private subscribeNotify(): void {
    const d = this.device;
    const rc = this.recvChar;
    if (!d || !rc) return;
    // ★ 2026-10-26：已订阅 / 在途 → 不再重复写 ATT（重复写会把车机惹毛）
    if (this.notifySubscribed || this.notifyInFlight) return;
    this.notifyInFlight = true;
    try {
      d.setCharacteristicChangeNotification(rc, true).then(() => {
        this.notifyInFlight = false;
        Logger.add('[GATT探针] setCharacteristicChangeNotification(true) 成功');
        this.writeCccd(rc);
      }).catch((e: Error) => {
        this.notifyInFlight = false;
        Logger.add('[GATT探针] 使能通知失败：' + e.message);
        BleDownlink.noteSubscription(false, 'setCharacteristicChangeNotification 失败：' + e.message);
        // ★ 2026-10-26（移植 B 方案）：订阅失败自动重试一次（500ms 后）。
        //   一次瞬态 busy 就废掉整轮握手太亏 —— 订阅不成就收不到认证回包。
        if (!this.subRetried) {
          this.subRetried = true;
          Logger.add('[GATT探针] 500ms 后自动重试订阅（1/1）');
          setTimeout(() => {
            if (this.connected && !this.notifySubscribed) {
              this.subscribeNotify();
            }
          }, 500);
        }
      });
    } catch (e) {
      this.notifyInFlight = false;
      BleDownlink.noteSubscription(false, '调用异常：' + (e as Error).message);
    }
  }

  /** 写 CCCD 0x2902 = {01 00}（ENABLE_NOTIFICATION）。 */
  private writeCccd(rc: ble.BLECharacteristic): void {
    const d = this.device;
    if (!d) return;
    try {
      const desc: ble.BLEDescriptor = {
        serviceUuid: rc.serviceUuid,
        characteristicUuid: rc.characteristicUuid,
        descriptorUuid: BydBleConstants.UUID_CCCD,
        // ⚠ 字段名是 descriptorValue（不是 value），类型是 **ArrayBuffer**（不是 Uint8Array）。
        descriptorValue: new Uint8Array([0x01, 0x00]).buffer,
      };
      d.writeDescriptorValue(desc).then(() => {
        Logger.add('[GATT探针] ✓ CCCD 0x2902 已写入 0100（通知已真正开启）');
        this.notifySubscribed = true;
        BleDownlink.noteSubscription(true, 'CCCD 写入成功');
        // ★ 布防态：CCCD 一成功就立刻探测，抢在车机踢我们之前问那句话。
        //   实测车机给我们的存活窗口只有 ~25s（10:18:54 连上 → 10:19:19 断开），
        //   而重连本身要花 6~8s —— 靠人点按钮几乎必然错过窗口，只能自动触发。
        this.autoProbeIfArmed();
      }).catch((e: Error) => {
        Logger.add('[GATT探针] 写 CCCD 失败：' + e.message);
        this.notifySubscribed = false;
        BleDownlink.noteSubscription(false, 'CCCD 写入失败：' + e.message);
        // ★ 2026-10-26（移植 B 方案）：CCCD 写失败同样给一次 500ms 重试机会。
        if (!this.subRetried) {
          this.subRetried = true;
          Logger.add('[GATT探针] CCCD 失败 → 500ms 后重试订阅（1/1）');
          setTimeout(() => {
            if (this.connected && !this.notifySubscribed) {
              this.subscribeNotify();
            }
          }, 500);
        }
      });
    } catch (e) {
      BleDownlink.noteSubscription(false, 'CCCD 调用异常：' + (e as Error).message);
    }
  }

  /** 下行帧回调 → 交给解析器。 */
  private onCharacteristicChange(ch: ble.BLECharacteristic): void {
    try {
      // ⚠ 字段名是 characteristicValue（不是 value），类型是 ArrayBuffer。
      const buf: ArrayBuffer = ch.characteristicValue;
      if (!buf || buf.byteLength === 0) return;
      // 必须是控车下行特征才解析，避免把别的特征通知误当成车机回信
      if (!BleDownlinkImpl.isRecvChar(ch.characteristicUuid)) {
        Logger.add('[GATT探针] 忽略非控车特征通知：' + ch.characteristicUuid.substring(0, 8));
        return;
      }
      BleDownlink.parse(new Uint8Array(buf));
    } catch (e) {
      Logger.add('[GATT探针] 下行帧解析异常：' + (e as Error).message);
    }
  }

  // ── 对外：供半握手探测取用连接与上行特征 ─────────────────────────────
  // ★ 这几个必须 static：GattProbe 是被 BleDaemon 持有的**类**（不是单例导出），
  //   BlePage 只能按类名静态调用，拿不到实例。
  /**
   * 订阅是否正在写（ATT 串行：订阅期发任何帧都会撞 busy）。
   * Legacy 通道需要这个判据来避免「边订阅边认证」—— 两路同时写 CCCD/特征值必 busy。
   */
  static isSubscribing(): boolean {
    const inst = GattProbe.instance;
    return inst.notifyInFlight || (!inst.notifySubscribed && inst.connected);
  }

  static getDevice(): ble.GattClientDevice | null { return GattProbe.instance.device; }
  static getSendChar(): ble.BLECharacteristic | null { return GattProbe.instance.sendChar; }
  /** 连接信号强度（无效值=100），供 UI 在等连接时如实展示。 */
  static getLastConnRssi(): number { return GattProbe.instance.lastConnRssi; }
  /**
   * ★ v53：连接代数（gen，每次成功连接 +1）。
   * 供 DkCarController 的进展感知预算判断「重连有进展」——
   * 比"看连接状态"灵敏：状态没变但 gen 变了 = 确实刚重连上。
   */
  static getConnectionGen(): number { return GattProbe.instance.gen; }
  /** 最近一次连接失败的原始错误（空串=无），供 UI 提示排查。 */
  static getLastError(): string { return GattProbe.instance.lastError; }

  /**
   * 「布防」标记：为真时，**每次建链成功后自动跑一次半握手探测**。
   *
   * ★ 为什么必须有这个机制（实测数据）：
   *   车机对我们的存活窗口精确约 25s —— 10:18:54 连上并订阅成功，
   *   10:19:19 就主动断开；下一轮 10:19:27 连上、10:19:51 再断，周期稳定。
   *   而一次重连要6~8s（建链宽限 5000ms + 服务发现 + 订阅），
   *   等 UI 上"已订阅"亮起时已经过去 ~8s，用户再点按钮很可能落在
   *   下一个 25s 窗口之外 —— 表现为"点了没反应"或"偶发成功"。
   *
   *   所以时机不能交给用户点，必须由代码在 CCCD 就绪的那一刻自己抢。
   *   布防可由 UI 开关，用户仍能看到每次探测的完整结论。
   */
  private static autoProbeArmed = false;
  private static autoProbeBusy = false;
  /** 最近一次自动探测的结论，供 UI 读取展示。 */
  private static autoProbeResult: string = '';
  private static autoProbeDetail: string = '';

  static armAutoProbe(on: boolean): void {
    GattProbe.autoProbeArmed = on;
    Logger.add('[半握手] 布防 → ' + (on ? '开（每次连上自动探测）' : '关'));
  }

  static isAutoProbeArmed(): boolean { return GattProbe.autoProbeArmed; }
  static getAutoProbeResult(): string { return GattProbe.autoProbeResult; }
  static getAutoProbeDetail(): string { return GattProbe.autoProbeDetail; }

  /** ★ 2026-10-09 修复触发盲区：授权落盘/布防开启时若连接已建立，立即补跑一次
   *  DK 认证，不等下个连接窗口。
   *  实测场景：连接先建（当时 dk 为空 → autoProbeIfArmed 静默跳过），扫码授权
   *  成功落盘新 dk 后连接一直存活 —— 没有新的 CCCD 写入就不会再触发认证，
   *  出现"授权成功却永远认证不上"的假死。布防未开时本调用是无害空操作。
   *  ★ 先补订阅再触发：当前连接若还没注册下行监听/写 CCCD，盲发认证帧会
   *    收不到回信（假沉默）。armCaptureIfConnected 补订阅后，CCCD 写入成功的
   *    回调里会自然触发 autoProbeIfArmed，一个窗口都不浪费。 */
  static kickArmedProbe(): void {
    const inst: GattProbe = GattProbe.instance;
    if (!inst.connected || !inst.device) return;
    if (!inst.rxSubscribed || !inst.notifySubscribed) {
      GattProbe.armCaptureIfConnected();
      return;
    }
    inst.autoProbeIfArmed();
  }

  /**
   * 由 writeCccd 成功回调触发：布防中就立刻探测。
   * 用 setTimeout 推到下一拍，避免在 SDK 的 promise 回调栈里再发 ATT 请求。
   */
  /** ★ 诊断模式：用一把「历史钥匙」发认证帧，观察车机对它的反应。
   *  车机对这把已知旧钥匙的反应直接暴露钥匙表现状（2026-10-08 22:20 实验设计）：
   *    · 2BD8=01 → 旧钥匙至今有效 → 直接能控车（当前 dk 不是车机认的那把）
   *    · 2BD8=60 → 钥匙表还在（认识但过期）→ 没被刷机清空，缺口=注册/复活机制
   *    · 沉默/新挑战 → 连旧钥匙都不认识 → 钥匙表被清/换过（OTA 嫌疑升级）
   *
   *  ★ 2026-10-19（脱敏，对齐上游发布口径）：
   *   此处原本硬编码了开发者本人车辆的历史 DK（32 位 hex）。那是**真实车钥匙凭证**，
   *   只要源码包外发就等于把一把（历史）钥匙交出去。已置零：
   *   需要做这项诊断时，由使用者自行填入自己车辆的历史钥匙 hex，或用
   *   `scanSet('hist_dk', ...)` 从本地存储读入 —— 不要写回源码。
   */
  static histDkProbe: boolean = false;
  static readonly HIST_DK: string = '00000000000000000000000000000000';

  private autoProbeIfArmed(): void {
    // ★★★ 2026-10-21（用户：「蓝牙连接策略和官方app对齐——连接上后直接认证，
    //      指令直接走认证通道」）：**去掉布防（autoProbeArmed）门槛**。
    //   旧逻辑必须先在界面开「布防」才会认证，等于每次冷启动都要人手动拨一下，
    //   与官方 App「连上钥匙即认证」的行为不符。
    //   现在：CCCD 订阅就绪 → 只要本地有 dk（扫码授权过）就立刻跑 DK 握手认证；
    //   autoProbeBusy 继续做防重入；布防开关保留但不再拦截（开=行为不变，关=也自动认证）。
    if (GattProbe.autoProbeBusy) return;
    const dev = this.device;
    const send = this.sendChar;
    if (!dev || !send) return;
    GattProbe.autoProbeBusy = true;
    // ★ 2.04-L（Legacy 兼容版）：先判协议族 —— 老钥匙车（云端不下发 dk，只有
    //   shared_bt_password）必须走 Legacy CRC 认证，走 DK 会永远认证不过。
    const famInfo = Preferences.resolveKeyFamily();
    const dkProbe: string = Preferences.scanGet('dk').trim();
    const legacyPwd: string = Preferences.scanGet('pwd').trim();
    if (famInfo.family === 'legacy'
      || (famInfo.family === '' && dkProbe.length === 0 && legacyPwd.length > 0)) {
      Logger.add('[老钥匙] 判族=' + famInfo.family + '（' + famInfo.source + '：' + famInfo.why + '）');
      if (!LegacyAuthImpl.hasCreds()) {
        GattProbe.autoProbeResult = 'Legacy 认证未启动：' + LegacyAuthImpl.credsHint();
        GattProbe.autoProbeDetail = '请在账户页填老钥匙授权手机号（uid11，可逗号分隔多候选）。';
        GattProbe.autoProbeBusy = false;
        return;
      }
      Logger.add('[老钥匙] 订阅就绪 → 跑 Legacy 认证（CRC 明文）');
      setTimeout(() => {
        const dev2 = GattProbe.getDevice();
        const send2 = GattProbe.getSendChar();
        if (dev2 === null || send2 === null) {
          GattProbe.autoProbeBusy = false;
          return;
        }
        LegacyAuth.run(dev2, send2).then((out) => {
          GattProbe.autoProbeResult = out.title;
          GattProbe.autoProbeDetail = out.detail;
          Logger.add('[老钥匙] ' + out.title + '（自动）');
        }).catch((e: Error) => {
          GattProbe.autoProbeResult = 'Legacy 认证异常';
          GattProbe.autoProbeDetail = e.message;
          Logger.add('[老钥匙] 自动认证异常：' + e.message);
        }).finally(() => {
          GattProbe.autoProbeBusy = false;
        });
      }, 120);
      return;
    }
    Logger.add('[DK] 订阅刚就绪 → 直接跑 DK 握手认证（连接即认证，对齐官方）');
    // ★ 推到下一拍再发，避免在 SDK 的 promise 回调栈里嵌套发 ATT 请求。
    //   用静态 import 而非 import()：ArkTS 不支持动态 import()。
    // ★ 2026-10-08：本车 authBluetoothProtocol=1（DK），明文 CRC 认证已被车机沉默证伪
    //   ——布防直接跑 DK 握手认证（WatchBleCrypto 纯软件算法，dk 云端已下发）。
    setTimeout(() => {
      let dkHex: string = Preferences.scanGet('dk').trim();
      if (GattProbe.histDkProbe) {
        dkHex = GattProbe.HIST_DK;
        // ★ 2026-10-19：发布版历史钥匙已脱敏置零 —— 没填就别拿全零去撞车机
        //   （车机会当作失败挑战，污染 2BD8 诊断结论）。
        if (dkHex === '00000000000000000000000000000000') {
          GattProbe.autoProbeResult = '历史钥匙探测未启动：本版 HIST_DK 已脱敏置零';
          GattProbe.autoProbeDetail = '如需该诊断，请自行在 GattProbe.HIST_DK 填入本车历史钥匙 hex。';
          GattProbe.autoProbeBusy = false;
          Logger.add('[DK] ⚠ 诊断模式已开，但 HIST_DK 是脱敏占位值 → 跳过（请自行填入）');
          return;
        }
        Logger.add('[DK] ⚠ 诊断模式：改用自行填入的历史钥匙（前 6 位 ' +
          dkHex.substring(0, 6) + '…）');
      }
      if (dkHex.length === 0) {
        GattProbe.autoProbeResult = 'DK 认证未启动：本机没有 dk（未扫码授权）';
        GattProbe.autoProbeDetail = '请先扫码授权拿到 dk，再布防。';
        GattProbe.autoProbeBusy = false;
        return;
      }
      DkAuth.run(dev, send, dkHex).then((out) => {
        GattProbe.autoProbeResult = out.title;
        GattProbe.autoProbeDetail = out.detail;
        Logger.add('[DK] ' + out.title + '（自动）');
      }).catch((e: Error) => {
        GattProbe.autoProbeResult = 'DK 认证异常';
        GattProbe.autoProbeDetail = e.message;
        Logger.add('[DK] 自动认证异常：' + e.message);
      }).finally(() => {
        GattProbe.autoProbeBusy = false;
      });
    }, 120);
  }

  static hasControlChars(): boolean {
    return GattProbe.instance.sendChar !== null && GattProbe.instance.recvChar !== null;
  }

  /**
   * 布防/开抓取时立即补订阅（若已连接）。
   *
   * 场景：用户先建链、后开布防 —— 这时连接早于监听注册，
   * 必须在布防瞬间补上订阅与事件注册，否则认证帧就是盲发。
   */
  static armCaptureIfConnected(): void {
    // ★ 2026-10-26（移植 B 方案）：删掉 isCapturing() 前置闸门。
    //   订阅已与「抓取」解耦，这里退化成"补订阅"入口：布防时若当前连接
    //   还没订阅成功（CCCD 失败/连接早于监听注册），必须补上再发认证帧，
    //   否则就是盲发（收不到 2AD6 → 误判 keyNo 不对）。
    const inst: GattProbe = GattProbe.instance;
    if (!inst.connected) return;
    const d = inst.device;
    if (!d) return;
    // ★ 必须防重复：同一 device 上注册两次，同一帧会被解析两次，台账里出现重影。
    if (!inst.rxSubscribed) {
      try {
        d.on('BLECharacteristicChange', (ch: ble.BLECharacteristic) => {
          inst.onCharacteristicChange(ch);
        });
        inst.rxSubscribed = true;
        Logger.add('[GATT探针] 已注册下行帧监听（布防补注册）');
      } catch (e) {
        Logger.add('[GATT探针] 补注册监听异常：' + (e as Error).message);
      }
    }
    // 靠缓存的服务表重新挑特征
    if (inst.lastServices.length > 0) {
      inst.pickControlChars(inst.lastServices);
    }
    if (inst.recvChar && !inst.notifySubscribed) {
      inst.subscribeNotify();
    }
  }

  /** 单例（由 BleDaemon 持有）。 */
  private static instance: GattProbe = new GattProbe();

  /** ★ 2026-10-09 v10：对外暴露单例。
   *  此前 BleDaemon 自己 new GattProbe() 跑连接，而 static getDevice()/getSendChar()
   *  读的是本类私有的 instance —— 两个对象！车控按钮取设备/特征永远 null
   *  （10:01:57 埋点实录：session=true｜dev=false｜send=false）。
   *  BleDaemon 必须改用 getInstance() 拿同一个对象，静态读数才是活的。 */
  static getInstance(): GattProbe { return GattProbe.instance; }

  private startPoll(): void {
    this.stopPoll();
    const r = (): void => {
      if (!this.enabled || !this.connected) return;
      const d = this.device;
      if (d) {
        try {
          d.getRssiValue().then((rssi: number) => {
            // ★ v52 修复「走远不锁车」（2026-10-10 08:42 实测复盘）：
            //   旧口径 rssi>=-127 就刷新 lastAliveAt，而判定引擎把 <-95 当无效样本，
            //   结果 RSSI 落在 -96~-127 时：失联超时路径的 lastAliveAt 被持续刷新
            //   （30s 永远数不到）+ 中位数路径样本无效被提前 return → 两条锁车路全堵死。
            //   现在统一口径：lastAliveAt 只在 rssi >= RSSI_VALID_MIN（真正可通信）时刷新；
            //   lastConnRssi 保留真实读数（-127~-1），供引擎做"极弱兜底"判定。
            const readable = rssi >= -127 && rssi <= -1;
            const alive = readable && rssi >= ProximityConfig.RSSI_VALID_MIN;
            if (readable) {
              this.lastConnRssi = rssi;
              // ★ 1.97：连接态读数同样喂给远场判定（真断连前那段 -97→-105 就是它先发现的）
              this.noteSignal(rssi);
              if (alive) {
                this.lastAliveAt = Date.now();
              }
              // ★★★ 1.74 耗电治理：**不再逐样本落日志**。
              //   旧实现每 500ms 一行「RSSI=-78dBm」→ 一天 17 万行，是 app.log 撑到
              //   41MB 的主力，而 Logger 旧版每行还做一次 open/write/close。
              //   现在只在「跨过 10dB 台阶 / 可通信态翻转 / 每 60s」时记一行，
              //   排障足够（趋势看示波器与 forensics.csv，那里是逐轮采样）。
              const nowMs = Date.now();
              const aliveFlip: boolean = alive !== this.lastAliveLogged;
              if (aliveFlip || nowMs - this.lastRssiLogAt >= 60000
                || Math.abs(rssi - this.lastRssiLogged) >= 10) {
                this.lastRssiLogAt = nowMs;
                this.lastRssiLogged = rssi;
                this.lastAliveLogged = alive;
                Logger.add('[GATT探针] RSSI=' + rssi + 'dBm' + (alive ? '' : '（极弱，不可通信）'));
              }
            } else {
              if (this.lastConnRssi !== GattProbe.INVALID_RSSI) {
                Logger.add('[GATT探针] RSSI 无效（' + rssi + 'dBm）→ 本拍不参与判定');
                this.lastRssiLogged = GattProbe.INVALID_RSSI;
                this.lastRssiLogAt = Date.now();
              }
              this.lastConnRssi = GattProbe.INVALID_RSSI;
            }
          }).catch((e: Error) => {
            Logger.add('[GATT探针] getRssiValue 异常：' + e.message);
          });
        } catch (e) {
          Logger.add('[GATT探针] getRssiValue 调用异常：' + (e as Error).message);
        }
      }
      // ★ v53 夜间省电：夜里车里没人动，RSSI 500ms 采样毫无必要 → 放宽到 3s。
      //   白天不变（500ms，判定响应速度不受影响）。
      // ★ 3.16.28「常连模式」：链路常驻时 1.5s 一采（见 RSSI_POLL_ALWAYS_MS），
      //   夜间仍以夜间档优先（3s 更省）。
      const rssiMs: number = Preferences.isNightNow()
        ? GattProbe.RSSI_POLL_NIGHT_MS
        : (Preferences.alwaysConnEnabled() ? GattProbe.RSSI_POLL_ALWAYS_MS : GattProbe.RSSI_POLL_MS);
      this.rssiTimer = setTimeout(r, rssiMs) as unknown as number;
    };
    const firstMs: number = Preferences.isNightNow()
      ? GattProbe.RSSI_POLL_NIGHT_MS
      : (Preferences.alwaysConnEnabled() ? GattProbe.RSSI_POLL_ALWAYS_MS : GattProbe.RSSI_POLL_MS);
    this.rssiTimer = setTimeout(r, firstMs) as unknown as number;
  }

  private stopPoll(): void {
    if (this.rssiTimer !== null) {
      clearTimeout(this.rssiTimer);
      this.rssiTimer = null;
    }
  }

  private startAlive(): void {
    this.stopAlive();
    const r = (): void => {
      if (!this.enabled || !this.connected) return;
      this.beat();
      this.aliveTimer = setTimeout(r, GattProbe.ALIVE_POLL_MS) as unknown as number;
    };
    this.aliveTimer = setTimeout(r, GattProbe.ALIVE_POLL_MS) as unknown as number;
  }

  /** 喂一次 ATT 流量，防止车机空闲断链。 */
  private beat(): void {
    // ★ 2.04-L：Legacy 会话保鲜 —— 闲置超 5 分钟先重发 KA 帧（车机必答，重置会话计时）。
    //   发过保鲜帧本拍不再发设备名心跳 —— ATT 串行，两条并发必 busy。
    if (this.connected && this.device !== null && this.sendChar !== null
      && LegacyAuth.hasSession() && !LegacyAuth.isRunning()) {
      const dev0 = this.device;
      const send0 = this.sendChar;
      LegacyAuth.keepaliveIfNeeded(dev0, send0).then((sent: boolean): void => {
        if (!sent) { this.beatInner(); }
      }).catch((): void => {
        this.beatInner();
      });
      return;
    }
    this.beatInner();
  }

  /** 心跳本体（DK 会话保鲜 / 设备名 ATT 读 / 服务发现补发）。 */
  private beatInner(): void {
    const d = this.device;
    // ★ v27 会话保鲜：连接活着 + 会话闲置 >5min → 主动重新认证刷新车机会话。
    //   实证依据（18:47-18:57）：会话闲置 ~7 分钟后车机进入 24s 周期踢线模式
    //   （信号 -62~-79 照踢，与距离无关）——定期重新认证重置车机计时器。
    //   未连接时静默跳过（无通道可发，零影响）；布防关闭时尊重用户设置。
    if (this.connected && this.device !== null && this.sendChar !== null
      && DkAuth.hasSession()
      && Date.now() - DkAuth.getLastAuthOkAt() > 5 * 60 * 1000
      && !DkAuth.isRunning()
      && Preferences.scanGet('dk').length > 0) {
      Logger.add('[GATT探针] 会话闲置超 5 分钟 → 主动重新认证（保鲜，防周期踢线）');
      DkAuth.run(this.device, this.sendChar, Preferences.scanGet('dk').trim())
        .then((out: { title: string }) => {
          Logger.add('[GATT探针] 保鲜认证：' + out.title);
        })
        .catch((e: Error) => {
          Logger.add('[GATT探针] 保鲜认证异常：' + e.message);
        });
      return; // 本拍让位给认证（认证自带 ATT 流量，无需再发心跳）
    }
    // ★ v52 布防加固（2026-10-10 08:26 实测缺口）：旧保鲜逻辑只在"已有会话且闲置
    //   超5min"时重认证；某窗口认证失败（车机没理）但连接未断时，hasSession()==false
    //   → 永远不会重试，要等断开重连才有下一次。这里补：已连接+无会话+有dk+布防开
    //   → 60s 去抖后主动重试认证。
    if (this.connected && this.device !== null && this.sendChar !== null
      && !DkAuth.hasSession() && !DkAuth.isRunning()
      && GattProbe.isAutoProbeArmed()
      && Preferences.scanGet('dk').trim().length > 0
      && Date.now() - this.lastNoSessAuthAt > 60 * 1000) {
      this.lastNoSessAuthAt = Date.now();
      Logger.add('[GATT探针] 已连接但无 DK 会话 → 主动重试认证（60s 去抖）');
      DkAuth.run(this.device, this.sendChar, Preferences.scanGet('dk').trim())
        .then((out: { title: string }) => {
          Logger.add('[GATT探针] 无会话重试：' + out.title);
        })
        .catch((e: Error) => {
          Logger.add('[GATT探针] 无会话重试异常：' + e.message);
        });
      return;
    }
    this.beatOnce(d);
  }

  /** 心跳本体（原 beat 逻辑）。 */
  private beatOnce(d: ble.GattClientDevice | null): void {
    if (!d) return;
    if (!this.serviceDiscovered) {
      // 服务还没发现成功 → 用重发服务发现顶上（同样是 ATT 流量）
      this.discoverServices();
      return;
    }
    try {
      d.getDeviceName().then((name: string) => {
        this.onBeatResult(true, name);
      }).catch((e: Error) => {
        this.onBeatResult(false, '');
      });
    } catch (e) {
      this.onBeatResult(false, '');
    }
  }

  private onBeatResult(ok: boolean, name: string): void {
    if (ok) {
      this.aliveRetry = 0;
      // ★ 2026-10-19（对齐上游 v60.2）：心跳 OK **不再无条件续命** ——
      //   lastAliveAt 只在「RSSI 真正可通信」时刷新，与 startPoll 的 v52 口径统一。
      //
      //   why：RSSI 已跌破 -95（人确实走远了）但 ATT 还能读到设备名时，
      //   旧写法每 30s 一次心跳就把失联计时清零 ⇒ CONN_LOST_LOCK_MS(30s) 永远数不满
      //   ⇒ 「走远 → 失联超时锁车」这条路被彻底堵死，只剩阈值判定一条腿，
      //   信号抖动/反射时实测会漏锁。
      if (this.lastConnRssi !== GattProbe.INVALID_RSSI
        && this.lastConnRssi >= ProximityConfig.RSSI_VALID_MIN) {
        this.lastAliveAt = Date.now();
        Logger.add('[GATT探针] ♥ 心跳 OK（' + name + '，RSSI=' + this.lastConnRssi + '）→ 续命');
      } else {
        // 链路通但信号已弱到不可用：不续命，让失联计时继续走（该锁就锁）。
        Logger.add('[GATT探针] ♥ 心跳 OK 但信号不可通信（RSSI=' +
          (this.lastConnRssi === GattProbe.INVALID_RSSI ? '无读数' : String(this.lastConnRssi)) +
          '）→ 不续命，失联计时继续');
      }
      return;
    }
    this.aliveRetry++;
    if (this.aliveRetry <= GattProbe.ALIVE_RETRY_MAX) {
      Logger.add('[GATT探针] ♥ 心跳失败 → ' + GattProbe.ALIVE_RETRY_MS + 'ms 后补发第 ' + this.aliveRetry + ' 次');
      setTimeout(() => {
        if (this.enabled && this.connected) {
          this.beat();
        }
      }, GattProbe.ALIVE_RETRY_MS);
    } else {
      Logger.add('[GATT探针] ♥ 心跳失败 → 已连补 ' + GattProbe.ALIVE_RETRY_MAX + ' 次仍不通，等断开通知走重连');
    }
  }

  private stopAlive(): void {
    if (this.aliveTimer !== null) {
      clearTimeout(this.aliveTimer);
      this.aliveTimer = null;
    }
  }
}
