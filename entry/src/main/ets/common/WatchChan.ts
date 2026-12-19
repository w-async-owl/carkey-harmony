import { WatchPy, PyMap } from './WatchPy';
import { WatchCipher } from './WatchCipher';
import { WbskShim } from './WbskShim';
import { Logger } from './Logger';

/**
 * WatchChan —— 手表通道 body 加解密（逐字移植安卓 WatchChan.kt）。
 *
 * 结构 = PreDataTool 外部置换（6 张 256 表） + 原厂白盒 AES（libwbsk_crypto_tool.so）
 *
 * ★★ ct.b() 不是「纯加密器」：加密前会往明文 JSON 尾部追加 8 个设备字段
 *    （ostype / imei / mac / model / sdk / serviceTime / mod / checkcode），
 *    checkcode = obfMd5(已含前 7 字段的 body)。漏掉这步服务端必挂。
 *    追加规则（ct.a）：**仅当 body 以 '}' 或 ']' 结尾时**才插入。
 *
 * 加密 ct.b(msg): prefix('F'/'S') 定档位 → 追加设备字段 → preDataIn0 → 白盒AES → preDataOut0 → base64
 * 解密 ct.c(C):   首字符定档位 → preDataIn1 → 白盒AES → preDataOut1(剥填充)
 *
 * 依赖：resources/rawfile/byd/predata_tables.json（6 张置换表）、wb_keys.json（4 份白盒密钥物料）
 */

/** 白盒加解密提供者（正式= WbskShim；Node 验证时可注入 mock）。 */
export interface WhiteBox {
  encrypt(dataHex: string, keyHex: string, ivHex: string): string;
  decrypt(dataHex: string, keyHex: string, ivHex: string): string;
}

export class WatchChan {
  private static ready: boolean = false;
  private static initErr: string = '';
  private static PRE: Map<string, Uint8Array> = new Map<string, Uint8Array>();
  private static KEYS: Map<string, string> = new Map<string, string>();
  /** 可注入的白盒实现（默认走真 NAPI shim）。 */
  private static wb: WhiteBox = {
    encrypt: (d: string, k: string, iv: string) => WbskShim.encrypt(d, k, iv),
    decrypt: (d: string, k: string, iv: string) => WbskShim.decrypt(d, k, iv)
  };

  /** 默认设备指纹（服务端只校验自洽性）。与安卓保持一致。 */
  static deviceDefault(): PyMap {
    let d: PyMap = WatchPy.map();
    d.set('ostype', 'and');
    d.set('imei', 'BANGCLE01234');
    d.set('mac', '00:00:00:00:00:00');
    d.set('model', 'WATCH');
    d.set('sdk', '35');
    d.set('mod', 'Xiaomi');
    return d;
  }

  static isReady(): boolean {
    return WatchChan.ready;
  }

  static lastError(): string {
    return WatchChan.initErr;
  }

  /** 注入白盒实现（仅测试用）。 */
  static setWhiteBox(wb: WhiteBox): void {
    WatchChan.wb = wb;
  }

  /** Uint8Array（rawfile 读出的原始字节）→ UTF-8 字符串。 */
  static utf8(b: Uint8Array): string {
    let bin: string = '';
    for (let i = 0; i < b.length; i++) {
      bin += String.fromCharCode(b[i]);
    }
    try {
      return decodeURIComponent(escape(bin));
    } catch (e) {
      return bin;
    }
  }

