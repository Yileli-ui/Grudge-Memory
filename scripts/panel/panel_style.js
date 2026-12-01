// 面板共享样式。三套皮肤只是 :host 上的一组 --gp-* 变量,组件样式只写一次;全部宿主与
// 浮层共用一份可构造样式表(adoptedStyleSheets),不支持时退回每个影子根一个 <style>。
// 酒馆主题变量(--SmartTheme*、--mainFontSize 等)写在 html 的行内样式上,沿宿主继承进
// Shadow DOM,切换主题自动跟随,不需要监听(A5 四)。插件旧代码里的 --smart-* 写法在酒馆里
// 不存在,这里一律不用(A4 七(八))。组件类名统一加 gp- 前缀,与经典皮肤模板的类名隔离。
// 本文件只有常量与函数,样式表在第一次调用 getSharedSheet 时才创建。

// 14 个面板变量;每套皮肤都给全(评审 R4-M2)
export const GP_VAR_NAMES = Object.freeze([
  "--gp-text", "--gp-muted", "--gp-bg", "--gp-card", "--gp-card-border", "--gp-line",
  "--gp-accent", "--gp-accent2", "--gp-shadow", "--gp-radius", "--gp-input-bg", "--gp-focus",
  "--gp-font", "--gp-mono",
]);

export const SKIN_VARS = Object.freeze({
  // 跟随酒馆主题(缺省)。--SmartThemeBorderColor 在深底上几乎看不见,线与卡边用正文色混合
  theme: Object.freeze({
    "--gp-text": "var(--SmartThemeBodyColor)",
    "--gp-muted": "var(--SmartThemeEmColor)",
    "--gp-bg": "var(--SmartThemeBotMesBlurTintColor)",
    "--gp-card": "color-mix(in srgb, var(--SmartThemeBodyColor) 5%, transparent)",
    "--gp-card-border": "color-mix(in srgb, var(--SmartThemeBodyColor) 14%, transparent)",
    "--gp-line": "color-mix(in srgb, var(--SmartThemeBodyColor) 18%, transparent)",
    "--gp-accent": "var(--SmartThemeQuoteColor)",
    "--gp-accent2": "color-mix(in srgb, var(--SmartThemeQuoteColor) 70%, var(--SmartThemeBodyColor))",
    "--gp-shadow": "0 2px 10px var(--SmartThemeShadowColor)",
    "--gp-radius": "10px",
    "--gp-input-bg": "color-mix(in srgb, var(--SmartThemeBodyColor) 6%, transparent)",
    "--gp-focus": "0 0 0 2px color-mix(in srgb, var(--SmartThemeQuoteColor) 45%, transparent)",
    "--gp-font": "var(--mainFontFamily)",
    "--gp-mono": "var(--monoFontFamily)",
  }),
  // 记恶血红霓虹:与设置面板同一视觉(style.css:1088-1229)
  neon: Object.freeze({
    "--gp-text": "#f9fafb",
    "--gp-muted": "#9ca3af",
    "--gp-bg": "#0d0d16",
    "--gp-card": "linear-gradient(160deg, rgba(255,255,255,0.035), rgba(255,255,255,0.008))",
    "--gp-card-border": "rgba(255,255,255,0.08)",
    "--gp-line": "rgba(255,45,85,0.22)",
    "--gp-accent": "#ff2d55",
    "--gp-accent2": "#ff5c77",
    "--gp-shadow": "0 6px 22px rgba(0,0,0,0.35)",
    "--gp-radius": "12px",
    "--gp-input-bg": "rgba(0,0,0,0.35)",
    "--gp-focus": "0 0 0 2px rgba(255,45,85,0.18)",
    "--gp-font": "var(--mainFontFamily)",
    "--gp-mono": "var(--monoFontFamily)",
  }),
  // 记恶墨卷(10/6 起的缺省):深墨底、朱砂强调、金线描边,自带外框与底色,不随酒馆主题变,和酒馆界面分得开
  ink: Object.freeze({
    "--gp-text": "#ede5d4",
    "--gp-muted": "#a69c87",
    "--gp-bg": "#15171e",
    "--gp-card": "linear-gradient(165deg, rgba(255,236,200,0.05), rgba(255,236,200,0.012))",
    "--gp-card-border": "rgba(201,162,92,0.26)",
    "--gp-line": "rgba(201,162,92,0.2)",
    "--gp-accent": "#e2553c",
    "--gp-accent2": "#d4a95a",
    "--gp-shadow": "0 10px 28px rgba(0,0,0,0.5)",
    "--gp-radius": "10px",
    "--gp-input-bg": "rgba(0,0,0,0.32)",
    "--gp-focus": "0 0 0 2px rgba(226,85,60,0.32)",
    "--gp-font": "var(--mainFontFamily)",
    "--gp-mono": "var(--monoFontFamily)",
  }),
  // 素笺浅色(新设计)
  paper: Object.freeze({
    "--gp-text": "#2b2a27",
    "--gp-muted": "#6b665c",
    "--gp-bg": "#faf7f0",
    "--gp-card": "#ffffff",
    "--gp-card-border": "rgba(60,50,30,0.12)",
    "--gp-line": "rgba(60,50,30,0.18)",
    "--gp-accent": "#b4532a",
    "--gp-accent2": "#d9822b",
    "--gp-shadow": "0 2px 10px rgba(60,50,30,0.12)",
    "--gp-radius": "10px",
    "--gp-input-bg": "#ffffff",
    "--gp-focus": "0 0 0 2px rgba(180,83,42,0.25)",
    "--gp-font": "var(--mainFontFamily)",
    "--gp-mono": "var(--monoFontFamily)",
  }),
});

