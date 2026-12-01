// 「状态追踪」页(2026-11-28 按新面板重做,S1 负责的部分)。
// 页面从上到下:
//   卡A「状态追踪」(#gm-st-a):启用状态追踪 → 新版(v7)核心行宿主 #grudge-v7-core-card(S2 画)→ 回复后先倒计时再更新
//   卡B 宿主 #grudge-v7-modules-card(S2 画整张「附加记录」)
//   卡C 宿主 #grudge-floor-display-card(S2 画整张「正文尾面板」;旧样式模板编辑器由这里生成,经 deps.legacyEditor 交给 S2)
//   卡D「查看和修改状态数据」(#gm-st-d)、卡E「开场白的初始状态」(#gm-st-e)
//   页底「更多设置」(#gm-st-more):状态更新的发送规则 / 状态模型看到什么 / 输出校验 / 主模型怎么拿到状态 /
//     状态校准 / 回滚与备份(宿主 #gm-st-more-rollback,给 S2)/ 旧版(v6)专用
// initStatusSettings() 可以重复调用:第一次画整页;之后(切聊天、切卡、改版本)只刷新本卡、本聊天的部分,
// 全局设置卡里没保存的改动留着。
// 保存规矩:全局设置只改各卡自己负责的键(patchGlobalStatus),不拿打开页面时的旧副本整份写回;
// 本卡设置先改在页面上(卡片标"有改动未保存"),点「保存到本卡」才写进角色卡。
//
// 交给 S2(status_v7_ui.js)的 deps:getV7LoadError、refreshStatusTab、getV7Commit、getV7Runner、runModuleInit、
//   getStatusBusyInfo、legacyEditor(旧样式模板编辑器元素)、saveLegacyBeautify()(把旧样式模板写进本卡,
//   返回 Promise<boolean>)、isLegacyBeautifyDirty()、rollbackHost(更多设置 › 回滚与备份 的宿主元素)。
//   三个 init 函数返回 {refresh} 时,之后切聊天只调 refresh;不返回时换一个新宿主重新挂。
import {
  getStatusSettings,
  saveStatusSettings,
  DEFAULT_STATUS_SETTINGS,
  scanChatForStatus,
  getStatusFromMessage,
  saveStatusToMessage,
  saveRealtimeStatusVariables,
  syncStatusToWorldBook,
  syncStatusWorldbookEntryEnabled,
  previewStatusPayload,
  findBaseStatus,
  triggerManualSync,
  triggerDirectiveUpdate,
  renderGrudgeTemplate,
  executeGCProcess,
  getTargetAIFloor,
} from "./status_logic.js";
import { createAutoNumberSchema } from "./status_zod.js";
import {
  yamlToObject,
  objectToYaml,
  processMacros,
  applyRegexRules,
  createRenderContext,
  smartFixYaml,
  toStatusView,
  hashText,
  normalizeFloorBody,
  reportIncident,
  getContextData,
} from "./utils.js";
import { RegexListComponent } from "./regex_ui.js";
import { openGCManagementModal, writeCardFields, currentCardAvatar } from "./status_gc_ui.js";
import { safeGetChatWorldbookName } from "./worldbook_api.js";
// status_logic 的 v7 新导出(实现期修订七)按名字现取:集成期缺哪个只让对应入口降级并提示,
// 不让整个设置页乃至记恶加载失败
import * as statusLogic from "./status_logic.js";
import { MODULE_ROOTS, META_ROOT } from "./status_roots.js";
import { projectMain, projectGcView, stripModuleRoots } from "./status_project.js";
import { renderStamps } from "./v7/derive.js";
import { DEFAULT_STAMP_REGISTRY, buildEffectiveRegistry } from "./v7/registry.js";
import {
  classifySlot,
  currentSwipeId,
  findLineageBase,
  latestStatusFloor,
  readOwnSnapshot,
  slotBody,
  varsAt,
} from "./v7/lineage.js";
import { getGoalGateCtx } from "./gen_lifecycle.js";
import {
  pauseCountdown,
  resumeCountdown,
  touchCountdownReason,
} from "./status_countdown.js";
import {
  esc,
  scope,
  tag,
  sw,
  num,
  txt,
  sel,
  area,
  btn,
  row,
  subRows,
  card,
  foot,
  saveBtn,
  more,
  sec,
  callout,
  modal,
  openModal,
  closeModal,
  confirm as kitConfirm,
  toast,
  markDirty,
  clearDirty,
} from "./mainpanel/kit.js";
import { onPageShow, isPanelOpen, onPanelClosed } from "./mainpanel/shell.js";

// 悬浮同步按钮的请求状态
let floatingSyncController = null;
let floatingSyncPromise = null;
let floatingSyncCancelDialog = null;
const FLOATING_SYNC_DRAG_THRESHOLD = 5;

// ==========================================
// v7 接线(D0 三 乙 11,D5 四 W3、W5 至 W8,实现期修订七 4、8)
// v7 卡的直接提交一律经 commit / runner;v6 卡原路径不变。新代码(runner、commit、设置卡)只经
// 动态 import 或 status_logic 的实例 Promise 取得,取不到时入口拒绝写入并说明原因
// ==========================================

function slCall(name, ...args) {
  const f = statusLogic[name];
  if (typeof f !== "function") return undefined;
  try {
    return f(...args);
  } catch (e) {
    console.warn(`[记恶] ${name} 调用失败:`, e);
    return undefined;
  }
}

function isV7Card() {
  return slCall("resolveStatusPipeline") === "v7";
}

function toastSafe(level, text, title = "记恶 状态", opts = undefined) {
  try {
    window.toastr?.[level]?.(text, title, opts);
  } catch {
    /* 提示失败不影响操作 */
  }
}

function weakRefOf(obj) {
  return obj && typeof obj === "object" && typeof WeakRef === "function"
    ? new WeakRef(obj)
    : obj;
}

// 格归属判定与 runner、commit 同一口径(实现期修订七 9):清洗按 statusBodyFor,缓存键带状态正则配置指纹,
// 否则同一格的判定缓存会被两种口径来回顶掉
function v7ClsOpts() {
  const bodyFor = statusLogic.statusBodyFor;
  const key = slCall("getStatusBodyKey");
  return {
    bodyOf: (text, idx) => {
      try {
        const f = typeof bodyFor === "function" ? bodyFor(idx) : null;
        return typeof f === "function" ? f(text) : normalizeFloorBody(text);
      } catch {
        return normalizeFloorBody(text);
      }
    },
    bodyKey: typeof key === "string" && key ? `cfg:${key}` : "fn",
  };
}

function stChat() {
  const ctx = SillyTavern.getContext();
  return { ctx, chat: Array.isArray(ctx?.chat) ? ctx.chat : [], chatId: ctx?.chatId ?? null };
}

function lastAiIndex(chat) {
  for (let i = chat.length - 1; i >= 0; i--) {
    if (chat[i] && chat[i].is_user !== true) return i;
  }
  return -1;
}

// 取 commit(与 runner);取不到时不退回 v6 写法:v6 的写入不认覆盖层与锁,会把手改与锁的语义丢掉
async function getV7Instances({ needRunner = false } = {}) {
  let commit = null;
  let runner = null;
  try {
    commit = (await statusLogic.getV7Commit?.()) ?? null;
  } catch {
    commit = null;
  }
  if (needRunner) {
    try {
      runner = (await statusLogic.getV7Runner?.()) ?? null;
    } catch {
      runner = null;
    }
  }
  const ok = !!commit && (!needRunner || !!runner);
  const loadErr = slCall("getV7LoadError");
  return {
    ok,
    commit,
    runner,
    reason: ok ? "" : `新版状态内核用不了${loadErr ? `:${loadErr}` : "(还没接上)"},没有写入`,
  };
}

// 串行锁内执行预览(D0 三 乙 4);锁被占直接返回 busy,不排队
async function runLockedV7(fn) {
  const run = statusLogic.runLockedPreview;
  if (typeof run !== "function") {
    return { ok: false, code: "not_ready", reason: "预览入口还没接上,没有调用模型,也没有写入", token: null, preview: null };
  }
  return run(fn);
}

// 打开编辑或生成预览时记下的 Expect(D0 七 一 5);提交时逐项核对,任一不符拒绝写入并保留草稿
function captureExpect(chat, chatId, idx, mode, own) {
  const m = chat[idx];
  const swId = currentSwipeId(m);
  const data = own?.data ?? varsAt(m, swId)?.grudge_data ?? null;
  const rev = data?.[META_ROOT]?.rev;
  return {
    chatId,
    msgRef: weakRefOf(m),
    swipeId: swId,
    rawHash: hashText(normalizeFloorBody(slotBody(m, swId))),
    slotRef: data,
    floorUid: own?.trustedV7 && own.uid ? own.uid : null,
    rev: Number.isInteger(rev) ? rev : null,
    mode,
  };
}

// 提交结果的提示;返回是否算写成(含无变化与保存未确认)。本批里被引擎丢下的"你"的改动要明说没有生效
function toastCommitResult(res, okText) {
  if (!res) {
    toastSafe("error", "提交接口没有返回结果,没有写入");
    return false;
  }
  if (!res.ok) {
    toastSafe("warning", res.reason || res.code || "没有写入");
    return false;
  }
  if (res.code === "unchanged") {
    toastSafe("info", res.reason || "没有变化");
    return true;
  }
  const lost = (Array.isArray(res.dropped) ? res.dropped : []).filter(
    (d) =>
      d &&
      d.source === "你" &&
      d.policy !== true &&
      d.counted !== false &&
      d.code !== "needs_confirm",
  );
  const parts = [okText || res.reason || "已写入"];
  if (lost.length) {
    const lines = lost
      .slice(0, 4)
      .map((d) => `${d.path || "(路径不明)"}:${dropLabelOf(d.code)}`);
    if (lost.length > 4) lines.push(`等共 ${lost.length} 处`);
    parts.push(`下面这些改动没有生效:${lines.join(";")}`);
  }
  const warn = lost.length > 0 || res.code === "save_unconfirmed";
  toastSafe(warn ? "warning" : "success", parts.join(";"));
  return true;
}

// 丢弃原因码的中文名取自引擎(已加载时);策略码本身就是中文
let v7EngineMod = null;
function dropLabelOf(code) {
  const c = String(code ?? "");
  return v7EngineMod?.DROP_CODES?.[c]?.label ?? c;
}

async function loadV7Engine() {
  if (v7EngineMod) return v7EngineMod;
  v7EngineMod = await import("./v7/engine.js");
  return v7EngineMod;
}

// ---- 设置卡(D8 二)与设置读写模块:动态加载,失败只上报 v7_load,页面其余部分照常 ----
let v7UiPromise = null;
let v7UiLoadReported = false;
function loadV7SettingsUi() {
  if (!v7UiPromise) {
    v7UiPromise = Promise.all([
      import("./status_v7_ui.js"),
      import("./status_v7_settings.js"),
    ])
      .then(([ui, settings]) => ({ ui, settings }))
      .catch((err) => {
        v7UiPromise = null;
        throw err;
      });
  }
  return v7UiPromise;
}

// 与 runner、commit 同一口径的有效注册表:卡上配置 > 全局 > 代码(D1 六)
async function effectiveRegistryNow() {
  let settings = null;
  try {
    settings = (await loadV7SettingsUi()).settings;
  } catch {
    settings = null;
  }
  const read = (fn, dflt) => {
    try {
      return typeof fn === "function" ? fn() : dflt;
    } catch {
      return dflt;
    }
  };
  const active = slCall("getActiveModules");
  return buildEffectiveRegistry({
    cardConfig: read(settings?.getCardModuleConfig, null),
    globalConfig: read(settings?.getGlobalV7Config, null),
    activeModules: Array.isArray(active) ? active : [],
    briefActive: slCall("isBriefActive") === true,
  });
}

// ---- 设置页编辑框的编辑会话(D5 四 W6、W7;实现期修订七 8)----
// 进入编辑即登记进 getStatusBusyInfo().editing,并以 "panel_edit:settings:<种类>:<会话号>" 暂停倒计时:
// 那次抽取要读编辑后的底座。编辑框有输入即续期(闲置 2 分钟由倒计时控制器自动恢复);确认、取消、
// 页面刷新、切聊天时收尾。只在 v7 卡上开会话(v6 编辑框行为不变)
const settingsEditSessions = new Map(); // 种类 → 会话
let settingsEditSeq = 0;
let settingsChatWatchBound = false;

function bindSettingsChatWatch() {
  if (settingsChatWatchBound) return;
  try {
    const ctx = SillyTavern.getContext();
    const ev = ctx?.event_types?.CHAT_CHANGED;
    if (!ctx?.eventSource || !ev) return;
    ctx.eventSource.on(ev, () => closeAllSettingsEditSessions("chat_changed"));
    settingsChatWatchBound = true;
  } catch {
    /* 订阅失败时由页面刷新收尾 */
  }
}

function openSettingsEditSession(kind, msgId, mode) {
  closeSettingsEditSession(kind, "replaced");
  bindSettingsChatWatch();
  const hostId = `settings:${kind}`;
  const s = {
    id: `settings-${kind}-${++settingsEditSeq}`,
    hostId,
    kind,
    msgId,
    mode,
    openedAt: Date.now(),
  };
  s.reason = `panel_edit:${hostId}:${s.id}`;
  settingsEditSessions.set(kind, s);
  try {
    pauseCountdown(s.reason);
  } catch {
    /* 倒计时模块不在 */
  }
  slCall("registerEditing", {
    sessionId: s.id,
    hostId,
    msgId,
    mode,
    openedAt: s.openedAt,
  });
  return s;
}

function touchSettingsEditSession(kind) {
  const s = settingsEditSessions.get(kind);
  if (!s) return;
  try {
    if (!touchCountdownReason(s.reason)) pauseCountdown(s.reason);
  } catch {
    /* 倒计时模块不在 */
  }
}

function closeSettingsEditSession(kind, why = "close") {
  const s = settingsEditSessions.get(kind);
  if (!s) return false;
  settingsEditSessions.delete(kind);
  try {
    resumeCountdown(s.reason);
  } catch {
    /* 倒计时模块不在 */
  }
  // 注销按会话号,与 panel_edit 的写法一致
  slCall("unregisterEditing", s.id);
  s.closedWhy = why;
  return true;
}

function closeAllSettingsEditSessions(why) {
  for (const kind of [...settingsEditSessions.keys()]) closeSettingsEditSession(kind, why);
}

// 页面刷新前的收尾:编辑会话、未提交的 v7 预览令牌(校准结果框)
const tabCleanups = new Set();
function runTabCleanups(why) {
  closeAllSettingsEditSessions(why);
  for (const fn of [...tabCleanups]) {
    tabCleanups.delete(fn);
    try {
      fn(why);
    } catch (e) {
      console.warn("[记恶] 页面收尾出错:", e);
    }
  }
}

// 切聊天或关掉面板时调 onEnd(预览框、校准结果据此作废令牌);返回解除函数
function watchSettingsLifetime(onEnd) {
  let ctx = null;
  try {
    ctx = SillyTavern.getContext();
  } catch {
    ctx = null;
  }
  const eventSource = ctx?.eventSource;
  const chatEvent = ctx?.event_types?.CHAT_CHANGED;
  const onChat = () => onEnd("chat_changed");
  try {
    if (eventSource && chatEvent) eventSource.on(chatEvent, onChat);
  } catch {
    /* 令牌仍由 commit 在切聊天时作废 */
  }
  let offPanel = null;
  try {
    offPanel = onPanelClosed(() => onEnd("panel_closed"));
  } catch {
    offPanel = null;
  }
  return () => {
    try {
      if (eventSource && chatEvent) eventSource.removeListener(chatEvent, onChat);
    } catch {
      /* 解绑失败不影响关闭 */
    }
    try {
      offPanel?.();
    } catch {
      /* 已解绑 */
    }
  };
}

// ==========================================
// 记恶自己的内容弹窗(预览确认、格式修复、提示词预览、同步进行中):用 DOM 拼、动态文字一律 textContent,
// 套新面板的 gm 样式,挂在 body 下;打开期间按键不外溢给酒馆(方向键 swipe、Ctrl+Enter 重生成、Esc 停止生成),
// Esc 等同取消;watch 为真时切聊天或关掉面板也算取消。
// 返回 {root, body, close(value), done};done 在关闭时以 value 兑现
// ==========================================
function mk(tagName, { cls = "", text, attrs = null, style = "" } = {}) {
  const n = document.createElement(tagName);
  if (cls) n.className = cls;
  if (style) n.setAttribute("style", style);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : String(v));
  if (text !== undefined) n.textContent = String(text);
  return n;
}

function stDialog({ title, icon = "fa-circle-question", width = 640, body = null, buttons = [], cls = "", cancelValue = false, watch = true, guardKeys = null }) {
  const mask = mk("div", { cls: `gm-modal-mask gm-theme gm-st-dialog${cls ? " " + cls : ""}` });
  mask.style.display = "grid";
  const box = mk("div", { cls: "gm-modal", attrs: { role: "dialog", "aria-modal": "true" }, style: `width:min(${Number(width) || 640}px, calc(100vw - 24px))` });
  const head = mk("div", { cls: "gm-modal-head" });
  head.append(mk("i", { cls: `fa-solid ${icon}` }), mk("span", { cls: "gm-modal-title", text: title }));
  const bodyEl = mk("div", { cls: "gm-modal-body" });
  if (body) bodyEl.append(body);
  const footEl = mk("div", { cls: "gm-modal-foot" });
  box.append(head, bodyEl);
  if (buttons.length) box.append(footEl);
  mask.append(box);

  let closed = false;
  let releaseKeys = null;
  let stopWatch = null;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const onKey = (e) => {
    if (e.key === "Escape") close(cancelValue);
    e.stopPropagation();
  };
  function close(v) {
    if (closed) return;
    closed = true;
    try {
      stopWatch?.();
    } catch {
      /* 已解绑 */
    }
    try {
      releaseKeys?.();
    } catch {
      /* 已解绑 */
    }
    mask.removeEventListener("keydown", onKey);
    mask.remove();
    resolveDone(v);
  }
  const btnEls = [];
  for (const b of buttons) {
    const el = mk("button", { cls: `gm-btn${b.kind ? " " + b.kind : ""}`, attrs: { type: "button" } });
    el.type = "button";
    if (b.icon) el.append(mk("i", { cls: `fa-solid ${b.icon}` }));
    el.append(document.createTextNode(String(b.text)));
    el.disabled = !!b.disabled;
    el.addEventListener("click", () => {
      if (el.disabled) return;
      if (typeof b.onClick === "function") {
        const r = b.onClick(el);
        if (r === false) return; // 按钮自己处理(比如写入中),不关
      }
      if (Object.hasOwn(b, "value")) close(b.value);
    });
    btnEls.push(el);
    footEl.append(el);
  }
  mask.addEventListener("click", (e) => {
    if (e.target === mask) close(cancelValue);
  });
  document.body.append(mask);
  if (watch) stopWatch = watchSettingsLifetime(() => close(cancelValue));
  if (typeof guardKeys === "function") {
    try {
      releaseKeys = guardKeys(mask, { onEscape: () => close(cancelValue) });
    } catch {
      releaseKeys = null;
    }
  }
  if (!releaseKeys) mask.addEventListener("keydown", onKey);
  (btnEls[0] || mask).focus?.();
  return { root: mask, body: bodyEl, buttons: btnEls, close, done };
}

async function guardKeysFn() {
  try {
    return (await loadV7SettingsUi()).settings.guardModalKeys ?? null;
  } catch {
    return null;
  }
}

// ---- v7 预览确认框(指令改写、基线重置)----
// 字段值一律按纯文本插入;随切聊天或关面板按取消处理(D8 三),调用方据此作废令牌
const CHANGE_KIND_LABELS = { add: "新增", mod: "修改", del: "删除", rename: "改名" };

