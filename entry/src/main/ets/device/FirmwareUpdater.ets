import { fileIo } from '@kit.CoreFileKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BleCtl } from './BleCtl';

/* ══════════════════════════════════════════════════════════════════════
 * FirmwareUpdater —— 通过 BLE 把固件写进 ESP32（A/B 双槽，OTA 写非运行槽）
 * ──────────────────────────────────────────────────────────────────────
 * 协议（与固件 blectl.cpp 对齐，v1.66 起支持）：
 *   B:<size>:<md5>          → OTA:READY:<size> / ERR:size|busy|nopart|auth
 *   0x01|seq(4B LE)|data     → 分片写，单帧 data ≤ 500 字节（OTA_DATA_MAX）
 *   E:<md5>                 → OTA:OK / ERR:short|md5|end<e>|set<e> / ERR:idle
 *
 * 几个硬约束（都是固件侧的实现决定的）：
 *   · 分片帧第一字节必须是 0x01，后面 4 字节 seq（固件目前不校验顺序，但留着）；
 *   · B: 之后固件会把连接间隔锁到 30ms 并暂停走近/离开判定；
 *   · **设备侧 120 秒收不到分片就把这次会话作废**（2026-12-13 从 30 秒放宽），
 *     之后 `E:` 会回 `ERR:idle` —— 所以断链之后要尽快把 E: 补上；
 *   · 校验通过后才切槽重启 —— 中途失败不影响当前固件。
 *
 * ★ 2026-12-13 真机两次失败（1.92 的 `ERR:begin:unknown`、1.95 的 `ERR:idle`）：
 *   两次都是「**链路在 B: 之后 / 传完 99% 时断一次**」这一件事引起的。
 *   这里做了三层兜底：
 *     ① 每次断链都等回连（不烧重试次数）；
 *     ② `E:` 单独重试 90 秒（设备会话有 120 秒窗口），断链回来还能补上；
 *     ③ 仍旧 ERR:idle/ERR:noresp/ERR:short 时**自动整包重来一次**（不用人点）。
 * ══════════════════════════════════════════════════════════════════════ */

const DOMAIN: number = 0x0C4B;
const TAG: string = 'OtaUp';
const OTA_DATA_MAX: number = 500;
const MD5_STEP: number = 65536;
/** 设备侧会话窗口（固件 v1.96：120 秒无分片才作废）。这里留够余量。 */
const SESSION_MS: number = 120000;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function hexOf(b: Uint8Array): string {
  const CH: string = '0123456789abcdef';
  let s: string = '';
  for (let i = 0; i < b.length; i++) {
    const v: number = b[i] & 0xFF;
    s += CH.charAt(v >> 4) + CH.charAt(v & 0x0F);
  }
  return s;
}

/** 选好的固件文件（读进内存 + 算好 MD5） */
export class FirmwareFile {
  uri: string = '';
  name: string = '';
  size: number = 0;
  md5: string = '';
  buf: ArrayBuffer | null = null;

  /** 人看的摘要："carkey-c3-merged.bin · 1.12 MB · md5 3f2a…" */
  summary(): string {
    return this.name + ' · ' + FirmwareFile.mb(this.size) + ' MB · md5 ' + this.md5.substring(0, 8) + '…';
  }

  static mb(n: number): string {
    return (n / (1024 * 1024)).toFixed(2);
  }
}

export class FirmwareUpdater {
  /** ★ 2026-12-14：本轮升级里「断链后抓设备日志」做过没有（整轮只抓一次，别刷屏） */
  private static diagDone: boolean = false;
  /** 读文件 + 算 MD5。1~2MB 直接放内存，够用。 */
  static async load(uri: string): Promise<FirmwareFile> {
    const f: FirmwareFile = new FirmwareFile();
    f.uri = uri;
    const slash: number = uri.lastIndexOf('/');
    f.name = slash >= 0 ? uri.substring(slash + 1) : uri;

    const fp = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
    try {
      const st = fileIo.statSync(fp.fd);
      f.size = st.size;
      if (f.size <= 0) {
        throw new Error('empty file');
      }
      const buf = new ArrayBuffer(f.size);
      let got: number = 0;
      while (got < f.size) {
        const n: number = fileIo.readSync(fp.fd, buf, { offset: got, length: f.size - got });
        if (n <= 0) {
          break;
        }
        got += n;
      }
      if (got !== f.size) {
        throw new Error('short read ' + got + '/' + f.size);
      }
      f.buf = buf;
      f.md5 = await FirmwareUpdater.md5Hex(buf);
    } finally {
      fileIo.closeSync(fp);
    }
    hilog.info(DOMAIN, TAG, 'loaded %{public}s size=%{public}d md5=%{public}s',
      f.name, f.size, f.md5);
    return f;
  }