// 皮肤的附加值:color-scheme 与各皮肤私有变量(不在 14 个公共变量之列)
const SKIN_EXTRA = Object.freeze({
  theme: {
    "color-scheme": "normal",
    "--gp-root-bg": "transparent",
    "--gp-pop-bg": "var(--SmartThemeBlurTintColor)",
    "--gp-btn-primary-bg": "transparent",
    "--gp-btn-primary-fg": "var(--gp-accent)",
    "--gp-btn-primary-border": "var(--gp-accent)",
    "--gp-cyan": "var(--gp-accent2)",
  },
  neon: {
    "color-scheme": "dark",
    "--gp-root-bg": "var(--gp-bg)",
    "--gp-pop-bg": "linear-gradient(170deg, #12121c, #0b0b12)",
    "--gp-btn-primary-bg": "linear-gradient(135deg, #ff2d55, #c2183c)",
    "--gp-btn-primary-fg": "#ffffff",
    "--gp-btn-primary-border": "transparent",
    "--gp-cyan": "#39d0ff",
  },
  ink: {
    "color-scheme": "dark",
    "--gp-root-bg": "linear-gradient(180deg, #1b1e27, #13151b)",
    "--gp-pop-bg": "linear-gradient(170deg, #1d2029, #131519)",
    "--gp-btn-primary-bg": "linear-gradient(135deg, #e2553c, #a9341f)",
    "--gp-btn-primary-fg": "#ffffff",
    "--gp-btn-primary-border": "transparent",
    "--gp-cyan": "#6fc3c8",
  },
  paper: {
    "color-scheme": "light",
    "--gp-root-bg": "var(--gp-bg)",
    "--gp-pop-bg": "#faf7f0",
    "--gp-btn-primary-bg": "#b4532a",
    "--gp-btn-primary-fg": "#ffffff",
    "--gp-btn-primary-border": "transparent",
    "--gp-cyan": "#0e7490",
  },
});

export const SKINS = Object.freeze(["ink", "theme", "neon", "paper", "classic"]);

// 宿主上的状态属性一律 data-grudge-*(D7 二 3),不改宿主的 class
export const SKIN_ATTR = "data-grudge-skin";
export const EMPTY_ATTR = "data-grudge-empty";

// 五种氛围色:与 config/default_beautify_template.js:12-17 同源;检索日志等别处要一致时从这里取
export const ATMO_COLORS = Object.freeze({
  Daily: Object.freeze({ solid: "#64748b", bg: "linear-gradient(135deg, #64748b, #475569)", glow: "" }),
  Event: Object.freeze({ solid: "#ef4444", bg: "linear-gradient(135deg, #ef4444, #b91c1c)", glow: "0 0 12px rgba(239,68,68,0.3)" }),
  Mechanism: Object.freeze({ solid: "#3b82f6", bg: "linear-gradient(135deg, #3b82f6, #1d4ed8)", glow: "" }),
  Rule: Object.freeze({ solid: "#f59e0b", bg: "linear-gradient(135deg, #f59e0b, #b45309)", glow: "" }),
  Sexual: Object.freeze({ solid: "#ec4899", bg: "linear-gradient(135deg, #ec4899, #a21caf)", glow: "0 0 14px rgba(236,72,153,0.35)" }),
});

// 在场追踪.状态 的标签色:在场与离场取美化模板(A4 七(四)),已死亡用石板深灰底浅灰字,
// 永久退场用暗红底浅红字(D7 七 2)
export const PRESENCE_COLORS = Object.freeze({
  在场: Object.freeze({ bg: "rgba(34,197,94,0.18)", fg: "#86efac", border: "rgba(34,197,94,0.4)" }),
  离场: Object.freeze({ bg: "rgba(148,163,184,0.18)", fg: "#cbd5e1", border: "rgba(148,163,184,0.4)" }),
  已死亡: Object.freeze({ bg: "#334155", fg: "#cbd5e1", border: "rgba(148,163,184,0.35)" }),
  永久退场: Object.freeze({ bg: "#4c1d1d", fg: "#fca5a5", border: "rgba(248,113,113,0.35)" }),
});

// 首字头像色板(RGB 三元组,取自美化模板 accent 色板;按名字哈希取模)
export const AVATAR_PALETTE = Object.freeze({
  女: Object.freeze([
    "244,114,182", "236,72,153", "217,70,239", "168,85,247",
    "139,92,246", "99,102,241", "192,38,211", "219,39,119",
  ]),
  男: Object.freeze(["56,189,248", "59,130,246", "14,165,233", "20,184,166", "100,116,139"]),
  世界: "6,182,212",
  主角: "250,204,21",
});

// 变化高亮与状态灯的专色
export const DIFF_COLORS = Object.freeze({ add: "#4ade80", mod: "#fbbf24", del: "#f87171" });
export const LIGHT_COLORS = Object.freeze({
  countdown: "#f59e0b",
  syncing: "#f59e0b",
  queued: "#f59e0b",
  updated: "#10b981",
  failed: "#ef4444",
  stale: "#94a3b8",
  misaligned: "#a855f7",
  unsaved: "#ef4444",
});

function declBlock(vars) {
  return Object.entries(vars)
    .map(([k, v]) => `${k}: ${v};`)
    .join(" ");
}