function previewValueText(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

async function showV7PreviewDialog(titleText, preview, { intro = "", okText = "确认写入" } = {}) {
  const guardKeys = await guardKeysFn();
  const changes = Array.isArray(preview?.changes) ? preview.changes : [];
  const dropped = Array.isArray(preview?.dropped) ? preview.dropped : [];
  const body = mk("div", { cls: "gm-st-preview-body" });
  if (intro) body.append(mk("div", { cls: "gm-dlg-lead gm-st-pre-line", text: intro }));
  if (!changes.length) body.append(mk("div", { cls: "gm-dlg-lead", text: "没有可以写入的变化。" }));
  const list = mk("div", { cls: "gm-st-change-list" });
  for (const c of changes.slice(0, 200)) {
    const r = mk("div", { cls: `gm-st-change ${c?.kind || ""}` });
    r.append(mk("b", { text: `${CHANGE_KIND_LABELS[c?.kind] || c?.kind || ""} ` }));
    r.append(document.createTextNode(String(c?.k ?? "")));
    const after = previewValueText(c?.after);
    if (after) r.append(document.createTextNode(` = ${after.length > 300 ? `${after.slice(0, 300)}…` : after}`));
    list.append(r);
  }
  body.append(list);
  if (changes.length > 200) body.append(mk("div", { cls: "gm-unit", text: `另有 ${changes.length - 200} 项没有列出` }));
  if (dropped.length) {
    const det = mk("details", { cls: "gm-more" });
    det.append(mk("summary", { text: `没采用的行 ${dropped.length} 条` }));
    for (const d of dropped.slice(0, 100)) {
      det.append(mk("div", { cls: "gm-unit gm-st-pre-line", text: `${dropLabelOf(d?.code)} ${d?.path ?? ""}` }));
    }
    body.append(det);
  }
  const dlg = stDialog({
    title: titleText,
    icon: "fa-list-check",
    width: 640,
    body,
    guardKeys,
    buttons: [
      { text: "取消", value: false },
      { text: okText, value: true, kind: "primary", disabled: !changes.length },
    ],
  });
  return dlg.done;
}

// 预览 → 确认 → 按令牌提交(不再调用模型);取消、切聊天、关面板都作废令牌(D5 二-乙 一 10)
async function confirmAndCommitPreview(commit, res, title, { intro = "", okText } = {}) {
  if (!res?.ok || !res.token) {
    toastSafe("warning", `没能生成预览:${res?.reason || res?.code || "原因不明"}`);
    return false;
  }
  const scopeChat = stChat().chatId;
  const confirmed = await showV7PreviewDialog(title, res.preview, { intro, okText });
  if (!confirmed || stChat().chatId !== scopeChat) {
    try {
      commit.cancelPreviewToken?.(res.token);
    } catch {
      /* 令牌已作废 */
    }
    if (confirmed) toastSafe("info", "已经切换了聊天,预览作废,没有写入");
    else toastSafe("info", "已取消,没有写入");
    return false;
  }
  let cr;
  try {
    cr = await commit.commitPreviewToken(res.token, {});
  } catch (e) {
    cr = { ok: false, code: "write_failed", reason: `写入失败:${e?.message || e}` };
  }
  const ok = toastCommitResult(cr);
  // 被闸门暂时拦下时令牌仍有效,但预览框已关、没有地方再提交:作废它,放开它占用的倒计时暂停
  if (!ok) {
    try {
      if (commit.getPreviewToken?.(res.token)) commit.cancelPreviewToken?.(res.token);
    } catch {
      /* 令牌已作废 */
    }
  }
  return ok;
}

const KEEP_DRAFT_HINT = "编辑的内容还留着;状态或目标楼已经变了的话,可以先复制内容再取消,然后重新点编辑";
// 倒计时正指向要编辑的楼:先在倒计时浮窗里处理掉这一轮,再进入编辑
const COUNTDOWN_FIRST_HINT = (idx) =>
  `第 ${idx} 楼正在倒计时等着更新状态,现在编辑会卡住这次更新。请先在倒计时浮窗点"立即更新"或"跳过本轮",再进入编辑`;

// 受保护删除的二次确认(needs_confirm,D4 三):优先用新版设置卡的确认框,取不到时用面板的确认框
async function confirmProtectedDelete(res) {
  const paths = (Array.isArray(res?.dropped) ? res.dropped : [])
    .filter((d) => d?.code === "needs_confirm")
    .map((d) => String(d.path ?? ""))
    .filter(Boolean);
  const detail = paths.length
    ? `涉及:${paths.slice(0, 8).join("、")}${paths.length > 8 ? ` 等共 ${paths.length} 处` : ""}`
    : "";
  try {
    const { ui } = await loadV7SettingsUi();
    if (typeof ui.confirmDialog === "function") {
      return await ui.confirmDialog("这次修改会删掉受保护的内容,确认删除?", {
        detail,
        danger: true,
        okText: "确认删除",
      });
    }
  } catch {
    /* 退回面板的确认框 */
  }
  return kitConfirm({
    title: "这次修改会删掉受保护的内容,确认删除?",
    items: [detail || "涉及受保护的项", "点「取消」不写入,编辑内容留着"],
    okText: "确认删除",
  });
}

// 设置页 YAML 编辑器与楼层管理器的保存(D5 四 W6、W7):以打开编辑时展示的那一份为旧值差分提交,
// 删除受保护内容要二次确认。返回 CommitResult;用户取消或输入不合规时返回 null(已提示)
async function commitV7SnapshotEdit(commit, { msgId, shownView, newView, expect }) {
  if (!newView || typeof newView !== "object" || Array.isArray(newView)) {
    toastSafe("error", "最外层必须是「名字: 内容」这样的键值", "保存失败");
    return null;
  }
  const args = { msgId, shownView, newView, source: "你", expect };
  try {
    let res = await commit.commitSnapshotEdit(args);
    if (res?.code === "needs_confirm") {
      if (!(await confirmProtectedDelete(res))) {
        toastSafe("info", "已取消,没有写入;编辑的内容还留着");
        return null;
      }
      res = await commit.commitSnapshotEdit({ ...args, confirmProtected: true });
    }
    return res ?? { ok: false, code: "write_failed", reason: "提交接口没有返回结果,没有写入" };
  } catch (err) {
    return { ok: false, code: "write_failed", reason: `写入失败:${err?.message || err}` };
  }
}

// ==========================================
// 设置读写(纯函数供测试)
// ==========================================

function isPlainObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// 把 patch 合进设置对象:顶层键整值替换;值是普通对象、原值也是普通对象时只合并给出的子键。返回同一个对象
export function applyStatusPatch(target, patch) {
  if (!isPlainObj(target)) return target;
  for (const [k, v] of Object.entries(patch || {})) {
    if (isPlainObj(v) && isPlainObj(target[k])) target[k] = { ...target[k], ...structuredClone(v) };
    else target[k] = v !== null && typeof v === "object" ? structuredClone(v) : v;
  }
  return target;
}

// 数字框的值:空串返回 empty;0 是合法值;超出范围夹到范围内;不是数字返回 null
export function readIntInput(raw, { min = -Infinity, max = Infinity, empty = null } = {}) {
  const s = String(raw ?? "").trim();
  if (s === "") return empty;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// 旧版状态提示词补齐占位条目:缺「新剧情插入处」补在末尾,缺角色卡信息 / 你的人设补在最前面。返回新数组
export function ensurePromptPlaceholders(rules) {
  const list = Array.isArray(rules) ? structuredClone(rules) : [];
  if (!list.some((r) => r?.content === "{{chat_context}}")) {
    list.push({ role: "user", title: "增量剧情", content: "{{chat_context}}" });
  }
  if (!list.some((r) => r?.type === "user_info")) list.unshift({ type: "user_info", role: "system", enabled: true });
  if (!list.some((r) => r?.type === "char_info")) list.unshift({ type: "char_info", role: "system", enabled: true });
  return list;
}

// 全局状态设置(实时对象;没有时返回缺省值)。只读,别改它
function readGlobalStatus() {
  try {
    const st = SillyTavern.getContext()?.extensionSettings?.grudge_memory_system?.status;
    if (isPlainObj(st)) return st;
  } catch {
    /* 设置还没加载 */
  }
  return DEFAULT_STATUS_SETTINGS;
}

// 只改这几个键:先取实时对象,再改,再写回(毛病 2:不拿打开页面时的旧副本整份写回)
function patchGlobalStatus(patch) {
  try {
    const ctx = SillyTavern.getContext();
    const es = ctx?.extensionSettings;
    if (!es) return false;
    if (!isPlainObj(es.grudge_memory_system)) es.grudge_memory_system = {};
    const root = es.grudge_memory_system;
    const live = isPlainObj(root.status) ? root.status : structuredClone(DEFAULT_STATUS_SETTINGS);
    applyStatusPatch(live, patch);
    saveStatusSettings(live);
    return true;
  } catch (e) {
    console.error("[记恶] 保存状态设置失败:", e);
    reportIncident("status_settings", "global_save_failed", String(e?.stack || e).slice(0, 1500), { keys: Object.keys(patch || {}) });
    toast("error", `设置没存进去:${e?.message || e}`);
    return false;
  }
}

function cardSettingsNow() {
  try {
    return getStatusSettings() || structuredClone(DEFAULT_STATUS_SETTINGS);
  } catch {
    return structuredClone(DEFAULT_STATUS_SETTINGS);
  }
}

function cardExtNow(key) {
  try {
    const ctx = SillyTavern.getContext();
    const id = ctx?.characterId;
    if (id === undefined || id === null || id === "") return null;
    return ctx.characters?.[id]?.data?.extensions?.[key] ?? null;
  } catch {
    return null;
  }
}

function el$(sel) {
  return $(sel)[0] ?? null;
}

// 本卡的暂存:写卡前核对还是不是同一张卡
const staged = {
  avatar: null,
  prompts: [],
  zod: { mode: "ui", rules: [], script_content: "" },
  greetings: {},
  legacy: { enabled: false, template: "" },
  regex: { skip_layer_zero: true, regex_skip_user: false, exclude_user: false, regex_list: [] },
};

// 按卡上的值重读本卡的几块暂存;only 给出时只读这几块(prompts / zod / greetings / legacy)
function loadCardStaged(only = null) {
  const s = cardSettingsNow();
  const want = (k) => !only || only.includes(k);
  staged.avatar = currentCardAvatar();
  if (want("prompts")) staged.prompts = ensurePromptPlaceholders(s.prompt_rules);
  if (want("zod")) {
    const z = s.zod_settings || {};
    staged.zod = {
      mode: z.mode === "script" ? "script" : "ui",
      rules: Array.isArray(z.rules) ? structuredClone(z.rules) : [],
      script_content: String(z.script_content ?? ""),
    };
  }
  if (want("greetings")) staged.greetings = isPlainObj(s.greeting_presets) ? structuredClone(s.greeting_presets) : {};
  if (want("legacy")) {
    const b = s.beautify_settings || {};
    staged.legacy = { enabled: b.enabled === true, template: String(b.template ?? "") };
  }
}

function loadRegexStaged() {
  const r = readGlobalStatus().regex_settings || {};
  staged.regex = {
    skip_layer_zero: r.skip_layer_zero !== undefined ? !!r.skip_layer_zero : true,
    regex_skip_user: !!r.regex_skip_user,
    exclude_user: !!r.exclude_user,
    regex_list: Array.isArray(r.regex_list) ? structuredClone(r.regex_list) : [],
  };
}

// 写本卡前的核对:暂存的内容属于打开页面时那张卡
function stagedCardMismatch() {
  const now = currentCardAvatar();
  if (!now) return "现在没有选中单个角色卡(群聊或没选角色),不能保存到本卡";
  if (staged.avatar && now !== staged.avatar) return "角色卡已经换了,这些改动属于原来那张卡,没有写入";
  return "";
}

async function saveStagedToCard(fields, { okText, cardEl }) {
  const bad = stagedCardMismatch();
  if (bad) {
    toast("warning", bad);
    return false;
  }
  const res = await writeCardFields(fields);
  if (!res.ok) {
    toast("error", `没写进角色卡:${res.reason}。改动还留在页面上,可以再试一次`);
    return false;
  }
  if (cardEl) clearDirty(cardEl);
  toast("success", okText || "已保存到本卡");
  return true;
}

// ==========================================
// 页面骨架
// ==========================================
const HISTORY_MODAL_ID = "grudge-history-modal";
const ZOD_TEST_MODAL_ID = "grudge-zod-test-modal";

function subCard({ id, title, scopeKind, tagHtml = "", desc = "", body = "", footHtml = "" }) {
  return `<div class="gm-card gm-st-sub" id="${esc(id)}">
    <div class="gm-st-sub-head"><div class="gm-sec-title">${esc(title)}${scopeKind ? " " + scope(scopeKind) : ""}${tagHtml}</div>${desc ? `<div class="gm-sec-desc">${desc}</div>` : ""}</div>
    <div class="gm-st-sub-body">${body}</div>
    ${footHtml}
  </div>`;
}

function cardAHtml() {
  const g = readGlobalStatus();
  const on = g.status_enabled === true;
  const panelOn = g.update_management?.panel_enabled === true;
  return card({
    id: "gm-st-a",
    icon: "fa-user-pen",
    title: "状态追踪",
    jump: "状态追踪",
    body:
      row({
        label: "启用状态追踪",
        scope: "global",
        desc: "关掉后,回复后不再更新状态,本聊天世界书里的状态条目也一起停用(预设里的「记恶状态」条目照样发最后一次记下的状态)。下面的设置关着时也能改。",
        ctrl: sw({ id: "status_master_switch", checked: on, instant: true }),
      }) +
      `<div id="gm-st-off-note"${on ? ' style="display:none"' : ""}>${callout("状态追踪现在关着:回复后不会更新状态。", "warn")}</div>` +
      `<div id="grudge-v7-core-card"><div class="gm-row gm-st-v7-wait"><div class="gm-row-text"><div class="gm-row-desc gm-st-v7-msg">正在加载新版(v7)的设置…</div></div></div></div>` +
      row({
        label: "回复后先倒计时再更新",
        scope: "global",
        desc: "开:回复写完先倒计时 5 秒再更新状态,倒计时里可以立即更新或跳过这一轮;最新一楼还没有状态时,右下角会出现一个同步按钮。关:回复写完马上更新状态。",
        ctrl: sw({ id: "status_panel_enabled", checked: panelOn, instant: true }),
      }) +
      // 「倒计时显示在哪」(S2 画)紧挨在上面这行后面
      `<div id="gm-st-v7-countdown-pos"></div>`,
  });
}

function v7HostFallback(id, title, icon, inner = "") {
  return `<div id="${id}">${card({
    icon,
    title,
    cls: "gm-st-v7-fallback",
    sub: `<span class="gm-st-v7-msg">正在加载新版(v7)的设置…</span>`,
    body: inner,
  })}</div>`;
}

function legacyEditorHtml() {
  const L = staged.legacy;
  return `<div id="grudge-legacy-beautify-editor" class="gm-card gm-st-sub gm-st-legacy">
    <div class="gm-st-sub-head"><div class="gm-sec-title">旧样式模板 ${scope("card")}</div><div class="gm-sec-desc">「显示方式」选旧宏或两者时,每条回复末尾按这份模板画状态栏;皮肤选「经典」时面板也用它。</div></div>
    <div class="gm-st-sub-body">
      ${row({
        label: "正文末尾显示旧样式状态栏",
        desc: "只在「显示方式」为旧宏或两者时有用。改了要点下面的「保存到本卡」才生效。",
        ctrl: sw({ id: "toggle_beautify_enabled", checked: L.enabled }),
      })}
      ${row({
        label: "模板(HTML / CSS)",
        stack: true,
        desc: "可以写 HTML 和 CSS。<code>{{status}}</code> 换成整份状态,<code>{{世界.时间}}</code> 这类路径取单项,也支持 <code>{{#each}}</code>、<code>{{#if}}</code>。",
        ctrl: `<div class="gm-btns gm-st-tools">
            <span id="beautify-actions-view" class="gm-btns">
              <input type="file" id="beautify_import_file" accept=".json" style="display:none">
              ${btn({ id: "btn-import-beautify", text: "导入模板", icon: "fa-file-import", small: true, title: "用 JSON 文件替换编辑框里的模板(会先问一句)" })}
              ${btn({ id: "btn-export-beautify", text: "导出模板", icon: "fa-file-export", small: true, title: "把编辑框里的模板下载成 JSON" })}
              ${btn({ id: "btn-beautify-edit", text: "编辑模板", icon: "fa-pen", small: true, title: "解锁模板框" })}
              ${btn({ id: "btn-beautify-preview", text: "预览", icon: "fa-eye", small: true, title: "用当前状态渲染模板看看" })}
            </span>
            <span id="beautify-actions-edit" class="gm-btns" style="display:none">
              ${btn({ id: "btn-beautify-confirm", text: "暂存", icon: "fa-check", small: true, kind: "primary", title: "暂存:先留在页面上,点「保存到本卡」才写进角色卡" })}
              ${btn({ id: "btn-beautify-cancel", text: "取消", icon: "fa-xmark", small: true, title: "还原到编辑前" })}
            </span>
          </div>
          ${area({ id: "beautify-template-input", value: L.template, rows: 8, instant: true, attrs: { disabled: true } })}
          <div id="beautify-preview-container" class="gm-st-beautify-preview" style="display:none"></div>`,
      })}
    </div>
    ${foot({ right: saveBtn({ id: "btn-save-beautify-card", scope: "card", manual: true }) })}
  </div>`;
}

function cardDHtml() {
  return card({
    id: "gm-st-d",
    icon: "fa-file-pen",
    title: "查看和修改状态数据",
    scope: "chat",
    jump: "查看和修改状态数据",
    sub: "整份文字版的查看和修改。日常改一两处,在每条回复末尾的面板里点值直接改更方便。",
    body:
      row({
        label: "当前状态全文",
        stack: true,
        desc: `这个聊天最新的状态;颜色是和它前一份状态比:<span class="gm-st-d-add">绿=新增</span>、<span class="gm-st-d-del">红=删除</span>、<span class="gm-st-d-mod">黄=修改</span>。<span id="gm-st-yaml-hint"></span>`,
        ctrl: `<div class="gm-readout">
            <div class="gm-readout-item"><div class="k">字数</div><div class="v"><span id="val-status-char-count">0</span></div></div>
            <div class="gm-readout-item"><div class="k">状态来自</div><div class="v"><span id="val-source-floor-id">—</span></div></div>
            <div class="gm-readout-item"><div class="k">最新一楼</div><div class="v"><span id="val-current-floor-id">—</span></div></div>
          </div>
          <div id="status-diff-render-view" class="gm-st-diff"><div class="gm-empty">读取中…</div></div>
          ${area({ id: "status-yaml-content", rows: 14, instant: true, attrs: { style: "display:none", disabled: true } })}
          <div class="gm-btns">
            <span id="status-yaml-actions-view" class="gm-btns">
              ${btn({ id: "btn-refresh-status", text: "刷新", icon: "fa-rotate-right", small: true, title: "重新读一遍状态,不调模型" })}
              ${btn({ id: "btn-sync-status", text: "立即同步本楼状态", icon: "fa-cloud-arrow-down", small: true, title: "让状态模型对最新一楼重新提取,花一次调用(会先问一句)" })}
              ${btn({ id: "grudge-btn-edit-status", text: "编辑", icon: "fa-pen", small: true, kind: "primary", title: "直接改状态文字" })}
            </span>
            <span id="status-yaml-actions-edit" class="gm-btns" style="display:none">
              ${btn({ id: "btn-confirm-status", text: "确认写入", icon: "fa-check", small: true, kind: "primary", title: "写进去;格式有错会先给修复建议" })}
              ${btn({ id: "btn-cancel-status", text: "取消", icon: "fa-xmark", small: true, title: "放弃这次编辑" })}
            </span>
          </div>`,
      }) +
      row({
        label: "用一句话改状态",
        stack: true,
        desc: `写一句你想怎么改,状态模型只按这句话改状态,不看剧情。<span id="gm-st-directive-hint"></span>`,
        ctrl: `${area({ id: "status-directive-input", rows: 2, mono: false, instant: true, placeholder: "写你想怎么改状态" })}
          <div class="gm-btns">
            ${btn({ id: "btn-directive-run", text: "执行", icon: "fa-bolt", small: true, kind: "primary" })}
            ${btn({ id: "btn-directive-baseline", text: "一键重置临时状态", icon: "fa-arrow-rotate-left", small: true, kind: "danger" })}
          </div>
          <div class="gm-row-desc" id="gm-st-baseline-desc"></div>`,
      }) +
      row({
        label: "历史楼层",
        stack: true,
        desc: `选一楼查看、修改或删除那一楼存下的状态。<span id="gm-st-hist-hint"></span>`,
        ctrl: `<div class="gm-btns">
            <span id="hist-current-floor-indicator" class="gm-tag info" style="display:none"></span>
            <span id="hist-actions-view" class="gm-btns">
              ${btn({ id: "btn-open-history-modal", text: "选择楼层…", icon: "fa-list-ul", small: true })}
              ${btn({ id: "btn-hist-refresh", text: "刷新", icon: "fa-rotate", small: true, title: "重读这一楼;没选楼时等于「选择楼层…」" })}
              ${btn({ id: "btn-hist-edit", text: "编辑这楼", icon: "fa-pen", small: true, title: "解锁下面的文字框" })}
              ${btn({ id: "btn-hist-delete", text: "删除这楼的状态数据", icon: "fa-trash", small: true, kind: "danger", title: "清空这一楼存下的状态(会先问一句)" })}
            </span>
            <span id="hist-actions-edit" class="gm-btns" style="display:none">
              ${btn({ id: "btn-hist-confirm", text: "确认写入", icon: "fa-check", small: true, kind: "primary", title: "写回这一楼" })}
              ${btn({ id: "btn-hist-cancel", text: "取消", icon: "fa-xmark", small: true, title: "还原并退出编辑" })}
            </span>
          </div>
          ${area({ id: "hist-yaml-content", rows: 8, instant: true, placeholder: "点「选择楼层…」挑一楼来看", attrs: { disabled: true } })}`,
      }),
  });
}

function cardEHtml() {
  return card({
    id: "gm-st-e",
    icon: "fa-flag",
    title: "开场白的初始状态",
    scope: "card",
    jump: "开场白的初始状态",
    sub: "给每个开场白配一份初始状态。新聊天还停在开场白(第 0 楼)时,或者在开场白上左右切换时,记恶把对应的初始状态写进第 0 楼。",
    body:
      row({
        label: "选开场白",
        desc: "改过角色卡的开场白后,点「重读开场白」刷新列表。",
        ctrl: `${sel({ id: "greeting-select", options: [["-1", "读取中…"]], value: "-1", instant: true })}
          <span id="greeting-actions-view" class="gm-btns">
            ${btn({ id: "btn-greeting-refresh", text: "重读开场白", icon: "fa-rotate", small: true, kind: "plain" })}
            ${btn({ id: "btn-greeting-edit", text: "编辑", icon: "fa-pen", small: true })}
          </span>
          <span id="greeting-actions-edit" class="gm-btns" style="display:none">
            ${btn({ id: "btn-greeting-confirm-edit", text: "暂存", icon: "fa-check", small: true, kind: "primary", title: "先留在页面上,最后点「保存所有绑定到角色卡」一起写卡" })}
            ${btn({ id: "btn-greeting-cancel-edit", text: "放弃", icon: "fa-xmark", small: true, title: "还原并退出编辑" })}
          </span>`,
      }) +
      row({
        label: "初始状态文字",
        stack: true,
        desc: "YAML 格式,可以写酒馆宏(比如 <code>{{user}}</code>),写进楼层时再展开。",
        ctrl: area({ id: "greeting-yaml-content", rows: 6, instant: true, placeholder: "这个开场白还没有初始状态;点「编辑」来写", attrs: { disabled: true } }),
      }),
    foot: foot({
      note: "整份覆盖卡上的开场白绑定",
      right: saveBtn({ id: "btn-greeting-save-card", scope: "card", text: "保存所有绑定到角色卡", manual: true }),
    }),
  });
}

function secSendHtml() {
  const um = readGlobalStatus().update_management || {};
  const th = readIntInput(um.char_threshold, { min: 0, empty: "" });
  return subCard({
    id: "gm-st-sec-send",
    title: "状态更新的发送规则",
    scopeKind: "global",
    desc: "什么时候算回复写完了、状态太长时怎么提醒。",
    body:
      row({
        label: "回复结尾标记",
        desc: "回复的最后一个字是句号、问号、叹号、引号、省略号、右括号这类收尾符号时照常更新;不是的话当作回复被截断,这一轮不更新状态。如果你的回复固定以别的标记结尾,填在这里(多个用逗号隔开),以它们结尾的也算写完。留空 = 只认常见收尾符号。",
        ctrl: txt({ id: "status_stop_sequence", value: um.stop_sequence || "", wide: true, placeholder: "比如 <END>" }),
      }) +
      row({
        label: "字数提醒阈值",
        desc: "状态超过这么多字时,右下角的同步按钮变红(那个按钮只在开了「回复后先倒计时再更新」、且最新一楼还没状态时出现)。0 或留空 = 不提醒。",
        ctrl: num({ id: "status_char_threshold", value: th === null ? "" : th, min: 0, step: 100, unit: "字" }),
      }),
    footHtml: foot({ right: saveBtn({ id: "btn-save-update-config" }) }),
  });
}

function secViewHtml() {
  const r = staged.regex;
  return subCard({
    id: "gm-st-sec-view",
    title: "状态模型看到什么",
    scopeKind: "global",
    tagHtml: " " + tag("新旧两版都用", "info"),
    desc: "状态模型每轮读的「新剧情」是上一份状态之后的楼(最多 20 楼),先按下面的规则清洗再送过去;回复里的角色档案块(<code>&lt;chara_sheet&gt;</code>)不管怎么清洗都会保留。",
    body:
      row({
        label: "剧情清洗规则",
        stack: true,
        desc: "提取 = 只保留匹配到的部分,排除 = 删掉匹配到的部分。新版卡判断楼层有没有改过也按清洗后的正文。",
        ctrl: `<div class="gm-btns">${btn({ id: "btn-add-status-regex", text: "添加清洗规则", icon: "fa-plus", small: true })}</div><div id="status_regex_list_container"></div>`,
      }) +
      row({ label: "开场白不清洗", desc: "第 0 楼原样送给状态模型。", ctrl: sw({ id: "status_regex_skip_zero", checked: r.skip_layer_zero }) }) +
      row({ label: "你的发言不清洗", desc: "你发的楼原样送过去,不按上面的规则清洗。", ctrl: sw({ id: "status_regex_skip_user", checked: r.regex_skip_user }) }) +
      row({ label: "不发送你的发言", desc: "只送 AI 的回复,你发的楼不送(开场白不清洗时第 0 楼照送)。", ctrl: sw({ id: "status_regex_exclude_user", checked: r.exclude_user }) }) +
      row({
        label: "看看这次会发什么",
        desc: "只组装、不发送,按已保存的设置。新版卡显示实际发送的六段;旧版卡按「旧版状态提示词」逐条列出。",
        ctrl: btn({ id: "btn-preview-status-prompt", text: "预览", icon: "fa-eye", small: true }),
      }),
    footHtml: foot({ right: saveBtn({ id: "gm-st-view-save" }) }),
  });
}

function secZodHtml() {
  const z = staged.zod;
  return subCard({
    id: "gm-st-sec-zod",
    title: "输出校验",
    scopeKind: "card",
    tagHtml: " " + tag("新旧两版都用", "info"),
    desc: `状态模型的回复写进去之前,先按这里的规则检查一遍,数值超出范围会自动修正。旧版卡检查不过这一轮就不写;新版卡把不合规的项退回原值后照常写入。<span id="gm-st-zod-src"></span>`,
    body:
      row({
        label: "校验方式",
        desc: "图形化规则:一条条填;自定义脚本:自己写 Zod 校验代码。",
        ctrl: `${sel({ id: "zod-mode-select", options: [["ui", "图形化规则"], ["script", "自定义脚本"]], value: z.mode })}
          ${btn({ id: "btn-test-zod-rules", text: "测试规则…", icon: "fa-vial", small: true, title: "拿一段模拟内容试校验,不写数据" })}
          ${btn({ id: "btn-import-zod", text: "导入", icon: "fa-file-import", small: true, title: "用 JSON 替换本卡的校验设置(会先问一句)" })}
          ${btn({ id: "btn-export-zod", text: "导出", icon: "fa-file-export", small: true, title: "下载当前的校验设置" })}
          <input type="file" id="zod_import_file" accept=".json" style="display:none">`,
      }) +
      `<div id="zod-ui-container"${z.mode === "ui" ? "" : ' style="display:none"'}>
        <div id="zod-rules-list" class="gm-st-zrules"></div>
        <div class="gm-btns">${btn({ id: "btn-add-zod-rule", text: "添加校验规则", icon: "fa-plus", small: true })}</div>
      </div>
      <div id="zod-script-container"${z.mode === "script" ? "" : ' style="display:none"'}>
        ${row({
          label: "校验脚本",
          stack: true,
          desc: "自定义的 Zod 校验代码,要 <code>return z.object({...})</code>。平时锁着,点「编辑脚本」再改。",
          ctrl: `<div class="gm-btns">
              <span id="zod-script-actions-view" class="gm-btns">${btn({ id: "btn-zod-script-edit", text: "编辑脚本", icon: "fa-pen", small: true })}</span>
              <span id="zod-script-actions-edit" class="gm-btns" style="display:none">
                ${btn({ id: "btn-zod-script-confirm", text: "暂存", icon: "fa-check", small: true, kind: "primary", title: "先留在页面上,点「保存到本卡」才写进角色卡" })}
                ${btn({ id: "btn-zod-script-cancel", text: "取消", icon: "fa-xmark", small: true, title: "还原脚本" })}
              </span>
            </div>
            ${area({ id: "zod-script-input", value: z.script_content, rows: 10, instant: true, attrs: { disabled: true } })}`,
        })}
      </div>`,
    footHtml: foot({ right: saveBtn({ id: "btn-save-zod-card", scope: "card", manual: true }) }),
  });
}

// 选项文字和记忆检索页一致(对照表第 745 号)
const POSITION_OPTIONS = [
  ["at_depth", "按深度插入"],
  ["before_char", "角色定义之前"],
  ["after_char", "角色定义之后"],
];
const ROLE_OPTIONS = [
  ["system", "系统"],
  ["user", "你"],
  ["assistant", "AI"],
];

function injectCalloutHtml(enabled) {
  return enabled
    ? callout(
        "现在开着:记恶在本聊天的世界书里放一个「[grudge_status]」条目,把状态交给主模型。如果你的预设里也放了「记恶状态」条目(写着 <code>{{GRUDGE_BASE_STATUS}}</code>),状态会发两遍,把这里关掉就行。",
      )
    : callout(
        "现在关着:主模型从你预设里的「记恶状态」条目拿状态(条目里写着 <code>{{GRUDGE_BASE_STATUS}}</code>)。只有不想用预设条目时才打开这里。",
      );
}

function secInjectHtml() {
  const inj = readGlobalStatus().injection_settings || DEFAULT_STATUS_SETTINGS.injection_settings || {};
  const enabled = inj.enabled !== false;
  const pos = ["at_depth", "before_char", "after_char"].includes(inj.position)
    ? inj.position
    : inj.position === "before_character_definition"
      ? "before_char"
      : inj.position === "after_character_definition"
        ? "after_char"
        : "after_char";
  const depth = readIntInput(inj.depth, { min: 0, max: 999, empty: 1 }) ?? 1;
  const order = readIntInput(inj.order, { min: 0, max: 99999, empty: 100 }) ?? 100;
  return subCard({
    id: "gm-st-sec-inject",
    title: "主模型怎么拿到状态",
    scopeKind: "global",
    desc: `<div id="gm-st-inject-callout">${injectCalloutHtml(enabled)}</div>`,
    body:
      row({
        label: "用记恶自带的状态条目",
        desc: "开 = 在本聊天世界书里放状态条目;关 = 改用你在预设里放的「记恶状态」条目。",
        ctrl: sw({ id: "inject-enabled", checked: enabled }),
      }) +
      subRows(
        row({ label: "插在哪里", ctrl: sel({ id: "inject-position", options: POSITION_OPTIONS, value: pos }) }) +
          row({ label: "以谁的身份插入", ctrl: sel({ id: "inject-role", options: ROLE_OPTIONS, value: ["system", "user", "assistant"].includes(inj.role) ? inj.role : "system" }) }) +
          row({ label: "插入深度", desc: "只在「按深度插入」时有用:插在倒数第几条消息前面,0 = 最后。", ctrl: num({ id: "inject-depth", value: depth, min: 0, max: 999, step: 1 }) }) +
          row({ label: "排序", desc: "同一位置有好几个条目时的先后,数越大越靠后(离最新的消息越近)。", ctrl: num({ id: "inject-order", value: order, min: 0, max: 99999, step: 1 }) }) +
          row({
            label: "状态条目模板",
            stack: true,
            desc: "写进世界书条目的文字。状态块用 <code>{{GRUDGE_BASE_STATUS}}</code>;整块读 grudge_data 变量的写法,写进去时会自动换成它。",
            ctrl: `<div class="gm-btns">
                <span id="inject-actions-view" class="gm-btns">${btn({ id: "btn-inject-edit", text: "编辑模板", icon: "fa-pen", small: true, title: "解锁模板框" })}</span>
                <span id="inject-actions-edit" class="gm-btns" style="display:none">
                  ${btn({ id: "btn-inject-confirm", text: "暂存", icon: "fa-check", small: true, kind: "primary", title: "先留在页面上,点「保存并应用」才存(全局)" })}
                  ${btn({ id: "btn-inject-cancel", text: "取消", icon: "fa-xmark", small: true, title: "还原" })}
                </span>
              </div>
              ${area({ id: "inject-template-input", value: inj.template || "", rows: 5, instant: true, attrs: { disabled: true } })}`,
          }),
      ),
    footHtml: foot({ note: "存全局,并更新本聊天的状态条目", right: btn({ id: "btn-inject-save", text: "保存并应用", icon: "fa-floppy-disk", kind: "primary", save: true }) }),
  });
}

function secGcHtml() {
  return `<div class="gm-st-secwrap" id="gm-st-sec-gc">
    ${sec({ title: "状态校准", desc: "让总结模型把整份状态从头整理一遍(状态越记越乱、越来越长时用)。会调一次总结模型,结果先给你看(结果上方写明会写进哪一楼),确认后才写入。" })}
    <div id="gc-actions-main" class="gm-btns">
      ${btn({ id: "btn-gc-manage", text: "校准规则…", icon: "fa-gear", small: true, title: "校准时读哪些剧情、怎么清洗、用什么提示词(存在角色卡里)" })}
      ${btn({ id: "btn-gc-execute", text: "执行校准", icon: "fa-play", small: true, kind: "primary", title: "调一次总结模型,只出结果,不写入" })}
      ${scope("card", "校准规则存在角色卡里")}
    </div>
    <div id="gc-info-bar" class="gm-unit" style="display:none">校准后 <b id="val-gc-char-count">0</b> 字,写进第 <b id="gm-st-gc-target">?</b> 楼</div>
    <div id="gc-diff-preview" class="gm-st-diff" style="display:none"></div>
    ${area({ id: "gc-result-content", rows: 10, instant: true, placeholder: "校准结果", attrs: { style: "display:none", disabled: true } })}
    <div id="gc-actions-result" class="gm-btns" style="display:none">
      ${btn({ id: "btn-gc-edit", text: "编辑结果", icon: "fa-pen", small: true, title: "把对比换成可以改的文字" })}
      ${btn({ id: "btn-gc-apply", text: "写入", icon: "fa-check-double", small: true, kind: "primary", title: "用校准结果替换最新状态楼的状态(会先问一句)" })}
      ${btn({ id: "btn-gc-discard", text: "放弃结果", icon: "fa-trash", small: true, title: "清空结果,不动楼层数据" })}
    </div>
    <div id="gc-actions-edit-confirm" class="gm-btns" style="display:none">
      ${btn({ id: "btn-gc-confirm-edit", text: "完成编辑", icon: "fa-check", small: true, kind: "primary", title: "按改后的内容重新对比,不写入" })}
    </div>
  </div>`;
}

function secRollbackHtml() {
  return `<div class="gm-st-secwrap" id="gm-st-sec-rollback">
    ${sec({ title: "回滚与备份", desc: "退回旧版前的准备、查哪些聊天用过新版、从备份恢复本卡设置、升级本卡到新版。状态追踪关着时也能用。" })}
    <div id="gm-st-more-rollback"></div>
  </div>`;
}

function secLegacyHtml() {
  const jb = String(readGlobalStatus().universal_status_jailbreak ?? "");
  return `<div class="gm-st-secwrap" id="gm-st-sec-legacy">
    ${sec({ title: "旧版(v6)专用", desc: "下面的提示词只对用旧版的卡起作用,新版卡不读。" })}
    ${subCard({
      id: "gm-st-sec-prompts",
      title: "旧版状态提示词",
      scopeKind: "card",
      tagHtml: " " + tag("只对旧版卡有效", "old"),
      desc: `旧版卡按顺序把这些条目拼成发给状态模型的请求:「当前状态插入处」换成当前状态,「新剧情插入处」换成清洗后的新剧情。新版卡不读,只在升级向导里当导入来源。<span id="gm-st-prompts-src"></span>`,
      body: `<div class="gm-btns gm-st-tools">
          ${btn({ id: "btn-add-status-prompt", text: "添加条目", icon: "fa-plus", small: true, title: "在最前面加一条空白条目" })}
          ${btn({ id: "btn-import-status-prompt", text: "导入", icon: "fa-file-import", small: true, title: "用 JSON 替换旧版状态提示词(会先问一句)" })}
          ${btn({ id: "btn-export-status-prompt", text: "导出", icon: "fa-file-export", small: true, title: "下载旧版状态提示词" })}
          <input type="file" id="status_import_prompt_file" accept=".json" style="display:none">
        </div>
        <div id="grudge_status_prompt_list" class="gm-list gm-st-prompts"></div>`,
      footHtml: foot({ note: "不含剧情清洗规则(那是全局的,在「状态模型看到什么」里)", right: saveBtn({ id: "btn-save-prompt-card", scope: "card", manual: true }) }),
    })}
    ${subCard({
      id: "gm-st-sec-jb",
      title: "新卡默认用的破限词",
      scopeKind: "global",
      desc: "卡上没存过旧版状态提示词或校准提示词时,记恶用默认提示词,其中标题以「✨破限词」开头的那一条换成这里的文字;卡上存过的不受影响。新版卡校准时也会用到。留空时:状态提示词用默认里自带的那段;默认校准提示词里那条只是一句占位(旧版卡校准会原样发出,新版卡改用新版自带的破限)。",
      body: area({ id: "gm-st-default-jb", value: jb, rows: 4, placeholder: "留空 = 用默认提示词里自带的" }),
      footHtml: foot({ right: saveBtn({ id: "gm-st-jb-save" }) }),
    })}
  </div>`;
}

function moreHtml() {
  return more({
    id: "gm-st-more",
    big: true,
    title: "更多设置",
    hint: "发送规则 · 状态模型看到什么 · 输出校验 · 主模型怎么拿到状态 · 状态校准 · 回滚与备份 · 旧版专用",
    jump: "更多设置",
    body: secSendHtml() + secViewHtml() + secZodHtml() + secInjectHtml() + secGcHtml() + secRollbackHtml() + secLegacyHtml(),
  });
}

function pageHtml() {
  return (
    cardAHtml() +
    v7HostFallback("grudge-v7-modules-card", "附加记录", "fa-layer-group") +
    v7HostFallback("grudge-floor-display-card", "正文尾面板", "fa-table-cells-large", legacyEditorHtml()) +
    cardDHtml() +
    cardEHtml() +
    moreHtml()
  );
}

// ==========================================
// 初始化:第一次画整页,之后只刷新本卡 / 本聊天的部分
// ==========================================
let pageBuiltFor = null;
let pageShowBound = false;

function pageAlreadyBuilt(container) {
  return pageBuiltFor === container && container.isConnected !== false && $("#gm-st-a").length > 0;
}

function refreshStatusTab() {
  if (document.getElementById("tab-status")) {
    initStatusSettings();
    refreshStatusPanel();
  }
}

export function initStatusSettings() {
  const container = document.getElementById("tab-status");
  if (!container) return;
  // 上一个聊天 / 上一张卡里没提交的编辑会话与预览令牌先收尾(恢复倒计时、注销登记、作废令牌)
  runTabCleanups("rebuild");
  if (!pageAlreadyBuilt(container)) {
    loadCardStaged();
    loadRegexStaged();
    lastChatId = chatIdNow();
    container.innerHTML = pageHtml();
    pageBuiltFor = container;
    bindPage();
  } else {
    refreshScoped();
  }
  initFloatingSyncButton();
  mountV7SettingsCards();
  if (!pageShowBound) {
    pageShowBound = true;
    onPageShow("status", () => {
      refreshStatusPanel();
      if (!greet.editing && !isDirtyEl(el$("#gm-st-e"))) loadCharacterGreetings({ keepPresets: true });
    });
  }
  setTimeout(() => refreshStatusPanel(), 500);
}

function isDirtyEl(node) {
  return !!node?.classList?.contains?.("is-dirty");
}

function bindPage() {
  bindMasterSwitch();
  bindPanelSwitch();
  bindYamlEditor();
  bindDirective();
  bindHistory();
  bindGreetings();
  bindUpdateManagement();
  bindRegexSection();
  bindZod();
  bindInjection();
  bindGc();
  bindPromptList();
  bindJailbreak();
  bindLegacyBeautify();
  bindGlobalEvents();
  refreshPipelineTexts();
  renderStatusList();
  renderZodRules();
  refreshZodSource();
  loadCharacterGreetings({ keepPresets: false });
  refreshStatusPanel();
}

let lastChatId = null;

function chatIdNow() {
  try {
    return SillyTavern.getContext()?.chatId ?? null;
  } catch {
    return null;
  }
}

// 切聊天 / 切卡 / 改版本后:全局卡不动;本聊天的卡(卡D、校准结果)收起编辑态重新读;
// 本卡的几块:换了卡就一律按新卡重读(上一张卡没保存的改动作废);还是同一张卡时,有没保存改动的那块留着,
// 其余按卡上的值重读(别处刚写过卡,比如从备份恢复,这里要跟上)
function refreshScoped() {
  // 卡A 的开关是即时生效的,按实时设置同步一下显示
  const g = readGlobalStatus();
  $("#status_master_switch").prop("checked", g.status_enabled === true);
  $("#gm-st-off-note").toggle(g.status_enabled !== true);
  $("#status_panel_enabled").prop("checked", g.update_management?.panel_enabled === true);
  // 卡D:编辑会话已在 runTabCleanups 里收尾,编辑态一并收起;换了聊天才清掉没执行的那句话
  resetYamlEditor("rebuild");
  resetHistory("rebuild");
  const chatId = chatIdNow();
  if (chatId !== lastChatId) $("#status-directive-input").val("");
  lastChatId = chatId;
  resetGcUiSafe();
  // 本卡
  const cardChanged = currentCardAvatar() !== staged.avatar;
  const keep = (sel) => !cardChanged && isDirtyEl(el$(sel));
  const reload = ["greetings", "zod", "prompts", "legacy"].filter(
    (k) => !keep({ greetings: "#gm-st-e", zod: "#gm-st-sec-zod", prompts: "#gm-st-sec-prompts", legacy: "#grudge-legacy-beautify-editor" }[k]),
  );
  if (reload.length) loadCardStaged(reload);
  if (reload.includes("greetings")) {
    resetGreetingEdit();
    clearDirty(el$("#gm-st-e"));
  }
  loadCharacterGreetings({ keepPresets: true });
  if (reload.includes("zod")) {
    resetZodUi();
    clearDirty(el$("#gm-st-sec-zod"));
  }
  if (reload.includes("prompts")) {
    renderStatusList();
    clearDirty(el$("#gm-st-sec-prompts"));
  }
  refreshPromptSource();
  refreshZodSource();
  if (reload.includes("legacy")) {
    resetLegacyUi();
    clearDirty(el$("#grudge-legacy-beautify-editor"));
  }
  refreshPipelineTexts();
  refreshStatusPanel();
}

// 跟着本卡版本变的说明
function refreshPipelineTexts() {
  const v7 = isV7Card();
  $("#gm-st-yaml-hint").text(
    v7
      ? "编辑改的是最新状态楼(最近一份自己存了状态的楼)。"
      : "编辑后整份覆盖最新一楼 AI 回复的状态。",
  );
  $("#gm-st-directive-hint").text(
    v7 ? "会先给你看改动预览,确认后才写进最新状态楼。" : "会先问一句,确认后直接写进最新一楼 AI 回复(旧版卡没有预览)。",
  );
  $("#gm-st-baseline-desc").text(
    v7
      ? "一键重置临时状态:清掉已离场角色的身体状态、身体详情、妆容这几项临时内容;不调模型,先给你看要删哪些,确认后写进最新状态楼。"
      : "一键重置临时状态:让状态模型清空全部待办,心理动机、情感弧线、当前位置与活动、事件影响记录回到默认;身份、外观、客观关系不动。会调一次状态模型,先问一句再写进最新一楼 AI 回复。",
  );
  $("#gm-st-hist-hint").text(
    v7
      ? "只列自己存了状态的楼;改旧楼只改那一楼,不影响后面的楼;删除后那一楼改为沿用前面的状态,15 秒内可以点提示条撤销。"
      : "改旧楼只改那一楼;删除会清掉那一楼存下的全部状态数据,不能撤销。",
  );
}

// ---- 卡A ----
function bindMasterSwitch() {
  $("#status_master_switch")
    .off("change.gmSt")
    .on("change.gmSt", async function () {
      const isEnabled = !!$(this).prop("checked");
      if (!patchGlobalStatus({ status_enabled: isEnabled })) {
        $(this).prop("checked", !isEnabled);
        return;
      }
      $("#gm-st-off-note").toggle(!isEnabled);
      // 面板据此挂载或拆除宿主(D5 七 3 事件契约)
      try {
        window.dispatchEvent(new CustomEvent("grudge:status_enabled_changed", { detail: { on: isEnabled } }));
      } catch (e) {
        console.warn("[记恶] 派发状态开关事件失败:", e);
      }
      // 关掉时悬浮同步按钮也要收起
      refreshStatusPanel();
      toast(isEnabled ? "success" : "info", isEnabled ? "状态追踪已开启" : "状态追踪已关闭:回复后不再更新状态");
      try {
        await syncStatusWorldbookEntryEnabled(isEnabled);
      } catch (error) {
        console.error("[记恶 Status] 同步世界书条目开关失败:", error);
        toast("warning", "设置已保存,但本聊天世界书里的状态条目没能跟着切换。");
      }
    });
}

function bindPanelSwitch() {
  $("#status_panel_enabled")
    .off("change.gmSt")
    .on("change.gmSt", function () {
      const on = !!$(this).prop("checked");
      if (!patchGlobalStatus({ update_management: { panel_enabled: on } })) {
        $(this).prop("checked", !on);
        return;
      }
      refreshStatusPanel();
      toast("info", on ? "回复后会先倒计时 5 秒再更新状态" : "回复后会马上更新状态");
    });
}

// ---- 设置卡挂载(D8 二;实现期修订七 4)----
const v7Handles = {};

function setV7Message(text) {
  $(".gm-st-v7-msg").text(text);
}

async function mountV7SettingsCards() {
  if (!document.getElementById("grudge-v7-core-card") && !document.getElementById("grudge-floor-display-card")) return;
  let mods;
  try {
    mods = await loadV7SettingsUi();
  } catch (err) {
    console.error("[记恶] v7 设置界面加载失败:", err);
    setV7Message("新版(v7)的设置没加载出来,原因记进了「工具与排查 › 最近的问题」。旧样式模板等其余设置照常可用。");
    if (!v7UiLoadReported) {
      v7UiLoadReported = true;
      reportIncident("v7_load", "settings_ui_load_failed", String(err?.stack || err).slice(0, 2000), {
        pipeline: slCall("resolveStatusPipeline") ?? "v6",
      });
    }
    return;
  }
  const core = document.getElementById("grudge-v7-core-card");
  const modules = document.getElementById("grudge-v7-modules-card");
  const floor = document.getElementById("grudge-floor-display-card");
  if (!core?.isConnected && !modules?.isConnected && !floor?.isConnected) return;
  try {
    mods.settings.setEnabledModulesReader?.(statusLogic.getEnabledStatusModules);
  } catch (e) {
    console.warn("[记恶] 模块开关读取器注入失败:", e);
  }
  // 旧样式模板编辑器可能已经在 S2 的卡里:先取到它,再动宿主
  const legacyEditor = document.getElementById("grudge-legacy-beautify-editor");
  const deps = {
    getV7LoadError: () => slCall("getV7LoadError") ?? null,
    refreshStatusTab,
    getV7Commit: () => statusLogic.getV7Commit?.() ?? Promise.resolve(null),
    getV7Runner: () => statusLogic.getV7Runner?.() ?? Promise.resolve(null),
    // 以 ({module}) 调用:先取 runner 再占锁,把持锁令牌并进参数(实现期修订七 4)
    runModuleInit: async (args) => {
      const { ok, runner, reason } = await getV7Instances({ needRunner: true });
      if (!ok) return { ok: false, code: "not_ready", reason, token: null, preview: null };
      return runLockedV7(({ lockToken } = {}) => runner.runModuleInit({ ...(args || {}), lockToken }));
    },
    legacyEditor,
    saveLegacyBeautify: (opts) => saveLegacyBeautify(opts || {}),
    isLegacyBeautifyDirty: () => isDirtyEl(document.getElementById("grudge-legacy-beautify-editor")),
    rollbackHost: document.getElementById("gm-st-more-rollback"),
  };
  if (typeof statusLogic.getStatusBusyInfo === "function") {
    deps.getStatusBusyInfo = statusLogic.getStatusBusyInfo;
  }
  // S2 的三个 init 可以重复调用:同一个宿主只刷新、不重复绑事件(见 status_v7_ui.js 文件头),切聊天时照样再调一遍
  const mountOne = (name, hostId, fn) => {
    const host = document.getElementById(hostId);
    if (!host?.isConnected || typeof fn !== "function") return;
    try {
      v7Handles[name] = { host, handle: fn(host, deps) };
    } catch (err) {
      console.error(`[记恶] ${name} 卡挂载失败:`, err);
      reportIncident("v7_load", `settings_card_${name}_failed`, String(err?.stack || err).slice(0, 2000), null);
    }
  };
  mountOne("status_core", "grudge-v7-core-card", mods.ui.initStatusCoreCard);
  mountOne("aux_books", "grudge-v7-modules-card", mods.ui.initModulesCard);
  mountOne("floor_display", "grudge-floor-display-card", mods.ui.initFloorDisplayCard);
  // 卡C 没画成(出错)时旧样式模板编辑器不能丢:放回卡C 宿主里
  const floorHost = document.getElementById("grudge-floor-display-card");
  if (legacyEditor && !legacyEditor.isConnected && floorHost) floorHost.append(legacyEditor);
}

// ==========================================
// 卡D:当前状态全文
// ==========================================
const YAML_EMPTY_HEAD = "# 这个聊天还没有状态";

// 现在这个聊天的状态在哪、目标楼有没有自己的状态(刷新面板、悬浮按钮、同步确认共用)
function computeStatusView() {
  const context = SillyTavern.getContext();
  if (!context.chatId || !window.TavernHelper) return { hasChat: false };
  const allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", { include_swipes: false });
  const g = readGlobalStatus();
  const out = {
    hasChat: true,
    currentId: "—",
    sourceText: "还没有",
    finalStatusObj: {},
    sourceFloorIdForDiff: -1,
    showSyncBtn: false,
    targetId: null,
    hasOwnData: false,
    noV7Snapshot: false,
  };
  // v7 卡按格归属判定取最新状态楼(克隆来的数据不算本层,D5 四 W6);v6 卡为 null,沿用原判定
  const v7Latest = isV7Card() ? latestStatusFloor(Array.isArray(context.chat) ? context.chat : [], v7ClsOpts()) : null;
  out.noV7Snapshot = v7Latest !== null && v7Latest < 0;
  if (!allMsgs || allMsgs.length === 0) return out;
  out.currentId = `第 ${allMsgs[allMsgs.length - 1].message_id} 楼`;
  const targetAiMsg = getTargetAIFloor();
  if (!targetAiMsg) {
    out.sourceText = "等 AI 回复";
    return out;
  }
  const targetAiId = targetAiMsg.message_id;
  out.targetId = targetAiId;
  const currentVars = window.TavernHelper.getVariables({ type: "message", message_id: targetAiId });
  // 只剩系统根(本楼 $meta)算没有数据
  const hasOwnData =
    v7Latest !== null
      ? v7Latest === Number(targetAiId)
      : !!(currentVars && currentVars.grudge_data && Object.keys(toStatusView(currentVars.grudge_data)).length > 0);
  out.hasOwnData = hasOwnData;
  if (hasOwnData) {
    out.finalStatusObj = toStatusView(currentVars.grudge_data);
    out.sourceText = `第 ${targetAiId} 楼(本楼)`;
    out.sourceFloorIdForDiff = targetAiId;
  } else {
    // 目标楼没有自己的状态:回溯找底座(继承);v7 卡即最新状态楼
    const base =
      v7Latest === null
        ? findBaseStatus(targetAiId)
        : v7Latest >= 0
          ? { id: v7Latest, data: varsAt(context.chat[v7Latest], currentSwipeId(context.chat[v7Latest]))?.grudge_data ?? {} }
          : { id: -1, data: {} };
    if (base.id !== -1) {
      out.finalStatusObj = toStatusView(base.data);
      out.sourceText = `第 ${base.id} 楼(沿用)`;
      out.sourceFloorIdForDiff = base.id;
    }
    if (g.update_management?.panel_enabled === true && g.status_enabled === true) out.showSyncBtn = true;
  }
  return out;
}

function updateFloatingSyncButton(view, yamlLen) {
  const $syncBtn = $("#grudge-floating-sync-btn");
  if ($syncBtn.length === 0) return;
  if (view?.showSyncBtn) {
    const threshold = parseInt(readGlobalStatus().update_management?.char_threshold, 10);
    const isOverLimit = !isNaN(threshold) && threshold > 0 && yamlLen > threshold;
    if (isOverLimit) {
      $syncBtn.css({ "background-color": "#ef4444", "border-color": "#dc2626", "box-shadow": "0 0 10px rgba(239, 68, 68, 0.6)" });
      $syncBtn.attr("title", `状态已有 ${yamlLen} 字,超过提醒值 ${threshold}。可以点这里同步本楼状态,之后建议去「更多设置 › 状态校准」整理一下(按住可拖动)`);
    } else {
      $syncBtn.css({ "background-color": "", "border-color": "", "box-shadow": "" });
      $syncBtn.attr("title", "立即同步本楼状态:这一楼还没有状态,点一下提取(会先问一句;按住可拖动)");
    }
    // 请求中保持转圈;不在请求时才换回云朵
    if ($syncBtn.find && !isFloatingSyncRequestActive()) $syncBtn.find("i").attr("class", "fa-solid fa-cloud-arrow-up");
    $syncBtn.css("display", "flex").removeClass("grudge-spin-out").addClass("grudge-fade-in");
  } else {
    $syncBtn.removeClass("grudge-fade-in").addClass("grudge-spin-out").fadeOut(200);
    $syncBtn.css({ "background-color": "", "border-color": "", "box-shadow": "" });
  }
}

/**
 * 【导出】刷新状态面板:当前状态全文、读数、悬浮同步按钮。供 index.js 和 logic 模块调用。
 * 面板关着时只管悬浮按钮(那是面板外的),全文与对比等打开状态页时再算
 */
export function refreshStatusPanel() {
  const $textarea = $("#status-yaml-content");
  if ($textarea.length === 0) return;
  let view;
  try {
    view = computeStatusView();
  } catch (e) {
    console.error("[记恶] 刷新状态面板出错:", e);
    $("#val-source-floor-id").text("出错");
    return;
  }
  if (!view.hasChat) {
    if (!settingsEditSessions.has("yaml")) {
      $textarea.val("");
      $("#val-status-char-count").text("0");
    }
    $textarea.attr("placeholder", "还没打开聊天");
    $("#val-source-floor-id").text("—");
    $("#val-current-floor-id").text("—");
    $("#status-diff-render-view").html(`<div class="gm-empty">还没打开聊天</div>`);
    updateFloatingSyncButton(null, 0);
    return;
  }
  const hasData = Object.keys(view.finalStatusObj).length > 0;
  const yamlStr = hasData ? objectToYaml(view.finalStatusObj).trim() : `${YAML_EMPTY_HEAD}\n# 点「立即同步本楼状态」生成第一份`;
  updateFloatingSyncButton(view, yamlStr.length);
  if (!isPanelOpen()) return;

  // 新版卡编辑会话进行中不覆盖编辑框:草稿要留到确认或取消(拒写时保留草稿)
  if (!settingsEditSessions.has("yaml") && !yamlState.editing) {
    $textarea.val(yamlStr);
    $("#val-status-char-count").text(String(yamlStr.length));
  }
  // 字数超过「字数提醒阈值」时标红(0 或留空不提醒)
  const threshold = parseInt(readGlobalStatus().update_management?.char_threshold, 10);
  $("#val-status-char-count")
    .toggleClass("gm-st-over", hasData && Number.isFinite(threshold) && threshold > 0 && yamlStr.length > threshold)
    .attr("title", Number.isFinite(threshold) && threshold > 0 ? `提醒阈值 ${threshold} 字(在「更多设置 › 状态更新的发送规则」里改)` : "没设字数提醒阈值");
  $("#val-current-floor-id").text(view.currentId);
  $("#val-source-floor-id").text(view.sourceText);
  // 新版卡:本聊天没有任何自有快照时编辑按钮禁用,提示先同步(D5 四 W6);旧版卡不受影响
  $("#grudge-btn-edit-status")
    .prop("disabled", view.noV7Snapshot)
    .attr("title", view.noV7Snapshot ? "本聊天还没有状态,请先点「立即同步本楼状态」" : "直接改状态文字");

  const $diffView = $("#status-diff-render-view");
  if (hasData) {
    // 和它前一份状态比
    let oldStatusObj = {};
    if (view.sourceFloorIdForDiff !== -1) {
      try {
        const validFloors = scanChatForStatus();
        const idx = validFloors.findIndex((f) => String(f.id) === String(view.sourceFloorIdForDiff));
        if (idx !== -1 && idx + 1 < validFloors.length) {
          const prevVars = window.TavernHelper.getVariables({ type: "message", message_id: validFloors[idx + 1].id });
          oldStatusObj = prevVars && prevVars.grudge_data ? prevVars.grudge_data : {};
        }
      } catch (e) {
        console.warn("[记恶] 读前一份状态失败:", e);
      }
    }
    $diffView.html(generateDiffHtml(oldStatusObj, view.finalStatusObj));
  } else {
    $diffView.html(`<div class="gm-empty">这个聊天还没有状态。点「立即同步本楼状态」生成第一份。</div>`);
  }
}

function showYamlFixPreviewModal(originalStr, fixedStr, reason, onConfirm) {
  const body = mk("div", { cls: "gm-st-yamlfix" });
  body.append(mk("div", { cls: "gm-dlg-lead", text: `格式有错,记恶试着自动修好了(${reason})。看看修好的对不对;确认后按修好的内容写入。` }));
  const cols = mk("div", { cls: "gm-st-yamlfix-cols" });
  const left = mk("div", { cls: "gm-st-yamlfix-col" });
  left.append(mk("div", { cls: "gm-unit", text: "你原来写的" }));
  const ta1 = mk("textarea", { cls: "gm-textarea", attrs: { rows: 12, disabled: true } });
  ta1.value = originalStr;
  left.append(ta1);
  const right = mk("div", { cls: "gm-st-yamlfix-col" });
  right.append(mk("div", { cls: "gm-unit", text: "修好的内容(还可以再改)" }));
  const ta2 = mk("textarea", { cls: "gm-textarea", attrs: { rows: 12, id: "grudge-yaml-fixed-preview" } });
  ta2.value = fixedStr;
  right.append(ta2);
  cols.append(left, right);
  body.append(cols);
  let busy = false;
  const dlg = stDialog({
    title: "格式修复建议",
    icon: "fa-triangle-exclamation",
    width: 820,
    body,
    buttons: [
      { text: "返回修改", value: false },
      {
        text: "按修好的内容写入",
        kind: "primary",
        onClick: (b) => {
          if (busy) return false;
          busy = true;
          b.disabled = true;
          Promise.resolve(onConfirm(String(ta2.value ?? "")))
            .catch((e) => toast("error", `写入失败:${e?.message || e}`))
            .finally(() => dlg.close(true));
          return false;
        },
      },
    ],
  });
}

const yamlState = { v7: null, editing: false }; // v7: {idx, shownView, expect, commit}

function endYamlV7(why) {
  if (!yamlState.v7) return;
  yamlState.v7 = null;
  closeSettingsEditSession("yaml", why);
}

function exitYamlEditMode() {
  yamlState.editing = false;
  $("#status-yaml-actions-edit").hide();
  $("#status-yaml-actions-view").css("display", "flex");
  $("#status-yaml-content").hide().prop("disabled", true);
  $("#status-diff-render-view").show();
}

function resetYamlEditor(why) {
  endYamlV7(why);
  exitYamlEditMode();
}

function enterYamlEditUi() {
  const $textarea = $("#status-yaml-content");
  let currentContent = String($textarea.val() ?? "");
  if (currentContent.startsWith(YAML_EMPTY_HEAD)) {
    currentContent = "";
    $textarea.val("");
  }
  $textarea.data("original", currentContent); // 缓存原始值
  yamlState.editing = true;
  $("#status-yaml-actions-view").hide();
  $("#status-yaml-actions-edit").css("display", "flex");
  $("#status-diff-render-view").hide();
  $textarea.show().prop("disabled", false).focus();
  try {
    $textarea[0].setSelectionRange(0, 0);
    $textarea[0].scrollTop = 0;
  } catch {
    /* 不支持选区时无所谓 */
  }
}

async function beginV7YamlEdit() {
  const { ok, commit, reason } = await getV7Instances();
  if (!ok) {
    toastSafe("error", reason);
    return;
  }
  const target = commit.resolveDirectTarget?.() ?? null;
  if (!target?.ok) {
    toastSafe(
      "warning",
      target?.code === "no_status_floor"
        ? "本聊天还没有状态,请先点「立即同步本楼状态」生成状态后再编辑"
        : target?.reason || "没有可以编辑的状态楼",
    );
    return;
  }
  const { chat, chatId } = stChat();
  const idx = target.idx;
  const own = readOwnSnapshot(chat, idx, currentSwipeId(chat[idx]), v7ClsOpts());
  if (!own) {
    toastSafe("warning", "最新状态楼的状态读不出来,请刷新后重试");
    return;
  }
  // 倒计时指向的就是这一楼(续写后的那几秒):编辑会话会把它暂停,提交又被 blocked_countdown 拦下,
  // 两头卡住。这时不开会话、不暂停倒计时,先让用户处理倒计时(D5 七 2 只放行倒计时指向别的楼的编辑)
  const gate = commit.isFloorWriteBlocked?.(idx, { mode: "latest" });
  if (gate?.code === "blocked_countdown") {
    toastSafe("warning", COUNTDOWN_FIRST_HINT(idx));
    return;
  }
  const shownView = toStatusView(own.data);
  yamlState.v7 = { idx, shownView, expect: captureExpect(chat, chatId, idx, "latest", own), commit };
  const yamlStr = Object.keys(shownView).length > 0 ? objectToYaml(shownView).trim() : "";
  $("#status-yaml-content").val(yamlStr);
  $("#val-status-char-count").text(String(yamlStr.length));
  enterYamlEditUi();
  openSettingsEditSession("yaml", idx, "latest");
  if (idx !== lastAiIndex(chat)) toastSafe("info", `会写进最新状态楼:第 ${idx} 楼`);
  if (gate?.blocked) {
    toastSafe("warning", `现在不能写入:${gate.reason || gate.code};编辑的内容会留着,稍后再点确认写入`);
  }
}

// 返回是否写成;拒写时保留编辑框内容。解析失败走原来的智能修复与报错,这里只处理已解析出的对象
async function finishV7YamlEdit(newView, { yamlText = null } = {}) {
  const st = yamlState.v7;
  if (!st) return false;
  const res = await commitV7SnapshotEdit(st.commit, {
    msgId: st.idx,
    shownView: st.shownView,
    newView,
    expect: st.expect,
  });
  if (!res || yamlState.v7 !== st) return false;
  if (!toastCommitResult(res, `已写进最新状态楼(第 ${st.idx} 楼)`)) {
    toastSafe("info", KEEP_DRAFT_HINT);
    return false;
  }
  if (yamlText !== null) $("#status-yaml-content").val(yamlText);
  endYamlV7("commit");
  exitYamlEditMode();
  setTimeout(() => refreshStatusPanel(), 500);
  return true;
}

// 手动同步前的确认(设置页按钮、悬浮按钮共用;正文尾面板那处归主会话,毛病 89)。返回 true 才调模型
async function askManualSync(source) {
  const target = getTargetAIFloor();
  if (!target) {
    toast("warning", "没找到可以同步的 AI 回复");
    return false;
  }
  const id = target.message_id;
  let hasOwn = false;
  try {
    hasOwn = !!computeStatusView().hasOwnData;
  } catch {
    hasOwn = false;
  }
  const items = ["会调一次状态模型(花一次调用)"];
  items.push(hasOwn ? `用模型的结果替换第 ${id} 楼现有的状态` : `第 ${id} 楼现在还没有自己的状态,结果写进这一楼`);
  items.push("写进去以后想改回,可以在「历史楼层」里改这一楼,或删掉这一楼的状态数据");
  return kitConfirm({
    title: hasOwn ? "重新提取本楼状态?" : "现在提取本楼状态?",
    items,
    okText: "开始提取",
    danger: false,
  });
}

function bindYamlEditor() {
  const $textarea = $("#status-yaml-content");
  bindYamlAutoIndent($textarea);
  $textarea.off("input.grudgeEditSession").on("input.grudgeEditSession", () => {
    if (yamlState.v7) touchSettingsEditSession("yaml");
    $("#val-status-char-count").text(String($textarea.val() ?? "").length);
  });

  $("#btn-sync-status")
    .off("click.gmSt")
    .on("click.gmSt", async function (e) {
      e?.preventDefault?.();
      if (!(await askManualSync("settings"))) return;
      const $icon = $(this).find("i");
      $icon.removeClass("fa-cloud-arrow-down").addClass("fa-spinner fa-spin");
      try {
        const success = await triggerManualSync();
        refreshStatusPanel();
        if (success) toast("success", "本楼状态已同步");
        // 失败时底层已经弹过提示
      } catch (err) {
        toast("error", `同步失败:${err?.message || err}`);
      } finally {
        $icon.removeClass("fa-spinner fa-spin").addClass("fa-cloud-arrow-down");
      }
    });

  $("#btn-refresh-status")
    .off("click.gmSt")
    .on("click.gmSt", function (e) {
      e?.preventDefault?.();
      refreshStatusPanel();
      // 只在亲手点的时候提示(脚本触发时 originalEvent 为空)
      if (e && e.originalEvent && !e.isTrigger) toast("success", "状态已刷新");
    });

  $("#grudge-btn-edit-status")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      if (isV7Card()) {
        await beginV7YamlEdit();
        return;
      }
      refreshStatusPanel();
      enterYamlEditUi();
    });

  $("#btn-cancel-status")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      $textarea.val($textarea.data("original"));
      endYamlV7("cancel");
      exitYamlEditMode();
      refreshStatusPanel();
    });

  $("#btn-confirm-status")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      const yamlStr = String($textarea.val() ?? "");
      try {
        const statusObj = yamlToObject(yamlStr);
        if (!statusObj) throw new Error("内容是空的,或者格式不对");
        if (yamlState.v7) {
          await finishV7YamlEdit(statusObj);
          return;
        }
        await saveRealtimeStatusVariables({ grudge_data: statusObj });
        toast("success", "状态已写入");
        exitYamlEditMode();
        setTimeout(() => refreshStatusPanel(), 500);
      } catch (err) {
        console.warn("[记恶] YAML 解析失败,尝试自动修复…", err);
        const fixResult = smartFixYaml(yamlStr);
        if (fixResult.success) {
          showYamlFixPreviewModal(yamlStr, fixResult.fixedStr, fixResult.reason, async (confirmedYaml) => {
            const finalObj = yamlToObject(confirmedYaml);
            if (yamlState.v7) {
              // 修复结果先放回编辑框:拒写时用户在修复后的内容上继续改
              $textarea.val(confirmedYaml);
              await finishV7YamlEdit(finalObj, { yamlText: confirmedYaml });
              return;
            }
            await saveRealtimeStatusVariables({ grudge_data: finalObj });
            $textarea.val(confirmedYaml);
            toast("success", "已按修好的内容写入");
            exitYamlEditMode();
            setTimeout(() => refreshStatusPanel(), 500);
          });
          return;
        }
        toastSafe("error", describeYamlError(err, yamlStr), "保存失败", { timeOut: 7000 });
      }
    });
}

