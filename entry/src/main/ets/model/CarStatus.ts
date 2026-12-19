/**
 * 车况模型。
 *
 * ⚠ 字段口径严格照安卓 BydLocal.toAppBrief（权威来源），**都是顶层平铺键**：
 *   · 门锁 = leftFrontDoorLock… **全部==2** 才算已锁（2=已锁/1=未锁/0或缺失=未上报）
 *   · 车门 = leftFrontDoor…（0=关/1=开）—— **与门锁是两套独立键**，混用会导致
 *      「四个门都锁着却显示 4 扇开启」（安卓踩过这个坑）
 *   · 车窗 = leftFrontWindow… **1=已关 / 0=已开，与门锁相反**
 *   · 空调 realtime 不推，来自 /control/rc/getStatusNow 的 ac_switch
 *
 * 三态编码（boolean/null 在 ArkTS 不好用，统一用 number）：1=是 / 0=否 / -1=未知。
 * 数值型未知一律 -1，UI 显示"--"。
 */
export const UNKNOWN = -1;
export const YES = 1;
export const NO = 0;

/** 比亚迪云对"传感器没数据"会给魔法数字（温度 -129/-999），过滤掉。 */
export const SENTINEL_FILTER: number = -100;

export interface CarStatus {
  // —— 三态门类——
  locked: number;        // 车门已上锁（门锁，非车门开合）
  doorClosed: number;    // 四门关闭（开合，与门锁分开）
  /**
   * ★ 2.05：四门开合的**逐扇统计**（对齐安卓 CarStateGate / toAppBrief）。
   *   doorKnownN = 明确上报（0/1）的门数；doorOpenN = 明确开着的门数。
   *   没有这两个字段时，锁车只能判断"四门全关"，无法回答"几扇开着"，
   *   也就做不了安卓那套「五门未关拒绝锁车 + 新鲜读数优先」。
   */
  doorKnownN: number;
  doorOpenN: number;
  windowClosed: number;  // 车窗关闭
  /**
   * ★ 2026-10-24（用户「车况详情中的车窗状态读取云端车辆车窗状态」）：
   * 云端逐扇车窗的统计。编码照官方 BydLocal.kt 实测口径（pybyd WindowState）：
   * **1=已关 / 2=开启 / -1=未上报（按关）/ 0=未上报（不采信）**。
   * winKnownN = 逐扇明确上报（1/2）的窗数（-1 = 一扇都没明确上报）。
   */
  winKnownN: number;
  /** 明确开着的窗数（值=2；与门锁语义相反，勿按 0/1 口径解析）。 */
  winOpenN: number;
  trunkClosed: number;   // 后备箱关闭
  engineOn: number;      // 动力系统运行
  acOn: number;          // 空调开启
  // —— 数值类（-1 = 未取到）——
  battery: number;       // 电量 %
  rangeKm: number;       // 纯电续航 km
  fuelPercent: number;   // 油量 %
  fuelRangeKm: number;   // 燃油续航 km
  odometerKm: number;    // 总里程 km
  hevMileageKm: number;  // HEV 里程 km
  speedKmh: number;      // 车速 km/h
  /**
   * ★ 2026-10-20（用户：「车辆行驶状态刷新不及时，停车后因为车辆显示行驶状态，
   *   导致锁车指令不执行」）：**最后一次「亲眼看到车在动」的本地时刻**（epoch ms，0=从未）。
   *
   * 为什么不能只看 speedKmh：
   *   锁车判定旧代码是 `csFresh && cs.speedKmh > 3`，而 csFresh 用的是 **updateAt**
   *   （=我本地什么时候拉的接口），不是云端数据时刻。车停好熄火后车机休眠，
   *   云端接口**照样每次都成功返回**，只是把「停车前那一帧」原样再发一遍 ——
   *   于是 updateAt 永远是刚刚、speedKmh 永远是 20km/h、`>3` 恒成立 →
   *   人下车走远 10 米，自动锁车永远被「车辆行驶中」拦掉，锁车指令根本不发。
   *
   * 语义：只有**拿到一帧新鲜的、并且测到车速>3 的数据**时，才把此刻写进 movingAt。
   *   判定改成「Date.now() - movingAt < STOP_CONFIRM_MS」——即「最近 N 秒内确实看到车在动」，
   *   车真停了，movingAt 不再刷新，N 秒后自然放行锁车；陈旧帧 / 空壳帧不刷这个值。
   */
  movingAt: number;
  consume: number;       // 平均能耗
  inCarTemp: number;     // 座舱温度 ℃
  outCarTemp: number;    // 车外温度 ℃
  acSetTemp: number;     // 空调设定温度 ℃
  coolantTemp: number;   // 冷却液温度 ℃
  // —— 胎压 kPa（4 轮，-1 = 未取到）——
  tireFL: number;
  tireFR: number;
  tireRL: number;
  tireRR: number;
  // —— 其他——
  /** 是否**真的在充电**。严格照安卓 toAppBrief：只有 chargeState==1 才是 true。
   *  ⚠ 旧实现写 `chargeState > 0`，于是 chargeState=15（插枪未充/充满待拔）也被算成
   *  「正在充电」——用户实测「充电状态反馈不对」的直接原因。 */
  charging: number;
  /** chargeState 原始值（0 未充 / 1 充电中 / 15 插枪…），诊断与 UI 分档用。 */
  chargeRaw: number;
  /** 充电枪是否插着（chargeGunConnectStatus==1）。 */
  chargeGun: number;
  /** 充电分档：charging / gun（插枪未充） / off / unknown —— 与安卓 charge_phase 一致。 */
  chargePhase: string;
  /** 充电功率（rate），仅 charging 时有意义。 */
  chargeRate: number;
  /** 云端充电提示（smallUiSmartChargeTips，如「正在充电中」）。 */
  chargeTip: string;
  chargeLeftMin: number; // 剩余充电分钟，-1 = 未取到
  /** powerGear 原始挡位（1=OFF / 3=READY，其余未定义）。 */
  powerGear: number;
  /** vehicleState 原始值（云端整车状态码）。 */
  vehState: number;
  online: number;        // 车机在线（1 在线 / 0 离线）
  /** ★ 2026-10-17：本轮是空壳合并帧（数值沿用上一份好数据）⇒ 顶栏标「（缓存）」。 */
  staleFrame?: boolean;
  dataTime: number;      // 云端数据时间戳（秒）
  updateAt: number;      // 本地取到时间（epoch ms，0 = 从未取到）
  source: string;        // 数据来源：比亚迪云 / ble / 未获取
}