  static async md5Hex(buf: ArrayBuffer): Promise<string> {
    const md = cryptoFramework.createMd('MD5');
    const total: number = buf.byteLength;
    for (let off = 0; off < total; off += MD5_STEP) {
      const len: number = Math.min(MD5_STEP, total - off);
      await md.update({ data: new Uint8Array(buf.slice(off, off + len)) });
    }
    const out: cryptoFramework.DataBlob = await md.digest();
    return hexOf(out.data);
  }

  /**
   * 真正刷写。返回 'OTA:OK' 或 'ERR:...'（设备回的错误码原样带回，便于界面直接显示）。
   *
   * ★ 2026-12-13：整包最多试两轮。第一轮死在「会话过期 / 链路没回来」这类
   *   **可重试** 的错误上时，自动清掉设备会话再来一轮 —— 不用人再点一次。
   */
  static async flash(fw: FirmwareFile, ble: BleCtl,
                     onProgress: (done: number, total: number) => void,
                     onNote: (s: string) => void): Promise<string> {
    if (fw.buf === null || fw.size <= 0) {
      return 'ERR:nofile';
    }
    if (!ble.isConnected()) {
      return 'ERR:notconn';
    }
    FirmwareUpdater.diagDone = false;
    /* 分片大小受 MTU 限制：一帧 = 5 字节头 + data ≤ MTU-3。
       固件单帧上限 500，所以取 min(500, mtu-8)。 */
    /* ★ 2026-12-13（真机：「这次 OTA mtu23 太小，自动就拒绝了」）：
       MTU 停在 23 时不要直接拒 —— 先主动重连几次把 MTU 谈上去（每条新链路
       几乎都能谈到 517）。三次都谈不到才拒绝，并明确告诉用户改走 USB。 */
    if (ble.mtuValue() < 100) {
      onNote('MTU 只有 ' + ble.mtuValue() + '，正在重连重新协商…');
      const raised: boolean = await ble.ensureOtaMtu(100);
      if (!raised) {
        return 'ERR:mtu' + ble.mtuValue();
      }
      onNote('MTU 已协商到 ' + ble.mtuValue());
    }
    const mtu: number = ble.mtuValue();
    let chunk: number = Math.min(OTA_DATA_MAX, mtu - 8);
    if (chunk < 100) {
      return 'ERR:mtu' + mtu;      /* MTU 太小，OTA 会慢到不可用，直接拒绝 */
    }
    hilog.info(DOMAIN, TAG, 'ota start size=%{public}d mtu=%{public}d chunk=%{public}d',
      fw.size, mtu, chunk);

    /* OTA 期间独占通道：停掉 Q:status 轮询（钥匙页的 CAN 轮询由调用方停） */
    ble.setPollsPaused(true);
    let res: string = 'ERR:none';
    try {
      res = await FirmwareUpdater.round(fw, ble, chunk, 1, true, onProgress, onNote);
      if (FirmwareUpdater.retryable(res)) {
        /* ★ 2026-12-13：第二轮**退回带响应写**（不用无响应写）。
           无响应写快但会静默丢包；万一第一轮因此失败，第二轮用最稳的方式把包送完，
           避免"越重来越糟"。 */
        onNote('第一轮失败（' + res + '）→ 清掉设备会话，改用带响应写整包重来一次');
        onProgress(0, fw.size);
        await ble.request('E:0');
        await sleep(1200);
        res = await FirmwareUpdater.round(fw, ble, chunk, 2, false, onProgress, onNote);
      }
      /* ★ 2026-12-13：失败后立刻读一次设备状态。
         `up`（开机秒）突然变小 ⇒ 设备在中途重启过（这正是"会话凭空消失"的一种来路）；
         otaWr 还能看出设备到底收了多少字节。这一段是给下一次排障用的。 */
      if (res !== 'OTA:OK') {
        const probe: string | null = await ble.request('Q:status');
        if (probe !== null) {
          onNote('收尾状态：otaSt=' + FirmwareUpdater.field(probe, 'otaSt') +
            ' otaWr=' + FirmwareUpdater.field(probe, 'otaWr') +
            ' / up=' + FirmwareUpdater.field(probe, 'up') + 's' +
            ' / drop=' + (FirmwareUpdater.field(probe, 'otaDrop').length > 0
              ? FirmwareUpdater.field(probe, 'otaDrop') : '?') +
            ' wait=' + (FirmwareUpdater.field(probe, 'otaWait').length > 0
              ? FirmwareUpdater.field(probe, 'otaWait') : '?'));
        }
      }
      return res;
    } catch (e) {
      const err = e as Error;
      hilog.error(DOMAIN, TAG, 'ota exception %{public}s', err.message);
      return 'ERR:exc';
    } finally {
      ble.setPollsPaused(false);
    }
  }