// js-yaml 的报错翻成"第几行、哪个名字附近"
function describeYamlError(err, yamlStr) {
  if (err?.mark && err.mark.line !== undefined) {
    const lineNum = err.mark.line + 1;
    const lines = yamlStr.split("\n");
    const extractKey = (lineText) => {
      if (!lineText) return "";
      const m = lineText.match(/^[\s-]*([^:]+):/);
      return m ? m[1].trim() : lineText.trim().substring(0, 10) + "...";
    };
    const currentKey = extractKey(lines[err.mark.line]);
    const prevKey = err.mark.line > 0 ? extractKey(lines[err.mark.line - 1]) : "";
    const where = prevKey ? `【${prevKey}】或【${currentKey}】` : `【${currentKey}】`;
    return `第 ${lineNum} 行格式有错,请检查 ${where} 附近的空格或缩进`;
  }
  const lineMatch = String(err?.message || "").match(/at line (\d+)/i) || String(err?.message || "").match(/line: (\d+)/i);
  if (lineMatch) return `第 ${lineMatch[1]} 行格式有错,请检查缩进,或冒号后面是不是少了空格`;
  return `格式有错:${err?.message || err}`;
}

/**
 * 为文本框绑定 YAML 自动缩进:回车沿用上一行缩进(冒号结尾多缩两格),Tab 变两个空格
 */
