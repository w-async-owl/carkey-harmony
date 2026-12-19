import { common } from '@kit.AbilityKit';
import { WatchApiClient } from './WatchApiClient';
import { BydKeyAuth } from './BydKeyAuth';
import { Preferences } from './Preferences';
import { Logger } from './Logger';

/**
 * WatchSelftest —— 上机自检（启动时跑一次，把结果写进日志便于远程排查）。
 *
 * 三段：
 *   ① 白盒机制（.so 是否加载 + 能否加解密）
 *   ② 加密通道向量自检（WatchChan.selftest：置换表 + 设备字段 + checkcode + 白盒，
 *      对拍安卓实测向量 —— 这是白盒**字节级正确**的最终证明）
 *   ③ 官方服务器连通性探测（校时 + createQrCode，看服务器是否签发 uuid）
 *
 * ③ 只做「出码 + 打印 uuid」就返回，不进入轮询，避免后台长时间挂着。
 * 真正的授权流程由用户在「钥匙授权」页手动触发。
 *
 * ★★ 2026-10-18（用户「账户扫码授权频繁掉线，检查与云端通讯是否受阻」）：
 *   ③ 的 createQrCode 是**顶号操作** —— 比亚迪服务端同一账号只允许一台手表在线，
 *   每签发一次二维码就登记一台新手表，把之前授权的会话顶成 9001「已在其他手表设备登录」。
 *   此前每次冷启动都无条件出码 ⇒ 用户每开一次 App 授权就掉一次线（真机实锤：
 *   22:54:09.634 报 9001，同一秒 22:54:09.755 链路自检又出了一次码）。
 *   现改为：**本机已有扫码授权会话（scan_session 非空）时，只做校时探测，
 *   绝不再出码**；只有从未授权过的全新安装才做出码连通性验证。
 */
export class WatchSelfTest {
  static run(ctx: common.UIAbilityContext): void {
    WatchSelfTest.probe(ctx).catch((e: Error) => {
      Logger.add('[链路自检✗] 异常：' + e.message);
    });
  }

  private static async probe(ctx: common.UIAbilityContext): Promise<void> {
    // ── ② 加密通道自检 ──
    let ok: boolean = await BydKeyAuth.init(ctx);
    if (!ok) {
      Logger.add('[链路自检] ② 加密通道未就绪：见上方 WatchChan 初始化日志');
      return;
    }
    Logger.add('[链路自检] ② 加密通道自检通过（与安卓实测向量一致）');

    // ── ③ 服务器连通性（校时永远安全；出码只在从未授权时才做）──
    let c: WatchApiClient = new WatchApiClient(WatchApiClient.newWatchImei());
    try {
      await c.serverTime();
      Logger.add('[链路自检] ③ 校时成功 timeBase=' + c.timeBase + 'ms');
    } catch (e) {
      Logger.add('[链路自检] ③ 校时失败（可能无外网/被拦）：' + (e as Error).message);
      return;
    }
    if (Preferences.scanGet('session').length > 0) {
      // 已授权：出码 = 顶掉当前会话（9001），绝不能在启动时做
      Logger.add('[链路自检] ③ 已有扫码授权会话 → 跳过出码探测（出码会顶掉当前授权）');
      return;
    }
    try {
      let info: string = await WatchApiClient.optString(await c.createQrCode(), 'uuid');
      if (info.length > 0) {
        Logger.add('[链路自检] ③ ★ 服务器已签发 uuid=' + info);
      } else {
        Logger.add('[链路自检] ③ 服务器未返回 uuid（可能被限流或设备字段不合规）');
      }
    } catch (e) {
      Logger.add('[链路自检] ③ 出码失败：' + (e as Error).message);
    }
  }
}
