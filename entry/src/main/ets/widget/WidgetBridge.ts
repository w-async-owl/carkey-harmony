/**
 * ★ v50 服务卡片桥梁（App 进程与卡片进程共用的数据通道）。
 *
 * 背景：鸿蒙服务卡片运行在**独立进程**（FormExtensionAbility），读不到 App 进程
 * 内存里的 AppState —— 两边只能通过**文件**交换数据（files 目录两进程同路径共享；
 * Preferences 有跨进程缓存不同步的已知限制，所以不用）。
 *
 * 三个文件级通道（全部 JSON，路径 = filesDir）：
 *   widget_status.json —— 最近一次车况快照（App 写 / 卡片读）
 *   widget_forms.json  —— 已添加的卡片 formId 列表（卡片写 / App 读，用于定向推送）
 *
 * 推送链路：App 刷新车况 → sync() 写缓存 → formProvider.updateForm 逐卡片推；
 * 系统定时刷新（30 分钟档）走 EntryFormAbility.onUpdateForm → 只读缓存，不发网络。
 *
 * ★ 全部静默容错：卡片链路的任何失败（IO/推送）都不能影响控车主流程。
 */
import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { formProvider, formBindingData } from '@kit.FormKit';
import { Logger } from '../common/Logger';
import { CarStatus, YES, NO } from '../model/CarStatus';

const STATUS_FILE = 'widget_status.json';
const FORMS_FILE = 'widget_forms.json';

/** 单例 context（App 侧由 BleDaemon.init 注入；卡片侧用自己的 context 直接调底层函数）。 */
let appCtx: common.Context | null = null;

export function initWidgetBridge(ctx: common.Context): void {
  appCtx = ctx;
}

// ── 文件 IO（同步 API，文件极小，开销可忽略）────────────────────────────

function readText(ctx: common.Context, name: string): string {
  const path: string = ctx.filesDir + '/' + name;
  try {
    fs.accessSync(path);
    const f = fs.openSync(path, fs.OpenMode.READ_ONLY);
    const size = fs.statSync(path).size;
    const buf = new ArrayBuffer(size);
    fs.readSync(f.fd, buf);
    fs.closeSync(f);
    const dec = new util.TextDecoder('utf-8');
    return dec.decodeToString(new Uint8Array(buf));
  } catch (e) {
    return '';
  }
}

function writeText(ctx: common.Context, name: string, text: string): void {
  const path: string = ctx.filesDir + '/' + name;
  try {
    const f = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    fs.writeSync(f.fd, text);
    fs.closeSync(f);
  } catch (e) {
    // 静默：写失败只影响卡片新鲜度，不影响主流程
  }
}

// ── formId 列表（卡片进程写 / App 进程读）───────────────────────────────

export function addFormId(ctx: common.Context, formId: string): void {
  const ids = listFormIds(ctx);
  if (ids.indexOf(formId) < 0) {
    ids.push(formId);
    writeText(ctx, FORMS_FILE, JSON.stringify(ids));
    Logger.add('[卡片] 卡片已添加 formId=' + formId.substring(0, 8) + '…（共' + ids.length + '张）');
  }
}

export function removeFormId(ctx: common.Context, formId: string): void {
  const ids = listFormIds(ctx);
  const next: string[] = ids.filter((v: string) => v !== formId);
  writeText(ctx, FORMS_FILE, JSON.stringify(next));
  Logger.add('[卡片] 卡片已移除，剩余 ' + next.length + ' 张');
}

export function listFormIds(ctx: common.Context): string[] {
  const text = readText(ctx, FORMS_FILE);
  if (text.length === 0) {
    return [];
  }
  try {
    const arr: Array<string> = JSON.parse(text) as Array<string>;
    return arr;
  } catch (e) {
    return [];
  }
}

// ── 车况快照（App 进程写 / 卡片进程读）──────────────────────────────────

/** 三态 → 人话（App 侧算好，卡片 UI 零逻辑）。 */
function triText(v: number, yes: string, no: string): string {
  if (v === YES) return yes;
  if (v === NO) return no;
  return '未知';
}

