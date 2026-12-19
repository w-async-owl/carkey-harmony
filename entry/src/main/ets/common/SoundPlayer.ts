import { audio } from '@kit.AudioKit';
import { media } from '@kit.MediaKit';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { Logger } from './Logger';
import { Preferences } from './Preferences';

/**
 * 提示音 / 告警音（对应安卓 MediaPlayer 播官方 mp3）。
 *
 * ★ 1.75：解锁/锁车改播 **rawfile 官方提示音 mp3**（AVPlayer + RawFileDescriptor，
 * 无需解包落盘）。播放失败自动退回下面的合成蜂鸣，调用点与控车主流程解耦。
 * 其余动作仍用合成音（rawfile 里有全套官方音，要扩只需在 forAction 加一行映射）。
 *
 * 合成通道保留：告警循环（beep）、失败音（err）、通用成功音（ok）继续走它 ——
 * 零解码延迟，且告警场景可以连续循环。
 */
const SAMPLE_RATE = 44100;
const CHUNK_MS = 200;
/**
 * ★ 1.78（用户：「提示音音量变为可调」）：音量改为**实例可调**，默认 50%（1.76 定档），
 * 持久化键 snd_volume（0~1 字符串）。调整入口 = H5 连点 🔊 5 次 → 音量设置弹层
 * （桥 setSndVolume → setVolumeUser），改完下一条提示音立即生效。
 */
const DEFAULT_VOLUME = 0.5;
const KEY_VOLUME = 'snd_volume';

class SoundPlayerImpl {
  private renderer: audio.AudioRenderer | null = null;
  /** ★ 1.75：Ability 上下文（读 rawfile 用），BleDaemon.init 注入。 */
  private ctx: common.UIAbilityContext | null = null;
  /** ★ 1.75：在播的 AVPlayer（新声音到达时顶掉旧的）。 */
  private avBusy: media.AVPlayer | null = null;
  /** ★ 1.78：当前音量（0~1），init 时从偏好恢复，setVolumeUser 更新并持久化。 */
  private vol: number = DEFAULT_VOLUME;

  init(ctx: common.UIAbilityContext): void {
    this.ctx = ctx;
    const raw: string = Preferences.get(KEY_VOLUME, String(DEFAULT_VOLUME));
    const v: number = parseFloat(raw);
    if (v >= 0 && v <= 1) {
      this.vol = v;
    }
  }

  /** 当前音量（H5 音量设置弹层回显用）。 */
  getVolume(): number {
    return this.vol;
  }

  /** 设置并持久化音量（0~1，越界收边）。 */
  setVolumeUser(v: number): void {
    const c: number = Math.max(0, Math.min(1, v));
    this.vol = c;
    Preferences.put(KEY_VOLUME, String(c));
  }

  private async ensure(): Promise<audio.AudioRenderer | null> {
    if (this.renderer) return this.renderer;
    try {
      const opts: audio.AudioRendererOptions = {
        streamInfo: {
          samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_44100,
          channels: audio.AudioChannel.CHANNEL_1,
          sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
          encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
        },
        rendererInfo: {
          usage: audio.StreamUsage.STREAM_USAGE_ALARM,
          rendererFlags: 0,
        },
      };
      this.renderer = await audio.createAudioRenderer(opts);
      return this.renderer;
    } catch (e) {
      Logger.add('[提示音] 渲染器创建失败：' + (e as Error).message);
      return null;
    }
  }

  /** 合成一段正弦蜂鸣 PCM（S16LE 单声道），带淡入淡出避免爆音。 */
  private buildPcm(freq: number, ms: number): ArrayBuffer {
    const n = Math.floor(SAMPLE_RATE * ms / 1000);
    const buf = new ArrayBuffer(n * 2);
    const pcm = new Int16Array(buf);
    const fade = Math.floor(n * 0.08); // 前后 8% 做包络
    for (let i = 0; i < n; i++) {
      const amp = Math.sin(2 * Math.PI * freq * (i / SAMPLE_RATE));
      let env = 1;
      if (i < fade) env = i / fade;
      else if (i > n - fade) env = (n - i) / fade;
      pcm[i] = Math.round(amp * env * 0.45 * 32767);
    }
    return buf;
  }

  /** 播一声蜂鸣（freq Hz，持续 ms）。失败静默——提示音不该影响控车主流程。 */
  async playTone(freq: number, ms: number): Promise<void> {
    const r = await this.ensure();
    if (!r) return;
    try {
      await r.setVolume(this.vol); // ★ 1.78：音量可调（默认 50%）
      await r.start();
      await r.write(this.buildPcm(freq, ms));
      await this.sleep(ms + 30);
      await r.stop();
    } catch (e) {
      Logger.add('[提示音] 播放失败：' + (e as Error).message);
    }
  }

