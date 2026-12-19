import { CmdLogEntry, CmdLogStore } from './CmdLogStore';
import { Preferences } from './Preferences';
import { Logger } from './Logger';

/**
 * ══════════════════════════════════════════════════════════════════════
 * DeviceLogSync —— 把 ESP32 的环形日志（Q:log）里的**控车动作**并进账户页台账
 * ──────────────────────────────────────────────────────────────────────
 * 为什么需要它：
 *   走近解锁、离开锁车、门把手切换、解锁后自动上电 —— 这些动作是**设备自己做的**
 *   （钥匙材料在设备 NVS 里），手机根本没发指令，所以 CmdLogStore 里一条都不会有。
 *   用户能在账户页看到的只有"手机发起的控车"，设备做的事一件都看不到。
 *
 * 数据从哪来：Q:log（200 行环形缓冲，每行 `[  1234.5] 文本`，时间 = 设备开机秒）。
 *
 * 时间怎么对齐：Q:status 的 `up` 是设备开机秒，读的那一刻
 *   bootWall = now - up*1000  ⇒  行墙钟 = bootWall + 行开机毫秒
 *   这样设备事件就能和手机台账排在同一条时间轴上。
 *
 * 记哪几行（其余一律丢）：
 *   1) `DOOR main -> unlock job=7 ok=1`   门把手切换（含结果）
 *   2) `PWR door -> 0x03 job=7 ok=1`      解锁后上电 / 锁后下电（含结果）
 *   3) `job cmd=0x05 res=1 …`             设备发帧的最终结果（走近解锁、离开锁车链）
 *   4) `PLAN step 0x05 fail …`            动作链某步失败
 *   ① ② 本身就是"这条指令的结果"，同一动作随后还会打一条 ③ —— 所以 ③ 要和
 *   ① ② 去重（同动作、±10 秒内只留 ① ②）。
 *
 * ⚠ 不记 ARRIVE / LEAVE / LOCK / HB / scan / auth 这些：台账是"控车记录"，
 *   不是设备运行日志。要看它们去钥匙页「读设备日志」。
 * ══════════════════════════════════════════════════════════════════════
 */

/** 一条从设备日志解析出来的控车事件 */
interface DevEvent {
  /** wall = 墙钟毫秒（已按开机秒换算） */
  ts: number;
  /** 动作（unlock / lock / start / stop / none） */
  action: string;
  /** 台账主标题（中文） */
  label: string;
  /** 触发来源（门把手 / 自动·开门 / 自动·踩刹车 / 设备侧） */
  trigger: string;
  /** door / pwr / job / plan —— 去重用，见 merge() */
  kind: string;
  ok: boolean;
  /** 原始设备日志行（排查时能和串口 / 导出日志逐字对上） */
  detail: string;
}

/**
 * 设备指令码 → 中文。与 byd_frame.h 的 BYD_CMD_* 一致。
 * 故意用 switch 而不是 Map 字面量：ArkTS 对 `new Map([[k,v]])` 的元组推断很挑。
 */
function cmdName(hex: string): string {
  switch (hex.toUpperCase()) {
    case '02':
      return '启动/上电';
    case '03':
      return '开空调';
    case '05':
      return '解锁';
    case '07':
      return '上锁';
    case '08':
      return '关空调';
    case '09':
      return '熄火';
    case '0C':
      return '关窗';
    default:
      return '指令 0x' + hex.toUpperCase();
  }
}

/** BLE_JOB 结果码表（顺序与 ble_key.h 的 enum BleJobResult 一致，0 是 NONE） */
const RES_TEXT: string[] = [
  '未执行',          // 0 NONE
  '成功',            // 1 OK
  '没找到车机',      // 2 NO_DEVICE
  '连不上车机',      // 3 CONNECT_FAIL
  '缺特征值',        // 4 NO_CHAR
  '握手失败',        // 5 HANDSHAKE_FAIL
  '认证失败',        // 6 AUTH_FAIL
  '超时',            // 7 TIMEOUT
  '没有钥匙',        // 8 NO_KEY
  '车机没回执',      // 9 NO_ACK
  '车机拒绝',        // 10 ACK_FAIL
];

function resText(r: number): string {
  return (r >= 0 && r < RES_TEXT.length) ? RES_TEXT[r] : ('res=' + String(r));
}

/** 门把手位置：main / pax / 其它 */
function doorName(id: string): string {
  const t: string = id.toLowerCase();
  if (t.indexOf('main') >= 0) {
    return '主驾';
  }
  if (t.indexOf('pax') >= 0 || t.indexOf('pass') >= 0) {
    return '副驾';
  }
  return '微动开关';
}

function mk(kind: string, action: string, label: string, trigger: string,
          ok: boolean, detail: string): DevEvent {
  return { ts: 0, action: action, label: label, trigger: trigger,
    kind: kind, ok: ok, detail: detail };
}

