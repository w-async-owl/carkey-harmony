import { WatchPy, PyMap } from './WatchPy';

/**
 * WatchCipher —— 手表云端协议的原生加解密原语（逐字移植安卓 WatchCipher.kt，
 * 该文件本身是服务器 watch_crypto.py 与白盒库对拍的产物）。
 *
 * 已实测固定向量（见 selftest）：
 *   obfMd5("abc") = 28e17f723cd24fb0d6963f7d90015098
 *   hmacSha256Hex("hello","key") = 9307B3B9…8B7B（大写）
 *   aes256CbcEncryptBase64Key("HELLO-WORLD-1234", …) = EE4CA93A…3380（大写 hex）
 *
 * ★ MD5 / SHA-256 / HMAC / AES 全部手写纯数组实现，不引 cryptoFramework：
 *   - 规避系统 crypto API 的版本形态差异（createMd vs createMd5 等）
 *   - 可在 Node 上直接跑对拍，先验算法再上机
 */

/* ══════════════════════════ MD5 ══════════════════════════ */

const MD5_S: number[] = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

function md5K(): number[] {
  let k: number[] = [];
  for (let i = 0; i < 64; i++) {
    k.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
  }
  return k;
}

/* ══════════════════════════ SHA-1 ══════════════════════════ */

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/** SHA-1 摘要（20 字节）。Dilink 登录签名 sha1Mixed 的基础。 */
function sha1(msg: Uint8Array): Uint8Array {
  const ml: number = msg.length;
  // padding：0x80 + 0x00* + 8 字节大端比特长度，总长 ≡ 0 (mod 64)
  const rem: number = ml % 64;
  const padLen: number = (rem < 56) ? (56 - rem) : (120 - rem);
  const total: number = ml + padLen + 8;
  const data: Uint8Array = new Uint8Array(total);
  data.set(msg, 0);
  data[ml] = 0x80;
  const bitLenHi: number = Math.floor((ml * 8) / 4294967296);
  const bitLenLo: number = (ml * 8) >>> 0;
  data[total - 8] = (bitLenHi >>> 24) & 0xff;
  data[total - 7] = (bitLenHi >>> 16) & 0xff;
  data[total - 6] = (bitLenHi >>> 8) & 0xff;
  data[total - 5] = bitLenHi & 0xff;
  data[total - 4] = (bitLenLo >>> 24) & 0xff;
  data[total - 3] = (bitLenLo >>> 16) & 0xff;
  data[total - 2] = (bitLenLo >>> 8) & 0xff;
  data[total - 1] = bitLenLo & 0xff;

  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE,
      h3 = 0x10325476, h4 = 0xC3D2E1F0;
  const w: number[] = new Array<number>(80);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const b: number = off + i * 4;
      w[i] = ((data[b] << 24) | (data[b + 1] << 16) | (data[b + 2] << 8) | data[b + 3]) >>> 0;
    }
    for (let i = 16; i < 80; i++) {
      w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5A827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ED9EBA1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8F1BBCDC;
      } else {
        f = b ^ c ^ d;
        k = 0xCA62C1D6;
      }
      const tmp: number = (rotl32(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rotl32(b, 30); b = a; a = tmp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out: Uint8Array = new Uint8Array(20);
  const words: number[] = [h0, h1, h2, h3, h4];
  for (let i = 0; i < 5; i++) {
    out[i * 4] = (words[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (words[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (words[i] >>> 8) & 0xff;
    out[i * 4 + 3] = words[i] & 0xff;
  }
  return out;
}

let MD5_K: number[] | null = null;

export class WatchCipher {
  /** 标准 MD5 摘要（16 字节）。 */
  static md5(data: Uint8Array): Uint8Array {
    if (MD5_K === null) {
      MD5_K = md5K();
    }
    const K: number[] = MD5_K;
    // padding
    const bitLen: number = data.length * 8;
    let padLen: number = (56 - (data.length + 1) % 64 + 64) % 64;
    let total: number = data.length + 1 + padLen + 8;
    let buf: Uint8Array = new Uint8Array(total);
    buf.set(data, 0);
    buf[data.length] = 0x80;
    // 长度：低 8 字节（bitLen < 2^53 安全）
    let lo: number = bitLen >>> 0;
    let hi: number = Math.floor(bitLen / 4294967296);
    buf[total - 8] = lo & 0xff;
    buf[total - 7] = (lo >>> 8) & 0xff;
    buf[total - 6] = (lo >>> 16) & 0xff;
    buf[total - 5] = (lo >>> 24) & 0xff;
    buf[total - 4] = hi & 0xff;
    buf[total - 3] = (hi >>> 8) & 0xff;
    buf[total - 2] = (hi >>> 16) & 0xff;
    buf[total - 1] = (hi >>> 24) & 0xff;

    let a0: number = 0x67452301, b0: number = 0xefcdab89, c0: number = 0x98badcfe, d0: number = 0x10325476;
    let m: number[] = new Array<number>(16);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) {
        m[i] = buf[off + i * 4] | (buf[off + i * 4 + 1] << 8) |
          (buf[off + i * 4 + 2] << 16) | (buf[off + i * 4 + 3] << 24);
      }
      let a: number = a0, b: number = b0, c: number = c0, d: number = d0;
      for (let i = 0; i < 64; i++) {
        let f: number = 0;
        let g: number = 0;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) % 16;
        } else {
          f = c ^ (b | (~d));
          g = (7 * i) % 16;
        }
        const tmp: number = d;
        d = c;
        c = b;
        const sum: number = (a + (f >>> 0) + K[i] + m[g]) | 0;
        b = (b + rotl32(sum, MD5_S[i])) | 0;
        a = tmp;
      }
      a0 = (a0 + a) | 0;
      b0 = (b0 + b) | 0;
      c0 = (c0 + c) | 0;
      d0 = (d0 + d) | 0;
    }
    let out: Uint8Array = new Uint8Array(16);
    out[0] = a0 & 0xff; out[1] = (a0 >>> 8) & 0xff; out[2] = (a0 >>> 16) & 0xff; out[3] = (a0 >>> 24) & 0xff;
    out[4] = b0 & 0xff; out[5] = (b0 >>> 8) & 0xff; out[6] = (b0 >>> 16) & 0xff; out[7] = (b0 >>> 24) & 0xff;
    out[8] = c0 & 0xff; out[9] = (c0 >>> 8) & 0xff; out[10] = (c0 >>> 16) & 0xff; out[11] = (c0 >>> 24) & 0xff;
    out[12] = d0 & 0xff; out[13] = (d0 >>> 8) & 0xff; out[14] = (d0 >>> 16) & 0xff; out[15] = (d0 >>> 24) & 0xff;
    return out;
  }

  /**
   * obfMd5：标准 MD5 摘要按 **4 字节块重排 [3,1,2,0]**，输出小写 hex。
   * 用于 ct.b() 里 checkcode = obfMd5(已追加 7 个设备字段的 body)。
   */
  static obfMd5(s: string): string {
    return WatchCipher.obfMd5Bytes(WatchPy.utf8Encode(s));
  }

  static obfMd5Bytes(src: Uint8Array): string {
    const d: Uint8Array = WatchCipher.md5(src);
    let out: Uint8Array = new Uint8Array(16);
    out.set(d.subarray(12, 16), 0);
    out.set(d.subarray(4, 8), 4);
    out.set(d.subarray(8, 12), 8);
    out.set(d.subarray(0, 4), 12);
    return WatchPy.bytesToHex(out);
  }

  /* ═══════════════════════ SHA-256 / HMAC ═══════════════════════ */

  private static SHA_K: number[] | null = null;

  static sha256(msg: Uint8Array): Uint8Array {
    if (WatchCipher.SHA_K === null) {
      // 前 64 个素数立方根小数部分 * 2^32
      let primes: number[] = [
        2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71,
        73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151,
        157, 163, 167, 173, 179, 181, 191, 193, 197, 199, 211, 223, 227, 229, 233, 239,
        241, 251, 257, 263, 269, 271, 277, 281, 283, 293, 307, 311, 313, 317, 331, 337,
        347, 349, 353, 359, 367, 373, 379, 383, 389, 397, 401, 409, 419, 421, 431, 433,
        439, 443, 449, 457, 461, 463, 467, 479, 487, 491, 499, 503, 509, 521, 523, 541
      ];
      let k: number[] = [];
      for (let i = 0; i < 64; i++) {
        k.push(Math.floor(Math.pow(primes[i], 1 / 3) * 4294967296));
      }
      WatchCipher.SHA_K = k;
    }
    const K: number[] = WatchCipher.SHA_K;
    const bitLen: number = msg.length * 8;
    let padLen: number = (56 - (msg.length + 1) % 64 + 64) % 64;
    let total: number = msg.length + 1 + padLen + 8;
    let buf: Uint8Array = new Uint8Array(total);
    buf.set(msg, 0);
    buf[msg.length] = 0x80;
    let hi: number = Math.floor(bitLen / 4294967296);
    let lo: number = bitLen >>> 0;
    buf[total - 8] = (hi >>> 24) & 0xff;
    buf[total - 7] = (hi >>> 16) & 0xff;
    buf[total - 6] = (hi >>> 8) & 0xff;
    buf[total - 5] = hi & 0xff;
    buf[total - 4] = (lo >>> 24) & 0xff;
    buf[total - 3] = (lo >>> 16) & 0xff;
    buf[total - 2] = (lo >>> 8) & 0xff;
    buf[total - 1] = lo & 0xff;

    let H: number[] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let w: number[] = new Array<number>(64);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = ((buf[off + i * 4] << 24) | (buf[off + i * 4 + 1] << 16) |
          (buf[off + i * 4 + 2] << 8) | buf[off + i * 4 + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const w15: number = w[i - 15];
        const w2: number = w[i - 2];
        const s0: number = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
        const s1: number = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a: number = H[0], b: number = H[1], c: number = H[2], d: number = H[3];
      let e: number = H[4], f: number = H[5], g: number = H[6], hh: number = H[7];
      for (let i = 0; i < 64; i++) {
        const S1: number = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch: number = (e & f) ^ (~e & g);
        const t1: number = (hh + S1 + ch + K[i] + w[i]) >>> 0;
        const S0: number = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj: number = (a & b) ^ (a & c) ^ (b & c);
        const t2: number = (S0 + maj) >>> 0;
        hh = g; g = f; f = e;
        e = (d + t1) >>> 0;
        d = c; c = b; b = a;
        a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + hh) >>> 0;
    }
    let out: Uint8Array = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (H[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
      out[i * 4 + 3] = H[i] & 0xff;
    }
    return out;
  }

  /** hmacSha256Hex：HMAC-SHA256 → **大写** hex（native 实测）。 */
  static hmacSha256Hex(text: string, key: string): string {
    return WatchCipher.hmacSha256HexBytes(WatchPy.utf8Encode(text), WatchPy.utf8Encode(key));
  }

  static hmacSha256HexBytes(msg: Uint8Array, key: Uint8Array): string {
    let k: Uint8Array = key;
    if (k.length > 64) {
      k = WatchCipher.sha256(k);
    }
    let kp: Uint8Array = new Uint8Array(64);
    kp.set(k, 0);
    let ipad: Uint8Array = new Uint8Array(64);
    let opad: Uint8Array = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      ipad[i] = kp[i] ^ 0x36;
      opad[i] = kp[i] ^ 0x5c;
    }
    let inner: Uint8Array = new Uint8Array(64 + msg.length);
    inner.set(ipad, 0);
    inner.set(msg, 64);
    let ih: Uint8Array = WatchCipher.sha256(inner);
    let outer: Uint8Array = new Uint8Array(64 + 32);
    outer.set(opad, 0);
    outer.set(ih, 64);
    return WatchPy.bytesToHexUpper(WatchCipher.sha256(outer));
  }

  /* ═══════════════════════ AES-256-CBC ═══════════════════════ */

  private static SBOX: number[] | null = null;
  private static ISBOX: number[] | null = null;

  private static xtime(a: number): number {
    return ((a << 1) ^ ((a & 0x80) !== 0 ? 0x1b : 0)) & 0xff;
  }

  private static buildSbox(): void {
    let sbox: number[] = new Array<number>(256);
    let p: number = 1, q: number = 1;
    do {
      // p *= 3 in GF(2^8)
      p = (p ^ (p << 1) ^ ((p & 0x80) !== 0 ? 0x1b : 0)) & 0xff;
      // q /= 3 in GF(2^8)（等价于 q *= 0xf6）
      q ^= q << 1; q &= 0xff;
      q ^= q << 2; q &= 0xff;
      q ^= q << 4; q &= 0xff;
      if ((q & 0x80) !== 0) q ^= 0x09;
      q &= 0xff;
      // sbox[p] = q' ^ rot(q',1..4) ^ 0x63
      const x: number = q ^ WatchCipher.rotl8(q, 1) ^ WatchCipher.rotl8(q, 2) ^
        WatchCipher.rotl8(q, 3) ^ WatchCipher.rotl8(q, 4);
      sbox[p] = (x ^ 0x63) & 0xff;
    } while (p !== 1);
    // 循环中 p 从不取 0，索引 0 需显式赋值（sbox[0] = 0x63）
    sbox[0] = 0x63;
    let isbox: number[] = new Array<number>(256);
    for (let i = 0; i < 256; i++) {
      isbox[sbox[i]] = i;
    }
    WatchCipher.SBOX = sbox;
    WatchCipher.ISBOX = isbox;
  }

  private static rotl8(x: number, n: number): number {
    return ((x << n) | (x >>> (8 - n))) & 0xff;
  }

  private static ensureSbox(): void {
    if (WatchCipher.SBOX === null) {
      WatchCipher.buildSbox();
    }
  }

  /**
   * AES 密钥扩展：**按 key 实际长度自适应** 128/192/256 位。
   *
   * ⚠⚠ 曾踩的大坑：这函数原来硬编码 `Nk = 8 / Nr = 14`（即 AES-256），
   *   而 `aesEncryptHexUpper`（登录 encryData 用）是**AES-128**（16 字节密钥）。
   *   传入 16 字节密钥时：① 循环按 32 字节取 key；② 60 个字的扩展表全错；
   *   结果密文完全不对，但**长度仍正常**（PKCS7 补齐后照样16 字节对齐），
   *   于是"看起来没问题"，实际云端解出来是乱码 → 只回笼统的 `code=2网络繁忙`。
   *   靠肉眼比对发现不了，必须与 Node crypto / Java 参考实现对拍。
   *
   * @param key 16 / 24 / 32 字节
   * @returns 展开后的轮密钥（(Nr+1)*16 字节）
   */
  private static expandKey(key: Uint8Array): Uint8Array {
    WatchCipher.ensureSbox();
    const sbox: number[] = WatchCipher.SBOX as number[];
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error('expandKey 密钥长度必须是 16/24/32 字节，实际 ' + key.length);
    }
    const Nk: number = key.length / 4;        // 密钥字数：4 / 6 / 8
    const Nr: number = Nk + 6;               // 轮数：10 / 12 / 14
    const totalWords: number = 4 * (Nr + 1); // 总字数
    // ★ w[i] 是「第 i 个字（4 字节）」，用扁平数组存：字 i 的第 j 字节在 w[i*4+j]。
    //   ⚠ 原实现里「字下标」与「字节下标」混用，且循环起点硬编码 i=8（AES-256 的 Nk），
    //   对 AES-128 会从第 8 字开始扩展 —— 前 4 字（w[4..7]）永远保持 0，
    //   整个轮密钥表全错，但 rk.length 仍是176，**长度检查发现不了**。
    const w: number[] = new Array<number>(totalWords * 4).fill(0);
    for (let i = 0; i < key.length; i++) {
      w[i] = key[i];                       // 前 Nk 个字 = 密钥本身
    }
    let rcon: number = 1;
    for (let i = Nk; i < totalWords; i++) {   // ★ 从 Nk 开始，不是 8
      const p: number = (i - 1) * 4;         // 前一个字
      let t0: number = w[p];
      let t1: number = w[p + 1];
      let t2: number = w[p + 2];
      let t3: number = w[p + 3];
      if (i % Nk === 0) {
        // RotWord + SubWord + Rcon
        const tmp: number = t0;
        t0 = (sbox[t1] ^ rcon) & 0xff;
        t1 = sbox[t2];
        t2 = sbox[t3];
        t3 = sbox[tmp];
        rcon = WatchCipher.xtime(rcon);
      } else if (Nk > 6 && i % Nk === 4) {
        // ★ AES-192/256 才有这一步（额外 SubWord）；AES-128 必须跳过，
        //   否则第 4/8/12… 字被多替换一次。
        t0 = sbox[t0]; t1 = sbox[t1]; t2 = sbox[t2]; t3 = sbox[t3];
      }
      const q: number = (i - Nk) * 4;       // 前 Nk 个字
      w[i * 4] = (w[q] ^ t0) & 0xff;
      w[i * 4 + 1] = (w[q + 1] ^ t1) & 0xff;
      w[i * 4 + 2] = (w[q + 2] ^ t2) & 0xff;
      w[i * 4 + 3] = (w[q + 3] ^ t3) & 0xff;
    }
    let rk: Uint8Array = new Uint8Array(totalWords * 4);
    rk.set(new Uint8Array(w), 0);
    return rk;
  }

  private static mul(a: number, b: number): number {
    let r: number = 0;
    let x: number = a;
    let y: number = b;
    while (y > 0) {
      if ((y & 1) !== 0) {
        r ^= x;
      }
      x = WatchCipher.xtime(x);
      y >>= 1;
    }
    return r & 0xff;
  }

  /** 单块 AES-256 加密（in/out 各 16 字节）。 */
  /**
   * AES 单块加密（ECB 语义，供 CBC 迭代调用）。
   * 轮数由**轮密钥长度**推导（rk.length/16 - 1），支持 128/192/256 位密钥。
   */
  static aesEncryptBlock(rk: Uint8Array, out: Uint8Array, inp: Uint8Array, off: number): void {
    WatchCipher.ensureSbox();
    const sbox: number[] = WatchCipher.SBOX as number[];
    const Nr: number = rk.length / 16 - 1;   // 10 / 12 / 14（原来硬编码 14）
    let s: number[] = new Array<number>(16);
    for (let i = 0; i < 16; i++) {
      s[i] = inp[off + i];
    }
    // AddRoundKey 0
    for (let i = 0; i < 16; i++) {
      s[i] ^= rk[i];
    }
    for (let round = 1; round <= Nr; round++) {
      // SubBytes
      for (let i = 0; i < 16; i++) {
        s[i] = sbox[s[i]];
      }
      // ShiftRows（状态按列主序：s[c*4+r]）
      let t: number[] = new Array<number>(16);
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
          t[c * 4 + r] = s[((c + r) % 4) * 4 + r];
        }
      }
      s = t;
      // MixColumns（最后一轮跳过）
      if (round !== Nr) {
        for (let c = 0; c < 4; c++) {
          const i0: number = c * 4;
          const a0: number = s[i0], a1: number = s[i0 + 1], a2: number = s[i0 + 2], a3: number = s[i0 + 3];
          s[i0] = WatchCipher.mul(a0, 2) ^ WatchCipher.mul(a1, 3) ^ a2 ^ a3;
          s[i0 + 1] = a0 ^ WatchCipher.mul(a1, 2) ^ WatchCipher.mul(a2, 3) ^ a3;
          s[i0 + 2] = a0 ^ a1 ^ WatchCipher.mul(a2, 2) ^ WatchCipher.mul(a3, 3);
          s[i0 + 3] = WatchCipher.mul(a0, 3) ^ a1 ^ a2 ^ WatchCipher.mul(a3, 2);
        }
      }
      // AddRoundKey
      const rkOff: number = round * 16;
      for (let i = 0; i < 16; i++) {
        s[i] ^= rk[rkOff + i];
      }
    }
    for (let i = 0; i < 16; i++) {
      out[i] = s[i];
    }
  }

  /** 单块 AES 解密（等价逆密码：先 AddRoundKey(Nr)，再逐轮逆变换，最后 AddRoundKey(0)）。轮数由 rk 长度推导。 */
  static aesDecryptBlock(rk: Uint8Array, out: Uint8Array, inp: Uint8Array, off: number): void {
    WatchCipher.ensureSbox();
    const isbox: number[] = WatchCipher.ISBOX as number[];
    const Nr: number = rk.length / 16 - 1;   // 10 / 12 / 14（原来硬编码 14）
    let s: number[] = new Array<number>(16);
    for (let i = 0; i < 16; i++) {
      s[i] = inp[off + i];
    }
    // AddRoundKey(Nr)
    const nrOff: number = Nr * 16;
    for (let i = 0; i < 16; i++) {
      s[i] ^= rk[nrOff + i];
    }
    for (let round = Nr - 1; round >= 1; round--) {
      // InvShiftRows
      let t: number[] = new Array<number>(16);
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
          t[((c + r) % 4) * 4 + r] = s[c * 4 + r];
        }
      }
      s = t;
      // InvSubBytes
      for (let i = 0; i < 16; i++) {
        s[i] = isbox[s[i]];
      }
      // AddRoundKey(round)
      const rkOff: number = round * 16;
      for (let i = 0; i < 16; i++) {
        s[i] ^= rk[rkOff + i];
      }
      // InvMixColumns
      for (let c = 0; c < 4; c++) {
        const i0: number = c * 4;
        const a0: number = s[i0], a1: number = s[i0 + 1], a2: number = s[i0 + 2], a3: number = s[i0 + 3];
        s[i0] = WatchCipher.mul(a0, 14) ^ WatchCipher.mul(a1, 11) ^ WatchCipher.mul(a2, 13) ^ WatchCipher.mul(a3, 9);
        s[i0 + 1] = WatchCipher.mul(a0, 9) ^ WatchCipher.mul(a1, 14) ^ WatchCipher.mul(a2, 11) ^ WatchCipher.mul(a3, 13);
        s[i0 + 2] = WatchCipher.mul(a0, 13) ^ WatchCipher.mul(a1, 9) ^ WatchCipher.mul(a2, 14) ^ WatchCipher.mul(a3, 11);
        s[i0 + 3] = WatchCipher.mul(a0, 11) ^ WatchCipher.mul(a1, 13) ^ WatchCipher.mul(a2, 9) ^ WatchCipher.mul(a3, 14);
      }
    }
    // 末轮：InvShiftRows → InvSubBytes → AddRoundKey(0)
    let t2: number[] = new Array<number>(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        t2[((c + r) % 4) * 4 + r] = s[c * 4 + r];
      }
    }
    s = t2;
    for (let i = 0; i < 16; i++) {
      s[i] = isbox[s[i]];
    }
    for (let i = 0; i < 16; i++) {
      s[i] ^= rk[i];
    }
    for (let i = 0; i < 16; i++) {
      out[i] = s[i];
    }
  }

  /** base64 密钥 → 32 字节（不足补零，对齐 Android key32）。 */
  static key32(keyB64: string): Uint8Array {
    const raw: Uint8Array = WatchPy.b64Decode(keyB64);
    let out: Uint8Array = new Uint8Array(32);
    if (raw.length >= 32) {
      out.set(raw.subarray(0, 32), 0);
    } else {
      out.set(raw, 0);
    }
    return out;
  }

  /**
   * aes256CbcEncryptBase64Key：AES-256-CBC，key = base64 解码后取前 32 字节，
   * IV = 全零 16 字节，PKCS7 填充，输出**大写 hex**（不是 base64）。
   */
  static aes256CbcEncryptBase64Key(plain: string, keyB64: string): string {
    return WatchCipher.aes256CbcEncryptBytes(WatchPy.utf8Encode(plain), WatchCipher.key32(keyB64));
  }

  static aes256CbcEncryptBytes(msg: Uint8Array, key32: Uint8Array): string {
    const rk: Uint8Array = WatchCipher.expandKey(key32);
    // PKCS7
    const pad: number = 16 - (msg.length % 16);
    let total: number = msg.length + pad;
    let data: Uint8Array = new Uint8Array(total);
    data.set(msg, 0);
    for (let i = 0; i < pad; i++) {
      data[msg.length + i] = pad;
    }
    let prev: Uint8Array = new Uint8Array(16); // 零 IV
    let out: Uint8Array = new Uint8Array(total);
    let tmp: Uint8Array = new Uint8Array(16);
    let blk: Uint8Array = new Uint8Array(16);
    for (let off = 0; off < total; off += 16) {
      // CBC: 先异或 prev
      for (let i = 0; i < 16; i++) {
        tmp[i] = data[off + i] ^ prev[i];
      }
      WatchCipher.aesEncryptBlock(rk, blk, tmp, 0);
      out.set(blk, off);
      prev = blk.slice(0, 16);
    }
    return WatchPy.bytesToHexUpper(out);
  }

  /** aes256CbcDecryptBase64Key：与加密对称，输入大写/小写 hex 均可。 */
  static aes256CbcDecryptBase64Key(cipherHex: string, keyB64: string): string {
    return WatchCipher.aes256CbcDecryptHex(cipherHex, WatchCipher.key32(keyB64));
  }

  static aes256CbcDecryptHex(cipherHex: string, key32: Uint8Array): string {
    const rk: Uint8Array = WatchCipher.expandKey(key32);
    const c: Uint8Array = WatchPy.hexToBytes(cipherHex);
    if (c.length % 16 !== 0 || c.length === 0) {
      throw new Error('AES-CBC 密文长度非法: ' + c.length);
    }
    let out: Uint8Array = new Uint8Array(c.length);
    let prev: Uint8Array = new Uint8Array(16);
    let tmp: Uint8Array = new Uint8Array(16);
    for (let off = 0; off < c.length; off += 16) {
      WatchCipher.aesDecryptBlock(rk, tmp, c, off);
      for (let i = 0; i < 16; i++) {
        out[off + i] = tmp[i] ^ prev[i];
      }
      prev = c.slice(off, off + 16);
    }
    // 去 PKCS7
    let pad: number = out[out.length - 1] & 0xff;
    if (pad < 1 || pad > 16 || pad > out.length) {
      pad = 0;
    }
    let plain: Uint8Array = out.slice(0, out.length - pad);
    return WatchPy.utf8Decode(plain);
  }

  /* ═══════════════════════ Dilink 主域（账号密码登录）原语 ═══════════════════════ */

  /** MD5 → 小写 hex。 */
  /**
   * MD5 → **大写** hex。
   *
   * ⚠⚠ 必须大写（照安卓 `BydCrypto.md5Hex` 的 `toHex(..., upper = true)`）。
   *   影响面比看起来大得多：
   *     · `pwdLoginKey = md5Hex(md5Hex(pwd))` —— 第二次 md5 的**输入**是大写串，
   *       用小写算出来的密钥完全不同 → encryData 是自洽的乱码，
   *       云端只回笼统的 `code=2 网络繁忙`；
   *     · `contentKey = md5Hex(encryToken)`、`signKey = md5Hex(signToken)`
   *       —— 登录后的每个业务请求都受影响。
   *   基准：md5Hex("TestPwd123") = BC9FB874BC648BC51E7384E81896C05F
   */
  static md5Hex(value: string): string {
    return WatchPy.bytesToHexUpper(WatchCipher.md5(WatchPy.utf8Encode(value)));
  }

  /** SHA-256 → 小写 hex。 */
  static sha256Hex(value: string): string {
    return WatchPy.bytesToHex(WatchCipher.sha256(WatchPy.utf8Encode(value)));
  }

  /** SHA-1 → 20 字节。 */
  static sha1Bytes(value: string): Uint8Array {
    return sha1(WatchPy.utf8Encode(value));
  }

  /**
   * `sha1_mixed`（hashing.py:20）—— Dilink 登录/控车签名核心，三步都不能少：
   *   1. SHA1 → 20 字节；
   *   2. 每字节转 2 位 hex：**偶数下标大写、奇数下标小写**；
   *   3. 遍历结果串，**丢掉「偶数位置上出现的字符 '0'」**（不是丢所有 0）。
   * 官方基准：sha1Mixed("qinl-sign-string-test") = FF3cF68a9735825E553EA3c489e7F9bD2821Bc9
   */
  static sha1Mixed(value: string): string {
    const digest: Uint8Array = sha1(WatchPy.utf8Encode(value));
    let sb = '';
    for (let i = 0; i < digest.length; i++) {
      const h = WatchCipher.bytesToHexPad(digest[i]);
      sb += (i % 2 === 0) ? h.toUpperCase() : h;
    }
    let out = '';
    for (let j = 0; j < sb.length; j++) {
      if (sb.charAt(j) === '0' && j % 2 === 0) continue;
      out += sb.charAt(j);
    }
    return out;
  }

  /** 单字节 → 2 位小写 hex（sha1Mixed 里拼串用）。 */
  static bytesToHexPad(b: number): string {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }

  /**
   * AES-128-CBC / PKCS5 / **零 IV**，key 由**hex 字符串**给出，输出**大写 hex**。
   * ↔ 安卓 `BydCrypto.aesEncryptHex`（用于登录 encryData 与后续请求 encryData）。
   */
  static aesEncryptHexUpper(plaintext: string, keyHex: string): string {
    const key: Uint8Array = WatchPy.hexToBytes(keyHex);
    if (key.length !== 16) {
      throw new Error('aesEncryptHexUpper 需要 128 位密钥，实际 ' + (key.length * 8) + '位');
    }
    const rk: Uint8Array = WatchCipher.expandKey(key);
    const msg: Uint8Array = WatchPy.utf8Encode(plaintext);
    const pad: number = 16 - (msg.length % 16);
    const total: number = msg.length + pad;
    const data: Uint8Array = new Uint8Array(total);
    data.set(msg, 0);
    for (let i = msg.length; i < total; i++) {
      data[i] = pad;
    }
    let prev: Uint8Array = new Uint8Array(16); // 零 IV
    const out: Uint8Array = new Uint8Array(total);
    const tmp: Uint8Array = new Uint8Array(16);
    const blk: Uint8Array = new Uint8Array(16);
    for (let off = 0; off < total; off += 16) {
      for (let i = 0; i < 16; i++) {
        tmp[i] = data[off + i] ^ prev[i];
      }
      WatchCipher.aesEncryptBlock(rk, blk, tmp, 0);
      out.set(blk, off);
      prev = blk.slice(0, 16);
    }
    return WatchPy.bytesToHexUpper(out);
  }

  /**
   * AES-128-CBC 解密（零 IV / PKCS5），key 为 hex 串，输入 hex 密文（大小写皆可）。
   * ↔ 安卓 `BydCrypto.aesDecryptUtf8`（用于解respondData / encryData）。
   */
  static aesDecryptUtf8(cipherHex: string, keyHex: string): string {
    const key: Uint8Array = WatchPy.hexToBytes(keyHex);
    if (key.length !== 16) {
      throw new Error('aesDecryptUtf8 需要 128 位密钥，实际 ' + (key.length * 8) + '位');
    }
    return WatchCipher.aes256CbcDecryptHex(cipherHex, key);
  }

  /* ═══════════════════════ 签名 ═══════════════════════ */

  /**
   * buildWatchSign（s3.java i()）：key 字典序排序 → 跳过 key=="sign" →
   * 每项拼 `k=v&` → 末尾追加 `password=<signKey>` → hmacSha256Hex(该串, signKey)。
   */
  static buildWatchSign(params: PyMap, signKey: string): string {
    let keys: string[] = [];
    params.forEach((v: string, k: string) => {
      if (k === 'sign') {
        return;
      }
      keys.push(k);
    });
    keys.sort();
    let sb: string = '';
    for (let i = 0; i < keys.length; i++) {
      const k: string = keys[i];
      const v: string = params.get(k) as string;
      sb += k + '=' + v + '&';
    }
    sb += 'password=' + signKey;
    return WatchCipher.hmacSha256Hex(sb, signKey);
  }

  /* ═══════════════════════ 自检 ═══════════════════════ */

  /** 用安卓实测固定向量做对拍，返回 "" 表示全部通过。 */
  static selftest(): string {
    let errs: string[] = [];
    const self = WatchCipher;
    let chk = (name: string, got: string, exp: string) => {
      if (got !== exp) {
        errs.push(name + ' 期望=' + exp + ' 实得=' + got);
      }
    };
    chk('obfMd5(abc)', self.obfMd5('abc'), '28e17f723cd24fb0d6963f7d90015098');
    chk('obfMd5(hello)', self.obfMd5('hello'), '1017c592bc4b2a76b9719d915d41402a');
    chk('hmacSha256Hex(hello,key)', self.hmacSha256Hex('hello', 'key'),
      '9307B3B915EFB5171FF14D8CB55FBCC798C6C0EF1456D66DED1A6AA723A58B7B');
    // 安卓侧为 WatchPy.b64e(ByteArray(32) { it.toByte() }) → key 字节为 0x00..0x1f
    let seq: Uint8Array = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      seq[i] = i;
    }
    let kb: string = WatchPy.b64Encode(seq);
    chk('aes256CbcEncryptBase64Key', self.aes256CbcEncryptBase64Key('HELLO-WORLD-1234', kb),
      'EE4CA93AFD4C8B1E460DFB559D69889A27053AAF1B5C487D3611E5FC45843380');
    let m: PyMap = WatchPy.map();
    m.set('watchImei', 'AAA');
    m.set('reqTimestamp', '123');
    m.set('watchModel', 'WATCH');
    chk('buildWatchSign', self.buildWatchSign(m, 'AAA'),
      'AFAFD978485984C510133463F9C8B3470DB017A0FF273BCB22CCBC9B116DEC91');
    // AES 往返
    let rt: string = self.aes256CbcDecryptHex(
      self.aes256CbcEncryptBytes(WatchPy.utf8Encode('hello world 你好'), self.key32(kb)), self.key32(kb));
    chk('aes roundtrip', rt, 'hello world 你好');
    return errs.join('; ');
  }
}

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}
