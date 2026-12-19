import { ble } from '@kit.ConnectivityKit';
import { Logger } from '../common/Logger';
import { BydBleConstants } from './BydBleConstants';
import { BleDownlink, DownCmd } from './BleDownlink';
import { LegacyFrames } from './LegacyFrames';
import { Preferences } from '../common/Preferences';

/**
 * 明文半握手探测器 —— 在 `.so`不可用期间，用**唯一能造出来的两帧**问车机一句话。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★ 2026-10-08 真机日志实证（此前"明文帧零响应"的判断已被推翻）
 *
 *   全天 229 次版本帧 → **229 次都收到了 0x22 应答**（100% 应答率）；
 *   其中 60 次走完两步，**58 次拿到 0x20 挑战帧**，60 次报"半握手成功"。
 *   典型时序：发帧与应答在**同一秒内**完成（12:21:57 发 → 12:21:57 回）。
 *
 *   ⇒ 车机**完全认**我们的明文版本帧和 KA 帧，协议层无需加密。
 *   ⇒ 之前"明文零响应"是因为探测器的 `seenCmd` 拿 frames.length当下标基准，
 *      环形缓冲写满后 length 卡在 120 → 扫空区间 → 恒false（已修，见 sendAndWait）。
 *   ⇒ 剩下的唯一缺口仍是凭据层：0x21E2 认证应答需要先发密文 UserId/Pwd 帧。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 所以这个探测能回答什么、不能回答什么
 *
 *   能回答：车机在不在线？GATT 能不能建链？车机认不认我们的协议版本？
 *           愿不愿意给我们挑战（0x20 里的 g1/g2）？—— 这是链路层的事实。
 *   不能回答：凭据对不对（要 0x21E2，那个需要密文帧）。
 *   ⇒ 界面上**如实这样写**，不把"链路通"粉饰成"认证过"。
 */

/** 版本协商帧（三场官方抓包逐字节一致，车端回 0x22）。 */
const VERSION_FRAME: string = '5AA5D1017351FF4AEC29CDBAABF2FBE346E0F5FA';
/** KA 帧（createKaFrame(0,0,0) 的产物，三场一致，车端回 0x20）。 */
const KA_FRAME: string = '5AA5D03BFB077332AFFE273C54EC4AFFFFDBF5FA';

/** 每步等待车机应答的上限。车机对版本/KA 帧的应答都是 100ms 级，1.2s 足够富余。 */
const STEP_TIMEOUT_MS = 1200;
/** 两步之间的间隔（车机处理 + 上行缓冲）。 */
const STEP_GAP_MS = 350;

export class ProbeStep {
  static readonly VERSION = 1;
  static readonly KA = 2;
  static readonly USERID = 3;
  static readonly PWD = 4;
}

export interface ProbeOutcome {
  ok: boolean;
  title: string;
  detail: string;
}

