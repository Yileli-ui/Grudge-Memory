// 正文尾面板的外壳与对账(D7 二、三、四、八、十四、十六)。
// 每个 AI 楼的 .mes_block 里挂一个开了 Shadow DOM 的宿主 div.grudge-host(插在媒体区之前),
// 所有触发源只调用 scheduleReconcile,同一帧合并成一次 flush。流式输出期间零开销:不听 token
// 事件,两个观察器都只看 #chat 的直接子节点与 .mes 自身的 mesid 属性,碰不到 .mes_text 内部。
// 状态条与各页的内容由 panel_bar.js、panel_pages_*.js 渲染,编辑由 panel_edit.js 负责,这里只管
// 挂载、对账、事件、按键与横滑拦截、懒构建、滚动补偿与失败卡片。状态条静态引用;各页面与编辑模块按需
// 动态加载(D7 一),缺了哪个只影响它自己那一块;status_logic 的导出经 initPanelHost(deps) 注入或按需动态
// 加载(旧文件,不静态引用)。本文件没有顶层副作用,由 index.js 动态 import 后调用 initPanelHost()。
import { h } from "./panel_dom.js";
import { adoptSharedStyles, applySkin, syncReducedMotion, EMPTY_ATTR, SKINS } from "./panel_style.js";
import { openPopover, closeAllPopovers } from "./panel_popover.js";
import { icon } from "./panel_icons.js";
import * as PD from "./panel_data.js";
import { renderBar } from "./panel_bar.js";
import { isFloorGenerating } from "../gen_lifecycle.js";
import { getCountdownState, getSkippedAt, fireCountdown, cancelCountdown } from "../status_countdown.js";
import { reportIncident, reportIncidentMerged, isMasterEnabled } from "../utils.js";
import { MODULE_ROOTS, resolveEnabledModules } from "../status_roots.js";
import { V7_FAIL_CODES } from "../v7/retry_v7.js";
import { API_ERROR_LABELS } from "../api_errors.js";
import * as V7S from "../status_v7_settings.js";

const HOST_CLASS = "grudge-host";
const KEY_EVENTS = Object.freeze(["keydown", "keyup", "keypress"]);
const BOTTOM_THRESHOLD = 40;
const TEN_MIN = 10 * 60 * 1000;
const INCIDENT_QUERY_URL = "/api/plugins/grudge-rag/incident/query";
const INCIDENT_MODULES = Object.freeze(["status_guard", "status_exception", "status_truncated", "status_gc"]);

// 面板设置缺省(D11 一;卡 > 全局 > 这里)
const PANEL_DEFAULTS = Object.freeze({
  mode: "both",
  skin: "ink",
  custom_css: "",
  classic_raw_paths: Object.freeze([]),
  expand: "latest",
  show_inherited: false,
  nsfw_collapsed: true,
  max_floors: 20,
  reduce_motion: "auto",
  countdown_display: "both",
  auto_lock_on_edit: false,
});

// 页签;module 为该页对应的模块根。group:data 为数据类别(主排),sys 为系统工具(另起一排,10/6 用户定主次分明)
export const PAGE_DEFS = Object.freeze([
  Object.freeze({ id: "classic", label: "经典", group: "data" }),
  Object.freeze({ id: "overview", label: "世界", group: "data" }),
  Object.freeze({ id: "user", label: "主角", group: "data" }),
  Object.freeze({ id: "chars", label: "角色", group: "data" }),
  Object.freeze({ id: "place", label: "地点簿", module: "地点簿", group: "data" }),
  Object.freeze({ id: "faction", label: "势力簿", module: "势力簿", group: "data" }),
  Object.freeze({ id: "goals", label: "近期目标", module: "近期目标", group: "data" }),
  Object.freeze({ id: "changes", label: "本楼变更", group: "sys" }),
  Object.freeze({ id: "timeline", label: "时间线", group: "sys" }),
  Object.freeze({ id: "history", label: "字段历史", group: "sys" }),
  Object.freeze({ id: "tools", label: "工具", group: "sys" }),
]);
const PAGE_BY_ID = new Map(PAGE_DEFS.map((d) => [d.id, d]));

// 页面模块:按需加载,加载一次后同步复用
const PAGE_MODULE_OF = Object.freeze({
  classic: "classic",
  overview: "overview",
  user: "overview",
  chars: "chars",
  place: "modules",
  faction: "modules",
  goals: "modules",
  changes: "history",
  timeline: "history",
  history: "history",
  tools: "tools",
});
const PAGE_LOADERS = Object.freeze({
  classic: () => import("./panel_classic.js"),
  overview: () => import("./panel_pages_overview.js"),
  chars: () => import("./panel_pages_chars.js"),
  modules: () => import("./panel_pages_modules.js"),
  history: () => import("./panel_pages_history.js"),
  tools: () => import("./panel_pages_tools.js"),
});
// 页面模块若按页导出专名函数就用专名;否则 renderModule(vm, api, 模块名) 或 render(vm, api)(api.page 指明页)
const PAGE_RENDER_NAMES = Object.freeze({
  overview: ["renderOverview"],
  user: ["renderUserPage"],
  chars: ["renderChars", "renderCharacters"],
  place: ["renderPlaceBook", "renderPlaces"],
  faction: ["renderFactionBook", "renderFactions"],
  goals: ["renderRecentGoals", "renderGoals"],
  changes: ["renderChanges"],
  timeline: ["renderTimeline"],
  history: ["renderFieldHistory", "renderHistory"],
  tools: ["renderTools"],
});

// ------------------------------------------------------------------ 模块级状态(initPanelHost 之前全部为空)

let inited = false;
let deps = {};
const mods = { statusLogic: null, v7settings: V7S, edit: null };
const pageMods = new Map(); // 模块键 → 已加载的页面模块
let runnerInst = null;
let commitInst = null;
let runnerPending = null;
let commitPending = null;

const hostStates = new WeakMap(); // 宿主元素 → HostState
const liveHosts = new Set();
let hostSeq = 0;
let lastChatId;
let lastLatestStatusIdx = null;
let lastLatestAiIdx = null;
let settingsVer = 0;

const pending = { all: false, last: false, ids: new Set() };
let frameHandle = null;
// 划动中推迟的末楼:按短间隔复查 swipe 状态,复位后补排一次对账(见 armSwipeRetry)
const swipeRetry = { timer: null, tries: 0, idx: null };
const SWIPE_RETRY_MS = 120;
const SWIPE_RETRY_MAX = 50;

let chatElObserved = null;
let observerA = null;
let observerB = null;
let observerBDirty = false;
let io = null;

let saveState = { unsaved: false, code: null };
// "同步中""排队中"的本地标记:只在拿不到 getStatusBusyInfo 时作后备,拿得到时一律以它为准
const syncMarks = new Map(); // 楼号 → 同步开始时刻
const queuedMarks = new Set();
const updatedMarks = new Map(); // 楼号 → 写入时刻("已更新"绿灯)
const realignTried = new Set();
// 自动对齐被写入闸门拦下的楼(楼号 → 尝试键):该楼的同步结束、倒计时取消或触发、保存状态变化时重试
const realignPending = new Map();
// 浮层对话框里打开的楼(假宿主状态);destroyAllHosts 时经 closeEditor 收尾其编辑会话
const dialogStates = new Set();
const disposers = [];

// ------------------------------------------------------------------ 取环境

