import { ble } from '@kit.ConnectivityKit';
import { Logger } from '../common/Logger';
import { BleDownlink, DownCmd } from './BleDownlink';
import { LegacyFrames } from './LegacyFrames';
import { LegacyCipher } from './LegacyCipher';

/**
 * Legacy（老钥匙）握手认证与控车状态机 —— TEA 密文路（对齐官方 libJniBtLib.so）。
 *
 * ★ 2026-10-24 逆转完成（golden 抓包 4 会话逐字节验证，见 so_raw/verify_full.py）：
 *   ① 版本帧 → 0x22（真机实证 229/229 应答）
 *   ② 动态 KA 帧（16 位 DH：随机素数 g/p、随机指数 a）→ 车机应答 0x20 带 g2
 *      → shared = g2^a mod p，key = [crc32(shared), crc32(p^g), crc32(pub), crc32(g2)]
 *   ③ UserId 帧（TEA 密文，5B B5 + enc(16B) + F5 FA）→ 车机一般不单独应答
 *   ④ Pwd 帧  （TEA 密文）→ 等 0x21E2 code=1 ⇒ 认证通过
 *   ⑤ 认证通过后同会话发密文 ctrl 帧，等 0x24E5 code=1 / 0x3D 执行确认。
 *
 * 会话态：uid11 + pwd14 + ctrl 序号 + 会话密钥 key（KA 帧每换一轮，key 跟着换）。
 */

export class LegacySession {
  /** 命中的 uid11（蓝牙授权账号手机号前 11 位）。 */
  uid11: string = '';
  /** 14B 蓝牙钥匙密码材料。 */
  pwd14: Uint8Array = new Uint8Array(0);
  /** ctrl 帧序号（BE16），从 1 起、写成功才 +1。 */
  ctrlSeq: number = 1;
  /** 本会话 TEA 密钥（4×u32，由最近一次 KA 交换推导）。 */
  key: number[] = [];
}

export interface LegacyOutcome {
  ok: boolean;
  title: string;
  detail: string;
  session: LegacySession | null;
}

const VERSION_FRAME: string = '5AA5D1017351FF4AEC29CDBAABF2FBE346E0F5FA';
/** wake/唤醒帧：`5A A5 D5 00 00 F5 FA`（7B，无 CRC、无负载）—— 官方前置序列第一帧。 */
const WAKE_FRAME: string = '5AA5D50000F5FA';
const STEP_GAP_MS = 350;
/** KA 应答 → UserId 的间隔（golden 官方 6ms；留 80ms 裕量防写串）。 */
const KA_TO_UID_MS = 80;
const AUTH_WAIT_MS = 1500;
/** 认证排队等待上限（ms），与 DkAuth 同款互斥策略。 */
const QUEUE_WAIT_MS = 2500;
/** 认证会话保鲜阈值：闲置超过该时长则重发 KA 帧（GattProbe 心跳拍里调用）。 */
export const LEGACY_KEEPALIVE_MS = 5 * 60 * 1000;
/**
 * 认证失败冷却：连续失败到上限后暂停自动认证一段时间。
 *
 * ★ 存在的理由（体验护栏，不是花架子）：
 *   Legacy 明文认证在本车**尚未真机通过过**（0x21E2 code=1 从未出现）。
 *   若不设闸，每次靠近解锁都会先跑一整轮认证（~4s）才失败回落云端，
 *   用户体感就是"走近了半天才开"。失败到上限即进入冷却，冷却期内
 *   Legacy 通道直接判未就绪 → 就近daemon立刻走云端，不留体感黑洞。
 *   有新成功则计数清零（万一哪次真过了，立即恢复 BLE 直控）。
 */
export const LEGACY_FAIL_MAX = 3;
export const LEGACY_COOLDOWN_MS = 15 * 60 * 1000;