function skinCss() {
  const theme = `${declBlock(SKIN_VARS.theme)} ${declBlock(SKIN_EXTRA.theme)}`;
  return [
    // 缺省与"经典"皮肤都用跟随主题的变量(经典皮肤只多一个经典页签,D7 十一 5)
    `:host, :host([data-grudge-skin="theme"]), :host([data-grudge-skin="classic"]) { ${theme} }`,
    `:host([data-grudge-skin="ink"]) { ${declBlock(SKIN_VARS.ink)} ${declBlock(SKIN_EXTRA.ink)} }`,
    `:host([data-grudge-skin="neon"]) { ${declBlock(SKIN_VARS.neon)} ${declBlock(SKIN_EXTRA.neon)} }`,
    `:host([data-grudge-skin="paper"]) { ${declBlock(SKIN_VARS.paper)} ${declBlock(SKIN_EXTRA.paper)} }`,
  ].join("\n");
}

function atmoCss() {
  return Object.entries(ATMO_COLORS)
    .map(
      ([k, c]) =>
        `.gp-atmo[data-atmo="${k}"] { background: ${c.bg}; color: #fff; border-color: transparent;${c.glow ? ` box-shadow: ${c.glow};` : ""} }\n` +
        `.gp-atmo-dot[data-atmo="${k}"] { background: ${c.solid}; }`,
    )
    .join("\n");
}

function presenceCss() {
  return Object.entries(PRESENCE_COLORS)
    .map(
      ([k, c]) =>
        `.gp-presence[data-state="${k}"] { background: ${c.bg}; color: ${c.fg}; border-color: ${c.border}; }`,
    )
    .join("\n");
}

function lightCss() {
  return Object.entries(LIGHT_COLORS)
    .map(([k, c]) => `.gp-light[data-state="${k}"] { --gp-light-color: ${c}; }`)
    .join("\n");
}

