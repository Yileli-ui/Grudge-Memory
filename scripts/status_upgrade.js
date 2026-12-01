// 卡升级(v6 → v7)分步向导、升级提示横幅与"从备份恢复"(设计 D8 四)。
// 顺序写死:备份并回读确认 → 逐条导入与确认 → 差异展示 → 写 grudge_module_config 并回读 →
// 最后才写 grudge_status_pipeline = v7 并回读。任何一步失败即停:卡仍为 v6,只多了备份键与配置键,
// 可以安全重试;旧键一字不改、不删,绝不先删后建。向导是独立浮层,切聊天时主动关闭,
// 所有写卡都钉在打开向导时的那张卡上(A4 九.5)。界面文字一律 textContent 插入。
import { isMasterEnabled, getContextData, reportIncident } from "./utils.js";
import { confirm as gmConfirm } from "./mainpanel/kit.js";
import { isPlainObject } from "./status_roots.js";
import {
  CARD_KEYS,
  CardWriteError,
  emitStatusSettingsChanged,
  getCurrentCard,
  getEnabledModules,
  getGlobal,
  getGlobalV7Config,
  guardModalKeys,
  isBriefEnabledSetting,
  readCardExtensionsFromServer,
  resolvePipeline,
  writeCardBackup,
  writeCardKey,
} from "./status_v7_settings.js";
import {
  BACKUP_KEYS,
  JAILBREAK_TASK_LINE_V7,
  PREMISE_FIX_SENTENCE_V7,
  buildBackupObject,
  buildModuleConfig,
  candidatePathLabel,
  detectExampleMarks,
  extractFromPromptConfig,
  formatBackupTs,
  lineDiff,
  listBackups,
  planRestore,
} from "./status_upgrade_logic.js";

// ---- 会话内状态 ----
const promptedAvatars = new Set(); // 本会话已弹过升级提示的卡
const bannerAvatars = new Set(); // 需要在状态页签顶部显示横幅的卡
const dismissedAvatars = new Set(); // 本会话不再提示
let activeWizard = null; // {close(reason), busy:boolean}

const BANNER_ID = "grudge-upgrade-banner";
const RED = "var(--g-danger, #e5604a)";
const AMBER = "var(--g-warn, #e0a54e)";
const GREEN = "var(--g-ok, #74c193)";

// 界面上给人看的名字(不再直接露出卡上的键名)
const KEY_TEXT = {
  grudge_prompt_config: "旧版状态提示词",
  grudge_gc_prompts: "状态校准提示词",
  grudge_gc_settings: "状态校准设置",
  grudge_zod_config: "输出校验规则",
  grudge_beautify_template: "旧样式模板",
  grudge_greeting_presets: "开场白的初始状态",
  grudge_module_config: "新版规则",
  grudge_status_pipeline: "用哪一版",
  grudge_panel_settings: "正文尾面板设置",
};
const keyText = (k) => KEY_TEXT[k] || k;
const pipeText = (p) => (p === "v7" ? "新版" : p === "v6" ? "旧版" : "没设过(按旧版)");

// ---- DOM 小工具(纯文本插入)----

function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style") el.setAttribute("style", v);
      else if (k === "text") el.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "checked" || k === "disabled" || k === "value" || k === "selected") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function button(text, onClick, kind = "secondary", extra = {}) {
  const cls = kind === "primary" ? "gm-btn primary small" : kind === "danger" ? "gm-btn danger small" : "gm-btn small";
  const b = h("button", { class: cls, type: "button", ...extra }, text);
  b.addEventListener("click", (e) => {
    e.preventDefault();
    if (!b.disabled) onClick(b, e);
  });
  return b;
}

function note(text, color = null, extraStyle = "") {
  return h("div", {
    class: "gm-row-desc",
    style: `margin: 4px 0 8px; white-space: pre-wrap;${color ? ` color:${color};` : ""}${extraStyle}`,
    text,
  });
}

function heading(text) {
  return h("div", { class: "gm-sec-title", text });
}

function pre(text, maxHeight = "240px") {
  return h("div", { class: "gm-pre", style: `max-height: ${maxHeight}; margin: 4px 0;`, text });
}

function details(summaryText, open, ...children) {
  const d = h("details", { class: "gm-more" }, h("summary", {}, h("span", { class: "gm-more-title", text: summaryText })), h("div", { class: "gm-more-body" }, ...children));
  d.open = !!open;
  return d;
}

function toast(level, text, title = "记恶", opts = undefined) {
  try {
    globalThis.toastr?.[level]?.(text, title, opts);
  } catch {
    /* 提示失败不影响流程 */
  }
}

function safeCall(fn, ...args) {
  try {
    return typeof fn === "function" ? fn(...args) : undefined;
  } catch (e) {
    console.warn("[记恶] 回调出错:", e);
    return undefined;
  }
}

function describeError(e) {
  if (e instanceof CardWriteError) {
    const map = {
      no_card: "当前没有角色卡",
      group_chat: "群聊不支持写入角色卡设置",
      card_changed: "当前角色已切换,未写入",
      invalid_value: "取值不合规,未写入",
      read_failed: "向服务器读取角色卡失败,无法确认服务器上的内容",
      unverified: "写入后回读不一致,服务器可能没有保存成功",
      write_failed: "写入失败",
    };
    return map[e.code] || e.message;
  }
  return String(e?.message || e);
}

function diffView(a, b) {
  const box = h("div", { class: "gm-pre", style: "max-height: 320px;" });
  for (const d of lineDiff(a, b)) {
    const color = d.op === "+" ? "color:var(--g-ok, #74c193);" : d.op === "-" ? "color:var(--g-danger, #e5604a); text-decoration: line-through;" : "opacity:0.7;";
    box.append(h("div", { style: `white-space: pre-wrap; word-break: break-word; ${color}`, text: `${d.op} ${d.text}` }));
  }
  return box;
}

// ---- 写卡序列(界面与单测共用;每一步都经 status_v7_settings 回读核对)----

// 第 1 步:以服务器现值为准生成备份对象(内存里的卡可能不是最新),只增不删地写进 grudge_v6_backup
export async function performBackup({ avatar, now = new Date() } = {}) {
  const serverExt = await readCardExtensionsFromServer({ avatar });
  const backup = buildBackupObject(serverExt, { takenAt: now.toISOString(), extVersion: "1.5.0" });
  const res = await writeCardBackup(formatBackupTs(now), backup, { avatar });
  return { ts: res.ts, backup, serverExt };
}

