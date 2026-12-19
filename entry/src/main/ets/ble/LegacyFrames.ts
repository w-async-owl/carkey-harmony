import { util } from '@kit.ArkTS';
import { Preferences, KEYS } from '../common/Preferences';

/**
 * 老钥匙（legacy / CRC）协议帧 —— 纯软件，零密钥、零 .so。
 *
 * ★ 移植自安卓 LegacyBleFrames.kt（与官方 so 的 createUserIdFrame(String) /
 *   BydKeyFrame.pwdFrame / ctrlFrameCrc 字节级一致，自检向量逐条比对）。
 *
 * 帧格式（20 字节定长）：
 *   UserId 帧：5B B5 E1 ‖ uid11(11B ASCII) ‖ FF FF FF ‖ crc8 ‖ F5 FA
 *   Pwd   帧：5B B5 E2 ‖ pwd14(14B) ‖ crc8 ‖ F5 FA
 *   Ctrl  帧：5B B5 E5 cmd seqHi seqLo (cmd==3?00:FF) FF×6 ‖ CRC32BE(uid11‖pwd14) ‖ crc8 ‖ F5 FA
 *
 * ★★★ 2026-10-08 实验背景（真实机型待验证）：
 *   安卓端实证 golden 抓包里的 UserId/Pwd 帧是「5B B5 + 16B 密文」形态（.so 产出），
 *   CRC 明文帧只是部分老车（ctrlProtocol==1）的降级路。但我们的车机对明文
 *   版本帧/KA 帧 100% 应答（229/229），所以值得用一次实验直接问车机：
 *   明文 CRC UserId/Pwd 帧认不认？—— 认 ⇒ 全软件跑通；不认 ⇒ .so 密文帧是唯一缺口。
 */

/** CRC-8/SMBUS：poly=0x07，init=0x00，不反射（"123456789"→0xF4 已验证；版本/KA 帧 crc 字节比对一致）。 */
export function crc8(data: Uint8Array, n?: number): number {
  const len: number = (n === undefined || n > data.length) ? data.length : n;
  let c = 0;
  for (let i = 0; i < len; i++) {
    c = c ^ (data[i] & 0xFF);
    for (let k = 0; k < 8; k++) {
      c = ((c & 0x80) !== 0) ? (((c << 1) ^ 0x07) & 0xFF) : ((c << 1) & 0xFF);
    }
  }
  return c & 0xFF;
}

