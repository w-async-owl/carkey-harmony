import { CarAction, findCommand } from './CarCommands';
import { CarController, ControlResult } from './CarController';
import { DkCarController } from './DkCarController';
import { LegacyCarController } from './LegacyCarController';
import { CloudController } from './CloudController';
import { BleRuntime } from './BleRuntime';
import { GattProbe } from '../ble/GattProbe';
import { Preferences, ChannelPref } from '../common/Preferences';
import { Logger } from '../common/Logger';

/**
 * 控车通道仲裁（★ 本轮新增：把"蓝牙还是云端"从硬二选一变成可解释的调度）。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────
 *   原来 BleDaemon.runAction 里只有一句：
 *       useBle = bleKey.isReady() && mac.length > 0
 *       useCloud = !useBle && cloud.isReady()
 *   这是**硬二选一**，有三个说不清的问题：
 *     ① 用户选了蓝牙，但蓝牙当时没连上 → 悄悄走云端，界面上还是"蓝牙直控"，
 *        事后完全看不出到底走了哪条路；
 *     ② 蓝牙"就绪"但下发失败（车机休眠/密文被拒）→ **直接判失败**，不会回落云端。
 *        而车机休眠恰恰是安卓侧日志里的高频场景；
 *     ③ 无法做对照实验。验证蓝牙链路本身是否可用时，需要能强制"只走蓝牙、别回落"，
 *        否则失败就被回落掩盖，永远不知道是链路问题还是凭据问题。
 *
 * ── 仲裁规则 ────────────────────────────────────────────────────────────────
 *   偏好 auto  ：蓝牙就绪且连上 → 走蓝牙；否则云端。蓝牙**下发失败再自动补一次云端**。
 *   偏好 ble   ：只走蓝牙。不就绪/失败就是失败，**不回落**（用于验证蓝牙链路）。
 *   偏好 cloud ：只走云端（省电、避开车机唤醒失败，官方 App 的"远程控车"就是这个路径）。
 *
 * ── 为什么"失败补云"要放在执行后而不是执行前 ────────────────────────────────
 *   蓝牙失败是**常态而非异常**：车机休眠（`2bd8` 未唤醒）、单次写被拒、密文被判无效，
 *   都只说明"这一刻没通"。若因此就让用户重试，遥控钥匙的可用性会差得离谱。
 *   而车况回执会兜住安全性：最终结论以车身反馈为准，不会出现"以为锁了其实没锁"。
 *
 * ── 留痕 ────────────────────────────────────────────────────────────────────
 *   仲裁过程全程写 Logger，且把"为什么走这条通道"带进台账 detail，
 *   历史页一眼能看出：这次是蓝牙通的、还是蓝牙不通落的云、还是用户强制锁的通道。
 */

export type ChannelId = 'ble' | 'cloud' | 'none';

export interface RouteDecision {
  /** 实际选中的通道。 */
  id: ChannelId;
  /** 人类可读名（台账/UI 用）。 */
  label: string;
  /** 为何这么选（一句话说清，不让调用方猜）。 */
  why: string;
  /** 备用通道（蓝牙失败可补发的目标）；null 表示不可回落。 */
  fallbackId: ChannelId | null;
}

export interface RouteOutcome {
  ok: boolean;
  /** 最终成功走的通道；两次都失败时为最后一次尝试的通道。 */
  id: ChannelId;
  label: string;
  detail: string;
  /** 是否发生了通道切换（用户/日志最关心的信息）。 */
  switched: boolean;
  /** 完整过程描述，直接进台账。 */
  narrative: string;
}

export class ControlChannel {
  // ★ v11（2026-10-09）：蓝牙通道从 BydBleKey（.so 占位，恒未就绪）换成
  //   DkCarController —— DK 协议真机通关路径（布防认证 + sendCtrl + 24E5 回执）。
  //   云端通道不变。
  private static ble: CarController | null = null;
  private static cloud: CloudController | null = null;
  /** ★ 蓝牙通道当前按哪个协议族实例化（族变了要换实现，不能一直用首次的）。 */
  private static bleFam: string = '';

