import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';

/**
 * ★ 2026-10-25 守护心跳存证（WorkScheduler 周期自检的"判活"依据，主进程与扩展进程共享）。
 *
 * 主进程守护每 30 秒写一次心跳 + running 标志；
 * WorkScheduler 扩展被系统拉活时读它：
 *   running=false            → 用户主动停守护，不打扰
 *   running=true 且心跳新鲜  → 守护活着，秒退（系统观感好）
 *   running=true 且心跳超龄  → 守护疑似被杀 → 快扫判车 → 车在场发一键恢复通知
 *
 * ⚠ 存储目录对齐纪律（v132 五轮复盘得出的关键约束）：
 *   主进程用 UIAbilityContext 初始化 preferences（落在 haps/entry/preferences）；
 *   扩展进程必须用 createModuleContext('entry') 拿同一目录 ——
 *   直接用扩展自身 context 会落到应用级目录，读不到主进程写的心跳，
 *   表现为"判活永远失败"，自愈会在守护健康时乱发恢复通知。
 */
const STORE = 'guard_state';
const KEY_BEAT = 'beat_at';
const KEY_RUNNING = 'running';
/** 心跳写盘间隔（主进程侧，平衡 IO 与判活灵敏度）。 */
export const GUARD_BEAT_WRITE_MS = 30 * 1000;
/** 心跳超龄阈值（判死）= 30s 写一次 × 6 倍余量，容忍系统冻结抖动。 */
export const GUARD_BEAT_STALE_MS = 3 * 60 * 1000;

export class GuardStore {
  private static pm: preferences.Preferences | null = null;

  static init(ctx: common.Context): void {
    if (GuardStore.pm !== null) return;
    try {
      GuardStore.pm = preferences.getPreferencesSync(ctx, { name: STORE });
    } catch (e) {
      /* ignore */
    }
  }

  /** 主进程守护心跳（每 30s 调一次）。 */
  static beat(): void {
    if (GuardStore.pm === null) return;
    try {
      GuardStore.pm.putSync(KEY_BEAT, Date.now());
      GuardStore.pm.putSync(KEY_RUNNING, true);
      GuardStore.pm.flush().catch(() => {
        /* 落盘失败不影响本体，下个周期再写 */
      });
    } catch (e) {
      /* ignore */
    }
  }

  /** 守护启动/停止时写运行标志（停止后扩展进程不再打扰）。 */
  static setRunning(v: boolean): void {
    if (GuardStore.pm === null) return;
    try {
      GuardStore.pm.putSync(KEY_RUNNING, v);
      GuardStore.pm.flush().catch(() => {
        /* ignore */
      });
    } catch (e) {
      /* ignore */
    }
  }

  static isRunningFlag(): boolean {
    if (GuardStore.pm === null) return false;
    try {
      return GuardStore.pm.getSync(KEY_RUNNING, false) as boolean;
    } catch (e) {
      return false;
    }
  }

  static beatAgeMs(): number {
    if (GuardStore.pm === null) return Number.MAX_SAFE_INTEGER;
    try {
      const at = GuardStore.pm.getSync(KEY_BEAT, 0) as number;
      return at > 0 ? Date.now() - at : Number.MAX_SAFE_INTEGER;
    } catch (e) {
      return Number.MAX_SAFE_INTEGER;
    }
  }
}