export class LegacyAuthImpl {
  private session: LegacySession | null = null;
  private running: boolean = false;
  private progressSeq: number = 0;
  private lastAuthOkAt: number = 0;
  /** 连续认证失败次数（成功即清零）。 */
  private failCount: number = 0;
  /** 冷却截止时刻（epoch ms，0=未冷却）。 */
  private cooldownUntil: number = 0;
  /** 直发控车帧（无会话路径）使用的序号计数器。 */
  private static DIRECT_SEQ: number = 1;

  hasSession(): boolean { return this.session !== null; }
  isRunning(): boolean { return this.running; }
  getProgressSeq(): number { return this.progressSeq; }
  getLastAuthOkAt(): number { return this.lastAuthOkAt; }
  getSession(): LegacySession | null { return this.session; }
  getFailCount(): number { return this.failCount; }

  /** 是否处于认证失败冷却期（Legacy 通道此时应直接让位云端）。 */
  isCoolingDown(): boolean {
    return this.cooldownUntil > Date.now();
  }

  /** 冷却剩余秒数（0=未冷却）。 */
  cooldownLeftSec(): number {
    const left: number = this.cooldownUntil - Date.now();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  }

  /** 记一次认证失败并按需进入冷却。 */
  private recordFail(reason: string): void {
    this.failCount++;
    if (this.failCount >= LEGACY_FAIL_MAX) {
      this.cooldownUntil = Date.now() + LEGACY_COOLDOWN_MS;
      Logger.add('[老钥匙] 连续 ' + this.failCount + ' 次认证失败（' + reason
        + '）→ 进入冷却 ' + (LEGACY_COOLDOWN_MS / 60000) + ' 分钟，期间控车直接走云端');
    }
  }

  /** 随机动愿再次尝试（UI「重试蓝牙认证」按钮 / 用户重扫码后调用）。 */
  clearCooldown(): void {
    this.failCount = 0;
    this.cooldownUntil = 0;
    Logger.add('[老钥匙] 冷却已手动清除，下次触发重新走 Legacy 认证');
  }

  private markSuccess(): void {
    this.failCount = 0;
    this.cooldownUntil = 0;
  }

  /** 本机是否具备 Legacy 凭据（pwd14 + 至少一个 uid11 候选）。 */
  static hasCreds(): boolean {
    return LegacyFrames.resolvePwd14() !== null
      && LegacyFrames.resolveUid11Cands().length > 0;
  }

  /** 凭据缺口提示（UI 用）。 */
  static credsHint(): string {
    if (LegacyFrames.resolvePwd14() === null) {
      return '缺少蓝牙钥匙密码（扫码授权的 shared_bt_password）';
    }
    if (LegacyFrames.resolveUid11Cands().length === 0) {
      return '缺少蓝牙授权账号手机号（uid11）';
    }
    return '';
  }

  clearSession(): void {
    if (this.session !== null) {
      Logger.add('[老钥匙] ⚠ 会话被清除（uid11='
        + this.session.uid11.substring(0, 3) + '****）');
    }
    this.session = null;
  }

  private step(): void {
    this.progressSeq++;
  }

  /** 认证互斥入口（与 DkAuth 同款：并发时排队等待，成功者会话共享）。 */
  async run(dev: ble.GattClientDevice,
            sendChar: ble.BLECharacteristic): Promise<LegacyOutcome> {
    // 冷却期内不再跑认证：省下这一轮 ~4s，让控车立刻走云端（见 LEGACY_FAIL_MAX 注释）
    if (this.isCoolingDown()) {
      return { ok: false, title: 'Legacy 认证冷却中（连续失败 ' + this.failCount + ' 次）',
        detail: '冷却剩余 ' + this.cooldownLeftSec() + 's，期间控车直接走云端。'
          + '确认车机在旁边时可手动重试一次（会立即清除冷却）。', session: null };
    }
    if (this.running) {
      const t0: number = Date.now();
      Logger.add('[老钥匙] 已有认证在跑 → 排队等待（最多 ' + QUEUE_WAIT_MS + 'ms）');
      while (this.running && Date.now() - t0 < QUEUE_WAIT_MS) {
        await LegacyAuthImpl.sleep(150);
      }
      if (this.hasSession()) {
        Logger.add('[老钥匙] ✓ 排队期间对方已认证成功 → 直接复用会话');
        return { ok: true, title: '复用并发认证的会话',
          detail: '排队 ' + (Date.now() - t0) + 'ms 后复用', session: this.session };
      }
      if (this.running) {
        return { ok: false, title: 'Legacy 认证排队超时（另一调用方占用）',
          detail: '等待 ' + QUEUE_WAIT_MS + 'ms 未空闲', session: null };
      }
    }
    this.running = true;
    try {
      return await this.runImpl(dev, sendChar);
    } finally {
      this.running = false;
    }
  }

