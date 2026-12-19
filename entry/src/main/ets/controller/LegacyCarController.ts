import { CarController, ControlResult } from './CarController';
import { CarAction, findCommand } from './CarCommands';
import { GattProbe } from '../ble/GattProbe';
import { LegacyAuth, LegacyAuthImpl } from '../ble/LegacyAuth';
import { LegacyFrames } from '../ble/LegacyFrames';
import { BleDownlink } from '../ble/BleDownlink';
import { Preferences } from '../common/Preferences';
import { Logger } from '../common/Logger';

/**
 * ★ 2026-10-22：Legacy（老钥匙 / CRC 明文）蓝牙直控实现。
 *
 * 与 DkCarController 同构，凭据换路：
 *   DK   通道 → scanGet('dk')（手表钥匙密文认证）
 *   Legacy 通道 → scanGet('pwd') + 手机号候选（CRC 明文 UserId/Pwd 认证）
 *
 * 控车帧 = LegacyFrames.ctrlFrameCrc(cmd, seq++, uid11, pwd14)，等 0x24E5 code=1。
 * 码表沿用控车码常量（0x05 解锁 / 0x07 上锁 / 0x1a 开尾箱 / 0x18 关尾箱 / 0x0a 寻车）。
 * ⚠ Legacy 路目前只有解锁/锁车在真机验证过认证层；其余码沿用同一帧格式，
 *   首次真机使用请先用「强制蓝牙」模式单发一条验证回执再放开自动化。
 *
 * 预算口径与 DkCarController 一致：三态动态（会话在手 0ms 立发 / 重连窗口等预算 /
 * 无信号 0.5s 快试），让位云端由 ControlChannel 仲裁。
 */
export class LegacyCarController implements CarController {
  static readonly BUDGET_MANUAL = 6000;
  static readonly BUDGET_AUTO_LOCK = 4000;
  static readonly BUDGET_NO_SIGNAL = 500;
  static readonly TOTAL_CAP_MS = 12000;

  isReady(): boolean {
    // 冷却期：不判就绪 → 仲裁直接走云端，省掉一轮 ~4s 的无效认证等待
    if (LegacyAuth.isCoolingDown()) { return false; }
    if (Preferences.bleTargetMac().length === 0) { return false; }
    // 族判定为 dk 时不抢通道（让 DkCarController 走）；其余情况只要材料齐就算就绪。
    const fam = Preferences.resolveKeyFamily();
    if (fam.family === 'dk') { return false; }
    return LegacyAuthImpl.hasCreds();
  }

  readyHint(): string {
    if (Preferences.bleTargetMac().length === 0) { return '蓝牙直控未配置：先绑定车机'; }
    if (LegacyAuth.isCoolingDown()) {
      return 'Legacy 连续 ' + LegacyAuth.getFailCount() + ' 次认证失败 → 冷却 '
        + LegacyAuth.cooldownLeftSec() + 's，期间走云端';
    }
    const hint: string = LegacyAuthImpl.credsHint();
    if (hint.length > 0) { return 'Legacy 老钥匙未就绪：' + hint; }
    return 'Legacy 老钥匙就绪（uid 候选 ' + LegacyFrames.resolveUid11Cands().length + ' 个）';
  }

  private resolveBudget(budgetMs: number): number {
    if (LegacyAuth.hasSession() && GattProbe.getDevice() !== null
      && GattProbe.getSendChar() !== null) {
      return 0;
    }
    if (GattProbe.getDevice() === null) {
      return Math.min(budgetMs, LegacyCarController.BUDGET_NO_SIGNAL);
    }
    return budgetMs;
  }