export function emptyStatus(): CarStatus {
  return {
    locked: UNKNOWN,
    doorClosed: UNKNOWN,
    doorKnownN: -1,
    doorOpenN: -1,
    windowClosed: UNKNOWN,
    winKnownN: -1,
    winOpenN: -1,
    trunkClosed: UNKNOWN,
    engineOn: UNKNOWN,
    acOn: UNKNOWN,
    battery: -1,
    rangeKm: -1,
    fuelPercent: -1,
    fuelRangeKm: -1,
    odometerKm: -1,
    hevMileageKm: -1,
    speedKmh: -1,
    movingAt: 0,
    consume: -1,
    inCarTemp: -1,
    outCarTemp: -1,
    acSetTemp: -1,
    coolantTemp: -1,
    tireFL: -1,
    tireFR: -1,
    tireRL: -1,
    tireRR: -1,
    charging: UNKNOWN,
    chargeRaw: -1,
    chargeGun: UNKNOWN,
    chargePhase: 'unknown',
    chargeRate: -1,
    chargeTip: '',
    chargeLeftMin: -1,
    powerGear: -1,
    vehState: -1,
    online: UNKNOWN,
    dataTime: 0,
    updateAt: 0,
    source: '未获取',
  };
}

/** 三态转显示文本。 */
export function triText(v: number, yesText: string, noText: string): string {
  if (v === YES) return yesText;
  if (v === NO) return noText;
  return '—';
}

/** 车况是否"有效"（至少取到过一次）。 */
export function statusValid(s: CarStatus): boolean {
  return s.updateAt > 0;
}

/**
 * ★ v53 新增：车况**新鲜度**判定。
 *
 * 为什么要单独一层：`statusValid` 只检查 updateAt>0，即"曾经取到过"，
 * 于是 **10 小时前的缓存也算有效**。v52 的 seedNearIfUnlocked 就栽在这：
 * 进程重启时读到 10 小时前的"未锁"缓存 → 立刻播种 NEAR → 随后可触发**误锁**。
 *
 * ⚠ 注意：这是本地"我什么时候取的"（updateAt），不是云端 dataTime。
 * 后者是车机上报时刻，可能因休眠而陈旧；用 updateAt 判断"我的缓存新不新"才对。
 *
 * @param maxAgeMs 最大可接受时长（ms），默认 5 分钟
 */
export function statusFresh(s: CarStatus, maxAgeMs: number = 5 * 60 * 1000): boolean {
  if (s.updateAt <= 0) return false;
  return (Date.now() - s.updateAt) <= maxAgeMs;
}

/** 车况年龄（秒）；从未取到返回 -1。 */
export function statusAgeSec(s: CarStatus): number {
  if (s.updateAt <= 0) return -1;
  return Math.floor((Date.now() - s.updateAt) / 1000);
}

/** 数值型取不到时统一显示 "--"。 */
export function numOr(v: number, suffix: string): string {
  if (v < 0) return '--';
  return suffix.length > 0 ? Math.round(v) + suffix : '' + Math.round(v);
}

/** 车况摘要（通知 / 日志 / toast 用一行话）。 */
export function statusBrief(s: CarStatus): string {
  if (!statusValid(s)) return '车况未知';
  const parts: string[] = [];
  parts.push(triText(s.locked, '已锁', '未锁'));
  if (s.battery >= 0) parts.push('电量 ' + Math.round(s.battery) + '%');
  if (s.rangeKm >= 0) parts.push('续航 ' + Math.round(s.rangeKm) + 'km');
  return parts.join(' · ');
}

/** Hero 卡四个大指标（照安卓 .hero-metric 的四格）。 */
export interface Metric {
  val: string;
  key: string;
  /** 单位（% / km），紧跟数值显示；无单位为空串。 */
  unit: string;
}

export function heroMetrics(s: CarStatus): Metric[] {
  return [
    { val: numOr(s.battery, ''), key: '电量', unit: s.battery < 0 ? '' : '%' },
    { val: numOr(s.rangeKm, ''), key: '纯电续航', unit: s.rangeKm < 0 ? '' : 'km' },
    { val: numOr(s.fuelPercent, ''), key: '油量', unit: s.fuelPercent < 0 ? '' : '%' },
    { val: numOr(s.fuelRangeKm, ''), key: '燃油续航', unit: s.fuelRangeKm < 0 ? '' : 'km' },
  ];
}