  /** 这些错误重来一次有意义（会话没了 / 链路没回来 / 少写了几片） */
  private static retryable(r: string): boolean {
    /* ★ 2026-12-14（审查）：固件回的是带计数的 `ERR:short1138624/1138624`，
       以前用 `r === 'ERR:short'` 严格相等，**最常见的短写失败永远不匹配** ——
       「自动整包重来一次」的兜底在最需要它的那条错误上从没生效过。 */
    return r === 'ERR:idle' || r === 'ERR:noresp' || r === 'ERR:linklost' ||
      r.indexOf('ERR:short') === 0 || r.indexOf('ERR:write@') === 0;
  }

  /** 一轮完整的 B: → 分片 → E: */
  private static async round(fw: FirmwareFile, ble: BleCtl, chunk: number, roundNo: number,
                             wnr: boolean,
                             onProgress: (done: number, total: number) => void,
                             onNote: (s: string) => void): Promise<string> {
    /* ★ 先自报一下设备底细：版本 / 分区槽 / MTU。
       真机排查时「装的是不是新固件」永远第一个要确认，让日志自己说。 */
    const st: string | null = await ble.request('Q:status');
    if (st !== null) {
      const ver: string = FirmwareUpdater.field(st, 'ver');
      const run: string = FirmwareUpdater.field(st, 'otaRun');
      const nxt: string = FirmwareUpdater.field(st, 'otaNext');
      const upS: string = FirmwareUpdater.field(st, 'up');
      onNote('设备 ' + (ver.length > 0 ? ver : '?') +
        ' / 槽 ' + (run.length > 0 ? run : '?') + '→' + (nxt.length > 0 ? nxt : '无') +
        ' / MTU ' + ble.mtuValue() +
        ' / 已开机 ' + (upS.length > 0 ? upS : '?') + 's');
    }

    /* ★ 2026-12-14：记下这一轮的「丢片计数」起点（`B:` 会把它清 0）。
       对账时只要它涨，就说明设备漏收了**中间**某片 —— 固件是按到达顺序追加写的，
       镜像从那一刻起已经错位，续传只会叠加重复，必须整轮重来。 */
    let lastDrop: number = 0;
    if (st !== null) {
      const d0: number = Number.parseInt(FirmwareUpdater.field(st, 'otaDrop'), 10);
      if (!Number.isNaN(d0)) {
        lastDrop = d0;
      }
    }
    /* ══════════════════════════════════════════════════════════════════
     * B: —— 设备会先回 OTA:READY，然后**手机那条链路会断一次**（已知现象）。
     * 旧代码的重试没等回连，8 次（约 5 秒）全打在死链路上；现在给 40 秒预算，
     * 断链就等回连，ERR:busy 先 E:0 再重来。
     * ══════════════════════════════════════════════════════════════════ */
    const beginDeadline: number = Date.now() + 40000;
    let ready: string | null = null;
    let busyAborts: number = 0;
    let lastWhy: string = '';
    let downNoted: boolean = false;
    let attempt: number = 0;
    while (Date.now() < beginDeadline) {
      if (!ble.isReady()) {
        if (!downNoted) {
          downNoted = true;
          onNote('B: 链路断开，等回连（固件在 B: 之后会断一次链，已知）…');
        }
        await sleep(400);
        continue;
      }
      downNoted = false;
      attempt++;
      ready = await ble.request('B:' + fw.size + ':' + fw.md5);
      if (ready !== null) {
        const t: string = ready.trim();
        if (t.indexOf('OTA:READY') === 0) {
          break;
        }
        if (t.indexOf('ERR:busy') === 0 && busyAborts < 4) {
          busyAborts++;
          onNote('设备停在上一轮升级状态（第 ' + busyAborts + ' 次中止），先 E:0 再重来');
          await ble.request('E:0');
          await sleep(1200);
          ready = null;
          continue;
        }
        return t;                 /* 其它错误（size/nopart/auth）直接回给界面 */
      }
      lastWhy = ble.lastErrText();
      onNote('B: 没回音（' + lastWhy + '），第 ' + attempt + ' 次');
      await sleep(700);
    }
    if (ready === null) {
      return 'ERR:begin:' + (lastWhy.length > 0 ? lastWhy : 'timeout');
    }
    const r: string = ready.trim();
    if (r.indexOf('OTA:READY') !== 0) {
      return r.length > 0 ? r : 'ERR:badresp';
    }

    /* ★ 2026-12-13：READY 之后设备会断一次链（已知现象），这里**等链路回来再开刷**。
       设备侧 120 秒收不到分片就把这次 OTA 会话作废（`E:` 会回 `ERR:idle`），
       所以最多等 20 秒；等不回来就直接报 ERR:linklost，别再往死链路上灌 1MB。 */
    onNote('设备已就绪，等它把 flash 擦好…');
    const waitUntil: number = Date.now() + 20000;
    while (Date.now() < waitUntil && !ble.isReady()) {
      await sleep(300);
    }
    if (!ble.isReady()) {
      return 'ERR:linklost';
    }
    await sleep(1500);              // 擦除 + 调连接参数，别抢这几百毫秒

    const total: number = fw.size;
    let off: number = 0;
    let seq: number = 0;
    let workChunk: number = chunk;
    /* ══════════════════════════════════════════════════════════════════
     * ★ 2026-12-13：先探一帧，确认设备到底收不收「无响应写」。
     *   旧固件的控制特征只有 PROPERTY_WRITE，写 WRITE_NO_RESPONSE 要么被栈拒
     *   （返回 false），要么被设备静默丢弃（otaWr 不动）。两种都当场判掉，
     *   本轮直接退回带响应写 —— 不让 1MB 白传一遍才发现。
     * ══════════════════════════════════════════════════════════════════ */
    let useWnr: boolean = wnr;
    if (useWnr) {
      const plen: number = Math.min(chunk, total);
      /* ══════════════════════════════════════════════════════════════════
       * ★★★ 2026-12-14（真机：「无响应写被拒（direct）→ 本轮改用带响应写」，
       *     1.08 MB 的包从 55 秒变成 143 秒）：
       *
       * 探测**必须等链路真的可写**再做。`READY` 之后设备那段（切 CPU 频率、
       * 开始擦 flash、请求 15~30ms 间隔 / DLE / 2M PHY）常常让链路断一次；
       * 这段时间 App 正在「记地址直连」重连，`BleCtl.chr` 还是 null ——
       * `writeRawOta()` 在入口就 `return false`，一次 try 都没进，
       * `lastErr` 还停在重连态的 `'direct'`。
       * 旧代码不看这个状态，6 次探测（1.5 秒）全打在这个空窗上，于是把
       * 「链路还没回来」误判成「设备不支持无响应写」，整轮退化成带响应写
       * —— 功能没问题，但慢 2.6 倍。
       *
       * 现在：先等 `isReady()`（最多 25 秒，判据与 chunkWithRetry 完全一致），
       * 空窗期间**不计探测次数**；只有「链路就绪、写也确实被拒」才回退。
       * 链路一直不回来就直接报 ERR:linklost，不去写 1MB 再说。
       * ══════════════════════════════════════════════════════════════════ */
      const probeDeadline: number = Date.now() + 25000;
      let pOk: boolean = false;
      let pTries: number = 0;
      let waitNoted: boolean = false;
      while (!pOk && pTries < 6 && Date.now() < probeDeadline) {
        if (!ble.isReady()) {
          if (!waitNoted) {
            waitNoted = true;
            onNote('链路在重连（READY 之后设备会断一次），等它可写再探无响应写…');
          }
          await sleep(250);
          continue;                 /* 空窗不算探测次数 */
        }
        pTries++;
        pOk = await FirmwareUpdater.sendChunk(ble, fw, 0, plen, 0, true);
        if (!pOk) {
          await sleep(250);
        }
      }
      if (!pOk) {
        if (!ble.isReady()) {
          onNote('链路 25 秒没回来 → 放弃本轮（设备侧会话 120 秒后自清）');
          return 'ERR:linklost';
        }
        useWnr = false;
        onNote('无响应写被拒（' + ble.lastErrText() + '）→ 本轮改用带响应写');
      } else {
        /* ② 对账：发完立刻读 otaWr 必然还是 0（主循环要等一拍才落盘），
              最多等 2 秒；期间链路可能断一次，读失败就继续等。 */
        let wrp: number = -1;
        for (let k = 0; k < 8; k++) {
          await sleep(250);
          const stp: string | null = await ble.request('Q:status');
          if (stp === null) {
            continue;
          }
          const v: number = Number.parseInt(FirmwareUpdater.field(stp, 'otaWr'), 10);
          if (!Number.isNaN(v)) {
            wrp = v;
            if (v >= plen) {
              break;
            }
          }
        }
        if (wrp < 0) {
          /* ★ 2026-12-14（审查）：8 次 Q:status 全失败 = 设备位置**未知**。
             以前这种情况会走「设备丢了」分支，从 0 重发首片；可首片其实可能已经写进去了
             （固件按到达顺序追加）→ 首片两份 → 传完必 ERR:short，1 MB 白传。
             状态未知就不猜：清会话、整轮重来（第二轮用带响应写）。 */
          onNote('探测后没读到 otaWr（链路在抖），设备位置无法确认 → 清会话整轮重来');
          await ble.request('E:0');
          return 'ERR:idle';
        }
        if (wrp > 0 && wrp < plen) {
          /* 不是整片边界，说明设备状态已经乱了（正常只会是 0 或 plen） */
          onNote('otaWr=' + wrp + ' 不是整片边界（设备状态异常）→ 清会话整轮重来');
          await ble.request('E:0');
          return 'ERR:idle';
        }
        if (wrp < plen) {
          /* wrp == 0：探测帧确实没进设备，从 0 改用带响应写是安全的 */
          useWnr = false;
          onNote('无响应写被设备侧丢了（otaWr=0）→ 本轮改用带响应写');
        } else {
          off = plen;
          seq = 1;
          onProgress(off, total);
        }
      }
    }
    /* ★ 2026-12-13（真机 10:09 现场）：一路"成功"传到 100%，设备侧 otaWr 却停在
       106000 字节（10%），120 秒后会话自中止 → E: 回 ERR:idle。
       现在定期拿设备的 otaWr 对账：落后就先等它追、追不上才从设备位置续传。 */
    let lastCheck: number = Date.now();
    let sinceCheck: number = 0;
    /* 对账窗口必须 ≤ 设备队列容量（48 片 / 24 KB）。取 24 片 = 12 KB，
       即使设备一拍都没搬，在途量也不会超过半个队列。 */
    const CHECK_EVERY: number = 24;
    const LAG_BYTES: number = 8 * chunk;
    let lastMtu: number = 0;
    while (off < total) {
      /* ★ 2026-12-14（审查）：分片尺寸要能**回升**，下限也不能比 ATT 载荷大。
         原来 `cap = max(20, mtu-8)` 且只降不升：
           · 重连瞬间 MTU 退回 23 → cap=20 → 帧长 5+20=25 > 20 字节载荷 → 每片必失败；
           · MTU 恢复 517 后 `workChunk` 也永远停在 20 → 1 MB 要 5 万帧，必然超窗。 */
      const mtuNow: number = ble.mtuValue();
      const cap: number = Math.max(5, Math.min(OTA_DATA_MAX, mtuNow - 8));
      if (mtuNow > lastMtu && mtuNow >= 100) {
        workChunk = Math.min(chunk, cap);      /* MTU 谈回来了 → 尺寸回到上限 */
      }
      lastMtu = mtuNow;
      if (workChunk > cap) {
        workChunk = cap;
      }
      let len: number = Math.min(workChunk, total - off);
      let ok: boolean = await FirmwareUpdater.chunkWithRetry(ble, fw, off, len, seq, 45000, useWnr, onNote);
      /* 还是不行就降级重试：真机上首次 500 字节帧失败过（ERR:write@0），
         缩小帧往往就过 —— 顺便把原因写进日志，下一次一定能定位。
         下限 5：MTU 23 时许可的是 15，这里只是兜底，不会发出超过载荷的帧。 */
      while (!ok && workChunk > 5) {
        workChunk = Math.max(5, Math.floor(workChunk / 2));
        if (workChunk > cap) workChunk = cap;
        len = Math.min(workChunk, total - off);
        onNote('第 ' + off + ' 字节仍失败（' + ble.lastErrText() + '）→ 降到 ' + workChunk + ' 字节/片');
        ok = await FirmwareUpdater.chunkWithRetry(ble, fw, off, len, seq, 30000, useWnr, onNote);
      }
      if (!ok) {
        return 'ERR:write@' + off + ':' + ble.lastErrText();
      }
      off += len;
      seq++;
      onProgress(off, total);
      if ((seq & 0x0F) === 0) {
        await sleep(0);      /* 每 16 片让出一次事件循环，界面才能刷进度 */
      }

      /* ══════════════════════════════════════════════════════════════
       * 进度对账（每 24 片 = 12 KB，或每 1 秒一次）
       *
       * ★ 2026-12-13：无响应写没有 ACK，唯一的可靠性来源就是这条对账。
       *   窗口取 24 片（= 设备队列的一半），保证"在途量"永远撞不满队列。
       *   落后不立刻回退，而是**先等设备追上来**（背压），追不上才从
       *   设备写到的位置重发（设备的镜像是连续前缀，所以重发是安全的）。
       * ══════════════════════════════════════════════════════════════ */
      sinceCheck++;
      if (sinceCheck >= CHECK_EVERY || Date.now() - lastCheck > 1000) {
        sinceCheck = 0;
        lastCheck = Date.now();
        if (ble.isReady()) {
          const st2: string | null = await ble.request('Q:status');
          if (st2 !== null) {
            let stt: number = Number.parseInt(FirmwareUpdater.field(st2, 'otaSt'), 10);
            let wr: number = Number.parseInt(FirmwareUpdater.field(st2, 'otaWr'), 10);
            if (stt === 0) {
              onNote('设备侧会话已关（otaSt=0，otaWr=' + wr + '）→ 放弃本轮');
              return 'ERR:idle';
            }
            /* ★★★ 2026-12-14（审查）：**丢片就不能再续传**。
               固件按到达顺序追加写，队列满时丢的是中间某片，后面的片会整体前移 ——
               从那一刻起设备里的镜像已经错位，`off = wr` 重发只会叠加重复。
               唯一的正确恢复是清会话整轮重来（第二轮用带响应写，不会再丢）。 */
            const drp: number = Number.parseInt(FirmwareUpdater.field(st2, 'otaDrop'), 10);
            if (!Number.isNaN(drp) && drp > lastDrop) {
              onNote('设备丢片（otaDrop ' + lastDrop + '→' + drp + '，镜像已错位）→ 清会话整轮重来');
              lastDrop = drp;
              await ble.request('E:0');
              return 'ERR:idle';
            }
            /* 落后太多 = 设备队列开始积压：等它写上来（最多 3 秒） */
            if (!Number.isNaN(wr) && wr + LAG_BYTES < off) {
              for (let w = 0; w < 30 && (off - wr) > LAG_BYTES; w++) {
                await sleep(100);
                const s3: string | null = await ble.request('Q:status');
                if (s3 === null) {
                  break;
                }
                const stt3: number = Number.parseInt(FirmwareUpdater.field(s3, 'otaSt'), 10);
                const wr3: number = Number.parseInt(FirmwareUpdater.field(s3, 'otaWr'), 10);
                if (stt3 === 0) {
                  onNote('设备侧会话已关（otaWr=' + wr3 + '）→ 放弃本轮');
                  return 'ERR:idle';
                }
                if (!Number.isNaN(wr3)) {
                  wr = wr3;
                }
              }
            }
            if (!Number.isNaN(wr) && wr + LAG_BYTES < off) {
              onNote('设备只收到 ' + wr + ' 字节（我们已发 ' + off + '）→ 从设备位置续传');
              off = wr;
              onProgress(off, total);
              await sleep(300);
            }
          }
        }
      }
    }

    /* 固件主循环每拍只搬 8 片（OTA_QDEPTH=24/48），最后几片可能还压在队列里。
       ★ 2026-12-14（真机 ERR:short1130300/1130800 = 少整整一片）：
       以前固定 sleep(600) 就发 E:，然后靠设备算完 md5 回 ERR:short 来发现"少一片"。
       那种丢片是**链路断开时正在发的那一片**丢的 —— 只有 500 字节，远小于
       LAG_BYTES(4 KB) 的容差，中途对账根本看不见。
       现在发 E: 之前做一次**精确收尾对账**：等 otaWr 连续 3 次不变，再和 total 比；
       少了就直接 E:0 + 整轮重来（第二轮带响应写，不会再丢），
       既省掉设备算 md5 的那几秒，也把原因写清楚。 */
    {
      let lastWr: number = -1;
      let stable: number = 0;
      let wrEnd: number = -1;
      const t0: number = Date.now();
      while (Date.now() - t0 < 8000) {
        const s: string | null = await ble.request('Q:status');
        if (s === null) {
          await sleep(250);
          continue;
        }
        const stt: number = Number.parseInt(FirmwareUpdater.field(s, 'otaSt'), 10);
        if (stt === 0) {
          onNote('收尾对账：设备侧会话已关 → 放弃本轮');
          return 'ERR:idle';
        }
        const w: number = Number.parseInt(FirmwareUpdater.field(s, 'otaWr'), 10);
        if (!Number.isNaN(w)) {
          wrEnd = w;
          if (w === lastWr) {
            stable++;
          } else {
            stable = 0;
            lastWr = w;
          }
          if (stable >= 3) {
            break;                 /* 连续 3 次不变 ≈ 队列已排空 */
          }
        }
        await sleep(300);
      }
      if (wrEnd >= 0 && wrEnd !== total) {
        onNote('收尾对账：设备只写了 ' + wrEnd + '/' + total +
          '（差 ' + (total - wrEnd) + ' 字节）→ 清会话整轮重来');
        await ble.request('E:0');
        return 'ERR:idle';
      }
      if (wrEnd < 0) {
        onNote('收尾对账读不到 otaWr → 让设备自己校验（可能会回 ERR:short）');
      }
    }

    /* ══════════════════════════════════════════════════════════════════
     * E: —— 真机两次都是**上传到 99~100% 时链路断一次**（重擦/写尾块时主循环
     * 被 flash 占住，超过链路监督超时）。E: 只发一次的话，断链那一下就没了。
     * 现在等链路回来、最多重试 90 秒（设备侧窗口 120 秒）。
     * ══════════════════════════════════════════════════════════════════ */
    const eDeadline: number = Date.now() + 90000;
    let fin: string | null = null;
    let eTries: number = 0;
    while (Date.now() < eDeadline) {
      if (!ble.isReady()) {
        await sleep(400);
        continue;
      }
      eTries++;
      fin = await ble.request('E:' + fw.md5);
      if (fin !== null) {
        break;
      }
      if (eTries === 1) {
        onNote('E: 没回音（' + ble.lastErrText() + '），等链路回来继续补…');
      }
      await sleep(800);
    }
    if (fin === null) {
      return 'ERR:noresp';
    }
    const f: string = fin.trim();
    hilog.info(DOMAIN, TAG, 'ota finish round=%{public}d -> %{public}s', roundNo, f);
    return f;
  }

