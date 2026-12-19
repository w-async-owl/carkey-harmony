import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const TAG = 'ConfigStore';
const STORE_NAME = 'qinl_car_config';
const PREF_KEY = 'config_json';

/**
 * 配置持久化：对应原 Android 端 WebBridge.saveConfig / SharedPreferences。
 * 存整个 config JSON 字符串。
 */
export class ConfigStore {
  private static pref: preferences.Preferences | null = null;
  /** ★ 内存缓存（真机修复 2026-10-17）：H5 首帧同步调 config() 拿 byd_user 决定是否启动
   *  云轮询，异步 getRaw 来不及 —— getRaw/setRaw/clear 时同步维护这份缓存。 */
  private static rawCache: string = '';

  /** 同步取缓存配置（可能为空串 = 尚未预热）。 */
  static getCachedRaw(): string {
    return ConfigStore.rawCache;
  }

  static async init(context: common.Context): Promise<void> {
    if (ConfigStore.pref !== null) {
      return;
    }
    try {
      ConfigStore.pref = await preferences.getPreferences(context, STORE_NAME);
      // 预热内存缓存，保证 H5 首帧 config() 同步调用就有数据
      ConfigStore.rawCache = await ConfigStore.getRaw();
    } catch (e) {
      hilog.error(0x0000, TAG, 'init failed: %{public}s', JSON.stringify(e));
    }
  }

  static async getRaw(): Promise<string> {
    if (ConfigStore.pref === null) {
      return '';
    }
    const v = await ConfigStore.pref.get(PREF_KEY, '');
    const s = typeof v === 'string' ? v : '';
    ConfigStore.rawCache = s;
    return s;
  }

  static async setRaw(json: string): Promise<void> {
    if (ConfigStore.pref === null) {
      return;
    }
    try {
      await ConfigStore.pref.put(PREF_KEY, json);
      await ConfigStore.pref.flush();
      ConfigStore.rawCache = json;
    } catch (e) {
      hilog.error(0x0000, TAG, 'setRaw failed: %{public}s', JSON.stringify(e));
    }
  }

  static async clear(): Promise<void> {
    if (ConfigStore.pref === null) {
      return;
    }
    try {
      await ConfigStore.pref.delete(PREF_KEY);
      await ConfigStore.pref.flush();
      ConfigStore.rawCache = '';
    } catch (e) {
      hilog.error(0x0000, TAG, 'clear failed: %{public}s', JSON.stringify(e));
    }
  }

  /**
   * 更新源配置：**强烈建议使用自有 HTTPS 源**。
   * 原 APK 更新服务器为 HTTP 明文 IP（中间人可篡改），废弃。
   * 读取配置中的 updateUrl 字段；缺省为空字符串（= 未配置）。
   */
  static async getUpdateUrl(): Promise<string> {
    const raw = await ConfigStore.getRaw();
    if (raw.length === 0) {
      return '';
    }
    try {
      const cfg = JSON.parse(raw) as Record<string, string>;
      const u: string = cfg['updateUrl'];
      return u.length > 0 ? u : '';
    } catch (e) {
      return '';
    }
  }
}