/**
 * 设备日志正文（已去掉 `[  1234.5] ` 前缀）→ 事件；不是控车动作的返回 null。
 *
 * 认得的行来自 main.cpp / can.cpp / ble_task：
 *   DOOR main -> unlock job=7 ok=1 b0=.. lk=1 known=1
 *   PWR door -> 0x03 job=7 ok=1
 *   job cmd=0x05 res=1 legacy ok r1
 *   PLAN step 0x05 fail r=0 -> retry once
 */
function parseBody(msg: string): DevEvent | null {
  let m: RegExpMatchArray | null = null;

  m = msg.match(/^DOOR\s+(\S+)\s*->\s*(unlock|lock)\s+job=(\d+)\s+ok=(\d+)/);
  if (m !== null) {
    const unlock: boolean = m[2] === 'unlock';
    return mk('door', unlock ? 'unlock' : 'lock',
      '微动开关·' + doorName(m[1]) + (unlock ? '解锁' : '上锁'),
      '微动开关', m[4] !== '0', msg);
  }

  m = msg.match(/^PWR\s+(\S+)\s*->\s*0x([0-9A-Fa-f]{2})\s+job=(\d+)\s+ok=(\d+)/);
  if (m !== null) {
    const ok: boolean = m[4] !== '0';
    const what: string = m[1].toLowerCase();
    let label: string = '上电·' + cmdName(m[2]);
    let trig: string = '自动·开门';
    if (what === 'lock') {
      label = '锁车后下电·' + cmdName(m[2]);
      trig = '自动·离开';
    } else if (what === 'brake') {
      trig = '自动·踩刹车';
    }
    return mk('pwr', 'start', label, trig, ok, msg);
  }

  m = msg.match(/^job\s+cmd=0x([0-9A-Fa-f]{2})\s+res=(\d+)\s*(.*)$/);
  if (m !== null) {
    const hex: string = m[1].toUpperCase();
    if (hex === '00') {
      return null;                    // cmd=0 是后台预热，不是控车
    }
    const res: number = Number.parseInt(m[2], 10);
    const ok: boolean = res === 1;
    const detail: string = ok ? msg : (msg + '（' + resText(res) + '）');
    const act: string = (hex === '05') ? 'unlock' : ((hex === '07') ? 'lock' : 'start');
    return mk('job', act, cmdName(hex), '设备侧', ok, detail);
  }

  m = msg.match(/^PLAN\s+step\s+0x([0-9A-Fa-f]{2})\s+fail/);
  if (m !== null) {
    return mk('plan', 'none', '步骤失败·' + cmdName(m[1]), '设备侧', false, msg);
  }

  return null;
}

/** 行首时间戳 `[  1234.5]` → 开机毫秒；格式不认识返回 -1 */
function lineUptimeMs(line: string): number {
  const m: RegExpMatchArray | null = line.match(/^\[\s*(\d+)\.(\d)\]/);
  if (m === null) {
    return -1;
  }
  return Number.parseInt(m[1], 10) * 1000 + Number.parseInt(m[2], 10) * 100;
}

/** 去掉行首时间戳，留正文 */
function lineBody(line: string): string {
  return line.replace(/^\[\s*\d+\.\d\]\s*/, '');
}

/** 首次同步只回溯这么久（避免把几天前的旧事件一次性倒进台账顶部） */
const FIRST_BACKFILL_MS: number = 15 * 60 * 1000;

/** ① / ② 与 ③ 去重的时间窗（DOOR 触发到 job 结果一般 0.4~3 秒） */
const DEDUPE_MS: number = 10000;