/** 标准 CRC-32（IEEE），返回无符号 32 位。 */
export function crc32(data: Uint8Array): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) {
    crc = crc ^ (data[i] & 0xFF);
    for (let k = 0; k < 8; k++) {
      crc = ((crc & 1) !== 0) ? ((crc >>> 1) ^ 0xEDB88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export class LegacyFrames {
  /** hex 字符串 → 字节；非 hex / 奇数长度返回 null。 */
  static hexToBytes(s: string): Uint8Array | null {
    const t: string = s.replace(/ /g, '').replace(/\n/g, '').trim();
    if (t.length === 0 || t.length % 2 !== 0) {
      return null;
    }
    const out = new Uint8Array(t.length / 2);
    for (let i = 0; i < out.length; i++) {
      const hi: number = parseInt(t.charAt(i * 2), 16);
      const lo: number = parseInt(t.charAt(i * 2 + 1), 16);
      if (isNaN(hi) || isNaN(lo)) {
        return null;
      }
      out[i] = (hi << 4) | lo;
    }
    return out;
  }

  static bytesHex(b: Uint8Array): string {
    let s = '';
    for (let i = 0; i < b.length; i++) {
      s += LegacyFrames.hex2(b[i]);
    }
    return s;
  }

  static hex2(v: number): string {
    const s: string = (v & 0xFF).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  /**
   * 老钥匙 UserId 帧：`5B B5 E1 ‖ uid11 ‖ FF FF FF ‖ crc8 ‖ F5 FA`（20B）。
   * 自检向量（crc8 按官方 so 的 17 字节口径重算，golden 实证）：
   *   userIdFrame("00000000000") = 5BB5E13030303030303030303030FFFFFF9FF5FA
   */
  static userIdFrame(uid11: string): Uint8Array {
    const u: Uint8Array = LegacyFrames.strBytes(uid11);
    const b = new Uint8Array(20);
    b[0] = 0x5B;
    b[1] = 0xB5;
    b[2] = 0xE1;
    for (let i = 0; i < Math.min(11, u.length); i++) {
      b[3 + i] = u[i];
    }
    b[14] = 0xFF;
    b[15] = 0xFF;
    b[16] = 0xFF;
    b[17] = crc8(b, 17); // ★ 官方 so 覆盖 [0..16] 共 17 字节（golden 抓包实证）
    b[18] = 0xF5;
    b[19] = 0xFA;
    return b;
  }

  /**
   * 老钥匙 Pwd 帧：`5B B5 E2 ‖ pwd14 ‖ crc8 ‖ F5 FA`（20B）。
   * 自检向量（17 字节 crc8 口径）：
   *   pwdFrame(488A24B5704FD15C77E734B13B90) = 5BB5E2488A24B5704FD15C77E734B13B903AF5FA
   */
  static pwdFrame(pwd14: Uint8Array): Uint8Array {
    const b = new Uint8Array(20);
    b[0] = 0x5B;
    b[1] = 0xB5;
    b[2] = 0xE2;
    for (let i = 0; i < Math.min(14, pwd14.length); i++) {
      b[3 + i] = pwd14[i];
    }
    b[17] = crc8(b, 17); // ★ 官方 so 覆盖 [0..16] 共 17 字节（golden 抓包实证）
    b[18] = 0xF5;
    b[19] = 0xFA;
    return b;
  }

  /**
   * 老钥匙控制帧：`5B B5 E5 cmd seqHi seqLo (cmd==3?00:FF) FF×6 ‖ CRC32BE(uid11‖pwd14) ‖ crc8 ‖ F5 FA`。
   * 自检向量（17 字节 crc8 口径）：ctrlFrameCrc(5,1,"00000000000", pwd14)
   *   = 5BB5E5050001FFFFFFFFFFFFFF39E91B11C8F5FA
   */
  static ctrlFrameCrc(cmd: number, seq: number, uid11: string, pwd14: Uint8Array): Uint8Array {
    const b = new Uint8Array(20);
    b[0] = 0x5B;
    b[1] = 0xB5;
    b[2] = 0xE5;
    b[3] = cmd & 0xFF;
    b[4] = (seq >>> 8) & 0xFF;
    b[5] = seq & 0xFF;
    b[6] = (cmd === 3) ? 0x00 : 0xFF;
    for (let i = 7; i <= 12; i++) {
      b[i] = 0xFF;
    }
    const u: Uint8Array = LegacyFrames.strBytes(uid11);
    const uidB = new Uint8Array(11);
    for (let i = 0; i < Math.min(11, u.length); i++) {
      uidB[i] = u[i];
    }
    const pwdB = new Uint8Array(14);
    for (let i = 0; i < Math.min(14, pwd14.length); i++) {
      pwdB[i] = pwd14[i];
    }
    const both = new Uint8Array(25);
    both.set(uidB, 0);
    both.set(pwdB, 11);
    const c: number = crc32(both);
    b[13] = (c >>> 24) & 0xFF;
    b[14] = (c >>> 16) & 0xFF;
    b[15] = (c >>> 8) & 0xFF;
    b[16] = c & 0xFF;
    b[17] = crc8(b, 17); // ★ 官方 so 覆盖 [0..16] 共 17 字节（golden 抓包实证）
    b[18] = 0xF5;
    b[19] = 0xFA;
    return b;
  }

  static strBytes(s: string): Uint8Array {
    // uid11 是纯 ASCII（手机号/标识符），charCodeAt 即字节值
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      out[i] = s.charCodeAt(i) & 0xFF;
    }
    return out;
  }

  /**
   * 自检（安卓 LegacyBleFrames.selfTest 的向量逐条搬运）。null = 通过。
   * 每次认证实验前跑一遍 —— 算法一旦移植走样，日志第一行就能看出来。
   */
  static selfTest(): string | null {
    const bad: string[] = [];
    // ★ 不要加 "{5A,A1,D6}=0xD6" 这条 crc8 独立探针 —— 它是安卓端遗留的**坏向量**：
    //   用标准 CRC-8/SMBUS（poly 0x07 / init 0 / 不反射，"123456789"→0xF4 已验证）
    //   无论全 3 字节（=0x82）还是前 2 字节（=0xE0）都算不出 0xD6，任何口径都不匹配。
    //   它在安卓 selfTest 里也一直在静默失败。权威校验是下面这些**官方 .so 逐字节
    //   比对过的帧向量** —— versionFrame/kaFrame 的 crc8 字节检查已经覆盖了 crc8 正确性。
    if (crc32(LegacyFrames.strBytes('123456789')) !== 0xCBF43926) {
      bad.push('crc32');
    }
    const pwd14: Uint8Array | null = LegacyFrames.hexToBytes('488A24B5704FD15C77E734B13B90');
    if (pwd14 === null) {
      bad.push('hexToBytes');
    } else {
      if (LegacyFrames.bytesHex(LegacyFrames.userIdFrame('00000000000'))
        !== '5BB5E13030303030303030303030FFFFFF9FF5FA') {
        bad.push('userIdFrame');
      }
      if (LegacyFrames.bytesHex(LegacyFrames.pwdFrame(pwd14))
        !== '5BB5E2488A24B5704FD15C77E734B13B903AF5FA') {
        bad.push('pwdFrame');
      }
      if (LegacyFrames.bytesHex(LegacyFrames.ctrlFrameCrc(5, 1, '00000000000', pwd14))
        !== '5BB5E5050001FFFFFFFFFFFFFF39E91B11C8F5FA') {
        bad.push('ctrlFrameCrc');
      }
    }
    const vf: Uint8Array | null = LegacyFrames.hexToBytes('5AA5D1017351FF4AEC29CDBAABF2FBE346E0F5FA');
    const kf: Uint8Array | null = LegacyFrames.hexToBytes('5AA5D03BFB077332AFFE273C54EC4AFFFFDBF5FA');
    if (vf !== null && crc8(vf, 17) !== 0xE0) {
      bad.push('versionFrame.crc8');
    }
    if (kf !== null && crc8(kf, 17) !== 0xDB) {
      bad.push('kaFrame.crc8');
    }
    return bad.length === 0 ? null : ('失败：' + bad.join(','));
  }

  // ── 凭据解析（对齐安卓 resolveLogin / resolvePwd14 的可离线部分）────────

  /**
   * uid11 候选序列（官方 pickUid11 口径的扩展，支持多账号场景）。
   *
   * ★ 2026-10-08 用户实测：他有**两个手机号账号** —— 云端登录用一个，
   *   蓝牙钥匙授权用另一个。车机认的 uid11 是**蓝牙授权账号**的手机号，
   *   填错账号必被拒。所以输入框支持逗号分隔多个号码，握手时逐个轮试：
   *   每个候选配一轮「重发 KA 取新挑战」再发 UserId/Pwd（贴安卓 3.14.160/162 时序）。
   *
   * 顺序：用户手填（逗号/空格分隔，去重）→ 云端 scan_phone 直给 →
   *       superId 切片（只在前面全空时启用 —— 安卓实测该路 code=40）。
   * 最多 4 个：25s 车机存活窗口内每候选约 4s，多了跑不完。
   */
  /**
   * 归一成 11 位大陆手机号（去 +86 / 861… / 分隔符）；不像手机号就返回空串。
   *
   * ★ 2.04-L 修复（2026-11-05）：旧实现 `substring(0,11)` 无脑截断 ——
   *   带 +86 的号码可能被截错，19 位账号标识也会被截成 11 位错误数字当 uid11
   *   发出去（车机必拒）。现在只认合法手机号。
   */
  static normMobile(raw: string): string {
    let d: string = String(raw).replace(/[^0-9]/g, '');
    if (d.length > 11 && d.substring(0, 2) === '86') {
      d = d.substring(2);
    }
    if (d.length === 11 && d.substring(0, 1) === '1' && d.substring(1, 2) !== '0') {
      return d;
    }
    return '';
  }

  static resolveUid11Cands(): string[] {
    const out: string[] = [];
    const raw: string = Preferences.scanGet('phone').trim();
    if (raw.length > 0) {
      const parts: string[] = raw.split(/[,，;；\s]+/);
      for (let i = 0; i < parts.length; i++) {
        const d: string = LegacyFrames.normMobile(parts[i]);
        if (d.length > 0 && out.indexOf(d) < 0) {
          out.push(d);
        }
      }
    }
    const cloud: string = LegacyFrames.normMobile(Preferences.scanGet('cloud_phone'));
    if (cloud.length > 0 && out.indexOf(cloud) < 0) {
      out.push(cloud);
    }
    // ★ 账户登录名兜底（2026-10-24 实测）：扫码会话常常只下发 shared_bt_password、
    //   **不给 phone** ⇒ 手填/云端两个候选全空 ⇒ Legacy 永远报「缺 uid11」被迫走云端。
    //   若云端登录账号本身是 11 位手机号，它与蓝牙授权账号通常是同一个，直接作候选
    //   （排在最后，不覆盖任何已有值，权重最低 —— 用户手填的永远优先）。
    if (out.length === 0) {
      const acct: string = LegacyFrames.normMobile(Preferences.get(KEYS.BYD_ACCOUNT, ''));
      if (acct.length > 0 && out.indexOf(acct) < 0) {
        out.push(acct);
      }
    }
    if (out.length === 0) {
      // identifier 通常是 19 位账号标识（192…），不是手机号 —— 只有真像手机号才用
      const sid: string = LegacyFrames.normMobile(Preferences.scanGet('identifier'));
      if (sid.length > 0) {
        out.push(sid);
      }
    }
    return out.length > 4 ? out.slice(0, 4) : out;
  }

  /** 兼容旧调用：候选序列的第一个（可能为空串）。 */
  static resolveUid11(): string {
    const c: string[] = LegacyFrames.resolveUid11Cands();
    return c.length > 0 ? c[0] : '';
  }

  /**
   * pwd14：优先 shared_bt_password（扫码云端下发的 hex），base64 兜底。
   * ★ 不做 md5(登录密码) 兜底 —— 那条路官方口径就是「大概率不认」，且需要引入
   *   cryptoFramework；实验阶段先只认「真蓝牙钥匙密码」，来源在返回值里带出。
   * 返回 null = 拿不到 14B 密码材料。
   */
  static resolvePwd14(): Uint8Array | null {
    const bt: string = Preferences.scanGet('pwd').trim();
    if (bt.length === 0) {
      return null;
    }
    const hex: Uint8Array | null = LegacyFrames.hexToBytes(bt);
    if (hex !== null && hex.length >= 14) {
      return hex.slice(0, 14);
    }
    try {
      const helper = new util.Base64Helper();
      const dec: Uint8Array = helper.decodeSync(bt);
      if (dec.length >= 14) {
        return dec.slice(0, 14);
      }
    } catch (e) {
      // 不是 base64，忽略走失败
    }
    return null;
  }

  /** 凭据摘要（脱敏，日志用）。 */
  static credSummary(): string {
    const cands: string[] = LegacyFrames.resolveUid11Cands();
    const pwd: Uint8Array | null = LegacyFrames.resolvePwd14();
    const phone: string = Preferences.scanGet('phone').trim();
    let src: string = '未知';
    if (phone.length >= 11) {
      src = '手填(scan_phone)';
    } else if (Preferences.scanGet('cloud_phone').trim().length >= 11) {
      src = '云端直给';
    } else if (Preferences.scanGet('identifier').trim().length >= 11) {
      src = 'superId 切片（本车实测预期 code=40）';
    }
    // 脱敏列出全部候选（ArkTS 不允许把箭头函数塞进 map 回调，用普通循环拼）
    let masked: string = '';
    for (let i = 0; i < cands.length; i++) {
      const u: string = cands[i];
      if (i > 0) {
        masked += '/';
      }
      masked += u.substring(0, 3) + '****' + u.substring(9);
    }
    return 'uid 候选 ' + cands.length + ' 个=' + (masked.length > 0 ? masked : '无')
      + '（' + src + '） pwd14=' + (pwd !== null ? '有(' + pwd.length + 'B)' : '无');
  }
}
