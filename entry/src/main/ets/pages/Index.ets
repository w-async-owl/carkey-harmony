import { webview } from '@kit.ArkWeb';
import { common, ConfigurationConstant, EnvironmentCallback, Configuration } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { promptAction, router, uiMaterial } from '@kit.ArkUI';
import { CarNativeBridge } from '../native/CarNativeBridge';
import { SystemBars } from '../common/SystemBars';
import { Theme } from '../common/Theme';
/* ★ 2026-12-12：钥匙页从「顶栏 🔑 按钮 → 独立页」改成「底栏『蓝牙』页 -->
   原生钥匙页」，原来的 H5 蓝牙页不再进入。 */
import { Keys } from './Keys';

const TAG: string = 'INDEX';

/**
 * 主界面 = ArkUI 原生玻璃壳（顶栏按钮 + 悬浮底栏）+ 全屏 ArkWeb 内容。
 *
 * ★ 2.05L（借腾势包的「沉浸光感」做法，真机已验收的版本）：
 *   之前顶栏 / 底栏都画在 H5 里，只能用 CSS backdrop-filter 仿玻璃 ——
 *   而 ArkUI 的系统材质进不了 WebView。这一版把壳搬出来：
 *     · 顶栏：Navigation 自定义 title，只放 3 颗材质按钮；
 *             标题栏自带材质显式关掉（Material.empty）⇒ 文字后面没有整条遮罩。
 *     · 底栏：Tabs(barPosition:End) + barOverlap(true) + barFloatingStyle(systemMaterial)，
 *             官方文档里唯一能让 TabBar 吃到沉浸光感的三件套。
 *     · 内容：Web 全屏铺满，H5 里的 .topbar/.navbar 被 html.native-chrome 隐藏，
 *             页面靠 --sat/--sab 从两条悬浮栏底下穿过。
 *
 * ⚠ 功能不搬家：点按钮 / 切页只是 runJavaScript 去点 H5 里原来的元素，
 *   状态仍由 H5 持有（app.js 的页面逻辑没重写），原生只是「外观层 + 遥控器」。
 *   H5 反向同步（页面 / 深浅色 / 音效 / 材质档）走 chrome() → chromeHook。
 */