// 组件样式。只用 --gp-* 变量与少量固定专色;所有动效都能被减少动效关掉
const BASE_CSS = `
:host {
  display: block;
  position: relative;
  box-sizing: border-box;
  color: var(--gp-text);
  font-family: var(--gp-font, inherit);
  font-size: calc(var(--mainFontSize, 15px) * 0.8);
  font-weight: normal;
  line-height: 1.5;
  text-shadow: none;
  -webkit-tap-highlight-color: transparent;
}
/* 最后一楼右下角有 z-index 9999 的 swipe 箭头与计数,留出底部空白避免误点(A5 七(一)) */
:host([data-last="1"]) { padding-bottom: 45px; }
/* 不显示任何内容的宿主(继承楼):style.css 的 display:block 写在外部样式里,优先于 :host,
   所以不靠 display:none,而是藏掉内部并去掉留白,宿主高度为 0 */
:host([data-grudge-empty="1"]) { padding: 0; margin: 0; }
:host([data-grudge-empty="1"]) .gp-root { display: none; }
*, *::before, *::after { box-sizing: border-box; }
button, input, select, textarea { font: inherit; color: inherit; }
[hidden] { display: none !important; }
:focus-visible { outline: none; box-shadow: var(--gp-focus); }

.gp-root {
  background: var(--gp-root-bg, transparent);
  border-radius: var(--gp-radius);
  margin: 6px 0 2px;
  min-width: 0;
}
.gp-icon { display: inline-block; width: 1em; height: 1em; vertical-align: -0.125em; flex: none; }
.gp-muted { color: var(--gp-muted); }
.gp-small { font-size: 0.86em; }
.gp-tiny { font-size: 0.76em; }
.gp-mono { font-family: var(--gp-mono, monospace); }
.gp-num { font-variant-numeric: tabular-nums; }
.gp-strong { font-weight: 600; }
.gp-empty { color: var(--gp-muted); font-style: italic; opacity: 0.8; }
.gp-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.gp-pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.gp-row.gp-wrap { flex-wrap: wrap; }
.gp-col { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gp-spacer { flex: 1 1 auto; }
.gp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
.gp-scroll { overflow: auto; overscroll-behavior: contain; }
.gp-scroll-x { overflow-x: auto; overscroll-behavior-x: contain; }
.gp-scroll::-webkit-scrollbar, .gp-scroll-x::-webkit-scrollbar { width: 8px; height: 8px; }
.gp-scroll::-webkit-scrollbar-thumb, .gp-scroll-x::-webkit-scrollbar-thumb { background: var(--gp-line); border-radius: 8px; }
.gp-divider { height: 1px; background: var(--gp-line); margin: 8px 0; border: 0; }

/* 折叠状态条:单行截断,不换行 */
.gp-bar {
  display: flex; align-items: center; gap: 8px;
  min-height: 30px; padding: 3px 8px;
  white-space: nowrap; overflow: hidden;
  background: var(--gp-card);
  border: 1px solid var(--gp-card-border);
  border-radius: var(--gp-radius);
  cursor: default;
}
.gp-bar > * { flex: none; }
.gp-bar-time { font-variant-numeric: tabular-nums; font-family: var(--gp-mono, monospace); }
.gp-bar-place { flex: 0 1 auto; min-width: 2em; overflow: hidden; text-overflow: ellipsis; }
.gp-bar-weather { flex: 0 1 auto; min-width: 1.5em; overflow: hidden; text-overflow: ellipsis; color: var(--gp-muted); }
.gp-bar-sep { color: var(--gp-muted); opacity: 0.6; }
.gp-bar-grow { flex: 1 1 auto; min-width: 0; }
.gp-count { display: inline-flex; align-items: center; gap: 3px; color: var(--gp-muted); font-variant-numeric: tabular-nums; }
.gp-inherit-tag { display: inline-flex; align-items: center; gap: 4px; margin: 4px 0; padding: 1px 8px; font-size: 0.86em; color: var(--gp-muted); border: 1px dashed var(--gp-line); border-radius: 999px; }

/* 氛围胶囊 */
.gp-atmo { display: inline-block; padding: 1px 9px; border-radius: 12px; font-size: 0.86em; font-weight: 700; letter-spacing: 1px; border: 1px solid var(--gp-line); }
.gp-atmo-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--gp-muted); }

/* 首字头像 */
.gp-avatars { display: inline-flex; align-items: center; }
.gp-avatar {
  --gp-avatar-rgb: 139,92,246;
  display: inline-flex; align-items: center; justify-content: center;
  width: 1.7em; height: 1.7em; margin-left: -0.35em;
  border-radius: 50%; font-size: 0.82em; font-weight: 700; line-height: 1;
  color: #fff; background: rgb(var(--gp-avatar-rgb));
  border: 2px solid var(--gp-root-bg, rgba(0,0,0,0.35));
}
.gp-avatars > .gp-avatar:first-child { margin-left: 0; }
.gp-avatar-more { background: var(--gp-card); color: var(--gp-muted); border-color: var(--gp-card-border); }

/* 状态灯 */
.gp-light { --gp-light-color: var(--gp-muted); display: inline-flex; align-items: center; gap: 5px; color: var(--gp-muted); font-size: 0.86em; }
.gp-light::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--gp-light-color); flex: none; }
.gp-light[data-state="ok"]::before, .gp-light[data-state="none"]::before { opacity: 0.45; }
.gp-light[data-state="syncing"]::before, .gp-light[data-state="queued"]::before { background: transparent; border: 2px solid var(--gp-light-color); border-right-color: transparent; animation: gp-spin 0.9s linear infinite; }
.gp-light[data-state="updated"]::before { animation: gp-fade 3s ease-out forwards; }
.gp-light[data-state="failed"] { color: #ef4444; }
.gp-light[data-state="misaligned"] { color: #a855f7; }
.gp-light[data-state="stale"] { color: #94a3b8; }
.gp-light[data-state="generating"]::before { background: var(--gp-text); animation: gp-pulse 1.2s ease-in-out infinite; }
.gp-light[data-state="skipped"]::before, .gp-light[data-state="cancelled"]::before { display: none; }
.gp-light[data-state="unsaved"]::before { background: transparent; border: 2px solid var(--gp-light-color); }
.gp-light-tag { font-size: 0.76em; color: var(--gp-muted); opacity: 0.8; }
@keyframes gp-spin { to { transform: rotate(360deg); } }
@keyframes gp-pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 0.9; } }
@keyframes gp-fade { 0% { box-shadow: 0 0 0 3px rgba(16,185,129,0.35); } 100% { box-shadow: none; opacity: 0.6; } }

/* 倒计时环(SVG stroke-dasharray 表示剩余秒数) */
.gp-ring { display: inline-flex; align-items: center; gap: 4px; color: var(--gp-accent); }
.gp-ring svg { width: 1.6em; height: 1.6em; transform: rotate(-90deg); }
.gp-ring-track { fill: none; stroke: var(--gp-line); stroke-width: 3; }
.gp-ring-value { fill: none; stroke: var(--gp-accent); stroke-width: 3; stroke-linecap: round; transition: stroke-dashoffset 0.9s linear; }
.gp-ring[data-paused="1"] .gp-ring-value { stroke: var(--gp-muted); }
.gp-ring-label { font-variant-numeric: tabular-nums; font-size: 0.86em; }

/* 按钮 */
.gp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  min-height: 28px; padding: 3px 10px;
  border: 1px solid var(--gp-card-border); border-radius: 8px;
  background: var(--gp-input-bg); color: var(--gp-text);
  cursor: pointer; white-space: nowrap; user-select: none;
  transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
}
.gp-btn:hover { border-color: var(--gp-accent); }
.gp-btn:focus-visible { box-shadow: var(--gp-focus); }
.gp-btn[disabled], .gp-btn[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
.gp-btn-primary { background: var(--gp-btn-primary-bg); color: var(--gp-btn-primary-fg); border-color: var(--gp-btn-primary-border); }
.gp-btn-danger { color: #ef4444; border-color: rgba(239,68,68,0.45); background: rgba(239,68,68,0.08); }
.gp-btn-ghost { background: transparent; border-color: transparent; }
.gp-btn-ghost:hover { border-color: var(--gp-line); }
.gp-btn-small { min-height: 24px; padding: 1px 7px; font-size: 0.86em; }
.gp-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; padding: 0;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: var(--gp-muted); cursor: pointer;
}
.gp-icon-btn:hover { color: var(--gp-text); border-color: var(--gp-line); }
.gp-icon-btn[aria-pressed="true"], .gp-icon-btn[data-active="1"] { color: var(--gp-accent); }
.gp-expander .gp-icon { transition: transform 0.15s; }
.gp-expander[aria-expanded="true"] .gp-icon { transform: rotate(180deg); }

/* 输入控件 */
.gp-input, .gp-textarea, .gp-select {
  width: 100%; min-height: 30px; padding: 4px 8px;
  border: 1px solid var(--gp-card-border); border-radius: 8px;
  background: var(--gp-input-bg); color: var(--gp-text);
}
.gp-textarea { min-height: 64px; resize: vertical; line-height: 1.5; }
.gp-input:focus, .gp-textarea:focus, .gp-select:focus { outline: none; border-color: var(--gp-accent); box-shadow: var(--gp-focus); }
.gp-input[aria-invalid="true"], .gp-textarea[aria-invalid="true"], .gp-select[aria-invalid="true"] { border-color: #ef4444; }
.gp-hint { font-size: 0.82em; color: var(--gp-muted); }
.gp-error-text { font-size: 0.86em; color: #ef4444; }
.gp-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }

/* 展开区、页签与页面 */
.gp-body { margin-top: 6px; border: 1px solid var(--gp-card-border); border-radius: var(--gp-radius); background: var(--gp-card); box-shadow: var(--gp-shadow); overflow: hidden; }
.gp-tabs { display: flex; gap: 2px; padding: 4px; overflow-x: auto; border-bottom: 1px solid var(--gp-line); scrollbar-width: thin; }
.gp-tab {
  flex: none; padding: 4px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--gp-muted); cursor: pointer; white-space: nowrap;
}
.gp-tab:hover { color: var(--gp-text); }
.gp-tab[aria-selected="true"] { color: var(--gp-text); background: var(--gp-input-bg); box-shadow: inset 0 -2px 0 var(--gp-accent); }
/* 页签两排(10/6):数据类别主排字大、选中朱砂底线;系统工具次排小字、靠右、带小标 */
.gp-tabs { flex-direction: column; gap: 0; padding: 0; overflow: visible; }
.gp-tabs-main, .gp-tabs-sys { display: flex; gap: 2px; overflow-x: auto; scrollbar-width: thin; }
.gp-tabs-main { padding: 5px 6px 4px; }
.gp-tabs-main .gp-tab { font-size: 1.08em; font-weight: 600; padding: 5px 12px; }
.gp-tabs-sys { justify-content: flex-end; align-items: center; padding: 2px 6px 3px; border-top: 1px dashed var(--gp-line); background: color-mix(in srgb, var(--gp-input-bg) 60%, transparent); }
.gp-tabs-sys .gp-tab { font-size: 0.86em; padding: 2px 8px; }
.gp-tabs-sys-label { flex: none; margin-right: auto; font-size: 0.76em; color: var(--gp-muted); letter-spacing: 1px; }
/* 记恶墨卷:自带外框、左侧朱砂竖条与底色,和酒馆界面分开;字段名金色 */
:host([data-grudge-skin="ink"]) .gp-root { border: 1px solid var(--gp-card-border); border-left: 3px solid var(--gp-accent); padding: 4px; box-shadow: var(--gp-shadow); }
:host([data-grudge-skin="ink"]) .gp-bar { background: transparent; border-color: transparent; }
:host([data-grudge-skin="ink"]) .gp-body { background: rgba(0,0,0,0.18); box-shadow: none; }
:host([data-grudge-skin="ink"]) .gp-label { color: var(--gp-accent2); }
:host([data-grudge-skin="ink"]) .gp-card { box-shadow: inset 0 1px 0 rgba(255,236,200,0.04); }
:host([data-grudge-skin="ink"]) .gp-card-title { color: #f6efe0; letter-spacing: 1px; }
.gp-tab-count { margin-left: 4px; font-size: 0.8em; color: var(--gp-muted); font-variant-numeric: tabular-nums; }
.gp-page { padding: 8px 10px 10px; min-width: 0; }
.gp-page-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.gp-page-title { font-weight: 600; }
.gp-section { margin: 8px 0; }
.gp-section-title { display: flex; align-items: center; gap: 6px; font-weight: 600; margin: 4px 0 6px; color: var(--gp-accent2); }
.gp-card { background: var(--gp-card); border: 1px solid var(--gp-card-border); border-radius: var(--gp-radius); padding: 8px 10px; min-width: 0; }
.gp-card-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; min-width: 0; }
.gp-card-title { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gp-card-body { display: flex; flex-direction: column; gap: 4px; }
.gp-kv { display: grid; grid-template-columns: minmax(4.5em, max-content) minmax(0, 1fr) auto; gap: 2px 8px; align-items: start; }
.gp-label { color: var(--gp-accent2); opacity: 0.9; white-space: nowrap; }
.gp-value { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
.gp-actions { display: inline-flex; align-items: center; gap: 2px; }
.gp-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
.gp-list-item { display: flex; align-items: flex-start; gap: 6px; padding: 3px 6px; border-radius: 6px; background: var(--gp-input-bg); }
.gp-details { border-radius: 8px; }
.gp-details > summary { cursor: pointer; list-style: none; color: var(--gp-muted); padding: 2px 0; }
.gp-details > summary::-webkit-details-marker { display: none; }
.gp-details > summary::before { content: "\\25B8"; display: inline-block; margin-right: 6px; transition: transform 0.15s; }
.gp-details[open] > summary::before { transform: rotate(90deg); }
/* 色标只能用纯色:霓虹皮肤的 --gp-card 本身是渐变,放进色标会让整条 background 作废 */
.gp-skeleton {
  height: 5.5em; margin: 8px 10px; border-radius: 8px;
  background: linear-gradient(90deg,
    color-mix(in srgb, var(--gp-text) 5%, transparent) 25%,
    color-mix(in srgb, var(--gp-text) 11%, transparent) 50%,
    color-mix(in srgb, var(--gp-text) 5%, transparent) 75%);
  background-size: 200% 100%; animation: gp-shimmer 1.4s linear infinite;
}
@keyframes gp-shimmer { to { background-position: -200% 0; } }

/* 标签与徽标 */
.gp-tag { display: inline-flex; align-items: center; gap: 3px; padding: 0 7px; border-radius: 999px; font-size: 0.82em; line-height: 1.6; border: 1px solid var(--gp-line); color: var(--gp-text); background: var(--gp-input-bg); white-space: nowrap; }
.gp-tag[data-tone="accent"] { color: var(--gp-accent); border-color: var(--gp-accent); }
.gp-tag[data-tone="ok"] { color: #4ade80; border-color: rgba(74,222,128,0.45); }
.gp-tag[data-tone="warn"] { color: #fbbf24; border-color: rgba(251,191,36,0.45); }
.gp-tag[data-tone="danger"] { color: #f87171; border-color: rgba(248,113,113,0.45); }
.gp-tag[data-tone="info"] { color: #60a5fa; border-color: rgba(96,165,250,0.45); }
.gp-tag[data-tone="muted"] { color: var(--gp-muted); }
.gp-presence { display: inline-block; padding: 0 7px; border-radius: 10px; font-size: 0.82em; border: 1px solid transparent; white-space: nowrap; }
:host([data-grudge-skin="paper"]) .gp-presence[data-state="在场"] { color: #15803d; }
:host([data-grudge-skin="paper"]) .gp-presence[data-state="离场"] { color: #475569; }
.gp-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 1.4em; padding: 0 5px; border-radius: 999px; font-size: 0.76em; background: var(--gp-accent); color: #fff; font-variant-numeric: tabular-nums; }

/* 横幅与卡片提示 */
.gp-banner { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 10px; margin: 6px 0; border-radius: 8px; border: 1px solid var(--gp-line); background: var(--gp-input-bg); }
.gp-banner[data-tone="info"] { border-color: rgba(96,165,250,0.45); background: rgba(96,165,250,0.08); }
.gp-banner[data-tone="warn"] { border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.10); }
.gp-banner[data-tone="danger"] { border-color: rgba(239,68,68,0.45); background: rgba(239,68,68,0.08); }
.gp-banner[data-tone="ok"] { border-color: rgba(16,185,129,0.45); background: rgba(16,185,129,0.08); }
.gp-failure { border-color: rgba(239,68,68,0.55); }
.gp-failure .gp-card-title { color: #ef4444; }

/* 表格(宽屏)与卡片(窄屏):容器查询按面板实际宽度切换 */
.gp-cq { container-type: inline-size; }
.gp-wide-only { display: none; }
.gp-narrow-only { display: block; }
@container (min-width: 560px) {
  .gp-wide-only { display: block; }
  .gp-narrow-only { display: none; }
}
.gp-table-wrap { overflow-x: auto; border: 1px solid var(--gp-card-border); border-radius: 8px; }
.gp-table { width: 100%; border-collapse: collapse; font-size: 0.95em; }
.gp-table th, .gp-table td { padding: 4px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--gp-line); }
.gp-table th { color: var(--gp-muted); font-weight: 600; white-space: nowrap; position: sticky; top: 0; background: var(--gp-card); }
.gp-table tr:last-child td { border-bottom: 0; }
.gp-table td.gp-num, .gp-table th.gp-num { text-align: right; }

/* 变化高亮:新增绿点、修改琥珀下划线、删除残影 */
.gp-diff-add::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 5px; border-radius: 50%; background: #4ade80; vertical-align: 0.15em; }
.gp-diff-mod { text-decoration: underline; text-decoration-color: #fbbf24; text-decoration-thickness: 2px; text-underline-offset: 3px; }
.gp-diff-del { opacity: 0.55; text-decoration: line-through; text-decoration-color: #f87171; color: #f87171; }
.gp-diff-arrow { color: var(--gp-muted); margin: 0 4px; }

/* 锁 */
.gp-lock { color: var(--gp-muted); opacity: 0.45; }
.gp-lock[data-locked="1"] { color: var(--gp-accent); opacity: 1; }

/* 专用块:基本设定黄条、债务橙条、档案等宽块 */
.gp-baseinfo { padding: 5px 9px; border-left: 2px solid #fbbf24; border-radius: 5px; background: linear-gradient(135deg, rgba(250,204,21,0.10), rgba(250,204,21,0.02)); }
.gp-debt { padding: 4px 7px; border-left: 2px solid #f97316; border-radius: 4px; background: rgba(249,115,22,0.10); }
.gp-copy-block { padding: 5px 8px; border-radius: 6px; background: rgba(0,0,0,0.30); font-family: var(--gp-mono, monospace); font-size: 0.9em; word-break: break-all; white-space: pre-wrap; color: var(--gp-cyan); }
:host([data-grudge-skin="paper"]) .gp-copy-block { background: rgba(60,50,30,0.06); }

/* 未注入小环(近期目标"未命中 k/idle") */
.gp-miss-ring { width: 1.3em; height: 1.3em; transform: rotate(-90deg); }
.gp-miss-ring circle { fill: none; stroke-width: 4; }
.gp-miss-ring .gp-ring-track { stroke: var(--gp-line); }
.gp-miss-ring .gp-ring-value { stroke: #fbbf24; }

/* 浮层:菜单、对话框、底部抽屉(挂在 body 下的浮层宿主里,D7 十三) */
.gp-pop-layer { position: fixed; inset: 0; pointer-events: none; }
.gp-pop-catcher { position: fixed; inset: 0; pointer-events: auto; background: transparent; }
.gp-backdrop { position: fixed; inset: 0; pointer-events: auto; background: rgba(0,0,0,0.45); }
.gp-pop {
  position: fixed; pointer-events: auto; outline: none;
  color: var(--gp-text); background: var(--gp-pop-bg); border: 1px solid var(--gp-line);
  border-radius: var(--gp-radius); box-shadow: var(--gp-shadow), 0 12px 40px rgba(0,0,0,0.35);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  display: flex; flex-direction: column; min-width: 0;
}
.gp-menu { min-width: 180px; max-width: min(320px, 92vw); max-height: 70vh; overflow: auto; padding: 4px; }
.gp-menu-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  min-height: 32px; padding: 4px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--gp-text); text-align: left; cursor: pointer;
}
.gp-menu-item:hover, .gp-menu-item:focus-visible { background: var(--gp-input-bg); }
.gp-menu-item[data-tone="danger"] { color: #ef4444; }
.gp-menu-item[disabled] { opacity: 0.45; cursor: not-allowed; }
.gp-menu-sep { height: 1px; margin: 4px 6px; background: var(--gp-line); }
.gp-dialog { left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(640px, 94vw); max-height: 86vh; }
.gp-drawer { left: 0; right: 0; bottom: 0; max-height: 90vh; border-radius: 14px 14px 0 0; border-bottom: 0; }
.gp-pop-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 6px; font-weight: 600; }
.gp-pop-body { padding: 6px 12px; overflow: auto; overscroll-behavior: contain; flex: 1 1 auto; min-height: 0; }
.gp-pop-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 8px 12px 12px; flex-wrap: wrap; }
.gp-drawer .gp-pop-foot { padding-bottom: max(12px, env(safe-area-inset-bottom)); }

/* 粗指针(iPad 等):触控目标不小于 40px,行菜单按钮常显(D7 十五) */
@media (pointer: coarse) {
  .gp-btn, .gp-tab, .gp-menu-item { min-height: 40px; }
  .gp-icon-btn { width: 40px; height: 40px; }
  .gp-bar { min-height: 40px; }
}

/* 减少动效:宿主上的 data-reduce-motion 由 JS 按 body 类、系统偏好与设置三者计算(不用 :host-context) */
:host([data-reduce-motion="1"]) *, :host([data-reduce-motion="1"]) *::before, :host([data-reduce-motion="1"]) *::after {
  animation: none !important;
  transition: none !important;
}
`;