function bindYamlAutoIndent($textarea) {
  $textarea.off("keydown.yamlIndent").on("keydown.yamlIndent", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      const elx = this;
      const start = elx.selectionStart;
      const end = elx.selectionEnd;
      const val = elx.value;
      const lineStart = val.lastIndexOf("\n", start - 1) + 1;
      const currentLine = val.substring(lineStart, start);
      const match = currentLine.match(/^[\s]+/);
      let indentSpaces = match ? match[0] : "";
      if (currentLine.trim().endsWith(":")) indentSpaces += "  ";
      const textToInsert = "\n" + indentSpaces;
      elx.value = val.substring(0, start) + textToInsert + val.substring(end);
      elx.selectionStart = elx.selectionEnd = start + textToInsert.length;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const elx = this;
      const start = elx.selectionStart;
      const end = elx.selectionEnd;
      const val = elx.value;
      elx.value = val.substring(0, start) + "  " + val.substring(end);
      elx.selectionStart = elx.selectionEnd = start + 2;
    }
  });
}

// ==========================================
// 卡D:用一句话改状态、一键重置临时状态
// ==========================================
const BASELINE_DIRECTIVE =
  "执行基线重置:清空全部待办事务;将每位角色的心理动机、情感弧线、当前位置与活动、以及由已发生事件造成的历史影响记录,全部恢复为未被任何事件影响时的基础默认状态;角色身份、外观、客观既有关系保持原样;不得虚构任何新事件。";

// W3(v7 卡):指令一律先预览(增删改与被拦原因),确认后按令牌提交,不再调用模型;
// 预览在串行锁内执行,锁被占直接提示稍后(不排队)
async function runV7Directive(text) {
  const { ok, commit, runner, reason } = await getV7Instances({ needRunner: true });
  if (!ok) {
    toastSafe("error", reason);
    return false;
  }
  const res = await runLockedV7(({ lockToken } = {}) => runner.runDirectivePreview({ text, lockToken }));
  return confirmAndCommitPreview(commit, res, "按你的话改状态:改动预览");
}

// W3(v7 卡):一键重置换成确定性基线重置(D4 十六):引擎按字段表算出变更行,不调用模型;
// 经 commit.previewDirect 预览(来源 重置),确认后按令牌提交
async function runV7BaselineReset() {
  const { ok, commit, reason } = await getV7Instances();
  if (!ok) {
    toastSafe("error", reason);
    return false;
  }
  let engine;
  try {
    engine = await loadV7Engine();
  } catch (err) {
    toastSafe("error", `新版引擎加载失败:${err?.message || err}`);
    return false;
  }
  const target = commit.resolveDirectTarget?.() ?? null;
  if (!target?.ok) {
    toastSafe("warning", target?.reason || "本聊天还没有状态");
    return false;
  }
  const { chat, chatId } = stChat();
  const idx = target.idx;
  const own = readOwnSnapshot(chat, idx, currentSwipeId(chat[idx]), v7ClsOpts());
  if (!own) {
    toastSafe("warning", "最新状态楼的状态读不出来,请刷新后重试");
    return false;
  }
  const registry = await effectiveRegistryNow();
  const ops = engine.buildBaselineResetOps(own.data, registry);
  if (!Array.isArray(ops) || !ops.length) {
    toastSafe("info", "没有需要重置的内容");
    return false;
  }
  const res = await commit.previewDirect({
    msgId: idx,
    mode: "latest",
    ops,
    metaOps: [],
    source: "重置",
    purpose: "reset",
    expect: captureExpect(chat, chatId, idx, "latest", own),
  });
  return confirmAndCommitPreview(commit, res, "一键重置临时状态:改动预览", {
    intro: `不调用模型:清掉已离场角色的临时内容。会写进最新状态楼(第 ${idx} 楼),下面是要写入的改动。`,
  });
}