function stContext() {
  try {
    if (typeof deps.getContext === "function") return deps.getContext();
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch (_e) {
    return null;
  }
}

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function callSafe(fn, ...args) {
  if (typeof fn !== "function") return undefined;
  try {
    return fn(...args);
  } catch (_e) {
    return undefined;
  }
}

function cardExt(c, key) {
  try {
    if (c?.groupId) return undefined;
    const id = c?.characterId;
    if (id === undefined || id === null || id === "") return undefined;
    return c.characters?.[id]?.data?.extensions?.[key];
  } catch (_e) {
    return undefined;
  }
}

function statusRootSettings(c) {
  return c?.extensionSettings?.grudge_memory_system?.status ?? null;
}

function isMasterOn() {
  if (typeof deps.isMasterOn === "function") return !!callSafe(deps.isMasterOn);
  return isMasterEnabled();
}

function isStatusOn(c) {
  if (typeof deps.isStatusOn === "function") return !!callSafe(deps.isStatusOn);
  return statusRootSettings(c)?.status_enabled === true;
}

function normChoice(v, allowed, dflt) {
  return allowed.includes(v) ? v : dflt;
}

function normCountdownDisplay(v) {
  const s = String(v ?? "");
  if (["floating", "float", "悬浮"].includes(s)) return "floating";
  if (["floor", "inline", "楼内"].includes(s)) return "floor";
  return "both";
}

function normReduceMotion(v) {
  if (v === true || v === "on" || v === "开") return "on";
  if (v === false || v === "off" || v === "关") return "off";
  return "auto";
}

// 面板设置:status_v7_settings.getPanelSettings()(卡 > 全局 > 代码);它读取出错时按同一口径自己读。
// 结果再过一遍取值归一,注入的假设置(静态测试页)也能用
function readPanelSettings(c) {
  let s = null;
  if (typeof deps.getPanelSettings === "function") s = callSafe(deps.getPanelSettings);
  else if (typeof mods.v7settings?.getPanelSettings === "function") s = callSafe(mods.v7settings.getPanelSettings);
  if (!isObj(s)) {
    const g = isObj(statusRootSettings(c)?.panel) ? statusRootSettings(c).panel : {};
    const card = isObj(cardExt(c, "grudge_panel_settings")) ? cardExt(c, "grudge_panel_settings") : {};
    s = {
      ...g,
      mode: card.mode ?? g.default_mode,
      skin: card.skin ?? g.default_skin,
      custom_css: card.custom_css,
      classic_raw_paths: card.classic_raw_paths,
    };
  }
  const maxFloors = Number(s.max_floors);
  return {
    mode: normChoice(s.mode ?? s.default_mode, ["legacy", "panel", "both"], PANEL_DEFAULTS.mode),
    skin: normChoice(s.skin ?? s.default_skin, SKINS, PANEL_DEFAULTS.skin),
    custom_css: typeof s.custom_css === "string" ? s.custom_css : "",
    classic_raw_paths: Array.isArray(s.classic_raw_paths) ? s.classic_raw_paths.filter((x) => typeof x === "string") : [],
    expand: typeof s.expand === "string" && s.expand ? s.expand : PANEL_DEFAULTS.expand,
    show_inherited: s.show_inherited === true,
    nsfw_collapsed: s.nsfw_collapsed !== false,
    max_floors: Number.isFinite(maxFloors) ? Math.min(40, Math.max(5, Math.round(maxFloors))) : PANEL_DEFAULTS.max_floors,
    reduce_motion: normReduceMotion(s.reduce_motion),
    countdown_display: normCountdownDisplay(s.countdown_display),
    auto_lock_on_edit: s.auto_lock_on_edit === true,
  };
}

// 本卡管线(D0 三 乙 2):卡键优先,否则全局默认;群聊或无角色取全局默认
function readPipeline(c) {
  const viaDeps = typeof deps.getPipeline === "function" ? callSafe(deps.getPipeline) : undefined;
  const viaLogic = viaDeps ?? callSafe(mods.v7settings?.resolvePipeline) ?? callSafe(mods.statusLogic?.resolveStatusPipeline);
  if (viaLogic === "v6" || viaLogic === "v7") return viaLogic;
  const card = cardExt(c, "grudge_status_pipeline");
  if (card === "v6" || card === "v7") return card;
  return statusRootSettings(c)?.pipeline_default === "v7" ? "v7" : "v6";
}

function readActiveModules(c, pipeline) {
  const viaDeps = typeof deps.getActiveModules === "function" ? callSafe(deps.getActiveModules) : undefined;
  const v = viaDeps ?? callSafe(mods.v7settings?.getActiveModules) ?? callSafe(mods.statusLogic?.getActiveModules);
  if (Array.isArray(v)) return v.filter((m) => MODULE_ROOTS.includes(m));
  if (pipeline !== "v7") return [];
  return resolveEnabledModules(statusRootSettings(c)?.enabled_modules);
}

function readBusy() {
  const v = typeof deps.getBusyInfo === "function" ? callSafe(deps.getBusyInfo) : callSafe(mods.statusLogic?.getStatusBusyInfo);
  return isObj(v) ? v : null;
}

// 状态正则配置指纹(status_logic.getStatusBodyKey,U12 导出):格归属判定的缓存键,写法与 commit.readHost 相同,
// 面板与抽取、提交共用 lineage 的同一份缓存(实现期修订三 4)
function readBodyKey() {
  const f = typeof deps.getStatusBodyKey === "function" ? deps.getStatusBodyKey : mods.statusLogic?.getStatusBodyKey;
  const k = callSafe(f);
  return typeof k === "string" && k ? `cfg:${k}` : null;
}

// statusBodyFor 同款清洗(按楼,(text, idx) 形态);status_logic 还没导出时为空,旧快照的 body_hash 就不核对。
// 配置指纹挂在函数上交给 panel_data(见 panel_data.clsOpts)
function readBodyOf() {
  let f;
  if (typeof deps.bodyOf === "function") f = deps.bodyOf;
  else {
    const sbf = mods.statusLogic?.statusBodyFor;
    if (typeof sbf !== "function") return undefined;
    f = (text, idx) => sbf(idx)(text);
  }
  const key = readBodyKey();
  if (!key) return f;
  const keyed = (text, idx) => f(text, idx);
  keyed.bodyKey = key;
  return keyed;
}

function readFailures(chatId) {
  const r = runnerInst;
  if (!r || typeof r.getRecentFailures !== "function") return [];
  const v = callSafe(r.getRecentFailures.bind(r), chatId);
  return Array.isArray(v) ? v : [];
}

function readEnv() {
  const c = stContext();
  const chat = Array.isArray(c?.chat) ? c.chat : [];
  const settings = readPanelSettings(c);
  const pipeline = readPipeline(c);
  const on = !!c && isMasterOn() && isStatusOn(c) && settings.mode !== "legacy";
  let swipeState = "none";
  try {
    swipeState = c?.swipe?.state?.() ?? "none";
  } catch (_e) {
    swipeState = "none";
  }
  const chatId = c?.chatId ?? callSafe(c?.getCurrentChatId) ?? null;
  const bodyOf = readBodyOf();
  return {
    ctx: c,
    chat,
    chatId,
    on,
    settings,
    pipeline,
    activeModules: readActiveModules(c, pipeline),
    busy: readBusy(),
    cd: getCountdownState(),
    failures: on ? readFailures(chatId) : [],
    bodyOf,
    bodyOfV6: typeof deps.bodyOfV6 === "function" ? deps.bodyOfV6 : bodyOf,
    swipeState,
  };
}

// ------------------------------------------------------------------ 调度

function requestFrame(fn) {
  if (typeof globalThis.requestAnimationFrame === "function") return globalThis.requestAnimationFrame(fn);
  return setTimeout(fn, 16);
}

// scheduleReconcile(scope):scope 为楼号、楼号集合或数组、"last"、"all";同一帧合并成一次 flush。
// 监听器里只调它:同步返回,不 await,不做重活(酒馆逐个 await 监听器,A5 零5)
export function scheduleReconcile(scope = "all") {
  if (scope === "all") pending.all = true;
  else if (scope === "last") pending.last = true;
  else if (scope instanceof Set || Array.isArray(scope)) {
    for (const x of scope) {
      const n = Number(x);
      if (Number.isInteger(n) && n >= 0) pending.ids.add(n);
    }
  } else {
    const n = Number(scope);
    if (Number.isInteger(n) && n >= 0) pending.ids.add(n);
    else pending.all = true;
  }
  if (!inited || frameHandle !== null) return;
  frameHandle = requestFrame(() => {
    frameHandle = null;
    try {
      flush();
    } catch (err) {
      console.error("[记恶面板] 对账出错", err);
      reportIncidentMerged("v7_load", "panel|flush", TEN_MIN, "panel_flush", String(err?.stack || err).slice(0, 2000));
    }
  });
}

// 酒馆划到已有的格时先发 message_swiped、动画结束才把 swipe 状态复位,复位之后不再发任何事件;
// 末楼在划动中被推迟后由这里复查,状态复位就排入对账。带生成的划动另有 generation_ended 兜底,
// 复查到上限(约 6 秒)就停
function armSwipeRetry(idx) {
  swipeRetry.idx = idx;
  if (swipeRetry.timer !== null) return;
  const tick = () => {
    swipeRetry.timer = null;
    let state = "none";
    try {
      state = stContext()?.swipe?.state?.() ?? "none";
    } catch (_e) {
      state = "none";
    }
    if (state === "none" || ++swipeRetry.tries >= SWIPE_RETRY_MAX) {
      const i = swipeRetry.idx;
      swipeRetry.tries = 0;
      swipeRetry.idx = null;
      if (state === "none") scheduleReconcile(Number.isInteger(i) ? i : "last");
      return;
    }
    swipeRetry.timer = setTimeout(tick, SWIPE_RETRY_MS);
  };
  swipeRetry.timer = setTimeout(tick, SWIPE_RETRY_MS);
}

function takePending() {
  const s = { all: pending.all, last: pending.last, ids: new Set(pending.ids) };
  pending.all = false;
  pending.last = false;
  pending.ids.clear();
  return s;
}

// ------------------------------------------------------------------ 宿主查找、创建、销毁

// .mes 元素的楼号;没有 mesid 属性(别的扩展插进来的 .mes)时为 -1,不当成第 0 楼
function mesIdOf(el) {
  const a = el?.getAttribute?.("mesid");
  if (a === null || a === undefined || a === "") return -1;
  const n = Number(a);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

function hostOf(mesEl) {
  try {
    return mesEl?.querySelector?.(`:scope > .mes_block > .${HOST_CLASS}`) || null;
  } catch (_e) {
    return null;
  }
}

export function getHost(msgIdx) {
  for (const host of liveHosts) {
    const st = hostStates.get(host);
    if (st && st.idx === msgIdx && host.isConnected) return host;
  }
  return null;
}

export function getHostState(host) {
  return hostStates.get(host) || null;
}

// 插在 :scope > .mes_media_wrapper 之前;没有媒体区时放在 .mes_text 之后(D7 二 2)
function ensurePosition(mesEl, host) {
  const block = mesEl.querySelector(":scope > .mes_block");
  if (!block) return false;
  const media = block.querySelector(":scope > .mes_media_wrapper");
  if (media) {
    if (host.parentNode !== block || host.nextElementSibling !== media) block.insertBefore(host, media);
    return true;
  }
  const textEl = block.querySelector(":scope > .mes_text");
  if (textEl) {
    if (host.parentNode !== block || textEl.nextElementSibling !== host) block.insertBefore(host, textEl.nextSibling);
    return true;
  }
  if (host.parentNode !== block) block.appendChild(host);
  return true;
}

function stopKey(e) {
  // 方向键 swipe、Esc 停止生成、Ctrl+Enter 重生成、Alt+Enter 续写、Enter 转点击都在 document 冒泡阶段(A5 零10)
  e.stopPropagation();
}

function isShown(el) {
  try {
    if (!el) return false;
    const cs = globalThis.getComputedStyle?.(el);
    if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
    return typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : true;
  } catch (_e) {
    return false;
  }
}

// 删除模式下点面板不选中整楼(A5 七(五))
function inDeleteMode() {
  const btn = document.getElementById("dialogue_del_mes");
  if (btn && isShown(btn)) return true;
  const cb = document.querySelector("#chat .del_checkbox");
  return !!cb && isShown(cb);
}

function createHost(mesEl, idx, msg, env) {
  const host = document.createElement("div");
  host.setAttribute("class", HOST_CLASS);
  host.setAttribute("data-grudge-host", "1");
  // 触摸事件在 document 层的 target 被重定向为宿主本身,swiped-events 只看 target 的这个属性(A5 零9)
  host.setAttribute("data-swipe-ignore", "true");
  const root = host.attachShadow({ mode: "open" });
  adoptSharedStyles(root);
  const barSlot = h("div", { class: "gp-bar-slot", tabindex: "-1" });
  const bodySlot = h("div", { class: "gp-body-slot", hidden: true });
  const wrap = h("div", { class: "gp-root" }, barSlot, bodySlot);
  root.appendChild(wrap);

  const st = {
    id: `h${++hostSeq}`,
    chatId: env.chatId,
    msgRef: makeRef(msg),
    idx,
    mesEl,
    swipeId: null,
    swipesLen: null,
    rawHash: "",
    bodyStr: null,
    dataFp: "",
    generating: false,
    role: null,
    latestStatusIdx: null,
    collapsed: true,
    expanded: false,
    // 刚挂载、还没渲染过:第一次渲染时按 expand 设置决定是否自动展开(D7 七)
    fresh: true,
    page: null,
    built: new Set(),
    editing: null,
    visible: !(typeof globalThis.IntersectionObserver === "function"),
    vm: null,
    vmKey: "",
    renderKey: "",
    pageDirty: true,
    pageSeq: 0,
    tabsKey: "",
    els: { root, wrap, barSlot, bodySlot, failure: null, tabs: null, page: null },
    api: null,
  };
  hostStates.set(host, st);

  for (const t of KEY_EVENTS) host.addEventListener(t, stopKey);
  // 面板自己的快捷键在 shadow 内部先处理,之后宿主冒泡阶段再拦下
  root.addEventListener("keydown", (e) => onShadowKeydown(host, e));
  root.addEventListener("click", (e) => onShadowClick(host, e));
  host.addEventListener("click", (e) => {
    if (inDeleteMode()) e.stopPropagation();
  });

  if (!ensurePosition(mesEl, host)) return null;
  liveHosts.add(host);
  observerBDirty = true;
  if (io) {
    try {
      io.observe(host);
    } catch (_e) {
      st.visible = true;
    }
  }
  return host;
}

function makeRef(obj) {
  if (typeof globalThis.WeakRef === "function") return new WeakRef(obj);
  return { deref: () => obj };
}

// 编辑会话一律经 panel_edit.closeEditor 收尾(D5 七 5):页面可能自己静态引入 panel_edit 再经
// api.setEditing 登记会话,这时 mods.edit 还没加载,先加载再收尾,不能静默丢掉(否则倒计时要等
// 2 分钟闲置上限才恢复,editing 登记也注销不了)
function closeSession(session, why) {
  if (!session) return;
  const run = (m) => {
    try {
      m?.closeEditor?.(session, why);
    } catch (err) {
      console.error("[记恶面板] 编辑收尾出错", err);
    }
  };
  if (mods.edit) run(mods.edit);
  else loadEdit().then(run);
}

function closeHostEditor(st, why) {
  if (!st?.editing) return;
  const session = st.editing;
  st.editing = null;
  closeSession(session, why);
}

function removeHost(host, why) {
  const st = hostStates.get(host);
  closeHostEditor(st, why);
  if (io) {
    try {
      io.unobserve(host);
    } catch (_e) {
      /* 已断开 */
    }
  }
  if (host.parentNode) host.parentNode.removeChild(host);
  liveHosts.delete(host);
  hostStates.delete(host);
  observerBDirty = true;
}

// destroyAllHosts():经 closeEditor 收尾全部编辑会话,移除全部宿主、断开观察器、关闭浮层(D7 十六)
export function destroyAllHosts(why = "destroy") {
  for (const host of [...liveHosts]) removeHost(host, why);
  for (const fs of [...dialogStates]) closeHostEditor(fs, why);
  dialogStates.clear();
  try {
    // 上一次加载遗留、未登记的宿主
    for (const el of document.querySelectorAll(`#chat .${HOST_CLASS}`)) el.remove();
  } catch (_e) {
    /* 无 document */
  }
  try {
    mods.edit?.closeAllEditors?.(why);
  } catch (err) {
    console.error("[记恶面板] 编辑收尾出错", err);
  }
  closeAllPopovers(why);
  // 观察器全部断开;下一次开着的 flush 由 ensureObservers 重新建立
  if (observerA) observerA.disconnect();
  if (observerB) observerB.disconnect();
  if (io) io.disconnect();
  observerA = null;
  observerB = null;
  io = null;
  chatElObserved = null;
  observerBDirty = false;
  lastLatestStatusIdx = null;
  lastLatestAiIdx = null;
  realignTried.clear();
  realignPending.clear();
}

// ------------------------------------------------------------------ 观察器

function ensureObservers(chatEl) {
  if (chatElObserved === chatEl && observerA) return;
  if (observerA) observerA.disconnect();
  if (observerB) observerB.disconnect();
  if (io) io.disconnect();
  chatElObserved = chatEl;
  if (typeof globalThis.MutationObserver === "function") {
    // 观察器 A:只看 #chat 的直接子节点;移除的宿主在 flush 里按 isConnected 清理(A5 零13,评审 R4-M3)
    observerA = new MutationObserver((records) => {
      let any = false;
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n?.nodeType === 1 && n.classList?.contains("mes")) {
            const id = mesIdOf(n);
            scheduleReconcile(id >= 0 ? id : "all");
            any = true;
          }
        }
        for (const n of r.removedNodes) {
          if (n?.nodeType === 1 && n.classList?.contains("mes")) any = true;
        }
      }
      if (any && !pending.all && pending.ids.size === 0) scheduleReconcile("last");
    });
    observerA.observe(chatEl, { childList: true });
    // 观察器 B:挂了宿主的 .mes 自身的 mesid(删中间楼改号、酒馆助手改绑)
    observerB = new MutationObserver(() => scheduleReconcile("all"));
    observerBDirty = true;
  }
  if (typeof globalThis.IntersectionObserver === "function") {
    io = new IntersectionObserver(onIntersect, { root: chatEl, rootMargin: "200px 0px" });
    for (const host of liveHosts) {
      try {
        io.observe(host);
      } catch (_e) {
        /* 已断开 */
      }
    }
  } else {
    io = null;
  }
}