  /** 进展感知等待：终态=会话在手；进展=认证推进 / RSSI / 连接代次 / 下行水位线。 */
  private async waitSession(budgetMs: number): Promise<boolean> {
    const start: number = Date.now();
    let lastProgressAt: number = start;
    let lastProgressSeq: number = LegacyAuth.getProgressSeq();
    let lastKickAt: number = 0;
    let lastRssi: number = 100;
    let lastGen: number = -1;
    let lastCursor: number = -1;

    for (;;) {
      if (LegacyAuth.hasSession() && GattProbe.getDevice() !== null
        && GattProbe.getSendChar() !== null) {
        return true;
      }
      const now: number = Date.now();
      if (now - start > LegacyCarController.TOTAL_CAP_MS) {
        Logger.add('[Legacy通道] 触及硬封顶 ' + LegacyCarController.TOTAL_CAP_MS
          + 'ms → 放弃蓝牙（切云端）');
        return false;
      }
      if (now - lastProgressAt >= budgetMs) {
        Logger.add('[Legacy通道] ' + Math.floor((now - lastProgressAt) / 1000)
          + 's 无任何进展 → 放弃蓝牙（切云端）');
        return false;
      }

      const seq: number = LegacyAuth.getProgressSeq();
      if (seq !== lastProgressSeq) {
        lastProgressSeq = seq;
        lastProgressAt = now;
      } else if (GattProbe.getLastConnRssi() !== lastRssi) {
        lastRssi = GattProbe.getLastConnRssi();
        lastProgressAt = now;
      } else if (GattProbe.getConnectionGen() !== lastGen) {
        lastGen = GattProbe.getConnectionGen();
        lastProgressAt = now;
      } else if (BleDownlink.rxCursor() !== lastCursor) {
        lastCursor = BleDownlink.rxCursor();
        lastProgressAt = now;
      }

      // 连接活着 + 凭据齐 + 无会话 → 主动跑一次认证（2.5s 间隔防连发）
      // ★ 2026-10-22 修复：布防探测在 CCCD 订阅完成时会自己跑一轮认证，
      //   本处再 kick 一次会与「订阅写」撞车 ⇒ 三次写全部 busy（02:59:04 实录）。
      //   若已有认证在跑，本轮**只等不算失败**（waitSession 的进展计时会照常推进）。
      const dev = GattProbe.getDevice();
      const send = GattProbe.getSendChar();
      if (dev !== null && send !== null && LegacyAuthImpl.hasCreds()
        && !LegacyAuth.hasSession() && !LegacyAuth.isRunning()
        && !GattProbe.isSubscribing()
        && now - lastKickAt > 2500) {
        lastKickAt = now;
        Logger.add('[Legacy通道] 等待中主动发起 Legacy 认证');
        LegacyAuth.run(dev, send).then((out) => {
          Logger.add('[Legacy通道] 自证认证：' + out.title);
        }).catch((e: Error) => {
          Logger.add('[Legacy通道] 自证认证异常：' + e.message);
        });
      }
      await new Promise<void>((r) => { setTimeout(() => r(), 400); });
    }
  }