async function withDirectiveButtons(fn) {
  const $b = $("#btn-directive-run, #btn-directive-baseline");
  $b.prop("disabled", true);
  try {
    return await fn();
  } catch (err) {
    toast("error", `执行失败:${err?.message || err}`);
    return false;
  } finally {
    $b.prop("disabled", false);
  }
}

async function runDirective(text) {
  return withDirectiveButtons(async () => {
    if (isV7Card()) return runV7Directive(text);
    const ok = await triggerDirectiveUpdate(text);
    if (ok) toastSafe("success", "已按你的话改好状态");
    return ok;
  });
}

function bindDirective() {
  // 委托写法:按钮所在的卡刷新也不用重绑
  $(document)
    .off("click.grudgeDirective", "#btn-directive-run")
    .on("click.grudgeDirective", "#btn-directive-run", async () => {
      const val = String($("#status-directive-input").val() || "").trim();
      if (!val) {
        toast("warning", "先写一句你想怎么改");
        return;
      }
      if (!isV7Card()) {
        const target = getTargetAIFloor();
        const ok = await kitConfirm({
          title: "按这句话改状态?",
          items: [
            "会调一次状态模型,它只按你这句话改状态,不看剧情",
            `结果直接写进最新一楼 AI 回复${target ? `(第 ${target.message_id} 楼)` : ""},旧版卡没有预览`,
            "想改回,可以在「历史楼层」里改这一楼",
          ],
          okText: "执行",
          danger: false,
        });
        if (!ok) return;
      }
      await runDirective(val);
    });
  $(document)
    .off("click.grudgeDirective", "#btn-directive-baseline")
    .on("click.grudgeDirective", "#btn-directive-baseline", async () => {
      // v7 卡:预览框就是确认
      if (isV7Card()) {
        await withDirectiveButtons(runV7BaselineReset);
        return;
      }
      const target = getTargetAIFloor();
      const ok = await kitConfirm({
        title: "一键重置临时状态?",
        items: [
          "清空全部待办",
          "心理动机、情感弧线、当前位置与活动、事件影响记录回到默认",
          "身份、外观、客观关系不动",
          `会调一次状态模型,结果写进最新一楼 AI 回复${target ? `(第 ${target.message_id} 楼)` : ""}`,
          "想改回,可以在「历史楼层」里改这一楼",
        ],
        okText: "重置",
      });
      if (!ok) return;
      await runDirective(BASELINE_DIRECTIVE);
    });
}

// ==========================================
// 卡D:历史楼层
// ==========================================
const hist = { floorId: null, v7: null, v7Edit: false, temp: "" }; // v7: {idx, shownView, expect}

function endHistV7Edit(why) {
  if (!hist.v7Edit) return;
  hist.v7Edit = false;
  closeSettingsEditSession("floor", why);
}

function updateHistoryActionState() {
  const has = hist.floorId !== null;
  $("#btn-hist-edit").prop("disabled", !has);
  $("#btn-hist-delete").prop("disabled", !has);
}

function clearSelectedHistoryFloor() {
  hist.floorId = null;
  hist.v7 = null;
  hist.temp = "";
  $("#hist-current-floor-indicator").hide().text("");
  $("#hist-yaml-content").val("").prop("disabled", true);
  updateHistoryActionState();
}

function exitHistEditMode() {
  $("#hist-actions-edit").hide();
  $("#hist-actions-view").css("display", "flex");
  $("#hist-yaml-content").prop("disabled", true);
}

function resetHistory(why) {
  endHistV7Edit(why);
  exitHistEditMode();
  clearSelectedHistoryFloor();
  closeModal(HISTORY_MODAL_ID);
}

function listFloorsForManager() {
  const floors = scanChatForStatus();
  if (!isV7Card()) return floors;
  const { chat } = stChat();
  const cls = v7ClsOpts();
  return floors.filter((f) => {
    const idx = Number(f.id);
    const m = chat[idx];
    if (!Number.isInteger(idx) || !m) return false;
    return classifySlot(chat, idx, currentSwipeId(m), cls).kind === "own";
  });
}

function ensureHistoryModal() {
  if (document.getElementById(HISTORY_MODAL_ID)) return;
  document.body.insertAdjacentHTML(
    "beforeend",
    modal({
      id: HISTORY_MODAL_ID,
      title: "选择历史楼层",
      icon: "fa-clock-rotate-left",
      width: 520,
      body: `<div class="gm-unit" style="margin-bottom:6px">列出存了状态的楼,点一楼载入。</div><div id="history-list-container" class="gm-list gm-st-hist-list"><div class="gm-list-empty">读取中…</div></div>`,
    }),
  );
}

function historyPreviewText(preview) {
  const m = String(preview ?? "").match(/^\{\s*(.*?)\.\.\.\s*\}$/);
  if (m) return `含:${m[1].split(/,\s*/).join("、")}…`;
  return String(preview ?? "");
}

function renderHistoryList(floors) {
  const $list = $("#history-list-container");
  $list.empty();
  if (!floors.length) {
    $list.html(`<div class="gm-list-empty">这个聊天里还没有存了状态的楼</div>`);
    return;
  }
  floors
    .sort((a, b) => b.id - a.id)
    .forEach((floor) => {
      const who = String(floor.role || "").toLowerCase() === "user" ? "你" : "AI";
      const $item = $(
        `<div class="gm-list-row gm-st-hist-item" data-floor="${esc(floor.id)}" role="button" tabindex="0"><span class="gm-st-hist-no">第 ${esc(floor.id)} 楼</span>${tag(who)}<span class="gm-grow gm-st-hist-preview">${esc(historyPreviewText(floor.preview))}</span></div>`,
      );
      $item.on("click", async (e) => {
        e?.preventDefault?.();
        await loadFloorStatus(floor.id);
        closeModal(HISTORY_MODAL_ID);
      });
      $list.append($item);
    });
}

function openHistoryModal() {
  ensureHistoryModal();
  openModal(HISTORY_MODAL_ID);
  renderHistoryList(listFloorsForManager());
}

// v7:按自有快照载入,记下展示的视图与该楼的 Expect(保存与删除都以它核对)
function loadFloorStatusV7(floorId) {
  const { chat, chatId } = stChat();
  const idx = Number(floorId);
  const m = Number.isInteger(idx) ? chat[idx] : null;
  const cls = v7ClsOpts();
  const own = m ? readOwnSnapshot(chat, idx, currentSwipeId(m), cls) : null;
  hist.v7 = null;
  if (!own) {
    toast("warning", `第 ${floorId} 楼没有自己存的状态`);
    return false;
  }
  const shownView = toStatusView(own.data);
  const mode = latestStatusFloor(chat, cls) === idx ? "latest" : "old";
  hist.v7 = { idx, shownView, expect: captureExpect(chat, chatId, idx, mode, own) };
  $("#hist-yaml-content").val(objectToYaml(shownView)).prop("disabled", true);
  hist.floorId = idx;
  $("#hist-current-floor-indicator").text(`第 ${idx} 楼${mode === "old" ? "(旧楼:保存只改这一楼)" : "(最新状态楼)"}`).show();
  updateHistoryActionState();
  return true;
}

async function loadFloorStatus(floorId) {
  try {
    if (isV7Card()) return loadFloorStatusV7(floorId);
    hist.v7 = null;
    const statusData = getStatusFromMessage(floorId);
    if (!statusData?.grudge_data || Object.keys(toStatusView(statusData.grudge_data)).length === 0) {
      toast("warning", `第 ${floorId} 楼没有存状态数据`);
      return false;
    }
    // 系统根不进编辑框;保存时由 saveStatusToMessage 挂回本楼 $meta
    $("#hist-yaml-content").val(objectToYaml(toStatusView(statusData.grudge_data))).prop("disabled", true);
    hist.floorId = floorId;
    $("#hist-current-floor-indicator").text(`第 ${floorId} 楼`).show();
    updateHistoryActionState();
    return true;
  } catch (e) {
    toast("error", "读这一楼的状态失败");
    console.error(e);
    return false;
  }
}

async function refreshHistoryFloorMessage(floorId) {
  if (!window.TavernHelper?.setChatMessages) return;
  await window.TavernHelper.setChatMessages([{ message_id: floorId }]);
}

// v7 删除撤销:会话内存里的原整份数据与原种子(undoClearFloor)
async function undoClearV7(commit, handle, idx) {
  let res;
  try {
    res = await commit.undoClearFloor(handle);
  } catch (err) {
    toastSafe("error", `撤销失败:${err?.message || err}`);
    return;
  }
  toastCommitResult(res, `已恢复第 ${idx} 楼的状态`);
  setTimeout(() => refreshStatusPanel(), 50);
}

// W8:只清该格业务数据并留下 cleared 种子,该楼退回继承、之后的抽取沿用它的锁;可撤销
async function deleteFloorV7() {
  const st = hist.v7;
  if (!st || st.idx !== Number(hist.floorId)) {
    toast("warning", "请重新选择楼层后再删除");
    return;
  }
  const { ok, commit, reason } = await getV7Instances();
  if (!ok) {
    toastSafe("error", reason);
    return;
  }
  let res;
  try {
    res = await commit.clearFloorBusiness({ msgId: st.idx, swipeId: st.expect.swipeId, expect: st.expect });
  } catch (err) {
    toastSafe("error", `删除失败:${err?.message || err}`);
    return;
  }
  if (!res?.ok) {
    toastSafe("warning", `没有删除:${res?.reason || res?.code || "原因不明"}`);
    return;
  }
  endHistV7Edit("cleared");
  exitHistEditMode();
  clearSelectedHistoryFloor();
  const handle = res.undoHandle;
  toastSafe(
    res.code === "save_unconfirmed" ? "warning" : "success",
    `已清空第 ${st.idx} 楼的状态,这一楼改为沿用前面的状态${res.code === "save_unconfirmed" ? "(保存还没确认)" : ""}${handle ? "。点这里撤销" : ""}`,
    "记恶 状态",
    handle ? { timeOut: 15000, extendedTimeOut: 5000, onclick: () => undoClearV7(commit, handle, st.idx) } : undefined,
  );
  setTimeout(() => refreshStatusPanel(), 50);
}

// v7 保存:选中楼为最新状态楼时同 YAML 编辑器(mode latest);旧楼为仅订正本楼(mode old)
async function saveFloorV7(newObj) {
  const st = hist.v7;
  if (!st || st.idx !== Number(hist.floorId)) {
    toast("warning", "请重新选择楼层后再保存");
    return;
  }
  const { ok, commit, reason } = await getV7Instances();
  if (!ok) {
    toastSafe("error", reason);
    return;
  }
  const res = await commitV7SnapshotEdit(commit, { msgId: st.idx, shownView: st.shownView, newView: newObj, expect: st.expect });
  if (!res || hist.v7 !== st) return;
  const okText = st.expect.mode === "old" ? `已改好第 ${st.idx} 楼(只改这一楼,不影响后面的楼)` : `已更新第 ${st.idx} 楼的状态`;
  if (!toastCommitResult(res, okText)) {
    toastSafe("info", KEEP_DRAFT_HINT);
    return;
  }
  endHistV7Edit("commit");
  exitHistEditMode();
  // 以写入后的快照重新载入:之后再编辑或删除按新的 Expect 核对
  loadFloorStatusV7(st.idx);
  setTimeout(() => refreshStatusPanel(), 50);
}

function bindHistory() {
  const $textarea = $("#hist-yaml-content");
  bindYamlAutoIndent($textarea);
  $textarea.off("input.grudgeEditSession").on("input.grudgeEditSession", () => {
    if (hist.v7Edit) touchSettingsEditSession("floor");
  });
  updateHistoryActionState();

  $("#btn-open-history-modal")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      openHistoryModal();
    });

  $("#btn-hist-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      if (hist.floorId === null) {
        toast("warning", "先点「选择楼层…」挑一楼");
        return;
      }
      // v7:进入编辑时按此刻的快照重新载入(载入之后被抽取改写过的,编辑的就是新的那一份),并登记编辑会话。
      // 倒计时指向的就是这一楼时不开会话(会话会暂停倒计时,提交又被 blocked_countdown 拦下)
      if (isV7Card()) {
        if (!loadFloorStatusV7(hist.floorId) || !hist.v7) return;
        const gate = slCall("isFloorWriteBlocked", hist.v7.idx, { mode: hist.v7.expect.mode });
        if (gate?.code === "blocked_countdown") {
          toastSafe("warning", COUNTDOWN_FIRST_HINT(hist.v7.idx));
          return;
        }
        openSettingsEditSession("floor", hist.v7.idx, hist.v7.expect.mode);
        hist.v7Edit = true;
      }
      hist.temp = String($textarea.val() ?? "");
      $("#hist-actions-view").hide();
      $("#hist-actions-edit").css("display", "flex");
      $textarea.prop("disabled", false).focus();
    });

  $("#btn-hist-delete")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      if (hist.floorId === null) {
        toast("warning", "先点「选择楼层…」挑一楼");
        return;
      }
      const id = hist.floorId;
      const v7 = isV7Card();
      // 毛病 11:旧版卡以前不问就整楼删掉;现在两版都先问
      const ok = await kitConfirm({
        title: `删除第 ${id} 楼的状态数据?`,
        items: v7
          ? [`清空第 ${id} 楼存下的状态;你在这一楼加的锁会留给之后的更新用`, "这一楼改为沿用前面楼层的状态", "删除后 15 秒内可以点提示条撤销"]
          : [`清空第 ${id} 楼存下的全部状态数据`, "这一楼之后改为沿用前面楼层的状态", "不能撤销"],
        okText: "删除",
      });
      if (!ok || hist.floorId !== id) return;
      if (v7) {
        await deleteFloorV7();
        return;
      }
      try {
        const result = await window.TavernHelper.deleteVariable("grudge_data", { type: "message", message_id: id });
        if (result && result.delete_occurred === false) {
          toast("warning", `第 ${id} 楼没有存状态数据`);
          return;
        }
        await refreshHistoryFloorMessage(id);
        exitHistEditMode();
        clearSelectedHistoryFloor();
        toast("success", `已删除第 ${id} 楼的状态数据`);
        setTimeout(() => refreshStatusPanel(), 50);
      } catch (err) {
        toast("error", `删除失败:${err?.message || err}`);
        console.error(err);
      }
    });

  $("#btn-hist-cancel")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      $textarea.val(hist.temp);
      endHistV7Edit("cancel");
      exitHistEditMode();
    });

  $("#btn-hist-confirm")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      if (hist.floorId === null) return;
      const newYaml = String($textarea.val() ?? "");
      try {
        const newObj = yamlToObject(newYaml);
        if (!newObj) throw new Error("格式不对,或者内容是空的");
        if (hist.v7Edit) {
          await saveFloorV7(newObj);
          return;
        }
        const saved = await saveStatusToMessage(hist.floorId, { grudge_data: newObj }, "manual_ui");
        if (saved === false) throw new Error("没写进去(原因记进了诊断日志)");
        toast("success", `已更新第 ${hist.floorId} 楼的状态`);
        // 改历史楼也可能影响当前显示的沿用状态
        setTimeout(() => refreshStatusPanel(), 50);
        exitHistEditMode();
      } catch (err) {
        toast("error", `保存失败:${err?.message || err}`);
      }
    });

  $("#btn-hist-refresh")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      if (hist.floorId !== null) {
        loadFloorStatus(hist.floorId);
        toast("success", "已重读这一楼");
      } else {
        openHistoryModal();
      }
    });
}

// ==========================================
// 卡E:开场白的初始状态(本卡)
// ==========================================
const greet = { editing: false, temp: "" };

function exitGreetingEdit() {
  greet.editing = false;
  $("#greeting-actions-edit").hide();
  $("#greeting-actions-view").css("display", "flex");
  $("#greeting-yaml-content").prop("disabled", true);
}

function resetGreetingEdit() {
  if (greet.editing) $("#greeting-yaml-content").val(greet.temp);
  exitGreetingEdit();
}

function showGreetingPreset(val) {
  const $ta = $("#greeting-yaml-content");
  if (val === "-1" || val === null || val === undefined) {
    $ta.val("");
    $("#btn-greeting-edit").prop("disabled", true);
    return;
  }
  $("#btn-greeting-edit").prop("disabled", false);
  const presetData = staged.greetings[val] || {};
  $ta.val(Object.keys(presetData).length > 0 ? objectToYaml(presetData) : "");
}

// keepPresets:只刷新开场白列表,页面上暂存的初始状态不动
function loadCharacterGreetings({ keepPresets = true } = {}) {
  const $select = $("#greeting-select");
  const currentVal = $select.val();
  const context = SillyTavern.getContext();
  const charId = context.characterId;
  if (charId === undefined || charId === null || !context.characters?.[charId]) {
    $select.html(`<option value="-1">没有选中单个角色卡</option>`);
    showGreetingPreset("-1");
    return;
  }
  try {
    const charData = context.characters[charId];
    const short = (s) => {
      const t = String(s || "").replace(/\s+/g, " ").trim();
      return t.length > 40 ? t.slice(0, 40) + "…" : t;
    };
    let optionsHtml = `<option value="0" title="${esc(charData.first_mes || "")}">开场白:${esc(short(charData.first_mes))}</option>`;
    const alts = charData.data && Array.isArray(charData.data.alternate_greetings) ? charData.data.alternate_greetings : [];
    alts.forEach((alt, idx) => {
      optionsHtml += `<option value="${idx + 1}" title="${esc(alt || "")}">备选开场白 ${idx + 1}:${esc(short(alt))}</option>`;
    });
    $select.html(optionsHtml);
    if (!keepPresets) {
      const s = cardSettingsNow();
      staged.greetings = isPlainObj(s.greeting_presets) ? structuredClone(s.greeting_presets) : {};
    }
    const keep = currentVal && $select.find(`option[value="${currentVal}"]`).length > 0;
    $select.val(keep ? currentVal : "0");
    showGreetingPreset(String($select.val() ?? "0"));
  } catch (e) {
    console.error(e);
    $select.html(`<option value="-1">读开场白失败</option>`);
    showGreetingPreset("-1");
  }
}

// 把编辑框里的 YAML 解析成对象;宏标签先藏起来,免得 # 被当注释
function parseGreetingYaml(text) {
  let safeYaml = String(text ?? "");
  if (safeYaml.includes("{{")) {
    safeYaml = safeYaml.replace(/\{\{/g, "__GRUDGE_MACRO_OPEN__").replace(/\}\}/g, "__GRUDGE_MACRO_CLOSE__");
  }
  const parsed = safeYaml.trim() ? yamlToObject(safeYaml) : {};
  const restore = (obj) => {
    if (typeof obj === "string") return obj.replace(/__GRUDGE_MACRO_OPEN__/g, "{{").replace(/__GRUDGE_MACRO_CLOSE__/g, "}}");
    if (Array.isArray(obj)) return obj.map(restore);
    if (obj && typeof obj === "object") {
      const out = {};
      for (const k of Object.keys(obj)) out[k.replace(/__GRUDGE_MACRO_OPEN__/g, "{{").replace(/__GRUDGE_MACRO_CLOSE__/g, "}}")] = restore(obj[k]);
      return out;
    }
    return obj;
  };
  return restore(parsed);
}

function bindGreetings() {
  bindYamlAutoIndent($("#greeting-yaml-content"));
  $("#greeting-select")
    .off("change.gmSt")
    .on("change.gmSt", function () {
      if (greet.editing) resetGreetingEdit();
      showGreetingPreset(String($(this).val() ?? "-1"));
    });
  $("#btn-greeting-refresh")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      if (greet.editing) resetGreetingEdit();
      loadCharacterGreetings({ keepPresets: true });
      toast("info", "开场白列表已重读;页面上暂存的初始状态还在");
    });
  $("#btn-greeting-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      const $ta = $("#greeting-yaml-content");
      greet.temp = String($ta.val() ?? "");
      greet.editing = true;
      $("#greeting-actions-view").hide();
      $("#greeting-actions-edit").css("display", "flex");
      $ta.prop("disabled", false).focus();
    });
  $("#btn-greeting-cancel-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      resetGreetingEdit();
    });
  $("#btn-greeting-confirm-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      const idx = String($("#greeting-select").val() ?? "-1");
      const text = String($("#greeting-yaml-content").val() ?? "");
      try {
        const obj = parseGreetingYaml(text);
        if (text.trim() && !obj) throw new Error("格式不对");
        staged.greetings[idx] = obj || {};
        exitGreetingEdit();
        markDirty(el$("#gm-st-e"));
        toast("info", "已暂存这个开场白的初始状态;点「保存所有绑定到角色卡」才写进角色卡");
      } catch (err) {
        console.error(err);
        toast("error", `YAML 读不懂:${err?.message || err}`);
      }
    });
  $("#btn-greeting-save-card")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      if (greet.editing) {
        toast("warning", "还在编辑:先点「暂存」或「放弃」");
        return;
      }
      // 只写角色卡;以前另写的全局副本从来没人读,不再写(inv_5 备注二-1)
      await saveStagedToCard({ grudge_greeting_presets: structuredClone(staged.greetings) }, { okText: "开场白的初始状态已保存到本卡", cardEl: el$("#gm-st-e") });
    });
}

// ==========================================
// 更多设置 › 状态更新的发送规则(全局)
// ==========================================
function bindUpdateManagement() {
  $("#btn-save-update-config")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      const stop = String($("#status_stop_sequence").val() ?? "");
      const th = readIntInput($("#status_char_threshold").val(), { min: 0, empty: "" });
      if (th === null) {
        toast("warning", "字数提醒阈值要填数字(0 或留空 = 不提醒),这一项没存");
        return;
      }
      if (!patchGlobalStatus({ update_management: { stop_sequence: stop, char_threshold: th } })) return;
      $("#status_char_threshold").val(th === "" ? "" : String(th));
      toast("success", "发送规则已保存(全局)");
      refreshStatusPanel();
    });
}

// ==========================================
// 更多设置 › 状态模型看到什么(全局)
// ==========================================
let regexComponent = null;

function bindRegexSection() {
  regexComponent = new RegexListComponent(
    "status_regex_list_container",
    () => staged.regex.regex_list,
    (newList) => {
      staged.regex.regex_list = newList;
      markDirty(el$("#gm-st-sec-view"));
    },
  );
  regexComponent.render();
  $("#btn-add-status-regex")
    .off("click.gmSt")
    .on("click.gmSt", async () => {
      // 毛病 98 / 44:改用共用的「添加清洗规则」小窗(每次新开一份,带正则检查,取消关得掉)
      await regexComponent.promptAdd("状态模型的剧情清洗规则");
    });
  const bindToggle = (id, key) =>
    $(id)
      .off("change.gmSt")
      .on("change.gmSt", function () {
        staged.regex[key] = !!$(this).prop("checked");
      });
  bindToggle("#status_regex_skip_zero", "skip_layer_zero");
  bindToggle("#status_regex_skip_user", "regex_skip_user");
  bindToggle("#status_regex_exclude_user", "exclude_user");
  $("#gm-st-view-save")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      if (
        !patchGlobalStatus({
          regex_settings: {
            skip_layer_zero: !!staged.regex.skip_layer_zero,
            regex_skip_user: !!staged.regex.regex_skip_user,
            exclude_user: !!staged.regex.exclude_user,
            regex_list: structuredClone(staged.regex.regex_list),
          },
        })
      )
        return;
      toast("success", "状态模型的剧情清洗设置已保存(全局)");
    });
  $("#btn-preview-status-prompt")
    .off("click.gmSt")
    .on("click.gmSt", () => showStatusPreviewModal());
}

// ==========================================
// 更多设置 › 输出校验(本卡)
// ==========================================
function refreshZodSource() {
  $("#gm-st-zod-src").text(cardExtNow("grudge_zod_config") ? "这是这张卡自己存的校验设置。" : "这张卡还没存过校验设置,下面是默认设置。");
}

