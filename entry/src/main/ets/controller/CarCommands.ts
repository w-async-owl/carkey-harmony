import { BydBleConstants } from '../ble/BydBleConstants';

/**
 * 控车指令表（单一事实来源）。
 *
 * 原 App 的指令散落在 WebBridge 的 BLE_CMD_* / BydCloud 的 cmd 字符串里，
 * 这里统一成一张表：UI 只认 action，通道（蓝牙 / 云端）各自用自己那列码值。
 * 新增指令只需在这里加一行，UI 与两条通道自动生效。
 */
export type CarAction =
  'unlock' | 'lock' | 'trunk' | 'trunkClose' | 'window' | 'airVent' | 'flash' | 'find' |
  'start' | 'stall' | 'acOn' | 'acOff' | 'bookingAir';

export interface CommandSpec {
  action: CarAction;
  label: string;      // 中文名（UI / 台账用）
  /**
   * 云端指令码 —— **必须逐字照抄安卓 BydCar.CMDS**。
   * 官方云按 schema 校验，写成自定义短码（如 'flash'）会被回 code=2 网络繁忙。
   */
  cloudCmd: string;
  /** 部分指令还要带functionNo（安卓 CMDS 表的第二列），null = 不带。 */
  functionNo: string;
  /**
   * 下发端点覆盖（不填 = 默认 `/control/rc/remoteControl`）。
   *
   * ★ 2026-10-17 真机修复（"熄火失败：code=2 网络繁忙"）：
   *   安卓 `BydCar.sendCommand` 对 `name == "off"` **单独分流**：
   *     `powerOff(...)` → 端点 `/control/vehicleCommon/remotePowerOff`，
   *     commandType 用 **"REMOTEPOWER"**（不是表里的 VPDREMOTEPOWER）。
   *   见 BydCar.java:1405-1409 与 BydCloud.EP_POWER_OFF。
   *   用 remoteControl 端点发熄火，官方云一律回 code=2「网络繁忙」。
   */
  ctrlPath?: string;
  /**
   * 蓝牙控车码。★ v11 勘误与口径（2026-10-09，安卓 CALIBRATED_CODES 实证）：
   *   - DK 真机标定：0x05 解锁 / 0x07 锁 / 0x1a 开尾箱 / 0x18 关尾箱 / 0x0a 寻车 / 0x09 熄火；
   *   - **0 = 未标定哨兵**：DkCarController 白名单必拒 → ControlChannel 自动走云端。
   *     （此前 trunk=0x11/find=0x14/flash=0x13/start=0x08/acOn=0x0b 均为
   *      WebBridge 旧值，从未在 DK 模式标定；window 的 0x1a 实为开尾箱，已除名。）
   *   - stall(0x09) 2026-10-27 本车实测熄火成功 → 2026-10-28 入内置白名单，可直发；
   *   - window(0x0c) 2026-10-28 按用户指令入内置白名单，可直发；
   *   - acOff(0x0c) 与 window 同值的历史旧码，未标定（实测车不断电），DK 禁直发。
   */
  bleCmd: number;
  /**
   * 是否需要控车 PIN。解锁/锁车/启动等涉及车辆安全的指令必须带 PIN；
   * 闪灯/寻车/车况查询不需要。
   */
  needPin: boolean;
  /** 高危指令：UI 需二次确认（启动、开尾箱会在无人看管时改变车辆状态）。 */
  risky: boolean;
}

