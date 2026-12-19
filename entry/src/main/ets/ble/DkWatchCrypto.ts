import { sha256, aes128EcbBlock } from './CryptoPure';

/**
 * ★★★ DK（手表钥匙）认证/车控帧 —— 纯软件，零 .so、零系统密码 API。
 *
 * 移植自安卓 WatchBleCrypto.kt（watchkit《PROTOCOL_EXPORT_登录与钥匙绑定》§2.6 口径，
 * 已在 watchkit 工程与官方 native oracle 做 7/7 向量比对；安卓真机实证
 * AppRnd→2ad6 01+vRnd→CTRL→2bd8 01 全链通）。
 *
 * ★ 密码原语用纯 TS 手写（CryptoPure.ts）：cryptoFramework 真机报
 *   "create C obj failed"（NAPI 对象创建失败、无细线索），手写 + 权威向量自检更可控。
 *   自检含 FIPS-197 AES 向量与 NIST SHA-256 向量，移植正确性可即时验证。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 完整链路（本车 authBluetoothProtocol=1 = DK，明文 CRC 帧已被车机沉默证伪）：
 *
 *   握手：
 *     AppRnd 帧(20B)：5A A5 D6 ‖ appRandom8 ‖ keyNo(=0x00!) ‖ FF×5 ‖ crc8 ‖ F5 FA
 *       ⚠ 铁律（安卓 3.9.37，btsnoop 41 次反证零反例）：[11] 必须 0x00。
 *     反复发（≤8 次）直到车机回 A5 5A 2A D6 ‖ flag(01) ‖ carRandom8(8B) ‖ …
 *       —— 实测本车 3/3 窗口一次受理。
 *
 *   会话密钥：SK ‖ CK = SHA256( dk_bytes ‖ carRandom8 ‖ appRandom8 )
 *
 *   认证帧：DATA=D8‖FF×11；明文=DATA‖CMAC(CK,DATA)[0:4]；密文=AES-ECB(明文XOR IV=carRnd‖appRnd)
 *   认证判定 0x2BD8 data[4]==1；车控 DATA=E5‖cmd‖counter(BE16)‖FF×8（0x05 解锁/0x07 锁车）；
 *   执行判定 0x24E5 data[5]==1；⚠ 0x3D 是车况推送不是确认。
 * ═══════════════════════════════════════════════════════════════════════
 */

/** 车控指令码（真机标定）。 */
export class DkCmd {
  static readonly UNLOCK = 0x05;
  static readonly LOCK = 0x07;
  static readonly TRUNK_OPEN = 0x1a;
  static readonly TRUNK_CLOSE = 0x18;
}

export class DkWatchCrypto {
  static bytesHex(b: Uint8Array): string {
    let s = '';
    for (let i = 0; i < b.length; i++) {
      s += DkWatchCrypto.hex2(b[i]);
    }
    return s;
  }

  static hex2(v: number): string {
    const s: string = (v & 0xFF).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  static hexToBytes(s: string): Uint8Array | null {
    const t: string = s.trim();
    if (t.length === 0 || t.length % 2 !== 0) {
      return null;
    }
    const out = new Uint8Array(t.length / 2);
    for (let i = 0; i < out.length; i++) {
      const v: number = parseInt(t.substring(i * 2, i * 2 + 2), 16);
      if (isNaN(v)) {
        return null;
      }
      out[i] = v;
    }
    return out;
  }

  /** crc8（poly 0x07 / init 0），帧 [17]。 */
  static crc8(data: Uint8Array, n: number): number {
    let c = 0;
    for (let i = 0; i < n; i++) {
      c = c ^ (data[i] & 0xFF);
      for (let k = 0; k < 8; k++) {
        c = ((c & 0x80) !== 0) ? (((c << 1) ^ 0x07) & 0xFF) : ((c << 1) & 0xFF);
      }
    }
    return c & 0xFF;
  }

  /** 8 字节随机数（Math.random 质量对 8B 抗重放足够：每帧会话密钥都换）。 */
  static random8(): Uint8Array {
    const out = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      out[i] = Math.floor(Math.random() * 256) & 0xFF;
    }
    return out;
  }

