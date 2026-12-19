import wbsk from 'libwbskshim.so';

/**
 * WbskShim —— 原厂白盒 .so（libwbsk_crypto_tool.so）的 ArkTS 绑定。
 *
 * 底层 NAPI 模块（entry/src/main/cpp/napi_init.c）负责：
 *   运行期 dlopen 原厂 .so + 伪造最小 JNIEnv + 调用其 JNI 导出符号。
 * 对外只暴露 hex 字符串进出的 encrypt/decrypt。
 *
 * ⚠ 白盒密钥物料（wb_keys.json）不要硬编码进代码，由 WatchChan 从 rawfile 读取。
 */
export class WbskShim {
  /** 上报原生模块与原厂 .so 的加载状态（load=OK/FAIL + dlsym 解析情况）。 */
  static version(): string {
    return wbsk.version();
  }

  /** 白盒 AES 加密：data/key/iv 均为 hex 字符串，返回密文 hex。 */
  static encrypt(dataHex: string, keyHex: string, ivHex: string): string {
    return wbsk.encrypt(dataHex, keyHex, ivHex);
  }

  /** 白盒 AES 解密：入参同 encrypt，返回明文 hex。 */
  static decrypt(dataHex: string, keyHex: string, ivHex: string): string {
    return wbsk.decrypt(dataHex, keyHex, ivHex);
  }
}