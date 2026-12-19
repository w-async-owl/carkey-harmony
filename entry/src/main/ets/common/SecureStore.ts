/**
 * 凭据安全存储（★ 2.05 新增）。
 *
 * ── 背景 ────────────────────────────────────────────────────────────────
 *   2.04 的 Preferences.ts 第 9 行自己写着"凭据加密存储本版先用明文占位"：
 *   比亚迪账号密码、控车 PIN、扫码钥匙 dk/pwd、云会话 token 全部明文躺在
 *   `/data/app/el2/.../preferences/qinl_store`，root / 备份 / 提权读取都能拿走。
 *
 * ── 方案 ────────────────────────────────────────────────────────────────
 *   用 **Asset Store Kit**（系统级密钥/凭据保险箱）存密文：
 *     · 别名 `qinl_<key>`，值 SECRET，可访问性 DEVICE_FIRST_UNLOCKED
 *       （开机首次解锁后可读 —— 后台守护不需要用户再解锁屏幕）；
 *     · Preferences 里只留空串，键名不变 ⇒ 上层 getter/setter 零改动；
 *     · 首次启动自动迁移：读到明文 → 写入 Asset → 清空明文；
 *     · Asset 不可用（老设备/模拟器/系统裁剪）时**降级为原行为**并打日志，
 *       绝不因为加密失败把用户锁在门外。
 *
 * ── 为什么用同步 API ─────────────────────────────────────────────────────
 *   Preferences 的 getter 是同步的（配置页、H5 首帧都要立即拿到），
 *   `asset.querySync` 正好满足；异步版本会把整条登录链路改成 Promise，
 *   收益为零、风险极高。
 */

import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { Logger } from './Logger';

/** 需要进保险箱的键（其余仍走 Preferences，避免把小配置也塞进加密库）。 */
const SENSITIVE: string[] = [
  'byd_password',
  'byd_ctrl_pin',
  'key_token',
  'byd_session_user_id',
  'byd_session_sign_token',
  'byd_session_encry_token',
  'byd_session_super_id',
  // 扫码授权得到的蓝牙钥匙材料（BydKeyAuth.scanPut 的键）
  'scan_dk',
  'scan_pwd',
  'scan_token',
  'scan_sign_token',
  'scan_session',
  'scan_phone',
  'scan_cloud_phone',
  'scan_ble_phone',
  'scan_veh_basic'
];

export interface SecureEntry {
  key: string;
  value: string;
}

export class SecureStore {
  /** 供 Preferences 在启动时批量迁移（顺序敏感：先读明文再清）。 */
  static readonly KEY_LIST: string[] = SENSITIVE;

  private static cache: Map<string, string> = new Map<string, string>();
  /** 已确认"保险箱里没有"的键 —— 必须做负缓存，否则每次 get 都走一次 IPC，
   *  在状态轮询路径上会刷出每秒几十条 Asset NotFound（真机实测过）。 */
  private static missing: Set<string> = new Set<string>();
  private static available: boolean = false;
  private static inited: boolean = false;

  static isSensitive(key: string): boolean {
    return SENSITIVE.indexOf(key) >= 0;
  }

  /**
   * 初始化 + 迁移。sync 调用（Preferences.init 里直接调）。
   *
   * @param entries 明文键值对（由 Preferences 从旧存储读出来）
   * @param clearPlaintext 迁移成功后清空明文的回调
   */
  static init(entries: Array<SecureEntry>, clearPlaintext: (key: string) => void): void {
    if (SecureStore.inited) {
      return;
    }
    SecureStore.inited = true;
    try {
      // 探针：能查到（哪怕为空）就说明 Asset 服务可用。
      SecureStore.queryRaw('__probe__');
      SecureStore.available = true;
    } catch (e) {
      SecureStore.available = false;
      Logger.add('[凭据] Asset Store 不可用，暂按原样存储：' +
        ((e as Error).message !== undefined ? (e as Error).message : String(e)));
      return;
    }

    // ★ 关键：**启动时把全部敏感键查一遍**，命中进 cache、未命中进 missing。
    //   之后 get() 只读内存，不再走 Asset IPC —— 否则状态轮询路径上会对
    //   "本来就没有的键"每秒打几十次 query，真机日志被 NotFound 刷爆。
    const plainMap: Map<string, string> = new Map<string, string>();
    for (const e of entries) {
      plainMap.set(e.key, e.value);
    }

    let migrated: number = 0;
    for (const key of SecureStore.KEY_LIST) {
      const plain: string = plainMap.get(key) || '';
      try {
        const existed: string = SecureStore.queryRaw(key);
        if (existed.length > 0) {
          SecureStore.cache.set(key, existed);
          SecureStore.missing.delete(key);
          if (plain.length > 0) {
            clearPlaintext(key);
          }
          continue;
        }
        if (plain.length > 0) {
          SecureStore.writeRaw(key, plain);
          SecureStore.cache.set(key, plain);
          SecureStore.missing.delete(key);
          clearPlaintext(key);
          migrated++;
        } else {
          SecureStore.missing.add(key);
        }
      } catch (e) {
        Logger.add('[凭据] 迁移 ' + key + ' 失败：' +
          ((e as Error).message !== undefined ? (e as Error).message : String(e)));
      }
    }
    if (migrated > 0) {
      Logger.add('[凭据] 已迁移 ' + migrated + ' 项到 Asset Store，明文已清空');
    }
  }

