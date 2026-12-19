import { WatchPy } from './WatchPy';
import { WbskTablesData } from './WbskTables';

/**
 * WBSK 白盒 AES-256 信封 —— 从安卓 `byd/Wbsk.kt` 逐字移植（原版自服务器 `wbsk.py` 1:1）。
 *
 * ★ 这是**中国区比亚迪云链路**的唯一信封（安卓注释：`client.py:136` 明确
 *   `WbskCodec if is_china_region else BangcleCodec`），所以那 445 行 + 827KB 的
 *   Bangcle 表完全不用搬。
 *
 * ★ 与本工程另一条链路（WatchChan）**完全不同**，别混：
 *   - WatchChan：扫码授权（手表 App）用的置换表 + 白盒 .so；
 *   - Wbsk：账号密码登录（Dilink 超管服）用的纯查表白盒，**不依赖 .so**。
 *
 * 算法没有标准实现，全是查表 + 半字节 XOR，所以必须逐字节照抄。
 *
 * 信封结构（两层）：
 *   明文 → 内层 wbc 加密 → base64 → 拼上内层 IV → 外层 wbc 加密 → base64
 */

/** 解析后的白盒密钥。 */
export class ParsedWbcKey {
  keyData: Uint8Array = new Uint8Array(0);
  keySizeBits: number = 0;
  numRounds: number = 0;
  isDecrypt: number = 0;
  blockSize: number = 0;
  mode: number = 0;

  constructor(keyData: Uint8Array, keySizeBits: number, numRounds: number,
    isDecrypt: number, blockSize: number, mode: number) {
    this.keyData = keyData;
    this.keySizeBits = keySizeBits;
    this.numRounds = numRounds;
    this.isDecrypt = isDecrypt;
    this.blockSize = blockSize;
    this.mode = mode;
  }
}

const TE1I: number[] = [5, 9, 13, 1];
const TE2I: number[] = [10, 14, 2, 6];
const TE3I: number[] = [15, 3, 7, 11];
const TD1I: number[] = [13, 1, 5, 9];
const TD2I: number[] = [10, 14, 2, 6];
const TD3I: number[] = [7, 11, 15, 3];
const SR: number[] = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11];
const INV_SR: number[] = [0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3];

export class Wbsk {
  // ── 字节表（256 字节）───────────────────────────────────────────────
  private static encInitXor: Uint8Array | null = null;
  private static encRoundXor: Uint8Array | null = null;
  private static encSbox: Uint8Array | null = null;
  private static encFinalXor: Uint8Array | null = null;
  private static decInitXor: Uint8Array | null = null;
  private static decRoundXor: Uint8Array | null = null;
  private static decInvSbox: Uint8Array | null = null;
  private static decFinalXor: Uint8Array | null = null;

  // ── u32 表（256 × 4 字节小端）────────────────────────────────────────
  private static encTe0: number[] | null = null;
  private static encTe1: number[] | null = null;
  private static encTe2: number[] | null = null;
  private static encTe3: number[] | null = null;
  private static decTd0: number[] | null = null;
  private static decTd1: number[] | null = null;
  private static decTd2: number[] | null = null;
  private static decTd3: number[] | null = null;

  private static b64Bytes(b64: string, expect: number): Uint8Array {
    const raw: Uint8Array = WatchPy.b64Decode(b64);
    if (raw.length !== expect) {
      throw new Error('WBSK 表长度异常：' + raw.length + ' != ' + expect);
    }
    return raw;
  }

  private static u32(b64: string): number[] {
    const raw: Uint8Array = Wbsk.b64Bytes(b64, 1024);
    const out: number[] = new Array<number>(256);
    for (let i = 0; i < 256; i++) {
      // 小端拼装；用乘法而非 | 移位，避免 JS 32 位符号位问题
      out[i] = raw[i * 4] + raw[i * 4 + 1] * 256 + raw[i * 4 + 2] * 65536 + raw[i * 4 + 3] * 16777216;
    }
    return out;
  }