function refreshObserverB() {
  if (!observerB || !observerBDirty) return;
  observerBDirty = false;
  observerB.disconnect();
  for (const host of liveHosts) {
    const st = hostStates.get(host);
    if (st?.mesEl?.isConnected) observerB.observe(st.mesEl, { attributes: true, attributeFilter: ["mesid"] });
  }
}

// 懒构建:展开且进入视野时才构建页面内容(D7 四 4)
function onIntersect(entries) {
  for (const entry of entries) {
    const host = entry.target;
    const st = hostStates.get(host);
    if (!st) continue;
    st.visible = !!entry.isIntersecting;
    if (st.visible && st.expanded && st.pageDirty && !st.editing) {
      withScrollCompensation(() => renderCurrentPage(host, st));
    }
  }
}

// ------------------------------------------------------------------ 滚动补偿(D7 十四 3)

function captureScroll(chatEl) {
  if (!chatEl) return null;
  try {
    const atBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= BOTTOM_THRESHOLD;
    const top = chatEl.getBoundingClientRect().top;
    let anchor = null;
    for (const el of chatEl.children) {
      if (!el.classList?.contains("mes")) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom > top) {
        anchor = { el, offset: r.top - top };
        break;
      }
    }
    return { atBottom, anchor };
  } catch (_e) {
    return null;
  }
}

function restoreScroll(chatEl, snap) {
  if (!chatEl || !snap) return;
  try {
    if (snap.atBottom) {
      chatEl.scrollTop = chatEl.scrollHeight;
      return;
    }
    if (!snap.anchor || !snap.anchor.el.isConnected) return;
    const top = chatEl.getBoundingClientRect().top;
    const delta = snap.anchor.el.getBoundingClientRect().top - top - snap.anchor.offset;
    if (Math.abs(delta) >= 1) chatEl.scrollTop += delta;
  } catch (_e) {
    /* 布局读不到时不补偿 */
  }
}

function withScrollCompensation(fn) {
  const chatEl = typeof document !== "undefined" ? document.getElementById("chat") : null;
  const snap = captureScroll(chatEl);
  try {
    fn();
  } finally {
    restoreScroll(chatEl, snap);
  }
}

// ------------------------------------------------------------------ flush(D7 三 6)

function flush() {
  const scope = takePending();
  const env = readEnv();
  if (!env.on) {
    if (liveHosts.size) destroyAllHosts("off");
    lastChatId = env.chatId;
    return;
  }
  if (lastChatId !== undefined && env.chatId !== lastChatId) {
    destroyAllHosts("chat_changed");
    syncMarks.clear();
    queuedMarks.clear();
    updatedMarks.clear();
    scope.all = true;
  }
  lastChatId = env.chatId;
  const chatEl = document.getElementById("chat");
  if (!chatEl) return;
  ensureObservers(chatEl);
  const snap = captureScroll(chatEl);
  try {
    reconcileAll(chatEl, env, scope);
  } finally {
    refreshObserverB();
    restoreScroll(chatEl, snap);
  }
}

function sameChat(env, x) {
  return !x || x.chatId === undefined || x.chatId === null || x.chatId === env.chatId;
}

// 忙碌信息此刻对应的楼号:runIdx 为正在抽取的楼,queued 为排队中的楼(条目按 msgRef 重新定位)
function busyFloors(env) {
  const busy = env.busy;
  let runIdx = -1;
  const queued = new Set();
  if (busy?.running && sameChat(env, busy.running)) runIdx = PD.busyFloorIndex(busy.running, env.chat);
  for (const q of Array.isArray(busy?.queued) ? busy.queued : []) {
    if (!sameChat(env, q)) continue;
    const i = PD.busyFloorIndex(q, env.chat);
    if (i >= 0) queued.add(i);
  }
  return { runIdx, queued };
}

function busyTargets(env, floors) {
  const t = new Set(floors.queued);
  if (floors.runIdx >= 0) t.add(floors.runIdx);
  const cd = env.cd;
  if (cd?.active && sameChat(env, cd)) {
    const i = cd.msgRef && typeof cd.msgRef === "object" ? env.chat.indexOf(cd.msgRef) : cd.msgId;
    if (Number.isInteger(i) && i >= 0) t.add(i);
  }
  return t;
}

// 一帧共用的读数:最新状态楼、最新 AI 楼、忙碌楼号与目标楼。最新状态楼的计算单独保护:
// 某一楼的坏数据让它抛错时取上一帧的值,其余楼照常对账,不让整帧中止
function frameEnv(env) {
  let latestStatusIdx;
  try {
    latestStatusIdx = PD.latestStatusFloor(env.chat, { bodyOf: env.bodyOf });
  } catch (err) {
    console.error("[记恶面板] 计算最新状态楼出错", err);
    reportIncidentMerged("v7_load", "panel|latest_status", TEN_MIN, "panel_reconcile", String(err?.stack || err).slice(0, 2000));
    latestStatusIdx = Number.isInteger(lastLatestStatusIdx) ? lastLatestStatusIdx : -1;
  }
  const floors = busyFloors(env);
  return {
    ...env,
    latestStatusIdx,
    latestAiIdx: PD.latestAiFloor(env.chat),
    runIdx: floors.runIdx,
    queuedIdx: floors.queued,
    targets: busyTargets(env, floors),
  };
}

function reconcileAll(chatEl, env0, scope) {
  PD.invalidatePanelDataCache();
  const env = frameEnv(env0);
  const { latestStatusIdx, latestAiIdx } = env;
  // 最新状态楼换了:新旧两楼都要重算角色(评审 R4-H3)
  if (lastLatestStatusIdx !== null && latestStatusIdx !== lastLatestStatusIdx) {
    scope.ids.add(latestStatusIdx);
    scope.ids.add(lastLatestStatusIdx);
  }
  lastLatestStatusIdx = latestStatusIdx;
  // 最新 AI 楼换了同理:前一个最新 AI 楼的角色从 latest_ai_pending 退回,失败卡片的"重试"也要收掉
  if (lastLatestAiIdx !== null && latestAiIdx !== lastLatestAiIdx) {
    scope.ids.add(latestAiIdx);
    scope.ids.add(lastLatestAiIdx);
  }
  lastLatestAiIdx = latestAiIdx;

  for (const host of [...liveHosts]) if (!host.isConnected) removeHost(host, "detached");

  const mesEls = [];
  for (const el of chatEl.children) if (el.classList?.contains("mes")) mesEls.push(el);
  const start = Math.max(0, mesEls.length - env.settings.max_floors);
  for (let i = 0; i < start; i++) {
    const host = hostOf(mesEls[i]);
    if (host) removeHost(host, "window");
  }
  let lastAiEl = null;
  for (let i = mesEls.length - 1; i >= start; i--) {
    const m = env.chat[mesIdOf(mesEls[i])];
    if (m && m.is_user !== true) {
      lastAiEl = mesEls[i];
      break;
    }
  }
  const full = env;
  for (let i = start; i < mesEls.length; i++) {
    const el = mesEls[i];
    const idx = mesIdOf(el);
    const selected = scope.all || scope.ids.has(idx) || (scope.last && el === lastAiEl) || !hostOf(el);
    if (!selected) continue;
    // 只有正在 swipe 的末楼推迟;由 message_swiped、generation_ended、gen_lifecycle ended 重新排入(评审 R4-M4)
    if (full.swipeState !== "none" && idx === env.chat.length - 1) {
      armSwipeRetry(idx);
      continue;
    }
    try {
      reconcileElement(el, idx, full);
    } catch (err) {
      console.error("[记恶面板] 楼层对账出错", idx, err);
      reportIncidentMerged("v7_load", "panel|reconcile", TEN_MIN, "panel_reconcile", String(err?.stack || err).slice(0, 2000));
    }
  }
  // data-last 每次对全部宿主重算,直接镜像父 .mes 的 last_mes 类(评审 R4-M3)
  for (const host of liveHosts) {
    const st = hostStates.get(host);
    const v = st?.mesEl?.classList?.contains("last_mes") ? "1" : "0";
    if (host.getAttribute("data-last") !== v) host.setAttribute("data-last", v);
  }
}

