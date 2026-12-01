// 折叠状态条与倒计时环(D7 六、九),以及各页面共用的小件:字段行、四级锁图标、编辑入口转接、
// 行菜单、旧楼"…"菜单、横幅、预览框。放在这里是因为宿主启动时最先加载本文件,页面模块静态引用它
// 不会多一次请求,也不必为几十个小函数另开文件。
// 编辑入口:页面只经 editEntry 调 panel_edit(U8)按 D7 一 8 命名的函数,参数一律是一个对象
// (约定见 editEntry 上方注释);该函数还没落地时退回一个说明浮层,不抛错。一键类操作(钉选、带入、
// 确认删除、解锁等)按 D0 七 二 的签名直接调 commit 实例,Expect 在页面渲染时记下(D0 七 一 5),
// 数据在这之后被别的写入改过就由 commit 的闸门拒写。字段值一律纯文本(h() 只建文本节点)。
// 本文件没有顶层副作用:页面样式在第一次渲染时才经 addSharedCss 追加。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import { addSharedCss } from "./panel_style.js";
import { openPopover as realOpenPopover } from "./panel_popover.js";
import * as PD from "./panel_data.js";
import { reasonLabel } from "../status_countdown.js";
import { META_ROOT, isPlainObject, stableJson } from "../status_roots.js";
import { encodePathKey, decodePathKey, itemRefs, itemToken } from "../v7/paths.js";
import { isAddDelMark } from "../v7/meta.js";
import { getModuleDef, normalizeEnum, isSystemField } from "../v7/registry.js";
import { stripStampTail } from "../v7/derive.js";
import { reportIncidentMerged } from "../utils.js";

const TEN_MIN = 10 * 60 * 1000;
export const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);
export const SHEET_ROOT = "角色档案";

// D0 七 一 4 的中文名;commit 的 reason 缺失时兜底。与 commit.js 的 COMMIT_CODES 逐条同名(单测核对),
// 只有 not_latest 按 D7 十 3 多一句"可改用带到现在"。不静态引用 commit.js:面板不因提交模块加载失败而挂不上
export const COMMIT_LABELS = Object.freeze({
  ok: "已写入",
  unchanged: "无变化",
  blocked_master: "总开关已关",
  blocked_status_off: "状态功能已关",
  not_v7: "本卡不是 v7",
  no_status_floor: "本聊天还没有状态快照",
  chat_changed: "已切换聊天",
  floor_missing: "楼已不存在",
  floor_moved: "楼已被改绑或删除",
  swipe_changed: "已切到其他回复",
  pending_slot: "该回复正在生成",
  body_changed: "正文已改变",
  data_changed: "数据已被其他写入改变",
  not_latest: "本楼已不是最新状态楼,可改用带到现在",
  blocked_generating: "该楼正在生成",
  blocked_extracting: "正在同步状态",
  blocked_countdown: "该楼倒计时中",
  blocked_gc_pending: "校准待确认",
  blocked_swiping: "正在切换回复",
  blocked_st_editing: "酒馆正在编辑该楼",
  token_expired: "预览已过期",
  token_mismatch: "预览对应的楼已变化",
  needs_confirm: "需要二次确认",
  conflict: "撤销冲突",
  invalid_input: "输入不合规",
  busy: "同步进行中,预览请稍后",
  engine_error: "处理出错",
  write_failed: "写入失败",
  save_unconfirmed: "已写入但保存未确认",
  api_failed: "副模型请求失败",
  guard_failed: "副模型输出无法使用",
  aborted: "已取消",
  module_disabled: "模块未启用",
});

export const KIND_LABELS = Object.freeze({ add: "新增", mod: "修改", del: "删除", rename: "改名" });
export const SCOPE_LABELS = Object.freeze({ field: "字段", item: "列表项", row: "条目", module: "整区" });

// panel_edit 入口的中文名(说明浮层与测试页用)
export const ENTRY_LABELS = Object.freeze({
  beginEdit: "编辑",
  openLockDialog: "锁定",
  openRowMenu: "行菜单",
  newEntityDialog: "新建角色",
  newRowDialog: "新建行",
  renameDialog: "改名",
  deleteEntityDialog: "删除",
  bringToLatestDialog: "带到现在",
  correctOldFloorDialog: "仅订正本楼",
  propagateDialog: "仅订正并向后传播",
  carryBanner: "带入手改",
  restoreEvictedAction: "恢复淘汰行",
  undoLast: "撤销",
  redoLast: "重做",
});

// ================================================================== 折叠状态条(D7 六)

function sep() {
  return h("span", { class: "gp-bar-sep", "aria-hidden": "true" }, "·");
}

function firstChar(name) {
  const s = String(name ?? "");
  return [...s][0] || "?";
}

// 在场角色首字头像:最多 6 个,余数 +n;颜色按名字取(D7 六 1)
function avatarStrip(list) {
  const chars = Array.isArray(list) ? list : [];
  if (!chars.length) return null;
  const shown = chars.slice(0, 6);
  const rest = chars.length - shown.length;
  return h(
    "span",
    { class: "gp-avatars", title: chars.map((c) => c.name).join("、") },
    ...shown.map((c) => avatarEl(c.name, c.group)),
    rest > 0 ? h("span", { class: "gp-avatar gp-avatar-more" }, `+${rest}`) : null,
  );
}

export function avatarEl(name, group) {
  return h(
    "span",
    { class: "gp-avatar", title: String(name ?? ""), style: { "--gp-avatar-rgb": PD.avatarColor(name, group) } },
    firstChar(name),
  );
}

// 氛围胶囊:五色取 ATMO_COLORS;归不进封闭集时按原值显示并标待核对
export function atmoTag(atmo) {
  if (!atmo) return null;
  if (atmo.ok) return h("span", { class: "gp-atmo", dataset: { atmo: atmo.value }, title: "氛围标签" }, atmo.value);
  return h("span", { class: "gp-tag", dataset: { tone: "warn" }, title: "取值待核对" }, `${atmo.raw}(待核对)`);
}

function lightEl(light) {
  const l = light || { state: "none", label: PD.LIGHT_LABELS.none, tags: [], detail: null };
  const title = l.detail ? `${l.label}:${l.detail}` : l.label;
  // 失败:点按展开看失败卡片;未保存:点按重试保存(D7 六 3)
  if (l.state === "failed") {
    return h(
      "button",
      { class: "gp-light gp-btn-ghost gp-light-btn", type: "button", title, dataset: { state: l.state, gpAction: "expand" } },
      l.label,
    );
  }
  if (l.state === "unsaved") {
    return h(
      "button",
      { class: "gp-light gp-btn-ghost gp-light-btn", type: "button", title, dataset: { state: l.state, gpAction: "save-retry" } },
      l.label,
    );
  }
  return h("span", { class: "gp-light", title, dataset: { state: l.state }, role: "status" }, l.label);
}

// renderCountdownRing(state) → Element:SVG 圆环按剩余秒数收缩;暂停时列出暂停原因(D7 六 4)
export function renderCountdownRing(state) {
  const total = Math.max(1, Number(state?.total) || 1);
  const remaining = Math.min(total, Math.max(0, Number(state?.remaining) || 0));
  const paused = state?.paused === true;
  const reasons = paused && Array.isArray(state?.reasons) ? [...new Set(state.reasons.map((r) => reasonLabel(r)))] : [];
  const r = 9;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - remaining / total);
  const svg = h(
    "svg:svg",
    { viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" },
    h("svg:circle", { class: "gp-ring-track", cx: "12", cy: "12", r: String(r) }),
    h("svg:circle", {
      class: "gp-ring-value",
      cx: "12",
      cy: "12",
      r: String(r),
      "stroke-dasharray": circ.toFixed(2),
      "stroke-dashoffset": offset.toFixed(2),
    }),
  );
  const title = paused ? `倒计时已暂停:${reasons.join("、") || "已暂停"}` : `${remaining} 秒后更新状态`;
  return h(
    "span",
    { class: "gp-ring", role: "timer", title, dataset: { paused: paused ? "1" : "0", gpCountdown: "1" } },
    svg,
    h("span", { class: "gp-ring-label" }, paused ? "暂停" : `${remaining}s`),
    paused && reasons.length ? h("span", { class: "gp-ring-reasons gp-muted gp-tiny" }, reasons.join("、")) : null,
  );
}

