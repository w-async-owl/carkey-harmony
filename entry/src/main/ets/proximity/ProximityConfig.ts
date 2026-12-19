/**
 * 邻近判定常量。
 *
 * ★ v53 调整依据（全部有外部实证，详见《蓝牙自动锁车解锁优化方案_v53.md》）：
 *
 *  1) **补 EMA**（Springer 10.1007/s44430-026-00041-5，13 组真机实测）：
 *     正确流水线是「扫描窗聚合 → 中值滤波 → EMA 平滑」，α=0.4 平衡稳定与响应；
 *     α=0.6 噪声残留、α=0.2 响应滞后（实测 Navigating 超时增多）。我们此前**只有中值**。
 *
 *  2) **near/far 统一口径**：原来 near 用「最新样本 rawConn」、far 用「中位数 med」，
 *     同一判定两套口径 = 阈值附近会自相矛盾。v53 起 near/far/weak 全部用 EMA 值。
 *
 *  3) **自适应有效下界**（CSDN 162259950「场景降维」+ PLOS 10.1371/journal.pdig.0000774
 *     滤波后 10m 处 σ 仅 1.56-1.90dB）：地下车库整体比露天低 15-25dB，
 *     固定 -95 在车库等于「永远无效」。改为 median-12 自适应。
 *
 *  4) **概率窗口确认**（Springer 同文：13 组实测中 8 组出现反射尖峰，
 *     单次确认会误判；多次确认计数器"先复位再确认"是正确形态）：
 *     锁车由「连续 6 轮」升级为「12 轮窗口内 ≥10 轮判远」。
 *
 *  5) **门限宽度收窄到 6dB**：原 enter -70 / exit -80 宽 10dB，
 *     过滤后噪声只有 ±2dB（PLOS），宽带宽纯粹浪费响应速度。
 *     但**保守起见保留可调**，默认值只收窄到 6dB。
 *
 * 6) **BOOTSTRAP 态**：解决"车况拉不到 → UNKNOWN 永久吸收 → 永不锁车也不解锁"。
 */
export class ProximityConfig {
  /**
   * 判定轮询间隔。★ v54：500ms → 250ms（对标 IIFAA 无感方案的方向；
   * 业界 20-50 采样/秒在手表功耗约束下不现实，4/s 是响应与功耗的平衡点）。
   * 收益：中值/EMA 响应延迟约减半，野值过滤样本密度翻倍。
   */
  static readonly SCAN_ROUND_MS = 250;

  /** 中位数窗口长度。★ v54：6→8 个样本（250ms/样本 ≈ 2 秒窗，与 v53 的 3 秒同量级）。 */
  static readonly CONN_WINDOW = 8;

  /**
   * ★ v53：EMA 系数。0.4 = Springer 13 组实测的平衡点。
   *   越大越跟手但噪声残留，越小越平滑但解锁变慢。
   *   ★ v56b：0.4 → 0.5（用户反馈走远锁车偏慢；EMA 衰减是锁车延迟大头，
   *   0.5 双向提速 1~2 秒，噪声残留仍远低于 0.6 的劣化点）。
   */
  static EMA_ALPHA = 0.5;

  /**
   * ★ v53：概率窗口（锁车用，抗反射尖峰）。
   *   ★ v54：12/10 轮@500ms → 24/20 轮@250ms（时间语义不变：6 秒窗内 ≥20 轮判远，
   *   容忍 4 轮=2 秒抖动）。
   *   ★ v56b：24/20 → 18/15（4.5 秒窗内 ≥15 轮，容忍 3 轮=0.75 秒抖动；
   *   兜底补锁最多省 1.5 秒。车内误锁由 v56 车况守卫兜底，不再靠拖时间防）。
   */
  static readonly FAR_WINDOW_ROUNDS = 18;
  static readonly FAR_WINDOW_HITS = 15;