export const COMMANDS: CommandSpec[] = [
  {
    action: 'unlock', label: '解锁', cloudCmd: 'OPENDOOR', functionNo: '1006',
    bleCmd: BydBleConstants.CMD_UNLOCK, needPin: true, risky: false
  },
  {
    action: 'lock', label: '上锁', cloudCmd: 'LOCKDOOR', functionNo: '1005',
    bleCmd: BydBleConstants.CMD_LOCK, needPin: true, risky: false
  },
  {
    action: 'trunk', label: '开尾箱', cloudCmd: 'OPENTRUNK', functionNo: '',
    bleCmd: BydBleConstants.CMD_TRUNK_OPEN, needPin: true, risky: true
  },
  {
    // ★ 2026-10-17 真机修复：H5 的 trunk_close 此前被 mapAction 一并映射到 'trunk'
    //   ⇒ 点「关后备箱」实际发的是 OPENTRUNK / 0x1a（**开**尾箱）。安卓 BydCar.CMDS
    //   里 trunk_close 是独立一项（CLOSETRUNK，无 functionNo，BLE 0x18 已真机标定）。
    action: 'trunkClose', label: '关尾箱', cloudCmd: 'CLOSETRUNK', functionNo: '',
    bleCmd: BydBleConstants.CMD_TRUNK_CLOSE, needPin: true, risky: false
  },
  {
    // ★ 2026-10-27：界面「车窗透气」按钮发的是 air_vent，此前 mapAction 返回 null
    //   ⇒ 直接判"未知指令"，按钮点了没任何反应。云端码取安卓 WatchCloud.CMD_TYPE
    //   的 air_vent → DOWNWINDOW；BLE 未标定 ⇒ bleCmd=0 由 ControlChannel 自动走云端。
    action: 'airVent', label: '车窗透气', cloudCmd: 'DOWNWINDOW', functionNo: '',
    bleCmd: 0, needPin: false, risky: false
  },
  {
    // ★ 2026-10-28（用户：「将关车窗动作的的DK码：0x0C放到内置白名单」）：
    //   关车窗 0x0C 入内置白名单 → 蓝牙直发；云端 1026 兜底不变。
    //   ⚠ 该码此前车边试过一次、被判「不是关窗」，用户复查后仍指定 0x0C —— 若实车
    //   「回执 ✓ 但窗不动」，把这一行改回哨兵 0 即可回滚（白名单按动作判定，
    //   改 bleCmd 不会影响 acOff）。
    action: 'window', label: '关车窗', cloudCmd: 'CLOSEWINDOW', functionNo: '1026',
    bleCmd: BydBleConstants.CMD_WINDOW_CLOSE, needPin: false, risky: false
  },
  {
    // ★ 2026-10-30（用户：「将闪灯动作的DK码：0x16放到内置白名单」）：
    //   闪灯 0x16 入内置白名单 → 蓝牙可用时直发；云端 1008（FLASHLIGHTNOWHISTLE）兜底不变。
    action: 'flash', label: '闪灯', cloudCmd: 'FLASHLIGHTNOWHISTLE', functionNo: '1008',
    bleCmd: BydBleConstants.CMD_FLASH, needPin: false, risky: false
  },
  {
    action: 'find', label: '寻车', cloudCmd: 'FINDCAR', functionNo: '1007',
    bleCmd: BydBleConstants.CMD_FIND, needPin: false, risky: false
  },
  {
    action: 'start', label: '启动', cloudCmd: 'RUNENGINENODRIVE', functionNo: '',
    bleCmd: 0, needPin: true, risky: true
  },
  {
    // ★ 2026-10-17 真机修复（熄火 code=2）：安卓对熄火走**独立端点**
    //   `POST /control/vehicleCommon/remotePowerOff`，commandType = "REMOTEPOWER"
    //   （BydCar.java:1405 `powerOff()` / BydCloud.EP_POWER_OFF）。
    //   表里的 VPDREMOTEPOWER 只在 remoteControl 端点下才有意义，实发必被拒。
    action: 'stall', label: '熄火', cloudCmd: 'REMOTEPOWER',
    functionNo: '', ctrlPath: '/control/vehicleCommon/remotePowerOff',
    bleCmd: BydBleConstants.CMD_STALL, needPin: true, risky: false,
  },
  {
    action: 'acOn', label: '开空调', cloudCmd: 'OPENAIR', functionNo: '',
    bleCmd: 0, needPin: false, risky: false,
  },
  {
    // ★ v57i label 回正「关空调」：0x0c 实测车机回执 ✓ 但车不断电，不是下电码，
    //   只作云端关空调用（空调页 + 锁车联动链），九宫格已移除
    action: 'acOff', label: '关空调', cloudCmd: 'CLOSEAIR', functionNo: '1001',
    bleCmd: BydBleConstants.CMD_AC_OFF, needPin: false, risky: false,
  },
  {
    // ★ v47 预约空调（BOOKINGAIR，remoteMode=1 + bookingTime 秒级时间戳）。
    //   照安卓 CMDS："booking_air" to ("BOOKINGAIR" to null) —— 不带 functionNo。
    //   参数（温度档/时长/预约时间）由空调页经 BydAccount.setPendingControlParams
    //   一次性传入，controlParamsMap 在 controlViaCloud 下发时消费。
    //   BLE 码 0（未标定）→ ControlChannel 自动走云端 ✓
    action: 'bookingAir', label: '预约空调', cloudCmd: 'BOOKINGAIR', functionNo: '',
    bleCmd: 0, needPin: false, risky: false,
  },
];

export function findCommand(a: CarAction): CommandSpec {
  for (const c of COMMANDS) {
    if (c.action === a) return c;
  }
  // 兜底：不可能走到（CarAction 是字面量联合），给编译器一个确定返回
  return COMMANDS[0];
}

export function commandLabel(a: CarAction): string {
  return findCommand(a).label;
}

/** 首页九宫格顺序（前六个是高频，后面是需要时才会点的）。★ v57i 移除 acOff（0x0c 实测无效）。 */
export const GRID_ACTIONS: CarAction[] =
  ['unlock', 'lock', 'trunk', 'window', 'flash', 'find', 'start', 'acOn'];