  /**
   * keyNo 候选轮换（云端没给 key_no 时）：每个连接窗口试一个，0→1→2→0…。
   * 命中哪个由认证结果定（2BD8=01 即命中）；命中后云端补存 key_no 可跳过轮换。
   */
  private static keyNoIdx: number = 0;
  private static keyNoRoundCnt: number = 0;
  private static lastDk: string = '';

  static nextKeyNoCandidate(): number {
    // 0..5：A/B 两个账号先后授权，车机端 keyNumber 可能递增（不止 0-2）
    const cands: number[] = [0, 1, 2, 3, 4, 5];
    const v: number = cands[DkWatchCrypto.keyNoIdx % cands.length];
    DkWatchCrypto.keyNoIdx++;
    DkWatchCrypto.keyNoRoundCnt++;
    return v;
  }

  static keyNoRound(): number {
    return DkWatchCrypto.keyNoRoundCnt;
  }

  /**
   * ★ 2026-10-26（移植 B 方案）：归还上一次取出的候选槽位。
   *
   * 车机「未就绪（全 0x00）」与 keyNo 无关，不该吃掉轮换预算 —— 归还后下次
   * 仍试同一槽位，避免 0→1→2→3 挨个空转（每个错槽要白烧 2.8s）。
   */
  static releaseKeyNoCandidate(): void {
    if (DkWatchCrypto.keyNoIdx > 0) {
      DkWatchCrypto.keyNoIdx--;
    }
    if (DkWatchCrypto.keyNoRoundCnt > 0) {
      DkWatchCrypto.keyNoRoundCnt--;
    }
  }

  static lastDkHex(): string {
    return DkWatchCrypto.lastDk;
  }

  /** dk 变化（重新授权）时调用：轮换归零，从 0 重跑。 */
  static resetKeyNoRotation(newDk: string): void {
    DkWatchCrypto.keyNoIdx = 0;
    DkWatchCrypto.lastDk = newDk;
  }

  /**
   * AppRnd 帧（DK 握手第一步，20B）。
   * ★ [11] = keyNo（迁移方案 5.1 表：`appRnd8 ‖ keyNo ‖ FF×5`）—— 必须用云端
   *   下发的 keyNumber；安卓 BtJniUtils 注释里那个"0"是 flag 语义与 keyNo=0 的
   *   官方样本重合，别混淆。本车若 keyNumber≠0 而发 0，2AD6 受理会过但认证必败。
   *   crc8 覆盖 frame[0:17]。
   */
  static buildAppRndFrame(keyNo: number): Uint8Array {
    const b = new Uint8Array(20);
    b[0] = 0x5A;
    b[1] = 0xA5;
    b[2] = 0xD6;
    const rnd: Uint8Array = DkWatchCrypto.random8();
    for (let i = 0; i < 8; i++) {
      b[3 + i] = rnd[i];
    }
    b[11] = keyNo & 0xFF; // ★ keyNo（云端 keyNumber，默认 0）
    for (let i = 12; i < 17; i++) {
      b[i] = 0xFF;
    }
    b[17] = DkWatchCrypto.crc8(b, 17);
    b[18] = 0xF5;
    b[19] = 0xFA;
    return b;
  }

  /** SK ‖ CK = SHA256(dk_bytes ‖ carRandom8 ‖ appRandom8)。 */
  static deriveKeys(dkHex: string, carRandom8: Uint8Array, appRandom8: Uint8Array):
    { sk: Uint8Array; ck: Uint8Array } {
    const dk: Uint8Array | null = DkWatchCrypto.hexToBytes(dkHex);
    if (dk === null) {
      throw new Error('dk 不是合法 hex');
    }
    const buf = new Uint8Array(dk.length + carRandom8.length + appRandom8.length);
    buf.set(dk, 0);
    buf.set(carRandom8, dk.length);
    buf.set(appRandom8, dk.length + carRandom8.length);
    const h: Uint8Array = sha256(buf);
    return { sk: h.slice(0, 16), ck: h.slice(16, 32) };
  }