  /**
   * 动态 KA 交换：发随机 DH KA 帧 → 等 0x20 应答 → 解析 g2 → 推会话密钥。
   * ★ 应答格式（golden 抓包实证）：`A5 5A 20 00 00 g2hi g2lo …` —— g2 在**字节 5-6**，
   *   字节 3-4 恒为 00 00（早期按 3-4 解析拿到恒 0，密钥全错，车机不应 0x21E2）。
   * ★★ KA 帧**只能发一次**：车机对每次 KA 收报都会重开 DH 私钥（同一 KA 帧两次
   *   应答 g2 不同，实测 0x5427→0x09D1），双发会导致「用第一次密钥、车机用第二次
   *   状态」永远失配。golden 官方时序：版本×1 → KA×1 → 6ms 后 UserId → Pwd。
   * 返回会话密钥（4×u32），失败 null。
   */
  private async kaExchange(dev: ble.GattClientDevice,
                           sendChar: ble.BLECharacteristic): Promise<number[] | null> {
    const mk = LegacyCipher.makeKaFrame();
    const base: number = BleDownlink.rxCursor();
    if (!(await this.write(dev, sendChar, mk.frame))) {
      return null;
    }
    const t0: number = Date.now();
    let g2: number = -1;
    while (Date.now() - t0 < 1200) {
      await LegacyAuthImpl.sleep(50);
      const fr = BleDownlink.frameAfter(DownCmd.KA, base);
      if (fr !== null && fr.raw.length >= 14) {
        const v: number = parseInt(fr.raw.substring(10, 14), 16);
        if (!isNaN(v)) {
          g2 = v;
        }
        Logger.add('[老钥匙] << KA 应答 ' + fr.raw + ' → g2=0x'
          + (g2 >= 0 ? g2.toString(16).toUpperCase() : '?'));
        break;
      }
    }
    if (g2 < 0) {
      Logger.add('[老钥匙] ✗ 等待 0x20 超时');
      return null;
    }
    // ★ 不再补写 KA（车机每次收 KA 都重开私钥，双发必失配）；小停顿后直接推密钥，
    //   由调用方立即发 UserId —— golden 官方时序：应答→UserId 仅 6ms。
    await LegacyAuthImpl.sleep(KA_TO_UID_MS);
    return LegacyCipher.deriveKey(mk.g, mk.p, mk.a, mk.pub, g2);
  }

