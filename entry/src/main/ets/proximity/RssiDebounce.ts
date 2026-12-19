/**
 * RSSI 去极值平均（忠实移植安卓 RssiDebounce）。
 *
 * 用户定案语义（原 App 3.14.10）：
 *   防抖次数 N，每 1 秒采一次，采 N 次，去掉一个最大一个最小再取平均，
 *   平均出来的值才决定进没进入 / 离没离开。
 *   - N=1 → 直接取这 1 次
 *   - N=2 → 2 次平均（没有可去的极值）
 *   - N≥3 → 去掉一个最大 + 一个最小，剩下的取平均
 *
 * 纯函数无副作用；selfTest() 固定向量自检，启动时可校验。
 */
export class RssiDebounce {
  /**
   * @param samples 实测 RSSI 样本（无效样本由调用方剔除后再传入）
   * @returns 去极值平均；空样本返回 null
   */
  static average(samples: number[]): number | null {
    if (!samples || samples.length === 0) return null;
    const s = [...samples].sort((a, b) => a - b);
    const trimmed = s.length >= 3 ? s.slice(1, s.length - 1) : s;
    const sum = trimmed.reduce((acc, v) => acc + v, 0);
    return sum / trimmed.length;
  }

  /** 固定向量自检。返回 null = 全过；否则返回失败描述。 */
  static selfTest(): string | null {
    const cases: Array<[number[], number]> = [
      [[7], 7.0],
      [[-50, -60], -55.0],
      [[1, 2, 3, 4, 5], 3.0],
      [[10, 10, 10], 10.0],
      [[-90, -40, -70], -70.0],
      // 去极值：剔掉 -90 与 -55，剩 [-58,-57,-56] → -57
      [[-55, -58, -90, -57, -56], -57.0],
    ];
    for (const [input, expect] of cases) {
      const got = RssiDebounce.average(input);
      if (got === null) return `样本 ${JSON.stringify(input)} 返回 null`;
      if (Math.abs(got - expect) > 1e-9) {
        return `样本 ${JSON.stringify(input)} 期望 ${expect} 实得 ${got}`;
      }
    }
    return null;
  }
}