  /**
   * 初始化：解析 rawfile 里的置换表与密钥物料。
   * @param preTxt predata_tables.json 文本
   * @param keyTxt wb_keys.json 文本
   */
  static initFromText(preTxt: string, keyTxt: string): void {
    try {
      // ── 置换表 ──
      // ArkTS 严格模式禁 Object.keys / 动态索引 → 用 JSON.parse 的 reviver 回调收集键
      let pre: Map<string, Uint8Array> = new Map<string, Uint8Array>();
      JSON.parse(preTxt, (key: string, value: Object) => {
        if (key !== '' && value !== null) {
          let arr: number[] = value as number[];
          if (arr.length === 256) {
            pre.set(key, new Uint8Array(arr));
          }
        }
        return value;
      });
      if (pre.size !== 6) {
        throw new Error('置换表数量异常，期望 6 实得 ' + pre.size);
      }
      WatchChan.PRE = pre;

      // ── 密钥物料 ──
      let keys: Map<string, string> = new Map<string, string>();
      JSON.parse(keyTxt, (key: string, value: Object) => {
        if (key !== '' && value !== null) {
          keys.set(key, String(value));
        }
        return value;
      });
      if (keys.size < 4) {
        throw new Error('密钥份数异常，期望 ≥4 实得 ' + keys.size);
      }
      WatchChan.KEYS = keys;

      WatchChan.ready = true;
      WatchChan.initErr = '';
      Logger.add('[通道] 就绪：pre=' + pre.size + ' 表 / keys=' + keys.size + ' 份');
    } catch (e) {
      WatchChan.ready = false;
      WatchChan.initErr = '解析失败: ' + (e as Error).message;
      Logger.add('[通道] 初始化失败：' + WatchChan.initErr);
    }
  }

  private static requireReady(): void {
    if (!WatchChan.ready) {
      throw new Error('通道未就绪：' + WatchChan.initErr);
    }
  }

  private static tbl(name: string): Uint8Array {
    let t: Uint8Array | undefined = WatchChan.PRE.get(name);
    if (t === undefined) {
      throw new Error('缺少置换表 ' + name);
    }
    return t;
  }

  private static key(name: string): string {
    let k: string | undefined = WatchChan.KEYS.get(name);
    if (k === undefined) {
      throw new Error('缺少白盒密钥 ' + name);
    }
    return k;
  }

  // ───────────────────────── 置换表 ─────────────────────────

