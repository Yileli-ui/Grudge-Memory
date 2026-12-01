// 面板编辑(D7 十):编辑会话、提交、撤销与重做、带到现在、仅订正本楼、向后传播、带入、恢复淘汰行、新建、
// 改名、删除与锁对话框。面板上的每个操作都编码成变更行(来源 你)或元操作,只经 commit 实例写入(与副模型
// 同一引擎 applyDirect);不调用任何会重绘楼层的酒馆接口。
// 编辑会话:beginEdit 等入口记下 session = {id, hostId, msgId, mode, expect, openedAt, lastActiveAt, pauseReason,
// draft},登记进 listEditSessions()(供 getStatusBusyInfo().editing)并以 "panel_edit:<宿主实例 id>:<会话 id>" 暂停
// 倒计时;closeEditor(session, why) 是唯一出口(提交、取消、点外部、Esc、closeAllPopovers、chat_id_changed、
// destroyAllHosts、master_changed、宿主重建),一律恢复倒计时并注销登记,会话里弹出的确认框、预览框一并关掉。
// 暂停不论倒计时指向哪一楼、此刻有没有倒计时(实现期修订四 3):会话登记为持有者,之后开出的倒计时一启动就暂停;
// 指向本楼的倒计时照样暂停,那时提交会被闸门拒(blocked_countdown),编辑框提示可在状态条上立即更新或跳过本轮。
// 提交被闸门或 Expect 拒绝时保留编辑框与草稿;宿主重建或销毁等非提交、非取消的关闭把草稿存进 sessionStorage,
// 重开同一目标时提示恢复(写入进行中被关掉的,等写入结果出来再定:写成了删草稿,没写成才存)。
// 入口参数约定见 panel_bar.editEntry 上方注释;commit 与 runner 实例一律经页面 api(getCommit)或
// configurePanelEdit 注入的取实例函数拿到。本文件没有顶层副作用。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import { openPopover as realOpenPopover } from "./panel_popover.js";
import * as PD from "./panel_data.js";
import * as C from "./panel_edit_controls.js";
import { COMMIT_LABELS, confirmDialog, ensurePageCss, fmtValue, pathLabel, previewBody } from "./panel_bar.js";
import { pauseCountdown, resumeCountdown, touchCountdownReason } from "../status_countdown.js";
import { reportIncidentMerged, toStatusView } from "../utils.js";
import { META_ROOT, isPlainObject } from "../status_roots.js";
import { decodePathKey, encodePathKey, getAt, itemRefs } from "../v7/paths.js";
import { getFieldMeta, getModuleDef, isSystemField, PSEUDO_PATHS } from "../v7/registry.js";
import { parseTimeline } from "../v7/derive.js";
import { rememberWearEdit, wearText } from "./panel_retag.js";

const TEN_MIN = 10 * 60 * 1000;
const DRAFT_PREFIX = "grudge_panel_draft:";
const DRAFT_TTL_MS = 60 * 60 * 1000;
const NOTICE_MS = 8000;
const USER = C.USER_SOURCE;
const CHAR_GROUPS = C.CHAR_GROUPS;
const SHEET_ROOT = C.SHEET_ROOT;
// 本楼概览的代码硬上限(D1 四 4)
const BRIEF_MAX = PSEUDO_PATHS?.概览?.maxLen ?? 40;

// ------------------------------------------------------------------ 模块级状态与注入

const sessions = new Map();
let seq = 0;
let deps = {};

// configurePanelEdit(d):U12 与单测注入。d 可含 getCommit、getContext、openPopover、toast、sessionStorage、now、
// registerEditing(info)、unregisterEditing(id)、getApiForHost(host)。没给的按页面 api 与全局取
export function configurePanelEdit(d = {}) {
  deps = { ...deps, ...(d && typeof d === "object" ? d : {}) };
  return Object.keys(deps);
}

// 仅供单测:清空会话与注入
export function _resetPanelEditForTests() {
  for (const s of [...sessions.values()]) {
    s.closed = true;
    try {
      resumeCountdown(s.pauseReason);
    } catch (_e) {
      /* 倒计时模块不在 */
    }
  }
  sessions.clear();
  seq = 0;
  deps = {};
}

function now() {
  try {
    return typeof deps.now === "function" ? deps.now() : Date.now();
  } catch (_e) {
    return Date.now();
  }
}

