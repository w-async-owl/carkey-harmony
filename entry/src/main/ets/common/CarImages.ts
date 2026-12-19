/**
 * 车型图库：按「车型名称」自动选图 + 用户长按上传自己的车照。
 *
 * ⚠ 云端**不下发车型图片**（安卓版也是内置图 + 用户上传，见安卓 app.js
 *   pickCarImage/applyCarImage）。所以按 modelName 关键词匹配内置图库是唯一
 *   不依赖网络的可靠做法。
 *
 * 图库（entry/src/main/resources/rawfile/car/）：
 *   car_sedan.jpg    轿车（汉 / 秦 / 腾势 / 海豚 兜底）
 *   car_sedan_lux.jpg 豪华轿车（汉L / 腾势 Z9）
 *   car_suv_lux.jpg  大型 SUV（唐 / 宋）
 *   car_suv_mid.jpg  中型 SUV
 *   car_compact.jpg  入门轿车（秦 PLUS / 海豚）
 *   car_suv_off.jpg  越野 SUV（方程豹 / 仰望）
 */

/** 一条匹配规则：车型名里含keywords 任一个，就用 resource 图。 */
interface CarImgRule {
  keywords: string[];
  resource: string;
}

/**
 * 匹配表。**顺序敏感**：越靠前越优先。
 * 为什么「汉」必须排在「汉L」前面？不是——反了：更长的关键词必须在前，
 * 否则「汉L 2024款」会先命中「汉」拿到普通轿车图。
 * 所以规则里先列长词再列短词。
 */
const RULES: CarImgRule[] = [
  // —— 越野 / 硬派——
  { keywords: ['仰望', '方程豹', '豹', '腾势F', '钛'], resource: 'car_suv_off' },
  // —— 豪华轿车（先于「汉」判定，否则汉L 会拿到普通轿车图）——
  { keywords: ['汉L', '腾势Z', 'Z9', 'N9', 'ZGT'], resource: 'car_sedan_lux' },
  // —— 大型 SUV ——
  { keywords: ['唐', '宋L', '宋PLUS', '仰望U'], resource: 'car_suv_lux' },
  // —— 豪华/运动轿车 ——
  { keywords: ['汉', '腾势', 'N7'], resource: 'car_sedan' },
  // —— 紧凑 SUV ——
  { keywords: ['宋', '元', '海狮', '海豹', '海豚', '海鸥'], resource: 'car_suv_mid' },
  // —— 入门轿车 ——
  { keywords: ['秦', 'F3', 'G3', 'e2', 'E2', '速锐'], resource: 'car_compact' },
];

export class CarImages {
/**
 * 按车型名选出图库资源名。
 * @param model 云端返回的车型名，如「汉EV 2024款」「2025款宋PLUS DM-i」
 * @return rawfile 里的文件名（不含扩展名），匹配不到返回 'car_sedan'
 */
  static resourceFor(model: string): string {
    const m: string = model.trim();
    if (m.length === 0) return 'car_sedan';
    for (const r of RULES) {
      for (const k of r.keywords) {
        if (m.indexOf(k) >= 0) return r.resource;
      }
    }
    // 兜底：含「SUV」给SUV 图，否则给轿车图（比一律轿车更贴合）
    if (m.toUpperCase().indexOf('SUV') >= 0) return 'car_suv_mid';
    return 'car_sedan';
  }

  /**
   * 资源名 → 可直接喂给 Image 的 Resource。
   *
   * ⚠ 为什么不能返回字符串再拼 `$rawfile(name + '.jpg')`：
   *   `$rawfile()` 返回 `Resource` 类型，ArkTS 严格模式**不允许对Resource 做
   *   字符串拼接**，会报 "Type 'Resource' is not assignable to type 'string'"。
   *   所以必须在这里就把六个入口全部列出来、静态映射到各自的 $rawfile 调用。
   */
  static resourceImage(name: string): Resource {
    switch (name) {
      case 'car_sedan_lux': return $rawfile('car/car_sedan_lux.jpg');
      case 'car_suv_lux': return $rawfile('car/car_suv_lux.jpg');
      case 'car_suv_mid': return $rawfile('car/car_suv_mid.jpg');
      case 'car_compact': return $rawfile('car/car_compact.jpg');
      case 'car_suv_off': return $rawfile('car/car_suv_off.jpg');
      default: return $rawfile('car/car_sedan.jpg');
    }
  }

  /** 图库全部条目（新图加进来在这里登记）。 */
  static allResources(): string[] {
    return ['car_sedan', 'car_sedan_lux', 'car_suv_lux', 'car_suv_mid', 'car_compact', 'car_suv_off'];
  }

  /** 展示用名（用户长按换图时告诉他在用哪张）。 */
  static labelFor(resource: string): string {
    switch (resource) {
      case 'car_sedan': return '轿车';
      case 'car_sedan_lux': return '豪华轿车';
      case 'car_suv_lux': return '大型SUV';
      case 'car_suv_mid': return '紧凑SUV';
      case 'car_compact': return '入门轿车';
      case 'car_suv_off': return '越野SUV';
      default: return resource;
    }
  }
}
