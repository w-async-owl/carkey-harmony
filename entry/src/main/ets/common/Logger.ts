import { hilog } from '@kit.PerformanceAnalysisKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { common } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { Preferences } from './Preferences';

/**
 * 日志：内存环 + 落盘滚动裁剪（对齐安卓 AppLog + LogUploader）。
 * - 7 天保留 + 文件过大滚动（本版用单文件 + 行数上限近似）。
 * - UI / 守护 / 通知都读它。
 */
const TAG = 'Logger';
const MAX_LINES = 2000;
/**
 * ★ 1.74 耗电/存储治理：单文件上限 8MB，超了就滚动成 app.log.1（旧的直接删）。
 *
 * 为什么必须滚动：旧实现每行 `openSync → writeSync → closeSync`，实测 app.log 撑到
 * 41.5MB（一天十几万行，光 RSSI 逐样本日志就占一半）。文件越大，每次 open/close
 * 的元数据开销越高，前台耗时占比因此虚高。
 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** 打不开文件时的重试冷却（避免每行都去撞一次 open 失败）。 */
const FILE_RETRY_MS = 60 * 1000;

export class Logger {
  private static listeners: Array<(line: string) => void> = [];
  private static buffer: string[] = [];
  private static filePath: string = '';
  /** ★ 1.74：常开文件句柄（-1 = 未打开）。 */
  private static fd: number = -1;
  /** 当前文件已写字节数（近似值，用于滚动判定）。 */
  private static bytes: number = 0;
  /** 上次 open 失败时刻（0 = 没失败过）。 */
  private static failAt: number = 0;

  static setFilePath(p: string): void {
    if (Logger.filePath === p && Logger.fd >= 0) return;
    Logger.closeFd();
    Logger.filePath = p;
    Logger.bytes = 0;
    Logger.failAt = 0;
  }

  static add(line: string): void {
    // ★ v51b：弃用 toLocaleTimeString —— 鸿蒙 ICU 的 zh-CN 会产出 "24:43:44" 这类
    //   非法小时（hourCycle=h24 怪癖），改为手动格式化，保证 00-23。
    const d = new Date();
    const p = (n: number): string => (n < 10 ? '0' + n : '' + n);
    const t = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    const full = `[${t}] ${line}`;
    hilog.info(0x0000, TAG, '%{public}s', full);
    Logger.buffer.push(full);
    if (Logger.buffer.length > MAX_LINES) {
      Logger.buffer.splice(0, Logger.buffer.length - MAX_LINES);
    }
    for (const l of Logger.listeners) {
      try { l(full); } catch (e) { /* ignore */ }
    }
    Logger.appendToFile(full);
  }

  private static appendToFile(line: string): void {
    if (Logger.filePath.length === 0) return;
    if (!Logger.ensureOpen()) return;
    try {
      if (Logger.bytes >= MAX_FILE_BYTES) {
        Logger.roll();
        if (Logger.fd < 0) return;
      }
      fs.writeSync(Logger.fd, line + '\n');
      Logger.bytes += line.length + 1;
    } catch (e) {
      // 写失败（fd 失效 / 空间不足）→ 关掉句柄，60s 后自然重开，不阻塞主流程
      Logger.closeFd();
      Logger.failAt = Date.now();
    }
  }

  private static closeFd(): void {
    if (Logger.fd < 0) return;
    try {
      fs.closeSync(Logger.fd);
    } catch (e) {
      /* ignore */
    }
    Logger.fd = -1;
  }

  /**
   * 打开（或复用）文件句柄。
   * ⚠ 必须带 READ_WRITE（或 WRITE_ONLY）：只给 CREATE|APPEND 时文件不可写，
   *   writeSync 会失败并打印 `file_api: Failed to write file for -9`(EBADF)。
   */
  private static ensureOpen(): boolean {
    if (Logger.fd >= 0) return true;
    if (Logger.failAt > 0 && Date.now() - Logger.failAt < FILE_RETRY_MS) return false;
    try {
      const f = fs.openSync(Logger.filePath,
        fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.APPEND);
      Logger.fd = f.fd;
      try {
        Logger.bytes = fs.statSync(Logger.filePath).size;
      } catch (e) {
        Logger.bytes = 0;
      }
      Logger.failAt = 0;
      return true;
    } catch (e) {
      Logger.failAt = Date.now();
      return false;
    }
  }

  /** 滚动：当前文件改名为 .1（删掉更旧的），随后重建新文件。 */
  private static roll(): void {
    Logger.closeFd();
    const p = Logger.filePath;
    const bak = p + '.1';
    try {
      fs.unlinkSync(bak);
    } catch (e) {
      /* 没有旧备份，正常 */
    }
    try {
      fs.renameSync(p, bak);
    } catch (e) {
      /* 改名失败就继续往原文件写（空间满等），不让日志功能整个失效 */
    }
    Logger.bytes = 0;
    Logger.ensureOpen();
  }

  static addListener(l: (line: string) => void): void {
    if (!Logger.listeners.includes(l)) Logger.listeners.push(l);
  }

  static removeListener(l: (line: string) => void): void {
    const i = Logger.listeners.indexOf(l);
    if (i >= 0) Logger.listeners.splice(i, 1);
  }

  static snapshot(lines: number = 200): string[] {
    return Logger.buffer.slice(-lines);
  }

  /** 导出内存日志到 filesDir/app_log.txt（调试页用，配合 hdc 拉出来看）。 */
  static exportLog(ctx: common.UIAbilityContext): string {
    const path = ctx.filesDir + '/app_log.txt';
    try {
      const f = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, Logger.buffer.join('\n') + '\n');
      fs.closeSync(f);
      promptAction.showToast({ message: '日志已导出', duration: 2000 });
      Logger.add('日志已导出：' + path);
      return path;
    } catch (e) {
      promptAction.showToast({ message: '导出失败：' + (e as Error).message });
      return '';
    }
  }
}
