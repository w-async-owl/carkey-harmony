/**
 * 车辆档案：车型名/车牌 + **用户自上传的车照**。
 *
 * ⚠ 为什么不把图片存Preferences：base64 一张图几百 KB，
 *   Preferences 只适合小配置项。图片存 filesDir 目录，Preferences 只记文件名。
 *
 * 能力照安卓 app.js 的 pickCarImage / saveCarImage / resetCarImage：
 *   长按卡片 → 系统相册选图 → 压缩后存 filesDir/car_photo.jpg → 立即刷新
 */
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { common } from '@kit.AbilityKit';
import { Preferences } from './Preferences';
import { Logger } from './Logger';

const CUSTOM_FILE: string = 'car_photo.jpg';
/** Preferences 里存自定义图文件名的键（与 KEYS.VEH_CUSTOM_IMG 同值）。 */
const KEY_CUSTOM: string = 'veh_custom_img';

export class CarPhoto {
  /** 绝对路径；没有自定义图返回空串（调用方退回图库图）。 */
  static customPath(ctx: common.UIAbilityContext): string {
    const name: string = Preferences.get(KEY_CUSTOM, '');
    if (name.length === 0) return '';
    const p: string = ctx.filesDir + '/' + name;
    return fs.accessSync(p) ? p : '';
  }

  /**
   * 弹系统相册选图，选中后压缩存到 filesDir。
   * @return 存成的绝对路径；用户取消返回空串。
   *
   * ⚠ PhotoViewPicker 的实际 API（照 SDK @ohos.file.photoAccessHelper 核对）：
   *   · 构造是 `new PhotoSelectOptions()`（**不是** `.create()`）
   *   · 结果字段是 `photoUris: Array<string>`（**不是** photoSelectItems）
   *   · 选出的 uri 带**临时授权**，必须当场读完，不能存着下次用
   */
  static async pick(ctx: common.UIAbilityContext): Promise<string> {
    try {
      const opts = new photoAccessHelper.PhotoSelectOptions();
      opts.maxSelectNumber = 1;
      // ⚠ select() 是**实例方法**，得先 new PhotoViewPicker()，不能当静态方法调
      const picker = new photoAccessHelper.PhotoViewPicker();
      const res: photoAccessHelper.PhotoSelectResult = await picker.select(opts);
      const uris: Array<string> = res.photoUris;
      if (uris === undefined || uris.length === 0) return '';
      const uri: string = uris[0];

      // 取原图字节 → 压缩后落盘（uri 授权是临时的，必须当场读）
      const bytes: ArrayBuffer = await CarPhoto.readByUri(uri);
      const outPath: string = ctx.filesDir + '/' + CUSTOM_FILE;
      const compressOk: boolean = CarPhoto.compressViaNative(bytes, outPath);
      if (!compressOk) {
        // 压不动就存原字节（保证功能可用，体积大一点无妨）
        const f = fs.openSync(outPath, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
        fs.writeSync(f.fd, bytes);
        fs.closeSync(f);
        Logger.add('[车型图] 原生压缩不可用，已存原图（体积较大）');
      }
      await Preferences.put(KEY_CUSTOM, CUSTOM_FILE);
      Logger.add('[车型图] ✓ 已保存自定义车照 ' + (bytes.byteLength / 1024).toFixed(0) + 'KB');
      return outPath;
    } catch (e) {
      Logger.add('[车型图] 选图失败：' + (e as Error).message);
      return '';
    }
  }

  /** 双击还原：删掉自定义图，回到图库图。 */
  static async reset(ctx: common.UIAbilityContext): Promise<void> {
    try {
      const p: string = ctx.filesDir + '/' + CUSTOM_FILE;
      if (fs.accessSync(p)) fs.unlinkSync(p);
    } catch (e) {
      Logger.add('[车型图] 删除自定义图失败：' + (e as Error).message);
    }
    await Preferences.put(KEY_CUSTOM, '');
  }

  private static async readByUri(uri: string): Promise<ArrayBuffer> {
    const p: Promise<ArrayBuffer> = new Promise<ArrayBuffer>((resolve, reject) => {
      try {
        const f = fs.openSync(uri, fs.OpenMode.READ_ONLY);
        // ⚠ 类型名是 `fs.Stat`（SDK @ohos.file.fs），不是 fs.FileStat
        const st: fs.Stat = fs.statSync(f.fd);
        const buf: ArrayBuffer = new ArrayBuffer(st.size);
        fs.readSync(f.fd, buf);
        fs.closeSync(f);
        resolve(buf);
      } catch (e) {
        reject(e as Error);
      }
    });
    return await p;
  }

  /**
   * 用 native 侧的图片压缩（ArkTS 层没有 API，只能走 NAPI）。
   * 依赖 AppGallery 的 NativeImage，由 Ability 侧注册；
   * **失败必须能降级**（调用方会退化成存原图），绝不能让选图功能整个挂掉。
   */
  private static compressViaNative(bytes: ArrayBuffer, outPath: string): boolean {
    try {
      const native = nativeCompressor;
      if (native === undefined || native === null) return false;
      return native.compress(bytes, outPath, 1280, 80);
    } catch (e) {
      return false;
    }
  }
}

/** 由 Ability 启动时注入的图片压缩器（见 EntryAbility 的 init）。 */
interface NativeCompressor {
  compress(src: ArrayBuffer, outPath: string, maxW: number, quality: number): boolean;
}

let nativeCompressor: NativeCompressor | undefined = undefined;

export function setCompressor(c: NativeCompressor): void {
  nativeCompressor = c;
}
