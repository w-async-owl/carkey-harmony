import { WorkSchedulerExtensionAbility, workScheduler } from '@kit.BackgroundTasksKit';
import { common } from '@kit.AbilityKit';
import { ble } from '@kit.ConnectivityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BydBleConstants } from '../ble/BydBleConstants';
import { Preferences } from '../common/Preferences';
import { GuardStore, GUARD_BEAT_STALE_MS } from '../service/GuardStore';
import { GuardRevive } from '../service/GuardRevive';
import { BleDaemon } from '../service/BleDaemon';
import { AdvParams } from '../proximity/AdvParams';
import { ScopeRecorder } from '../proximity/ScopeRecorder';

/**
 * ★ 2026-10-25 自愈扩展：系统级拉活检查点（保活方案 · 死后复活层）。
 * ★ 1.87（用户：「修改为自动恢复守护」）：升级为**自动复活** ——
 *   work 到期心跳判死后不再等用户点「一键恢复」通知，直接在扩展回调内
 *   把守护拉起来（扩展与 UIAbility 同模块默认同进程）：
 *
 *   ① 心跳判活（GuardStore）：活着 / 用户主动停 → 秒退（系统观感好）
 *   ② 疑似被杀/僵死 → 自动恢复守护（最小引导 + 软重启，见 BleDaemon.reviveNow）
 *   ③ 复活动作完成（成败都已尽力）→ 2 秒定向快扫判车在场，
 *      仅「复活失败 + 车在场」才发「一键恢复」通知兜底；复活成功静默不打扰。
 *
 * ⚠ 进程模型说明：若系统把扩展跑在独立进程，守护只能在扩展存活窗（秒级~2min）
 *   内运行一段，心跳已续、下个 20min 周期再来 —— 无副作用；同进程模型下即完整复活。
 */
const TAG = 'GuardWork';
const SCAN_MS = 2000;

export default class GuardWorkScheduler extends WorkSchedulerExtensionAbility {
  onWorkRunning(workInfo: workScheduler.WorkInfo): void {
    this.check().catch((e: Error) => {
      hilog.error(0x0000, TAG, 'check failed: %{public}s', e.message);
    });
  }

  private async check(): Promise<void> {
    // 扩展进程独立：用模块上下文对齐主进程存储目录（见 GuardStore 头注释）
    GuardStore.init(this.context.createModuleContext('entry'));
    Preferences.init(this.context.createModuleContext('entry') as common.UIAbilityContext);
    if (!Preferences.guardSelfHealEnabled()) {
      return; // 自愈总开关关闭 → 空转
    }
    if (!GuardStore.isRunningFlag()) {
      return; // 用户主动停守护 → 不打扰
    }
    if (GuardStore.beatAgeMs() < GUARD_BEAT_STALE_MS) {
      return; // 心跳新鲜 → 守护活着 → 秒退
    }
    hilog.info(0x0000, TAG, 'daemon stale (%{public}d ms) → auto revive',
      GuardStore.beatAgeMs());
    // ★ 1.87：自动恢复守护（不等用户点通知）
    let revived = false;
    try {
      if (!BleDaemon.isInited()) {
        // 全新进程（主进程被杀）→ 最小引导（对齐 MainAbility.onCreate 守护必需项）
        AdvParams.apply();
        try {
          ScopeRecorder.init(this.context.createModuleContext('entry').filesDir);
        } catch (e1) {
          hilog.warn(0x0000, TAG, 'scope init failed: %{public}s', (e1 as Error).message);
        }
        BleDaemon.init(this.context.createModuleContext('entry') as common.UIAbilityContext);
        BleDaemon.registerSelfHealWork();
      }
      BleDaemon.reviveNow();
      revived = true;
      hilog.info(0x0000, TAG, 'daemon auto-revived (no user action)');
    } catch (e) {
      hilog.error(0x0000, TAG, 'auto revive failed: %{public}s', (e as Error).message);
    }
    const carNear = await this.quickScan();
    if (!revived && carNear) {
      // 复活失败兜底：bundleName 从扩展自身信息取（ApplicationInfo 无 bundleName 属性，实测）
      await GuardRevive.notify(this.context, this.context.extensionAbilityInfo.bundleName, true);
    }
  }

  /** 2 秒定向快扫：判车机是否在场。启动失败/未认车按"不在场"处理（下个周期再试）。 */
  private quickScan(): Promise<boolean> {
    return new Promise<boolean>((resolve: (v: boolean) => void) => {
      const target = Preferences.bleTargetMac();
      if (target.length === 0) {
        resolve(false);
        return;
      }
      let found = false;
      let registered = false; // on 注册成功即标记（startBLEScan 失败也要 off）
      let started = false;
      const cb = (data: Array<ble.ScanResult>) => {
        if (!data) return;
        for (const r of data) {
          // 与主进程扫描同一套规范化比对（漏比会在 A1:B2 与 A1B2 形态差异上漏命中）
          if (BydBleConstants.normalizeDeviceId(r.deviceId)
            === BydBleConstants.normalizeDeviceId(target)) {
            found = true;
          }
        }
      };
      try {
        ble.on('BLEDeviceFind', cb);
        registered = true;
        ble.startBLEScan([{}], { dutyMode: ble.ScanDuty.SCAN_MODE_LOW_POWER });
        started = true;
      } catch (e) {
        hilog.error(0x0000, TAG, 'scan start failed: %{public}s', (e as Error).message);
      }
      setTimeout(() => {
        try {
          ble.stopBLEScan();
        } catch (e) {
          /* ignore */
        }
        // 只要 on 注册成功就注销——startBLEScan 抛错（started=false）时
        // 漏 off 会让 cb 回调泄漏（扩展进程内多次拉起会累积挂着的监听）。
        if (registered) {
          try {
            ble.off('BLEDeviceFind', cb);
          } catch (e) {
            /* ignore */
          }
        }
        resolve(found);
      }, SCAN_MS);
    });
  }
}