  /** 连续蜂鸣 n 声（锁车失败告警用）。 */
  async beep(times: number): Promise<void> {
    for (let i = 0; i < times; i++) {
      await this.playTone(880, CHUNK_MS);
      await this.sleep(120);
    }
  }

  /**
   * ★ 1.75：播 rawfile 里的官方提示音（AVPlayer + fdSrc，不解包不落盘）。
   * @param resName  rawfile 文件名（如 'snd_unlock.mp3'）
   * @param fallback 播放失败时的退路（合成音）
   */
  private async playRes(resName: string, fallback: () => Promise<void>): Promise<void> {
    const ctx = this.ctx;
    if (ctx === null) {
      await fallback();
      return;
    }
    try {
      await this.stopAv();
      // ⚠ 本 SDK：getRawFd 返回 Promise<RawFileDescriptor>；fdSrc 要显式构造 AVFileDescriptor
      const raw = await ctx.resourceManager.getRawFd(resName);
      const src: media.AVFileDescriptor = { fd: raw.fd, offset: raw.offset, length: raw.length };
      const av: media.AVPlayer = await media.createAVPlayer();
      this.avBusy = av;
      await new Promise<void>((resolve: (v: void) => void, reject: (e: Error) => void) => {
        let done = false;
        const finish = (): void => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        av.on('stateChange', async (state: string) => {
          try {
            if (state === 'initialized') {
              // 告警流：控车提示音必须压过媒体音量（与合成通道同一条音频通路）
              av.audioRendererInfo = {
                usage: audio.StreamUsage.STREAM_USAGE_ALARM,
                rendererFlags: 0,
              };
              await av.prepare();
            } else if (state === 'prepared') {
              try {
                await av.setVolume(this.vol); // ★ 1.78：音量可调（默认 50%，用户指定）
              } catch (ve) {
                // setVolume 失败不拦截播放，按默认音量出声
              }
              await av.play();
            } else if (state !== 'playing') {
              // completed / error / released → 播完或异常，收尾
              finish();
            }
          } catch (e) {
            if (!done) {
              done = true;
              reject(e as Error);
            }
          }
        });
        av.on('error', (err: BusinessError) => {
          if (!done) {
            done = true;
            reject(err as Error);
          }
        });
        av.fdSrc = src;
        // 兜底：10s 还没收尾就放弃（短提示音正常 1-2s 内完成）
        setTimeout(() => finish(), 10000);
      });
      await this.stopAv();
    } catch (e) {
      Logger.add('[提示音] 播放 ' + resName + ' 失败（' + (e as Error).message + '）→ 退回合成音');
      await this.stopAv();
      await fallback();
    }
  }

  /** 停掉并释放在播的 AVPlayer（幂等）。 */
  private async stopAv(): Promise<void> {
    const av = this.avBusy;
    this.avBusy = null;
    if (!av) return;
    try {
      await av.stop();
    } catch (e) {
      /* 已停止属正常 */
    }
    try {
      await av.release();
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * ★ 1.75：按动作播提示音 —— 解锁/锁车用官方 mp3，其余动作维持合成音。
   * 全套官方音（关车窗/寻车/熄火/开空调…）已在 rawfile 备好，要扩在此加映射即可。
   */
  async forAction(action: string): Promise<void> {
    if (action === 'unlock') {
      await this.playRes('snd_unlock.mp3', () => this.playTone(1046, 120));
      return;
    }
    if (action === 'lock') {
      await this.playRes('snd_lock.mp3', () => this.playTone(1046, 120));
      return;
    }
    await this.ok();
  }

  /** 操作成功提示音（短促一声高音）。 */
  async ok(): Promise<void> {
    await this.playTone(1046, 120);
  }

  /** 操作失败提示音（两声低音）。 */
  async err(): Promise<void> {
    await this.playTone(440, 150);
    await this.sleep(90);
    await this.playTone(440, 150);
  }

  async release(): Promise<void> {
    await this.stopAv();
    if (!this.renderer) return;
    try {
      await this.renderer.release();
    } catch (e) {
      /* ignore */
    }
    this.renderer = null;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve: (v: void) => void) => {
      setTimeout(() => {
        resolve();
      }, ms);
    });
  }
}

export const SoundPlayer = new SoundPlayerImpl();
