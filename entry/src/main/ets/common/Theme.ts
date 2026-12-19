/**
 * 全局视觉令牌 —— **双主题**（照安卓 assets/ui/styles.css 的 HMI 配色）。
 *
 * ★ 为什么改成动态的：安卓版支持「跟随系统 / 深色 / 浅色」三档，
 *   而原来这里是 `static readonly` 的编译期常量 —— 一旦写死就没法切主题。
 *   现在拆成两套令牌 + 一个当前生效的实例，切换时整体替换。
 *
 * ★ 关键约束：ArkUI 的 @State 不能观测 class 字段变化，
 *   所以主题切换必须由页面自己 @State 一份并重建。
 *   本类的用法：`Theme.t()` 取当前令牌，页面在 aboutToAppear / 切主题后重新赋值给 @State。
 */
import { Preferences } from './Preferences';

/** 一套完整的颜色令牌。 */
export interface ThemeTokens {
  BG: string;        // 页面底色
  BG2: string;       // 次级底（顶栏渐变）
  CARD: string;      // 卡片底
  CARD2: string;     // 卡片内浅层
  BTN: string;       // 普通按钮底
  BTN_HI: string;    // 按钮按下
  BORDER: string;    // 描边 / 分隔线
  TEXT: string;      // 主文字
  TEXT_DIM: string;  // 次级文字
  SUB: string;       // 三级文字（更弱）
  PLACEHOLDER: string;
  ACCENT: string;    // 强调（数字/主操作）
  OK: string;        // 成功 / 已锁
  ERR: string;       // 失败 / 危险
  WARN: string;      // 警告 / 未锁
  OK_BG: string;     // 状态胶囊底
  OK_LINE: string;
  // 八个控车按钮的图标功能色（照安卓 .ctl[data-act=...] 的色相）
  C_UNLOCK: string;
  C_LOCK: string;
  C_TRUNK: string;
  C_WINDOW: string;
  C_FLASH: string;
  C_FIND: string;
  C_START: string;
  C_OFF: string;
}

/** HMI 深色（照安卓 :root 默认值）。 */
const DARK: ThemeTokens = {
  BG: '#080C14',
  BG2: '#0D1320',
  CARD: 'rgba(18,28,47,0.88)',
  CARD2: 'rgba(24,36,58,0.6)',
  BTN: 'rgba(255,255,255,0.06)',
  BTN_HI: 'rgba(255,255,255,0.12)',
  BORDER: 'rgba(255,255,255,0.07)',
  TEXT: '#EEF0F4',
  TEXT_DIM: '#8E9BB5',
  SUB: '#5A6B84',
  PLACEHOLDER: '#7C8AA3',
  ACCENT: '#3B9EFF',
  OK: '#00E676',
  ERR: '#FF6B6B',
  WARN: '#FFB74D',
  OK_BG: 'rgba(0,230,118,0.12)',
  OK_LINE: 'rgba(0,230,118,0.28)',
  C_UNLOCK: '#3FD07F',
  C_LOCK: '#4C9DFF',
  C_TRUNK: '#E3A857',
  C_WINDOW: '#93A9C4',
  C_FLASH: '#FFC845',
  C_FIND: '#4DD0FF',
  C_START: '#FF9A4D',
  C_OFF: '#A78BFA',
};

/** HMI 浅色（照安卓 html[data-theme="light"]）。 */
const LIGHT: ThemeTokens = {
  BG: '#F0F3F8',
  BG2: '#E4E9F2',
  CARD: '#FFFFFF',
  CARD2: '#F4F7FC',
  BTN: '#EDF1F8',
  BTN_HI: '#DCE3EE',
  BORDER: 'rgba(0,0,0,0.08)',
  TEXT: '#1A1F2E',
  TEXT_DIM: '#5D6B82',
  SUB: '#8E99AD',
  PLACEHOLDER: '#7C8AA3',
  ACCENT: '#1976D2',
  OK: '#00A055',
  ERR: '#D32F2F',
  WARN: '#E65100',
  OK_BG: 'rgba(0,160,85,0.08)',
  OK_LINE: 'rgba(0,160,85,0.25)',
  C_UNLOCK: '#178A4C',
  C_LOCK: '#1466C0',
  C_TRUNK: '#A96E15',
  C_WINDOW: '#4E6B85',
  C_FLASH: '#A87B00',
  C_FIND: '#0277BD',
  C_START: '#C25E00',
  C_OFF: '#6A46A8',
};

/** 尺寸令牌（两套主题共用）。 */
export const SIZE = {
  RADIUS: 20,
  RADIUS_S: 16,
  RADIUS_XS: 12,
  PAD: 14,
  FONT_TITLE: 17,
  FONT_BODY: 15,
  FONT_HINT: 12,
  FONT_METRIC: 22,
  FONT_CTL: 33,
};

/**
 * 主题入口。
 * 用法：页面持有 `@State th: ThemeTokens = Theme.t()`，
 * 切主题时 `this.th = Theme.t()`（整体换引用会触发刷新）。
 */
export class Theme {
  // ── 主题变更订阅 ────────────────────────────────────────────────────
  // ★ 为什么需要：@State th 只在组件创建时求值一次，
  //   而 Preferences.setThemeMode() 是**异步落盘**，
  //   切主题后立刻 this.th = Theme.t() 很可能仍读到旧值。
  //   所以这里加一层内存态 modeCache（同步生效）+ 回调列表，
  //   各页订阅后在回调里重新 this.th = Theme.t()，立刻变色。
  private static modeCache: string = '';
  private static listeners: Array<(t: ThemeTokens) => void> = [];