function skippedFor(env, idx, msg) {
  const sid = PD.currentSwipeId(msg);
  const fps = [PD.floorFingerprint(env.chat, idx, sid, { bodyOf: env.bodyOf }), `sd:${msg.send_date ?? ""}`, `msg:${idx}`];
  for (const fp of fps) {
    const at = fp ? getSkippedAt(fp) : null;
    if (at !== null && at !== undefined) return at;
  }
  return null;
}

function countdownFor(env, idx, msg) {
  const cd = env.cd;
  if (!cd?.active || cd.msgId !== idx) return null;
  if (cd.msgRef && cd.msgRef !== msg) return null;
  if (cd.chatId !== null && cd.chatId !== undefined && cd.chatId !== env.chatId) return null;
  return cd;
}

// "已取消"按取消记录的楼指纹认楼,不按楼号(删楼取消后同一楼号上的无关楼不亮)。楼指纹的格归属判定与本楼
// 其他读数同一清洗口径(env.bodyOf),不把同一格的判定缓存顶掉
function cancelledFor(env, idx) {
  return PD.cancelledForFloor(env.cd?.lastCancel, env.chat, idx, env.chatId, { bodyOf: env.bodyOf });
}

function isGeneratingFloor(msg, idx) {
  if (Array.isArray(msg.swipes) && msg.swipes.length > 0 && PD.currentSwipeId(msg) >= msg.swipes.length) return true;
  try {
    return isFloorGenerating(idx);
  } catch (_e) {
    return false;
  }
}

function reconcileElement(el, idx, env) {
  const msg = env.chat[idx];
  let host = hostOf(el);
  if (!Number.isInteger(idx) || !PD.isMountable(msg)) {
    if (host) removeHost(host, "unmountable");
    return;
  }
  if (host) {
    const st0 = hostStates.get(host);
    // 元素被改绑到别的消息或整聊天重载:按新消息整个重建(A5 七(二))
    if (!st0 || st0.msgRef.deref() !== msg || st0.chatId !== env.chatId) {
      removeHost(host, "rebind");
      host = null;
    }
  }
  if (!host) host = createHost(el, idx, msg, env);
  if (!host) return;
  ensurePosition(el, host);
  const st = hostStates.get(host);
  st.idx = idx;
  st.mesEl = el;

  const swipeId = PD.currentSwipeId(msg);
  const swipesLen = Array.isArray(msg.swipes) ? msg.swipes.length : 0;
  const body = String(msg.mes ?? "");
  if (body !== st.bodyStr) {
    st.bodyStr = body;
    st.rawHash = PD.rawBodyHash(body);
  }
  const generating = isGeneratingFloor(msg, idx);
  const slot = PD.readSlot(env.chat, idx, { bodyOf: env.bodyOf });
  const failure = PD.failureForFloor(env.chat, idx, env.failures, { bodyOf: env.bodyOf });
  const skippedAt = skippedFor(env, idx, msg);
  const cdFor = countdownFor(env, idx, msg);
  const isTarget = env.targets.has(idx) || !!failure || (skippedAt !== null && !slot.own);
  const role = PD.statusRoleOf(env.chat, idx, {
    latestStatusIdx: env.latestStatusIdx,
    latestAiIdx: env.latestAiIdx,
    own: slot.own,
    targets: isTarget ? [idx] : [],
  });
  // 继承楼的读数来自底座楼,底座被改写时这一楼也要重算
  const baseFp =
    !slot.own && Number.isInteger(slot.inheritedFrom) && slot.inheritedFrom >= 0 ? PD.slotDataFp(env.chat[slot.inheritedFrom]) : "";
  const dataFp = PD.slotDataFp(msg);
  const vmKey = [
    dataFp, baseFp, role, env.pipeline, st.rawHash, swipeId, swipesLen, settingsVer,
    env.activeModules.join(","), env.latestStatusIdx,
  ].join("|");
  if (vmKey !== st.vmKey || !st.vm) {
    st.vm = PD.buildFloorVM(env.chat, idx, {
      slot,
      role,
      pipeline: env.pipeline,
      bodyOf: env.bodyOf,
      bodyOfV6: env.bodyOfV6,
      activeModules: env.activeModules,
    });
    st.vmKey = vmKey;
    st.pageDirty = true;
    maybeRealign(host, st, env, slot);
  } else if (realignPending.has(idx)) {
    // 上次被写入闸门拦下的自动对齐:数据没变也要再试(闸门放行后才记为已尝试)
    maybeRealign(host, st, env, slot);
  }
  const vm = st.vm;
  // 拿得到 getStatusBusyInfo 时以它为准(条目已按消息对象重新定位);本地标记只在拿不到时兜底,
  // 否则删中间楼后旧楼号上残留的标记会压过权威状态
  const hasBusy = !!env.busy;
  const syncing = hasBusy ? env.runIdx === idx : syncMarks.has(idx);
  const queued = hasBusy ? env.queuedIdx.has(idx) : queuedMarks.has(idx);
  const light = PD.computeLight({
    own: slot.own,
    legacy: slot.legacy,
    v6Written: slot.v6Written,
    role,
    check: vm.check,
    generating,
    syncing: !!syncing,
    queued: !!queued,
    countdown: cdFor,
    failure,
    lastWriteAt: vm.meta?.at ?? null,
    unsaved: saveState.unsaved,
    updatedAt: updatedMarks.get(idx) ?? null,
    skippedAt,
    cancelled: cancelledFor(env, idx),
  });

  Object.assign(st, {
    chatId: env.chatId,
    swipeId,
    swipesLen,
    dataFp,
    generating,
    role,
    latestStatusIdx: env.latestStatusIdx,
  });

  const showRing = env.settings.countdown_display !== "floating";
  const renderKey = [
    vmKey, generating, light.state, light.detail ?? "", light.tags.join(","),
    cdFor ? `${cdFor.remaining}/${cdFor.total}/${cdFor.paused}/${cdFor.reasons.join(",")}` : "",
    failure ? `${failure.ts}|${failure.code}` : "", st.expanded, showRing, env.settings.skin,
    env.settings.custom_css.length, env.latestAiIdx === idx,
  ].join("|");
  if (renderKey === st.renderKey) return;
  st.renderKey = renderKey;
  renderHost(host, st, env, { light, cdFor: showRing ? cdFor : null, failure, generating, latestAi: env.latestAiIdx === idx });
}

// ------------------------------------------------------------------ 渲染

function renderHost(host, st, env, extra) {
  applySkin(host, env.settings.skin, env.settings.custom_css);
  syncReducedMotion(host, env.settings.reduce_motion);
  const vm = st.vm;
  const { barSlot, bodySlot } = st.els;
  const firstMount = st.fresh;
  st.fresh = false;

  if (vm.role === "inherited") {
    // 继承楼默认什么都不显示;show_inherited 打开时只显示一枚"继承自 #n"小标(方案四(二))
    st.expanded = false;
    bodySlot.hidden = true;
    if (!env.settings.show_inherited || !(vm.inheritedFrom >= 0)) {
      host.setAttribute(EMPTY_ATTR, "1");
      barSlot.replaceChildren();
      return;
    }
    host.removeAttribute(EMPTY_ATTR);
    barSlot.replaceChildren(h("span", { class: "gp-inherit-tag" }, icon("history"), `继承自 #${vm.inheritedFrom}`));
    return;
  }
  host.removeAttribute(EMPTY_ATTR);

  // 只展开最新状态楼,且只在该楼宿主首次挂载时自动展开(D7 七,评审 R4-H10):之后才成为最新状态楼的
  // (新一轮写入,或右划、重生成期间最新状态楼回退到前一楼)都不自动展开,展开过的楼也不自动折叠,
  // 免得视口跳动、展开的整页越积越多
  if (firstMount && vm.role === "latest_status" && env.settings.expand === "latest") st.expanded = true;
  st.collapsed = !st.expanded;

  const full = {
    ...vm,
    light: extra.light,
    countdown: extra.cdFor,
    failure: extra.failure,
    generating: extra.generating,
    expanded: st.expanded,
    isLatestAi: extra.latestAi,
    settings: env.settings,
    hostId: st.id,
    actions: hostActions(host, st),
  };
  st.fullVm = full;
  st.lastEnv = { pipeline: env.pipeline, activeModules: env.activeModules, settings: env.settings };

  barSlot.replaceChildren(renderBarSafe(full));

  if (!st.expanded) {
    bodySlot.hidden = true;
    return;
  }
  bodySlot.hidden = false;
  ensureBody(host, st, env);
  renderFailureCard(host, st, full);
  if (st.pageDirty && !st.editing) {
    if (st.visible) renderCurrentPage(host, st);
    else showSkeleton(st);
  }
}

function renderBarSafe(vm) {
  try {
    const el = renderBar(vm);
    if (el && typeof el.nodeType === "number") return el;
  } catch (err) {
    console.error("[记恶面板] 状态条渲染出错", err);
    reportIncidentMerged("v7_load", "panel|bar_render", TEN_MIN, "panel_bar_render", String(err?.stack || err).slice(0, 2000));
  }
  return fallbackBar(vm);
}