// renderBar(vm) → Element。vm 为宿主拼好的整楼视图模型(buildFloorVM 加 light、countdown、failure、
// generating、expanded、isLatestAi、settings、actions)。单行截断,不显示近期目标文字(规格一(六)2)。
// 整条可点按展开;按钮与状态灯各带自己的 data-gp-action,由宿主的点击委托处理
export function renderBar(vm) {
  ensurePageCss();
  const v = vm || {};
  const parts = [];
  if (v.time) parts.push(h("span", { class: "gp-bar-time", title: "时间" }, v.time));
  if (v.place) {
    if (parts.length) parts.push(sep());
    parts.push(h("span", { class: "gp-bar-place", title: v.place }, v.place));
  }
  if (v.weather) {
    if (parts.length) parts.push(sep());
    parts.push(h("span", { class: "gp-bar-weather", title: v.weather }, v.weather));
  }
  if (!parts.length) parts.push(h("span", { class: "gp-muted gp-small" }, v.own ? "无时间与地点" : "无快照"));
  const atmo = atmoTag(v.atmo);
  const avatars = avatarStrip(v.presentChars);
  const counts = [];
  if (v.own && Number.isInteger(v.changesCount)) {
    counts.push(h("span", { class: "gp-count", title: "本楼变更数" }, icon("edit"), String(v.changesCount)));
  }
  if (Number(v.locksCount) > 0) {
    counts.push(h("span", { class: "gp-count", title: "本楼生效锁数" }, icon("lock"), String(v.locksCount)));
  }
  const light = v.light || null;
  const tags = Array.isArray(light?.tags) ? light.tags : [];
  const inherited =
    !v.own && Number.isInteger(v.inheritedFrom) && v.inheritedFrom >= 0
      ? h("span", { class: "gp-light-tag", title: "本楼尚无快照,显示的是继承数据" }, `以 #${v.inheritedFrom} 为准`)
      : null;
  const cd = v.countdown && v.countdown.active ? v.countdown : null;
  const ring = cd ? renderCountdownRing(cd) : null;
  const cdButtons = cd
    ? [
        h("button", { class: "gp-btn gp-btn-small", type: "button", title: "立即更新状态", dataset: { gpAction: "cd-fire" } }, icon("bolt"), "立即更新"),
        h("button", { class: "gp-btn gp-btn-small", type: "button", title: "本轮不更新状态", dataset: { gpAction: "cd-skip" } }, icon("cancel"), "跳过本轮"),
      ]
    : [];
  return h(
    "div",
    {
      class: "gp-bar",
      role: "group",
      "aria-label": `#${v.idx ?? ""} 状态条`,
      dataset: { gpState: light?.state ?? "none", gpAction: "toggle", gpBar: "1" },
    },
    ...parts,
    atmo,
    avatars,
    ...counts,
    h("span", { class: "gp-bar-grow" }),
    inherited,
    ...tags.map((t) => h("span", { class: "gp-light-tag" }, t)),
    lightEl(light),
    ring,
    ...cdButtons,
    h(
      "button",
      {
        class: "gp-icon-btn gp-expander",
        type: "button",
        "aria-expanded": v.expanded ? "true" : "false",
        "aria-label": v.expanded ? "收起" : "展开",
        dataset: { gpAction: "toggle" },
      },
      icon("expand"),
    ),
  );
}

// ================================================================== 页面样式

const PAGE_CSS = `
.gp-fields { display: flex; flex-direction: column; }
.gp-field { display: grid; grid-template-columns: minmax(4.5em, max-content) minmax(0, 1fr) auto; gap: 2px 8px; align-items: start; padding: 3px 0; }
.gp-field + .gp-field { border-top: 1px dashed color-mix(in srgb, var(--gp-line) 70%, transparent); }
.gp-field-label { display: inline-flex; align-items: center; gap: 2px; flex-wrap: wrap; min-width: 0; }
.gp-field-label .gp-label { margin-right: 2px; }
.gp-field-value { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-field-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 2px; flex-wrap: wrap; }
.gp-field .gp-icon-btn { width: 22px; height: 22px; }
/* 条目右侧的编辑键常显、强调色;编辑中的条目隐藏右侧操作、编辑框占满值与操作两栏(10/6) */
.gp-edit-btn { color: var(--gp-accent); }
.gp-edit-btn:hover { color: var(--gp-accent); border-color: var(--gp-accent); }
.gp-field.gp-editing > .gp-field-actions { display: none; }
.gp-field.gp-editing > .gp-field-value { grid-column: 2 / -1; }
.gp-inline-edit { display: flex; flex-direction: column; gap: 6px; padding: 6px; border: 1px solid var(--gp-accent); border-radius: 8px; background: var(--gp-input-bg); }
.gp-inline-edit .gp-edit-box { margin: 0; }
.gp-inline-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gp-inline-foot .gp-hint { font-size: 0.8em; }
.gp-stamp { display: inline-block; margin-left: 6px; font-size: 0.76em; color: var(--gp-muted); white-space: nowrap; }
.gp-note { display: block; font-size: 0.8em; color: var(--gp-muted); }
.gp-lock[data-locked="1"] { color: var(--gp-accent); opacity: 1; }
.gp-lock[data-locked="parent"] { color: var(--gp-accent); opacity: 0.55; }
.gp-lock[aria-disabled="true"] { cursor: default; }
.gp-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 10px; border-radius: 999px; border: 1px solid var(--gp-card-border); background: transparent; color: var(--gp-muted); cursor: pointer; }
.gp-chip[aria-pressed="true"] { color: var(--gp-text); border-color: var(--gp-accent); background: var(--gp-input-bg); }
.gp-chip .gp-tab-count { margin-left: 0; }
.gp-search { max-width: 16em; }
.gp-empty-fields { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 4px; font-size: 0.86em; color: var(--gp-muted); }
.gp-char-card { margin: 8px 0; }
.gp-char-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gp-char-head .gp-avatar { margin-left: 0; }
.gp-alias { font-size: 0.8em; color: var(--gp-muted); }
.gp-sub { margin-top: 6px; }
.gp-sub-title { font-size: 0.86em; color: var(--gp-accent2); margin: 6px 0 2px; padding-bottom: 2px; display: flex; align-items: center; gap: 4px; border-bottom: 1px solid var(--gp-line); letter-spacing: 1px; }
.gp-items { display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 0; list-style: none; }
.gp-item { display: flex; align-items: flex-start; gap: 6px; padding: 2px 6px; border-radius: 6px; background: var(--gp-input-bg); }
.gp-item > .gp-item-text { flex: 1 1 auto; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-item .gp-icon-btn { width: 22px; height: 22px; }
.gp-debt { display: flex; flex-direction: column; gap: 2px; margin: 3px 0; }
.gp-debt-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gp-wardrobe { display: flex; flex-wrap: wrap; gap: 4px; }
.gp-row-card { margin: 6px 0; }
.gp-row-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gp-row-key { font-weight: 600; }
.gp-group-title { margin: 10px 0 4px; font-weight: 600; color: var(--gp-accent2); display: flex; align-items: center; gap: 6px; }
.gp-table td.gp-group-cell { font-weight: 600; color: var(--gp-accent2); background: var(--gp-input-bg); }
.gp-change { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; padding: 3px 0; border-top: 1px dashed color-mix(in srgb, var(--gp-line) 70%, transparent); }
.gp-change-path { font-family: var(--gp-mono, monospace); font-size: 0.86em; overflow-wrap: anywhere; }
.gp-change-vals { grid-column: 1 / -1; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-tl-row { display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; gap: 2px 8px; align-items: start; padding: 4px 0; border-top: 1px dashed color-mix(in srgb, var(--gp-line) 70%, transparent); }
.gp-tl-brief { grid-column: 3 / -1; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-hist-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 2px 8px; padding: 4px 0; border-top: 1px dashed color-mix(in srgb, var(--gp-line) 70%, transparent); }
.gp-tool { margin: 10px 0; padding-top: 8px; border-top: 1px solid var(--gp-line); }
.gp-tool:first-child { border-top: 0; padding-top: 0; }
.gp-tool-title { font-weight: 600; margin-bottom: 4px; display: flex; align-items: center; gap: 6px; }
.gp-size-warn { color: #f87171; font-weight: 600; }
.gp-miss { display: inline-flex; align-items: center; gap: 3px; font-variant-numeric: tabular-nums; }
.gp-menu-adv > summary { padding: 4px 10px; font-size: 0.86em; }
.gp-preview-list { display: flex; flex-direction: column; gap: 2px; }
.gp-kv-small { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 1px 8px; font-size: 0.86em; }
.gp-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.gp-cell-value { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-cell-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; }
.gp-cell .gp-icon-btn { width: 20px; height: 20px; }
.gp-table .gp-items { gap: 2px; }
@media (pointer: coarse) {
  .gp-field .gp-icon-btn, .gp-item .gp-icon-btn, .gp-cell .gp-icon-btn { width: 40px; height: 40px; }
  .gp-chip { min-height: 40px; }
}
`;

let cssAdded = false;
export function ensurePageCss() {
  if (cssAdded) return;
  cssAdded = true;
  addSharedCss(PAGE_CSS);
}

// ================================================================== 值与路径的文字

export function fmtValue(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.join("；");
  return stableJson(v);
}

// 变更行里的值:对象项(债务、人情等列表项)按"内容 · 键 值"排成一行,其余同 fmtValue
export function fmtChangeValue(v) {
  if (!isPlainObject(v)) return fmtValue(v);
  const keys = Object.keys(v).filter((k) => !k.startsWith("_") && !isBlank(v[k]));
  if (!keys.length || keys.some((k) => isPlainObject(v[k]) || (Array.isArray(v[k]) && v[k].some((x) => typeof x === "object" && x !== null)))) return fmtValue(v);
  const head = keys.includes("内容") ? [fmtValue(v.内容)] : [];
  return [...head, ...keys.filter((k) => k !== "内容").map((k) => `${k} ${fmtValue(v[k])}`)].join(" · ");
}