function toIdx(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function weakRef(obj) {
  if (!obj || typeof obj !== "object") return null;
  return typeof globalThis.WeakRef === "function" ? new globalThis.WeakRef(obj) : obj;
}

function stCtx() {
  try {
    if (typeof deps.getContext === "function") return deps.getContext();
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch (_e) {
    return null;
  }
}

// ------------------------------------------------------------------ 环境

// 宿主按键(Ctrl+Z)只传 {host}:按宿主取回页面 api(panel_host.getHostApi),取不到再按注入与全局兜底
async function apiForHost(host) {
  if (!host) return null;
  try {
    if (typeof deps.getApiForHost === "function") return (await deps.getApiForHost(host)) ?? null;
  } catch (_e) {
    /* 注入的取法失败,改用宿主模块 */
  }
  try {
    const m = await import("./panel_host.js");
    return typeof m.getHostApi === "function" ? m.getHostApi(host) ?? null : null;
  } catch (_e) {
    return null;
  }
}

async function resolveEnv(args = {}) {
  let api = args.api ?? null;
  if (!api && args.host) api = await apiForHost(args.host);
  return makeEnv(api, args);
}

// 入口的运行环境:聊天、聊天 id、清洗口径、面板设置、commit 实例、浮层与提示。优先页面 api,其次注入,最后全局
function makeEnv(api, args = {}) {
  const host = args.host ?? api?.host ?? null;
  const hostId = String(args.hostId ?? api?.hostId ?? (host ? "host" : "dlg"));
  const env = {
    api,
    host,
    hostId,
    chat() {
      try {
        const c = api?.chat;
        if (Array.isArray(c)) return c;
      } catch (_e) {
        /* 走注入 */
      }
      const ctx = stCtx();
      return Array.isArray(ctx?.chat) ? ctx.chat : [];
    },
    chatId() {
      try {
        if (api && api.chatId !== undefined) return api.chatId ?? null;
      } catch (_e) {
        /* 走注入 */
      }
      const ctx = stCtx();
      return ctx?.chatId ?? null;
    },
    bodyOf: (() => {
      try {
        return typeof api?.bodyOf === "function" ? api.bodyOf : undefined;
      } catch (_e) {
        return undefined;
      }
    })(),
    settings() {
      try {
        return api?.settings ?? {};
      } catch (_e) {
        return {};
      }
    },
    async getCommit() {
      try {
        if (typeof api?.getCommit === "function") {
          const c = await api.getCommit();
          if (c) return c;
        }
        if (typeof deps.getCommit === "function") return (await deps.getCommit()) ?? null;
      } catch (_e) {
        /* 取不到按未就位处理 */
      }
      return null;
    },
    openPopover(opts) {
      const fn = typeof api?.openPopover === "function" ? api.openPopover : typeof deps.openPopover === "function" ? deps.openPopover : realOpenPopover;
      return fn(opts);
    },
    toast(msg, level = "info") {
      try {
        if (typeof api?.toast === "function") return api.toast(String(msg), level);
        if (typeof deps.toast === "function") return deps.toast(String(msg), level);
        const t = globalThis.toastr;
        const fn = t && typeof t[level] === "function" ? t[level] : t?.info;
        if (typeof fn === "function") fn.call(t, String(msg), "记恶");
      } catch (_e) {
        /* 提示失败不影响操作 */
      }
      return undefined;
    },
    isV7() {
      try {
        return api ? api.isV7 !== false : true;
      } catch (_e) {
        return true;
      }
    },
  };
  // confirmDialog 等 panel_bar 小件经 api.openPopover 开浮层:给它一个只带浮层与提示的壳
  env.uiApi = { openPopover: (o) => env.openPopover(o), toast: (m, l) => env.toast(m, l) };
  return env;
}

function safeReadSlot(env, chat, idx) {
  if (!Number.isInteger(idx)) return null;
  try {
    return PD.readSlot(chat, idx, { bodyOf: env.bodyOf, lineage: false });
  } catch (_e) {
    return null;
  }
}

// 打开时的 Expect(D0 七 一 5):页面渲染时记下的优先(用户看到的正是那一份);没有时按楼号现取
function expectNow(env, chat, idx, mode) {
  const msg = chat[idx];
  if (!msg) return { chatId: env.chatId(), mode };
  const slot = safeReadSlot(env, chat, idx);
  const sw = PD.currentSwipeId(msg);
  let rawHash = null;
  try {
    rawHash = PD.rawBodyHash(msg.mes);
  } catch (_e) {
    rawHash = null;
  }
  const data = slot?.entry?.grudge_data ?? PD.varsAt(msg, sw)?.grudge_data ?? null;
  return {
    chatId: env.chatId(),
    msgRef: weakRef(msg),
    swipeId: sw,
    rawHash,
    slotRef: data,
    floorUid: slot?.cls?.uid ?? null,
    rev: data?.[META_ROOT]?.rev ?? null,
    mode,
  };
}

// 目标楼读数:业务视图、元数据、Expect、轮次
function floorCtx(env, args, idx, mode) {
  const chat = env.chat();
  let data = null;
  if (args?.vm?.own && isPlainObject(args.vm.data) && (args.vm.idx === undefined || args.vm.idx === idx)) data = args.vm.data;
  if (!data) {
    const slot = safeReadSlot(env, chat, idx);
    data = slot?.own ? slot.data : null;
  }
  const view = args?.vm?.own && isPlainObject(args.vm.view) && (args.vm.idx === undefined || args.vm.idx === idx) ? args.vm.view : data ? toStatusView(data) : {};
  const meta = isPlainObject(data?.[META_ROOT]) ? data[META_ROOT] : null;
  const expect = isPlainObject(args?.expect) ? { ...args.expect } : expectNow(env, chat, idx, mode);
  let round = null;
  if (Number.isFinite(args?.round)) round = args.round;
  else if (Number.isFinite(args?.vm?.round)) round = args.vm.round;
  else if (Number.isFinite(meta?.round)) round = meta.round;
  return { chat, data, view, meta, expect, round, locks: isPlainObject(meta?.locks) ? meta.locks : {} };
}

function readUserNames() {
  const out = new Set(["_user"]);
  try {
    const ctx = stCtx();
    for (const n of [ctx?.name1, ctx?.userName, ctx?.powerUserSettings?.persona_name]) {
      if (typeof n === "string" && n.trim()) out.add(n.trim());
    }
  } catch (_e) {
    /* 取不到只用 _user */
  }
  return [...out];
}

// v6 卡上面板只读(方案四(四)6:v6 引擎不认锁)
function guardV7(env) {
  if (env.isV7()) return true;
  env.toast("本卡为 v6:面板只显示,升级到 v7 后可编辑", "info");
  return false;
}

// ------------------------------------------------------------------ 提示文字

export function reasonText(res) {
  if (!res) return "提交接口尚未就位,没有写入";
  const base = res.reason || COMMIT_LABELS[res.code] || "没有写入";
  if (res.code === "not_latest" && !String(base).includes("带到现在")) return `${base},可改用带到现在`;
  return base;
}

// 写入成功时,这一批里被引擎丢下的"你"的改动(非策略类;受保护删除另有确认流程,不算):
// 其余改动已经写入,编辑框随之收尾,这几处要明说没有生效,不能只报"已写入"
export function lostUserDrops(res) {
  return (Array.isArray(res?.dropped) ? res.dropped : []).filter(
    (d) => d && d.source === USER && d.policy !== true && d.counted !== false && d.code !== "needs_confirm",
  );
}

function dropLines(list, max = 4) {
  const lines = list.slice(0, max).map((d) => `${d.path ? pathLabel(d.path) : "(路径不明)"}:${PD.dropLabel(d.code)}`);
  if (list.length > max) lines.push(`等共 ${list.length} 处`);
  return lines;
}

// 写入结果的提示文字与级别:部分改动被丢下(或超长被截断)时为 warning 并列出路径与原因
export function resultNotice(res, okText = null) {
  if (!res) return null;
  if (res.ok && res.code !== "unchanged") {
    const base = okText || res.reason || COMMIT_LABELS.ok;
    const lost = lostUserDrops(res);
    const gone = lost.filter((d) => d.code !== "too_long");
    const cut = lost.filter((d) => d.code === "too_long");
    const parts = [base];
    if (gone.length) parts.push(`以下改动没有生效:${dropLines(gone).join(";")}`);
    if (cut.length) parts.push(dropLines(cut).join(";"));
    const warn = gone.length || cut.length || res.code === "save_unconfirmed";
    return { text: parts.join(";"), level: warn ? "warning" : "success" };
  }
  if (res.code === "unchanged") return { text: res.reason || COMMIT_LABELS.unchanged, level: "info" };
  return { text: reasonText(res), level: "warning" };
}

function sayResult(env, res, okText = null) {
  const n = resultNotice(res, okText);
  if (n) env.toast(n.text, n.level);
}

function reportThrown(env, stage, err) {
  console.error(`[记恶面板] ${stage} 出错`, err);
  try {
    reportIncidentMerged("panel_commit", `${env?.chatId?.() ?? ""}|${stage}`, TEN_MIN, "panel_commit_exception", String(err?.stack || err).slice(0, 2000), { stage });
  } catch (_e) {
    /* 上报失败不影响界面 */
  }
}

// ------------------------------------------------------------------ 会话

function sessionInfo(s) {
  return { sessionId: s.id, hostId: s.hostId, msgId: s.msgId, mode: s.mode, openedAt: s.openedAt };
}

// listEditSessions() → [{sessionId, hostId, msgId, mode, openedAt}](getStatusBusyInfo().editing 的来源)
export function listEditSessions() {
  return [...sessions.values()].filter((s) => !s.closed).map(sessionInfo);
}

export function getEditSession(id) {
  const s = sessions.get(id);
  return s && !s.closed ? s : null;
}

// 编辑期间以本会话的原因暂停倒计时(D7 九、实现期修订四 3):会话一创建就无条件暂停(登记为持有者,此刻没有
// 倒计时的,之后开出的倒计时一启动就暂停,那次抽取读到的是编辑后的底座);编辑框有输入即续期,闲置 2 分钟
// 由倒计时控制器自动恢复,再输入会重新暂停
function holdCountdown(s) {
  if (!s || s.closed) return;
  try {
    if (!touchCountdownReason(s.pauseReason)) pauseCountdown(s.pauseReason);
  } catch (_e) {
    /* 倒计时模块不在 */
  }
}

function openSession(env, { msgId, mode, expect, kind, targetKey }) {
  // 同一宿主上遗留的会话先收尾(浮层是模态的,正常情况下不会两个同时开)
  for (const s of [...sessions.values()]) if (!s.closed && s.hostId === env.hostId) closeEditor(s, "replaced");
  const id = `s${++seq}`;
  const t = now();
  const s = {
    id,
    hostId: env.hostId,
    msgId,
    mode,
    expect,
    kind,
    targetKey: targetKey ?? kind,
    openedAt: t,
    lastActiveAt: t,
    pauseReason: `panel_edit:${env.hostId}:${id}`,
    draft: null,
    closed: false,
    closeWhy: null,
    chatId: env.chatId(),
    floorKey: expect?.floorUid || `#${msgId}`,
    env,
    api: env.api,
    host: env.host,
    pop: null,
    extraPops: [],
    form: null,
    control: null,
    busy: false,
    written: false,
    draftAfterWrite: false,
  };
  sessions.set(id, s);
  holdCountdown(s);
  try {
    env.api?.setEditing?.(s);
  } catch (_e) {
    /* 宿主登记失败不影响编辑 */
  }
  try {
    deps.registerEditing?.(sessionInfo(s));
  } catch (_e) {
    /* 外部登记失败不影响编辑 */
  }
  return s;
}

// 编辑框有输入:续期倒计时暂停(闲置 2 分钟自动恢复后再输入会重新暂停)
function markActive(s) {
  if (!s || s.closed) return;
  s.lastActiveAt = now();
  holdCountdown(s);
}

// closeEditor(session, why):唯一出口。幂等;恢复倒计时、注销登记、关浮层(含会话里弹出的确认框与预览框);
// 提交与取消之外的关闭保存草稿。写入进行中被关掉时(点保存后按了 Esc)先不存:写成了草稿作废,没写成才存
export function closeEditor(session, why = "close") {
  if (!session || typeof session !== "object") return false;
  const s = sessions.get(session.id) ?? session;
  if (s.closed) return false;
  s.closed = true;
  s.closeWhy = why;
  sessions.delete(s.id);
  if (why === "commit" || why === "cancel") dropDraft(s);
  else if (s.busy) s.draftAfterWrite = true;
  else if (s.form?.dirty?.()) saveDraft(s);
  try {
    resumeCountdown(s.pauseReason);
  } catch (_e) {
    /* 倒计时模块不在 */
  }
  try {
    if (s.api?.getEditing?.() === s) s.api.setEditing(null);
  } catch (_e) {
    /* 宿主已销毁 */
  }
  try {
    deps.unregisterEditing?.(s.id);
  } catch (_e) {
    /* 外部登记失败不影响收尾 */
  }
  const pops = [s.pop, ...(s.extraPops || [])].filter(Boolean);
  s.pop = null;
  s.extraPops = [];
  for (const p of pops) {
    try {
      p.close?.(why);
    } catch (_e) {
      /* 浮层已关 */
    }
  }
  return true;
}

// closeAllEditors(why):宿主 destroyAllHosts、切聊天、总开关关闭时调用
export function closeAllEditors(why = "close_all") {
  let n = 0;
  for (const s of [...sessions.values()]) if (closeEditor(s, why)) n++;
  return n;
}

// 面板之外的编辑框(设置页 YAML 编辑器、楼层管理器,D5 四 W6、W7)按同一规则登记会话:暂停倒计时、进
// listEditSessions;调用方在编辑框有输入时 touchEditSession(session),确认、取消、页签重建、切聊天时
// closeEditor(session, why) 收尾。返回会话对象。
// 同一 hostId 上再开会话会先收尾旧的(旧编辑框没收尾时的兜底):缺省 hostId 按编辑框种类分开("settings:<kind>"),
// YAML 编辑器与楼层管理器同时开着互不影响;同一种编辑框要同时开多个时由调用方各给一个 hostId
export function openEditSession({ hostId = null, msgId = null, mode = "latest", expect = null, kind = "yaml", api = null } = {}) {
  const env = makeEnv(api, { hostId: hostId ?? `settings:${kind}` });
  const idx = toIdx(msgId);
  return openSession(env, { msgId: idx, mode: mode === "old" ? "old" : "latest", expect, kind, targetKey: kind });
}

export function touchEditSession(session) {
  const s = session && sessions.get(session.id);
  if (s) markActive(s);
  return !!s;
}

// ------------------------------------------------------------------ 草稿(sessionStorage,读写包 try/catch)

function storage() {
  try {
    if (deps.sessionStorage) return deps.sessionStorage;
    return globalThis.sessionStorage ?? null;
  } catch (_e) {
    return null;
  }
}

function draftKey(s) {
  return `${DRAFT_PREFIX}${s.chatId ?? ""}|${s.floorKey}|${s.targetKey}`;
}

function saveDraft(s) {
  const st = storage();
  if (!st || !s.form) return;
  try {
    st.setItem(draftKey(s), JSON.stringify({ at: now(), snap: s.form.snapshot() }));
  } catch (_e) {
    /* 存不下就算了 */
  }
}

function loadDraft(s) {
  const st = storage();
  if (!st) return null;
  try {
    const raw = st.getItem(draftKey(s));
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || typeof d !== "object" || !d.snap || now() - Number(d.at) > DRAFT_TTL_MS) {
      st.removeItem(draftKey(s));
      return null;
    }
    return d;
  } catch (_e) {
    return null;
  }
}

function dropDraft(s) {
  try {
    storage()?.removeItem(draftKey(s));
  } catch (_e) {
    /* 读写失败不影响收尾 */
  }
}

// ------------------------------------------------------------------ 小件

function button(text, onClick, { iconName = null, tone = null, primary = false, entry = null, disabled = false } = {}) {
  return h(
    "button",
    {
      class: ["gp-btn", primary ? "gp-btn-primary" : null, tone === "danger" ? "gp-btn-danger" : null],
      type: "button",
      disabled: disabled || null,
      dataset: { gpEntry: entry || undefined },
      onclick: (e) => onClick?.(e),
    },
    iconName ? icon(iconName) : null,
    text,
  );
}

function tagEl(text, tone = null) {
  return h("span", { class: "gp-tag", dataset: { tone: tone || undefined } }, text);
}

// 二次确认框(panel_bar.confirmDialog)。给了会话就把确认框登记进 s.extraPops:会话收尾(宿主重建、切聊天、
// 对话框关闭)时确认框一并关掉、按"取消"兑现;确认之后会话已收尾的一律当作取消,不再写入
async function confirmBox(env, opts, s = null) {
  if (!s) return confirmDialog(env.uiApi, opts);
  if (s.closed) return false;
  const ui = {
    ...env.uiApi,
    openPopover: (o) => {
      const p = env.openPopover(o);
      if (p) (s.extraPops ||= []).push(p);
      return p;
    },
  };
  const ok = await confirmDialog(ui, opts);
  return ok === true && !s.closed;
}

function titleOf(mode, what) {
  return `${mode === "old" ? "仅订正本楼:" : ""}${what}`;
}

// ------------------------------------------------------------------ 通用编辑框

// openEditor(env, spec):spec = {msgId, mode, expect, kind, targetKey, title, iconName, anchor, drawer,
// build(form, session) → control, submit(session) → Promise<CommitResult|null>, saveText}
function openEditor(env, spec) {
  ensurePageCss();
  C.ensureEditCss();
  const s = openSession(env, { msgId: spec.msgId, mode: spec.mode, expect: spec.expect, kind: spec.kind, targetKey: spec.targetKey });
  const form = C.createForm();
  s.form = form;
  let ctl;
  try {
    ctl = spec.build(form, s);
  } catch (err) {
    reportThrown(env, "editor_build", err);
    closeEditor(s, "error");
    env.toast("编辑框构建出错,详情已记入事故日志", "error");
    return null;
  }
  s.control = ctl;
  s.submit = spec.submit;
  form.onChange(() => markActive(s));
  const errorsEl = h("div", { class: "gp-error-text", role: "alert", dataset: { gpEditErrors: "1" } });
  const statusEl = h("div", { class: "gp-hint", role: "status", dataset: { gpEditStatus: "1" } });
  const gateEl = h("div", { class: "gp-hint", dataset: { gpEditGate: "1" } });
  s.ui = { errorsEl, statusEl, gateEl, saveBtn: null };
  const draft = loadDraft(s);
  let draftBar = null;
  if (draft) {
    draftBar = h(
      "div",
      { class: "gp-banner", dataset: { tone: "info", gpEntry: "draft-banner" } },
      icon("history"),
      h("span", {}, "上次有未提交的草稿"),
      button(
        "恢复草稿",
        () => {
          form.restore(draft.snap);
          form.touch();
          dropDraft(s);
          draftBar?.parentNode?.removeChild?.(draftBar);
          statusEl.textContent = "已恢复草稿";
        },
        { entry: "draft-restore", iconName: "undo" },
      ),
    );
  }
  const saveBtn = button(spec.saveText || "保存", () => commitSession(s), { iconName: "save", primary: true, entry: "edit-save" });
  s.ui.saveBtn = saveBtn;
  let pop = null;
  // 原地编辑(10/6):编辑框嵌在条目的值位置,不弹窗;回车保存(单行类控件)、Esc 取消
  const slot = spec.inlineSlot && spec.inlineSlot.isConnected !== false ? spec.inlineSlot : null;
  if (slot) {
    pop = mountInline(slot, s, ctl, spec, [draftBar, gateEl, ctl.el, errorsEl, statusEl], saveBtn);
    s.pop = pop;
    gateHint(s).catch(() => {});
    try {
      ctl.focus?.();
    } catch (_e) {
      /* 无法聚焦 */
    }
    return s;
  }
  try {
    pop = env.openPopover({
      anchor: spec.anchor ?? null,
      kind: spec.drawer === false ? "dialog" : "drawer",
      label: spec.title,
      build: ({ close }) =>
        h(
          "div",
          {
            class: "gp-col",
            dataset: { gpEditor: spec.kind, gpSession: s.id },
            onkeydown: (e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing) {
                e.preventDefault?.();
                commitSession(s);
              }
            },
          },
          h("div", { class: "gp-pop-head" }, icon(spec.iconName || "edit"), h("span", {}, spec.title), spec.mode === "old" ? tagEl("仅订正本楼", "warn") : null),
          h("div", { class: "gp-pop-body" }, draftBar, gateEl, ctl.el, errorsEl, statusEl),
          h("div", { class: "gp-pop-foot" }, button("取消", () => close("cancel"), { entry: "edit-cancel" }), saveBtn),
        ),
      onClose: (why) => closeEditor(s, why || "popover"),
    });
  } catch (err) {
    reportThrown(env, "editor_open", err);
    closeEditor(s, "error");
    env.toast("编辑框打开失败,详情已记入事故日志", "error");
    return null;
  }
  s.pop = pop;
  // 打开时先查一次闸门:会被拒时提前提示(照样可以编辑,草稿保留)
  gateHint(s).catch(() => {});
  try {
    ctl.focus?.();
  } catch (_e) {
    /* 无法聚焦 */
  }
  return s;
}

// 单行类控件:回车即保存,Shift+回车换行;其余控件(列表、债务、衣柜、在场)Ctrl+回车保存
const ENTER_SAVE_KINDS = new Set(["text", "number_or_text", "time", "enum", "pattern", "open_text"]);