@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController();
  private bridge: CarNativeBridge = new CarNativeBridge(this.controller);
  private tabsCtrl: TabsController = new TabsController();

  /** 当前底部页签（0 车辆 / 1 蓝牙 / 2 行程 / 3 账户） */
  @State tab: number = 0;
  /** 是否停在 H5 的设置页（顶栏 ⚙️ 高亮用） */
  @State inSettings: boolean = false;
  /**
   * 当前实际页面（含 settings）。
   * ★ 为什么不能只看 tab：settings 不在 PAGES 里，页签 index 不会变 ——
   *   点底栏"车辆"时 Tabs 内部 index 没变 ⇒ onChange 不触发 ⇒ 切不回主标签（真机 BUG）。
   *   高亮与点击都改用 curPage 判断，Tabs 只当视觉容器。
   */
  @State curPage: string = 'home';
  /** true = 底栏停在「蓝牙」页，此时内容区显示原生钥匙页（盖住 H5） */
  @State showKeys: boolean = false;
  @State dark: boolean = true;
  /** 主题模式：system / dark / light / auto —— system 时把色模式还给系统 */
  @State themeMode: string = 'system';
  @State soundOn: boolean = true;
  /**
   * 沉浸光感档位（与系统设置同构），由 H5 设置页下发：
   *   'auto'   = 跟随系统 —— **不赋色、不指定样式**，
   *              强度与配色由 HarmonyOS「设置 → 显示和亮度 → 沉浸光感」接管
   *              （官方：材质效果会受系统设置中沉浸光感配置项影响）。
   *   'strong' = 强：材质最厚、模糊最强，文字最清楚（覆盖系统档）
   *   'mid'    = 均衡：默认档
   *   'weak'   = 弱：材质最厚、模糊最强（覆盖系统档）
   * ★ 参照系统设置的分级命名（强/均衡/弱/跟随系统），不再自造"极薄/薄/标准/厚"。
   * ★ 与系统「桌面和个性化 → 沉浸光感」完全同构：**没有"关闭"档**。
   *   系统的沉浸光感只有三档 + 一个总开关语义，应用侧不再单列"关闭"。
   */
  @State matMode: string = 'auto';
  /** 「跟随系统」时，实际由系统决定的材质档位（由 getGlobalMaterialLevel 映射，仅用于显示） */
  @State sysMatLevel: number = 2;
  /** 设备是否支持沉浸式材质（不支持时自动退化为自绘玻璃） */
  @State matSupported: boolean = true;
  /**
   * 材质重建代号：切档时递增，让 key() 变化，强制 ArkUI 重建玻璃层。
   * ★ ArkUI 的 systemMaterial 会**缓存同一材质对象的滤镜结果**，
   *   换引用不保证重新取景（真机：UI 切"强"后底栏彩度只有冷启动时的 40%）。
   *   key() 里带上它，切换时整块玻璃重建、重新取景。
   */
  @State matEpoch: number = 0;
  @State topInset: number = 0;
  @State bottomInset: number = 0;
  /** 底栏实测宽度（vp），横滑算落点用 */
  private barW: number = 0;
  /** ArkWeb 渲染进程异常退出的重建节流（1 分钟内最多 3 次）。 */
  private renderExitAt: Array<number> = [];
  /** 系统环境监听（深浅色切换）的注册 id，-1 = 未注册 */
  private envId: number = -1;

  private PAGES: string[] = ['home', 'ble', 'trips', 'account'];
  private LABELS: string[] = ['车辆', '钥匙', '行程', '账户'];

  /**
   * 三档材质（强 / 均衡 / 弱），深浅各一套 —— **数组下标 0=强、1=均衡、2=弱**。
   *
   * ★★ 档位语义对齐系统设置「设置 → 桌面和个性化 → 沉浸光感」的强/均衡/弱。
   *   系统原话：「效果越强，**通透质感与光效越显著**」
   *   ⇒ 强 = 更通透 + 光效更明显，**不是**"更厚更糊"。
   *   ArkUI 这头对应的就是 ImmersiveStyle：
   *       ULTRA_THIN  = very strong **transparent** effect（最透）
   *       REGULAR     = 常规厚度
   *       ULTRA_THICK = very strong **blur** effect（最厚最糊）
   *   官方 FAQ 反向印证方向：「沉浸式系统材质越薄、**系统沉浸光感设置越强**，
   *     越容易触发自动反色」—— 反色是给"透"的材质兜底文字对比度的，
   *     说明强档往「薄 + 透」那一端走。
   *   ⚠ 之前写反了（强绑 ULTRA_THICK），真机上强档反而最不透明。
   *
   * ★★ materialColor 必须是**半透明**色（官方明确）：
   *   「纯色必须带透明度，不能完全不透明，否则材质滤镜效果会被完全阻塞」
   *   之前用 0.72~0.90 的近实色，等于自己把玻璃质感糊死了 —— 这就是
   *   "玻璃透明度不够"的根因。现在统一压到 0.30~0.58 区间。
   *
   * ★ 底栏下面压着 H5 的环境光层（body::before 的蓝色渐变），材质太透时
   *   那团蓝会透上来把页签文字淹没（真机踩过：整条底栏变成亮蓝色）。
   *   这里靠「半透明底色 + 页签文字投影」两道保险，而不是靠把色调成实色。
   */
  private matsDark: Array<uiMaterial.ImmersiveOptions> = [
    /* 强：最透（ULTRA_THIN）+ 光效开启 + 几乎不染色
       ★ 染色越淡，材质滤镜透出的下层内容越多 ⇒ 肉眼差异最明显。 */
    { style: uiMaterial.ImmersiveStyle.ULTRA_THIN, interactive: true,
      lightEffect: { color: '#FFFFFF' },
      materialColor: 'rgba(8,12,20,0.06)' },
    /* 均衡：常规厚度 + 光效开启 */
    { style: uiMaterial.ImmersiveStyle.REGULAR, interactive: true,
      lightEffect: { color: '#FFFFFF' },
      materialColor: 'rgba(8,12,20,0.34)' },
    /* 弱：最厚最糊（ULTRA_THICK）+ 关掉光效反馈（弱档就该"没有光"）+ 重染色
       ★ 弱档靠"厚 + 染色重"两头夹击，透不出下层内容，与强档拉开明显差距。 */
    { style: uiMaterial.ImmersiveStyle.ULTRA_THICK, interactive: true,
      lightEffect: null,
      materialColor: 'rgba(8,12,20,0.66)' }
  ];
  private matsLight: Array<uiMaterial.ImmersiveOptions> = [
    /* ★ 浅色主题：只用**白色**染色（不掺灰，否则底栏发灰、很难看）。
       档位梯度主要靠 style 的**厚薄**（ULTRA_THIN→REGULAR→ULTRA_THICK），
       染色只做很轻的辅助，保持通透感：
         强：几乎不染色 → 玻璃最清透，能看见下层内容
         均衡：轻染 → 半透
         弱：稍实 → 明显更糊，但仍是玻璃不是实色板
       （用户反馈：「现在这几档的毛玻璃效果根本不至于看不清」
         ⇒ 不需要靠加重染色来保对比度。） */
    /* 强：最透 + 光效开启 + 几乎不染色 */
    { style: uiMaterial.ImmersiveStyle.ULTRA_THIN, interactive: true,
      lightEffect: { color: '#FFFFFF' },
      materialColor: 'rgba(255,255,255,0.10)' },
    /* 均衡：常规厚度 + 光效开启 */
    { style: uiMaterial.ImmersiveStyle.REGULAR, interactive: true,
      lightEffect: { color: '#FFFFFF' },
      materialColor: 'rgba(255,255,255,0.30)' },
    /* 弱：最厚最糊 + 关掉光效反馈 */
    { style: uiMaterial.ImmersiveStyle.ULTRA_THICK, interactive: true,
      lightEffect: null,
      materialColor: 'rgba(255,255,255,0.52)' }
  ];

  /**
   * 「跟随系统」用的材质：**不指定 style**，把材质厚薄与光效强度**完全**
   * 交给系统设置里的沉浸光感档位决定。
   *
   * ★ 官方文档（ArkUI 沉浸光感指南）：
   *   「沉浸光感会根据设备算力和用户在系统中设置的沉浸光感效果，自适应地调整
   *     沉浸式系统材质和沉浸式空间动效的表现程度」
   *   「同一材质的效果，会受到系统设置应用中沉浸光感配置项的影响」
   *   ⇒ 系统档位（强/均衡/弱）决定材质层本身的厚度与光效；
   *     应用这边只负责给一层**很淡的保底底色**，保证页签文字不被下层高亮淹没，
   *     又不至于把系统材质压死（alpha 必须低）。
   *
   * ⚠ 为什么还要赋色：材质层再薄，下面的高亮胶囊/大按钮也会透上来。
   *   这里给的是"淡半透明 + 跟主题一致"的一层，颜色本身仍由系统材质主导。
   */
  private matAutoDark: uiMaterial.ImmersiveOptions = {
    interactive: true, lightEffect: { color: '#FFFFFF' },
    materialColor: 'rgba(8,12,20,0.16)'
  };
  private matAutoLight: uiMaterial.ImmersiveOptions = {
    interactive: true, lightEffect: { color: '#FFFFFF' },
    materialColor: 'rgba(255,255,255,0.20)'
  };

  /**
   * 取当前应��的材质。
   * @param lv 手动档位下标：0 强 / 1 均衡 / 2 弱
   */
  private matOf(lv: number): uiMaterial.ImmersiveMaterial {
    const i: number = Math.min(2, Math.max(0, lv));
    return new uiMaterial.ImmersiveMaterial((this.dark ? this.matsDark : this.matsLight)[i]);
  }

  /**
   * 按当前模式取材质：auto → 不指定 style 的系统材质；其余 → 三档之一。
   *
   * ★★ 必须**每次新建对象**（而不是复用静态实例）：
   *   ArkUI 的 systemMaterial 属性按**引用**比较是否需要重新取景 ——
   *   复用同一个实例时，切档后属性值没变，材质滤镜不会重新渲染，
   *   真机表现就是"切了档但画面一模一样"（踩过）。
   */
  private matCurrent(): uiMaterial.ImmersiveMaterial {
    if (this.matMode === 'auto') {
      return new uiMaterial.ImmersiveMaterial(this.dark ? this.matAutoDark : this.matAutoLight);
    }
    return this.matOf(this.manualLevel());
  }

  /**
   * 手动档位下标：**强 0 / 均衡 1 / 弱 2**（与 matsDark/matsLight 的下标一致）。
   * ★ 强 = 0 = ULTRA_THIN（最透）—— 与系统「强 = 通透质感与光效显著」对齐。
   */
  private manualLevel(): number {
    if (this.matMode === 'strong') { return 0; }
    if (this.matMode === 'weak') { return 2; }
    return 1;
  }

  /**
   * 当前是否应当使用系统材质。
   * ★ 2.05L：取消「关闭」档后，只剩"设备支不支持"这一个条件。
   *   设备不支持时退化成自绘半透明底色（见各处的 backgroundColor 分支）。
   */
  private matEnabled(): boolean {
    return this.matSupported;
  }

  /**
   * 探测系统材质能力：
   *   · isImmersiveMaterialSupported —— 设备支不支持沉浸式材质；
   *   · getGlobalMaterialLevel —— 设备算力档（EXQUISITE 高 / GENTLE 中 / SMOOTH 低），
   *     官方说明材质表现会随这个档位自适应，作为"跟随系统"时给用户的说明依据。
   */
  private probeMaterial(): void {
    try {
      this.matSupported = uiMaterial.isImmersiveMaterialSupported();
    } catch (e) {
      this.matSupported = false;
    }
    try {
      const lv: number = uiMaterial.getGlobalMaterialLevel();
      // EXQUISITE=0(高算力) / GENTLE=1(中) / SMOOTH=2(低)
      this.sysMatLevel = lv === 0 ? 2 : (lv === 1 ? 1 : 0);
    } catch (e) {
      this.sysMatLevel = 1;
    }
    hilog.info(0x0000, TAG, 'material supported=%{public}s sysLevel=%{public}d',
      String(this.matSupported), this.sysMatLevel);
  }

  aboutToAppear(): void {
    this.bridge.setContext(getContext(this) as common.UIAbilityContext);
    // 探测设备沉浸式材质能力（决定「跟随系统」能给出什么、支不支持）
    this.probeMaterial();

    this.topInset = SystemBars.topInset();
    this.bottomInset = SystemBars.bottomInset();
    this.bridge.setChromeHook((payload: string): void => {
      this.onChrome(payload);
    });
    this.watchSystemTheme();
    // 避让区是异步测出来的，首帧取一次，随后再补推（页面可能还没起来）
    setTimeout((): void => {
      this.topInset = SystemBars.topInset();
      this.bottomInset = SystemBars.bottomInset();
      this.pushInsets();
      setTimeout((): void => {
        this.pushInsets();
      }, 600);
      setTimeout((): void => {
        this.pushInsets();
      }, 1800);
    }, 120);
  }

  aboutToDisappear(): void {
    this.offSystemTheme();
  }

  /**
   * 页面回到前台：重新探测系统材质能力。
   *
   * ★ 「跟随系统」档下，用户可能在系统设置里改了「桌面和个性化 → 沉浸光感」的档位，
   *   回到应用时要把新的能力读回来，并让 H5 刷新那一行状态说明。
   */
  onPageShow(): void {
    this.probeMaterial();
    // 推给 H5：让它重新拉一次 materialState 并刷新右侧状态文字
    setTimeout((): void => {
      this.runJs('window.__refreshMatInfo && window.__refreshMatInfo()');
    }, 260);
  }

  /** 监听系统深浅色 —— 「跟随系统」能不能真的跟随，全靠这一条。 */
  private watchSystemTheme(): void {
    if (this.envId >= 0) {
      return;
    }
    try {
      const ctx = getContext(this) as common.UIAbilityContext;
      // 首帧先把系统当前值取准（ability 自己的 config 即系统值，本应用未强制色模式）
      Theme.setSystemDark(ctx.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK);
      const cb: EnvironmentCallback = {
        onConfigurationUpdated: (config: Configuration): void => {
          const isDark: boolean = config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
          Theme.setSystemDark(isDark);
          // 推给 H5：只有「跟随系统」模式需要立刻重绘，其它模式 H5 自己会忽略
          this.runJs('window.__onSysDark && window.__onSysDark(' + (isDark ? 1 : 0) + ')');
          hilog.info(0x0000, TAG, 'system colorMode -> %{public}s', isDark ? 'dark' : 'light');
        },
        onMemoryLevel: (level: number): void => {
          hilog.info(0x0000, TAG, 'memory level %{public}d', level);
        }
      };
      this.envId = ctx.getApplicationContext().on('environment', cb);
    } catch (e) {
      hilog.warn(0x0000, TAG, 'watch system theme failed: %{public}s', (e as Error).message);
    }
  }

  private offSystemTheme(): void {
    if (this.envId < 0) {
      return;
    }
    try {
      const ctx = getContext(this) as common.UIAbilityContext;
      ctx.getApplicationContext().off('environment', this.envId);
    } catch (e) {
      // 忽略
    }
    this.envId = -1;
  }

  /** 解析 H5 推上来的壳状态：page=…;mode=…;dark=0|1;snd=0|1;mat=0..4;matoff=0|1 */
  private onChrome(payload: string): void {
    const parts: string[] = payload.split(';');
    for (let i = 0; i < parts.length; i++) {
      const p: string = parts[i];
      const at: number = p.indexOf('=');
      if (at <= 0) {
        continue;
      }
      const k: string = p.substring(0, at);
      let v: string = p.substring(at + 1);
      try {
        v = decodeURIComponent(v);
      } catch (e) {
        // 保持原样
      }
      if (k === 'page') {
        const isSet: boolean = (v === 'settings');
        if (this.inSettings !== isSet) {
          this.inSettings = isSet;
        }
        if (this.curPage !== v) {
          this.curPage = v;
        }
        const idx: number = this.PAGES.indexOf(v);
        if (idx >= 0 && idx !== this.tab) {
          this.tab = idx;
          this.showKeys = (idx === 1);
          try {
            this.tabsCtrl.changeIndex(idx);
          } catch (e) {
            // 控制器未就绪时忽略
          }
        }
      } else if (k === 'dark') {
        const isDark: boolean = (v === '1');
        if (this.dark !== isDark) {
          this.dark = isDark;
          this.applyColorMode();
        }
      } else if (k === 'mode') {
        if (this.themeMode !== v) {
          this.themeMode = v;
          this.applyColorMode();
        }
      } else if (k === 'snd') {
        const on: boolean = (v !== '0');
        if (this.soundOn !== on) {
          this.soundOn = on;
        }
      } else if (k === 'mat') {
        // 值域：auto（跟随系统）/ strong / mid / weak / off
        /* 'off' 是 2.05L 之前的旧值（现已取消该档），归一到 'auto' 兼容一下。 */
        if (v === 'off') { v = 'auto'; }
        if (v === 'auto' || v === 'strong' || v === 'mid' || v === 'weak') {
          if (this.matMode !== v) {
            this.matMode = v;
            // ★ 递增 epoch：让 key() 变化，强制 ArkUI 重建玻璃层、重新取景
            this.matEpoch++;
            hilog.info(0x0000, TAG, 'material mode -> %{public}s (epoch %{public}d)', v, this.matEpoch);
          }
        }
      }
    }
  }

  /**
   * 让系统材质按「当前实际主题」渲染 —— 否则深色界面会配上一层乳白的材质。
   *
   * ★ 只在**强制档**（深色 / 浅色 / 按时间段）才 setColorMode；
   *   「跟随系统」必须回到 COLOR_MODE_NOT_SET ——
   *   一旦强制，context.config.colorMode 就不再是系统真值，
   *   H5 的 sysDark 会一直读到被我们写死的那个值（腾势包踩过这个坑）。
   */
  private applyColorMode(): void {
    try {
      const ctx = getContext(this) as common.UIAbilityContext;
      const app = ctx.getApplicationContext();
      if (this.themeMode === 'system') {
        app.setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
      } else {
        app.setColorMode(this.dark
          ? ConfigurationConstant.ColorMode.COLOR_MODE_DARK
          : ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT);
      }
    } catch (e) {
      // 系统拒绝时不影响界面
    }
  }

  /** 把原生测出来的避让区推给 H5（ArkWeb 里 env(safe-area-inset-*) 实测为 0）。 */
  private pushInsets(): void {
    this.runJs('window.__setInsets && window.__setInsets(' + this.topInset + ',' + this.bottomInset + ')');
  }

  private runJs(code: string): void {
    try {
      this.controller.runJavaScript(code);
    } catch (e) {
      // 页面还没起来，忽略
    }
  }

  /** 只在 H5 里"点"原生壳上的等价元素 —— 逻辑仍归 H5，不另写一套。 */
  private clickH5(id: string): void {
    this.runJs('var e=document.getElementById("' + id + '");if(e){e.click();}');
  }

  private goPage(page: string): void {
    this.runJs('window.__nativeGo && window.__nativeGo("' + page + '")');
  }

  /**
   * 统一切页。
   * ★ 2026-12-12：底栏「蓝牙」(idx=1) 不再进 H5 的蓝牙页，改成显示原生钥匙页
   *   （扫码凭据 → 写进 ESP32 / 看设备状态）。其余三页逻辑不变。
   */
  private switchTab(idx: number): void {
    if (idx < 0 || idx > 3) {
      return;
    }
    this.tab = idx;
    this.curPage = this.PAGES[idx];
    this.inSettings = false;
    this.showKeys = (idx === 1);
    if (idx !== 1) {
      this.goPage(this.PAGES[idx]);
    }
    try {
      this.tabsCtrl.changeIndex(idx);
    } catch (e) {
      // 控制器未就绪时忽略
    }
  }

  private buzz(kind: string): void {
    try {
      this.bridge.haptic(kind);
    } catch (e) {
      // 无震动能力时静默
    }
  }

  private fg(): string {
    return this.dark ? '#EEF0F4' : '#1A1F2E';
  }

  private fgDim(): string {
    return this.dark ? '#93A0B8' : '#5D6B82';
  }

  private accent(): string {
    // 浅色主题用更深的蓝：浅底上 #1976D2 偏灰，选中态不够跳
    return this.dark ? '#5AB0FF' : '#0E5AC6';
  }

  /** 选中光点的辉光色（浅色下也要看得见）。 */
  private accentGlow(): string {
    return this.dark ? 'rgba(90,176,255,0.55)' : 'rgba(14,90,198,0.45)';
  }

  /**
   * 图标：走 rawfile 里的 SVG（与 H5 / 服务卡片同一套路径），Image.fillColor 上色。
   * ⚠ 不用 Shape + Path().commands() —— 真机上那套路径解析只画出一个小点，换 SVG 才稳。
   */
  private iconFile(kind: string): Resource {
    switch (kind) {
      case 'car':
        return $rawfile('icons/ic_tab_vehicle.svg');
      case 'ble':
        return $rawfile('icons/ic_tab_ble.svg');
      case 'trips':
        return $rawfile('icons/ic_tab_trips.svg');
      case 'account':
        return $rawfile('icons/ic_account.svg');
      case 'sound':
        return $rawfile('icons/ic_sound.svg');
      case 'moon':
        return $rawfile('icons/ic_moon.svg');
      case 'key':
        return $rawfile('icons/ic_key_unlocked.svg');
      case 'gear':
        return $rawfile('icons/ic_tab_settings.svg');
      default:
        return $rawfile('icons/ic_moon.svg');
    }
  }

  @Builder
  ico(kind: string, size: number, color: string) {
    Image(this.iconFile(kind))
      .width(size)
      .height(size)
      .objectFit(ImageFit.Contain)
      .fillColor(color)
      /* ⚠ 2.05L：**不要**给图标加 shadow() ——
         ArkUI 的 shadow() 投影的是 Image 的**组件矩形**，不是 SVG 的图形轮廓，
         深色主题下每个图标都会被套一个方形暗框（真机可见，非常难看）。
         图标可读性靠两条保证：
           · 底栏：图标本身是亮色（深色主题）/ 深色（浅色主题），压在玻璃上足够清晰；
           · 顶栏：按钮有 sheen() 描边 + 圆形玻璃底，轮廓分明。
         真正的可读性兜底放在**页签文字**上（Text.textShadow 按字形投影，无方框）。 */
  }

  /** 玻璃边高光：系统材质会把 borderWidth 重置掉，所以边框画在 overlay 层（该层不挂材质）。 */
  @Builder
  sheen(size: number, radius: number) {
    Column()
      .width(size)
      .height(size)
      .borderRadius(radius)
      .border({ width: 1, color: this.dark ? '#40FFFFFF' : '#48000000' })
  }

  /** 顶栏按钮层：Navigation 标题栏里只放三颗材质按钮，右对齐。 */
  @Builder
  topButtons() {
    Row({ space: 9 }) {
      // 🔊 操作音效（开=亮色；关=灰 + 一道斜杠）
      Stack() {
        this.ico('sound', 20, this.soundOn ? this.fg() : this.fgDim())
        if (!this.soundOn) {
          Row()
            .width(24)
            .height(2)
            .borderRadius(1)
            .backgroundColor(this.fgDim())
            .rotate({ angle: -45 })
        }
      }
      .width(40)
      .height(40)
      .borderRadius(20)
      .alignContent(Alignment.Center)
      .backgroundColor(this.matEnabled() ? Color.Transparent : (this.dark ? '#33FFFFFF' : '#B8FFFFFF'))
      .systemMaterial(this.matEnabled() ? this.matCurrent() : uiMaterial.Material.empty)
      /* ★ 2.05L：切档时用 key() 强制重建这个按钮 ——
         ArkUI 的 systemMaterial 走增量更新，光换材质对象**不保证**重新取景，
         真机表现是"切了档但滤镜只变了一半"（强档彩度只有冷启动时的 40%）。 */
      .key('snd-' + this.matMode + '-' + this.dark + '-' + this.matEpoch)
      .overlay(this.sheen(40, 20), { align: Alignment.Center })
      .onClick(() => {
        this.buzz('light');
        this.clickH5('btnSound');
      })

      // 🌙 主题快切（跟随系统 → 深色 → 浅色）
      Stack() {
        this.ico('moon', 19, this.fg())
      }
      .width(40)
      .height(40)
      .borderRadius(20)
      .alignContent(Alignment.Center)
      .backgroundColor(this.matEnabled() ? Color.Transparent : (this.dark ? '#33FFFFFF' : '#B8FFFFFF'))
      .systemMaterial(this.matEnabled() ? this.matCurrent() : uiMaterial.Material.empty)
      /* ★ 2.05L：key() 强制重建 —— 见上方音效按钮的说明 */
      .key('moon-' + this.matMode + '-' + this.dark + '-' + this.matEpoch)
      .overlay(this.sheen(40, 20), { align: Alignment.Center })
      .onClick(() => {
        this.buzz('light');
        this.clickH5('btnTheme');
      })

      // ★ 2026-12-12：原来这里的 🔑 钥匙按钮已删除 ——
      //   钥匙页入口搬到下方底栏的「蓝牙」页签。
      // ⚙️ 设置（停在设置页时高亮）
      Stack() {
        this.ico('gear', 20, this.inSettings ? this.accent() : this.fg())
      }
      .width(40)
      .height(40)
      .borderRadius(20)
      .alignContent(Alignment.Center)
      .backgroundColor(this.matEnabled() ? Color.Transparent : (this.dark ? '#33FFFFFF' : '#B8FFFFFF'))
      .systemMaterial(this.matEnabled() ? this.matCurrent() : uiMaterial.Material.empty)
      /* ★ 2.05L：key() 强制重建 —— 见上方音效按钮的说明 */
      .key('gear-' + this.matMode + '-' + this.dark + '-' + this.matEpoch)
      .overlay(this.sheen(40, 20), { align: Alignment.Center })
      .onClick(() => {
        this.buzz('light');
        this.clickH5('btnSettings');
      })
    }
    .width('100%')
    .height(56 + this.topInset)
    .padding({ left: 18, right: 18, top: this.topInset })
    .justifyContent(FlexAlign.End)
    .alignItems(VerticalAlign.Center)
  }

  private tabIconName(idx: number): string {
    switch (idx) {
      case 0:
        return 'car';
      case 1:
        return 'key';      /* ★ 2026-12-12：底栏第二格改名「钥匙」，图标也跟着换 */
      case 2:
        return 'trips';
      default:
        return 'account';
    }
  }

  /**
   * 底栏单个页签（材质由 Tabs 的 barFloatingStyle 铺底）。
   * ★ 自己挂 onClick 驱动切页：不能只靠 Tabs 的 onChange ——
   *   停在设置页时 Tabs index 没变，onChange 不触发，点哪个标签都切不回去。
   */
  @Builder
  tabItem(idx: number) {
    Column({ space: 3 }) {
      this.ico(this.tabIconName(idx), 23, this.tab === idx ? this.accent() : this.fgDim())
      Text(this.LABELS[idx])
        .fontSize(10.5)
        .fontColor(this.tab === idx ? this.accent() : this.fgDim())
        /* ★ 2.05L：材质变透后，底栏下面 H5 的高亮内容（选中胶囊、环境光层）
           会透上来把页签文字淹没（真机踩过：整条底栏变成亮蓝色）。
           这里给文字加一层同色系投影兜底 —— 不靠把材质色调成实色解决。 */
        .textShadow({
          radius: 6,
          color: this.dark ? '#B3000000' : '#B3FFFFFF',
          offsetX: 0,
          offsetY: 0
        })
      /* 选中光点：一颗带辉光的小点 —— 深浅都看得清，又不是"胶囊底块"那种笨重感。
         ★ 2026-12-12：不再用 if 只给选中项画（那样选中项的文字会被顶高一截，
         四个标签对不齐），改成始终占位、用透明度控制。 */
      Row()
        .width(14)
        .height(3)
        .borderRadius(2)
        .backgroundColor(this.accent())
        .shadow({ radius: 8, color: this.accentGlow(), offsetY: 0 })
        .opacity(this.tab === idx ? 1 : 0)
    }
    .width('100%')
    .height(54 + this.bottomInset)
    /* ★ 2026-12-12：再贴底一些 —— 内容底对齐，距屏幕底只留 10vp（手势条上方） */
    .padding({ top: 0, bottom: 10 })
    .backgroundColor(Color.Transparent)
    .justifyContent(FlexAlign.End)
    .alignItems(HorizontalAlign.Center)
    .onClick(() => {
      const page: string = this.PAGES[idx];
      if (this.curPage === page && this.showKeys === (idx === 1)) {
        return;
      }
      this.buzz('light');
      this.switchTab(idx);
    })
  }

  /** 只在本地页面内导航，远程页面拿不到 AndroidBridge。 */
  private allowLocalOnly(url: string): boolean {
    return url.startsWith('resource://') || url.startsWith('file://') ||
      url.startsWith('about:') || url.startsWith('data:') || url.startsWith('blob:');
  }

  /** 渲染进程崩溃/被回收 → 重建；连续失败提示用户手动重开。 */
  private onRenderExit(reason: number): void {
    const now: number = Date.now();
    this.renderExitAt = this.renderExitAt.filter((t: number) => now - t < 60 * 1000);
    this.renderExitAt.push(now);
    hilog.error(0x0000, TAG, 'ArkWeb render exited reason=%{public}d count=%{public}d',
      reason, this.renderExitAt.length);
    if (this.renderExitAt.length > 3) {
      promptAction.showToast({ message: '界面渲染连续出错，请退出后台重新打开本应用', duration: 4000 });
      return;
    }
    setTimeout(() => {
      try {
        this.controller.refresh();
        hilog.info(0x0000, TAG, 'ArkWeb render rebuilt by refresh()');
      } catch (e) {
        hilog.error(0x0000, TAG, 'refresh failed: %{public}s', (e as Error).message);
      }
    }, 300);
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Stack({ alignContent: Alignment.Bottom }) {
        // ── 内容：H5 全屏，滚动内容从两条悬浮栏底下穿过 ──
        Navigation() {
          Web({ src: 'resource://rawfile/index.html', controller: this.controller })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(true)
            .imageAccess(true)
            .onlineImageAccess(true)
            .mixedMode(MixedMode.None)
            .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
            .onLoadIntercept((event) => {
              try {
                const url: string = event.data.getRequestUrl();
                if (this.allowLocalOnly(url)) {
                  return false;
                }
                hilog.warn(0x0000, TAG, 'blocked remote navigation: %{public}s',
                  url.substring(0, 160));
                return true;
              } catch (e) {
                return true;
              }
            })
            .onRenderExited((event) => {
              this.onRenderExit(event.renderExitReason as number);
            })
            .onErrorReceive((event) => {
              try {
                hilog.error(0x0000, TAG, 'web resource error: %{public}s · %{public}s',
                  event.request.getRequestUrl().substring(0, 160),
                  event.error.getErrorInfo());
              } catch (e) {
                // 忽略
              }
            })
            .javaScriptProxy({
              object: this.bridge,
              name: 'AndroidBridge',
              methodList: CarNativeBridge.METHOD_LIST,
              controller: this.controller
            })
            .onControllerAttached(() => {
              this.bridge.onAttached();
            })
            .onConsole((event) => {
              try {
                const msg: string = event?.message?.getMessage?.() ?? '';
                if (msg !== '') {
                  hilog.info(0x0000, 'H5Console', '%{public}s', msg.substring(0, 500));
                }
              } catch (e) {
                // 忽略
              }
              return false;
            })
            .onPageEnd(() => {
              // 页面一起来就把真实避让区推过去（H5 的 env() 拿不到数）
              this.pushInsets();
              // ★ 开发期验证：H5 已就绪，此时下发档位才不会被首次同步覆盖
              // 桥注入可能晚于首帧：探测不到就 register + refresh（桥必达）
              try {
                this.controller.runJavaScript('typeof window.AndroidBridge')
                  .then((r: string) => {
                    const v: string = String(r).replace(/["']/g, '').trim();
                    if (v === 'undefined') {
                      hilog.warn(0x0000, TAG, 'AndroidBridge missing -> re-register + refresh');
                      this.controller.registerJavaScriptProxy(
                        this.bridge, 'AndroidBridge', CarNativeBridge.METHOD_LIST);
                      this.controller.refresh();
                    } else {
                      hilog.info(0x0000, TAG, 'AndroidBridge present (%{public}s)', v);
                    }
                  })
                  .catch((e: object) => {
                    hilog.warn(0x0000, TAG, 'bridge probe failed: %{public}s', JSON.stringify(e));
                  });
              } catch (e) {
                // 极端时序下忽略（H5 轮询仍会自愈）
              }
            })
            .width('100%')
            .height('100%')
            .backgroundColor(this.dark ? '#080C14' : '#F0F3F8')
        }
        .title({ builder: this.topButtons(), height: 56 + this.topInset }, {
          // STACK：内容区延伸到标题栏下方 —— 沉浸光感的最佳前置条件
          barStyle: BarStyle.STACK,
          // 关掉标题栏自带材质：只要按钮是玻璃，文字后面不要整条遮罩
          systemMaterial: uiMaterial.Material.empty,
          backgroundColor: Color.Transparent
        })
        .hideBackButton(true)
        .hideToolBar(true)
        .mode(NavigationMode.Stack)
        .width('100%')
        .height('100%')
        .backgroundColor(Color.Transparent)

        /* ★ 2026-12-12：底栏「蓝牙」页 = 原生钥匙页。
           放在 Navigation 之后、Tabs 之前 —— 盖住 H5，底栏仍浮在最上层。 */
        if (this.showKeys) {
          Keys({ embedded: true, dark: this.dark, padTop: this.topInset, padBottom: 62 + this.bottomInset })
            .width('100%')
            .height('100%')
        }

        // ── 底栏：贴底 dock（不透明，整幅铺满；内容区高度为 0，不挡 H5 触摸）──
        Tabs({ barPosition: BarPosition.End, index: this.tab, controller: this.tabsCtrl }) {
          TabContent() {
            Column() {
            }
          }.tabBar(this.tabItem(0))

          TabContent() {
            Column() {
            }
          }.tabBar(this.tabItem(1))

          TabContent() {
            Column() {
            }
          }.tabBar(this.tabItem(2))

          TabContent() {
            Column() {
            }
          }.tabBar(this.tabItem(3))
        }
        .height(54 + this.bottomInset)
        .barHeight(54 + this.bottomInset)
        .vertical(false)
        .scrollable(false)
        .divider({ strokeWidth: 0 })
        /* ★ 2026-12-12（用户口径「做成贴底的 dock，底栏不透明」）：
           去掉 barFloatingStyle / barOverlap 的悬浮玻璃，改成整条不透明底，
           并压到屏幕最底边。底色比页面底稍亮一档，肉眼能看出这是一条 dock。 */
        .barBackgroundColor(this.dark ? '#0F1622' : '#FFFFFF')
        .key('dock-' + this.dark)
        /* ★ 2026-12-12：底栏要真的贴到屏幕最底边 —— 不伸进安全区的话，
           它总是停在手势条上方，看着像"没贴底"。 */
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.BOTTOM])
        .width('100%')
        .onAreaChange((_o: Area, n: Area) => {
          this.barW = Number(n.width);
        })
        .gesture(
          /* 底栏盖住了 Web，横滑要自己接。目标页按**松手时手指落在哪一格**算。 */
          PanGesture({ direction: PanDirection.Horizontal, distance: 20 })
            .onActionEnd((e: GestureEvent) => {
              if (Math.abs(e.offsetX) < 36) {
                return;
              }
              const w: number = this.barW > 100 ? this.barW : 360;
              const margin: number = 16;
              const itemW: number = (w - margin * 2) / 4;
              const fl: FingerInfo[] = e.fingerList;
              const x: number = fl.length > 0 ? fl[0].localX - margin : 0;
              const idx: number = Math.min(3, Math.max(0, Math.floor(x / itemW)));
              if (idx === this.tab) {
                return;
              }
              this.switchTab(idx);
            })
        )
        .onChange((idx: number) => {
          if (idx === this.tab) {
            return;
          }
          this.switchTab(idx);
        })
      }
      .width('100%')
      .height('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.dark ? '#080C14' : '#F0F3F8')
  }
}