// 状态条渲染出错时的最小状态条:时间 · 地点 · 天气 · 状态灯 · 展开箭头
function fallbackBar(vm) {
  const sep = () => h("span", { class: "gp-bar-sep" }, "·");
  const parts = [];
  if (vm.time) parts.push(h("span", { class: "gp-bar-time" }, vm.time));
  if (vm.place) parts.push(sep(), h("span", { class: "gp-bar-place" }, vm.place));
  if (vm.weather) parts.push(sep(), h("span", { class: "gp-bar-weather" }, vm.weather));
  const light = vm.light || { state: "none", label: PD.LIGHT_LABELS.none, tags: [] };
  return h(
    "div",
    { class: "gp-bar", dataset: { gpState: light.state } },
    ...parts,
    h("span", { class: "gp-bar-grow" }),
    ...light.tags.map((t) => h("span", { class: "gp-light-tag" }, t)),
    h("span", { class: "gp-light", dataset: { state: light.state }, title: light.detail || light.label }, light.label),
    h(
      "button",
      {
        class: "gp-icon-btn gp-expander",
        type: "button",
        "aria-expanded": vm.expanded ? "true" : "false",
        "aria-label": vm.expanded ? "收起" : "展开",
        dataset: { gpAction: "toggle" },
      },
      icon("expand"),
    ),
  );
}

function tabsFor(st, env) {
  const vm = st.vm;
  const out = [];
  for (const def of PAGE_DEFS) {
    if (def.id === "classic" && env.settings.skin !== "classic") continue;
    if (def.module) {
      const m = vm.modules?.[def.module];
      if (!m || !(m.active || m.hasData)) continue;
    }
    out.push(def);
  }
  return out;
}

function ensureBody(host, st, env) {
  const tabs = tabsFor(st, env);
  if (!tabs.some((d) => d.id === st.page)) {
    st.page = tabs[0]?.id ?? "overview";
    st.pageDirty = true;
  }
  const tabsKey = `${tabs.map((d) => d.id).join(",")}|${st.page}`;
  if (st.els.page && st.tabsKey === tabsKey) return;
  st.tabsKey = tabsKey;
  if (!st.els.page) {
    st.els.failure = h("div", { class: "gp-failure-slot" });
    st.els.tabs = h("div", { class: "gp-tabs", role: "tablist" });
    // 滚动容器与卡片可聚焦:点选后焦点落在 shadow 内,按键由宿主拦住(评审 R4-H7)
    st.els.page = h("div", { class: "gp-page-slot gp-cq", tabindex: "0" });
    st.els.bodySlot.replaceChildren(h("div", { class: "gp-body", tabindex: "0" }, st.els.failure, st.els.tabs, st.els.page));
  }
  st.els.tabs.replaceChildren(...tabGroups(tabs, st.page));
}

// 页签分两排:数据类别(主排)与系统工具(次排,小字、带"系统工具"小标)。
// onPick 给了就各按钮自带点击(楼层对话框);没给时由宿主影子根的点击委托按 data-gp-page 切页
export function tabGroups(tabs, current, onPick = null) {
  const btn = (d) =>
    h(
      "button",
      {
        class: "gp-tab",
        type: "button",
        role: "tab",
        "aria-selected": d.id === current ? "true" : "false",
        dataset: onPick ? { gpTabGroup: d.group || "data" } : { gpPage: d.id, gpTabGroup: d.group || "data" },
        onclick: onPick ? () => onPick(d.id) : undefined,
      },
      d.label,
    );
  const data = tabs.filter((d) => (d.group || "data") === "data");
  const sys = tabs.filter((d) => d.group === "sys");
  return [
    h("div", { class: "gp-tabs-main", dataset: { gpTabRow: "data" } }, ...data.map(btn)),
    sys.length ? h("div", { class: "gp-tabs-sys", dataset: { gpTabRow: "sys" } }, h("span", { class: "gp-tabs-sys-label" }, "系统工具"), ...sys.map(btn)) : null,
  ].filter(Boolean);
}

function showSkeleton(st) {
  if (!st.els.page) return;
  if (!st.els.page.querySelector?.(".gp-skeleton")) st.els.page.replaceChildren(h("div", { class: "gp-skeleton" }));
}

function errorBox(msg) {
  return h("div", { class: "gp-page" }, h("div", { class: "gp-banner", dataset: { tone: "danger" } }, icon("warning"), msg));
}

function callPageRender(mod, def, vm, api) {
  for (const n of PAGE_RENDER_NAMES[def.id] || []) if (typeof mod[n] === "function") return mod[n](vm, api);
  if (def.module && typeof mod.renderModule === "function") return mod.renderModule(vm, api, def.module);
  if (typeof mod.render === "function") return mod.render(vm, api);
  if (typeof mod.default === "function") return mod.default(vm, api);
  throw new Error(`页面模块缺少渲染函数:${def.id}`);
}

// 经典页:卡上旧美化模板,数据口径同旧宏 {{GRUDGE_STATUS::n}}(本楼自有快照,时效渲染后删 近期目标)
function renderClassicPage(mod, vm, env) {
  const template = classicTemplate();
  if (!template.trim()) return h("div", { class: "gp-page" }, h("div", { class: "gp-empty" }, "本卡没有经典皮肤模板"));
  if (!vm.own) return h("div", { class: "gp-page" }, h("div", { class: "gp-empty" }, "本楼没有自有快照"));
  const data = PD.classicView(vm.data);
  // {{messageId}} 取本楼楼号,与旧宏 {{GRUDGE_STATUS::n}} 同口径(D7 十一 5)
  const frag = mod.renderClassic(template, data, { rawPaths: env.settings.classic_raw_paths, msgId: vm.idx });
  return h("div", { class: "gp-page gp-classic" }, frag);
}

function classicTemplate() {
  const viaLogic = callSafe(mods.statusLogic?.getStatusSettings)?.beautify_settings?.template;
  if (typeof viaLogic === "string") return viaLogic;
  const card = cardExt(stContext(), "grudge_beautify_template");
  return typeof card?.template === "string" ? card.template : "";
}

function renderCurrentPage(host, st) {
  const def = PAGE_BY_ID.get(st.page) || PAGE_BY_ID.get("overview");
  const slotEl = st.els.page;
  if (!slotEl) return;
  st.pageDirty = false;
  const seq = ++st.pageSeq;
  const key = PAGE_MODULE_OF[def.id];
  const mount = (mod) => {
    if (seq !== st.pageSeq || !host.isConnected) return;
    let el;
    try {
      el =
        def.id === "classic"
          ? renderClassicPage(mod, st.fullVm || st.vm, { settings: st.lastEnv?.settings || PANEL_DEFAULTS })
          : callPageRender(mod, def, st.fullVm || st.vm, apiFor(host, st, def));
      if (!el || typeof el.nodeType !== "number") el = errorBox("页面没有内容");
    } catch (err) {
      console.error("[记恶面板] 页面渲染出错", def.id, err);
      reportIncidentMerged("v7_load", `panel|page_${def.id}`, TEN_MIN, "panel_page_render", String(err?.stack || err).slice(0, 2000));
      el = errorBox("页面渲染出错");
    }
    slotEl.replaceChildren(el);
    st.built.add(def.id);
  };
  const loaded = pageMods.get(key);
  if (loaded) {
    mount(loaded);
    return;
  }
  showSkeleton(st);
  PAGE_LOADERS[key]()
    .then((mod) => {
      pageMods.set(key, mod);
      withScrollCompensation(() => mount(mod));
    })
    .catch((err) => {
      if (seq !== st.pageSeq) return;
      reportIncidentMerged("v7_load", `panel|load_${key}`, TEN_MIN, "panel_page_load", String(err?.stack || err).slice(0, 2000));
      st.pageDirty = true;
      withScrollCompensation(() => slotEl.replaceChildren(errorBox("页面模块加载失败")));
    });
}

// 重绘一个宿主(页面操作后调用):数据不变时只重绘当前页
function rerenderHost(host) {
  const st = hostStates.get(host);
  if (!st) return;
  st.renderKey = "";
  st.pageDirty = true;
  scheduleReconcile(st.idx);
}

// ------------------------------------------------------------------ 展开、页签、动作

function setExpanded(host, st, on) {
  if (st.expanded === !!on) return;
  withScrollCompensation(() => {
    st.expanded = !!on;
    st.collapsed = !st.expanded;
    st.renderKey = "";
    if (on) st.pageDirty = true;
    // 立即重绘本楼(同步),不等下一帧,补偿才能量到这次高度变化
    pending.ids.add(st.idx);
    if (frameHandle === null) {
      try {
        flushOne(st.idx);
      } finally {
        pending.ids.delete(st.idx);
      }
    }
  });
}

// 只对一楼对账(展开收起时同步执行,滚动补偿由调用方包住)。在点击处理器里调用,异常就地上报,
// 不从点击处理器冒出去
function flushOne(idx) {
  try {
    const env = readEnv();
    if (!env.on) return;
    const chatEl = document.getElementById("chat");
    const el = chatEl?.querySelector?.(`:scope > .mes[mesid="${idx}"]`);
    if (!el) return;
    PD.invalidatePanelDataCache();
    reconcileElement(el, idx, frameEnv(env));
  } catch (err) {
    console.error("[记恶面板] 楼层对账出错", idx, err);
    reportIncidentMerged("v7_load", "panel|reconcile", TEN_MIN, "panel_reconcile", String(err?.stack || err).slice(0, 2000));
  }
}

function setPage(host, st, page) {
  if (!PAGE_BY_ID.has(page) || st.page === page) return;
  withScrollCompensation(() => {
    st.page = page;
    st.pageDirty = true;
    st.tabsKey = "";
    const env = readEnv();
    ensureBody(host, st, env);
    if (st.visible || !io) renderCurrentPage(host, st);
    else showSkeleton(st);
  });
}

function hostActions(host, st) {
  return {
    toggle: () => setExpanded(host, st, !st.expanded),
    expand: () => setExpanded(host, st, true),
    collapse: () => setExpanded(host, st, false),
    setPage: (p) => setPage(host, st, p),
    fireCountdown: () => callSafe(fireCountdown),
    skipCountdown: () => callSafe(cancelCountdown, { byUser: true }),
    retrySave: () => retrySave(),
    triggerSync: () => triggerSync(),
    openFailure: () => {
      if (!st.expanded) setExpanded(host, st, true);
    },
  };
}

function onShadowClick(host, e) {
  const st = hostStates.get(host);
  if (!st) return;
  const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
  for (const node of path) {
    if (node === host || node === st.els.root) break;
    if (!node || node.nodeType !== 1) continue;
    const page = node.getAttribute?.("data-gp-page");
    if (page) {
      setPage(host, st, page);
      return;
    }
    const action = node.getAttribute?.("data-gp-action");
    if (!action) continue;
    const acts = hostActions(host, st);
    switch (action) {
      case "toggle":
        acts.toggle();
        return;
      case "expand":
        acts.expand();
        return;
      case "collapse":
        acts.collapse();
        return;
      case "cd-fire":
        acts.fireCountdown();
        return;
      case "cd-skip":
        acts.skipCountdown();
        return;
      case "save-retry":
        acts.retrySave();
        return;
      case "sync":
        acts.triggerSync();
        return;
      case "open-settings":
        openSettings();
        return;
      case "jump": {
        const n = Number(node.getAttribute("data-gp-target"));
        if (Number.isInteger(n)) jumpToFloor(n);
        return;
      }
      default:
        // 未知动作留给页面自己的监听器
        return;
    }
  }
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable === true || el.getAttribute?.("contenteditable") === "true";
}