function setZodModeUi(mode) {
  if (mode === "ui") {
    $("#zod-ui-container").show();
    $("#zod-script-container").hide();
  } else {
    $("#zod-ui-container").hide();
    $("#zod-script-container").show();
  }
}

const zodUi = { scriptEditing: false, tempScript: "" };

function exitZodScriptEdit() {
  zodUi.scriptEditing = false;
  $("#zod-script-actions-edit").hide();
  $("#zod-script-actions-view").css("display", "flex");
  $("#zod-script-input").prop("disabled", true);
}

function resetZodUi() {
  exitZodScriptEdit();
  $("#zod-mode-select").val(staged.zod.mode);
  $("#zod-script-input").val(staged.zod.script_content);
  setZodModeUi(staged.zod.mode);
  renderZodRules();
  refreshZodSource();
}

function zodRuleRowHtml(rule) {
  let constraint = "";
  if (rule.type === "number") {
    constraint = `<div class="gm-st-zrule-args">
      <label class="gm-unit">最小值 <input type="number" class="gm-input num rule-min" value="${esc(rule.min ?? "")}" placeholder="不限"></label>
      <label class="gm-unit">最大值 <input type="number" class="gm-input num rule-max" value="${esc(rule.max ?? "")}" placeholder="不限"></label>
      <label class="gm-unit">单次最多变 ± <input type="number" class="gm-input num rule-delta" value="${esc(rule.delta ?? "")}" placeholder="不限"></label>
    </div>`;
  } else if (rule.type === "string") {
    constraint = `<div class="gm-st-zrule-args"><label class="gm-unit gm-grow">允许的文字值 <input type="text" class="gm-input wide rule-enum" value="${esc(rule.enum || "")}" placeholder="逗号隔开,留空不限"></label></div>`;
  } else if (rule.type === "boolean") {
    constraint = `<div class="gm-st-zrule-args gm-unit">只检查是或否,没有别的参数。</div>`;
  }
  return `<div class="gm-list-row gm-st-zrule">
    <div class="gm-st-zrule-top">
      <input type="text" class="gm-input rule-path" value="${esc(rule.path || "")}" placeholder="检查状态里哪一项,可用 _user / _char 代指">
      <select class="gm-select rule-type" title="换类型会清掉这一行的限制">
        <option value="number"${rule.type === "number" ? " selected" : ""}>数值</option>
        <option value="string"${rule.type === "string" ? " selected" : ""}>文字</option>
        <option value="boolean"${rule.type === "boolean" ? " selected" : ""}>是否</option>
      </select>
      <button type="button" class="gm-btn plain small btn-del-rule" title="删除这条规则"><i class="fa-solid fa-trash"></i></button>
    </div>
    <div class="rule-settings-row">${constraint}</div>
  </div>`;
}

function renderZodRules() {
  const $container = $("#zod-rules-list");
  $container.empty();
  const rules = staged.zod.rules;
  if (!rules.length) {
    $container.html(`<div class="gm-list-empty">还没有规则,点下面「添加校验规则」</div>`);
    return;
  }
  rules.forEach((rule) => {
    const $item = $(zodRuleRowHtml(rule));
    $item.find("input, select").on("change input", function () {
      rule.path = String($item.find(".rule-path").val() ?? "");
      const newType = String($item.find(".rule-type").val() ?? "number");
      if (newType !== rule.type) {
        // 换类型会清掉这行的限制
        rule.type = newType;
        delete rule.min;
        delete rule.max;
        delete rule.enum;
        delete rule.delta;
        markDirty(el$("#gm-st-sec-zod"));
        renderZodRules();
        return;
      }
      if (rule.type === "number") {
        const read = (cls) => {
          const v = String($item.find(cls).val() ?? "").trim();
          if (v === "") return undefined;
          const n = Number(v);
          return Number.isFinite(n) ? n : undefined;
        };
        rule.min = read(".rule-min");
        rule.max = read(".rule-max");
        rule.delta = read(".rule-delta");
      } else if (rule.type === "string") {
        rule.enum = String($item.find(".rule-enum").val() ?? "");
      }
    });
    $item.find(".btn-del-rule").on("click", async () => {
      const ok = await kitConfirm({
        title: "删除这条校验规则?",
        items: [`检查的项:${rule.path || "(没填)"}`, "删掉后要点「保存到本卡」才真正生效"],
        okText: "删除",
      });
      if (!ok) return;
      const at = staged.zod.rules.indexOf(rule);
      if (at === -1) return;
      staged.zod.rules.splice(at, 1);
      markDirty(el$("#gm-st-sec-zod"));
      renderZodRules();
    });
    $container.append($item);
  });
}

function downloadJson(data, fileName) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function stampNow() {
  return new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);
}

function readJsonFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        resolve(JSON.parse(String(ev.target.result ?? "")));
      } catch (e) {
        reject(new Error("不是合法的 JSON"));
      }
    };
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsText(file);
  });
}

function currentZodForTest() {
  const z = staged.zod;
  return {
    mode: z.mode,
    rules: z.rules,
    script_content: zodUi.scriptEditing ? String($("#zod-script-input").val() ?? "") : z.script_content,
  };
}

function bindZod() {
  $("#zod-mode-select")
    .off("change.gmSt")
    .on("change.gmSt", function () {
      staged.zod.mode = String($(this).val()) === "script" ? "script" : "ui";
      setZodModeUi(staged.zod.mode);
      if (staged.zod.mode === "ui") renderZodRules();
      markDirty(el$("#gm-st-sec-zod"));
    });
  $("#btn-export-zod")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      try {
        const z = currentZodForTest();
        downloadJson({ mode: z.mode, rules: z.rules || [], script_content: z.script_content || "" }, `记恶_输出校验_${stampNow()}.json`);
        toast("success", "校验设置已导出");
      } catch (err) {
        toast("error", `导出失败:${err?.message || err}`);
      }
    });
  $("#btn-import-zod")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      $("#zod_import_file").click();
    });
  $("#zod_import_file")
    .off("change.gmSt")
    .on("change.gmSt", async function (e) {
      const file = e?.target?.files?.[0];
      $(this).val("");
      if (!file) return;
      try {
        const json = await readJsonFile(file);
        if (typeof json !== "object" || json === null) throw new Error("文件格式不对:要是 JSON 对象");
        const ok = await kitConfirm({
          title: "导入会替换本卡的校验设置,继续?",
          items: ["页面上的校验方式、规则、脚本都换成文件里的", "建议先点「导出」备份一份", "导入后要点「保存到本卡」才写进角色卡"],
          okText: "导入",
        });
        if (!ok) return;
        if (Array.isArray(json)) staged.zod = { mode: "ui", rules: json, script_content: staged.zod.script_content };
        else
          staged.zod = {
            mode: json.mode === "script" ? "script" : "ui",
            rules: Array.isArray(json.rules) ? json.rules : [],
            script_content: String(json.script_content || ""),
          };
        resetZodUi();
        markDirty(el$("#gm-st-sec-zod"));
        toast("success", `已导入,方式:${staged.zod.mode === "ui" ? "图形化规则" : "自定义脚本"};记得点「保存到本卡」`);
      } catch (err) {
        toast("error", `导入失败:${err?.message || err}`);
      }
    });
  $("#btn-add-zod-rule")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      staged.zod.rules.push({ path: "", type: "number" });
      markDirty(el$("#gm-st-sec-zod"));
      renderZodRules();
    });
  // 脚本
  $("#btn-zod-script-edit")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      zodUi.tempScript = String($("#zod-script-input").val() ?? "");
      zodUi.scriptEditing = true;
      $("#zod-script-actions-view").hide();
      $("#zod-script-actions-edit").css("display", "flex");
      $("#zod-script-input").prop("disabled", false).focus();
    });
  $("#btn-zod-script-cancel")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      $("#zod-script-input").val(zodUi.tempScript);
      exitZodScriptEdit();
    });
  $("#btn-zod-script-confirm")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      staged.zod.script_content = String($("#zod-script-input").val() ?? "");
      exitZodScriptEdit();
      markDirty(el$("#gm-st-sec-zod"));
      toast("info", "脚本已暂存;点「保存到本卡」才写进角色卡");
    });
  $("#btn-save-zod-card")
    .off("click.gmSt")
    .on("click.gmSt", async () => {
      // 脚本还在编辑没点暂存:按编辑框里的内容存
      if (zodUi.scriptEditing) {
        staged.zod.script_content = String($("#zod-script-input").val() ?? "");
        exitZodScriptEdit();
      }
      const ok = await saveStagedToCard(
        { grudge_zod_config: { mode: staged.zod.mode, rules: structuredClone(staged.zod.rules), script_content: staged.zod.script_content } },
        { okText: "输出校验已保存到本卡", cardEl: el$("#gm-st-sec-zod") },
      );
      if (ok) refreshZodSource();
    });
  $("#btn-test-zod-rules")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      openZodTestModal();
    });
}

function ensureZodTestModal() {
  if (document.getElementById(ZOD_TEST_MODAL_ID)) return document.getElementById(ZOD_TEST_MODAL_ID);
  document.body.insertAdjacentHTML(
    "beforeend",
    modal({
      id: ZOD_TEST_MODAL_ID,
      title: "规则测试",
      icon: "fa-flask",
      width: 640,
      body: `<div class="gm-unit">拿一段模拟内容试校验,用的是页面上当前的设置(包括还没保存的);不写任何数据。</div>
        ${row({ label: "模拟模型返回的内容", stack: true, desc: "粘贴状态模型可能返回的 JSON。", ctrl: area({ id: "zod-test-input-json", rows: 6, placeholder: '{ "世界": { "时间": "…" } }' }) })}
        ${row({ label: "测试结果", stack: true, ctrl: `<div id="zod-test-log-output" class="gm-pre gm-st-zlog"><span class="gm-unit">点「执行测试」看结果</span></div>` })}`,
      foot: btn({ id: "btn-run-zod-test", text: "执行测试", icon: "fa-play", kind: "primary" }),
    }),
  );
  const elx = document.getElementById(ZOD_TEST_MODAL_ID);
  elx?.querySelector("#btn-run-zod-test")?.addEventListener("click", () => runZodTestUi());
  return elx;
}

function openZodTestModal() {
  const elx = ensureZodTestModal();
  if (!elx) return;
  const input = elx.querySelector("#zod-test-input-json");
  if (input && !String(input.value || "").trim()) input.value = '{\n  "_user": {}\n}';
  openModal(ZOD_TEST_MODAL_ID);
}

function latestOldDataForTest() {
  try {
    if (!window.TavernHelper) return { data: {}, note: "没有酒馆助手,基准数据为空" };
    const vars = window.TavernHelper.getVariables({ type: "message", message_id: "latest" });
    return { data: toStatusView(vars.grudge_data || {}), note: "" };
  } catch (e) {
    return { data: {}, note: `读基准数据失败:${e.message}` };
  }
}

// 规则测试台的核心:按给定设置校验一段 JSON,返回日志行 [{type:'info'|'success'|'warn'|'error', msg}]。
// 不碰 DOM、不写数据(毛病 50:脚本模式不通过时写出每条不通过的原因)
export function runZodTestLog({ mode, rules = [], script = "", inputJson = "", oldData = {}, userName = "", z = globalThis.z, lodash = globalThis._ } = {}) {
  const logs = [];
  const log = (msg, type = "info") => logs.push({ type, msg });
  if (!z) {
    log("找不到 Zod(window.z),没法测试。", "error");
    return logs;
  }
  const wrappedOldData = createRenderContext(oldData || {});
  let dataObj;
  try {
    if (!String(inputJson).trim()) throw new Error("输入是空的");
    dataObj = JSON.parse(inputJson);
    log("JSON 格式没问题", "success");
  } catch (err) {
    log(`JSON 解析失败:${err.message}`, "error");
    return logs;
  }
  const wrappedNewData = createRenderContext(dataObj);
  const issuesText = (issues) =>
    (issues || []).map((i) => `${Array.isArray(i.path) && i.path.length ? i.path.join(".") : "(整体)"}:${i.message}`);
  try {
    if (mode !== "script") {
      log(`按图形化规则检查(${rules.length} 条)…`);
      if (!rules.length) {
        log("现在一条规则都没有。", "warn");
        return logs;
      }
      const uiResultData = lodash.cloneDeep(dataObj);
      const uiContext = createRenderContext(uiResultData);
      let passCount = 0;
      let failCount = 0;
      let correctedCount = 0;
      rules.forEach((rule, idx) => {
        const path = rule.path;
        if (!path) return;
        const value = lodash.get(uiContext, path);
        if (value === undefined) {
          log(`第 ${idx + 1} 条「${path}」:没找到这一项,跳过`, "warn");
          return;
        }
        let schema = null;
        try {
          if (rule.type === "number") {
            const n = (v) => (v !== "" && v !== undefined && v !== null ? Number(v) : undefined);
            schema = createAutoNumberSchema(path, { min: n(rule.min), max: n(rule.max), maxDelta: n(rule.delta), priority: "delta" }, wrappedOldData, lodash);
          } else if (rule.type === "string") {
            schema = z.coerce.string();
            const enumList = String(rule.enum || "")
              .split(/[,,]/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (enumList.length) schema = schema.refine((val) => enumList.includes(val), { message: `只能是:${enumList.join("、")}` });
          } else {
            schema = z.any().transform((val) => (typeof val === "string" ? val.toLowerCase() !== "false" && val !== "" : Boolean(val)));
          }
          const result = schema.safeParse(value);
          if (result.success) {
            if (result.data !== value) {
              log(`第 ${idx + 1} 条「${path}」:自动修正 ${JSON.stringify(value)} → ${JSON.stringify(result.data)}`, "warn");
              lodash.set(uiContext, path, result.data);
              correctedCount++;
            } else {
              log(`第 ${idx + 1} 条「${path}」:${JSON.stringify(value)} 通过`, "success");
            }
            passCount++;
          } else {
            log(`第 ${idx + 1} 条「${path}」:不通过 —— ${result.error.issues.map((i) => i.message).join(";")}`, "error");
            failCount++;
          }
        } catch (e) {
          log(`第 ${idx + 1} 条出错:${e.message}`, "error");
          failCount++;
        }
      });
      log(`测试结束:通过 ${passCount},修正 ${correctedCount},不通过 ${failCount}`, failCount === 0 ? "success" : "warn");
      log(`修正后的数据:${JSON.stringify(uiResultData, null, 2)}`);
      return logs;
    }
    log("按自定义脚本检查…");
    if (!String(script).trim()) {
      log("脚本是空的。", "warn");
      return logs;
    }
    let userSchema = null;
    try {
      const utils = {
        val: (path, def) => lodash.get(wrappedOldData, path, def),
        getVar: (name) => (window.TavernHelper?.getVariable ? window.TavernHelper.getVariable(name) : null),
        autoNum: (path, opts) => createAutoNumberSchema(path, opts, wrappedOldData, lodash),
      };
      // 参数顺序与 status_zod.js 一致:z, _, oldData, utils
      const createSchema = new Function("z", "_", "oldData", "utils", script);
      userSchema = createSchema(z, lodash, wrappedOldData, utils);
      if (!userSchema || typeof userSchema.safeParse !== "function") throw new Error("脚本没有返回 Zod 校验对象(要 return z.object(...))");
    } catch (e) {
      log(`脚本写法或运行出错:${e.message}`, "error");
      return logs;
    }
    const result = userSchema.safeParse(wrappedNewData);
    if (!result.success) {
      // 毛病 50:以前不通过时什么都不写
      const lines = issuesText(result.error?.issues);
      log(`不通过,共 ${lines.length} 处:`, "error");
      for (const l of lines.slice(0, 50)) log(l, "error");
      if (lines.length > 50) log(`另有 ${lines.length - 50} 处没有列出`, "error");
      return logs;
    }
    // _user / _char 是包装时加的别名(数据里本来没有这两个键时),和实际校验(status_zod.js)一样不算改动
    const literalUser = Object.prototype.hasOwnProperty.call(dataObj, "_user");
    const literalChar = Object.prototype.hasOwnProperty.call(dataObj, "_char");
    let changeCount = 0;
    const walk = (original, modified, path = "") => {
      const keys = new Set([...Object.keys(original || {}), ...Object.keys(modified || {})]);
      keys.forEach((key) => {
        if (!path && ((key === "_user" && !literalUser) || (key === "_char" && !literalChar))) return;
        const a = original ? original[key] : undefined;
        const b = modified ? modified[key] : undefined;
        const p = path ? `${path}.${key}` : key;
        if (!lodash.isEqual(a, b)) {
          if (lodash.isPlainObject(a) && lodash.isPlainObject(b)) walk(a, b, p);
          else if (b === undefined) {
            // Zod 的 z.object 默认丢掉没写的键:实际校验时这一项会从状态里消失
            log(`「${p}」实际校验时会被丢掉(校验对象里没写这一项)`, "warn");
            changeCount++;
          } else {
            log(`「${p}」自动修正:${JSON.stringify(a)} → ${JSON.stringify(b)}`, "warn");
            changeCount++;
          }
        }
      });
    };
    walk(wrappedNewData, result.data);
    log(changeCount === 0 ? "脚本检查通过,没有改动" : `检查完成,有 ${changeCount} 处会被改动(见上面)`, changeCount === 0 ? "success" : "warn");
    // 修正后的数据:和实际校验同一回写(别名 _user 的内容写回你的名字那一项)
    const finalDisplay = { ...result.data };
    if (!literalUser) {
      if (userName && Object.prototype.hasOwnProperty.call(finalDisplay, userName) && finalDisplay._user) finalDisplay[userName] = finalDisplay._user;
      delete finalDisplay._user;
    }
    if (!literalChar) delete finalDisplay._char;
    log(`修正后的数据:${JSON.stringify(finalDisplay, null, 2)}`);
  } catch (globalErr) {
    log(`运行出错:${globalErr.message}`, "error");
  }
  return logs;
}

function runZodTestUi() {
  const elx = document.getElementById(ZOD_TEST_MODAL_ID);
  const out = elx?.querySelector("#zod-test-log-output");
  const input = elx?.querySelector("#zod-test-input-json");
  if (!out) return;
  const z = currentZodForTest();
  const base = latestOldDataForTest();
  const logs = [];
  if (base.note) logs.push({ type: "warn", msg: base.note });
  let userName = "";
  try {
    userName = getContextData().userName || "";
  } catch {
    userName = "";
  }
  logs.push(
    ...runZodTestLog({ mode: z.mode, rules: z.rules, script: z.script_content, inputJson: String(input?.value ?? ""), oldData: base.data, userName }),
  );
  out.innerHTML = logs.map((l) => `<div class="gm-st-zlog-line ${esc(l.type)}">${esc(l.msg)}</div>`).join("");
}

// ==========================================
// 更多设置 › 主模型怎么拿到状态(全局)
// ==========================================
function syncDepthEnabled() {
  const atDepth = String($("#inject-position").val()) === "at_depth";
  $("#inject-depth").prop("disabled", !atDepth);
}

const injectUi = { editing: false, original: "" };

function bindInjection() {
  const $textarea = $("#inject-template-input");
  syncDepthEnabled();
  $("#inject-position").off("change.gmSt").on("change.gmSt", syncDepthEnabled);
  $("#inject-enabled")
    .off("change.gmSt")
    .on("change.gmSt", function () {
      $("#gm-st-inject-callout").html(injectCalloutHtml(!!$(this).prop("checked")));
    });
  $("#btn-inject-edit")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      injectUi.original = String($textarea.val() ?? "");
      injectUi.editing = true;
      $("#inject-actions-view").hide();
      $("#inject-actions-edit").css("display", "flex");
      $textarea.prop("disabled", false).focus();
    });
  const exitEdit = () => {
    injectUi.editing = false;
    $("#inject-actions-edit").hide();
    $("#inject-actions-view").css("display", "flex");
    $textarea.prop("disabled", true);
  };
  $("#btn-inject-cancel")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      $textarea.val(injectUi.original);
      exitEdit();
    });
  $("#btn-inject-confirm")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      exitEdit();
      markDirty(el$("#gm-st-sec-inject"));
      // 毛病 84:以前提示「保存到角色卡」,实际存全局
      toast("info", "模板已暂存;点下面「保存并应用」才存(全局)");
    });
  $("#btn-inject-save")
    .off("click.gmSt")
    .on("click.gmSt", async () => {
      if (injectUi.editing) exitEdit();
      const depth = readIntInput($("#inject-depth").val(), { min: 0, max: 999, empty: 1 });
      const order = readIntInput($("#inject-order").val(), { min: 0, max: 99999, empty: 100 });
      if (depth === null || order === null) {
        toast("warning", "深度和排序要填数字,这次没存");
        return;
      }
      $("#inject-depth").val(String(depth));
      $("#inject-order").val(String(order));
      const data = {
        enabled: !!$("#inject-enabled").prop("checked"),
        position: String($("#inject-position").val() || "after_char"),
        role: String($("#inject-role").val() || "system"),
        depth,
        order,
        template: String($textarea.val() ?? ""),
      };
      if (!patchGlobalStatus({ injection_settings: data })) return;
      $("#gm-st-inject-callout").html(injectCalloutHtml(data.enabled));
      await applyInjectionToWorldbook(data);
    });
}

// 保存后更新本聊天的状态条目,按实际结果提示(毛病 85:没有世界书时以前也说"已应用")
async function applyInjectionToWorldbook(data) {
  const ctx = SillyTavern.getContext();
  if (!ctx.chatId) {
    toast("success", "已保存(全局)。现在没打开聊天,打开聊天后按新设置生效");
    return;
  }
  // 只看有没有(同名的没绑也算有:下面的同步会把它绑回来),这里不绑、不提示
  let wbName = null;
  try {
    wbName = await safeGetChatWorldbookName({ rebind: false, notify: false });
  } catch {
    wbName = null;
  }
  try {
    await syncStatusToWorldBook(readGlobalStatusForSync());
  } catch (e) {
    console.error(e);
    reportIncident("status_settings", "inject_apply_failed", String(e?.stack || e).slice(0, 1500), { enabled: data.enabled });
    toast("error", `设置已保存(全局),但更新本聊天的状态条目失败:${e?.message || e}`);
    return;
  }
  toast("success", describeInjectApply({ enabled: data.enabled, hasWorldbook: !!wbName }));
}

// 全局状态设置的副本(给 syncStatusToWorldBook;它只读不写)
function readGlobalStatusForSync() {
  return structuredClone(readGlobalStatus());
}

// 保存并应用后的提示文字(纯函数供测试)
export function describeInjectApply({ enabled, hasWorldbook }) {
  if (!enabled) {
    return hasWorldbook
      ? "已保存(全局)。本聊天世界书里的状态条目已停用,主模型改从预设里的「记恶状态」条目拿状态"
      : "已保存(全局)。本聊天还没有世界书,不用停用什么;主模型从预设里的「记恶状态」条目拿状态";
  }
  return hasWorldbook
    ? "已保存(全局),并更新了本聊天世界书里的状态条目"
    : "已保存(全局)。本聊天还没有世界书,状态条目会在第一次写入状态时自动建好";
}

// ==========================================
// 更多设置 › 状态校准(规则本卡、结果本聊天)
// ==========================================
const gcState = { targetId: -1, original: {}, temp: "", v7: null }; // v7: {token, commit, viewText, stopWatch, cleanup}

function endV7Gc(cancel) {
  const g = gcState.v7;
  if (!g) return;
  gcState.v7 = null;
  tabCleanups.delete(g.cleanup);
  try {
    g.stopWatch?.();
  } catch {
    /* 已解绑 */
  }
  if (cancel) {
    try {
      g.commit.cancelPreviewToken?.(g.token);
    } catch {
      /* 令牌已作废 */
    }
  }
}

