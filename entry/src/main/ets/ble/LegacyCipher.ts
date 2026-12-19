import { crc8, crc32, LegacyFrames } from './LegacyFrames';

/**
 * 老钥匙 BLE 会话密文（逆向 libJniBtLib.so 全量还原，已对 4 组 golden 抓包逐字节验证）。
 *
 * 算法全貌（so_raw/verify_full.py 为权威参考实现）：
 *   ① 会话密钥 = 16 位 Diffie-Hellman：
 *      app 选两个 16 位素数 g(底)/p(模)、随机指数 a，pub = g^a mod p；
 *      KA 帧：`5A A5 D0 r r BE(g) r r BE(p) r r BE(pub) FF FF crc8 F5 FA`
 *      （r=随机字节，索引 3/4/7/8/11/12）；车机应答 A55A20，**字节 5-6 BE = g2**
 *      （字节 3-4 恒 00 00；golden 抓包 4/4 实证，勿按 3-4 解析）。
 *      shared = g2^a mod p；
 *      key = [crc32(BE16(shared)), crc32(BE16(p^g)), crc32(BE16(pub)), crc32(BE16(g2))]
 *      （crc32 = 标准 zlib CRC32，输入仅 2 字节）。
 *   ② 分组加密 = 4 轮 TEA（delta 0x9E3779B9），16 字节块分两半：
 *      前半：TEA_enc(~BE32(b0), ~BE32(b1)) → BE 输出；
 *      后半（CBC 链接）：TEA_enc(BE32(b2)^ct0, BE32(b3)^ct1) → BE 输出。
 *   ③ UserId/Pwd/Ctrl 帧：先按明文格式构造（crc8 覆盖 [0..16] 共 17 字节！），
 *      再把字节 [2..17]（16B）整段加密，头尾 5B B5 / F5 FA 保持明文。
 */
export class LegacyCipher {
  /** 一次 DH 会话的全部参数（KA 帧 + 推 key 所需的指数）。 */
  static ka: { frame: Uint8Array, g: number, p: number, a: number, pub: number } =
    { frame: new Uint8Array(0), g: 0, p: 0, a: 0, pub: 0 };

  /** 4 轮 TEA 加密（输入输出均为无符号 32 位）。 */
  private static teaEnc(v0in: number, v1in: number, k: number[]): number[] {
    let v0: number = v0in >>> 0;
    let v1: number = v1in >>> 0;
    let s: number = 0;
    for (let i = 0; i < 4; i++) {
      s = (s + 0x9E3779B9) >>> 0;
      const t0: number = (((((v1 << 4) >>> 0) + k[0]) >>> 0)
        ^ ((v1 + s) >>> 0)
        ^ ((((v1 >>> 5) + k[1]) >>> 0)));
      v0 = (v0 + t0) >>> 0;
      const t1: number = (((((v0 << 4) >>> 0) + k[2]) >>> 0)
        ^ ((v0 + s) >>> 0)
        ^ ((((v0 >>> 5) + k[3]) >>> 0)));
      v1 = (v1 + t1) >>> 0;
    }
    return [v0, v1];
  }