// Ctrl+Z / Cmd+Z 撤销,Ctrl+Shift+Z / Ctrl+Y 重做:只在宿主 shadow 内、焦点不在输入控件上时(评审 R1-F16、R4-M1)
function onShadowKeydown(host, e) {
  const st = hostStates.get(host);
  if (!st) return;
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || e.altKey) return;
  const k = String(e.key || "").toLowerCase();
  const undo = k === "z" && !e.shiftKey;
  const redo = (k === "z" && e.shiftKey) || (k === "y" && !e.shiftKey);
  if (!undo && !redo) return;
  let within = false;
  try {
    within = host.matches(":focus-within");
  } catch (_e) {
    within = !!host.shadowRoot?.activeElement;
  }
  if (!within || isTypingTarget(host.shadowRoot?.activeElement)) return;
  e.preventDefault();
  loadEdit().then((edit) => {
    if (!edit) return;
    try {
      if (typeof edit.onHostKeydown === "function") edit.onHostKeydown({ undo, redo, msgId: st.idx, host });
      else if (undo) edit.undoLast?.(st.idx, { host });
      else edit.redoLast?.(st.idx, { host });
    } catch (err) {
      console.error("[记恶面板] 撤销或重做出错", err);
    }
  });
}

// ------------------------------------------------------------------ 失败卡片(D7 八)

// 分类原因:守门失败的失败码中文名、API 失败的类别中文名;身份核对失败(stale)与其余结果由 runner 在失败表的
// reason 里给了中文原因,不把英文码露给用户
function failureLabel(f) {
  const code = String(f?.code ?? "");
  if (Object.hasOwn(V7_FAIL_CODES, code)) return V7_FAIL_CODES[code];
  if (Object.hasOwn(API_ERROR_LABELS, code)) return API_ERROR_LABELS[code];
  if (f?.result === "exception") return V7_FAIL_CODES.engine;
  if (typeof f?.reason === "string" && f.reason.trim()) return f.reason.trim();
  return code || String(f?.result ?? "失败");
}