// 把编辑框挂在条目的值位置;返回与浮层同形的 {close, isOpen},closeEditor 经它恢复原来的值显示
function mountInline(slot, s, ctl, spec, parts, saveBtn) {
  const row = slot.closest?.(".gp-field") ?? null;
  const saved = Array.from(slot.childNodes || []);
  let open = true;
  const close = (why = "cancel") => {
    if (!open) return;
    open = false;
    try {
      slot.replaceChildren(...saved);
    } catch (_e) {
      /* 宿主已重建 */
    }
    row?.classList?.remove?.("gp-editing");
    closeEditor(s, why);
  };
  const enterSaves = ENTER_SAVE_KINDS.has(ctl?.kind);
  const box = h(
    "div",
    {
      class: "gp-inline-edit",
      dataset: { gpEditor: spec.kind, gpSession: s.id, gpInline: "1" },
      onkeydown: (e) => {
        if (e.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault?.();
          e.stopPropagation?.();
          close("cancel");
          return;
        }
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey || (enterSaves && !e.shiftKey))) {
          e.preventDefault?.();
          commitSession(s);
        }
      },
    },
    ...parts,
    h(
      "div",
      { class: "gp-inline-foot" },
      h("span", { class: "gp-hint" }, enterSaves ? "回车保存 · Shift+回车换行 · Esc 取消" : "Ctrl+回车保存 · Esc 取消"),
      h("span", { class: "gp-spacer" }),
      button("取消", () => close("cancel"), { entry: "edit-cancel" }),
      saveBtn,
    ),
  );
  slot.replaceChildren(box);
  row?.classList?.add?.("gp-editing");
  return { id: `inline-${s.id}`, kind: "inline", el: box, close, isOpen: () => open };
}

async function gateHint(s) {
  const commit = await s.env.getCommit();
  if (s.closed || !commit || typeof commit.isFloorWriteBlocked !== "function" || !Number.isInteger(s.msgId)) return;
  let g = null;
  try {
    g = commit.isFloorWriteBlocked(s.msgId, { mode: s.mode });
  } catch (_e) {
    g = null;
  }
  if (g?.blocked && s.ui?.gateEl) {
    // 倒计时指向本楼时编辑期间倒计时是暂停的,不会自己走完:告诉用户可以在状态条上先处理
    const tail = g.code === "blocked_countdown" ? ";编辑期间倒计时已暂停,可在状态条上立即更新或跳过本轮" : "";
    s.ui.gateEl.textContent = `${g.reason || COMMIT_LABELS[g.code] || "暂不能写入"}:现在提交会被拒绝,编辑框与草稿会保留${tail}`;
  }
}

function showErrors(s, list) {
  if (!s.ui) return;
  s.ui.errorsEl.textContent = (list || []).filter(Boolean).join(";");
  s.ui.statusEl.textContent = "";
}

function showStatus(s, text) {
  if (!s.ui) return;
  s.ui.errorsEl.textContent = "";
  s.ui.statusEl.textContent = text || "";
}

// commitSession(session):提交编辑会话(保存按钮、Ctrl+Enter)
export async function commitSession(session) {
  const s = session && sessions.get(session.id);
  if (!s || s.closed || s.busy || typeof s.submit !== "function") return null;
  s.busy = true;
  if (s.ui?.saveBtn) s.ui.saveBtn.disabled = true;
  try {
    return await s.submit(s);
  } catch (err) {
    reportThrown(s.env, "commit_session", err);
    showErrors(s, ["写入出错,详情已记入事故日志;编辑框内容保留"]);
    return null;
  } finally {
    s.busy = false;
    if (s.ui?.saveBtn) s.ui.saveBtn.disabled = false;
    // 写入进行中编辑框被关掉:写成了草稿已在 finishWrite 作废;没写成(被拒、出错、根本没发出)才存草稿
    if (s.draftAfterWrite) {
      s.draftAfterWrite = false;
      if (!s.written && s.form?.dirty?.()) saveDraft(s);
    }
  }
}

// 控件结果 → 二次确认 → 自动锁 → 写入
async function submitControl(s, { extraMetaOps = [] } = {}) {
  const r = s.control.collect();
  if (r.errors.length) {
    showErrors(s, r.errors);
    return null;
  }
  if (!r.ops.length && !extraMetaOps.length) {
    showErrors(s, [r.hint || "没有改动"]);
    return null;
  }
  if (r.confirms.length) {
    const danger = r.confirms.some((c) => c.code === "protected_delete" || c.code === "purge");
    const go = await confirmBox(
      s.env,
      {
        title: danger ? "受保护的删除" : "确认改写",
        hint: "确认后写入,可撤销",
        lines: r.confirms.map((c) => c.text),
        confirmText: "确认写入",
        tone: danger ? "danger" : null,
        entry: "edit-confirm",
      },
      s,
    );
    if (!go) {
      showStatus(s, "没有写入,编辑框内容保留");
      return null;
    }
  }
  const ops = C.applyConfirmations(r);
  const metaOps = [...extraMetaOps];
  // 新建角色、新建行里表单缺省填上的值(在场、存续、普通)不自动锁
  if (s.mode === "latest" && s.env.settings()?.auto_lock_on_edit === true) {
    metaOps.push(...C.autoLockMetaOps(ops, { locks: s.locks || {}, skipDefaults: s.kind === "new_entity" || s.kind === "new_row" }));
  }
  return writeOps(s, ops, metaOps);
}

// 写入:最新状态楼走 commitFloorOps(mode latest),旧楼走 correctOldFloor(mode old)
async function writeOps(s, ops, metaOps, { retried = false } = {}) {
  const commit = await s.env.getCommit();
  if (!commit) {
    showErrors(s, ["提交接口尚未就位,没有写入;编辑框内容保留"]);
    return null;
  }
  if (s.closed) return null;
  const res =
    s.mode === "old"
      ? await commit.correctOldFloor({ msgId: s.msgId, ops, metaOps, expect: s.expect })
      : await commit.commitFloorOps({ msgId: s.msgId, mode: "latest", ops, metaOps, source: USER, purpose: "user", expect: s.expect });
  if (res?.code === "needs_confirm" && !retried) {
    const paths = (res.dropped || []).filter((d) => d?.code === "needs_confirm").map((d) => d.path);
    const go = await confirmBox(
      s.env,
      {
        title: "受保护的删除",
        hint: "这些删除受保护,确认后写入,可撤销",
        lines: paths.length ? paths.map((p) => pathLabel(p)) : ["本次改动包含受保护的删除"],
        confirmText: "确认删除",
        tone: "danger",
        entry: "edit-needs-confirm",
      },
      s,
    );
    if (!go) {
      showStatus(s, "没有写入,编辑框内容保留");
      return res;
    }
    const want = new Set(paths);
    const hit = ops.some((op) => op.kind === "del" && want.has(encodePathKey(op.segs, op.item ?? null)));
    const flagged = ops.map((op) =>
      op.kind === "del" && (!hit || want.has(encodePathKey(op.segs, op.item ?? null))) ? { ...op, flags: { ...(op.flags || {}), confirmedProtected: true } } : op,
    );
    return writeOps(s, flagged, metaOps, { retried: true });
  }
  return finishWrite(s, res);
}

// 写入结果:成功收尾;被闸门、Expect 或引擎拒绝时保留编辑框与草稿,显示原因。
// 写成了草稿一律作废(写入进行中编辑框已被关掉的也一样,否则重开时会提示恢复一份其实已写入的草稿)
function finishWrite(s, res) {
  if (!res) {
    showErrors(s, ["没有写入;编辑框内容保留"]);
    return res;
  }
  if (res.ok) {
    s.written = true;
    dropDraft(s);
    closeEditor(s, "commit");
    sayResult(s.env, res);
    return res;
  }
  showErrors(s, [`${reasonText(res)};编辑框内容保留`]);
  return res;
}

// 快速操作(确认框后直接写):登记会话暂停倒计时,写完即收尾。fn 里弹的确认框经 confirmBox(…, s) 登记在
// 会话上,会话被收尾时随之关闭;fn 在确认之后查 s.closed,会话已收尾就不写
async function quickSession(env, { msgId, mode, expect, kind }, fn) {
  const s = openSession(env, { msgId, mode, expect, kind, targetKey: kind });
  try {
    const out = await fn(s);
    closeEditor(s, out?.ok ? "commit" : "cancel");
    return out;
  } catch (err) {
    closeEditor(s, "error");
    reportThrown(env, kind, err);
    env.toast("操作出错,详情已记入事故日志", "error");
    return null;
  }
}

async function quickWrite(s, ops, metaOps = []) {
  if (s.closed) return null;
  const commit = await s.env.getCommit();
  if (!commit) {
    s.env.toast("提交接口尚未就位,没有写入", "warning");
    return null;
  }
  if (s.closed) return null;
  let res =
    s.mode === "old"
      ? await commit.correctOldFloor({ msgId: s.msgId, ops, metaOps, expect: s.expect })
      : await commit.commitFloorOps({ msgId: s.msgId, mode: "latest", ops, metaOps, source: USER, purpose: "user", expect: s.expect });
  if (res?.code === "needs_confirm") {
    const go = await confirmBox(
      s.env,
      {
        title: "受保护的删除",
        lines: (res.dropped || []).filter((d) => d?.code === "needs_confirm").map((d) => pathLabel(d.path)),
        confirmText: "确认删除",
        tone: "danger",
        entry: "quick-needs-confirm",
      },
      s,
    );
    if (!go) return res;
    const flagged = ops.map((op) => (op.kind === "del" ? { ...op, flags: { ...(op.flags || {}), confirmedProtected: true } } : op));
    res =
      s.mode === "old"
        ? await commit.correctOldFloor({ msgId: s.msgId, ops: flagged, metaOps, expect: s.expect })
        : await commit.commitFloorOps({ msgId: s.msgId, mode: "latest", ops: flagged, metaOps, source: USER, purpose: "user", expect: s.expect });
  }
  sayResult(s.env, res);
  return res;
}

// ------------------------------------------------------------------ 目标解析

function segsOfTarget(t) {
  return [t.root, t.entity, t.field, t.sub].filter((x) => x !== null && x !== undefined && x !== "");
}

function metaOfTarget(t) {
  if (t?.meta) return t.meta;
  if (!t?.root || !t?.field) return null;
  return getFieldMeta(t.root, null, t.field, t.sub ?? null);
}

function targetKeyOf(kind, t) {
  if (t?.pathKey) return `${kind}:${t.pathKey}`;
  return `${kind}:${segsOfTarget(t || {}).join(".")}`;
}

// 正文时间轴的时刻(公历卡才有,D7 七-乙(一)8 的"用正文时间轴时刻"按钮)
async function timelineTimeOf(chat, idx) {
  try {
    return parseTimeline(String(chat?.[idx]?.mes ?? ""))?.time ?? null;
  } catch (_e) {
    return null;
  }
}

// ------------------------------------------------------------------ 入口:编辑

// beginEdit({api, host, hostId, vm, msgId, mode, anchor, expect, target})
export async function beginEdit(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  if (idx === null) return null;
  const mode = args.mode === "old" ? "old" : "latest";
  const t = args.target || {};
  const ctx = floorCtx(env, args, idx, mode);
  switch (t.kind) {
    case "brief":
      return openBriefEditor(env, args, ctx, idx, mode, t);
    case "item":
      if (t.intent === "delete") return deleteItemFlow(env, args, ctx, idx, mode, t);
      return openFieldEditor(env, args, ctx, idx, mode, t);
    case "field":
      return openFieldEditor(env, args, ctx, idx, mode, t);
    case "entity":
      if (t.root === SHEET_ROOT) return openSheetEditor(env, args, ctx, idx, mode, t);
      if (CHAR_GROUPS.includes(t.root)) return openEntityEditor(env, args, ctx, idx, mode, t);
      if (!t.root && t.intent === "add") return newEntityDialog({ ...args, mode });
      break;
    case "row":
      if (!t.entity && t.intent === "add") return newRowDialog({ ...args, mode, module: t.root });
      return openRowEditor(env, args, ctx, idx, mode, t);
    default:
      break;
  }
  env.toast("这个位置没有可编辑的内容", "info");
  return null;
}

async function openFieldEditor(env, args, ctx, idx, mode, t) {
  const meta = metaOfTarget(t);
  const listSegs = [t.root, t.entity, t.field].filter((x) => x !== null && x !== undefined && x !== "");
  const listValue = getAt(ctx.view, listSegs).value;
  const isItem = t.kind === "item" && !!t.item;
  const value = isItem ? listValue : t.value !== undefined ? t.value : getAt(ctx.view, segsOfTarget(t)).value;
  const timelineTime = t.root === "世界" && t.field === "时间" ? await timelineTimeOf(ctx.chat, idx) : null;
  const what = t.pathKey ? pathLabel(t.pathKey) : segsOfTarget(t).join(" › ");
  const verb = isItem ? "编辑一项" : t.intent === "add" ? (meta?.type === "list_text" || meta?.type === "list_obj" ? "新增一项" : "填写") : t.intent === "append" ? "追加一套" : "编辑";
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "field",
    targetKey: targetKeyOf(`field:${t.intent || ""}`, t),
    title: titleOf(mode, `${verb}:${what}`),
    anchor: args.anchor,
    // 条目上的铅笔(args.inline)在原地展开;列表的单项编辑仍弹出
    inlineSlot: args.inline && !isItem ? args.anchor?.closest?.(".gp-field")?.querySelector?.(".gp-field-value") ?? null : null,
    build: (form) =>
      C.buildFieldControl({
        root: t.root,
        entity: t.entity ?? null,
        field: t.field,
        sub: t.sub ?? null,
        meta,
        value,
        list: listValue,
        item: isItem ? t.item : null,
        intent: t.intent ?? null,
        form,
        key: "v",
        timelineTime,
        entityName: t.entity ?? null,
      }),
    submit: async (sess) => {
      const res = await submitControl(sess);
      // 改了女性角色的穿着:记下改之前的中文,服饰tag 一行的"按穿着改"拿它当原值(10/6)
      if (res?.ok && mode === "latest" && t.root === "女性角色" && t.field === "穿着" && !t.sub) {
        rememberWearEdit(env.chatId?.() ?? null, idx, t.root, t.entity, wearText(value));
        env.toast("穿着已改;服饰tag 那一行右侧的「按穿着改」可以按新穿着改英文标签", "info");
      }
      return res;
    },
  });
  if (s) s.locks = ctx.locks;
  return s;
}