class BleHandshakeProbeImpl {
  /**
   * 执行一次半握手探测。
   *
   * @param dev 已连接的 GATT 客户端
   * @param sendChar 上行特征（42590002）
   * @param onStep 每步开始时回调（用于 UI 显示"正在发第几步"）
   */
  async run(dev: ble.GattClientDevice,
           sendChar: ble.BLECharacteristic,
           onStep: (step: number, name: string) => void): Promise<ProbeOutcome> {
    // ── 第 1 步：版本帧，等 0x22 ──
    onStep(ProbeStep.VERSION, '版本帧');
    const r1 = await this.sendAndWait(dev, sendChar, VERSION_FRAME, DownCmd.VERSION);
    if (!r1.ok) {
      return {
        ok: false,
        title: '半握手失败：版本帧无应答',
        detail: '已发明文版本帧 ' + (VERSION_FRAME.length / 2) + 'B，车机 1.2s 内没回 0x22。'
          + BleHandshakeProbeImpl.reasonOf(r1.got),
      };
    }

    await BleHandshakeProbeImpl.sleep(STEP_GAP_MS);

    // ── 第 2 步：KA 帧，等 0x20 ──
    onStep(ProbeStep.KA, 'KA 帧');
    const r2 = await this.sendAndWait(dev, sendChar, KA_FRAME, DownCmd.KA);
    if (!r2.ok) {
      return {
        ok: false,
        title: '半握手部分成功：KA 帧无应答',
        detail: '版本帧拿到 0x22（车机在线 ✓），但 KA 帧后车机没给 0x20。'
          + BleHandshakeProbeImpl.reasonOf(r2.got)
          + '说明协议版本对得上，但车机不愿进入 KA 阶段——常见于车机休眠或钥匙未在车机侧激活。',
      };
    }

    // ── 第 3/4 步：老钥匙明文认证实验（2026-10-08 新增）──────────────────
    //   前两步已 100% 打通，顺势把「这车认不认 CRC 明文 UserId/Pwd 帧」也问了。
    //   · 认（0x21E2 code=1）        ⇒ 全软件认证跑通，.so 彻底不需要；
    //   · 拒（code=40 等）           ⇒ 凭据不对或本车只认 .so 密文帧；
    //   · 沉默                       ⇒ 同上（golden 抓包里 UserId/Pwd 是密文形态）。
    const st: string | null = LegacyFrames.selfTest();
    if (st !== null) {
      Logger.add('[老钥匙] ✗ 帧算法自检失败：' + st);
      return {
        ok: true,
        title: '半握手成功：车机认我们的协议（认证步跳过：帧算法自检失败 ' + st + '）',
        detail: '版本 0x22、KA 0x20 均已拿到。但老钥匙帧算法自检不过，认证实验没跑。',
      };
    }
    const pwd14: Uint8Array | null = LegacyFrames.resolvePwd14();
    const cands: string[] = LegacyFrames.resolveUid11Cands();
    if (cands.length === 0 || pwd14 === null) {
      // ★ 打印完整凭据诊断 —— 让日志一眼区分「没扫码」还是「DK 车没蓝牙密码」
      const fam: string = Preferences.scanGet('family').trim();
      const proto: string = Preferences.scanGet('proto').trim();
      const dkLen: number = Preferences.scanGet('dk').trim().length;
      const phoneLen: number = Preferences.scanGet('phone').trim().length;
      const pwdLen: number = Preferences.scanGet('pwd').trim().length;
      const idLen: number = Preferences.scanGet('identifier').trim().length;
      const diag: string = 'family=' + (fam.length > 0 ? fam : '空')
        + ' proto=' + (proto.length > 0 ? proto : '空')
        + ' | dk=' + (dkLen > 0 ? dkLen + 'hex' : '无')
        + ' 蓝牙密码=' + (pwdLen > 0 ? pwdLen + 'hex' : '无')
        + ' 手机号=' + (phoneLen > 0 ? phoneLen + '位' : '无')
        + ' identifier=' + (idLen > 0 ? idLen + '位' : '无');
      Logger.add('[老钥匙] 凭据缺失诊断：' + diag);
      const isDk: boolean = fam === 'dk' || (pwdLen === 0 && dkLen > 0);
      return {
        ok: true,
        title: isDk
          ? '半握手成功：车机认我们的协议（本车是 DK 新钥匙，明文认证步不适用）'
          : '半握手成功：车机认我们的协议（本机缺老钥匙凭据，未做认证步）',
        detail: isDk
          ? '云端只下发了 dk（' + dkLen + ' hex），没有 shared_bt_password —— DK 车的 UserId/Pwd 帧必须是 .so 密文形态，CRC 明文路不适用。诊断：' + diag
          : '本机没有扫码下发的蓝牙钥匙材料。诊断：' + diag
            + '。请在蓝牙页「手机号」框里填**蓝牙授权账号**的手机号（可逗号分隔填多个，轮试）。',
      };
    }
    Logger.add('[老钥匙] 凭据：' + LegacyFrames.credSummary());

    // ── 第 3/4 步：UserId → Pwd → 等 0x21E2 code ──
    // ★ 多候选轮试（2026-10-08 双账号场景）：用户有云端登录号和蓝牙授权号两个手机号，
    //   车机只认**蓝牙授权账号**那个。每个候选被拒后重发一次 KA 帧取新挑战
    //   （贴安卓 3.14.160/162 时序），再换下一个 uid —— 明文 CRC 帧虽不依赖挑战，
    //   但重发 KA 无害且让车机回到干净的会话态。
    const pwdFr: Uint8Array = LegacyFrames.pwdFrame(pwd14);
    let lastCode: number = -1;
    let lastRaw: string = '';
    for (let ci = 0; ci < cands.length; ci++) {
      const uid11: string = cands[ci];
      const masked: string = uid11.substring(0, 3) + '****' + uid11.substring(9);

      // 候选 2 起先重发 KA 取新挑战（失败也继续 —— 明文帧不依赖挑战）
      if (ci > 0) {
        onStep(ProbeStep.KA, '重发 KA（换号码 #' + (ci + 1) + '/' + cands.length + '）');
        await this.sendAndWait(dev, sendChar, KA_FRAME, DownCmd.KA);
        await BleHandshakeProbeImpl.sleep(STEP_GAP_MS);
      }

      // 第 3 步：UserId 帧（golden 抓包里车机对它一般不单独回帧，等 350ms 即可）
      onStep(ProbeStep.USERID, 'UserId 帧 #' + (ci + 1) + '/' + cands.length + '（' + masked + '）');
      const uidFr: Uint8Array = LegacyFrames.userIdFrame(uid11);
      const wUid: boolean = await this.write(dev, sendChar, uidFr);
      if (!wUid) {
        continue;
      }
      await BleHandshakeProbeImpl.sleep(STEP_GAP_MS);

      // 第 4 步：Pwd 帧，等 0x21E2 <code>
      onStep(ProbeStep.PWD, 'Pwd 帧 #' + (ci + 1) + '/' + cands.length + '，等 0x21 认证码');
      const basePwd: number = BleDownlink.rxCursor();
      const wPwd: boolean = await this.write(dev, sendChar, pwdFr);
      if (!wPwd) {
        continue;
      }
      const auth = await this.waitAuth(basePwd);
      if (auth === null) {
        // 沉默：换下一个候选（或最终按无应答收尾）
        Logger.add('[老钥匙] 候选 ' + masked + ' 无应答，'
          + (ci + 1 < cands.length ? '换下一个' : '全部候选用尽'));
        lastCode = -1;
        continue;
      }
      if (auth.code === 1) {
        return {
          ok: true,
          title: '★★ 老钥匙明文认证通过（0x21E2 code=1）—— 全软件跑通！',
          detail: '车机认 CRC 明文 UserId/Pwd 帧！.so 彻底不需要，控制帧用 '
            + 'ctrlFrameCrc(cmd, seq, uid11, pwd14) 即可。命中 uid11=' + masked
            + '，凭据：' + LegacyFrames.credSummary(),
        };
      }
      lastCode = auth.code;
      lastRaw = auth.raw;
      Logger.add('[老钥匙] 候选 ' + masked + ' 被拒 code=' + auth.code);
    }

    if (lastCode === -1) {
      return {
        ok: true,
        title: '半握手成功：车机认我们的协议（明文认证帧无应答）',
        detail: '版本 0x22、KA 0x20 均已拿到；已对 ' + cands.length + ' 个号码候选发明文 '
          + 'UserId/Pwd 帧（CRC 形态），车机始终没回 0x21 —— 与 golden 抓包一致：'
          + '本车认证走 .so 密文帧。凭据：' + LegacyFrames.credSummary(),
      };
    }
    return {
      ok: false,
      title: '老钥匙认证被拒：0x21E2 code=' + lastCode
        + '（' + cands.length + ' 个候选全试过）',
      detail: '车机回了认证帧但 code=' + lastCode
        + (lastCode === 40 ? '（40=凭据不认：候选号都不是车机绑定的手机号，或 pwd14 不对）'
          : '（非常见值，原始帧：' + lastRaw + '）')
        + '。凭据：' + LegacyFrames.credSummary(),
    };
  }

