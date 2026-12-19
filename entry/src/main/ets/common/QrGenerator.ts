/**
 * QrGenerator —— 纯 ArkTS 实现的 QR Code 生成器（仅 byte 模式）。
 *
 * 这是 .verify/qr_node.js 的忠实移植：核心算法逐行对齐 node-qrcode (MIT) core/*，
 * 后者已用 jsqr + ZXing 双重解码验证通过（见 .verify 目录自测脚本）。
 *
 * 为什么不用第三方库：HarmonyOS 没有现成的 node-qrcode 可用，且本 App 需要离线、
 * 无依赖地生成「比亚迪 WatchQrService」同款二维码，因此把算法搬进 ArkTS。
 *
 * ArkTS 适配要点（相对 JS 原版）：
 *   - 禁用 Record / Object.keys → 版本表用 number[]，ECC 映射用 Map<string, number>；
 *   - TextEncoder 不可用 → 手写 UTF-8 编码（覆盖 BMP + 代理对，兼容中文/emoji）；
 *   - Uint8Array.slice 在严格模式受限 → 全部改手动拷贝（sliceFrom / sliceRange）；
 *   - 顶层 IIFE 受限 → GF(256) 表用静态懒初始化（initGf）。
 */

/** 二维码矩阵结果（不含静区）。 */
export class QrMatrix {
  version: number = 0;          // 1..40
  size: number = 0;             // 符号边长（模块数）
  modules: boolean[][] = [];    // size × size，true=黑
  maskPattern: number = 0;      // 0..7
  ecl: string = 'M';            // 纠错等级 L/M/Q/H
}

// ───────── 版本容量表（CODEWORDS_COUNT[version]，version 1..40） ─────────
const CODEWORDS_COUNT: number[] = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991,
  1085, 1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876,
  3034, 3196, 3362, 3532, 3706,
];

// ───────── 每块 EC 码字数（EC_CODEWORDS_TABLE[(version-1)*4 + eclIdx]） ─────────
const EC_CODEWORDS_TABLE: number[] = [
  7, 10, 13, 17, 10, 16, 22, 28, 15, 26, 36, 44, 20, 36, 52, 64, 26, 48, 72, 88, 36, 64, 96, 112,
  40, 72, 108, 130, 48, 88, 132, 156, 60, 110, 160, 192, 72, 130, 192, 224, 80, 150, 224, 264,
  96, 176, 260, 308, 104, 198, 288, 352, 120, 216, 320, 384, 132, 240, 360, 432, 144, 280, 408, 480,
  168, 308, 448, 532, 180, 338, 504, 588, 196, 364, 546, 650, 224, 416, 600, 700, 224, 442, 644, 750,
  252, 476, 690, 816, 270, 504, 750, 900, 300, 560, 810, 960, 312, 588, 870, 1050, 336, 644, 952, 1110,
  360, 700, 1020, 1200, 390, 728, 1050, 1260, 420, 784, 1140, 1350, 450, 812, 1200, 1440, 480, 868,
  1290, 1530, 510, 924, 1350, 1620, 540, 980, 1440, 1710, 570, 1036, 1530, 1800, 570, 1066, 1590, 1890,
  600, 1120, 1680, 1980, 630, 1190, 1770, 2100, 660, 1240, 1860, 2220, 720, 1340, 1980, 2310, 750, 1372,
  2040, 2430,
];

// ───────── 块数（EC_BLOCKS_TABLE[(version-1)*4 + eclIdx]） ─────────
const EC_BLOCKS_TABLE: number[] = [
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 1, 2, 2, 4, 1, 2, 4, 4, 2, 4, 4, 4, 2, 4, 6, 5, 2, 4, 6, 6,
  2, 5, 8, 8, 4, 5, 8, 8, 4, 5, 8, 11, 4, 8, 10, 11, 4, 9, 12, 16, 4, 9, 16, 16, 6, 10, 12, 18,
  6, 10, 17, 16, 6, 11, 16, 19, 6, 13, 18, 21, 7, 14, 21, 25, 8, 16, 20, 25, 8, 17, 23, 25, 9, 17,
  23, 34, 9, 18, 25, 30, 10, 20, 27, 32, 12, 21, 29, 35, 12, 23, 34, 37, 12, 25, 34, 40, 13, 26, 35,
  42, 14, 28, 38, 45, 15, 29, 40, 48, 16, 31, 43, 51, 17, 33, 45, 54, 18, 35, 48, 57, 19, 37, 51, 60,
  19, 38, 53, 63, 20, 40, 56, 66, 21, 43, 59, 70, 22, 45, 62, 74, 24, 47, 65, 77, 25, 49, 68, 81,
];