  private async runImpl(dev: ble.GattClientDevice,
                        sendChar: ble.BLECharacteristic): Promise<LegacyOutcome> {
    // ── 0. 帧算法自检（明文帧向量 + golden 密文全链路）──
    const st: string | null = LegacyFrames.selfTest();
    if (st !== null) {
      return { ok: false, title: 'Legacy 帧算法自检失败：' + st,
        detail: '帧没发（算法移植走样时第一行日志就能看出来）。', session: null };
    }
    const stc: string | null = LegacyCipher.selfTest();
    if (stc !== null) {
      return { ok: false, title: 'Legacy 密文自检失败：' + stc,
        detail: 'TEA/DH 移植走样，帧没发。', session: null };
    }
    const pwd14: Uint8Array | null = LegacyFrames.resolvePwd14();
    const cands: string[] = LegacyFrames.resolveUid11Cands();
    if (pwd14 === null || cands.length === 0) {
      return { ok: false, title: 'Legacy 凭据缺失', detail: LegacyAuthImpl.credsHint(),
        session: null };
    }
    Logger.add('[老钥匙] 凭据：' + LegacyFrames.credSummary());

    // ── ⓪ 前置序列（wake×2，快发不拖节奏）────────────────────────────
    //   golden 官方日志从版本帧起记，wake 是 3.14.x 的前置惯例；车机不依赖它，
    //   两遍之间只留 120ms（旧值 350ms×2 白烧 0.7s）。
    await this.write(dev, sendChar, LegacyAuthImpl.unhex(WAKE_FRAME));
    await LegacyAuthImpl.sleep(120);
    await this.write(dev, sendChar, LegacyAuthImpl.unhex(WAKE_FRAME));
    await LegacyAuthImpl.sleep(120);

    // ── ① 版本帧 → 0x22（golden 官方单发；有应答即走，不补写）──
    const r1 = await this.sendAndWait(dev, sendChar, VERSION_FRAME, DownCmd.VERSION, 1200);
    if (!r1) {
      return { ok: false, title: 'Legacy 握手失败：版本帧无 0x22 应答',
        detail: '车机可能休眠或不在 25s 存活窗口内，靠近车门重试。', session: null };
    }
    this.step();
    await LegacyAuthImpl.sleep(100);

    // ── ② 动态 KA 交换 → 0x20（拿 g2 推 TEA 会话密钥）──
    let curKey: number[] | null = await this.kaExchange(dev, sendChar);
    if (curKey === null) {
      return { ok: false, title: 'Legacy 握手部分成功：KA 帧无 0x20 应答',
        detail: '版本对齐但车机不进 KA 阶段 —— 常见于车机休眠或钥匙未在车机侧激活。',
        session: null };
    }
    this.step();
    // kaExchange 内部已留 KA_TO_UID_MS；这里不再叠加 350ms（贴 golden 6ms 口径）

    // ── ③④ 多候选轮试密文 UserId/Pwd → 0x21E2 code=1 ─────────────────
    //   ★ 贴 golden 官方时序：KA 应答后 6ms 发 UserId、43ms 后发 Pwd，均**单发**。
    //   UserId 不再双写 —— 密文帧重复发没有增益，只白增 700ms 时延。
    let lastCode: number = -1;
    for (let ci = 0; ci < cands.length; ci++) {
      const uid11: string = cands[ci];
      const masked: string = uid11.substring(0, 3) + '****' + uid11.substring(9);
      if (ci > 0) {
        // 候选 2 起：新一轮 KA 交换（新 g2 → 新会话密钥，贴安卓 3.14.160/162 时序）
        curKey = await this.kaExchange(dev, sendChar);
        if (curKey === null) { continue; }
      }
      if (curKey === null) { continue; }
      const uidFr: Uint8Array = LegacyCipher.encUserIdFrame(uid11, curKey);
      const pwdFr: Uint8Array = LegacyCipher.encPwdFrame(pwd14, curKey);
      const wUid: boolean = await this.write(dev, sendChar, uidFr);
      if (!wUid) { continue; }
      await LegacyAuthImpl.sleep(KA_TO_UID_MS);

      const basePwd: number = BleDownlink.rxCursor();
      const wPwd: boolean = await this.write(dev, sendChar, pwdFr);
      if (!wPwd) { continue; }
      const auth = await this.waitAuth(basePwd);
      if (auth === null) {
        Logger.add('[老钥匙] 候选 ' + masked + ' 无应答，'
          + (ci + 1 < cands.length ? '换下一个' : '全部候选用尽'));
        lastCode = -1;
        continue;
      }
      if (auth.code === 1) {
        this.step();
        const s = new LegacySession();
        s.uid11 = uid11;
        s.pwd14 = pwd14.slice(0, 14);
        s.ctrlSeq = 1;
        s.key = curKey;
        this.session = s;
        this.lastAuthOkAt = Date.now();
        this.markSuccess();
        Logger.add('[老钥匙] ★ 认证通过（0x21E2 code=1）命中 uid11=' + masked
          + ' —— 可以发车控帧了');
        return {
          ok: true,
          title: '★★ Legacy 老钥匙认证通过（0x21E2 code=1）—— 全软件控车可用！',
          detail: '命中 uid11=' + masked + '（候选 ' + (ci + 1) + '/' + cands.length
            + '）。解锁/锁车按钮已就绪。',
          session: s,
        };
      }
      lastCode = auth.code;
      Logger.add('[老钥匙] 候选 ' + masked + ' 被拒 code=' + auth.code);
      this.step();
    }

    // 车机回了沉默代码或明确拒绝 —— 这是**凭据层**的结果（区别于上面的链路失败），
    // 计入连续失败，够 3 次即进冷却，避免每次靠近白等一轮。
    if (lastCode === -1) {
      this.recordFail('认证帧无应答');
      return { ok: false,
        title: 'Legacy 认证无应答（' + cands.length + ' 个候选 UserId/Pwd 全发过，车机没回 0x21）',
        detail: '与 golden 抓包一致：本车认证可能走 .so 密文帧（ctrlProtocol!=1）。已试 '
          + this.failCount + ' 次。凭据：' + LegacyFrames.credSummary(),
        session: null };
    }
    this.recordFail('code=' + lastCode);
    return { ok: false,
      title: 'Legacy 认证被拒：0x21E2 code=' + lastCode + '（' + cands.length + ' 个候选全试过）',
      detail: (lastCode === 40
        ? '40=凭据不认：候选号都不是车机绑定的手机号，或 pwd14 不对。'
        : '非常见拒绝码。') + '已试 ' + this.failCount
        + ' 次。凭据：' + LegacyFrames.credSummary(),
      session: null };
  }

