/*
 * ══════════════════════════════════════════════════════════════════════
 * Keys.ets —— 「钥匙」页：把扫码拿到的凭据写进 CarKeyLink（ESP32）
 * ──────────────────────────────────────────────────────────────────────
 * 为什么是原生页而不是 H5：
 *   · 这页要同时读本机扫码会话（ArkTS Preferences）和 BLE 设备状态；
 *   · 2.05L 那个「高级配置」页 12 项全是手机侧测距参数，去掉手机直连后
 *     全部作废 —— 与其在旁边再挂一个页签，不如整页换掉。
 *
 * 页面上的每个数字都来自设备（Q:status / Q:config），不是本地猜的。
 * ══════════════════════════════════════════════════════════════════════
 */
import { router } from '@kit.ArkUI';
import { DeviceLink, DeviceInfo, ScanSession, Provision, LogBuf, jsonStr, PhoneClient } from '../device/DeviceLink';
import { BleCtl } from '../device/BleCtl';
import { FirmwareUpdater, FirmwareFile } from '../device/FirmwareUpdater';
import { picker } from '@kit.CoreFileKit';
import { fileIo } from '@kit.CoreFileKit';
import { common } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { Preferences } from '../common/Preferences';
import { BleDaemon } from '../service/BleDaemon';

/** 页面构建标记：换包后操作记录第一行会打出来，用来确认装的到底是哪一版 */
const UI_BUILD: string = '2026-12-24d-unpaired';

/* ★ 深浅色双主题（2026-12-17）：原来这里是写死的深色常量，首页其它页（H5）
   跟随系统/手动主题切换时钥匙页永远是一块黑底。现在由 Index 把当前 dark
   状态传进来（@Prop dark），applyKeysPalette() 换整套令牌并触发重绘。
   深色保持原值不变；浅色对齐 Theme.ts 的 LIGHT 令牌。 */
let BG: string = '#0B1018';
let CARD: string = '#151C28';
let LINE: string = '#243044';
let FG: string = '#E6EDF7';
let DIM: string = '#8A94A6';
let ACCENT: string = '#4DA3FF';
let OK: string = '#3DDC84';
let WARN: string = '#FFB020';
let ERR: string = '#FF6B6B';
/** 主按钮（ACCENT 底）上的文字色 */
let ON_ACC: string = '#08111E';

function applyKeysPalette(dark: boolean): void {
  if (dark) {
    BG = '#0B1018';
    CARD = '#151C28';
    LINE = '#243044';
    FG = '#E6EDF7';
    DIM = '#8A94A6';
    ACCENT = '#4DA3FF';
    OK = '#3DDC84';
    WARN = '#FFB020';
    ERR = '#FF6B6B';
    ON_ACC = '#08111E';
  } else {
    BG = '#F0F3F8';
    CARD = '#FFFFFF';
    LINE = '#DCE3EE';
    FG = '#1A1F2E';
    DIM = '#5D6B82';
    ACCENT = '#1976D2';
    OK = '#00A055';
    WARN = '#E65100';
    ERR = '#D32F2F';
    ON_ACC = '#FFFFFF';
  }
}

/**
 * 地址脱敏：只留前两段和后两段，中间用 … 代替。
 * 例：AA:BB:CC:DD:EE:FF → AA:BB:…:EE:FF
 * ★ 2026-12-12（用户口径）：钥匙页里 3 个地址（扫码授权的车机地址、
 *   设备地址、车机地址）都按这个显示，中间隐藏。
 */