const G15: number = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0);
const G15_MASK: number = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
const G18: number =
  (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0);

export class QrGenerator {
  // GF(256) 对数/指数表（懒初始化）
  private static EXP_TABLE: Uint8Array = new Uint8Array(512);
  private static LOG_TABLE: Uint8Array = new Uint8Array(256);
  private static gfInit: boolean = false;

  // ECC 等级映射（与 node-qrcode 一致）
  private static readonly EC_LEVELS: Map<string, number> = new Map<string, number>([
    ['L', 0], ['M', 1], ['Q', 2], ['H', 3],
  ]);
  private static readonly EC_BITS: Map<string, number> = new Map<string, number>([
    ['L', 1], ['M', 0], ['Q', 3], ['H', 2],
  ]);

  private static initGf(): void {
    if (QrGenerator.gfInit) return;
    let x: number = 1;
    for (let i = 0; i < 255; i++) {
      QrGenerator.EXP_TABLE[i] = x;
      QrGenerator.LOG_TABLE[x] = i;
      x <<= 1;
      if ((x & 0x100) !== 0) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) QrGenerator.EXP_TABLE[i] = QrGenerator.EXP_TABLE[i - 255];
    QrGenerator.gfInit = true;
  }

  private static gfLog(n: number): number {
    if (n < 1) throw new Error('log(' + n + ')');
    return QrGenerator.LOG_TABLE[n];
  }
  private static gfExp(n: number): number {
    return QrGenerator.EXP_TABLE[n];
  }
  private static gfMul(x: number, y: number): number {
    if (x === 0 || y === 0) return 0;
    return QrGenerator.EXP_TABLE[QrGenerator.LOG_TABLE[x] + QrGenerator.LOG_TABLE[y]];
  }

  // ───────── 多项式（GF(256)） ─────────
  private static polyMul(p1: Uint8Array, p2: Uint8Array): Uint8Array {
    const coeff: Uint8Array = new Uint8Array(p1.length + p2.length - 1);
    for (let i = 0; i < p1.length; i++) {
      for (let j = 0; j < p2.length; j++) {
        coeff[i + j] = (coeff[i + j] ^ QrGenerator.gfMul(p1[i], p2[j])) & 0xff;
      }
    }
    return coeff;
  }

  private static polyMod(divident: Uint8Array, divisor: Uint8Array): Uint8Array {
    let result: Uint8Array = new Uint8Array(divident.length);
    for (let i = 0; i < divident.length; i++) result[i] = divident[i];
    while (result.length - divisor.length >= 0) {
      const coeff: number = result[0];
      for (let i = 0; i < divisor.length; i++) {
        result[i] = (result[i] ^ QrGenerator.gfMul(divisor[i], coeff)) & 0xff;
      }
      let offset: number = 0;
      while (offset < result.length && result[offset] === 0) offset++;
      result = QrGenerator.sliceFrom(result, offset);
    }
    return result;
  }

