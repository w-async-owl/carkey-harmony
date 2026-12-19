import { fileIo as fs } from '@kit.CoreFileKit';
import { Logger } from '../common/Logger';

/**
 * 示波器波形历史记录器 —— 对齐安卓 `BleScanService.Companion.scopeBuf / scopeTriggers`。
 *
 * ★ 为什么必须有它：
 *   H5 蓝牙页第一张卡「蓝牙信号波形」进页面时先 `call('scopeHistory')` 取历史，
 *   再靠 `onBleState` 心跳往里追加实时点。鸿蒙旧实现把 history 写死成空数组 ⇒
 *   页面只看得到"进页面之后"的那几个点，切走再回来、或者 App 被杀过，
 *   波形永远是空的 / 断成两截。安卓是常驻采样服务持续记录并落盘，这里按同一口径实现。
 *
 * 口径（逐字对齐安卓）：
 *   · buf 元素 = { t: 毫秒时间戳, raw: 原始 RSSI, filt: 判定实际用的净化值(EMA) }
 *   · triggers 元素 = { t, action: 'unlock' | 'lock' }（波形上的竖线标注，与"是否真控车"解耦）
 *   · 时间窗 10 分钟（SCOPE_WINDOW_MS）、最多 3600 点、触发标注最多 200 条
 *   · 落盘节流 5s（SCOPE_SAVE_MS），落 filesDir/scope_history.json，冷启恢复
 */
export class ScopePoint {
  t: number = 0;
  raw: number = -100;
  filt: number = -100;
}

export class ScopeTrigger {
  t: number = 0;
  action: string = '';
}

/** 落盘文件的反序列化形状（字段可缺——老版本文件可能只有 buf）。 */
class ScopeFile {
  buf?: Array<ScopePoint>;
  triggers?: Array<ScopeTrigger>;
}

export class ScopeRecorderImpl {
  /** 波形时间窗：10 分钟（与安卓 SCOPE_WINDOW_MS 一致）。 */
  static readonly WINDOW_MS: number = 10 * 60 * 1000;
  /** 点数上限（10 分钟 @ 约 6 点/秒的极端值也够用，正常 1 点/轮）。 */
  static readonly MAX_POINTS: number = 3600;
  /** 触发标注上限。 */
  static readonly MAX_TRIGGERS: number = 200;
  /** 落盘节流。 */
  static readonly SAVE_MS: number = 5000;

  private buf: Array<ScopePoint> = [];
  private triggers: Array<ScopeTrigger> = [];
  private dir: string = '';
  private filePath: string = '';
  private lastSaveAt: number = 0;
  private inited: boolean = false;
  /** 触发标注版本号：桥层据此判断"要不要把 triggers 重推一遍"（避免每轮心跳都塞 200 条）。 */
  rev: number = 0;
  /** 上一个写入点的时间戳 —— 同一毫秒不重复写（一轮主循环只产生一个点）。 */
  private lastPointT: number = 0;

  init(filesDir: string): void {
    if (this.inited) {
      return;
    }
    this.dir = filesDir;
    this.filePath = filesDir + '/scope_history.json';
    this.inited = true;
    this.load();
    Logger.add('[波形] 记录器就绪：恢复 ' + this.buf.length + ' 点 / ' +
      this.triggers.length + ' 条标注');
  }

  get points(): Array<ScopePoint> {
    return this.buf;
  }

  get marks(): Array<ScopeTrigger> {
    return this.triggers;
  }

  /** 追加一个采样点（raw=瞬时，filt=判定值）。无效值直接丢弃，不画假平线。 */
  add(t: number, raw: number, filt: number): void {
    if (t <= this.lastPointT) {
      return;
    }
    const rawOk: boolean = raw <= -1 && raw >= -120;
    const filtOk: boolean = filt <= -1 && filt >= -120;
    if (!rawOk && !filtOk) {
      return;
    }
    const p = new ScopePoint();
    p.t = t;
    p.raw = rawOk ? raw : -100;
    p.filt = filtOk ? filt : -100;
    this.buf.push(p);
    this.lastPointT = t;
    this.trim(t);
    this.maybeSave(t);
  }

  /** 记一条判定标注（走近解锁 / 离开锁车）。 */
  addTrigger(t: number, action: string): void {
    const g = new ScopeTrigger();
    g.t = t;
    g.action = action;
    this.triggers.push(g);
    while (this.triggers.length > ScopeRecorderImpl.MAX_TRIGGERS) {
      this.triggers.shift();
    }
    this.rev++;
    this.save(true);
  }