// 第 4 步:先写 grudge_module_config,回读通过后才写 grudge_status_pipeline = v7;前一步失败即停。
// 返回 {ok:true} 或 {ok:false, stage, error}
export async function performUpgradeWrites({ avatar, config, onStage = null } = {}) {
  let stage = CARD_KEYS.moduleConfig;
  try {
    safeCall(onStage, stage);
    await writeCardKey(CARD_KEYS.moduleConfig, config, { avatar, emit: false });
    stage = CARD_KEYS.pipeline;
    safeCall(onStage, stage);
    await writeCardKey(CARD_KEYS.pipeline, "v7", { avatar, emit: false });
    return { ok: true };
  } catch (error) {
    return { ok: false, stage, error };
  }
}

// 恢复:按计划顺序逐键写回(与卡上现值相同的键跳过),管线键一定显式写回且排在最后。
// 返回 {ok, written, stage?, error?}
export async function performRestore({ avatar, plan, onStage = null } = {}) {
  const written = [];
  let stage = null;
  try {
    const items = Array.isArray(plan?.items) ? plan.items : [];
    for (const it of items) {
      if (it.same && it.key !== CARD_KEYS.pipeline) continue;
      stage = it.key;
      safeCall(onStage, stage);
      await writeCardKey(it.key, it.value, { avatar, emit: false });
      written.push(it.key);
    }
    return { ok: true, written };
  } catch (error) {
    return { ok: false, written, stage, error };
  }
}

// 键序无关的 JSON(比较两份备份内容是否相同)
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

// 先把卡上现在的设置备份一份,再按计划写回(毛病 90:恢复错了还能恢复回来)。备份失败就不恢复。
// 现值和最新一份备份完全相同时不重复建(preBackupTs 给那一份的时间)。
// 返回 {ok, preBackupTs, preBackupSkipped, written, stage?, error?};stage 为 "pre_backup" 表示停在备份这一步、卡上什么都没改
export async function backupThenRestore({ avatar, plan, onStage = null, now = new Date() } = {}) {
  let preBackupTs = null;
  let preBackupSkipped = false;
  try {
    const ext = await readCardExtensionsFromServer({ avatar });
    const root = isPlainObject(ext[CARD_KEYS.backup]) ? ext[CARD_KEYS.backup] : {};
    const list = listBackups(root);
    const backup = buildBackupObject(ext, { takenAt: now.toISOString(), extVersion: "1.5.0" });
    const newest = list.length ? root[list[0].ts] : null;
    if (newest && stableJson(newest.keys ?? null) === stableJson(backup.keys)) {
      preBackupTs = list[0].ts;
      preBackupSkipped = true;
    } else {
      backup.note = "恢复前自动备份";
      const res = await writeCardBackup(formatBackupTs(now), backup, { avatar });
      preBackupTs = res.ts;
    }
  } catch (error) {
    return { ok: false, preBackupTs: null, preBackupSkipped: false, written: [], stage: "pre_backup", error };
  }
  const res = await performRestore({ avatar, plan, onStage });
  return { ...res, preBackupTs, preBackupSkipped };
}

// ---- 前置检查(D8 四 2)----

// 面板工具页等入口打开向导时不带 deps:忙碌查询与 runner 从 status_logic 取(浏览器里与 index.js
// 加载的是同一模块实例);取不到时只少了忙碌检查与后备预览,不影响写卡顺序与回读
async function resolveDeps(deps) {
  const out = { ...(deps || {}) };
  if (typeof out.getStatusBusyInfo === "function") return out;
  try {
    const sl = await import("./status_logic.js");
    if (typeof out.getStatusBusyInfo !== "function" && typeof sl.getStatusBusyInfo === "function") {
      out.getStatusBusyInfo = sl.getStatusBusyInfo;
    }
    if (typeof out.getV7Runner !== "function" && typeof sl.getV7Runner === "function") out.getV7Runner = sl.getV7Runner;
  } catch {
    /* 见上 */
  }
  return out;
}