async function openEntityEditor(env, args, ctx, idx, mode, t) {
  const entry = isPlainObject(t.value) ? t.value : getAt(ctx.view, [t.root, t.entity]).value;
  if (!isPlainObject(entry)) {
    env.toast("找不到这个角色,请刷新后重试", "warning");
    return null;
  }
  const timelineTime = await timelineTimeOf(ctx.chat, idx);
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "entity",
    targetKey: targetKeyOf("entity", { pathKey: encodePathKey([t.root, t.entity]) }),
    title: titleOf(mode, `编辑 ${t.entity}`),
    anchor: args.anchor,
    build: (form) => C.buildEntityEditor({ group: t.root, name: t.entity, entry, form, timelineTime, nsfwCollapsed: env.settings()?.nsfw_collapsed !== false }),
    submit: (sess) => submitControl(sess),
  });
  if (s) s.locks = ctx.locks;
  return s;
}

async function openRowEditor(env, args, ctx, idx, mode, t) {
  const row = isPlainObject(t.value) ? t.value : getAt(ctx.view, [t.root, t.entity]).value;
  if (!isPlainObject(row)) {
    env.toast("找不到这一行,请刷新后重试", "warning");
    return null;
  }
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "row",
    targetKey: targetKeyOf("row", { pathKey: encodePathKey([t.root, t.entity]) }),
    title: titleOf(mode, `编辑 ${t.root} › ${t.entity}`),
    anchor: args.anchor,
    build: (form) => C.buildRowEditor({ module: t.root, key: t.entity, row, form }),
    submit: (sess) => submitControl(sess),
  });
  if (s) s.locks = ctx.locks;
  return s;
}

async function openSheetEditor(env, args, ctx, idx, mode, t) {
  const sheet = isPlainObject(t.value) ? t.value : getAt(ctx.view, [SHEET_ROOT, t.entity]).value;
  const intent = t.intent === "add" ? "add" : "edit";
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "sheet",
    targetKey: targetKeyOf(`sheet:${intent}`, { pathKey: encodePathKey([SHEET_ROOT, t.entity]) }),
    title: titleOf(mode, intent === "add" ? `新增标签:${t.entity} 的档案` : `编辑 ${t.entity} 的档案`),
    anchor: args.anchor,
    build: (form) => C.buildSheetEditor({ name: t.entity, sheet, form, intent }),
    submit: (sess) => submitControl(sess),
  });
  if (s) s.locks = ctx.locks;
  return s;
}

function openBriefEditor(env, args, ctx, idx, mode, t) {
  const value = typeof t.value === "string" ? t.value : args.vm?.brief?.text ?? "";
  return openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "brief",
    targetKey: "brief",
    title: `本楼概览 #${idx}`,
    anchor: args.anchor,
    drawer: true,
    build: (form) => C.buildBriefControl({ value, max: BRIEF_MAX, form }),
    submit: async (s) => {
      const r = s.control.collect();
      if (r.errors.length) {
        showErrors(s, r.errors);
        return null;
      }
      if (!r.extra) {
        showErrors(s, ["没有改动"]);
        return null;
      }
      const commit = await s.env.getCommit();
      if (!commit) {
        showErrors(s, ["提交接口尚未就位,没有写入;编辑框内容保留"]);
        return null;
      }
      const sw = Number.isInteger(s.expect?.swipeId) ? s.expect.swipeId : null;
      const res = await commit.commitBrief({ msgId: s.msgId, swipeId: sw, text: r.extra.brief, expect: s.expect });
      return finishWrite(s, res);
    },
  });
}

// 删一项(列表项与债务项):确认后写
async function deleteItemFlow(env, args, ctx, idx, mode, t) {
  const meta = metaOfTarget(t);
  const listSegs = [t.root, t.entity, t.field].filter((x) => x !== null && x !== undefined && x !== "");
  const list = getAt(ctx.view, listSegs).value;
  const ref = t.item?.id ?? t.item?.ref;
  const r =
    meta?.type === "list_obj"
      ? C.encodeDebt({ listSegs, meta, list, deletes: [ref] })
      : C.encodeListText({ listSegs, meta, list, deletes: [ref] });
  if (r.errors.length) {
    env.toast(r.errors[0], "warning");
    return null;
  }
  return quickSession(env, { msgId: idx, mode, expect: ctx.expect, kind: "delete_item" }, async (s) => {
    const shown = meta?.type === "list_obj" ? fmtValue(t.value?.内容 ?? t.value) : fmtValue(t.value);
    const go = await confirmBox(
      env,
      {
        title: titleOf(mode, "删除这一项"),
        hint: `${pathLabel(encodePathKey(listSegs))};删除后可撤销`,
        lines: [shown || "(空)"],
        confirmText: "删除",
        tone: "danger",
        entry: "delete-item",
      },
      s,
    );
    if (!go) return null;
    return quickWrite(s, C.applyConfirmations(r));
  });
}

// ------------------------------------------------------------------ 入口:新建、改名、删除

export async function newEntityDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  if (idx === null) return null;
  const mode = args.mode === "old" ? "old" : "latest";
  const ctx = floorCtx(env, args, idx, mode);
  const userNames = readUserNames();
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "new_entity",
    targetKey: "new_entity",
    title: titleOf(mode, "新建角色"),
    iconName: "plus",
    anchor: args.anchor,
    saveText: "新建",
    build: (form) => C.buildNewEntityForm({ groups: args.groups ?? CHAR_GROUPS, defaultGroup: args.defaultGroup ?? null, view: ctx.view, userNames, form }),
    submit: (sess) => submitControl(sess),
  });
  if (s) s.locks = ctx.locks;
  return s;
}

export async function newRowDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  const module = args.module ?? args.target?.root;
  if (idx === null || !getModuleDef(module)?.isModule) return null;
  const mode = args.mode === "old" ? "old" : "latest";
  const ctx = floorCtx(env, args, idx, mode);
  const s = openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "new_row",
    targetKey: `new_row:${module}`,
    title: titleOf(mode, `新建行:${module}`),
    iconName: "plus",
    anchor: args.anchor,
    saveText: "新建",
    build: (form) => C.buildNewRowForm({ module, rows: isPlainObject(ctx.view?.[module]) ? ctx.view[module] : {}, form }),
    submit: (sess) => submitControl(sess),
  });
  if (s) s.locks = ctx.locks;
  return s;
}

export async function renameDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  const root = args.root ?? args.module ?? args.target?.root;
  const from = args.from ?? args.key ?? args.target?.entity;
  if (idx === null || !root || !from) return null;
  const mode = args.mode === "old" ? "old" : "latest";
  const ctx = floorCtx(env, args, idx, mode);
  const userNames = readUserNames();
  return openEditor(env, {
    msgId: idx,
    mode,
    expect: ctx.expect,
    kind: "rename",
    targetKey: `rename:${encodePathKey([root, from])}`,
    title: titleOf(mode, `改名:${root} › ${from}`),
    anchor: args.anchor,
    drawer: false,
    saveText: "改名",
    build: (form) => C.buildRenameForm({ root, from, addAliasDefault: args.addAliasDefault !== false, view: ctx.view, userNames, form }),
    submit: (sess) => submitControl(sess),
  });
}

// 删除条目:角色的默认动作是"标记永久退场",另有"彻底删除"(再确认一次,带确认标记);档案与簿册行确认后删除
export async function deleteEntityDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  const root = args.root ?? args.module ?? args.target?.root;
  const key = args.key ?? args.target?.entity;
  if (idx === null || !root || !key) return null;
  const mode = args.mode === "old" ? "old" : "latest";
  const ctx = floorCtx(env, args, idx, mode);
  const isChar = CHAR_GROUPS.includes(root);
  const entry = isPlainObject(args.entry) ? args.entry : getAt(ctx.view, [root, key]).value;
  const retired = isChar && String(entry?.在场追踪?.状态 ?? "").trim() === "永久退场";
  return quickSession(env, { msgId: idx, mode, expect: ctx.expect, kind: "delete_entity" }, async (s) => {
    const choice = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const pop = env.openPopover({
        anchor: args.anchor ?? null,
        kind: "dialog",
        label: `删除 ${key}`,
        onClose: () => done(null),
        build: ({ close }) => {
          const pick = (v) => () => {
            done(v);
            close("pick");
          };
          const hint = isChar
            ? retired
              ? "该角色已是永久退场;彻底删除会一并清除它的锁与本楼手改,可撤销"
              : "默认只把该角色标记为永久退场,条目与数据都保留;彻底删除会一并清除它的锁与本楼手改,可撤销"
            : root === SHEET_ROOT
              ? "删除整个角色档案,可撤销"
              : getModuleDef(root)?.isModule
                ? "删除后进淘汰记录,可恢复"
                : "删除后可撤销";
          const foot = [button("取消", () => close("cancel"), { entry: "delete-cancel" })];
          if (isChar) {
            foot.push(button("彻底删除", pick("purge"), { tone: "danger", entry: "delete-purge", iconName: "delete" }));
            if (!retired) foot.push(button("标记永久退场", pick("retire"), { primary: true, entry: "delete-retire", iconName: "eye-off" }));
          } else {
            foot.push(button("删除", pick("purge"), { tone: "danger", entry: "delete-confirm", iconName: "delete" }));
          }
          return h(
            "div",
            { class: "gp-col", dataset: { gpEditor: "delete_entity" } },
            h("div", { class: "gp-pop-head" }, icon("warning"), titleOf(mode, `删除 ${root} › ${key}`)),
            h("div", { class: "gp-pop-body" }, h("div", { class: "gp-hint" }, hint)),
            h("div", { class: "gp-pop-foot" }, ...foot),
          );
        },
      });
      (s.extraPops ||= []).push(pop);
    });
    if (!choice || s.closed) return null;
    const r = C.encodeDeleteEntity({ root, key, mode: choice });
    if (r.confirms.length) {
      const go = await confirmBox(
        env,
        {
          title: isChar ? "彻底删除" : "确认删除",
          lines: r.confirms.map((c) => c.text),
          confirmText: isChar ? "彻底删除" : "删除",
          tone: "danger",
          entry: "delete-purge-confirm",
        },
        s,
      );
      if (!go) return null;
    }
    return quickWrite(s, C.applyConfirmations(r));
  });
}

// ------------------------------------------------------------------ 入口:锁

// openLockDialog({pathKey, scope, lock, round, msgId, mode, expect}):可设到期轮次(until_round = 当前轮次 + N,
// 留空为永久),生成 MetaOp lock、unlock、lock_expiry。只能在最新状态楼上加锁与解锁;近期目标没有锁
export async function openLockDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  const pathKey = args.pathKey;
  if (idx === null || typeof pathKey !== "string" || !pathKey) return null;
  if (args.mode === "old") {
    env.toast("只能在最新状态楼上加锁与解锁", "info");
    return null;
  }
  const root = decodePathKey(pathKey).segs[0];
  if (getModuleDef(root)?.lockable === false) {
    env.toast(`${root}没有锁`, "info");
    return null;
  }
  const ctx = floorCtx(env, args, idx, "latest");
  const scope = args.scope || "field";
  const lock = isPlainObject(args.lock) ? args.lock : isPlainObject(ctx.locks?.[pathKey]) ? ctx.locks[pathKey] : null;
  const round = Number.isFinite(args.round) ? args.round : ctx.round;
  let action = lock ? "expiry" : "lock";
  return openEditor(env, {
    msgId: idx,
    mode: "latest",
    expect: ctx.expect,
    kind: "lock",
    targetKey: `lock:${pathKey}`,
    title: `${lock ? "锁定中" : "锁定"}:${pathLabel(pathKey)}`,
    iconName: lock ? "lock" : "unlock",
    anchor: args.anchor,
    drawer: false,
    saveText: lock ? "保存到期" : "加锁",
    build: (form, sess) => {
      const rounds = form.reg(
        "rounds",
        h("input", {
          class: "gp-input",
          type: "text",
          inputmode: "numeric",
          value: lock && Number.isFinite(lock.until_round) && Number.isFinite(round) ? String(Math.max(1, lock.until_round - round)) : "",
          placeholder: "留空为永久",
          dataset: { gpInput: "rounds" },
        }),
      );
      const state = lock ? (Number.isFinite(lock.until_round) ? `已锁定,到第 ${lock.until_round} 轮` : "已锁定(永久)") : "未锁定";
      const unlockBtn = lock
        ? button(
            "解锁",
            () => {
              action = "unlock";
              commitSession(sess);
            },
            { entry: "lock-unlock", iconName: "unlock", tone: "danger" },
          )
        : null;
      const el = h(
        "div",
        { class: "gp-edit", dataset: { gpEdit: "lock", gpPath: pathKey } },
        h("div", { class: "gp-hint" }, `当前:${state};范围:${{ field: "字段", item: "列表项", row: "条目", module: "整区" }[scope] || scope}`),
        h("div", { class: "gp-edit-field" }, h("div", { class: "gp-edit-label" }, `到期轮数${Number.isFinite(round) ? `(当前第 ${round} 轮)` : ""}`), rounds),
        h("div", { class: "gp-hint" }, "锁定后副模型、指令、GC、重置与代码写入都跳过这里;你的手改照常可写"),
        unlockBtn,
      );
      return {
        kind: "lock",
        el,
        focus: () => rounds.focus?.(),
        collect: () => {
          const r = C.encodeLockMeta({ action, pathKey, scope, round, rounds: action === "unlock" ? "" : rounds.value });
          return r.ok ? C.makeResult({ extra: { metaOp: r.metaOp } }) : C.makeResult({ errors: [r.error] });
        },
      };
    },
    submit: async (s) => {
      const r = s.control.collect();
      if (r.errors.length) {
        showErrors(s, r.errors);
        action = lock ? "expiry" : "lock";
        return null;
      }
      const commit = await s.env.getCommit();
      if (!commit) {
        showErrors(s, ["提交接口尚未就位,没有写入"]);
        return null;
      }
      const res = await commit.commitFloorOps({ msgId: s.msgId, mode: "latest", ops: [], metaOps: [r.extra.metaOp], source: USER, purpose: "user", expect: s.expect });
      if (!res?.ok) action = lock ? "expiry" : "lock";
      return finishWrite(s, res);
    },
  });
}