  /** 清空（用户在设置页点"清空波形"时会用到）。 */
  clear(): void {
    this.buf = [];
    this.triggers = [];
    this.lastPointT = 0;
    this.save(true);
    Logger.add('[波形] 已清空');
  }

  /** 供 H5 `scopeHistory` 直接用：{ buf: [{t,raw,filt}], triggers: [{t,action}] }。 */
  toJson(): string {
    this.trim(Date.now());
    let bufJs: string = '[]';
    let trgJs: string = '[]';
    try {
      bufJs = JSON.stringify(this.buf);
    } catch (e) {
      bufJs = '[]';
    }
    try {
      trgJs = JSON.stringify(this.triggers);
    } catch (e) {
      trgJs = '[]';
    }
    // 手拼：ArkTS 里把两个已序列化数组塞进对象的字面量容易触发类型收窄报错
    return '{"buf":' + bufJs + ',"triggers":' + trgJs + ',"media":[]}';
  }

  /** 只取触发标注的 JSON 数组（桥层心跳时按 rev 变化才带，省带宽）。 */
  triggersJson(): string {
    try {
      return JSON.stringify(this.triggers);
    } catch (e) {
      return '[]';
    }
  }

  /** 统计（日志/诊断用）。 */
  stats(): string {    if (this.buf.length === 0) {
      return '0 点';
    }
    const spanS: number = Math.round((this.buf[this.buf.length - 1].t - this.buf[0].t) / 1000);
    return this.buf.length + ' 点 / ' + spanS + 's';
  }

  // ───────────────── 内部 ─────────────────

  private trim(now: number): void {
    const cutoff: number = now - ScopeRecorderImpl.WINDOW_MS;
    let drop: number = 0;
    while (drop < this.buf.length && this.buf[drop].t < cutoff) {
      drop++;
    }
    if (drop > 0) {
      this.buf.splice(0, drop);
    }
    while (this.buf.length > ScopeRecorderImpl.MAX_POINTS) {
      this.buf.shift();
    }
    // 触发标注同样按时间窗裁（安卓按条数裁，这里两个都做，防止老标注永远挂着）
    let tDrop: number = 0;
    while (tDrop < this.triggers.length && this.triggers[tDrop].t < cutoff) {
      tDrop++;
    }
    if (tDrop > 0) {
      this.triggers.splice(0, tDrop);
    }
  }

  private maybeSave(now: number): void {
    if (now - this.lastSaveAt < ScopeRecorderImpl.SAVE_MS) {
      return;
    }
    this.save(false);
  }

  save(force: boolean): void {
    if (!this.inited || this.filePath.length === 0) {
      return;
    }
    const now: number = Date.now();
    if (!force && now - this.lastSaveAt < ScopeRecorderImpl.SAVE_MS) {
      return;
    }
    this.lastSaveAt = now;
    try {
      const json: string = this.toJson();
      const f = fs.openSync(this.filePath,
        fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, json);
      fs.closeSync(f);
    } catch (e) {
      // 落盘失败只影响"冷启恢复历史"，不影响实时波形 —— 静默，不刷屏
    }
  }

  private load(): void {
    try {
      if (!fs.accessSync(this.filePath)) {
        return;
      }
      const txt: string = fs.readTextSync(this.filePath);
      if (txt.length < 10) {
        return;
      }
      const f = JSON.parse(txt) as ScopeFile;
      if (f.buf !== undefined && f.buf !== null) {
        const pb: Array<ScopePoint> = f.buf;
        for (let i = 0; i < pb.length; i++) {
          const r: ScopePoint = pb[i];
          if (r !== undefined && r !== null && r.t > 0) {
            const p = new ScopePoint();
            p.t = r.t;
            p.raw = r.raw;
            p.filt = r.filt;
            this.buf.push(p);
          }
        }
      }
      if (f.triggers !== undefined && f.triggers !== null) {
        const pt: Array<ScopeTrigger> = f.triggers;
        for (let i = 0; i < pt.length; i++) {
          const r: ScopeTrigger = pt[i];
          if (r !== undefined && r !== null && r.t > 0) {
            const g = new ScopeTrigger();
            g.t = r.t;
            g.action = r.action;
            this.triggers.push(g);
          }
        }
      }
      if (this.buf.length > 0) {
        this.lastPointT = this.buf[this.buf.length - 1].t;
      }
      this.trim(Date.now());
    } catch (e) {
      Logger.add('[波形] 历史恢复失败（忽略）：' + (e as Error).message);
    }
  }
}

export const ScopeRecorder: ScopeRecorderImpl = new ScopeRecorderImpl();