// 存储根键 → 显示名(主角区在存储里是字面 _user)
const ROOT_DISPLAY = Object.freeze({ _user: "主角" });
export function rootLabel(root) {
  return Object.hasOwn(ROOT_DISPLAY, root) ? ROOT_DISPLAY[root] : String(root ?? "");
}

export function isBlank(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

// 路径键 → 显示文字(段以 › 连接;项标记显示为"某项")
export function pathLabel(k) {
  if (k === null || k === undefined || k === "") return "";
  try {
    const d = decodePathKey(String(k));
    const segs = Array.isArray(d?.segs) ? d.segs.slice() : [];
    if (!segs.length) return String(k);
    segs[0] = rootLabel(segs[0]);
    let out = segs.join(" › ");
    if (d.item) {
      const before = segs.slice(0, d.item.atSeg + 1).join(" › ");
      const after = segs.slice(d.item.atSeg + 1);
      const kind = d.item.kind === "t" ? "某项" : d.item.kind === "add" ? "新增项" : "新项";
      out = `${before} › ${kind}${after.length ? ` › ${after.join(" › ")}` : ""}`;
    }
    if (d.entityOp === "rename") out += "(改名)";
    return out;
  } catch (_e) {
    return String(k);
  }
}

// 值尾的时效戳拆开:{text, stamp}。v6 楼把戳写在值尾,显示时拆成字段旁小字;认戳与引擎迁移同一写法
// (derive.stripStampTail),引擎已迁走的戳这里不会漏拆
export function splitStamp(v) {
  if (typeof v !== "string") return { text: v, stamp: null };
  const s = stripStampTail(v);
  return s.stamp ? { text: s.value, stamp: s.stamp } : { text: v, stamp: null };
}

// ================================================================== 小件

// attrs.dataset 与色调合并(不整个覆盖,否则带 dataset 的标签会丢色调)
export function tag(text, tone = null, attrs = {}) {
  const { dataset = null, ...rest } = attrs || {};
  return h("span", { class: "gp-tag", ...rest, dataset: { tone: tone || undefined, ...(dataset || {}) } }, text);
}

export function emptyNote(text = "未填") {
  return h("span", { class: "gp-empty" }, text);
}

export function banner(tone, children, attrs = {}) {
  const kids = Array.isArray(children) ? children : [children];
  return h("div", { class: "gp-banner", dataset: { tone, ...(attrs.dataset || {}) }, role: "note" }, ...kids);
}

export function sectionTitle(text, { iconName = null, extras = [] } = {}) {
  return h("div", { class: "gp-section-title" }, iconName ? icon(iconName) : null, h("span", {}, text), ...extras.filter(Boolean));
}

export function detailsBlock(summary, children, { open = false, attrs = {} } = {}) {
  const kids = Array.isArray(children) ? children : [children];
  return h("details", { class: "gp-details", open: open ? true : null, ...attrs }, h("summary", {}, summary), ...kids);
}

export function iconBtn(name, label, onClick, { entry = null, disabled = false, active = false, extraData = {} } = {}) {
  return h(
    "button",
    {
      class: "gp-icon-btn",
      type: "button",
      title: label,
      "aria-label": label,
      "aria-disabled": disabled ? "true" : null,
      dataset: { gpEntry: entry || undefined, active: active ? "1" : undefined, ...extraData },
      onclick: (e) => {
        if (disabled) return;
        onClick?.(e);
      },
    },
    icon(name),
  );
}

export function textBtn(text, onClick, { iconName = null, tone = null, entry = null, small = true, disabled = false, primary = false, extraData = {} } = {}) {
  const cls = ["gp-btn", small ? "gp-btn-small" : null, primary ? "gp-btn-primary" : null, tone === "danger" ? "gp-btn-danger" : null];
  return h(
    "button",
    {
      class: cls,
      type: "button",
      disabled: disabled || null,
      dataset: { gpEntry: entry || undefined, ...extraData },
      onclick: (e) => onClick?.(e),
    },
    iconName ? icon(iconName) : null,
    text,
  );
}

export function copyBtn(api, text, label = "复制") {
  return iconBtn(
    "copy",
    label,
    () => {
      const p = typeof api?.copyText === "function" ? api.copyText(String(text ?? "")) : Promise.resolve(false);
      Promise.resolve(p).then((ok) => say(api, ok ? "已复制" : "复制失败", ok ? "success" : "warning"));
    },
    { entry: "copy" },
  );
}

export function say(api, msg, level = "info") {
  try {
    api?.toast?.(String(msg), level);
  } catch (_e) {
    /* 提示失败不影响操作 */
  }
}

// 封闭取值的标签:归不进封闭集时按原值显示并标"待核对"
export function enumTag(meta, raw, tone = null) {
  if (raw === undefined || raw === null || raw === "") return emptyNote();
  const r = normalizeEnum(meta, raw);
  if (r.ok) return tag(r.value, tone, { title: "取值" });
  return tag(`${raw}(待核对)`, "warn", { title: "取值不在封闭集,待核对" });
}

// 在场追踪.状态 的胶囊:颜色取 PRESENCE_COLORS
export function presenceTag(raw) {
  if (raw === undefined || raw === null || raw === "") return tag("状态未填", "muted");
  const meta = getModuleDef("女性角色")?.fields?.在场追踪?.sub?.状态;
  const r = normalizeEnum(meta, raw);
  if (r.ok) return h("span", { class: "gp-presence", dataset: { state: r.value } }, r.value);
  return tag(`${raw}(待核对)`, "warn", { title: "取值不在封闭集,待核对" });
}

// ================================================================== 页面上下文与 Expect

function weakRef(obj) {
  if (!obj || typeof obj !== "object") return null;
  return typeof globalThis.WeakRef === "function" ? new globalThis.WeakRef(obj) : obj;
}

// Expect(D0 七 一 5):打开编辑或生成预览时记下;这里在页面渲染时记,用户看到的正是这一份
function buildExpect(api, vm, mode) {
  const msg = vm?.slot?.msg ?? null;
  let rawHash = null;
  try {
    rawHash = msg ? PD.rawBodyHash(msg.mes) : null;
  } catch (_e) {
    rawHash = null;
  }
  return {
    chatId: api?.chatId ?? null,
    msgRef: weakRef(msg),
    swipeId: Number.isInteger(vm?.swipeId) ? vm.swipeId : null,
    rawHash,
    slotRef: vm?.slot?.entry?.grudge_data ?? null,
    floorUid: vm?.slot?.cls?.uid ?? null,
    rev: vm?.meta?.rev ?? null,
    mode,
  };
}

// 渲染时记下的消息对象是否仍在原楼号上(删了前面的楼而页面还没重绘时,楼号会指向别的消息)。
// 没有 msgRef、没有聊天数组、或 WeakRef 已被回收时不拦,交给 commit 闸门
export function sameFloorStill(api, args) {
  const ref = args?.expect?.msgRef;
  const chat = api?.chat;
  if (!ref || !Array.isArray(chat) || !Number.isInteger(args?.msgId)) return true;
  const obj = typeof ref.deref === "function" ? ref.deref() : ref;
  if (!obj) return true;
  return chat[args.msgId] === obj;
}

// 别的楼(时间线逐行)的最小视图模型与 Expect:按该楼现读,口径与 pageCtx 的 buildExpect 相同。
// 没有自有快照或读不到时返回 {vm:null, expect:null}
export function floorRefFor(api, idx, { mode = "old", pipeline = null } = {}) {
  let slot = null;
  try {
    slot = PD.readSlot(api?.chat ?? [], idx, { bodyOf: api?.bodyOf, lineage: false });
  } catch (_e) {
    slot = null;
  }
  if (!slot || !slot.own) return { vm: null, expect: null };
  const vm = {
    idx,
    slot,
    swipeId: slot.swipeId,
    meta: slot.meta,
    data: slot.data,
    brief: slot.brief,
    own: true,
    pipeline: pipeline ?? api?.pipeline ?? null,
    role: mode === "latest" ? "latest_status" : "own",
    editable: mode === "latest",
  };
  return { vm, expect: buildExpect(api, vm, mode) };
}

// pageCtx(vm, api) → 页面共用读数:能否编辑、提交模式、生效锁表、覆盖层、时效表、Expect
export function pageCtx(vm, api) {
  const isV7 = vm?.pipeline === "v7";
  const role = vm?.role ?? "own";
  const latest = role === "latest_status";
  const own = !!vm?.own;
  const srcMeta = isPlainObject(vm?.data?.[META_ROOT]) ? vm.data[META_ROOT] : null;
  const mode = latest ? "latest" : "old";
  return {
    idx: vm?.idx,
    isV7,
    role,
    latest,
    own,
    mode,
    dialog: !!(vm?.dialog || api?.dialog),
    editable: !!vm?.editable && own && isV7 && latest,
    oldEditable: isV7 && own && !latest,
    meta: own && isPlainObject(vm?.meta) ? vm.meta : null,
    srcMeta,
    locks: isPlainObject(srcMeta?.locks) ? srcMeta.locks : {},
    overlay: own && isPlainObject(vm?.meta?.overlay) ? vm.meta.overlay : {},
    ts: isPlainObject(srcMeta?.ts) ? srcMeta.ts : {},
    round: Number.isFinite(vm?.round) ? vm.round : null,
    expect: own ? buildExpect(api, vm, mode) : null,
    view: isPlainObject(vm?.view) ? vm.view : {},
  };
}

// 每个宿主、每页的界面状态(筛选、搜索、分批数、选中的路径);只在内存里
const uiStates = new Map();
export function uiState(api, page, init = {}) {
  const key = `${api?.hostId ?? "none"}|${page}`;
  let s = uiStates.get(key);
  if (!s) {
    s = { ...init };
    uiStates.set(key, s);
    if (uiStates.size > 400) uiStates.delete(uiStates.keys().next().value);
  }
  return s;
}

// ================================================================== 编辑入口转接

const ENTRY_LOG_MAX = 60;
const entryLog = [];
function logEntry(name, args, via) {
  entryLog.push({
    name,
    via,
    at: Date.now(),
    msgId: args?.msgId ?? null,
    path: args?.target?.pathKey ?? args?.pathKey ?? (Array.isArray(args?.pathKeys) ? args.pathKeys.join(",") : null),
  });
  if (entryLog.length > ENTRY_LOG_MAX) entryLog.shift();
}

// 最近的入口调用记录(静态测试页与单测核对"点了哪个入口"用)
export function getEntryLog() {
  return entryLog.slice();
}

async function loadEditModule(api) {
  if (typeof api?.edit !== "function") return null;
  try {
    const m = await api.edit();
    return m && typeof m === "object" ? m : null;
  } catch (_e) {
    return null;
  }
}

function popover(api) {
  return typeof api?.openPopover === "function" ? api.openPopover : realOpenPopover;
}

function targetLines(args) {
  const lines = [];
  const t = args?.target;
  if (Number.isInteger(args?.msgId)) lines.push(["楼", `#${args.msgId}`]);
  if (t?.pathKey) lines.push(["路径", pathLabel(t.pathKey)]);
  else if (args?.pathKey) lines.push(["路径", pathLabel(args.pathKey)]);
  if (t?.intent) lines.push(["操作", t.intent]);
  if (args?.module) lines.push(["模块", args.module]);
  if (args?.root && !t) lines.push(["区", args.root]);
  if (args?.key) lines.push(["行键", args.key]);
  if (args?.scope) lines.push(["范围", SCOPE_LABELS[args.scope] || args.scope]);
  return lines;
}

// panel_edit 加载失败(或缺这个入口)时的说明浮层(纯文本);不写任何数据
function stubDialog(api, name, args) {
  const title = ENTRY_LABELS[name] || name;
  return popover(api)({
    anchor: args?.anchor ?? null,
    kind: "dialog",
    label: title,
    build: ({ close }) =>
      h(
        "div",
        { class: "gp-col", dataset: { gpStub: name } },
        h("div", { class: "gp-pop-head" }, icon("edit"), title),
        h(
          "div",
          { class: "gp-pop-body" },
          h("div", { class: "gp-hint" }, "编辑模块尚未加载,这个入口暂不可用;没有写入任何数据"),
          h("div", { class: "gp-kv-small" }, ...targetLines(args).flatMap(([k, v]) => [h("span", { class: "gp-muted" }, k), h("span", {}, v)])),
        ),
        h("div", { class: "gp-pop-foot" }, textBtn("关闭", () => close("done"), { small: false })),
      ),
  });
}

// editEntry(api, name, args):调 panel_edit 的同名入口。参数约定(一个对象):
//   公共:{api, host, hostId, vm, msgId, mode:"latest"|"old", anchor, expect}
//     · host 为 null 表示页面开在浮层对话框里(该楼不在界面中);
//     · vm 与 expect 按"页面渲染时用户看到的那一份"给出。时间线这类跨楼入口给的 vm 是按该楼现读的
//       最小视图模型 {idx, slot, swipeId, meta, data, brief, own, pipeline, role, editable},expect 同口径;
//       没有自有快照的楼(或读不到时)两者可能为 null,panel_edit 此时按 msgId 现取,并照常经 commit 闸门核对;
//     · expect.msgRef 在这里先核对一次:楼号已指向别的消息(删了前面的楼而页面没重绘)时不进入口,
//       直接提示"楼已被改绑或删除"。
//   beginEdit / correctOldFloorDialog:{target},target = {kind:"field"|"item"|"entity"|"row"|"brief",
//     root, group, entity, field, sub, item:{atSeg, kind:"t", id, token, index}|null, pathKey, meta, value,
//     intent:"edit"|"delete"|"add"|"append"|null}
//   openLockDialog:{pathKey, scope:"field"|"item"|"row"|"module", lock, round}
//   newEntityDialog:{groups, defaultGroup};newRowDialog:{module}
//   renameDialog:{root, from, addAliasDefault};deleteEntityDialog:{root, key, entry}
//   bringToLatestDialog:{fromMsgId, pathKeys};propagateDialog:{fromMsgId, pathKey, oldValue}
//   carryBanner:{action:"carry"|"dismiss", origin};restoreEvictedAction:{module, key, entry}
//     · 这两个是动作函数:由它们自己调 commit.carrySwipeEdits / dismissCarry / restoreEvicted 并返回
//       CommitResult(或 null),不能是渲染函数——横幅与"恢复"按钮由页面渲染,入口存在时页面不再另调 commit,
//       否则会执行两次。
// 找不到入口时弹说明浮层;入口抛错只上报,不冒泡到点击处理器
export async function editEntry(api, name, args = {}) {
  const full = { api, host: api?.host ?? null, hostId: api?.hostId ?? null, ...args };
  if (!sameFloorStill(api, full)) {
    logEntry(name, full, "moved");
    say(api, COMMIT_LABELS.floor_moved, "warning");
    return null;
  }
  const mod = await loadEditModule(api);
  const fn = mod && typeof mod[name] === "function" ? mod[name] : null;
  logEntry(name, full, fn ? "edit" : "stub");
  if (!fn) {
    stubDialog(api, name, full);
    return null;
  }
  try {
    return await fn(full);
  } catch (err) {
    console.error(`[记恶面板] 入口 ${name} 出错`, err);
    reportIncidentMerged("panel_commit", `${api?.chatId ?? ""}|entry_${name}`, TEN_MIN, "panel_entry_error", String(err?.stack || err).slice(0, 2000));
    say(api, "操作出错,详情已记入事故日志", "error");
    return null;
  }
}

// 撤销与重做(与宿主 Ctrl+Z 同一调用形态)
export async function undoRedo(api, which, msgId) {
  const mod = await loadEditModule(api);
  const name = which === "redo" ? "redoLast" : "undoLast";
  const fn = mod && typeof mod[name] === "function" ? mod[name] : null;
  logEntry(name, { msgId }, fn ? "edit" : "stub");
  if (!fn) return stubDialog(api, name, { msgId });
  try {
    return await fn(msgId, { host: api?.host ?? null, api });
  } catch (err) {
    console.error(`[记恶面板] ${name} 出错`, err);
    reportIncidentMerged("panel_commit", `${api?.chatId ?? ""}|${name}`, TEN_MIN, "panel_entry_error", String(err?.stack || err).slice(0, 2000));
    say(api, "操作出错", "error");
    return null;
  }
}

// commitVia(api, pctx, fnName, args):直接调 commit 实例(一键类操作),msgId 与 Expect 自动补上。
// 结果以 CommitResult.reason 提示;非闸门类异常上报 panel_commit(D7 十 14)
// quiet:这些结果码不提示(调用方自己接着处理,如撤销冲突后弹"仍然撤销"选择)
export async function commitVia(api, pctx, fnName, args = {}, { okText = null, withExpect = true, quiet = [] } = {}) {
  let commit = null;
  try {
    commit = typeof api?.getCommit === "function" ? await api.getCommit() : null;
  } catch (_e) {
    commit = null;
  }
  logEntry(`commit.${fnName}`, { msgId: pctx?.idx, ...args }, commit ? "commit" : "missing");
  if (!commit || typeof commit[fnName] !== "function") {
    say(api, "提交接口尚未就位,没有写入", "warning");
    return null;
  }
  const payload = { msgId: pctx?.idx, ...args };
  if (withExpect && payload.expect === undefined) payload.expect = pctx?.expect ?? null;
  let res;
  try {
    res = await commit[fnName](payload);
  } catch (err) {
    console.error(`[记恶面板] 提交 ${fnName} 出错`, err);
    reportIncidentMerged("panel_commit", `${api?.chatId ?? ""}|${fnName}`, TEN_MIN, "panel_commit_exception", String(err?.stack || err).slice(0, 2000));
    say(api, "写入出错,详情已记入事故日志", "error");
    return null;
  }
  if (res && quiet.includes(res.code)) return res;
  if (res?.ok) say(api, okText || res.reason || COMMIT_LABELS.ok, "success");
  else if (res?.code === "unchanged") say(api, res.reason || COMMIT_LABELS.unchanged, "info");
  else if (res) say(api, res.reason || COMMIT_LABELS[res.code] || "没有写入", "warning");
  return res;
}

// 二次确认框(纯文本):lines 为要列出的条目文字;确认 → true,其余任何关闭方式 → false
export function confirmDialog(api, { title, hint = "", lines = [], confirmText = "确认", cancelText = "取消", tone = null, entry = "confirm" } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    popover(api)({
      kind: "dialog",
      label: title,
      onClose: () => done(false),
      build: ({ close }) =>
        h(
          "div",
          { class: "gp-col", dataset: { gpConfirm: entry } },
          h("div", { class: "gp-pop-head" }, icon(tone === "danger" ? "warning" : "confirm"), title),
          h(
            "div",
            { class: "gp-pop-body" },
            hint ? h("div", { class: "gp-hint" }, hint) : null,
            lines.length ? h("ul", { class: "gp-items" }, ...lines.map((t) => h("li", { class: "gp-item" }, h("span", { class: "gp-item-text" }, String(t))))) : null,
          ),
          h(
            "div",
            { class: "gp-pop-foot" },
            textBtn(cancelText, () => close("cancel"), { small: false, entry: `${entry}-cancel` }),
            textBtn(
              confirmText,
              () => {
                done(true);
                close("confirm");
              },
              { small: false, primary: tone !== "danger", tone, entry: `${entry}-ok` },
            ),
          ),
        ),
    });
  });
}

