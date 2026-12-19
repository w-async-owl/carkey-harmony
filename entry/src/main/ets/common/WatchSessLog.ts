import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { Logger } from './Logger';

/**
 * ★ 2026-10-24（用户「钥匙授权莫名掉线，需要重新授权」修复 ②）：
 * 扫码会话（watch 云通道）生死事件落盘。
 *
 * 为什么单独落盘：掉线判定只发生在云端请求失败的一瞬（9001 被顶 / 9002 过期），
 * 而应用日志只进 hilog 内存环（几分钟就被冲掉，F53 心跳还会加速冲刷）——
 * 事后想复盘"什么时候掉的、哪种原因"永远拿不到证据。
 * 这里把每个生死事件追加到 filesDir/watch_sess_log.txt（UTF-8 文本行，
 * 最多保留 MAX_LINES 行），hdc file recv 拉出来就能看。
 *
 * 记什么：9001/9002 死亡、新扫码会话恢复、试探成功解除、保活心跳结果（仅失败与首次）。
 */

const FILE_NAME = '/watch_sess_log.txt';
const MAX_LINES = 200;

class WatchSessLogImpl {
  private file: string = '';

  init(ctx: common.UIAbilityContext): void {
    this.file = ctx.filesDir + FILE_NAME;
    // 启动标记：① 验证落盘通路（写失败只静默）；② 复盘时可区分"掉线发生在哪次进程生命周期内"。
    this.add('启动 会话档案就绪（进程启动）');
  }

  /** 追加一行事件（时间戳 + 内容）。未 init 或写失败都静默（不影响主流程）。 */
  add(event: string): void {
    if (this.file.length === 0) {
      return;
    }
    const line: string = WatchSessLogImpl.stamp() + ' ' + event;
    Logger.add('[会话档] ' + line);
    try {
      let lines: string[] = [];
      if (fs.accessSync(this.file)) {
        const f = fs.openSync(this.file, fs.OpenMode.READ_ONLY);
        const size = fs.statSync(this.file).size;
        const buf = new ArrayBuffer(size);
        fs.readSync(f.fd, buf);
        fs.closeSync(f);
        const dec: util.TextDecoder = util.TextDecoder.create('utf-8');
        const old: string = dec.decodeToString(new Uint8Array(buf));
        lines = old.split('\n').filter((s: string): boolean => s.length > 0);
      }
      lines.push(line);
      while (lines.length > MAX_LINES) {
        lines.shift();
      }
      const w = fs.openSync(this.file,
        fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      fs.writeSync(w.fd, lines.join('\n') + '\n');
      fs.closeSync(w);
    } catch (e) {
      // 落盘失败不影响主流程
    }
  }

  /** 最近 N 行（H5/诊断页展示用；新在前）。 */
  recent(n: number): string[] {
    if (this.file.length === 0 || !fs.accessSync(this.file)) {
      return [];
    }
    try {
      const f = fs.openSync(this.file, fs.OpenMode.READ_ONLY);
      const size = fs.statSync(this.file).size;
      const buf = new ArrayBuffer(size);
      fs.readSync(f.fd, buf);
      fs.closeSync(f);
      const dec: util.TextDecoder = util.TextDecoder.create('utf-8');
      const old: string = dec.decodeToString(new Uint8Array(buf));
      const lines = old.split('\n').filter((s: string): boolean => s.length > 0);
      return lines.slice(-n).reverse();
    } catch (e) {
      return [];
    }
  }

  private static stamp(): string {
    const d = new Date();
    const p = (v: number): string => (v < 10 ? '0' + v : '' + v);
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
}

export const WatchSessLog = new WatchSessLogImpl();
