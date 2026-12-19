/* ══════════════════════════════════════════════════════════════
   BYD 控车 · 界面逻辑
   车况数据由本机直连比亚迪云取回（无自有服务器）；蓝牙控车走车机链路。
   不依赖任何第三方 App 的接口、回调或 SDK。
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var B = window.AndroidBridge || null;
  var $ = function (id) { return document.getElementById(id); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function call(name) {
    /* ★ 鸿蒙真机修复：resource://rawfile 本地页加载极快，javaScriptProxy 注入可能晚于
       首帧脚本 —— 旧写法只在加载瞬间抓一次 B，抓空就永久 null、所有功能静默哑火。
       现改为每次调用前重查一次桥，桥"晚到"时功能自动恢复。 */
    if (!B) B = window.AndroidBridge || null;
    if (!B || typeof B[name] !== 'function') return null;
    try { return B[name].apply(B, Array.prototype.slice.call(arguments, 1)); }
    catch (e) { return null; }
  }
  function json(s, fb) {
    /* ★ 2026-10-17 真机修复：鸿蒙 ArkWeb 的 runJavaScript 推送传的是**真 JS 对象**，
       安卓桥时代传的是 JSON 字符串。JSON.parse(对象) → "[object Object]" 解析失败
       → 所有 onStatus/onWatchQr/onConfig/onDiag 一律拿到兜底 {} —— 收到了也渲染不出。
       统一兼容：对象直接返回，字符串才 parse。 */
    if (s && typeof s === 'object') return s;
    try { return JSON.parse(s || ''); } catch (e) { return fb; }
  }

  /* ─────────── 小工具 ─────────── */
  /* ★★★ 3.14.158（用户：「车牌号双击界面所有关于车牌号隐藏」）：
     双击主界面那颗「车牌」小标签 = 显示 / 隐藏**界面上所有车牌号**（隐私遮挡，
     给别人看手机或截图时用）。状态存 localStorage（与主题同一套持久化方式），
     重启 App 仍生效；再双击一次就恢复。
     ⚠ 隐的是**显示层**，不是数据层 —— 车况照常刷新，只是车牌位置打成掩码。 */
  var PLATE_HIDE_KEY = 'qinl_plate_hidden';
  var PLATE_MASK = '••••••';
  var plateHidden = false;
  try { plateHidden = (localStorage.getItem(PLATE_HIDE_KEY) === '1'); } catch (e) {}
  /* 最近一次读到的车牌原文 —— 原生回执里拼好的字符串靠它再做一次替换 */
  var knownPlate = '';
  /* 把一段文本里出现的车牌换成掩码（仅隐藏态、且车牌已知时才换） */
  function maskPlate(text) {
    if (!plateHidden || !text || !knownPlate) return text;
    return String(text).split(knownPlate).join(PLATE_MASK);
  }

  var toastTimer = null;
  function toast(msg, kind) {
    var t = $('toast');
    t.textContent = maskPlate(msg);
    t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; }, 2600);
  }
  function fmtNum(v, d) {
    if (v === null || v === undefined || v === '' || isNaN(v)) return '--';
    var n = Number(v);
    return d === undefined ? String(Math.round(n)) : n.toFixed(d);
  }
  /* ★ 3.15.54（用户 2026-10-11「改成 时 分，不然太长，第一个卡片会把空调状态折叠」）：
     首页那条充电时长用**短格式** —— <1 小时只给分钟；≥1 小时给「X 时 Y 分」；整点省略分。
     （原「X 小时 Y 分钟」太长，右侧不换行会把左边的空调数据挤到折行。） */
  function fmtDur(min) {
    var m = Math.round(Number(min));
    if (!isFinite(m) || m <= 0) return '';
    if (m < 60) return m + ' 分';
    var h = Math.floor(m / 60), r = m % 60;
    return r > 0 ? (h + ' 时 ' + r + ' 分') : (h + ' 时');
  }
  /* ★ 2026-10-19（用户：「更新日志也去除掉」）：
     整块删除 —— APK_BASE（作者下载站地址）、APK_VERS（服务器上真实存在的安装包版本）、
     APP_CHANGELOG（累计版本历史常量）三者**只服务于设置页「更新日志」卡**，卡片删了它们就是死代码。
     连带效果：包里不再有任何指向作者服务器的地址，安装包也不再有安卓 APK 下载入口。
     版本号仍由 renderAboutChangelog() 填充（关于卡「版本」行 + 底部常驻版本行）。 */
  /* ★ 3.14.171：车型名净化（与原生 BydLocal.cleanModelName **同规则**，这里是显示层兜底）。
     用户 2026-10-07 截图：车名显示成「秦L (HA3HL HA3HK HA3HU)」—— 云端「车辆列表」对部分车
     把**生产型号代码**塞进了 modelName。规则（只做减法）：删掉「括号内无中文且含空格」的括号段
     （型号代码的形态）；含中文的（如「（冠军版）」）和单段的（如「（120KM）」）一律保留。
     为什么要在前端也做一遍：车辆信息在原生侧缓存 1 小时、车况还有 `stale` 缓存态，
     升级后首屏可能先拿到旧的脏值 ⇒ 显示层再兜一层，保证一眼就是干净的。 */
  function cleanModel(s) {
    if (!s) return '';
    return String(s).replace(/[（(]\s*([^)）]*?)\s*[)）]/g, function (m, inner) {
      var hasCjk = /[\u4e00-\u9fff\u3400-\u4dbf]/.test(inner);
      var hasLower = /[a-z]/.test(inner);
      var hasDigit = /[0-9]/.test(inner);
      var hasSep = inner.indexOf(' ') >= 0 || inner.indexOf('_') >= 0;
      var allUpper = !hasDigit && inner.length >= 4 && /^[A-Z]+$/.test(inner);
      return (!hasCjk && !hasLower && (hasSep || allUpper)) ? ' ' : m;
    }).replace(/\s+/g, ' ').trim();
  }
  /* ★★★ 3.14.24 修（用户报「为什么时间是 1970-01-22」）★★★
     秒 / 毫秒时间戳的判据，原来用的是**字符串长度**：
         var ms = Number(ts) * (String(ts).length <= 10 ? 1000 : 1);
     这个判据碰到**带小数点的浮点时间戳**就废了 ——
     服务器 car_hub 的 now() = time.time() 返回 float，序列化成 1790445662.0685594，
     String 之后 **18 个字符 > 10** → 被判成"毫秒" → 不乘 1000 →
     new Date(1790445662) = 1970-01-21 17:20 UTC = **1970-01-22 01:20 北京时间**。
     （老的 ts 是比亚迪云给的 10 位整数，恰好躲过了这个判据，
       所以这个潜在雷一直没爆，直到我加了浮点的 fetch_ts 才踩出来。）

     ⇒ 改成按**数值量级**判断，与字符串形态完全解耦：
       现在的秒级时间戳 ≈ 1.79e9，毫秒级 ≈ 1.79e12；
       分界取 1e11 —— 秒级要 5138 年才够得着，毫秒级在 1973 年就超过，两边都不会误伤。
       同时容错字符串数字（"1790445662.07" 也能正确解析）。 */
  var SEC_MS_CUTOFF = 1e11;   // < 1e11 视为「秒」，否则视为「毫秒」
  function toMs(ts) {
    if (ts === null || ts === undefined || ts === '') return NaN;
    var n = Number(ts);
    if (!isFinite(n) || n <= 0) return NaN;
    return n < SEC_MS_CUTOFF ? n * 1000 : n;
  }
  function fmtTime(ts) {
    if (!ts) return '--';
    var d = new Date(toMs(ts));
    if (isNaN(d.getTime())) return '--';
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  /* ★ 3.14.23：到秒的时间。顶栏「刷新于 …」用它 —— 精确到秒才看得出每次刷新都真的动了。
     ★ 3.14.24：不能再自己算一遍 ms（原实现复制了上面那个坏判据，等于这个坑存了两份）。 */
  function fmtTimeSec(ts) {
    var s = fmtTime(ts);
    if (s === '--') return '--';
    var d = new Date(toMs(ts));
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return s + ':' + p(d.getSeconds());
  }
  function busy(btn, on) { if (btn) btn.classList.toggle('busy', !!on); }
  /* ★ 3.14.23 修：showPage() 里三处 `warn('loadBle', e)` 引用的 warn **根本没定义**，
     而整个文件跑在 'use strict' 下 —— 引用未声明标识符会抛 ReferenceError，
     这个异常又发生在 catch 块内部，等于「catch 了自己再炸一次」，
     直接穿出 showPage() → curPage 落定之后的逻辑全断。现在补上。 */
  function warn(tag, e) {
    try { console.warn('[qinl] ' + tag, e && e.message ? e.message : e); } catch (_) {}
  }

  /* ══════ 2.04-L：老钥匙授权手机号（uid11）═════════════════════════
     老钥匙（LEGACY）认证 = 蓝牙密码 + 车主手机号；云端的 shared_bt_password
     不保证带手机号，没带出来时认证停在「缺少 uid11 候选」——现象是车机连上了
     却解不开锁。这里给一次补录入口：扫码通常会带出，带不出才需要手填。 */
  function loadLegacyPhone() {
    var r = {};
    try { r = json(call('getLegacyPhone'), {}) || {}; } catch (e) { r = {}; }
    var row = $('legacyPhoneRow'), inp = $('inpLegacyPhone');
    if (!row || !inp) return;
    var show = (r.family !== 'dk');
    row.hidden = !show;
    if (!show) return;
    inp.placeholder = r.need ? '云端未带出，请手填' : (r.masked || '11 位手机号');
    inp.dataset.saved = r.phone || '';
    if (document.activeElement !== inp) inp.value = '';
  }

  (function bindLegacyPhone() {
    var b = $('btnLegacyPhoneSave');
    if (!b) return;
    b.addEventListener('click', function () {
      var inp = $('inpLegacyPhone');
      if (!inp) return;
      var v = (inp.value || '').replace(/\D/g, '');
      if (v.length !== 11) { toast('请填 11 位手机号（老钥匙认证用）', 'warn'); return; }
      var r = {};
      try { r = json(call('setLegacyPhone', v), {}) || {}; } catch (e) { r = { ok: false, msg: '保存失败' }; }
      toast(r.msg || (r.ok ? '已保存' : '保存失败'), r.ok ? 'ok' : 'warn');
      if (r.ok) {
        inp.value = '';
        setTimeout(function () { try { loadBle(); } catch (e) {} }, 600);
        setTimeout(loadLegacyPhone, 900);
      }
    });
  })();

  /* ═══════════════ 主题（2.04-L：多色板 + 定时切换）═══════════════
     三档旧口径（system/light/dark）保留原样，新增：
       · auto —— 按时间段切换（默认 19:00–07:00 深色，跨零点也支持）
       · 色板 —— 深色/浅色各 7 套（星夜/极夜黑/深海蓝/夜青花/玄朱/墨玉/夜琉璃；
         晨雾/青花/宣纸/玉青，与深色一行一一对应）
     所有选择都落在 localStorage（与旧版同一个 key 体系，升级不丢设置）；
     生效方式仍是给 <html> 挂 data-theme + data-palette，颜色全走 CSS 变量。 */
  var THEME_KEY = 'qinl_theme';                 /* 旧键，继续写，向后兼容 */
  var THEME_DARK_PAL_KEY = 'qinl_theme_dark_pal';
  var THEME_LIGHT_PAL_KEY = 'qinl_theme_light_pal';
  var THEME_AUTO_KEY = 'qinl_theme_auto';
  var THEME_DEFAULT_AUTO = { start: '19:00', end: '07:00' };

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  function themeMode() {
    var m = lsGet(THEME_KEY) || 'system';
    return (m === 'light' || m === 'dark' || m === 'auto') ? m : 'system';
  }
  function themeAutoCfg() {
    var o = null;
    try { o = JSON.parse(lsGet(THEME_AUTO_KEY) || 'null'); } catch (e) { o = null; }
    if (!o || !/^\d{1,2}:\d{2}$/.test(o.start || '') || !/^\d{1,2}:\d{2}$/.test(o.end || '')) {
      return { start: THEME_DEFAULT_AUTO.start, end: THEME_DEFAULT_AUTO.end };
    }
    return { start: o.start, end: o.end };
  }
  function hm2min(v) {
    var a = String(v || '').split(':');
    return (parseInt(a[0], 10) || 0) * 60 + (parseInt(a[1], 10) || 0);
  }
  /* 现在是否落在「深色时段」内（支持跨零点，如 19:00→07:00） */
  /* 当前时刻（当天第几分钟）：**优先问原生** —— ArkWeb 的 new Date() 时区不一定
     等于系统时区（实测中午被算成深夜，定时切换会判反）。取不到才退回本地时钟。 */
  function nowMinLocal() {
    var v = call('localMinutes');
    var n = parseInt(v, 10);
    if (!isNaN(n) && n >= 0 && n < 1440) return n;
    var d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }
  function inDarkWindow(cfg) {
    var cur = nowMinLocal();
    var a = hm2min(cfg.start), b = hm2min(cfg.end);
    if (a === b) return false;
    return a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
  }
  /* ★ 2.05：新增中国风 / 玻璃质感色板 —— 深色 7 套、浅色 7 套。
     校验用白名单而不是"非空即用"，防止 localStorage 里的旧值/脏值把界面打回无色板。 */
  /* ★ 2.05L：外观系统 v3 —— 10 套主题（深 5 / 浅 5），借沉浸光感重做。
     每套 = 一套色板 + 一层环境光（CSS --art）+ 一种卡片材质（--card / --glass / --radius）。
     白名单校验照旧：localStorage 里的老值/脏值不许把界面打回无色板；
     老键（starlight/oled/navy/warm/celadon…）按 PAL_MIGRATE 映射到新主题，升级不丢"选过"的意图。 */
  var DARK_PALS = ['ink', 'stellar', 'cinnabar', 'gold'];
  var LIGHT_PALS = ['mist', 'porcelain', 'paper', 'jade'];
  /* 老色板 → 新色板映射：琉璃（玻璃感）并进墨夜/宣纸，其余按语义就近 */
  var PAL_MIGRATE = {
    starlight: 'stellar', oled: 'ink', navy: 'stellar',
    warm: 'paper', celadon: 'jade', glass: 'ink',
    porcelain: 'porcelain', cinnabar: 'cinnabar', jade: 'jade', gold: 'gold', mist: 'mist'
  };
  function migratePal(v, list, def) {
    if (list.indexOf(v) >= 0) return v;
    var m = PAL_MIGRATE[v];
    return (m && list.indexOf(m) >= 0) ? m : def;
  }
  function darkPalette() { return migratePal(lsGet(THEME_DARK_PAL_KEY) || 'ink', DARK_PALS, 'ink'); }
  function lightPalette() { return migratePal(lsGet(THEME_LIGHT_PAL_KEY) || 'paper', LIGHT_PALS, 'paper'); }
  /* 系统深浅色：原生 environment 监听会主动推（window.__onSysDark），推之前先问一次桥。
     ★ 2.05L 修：老写法 `call('sysDark') === '1'` —— 桥回的是 JSON 对象
       {"ok":true,"dark":true}，永远不等于字符串 '1' ⇒ 「跟随系统」恒判浅色。
       这就是"月亮图标里的跟随系统不生效"的根因（原生 config 快照不更新是第二层）。 */
  var SYS_DARK = null;
  function sysDarkNow() {
    if (SYS_DARK === null) {
      var r = json(call('sysDark'), null);
      SYS_DARK = !!(r && r.dark === true);
    }
    return SYS_DARK;
  }
  /* 由模式算出「这一刻到底该深还是浅」 */
  function effectiveTheme() {
    var m = themeMode();
    if (m === 'light') return 'light';
    if (m === 'dark') return 'dark';
    if (m === 'auto') return inDarkWindow(themeAutoCfg()) ? 'dark' : 'light';
    return sysDarkNow() ? 'dark' : 'light';
  }
  var lastAppliedTheme = '';
  /* 统一出口：任何入口（顶栏 🌙 / 设置页 chips / 定时器 / 启动恢复）都走这里 */
  function applyTheme(id) {
    var mode = (id === 'light' || id === 'dark' || id === 'auto') ? id : 'system';
    lsSet(THEME_KEY, mode);
    renderTheme();
  }
  function renderTheme() {
    var t = effectiveTheme();
    var pal = (t === 'dark') ? darkPalette() : lightPalette();
    document.documentElement.setAttribute('data-theme', t);
    document.documentElement.setAttribute('data-palette', pal);
    /* 系统栏配色跟着走（原生 SystemBars 读这个值）。只在实际变化时发，避免刷屏。 */
    var bgNow = '';
    try {
      bgNow = (getComputedStyle(document.documentElement).getPropertyValue('--bg') || '').trim();
    } catch (e) { bgNow = ''; }
    var barsArg = (t === 'dark' ? '1' : '0') + '|' + bgNow;
    if (barsArg !== lastAppliedTheme) {
      lastAppliedTheme = barsArg;
      call('setBars', barsArg);
    }
    syncThemeUi(t);
    /* 原生玻璃壳的深浅也跟着换（材质着色 + 图标颜色都在原生侧） */
    try { if (window.__syncChromeFast) window.__syncChromeFast(); } catch (e) {}
  }
  /* 模式 + 色板的完整描述 —— 段标题「主题模式」右侧显示。
     保留"深色 · 墨夜"这种完整写法：模式是主状态，色板是它的补充说明，
     两者一起看才知道现在到底长什么样。 */
  function themeModeLabel() {
    var m = themeMode();
    if (m === 'auto') {
      var mins = nowMinLocal();
      var hh = Math.floor(mins / 60), mm = mins % 60;
      var clock = (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
      return '按时间段 · ' + clock + ' → ' + (effectiveTheme() === 'dark' ? '深色' : '浅色');
    }
    if (m === 'dark') { return '深色 · ' + palName(darkPalette(), 'dark'); }
    if (m === 'light') { return '浅色 · ' + palName(lightPalette(), 'light'); }
    return '跟随系统 · ' + (effectiveTheme() === 'dark' ? '深色' : '浅色');
  }
  function palName(id, kind) {
    var d = { ink: '墨夜', stellar: '星穹', cinnabar: '玄朱', gold: '曜金' };
    var l = { paper: '宣纸', porcelain: '青花', jade: '玉青', mist: '晨雾' };
    return (kind === 'dark' ? d : l)[id] || id;
  }
  /* 设置页 UI 回显（页面没渲染时静默跳过） */
  function syncThemeUi(t) {
    var now = $('themeNow');
    if (now) now.textContent = themeModeLabel();
    var mode = themeMode();
    var wrap = $('chipThemeMode');
    if (wrap) {
      $$('.chip', wrap).forEach(function (c) {
        c.classList.toggle('active', c.getAttribute('data-mode') === mode);
      });
    }
    var dp = $('palGridDark');
    if (dp) {
      $$('.pal', dp).forEach(function (c) {
        c.classList.toggle('on', c.getAttribute('data-pal') === darkPalette());
      });
    }
    var lp = $('palGridLight');
    if (lp) {
      $$('.pal', lp).forEach(function (c) {
        c.classList.toggle('on', c.getAttribute('data-pal') === lightPalette());
      });
    }
    var box = $('themeAutoBox');
    if (box) box.hidden = (mode !== 'auto');
    var c = themeAutoCfg();
    var i1 = $('inpThemeDarkStart'), i2 = $('inpThemeDarkEnd');
    if (i1 && document.activeElement !== i1) i1.value = c.start;
    if (i2 && document.activeElement !== i2) i2.value = c.end;
  }
  /* 定时模式：每 30 秒对一次表；跨过时段边界就自动换主题 */
  var themeTickTimer = null;
  function startThemeTicker() {
    if (themeTickTimer) return;
    themeTickTimer = setInterval(function () {
      if (themeMode() === 'auto') renderTheme();
    }, 30 * 1000);
  }

  /* ─────────── 页面切换 ─────────── */
  var TITLES = { home: ['BYD 控车', ''], ble: ['蓝牙钥匙', ''], trips: ['行程与里程', ''], account: ['账户', ''], settings: ['设置', ''] };
  var curPage = 'home';
  /* ★★★ 3.15.94：示波器常驻蓝牙页 —— 进页启动渲染循环/恒扫，离页停止（由 initScope 赋值）。 */
  var scopePageEnter = null, scopePageLeave = null;
  /* ★ 3.14.23：showPage(id, forcedDir) —— 第二个参数给左右滑动用，
     滑动方向是用户手指决定的（左滑 = 下一标签），不能靠"是不是回首页"去猜。 */
  function showPage(id, forcedDir) {
    if (id === curPage && id !== 'ble') return; /* 同页不重复切换（除 ble 每次刷新） */
    var dir = forcedDir || (id === 'home' ? 'slide-right' : (curPage === 'home' ? 'slide-left' : ''));
    $$('.page').forEach(function (p) {
      var act = p.id === 'page-' + id;
      p.classList.toggle('active', act);
      if (dir && act) { p.classList.remove('slide-left','slide-right'); void p.offsetWidth; p.classList.add(dir); }
    });
    $$('.nav-item').forEach(function (n) { n.classList.toggle('active', n.dataset.page === id); });
    /* ★ 3.14.21 修（用户报：「显示不全，且处于第四个标签页面切换不到第三个」）：
       curPage 必须**在页面回调之前**落定。原实现把它写在函数末尾，一旦下面任一渲染回调抛异常，
       这一行就被整个跳过 → curPage 与「当前真正显示的页面」失同步 →
       再点回上一页时被开头的「同页守卫」(id === curPage) 直接 return，
       表现就是「点导航没反应、切不过去」。
       另给每个页面回调独立 try/catch：单页渲染异常不许再拖垮导航。 */
    curPage = id;
    /* ★★★ 3.15.26：设置已不是底部标签 ⇒ .nav-item 高亮不再覆盖设置页，
       改为把右上角那颗 ⚙️ 高亮（提示"当前正停在设置页"）。 */
    var _bsEl = $('btnSettings');
    if (_bsEl) _bsEl.classList.toggle('active', id === 'settings');
    var c = $('content'); if (c) c.scrollTop = 0;
    /* ★ 2026-10-24：车辆页顶栏不再写死「BYD 控车」，改用车型组合（见 homeTitleText）。 */
    var tt = $('tbTitle');
    if (tt && TITLES[id]) tt.textContent = (id === 'home') ? homeTitleText(lastBrief) : TITLES[id][0];
    /* ★ 3.15.110：钥匙三件套（本机钥匙/当前车机/扫码授权）从蓝牙页搬到账户页后，切进账户页也要刷新状态（否则着不到）。 */
    /* ★ 3.15.110：钥匙三件套（本机钥匙/当前车机/扫码授权）从蓝牙页搬到账户页后，切进账户页也要刷新状态（否则着不到）。
       ⚠ 账户页只 loadBle，不起 scopePageEnter —— 那里没有波形画布，200ms 渲染循环纯属白烧。 */
    try { if (id === 'ble') { loadBle(); if (scopePageEnter) scopePageEnter(); } else if (id === 'account') { loadBle(); } } catch (e) { warn('loadBle', e); }
    try { if (id !== 'ble' && scopePageLeave) scopePageLeave(); } catch (e) { warn('scopeLeave', e); }
    try { if (id !== 'ble') stopBleScan(); } catch (e0) {}
    try { if (id === 'trips') { renderTrips(); maybeLoadEnergy(false); } } catch (e) { warn('renderTrips', e); }
    /* ★★★ 3.15.31：页面拆分 ——
       · 账户页（底部第 4 格）：账号登录 / 操作日志（★ 2026-10-17 小爱卡片已删）；
       · 设置页（顶栏 ⚙️ 进入）：自动化 / 自动控车 / 保活。
       各页只加载自己那部分，避免进来就全量读一遍。 */
    try { if (id === 'account') { loadConfig(); loadCmdLog(); loadLegacyPhone(); } } catch (e) { warn('loadConfig/loadCmdLog', e); }
    /* ★★★ 3.15.83：设置页也要填「关于」版本号 + 「更新日志」——
       这两张卡在设置页（page-settings），而填充代码原本只挂账户页分支。 */
    try { if (id === 'settings') { renderAboutChangelog(); loadKeepAlive(); } } catch (e) { warn('loadKeepAlive', e); }
    // ★★★ 3.15.40：空调预约台账已删 ⇒ 回首页不再读预约记录。
  }
  $$('.nav-item').forEach(function (n) {
    n.addEventListener('click', function () { haptic('light'); showPage(n.dataset.page); });
  });

  /* ★★★ 3.15.26（用户 2026-10-10）：右上角 ⚙️ = **设置入口**（底部「设置」标签已删）。
     点一下进设置页；已在设置页时再点一下回首页（等于返回）。
     ⇒ 平时浏览控车界面完全看不到设置那一格，需要自定义时才点 ⚙️ 进去。 */
  (function () {
    var bs = $('btnSettings');
    if (!bs) return;
    bs.addEventListener('click', function () {
      haptic('light');
      if (curPage === 'settings') showPage('home');   // 已在设置页 → 再点=返回
      else showPage('settings');
    });
  })();

  /* ─────────── 3.14.23 标签页左右滑动（用户：「可以直接左右滑动切换，体感会更好」）───────────
     设计原则：**只接管"明确的横向手势"，其余一律放行**，所以全程不调用 preventDefault ——
     纵向滚动、首页长按换图、下拉刷新全部照旧。
       · 判向：|dx| > 12 且 |dx| > |dy| * 1.25 才算横向；一旦判定纵向就当场退出，绝不抢。
       · 起点落在「横向可滚动的子元素」里（空调时长 chip 条之类）直接不接管。
       · 拖动时当前页跟手位移（阻尼 0.42；已经在第一/最后页时阻尼降到 0.16 = 橡皮筋）。
       · 松手：位移 > 56px 或甩动速度 > 0.35px/ms 才切页，否则回弹。
       · 切页复用 showPage(id, dir)，底部标签栏高亮自动同步，两向一致。 */
  (function () {
    // ★★★ 3.15.26：设置已不在底部标签里（挪到右上角 ⚙️）⇒ 滑动顺序也不含 settings。
    var ORDER = ['home', 'ble', 'trips', 'account'];
    var el = $('content');
    if (!el) return;
    var sx = 0, sy = 0, dx = 0, axis = null, t0 = 0, tracking = false;

    function hScrollAncestor(node) {
      for (var n = node; n && n !== el; n = n.parentElement) {
        if (!n.tagName) continue;
        var st = getComputedStyle(n);
        if (n.scrollWidth - n.clientWidth > 6 && /(auto|scroll)/.test(st.overflowX)) return n;
      }
      return null;
    }

    /* ★★ 2026-09-29（用户：「每个页面拉动滑轨时 会被判定 标签页滑动切换」）：
       原判据只排除了「横向可滚动的祖先」—— 而 <input type="range"> 滑轨
       **不是可滚动元素**（scrollWidth == clientWidth），hScrollAncestor 恒返回 null，
       于是手指在滑轨上左右一拖，这里照样判成 axis='x' → 页面被拖走 / 直接切了页。
       表现就是：调风量/温度/预约时间拖到一半，标签页跳走了，值也停了。

       修法：起点落在**任何表单控件**（滑轨 / 开关 / 输入 / 下拉）或标了 .no-swipe 的
       容器里，滑页逻辑**当场完全不接管**，手势原样交给控件自己处理。
       ⚠ 必须逐个祖先往上找：滑轨常常被 <label> / <div class="row"> 包着，
         e.target 未必直接就是 input。 */
    function inFormControl(node) {
      for (var n = node; n && n !== el; n = n.parentElement) {
        if (!n.tagName) continue;
        var t = n.tagName.toLowerCase();
        // 只排**有自己横向手势语义**的控件。button 不排：它本身不吃横滑，
        // 从按钮上起手滑走页面是正常的、也是用户想要的。
        if (t === 'input' || t === 'select' || t === 'textarea') return true;
        if (n.classList && n.classList.contains('no-swipe')) return true;
      }
      return false;
    }
    function reset(p) {
      if (!p) return;
      p.style.transform = ''; p.style.opacity = '';
      p.classList.remove('dragging', 'springback');
    }

    el.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { tracking = false; return; }
      if (hScrollAncestor(e.target)) { tracking = false; return; }
      // ★ 2026-09-29：拖滑轨（风量 / 温度 / 预约时间）不再被当成切页手势
      if (inFormControl(e.target)) { tracking = false; return; }
      tracking = true; axis = null; dx = 0;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; t0 = Date.now();
    }, { passive: true });

    el.addEventListener('touchmove', function (e) {
      if (!tracking) return;
      dx = e.touches[0].clientX - sx;
      var dy = e.touches[0].clientY - sy;
      if (axis === null) {
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.25) axis = 'x';
        else if (Math.abs(dy) > 12) { axis = 'y'; tracking = false; return; }
        else return;
      }
      if (axis !== 'x') return;
      var i = ORDER.indexOf(curPage);
      var atEdge = (dx > 0 && i <= 0) || (dx < 0 && i >= ORDER.length - 1);
      var p = $('page-' + curPage);
      if (!p) return;
      p.classList.add('dragging');
      p.style.transform = 'translateX(' + (dx * (atEdge ? 0.16 : 0.42)).toFixed(1) + 'px)';
      p.style.opacity = Math.max(0.7, 1 - Math.abs(dx) / 560).toFixed(3);
    }, { passive: true });

    function finish() {
      var wasX = (axis === 'x'), moved = dx, dt = Math.max(1, Date.now() - t0);
      tracking = false; axis = null; dx = 0;
      var p = $('page-' + curPage);
      if (!p) return;
      if (!wasX) { reset(p); return; }
      var i = ORDER.indexOf(curPage);
      var v = Math.abs(moved) / dt;                       // px/ms
      var next = null;
      if (Math.abs(moved) > 26 && (Math.abs(moved) > 56 || v > 0.35)) {
        if (moved < 0 && i < ORDER.length - 1) next = ORDER[i + 1];
        if (moved > 0 && i > 0) next = ORDER[i - 1];
      }
      if (next) {
        reset(p);
        haptic('light');
        showPage(next, moved < 0 ? 'slide-left' : 'slide-right');
      } else {
        // 回弹：先加过渡类，下一帧再归零，否则同一帧改值不会产生动画
        p.classList.remove('dragging');
        p.classList.add('springback');
        requestAnimationFrame(function () {
          p.style.transform = 'translateX(0)'; p.style.opacity = '1';
        });
        setTimeout(function () { reset(p); }, 260);
      }
    }
    el.addEventListener('touchend', finish, { passive: true });
    el.addEventListener('touchcancel', finish, { passive: true });
  })();

  /* ═══════════ 车况 ═══════════ */
  var lastBrief = null;

  /* ★★★ 3.15.40：纯电判定（供「纯电车隐藏燃油类数据」用）。
     口径：油量 / 燃油续航 / HEV 里程**没有任何一项 > 0** ⇒ 视为纯电。
     混动车（含 DM-i）只要油量或 HEV 里程有值就 >0，因此不会误判成纯电。
     ⚠ 完全没数据（全 null）时也判为"纯电" ⇒ 首屏空白期会短暂隐藏油量格，
       这与 kvHev / kvCoolant「无数就不显示」的口径一致：宁可少显示，也不摆假 "--"。 */
  function isPureEv(b) {
    b = b || lastBrief || {};
    var fuel = enNum(b, 'fuel', 'fuel');
    var fr = enNum(b, 'fuel_range', 'fuel_range');
    var hev = enNum(b, 'hev_mileage', 'hev_mileage');
    var hasFuel = (fuel != null && fuel > 0) || (fr != null && fr > 0);
    var hasHev = (hev != null && hev > 0);
    return !hasFuel && !hasHev;
  }

  /* ★ 3.14.158：车牌文本统一出口 —— 主界面大牌 + 顶栏副标题一起写，隐藏态下两处都打掩码。
     为什么抽成函数：双击切换隐藏时要**立刻重绘这两处**，但又不能重跑整个 renderStatus
     —— 那会重复 recordSample()，把同一份数据再采一次样、污染采样曲线。 */
  function setPlateTexts(b) {
    var plate = (b && b.plate) ? String(b.plate) : '';
    if (plate) knownPlate = plate;
    var el = $('carPlate');
    if (el) el.textContent = plateHidden ? PLATE_MASK : (plate || '——');
    var sub = $('tbSub');
    if (!sub) return;
    var stamp = b ? (b.fetch_ts || b.ts) : 0;
    /* ★ 1.79（用户：「将在线.刷新于改为刷新于」）：顶栏副标题去掉在线/离线前缀，
       只写「刷新于 HH:MM:SS」；在线状态仍由车辆卡右上角胶囊展示。
       历史：2026-10-24 已去掉车牌前缀，本版再去在线前缀。 */
    sub.textContent =
      '刷新于 ' + fmtTimeSec(stamp) +
      (b && b.empty ? '（云端暂未上报）' : (b && b.stale ? '（缓存）' : ''));
  }

  /* ★★★ 3.16.x 改（用户 2026-10-16：「去掉品牌，只留车型 + 年份后2位」）：
     顶栏标题 = **车型 24款**（空格分隔、无括号）—— 不再拼品牌。
     ★ 2026-10-16 二次改口径（反馈）：「车型和年份中间加个空格就行，年份不要带括号，年份加款 比如24款」。
     · 年份一律 2 位：原生 year 给的是 4 位（车型名「XXXX款」提取 / VIN 第 10 位年款码），
       这里统一压成后 2 位；车型名里若自带「XXXX款」也一并压成「XX款」，两边口径不打架；
     · 车型名仍以车况 brief 的 model 为准（与旧口径同源，cleanModel 净化）；
     · carNameOv() 用户长按自定义仍是**最高优先** —— 有自定义就完全不碰组合逻辑；
     · 年份取不到就不显示括号（绝不编）。 */
  /* ★ 2026-10-24（用户：「将车辆tab顶部的BYD控车改为车辆型号」）：
     车型标题组合逻辑抽成 homeTitleText()，供两处共用：
       · renderCarTitle() —— 写隐藏的 #carName + 车辆页顶栏 #tbTitle；
       · showPage('home') —— 切回车辆页时顶栏同步（否则每次切页被 TITLES 静态表
         重新写回「BYD 控车」）。
     组合口径不变：carNameOv() 用户自定义最高优先 → 车型 brief.model（cleanModel 净化）
     → 年份压 2 位「XX款」；取不到任何车型才回退「BYD 控车」。 */
  function homeTitleText(b) {
    var ov = carNameOv();
    if (ov) return ov;
    var st = lastBleSt || {};
    var model = cleanModel((b && b.model) || (lastBrief && lastBrief.model) || '');
    var yr = String(st.year || '').trim();
    if (yr.length > 2) yr = yr.slice(-2);                    /* 年份只留后 2 位 */
    var txt = model.replace(/(\d{4})款/g, function (m, y4) {  /* 车型名里的年款同样压 2 位 */
      return y4.slice(-2) + '款';
    });
    /* 已含「XX款」就不再追加；否则空格 + 「XX款」 */
    if (txt && yr && !/\d{2}款/.test(txt)) txt = txt + ' ' + yr + '款';
    return txt || 'BYD 控车';
  }

  function renderCarTitle(b) {
    var el = $('carName');
    if (!el) return;
    var txt = homeTitleText(b);
    el.textContent = txt;
    /* 车辆页顶栏同步车型（其他页顶栏是各自的页名，不动） */
    if (curPage === 'home') {
      var tt = $('tbTitle');
      if (tt) tt.textContent = txt;
    }
  }

  function renderStatus(b) {
    // ★★★ 2026-10-02（用户：「界面刷新的时候车辆所有状态都会变成未知，刷新出来才回填」）：
    //   根因就在这一段 —— 云端没上报时回的是 114 字段全 0 的**空壳**（brief.empty=true），
    //   原实现把数值项一律清成 null ⇒ 界面瞬间整屏 "--"（"未知"），
    //   等下一轮真数据回来再回填，看着就是每刷一次闪一次空白。
    //
    //   新口径（画面连续性优先，但仍不编数据）：
    //     · 有上一份好数据 → **沿用它的值**，界面不闪；只标 b.stale，
    //       顶栏照实写"（云端暂未上报）"，不伪装成刚取到的新数据。
    //     · 一份好数据都没有（首次就失败）→ 才保留原来的清空行为，如实显示 "--"。
    if (b && b.empty) {
      if (lastGoodBrief) {
        b = Object.assign({}, lastGoodBrief, {
          empty: true,
          stale: true,
          fetch_ts: b.fetch_ts || lastGoodBrief.fetch_ts
        });
      } else {
        ['battery', 'ev_range', 'fuel', 'fuel_range', 'mileage', 'hev_mileage',
          'in_car_temp', 'ac_wind', 'tires'].forEach(function (k) { b[k] = null; });
        b.online = null;
        b.locked = null;
        b.charging = null;
        b.engine_on = null;
        // ★ 2026-10-01：门窗锁这四项也要清 —— 空壳里它们可能是上一份的残留，
        //   不清就会拿旧数据说"车门全关/门锁已锁"。清成 null ⇒ 「车门」行隐藏、「门锁」显示 --。
        b.door_open_n = null;
        b.door_open_known = null;
        b.door_lock_locked_n = null;
        b.door_lock_unlocked_n = null;
      }
    }
    lastBrief = b;
    // ★ 3.14.23：刷新失败时不清空界面，靠它继续显示上一份数据。
    //   2026-09-30：**空壳不算好数据**，不能用来覆盖 lastGoodBrief。
    if (!b.empty) lastGoodBrief = b;
    /* ★ 3.14.180（用户 2026-10-08：「车型 长按3秒后就能自定义」）：
       车型名优先用**用户自定义值**（长按顶栏车型名 3 秒设置，存原生）；
       自定义为空 ⇒ 照旧用云端下发的车型名（cleanModel 净化）。 */
    renderCarTitle(b);
    // ★ 3.14.158：车牌（大牌）与顶栏副标题统一由 setPlateTexts 写 —— 隐藏态打掩码
    setPlateTexts(b);

    $('hmBattery').textContent = fmtNum(b.battery);
    $('hmEvRange').textContent = fmtNum(b.ev_range);
    $('hmFuel').textContent = fmtNum(b.fuel);
    $('hmFuelRange').textContent = fmtNum(b.fuel_range);

    /* ★★★ 3.15.40（用户 2026-10-10）：「纯电车没有燃油之类的数据 ⇒ 是纯电就把相关的全部隐藏，
       且隐藏后要保持布局对齐（不能干巴巴地留空）。」
       纯电 ⇒ ① 隐藏 hero 的「油量 / 燃油续航」两格；
              ② 指标行由 4 列改 2 列（#heroMetric.ev），两格居中撑满、不留空档。
       混动车（任一燃油/HEV 数据 >0）照旧 4 列全显。 */
    var pureEv = isPureEv(b);
    var _hmFuelItem = $('hmFuelItem'), _hmFuelRangeItem = $('hmFuelRangeItem');
    if (_hmFuelItem) _hmFuelItem.style.display = pureEv ? 'none' : '';
    if (_hmFuelRangeItem) _hmFuelRangeItem.style.display = pureEv ? 'none' : '';
    var _heroMetric = $('heroMetric');
    if (_heroMetric) _heroMetric.classList.toggle('ev', pureEv);

    // ★★★ 3.15.30（用户：「状态描述做好」）：在线**三态**改用 online_known。
    //   online 是布尔，无法表达"字段根本没给"；以前缺失时显示"离线"——而"没取到"≠"离线"。
    var onlineKnown = (b.online_known != null) ? (b.online_known === true) : (b.online != null);
    var online = b.online === true;
    if (!onlineKnown) setPill('pillOnline', '', '--', false);
    else setPill('pillOnline', online ? 'on' : 'off', online ? '云在线' : '云离线', online);
    var locked = b.locked;
    if (locked === true) setPill('pillLock', 'on', '已锁车', true);
    else if (locked === false) setPill('pillLock', 'warn', '未锁车', true);
    // ★ 3.14.30：车况没读到时不显示「未知」（用户不爱看这个字），用中性占位。
    else setPill('pillLock', '', '--', false);

    // ★ 3.14.41（用户：在线 已锁车 再加个已熄火，三个做成一排放卡片右上角）：
    //   第三个胶囊 = 启动状态，与「车况详情」里的启动状态同源（brief.engine_on）：
    //   true=已启动（橙） / false=已熄火（绿） / 接口没给='--'，不编数据。
    var eng = b.engine_on;
    if (eng === true) setPill('pillEngine', 'warn', '已启动', true);
    else if (eng === false) setPill('pillEngine', 'on', '已熄火', true);
    else setPill('pillEngine', '', '--', false);

    // ★★★ 2026-09-29（用户：「主界面没有空调开启状态」）：
    //   第四个胶囊 = 空调。三态如实显示，接口没上报就显示 "--"，
    //   **绝不把 null 当成"已关闭"**（那是编数据 —— 熄火时云端就是不给这个字段）。
    //   · 开 = 绿点「空调开」  · 关 = 灰点「空调关」  · 没上报 = "--"
    // ★★★ 2026-10-20（用户：「车辆上部的卡片中空调状态胶囊同步联动熄火，
    //   熄火状态下空调状态也保持为空调关」）：
    //   熄火（engine_on === false）= 整车下电，空调**物理上不可能还在运行**，
    //   所以此时胶囊一律写「空调关」——**以熄火为准**，不再看 air_on：
    //     · 车机熄火后官方接口把 air_run_state 返回 null（实测）⇒ 旧逻辑写 "--"，
    //       与旁边那枚「已熄火」胶囊自相矛盾（用户看到的就是这个）；
    //     · 即便云里还挂着 air_on=true 的陈旧缓存，也已不可能成立。
    //   只有「未熄火 / 启动状态未知」时才按 air_on 三态如实显示。
    var engOff = (b.engine_on === false);
    if (engOff) setPill('pillAc', '', '空调关', true);
    else if (b.air_on === true) setPill('pillAc', 'on', '空调开', true);
    else if (b.air_on === false) setPill('pillAc', '', '空调关', true);
    else setPill('pillAc', '', '--', false);

    /* ★★★ 2026-10-01（用户：「主界面显示『已锁车』，最下面车门却显示『4 扇开启』」）
       根因：这一行叫「车门」，绑的却是 **门锁** 数组 —— `doors[i]===true` 的含义是
       「这个门的锁是锁上的」（来自 leftFrontDoorLock==2），界面却拿它当"开着"来数。
       结果就是**车锁得越结实，越显示"4 扇开启"**：数据没错，是口径用错了。

       现在拆成两行（见 index.html 同段注释），各管各的：
         · 「车门」行 = 真的开/关，只认 door_open_*（车机上报了几个门的开合状态）；
             一个都没上报就**整行隐藏** —— 宁可不显示，也不摆一个假状态。
         · 「门锁」行 = 门锁，与顶部「已锁车」胶囊同源，两者不会再互相打架。 */
    var dKnown = Number(b.door_open_known || 0);
    var dOpen = Number(b.door_open_n || 0);
    var rowDoorOpen = $('kvDoorOpen');
    if (rowDoorOpen) {
      if (dKnown > 0) {
        rowDoorOpen.style.display = '';
        setKV('kvDoorOpen', dOpen === 0 ? '全部关闭' : (dOpen + ' 扇开启'), dOpen === 0 ? 'ok' : 'warn');
      } else {
        rowDoorOpen.style.display = 'none';   // 车机没上报车门开合 → 不显示这一行，别编
      }
    }

    var dLockedN = Number(b.door_lock_locked_n || 0);
    var dUnlockedN = Number(b.door_lock_unlocked_n || 0);
    if (b.locked === true) setKV('kvDoors', '全部已锁', 'ok');
    else if (dUnlockedN > 0) setKV('kvDoors', dUnlockedN + ' 扇未锁', 'warn');
    else if (b.locked === false) setKV('kvDoors', dLockedN + ' 扇已锁', 'warn');
    else setKV('kvDoors', '--', '');

    /* ★★★ 3.14.175（用户：「车窗他确定已经关了，但是上面显示未关」）：
       先看车机**真的上报了**几扇（windows_known，原生侧新加的）。
       旧代码直接按 `x === false` 数"开着几扇" —— 四扇窗字段全没上报时，原生给出的是
       [false,false,false,false]（null == 1 的产物），这里就会数出 4 ⇒ 硬报「4 扇开启」。
       这不是车机说的，是判据造出来的假告警。
       windows_known 缺失时（老 APK 的 html 混装新 js 等）回退 wins.length，行为与旧版一致。 */
    var wins = b.windows || [];
    var wKnown = (b.windows_known != null) ? Number(b.windows_known) : wins.length;
    if (wKnown > 0) {
      /* ★★★ 3.15.59（秦L 实测：窗全关却显示「4 扇开启」）：
         优先用原生给的 `windows_open_n`（只数 2=未关 那几扇）。
         退回旧算法时只数**明确的 false** —— 原生已把"未上报(-1)"给成 null，
         所以 `x === false` 再也不会把"没上报"数成"开着"。 */
      var wOpen = (b.windows_open_n != null)
        ? Number(b.windows_open_n)
        : wins.filter(function (x) { return x === false; }).length;
      setKV('kvWindows', wOpen === 0 ? '全部关闭' : (wOpen + ' 扇开启'), wOpen === 0 ? 'ok' : 'warn');
    } else if (b.window_closed === false) {
      /* ★ 2026-10-24（用户：「车况详情中显示车窗状态」）：云端只给聚合态
         （四窗是否全关），未全关时原生此前给 known=0 ⇒ 这里恒显示「--」。
         现在 brief 里补 window_closed=false，本行如实显示「未全部关闭」。 */
      setKV('kvWindows', '未全部关闭', 'warn');
    } else {
      setKV('kvWindows', '--', '');
    }

    setKV('kvTrunk', b.trunk_open === true ? '已打开' : '已关闭', b.trunk_open === true ? 'warn' : 'ok');

    // ★ 3.15.30：天窗 / 前备箱 —— 有值才显示，没有整行隐藏。
    var rowSky = $('kvSkylight');
    if (rowSky) {
      if (b.skylight == null) { rowSky.style.display = 'none'; }
      else { rowSky.style.display = ''; setKV('kvSkylight', b.skylight === false ? '已开启' : '已关闭', b.skylight === false ? 'warn' : 'ok'); }
    }
    var rowFore = $('kvForehold');
    if (rowFore) {
      if (b.forehold == null) { rowFore.style.display = 'none'; }
      else { rowFore.style.display = ''; setKV('kvForehold', b.forehold === true ? '已打开' : '已关闭', b.forehold === true ? 'warn' : 'ok'); }
    }

    // ★★★ 3.14.37：启动状态（问题1「缺少车辆启动状态」）。
    //   服务端 brief.engine_on 一直都有（car_hub.car_status 里 engineStatus==1），
    //   但这个槽位此前**从未在界面上绑定过** —— 所以用户一直看不到。
    //   ★★★ 3.15.83+（用户 2026-10-12）三态如实显示：行驶中 / 启动中 / 已熄火，其余（接口没给）='--'。
    setKV('kvPower',
      (b.speed != null && b.speed > 0) ? '行驶中'
        : (b.engine_on === true ? '启动中' : (b.engine_on === false ? '已熄火' : '--')),
      (b.speed != null && b.speed > 0) ? 'warn' : (b.engine_on === true ? 'warn' : ''));

    /* ★★★ 3.14.58（用户：「日志里返回了很多我们界面上没显示的字段，比如车速、胎压」）
       下面这几项的数据 brief 里**一直都有**，只是界面从来没绑过 —— 属于"有数据没处看"。
       ⚠ 一律 `!= null` 判"有没有上报"，**不看真假值**：
         车速 0 km/h、温度 0℃ 都是合法数据，用 `if (b.speed)` 会把它们当成"没有"。 */
    setKV('kvSpeed', b.speed != null ? (fmtNum(b.speed) + ' km/h') : '--', '');

    // ★★★ 3.15.30：充电**分档**（而非 Yes/No）—— 区分 充电中 / 已插枪未充 / 未充电 / 未知。
    // ★★★ 3.15.52（用户 2026-10-11「充电中 / 正在充电 / 充电时间三段堆一行太累赘」）：
    //   旧写法把「充电中」+ charge_tip（云端 smallUiSmartChargeTips，本身常就是"正在充电中"）
    //   + 剩余分钟数拼在同一句，加上下面「剩余充电」那行，同一个信息出现了三遍。
    //   改为两态：充电中=「正在充电」；其余（含已插枪未充）=「未充电」；
    //   时间只在「剩余充电」那一行显示，状态栏不再拼 tip / 分钟。
    var phase = b.charge_phase || (b.charging === true ? 'charging' : (b.charging === false ? 'off' : 'unknown'));
    var cl = Number(b.charge_left_min);
    var chgTxt, chgCls;
    if (phase === 'charging') { chgTxt = '正在充电'; chgCls = 'ok'; }
    else if (phase === 'off' || phase === 'gun') { chgTxt = '未充电'; chgCls = ''; }
    else { chgTxt = '--'; chgCls = ''; }
    /* ★ 1.79（用户：「删除车况详情的充电…」）：#kvCharge 行已删，setKV 同步移除；
       chgTxt/chgCls 保留 —— 首页 #chgLive 仍引用。 */
    /* ★★★ 3.15.53（用户 2026-10-11「正在充电，第一个卡片上后面应该跟时间的呀」）：
       剩余时长改挂到首页「充电」那一条（「正在充电 2 小时 30 分钟」），
       车况详情里不再单列「剩余充电」一行 —— 同一信息只出现在一个地方。 */
    var _rowChgLeft = $('kvChargeLeft');
    if (_rowChgLeft) _rowChgLeft.style.display = 'none';
    /* ★★★ 3.15.51（用户 2026-10-11「首页第一个卡片。左对齐是空调数据。同一行右对齐，
       加一个充电数据」）：hero 右下角那颗「充电」；3.15.53 起充电时后面直接跟剩余时长
       （绿点只在充电中时亮）。未充电 = 「未充电」，不带时间。 */
    var _chgLive = $('chgLive');
    if (_chgLive) {
      var _t = (phase === 'charging' && cl > 0) ? fmtDur(cl) : '';
      var _chgShow = _t ? ('正在充电 ' + _t) : chgTxt;
      _chgLive.textContent = (chgTxt === '--') ? '充电 --' : _chgShow;
      _chgLive.classList.toggle('on', phase === 'charging');
    }

    /* ★ 1.79（用户：「删除车况详情的…座舱温度、车外温度…」）：
       #kvInTemp / #kvOutTemp 行已删，setKV 同步移除（温度数据链不动，仅展示层）。 */
    /* ★ 2026-10-24（用户：「删除空调设定、能耗、车辆告警」）：#kvAcTemp 行已删，渲染同步移除。 */
    // ★ 3.15.30：纯电无发动机冷却液 → 整行隐藏。
    // ★ 3.15.30 / 3.15.40：纯电车无发动机冷却液 → 整行隐藏。
    var rowCool = $('kvCoolant');
    if (rowCool) {
      if (!pureEv && b.coolant_temp != null) { rowCool.style.display = ''; setKV('kvCoolant', fmtNum(b.coolant_temp) + ' ℃', ''); }
      else { rowCool.style.display = 'none'; }
    }
    /* ★ 1.79（用户：「删除车况详情的…总里程、HEV里程」）：
       #kvMileage / #kvHev 行已删，渲染同步移除；里程数据链与行程页统计不受影响。
       ★ 2026-10-24（用户：「删除空调设定、能耗、车辆告警」）：#kvConsume 行已删。 */

    // ★★★ 2026-10-02（用户：「车机信号去掉」）：kvSignal 整行已从 index.html 移除，
    //   这里同步删掉渲染逻辑（留着只会打到不存在的 DOM 上白跑一遍）。
    /* ★ 2026-10-24（用户：「删除车况详情的数据时间」）：#kvTs 行已删，渲染同步移除。
       车端 dataTime 仍继续参与守卫逻辑（movingAt / 已锁跳过 5 分钟校验等），仅展示层删除。 */
    /* ★ 2026-10-24（用户：「删除空调设定、能耗、车辆告警」）：#kvWarn 行与告警渲染整块移除。 */

    /* ★★★ 2026-10-02（用户：「轮胎温度去掉」）：tire-temp 四行已从 index.html 移除 ——
       比亚迪云端 vehicleRealTime 的 117 个字段里**没有任何胎温字段**（只有胎压），
       那行长期只能显示「温度未上报」。这里同步删掉胎温渲染，只留胎压。 */
    var tires = b.tires || [];
    for (var i = 0; i < 4; i++) {
      var el = $('tire' + i);
      if (!el) continue;
      var v = Number(tires[i]);
      el.textContent = (isFinite(v) && v > 0) ? (v + ' kPa') : '--';
      el.classList.toggle('bad', isFinite(v) && (v < 180 || v > 300));
    }

    // ★ 2026-09-26：右上角那个「切换」开关已按用户要求**移除**。
    //   它原来靠 air_run_state 判断状态，而车辆熄火时该字段返回 null，
    //   于是开关恒显示「关」→ 一点必发开机指令（用户实测：点一下就开机了）。
    //   现在空调不再有「模式」这个概念：填了预约时间 = 预约，没填 = 立即。
    //   ⚠ 这里绝不能再引用被删掉的 DOM，否则 renderStatus 会中断，
    //     导致电量之后的字段全部不渲染（这个坑本月已经踩过一次）。
    syncAcUI(b);

    // 顶栏副标题
    // ★ 3.14.23（用户报「这个时间不变化」）：时间改用 fetch_ts ——
    //   fetch_ts = 服务器**本次取数完成**的时间戳，每次刷新都不一样；
    //   ts（比亚迪云上报的车机数据时间）保留在下方「数据时间」那一项里，语义不混。
    //   再加「刷新于」前缀，刷没刷一眼可辨；若这次吃的是缓存/回退数据，后面挂个（缓存）。
    // ★★★ 3.14.66（用户：「上面只显示最后一次成功的时间」）：
    //   顶栏 = 车牌 +（在线/离线，只有**知道**时才写）+「刷新于 HH:MM:SS」。
    //   状态未知时不再写"状态未知"占位 —— 只留时间。
    // ★ 3.14.158：顶栏副标题已由 setPlateTexts() 在上面统一写（含「车牌隐藏」处理），
    //   这里**不再重复赋值** —— 否则会把隐藏态覆盖回明文车牌。

    // 空壳不进采样曲线（否则电量历史会被 0 拉出一个假坑）
    if (!b.empty) recordSample(b);
  }

  function setPill(id, cls, text, dot) {
    var el = $(id);
    // ★ 2026-09-29：加空值保护 —— 老版本 APK 的 HTML 里没有 #pillAc（新加的空调胶囊），
    //   不判空就会在这里抛 TypeError，把 renderStatus 后半段全打断
    //   （"电量之后什么都不显示"这个坑已经踩过一次，见 setKV 的注释）。
    if (!el) return;
    el.className = 'pill' + (cls ? ' ' + cls : '');
    el.innerHTML = (dot ? '<i></i>' : '<i></i>') + text;
  }
  function setKV(id, val, cls) {
    var el = $(id);
    if (!el) return;
    /* ★ 3.14.21 修（「显示不全」的真凶）：
       id 允许挂在外层 .kv 容器上（9 个车况项），也允许直接挂在内层 .kv-v 上
       （保活两项 keepBattery / keepPerm 原来就是挂在 span 上的）。
       原实现只认第一种写法，遇到第二种时 querySelector('.kv-v') 返回 null，
       `v.textContent = val` 直接抛 TypeError —— 而这个异常恰好发生在
       showPage('settings') 调的 loadKeepAlive() 里，于是设置页保活两项永远显示 '--'
       （显示不全），并且 curPage 被跳过、导航状态错乱（详见 showPage 注释）。
       现在两种挂法都兼容，并把 null 收敛成静默返回。 */
    var v = el.classList.contains('kv-v') ? el : el.querySelector('.kv-v');
    if (!v) return;
    v.textContent = val;
    v.className = 'kv-v' + (cls ? ' ' + cls : '');
  }

  /* ═══════════ 车况刷新（3.14.23 整条链路重做）═══════════
     用户报：「这个时间不变化」「下拉刷新 服务器不返回数据 或者直接离线」「右上角刷新也是一样」
             「界面点击刷新 服务器必须同步刷新 并且快速下发 app及时响应」。

     三个真病根：
       ① App 从来没给服务器带过 fresh=1 → 服务器一直吃 120 秒缓存，
          120 秒内连点刷新拿到的是**逐字节相同**的旧包，时间当然一动不动；
       ② 顶栏那个时间显示的是 ts（比亚迪云上报的车机数据时间），车没上报它就是死的；
       ③ 刷新失败时前端把真实原因吞掉，只写「车况读取失败」，看不出到底卡在哪。

     现在的分工：
       · 主动刷新（右上角按钮 / 下拉 / 控车执行完 / 保存配置后）→ statusFresh()，
         服务器**现取现算**（car_status_live：不读缓存、失败不回退），原生读超时放宽到 75s；
       · 60 秒后台静默轮询 → status()，继续吃缓存，不给服务器和比亚迪云添压力；
       · 顶栏改成「刷新于 <fetch_ts>」（= 服务器本次取数完成时间，每次都不同，精确到秒）；
       · 失败时把服务器原话照实显示，并保留上一份数据，不清空界面。 */
  var refreshing = false, refreshWatchdog = null, lastManual = false, lastGoodBrief = null;
  // ★ 2026-10-24：本次主动刷新的开始时刻 —— 供"在途中再下拉要不要再踢一次"判定。
  var refreshStartAt = 0;
  // ★ 3.14.63：上一次**真正渲染**过的车况指纹。静默轮询回推的是同一份缓存，
  //   指纹没变就不重绘 —— 否则界面每几秒整页闪一次（用户：「界面刷新太频繁」）。
  var lastBriefSig = '';
  // ★ 3.14.27：静默轮询（1 秒一次）的 in-flight 去重 —— 上一次 status 还没回就跳过本轮，
  //   防止网络慢时请求堆积；10 秒兜底，回调万一丢了也不会把轮询卡死。
  var statusInflight = false, statusWatchdog = null;

  /* ★★★ 3.14.177（用户：「右上角的刷新按钮取消。因为我们采用的是下拉刷新和自动刷新」）：
     顶栏那颗刷新按钮（#btnRefresh）已从 HTML 删除 —— 原来往它上面挂的 busy() 转圈反馈
     是三处 `busy($('btnRefresh'), …)`，一并删除（busy 自身有 null 保护，留着也不会崩，
     但按钮都不存在了，转给谁看）。刷新入口仍在：下拉 90px、控车后自动刷新、保存配置后自刷新。 */
  function refreshDone() {
    refreshing = false;
    statusInflight = false;
    clearTimeout(refreshWatchdog);
    clearTimeout(statusWatchdog);
  }

  function refreshStatus(silent, fresh) {
    fresh = (fresh !== false);          // 不传 = 主动刷新（要新数据）
    lastManual = !silent;
    if (fresh) {
      // ★ 2026-10-24（用户「云数据在每次手动下拉界面时同步刷新」）：
      //   旧实现 refreshing 在途时直接 return —— 云端往返 10~15s（watchdog 80s），
      //   期间的下拉全部被静默吞掉，用户感受就是"拉了没反应"。
      //   现在：距上次发起 4 秒内的连拉仍去重（防手抖连发把云端打爆）；
      //   超过 4 秒还没回来就允许再踢一次 statusFresh（原生侧另有 3s 防抖兜底），
      //   保证每次有意为之的下拉都会触发一次云端同步。
      if (refreshing) {
        if (Date.now() - refreshStartAt < 4000) return;
        refreshStartAt = Date.now();
        clearTimeout(refreshWatchdog);
        refreshWatchdog = setTimeout(function () { refreshing = false; }, 80000);
        if (B && typeof B.statusFresh === 'function') { call('statusFresh'); }
        else { call('status'); }
        return;
      }
      refreshing = true;
      refreshStartAt = Date.now();
      // ★★★ 3.14.66（用户：「上面最上面不显示正在拉取数据，只显示最后一次成功的时间」）：
      //   顶栏**只在取到数据时**写「刷新于 HH:MM:SS」；这里不再写"正在取…"。
      //   ★ 3.14.177：刷新按钮已删 ⇒ 原来的转圈反馈没了，进行中只由 toast（下拉那条）表达，
      //     顶栏保持"最后一次成功的时间"不动。
      clearTimeout(refreshWatchdog);
      // 原生层读超时 75s，这里再兜一道 80s：回调万一彻底丢了，refreshing 也不会永远卡住
      refreshWatchdog = setTimeout(function () {
        refreshing = false;
      }, 80000);
      // 老版本原生层没有 statusFresh → 退回普通 status，别让界面卡在"正在要最新车况"
      if (B && typeof B.statusFresh === 'function') {
        call('statusFresh');
      } else {
        call('status');
      }
    } else {
      // ★ 3.14.27 静默轮询通道（每秒一次，走服务器缓存，不触发行程控风控）：
      //   上一次还没回就跳过本轮，避免请求堆积；10 秒兜底防回调丢失卡死。
      //   ⚠ 服务端取数节流不在这里 —— App 每秒读的是服务器缓存，
      //     "服务器多久打一次比亚迪云"由服务器侧按 App 是否在线动态决定（5 秒 / 5 分钟）。
      if (statusInflight) return;
      statusInflight = true;
      clearTimeout(statusWatchdog);
      statusWatchdog = setTimeout(function () { statusInflight = false; }, 10000);
      call('status');
    }
  }

  /* ═══════════ 控车 ═══════════ */
  var ACT_CN = {
    unlock: '解锁', lock: '锁车', flash: '闪灯', findcar: '寻车', find: '寻车',
    windows: '关车窗', trunk_open: '开后备箱', trunk_close: '关后备箱',
    start: '启动', off: '熄火',
    air_vent: '车窗透气',
    ac_off: '关空调', ac_on: '开空调'
  };

  /* ★ 2026-10-25：远程空调功能已删，AC_RUN_MIN（默认运行时长兜底）随之删除。 */


  function sendCmd(action, args, btn) {
    busy(btn, true);
    toast('正在执行：' + (ACT_CN[action] || action) + '…');
    call('cmd', action, JSON.stringify(args || {}));
  }

  /* ── HMI 触觉反馈 ── */
  function haptic(type) {
    try { if (call) call('haptic', type || 'light'); } catch(e) {}
  }

  /* ★★★ 3.14.172（用户反馈：「预约时间和蓝牙阈值那个总是触碰到，希望能解决一下」）：
     所有滑动条改为「**长按约 0.35 秒**才能拖动」——
     页面上下滚、手指无意划过滑轨，值都不再被改；长按成功后**震动 + 发光**告诉用户"现在能拖了"，
     松手（且值真的变过）补发一次 `change`，让阈值那条"松手即保存"的原逻辑照旧生效。

     为什么要自己按 x 算值：滑块要设 `pointer-events:none` 才能挡住浏览器原生拖动（否则原生拖动
     会和我们的映射在同一帧各写一次值）；可一旦由外层容器接下手指，后续 pointermove 就**不会**
     再转交给 <input>。所以只能自己算进度写回 `input.value`（它自己会重绘手柄）。

     ⚠ 两个必须记住的点：
       ① 外壳必须带 `no-swipe` —— 否则页面切换的滑页手势会把这里重新当成切页起手点
          （就是 2026-09-29「拖滑轨结果标签页跳走」那个 bug 的翻版）；
       ② 只有**真的动过**才补发 change —— 否则用户长按一下就弹「阈值已保存」，比误触还烦。 */
  function initRangeLocks() {
    var HOLD = 350;          // 长按判定
    var SLOP = 12;           // 长按期间允许的手指抖动（超过就当成"想滚页面"，放弃）
    $$('input[type=range]').forEach(function (inp) {
      if (inp.dataset.rglock) return;
      inp.dataset.rglock = '1';
      var wrap = document.createElement('div');
      wrap.className = 'rglock no-swipe';
      inp.parentNode.insertBefore(wrap, inp);
      wrap.appendChild(inp);

      var timer = null, armed = false, tracking = false, dirty = false, sx = 0, sy = 0;

      function valFromX(x) {
        var r = inp.getBoundingClientRect();
        var ratio = r.width > 0 ? (x - r.left) / r.width : 0;
        if (ratio < 0) ratio = 0;
        if (ratio > 1) ratio = 1;
        var mn = parseFloat(inp.min), mx = parseFloat(inp.max);
        var st = parseFloat(inp.step) || 1;
        var raw = mn + ratio * (mx - mn);
        var v = (st >= 1)
          ? Math.round(raw / st) * st
          : parseFloat((Math.round(raw / st) * st).toFixed(4));
        if (String(v) !== String(inp.value)) {
          inp.value = v;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          dirty = true;
        }
      }
      function arm() {
        timer = null; armed = true;
        wrap.classList.add('armed');
        /* ★★★ 3.14.178（用户：「界面所有滑轨左右拖的时候会乱跳」）：
           挂上 `dragging` 标记 —— 外部渲染（renderBle / 车况推送）**在这一刻起不许再回写它的值**。
           根因：renderBle 挂在 onBleState（原生蓝牙状态推送，心跳/探针每秒都在推）上，
           里面无条件 `rgEnter.value = en;` —— 用户正拖着，被推来的旧值盖回去 ⇒ 手柄乱跳、
           松手保存的还是旧值。见下方 [setRange]。 */
        inp.dataset.dragging = '1';
        haptic('light');
        /* ★ 长按**只解锁、不改值** —— 手指按在滑轨上不动时，值一个都不许变 */
      }
      function stop(all) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!all) return;
        if (armed && dirty) inp.dispatchEvent(new Event('change', { bubbles: true }));
        armed = false; tracking = false; dirty = false;
        delete inp.dataset.dragging;      // ★ 拖完（含 pointercancel / 放弃）解除保护
        wrap.classList.remove('armed');
      }
      wrap.addEventListener('pointerdown', function (e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        stop(true);
        tracking = true; sx = e.clientX; sy = e.clientY;
        // 捕获指针：手指滑出滑轨再抬起也收得到 pointerup，不会卡在"拖着"的状态
        try { wrap.setPointerCapture(e.pointerId); } catch (_e) {}
        timer = setTimeout(arm, HOLD);
      });
      wrap.addEventListener('pointermove', function (e) {
        if (!tracking) return;
        if (!armed) {
          // 长按还没到时间手指就动了 → 用户其实想滚页面，放弃
          if (Math.abs(e.clientX - sx) > SLOP || Math.abs(e.clientY - sy) > SLOP) stop(true);
          return;
        }
        if (e.cancelable) e.preventDefault();
        valFromX(e.clientX);
      });
      wrap.addEventListener('pointerup', function () { stop(true); });
      wrap.addEventListener('pointercancel', function () { stop(true); });

      /* ★ 最后一步才关掉原生拖动 —— 万一上面任何一步抛错，滑块仍退回"原生可拖"，
         绝不会出现"永远调不动值"的死状态（缺前置条件要给恢复路径，别把用户丢进死局）。 */
      inp.style.pointerEvents = 'none';
    });
  }

  /* ★★★ 3.14.178：**滑块值统一从这里回写**（禁止再直接 `$('rgX').value = v`）。
     规则一句话：**用户正在拖的那一根，外部一个字都不许改**。
     判定靠 [initRangeLocks] 挂在元素上的 `dataset.dragging`：
       · `=='1'` → 用户在长按/拖动中 → 值 + 标签**全部跳过**（连标签也不写，
         否则会看到"手柄在我手上、数字却显示旧值"这种自相矛盾的画面）；
       · 其余情况（普通渲染 / 车况推送 / 切页加载）→ 照常写入。
     ⚠ 拖动结束（pointerup / pointercancel）后 `dragging` 即被删除，
       原生随后推来的新状态能正常回显，不会把滑块永久"冻"在用户手上。 */
  function setRange(id, v, labelId) {
    var inp = $(id);
    if (!inp) return false;
    if (inp.dataset.dragging === '1') return false;
    inp.value = v;
    if (labelId) { var el = $(labelId); if (el) el.textContent = v; }
    return true;
  }

  $$('.ctl[data-act]').forEach(function (b) {
    b.addEventListener('click', function () {
      if (b.classList.contains('busy')) return;
      haptic('medium');
      sendCmd(b.dataset.act, {}, b);
    });
    /* HMI: 触摸开始即反馈，不等点击完成 */
    b.addEventListener('touchstart', function () { haptic('light'); }, {passive:true});
  });

  /* 远程空调面板（★ 2026-11-05 按用户要求从 1.62 移植，位置在「车辆控制」与「胎压」之间）。
     口径：开空调只发 OPENAIR + controlParamsMap（温度档 = ℃ − 16、时长 = timeSpan 分钟），
     绝不带 functionNo；风量在比亚迪协议层不可写，故无风量 UI（历史结论，别加回来）。 */
  var AC_RUN_MIN = 20;              // 默认运行时长兜底（与卡片里 .chip.active 的 20 分一致）
  var acTemp = $('acTemp');
  if (acTemp) {
    acTemp.addEventListener('input', function () { $('acTempVal').textContent = acTemp.value; });
  }

  /** 当前选中的持续时长（分钟）。$ 只认纯 id，必须用 $$ 走选择器。 */
  function acDurVal() {
    var a = $$('#chipDur .chip.active')[0];
    return a ? Number(a.dataset.v) : AC_RUN_MIN;
  }
  $$('#chipDur .chip').forEach(function (c) {
    c.addEventListener('click', function () {
      $$('#chipDur .chip').forEach(function (x) { x.classList.remove('active'); });
      c.classList.add('active');
      haptic('light');
      syncAcUI();
    });
  });

  /* ★ 2026-10-25（原删除注释保留作历史）：远程空调卡曾经整卡删除，
     现按用户要求恢复；空调开关状态仍由 syncAcUI 里的 #acLive 状态行 + #pillAc 胶囊展示。 */

  /* ★★★ 3.15.40（用户 2026-10-10）：「取消空调风量功能」—— 风量变量/滑轨整块删除。
     历史备注（防以后误加回来）：比亚迪协议层**不可写**风量
     （云端开空调参数集固定 5 键、蓝牙 cmd=3 帧无风量位），原滑轨也只做本机记录。 */

  /* ★★★ 3.15.40：风量本机记录（WIND_KEY / acLastWind / acSaveWind / 事件绑定）随功能删除。 */

  /* ★★★ 3.15.40（用户 2026-10-10）：「取消空调预约功能」—— 预约时间滑条及其换算/回显
     （acTime / fmtOffset / acTimeMin / renderTimeLabel / markPastSlots / acBookInfo）全部删除，
     只保留「直接开启空调」。 */

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** 刷新空调状态显示（★ 2026-10-25 远程空调卡已删，只剩首页 #acLive 状态行）。 */
  function syncAcUI(b) {
    b = b || lastBrief || {};

    // ★ 2026-09-26 新增：空调状态一览（开关 / 车内温度 / 车外温度）。
    //   · 车辆熄火时官方接口把 air_run_state / temp_in_car 一律返回 null
    //     ⇒ 如实写「状态未上报」，**不写「已关闭」**（那是编数据）。
    var live = $('acLive'), liveTxt = $('acLiveTxt');
    if (live && liveTxt) {
      var run = b.air_on === true;
      /* ★★★ 2026-10-20（与上面 #pillAc 同一口径）：熄火 ⇒ 空调必关。
         否则会出现「胶囊写空调关、这一行写状态未上报」的自相矛盾。 */
      var engOff2 = (b.engine_on === false);
      var seg = [];
      if (engOff2) seg.push('已关闭');
      else seg.push(run ? '运行中' : (b.air_on === false ? '已关闭' : '状态未上报'));
      if (b.in_car_temp != null) seg.push('车内 ' + fmtNum(b.in_car_temp) + '℃');
      if (b.out_car_temp != null) seg.push('车外 ' + fmtNum(b.out_car_temp) + '℃');
      liveTxt.textContent = seg.join(' · ');
      live.classList.toggle('on', run && !engOff2);
    }

    // ★ 2026-11-05 远程空调面板文案（副标题 / 提示行 / 开启按钮都要带上当前选的时长，
    //   让用户一眼知道「会吹多久」；1.62 同口径）。
    //   2.04-L 的 brief 里没有设定温度字段（无 ac_set_temp），所以副标题只写运行状态。
    var durN = (typeof acDurVal === 'function') ? acDurVal() : 20;
    var subEl = $('acSub');
    if (subEl) {
      subEl.textContent = (b.air_on === true)
        ? '运行中'
        : ('点「开启」立即启动 · 运行 ' + durN + ' 分钟');
    }
    var tipEl = $('acBookTip');
    if (tipEl) tipEl.textContent = '立即开启，运行 ' + durN + ' 分钟后自动停止';
    var onEl = $('btnAcOn');
    if (onEl) onEl.textContent = '立即开启 · ' + durN + ' 分';
  }

  /* ═══════════ 控制日志（★ 2026-09-29 用户要求）═══════════
     台账**原生持久化**（SharedPreferences），杀进程/重启都还在：
       · 控制日志：每次控车（蓝牙 / 云端）记一条，含通道、结果、耗时
     JS 这里只负责渲染与按钮回调，数据一律向原生要。
     （★ 3.15.40：原「空调预约台账」随「取消空调预约功能」一并删除。） */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }

  /* ★★★ 3.15.40：fmtAcTime / renderAcBooks / loadAcBooks（空调预约台账渲染）随功能删除。 */

  /* ═══════════ 2.05L：操作日志筛选（分段按钮，对齐安卓版 3.16.90） ═══════════
     顶部一行分段：全部 / 蓝牙 / 云端 / 未执行 / 失败。
     判据与安卓版逐条一致（台账字段 via / skipped / ok）：
       蓝牙  via 含「蓝牙」
       云端  via 含「云端」
       未执行 ok !== true 且 skipped === true（压根没发起控车）
       失败  剩下没成功的
     ⚠ 原来这里是「提示句 + 胶囊条 + 统计行」三行文字，太冗杂 ——
       筛选器本身已经说明用法，条数挂在标题右侧就够了。 */
  var cmdLogFilter = 'all';

  /** 控制日志（账户页「操作日志」/ 设置页控制日志——同一个台账，原生 CmdLogStore） */
  function loadCmdLog(force) {
    /* ★★★ 2026-10-17 修复（用户：「账户tab操作日志没有记录，修复工作日志统计」）：
       原生 cmdLog 现在回 `{ok,total,stat,logs:[...]}`（以前回的是包着运行日志的对象，
       这里按数组取 ⇒ length=undefined ⇒ 永远「还没有控车记录」）。
       两种形态都吃：数组（老安卓口径）/ 带 logs 的对象（新口径，多带统计）。 */
    var raw = json(call('cmdLog'), null);
    var arr = Array.isArray(raw) ? raw : ((raw && raw.logs) || []);
    var box = $('cmdLogList'), cnt = $('cmdLogCnt');
    if (!box) return;
    /* ★ 2.05L：筛选（对齐安卓版 3.16.90 的判据） */
    var view = arr;
    if (cmdLogFilter === 'ble') {
      view = arr.filter(function (it) { return String(it.via || it.channel || '').indexOf('蓝牙') >= 0; });
    } else if (cmdLogFilter === 'cloud') {
      view = arr.filter(function (it) { return String(it.via || it.channel || '').indexOf('云端') >= 0; });
    } else if (cmdLogFilter === 'dev') {
      /* ★ 2026-12-13：设备侧（ESP32 自己做的走近解锁 / 离开锁车 / 门把手切换）。
         原生侧写的 channel 就是「设备」，见 common/DeviceLogSync.ts。 */
      view = arr.filter(function (it) { return String(it.via || it.channel || '').indexOf('设备') >= 0; });
    } else if (cmdLogFilter === 'skip') {
      view = arr.filter(function (it) { return it.ok !== true && it.skipped === true; });
    } else if (cmdLogFilter === 'bad') {
      view = arr.filter(function (it) {
        return it.ok !== true && it.skipped !== true;
      });
    }
    /* ★ 1.78（自动刷新防抖）：4s 轮询拉台账时内容没变就不重绘 —— 不闪屏不跳滚动位。
       force=true（手动「刷新」/「清空」按钮）无条件重绘。 */
    var _sig = cmdLogFilter + '|' + view.length + '|' + (view.length
      ? String(view[0].ts) + '|' + String(view[0].detail || view[0].label || view[0].action || '')
      : '');
    if (!force && _sig === loadCmdLog._sig) return;
    loadCmdLog._sig = _sig;

    /* 条数挂在标题右侧（安卓版同样做法）—— 筛选时显示「当前 / 总数」 */
    if (cnt) {
      cnt.textContent = view.length
        ? (view.length + ' 条' + (cmdLogFilter !== 'all' ? (' / 共 ' + arr.length) : ''))
        : '';
    }

    if (!view.length) {
      box.innerHTML = '<div class="cmdlog-empty">' +
        (cmdLogFilter === 'all' ? '还没有控车记录 —— 执行一次控车后这里会自动记一笔'
                               : '这一类还没有记录') +
        '</div>';
      return;
    }
    box.innerHTML = '';
    view.slice(0, 60).forEach(function (it) {
      var t = new Date(Number(it.ts) || Date.now());
      var tstr = pad2(t.getMonth() + 1) + '-' + pad2(t.getDate()) + ' ' +
                 pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds());
      // 字段名兼容：安卓/新鸿蒙口径 cn/via/cost，老结构 label/channel/costMs
      var cn = it.cn || it.label || it.action;
      var via = it.via || it.channel || '';
      var cost = it.cost != null ? it.cost : it.costMs;
      var isBle = String(via).indexOf('蓝牙') >= 0;
      /* ★ 2026-12-13：设备侧事件（ESP32 自己做的动作）单独一档颜色 */
      var isDev = String(via).indexOf('设备') >= 0;
      var isSkip = String(via).indexOf('未执行') >= 0 || it.skipped === true;   // 被门槛挡下（灰）
      /* ★★★ 3.15.19（#230，用户 2026-10-10「云端解锁其实是成功的，但状态返回显示的是失败」）：
         台账结果**三态**，不再是二态 ——
           · ok=true            → 成功（绿）；
           · ok=false+uncertain → **未确认**（黄）＝ 指令已下发、只是没等到车端执行确认；
           · ok=false           → 真失败（红）。
         `uncertain` 由原生侧写入（CmdLogStore.Item.uncertain）：
           云端链路 = 「已受理但 remoteControlResult 没回终态」；
           蓝牙链路 = 「指令已发出、车机未回执」的幂等静默（如非锁车态点启动）。
         老记录没有这个键 ⇒ unc=false ⇒ 还是走原来的红/绿，不影响历史台账。 */
      /* ★★★ 3.16.14（反馈 2026-10-16：「如果被挡了，为什么被挡的 控车日志里面应该有显示才对吧？」）：
         台账结果**四态** ——
           · ok=true            → 成功（绿）
           · skipped=true       → **未执行**（灰）＝ 本该动作、但被门槛挡下，压根没发起控车
           · ok=false+uncertain → 未确认（黄）＝ 指令已下发、只是没等到车端执行确认
           · ok=false           → 真失败（红）
         `skipped` 由原生侧写入（CmdLogStore.Item.skipped）：
           服务重建静默期 / 车况门控 / 锁车冷却 / 临时下车豁免 / 开关关闭 / 云端冷却与状态未变…
         ⚠ skipped 必须排在 uncertain 之前判断 —— 被挡的记录 ok=false，但语义是"没做"、
           不是"没等到回执"，混了就又变成用户看不懂的"失败"。
         老记录没有这个键 ⇒ skp=false ⇒ 仍是原来的红/绿/黄，不影响历史台账。 */
      var unc = (it.ok !== true) && (it.uncertain === true);
      var skp = (it.ok !== true) && (it.skipped === true);
      /* ★★★ 2026-10-27（用户：「同一次自动锁车合并为一条日志后，会显示失败」）：
         第五态 —— **部分完成**（橙）。三件套合并成一条后，锁车 ✓ / 熄火 ✓ / 关车窗 ✗
         以前整条算失败（红），用户看到红标就以为车没锁。现在原生侧把 ok 定成「只看锁车」，
         附加步骤失败写 partial=true ⇒ 这里显示「部分完成」，详情里保留 关车窗 ✗ 的那段。 */
      var part = (it.ok === true) && (it.partial === true);
      /* ★ 2026-10-20（用户：「未执行状态栏时间显示布局乱」）：
         skip 行的原生 channel 字段是**整句**「未执行（车辆行驶中（16km/h），不自动锁车）」，
         旧代码原样塞进右侧 via 徽章 ⇒ 徽章被撑到几十个字宽，把状态栏挤爆，
         左侧的**时间跟着错位换行**（用户看到的就是"未执行那几行时间是乱的"）。
         修复：skip 行徽章只显示「未执行」三个字 —— 拦下的理由本来就原样写在
         下方 detail 行（channel 与 detail 内容重复），信息一点不丢。 */
      var viaTxt = via || '未知';
      if (isSkip) viaTxt = '未执行';
      var row = document.createElement('div');
      row.className = 'cmdlog-row' +
        (it.ok ? (part ? ' part' : '') : (skp ? ' skip' : (unc ? ' unc' : ' bad')));
      // ★ 3.14.113：详情行 = 返回值 + 信号值 + 手机状态 + 用时（用户要求）
      // ★ 2026-10-31（用户定稿格式）：「车机执行成功 · 4.6s · 信号-83dBm」——
      //   信号值放**最后**，且只在自动触发（原生写入 rssi）时才有；耗时在信号前面。
      var meta = [];
      if (cost) meta.push((Number(cost) / 1000).toFixed(1) + 's');
      if (it.phone) meta.push('手机' + esc(it.phone));
      if (it.rssi) meta.push('信号' + it.rssi + 'dBm');
      row.innerHTML =
        '<div class="cl-l"><div class="cl-t">' + tstr + '</div>' +
          '<div class="cl-m"><b>' + esc(cn) + '</b></div></div>' +
        '<div class="cl-r">' +
          (it.trigger ? '<span class="cl-trig">' + esc(it.trigger) + '</span>' : '') +
          '<span class="cl-via ' + (isSkip ? 'skip' : (isBle ? 'ble' : (isDev ? 'dev' : 'cloud'))) + '">' + esc(viaTxt) + '</span>' +
          '<span class="cl-res">' + (it.ok ? (part ? '部分完成' : '成功') : (skp ? '未执行' : (unc ? '未确认' : '失败'))) + '</span>' +
        '</div>' +
        '<div class="cl-d">' + esc(it.detail || '') +
          (meta.length ? ('<span class="cl-meta"> · ' + meta.join(' · ') + '</span>') : '') + '</div>';
      box.appendChild(row);
    });
  }

  /* ★ 2.05L：分段筛选按钮（全部 / 蓝牙 / 云端 / 未执行 / 失败）——
     对齐安卓版 3.16.90：点一下切筛选，列表立即重绘。 */
  (function bindCmdLogFilter() {
    var row = $('cmdLogFilterRow');
    if (!row) { return; }
    $$('.seg-btn', row).forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-clf') || 'all';
        if (id === cmdLogFilter) { return; }
        cmdLogFilter = id;
        $$('.seg-btn', row).forEach(function (x) {
          x.classList.toggle('on', x === b);
        });
        try { haptic('light'); } catch (e) {}
        loadCmdLog(true);
      });
    });
  })();

  // 日志/台账按钮：绑在初始化区，切到设置页才调也来得及（与 showPage 里的加载互补）
  var _clRf = $('btnCmdLogRefresh');
  if (_clRf) _clRf.addEventListener('click', function () {
    syncDeviceLog(true);          // ★ 2026-12-13：刷新时顺带把设备日志拉一次
    loadCmdLog(true);
    toast('控制日志已刷新');
  });
  var _clCl = $('btnCmdLogClear');
  if (_clCl) _clCl.addEventListener('click', function () {
    call('cmdLogClear');
    loadCmdLog(true);
    toast('控制日志已清空');
  });

  /* ══════════════════════════════════════════════════════════════════════
     ★ 2026-12-13（用户：「账户页的操作日志能显示 esp32 的控车日志吗，解锁上锁这些」）
     走近解锁 / 离开锁车 / 门把手切换 / 解锁后上电都是**设备自己做的**，
     手机没发过指令，所以台账里原本一条都没有 —— 设备侧的真实记录只在
     环形日志（Q:log）里。这里定期把它拉下来、并进台账（channel = 设备）。
     · 节流 30 秒：一次要读 Q:status + Q:log，1~3 秒，别和车况轮询抢通道；
     · 设备没连着时原生直接返回，**不会**在这里发起扫描/回连；
     · 有新条数时原生回调 onCmdLogSynced(n) → 这里重绘。
     ══════════════════════════════════════════════════════════════════════ */
  var _devLogSyncAt = 0;
  function syncDeviceLog(force) {
    var now = Date.now();
    if (!force && now - _devLogSyncAt < 30000) { return; }
    _devLogSyncAt = now;
    var raw = null;
    try { raw = call('cmdLogSyncDevice'); } catch (e) { raw = null; }
    var r = json(raw, {}) || {};
    var hint = $('cmdLogDevHint');
    if (!hint) { return; }
    /* ★ 设备侧记录只有连着 CarKeyLink 才读得到。原生侧**不会**在这里发起扫描/回连
       （会和走近判定抢射频，用户还会莫名看到"正在连接"），所以这里如实提示去哪儿连。 */
    if (r.connected === false) {
      hint.hidden = false;
      hint.textContent = '设备侧记录（走近解锁 / 离开锁车 / 门把手切换）需要连着车钥匙才能读：' +
        '到「钥匙」页点一次「连接设备」，之后这里每 30 秒自动同步一次。';
    } else {
      hint.hidden = true;
      hint.textContent = '';
    }
  }

  /* ★ 1.78（用户：「操作日志每操作一次（自动/手动）就自动刷新一次」）：
     手动操作已有 onCmdDone → loadCmdLog() 即时刷新；自动操作（走近解锁/离开锁车）
     在原生侧直接落台账，H5 不知道 —— 账户页可见时每 4s 拉一次（内容没变不重绘）。 */
  setInterval(function () {
    try {
      if (curPage === 'account') {
        loadCmdLog();
        syncDeviceLog(false);     // 30 秒一次，把设备侧的解锁/上锁也记进来
      }
    } catch (e) {}
  }, 4000);

  // ★★★ 3.15.40：预约时间滑条已删 ⇒ 不再绑滑条事件、不再每分钟刷标签。
  syncAcUI();
  /* ★ 2026-11-05：远程空调面板按钮监听恢复（面板已回到车辆页「车辆控制」与「胎压」之间）。
     busy 清理由 onCmdDone 里 `$$('.btn')` 统一负责，这里不用自己收尾。 */
  if ($('btnAcOn')) {
    $('btnAcOn').addEventListener('click', function () {
      // 只保留**直接开启**（remoteMode=4 / OPENAIR），温度与时长随指令带给原生
      sendCmd('ac_on', { temp: acTemp ? Number(acTemp.value) : 24, min: acDurVal() }, this);
    });
  }
  if ($('btnAcOff')) {
    $('btnAcOff').addEventListener('click', function () { sendCmd('ac_off', {}, this); });
  }
  /* ★ 3.14.61（用户：「开空调我不需要蓝牙开启蓝牙关闭这两个按钮」）：
     3.14.60 在这里挂的 ⚡ 纯蓝牙两个按钮已整块删除。
     开/关空调现在只有上面两个按钮 —— 与其余车控按钮同语义：**蓝牙优先，失败自动走云端**。 */


  /* ═══════════ 蓝牙 ═══════════ */
  // ★ 2026-09-26 修复（用户报「远近距离一直显示未知」）：
  //   BleScanService.proximityState 是**中文**（"靠近"/"远离"/"安全区域"），
  //   而这张映射表原来只有英文键 → 永远查不到 → 界面恒显示"未知"。
  //   中英两套键都放上，谁改都不会再断。
  // ★ 3.14.30（用户：「老在状态栏/锁屏/界面显示个未知，能不能改成安全区域」）：
  //   UNKNOWN 一律显示「安全区域」—— 还没判定出靠近/远离，就是「没触发任何动作的区域」。
  /* ★★★ 3.15.95 修：通道稳定态 4 个声明在 3.15.94 UI 重构中被误删
     （renderBle → stableChannel 一调用就 ReferenceError）。按 3.15.90 原版补回。 */
  var CHAN_STABLE_MS = 2000;
  var chanShown = null;        // 当前「已坐实」、真正显示出来的值
  var chanCand = null;         // 正在观察的候选值
  var chanCandSince = 0;       // 候选值本轮连续出现的起始时刻

  function stableChannel(rawIsBle, now) {
    if (chanShown === null) { chanShown = rawIsBle; chanCand = rawIsBle; chanCandSince = now; return chanShown; }
    if (rawIsBle === chanShown) {           // 又回到当前值 ⇒ 候选作废（这一抖不算数）
      chanCand = rawIsBle; chanCandSince = now;
      return chanShown;
    }
    if (rawIsBle !== chanCand) {            // 换了个新候选 ⇒ 重新计时
      chanCand = rawIsBle; chanCandSince = now;
      return chanShown;
    }
    if (now - chanCandSince >= CHAN_STABLE_MS) chanShown = rawIsBle;   // 连续坐满 ⇒ 切换
    return chanShown;
  }

  /* ★★★ 3.15.95 修：loadBle 在 3.15.94 UI 重构中被误删（boot:3003 调用处 ReferenceError
     → 顶层 IIFE 中断 → 示波器/采样卡/阈值拖动全部没初始化，采样卡永远「读取中」）。
     重建最小等效版：拉一次 bleState → renderBle（回显已全在 renderBle 里）。 */
  /* ★★★ 3.15.95 修：lastBleSt 也在 UI 重构中被删 —— 严格模式下 renderBle 第一行
     `lastBleSt = st` 抛 ReferenceError。在 loadBle 前补回声明（同一 IIFE 顶层作用域）。 */
  var lastBleSt = null;

  function loadBle() {
    var st = json(call('bleState'), {}) || {};
    try { renderBle(st); } catch (e) { warn('loadBle', e); }
    try { renderSound(st); } catch (e2) {}
    /* ★ 2026-10-18：设备列表已收进弹层 —— 只在弹层打开时才跑实扫渲染；
       弹层关着就不用白耗电，也避免搅乱握手/守护状态。 */
    try { if (curPage === 'ble' && blePickOpen()) startBleScan(); } catch (e3) { warn('bleScan', e3); }
  }

  /* ★ 2026-10-18：附近设备选择弹层的开合 */
  function blePickOpen() {
    var sh = $('sheetBlePick');
    return !!(sh && !sh.hidden);
  }
  function openBlePick() {
    var sh = $('sheetBlePick'); if (!sh) return;
    sh.hidden = false;
    try { call('keeperStart'); } catch (e) {}
    startBleScan();
  }
  function closeBlePick() {
    var sh = $('sheetBlePick');
    if (sh) sh.hidden = true;
    stopBleScan();
  }

  /* ═══════════════════════════════════════════════════════════════════════════
     ★★★ 2026-10-17（用户「蓝牙连接未见蓝牙扫描列表，请复核软件权限」）
     蓝牙页「附近蓝牙设备」列表 —— 数据来自原生真实 BLE 扫描（FoundDevices）
     + 系统已配对设备（补名字），整块做三件事：
       ① 权限自检：蓝牙权限 / 定位权限 / 系统蓝牙开关 一次讲清楚；
       ② 列出实扫设备（名字、MAC、RSSI、是否像 BYD 车机）；
       ③ 点一台 = 设为蓝牙车钥匙目标（ble_target_mac），立刻发起连接。
     为什么以前"看不见列表"：列表只藏在「控车设置 → 媒体蓝牙抑制 → 选择车机蓝牙」
     （该卡已于 2026-10-27 整块删除），而且要先打开抑制开关；
     同时原生 carBtPaired 返回的是对象不是数组 ⇒ 永远判空。
     ═══════════════════════════════════════════════════════════════════════════ */
  var bleScanTimer = null;

  function stopBleScan() {
    if (bleScanTimer) { clearInterval(bleScanTimer); bleScanTimer = null; }
  }

  function renderBleScanList() {
    var box = $('bleScanList');
    if (!box) return;
    var ps = json(call('permState'), {}) || {};
    var arr = json(call('carBtPaired'), []) || [];
    if (!Array.isArray(arr)) arr = [];

    /* ★ 2026-10-18（用户「自动忽略非BLE蓝牙设备」）：
       carBtPaired 里 ② 号来源「系统已配对设备」是**经典蓝牙**（A2DP 媒体音频等，
       src="paired"，虚拟地址、rssi=0），不是 BLE —— 这类条目一律不进选择弹窗。
       BLE 实扫（src="scan"）与当前绑定的车机（src="bound"）保留。 */
    var ignored = 0;
    arr = arr.filter(function (d) {
      if (d && d.src === 'paired') { ignored++; return false; }
      return true;
    });

    var cntEl = $('bleScanCount');
    var hint = $('bleScanHint');
    var ph = $('blePermHint');
    var pbtn = $('btnBlePerm');

    /* ① 权限 / 系统开关自检 —— 空列表必须能区分原因，不能一句"没扫到"糊过去 */
    var miss = [];
    if (ps.btOn === false) miss.push('系统蓝牙未开启');
    if (ps.ble === false) miss.push('未授予「附近设备（蓝牙）」权限');
    if (ps.location === false) miss.push('未授予定位权限（部分机型会拦扫描）');
    if (ph) {
      ph.hidden = miss.length === 0;
      ph.textContent = miss.length ? ('⚠ ' + miss.join('；') + '。修好后点「重新扫描」。') : '';
    }
    if (pbtn) pbtn.style.display = (ps.ble === false || ps.location === false) ? '' : 'none';

    /* ② 计数：把"守护在不在跑"也说出来，避免用户以为扫描没启动 */
    /* ★ 2026-10-24（用户：「绑定了蓝牙就不再扫描其他蓝牙，仅显示已配对设备，
       除非手动断开才再次重新扫描」）：已绑定 → 隐藏「重新扫描」（不扫其他设备），
       列表只有已配对那台车机；点「断开」后再点连接才回到全量发现扫。 */
    var boundMode = arr.some(function (d) { return d && d.src === 'bound'; });
    var bscan = $('btnBleScan');
    if (bscan) bscan.style.display = boundMode ? 'none' : '';
    if (cntEl) {
      if (boundMode) {
        var bc = arr.filter(function (d) { return d && d.src === 'bound'; })[0] || {};
        cntEl.textContent = '已配对 1 台车机' +
          (bc.connected ? ' · 已连接（认证通道）' : ' · 等待本车广播/连接') +
          ' · 不扫描其他设备';
      } else if (arr.length > 0) {
        cntEl.textContent = '已扫到 ' + arr.length + ' 台' + (ps.daemon ? ' · 持续扫描中' : ' · 守护未运行');
      } else if (ignored > 0) {
        cntEl.textContent = '已忽略 ' + ignored + ' 台非 BLE 设备' + (ps.daemon ? ' · 继续扫描中' : '');
      } else if (ps.ble === false) {
        cntEl.textContent = '无权限，无法扫描';
      } else if (ps.btOn === false) {
        cntEl.textContent = '蓝牙已关闭';
      } else {
        cntEl.textContent = ps.daemon ? '扫描中…（暂无设备）' : '点「立即连接」启动扫描';
      }
    }

    box.innerHTML = '';
    if (arr.length === 0) {
      var d = document.createElement('div');
      d.className = 'hint';
      d.textContent = ps.ble === false
        ? '没有蓝牙权限，扫不到任何设备。点上方「授予蓝牙权限」，在系统弹窗里选「允许」。'
        : (ps.btOn === false
          ? '系统蓝牙是关的，请先在控制中心/设置里打开蓝牙。'
          : '暂时没扫到设备：① 车要在附近且车机在广播（手机正连着车机媒体蓝牙时车机不广播，可先在系统蓝牙里断开）；② 扫描是持续的，等 5~10 秒；③ 点「重新扫描」强制重启扫描。');
      box.appendChild(d);
      return;
    }

    arr.forEach(function (d) {
      var btn = document.createElement('button');
      btn.className = 'btn btn-ghost';
      btn.style.cssText = 'display:block;width:100%;margin:6px 0;text-align:left;font-size:13px';
      var sig = (typeof d.rssi === 'number' && d.rssi < 0) ? ('  ' + d.rssi + 'dBm') : '';
      var tagTxt = (d.isByd ? ' · 疑似车机' : '') + (d.bound ? ' · 已绑定' : '') +
        (d.connected ? ' · 已连接' : '') + (d.src === 'paired' ? ' · 系统已配对' : '');
      btn.textContent = (d.name || '(未命名)') + tagTxt + sig + '   ' + d.mac;
      btn.addEventListener('click', function () {
        if (d.src === 'bound') {
          toast('这台已经是当前绑定的车机' + (d.connected ? '，且已连接' : ''));
          return;
        }
        try { call('bleBindDevice', d.mac, d.name || ''); } catch (e) {}
        toast('已设为蓝牙车钥匙：' + (d.name || d.mac), 'ok');
        setTimeout(function () { closeBlePick(); try { loadBle(); } catch (e2) {} }, 1200);
      });
      box.appendChild(btn);
    });

    /* ★ 2026-10-24：已绑定时给一个「断开并解绑」出口 —— 对齐官方 App：
       绑定期只显示已配对设备、不扫其他；手动断开（=断开+解绑）后才重新全量扫描。 */
    if (boundMode) {
      var ub = document.createElement('button');
      ub.className = 'btn btn-ghost';
      ub.style.cssText = 'display:block;width:100%;margin:6px 0 2px;text-align:center;font-size:12px;color:#d33';
      ub.textContent = '断开并解绑（重新扫描附近设备）';
      ub.addEventListener('click', function () {
        try { call('bleUnbind'); } catch (e) {}
        toast('已断开并解绑，正在重新扫描附近设备…');
        setTimeout(function () {
          try { call('keeperStart'); } catch (e2) {}
          renderBleScanList();
        }, 800);
      });
      box.appendChild(ub);
    }
  }

  function startBleScan() {
    stopBleScan();
    renderBleScanList();
    bleScanTimer = setInterval(function () {
      if (curPage !== 'ble') { stopBleScan(); return; }
      try { renderBleScanList(); } catch (e) {}
    }, 3000);
  }

  (function initBleScan() {
    var b = $('btnBleScan');
    if (b) b.addEventListener('click', function () {
      haptic('light');
      toast('正在扫描附近蓝牙设备…');
      try { call('keeperStart'); } catch (e) {}
      startBleScan();
    });
    var p = $('btnBlePerm');
    if (p) p.addEventListener('click', function () {
      haptic('light');
      call('requestBlePerm');
      toast('请在系统弹窗里允许「附近设备 / 定位」权限');
      setTimeout(function () { try { startBleScan(); } catch (e) {} }, 1600);
    });
    /* ★ 2026-10-18：设备选择弹层 —— 点「关闭」或点遮罩收起，并停掉实扫渲染定时器 */
    var pc = $('btnBlePickClose');
    if (pc) pc.addEventListener('click', closeBlePick);
    var psh = $('sheetBlePick');
    if (psh) psh.addEventListener('click', function (ev) {
      if (ev.target === psh) closeBlePick();
    });
  })();

  /* ★ 2026-10-27（用户：「删除媒体蓝牙抑制设置及相关代码」）：
     「媒体蓝牙抑制」整块删除 —— renderBtSup / renderBtList（抑制卡专用）/
     initBtSup（开关 + 选择车机蓝牙 + 清除绑定）全部移除。
     附近蓝牙设备列表仍在 renderBleScanList（蓝牙连接卡弹层，复用 carBtPaired）。 */

  function renderBle(st) {
    /* ★★★ 3.14.180：留一份最近状态给「扫码授权钥匙」按钮判断钥匙是否就绪。
       ⚠ 必须放这里（不能只在 loadBle 里存）—— boot 里还有一条 2 秒轮询直接调
       renderBle，走不到 loadBle，放那儿会一直是老数据。 */
    lastBleSt = st;
    // ★ 3.16.x：蓝牙状态里带品牌/年份 ⇒ 顶栏「品牌 · 车型（年份）」跟着即时刷新
    //   （renderStatus 只在车况刷新时跑，品牌要是只在那里刷，会迟到好几秒）。
    renderCarTitle(lastBrief);
    // ★★ 3.14.27（用户：「我连接了蓝牙，他那个『立即连接』是不是应该显示『已连接』」）：
    //   「已连接」看的是**本机蓝牙到底有没有连上钥匙**（原生给的 st.connected =
    //   守护在跑 且 扫到本车广播），与「靠近/远离」判定彻底解耦 ——
    //   ★ 3.14.124：判定期已无 GATT 握手，通道判据只认广播（handshake 字段现 = 广播新鲜度）。
    //   人在车里但还没越进入阈值时，蓝牙明明连上了，旧逻辑却因 state!=='near' 显示「立即连接」。
    //   老版本 APK 没有 connected 字段 → 退回旧的 state==='near'，两代都兼容。
    var connected = (st.connected === true) ||
      (st.connected === undefined && st.state === 'near');
    // ★ 3.14.40（用户：蓝牙连接时每个控制卡片右上角显示蓝牙角标）：
    //   连接状态挂到 <body> 的 .ble-on 上，所有控制卡片的角标由 CSS 统一显隐，
    //   不用逐个卡片去通知 —— 蓝牙一连上，主界面 8 个控制按钮 + 空调卡片
    //   右上角同时亮起蓝色蓝牙角标；断开时一并熄灭。
    //
    // ★★ 3.14.61（用户：「如果蓝牙没有连接，所有控制卡片右上角的那个蓝牙图标不应该出现」）：
    //   角标只看**物理连接**（原生 connected = 守护在跑 且 扫到广播/握手通过）。
    // ★★★ 3.14.66：原生 cmd() 的蓝牙门控现在也**要求真的连上**（bleLive），
    //   所以角标 / 通道标签 / 实际路由三者终于同源 —— 不一致的错位问题连根拔掉。
    document.body.classList.toggle('ble-on', connected);
    document.body.classList.toggle('ble-live', connected);

    // ★ 2026-09-29：控制区标题右侧的**通道标签** —— 一句话说清"点下去走哪条路"
    var tag = $('chanTag');
    if (tag) {
      // ★★★ 3.14.66：通道标签必须与**真实路由**同源 —— 现在走不走蓝牙要**真的连上**，
      //   所以这里只看 st.channel（= 有 MAC + 钥匙 + 这一刻真连着）。
      //   原来写成 `(st.channel === 'ble') || armed`，armed 不要求连接 →
      //   蓝牙没连也显示"蓝牙优先"，与实际"走云端"不符（用户看出来的错位）。
      var isBle = (st.channel !== undefined) ? (st.channel === 'ble') : connected;
      // ★★★ 3.15.6：过一道「稳定态」—— 连续 CHAN_STABLE_MS 都是同一方向才真正切换显示。
      isBle = stableChannel(isBle, Date.now());
      tag.textContent = isBle ? '蓝牙优先' : '云端';
      tag.className = 'chan-tag' + (isBle ? ' ble' : '');
      tag.title = isBle
        ? '手机与车钥匙已连上 —— 指令走本地蓝牙直连，不经过云端、不受风控、不用排队'
        : '蓝牙暂不可用 —— 指令由 App 直连比亚迪云下发（约 10~30 秒）';
    }
    // ★ 3.15.94：圆环卡已撤销，连接状态只看按钮文案（已连接 / 重新连接 / 立即连接）。
    //   已连接时按钮变绿并显示「已连接」，点击幂等（再调一次 keeperStart 无副作用）。
    var _bc = $('btnBleConn');
    if (_bc) {
      _bc.textContent = connected ? '已连接' : (st.running ? '重新连接' : '立即连接');
      _bc.classList.toggle('done', connected);
    }

    // ★ 2026-10-12：车机卡片回显（车机地址由蓝牙钥匙自动绑定，不再手动选择）
    /* ★★★ 2026-10-17（用户：「当前车机中的（未命名）修改为（BYD）」）：
       扫到无名设备时列表兜底叫「(未命名)」，点选绑定后这个占位名被当车机名存了下来
       ⇒ 账户页一直显示「（未命名）（15:EA）」。这里把占位名一律显示成 BYD
       （原生 bleState 也已同步清洗并存空值，两处都防）。 */
    var carBound = $('carBound');
    if (carBound) {
      var _bn = String(st.name || '').trim();
      if (!_bn || /^[（(]?\s*未命名(设备)?\s*[）)]?$/.test(_bn)) _bn = 'BYD';
      carBound.textContent = st.mac
        ? (_bn + '（' + String(st.mac).slice(-5) + '）')
        : '未绑定';
    }
    /* ★★★ 3.15.103：去抖次数输入框（#inDeb）与阈值滑条都已删除 ——
       用户指令「去掉解锁和上锁防抖和轮数」，判定改为单帧命中即触发；
       解锁/锁车的阈值仍可在示波器波形上长按拖动设定（setRssiEnter / setRssiExit）。 */

    $('swNear').classList.toggle('on', !!st.autoNear);
    $('swFar').classList.toggle('on', !!st.autoFar);
    /* ★ 2.05L：自动控车总开关回显 ——
       两个子开关**都开**时总开关才是开的（任一关掉，总开关就显示为关）。
       总开关本身不存第三份状态，它只是这两个子开关的"合视图"。 */
    var swAA = $('swAutoAll');
    if (swAA) {
      var _aa = !!(st.autoNear && st.autoFar);
      swAA.classList.toggle('on', _aa);
      swAA.setAttribute('aria-checked', _aa ? 'true' : 'false');
    }
    /* ★ 2026-10-27：锁车动作三件套回显（字段 lockSteps；老进程没这个字段 ⇒ 走默认全选）。 */
    renderLockSteps(st);
    /* ★ 2026-10-27：「断连 30s 自动锁车」开关及其回显已删除（功能一并移除，
       断连不再排锁车，离开锁车只走信号判远）。 */
    /* ★ 2026-11-03「临时下车」回显（字段 tempPark；开 = 一次性只锁车，走近解锁成功后原生侧自动置 0，
       本函数每轮状态刷新都会把开关同步回关）。 */
    var swTP = $('swTempPark');
    if (swTP) swTP.classList.toggle('on', !!st.tempPark);
    /* ★ 2026-10-25：原「车况守卫」开关已删除（原生不再下发 lockStateGuard 字段）。 */
    /* ★★★ 3.16.22「趋势解锁」回显（字段 nearTrend / nearTrendWin，默认关 / 跨度 10s）。 */
    var swNT = $('swNearTrend');
    if (swNT) swNT.classList.toggle('on', !!st.nearTrend);
    var ntBox = $('nearTrendBox');
    if (ntBox) ntBox.hidden = !st.nearTrend;
    /* ★ 1.89「锁后兜底熄火」回显（字段 postLockPower / postLockPowerMin，默认关 / 3 分钟）。 */
    var swPLP = $('swPostLockPower');
    if (swPLP) swPLP.classList.toggle('on', !!st.postLockPower);
    var plpBox = $('postLockPowerBox');
    if (plpBox) plpBox.hidden = !st.postLockPower;
    var inpPLP = $('inpPostLockMin');
    if (inpPLP) {
      var _pm = parseInt(st.postLockPowerMin, 10);
      inpPLP.value = String(isNaN(_pm) ? 3 : _pm);
    }
    var inpTW = $('inpTrendWin');
    if (inpTW) {
      var _tw = parseInt(st.nearTrendWin, 10);
      if (isNaN(_tw) || _tw < 5 || _tw > 300) _tw = 10;
      // 正在输入时不要把用户刚敲的字覆盖掉
      if (document.activeElement !== inpTW) inpTW.value = String(_tw);
    }
    /* ★★★ 3.16.28「常连模式」回显（字段 alwaysConn，默认关）。 */
    var swAC = $('swAlwaysConn');
    if (swAC) swAC.classList.toggle('on', !!st.alwaysConn);
    /* ★ 2026-10-25「夜间省电窗」回显（字段 nightOn/nightStart/nightEnd，默认开 23:00–06:30）。 */
    var swN = $('swNight');    if (swN) {
      var nOn = st.nightOn !== false;
      swN.classList.toggle('on', nOn);
      var nBox = $('nightBox');
      if (nBox) nBox.hidden = !nOn;
      var inpNS = $('inpNightStart'), inpNE = $('inpNightEnd');
      if (inpNS && st.nightStart && document.activeElement !== inpNS) inpNS.value = st.nightStart;
      if (inpNE && st.nightEnd && document.activeElement !== inpNE) inpNE.value = st.nightEnd;
    }
    /* ★ 2.02「喂狗节拍」回显（字段 dogOn/dogFeedSec，默认开 30 秒）。
       缺字段时按默认开显示 —— 与原生 Preferences.dogModeEnabled() 的默认值一致，
       否则老版本缓存里没这个键，界面会显示「关」而引擎其实在按默认节拍工作。 */
    var swDog = $('swDog');
    if (swDog) {
      var dOn = st.dogOn !== false;
      swDog.classList.toggle('on', dOn);
      var dBox = $('dogBox');
      if (dBox) dBox.hidden = !dOn;
      var inpDF = $('inpDogFeed');
      if (inpDF && document.activeElement !== inpDF) {
        var _df = parseInt(st.dogFeedSec, 10);
        if (isNaN(_df) || _df < 15 || _df > 120) _df = 30;
        inpDF.value = String(_df);
      }
    }
    $('swKeeper').classList.toggle('on', !!st.running);
    /* ★ 2026-10-25：通知「媒体形态」开关回显随开关删除（通知固定普通形态）。 */

    /* ★ 3.15.17（#228）：原「锁车失败告警音」开关回显（swLockAlarmSound /
       setLockAlarmSoundHint）已删除 —— 该开关连同整条锁车告警链路一起移除。 */

    /* ★★★ 3.14.96 建 / 3.15.13 改：钥匙来源直接决定蓝牙能不能用，必须如实标注并着色，
       别让一把开不了车的钥匙看起来"已就绪"。
       ⚠ 3.15.13（用户：「去掉扫码授权」）：扫码链路已删除，本机来源只剩两种 ——
         · 「老钥匙·账号直连」= 登录后本地直连（挖车主手机号 + 云端蓝牙密码），**能用**；
         · 「未授权」= 本机还没有可用钥匙。
         （老用户本机若还留着历史的 `扫码授权` 标记 —— KEY_SRC 是旧数据 —— 一律视作就绪，
           不给他添堵；刷新钥匙材料后它自然会被清掉。） */
    // ★★★ 3.15.40（用户 2026-10-10）：「蓝牙钥匙来源」行删除 ⇒ 不再渲染 #bleKeySrc。
    //   keySrc 仍用于给「本机钥匙」着色（有可用钥匙 = ok / 缺失 = danger）。
    var src = st.keySrc || '未授权';
    var srcOk = (src !== '未授权');
    var ready = $('bleKeyReady');
    if (ready) {
      ready.textContent = st.keyReady ? '已就绪' : '缺失';
      ready.className = 'kv-v ' + (st.keyReady ? (srcOk ? 'ok' : 'warn') : 'danger');
    }

    /* ★ 3.15.24（规格 v2 §4）：**界面不再显示协议族** —— 蓝牙一律走老钥匙，
       协议是实现细节，不该暴露给用户。用户只看「本机钥匙：就绪 / 缺失」两态。
       原 #btProto / #btProtoHint 回显整段移除（HTML 里对应行也已删）。 */

    /* ★★★ 3.14.179（用户 2026-10-08：「输入手机号码兜底的那个。输入框取消吧。」）：
       原「老钥匙手机号输入区按协议显隐」（3.14.170）已随 #blePhoneBox 整块删除。
       号码本身仍会被 uid 候选链使用（已存的 / 扫码头 / 云端下发的）。 */
  }

  // ★ 3.14.40（用户：蓝牙连接时每个控制卡片右上角显示蓝牙角标）：
  //   给主界面「车辆控制」8 个按钮 + 远程空调卡片注入蓝牙角标（纯装饰节点，
  //   pointer-events:none 不挡点击）。显隐由 renderBle 挂在 <body> 上的
  //   .ble-on 驱动，这里只负责一次性把节点塞进去。
  (function () {
    var GLYPH = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l5 5-3.6 3.6L17 14l-5 5v-6.2l-3.4 3.4-1.2-1.2L11.6 11 7.4 6.8 8.6 5.6 12 9V2zm2 5.8L13.2 7 14 6.2l0 1.6zm-0.8 9.4L14 18l-0.8-0.8v0z"/></svg>';
    // ★ 2026-09-29：补上空调的两个按钮（用户点「开启空调 / 关闭空调」时也要能看到
    //   蓝牙角标 —— 之前只给了 10 个 .ctl 和空调卡片本体，按钮上没有）。
    /* ★ BYD/carkey-harmony：本工程不再保留「手机直连车机」，控车只走云端，
       所以控制卡片右上角那个蓝牙角标已经没有含义 —— 直接不注入节点。 */
    var targets = [];
    for (var i = 0; i < targets.length; i++) {
      var b = document.createElement('i');
      b.className = 'ble-badge';
      b.innerHTML = GLYPH;
      targets[i].appendChild(b);
    }
  })();


  /* ★ 2026-10-03：蓝牙钥匙「零扫码同步」入口已删除（登录直下发整条链路移除）。 */


  // $('btnBleUnlock').addEventListener('click', function () {
  //   busy(this, true); toast('蓝牙解锁中…'); call('bleUnlock');
  // });
  // $('btnBleLock').addEventListener('click', function () {
  //   busy(this, true); toast('蓝牙上锁中…'); call('bleLock');
  // });
  // ★ 3.14.6：蓝牙页的解锁/上锁按钮已删（用户要求去重，主界面就有，且主界面是
  //   「蓝牙优先→远程兜底」的完整链路）。保留注释防止以后误加回来。
  // ★ 3.14.82：原「蓝牙码表自检」（btnBleCodes / bleCodeTable）已整体删除 ——
  //   用户 2026-10-01：「蓝牙码表相关的代码删了吧，没用。」
  $('btnBleConn').addEventListener('click', function () {
    busy(this, true); toast('正在启动蓝牙守护…'); call('keeperStart');
    // ★★★ 2026-10-18（用户「附近蓝牙设备列表改为点重新连接按钮弹窗选择」）：
    //   点「立即连接 / 重新连接」的同时弹出设备选择弹层，用户可从中点选车机；
    //   车机地址仍由蓝牙钥匙自动绑定兜底（autoLearn），弹层只是手动纠偏入口。
    openBlePick();
    setTimeout(function () { busy($('btnBleConn'), false); loadBle(); }, 1500);
    // ★★★ 3.15.13（用户：「去掉扫码授权」）：原来这里在"钥匙没就绪"时会**自动弹出扫码授权窗**；
    //   现在改成**静默**触发一次本地直连准备（挖车主手机号 + 取蓝牙密码），
    //   不弹窗、不打断 —— 成功只落日志；失败的原因由 onLegacyPrepare 回调按需提示。
    try {
      var st0 = lastBleSt || {};
      if (!st0.keyReady) { try { call('legacyPrepare'); } catch (e2) {} }
    } catch (e) {}
  });
  $('btnBleDisc').addEventListener('click', function () {
    toast('已停止蓝牙守护'); call('keeperStop'); setTimeout(loadBle, 600);
  });

  /* ★★★ 3.14.179（用户 2026-10-08：「输入手机号码兜底的那个。输入框取消吧。」）：
     原「老钥匙手机号」保存按钮 handler 已随界面整块删除。
     ⚠ 原生 saveConfig 的 `ble_phone` 处理、uid 候选链**保持不变** ——
       老用户此前手填过的号码继续生效，只是界面不再提供修改入口。 */

  /* ★★★ 3.15.103：去抖次数输入框（#inDeb）事件绑定已删除（连同原生 setDebounceCount 一起）。 */

  // ★ 3.14.14：媒体蓝牙抑制已整体移除（用户指令「没用，去掉」）

  // ★ 3.14.14：操作音效开关（主页右上角 🔊/🔇）
  function renderSound(st) {
    var b = $('btnSound');
    if (!b) return;
    var on = st.sound !== false;
    b.classList.toggle('off', !on);
    b.style.opacity = on ? '1' : '.45';
    b.title = on ? '操作音效：开（点一下关闭）' : '操作音效：关（点一下打开）';
  }
  /* ★ 1.78（用户：「提示音音量变为可调，连续点击 🔊 按钮五次弹出提示音音量设置」）：
     单击 = 开关（延迟 400ms 执行，连点即取消——连点期间不乱切）；
     2 秒内连点满 5 次 = 弹出音量设置弹层。长按试听的 click 抑制在捕获段先拦，不会误触计数。 */
  var sndTapN = 0, sndTapLast = 0, sndToggleTimer = null;
  $('btnSound').addEventListener('click', function () {
    var now = Date.now();
    if (now - sndTapLast > 2000) sndTapN = 0;
    sndTapLast = now;
    sndTapN++;
    if (sndToggleTimer) { clearTimeout(sndToggleTimer); sndToggleTimer = null; }
    if (sndTapN >= 5) {
      sndTapN = 0;
      try { openSndVol(); } catch (e) {}
      return;
    }
    sndToggleTimer = setTimeout(function () {
      sndToggleTimer = null;
      var on = !$('btnSound').classList.contains('off');
      call('setSoundEnabled', on ? '0' : '1');
      renderSound({ sound: !on });
      toast(on ? '操作音效已关闭' : '操作音效已开启', 'ok');
    }, 400);
  });
  /* ★ 1.86（被杀后台排查·方案A）：通知授权引导条按钮。
     去开启 → 原生 openNotificationSettings 半模态页；× → 本会话收起（授权未开下次启动还会出现）。
     ★ 首帧主动拉一次（同步）：原生 onAttached 的推送早于本脚本求值（真机实测竞态，
     window.Q 守卫静默跳过）——首帧显示靠拉取，推送只兜后续状态变更。 */
  var pbBanner = $('permBanner');
  if (pbBanner) {
    var pb0 = json(call('notifyPermState'), {}) || {};
    if (pb0.blocked) { pbBanner.style.display = 'flex'; }
    $('pbGo').addEventListener('click', function () { call('openNotifySettings'); });
    $('pbX').addEventListener('click', function () { pbBanner.style.display = 'none'; });
  }

  /* ★ 1.78：提示音音量设置弹层（#sheetSndVol）。拖动即生效并持久化（0~100%）。
     ★ 1.80（用户：「音量设置调完之后仍会自动恢复为50%」）修复：
     桥 getSndVolume 返回的是 JSON 字符串/对象（{"ok":true,"vol":0.8}），
     旧写法 parseFloat(整段 JSON) → NaN → 永远兜底 50%。
     实际保存一直是成功的（SoundPlayer.setVolumeUser 已持久化），
     只是弹层回显永远显示 50%，看起来像"自动恢复"。现在按对象/字符串两种形态解析。 */
  function openSndVol() {
    var v = 50;
    try {
      var rv = call('getSndVolume');
      var o = (rv && typeof rv === 'object') ? rv : JSON.parse(rv);
      var f = (o && typeof o.vol === 'number') ? o.vol : parseFloat(rv);
      if (f >= 0) v = Math.round(f * 100);
    } catch (e) {}
    if (!(v >= 0)) v = 50;
    if (v > 100) v = 100;
    var r = $('sndVolRange');
    if (r) r.value = String(v);
    var t = $('sndVolVal');
    if (t) t.textContent = v + '%';
    $('sheetSndVol').hidden = false;
  }
  (function () {
    var r = $('sndVolRange');
    if (r) r.addEventListener('input', function () {
      var v = Number(r.value) || 0;
      var t = $('sndVolVal');
      if (t) t.textContent = v + '%';
      try { call('setSndVolume', String(v / 100)); } catch (e) {}
    });
    var seq = 0;
    var bt = $('btnSndVolTest');
    if (bt) bt.addEventListener('click', function () {
      seq = 1 - seq;
      try { call('sndTest', seq === 0 ? 'unlock' : 'lock'); } catch (e) {}
      toast(seq === 0 ? '试听：解锁提示音' : '试听：锁车提示音', 'ok');
    });
    var bc = $('btnSndVolClose');
    if (bc) bc.addEventListener('click', function () { $('sheetSndVol').hidden = true; });
  })();
  /* ★ 1.75：长按 🔊 试听官方提示音（解锁/锁车交替）——
     不用去车边，听到的就是控车成功时播的那条（走正式 SoundPlayer.forAction 通道）。 */
  (function () {
    var pressTimer = null;
    var longFired = false;
    var sndSeq = 0;
    var b = $('btnSound');
    function startPress() {
      longFired = false;
      pressTimer = setTimeout(function () {
        longFired = true;
        sndSeq = 1 - sndSeq;
        var act = sndSeq === 0 ? 'unlock' : 'lock';
        try { call('sndTest', act); } catch (e) {}
        toast(act === 'unlock' ? '试听：解锁提示音' : '试听：锁车提示音', 'ok');
      }, 600);
    }
    function cancelPress() {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    }
    if (b) {
      b.addEventListener('touchstart', startPress, { passive: true });
      b.addEventListener('touchend', cancelPress);
      b.addEventListener('touchcancel', cancelPress);
      b.addEventListener('mousedown', startPress);
      b.addEventListener('mouseup', cancelPress);
      b.addEventListener('mouseleave', cancelPress);
      /* 长按后抑制随后的 click（否则长按会顺手把音效开关切了） */
      b.addEventListener('click', function (ev) {
        if (longFired) { ev.stopImmediatePropagation(); longFired = false; }
      }, true);
    }
  })();

  /* ★ 3.15.17（#228，用户 2026-10-10「删除上锁失败警告」）：
     原「锁车失败告警音」开关（#swLockAlarmSound 监听 + setLockAlarmSoundHint）整块删除 ——
     对应的设置行已从 index.html 移除，留着监听会在元素缺失时抛 TypeError。
     随之消失的还有原生那条「上锁后 60 秒云端复核 → 没锁上就循环响铃 + 通知栏告警」链路
     （见 BleScanService）：车机上报有滞后，复核会把"其实锁上了"误判成没锁上。
     锁车结果照旧进控制台账、照旧在通知栏/日志里显示。 */

  /* ═══ ★ 2026-10-27：离开自动锁车「三件套」—— 锁车必选 + 熄火 / 关车窗 多选 ═══
     · 顺序由原生固定：锁车 → 熄火 → 关车窗（关窗必须在熄火后，否则云端回 283）；
     · 三条都不判行驶状态（用户 2026-10-27 明确要求）；
     · 落盘 = setLockSteps（逗号分隔，空串 = 只锁车），蓝牙/云端两条通道共用。 */
  var LOCK_STEP_CN = { off: '熄火', windows: '关车窗' };
  var LOCK_STEP_OPT = ['off', 'windows'];

  /** 把勾选项拼成后端要的字符串（不含恒选的 lock）。 */
  function lockStepsSel() {
    var out = [];
    $$('#lockSteps input[type=checkbox]').forEach(function (x) {
      var s = x.getAttribute('data-step');
      if (s && s !== 'lock' && x.checked) out.push(s);
    });
    return out;
  }

  /** 说明文案 —— 全选 / 部分选 / 全不选 共用一份，避免文案漂移。 */
  function setLockChainHint(steps) {
    var el = $('lockChainHint');
    if (!el) return;
    el.className = 'hint';
    var on = LOCK_STEP_OPT.filter(function (s) {
      return steps.indexOf(s) >= 0;
    });
    el.textContent = on.length
      ? ('离开自动锁车 = 锁车 → ' + on.map(function (s) { return LOCK_STEP_CN[s] || s; }).join(' → ') +
         '（不判行驶状态，判定离开即依次执行）')
      : '离开自动锁车 = 只锁车（不熄火、不关车窗）';
  }

  /** 回显：优先用原生下发的 lockSteps；缺失（老进程/首次）⇒ 按默认全选画。 */
  function renderLockSteps(st) {
    var box = $('lockSteps');
    if (!box) return;
    var raw = (st && typeof st.lockSteps === 'string') ? st.lockSteps : 'windows,off';
    var sel = String(raw).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    // 历史脏值（旧版「熄火候选」ac_off 等）不再有对应复选框，一律丢弃
    sel = sel.filter(function (s) { return LOCK_STEP_OPT.indexOf(s) >= 0; });
    $$('#lockSteps input[type=checkbox]').forEach(function (x) {
      var s = x.getAttribute('data-step');
      if (s === 'lock') { x.checked = true; return; }   // 必选：永远勾上
      x.checked = sel.indexOf(s) >= 0;
    });
    setLockChainHint(sel);
  }

  /* 勾选/取消 → 立刻落盘 + 刷新说明。锁车那枚 disabled，浏览器不会给它发 change。 */
  $$('#lockSteps input[type=checkbox]').forEach(function (x) {
    x.addEventListener('change', function () {
      if (x.disabled) return;
      var sel = lockStepsSel();
      haptic(sel.length ? 'light' : 'medium');
      call('setLockSteps', sel.join(','));
      setLockChainHint(sel);
      toast(sel.length
        ? ('锁车动作已更新：锁车 + ' + sel.map(function (s) { return LOCK_STEP_CN[s]; }).join(' + '))
        : '锁车动作已更新：只锁车', 'ok');
    });
  });

  /* ★ 2026-11-03（用户：「临时下车改成一次性只锁车」）：开关文案要讲清新语义 ——
     开 = 下次离开只上锁（不熄火/不关窗），走近解锁成功后自动关闭。 */
  (function () {
    var el = $('swTempPark');
    if (!el) return;
    el.addEventListener('click', function () {
      var on = !this.classList.contains('on');
      this.classList.toggle('on', on);
      haptic(on ? 'light' : 'medium');
      call('setTempPark', on ? '1' : '0');
      toast(on
        ? '临时下车已开启：下次离开只上锁（不熄火、不关窗），走近解锁后自动关闭'
        : '临时下车已关闭：离开恢复正常锁车（按勾选的熄火/关车窗执行）');
    });
  })();

  [['swNear', 'setAutoNear'], ['swFar', 'setAutoFar']
  ].forEach(function (p) {
    var el = $(p[0]);
    if (!el) return;
    el.addEventListener('click', function () {
      var on = !this.classList.contains('on');
      this.classList.toggle('on', on);
      haptic(on ? 'light' : 'medium');
      call(p[1], on ? '1' : '0');
      /* ★ 2.05L：单独改子开关后，总开关的合视图要跟着变
         （任一关掉 ⇒ 总开关显示为关）。 */
      syncAutoAllSw();
    });
  });

  /* ★ 2.05L：车辆控制标题行的**自动控车总开关**
     关 = 同时停用「走近自动解锁」+「离开自动锁车」（原生 setAutoAll 同时写两个）；
     开 = 同时恢复这两个。
     ⚠ 与蓝牙页那两个子开关是同一份状态（auto_near / auto_far），
       这里改完，蓝牙页的子开关会自然跟着变（原生状态里就是同一个值）。 */
  function syncAutoAllSw() {
    var swAA = $('swAutoAll');
    if (!swAA) return;
    var _on = $('swNear') && $('swNear').classList.contains('on')
           && $('swFar') && $('swFar').classList.contains('on');
    swAA.classList.toggle('on', !!_on);
    swAA.setAttribute('aria-checked', _on ? 'true' : 'false');
  }
  (function bindAutoAllSw() {
    var swAA = $('swAutoAll');
    if (!swAA) return;
    swAA.addEventListener('click', function () {
      var on = !this.classList.contains('on');
      this.classList.toggle('on', on);
      haptic(on ? 'light' : 'medium');
      var r = json(call('setAutoAll', on ? '1' : '0'), null);
      /* 原生回传两个子开关的最终状态 —— 直接用它回显，
         避免"点了总开关但子开关 UI 还没同步"的短暂不一致。 */
      if (r && r.ok) {
        if ($('swNear')) $('swNear').classList.toggle('on', !!r.autoNear);
        if ($('swFar')) $('swFar').classList.toggle('on', !!r.autoFar);
      }
      syncAutoAllSw();
      toast(on ? '自动控车已开启：走近自动解锁 + 离开自动锁车'
               : '自动控车已关闭：走近自动解锁与离开自动锁车都停用', 'ok');
    });
  })();
  /* ★ 2026-10-25：原「车况守卫」开关监听已随功能删除。 */

  /* ★★★ 3.16.22「趋势解锁」开关（默认关）。开 = 揣兜/遮挡时靠"净提升 ≥ 8dB"认走近。 */
  var swNT = $('swNearTrend');
  if (swNT) swNT.addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    call('setNearTrend', on ? '1' : '0');
    var box = $('nearTrendBox');
    if (box) box.hidden = !on;
    toast(on
      ? '趋势解锁已开启：信号净提升 ≥ 8dB 也认走近（只影响解锁）'
      : '趋势解锁已关闭：仍按进入阈值判定解锁');
  });

  /* ★ 3.16.22「趋势解锁」跨度输入（5~300 秒，失焦/回车提交；范围由原生再夹一次）。 */
  var inpTW = $('inpTrendWin');
  if (inpTW) {
    var commitTrendWin = function () {
      var n = parseInt(inpTW.value, 10);
      if (isNaN(n)) n = 10;
      if (n < 5) n = 5;
      if (n > 300) n = 300;
      inpTW.value = String(n);
      call('setNearTrendWin', String(n));
    };
    inpTW.addEventListener('blur', commitTrendWin);
    inpTW.addEventListener('change', commitTrendWin);
  }

  /* ★★★ 3.16.28「常连模式」开关（默认关）。开 = 连接后不停扫描、链路常驻。 */
  var swPLP = $('swPostLockPower');
  if (swPLP) swPLP.addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    call('setPostLockPower', on ? '1' : '0');
    var box = $('postLockPowerBox');
    if (box) box.hidden = !on;
    toast(on
      ? '锁后兜底熄火已开启：锁车 ' + ($('inpPostLockMin') ? $('inpPostLockMin').value : '3') + ' 分钟后检查车是否还启动着'
      : '锁后兜底熄火已关闭');
  });

  /* ★ 1.89「锁后兜底熄火」延迟输入（1~30 分钟，失焦/回车提交；范围由原生再夹一次）。 */
  var inpPLP2 = $('inpPostLockMin');
  if (inpPLP2) {
    var commitPostLockMin = function () {
      var n = parseInt(inpPLP2.value, 10);
      if (isNaN(n)) n = 3;
      if (n < 1) n = 1;
      if (n > 30) n = 30;
      inpPLP2.value = String(n);
      call('setPostLockPowerMin', String(n));
    };
    inpPLP2.addEventListener('blur', commitPostLockMin);
    inpPLP2.addEventListener('change', commitPostLockMin);
  }

  /* ★★★ 3.16.28「常连模式」开关（默认关）。开 = 连接后不停扫描、链路常驻。 */
  var swAC = $('swAlwaysConn');
  if (swAC) swAC.addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    call('setAlwaysConn', on ? '1' : '0');
    toast(on
      ? '常连模式已开启：连接后也保持扫描，断链能自动找回车机（更耗电）'
      : '常连模式已关闭：连接后停止扫描（省电）');
  });
  $('swKeeper').addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    if (on) call('keeperStart'); else call('keeperStop');
  });

  /* ★★★ 2026-10-25「夜间省电窗」开关与时段（默认开 23:00–06:30，支持跨零点）。
     引擎 isNightNow() 实时读配置，改完立即生效，无需重启守护。 */
  var swNight = $('swNight');
  if (swNight) swNight.addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    var box = $('nightBox');
    if (box) box.hidden = !on;
    call('setNightMode', on ? '1' : '0');
    toast(on
      ? '夜间省电已开启：时段内重试/轮询/采样放慢（前台用车不受影响）'
      : '夜间省电已关闭：全天按白天节拍');
  });
  function commitNightWindow() {
    var sEl = $('inpNightStart'), eEl = $('inpNightEnd');
    if (!sEl || !eEl) return;
    var s = sEl.value, e = eEl.value;
    if (!s || !e) return;
    call('setNightWindow', s + '|' + e);
    toast('夜间时段已保存：' + s + ' – ' + e);
  }
  var inpNightS = $('inpNightStart'), inpNightE = $('inpNightEnd');
  if (inpNightS) {
    inpNightS.addEventListener('change', commitNightWindow);
    inpNightS.addEventListener('blur', commitNightWindow);
  }
  if (inpNightE) {
    inpNightE.addEventListener('change', commitNightWindow);
    inpNightE.addEventListener('blur', commitNightWindow);
  }

  /* ★★ 2.02「喂狗节拍」开关与间隔（默认开 30 秒，可调 15~120 秒）。
     原生 Preferences 是每次重连前实时读的，改完下一拍就生效，不必重启守护。
     保存后回读原生 clamp 过的生效值，避免「填 5 显示 5、引擎用 15」。 */
  var swDog = $('swDog');
  if (swDog) swDog.addEventListener('click', function () {
    var on = !this.classList.contains('on');
    this.classList.toggle('on', on);
    haptic(on ? 'light' : 'medium');
    var dBox2 = $('dogBox');
    if (dBox2) dBox2.hidden = !on;
    call('setDogMode', on ? '1' : '0');
    toast(on
      ? '喂狗节拍已开启：后台连不上车时按设定间隔保活'
      : '喂狗节拍已关闭：回到纯退避更省电，通知卡片可能被系统摘除');
  });
  (function () {
    var el = $('inpDogFeed');
    if (!el) return;
    var commitDogFeed = function () {
      var n = parseInt(el.value, 10);
      if (isNaN(n)) n = 30;
      if (n < 15) n = 15;
      if (n > 120) n = 120;
      el.value = String(n);
      var r = call('setDogFeed', String(n));
      var o = r ? json(r, null) : null;
      if (o && typeof o.dogFeedSec === 'number') {
        n = o.dogFeedSec;
        el.value = String(n);
      }
      toast('喂狗节拍已保存：每 ' + n + ' 秒一次');
    };
    el.addEventListener('blur', commitDogFeed);
    el.addEventListener('change', commitDogFeed);
  })();

  /* ★ 2026-10-26（用户：「把这几个对应的设置界面做出来，有时候还需要调整」）：
     邻近判定三项 —— 输入完点旁边（blur/change）即保存，与「夜间时段」同一套交互。
     保存后立刻 loadProxTune() **回读原生值**：两端都会 clamp（填 99 → 7），
     不回读就会出现「界面显示 99、引擎实际用 7」的错觉。原生回的是全量，直接用。 */
  (function () {
    var fields = [
      { id: 'inpNearN', key: 'nearN', min: 3, max: 7, def: 5, label: '解锁确认轮数' },
      { id: 'inpFarN', key: 'farN', min: 3, max: 7, def: 3, label: '锁车确认轮数' },
      { id: 'inpWinHits', key: 'winHits', min: 10, max: 20, def: 15, label: '锁车概率窗口' }
    ];
    for (var i = 0; i < fields.length; i++) {
      (function (f) {
        var el = $(f.id);
        if (!el) return;
        var commit = function () {
          var n = parseInt(el.value, 10);
          if (isNaN(n)) n = f.def;
          if (n < f.min) n = f.min;
          if (n > f.max) n = f.max;
          el.value = String(n);
          call('setProxTune', f.key, String(n));
          loadProxTune();
          toast(f.label + '已保存：' + n);
        };
        el.addEventListener('blur', commit);
        el.addEventListener('change', commit);
      })(fields[i]);
    }
  })();
  /* ★ 2026-10-25：通知「媒体形态」开关随设置卡删除（原生 setMediaStyle 一并移除）。 */

  /* ★ 2026-10-25（用户：「直接删除系统级唤醒」）：CDM 面板初始化与事件绑定随
     index.html 的入口按钮与状态面板一起删除（鸿蒙 7.0 三方应用不承诺设备靠近唤醒）。 */

  /* ★★★ 3.15.95 修：openWatchQr / wqLog 在 3.15.94 UI 重构中被误删
     → 点「扫码授权钥匙」直接 ReferenceError，弹层永远弹不出来。按原职责重建。 */
  function wqLog(msg) {
    var el = $('wqLog');
    if (!el) return;
    var tt = new Date();
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    var line = p(tt.getHours()) + ':' + p(tt.getMinutes()) + ':' + p(tt.getSeconds()) + '  ' + msg;
    if (el.textContent === '等待中…' || el.textContent === '已清空') el.textContent = line;
    else el.textContent += '\n' + line;
    el.scrollTop = el.scrollHeight;
  }
  /* ★★★ 3.16.3（反馈 2026-10-16「安卓11为什么弹不出扫码」）：
     出码看门狗。原先这几处是裸取元素 + 外层 try{}catch{} **静默吞异常** ——
     只要任一元素缺失/或原生那边卡住，用户看到的就是「点了没反应、弹不出扫码」，
     而日志里一个字都没有。现在：元素逐个判空并如实报错 + 4 秒没进度就写清卡在哪。 */
  var wqLastEventAt = 0;
  /* ★★★ 3.16.13（反馈 2026-10-16）：看门狗**自愈**计数 —— 超时不再只写一行提示，
     而是**自动强制重启一趟出码**（原生 start() 已支持强制重启，见 WatchQrService.start）。
     最多自动重试 2 次，之后只提示，避免弱网下无脑循环打服务器。 */
  var wqWatchdogRetry = 0;
  function wqWatchdog() {
    var mark = Date.now();
    wqLastEventAt = mark;
    setTimeout(function () {
      if (wqLastEventAt !== mark) return;              // 期间来过事件 ⇒ 链路在动，不打扰
      var sh = $('sheetWatchQr');
      if (!sh || sh.hidden) return;                    // 弹层已关
      var box = $('wqQrBox');
      if (box && !box.hidden) return;                  // 已经出码了
      if (wqWatchdogRetry < 2) {
        wqWatchdogRetry++;
        wqLog('⚠ 4 秒内原生没回进度 → 自动强制重启出码（第 ' + wqWatchdogRetry + ' 次）');
        try { call('watchQrStart'); } catch (e) {}
        wqWatchdog();
        return;
      }
      wqLog('⚠ 4 秒内原生没回任何进度 —— 出码请求疑似卡住（弱网常见）。');
      var hn = $('wqHint');
      if (hn) { hn.className = 'hint err'; hn.textContent = '出码超时：检查手机网络后点「重新出码」再试'; }
    }, 4000);
  }
  function openWatchQr() {
    var _sh = $('sheetWatchQr');
    if (!_sh) { toast('界面异常：授权弹层缺失，请截图反馈', 'err'); return; }
    wqWatchdogRetry = 0;                               // ★ 3.16.13：每趟重新计数
    _sh.hidden = false;
    var _qb = $('wqQrBox'); if (_qb) _qb.hidden = true;
    var _sb = $('wqSub');   if (_sb) _sb.textContent = '正在准备…';
    var _hn = $('wqHint');
    if (_hn) { _hn.className = 'hint'; _hn.textContent = '二维码会自动换新，请勿使用旧截图。'; }
    wqLog('等待中…');
    try { call('watchQrCancel'); } catch (e) {}
    /* ★ 3.16.3：原生 start() 若发现上一趟流程还挂着，现在会**强制重启**（不再静默 return）。 */
    try { call('watchQrStart'); } catch (e) { wqLog('调起原生扫码失败：' + e); }
    wqWatchdog();
  }

  /* ★★★ 2026-10-11（用户要求「恢复扫码入口」）：扫码授权按钮绑定。
     ★★★ 3.16.13 修（反馈 2026-10-16「扫码不弹出：点扫码授权按钮，按钮变灰了，
        但是没有授权二维码出来」）—— **真因就在下面那条 if**：
       旧实现：本机已有授权会话（watchHasSession=1）→ 走 watchKeyRefresh **静默刷新**，
       **弹层根本不打开** —— 用户只看到按钮变灰（busy()），一张码都没出。
       而 watchKeyRefresh 是**原生异步桥**（scope.launch），JS 的 try/catch **抓不到**
       它的异步失败 ⇒ 刷新一挂，连一行提示都没有，只能杀进程恢复。
       扫过码的老用户 100% 踩这条死路 —— 这正是「部分用户扫码弹不出」的来源。
     ⇒ 现在：**点这颗按钮一律先出码**（按钮就叫「扫码授权钥匙」，点了就该有码）；
        有会话时**同时**后台静默刷新一次 —— 刷新成功才自动关弹层（老用户免再扫），
        刷新失败当没发生（用户手上始终有一张可扫的码），不再吞掉整条链路。 */
  $('btnKeySync').addEventListener('click', function () {
    busy(this, true);
    var self = this;
    var has = '0';
    try { has = call('watchHasSession') || '0'; } catch (e) {}
    openWatchQr();
    if (has === '1') {
      wqLog('本机有已授权记录，正在后台尝试免扫码刷新（失败也不影响手扫这张码）…');
      try { call('watchKeyRefresh'); } catch (e) { wqLog('免扫码刷新未调起：' + e); }
    }
    setTimeout(function () { busy(self, false); }, 3000);
  });
  /* ★ 2026-10-19（用户：「取消功能改为关闭，即使误触打开也只是关闭的功能」）：
     这里原来叫 watchQrCancel —— 点一下就 **掐断正在跑的授权流程**，
     而 H5 每次 openWatchQr 又会先 cancel 再 start，两条路一起制造了
     「云端已换 token、本地没落盘」的半截会话（之后就稳定 9001）。
     现在：**只关弹层，不动原生流程**。
       · 出码/轮询继续进行 → 用户真扫了码照样能授权成功（扫码后弹层会被自动重新打开）；
       · 弹层关闭后，用户随时可以再点「扫码授权钥匙」重新打开，看到的就是同一张码。
     真正的中止只留给原生侧自己（流程超时/6 轮失败），避免误触丢授权。 */
  $('btnWqClose').addEventListener('click', function () {
    $('sheetWatchQr').hidden = true;
    toast('已关闭');
  });
  $('btnWqRetry').addEventListener('click', function () { openWatchQr(); });
  /* ★★★ 3.15.13（用户 2026-10-09）：「去掉扫码授权这个按钮。包括出二维码的这个功能。」
     ⇒ 原 `#btnKeySync`（扫码授权钥匙）+ `#btnWqCancel` / `#btnWqRetry`（出码弹层两颗按钮）
       绑定一并删除；`openWatchQr()` 本身也已移除。
     ★★★ 3.15.40（用户 2026-10-10）：连「蓝牙直连 · 一键准备」这颗手动入口也删除 ——
       钥匙完全靠**登录 / 冷启动自动准备**（保存账号 force 备一次 + 冷启动按需补，见 BydLoginKeyFetch）。 */
  /* ★★★ 3.15.40（用户 2026-10-10）：「蓝牙直连 · 一键准备」按钮删除，其点击绑定一并移除。
     钥匙改为**登录后自动准备**（保存账号 force 备一次 + 冷启动按需补），无需手动入口。
     （原生 legacyPrepare 桥方法保留 —— [btnBleConn] 的点击里仍在静默调用它做一次兜底准备。） */

  /* ═══════════ ★★★ 2026-10-12（用户要求）：车机地址**自动选择**，不提供手动选择 ═══════════
     撤销 3.14.164 的「点圆环 → 扫描列出附近车机 → 用户点「选它」」入口。
     现在车机地址只由蓝牙钥匙自动带下来：
       · 走「登录直取」⇒ 云端返回的 bluetoothMacAddress（云端权威值）自动绑定；
       · 走「扫码授权」⇒ 扫码返回的车机地址自动绑定；
       · 两者都没有时，扫到车机并**握手验证通过**（密码学互证是本车）也会自动绑定
         —— 见原生 `BleScanService.autoLearn`。
     用户不再需要、也无法手动选车机。 */
  // ★ 3.14.6：日志功能已按用户要求整体移除（界面日志卡/导出/自动上传全删）

  function appendBleLog(msg) {
    var el = $('bleLog');
    if (!el) return;   // ★ 3.14.6：日志卡已移除，静默丢弃（调用方不用改）
    var t = new Date();
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    var line = p(t.getHours()) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds()) + '  ' + msg;
    if (el.textContent === '等待事件…' || el.textContent === '已清空') el.textContent = line;
    else el.textContent += '\n' + line;
    el.scrollTop = el.scrollHeight;
  }

  /* ═══════════ 行程（本地采样） ═══════════ */
  var TRIP_KEY = 'qinl_trips';
  var TRIP_MAX = 400;

  function loadTrips() {
    var a = json(localStorage.getItem(TRIP_KEY), []) || [];
    // ★ 2026-09-26 修复（用户报「每次刷新一下它就会把总里程整个重新加一遍」）：
    //   服务器偶发返回 mileage=0（车况没取到数时的占位值），下一次又回到真值，
    //   采样序列就变成 49833 → 0 → 49833 → …，列表里每相邻两条相减都得到
    //   「+49833」这种离谱增量，看起来就是每次刷新都把**总里程**当成一次新增里程。
    //   里程表的物理性质：① 只增不减；② 相邻采样（秒级/分钟级）不可能暴涨几百 km。
    //   这里在读取时统一清洗掉历史脏数据（早期版本没有这两道闸）。
    var out = [];
    for (var i = 0; i < a.length; i++) {
      var x = a[i] || {};
      var mi = Number(x.mi);
      if (!isFinite(mi) || mi <= 0) continue;          // 0 / 非法：占位值，丢
      if (out.length) {
        var d = mi - out[out.length - 1].mi;
        if (d < 0) continue;                            // 里程倒退：不合理，丢
        if (d > 200) continue;                          // 暴涨：占位值/异常，丢
        if (d < 0.5) continue;                          // 没变化：重复，丢
      }
      out.push({ t: x.t, mi: mi, lo: x.lo, fu: x.fu });
    }
    return out;
  }
  function saveTrips(a) { try { localStorage.setItem(TRIP_KEY, JSON.stringify(a.slice(-TRIP_MAX))); } catch (e) {} }

  function recordSample(b) {
    if (!b || b.mileage == null) return;
    var mi = Number(b.mileage);
    // ★ 2026-09-26：两道合理性闸（与 loadTrips 的清洗配套）。
    //   ① ≤0：那是「车况没取到数」时的占位值，绝不能当里程记进去；
    //   ② 与上一条相比倒退 / 暴涨：一律丢弃。
    //   否则服务器在 0 与真值之间跳变时，列表会反复算出「+49833」这种假增量。
    if (!isFinite(mi) || mi <= 0) return;
    var arr = loadTrips();
    var last = arr[arr.length - 1];
    if (last) {
      var d = mi - last.mi;
      if (d < 0.5) return;      // 没变化 / 倒退
      if (d > 200) return;      // 暴涨：占位值或异常数据
    }
    arr.push({ t: Math.floor(Date.now() / 1000), mi: mi, lo: b.battery, fu: b.fuel });
    saveTrips(arr);
    renderTrips();
  }

  function renderTrips() {
    var b = lastBrief || {};
    $('stMileage').textContent = fmtNum(b.mileage);
    /* ★★★ 3.15.40：纯电车隐藏「混动里程」卡片，并把统计行由 2 列改 3 列（#tripStats.ev）
       —— 隐藏后仍是一行摆满、对齐，不留空档。混动车照旧 4 格两行。 */
    var _pureEv = isPureEv(b);
    var _hevCard = $('stHevCard');
    if (_hevCard) _hevCard.style.display = _pureEv ? 'none' : '';
    var _tripStats = $('tripStats');
    if (_tripStats) _tripStats.classList.toggle('ev', _pureEv);
    $('stHev').textContent = fmtNum(b.hev_mileage);
    var ev = (b.mileage != null && b.hev_mileage != null) ? (Number(b.mileage) - Number(b.hev_mileage)) : null;
    $('stEv').textContent = ev != null ? fmtNum(ev) : '--';
    /* ★ 3.15.113：能耗是云端原样串（可能很长，如「(6.7度+2.6升)/百公里」）——
       超长值挂 .long 降字号，四张统计卡的视觉重量保持一致（用户报「文字大小不一样」）。 */
    var _cons = b.consumption || '--';
    var _ce = $('stConsume');
    if (_ce) { _ce.textContent = _cons; _ce.classList.toggle('long', String(_cons).length > 8); }

    var arr = loadTrips();
    /* ★★★ 今日累计（用户 2026-10-12 报「显示 0.0」）：
       旧算法（3.15.17）在「今天 0 点前最后一条」与「今天第一条」之间**夹逼取更靠近 0 点的那条**当基线。
       缺陷：当**今天只有一条采样**时，更靠近 0 点的往往正是「今天第一条」——而它同时就是「今天最后一条」
       ⇒ 相减恒为 0（图片实测：今天 08:11 明明有 +14.0，累计却显示 0.0）。
       改法：按跨度**线性插值**估算今天 0 点时刻的里程，再拿今天最后一次采样相减：
         0点里程 ≈ prevDay.mi + (firstToday.mi - prevDay.mi) × (0点 - prevDay.t) / (firstToday.t - prevDay.t)
       这样既不会漏算成 0，也不会把整段过夜里程全吞进来（比"二选一夹逼"更准）。
       云端不提供当日里程字段（mileage 就是 totalMileage），只能这样本地估。 */
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var t0 = Math.floor(today.getTime() / 1000);
    var iFirst = -1;
    for (var q = 0; q < arr.length; q++) { if (arr[q].t >= t0) { iFirst = q; break; } }
    var lastToday = iFirst >= 0 ? arr[arr.length - 1] : null;   // 今天最后一次采样
    var km = null;
    if (lastToday) {
      var prevDay = iFirst > 0 ? arr[iFirst - 1] : null;        // 今天 0 点之前的最后一次采样（跨日基线）
      var firstToday = arr[iFirst];                             // 今天第一次采样
      if (prevDay && firstToday.t > prevDay.t) {
        var frac = (t0 - prevDay.t) / (firstToday.t - prevDay.t);
        frac = Math.max(0, Math.min(1, frac));
        var baseMi = prevDay.mi + (firstToday.mi - prevDay.mi) * frac;
        km = lastToday.mi - baseMi;
      } else if (arr.length - iFirst >= 2) {
        km = lastToday.mi - firstToday.mi;                      // 今天有多条、但没有 0 点前的基线
      }
      // 其余情况（今天只采到一条、且没有任何跨日基线）⇒ km 保持 null ⇒ 无从估算
    }
    $('tripToday').textContent = (km != null && isFinite(km) && km > 0)
      ? km.toFixed(1)
      : (lastToday ? '0.0' : '--');

    /* ★ 1.78（用户：「本地采样记录仅保留今日累计**km，删除本地采样记录字样，清空按钮删除」）：
       明细列表（#tripList）、「本地采样记录」标题与「清空」按钮均已删除，
       卡片只剩「今日累计 X km」一行。采样本身照旧（tripToday 估算仍依赖 loadTrips 数据）。 */
  }

  /* ═══════════ 车辆能耗（★ 3.15.17 / #226） ═══════════
     数据源 = 云端 `/vehicleInfo/vehicle/getEnergyConsumption`
     （原生 BydLocal.energy → push onEnergy，见 WebBridge.energy）。
     · 官方 App 的「充电记录」是**充电地图 / 订单**体系（时间 / 地点 / 金额 / 充了多少度），
       不在本工程已验证的车云域内，公开资料也查不到端点 —— **不猜、不试**。
       这里给的是车云域里**确有其数据**的能耗：最近 50km 电耗/油耗、终身平均、7 天趋势。
     · 请求节奏：进「行程」页按需拉一次，成功后 10 分钟内不重复拉；要新的点「刷新」。
       **绝不进轮询** —— 这是新增的云端请求，别放大。
     · 字段名以云端原文为准（camelCase）；这里 camel/snake 两种都兼容取，
       万一云端换写法也只掉成 "--"，不抛异常。 */
  var enData = null, enAt = 0, enBusy = false;
  /* ★★★ 3.15.19（#226）：本机已确认该端点**不存在**（实测 HTTP 404）
     ⇒ 一旦知道就**不再请求、不再显示**（见下方 maybeLoadEnergy / onEnergy）。 */
  var enUnsupported = false;
  var EN_TTL = 10 * 60 * 1000;

  function enNum(o, camel, snake) {
    if (!o) return null;
    var v = (o[camel] !== undefined) ? o[camel] : o[snake];
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function enSub(d, camel, snake) { return (d && (d[camel] || d[snake])) || {}; }
  /* 有油量/油续航 ⇒ 按混动合并视图拉；否则纯电视图（两种视图返回的"腿"不同） */
  function enPowerType() {
    var b = lastBrief || {};
    return (enNum(b, 'fuel', 'fuel') > 0 || enNum(b, 'fuel_range', 'fuel_range') > 0) ? '2' : '0';
  }
  function maybeLoadEnergy(force) {
    /* ★★★ 3.15.19（#226）：端点已确认不存在 ⇒ **连桥都不调**（原生侧也早就停了，这里是省一次 IPC）。 */
    if (enUnsupported) return;
    if (enBusy) return;
    if (!force && enData && (Date.now() - enAt) < EN_TTL) { renderEnergy(); return; }
    enBusy = true;
    var h = $('enHint'); if (h) h.textContent = '正在查询…';
    call('energy', enPowerType());
  }
  /* ★ 3.15.19（#226）：整块「车辆能耗」默认隐藏（index.html 里 #secEnergy 带 display:none），
     只有**真拿到数据**才显示 —— 拿不到就当作没有这个功能，用户看不到任何报错。 */
  function showEnergy() { var e = $('secEnergy'); if (e) e.style.display = ''; }
  function renderEnergy() {
    var d = enData || {};
    var near = enSub(d, 'nearestEnergyConsumption', 'nearest_energy_consumption');
    var cum = enSub(d, 'cumulativeEnergyConsumption', 'cumulative_energy_consumption');
    var sg = enSub(d, 'selfGraph', 'self_graph');
    var arr = sg.energyConsumption || sg.energy_consumption || [];
    var uEv = near.evUnit || near.ev_unit || 'kWh/100km';
    var uOil = near.oilUnit || near.oil_unit || 'L/100km';

    var nev = enNum(near, 'avgEvConsumption', 'avg_ev_consumption');
    var noi = enNum(near, 'avgOilConsumption', 'avg_oil_consumption');
    var aev = enNum(cum, 'avgEvConsumption', 'avg_ev_consumption');
    var aoi = enNum(cum, 'avgOilConsumption', 'avg_oil_consumption');

    function put(id, v) { var e = $(id); if (e) e.textContent = v != null ? v.toFixed(1) : '--'; }
    put('enNearEv', nev); put('enNearOil', noi); put('enAvgEv', aev); put('enAvgOil', aoi);

    var list = $('enTrend');
    if (list) {
      if (!arr || !arr.length) {
        list.innerHTML = '<span class="empty">暂无趋势数据</span>';
      } else {
        var mx = 1;
        for (var i = 0; i < arr.length; i++) { var v = Number(arr[i]); if (isFinite(v) && v > mx) mx = v; }
        var html = '';
        for (var j = 0; j < arr.length; j++) {
          var vv = Number(arr[j]); if (!isFinite(vv)) vv = 0;
          var hh = Math.max(2, Math.round(vv / mx * 46));
          html += '<span class="en-bar" title="' + arr[j] + '"><i style="height:' + hh + 'px"></i><b>'
            + vv.toFixed(1) + '</b></span>';
        }
        list.innerHTML = html;
      }
    }
    var hint = $('enHint');
    if (hint) {
      var oilShown = (noi != null || aoi != null);
      hint.textContent = '电耗单位 ' + uEv + (oilShown ? ' · 油耗单位 ' + uOil : '')
        + ' · 更新于 ' + fmtTimeSec(Math.floor(Date.now() / 1000));
    }
  }

  $('btnEnRefresh').addEventListener('click', function () { maybeLoadEnergy(true); });


  /* ═══════════ 设置 ═══════════ */
  /* ★★★ 3.15.36（用户 2026-10-10）：「云端功能默认全部禁止…禁止 = 不参加任何耗电活动」。
     云端车况的 5 秒静默轮询 = 一条常驻定时器。**未配置比亚迪账号时一律不注册**：
       · 登录态来源 = config().byd_user（本机加密读，零网络）；
       · 登录成功（onSync）/ 退登 / 进账户页 → loadConfig() 都会再调本函数同步启停。 */
  var cloudPollTimer = null;
  function syncCloudPoll(on) {
    if (on) {
      if (cloudPollTimer) return;
      cloudPollTimer = setInterval(function () {
        var p = document.querySelector('.nav-item.active');
        if (p && p.dataset.page === 'home') refreshStatus(true, false);   // 静默轮询吃本地缓存
      }, 5000);
    } else if (cloudPollTimer) {
      clearInterval(cloudPollTimer);
      cloudPollTimer = null;
    }
  }

  /* ★★★ 3.15.83（用户 2026-10-11「为什么这个上面不显示版本号和历史更新日志」）：
     把「关于」版本号 + 「更新日志」渲染**独立成本函数**。
     原实现只写在 loadConfig() 里，而 loadConfig() 仅挂在「账户」页切换分支
     （见下方 showPage 的 id==='account'）；但这两张卡是放在「设置」页
     ⇒ 冷启动后直接点右上角 ⚙️ 进设置页时，loadConfig() 从没跑过，
        版本/当前版本/日志正文一直是 HTML 里的占位符 '--'。
     现改为：账户页、设置页两个分支都调本函数 ⇒ 填充与页面归属解耦。
     （原封不动搬过来，只加 $() 空值保护，逻辑与 3.15.61 一致。） */
  function renderAboutChangelog() {
    var v = json(call('version'), {}) || {};
    /* ★★★ 2026-10-17（用户：「设置界面的版本号不显示，补充为 1.0(1.0)」）：
       原来只读 v.name / v.code，而原生旧实现回的是 versionName / versionCode
       ⇒ 界面恒显示 `-- (--)`。现在两套字段名都认（name|versionName、code|versionCode），
       显示格式按用户要求写成 `1.0(1.0)`（括号前不留空格）。 */
    var vName = v.name || v.versionName || '--';
    var vCode = (v.code != null) ? v.code : (v.versionCode != null ? v.versionCode : '--');
    /* 括号里的版本号按用户要求显示成一位小数（1 ⇒ 1.0 ⇒ 界面「1.0(1.0)」）。 */
    var vCodeDisp = (/^\d+(\.\d+)?$/.test(String(vCode))) ? Number(vCode).toFixed(1) : String(vCode);
    /* ★ 2026-10-24（用户：「设置中的版本更新为V1.60」）：显示格式改为「V + 版本名」
       （如 V1.60），不再带括号版本码 —— 版本码仍由原生桥如实上报（更新检查等内部逻辑用）。 */
    var _av = $('abVersion');
    if (_av) _av.textContent = 'V' + vName;
    /* ★ 2026-10-19（用户：「把tab栏最下方的版本号删除」）：底部 #appVer 常驻行已从
       index.html 移除，这里不再回填。版本号只在设置→关于（#abVersion）出现。 */
    /* ★ 2026-10-19（用户：「更新日志也去除掉」）：这里原来负责渲染设置页「更新日志」卡
       （#chgVer / #chgBody + 每版下面的「⬇ 下载」按钮）。卡片与 APP_CHANGELOG/APK_VERS
       一起删除，本函数只剩「填版本号」这一件事（关于卡 + 底部常驻版本行同源同值）。 */
  }

  function loadConfig() {
    var c = json(call('config'), {}) || {};
    // ★★★ 2026-09-29 本地化：服务器四项（host/port/key/master）已从界面彻底移除 ——
    //   App 直连比亚迪云，不再有中间那台机器。这里只回填真正还在用的字段。
    // ★★★ 2026-10-17：小爱卡片（巴法云 UID）已删除 ⇒ 这里不再回填 cfBemfa。
    // ★ 3.12.3 修：比亚迪账号/密码/控制 PIN 此前只在界面上摆着、没有回显与保存
    //   （loadConfig/saveConfig 都漏了 byd_* 三个字段），导致「没地方登录比亚迪账户」。
    $('cfUser').value = c.byd_user || '';
    $('cfPass').value = c.byd_pass || '';
    $('cfPin').value = c.byd_pin || '';
    // ★★★ 2026-10-12（用户要求）：回显「登录时获取蓝牙钥匙」勾选态（缺省 / 空 = 勾选）。
    if ($('cfGetKey')) $('cfGetKey').checked = (c.login_get_key !== '0');
    /* ★★★ 3.14.190（2026-10-08 深夜）：**撤销 3.14.189 的「账号一改就清空 PIN 框」**。
       为什么撤（同机对照定位）：之前 `code=780` 的根因是云端保存的控制 PIN 为空，
       不是会话过期，也不是身份档问题。
       而 PIN 为什么会变空：189 这段监听会在用户**任何一次**改动账号框时**静默清空 PIN 框**，
       用户没注意就点了保存 ⇒ 云端 PIN 被写空 ⇒ 780。
       ⇒ 现在改为**完全不动用户的输入**：换账号后 PIN 该不该改，让云端在 verify 时说了算
       （填错时云端会返回错误码，界面原样显示，用户自然知道要换）。
       原生侧（WebBridge.saveConfig）那条「换账号这一轮 + 提交值与库中一模一样 ⇒ 丢弃」**保留** ——
       它条件严格、会打日志，而且**不会碰用户正在输入的新值**。 */
    // ★ 3.14.72：车辆 VIN 输入框已删除 —— 登录后云端自动下发，界面不再回显/保存。
    // ★★★ 3.14.177：「运行日志」卡片整体删除 ⇒ 这里的 log_host / log_port 回填
    //   与「日志上传」状态行（kvLogUp）一并删除。**后台自动上传链路完全不受影响**：
    //   上传地址由原生 LogUploader 内置，不再需要用户在界面填。
    // ★★★ 3.14.179：原「老钥匙手机号」输入框回显已删（界面入口取消）。
    //   `c.ble_phone` 仍由原生侧保存并在 uid 候选链中使用。
    // 云直连有没有会话（★ 2026-10-17：小爱语音 MQTT 那行随小爱卡片一起删除）
    setKV('cfgCloud', c.cloud_on === '1' ? '已登录' : '未登录（填好后保存即会自动登录）',
      c.cloud_on === '1' ? 'ok' : 'warn');
    // ★ 3.15.111：钥匙授权角标按扫码会话还原（冷启动不记住「已授权」会让用户以为授权丢了）
    // ★★★ 2026-10-24（用户「账户还是显示扫码即用」）：**真因 = c.watch_on 是死键** ——
    //   原生侧随「零扫码同步」入口删除后（3.15.13 时代）就再没人下发 watch_on，
    //   这里的还原判断永远为 false ⇒ 冷启动角标永远回退「扫码即用」。
    //   改用活着的桥 watchHasSession()（= key_token 在档，即已授权）。
    try {
      var ka = $('tagKeyAuth');
      if (ka) {
        var hasSess = '0';
        try { hasSess = AndroidBridge.watchHasSession() || '0'; } catch (e2) {}
        ka.textContent = (hasSess === '1') ? '已授权' : '扫码即用';
      }
    } catch (e) {}
    // ★ 3.14.101：控车队列（用户「延迟高」时要看得见"在等前面几条"）
    var qw = parseInt(c.queue_wait || '0', 10) || 0;
    setKV('cfgQueue', qw > 0 ? ('排队中 ' + qw + ' 条 —— 正在按顺序下发') : '空闲',
      qw > 0 ? 'warn' : 'ok');
    renderAboutChangelog();
    // ★ 3.15.31：账户页那颗按钮按登录态切「保存账户并测试 / 退出登录」
    try { setAcctBtn(c.cloud_on === '1'); } catch (e) {}
    // ★★★ 3.15.36：按登录态同步云端轮询定时器（未配置比亚迪账号 → 停；已配置 → 起）
    //   ★ 2026-10-24：c.watch_on 死键（见上）→ 同样改用 watchHasSession() 实判。
    try {
      var hasSess2 = '0';
      try { hasSess2 = AndroidBridge.watchHasSession() || '0'; } catch (e3) {}
      syncCloudPoll(!!((c.byd_user || '').trim()) || hasSess2 === '1');
    } catch (e) {}
    var saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
    applyTheme(saved || 'system');
  }


  /* ★★★ 3.15.31（用户 2026-10-10）：「取消登录这个按钮。『保存账户并测试』这个按钮
     点完确认登录完成之后，把它显示成退出登录不就好了吗？」——
     账户卡只留**一颗** #btnSaveCfg，按登录态切换职责（并排的 #btnLogout 已删除）：
       · 未登录 → 「保存账户并测试」：保存凭据 + 直连比亚迪云自检；
       · 已登录 → 「退出登录」    ：清账号凭据（**蓝牙钥匙保留**，退出后照样蓝牙控车）。
     判据 = 原生 loadConfig 回填的 cloud_on（'1' = 有云会话 = 已登录）。 */
  function setAcctBtn(loggedIn) {
    var el = $('btnSaveCfg');
    if (!el) return;
    el.dataset.logged = loggedIn ? '1' : '0';
    el.textContent = loggedIn ? '退出登录' : '保存账户并测试';
    el.classList.toggle('btn-logout', !!loggedIn);
  }
  function acctLoggedIn() {
    var el = $('btnSaveCfg');
    return !!(el && el.dataset.logged === '1');
  }

  /* ★★★ 2026-10-11（用户规格）：「登录」四步可视化 ——
     ① 登录（账号/密码/控制密码）② 账户身份（主/授权）③ 车辆 VIN ④ 蓝牙钥匙。
     每步由原生 onLoginStep 推来（index/ok/msg），这里逐条点亮；四步全绿后
     原生 loginFlow 会把 cloud_on 置 1，按钮随之切「退出登录」。 */
  var loginStepsData = {};
  var LOGIN_STEP_NAMES = { 1: '登录', 2: '账户身份', 3: '车辆 VIN', 4: '蓝牙钥匙' };
  function renderLoginStepsAll() {
    var box = $('loginSteps'); if (!box) return;
    box.style.display = '';
    var html = '';
    for (var i = 1; i <= 4; i++) {
      var s = loginStepsData[i];
      var mark = !s ? '○' : (s.ok ? '✓' : '✗');
      var cls = !s ? '' : (s.ok ? ' ok' : ' err');
      var body = s ? (s.msg ? '：' + maskPlate(s.msg) : '') : '（等待中）';
      html += '<div class="hint' + cls + '" style="margin:2px 0">' +
        mark + ' ' + i + '. ' + LOGIN_STEP_NAMES[i] + body + '</div>';
    }
    box.innerHTML = html;
  }

  $('btnSaveCfg').addEventListener('click', function () {
    var btn = this, hint = $('cfgHint');
    /* ── 已登录 → 退出登录（只清账号凭据，不动蓝牙钥匙）── */
    if (acctLoggedIn()) {
      var lr = json(call('logoutAccount'), {}) || {};
      if (lr.ok === false) { toast(lr.msg || '退出失败', 'err'); return; }
      ['cfUser', 'cfPass', 'cfPin'].forEach(function (id) {
        var el = $(id); if (el) el.value = '';
      });
      if (hint) { hint.className = 'hint'; hint.textContent = lr.msg || '已退出登录（蓝牙钥匙已保留）'; }
      toast(lr.msg || '已退出登录（蓝牙钥匙已保留）', 'ok');
      setAcctBtn(false);
      try { loadConfig(); } catch (e) {}
      try { loadBle(); } catch (e) {}
      return;
    }
    /* ── 未登录 → 保存账户 + 走「四步登录」（登录 / 账户身份 / VIN / 蓝牙钥匙）── */
    busy(btn, true);
    hint.className = 'hint';
    hint.textContent = '正在保存账户…';
    var r = json(call('saveConfig', JSON.stringify({
      // ★ 2026-10-17：bemfa（巴法云 UID）随小爱卡片删除，不再提交；
      //   原生 Preferences 启动时仍会清掉历史遗留的 bemfa_uid 键。
      // ★ 3.12.3 修：补上比亚迪凭据的保存（原生侧 saveConfig 已支持 byd_user/byd_pass/byd_pin，
      //   落盘前由 CredentialManager 做 AES 加密，绝不写明文）。
      byd_user: $('cfUser').value.trim(),
      byd_pass: $('cfPass').value.trim(),
      byd_pin: $('cfPin').value.trim(),
      // ★★★ 2026-10-12（用户要求）：登录时是否自动获取蓝牙钥匙（'1' 勾选 / '0' 取消）。
      //   原生据此决定四步登录第④步是否取钥匙、以及冷启动是否自动补取。
      get_key: ($('cfGetKey') && $('cfGetKey').checked) ? '1' : '0'
    })), {}) || {};
    if (r.ok === false) {
      hint.className = 'hint err'; hint.textContent = r.msg || '保存失败';
      busy(btn, false); return;
    }
    hint.className = 'hint';
    hint.textContent = '账户已保存，正在登录（四步）…';
    loginStepsData = {};
    renderLoginStepsAll();
    call('loginFlow');
  });

  /* ★★★ 3.14.184：控制 PIN 的「显示 / 隐藏」眼睛。
     密码框默认看不到内容 —— PIN 填错时用户毫无察觉（尤其"全角数字"这类看着一模一样的输入）。
     点一下切明文，让他自己核对一遍再保存。纯显示层，不参与任何提交逻辑。 */
  /* ★★★ 3.15.34（用户 2026-10-10）：「比亚迪登录密码也增加小眼睛」——
     把 3.14.184 给控制 PIN 做的这套控件抽成 bindEye()，密码框一并复用。 */
  var bindEye = function (eyeId, pwdId) {
    var eye = $(eyeId), box = $(pwdId);
    if (!eye || !box) return;
    eye.addEventListener('click', function () {
      var show = box.type === 'password';
      box.type = show ? 'text' : 'password';
      eye.classList.toggle('on', show);
      haptic('light');
    });
  };
  bindEye('cfPinEye', 'cfPin');
  bindEye('cfPassEye', 'cfPass');

  /* ★★★ 2026-10-17（用户：「账户tab中小爱卡片及巴法云的相关功能删除」）：
     原「巴法云 UID 失焦即自动保存」的 change 监听**整段删除** —— 输入框 #cfBemfa
     与小爱卡片一起从 HTML 移除，留着 `$('cfBemfa').addEventListener` 会在脚本启动时
     抛 TypeError，把后面所有绑定（含设置页保活 / 关于）全打断。 */

  /* ★★★ 3.14.177（用户 2026-10-08：「诊断 车况获取不到点他 这个按钮取消，相关代码已删除。
     只记录日志供上传」）：诊断按钮（#btnDiag）与它的整段 handler **删除**；
     配套的 `window.Q.onDiag` 结果回填（原来写 #logBox）**同步删除** ——
     HTML 里 btnDiag / logBox 都没了，这里若还 `$('btnDiag').addEventListener` 会
     在脚本启动时抛 TypeError，把后面所有绑定全打断（本次改动最容易踩的坑）。 */


  /* ═══════════ 小爱卡片（巴法云建卡 / 删卡）—— 已整体删除 ═══════════
     ★★★ 2026-10-17（用户：「账户tab中小爱卡片及巴法云的相关功能删除」）：
     小爱语音走的是巴法云 MQTT（建卡 / 删卡 / 状态刷新），鸿蒙版没有这条通道，
     整套 UI + 桥调用（cardsTable / cardsEnable / cardsDisable / cardsRefresh /
     cardsSaveSel）连同原生假桩一并删除。历史更新日志里的条目保留，那是版本记录。 */

  /* ★★★ 3.14.177（用户 2026-10-08：「运行日志，前台的卡片全部去掉。用户基本用不到这种。
     保留后台记录和自动上传」）：原「运行日志」卡片里的四个按钮 —— 读取（#btnLogRead）、
     复制全部（#btnLogCopy）、上传日志（#btnLogUp）、清空（#btnLogClear）——
     及其 handler **整段删除**（元素已从 HTML 移除，留着必抛 TypeError）。

     ⚠ 只删**前台入口**，后端能力一个不少（原生 WebBridge 的 logs / logUploadNow /
       clearLogs 三个接口原样保留，随时可再挂入口）：
         · AppLog 照常记录 + 落盘（保留 7 天）；
         · LogUploader 照常自动上传（启动 90 秒后首次、之后每天一次、当天首次解锁失败提前触发）；
         · 上传前照常在服务端 sanitize（手机号 / VIN 打码）。 */


  function loadKeepAlive() {
    /* ★★★ 3.14.197（用户 2026-10-09 二次澄清：「**我们不是去检测权限有没有给到，
       还是检测我们 APP 是否在后台运行**，如果不能就让用户自己去做后台保活」）：
       **后台运行**是保活卡的第一行 —— 判据是原生那份「我们自己的运行事实」
       （服务 24 小时内被系统重建了几次），**不是**查权限、也不是查系统设置；
       与通知栏那行「后台：…」读的是同一个函数（KeepAliveHelper.runtime）。 */
    var rt = json(call('runtimeState'), {}) || {};
    var rOk = rt.stable !== false;
    var rN = Number(rt.launches) || 0;
    setKV('keepRuntime',
      rOk ? ('已连续运行 ' + (rt.uptimeText || '—')) : ('今日被清理 ' + rN + ' 次'),
      rOk ? 'ok' : 'danger');
    // 「去修保活」只在判定没保住时出现 —— 平时别多堆一枚按钮。
    if ($('btnKeepFix')) $('btnKeepFix').style.display = rOk ? 'none' : '';
    /* ★ 2026-10-20（用户：「电池优化白名单显示未加入，分析原因」）：
       根因是照搬安卓判据 —— 原生 batteryIgnored() 恒回 {"ok":true,"ignored":false}，
       而旧代码拿整串 JSON 跟 '1' 比较 ⇒ **永远显示「未加入」**。
       且鸿蒙**没有** Android 的电池优化白名单机制（后台存活靠长时任务，系统自动管理）。
       现在：解析 JSON + 鸿蒙平台显示「无需设置」。 */
    var _batRaw = call('batteryIgnored');
    var _batObj = json(_batRaw, {}) || {};
    if (_batObj.harmony === true) {
      setKV('keepBattery', '系统自动管理', 'ok');
    } else {
      var bat = _batObj.ignored === true;
      setKV('keepBattery', bat ? '已加入白名单' : '未加入（后台可能被杀）', bat ? 'ok' : 'warn');
    }
    /* ★ 2026-10-17 修：原生 hasBlePerm 回的是 JSON `{"ok":true,"granted":true}`，
       旧代码拿它跟字符串 '1' 比 ⇒ 永远「未授权」（权限明明给了也显示没给）。
       两种形态都认，兼容历史。 */
    var _hpRaw = call('hasBlePerm');
    var _hpObj = json(_hpRaw, {}) || {};
    var perm = (_hpObj && _hpObj.granted === true) || String(_hpRaw) === '1';
    setKV('keepPerm', perm ? '已授权' : '未授权', perm ? 'ok' : 'danger');
    /* ★★★ 3.14.196（用户 2026-10-09：「**息屏状态下的解锁和锁车都要在通知栏里面显示。
       可以在 APP 里面让用户授予权限。**」+「**运动检测要灵敏**」）：
       新增两行读数 —— 缺「通知权限」⇒ 息屏/锁屏看不到解锁锁车结果；
       缺「运动识别」⇒ 不再用计步器判运动，改**常驻扫描**（走近车必扫、更稳，略费电）。
       读数 + 下面的按钮 = 用户能自己补授的唯一入口（启动时那一次弹框被拒之后就没了）。 */
    var ps = json(call('permState'), {}) || {};
    var nOk = ps.postNotif !== false;
    setKV('keepNotif', nOk ? '已授权' : '未授权', nOk ? 'ok' : 'danger');
    // ★ 2026-10-25（保活加固）：通知权限未开 → 显示醒目引导行（点按补授）。
    var nf = $('keepNotifFix');
    if (nf) nf.style.display = nOk ? 'none' : '';
    // ★★★ 3.14.125（方案二瘦身）：删除「双进程守护」（guardAlive）与「无障碍保活」（accAlive）
    //   两行状态与 btnAcc 按钮 —— GuardService / KeepAliveAccessibilityService 已整体移除，
    //   保活只保留 CDM（配套设备唤醒）+ 托管扫描 + 开机自启。

    /* ★ 2026-10-20（用户：「将设置中的开机自启行删除」）：原 keepAutoStart 读数 +
       autoStartSteps 步骤框整段删除 —— 鸿蒙不给第三方自启，读数与步骤都没有意义。 */

    /* ★ 2026-10-25（用户：「删除保活体检」）：原保活体检行（机型 / 蓝牙服务启动次数 /
       最近拉起时间与原因）回填代码删除 —— 暂不用，#keepReport 节点已隐藏。
       原生 keepAliveReport 桥保留（无 H5 入口，不再消耗展示成本）。 */

    /* ★ 2026-10-26：邻近判定三项回显（与保活卡同一次刷新，进设置页即拉到最新值）。 */
    loadProxTune();
  }

  /* 邻近判定参数回显：只覆盖**不在输入焦点**的框，避免打断用户正在敲的字
     （blur 提交后也会调本函数，那时焦点已离开，照常回写）。 */
  function loadProxTune() {
    var pt = json(call('proxTune'), {}) || {};
    var put = function (id, val) {
      var el = $(id);
      if (el && document.activeElement !== el) el.value = String(val);
    };
    put('inpNearN', pt.nearN != null ? pt.nearN : 5);
    put('inpFarN', pt.farN != null ? pt.farN : 3);
    put('inpWinHits', pt.winHits != null ? pt.winHits : 15);
    var th = $('proxThreshold');
    if (th && pt.enter != null && pt.exit != null) {
      th.textContent = pt.enter + ' / ' + pt.exit + ' dBm';
    }
  }
  /* ★ 2026-10-20（用户：「将打开启动管理删除，将申请电池白名单删除」）：
     原 openAppDetails 帮手函数与 #btnBattery / #btnOpenAutoStart 两枚按钮的绑定
     随 HTML 元素一并删除（原生 openAppDetails 桥保留，不再有 H5 入口）。 */
  /* ★ 2026-10-25（用户）：#btnPerm「申请蓝牙权限」与 #btnNotifPerm「通知权限」两枚补授按钮
     随保活卡精简删除（权限声明仍在，首次使用自动弹框；蓝牙卡排障的「授予蓝牙权限」兜底）。 */
  // ★★★ 3.14.197：App 内的「去修保活」—— 跳到最该先修的那一项的系统设置页
  //   （与通知栏「去设置保活」同一个原生函数，落点必然一致）。
  if ($('btnKeepFix')) $('btnKeepFix').addEventListener('click', function () { call('openKeepAliveFix'); setTimeout(loadKeepAlive, 1500); });
  // ★ 2026-10-25（保活加固）：通知权限引导行点按补授。
  var _nf = $('keepNotifFix');
  if (_nf) _nf.addEventListener('click', function () {
    toast('请在系统弹窗里允许「通知」权限');
    call('requestPerm', 'notif');
    setTimeout(loadKeepAlive, 1500);
  });

  /* ★★★ 3.14.177（用户：「外观选项这个卡片去掉。因为在 APP 上面的标签页是可以控制的」）：
     设置页那组三选一 chips（#chipTheme）已从 HTML 删除，这里对它的点击绑定一并删除。
     主题切换唯一入口 = 下面这颗顶栏 🌙（#btnTheme）。 */

  // ★ 3.12.3 修：顶栏「夜晚模式」图标此前没有 click 监听（点了没反应），
  //   现在点一下按 跟随系统 → 深色 → 浅色 循环切换。
  $('btnTheme').addEventListener('click', function () {
    /* ★ 2.04-L：快切仍然只在这三档里循环（定时模式由设置页管，不在快切里绕） */
    var cur = themeMode();
    var next = (cur === 'system') ? 'dark' : (cur === 'dark' ? 'light' : 'system');
    applyTheme(next);
    toast(next === 'system' ? '主题：跟随系统' : (next === 'dark' ? '主题：深色' : '主题：浅色'));
  });

  /* ═══════ 2.04-L：设置页「主题外观」交互 ═══════ */
  (function bindThemeCard() {
    var wrap = $('chipThemeMode');
    if (wrap) {
      $$('.chip', wrap).forEach(function (c) {
        c.addEventListener('click', function () {
          applyTheme(c.getAttribute('data-mode'));
          syncThemeUi(effectiveTheme());
          haptic && haptic('light');
        });
      });
    }
    var dp = $('palGridDark');
    if (dp) {
      $$('.pal', dp).forEach(function (c) {
        c.addEventListener('click', function () {
          lsSet(THEME_DARK_PAL_KEY, c.getAttribute('data-pal'));
          haptic && haptic('light');
          /* 点深色色板时如果当前是浅色，直接切深色 —— 否则点了"没反应" */
          if (effectiveTheme() !== 'dark' && themeMode() !== 'auto') applyTheme('dark');
          else renderTheme();
          toast('深色主题：' + palName(c.getAttribute('data-pal'), 'dark'), 'ok');
        });
      });
    }
    var lp = $('palGridLight');
    if (lp) {
      $$('.pal', lp).forEach(function (c) {
        c.addEventListener('click', function () {
          lsSet(THEME_LIGHT_PAL_KEY, c.getAttribute('data-pal'));
          haptic && haptic('light');
          if (effectiveTheme() !== 'light' && themeMode() !== 'auto') applyTheme('light');
          else renderTheme();
          toast('浅色主题：' + palName(c.getAttribute('data-pal'), 'light'), 'ok');
        });
      });
    }
    function saveAuto() {
      var a = $('inpThemeDarkStart'), b = $('inpThemeDarkEnd');
      if (!a || !b) return;
      var start = a.value || THEME_DEFAULT_AUTO.start;
      var end = b.value || THEME_DEFAULT_AUTO.end;
      lsSet(THEME_AUTO_KEY, JSON.stringify({ start: start, end: end }));
      renderTheme();
      toast('深色时段：' + start + ' → ' + end, 'ok');
    }
    var a = $('inpThemeDarkStart'), b = $('inpThemeDarkEnd');
    if (a) a.addEventListener('change', saveAuto);
    if (b) b.addEventListener('change', saveAuto);
  })();

  startThemeTicker();   /* 定时模式下每 30 秒校准一次 */
  renderTheme();        /* 首屏按持久化设置落定 */

  /* ★ 2026-10-09 废弃清理：原「双闪测试」的 refreshHazProbe() 及其「刷新」按钮绑定
     （3.15.0 临时物，过测即撤）已删除。
     结论留档：双闪状态全链路不可得 —— 云端 hazardLightStatus 恒为 0，
     蓝牙 3d00 帧开双闪前后逐字节相同。 */

  /* ★★★ 3.15.28（用户 2026-10-10）：「去掉使用教程」。原「使用教程」入口按钮 + 弹层
     （#btnTutorial / #sheetTutorial / #tutClose）已整体删除，这里不再有对应绑定。 */

  /* ★★★ 3.14.177（用户：「关于作者这个标签页设置成一个按钮。点击关于作者之后再弹出
     下面整个一长串的这些文字」）：原来那几段长文直接摊在「关于」卡片里，占掉整整一屏；
     现在收进弹层（#sheetAbout），卡片里只留一枚「关于作者」按钮，想看再点。 */
  /* ★★★ 3.15.5（用户 2026-10-09）：「关于作者这个按钮长按可以立马上传日志。隐藏式上传。」
     —— 隐藏入口：**长按「关于作者」3 秒** ⇒ 立刻手动上传一次运行日志（原生 `logUploadNow`，
     与自动上传走同一条通道，只是把时机交给用户）。普通点按照旧打开弹层；长按触发过就**吞掉**
     紧随其后的那次 click，免得"想传日志却弹了个窗"。
     用 pointer 事件：按住不动满 3s 才算；手指移动超过 12px（其实是想滚页面）立即取消。 */
  var aboutLongFired = false;
  (function () {
    var HOLD_MS = 3000, SLOP = 12;
    var el = $('btnAboutAuthor');
    if (!el) return;
    var timer = null, sx = 0, sy = 0;
    function cancelHold() { if (timer) { clearTimeout(timer); timer = null; } }
    el.addEventListener('pointerdown', function (e) {
      aboutLongFired = false; sx = e.clientX; sy = e.clientY;
      cancelHold();
      timer = setTimeout(function () {
        timer = null; aboutLongFired = true;
        haptic('light');
        call('logUploadNow');
        toast('日志已上传（作者端可查）', 'ok');
      }, HOLD_MS);
    });
    el.addEventListener('pointermove', function (e) {
      if (!timer) return;
      if (Math.abs(e.clientX - sx) > SLOP || Math.abs(e.clientY - sy) > SLOP) cancelHold();
    });
    el.addEventListener('pointerup', cancelHold);
    el.addEventListener('pointercancel', cancelHold);
    el.addEventListener('pointerleave', cancelHold);
  })();
  $('btnAboutAuthor').addEventListener('click', function () {
    if (aboutLongFired) { aboutLongFired = false; return; }   // 长按已处理 ⇒ 这次 click 是余波，不弹层
    haptic('light');
    $('sheetAbout').hidden = false;
  });
  $('aboutClose').addEventListener('click', function () { $('sheetAbout').hidden = true; });

  /* ★ 2026-10-19（用户：「删除设置中的检查更新功能」）：
     原「🔄 检查更新」按钮的点击绑定已删除。**必须一起删** —— 按钮从 HTML 移除后
     `$('btnCheckUpdate')` 返回 null，再 addEventListener 会抛 TypeError，
     把同一段初始化里后面的绑定全部带崩（下拉刷新、滑页都会失效）。 */

  /* 「稍后再说」—— 记下版本号，之后**不再自动弹**（非强制） */
  $('btnUpdLater').addEventListener('click', function () {
    $('sheetUpdate').hidden = true;
    if (updState && updState.versionCode) call('ignoreUpdate', String(updState.versionCode));
    toast('好的，不再自动提醒这一版');
  });

  /* 「立即更新」—— 交给系统浏览器打开下载页：**不加任何权限、不做静默安装** */
  $('btnUpdGo').addEventListener('click', function () {
    if (!updState) return;
    var u = (updState.apkUrl || '').trim();
    if (!u) { toast('作者还没给下载地址，请到群里找作者要安装包', 'warn'); return; }
    haptic('light');
    call('openUpdateUrl', u);
    $('sheetUpdate').hidden = true;
    toast('已打开下载页；装完覆盖安装即可（同一签名，数据不会丢）');
  });

  // ★★★ 3.15.90：历史版本回退入口已并入「更新日志」列表（每条日志下附「⬇ 下载」按钮，
  //   见 renderAboutChangelog 与 initChgDl 委托），这里原来的 btnRollback184 独立入口一并移除。

  // ★ 3.14.6：导出日志按钮已随日志功能一并移除

  /* ★★★ 3.14.177（用户：「右上角的刷新按钮取消。因为我们采用的是下拉刷新和自动刷新，
     没必要要它了」）：顶栏刷新按钮的点击绑定删除（按钮已从 HTML 移除）。
     主动刷新仍有三条路径：下拉 90px、控车执行完 2.5 秒、保存配置后。 */

  /* 下拉刷新
     ★ 3.14.23：加了左右滑动切页之后，这里必须**排除横向手势**，
     否则一个斜着往下的横滑会被当成「下拉 90px」→ 误触发刷新。 */
  (function () {
    var startY = 0, startX = 0, pulling = false, content = $('content');
    content.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { pulling = false; return; }
      startX = e.touches[0].clientX;
      if (content.scrollTop <= 0) { startY = e.touches[0].clientY; pulling = true; }
      else pulling = false;
    }, { passive: true });
    content.addEventListener('touchmove', function (e) {
      if (!pulling) return;
      var dx = Math.abs(e.touches[0].clientX - startX);
      var dy = e.touches[0].clientY - startY;
      if (dx > 12 && dx > Math.abs(dy)) { pulling = false; return; }   // 横向手势 → 交给滑页逻辑
      if (dy > 90) { pulling = false; refreshStatus(false, true); toast('正在从比亚迪云取最新车况…'); }
    }, { passive: true });
    content.addEventListener('touchend', function () { pulling = false; }, { passive: true });
  })();

  /* ★★★ 3.14.155：更新检查的界面状态
     updState = 最近一次检查结果（更新弹层的「稍后 / 立即更新」都要用它）。
     ★ 2026-10-19：手动入口已删（用户要求），`updManual` 标志一并去掉 ——
       现在只剩「有新版才弹层、没新版静默」这一条路径。 */
  var updState = null;

  /* ═══════════ 原生 → JS 回调 ═══════════ */
  window.Q = {
    /* ★ 1.86（被杀后台排查·方案A）：通知授权状态推送。
       blocked=true → 顶栏下方常驻引导条（自愈通知链依赖授权）；false → 撤条。 */
    onNotifyPerm: function (s) {
      var r = json(s, {}) || {};
      var b = $('permBanner');
      if (!b) return;
      b.style.display = r.blocked ? 'flex' : 'none';
      try { console.log('[push] onNotifyPerm blocked=' + r.blocked); } catch (_e) {}
    },
    /* ★ 2026-10-17 真机修复：原生 config() 首帧同步回 {ok:true}（取数是异步的），
       真实配置经本回调回填。以前 H5 从未实现 onConfig → byd_user 永远为空
       → 云轮询永不启动 → 主界面车况空白。 */
    onConfig: function (s) {
      try { console.log('[push] onConfig len=' + String(s).length); } catch (_e) {}
      var cfg = json(s, {}) || {};
      window.Q._cfg = cfg;
      if (String(cfg.byd_user || '').trim() && !window.Q._cloudLateStarted) {
        window.Q._cloudLateStarted = true;
        if (!cloudPollTimer) {
          toast('正在连接比亚迪云…');
          refreshStatus(false, true);
          syncCloudPoll(true);
        }
      }
    },
    /* ★ 2026-12-13：设备侧控车事件（走近解锁 / 离开锁车 / 门把手切换）已经
       并进台账了，n = 本次新记条数。有新内容才重绘 —— 没新内容时别打断
       4 秒一轮的防抖（内容签名没变本来也不会重绘，这里再省一次解析）。 */
    onCmdLogSynced: function (n) {
      try { console.log('[push] onCmdLogSynced n=' + n); } catch (_e) {}
      if (Number(n) > 0 && curPage === 'account') {
        try { loadCmdLog(true); } catch (_e) {}
      }
    },
    onStatus: function (s) {
      try { console.log('[push] onStatus len=' + String(s).length); } catch (_e) {}
      var r = json(s, {}) || {};
      try {
        console.log('[push] onStatus ok=' + r.ok + ' brief=' + (r.brief ? 'Y' : 'N') +
          (r.brief ? (' battery=' + r.brief.battery + ' range=' + r.brief.ev_range) : (' err=' + r.err)));
      } catch (_e) {}
      refreshDone();                       // ★ 3.14.23：无论成败，先把"刷新中"收掉
      if (r.ok && r.brief) {
        // ★ 3.14.63：静默轮询回推的是**同一份缓存**，指纹没变就不重绘 ——
        //   否则界面每隔几秒整页闪一次（用户：「界面刷新太频繁」）。
        //   ★ 2026-10-24（用户「云数据在每次手动下拉界面时同步刷新」）：
        //   手动刷新（下拉）成功时**强制重绘** —— fetch_ts 已换成"本次取数完成
        //   时刻"，指纹必然变化；这里再兜一道 lastManual，确保顶栏「刷新于」
        //   一定跟上，让用户看得出这次下拉确实从云端取了新数据。
        var sig = '';
        try { sig = JSON.stringify(r.brief); } catch (_e) { sig = ''; }
        if (!sig || sig !== lastBriefSig || lastManual) { lastBriefSig = sig; renderStatus(r.brief); }
      }
      else {
        // ★ 3.14.11（用户报「没登录服务器蓝牙解锁却报错」）：
        //   蓝牙解锁成功后 2.5s 自动刷车况，服务器没配置 → 这里弹红色 toast，
        //   紧跟在「解锁成功」后面，看着像解锁报错。改：车况失败**不弹错**，
        //   只在顶栏小字说明 —— 蓝牙控车不需要服务器，别让车况报错污染控车结果。
        //
        // ★ 3.14.23（用户报「下拉刷新 服务器不返回数据 或者直接离线」）：
        //   上面那条"不弹错"保留，但**原因不能吞**。原来不管什么错都写成「车况读取失败」，
        //   用户看不到是超时、鉴权失败还是车机不在线。现在把服务器/网络的原话照实显示，
        //   并且**保留上一份数据**（lastGoodBrief 已经在 renderStatus 里存了，界面不清空）。
        var msg = r.err || '读取车况失败';
        // ★★★ 3.14.66（用户：「上面只显示最后一次成功的时间」）：
        //   顶栏不再写"刷新中 / 刷新失败"这类**过程文案** —— 取过一次数据后，
        //   顶栏就永远停在"上一次成功的时间"，失败不改它（改动留给日志与手动刷新的 toast）。
        //   唯一的例外是"还没配置账号"这种**长期状态**（不是过程），照旧提示。
        // ★★★ 3.15.109（用户截图实锤：公版纯蓝牙用户顶栏一直挂「尚未获取车况」）：
        //   原生侧 3.15.36 起把「未配置账号」的 err 文案改成了「未登录账户」（WebBridge.doStatus），
        //   这里的关键词却还只在找「还没配置」⇒ 匹配不上 ⇒ 回退显示「尚未获取车况」——
        //   一句像故障的过程文案挂在顶栏，而它实际是**长期状态**（没配账号，蓝牙控车不受影响）。
        //   账号被比亚迪云锁定的「登录已暂停」同理（也是长期状态，不能显示成「尚未获取」）。
        if (msg.indexOf('还没配置') >= 0 || msg.indexOf('未登录') >= 0) {
          $('tbSub').textContent = '车况需填比亚迪账号（设置页填一次）· 蓝牙控车不受影响';
        } else if (r.need_rescan === true || msg.indexOf('code=9001') >= 0) {
          // ★★★ 3.15.113（用户截图：code=9001「已在其他手表设备登录」）：
          //   扫码会话被其他手表顶掉 —— 后端已清死会话，这里直接调出扫码窗，
          //   用户不用自己去账户页翻「扫码授权钥匙」按钮（用户原话：
          //   「应该让用户重新扫码的，但是我们无法调出二维码」）。
          $('tbSub').textContent = '扫码授权已失效（其他设备登录过），请重新扫码';
          if (lastManual) {
            toast('授权已失效，请重新扫码', 'err');
            try { openWatchQr(); } catch (e) {}
          }
        } else if (msg.indexOf('尚未授权') >= 0) {
          // ★ 3.15.111：扫码会话也没有 → 两条路都指出来（原生 doStatus 新文案）
          $('tbSub').textContent = '车况需授权：账户页「钥匙授权」扫码，或登录比亚迪账户';
        } else if (msg.indexOf('登录已暂停') >= 0) {
          $('tbSub').textContent = '账号暂时被比亚迪云挡下，按刷新提示处理';
        } else if (!lastGoodBrief) {
          // 一次都没成功过 —— 没有"上一次成功时间"可显示，如实说还没取到
          $('tbSub').textContent = '尚未获取车况';
        }
        // 手动刷新失败 → 给一次明确反馈（静默轮询失败不打扰）
        // ★ 3.15.113：9001 已在上面弹过「授权已失效」并调出扫码窗，不重复弹
        if (lastManual && r.need_rescan !== true && msg.indexOf('code=9001') < 0) {
          toast('车况刷新失败：' + msg, 'err');
        }
      }
    },
    /* ★★★ 3.14.155：更新检查结果（原生 UpdateChecker 回调）
         r.has === true  → 有新版本：把弹层填好再弹出来
         r.has === false → 没有更新：**静默处理，不打扰**（手动入口已于 2026-10-19 删除）。 */
    onUpdate: function (s) {
      var r = json(s, {}) || {};
      updState = r;
      if (!r.has) return;
      $('updSub').textContent = '新版本 ' + (r.versionName || '--') + '（当前 ' + (r.cur || '--') + '）';
      $('updLog').textContent = (r.changelog || '').trim() || '（作者未填写更新说明）';
      $('updHint').textContent = (r.apkUrl || '').trim()
        ? '更新完全自愿：不更新也能照常用，功能不会因为版本旧被停用。'
        : '作者还没给下载地址 —— 请到群里找作者要安装包。';
      $('sheetUpdate').hidden = false;
    },

    onCmd: function (s) {
      var r = json(s, {}) || {};
      $$('.ctl').forEach(function (b) { b.classList.remove('busy'); });
      $$('.btn').forEach(function (b) { b.classList.remove('busy'); });
      var nm = ACT_CN[r.action] || r.action;
      // ★ 2026-09-29：30 秒超时被取消 —— 必须说清"没等到结果"，不说成功也不说失败
      if (r.cancelled === true) {
        toast(nm + '：' + (r.detail || '已取消（30 秒没等到执行结果）'), 'warn');
        // 取消 ≠ 没下发：刷一次车况，让"车到底动没动"用数据说话，别让人瞎猜
        setTimeout(function () { refreshStatus(true, true); }, 2000);
        loadCmdLog();
        return;
      }
      if (r.ok) {
        /* ★★★ 3.15.19（#230）：`confirmed === false` ⇒ 云端已受理、但没等到车端执行确认
           （原生 `WebBridge` push 的 `out.confirmed` = settled）。
           以前这种"已下发但没确认"也弹**绿**的，跟控制台账（现在记黄色「未确认」）口径打架；
           统一成中性黄 —— 不谎报成功，也不说成失败。
           ⚠ 只有云端链路会带 `confirmed` 字段；蓝牙成功的 push 里没有它 ⇒ undefined ⇒ 照旧绿。 */
        toast(nm + '：' + (r.note || '已下发'), r.confirmed === false ? 'warn' : 'ok');
        // ★ 3.14.23：控车执行完要看到"这一下真的生效了"，所以 2.5 秒后拉**实时**数据（fresh）
        setTimeout(function () { refreshStatus(true, true); }, 2500);
      } else if (r.uncertain === true) {
        /* ★★★ 3.14.191：**中性档** —— 指令确实发出去了，只是车机没回执，这不是失败。
           典型场景：「启动」在非锁车态 / 车已启动时，车机对 0x02 幂等静默（实测）；
           另有「熄火」在车已熄火时同样静默（那条原生侧已按"视为已熄火"记成功，走不到这里）。
           ⚠ 既不报绿（不谎报成功）也不报红（别让用户以为蓝牙坏了），黄色 + 照常刷车况让数据说话。 */
        toast(nm + '：' + (r.detail || '指令已发出，未收到车机回执'), 'warn');
        setTimeout(function () { refreshStatus(true, true); }, 2500);
      } else {
        // ★ 3.15.113：云控撞上 9001（扫码会话被其他手表顶掉）→ 直接调出扫码窗重授
        var d = r.detail || '未知原因';
        toast(nm + '失败：' + d, 'err');
        /* ★ 3.15.114（2026-10-14 日志实证）：卸载重装 / 清数据后扫码会话蒸发，
           所有控车按钮报「尚未授权」，但报错文案不带扫码入口，用户只能在账户页自己翻
           「扫码授权钥匙」（截图 22:11 实锤「全部功能不可用」）。
           ⇒ 「尚未授权」与 9001 同权：直接调出扫码窗，不用用户自己找入口。 */
        if (d.indexOf('重新扫码') >= 0 || d.indexOf('code=9001') >= 0 || d.indexOf('尚未授权') >= 0) {
          setTimeout(function () { try { openWatchQr(); } catch (e) {} }, 800);
        }
      }
      loadCmdLog();
    },

    /* ★★ 2026-09-29（用户：「云端指令发送 延时去掉 改成排队 超时30s取消」）
       下面三个是 CloudCmdQueue 的排队状态回调：
         onCmdQueued  入队（告诉用户前面还压着几条，别以为点了没反应）
         onCmdRunning 轮到它了，正在下发
         onCmdChain   复合链（例如"车辆没熄火 → 先熄火再关窗"）启动了 */
    onCmdQueued: function (s) {
      var r = json(s, {}) || {};
      var nm = ACT_CN[r.action] || r.action;
      var ahead = Number(r.ahead || 0);
      toast(ahead > 0 ? (nm + '：已排队，前面还有 ' + ahead + ' 条')
                      : (nm + '：已排队'), 'ok');
    },
    onCmdRunning: function (s) {
      var r = json(s, {}) || {};
      var nm = ACT_CN[r.action] || r.action;
      if (r.next) toast('先' + nm + '，完成后接着' + (ACT_CN[r.next] || r.next), 'warn');
      else toast(nm + '：正在下发…');
    },
    onCmdChain: function (s) {
      var r = json(s, {}) || {};
      toast(r.text || '正在按序执行', 'warn');
    },
    /* ★★★ 3.15.40：onAcBook（空调预约台账回推）随预约功能删除。 */
    onHealth: function (s) {
      var r = json(s, {}) || {};
      var hint = $('cfgHint');
      busy($('btnSaveCfg'), false);
      if (r.ok) { hint.className = 'hint ok'; hint.textContent = '✓ 已保存，比亚迪云直连正常'; setAcctBtn(true); refreshStatus(false, true); }
      else { hint.className = 'hint err'; hint.textContent = '已保存，但连不上比亚迪云：' + (r.msg || '请核对账号/密码'); }
      loadKeepAlive();
    },
    /* 车辆能耗回执（★ 3.15.17 / #226）—— 数据源与节奏见 renderEnergy 上方那段注释 */
    onEnergy: function (s) {
      var r = json(s, {}) || {};
      enBusy = false;
      /* ★★★ 3.15.19（#226，用户 2026-10-10「…这个近7天趋势。报错的。」）：
         端点实测 404（路径不存在）⇒ 原生回 `unsupported:true`，此后也不再请求。
         处理原则 = **静默**：既不显示错误、也不显示这块卡片（默认就是隐藏的）。
         只有真拿到数据（ok）才把「车辆能耗」整块显示出来。 */
      if (r.unsupported) { enUnsupported = true; enData = null; return; }
      if (!r.ok) { enData = null; return; }
      enData = r.data || null;
      enAt = Date.now();
      showEnergy();
      renderEnergy();
    },
    // ★ 3.12.7：保存配置后的真实结果（上传 + 登录比亚迪自检）
    onSync: function (s) {
      var r = json(s, {}) || {};
      var hint = $('cfgHint');
      busy($('btnSaveCfg'), false);
      if (r.ok) {
        hint.className = 'hint ok';
        // ★ 3.14.158：原生那份回执里拼了车牌（"…已直连比亚迪云（粤A…）"）—— 隐藏态下一起脱敏
        hint.textContent = '✓ ' + maskPlate(r.msg || '凭据可用，已直连比亚迪云');
        setAcctBtn(true);
        // ★★★ 3.15.36：登录成功 → 把云端轮询定时器（重新）起来
        try { syncCloudPoll(true); } catch (e) {}
        refreshStatus(false, true);
      } else {
        hint.className = 'hint err';
        hint.textContent = '⚠ ' + maskPlate(r.msg || '上传失败');
        /* ★★★ 2026-10-11（用户规格）：四步没走全 ⇒ 按钮保持「保存账户并测试」 */
        setAcctBtn(false);
      }
      loadKeepAlive();
    },
    /* ★★★ 2026-10-11（用户规格）：四步登录的逐步回执 + 最终回执。
       onLoginStep → 逐条点亮 #loginSteps；onLoginDone → 解除按钮忙碌态。
       按钮从「保存账户并测试」切成「退出登录」由随后的 onSync（原生同推）统一处理
       （判据 = config().cloud_on，即四步全绿的 LOGIN_READY）。 */
    onLoginStep: function (s) {
      var r = json(s, {}) || {};
      if (r.index) loginStepsData[r.index] = r;
      renderLoginStepsAll();
    },
    onLoginDone: function () {
      busy($('btnSaveCfg'), false);
    },
    /* ★★★ 3.14.177（用户：「诊断这个按钮取消，相关代码已删除」）：
       原 onDiag 回调（把诊断结果写进设置页日志框 #logBox、复位 #btnDiag）整段删除 ——
       两个元素都已从 HTML 移除，留着会在原生推送时抛 TypeError。
       原生的 `push()` 带 `window.Q.onDiag &&` 守卫（WebBridge.kt:94），
       所以前端不再定义 onDiag 也完全安全。 */
    /* ★ 2026-10-19（用户：「车辆tab车型图片修改为长按可以自定义车辆图片」）：
       onDiag 重新启用，但只服务一个用途 —— 原生 PhotoViewPicker 选图完成后
       回传 {carImagePicked, dataUrl}，这里接住落盘。诊断用途不复活。 */
    onDiag: function (s) {
      var r = json(s, {}) || {};
      if (r.carImagePicked === true && r.dataUrl) {
        saveCarImage(r.dataUrl);
      } else if (r.carImagePicked === false) {
        toast('图片读取失败', 'err');
      }
    },
    onBle: function (s) {
      var r = json(s, {}) || {};
      $$('.ctl').forEach(function (b) { b.classList.remove('busy'); });
      if (r.state) { renderBle(r.state); return; }
      if (r.ok) { toast(r.msg || '蓝牙指令已执行', 'ok'); }
      else {
        toast('蓝牙失败：' + (r.msg || '未知原因'), 'err');
        /* ★ 3.16.13（反馈 2026-10-16）：车机**拒绝本机凭据**（uid/pwd 不被认可，典型是
           授权账户用非车主账号）时，原生失败文案里带「重新扫码」——
           这里直接**自动弹出扫码窗**，用户不用自己跑到账户页翻入口。 */
        var _m = String(r.msg || '');
        if (_m.indexOf('重新扫码') >= 0) {
          setTimeout(function () { try { openWatchQr(); } catch (e) {} }, 900);
        }
      }
      setTimeout(loadBle, 800);
    },
    onBleState: function (s) {
      /* ★ 3.16.5：原生推送回调里各自兜错 —— 这是最高频路径，
         任何一个渲染函数抛异常都会被原生吞掉且刷屏。 */
      var st = json(s, {}) || {};
      try { renderBle(st); } catch (eB) { warn('renderBle', eB); }
      try { renderScope(st); } catch (eS) { warn('renderScope', eS); }
    },

    /* ★ 2026-10-25：onCompanionDiag 随「系统级唤醒（CDM）」面板删除。 */
    /* ★ 2026-10-03：onKeySync（登录直下发结果回调）已随链路删除。 */
    /* ★ 2026-10-11 恢复：扫码授权事件（原生 WatchQrService → 界面）。 */
    onWatchQr: function (s) {
      try { console.log('[push] onWatchQr phase=' + (json(s, {}) || {}).phase); } catch (_e) {}
      wqLastEventAt = Date.now();   // ★ 3.16.3：喂出码看门狗 —— 证明原生链路确实在动
      var r = json(s, {}) || {};
      var ph = r.phase || '';
      if (ph === 'log' || ph === 'init') {
        if (r.msg) { wqLog(r.msg); if (ph === 'init') $('wqSub').textContent = r.msg; }
        return;
      }
      if (ph === 'qr') {
        if (r.qr) { $('wqQrImg').src = 'data:image/png;base64,' + r.qr; $('wqQrBox').hidden = false; }
        $('wqSub').textContent = r.msg || '请用「比亚迪官方 App」扫码授权';
        $('wqHint').className = 'hint';
        $('wqHint').textContent = '第 ' + (r.ver || 1) + ' 张码 · 自动换新，别用旧截图';
        wqLog('出码成功，等待官方 App 扫码…');
        return;
      }
      if (ph === 'confirm') {
        $('wqSub').textContent = r.msg || '已确认，正在领取钥匙…';
        $('wqHint').className = 'hint ok';
        $('wqHint').textContent = '✅ 官方 App 已确认，正在领取蓝牙钥匙…';
        return;
      }
      if (ph === 'ok' || (ph === '' && r.ok === true)) {
        var famOk = r.family === 'legacy' ? '老钥匙（legacy）'
                  : (r.family === 'dk' ? 'DK 新钥匙' : '');
        /* ★ 2026-10-17（用户「蓝牙不能启动扫码」）：点「扫码授权钥匙」后本机已有
           有效会话时，原生会同时跑一次免扫码刷新（silent=true）。刷新成功 1 秒内
           就推 phase=ok ⇒ 旧实现不看 silent，直接 toast「授权成功」+ 1.8s 关弹层
           —— 二维码刚画出来 0.6 秒就被关掉，用户看到的正是「点扫码 → 弹层一闪
           而过 → 一张码都没有 = 不能启动扫码」。
           现在：静默刷新成功**不关弹层**——弹层里如实写明「本机钥匙已有效，
           无需重新授权」，二维码照常留着（想重新授权照样能扫），由用户自己关闭。 */
        if (r.silent) {
          $('wqSub').textContent = '本机钥匙已有效，无需重新授权';
          $('wqHint').className = 'hint ok';
          $('wqHint').textContent = '✅ 免扫码刷新成功：本机钥匙已有效。下方二维码仍可手动重新授权；不需要就点「关闭」收起。';
          wqLog('✅ 免扫码刷新成功：本机钥匙已有效（未关弹层，由你决定是否重新扫码）');
          /* 角标同步：钥匙有效 = 已授权（不关弹层但状态要如实） */
          try { var tagS = $('tagKeyAuth'); if (tagS) tagS.textContent = '已授权'; } catch (e) {}
          return;
        }
        $('wqSub').textContent = r.msg || '授权成功';
        $('wqHint').className = 'hint ok';
        $('wqHint').textContent = '✅ ' + (r.msg || '授权成功') + (r.dkFp ? '（dk ' + r.dkFp + '）' : '');
        toast(famOk
          ? ('授权成功：你的车是「' + famOk + '」，蓝牙已按对应方案配置')
          : '授权成功，蓝牙钥匙已写入本机', 'ok');
        // ★ 3.15.111：授权成功 → 角标从「扫码即用」切「已授权」
        //   （车况/云控此时也已放行，见原生 doStatusWatch / WatchCloud）
        try { var tag = $('tagKeyAuth'); if (tag) tag.textContent = '已授权'; } catch (e) {}
        setTimeout(function () { $('sheetWatchQr').hidden = true; loadBle(); }, 1800);
        return;
      }
      if (ph === 'fail' || r.ok === false) {
        /* ★ 3.16.13：后台「免扫码刷新」失败**不算出码失败** —— 别把红字糊在用户脸上，
           用户手上那张码照样能用。只写进弹层日志备查。 */
        if (r.silent) { wqLog('免扫码刷新未成功（不影响手扫）：' + (r.msg || '')); return; }
        $('wqSub').textContent = '授权未完成';
        $('wqHint').className = 'hint err';
        $('wqHint').textContent = '✗ ' + (r.msg || '未知原因');
        wqLog(r.msg || '');
        return;
      }
    },
    // ★ 3.14.14：媒体蓝牙探测已随抑制功能一起移除
    /* ★★★ 3.15.13（用户 2026-10-09：「去掉扫码授权这个按钮。包括出二维码的这个功能。」）：
       原 `onWatchQr`（扫码授权事件回调，处理 phase = log/init/qr/confirm/ok/fail）
       + `onKey`（登录直下发结果回调，早已无原生来源）**一并删除**。
       取而代之 = `onLegacyPrepare`：「蓝牙直连 · 一键准备」（原生 legacyPrepare）的结果。 */
    onLegacyPrepare: function (s) {
      var r = json(s, {}) || {};
      /* 原生返回的 msg 是多行报告；界面只要第一行做提示，全文已随日志上传。
         失败最常见的原因 = 「还没填比亚迪账号 / 密码」—— 那条提示本身就是可执行的下一步。 */
      var msg = String(r.msg || '').split('\n')[0];
      if (r.ok) {
        toast('蓝牙直连已就绪', 'ok');
      } else {
        toast(msg || '蓝牙直连准备失败', 'err');
      }
      try { loadBle(); } catch (e) {}
    },
    onLog: function (m) { appendBleLog(m); },
    onTheme: function () { applyTheme(localStorage.getItem(THEME_KEY) || 'system'); },


    /* ★★★ 2026-10-17（用户：「账户tab中小爱卡片及巴法云的相关功能删除」）：
       原 onCards 回调（巴法云建卡 / 删卡 / 云端状态逐张回推）**整段删除** ——
       卡片 UI 与前缀卡片一起消失，原生也不再推 onCards 事件。 */
  };

  /* ═════════ 卡片背景图（长按换图 · **每个主题各一张**）══════════ */
  /* ★ 3.14.21：图片从「右上角 150×110 小框」改为「整张卡片背景」后，
     长按热区也从那个小框改成**整张 hero 卡片**（id 由 heroCarImg → heroCard）。

     ★ 3.14.22 续：用户要求「长按替换图片的时候需要用户准备**两张**图片，一张黑色一张白色」
     ⇒ **暗色 / 浅色各存一张、互不覆盖**：
        · 在哪个主题下长按，换的就是那个主题的图；
        · 内置图（car-default.jpg / car-default-light.jpg）的显隐由 CSS 按 data-theme 决定；
        · 用户图的显隐由本段 applyCarImage() 管，两者靠 .has-user-dark / .has-user-light 协调；
        · **长按卡片 500ms = 换图，双击卡片 = 还原**当前主题的内置图（2026-10-19 确认）。 */
  var CAR_IMG_KEY_DARK  = 'qinl_car_img_dark_b64';
  var CAR_IMG_KEY_LIGHT = 'qinl_car_img_light_b64';
  var CAR_IMG_KEY_OLD   = 'qinl_car_img_b64';   // 3.14.21 及以前：只有一张通用图
  var carImgEl = $('heroCard');
  /* ★ 3.14.41：「长按换图」提示文字已删（用户：这个字样没必要），
     carHintEl / syncCarHint() 一并移除 —— 换图功能本身保留：长按换 / 双击还原。 */
  var carImgActualDark  = $('carImgActualDark');
  var carImgActualLight = $('carImgActualLight');
  var heroBgEl = $('heroBg');
  var longPressTimer = null;
  var longPressTriggered = false;

  /* 'system' 已在 applyTheme 里被解析成实际的 light / dark，这里拿到的必然是二者之一 */
  function curTheme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
  function carKey(theme) { return theme === 'light' ? CAR_IMG_KEY_LIGHT : CAR_IMG_KEY_DARK; }
  function carEl(theme)  { return theme === 'light' ? carImgActualLight : carImgActualDark; }
  function carCls(theme) { return theme === 'light' ? 'has-user-light' : 'has-user-dark'; }
  function hasCarImage(theme) {
    try { var b = localStorage.getItem(carKey(theme)); return !!(b && b.length > 50); }
    catch (e) { return false; }
  }

  /* 老数据迁移：3.14.21 只有一张通用图 → 归到**暗色**主题（升级后用户的图不会凭空消失），
     浅色主题仍有内置的 car-default-light.jpg 兜底，不会难看。 */
  function migrateCarImage() {
    try {
      var old = localStorage.getItem(CAR_IMG_KEY_OLD);
      if (old && old.length > 50) {
        if (!localStorage.getItem(CAR_IMG_KEY_DARK)) localStorage.setItem(CAR_IMG_KEY_DARK, old);
        localStorage.removeItem(CAR_IMG_KEY_OLD);
      }
    } catch (e) {}
  }

  /* 把某个主题的图挂上 / 撤下。内置图那边不用管 —— CSS 的 has-user-* 规则会自动让位。 */
  function applyCarImage(theme) {
    var el = carEl(theme); if (!el) return;
    var b64 = null;
    try { b64 = localStorage.getItem(carKey(theme)); } catch (e) {}
    if (b64 && b64.length > 50) {
      if (el.getAttribute('src') !== b64) el.setAttribute('src', b64);
      el.style.display = '';
      if (heroBgEl) heroBgEl.classList.add(carCls(theme));
    } else {
      el.style.display = 'none';
      el.removeAttribute('src');
      if (heroBgEl) heroBgEl.classList.remove(carCls(theme));
    }
  }

  function loadCarImage() {
    migrateCarImage();
    applyCarImage('dark');
    applyCarImage('light');
  }

  if (carImgEl) {
    /* ★ 2026-10-19（用户：「车辆tab车型图片修改为长按可以自定义车辆图片，双击复原」）：
       **长按 500ms = 换图，双击 = 还原当前主题的内置图**（恢复该手势分工）。
       长按用「touchstart 起计时 / move·cancel·end 清计时」实现：
       只有按住满 500ms 才认，松手时若已触发就吃掉这一次 touchend，
       避免它再被当成 tap（不会连带触发卡片上的点击行为）。 */
    carImgEl.addEventListener('touchstart', function(e) {
      longPressTriggered = false;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function() {
        longPressTimer = null;
        longPressTriggered = true;
        carImgEl.classList.add('longpressing');
        haptic('medium');
        pickCarImage();
      }, 500);
    }, {passive:true});
    carImgEl.addEventListener('touchmove', function() {
      clearTimeout(longPressTimer); longPressTimer = null;
      carImgEl.classList.remove('longpressing');
    }, {passive:true});
    carImgEl.addEventListener('touchend', function(e) {
      clearTimeout(longPressTimer); longPressTimer = null;
      carImgEl.classList.remove('longpressing');
      if (longPressTriggered) { e.preventDefault(); e.stopPropagation(); }
    });
    carImgEl.addEventListener('touchcancel', function() {
      clearTimeout(longPressTimer); longPressTimer = null;
      carImgEl.classList.remove('longpressing');
    });
    carImgEl.addEventListener('contextmenu', function(e) { e.preventDefault(); });
    /* 双击 = 还原**当前主题**的内置图。
       ⚠ 长按已改成「按住即触发」：双击的两次点击都远短于 500ms，
         不会误触发选图，两者互不打架。 */
    carImgEl.addEventListener('dblclick', function(e) {
      e.preventDefault();
      e.stopPropagation();          /* 别让车牌等子元素的双击连带触发 */
      resetCarImage();
    });
  }

  /* ★ 3.14.158：双击车牌 = 切换「隐藏界面上所有车牌号」。
     ⚠ 必须 stopPropagation —— heroCard 整卡也绑了 dblclick（还原背景图），
       不拦住的话双击车牌会顺带把用户的背景图还原掉（这两件事完全无关）。 */
  var plateEl = $('carPlate');
  if (plateEl) {
    /* ★ 2026-10-19（用户：「长按可以自定义车辆图片」恢复后新增）：
       车牌在 heroCard 内部，heroCard 绑了「长按 500ms = 换车图」。
       旧实现（长按 3 秒 才换图）手按车牌几乎不会到 3 秒，冒不上去；现在改成 500ms，
       按车牌 0.5 秒就会把选图弹窗顶出来 —— 这里按 carName 的做法把 touch 事件拦在车牌自己身上。 */
    plateEl.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: true });
    plateEl.addEventListener('touchmove', function (e) { e.stopPropagation(); }, { passive: true });
    plateEl.addEventListener('touchend', function (e) { e.stopPropagation(); });
    plateEl.addEventListener('touchcancel', function (e) { e.stopPropagation(); });
    plateEl.addEventListener('dblclick', function (e) {
      e.preventDefault();
      e.stopPropagation();
      plateHidden = !plateHidden;
      try { localStorage.setItem(PLATE_HIDE_KEY, plateHidden ? '1' : '0'); } catch (e2) {}
      setPlateTexts(lastBrief);
      toast(plateHidden ? '车牌号已隐藏（双击车牌可恢复）' : '车牌号已恢复显示');
      haptic('light');
    });
  }

  function pickCarImage() {
    // ★ 3.14.19 修复「长按车图没弹出选图窗口」：
    //   原判断是 typeof call('pickImage') === 'function' —— 但 call() 是**立即执行**的桥调用，
    //   返回值是字符串，永远不可能是 function ⇒ 判断恒为 false，永远走 <input type=file> 兜底；
    //   而 WebView 又没实现 onShowFileChooser，兜底同样弹不出窗口 —— 两条路全哑。
    //   正确做法：按「桥方法是否存在」(B.pickImage) 判断；原生侧 3.14.19 已真正实现该方法。
    if (B && typeof B.pickImage === 'function') {
      var result = call('pickImage', 'car_image');
      /* ★ 2026-10-19：鸿蒙原生 pickImage 是**异步**的 —— 立即回 {ok:true,picking:true}，
         选完图经 window.Q.onDiag({carImagePicked, dataUrl}) 回传（onDiag 已重新启用）。
         旧代码见返回串 <50 字符就 toast「已取消选择」，恰好误判了 picking:true，
         用户选完图这边却先报了取消 —— 已改为只认 data: 开头的同步结果。 */
      if (result && result.length > 50 && result.indexOf('data:') === 0) {
        saveCarImage(result);
      }
      return;
    }
    // 兜底：WebView 文件选择器（需原生实现 onShowFileChooser 才能弹窗）
    var inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/png,image/webp,image/jpeg';
    inp.style.display = 'none';
    inp.onchange = function() {
      if (inp.files && inp.files[0]) {
        var reader = new FileReader();
        reader.onload = function(ev) { saveCarImage(ev.target.result); };
        reader.readAsDataURL(inp.files[0]);
      }
      document.body.removeChild(inp);
    };
    document.body.appendChild(inp); inp.click();
  }

  function saveCarImage(dataUrl) {
    try {
      if (!dataUrl || dataUrl.length < 50) { toast('已取消选择', ''); return; }
      /* ★★★ 3.14.198（用户 2026-10-09：「自定义背景图后你会把他的图片压缩的很虚。
         咱能不能就说不压缩？人家上传的什么清晰度，我们就用什么清晰度」）：
         **这里原来还有第二道压缩** —— canvas 缩到 1280×720 + JPEG .82。
         原生刚保下来的清晰度，在这一步当场又丢一道，而且 **JPEG→JPEG 是二次有损**
         （哪怕尺寸不变也会掉质量）。
         原生侧（`WebBridge.readImageDataUrl`）现在已按"显示所需"给出最合适的数据
         （长边 2560 / quality 95，带字节预算自适应）⇒ 这里**原样落盘，不再重绘**。 */
      doSaveCarImage(dataUrl);
    } catch(e) { toast('图片保存失败', 'err'); }
  }
  function doSaveCarImage(b64) {
    var theme = curTheme();
    try {
      localStorage.setItem(carKey(theme), b64);   // ★ 只覆盖**当前主题**那一张，另一张不动
      applyCarImage(theme);
      toast('已设为' + (theme === 'light' ? '浅色' : '暗色') + '主题背景图', 'ok');
    } catch(e) { toast('存储空间不足', 'err'); }
  }
  /* 双击卡片 → 还原**当前主题**的内置背景图（另一个主题的自定义图不受影响） */
  function resetCarImage() {
    var theme = curTheme();
    if (!hasCarImage(theme)) { toast('现在用的就是内置背景图', ''); return; }
    try { localStorage.removeItem(carKey(theme)); } catch (e) {}
    applyCarImage(theme);
    toast('已还原内置' + (theme === 'light' ? '浅色' : '暗色') + '背景图', 'ok');
  }
  loadCarImage();

  /* ═══════════ ★★★ 3.14.180 车型名自定义（长按 3 秒）═══════════
     用户 2026-10-08：「车型 长按3秒后就能自定义」。
     · 长按顶栏车型名 3 秒 → 输入框 → 保存（落盘到原生 CredentialManager，
       重启、切页、清缓存都在；只有"清 App 数据"会跟着其他设置一起丢）；
     · 留空保存 / 点「取消」= 不改；想恢复云端车型名 ⇒ 清空输入框再保存。

     ⚠⚠ 必须 stopPropagation：#carName 在 heroCard 内部，而 heroCard 自己绑了
        「长按 500ms = 换车图」。不拦住的话：按住 0.5 秒先把换图弹窗弹出来，
        3 秒后又弹车型名框 —— 两个窗口打架（与车牌双击拦冒泡是同一类问题）。 */
  var CAR_NAME_HOLD_MS = 3000;
  var carNameOverride = null;   /* null = 还没从原生取过；'' = 未自定义 */
  function carNameOv() {
    if (carNameOverride === null) {
      var v = call('getCarName');
      carNameOverride = (typeof v === 'string') ? v : '';
    }
    return carNameOverride;
  }
  /* 把车型名按当前值重画一次（不依赖云刷新，保存后立刻见效）。
     ★ 3.16.x：改走 renderCarTitle —— 与顶栏**同源**（自定义优先；否则「车型（年份后2位）」），
     免得两条路径拼出两种样子（旧实现这里只写 model，会漏掉年份）。 */
  function paintCarName() {
    if (!$('carName')) return;
    renderCarTitle(lastBrief);
  }
  function openCarNameSheet() {
    var el = $('cfCarName');
    if (el) el.value = carNameOv() || '';
    var h = $('carNameHint');
    if (h) {
      h.className = 'hint';
      h.textContent = carNameOv()
        ? '现在用的是你自定义的名字；清空后再保存 = 用云端下发的车型名。'
        : '最多 24 个字；留空保存 = 用云端下发的车型名。';
    }
    $('sheetCarName').hidden = false;
    try { if (el) el.focus(); } catch (e) {}
  }
  (function initCarNameHold() {
    var el = $('carName');
    if (!el) return;
    var t = null, fired = false;
    function clearHold() {
      if (t) { clearTimeout(t); t = null; }
      el.classList.remove('holding');
    }
    el.addEventListener('touchstart', function (e) {
      e.stopPropagation();          /* ← 别让 heroCard 的「长按换图」也起来 */
      fired = false;
      el.classList.add('holding');
      t = setTimeout(function () {
        t = null; fired = true;
        el.classList.remove('holding');
        haptic('medium');
        openCarNameSheet();
      }, CAR_NAME_HOLD_MS);
    }, { passive: true });
    el.addEventListener('touchmove', function (e) {
      e.stopPropagation(); clearHold();
    }, { passive: true });
    el.addEventListener('touchend', function (e) {
      e.stopPropagation();
      if (fired) { e.preventDefault(); e.stopPropagation(); }
      clearHold();
    });
    el.addEventListener('touchcancel', function () { clearHold(); });
    /* 桌面 / 调试环境（没有触摸）也能打开：右键同一入口 */
    el.addEventListener('contextmenu', function (e) { e.preventDefault(); openCarNameSheet(); });
  })();
  $('btnCarNameSave').addEventListener('click', function () {
    var v = ($('cfCarName').value || '').trim();
    carNameOverride = v;
    try { call('setCarName', v); } catch (e) {}
    $('sheetCarName').hidden = true;
    paintCarName();
    toast(v ? ('车型名已改为「' + v + '」') : '已恢复云端车型名', 'ok');
  });
  $('btnCarNameCancel').addEventListener('click', function () {
    $('sheetCarName').hidden = true;
  });

  /* ═══════════ 启动 ═══════════ */
  (function boot() {
    var saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
    applyTheme(saved || 'system');
    showPage('home');
    /* ★★★ 3.16.x：底部常驻版本行启动即填（renderAboutChangelog 平时只在切到
       账户/设置页时才跑，等切页就晚了）。 */
    try { renderAboutChangelog(); } catch (e) {}
    // ★ 3.14.172：滑动条一律「长按才能拖」（防误触改值，用户反馈预约时间/阈值老被碰到）
    initRangeLocks();
    /* ★★★ 3.15.51（用户 2026-10-11「音效卡片…默认折叠 保活卡片默认折叠」）：
       可折叠卡片 —— 点 .fold-head 切换父 .card.foldable 的 .folded（纯显示，不动数据）。
       委托到 document 上一次绑定，后续动态卡片不用重复挂。 */
    (function initFoldCards() {
      /* ★ 1.78（用户：「删除DK码标定试验」）：原「连点 5 次显示 DK 标定卡」入口随卡片
         一起删除；这里只保留 foldable 卡片的折叠/展开切换。 */
      document.addEventListener('click', function (e) {
        var h = (e.target && e.target.closest) ? e.target.closest('.card.foldable > .fold-head') : null;
        if (!h) return;
        var c = h.parentNode;
        if (c && c.classList && c.classList.contains('foldable')) c.classList.toggle('folded');
      });
    })();

    /* ★ 2026-10-19（用户：「更新日志也去除掉」）：原 initChgDl 委托（更新日志里「⬇ 下载」
       按钮 → 用 APK_BASE 拼安卓安装包地址、调 openUpdateUrl 打开）已随卡片一起删除。
       现在 App 内没有任何「跳到外部下载页」的入口。 */
    /* ★ 鸿蒙真机修复：桥注入晚于首帧时不再永久哑火。
       旧逻辑 B 为空 → 只弹一句「界面未接上原生层」就完事，功能全死且不自愈。
       现提取 startBridgeFeatures()，启动后每 150ms 重查桥（最长 10s），
       桥一出现就补齐全部启动动作（含按真实登录态补注册云端轮询）。 */
    var bridgeStarted = false;
    function startBridgeFeatures() {
      if (bridgeStarted) return;
      bridgeStarted = true;
      var cloudCfg2 = false;
      try { cloudCfg2 = !!(((json(call('config'), {}) || {}).byd_user) || '').trim(); } catch (e) {}
      // ★★★ 3.15.36：未配置比亚迪账号时**一次云端车况都不拉**（首屏也不打）。
      if (cloudCfg2) { toast('正在连接比亚迪云…'); refreshStatus(false, true); }
      syncCloudPoll(cloudCfg2);
      setTimeout(loadBle, 900);
      // ★★★ 3.15.40：首屏不再读空调预约台账（功能已删）。
    }
    if (B) {
      startBridgeFeatures();
    } else {
      $('tbSub').textContent = '界面未接上原生层（等待桥注入…）';
      toast('界面未接上原生层', 'err');
      var bridgePoll = setInterval(function () {
        if (window.AndroidBridge) {
          clearInterval(bridgePoll);
          B = window.AndroidBridge;
          $('tbSub').textContent = '';
          startBridgeFeatures();
        }
      }, 150);
      // 10s 后桥仍未出现则停止轮询（原生侧 onPageEnd 有 registerJavaScriptProxy+refresh 兜底，
      // refresh 会重载页面重新走 boot，所以这里停掉不影响最终恢复）。
      setTimeout(function () { clearInterval(bridgePoll); }, 10000);
    }
    // ★★★ 3.14.66（用户：「主界面 5 秒拉一次数据。用户手动刷新另算」）：
    //   静默轮询 = **5 秒**一次（与用户口径一致）。
    //   ⚠ 前端这句只是"问"一次；真去比亚迪云抓不抓得住、多久抓一次，
    //     由原生侧的「真抓取最小间隔闸」（MIN_REFRESH_MS）决定 ——
    //     无论前端问得多快，短窗口内一律回本地缓存，一个云请求都不发。
    //   **手动下拉/点刷新按钮（fresh=true）不走这道静默节流**，是"另算"的那一次。
    // ★★★ 3.15.36：这个定时器**只在已配置比亚迪账号时才注册**（syncCloudPoll）。
    //   未登录时**根本不注册**（不占任何 CPU / 不产生唤醒）—— 这才是"不参加任何耗电活动"。
    //   （syncCloudPoll 已并入 startBridgeFeatures：桥晚到时按真实登录态补注册轮询。）
    // ★ 3.14.14（用户报「UI 刷新太缓慢」）：蓝牙信号/状态改为原生推送（onBleState），
    //   这里再加一道本机轮询兜底（bleState 只读本地静态变量，零开销、零网络）。
    // ★★★ 3.15.51（用户 2026-10-11「蓝牙前台扫描变成 1 秒一次」）：2 秒 → **1 秒**。
    setInterval(function () {
      try {
        var _st = json(call('bleState'), {}) || {};
        /* ★ 1.74 耗电治理：只有「蓝牙页可见」时才做 DOM 渲染。
           旧实现无条件下每秒重绘整块蓝牙区（含示波器画布与列表），
           在首页/设置页/后台都在白跑 —— 这是前台 Web 渲染占比 38.6% 的主因之一。
           这里仍每秒取一次原生状态（纯读内存，零网络零 IO），
           保证「扫码授权钥匙」等按钮拿到的 lastBleSt 不陈旧；
           切回蓝牙页时下一拍立刻补齐界面。 */
        lastBleSt = _st;
        if (curPage === 'ble' && !document.hidden) renderBle(_st);
      } catch (e) {}
    }, 1000);
  })();

  /* ═══════════════════════════════════════════════════════════════════════════
     ★★★ 3.15.94（反馈）：蓝牙示波器 —— 常驻蓝牙页首卡（只采集显示，不发任何控制指令）。
       · 进蓝牙页自动启动渲染循环，离开自动停；数据源 = 原生推送 + 200ms 自驱拉取（双保险）；
       · 波形：实时 RSSI 环形缓冲 + 进入/离开两条阈值虚线，一眼看清「信号 vs 设置」；
     ═══════════════════════════════════════════════════════════════════════════ */
  var scopeBuf = [];           // 环形：{t, raw, filt}；t=Date.now()，raw=瞬时采样，filt=滤波后
  var scopeTriggers = [];      // 触发标注：{t, action}；t=时间戳，action="unlock"/"lock"
  var SCOPE_MAX = 3600;        // 点数上限（10 分钟 @200ms = 3000 点，留余量）
  /* ★ 3.16.12（反馈「删除关于媒体蓝牙在示波器的显示」）：
     `scopeMediaBuf` / `SCOPE_MEDIA_MAX` / `SCOPE_MEDIA_STEP_MS` 三个媒体曲线变量
     随媒体曲线一并删除 —— 示波器只剩「原始采样 / 判定曲线 / 进入阈值 / 离开阈值」。 */
  var diagKeep = false;   // 「息屏取样本」独立开关（与「打开示波器」是或关系，任一为真都恒扫）
  var SCOPE_WINDOW_MS = 600000;  // ★ 3.15.104：数据保留上限 10 分钟（超出自动丢弃）
  /* ★★★ 3.15.104（反馈）：数据留 10 分钟，但**平时只显示最近 2 分钟**。
     · 双指捏合 = 缩放（15 秒 ~ 10 分钟）；单指左右拖 = 平移看历史；双击 = 还原 2 分钟。
     · 放大/平移后视窗右边界不再跟随最新；拖回贴住右缘会自动恢复「跟随最新」。 */
  var SCOPE_VIEW_DEFAULT_MS = 120000;   // 平时显示 2 分钟
  var SCOPE_VIEW_MIN_MS = 15000;        // 最多放大到 15 秒
  var scopeViewSpan = SCOPE_VIEW_DEFAULT_MS;   // 当前显示时长（ms）
  var scopeViewEnd = 0;                        // 视窗右边界时间戳；0 = 跟随最新
  function scopeFmtDur(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    var m = Math.floor(s / 60);
    var ss = s - m * 60;
    return m + ':' + (ss < 10 ? '0' : '') + ss;
  }
  var SCOPE_TOP = -20, SCOPE_BOT = -110;   // 信号轴：-20(上) ~ -110(下)，覆盖实际 RSSI 全段
  /* ★ 1.82（用户：「Y轴文字不要叠在图内，列在波形网格最左侧Y轴的左侧，但不要出画布」）：
     1.81 的叠画方案撤销，恢复「刻度文字在网格左侧」的常规布局，但左缘内边距收窄：
     34 → 28px —— 仅够右对齐放下最宽的「-100」，多余空白不留。
     代价：波形左端较图例胶囊左缘内收这 28px（右端仍与胶囊对齐）；
     网格线、波形裁剪、手势映射均自动跟随此变量。 */
  var SCOPE_PAD_L = 28;   // 左侧 Y 轴刻度文字区宽度（像素，收窄版）
  var SCOPE_PAD_B = 16;   // 底部 X 轴时间刻度区高度（像素）

  function scopeSetTxt(id, v) { var el = $(id); if (el) el.textContent = v; }

  var SCOPE_STORE_KEY = 'scope.buf.v1';
  var scopeLastSaveAt = 0;
  // ★★★ 3.15.9x：波形持久化 —— 划掉后台杀进程，重开后波形不丢。
  //   每 2 秒把 scopeBuf 落 localStorage（WebView 的 DOM storage 存在 app 数据目录，
  //   进程死了也不清）。打开示波器时读回。
  function scopeSave() {
    try {
      localStorage.setItem(SCOPE_STORE_KEY, JSON.stringify(scopeBuf));
    } catch (e) {}
  }
  function scopeLoad() {
    try {
      var raw = localStorage.getItem(SCOPE_STORE_KEY);
      if (!raw) return null;
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return null;
      var cutoff = Date.now() - SCOPE_WINDOW_MS;
      var out = [];
      for (var i = 0; i < arr.length; i++) {
        var r = arr[i];
        if (r && typeof r.t === 'number' && r.t >= cutoff) out.push(r);
      }
      return out.length ? out : null;
    } catch (e) { return null; }
  }
  // ★★★ 3.15.91（反馈）：从原生拉波形历史 + 触发标注（划掉后台不丢）。
  //   原生（前台服务保活）在采样循环里持续记录并落盘文件；localStorage 那套
  //   存不下划掉期间的波形（前端 WebView 进程死）。这里优先读原生，localStorage 兜底。
  function scopeLoadNative() {
    try {
      var h = json(call('scopeHistory'), null);
      if (!h) return null;
      var out = { buf: [], triggers: [] };
      if (Array.isArray(h.buf)) out.buf = h.buf;
      if (Array.isArray(h.triggers)) out.triggers = h.triggers;
      if (Array.isArray(h.media)) out.media = h.media;   // ★ 3.16.x 媒体蓝牙曲线
      return out;
    } catch (e) { return null; }
  }
  function scopePush(rec) {
    scopeBuf.push(rec);
    var cutoff = Date.now() - SCOPE_WINDOW_MS;
    while (scopeBuf.length && scopeBuf[0].t < cutoff) scopeBuf.shift();
    while (scopeBuf.length > SCOPE_MAX) scopeBuf.shift();
    var now = Date.now();
    /* ★ 3.15.104：10 分钟满窗约 3300 点（序列化 ~130KB），2s 一写太重 → 10s 一次。
       这套 localStorage 只是原生历史（scopeHistory）的兜底，丢 10s 无影响。 */
    if (now - scopeLastSaveAt >= 10000) { scopeLastSaveAt = now; scopeSave(); }
  }

  function renderScope(st) {
    if (!st) st = {};
    // 实时状态行
    scopeSetTxt('scopeConn', st.connected ? '已连接' : (st.running ? '未连接' : '守护未开'));
    /* ★ 3.15.104：这格显示**判定值**（judged），与「判定曲线」同源 —— 你现在看到的就是自动控车比较的那个数。 */
    scopeSetTxt('scopeRssi', (st.rssiFilt != null) ? (Math.round(st.rssiFilt) + ' dBm') : '--');
    scopeSetTxt('scopeState', st.state || '--');
    /* ★ 3.15.110：车机完整 MAC（用户要求「蓝牙信号波右边显示完整的mac地址」）。 */
    scopeSetTxt('scopeMac', st.mac ? String(st.mac) : '未绑定');
    // ★★★ 3.15.91：触发标注以原生为准（原生在判定达成时记录，前端只回显）。
    if (st.triggers && Array.isArray(st.triggers)) scopeTriggers = st.triggers;
    var _dk = $('swDiagKeep');
    if (_dk) _dk.classList.toggle('on', !!diagKeep);

    // 波形缓冲：raw = 瞬时采样（全量不过滤），filt = **判定实际用的净化值**。
    // ★ 3.15.104 修：filt 原来取 st.rssiAvg（功率域平均窗 med）—— 它不参与判定！
    //   结果实时那段曲线画的不是判决依据（只有从原生历史读回的那段是 judged）。现改取 st.rssiFilt。
    var raw = st.rssi, filt = st.rssiFilt;
    var rawOk = (typeof raw === 'number' && raw <= -1 && raw >= -120);
    var filtOk = (typeof filt === 'number' && filt <= -1 && filt >= -120);
    /* ★★★ 3.15.113（反馈 2026-10-14：「蓝牙断开的时候，示波器还是有曲线，这个不对」）：
       断开 = 没有活样本 ⇒ 不再喂点，并把实时曲线整条清掉（空屏只留网格）。
       根因：断开后原生下发 rssi=-100（哨兵值），旧代码 rawOk（-120~-1）把它当真样本，
       于是 -100dBm 底线平线一直画；45s 广播陈旧窗内更是把最后一个值冻成平线拖 10 分钟。 */
    var _conn = (st.connected === true) || (st.connected === undefined && st.state === 'near');
    if (!_conn) {
      if (scopeBuf.length) scopeBuf.length = 0;
    } else if (rawOk || filtOk) {
      scopePush({ t: Date.now(), raw: rawOk ? raw : null, filt: filtOk ? filt : null });
    } else {
      scopePush({ t: Date.now(), raw: SCOPE_BOT, filt: SCOPE_BOT });
    }

    /* ★ 3.16.12（反馈「删除关于媒体蓝牙在示波器的显示」）：
       媒体曲线缓冲填充（scopeMediaBuf）与「媒体」状态格文本（scopeSetTxt('scopeMedia', …)）
       已整块删除 —— 示波器不再有任何媒体蓝牙相关显示。 */

    /* ★★★ 3.16.5：画图本身抛错**不许**掀掉调用方（onBleState 推送 / scopePageEnter 钩子）。
       3.16.2~3.16.4 就是一个 scopeDraw 内的未声明变量抛 ReferenceError，沿
       scopeDraw → renderScope → scopePageEnter → showPage 的 catch 一路穿出去，
       把页面钩子后半段（call('advParams') / startScopeLoop()）整个废掉
       ⇒ 波形空白 **且** 采样调整卡永远「读取中…」。这里兜住，最坏只丢一帧波形。 */
    if (curPage === 'ble') { try { scopeDraw(st); } catch (eDraw) { warn('scopeDraw', eDraw); } }
  }

  function scopeY(v, h) {
    var y = h * (v - SCOPE_TOP) / (SCOPE_BOT - SCOPE_TOP);
    return Math.max(0, Math.min(h, y));
  }

  function scopeDraw(st) {
    var cv = $('scopeCanvas'); if (!cv) return;
    var dpr = window.devicePixelRatio || 1;
    var w = cv.clientWidth || 300, h = cv.clientHeight || 150;
    if (w <= 0 || h <= 0) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var plotW = w - SCOPE_PAD_L;
    var plotH = h - SCOPE_PAD_B;
    if (plotW <= 10 || plotH <= 10) return;

    // ── Y 轴：刻度数字 + 横网格线 ──
    //   ★ 1.82（用户：「Y轴文字不要叠在图内，列在网格最左侧Y轴的左侧，但不要出画布；
    //   删除-40以上的行、-100以下的行」）：
    //   ① 刻度由 -30~-100 收窄为 -40~-100（删 -30；-100 以下本就无刻度）；
    //   ② 文字回到网格左侧、右对齐（SCOPE_PAD_L=28 收窄版，不出画布），
    //      撤销 1.81 的「叠画在绘图区内」方案。
    //   SCOPE_TOP=-20 / SCOPE_BOT=-110 数据轴范围不变，仅显示刻度收窄。
    //   ★ 1.83（用户：「网格线X轴绘至-40~-100即可，删除多余的，YX轴形成闭合的网格线」）：
    //   绘图「网格框」收缩为刻度区间 [-40, -100]：
    //   boxTop = -40 所在横线，boxBot = -100 所在横线；
    //   ① 竖向时间网格线只画 boxTop → boxBot（删掉上下超出刻度区的多余段）；
    //   ② 网格框四边补全（左右各一条竖边），与 -40/-100 两条横线围成闭合矩形。
    //   ★ 1.84（用户：「横向刻度线改为 -30~-110 九档」）：
    //   SCOPE_TICKS 恢复/扩展为 [-30, -40, …, -100, -110] 九档；
    //   boxTop=-30 横线、boxBot=-110 横线（恰为 SCOPE_BOT，即绘图区底缘），
    //   闭合网格框与竖网格线区间随之下扩。
    var SCOPE_TICKS = [-30, -40, -50, -60, -70, -80, -90, -100, -110];
    var boxTop = Math.round(scopeY(SCOPE_TICKS[0], plotH)) + 0.5;                     // -30 横线
    var boxBot = Math.round(scopeY(SCOPE_TICKS[SCOPE_TICKS.length - 1], plotH)) + 0.5; // -110 横线
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (var ti = 0; ti < SCOPE_TICKS.length; ti++) {
      var g = SCOPE_TICKS[ti];
      var gy = Math.round(scopeY(g, plotH)) + 0.5;
      ctx.strokeStyle = 'rgba(128,140,160,.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(SCOPE_PAD_L, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(150,162,182,.9)';
      ctx.fillText(String(g), SCOPE_PAD_L - 4, gy);
    }

    // ── X 轴：时间刻度 + 竖网格线（★ 3.15.104：按**视图窗口**，可捏合缩放 / 拖动平移）──
    //   spanMs = 当前显示时长（用户缩放决定）；t1 = 视窗右边界（跟随最新 or 用户拖到的位置）。
    var n = scopeBuf.length;
    var lastT = n ? scopeBuf[n - 1].t : Date.now();
    var firstT = n ? scopeBuf[0].t : (lastT - SCOPE_WINDOW_MS);
    var spanMs = Math.max(SCOPE_VIEW_MIN_MS, Math.min(SCOPE_WINDOW_MS, scopeViewSpan));
    var t1 = (scopeViewEnd > 0) ? scopeViewEnd : lastT;
    if (t1 > lastT) t1 = lastT;
    var minEnd = Math.min(firstT + spanMs, lastT);
    if (t1 < minEnd) t1 = minEnd;
    var t0 = t1 - spanMs;
    var follow = (scopeViewEnd <= 0);
    var spanSec = spanMs / 1000;
    // 刻度间隔：让可视区落在 4~6 格（10 分钟窗时 60s/格，2 分钟窗时 30s/格）
    var STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300];
    var stepSec = STEPS[STEPS.length - 1];
    for (var si = 0; si < STEPS.length; si++) {
      if (spanSec / STEPS[si] <= 6) { stepSec = STEPS[si]; break; }
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(150,162,182,.9)';
    for (var ageSec = 0; ageSec <= spanSec + 0.001; ageSec += stepSec) {
      var tx = Math.round(SCOPE_PAD_L + (1 - ageSec / spanSec) * plotW) + 0.5;
      ctx.strokeStyle = 'rgba(128,140,160,.10)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      /* ★ 1.83：竖网格线只画 -40~-100 网格框内的一段（boxTop → boxBot），
         删掉原「0 → plotH」超出刻度区的上下多余部分。 */
      ctx.moveTo(tx, boxTop);
      ctx.lineTo(tx, boxBot);
      ctx.stroke();
      if (ageSec === 0 && !follow) continue;   // 平移后右缘已不是「现在」，不标
      /* ★ 1.81：两端对齐后边缘刻度（左缘最旧 / 右缘「现在」）居中文字会裁出画布，
         统一钳制到 [14, w-14] 内再画，保证完整可读。 */
      var lx = Math.max(14, Math.min(w - 14, tx));
      ctx.fillText((ageSec === 0) ? '现在' : ('-' + scopeFmtDur(ageSec * 1000)), lx, plotH + 3);
    }
    /* ★ 1.83：闭合网格框 —— 左右两条竖边（Y 轴侧 x=SCOPE_PAD_L，右缘 x=w）
       与 -40/-100 两条横线（上方 for 循环已画）围成完整矩形。 */
    ctx.strokeStyle = 'rgba(128,140,160,.30)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(SCOPE_PAD_L, boxTop, w - SCOPE_PAD_L, boxBot - boxTop);
    ctx.stroke();
    // 左上角：当前视图跨度 / 已存数据跨度（一眼知道缩放到哪一档）
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(150,162,182,.72)';
    ctx.fillText('视图 ' + scopeFmtDur(spanMs) + ' · 数据 ' + scopeFmtDur(lastT - firstT),
                 SCOPE_PAD_L + 3, 2);

    // ── 阈值线：进入(绿实线) / 离开(橙虚线) ──
    var en = Number(st.rssiEnter != null ? st.rssiEnter : -70);
    var ex = Number(st.rssiExit != null ? st.rssiExit : -80);
    /* ★ 3.16.12（反馈「删除关于媒体蓝牙在示波器的显示」）：
       媒体抑制阈值 `md`（及示波器上那条紫线、拖动它的手势）已整块删除 ——
       示波器只剩「进入阈值(绿) / 离开阈值(橙)」两条线。 */
    /* ★ 3.15.94：长按拖动阈值时实时预览（拖动值临时盖掉原值，松手落盘）。 */
    if (dragOn) {
      if (dragWhich === 'enter') en = dragVal;
      else if (dragWhich === 'exit') ex = dragVal;
    }
    function thresh(v, color, dash) {
      var yy = scopeY(v, plotH);
      if (yy < 0 || yy > plotH) return;
      ctx.strokeStyle = color; ctx.lineWidth = 1.3;
      if (dash) ctx.setLineDash(dash); else ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(SCOPE_PAD_L, yy); ctx.lineTo(w, yy); ctx.stroke();
      ctx.setLineDash([]);
    }
    thresh(en, 'rgba(63,208,127,.9)', null);
    thresh(ex, 'rgba(255,180,84,.9)', [6, 4]);
    /* ★ 3.16.12：媒体抑制阈值紫线（thresh(md, …)）已删除，这里只剩进入 / 离开两条线。 */
    /* ★ 3.15.104：拖动阈值时在线上方实时显示当前 dBm —— 拖动过程的即时反馈。 */
    if (dragOn) {
      var dyy = scopeY(dragVal, plotH);
      var tyy = (dyy < 14) ? (dyy + 24) : (dyy - 3);
      ctx.font = 'bold 10px system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = (dragWhich === 'enter') ? 'rgba(63,208,127,.95)' : 'rgba(255,180,84,.95)';
      ctx.fillText(dragVal + ' dBm', w - 6, tyy);
    }

    // ── 波形：原始采样（淡线，全量不过滤）+ 滤波曲线（亮线，App 实际判定用）──
    if (n >= 2) {
      var xOf = function (t) { return SCOPE_PAD_L + (1 - (t1 - t) / spanMs) * plotW; };
      /* ★ 3.16（反馈「波形长出坐标系了」）：scopeBuf 存 10 分钟、默认只显示 2 分钟，
         缩放/平移后视窗外（更早或更新）的点 xOf 会算到绘图区外，画到 Y 轴刻度字上、
         甚至出画布。这里把波形裁剪到绘图区（左 SCOPE_PAD_L → 右 w，上 0 → 下 plotH）。 */
      ctx.save();
      ctx.beginPath();
      ctx.rect(SCOPE_PAD_L, 0, plotW, plotH);
      ctx.clip();
      // 原始采样点（全量，无滤波）
      ctx.strokeStyle = 'rgba(120,170,255,.35)';
      ctx.lineWidth = 1;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      var started = false;
      for (var i = 0; i < n; i++) {
        var p = scopeBuf[i];
        if (p.raw == null || p.raw === 0) { started = false; continue; }  /* 0=失联断点(3.16.0) */
        var px = xOf(p.t), py = scopeY(p.raw, plotH);
        if (!started) { ctx.moveTo(px, py); started = true; }
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      // 滤波曲线（App 拿去判定靠近/远离的那个值）
      ctx.strokeStyle = 'rgba(59,158,255,.95)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      started = false;
      for (var j = 0; j < n; j++) {
        var q = scopeBuf[j];
        if (q.filt == null || q.filt === 0) { started = false; continue; }  /* 0=失联断点(3.16.0) */
        var fx = xOf(q.t), fy = scopeY(q.filt, plotH);
        if (!started) { ctx.moveTo(fx, fy); started = true; }
        else ctx.lineTo(fx, fy);
      }
      ctx.stroke();
      // ★★★ 3.16.x（反馈「波形采样明显不对」）：原始采样**逐点标记**。
      //   根因：原始线是 1px + alpha0.35 的淡线，紧挨着画在它上层的判定曲线（2px + alpha0.95）
      //   在两者数值接近的稳定段会把淡线**整段盖住** ⇒ 看上去「原始采样稀疏/缺失」，
      //   实际每帧都有点（日志实测广播 ~4Hz，raw 与 judged 逐帧都有值）。
      //   补一层小圆点（画在最上层），每个采样点都可见，也便于直接核对真实采样密度。
      ctx.fillStyle = 'rgba(255,205,120,.9)';
      for (var ri = 0; ri < n; ri++) {
        var rp = scopeBuf[ri];
        if (rp.raw == null || rp.raw === 0) continue;
        ctx.beginPath();
        ctx.arc(xOf(rp.t), scopeY(rp.raw, plotH), 1.5, 0, 6.2832);
        ctx.fill();
      }

      /* ★ 3.16.12（反馈「删除关于媒体蓝牙在示波器的显示」）：
         媒体蓝牙曲线（紫线）绘制已整块删除。 */
      ctx.restore();
    }

    // ── 触发标注：判定达成（本该发解锁/上锁）的时刻，画竖虚线 + 顶部标签 ──
    //   没开自动控制时也只标注、不发任何指令（发不发由原生 autoAction 开关决定，与本标注解耦）。
    if (scopeTriggers.length) {
      for (var k = 0; k < scopeTriggers.length; k++) {
        var tg = scopeTriggers[k];
        if (!tg || typeof tg.t !== 'number') continue;
        if (tg.t < t0 || tg.t > t1) continue;
        var txx = SCOPE_PAD_L + (1 - (t1 - tg.t) / spanMs) * plotW;
        var isUnlock = tg.action === 'unlock';
        var col = isUnlock ? 'rgba(63,208,127,.95)' : 'rgba(255,148,77,.95)';
        ctx.strokeStyle = col; ctx.lineWidth = 1.4;
        ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(txx, 4); ctx.lineTo(txx, plotH); ctx.stroke();
        ctx.setLineDash([]);
        var tgLabel = isUnlock ? '解锁' : '上锁';
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = col;
        ctx.fillText(tgLabel, txx, 5);
      }
    }
  }

  /* ★★★ 3.15.94：示波器采样调整 —— 全部采样参数（扫描 scan.* + 滤波 prox.*），
     标题 + 输入框：不限定值、不带说明。数据由原生 advParams 全量下发（onAdvParams 回推）。 */
  /* ★★★ 3.15.98（反馈）：只留「调了真有区别」的参数，分两模块：
     · sig  信号 —— 波形好不好看、判定源断不断流；
     · sens 自动灵敏度 —— 解锁/锁车什么时候触发、会不会误触发。
     其余（扫描自愈、通知刷新、列表有效期、过滤方式、回归窗口等）只对调试有意义，不再显示。 */
  var TUNE_ITEMS = {
    sig: [
      { k: 'scan.advFallbackMs', name: '信号有效时长', tip: '一帧广播信号能顶多久。调大＝车机广播稀疏也不掉线（波形更连续），但人走远后锁车变慢；调小＝反应快，但广播一慢就断流。' },
      { k: 'prox.emaAlpha', name: '信号平滑度', tip: '判定用的信号值有多跟手。调大＝信号一变就认（走近解锁快），但容易被跳变带着走；调小＝更稳，代价是走近了要等一会儿才判定。' },
      { k: 'prox.outlierDb', name: '抗干扰强度', tip: '多大的跳变算干扰、不给它进判定。调小＝更抗干扰，但你快速走近时也可能被当干扰压住；调大＝更灵敏。' },
      { k: 'keepalive.screenScan', name: '息屏保活', tip: '锁屏/息屏时只要车在身边就保持扫描不间断，靠近解锁/离开锁车照常触发。开＝息屏也可用，一晚多耗约5%~10%电；关＝省电，但息屏一段时间后判定会失效。' }
    ],
    sens: [
      { k: 'prox.stepJumpDb', name: '突变过滤', tip: '单步跳变门限：相邻两个净化样本差超过这个 dB 就判为突变并拦掉（手机翻面/反射/旁边别的蓝牙源）。与「走近平滑门限／走远平滑门限」叠加成「平滑穿越」的双条件：单步跨步与弯折都要过。调大＝更宽松、更灵敏；调小＝更严，可能连真·快速走近也拦下。' },
      { k: 'prox.curvFilterDb', name: '波形曲率平滑', tip: '「曲率加在波形过滤上」：新样本与前两点弯折过大就向上一帧回拉，突变点不再画成尖峰——这是改波形本身，不是判定时事后拦。调大＝更少抑制（波形更原始）；调小＝抑制更狠（可能把真·快步走近也压平）。样本不足 3 帧时不生效。' },
      { k: 'prox.curvNearMaxDb', name: '走近平滑门限', tip: '解锁方向：平滑上穿进入阈值那一步，弯折超过这个 dB 就判为突变、不解锁。走近是连续路径，弯折本就小，门限可收紧。调大＝更宽松（解锁更跟手）；调小＝更严（拦更多疑似毛刺）。' },
      { k: 'prox.curvFarMaxDb', name: '走远平滑门限', tip: '锁车方向：下穿离开阈值那一步，弯折超过这个 dB 才算突变。人离开车是「衰减＋遮挡＋多径」，弯折天然比走近大得多——门限须比「走近平滑门限」宽，否则真走远会被误拦、锁不了车。调大＝更宽松（锁车更快）；调小＝更严（可能漏锁）。' },
      { k: 'scan.connLostLockMs', name: '没信号多久锁车', tip: '广播没帧多久才算你走远了并锁车（“完全没信号”的兜底；真走远由“信号逐步变弱”判定，不走这里）。实际宽限＝本值与“新鲜期+一个广播周期”取大（默认 60s）——新鲜期内的帧还算有效样本，早于它锁车就是逻辑矛盾。调大＝更不怕丢帧（不误锁）。' },
      { k: 'scan.autoActionCooldownMs', name: '两次动作间隔', tip: '两次自动动作的最小间隔，防信号抖动连发指令。调大＝更稳；调小＝动作更跟手。' },
      { k: 'prox.farConfirmMs', name: '锁车确认时长', tip: '锁车持续确认：信号要持续低于离开阈值这么久才真锁车（防兜里遮挡造成的缓慢下降误锁——降下去又回来的不算走远）。调大＝更不怕遮挡，真走远后锁车稍慢；0＝信号一超阈就锁。只作用于锁车，解锁不受影响。' },
      { k: 'scan.lockCooldownMs', name: '两次锁车间隔', tip: '两次成功自动锁车的最小间隔（熄火/关车窗不可逆，绝不允许连做；防双实例重复触发补刀）。调大＝更稳；调小＝锁车更跟手；0＝不限制。' },
    ]
  };

  function scopeRenderParams(raw) {
    var boxSig = $('tuneSig'), boxSens = $('tuneSens');
    if (!boxSig || !boxSens) return;
    var r = json(raw, {}) || {};
    if (r.error || !r.groups) return;
    var aeKey = null;
    var ae = document.activeElement;
    if (ae && ae.closest) { var _row = ae.closest('.tune-row'); if (_row) aeKey = _row.getAttribute('data-key'); }
    /* 原生全量参数摊平：key → item（只挑白名单里要显示的） */
    var flat = {};
    r.groups.forEach(function (g) {
      (g.items || []).forEach(function (it) { if (it && it.key) flat[it.key] = it; });
    });
    function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
    /* ★ 2026-10-17：布尔型参数（息屏保活）在界面上显示「开 / 关」而不是 1 / 0，
       提交时再翻回 1 / 0 —— 原生 advSet 两种写法都认（1/0、开/关、on/off）。 */
    function dispVal(k, v) {
      if (k === 'keepalive.screenScan') return (String(v) === '1' || String(v) === '开') ? '开' : '关';
      return v;
    }
    function render(list, box) {
      var h = '';
      list.forEach(function (d) {
        var it = flat[d.k];
        if (!it) return;
        h += '<div class="tune-row" data-key="' + esc(it.key) + '">' +
             '<div class="tune-line"><span class="tune-k">' + esc(d.name || it.label) + '</span>' +
             '<input class="tune-input" type="text" inputmode="decimal" value="' + esc(dispVal(it.key, it.value)) + '" autocomplete="off"></div>' +
             '<div class="tune-tip">' + esc(d.tip) + '</div></div>';
      });
      if (h) box.innerHTML = h;
    }
    render(TUNE_ITEMS.sig,  boxSig);
    render(TUNE_ITEMS.sens, boxSens);
    if (aeKey) {
      var keep = document.querySelector('.tune-row[data-key="' + aeKey + '"] .tune-input');
      if (keep) keep.focus();
    }
  }

  /* 输入框 change → 原生 advSet（改完即生效）。事件委托，一次绑定。 */
  (function initTuneBody() {
    var box = $('scopeTuneBody');
    if (!box) return;
    box.addEventListener('change', function (e) {
      var tgt = e.target;
      if (!tgt || !tgt.classList || !tgt.classList.contains('tune-input')) return;
      var row = tgt.closest('.tune-row'); if (!row) return;
      var v = (tgt.value || '').trim();
      if (v === '') return;
      var key = row.getAttribute('data-key');
      if (key === 'keepalive.screenScan') v = (v === '开' || v === '1' || v === 'on') ? '1' : '0';
      var r = {};
      try { r = json(call('advSet', key, v), {}) || {}; } catch (e2) { r = {}; }
      if (r.ok === false) {
        toast('没保存：' + (r.error || '参数不合法'), 'err');
        return;
      }
      toast('已保存', 'ok');
      /* 原生会回推 onAdvParams 做一次规范化回显（如越界值被夹到边界），这里补一次兜底。 */
      try { scopeRenderParams(call('advParams')); } catch (e3) {}
    });
  })();

  /* ★★★ 3.15.104（反馈「拖动连贯性很差 会断触」）：示波器手势重写。
     · 阈值拖动：长按 450ms 抓线 → 竖向实时预览 → 松手落盘。
       **断触根因**：旧代码在 450ms 后才 setPointerCapture —— 这段空窗里浏览器可能已经
       把手势判给页面滚动并发 pointercancel，此后 move 事件不再回来。现在改为
       **pointerdown 当场 capture**，并加 lostpointercapture 兜底收尾。
     · 平移：单指横向拖动（|dx|>12 且 |dx|>|dy|）→ 视窗左右移动。
     · 缩放：双指捏合 → 以两指中点对应时刻为锚，15 秒 ~ 10 分钟。
     · 双击：还原 2 分钟视图并恢复跟随最新。
     竖向单指滑动不拦截 → 页面照常滚动（touch-action:pan-y）。 */
  var dragOn = false, dragWhich = '', dragVal = -70, dragMoved = false;
  var dragHoldTimer = null, dragDownX = 0, dragDownY = 0;

  function scopeYtoDb(y, plotH) {
    var v = SCOPE_TOP + (y / plotH) * (SCOPE_BOT - SCOPE_TOP);
    return Math.round(Math.max(SCOPE_BOT, Math.min(SCOPE_TOP, v)));
  }

  (function initScopeGesture() {
    var cv = $('scopeCanvas');
    if (!cv) return;
    var pointers = {};        // pointerId → {x,y}
    var nPtr = 0;
    var pinching = false, pinchStartDist = 1, pinchStartSpan = 0, pinchAnchorT = 0;
    var panning = false, panStartX = 0, panStartEnd = 0;
    var lastTapAt = 0, lastTapX = 0, lastTapY = 0;

    function plotW() { return (cv.clientWidth || 300) - SCOPE_PAD_L; }
    function plotH() { return (cv.clientHeight || 174) - SCOPE_PAD_B; }
    function yOf(v) { var h = plotH(); return h * (v - SCOPE_TOP) / (SCOPE_BOT - SCOPE_TOP); }
    function nowEnd() { var n = scopeBuf.length; return n ? scopeBuf[n - 1].t : Date.now(); }
    function curEnd() { return (scopeViewEnd > 0) ? scopeViewEnd : nowEnd(); }
    function ptrList() { var a = []; for (var k in pointers) a.push(pointers[k]); return a; }
    function clampSpan(v) { return Math.max(SCOPE_VIEW_MIN_MS, Math.min(SCOPE_WINDOW_MS, v)); }
    /* 右边界夹在「数据范围内」；拖到贴近最新 → 恢复跟随（scopeViewEnd = 0）。 */
    function clampEnd(t1) {
      var n = scopeBuf.length;
      var lastT = n ? scopeBuf[n - 1].t : Date.now();
      var firstT = n ? scopeBuf[0].t : (lastT - SCOPE_WINDOW_MS);
      if (t1 >= lastT - 500) { scopeViewEnd = 0; return; }
      var minEnd = Math.min(firstT + clampSpan(scopeViewSpan), lastT);
      scopeViewEnd = Math.max(minEnd, Math.min(lastT, t1));
    }
    function redraw() { if (lastBleSt) scopeDraw(lastBleSt); }
    function clearHold() { if (dragHoldTimer) { clearTimeout(dragHoldTimer); dragHoldTimer = null; } }
    function endDrag() {
      if (!dragOn) return;
      dragOn = false;
      if (dragMoved) {
        var _fn = (dragWhich === 'enter') ? 'setRssiEnter' : 'setRssiExit';
        try { call(_fn, String(dragVal)); } catch (e2) {}
        var _nm = (dragWhich === 'enter') ? '进入阈值' : '离开阈值';
        toast(_nm + ' = ' + dragVal + ' dBm', 'ok');
        try { haptic('light'); } catch (e2) {}
      }
      dragWhich = '';
    }
    function dropPointer(e) {
      if (pointers[e.pointerId]) { delete pointers[e.pointerId]; nPtr = Math.max(0, nPtr - 1); }
    }
    function releaseAll(e) {
      dropPointer(e);
      clearHold();
      if (dragOn) endDrag();
      pinching = false;
      panning = false;
      redraw();
    }

    cv.addEventListener('pointerdown', function (e) {
      pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      nPtr++;
      try { cv.setPointerCapture(e.pointerId); } catch (e2) {}   // ★ 当场捕获：断触根因修复
      if (nPtr >= 2) {
        /* 双指 → 缩放；取消长按与阈值拖动 */
        clearHold();
        if (dragOn) endDrag();
        panning = false;
        var ps = ptrList();
        var ddx = ps[0].x - ps[1].x, ddy = ps[0].y - ps[1].y;
        pinchStartDist = Math.max(1, Math.sqrt(ddx * ddx + ddy * ddy));
        pinchStartSpan = clampSpan(scopeViewSpan);
        var rect = cv.getBoundingClientRect();
        var midX = (ps[0].x + ps[1].x) / 2;
        var frac = Math.max(0, Math.min(1, (midX - rect.left - SCOPE_PAD_L) / Math.max(1, plotW())));
        pinchAnchorT = curEnd() - (1 - frac) * pinchStartSpan;   // 锚点 = 手指中点下的那一刻
        pinching = true;
        return;
      }
      if (nPtr !== 1 || dragOn) return;
      /* 双击 → 还原 2 分钟视图 */
      var tnow = Date.now();
      if (tnow - lastTapAt < 300 &&
          Math.abs(e.clientX - lastTapX) < 40 && Math.abs(e.clientY - lastTapY) < 40) {
        lastTapAt = 0;
        scopeViewSpan = SCOPE_VIEW_DEFAULT_MS;
        scopeViewEnd = 0;
        try { haptic('light'); } catch (e2) {}
        toast('波形视图已还原（2 分钟）');
        redraw();
        return;
      }
      lastTapAt = tnow; lastTapX = e.clientX; lastTapY = e.clientY;
      /* 长按 450ms → 抓最近的阈值线（超过 30px 不抓，避免波形中间误触） */
      var st = lastBleSt || {};
      var en = Number(st.rssiEnter != null ? st.rssiEnter : -70);
      var ex = Number(st.rssiExit != null ? st.rssiExit : -80);
      var rect2 = cv.getBoundingClientRect();
      var y = e.clientY - rect2.top;
      var dEn = Math.abs(y - yOf(en)), dEx = Math.abs(y - yOf(ex));
      /* ★ 3.16.12：媒体阈值紫线已删除 ⇒ 只剩 进入 / 离开 两条线参与抓取。 */
      var which = 'enter', near = dEn;
      if (dEx < near) { which = 'exit'; near = dEx; }
      var startVal = (which === 'enter') ? en : ex;
      dragDownX = e.clientX; dragDownY = e.clientY;
      dragHoldTimer = setTimeout(function () {
        dragHoldTimer = null;
        if (nPtr !== 1) return;              // 期间来了第二指 / 手指已抬 → 不激活
        if (near > 30) { toast('请长按绿色（进入）/ 橙色（离开）阈值线拖动'); return; }
        dragOn = true; dragWhich = which; dragVal = startVal; dragMoved = false;
        try { haptic('medium'); } catch (e2) {}
        toast(which === 'enter' ? '拖动设定：进入阈值' : '拖动设定：离开阈值');
      }, 450);
    });

    cv.addEventListener('pointermove', function (e) {
      if (pointers[e.pointerId]) { pointers[e.pointerId].x = e.clientX; pointers[e.pointerId].y = e.clientY; }
      /* ① 双指捏合缩放 */
      if (pinching && nPtr >= 2) {
        var ps = ptrList();
        var ddx = ps[0].x - ps[1].x, ddy = ps[0].y - ps[1].y;
        var dist = Math.max(1, Math.sqrt(ddx * ddx + ddy * ddy));
        scopeViewSpan = clampSpan(pinchStartSpan * (pinchStartDist / dist));
        var rect = cv.getBoundingClientRect();
        var midX = (ps[0].x + ps[1].x) / 2;
        var frac = Math.max(0, Math.min(1, (midX - rect.left - SCOPE_PAD_L) / Math.max(1, plotW())));
        clampEnd(pinchAnchorT + (1 - frac) * scopeViewSpan);
        e.preventDefault();
        redraw();
        return;
      }
      /* ② 阈值拖动（capture 已在 down 时建立，越界也不丢事件） */
      if (dragOn) {
        var rect2 = cv.getBoundingClientRect();
        dragVal = scopeYtoDb(e.clientY - rect2.top, plotH());
        dragMoved = true;
        e.preventDefault();
        redraw();
        return;
      }
      if (nPtr !== 1) return;
      /* ③ 长按未激活：越过容差 → 取消长按；横向为主 → 转平移 */
      if (dragHoldTimer) {
        var mx = e.clientX - dragDownX, my = e.clientY - dragDownY;
        if (Math.abs(mx) > 14 || Math.abs(my) > 26) {
          clearHold();
          if (Math.abs(mx) > 12 && Math.abs(mx) > Math.abs(my)) {
            panning = true; panStartX = e.clientX; panStartEnd = curEnd();
          }
        }
      }
      /* ④ 单指平移 */
      if (panning) {
        var f = (panStartX - e.clientX) / Math.max(1, plotW());
        clampEnd(panStartEnd + f * clampSpan(scopeViewSpan));
        e.preventDefault();
        redraw();
      }
    });

    cv.addEventListener('pointerup', function (e) {
      if (dragOn) { endDrag(); clearHold(); dropPointer(e); pinching = false; panning = false; redraw(); return; }
      dropPointer(e);
      clearHold();
      if (nPtr < 2) pinching = false;
      if (nPtr === 0) panning = false;
    });
    cv.addEventListener('pointercancel', releaseAll);
    cv.addEventListener('lostpointercapture', releaseAll);
    /* 拖动/缩放/平移期间拦掉页面滚动与浏览器手势接管（非 passive 才有 preventDefault 权） */
    cv.addEventListener('touchmove', function (e) {
      if (dragOn || pinching || panning) e.preventDefault();
    }, { passive: false });
  })();

  /* 原生 → JS 回调：全量参数（进页拉取 / 每次改动后回推）→ 采样调整卡渲染。 */
  if (window.Q) window.Q.onAdvParams = function (s) { scopeRenderParams(s); };

  (function initScope() {
    // ★★★ 3.15.94（反馈）：示波器常驻蓝牙页首卡（原弹层 + 入口按钮已撤）。
    //   进蓝牙页：拉原生历史波形 → 启动自驱渲染循环；离开蓝牙页：停循环、波形落盘。
    //   恒扫（WakeLock）只由「息屏取样本」开关决定 —— 看示波器时人在亮屏，不需要息屏采样。
    try { diagKeep = (localStorage.getItem('scope.diagKeep') === '1'); } catch (e) {}
    function syncDiag() {
      try { call('scopeKeepAwake', diagKeep ? '1' : '0'); } catch (e) {}
    }
    // ★ 示波器自驱渲染循环 —— 不依赖 onBleState 推送，推送断了波形也不冻结。
    var scopeTimer = null;
    function startScopeLoop() {
      stopScopeLoop();
      scopeTimer = setInterval(function () {
        try { renderScope(json(call('bleState'), {}) || {}); } catch (e) {}
      }, 200);
    }
    function stopScopeLoop() {
      if (scopeTimer) { clearInterval(scopeTimer); scopeTimer = null; }
    }
    scopePageEnter = function () {
      var _st0 = lastBleSt || json(call('bleState'), {}) || {};
      /* ★ 3.15.113：蓝牙没连着 ⇒ 不读历史波形（原生缓冲/localStorage 里都是断开前的旧点，
         读出来再被 renderScope 清掉只会闪一下；没连着从空屏开始，符合「断开无曲线」）。
         连着才恢复历史 —— 「划掉后台不丢波形」照旧。 */
      var _live = (_st0.connected === true) || (_st0.connected === undefined && _st0.state === 'near');
      var _hist = _live ? scopeLoadNative() : null;   // ★ 3.15.91：优先读原生（划掉后台不丢波形）
      scopeBuf = (_hist && _hist.buf && _hist.buf.length) ? _hist.buf : (_live ? (scopeLoad() || []) : []);
      scopeTriggers = (_hist && _hist.triggers) || [];
      // ★ 3.16.12（反馈「删除关于媒体蓝牙在示波器的显示」）：
      //   媒体曲线缓冲恢复（scopeMediaBuf = …）已删除 —— 不再有媒体那条线，历史里也没有 media 段。
      /* ★ 3.16.5：renderScope 单独兜一层 —— 它是页面钩子里最先跑的一步，
         它抛异常会把后面 advParams / startScopeLoop 一起带走（历史事故见上）。 */
      try { renderScope(_st0); } catch (e0) { warn('scopePageEnter', e0); }
      /* ★ 2026-10-17（用户「波形采样调整数据一致显示读取中」）：
         原生 advParams 是**同步返回**的，从来不会主动推 onAdvParams ——
         旧代码只 call 不接返回值，参数永远进不了渲染函数，卡片恒「读取中」。
         这里把返回值直接喂给 scopeRenderParams；推送通道保留（改参数后原生可主动刷）。 */
      try { scopeRenderParams(call('advParams')); } catch (e) {}
      startScopeLoop();
    };
    scopePageLeave = function () {
      stopScopeLoop();
      scopeSave();       // ★ 离页把最后一段波形落盘
    };
    // 息屏取样本：开 = 持 WakeLock + 恒扫（即使不在蓝牙页、屏幕熄灭，也持续采 RSSI）
    var dk = $('swDiagKeep');
    if (dk) dk.addEventListener('click', function () {
      diagKeep = !diagKeep;
      try { localStorage.setItem('scope.diagKeep', diagKeep ? '1' : '0'); } catch (e) {}
      this.classList.toggle('on', diagKeep);
      haptic(diagKeep ? 'light' : 'medium');
      syncDiag();
      toast(diagKeep ? '息屏取样已开启：息屏也持续采样' : '息屏取样已关闭', 'ok');
    });
    // 开机对齐一次恒扫状态（原生 diagMode 自带持久化，这里同步开关语义）
    syncDiag();
  })();

  /* ═══════════ 原生玻璃壳同步（2.05L，借腾势包的沉浸光感） ═══════════
     顶栏三颗按钮 + 底栏已经搬进 ArkUI：材质由系统的 uiMaterial 画，
     WebView 里的 backdrop-filter 做不到那种"取景 + 高光 + 增饱和"的观感。
     H5 这边只做四件事：
       ① 告诉原生"当前是哪一页 / 深浅 / 音效 / 材质档"（合并上报，滚动中不发）；
       ② 暴露 __nativeGo / __setInsets / __onSysDark，让壳能驱动页面、推避让区、推系统深浅色；
       ③ 把 .topbar 搬进内容流（标题跟着内容滚），右侧三颗按钮交给原生；
       ④ 管住"沉浸光感"两个偏好：开关 + 5 档强度（落在 localStorage）。
     ⚠ 非原生壳（浏览器预览）时 chromeReady 拿不到 ⇒ 直接 return，CSS 版顶栏/底栏兜底。 */
  (function nativeChrome() {
    var probe = json(call('chromeReady'), null);
    if (!probe || probe.native !== true) { return; }
    var h = document.documentElement;
    h.classList.add('native-chrome');

    /* 沉浸光感：**一个**选择器，与 HarmonyOS 系统设置同构 ——
       'strong' 强 / 'mid' 均衡 / 'weak' 弱 / 'auto' 跟随系统。
       ★ 与系统「桌面和个性化 → 沉浸光感」完全同构：三档 + 跟随系统，没有"关闭"。
       ★ 'auto' 的语义：不赋色、不指定样式 ⇒ 材质强度与配色由
         「设置 → 显示和亮度 → 沉浸光感」里的系统开关接管（官方文档明确
         "同一材质的效果，会受到系统设置应用中沉浸光感配置项的影响"）。
         其余三档是**覆盖**系统档位，给出稳定可预期的观感。 */
    var MAT_KEY = 'qinl_shell_mat';
    /* ★ 2.05L（对齐系统设置）：去掉「关闭」档 —— 系统「桌面和个性化 → 沉浸光感」
       只有 强/均衡/弱 三档，没有"关"这个选项。应用与系统保持同一套语义。 */
    var MAT_MODES = ['strong', 'mid', 'weak', 'auto'];
    var MAT_CN = { strong: '强', mid: '均衡', weak: '弱', auto: '跟随系统' };
    function matValue() {
      var v = lsGet(MAT_KEY);
      if (MAT_MODES.indexOf(v) >= 0) { return v; }
      /* 老版本存的是数字档（0 极薄 / 1 薄 / 2 标准 / 3 厚）或 'off'（关闭）：
         映射到新档位后顺手改写，避免每次进设置页都做一次判断。
         ⚠ 老映射把 0/1 都映到 'weak'、3 映到 'strong' —— 那时"强=更厚"的理解是反的，
           现在按系统语义（强=更通透）重映射：数字越大=越厚=越弱。 */
      var legacy = { '0': 'strong', '1': 'strong', '2': 'mid', '3': 'weak', 'off': 'auto' };
      if (legacy[v]) {
        lsSet(MAT_KEY, legacy[v]);
        return legacy[v];
      }
      return 'auto';
    }

    var timer = null, lastPayload = '', lastScrollAt = 0;
    function build(force) {
      /* 滚动中不发：壳每收一次就要重排，fling 里最容易被拖出掉帧 */
      if (!force && Date.now() - lastScrollAt < 400) { return; }
      var dark = h.getAttribute('data-theme') !== 'light';
      var bSnd = document.getElementById('btnSound');
      var sndOff = !!(bSnd && bSnd.classList.contains('off'));
      var payload = 'page=' + encodeURIComponent(curPage) +
        ';mode=' + encodeURIComponent(themeMode()) +
        ';dark=' + (dark ? '1' : '0') +
        ';snd=' + (sndOff ? '0' : '1') +
        ';mat=' + matValue();
      if (payload === lastPayload) { return; }
      lastPayload = payload;
      try { call('chrome', payload); } catch (e) { /* 老壳没这方法，忽略 */ }
    }
    function schedule() {
      if (timer) { return; }
      timer = setTimeout(function () { timer = null; build(); }, 90);
    }
    window.__nativeGo = function (id) { try { showPage(id); } catch (e) {} };
    /* 主题 / 材质变化专用：无视滚动闸、不等防抖 */
    window.__syncChromeFast = function () {
      lastScrollAt = 0;
      if (timer) { clearTimeout(timer); timer = null; }
      build(true);
    };
    /* 原生把真实避让区推过来（ArkWeb 的 env(safe-area-inset-*) 实测为 0） */
    window.__setInsets = function (top, bot) {
      if (typeof top === 'number' && top >= 0) { h.style.setProperty('--sat', top + 'px'); }
      if (typeof bot === 'number' && bot >= 0) { h.style.setProperty('--sab', bot + 'px'); }
    };
    /* ★ 跟随系统：系统设置里切深浅色，原生 environment 监听会立刻推过来 */
    window.__onSysDark = function (d) {
      SYS_DARK = (Number(d) === 1);
      if (themeMode() === 'system') { renderTheme(); }
    };

    /* ── 沉浸光感：强 / 均衡 / 弱 / 关闭 / 跟随系统 ──
       下方一行说明会显示：设备算力档 + 当前实际生效的强度档，
       以及「跟随系统」时提示去哪改系统设置。 */
    var matInfo = null;   // 来自原生的系统材质能力
    function loadMatInfo() {
      var raw = json(call('materialState'), null);
      if (raw && raw.ok) { matInfo = raw; }
    }
    /* 右侧标题行显示当前档位（很短），下面那行提示只在需要时出现。 */
    function matStateText() {
      var mode = matValue();
      var cn = MAT_CN[mode] || mode;
      if (mode === 'auto') {
        /* 跟随系统：实际强度由系统设置里的沉浸光感档位决定 */
        return cn + (matInfo ? '（' + matInfo.sysLevelCn + '）' : '');
      }
      if (mode === 'off') { return cn; }
      return cn;
    }
    function matNoteText() {
      var mode = matValue();
      if (!matInfo) {
        return mode === 'auto'
          ? '由系统「桌面和个性化 → 沉浸光感」控制'
          : '';
      }
      if (matInfo.supported === false) {
        return '本机不支持沉浸式材质，底栏改用半透明底色';
      }
      if (mode === 'auto') {
        /* ★ 系统路径以真机为准：设置 → 桌面和个性化 → 沉浸光感
           （「显示和亮度」里没有这一项，一开始写错了）。 */
        return '由系统「桌面和个性化 → 沉浸光感」控制';
      }
      /* ★ 真机实测结论（2.05L）：ArkUI 的 style **不是**"覆盖系统档"，
         而是与系统沉浸光感档位**叠加调制** ——
         应用选「强」而系统是「弱」时，实际通透度只有系统为「强」时的一半左右。
         （官方：「同一材质的效果，会受到系统设置应用中沉浸光感配置项的影响」）
         所以文案不能说"已覆盖系统档"，要说清两者叠加。 */
      return '实际通透度还会叠加系统档位「设置 → 桌面和个性化 → 沉浸光感」';
    }
    function paintMat() {
      var row = $('matRow');
      if (row) {
        var cur = String(matValue());
        $$('.mat-chip', row).forEach(function (b) {
          b.classList.toggle('on', b.getAttribute('data-mat') === cur);
        });
      }
      var st = $('matState');
      if (st) { st.textContent = matStateText(); }
      var note = $('matNote');
      if (note) {
        var txt = matNoteText();
        note.textContent = txt;
        note.hidden = !txt;
      }
    }
    /** 切到某个沉浸光感档位（UI 点击与外部调用共用一条路径）。 */
    function setMatMode(v, quiet) {
      if (MAT_MODES.indexOf(v) < 0) { return false; }
      lsSet(MAT_KEY, v);
      paintMat();
      window.__syncChromeFast();
      if (!quiet) {
        try { haptic('light'); } catch (e) {}
        toast('沉浸光感：' + (MAT_CN[v] || v), 'ok');
      }
      return true;
    }
    (function bindMat() {
      var row = $('matRow');
      if (row) {
        $$('.mat-chip', row).forEach(function (b) {
          b.addEventListener('click', function () {
            setMatMode(b.getAttribute('data-mat'), false);
          });
        });
      }
      loadMatInfo();
      paintMat();
    })();
    /* 供原生侧/自动化验证用：直接切档（quiet=true 不弹 toast） */
    window.__setMatMode = function (v) { return setMatMode(v, true); };
    /* 原生在页面回前台时调用：系统设置里改了沉浸光感档位后刷新这一行 */
    window.__refreshMatInfo = function () {
      loadMatInfo();
      paintMat();
    };

    /* ── 顶栏搬进内容流：标题跟着内容滚，右侧按钮交给原生 ── */
    try {
      var c = $('content');
      var tb = document.querySelector('.topbar');
      var pb = $('permBanner');
      if (tb && c && tb.parentNode !== c) { c.insertBefore(tb, c.firstChild); }
      if (pb && c && tb && pb.parentNode !== c) { c.insertBefore(pb, tb.nextSibling); }
    } catch (e) {}

    /* ── 单点上报：DOM 一变（标题 / 副标题 / 页面 / 主题）就合并推一次 ── */
    try {
      new MutationObserver(schedule).observe(document.documentElement, {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['class', 'data-theme', 'data-palette']
      });
    } catch (e) {}
    var cc = $('content');
    if (cc) { cc.addEventListener('scroll', function () { lastScrollAt = Date.now(); }, { passive: true }); }
    setTimeout(function () { build(true); }, 320);
    setTimeout(function () { build(true); }, 1200);
  })();

})();
