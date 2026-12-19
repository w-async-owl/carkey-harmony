import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';
import { ProximityConfig } from './ProximityConfig';

/**
 * 「波形采样调整」卡片的参数真源（H5 scopeTuneBody）。
 *
 * ★ 2026-10-17（用户「波形采样调整数据一致显示读取中」）：
 *   旧实现 advParams() 只回 {ok,enter,exit,mid,debounce}，**没有 groups 数组**
 *   ⇒ H5 scopeRenderParams 第一行 `if (!r.groups) return` 直接退出 ⇒ 两张卡永远
 *   停在 HTML 里的「读取中…」；而且 advSet 是单参，H5 传的是 (key,value) 两参，
 *   JSON.parse("prox.emaAlpha") 必抛 ⇒ 改了也存不进去。
 *
 * ★ 2026-10-17 二次复核（用户：「为什么比安卓版少了信号有效时长、抗干扰强度、
 *   息屏保活、突变过滤、波形曲率平滑、走近平滑门限、走远平滑门限、两次动作间隔、
 *   两次锁车间隔 9 项」）：
 *   **根因不是界面**——H5 的 TUNE_ITEMS 里这 12 项名字/说明一个字都不少，
 *   是原生 snapshot() 只下发 3 个 key，H5 按「原生有才渲染」过滤 ⇒ 其余 9 项被藏掉。
 *   而原生当时只下发 3 项，是因为引擎里确实只实现了 3 个落点；其余 9 项下发出去
 *   就是假开关（调了不生效比看不到更糟）。
 *
 *   本次补齐**真实落点**（全部在 ProximityEngine / BleDaemon / ProximityConfig 生效）：
 *     scan.advFallbackMs       → ProximityConfig.ADV_FALLBACK_MS（广播帧新鲜期）
 *     prox.outlierDb           → ProximityConfig.OUTLIER_DB（脉冲干扰丢弃）
 *     keepalive.screenScan     → ProximityConfig.SCREEN_KEEPALIVE（退后台停不停守护）
 *     prox.stepJumpDb          → ProximityConfig.STEP_JUMP_DB（单步跳变夹住）
 *     prox.curvFilterDb        → ProximityConfig.CURV_FILTER_DB（二阶差分回拉）
 *     prox.curvNearMaxDb       → ProximityConfig.CURV_NEAR_MAX_DB（上穿闸门）
 *     prox.curvFarMaxDb        → ProximityConfig.CURV_FAR_MAX_DB（下穿闸门）
 *     scan.autoActionCooldownMs→ ProximityConfig.AUTO_ACTION_COOLDOWN_MS
 *     scan.lockCooldownMs      → ProximityConfig.LOCK_COOLDOWN_MS
 */
const K_EMA = 'adv_prox_ema_alpha';
const K_LOST = 'adv_conn_lost_lock_ms';
const K_FAR = 'adv_far_confirm_ms';
const K_ADV = 'adv_scan_adv_fallback_ms';
const K_OUTLIER = 'adv_prox_outlier_db';
const K_STEP = 'adv_prox_step_jump_db';
const K_CURVF = 'adv_prox_curv_filter_db';
const K_CURVN = 'adv_prox_curv_near_max_db';
const K_CURVX = 'adv_prox_curv_far_max_db';
const K_CD_ACTION = 'adv_scan_auto_action_cooldown_ms';
const K_CD_LOCK = 'adv_scan_lock_cooldown_ms';
const K_KEEPALIVE = 'adv_keepalive_screen_scan';

const DEF_EMA = 0.5;
const DEF_LOST = 30 * 1000;
const DEF_FAR = 3 * ProximityConfig.SCAN_ROUND_MS; // 750ms
const DEF_ADV = 45 * 1000;
const DEF_OUTLIER = 12;
const DEF_STEP = 10;
const DEF_CURVF = 6;
const DEF_CURVN = 8;
const DEF_CURVX = 14;
const DEF_CD_ACTION = 8 * 1000;
const DEF_CD_LOCK = 30 * 1000;

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) {
    return lo;
  }
  if (v > hi) {
    return hi;
  }
  return v;
}