  /**
   * ★ 直发控车帧（不走 0x21E2 认证，但走真实 TEA 密文）。
   *
   * why：ctrl 帧内嵌 CRC32(uid11‖pwd14)，凭据**随帧一起下发**；先做一轮动态
   *   KA 交换拿到会话密钥，再发密文 ctrl —— 与官方帧字节结构完全一致，
   *   问车机：不跑 0x21E2 认证流程，直接给带凭据的密文控车帧认不认？
   * 只在认证失败或无会话时作为兜底尝试，绝不替代正常认证。
   */
  async sendCtrlDirect(dev: ble.GattClientDevice,
                       sendChar: ble.BLECharacteristic,
                       cmd: number): Promise<string> {
    const pwd14: Uint8Array | null = LegacyFrames.resolvePwd14();
    const cands: string[] = LegacyFrames.resolveUid11Cands();
    if (pwd14 === null || cands.length === 0) {
      throw new Error('没有 Legacy 凭据（pwd14 / uid11），无法直发');
    }
    const key: number[] | null = await this.kaExchange(dev, sendChar);
    if (key === null) {
      throw new Error('KA 交换失败（无 0x20 应答），无法直发');
    }
    const seq: number = LegacyAuthImpl.DIRECT_SEQ++;
    const fr: Uint8Array = LegacyCipher.encCtrlFrame(cmd, seq, cands[0], pwd14, key);
    const BUSY_BACKOFF_MS: number[] = [300, 800, 1500];
    let written: boolean = false;
    for (let attempt = 0; attempt < 3 && !written; attempt++) {
      try {
        sendChar.characteristicValue = fr.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        written = true;
      } catch (e) {
        const m: string = (e as Error).message;
        if ((m.indexOf('busy') >= 0 || m.indexOf('only after the previous callback') >= 0)
          && attempt < 2) {
          await LegacyAuthImpl.sleep(BUSY_BACKOFF_MS[attempt]);
          continue;
        }
        throw new Error('直发控车帧写入失败：' + m);
      }
    }
    if (!written) {
      throw new Error('直发控车帧写入失败：多次重试仍 busy');
    }
    Logger.add('[老钥匙] >> 直发控车帧 cmd=0x' + LegacyAuthImpl.hex2(cmd)
      + ' seq=' + seq + ' ' + LegacyFrames.bytesHex(fr));
    const r: string = await this.waitExec(seq);
    Logger.add('[老钥匙] 直发结果：' + r);
    return r;
  }

