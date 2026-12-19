/**
 * BYD 蓝牙协议常量（从原 App BydBleSignClient.kt 搬运）。
 * 这些 UUID / 厂商 ID / 控车码是公开可观测的广播与服务特征，属「识别车机」所需的公开标识。
 */
export class BydBleConstants {
  /** 车机广播/服务 UUID：ASCII "BYD AUTO"（42594420-4155-544F-...）。扫描过滤用。 */
  static readonly BYD_CAR_SERVICE_UUID = '42594420-4155-544F-E0A9-E50E24DCCA9E';

  /** BYD 厂商 ID（广播 manufacturerData 的 key），用于识别车机。 */
  static readonly BYD_MANUFACTURER_ID = 0x3494;

  /** Generic Access 服务（蓝牙规范强制，每设备都有）—— 心跳只读设备名用。 */
  static readonly UUID_GENERIC_ACCESS = '00001800-0000-1000-8000-00805f9b34fb';
  /** Device Name 特征（只读不写，喂 ATT 心跳防 24s 空闲断链）。 */
  static readonly UUID_DEVICE_NAME = '00002a00-0000-1000-8000-00805f9b34fb';

  /** 客户端特征配置描述符（CCCD，标准 0x2902）—— 写它才能真正开启通知。 */
  static readonly UUID_CCCD = '00002902-0000-1000-8000-00805f9b34fb';

  /** ★ 控车数据**下行**特征（车机 → 手机）—— 认证/执行结果都从这里收。 */
  static readonly UUID_RECV_CHAR = '42590003-4155-544F-E0A9-E50E24DCCA9E';
  /** ★ 控车数据**上行**特征（手机 → 车机）—— 版本帧/KA 帧从这里发。 */
  static readonly UUID_SEND_CHAR = '42590002-4155-544F-E0A9-E50E24DCCA9E';

  /**
   * 控车码（与 WebBridge.BLE_CMD_* 对齐）。
   *
   * ★ 2026-10-09 v11 码表勘误（安卓 BydBleSignClient.CALIBRATED_CODES 实证）：
   *   DK 协议真机标定码 = 0x05 解锁 / 0x07 上锁 / 0x1a 开尾箱 / 0x18 关尾箱 / 0x0a 寻车。
   *   ⚠ 此前 CMD_WINDOW=0x1a 是移植错标 —— 0x1a 实为【开尾箱】，不是关车窗！
   *
   * ★ 2026-10-28 扩容（用户：「将熄火动作的DK码放到内置白名单」「将关车窗动作的DK码
   *   0x0C放到内置白名单」）：
   *   · 熄火 0x09 —— 2026-10-27 本车实测：车确实熄火，但 0x24E5 回执丢失（熄火下电瞬间），
   *     属真机确认有效 → 转正为内置白名单成员；
   *   · 关车窗 0x0C —— 按用户明确指令内置（此前车边一次否定，用户复查后仍指定 0x0C）。
   *   白名单按**动作**判定（见 DkCarController），所以 0x0C 归给 window 不会连带放行
   *   acOff（关空调）—— 后者虽是同值旧码，仍照旧禁直发、走云端。
   */
  static readonly CMD_UNLOCK = 0x05;   // 解锁（DK 真机标定 ✓ 2026-10-09 复验）
  static readonly CMD_LOCK = 0x07;     // 上锁（DK 真机标定 ✓ 2026-10-09 复验）
  static readonly CMD_STALL = 0x09;    // 熄火（DK 真机标定 ✓ 2026-10-27 本车实测熄火成功）
  static readonly CMD_WINDOW_CLOSE = 0x0c; // 关车窗（2026-10-28 内置白名单；与海外库 RISE_AUTO_WINDOW 同值）
  static readonly CMD_AC_OFF = 0x0c;   // 关空调（⚠ 历史旧值，回执 ✓ 但车不断电，语义不符已弃用）
  static readonly CMD_TRUNK_OPEN = 0x1a;  // 开尾箱（DK 真机标定 ✓）
  static readonly CMD_TRUNK_CLOSE = 0x18; // 关尾箱（DK 真机标定 ✓）
  static readonly CMD_FIND = 0x0a;     // 寻车·闪灯鸣笛（DK 真机标定 ✓）
  // ★ 2026-10-30（用户指定入内置白名单）：闪灯 = 0x16。
  //   此前闪灯 bleCmd=0（未标定）→ 路由层直走云端；内置后 Bluetooth 可用时优先直发。
  static readonly CMD_FLASH = 0x16;    // 闪灯（DK 白名单 2026-10-30）

  /** 有效 RSSI 范围（真实 BLE RSSI 恒为负；正数/127 为无效哨兵）。 */
  static readonly RSSI_VALID_MIN = -95;
  static readonly RSSI_INVALID = 100;