  /**
   * 读：**只读内存**。启动时 init 已把 16 个敏感键全查过一遍，
   * cache=有值、missing=确认没有；两者都没有说明 init 未完成或键不在白名单。
   */
  static get(key: string, fallback: string): string {
    if (!SecureStore.available) {
      return fallback;
    }
    if (SecureStore.cache.has(key)) {
      return SecureStore.cache.get(key) as string;
    }
    return fallback;
  }

  /** 写：Asset 成功才更新缓存；失败返回 false，调用方可回落明文。 */
  static set(key: string, value: string): boolean {
    if (!SecureStore.available) {
      return false;
    }
    try {
      if (value.length === 0) {
        SecureStore.removeRaw(key);
        SecureStore.cache.delete(key);
        SecureStore.missing.add(key);
        return true;
      }
      SecureStore.writeRaw(key, value);
      SecureStore.cache.set(key, value);
      SecureStore.missing.delete(key);
      return true;
    } catch (e) {
      Logger.add('[凭据] 写入 ' + key + ' 失败：' +
        ((e as Error).message !== undefined ? (e as Error).message : String(e)));
      return false;
    }
  }

  static isAvailable(): boolean {
    return SecureStore.available;
  }

  // ── 底层：Asset Store 同步 API ─────────────────────────────────────────

  private static bytes(s: string): Uint8Array {
    return new util.TextEncoder().encodeInto(s);
  }

  private static text(b: Uint8Array): string {
    return util.TextDecoder.create('utf-8').decodeToString(b);
  }

  private static alias(key: string): string {
    return 'qinl_' + key;
  }

  private static queryRaw(key: string): string {
    const q: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    q.set(asset.Tag.ALIAS, SecureStore.bytes(SecureStore.alias(key)));
    q.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    try {
      const rows: Array<asset.AssetMap> = asset.querySync(q);
      if (rows.length === 0) {
        return '';
      }
      const secret: asset.Value | undefined = rows[0].get(asset.Tag.SECRET);
      if (secret === undefined || !(secret instanceof Uint8Array)) {
        return '';
      }
      return SecureStore.text(secret as Uint8Array);
    } catch (e) {
      // 24000002 = 该别名还没有记录（首次启动的正常路径），不是故障。
      if (SecureStore.codeOf(e) === 24000002) {
        return '';
      }
      throw e as Error;
    }
  }

  private static codeOf(e: Object): number {
    const be = e as BusinessError;
    return be.code !== undefined ? be.code : -1;
  }

  private static writeRaw(key: string, value: string): void {
    const aliasBytes: Uint8Array = SecureStore.bytes(SecureStore.alias(key));
    const secretBytes: Uint8Array = SecureStore.bytes(value);
    // update 的 attributesToUpdate 不允许带 ALIAS（它是查询条件），只更新密文与可访问性。
    const upd: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    upd.set(asset.Tag.SECRET, secretBytes);
    upd.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    const q: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    q.set(asset.Tag.ALIAS, aliasBytes);
    try {
      asset.updateSync(q, upd);
    } catch (e) {
      // 24000002 = 还没有这条记录 → 新增；其它错误继续抛，由 set() 记录并降级。
      asset.addSync(SecureStore.addAttrs(aliasBytes, secretBytes));
    }
  }

  private static addAttrs(alias: Uint8Array, secret: Uint8Array): asset.AssetMap {
    const attrs: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    attrs.set(asset.Tag.ALIAS, alias);
    attrs.set(asset.Tag.SECRET, secret);
    attrs.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    return attrs;
  }

  private static removeRaw(key: string): void {
    const q: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    q.set(asset.Tag.ALIAS, SecureStore.bytes(SecureStore.alias(key)));
    try {
      asset.removeSync(q);
    } catch (e) {
      // 不存在即视为成功
    }
  }
}