  private static generateECPolynomial(degree: number): Uint8Array {
    let poly: Uint8Array = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
      poly = QrGenerator.polyMul(poly, new Uint8Array([1, QrGenerator.gfExp(i)]));
    }
    return poly;
  }

  // ───────── 小工具：Uint8Array 切片（避免严格模式不支持的 slice） ─────────
  private static sliceFrom(arr: Uint8Array, start: number): Uint8Array {
    const len: number = arr.length - start;
    const out: Uint8Array = new Uint8Array(len < 0 ? 0 : len);
    for (let i = 0; i < out.length; i++) out[i] = arr[start + i];
    return out;
  }
  private static sliceRange(arr: Uint8Array, start: number, end: number): Uint8Array {
    const out: Uint8Array = new Uint8Array(end - start);
    for (let i = 0; i < out.length; i++) out[i] = arr[start + i];
    return out;
  }

  // ───────── 版本 / 块数 ─────────
  private static getSymbolSize(version: number): number {
    return version * 4 + 17;
  }
  private static getBlocksCount(version: number, eclIdx: number): number {
    return EC_BLOCKS_TABLE[(version - 1) * 4 + eclIdx];
  }
  private static getTotalEcCodewords(version: number, eclIdx: number): number {
    return EC_CODEWORDS_TABLE[(version - 1) * 4 + eclIdx];
  }

  // ───────── BCH（格式位 + 版本位） ─────────
  private static getBCHDigit(data: number): number {
    let d: number = 0;
    let v: number = data;
    while (v !== 0) {
      d++;
      v >>>= 1;
    }
    return d;
  }
  private static readonly G15_BCH: number = QrGenerator.getBCHDigit(G15);
  private static readonly G18_BCH: number = QrGenerator.getBCHDigit(G18);

  private static getFormatBits(ecLevelBit: number, mask: number): number {
    const data: number = (ecLevelBit << 3) | mask;
    let d: number = data << 10;
    while (QrGenerator.getBCHDigit(d) - QrGenerator.G15_BCH >= 0) {
      d ^= G15 << (QrGenerator.getBCHDigit(d) - QrGenerator.G15_BCH);
    }
    return ((data << 10) | d) ^ G15_MASK;
  }
  private static getVersionBits(version: number): number {
    let d: number = version << 12;
    while (QrGenerator.getBCHDigit(d) - QrGenerator.G18_BCH >= 0) {
      d ^= G18 << (QrGenerator.getBCHDigit(d) - QrGenerator.G18_BCH);
    }
    return (version << 12) | d;
  }

  // ───────── 位缓冲 ─────────
  private static bitBufferPut(buf: { buffer: number[]; length: number }, num: number, length: number): void {
    for (let i = 0; i < length; i++) {
      QrGenerator.bitBufferPutBit(buf, ((num >>> (length - i - 1)) & 1) === 1);
    }
  }
  private static bitBufferPutBit(buf: { buffer: number[]; length: number }, bit: boolean): void {
    const bufIndex: number = Math.floor(buf.length / 8);
    if (buf.buffer.length <= bufIndex) buf.buffer.push(0);
    if (bit) buf.buffer[bufIndex] = buf.buffer[bufIndex] | (0x80 >>> (buf.length % 8));
    buf.length++;
  }

  // ───────── 位矩阵 ─────────
  private static newMatrix(size: number): { size: number; data: Uint8Array; reserved: Uint8Array } {
    return {
      size: size,
      data: new Uint8Array(size * size),
      reserved: new Uint8Array(size * size),
    };
  }
  private static mSet(m: { size: number; data: Uint8Array; reserved: Uint8Array }, row: number, col: number, value: boolean, reserved: boolean): void {
    const index: number = row * m.size + col;
    m.data[index] = value ? 1 : 0;
    if (reserved) m.reserved[index] = 1;
  }
  private static mGet(m: { size: number; data: Uint8Array; reserved: Uint8Array }, row: number, col: number): boolean {
    return m.data[row * m.size + col] === 1;
  }
  private static mXor(m: { size: number; data: Uint8Array; reserved: Uint8Array }, row: number, col: number, value: boolean): void {
    const index: number = row * m.size + col;
    m.data[index] = (m.data[index] ^ (value ? 1 : 0)) & 1;
  }
  private static mReserved(m: { size: number; data: Uint8Array; reserved: Uint8Array }, row: number, col: number): boolean {
    return m.reserved[row * m.size + col] === 1;
  }

  // ───────── 功能图形 ─────────
  private static setupFinderPattern(m: { size: number; data: Uint8Array; reserved: Uint8Array }, version: number): void {
    const size: number = m.size;
    const pos: number[][] = [[0, 0], [0, size - 7], [size - 7, 0]];
    for (let i = 0; i < pos.length; i++) {
      const row: number = pos[i][0];
      const col: number = pos[i][1];
      for (let r = -1; r <= 7; r++) {
        if (row + r <= -1 || size <= row + r) continue;
        for (let c = -1; c <= 7; c++) {
          if (col + c <= -1 || size <= col + c) continue;
          if (
            (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
            (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4)
          ) {
            QrGenerator.mSet(m, row + r, col + c, true, true);
          } else {
            QrGenerator.mSet(m, row + r, col + c, false, true);
          }
        }
      }
    }
  }

  private static setupTimingPattern(m: { size: number; data: Uint8Array; reserved: Uint8Array }): void {
    const size: number = m.size;
    for (let r = 8; r < size - 8; r++) {
      QrGenerator.mSet(m, r, 6, r % 2 === 0, true);
      QrGenerator.mSet(m, 6, r, r % 2 === 0, true);
    }
  }

  private static getAlignmentCoords(version: number): number[] {
    if (version === 1) return [];
    const posCount: number = Math.floor(version / 7) + 2;
    const size: number = QrGenerator.getSymbolSize(version);
    const intervals: number = size === 145 ? 26 : Math.ceil((size - 13) / (2 * posCount - 2)) * 2;
    const positions: number[] = [size - 7];
    for (let i = 1; i < posCount - 1; i++) positions[i] = positions[i - 1] - intervals;
    positions.push(6);
    positions.reverse();
    return positions;
  }

  private static setupAlignmentPattern(m: { size: number; data: Uint8Array; reserved: Uint8Array }, version: number): void {
    const pos: number[] = QrGenerator.getAlignmentCoords(version);
    const posLength: number = pos.length;
    for (let i = 0; i < posLength; i++) {
      for (let j = 0; j < posLength; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === posLength - 1) || (i === posLength - 1 && j === 0)) continue;
        const row: number = pos[i];
        const col: number = pos[j];
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            if (r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0)) {
              QrGenerator.mSet(m, row + r, col + c, true, true);
            } else {
              QrGenerator.mSet(m, row + r, col + c, false, true);
            }
          }
        }
      }
    }
  }

  private static setupVersionInfo(m: { size: number; data: Uint8Array; reserved: Uint8Array }, version: number): void {
    const size: number = m.size;
    const bits: number = QrGenerator.getVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const mod: boolean = ((bits >> i) & 1) === 1;
      const row: number = Math.floor(i / 3);
      const col: number = (i % 3) + size - 8 - 3;
      QrGenerator.mSet(m, row, col, mod, true);
      QrGenerator.mSet(m, col, row, mod, true);
    }
  }

  private static setupFormatInfo(m: { size: number; data: Uint8Array; reserved: Uint8Array }, ecLevelBit: number, maskPattern: number): void {
    const size: number = m.size;
    const bits: number = QrGenerator.getFormatBits(ecLevelBit, maskPattern);
    for (let i = 0; i < 15; i++) {
      const mod: boolean = ((bits >> i) & 1) === 1;
      if (i < 6) QrGenerator.mSet(m, i, 8, mod, true);
      else if (i < 8) QrGenerator.mSet(m, i + 1, 8, mod, true);
      else QrGenerator.mSet(m, size - 15 + i, 8, mod, true);

      if (i < 8) QrGenerator.mSet(m, 8, size - i - 1, mod, true);
      else if (i < 9) QrGenerator.mSet(m, 8, 15 - i - 1 + 1, mod, true);
      else QrGenerator.mSet(m, 8, 15 - i - 1, mod, true);
    }
    QrGenerator.mSet(m, size - 8, 8, true, true);
  }

  private static getMaskAt(maskPattern: number, i: number, j: number): boolean {
    switch (maskPattern) {
      case 0: return (i + j) % 2 === 0;
      case 1: return i % 2 === 0;
      case 2: return j % 3 === 0;
      case 3: return (i + j) % 3 === 0;
      case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
      case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
      case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
      case 7: return (((i * j) % 3) + ((i + j) % 2)) % 2 === 0;
      default: throw new Error('bad mask');
    }
  }

  private static applyMask(m: { size: number; data: Uint8Array; reserved: Uint8Array }, pattern: number): void {
    const size: number = m.size;
    for (let col = 0; col < size; col++) {
      for (let row = 0; row < size; row++) {
        if (QrGenerator.mReserved(m, row, col)) continue;
        QrGenerator.mXor(m, row, col, QrGenerator.getMaskAt(pattern, row, col));
      }
    }
  }

  private static setupData(m: { size: number; data: Uint8Array; reserved: Uint8Array }, data: Uint8Array): void {
    const size: number = m.size;
    let inc: number = -1;
    let row: number = size - 1;
    let bitIndex: number = 7;
    let byteIndex: number = 0;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      while (true) {
        for (let c = 0; c < 2; c++) {
          if (!QrGenerator.mReserved(m, row, col - c)) {
            let dark: boolean = false;
            if (byteIndex < data.length) dark = ((data[byteIndex] >>> bitIndex) & 1) === 1;
            QrGenerator.mSet(m, row, col - c, dark, false);
            bitIndex--;
            if (bitIndex === -1) {
              byteIndex++;
              bitIndex = 7;
            }
          }
        }
        row += inc;
        if (row < 0 || size <= row) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
    }
  }

  // ───────── Reed-Solomon 编码 ─────────
  private static rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
    const gen: Uint8Array = QrGenerator.generateECPolynomial(ecCount);
    const padded: Uint8Array = new Uint8Array(data.length + ecCount);
    for (let i = 0; i < data.length; i++) padded[i] = data[i];
    let remainder: Uint8Array = QrGenerator.polyMod(padded, gen);
    const start: number = ecCount - remainder.length;
    if (start > 0) {
      const buff: Uint8Array = new Uint8Array(ecCount);
      for (let i = 0; i < remainder.length; i++) buff[start + i] = remainder[i];
      return buff;
    }
    return remainder;
  }

  // ───────── 构造数据码字（byte 模式） ─────────
  private static createCodewords(buffer: Uint8Array, version: number, eclIdx: number): Uint8Array {
    const totalCodewords: number = CODEWORDS_COUNT[version];
    const ecTotalCodewords: number = QrGenerator.getTotalEcCodewords(version, eclIdx);
    const dataTotalCodewords: number = totalCodewords - ecTotalCodewords;
    const ecTotalBlocks: number = QrGenerator.getBlocksCount(version, eclIdx);
    const blocksInGroup2: number = totalCodewords % ecTotalBlocks;
    const blocksInGroup1: number = ecTotalBlocks - blocksInGroup2;
    const totalCodewordsInGroup1: number = Math.floor(totalCodewords / ecTotalBlocks);
    const dataCodewordsInGroup1: number = Math.floor(dataTotalCodewords / ecTotalBlocks);
    const dataCodewordsInGroup2: number = dataCodewordsInGroup1 + 1;
    const ecCount: number = totalCodewordsInGroup1 - dataCodewordsInGroup1;

    let offset: number = 0;
    const dcData: Uint8Array[] = [];
    const ecData: Uint8Array[] = [];
    for (let b = 0; b < ecTotalBlocks; b++) {
      const dataSize: number = b < blocksInGroup1 ? dataCodewordsInGroup1 : dataCodewordsInGroup2;
      dcData[b] = QrGenerator.sliceRange(buffer, offset, offset + dataSize);
      offset += dataSize;
      ecData[b] = QrGenerator.rsEncode(dcData[b], ecCount);
    }
    const data: Uint8Array = new Uint8Array(totalCodewords);
    let index: number = 0;
    const maxDataSize: number = dataCodewordsInGroup2;
    for (let i = 0; i < maxDataSize; i++) {
      for (let r = 0; r < ecTotalBlocks; r++) {
        if (i < dcData[r].length) {
          data[index] = dcData[r][i];
          index++;
        }
      }
    }
    for (let i = 0; i < ecCount; i++) {
      for (let r = 0; r < ecTotalBlocks; r++) {
        data[index] = ecData[r][i];
        index++;
      }
    }
    return data;
  }

  private static createData(version: number, eclIdx: number, bytes: Uint8Array): Uint8Array {
    const bb: { buffer: number[]; length: number } = { buffer: [], length: 0 };
    QrGenerator.bitBufferPut(bb, 4, 4); // BYTE 模式 = 0100
    const ccBits: number = version >= 1 && version < 10 ? 8 : version < 27 ? 16 : 16;
    QrGenerator.bitBufferPut(bb, bytes.length, ccBits);
    for (let i = 0; i < bytes.length; i++) QrGenerator.bitBufferPut(bb, bytes[i], 8);

    const totalCodewords: number = CODEWORDS_COUNT[version];
    const ecTotalCodewords: number = QrGenerator.getTotalEcCodewords(version, eclIdx);
    const dataTotalCodewordsBits: number = (totalCodewords - ecTotalCodewords) * 8;
    if (bb.length + 4 <= dataTotalCodewordsBits) QrGenerator.bitBufferPut(bb, 0, 4);
    while (bb.length % 8 !== 0) QrGenerator.bitBufferPutBit(bb, false);
    const remainingByte: number = Math.floor((dataTotalCodewordsBits - bb.length) / 8);
    for (let i = 0; i < remainingByte; i++) {
      QrGenerator.bitBufferPut(bb, i % 2 !== 0 ? 0x11 : 0xec, 8);
    }

    const buf: Uint8Array = new Uint8Array(bb.buffer.length);
    for (let i = 0; i < buf.length; i++) buf[i] = bb.buffer[i] & 0xff;
    return QrGenerator.createCodewords(buf, version, eclIdx);
  }

  // ───────── 惩罚打分（选最优掩码） ─────────
  private static getPenalty(m: { size: number; data: Uint8Array; reserved: Uint8Array }): number {
    const size: number = m.size;
    let p: number = 0;
    // N1：行/列连续同色
    for (let row = 0; row < size; row++) {
      let sameCountRow: number = 0;
      let lastRow: number | null = null;
      let sameCountCol: number = 0;
      let lastCol: number | null = null;
      for (let col = 0; col < size; col++) {
        const mc: number = m.data[row * size + col];
        if (mc === lastCol) {
          sameCountCol++;
        } else {
          if (sameCountCol >= 5) p += 3 + (sameCountCol - 5);
          lastCol = mc;
          sameCountCol = 1;
        }
        const nr: number = m.data[col * size + row];
        if (nr === lastRow) {
          sameCountRow++;
        } else {
          if (sameCountRow >= 5) p += 3 + (sameCountRow - 5);
          lastRow = nr;
          sameCountRow = 1;
        }
      }
      if (sameCountCol >= 5) p += 3 + (sameCountCol - 5);
      if (sameCountRow >= 5) p += 3 + (sameCountRow - 5);
    }
    // N2：2×2 同色块
    for (let row = 0; row < size - 1; row++) {
      for (let col = 0; col < size - 1; col++) {
        const last: number =
          m.data[row * size + col] + m.data[row * size + col + 1] +
          m.data[(row + 1) * size + col] + m.data[(row + 1) * size + col + 1];
        if (last === 4 || last === 0) p += 3;
      }
    }
    // N3：1:1:3:1:1 图案（寻找 1011101 0000 或 0000 1011101）
    const check = (bits: number): boolean => bits === 0x5d0 || bits === 0x05d;
    for (let row = 0; row < size; row++) {
      let bc: number = 0;
      let br: number = 0;
      for (let col = 0; col < size; col++) {
        bc = ((bc << 1) & 0x7ff) | m.data[row * size + col];
        if (col >= 10 && check(bc)) p += 40;
        br = ((br << 1) & 0x7ff) | m.data[col * size + row];
        if (col >= 10 && check(br)) p += 40;
      }
    }
    // N4：黑白占比
    let dark: number = 0;
    for (let i = 0; i < size * size; i++) dark += m.data[i];
    const k: number = Math.abs(Math.ceil((dark * 100) / (size * size) / 5) - 10);
    p += k * 10;
    return p;
  }

  /** 手写 UTF-8 编码（覆盖 BMP + 代理对，兼容中文 / emoji）。 */
  private static utf8Encode(str: string): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < str.length; i++) {
      let code: number = str.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6));
        out.push(0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const hi: number = code;
        const lo: number = str.charCodeAt(i + 1);
        code = ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
        out.push(0xf0 | (code >> 18));
        out.push(0x80 | ((code >> 12) & 0x3f));
        out.push(0x80 | ((code >> 6) & 0x3f));
        out.push(0x80 | (code & 0x3f));
        i++;
      } else {
        out.push(0xe0 | (code >> 12));
        out.push(0x80 | ((code >> 6) & 0x3f));
        out.push(0x80 | (code & 0x3f));
      }
    }
    const arr: Uint8Array = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) arr[i] = out[i] & 0xff;
    return arr;
  }

  // ───────── 主入口 ─────────
  /**
   * 生成二维码矩阵。
   * @param text  编码内容（字节模式，自动 UTF-8）
   * @param eclStr 纠错等级 'L'|'M'|'Q'|'H'，默认 'M'
   * @param fixedMask 固定掩码 0..7，传 -1 则自动选最优
   */
  static generate(text: string, eclStr: string = 'M', fixedMask: number = -1): QrMatrix {
    QrGenerator.initGf();
    const eclIdx: number = QrGenerator.EC_LEVELS.has(eclStr) ? QrGenerator.EC_LEVELS.get(eclStr)! : 1;
    const ecLevelBit: number = QrGenerator.EC_BITS.has(eclStr) ? QrGenerator.EC_BITS.get(eclStr)! : 0;
    const bytes: Uint8Array = QrGenerator.utf8Encode(text);

    let version: number = 1;
    for (; version <= 40; version++) {
      const totalCodewords: number = CODEWORDS_COUNT[version];
      const ecTotalCodewords: number = QrGenerator.getTotalEcCodewords(version, eclIdx);
      const dataBits: number = (totalCodewords - ecTotalCodewords) * 8;
      const ccBits: number = version >= 1 && version < 10 ? 8 : version < 27 ? 16 : 16;
      const needed: number = 4 + ccBits + bytes.length * 8;
      if (needed <= dataBits) break;
    }
    if (version > 40) throw new Error('数据过长，无法编码');

    const codewords: Uint8Array = QrGenerator.createData(version, eclIdx, bytes);
    const size: number = QrGenerator.getSymbolSize(version);
    const m = QrGenerator.newMatrix(size);

    QrGenerator.setupFinderPattern(m, version);
    QrGenerator.setupTimingPattern(m);
    QrGenerator.setupAlignmentPattern(m, version);
    QrGenerator.setupFormatInfo(m, ecLevelBit, 0); // 占位
    if (version >= 7) QrGenerator.setupVersionInfo(m, version);
    QrGenerator.setupData(m, codewords);

    let maskPattern: number = fixedMask >= 0 && fixedMask <= 7 ? fixedMask : 0;
    if (fixedMask < 0 || fixedMask > 7) {
      maskPattern = 0;
      let best: number = 0;
      let lower: number = Number.MAX_SAFE_INTEGER;
      for (let p = 0; p < 8; p++) {
        QrGenerator.applyMask(m, p);
        const penalty: number = QrGenerator.getPenalty(m);
        QrGenerator.applyMask(m, p); // 撤销
        if (penalty < lower) {
          lower = penalty;
          best = p;
        }
      }
      maskPattern = best;
    }
    QrGenerator.applyMask(m, maskPattern);
    QrGenerator.setupFormatInfo(m, ecLevelBit, maskPattern);

    const grid: boolean[][] = [];
    for (let r = 0; r < size; r++) {
      const row: boolean[] = [];
      for (let c = 0; c < size; c++) row.push(QrGenerator.mGet(m, r, c));
      grid.push(row);
    }
    const result: QrMatrix = new QrMatrix();
    result.version = version;
    result.size = size;
    result.modules = grid;
    result.maskPattern = maskPattern;
    result.ecl = eclStr;
    return result;
  }

  /**
   * 把 QrMatrix 渲染成 RGBA 像素缓冲（白底黑模块，含 4 模块静区），供 PixelMap 使用。
   */
  static toRgba(matrix: QrMatrix, scale: number, quiet: number): { buffer: ArrayBuffer; width: number; height: number } {
    const dim: number = (matrix.size + quiet * 2) * scale;
    const rgba: Uint8Array = new Uint8Array(dim * dim * 4);
    for (let y = 0; y < dim; y++) {
      for (let x = 0; x < dim; x++) {
        const qx: number = Math.floor(x / scale) - quiet;
        const qy: number = Math.floor(y / scale) - quiet;
        const dark: boolean = qx >= 0 && qy >= 0 && qx < matrix.size && qy < matrix.size && matrix.modules[qy][qx];
        const o: number = (y * dim + x) * 4;
        rgba[o] = dark ? 0 : 255;
        rgba[o + 1] = dark ? 0 : 255;
        rgba[o + 2] = dark ? 0 : 255;
        rgba[o + 3] = 255;
      }
    }
    return { buffer: rgba.buffer, width: dim, height: dim };
  }
}
