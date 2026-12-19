import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const TAG = 'SessionStore';
const STORE_NAME = 'qinl_car_session';
const SESSION_KEY = 'session_json';

/**
 * 会话/凭据持久化：对应原 Android 端 BydSessionStore / CredentialManager。
 * 仅做骨架：真实 BYD 会话与凭据的云端签发协议需自行接入（见 README）。
 */
export class SessionStore {
  private static pref: preferences.Preferences | null = null;

  static async init(context: common.Context): Promise<void> {
    if (SessionStore.pref !== null) {
      return;
    }
    try {
      SessionStore.pref = await preferences.getPreferences(context, STORE_NAME);
    } catch (e) {
      hilog.error(0x0000, TAG, 'init failed: %{public}s', JSON.stringify(e));
    }
  }

  static async get(): Promise<string> {
    if (SessionStore.pref === null) {
      return '';
    }
    const v = await SessionStore.pref.get(SESSION_KEY, '');
    return typeof v === 'string' ? v : '';
  }

  static async set(json: string): Promise<void> {
    if (SessionStore.pref === null) {
      return;
    }
    try {
      await SessionStore.pref.put(SESSION_KEY, json);
      await SessionStore.pref.flush();
    } catch (e) {
      hilog.error(0x0000, TAG, 'set failed: %{public}s', JSON.stringify(e));
    }
  }

  static async clear(): Promise<void> {
    if (SessionStore.pref === null) {
      return;
    }
    try {
      await SessionStore.pref.delete(SESSION_KEY);
      await SessionStore.pref.flush();
    } catch (e) {
      hilog.error(0x0000, TAG, 'clear failed: %{public}s', JSON.stringify(e));
    }
  }
}