  /** 连续 N 轮（EMA ≥ 进入阈值）才判「靠近」→ 解锁。★ v53 由 Preferences 覆盖（死配置已接通）。 */
  static readonly CONN_NEAR_CONFIRM = 2;

  /** 连续 N 轮（EMA ≤ 离开阈值）才判「远离」→ 锁车（概率窗口之外的快速兜底）。
   *  ★ v56b：4 → 3（省 0.25 秒；抗抖由概率窗口兜底）。 */
  static CONN_FAR_CONFIRM = 3;

  /** 连接失联多久 → 判「走远」→ 锁车（断连本身就是人离开的强信号）。 */
  static CONN_LOST_LOCK_MS = 30 * 1000;

  // ══════════ ★ 2026-10-17 波形采样调整（对齐安卓 AdvancedConfig 12 项）══════════
  //   此前鸿蒙只接了 3 项（EMA / 失联锁车 / 锁车确认），安卓表里另外 9 项
  //   **引擎侧压根没有对应实现**，H5 白名单里虽有名字但原生不下发 ⇒ 界面不显示。
  //   这里补齐真实落点；每项都真的改变判定/波形，不做假开关。

  /** scan.advFallbackMs：一帧广播信号的有效期（ms）。过期即视为「没信号」。 */
  static ADV_FALLBACK_MS = 45 * 1000;

  /** prox.outlierDb：抗干扰强度。偏离窗口中位数超过此值 → 判为脉冲干扰丢弃。 */
  static OUTLIER_DB = 12;

  /** prox.stepJumpDb：突变过滤。相邻净化样本单步差超过此值 → 按 ±此值夹住。 */
  static STEP_JUMP_DB = 10;

  /** prox.curvFilterDb：波形曲率平滑。二阶差分超过此值 → 向上一帧回拉一半。 */
  static CURV_FILTER_DB = 6;

  /** prox.curvNearMaxDb：走近平滑门限。首次上穿进入阈值时允许的最大弯折（dB）。 */
  static CURV_NEAR_MAX_DB = 8;

  /** prox.curvFarMaxDb：走远平滑门限。首次下穿离开阈值时允许的最大弯折（dB）。
   *  人离开是「衰减+遮挡+多径」，弯折天然比走近大，默认比近端宽。 */
  static CURV_FAR_MAX_DB = 14;

  /** scan.autoActionCooldownMs：两次自动动作的最小间隔（0 = 不限制）。 */
  static AUTO_ACTION_COOLDOWN_MS = 8 * 1000;

  /** scan.lockCooldownMs：两次**成功自动锁车**的最小间隔（锁车不可逆，单独更长）。 */
  static LOCK_COOLDOWN_MS = 30 * 1000;

  /**
   * ★ 2026-10-20（用户：「车辆行驶状态刷新不及时，停车后因为车辆显示行驶状态，
   *   导致锁车指令不执行，请修复」）：
   *   判定「车还在动」的**宽限期** —— 只有最近这么多毫秒内**真的观测到车速>3km/h**
   *   （且那帧数据本身是新的，见 CloudController.parseRealtime 的 movingAt），
   *   才拦自动锁车；超过这个时长说明车早停了，正常锁车。
   *
   *   为什么需要这层：车停/熄火后车机休眠，云端接口照样返回成功，但内容是
   *   「停车前那一帧」（车速恒 20km/h、dataTime 不前进）。旧代码 `speedKmh>3` 直接拦，
   *   于是人下车走远也永远不锁 —— 这就是用户报告的现象。
   *
   *   取值：75s。要大于车机上报周期（停车前最后一帧的正常间隔，约 30~60s），
   *   否则正常行驶途中会因两帧间隔而误判「车已停」→ 行驶中误锁（绝对禁止）；
   *   又不能太大，否则停车后要干等太久才锁车（走远的判定本来就要几秒到几十秒）。
   */
  static readonly STOP_CONFIRM_MS = 75 * 1000;

