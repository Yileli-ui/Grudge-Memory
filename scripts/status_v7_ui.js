// 状态追踪页里新版(v7)的设置(2026-11-28 面板重做,S2):
//  · 卡A「状态追踪」里的新版几行:这张卡用哪一版(切回旧版 / 改回新版 / 旧版提醒)、全局默认版本、状态模型思考档位、
//    角色档案从哪来、字段说明失效提示、倒计时显示在哪;
//  · 卡B「附加记录」(整张卡):每轮概览、近期目标、地点簿、势力簿;
//  · 卡C「正文尾面板」(整张卡):本卡的显示方式、皮肤、自定义样式、旧样式模板 + 全局的面板行为;
//  · 「更多设置 › 回滚与备份」:升级向导入口、写回时间标记、本卡还有哪些聊天用过新版、从备份恢复。
// 挂载:status.js 的 mountV7SettingsCards() 调 initStatusCoreCard / initModulesCard / initFloorDisplayCard(host, deps)。
// 三个函数都可以重复调用(切聊天时会再调一遍):同一个宿主只刷新、不重复绑事件;换了宿主就把旧的解绑。
// 卡C 里没保存的本卡改动按卡暂存在模块里,重画、宿主重建都不丢,换了卡才作废(毛病 67)。
// 外观照 kit.js 的结构和 gm- 类直接造节点(测试替身没有 HTML 解析,所以不用 innerHTML 拼模板);确认框用 kit 的 confirm;
// 动态文字一律 textContent 插入。编排层能力(runner、commit、忙碌查询、模块初始化)经 deps 注入;
// 卡升级向导、备份逻辑、启用扫描按需动态 import,加载失败只影响对应按钮。
//
// 宿主(status.js 画骨架时留的空 div):
//   #grudge-v7-core-card        卡A 里放新版几行的位置(这里不再包一层卡片)
//   #grudge-v7-modules-card     卡B 整张卡
//   #grudge-floor-display-card  卡C 整张卡
//   #gm-st-more-rollback        「更多设置 › 回滚与备份」小节标题下面的空 div(也可经 deps.rollbackHost 给);
//                               没有时这一节折叠着画在卡A 新版几行的末尾
//   #gm-st-v7-countdown-pos     (可选)「回复后先倒计时再更新」那行后面的空 div;没有时「倒计时显示在哪」画在新版几行的末尾
// deps(status.js 给):getV7LoadError、refreshStatusTab、getV7Commit、getV7Runner、runModuleInit、getStatusBusyInfo、
//   legacyEditor(旧样式模板编辑器,摆进卡C)、rollbackHost;可选 saveLegacyBeautify() → Promise<boolean>(给了,卡C 的
//   「保存到本卡」连旧样式模板一起存,模板自带的保存按钮藏起来;没给,模板留着自己的保存按钮)、isLegacyBeautifyDirty()。
import { MODULE_ROOTS, isPlainObject, stableJson } from "./status_roots.js";
import { PARAM_RANGES } from "./v7/registry.js";
import { toStatusView, isMasterEnabled, reportIncident } from "./utils.js";
import { esc, confirm as gmConfirm, markDirty, clearDirty } from "./mainpanel/kit.js";
import { isPanelOpen, isPageVisible, onPageShow, onPanelClosed } from "./mainpanel/shell.js";
import {
  CARD_KEYS,
  CHARA_SHEET_MODES,
  EVENTS,
  PANEL_ENUMS,
  PANEL_MAX_FLOORS_RANGE,
  CardWriteError,
  getCardKey,
  getCardModuleConfig,
  getCharaSheetModeInfo,
  getCurrentCard,
  getEnabledModules,
  getGlobal,
  getGlobalPanel,
  getModuleParams,
  getThinkingLevelSetting,
  guardModalKeys,
  isBriefEnabledSetting,
  isCardV7,
  readCardExtensionsFromServer,
  readCardKeyFromServer,
  resolvePipelineInfo,
  setGlobal,
  setGlobalPanel,
  writeCardBackup,
  writeCardKey,
} from "./status_v7_settings.js";

// 自动备份记的插件版本(与 status_upgrade.performBackup、manifest.json 一致)
const EXT_VERSION = "1.5.0";
const INHERIT = "inherit"; // 卡C 显示方式、皮肤的「跟随全局默认」:写卡时存 null,之后改全局默认这张卡跟着变(毛病 26)

// =====================================================================
// 节点小工具(照 kit.js 的结构造节点,纯文本插入)
// =====================================================================

function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style") el.setAttribute("style", v);
      else if (k === "text") el.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "checked" || k === "disabled" || k === "value" || k === "selected" || k === "open") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === "") continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const SCOPE_TEXT = { global: "全局", card: "本卡", chat: "本聊天", floor: "本楼", once: "一次性操作" };
const SCOPE_TIP = {
  global: "对所有聊天生效",
  card: "只对这张角色卡生效,存在角色卡里",
  chat: "只对当前这个聊天生效",
  floor: "只对某一楼生效",
  once: "点一次做一次,不保存设置",
};

function gmScope(kind) {
  if (!kind) return null;
  return h("span", { class: `gm-scope ${kind}`, title: SCOPE_TIP[kind] || null, text: SCOPE_TEXT[kind] || kind });
}

function gmTag(text, cls = "", title = null) {
  return h("span", { class: `gm-tag${cls ? ` ${cls}` : ""}`, title, text });
}

// kit.row:左边名字 + 一句说明,右边控件;stack=true 控件在下面占满一行
function gmRow({ label, desc = null, scope = null, ctrl = null, stack = false, id = null, cls = "" } = {}) {
  return h(
    "div",
    { class: `gm-row${stack ? " stack" : ""}${cls ? ` ${cls}` : ""}`, id },
    h(
      "div",
      { class: "gm-row-text" },
      h("div", { class: "gm-row-label" }, label, gmScope(scope)),
      desc ? h("div", { class: "gm-row-desc" }, desc) : null,
    ),
    h("div", { class: "gm-row-ctrl" }, ctrl),
  );
}

function gmSubRows(...children) {
  return h("div", { class: "gm-sub-rows" }, ...children);
}

// 开关;改了就存的加 data-instant(kit 不把它标成"有改动未保存")
function gmSwitch({ id = null, checked = false, instant = true, disabled = false, title = null, onChange = null } = {}) {
  const input = h("input", { type: "checkbox", id, checked: !!checked, disabled, "data-instant": instant ? true : null });
  if (onChange) input.addEventListener("change", () => onChange(input.checked, input));
  return h("label", { class: "gm-switch", title }, input, h("span"));
}

function gmSelect({ id = null, options = [], value, instant = true, disabled = false, onChange = null } = {}) {
  const sel = h("select", { class: "gm-select", id, disabled, "data-instant": instant ? true : null });
  for (const [v, t] of options) sel.append(h("option", { value: v, text: t, selected: String(v) === String(value) }));
  sel.value = String(value ?? "");
  if (onChange) sel.addEventListener("change", () => onChange(sel.value, sel));
  return sel;
}

// 数字框:draftKey 给了时,打了字还没确认的内容记在模块里,重画后放回(只用于全局设置)
const numDrafts = new Map();
function gmNum({ id = null, value = "", min, max, step = 1, unit = null, instant = true, draftKey = null, onCommit = null } = {}) {
  const input = h("input", {
    type: "number",
    class: "gm-input num",
    id,
    min: min !== undefined ? String(min) : null,
    max: max !== undefined ? String(max) : null,
    step: String(step),
    "data-instant": instant ? true : null,
    "data-gm-draft": draftKey,
  });
  input.value = String(value);
  if (draftKey) {
    const d = numDrafts.get(draftKey);
    if (d !== undefined && d !== String(value)) input.value = d;
    input.addEventListener("input", () => numDrafts.set(draftKey, input.value));
  }
  if (onCommit) {
    input.addEventListener("change", () => {
      if (draftKey) numDrafts.delete(draftKey);
      onCommit(input.value, input);
    });
  }
  return [input, unit ? h("span", { class: "gm-unit", text: unit }) : null];
}

function gmArea({ id = null, value = "", rows = 4, mono = true, placeholder = null, disabled = false, instant = false, onInput = null } = {}) {
  const ta = h("textarea", {
    class: `gm-textarea${mono ? "" : " prose"}`,
    id,
    rows: String(rows),
    placeholder,
    disabled,
    "data-instant": instant ? true : null,
  });
  ta.value = String(value ?? "");
  if (onInput) ta.addEventListener("input", () => onInput(ta.value, ta));
  return ta;
}

// kind: '' | 'primary' | 'danger' | 'plain'
function gmBtn({ id = null, text = "", icon = null, kind = "", small = false, title = null, disabled = false, attrs = null, onClick = null } = {}) {
  const b = h(
    "button",
    { type: "button", class: ["gm-btn", kind, small ? "small" : ""].filter(Boolean).join(" "), id, title, disabled, ...(attrs || {}) },
    icon ? h("i", { class: `fa-solid ${icon}` }) : null,
    text ? h("span", { text }) : null,
  );
  if (onClick) {
    b.addEventListener("click", (e) => {
      e?.preventDefault?.();
      if (!b.disabled) onClick(b, e);
    });
  }
  return b;
}

function gmCard({ id = null, icon = null, title, sub = null, scope = null, body = [], foot = null, jump = null } = {}) {
  return h(
    "div",
    { class: "gm-card", id, "data-gm-jump": jump },
    h(
      "div",
      { class: "gm-card-head" },
      h(
        "div",
        { class: "gm-grow" },
        h("h3", { class: "gm-card-title" }, icon ? h("i", { class: `fa-solid ${icon}` }) : null, title),
        sub ? h("div", { class: "gm-card-sub" }, sub) : null,
      ),
      gmScope(scope),
    ),
    h("div", { class: "gm-card-body" }, body),
    foot,
  );
}

function gmFoot({ left = null, right = null } = {}) {
  return h(
    "div",
    { class: "gm-card-foot" },
    left,
    h("span", { class: "gm-dirty" }, h("i", { class: "fa-solid fa-circle-exclamation" }), "有改动未保存"),
    h("span", { class: "gm-grow" }),
    right,
  );
}

// 折叠区:展开状态按 key 记在模块里,重画后照旧
const detailsOpen = new Map();
function gmMore({ id = null, key = null, title, hint = null, scope = null, body = [], open = false } = {}) {
  const k = key || id;
  const d = h(
    "details",
    { class: "gm-more", id, "data-gm-key": k },
    h("summary", null, h("span", { class: "gm-more-title", text: title }), gmScope(scope), hint ? h("span", { class: "gm-more-hint", text: hint }) : null),
    h("div", { class: "gm-more-body" }, body),
  );
  d.open = k && detailsOpen.has(k) ? detailsOpen.get(k) : !!open;
  if (k) d.addEventListener("toggle", () => detailsOpen.set(k, !!d.open));
  return d;
}

function gmSec({ title, desc = null, scope = null, id = null } = {}) {
  return h("div", { class: "gm-sec", id }, h("div", { class: "gm-sec-title" }, title, gmScope(scope)), desc ? h("div", { class: "gm-sec-desc" }, desc) : null);
}

// 提示条:kind '' / 'warn' / 'danger'
function gmCallout(content, kind = "", { id = null } = {}) {
  const icon = kind === "warn" || kind === "danger" ? "fa-triangle-exclamation" : "fa-circle-info";
  return h("div", { class: `gm-callout${kind ? ` ${kind}` : ""}`, id }, h("i", { class: `fa-solid ${icon}` }), h("div", null, content));
}

// 小字说明;kind '' / 'ok' / 'warn' / 'err'
function gmNote(text, kind = "") {
  return h("div", { class: `gm-v7-note${kind ? ` ${kind}` : ""}`, text });
}

// =====================================================================
// 通用:提示、写卡失败原因、实例管理
// =====================================================================