// ------------------------------------------------------------------ 入口:行菜单

// 行菜单一律交还给页面自己的菜单(返回 false):页面给出的菜单项已按 D7 七-乙(二)接到本文件各入口,
// 这里再画一份只会与页面的菜单不一致
export function openRowMenu() {
  return false;
}

// ------------------------------------------------------------------ 撤销与重做

// 与 commit.pickUndoEntry 同一口径:最后一条未撤销、本身不是撤销记录的日志
export function pickUndoEntry(log) {
  const list = Array.isArray(log) ? log : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (!e || e.undone || e.undo_of) continue;
    return e;
  }
  return null;
}

// 与 commit.pickRedoEntry 同一口径:最后一条未撤销的"撤销记录",且它撤销的是一条原始记录(撤销它即重做)
export function pickRedoEntry(log) {
  const list = Array.isArray(log) ? log : [];
  const byId = new Map(list.map((e) => [e?.id, e]));
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (!e || e.undone || !e.undo_of) continue;
    const target = byId.get(e.undo_of);
    if (target && !target.undo_of) return e;
  }
  return null;
}

// 逐楼读操作日志(只读 oplog,开销很小);只看 v7 可信楼,与 commit.undoGroup 同一口径
function scanOplogs(chat, readSlot, fn) {
  const list = Array.isArray(chat) ? chat : [];
  const read = typeof readSlot === "function" ? readSlot : (c, i) => PD.readSlot(c, i, { lineage: false });
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.is_user === true) continue;
    let slot = null;
    try {
      slot = read(list, i);
    } catch (_e) {
      slot = null;
    }
    if (!slot?.own || slot.cls?.trustedV7 === false) continue;
    const meta = isPlainObject(slot.meta) ? slot.meta : isPlainObject(slot.data?.[META_ROOT]) ? slot.data[META_ROOT] : null;
    const uid = slot.cls?.uid ?? meta?.floor_uid ?? null;
    fn({ i, msg: m, slot, meta, uid, log: Array.isArray(meta?.oplog) ? meta.oplog : [] });
  }
}

// 组撤销的清单:按 grp 扫描整个聊天各楼,与发起楼的 grp_floors 核对(D7 十 9)。
// 返回 {found:[{msgId, uid, entryId}], expected:[uid], missing:[{uid, msgId, reason}], undone:[{uid, msgId}]}
export function planGroupUndo(chat, grp, { readSlot = null } = {}) {
  const found = [];
  const seen = new Map();
  let expected = [];
  scanOplogs(chat, readSlot, ({ i, uid, log }) => {
    const mine = log.filter((e) => e?.grp === grp && !e.undo_of);
    if (uid && !seen.has(uid)) seen.set(uid, { msgId: i, has: mine.length > 0 });
    for (const e of mine) if (Array.isArray(e.grp_floors) && e.grp_floors.length) expected = e.grp_floors;
    const active = [...mine].reverse().find((e) => !e.undone);
    if (active) found.push({ msgId: i, uid, entryId: active.id });
  });
  const missing = [];
  const undone = [];
  for (const u of expected) {
    if (found.some((f) => f.uid === u)) continue;
    const s = seen.get(u);
    if (s?.has) undone.push({ uid: u, msgId: s.msgId });
    else if (s) missing.push({ uid: u, msgId: s.msgId, reason: "该楼已没有这条组记录" });
    else missing.push({ uid: u, msgId: null, reason: "楼已不存在" });
  }
  return { found, expected: [...expected], missing, undone };
}

// 组重做的清单:按 grp 扫描整个聊天各楼,找出撤销了该组原始记录、自身还没被撤销的撤销记录(撤销它即重做),
// 与发起楼的 grp_floors 核对。返回 {found:[{msgId, uid, entryId, msgRef}], expected:[uid],
// missing:[{uid, msgId, reason}], active:[{uid, msgId}]};active 为楼还在、这组改动在该楼仍然有效(不必重做)
export function planGroupRedo(chat, grp, { readSlot = null } = {}) {
  const found = [];
  const seen = new Map();
  let expected = [];
  scanOplogs(chat, readSlot, ({ i, msg, uid, log }) => {
    const byId = new Map(log.map((e) => [e?.id, e]));
    const origs = log.filter((e) => e?.grp === grp && !e.undo_of);
    for (const e of origs) if (Array.isArray(e.grp_floors) && e.grp_floors.length) expected = e.grp_floors;
    let redo = null;
    for (let k = log.length - 1; k >= 0; k--) {
      const e = log[k];
      if (!e || e.undone || !e.undo_of) continue;
      const t = byId.get(e.undo_of);
      if (t && !t.undo_of && t.grp === grp) {
        redo = e;
        break;
      }
    }
    if (uid && !seen.has(uid)) seen.set(uid, { msgId: i, active: origs.some((e) => !e.undone) });
    if (redo) found.push({ msgId: i, uid, entryId: redo.id, msgRef: weakRef(msg) });
  });
  const missing = [];
  const active = [];
  for (const u of expected) {
    if (found.some((f) => f.uid === u)) continue;
    const s = seen.get(u);
    if (s?.active) active.push({ uid: u, msgId: s.msgId });
    else if (s) missing.push({ uid: u, msgId: s.msgId, reason: "该楼已没有可重做的组记录" });
    else missing.push({ uid: u, msgId: null, reason: "楼已不存在" });
  }
  return { found, expected: [...expected], missing, active };
}

function conflictLines(res) {
  const list = Array.isArray(res?.conflicts) ? res.conflicts : [];
  return list.map((x) => `${Number.isInteger(x.msgId) ? `#${x.msgId} ` : ""}${pathLabel(x.k)}:现为 ${fmtValue(x.actual) || "(空)"},原写入 ${fmtValue(x.expected) || "(空)"}`);
}

// 记下的消息对象现在在哪一楼:还在原楼号就是原楼号;前面删了楼就按对象重新定位;对象已不在聊天里
// (楼被删除)返回 null。没有记下对象时按楼号
function relocate(env, idx, msgRef) {
  if (!msgRef) return idx;
  const obj = typeof msgRef.deref === "function" ? msgRef.deref() : msgRef;
  if (!obj) return null;
  const chat = env.chat();
  if (Number.isInteger(idx) && chat[idx] === obj) return idx;
  const at = chat.indexOf(obj);
  return at >= 0 ? at : null;
}

// 组撤销、组重做一共动了几楼
function groupSizeOf(res) {
  const list = Array.isArray(res?.floors) ? res.floors : [];
  return list.filter((f) => f && f.ok && f.code !== "unchanged" && f.code !== "pending").length;
}

// 撤销或重做成功后的纯文本提示,附"重做"(或"撤销")按钮;在提示里再按 Ctrl+Z / Ctrl+Shift+Z 同样生效。
// 提示最多停留 8 秒,期间可能删了前面的楼:显示时记下这一楼的消息对象,点按钮时按对象重新定位,楼已不在就放弃
function showUndoNotice(env, idx, which, res, { groupSize = 0 } = {}) {
  const grpText = groupSize > 1 ? `(整组 ${groupSize} 楼)` : "";
  const head = which === "undo" ? `已撤销 #${idx} 的上一次改动${grpText}` : `已重做 #${idx} 的改动${grpText}`;
  const n = resultNotice(res, head);
  const text = n?.text || head;
  const notes = (Array.isArray(res?.warnings) ? res.warnings : []).filter((w) => typeof w === "string" && w && w !== "save_deferred");
  const ref = weakRef(env.chat()[idx]);
  let pop = null;
  const again = (w) => {
    try {
      pop?.close?.("done");
    } catch (_e) {
      /* 已关 */
    }
    const o = { api: env.api, host: env.host, msgRef: ref };
    return w === "undo" ? undoLast(idx, o) : redoLast(idx, o);
  };
  try {
    pop = env.openPopover({
      anchor: env.host ?? null,
      kind: "menu",
      label: text,
      build: ({ close, container }) => {
        const tm = setTimeout(() => close("timeout"), NOTICE_MS);
        tm?.unref?.();
        // 浮层打开时焦点落在外层容器(没有输入控件),按键只往上冒泡,所以连按撤销、重做的监听挂在容器上
        container?.addEventListener?.("keydown", (e) => {
          const a = undoKeyAction(e, null, { skipFocus: true });
          if (!a) return;
          e.preventDefault?.();
          again(a);
        });
        return h(
          "div",
          {
            class: "gp-col",
            role: "status",
            dataset: { gpUndoNotice: which },
          },
          h("div", { class: "gp-pop-body" }, text, notes.length ? h("div", { class: "gp-hint" }, notes.join(";")) : null),
          h(
            "div",
            { class: "gp-pop-foot" },
            button("关闭", () => close("done"), { entry: "notice-close" }),
            which === "undo" ? button("重做", () => again("redo"), { entry: "notice-redo", iconName: "redo" }) : button("撤销", () => again("undo"), { entry: "notice-undo", iconName: "undo" }),
          ),
        );
      },
    });
  } catch (_e) {
    env.toast(text, n?.level || "success");
  }
  return pop;
}

// 组撤销:先列出清单里找不到的楼,确认后一起撤销;数值冲突再列一次,由用户选"仍然撤销"
async function undoGroupFlow(env, commit, entry, idx) {
  const plan = planGroupUndo(env.chat(), entry.grp, { readSlot: (c, i) => safeReadSlot(env, c, i) });
  let force = false;
  if (plan.missing.length) {
    const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "undo_group" }, async (s) => ({
      ok: await confirmBox(
        env,
        {
          title: "撤销整组改动",
          hint: `这次改动写了 ${plan.expected.length} 楼(向后传播);下列楼找不到,其余 ${plan.found.length} 楼一起撤销`,
          lines: plan.missing.map((m) => `${Number.isInteger(m.msgId) ? `#${m.msgId}` : m.uid}:${m.reason}`),
          confirmText: "一起撤销",
          tone: "danger",
          entry: "undo-group-missing",
        },
        s,
      ),
    }));
    if (!go?.ok) return null;
    force = true;
  }
  let res = await commit.undoGroup({ grp: entry.grp, force: false });
  if (res?.code === "conflict") {
    const lines = conflictLines(res);
    if (lines.length || !force) {
      const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "undo_group" }, async (s) => ({
        ok: await confirmBox(
          env,
          {
            title: "撤销冲突",
            hint: "这些路径在这次改动之后又被改过;仍然撤销会把它们一并写回改动前的值",
            lines: lines.length ? lines : (res.floors || []).filter((f) => !f.ok).map((f) => `${Number.isInteger(f.msgId) ? `#${f.msgId}` : f.floorUid}:${f.reason || f.code}`),
            confirmText: "仍然撤销",
            tone: "danger",
            entry: "undo-conflict",
          },
          s,
        ),
      }));
      if (!go?.ok) return res;
    }
    res = await commit.undoGroup({ grp: entry.grp, force: true });
  }
  if (res?.ok) showUndoNotice(env, idx, "undo", res, { groupSize: groupSizeOf(res) });
  else env.toast(reasonText(res), "warning");
  return res;
}