  /** 懒加载全部表（解码后的二进制占约 12KB，首次调用时建）。 */
  static ensureTables(): void {
    if (Wbsk.encInitXor !== null) return;
    const T = WbskTablesData;
    Wbsk.encInitXor = Wbsk.b64Bytes(T.ENC_INIT_XOR, 256);
    Wbsk.encRoundXor = Wbsk.b64Bytes(T.ENC_ROUND_XOR, 256);
    Wbsk.encSbox = Wbsk.b64Bytes(T.ENC_SBOX, 256);
    Wbsk.encFinalXor = Wbsk.b64Bytes(T.ENC_FINAL_XOR, 256);
    Wbsk.decInitXor = Wbsk.b64Bytes(T.DEC_INIT_XOR, 256);
    Wbsk.decRoundXor = Wbsk.b64Bytes(T.DEC_ROUND_XOR, 256);
    Wbsk.decInvSbox = Wbsk.b64Bytes(T.DEC_INV_SBOX, 256);
    Wbsk.decFinalXor = Wbsk.b64Bytes(T.DEC_FINAL_XOR, 256);
    Wbsk.encTe0 = Wbsk.u32(T.ENC_TE0);
    Wbsk.encTe1 = Wbsk.u32(T.ENC_TE1);
    Wbsk.encTe2 = Wbsk.u32(T.ENC_TE2);
    Wbsk.encTe3 = Wbsk.u32(T.ENC_TE3);
    Wbsk.decTd0 = Wbsk.u32(T.DEC_TD0);
    Wbsk.decTd1 = Wbsk.u32(T.DEC_TD1);
    Wbsk.decTd2 = Wbsk.u32(T.DEC_TD2);
    Wbsk.decTd3 = Wbsk.u32(T.DEC_TD3);
  }

  /**
   * 白盒里的"半字节 XOR"（wbsk.py:116）。
   * ⚠ 关键细节：高半字节取 `& 0xF0`、低半字节取 `>> 4` —— 两边不对称，别"看着差不多"改对称。
   */
  static protXor(table: Uint8Array, a: number, b: number): number {
    const hi: number = table[(((a >> 4) << 4) ^ (b >> 4)) & 0xFF] & 0xF0;
    const lo: number = (table[(((a & 0xF) << 4) ^ (b & 0xF)) & 0xFF] & 0xFF) >> 4;
    return hi | lo;
  }

  /** wbsk.py:122 —— 白盒密钥 blob 解析（头部 4 字节异或出 mode，后面是异或过的轮密钥）。 */
  static parseWbcKey(hexStr: string): ParsedWbcKey {
    const raw: Uint8Array = WatchPy.hexToBytes(hexStr);
    if (raw.length < 5) {
      throw new Error('WBC key  太短：' + raw.length);
    }
    const mode: number = raw[0] ^ raw[3];
    const keyData: Uint8Array = new Uint8Array(raw.length - 4);
    for (let i = 4; i < raw.length; i++) {
      keyData[i - 4] = raw[i] ^ raw[i % 3];
    }
    let bits: number;
    switch (mode) {
      case 0x00: case 0x01: bits = 0x80; break;
      case 0x02: case 0x03: bits = 0xC0; break;
      case 0x04: case 0x05: bits = 0x80; break;
      case 0x06: case 0x07: bits = 0x40; break;
      case 0x08: case 0x09: bits = 0xC0; break;
      case 0x0A: case 0x0B: bits = 0x80; break;
      case 0x0C: case 0x0D: bits = 0x80; break;
      case 0x0E: case 0x0F: bits = 0xC0; break;
      case 0x10: case 0x11: bits = 0x100; break;
      case 0x12: case 0x13: bits = 0x40; break;
      case 0x14: case 0x15: bits = 0xC0; break;
      case 0x16: case 0x17: bits = 0x80; break;
      default:
        throw new Error('未知 WBC mode: 0x' + mode.toString(16));
    }
    const rounds: number = (bits >> 5) + 6;
    const blockSize: number = (mode === 6 || mode === 7 || mode === 0x12 || mode === 0x13) ? 8 : 16;
    return new ParsedWbcKey(keyData, bits, rounds, mode & 1, blockSize, mode);
  }