// 入口优先,入口不在时按 D0 七 二 直接调 commit(带入、恢复淘汰行这类一键操作)。
// 入口是动作函数(约定见 editEntry 上方):入口在就只调入口,不再另调 commit,免得同一动作执行两次
export async function entryOrCommit(api, pctx, entryName, entryArgs, commitName, commitArgs) {
  const mod = await loadEditModule(api);
  if (mod && typeof mod[entryName] === "function") return editEntry(api, entryName, entryArgs);
  return commitVia(api, pctx, commitName, commitArgs);
}

// 页面切换:楼内宿主直接切页;浮层对话框里的楼(host 为 null)没有页签状态,关掉当前对话框后按目标页重开
export function gotoPage(api, page) {
  if (api?.host) {
    api.setPage?.(page);
    return;
  }
  if (typeof api?.openFloorDialog === "function" && Number.isInteger(api?.idx)) {
    try {
      api.close?.("goto");
    } catch (_e) {
      /* 对话框已关 */
    }
    api.openFloorDialog(api.idx, page);
    return;
  }
  api?.setPage?.(page);
}

// 来源为 你 的变更行(D0 五(二))
export function userOp(kind, segs, value = null, item = null, flags = {}) {
  return { kind, segs: [...segs], item, value, line: 0, raw: "", source: "你", flags: { ...flags } };
}