  /** 发一帧原始字节（不等待应答）。返回是否写成功。 */
  private async write(dev: ble.GattClientDevice,
                      sendChar: ble.BLECharacteristic,
                      bytes: Uint8Array): Promise<boolean> {
    try {
      sendChar.characteristicValue = bytes.buffer;
      await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
      Logger.add('[半握手] >> ' + bytes.length + 'B ' + BleHandshakeProbeImpl.bytesHex(bytes));
      return true;
    } catch (e) {
      Logger.add('[半握手] 写特征失败：' + (e as Error).message);
      return false;
    }
  }

  /**
   * 等 0x21 认证帧并解析 code（A5 5A 21 E2 <code> … → code 在 raw 第 4 字节）。
   * 超时返回 null。
   */
  private async waitAuth(base: number): Promise<{ code: number; raw: string } | null> {
    const t0: number = Date.now();
    while (Date.now() - t0 < 1500) {
      await BleHandshakeProbeImpl.sleep(100);
      const fr = BleDownlink.frameAfter(DownCmd.AUTH, base);
      if (fr !== null) {
        // raw 形如 "A55A21E2 01 …"：字节4 = raw[8:10]
        let code = -1;
        if (fr.raw.length >= 10) {
          const v: number = parseInt(fr.raw.substring(8, 10), 16);
          if (!isNaN(v)) {
            code = v;
          }
        }
        Logger.add('[老钥匙] 收到认证帧 ' + fr.raw + ' → code=' + code);
        return { code: code, raw: fr.raw };
      }
    }
    return null;
  }

  private static bytesHex(b: Uint8Array): string {
    let s = '';
    for (let i = 0; i < b.length; i++) {
      s += BleHandshakeProbeImpl.hex2(b[i]);
    }
    return s;
  }