let _css = null;
let _extra = "";
let _sheet = null;
let _sheetTried = false;
// 卡上自定义 CSS 的可构造样式表:同一段 CSS 全部宿主共用一张;_customSet 用来在 adoptedStyleSheets 里认出它们
const CUSTOM_SHEET_MAX = 8;
let _customSheets = new Map();
let _customSet = new WeakSet();
// 宿主 → 当前生效的自定义 CSS 文本(浮层照搬触发它的宿主时读这里)
let _customCssOfHost = new WeakMap();

function fullCss() {
  if (_css === null) {
    _css = [skinCss(), BASE_CSS, atmoCss(), presenceCss(), lightCss()].join("\n");
  }
  return _extra ? `${_css}\n${_extra}` : _css;
}

// 共享样式全文(字符串)
export function getSharedCssText() {
  return fullCss();
}

function canConstruct() {
  return typeof CSSStyleSheet === "function" && typeof CSSStyleSheet.prototype?.replaceSync === "function";
}

// getSharedSheet() → CSSStyleSheet(可构造样式表,供 adoptedStyleSheets 共享);
// 环境不支持时返回 CSS 字符串,由调用方放进 <style>
export function getSharedSheet() {
  if (!_sheetTried) {
    _sheetTried = true;
    try {
      if (canConstruct()) {
        const s = new CSSStyleSheet();
        s.replaceSync(fullCss());
        _sheet = s;
      }
    } catch (_e) {
      _sheet = null;
    }
  }
  return _sheet || fullCss();
}