// ================================================================== 菜单与预览框

// items:[{label, icon, run, tone, disabled, entry} | {sep:true} | {group:"高级", items:[…]}]
export function openMenu(api, anchor, items, { label = "" } = {}) {
  const mk = (it, close) =>
    h(
      "button",
      {
        class: "gp-menu-item",
        type: "button",
        role: "menuitem",
        disabled: it.disabled ? true : null,
        dataset: { tone: it.tone || undefined, gpEntry: it.entry || undefined },
        onclick: () => {
          close("pick");
          try {
            it.run?.();
          } catch (err) {
            console.error("[记恶面板] 菜单项出错", err);
          }
        },
      },
      it.icon ? icon(it.icon) : null,
      it.label,
    );
  return popover(api)({
    anchor,
    kind: "menu",
    label,
    build: ({ close }) => {
      const box = h("div", { class: "gp-col", role: "none", dataset: { gpMenu: label || "menu" } });
      for (const it of items) {
        if (!it) continue;
        if (it.sep) {
          box.appendChild(h("div", { class: "gp-menu-sep", role: "separator" }));
          continue;
        }
        if (it.group) {
          const list = (it.items || []).filter(Boolean);
          if (!list.length) continue;
          box.appendChild(h("details", { class: "gp-details gp-menu-adv" }, h("summary", {}, it.group), ...list.map((x) => mk(x, close))));
          continue;
        }
        box.appendChild(mk(it, close));
      }
      return box;
    },
  });
}

async function openRowMenuVia(api, args) {
  const mod = await loadEditModule(api);
  if (mod && typeof mod.openRowMenu === "function") {
    logEntry("openRowMenu", args, "edit");
    try {
      const r = await mod.openRowMenu({ api, host: api?.host ?? null, hostId: api?.hostId ?? null, ...args });
      if (r !== false) return r;
    } catch (err) {
      console.error("[记恶面板] 行菜单出错", err);
    }
  } else {
    logEntry("openRowMenu", args, "local");
  }
  return openMenu(api, args.anchor, args.items, { label: args.label || "行菜单" });
}

// 行菜单按钮:菜单项由页面给出(D7 七 3、七-乙(二)2、3);panel_edit 有 openRowMenu 时交给它
export function rowMenuBtn(api, args) {
  return iconBtn("more", args.label || "更多操作", (e) => openRowMenuVia(api, { ...args, anchor: e.currentTarget }), { entry: "row-menu" });
}

// 预览框:列出 PreviewResult 的增删改、被拦原因与淘汰行;确认 → commitPreviewToken,
// 其余任何关闭方式都作废令牌(D0 七 四)
export function openPreviewDialog(api, { title, result, onCommitted = null }) {
  const preview = result?.preview || {};
  const token = result?.token ?? null;
  let settled = false;
  const cancelToken = async () => {
    if (!token) return;
    try {
      const commit = await api?.getCommit?.();
      commit?.cancelPreviewToken?.(token);
    } catch (_e) {
      /* 令牌到期会自动作废 */
    }
  };
  return popover(api)({
    kind: "dialog",
    label: title,
    onClose: () => {
      if (!settled) {
        settled = true;
        cancelToken();
      }
    },
    build: ({ close }) => {
      const status = h("div", { class: "gp-hint", role: "status" });
      const confirm = textBtn(
        "确认写入",
        async () => {
          if (settled || !token) return;
          confirm.disabled = true;
          let res = null;
          try {
            const commit = await api?.getCommit?.();
            res = commit ? await commit.commitPreviewToken(token, {}) : null;
          } catch (err) {
            console.error("[记恶面板] 预览提交出错", err);
            reportIncidentMerged("panel_commit", `${api?.chatId ?? ""}|preview_commit`, TEN_MIN, "panel_commit_exception", String(err?.stack || err).slice(0, 2000));
          }
          if (res?.ok || res?.code === "unchanged") {
            settled = true;
            say(api, res.reason || COMMIT_LABELS[res.code] || "已写入", "success");
            close("committed");
            onCommitted?.(res);
            return;
          }
          confirm.disabled = false;
          status.textContent = res ? res.reason || COMMIT_LABELS[res.code] || "没有写入" : "提交接口尚未就位,没有写入";
        },
        { iconName: "confirm", primary: true, small: false, entry: "preview-confirm", disabled: !token },
      );
      return h(
        "div",
        { class: "gp-col", dataset: { gpPreview: "1" } },
        h("div", { class: "gp-pop-head" }, icon("eye"), title),
        h("div", { class: "gp-pop-body" }, previewBody(preview), status),
        h("div", { class: "gp-pop-foot" }, textBtn("取消", () => close("cancel"), { small: false }), confirm),
      );
    },
  });
}

export function previewBody(preview) {
  const changes = Array.isArray(preview?.changes) ? preview.changes : [];
  const dropped = Array.isArray(preview?.dropped) ? preview.dropped : [];
  const evicted = Array.isArray(preview?.evicted) ? preview.evicted : [];
  const box = h("div", { class: "gp-preview-list" });
  if (Number.isInteger(preview?.targetMsgId)) box.appendChild(h("div", { class: "gp-muted gp-small" }, `目标楼 #${preview.targetMsgId}`));
  if (!changes.length) box.appendChild(emptyNote("没有变化"));
  for (const c of changes) box.appendChild(changeLine(c));
  if (dropped.length) {
    box.appendChild(h("div", { class: "gp-sub-title" }, icon("warning"), `被拦下(${dropped.length})`));
    for (const d of dropped) {
      box.appendChild(
        h(
          "div",
          { class: "gp-small" },
          tag(PD.dropLabel(d.code), d.policy ? "muted" : "warn"),
          " ",
          pathLabel(d.path) || fmtValue(d.raw),
        ),
      );
    }
  }
  if (evicted.length) {
    box.appendChild(h("div", { class: "gp-sub-title" }, `将淘汰(${evicted.length})`));
    for (const e of evicted) box.appendChild(h("div", { class: "gp-small" }, `${e.module ?? ""} › ${e.key ?? ""}`, e.reason ? tag(e.reason, "muted") : null));
  }
  return box;
}