  /**
   * 发车控帧（须先 run() 认证通过且连接未断）。
   * 帧：ctrlFrameCrc(cmd, seq, uid11, pwd14)；等 0x24E5 code=1 / 0x3D 执行确认。
   * busy 重试与 counter 语义照搬 DkAuth.sendCtrl（车机没收到帧 = seq 未消耗）。
   */
  async sendCtrl(dev: ble.GattClientDevice,
                 sendChar: ble.BLECharacteristic,
                 cmd: number): Promise<string> {
    const s: LegacySession | null = this.session;
    if (s === null) {
      throw new Error('没有有效 Legacy 会话（先认证）');
    }
    const BUSY_BACKOFF_MS: number[] = [300, 800, 1500];
    let usedSeq: number = s.ctrlSeq;
    let written: boolean = false;
    for (let attempt = 0; attempt < 3 && !written; attempt++) {
      const fr: Uint8Array = LegacyCipher.encCtrlFrame(cmd, s.ctrlSeq, s.uid11, s.pwd14, s.key);
      try {
        sendChar.characteristicValue = fr.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        written = true;
        usedSeq = s.ctrlSeq;
        s.ctrlSeq++;
        Logger.add('[老钥匙] >> 控车帧 cmd=0x' + LegacyAuthImpl.hex2(cmd)
          + ' seq=' + usedSeq + ' ' + LegacyFrames.bytesHex(fr));
      } catch (e) {
        const m: string = (e as Error).message;
        if ((m.indexOf('busy') >= 0 || m.indexOf('only after the previous callback') >= 0)
          && attempt < 2) {
          const gap: number = BUSY_BACKOFF_MS[attempt];
          Logger.add('[老钥匙] 写入瞬态失败（' + m + '），' + gap + 'ms 后重写');
          await LegacyAuthImpl.sleep(gap);
          continue;
        }
        throw new Error('控车帧写入失败：' + m);
      }
    }
    if (!written) {
      throw new Error('控车帧写入失败：多次重试仍 busy');
    }
    return this.waitExec(usedSeq);
  }

  /**
   * 等执行结果帧：0x24E5（code 在 raw 字节 5）或 0x3D（执行确认）。
   * @param seq 本次发出的 ctrl 序号（仅用于回执文案）
   */
  private async waitExec(seq: number): Promise<string> {
    const base: number = BleDownlink.rxCursor();
    const t0: number = Date.now();
    while (Date.now() - t0 < 3000) {
      await LegacyAuthImpl.sleep(100);
      const fE5 = BleDownlink.frameAfter(DownCmd.CTRL, base);
      if (fE5 !== null && fE5.raw.length >= 12) {
        const code: number = LegacyAuthImpl.byteAt(fE5.raw, 5);
        Logger.add('[老钥匙] << 24E5 cmdEcho=0x' + LegacyAuthImpl.hex2(LegacyAuthImpl.byteAt(fE5.raw, 4))
          + ' code=' + code + ' seq=' + seq + ' ' + fE5.raw);
        if (code === 1) {
          return '车机执行成功（0x24E5 code=1，seq=' + seq + '）';
        }
        throw new Error('车机拒绝执行：code=' + code + '（帧 ' + fE5.raw + '）');
      }
      const f3d = BleDownlink.frameAfter(DownCmd.CTRL2, base);
      if (f3d !== null) {
        return '车机确认已执行（0x3D，seq=' + seq + '）';
      }
    }
    throw new Error('车机未回执行结果帧（3s 超时）');
  }

  /**
   * 会话保鲜：闲置超阈值且连接活着 → 新一轮 KA 交换（重置会话计时，同时换新密钥）。
   * 由 GattProbe 心跳拍调用；返回是否发了保鲜帧（发了就不再发设备名心跳）。
   */
  async keepaliveIfNeeded(dev: ble.GattClientDevice,
                          sendChar: ble.BLECharacteristic): Promise<boolean> {
    if (this.session === null || this.running) { return false; }
    if (Date.now() - this.lastAuthOkAt < LEGACY_KEEPALIVE_MS) { return false; }
    Logger.add('[老钥匙] 会话闲置超 5 分钟 → 新一轮 KA 交换保鲜');
    const key: number[] | null = await this.kaExchange(dev, sendChar);
    if (key !== null && this.session !== null) {
      this.session.key = key;
    }
    this.lastAuthOkAt = Date.now();
    return true;
  }