function readNum(key: string, def: number, lo: number, hi: number): number {
  const raw: string = Preferences.get(key, '');
  if (raw.length === 0) {
    return def;
  }
  const v: number = Number(raw);
  if (isNaN(v)) {
    return def;
  }
  return clamp(v, lo, hi);
}

/** 布尔型参数（息屏保活）。兼容 1/0、on/off、开/关。 */
function readBool(key: string, def: boolean): boolean {
  const raw: string = Preferences.get(key, '');
  if (raw.length === 0) {
    return def;
  }
  const s: string = raw.trim().toLowerCase();
  if (s === '1' || s === 'on' || s === 'true' || s === '开') {
    return true;
  }
  if (s === '0' || s === 'off' || s === 'false' || s === '关') {
    return false;
  }
  return def;
}

function toBool(raw: string): boolean {
  const s: string = (raw || '').trim().toLowerCase();
  return s === '1' || s === 'on' || s === 'true' || s === '开';
}

/** 参数项（H5 只读 key/label/value，tip 由 H5 自己维护）。 */
interface AdvItem {
  key: string;
  label: string;
  value: string;
}

export class AdvParams {
  static emaAlpha(): number {
    return readNum(K_EMA, DEF_EMA, 0.02, 1);
  }

  static connLostLockMs(): number {
    return readNum(K_LOST, DEF_LOST, 3000, 600000);
  }

  static farConfirmMs(): number {
    return readNum(K_FAR, DEF_FAR, 0, 120000);
  }

  /**
   * ★ 2026-10-26：锁车确认轮数（设置页「邻近判定（高级）」卡按**轮**展示）。
   *
   * 为什么不再单独存一个偏好键：锁车确认轮数的真源就是这里的 `adv_far_confirm_ms`
   * （蓝牙页「波形采样调整」卡的 scan.farConfirmMs 也在写它）。两个界面各存一份
   * 必然打架 —— 谁后写谁生效，另一个界面就成了「存得进去、不生效」的假开关。
   * 所以这里只做**口径换算**：毫秒 → 轮（SCAN_ROUND_MS=750ms 为一轮）。
   *
   * 取值上限按 7 轮钳住（与设置页输入框 min/max 一致）：再大就要 5 秒以上才落锁，
   * 用户走远了车还没锁，属于危险区间；要更长的「防遮挡」请用概率窗口那一项。
   */
  static lockConfirmRounds(): number {
    const rounds: number = Math.round(AdvParams.farConfirmMs() / ProximityConfig.SCAN_ROUND_MS);
    return Math.min(7, Math.max(1, rounds));
  }

  /** 按轮写回（内部换算成毫秒存 adv_far_confirm_ms，并立即 apply 到引擎常量）。返回生效轮数。 */
  static setLockConfirmRounds(v: number): number {
    const n: number = Math.min(7, Math.max(1, Math.round(v)));
    AdvParams.set('prox.farConfirmMs', String(n * ProximityConfig.SCAN_ROUND_MS));
    return n;
  }

  static advFallbackMs(): number {
    return readNum(K_ADV, DEF_ADV, 5000, 180000);
  }

  static outlierDb(): number {
    return readNum(K_OUTLIER, DEF_OUTLIER, 2, 40);
  }

  static stepJumpDb(): number {
    return readNum(K_STEP, DEF_STEP, 2, 40);
  }

  static curvFilterDb(): number {
    return readNum(K_CURVF, DEF_CURVF, 0, 40);
  }

  static curvNearMaxDb(): number {
    return readNum(K_CURVN, DEF_CURVN, 0, 40);
  }

  static curvFarMaxDb(): number {
    return readNum(K_CURVX, DEF_CURVX, 0, 60);
  }

  static autoActionCooldownMs(): number {
    return readNum(K_CD_ACTION, DEF_CD_ACTION, 0, 120000);
  }