/**
 * App 刷新车况后调用：写缓存 + 推送所有已添加的卡片。
 * 在 AppState.updateCarStatus 内触发（三处赋值的统一收敛点）。
 * @param model 车型名（AppState.vehModel —— CarStatus 上没有这个字段，调用方传）。
 */
export function syncWidgets(s: CarStatus, model: string, bleOk: boolean = false): void {
  const ctx = appCtx;
  if (ctx === null) {
    return; // 未 init（单测/异常时序），静默跳过
  }
  try {
    const snap: Record<string, Object> = {
      'modelText': model.length > 0 ? model : '我的车辆',
      'batteryText': s.battery >= 0 ? Math.round(s.battery) + '%' : '--',
      'batteryLevel': s.battery >= 0 ? Math.round(s.battery) : -1,
      'rangeText': s.rangeKm >= 0 ? Math.round(s.rangeKm) + ' km' : '-- km',
      'odoText': s.odometerKm >= 0 ? Math.round(s.odometerKm) + ' km' : '-- km',
      'fuelText': s.fuelPercent >= 0 ? Math.round(s.fuelPercent) + '%' : '--',
      'lockText': triText(s.locked, '已上锁', '已解锁'),
      'lockOn': (s.locked === YES) ? 1 : 0,
      'winText': triText(s.windowClosed, '已关', '未关'),
      'acText': triText(s.acOn, '开启', '关闭'),
      'updateText': s.updateAt > 0
        ? new Date(s.updateAt).toLocaleTimeString('zh-CN', { hour12: false }) : '--',
      // ★ v57e 蓝牙角标：DK 握手成功=蓝牙会话可用（1=蓝牙优先可用，0=将走云端）
      'bleOk': bleOk ? 1 : 0,
    };
    writeText(ctx, STATUS_FILE, JSON.stringify(snap));
    pushAllForms(ctx, snap);
  } catch (e) {
    Logger.add('[卡片] 同步失败（不影响主流程）：' + (e as Error).message);
  }
}

/** 推送所有已添加的卡片（App 进程调用；卡片进程定时刷新走 onUpdateForm 不经过这里）。 */
function pushAllForms(ctx: common.Context, snap: Record<string, Object>): void {
  const ids = listFormIds(ctx);
  if (ids.length === 0) {
    return;
  }
  const binding = formBindingData.createFormBindingData(snap);
  for (const id of ids) {
    formProvider.updateForm(id, binding).catch((e: Error) => {
      // 401/16501 等 = 卡片已被用户移除但 onRemoveForm 没来得及跑 —— 下次添加会自愈
      Logger.add('[卡片] 推送失败 formId=' + id.substring(0, 8) + '…：' + e.message);
    });
  }
}

/** 兜底推送（App 启动时调一次：系统定时刷新只能保证 30 分钟档，启动先推一轮最新缓存）。 */
export function pushWidgetsOnLaunch(ctx: common.Context): void {
  try {
    const text = readText(ctx, STATUS_FILE);
    if (text.length === 0) {
      return;
    }
    const snap: Record<string, Object> = JSON.parse(text) as Record<string, Object>;
    pushAllForms(ctx, snap);
  } catch (e) {
    // 静默
  }
}

/**
 * 卡片进程读取缓存（EntryFormAbility.onAddForm / onUpdateForm 用）。
 * 返回值直接喂 createFormBindingData。
 */
export function loadSnapshotForForm(ctx: common.Context): Record<string, Object> {
  try {
    const text = readText(ctx, STATUS_FILE);
    if (text.length > 0) {
      return JSON.parse(text) as Record<string, Object>;
    }
  } catch (e) {
    // 落到默认值
  }
  const def: Record<string, Object> = {
    'modelText': '我的车辆',
    'batteryText': '--',
    'batteryLevel': -1,
    'rangeText': '-- km',
    'odoText': '-- km',
    'lockText': '未知',
    'lockOn': 0,
    'winText': '未知',
    'acText': '未知',
    'updateText': '--',
    'bleOk': 0,
  };
  return def;
}
