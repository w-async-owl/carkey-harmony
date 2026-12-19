import { Logger } from '../common/Logger';
import { Preferences } from '../common/Preferences';

/**
 * ★ 1.77（2026-10-29，移植 qinl-car BleRuntime）：「不支持蓝牙」判定记忆。
 *
 * qinl 原版语义（CarActionRunner 决策树第 2 条）：对上电(start)/熄火(off)两类动作
 * **分别**计数「蓝牙发码无应答」次数，连续 3 次 → 写死 `_unsup=true`（SharedPreferences
 * `ble_pwr_*_unsup`），以后路由层强制走云端、不再试蓝牙。价值：车机对某码静默
 * （收了帧不执行也不回执）时，不用每次都白等蓝牙超时再回落。
 *
 * 本工程对应动作：'start'（启动）/ 'stall'（熄火）—— 正是 BLE 直发最容易
 * 「已发送·无回执」的两个（下电瞬间回执必丢）。
 *
 * 与 qinl 的两处有意差异：
 *   ① 只认 detail 含「无回执/无应答」的失败 —— 断连/超时等链路失败**不计数**，
 *      避免人不在车边时反复触发把误判坐实；
 *   ② 隐藏卡「DK 码标定试验」写入标定表时自动清判定 —— qinl 写死不可逆，
 *      我们标定即证据，给误判留一条恢复路。
 */
export class BleRuntime {
  /** qinl BLE_POWER_FAIL_N = 3。 */
  private static readonly FAIL_N: number = 3;

  private static countKey(action: string): string {
    return 'ble_pwr_fail_n_' + action;
  }

  private static unsupKey(action: string): string {
    return 'ble_pwr_unsup_' + action;
  }

  /** 该动作是否已判定不支持蓝牙直发（ControlChannel 据此强制云端）。 */
  static isUnsupported(action: string): boolean {
    if (action !== 'start' && action !== 'stall') {
      return false;
    }
    return Preferences.getBool(BleRuntime.unsupKey(action), false);
  }

  /** 蓝牙直发成功/拿到回执 → 清零计数（不清 unsup：qinl 语义判定不可逆）。 */
  static noteBleOk(action: string): void {
    if (action !== 'start' && action !== 'stall') {
      return;
    }
    if (Preferences.getInt(BleRuntime.countKey(action), 0) > 0) {
      Preferences.put(BleRuntime.countKey(action), 0);
    }
  }

  /**
   * 蓝牙直发失败 → 仅「无回执/无应答」形态计数；达到 3 次写死 unsupported。
   * 日志文案对齐 qinl：「第 N/3 次无应答（再失败 X 次就改走云端）」。
   */
  static noteBleFail(action: string, detail: string): void {
    if (action !== 'start' && action !== 'stall') {
      return;
    }
    if (detail.indexOf('无回执') < 0 && detail.indexOf('无应答') < 0) {
      return; // 链路失败（断连/超时）不算 —— 只有车机沉默才证明"码不被本车理睬"
    }
    if (Preferences.getBool(BleRuntime.unsupKey(action), false)) {
      return; // 已判定，不再刷计数
    }
    const n: number = Preferences.getInt(BleRuntime.countKey(action), 0) + 1;
    if (n >= BleRuntime.FAIL_N) {
      Preferences.put(BleRuntime.unsupKey(action), true);
      Preferences.put(BleRuntime.countKey(action), 0);
      Logger.add('[蓝牙判定] ' + action + ' 连续 ' + BleRuntime.FAIL_N
        + ' 次无应答 → 判定本车不支持蓝牙直发，以后强制走云端（不再试蓝牙）');
    } else {
      Preferences.put(BleRuntime.countKey(action), n);
      Logger.add('[蓝牙判定] ' + action + ' 第 ' + n + '/' + BleRuntime.FAIL_N
        + ' 次无应答（再失败 ' + (BleRuntime.FAIL_N - n) + ' 次就改走云端）');
    }
  }

  /** 标定表写入时清判定（DkCarController.setCalExtra 调用）。 */
  static resetUnsupported(action: string): void {
    if (Preferences.getBool(BleRuntime.unsupKey(action), false)
      || Preferences.getInt(BleRuntime.countKey(action), 0) > 0) {
      Logger.add('[蓝牙判定] ' + action + ' 已重置（标定表更新，恢复蓝牙直发资格）');
    }
    Preferences.put(BleRuntime.unsupKey(action), false);
    Preferences.put(BleRuntime.countKey(action), 0);
  }
}