  /** 从扁平 JSON 里抠一个字符串字段（只需要 'ver'/'otaRun' 这种短字段） */
  private static field(json: string, key: string): string {
    const pat: string = '"' + key + '":';
    const i: number = json.indexOf(pat);
    if (i < 0) {
      return '';
    }
    let s: number = i + pat.length;
    if (json.charAt(s) === '"') {
      s++;
      const e: number = json.indexOf('"', s);
      return e > s ? json.substring(s, e) : '';
    }
    let e: number = s;
    while (e < json.length) {
      const c: string = json.charAt(e);
      if (c === ',' || c === '}' || c === ']') {
        break;
      }
      e++;
    }
    return json.substring(s, e).trim();
  }

  /**
   * ★ 2026-12-14：断链回连后抓一次设备侧最近日志里的断链记录。
   * 设备把原因写成 `phone gone AA:BB:… 45s r=0x16`：
   *   `0x16` = 本机主动断（我们踢的）/ `0x08` = 监督超时 / `0x3B` = 参数不可接受。
   * 这几行进操作记录（App 落盘），下次不用赶在断电前抢救日志。
   */
  private static async dumpDropReason(ble: BleCtl, onNote: (s: string) => void): Promise<void> {
    try {
      const t: string | null = await ble.request('Q:log');
      if (t === null || t.length === 0) {
        return;
      }
      const lines: string[] = t.split('\n');
      const keep: string[] = [];
      for (let i = 0; i < lines.length && keep.length < 3; i++) {
        const s: string = lines[i].trim();
        if (s.indexOf('phone gone') >= 0 || s.indexOf('kick unenc') >= 0 ||
            s.indexOf('auth 0x06') >= 0) {
          keep.push(s);
        }
      }
      if (keep.length === 0) {
        onNote('设备日志里还没有断链记录（可能被环刷掉了）');
        return;
      }
      for (let i = 0; i < keep.length; i++) {
        onNote('设备断链：' + keep[i]);
      }
    } catch (e) {
      /* 诊断失败不影响升级 */
    }
  }