function toast(level, text) {
  try {
    const t = globalThis.toastr ?? globalThis.window?.toastr;
    const fn = t?.[level] || t?.info;
    if (typeof fn === "function") fn.call(t, text, "记恶");
  } catch {
    /* 提示失败不影响操作 */
  }
}

function safeCall(fn, ...args) {
  try {
    return typeof fn === "function" ? fn(...args) : null;
  } catch {
    return null;
  }
}

function describeWriteError(e) {
  if (e instanceof CardWriteError) {
    const map = {
      no_card: "现在没选单个角色",
      group_chat: "群聊不能写角色卡设置",
      card_changed: "当前角色已经换了,没有写入",
      invalid_value: "取值不对,没有写入",
      read_failed: "向服务器读角色卡失败,不确定服务器上是什么",
      unverified: "写完读回来不一致,服务器可能没存上",
      write_failed: "写入角色卡失败",
    };
    return map[e.code] || e.message;
  }
  return String(e?.message || e);
}

// 设置事件触发重画;宿主离开文档后自动解绑
function bindRerender(host, render, events) {
  const w = globalThis.window;
  const handler = () => {
    if (!host.isConnected) {
      for (const ev of events) w?.removeEventListener?.(ev, handler);
      return;
    }
    render();
  };
  for (const ev of events) w?.addEventListener?.(ev, handler);
  return () => {
    for (const ev of events) w?.removeEventListener?.(ev, handler);
  };
}

// 面板「打开设置」按这个标记滚到卡A 的新版几行(panel_host openSettings 认 data-grudge-card="status-core")
const CARD_MARKS = { core: "status-core", modules: "aux-books", floor: "floor-display" };
const instances = new Map(); // "core" | "modules" | "floor" → {host, deps, render, unbind, api, ...}
const renderFailReported = new Set();

function mountInstance(kind, host, deps, renderFn, events) {
  ensureGlobalHooks();
  let inst = instances.get(kind);
  if (inst && inst.host !== host) {
    // 宿主换了(页面整块重画):旧宿主的监听解绑,用新宿主重来
    inst.unbind?.();
    instances.delete(kind);
    inst = null;
  }
  if (!inst) {
    inst = { kind, host, deps: {}, unbind: null, gen: 0, els: {} };
    const render = () => {
      try {
        renderFn(inst);
      } catch (e) {
        console.error(`[记恶] 状态追踪新版设置(${kind})画不出来:`, e);
        if (!renderFailReported.has(kind)) {
          renderFailReported.add(kind);
          reportIncident("v7_load", `settings_card_${kind}_render_failed`, String(e?.stack || e).slice(0, 2000), null);
        }
      }
    };
    inst.render = render;
    inst.unbind = bindRerender(host, render, events);
    inst.api = {
      refresh: render,
      destroy: () => {
        inst.unbind?.();
        if (instances.get(kind) === inst) instances.delete(kind);
      },
    };
    instances.set(kind, inst);
  }
  inst.deps = deps && typeof deps === "object" ? deps : {};
  try {
    host.setAttribute?.("data-grudge-card", CARD_MARKS[kind]);
  } catch {
    /* 宿主不是元素时不标记 */
  }
  inst.render();
  return inst;
}

// 只登记一次:切到状态追踪页时刷新读数并自动查近期目标(毛病 88);关面板时选了「不保存」就丢掉卡C 的暂存
let globalHooksBound = false;
function ensureGlobalHooks() {
  if (globalHooksBound) return;
  globalHooksBound = true;
  try {
    onPageShow("status", () => onStatusPageShown());
  } catch (e) {
    console.warn("[记恶] 状态追踪页切换回调登记失败:", e);
  }
  try {
    onPanelClosed(() => reconcileAfterPanelClosed());
  } catch {
    /* 没有窗口对象(单元测试)时不需要 */
  }
}

function onStatusPageShown() {
  for (const kind of ["core", "modules", "floor"]) {
    const inst = instances.get(kind);
    if (inst?.host?.isConnected) inst.render();
  }
  if (instances.get("modules")?.host?.isConnected) scanGoals({ manual: false });
}

// 关面板时 kit 问过「有改动还没保存」、你选了不保存:卡片上的未保存标记已被清掉,暂存跟着作废,下次显示已保存的值
function reconcileAfterPanelClosed() {
  const inst = instances.get("floor");
  if (!floorPending && !legacyDirtyAvatar) return;
  if (inst?.cardEl && !inst.cardEl.classList?.contains?.("is-dirty")) {
    floorPending = null;
    legacyDirtyAvatar = null;
    inst.render();
  }
}

// 页内跳转:把外面所有折叠区都展开,滚过去闪一下
function jumpTo(id) {
  const el = globalThis.document?.getElementById?.(id);
  if (!el) return false;
  try {
    for (let d = el.closest?.("details"); d; d = d.parentElement?.closest?.("details")) {
      d.open = true;
      const k = d.getAttribute?.("data-gm-key");
      if (k) detailsOpen.set(k, true); // 重画后保持展开(不等 toggle 事件)
    }
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el.classList?.add("gm-v7-flash");
    setTimeout(() => el.classList?.remove("gm-v7-flash"), 1600);
  } catch {
    /* 跳不过去就算了 */
  }
  return true;
}

// =====================================================================
// 长任务:写回时间标记、扫描其他聊天、模块初始化都有 await,期间设置事件会重画,旧元素离开文档。
// 状态放在模块里:重画后的按钮照样禁用,进度写到当前挂着的那个元素上,也挡住重复执行。
// scope 记下发起时的聊天,换了聊天后的新页面不显示上一个聊天的进度。
// =====================================================================

const longTasks = new Map(); // name → {running, text, scope, el, refresh}

function chatScopeNow() {
  try {
    const c = globalThis.SillyTavern?.getContext?.();
    return `${c?.groupId ?? ""}|${c?.characterId ?? ""}|${c?.chatId ?? ""}`;
  } catch {
    return "";
  }
}

function taskOf(name) {
  if (!longTasks.has(name)) longTasks.set(name, { running: false, text: "", scope: null, el: null, refresh: null });
  return longTasks.get(name);
}

// 渲染时调用:本聊天发起的任务把显示元素换成新挂的这个;记下最新挂上的卡的重绘函数,任务结束时用它解除禁用。
// 返回是否正在运行(不论哪个聊天发起)
function attachTask(name, el, refresh = null, { showText = true } = {}) {
  const t = taskOf(name);
  t.refresh = refresh ? { fn: refresh, el } : t.refresh;
  const mine = t.scope === chatScopeNow();
  if (mine) {
    t.el = el;
    if (showText && t.text) el.textContent = t.text;
  } else if (t.running && showText) {
    el.textContent = "上一个聊天发起的处理还没完,完成后才能再点。";
  }
  return t.running;
}

function taskSay(name, text) {
  const t = taskOf(name);
  t.text = text;
  if (t.el && t.el.isConnected) t.el.textContent = text;
}

function taskStart(name, el) {
  const t = taskOf(name);
  if (t.running) return false;
  t.running = true;
  t.scope = chatScopeNow();
  t.el = el;
  t.startEl = el;
  t.text = "";
  // 确认框打开期间卡已重绘:让当前挂着的卡按"运行中"再画一次,进度随之写到新元素上
  if (!el?.isConnected && t.refresh?.el?.isConnected) safeCall(t.refresh.fn);
  return true;
}

function taskEnd(name) {
  const t = taskOf(name);
  t.running = false;
  const r = t.refresh;
  if (r && r.el !== t.startEl && r.el.isConnected) safeCall(r.fn);
}

function reenable(btn) {
  if (btn?.isConnected) btn.disabled = false;
}

// =====================================================================
// 最新状态楼快照(只用来显示各模块当前几行)
// =====================================================================

function varsAt(message) {
  const v = message?.variables;
  if (Array.isArray(v)) return v[message.swipe_id ?? 0] ?? null;
  return isPlainObject(v) ? v : null;
}

function latestStatusSnapshot() {
  let chat;
  try {
    chat = globalThis.SillyTavern?.getContext?.()?.chat;
  } catch {
    chat = null;
  }
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m || m.is_user) continue;
    const ad = varsAt(m)?.grudge_data;
    if (!isPlainObject(ad)) continue;
    let view;
    try {
      view = toStatusView(ad);
    } catch {
      view = null;
    }
    if (isPlainObject(view) && Object.keys(view).length) return { idx: i, data: ad };
  }
  return null;
}

function rowCount(snapshot, moduleName) {
  const root = snapshot?.data?.[moduleName];
  if (!isPlainObject(root)) return 0;
  return Object.keys(root).filter((k) => !k.startsWith("_") && isPlainObject(root[k])).length;
}

// =====================================================================
// 按需加载:卡升级向导与从备份恢复(status_upgrade.js)
// =====================================================================

const loadUpgrade = () => import("./status_upgrade.js");
const loadUpgradeLogic = () => import("./status_upgrade_logic.js");

async function openWizard(deps) {
  try {
    const mod = await loadUpgrade();
    await mod.openUpgradeWizard(deps);
  } catch (e) {
    console.error("[记恶] 升级向导没能加载:", e);
    reportIncident("card_upgrade", "wizard_load_failed", String(e?.stack || e).slice(0, 2000));
    toast("error", `升级向导没能打开:${e?.message || e}`);
  }
}

async function openRestore(deps) {
  try {
    const mod = await loadUpgrade();
    await mod.openRestoreDialog(deps);
  } catch (e) {
    console.error("[记恶] 从备份恢复没能加载:", e);
    reportIncident("card_upgrade", "restore_load_failed", String(e?.stack || e).slice(0, 2000));
    toast("error", `从备份恢复没能打开:${e?.message || e}`);
  }
}

// 恢复前先把卡上现在的设置备份一份(毛病 90):恢复错了还能再恢复回来。
// 卡上还没有任何备份时不建(那样恢复窗本来就打不开);现值和最新一份备份完全相同时也不重复建。
// 返回 {ok:true, ts} 或 {ok:true, skipped:"no_backup"|"same_as_newest", ts?};读写失败抛 CardWriteError
export async function backupBeforeRestore({ avatar, now = new Date() } = {}) {
  const logic = await loadUpgradeLogic();
  const ext = await readCardExtensionsFromServer({ avatar });
  const root = isPlainObject(ext[CARD_KEYS.backup]) ? ext[CARD_KEYS.backup] : {};
  const list = logic.listBackups(root);
  if (!list.length) return { ok: true, skipped: "no_backup" };
  const backup = logic.buildBackupObject(ext, { takenAt: now.toISOString(), extVersion: EXT_VERSION });
  const newest = root[list[0].ts];
  if (stableJson(newest?.keys ?? null) === stableJson(backup.keys)) return { ok: true, skipped: "same_as_newest", ts: list[0].ts };
  backup.note = "恢复前自动备份";
  const res = await writeCardBackup(logic.formatBackupTs(now), backup, { avatar });
  return { ok: true, ts: res.ts };
}

let restoreFlowBusy = false;

async function openRestoreFlow(inst, btn) {
  const card = getCurrentCard();
  if (!card?.avatar) {
    toast("warning", "现在没选单个角色,从备份恢复用不了");
    return;
  }
  if (restoreFlowBusy) return;
  restoreFlowBusy = true;
  btn.disabled = true;
  try {
    // 2026-11-28:恢复前的自动备份挪到恢复窗里点「恢复这份备份」确认之后(status_upgrade.backupThenRestore),
    // 打开窗口时不再先备份,免得只是看看也多存一份
    await openRestore(inst.deps);
  } finally {
    restoreFlowBusy = false;
    reenable(btn);
    // 期间重画过:新按钮是按"进行中"画成禁用的,再画一次放开
    if (!btn.isConnected) safeCall(instances.get("core")?.render);
  }
}

// =====================================================================
// 文案(纯函数,单测用)
// =====================================================================

const PIPE_TEXT = { v7: "新版(v7)", v6: "旧版(v6)" };