// 重做前整组核对冲突(不在写到一半时才发现):用 commit.js 导出的同一个核对函数;取不到时返回 null,
// 交给逐楼的提交自己核对(不带 force,有冲突的那一楼不写)
async function groupRedoConflicts(env, plan) {
  let find = null;
  try {
    const m = await import("../v7/commit.js");
    find = typeof m.findUndoConflicts === "function" ? m.findUndoConflicts : null;
  } catch (_e) {
    find = null;
  }
  if (!find) return null;
  const chat = env.chat();
  const out = [];
  for (const f of plan.found) {
    const slot = safeReadSlot(env, chat, f.msgId);
    const meta = isPlainObject(slot?.meta) ? slot.meta : isPlainObject(slot?.data?.[META_ROOT]) ? slot.data[META_ROOT] : null;
    const entry = (Array.isArray(meta?.oplog) ? meta.oplog : []).find((e) => e?.id === f.entryId);
    if (!slot?.own || !entry) continue;
    try {
      for (const x of find(entry, { view: toStatusView(slot.data), meta })) out.push({ ...x, msgId: f.msgId });
    } catch (_e) {
      /* 核对失败交给逐楼提交 */
    }
  }
  return out;
}

// 组重做(撤销提示里的"重做"、Ctrl+Shift+Z):组撤销撤回的是向后传播写过的全部楼,重做也要整组做,否则同一次
// 传播在各楼一半生效、一半撤回。按 grp 找出各楼对应的撤销记录,缺楼先列出由用户确认,再交给 commit.redoGroup
// (批量写、最后保存一次,冲突确认同组撤销)。commit 没有 redoGroup 时退回逐楼撤销这些撤销记录(commit.undoOplog
// 指定 oplogId;每步先核对聊天没换,并按消息对象重新定位楼号),各楼分别保存
async function redoGroupFlow(env, commit, entry, idx) {
  const grp = entry.grp;
  const plan = planGroupRedo(env.chat(), grp, { readSlot: (c, i) => safeReadSlot(env, c, i) });
  if (!plan.found.length) {
    env.toast("没有可重做的组记录", "info");
    return null;
  }
  const total = plan.expected.length || plan.found.length;
  if (plan.missing.length) {
    const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "redo_group" }, async (s) => ({
      ok: await confirmBox(
        env,
        {
          title: "重做整组改动",
          hint: `这次改动写了 ${total} 楼(向后传播);下列楼找不到,其余 ${plan.found.length} 楼一起重做`,
          lines: plan.missing.map((m) => `${Number.isInteger(m.msgId) ? `#${m.msgId}` : m.uid}:${m.reason}`),
          confirmText: "一起重做",
          tone: "danger",
          entry: "redo-group-missing",
        },
        s,
      ),
    }));
    if (!go?.ok) return null;
  }
  // 提交口有组重做(批量写、最后保存一次)就交给它,冲突与缺楼的确认同组撤销
  if (typeof commit.redoGroup === "function") return redoGroupViaCommit(env, commit, grp, idx, plan.missing.length > 0);
  const conflicts = await groupRedoConflicts(env, plan);
  let force = false;
  if (conflicts?.length) {
    const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "redo_group" }, async (s) => ({
      ok: await confirmBox(
        env,
        {
          title: "重做冲突",
          hint: "这些路径在撤销之后又被改过;仍然重做会覆盖它们",
          lines: conflictLines({ conflicts }),
          confirmText: "仍然重做",
          tone: "danger",
          entry: "redo-conflict",
        },
        s,
      ),
    }));
    if (!go?.ok) return { ok: false, code: "conflict", reason: COMMIT_LABELS.conflict || "撤销冲突", conflicts, floors: [] };
    force = true;
  }
  const chatId = env.chatId();
  const floors = [];
  let stopped = false;
  for (const f of plan.found) {
    if (env.chatId() !== chatId) {
      stopped = true;
      break;
    }
    const at = relocate(env, f.msgId, f.msgRef);
    if (at === null) {
      floors.push({ msgId: f.msgId, floorUid: f.uid, ok: false, code: "floor_missing", reason: COMMIT_LABELS.floor_missing || "楼已不存在" });
      continue;
    }
    let r = null;
    try {
      r = await commit.undoOplog({ msgId: at, oplogId: f.entryId, force });
    } catch (err) {
      reportThrown(env, "redo_group", err);
      r = null;
    }
    floors.push({ msgId: at, floorUid: f.uid, ok: !!r?.ok, code: r?.code ?? "engine_error", reason: r?.reason ?? "重做出错", dropped: r?.dropped ?? [], warnings: r?.warnings ?? [] });
  }
  const done = floors.filter((x) => x.ok);
  const bad = floors.find((x) => !x.ok);
  let res;
  if (stopped) res = { ok: false, code: "chat_changed", reason: `已切换聊天,已重做 ${done.length} 楼`, floors };
  else if (bad) {
    const where = Number.isInteger(bad.msgId) ? `#${bad.msgId}` : "有一楼";
    res = { ok: false, code: bad.code, reason: `已重做 ${done.length} 楼;${where} 未写入:${bad.reason || COMMIT_LABELS[bad.code] || bad.code}`, floors };
  } else {
    // 逐楼各自保存:任一楼保存未确认,整组按保存未确认提示
    const unsaved = done.some((x) => x.code === "save_unconfirmed");
    const code = unsaved ? "save_unconfirmed" : "ok";
    res = { ok: true, code, reason: COMMIT_LABELS[code] || "已写入", floors, dropped: done.flatMap((x) => x.dropped), warnings: [...new Set(done.flatMap((x) => x.warnings))] };
  }
  if (res.ok) showUndoNotice(env, idx, "redo", res, { groupSize: done.length });
  else env.toast(res.reason, "warning");
  return res;
}

// commit.redoGroup:先不带 force 试一次;有冲突或缺楼时列出来,用户选"仍然重做"后带 force(与组撤销同一流程)
async function redoGroupViaCommit(env, commit, grp, idx, confirmedMissing) {
  let res = await commit.redoGroup({ grp, force: false });
  if (res?.code === "conflict") {
    const lines = conflictLines(res);
    if (lines.length || !confirmedMissing) {
      const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "redo_group" }, async (s) => ({
        ok: await confirmBox(
          env,
          {
            title: "重做冲突",
            hint: "这些路径在撤销之后又被改过;仍然重做会覆盖它们",
            lines: lines.length ? lines : (res.floors || []).filter((f) => !f.ok && f.code !== "pending").map((f) => `${Number.isInteger(f.msgId) ? `#${f.msgId}` : f.floorUid}:${f.reason || f.code}`),
            confirmText: "仍然重做",
            tone: "danger",
            entry: "redo-conflict",
          },
          s,
        ),
      }));
      if (!go?.ok) return res;
    }
    res = await commit.redoGroup({ grp, force: true });
  }
  if (res?.ok) showUndoNotice(env, idx, "redo", res, { groupSize: groupSizeOf(res) });
  else env.toast(reasonText(res), "warning");
  return res;
}

// undoLast(msgId, {host, api, msgRef}):取该楼最后一条未撤销的日志,核对冲突,由用户选"仍然撤销"或"取消"。
// 给了 msgRef(撤销提示里的按钮)就先按消息对象重新定位楼号,楼已不在就放弃
export async function undoLast(msgId, opts = {}) {
  const env = await resolveEnv(opts);
  const idx = relocate(env, toIdx(msgId), opts.msgRef ?? null);
  if (idx === null) {
    if (opts.msgRef) env.toast("这一楼已被删除或改绑,没有撤销", "warning");
    return null;
  }
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有撤销", "warning");
    return null;
  }
  const slot = safeReadSlot(env, env.chat(), idx);
  if (!slot?.own) {
    env.toast("本楼没有自有快照,没有可撤销的记录", "info");
    return null;
  }
  const meta = isPlainObject(slot.meta) ? slot.meta : slot.data?.[META_ROOT];
  const entry = pickUndoEntry(meta?.oplog);
  if (!entry) {
    env.toast("本楼没有可撤销的记录", "info");
    return null;
  }
  if (entry.big) {
    env.toast("这次改动的值过大,不可撤销", "warning");
    return null;
  }
  try {
    if (entry.grp) return await undoGroupFlow(env, commit, entry, idx);
    let res = await commit.undoOplog({ msgId: idx, oplogId: entry.id, force: false });
    if (res?.code === "conflict") {
      const conflicted = res;
      const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "undo" }, async (s) => ({
        ok: await confirmBox(
          env,
          {
            title: "撤销冲突",
            hint: "这些路径在这次改动之后又被改过;仍然撤销会把它们一并写回改动前的值",
            lines: conflictLines(conflicted),
            confirmText: "仍然撤销",
            tone: "danger",
            entry: "undo-conflict",
          },
          s,
        ),
      }));
      if (!go?.ok) return res;
      res = await commit.undoOplog({ msgId: idx, oplogId: entry.id, force: true });
    }
    if (res?.ok) showUndoNotice(env, idx, "undo", res);
    else env.toast(reasonText(res), "warning");
    return res;
  } catch (err) {
    reportThrown(env, "undo", err);
    env.toast("撤销出错,详情已记入事故日志", "error");
    return null;
  }
}

// redoLast(msgId, {host, api, msgRef}):撤销最后一条"撤销"日志,即重做;那条撤销记录带组号(组撤销留下的)
// 时整组重做。msgRef 同 undoLast
export async function redoLast(msgId, opts = {}) {
  const env = await resolveEnv(opts);
  const idx = relocate(env, toIdx(msgId), opts.msgRef ?? null);
  if (idx === null) {
    if (opts.msgRef) env.toast("这一楼已被删除或改绑,没有重做", "warning");
    return null;
  }
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有重做", "warning");
    return null;
  }
  try {
    const slot = safeReadSlot(env, env.chat(), idx);
    const meta = slot?.own ? (isPlainObject(slot.meta) ? slot.meta : slot.data?.[META_ROOT]) : null;
    const entry = pickRedoEntry(meta?.oplog);
    if (entry?.grp) return await redoGroupFlow(env, commit, entry, idx);
    let res = await commit.redoLast({ msgId: idx, force: false });
    if (res?.code === "conflict") {
      const conflicted = res;
      const go = await quickSession(env, { msgId: idx, mode: "latest", expect: null, kind: "redo" }, async (s) => ({
        ok: await confirmBox(
          env,
          {
            title: "重做冲突",
            hint: "这些路径在撤销之后又被改过;仍然重做会覆盖它们",
            lines: conflictLines(conflicted),
            confirmText: "仍然重做",
            tone: "danger",
            entry: "redo-conflict",
          },
          s,
        ),
      }));
      if (!go?.ok) return res;
      res = await commit.redoLast({ msgId: idx, force: true });
    }
    if (res?.ok) showUndoNotice(env, idx, "redo", res);
    else env.toast(reasonText(res), res?.code === "invalid_input" ? "info" : "warning");
    return res;
  } catch (err) {
    reportThrown(env, "redo", err);
    env.toast("重做出错,详情已记入事故日志", "error");
    return null;
  }
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable === true || el.getAttribute?.("contenteditable") === "true";
}

// Ctrl+Z(或 Cmd+Z)撤销,Ctrl+Shift+Z(或 Ctrl+Y)重做;只在宿主 shadow 内、焦点不在输入控件上时生效
// (评审 R1-F16、R4-M1)。返回 "undo" | "redo" | null
export function undoKeyAction(e, host, { skipFocus = false } = {}) {
  if (!e) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || e.altKey) return null;
  const k = String(e.key || "").toLowerCase();
  let act = null;
  if (k === "z") act = e.shiftKey ? "redo" : "undo";
  else if (k === "y" && !e.shiftKey) act = "redo";
  if (!act) return null;
  if (skipFocus) return isTypingTarget(e.target) ? null : act;
  // 与宿主同一口径:能用 :focus-within 就以它为准,不支持时才看影子根里的焦点元素
  let within = false;
  try {
    if (typeof host?.matches !== "function") throw new Error("no matches");
    within = host.matches(":focus-within") === true;
  } catch (_e) {
    try {
      within = !!host?.shadowRoot?.activeElement;
    } catch (_e2) {
      within = false;
    }
  }
  if (!within) return null;
  let active = null;
  try {
    active = host?.shadowRoot?.activeElement ?? null;
  } catch (_e) {
    active = null;
  }
  if (isTypingTarget(active)) return null;
  return act;
}

// 宿主的 shadow 内 keydown(宿主先做了同样的判定,这里再核对一次焦点,只执行撤销或重做)
export function onHostKeydown({ undo, redo, msgId, host, event = null, api = null } = {}) {
  if (event && !undoKeyAction(event, host)) return null;
  if (undo) return undoLast(msgId, { host, api });
  if (redo) return redoLast(msgId, { host, api });
  return null;
}

// ------------------------------------------------------------------ 旧楼:带到现在、仅订正本楼、向后传播

function hasNeedsConfirm(list) {
  return Array.isArray(list) && list.some((d) => d?.code === "needs_confirm");
}