  // ── 底层收发 ─────────────────────────────────────────────────────────
  /**
   * 写特征（带 busy 退避重试）。
   * ★ 为什么要重试：布防探测的 CCCD 订阅与认证写会撞车，实测连出 3 次
   *   "The operation is busy"（06:52:33 实录）—— 不重试的话整轮认证白跑 6s。
   */
  private async write(dev: ble.GattClientDevice,
                      sendChar: ble.BLECharacteristic,
                      bytes: Uint8Array): Promise<boolean> {
    const backoff: number[] = [200, 600, 1200];
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        sendChar.characteristicValue = bytes.buffer;
        await dev.writeCharacteristicValue(sendChar, ble.GattWriteType.WRITE);
        Logger.add('[老钥匙] >> ' + bytes.length + 'B ' + LegacyFrames.bytesHex(bytes));
        return true;
      } catch (e) {
        const m: string = (e as Error).message;
        if ((m.indexOf('busy') >= 0 || m.indexOf('not complete') >= 0
          || m.indexOf('not established') >= 0) && attempt < 2) {
          await LegacyAuthImpl.sleep(backoff[attempt]);
          continue;
        }
        Logger.add('[老钥匙] 写特征失败：' + m);
        return false;
      }
    }
    return false;
  }

  /** 等指定命令码应答（水位线口径，与 BleHandshakeProbe.sendAndWait 同款）。 */
  private async sendAndWait(dev: ble.GattClientDevice,
                            sendChar: ble.BLECharacteristic,
                            hex: string,
                            expect: number,
                            timeoutMs: number): Promise<boolean> {
    const base: number = BleDownlink.rxCursor();
    if (!(await this.write(dev, sendChar, LegacyFrames.hexToBytes(hex) ?? new Uint8Array(0)))) {
      return false;
    }
    const t0: number = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await LegacyAuthImpl.sleep(100);
      if (BleDownlink.seenCmd(expect, base)) {
        return true;
      }
    }
    Logger.add('[老钥匙] ✗ 等待 0x' + LegacyAuthImpl.hex2(expect) + ' 超时');
    return false;
  }

  /** 等 0x21 认证帧并解析 code（A5 5A 21 E2 <code>，code 在 raw 字节 4）。 */
  private async waitAuth(base: number): Promise<{ code: number; raw: string } | null> {
    const t0: number = Date.now();
    while (Date.now() - t0 < AUTH_WAIT_MS) {
      await LegacyAuthImpl.sleep(100);
      const fr = BleDownlink.frameAfter(DownCmd.AUTH, base);
      if (fr !== null) {
        let code = -1;
        if (fr.raw.length >= 10) {
          const v: number = parseInt(fr.raw.substring(8, 10), 16);
          if (!isNaN(v)) { code = v; }
        }
        Logger.add('[老钥匙] 收到认证帧 ' + fr.raw + ' → code=' + code);
        return { code: code, raw: fr.raw };
      }
    }
    return null;
  }

  /** hex 字符串 → 字节（不足长度返回空数组）。 */
  static unhex(h: string): Uint8Array {
    return LegacyFrames.hexToBytes(h) ?? new Uint8Array(0);
  }

  static byteAt(rawHex: string, byteIdx: number): number {
    const v: number = parseInt(rawHex.substring(byteIdx * 2, byteIdx * 2 + 2), 16);
    return isNaN(v) ? -1 : v;
  }

  static hex2(v: number): string {
    const s: string = (v & 0xFF).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  static sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => { setTimeout(() => resolve(), ms); });
  }
}

export const LegacyAuth = new LegacyAuthImpl();