// 这张卡用哪一版:{pipe, source, text}
export function describePipeline(info) {
  const pipe = PIPE_TEXT[info?.pipeline] || PIPE_TEXT.v6;
  if (!info?.hasCard) {
    return { pipe, source: "按全局默认", text: `现在没选单个角色(群聊或没选角色),按全局默认用${pipe}。` };
  }
  const source = info.source === "card" ? "这张卡单独指定" : "跟着全局默认";
  return { pipe, source, text: `现在用${pipe},${source}。` };
}

// 字段说明失效提示(毛病 87):向导只给卡键还没标成新版的卡打开,卡键是 v7 时要先切回旧版
export function describeStaleNotes(stale, { cardKeyIsV7 = false } = {}) {
  const list = Array.isArray(stale) ? stale : [];
  if (!list.length) return "";
  const names = list
    .slice(0, 12)
    .map((s) => `【${s?.root ?? "?"}】${s?.field ?? "?"}${s?.sub ? `.${s.sub}` : ""}`)
    .join("、");
  const more = list.length > 12 ? ` 等共 ${list.length} 条` : "";
  const how = cardKeyIsV7
    ? "想重新导入:先点上面的「切回旧版」,再到「更多设置 › 回滚与备份」打开升级向导(向导只给还没标成新版的卡打开,第 1 步会先备份)。"
    : "想重新导入:到「更多设置 › 回滚与备份」打开升级向导(第 1 步会先备份)。";
  return `这张卡的新版规则里有 ${list.length} 条字段说明对应的字段已经不存在了(多半是插件更新后字段改了名):${names}${more}。这几条现在不起作用。${how}`;
}

const STOP_TEXT = { blocked_master: "记恶总开关关着", chat_changed: "中途换了聊天" };

// 写回时间标记的结果
export function describeMaterializeResult(res) {
  const floors = Number(res?.floors) || 0;
  const done = Number(res?.done) || 0;
  const stop = res?.stoppedReason ? STOP_TEXT[res.stoppedReason] || String(res.stoppedReason) : "";
  if (stop && !floors) return `没有执行:${stop}。`;
  if (!floors) return "本聊天没有要写回的时间标记。";
  const skipped = !stop && done < floors ? `;有 ${floors - done} 个这次没处理(那一楼正忙或没写成),可以再点一次` : "";
  return `完成:本聊天有 ${floors} 个新版楼带时间标记,处理了 ${done} 个${stop ? `;中途停下:${stop}` : ""}${skipped}。`;
}

// ---- 卡C 本卡部分:暂存 ↔ 卡上存的对象 ----

export function parseRawPaths(text) {
  const src = Array.isArray(text) ? text : String(text ?? "").split(/\r?\n/);
  return src.filter((p) => typeof p === "string").map((p) => p.trim()).filter(Boolean);
}

// 卡上 grudge_panel_settings → 卡C 的暂存形状;卡上没设或取值不认识的显示方式、皮肤按「跟随全局默认」
export function panelDraftFromCard(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    mode: PANEL_ENUMS.mode.includes(src.mode) ? src.mode : INHERIT,
    skin: PANEL_ENUMS.skin.includes(src.skin) ? src.skin : INHERIT,
    custom_css: typeof src.custom_css === "string" ? src.custom_css : "",
    raw_paths: parseRawPaths(src.classic_raw_paths).join("\n"),
  };
}

// 暂存 → 写卡的整份对象:「跟随全局默认」写成 null,不把当时继承来的全局值写死进卡(毛病 26)
export function buildCardPanelPayload(draft) {
  const d = isPlainObject(draft) ? draft : {};
  return {
    v: 1,
    mode: PANEL_ENUMS.mode.includes(d.mode) ? d.mode : null,
    skin: PANEL_ENUMS.skin.includes(d.skin) ? d.skin : null,
    custom_css: typeof d.custom_css === "string" ? d.custom_css : "",
    classic_raw_paths: parseRawPaths(d.raw_paths),
  };
}

export function panelDraftEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.skin === b.skin &&
    String(a.custom_css ?? "") === String(b.custom_css ?? "") &&
    parseRawPaths(a.raw_paths).join("\n") === parseRawPaths(b.raw_paths).join("\n")
  );
}

// =====================================================================
// 兼容出口:非阻塞确认框(status.js 删受保护内容前用),外观改用 kit 的确认框
// =====================================================================

export function confirmDialog(message, { okText = "确定", cancelText = "取消", danger = false, detail = null } = {}) {
  const lines = detail ? String(detail).split(/\n+/).map((s) => s.trim()).filter(Boolean) : [];
  return gmConfirm({
    title: String(message ?? ""),
    html: lines.length ? `<div class="gm-dlg-lead">${lines.map((l) => esc(l)).join("<br>")}</div>` : "",
    okText,
    cancelText,
    danger,
  });
}

// =====================================================================
// 一、卡A「状态追踪」里的新版几行 +「回滚与备份」
// =====================================================================

const THINKING_OPTIONS = [
  ["off", "关闭"],
  ["low", "低"],
  ["high", "高"],
  ["max", "最高"],
  ["default", "不发送(用模型自己的默认)"],
];
const SHEET_OPTIONS = [
  ["model", "状态模型抄录"],
  ["code", "代码原样抄录"],
];
const SHEET_TEXT = Object.fromEntries(SHEET_OPTIONS);
const PIPELINE_OPTIONS = [
  ["v7", "新版(v7)"],
  ["v6", "旧版(v6)"],
];
const COUNTDOWN_OPTIONS = [
  ["floating", "悬浮窗"],
  ["inline", "正文尾面板里"],
  ["both", "两处都显示"],
];

const dismissedReminders = new Set(); // 这次打开酒馆期间不再提醒升级的卡(头像文件名)

export function initStatusCoreCard(host, deps = {}) {
  if (!host) return null;
  return mountInstance("core", host, deps, renderCore, [EVENTS.statusSettings]).api;
}

function renderCore(inst) {
  const { host, deps } = inst;
  const card = getCurrentCard();
  const info = resolvePipelineInfo();
  const out = [];

  const loadError = safeCall(deps.getV7LoadError);
  if (loadError) {
    out.push(
      gmCallout(`新版(v7)的代码没能加载,原因:${loadError}。这期间状态更新按旧版做;排查请看「工具与排查 › 最近的问题」。`, "danger", {
        id: "gm-st-v7-load-error",
      }),
    );
  }
  out.push(versionRow(inst, info, card));
  const reminder = upgradeReminder(inst, info, card);
  if (reminder) out.push(reminder);
  out.push(globalPipelineRow(inst, info), thinkingRow(), sheetRow());
  const staleSlot = h("div", { id: "gm-st-v7-stale" });
  out.push(staleSlot);

  // 「回滚与备份」:更多设置里留了位置就画在那里(小节标题由状态追踪页画;状态追踪关着时也看得见,毛病 51),
  // 否则折叠着放在这几行末尾
  const rbHost = findRollbackHost(inst);
  const rbNodes = rollbackNodes(inst, card, info);
  if (rbHost && rbHost !== host && !host.contains?.(rbHost)) {
    rbHost.replaceChildren(...rbNodes);
  } else {
    out.push(
      gmMore({
        id: "gm-st-v7-rollback-fold",
        key: "v7-rollback",
        title: "回滚与备份",
        hint: "升级向导、写回时间标记、从备份恢复",
        body: rbNodes,
      }),
    );
  }

  // 「倒计时显示在哪」:状态追踪页在「回复后先倒计时再更新」后面留了位置就画在那里;
  // 没留就放在这几行最后,紧挨着下面那行「回复后先倒计时再更新」
  const cdHost = globalThis.document?.getElementById?.("gm-st-v7-countdown-pos");
  const cdRow = countdownRow();
  if (cdHost && cdHost !== host && !host.contains?.(cdHost)) cdHost.replaceChildren(cdRow);
  else out.push(cdRow);

  host.replaceChildren(...out);
  // 旧的「本卡仍在使用 v6」页顶横幅已并进上面的版本行(对照表 797–799 号):挂着就撤掉
  safeCall(() => {
    const banner = globalThis.document?.getElementById?.("grudge-upgrade-banner");
    if (banner && globalThis.document?.getElementById?.("tab-status")?.contains?.(banner)) banner.remove();
  });
  fillStaleNotes(inst, staleSlot, info);
}

function findRollbackHost(inst) {
  const given = inst.deps?.rollbackHost;
  if (given instanceof Node && given.isConnected) return given;
  return globalThis.document?.getElementById?.("gm-st-more-rollback") ?? null;
}

function versionRow(inst, info, card) {
  const d = describePipeline(info);
  const ctrl = [gmTag(d.pipe, info.pipeline === "v7" ? "ok" : "old")];
  // 点按钮时就钉住这张卡:确认框打开期间当前卡变了,写入会被拒(card_changed),不会写到别的卡上
  if (card && info.pipeline === "v7") {
    ctrl.push(
      gmBtn({
        id: "gm-st-v7-to-v6",
        text: "切回旧版",
        icon: "fa-rotate-left",
        small: true,
        title: "这张卡固定改用旧版,不改已有数据",
        onClick: (b) => switchCardPipeline(inst, b, "v6", card.avatar),
      }),
    );
  }
  // 全局默认为新版时,单独切回旧版的卡可以直接改回(卡上没有新版规则时用内置规则,与全局口径相同)
  if (card && info.pipeline === "v6" && (getCardModuleConfig() || info.globalValue === "v7")) {
    ctrl.push(
      gmBtn({
        id: "gm-st-v7-to-v7",
        text: "改回新版",
        icon: "fa-rotate-right",
        small: true,
        title: "沿用卡上已有的新版规则,不重新导入",
        onClick: (b) => switchCardPipeline(inst, b, "v7", card.avatar),
      }),
    );
  }
  const desc = card ? `${d.text}新版能在每条回复末尾的面板里直接改状态,还有附加记录;旧版是以前的做法,只为老卡留着。` : d.text;
  return gmRow({ id: "gm-st-v7-version", label: "这张卡用哪一版", scope: "card", desc, ctrl });
}

// 旧版提醒(原页顶横幅,合并进来):只提醒从没升级过的旧版卡;升级过又切回旧版的卡用「改回新版」
function upgradeReminder(inst, info, card) {
  if (!card?.avatar || info.pipeline === "v7" || dismissedReminders.has(card.avatar)) return null;
  if (getCardModuleConfig()) return null;
  return gmCallout(
    [
      h("div", {
        text: "这张卡还在用旧版。新版能在正文尾面板里直接改状态,还有附加记录;可以用升级向导把旧版规则导进新版(先备份,旧设置一个字都不改)。",
      }),
      h(
        "div",
        { class: "gm-btns gm-v7-reminder-btns" },
        gmBtn({
          id: "gm-st-v7-goto-wizard",
          text: "去升级",
          icon: "fa-arrow-right",
          kind: "primary",
          small: true,
          onClick: () => {
            if (!jumpTo("gm-st-v7-wizard")) toast("info", "升级向导在「更多设置 › 回滚与备份」里");
          },
        }),
        gmBtn({
          id: "gm-st-v7-dismiss",
          text: "这次不再提示",
          kind: "plain",
          small: true,
          title: "这次打开酒馆期间不再提醒这张卡,刷新页面后恢复",
          onClick: () => {
            dismissedReminders.add(card.avatar);
            inst.render();
          },
        }),
      ),
    ],
    "warn",
    { id: "gm-st-v7-reminder" },
  );
}