// 预览框:列出 PreviewResult 的增删改、被拦原因(与页面预览框同一口径);确认 → commitPreviewToken,其余关闭
// 方式都作废令牌。session 为预览期间登记的会话(暂停倒计时)
function previewDialog(env, s, { title, result, extra = [], confirmText = "确认写入", entry = "preview-confirm", onDone = null }) {
  const token = result?.token ?? null;
  let settled = false;
  const cancelToken = async () => {
    if (!token) return;
    try {
      const commit = await env.getCommit();
      commit?.cancelPreviewToken?.(token);
    } catch (_e) {
      /* 令牌到期会自动作废 */
    }
  };
  return new Promise((resolve) => {
    const pop = env.openPopover({
      kind: "dialog",
      label: title,
      onClose: (why) => {
        if (!settled) {
          settled = true;
          cancelToken();
          resolve({ ok: false, code: "cancelled", why });
        }
      },
      build: ({ close }) => {
        const status = h("div", { class: "gp-hint", role: "status", dataset: { gpEditStatus: "1" } });
        const ok = button(
          confirmText,
          async () => {
            if (settled || !token) return;
            ok.disabled = true;
            let res = null;
            try {
              const commit = await env.getCommit();
              res = commit ? await commit.commitPreviewToken(token, {}) : null;
            } catch (err) {
              reportThrown(env, "preview_commit", err);
            }
            if (res?.ok) {
              settled = true;
              close("committed");
              onDone?.(res);
              resolve(res);
              return;
            }
            ok.disabled = false;
            status.textContent = res ? `${reasonText(res)};请重新预览` : "提交接口尚未就位,没有写入";
          },
          { iconName: "confirm", primary: true, entry, disabled: !token },
        );
        return h(
          "div",
          { class: "gp-col", dataset: { gpPreview: "1", gpSession: s?.id ?? undefined } },
          h("div", { class: "gp-pop-head" }, icon("eye"), title),
          h("div", { class: "gp-pop-body" }, ...extra, previewBody(result?.preview || {}), status),
          h("div", { class: "gp-pop-foot" }, button("取消", () => close("cancel"), { entry: "preview-cancel" }), ok),
        );
      },
    });
    if (s) (s.extraPops ||= []).push(pop);
  });
}

// bringToLatestDialog({fromMsgId, pathKeys, target}):取旧楼这些路径的值,作为手改写到最新状态楼;先预览再提交
export async function bringToLatestDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有写入", "warning");
    return null;
  }
  const fromMsgId = toIdx(args.fromMsgId ?? args.msgId);
  const keys = Array.isArray(args.pathKeys) && args.pathKeys.length ? args.pathKeys : args.target?.pathKey ? [args.target.pathKey] : [];
  if (fromMsgId === null || !keys.length) return null;
  let res = await commit.bringToLatest({ fromMsgId, pathKeys: keys, preview: true });
  if (!res?.ok) {
    sayResult(env, res);
    return res;
  }
  const target = toIdx(res.preview?.targetMsgId);
  // 受保护删除的二次确认也登记在会话上:宿主重建、切聊天、总开关关闭时随会话收尾关掉,打开期间倒计时暂停
  return quickSession(env, { msgId: target, mode: "latest", expect: null, kind: "bring" }, async (s) => {
    if (hasNeedsConfirm(res.preview?.dropped)) {
      commit.cancelPreviewToken?.(res.token);
      const go = await confirmBox(
        env,
        {
          title: "带过去会删除受保护的内容",
          lines: res.preview.dropped.filter((d) => d?.code === "needs_confirm").map((d) => pathLabel(d.path)),
          confirmText: "确认并预览",
          tone: "danger",
          entry: "bring-needs-confirm",
        },
        s,
      );
      if (!go || s.closed) return null;
      res = await commit.bringToLatest({ fromMsgId, pathKeys: keys, preview: true, confirmProtected: true });
      if (!res?.ok) {
        sayResult(env, res);
        return res;
      }
      if (s.closed) {
        commit.cancelPreviewToken?.(res.token);
        return null;
      }
    }
    const to = toIdx(res.preview?.targetMsgId);
    return previewDialog(env, s, {
      title: `带到现在:#${fromMsgId} → #${to ?? "?"}`,
      result: res,
      extra: [h("div", { class: "gp-hint" }, `把 #${fromMsgId} 的 ${keys.map((k) => pathLabel(k)).join("、")} 作为手改写到最新状态楼`)],
      onDone: (r) => sayResult(env, r),
    });
  });
}

// 小菜单:点一项先把"已选"记下再关菜单(浮层的 onClose 是同步调用的,晚了会先按"没选"兑现成 null),再以该项
// 动作的结果兑现;动作抛错或返回被拒的 Promise 时原样交给调用方(panel_bar.editEntry 的 try/catch 与上报)
function pickMenu(env, { anchor = null, label, menu, items, hint = null }) {
  return new Promise((resolve) => {
    let picked = false;
    env.openPopover({
      anchor,
      kind: "menu",
      label,
      onClose: () => {
        if (!picked) resolve(null);
      },
      build: ({ close }) =>
        h(
          "div",
          { class: "gp-col", dataset: { gpMenu: menu } },
          hint ? h("div", { class: "gp-hint" }, hint) : null,
          ...items.map((it) =>
            h(
              "button",
              {
                class: "gp-menu-item",
                type: "button",
                role: "menuitem",
                dataset: { gpEntry: it.entry, gpField: it.field ?? undefined, tone: it.danger ? "danger" : undefined },
                onclick: () => {
                  if (picked) return;
                  picked = true;
                  close("pick");
                  let out;
                  try {
                    out = it.run();
                  } catch (err) {
                    out = Promise.reject(err);
                  }
                  resolve(out);
                },
              },
              it.icon ? icon(it.icon) : null,
              it.label,
              it.note ? h("span", { class: "gp-muted" }, it.note) : null,
            ),
          ),
        ),
    });
  });
}

// correctOldFloorDialog({msgId, target}):进入与最新楼相同的控件,提交走 correctOldFloor;条目与簿册行先选动作,
// 返回选中动作的结果(会话对象或写入结果)
export async function correctOldFloorDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const t = args.target || {};
  const a = { ...args, api: env.api, host: env.host, hostId: env.hostId, mode: "old" };
  if ((t.kind === "entity" || t.kind === "row") && (t.entity === null || t.entity === undefined || t.entity === "")) {
    if (t.kind === "row") return newRowDialog({ ...a, module: t.root });
    return newEntityDialog(a);
  }
  if (t.kind === "entity" || t.kind === "row") {
    const items = [{ label: "编辑字段", icon: "edit", entry: "correct-edit", run: () => beginEdit({ ...a, target: { ...t, intent: "edit" } }) }];
    // 角色档案没有改名(条目名来自 <chara_sheet> 块)
    if (t.root !== SHEET_ROOT) items.push({ label: "改名", icon: "edit", entry: "correct-rename", run: () => renameDialog({ ...a, root: t.root, from: t.entity }) });
    items.push({ label: "删除", icon: "delete", entry: "correct-delete", danger: true, run: () => deleteEntityDialog({ ...a, root: t.root, key: t.entity, entry: t.value }) });
    return pickMenu(env, { anchor: args.anchor ?? null, label: "仅订正本楼", menu: "correct", items });
  }
  return beginEdit({ ...a, target: t });
}

// 向后传播的范围说明:发起楼之后列出的楼、其间跳过的继承楼(没有自有快照)、停在哪一楼(值已被改写)
export function describePropagation(chat, fromIdx, floors, { isOwn = null } = {}) {
  const list = (Array.isArray(floors) ? floors : []).map(Number).filter(Number.isInteger).sort((x, y) => x - y);
  const own = typeof isOwn === "function" ? isOwn : (i) => !!PD.readSlot(chat, i, { lineage: false })?.own;
  const last = list.length ? list[list.length - 1] : fromIdx;
  const skipped = [];
  for (let i = fromIdx + 1; i < last; i++) {
    const m = chat?.[i];
    if (!m || m.is_user === true || list.includes(i)) continue;
    skipped.push(i);
  }
  let stoppedAt = null;
  for (let i = last + 1; i < (Array.isArray(chat) ? chat.length : 0); i++) {
    const m = chat[i];
    if (!m || m.is_user === true) continue;
    let o = false;
    try {
      o = own(i);
    } catch (_e) {
      o = false;
    }
    if (o) {
      stoppedAt = i;
      break;
    }
  }
  return { floors: list, skipped, stoppedAt };
}

// 路径段 → 字段元数据(字典区第三段是字段,单例区第二段是字段;其后一段为子字段)
function metaOfPath(segs) {
  const def = getModuleDef(segs?.[0]);
  if (!def) return null;
  const at = def.kind === "entity_dict" ? 2 : 1;
  if (!Array.isArray(segs) || segs.length <= at) return null;
  return getFieldMeta(segs[0], null, segs[at], segs[at + 1] ?? null);
}

// 条目里可以逐字段向后传播的字段:字段表(男性角色的 tolerated 只在有值时)、档案的各标签、簿册的各栏;
// 系统字段、另一组专有的字段不在内
export function propagatableFields(root, entry) {
  const def = getModuleDef(root);
  if (!def || !isPlainObject(entry)) return [];
  if (root === SHEET_ROOT) {
    return Object.keys(entry)
      .filter((k) => !k.startsWith("_"))
      .map((field) => ({ field, meta: getFieldMeta(root, null, field), value: entry[field] }));
  }
  const order = Array.isArray(def.viewOrder) && def.viewOrder.length ? def.viewOrder : Object.keys(def.fields || {});
  const out = [];
  for (const field of order) {
    const meta = def.fields?.[field] ?? def.toleratedMeta?.[field] ?? null;
    if (!meta || isSystemField(meta)) continue;
    if (meta.groupsOnly && !meta.groupsOnly.includes(root)) continue;
    if (meta.tolerated && C.isBlankValue(entry[field])) continue;
    out.push({ field, meta, value: entry[field] });
  }
  return out;
}

// 整列编辑的结果 → 向后传播的路径与新旧值 {plan:{pathKey, oldValue, newValue, scope, meta, confirms}} 或 {errors}。
// 只改了一项或只删了一项时按这一项传播(scope item:各楼整列不必与本楼相同,只要这一项还在且与本楼改动前相同,
// 能传得更远;引擎按项标记改写或删除那一项,其余项与顺序不动);整列删除为整字段删除;其余按整列传播
// (scope list:各楼整列须与本楼改动前相同,引擎按 put 逐项对齐)。旧数据里存成单个字符串的列表只按整列传播
export function planListPropagation(r, { listSegs, list, meta = null }) {
  if (!r) return { errors: ["没有改动"] };
  if (r.errors?.length) return { errors: r.errors };
  if (!r.ops?.length) return { errors: [r.hint || "没有改动"] };
  const listKey = encodePathKey(listSegs);
  const oldList = list === undefined ? null : list;
  if (r.extra?.deleteAll) return { plan: { pathKey: listKey, oldValue: oldList, newValue: null, scope: "list", meta, confirms: r.confirms || [] } };
  const itemOps = r.ops.filter((o) => o.item && o.item.kind === "t");
  const others = r.ops.filter((o) => !o.item || o.item.kind !== "t");
  const refs = [...new Set(itemOps.map((o) => String(o.item.id)))];
  if (Array.isArray(list) && refs.length === 1 && !others.length) {
    const ref = refs[0];
    const hit = itemRefs(list).find((x) => x.ref === ref);
    const del = itemOps.some((o) => o.kind === "del");
    const newValue = del ? null : r.extra?.itemNew?.[ref];
    if (hit && (del || newValue !== undefined)) {
      return {
        plan: { pathKey: encodePathKey(listSegs, { atSeg: listSegs.length - 1, kind: "t", id: ref }), oldValue: list[hit.index], newValue, scope: "item", meta, confirms: [] },
      };
    }
  }
  return { plan: { pathKey: listKey, oldValue: oldList, newValue: Array.isArray(r.extra?.final) ? r.extra.final : [], scope: "list", meta, confirms: [] } };
}

// 向后传播的编辑框:spec.build(form) → {el, focus, read() → {plan} | {errors}};先预览涉及的楼号范围,
// 确认后一次写完、只保存一次。预览之后又改了内容,旧预览作废、要重新预览;编辑框以任何方式关闭都作废未提交的令牌
async function openPropagateEditor(env, args, fromMsgId, pathKey, spec) {
  const ctx = spec.ctx ?? floorCtx(env, args, fromMsgId, "old");
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有写入", "warning");
    return null;
  }
  const st = { token: null };
  const dropToken = () => {
    if (!st.token) return;
    try {
      commit.cancelPreviewToken?.(st.token);
    } catch (_e) {
      /* 令牌到期自动作废 */
    }
    st.token = null;
  };
  const s = openEditor(env, {
    msgId: fromMsgId,
    mode: "old",
    expect: ctx.expect,
    kind: "propagate",
    targetKey: `propagate:${pathKey}`,
    title: `仅订正并向后传播:${pathLabel(pathKey)}`,
    iconName: "refresh",
    anchor: args.anchor,
    drawer: false,
    saveText: "预览涉及的楼",
    build: (form) => {
      const inner = spec.build(form);
      const range = h("div", { class: "gp-col", dataset: { gpPropagateRange: "1" } });
      form.onChange(() => {
        if (!st.token) return;
        dropToken();
        range.replaceChildren(h("div", { class: "gp-hint", dataset: { gpStale: "1" } }, "内容已改,请重新预览"));
      });
      const el = h(
        "div",
        { class: "gp-edit", dataset: { gpEdit: "propagate", gpPath: pathKey } },
        h("div", { class: "gp-hint" }, `从 #${fromMsgId} 起逐楼同步:只处理当前格有自有快照的楼(继承楼跳过),值仍等于本楼改动前的旧值才改,遇到已被改写的楼就停,上限 50 楼;整组可一次撤销`),
        spec.hint ? h("div", { class: "gp-hint" }, spec.hint) : null,
        inner.el,
        range,
      );
      return { kind: "propagate", el, focus: () => inner.focus?.(), range, collect: () => inner.read() };
    },
    submit: (sess) => submitPropagation(env, sess, commit, st, { fromMsgId, dropToken }),
  });
  if (s) (s.extraPops ||= []).push({ close: dropToken });
  return s;
}

