/**
 * WatchPy —— Python 兼容序列化/编解码工具（逐字移植安卓 WatchPy.kt）。
 *
 * ★ 关键：比亚迪手表通道的请求体是 **Python 风格 JSON**：
 *     json.dumps(d, ensure_ascii=False) → {"k": "v", "k2": "v2"}
 *   冒号和逗号后**都有空格**。服务端签名/加密都作用在这个字符串上，
 *   所以 ArkTS 的 JSON.stringify（紧凑、无空格）是错的，必须逐字复刻 Python。
 *
 * ArkTS 适配：严格模式禁用 any/Record，用 Map<string,string> 保序 + 手写 base64
 * （不依赖 @ohos.util 的 API 形态差异）。
 */

/** 有序键值容器（对应 Python dict / LinkedHashMap）。 */
export type PyMap = Map<string, string>;


export class WatchPy {
  /**
   * 表示字面量 `null` 的哨兵值（Dilink 主域外层报文用）。
   *
   * ⚠ 为什么需要：外层报文里有几个键**即使为 null 也必须存在**
   *   （objective / outModelTypes / softType / version）——它们参与
   *   checkcode = SHA256(紧凑JSON)，键集合和值都影响结果。
   *   而 PyMap 是 Map<string,string>，放不了 null，故用这个哨兵。
   */
  static readonly NULLV: string = '__WATCHPY_NULL__';
  /**
   * 表示「**数字字面量**」的前缀哨兵（序列化时**不加引号**）。
   *
   * ★ 为什么需要：登录报文里 `loginType` 在安卓是 **Int 0**，
   *   序列化成 `"loginType":0`（**无引号**）；而 PyMap 是 Map<string,string>，
   *   直接 put('loginType','0') 会变成 `"loginType":"0"`（**有引号**）。
   *   一个字符的差别 → encryData 密文、sign 签名、checkcode 校验**三处全错**，
   *   云端只会回笼统的 `code=2 网络繁忙`（不是账号密码问题，极难猜）。
   *   用法：`WatchPy.NUMV + '0'` 表示数字 0。
   */
  static readonly NUMV: string = '__WATCHPY_NUM__';
  // ───────────────────────── 字符串字面量 ─────────────────────────

  /** Python json.dumps 的字符串字面量（ensure_ascii=False）。 */
  static quote(s: string): string {
    let sb: string = '"';
    for (let i = 0; i < s.length; i++) {
      const c: string = s.charAt(i);
      const code: number = s.charCodeAt(i);
      if (c === '"') {
        sb += '\\"';
      } else if (c === '\\') {
        sb += '\\\\';
      } else if (c === '\n') {
        sb += '\\n';
      } else if (c === '\r') {
        sb += '\\r';
      } else if (c === '\t') {
        sb += '\\t';
      } else if (c === '\b') {
        sb += '\\b';
      } else if (c === '\f') {
        sb += '\\f';
      } else if (code < 0x20) {
        // Kotlin 侧 String.format("\\u%04x", code)
        let hex: string = code.toString(16);
        while (hex.length < 4) {
          hex = '0' + hex;
        }
        sb += '\\u' + hex;
      } else {
        sb += c;
      }
    }
    return sb + '"';
  }

  /** 值 → Python json.dumps 字面量（仅支持 string / Map / string[] / number / boolean）。 */
  static value(o: Object): string {
    if (o === null || o === undefined) {
      return 'null';
    }
    if (typeof o === 'string') {
      return WatchPy.quote(o as string);
    }
    if (typeof o === 'boolean') {
      return (o as boolean) ? 'true' : 'false';
    }
    if (typeof o === 'number') {
      return WatchPy.num((o as number));
    }
    if (o instanceof Map) {
      return WatchPy.mapToJson(o as Map<string, string>);
    }
    if (Array.isArray(o)) {
      return WatchPy.arrToJson(o as string[]);
    }
    return WatchPy.quote(String(o));
  }