async function switchCardPipeline(inst, btn, value, pinned) {
  if (!pinned) return;
  const hasCfg = !!getCardModuleConfig();
  const ok = await gmConfirm(
    value === "v6"
      ? {
          title: "这张卡改用旧版(v6)?",
          items: [
            "这张卡以后固定用旧版做状态更新,全局默认版本再怎么改都不影响它",
            "已有楼层里的状态数据一律不动,也不调模型",
            "随时可以点「改回新版」回来;轮次、锁和附加记录会接上",
          ],
          okText: "改用旧版",
          danger: false,
        }
      : {
          title: "这张卡改回新版(v7)?",
          items: [
            hasCfg ? "沿用这张卡上已有的新版规则,不重新导入" : "这张卡没导入过新版规则,按内置规则运行(和其他跟着全局默认用新版的卡一样)",
            "已有楼层里的状态数据一律不动,也不调模型",
            "想重新从旧版规则导入,用「更多设置 › 回滚与备份」里的升级向导",
          ],
          okText: "改回新版",
          danger: false,
        },
  );
  if (!ok) return;
  await writePipeline(btn, value, pinned, inst.deps);
}

// pinned:点按钮时的那张卡。全局默认为旧版时,改回新版前再向服务器确认这张卡确有新版规则
// (这种情况下新版只能逐卡经向导升级);全局默认已是新版时,没有卡上规则也按内置规则运行,直接改
async function writePipeline(btn, value, pinned, deps) {
  if (!pinned) return;
  if (getCurrentCard()?.avatar !== pinned) {
    toast("warning", "当前角色已经换了,没有写入");
    return;
  }
  btn.disabled = true;
  try {
    if (value === "v7" && resolvePipelineInfo().globalValue !== "v7") {
      let cfg;
      try {
        cfg = await readCardKeyFromServer(CARD_KEYS.moduleConfig, { avatar: pinned });
      } catch (e) {
        toast("error", `没能改回新版:${describeWriteError(e)}`);
        return;
      }
      if (!isPlainObject(cfg)) {
        toast("warning", "服务器上这张卡没有新版规则,请用「更多设置 › 回滚与备份」里的升级向导升级");
        return;
      }
    }
    await writeCardKey(CARD_KEYS.pipeline, value, { avatar: pinned });
    toast("success", value === "v7" ? "这张卡已改回新版" : "这张卡已改用旧版");
    safeCall(deps.refreshStatusTab);
  } catch (e) {
    toast("error", `没能切换版本:${describeWriteError(e)}`);
  } finally {
    reenable(btn);
  }
}

// 全局默认版本:卡上没单独指定的卡(含群聊)都按它。改成新版不经向导、不备份、不改任何卡,
// 卡上原来的旧版设置原样保留,随时可改回(2026-10-01 用户要求一键全部用新版)
function globalPipelineRow(inst, info) {
  const sel = gmSelect({
    id: "gm-st-v7-global-pipe",
    options: PIPELINE_OPTIONS,
    value: info.globalValue,
    onChange: async (v, s) => {
      const prev = resolvePipelineInfo().globalValue;
      if (v === prev) return;
      const ok = await gmConfirm(
        v === "v7"
          ? {
              title: "全局默认改成新版(v7)?",
              items: [
                "所有没单独指定版本的卡(包括群聊)从下一次状态更新起用新版",
                "不经过升级向导、不备份、不改任何角色卡;卡上原来的旧版设置原样保留",
                "单独指定了旧版的卡不受影响",
                "随时可以改回旧版",
              ],
              okText: "改成新版",
              danger: false,
            }
          : {
              title: "全局默认改回旧版(v6)?",
              items: ["所有没单独指定版本的卡从下一次状态更新起用旧版", "已经写下的新版楼层数据保留,旧版也读得懂", "随时可以再改成新版"],
              okText: "改回旧版",
              danger: false,
            },
      );
      if (!ok) {
        s.value = prev;
        return;
      }
      if (!setGlobal("pipeline_default", v)) {
        s.value = resolvePipelineInfo().globalValue;
        return;
      }
      toast("success", v === "v7" ? "全局默认已改成新版" : "全局默认已改回旧版");
      safeCall(inst.deps.refreshStatusTab);
    },
  });
  return gmRow({
    id: "gm-st-v7-global-pipe-row",
    label: "全局默认版本",
    scope: "global",
    desc: "没单独指定版本的卡(包括群聊)都用这一版。改成新版不需要升级向导,也不改任何角色卡。",
    ctrl: sel,
  });
}

function thinkingRow() {
  const sel = gmSelect({
    id: "gm-st-v7-thinking",
    options: THINKING_OPTIONS,
    value: getThinkingLevelSetting(),
    onChange: (v, s) => {
      if (!setGlobal("api_thinking", v)) s.value = getThinkingLevelSetting();
    },
  });
  return gmRow({
    id: "gm-st-v7-thinking-row",
    label: "状态模型思考档位",
    scope: "global",
    desc: "状态更新时发给状态模型的思考强度,开得越高越慢、越费。只管状态更新这一次调用,和记忆检索页的「检索前先想一想」是两回事。",
    ctrl: sel,
  });
}

// 角色档案从哪来:下拉改的是全局设置;卡上新版规则另外定了时,旁边写明这张卡实际用哪种(毛病 52)
function sheetRow() {
  const sheet = getCharaSheetModeInfo();
  const g = getGlobal("v7", {}) || {};
  const globalMode = CHARA_SHEET_MODES.includes(g.chara_sheet_mode) ? g.chara_sheet_mode : "model";
  const sel = gmSelect({
    id: "gm-st-v7-sheet",
    options: SHEET_OPTIONS,
    value: globalMode,
    onChange: (v, s) => {
      const cur = getGlobal("v7", {}) || {};
      if (!setGlobal("v7", { ...cur, chara_sheet_mode: v })) {
        s.value = CHARA_SHEET_MODES.includes(cur.chara_sheet_mode) ? cur.chara_sheet_mode : "model";
      }
    },
  });
  const override = sheet.source === "card";
  const desc =
    "正文里用 <chara_sheet> 写的角色外观档案,由谁抄进状态的「角色档案」:状态模型逐字抄,或代码直接解析(这时提示词会让状态模型别写这一块)。只有新版用到。" +
    (override ? `这张卡的新版规则里另外定了「${SHEET_TEXT[sheet.mode]}」,以卡上为准;这里改的是其他卡用的全局设置。` : "");
  const ctrl = override ? [gmTag(`这张卡实际用:${SHEET_TEXT[sheet.mode]}`, "warn"), sel] : [sel];
  return gmRow({ id: "gm-st-v7-sheet-row", label: "角色档案从哪来", scope: "global", desc, ctrl });
}

function countdownRow() {
  const gp = getGlobalPanel();
  const sel = gmSelect({
    id: "gm-st-v7-countdown",
    options: COUNTDOWN_OPTIONS,
    value: gp.countdown_display,
    onChange: (v, s) => {
      if (!setGlobalPanel({ countdown_display: v })) s.value = getGlobalPanel().countdown_display;
    },
  });
  return gmRow({
    id: "gm-st-v7-countdown-row",
    label: "倒计时显示在哪",
    scope: "global",
    desc: "状态更新前的倒计时显示在屏幕上的悬浮窗,还是正文尾面板的状态条上(两处都带「立即更新」「跳过本轮」)。只在开了「回复后先倒计时再更新」时有用;显示方式是旧宏的卡总会出悬浮窗。",
    ctrl: sel,
  });
}

// 本卡字段说明指向已不存在的路径时提示一句(异步;期间重画过就不写)
async function fillStaleNotes(inst, slot, info) {
  const gen = ++inst.gen;
  const cfg = getCardModuleConfig();
  if (!cfg || !Array.isArray(cfg.field_notes) || !cfg.field_notes.length) return;
  try {
    const [logic, registry] = await Promise.all([loadUpgradeLogic(), import("./v7/registry.js")]);
    const stale = logic.findStaleFieldNotes(cfg, registry);
    if (!stale.length || inst.gen !== gen || !slot.isConnected) return;
    slot.replaceChildren(
      gmCallout(
        [
          h("div", { text: describeStaleNotes(stale, { cardKeyIsV7: info.cardValue === "v7" }) }),
          h(
            "div",
            { class: "gm-btns gm-v7-reminder-btns" },
            gmBtn({ text: "去升级向导", icon: "fa-arrow-right", kind: "plain", small: true, onClick: () => jumpTo("gm-st-v7-wizard") }),
          ),
        ],
        "warn",
      ),
    );
  } catch (e) {
    console.warn("[记恶] 字段说明检查失败:", e);
  }
}

// ---- 回滚与备份 ----

function rollbackNodes(inst, card, info) {
  const keyV7 = info.cardValue === "v7";
  const nodes = [];

  // 升级向导(入口只留这一处;版本行、字段说明提示里的「去升级」都跳到这里)
  const wizardDesc = !card
    ? "现在没选单个角色(群聊或没选角色),用不了。"
    : keyV7
      ? "这张卡已经标成新版。要重新从旧版规则导入,先在「状态追踪」卡里点「切回旧版」,再回来打开向导。"
      : "把这张卡旧版提示词里有用的规则挑出来导进新版,再把这张卡改成新版。共 5 步:备份、逐条确认、看差异、写入、完成;旧版设置一个字都不改,之后随时可以切回旧版。";
  nodes.push(
    gmRow({
      id: "gm-st-v7-wizard",
      label: "升级本卡到新版(向导)",
      scope: "card",
      desc: wizardDesc,
      ctrl: gmBtn({
        id: "gm-st-v7-open-wizard",
        text: "打开升级向导…",
        icon: "fa-arrow-up-right-dots",
        kind: "primary",
        small: true,
        disabled: !card || keyV7,
        onClick: () => openWizard(inst.deps),
      }),
    }),
  );

  // 写回时间标记:只改本聊天(旧小标误写"本卡",毛病 86)
  const matMsg = h("div", { id: "gm-st-v7-materialize-msg", class: "gm-v7-progress" });
  const matRunning = attachTask("materialize", matMsg, inst.render);
  nodes.push(
    gmRow({
      id: "gm-st-v7-materialize",
      label: "把时间标记写回文字(退回旧版前用)",
      scope: "chat",
      desc: "新版把角色离场时间这类时间标记单独记着,显示时才接到字段后面。打算长期退回旧版、或换回旧版插件之前,在每个用过新版的聊天里点一次,把标记接到字段文字末尾,免得丢。",
      ctrl: gmBtn({
        id: "gm-st-v7-run-materialize",
        text: "写回本聊天",
        icon: "fa-clock-rotate-left",
        small: true,
        disabled: matRunning,
        onClick: (b) => runMaterialize(b, matMsg, inst.deps),
      }),
    }),
    matMsg,
  );

  const listMsg = h("div", { id: "gm-st-v7-list-chats-msg", class: "gm-v7-progress" });
  const listRunning = attachTask("listChats", listMsg, inst.render);
  nodes.push(
    gmRow({
      id: "gm-st-v7-list-chats",
      label: "本卡还有哪些聊天用过新版",
      scope: "card",
      desc: "只读:逐个读这个角色的全部聊天,列出含新版楼的聊天和楼数(也包括当前聊天),方便挨个去写回时间标记。不改任何东西。",
      ctrl: gmBtn({
        id: "gm-st-v7-run-list-chats",
        text: "查一下",
        icon: "fa-list",
        small: true,
        disabled: listRunning,
        onClick: (b) => runListChats(b, listMsg, inst.deps),
      }),
    }),
    listMsg,
  );

  // 从备份恢复:不随「启用状态追踪」关掉而藏起来或禁用(毛病 51),恢复前先自动备份(毛病 90)
  nodes.push(
    gmRow({
      id: "gm-st-v7-restore",
      label: "从备份恢复",
      scope: "card",
      desc: card
        ? "升级向导第 1 步会在角色卡里留备份。选一份对照着写回角色卡;恢复前会先把卡上现在的设置也备份一份,恢复错了还能再恢复回来。关掉状态追踪也能用。"
        : "现在没选单个角色(群聊或没选角色),用不了。",
      ctrl: gmBtn({
        id: "gm-st-v7-open-restore",
        text: "从备份恢复…",
        icon: "fa-box-archive",
        small: true,
        disabled: !card || restoreFlowBusy,
        onClick: (b) => openRestoreFlow(inst, b),
      }),
    }),
  );
  return nodes;
}