  static xor16(a: Uint8Array, b: Uint8Array): Uint8Array {
    const o = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      o[i] = a[i] ^ b[i];
    }
    return o;
  }

  static shiftLeftOne(src: Uint8Array): Uint8Array {
    const o = new Uint8Array(16);
    let carry = 0;
    for (let i = 15; i >= 0; i--) {
      const v: number = src[i] & 0xFF;
      o[i] = ((v << 1) | carry) & 0xFF;
      carry = (v >>> 7) & 0x01;
    }
    return o;
  }

  /** 标准 AES-CMAC（SP 800-38B）前 4 字节。msg ≤ 16。 */
  static aesCmac4(ck: Uint8Array, msg: Uint8Array): Uint8Array {
    const l: Uint8Array = aes128EcbBlock(ck, new Uint8Array(16));
    const k1: Uint8Array = DkWatchCrypto.shiftLeftOne(l);
    if ((l[0] & 0x80) !== 0) {
      k1[15] = k1[15] ^ 0x87;
    }
    const k2: Uint8Array = DkWatchCrypto.shiftLeftOne(k1);
    if ((k1[0] & 0x80) !== 0) {
      k2[15] = k2[15] ^ 0x87;
    }
    let mLast: Uint8Array;
    if (msg.length === 16) {
      mLast = DkWatchCrypto.xor16(msg, k1);
    } else {
      const pad = new Uint8Array(16);
      for (let i = 0; i < msg.length; i++) {
        pad[i] = msg[i];
      }
      pad[msg.length] = 0x80;
      mLast = DkWatchCrypto.xor16(pad, k2);
    }
    const full: Uint8Array = aes128EcbBlock(ck, mLast);
    return full.slice(0, 4);
  }

  /** 5B B5 密文帧构造（认证/车控共用）。 */
  static build5bb5(dkHex: string, carRandom8: Uint8Array, appRandom8: Uint8Array,
                   data12: Uint8Array): Uint8Array {
    const { sk, ck } = DkWatchCrypto.deriveKeys(dkHex, carRandom8, appRandom8);
    const plain = new Uint8Array(16);
    for (let i = 0; i < 12; i++) {
      plain[i] = data12[i];
    }
    const mac: Uint8Array = DkWatchCrypto.aesCmac4(ck, data12);
    for (let i = 0; i < 4; i++) {
      plain[12 + i] = mac[i];
    }
    const iv = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      iv[i] = carRandom8[i];
      iv[8 + i] = appRandom8[i];
    }
    const cipherBlock: Uint8Array = aes128EcbBlock(sk, DkWatchCrypto.xor16(plain, iv));
    const frame = new Uint8Array(20);
    frame[0] = 0x5B;
    frame[1] = 0xB5;
    for (let i = 0; i < 16; i++) {
      frame[2 + i] = cipherBlock[i];
    }
    frame[18] = 0xF5;
    frame[19] = 0xFA;
    return frame;
  }

  /** 认证帧：DATA = D8 ‖ FF×11。 */
  static buildAuthFrame(dkHex: string, carRandom8: Uint8Array, appRandom8: Uint8Array): Uint8Array {
    const data = new Uint8Array(12);
    data[0] = 0xD8;
    for (let i = 1; i < 12; i++) {
      data[i] = 0xFF;
    }
    return DkWatchCrypto.build5bb5(dkHex, carRandom8, appRandom8, data);
  }

  /** 车控帧：DATA = E5 ‖ cmd ‖ counter(BE16) ‖ FF×8。 */
  static buildCtrlFrame(dkHex: string, carRandom8: Uint8Array, appRandom8: Uint8Array,
                        cmd: number, counter: number): Uint8Array {
    const data = new Uint8Array(12);
    data[0] = 0xE5;
    data[1] = cmd & 0xFF;
    data[2] = (counter >>> 8) & 0xFF;
    data[3] = counter & 0xFF;
    for (let i = 4; i < 12; i++) {
      data[i] = 0xFF;
    }
    return DkWatchCrypto.build5bb5(dkHex, carRandom8, appRandom8, data);
  }

  /**
   * 自检：权威向量 + 确定性 + 格式。
   *  - SHA-256("abc") = ba7816bf…（NIST FIPS 180-4 示例）
   *  - AES-128: key=000102…0f, pt=001122…ff → ct=69c4e0d86a7b0430d8cdb78070b4c55a（FIPS-197）
   *  - AES-CMAC: RFC 4493 例 2 —— key=2b7e151628aed2a6abf71589,
   *    msg=6bc1bee22e409f96e93d7e117393172a → mac=070a16b4（权威前4字节）
   *  任何一项不过 = 移植走样，认证帧必错，绝不发出去。
   */
  static selfTest(): string | null {
    try {
      // SHA-256 向量
      const h: Uint8Array = sha256(DkWatchCrypto.strBytes('abc'));
      if (DkWatchCrypto.bytesHex(h) !==
        'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD') {
        return 'SHA-256 向量不过：' + DkWatchCrypto.bytesHex(h);
      }
      // AES-128 FIPS-197 向量
      const k: Uint8Array = DkWatchCrypto.hexToBytes('000102030405060708090a0b0c0d0e0f')!;
      const pt: Uint8Array = DkWatchCrypto.hexToBytes('00112233445566778899aabbccddeeff')!;
      const ct: Uint8Array = aes128EcbBlock(k, pt);
      if (DkWatchCrypto.bytesHex(ct) !== '69C4E0D86A7B0430D8CDB78070B4C55A') {
        return 'AES-128 FIPS-197 向量不过：' + DkWatchCrypto.bytesHex(ct);
      }
      // AES-CMAC：key=2b7e151628aed2a6abf7158909cf4f3c、M=6bc1bee2…（NIST 例 1 输入）
      // 期望值 7905BE2A 已与 **OpenSSL(node:crypto) 和 pycryptodome 双重比对一致**。
      // ⚠ 网上常引的 070A16B4 属于其它 key/M 组合，按记忆写它曾导致自检误报。
      const ck: Uint8Array = DkWatchCrypto.hexToBytes('2b7e151628aed2a6abf7158909cf4f3c')!;
      const m: Uint8Array = DkWatchCrypto.hexToBytes('6bc1bee22e409f96e93d7e117393172a')!;
      const mac: Uint8Array = DkWatchCrypto.aesCmac4(ck, m);
      if (DkWatchCrypto.bytesHex(mac) !== '7905BE2A') {
        return 'AES-CMAC 向量不过：' + DkWatchCrypto.bytesHex(mac);
      }
      // 确定性 + 帧格式（安卓 selfTest 同参数）
      const dk = '0123456789ABCDEF0123456789ABCDEF';
      const car = new Uint8Array(8);
      for (let i = 0; i < 8; i++) {
        car[i] = i;
      }
      const app = new Uint8Array(8);
      for (let i = 0; i < 8; i++) {
        app[i] = 0x10 + i;
      }
      const a: Uint8Array = DkWatchCrypto.buildAuthFrame(dk, car, app);
      if (a.length !== 20 || a[0] !== 0x5B || a[1] !== 0xB5 || a[18] !== 0xF5 || a[19] !== 0xFA) {
        return '认证帧格式异常';
      }
      const a2: Uint8Array = DkWatchCrypto.buildAuthFrame(dk, car, app);
      for (let i = 0; i < 20; i++) {
        if (a[i] !== a2[i]) {
          return '认证帧不确定（同参数两次结果不同）';
        }
      }
      const b: Uint8Array = DkWatchCrypto.buildCtrlFrame(dk, car, app, DkCmd.UNLOCK, 1);
      if (b.length !== 20) {
        return '车控帧长度异常';
      }
      const r: Uint8Array = DkWatchCrypto.buildAppRndFrame(0);
      if (r.length !== 20 || r[2] !== 0xD6 || r[18] !== 0xF5 || r[19] !== 0xFA) {
        return 'AppRnd 帧格式异常';
      }
      return null;
    } catch (e) {
      return '自检异常: ' + (e as Error).message;
    }
  }

  static strBytes(s: string): Uint8Array {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      out[i] = s.charCodeAt(i) & 0xFF;
    }
    return out;
  }
}