export class DeviceLogSync {
  /**
   * 把 Q:log 的文本并进台账。
   *
   * @param logText Q:log 的原始返回（多行）
   * @param upSec   Q:status 的 `up`（设备开机秒，取整）
   * @param nowMs   读到这两样时的手机时间（毫秒）
   * @returns       本次新记入台账的条数
   */
  static merge(logText: string, upSec: number, nowMs: number): number {
    if (logText.length === 0) {
      return 0;
    }
    const upMsNow: number = upSec * 1000;

    /* ══════════════════════════════════════════════════════════════════
     * ★★★ 2026-12-13（用户：「设备日志每 30 秒刷新一次，但会无限增加下去」）
     *
     * 旧实现用**墙钟**当游标：每次同步现算 bootWall = now - up*1000，再把每行换成墙钟比。
     * 但 `up` 只精确到**秒**，`now` 又是另一次读取的时刻 —— 两次同步之间 bootWall 会
     * 抖动 ±1 秒，于是"已经记过的那几行"下次算出来的时间可能比游标还晚 → 又被记一遍。
     * 每 30 秒重记一批，看起来就是**无限增长**（真正的锅，不是队列/存储上限）。
     *
     * 现在游标改成**设备侧开机毫秒**（单调，跟墙钟无关）：
     *   · 同一纪元里 bootWall 固定不动 → 显示时间也不跳
     *   · 只有「设备重启 / 换设备 / 第一次同步」才算新纪元，重算 bootWall 并清游标
     * ══════════════════════════════════════════════════════════════════ */
    let bootWall: number = Preferences.devLogBootWall();
    let lastUp: number = Preferences.devLogLastUp();

    /* up 比上次记过的小（差 >5 秒）= 设备重启过；bootWall 为 0 = 第一次同步 */
    const rebooted: boolean = bootWall <= 0 || (lastUp > 0 && upMsNow + 5000 < lastUp);
    if (rebooted) {
      bootWall = nowMs - upMsNow;
      lastUp = 0;
      Preferences.setDevLogBootWall(bootWall);
      Logger.add('[台账] 设备日志新纪元（重启/首同步）bootWall=' + String(bootWall));
    }

    /* 只取开机毫秒 > floorUp 的行；首同步只回溯 15 分钟，避免把几天前的事件倒进来 */
    const floorUp: number = lastUp > 0 ? lastUp : (upMsNow - FIRST_BACKFILL_MS);

    const lines: string[] = logText.split('\n');

    /* ① 抽出事件（比游标旧的直接丢） */
    const events: DevEvent[] = [];
    let maxUp: number = lastUp;
    for (let i = 0; i < lines.length; i++) {
      const line: string = lines[i].trim();
      if (line.length === 0) {
        continue;
      }
      const upMs: number = lineUptimeMs(line);
      if (upMs < 0) {
        continue;
      }
      if (upMs > maxUp) {
        maxUp = upMs;          /* 游标推进到"这次看到的最晚一行"，不管它记不记 */
      }
      if (upMs <= floorUp) {
        continue;
      }
      const e: DevEvent | null = parseBody(lineBody(line));
      if (e === null) {
        continue;
      }
      e.ts = bootWall + upMs;
      events.push(e);
    }

    if (events.length === 0) {
      if (maxUp > lastUp) {
        Preferences.setDevLogLastUp(maxUp);
      }
      return 0;
    }
    events.sort((a: DevEvent, b: DevEvent): number => a.ts - b.ts);

    /* ② 去重：同动作的 door/pwr 已经在近 10 秒内记过，就跳过随后的 job 行 */
    const kept: DevEvent[] = [];
    for (let i = 0; i < events.length; i++) {
      const e: DevEvent = events[i];
      if (e.kind === 'job' && DeviceLogSync.nearbyAction(kept, e)) {
        continue;
      }
      kept.push(e);
    }

    /* ③ 写台账（带一道"和上一条完全相同就跳过"的保险） */
    let lastDetail: string = '';
    let lastTs: number = 0;
    const tail: CmdLogEntry[] = CmdLogStore.recent(1);
    if (tail.length > 0) {
      lastDetail = tail[0].detail;
      lastTs = tail[0].ts;
    }
    let added: number = 0;
    for (let i = 0; i < kept.length; i++) {
      const e: DevEvent = kept[i];
      if (e.detail === lastDetail && Math.abs(e.ts - lastTs) <= 1500) {
        continue;                       /* 同一行被重复倒了，跳过 */
      }
      CmdLogStore.add({
        ts: e.ts,
        action: e.action,
        label: e.label,
        trigger: e.trigger,
        channel: '设备',
        ok: e.ok,
        detail: e.detail,
        costMs: 0,
      });
      added++;
      lastDetail = e.detail;
      lastTs = e.ts;
    }

    /* ★ 设备侧记录单独限量：真按天累积会把这个 500 条的台账挤满，
       把手机发起的控车记录挤出去。留最近 300 条设备动作足够复盘。 */
    if (added > 0) {
      CmdLogStore.trimChannel('设备', 300);
    }
    if (maxUp > lastUp) {
      Preferences.setDevLogLastUp(maxUp);
    }
    if (added > 0) {
      Logger.add('[台账] 设备日志新记 ' + String(added) + ' 条');
    }
    return added;
  }

  /** kept 里有没有「同动作的 door/pwr 且时间相近」——有就说明这条 job 是它的回声 */
  private static nearbyAction(kept: DevEvent[], e: DevEvent): boolean {
    for (let i = kept.length - 1; i >= 0; i--) {
      const p: DevEvent = kept[i];
      if (e.ts - p.ts > DEDUPE_MS) {
        break;                           // 已按时间正序，更早的不用看
      }
      if ((p.kind === 'door' || p.kind === 'pwr') && p.action === e.action) {
        return true;
      }
    }
    return false;
  }
}