async function getCommit(deps) {
  if (typeof deps.getV7Commit !== "function") throw new Error("新版的写入接口还没接上");
  const c = await deps.getV7Commit();
  if (!c) throw new Error("新版的写入接口用不了(新版代码可能没加载成功)");
  return c;
}

async function runMaterialize(btn, statusEl, deps) {
  if (taskOf("materialize").running) return;
  const ok = await gmConfirm({
    title: "把本聊天的时间标记写回文字?",
    items: [
      "只改当前这个聊天:把新版楼里单独记着的时间标记,接到对应字段文字的末尾",
      "长期退回旧版、或换回旧版插件之前用;不删数据、不调模型",
      "可以重复执行(已经接上的不会再接一遍);这一步没有撤销按钮",
    ],
    okText: "写回",
    danger: true,
  });
  if (!ok || !taskStart("materialize", statusEl)) return;
  btn.disabled = true;
  taskSay("materialize", "处理中…");
  try {
    const commit = await getCommit(deps);
    const res = await commit.materializeChatStamps({
      onProgress: (p) => {
        if (p && typeof p === "object") taskSay("materialize", `处理中:${p.done ?? "?"} / ${p.total ?? p.floors ?? "?"}`);
      },
    });
    taskSay("materialize", describeMaterializeResult(res));
  } catch (e) {
    reportIncident("v7_rollback", "materialize_failed", String(e?.stack || e?.message || e).slice(0, 2000));
    taskSay("materialize", `没完成:${e?.message || e}`);
  } finally {
    taskEnd("materialize");
    reenable(btn);
  }
}

async function runListChats(btn, listEl, deps) {
  if (!taskStart("listChats", listEl)) return;
  btn.disabled = true;
  taskSay("listChats", "正在逐个读聊天…");
  try {
    const commit = await getCommit(deps);
    const list = (await commit.listChatsWithV7Floors()) || [];
    let cur = "";
    try {
      cur = String(globalThis.SillyTavern?.getContext?.()?.chatId ?? "");
    } catch {
      cur = "";
    }
    if (!list.length) {
      taskSay("listChats", "这个角色的聊天里没找到新版楼。");
    } else {
      const lines = list.map((x) => `· ${x.chatFile}(新版楼 ${x.v7Floors} 个)${cur && String(x.chatFile) === cur ? " · 当前聊天" : ""}`);
      taskSay("listChats", `这些聊天里有新版楼(要写回时间标记,请逐个打开它们,再点「写回本聊天」):\n${lines.join("\n")}`);
    }
  } catch (e) {
    reportIncident("v7_rollback", "list_chats_failed", String(e?.stack || e?.message || e).slice(0, 2000));
    taskSay("listChats", `没查成:${e?.message || e}`);
  } finally {
    taskEnd("listChats");
    reenable(btn);
  }
}

// =====================================================================
// 二、卡B「附加记录」
// =====================================================================

const BOARD_KEY = { 近期目标: "goal", 地点簿: "place", 势力簿: "faction" };

// 每块下面的提示区:按聊天记在模块里,重画、宿主重建后照样显示;换了聊天不显示上一个聊天的
function createMessageBoard() {
  const msgs = new Map(); // key → {scope, make}
  const slots = new Map(); // key → 当前挂着的元素
  return {
    slot(key) {
      const el = h("div", { class: "gm-v7-board", id: `gm-st-board-${key}` });
      slots.set(key, el);
      const m = msgs.get(key);
      if (m && m.scope === chatScopeNow()) el.replaceChildren(...m.make());
      return el;
    },
    set(key, make) {
      if (make) msgs.set(key, { scope: chatScopeNow(), make });
      else msgs.delete(key);
      const el = slots.get(key);
      if (el) el.replaceChildren(...(make ? make() : []));
    },
    clear() {
      msgs.clear();
      slots.clear();
    },
  };
}
const board = createMessageBoard();

export function initModulesCard(host, deps = {}) {
  if (!host) return null;
  const inst = mountInstance("modules", host, deps, renderModules, [EVENTS.statusSettings]);
  inst.api.scanGoals = (opts) => scanGoals({ manual: true, ...(opts || {}) });
  // 页面正显示着(切聊天时重挂)就顺手查一遍近期目标;面板关着不做
  if (safeCall(isPageVisible, "status")) scanGoals({ manual: false });
  return inst.api;
}

function renderModules(inst) {
  const { host } = inst;
  const v7 = isCardV7();
  const enabled = getEnabledModules();
  const params = getModuleParams();
  const snapshot = latestStatusSnapshot();
  const body = [];
  if (!v7) {
    body.push(gmCallout("这张卡用的是旧版(v6),下面这些在这张卡上不起作用;开关和数量是全局的,照样可以改,对用新版的卡生效。", "warn", { id: "gm-st-b-v6" }));
  }
  const wrap = h("div", { class: v7 ? "gm-v7-mods" : "gm-v7-mods gm-v7-dim" });
  const countTag = (mod) => gmTag(`本聊天 ${snapshot ? rowCount(snapshot, mod) : 0} 行`, "info", "本聊天最新状态里这一项现在有几行");

  wrap.append(
    gmRow({
      id: "gm-st-mod-brief-row",
      label: "每轮一句话概览",
      desc: "每轮让状态模型顺带写一句「这一轮发生了什么」;总结、时间线和正文尾面板的「本楼概览」会用到。",
      ctrl: gmSwitch({
        id: "gm-st-mod-brief",
        checked: isBriefEnabledSetting(),
        onChange: (on, input) => {
          if (!setGlobal("brief_enabled", on)) input.checked = !on;
        },
      }),
    }),
  );

  // 近期目标
  wrap.append(
    gmRow({
      id: "gm-st-mod-goal-row",
      label: "近期目标",
      desc: "只从你亲自发出的输入里记下要推进的具体结果。打开前会先检查预设、角色卡和世界书,有地方直接读整块状态数据(会把目标漏给主模型)就不让开。关掉后,已有目标的闲置清理照常进行。",
      ctrl: [
        countTag("近期目标"),
        gmSwitch({ id: "gm-st-mod-goal", checked: enabled.includes("近期目标"), onChange: (on, input) => toggleModule("近期目标", on, input) }),
      ],
    }),
    gmSubRows(
      paramRow("近期目标", "idle_inputs", params, {
        id: "gm-st-goal-idle",
        label: "多少条输入没再提到就清掉",
        unit: "条",
        desc: "一个目标连续这么多条你的有效输入都没再提到,就自动清掉。",
      }),
      paramRow("近期目标", "active_cap", params, { id: "gm-st-goal-cap", label: "最多同时几个目标", unit: "个", desc: "同时最多保留几个目标。" }),
      gmRow({
        id: "gm-st-goal-check-row",
        label: "检查会不会漏给主模型",
        desc: "近期目标开着时,每次打开状态追踪页会自动查一遍;改过预设、角色卡或世界书后可以点这里再查。查到的位置列在下面。",
        ctrl: gmBtn({ id: "gm-st-goal-recheck", text: "重新检查", icon: "fa-magnifying-glass", small: true, onClick: () => scanGoals({ manual: true }) }),
      }),
      board.slot("goal"),
    ),
  );

  // 地点簿
  wrap.append(
    gmRow({
      id: "gm-st-mod-place-row",
      label: "地点簿",
      desc: "记下剧情里具体的、以后可能再去的地方。",
      ctrl: [countTag("地点簿"), gmSwitch({ id: "gm-st-mod-place", checked: enabled.includes("地点簿"), onChange: (on, input) => toggleModule("地点簿", on, input) })],
    }),
    gmSubRows(
      paramRow("地点簿", "cap", params, {
        id: "gm-st-place-cap",
        label: "地点最多几行",
        unit: "行",
        desc: "超了就把最不重要的移进淘汰记录(核心、锁住、钉选的行和当前所在的地点不会被移走)。",
      }),
      initRow(inst, "地点簿", "gm-st-place-init", v7, enabled),
      board.slot("place"),
    ),
  );

  // 势力簿
  wrap.append(
    gmRow({
      id: "gm-st-mod-faction-row",
      label: "势力簿",
      desc: "记下对剧情有实际影响的势力、组织和阵营。",
      ctrl: [countTag("势力簿"), gmSwitch({ id: "gm-st-mod-faction", checked: enabled.includes("势力簿"), onChange: (on, input) => toggleModule("势力簿", on, input) })],
    }),
    gmSubRows(
      paramRow("势力簿", "soft_cap", params, { id: "gm-st-faction-soft", label: "势力超过几行开始淘汰", unit: "行", desc: "超过这个数就开始把不活跃的移进淘汰记录。" }),
      gmRow({
        id: "gm-st-faction-hard-row",
        label: "绝对上限",
        desc: "自动等于上面那个数的 2 倍,行数不会超过它。",
        ctrl: h("span", { class: "gm-unit", id: "gm-st-faction-hard", text: `${params.势力簿.hard_cap} 行` }),
      }),
      initRow(inst, "势力簿", "gm-st-faction-init", v7, enabled),
      board.slot("faction"),
    ),
  );
  body.push(wrap);

  host.replaceChildren(
    gmCard({
      id: "gm-st-b",
      icon: "fa-book-bookmark",
      title: "附加记录",
      scope: "global",
      jump: "附加记录",
      sub: "新版(v7)才有的几样附加记录,状态更新时由状态模型一起维护。开关和数量对所有卡生效,改了马上生效。",
      body,
    }),
  );
}

// 数量:改完(回车或离开输入框)就存,超出范围夹到范围内,框里改成实际存下的值
function paramRow(mod, param, params, { id, label, unit, desc }) {
  const range = PARAM_RANGES[mod][param];
  const cur = params[mod]?.[param] ?? range.dflt;
  const ctrl = gmNum({
    id,
    value: cur,
    min: range.min,
    max: range.max,
    unit,
    draftKey: `${mod}.${param}`,
    onCommit: (raw, input) => {
      const ok = writeModuleParam(mod, param, raw);
      input.value = String(getModuleParams()[mod]?.[param] ?? cur);
      if (!ok) toast("warning", `${label}没存上`);
    },
  });
  return gmRow({ id: `${id}-row`, label, desc: `${desc}可填 ${range.min}–${range.max},默认 ${range.dflt}。`, ctrl });
}

function writeModuleParam(moduleName, param, raw) {
  const mc = getGlobal("module_config", {}) || {};
  const next = { ...mc, [moduleName]: { ...(isPlainObject(mc[moduleName]) ? mc[moduleName] : {}), [param]: raw } };
  return setGlobal("module_config", next);
}

function initRow(inst, mod, id, v7, enabled) {
  const on = enabled.includes(mod);
  const say = (make) => board.set(BOARD_KEY[mod], make);
  const btn = gmBtn({
    id,
    text: "从当前剧情初始化",
    icon: "fa-seedling",
    small: true,
    disabled: !v7 || !on,
    title: !v7 ? "这张卡用的是旧版,用不了" : on ? null : `先打开${mod}`,
    onClick: (b) => runModuleInit(mod, b, say, inst.deps),
  });
  // 初始化进行中(预览、确认、提交)按钮保持禁用,重绘也不例外
  if (attachTask(`moduleInit:${mod}`, btn, inst.render, { showText: false })) btn.disabled = true;
  return gmRow({
    id: `${id}-row`,
    label: `${mod}:从当前剧情初始化`,
    scope: "chat",
    desc: `让状态模型读当前剧情,一次性建出${mod}的初始内容。先列出要新增、修改、删除哪些行,你点「确认写入」才写进最新一楼。`,
    ctrl: btn,
  });
}

function setModuleEnabled(moduleName, on) {
  const set = new Set(getEnabledModules());
  if (on) set.add(moduleName);
  else set.delete(moduleName);
  return setGlobal(
    "enabled_modules",
    MODULE_ROOTS.filter((m) => set.has(m)),
  );
}

