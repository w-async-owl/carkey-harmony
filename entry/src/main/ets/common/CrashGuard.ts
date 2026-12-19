/**
 * 崩溃 / 冻屏 / 主线程卡顿观测（★ 2.05 新增，对齐安卓 CrashHandler + MainThreadWatchdog）。
 *
 * 2.04 只有 Logger（业务日志）与 Forensics（判定取证），**没有任何崩溃现场**：
 * 用户说"打开就闪退"，能拿到的只有最后一行业务日志，堆栈全丢。
 *
 * 本类做三件事（全部写入 filesDir/qinl_crash.log，最多保留 256KB）：
 *   ① `hiAppEvent` 订阅 APP_CRASH / APP_FREEZE —— 系统级崩溃与冻屏事件，
 *      进程下次启动时由系统补投递，能拿到崩溃原因与堆栈摘要；
 *   ② `errorManager.on('error')` —— ArkTS 未捕获异常（不退出进程），
 *      记下消息 + 堆栈，随后仍按系统默认行为退出；
 *   ③ `errorManager.on('loopObserver', 2000)` —— 主线程单次事件处理超过 2s
 *      记一条 MAIN_STALL，用于定位"界面点不动"（安卓 MainThreadWatchdog 等价物）。
 *
 * ⚠ 隐私：日志只写本机，不自动上传；内容可能包含 VIN/账号，导出前需人工确认。
 */

import { common } from '@kit.AbilityKit';
import { errorManager } from '@kit.AbilityKit';
import { hiAppEvent } from '@kit.PerformanceAnalysisKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';

const TAG = 'CrashGuard';
const FILE_NAME = 'qinl_crash.log';
const MAX_BYTES = 256 * 1024;

export class CrashGuard {
  private static path: string = '';
  private static started: boolean = false;
  /** 主线程卡顿最小记录阈值（ms）——低于它的抖动没有诊断价值。 */
  private static readonly LOOP_MS: number = 2000;

  static init(ctx: common.Context): void {
    if (CrashGuard.started) {
      return;
    }
    CrashGuard.started = true;
    try {
      CrashGuard.path = ctx.filesDir + '/' + FILE_NAME;
      CrashGuard.rotateIfNeeded();
    } catch (e) {
      hilog.error(0x0000, TAG, 'init path failed: %{public}s', (e as Error).message);
      return;
    }
    CrashGuard.watchSystemEvents();
    CrashGuard.watchJsErrors();
    CrashGuard.watchLoop();
    CrashGuard.log('INIT', 'crash guard ready');
    hilog.info(0x0000, TAG, 'crash guard ready: %{public}s', CrashGuard.path);
  }

  /** 追加一条（线程安全由单次 writeSync 保证；调用频率低，不需要锁）。 */
  static log(tag: string, msg: string): void {
    if (CrashGuard.path.length === 0) {
      return;
    }
    try {
      CrashGuard.rotateIfNeeded();
      const line: string = '[' + new Date().toISOString() + '] ' + tag + ' ' + msg + '\n';
      const f = fileIo.openSync(CrashGuard.path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.APPEND);
      try {
        fileIo.writeSync(f.fd, line);
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      hilog.error(0x0000, TAG, 'write failed: %{public}s', (e as Error).message);
    }
  }

  /** 取日志尾部（诊断导出 / H5 展示用）。 */
  static tail(maxBytes: number = 8000): string {
    if (CrashGuard.path.length === 0) {
      return '';
    }
    try {
      const size: number = fileIo.statSync(CrashGuard.path).size;
      const start: number = size > maxBytes ? size - maxBytes : 0;
      const f = fileIo.openSync(CrashGuard.path, fileIo.OpenMode.READ_ONLY);
      try {
        const buf: ArrayBuffer = new ArrayBuffer(size - start);
        fileIo.readSync(f.fd, buf, { offset: start, length: size - start });
        return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      return '';
    }
  }

  private static rotateIfNeeded(): void {
    try {
      const st = fileIo.statSync(CrashGuard.path);
      if (st.size <= MAX_BYTES) {
        return;
      }
      const old: string = CrashGuard.path + '.1';
      try { fileIo.unlinkSync(old); } catch (e) { /* 不存在 */ }
      fileIo.renameSync(CrashGuard.path, old);
    } catch (e) {
      // 文件还没创建：正常
    }
  }

  private static watchSystemEvents(): void {
    try {
      hiAppEvent.addWatcher({
        name: 'qinl_crash_guard',
        appEventFilters: [
          {
            domain: hiAppEvent.domain.OS,
            names: [hiAppEvent.event.APP_CRASH, hiAppEvent.event.APP_FREEZE]
          }
        ],
        onTrigger: (curRow: number, curSize: number, holder: hiAppEvent.AppEventPackageHolder): void => {
          try {
            let pkg = holder.takeNext();
            while (pkg !== undefined) {
              for (const line of pkg.data) {
                CrashGuard.log('SYSTEM_EVENT', line.substring(0, 4000));
              }
              pkg = holder.takeNext();
            }
          } catch (e) {
            CrashGuard.log('WATCHER_ERR', (e as Error).message);
          }
        }
      });
      hilog.info(0x0000, TAG, 'hiAppEvent watcher added');
    } catch (e) {
      hilog.error(0x0000, TAG, 'addWatcher failed: %{public}s', (e as Error).message);
    }
  }

  private static watchJsErrors(): void {
    try {
      const observer: errorManager.ErrorObserver = {
        onUnhandledException: (errMsg: string): void => {
          CrashGuard.log('JS_CRASH', errMsg.substring(0, 8000));
        },
        onException: (err: Error): void => {
          CrashGuard.log('JS_EXCEPTION', (err.message + ' ' + (err.stack !== undefined ? err.stack : '')).substring(0, 8000));
        }
      };
      errorManager.on('error', observer);
      hilog.info(0x0000, TAG, 'errorManager observer registered');
    } catch (e) {
      hilog.error(0x0000, TAG, 'error observer failed: %{public}s', (e as Error).message);
    }
  }

  private static watchLoop(): void {
    try {
      const observer: errorManager.LoopObserver = {
        onLoopTimeOut: (timeout: number): void => {
          if (timeout >= CrashGuard.LOOP_MS) {
            CrashGuard.log('MAIN_STALL', timeout + 'ms');
          }
        }
      };
      errorManager.on('loopObserver', CrashGuard.LOOP_MS, observer);
      hilog.info(0x0000, TAG, 'loop observer registered');
    } catch (e) {
      hilog.error(0x0000, TAG, 'loop observer failed: %{public}s', (e as Error).message);
    }
  }
}