  /** 同步切主题并广播（写盘异步，不阻塞 UI）。 */
  static applyMode(mode: string): void {
    Theme.modeCache = mode;
    if (mode === 'dark') {
      Theme.sysDark = true;
    } else if (mode === 'light') {
      Theme.sysDark = false;
    }
    Theme.broadcast();
  }

  /** 页面在 aboutToAppear 里订阅，返回退订函数。 */
  static subscribe(fn: (t: ThemeTokens) => void): () => void {
    Theme.listeners.push(fn);
    return (): void => {
      const i: number = Theme.listeners.indexOf(fn);
      if (i >= 0) {
        Theme.listeners.splice(i, 1);
      }
    };
  }

  /**
   * ── 兼容桥（给还没迁移的老页面用）──────────────────────────────
   * ★ 这些 `static readonly` 是**一次性快照**：在 aboutToAppear 里读一次。
   *   它们存在只是为了让 Settings/Widgets/Debug 这些老页面**不用整页重写**；
   *   新写的页面一律用 `@State th: ThemeTokens = Theme.t()`。
   *   代价：老页面在运行期切主题不会变色（要切得重进页面），可接受。
   */
  private static snap: ThemeTokens = DARK;
  private static snapTaken: boolean = false;

  /** 取一次快照供静态桥用。 */
  private static snapshot(): ThemeTokens {
    if (!Theme.snapTaken) {
      Theme.snap = Theme.t();
      Theme.snapTaken = true;
    }
    return Theme.snap;
  }

  static readonly BG: string = Theme.snapshot().BG;
  static readonly CARD: string = Theme.snapshot().CARD;
  static readonly BTN: string = Theme.snapshot().BTN;
  static readonly BTN_HI: string = Theme.snapshot().BTN_HI;
  static readonly BORDER: string = Theme.snapshot().BORDER;
  static readonly TEXT: string = Theme.snapshot().TEXT;
  static readonly TEXT_DIM: string = Theme.snapshot().TEXT_DIM;
  static readonly SUB: string = Theme.snapshot().SUB;
  static readonly PLACEHOLDER: string = Theme.snapshot().PLACEHOLDER;
  static readonly ACCENT: string = Theme.snapshot().ACCENT;
  static readonly OK: string = Theme.snapshot().OK;
  static readonly ERR: string = Theme.snapshot().ERR;
  static readonly WARN: string = Theme.snapshot().WARN;
  static readonly RADIUS: number = SIZE.RADIUS;
  static readonly INPUT_H: number = 48;
  static readonly GAP: number = 12;
  static readonly PAD: number = 16;
  static readonly FONT_TITLE: number = SIZE.FONT_TITLE;
  static readonly FONT_BODY: number = SIZE.FONT_BODY;
  static readonly FONT_HINT: number = SIZE.FONT_HINT;

  /** 当前生效的令牌（跟随系统时按系统深浅色解析）。 */
  static t(): ThemeTokens {
    const m: string = Theme.readMode();
    if (m === 'light') return LIGHT;
    if (m === 'dark') return DARK;
    // 跟随系统：从 AbilityContext 拿不到就退回深色（安卓默认也是深色）。
    return Theme.systemIsDark() ? DARK : LIGHT;
  }

  /** 读当前模式字符串：'system' | 'dark' | 'light'。 */
  static mode(): string {
    return Theme.readMode();
  }

  /**
   * 浅色主题的 Hero 卡片要压一层暗化蒙版 —— 照片本身偏亮，
   * 深色文字压在上面会糊（安卓 styles.css 对浅色下的 hero 有专门一套变量）。
   */
  static heroOverlayDark(): boolean {
    return Theme.t() === DARK;
  }

  private static sysDark: boolean = true;

  /**
   * ★ 2.05L：系统当前是否深色。
   *   由 Index 里的 environment 监听实时刷新（系统设置里切深浅色会立刻改），
   *   H5 的「跟随系统」通过桥的 sysDark() 读这里 —— 不再读 ability 的 config 快照。
   */
  static systemDark(): boolean {
    return Theme.sysDark;
  }

  /** 由 EntryAbility 启动时调用，告诉主题系统系统当前是深是浅。 */
  static setSystemDark(dark: boolean): void {
    Theme.sysDark = dark;
    // 「跟随系统」模式下系统切了深浅色，要让已缓存的令牌失效并广播。
    if (Theme.modeCache.length === 0 || Theme.modeCache === 'system') {
      Theme.modeCache = 'system';
      Theme.broadcast();
    }
  }

  /** 把当前令牌推给所有订阅者（供 setSystemDark 用）。 */
  private static broadcast(): void {
    const t: ThemeTokens = Theme.t();
    for (const fn of Theme.listeners) {
      try {
        fn(t);
      } catch (e) {
        // 单个页面抛异常不能影响其它页面
      }
    }
  }

  private static systemIsDark(): boolean {
    return Theme.sysDark;
  }

  private static readMode(): string {
    // 内存态优先（本会话刚切过），否则读持久化。
    // Preferences 只依赖 Logger，不依赖 Theme —— 无循环依赖，直接静态调用即可。
    if (Theme.modeCache.length > 0) {
      return Theme.modeCache;
    }
    const v: string = Preferences.themeMode();
    return v.length > 0 ? v : 'dark';
  }
}