function leakList(items) {
  const list = h("div", { class: "gm-list gm-v7-leaks" });
  for (const it of items.slice(0, 30)) {
    list.append(h("div", { class: "gm-list-row gm-v7-leak" }, h("b", { text: String(it.where ?? "") }), h("span", { text: String(it.snippet ?? "") })));
  }
  if (items.length > 30) list.append(h("div", { class: "gm-list-row gm-v7-leak", text: `另有 ${items.length - 30} 处没列出` }));
  return list;
}

function timeText() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 启用扫描的结果:purpose "enable" 是打开开关时的检查,"check" 是平时的复查
function goalScanView(scan, { purpose = "check" } = {}) {
  const raw = Array.isArray(scan?.rawReads) ? scan.rawReads : [];
  const labels = Array.isArray(scan?.fixedLabels) ? scan.fixedLabels : [];
  const unscanned = (Array.isArray(scan?.notes) ? scan.notes : []).map((n) => ({ where: n.where, snippet: n.note }));
  const out = [];
  if (raw.length) {
    out.push(
      gmCallout(
        [
          h("div", {
            text:
              purpose === "enable"
                ? `下面 ${raw.length} 处直接读取了整块状态数据(grudge_data),近期目标会经它们绕过放行漏给主模型,所以没让开。改掉这些读取再打开:`
                : `下面 ${raw.length} 处直接读取了整块状态数据(grudge_data),近期目标会经它们漏给主模型。建议改掉这些读取:`,
          }),
          leakList(raw),
        ],
        "danger",
      ),
    );
  }
  if (labels.length) {
    out.push(
      gmCallout(
        [h("div", { text: `下面 ${labels.length} 处在 {{GRUDGE_BASE_STATUS::近期目标}} 前写了固定标题;没有目标放行的轮次,这个标题会单独留在提示词里:` }), leakList(labels)],
        "warn",
      ),
    );
  }
  if (unscanned.length) {
    out.push(gmCallout([h("div", { text: "这些来源没能扫描,请自己确认里面没有直接读取 grudge_data 的写法:" }), leakList(unscanned)], "warn"));
  }
  if (purpose === "enable" && !raw.length) out.unshift(gmNote("近期目标已打开。", "ok"));
  if (!out.length) out.push(gmNote(`检查过了(${timeText()}):没发现会漏给主模型的地方。`, "ok"));
  return out;
}

async function toggleModule(moduleName, checked, input) {
  const say = (make) => board.set(BOARD_KEY[moduleName], make);
  if (!checked || moduleName !== "近期目标") {
    if (!setModuleEnabled(moduleName, checked)) input.checked = !checked;
    return;
  }
  // 近期目标:打开前先跑启用扫描,有原始变量读取就拒绝,有固定标签只警告(D6 三 3)
  input.disabled = true;
  say(() => [gmNote("正在检查预设、角色卡和世界书…")]);
  let scan;
  try {
    const mod = await import("./goal_scan.js");
    const sources = await mod.collectScanSources();
    scan = mod.scanForGoalLeaks(sources) || { rawReads: [], fixedLabels: [] };
  } catch (e) {
    console.warn("[记恶] 近期目标启用扫描不可用:", e);
    reportIncident("goal_leak", "scan_failed", String(e?.stack || e?.message || e).slice(0, 2000), { purpose: "enable" });
    input.checked = false;
    input.disabled = false;
    say(() => [gmCallout("检查没能运行;为防止近期目标经原始变量漏给主模型,先不打开。", "danger")]);
    return;
  }
  input.disabled = false;
  if (Array.isArray(scan.rawReads) && scan.rawReads.length) {
    input.checked = false;
    say(() => goalScanView(scan, { purpose: "enable" }));
    return;
  }
  // 先放提示再写开关:写开关会派发设置事件、整卡重绘,重绘时从提示板取回
  say(() => goalScanView(scan, { purpose: "enable" }));
  goalScanState.scope = chatScopeNow();
  goalScanState.at = Date.now();
  if (!setModuleEnabled(moduleName, true)) {
    input.checked = false;
    say(null);
  }
}

// 平时的复查(毛病 88):近期目标开着时,切到状态追踪页自动查;同一个聊天 30 秒内不重复查;手动点随时查
const goalScanState = { running: false, scope: null, at: 0 };
async function scanGoals({ manual = false } = {}) {
  if (!manual && !getEnabledModules().includes("近期目标")) return;
  const scope = chatScopeNow();
  if (!manual && goalScanState.scope === scope && Date.now() - goalScanState.at < 30000) return;
  if (goalScanState.running) return;
  goalScanState.running = true;
  goalScanState.scope = scope;
  goalScanState.at = Date.now();
  board.set("goal", () => [gmNote("正在检查预设、角色卡和世界书…")]);
  try {
    const mod = await import("./goal_scan.js");
    const sources = await mod.collectScanSources();
    if (chatScopeNow() !== scope) return; // 期间换了聊天,结果不报到新聊天上
    const scan = mod.scanForGoalLeaks(sources) || {};
    board.set("goal", () => goalScanView(scan, { purpose: "check" }));
  } catch (e) {
    reportIncident("goal_leak", "scan_failed", String(e?.stack || e?.message || e).slice(0, 2000), { purpose: "check" });
    const why = String(e?.message || e);
    board.set("goal", () => [gmCallout(`检查没能运行:${why}`, "warn")]);
  } finally {
    goalScanState.running = false;
  }
}

// ---- 模块初始化:经 runLockedPreview 调 runner.runModuleInit 得到预览,确认后按令牌提交,不再调用模型 ----
// deps.runModuleInit 以 ({module}) 调用,集成方要把持锁令牌并进去再交给 runner:
// (args) => runLockedPreview(({ lockToken }) => runner.runModuleInit({ ...args, lockToken }))(同 panel_pages_tools)。
// 提交接口在生成预览之前取到:取不到就不生成预览,免得令牌生成后没法作废,一直占着它登记的倒计时暂停原因直到过期
const PREVIEW_FAIL_TEXT = {
  no_status_floor: "这个聊天还没有状态楼,先让状态更新跑一轮",
  not_v7: "这张卡用的是旧版",
  blocked_master: "记恶总开关关着",
  blocked_status_off: "状态追踪关着",
  not_ready: "新版的代码还没加载好",
};

async function runModuleInit(moduleName, btn, say, deps) {
  const taskName = `moduleInit:${moduleName}`;
  if (taskOf(taskName).running) return;
  if (typeof deps.runModuleInit !== "function") {
    say(() => [gmNote("初始化入口还没接上。", "warn")]);
    return;
  }
  if (!isMasterEnabled()) {
    say(() => [gmNote("记恶总开关关着,用不了。", "warn")]);
    return;
  }
  let commit;
  try {
    commit = await getCommit(deps);
  } catch (e) {
    say(() => [gmNote(String(e?.message || e), "err")]);
    return;
  }
  if (!taskStart(taskName, btn)) return;
  btn.disabled = true;
  try {
    say(() => [gmNote(`正在让状态模型按当前剧情准备${moduleName}的初始内容…`)]);
    // 等模型的几十秒里换了聊天或关了面板:上一个聊天的预览不再弹出,令牌作废(D8 三)
    const scope0 = chatScopeNow();
    let res;
    try {
      res = await deps.runModuleInit({ module: moduleName });
    } catch (e) {
      res = { ok: false, reason: String(e?.message || e) };
    }
    if (!res?.ok || !res.token) {
      const why = res?.reason || PREVIEW_FAIL_TEXT[res?.code] || res?.code || "原因不明";
      say(() => [gmNote(`没能生成预览:${why}`, "err")]);
      return;
    }
    if (chatScopeNow() !== scope0 || !safeCall(isPanelOpen)) {
      safeCall(commit.cancelPreviewToken?.bind(commit), res.token);
      say(() => [gmNote("等结果期间换了聊天或关了面板,这次预览作废,什么都没写。", "warn")]);
      return;
    }
    say(null);
    const dropLabel = await loadDropLabels();
    const choice = await showPreviewDialog(`${moduleName}:初始化预览`, res.preview, dropLabel);
    if (choice !== "ok") {
      safeCall(commit.cancelPreviewToken?.bind(commit), res.token);
      say(() => [gmNote(choice === "gone" ? "换了聊天或关了面板,这次预览作废,什么都没写。" : "已取消,什么都没写。")]);
      return;
    }
    try {
      const cr = await commit.commitPreviewToken(res.token, {});
      if (cr?.ok) {
        say(() => [gmNote(`已写入${cr.reason ? `(${cr.reason})` : ""}。`, "ok")]);
        toast("success", `${moduleName}已初始化`);
      } else {
        // 预览框已经关了、没有重试入口:被闸门拦下(倒计时中、同步中等)时令牌不会自己作废,
        // 不收掉它登记的倒计时暂停就要一直挂到令牌过期
        safeCall(commit.cancelPreviewToken?.bind(commit), res.token);
        const why = cr?.reason || cr?.code || "原因不明";
        say(() => [gmNote(`没有写入:${why}`, "err")]);
      }
    } catch (e) {
      safeCall(commit.cancelPreviewToken?.bind(commit), res.token);
      const why = String(e?.message || e);
      say(() => [gmNote(`写入失败:${why}`, "err")]);
    }
  } finally {
    taskEnd(taskName);
    reenable(btn);
  }
}

// 丢弃原因码的中文名取自引擎;加载不到就显示原码
async function loadDropLabels() {
  try {
    const eng = await import("./v7/engine.js");
    const codes = eng.DROP_CODES || {};
    return (c) => codes?.[c]?.label ?? String(c ?? "");
  } catch {
    return (c) => String(c ?? "");
  }
}

const CHANGE_KIND = { add: "新增", mod: "修改", del: "删除", rename: "改名" };

