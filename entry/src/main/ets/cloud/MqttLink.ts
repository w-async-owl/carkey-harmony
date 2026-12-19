import { socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { Logger } from '../common/Logger';
import { WatchCipher } from '../common/WatchCipher';
import { Preferences } from '../common/Preferences';

/**
 * ★ v42：极简 MQTT v3.1.1 客户端（over TLS）—— 车况推送验证版。
 *
 * 依据 pyBYD（海外版）_mqtt.py 的接入公式，对国内 broker 实测：
 *   · broker：CloudController 探针从 /app/emqAuth/getEmqBrokerIp 拿（tsp/dynasty/iot 三条）
 *   · username = user_id（superId 优先）
 *   · password = "{ts秒}" + md5_hex(sign_token + clientId + user_id + ts)
 *   · topic 候选订阅：国内前缀未知 → 一次 SUBSCRIBE 多个候选（收到的才作数）
 *   · 载荷 = AES(contentKey) 密文 → 解密 JSON（本版只打日志，接 UI 下一步）
 *
 * 设计取舍：
 *   · MQTT v3.1.1（level=4）而非 v5 —— 包格式简单（无 properties），EMQX 完全兼容；
 *     pyBYD 用 v5 是为了 reason code，验证阶段不需要。
 *   · 手写协议（CONNECT/SUBSCRIBE/PINGREQ/PUBLISH 解析）约 200 行，不引第三方库。
 *   · 断线简单退避重连（5s/10s/30s，上限 60s），keepalive 120s → 60s 发 PINGREQ。
 *   · 收到任何 PUBLISH 先原样打日志（hex+可读+解密尝试），取证优先。
 */

const TAG = '[MQTT]';

/** 订阅候选（国内 topic 前缀未知 → 全押上，按 pyBYD 的 oversea/res/{uid} 变体）。 */
function buildTopicCandidates(userId: string): string[] {
  return [
    'cn/res/' + userId,
    'dilink/res/' + userId,
    'res/' + userId,
    'oversea/res/' + userId,
    'app/res/' + userId,
  ];
}

/** clientId：随机生成一次并持久化（EMQX 要求唯一即可；国内前缀未知，先不含前缀）。 */
function stableClientId(): string {
  let id = Preferences.mqttClientId();
  if (id.length === 0) {
    const seed: string = Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 10);
    id = WatchCipher.md5Hex(seed).substring(0, 24);
    Preferences.setMqttClientId(id);
  }
  return id;
}

function utf8Bytes(s: string): number[] {
  const out: number[] = [];
  const enc = new util.TextEncoder('utf-8');
  const bin = enc.encodeInto(s);
  for (let i = 0; i < bin.length; i++) {
    out.push(bin[i]);
  }
  return out;
}

function remainingLenBytes(n: number): number[] {
  // MQTT Remaining Length 变长编码
  const out: number[] = [];
  let x = n;
  do {
    let d = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) {
      d |= 0x80;
    }
    out.push(d);
  } while (x > 0);
  return out;
}

export class MqttLink {
  private tls: socket.TLSSocket | null = null;
  private running: boolean = false;
  private host: string = '';
  private port: number = 8883;
  private username: string = '';
  private userId: string = '';
  private signToken: string = '';
  private clientId: string = '';
  private backoffMs: number = 5000;
  private pingTimer: number = -1;
  private topics: string[] = [];

  isRunning(): boolean {
    return this.running;
  }

