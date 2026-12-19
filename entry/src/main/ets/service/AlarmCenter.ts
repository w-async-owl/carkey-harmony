/**
 * 报警中心（★ 2.05 新增，移植自安卓 AlarmCenter 的"报警不是动作结果"模型）。
 *
 * ── 与 2.04 的区别 ──────────────────────────────────────────────────────
 *   2.04 的锁车告警是 BleDaemon 里的一段内联代码：
 *     · 只有"锁后复核失败"一种；
 *     · 通知没有"停止"按钮，只能等它自己响完；
 *     · 状态只在内存，进程被杀就丢，回前台也看不到"刚才出过事"；
 *     · "锁车被门/箱拦下"完全不告警，只写一行日志。
 *
 *   本类把报警做成**有状态的对象**：
 *     · `current` 落 Preferences，进程重启后 H5 仍能拉到；
 *     · 通知固定 id 3201 + "停止告警"按钮（wantAgent 回 MainAbility → alarmAck）；
 *     · 同类 60 秒去重，避免"门一直开着"每轮判定都弹；
 *     · 与动作结果通知（BleDaemon RESULT_NOTIFICATION_ID_*）完全分开，不互相覆盖。
 *
 * ── 声音 ────────────────────────────────────────────────────────────────
 *   通知走 SERVICE_INFORMATION（鸿蒙没有 ALARM 槽位）；循环提示音仍由
 *   BleDaemon 的 alarmTimer 负责，本类不重复发声，避免双响。
 */

import { notificationManager } from '@kit.NotificationKit';
import { wantAgent, common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import notification from '@ohos.notification';
import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';

export interface AlarmSnapshot {
  key: string;
  title: string;
  detail: string;
  at: number;
}

const NOTIFY_ID = 3201;
const MIN_GAP_MS = 60 * 1000;

export class AlarmCenter {
  private static current: AlarmSnapshot | null = null;
  private static lastRingAt: Map<string, number> = new Map<string, number>();
  private static ctx: common.Context | null = null;

  /** App 启动时调用：把上次未处理的报警读回内存（不重复发通知）。 */
  static init(ctx: common.Context): void {
    AlarmCenter.ctx = ctx;
    const raw: string = Preferences.alarmJson();
    if (raw.length === 0) {
      return;
    }
    try {
      AlarmCenter.current = JSON.parse(raw) as AlarmSnapshot;
      Logger.add('[报警] 恢复未处理报警：' + AlarmCenter.current.title);
    } catch (e) {
      Logger.add('[报警] 恢复失败：' + (e as Error).message);
    }
  }

  /** H5/诊断用：当前报警 JSON（空字符串 = 无）。 */
  static currentJson(): string {
    return AlarmCenter.current === null ? '' : JSON.stringify(AlarmCenter.current);
  }

  static hasAlarm(): boolean {
    return AlarmCenter.current !== null;
  }

  /**
   * 报一条报警。
   *
   * @param key    报警类型（去重键：lock_blocked / lock_failed / ble_failed）
   * @param title  一句话标题
   * @param detail 细节（为什么、怎么处理）
   */
  static async raise(ctx: common.Context, key: string, title: string, detail: string): Promise<void> {
    AlarmCenter.ctx = ctx;
    const now: number = Date.now();
    const snapshot: AlarmSnapshot = { key: key, title: title, detail: detail, at: now };
    AlarmCenter.current = snapshot;
    try {
      await Preferences.setAlarmJson(JSON.stringify(snapshot));
    } catch (e) {
      Logger.add('[报警] 落盘失败：' + (e as Error).message);
    }

    const last: number = AlarmCenter.lastRingAt.get(key) || 0;
    const quiet: boolean = now - last < MIN_GAP_MS;
    if (!quiet) {
      AlarmCenter.lastRingAt.set(key, now);
    }
    // 同类 60s 内只更新内容、不重复打扰（通知同 id，本身也会覆盖）。
    Logger.add('[报警] ' + title + (detail.length > 0 ? ' · ' + detail : '') +
      (quiet ? '（60s 内重复，仅更新）' : ''));
    await AlarmCenter.publish(ctx, snapshot);
  }

  /** 用户确认 / 问题已解决：清状态 + 撤通知。 */
  static async ack(ctx?: common.Context): Promise<void> {
    const c: common.Context | null = ctx !== undefined ? ctx : AlarmCenter.ctx;
    AlarmCenter.current = null;
    try {
      await Preferences.setAlarmJson('');
    } catch (e) {
      Logger.add('[报警] 清状态失败：' + (e as Error).message);
    }
    if (c !== null) {
      try {
        await notificationManager.cancel(NOTIFY_ID);
      } catch (e) {
        Logger.add('[报警] 撤通知失败：' + (e as Error).message);
      }
    }
    Logger.add('[报警] 已由用户确认停止');
  }

  /** 只有当前报警属于给定类型时才清（锁车成功后收掉"被阻止/没锁上"）。 */
  static ackIf(ctx: common.Context, keys: string[]): void {
    const cur: AlarmSnapshot | null = AlarmCenter.current;
    if (cur === null || keys.indexOf(cur.key) < 0) {
      return;
    }
    AlarmCenter.ack(ctx).catch((e: Error) => {
      Logger.add('[报警] 条件清除失败：' + e.message);
    });
  }

  private static bundleName(ctx: common.Context): string {
    try {
      const n: string = ctx.applicationInfo.name;
      return n === undefined || n === null ? '' : n;
    } catch (e) {
      return '';
    }
  }

  private static async publish(ctx: common.Context, a: AlarmSnapshot): Promise<void> {
    const bn: string = AlarmCenter.bundleName(ctx);
    if (bn.length === 0) {
      Logger.add('[报警] 取不到包名，通知未发');
      return;
    }
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: bn,
          abilityName: 'MainAbility',
          parameters: { 'alarmAck': '1' } as Record<string, Object>
        }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: NOTIFY_ID,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent = await wantAgent.getWantAgent(info);
      const request: notificationManager.NotificationRequest = {
        id: NOTIFY_ID,
        // 鸿蒙没有 ALARM 槽位；SERVICE_INFORMATION 能常驻、能带按钮，
        // 提示音由 BleDaemon 的 alarmTimer 单独播（避免双响）。
        slotType: notification.SlotType.SERVICE_INFORMATION,
        content: {
          contentType: notification.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: a.title,
            text: a.detail.length > 0 ? a.detail : '点击查看并处理'
          }
        },
        wantAgent: agent,
        actionButtons: [
          { title: '停止告警', wantAgent: agent }
        ],
        tapDismissed: false
      };
      await notificationManager.publish(request);
    } catch (e) {
      const be = e as BusinessError;
      Logger.add('[报警] 通知发布失败：code=' + (be.code !== undefined ? be.code : '-') +
        ' ' + (be.message !== undefined ? be.message : String(e)));
    }
  }
}