function valueText(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// 初始化预览(这就是确认这一步):逐条列出要新增、修改、删除的行;没有变化时不能确认。
// 返回 "ok"(确认写入)、"cancel"(取消、Esc、点遮罩)、"gone"(换了聊天或关了面板)
function showPreviewDialog(titleText, preview, dropLabel = (c) => String(c ?? "")) {
  return new Promise((resolve) => {
    const changes = Array.isArray(preview?.changes) ? preview.changes : [];
    const dropped = Array.isArray(preview?.dropped) ? preview.dropped : [];
    let closed = false;
    let releaseKeys = null;
    let stopWatch = null;
    let mask = null;
    const close = (v) => {
      if (closed) return;
      closed = true;
      stopWatch?.();
      releaseKeys?.();
      mask?.remove();
      resolve(v);
    };
    const list = h("div", { class: "gm-v7-preview-list" });
    if (!changes.length) list.append(h("div", { class: "gm-list-empty", text: "没有要写入的变化。" }));
    for (const c of changes.slice(0, 200)) {
      const after = valueText(c?.after);
      list.append(
        h(
          "div",
          { class: `gm-v7-change ${c?.kind || ""}` },
          h("b", { text: CHANGE_KIND[c?.kind] || c?.kind || "" }),
          String(c?.k ?? ""),
          after ? ` = ${after.length > 300 ? `${after.slice(0, 300)}…` : after}` : "",
        ),
      );
    }
    if (changes.length > 200) list.append(h("div", { class: "gm-list-empty", text: `另有 ${changes.length - 200} 项没列出` }));
    const droppedBox = dropped.length
      ? h(
          "details",
          { class: "gm-v7-dropped" },
          h("summary", { text: `丢掉的行 ${dropped.length} 条(状态模型给的这些写法不合规,不会写入)` }),
          ...dropped.slice(0, 100).map((d) => h("div", { class: "gm-v7-progress", text: `${d?.path ?? ""}:${dropLabel(d?.code)}` })),
        )
      : null;
    const target = Number.isInteger(preview?.targetMsgId) ? `(第 ${preview.targetMsgId} 楼)` : "";
    mask = h(
      "div",
      { class: "gm-modal-mask gm-theme gm-v7-preview", role: "dialog", "aria-modal": "true" },
      h(
        "div",
        { class: "gm-modal", style: "width:min(640px, calc(100vw - 24px))" },
        h("div", { class: "gm-modal-head" }, h("i", { class: "fa-solid fa-seedling" }), h("span", { class: "gm-modal-title", text: titleText })),
        h(
          "div",
          { class: "gm-modal-body" },
          h("div", { class: "gm-dlg-lead", text: `下面是要写进最新一楼${target}的改动。点「确认写入」才写,不会再调用模型。` }),
          list,
          droppedBox,
        ),
        h(
          "div",
          { class: "gm-modal-foot" },
          gmBtn({ text: "取消", onClick: () => close("cancel") }),
          gmBtn({ text: "确认写入", kind: "primary", disabled: !changes.length, onClick: () => close("ok") }),
        ),
      ),
    );
    mask.addEventListener("click", (e) => {
      if (e?.target === mask) close("cancel");
    });
    document.body.append(mask);
    // 打开期间按键不外溢给酒馆(方向键 swipe、Ctrl+Enter 重生成、Esc 停止生成);Esc 等同取消
    releaseKeys = guardModalKeys(mask, { onEscape: () => close("cancel") });
    // 换了聊天或关了面板一并关闭(调用方据此作废令牌,D8 三)
    stopWatch = watchPreviewLifetime(() => close("gone"));
  });
}

// 订阅换聊天与面板关闭(shell.js 的 onPanelClosed);返回解除函数
function watchPreviewLifetime(onEnd) {
  let ctx = null;
  try {
    ctx = globalThis.SillyTavern?.getContext?.() ?? null;
  } catch {
    ctx = null;
  }
  const eventSource = ctx?.eventSource;
  const chatEvent = ctx?.event_types?.CHAT_CHANGED || "chat_id_changed";
  const onChat = () => onEnd();
  try {
    eventSource?.on?.(chatEvent, onChat);
  } catch {
    /* 订阅失败时令牌仍由 commit 在切聊天时作废 */
  }
  let offPanel = null;
  try {
    offPanel = onPanelClosed(() => onEnd());
  } catch {
    offPanel = null;
  }
  return () => {
    try {
      eventSource?.removeListener?.(chatEvent, onChat);
    } catch {
      /* 解绑失败不影响关闭 */
    }
    safeCall(offPanel);
  };
}

// =====================================================================
// 三、卡C「正文尾面板」
// =====================================================================

const MODE_OPTIONS = [
  ["legacy", "旧宏(只显示旧状态栏)"],
  ["panel", "面板(只显示正文尾面板)"],
  ["both", "两者都显示"],
];
const MODE_TEXT = { legacy: "旧宏", panel: "面板", both: "两者都显示" };
const SKIN_OPTIONS = [
  ["ink", "记恶墨卷"],
  ["theme", "跟随酒馆主题"],
  ["neon", "记恶血红霓虹"],
  ["paper", "素笺浅色"],
  ["classic", "经典皮肤"],
];
const SKIN_TEXT = Object.fromEntries(SKIN_OPTIONS);
const EXPAND_OPTIONS = [
  ["latest", "只展开最新状态楼"],
  ["collapsed", "全部折叠"],
];
const MOTION_OPTIONS = [
  ["auto", "自动"],
  ["on", "开"],
  ["off", "关"],
];
const MODE_DESC =
  "面板 = 每条回复末尾那块可以直接改的状态面板;旧宏 = 用下面「旧样式模板」画在回复末尾的旧状态栏(模板里的「正文末尾显示旧样式状态栏」也要开着)。选「面板」时旧状态栏一律不出字,新楼也不再往正文末尾加状态标记。";
const SKIN_DESC = "正文尾面板的配色。选「经典皮肤」时面板最前面多一个「经典」页,用下面的旧样式模板画这一楼的状态。";

let floorPending = null; // {avatar, mode, skin, custom_css, raw_paths}:卡C 本卡部分没保存的改动
let floorFlash = { text: "", kind: "", avatar: null }; // 卡C 底栏的保存结果提示
let legacyDirtyAvatar = null; // 旧样式模板有没保存的改动时记下是哪张卡

// deps.legacyEditor:status.js 生成的旧样式模板编辑器(沿用原有 id),摆进卡C 的「旧样式模板」折叠区
export function initFloorDisplayCard(host, deps = {}) {
  if (!host) return null;
  // 先拿住编辑器再重画:它一开始在宿主里面,重画会把宿主清空
  const prev = instances.get("floor");
  const legacy = deps?.legacyEditor instanceof Node ? deps.legacyEditor : null;
  const inst = mountInstance("floor", host, { ...deps, legacyEditor: legacy ?? (prev?.host === host ? prev?.deps?.legacyEditor : null) }, renderFloor, [
    EVENTS.panelSettings,
  ]);
  return inst.api;
}

function floorSay(text, kind = "") {
  floorFlash = { text, kind, avatar: getCurrentCard()?.avatar ?? null };
  const el = instances.get("floor")?.els?.status;
  if (el) {
    el.textContent = text;
    el.className = `gm-v7-floor-status${kind ? ` ${kind}` : ""}`;
  }
}

// 旧样式模板能不能随卡C 的「保存到本卡」一起存:status.js 给了 saveLegacyBeautify 才合并
const legacySaver = (deps) => (typeof deps?.saveLegacyBeautify === "function" ? deps.saveLegacyBeautify : null);

// 模板那边标了未保存(status.js 的判断),或这里看到过模板里的输入、开关、暂存、导入,都算有改动:
// 编辑框里打了字还没点「暂存」时 status.js 不标,但它的保存照样会存框里的字,这里也要存
function legacyIsDirty(deps, avatar) {
  const seen = legacyDirtyAvatar !== null && legacyDirtyAvatar === avatar;
  if (typeof deps?.isLegacyBeautifyDirty === "function") return seen || !!safeCall(deps.isLegacyBeautifyDirty);
  return seen;
}

// 合并保存时:旧样式模板里的输入、开关、暂存、导入都算卡C 的改动(没接上合并保存时模板自己存,不算)
function bindLegacyDirty(legacy) {
  if (legacy.__gmStBound) return;
  legacy.__gmStBound = true;
  const mark = () => {
    const inst = instances.get("floor");
    if (!legacySaver(inst?.deps)) return;
    legacyDirtyAvatar = getCurrentCard()?.avatar ?? null;
    if (inst.cardEl) markDirty(inst.cardEl);
  };
  legacy.addEventListener("input", mark);
  legacy.addEventListener("change", mark);
  legacy.addEventListener("click", (e) => {
    if (e?.target?.closest?.("#btn-beautify-confirm, #btn-import-beautify")) mark();
  });
}

// 改全局面板设置;没存上就把控件退回实际存的值(毛病 53)
function setPanelOrRevert(patch, control, key, okText = null) {
  if (setGlobalPanel(patch)) {
    if (okText) floorSay(okText, "ok");
    return true;
  }
  const gp = getGlobalPanel();
  if (control) {
    if (control.type === "checkbox") control.checked = !!gp[key];
    else control.value = String(gp[key]);
  }
  floorSay("没存上:记恶设置还没加载好,已退回原来的值。", "err");
  return false;
}

function renderFloor(inst) {
  const { host, deps } = inst;
  const legacy = deps.legacyEditor instanceof Node ? deps.legacyEditor : null;
  const integrated = !!legacySaver(deps);
  const card = getCurrentCard();
  const avatar = card?.avatar ?? null;
  const gp = getGlobalPanel();
  const saved = panelDraftFromCard(card ? getCardKey(CARD_KEYS.panel) : null);
  // 暂存只对同一张卡有效:换了卡(不是同一张卡了)就作废
  if (floorPending && floorPending.avatar !== avatar) floorPending = null;
  if (legacyDirtyAvatar && legacyDirtyAvatar !== avatar) legacyDirtyAvatar = null;
  if (floorFlash.avatar !== avatar) floorFlash = { text: "", kind: "", avatar };
  if (floorPending && panelDraftEqual(floorPending, saved)) floorPending = null;
  const draft = floorPending ? { ...floorPending } : { avatar, ...saved };
  let cardEl = null;
  const touch = (patch) => {
    const base = floorPending && floorPending.avatar === avatar ? floorPending : { avatar, ...saved };
    floorPending = { ...base, ...patch, avatar };
    if (cardEl) markDirty(cardEl);
  };

  const body = [];
  if (!card) {
    body.push(
      gmCallout("现在没选单个角色(群聊或没选角色),本卡设置用不了;下面两项改的是全局默认(没单独设过的卡和群聊都按它)。", "", { id: "gm-st-floor-nocard" }),
      gmRow({
        id: "gm-st-floor-default-mode-row",
        label: "全局默认显示方式",
        scope: "global",
        desc: MODE_DESC,
        ctrl: gmSelect({
          id: "gm-st-floor-default-mode",
          options: MODE_OPTIONS,
          value: gp.default_mode,
          onChange: (v, s) => setPanelOrRevert({ default_mode: v }, s, "default_mode", `已把全局默认显示方式改成「${MODE_TEXT[v] || v}」`),
        }),
      }),
      gmRow({
        id: "gm-st-floor-default-skin-row",
        label: "全局默认皮肤",
        scope: "global",
        desc: SKIN_DESC,
        ctrl: gmSelect({
          id: "gm-st-floor-default-skin",
          options: SKIN_OPTIONS,
          value: gp.default_skin,
          onChange: (v, s) => setPanelOrRevert({ default_skin: v }, s, "default_skin", `已把全局默认皮肤改成「${SKIN_TEXT[v] || v}」`),
        }),
      }),
    );
  } else {
    // 显示方式(本卡,随「保存到本卡」写卡)+ 设为全局默认(马上生效,不改这张卡)
    let modeGlobalBtn = null;
    const modeSel = gmSelect({
      id: "gm-st-floor-mode",
      instant: false,
      options: [[INHERIT, `跟随全局默认(现在是:${MODE_TEXT[gp.default_mode] || gp.default_mode})`], ...MODE_OPTIONS],
      value: draft.mode,
      onChange: (v) => {
        touch({ mode: v });
        if (modeGlobalBtn) modeGlobalBtn.disabled = v === INHERIT;
      },
    });
    modeGlobalBtn = gmBtn({
      id: "gm-st-floor-mode-global",
      text: "设为全局默认",
      icon: "fa-globe",
      kind: "plain",
      small: true,
      disabled: draft.mode === INHERIT,
      title: "把左边选的显示方式设成全局默认(马上生效,不改这张卡)",
      onClick: () => {
        const v = modeSel.value;
        if (PANEL_ENUMS.mode.includes(v)) setPanelOrRevert({ default_mode: v }, null, "default_mode", `已把「${MODE_TEXT[v]}」设为全局默认显示方式`);
      },
    });
    body.push(
      gmRow({
        id: "gm-st-floor-mode-row",
        label: "显示方式",
        scope: "card",
        desc: `${MODE_DESC}选「跟随全局默认」时,以后改全局默认这张卡跟着变。`,
        ctrl: [modeSel, modeGlobalBtn],
      }),
    );

    let skinGlobalBtn = null;
    const skinSel = gmSelect({
      id: "gm-st-floor-skin",
      instant: false,
      options: [[INHERIT, `跟随全局默认(现在是:${SKIN_TEXT[gp.default_skin] || gp.default_skin})`], ...SKIN_OPTIONS],
      value: draft.skin,
      onChange: (v) => {
        touch({ skin: v });
        if (skinGlobalBtn) skinGlobalBtn.disabled = v === INHERIT;
      },
    });
    skinGlobalBtn = gmBtn({
      id: "gm-st-floor-skin-global",
      text: "设为全局默认",
      icon: "fa-globe",
      kind: "plain",
      small: true,
      disabled: draft.skin === INHERIT,
      title: "把左边选的皮肤设成全局默认(马上生效,不改这张卡)",
      onClick: () => {
        const v = skinSel.value;
        if (PANEL_ENUMS.skin.includes(v)) setPanelOrRevert({ default_skin: v }, null, "default_skin", `已把「${SKIN_TEXT[v]}」设为全局默认皮肤`);
      },
    });
    body.push(gmRow({ id: "gm-st-floor-skin-row", label: "皮肤", scope: "card", desc: SKIN_DESC, ctrl: [skinSel, skinGlobalBtn] }));

    body.push(
      gmRow({
        id: "gm-st-floor-css-row",
        label: "自定义样式",
        scope: "card",
        stack: true,
        desc: "给这张卡的正文尾面板加自己的 CSS,只作用于面板内部。",
        ctrl: gmArea({ id: "gm-st-floor-css", rows: 4, value: draft.custom_css, onInput: (v) => touch({ custom_css: v }) }),
      }),
    );
  }

  // 旧样式模板(经典皮肤模板):status.js 的编辑器 + 允许原样显示 HTML 的项。
  // 编辑器自带标题由这里的折叠标题代替(样式里藏掉);合并保存时它自带的保存按钮也藏掉
  const classicBody = [];
  if (legacy) {
    // 没接上合并保存时,模板留着自己的保存按钮,里面的输入不能算卡C 的改动:编辑器本身是一张小卡时
    // kit 会把改动标在它自己身上;不是小卡时外面包一层 data-instant
    const ownCard = !!legacy.classList?.contains?.("gm-card");
    const wrap = h("div", {
      class: `gm-v7-legacy-slot${integrated ? " is-merged" : ""}`,
      "data-instant": !integrated && !ownCard ? true : null,
    });
    wrap.append(legacy);
    safeCall(() => {
      const own = legacy.querySelector?.("#btn-save-beautify-card");
      if (own) own.style.display = integrated ? "none" : ""; // 合并到卡C 的「保存到本卡」(对照表 848 号)
    });
    bindLegacyDirty(legacy);
    classicBody.push(wrap);
    if (!integrated) classicBody.push(gmNote("上面的模板有自己的「保存到本卡」,不随这张卡片底部的保存按钮一起存。"));
  }
  if (card) {
    classicBody.push(
      gmRow({
        id: "gm-st-floor-raw-row",
        label: "经典皮肤里允许原样显示 HTML 的项",
        scope: "card",
        stack: true,
        desc: "一行写一个数据路径(路径里的某一段可以写 * 代表任意);这些项的值按 HTML 原样代入模板,其余一律当纯文字。代入后仍会做安全过滤。",
        ctrl: gmArea({ id: "gm-st-floor-raw-paths", rows: 3, value: draft.raw_paths, onInput: (v) => touch({ raw_paths: v }) }),
      }),
    );
  }
  if (classicBody.length) {
    body.push(
      gmMore({
        id: "gm-st-floor-classic",
        key: "floor-classic",
        title: "旧样式模板(经典皮肤模板)",
        scope: "card",
        hint: "显示方式选旧宏或两者时画在回复末尾;皮肤选「经典」时面板也用它",
        body: classicBody,
      }),
    );
  }

  // 面板行为(全局,改了马上生效)
  const behavior = [
    gmRow({
      id: "gm-st-floor-expand-row",
      label: "打开时自动展开哪些楼",
      scope: "global",
      desc: "正文尾面板第一次挂到最新状态楼时要不要自动展开;展开过的不会自动收起。",
      ctrl: gmSelect({ id: "gm-st-floor-expand", options: EXPAND_OPTIONS, value: gp.expand, onChange: (v, s) => setPanelOrRevert({ expand: v }, s, "expand") }),
    }),
    gmRow({
      id: "gm-st-floor-inherited-row",
      label: "沿用前楼状态的楼显示「继承自 #n」",
      scope: "global",
      desc: "自己没有状态、沿用前面某楼状态的楼,默认不显示面板;打开后只显示一个「继承自 #n」的小标。",
      ctrl: gmSwitch({
        id: "gm-st-floor-inherited",
        checked: gp.show_inherited,
        onChange: (on, input) => setPanelOrRevert({ show_inherited: on }, input, "show_inherited"),
      }),
    }),
    gmRow({
      id: "gm-st-floor-nsfw-row",
      label: "NSFW 内容默认折叠",
      scope: "global",
      desc: "角色卡片里的 NSFW 部分、编辑框里的 NSFW 字段默认收起。",
      ctrl: gmSwitch({
        id: "gm-st-floor-nsfw",
        checked: gp.nsfw_collapsed,
        onChange: (on, input) => setPanelOrRevert({ nsfw_collapsed: on }, input, "nsfw_collapsed"),
      }),
    }),
    gmRow({
      id: "gm-st-floor-max-row",
      label: "最近几楼挂面板",
      scope: "global",
      desc: `只给界面上最后这么多条消息挂正文尾面板(你的发言也算一条),更早的不挂。可填 ${PANEL_MAX_FLOORS_RANGE.min}–${PANEL_MAX_FLOORS_RANGE.max},默认 ${PANEL_MAX_FLOORS_RANGE.dflt}。`,
      ctrl: gmNum({
        id: "gm-st-floor-max",
        value: gp.max_floors,
        min: PANEL_MAX_FLOORS_RANGE.min,
        max: PANEL_MAX_FLOORS_RANGE.max,
        unit: "楼",
        draftKey: "panel.max_floors",
        onCommit: (raw, input) => {
          setPanelOrRevert({ max_floors: raw }, input, "max_floors");
          input.value = String(getGlobalPanel().max_floors); // 框里显示夹到范围内的实际值
        },
      }),
    }),
    gmRow({
      id: "gm-st-floor-motion-row",
      label: "减少动效",
      scope: "global",
      desc: "正文尾面板的动画效果。自动 = 跟着系统的「减少动态效果」和酒馆自己的设置。",
      ctrl: gmSelect({
        id: "gm-st-floor-motion",
        options: MOTION_OPTIONS,
        value: gp.reduce_motion,
        onChange: (v, s) => setPanelOrRevert({ reduce_motion: v }, s, "reduce_motion"),
      }),
    }),
    gmRow({
      id: "gm-st-floor-autolock-row",
      label: "手改后自动锁定",
      scope: "global",
      desc: "在正文尾面板里手改最新状态楼时,给改到的项各加一把永久锁;之后状态模型、指令、校准、重置都不会再改它。",
      ctrl: gmSwitch({
        id: "gm-st-floor-autolock",
        checked: gp.auto_lock_on_edit,
        onChange: (on, input) => setPanelOrRevert({ auto_lock_on_edit: on }, input, "auto_lock_on_edit"),
      }),
    }),
  ];
  body.push(gmMore({ id: "gm-st-floor-behavior", key: "floor-behavior", title: "面板行为", scope: "global", hint: "对所有卡生效,改了马上生效", body: behavior }));

  const statusEl = h("span", {
    id: "gm-st-floor-status",
    class: `gm-v7-floor-status${floorFlash.kind ? ` ${floorFlash.kind}` : ""}`,
    text: floorFlash.text,
  });
  const saveBtn = gmBtn({
    id: "gm-st-floor-save",
    text: "保存到本卡",
    icon: "fa-id-card",
    kind: "primary",
    disabled: !card,
    attrs: { "data-save-manual": true },
    title: card ? "把这张卡片里标着「本卡」的设置写进角色卡" : "现在没选单个角色",
    onClick: (b) => saveFloorCard(inst, b),
  });
  cardEl = gmCard({
    id: "gm-st-c",
    icon: "fa-table-cells-large",
    title: "正文尾面板",
    jump: "正文尾面板",
    sub: "每条回复末尾那块状态面板怎么显示。标「本卡」的几项点底部「保存到本卡」才写进角色卡;「面板行为」对所有卡生效,改了马上生效。",
    body,
    foot: gmFoot({ left: statusEl, right: saveBtn }),
  });
  inst.cardEl = cardEl;
  inst.els.status = statusEl;
  host.replaceChildren(cardEl);
  if (floorPending || legacyIsDirty(deps, avatar)) markDirty(cardEl);
  else clearDirty(cardEl);
}

async function saveFloorCard(inst, btn) {
  const card = getCurrentCard();
  if (!card?.avatar) {
    toast("warning", "现在没选单个角色,本卡设置用不了");
    return;
  }
  const avatar = card.avatar;
  const deps = inst.deps;
  const saved = panelDraftFromCard(getCardKey(CARD_KEYS.panel));
  const draft = floorPending && floorPending.avatar === avatar ? floorPending : { avatar, ...saved };
  const panelChanged = !panelDraftEqual(draft, saved);
  const saver = legacySaver(deps);
  const legacyChanged = !!saver && legacyIsDirty(deps, avatar);
  if (!panelChanged && !legacyChanged) {
    floorPending = null;
    clearDirty(inst.cardEl);
    floorSay("没有要保存的改动。");
    return;
  }
  btn.disabled = true;
  floorSay("保存中…");
  const problems = [];
  let panelFailed = false;
  if (panelChanged) {
    // 写成功会派发面板设置事件、卡片重画:那时卡上的值已和暂存相同,重画时暂存自动清掉;
    // 写失败不派发事件,暂存和框里的内容都原样留着
    try {
      await writeCardKey(CARD_KEYS.panel, buildCardPanelPayload(draft), { avatar });
      if (floorPending && floorPending.avatar === avatar && panelDraftEqual(floorPending, panelDraftFromCard(getCardKey(CARD_KEYS.panel)))) {
        floorPending = null;
      }
    } catch (e) {
      panelFailed = true;
      problems.push(`显示方式、皮肤和样式没存上:${describeWriteError(e)}`);
    }
  }
  if (legacyChanged) {
    // 旧样式模板的保存(status.js 的 saveLegacyBeautify)写的是当前卡,自己会弹成败提示
    if (getCurrentCard()?.avatar !== avatar) {
      problems.push("旧样式模板没存上:当前角色已经换了");
    } else {
      try {
        const r = await saver({ avatar });
        if (r === false || r?.ok === false) problems.push(`旧样式模板没存上${r?.reason ? `:${r.reason}` : "(原因见右上角的提示)"}`);
        else if (legacyDirtyAvatar === avatar) legacyDirtyAvatar = null;
      } catch (e) {
        problems.push(`旧样式模板没存上:${e?.message || e}`);
      }
    }
  }
  reenable(btn);
  const el = instances.get("floor")?.cardEl;
  if (!problems.length) {
    clearDirty(el);
    floorSay("已保存到本卡。", "ok");
    if (panelChanged) toast("success", "正文尾面板的本卡设置已保存");
  } else {
    // 失败:保留未保存标记和暂存,显示原因
    if (getCurrentCard()?.avatar === avatar) markDirty(el);
    floorSay(problems.join(";"), "err");
    if (panelFailed) toast("error", problems.join(";"));
  }
}

// 一次挂三块卡(集成方也可以分别调用上面三个函数)
export function initV7SettingsCards({ core = null, modules = null, floor = null } = {}, deps = {}) {
  return {
    core: core ? initStatusCoreCard(core, deps) : null,
    modules: modules ? initModulesCard(modules, deps) : null,
    floor: floor ? initFloorDisplayCard(floor, deps) : null,
  };
}

// 单测用:清空模块里的暂存、实例与提示
export function _resetV7UiForTests() {
  for (const inst of instances.values()) inst.unbind?.();
  instances.clear();
  numDrafts.clear();
  detailsOpen.clear();
  longTasks.clear();
  dismissedReminders.clear();
  board.clear();
  floorPending = null;
  floorFlash = { text: "", kind: "", avatar: null };
  legacyDirtyAvatar = null;
  restoreFlowBusy = false;
  goalScanState.running = false;
  goalScanState.scope = null;
  goalScanState.at = 0;
}