function updateGCCharCount() {
  $("#val-gc-char-count").text(String($("#gc-result-content").val() ?? "").length);
}

function resetGCUI() {
  // 放弃、关面板、切聊天都经这里:v7 预览令牌一并作废(已提交的已先摘掉,这里是空操作)
  endV7Gc(true);
  $("#gc-result-content").val("").hide().prop("disabled", true);
  $("#gc-diff-preview").empty().hide();
  $("#gc-info-bar").hide();
  $("#gc-actions-result").hide();
  $("#gc-actions-edit-confirm").hide();
  $("#gc-actions-main").css("display", "flex");
}

function resetGcUiSafe() {
  try {
    resetGCUI();
  } catch (e) {
    console.warn("[记恶] 收起校准结果出错:", e);
  }
}

function showGcResult(viewText, oldObj) {
  const $textarea = $("#gc-result-content");
  const $diff = $("#gc-diff-preview");
  gcState.original = oldObj || {};
  try {
    const newObj = yamlToObject(viewText) || {};
    $textarea.val(viewText).hide();
    $diff.html(generateDiffHtml(gcState.original, newObj)).show();
  } catch (diffErr) {
    console.warn("对比生成失败,改显示纯文本", diffErr);
    $textarea.val(viewText).show();
    $diff.hide();
  }
  $("#gm-st-gc-target").text(gcState.targetId >= 0 ? String(gcState.targetId) : "最新");
  updateGCCharCount();
  $("#gc-info-bar").show();
  $("#gc-actions-main").hide();
  $("#gc-actions-result").css("display", "flex");
}

// W5:runGcPreview 在串行锁内生成预览,结果框显示 GC 投影的 YAML;写入走 commitGc
async function executeV7Gc() {
  endV7Gc(true);
  const { ok, commit, runner, reason } = await getV7Instances({ needRunner: true });
  if (!ok) {
    toastSafe("error", reason);
    return;
  }
  const chatId0 = stChat().chatId;
  const res = await runLockedV7(({ lockToken } = {}) => runner.runGcPreview({ lockToken }));
  if (!res?.ok || !res.token) {
    toastSafe("warning", `校准没做成:${res?.reason || res?.code || "原因不明"}`);
    return;
  }
  // 等模型的这段时间里切了聊天、页面已重画或面板已关:结果不再展示,令牌作废
  if (!$("#gc-result-content")[0]?.isConnected || stChat().chatId !== chatId0 || !isPanelOpen()) {
    try {
      commit.cancelPreviewToken?.(res.token);
    } catch {
      /* 令牌已作废 */
    }
    return;
  }
  const viewText = String(res.preview?.viewText ?? "");
  const g = { token: res.token, commit, viewText, stopWatch: null, cleanup: null };
  g.cleanup = () => {
    if (gcState.v7 === g) endV7Gc(true);
  };
  tabCleanups.add(g.cleanup);
  g.stopWatch = watchSettingsLifetime(() => {
    if (gcState.v7 === g) resetGCUI();
  });
  gcState.v7 = g;
  const target = res.preview?.targetMsgId;
  gcState.targetId = Number.isInteger(target) ? target : -1;
  // 差异视图以目标楼现有快照的同一投影为旧值(D5 二-乙 三 8):优先用 runner 给的状态段原文,没有时按同一函数现算
  let oldObj = {};
  try {
    const oldText = typeof res.oldViewText === "string" ? res.oldViewText : "";
    if (oldText.trim()) oldObj = yamlToObject(oldText) || {};
    else {
      const { chat } = stChat();
      const m = gcState.targetId >= 0 ? chat[gcState.targetId] : null;
      const raw = m ? varsAt(m, currentSwipeId(m))?.grudge_data : null;
      const active = slCall("getActiveModules");
      oldObj = projectGcView(raw ?? {}, { activeModules: Array.isArray(active) ? active : [] });
    }
  } catch {
    oldObj = {};
  }
  showGcResult(viewText, oldObj);
  toastSafe("success", `校准结果出来了,确认后写进第 ${gcState.targetId} 楼`);
}

// v7 写入:结果框没改就用令牌里的变更行,改过就在其后接上你的差分(commitGc);提交时不再调用模型
async function applyV7Gc() {
  const g = gcState.v7;
  const edited = String($("#gc-result-content").val() ?? "");
  const editedYaml = edited.trim() === g.viewText.trim() ? null : edited;
  let cr;
  $("#btn-gc-apply").prop("disabled", true);
  try {
    cr = await g.commit.commitGc(g.token, editedYaml);
  } catch (err) {
    toastSafe("error", `写入失败:${err?.message || err}`);
    return;
  } finally {
    $("#btn-gc-apply").prop("disabled", false);
  }
  if (gcState.v7 !== g) return;
  if (toastCommitResult(cr, `校准结果已写进第 ${gcState.targetId} 楼`)) {
    endV7Gc(false);
    resetGCUI();
    setTimeout(() => refreshStatusPanel(), 500);
  } else if (!g.commit.getPreviewToken?.(g.token)) {
    // 令牌已作废(过期、楼已不是最新状态楼等):结果框收起,需要重新执行校准
    endV7Gc(false);
    resetGCUI();
  }
}

function bindGc() {
  const $textarea = $("#gc-result-content");
  $("#btn-gc-manage")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      openGCManagementModal();
    });
  $("#btn-gc-execute")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      const $b = $("#btn-gc-execute");
      $b.prop("disabled", true).addClass("is-busy");
      try {
        if (isV7Card()) {
          await executeV7Gc();
          return;
        }
        const result = await executeGCProcess();
        gcState.targetId = result.targetMsgId;
        let oldObj = {};
        try {
          const oldVars = window.TavernHelper.getVariables({ type: "message", message_id: gcState.targetId });
          oldObj = oldVars ? oldVars.grudge_data || oldVars : {};
        } catch {
          oldObj = {};
        }
        showGcResult(String(result.yaml ?? ""), oldObj);
        toast("success", `校准结果出来了,确认后写进第 ${gcState.targetId} 楼`);
      } catch (err) {
        toast("error", `校准失败:${err?.message || err}`);
        console.error("[记恶 GC Error]:", err);
      } finally {
        $b.prop("disabled", false).removeClass("is-busy");
      }
    });
  $("#btn-gc-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      gcState.temp = String($textarea.val() ?? "");
      $("#gc-diff-preview").hide();
      $textarea.show().prop("disabled", false).focus();
      $("#gc-actions-result").hide();
      $("#gc-actions-edit-confirm").css("display", "flex");
    });
  $("#btn-gc-confirm-edit")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      $textarea.prop("disabled", true);
      try {
        const editedObj = yamlToObject($textarea.val()) || {};
        $textarea.hide();
        $("#gc-diff-preview").html(generateDiffHtml(gcState.original, editedObj)).show();
      } catch {
        // 改坏了格式就老老实实显示文本框
        $textarea.show();
        $("#gc-diff-preview").hide();
      }
      updateGCCharCount();
      $("#gc-actions-edit-confirm").hide();
      $("#gc-actions-result").css("display", "flex");
    });
  $("#btn-gc-discard")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      resetGCUI();
    });
  $("#btn-gc-apply")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      const where = gcState.targetId !== -1 ? `第 ${gcState.targetId} 楼` : "最新一楼";
      const ok = await kitConfirm({
        title: "用校准结果替换状态?",
        items: [
          `用结果框里的内容替换${where}的状态`,
          gcState.v7 ? "这一步不再调用模型" : "旧版卡整份覆盖这一楼的状态",
          "想改回,可以在「历史楼层」里改这一楼",
        ],
        okText: "写入",
      });
      if (!ok) return;
      if (gcState.v7) {
        await applyV7Gc();
        return;
      }
      const yamlStr = String($textarea.val() ?? "");
      try {
        const statusObj = yamlToObject(yamlStr);
        if (!statusObj) throw new Error("内容是空的,或者格式不对");
        // v6 卡上校准结果不含模块根:写回时从本楼(没有则底座)挂回全部模块根,不抹掉 v7 期间留下的模块数据(D0 三 甲 12)
        const gcWriteOptions = { incidentModule: "status_gc", incidentChannel: "llm", reattachRoots: MODULE_ROOTS };
        let targetId = gcState.targetId;
        if (targetId === -1) {
          const targetMsg = getTargetAIFloor();
          if (!targetMsg) throw new Error("没找到 AI 回复,没法写入");
          targetId = targetMsg.message_id;
        }
        const saved = await saveStatusToMessage(targetId, { grudge_data: statusObj }, "manual_ui", gcWriteOptions);
        if (!saved) throw new Error("没写进去(原因记进了诊断日志)");
        toast("success", `校准结果已写进第 ${targetId} 楼`);
        resetGCUI();
        setTimeout(() => refreshStatusPanel(), 500);
      } catch (err) {
        toast("error", `写入失败:${err?.message || err}`);
      }
    });
  $textarea.off("input.gmSt").on("input.gmSt", updateGCCharCount);
}

// ==========================================
// 更多设置 › 旧版(v6)专用 › 旧版状态提示词(本卡)
// ==========================================
function refreshPromptSource() {
  $("#gm-st-prompts-src").text(cardExtNow("grudge_prompt_config") ? "这是这张卡自己存的提示词。" : "这张卡还没存过,下面是默认提示词。");
}

const PROMPT_ROLE_TEXT = { system: "系统", user: "你", assistant: "AI" };

function promptRowHtml(msg, idx) {
  if (msg.type === "char_info" || msg.type === "user_info") {
    const isChar = msg.type === "char_info";
    return `<div class="gm-list-row gm-st-prow special" data-idx="${idx}">
      <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
      <span class="gm-grow"><b>${isChar ? "带上角色卡" : "带上你的人设"}</b> <span class="gm-unit">${isChar ? "把角色卡描述放进请求" : "把你的人设放进请求"}</span></span>
      <label class="gm-switch" title="开 = 放进请求"><input type="checkbox" class="special-toggle" data-instant${msg.enabled !== false ? " checked" : ""}><span></span></label>
    </div>`;
  }
  if (msg.content === "{{status}}") {
    return `<div class="gm-list-row gm-st-prow special" data-idx="${idx}">
      <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
      <span class="gm-grow"><b>当前状态插入处</b> <span class="gm-unit">这里换成当前状态;只能拖动</span></span>
    </div>`;
  }
  if (msg.content === "{{chat_context}}") {
    return `<div class="gm-list-row gm-st-prow special" data-idx="${idx}">
      <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
      <span class="gm-grow"><b>新剧情插入处</b> <span class="gm-unit">这里换成清洗后的新剧情;固定条目,不能删</span></span>
      <i class="fa-solid fa-lock gm-unit" title="固定条目"></i>
    </div>`;
  }
  const role = ["system", "user", "assistant"].includes(msg.role) ? msg.role : "system";
  return `<div class="gm-list-row gm-st-prow normal" data-idx="${idx}">
    <div class="gm-st-prow-view">
      <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
      ${tag(PROMPT_ROLE_TEXT[role], "info")}
      <span class="gm-grow gm-st-prow-title">${msg.title ? esc(msg.title) : '<span class="gm-unit">(没有标题)</span>'}</span>
      <button type="button" class="gm-btn plain small btn-edit" title="改身份、标题、正文"><i class="fa-solid fa-pen"></i></button>
      <button type="button" class="gm-btn plain small btn-delete" title="删除这条"><i class="fa-solid fa-trash"></i></button>
    </div>
    <div class="gm-st-prow-edit" style="display:none">
      <select class="gm-select role-select" data-instant>${["system", "user", "assistant"].map((r) => `<option value="${r}"${r === role ? " selected" : ""}>${PROMPT_ROLE_TEXT[r]}</option>`).join("")}</select>
      <input type="text" class="gm-input title-input" data-instant value="${esc(msg.title || "")}" placeholder="条目标题">
      <button type="button" class="gm-btn primary small btn-confirm" title="确定"><i class="fa-solid fa-check"></i></button>
      <button type="button" class="gm-btn small btn-cancel" title="取消"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <textarea class="gm-textarea content-input" data-instant rows="3" disabled>${esc(msg.content || "")}</textarea>
  </div>`;
}

function markPromptsDirty() {
  markDirty(el$("#gm-st-sec-prompts"));
}

function renderStatusList() {
  const listEl = $("#grudge_status_prompt_list");
  listEl.empty();
  const rules = staged.prompts;
  if (!rules.length) {
    listEl.html(`<div class="gm-list-empty">还没有条目</div>`);
    return;
  }
  rules.forEach((msg, idx) => {
    const $item = $(promptRowHtml(msg, idx));
    if (msg.type === "char_info" || msg.type === "user_info") {
      $item.find(".special-toggle").on("change", function () {
        msg.enabled = !!$(this).prop("checked");
        markPromptsDirty();
      });
    } else if (msg.content !== "{{status}}" && msg.content !== "{{chat_context}}") {
      const $view = $item.find(".gm-st-prow-view");
      const $edit = $item.find(".gm-st-prow-edit");
      const $text = $item.find(".content-input");
      $item.find(".btn-edit, .gm-st-prow-title").on("click", () => {
        $view.hide();
        $edit.css("display", "flex");
        $text.prop("disabled", false).focus();
      });
      $item.find(".btn-cancel").on("click", () => renderStatusList());
      $item.find(".btn-confirm").on("click", () => {
        // 只改这一条;以前标题恰为「✨破限词」时会顺带改全局破限词(暗门),已去掉,改到「新卡默认用的破限词」
        msg.role = String($item.find(".role-select").val() || "system");
        msg.title = String($item.find(".title-input").val() ?? "");
        msg.content = String($text.val() ?? "");
        markPromptsDirty();
        renderStatusList();
      });
      $item.find(".btn-delete").on("click", async () => {
        const ok = await kitConfirm({
          title: `删除条目「${msg.title || "(没有标题)"}」?`,
          items: ["从页面上的旧版状态提示词里删掉这一条", "点「保存到本卡」之后就找不回了(没保存前刷新页面还在)"],
          okText: "删除",
        });
        if (!ok) return;
        const at = staged.prompts.indexOf(msg);
        if (at === -1) return;
        staged.prompts.splice(at, 1);
        markPromptsDirty();
        renderStatusList();
      });
    }
    listEl.append($item);
  });
  if (typeof listEl.sortable === "function") {
    try {
      if (listEl.data?.("ui-sortable")) listEl.sortable("destroy");
      listEl.sortable({
        handle: ".gm-handle",
        items: "> .gm-st-prow",
        stop() {
          const next = [];
          listEl.children(".gm-st-prow").each(function () {
            const old = Number(this.dataset.idx);
            if (staged.prompts[old]) next.push(staged.prompts[old]);
          });
          if (next.length === staged.prompts.length) staged.prompts = next;
          markPromptsDirty();
          renderStatusList();
        },
      });
    } catch {
      /* 没有 jQuery UI 时不能拖动 */
    }
  }
}

function bindPromptList() {
  $("#btn-add-status-prompt")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      staged.prompts.unshift({ role: "system", title: "新条目", content: "" });
      markPromptsDirty();
      renderStatusList();
    });
  $("#btn-export-status-prompt")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      try {
        downloadJson(staged.prompts || [], `记恶_旧版状态提示词_${stampNow()}.json`);
        toast("success", "旧版状态提示词已导出");
      } catch (e) {
        toast("error", `导出失败:${e?.message || e}`);
      }
    });
  $("#btn-import-status-prompt")
    .off("click.gmSt")
    .on("click.gmSt", () => $("#status_import_prompt_file").click());
  $("#status_import_prompt_file")
    .off("change.gmSt")
    .on("change.gmSt", async function (e) {
      const file = e?.target?.files?.[0];
      $(this).val("");
      if (!file) return;
      try {
        const json = await readJsonFile(file);
        if (!Array.isArray(json)) throw new Error("文件格式不对:内容要是 JSON 数组");
        const ok = await kitConfirm({
          title: "导入会替换旧版状态提示词,继续?",
          items: ["页面上的旧版状态提示词换成文件里的", "建议先点「导出」备份一份", "导入后要点「保存到本卡」才写进角色卡"],
          okText: "导入",
        });
        if (!ok) return;
        staged.prompts = ensurePromptPlaceholders(json);
        markPromptsDirty();
        renderStatusList();
        toast("success", "已导入;记得点「保存到本卡」");
      } catch (err) {
        toast("error", `导入失败:${err?.message || err}`);
      }
    });
  $("#btn-save-prompt-card")
    .off("click.gmSt")
    .on("click.gmSt", async () => {
      const ok = await saveStagedToCard({ grudge_prompt_config: structuredClone(staged.prompts) }, { okText: "旧版状态提示词已保存到本卡", cardEl: el$("#gm-st-sec-prompts") });
      if (ok) refreshPromptSource();
    });
}

// ==========================================
// 更多设置 › 旧版(v6)专用 › 新卡默认用的破限词(全局)
// ==========================================
function bindJailbreak() {
  $("#gm-st-jb-save")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      const text = String($("#gm-st-default-jb").val() ?? "");
      if (!patchGlobalStatus({ universal_status_jailbreak: text })) return;
      toast("success", text.trim() ? "新卡默认破限词已保存(全局)" : "已清空新卡默认破限词:卡上没存提示词时用默认提示词里自带的");
    });
}

// ==========================================
// 卡C › 旧样式模板(本卡)
// ==========================================
// editing:模板框解锁中;enabled:「正文末尾显示旧样式状态栏」开关在页面上的值(点保存才写卡)
const legacyUi = { preview: false, temp: "", editing: false, enabled: false };

function exitBeautifyEdit() {
  legacyUi.editing = false;
  $("#beautify-template-input").prop("disabled", true);
  $("#beautify-actions-edit").hide();
  $("#beautify-actions-view").css("display", "flex");
}

function togglePreview(show) {
  const $textarea = $("#beautify-template-input");
  const $previewBox = $("#beautify-preview-container");
  const $btnPreview = $("#btn-beautify-preview");
  legacyUi.preview = show;
  if (!show) {
    $previewBox.hide();
    $textarea.show();
    $btnPreview.html(`<i class="fa-solid fa-eye"></i><span>预览</span>`);
    return;
  }
  const rawHtml = String($textarea.val() ?? "");
  let renderContext = {};
  try {
    const context = SillyTavern.getContext();
    const chat = context.chat || [];
    // 回溯底座、补回时效戳、近期目标按主模型口径只留本楼放行的行(D6 二 11)
    renderContext = chat.length > 0 ? createRenderContext(beautifyPreviewData().view) : createRenderContext({});
  } catch (e) {
    console.error("[记恶 Preview] 读状态失败:", e);
    renderContext = createRenderContext({});
  }
  // 1. 循环与条件  2. {{status}}(要在酒馆宏之前,免得被当成别的)  3. 酒馆宏  4. 本地路径与 key::
  const step1 = renderGrudgeTemplate(rawHtml, renderContext);
  const step2 = step1.replace(/\{\{status\}\}/g, () => (Object.keys(renderContext).length > 0 ? objectToYaml(renderContext) : "Status: Normal"));
  const step3 = processMacros(step2);
  let renderedHtml = step3.replace(/{{\s*([^\s}]+)\s*}}/g, (match, path) => {
    const getter = window["_"]?.get;
    if (path.startsWith("key::")) {
      const targetPath = path.replace("key::", "").trim();
      const val = getter ? getter(renderContext, targetPath) : targetPath.split(".").reduce((o, k) => (o || {})[k], renderContext);
      if (val && typeof val === "object" && !Array.isArray(val)) return Object.keys(val).join(", ");
      const segments = targetPath.split(".");
      return segments[segments.length - 1];
    }
    const val = getter ? getter(renderContext, path) : undefined;
    if (val === undefined || val === null) return "(变量值)";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  });
  renderedHtml = renderedHtml.replace(/[\r\n]+/g, "").replace(/>\s+</g, "><").replace(/[\t ]+</g, "<").replace(/>[\t ]+/g, ">");
  $textarea.hide();
  $previewBox.html(`<div style="font-family: inherit; line-height: 1.5;">${renderedHtml}</div>`).show();
  $btnPreview.html(`<i class="fa-solid fa-eye-slash"></i><span>退出预览</span>`);
}

function resetLegacyUi() {
  if (legacyUi.preview) togglePreview(false);
  exitBeautifyEdit();
  legacyUi.enabled = staged.legacy.enabled;
  $("#toggle_beautify_enabled").prop("checked", staged.legacy.enabled);
  $("#beautify-template-input").val(staged.legacy.template);
}

// 把编辑器里的开关和模板写进本卡(本卡按钮、S2 的卡C「保存到本卡」都可以调;S2 调时带上点按钮时的卡 avatar)。
// 成败自己弹提示,返回是否写成
async function saveLegacyBeautify({ avatar = null } = {}) {
  if (avatar && avatar !== currentCardAvatar()) {
    toast("warning", "旧样式模板没存:角色卡已经换了");
    return false;
  }
  const $textarea = $("#beautify-template-input");
  if (legacyUi.editing) exitBeautifyEdit();
  const data = { enabled: !!legacyUi.enabled, template: String($textarea.val() ?? "") };
  const ok = await saveStagedToCard({ grudge_beautify_template: data }, { okText: "旧样式模板已保存到本卡", cardEl: el$("#grudge-legacy-beautify-editor") });
  if (!ok) return false;
  staged.legacy = { ...data };
  // 重画带旧样式标记的楼(宏每次渲染都读设置,不用重载整个聊天)
  await refreshBeautifiedMessages();
  return true;
}

async function refreshBeautifiedMessages() {
  try {
    const msgs = window.TavernHelper?.getChatMessages?.("0-{{lastMessageId}}", { include_swipes: false }) || [];
    const targets = msgs.filter((m) => typeof m.message === "string" && /{{GRUDGE_STATUS::\d+}}/.test(m.message)).map((m) => ({ message_id: m.message_id }));
    if (!targets.length) return;
    if (window.TavernHelper?.setChatMessages) await window.TavernHelper.setChatMessages(targets);
  } catch (e) {
    console.warn("[记恶] 重画旧样式状态栏失败:", e);
  }
}

function bindLegacyBeautify() {
  const $textarea = $("#beautify-template-input");
  legacyUi.enabled = staged.legacy.enabled;
  // 毛病 25:开关不再一拨就写卡(以前连编辑框里没保存的模板一起写),和模板一起点「保存到本卡」
  $("#toggle_beautify_enabled")
    .off("change.gmSt")
    .on("change.gmSt", function () {
      legacyUi.enabled = !!$(this).prop("checked");
      markDirty(el$("#grudge-legacy-beautify-editor"));
    });
  $("#btn-save-beautify-card")
    .off("click.gmSt")
    .on("click.gmSt", async (e) => {
      e?.preventDefault?.();
      await saveLegacyBeautify();
    });
  $("#btn-export-beautify")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      try {
        downloadJson({ template: String($textarea.val() ?? "") }, `记恶_旧样式模板_${stampNow()}.json`);
        toast("success", "模板已导出");
      } catch (err) {
        toast("error", `导出失败:${err?.message || err}`);
      }
    });
  $("#btn-import-beautify")
    .off("click.gmSt")
    .on("click.gmSt", (e) => {
      e?.preventDefault?.();
      $("#beautify_import_file").click();
    });
  $("#beautify_import_file")
    .off("change.gmSt")
    .on("change.gmSt", async function (e) {
      const file = e?.target?.files?.[0];
      $(this).val("");
      if (!file) return;
      try {
        const json = await readJsonFile(file);
        if (!json || typeof json.template !== "string") throw new Error("文件格式不对:没找到 template");
        const ok = await kitConfirm({
          title: "导入会替换编辑框里的模板,继续?",
          items: ["编辑框里的模板换成文件里的(会自动排版)", "建议先点「导出模板」备份一份", "导入后要点「保存到本卡」才写进角色卡"],
          okText: "导入",
        });
        if (!ok) return;
        let newTemplate = json.template;
        try {
          newTemplate = simpleFormatHTML(newTemplate);
        } catch (fmtErr) {
          console.warn("自动排版失败,用原文:", fmtErr);
        }
        $textarea.val(newTemplate);
        legacyUi.temp = newTemplate;
        if (legacyUi.preview) togglePreview(true);
        markDirty(el$("#grudge-legacy-beautify-editor"));
        toast("success", "模板已导入;记得点「保存到本卡」");
      } catch (err) {
        toast("error", `导入失败:${err?.message || err}`);
      }
    });
  $("#btn-beautify-edit")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      if (legacyUi.preview) togglePreview(false);
      legacyUi.temp = String($textarea.val() ?? "");
      legacyUi.editing = true;
      $("#beautify-preview-container").hide();
      $textarea.show().prop("disabled", false).focus();
      $("#beautify-actions-view").hide();
      $("#beautify-actions-edit").css("display", "flex");
    });
  $("#btn-beautify-confirm")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      exitBeautifyEdit();
      markDirty(el$("#grudge-legacy-beautify-editor"));
      // 毛病 84:以前悬停写「保存」却只暂存
      toast("info", "模板已暂存;点「保存到本卡」才写进角色卡");
    });
  $("#btn-beautify-cancel")
    .off("click.gmSt")
    .on("click.gmSt", () => {
      $textarea.val(legacyUi.temp);
      exitBeautifyEdit();
    });
  $("#btn-beautify-preview")
    .off("click.gmSt")
    .on("click.gmSt", () => togglePreview(!legacyUi.preview));
}