  private static rd32(b: Uint8Array, o: number): number {
    return (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  }

  private static wr32(out: Uint8Array, o: number, v: number): void {
    out[o] = (v >>> 24) & 0xFF;
    out[o + 1] = (v >>> 16) & 0xFF;
    out[o + 2] = (v >>> 8) & 0xFF;
    out[o + 3] = v & 0xFF;
  }

  /** 加密 16 字节块（so encryptBuffer 等价）。 */
  static encryptBlock(blk: Uint8Array, key: number[]): Uint8Array {
    const out = new Uint8Array(16);
    let v: number[] = LegacyCipher.teaEnc((~LegacyCipher.rd32(blk, 0)) >>> 0,
      (~LegacyCipher.rd32(blk, 4)) >>> 0, key);
    LegacyCipher.wr32(out, 0, v[0]);
    LegacyCipher.wr32(out, 4, v[1]);
    const b0: number = (LegacyCipher.rd32(blk, 8) ^ v[0]) >>> 0;
    const b1: number = (LegacyCipher.rd32(blk, 12) ^ v[1]) >>> 0;
    v = LegacyCipher.teaEnc(b0, b1, key);
    LegacyCipher.wr32(out, 8, v[0]);
    LegacyCipher.wr32(out, 12, v[1]);
    return out;
  }

  /** 加密整帧：字节 [2..17] 替换为密文，头尾不动。 */
  static encryptFrame(frame: Uint8Array, key: number[]): Uint8Array {
    const out = frame.slice(0);
    out.set(LegacyCipher.encryptBlock(frame.slice(2, 18), key), 2);
    return out;
  }

  // ── 16 位 Diffie-Hellman ─────────────────────────────────────────────

  private static modPow(base: number, exp: number, mod: number): number {
    let r: number = 1;
    let b: number = base % mod;
    let e: number = exp;
    while (e > 0) {
      if ((e & 1) !== 0) {
        r = (r * b) % mod;
      }
      b = (b * b) % mod;
      e = e >> 1;
    }
    return r;
  }

  private static isPrime(n: number): boolean {
    if (n < 2 || (n % 2) === 0) {
      return n === 2;
    }
    for (let d = 3; d * d <= n; d += 2) {
      if ((n % d) === 0) {
        return false;
      }
    }
    return true;
  }

  private static randByte(): number {
    return Math.floor(Math.random() * 256) & 0xFF;
  }

  private static randPrime16(): number {
    for (;;) {
      const n: number = 0x8000 + Math.floor(Math.random() * 0x7FFF);
      if (LegacyCipher.isPrime(n)) {
        return n;
      }
    }
  }

  /**
   * 生成动态 KA 帧（对齐 so createKaFrame：随机 16 位素数 g/p、随机指数 a≥2，
   * 索引 3/4/7/8/11/12 填随机字节，crc8 覆盖 [0..16]）。
   */
  static makeKaFrame(): { frame: Uint8Array, g: number, p: number, a: number, pub: number } {
    const g: number = LegacyCipher.randPrime16();
    let p: number = LegacyCipher.randPrime16();
    while (p === g) {
      p = LegacyCipher.randPrime16();
    }
    const a: number = 2 + Math.floor(Math.random() * 0xFFFD);
    const pub: number = LegacyCipher.modPow(g, a, p);
    const f = new Uint8Array(20);
    f[0] = 0x5A;
    f[1] = 0xA5;
    f[2] = 0xD0;
    f[3] = LegacyCipher.randByte();
    f[4] = LegacyCipher.randByte();
    f[5] = (g >> 8) & 0xFF;
    f[6] = g & 0xFF;
    f[7] = LegacyCipher.randByte();
    f[8] = LegacyCipher.randByte();
    f[9] = (p >> 8) & 0xFF;
    f[10] = p & 0xFF;
    f[11] = LegacyCipher.randByte();
    f[12] = LegacyCipher.randByte();
    f[13] = (pub >> 8) & 0xFF;
    f[14] = pub & 0xFF;
    f[15] = 0xFF;
    f[16] = 0xFF;
    f[17] = crc8(f, 17);
    f[18] = 0xF5;
    f[19] = 0xFA;
    const ka = { frame: f, g: g, p: p, a: a, pub: pub };
    LegacyCipher.ka = ka;
    return ka;
  }

  /**
   * 由车机 KA 应答里的 g2 推会话密钥（so setSocG2 等价）。
   * key = [crc32(BE16(shared)), crc32(BE16(p^g)), crc32(BE16(pub)), crc32(BE16(g2))]
   */
  static deriveKey(g: number, p: number, a: number, pub: number, g2: number): number[] {
    const shared: number = LegacyCipher.modPow(g2, a, p);
    const be16 = (x: number): Uint8Array => {
      const b = new Uint8Array(2);
      b[0] = (x >> 8) & 0xFF;
      b[1] = x & 0xFF;
      return b;
    };
    return [
      crc32(be16(shared)),
      crc32(be16((p ^ g) & 0xFFFF)),
      crc32(be16(pub & 0xFFFF)),
      crc32(be16(g2 & 0xFFFF)),
    ];
  }

  // ── 密文帧构造（先明文、后加密 [2..17]）─────────────────────────────

  static encUserIdFrame(uid11: string, key: number[]): Uint8Array {
    return LegacyCipher.encryptFrame(LegacyFrames.userIdFrame(uid11), key);
  }

  static encPwdFrame(pwd14: Uint8Array, key: number[]): Uint8Array {
    return LegacyCipher.encryptFrame(LegacyFrames.pwdFrame(pwd14), key);
  }

  static encCtrlFrame(cmd: number, seq: number, uid11: string, pwd14: Uint8Array,
                      key: number[]): Uint8Array {
    return LegacyCipher.encryptFrame(LegacyFrames.ctrlFrameCrc(cmd, seq, uid11, pwd14), key);
  }

  /**
   * 自检：用 golden 会话 1 全链路比对（暴破指数 a 仅测试用，真发时 a 自己生成）。
   * KA=5AA5D0E08BAEE9BB8B9F05B9430FCEFFFF7AF5FA, g2=0x57B2 →
   *   userid ct=E58961E8FB0958332780FF8B27B78472
   *   pwd    ct=9EE5694B0FF1BACB4E18B981BEBDDE0E
   * null = 通过。
   */
  static selfTest(): string | null {
    const kaHex: string = '5AA5D0E08BAEE9BB8B9F05B9430FCEFFFF7AF5FA';
    const ka: Uint8Array | null = LegacyFrames.hexToBytes(kaHex);
    if (ka === null || ka.length !== 20) {
      return 'ka解析';
    }
    if (crc8(ka, 17) !== ka[17]) {
      return 'ka.crc8';
    }
    const g: number = (ka[5] << 8) | ka[6];
    const p: number = (ka[9] << 8) | ka[10];
    const pub: number = (ka[13] << 8) | ka[14];
    let a: number = -1;
    for (let c = 2; c < 0x10000; c++) {
      if (LegacyCipher.modPow(g, c, p) === pub) {
        a = c;
        break;
      }
    }
    if (a < 0) {
      return 'dh.exp';
    }
    const key: number[] = LegacyCipher.deriveKey(g, p, a, pub, 0x57B2);
    const pwd14: Uint8Array | null =
      LegacyFrames.hexToBytes('E3BDBE846B6F6024960459E8E41E');
    if (pwd14 === null) {
      return 'pwd14';
    }
    // 占位测试号码；仅用于算法自检，不代表真实账号
    const cu: string = LegacyFrames.bytesHex(LegacyCipher.encUserIdFrame('13000000000', key));
    if (cu !== '5BB5' + 'E58961E8FB0958332780FF8B27B78472' + 'F5FA') {
      return 'encUserId';
    }
    const cp: string = LegacyFrames.bytesHex(LegacyCipher.encPwdFrame(pwd14, key));
    if (cp !== '5BB5' + '9EE5694B0FF1BACB4E18B981BEBDDE0E' + 'F5FA') {
      return 'encPwd';
    }
    // 动态 KA 帧自身一致性：crc 正确 + 参数自洽
    const mk = LegacyCipher.makeKaFrame();
    if (crc8(mk.frame, 17) !== mk.frame[17]) {
      return 'makeKa.crc8';
    }
    if (LegacyCipher.modPow(mk.g, mk.a, mk.p) !== mk.pub) {
      return 'makeKa.pub';
    }
    return null;
  }
}
