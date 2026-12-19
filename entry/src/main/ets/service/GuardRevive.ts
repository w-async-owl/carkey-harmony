import { wantAgent, common } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
// ⚠ ContentType 必须用 @ohos.notification 的枚举：NotificationRequest.content 的
//   声明类型来自 @ohos.notification，与 notificationManager.ContentType 是两个不同
//   的枚举，混用报 10505001（BleDaemon 头部注释同款教训）。
import notification from '@ohos.notification';
import { hilog } from '@kit.PerformanceAnalysisKit';

/**
 * ★ 2026-10-25 自愈·一键恢复通知（WorkScheduler 扩展进程专用出口）。
 *
 * ExtensionContext 无 startAbility（SDK 已核验：基类 Context 与
 * WorkSchedulerExtensionContext 都没有该方法）——"扩展进程拉起主进程"
 * 在鸿蒙三方能力内不存在公开通道。合法最优解 = 发一条带 wantAgent 的
 * 高优先级通知，用户点击即冷启动 MainAbility → 守护自愈续接。
 */
const TAG = 'GuardRevive';
const NOTIFY_ID = 2001;

export class GuardRevive {
  /**
   * 发一键恢复通知。
   * @param ctx       扩展自身 context（notification.publish 用）
   * @param bundleName 本应用包名（调用方从 extensionAbilityInfo.bundleName 取）
   * @param carNear   true=快扫确认车在附近（文案更具行动性）；false=仅守护判死
   */
  static async notify(ctx: common.Context, bundleName: string, carNear: boolean): Promise<void> {
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: bundleName,
          abilityName: 'MainAbility'
        }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      // ★ SDK 实名是 getWantAgent（get 不存在，v132 构建实测）
      const agent = await wantAgent.getWantAgent(info);
      const request: notificationManager.NotificationRequest = {
        id: NOTIFY_ID,
        content: {
          contentType: notification.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: carNear ? '检测到车辆在附近' : '蓝牙守护未在运行',
            text: carNear
              ? '后台守护已停止 · 点击一键恢复守护与自动解锁'
              : '后台守护已停止 · 点击一键恢复'
          }
        },
        wantAgent: agent
      };
      await notificationManager.publish(request);
      hilog.info(0x0000, TAG, 'revive notification published (carNear=%{public}s)',
        carNear ? 'Y' : 'N');
    } catch (e) {
      // 扩展进程发通知可能受系统限制（通知授权未开等）——失败静默，等下个周期
      hilog.error(0x0000, TAG, 'publish failed: %{public}s', (e as Error).message);
    }
  }
}