  private static ctrl(id: ChannelId): CarController | null {
    if (id === 'ble') {
      // ★ 2.04-L（Legacy 兼容版）：同一条蓝牙链路有两套认证协议 ——
      //   DK（手表钥匙密文）与 LEGACY（老钥匙 CRC 明文）。按 Preferences.resolveKeyFamily()
      //   的结论选实现：老钥匙车上云端可能顺手下发 dk 字段，只按「有没有 dk」硬判
      //   会走 DK 通道、认证永远不过（现象：车机连上了却解不开锁）。
      const fam: string = Preferences.resolveKeyFamily().family;
      if (ControlChannel.ble === null || ControlChannel.bleFam !== fam) {
        ControlChannel.bleFam = fam;
        if (fam === 'legacy') {
          Logger.add('[通道] 协议族=' + fam + ' → 使用 Legacy 老钥匙通道');
          ControlChannel.ble = new LegacyCarController();
        } else {
          ControlChannel.ble = new DkCarController();
        }
      }
      return ControlChannel.ble;
    }
    if (id === 'cloud') {
      // ★ 2026-10-17：改用全局单例 —— 与 BleDaemon/状态轮询共享同一份
      //   lastStatus 缓存与限流冷却，锁车链的本地先行更新不再被别的实例打回。
      if (ControlChannel.cloud === null) { ControlChannel.cloud = CloudController.shared(); }
      return ControlChannel.cloud;
    }
    return null;
  }

  /** 蓝牙"就绪" = 钥匙材料齐 + 车机已认定（MAC 已绑定）。 */
  private static bleReady(): boolean {
    const c = ControlChannel.ctrl('ble');
    if (c === null) { return false; }
    if (!c.isReady()) { return false; }
    return Preferences.bleTargetMac().length > 0;
  }

  private static cloudReady(): boolean {
    const c = ControlChannel.ctrl('cloud');
    return c !== null && c.isReady();
  }

  /** 蓝牙不可用时的原因（界面提示用，逐条列清而不是笼统说"未配置"）。 */
  static bleHint(): string {
    const c = ControlChannel.ctrl('ble');
    if (c === null) { return '蓝牙直控未初始化'; }
    if (Preferences.bleTargetMac().length === 0) { return '蓝牙直控未配置：先绑定车机'; }
    return c.readyHint();
  }

  static cloudHint(): string {
    const c = ControlChannel.ctrl('cloud');
    return c === null ? '云端未初始化' : c.readyHint();
  }

  /**
   * 只做决策，不执行 —— 供 UI 在按下按钮**之前**就显示"这次会走哪条路"，
   * 免得用户点了才知道走了备用通道。
   */
  static decide(): RouteDecision {
    const pref = Preferences.channelPref();
    const bleOk = ControlChannel.bleReady();
    const cloudOk = ControlChannel.cloudReady();

    if (pref === ChannelPref.BLE) {
      // 强制蓝牙：不回落。这是"验证蓝牙链路"与"省电只走云端"的对照组。
      return {
        id: 'ble',
        label: '蓝牙（锁定）',
        why: bleOk ? '已按设置锁定蓝牙，不回落云端' : '已按设置锁定蓝牙，但蓝牙不可用 → 不会回落',
        fallbackId: null,
      };
    }
    if (pref === ChannelPref.CLOUD) {
      return {
        id: 'cloud',
        label: '云端（锁定）',
        why: '已按设置锁定云端',
        fallbackId: null,
      };
    }

    // auto
    if (bleOk) {
      // ★ v15b：蓝牙「材料就绪」+「GATT 连接活着」才走蓝牙；
      //   连接断着时走蓝牙要等重连（数秒），直接走云端更快——
      //   这就是车辆页徽标"有蓝牙显示蓝牙/无蓝牙显示云端"的路由真相。
      if (GattProbe.getInstance().isConnected()) {
        return {
          id: 'ble',
          label: '蓝牙',
          why: '蓝牙已连接，优先直控',
          // ★ 只有 auto 才允许失败补云 —— 这是"遥控钥匙该有的容错"。
          fallbackId: cloudOk ? 'cloud' : null,
        };
      }
      if (cloudOk) {
        return {
          id: 'cloud',
          label: '云端',
          why: '蓝牙钥匙就绪但未连接 → 走云端（比等重连更快）',
          fallbackId: null,
        };
      }
      // 云端也不可用 → 硬着头皮走蓝牙（执行中会触发重连与自证认证）
      return {
        id: 'ble',
        label: '蓝牙',
        why: '蓝牙未连接且云端不可用 → 尝试蓝牙（将等待重连）',
        fallbackId: null,
      };
    }
    if (cloudOk) {
      const why: string = Preferences.bleTargetMac().length === 0
        ? '未绑定车机 → 走云端'
        : '蓝牙钥匙未就绪（' + ControlChannel.bleHint() + '）→ 走云端';
      return { id: 'cloud', label: '云端', why: why, fallbackId: null };
    }
    return {
      id: 'none',
      label: '无通道',
      why: ControlChannel.bleHint() + '｜' + ControlChannel.cloudHint(),
      fallbackId: null,
    };
  }

