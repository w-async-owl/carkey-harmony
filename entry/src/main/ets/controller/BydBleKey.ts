import { CarController, ControlResult } from './CarController';
import { CarAction, findCommand } from './CarCommands';
import { BydBleConstants } from '../ble/BydBleConstants';
import { Preferences } from '../common/Preferences';

/**
 * 蓝牙直控实现（★ 依赖原 App 的 .so 加密库，本版为占位 + 移植说明）。
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ⚠ 移植阻塞点（见方案 §5）：原 App 的握手 / 控车帧加签封装在 Android .so 黑盒
 *    - jniLibs/arm64-v8a/libJniBtLib.so（DK 新钥匙：checkIkeyValid / setSocG2 / createKaFrame）
 *    - jniLibs/arm64-v8a/libwbsk_crypto_tool.so（老钥匙 CRC 通道）
 *   Android ELF 无法在鸿蒙 NEXT（musl）直接运行，需二选一：
 *     A. 用 ArkTS 重写算法（先抓明文帧整理开放协议）；
 *     B. 取得鸿蒙版 .so，用 NAPI 封装（此处即调用点）。
 *   以下给出完整结构，真实签名/握手落地后即「插上即用」。
 * ──────────────────────────────────────────────────────────────────────────
 *
 * 已知公开线索（来自 BydBleSignClient.kt）：
 *   - 控车帧 DATA = e5 ‖ cmd ‖ counter(BE16) ‖ ff×8；cmd=0x05 解锁 / 0x07 上锁（真机标定）
 *   - CRC-8：poly=0x07, init=0x00（对 frame[0:17] 计算）
 *   - 服务 UUID = 42594420-4155-544F-E0A9-E50E24DCCA9E
 *   - 控车码：0x05 解锁 / 0x07 上锁 / 0x09 熄火 / 0x0c 关空调 / 0x1a 关车窗
 */
export class BydBleKey implements CarController {
  /** 是否已就绪：本版 .so 未移植 → 恒为 false（待 A/B 落地后改为读钥匙状态）。 */
  isReady(): boolean {
    // TODO(移植): 读取本机钥匙就绪状态（对应安卓 BydBleKeyManager.isKeyReady /
    // LegacyBleFrames.isLegacyReady）。当前返回 false ⇒ 守护会走云端兜底。
    return false;
  }

  /** 通道可用性提示（UI 用）。 */
  readyHint(): string {
    const mac = Preferences.bleTargetMac();
    if (mac.length === 0) return '蓝牙直控未配置：先填车机 MAC';
    if (!Preferences.keyAuthorized()) return '蓝牙直控未授权：请扫码导入钥匙';
    return '蓝牙直控未启用（.so 加密库待移植，见方案 §5）';
  }

  /**
   * 执行一条加签控车帧（★ 待移植）。
   * 真实实现：建立 GATT 会话 → 发 User/Pwd 握手帧（verifyVehicleHandshake）→
   * 发 signed command 帧 → 等车端回执行结果帧。
   */
  private async executeSignedCommand(_mac: string, _cmdCode: number): Promise<ControlResult> {
    // TODO(移植 A/B): 用 ArkTS/NAPI 实现与车机的加签握手 + 控车帧交换。
    return { ok: false, detail: '蓝牙直控未启用（.so 加密库待移植，见方案 §5）' };
  }

  /** 通用指令入口（与云端通道同签名，守护可无差别调用）。 */
  async execute(action: CarAction): Promise<ControlResult> {
    const mac = Preferences.bleTargetMac();
    const spec = findCommand(action);
    return this.executeSignedCommand(mac, spec.bleCmd);
  }

  async unlock(): Promise<ControlResult> {
    const mac = Preferences.bleTargetMac();
    return this.executeSignedCommand(mac, BydBleConstants.CMD_UNLOCK);
  }

  async lock(): Promise<ControlResult> {
    const mac = Preferences.bleTargetMac();
    return this.executeSignedCommand(mac, BydBleConstants.CMD_LOCK);
  }
}