  /**
   * 启动（幂等：已在跑则忽略）。host/port 来自 getEmqBrokerIp 的 emqBroker 字段。
   */
  start(host: string, port: number, username: string, userId: string, signToken: string): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.host = host;
    this.port = port;
    this.username = username;
    this.userId = userId;
    this.signToken = signToken;
    this.clientId = stableClientId();
    this.topics = buildTopicCandidates(userId);
    this.connectOnce();
  }

  stop(): void {
    this.running = false;
    if (this.pingTimer >= 0) {
      clearTimeout(this.pingTimer);
      this.pingTimer = -1;
    }
    if (this.tls !== null) {
      try {
        this.tls.close();
      } catch (e) {
        // 忽略关闭异常
      }
      this.tls = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.running) {
      return;
    }
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 60000);
    Logger.add(TAG + ' ' + wait / 1000 + 's 后重连…');
    setTimeout(() => {
      if (this.running) {
        this.connectOnce();
      }
    }, wait);
  }

  private connectOnce(): void {
    Logger.add(TAG + ' 连接 ' + this.host + ':' + this.port + ' clientId=' + this.clientId);
    const tls: socket.TLSSocket = socket.constructTLSSocketInstance();
    this.tls = tls;
    const opts: socket.TLSSocketOptions = {
      address: { address: this.host, port: this.port },
      secureOptions: {},
    };
    tls.connect(opts).then(() => {
      Logger.add(TAG + ' TLS 已建立 → 发 CONNECT');
      this.backoffMs = 5000;
      this.sendConnect(tls);
      tls.on('message', (value: socket.SocketMessageInfo) => {
        this.onBytes(new Uint8Array(value.message));
      });
      this.startPing(tls);
    }).catch((e: Error) => {
      Logger.add(TAG + ' TLS/connect 失败：' + e.message);
      this.scheduleReconnect();
    });
  }

  private sendAll(tls: socket.TLSSocket, bytes: number[]): void {
    const buf = new ArrayBuffer(bytes.length);
    const view = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) {
      view[i] = bytes[i] & 0xFF;
    }
    tls.send({ data: buf }).catch((e: Error) => {
      Logger.add(TAG + ' send 失败：' + e.message);
    });
  }

  private sendConnect(tls: socket.TLSSocket): void {
    const ts: number = Math.floor(Date.now() / 1000);
    const tsText: string = '' + ts;
    // password = ts + md5_hex(sign_token + clientId + user_id + ts)（pyBYD 公式）
    const pwd: string = tsText + WatchCipher.md5Hex(
      this.signToken + this.clientId + this.userId + tsText);

    const vh: number[] = [];
    // protocol name "MQTT"
    vh.push(0x00, 0x04, 0x4D, 0x51, 0x54, 0x54);
    vh.push(0x04);            // level = 4 (v3.1.1)
    vh.push(0xC2);            // flags: username=1, password=1, cleanSession=1
    vh.push((120 >> 8) & 0xFF, 120 & 0xFF);  // keepalive 120s

    const payload: number[] = [];
    const cid = utf8Bytes(this.clientId);
    payload.push((cid.length >> 8) & 0xFF, cid.length & 0xFF, ...cid);
    const un = utf8Bytes(this.username);
    payload.push((un.length >> 8) & 0xFF, un.length & 0xFF, ...un);
    const pw = utf8Bytes(pwd);
    payload.push((pw.length >> 8) & 0xFF, pw.length & 0xFF, ...pw);

    const all: number[] = [0x10, ...remainingLenBytes(vh.length + payload.length), ...vh, ...payload];
    Logger.add(TAG + ' CONNECT username=' + this.username + ' clientId=' + this.clientId);
    this.sendAll(tls, all);
  }

  private sendSubscribe(tls: socket.TLSSocket): void {
    const body: number[] = [];
    body.push(0x00, 0x01);    // packetId=1
    for (const t of this.topics) {
      const tb = utf8Bytes(t);
      body.push((tb.length >> 8) & 0xFF, tb.length & 0xFF, ...tb);
      body.push(0x00);        // qos 0
    }
    const all: number[] = [0x82, ...remainingLenBytes(body.length), ...body];
    Logger.add(TAG + ' SUBSCRIBE x' + this.topics.length + '（候选前缀全押）');
    this.sendAll(tls, all);
  }

  private startPing(tls: socket.TLSSocket): void {
    if (this.pingTimer >= 0) {
      clearTimeout(this.pingTimer);
    }
    this.pingTimer = setTimeout(() => {
      if (this.running && this.tls === tls) {
        this.sendAll(tls, [0xC0, 0x00]);  // PINGREQ
        this.startPing(tls);
      }
    }, 60000);
  }

  /** 收到字节：解析 MQTT 固定头并分发（逐包处理，不考虑跨包粘包 —— 验证版容忍）。 */
  private onBytes(u8: Uint8Array): void {
    if (u8.length < 2) {
      return;
    }
    const type = (u8[0] >> 4) & 0x0F;
    // remaining length
    let mul = 1;
    let len = 0;
    let o = 1;
    for (;;) {
      const b = u8[o];
      o += 1;
      len += (b & 0x7F) * mul;
      if ((b & 0x80) === 0) {
        break;
      }
      mul *= 128;
      if (o > 6) {
        break;
      }
    }
    if (type === 2) {         // CONNACK
      const rc = u8[o + 1];
      Logger.add(TAG + ' CONNACK returnCode=' + rc + (rc === 0 ? ' ✓ 已连接' :
        ' ✗ 被拒（2=clientId占用 4=账号密码错 5=未授权）'));
      if (rc === 0 && this.tls !== null) {
        this.sendSubscribe(this.tls);
      } else {
        // ★ v53 整晚耗电取证：rc=129 后服务端会断开连接 → 触发 scheduleReconnect →
        //   TLS 建立时 backoffMs 又被重置 5s → 每晚 ~1200 次完整 TLS 握手全部白耗。
        //   凭证公式未被云端接受是**确定性失败**（不是瞬时抖动），重试没有意义。
        //   这里直接停掉自动重试；等凭证问题有突破（拿到下发接口）再由入口重新 start。
        Logger.add(TAG + ' 认证被拒（确定性失败）→ 停止自动重试，避免整晚空耗 TLS 握手');
        this.stop();
      }
      return;
    }
    if (type === 9) {         // SUBACK
      Logger.add(TAG + ' SUBACK ✓ 订阅完成，等待推送…');
      return;
    }
    if (type === 13) {        // PINGRESP
      return;
    }
    if (type === 3) {         // PUBLISH
      // variable header: topic
      const tlen = (u8[o] << 8) | u8[o + 1];
      o += 2;
      let topic = '';
      try {
        topic = new util.TextDecoder('utf-8').decodeToString(u8.slice(o, o + tlen));
      } catch (e) {
        topic = '(decode失败)';
      }
      o += tlen;
      // qos0 无 packetId；payload 到结尾
      const payload = u8.slice(o);
      let hex = '';
      for (let i = 0; i < Math.min(payload.length, 48); i++) {
        hex += ('0' + payload[i].toString(16)).slice(-2);
      }
      Logger.add(TAG + ' ★PUBLISH topic=' + topic + ' len=' + payload.length + ' head=' + hex);
      this.tryDecrypt(payload, topic);
      return;
    }
    Logger.add(TAG + ' 收到类型=' + type + ' len=' + len + '（未处理）');
  }

  /** 尝试用 contentKey AES 解密推送载荷（与 pyBYD decode_mqtt_payload 同型）。 */
  private tryDecrypt(payload: Uint8Array, topic: string): void {
    try {
      let text = '';
      const dec = new util.TextDecoder('ascii');
      text = dec.decodeToString(payload.slice());
      text = text.replace(/\s+/g, '');
      const key: string = Preferences.sessionContentKey();
      if (key.length === 0) {
        Logger.add(TAG + ' 无 contentKey（未登录？）');
        return;
      }
      const plain: string = WatchCipher.aesDecryptUtf8(text, key);
      Logger.add(TAG + ' ★解密成功 topic=' + topic + ' → ' +
        (plain.length > 300 ? plain.substring(0, 300) + '…' : plain));
    } catch (e) {
      Logger.add(TAG + ' 解密失败（可能 key 过期/非 AES 载荷）：' + (e as Error).message);
    }
  }
}