  /**
   * ★ 2026-10-23（对齐上游 3.15.50「后备箱开启拒绝锁车」）：最近一次**观测到后备箱
   *   开启**后的这段时长内，拒绝一切自动锁车（防夹）。
   *
   * 为什么是 15 分钟的**长记忆**：
   *   人走近车、开后备箱取放物品 → 走远触发离开锁车时，车况可能已经停止刷新
   *   （车机休眠），此刻缓存里 trunkClosed 可能停留在旧值。若只在「当下帧」判
   *   trunk 开启，人一走远就查不到了 ⇒ 防夹失效。上游用 15 分钟独立记忆：
   *   只要 15 分钟内**曾经看到过**后备箱开着，自动锁车一律不执行（手动锁车不受限，
   *   用户明确点「锁车」视为知情）。
   */
  static readonly TRUNK_OPEN_LOCK_BLOCK_MS = 15 * 60 * 1000;

  /** keepalive.screenScan：息屏/后台是否保持扫描与判定（假 ⇒ 退后台即停守护）。 */
  static SCREEN_KEEPALIVE = true;

  /** 主循环上一轮间隔超过此值 = 刚被系统冻结过 → 该轮失联判据不可信。 */
  static readonly CONN_FREEZE_GAP_MS = 5 * 1000;

  /**
   * ★ v53：有效 RSSI 下界的**兜底固定值**（自适应算不出时的初始值）。
   *   自适应后仅在窗口样本不足时使用。
   */
  static readonly RSSI_VALID_MIN = -95;

  /**
   * ★ v53：自适应下界的偏移量。
   *   floor = median(90s 内可读样本) - FLOOR_OFFSET。
   *   取 12dB 是**保守值**（宁可慢锁不误锁）；调到 9dB 更快但误锁风险上升。
   */
  static readonly FLOOR_OFFSET = 12;

  /** 自适应窗口长度。★ v54：180@500ms → 360@250ms（时间语义 90 秒不变）。 */
  static readonly FLOOR_WINDOW = 360;

  /**
   * ★ v53：BOOTSTRAP 态下的 FAR 确认要求。
   *   从未见过 NEAR 时不能直接信"远"（可能是启动时人就在远处，而车其实锁着）。
   *   三个条件缺一不可：
   *     ① 连续 BOOTSTRAP_FAR_CONFIRM 轮判远
   *     ② 最近 BOOTSTRAP_FRAME_WINDOW_MS 内收到过车机帧（证明车在线且链路真实）
   *     ③ 当前没有 pending 控车
   */
  static readonly BOOTSTRAP_FAR_CONFIRM = 12; // ★ v54：6@500ms → 12@250ms（时间语义 3s 不变）
  static readonly BOOTSTRAP_FRAME_WINDOW_MS = 60 * 1000;

  /** 无效 RSSI 哨兵。 */
  static readonly RSSI_INVALID = 100;

  /** 默认阈值（用户可调）。★ v53 门限带宽由 10dB 收窄为 6dB。 */
  static readonly DEFAULT_ENTER = -70;
  static readonly DEFAULT_MID = -75;
  static readonly DEFAULT_EXIT = -76;

  /** 自适应下界的兜底下界（防止 median 极小时算出过宽的有效区）。 */
  static readonly FLOOR_MIN = -100;
  /**
   * ★ v53 修正（实测发现的严重缺陷）：自适应下界的**上限**。
   *
   * 原来写 -80 —— 但 DEFAULT_EXIT = -76，floor=-80 比判远阈值还弱，
   * 后果是：只要曾经靠近过车（强信号把 floor 窗口灌满），
   * floor 就会被 clamp 到 -80，此后任何弱于 -80 的读数（含正常的走远 -88/-90）
   * 都被判为"不可通信" → EMA 断供 → **永远读不到信号 → 再也不会锁车**。
   * 这与 v52 早上"走远不锁车"是同一个坑，自适应 floor 反而放大了它。
   *
   * 正确约束：floor 必须**显著弱于判远阈值**，否则判远路径不可达。
   * 取 -92（比 EXIT 弱 16dB）→ 走远的 -85/-90 仍可读、能判远；
   * 只有真正读不到的 -95/-99 才被当无效。
   */
  static readonly FLOOR_MAX = -92;