  /** Kotlin 的 Number.toString() 语义：整数不带小数点。 */
  static num(n: number): string {
    if (Number.isInteger(n)) {
      return n.toFixed(0);
    }
    return '' + n;
  }

  /**
   * Dilink 主域专用：**紧凑** JSON（`separators=(",", ":")`，无空格）。
   *
   * ★ 与 mapToJson 的区别（关键，别混用）：
   *   - 手表链路（WatchChan）的报文是 Python `json.dumps` 默认风格，冒号后**有空格**；
   *   - Dilink 主域（登录/车况）用的是 `json.dumps(..., separators=(",",":"))`，
   *     紧凑无空格。checkcode = SHA256(这个串)、encryData = AES(这个串)，
   *     多一个空格就全错。
   *
   * ⚠ 值类型支持 string / null（用 NULLV 哨兵表示字面量 null）。
   */
  static mapToJsonCompact(m: Map<string, string>): string {
    let parts: string[] = [];
    m.forEach((v: string, k: string) => {
      parts.push(WatchPy.quote(k) + ':' + WatchPy.compactValue(v));
    });
    return '{' + parts.join(',') + '}';
  }

  /** 紧凑模式下的值字面量（NULLV → null，其余按字符串）。 */
  static compactValue(v: string): string {
    if (v === WatchPy.NULLV) return 'null';
    if (v.startsWith(WatchPy.NUMV)) return v.substring(WatchPy.NUMV.length);
    return WatchPy.quote(v);
  }

  /** 紧凑 JSON + ASCII 转义（等价 `json.dumps(x, separators=(",",":"), ensure_ascii=True)`）。 */
  static mapToJsonCompactAscii(m: Map<string, string>): string {
    const raw: string = WatchPy.mapToJsonCompact(m);
    let out: string = '';
    for (let i = 0; i < raw.length; i++) {
      const code: number = raw.charCodeAt(i);
      if (code < 128) {
        out += raw.charAt(i);
      } else {
        out += '\\u' + ('0000' + code.toString(16)).slice(-4);
      }
    }
    return out;
  }

  /** Map → {"k": "v", "k2": "v2"}（逗号/冒号后带空格，按插入顺序）。 */
  static mapToJson(m: Map<string, string>): string {
    let parts: string[] = [];
    m.forEach((v: string, k: string) => {
      parts.push(WatchPy.quote(k) + ': ' + WatchPy.quote(v));
    });
    return '{' + parts.join(', ') + '}';
  }

  /** string[] → ["a", "b"]。 */
  static arrToJson(a: string[]): string {
    let parts: string[] = [];
    for (let i = 0; i < a.length; i++) {
      parts.push(WatchPy.quote(a[i]));
    }
    return '[' + parts.join(', ') + ']';
  }

  /** Kotlin 侧的 null → ""。 */
  static s(v: string | null | undefined): string {
    return (v === null || v === undefined) ? '' : v;
  }

  /** 新建有序 map 并按入参顺序写入。 */
  static map(): PyMap {
    return new Map<string, string>();
  }

  /** 单键 map 便捷构造。 */
  static one(k: string, v: string): PyMap {
    let m: Map<string, string> = new Map<string, string>();
    m.set(k, v);
    return m;
  }

  // ───────────────────────── 字节 / 编码 ─────────────────────────

