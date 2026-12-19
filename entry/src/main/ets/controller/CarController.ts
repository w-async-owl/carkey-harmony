import { CarAction } from './CarCommands';

/**
 * 控车抽象层（统一接口）。
 *
 * 无论「蓝牙直控」还是「云端兜底」，对守护而言都只是 CarController 的一个实现。
 * 见《鸿蒙迁移开发方案.md》§5：蓝牙直控依赖原 App 的 .so 加密库（需重实现/NAPI 封装），
 * 云端兜底为纯 HTTP，可立即落地（签名算法需从 BydCrypto.kt 移植）。
 */
export interface ControlResult {
  ok: boolean;
  detail: string;
}

export interface CarController {
  /** 是否已就绪（钥匙/账号可用）。 */
  isReady(): boolean;

  /** 未就绪时的原因（UI 提示用）。 */
  readyHint(): string;

  /**
   * 通用指令入口：UI 与守护都走它，通道自己翻译成各自的码值。
   * @param budgetMs 蓝牙通道的等待预算上限（三态动态：会话在手=0ms 立发）。
   *                 云端通道忽略此参数。缺省=手动档 6s。
   */
  execute(action: CarAction, budgetMs?: number): Promise<ControlResult>;

  /** 解锁（0x05）。 */
  unlock(): Promise<ControlResult>;

  /** 上锁（0x07）。 */
  lock(): Promise<ControlResult>;
}

export class ControlOutcome {
  okCount = 0;
  total = 0;
  detail = '';
  keyOk = false;
}