  static lockCooldownMs(): number {
    return readNum(K_CD_LOCK, DEF_CD_LOCK, 0, 600000);
  }

  static screenKeepAlive(): boolean {
    return readBool(K_KEEPALIVE, true);
  }

  /** 把落盘值应用到引擎常量（App 启动、每次修改后各调一次）。 */
  static apply(): void {
    ProximityConfig.EMA_ALPHA = AdvParams.emaAlpha();
    ProximityConfig.CONN_LOST_LOCK_MS = AdvParams.connLostLockMs();
    const rounds: number = Math.round(AdvParams.farConfirmMs() / ProximityConfig.SCAN_ROUND_MS);
    ProximityConfig.CONN_FAR_CONFIRM = rounds <= 0 ? 1 : rounds;
    ProximityConfig.ADV_FALLBACK_MS = AdvParams.advFallbackMs();
    ProximityConfig.OUTLIER_DB = AdvParams.outlierDb();
    ProximityConfig.STEP_JUMP_DB = AdvParams.stepJumpDb();
    ProximityConfig.CURV_FILTER_DB = AdvParams.curvFilterDb();
    ProximityConfig.CURV_NEAR_MAX_DB = AdvParams.curvNearMaxDb();
    ProximityConfig.CURV_FAR_MAX_DB = AdvParams.curvFarMaxDb();
    ProximityConfig.AUTO_ACTION_COOLDOWN_MS = AdvParams.autoActionCooldownMs();
    ProximityConfig.LOCK_COOLDOWN_MS = AdvParams.lockCooldownMs();
    ProximityConfig.SCREEN_KEEPALIVE = AdvParams.screenKeepAlive();
    Logger.add('[采样参数] 已应用 ema=' + ProximityConfig.EMA_ALPHA +
      ' 失联锁车=' + ProximityConfig.CONN_LOST_LOCK_MS + 'ms' +
      ' 锁车确认=' + rounds + '轮' +
      ' 广播有效=' + ProximityConfig.ADV_FALLBACK_MS + 'ms' +
      ' 抗干扰=' + ProximityConfig.OUTLIER_DB + 'dB' +
      ' 突变=' + ProximityConfig.STEP_JUMP_DB + 'dB' +
      ' 曲率=' + ProximityConfig.CURV_FILTER_DB + 'dB' +
      ' 近弯=' + ProximityConfig.CURV_NEAR_MAX_DB +
      ' 远弯=' + ProximityConfig.CURV_FAR_MAX_DB +
      ' 动作间隔=' + ProximityConfig.AUTO_ACTION_COOLDOWN_MS + 'ms' +
      ' 锁车间隔=' + ProximityConfig.LOCK_COOLDOWN_MS + 'ms' +
      ' 息屏保活=' + (ProximityConfig.SCREEN_KEEPALIVE ? '开' : '关'));
  }