  /** UTF-8 编码（ArkTS 无 TextEncoder，手写以保证行为确定）。 */
  static utf8Encode(s: string): Uint8Array {
    let out: number[] = [];
    for (let i = 0; i < s.length; i++) {
      let c: number = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const c2: number = s.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          c = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6));
        out.push(0x80 | (c & 0x3f));
      } else if (c < 0x10000) {
        out.push(0xe0 | (c >> 12));
        out.push(0x80 | ((c >> 6) & 0x3f));
        out.push(0x80 | (c & 0x3f));
      } else {
        out.push(0xf0 | (c >> 18));
        out.push(0x80 | ((c >> 12) & 0x3f));
        out.push(0x80 | ((c >> 6) & 0x3f));
        out.push(0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  /** UTF-8 解码（非法字节按 Latin-1 兜底，避免抛异常）。 */
  static utf8Decode(b: Uint8Array): string {
    let out: string = '';
    let i: number = 0;
    while (i < b.length) {
      const b0: number = b[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i += 1;
      } else if (b0 >= 0xc0 && b0 < 0xe0 && i + 1 < b.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b[i + 1] & 0x3f));
        i += 2;
      } else if (b0 >= 0xe0 && b0 < 0xf0 && i + 2 < b.length) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f));
        i += 3;
      } else if (b0 >= 0xf0 && i + 3 < b.length) {
        const cp: number = ((b0 & 0x07) << 18) | ((b[i + 1] & 0x3f) << 12) |
          ((b[i + 2] & 0x3f) << 6) | (b[i + 3] & 0x3f);
        const off: number = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (off >> 10), 0xdc00 + (off & 0x3ff));
        i += 4;
      } else {
        out += String.fromCharCode(b0);
        i += 1;
      }
    }
    return out;
  }

  static bytesToHex(b: Uint8Array): string {
    const HEX: string = '0123456789abcdef';
    let sb: string = '';
    for (let i = 0; i < b.length; i++) {
      const v: number = b[i] & 0xff;
      sb += HEX.charAt(v >>> 4) + HEX.charAt(v & 15);
    }
    return sb;
  }

  static bytesToHexUpper(b: Uint8Array): string {
    return WatchPy.bytesToHex(b).toUpperCase();
  }

  static hexToBytes(s: string): Uint8Array {
    const t: string = s.trim();
    const n: number = Math.floor(t.length / 2);
    let out: Uint8Array = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const hi: number = parseInt(t.charAt(i * 2), 16);
      const lo: number = parseInt(t.charAt(i * 2 + 1), 16);
      if (isNaN(hi) || isNaN(lo)) {
        throw new Error('hexToBytes: 非法 hex');
      }
      out[i] = ((hi << 4) | lo) & 0xff;
    }
    return out;
  }

  static b64Encode(b: Uint8Array): string {
    // 标准 base64（对应 Android Base64.NO_WRAP / Python b64encode）
    const T: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out: string = '';
    let i: number = 0;
    while (i + 2 < b.length) {
      const n: number = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8) | (b[i + 2] & 0xff);
      out += T.charAt((n >> 18) & 63) + T.charAt((n >> 12) & 63) +
        T.charAt((n >> 6) & 63) + T.charAt(n & 63);
      i += 3;
    }
    const rest: number = b.length - i;
    if (rest === 1) {
      const n: number = (b[i] & 0xff) << 16;
      out += T.charAt((n >> 18) & 63) + T.charAt((n >> 12) & 63) + '==';
    } else if (rest === 2) {
      const n: number = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8);
      out += T.charAt((n >> 18) & 63) + T.charAt((n >> 12) & 63) + T.charAt((n >> 6) & 63) + '=';
    }
    return out;
  }

  /** 容错 base64 解码（缺省 padding 兜底；忽略空白与非法字符）。 */
  static b64Decode(s: string): Uint8Array {
    const raw: string = s.trim();
    let acc: number = 0;
    let bits: number = 0;
    let out: number[] = [];
    for (let i = 0; i < raw.length; i++) {
      const ch: string = raw.charAt(i);
      if (ch === '=' || ch === '\n' || ch === '\r') {
        continue;
      }
      const v: number = WatchPy.b64Val(ch);
      if (v < 0) {
        continue;
      }
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((acc >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  static b64Val(ch: string): number {
    if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 65;
    if (ch >= 'a' && ch <= 'z') return ch.charCodeAt(0) - 71;
    if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) + 4;
    if (ch === '+') return 62;
    if (ch === '/') return 63;
    return -1;
  }
}