function getCtx() {
  try {
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch {
    return null;
  }
}

// 升级向导:单个角色卡、总开关开、没有抽取在进行(D8 四 2)。向导只写卡上的键,不需要状态追踪开着
// (2026-11-28 去掉了"状态功能必须开着",毛病 51)。
// 从备份恢复只查卡与忙碌,不要求总开关与状态功能:用户往往正是因为新版出了问题才先关掉
// 状态功能,这时回滚路径(D11 三 4)必须还能用。
function precheck(deps, { forRestore = false } = {}) {
  const ctx = getCtx();
  if (!ctx) return { ok: false, reason: "未能取得酒馆上下文" };
  if (ctx.groupId) return { ok: false, reason: "群聊不支持写入角色卡设置,请在单个角色的聊天里操作" };
  const card = getCurrentCard();
  if (!card) return { ok: false, reason: "当前没有角色卡" };
  if (!card.avatar) return { ok: false, reason: "这张卡没有头像文件名,无法写入卡上设置" };
  if (!forRestore && !isMasterEnabled()) return { ok: false, reason: "记恶总开关关着" };
  const busy = safeCall(deps?.getStatusBusyInfo);
  if (busy && typeof busy === "object") {
    const queued = Array.isArray(busy.queued) ? busy.queued.length : 0;
    // armed:主生成刚结束、抽取即将开始(D5 七 1 (a)),同样算"抽取中";超过 15 秒视为未置真
    const armedAt = Number(busy.armed?.since);
    const armed = busy.armed?.active === true && !(Number.isFinite(armedAt) && Date.now() - armedAt > 15000);
    if (busy.locked || busy.running || queued || busy.countdown?.active || armed) {
      return { ok: false, reason: "正在同步状态(抽取、排队或倒计时中),请稍后再试" };
    }
  }
  return { ok: true, ctx, card };
}

// =====================================================================
// 升级提示:不阻塞的 toastr 与状态页签顶部横幅(D8 四 1)
// =====================================================================

// 2026-11-28 起不再往状态页顶上挂横幅:提醒在「状态追踪」卡的版本行里,升级入口在「更多设置 › 回滚与备份」。
// 保留这个导出给旧调用方:只把以前挂过的横幅撤掉
export function mountUpgradeBanner() {
  if (typeof document === "undefined") return;
  document.getElementById(BANNER_ID)?.remove();
}

// 打开主控制面板「状态追踪」页,跳到升级向导那一行(各处"去升级"入口都走这里,不直接开向导)
export function jumpToUpgradeEntry() {
  import("./mainpanel/shell.js")
    .then((m) => {
      m.openPanel("status");
      setTimeout(() => {
        const el = document.getElementById("gm-st-v7-wizard");
        if (el) m.revealAndScroll(el);
      }, 80);
    })
    .catch((e) => console.warn("[记恶] 打开主控制面板失败:", e));
}

// 切进聊天时调用(index.js chat_id_changed):实际生效的管线为 v6(卡上设为 v6,或没设而全局默认为 v6)、
// 本会话尚未对该卡提示过时,挂横幅并弹一个不阻塞的提示;不用 confirm()。
// 以前切聊天会先往卡上写默认状态提示词,所以每张 v6 卡都有 grudge_prompt_config;2026-11-28 起不再写,
// 卡上没有时按默认提示词运行,同样提示升级(向导的规则来源会写明"取自代码默认")
export function checkUpgradePrompt(deps = {}) {
  try {
    if (!isMasterEnabled() || getGlobal("status_enabled") !== true) return false;
    const card = getCurrentCard();
    if (!card?.avatar) return false;
    if (resolvePipeline() === "v7") return false;
    bannerAvatars.add(card.avatar);
    if (promptedAvatars.has(card.avatar) || dismissedAvatars.has(card.avatar)) return false;
    promptedAvatars.add(card.avatar);
    toast("info", "这张卡还在用旧版状态追踪,可以用向导升级到新版。点这里去看看。", "记恶", {
      timeOut: 10000,
      extendedTimeOut: 5000,
      onclick: () => jumpToUpgradeEntry(),
    });
    return true;
  } catch (e) {
    console.warn("[记恶] 升级提示检查失败:", e);
    return false;
  }
}

// =====================================================================
// 向导浮层
// =====================================================================

export function closeUpgradeWizard(reason = "user") {
  if (activeWizard) activeWizard.close(reason);
}

// 新面板样式的浮层(gm-modal);压在主控制面板上面。按键隔离(方向键 swipe、Ctrl+Enter 重生成、Esc 停止生成)
// 由打开方调用 guardModalKeys
function createModal(titleText, { width = "860px" } = {}) {
  const headerTitle = h("span", { class: "gm-modal-title", text: titleText });
  const closeX = h("button", { class: "gm-icon-btn gm-wiz-close", type: "button", title: "关闭" }, h("i", { class: "fa-solid fa-xmark" }));
  const body = h("div", { class: "gm-modal-body", style: "flex: 1; overflow-y: auto;" });
  const footer = h("div", { class: "gm-modal-foot", style: "justify-content: space-between;" });
  const content = h(
    "div",
    { class: "gm-modal", style: `width: min(${width}, calc(100vw - 24px)); height: 88vh; height: 88dvh;` },
    h("div", { class: "gm-modal-head" }, h("i", { class: "fa-solid fa-arrow-up-right-dots" }), headerTitle, h("span", { class: "gm-grow" }), closeX),
    body,
    footer,
  );
  const root = h("div", { class: "gm-modal-mask gm-theme gm-wizard" }, content);
  return { root, body, footer, headerTitle, closeX };
}

// 卡上 v6 规则来源,与 v6 对这张卡的实际口径一致(status_logic getStatusSettings):卡上有
// grudge_prompt_config 就用它,没有就用代码默认(自动注入的那份),不读全局 prompt_rules——
// 那只是某张卡的整份设置写回全局时顺带留下的副本,可能属于另一张卡
async function resolveSourceConfig(serverExt) {
  const card = serverExt?.grudge_prompt_config;
  if (Array.isArray(card)) return { kind: card.length ? "card" : "card_empty", config: card };
  try {
    const mod = await import("../config/default_status_prompts.js");
    return { kind: "default", config: mod.defaultStatusPrompts || [] };
  } catch {
    return { kind: "default", config: [] };
  }
}

async function loadV7Pure() {
  const out = { registry: null, ruleTexts: null, prompt: null, error: null };
  try {
    [out.registry, out.ruleTexts] = await Promise.all([import("./v7/registry.js"), import("./v7/rule_texts.js")]);
  } catch (e) {
    out.error = e;
  }
  try {
    out.prompt = await import("./v7/prompt_v7.js");
  } catch (e) {
    out.error = out.error || e;
  }
  return out;
}

const SOURCE_TEXT = {
  card: "规则来源:这张卡上保存的旧版状态提示词",
  card_empty: "这张卡上保存的旧版状态提示词是空的,没有可导入的规则;新版用内置规则",
  default: "这张卡上没保存过旧版状态提示词,规则取自默认状态提示词(旧版在这张卡上实际用的就是它)",
};

let wizardOpening = false; // 打开过程中有 await,防止连点开出两个向导

// 向导与备份恢复互斥:两边都写同一张卡的键
function otherDialogOpen(which) {
  if (which !== "wizard" && (activeWizard || wizardOpening)) return "卡升级向导已经打开";
  if (which !== "restore" && restoreOpen) return "备份恢复已经打开";
  return null;
}

function chatKeyOf(ctx) {
  if (!ctx) return null;
  return `${ctx.groupId ?? ""}|${ctx.characterId ?? ""}|${ctx.chatId ?? ""}`;
}

// 准备阶段(读服务器、加载 v7 模块)有 await:期间切了聊天就放弃打开,免得对着新聊天显示旧卡
function watchChatChange() {
  const ctx = getCtx();
  const startKey = chatKeyOf(ctx);
  const eventSource = ctx?.eventSource;
  const chatEvent = ctx?.event_types?.CHAT_CHANGED || "chat_id_changed";
  let changed = false;
  const onChanged = () => {
    changed = true;
  };
  try {
    eventSource?.on?.(chatEvent, onChanged);
  } catch {
    /* 订阅失败时仍比对聊天标识 */
  }
  return {
    changed() {
      return changed || chatKeyOf(getCtx()) !== startKey;
    },
    stop() {
      try {
        eventSource?.removeListener?.(chatEvent, onChanged);
      } catch {
        /* 解绑失败不影响流程 */
      }
    },
  };
}

export async function openUpgradeWizard(deps = {}) {
  const busyWith = otherDialogOpen("wizard");
  if (busyWith || activeWizard || wizardOpening) {
    toast("info", busyWith || "卡升级向导已经打开");
    return { ok: false, code: "already_open" };
  }
  wizardOpening = true;
  const watch = watchChatChange();
  let prepared;
  try {
    prepared = await prepareWizard(deps);
    if (prepared.ok && (watch.changed() || getCurrentCard()?.avatar !== prepared.state.avatar)) {
      toast("warning", "打开向导期间切换了聊天,已取消打开");
      prepared = { ok: false, result: { ok: false, code: "chat_changed" } };
    }
  } finally {
    watch.stop();
    wizardOpening = false;
  }
  if (!prepared.ok) return prepared.result;
  return runWizard(prepared);
}

async function prepareWizard(rawDeps) {
  const deps = await resolveDeps(rawDeps);
  const pc = precheck(deps);
  if (!pc.ok) {
    toast("warning", `暂时不能升级:${pc.reason}`);
    return { ok: false, result: { ok: false, code: "precheck", reason: pc.reason } };
  }
  const { ctx, card } = pc;
  if (card.character?.data?.extensions?.[CARD_KEYS.pipeline] === "v7") {
    toast("info", "这张卡已经在用新版");
    return { ok: false, result: { ok: false, code: "already_v7" } };
  }

  let serverExt;
  try {
    serverExt = await readCardExtensionsFromServer({ avatar: card.avatar });
  } catch (e) {
    toast("error", `读取角色卡失败:${describeError(e)}`);
    return { ok: false, result: { ok: false, code: "read_failed" } };
  }
  const v7 = await loadV7Pure();
  const source = await resolveSourceConfig(serverExt);
  const jbLines = String(v7.ruleTexts?.DEFAULT_JAILBREAK_V7 ?? "").split("\n").filter((l) => l.trim());
  const extraction = extractFromPromptConfig(source.config, {
    registry: v7.registry || null,
    builtinNotes: v7.ruleTexts ? [v7.ruleTexts.WORLD_RULES, v7.ruleTexts.USER_RULES, v7.ruleTexts.CHAR_RULES] : null,
    replacementLine: jbLines.length ? jbLines[jbLines.length - 1] : JAILBREAK_TASK_LINE_V7,
    replacementSentence: PREMISE_FIX_SENTENCE_V7,
  });

  const state = {
    step: 1,
    avatar: card.avatar,
    charName: card.character?.name || "",
    serverExt,
    source,
    extraction,
    v7,
    backup: null,
    config: null,
    busy: false,
    done: false,
  };
  return { ok: true, ctx, deps, state };
}

// 浮层本体:Promise 在向导关闭时 resolve({ok, code})
function runWizard({ ctx, deps, state }) {
  return new Promise((resolve) => {
    const modal = createModal(`把这张卡升级到新版 · ${state.charName}`);
    let resolved = false;
    const finish = (result) => {
      if (resolved) return;
      resolved = true;
      resolve(result);
    };
    const eventSource = ctx.eventSource;
    const chatEvent = ctx.event_types?.CHAT_CHANGED || "chat_id_changed";
    const onChatChanged = () => {
      if (activeWizard) {
        toast("warning", "已切换聊天,卡升级向导已关闭");
        activeWizard.close("chat_changed", true);
      }
    };
    let releaseKeys = null;
    activeWizard = {
      close(reason, force = false) {
        if (state.busy && !force) {
          toast("info", "正在写入,请等这一步完成");
          return;
        }
        try {
          eventSource?.removeListener?.(chatEvent, onChatChanged);
        } catch {
          /* 解绑失败不影响关闭 */
        }
        releaseKeys?.();
        modal.root.remove();
        activeWizard = null;
        finish(state.done ? { ok: true, code: "upgraded" } : { ok: false, code: reason });
      },
    };
    try {
      eventSource?.on?.(chatEvent, onChatChanged);
    } catch {
      /* 订阅失败时仍可手动关闭;写卡钉在原卡上,切卡后写入会被拒 */
    }
    modal.closeX.addEventListener("click", () => activeWizard?.close("user"));
    document.body.append(modal.root);
    releaseKeys = guardModalKeys(modal.root, {
      onEscape: () => {
        if (!state.busy) activeWizard?.close("user");
      },
    });
    renderStep(state, modal, deps);
  });
}

const STEP_TITLES = ["备份", "导入与确认", "差异", "写入", "完成"];

function renderStep(state, modal, deps) {
  modal.headerTitle.textContent = `把这张卡升级到新版 · ${state.charName} · 第 ${state.step} 步 / 共 5 步:${STEP_TITLES[state.step - 1]}`;
  const rerender = () => renderStep(state, modal, deps);
  const go = (n) => {
    state.step = n;
    rerender();
  };
  modal.body.replaceChildren();
  modal.footer.replaceChildren();
  if (state.step === 1) stepBackup(state, modal, deps, go);
  else if (state.step === 2) stepSelect(state, modal, go);
  else if (state.step === 3) stepDiff(state, modal, deps, go);
  else if (state.step === 4) stepWrite(state, modal, deps, go);
  else stepDone(state, modal, deps);
  modal.body.scrollTop = 0;
}

function footer(modal, left, right) {
  modal.footer.append(h("div", { class: "gm-btns" }, ...left), h("div", { class: "gm-btns" }, ...right));
}

// ---- 第 1 步:备份(必须先成功才能进入下一步)----

function stepBackup(state, modal, deps, go) {
  const ext = state.serverExt || {};
  modal.body.append(
    note("先把这张卡现有的状态追踪设置完整备份进角色卡,并从服务器读回核对;核对通过才能继续。备份只增不删,以前的备份都保留。"),
    heading("要备份的内容"),
  );
  const list = h("div", { style: "font-size: 13px;" });
  for (const k of BACKUP_KEYS) {
    list.append(h("div", { text: `${Object.hasOwn(ext, k) && ext[k] != null ? "有" : "无"}  ${keyText(k)}` }));
  }
  const pipe = ext[CARD_KEYS.pipeline];
  list.append(h("div", { text: `用哪一版:${pipe === "v7" || pipe === "v6" ? pipeText(pipe) : "没设过,备份里记为旧版"}` }));
  modal.body.append(list);
  const status = note(state.backup ? `备份已核对(备份时间 ${state.backup.ts})` : "", state.backup ? GREEN : null);
  modal.body.append(status);

  const next = button("下一步", () => go(2), "primary", { disabled: !state.backup });
  const run = button(
    state.backup ? "再备份一次" : "备份并核对",
    async (b) => {
      const pc = precheck(deps);
      if (!pc.ok || pc.card.avatar !== state.avatar) {
        status.style.color = RED;
        status.textContent = `不能备份:${pc.ok ? "当前角色已切换" : pc.reason}`;
        return;
      }
      b.disabled = true;
      state.busy = true;
      status.style.color = "";
      status.textContent = "正在备份并读回核对…";
      try {
        const res = await performBackup({ avatar: state.avatar });
        state.serverExt = res.serverExt;
        state.backup = { ts: res.ts };
        status.style.color = GREEN;
        status.textContent = `备份已核对(备份时间 ${res.ts})`;
        next.disabled = false;
      } catch (e) {
        reportIncident("card_upgrade", "backup_failed", describeError(e), { avatar: state.avatar, code: e?.code ?? null });
        status.style.color = RED;
        status.textContent = `备份失败,卡上什么都没改:${describeError(e)}`;
      } finally {
        state.busy = false;
        b.disabled = false;
      }
    },
    state.backup ? "secondary" : "primary",
  );
  footer(modal, [button("取消", () => activeWizard?.close("user"))], [run, next]);
}

// ---- 第 2 步:逐条导入与确认 ----

const HILITE = "border-left: 3px solid var(--g-warn, #e0a54e); background: rgba(224,165,78,0.08); padding-left: 6px;";

function exampleBadge() {
  return h("span", {
    class: "gm-tag warn",
    style: "margin-left:6px;",
    text: "含样例标记,改写去掉后才能勾选",
  });
}

// 可勾选的候选行:文本可在行内改写;带样例标记时不能勾选(D8 四 4)
function candidateRow(c, { label, builtinText = null, showRemoved = true } = {}) {
  const box = h("div", { style: "margin: 6px 0; padding: 6px 0; border-bottom: 1px solid var(--g-line, rgba(255,255,255,0.08));" });
  const cb = h("input", { type: "checkbox", class: "gm-check" });
  const ta = h("textarea", {
    class: "gm-textarea prose",
    rows: String(Math.min(6, Math.max(2, Math.ceil(String(c.text || "").length / 60)))),
    style: "width: 100%; box-sizing: border-box; font-size: 12px; margin-top: 4px;",
  });
  ta.value = String(c.text ?? "");
  const badgeSlot = h("span");
  const sync = () => {
    c.example = detectExampleMarks(c.text);
    c.flags = { example: c.example };
    if (c.example) c.checked = false;
    cb.checked = !!c.checked;
    cb.disabled = c.example || !String(c.text || "").trim();
    box.setAttribute("style", `margin: 6px 0; padding: 6px 0; border-bottom: 1px solid var(--g-line, rgba(255,255,255,0.08));${c.example ? HILITE : ""}`);
    badgeSlot.replaceChildren(c.example ? exampleBadge() : "");
  };
  cb.addEventListener("change", () => {
    c.checked = cb.checked;
  });
  ta.addEventListener("input", () => {
    const was = c.example;
    c.text = ta.value;
    sync();
    // 改写去掉样例标记后恢复可勾选,但不替用户勾上
    if (was && !c.example) cb.checked = !!c.checked;
  });
  box.append(
    h("label", { style: "display:flex; align-items:center; gap:6px; cursor:pointer;" }, cb, h("b", { text: label }), badgeSlot),
  );
  if (builtinText != null) {
    box.append(
      h(
        "div",
        { style: "display:grid; grid-template-columns: 1fr 1fr; gap: 8px;" },
        h("div", {}, h("div", { class: "gm-unit", text: "旧说明(可改写)" }), ta),
        h(
          "div",
          {},
          h("div", { class: "gm-unit", text: "新版内置说明" }),
          pre(builtinText || "(新版内置规则已经包含这一项)", "160px"),
        ),
      ),
    );
  } else {
    box.append(ta);
  }
  if (showRemoved && Array.isArray(c.removed) && c.removed.length) {
    box.append(
      details(
        `已去掉 ${c.removed.length} 句和新版冲突的内容`,
        false,
        ...c.removed.map((r) => note(`${r.text}\n原因:${r.reason}`)),
      ),
    );
  }
  sync();
  return box;
}

function stepSelect(state, modal, go) {
  const ex = state.extraction;
  const body = modal.body;
  body.append(note(SOURCE_TEXT[state.source.kind] || ""));
  body.append(note("下面每一项都要由你确认。卡上原来的旧版状态提示词一字不改,旧版照样按它运行;这里的选择只写进新版规则。"));

  // 破限
  body.append(heading("破限"));
  if (ex.jailbreak) {
    const list = h("div", { style: "font-size: 13px;" });
    for (const l of ex.jailbreak.lines) list.append(lineChoice(l, "替换为"));
    body.append(list);
  } else {
    body.append(note("这张卡没有破限,新版用内置破限。"));
  }

  // 前提
  body.append(heading("前提"));
  if (ex.premise) {
    const list = h("div", { style: "font-size: 13px;" });
    for (const s of ex.premise.sentences) list.append(lineChoice(s, "替换为"));
    body.append(list);
  } else {
    body.append(note("这张卡没有前提,新版用内置前提。"));
  }

  // 背景说明
  body.append(heading("背景说明"));
  if (ex.background) {
    // 背景说明对象本身就是候选:行内改写、勾选直接落在它上面,buildModuleConfig 读它
    body.append(candidateRow(ex.background, { label: "导入背景说明(去掉标签后的说明文字)", showRemoved: false }));
  } else {
    body.append(note("没有背景说明,新版用内置说明。"));
  }

  // 角色描述与用户设定
  body.append(heading("背景资料开关"));
  const infoRow = h("div", { style: "display:flex; gap:16px; flex-wrap:wrap;" });
  for (const [key, text] of [
    ["charInfo", "附上角色描述"],
    ["userInfo", "附上你的人设"],
  ]) {
    const cb = h("input", { type: "checkbox", class: "gm-check", checked: ex[key] !== false });
    cb.addEventListener("change", () => {
      ex[key] = cb.checked;
    });
    infoRow.append(h("label", { class: "gm-checkline" }, cb, text));
  }
  body.append(infoRow);

  // 时效说明
  if ((ex.stampFields && ex.stampFields.length) || ex.stampNote) {
    body.append(heading("时间标记说明"));
    if (ex.stampFields?.length) body.append(note(`这张卡记时间标记的字段和默认不同,新版会按这张卡的清单:${ex.stampFields.join("、")}`));
    if (ex.stampNote) body.append(note(ex.stampNote));
  }

  // 字段说明三区
  body.append(heading(`字段说明 · 可以导入(${ex.importable.length})`));
  if (!ex.importable.length) body.append(note("没有需要额外导入的字段说明。"));
  for (const c of ex.importable) body.append(candidateRow(c, { label: candidatePathLabel(c) || "(未指向字段)" }));

  body.append(heading(`字段说明 · 新版已内置(${ex.builtin.length},默认不勾选)`));
  body.append(note("新版内置规则里已经有这些说明。只在你觉得需要补充时勾选,勾选的内容会作为这张卡的补充规则。"));
  for (const c of ex.builtin) {
    body.append(candidateRow(c, { label: candidatePathLabel(c) || "(未指向字段)", builtinText: c.builtinText ?? "" }));
  }

  const conflictBox = h("div");
  for (const c of ex.conflicts) {
    conflictBox.append(
      h(
        "div",
        { style: `margin: 6px 0; padding: 6px 0; border-bottom: 1px solid var(--g-line, rgba(255,255,255,0.08));${c.example ? HILITE : ""}` },
        h("div", { style: "font-weight: bold;", text: candidatePathLabel(c) || "(格式、思考或结构类条目)" }),
        note(`不导入:${c.reason || ""}`, AMBER),
        pre(String(c.original || c.text || ""), "140px"),
      ),
    );
  }
  body.append(details(`字段说明 · 和新版冲突,不导入(${ex.conflicts.length})`, false, conflictBox));

  // 自加条目
  body.append(heading(`自己加的条目(${ex.extras.length},默认不勾选)`));
  if (!ex.extras.length) body.append(note("没有自己加的条目。"));
  for (const c of ex.extras) {
    const label = c.title ? `${c.title}` : c.source === "step3" ? "旧提示词第 10 条里没对应具体字段的规则" : "自己加的条目";
    body.append(candidateRow(c, { label }));
  }

  footer(modal, [button("取消", () => activeWizard?.close("user")), button("上一步", () => go(1))], [button("下一步:查看差异", () => go(3), "primary")]);
}

// 破限行、前提句:
// · 第一个冲突项给替换建议,默认勾选替换;取消替换时保留原句(原句带样例标记时也不保留);
// · 其后的冲突项默认删除,可手动勾"保留原句";
// · 带样例标记的项默认不保留,行内改写去掉标记后才能勾"保留原句"(D8 四 4)。
function lineChoice(item, replaceWord) {
  const box = h("div", { style: `margin: 4px 0; ${item.example ? HILITE : ""}` });
  if (item.replace) {
    const cb = h("input", { type: "checkbox", class: "gm-check", checked: !!item.checked });
    const orig = h("div", { style: "white-space: pre-wrap;", text: item.text });
    const apply = () => {
      orig.style.textDecoration = cb.checked ? "line-through" : "";
      orig.style.opacity = cb.checked ? "0.6" : "";
    };
    cb.addEventListener("change", () => {
      item.checked = cb.checked;
      apply();
    });
    apply();
    // 原生 append 会把 null 当文字 "null" 插进去,缺省项先滤掉
    box.append(
      ...[
        orig,
        h(
          "label",
          { style: "display:flex; gap:6px; align-items:flex-start; cursor:pointer; margin-top: 2px;" },
          cb,
          h("span", {}, h("b", { text: `${replaceWord}:` }), item.replace, item.reason ? h("span", { class: "gm-unit", text: `(${item.reason})` }) : null),
        ),
        item.example ? note("原句含样例标记:取消替换时原句也不保留", AMBER) : null,
      ].filter(Boolean),
    );
    return box;
  }
  if (!item.example && !item.conflict) {
    box.append(h("div", { style: "white-space: pre-wrap; opacity: 0.85;", text: item.text || " " }));
    return box;
  }
  // 冲突项(替换句已给在前面)与带样例标记的项:可选保留;带标记的先在行内改写
  const cb = h("input", { type: "checkbox", class: "gm-check" });
  const hint = h("span", { class: "gm-unit", style: "margin-left: 6px;" });
  const orig = item.example ? null : h("div", { style: "white-space: pre-wrap;", text: item.text || " " });
  const decorate = () => {
    if (!orig) return;
    const dropped = item.keep === false;
    orig.style.textDecoration = dropped ? "line-through" : "";
    orig.style.opacity = dropped ? "0.6" : "0.85";
  };
  const sync = () => {
    item.example = detectExampleMarks(item.text);
    if (item.example) item.keep = false;
    cb.checked = item.keep !== false;
    cb.disabled = item.example || !String(item.text || "").trim();
    box.setAttribute("style", `margin: 4px 0; ${item.example ? HILITE : ""}`);
    hint.textContent = item.example
      ? "含样例标记,改写去掉后才能保留"
      : item.conflict
        ? `(${item.reason || "和新版的输出格式冲突"})`
        : "";
    decorate();
  };
  cb.addEventListener("change", () => {
    item.keep = cb.checked;
    decorate();
  });
  box.append(h("label", { style: "display:flex; gap:6px; align-items:center; cursor:pointer;" }, cb, h("b", { text: "保留原句" }), hint));
  if (item.example) {
    const ta = h("textarea", {
      class: "gm-textarea prose",
      rows: "2",
      style: "width: 100%; box-sizing: border-box; font-size: 12px; margin-top: 4px;",
    });
    ta.value = String(item.text ?? "");
    ta.addEventListener("input", () => {
      item.text = ta.value;
      // 改写去掉标记后恢复可勾选,但不替用户勾上
      sync();
    });
    box.append(ta);
  } else {
    box.append(orig);
  }
  sync();
  return box;
}

// ---- 第 3 步:差异展示 ----

function buildPreviewTexts(state, config) {
  const { registry, prompt } = state.v7;
  if (!registry || !prompt) return null;
  const reg = registry.buildEffectiveRegistry({
    cardConfig: config,
    globalConfig: getGlobalV7Config(),
    // 升级后本卡即为 v7:按全局启用清单组装
    activeModules: getEnabledModules(),
    briefActive: isBriefEnabledSetting(),
  });
  let names = { userName: "", charName: "" };
  try {
    const cd = getContextData();
    names = { userName: cd.userName, charName: cd.charName };
  } catch {
    /* 名字取不到时保留宏原样 */
  }
  const gcPrompts = state.serverExt?.grudge_gc_prompts;
  const s = prompt.assembleStatusMessages({ registry: reg, ...names });
  const pick = typeof prompt.pickGcJailbreak === "function" ? prompt.pickGcJailbreak : (list) => (Array.isArray(list) ? list[0]?.content ?? null : null);
  const g = prompt.assembleGcMessages({ registry: reg, ...names, gcJailbreak: pick(gcPrompts) });
  return { s1: firstSegment(s), g1: firstSegment(g) };
}

// segments 按 S1 至 S6(GC 为 G1 至 G5)顺序给各段原文;第一段即静态段。
// 段也可能是 {id, text} 形态,两种都认,免得组装模块改形态时预览静默变空
function firstSegment(res) {
  const seg = Array.isArray(res?.segments) ? res.segments[0] : null;
  if (typeof seg === "string") return seg;
  if (seg && typeof seg.text === "string") return seg.text;
  return "";
}

function stepDiff(state, modal, deps, go) {
  const registryVersion = state.v7.registry?.REGISTRY_VERSION ?? "unknown";
  const config = buildModuleConfig(state.extraction, { registryVersion });
  state.config = config;
  const body = modal.body;
  let texts = null;
  try {
    texts = buildPreviewTexts(state, config);
  } catch (e) {
    console.warn("[记恶] v7 静态段预览组装失败:", e);
  }
  const rule10 = String(state.extraction.rule10Text || "");
  if (texts) {
    body.append(
      heading("字数对比"),
      note(`旧提示词第 10 条 ${rule10.length} 字;新版状态请求的固定部分 ${texts.s1.length} 字;新版校准请求的固定部分 ${texts.g1.length} 字`),
      details("新版状态请求的固定部分(全文)", true, pre(texts.s1, "360px")),
      details("新版校准请求的固定部分(全文)", false, pre(texts.g1, "360px")),
      details("旧提示词第 10 条和新版固定部分的逐行差异", false, diffView(rule10, texts.s1)),
    );
  } else {
    body.append(note("新版提示词组装模块没加载成功,暂时看不了固定部分。", AMBER));
    const slot = h("div");
    body.append(slot);
    fallbackRunnerPreview(slot, deps);
  }
  body.append(details("将要写入的新版规则(全文)", !texts, pre(JSON.stringify(config, null, 2), "360px")));
  footer(modal, [button("取消", () => activeWizard?.close("user")), button("上一步", () => go(2))], [button("下一步:写入", () => go(4), "primary")]);
}

// 纯组装加载失败时退回 runner.buildPromptPreview(只反映卡上现有配置,不含本次勾选)
async function fallbackRunnerPreview(slot, deps) {
  if (typeof deps.getV7Runner !== "function") return;
  try {
    const runner = await deps.getV7Runner();
    const res = await runner?.buildPromptPreview?.({ kind: "extract" });
    const sys = res?.messages?.find((m) => m.role === "system")?.content;
    if (sys && slot.isConnected) {
      slot.replaceChildren(details("按卡上现有配置组装的状态请求(不含本次勾选)", false, pre(sys, "360px")));
    }
  } catch (e) {
    console.warn("[记恶] runner 预览失败:", e);
  }
}

// ---- 第 4 步:写入(顺序固定)----

function stepWrite(state, modal, deps, go) {
  const body = modal.body;
  body.append(
    note("会依次写入两项,每写一项都从服务器读回核对,前一项失败就停:"),
    note("1. 本次确认的新版规则\n2. 把这张卡切换到新版"),
    note("卡上原来的旧版状态提示词、校准提示词等一字不改、不删;中途失败时这张卡仍是旧版,只多了备份和新版规则,可以放心重试。"),
  );
  const status = note("");
  body.append(status);
  const cancelBtn = button("取消", () => activeWizard?.close("user"));
  const backBtn = button("上一步", () => go(3));
  const write = button(
    "写入并启用新版",
    async (b) => {
      const ok = await gmConfirm({
        title: "写入并启用新版?",
        items: [
          "写入本次确认的新版规则;卡上原有的新版规则会被覆盖(第 1 步的备份里留着旧值)",
          "这张卡改用新版状态追踪",
          "之后随时可以切回旧版,或在「更多设置 › 回滚与备份」里从备份恢复",
        ],
        okText: "写入并启用",
        danger: false,
      });
      if (!ok) return;
      const pc = precheck(deps);
      if (!pc.ok || pc.card.avatar !== state.avatar) {
        status.style.color = RED;
        status.textContent = `不能写入:${pc.ok ? "当前角色已切换" : pc.reason}`;
        return;
      }
      if (!state.backup) {
        status.style.color = RED;
        status.textContent = "还没有确认过的备份,请回到第 1 步。";
        return;
      }
      // 写入期间不许退回上一步或取消:退回后再点写入会并发写两遍
      b.disabled = true;
      cancelBtn.disabled = true;
      backBtn.disabled = true;
      state.busy = true;
      status.style.color = "";
      status.textContent = "正在写入并逐项读回核对…";
      const res = await performUpgradeWrites({
        avatar: state.avatar,
        config: state.config,
        onStage: (k) => {
          status.textContent = `正在写入「${keyText(k)}」并读回核对…`;
        },
      });
      state.busy = false;
      if (res.ok) {
        state.done = true;
        go(5);
      } else {
        const e = res.error;
        const stage = res.stage;
        b.disabled = false;
        cancelBtn.disabled = false;
        backBtn.disabled = false;
        reportIncident("card_upgrade", "write_failed", describeError(e), { avatar: state.avatar, stage, code: e?.code ?? null });
        status.style.color = RED;
        if (e?.code === "read_failed") {
          // 回读失败:服务器上是否已存上无从确认,不能断言"卡仍为 v6"
          status.textContent = `写入「${keyText(stage)}」后从服务器读回失败,确认不了有没有存上:${describeError(e)}。可以重试(重复写同样的值没有副作用),或刷新网页后在「状态追踪」卡里看这张卡现在用哪一版。`;
        } else {
          status.textContent =
            stage === "grudge_module_config"
              ? `写入新版规则失败:${describeError(e)}。这张卡仍是旧版,可以放心重试。`
              : `新版规则已写入,但切换到新版失败:${describeError(e)}。这张卡仍是旧版,只多了备份和新版规则,可以放心重试。`;
        }
      }
    },
    "primary",
  );
  footer(modal, [cancelBtn, backBtn], [write]);
}

// ---- 第 5 步:完成 ----

function stepDone(state, modal, deps) {
  modal.body.append(
    note("升级完成:这张卡现在用新版状态追踪。", GREEN),
    note(`备份时间 ${state.backup?.ts ?? ""}。想回去可以在「状态追踪」卡里切回旧版,或在「更多设置 › 回滚与备份」里从备份恢复。`),
  );
  dismissedAvatars.add(state.avatar);
  document.getElementById(BANNER_ID)?.remove();
  emitStatusSettingsChanged([CARD_KEYS.moduleConfig, CARD_KEYS.pipeline], "card");
  safeCall(deps.refreshStatusTab);
  toast("success", "这张卡已升级到新版");
  footer(modal, [], [button("完成", () => activeWizard?.close("done"), "primary")]);
}

// =====================================================================
// 从备份恢复(D8 四 8)
// =====================================================================

let restoreOpen = false;

export async function openRestoreDialog(rawDeps = {}) {
  if (restoreOpen) return { ok: false, code: "already_open" };
  const busyWith = otherDialogOpen("restore");
  if (busyWith) {
    toast("info", `${busyWith},请先关闭它`);
    return { ok: false, code: "wizard_open" };
  }
  restoreOpen = true; // 打开过程中有 await,先占位防连点
  let ext;
  let deps;
  let pc;
  const watch = watchChatChange();
  try {
    deps = await resolveDeps(rawDeps);
    pc = precheck(deps, { forRestore: true });
    if (!pc.ok) {
      toast("warning", `暂时不能恢复:${pc.reason}`);
      restoreOpen = false;
      return { ok: false, code: "precheck", reason: pc.reason };
    }
    ext = await readCardExtensionsFromServer({ avatar: pc.card.avatar });
  } catch (e) {
    toast("error", `读取角色卡失败:${describeError(e)}`);
    restoreOpen = false;
    return { ok: false, code: "read_failed" };
  } finally {
    watch.stop();
  }
  if (watch.changed() || getCurrentCard()?.avatar !== pc.card.avatar) {
    toast("warning", "打开备份恢复期间切换了聊天,已取消打开");
    restoreOpen = false;
    return { ok: false, code: "chat_changed" };
  }
  const { ctx, card } = pc;
  const root = isPlainObject(ext[CARD_KEYS.backup]) ? ext[CARD_KEYS.backup] : {};
  const backups = listBackups(root);
  if (!backups.length) {
    toast("info", "这张卡还没有备份");
    restoreOpen = false;
    return { ok: false, code: "no_backup" };
  }
  return new Promise((resolve) => {
    const modal = createModal(`从备份恢复 · ${card.character?.name || ""}`, { width: "760px" });
    let busy = false;
    let done = false;
    const eventSource = ctx.eventSource;
    const chatEvent = ctx.event_types?.CHAT_CHANGED || "chat_id_changed";
    let releaseKeys = null;
    let closed = false;
    const close = (code) => {
      if (closed) return;
      if (busy && code !== "chat_changed") {
        toast("info", "正在写回,请等这一步完成");
        return;
      }
      closed = true;
      try {
        eventSource?.removeListener?.(chatEvent, onChatChanged);
      } catch {
        /* 解绑失败不影响关闭 */
      }
      releaseKeys?.();
      modal.root.remove();
      restoreOpen = false;
      resolve(done ? { ok: true, code: "restored" } : { ok: false, code });
    };
    const onChatChanged = () => {
      toast("warning", "已切换聊天,备份恢复已关闭");
      close("chat_changed");
    };
    try {
      eventSource?.on?.(chatEvent, onChatChanged);
    } catch {
      /* 同上 */
    }
    modal.closeX.addEventListener("click", () => close("user"));

    const sel = h("select", { class: "gm-select", style: "min-width: 260px;" });
    for (const b of backups) {
      sel.append(h("option", { value: b.ts, text: `${b.ts} · ${b.keyCount} 项${b.ext_version ? ` · 记恶 ${b.ext_version}` : ""}` }));
    }
    const planBox = h("div");
    const status = note("");
    let plan = null;
    const showPlan = () => {
      plan = planRestore(root[sel.value], ext);
      planBox.replaceChildren();
      if (!plan.ok) {
        planBox.append(note("这份备份不完整,不能恢复。", RED));
        return;
      }
      for (const it of plan.items) {
        const label = it.same ? "和卡上现在的一样" : it.current === undefined ? "卡上现在没有这一项" : "和卡上现在的不同";
        const block = h(
          "div",
          { style: "margin: 6px 0; padding: 4px 0; border-bottom: 1px solid var(--g-line, rgba(255,255,255,0.08));" },
          h("b", { text: keyText(it.key) }),
          h("span", { class: it.same ? "gm-tag" : "gm-tag warn", style: "margin-left: 8px;", text: label }),
          it.note ? note(it.note, AMBER) : null,
        );
        if (!it.same) {
          const cur = it.current === undefined ? "" : JSON.stringify(it.current, null, 2);
          block.append(details("查看差异(减号是卡上现在的,加号是备份里的)", false, diffView(cur, JSON.stringify(it.value, null, 2))));
        }
        planBox.append(block);
      }
    };
    sel.addEventListener("change", showPlan);
    modal.body.append(
      note("选一份备份,和卡上现在的设置对照后写回:逐项写回并读回核对,「用哪一版」一定会写回(很早的备份里没记的按旧版)。卡上别的设置和备份本身不动。点「恢复这份备份」后,会先把卡上现在的设置再备份一份,恢复错了还能恢复回来。"),
      h("div", { style: "margin: 8px 0;" }, sel),
      planBox,
      status,
    );
    showPlan();

    const run = button(
      "恢复这份备份",
      async (b) => {
        if (!plan?.ok) return;
        const changed = plan.items.filter((it) => !it.same || it.key === CARD_KEYS.pipeline);
        const ok = await gmConfirm({
          title: "恢复这份备份?",
          items: [
            `把备份 ${sel.value} 里的 ${changed.length} 项写回角色卡:${changed.map((it) => keyText(it.key)).join("、")}`,
            "写回前会先把卡上现在的设置备份一份,恢复错了可以再恢复回来",
          ],
          okText: "恢复",
        });
        if (!ok) return;
        const again = precheck(deps, { forRestore: true });
        if (!again.ok || again.card.avatar !== card.avatar) {
          status.style.color = RED;
          status.textContent = `不能恢复:${again.ok ? "当前角色已切换" : again.reason}`;
          return;
        }
        b.disabled = true;
        busy = true;
        status.style.color = "";
        status.textContent = "正在先备份卡上现在的设置…";
        const res = await backupThenRestore({
          avatar: card.avatar,
          plan,
          onStage: (k) => {
            status.textContent = `正在写回「${keyText(k)}」并读回核对…`;
          },
        });
        busy = false;
        const written = res.written || [];
        if (res.ok) {
          done = true;
          status.style.color = GREEN;
          status.textContent = `已恢复备份 ${sel.value}:写回了 ${written.map(keyText).join("、")}${res.preBackupTs ? `。恢复前的设置备份为 ${res.preBackupTs}` : ""}`;
          emitStatusSettingsChanged(written, "card");
          safeCall(deps.refreshStatusTab);
          toast("success", "已从备份恢复");
          modal.footer.replaceChildren();
          footer(modal, [], [button("完成", () => close("done"), "primary")]);
        } else {
          b.disabled = false;
          reportIncident(res.stage === "pre_backup" ? "v7_rollback" : "card_upgrade", res.stage === "pre_backup" ? "pre_restore_backup_failed" : "restore_failed", describeError(res.error), { avatar: card.avatar, written, ts: sel.value });
          status.style.color = RED;
          status.textContent =
            res.stage === "pre_backup"
              ? `恢复前先备份现在的设置失败,所以没有恢复(卡上什么都没改):${describeError(res.error)}。可以重试。`
              : `恢复中断:${describeError(res.error)}。已写回:${written.length ? written.map(keyText).join("、") : "无"}。可以重试。`;
        }
      },
      "primary",
    );
    footer(modal, [button("取消", () => close("user"))], [run]);
    document.body.append(modal.root);
    releaseKeys = guardModalKeys(modal.root, { onEscape: () => close("user") });
  });
}

// 供调试查看会话内提示状态
export function getUpgradePromptState() {
  return {
    prompted: [...promptedAvatars],
    banner: [...bannerAvatars],
    dismissed: [...dismissedAvatars],
    wizardOpen: !!activeWizard,
    restoreOpen,
  };
}