// 页面模块可追加自己的组件样式(同样只作用于影子根内部);已挂载的宿主经同一张样式表立即生效
export function addSharedCss(cssText) {
  const t = String(cssText ?? "").trim();
  if (!t || _extra.includes(t)) return;
  _extra = _extra ? `${_extra}\n${t}` : t;
  if (_sheet) {
    try {
      _sheet.replaceSync(fullCss());
    } catch (_e) {
      /* 个别规则解析失败不影响已有样式 */
    }
  }
  // 退回 <style> 的影子根下次 adoptSharedStyles 时更新
}

function adoptedOf(root) {
  try {
    return Array.from(root?.adoptedStyleSheets || []);
  } catch (_e) {
    return [];
  }
}

// 影子根是否走的 adoptedStyleSheets(共享样式表已在数组里)
function sharedAdoptedIn(root) {
  return !!_sheet && !!root && "adoptedStyleSheets" in root && adoptedOf(root).includes(_sheet);
}

// 顺序固定为 [共享, 其他, 自定义]:数组越靠后越晚生效,自定义 CSS 才能覆盖共享样式(D7 十一 6)。
// 与现有数组逐项相同就不重设,免得每次重绘都触发整根样式重算
function setAdopted(root, custom) {
  const cur = adoptedOf(root);
  const others = cur.filter((s) => s !== _sheet && !_customSet.has(s));
  const next = custom ? [_sheet, ...others, custom] : [_sheet, ...others];
  if (next.length === cur.length && next.every((s, i) => s === cur[i])) return;
  root.adoptedStyleSheets = next;
}