  /** wbsk.py:173 —— 白盒加密单块。 */
  static encryptBlock(inp: Uint8Array, keyData: Uint8Array, numRounds: number): Uint8Array {
    Wbsk.ensureTables();
    const tInitXor: Uint8Array = Wbsk.encInitXor as Uint8Array;
    const tRoundXor: Uint8Array = Wbsk.encRoundXor as Uint8Array;
    const tSbox: Uint8Array = Wbsk.encSbox as Uint8Array;
    const tFinalXor: Uint8Array = Wbsk.encFinalXor as Uint8Array;
    const te0: number[] = Wbsk.encTe0 as number[];
    const te1: number[] = Wbsk.encTe1 as number[];
    const te2: number[] = Wbsk.encTe2 as number[];
    const te3: number[] = Wbsk.encTe3 as number[];

    const state: Uint8Array = new Uint8Array(16);
    const temp1: Uint8Array = new Uint8Array(16);
    const temp2: Uint8Array = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      state[i] = Wbsk.protXor(tInitXor, inp[i], keyData[i]);
    }

    for (let r = 1; r < numRounds; r++) {
      for (let c = 0; c < 4; c++) {
        const v: number = te0[state[c * 4]];
        temp1[c * 4] = (v >>> 24) & 0xFF;
        temp1[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp1[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp1[c * 4 + 3] = v & 0xFF;
      }
      for (let c = 0; c < 4; c++) {
        const v: number = te1[state[TE1I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      for (let c = 0; c < 4; c++) {
        const v: number = te2[state[TE2I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      for (let c = 0; c < 4; c++) {
        const v: number = te3[state[TE3I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      const rkOff: number = r * 16;
      for (let i = 0; i < 16; i++) {
        state[i] = Wbsk.protXor(tRoundXor, temp1[i], keyData[rkOff + i]);
      }
    }

    for (let i = 0; i < 16; i++) {
      temp1[i] = tSbox[state[SR[i]]];
    }
    const output: Uint8Array = new Uint8Array(16);
    const frkOff: number = numRounds * 16;
    for (let i = 0; i < 16; i++) {
      output[i] = Wbsk.protXor(tFinalXor, temp1[i], keyData[frkOff + i]);
    }
    return output;
  }

  /** wbsk.py:228 —— 白盒解密单块。 */
  static decryptBlock(inp: Uint8Array, keyData: Uint8Array, numRounds: number): Uint8Array {
    Wbsk.ensureTables();
    const tInitXor: Uint8Array = Wbsk.decInitXor as Uint8Array;
    const tRoundXor: Uint8Array = Wbsk.decRoundXor as Uint8Array;
    const tInvSbox: Uint8Array = Wbsk.decInvSbox as Uint8Array;
    const tFinalXor: Uint8Array = Wbsk.decFinalXor as Uint8Array;
    const td0: number[] = Wbsk.decTd0 as number[];
    const td1: number[] = Wbsk.decTd1 as number[];
    const td2: number[] = Wbsk.decTd2 as number[];
    const td3: number[] = Wbsk.decTd3 as number[];

    const state: Uint8Array = new Uint8Array(16);
    const temp1: Uint8Array = new Uint8Array(16);
    const temp2: Uint8Array = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      state[i] = Wbsk.protXor(tInitXor, inp[i], keyData[i]);
    }

    for (let r = 1; r < numRounds; r++) {
      for (let c = 0; c < 4; c++) {
        const v: number = td0[state[c * 4]];
        temp1[c * 4] = (v >>> 24) & 0xFF;
        temp1[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp1[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp1[c * 4 + 3] = v & 0xFF;
      }
      for (let c = 0; c < 4; c++) {
        const v: number = td1[state[TD1I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      for (let c = 0; c < 4; c++) {
        const v: number = td2[state[TD2I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      for (let c = 0; c < 4; c++) {
        const v: number = td3[state[TD3I[c]]];
        temp2[c * 4] = (v >>> 24) & 0xFF;
        temp2[c * 4 + 1] = (v >>> 16) & 0xFF;
        temp2[c * 4 + 2] = (v >>> 8) & 0xFF;
        temp2[c * 4 + 3] = v & 0xFF;
      }
      for (let i = 0; i < 16; i++) {
        temp1[i] = Wbsk.protXor(tRoundXor, temp1[i], temp2[i]);
      }
      const rkOff: number = r * 16;
      for (let i = 0; i < 16; i++) {
        state[i] = Wbsk.protXor(tRoundXor, temp1[i], keyData[rkOff + i]);
      }
    }

    for (let i = 0; i < 16; i++) {
      temp1[i] = tInvSbox[state[INV_SR[i]]];
    }
    const output: Uint8Array = new Uint8Array(16);
    const frkOff: number = numRounds * 16;
    for (let i = 0; i < 16; i++) {
      output[i] = Wbsk.protXor(tFinalXor, temp1[i], keyData[frkOff + i]);
    }
    return output;
  }

  static encryptCbc(plaintext: Uint8Array, keyData: Uint8Array, numRounds: number, iv: Uint8Array): Uint8Array {
    const blockCount: number = Math.floor(plaintext.length / 16);
    const output: Uint8Array = new Uint8Array(plaintext.length);
    let prev: Uint8Array = iv;
    for (let b = 0; b < blockCount; b++) {
      const block: Uint8Array = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        block[i] = plaintext[b * 16 + i] ^ prev[i];
      }
      const enc: Uint8Array = Wbsk.encryptBlock(block, keyData, numRounds);
      output.set(enc, b * 16);
      prev = enc;
    }
    return output;
  }

  static decryptCbc(ciphertext: Uint8Array, keyData: Uint8Array, numRounds: number, iv: Uint8Array): Uint8Array {
    const blockCount: number = Math.floor(ciphertext.length / 16);
    const output: Uint8Array = new Uint8Array(ciphertext.length);
    let prev: Uint8Array = iv;
    for (let b = 0; b < blockCount; b++) {
      const block: Uint8Array = ciphertext.slice(b * 16, b * 16 + 16);
      const dec: Uint8Array = Wbsk.decryptBlock(block, keyData, numRounds);
      for (let i = 0; i < 16; i++) {
        output[b * 16 + i] = dec[i] ^ prev[i];
      }
      prev = block;
    }
    return output;
  }

  // ── nibble 编解码 ────────────────────────────────────────────────────

  static nibbleEncode(buf: Uint8Array): Uint8Array {
    const enc: number[] = WbskTablesData.NIBBLE_ENCODE;
    const out: Uint8Array = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      const b: number = buf[i];
      out[i] = ((enc[b >> 4] << 4) | enc[b & 0xF]) & 0xFF;
    }
    return out;
  }

  static nibbleDecode(buf: Uint8Array): Uint8Array {
    const dec: number[] = WbskTablesData.NIBBLE_DECODE;
    const out: Uint8Array = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      const b: number = buf[i];
      out[i] = ((dec[b >> 4] << 4) | dec[b & 0xF]) & 0xFF;
    }
    return out;
  }

  /** ⚠ 加密侧用 mystery 编码、解密侧用 nibble —— 原版就**不对称**，别"顺手改对"。 */
  static wbcInputEncode(buf: Uint8Array): Uint8Array {
    const enc: number[] = WbskTablesData.MYSTERY_ENCODE;
    const out: Uint8Array = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      const b: number = buf[i];
      out[i] = ((enc[b >> 4] << 4) | enc[b & 0xF]) & 0xFF;
    }
    return out;
  }

  static wbcOutputDecode(buf: Uint8Array): Uint8Array {
    const enc: number[] = WbskTablesData.NIBBLE_ENCODE;
    const out: Uint8Array = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      const b: number = buf[i];
      out[i] = ((enc[enc[b >> 4]] << 4) | enc[enc[b & 0xF]]) & 0xFF;
    }
    return out;
  }

  static stripPkcs7(buf: Uint8Array): Uint8Array {
    if (buf.length === 0) return buf;
    const padVal: number = buf[buf.length - 1];
    if (padVal < 1 || padVal > 16) return buf;
    for (let i = buf.length - padVal; i < buf.length; i++) {
      if (buf[i] !== padVal) return buf;
    }
    return buf.slice(0, buf.length - padVal);
  }

  static addPkcs7(buf: Uint8Array, blockSize: number = 16): Uint8Array {
    const remainder: number = buf.length % blockSize;
    const pad: number = remainder === 0 ? blockSize : blockSize - remainder;
    const out: Uint8Array = new Uint8Array(buf.length + pad);
    out.set(buf, 0);
    for (let i = buf.length; i < out.length; i++) {
      out[i] = pad;
    }
    return out;
  }

  /** 白盒域内的 PKCS7：填充字节本身也要过 mystery 编码。 */
  static addWbcPkcs7(buf: Uint8Array, blockSize: number = 16): Uint8Array {
    const enc: number[] = WbskTablesData.MYSTERY_ENCODE;
    const remainder: number = buf.length % blockSize;
    const padN: number = remainder === 0 ? blockSize : blockSize - remainder;
    const padByte: number = ((enc[padN >> 4] << 4) | enc[padN & 0xF]) & 0xFF;
    const out: Uint8Array = new Uint8Array(buf.length + padN);
    out.set(buf, 0);
    for (let i = buf.length; i < out.length; i++) {
      out[i] = padByte;
    }
    return out;
  }

  private static concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out: Uint8Array = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  // ── 信封 ────────────────────────────────────────────────────────────

  /** wbsk.py:390 —— 顺序不能错，任何一步换了位置结果就全变。 */
  static encryptEnvelope(
    plaintext: string,
    innerEncKeyHex: string,
    innerEncIvHex: string,
    outerEncKeyHex: string,
    outerEncIvHex: string
  ): string {
    const plainBuf: Uint8Array = WatchPy.utf8Encode(plaintext);
    const innerPadded: Uint8Array = Wbsk.addWbcPkcs7(Wbsk.wbcInputEncode(plainBuf));
    const innerKey: ParsedWbcKey = Wbsk.parseWbcKey(innerEncKeyHex);
    const innerIv: Uint8Array = WatchPy.hexToBytes(innerEncIvHex);
    const innerEncrypted: Uint8Array = Wbsk.encryptCbc(innerPadded, innerKey.keyData, innerKey.numRounds, innerIv);
    const innerRaw: Uint8Array = Wbsk.wbcOutputDecode(innerEncrypted);
    const innerB64: string = WatchPy.b64Encode(innerRaw);

    // base64 串按 ISO-8859-1 存字节（等价 latin1）→ 直接取字节数组
    const innerB64Bytes: Uint8Array = WatchPy.utf8Encode(innerB64);
    const outerContentPlain: Uint8Array = Wbsk.concat(innerB64Bytes, Wbsk.wbcOutputDecode(innerIv));
    const outerMystery: Uint8Array = Wbsk.addWbcPkcs7(Wbsk.wbcInputEncode(outerContentPlain));
    const outerKey: ParsedWbcKey = Wbsk.parseWbcKey(outerEncKeyHex);
    const outerIv: Uint8Array = WatchPy.hexToBytes(outerEncIvHex);
    const outerEncrypted: Uint8Array = Wbsk.encryptCbc(outerMystery, outerKey.keyData, outerKey.numRounds, outerIv);
    return WatchPy.b64Encode(Wbsk.wbcOutputDecode(outerEncrypted));
  }

  /** wbsk.py:370。 */
  static decryptEnvelope(base64Str: string, outerKeyHex: string, innerKeyHex: string, outerIvHex: string): string {
    const ZERO256: Uint8Array = new Uint8Array(256);
    const raw: Uint8Array = WatchPy.b64Decode(base64Str);
    const outerEncoded: Uint8Array = Wbsk.concat(Wbsk.nibbleEncode(raw), ZERO256);
    const outerKey: ParsedWbcKey = Wbsk.parseWbcKey(outerKeyHex);
    const outerIv: Uint8Array = WatchPy.hexToBytes(outerIvHex);
    const outerDecrypted: Uint8Array = Wbsk.decryptCbc(outerEncoded, outerKey.keyData, outerKey.numRounds, outerIv);
    const outerContent: Uint8Array = Wbsk.stripPkcs7(Wbsk.nibbleDecode(outerDecrypted.slice(0, raw.length)));
    const contentLen: number = outerContent.length;
    const innerB64: string = WatchPy.utf8Decode(outerContent.slice(0, contentLen - 16));
    const innerIv: Uint8Array = outerDecrypted.slice(contentLen - 16, contentLen);
    const innerRaw: Uint8Array = WatchPy.b64Decode(innerB64);
    const innerEncoded: Uint8Array = Wbsk.concat(Wbsk.nibbleEncode(innerRaw), ZERO256);
    const innerKey: ParsedWbcKey = Wbsk.parseWbcKey(innerKeyHex);
    const innerDecrypted: Uint8Array = Wbsk.decryptCbc(innerEncoded, innerKey.keyData, innerKey.numRounds, innerIv);
    const innerContent: Uint8Array = Wbsk.stripPkcs7(Wbsk.nibbleDecode(innerDecrypted.slice(0, innerRaw.length)));
    return WatchPy.utf8Decode(innerContent);
  }

  /** 用内置常量密钥加密（业务代码只用这个入口）。 */
  static encode(plaintext: string): string {
    return Wbsk.encryptEnvelope(
      plaintext,
      WbskTablesData.KEY_INNER_ENCRYPT,
      WbskTablesData.IV_INNER_ENCRYPT,
      WbskTablesData.KEY_OUTER_ENCRYPT,
      WbskTablesData.IV_OUTER_ENCRYPT
    );
  }

  /** 用内置常量密钥解密。 */
  static decode(base64Str: string): string {
    return Wbsk.decryptEnvelope(
      base64Str,
      WbskTablesData.KEY_OUTER_DECRYPT,
      WbskTablesData.KEY_INNER_DECRYPT,
      WbskTablesData.IV_OUTER_DECRYPT
    );
  }

  /** 自检：encode→decode 往返。 */
  static selftest(): string {
    Wbsk.ensureTables();
    const k: ParsedWbcKey = Wbsk.parseWbcKey(WbskTablesData.KEY_INNER_ENCRYPT);
    const parts: string[] = ['innerKey mode=0x' + k.mode.toString(16) + ' rounds=' + k.numRounds +
      ' blockSize=' + k.blockSize + ' keyData=' + k.keyData.length + 'B'];
    const samples: string[] = [
      '{"a":1}',
      'hello',
      '中文测试 UTF-8',
      '{"appChannel":"99","identifier":"13800138000","reqTimestamp":"1791401903072"}',
    ];
    for (const s of samples) {
      const enc: string = Wbsk.encode(s);
      const dec: string = Wbsk.decode(enc);
      parts.push((dec === s ? '✓' : '✗') + ' len=' + enc.length + ' "' + s.substring(0, 20) + '"');
    }
    return parts.join(' | ');
  }
}