  /** 通道是否允许回落（UI 用来解释"为什么这次没回退"）。 */
  static canFallback(): boolean {
    return ControlChannel.decide().fallbackId !== null;
  }

  /**
   * 在指定通道上执行一条指令。
   *
   * ★ 2026-10-26：云端下发已改为**串行队列**（`CloudCmdQueue`），队列需要知道这次是
   *   手动还是自动 —— 手动不受"同动作 3 秒守卫"限制，自动（走近/离开/联动/兜底）受限。
   *   为什么不把这个参数加进 `CarController.execute`：蓝牙侧（DkCarController）用不到它，
   *   改接口会波及所有实现与调试入口；这里只对云端做一次向下转型。
   */
  private static exec(id: ChannelId, ctrl: CarController, action: CarAction,
                      budgetMs: number, manual: boolean): Promise<ControlResult> {
    if (id === 'cloud' && ControlChannel.cloud !== null) {
      return ControlChannel.cloud.execute(action, budgetMs, manual);
    }
    return ctrl.execute(action, budgetMs);
  }

  /**
   * 执行一条指令，按仲裁结果选通道，必要时补备用通道。
   * @param bleBudgetMs 蓝牙通道等待预算（v11 三态动态预算：手动/靠近=6s、
   *                    自动锁车=4s、无信号=0.5s，由调用方按触发场景给出）。
   * @param manual 手动触发（用户点按）还是自动触发（走近/离开/联动/兜底）。
   *               透传给云端队列；缺省 true（保持既有调用点语义不变）。
   */
  static async run(action: CarAction,
                   bleBudgetMs: number = 6000,
                   manual: boolean = true): Promise<RouteOutcome> {
    const d: RouteDecision = ControlChannel.decide();
    if (d.id === 'none') {
      return { ok: false, id: 'none', label: d.label, detail: d.why, switched: false,
        narrative: '无通道：' + d.why };
    }

    // ★ 2026-10-27（用户：「DK未标定码0×0关车窗、DK未标定码0×9熄火这两个问题可以修复吗」）：
    //   未标定蓝牙直控码的指令（关车窗=哨兵 0、熄火=0x09 从未真机验证）不再
    //   "先试蓝牙 → 白名单拒发 → 回落云端"。旧流程功能上没问题（白名单拒绝
    //   发生在等会话之前，零时间损失），但台账/日志留下「蓝牙失败原因：DK
    //   未标定码…」—— 像出了错，实际云端执行是成功的。现在 auto 偏好下路由层
    //   直接调度云端，叙事改为「该指令蓝牙不支持 → 直走云端」。
    //   两个例外：
    //     · 「锁定蓝牙」偏好不绕 —— 那是验证蓝牙链路的对照组，如实失败才有意义；
    //     · 云端不可用时报失败原因里写清楚「蓝牙不支持 + 云端不可用」，不静默。
    // ★ 1.77（移植 qinl-car CarActionRunner 决策第 2 条）：本车已判定不支持蓝牙
    //   （BleRuntime：start/stall 连续 3 次无应答写死）→ 同样直走云端，不再试蓝牙。
    const bleUnsupported: boolean = BleRuntime.isUnsupported(action);
    if (d.id === 'ble' && Preferences.channelPref() !== ChannelPref.BLE
      && (!DkCarController.supports(action) || bleUnsupported)) {
      const cmdLabel: string = findCommand(action).label;
      const why: string = bleUnsupported
        ? '本车已判定不支持蓝牙（连续 3 次无应答）→ 强制走云端，不再试蓝牙'
        : cmdLabel + '未标定蓝牙直控码（DK 白名单仅 '
          + DkCarController.calibratedHint() + '）→ 直走云端';
      const c = ControlChannel.ctrl('cloud');
      if (c !== null && ControlChannel.cloudReady()) {
        const r = await ControlChannel.exec('cloud', c, action, bleBudgetMs, manual);
        Logger.add('[通道] ' + why + ' → ' + (r.ok ? '成功' : '失败：' + r.detail));
        return {
          ok: r.ok,
          id: 'cloud',
          label: '云端',
          detail: r.ok ? (r.detail + '（' + cmdLabel + '未标定蓝牙码，直走云端）') : r.detail,
          switched: false,
          narrative: why,
        };
      }
      return {
        ok: false, id: 'ble', label: '蓝牙',
        detail: cmdLabel + '未标定蓝牙直控码，且云端不可用',
        switched: false,
        narrative: why + '，但云端不可用 → 失败',
      };
    }

    const first = ControlChannel.ctrl(d.id);
    if (first === null) {
      return { ok: false, id: 'none', label: d.label, detail: '通道未初始化', switched: false,
        narrative: d.label + ' 初始化失败' };
    }

    const r1 = await ControlChannel.exec(d.id, first, action, bleBudgetMs, manual);
    // ★ 1.77（qinl BleRuntime）：启动/熄火的蓝牙直发结果计入「无应答」判定 ——
    //   成功清零；「已发送·无回执」形态 +1，连续 3 次写死 unsupported（此后强制云端）。
    if (d.id === 'ble') {
      if (r1.ok) {
        BleRuntime.noteBleOk(action);
      } else {
        BleRuntime.noteBleFail(action, r1.detail);
      }
    }
    if (r1.ok) {
      return {
        ok: true, id: d.id, label: d.label, detail: r1.detail, switched: false,
        narrative: d.label + '：' + d.why,
      };
    }

    // 首选通道失败
    const fb = d.fallbackId;
    if (fb === null) {
      // 锁定通道就是不允许回落 —— 如实报失败，不偷偷换路。
      const suffix: string = d.id === 'ble' ? '（已锁定蓝牙，不回落云端）' : '';
      return {
        ok: false, id: d.id, label: d.label,
        detail: r1.detail + suffix, switched: false,
        narrative: d.label + '：' + d.why + ' → 失败：' + r1.detail + suffix,
      };
    }

    const second = ControlChannel.ctrl(fb);
    if (second === null) {
      return { ok: false, id: d.id, label: d.label, detail: r1.detail, switched: false,
        narrative: d.label + ' 失败且备用通道未初始化' };
    }
    const r2 = await ControlChannel.exec(fb, second, action, bleBudgetMs, manual);
    const narrative = d.label + '失败（' + r1.detail + '）→ 自动改走云端：' +
      (r2.ok ? '成功' : ('也失败（' + r2.detail + '）'));
    Logger.add('[通道] ' + narrative);
    return {
      ok: r2.ok,
      id: 'cloud',
      label: '云端',
      detail: r2.ok ? (r2.detail + '｜蓝牙失败原因：' + r1.detail) : r2.detail,
      switched: true,
      narrative: narrative,
    };
  }
}