  /**
   * 发一帧并等**指定命令码**的应答。
   *
   * ★ 为什么不能只数「协议帧数量是否增加」：
   *   车机可能先回别的帧（0x2AD6 受理、0x2BD8 阶段通知等），
   *   只要总数变了就算成功 → 会把「车机有回音但不是我要的」误判成
   *   「本步成功」，进而得出「车机认我们的协议」这个**错误结论**。
   *   实测语义必须精确到命令码，否则这个探测结论不可信。
   *
   * @param expect 期望的命令码（DownCmd.VERSION / DownCmd.KA）
   * @returns 是否收到该命令码；失败时通过 got 字段带回实际收到的码
   */
  private async sendAndWait(dev: ble.GattClientDevice,
                            sendChar: ble.BLECharacteristic,
                            hex: string,
                            expect: number): Promise<{ ok: boolean; got: number }> {
    // 基准取「全局接收游标」rxCursor()，**不是** frames.length。
    // ★ 踩过的大坑：环形缓冲写满后 length 永久卡在 120，拿它当下标基准会让
    //   seenCmd 去扫一个空区间 → 明明收到 0x22 却报"超时；最后收到 cmd=34"
    //   （34 就是 0x22 的十进制）。全天 229 次应答被这样误判成失败。
    const base: number = BleDownlink.rxCursor();
    try {
      const bytes: Uint8Array = BleHandshakeProbeImpl.unhex(hex);
      // ⚠ 字段名是 characteristicValue（不是 value），类型是 ArrayBuffer。
      sendChar.characteristicValue = bytes.buffer;
      await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
      Logger.add('[半握手] >> ' + bytes.length + 'B ' + hex
        + '（期待应答 0x' + BleHandshakeProbeImpl.hex2(expect) + '）');
    } catch (e) {
      Logger.add('[半握手] 写特征失败：' + (e as Error).message);
      return { ok: false, got: -3 };
    }

    // 轮询等待**指定命令码**（车机 100ms 级应答，1.2s 上限）
    const t0: number = Date.now();
    let got: number = -2;
    while (Date.now() - t0 < STEP_TIMEOUT_MS) {
      await BleHandshakeProbeImpl.sleep(100);
      if (BleDownlink.seenCmd(expect, base)) {
        return { ok: true, got: expect };
      }
      got = BleDownlink.lastCmd();
    }
    // 失败时把实际收到的命令码带出去，便于区分"完全没回音"与"回了别的码"
    // ★ 命令码一律按十六进制打：0x22 的十进制是 34，之前打十进制导致
    //   "cmd=34" 被误读成"来了个 34 的怪码"，掩盖了它其实就是 0x22 的事实。
    Logger.add('[半握手] ✗ 等待 0x' + BleHandshakeProbeImpl.hex2(expect)
      + ' 超时；期间最后收到 cmd=' + (got < 0 ? String(got)
        : '0x' + BleHandshakeProbeImpl.hex2(got)));
    return { ok: false, got: got };
  }

  /** 小端字节序补零的两位十六进制。 */
  static hex2(v: number): string {
    if (v < 0) {
      return '--';
    }
    const s: string = v.toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  /**
   * 根据"实际收到的命令码"给出可区分的失败原因。
   *
   * ★ 这三种情况的排查方向完全不同，混成一句"车机没应答"等于没说：
   *   -2 = 一帧都没收到 → 车机可能休眠未唤醒，或 notify 没真正生效
   *   -1 = 收到了但不是协议帧 → 车机在说别的话，需看帧列表原文
   *   ≥0 = 收到了别的命令码 → 车机在对话，只是没走到这一步（更接近成功）
   */
  static reasonOf(got: number): string {
    if (got === -2) {
      return '期间**一帧都没收到** —— 车机可能处于休眠未唤醒，或通知订阅未真正生效。';
    }
    if (got === -1) {
      return '期间只收到非协议帧（cmd=-1）—— 车机在说别的话，'
        + '请看下方帧列表里的原始 hex 判断内容。';
    }
    if (got === -3) {
      return '（写特征失败，详见日志）';
    }
    return '期间收到的是 cmd=0x' + BleHandshakeProbeImpl.hex2(got)
      + '，不是我等的那个码 —— 车机**确实在对话**，只是没走到这一步。';
  }

  static unhex(h: string): Uint8Array {
    const t: string = h.trim();
    const n: number = t.length / 2;
    const out: Uint8Array = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = parseInt(t.substring(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(() => resolve(), ms);
    });
  }

  /** 帧常量导出（调试页展示用，证明我们发的是什么）。 */
  static versionFrameHex(): string { return VERSION_FRAME; }
  static kaFrameHex(): string { return KA_FRAME; }
}

export const BleHandshakeProbe = new BleHandshakeProbeImpl();