  async execute(action: CarAction, budgetMs: number = LegacyCarController.BUDGET_MANUAL): Promise<ControlResult> {
    const spec = findCommand(action);
    if (!this.isReady()) {
      return { ok: false, detail: this.readyHint() };
    }
    // A 态（会话在手）跳过补订阅；非 A 态先确保下行通知开着，否则收不到 0x21E2/0x24E5
    if (!LegacyAuth.hasSession()) {
      BleDownlink.setCapturing(true);
      GattProbe.armCaptureIfConnected();
    }
    const budget: number = this.resolveBudget(budgetMs);
    const waitStart: number = Date.now();
    Logger.add('[Legacy通道] ' + spec.label + '：无进展预算 ' + budget + 'ms（硬封顶 '
      + LegacyCarController.TOTAL_CAP_MS + 'ms）');
    for (let round = 0; round < 2; round++) {
      if (round > 0) {
        Logger.add('[Legacy通道] 写入失败，第 ' + (round + 1) + ' 轮：重新等认证窗口');
      }
      const ready: boolean = await this.waitSession(budget);
      if (!ready) {
        // ★ 2026-10-22 修复：兜底原本挂在「sendCtrl 抛异常」分支里，
        //   但无会话时 waitSession 会提前 return，兜底根本执行不到（死代码）。
        //   现在改为：认证路拿不到会话 → **直接发带 CRC32 凭据的控车帧**再试一次。
        //   ctrl 帧内嵌 CRC32(uid‖pwd)，理论上不依赖 0x21E2 认证成功与否。
        const dev0 = GattProbe.getDevice();
        const send0 = GattProbe.getSendChar();
        if (dev0 !== null && send0 !== null) {
          Logger.add('[Legacy通道] 无 Legacy 会话 → 兜底直发控车帧（带 CRC32 凭据）');
          try {
            const rd: string = await LegacyAuth.sendCtrlDirect(dev0, send0, spec.bleCmd);
            Logger.add('[Legacy通道] ' + spec.label + ' ✓ 直发成功 ' + rd);
            return { ok: true, detail: rd + '（未经 0x21E2 认证，直发生效）' };
          } catch (ed) {
            return { ok: false,
              detail: '蓝牙未就绪（等了 ' + (Date.now() - waitStart) + 'ms 无 Legacy 会话）；直发也失败：'
                + (ed as Error).message };
          }
        }
        return { ok: false,
          detail: '蓝牙未就绪（等了 ' + (Date.now() - waitStart) + 'ms 无 Legacy 会话）' };
      }
      const dev = GattProbe.getDevice();
      const send = GattProbe.getSendChar();
      if (dev === null || send === null) {
        return { ok: false, detail: '蓝牙句柄失效' };
      }
      try {
        const r: string = await LegacyAuth.sendCtrl(dev, send, spec.bleCmd);
        Logger.add('[Legacy通道] ' + spec.label + ' ✓ ' + r);
        return { ok: true, detail: r };
      } catch (e) {
        const msg: string = (e as Error).message;
        Logger.add('[Legacy通道] ' + spec.label + ' ✗ 第 ' + (round + 1) + ' 轮：' + msg);
        if (round >= 1) {
          // 最后一轮：明文认证路已被证伪 → 兜底**直发带凭据的控车帧**
          // （ctrl 帧内嵌 CRC32(uid‖pwd)，无需先过 0x21E2）。
          // 若车机仍沉默/拒绝，就彻底停在"认证算法未知"这个结论上。
          Logger.add('[Legacy通道] 认证路失败 → 兜底直发控车帧（带 CRC32 凭据）');
          try {
            const r2: string = await LegacyAuth.sendCtrlDirect(dev, send, spec.bleCmd);
            Logger.add('[Legacy通道] ' + spec.label + ' ✓ 直发成功 ' + r2);
            return { ok: true, detail: r2 };
          } catch (e2) {
            return { ok: false, detail: msg + '；直发也失败：' + (e2 as Error).message };
          }
        }
        // 认证被明确拒绝时不再空等第二轮（凭据问题等也等不来）
        if (msg.indexOf('拒绝执行') >= 0) {
          return { ok: false, detail: msg };
        }
      }
    }
    return { ok: false, detail: '蓝牙写入失败（重试轮耗尽）' };
  }

  async unlock(): Promise<ControlResult> {
    return this.execute('unlock');
  }

  async lock(): Promise<ControlResult> {
    return this.execute('lock');
  }

  /**
   * 锁车联动：与 DK 同款「先锁后补漏」——蓝牙只做核心锁车（0x07），
   * 关空调/熄火/关窗由守护锁车成功后异步走云端，不阻塞、不推翻锁车结论。
   */
  /**
   * 锁车联动：与 DK 同款「先锁后补漏」——蓝牙只做核心锁车（0x07，安全步），
   * 关空调/熄火/关窗码在 Legacy 路未真机标定，不直发（最坏可能触发相反动作）；
   * 补漏由守护锁车成功后异步走云端，不阻塞、不推翻锁车结论。
   */
  async runLockChain(): Promise<ControlResult> {
    const r = await this.execute('lock', LegacyCarController.BUDGET_AUTO_LOCK);
    return {
      ok: r.ok,
      detail: r.ok ? r.detail + '（先锁已毕，补漏异步进行）' : r.detail,
    };
  }
}

