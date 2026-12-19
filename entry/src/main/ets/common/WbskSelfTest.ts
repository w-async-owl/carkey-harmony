import { WbskShim } from './WbskShim';
import { Logger } from './Logger';

/**
 * WbskSelfTest —— 白盒通道（NAPI shim + 原厂 .so）上机自检。
 *
 * 目的：验证「鸿蒙 dlopen 原厂 Android ARM64 .so + 伪 JNIEnv」这条路真的走得通。
 * 这是整条真出码链路（createQrCode → 服务器 uuid → 比亚迪 App 扫码）的前置条件。
 *
 * 当前为**第一阶段**自检：只验机制（.so 能否加载 + 能否跑通一次加解密往返），
 * 暂不校验 WatchChan 置换/设备字段/checkcode 组合后的官方向量
 * （那个向量需要 WatchChan 完整移植后，在第二阶段自检里对拍）。
 */

/* wb_keys.json 的白盒密钥物料（此自检直接内联，正式链路从 rawfile 读）。 */
const WB_ENC0: string =
  '96c2859660b4b56b27c96a8345ffd65d273e90c46754763b094eba06946eb067eea3d87cdaa56e95d5f6d19bd55e7ac5962a4e8176db356197b096c15833e3a37d09a1c88ed9c5bfb83c465e18ebe92a276f55cd36af55e4dfae2007041994538060f8c79307ba60b405e0c32abfc5d53e2f8daa0dd2bec2f34cac3c31259be51d76e6a998c45b89ffdebfaf5929826ae5b7d4a0c043f59b5f9ab4a41d896c9e8cb4cafa2180ed3785f0d1c01998658052c76ffb';
const WB_DEC0: string =
  '6bc2856a4fb98f7bfdd3dcbb18967e41bddfae74c9b843d9e3ff6c56c12857a4ad0e981a8280d15aa01838c35a24f135c9843381432da07eb3f97b3c8d7ecd4f4e51fc6d508ba6ee2e15e69c2dfe22aefc45a27cba6f0ea9a3f210062948b19f3fa4d0271d74c1e6e751f86d7dd1ec754078a50fd26bc4f18dcf4bac0c9f0310119b25273800057ef2570d2fcbe99de8dbe22f1ed8e0cb74a1716d0393de390c045002792cb32a44c2b40447b95111a14a9aeea9';

export class WbskSelfTest {
  static run(): void {
    try {
      const ver: string = WbskShim.version();
      Logger.add('[白盒自检①] ' + ver);

      // "hello" 的 hex；IV 用 16 字节 0（仅验证机制，正式链路用置换后的 iv0(ZERO16)）
      const dataHex: string = '68656c6c6f';
      const ivHex: string = '00000000000000000000000000000000';

      const enc: string = WbskShim.encrypt(dataHex, WB_ENC0, ivHex);
      Logger.add('[白盒自检②] encrypt("hello") = ' + enc + '（' + (enc.length / 2) + ' 字节）');

      const dec: string = WbskShim.decrypt(enc, WB_DEC0, ivHex);
      Logger.add('[白盒自检③] decrypt 回 = ' + dec);

      // ★ 2026-10-26 结论：这里原来判 `dec` 以 68656c6c6f 开头 ⇒ 报「加解密往返异常」，属**误报**。
      //   原厂白盒是「带域置换的白盒 AES」：加密需套 in0/iv0/out0，解密需套 in1/iv1/out1
      //   （out1 里还含 PKCS7 去填充，见 WatchChan.out1）。裸调 enc→dec 不走置换层，
      //   按设计就不可能还原明文。真正的往返由 WatchChan.selftest() 对拍安卓实测向量负责
      //   （BydKeyAuth.init 里执行，本机已通过：ct.c(ct.b("hello")) == "hello"）。
      //   此处只判「原生库可调用 + 输出 16 字节块对齐」，把机制是否通与协议是否正确分开看。
      const encBytes: number = enc.length / 2;
      const decBytes: number = dec.length / 2;
      const libOk: boolean = encBytes > 0 && encBytes % 16 === 0 && decBytes === encBytes;
      Logger.add('[白盒自检④] 原生库可调用' + (libOk ? ' ✓' : ' ✗')
        + '（enc ' + encBytes + 'B / dec ' + decBytes + 'B；裸调用不含 in0/out0 置换层，'
        + '往返正确性见「通道自检」）');
    } catch (e) {
      Logger.add('[白盒自检✗] 失败：' + (e as Error).message);
    }
  }
}