function fmtTime(ts) {
  const n = PD.toMs(ts);
  if (n === null || n <= 0) return "";
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderFailureCard(host, st, vm) {
  const slotEl = st.els.failure;
  if (!slotEl) return;
  const f = vm.light?.state === "failed" ? vm.failure : null;
  if (!f) {
    slotEl.replaceChildren();
    return;
  }
  const buttons = [];
  if (vm.isLatestAi) {
    buttons.push(h("button", { class: "gp-btn gp-btn-small", type: "button", dataset: { gpAction: "sync" } }, icon("refresh"), "重试"));
  }
  buttons.push(
    h(
      "button",
      { class: "gp-btn gp-btn-small", type: "button", onclick: (e) => openRawDialog(e.currentTarget, st, f) },
      icon("eye"),
      "查看原文",
    ),
  );
  slotEl.replaceChildren(
    h(
      "div",
      { class: "gp-card gp-failure", tabindex: "0" },
      h(
        "div",
        { class: "gp-card-head" },
        icon("warning"),
        h("span", { class: "gp-card-title" }, "状态同步失败"),
        h("span", { class: "gp-spacer" }),
        h("span", { class: "gp-muted gp-small gp-num" }, fmtTime(f.ts)),
      ),
      h(
        "div",
        { class: "gp-card-body" },
        h("div", {}, `原因:${failureLabel(f)}`),
        f.reason && f.reason !== failureLabel(f) ? h("div", { class: "gp-muted gp-small gp-pre" }, String(f.reason)) : null,
        f.finish_reason ? h("div", { class: "gp-muted gp-small" }, `结束原因:${f.finish_reason}`) : null,
        h("div", { class: "gp-row gp-wrap" }, ...buttons),
      ),
    ),
  );
}

// "查看原文":先问后端读事故接口,不可达时退回内存里的 rawTail;一律纯文本
function openRawDialog(anchor, st, failure) {
  openPopover({
    anchor,
    kind: "dialog",
    label: "失败原文",
    build: ({ close }) => {
      const body = h("div", { class: "gp-pop-body" }, h("div", { class: "gp-muted" }, "读取中…"));
      // 事故日志按失败当时的楼号记;删过中间楼后宿主楼号已变,按失败记录里的楼号查
      const msgId = Number.isInteger(failure?.msgId) ? failure.msgId : st.idx;
      fetchIncidents({ msgId, modules: INCIDENT_MODULES, limit: 5 })
        .then((items) => {
          if (!items.length) throw new Error("empty");
          body.replaceChildren(
            ...items.map((it) =>
              h(
                "div",
                { class: "gp-section" },
                h("div", { class: "gp-section-title" }, `${it.module ?? ""} · ${it.reason ?? ""}`),
                h("div", { class: "gp-muted gp-small" }, String(it.ts ?? "")),
                h("div", { class: "gp-copy-block" }, String(it.raw ?? "")),
              ),
            ),
          );
        })
        .catch(() => {
          const tail = String(failure?.rawTail ?? "");
          body.replaceChildren(
            h("div", { class: "gp-hint" }, "后端事故记录不可用,以下为本次会话内存里的原文末尾"),
            tail ? h("div", { class: "gp-copy-block" }, tail) : h("div", { class: "gp-empty" }, "没有记录"),
          );
        });
      return h(
        "div",
        { class: "gp-col" },
        h("div", { class: "gp-pop-head" }, icon("warning"), "失败原文"),
        body,
        h("div", { class: "gp-pop-foot" }, h("button", { class: "gp-btn", type: "button", onclick: () => close("done") }, "关闭")),
      );
    },
  });
}

async function fetchIncidents({ msgId = null, modules = INCIDENT_MODULES, since = null, limit = 5 } = {}) {
  const c = stContext();
  const headers = callSafe(c?.getRequestHeaders) || { "Content-Type": "application/json" };
  const chat = c?.chatId ?? callSafe(c?.getCurrentChatId) ?? null;
  const res = await fetch(INCIDENT_QUERY_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ chat, msgId, modules, since, limit }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  return Array.isArray(j?.items) ? j.items : [];
}

// ------------------------------------------------------------------ 自动重新对齐(D7 五 3)

// 只在两格互相匹配、或本格变量记下的正文在本楼已找不到且对方格也没对齐时交换(selfCheck 的
// mutual、orphan);有歧义或不满足时不动,状态灯只显示"错位"。总开关与状态功能由 flush 的 env.on 保证;
// 保存、hash_realign 上报与 grudge:status_updated {reason:"realign"} 由 floor_io 负责,这里不重复。
// 写入闸门拦下时不记"已尝试",记进 realignPending,等该楼的同步结束、倒计时取消或触发、保存状态
// 变化等事件后重试;闸门放行、真正发起交换后才记"已尝试",同一份数据只交换一次
function maybeRealign(host, st, env, slot) {
  const check = st.vm?.check;
  const eligible =
    check?.state === "misaligned" && Number.isInteger(check.realignTo) && (check.mutual === true || check.orphan === true);
  if (!eligible) {
    realignPending.delete(st.idx);
    return;
  }
  const io_ = deps.floorIo || callSafe(mods.statusLogic?.getFloorIo);
  const gate = deps.isFloorWriteBlocked || mods.statusLogic?.isFloorWriteBlocked;
  if (typeof io_?.realignSwipeVariables !== "function" || typeof gate !== "function") return;
  const msg = slot.msg;
  const key = `${env.chatId}|${st.idx}|${PD.slotDataFp(msg)}|${check.realignTo}`;
  if (realignTried.has(key)) {
    realignPending.delete(st.idx);
    return;
  }
  const verdict = callSafe(gate, st.idx, { mode: "old", purpose: "realign" });
  if (!verdict || verdict.blocked) {
    realignPending.set(st.idx, key);
    return;
  }
  realignPending.delete(st.idx);
  realignTried.add(key);
  // "快照未变"以对象身份核对两格(评审 R2-m8)
  const otherData = PD.varsAt(msg, check.realignTo)?.grudge_data ?? null;
  const expect = {
    chatId: env.chatId,
    msgRef: msg,
    swipeId: slot.swipeId,
    rawHash: st.rawHash,
    slotRef: slot.entry?.grudge_data ?? null,
    slotRefB: otherData,
    floorUid: slot.cls?.uid ?? null,
    rev: slot.meta?.rev ?? null,
    mode: "old",
  };
  Promise.resolve()
    .then(() => io_.realignSwipeVariables({ msgId: st.idx, a: slot.swipeId, b: check.realignTo, expect }))
    .catch((err) => console.error("[记恶面板] 自动对齐出错", err));
}

// ------------------------------------------------------------------ 页面 API

// panel_edit 按需加载;deps.loadEdit 可换成别的来源(静态测试页、单测)
function loadEdit() {
  if (mods.edit) return Promise.resolve(mods.edit);
  const load = typeof deps.loadEdit === "function" ? () => Promise.resolve().then(deps.loadEdit) : () => import("./panel_edit.js");
  return load()
    .then((m) => {
      if (!m) return null;
      mods.edit = m;
      return m;
    })
    .catch((err) => {
      reportIncidentMerged("v7_load", "panel|load_edit", TEN_MIN, "panel_edit_load", String(err?.stack || err).slice(0, 2000));
      return null;
    });
}

function getRunner() {
  if (runnerInst) return Promise.resolve(runnerInst);
  if (!runnerPending) {
    const p = typeof deps.getRunner === "function" ? callSafe(deps.getRunner) : callSafe(mods.statusLogic?.getV7Runner);
    runnerPending = Promise.resolve(p)
      .then((r) => {
        runnerInst = r || null;
        runnerPending = null;
        return runnerInst;
      })
      .catch(() => {
        runnerPending = null;
        return null;
      });
  }
  return runnerPending;
}

function getCommit() {
  if (commitInst) return Promise.resolve(commitInst);
  if (!commitPending) {
    const p = typeof deps.getCommit === "function" ? callSafe(deps.getCommit) : callSafe(mods.statusLogic?.getV7Commit);
    commitPending = Promise.resolve(p)
      .then((c) => {
        commitInst = c || null;
        commitPending = null;
        return commitInst;
      })
      .catch(() => {
        commitPending = null;
        return null;
      });
  }
  return commitPending;
}

function toast(message, level = "info") {
  const t = globalThis.toastr;
  const fn = t && typeof t[level] === "function" ? t[level] : t?.info;
  if (typeof fn === "function") fn.call(t, String(message), "记恶");
}

async function copyText(str) {
  const s = String(str ?? "");
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch (_e) {
    try {
      const ta = document.createElement("textarea");
      ta.value = s;
      ta.setAttribute("readonly", "");
      ta.style.setProperty("position", "fixed");
      ta.style.setProperty("left", "-9999px");
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch (_e2) {
      return false;
    }
  }
}

function downloadJson(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.setAttribute("href", url);
  a.setAttribute("download", String(name || "grudge_data.json"));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function retrySave() {
  const fio = deps.floorIo || callSafe(mods.statusLogic?.getFloorIo);
  const c = stContext();
  const chatId = c?.chatId ?? null;
  const p = typeof fio?.persistChat === "function" ? fio.persistChat({ chatId }) : Promise.resolve(callSafe(c?.saveChat));
  return Promise.resolve(p)
    .then((r) => {
      if (!fio && (r === undefined || r?.ok !== false)) {
        saveState = { unsaved: false, code: "saved" };
        scheduleReconcile("all");
      }
      return r;
    })
    .catch((err) => {
      toast("保存失败,请稍后重试", "error");
      console.error("[记恶面板] 重试保存出错", err);
    });
}

// 手动同步会调用一次状态模型,和设置页、悬浮同步按钮一样先问一句(2026-11-28 统一)。
// 确认框画在主控制面板的弹窗层里,先关掉本面板的浮层,免得浮层(z-index 30000)压住它
async function confirmManualSync() {
  closeAllPopovers("navigate");
  try {
    const kit = await import("../mainpanel/kit.js");
    return await kit.confirm({
      title: "立即同步状态?",
      items: [
        "会调用一次状态模型,按最新一条回复的正文重新整理状态,结果写进那一楼",
        "这一楼现在的状态会被新结果更新",
      ],
      okText: "同步",
      danger: false,
    });
  } catch (e) {
    return true; // 确认框加载不了时照旧执行(和改动前一样)
  }
}

function triggerSync() {
  const fn = deps.triggerManualSync || mods.statusLogic?.triggerManualSync;
  if (typeof fn !== "function") {
    toast("状态模块尚未加载", "warning");
    return Promise.resolve(false);
  }
  return confirmManualSync()
    .then((ok) => (ok ? fn() : false))
    .catch((err) => {
      console.error("[记恶面板] 手动同步出错", err);
      return false;
    });
}

// 打开记恶主控制面板并跳到「状态追踪」页(A4 八(四)3)。先关掉面板的全部浮层:浮层的遮罩(z-index 30000)
// 会压住主控制面板,window 捕获阶段的 keydown 监听也会把面板里的 Esc、Enter 截走
function openSettings() {
  closeAllPopovers("navigate");
  try {
    import("../mainpanel/shell.js")
      .then((m) => m.openPanel("status"))
      .catch((e) => console.warn("[记恶面板] 打开主控制面板失败:", e));
    setTimeout(() => {
      const card = document.querySelector(
        '[data-grudge-card="status-core"], #grudge-status-core-card, #grudge_status_core_card, #status_v7_core_card',
      );
      card?.scrollIntoView?.({ block: "start" });
    }, 60);
  } catch (err) {
    console.error("[记恶面板] 打开设置出错", err);
  }
}

function openUpgradeWizard() {
  closeAllPopovers("navigate");
  // 2026-11-28:不直接开向导,改成打开主控制面板「状态追踪」页,跳到"升级向导"那一行(和其它入口一致)
  try {
    import("../mainpanel/shell.js")
      .then((m) => {
        m.openPanel("status");
        setTimeout(() => {
          const el = document.getElementById("gm-st-v7-wizard");
          if (el) m.revealAndScroll(el);
        }, 80);
      })
      .catch((e) => console.warn("[记恶面板] 打开主控制面板失败:", e));
    return;
  } catch (err) {
    console.warn("[记恶面板] 跳到升级向导失败,改为直接打开向导", err);
  }
  return import("../status_upgrade.js")
    .then((m) => {
      const fn = m.openUpgradeWizard || m.openCardUpgrade || m.openUpgradeDialog || m.default;
      if (typeof fn === "function") return fn();
      openSettings();
      return null;
    })
    .catch(() => openSettings());
}

// 跳到某楼:在界面里就滚过去并展开;不在就提示并在浮层对话框里看该楼的面板页(D7 七 5)
function jumpToFloor(n, { page = null } = {}) {
  const el = document.querySelector(`#chat > .mes[mesid="${Number(n)}"]`);
  if (el) {
    el.scrollIntoView({ block: "start" });
    const host = hostOf(el);
    const st = host ? hostStates.get(host) : null;
    if (host && st) {
      if (page) st.page = page;
      setExpanded(host, st, true);
    }
    return true;
  }
  toast(`#${n} 未在界面加载`, "info");
  openFloorDialog(n, page || "overview");
  return false;
}

// 在浮层对话框里查看一个楼的面板页(页面渲染函数是纯的,不需要该楼在界面里)
function openFloorDialog(n, page = "overview") {
  const env = readEnv();
  const idx = Number(n);
  if (!Number.isInteger(idx) || !PD.isMountable(env.chat[idx])) {
    toast(`#${n} 不是可显示的楼`, "warning");
    return null;
  }
  PD.invalidatePanelDataCache();
  let vm = null;
  try {
    const fe = frameEnv(env);
    vm = PD.buildFloorVM(env.chat, idx, {
      pipeline: env.pipeline,
      bodyOf: env.bodyOf,
      bodyOfV6: env.bodyOfV6,
      activeModules: env.activeModules,
      roleCtx: { latestStatusIdx: fe.latestStatusIdx, latestAiIdx: fe.latestAiIdx, targets: fe.targets },
    });
  } catch (err) {
    console.error("[记恶面板] 对话框读楼出错", idx, err);
    reportIncidentMerged("v7_load", "panel|dialog_vm", TEN_MIN, "panel_reconcile", String(err?.stack || err).slice(0, 2000));
    toast(`#${idx} 读取出错`, "error");
    return null;
  }
  if (!vm) return null;
  const pages = PAGE_DEFS.filter((d) => d.id !== "classic" && (!d.module || vm.modules?.[d.module]?.active || vm.modules?.[d.module]?.hasData));
  let current = pages.some((d) => d.id === page) ? page : "overview";
  // 对话框里的页面同样可能开编辑会话:登记在 dialogStates,对话框关闭或 destroyAllHosts 时经 closeEditor 收尾
  const fakeState = { idx, id: `dlg${idx}`, editing: null, els: {}, dialog: true };
  dialogStates.add(fakeState);
  return openPopover({
    kind: "dialog",
    label: `#${idx} 状态`,
    onClose: (reason) => {
      dialogStates.delete(fakeState);
      closeHostEditor(fakeState, reason || "dialog_closed");
    },
    build: ({ close }) => {
      const pageEl = h("div", { class: "gp-page-slot gp-cq", tabindex: "0" });
      const tabs = h("div", { class: "gp-tabs", role: "tablist" });
      const show = () => {
        tabs.replaceChildren(
          ...tabGroups(pages, current, (id) => {
            current = id;
            show();
          }),
        );
        const def = PAGE_BY_ID.get(current);
        const key = PAGE_MODULE_OF[def.id];
        pageEl.replaceChildren(h("div", { class: "gp-skeleton" }));
        const load = pageMods.get(key) ? Promise.resolve(pageMods.get(key)) : PAGE_LOADERS[key]();
        load
          .then((mod) => {
            pageMods.set(key, mod);
            if (current !== def.id) return;
            const el = callPageRender(mod, def, { ...vm, dialog: true }, apiFor(null, fakeState, def, { vm, close }));
            pageEl.replaceChildren(el && typeof el.nodeType === "number" ? el : errorBox("页面没有内容"));
          })
          .catch((err) => {
            console.error("[记恶面板] 对话框页面出错", err);
            pageEl.replaceChildren(errorBox("页面加载失败"));
          });
      };
      show();
      return h(
        "div",
        { class: "gp-col" },
        h("div", { class: "gp-pop-head" }, `#${idx}`, h("span", { class: "gp-spacer" }), h("button", { class: "gp-icon-btn", type: "button", "aria-label": "关闭", onclick: () => close("done") }, icon("cancel"))),
        tabs,
        h("div", { class: "gp-pop-body" }, pageEl),
      );
    },
  });
}

// 传给页面渲染函数的 api。页面只经这里拿实例与动作,不直接碰宿主内部。
// 设置、管线、启用模块每次读取都取实时值:楼内宿主取最近一次渲染时的读数,浮层对话框里的楼
// (没有 lastEnv)直接读当前设置
function apiFor(host, st, def, extra = {}) {
  const livePipeline = () => st.lastEnv?.pipeline || readPipeline(stContext());
  return {
    host,
    hostId: st.id,
    idx: st.idx,
    page: def.id,
    module: def.module ?? null,
    dialog: !!st.dialog,
    close: extra.close ?? null,
    get chat() {
      const c = stContext();
      return Array.isArray(c?.chat) ? c.chat : [];
    },
    get chatId() {
      const c = stContext();
      return c?.chatId ?? null;
    },
    get settings() {
      return st.lastEnv?.settings || readPanelSettings(stContext());
    },
    get pipeline() {
      return livePipeline();
    },
    get activeModules() {
      const e = st.lastEnv;
      if (e && Array.isArray(e.activeModules)) return e.activeModules;
      return readActiveModules(stContext(), livePipeline());
    },
    get isV7() {
      return livePipeline() === "v7";
    },
    get bodyOf() {
      return readBodyOf();
    },
    data: PD,
    h,
    icon,
    openPopover,
    closeAllPopovers,
    toast,
    copyText,
    downloadJson,
    scheduleReconcile,
    rerender: () => (host ? rerenderHost(host) : null),
    setPage: (p) => (host ? setPage(host, st, p) : null),
    expand: () => (host ? setExpanded(host, st, true) : null),
    collapse: () => (host ? setExpanded(host, st, false) : null),
    jumpToFloor,
    openFloorDialog,
    openSettings,
    openUpgradeWizard,
    triggerSync,
    fireCountdown: () => callSafe(fireCountdown),
    skipCountdown: () => callSafe(cancelCountdown, { byUser: true }),
    retrySave,
    getRunner,
    getCommit,
    edit: loadEdit,
    getBusyInfo: readBusy,
    getCountdown: () => getCountdownState(),
    getFailures: () => readFailures(stContext()?.chatId ?? null),
    getSaveState: () => ({ ...saveState }),
    fetchIncidents,
    reportIncident,
    reportIncidentMerged,
    // 编辑会话登记:宿主被重建或销毁、对话框关闭时经 closeEditor 收尾;会话结束后补做被推迟的重绘。
    // 登记时顺手加载 panel_edit,收尾时手里一定有 closeEditor
    setEditing: (session) => {
      st.editing = session || null;
      if (session && !mods.edit) loadEdit();
      if (!session && host) rerenderHost(host);
    },
    getEditing: () => st.editing,
  };
}

// 某个宿主当前页的页面 api(静态测试页与集成测试用;页面渲染时拿到的就是同一个)
export function getHostApi(host, page = null) {
  const st = hostStates.get(host);
  if (!st) return null;
  const def = PAGE_BY_ID.get(page || st.page || "overview") || PAGE_BY_ID.get("overview");
  return apiFor(host, st, def);
}

// ------------------------------------------------------------------ 事件(D7 四)

function onWin(name, fn) {
  const handler = (e) => {
    try {
      fn(e?.detail || {});
    } catch (err) {
      console.error(`[记恶面板] ${name} 处理出错`, err);
    }
  };
  globalThis.addEventListener(name, handler);
  disposers.push(() => globalThis.removeEventListener(name, handler));
}

function markUpdated(msgId) {
  if (!Number.isInteger(msgId)) return;
  updatedMarks.set(msgId, Date.now());
  // 绿灯 3 秒后淡为常态:到点再对账一次
  setTimeout(() => scheduleReconcile(msgId), PD.UPDATED_GLOW_MS + 50);
}

// 被写入闸门拦下的自动对齐:相关状态变化后把这些楼排进下一帧重试
function retryPendingRealign() {
  if (realignPending.size) scheduleReconcile([...realignPending.keys()]);
}

function registerWindowEvents() {
  onWin("grudge:status_updated", (d) => {
    if (Number.isInteger(d.msgId)) {
      markUpdated(d.msgId);
      scheduleReconcile(d.msgId);
    } else if (Array.isArray(d.msgIds)) {
      for (const id of d.msgIds) markUpdated(id);
      scheduleReconcile(d.msgIds);
    } else {
      scheduleReconcile("last");
      scheduleReconcile("all");
    }
  });
  onWin("grudge:status_sync_queued", (d) => {
    if (Number.isInteger(d.msgId)) queuedMarks.add(d.msgId);
    scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "last");
  });
  onWin("grudge:status_sync_start", (d) => {
    if (Number.isInteger(d.msgId)) {
      queuedMarks.delete(d.msgId);
      syncMarks.set(d.msgId, Date.now());
    }
    scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "last");
  });
  onWin("grudge:status_sync_end", (d) => {
    if (Number.isInteger(d.msgId)) {
      syncMarks.delete(d.msgId);
      queuedMarks.delete(d.msgId);
    } else {
      syncMarks.clear();
    }
    scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "last");
    retryPendingRealign();
  });
  onWin("grudge:status_countdown", (d) => {
    scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "last");
    if (d.phase === "cancel" || d.phase === "fire") retryPendingRealign();
  });
  onWin("grudge:gen_lifecycle", (d) => {
    scheduleReconcile("last");
    if (d.phase && d.phase !== "started") retryPendingRealign();
  });
  onWin("grudge:failure_recorded", (d) => {
    if (!runnerInst) getRunner().then(() => scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "all"));
    scheduleReconcile(Number.isInteger(d.msgId) ? d.msgId : "all");
  });
  onWin("grudge:save_state", (d) => {
    saveState = { unsaved: !!d.unsaved, code: d.code ?? null };
    scheduleReconcile("all");
  });
  const onOff = (d) => {
    if (d.on === false) destroyAllHosts("master_changed");
    else scheduleReconcile("all");
  };
  onWin("grudge:master_changed", onOff);
  onWin("grudge:status_enabled_changed", onOff);
  onWin("grudge:panel_settings_changed", () => {
    settingsVer++;
    for (const host of liveHosts) {
      const st = hostStates.get(host);
      if (st) {
        st.renderKey = "";
        st.tabsKey = "";
        st.pageDirty = true;
      }
    }
    scheduleReconcile("all");
  });
  onWin("grudge:status_settings_changed", () => {
    settingsVer++;
    scheduleReconcile("all");
  });
}