  /** 发一片：0x01 | seq(4B LE) | data。wnr=true 走无响应写（OTA 提速）。 */
  private static async sendChunk(ble: BleCtl, fw: FirmwareFile, off: number,
                                 len: number, seq: number, wnr: boolean): Promise<boolean> {
    const src = new Uint8Array(fw.buf as ArrayBuffer);
    const frame = new Uint8Array(5 + len);
    frame[0] = 0x01;
    frame[1] = seq & 0xFF;
    frame[2] = (seq >> 8) & 0xFF;
    frame[3] = (seq >> 16) & 0xFF;
    frame[4] = (seq >> 24) & 0xFF;
    frame.set(src.subarray(off, off + len), 5);
    return wnr ? ble.writeRawOta(frame) : ble.writeBinary(frame);
  }

  /**
   * 在同一偏移上重试到「成功」或「超时」。
   * 关键场景：链路断了要等回连；设备写得慢（擦 flash）也要继续等。
   * 预算 45 秒 —— 必须小于设备侧 120 秒的会话窗口。
   */
  private static async chunkWithRetry(ble: BleCtl, fw: FirmwareFile, off: number,
                                      len: number, seq: number, budgetMs: number,
                                      wnr: boolean,
                                      onNote: (s: string) => void): Promise<boolean> {
    const t0: number = Date.now();
    let firstFail: number = 0;
    while (Date.now() - t0 < budgetMs) {
      /* ★ 用 isReady() 而不是 isConnected()：重连后服务发现没做完的那 1 秒里，
         `connected` 已经是 true、特征句柄还是空的，这时候写出去会**静默丢包**
         （真机表现：传了两分半，设备 otaWr 一直是 0）。 */
      if (!ble.isReady()) {
        if (firstFail === 0) {
          firstFail = Date.now();
          onNote('链路断开，等待回连（第 ' + off + ' 字节）…');
        }
        /* 设备侧 120 秒收不到分片才作废；这里 60 秒没回来就别再傻等。 */
        if (Date.now() - firstFail > 60000) {
          onNote('链路 60 秒没回来：设备侧会话大概率已作废');
          return false;
        }
        await sleep(200);
        continue;
      }
      /* ★ 2026-12-14：断过链、又回连上来的第一拍，抓一次设备侧最近日志。
         设备会把断链原因写成 `phone gone AA:.. r=0x16`（0x16 = 我们本机踢的、
         0x08 = 监督超时、0x3B = 参数不可接受）。这几行会落进操作记录，
         下次再出问题不用断电前抢救日志。整轮只抓一次。 */
      if (firstFail !== 0 && !FirmwareUpdater.diagDone) {
        FirmwareUpdater.diagDone = true;
        await FirmwareUpdater.dumpDropReason(ble, onNote);
      }
      const ok: boolean = await FirmwareUpdater.sendChunk(ble, fw, off, len, seq, wnr);
      if (ok) {
        return true;
      }
      if (firstFail === 0) {
        firstFail = Date.now();
        onNote('第 ' + off + ' 字节暂未写通：' + ble.lastErrText() + '（继续重试）');
      }
      await sleep(400);
    }
    return false;
  }

  /** 设备侧会话窗口（给界面提示用） */
  static sessionMs(): number {
    return SESSION_MS;
  }
}