// 一条变更(预览框、本楼变更页共用):类型、路径、前后值
export function changeLine(c, { actions = [] } = {}) {
  const kind = c?.kind || "mod";
  const cls = kind === "add" ? "gp-diff-add" : kind === "del" ? "gp-diff-del" : kind === "mod" ? "gp-diff-mod" : null;
  const before = fmtChangeValue(c?.before);
  const after = fmtChangeValue(c?.after);
  let vals;
  if (kind === "add") vals = h("span", { class: cls }, after);
  else if (kind === "del") vals = h("span", { class: cls }, before);
  else vals = h("span", {}, h("span", { class: "gp-muted" }, before), h("span", { class: "gp-diff-arrow" }, "→"), h("span", { class: cls }, after));
  return h(
    "div",
    { class: "gp-change", dataset: { gpChange: kind, gpPath: c?.k ?? undefined } },
    h("div", { class: "gp-change-path" }, tag(KIND_LABELS[kind] || kind, kind === "add" ? "ok" : kind === "del" ? "danger" : "warn"), " ", pathLabel(c?.k)),
    h("div", { class: "gp-row" }, c?.src ? tag(String(c.src), "muted", { title: "来源" }) : null, ...actions.filter(Boolean)),
    h("div", { class: "gp-change-vals" }, vals),
  );
}

// ================================================================== 锁、历史、旧楼菜单

// 四级锁图标(D7 七-乙(二)4):未锁为浅色空心锁,锁定为强调色实心;上级已锁显示半透明实心。
// 只在 v7 卡的最新状态楼上可点(D7 十 7)
export function lockBtn(pctx, api, vm, { key, scope, parents = [], label = "" }) {
  const own = Object.hasOwn(pctx.locks, key) ? pctx.locks[key] : null;
  const parentKey = own ? null : parents.find((p) => Object.hasOwn(pctx.locks, p)) ?? null;
  const locked = own ? "1" : parentKey ? "parent" : "0";
  let title;
  if (own) title = Number.isFinite(own?.until_round) ? `已锁定,到第 ${own.until_round} 轮` : "已锁定(永久)";
  else if (parentKey) title = `上级已锁定(${pathLabel(parentKey)})`;
  else title = "未锁定";
  const can = pctx.editable;
  if (can) title += own ? ",点按解锁或改到期" : ",点按加锁";
  else if (pctx.readonlyReason) title += `(${pctx.readonlyReason})`;
  else title += pctx.isV7 ? "(只能在最新状态楼上加锁与解锁)" : "(本卡为 v6,不认锁)";
  return h(
    "button",
    {
      class: "gp-icon-btn gp-lock",
      type: "button",
      title,
      "aria-label": `${label || SCOPE_LABELS[scope] || "锁"}:${title}`,
      "aria-disabled": can ? null : "true",
      dataset: { locked, gpEntry: "lock", gpLockScope: scope, gpPath: key },
      onclick: (e) => {
        if (!can) return;
        editEntry(api, "openLockDialog", {
          vm,
          msgId: pctx.idx,
          mode: pctx.mode,
          expect: pctx.expect,
          anchor: e.currentTarget,
          pathKey: key,
          scope,
          lock: own,
          round: pctx.round,
        });
      },
    },
    icon(own || parentKey ? "lock" : "unlock"),
  );
}

// 字段历史:把路径交给字段历史页。楼内宿主切到该页;浮层对话框里的楼另开一个只含这条路径的对话框
const historyTargets = new Map();
export function takeHistoryTarget(api) {
  const k = api?.hostId ?? "none";
  const v = historyTargets.get(k);
  historyTargets.delete(k);
  return v ?? null;
}

export function openHistory(api, pathKey) {
  historyTargets.set(api?.hostId ?? "none", pathKey);
  logEntry("history", { msgId: api?.idx, pathKey }, "page");
  if (api?.host) {
    if (api.page === "history") api.rerender?.();
    else api.setPage?.("history");
    return;
  }
  import("./panel_pages_history.js")
    .then((m) => m.openFieldHistoryDialog(api, pathKey))
    .catch((err) => console.error("[记恶面板] 打开字段历史出错", err));
}

export function histBtn(api, key, label = "") {
  return iconBtn("history", label ? `${label} 的历史` : "历史", () => openHistory(api, key), { entry: "history", extraData: { gpPath: key } });
}

// 系统字段在面板上只读;标了 userEditable 的(服饰tag)你可以改(10/6)
export function panelReadonly(meta) {
  return !!meta && isSystemField(meta) && meta.userEditable !== true;
}

// 编辑铅笔:只在 v7 卡的最新状态楼、可编辑字段上出现(D7 七-乙(二)1)。inline 为真时编辑框在条目原地展开
// (10/6 用户定:编辑键在条目右侧、原地改、回车保存),否则弹出编辑框
export function editBtn(pctx, api, vm, target, label = "编辑", { inline = false } = {}) {
  if (!pctx.editable) return null;
  if (panelReadonly(target?.meta)) return null;
  const btn = iconBtn(
    target?.intent === "add" ? "plus" : "edit",
    label,
    (e) => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, target, inline }),
    { entry: target?.intent === "add" ? "add" : "edit", extraData: { gpPath: target?.pathKey } },
  );
  btn.classList?.add?.("gp-edit-btn");
  return btn;
}

// 旧楼"…"菜单(D7 七-乙(二)5):带到现在、仅订正本楼;向后传播是高级选项,默认折叠
export function oldMenuBtn(pctx, api, vm, target) {
  if (!pctx.oldEditable) return null;
  const common = { vm, msgId: pctx.idx, mode: "old", expect: pctx.expect };
  const key = target?.pathKey;
  return iconBtn(
    "more",
    "旧楼操作",
    (e) => {
      const anchor = e.currentTarget;
      openMenu(
        api,
        anchor,
        [
          key
            ? { label: "带到现在", icon: "jump", entry: "bring", run: () => editEntry(api, "bringToLatestDialog", { ...common, anchor, fromMsgId: pctx.idx, pathKeys: [key], target }) }
            : null,
          { label: "仅订正本楼", icon: "edit", entry: "correct", run: () => editEntry(api, "correctOldFloorDialog", { ...common, anchor, target }) },
          key
            ? {
                group: "高级",
                items: [
                  {
                    label: "仅订正并向后传播",
                    icon: "refresh",
                    entry: "propagate",
                    run: () => editEntry(api, "propagateDialog", { ...common, anchor, fromMsgId: pctx.idx, pathKey: key, oldValue: target?.value ?? null, target }),
                  },
                ],
              }
            : null,
        ],
        { label: "旧楼操作" },
      );
    },
    { entry: "old-menu", extraData: { gpPath: key } },
  );
}

// ================================================================== 覆盖层标记

// 该路径键本身、其子字段(key.)或列表项(key#)在本楼覆盖层里有手改时标出(D7 十 5)
export function overlayHas(pctx, key) {
  const ov = pctx?.overlay;
  if (!key || !isPlainObject(ov)) return false;
  if (Object.hasOwn(ov, key)) return true;
  const dot = `${key}.`;
  const hash = `${key}#`;
  for (const k of Object.keys(ov)) if (k.startsWith(dot) || k.startsWith(hash)) return true;
  return false;
}

export function overlayMark(pctx, key) {
  if (!overlayHas(pctx, key)) return null;
  return tag(pctx.latest ? "下一轮以此为准" : "手改", "info", { title: "本楼覆盖层里的手改", dataset: { gpOverlay: "1" } });
}

// 列表项的手改(实现期修订三 2)。条目按 v 认项,不按键里的 token:
//  · "#add:<首次写入值的 token>" 新增项:键可带 "~n"(只作区分),之后改过值的条目 v 已不是键里那个值;
//    删除标记的 "#add:" 条目(新增项被删后留下)不标任何项;
//  · "#t:<改前的项引用>" 整项条目:v 是改后的值;删除条目不标(那一项已不在);
//  · 子字段条目 "#t:<项引用>.<子字段>":只能按键里的项引用认。
// 对象项(给了 item 与字段 meta)另按业务口径比(去掉系统子字段):重提取按当时的世界时间重新派生 发生时间 后,
// 项里的系统子字段可能与条目 v 里改时的值不同(引擎按条目的 bt 认回这一项,见 engine lateItemReplay)
function itemOverlayMark(pctx, segs, atSeg, r, { item, meta } = {}) {
  const ov = pctx?.overlay;
  if (!isPlainObject(ov)) return null;
  const listKey = encodePathKey(segs.slice(0, atSeg + 1));
  const subs = isPlainObject(meta?.sub) ? meta.sub : {};
  const sys = isPlainObject(item) ? Object.keys(subs).filter((sk) => isSystemField(subs[sk])) : [];
  const biz = (x) => {
    if (!isPlainObject(x) || !sys.length) return itemToken(x);
    const o = { ...x };
    for (const sk of sys) delete o[sk];
    return itemToken(o);
  };
  const itemBiz = sys.length ? biz(item) : null;
  let hit = false;
  for (const [k, e] of Object.entries(ov)) {
    if (!k.startsWith(`${listKey}#`) || !isPlainObject(e)) continue;
    const d = decodePathKey(k);
    if (!d.item || d.item.atSeg !== atSeg || isAddDelMark(k, e)) continue;
    if (d.item.kind !== "add" && d.item.kind !== "t") continue;
    if (d.segs.length > atSeg + 1) hit = d.item.kind === "t" && String(d.item.id) === r.ref;
    else hit = !e.del && e.v !== null && e.v !== undefined && (itemToken(e.v) === r.token || (itemBiz !== null && biz(e.v) === itemBiz));
    if (hit) break;
  }
  if (!hit) return null;
  return tag(pctx.latest ? "下一轮以此为准" : "手改", "info", { title: "本楼覆盖层里的手改", dataset: { gpOverlay: "1" } });
}