  /** 写入单个参数：只接受下面白名单的 key。返回 H5 可直接用的 JSON。 */
  static set(key: string, raw: string): string {
    const text: string = (raw || '').trim();
    if (key === 'keepalive.screenScan') {
      const on: boolean = toBool(text);
      Preferences.put(K_KEEPALIVE, on ? '1' : '0');
      AdvParams.apply();
      return '{"ok":true,"key":"keepalive.screenScan","value":"' + (on ? '1' : '0') + '"}';
    }
    const v: number = Number(text);
    if (isNaN(v)) {
      return '{"ok":false,"error":"不是数字"}';
    }
    let saved: number = v;
    if (key === 'prox.emaAlpha') {
      saved = clamp(v, 0.02, 1);
      Preferences.put(K_EMA, String(saved));
    } else if (key === 'scan.connLostLockMs') {
      saved = clamp(v, 3000, 600000);
      Preferences.put(K_LOST, String(saved));
    } else if (key === 'prox.farConfirmMs') {
      saved = clamp(v, 0, 120000);
      Preferences.put(K_FAR, String(saved));
    } else if (key === 'scan.advFallbackMs') {
      saved = clamp(v, 5000, 180000);
      Preferences.put(K_ADV, String(saved));
    } else if (key === 'prox.outlierDb') {
      saved = clamp(v, 2, 40);
      Preferences.put(K_OUTLIER, String(saved));
    } else if (key === 'prox.stepJumpDb') {
      saved = clamp(v, 2, 40);
      Preferences.put(K_STEP, String(saved));
    } else if (key === 'prox.curvFilterDb') {
      saved = clamp(v, 0, 40);
      Preferences.put(K_CURVF, String(saved));
    } else if (key === 'prox.curvNearMaxDb') {
      saved = clamp(v, 0, 40);
      Preferences.put(K_CURVN, String(saved));
    } else if (key === 'prox.curvFarMaxDb') {
      saved = clamp(v, 0, 60);
      Preferences.put(K_CURVX, String(saved));
    } else if (key === 'scan.autoActionCooldownMs') {
      saved = clamp(v, 0, 120000);
      Preferences.put(K_CD_ACTION, String(saved));
    } else if (key === 'scan.lockCooldownMs') {
      saved = clamp(v, 0, 600000);
      Preferences.put(K_CD_LOCK, String(saved));
    } else {
      return '{"ok":false,"error":"未知参数"}';
    }
    AdvParams.apply();
    return '{"ok":true,"key":' + JSON.stringify(key) + ',"value":' + JSON.stringify(String(saved)) + '}';
  }

  /** 全量快照（H5 onAdvParams / advParams 返回值，结构对齐安卓 AdvancedConfig:groups）。 */
  static snapshot(): string {
    // 顺序与 H5 TUNE_ITEMS 一致（H5 按 key 取，不依赖顺序；这里保持可读）。
    const sig: Array<AdvItem> = [
      { key: 'scan.advFallbackMs', label: '信号有效时长', value: String(AdvParams.advFallbackMs()) },
      { key: 'prox.emaAlpha', label: '信号平滑度', value: String(AdvParams.emaAlpha()) },
      { key: 'prox.outlierDb', label: '抗干扰强度', value: String(AdvParams.outlierDb()) },
      { key: 'keepalive.screenScan', label: '息屏保活', value: AdvParams.screenKeepAlive() ? '1' : '0' }
    ];
    const sens: Array<AdvItem> = [
      { key: 'prox.stepJumpDb', label: '突变过滤', value: String(AdvParams.stepJumpDb()) },
      { key: 'prox.curvFilterDb', label: '波形曲率平滑', value: String(AdvParams.curvFilterDb()) },
      { key: 'prox.curvNearMaxDb', label: '走近平滑门限', value: String(AdvParams.curvNearMaxDb()) },
      { key: 'prox.curvFarMaxDb', label: '走远平滑门限', value: String(AdvParams.curvFarMaxDb()) },
      { key: 'scan.connLostLockMs', label: '没信号多久锁车', value: String(AdvParams.connLostLockMs()) },
      { key: 'scan.autoActionCooldownMs', label: '两次动作间隔', value: String(AdvParams.autoActionCooldownMs()) },
      { key: 'prox.farConfirmMs', label: '锁车确认时长', value: String(AdvParams.farConfirmMs()) },
      { key: 'scan.lockCooldownMs', label: '两次锁车间隔', value: String(AdvParams.lockCooldownMs()) }
    ];
    return '{"ok":true,"groups":[' +
      '{"key":"trend","items":' + AdvParams.itemsJson(sig) + '},' +
      '{"key":"scan","items":' + AdvParams.itemsJson(sens) + '}' +
      ']}';
  }

  private static itemsJson(list: Array<AdvItem>): string {
    const parts: Array<string> = [];
    for (const it of list) {
      parts.push('{"key":' + JSON.stringify(it.key) +
        ',"label":' + JSON.stringify(it.label) +
        ',"value":' + JSON.stringify(it.value) + '}');
    }
    return '[' + parts.join(',') + ']';
  }
}