function customSheetFor(css) {
  const hit = _customSheets.get(css);
  if (hit) {
    _customSheets.delete(css);
    _customSheets.set(css, hit);
    return hit;
  }
  if (!canConstruct()) return null;
  let s;
  try {
    s = new CSSStyleSheet();
    s.replaceSync(css);
  } catch (_e) {
    return null;
  }
  _customSet.add(s);
  _customSheets.set(css, s);
  // 淘汰出缓存的表仍被已挂上的宿主引用着,_customSet 照样认得它
  while (_customSheets.size > CUSTOM_SHEET_MAX) _customSheets.delete(_customSheets.keys().next().value);
  return s;
}

// 把共享样式挂进影子根:能共享就 adoptedStyleSheets,否则放一个 <style data-gp-shared>(排在影子根最前)
export function adoptSharedStyles(root) {
  if (!root) return;
  const sheet = getSharedSheet();
  if (typeof sheet !== "string" && "adoptedStyleSheets" in root) {
    try {
      const cur = adoptedOf(root);
      const customs = cur.filter((s) => _customSet.has(s));
      const others = cur.filter((s) => s !== sheet && !_customSet.has(s));
      root.adoptedStyleSheets = [sheet, ...others, ...customs];
      return;
    } catch (_e) {
      /* 落到 <style> */
    }
  }
  let st = findChildByAttr(root, "data-gp-shared");
  if (!st) {
    st = document.createElement("style");
    st.setAttribute("data-gp-shared", "1");
    root.insertBefore(st, root.firstChild || null);
  }
  st.textContent = fullCss();
}