// ================================================================== 字段行

function segsOf(root, entity, field, sub) {
  return [root, entity, field, sub].filter((s) => s !== null && s !== undefined && s !== "");
}

export function keyOf(...segs) {
  return encodePathKey(segs.filter((s) => s !== null && s !== undefined && s !== ""));
}

export function makeTarget(kind, { root, group = null, entity = null, field = null, sub = null, item = null, meta = null, value, intent = null, pathKey = null }) {
  const segs = segsOf(root, entity, field, sub);
  return {
    kind,
    root,
    group: group ?? (CHAR_GROUPS.includes(root) ? root : null),
    entity,
    field,
    sub,
    item,
    pathKey: pathKey ?? (segs.length ? encodePathKey(segs, item) : null),
    meta,
    value,
    intent,
  };
}

// 普通文本值:时效字段把尾戳拆成小字"更新于 <t>"(D7 七 2)
function textValue(pctx, key, meta, value) {
  if (typeof value !== "string") return { node: h("span", {}, fmtValue(value)), stamp: null };
  let text = value;
  let stamp = null;
  if (meta?.stamp) {
    const s = splitStamp(value);
    text = s.text;
    stamp = s.stamp;
    const ts = pctx.ts[key];
    if (!stamp && isPlainObject(ts) && ts.t) stamp = ts.t;
  }
  return { node: h("span", { class: meta?.type === "time" ? "gp-mono gp-num" : null }, text), stamp };
}

// list_text:逐项显示;项菜单里有编辑、删除与项锁(D7 七-乙(一)3、(二)4)
function listTextView(pctx, api, vm, { root, entity, field, meta, value, parents, lockable = true }) {
  const list = Array.isArray(value) ? value : [value];
  const segs = segsOf(root, entity, field);
  const atSeg = segs.length - 1;
  const refs = itemRefs(list);
  const ul = h("ul", { class: "gp-items" });
  for (const r of refs) {
    const v = list[r.index];
    const lockKey = encodePathKey(segs, { atSeg, kind: "t", id: r.token });
    const item = { atSeg, kind: "t", id: r.ref, token: r.token, index: r.index };
    const target = makeTarget("item", { root, entity, field, item, meta, value: v });
    const lockState = Object.hasOwn(pctx.locks, lockKey) ? pctx.locks[lockKey] : null;
    const menu = pctx.editable
      ? rowMenuBtn(api, {
          label: "列表项操作",
          vm,
          msgId: pctx.idx,
          mode: pctx.mode,
          root,
          key: entity,
          target,
          items: [
            { label: "编辑", icon: "edit", entry: "edit", run: () => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, target: { ...target, intent: "edit" } }) },
            { label: "删除", icon: "delete", tone: "danger", entry: "delete", run: () => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, target: { ...target, intent: "delete" } }) },
            lockable
              ? {
                  label: lockState ? "解锁或改到期" : "锁定本项",
                  icon: lockState ? "unlock" : "lock",
                  entry: "lock",
                  run: () => editEntry(api, "openLockDialog", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, pathKey: lockKey, scope: "item", lock: lockState, round: pctx.round }),
                }
              : null,
          ],
        })
      : null;
    ul.appendChild(
      h(
        "li",
        { class: "gp-item", dataset: { gpItem: r.ref } },
        h("span", { class: "gp-item-text" }, fmtValue(v)),
        itemOverlayMark(pctx, segs, atSeg, r),
        lockable && (lockState || parents.some((p) => Object.hasOwn(pctx.locks, p)))
          ? h("span", { class: "gp-lock", dataset: { locked: lockState ? "1" : "parent", gpLockScope: "item", gpEntry: "lock-mark" }, title: lockState ? "本项已锁定" : "上级已锁定" }, icon("lock"))
          : null,
        menu,
      ),
    );
  }
  const add = pctx.editable
    ? textBtn("新增一项", (e) => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, target: makeTarget("field", { root, entity, field, meta, value, intent: "add" }) }), {
        iconName: "plus",
        entry: "add",
      })
    : null;
  return h("div", { class: "gp-col" }, ul, add);
}

// list_obj(债务):每项一张小卡,发生时间只读(D7 七-乙(一)4)
function debtView(pctx, api, vm, { root, entity, field, meta, value, parents, lockable = true }) {
  const list = Array.isArray(value) ? value : [];
  const segs = segsOf(root, entity, field);
  const atSeg = segs.length - 1;
  const refs = itemRefs(list);
  const box = h("div", { class: "gp-col" });
  for (const r of refs) {
    const v = isPlainObject(list[r.index]) ? list[r.index] : { 内容: fmtValue(list[r.index]) };
    const lockKey = encodePathKey(segs, { atSeg, kind: "t", id: r.token });
    const lockState = Object.hasOwn(pctx.locks, lockKey) ? pctx.locks[lockKey] : null;
    const item = { atSeg, kind: "t", id: r.ref, token: r.token, index: r.index };
    const target = makeTarget("item", { root, entity, field, item, meta, value: v });
    const dir = typeof v.方向 === "string" ? v.方向.split("_to_") : [];
    const menu = pctx.editable
      ? rowMenuBtn(api, {
          label: "债务项操作",
          vm,
          msgId: pctx.idx,
          mode: pctx.mode,
          root,
          key: entity,
          target,
          items: [
            { label: "编辑", icon: "edit", entry: "edit", run: () => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, target: { ...target, intent: "edit" } }) },
            { label: "删除本项", icon: "delete", tone: "danger", entry: "delete", run: () => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, target: { ...target, intent: "delete" } }) },
            lockable
              ? {
                  label: lockState ? "解锁或改到期" : "锁定本项",
                  icon: lockState ? "unlock" : "lock",
                  entry: "lock",
                  run: () => editEntry(api, "openLockDialog", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, pathKey: lockKey, scope: "item", lock: lockState, round: pctx.round }),
                }
              : null,
          ],
        })
      : null;
    box.appendChild(
      h(
        "div",
        { class: "gp-debt", dataset: { gpItem: r.ref } },
        h(
          "div",
          { class: "gp-debt-head" },
          h("span", { class: "gp-item-text" }, fmtValue(v.内容) || "(内容未填)"),
          enumTag(meta?.sub?.性质, v.性质),
          itemOverlayMark(pctx, segs, atSeg, r, { item: list[r.index], meta }),
          lockable && (lockState || parents.some((p) => Object.hasOwn(pctx.locks, p)))
            ? h("span", { class: "gp-lock", dataset: { locked: lockState ? "1" : "parent", gpLockScope: "item", gpEntry: "lock-mark" }, title: lockState ? "本项已锁定" : "上级已锁定" }, icon("lock"))
            : null,
          h("span", { class: "gp-spacer" }),
          menu,
        ),
        h(
          "div",
          { class: "gp-small gp-muted" },
          dir.length === 2 ? `${dir[0]} → ${dir[1]}` : v.方向 ? `${v.方向}(待核对)` : "方向未填",
          v.发生时间 ? h("span", { class: "gp-stamp", title: "发生时间(系统记录)" }, String(v.发生时间)) : null,
        ),
      ),
    );
  }
  if (!refs.length) box.appendChild(emptyNote("没有债务"));
  if (pctx.editable) {
    box.appendChild(
      textBtn("新增一项", (e) => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, target: makeTarget("field", { root, entity, field, meta, value, intent: "add" }) }), {
        iconName: "plus",
        entry: "add",
      }),
    );
  }
  return box;
}

// text_append(衣柜):按"；"与"、"切成显示用条目,不改存储;另有"追加一套"入口(D7 七-乙(一)2)
function wardrobeView(pctx, api, vm, { root, entity, field, meta, value }) {
  const items = String(value ?? "")
    .split(/[；;、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const box = h("div", { class: "gp-col" }, h("div", { class: "gp-wardrobe" }, ...items.map((s) => tag(s))));
  if (pctx.editable) {
    box.appendChild(
      textBtn("追加一套", (e) => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, target: makeTarget("field", { root, entity, field, meta, value, intent: "append" }) }), {
        iconName: "plus",
        entry: "append",
      }),
    );
  }
  return box;
}