  /**
   * 规范化设备标识为「**比对键**」（去掉全部分隔符、统一大写）。
   *
   * ★★ 只用于**比较两条标识是否指同一台设备**（扫描命中判断、map 去重、
   *   探针是否需要重建）。**绝对不能拿去建连** —— 见 toConnectId。
   *
   * 去分隔符是为了消除 `A1:B2:C3:…` 与 `A1B2C3…` 这类形态差异造成的漏命中
   * 或重复条目，这是纯内部逻辑，不对外暴露。
   */
  static normalizeDeviceId(raw: string): string {
    if (!raw) {
      return '';
    }
    let s: string = raw.trim().toUpperCase();
    if (s.length === 0) {
      return '';
    }
    // 拆掉地址类型后缀（形如 AABBCCDDEEFF-2），比对时忽略它
    const m: RegExpMatchArray | null = s.match(/^([0-9A-F:.\s]+?)-(\d{1,2})$/);
    if (m !== null) {
      s = m[1];
    }
    return s.replace(/[:.\s-]/g, '');
  }

  /**
   * 规范化设备标识为「**建连键**」（★ 必须还原成系统给的带冒号形式）。
   *
   * ★★★ 本轮踩的坑，务必记住：
   *   `ble.createGattClientDevice(deviceId)` 的 SDK 文档明确写着
   *   deviceId 形如 **`"11:22:33:AA:BB:FF"`** —— **带冒号**，扫描回调给的也是带冒号的。
   *   之前自作聪明把分隔符去掉（`AA:BB:CC:DD:EE:FF` → `AABBCCDDEEFF`），
   *   结果 `createGattClientDevice` 直接抛
   *   **`BusinessError 401: Invalid parameter`**，每 2 秒失败一次、永不连上。
   *
   *   ⇒ **去分隔符只用于比对，绝不能用于建连。**
   *   ⇒ 平台标识的格式由平台定义，我们只做「补全缺失的冒号」，绝不「重排」它。
   *     猜错格式的后果是静默失败 —— 连接每 2 秒失败一次、界面毫无提示，最难查。
   *
   * @param raw 扫描回调给出的原始 deviceId，或已落盘的建连键
   * @returns 带冒号分隔的 12 位标识；无法识别时返回 trim 后的原值
   */
  static toConnectId(raw: string): string {
    if (!raw) {
      return '';
    }
    const s: string = raw.trim().toUpperCase();
    if (s.length === 0) {
      return '';
    }
    // 已是带冒号的 17 位形式 → 原样返回，不做任何改动
    if (/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(s)) {
      return s;
    }
    // 拆出地址类型后缀（部分设备的 deviceId 带 -0/-2 表示地址类型）
    let suffix: string = '';
    let body: string = s;
    const m: RegExpMatchArray | null = s.match(/^([0-9A-F:.\s]+?)-(\d{1,2})$/);
    if (m !== null) {
      body = m[1];
      suffix = '-' + m[2];
    }
    const digits: string = body.replace(/[:.\s]/g, '');
    if (digits.length === 12 && /^[0-9A-F]{12}$/.test(digits)) {
      // 补成 SDK 要求的带冒号形式
      return digits.substring(0, 2) + ':' + digits.substring(2, 4) + ':'
        + digits.substring(4, 6) + ':' + digits.substring(6, 8) + ':'
        + digits.substring(8, 10) + ':' + digits.substring(10, 12) + suffix;
    }
    // 非 12 位：不臆造，原样交给系统（它自己报错更准）
    return s;
  }

  /**
   * 设备标识是否「可用于建连」。
   *
   * ★ 这里刻意**不要求**是 12 位十六进制 —— 见 normalizeDeviceId 的说明。
   *   判定门槛只排除「明显不是设备标识」的空值与纯分隔符残骸，
   *   其余一律放行交给 `ble.createGattClientDevice()`：
   *   真连不上时该 API 自己会抛 BusinessError，比我们提前猜要准得多。
   */
  static isUsableDeviceId(id: string): boolean {
    if (!id) {
      return false;
    }
    const s: string = id.trim();
    if (s.length < 6) {
      return false;
    }
    // 至少要含 1 个十六进制数字，纯符号/纯空白一律拒
    return /[0-9A-Fa-f]/.test(s);
  }

  /** 是否满足「这是一台 BYD 车机」的识别条件（广播层）。 */
  static isBydCar(serviceUuids: string[], manufacturerIds: number[]): boolean {
    if (serviceUuids && serviceUuids.some((u) => u.toUpperCase() === BydBleConstants.BYD_CAR_SERVICE_UUID)) {
      return true;
    }
    if (manufacturerIds && manufacturerIds.includes(BydBleConstants.BYD_MANUFACTURER_ID)) {
      return true;
    }
    return false;
  }
}
