/**
 * 服务卡片 Extension（v50 一期 → v54 二期）。
 *
 * 职责：
 *   onAddForm    —— 卡片被添加到桌面：记录 formId（落 files 目录，供 App 侧定向推送）
 *                   + 返回最近一次车况缓存
 *   onRemoveForm —— 卡片被移除：从 formId 列表删除
 *   onUpdateForm —— 系统定时刷新（updateDuration=1 → 30 分钟档）：只读缓存返回，
 *                   **不发网络**（零 224 风控风险；新鲜度靠 App 侧 syncWidgets 推送）
 *   onFormEvent  —— ★ v54：卡片 message 动作（刷新按钮 / 控车按钮）。
 *                   控车复用 BleDaemon.manualControl（通道仲裁/台账/通知全在主链路），
 *                   刷新走 refreshStatus(true)。若卡片进程不能直接持有守护实例
 *                   （真机实测），降级路径 = MainAbility.onNewWant 的 autoCmd。
 */
import { FormExtensionAbility, formBindingData } from '@kit.FormKit';
import { Want } from '@kit.AbilityKit';
import { addFormId, removeFormId, loadSnapshotForForm } from '../WidgetBridge';
import { BleDaemon } from '../../service/BleDaemon';
import { CarAction } from '../../controller/CarCommands';
import { Logger } from '../../common/Logger';

/** 卡片按钮允许触发的动作白名单（防止异常参数乱发指令）。 */
const CARD_CMDS: string[] = ['unlock', 'lock', 'trunk', 'acOn', 'refresh'];

export default class EntryFormAbility extends FormExtensionAbility {
  onAddForm(want: Want): formBindingData.FormBindingData {
    const formId: string = (want.parameters?.['ohos.extra.param.key.form_identity'] ?? '') as string;
    if (formId.length > 0) {
      addFormId(this.context, formId);
    }
    Logger.add('[卡片] onAddForm formId=' + formId.substring(0, 8) + '…');
    return formBindingData.createFormBindingData(loadSnapshotForForm(this.context));
  }

  onRemoveForm(formId: string): void {
    if (formId.length > 0) {
      removeFormId(this.context, formId);
    }
  }

  onUpdateForm(formId: string): formBindingData.FormBindingData {
    // 系统定时刷新：只读缓存（不发网络），保证卡片数据最终不悬空
    return formBindingData.createFormBindingData(loadSnapshotForForm(this.context));
  }

  /** ★ v54：卡片按钮消息（刷新/解锁/锁车/尾箱/空调）。
   *  本 SDK 签名是 (formId, message: string) —— params 以 JSON 字符串传入。 */
  onFormEvent(formId: string, message: string): void {
    let cmd = '';
    try {
      const p: Record<string, Object> = JSON.parse(message) as Record<string, Object>;
      cmd = ((p['cmd'] ?? '') as string).trim();
    } catch (e) {
      Logger.add('[卡片] message 解析失败：' + message);
      return;
    }
    Logger.add('[卡片] onFormEvent cmd=' + cmd);
    if (CARD_CMDS.indexOf(cmd) < 0) {
      return; // 非白名单，忽略
    }
    try {
      if (cmd === 'refresh') {
        // 真实拉一次车况；成功后 AppState.updateCarStatus → syncWidgets 自动回推卡片
        BleDaemon.ensureStarted();
        BleDaemon.refreshStatus(true).then((msg: string) => {
          Logger.add('[卡片] 刷新完成：' + msg);
        }).catch((e: Error) => {
          Logger.add('[卡片] 刷新失败：' + e.message);
        });
      } else {
        // 控车：先保证守护就绪（蓝牙通道/云端会话），再走标准控车链路
        BleDaemon.ensureStarted();
        BleDaemon.manualControl(cmd as CarAction);
      }
    } catch (e) {
      Logger.add('[卡片] 事件处理异常：' + (e as Error).message);
    }
  }
}
