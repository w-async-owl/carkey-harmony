/**
 * 纯 TS 的 SHA-256 与 AES-128（ECB 单块）—— 教科书实现，零系统 API 依赖。
 *
 * ★ 为什么手写：cryptoFramework 在真机上报 "create C obj failed"
 *   （Md/SymKeyGenerator/Cipher 链上某处 NAPI 对象创建失败），且无更细的错误线索。
 *   DK 算法只需要「SHA-256 一次 + AES-ECB 单块加密」，手写 ~200 行 + 权威向量自检
 *   （FIPS-197 AES 向量 / NIST SHA-256 向量）完全可控。
 */

// ───────────────────────── SHA-256 ─────────────────────────

const SHA_K: number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

/** SHA-256（消息 ≤ 64B 足够：dk 16B + 随机数 16B = 32B 输入）。 */
export function sha256(msg: Uint8Array): Uint8Array {
  // padding
  const len: number = msg.length;
  const bitLenHi: number = Math.floor(len / 0x20000000);
  const bitLenLo: number = (len << 3) >>> 0;
  let paddedLen: number = ((len + 8) >> 6) + 1;
  paddedLen = paddedLen << 6;
  const buf = new Uint8Array(paddedLen);
  for (let i = 0; i < len; i++) {
    buf[i] = msg[i];
  }
  buf[len] = 0x80;
  // 长度大端 64 位（高 32 位放倒数第 8..5 字节）
  buf[paddedLen - 8] = (bitLenHi >>> 24) & 0xFF;
  buf[paddedLen - 7] = (bitLenHi >>> 16) & 0xFF;
  buf[paddedLen - 6] = (bitLenHi >>> 8) & 0xFF;
  buf[paddedLen - 5] = bitLenHi & 0xFF;
  buf[paddedLen - 4] = (bitLenLo >>> 24) & 0xFF;
  buf[paddedLen - 3] = (bitLenLo >>> 16) & 0xFF;
  buf[paddedLen - 2] = (bitLenLo >>> 8) & 0xFF;
  buf[paddedLen - 1] = bitLenLo & 0xFF;

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w: number[] = new Array<number>(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = ((buf[off + i * 4] << 24) | (buf[off + i * 4 + 1] << 16)
        | (buf[off + i * 4 + 2] << 8) | buf[off + i * 4 + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0: number = ((w[i - 15] >>> 7 | w[i - 15] << 25) ^ (w[i - 15] >>> 18 | w[i - 15] << 14)
        ^ (w[i - 15] >>> 3)) >>> 0;
      const s1: number = ((w[i - 2] >>> 17 | w[i - 2] << 15) ^ (w[i - 2] >>> 19 | w[i - 2] << 13)
        ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1: number = ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) >>> 0;
      const ch: number = ((e & f) ^ (~e & g)) >>> 0;
      const t1: number = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
      const S0: number = ((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) >>> 0;
      const maj: number = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2: number = (S0 + maj) >>> 0;
      h = g; g = f; f = e;
      e = (d + t1) >>> 0;
      d = c; c = b; b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const hs: number[] = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (hs[i] >>> 24) & 0xFF;
    out[i * 4 + 1] = (hs[i] >>> 16) & 0xFF;
    out[i * 4 + 2] = (hs[i] >>> 8) & 0xFF;
    out[i * 4 + 3] = hs[i] & 0xFF;
  }
  return out;
}

// ───────────────────────── AES-128（ECB 单块加密）─────────────────────────

const AES_SBOX: number[] = [
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16
];

const AES_RCON: number[] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

/** AES-128 轮密钥扩展（11 组，每组 16B，共 176B）。 */
function aes128ExpandKey(key: Uint8Array): Uint8Array {
  const w = new Uint8Array(176);
  for (let i = 0; i < 16; i++) {
    w[i] = key[i];
  }
  let rconIdx = 0;
  for (let i = 16; i < 176; i += 4) {
    let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 16 === 0) {
      // RotWord + SubWord + Rcon
      const tmp: number = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[rconIdx++];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[tmp];
    }
    w[i] = (w[i - 16] ^ t0) & 0xFF;
    w[i + 1] = (w[i - 15] ^ t1) & 0xFF;
    w[i + 2] = (w[i - 14] ^ t2) & 0xFF;
    w[i + 3] = (w[i - 13] ^ t3) & 0xFF;
  }
  return w;
}

function xtime(x: number): number {
  return (((x << 1) ^ ((x & 0x80) !== 0 ? 0x1b : 0x00)) & 0xFF);
}

/** AES-128 ECB 单块加密（16B in / 16B out）。 */
export function aes128EcbBlock(key: Uint8Array, block: Uint8Array): Uint8Array {
  const rk: Uint8Array = aes128ExpandKey(key);
  // state 按列主序：state[r][c] = s[r + 4c]
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    s[i] = block[i] ^ rk[i];
  }
  for (let round = 1; round <= 10; round++) {
    // SubBytes
    for (let i = 0; i < 16; i++) {
      s[i] = AES_SBOX[s[i]];
    }
    // ShiftRows（行 r 左移 r）
    let t: number;
    t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t;
    t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (round < 10) {
      // MixColumns（★ 3·a = xtime(a) ^ a —— 别写成 (a<<1)^xtime(a)，两项恒等恒零）
      for (let c = 0; c < 4; c++) {
        const i: number = c * 4;
        const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
        s[i] = (xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3) & 0xFF;
        s[i + 1] = (a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3) & 0xFF;
        s[i + 2] = (a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3)) & 0xFF;
        s[i + 3] = ((xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3)) & 0xFF;
      }
    }
    // AddRoundKey
    for (let i = 0; i < 16; i++) {
      s[i] = (s[i] ^ rk[round * 16 + i]) & 0xFF;
    }
  }
  return s;
}
