import { window } from '@kit.ArkUI';
import { Theme, ThemeTokens } from './Theme';
import { Logger } from './Logger';

/**
 * 系统栏（状态栏 / 导航栏）配色 —— 跟随应用深浅主题。
 *
 * ★ 为什么单独抽一个类：`setWindowSystemBarProperties` 只能在 Ability 里
 *   拿到 window.Window 调用，而切主题发生在设置页（ArkUI 组件），
 *   两者之间需要一个中转。这里保存 window 引用并订阅 Theme 广播，
 *   主题一变立刻把系统栏重新刷成当前配色。
 *
 * ⚠ 上下要分开对待：
 *   · **状态栏**：窗口是全屏模式（setWindowLayoutFullScreen(true)），内容在状态栏
 *     后面滚动。以前底色设成透明，滚动中的文字/卡片会透到通知栏上、跟图标糊在一起
 *     （2026-12-13 用户反馈）。现在底色 = **页面底色（不透明）**，同色所以看不出
 *     多了一条带子，但能彻底遮住滚过去的内容。
 *   · **导航栏**：鸿蒙默认给导航栏一块白底，深色主题下就是"页面底部一条白带"。
 *     这里把它的底色刷成页面底色，同时把小白条（内容色）刷成文字色，
 *     保证深底亮条 / 浅底暗条。
 */
class SystemBarsImpl {
  private win: window.Window | null = null;
  private unsub: (() => void) | null = null;
  private lastApplied: string = '';

  /**
   * 状态栏高度（vp）。
   *
   * ★ 为什么页面要自己加顶部内边距：为了消掉底部白带，窗口开成了
   *   setWindowLayoutFullScreen(true)（内容铺满整屏）。这个模式下
   *   **系统不再自动避让状态栏**，Hero 卡会顶进通知栏底下（真机截图确认）。
   *   所以这里把真实的避让区高度取出来交给页面，由页面补回顶部内边距 ——
   *   比写死 28vp 可靠（不同机型/折叠屏状态栏高度不一样）。
   */
  private statusBarHeight: number = 0;

  /**
   * 导航横条区高度（vp）。
   *
   * ★ 与顶部同一个道理：窗口为了消掉底部白带开成了全屏模式，系统的
   *   `expandSafeArea` 会让内容铺到导航条下面，于是 Tab 栏的小图标会紧贴
   *   系统小白条。这里把真实的底部避让区高度也取出来，由页面补回下内边距，
   *   保证「Tab 栏 → 留白 → 小白条」三者各归其位。
   */
  private navBarHeight: number = 0;

  /** 状态栏高度（vp）；页面用作根容器顶部内边距。 */
  topInset(): number {
    return this.statusBarHeight;
  }

  /** 导航横条区高度（vp）；页面用作根容器底部内边距。 */
  bottomInset(): number {
    return this.navBarHeight;
  }

  /** 附加到窗口：应用系统栏配色 + 记录状态栏高度 + 监听尺寸变化。 */
  attach(w: window.Window): void {
    this.win = w;
    if (this.unsub === null) {
      this.unsub = Theme.subscribe((t: ThemeTokens) => {
        this.apply(t);
      });
    }
    this.apply(Theme.t());
    this.measureTop();
    // 旋转屏幕 / 折叠屏展开后避让区会变，必须重算，否则顶部要么空一段要么又重叠
    try {
      w.on('avoidAreaChange', () => {
        this.measureTop();
      });
    } catch (e) {
      Logger.add('[系统栏] 监听避让区变化失败：' + (e as Error).message);
    }
  }

  private measureTop(): void {
    const w = this.win;
    if (w === null) return;
    try {
      // TYPE_SYSTEM 含状态栏 + 三键导航栏：topRect = 通知栏，bottomRect = 三键导航栏
      const area = w.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      let bottomPx: number = area.bottomRect.height;
      if (bottomPx <= 0) {
        // ★ 手势导航机型（纯小白条）上 TYPE_SYSTEM 的 bottomRect 恒为 0 ——
        //   真机日志实测（07:05「导航条 0vp（0px）」）。手势指示条必须单独取
        //   TYPE_NAVIGATION_INDICATOR，否则底部内边距永远补不上（Tab 栏会贴住小白条）。
        try {
          const ind = w.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
          bottomPx = ind.bottomRect.height;
        } catch (e2) {
          Logger.add('[系统栏] 取导航指示条避让区失败：' + (e2 as Error).message);
        }
      }
      // ⚠ px2vp 是 **ArkUI 全局函数**（声明在 @ohos.arkui.UIContext），
      //   不是 @kit.ArkUI 的导出 —— 写成 import { px2vp } from '@kit.ArkUI'
      //   会报 "has no exported member 'px2vp'"，直接用全局的即可。
      // height 是 px，页面布局用 vp —— 必须换算，否则高密度屏上顶部会空一大块
      const topVp: number = px2vp(area.topRect.height);
      const bottomVp: number = px2vp(bottomPx);
      // avoidAreaChange 在页面构建过程中会高频触发（实测同一次启动刷 6 次），
      // 高度没变就别重复写日志，否则日志被无意义的信息刷掉。
      if (Math.abs(topVp - this.statusBarHeight) < 0.5 &&
        Math.abs(bottomVp - this.navBarHeight) < 0.5) return;
      this.statusBarHeight = topVp;
      this.navBarHeight = bottomVp;
      Logger.add('[系统栏] 避让区：状态栏 ' + Math.round(topVp) + 'vp（' + area.topRect.height +
        'px）／导航条 ' + Math.round(bottomVp) + 'vp（' + bottomPx + 'px）');
    } catch (e) {
      Logger.add('[系统栏] 取避让区失败：' + (e as Error).message);
    }
  }