function maskMac(s: string): string {
  const t: string = s.trim().toUpperCase();
  if (t.length < 17) {
    return t;
  }
  return t.substring(0, 5) + ':…:' + t.substring(t.length - 5);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 一行「标签 : 值」。
 *
 * ★★★ 2026-12-12 关键修复：原来是 `@Builder kv(k, v)`，而 **ArkUI 的 @Builder
 *   参数是值类型、不参与状态刷新** —— 第一帧建出来的行会永远停在那一刻的值。
 *   真机现象就是：链路一直显示"未连接"、固件/堆一直是"—"，而日志里明明
 *   conn=1 ver=1.64。改成 @Component + @Prop 后，父组件重渲染时才会真正更新。
 * ══════════════════════════════════════════════════════════════════════ */
@Component
struct KV {
  /** 当前是否深色 —— 必须随父组件传下来，否则主题切换时这一行不会重绘 */
  @Prop dark: boolean = true;
  @Prop label: string = '';
  @Prop value: string = '';
  @Prop color: string = '';

  build() {
    Row() {
      Text(this.label).fontSize(14).fontColor(this.dark ? '#8A94A6' : '#5D6B82').layoutWeight(1)
      Text(this.value).fontSize(14)
        .fontColor(this.color.length > 0 ? this.color : (this.dark ? '#E6EDF7' : '#1A1F2E'))
    }
    .width('100%')
    .padding({ top: 5, bottom: 5 })
  }
}

@Component
export struct Keys {
  /** true = 作为首页底栏「蓝牙」页嵌入（不要自己的顶栏/返回键） */
  @Prop embedded: boolean = false;
  /** 嵌入时留给系统状态栏的高度 */
  @Prop padTop: number = 0;
  /** 嵌入时留给首页底栏的高度 */
  @Prop padBottom: number = 0;
  /** 当前是否深色：由 Index 的 dark 状态传入，跟随首页其它页的主题 */
  @Prop @Watch('onKeysDark') dark: boolean = true;

  @State logText: string = '';
  @State busy: boolean = false;

  // ── 扫码会话 ──
  @State sSummary: string = '读取中…';
  @State sFamily: string = '';
  @State sVin: string = '';
  @State sMac: string = '';
  @State sAuthAt: string = '';
  @State sUsable: boolean = false;

  // ── 设备 ──
  @State dConnected: boolean = false;
  /** 固件 2.2.15：当前控制链路是否加密/可信（老固件按 true 处理） */
  @State dLinkEnc: boolean = true;
  @State dLinkTrust: boolean = true;
  @State dAddr: string = '';
  @State dCarMac: string = '';
  /** ★ v1.93：缓存的车机地址（Q:config 的 carAddr），清除车辆信息后应同时为空 */
  @State dCarAddr: string = '';
  /** 固件里有没有 carAddr 这个键（< v1.93 没有 → 界面上不能显示成"已清空"） */
  @State dHasCarAddr: boolean = false;
  @State dPeerAddr: string = '';
  @State dStatusOk: boolean = false;
  @State dCfgOk: boolean = false;
  @State dOtaRun: string = '';
  @State dOtaNext: string = '';
  @State dMtu: number = 0;
  @State dVer: string = '';
  @State dChip: string = '';
  @State dHeap: string = '';
  @State dErr: string = '';
  @State dLegacy: boolean = false;
  @State dLegacyCred: boolean = false;
  @State dLegacyTail: string = '';
  @State dDkey: boolean = false;

  // ── 设备参数 ──
  @State leaveSec: number = 15;
  @State ustab: number = 2;
  @State txp: number = 7;
  @State lockActs: number = 1;
  @State lockOrder: number = 0;
  @State stepGapMs: number = 2000;
  @State unlockEn: boolean = true;
  @State lockEn: boolean = true;
  /** 车机长连接（固件 carKeep） */
  @State carKeep: boolean = true;
  /** v1.73：解锁后自动上电（主驾开门 / 踩刹车），只写进固件 */
  @State doorPwr: boolean = false;
  @State brakePwr: boolean = false;
  /** ★ 1.3.9：微动锁车下电功能总开关 */
  @State doorPreEn: boolean = false;
  /** ★ 1.3.8：已解锁时按门把手微动锁车前，先发熄火/关空调指令 */
  @State doorPreOff: boolean = false;

  // ── CAN 总线（★ 2026-12-14：只要收到任意 CAN 帧就算「已连接」）──
  @State canUp: boolean = false;
  /** v1.90：CAN 停掉的原因（err=启动失败错误码，storm=总线错误熔断次数） */
  @State canErr: number = 0;
  @State canStorm: boolean = false;
  @State canStormCnt: number = 0;
  /** 2.2.11：熔断后距下次自动重装的剩余秒数（固件 Q:canstat 的 retryIn，本地每秒递减） */
  @State canRetryIn: number = 0;
  private canRetryAt: number = 0;
  private retryTimer: number = -1;
  @State canRx: number = 0;
  /** `rxAny`：任意 ID 的帧数 —— 用户口径：有 CAN 信号就是连上了 */
  @State canAny: number = 0;
  @State canLockSeen: number = 0;
  @State canAgoMs: number = 0;
  /** v2.05：0x36E 电源状态（-1 未知 / 0 下电 / 1 通电未启动 / 2 已启动） */
  @State pwrSt: number = -1;
  @State pwrAgo: number = 0;
  /** ★ 2026-12-14：「车辆状态」行还要锁状态（Q:canstat 的 lockKnown / locked） */
  @State canLockKnown: boolean = false;
  @State canLocked: boolean = false;
  private canTimer: number = -1;

  // ── v1.94：已授权手机名单 ──
  @State pList: PhoneClient[] = [];
  /** 设备固件 < v1.94，不认 W:list（界面要提示"先升级固件"，而不是"名单是空的"） */
  @State pNoCmd: boolean = false;
  /** 正在改备注的那台（mac），空 = 没在编辑 */
  @State pEditMac: string = '';
  @State pEditName: string = '';
  /**
   * ★ 2026-12-13（用户：「做个配对开关，别每次都按 BOOT」）：
   * 配对窗口剩余秒数。-1 = 设备不支持（固件 < 2.0.2 没有 pairWin 字段，界面隐藏按钮）。
   */
  @State pPairWin: number = -1;
  private pairTimer: number = -1;
  private pairCheckTick: number = 0;
  private pairBaselinePaired: boolean = false;
  /** ★ 2026-12-13：手机侧「直连车机」的绑定地址（账户页「当前车机」就是它） */
  @State phoneCar: string = '';
  /** ★ 2026-12-13：手动指定车机地址的输入框 */
  @State macInput: string = '';
  /** ★ 2026-12-14：换车/单清工具是折叠的 —— 主区域只留「恢复出厂」一个按钮 */
  @State showClearAdv: boolean = false;

  // ── 固件升级（BLE OTA）──
  @State otaName: string = '';
  @State otaSize: number = 0;
  @State otaMd5: string = '';
  @State otaDone: number = 0;
  @State otaTotal: number = 0;
  @State otaRunning: boolean = false;
  @State otaMsg: string = '';
  private otaFile: FirmwareFile | null = null;

  private log: LogBuf = new LogBuf();

  aboutToAppear(): void {
    applyKeysPalette(this.dark);
    this.put('UI build ' + UI_BUILD);
    this.loadSession();
    this.phoneCar = Preferences.bleTargetMac();
    this.doRefreshDevice();
    this.startCanPoll();
    this.startRetryTick();
  }

  private onKeysDark(): void {
    applyKeysPalette(this.dark);
  }

  /** 根背景色：在 build 里读 this.dark，确保主题切换时整页重新渲染 */
  private keysBg(): string {
    return this.dark ? '#0B1018' : '#F0F3F8';
  }

  aboutToDisappear(): void {
    if (this.canTimer >= 0) {
      clearInterval(this.canTimer);
      this.canTimer = -1;
    }
    if (this.retryTimer >= 0) {
      clearInterval(this.retryTimer);
      this.retryTimer = -1;
    }
    this.stopPairTimer();
  }

  /** 2.2.11：熔断倒计时本地每秒递减（Q:canstat 仍按 5 秒轮询校准） */
  private startRetryTick(): void {
    if (this.retryTimer >= 0) {
      return;
    }
    this.retryTimer = setInterval(() => {
      if (!this.canUp && this.canStorm && this.canRetryAt > 0) {
        const left: number = Math.ceil((this.canRetryAt - Date.now()) / 1000);
        this.canRetryIn = left > 0 ? left : 0;
      }
    }, 1000);
  }

  /** CAN 统计轮询：5 秒一次。★ 2026-12-12：从 3 秒放宽到 5 秒，
      并且页面忙（正在刷新/写入）时跳过 —— 少和界面刷新抢同一条 GATT 通道。 */
  private startCanPoll(): void {
    if (this.canTimer >= 0) {
      return;
    }
    this.canTimer = setInterval(() => {
      this.pollCan();
    }, 5000);
  }

  private async pollCan(): Promise<void> {
    /* ★ 1.4.4：页面忙（读日志/OTA/刷新）时直接跳过本轮轮询，保留上一次的
       canUp / pwrSt，不要把 canUp 置 false —— 否则读日志/导出时 CAN 会被
       误显示成 down（导出日志头里也会写错）。 */
    if (this.busy) {
      return;
    }
    if (!DeviceLink.get().connected()) {
      this.canUp = false;
      return;
    }
    try {
      const js: string | null = await DeviceLink.get().cmd('Q:canstat');
      if (js !== null && js.length > 2) {
        this.canUp = jsonStr(js, 'up') === 'true';
        this.canRx = Number.parseInt(jsonStr(js, 'rx'), 10) || 0;
        /* ★ 2026-12-14：用户口径 —— 只要总线上有任意帧到达就算「已连接」，
           不再要求必须收到 0x299/0x407 这两条目标帧。 */
        this.canAny = Number.parseInt(jsonStr(js, 'rxAny'), 10) || 0;
        this.canLockSeen = Number.parseInt(jsonStr(js, 'lockSeen'), 10) || 0;
        this.canAgoMs = Number.parseInt(jsonStr(js, 'lockAgo'), 10) || 0;
        /* v2.05：0x36E 电源状态（老固件没有这几个键 → -1 = 未知） */
        const ps: string = jsonStr(js, 'pwrSt');
        this.pwrSt = ps.length > 0 ? (Number.parseInt(ps, 10)) : -1;
        this.pwrAgo = Number.parseInt(jsonStr(js, 'pwrAgo'), 10) || 0;
        /* ★ 2026-12-14：「车辆状态」行还要锁状态 */
        this.canLockKnown = jsonStr(js, 'lockKnown') === 'true';
        this.canLocked = jsonStr(js, 'locked') === 'true';
        /* v1.90：CAN 停掉时把原因也带出来（车上没串口，靠这个判断接线） */
        this.canErr = Number.parseInt(jsonStr(js, 'err'), 10) || 0;
        this.canStorm = jsonStr(js, 'storm') === 'true';
        this.canStormCnt = Number.parseInt(jsonStr(js, 'stormCnt'), 10) || 0;
        /* 2.2.11：熔断后下次自动重装倒计时（老固件没有 retryIn → 0，界面退回原文案） */
        const rinStr: string = jsonStr(js, 'retryIn');
        const rin: number = rinStr.length > 0 ? (Number.parseInt(rinStr, 10) || 0) : 0;
        if (!this.canUp && this.canStorm && rin > 0) {
          this.canRetryIn = rin;
          this.canRetryAt = Date.now() + rin * 1000;
        } else {
          this.canRetryIn = 0;
          this.canRetryAt = 0;
        }
      } else {
        this.canUp = false;
        this.canRetryIn = 0;
        this.canRetryAt = 0;
      }
    } catch (e) {
      this.canUp = false;
      this.canRetryIn = 0;
      this.canRetryAt = 0;
    }
  }

  /** v1.93：设备日志单独存一份，不要往 logText 里塞 ——
      `put()` 每次都把 logText 从缓冲重新赋值，追加的内容会被下一行覆盖掉。 */
  @State devLogText: string = '';

  /** v1.91：把设备里的环形日志读出来（Q:log，最多 200 行）。
      车上没有串口时，离开锁车链 / 门把手 / 上电这些设备侧动作只能靠它看。 */
  private async readDevLog(): Promise<void> {
    if (this.busy) {
      return;
    }
    /* ★ 2026-12-14（审查）：升级期间绝不能读日志 —— Q:log 要分几十片读，
       而且 MTU<100 时还会走 ensureOtaMtu() → dropClient()，直接把升级链路掐断。 */
    if (this.otaRunning) {
      this.put('升级中，先别读日志');
      return;
    }
    this.busy = true;
    this.put('读取设备日志…');
    try {
      /* ★ 2026-12-24：未配对恢复。原链路可能停在 connected=true / chr=null 的半死
         状态，waitReady 只会干等 40 秒然后报“特征未就绪”。现在先短等，未就绪就
         强制丢弃旧链路，按「系统已配对 → 扫描 CarKeyLink」重连一次再读。
         未加密链路也能读 Q:log（固件 2.2.15 起 H:pair/Q:log 均放行）。 */
      let ready: boolean = await BleCtl.get().waitReady(1200);
      if (!ready) {
        this.put('链路未就绪，正在重新搜索连接设备…');
        ready = await BleCtl.get().reconnectAndWait(15000);
      }
      if (!ready) {
        const b: BleCtl = BleCtl.get();
        this.put('✗ 控制特征未就绪 mtu=' + b.mtuValue().toString() +
          ' svc=' + (b.svcDump.length > 0 ? b.svcDump : '∅') +
          (b.discErr.length > 0 ? (' disc=' + b.discErr) : '') +
          ' err=' + b.lastErrText() + ' addr=' + b.addrText());
        this.busy = false;
        return;
      }
      const t: string | null = await DeviceLink.get().cmd('Q:log');
      if (t === null || t.length === 0) {
        this.put('✗ 设备无回应');
        this.busy = false;
        return;
      }
      const lines: string[] = t.split('\n');
      /* ★ 1.4.4：设备环形日志本来就是 200 行，原来只保留末 120 行会把
         CAN 风暴/重装、0x36E 最后一次变化等关键前因截掉。 */
      const keep: string[] = lines.length > 200 ? lines.slice(lines.length - 200) : lines;
      this.devLogText = keep.join('\n');
      this.put('✓ 已读设备日志（' + t.length + ' 字符，显示末 ' + keep.length + ' 行）');
    } catch (e) {
      this.put('✗ 读取异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** v1.93：把**已经读上来的**设备日志导成 txt —— 走系统保存面板，
      默认落在「下载」目录，文件名带固件版本 + 时间戳，方便回传。
      必须先点「读设备日志」，否则按钮是灰的。 */
  private async exportDevLog(): Promise<void> {
    if (this.busy) {
      return;
    }
    const t: string = this.devLogText;
    if (t.length === 0) {
      this.put('先点「读设备日志」');
      return;
    }
    this.busy = true;
    this.put('导出设备日志…');
    try {
      const d: Date = new Date();
      const p2 = (n: number): string => (n < 10 ? ('0' + n.toString()) : n.toString());
      const stamp: string = d.getFullYear().toString() + p2(d.getMonth() + 1) + p2(d.getDate()) +
        '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
      const fw: string = this.dVer.length > 0 ? this.dVer : 'unknown';
      const name: string = 'carkey-log-fw' + fw + '-' + stamp + '.txt';

      const ctx = getContext(this) as common.UIAbilityContext;
      const dp = new picker.DocumentViewPicker(ctx);
      const uris: string[] = await dp.save({ newFileNames: [name] });
      if (uris === null || uris.length === 0) {
        this.put('未选择保存位置，取消导出');
        this.busy = false;
        return;
      }
      const head: string = 'CarKey C3 设备日志\n' +
        '导出时间: ' + d.toLocaleString() + '\n' +
        '固件版本: ' + fw + '\n' +
        '设备地址: ' + maskMac(this.dAddr) + '\n' +
        '车机地址: ' + maskMac(this.dCarMac) + '\n' +
        '链路: ' + (this.dConnected ? ('已连接 MTU ' + this.dMtu.toString()) : '未连接') + '\n' +
        'CAN: ' + (this.canUp ? ('up rx=' + this.canRx.toString() + ' any=' + this.canAny.toString()) : 'down') + '\n' +
        '电源: ' + (!this.pwrFresh() ? '未知（无有效实时数据）' :
          (this.pwrSt === 2 ? '已启动' : (this.pwrSt === 1 ? '通电未启动' :
          (this.pwrSt === 0 ? '下电' : '未知')))) + '\n' +
        '----------------------------------------\n';
      const f = fileIo.openSync(uris[0],
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, head + t);
      } finally {
        fileIo.closeSync(f);
      }
      this.put('✓ 已导出 ' + name + '（' + (t.length + head.length) + ' 字符）');
    } catch (e) {
      this.put('✗ 导出失败：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 长连接开关 → 写进固件（P:carKeep），写完回读确认真的生效 */
  private async setCarKeep(on: boolean): Promise<void> {
    this.carKeep = on;
    this.put('车机长连接 → ' + (on ? '开' : '关'));
    try {
      const resp: string | null = await DeviceLink.get().push('carKeep=' + (on ? '1' : '0'));
      if (resp === null) {
        this.put('✗ 设备没有回应');
        return;
      }
      const d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      if (d.carKeep === on) {
        this.put('✓ 已生效（固件 carKeep=' + (on ? '1' : '0') + '）');
      } else {
        this.put('✗ 固件没接受（当前 carKeep=' + (d.carKeep ? '1' : '0') +
          '，需要 v1.65 以上固件）');
      }
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
  }

  private put(s: string): void {
    this.log.add(s);
    this.logText = this.log.text();
  }

  /** 1.4.1：发射功率滑块 0~7 档对应的实际 dBm 值（与固件 hidSetTxPower 映射一致） */
  private txpLevelText(lvl: number): string {
    const names: string[] = ['-12 dBm', '-9 dBm', '-6 dBm', '-3 dBm', '0 dBm', '+3 dBm', '+6 dBm', '+9 dBm'];
    const n: number = Math.max(0, Math.min(7, Math.round(lvl)));
    return n.toString() + ' 档（' + names[n] + '）';
  }

  private txpShortText(lvl: number): string {
    const names: string[] = ['-12', '-9', '-6', '-3', '0', '+3', '+6', '+9'];
    const n: number = Math.max(0, Math.min(7, Math.round(lvl)));
    return names[n];
  }

  /** 选一个 .bin 固件 → 读进内存 + 算 MD5（只为确认文件完好，刷写前会用同一个值校验） */
  private async pickFirmware(): Promise<void> {
    if (this.busy || this.otaRunning) {
      return;
    }
    this.busy = true;
    try {
      const ctx = getContext(this) as common.UIAbilityContext;
      const dp = new picker.DocumentViewPicker(ctx);
      const uris: string[] = await dp.select({ maxSelectNumber: 1 });
      if (uris === null || uris.length === 0) {
        this.put('未选择文件');
        this.busy = false;
        return;
      }
      this.put('读取固件…');
      const fw: FirmwareFile = await FirmwareUpdater.load(uris[0]);
      this.otaFile = fw;
      this.otaName = fw.name;
      this.otaSize = fw.size;
      this.otaMd5 = fw.md5;
      this.otaDone = 0;
      this.otaTotal = fw.size;
      this.otaMsg = '';
      this.put('已选固件：' + fw.summary());
    } catch (e) {
      this.put('✗ 读取失败：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 开始 OTA：写的是非运行槽，失败不影响当前固件 */
  private async startOta(): Promise<void> {
    if (this.busy || this.otaRunning) {
      return;
    }
    const fw: FirmwareFile | null = this.otaFile;
    if (fw === null) {
      this.put('✗ 先选一个 .bin 固件');
      return;
    }
    this.busy = true;
    try {
      if (!DeviceLink.get().connected()) {
        this.put('未连接，正在自动回连…');
        const ok: boolean = await DeviceLink.get().waitReady(8000);
        if (!ok) {
          this.put('✗ 回连失败，无法升级');
          this.busy = false;
          return;
        }
      }
    } finally {
      this.busy = false;
    }

    this.otaRunning = true;
    this.otaDone = 0;
    this.otaTotal = fw.size;
    this.otaMsg = '上传中…';
    if (this.canTimer >= 0) {          /* 升级期间别让 CAN 轮询抢通道 */
      clearInterval(this.canTimer);
      this.canTimer = -1;
    }
    this.put('开始升级：' + fw.summary());
    const t0: number = Date.now();
    const step: number = Math.max(1, Math.floor(fw.size / 100));
    try {
      const res: string = await FirmwareUpdater.flash(fw, BleCtl.get(),
        (done: number, total: number): void => {
          if (done >= total || done - this.otaDone >= step) {
            this.otaDone = done;
          }
        },
        (note: string): void => {
          this.put(note);
        });
      const sec: number = Math.round((Date.now() - t0) / 1000);
      if (res === 'OTA:OK') {
        this.otaDone = fw.size;
        this.otaMsg = '升级成功，设备重启中…';
        this.put('✓ 升级成功（' + sec + ' 秒），设备正在重启');
        /* ★ 2026-12-13：必须清缓存再读 —— 否则设备还没启动完、Q:status 读失败时，
           refresh() 会沿用重启前的状态，界面就显示成"成功了但版本还是旧的"。 */
        DeviceLink.get().forgetCache();
        await sleep(8000);
        this.put('设备应已重启，重新读取…');
        await this.doRefreshDevice(true);
        this.otaMsg = '✓ 升级成功 → 固件 ' + (this.dVer.length > 0 ? this.dVer : '?') +
          (this.dOtaRun.length > 0 ? ('（' + this.dOtaRun + ' → ' +
            (this.dOtaNext.length > 0 ? this.dOtaNext : '无') + '）') : '');
      } else {
        const why: string = this.otaFailText(res);
        this.otaMsg = '失败：' + why;
        this.put('✗ 升级失败（' + sec + ' 秒时）：' + res +
          (why !== res ? (' — ' + why) : ''));
      }
    } catch (e) {
      this.otaMsg = '失败：异常';
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.otaRunning = false;
    this.startCanPoll();
  }

  private async loadSession(): Promise<void> {
    const s: ScanSession = ScanSession.load();
    this.sSummary = s.summary();
    this.sUsable = s.usable();
    this.sFamily = s.family.length > 0 ? s.family : '未知';
    this.sVin = s.vin.length > 8 ? ('…' + s.vin.substring(s.vin.length - 8)) : (s.vin.length > 0 ? s.vin : '—');
    // ★ 2026-12-12：扫码会话里的车机 MAC 之前一直没显示，页面上"地址"只有设备自己那一个。
    this.sMac = s.mac.length >= 17 ? s.mac.toUpperCase() : (s.mac.length > 0 ? s.mac : '—');
    if (s.authAt > 0) {
      const d: Date = new Date(s.authAt);
      this.sAuthAt = d.getMonth() + 1 + '/' + d.getDate() + ' ' +
        d.toTimeString().substring(0, 5);
    } else {
      this.sAuthAt = '—';
    }
  }

  /**
   * 读一次设备状态并刷新卡片。
   *
   * ★ 2026-12-12 修：以前开头是 `if (this.busy) return;`，而"写入设备 / 写入参数"
   *   都是在 busy=true 里调它 ⇒ 写完那次刷新被自己挡住，卡片永远停在写入前的
   *   "还没写 / 固件 —"。现在写入路径传 force=true 强制刷新。
   */
  private async doRefreshDevice(force: boolean = false): Promise<void> {
    if (this.busy && !force) {
      return;
    }
    /* ★ 2026-12-14（审查）：升级期间刷新会插队抢 GATT 通道（3×Q:status + 3×Q:config），
       把 OTA 的对账挤到几十秒后；force 留给「升级结束后自己刷那一次」。 */
    if (this.otaRunning && !force) {
      this.put('升级中，先别刷新');
      return;
    }
    const prevBusy: boolean = this.busy;
    this.busy = true;
    this.put('读取设备状态…');
    try {
      /* ★ 2026-12-12：以前「刷新」只读状态，不建链 —— 用户手机系统蓝牙明明连着
         CarKeyLink，卡片却永远显示"未连接"（那条是系统 HID 链路，钥匙用的；
         这里要的是 App 自己那条 GATT 控制链路）。现在刷新会自动回连一次。 */
      if (!DeviceLink.get().connected()) {
        this.put('未连接，正在自动回连（3~8 秒）…');
        const ok: boolean = await DeviceLink.get().waitReady(6000);
        this.put(ok ? ('✓ 已回连 ' + BleCtl.get().addrText()) :
          ('✗ 回连失败：' + BleCtl.get().diagText()));
      }
      const d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      hilog.info(0x0C4B, 'Keys',
        'refresh build=%{public}s conn=%{public}d st=%{public}d cfg=%{public}d ver=%{public}s ' +
        'heap=%{public}s addr=%{public}s car=%{public}s peer=%{public}s err=%{public}s',
        UI_BUILD, d.connected ? 1 : 0, d.statusOk ? 1 : 0, d.cfgOk ? 1 : 0,
        d.ver.length > 0 ? d.ver : '-', d.heap.length > 0 ? d.heap : '-',
        d.addr.length > 0 ? d.addr : '-', d.carMac.length > 0 ? d.carMac : '-',
        d.peerAddr.length > 0 ? d.peerAddr : '-', d.err.length > 0 ? d.err : '-');
      // 一行把刷新结果全打出来：卡片和这行对不上时，以这行为准。
      this.put('刷新 conn=' + (d.connected ? 1 : 0) +
        ' st=' + (d.statusOk ? 1 : 0) + ' cfg=' + (d.cfgOk ? 1 : 0) +
        ' ver=' + (d.ver.length > 0 ? d.ver : '-') +
        ' heap=' + (d.heap.length > 0 ? d.heap : '-') +
        ' addr=' + (d.addr.length > 0 ? d.addr : '-') +
        ' car=' + (d.carMac.length > 0 ? d.carMac : '-') +
        ' caddr=' + (d.carAddr.length > 0 ? d.carAddr : '-') +
        ' peer=' + (d.peerAddr.length > 0 ? d.peerAddr : '-') +
        ' err=' + (d.err.length > 0 ? d.err : '-'));
      if (!d.connected) {
        this.put('设备未连接：' + (d.err.length > 0 ? d.err : '未扫描到 CarKeyLink'));
      } else {
        this.put('已连接 ' + d.addr + '  MTU=' + d.mtu.toString());
        this.put('固件 ' + d.ver + ' / ' + d.chip + ' / heap ' + d.heap);
        this.put('设备地址 ' + (d.addr.length > 0 ? d.addr : '-') +
          ' ／ 车机地址 ' + (d.carMac.length >= 17 ? d.carMac : '未写入') +
          (d.peerAddr.length >= 17 ? (' ／ 对端 ' + d.peerAddr) : ''));
      }
    } catch (e) {
      this.put('读取失败：' + JSON.stringify(e));
    }
    this.busy = prevBusy;
    /* ★ v1.94：刷新顺带把「已授权手机」名单读一次。失败不打扰 ——
       名单不是关键路径，连不上时列表给空表就够了。
       ★ 2026-12-14：**等它读完并打一行结果** —— 以前是 fire-and-forget，
       用户按「刷新」完全看不出名单有没有重读（这也是那张小「刷新」显得没用的原因）。 */
    if (DeviceLink.get().connected() && this.dLinkEnc && this.dLinkTrust) {
      await this.loadClients(true);
      this.put('已授权手机 ' + this.pList.length + ' 台' +
        (this.pNoCmd ? '（固件不支持 W:list，需要 v1.94+）' : ''));
    } else if (DeviceLink.get().connected()) {
      this.pList = [];
      this.pNoCmd = false;
      this.put('当前是未加密/未授权恢复链路：可打开配对、读日志；授权名单需配对后读取');
    } else {
      this.pList = [];
    }
  }

  private applyInfo(d: DeviceInfo): void {
    this.dConnected = d.connected;
    this.dLinkEnc = d.linkEnc;
    this.dLinkTrust = d.linkTrust;
    this.dAddr = d.addr;
    this.dCarMac = d.carMac;
    this.dCarAddr = d.carAddr;
    this.dHasCarAddr = d.hasCarAddr;
    this.dPeerAddr = d.peerAddr;
    this.dStatusOk = d.statusOk;
    this.dCfgOk = d.cfgOk;
    this.dOtaRun = d.otaRun;
    this.dOtaNext = d.otaNext;
    this.dMtu = d.mtu;
    this.dVer = d.ver;
    this.dChip = d.chip;
    this.dHeap = d.heap;
    this.dErr = d.err;
    this.dLegacy = d.legacy;
    this.dLegacyCred = d.legacyCred;
    this.dLegacyTail = d.legacyTail;
    this.dDkey = d.dkeySet;
    if (d.connected) {
      this.leaveSec = d.leaveSec;
      this.ustab = d.ustab;
      this.txp = d.txp;
      this.lockActs = d.lockActs;
      this.lockOrder = d.lockOrder;
      this.stepGapMs = d.stepGapMs;
      this.unlockEn = d.unlockEn;
      this.lockEn = d.lockEn;
      this.carKeep = d.carKeep;
    this.doorPwr = d.doorPwr;
    this.brakePwr = d.brakePwr;
    /* 1.4.0：自动上电两路改为二选一单选；设备旧配置若同时为开，先按单选只保留主驾开门 */
    if (this.doorPwr && this.brakePwr) {
      this.brakePwr = false;
    }
    this.doorPreEn = d.doorPreEn;
    this.doorPreOff = d.doorPreEn && d.doorPreOff;
    /* ★★★ 2026-12-14（用户：「打开配对后显示逻辑有问题」）：
       原来只把设备的秒数抄进 pPairWin、**不启动本地倒计时**。于是这几种情况
       界面就"坏了"：窗口是用 BOOT 开的、或从别的页面切回来（组件重建）、
       或另一台手机开的 —— 会显示「配对窗口开着 · 剩 60s」但数字永远不动，
       下次刷新又突然跳到 17s；而设备那边早就关了时，界面还在傻等。

       现在以**设备为准**：
         · 设备说还有 N 秒（>0）→ 抄下来并跑本地倒计时（每秒 -1）；
         · 设备说 0 / 没有窗口 → 立刻停表 + 归 0；
         · 设备不认这个字段（老固件，-1）→ 停表 + 隐藏整块。
       本地刚点开、还没刷新时（pairTimer 已在跑且本地值更小）不往回拉，避免跳变。 */
    if (d.pairWin < 0) {
      this.stopPairTimer();
      this.pPairWin = -1;
    } else if (d.pairWin > 0) {
      if (this.pairTimer < 0) {
        this.pPairWin = d.pairWin;
        this.startPairTimer();
      } else if (d.pairWin < this.pPairWin) {
        this.pPairWin = d.pairWin;      /* 设备说更少（窗口被别处关小/过了一阵）→ 同步 */
      }
    } else {
      this.stopPairTimer();
      this.pPairWin = 0;
    }
    }
  }

  /**
   * ★ 2026-12-14：「车辆状态」——把两个独立来源合成一句话
   *   锁状态：Q:canstat 的 lockKnown/locked（0x407，车机主动广播）
   *   上电状态：Q:canstat 的 pwrSt（0x36E，-1 未知 / 0 下电 / 1 通电未启动 / 2 已启动）
   * 优先级（同一时刻两件事都可能为真，按「更重要的那件事」说）：
   *   已上电 > 已锁车 > 已解锁 / 未上电 > 未上电 > 未获取
   * ★ 1.4.4：pwrSt 必须「新鲜」才认 —— 要求 CAN 在线且 pwrAgo ≤ 15s
   *   （和固件 2.2.12 的 PWR_STALE_MS 对齐）。车下电休眠/风暴重装漏帧时
   *   固件会输出 pwrSt=-1；老固件即使还缓存着 IG，这里也会因 pwrAgo 过大
   *   而忽略，退回锁状态显示「已锁车」，不再误报「已上电」。
   */
  private pwrFresh(): boolean {
    if (!this.canUp) {
      return false;
    }
    if (this.pwrSt !== 0 && this.pwrSt !== 1 && this.pwrSt !== 2) {
      return false;
    }
    return this.pwrAgo <= 15000;
  }

  private vehStateText(): string {
    if (this.pwrFresh() && (this.pwrSt === 1 || this.pwrSt === 2)) {
      return '已上电';
    }
    if (this.canLockKnown) {
      return this.canLocked ? '已锁车' : '已解锁 / 未上电';
    }
    if (this.pwrFresh() && this.pwrSt === 0) {
      return '未上电';
    }
    return '未获取';
  }

  private vehStateColor(): string {
    if (this.pwrFresh() && (this.pwrSt === 1 || this.pwrSt === 2)) {
      return OK;
    }
    if (this.canLockKnown) {
      return this.canLocked ? FG : WARN;
    }
    return DIM;
  }

  private async doConnect(): Promise<void> {
    if (this.busy) {
      return;
    }
    if (this.otaRunning) {
      this.put('升级中，先别重连（会把升级链路掐掉）');
      return;
    }
    this.busy = true;
    this.put('开始扫描 / 回连 CarKeyLink…（首次 3~8 秒）');
    /* ★ 2026-12-24：手动“连接设备”必须能强制丢掉半死链路（connected=true 但
       chr=null），以前只 waitReady 12 秒，坏链路永远不会被重置。 */
    const ok: boolean = BleCtl.get().isReady()
      ? true
      : await BleCtl.get().reconnectAndWait(12000);
    if (!ok) {
      const d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      this.put('✗ 连不上设备。诊断：' + BleCtl.get().diagText());
      this.put('  检查：① 设备已上电并在广播；② 手机蓝牙已开；③ 未配对也能连，配对丢失就点下面「打开配对」');
    } else {
      this.put('✓ 链路就绪');
      const d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      this.put('固件 ' + d.ver + ' / ' + d.chip + ' / heap ' + d.heap);
      this.put('设备地址 ' + (d.addr.length > 0 ? d.addr : '-') +
        ' ／ 车机地址 ' + (d.carMac.length >= 17 ? d.carMac : '未写入') +
        (d.peerAddr.length >= 17 ? (' ／ 对端 ' + d.peerAddr) : ''));
      if (!d.linkEnc) {
        this.put('当前是未加密恢复链路：可打开配对窗口、读设备日志；授权名单需配对后读取');
      }
    }
    this.busy = false;
    if (DeviceLink.get().connected() && this.dLinkEnc && this.dLinkTrust) {
      await this.loadClients(true);       // ★ v1.94：连上就把已授权手机名单拉一遍
    } else if (DeviceLink.get().connected() && (!this.dLinkEnc || !this.dLinkTrust)) {
      this.pList = [];
      this.pNoCmd = false;
    }
  }

  /** 一键：把扫码会话里的凭据按协议族拼成 P: 写进设备 */
  private async doPushFromSession(): Promise<void> {
    if (this.busy) {
      return;
    }
    const s: ScanSession = ScanSession.load();
    if (!s.usable()) {
      this.put('✗ 本机还没有扫码凭据。先回主页用比亚迪 App 扫一次码。');
      return;
    }
    this.busy = true;
    try {
      const ready: boolean = await DeviceLink.get().waitReady(12000);
      if (!ready) {
        this.put('✗ 设备未就绪，先点「连接设备」');
        this.busy = false;
        return;
      }
      let body: string = '';
      if (s.dk.length > 0) {
        body = Provision.dkBody(s.dk, s.keyNo, s.mac);
        this.put('协议族 = DK 新钥匙（dkey ' + s.dk.substring(0, 4) + '… / keyNo ' + s.keyNo + '）');
      } else {
        const hex: string = await Provision.pwd14(s.pwd);
        body = Provision.legacyBody(s.phone, hex, s.mac);
        this.put('协议族 = 老钥匙（pwd14 ' + hex.substring(0, 8) + '… / 手机号 ****' +
          s.phone.substring(s.phone.length - 4) + '）');
      }
      /* ★ 2026-12-17（用户：只点一次写入设备就达到能用的状态）：
         钥匙凭据（含 carMac + 缓存 caddr）和行为参数一次写全，
         默认解锁配置随写入一起落进设备，不用再单独点「写入参数」。 */
      body += '&' + Provision.paramsBody(this.leaveSec, this.ustab, this.txp,
        this.lockActs, this.lockOrder, this.stepGapMs, this.unlockEn, this.lockEn,
        this.doorPwr, this.brakePwr, this.doorPreEn, this.doorPreOff);
      this.put('默认解锁配置随钥匙一起写入（leave=' + this.leaveSec + 's / stab=' +
        this.ustab + 's / 解锁=' + (this.unlockEn ? '开' : '关') + ' / 锁车=' +
        (this.lockEn ? '开' : '关') + '）');
      this.put('发送 ' + body.length + ' 字节 → 4259C002…');
      const resp: string | null = await DeviceLink.get().push(body);
      if (resp === null) {
        this.put('✗ 设备没有回应（' + DeviceLink.get().connected() + ' / ' + this.dErr + '）');
        this.busy = false;
        return;
      }
      this.put('回执：' + resp.substring(0, 160));
      if (resp.indexOf('"ok":true') >= 0) {
        this.put('✓ 凭据已写入设备');
        await this.doRefreshDevice(true);
      } else {
        this.put('✗ 设备拒绝了配置');
      }
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 设备行为参数 */
  private async doSaveParams(): Promise<void> {
    if (this.busy) {
      return;
    }
    if (this.otaRunning) {
      this.put('升级中，先别写参数');
      return;
    }
    this.busy = true;
    try {
      const ready: boolean = await DeviceLink.get().waitReady(8000);
      if (!ready) {
        this.put('✗ 设备未就绪');
        this.busy = false;
        return;
      }
      const body: string = Provision.paramsBody(this.leaveSec, this.ustab, this.txp,
        this.lockActs, this.lockOrder, this.stepGapMs, this.unlockEn, this.lockEn,
        this.doorPwr, this.brakePwr, this.doorPreEn, this.doorPreOff);
      this.put('发送 ' + body.length + ' 字节 → 4259C002…');
      const resp: string | null = await DeviceLink.get().push(body);
      this.put(resp === null ? '✗ 无回应' : ('✓ 参数已保存：' + resp.substring(0, 80)));
      await this.doRefreshDevice(true);
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 让设备真的发一帧解锁（验证认证是否通过） */
  private async doTestUnlock(): Promise<void> {
    if (this.busy) {
      return;
    }
    if (this.otaRunning) {
      this.put('升级中，先别发控车指令');
      return;
    }
    this.busy = true;
    this.put('让设备执行一次解锁…（车在跟前再点，会真的开门）');
    try {
      const r: string | null = await DeviceLink.get().cmd('A:unlock');
      this.put(r === null ? '✗ 无回应' : ('回执：' + r.substring(0, 200)));
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /* ══════════════════════════════════════════════════════════════════════
   * 换车用的两个「清除」入口（2026-12-13）
   *
   * 为什么 App 必须自己会清：这套东西以前靠串口 `P:carMac=` 兜底，现在
   * 板上不插串口，换车时唯一能碰设备的就是这条 BLE 控制通道。
   *
   * 两个按钮职责严格分开，别合并：
   *   · 清除车辆信息 → 设备 NVS（这把钥匙 + 这辆车）
   *   · 清除扫码凭据 → 手机 Preferences（云端下发的那一份材料）
   * 两边各有一份材料，只清一边的话，另一边会在下次「写入设备」时把它带回来。
   * ══════════════════════════════════════════════════════════════════════ */

  /** 二次确认（破坏性操作统一走这里，默认落在「取消」上） */
  private confirmDanger(title: string, msg: string, onOk: () => void,
                        okLabel: string = '确定清除'): void {
    AlertDialog.show({
      title: title,
      message: msg,
      autoCancel: true,
      alignment: DialogAlignment.Center,
      primaryButton: {
        value: '取消',
        action: () => {
        }
      },
      secondaryButton: {
        value: okLabel,
        fontColor: ERR,
        action: () => {
          onOk();
        }
      }
    });
  }

  /**
   * ★ 2026-12-13：手动输入车机地址 → 写设备 carMac/caddr + 本机凭据 scan_mac。
   * 用于"设备扫到的那台不是目标车机"（例如同场还有另一台 BYD 车机/设备）。
   */
  private applyMacTap(): void {
    if (this.busy) {
      return;
    }
    const mac: string = DeviceLink.normMac(this.macInput);
    if (mac.length < 17) {
      this.put('地址格式不对：要写成 AA:BB:CC:DD:EE:FF（我只会接受标准 6 段格式）');
      return;
    }
    this.confirmDanger('把车机地址设为 ' + maskMac(mac) + '？',
      '会写两处：设备里的「车机地址 + 快速重连缓存」、本机扫码凭据里的车机地址。\n' +
        '**钥匙材料不动**。设完之后设备只认这个地址，不会再扫到别的车机。',
      () => {
        this.doUsePeerCar(mac);
      });
  }

  /**
   * ★ 2026-12-13：把**设备当前正连着的车机**设为设备认的车机（carMac + caddr）。
   * 用于"扫码给的是另一辆车的地址 / 换车后地址没更新"——设备连到对的车机时一键锁定它。
   */
  private usePeerCarTap(): void {
    if (this.busy) {
      return;
    }
    const peer: string = this.dPeerAddr;
    if (peer.length < 17) {
      /* ★ 2026-12-13：地址空的时候不要只提示「没连车机」——
         多半是刚打开页面 / 上一次刷新没读到，先刷一次再判断。 */
      this.put('还没读到车机地址，先刷新一次…');
      this.doRefreshDevice().then((): void => {
        const p2: string = this.dPeerAddr;
        if (p2.length < 17) {
          this.put('设备当前没连车机（Q:status 的 addr 为空）：让车通电、靠近一点，' +
            '点设备卡「刷新」看到「车机」有地址后再试');
        } else {
          this.usePeerCarTap();
        }
      });
      return;
    }
    this.confirmDanger('把车机地址设成 ' + maskMac(peer) + '？',
      '会同时改两处：\n' +
        '① 设备里的「车机地址 + 快速重连缓存」——设备从此只认这台车机；\n' +
        '② 本机扫码凭据里的车机地址——「扫码授权」和「CarKeyLink 设备」两张卡显示的就是它，' +
        '不改的话下次「写入设备」又会把旧地址推回设备。\n\n' +
        '**钥匙材料不受影响**，不用重新扫码。',
      () => {
        this.doUsePeerCar(peer);
      });
  }

  private async doUsePeerCar(peer: string): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      this.put('把车机地址设为 ' + peer + ' …');
      const ok: boolean = await DeviceLink.get().setCarAddr(peer);
      /* ★ 2026-12-13：手机侧的扫码凭据（`scan_mac`）也一起改 —— 扫码卡和
         CarKeyLink 卡显示的就是它；不改的话下次「写入设备」又把旧地址推回设备。 */
      let credOk: boolean = false;
      try {
        await ScanSession.setCarMac(peer);
        credOk = true;
      } catch (e2) {
        credOk = false;
      }
      if (ok) {
        this.put('✓ 设备车机地址已设为 ' + maskMac(peer) + (credOk ? '（本机凭据同步更新）' : '（本机凭据更新失败）'));
        this.put('现在点「试解锁」看能不能动');
      } else {
        this.put('✗ 设备侧设置失败（设备拒绝了）' + (credOk ? '；本机凭据已更新' : ''));
      }
      this.loadSession();
    } catch (e) {
      this.put('✗ 设置异常：' + JSON.stringify(e));
    }
    this.busy = false;
    this.doRefreshDevice();
  }

  /**
   * ★ 2026-12-13：只清设备里的车机地址（carMac + caddr），**钥匙保留**。
   * 用于「钥匙是好的，但设备连错了车机」（典型表现：试解锁 no-rand）。
   */
  private clearCarAddrTap(): void {
    if (this.busy) {
      return;
    }
    this.confirmDanger('清除设备里的车机地址？',
      '会清掉设备里的「车机地址 + 快速重连缓存」，让设备重新扫描找车机。\n\n' +
        '**钥匙材料（DK / 老钥匙）保留**，不用重新扫码。\n' +
        '清完之后：下一次解锁/锁车会先扫一遍附近车机（慢 1~3 秒）。',
      () => {
        this.doClearCarAddr();
      });
  }

  private async doClearCarAddr(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const ready: boolean = await DeviceLink.get().waitReady(8000);
      if (!ready) {
        this.put('✗ 设备未连接，先点「连接设备」');
        this.busy = false;
        return;
      }
      this.put('清除设备里的车机地址（钥匙保留）…');
      const ok: boolean = await DeviceLink.get().clearCarAddr();
      this.put(ok ? '✓ 车机地址已清空，设备会重新扫描找车' : '✗ 清除失败（设备拒绝了）');
      if (ok) {
        this.dCarAddr = '';
        this.dCarMac = '';
      }
    } catch (e) {
      this.put('✗ 清除异常：' + JSON.stringify(e));
    }
    this.busy = false;
    this.doRefreshDevice();
  }

  /**
   * ★ 2026-12-13：解绑**手机侧直连车机**的绑定（账户页「当前车机」那一项）。
   * 它跟设备里的车机地址是两套东西，以前的「清除车辆信息」清不到它。
   */
  private unbindPhoneCarTap(): void {
    if (this.busy) {
      return;
    }
    const cur: string = this.phoneCar.length >= 17 ? this.phoneCar : '';
    if (cur.length === 0) {
      this.put('手机侧本来就没有绑定的车机');
      return;
    }
    this.confirmDanger('解绑手机侧车机？',
      '会断开并解绑手机自己直连的车机：' + maskMac(cur) + '\n\n' +
        '这条通道现在已停用（控车走云端 + 车钥匙设备），解绑只影响账户页那一行的显示，' +
        '不会影响车钥匙设备的走近解锁 / 门把手微动 / 云端控车。',
      () => {
        this.doUnbindPhoneCar();
      });
  }

  private async doUnbindPhoneCar(): Promise<void> {
    try {
      await BleDaemon.unbind();
      await Preferences.setBleTargetName('');
      this.phoneCar = '';
      this.put('✓ 手机侧车机已解绑（账户页「当前车机」会变空）');
    } catch (e) {
      this.put('✗ 解绑失败：' + JSON.stringify(e));
    }
  }

  /**
   * ★ 2026-12-14（用户：「清除卡片太繁琐，一个按键 + 二次确认直接清 NVS」）：
   * 恢复出厂 —— 固件 `H:wipe`：清车辆密钥 / 车机地址 / 手机名单 / 信任 / 全部配对，
   * 然后设备自己重启（空白设备开机自动开 180 秒配对窗口）。
   */
  private wipeTap(): void {
    if (this.busy) {
      return;
    }
    if (this.otaRunning) {
      this.put('升级中，先别清设备');
      return;
    }
    if (!DeviceLink.get().connected()) {
      this.put('设备未连接，先点「连接设备」');
      return;
    }
    this.confirmDanger('恢复出厂：清空设备 NVS？',
      '会清除设备里的：\n' +
        '① 钥匙材料（dkey / 老钥匙密码 / 授权手机号）\n' +
        '② 车机地址 + 快速重连缓存\n' +
        '③ 已授权手机名单\n' +
        '④ 「我的手机」信任地址与密钥副本\n' +
        '⑤ 全部蓝牙配对（手机侧也会掉，要重新配）\n' +
        '⑥ 行为参数回默认（离开秒数 / 稳定时间 / 锁车动作 / 上电开关…）\n\n' +
        '清完设备会重启；之后是空白设备：开机自动开 180 秒配对窗口，' +
        '在手机系统蓝牙里重新配对 CarKeyLink 即可（然后重新扫码 + 写入设备）。\n' +
        '固件本身不动，不可撤销。',
      () => {
        this.doWipe();
      });
  }

  /**
   * ★ 2.2.9：手动重启设备（固件 H:reboot）。
   * 不需要已配对：未配对/未加密链路也能发（设备未连上时先自动扫描回连）。
   * 固件侧会拒绝：OTA / 配对窗口 / 控车或微动下电执行中 / 车辆上电行驶 /
   * 已有已授权手机加密在线时陌生连接 / 60 秒内重复请求。
   */
  private rebootTap(): void {
    if (this.busy) {
      return;
    }
    if (this.otaRunning) {
      this.put('升级中，不能重启设备');
      return;
    }
    this.confirmDanger('重启 CarKeyLink 设备？',
      '会断开当前蓝牙链路，约 3 秒后重新广播，配置和配对不会丢。\n\n' +
        '以下情况设备会拒绝：\n' +
        '· 正在 OTA 升级或配对窗口打开中\n' +
        '· 正在控车 / 微动锁车下电执行中\n' +
        '· 车辆处于上电或行驶状态\n' +
        '· 已有已授权手机加密在线（未配对连接发来的重启会被拒绝）\n' +
        '· 60 秒内已经重启过一次',
      () => {
        this.doReboot();
      }, '重启设备');
  }

  private rebootDenyText(r: string): string {
    if (r.indexOf('ERR:ota') >= 0) return '正在 OTA 升级';
    if (r.indexOf('ERR:pair') >= 0) return '配对窗口打开中';
    if (r.indexOf('ERR:busy') >= 0) return '控车动作或 BLE 任务执行中，稍后再试';
    if (r.indexOf('ERR:pwr') >= 0) return '车辆处于上电/行驶状态';
    if (r.indexOf('ERR:auth') >= 0) return '已有已授权手机加密在线，陌生连接不能重启';
    if (r.indexOf('ERR:rate') >= 0) return '60 秒内只能重启一次';
    return '设备拒绝（' + r + '）';
  }

  private async doReboot(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      if (!DeviceLink.get().connected()) {
        this.put('未连接，正在自动回连（3~8 秒）…');
        const ok: boolean = await DeviceLink.get().waitReady(12000);
        if (!ok) {
          this.put('✗ 连不上设备，无法发送重启：' + BleCtl.get().diagText());
          this.busy = false;
          return;
        }
      }
      this.put('正在发送重启命令…');
      const r: string | null = await DeviceLink.get().rebootDevice();
      if (r !== null && r.indexOf('ERR:') >= 0) {
        this.put('✗ 设备拒绝重启：' + this.rebootDenyText(r));
        this.busy = false;
        return;
      }
      if (r !== null && r.indexOf('"ok":true') < 0) {
        this.put('✗ 重启回包异常：' + r);
        this.busy = false;
        return;
      }
      const acked: boolean = (r !== null);
      if (!acked) {
        this.put('未收到回包（设备可能已重启或链路已断开），等待重新广播…');
      } else {
        this.put('✓ 设备已接受重启，约 3 秒后重新广播…');
      }
      DeviceLink.get().forgetCache();
      this.pPairWin = -1;
      await sleep(4500);
      await this.doRefreshDevice(true);
      if (DeviceLink.get().connected()) {
        this.put(acked ? '✓ 设备已重新上线' :
          '设备仍在线：未收到重启确认，可能命令未送达（稍后再点一次「重启设备」）');
      } else {
        this.put('设备尚未重新上线，稍等几秒再点「刷新」');
      }
    } catch (e) {
      this.put('✗ 重启异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  private async doWipe(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      this.put('正在清空设备（钥匙 / 车机 / 名单 / 配对）…');
      const ok: boolean = await DeviceLink.get().wipeDevice();
      if (!ok) {
        this.put('✗ 设备拒绝了（固件 < 2.0.8 不认这条命令，或链路不可信）');
        this.busy = false;
        return;
      }
      this.put('✓ 设备已收到，正在清空并重启（约 3 秒）…');
      this.dCarMac = '';
      this.dCarAddr = '';
      this.pList = [];
      this.pPairWin = -1;
      await sleep(4000);
      this.put('设备应已重启（空白设备，自动开 180 秒配对窗口）');
      this.put('现在去手机「设置 → 蓝牙」重新配对 CarKeyLink，配完点刷新');
      await this.doRefreshDevice(true);
    } catch (e) {
      this.put('✗ 清空异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  private clearCarTap(): void {
    if (this.busy) {
      return;
    }
    this.confirmDanger('清除车辆信息？',
      '会把设备里这辆车的东西全部清掉：DK 钥匙 / 老钥匙密码 / 授权手机号 / 车机地址 / 缓存的车机地址。\n\n' +
        '保留：手机配对与「我的手机」信任、锁车链与走近离开参数、固件本身。\n' +
        '清完之后：走近不会解锁、门把手微动没反应，直到重新扫码并「写入设备」。',
      () => {
        this.doClearCar();
      });
  }

  private clearCredTap(): void {
    if (this.busy) {
      return;
    }
    this.confirmDanger('清除扫码凭据？',
      '会清掉本机（手机）里扫码拿到的那一份：dk / 蓝牙密码 / 手机号 / 车架号 / 车机地址 / 云端会话。\n\n' +
        '清完之后：「写入设备」没有材料可写，云车况与云控车也要重新扫码才能恢复。\n' +
        '设备里已经写进去的钥匙不受影响 —— 要一起清就先点「清除车辆信息」。',
      () => {
        this.doClearCred();
      });
  }

  /** 清设备侧：一条 P: 把跟这辆车相关的键全写成空（固件把空值当"清空"） */
  private async doClearCar(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const ready: boolean = await DeviceLink.get().waitReady(8000);
      if (!ready) {
        this.put('✗ 设备未连接，先点「连接设备」');
        this.busy = false;
        return;
      }
      this.put('清除设备里的车辆信息…');
      const resp: string | null = await DeviceLink.get().push(Provision.clearCarBody());
      if (resp === null) {
        this.put('✗ 设备没有回应（链路在，但这次写没回执，重点一次）');
        this.busy = false;
        return;
      }
      this.put('回执：' + resp.substring(0, 120));
      const d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      const carEmpty: boolean = d.carMac.length < 17 && d.carAddr.length < 17;
      if (!d.dkeySet && !d.legacyCred && carEmpty) {
        this.put('✓ 已清干净：钥匙、车机地址、缓存地址都是空的');
        this.put('　下一步：回主页用官方 App 扫码 → 回这页「写入设备」');
      } else {
        this.put('⚠ 还有残留：dkey=' + (d.dkeySet ? '有' : '无') +
          ' 老钥匙=' + (d.legacyCred ? '有' : '无') +
          ' 车机地址=' + (d.carMac.length >= 17 ? maskMac(d.carMac) : '空') +
          ' 缓存地址=' + (d.carAddr.length >= 17 ? maskMac(d.carAddr) : '空'));
        if (d.carAddr.length >= 17) {
          this.put('　缓存地址清不掉说明固件 < v1.93，需要先升级固件');
        }
      }
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 清手机侧：scan_* 整组 + 授权角标（不清设备参数、不清车机绑定） */
  private async doClearCred(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      this.put('清除本机扫码凭据…');
      await ScanSession.clearAll();
      await this.loadSession();
      this.put('✓ 本机已没有任何可下发的钥匙材料');
      this.put('　云车况 / 云控车需要重新扫码授权才会恢复');
      if (this.dDkey || this.dLegacyCred) {
        this.put('　注意：设备里那份钥匙还在（上面「设备里的钥匙」仍显示已写入）');
      }
    } catch (e) {
      this.put('✗ 异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /* ══════════════════════════════════════════════════════════════════════
   * v1.94：已授权手机名单（读 W:list / 改备注 W:name / 单台删除 W:del）
   *
   * 谁能进这份名单：设备在一次「可信认证」之后自动登记（BOOT 窗口里配对上的
   * 那台手机也算）。所以用户不用手动添加 —— 配完回到这一页点「刷新」就能看到，
   * 再给它起个名字（老婆 / 备用机 / 老爸），下次一眼认得出。
   * ══════════════════════════════════════════════════════════════════════ */

  /**
   * ★ 2026-12-13（用户：「做个配对开关，让我不用每次都按 BOOT」）：
   * 一键开关设备上的「配对窗口」。
   *
   * 打开后 120 秒内，任何手机都能在系统蓝牙里配对 CarKeyLink（设备灯会闪）。
   * 谁能按这个按钮：**空白设备**（没绑过任何手机，第一次配就用它）/
   * 已经绑定的那台手机（可信链路）。别人连上来按不动 —— 固件会回 ERR:auth。
   */
  private async pairTap(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const b: BleCtl = BleCtl.get();
      /* ★ 2026-12-24：未配对恢复时按钮显示只要求 connected，可能 chr 还没发现。
         先短等 + 必要时强制重新扫描连接，避免直接打过去报一个笼统的“开窗失败”。 */
      if (!b.isReady()) {
        this.put('链路未就绪，正在重新搜索连接设备…');
        let ok: boolean = await b.waitReady(1500);
        if (!ok) {
          ok = await b.reconnectAndWait(15000);
        }
        const d: DeviceInfo = await DeviceLink.get().refresh();
        this.applyInfo(d);
        if (!ok) {
          this.put('✗ 开窗失败：控制特征未就绪 mtu=' + b.mtuValue().toString() +
            ' svc=' + (b.svcDump.length > 0 ? b.svcDump : '∅') +
            (b.discErr.length > 0 ? (' disc=' + b.discErr) : '') +
            ' err=' + b.lastErrText() + ' addr=' + b.addrText());
          return;
        }
      }
      if (this.pPairWin > 0) {
        const r0: string | null = await DeviceLink.get().pairWindowRaw(0);
        if (r0 !== null && jsonStr(r0, 'ok') === 'true') {
          this.stopPairTimer();
          this.pPairWin = 0;
          this.put('配对窗口已关闭');
        } else {
          this.put('✗ 关闭配对窗口失败：' +
            (r0 === null ? ('无回应 err=' + b.lastErrText()) : r0));
        }
        return;
      }
      let last: string = '';
      this.pairBaselinePaired = BleCtl.get().hasPairedTarget();
      for (let i = 0; i < 2; i++) {
        const r: string | null = await DeviceLink.get().pairWindowRaw(120);
        if (r !== null && jsonStr(r, 'ok') === 'true') {
          const sec: number = Number.parseInt(jsonStr(r, 'sec'), 10) || 120;
          if (sec > 0) {
            this.pPairWin = sec;
            this.startPairTimer();
            this.put('✓ 配对窗口已打开（' + sec + ' 秒，设备灯在闪）→ 去对方手机的「设置 → 蓝牙」配对 CarKeyLink');
            return;
          }
        }
        last = r === null ? ('无回应 err=' + b.lastErrText()) : r;
        await sleep(400);
      }
      if (last === 'ERR:busy') {
        this.put('✗ 开窗失败：设备判断已有已加密手机在线（ERR:busy）。如果确认没有别的手机，重启一次 ESP32 清掉旧链路再试');
      } else if (last === 'ERR:ota') {
        this.put('✗ 开窗失败：设备正在升级（ERR:ota）');
      } else if (last === 'ERR:auth') {
        this.put('✗ 开窗失败：设备拒绝鉴权（ERR:auth）');
      } else {
        this.put('✗ 开窗失败：' + (last.length > 0 ? last : ('无回应 err=' + b.lastErrText())));
      }
    } catch (e) {
      this.put('✗ 开窗异常：' + JSON.stringify(e));
    } finally {
      /* ★ 2026-12-24：所有提前 return 都必须把 busy 复位，否则开窗成功后
         整页按钮永久灰掉、点什么都没反应。 */
      this.busy = false;
    }
  }

  private startPairTimer(): void {
    this.stopPairTimer();
    this.pairCheckTick = 0;
    this.pairTimer = setInterval(() => {
      if (this.pPairWin > 0) {
        this.pPairWin = this.pPairWin - 1;
      }
      if (this.pPairWin <= 0) {
        this.pPairWin = 0;
        this.stopPairTimer();
        return;
      }
      /* 配对窗口开着时每 2 秒自动查一次：系统里配对成功后不用用户手点刷新，
         自动关窗、催固件把当前链路加密并刷新界面。 */
      this.pairCheckTick++;
      if (this.pairCheckTick >= 2) {
        this.pairCheckTick = 0;
        this.autoCheckAfterPair();
      }
    }, 1000);
  }

  /** 配对窗口期间自动检测配对结果；成功后关窗、催加密、刷新状态和授权名单。 */
  private async autoCheckAfterPair(): Promise<void> {
    if (this.busy || this.otaRunning || !this.dConnected || this.pPairWin <= 0) {
      return;
    }
    const b: BleCtl = BleCtl.get();
    if (!b.isReady()) {
      return;
    }
    this.busy = true;
    let success: boolean = false;
    let switched: boolean = false;
    try {
      let d: DeviceInfo = await DeviceLink.get().refresh();
      this.applyInfo(d);
      if (d.connected && d.linkEnc && d.linkTrust) {
        success = true;
      } else if (d.connected && !d.linkEnc &&
                 (d.phoneEncN > 0 || (!this.pairBaselinePaired && b.hasPairedTarget()))) {
        switched = true;
        this.put('检测到系统已配对成功，关闭配对窗口并切换到加密链路…');
        await DeviceLink.get().pairWindowRaw(0);
        this.stopPairTimer();
        this.pPairWin = 0;
        /* Q:config 在未加密链路会被固件丢弃，但丢弃前会清 recovery 并立刻催加密；
           配对窗口已关，固件下一拍就会用新 LTK 把当前链路加密。 */
        await b.request('Q:config');
        for (let i = 0; i < 8; i++) {
          await sleep(600);
          if (!b.isReady()) {
            await b.waitReady(3000);
          }
          if (!b.isConnected()) {
            continue;
          }
          d = await DeviceLink.get().refresh();
          this.applyInfo(d);
          if (d.linkEnc && d.linkTrust) {
            success = true;
            break;
          }
        }
      }
    } catch (e) {
      hilog.warn(0x0C4B, 'Keys', 'autoCheckAfterPair failed');
    }
    this.busy = false;
    if (success) {
      this.stopPairTimer();
      this.pPairWin = 0;
      if (!switched) {
        await DeviceLink.get().pairWindowRaw(0);
      }
      this.put('✓ 配对成功：已切换到加密可信链路，界面已刷新');
      await this.loadClients(true);
      this.put('已授权手机 ' + this.pList.length + ' 台');
    } else if (switched) {
      this.put('已关闭配对窗口，但控制链路还没加密；请点「刷新」或重新打开配对再试');
    }
  }

  private stopPairTimer(): void {
    if (this.pairTimer >= 0) {
      clearInterval(this.pairTimer);
      this.pairTimer = -1;
    }
  }

  /** 读名单。设备没连 → 空表；固件 < v1.94 不认 W:list → pNoCmd（界面要说清原因）。 */
  private async loadClients(force: boolean = false): Promise<void> {
    if (!DeviceLink.get().connected() || this.otaRunning ||
        !this.dLinkEnc || !this.dLinkTrust) {
      this.pList = [];
      this.pNoCmd = false;
      return;
    }
    if (this.busy && !force) {
      return;
    }
    try {
      const list: PhoneClient[] | null = await DeviceLink.get().clients();
      if (list === null) {
        this.pNoCmd = true;
        this.pList = [];
      } else {
        this.pNoCmd = false;
        this.pList = list;
      }
    } catch (e) {
      hilog.warn(0x0C4B, 'Keys', 'W:list 失败：%{public}s', (e as Error).message);
    }
  }

  private beginRename(it: PhoneClient): void {
    this.pEditMac = it.mac;
    this.pEditName = it.name;
  }

  private async saveName(mac: string): Promise<void> {
    const name: string = this.pEditName.trim();
    try {
      const ok: boolean = await DeviceLink.get().renameClient(mac, name);
      this.pEditMac = '';
      this.pEditName = '';
      if (ok) {
        this.put('✓ 备注已保存：' + (name.length > 0 ? name : '（已清空）'));
      } else {
        this.put('✗ 备注没保存成功（固件要 ≥ v1.94）');
      }
      await this.loadClients(true);
    } catch (e) {
      this.put('✗ 改备注异常：' + JSON.stringify(e));
    }
  }

  private delTap(it: PhoneClient): void {
    if (this.busy) {
      return;
    }
    let msg: string = '「' + it.display() + '」 ' + maskMac(it.mac) + '\n\n' +
      '会解绑它的蓝牙密钥并立刻断开。删掉之后它不再算「在场」，' +
      '不会再来触发解锁；要恢复必须重新在 BOOT 窗口里配对。';
    if (it.mine) {
      msg += '\n\n⚠ 它是「我的手机」：删掉后设备连信任地址一起清空，你自己也要重新配对。';
    }
    this.confirmDanger('删除这台手机？', msg, () => {
      this.doDel(it.mac);
    }, '确定删除');
  }

  private async doDel(mac: string): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const ok: boolean = await DeviceLink.get().delClient(mac);
      this.put(ok ? ('✓ 已删除 ' + maskMac(mac)) : '✗ 删除失败（固件要 ≥ v1.94）');
      if (ok) {
        this.put('　它已经不在场，走近不会再触发解锁');
      }
      await this.loadClients(true);
    } catch (e) {
      this.put('✗ 删除异常：' + JSON.stringify(e));
    }
    this.busy = false;
  }

  /** 把 OTA 的错误码翻成人话（真机上这些裸码没人看得懂，也分不清该重试还是该升级固件） */
  private otaFailText(r: string): string {
    /* ★ 2026-12-14（审查）：固件这些码带参数（`ERR:short1138624/1138624`、
       `ERR:mtu23`→`ERR:mtu17`、`ERR:write@245000:…`），严格相等匹配不上，
       界面就只显示裸码。改成前缀匹配。 */
    if (r.indexOf('ERR:short') === 0) {
      return '分片没写完（' + r + '）—— 重试即可（第二轮会自动改用带响应写）';
    }
    if (r.indexOf('ERR:mtu') === 0) {
      return 'MTU 太小（' + r + '），升级会慢到不可用 —— 先在钥匙页点一次「连接设备」重谈 MTU';
    }
    if (r.indexOf('ERR:write@') === 0) {
      return '分片写不进去（' + r + '）—— 链路在抖，重试；连续失败就换 USB 刷';
    }
    switch (r) {
      case 'ERR:idle':
        return '设备侧升级会话已作废（120 秒没收到分片）—— 传的过程中链路断了。当前固件没动，直接再点一次开始升级';
      case 'ERR:noresp':
        return 'E: 90 秒都没送达（链路一直没回来）—— 当前固件没动，直接重试';
      case 'ERR:linklost':
        return 'B: 之后链路 20 秒没回来，已主动放弃（写的是非运行槽，当前固件没动）';
      case 'ERR:md5':
        return 'MD5 校验不过（传输中丢了片）—— 重试即可';
      case 'ERR:busy':
        return '设备停在上一轮升级状态 —— 再点一次「开始升级」，会自动先中止再重来';
      case 'ERR:auth':
        return '这条链路没通过鉴权 —— 先在系统蓝牙里配对 CarKeyLink';
      case 'ERR:nopart':
        return '分区表没有第二个槽（固件 < v1.66，不支持 A/B 升级）';
      default:
        return r;
    }
  }

  @Builder
  cardTitle(t: string): void {
    Text(t)
      .fontSize(13)
      .fontColor(DIM)
      .margin({ bottom: 10 })
  }

  @Builder
  btn(label: string, primary: boolean, action: () => void, canTap: boolean = true): void {
    Button(label)
      .fontSize(14)
      .fontColor(primary ? ON_ACC : FG)
      .backgroundColor(primary ? ACCENT : LINE)
      .borderRadius(10)
      .height(38)
      .layoutWeight(1)
      /* ★ 2026-12-14（审查）：`busy` 在 OTA 期间是 false（升级是在后台 await 的），
         所以按钮全都能点 —— 刷新/读日志/重连都会抢通道甚至断链。这里统一按 otaRunning 关掉。 */
      .opacity((canTap && !this.busy && !this.otaRunning) ? 1 : 0.45)
      .enabled(!this.busy && !this.otaRunning && canTap)
      .onClick(() => {
        action();
      })
  }

  build() {
    Column() {
      // ── 顶栏（嵌入首页底栏时不要：那是独立页才需要的返回键）──
      if (!this.embedded) {
        Row() {
          Text('‹')
            .fontSize(30)
            .fontColor(FG)
            .width(44)
            .height(44)
            .textAlign(TextAlign.Center)
            .onClick(() => {
              router.back();
            })
          Text('车钥匙')
            .fontSize(19)
            .fontWeight(FontWeight.Medium)
            .fontColor(FG)
            .layoutWeight(1)
          Text(this.busy ? '处理中…' : (this.dConnected ? '已连接' : '未连接'))
            .fontSize(13)
            .fontColor(this.busy ? WARN : (this.dConnected ? OK : DIM))
        }
        .width('100%')
        .height(56)
        .padding({ left: 6, right: 18 })
      }

      Scroll() {
        Column({ space: 14 }) {
          // ── 1. 扫码会话 ──
          Column() {
            this.cardTitle('扫码授权（不用账号登录）')
            KV({ dark: this.dark, label: '凭据', value: this.sSummary, color: this.sUsable ? OK : WARN })
            KV({ dark: this.dark, label: '协议族', value: this.sFamily })
            KV({ dark: this.dark, label: '车架号', value: this.sVin })
            KV({ dark: this.dark, label: '车机地址', value: maskMac(this.sMac), color: this.sMac.length >= 17 ? FG : DIM })
            KV({ dark: this.dark, label: '授权时间', value: this.sAuthAt })
            Row({ space: 10 }) {
              if (!this.embedded) {
                this.btn('回主页扫码', false, () => {
                  router.back();
                })
              }
              this.btn('写入设备', true, () => {
                this.doPushFromSession();
              })
            }
            .margin({ top: 12 })
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)

          // ── 2. 设备 ──
          Column() {
            this.cardTitle('CarKeyLink 设备')
            KV({ dark: this.dark,
              label: '链路',
              value: this.dConnected ? ('已连接 · MTU ' + this.dMtu.toString()) :
                (this.dErr.length > 0 ? this.dErr : '未连接（点「刷新」会自动回连）'),
              color: this.dConnected ? OK : DIM
            })
            if (this.dAddr.length > 0) {
              KV({ dark: this.dark, label: '设备地址', value: maskMac(this.dAddr) })
            }
            // ★ 2026-12-12：车机地址（Q:config 的 carMac）之前解析了却没显示 ——
            //   设备卡里"地址"只有设备自己那一个，看不出它到底连哪台车。
            KV({ dark: this.dark,
              label: '车机地址',
              value: this.dCarMac.length >= 17 ? maskMac(this.dCarMac) : '未写入（固件自动扫车机）',
              color: this.dCarMac.length >= 17 ? FG : DIM
            })
            KV({ dark: this.dark,
              label: '固件',
              value: this.dVer.length > 0 ? this.dVer :
                (this.dConnected ? '读取失败（点刷新）' : '—'),
              color: this.dConnected ? (this.dVer.length > 0 ? FG : WARN) : DIM
            })
            KV({ dark: this.dark,
              label: '芯片 / 空闲堆',
              value: (this.dChip.length > 0 ? this.dChip : '—') + ' / ' +
                (this.dHeap.length > 0 ? this.dHeap : '—'),
              color: this.dConnected ? (this.dChip.length > 0 ? FG : WARN) : DIM
            })
            KV({ dark: this.dark,
              label: '设备里的钥匙',
              value: !this.dConnected ? '未连接' :
                (!this.dCfgOk ? '未读到配置（点刷新）' :
                  (this.dDkey ? 'DK 已写入' :
                    (this.dLegacyCred ? ('老钥匙已写入 · ****' + this.dLegacyTail) : '还没写'))),
              color: !this.dConnected ? DIM :
                ((this.dDkey || this.dLegacyCred) ? OK : WARN)
            })
            /* ★ 2026-12-12：CAN 总线状态 —— 只有真读到车机报文才显示「已连接」。
               数据来自 Q:canstat（rx 只统计 0x299/0x407 这两条车机帧）。
               用户口径：只显示「已连接」，不再显示收到多少帧。 */
            /* ★ 2026-12-14：CAN 连接判据按用户口径改成「收到任意 CAN 帧就算已连接」，
               不再要求必须收到 0x299/0x407（老码只认那两条目标帧，明明有总线数据却显示未连接）。 */
            KV({ dark: this.dark,
              label: 'CAN 总线',
              value: !this.dConnected ? '未连接' :
                (!this.canUp ?
                  (this.canStorm ? ('已熔断 ×' + this.canStormCnt.toString() +
                    (this.canRetryIn > 0 ? ('（下次在 ' + this.canRetryIn.toString() + ' 秒后尝试重装）') : '（即将重装）')) :
                    (this.canErr !== 0 ? ('启动失败 err=' + this.canErr.toString()) : '未启动')) :
                  (this.canAny > 0 ? '已连接' : '已连通，暂未收到 CAN 帧')),
              color: (!this.dConnected || !this.canUp) ? DIM :
                (this.canAny > 0 ? OK : WARN)
            })
            /* ★ 2026-12-14（用户：「车辆电源改为车辆状态，内容 已锁车 / 已解锁·未上电 / 已上电 / 未获取」）：
               一句话把**锁状态**（0x407，canstat 的 lockKnown/locked）和**上电状态**
               （0x36E，canstat 的 pwrSt）合起来说，数据来自 5 秒一次的轮询，比按刷新更及时。 */
            KV({ dark: this.dark,
              label: '车辆状态',
              value: !this.dConnected ? '—' : this.vehStateText(),
              color: !this.dConnected ? DIM : this.vehStateColor()
            })
            Row({ space: 10 }) {
              this.btn('连接设备', false, () => {
                this.doConnect();
              })
              this.btn('刷新', false, () => {
                this.doRefreshDevice(true);
              })
            }
            .margin({ top: 12 })
            Row({ space: 10 }) {
              this.btn('试解锁（真发一帧）', false, () => {
                this.doTestUnlock();
              })
              this.btn('重启设备', false, () => {
                this.rebootTap();
              })
            }
            .margin({ top: 10 })
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)

          // ── 2.5 已授权手机（v1.94）──
          Column() {
            /* ★ 2026-12-14（用户：「已授权手机卡里的刷新按了没反应，不行就删掉」）：
               那张小「刷新」只调 loadClients(true)，**成功也完全没有任何反馈**
               （名单没变时界面一像素不动），所以看起来是坏的。
               这里直接删掉 —— 上张卡「CarKeyLink 设备」的「刷新」本来就会顺带
               读一次名单（doRefreshDevice 末尾的 loadClients），现在还会打一行
               「已授权手机 N 台」，有反馈。 */
            this.cardTitle('已授权手机')

            Text('新手机在配对窗口里配对成功后会自动登记；最多 5 台，同时在线最多 3 台。')
              .fontSize(10.5)
              .fontColor(DIM)
              .width('100%')
              .margin({ bottom: 8 })

            /* ★ 2026-12-24：手机侧配对丢失后，App 连上的是未加密恢复链路；
               名单不可读，但配对开关和设备日志必须可用（固件 2.2.15 起放行）。 */
            if (this.dConnected && (!this.dLinkEnc || !this.dLinkTrust)) {
              Text('当前是未配对/未加密恢复链路：可以「打开配对」、读设备日志；授权名单需配对后查看。')
                .fontSize(10.5)
                .fontColor(WARN)
                .width('100%')
                .margin({ bottom: 8 })
            }

            /* ★ 2026-12-13（用户：「做个配对开关，不用每次都按 BOOT」）：
               固件 < 2.0.2 没有 pairWin 字段 → pPairWin = -1 → 这块整块不显示，
               不会出现"按了没反应"的按钮。
               ★ 2026-12-24：Q:status 临时失败（statusOk=false）也显示，让未配对
               恢复链路仍能尝试发送 H:pair（成功后 pairTap 会更新 pPairWin）。 */
            if (this.dConnected && (this.pPairWin >= 0 || !this.dStatusOk || !this.dLinkEnc || !this.dLinkTrust)) {
              Column({ space: 6 }) {
                Row({ space: 10 }) {
                  Text(this.pPairWin > 0
                    ? ('配对窗口开着 · 剩 ' + this.pPairWin + 's')
                    : ((!this.dLinkEnc || !this.dLinkTrust)
                      ? '未配对恢复 · 配对开关'
                      : (this.pPairWin < 0 ? '未配对恢复 · 配对开关' : '配对新手机')))
                    .fontSize(12)
                    .fontColor(this.pPairWin > 0 ? OK : FG)
                    .layoutWeight(1)
                  /* ★★★ 2026-12-14（用户：「点了打开配对，按钮名字不会变；退后台再进才变，
                     而且点了关闭窗口名字又不变」）：
                     **动态文字不能走 @Builder 的参数** —— 本文件 62 行那条注释就是同一个坑：
                     @Builder 的参数是值类型、不参与状态刷新，第一帧算出来的文字会一直停在那里。
                     所以这里直接内联 Button，让它读 this.pPairWin —— 状态一变就重新渲染。
                     （「重置后台再进才变」正是因为组件重建、Builder 用新值重算了一次。） */
                  Button(this.pPairWin > 0 ? '关闭窗口' : '打开配对')
                    .fontSize(14)
                    .fontColor(this.pPairWin > 0 ? FG : ON_ACC)
                    .backgroundColor(this.pPairWin > 0 ? LINE : ACCENT)
                    .borderRadius(10)
                    .height(38)
                    .layoutWeight(1)
                    .opacity((!this.busy && !this.otaRunning) ? 1 : 0.45)
                    .enabled(!this.busy && !this.otaRunning)
                    .onClick(() => {
                      this.pairTap();
                    })
                }
                .width('100%')

                Text(this.pPairWin > 0
                  ? '现在去对方手机的「设置 → 蓝牙」配对 CarKeyLink（设备灯在闪）；配完点上面「CarKeyLink 设备」卡的「刷新」，日志里会显示名单几台。'
                  : (((!this.dLinkEnc || !this.dLinkTrust) || this.pPairWin < 0)
                    ? '手机丢了配对也能用：点「打开配对」，2 分钟内在系统蓝牙里重新配对 CarKeyLink，不用拆壳按 BOOT。'
                    : (this.pList.length === 0
                      ? '空白设备用这个按钮开窗口：2 分钟内在对方手机上配对 CarKeyLink 即可，不用按设备上的 BOOT。'
                      : '打开后 2 分钟内，对方的手机可在系统蓝牙里配对 CarKeyLink；窗口一关就配不上了。')))
                  .fontSize(10)
                  .fontColor(DIM)
                  .width('100%')
              }
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor(LINE)
              .margin({ bottom: 10 })
            }

            if (!this.dConnected) {
              Text('设备未连接：先点下面「搜索并连接设备」（未配对也会走未加密链路搜索），连上后就能开配对窗口和读日志。')
                .fontSize(11)
                .fontColor(WARN)
                .width('100%')
              Row({ space: 10 }) {
                this.btn('搜索并连接设备', true, () => {
                  this.doConnect();
                })
              }
              .width('100%')
              .margin({ top: 8 })
            } else if (this.pNoCmd) {
              Text('当前固件 ' + (this.dVer.length > 0 ? this.dVer : '?') +
                ' 还没有名单功能（需要 v1.94 以上）：先用下面「固件升级」刷一次，再来这里看。')
                .fontSize(11)
                .fontColor(WARN)
                .width('100%')
            } else if (this.pList.length === 0) {
              Text('名单是空的。给家人配手机：点上面「打开配对」（或按一下设备上的 BOOT，灯开始闪），' +
                '在对方手机的「设置 → 蓝牙」里配对 CarKeyLink，配完点上面「CarKeyLink 设备」卡的「刷新」。')
                .fontSize(11)
                .fontColor(DIM)
                .width('100%')
            } else {
              /* ★★★ 2026-12-14（用户：「备注改了没用，显示保存成功但还是未命名」）：
                 keyGenerator 原来只给 `it.mac` —— 备注改了而 MAC 没变，
                 ArkUI 就认为「还是同一个 item」，**复用旧节点、不再执行这一行的 build**，
                 于是名字永远停在「未命名」；同理「在线/离线、我的手机」这些状态也会僵住。
                 现在把这一行**显示出来的所有字段**都塞进 key：任一变化就重建这一行。
                 （PhoneClient 是普通类、不是 @Observed，靠 key 变更是最稳的写法。） */
              ForEach(this.pList, (it: PhoneClient) => {
                Column() {
                  Row({ space: 8 }) {
                    Column({ space: 2 }) {
                      Text(it.display())
                        .fontSize(14)
                        .fontColor(FG)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                      Text(maskMac(it.mac) + (it.name.length > 0 ? (' · ' + it.hint()) : ''))
                        .fontSize(10)
                        .fontColor(DIM)
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)

                    Text(it.stateText())
                      .fontSize(10)
                      .fontColor(!it.online ? DIM : (it.trusted ? OK : WARN))
                  }
                  .width('100%')

                  if (this.pEditMac === it.mac) {
                    Row({ space: 8 }) {
                      TextInput({ text: this.pEditName, placeholder: '最多 8 个字：老婆 / 老爸 / 备用机' })
                        .fontSize(13)
                        .height(38)
                        .layoutWeight(1)
                        .onChange((v: string) => {
                          this.pEditName = v;
                        })
                      this.btn('保存', true, () => {
                        this.saveName(it.mac);
                      })
                      this.btn('取消', false, () => {
                        this.pEditMac = '';
                        this.pEditName = '';
                      })
                    }
                    .margin({ top: 8 })
                  } else {
                    Row({ space: 10 }) {
                      this.btn('改备注', false, () => {
                        this.beginRename(it);
                      })
                      this.btn('删除', false, () => {
                        this.delTap(it);
                      })
                    }
                    .margin({ top: 8 })
                  }
                }
                .width('100%')
                .padding({ top: 8, bottom: 8 })
                .border({ width: { bottom: 1 }, color: LINE })
              }, (it: PhoneClient) => it.mac + '|' + it.name + '|' +
                (it.online ? '1' : '0') + (it.trusted ? '1' : '0') +
                (it.mine ? '1' : '0'))
            }

            Text('删除 = 解绑它的蓝牙密钥并断开：之后它不再算「在场」，要恢复得重新在窗口期配对。')
              .fontSize(10)
              .fontColor(DIM)
              .width('100%')
              .margin({ top: 6 })
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)
          .alignItems(HorizontalAlign.Start)

          // ── 3. 固件升级（BLE OTA，写非运行槽）──
          Column() {
            this.cardTitle('固件升级（BLE OTA）')
            KV({ dark: this.dark,
              label: '分区槽',
              value: !this.dConnected ? '未连接' :
                (this.dOtaNext.length > 0 ? (this.dOtaRun + ' → ' + this.dOtaNext) :
                  (this.dOtaRun.length > 0 ? (this.dOtaRun + ' → 无（固件不支持 A/B）') : '—')),
              color: (this.dConnected && this.dOtaNext.length > 0) ? FG : DIM
            })
            if (this.otaName.length > 0) {
              KV({ dark: this.dark, label: '已选文件', value: this.otaName })
              KV({ dark: this.dark,
                label: '大小 / MD5',
                value: FirmwareFile.mb(this.otaSize) + ' MB / ' + this.otaMd5.substring(0, 8) + '…'
              })
            }
            if (this.otaRunning) {
              Progress({ value: this.otaDone, total: this.otaTotal, type: ProgressType.Linear })
                .width('100%')
                .margin({ top: 12 })
              Text(this.otaMsg + '  ' +
                (this.otaTotal > 0 ? Math.floor(this.otaDone * 100 / this.otaTotal) : 0) + '%')
                .fontSize(12)
                .fontColor(DIM)
                .margin({ top: 6 })
            } else if (this.otaMsg.length > 0) {
              Text(this.otaMsg)
                .fontSize(12)
                .fontColor(this.otaMsg.indexOf('失败') >= 0 ? ERR : OK)
                .margin({ top: 6 })
            }
            Row({ space: 10 }) {
              this.btn('选择固件 .bin', false, () => {
                this.pickFirmware();
              })
              /* ★ 2026-12-14：同上 —— 「升级中…」也是动态文字，@Builder 传值不会刷新，内联。 */
              Button(this.otaRunning ? '升级中…' : '开始升级')
                .fontSize(14)
                .fontColor(ON_ACC)
                .backgroundColor(ACCENT)
                .borderRadius(10)
                .height(38)
                .layoutWeight(1)
                .opacity((!this.busy && !this.otaRunning) ? 1 : 0.45)
                .enabled(!this.busy && !this.otaRunning)
                .onClick(() => {
                  this.startOta();
                })
            }
            .margin({ top: 12 })

            /* ★ 2026-12-13：提速改成"固件无条件请求快参数 + App 自动选写类型"，
               界面上不再有开关。App 先探一帧无响应写：设备收了就用它（快），
               不收或丢了就本轮退回带响应写（稳），全程自动。 */
            Text('升级会独占蓝牙、暂停走近/离开判定；写的是非运行槽，失败不影响当前固件。')
              .fontSize(10.5)
              .fontColor(DIM)
              .margin({ top: 8 })
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)

          // ── 4. 设备参数 ──
          Column() {
            this.cardTitle('设备行为（写进固件，越走近越省事）')

            /* ── ① 靠近 / 离开（触发判定）── */
            Text('靠近 / 离开')
              .fontSize(11)
              .fontColor(ACCENT)
              .margin({ bottom: 6 })
            Row() {
              Text('走近自动解锁').fontSize(14).fontColor(FG).layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: this.unlockEn })
                .onChange((on: boolean) => {
                  this.unlockEn = on;
                })
            }
            Row() {
              Text('离开自动锁车').fontSize(14).fontColor(FG).layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: this.lockEn })
                .onChange((on: boolean) => {
                  this.lockEn = on;
                })
            }
            .padding({ top: 4 })
            Row() {
              Text('链路稳定多久算"到了"').fontSize(14).fontColor(DIM).layoutWeight(1)
              Text(this.ustab.toString() + ' 秒').fontSize(14).fontColor(FG)
            }
            .padding({ top: 8 })
            Slider({ value: this.ustab, min: 0, max: 10, step: 1 })
              .onChange((v: number) => {
                this.ustab = Math.round(v);
              })
            Row() {
              Text('离开多久锁车').fontSize(14).fontColor(DIM).layoutWeight(1)
              Text(this.leaveSec.toString() + ' 秒').fontSize(14).fontColor(FG)
            }
            .padding({ top: 4 })
            Slider({ value: this.leaveSec, min: 0, max: 20, step: 1 })
              .onChange((v: number) => {
                this.leaveSec = Math.round(v);
              })
            Divider().strokeWidth(1).color(LINE).margin({ top: 10, bottom: 10 })

            /* ── ② 锁车链（动作）── */
            Text('锁车链（离开时按顺序执行）')
              .fontSize(11)
              .fontColor(ACCENT)
              .margin({ bottom: 6 })
            Row() {
              Text('锁车时熄火').fontSize(14).fontColor(FG).layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: (this.lockActs & 2) !== 0 })
                .onChange((on: boolean) => {
                  this.lockActs = on ? (this.lockActs | 2) : (this.lockActs & 0x0D);
                })
            }
            Row() {
              Text('锁车时升窗').fontSize(14).fontColor(FG).layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: (this.lockActs & 8) !== 0 })
                .onChange((on: boolean) => {
                  this.lockActs = on ? (this.lockActs | 8) : (this.lockActs & 0x07);
                  this.put(on ? '锁车链：锁车后追加关车窗（0x0C）' : '锁车链：不关车窗');
                })
            }
            .padding({ top: 4 })
            /* ★ 实测：这台车在上电状态下会拒锁，必须先下电再锁车。 */
            Row({ space: 6 }) {
              Column({ space: 2 }) {
                Text('先熄火/下电，再锁车').fontSize(14).fontColor(FG)
                Text('这台车在上电时拒锁，实测要开这个才能锁上').fontSize(10.5).fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              Toggle({ type: ToggleType.Switch, isOn: this.lockOrder === 1 })
                .onChange((on: boolean) => {
                  this.lockOrder = on ? 1 : 0;
                  this.put(on ? '锁车链顺序：先下电再锁车' :
                    '锁车链顺序：先锁车再下电');
                })
            }
            .padding({ top: 8 })
            Row() {
              Text('动作链间隔').fontSize(14).fontColor(DIM).layoutWeight(1)
              Text((this.stepGapMs / 1000).toFixed(1) + ' 秒').fontSize(14).fontColor(FG)
            }
            .padding({ top: 8 })
            Slider({ value: this.stepGapMs, min: 1500, max: 10000, step: 100 })
              .onChange((v: number) => {
                this.stepGapMs = Math.round(v);
              })
            Row({ space: 6 }) {
              Column({ space: 2 }) {
                Text('微动锁车下电').fontSize(14).fontColor(FG)
                Text('总开关：开启后才会执行微动锁车下电；关闭时子开关自动关闭').fontSize(10.5).fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              Toggle({ type: ToggleType.Switch, isOn: this.doorPreEn })
                .onChange((on: boolean) => {
                  this.doorPreEn = on;
                  if (!on) this.doorPreOff = false;
                  this.put(on ? '微动锁车下电功能：开' : '微动锁车下电功能：关（子开关已关闭）');
                })
            }
            .padding({ top: 8 })
            Row({ space: 6 }) {
              Column({ space: 2 }) {
                Text('按微动锁车前先熄火/关空调').fontSize(14).fontColor(this.doorPreEn ? FG : DIM)
                Text(this.doorPreEn
                  ? '已解锁时按门把手微动锁车前，先发熄火(0x09)，老钥匙车发关空调(0x08)，等动作链间隔再锁车'
                  : '请先打开「微动锁车下电」总开关').fontSize(10.5).fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              Toggle({ type: ToggleType.Switch, isOn: this.doorPreEn && this.doorPreOff })
                .enabled(this.doorPreEn)
                .opacity(this.doorPreEn ? 1 : 0.4)
                .onChange((on: boolean) => {
                  if (!this.doorPreEn) return;
                  this.doorPreOff = on;
                  this.put(on ? '微动锁车前先熄火/关空调：开' : '微动锁车前先熄火/关空调：关');
                })
            }
            .padding({ top: 8 })
            Divider().strokeWidth(1).color(LINE).margin({ top: 10, bottom: 10 })

            /* ── ③ 解锁后自动上电（两路二选一单选）── */
            Text('解锁后自动上电（单选）')
              .fontSize(11)
              .fontColor(ACCENT)
              .margin({ bottom: 6 })
            Text('主驾开门上电 / 踩刹车上电只能选一个；再点一次已选项可关闭自动上电')
              .fontSize(10.5)
              .fontColor(DIM)
              .width('100%')
              .margin({ bottom: 4 })
            Row({ space: 6 }) {
              Text(this.doorPwr ? '●' : '○')
                .fontSize(18)
                .fontColor(this.doorPwr ? ACCENT : DIM)
                .width(24)
              Column({ space: 2 }) {
                Text('主驾开门上电').fontSize(14).fontColor(this.doorPwr ? FG : DIM)
                Text('拉开主驾门 → 发上电指令（0x4FE）').fontSize(10.5).fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width('100%')
            .padding({ top: 8, bottom: 4 })
            .opacity(this.busy ? 0.5 : 1)
            .onClick(() => {
              if (this.busy) return;
              if (this.doorPwr) {
                this.doorPwr = false;
                this.put('主驾开门上电：关');
              } else {
                this.doorPwr = true;
                this.brakePwr = false;
                this.put('主驾开门上电：开（踩刹车上电已关闭）');
              }
            })
            Row({ space: 6 }) {
              Text(this.brakePwr ? '●' : '○')
                .fontSize(18)
                .fontColor(this.brakePwr ? ACCENT : DIM)
                .width(24)
              Column({ space: 2 }) {
                Text('踩刹车上电').fontSize(14).fontColor(this.brakePwr ? FG : DIM)
                Text('踩下刹车 → 发上电指令（0x342 深度 ≥ 8%）').fontSize(10.5).fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width('100%')
            .padding({ top: 4, bottom: 2 })
            .opacity(this.busy ? 0.5 : 1)
            .onClick(() => {
              if (this.busy) return;
              if (this.brakePwr) {
                this.brakePwr = false;
                this.put('踩刹车上电：关');
              } else {
                this.brakePwr = true;
                this.doorPwr = false;
                this.put('踩刹车上电：开（主驾开门上电已关闭）');
              }
            })
            Divider().strokeWidth(1).color(LINE).margin({ top: 10, bottom: 10 })

            /* ── ④ 链路与功率 ── */
            Text('链路与功率')
              .fontSize(11)
              .fontColor(ACCENT)
              .margin({ bottom: 6 })
            Row() {
              Column({ space: 2 }) {
                Text('车机长连接').fontSize(14).fontColor(FG)
                Text('开着：链路常驻，门把手微动约 0.4s 响应；关掉：每条指令重新建链（约 2s），更省电')
                  .fontSize(10.5)
                  .fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              Toggle({ type: ToggleType.Switch, isOn: this.carKeep })
                .enabled(!this.busy)
                .onChange((on: boolean) => {
                  this.setCarKeep(on);
                })
            }
            .padding({ top: 2, bottom: 4 })
            Row() {
              Column({ space: 2 }) {
                Text('发射功率（唯一的距离旋钮）').fontSize(14).fontColor(FG)
                Text('档位越高发射越强；单位 dBm，数值越大信号越强、越费电')
                  .fontSize(10.5)
                  .fontColor(DIM)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              Text(this.txpLevelText(this.txp)).fontSize(14).fontColor(ACCENT)
            }
            .padding({ top: 4 })
            Slider({ value: this.txp, min: 0, max: 7, step: 1 })
              .onChange((v: number) => {
                this.txp = Math.round(v);
              })
            Row() {
              Text('0档 ' + this.txpShortText(0)).fontSize(9).fontColor(this.txp === 0 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('1档 ' + this.txpShortText(1)).fontSize(9).fontColor(this.txp === 1 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('2档 ' + this.txpShortText(2)).fontSize(9).fontColor(this.txp === 2 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('3档 ' + this.txpShortText(3)).fontSize(9).fontColor(this.txp === 3 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('4档 ' + this.txpShortText(4)).fontSize(9).fontColor(this.txp === 4 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('5档 ' + this.txpShortText(5)).fontSize(9).fontColor(this.txp === 5 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('6档 ' + this.txpShortText(6)).fontSize(9).fontColor(this.txp === 6 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
              Text('7档 ' + this.txpShortText(7)).fontSize(9).fontColor(this.txp === 7 ? ACCENT : DIM).layoutWeight(1).textAlign(TextAlign.Center)
            }
            .width('100%')
            .margin({ top: -2 })
            Text('功率挡位（dBm）：0档 -12 / 1档 -9 / 2档 -6 / 3档 -3 / 4档 0 / 5档 +3 / 6档 +6 / 7档 +9')
              .fontSize(9.5)
              .fontColor(DIM)
              .width('100%')
              .margin({ top: 2 })
            Row({ space: 6 }) {
              Text('⚠').fontSize(12).fontColor(WARN)
              Text('以上任何开关或滑块改动后，都必须点击「保存到设备」才会写入设备并生效；直接退出不会保存。')
                .fontSize(11)
                .fontColor(WARN)
                .layoutWeight(1)
            }
            .width('100%')
            .padding({ top: 10, bottom: 2 })
            Row({ space: 10 }) {
              this.btn('保存到设备', true, () => {
                this.doSaveParams();
              })
            }
            .margin({ top: 6 })
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)

          // ── 4.5 换车 / 清除（v1.93，只走 BLE，不用串口）──
          Column() {
            this.cardTitle('换车 / 清除（不可撤销）')
            Text('设备里只存一辆车的钥匙：换车 = 先把两边清干净，再重新扫码 + 写入。')
              .fontSize(10.5)
              .fontColor(DIM)
              .width('100%')
              .margin({ bottom: 10 })
            KV({ dark: this.dark,
              label: '设备里的车机缓存',
              value: !this.dConnected ? '未连接' :
                (!this.dHasCarAddr ? '固件 < v1.93，没有这一项' :
                  (this.dCarAddr.length >= 17 ? maskMac(this.dCarAddr) : '无（换车已清）')),
              color: (!this.dConnected || !this.dHasCarAddr) ? DIM :
                (this.dCarAddr.length >= 17 ? WARN : OK)
            })
            /* ★ 2026-12-13（真机：「扫码卡显示 C4:66，账户页当前车机却是 4B:64」）：
               这两个地址来自完全不同的地方，以前界面上没有任何一处放在一起，
               用户只能猜。这里直接并排显示，并标明"手机直连车机"那条链路的绑定值。 */
            KV({ dark: this.dark,
              label: '手机侧直连车机绑定',
              value: this.phoneCar.length >= 17 ? maskMac(this.phoneCar) : '无（未绑定）',
              color: this.phoneCar.length >= 17 ? WARN : OK
            })
            /* ★ 2026-12-14（用户：「清除卡片太繁琐」）：主区域只留两个按钮 ——
               恢复出厂（一个按键 + 二次确认，设备侧清 NVS 并重启）+ 只清本机扫码材料。
               换车/单清工具收进下面的折叠区。 */
            Row({ space: 10 }) {
              this.btn('恢复出厂（清空设备）', false, () => {
                this.wipeTap();
              })
              this.btn('清除扫码凭据', false, () => {
                this.clearCredTap();
              })
            }
            .margin({ top: 12 })
            Text('左＝清空设备 NVS（钥匙 / 车机地址 / 名单 / 信任 / 配对）并重启；' +
              '右＝只清本机的扫码材料，设备不动。')
              .fontSize(10)
              .fontColor(DIM)
              .width('100%')
              .margin({ top: 8 })

            /* ── 折叠区：换车 / 单清工具 ── */
            Text(this.showClearAdv ? '▲ 收起换车 / 单清工具' : '▼ 展开换车 / 单清工具')
              .fontSize(11)
              .fontColor(ACCENT)
              .margin({ top: 12 })
              .onClick(() => {
                this.showClearAdv = !this.showClearAdv;
              })
            if (this.showClearAdv) {
              Row({ space: 10 }) {
                this.btn('用当前连的车机', this.dPeerAddr.length >= 17, () => {
                  this.usePeerCarTap();
                })
                this.btn('清除设备车机地址', false, () => {
                  this.clearCarAddrTap();
                })
              }
              .margin({ top: 10 })
              /* ★ 2026-12-13（真机：「DK 车机是 C4:66，但设备连的却是别的设备，
                 「用当前连的车机」没得选」）：给一个手动输入口，直接指定车机地址。
                 设备扫到的那台不一定是目标车（可能扫到同场另一台 BYD 设备/车机）。 */
              Row({ space: 8 }) {
                TextInput({ text: this.macInput, placeholder: '手动指定车机地址 AA:BB:CC:DD:EE:FF' })
                  .fontSize(13)
                  .height(38)
                  .layoutWeight(1)
                  .onChange((v: string) => {
                    this.macInput = v;
                  })
                this.btn('设为车机', this.macInput.trim().length >= 17, () => {
                  this.applyMacTap();
                })
              }
              .margin({ top: 8 })
              Row({ space: 10 }) {
                this.btn('解绑手机侧车机', false, () => {
                  this.unbindPhoneCarTap();
                })
                this.btn('只清钥匙（保留配对）', false, () => {
                  this.clearCarTap();
                })
              }
              .margin({ top: 8 })
              Text('「清除设备车机地址」只清车机地址（钥匙保留）；' +
                '「解绑手机侧车机」解手机自己直连车机那条链路；' +
                '「只清钥匙」清 dkey / 老钥匙密码 / 车机地址，保留配对与参数。')
                .fontSize(10)
                .fontColor(DIM)
                .width('100%')
                .margin({ top: 6 })
            }
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)
          .alignItems(HorizontalAlign.Start)

          // ── 5. 日志 ──
          Column() {
            Row({ space: 12 }) {
              this.cardTitle('操作记录')
              Blank()
              Text('清空')
                .fontSize(12)
                .fontColor(DIM)
                .onClick(() => {
                  this.log.clear();
                  this.logText = '';
                  this.devLogText = '';
                })
            }
            .width('100%')
            /* ★ 设备侧的环形日志（Q:log）：离开锁车链、门把手、上电这些动作
               都在设备里，车上没串口时只能靠它。导出走系统保存面板，
               默认落在「下载」，文件名带固件版本 + 时间戳。
               2026-12-24：未配对/未加密链路也放行 Q:log；如果链路半死，
               readDevLog 会先强制重连再读。 */
            Row({ space: 10 }) {
              this.btn('读设备日志', false, () => {
                this.readDevLog();
              })
              /* ★ 导出按钮**不能用 @Builder**：@Builder 的值参数不会随状态重新渲染，
                 第一次传 false 就永远是灰的。直接内联 Button，让 devLogText 参与渲染。 */
              Button('导出日志')
                .fontSize(14)
                .fontColor(FG)
                .backgroundColor(LINE)
                .borderRadius(10)
                .height(38)
                .layoutWeight(1)
                .opacity(this.devLogText.length > 0 ? 1 : 0.45)
                .enabled(!this.busy && this.devLogText.length > 0)
                .onClick(() => {
                  this.exportDevLog();
                })
            }
            .margin({ top: 10, bottom: 4 })
            Text(this.logText.length > 0 ? this.logText : '（还没有操作）')
              .fontSize(11)
              .fontColor(DIM)
              .width('100%')
              .textAlign(TextAlign.Start)
            if (this.devLogText.length > 0) {
              Divider().strokeWidth(1).color(LINE).margin({ top: 10, bottom: 8 })
              Text('设备日志（最近 ' + this.devLogText.split('\n').length + ' 行）')
                .fontSize(11)
                .fontColor(ACCENT)
                .width('100%')
              Text(this.devLogText)
                .fontSize(10)
                .fontColor(DIM)
                .width('100%')
                .textAlign(TextAlign.Start)
                .margin({ top: 4 })
            }
          }
          .width('100%')
          .padding(16)
          .backgroundColor(CARD)
          .borderRadius(14)
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .padding({ left: 14, right: 14, top: this.padTop, bottom: 40 + this.padBottom })
      }
      .layoutWeight(1)
      .scrollBar(BarState.Off)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.keysBg())
  }
}