  /**
   * ★ v53 修正：自适应下界相对判远阈值必须留的余量（dB）。
   *   floor ≤ DEFAULT_EXIT - FLOOR_EXIT_GAP，即 floor 最强也只能是 -84。
   *   这样"信号可读"与"能判远"永远同时成立，杜绝自锁死。
   */
  static readonly FLOOR_EXIT_GAP = 8;

  // ══════════ ★ v54 趋势判定（斜率）══════════════════════════════════
  /**
   * 趋势窗长度：斜率 = (当前 EMA − 窗首 EMA) / 窗时长（dB/s）。
   * 8 秒窗兼顾响应与噪声（PLOS：滤波后 σ≈1.6-1.9dB，8s 上噪声贡献 <0.7dB/s）。
   */
  static readonly TREND_WINDOW_MS = 8 * 1000;
  /** 走近趋势门槛：nearStreak 期间斜率 ≥ 此值（信号增强中）→ 确认轮数减 2（快速解锁）。 */
  static readonly TREND_UP_MIN = 0.5;
  /** 走远期间信号回升门槛：斜率 ≥ 此值视为"遮挡恢复/折返"，quickHit 快速锁车停用（窗口路径仍在）。 */
  static readonly TREND_RECOVER_MIN = 0.5;
  /**
   * ★ 3.16.22「趋势解锁」：窗内净提升门槛（dB）。
   * 手机揣兜 / 被遮挡整体弱 10~15dB 时，不再要求上穿绝对进入阈值线，
   * 只要「当前 EMA − 窗内最低值」≥ 本值就认走近。只放宽解锁（安全方向）。
   */
  static readonly TREND_NEAR_GAIN_DB = 8;
  /**
   * ★ 3.16.22「趋势解锁」：趋势窗内样本至少铺开的时长（ms）。
   * 跨度太短时"窗内最低值"基本等于刚刚过去的一瞬，净提升虚高，
   * 曲率门也形同虚设。取 4s 保底（用户可把跨度调到 5~300s，本条只在极短窗生效）。
   */
  static readonly NEAR_TREND_MIN_SPAN_MS = 4 * 1000;

  // ══════════ ★ v54 车内骤降守卫（19:06 误锁事故的回归护栏）══════════
  /**
   * "强靠近"EMA 门限：≥ 此值视为已确认贴近锚点（19:06 实录车旁 EMA≈-58）。
   */
  static readonly STRONG_NEAR_RSSI = -65;
  /** 骤降回看窗：强靠近后此时间内跳水才算"入车型骤降"（走远是 1-3 分钟缓降）。 */
  static readonly PLUNGE_WINDOW_MS = 60 * 1000;
  /** 骤降幅度门槛：相对强靠近值下跌 ≥ 此值（19:06 实录 -58→-83 = 25dB）。 */
  static readonly PLUNGE_DROP_DB = 15;
  /** 骤降怀疑窗：窗内 quickHit 快速锁停用（概率窗口路径仍在，真走远最多晚 ~4s 补锁）。
   *  ★ 设计取舍：纯 RSSI 无法区分"坐进车内"与"快步走远"（19:06 实录 EMA -83
   *  vs 18:52 走远锁车 EMA -84，重叠），故本守卫只治"瞬态遮挡假远离"
   *  （v53 下 1 秒就 quickHit 误锁），长时间坐车内仍需方案 A（云端车况守卫）。 */
  static readonly PLUNGE_HOLD_MS = 10 * 1000;
}