function findChildByAttr(root, attr) {
  const kids = root?.children ? Array.from(root.children) : [];
  return kids.find((k) => k.getAttribute?.(attr) !== null && k.getAttribute?.(attr) !== undefined) || null;
}

function normSkin(skin) {
  return SKINS.includes(skin) ? skin : "theme";
}

// 退回路径:<style data-gp-custom> 紧跟在共享 <style> 之后(同为影子根里的 <style>,按文档顺序后者覆盖前者)
function putCustomStyle(root, css) {
  let st = findChildByAttr(root, "data-gp-custom");
  if (!st) {
    st = document.createElement("style");
    st.setAttribute("data-gp-custom", "1");
    const shared = findChildByAttr(root, "data-gp-shared");
    if (shared && shared.nextSibling) root.insertBefore(st, shared.nextSibling);
    else if (shared) root.appendChild(st);
    else root.insertBefore(st, root.firstChild || null);
  }
  if (st.textContent !== css) st.textContent = css;
}

// applySkin(host, skin, customCss):皮肤写在宿主的 data-grudge-skin 上(变量由共享样式按属性给出);
// 卡上自定义 CSS 排在共享样式之后,只作用于容器内部(D7 十一 6)。
// 共享样式走 adoptedStyleSheets 时,按 CSSOM 规范它在层叠顺序上排在影子根里全部 <style> 之后,
// 自定义 CSS 若放 <style> 会在同等优先级下一律被共享样式压住;所以这时自定义 CSS 也做成一张
// 可构造样式表放在数组末尾。只有共享样式本身退回 <style> 时,自定义 CSS 才用 <style>
export function applySkin(host, skin, customCss) {
  if (!host) return;
  const s = normSkin(skin);
  if (host.getAttribute(SKIN_ATTR) !== s) host.setAttribute(SKIN_ATTR, s);
  const css = String(customCss ?? "");
  const has = !!css.trim();
  if (has) _customCssOfHost.set(host, css);
  else _customCssOfHost.delete(host);
  const root = host.shadowRoot;
  if (!root) return;
  getSharedSheet();
  if (sharedAdoptedIn(root)) {
    const sheet = has ? customSheetFor(css) : null;
    if (!has || sheet) {
      try {
        setAdopted(root, sheet);
        findChildByAttr(root, "data-gp-custom")?.remove();
        return;
      } catch (_e) {
        /* 落到 <style> */
      }
    }
    // 建不出样式表时只能退回 <style>(会被共享样式压住,聊胜于无);先把旧的自定义表摘掉
    try {
      setAdopted(root, null);
    } catch (_e) {
      /* 保持原样 */
    }
  }
  if (!has) {
    findChildByAttr(root, "data-gp-custom")?.remove();
    return;
  }
  putCustomStyle(root, css);
}

// 宿主当前生效的自定义 CSS(没有时为空串)
export function getCustomCss(host) {
  return (host && _customCssOfHost.get(host)) || "";
}

// 只供单测:清掉样式表缓存,让下一次 getSharedSheet 按当前环境重新判断
export function _resetPanelStyleForTests() {
  _sheet = null;
  _sheetTried = false;
  _customSheets = new Map();
  _customSet = new WeakSet();
  _customCssOfHost = new WeakMap();
}

// 当前是否应减少动效:设置 on/off 优先;auto 时看 body.reduced-motion 类与系统偏好
export function shouldReduceMotion(setting = "auto") {
  if (setting === "on" || setting === true) return true;
  if (setting === "off" || setting === false) return false;
  try {
    if (document?.body?.classList?.contains("reduced-motion")) return true;
  } catch (_e) {
    /* 无 document */
  }
  try {
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
  } catch (_e) {
    /* 无 matchMedia */
  }
  return false;
}

// syncReducedMotion(host, setting):把结果镜像到宿主的 data-reduce-motion(shadow 内选不到 body 的类)
export function syncReducedMotion(host, setting = "auto") {
  if (!host) return false;
  const on = shouldReduceMotion(setting);
  const v = on ? "1" : "0";
  if (host.getAttribute("data-reduce-motion") !== v) host.setAttribute("data-reduce-motion", v);
  return on;
}