// 美化预览的数据(D6 二 11、D5 十 2):底座沿用原回溯(v6 findBaseStatus;v7 卡按格归属判定取,
// 克隆来的数据不当底座);时效戳按原格式补回;近期目标按主模型口径(闸门)只留本楼放行的行的目标与进展,
// 没有放行的行时整根不出现;其余根与 {{GRUDGE_STATUS::n}} 渲染副本同口径
function beautifyPreviewData() {
  const context = SillyTavern.getContext();
  const chat = Array.isArray(context.chat) ? context.chat : [];
  const pipeline = isV7Card() ? "v7" : "v6";
  let base;
  if (pipeline === "v7") {
    const b = findLineageBase(chat, chat.length, v7ClsOpts());
    base = { id: b.idx, data: b.idx >= 0 ? b.data : {} };
  } else {
    base = findBaseStatus(chat[chat.length - 1]?.message_id);
  }
  const raw = base?.data && typeof base.data === "object" ? base.data : {};
  const meta = raw[META_ROOT];
  const view = { ...renderStamps(toStatusView(raw), meta?.ts, meta?.round, DEFAULT_STAMP_REGISTRY) };
  let goals = null;
  try {
    const active = slCall("getActiveModules");
    const chatId = context.chatId ?? null;
    const proj = projectMain(raw, {
      audience: "main",
      pipeline,
      activeModules: Array.isArray(active) ? active : [],
      chat,
      chatId,
      baseIdx: base?.id ?? -1,
      gateCtx: getGoalGateCtx(chatId, Date.now()),
    });
    goals = proj.modules?.近期目标?.data ?? null;
  } catch {
    // 闸门出错按不放行处理(fail-closed)
    goals = null;
  }
  delete view.近期目标;
  if (goals && Object.keys(goals).length > 0) view.近期目标 = goals;
  return { id: base?.id ?? -1, view };
}

// ==========================================
// 窗口事件:同步开始(悬浮按钮转圈)、状态更新(刷新面板)
// ==========================================
let statusPanelRefreshPending = false;
function scheduleStatusPanelRefresh() {
  if (statusPanelRefreshPending) return;
  statusPanelRefreshPending = true;
  const run = () => {
    statusPanelRefreshPending = false;
    refreshStatusPanel();
  };
  if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
  else setTimeout(run, 16);
}

function bindGlobalEvents() {
  // 先解绑再绑,避免监听越积越多(A3 R6)
  $(window)
    .off("grudge:status_sync_start")
    .on("grudge:status_sync_start", function () {
      if (readGlobalStatus().update_management?.panel_enabled !== true) return;
      const $b = $("#grudge-floating-sync-btn");
      if ($b.length > 0) {
        $b.find("i").attr("class", "fa-solid fa-spinner fa-spin");
        $b.css("display", "flex").removeClass("grudge-spin-out").addClass("grudge-fade-in");
      }
    });
  $(window)
    .off("grudge:status_updated")
    .on("grudge:status_updated", function (e) {
      // 批量写入与抽取、面板提交可能在同一帧里连发多次:按帧合并成一次刷新(评审 R3-F24)
      scheduleStatusPanelRefresh();
      const allowedReasons = ["manual_ui", "auto_update_success"];
      if (allowedReasons.includes(e.detail?.reason)) toast("success", "状态已同步");
    });
}

// ==========================================
// 「看看这次会发什么」(新旧两版)
// ==========================================
// v7 卡的状态提示词预览(D6 二 11):显示 runner.buildPromptPreview 的实际组装结果,按六段分;只组装、不请求
const V7_SEGMENT_TITLES = [
  ["固定规则(破限、前提、输出格式、各项写法、本卡补充规则)", "系统"],
  ["背景资料(角色描述、你的人设等)", "系统"],
  ["当前状态(含系统算好的数和最近两轮的输出)", "系统"],
  ["要读的新剧情", "你"],
  ["你最近的发言(只在开了近期目标时有)", "你"],
  ["这一轮的任务", "你"],
];

function previewBlock(title, roleText, text, { open = false, note = "" } = {}) {
  const det = mk("details", { cls: "gm-st-pblock" });
  if (open) det.setAttribute("open", "");
  const sum = mk("summary");
  sum.append(mk("span", { cls: "gm-st-pblock-title", text: title }));
  if (roleText) sum.append(mk("span", { cls: "gm-tag info", text: `以${roleText}身份发送` }));
  if (note) sum.append(mk("span", { cls: "gm-unit", text: note }));
  det.append(sum);
  det.append(mk("div", { cls: "gm-pre", text: String(text ?? "") }));
  return det;
}

function unsavedPreviewNote() {
  const dirty = ["#gm-st-sec-view", "#gm-st-sec-prompts"].some((s) => isDirtyEl(el$(s)));
  return dirty ? "「状态模型看到什么」或「旧版状态提示词」有改动还没保存,下面按已保存的内容组装。" : "";
}

async function showV7StatusPreviewModal() {
  const { ok, runner, reason } = await getV7Instances({ needRunner: true });
  if (!ok) {
    toastSafe("error", reason.replace(",没有写入", ",没法预览"));
    return;
  }
  const res = await runner.buildPromptPreview({ kind: "extract" });
  const segments = Array.isArray(res?.segments) ? res.segments : [];
  const messages = Array.isArray(res?.messages) ? res.messages : [];
  if (!messages.length) {
    toastSafe("warning", `没能组装预览:${res?.error || res?.code || "原因不明"}`);
    return;
  }
  const body = mk("div", { cls: "gm-st-preview" });
  const note = unsavedPreviewNote();
  if (note) body.append(mk("div", { cls: "gm-callout warn", text: note }));
  const roleCount = (r) => messages.filter((m) => m?.role === r).length;
  body.append(mk("div", { cls: "gm-dlg-lead", text: `新版实际发送:系统消息 ${roleCount("system")} 条、用户消息 ${roleCount("user")} 条。点段名展开;空的段不显示。` }));
  if (segments.some((s) => String(s ?? "").trim())) {
    segments.forEach((s, i) => {
      if (!String(s ?? "").trim()) return;
      const [t, r] = V7_SEGMENT_TITLES[i] || [`第 ${i + 1} 段`, ""];
      body.append(previewBlock(`第 ${i + 1} 段:${t}`, r, s));
    });
  } else {
    messages.forEach((m, i) => body.append(previewBlock(`第 ${i + 1} 条消息`, PROMPT_ROLE_TEXT[m?.role] || "", m?.content)));
  }
  stDialog({ title: "要发给状态模型的内容(新版)", icon: "fa-eye", width: 860, body, buttons: [{ text: "关闭", value: true }], guardKeys: await guardKeysFn() });
}

async function showStatusPreviewModal() {
  const $b = $("#btn-preview-status-prompt");
  $b.prop("disabled", true).addClass("is-busy");
  try {
    if (isV7Card()) {
      await showV7StatusPreviewModal();
      return;
    }
    // 按已保存的设置组装(和实际发送一致)
    const result = await previewStatusPayload();
    const saved = cardSettingsNow();
    const rules = Array.isArray(saved.prompt_rules) ? saved.prompt_rules : [];
    const regexSettings = saved.regex_settings || { skip_layer_zero: true, regex_skip_user: false, exclude_user: false, regex_list: [] };
    const safeRegexList = Array.isArray(regexSettings.regex_list) ? regexSettings.regex_list : [];
    const processed = [];
    if (result.incremental?.range?.count > 0) {
      try {
        const rawMsgs = window.TavernHelper.getChatMessages(`${result.incremental.range.start}-${result.incremental.range.end}`, { include_swipes: false });
        rawMsgs.forEach((msg) => {
          const isUser = msg.is_user || msg.role === "user";
          if (regexSettings.exclude_user && isUser) return;
          let content = msg.message || "";
          if (content) content = processMacros(content);
          const cleanRegex = /^[\s\r\n]*(&gt;|>)[\s\r\n]*/i;
          while (cleanRegex.test(content)) content = content.replace(cleanRegex, "");
          content = content.trim();
          if (!content) return;
          let isSkipped = false;
          if (regexSettings.skip_layer_zero && String(msg.message_id) === "0") isSkipped = true;
          if (regexSettings.regex_skip_user && isUser) isSkipped = true;
          // 空规则列表也要跑(内建 recall 剥离无条件生效,二次审查 M7)
          if (!isSkipped) content = applyRegexRules(content, safeRegexList).trim();
          processed.push({ id: msg.message_id, isUser, content, isSkipped });
        });
      } catch (err) {
        console.error("处理新剧情失败:", err);
      }
    }
    let baseStatusYaml = "(读不出状态)";
    let baseStatusSource = "";
    if (result.sourceFloorId !== -1 && typeof result.sourceFloorId === "number") {
      try {
        const vars = window.TavernHelper.getVariables({ type: "message", message_id: result.sourceFloorId });
        // 与 {{status}} 实际发送同一写法(D0 三 甲 3、D5 十 2):剔除模块根、时效戳按原格式补回
        const raw = vars.grudge_data || vars || {};
        const data = stripModuleRoots(renderStamps(toStatusView(raw), raw[META_ROOT]?.ts, raw[META_ROOT]?.round, DEFAULT_STAMP_REGISTRY));
        baseStatusYaml = Object.keys(data).length > 0 ? objectToYaml(data) : "(这一楼没有状态数据)";
        baseStatusSource = `来自第 ${result.sourceFloorId} 楼`;
      } catch (e) {
        baseStatusYaml = `(读取出错:${e.message})`;
      }
    } else {
      baseStatusYaml = "(还没有状态,这是第一次)";
      baseStatusSource = "还没有";
    }
    let charDesc = processMacros("{{description}}");
    if (charDesc === "{{description}}") charDesc = "(没读到角色卡描述)";
    let userPersona = processMacros("{{persona}}");
    if (userPersona === "{{persona}}") userPersona = "(没读到你的人设)";
    const body = mk("div", { cls: "gm-st-preview" });
    const note = unsavedPreviewNote();
    if (note) body.append(mk("div", { cls: "gm-callout warn", text: note }));
    body.append(mk("div", { cls: "gm-dlg-lead", text: "旧版按「旧版状态提示词」的顺序逐条发送(关掉的条目不发)。点条目名展开。" }));
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (rule.enabled === false) continue;
      if (rule.type === "char_info" || rule.type === "user_info") {
        const isChar = rule.type === "char_info";
        body.append(previewBlock(isChar ? "角色卡" : "你的人设", "系统", processMacros((isChar ? charDesc : userPersona) || "")));
        continue;
      }
      if (rule.content === "{{status}}") {
        body.append(previewBlock("当前状态", PROMPT_ROLE_TEXT[rule.role] || "系统", baseStatusYaml, { note: baseStatusSource }));
        continue;
      }
      if (rule.content === "{{chat_context}}") {
        const range = result.incremental?.range;
        const text = processed.length
          ? processed.map((m) => `[第 ${m.id} 楼 · ${m.isUser ? "你" : "AI"}${m.isSkipped ? " · 原文,没清洗" : ""}]\n${m.content}`).join("\n\n")
          : "(没有新剧情,或者全被清洗规则滤掉了)";
        body.append(previewBlock("新剧情", PROMPT_ROLE_TEXT[rule.role] || "你", text, { note: range ? `第 ${range.start} 楼到第 ${range.end} 楼` : "" }));
        continue;
      }
      body.append(previewBlock(rule.title || `第 ${i + 1} 条`, PROMPT_ROLE_TEXT[rule.role] || "系统", processMacros(rule.content || "")));
    }
    stDialog({ title: "要发给状态模型的内容(旧版)", icon: "fa-eye", width: 860, body, buttons: [{ text: "关闭", value: true }], guardKeys: await guardKeysFn() });
  } catch (e) {
    console.error(e);
    toast("error", `预览没生成:${e?.message || e}`);
  } finally {
    $b.prop("disabled", false).removeClass("is-busy");
  }
}

// ==========================================
// 悬浮同步按钮(面板外,支持拖动)
// ==========================================
function isAbortError(error) {
  return error?.name === "AbortError";
}

function isFloatingSyncRequestActive() {
  return !!floatingSyncPromise && !floatingSyncController?.signal?.aborted;
}

function setFloatingSyncLoading(isLoading) {
  const $b = $("#grudge-floating-sync-btn");
  if ($b.length === 0) return;
  const $icon = $b.find("i");
  if (isLoading) {
    $b.attr("title", "正在同步本楼状态,点一下可以取消").css("display", "flex").removeClass("grudge-spin-out").addClass("grudge-fade-in grudge-sync-loading");
    $icon.attr("class", "fa-solid fa-spinner fa-spin");
  } else {
    $b.attr("title", "立即同步本楼状态:这一楼还没有状态,点一下提取(会先问一句;按住可拖动)").removeClass("grudge-sync-loading");
    $icon.attr("class", "fa-solid fa-cloud-arrow-up");
  }
}

function closeFloatingSyncCancelPrompt() {
  if (floatingSyncCancelDialog) floatingSyncCancelDialog.close(false);
}

function askFloatingSyncCancel() {
  if (floatingSyncCancelDialog) return floatingSyncCancelDialog.done;
  const body = mk("div", { cls: "gm-dlg-lead", text: "状态模型还在回复这次同步。要取消这次等待吗?" });
  const dlg = stDialog({
    title: "状态同步进行中",
    icon: "fa-hourglass-half",
    width: 440,
    body,
    watch: false,
    buttons: [
      { text: "继续等", value: false },
      { text: "取消这次同步", value: true, kind: "danger" },
    ],
  });
  floatingSyncCancelDialog = dlg;
  dlg.done.then(() => {
    if (floatingSyncCancelDialog === dlg) floatingSyncCancelDialog = null;
  });
  return dlg.done;
}

export function initFloatingSyncButton() {
  if ($("#grudge-floating-sync-btn").length > 0) return;
  $("body").append(`<div id="grudge-floating-sync-btn" title="立即同步本楼状态:这一楼还没有状态,点一下提取(会先问一句;按住可拖动)"><i class="fa-solid fa-cloud-arrow-up"></i></div>`);
  const $b = $("#grudge-floating-sync-btn");
  let isDragging = false;
  let hasMoved = false; // 区分点击和拖动
  let suppressNextClick = false;
  let startX, startY, initialLeft, initialTop;

  $b.on("mousedown touchstart", function (e) {
    if (e.type === "mousedown" && e.button !== 0) return;
    isDragging = true;
    hasMoved = false;
    suppressNextClick = false;
    $b.css({ cursor: "grabbing", transition: "none" });
    const clientX = e.type === "touchstart" ? e.touches[0].clientX : e.clientX;
    const clientY = e.type === "touchstart" ? e.touches[0].clientY : e.clientY;
    startX = clientX;
    startY = clientY;
    const rect = $b[0].getBoundingClientRect();
    initialLeft = rect.left;
    initialTop = rect.top;
    // 手机上要拦默认行为,否则长按会弹菜单或滚动,拖不动
    if (e.type === "touchstart" && e.cancelable) e.preventDefault();
  });

  $(document).on("mousemove touchmove", function (e) {
    if (!isDragging) return;
    const clientX = e.type === "touchmove" ? e.touches[0].clientX : e.clientX;
    const clientY = e.type === "touchmove" ? e.touches[0].clientY : e.clientY;
    const dx = clientX - startX;
    const dy = clientY - startY;
    if (Math.abs(dx) > FLOATING_SYNC_DRAG_THRESHOLD || Math.abs(dy) > FLOATING_SYNC_DRAG_THRESHOLD) hasMoved = true;
    $b.css({ bottom: "auto", right: "auto", left: initialLeft + dx + "px", top: initialTop + dy + "px" });
    if (e.type === "touchmove" && e.cancelable) e.preventDefault();
  });

  $(document).on("mouseup touchend", function (e) {
    if (!isDragging) return;
    const wasDragging = hasMoved;
    isDragging = false;
    $b.css({ cursor: "grab", transition: "opacity 0.3s ease" });
    suppressNextClick = wasDragging;
    // touchstart 里拦了默认行为,原生 click 不会来:手指抬起时没动过就手动触发一次
    if (e.type === "touchend" && !wasDragging) $b.trigger("click");
  });

  // 点击:拖动后不触发;请求中再点只问要不要取消;平时先确认再同步(毛病 89)
  $b.on("click", async function (e) {
    if (hasMoved || suppressNextClick) {
      e.preventDefault();
      e.stopPropagation();
      hasMoved = false;
      suppressNextClick = false;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (isFloatingSyncRequestActive()) {
      const shouldCancel = await askFloatingSyncCancel();
      if (shouldCancel && isFloatingSyncRequestActive()) {
        floatingSyncController.abort();
        setFloatingSyncLoading(false);
        toast("info", "已取消这次状态同步");
      }
      return;
    }
    if (!(await askManualSync("floating"))) return;
    // 确认框开着的时候倒计时可能已经更新好了这一楼
    if (isFloatingSyncRequestActive()) return;
    try {
      const v = computeStatusView();
      if (v.hasOwnData) {
        toast("info", "这一楼刚刚已经有状态了,没有再调用模型");
        refreshStatusPanel();
        return;
      }
    } catch {
      /* 判断不了就照常同步 */
    }
    const controller = new AbortController();
    const requestPromise = triggerManualSync({ signal: controller.signal });
    floatingSyncController = controller;
    floatingSyncPromise = requestPromise;
    setFloatingSyncLoading(true);
    try {
      await requestPromise;
    } catch (err) {
      if (!isAbortError(err)) toast("error", `同步失败:${err?.message || "原因不明"}`);
    } finally {
      if (floatingSyncPromise === requestPromise) {
        closeFloatingSyncCancelPrompt();
        floatingSyncPromise = null;
        floatingSyncController = null;
        setFloatingSyncLoading(false);
        refreshStatusPanel();
      }
    }
  });
}

// ==========================================
// 小工具
// ==========================================
/**
 * 简易 HTML 排版:导入模板时把压成一行的代码展开成多行,方便看
 */
function simpleFormatHTML(html) {
  if (!html) return "";
  let formatted = "";
  html = html.replace(/(>)(<)(\/*)/g, "$1\r\n$2$3");
  let pad = 0;
  html.split("\r\n").forEach((node) => {
    let indent = 0;
    if (node.match(/.+<\/\w[^>]*>$/)) indent = 0;
    else if (node.match(/^<\/\w/)) {
      if (pad !== 0) pad -= 1;
    } else if (node.match(/^<\w[^>]*[^\/]>.*$/)) indent = 1;
    formatted += "  ".repeat(pad) + node + "\r\n";
    pad += indent;
  });
  return formatted.trim();
}

/**
 * 递归对比新旧对象,生成带颜色的对比 HTML(展开到每一项)
 */
function generateDiffHtml(oldObj, newObj, indent = 0) {
  // 顶层去掉系统根:对比里显示的内容要和编辑框、写回的内容一致
  if (indent === 0) {
    oldObj = toStatusView(oldObj);
    newObj = toStatusView(newObj);
  }
  let html = "";
  const pad = `style="padding-left:${indent * 14}px"`;
  const allKeys = new Set([...Object.keys(oldObj || {}), ...Object.keys(newObj || {})]);
  const lodash = window._;
  const isObj = (v) => (lodash?.isPlainObject ? lodash.isPlainObject(v) : isPlainObj(v));
  const same = (a, b) => (lodash?.isEqual ? lodash.isEqual(a, b) : JSON.stringify(a) === JSON.stringify(b));
  const renderVal = (val) => {
    if (isObj(val)) return `<span class="gm-st-v-obj">{…}</span>`;
    if (Array.isArray(val)) return `<span class="gm-st-v-arr">[ ${esc(val.join(", "))} ]</span>`;
    if (typeof val === "string") return `<span class="gm-st-v-str">"${esc(val)}"</span>`;
    return `<span class="gm-st-v-num">${esc(String(val))}</span>`;
  };
  allKeys.forEach((key) => {
    const oldVal = (oldObj || {})[key];
    const newVal = (newObj || {})[key];
    const safeKey = esc(key);
    const isOldObj = isObj(oldVal);
    const isNewObj = isObj(newVal);
    if (oldVal === undefined) {
      if (isNewObj) {
        html += `<div class="gm-st-d-add" ${pad}><b>${safeKey}</b>: <small>(新增)</small></div>`;
        html += generateDiffHtml({}, newVal, indent + 1);
      } else {
        html += `<div class="gm-st-d-add" ${pad}><b>${safeKey}</b>: ${renderVal(newVal)} <small>(新增)</small></div>`;
      }
    } else if (newVal === undefined) {
      if (isOldObj) {
        html += `<div class="gm-st-d-del" ${pad}><b>${safeKey}</b>: <small>(删除)</small></div>`;
        html += generateDiffHtml(oldVal, {}, indent + 1);
      } else {
        html += `<div class="gm-st-d-del" ${pad}><b>${safeKey}</b>: ${renderVal(oldVal)} <small>(删除)</small></div>`;
      }
    } else if (isOldObj && isNewObj) {
      html += `<div class="gm-st-d-key" ${pad}><b>${safeKey}</b>:</div>`;
      html += generateDiffHtml(oldVal, newVal, indent + 1);
    } else if (!same(oldVal, newVal)) {
      if (isOldObj || isNewObj) {
        html += `<div class="gm-st-d-mod" ${pad}><b>${safeKey}</b>: <small>(结构变了)</small></div>`;
        html += generateDiffHtml(isOldObj ? oldVal : { "[原来]": oldVal }, isNewObj ? newVal : { "[现在]": newVal }, indent + 1);
      } else {
        html += `<div class="gm-st-d-mod" ${pad}><b>${safeKey}</b>: ${renderVal(newVal)} <small>(原来:${renderVal(oldVal)})</small></div>`;
      }
    } else {
      html += `<div class="gm-st-d-same" ${pad}><b>${safeKey}</b>: ${renderVal(newVal)}</div>`;
    }
  });
  if (html === "") {
    return indent === 0 ? `<div class="gm-empty">(状态没有变化)</div>` : `<div class="gm-st-d-same" ${pad}><small>(空)</small></div>`;
  }
  return html;
}