// 字段的各个部件(值、时效小字、覆盖层标记、字段级锁、编辑铅笔、复制、历史、旧楼"…"),
// fieldLine(卡片与分节里的一行)与 fieldCell(表格单元格)共用,两种排版的入口因此完全一致
function fieldParts(pctx, api, vm, spec, { inline = false } = {}) {
  const { root, entity = null, field, sub = null, meta = null, value, label = sub || field, parents = [], lockable = true, group = null } = spec;
  const segs = segsOf(root, entity, field, sub);
  const key = encodePathKey(segs);
  const system = panelReadonly(meta);
  const copyable = isSystemField(meta) || spec.copy === true;
  const blank = isBlank(value);
  // 空字段的铅笔即"填写"
  const target = makeTarget("field", { root, group, entity, field, sub, meta, value, intent: blank && !spec.display ? "add" : null });
  let valueNode;
  let stamp = null;
  if (spec.display) valueNode = spec.display;
  else if (blank) valueNode = emptyNote();
  else if (meta?.type === "list_text") valueNode = listTextView(pctx, api, vm, { root, entity, field, meta, value, parents: [key, ...parents], lockable });
  else if (meta?.type === "list_obj") valueNode = debtView(pctx, api, vm, { root, entity, field, meta, value, parents: [key, ...parents], lockable });
  else if (meta?.type === "text_append") valueNode = wardrobeView(pctx, api, vm, { root, entity, field, meta, value });
  else if (meta?.type === "enum") valueNode = enumTag(meta, value);
  else if (meta?.type === "pattern") {
    const parts = typeof value === "string" ? value.split("_to_") : [];
    valueNode = parts.length === 2 ? h("span", {}, `${parts[0]} → ${parts[1]}`) : h("span", {}, fmtValue(value), tag("待核对", "warn"));
  } else {
    const t = textValue(pctx, key, meta, value);
    valueNode = t.node;
    stamp = t.stamp;
  }
  return {
    key,
    label,
    system,
    valueNode,
    stamp,
    mark: overlayMark(pctx, key),
    lock: lockable && !system ? lockBtn(pctx, api, vm, { key, scope: "field", parents, label }) : null,
    edit: system ? null : editBtn(pctx, api, vm, target, blank ? `填写 ${label}` : `编辑 ${label}`, { inline }),
    copy: copyable ? copyBtn(api, fmtValue(value), `复制 ${label}`) : null,
    hist: histBtn(api, key, label),
    old: system ? null : oldMenuBtn(pctx, api, vm, target),
  };
}

// fieldLine(pctx, api, vm, spec) → 一行字段:左是字段名与覆盖层标记,中间是值,右端一簇操作:编辑铅笔在最前,
// 其后是额外按键(spec.actions)、字段级锁、复制、历史与旧楼"…"。编辑在条目原地展开(10/6)。
// spec:{root, entity, field, sub, meta, value, label, parents, lockable, note, group, display, actions, copy}
export function fieldLine(pctx, api, vm, spec) {
  const { field, sub = null, note = null } = spec;
  const p = fieldParts(pctx, api, vm, spec, { inline: true });
  const extra = Array.isArray(spec.actions) ? spec.actions.filter(Boolean) : [];
  return h(
    "div",
    { class: "gp-field", dataset: { gpPath: p.key, gpField: sub ? `${field}.${sub}` : field } },
    h("div", { class: "gp-field-label" }, h("span", { class: "gp-label" }, p.label), p.mark),
    h(
      "div",
      { class: "gp-field-value" },
      p.valueNode,
      p.stamp ? h("span", { class: "gp-stamp", title: "时效" }, `更新于 ${p.stamp}`) : null,
      note ? h("span", { class: "gp-note" }, note) : null,
    ),
    h("div", { class: "gp-field-actions" }, p.edit, ...extra, p.lock, p.copy, p.hist, p.old),
  );
}

// fieldCell(pctx, api, vm, spec) → 表格单元格里的同一字段:值在上,锁、编辑、覆盖层标记、历史与旧楼"…"
// 紧随其后(常显,不做只有悬停才出现的操作)。列头已是字段名,不再重复标签
export function fieldCell(pctx, api, vm, spec) {
  const { field, sub = null } = spec;
  const p = fieldParts(pctx, api, vm, spec);
  return h(
    "div",
    { class: "gp-cell", dataset: { gpPath: p.key, gpField: sub ? `${field}.${sub}` : field } },
    h("div", { class: "gp-cell-value" }, p.valueNode, p.stamp ? h("span", { class: "gp-stamp", title: "时效" }, `更新于 ${p.stamp}`) : null),
    h("span", { class: "gp-cell-actions" }, p.edit, p.lock, p.mark, p.copy, p.hist, p.old),
  );
}

// 未填字段:只在可编辑时列成一排按钮,点按即进入该字段的编辑
export function emptyFieldChips(pctx, api, vm, { root, entity = null, fields, group = null }) {
  if (!pctx.editable || !fields.length) return null;
  return h(
    "div",
    { class: "gp-empty-fields" },
    h("span", {}, "未填:"),
    ...fields.map(({ field, meta, label }) =>
      textBtn(label || field, (e) => editEntry(api, "beginEdit", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, target: makeTarget("field", { root, group, entity, field, meta, value: undefined, intent: "add" }) }), {
        iconName: "plus",
        entry: "add",
        extraData: { gpPath: keyOf(root, entity, field) },
      }),
    ),
  );
}

// 字段表之外的旧字段(下划线键不显示):只读,折叠,附"清理"入口(D7 七 2、七-乙(一)12)
export function oldFieldsBlock(pctx, api, def, obj) {
  if (!isPlainObject(obj)) return null;
  const known = new Set([...Object.keys(def?.fields || {}), ...Object.keys(def?.toleratedMeta || {})]);
  const keys = Object.keys(obj).filter((k) => !k.startsWith("_") && !known.has(k));
  if (!keys.length) return null;
  const rows = keys.map((k) =>
    h("div", { class: "gp-field", dataset: { gpOld: k } }, h("div", { class: "gp-field-label" }, h("span", { class: "gp-label" }, k)), h("div", { class: "gp-field-value" }, fmtValue(obj[k])), h("div", {})),
  );
  const clean =
    pctx.isV7 && pctx.editable
      ? textBtn(
          "清理",
          () => {
            say(api, "在工具页预览清理废弃字段", "info");
            gotoPage(api, "tools");
          },
          { iconName: "broom", entry: "cleanup" },
        )
      : null;
  return detailsBlock(`旧字段(${keys.length})`, [h("div", { class: "gp-hint" }, "字段表之外的键,只读保留,不给模型看"), h("div", { class: "gp-fields" }, ...rows), clean], {
    attrs: { dataset: { gpOldFields: "1" } },
  });
}

// ================================================================== 楼级横幅

// 各页顶部:继承楼横幅(D7 七-乙(二)6)、v6 写入与旧快照标注、旧楼只读提示、过时与错位提示
export function floorBanners(vm, api, pctx) {
  const out = [];
  if (!vm?.own) {
    const n = Number.isInteger(vm?.inheritedFrom) ? vm.inheritedFrom : -1;
    const syncBtn =
      vm?.isLatestAi || vm?.role === "latest_ai_pending"
        ? textBtn("立即同步本楼", () => api?.triggerSync?.(), { iconName: "refresh", entry: "sync" })
        : null;
    if (n >= 0) {
      out.push(
        banner(
          "info",
          [
            icon("history"),
            h("span", {}, `当前状态以 #${n} 为准`),
            textBtn(`到 #${n} 编辑`, () => api?.jumpToFloor?.(n), { iconName: "jump", entry: "goto-base" }),
            syncBtn,
          ],
          { dataset: { gpEntry: "inherit-banner" } },
        ),
      );
    } else {
      out.push(banner("info", [icon("history"), h("span", {}, "本聊天还没有状态快照"), syncBtn], { dataset: { gpEntry: "inherit-banner" } }));
    }
  }
  if (vm?.own && vm?.v6Written) out.push(banner("warn", [icon("warning"), h("span", {}, "本楼曾由 v6 写入:v6 期间的手改不在覆盖层里")]));
  if (vm?.own && vm?.legacy) out.push(banner(null, [icon("clock"), h("span", {}, "本楼为旧快照(没有楼级 id),按自有快照显示")]));
  if (vm?.own && vm?.check?.state === "stale_body") {
    out.push(banner("warn", [icon("warning"), h("span", {}, `本楼正文已改动,快照已过时${vm.check.note ? `(${vm.check.note})` : ""}`)]));
  }
  if (vm?.own && vm?.check?.state === "misaligned") {
    out.push(banner("warn", [icon("warning"), h("span", {}, vm.check.ambiguous ? "快照与回复错位,有歧义,未自动对齐" : "快照与回复错位")]));
  }
  if (pctx.own && pctx.isV7 && !pctx.latest) out.push(h("div", { class: "gp-hint" }, "旧楼只读;字段旁的“…”菜单可带到现在或仅订正本楼"));
  if (!pctx.isV7 && vm?.own) out.push(h("div", { class: "gp-hint" }, "本卡为 v6:面板只显示,升级到 v7 后可编辑"));
  return out;
}