function registerStEvents() {
  const c = stContext();
  const es = c?.eventSource;
  if (!es || typeof es.on !== "function") return false;
  const T = c.eventTypes || c.event_types || {};
  const add = (key, fallback, fn) => {
    const name = T[key] || fallback;
    const handler = (...args) => {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[记恶面板] ${name} 处理出错`, err);
      }
    };
    if (typeof es.makeLast === "function") es.makeLast(name, handler);
    else es.on(name, handler);
    disposers.push(() => callSafe(es.removeListener?.bind(es), name, handler));
  };
  const one = (id) => scheduleReconcile(Number(id));
  add("CHARACTER_MESSAGE_RENDERED", "character_message_rendered", one);
  // 酒馆助手会把 AI 楼误标成这个事件(A5 二(二))
  add("USER_MESSAGE_RENDERED", "user_message_rendered", one);
  add("MESSAGE_UPDATED", "message_updated", one);
  add("MESSAGE_EDITED", "message_edited", one);
  add("MESSAGE_SWIPED", "message_swiped", one);
  add("MESSAGE_SWIPE_DELETED", "message_swipe_deleted", (d) => scheduleReconcile(Number(d?.messageId ?? d)));
  // 参数是删除后的 chat.length,拿不到楼号。楼号整体改变,按楼号记的本地标记全部作废
  add("MESSAGE_DELETED", "message_deleted", () => {
    syncMarks.clear();
    queuedMarks.clear();
    updatedMarks.clear();
    realignPending.clear();
    scheduleReconcile("all");
  });
  add("MORE_MESSAGES_LOADED", "more_messages_loaded", () => scheduleReconcile("all"));
  add("CHAT_CHANGED", "chat_id_changed", (chatId) => {
    const cur = chatId ?? stContext()?.chatId ?? null;
    // 酒馆助手会伪发同一个 chatId:只做全量对账,不清缓存(A5 七(三))
    if (lastChatId !== undefined && cur !== lastChatId) {
      destroyAllHosts("chat_changed");
      syncMarks.clear();
      queuedMarks.clear();
      updatedMarks.clear();
      lastChatId = cur;
    }
    scheduleReconcile("all");
  });
  add("CHAT_LOADED", "chatLoaded", () => scheduleReconcile("all"));
  add("GENERATION_STARTED", "generation_started", (type, _opts, dry) => {
    if (dry || type === "quiet" || type === "impersonate") return;
    scheduleReconcile("last");
  });
  add("GENERATION_ENDED", "generation_ended", () => scheduleReconcile("last"));
  add("GENERATION_STOPPED", "generation_stopped", () => scheduleReconcile("last"));
  return true;
}

// 减少动效的三个来源里,系统偏好与 body 的 reduced-motion 类(酒馆自己的"减少动效"设置)会在
// 宿主不重绘的情况下变化,各挂一个监听,变化时全部宿主立即跟上;面板设置变化走 panel_settings_changed
function registerMotionWatch() {
  const resync = () => {
    const rm = readPanelSettings(stContext()).reduce_motion;
    for (const host of liveHosts) syncReducedMotion(host, rm);
  };
  try {
    const mq = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (mq) {
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", resync);
      else if (typeof mq.addListener === "function") mq.addListener(resync);
    }
  } catch (_e) {
    /* 不支持 matchMedia */
  }
  try {
    const body = document.body;
    if (typeof globalThis.MutationObserver !== "function" || !body) return;
    // 只看 class 属性;流式输出只改 body 的 data-generating,不会触发
    let last = !!body.classList?.contains("reduced-motion");
    const mo = new MutationObserver(() => {
      const now = !!document.body?.classList?.contains("reduced-motion");
      if (now === last) return;
      last = now;
      resync();
    });
    mo.observe(body, { attributes: true, attributeFilter: ["class"] });
    disposers.push(() => mo.disconnect());
  } catch (_e) {
    /* 观察不了就等下一次重绘 */
  }
}

// ------------------------------------------------------------------ 初始化

async function tryImport(loader, name, { report = true } = {}) {
  try {
    return await loader();
  } catch (err) {
    if (report) {
      reportIncidentMerged("v7_load", `panel|dep_${name}`, TEN_MIN, "panel_dep_load", String(err?.stack || err).slice(0, 2000), {
        dep: name,
      });
    }
    return null;
  }
}

// status_logic(旧文件)按需动态加载:没注入的依赖从它的导出取(名字见 panelHostWiring)。血统、派生、概览、
// 状态条与面板设置都是静态引用的新模块
async function loadDeps() {
  const statusLogic = deps.statusLogic ? deps.statusLogic : await tryImport(() => import("../status_logic.js"), "status_logic");
  mods.statusLogic = statusLogic;
  getRunner();
  getCommit();
  scheduleReconcile("all");
}

// 接线自检(给 U12 的集成冒烟测试用):下列依赖缺哪个,哪块功能就处于静默不工作状态——
// floorIo(自动对齐、重试保存)、isFloorWriteBlocked(自动对齐的闸门)、getBusyInfo(同步中与排队中的
// 权威状态)、bodyOf(P1 body_hash 的核对)、bodyKey(格归属判定与抽取共用缓存键)、triggerManualSync
// (重试与立即同步)、getRunner(失败卡片)、getCommit(编辑提交)。值为 true 表示已注入或 status_logic 已导出
// 同名函数(getFloorIo、isFloorWriteBlocked、getStatusBusyInfo、statusBodyFor、getStatusBodyKey、
// triggerManualSync、getV7Runner、getV7Commit,实现期修订七 1、3)
export function panelHostWiring() {
  const sl = mods.statusLogic || {};
  const fn = (x) => typeof x === "function";
  return {
    floorIo: !!deps.floorIo || fn(sl.getFloorIo),
    isFloorWriteBlocked: fn(deps.isFloorWriteBlocked) || fn(sl.isFloorWriteBlocked),
    getBusyInfo: fn(deps.getBusyInfo) || fn(sl.getStatusBusyInfo),
    bodyOf: fn(readBodyOf()),
    bodyKey: fn(deps.getStatusBodyKey) || fn(sl.getStatusBodyKey),
    triggerManualSync: fn(deps.triggerManualSync) || fn(sl.triggerManualSync),
    getRunner: fn(deps.getRunner) || fn(sl.getV7Runner),
    getCommit: fn(deps.getCommit) || fn(sl.getV7Commit),
  };
}

// initPanelHost(deps?):注册事件、观察器、共享样式;幂等。deps 可注入 getContext、getPanelSettings、
// getPipeline、getActiveModules、getBusyInfo、getRunner、getCommit、floorIo、isFloorWriteBlocked、
// triggerManualSync、bodyOf、bodyOfV6、getStatusBodyKey、isMasterOn、isStatusOn、statusLogic、loadEdit;
// 没给的按需从 status_logic.js 与 status_v7_settings.js 取。U12 接线时 floorIo、isFloorWriteBlocked、
// getBusyInfo、bodyOf/bodyOfV6((text, idx) 形态)、getStatusBodyKey 要么注入、要么由 status_logic 导出同名
// 函数,panelHostWiring() 可自检
export function initPanelHost(injected = {}) {
  if (isObj(injected)) deps = { ...deps, ...injected };
  if (inited) {
    scheduleReconcile("all");
    return { scheduleReconcile, destroyAllHosts, getHost, getHostState };
  }
  if (typeof document === "undefined") return null;
  inited = true;
  registerWindowEvents();
  if (!registerStEvents()) {
    reportIncident("v7_load", "panel_no_event_source", "", null);
  }
  registerMotionWatch();
  loadDeps().catch((err) => {
    console.error("[记恶面板] 依赖加载出错", err);
    scheduleReconcile("all");
  });
  scheduleReconcile("all");
  return { scheduleReconcile, destroyAllHosts, getHost, getHostState };
}