async function submitPropagation(env, sess, commit, st, { fromMsgId, dropToken }) {
  const got = sess.control.collect();
  if (got?.errors?.length || !got?.plan) {
    showErrors(sess, got?.errors?.length ? got.errors : ["没有改动"]);
    return null;
  }
  const plan = got.plan;
  const m = plan.meta;
  // 删除受保护的字段或整列照常要二次确认(D7 十 1);单项删除不受保护
  const guarded =
    plan.newValue === null &&
    ((plan.scope === "field" && (m?.protectedDelete === "field" || m?.protectedDelete === "whole")) || (plan.scope === "list" && m?.protectedDelete === "whole"));
  let confirmProtected = false;
  if (guarded) {
    const go = await confirmBox(
      env,
      { title: "受保护的删除", lines: [`向后传播将删除受保护的「${pathLabel(plan.pathKey)}」`], confirmText: "确认", tone: "danger", entry: "propagate-protected" },
      sess,
    );
    if (!go) {
      if (!sess.closed) showStatus(sess, "没有写入,编辑框内容保留");
      return null;
    }
    confirmProtected = true;
  }
  dropToken();
  const pre = await commit.propagateForward({ fromMsgId, pathKey: plan.pathKey, oldValue: plan.oldValue, newValue: plan.newValue, preview: true, confirmProtected });
  if (sess.closed) {
    if (pre?.token) commit.cancelPreviewToken?.(pre.token);
    return pre;
  }
  if (!pre?.ok) {
    showErrors(sess, [reasonText(pre)]);
    return pre;
  }
  st.token = pre.token;
  const chat = env.chat();
  const floors = Array.isArray(pre.floors) ? pre.floors : Array.isArray(pre.preview?.floors) ? pre.preview.floors : [];
  const info = describePropagation(chat, fromMsgId, floors, { isOwn: (i) => !!safeReadSlot(env, chat, i)?.own });
  const scopeText = plan.scope === "item" ? "按这一项逐楼同步" : plan.scope === "list" ? "按整列逐楼同步(各楼整列须与本楼改动前相同)" : null;
  // 原生 replaceChildren 会把 null 当文字 "null" 插进去,缺省项先滤掉
  const rangeNodes = [
    scopeText ? h("div", { class: "gp-hint", dataset: { gpScope: plan.scope } }, scopeText) : null,
    h("div", { class: "gp-strong" }, floors.length ? `将订正 ${floors.map((i) => `#${i}`).join("、")}(共 ${floors.length} 楼)` : "没有需要订正的楼"),
    info.skipped.length ? h("div", { class: "gp-hint", dataset: { gpSkipped: info.skipped.join(",") } }, `跳过继承楼 ${info.skipped.map((i) => `#${i}`).join("、")}`) : null,
    pre.capped
      ? h("div", { class: "gp-hint", dataset: { gpCapped: "1" } }, "已达上限 50 楼,之后的楼不改")
      : Number.isInteger(info.stoppedAt)
        ? h("div", { class: "gp-hint", dataset: { gpStopped: String(info.stoppedAt) } }, `#${info.stoppedAt} 的值已被改写,从这里停止`)
        : null,
    button(
      "确认传播",
      async () => {
        if (!st.token || sess.closed) return;
        const tk = st.token;
        st.token = null;
        const res = await commit.commitPreviewToken(tk, {});
        if (res?.ok) {
          sess.written = true;
          closeEditor(sess, "commit");
          const n = Array.isArray(res.floors) ? res.floors.filter((f) => f.ok && f.code !== "unchanged").length : floors.length;
          env.toast(`已向后传播,写入 ${n} 楼`, res.code === "save_unconfirmed" ? "warning" : "success");
        } else {
          // 令牌若仍有效(闸门暂时拦下)可再点确认;已作废的再点会提示过期,关闭编辑框时一并作废
          st.token = tk;
          showErrors(sess, [`${reasonText(res)};可稍后再确认,或重新预览`]);
        }
      },
      { iconName: "confirm", primary: true, entry: "propagate-confirm", disabled: !floors.length },
    ),
  ];
  sess.control.range.replaceChildren(...rangeNodes.filter(Boolean));
  showStatus(sess, "确认范围后点确认传播;改了内容要重新预览");
  return pre;
}

// 字段、子字段与列表项:值编辑器(列表项另可"删除这一项")
function propagateValueEditor(env, args, fromMsgId, pathKey0, d, meta0, t) {
  let pathKey = pathKey0;
  let meta = meta0;
  const isItem = !!d.item;
  let oldValue = args.oldValue !== undefined ? args.oldValue : t.value;
  // 在场追踪按其状态子字段传播(系统子字段每楼各不相同)
  if (!isItem && meta?.type === "obj" && isPlainObject(meta.sub?.状态) && d.segs[d.segs.length - 1] !== "状态") {
    pathKey = encodePathKey([...d.segs, "状态"]);
    oldValue = isPlainObject(oldValue) ? oldValue.状态 : oldValue;
    meta = meta.sub.状态;
  }
  if (meta && isSystemField(meta)) {
    env.toast("系统字段由代码维护,不能向后传播", "info");
    return null;
  }
  return openPropagateEditor(env, args, fromMsgId, pathKey, {
    build: (form) => {
      const ve = C.buildValueEditor({ meta, value: oldValue, form, item: isItem, entityName: d.segs[1] ?? null });
      return {
        el: ve.el,
        focus: () => ve.focusEl?.focus?.(),
        read: () => {
          const r = ve.read();
          if (!r.ok) return { errors: [r.error] };
          if (r.unchanged) return { errors: ["没有改动"] };
          return { plan: { pathKey, oldValue: oldValue ?? null, newValue: r.value, scope: isItem ? "item" : "field", meta, confirms: [] } };
        },
      };
    },
  });
}

// 整列:在本楼的列表上逐项改、删、新增,结果按 planListPropagation 决定按项还是按整列传播
function propagateListEditor(env, args, fromMsgId, pathKey, d, meta, t) {
  const listSegs = d.segs;
  const ctx = floorCtx(env, args, fromMsgId, "old");
  const pick = (v) => (v === undefined || v === null ? null : v);
  const oldValue = pick(args.oldValue) ?? pick(t.value) ?? pick(getAt(ctx.view, listSegs).value);
  // 按整列同步时引擎按 put 逐项对齐:改过的文本项按新项排到末尾;债务按内容配对,改了内容的项按新项写入
  const tail = meta.type === "list_obj" ? ";改了内容的债务项按新项写入,发生时间由各楼重新记录" : ";改过的项排到末尾";
  return openPropagateEditor(env, args, fromMsgId, pathKey, {
    ctx,
    hint: `逐项改、删或新增。只改了一项或只删了一项时按这一项逐楼同步;其余按整列同步(各楼整列须与本楼改动前相同${tail})`,
    build: (form) => {
      const ctl =
        meta.type === "list_obj"
          ? C.buildDebtControl({ listSegs, meta, list: oldValue, form, key: "v", entityName: listSegs[1] ?? null })
          : C.buildListControl({ listSegs, meta, list: oldValue, form, key: "v" });
      return { el: ctl.el, focus: () => ctl.focus?.(), read: () => planListPropagation(ctl.collect(), { listSegs, list: oldValue, meta }) };
    },
  });
}

// 整个条目不整体传播(各楼的整条目几乎不会与本楼完全相同,传一楼就停):列出条目的字段,选一个按字段传播
function propagateFieldPicker(env, args, fromMsgId, d, t) {
  const root = d.segs[0];
  const entity = d.segs[1] ?? t.entity;
  const ctx = floorCtx(env, args, fromMsgId, "old");
  const entry = isPlainObject(t.value) ? t.value : getAt(ctx.view, [root, entity]).value;
  if (!isPlainObject(entry)) {
    env.toast("找不到这个条目,请刷新后重试", "warning");
    return null;
  }
  const fields = propagatableFields(root, entry);
  if (!fields.length) {
    env.toast("这个条目没有可以向后传播的字段", "info");
    return null;
  }
  const base = { ...args, api: env.api, host: env.host, hostId: env.hostId, mode: "old", fromMsgId, msgId: fromMsgId };
  return pickMenu(env, {
    anchor: args.anchor ?? null,
    label: "仅订正并向后传播",
    menu: "propagate-field",
    hint: "整个条目不整体传播;选一个字段逐楼同步",
    items: fields.map(({ field, meta, value }) => {
      const key = encodePathKey([root, entity, field]);
      return {
        label: field,
        entry: "propagate-field",
        field,
        note: C.isBlankValue(value) ? "(空)" : null,
        run: () =>
          propagateDialog({
            ...base,
            pathKey: key,
            oldValue: value ?? null,
            target: { kind: "field", root, group: CHAR_GROUPS.includes(root) ? root : null, entity, field, sub: null, item: null, meta, value, pathKey: key, intent: null },
          }),
      };
    }),
  });
}

// propagateDialog({fromMsgId, pathKey, oldValue, target}):仅订正并向后传播(D7 十 6)。先填新值再预览涉及的楼号
// 范围(上限 50 楼,只处理当前格为自有快照的楼、值仍等于本楼改动前的旧值才同步、遇到已被改写的楼停止),确认后
// 一次写完、只保存一次,整组可一次撤销。
//  · 字段与子字段:值编辑器(在场追踪按其 状态 子字段传播);列表项:值编辑器,另可"删除这一项";
//  · 整列(环境设定、规则设定、别称、锚词、债务):逐项改、删、新增,按 planListPropagation 按项或按整列传播;
//  · 整个条目(角色卡片、档案、簿册行的"…"):先选字段,再按该字段传播
export async function propagateDialog(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const t = args.target || {};
  const fromMsgId = toIdx(args.fromMsgId ?? args.msgId);
  const pathKey = args.pathKey ?? t.pathKey;
  if (fromMsgId === null || typeof pathKey !== "string" || !pathKey) return null;
  const d = decodePathKey(pathKey);
  if (d.entityOp) {
    env.toast("改名记录不能向后传播,请在各楼分别改名", "info");
    return null;
  }
  const def = getModuleDef(d.segs[0]);
  if (!d.item && d.segs.length < 2) {
    env.toast("整个区不能向后传播,请逐字段操作", "info");
    return null;
  }
  if (t.kind === "entity" || t.kind === "row" || (!d.item && def?.kind === "entity_dict" && d.segs.length === 2)) {
    return propagateFieldPicker(env, args, fromMsgId, d, t);
  }
  const meta = metaOfTarget(t) ?? metaOfPath(d.segs);
  if (!d.item && (meta?.type === "list_text" || meta?.type === "list_obj")) return propagateListEditor(env, args, fromMsgId, pathKey, d, meta, t);
  return propagateValueEditor(env, args, fromMsgId, pathKey, d, meta, t);
}

// ------------------------------------------------------------------ 带入手改、恢复淘汰行

// carryBanner({action:"carry"|"dismiss", origin, msgId, expect}):动作函数,返回 CommitResult。
// 带入的来源由 commit 定位(swipe 来源按 origin.from_raw_hash 在同楼找唯一一格;找不到或不唯一、以及重生成来源,
// 用保存的覆盖层副本,并在 warnings 里说明),提示只按它的说明给
export async function carryBanner(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  if (idx === null) return null;
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有写入", "warning");
    return null;
  }
  const expect = isPlainObject(args.expect) ? args.expect : null;
  try {
    if (args.action === "dismiss") {
      const res = await commit.dismissCarry({ msgId: idx, expect });
      sayResult(env, res, "已关闭带入提示");
      return res;
    }
    const res = await commit.carrySwipeEdits({ msgId: idx, expect });
    const notes = (Array.isArray(res?.warnings) ? res.warnings : []).filter((w) => typeof w === "string" && w && w !== "save_deferred");
    sayResult(env, res, notes.length ? `已带入手改(${notes.join(";")})` : "已带入手改");
    return res;
  } catch (err) {
    reportThrown(env, "carry", err);
    env.toast("带入出错,详情已记入事故日志", "error");
    return null;
  }
}

// restoreEvictedAction({module, key, entry, msgId, expect}):按"你"手改走引擎恢复淘汰行,返回 CommitResult
export async function restoreEvictedAction(args = {}) {
  const env = await resolveEnv(args);
  if (!guardV7(env)) return null;
  const idx = toIdx(args.msgId ?? args.vm?.idx);
  const module = args.module ?? args.entry?.module;
  const key = args.key ?? args.entry?.key;
  if (idx === null || !module || !key) return null;
  const commit = await env.getCommit();
  if (!commit) {
    env.toast("提交接口尚未就位,没有写入", "warning");
    return null;
  }
  try {
    const res = await commit.restoreEvicted({ msgId: idx, module, key, expect: isPlainObject(args.expect) ? args.expect : null });
    sayResult(env, res, `已恢复 ${module} › ${key}`);
    return res;
  } catch (err) {
    reportThrown(env, "restore", err);
    env.toast("恢复出错,详情已记入事故日志", "error");
    return null;
  }
}