  static in0(b: Uint8Array): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_DATA_IN0');
    let out: Uint8Array = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) {
      out[i] = t[b[i] & 0xff];
    }
    return out;
  }

  /** in1 对应 Java preDataIn1(byte[])：映射后**尾部补 256 字节**（对齐原库填充约定）。 */
  static in1(b: Uint8Array): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_DATA_IN1');
    let out: Uint8Array = new Uint8Array(b.length + 256);
    for (let i = 0; i < b.length; i++) {
      out[i] = t[b[i] & 0xff];
    }
    return out;
  }

  static out0(b: Uint8Array): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_DATA_OUT0');
    let out: Uint8Array = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) {
      out[i] = t[b[i] & 0xff];
    }
    return out;
  }

  /** 对应 Java preDataOut1(byte[], int)：映射前 n0 字节后剥离填充。 */
  static out1(b: Uint8Array, n0: number): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_DATA_OUT1');
    let n: number = n0;
    let out: Uint8Array = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      out[k] = t[b[k] & 0xff];
    }
    if (n > 0) {
      let p: number = out[n - 1] & 0xff;
      if (p === 0) {
        p = 256;
      }
      if (n > p) {
        n -= p;
      }
    }
    return out.slice(0, n);
  }

  static iv0(b: Uint8Array): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_IV0');
    let out: Uint8Array = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) {
      out[i] = t[b[i] & 0xff];
    }
    return out;
  }

  static iv1(b: Uint8Array): Uint8Array {
    let t: Uint8Array = WatchChan.tbl('T_PRE_IV1');
    let out: Uint8Array = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) {
      out[i] = t[b[i] & 0xff];
    }
    return out;
  }

  // ───────────────────────── ct.a() 追加字段 ─────────────────────────

  /** 对齐 ct.a(String,String,String)：只在 '}' / ']' 结尾时插入。 */
  static appendField(body: string, key: string, value: string): string {
    if (body.endsWith(']')) {
      return body.substring(0, body.length - 2) + ',"' + key + '":"' + value + '"}]';
    }
    if (body.endsWith('}')) {
      return body.substring(0, body.length - 1) + ',"' + key + '":"' + value + '"}';
    }
    return body;
  }

  /**
   * 对齐 ct.b() 前置步骤：依次追加
   * ostype / imei / mac / model / sdk / serviceTime / mod / checkcode。
   * checkcode 最后算，且算的是**已含前 7 个字段**的串。
   */
  static wrapDevice(body: string, device: PyMap | null, serviceTime: string): string {
    let d: PyMap = WatchChan.deviceDefault();
    if (device !== null) {
      device.forEach((v: string, k: string) => d.set(k, v));
    }
    let st: string = serviceTime;
    let b: string = body;
    let order: string[] = ['ostype', 'imei', 'mac', 'model', 'sdk'];
    for (let i = 0; i < order.length; i++) {
      b = WatchChan.appendField(b, order[i], WatchPy.s(d.get(order[i])));
    }
    b = WatchChan.appendField(b, 'serviceTime', st);
    b = WatchChan.appendField(b, 'mod', WatchPy.s(d.get('mod')));
    b = WatchChan.appendField(b, 'checkcode', WatchCipher.obfMd5(b));
    return b;
  }

  // ───────────────────────── 通道 API ─────────────────────────

  /**
   * 完整对齐 ct.b(String)（手表通道加密入口）。
   * @param msg 明文
   * @param prefix "F"=档位0（默认）；"S"=档位1
   * @return prefix + base64 密文
   */
  static b(msg: string, prefix: string, device: PyMap | null, serviceTime: string): string {
    WatchChan.requireReady();
    let variant: number = (prefix === 'S') ? 1 : 0;
    let body: string = WatchChan.wrapDevice(msg, device, serviceTime);
    let x: Uint8Array = WatchChan.in0(WatchPy.utf8Encode(body));
    let iv: Uint8Array = WatchChan.iv0(new Uint8Array(16));
    let yHex: string = WatchChan.wb.encrypt(WatchPy.bytesToHex(x),
      WatchChan.key('wb_enc' + variant), WatchPy.bytesToHex(iv));
    let y: Uint8Array = WatchPy.hexToBytes(yHex);
    return prefix + WatchPy.b64Encode(WatchChan.out0(y));
  }

  /** 完整对齐 ct.c(String)：按首字符 'F'/'S' 选档位后解密，返回明文。 */
  static c(cipher: string): string {
    WatchChan.requireReady();
    if (cipher.length === 0) {
      return '';
    }
    let head: string = cipher.charAt(0);
    let variant: number = (head === 'S') ? 1 : 0;
    let b64: string = (head === 'F' || head === 'S') ? cipher.substring(1) : cipher;
    let cBytes: Uint8Array = WatchPy.b64Decode(b64);
    let x: Uint8Array = WatchChan.in1(cBytes);
    let iv: Uint8Array = WatchChan.iv1(new Uint8Array(16));
    let yHex: string = WatchChan.wb.decrypt(WatchPy.bytesToHex(x),
      WatchChan.key('wb_dec' + variant), WatchPy.bytesToHex(iv));
    let y: Uint8Array = WatchPy.hexToBytes(yHex);
    return WatchPy.utf8Decode(WatchChan.out1(y, cBytes.length));
  }

  // ───────────────────────── 自检（对拍安卓实测值）─────────────────────────

  /** 返回 "" 表示全部一致；否则给出差异明细。 */
  static selftest(): string {
    if (!WatchChan.ready) {
      return '通道未就绪：' + WatchChan.initErr;
    }
    let errs: string = '';
    let chk = (name: string, got: string, exp: string) => {
      if (got !== exp) {
        errs += name + '\n  期望 ' + exp + '\n  实得 ' + got + '\n';
      }
    };
    // ① 最短向量：hello 不以 '}' 结尾 ⇒ 不追加设备字段
    let e1: string = WatchChan.b('hello', 'F', null, '1758800000000');
    chk('ct.b(hello)', e1, 'FsFbBBn9/qw4cYEF9S1Jk6w==');
    chk('ct.c(往返)', WatchChan.c(e1), 'hello');

    // ② 设备字段追加（含 checkcode）
    let wrapped: string = WatchChan.wrapDevice('{"a":1}', null, '1758800000000');
    chk('wrapDevice({a:1})', wrapped,
      '{"a":1,"ostype":"and","imei":"BANGCLE01234","mac":"00:00:00:00:00:00",' +
      '"model":"WATCH","sdk":"35","serviceTime":"1758800000000","mod":"Xiaomi",' +
      '"checkcode":"9991925181762596d46bc8da347d2fff"}');

    // ③ 长向量
    let e2: string = WatchChan.b('{"appVersion":"470","softType":"0"}', 'F', null, '1758800000000');
    chk('ct.b(appVersion)', e2,
      'FcP2mCMhuTTclKaBGJg2MyZx7Q4RxJlCF3oCp9UIvXPuGeLOFQ93P3Bu3wi0Ev+ODGvQBZ4HBclNJyg+TYablWIHzl4' +
      'If8W5t6+rKcVkdz+IlNblRvIUfDfpN0TkdmZVK/ASxT3zWQcj0IFjsE64pkd0JnaOBlqb5M+PrAYZW0lsIPvtGd' +
      '2yPgEz49/FN4QOm5sGhkURJJ/3HvWHEXYy0hDqNbc+eUeJMWANHzEUs036cdkZOetMBQGYLyvJzKn806gvh1Vozi' +
      '7foo+0hn1yT16g9HdSjVLMGbrCMJ5pSK7M=');
    return errs;
  }

  /**
   * 白盒诊断：逐段复现「置换层是否必要」，用于定位 WbskSelfTest ④ 的裸往返误报。
   *
   * ★ 2026-10-26（API 26 真机排查）：原厂白盒不是普通 AES，而是**带域置换的白盒 AES**：
   *   加密 = out0( 白盒AES( in0(x), iv0(iv) ) )，解密 = out1( 白盒AES⁻¹( in1(y), iv1(iv) ) )，
   *   且 out1 里还藏着 PKCS7 去填充（p = out[n-1]）。所以「裸 enc → 裸 dec」本来就不可能还原明文
   *   —— 这是自检写法的问题，不是 .so 在 API 26 上的兼容问题（伪 JNIEnv 两个方向都正常）。
   *
   * 返回 A/B/C 三条路径的结果，一眼能看出缺哪一层（★ 注意：解密侧收到的必须是**经 out0 置换后**
   * 的密文，所以正确链路是 in1(out0(y))，而不是 in1(y)）：
   *   A 完整链（in0→白盒→out0，再 in1→白盒→out1）→ 应回到 68656c6c6f
   *   B 缺 out0（白盒裸密文直接 in1 送去解密）
   *   C 完全裸调（= WbskSelfTest ④ 的做法，不带任何置换）
   */
  static diag(): string {
    if (!WatchChan.ready) {
      return '未就绪：' + WatchChan.initErr;
    }
    const zero16: Uint8Array = new Uint8Array(16);
    const x: Uint8Array = WatchChan.in0(WatchPy.utf8Encode('hello'));
    const iv0Hex: string = WatchPy.bytesToHex(WatchChan.iv0(zero16));
    const iv1Hex: string = WatchPy.bytesToHex(WatchChan.iv1(zero16));
    const encKey: string = WatchChan.key('wb_enc0');
    const decKey: string = WatchChan.key('wb_dec0');

    const yHex: string = WatchChan.wb.encrypt(WatchPy.bytesToHex(x), encKey, iv0Hex);
    const y: Uint8Array = WatchPy.hexToBytes(yHex);
    const yOut: Uint8Array = WatchChan.out0(y);   // 加密侧最后一步：out0

    // A：完整链路（与 ct.b → ct.c 的内核逐字节等价）
    const dA: string = WatchChan.wb.decrypt(WatchPy.bytesToHex(WatchChan.in1(yOut)), decKey, iv1Hex);
    const rA: string = WatchPy.bytesToHex(WatchChan.out1(WatchPy.hexToBytes(dA), yOut.length));

    // B：跳过 out0（把白盒裸密文直接送进解密）
    const dB: string = WatchChan.wb.decrypt(WatchPy.bytesToHex(WatchChan.in1(y)), decKey, iv1Hex);
    const rB: string = WatchPy.bytesToHex(WatchChan.out1(WatchPy.hexToBytes(dB), y.length));

    // C：完全裸调（自检④ 的路径：不 in0/iv0/out0，也不 in1/iv1/out1）
    const yC: string = WatchChan.wb.encrypt('68656c6c6f', encKey, WatchPy.bytesToHex(zero16));
    const dC: string = WatchChan.wb.decrypt(yC, decKey, WatchPy.bytesToHex(zero16));

    const okA: boolean = rA.indexOf('68656c6c6f') === 0;
    return 'A完整链' + (okA ? ' ✓ ' : ' ✗ ') + rA
      + ' ｜ B缺out0 ' + rB
      + ' ｜ C裸调 ' + dC;
  }
}