  /**
   * ★ 2.04-L：让 H5 主题（Web 前端那套 6 色板）也决定系统栏配色。
   *
   * 为什么需要：主界面是 ArkWeb 全屏 H5，状态栏/导航条是**原生**的。
   * H5 切到浅色时如果系统栏还按原生深色走，通知栏图标是白的 → 白底白字看不见。
   * H5 每次切主题都会 call('setBars', '1|#080C14') —— 这里照单收下。
   *
   * @param dark  H5 当前是否深色
   * @param bg    H5 当前页面底色（CSS 变量 --bg，可能为空）
   */
  applyH5(dark: boolean, bg: string): void {
    const w = this.win;
    if (w === null) return;
    const bgColor: string = (bg && bg.length > 0) ? bg : (dark ? '#080C14' : '#F0F3F8');
    const textColor: string = dark ? '#EEF0F4' : '#1A1F2E';
    const key: string = 'h5|' + bgColor + '|' + textColor;
    if (key === this.lastApplied) return;
    this.lastApplied = key;
    try {
      const props: window.SystemBarProperties = {
        /* ★ 2026-12-13（用户：「状态栏透明，滑动时内容串到状态栏看不清，改为不透明」）：
           以前这里是 '#00000000' —— 窗口是全屏模式（setWindowLayoutFullScreen(true)），
           页面内容在状态栏**后面**滚动，透明栏就把下面的文字、卡片全透出来了。
           现在把状态栏刷成**页面底色**（不透明）：
             · 只是遮住，不影响布局 —— 页面自己的顶部内边距（padTop）照旧，
               所以不会多出一条空白带（同色无缝）；
             · H5 主题变化时 applyH5() 会跟着换成 H5 的底色。 */
        statusBarColor: bgColor,
        navigationBarColor: bgColor,
        statusBarContentColor: textColor,
        navigationBarContentColor: textColor,
      };
      w.setWindowSystemBarProperties(props);
      Logger.add('[系统栏] H5 主题配色：底=' + bgColor + ' 图标色=' + textColor);
    } catch (e) {
      Logger.add('[系统栏] H5 配色设置失败：' + (e as Error).message);
    }
  }

  /** 主题切换后由页面显式调一次（Theme.applyMode 也会走广播，这里是兜底）。 */
  refresh(): void {
    this.apply(Theme.t());
  }

  private apply(t: ThemeTokens): void {
    const w = this.win;
    if (w === null) return;
    // 幂等：同一套配色不重复下发（setWindowSystemBarProperties 会触发一次系统栏重绘）
    const key: string = t.BG + '|' + t.TEXT;
    if (key === this.lastApplied) return;
    this.lastApplied = key;
    try {
      const props: window.SystemBarProperties = {
        /* ★ 2026-12-13（用户：「状态栏透明，滑动时内容串到状态栏看不清，改为不透明」）：
           全屏模式下页面内容在状态栏后面滚动，透明栏会把滚动中的文字/卡片透出来。
           刷成页面底色（不透明）即可遮住；因为同色，视觉上没有多一条带子。 */
        statusBarColor: t.BG,
        // 导航栏底色 = 页面底色 → 底部不再是一条白带
        navigationBarColor: t.BG,
        // 通知栏图标 / 导航小白条的颜色（深底要亮条，浅底要暗条）
        statusBarContentColor: t.TEXT,
        navigationBarContentColor: t.TEXT,
      };
      w.setWindowSystemBarProperties(props);
      Logger.add('[系统栏] 已应用配色：底=' + t.BG + ' 图标色=' + t.TEXT);
    } catch (e) {
      // 取不到 window 或系统拒绝（个别 ROM 限制）时不能影响启动
      Logger.add('[系统栏] 设置失败：' + (e as Error).message);
    }
  }
}

export const SystemBars = new SystemBarsImpl();