// @ts-nocheck
// 记忆检索页(2026-11-28 面板重做,R1):整页骨架 + 按意思找(向量检索)的全部设置。
//
// 页面(#tab-rag)从上到下:
//  卡A「检索开关」(全局)       记忆检索总开关、出错暂停提示、新总结自动存进向量库;关键词检索的开关由 R2 画进 #gm-ret-a-bm25
//  卡B「本聊天用到的记忆库」(本聊天)  向量库列表、本聊天向量状态、管理关联的库、导入/导出;关键词库在 #gm-ret-b-bm25(R2)
//  卡C「每次找多少、怎么排」(全局) 条数、相关度、倍率、重新排序、超额时按什么留;关键词条数在 #gm-ret-c-bm25(R2)
//  卡D「找到的记忆放在哪」(全局)   注入位置、触发方式与关键词、模板
//  卡E「看看检索效果」             最近一次检索、检索实验室(retrieval_extras.js);关键词那半在 #gm-ret-e-bm25(R2)
//  更多设置:检索前后的额外步骤(retrieval_extras.js)/ 检索词怎么拼 / 检索策略(本卡)/ 回响与守卫 / 关键词词典(R2)
//
// initRagSettings() 可以反复调用(index.js 切聊天时会再调):第一次画整页;之后只刷新本聊天、本卡的部分,
// 全局卡里没保存的改动留着,R2 宿主里的内容不动。
// 保存一律"先取现有设置对象,只改这张卡负责的几项"(patchRagGlobal / patchInjectionSettings / writeCardStrategy)。
import { toggleAllSummariesState, syncRagSettingsToWorldbook } from "./worldbook_api.js";
import { getSmartCollectionId, isMasterEnabled, reportIncident } from "./utils.js";
import { RegexListComponent } from "./regex_ui.js";
import {
  esc,
  scope,
  tag,
  sw,
  num,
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
  btns,
  modal,
  openModal,
  closeModal,
  confirm,
  prompt as gmPrompt,
  alertBox,
  choose,
  toast,
  markDirty,
  clearDirty,
} from "./mainpanel/kit.js";
import { onPageShow, isPageVisible, refreshNavDots } from "./mainpanel/shell.js";
import { labCardHtml, extrasSectionHtml, bindRetrievalExtras, clearLabResults } from "./mainpanel/retrieval_extras.js";
import {
  strategyBodyHtml,
  readStrategyForm,
  refreshStrategyBadges,
  updateDistributedState,
  renderPromptList,
  bindPromptListEvents,
  commitOpenPromptEdit,
  renderUnifiedFileList,
  openVectorPreview,
  openStatusRulesModal,
  openPeriodModal,
  openHolidayModal,
} from "./rag_ui_components.js";
import { showVectorStatusModal, checkAndSyncDirtyVectors } from "./rag_status.js";
import {
  listCollections,
  getAvailableCollections,
  deleteCollection,
  embedBadgePlaceholder,
  fillEmbedBadges,
  getGuardConfig,
  getCooldownQueryPayload,
  redactKnownSecrets,
} from "./db_api.js";
import { describeRetrievalCategory as categoryLabel, getEffectiveSettings } from "./rag_logic.js";
import {
  NUM_SPEC,
  readNum,
  ragGlobalView,
  strategyView,
  pickCardStrategy,
  applyStrategyForm,
  templateHints,
  libraryRows,
  exportRows,
  exportFileName,
  importLibName,
  safeLibName,
  stepText,
  sanitizeStrategyImport,
  mergeImportedStrategy,
  describeStrategyImport,
} from "./rag_panel_logic.js";

const ROOT = "grudge_memory_system";
const MODULE = "rag_panel"; // 本页失败路径的事故代号(写进 mainpanel/incidents.js 的 MODULE_TEXT,见报告)

function stCtx() {
  return SillyTavern.getContext();
}
function $id(id) {
  return document.getElementById(id);
}

// ==========================================
// 默认值(旧接口还在用;新界面的显示值按检索时实际取值算,见 rag_panel_logic.ragGlobalView)
// ==========================================
export const DEFAULT_RAG_SETTINGS = {
  rag_enabled: true,
  base_life: 1,
  imp_life: 2,
  echo_max_count: 10,
  rerank_enabled: false,
  rerank_count: 30,
  fusion_rank_mode: "relevance",
  cooldown_enabled: true,
  cooldown_minutes: 30,
  embed_guard_enabled: true,
  min_score: 0.2,
  base_count: 2,
  virtual_time_mode: false,
  recent_weight: 0.05,
  distributed_retrieval: true,
  strategy_settings: {
    candidate_multiplier: 2,
    important: { labels: ["Important"], count: 1 },
    special: { count: 1 },
    period: { count: 1 },
    status: { labels: ["Sick", "Injury"], count: 1, rules: [] },
    diversity: { count: 2 },
  },
  // 节日按卡设置(config/default_rag_strategy.js);检索按 range_before / range_after 算节前节后(毛病 61:旧示例的 trigger_days 检索不认)
  holidays: [],
  period_config: { enabled: true, events: [] },
  regex_strings: [],
  skip_layer_zero: true,
  regex_skip_user: true,
  vector_prompt: [{ type: "context", count: 2 }],
  auto_vectorize: true,
  injection_settings: {
    strategy: "constant",
    position: "at_depth",
    role: "system",
    depth: 9999,
    order: 100,
    recent_count: 2,
    template:
      "<recalledMemories>[IMPORTANT: The following are retrieved HISTORICAL memories. Use them ONLY to enrich internal monologues, add nostalgia, or reference the past. They are STRICTLY THE PAST. You MUST NOT treat them as current events. CONFLICT RULE: if any memory contradicts the current state variables (status block), the state variables are AUTHORITATIVE — the memory is outdated; never resurrect facts the state has overwritten (deaths, breakups, relocations, item loss).]\n{{chatHistory}}\n</recalledMemories>\n<immediateHistory>\n{{recent_history}}\n</immediateHistory>",
  },
};

// ==========================================
// 1. 设置的读写(只改负责的那几项)
// ==========================================

// 全局检索设置的原对象(没存过时是 undefined)
export function getRagRaw() {
  try {
    return stCtx().extensionSettings?.[ROOT]?.rag;
  } catch (e) {
    return undefined;
  }
}

// 全局检索设置的显示值:和检索时实际取值同一口径
export function getRagView() {
  return ragGlobalView(getRagRaw());
}

// 只改给定的几项全局检索设置:先取现有对象再改这几项,绝不拿旧副本整份写回
export function patchRagGlobal(patch = {}) {
  const c = stCtx();
  if (!c.extensionSettings[ROOT] || typeof c.extensionSettings[ROOT] !== "object") c.extensionSettings[ROOT] = {};
  const root = c.extensionSettings[ROOT];
  if (!root.rag || typeof root.rag !== "object") root.rag = {};
  for (const [k, v] of Object.entries(patch)) {
    root.rag[k] = v !== null && typeof v === "object" ? structuredClone(v) : v;
  }
  c.saveSettingsDebounced?.();
  return root.rag;
}

// 注入设置同理:并进现有的 injection_settings,手加的注入上限等别的键都留着(毛病 18)
export function patchInjectionSettings(patch = {}) {
  const rag = patchRagGlobal({});
  const cur = rag.injection_settings && typeof rag.injection_settings === "object" ? rag.injection_settings : {};
  rag.injection_settings = { ...cur, ...structuredClone(patch) };
  stCtx().saveSettingsDebounced?.();
  return rag.injection_settings;
}

// 卡C 的几项。候选倍率检索时先取 strategy_settings.candidate_multiplier 再取根上的,两处一起写,显示和实际一致
export function saveRetrievalCounts(values = {}) {
  const rag = patchRagGlobal(values);
  if (values.candidate_multiplier !== undefined && rag.strategy_settings && typeof rag.strategy_settings === "object") {
    rag.strategy_settings.candidate_multiplier = values.candidate_multiplier;
  }
  return rag;
}

// 当前角色卡;群聊或没打开聊天时为 null
export function getCardContext() {
  try {
    const c = stCtx();
    const cid = c.characterId;
    if (cid === undefined || cid === null || cid === "") return null;
    const ch = c.characters?.[cid];
    if (!ch) return null;
    const ext = ch.data?.extensions?.grudge_rag_settings;
    return { cid, name: ch.name || "", avatar: ch.avatar || "", hasOwn: !!(ext && typeof ext === "object" && Object.keys(ext).length) };
  } catch (e) {
    return null;
  }
}

function currentCardKey() {
  const info = getCardContext();
  return info ? `${info.cid}|${info.avatar}` : "none";
}
function currentChatKey() {
  try {
    return String(stCtx().chatId || "");
  } catch (e) {
    return "";
  }
}

// 这张卡实际生效的检索策略(卡上没存过就是默认策略;群聊时是全局残留值或代码缺省)
export function getStrategyView() {
  return strategyView(getEffectiveSettings());
}

// 写本卡的检索策略:以实际生效的策略为底,mutator 改完后只写卡上认的几项(候选倍率不进卡)
export async function writeCardStrategy(mutator) {
  const info = getCardContext();
  if (!info) throw new Error("现在没有选角色卡(群聊或没打开聊天),检索策略存不到卡上");
  const base = getStrategyView();
  const next = (typeof mutator === "function" ? mutator(structuredClone(base)) : null) || base;
  const out = pickCardStrategy(next);
  await stCtx().writeExtensionField(info.cid, "grudge_rag_settings", out);
  return out;
}

// 旧接口:全局设置 + 本卡检索策略合在一起的只读副本(新代码请用 getRagView / getStrategyView)
export function getRagSettings() {
  const raw = getRagRaw();
  const merged = raw ? { ...structuredClone(DEFAULT_RAG_SETTINGS), ...structuredClone(raw) } : structuredClone(DEFAULT_RAG_SETTINGS);
  Object.assign(merged, pickCardStrategy(getStrategyView()));
  merged.strategy_settings = { ...(merged.strategy_settings || {}), candidate_multiplier: ragGlobalView(raw).candidate_multiplier };
  return merged;
}

export function getChatRagFiles() {
  const context = stCtx();
  if (!context.chatId || !context.chatMetadata) return [];
  // 没存过时返回 undefined,init 据此判断"第一次打开这个聊天"
  return context.chatMetadata["grudge_rag_active_files"];
}

export async function saveChatRagFiles(files) {
  const context = stCtx();
  if (!context.chatId) return;
  const uniqueFiles = [...new Set(files)].filter(Boolean);
  context.chatMetadata["grudge_rag_active_files"] = uniqueFiles;
  await context.saveMetadata();
}

// ==========================================
// 2. 最近一次检索(只在内存里,刷新网页或换聊天就清空)
// ==========================================
let _lastRetrievalResult = null;

export function clearLastRetrievalResult() {
  _lastRetrievalResult = null;
  setLastResultBrief();
}

// rag_logic.queryDual 每轮主检索后调用
export function updateLastRetrievalResult(data) {
  _lastRetrievalResult = { ...(data || {}), _at: Date.now(), _chat: currentChatKey() };
  setLastResultBrief();
}

function fmtClock(ts) {
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return "?";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function setLastResultBrief() {
  const el = $id("gm-ret-last-brief");
  if (!el) return;
  const r = _lastRetrievalResult;
  if (!r || (r._chat && r._chat !== currentChatKey())) el.textContent = "本聊天还没有记录";
  else el.textContent = `${fmtClock(r._at)} · 按意思找到 ${(r.vector_chat_results || []).length} 条`;
}

// ==========================================
// 3. 出错暂停(密钥或余额出错后暂停向量 / 重排调用)
// ==========================================
let _cooldownState = [];

export function getActiveCooldowns() {
  return _cooldownState.filter((c) => Number(c.until) > Date.now());
}

export function updateCooldownBanner(active) {
  _cooldownState = (Array.isArray(active) ? active : []).filter((c) => Number(c.until) > Date.now());
  const el = $id("rag_cooldown_banner");
  if (!el) return;
  if (!_cooldownState.length) {
    el.classList.add("gm-hidden");
    el.innerHTML = "";
    return;
  }
  const lines = _cooldownState
    .map((c) => {
      const rr = c.channel === "rerank";
      return `<div>${esc(`${rr ? "找到后重新排序" : "按意思找(向量模型)"}因为${categoryLabel(c.category)}问题暂停到 ${fmtClock(c.until)},${rr ? "期间按向量分数排序" : "期间只用关键词检索"}`)}</div>`;
    })
    .join("");
  const masterOn = isMasterEnabled();
  el.innerHTML = `<div class="gm-callout warn gm-ret-cooldown"><i class="fa-solid fa-circle-pause"></i><div class="gm-grow">${lines}</div>${btn({
    id: "rag_btn_clear_cooldown",
    text: "立即恢复",
    icon: "fa-unlock",
    small: true,
    title: masterOn ? "充值或换了密钥后点这里,下一轮检索马上恢复" : "记恶总开关关着,现在用不了",
    attrs: masterOn ? undefined : { disabled: true },
  })}</div>`;
  el.classList.remove("gm-hidden");
}

function refreshCooldownBanner() {
  let payload = {};
  try {
    payload = getCooldownQueryPayload();
  } catch (e) {
    /* 取不到就不带 */
  }
  $.ajax({
    url: "/api/plugins/grudge-rag/cooldown",
    type: "POST",
    contentType: "application/json",
    data: JSON.stringify(payload),
    timeout: 8000,
    success: (res) => updateCooldownBanner(res?.active || []),
    error: () => {},
  });
}

function clearCooldown() {
  if (!isMasterEnabled()) {
    toast("warning", "记恶总开关关着,现在用不了");
    return;
  }
  const b = $id("rag_btn_clear_cooldown");
  if (b) b.disabled = true;
  $.ajax({
    url: "/api/plugins/grudge-rag/cooldown/clear",
    type: "POST",
    contentType: "application/json",
    data: JSON.stringify({}),
    timeout: 8000,
    success: (res) => {
      updateCooldownBanner(res?.active || []);
      toast("success", `已解除 ${res?.cleared ?? 0} 条暂停,下一轮检索会重新调用模型`);
    },
    error: (xhr) => {
      if (b) b.disabled = false;
      toast("error", `解除暂停失败:${xhr.responseText || xhr.statusText || "后端没有回应"}`);
    },
  });
}

// ==========================================
// 4. 页面骨架
// ==========================================
const R2_HOST = (id) => `<div id="${id}" class="gm-card gm-ret-host"></div>`;

function cardA(v) {
  return card({
    id: "gm-ret-a",
    icon: "fa-toggle-on",
    title: "检索开关",
    scope: "global",
    jump: "检索开关",
    body:
      `<div id="rag_cooldown_banner" class="gm-hidden"></div>` +
      row({
        label: "启用记忆检索",
        desc: "整个记忆检索的总开关。开着时每轮按意思找(向量检索),下面的「按关键词找」可以另外开关;关掉后整个记忆检索都停下:按意思找、按关键词找、知识库都不再检索,新总结也不再存进向量库(关键词库照常按它自己的开关构建)。切换时还会改本聊天世界书里的总结条目:开 = 这些条目关掉,改由检索挑出相关的几段放进提示词;关 = 这些条目重新打开,整段发给主模型。",
        ctrl: sw({ id: "rag_master_switch", checked: v.rag_enabled, instant: true }),
      }) +
      `<div id="gm-ret-off-note"></div>` +
      `<div id="gm-ret-a-subs" class="gm-sub-rows">` +
      row({
        label: "新总结自动存进向量库",
        desc: "写好一批总结后,马上逐段调用向量模型存进本聊天的向量库。关掉后总结照样写进世界书,但不存向量;之后要到「本聊天向量状态」里点「补存没存进去的」。",
        ctrl: sw({ id: "rag_auto_vectorize", checked: v.auto_vectorize, instant: true }),
      }) +
      R2_HOST("gm-ret-a-bm25") +
      `</div>`,
  });
}

function cardB() {
  return card({
    id: "gm-ret-b",
    icon: "fa-database",
    title: "本聊天用到的记忆库",
    scope: "chat",
    jump: "本聊天用到的记忆库",
    sub: "默认只查本聊天自己的库;也可以关联别的聊天的库一起查。",
    body:
      `<div class="gm-ret-subhead">向量库(按意思找)</div>` +
      `<div class="gm-row-desc">本聊天每轮按意思找时查下面这些库;每个库后面标着它是用哪个向量模型、多少维存的。</div>` +
      `<div id="rag_file_list" class="gm-list"></div>` +
      btns(
        btn({ id: "rag_btn_status", text: "本聊天向量状态", icon: "fa-list-check", small: true, title: "看每段总结有没有存进向量库" }),
        btn({ id: "rag_btn_import", text: "管理关联的库", icon: "fa-link", small: true, title: "改本聊天查哪些库;也能删库、重建、合并" }),
        btn({ id: "rag_btn_upload_zip", text: "导入向量库(zip)", icon: "fa-file-import", small: true, title: "上传备份的 zip;和已有的库同名时会覆盖(会先问你)" }),
        btn({ id: "rag_btn_download_zip", text: "导出向量库", icon: "fa-file-export", small: true, title: "选库下载 zip 备份" }),
      ) +
      `<input type="file" id="rag_input_import_zip" accept=".zip" style="display:none">` +
      R2_HOST("gm-ret-b-bm25"),
  });
}

function cardC(v) {
  return card({
    id: "gm-ret-c",
    icon: "fa-sliders",
    title: "每次找多少、怎么排",
    scope: "global",
    jump: "每次找多少",
    body:
      row({
        label: "每次至少找几条",
        desc: "按意思找时取最相关的前几条;本卡没开「分几路额外找」时,这就是每轮找到的总条数。",
        ctrl: num({ id: "rag_base_count", value: v.base_count, ...specAttrs("base_count"), unit: "条" }),
      }) +
      row({
        label: "最低相关度",
        desc: "相关度低于这个分数的不要。0.01 到 1,越高越严。",
        ctrl: num({ id: "rag_min_score", value: v.min_score, ...specAttrs("min_score"), step: 0.01 }),
      }) +
      row({
        label: "候选放大倍数",
        desc: "每一路先多找几倍的候选再去重挑选;本卡没开「分几路额外找」时用不到这个数。",
        ctrl: num({ id: "rag_multiplier", value: v.candidate_multiplier, ...specAttrs("candidate_multiplier"), unit: "倍" }),
      }) +
      R2_HOST("gm-ret-c-bm25") +
      row({
        label: "找到后重新排序",
        desc: "让重排模型给找到的记忆再打一次分、按分数重新排,每轮多调用一次重排模型。要先在「模型接口」页配好重排模型;本卡没开「分几路额外找」时不运行。",
        ctrl: sw({ id: "rag_rerank_switch", checked: v.rerank_enabled }),
      }) +
      subRows(
        row({
          id: "gm-ret-rerank-count-row",
          label: "送去重新排序的条数上限",
          desc: "基础和重要两路找到的,最多送多少条去重排。",
          ctrl: num({ id: "rag_rerank_count", value: v.rerank_count, ...specAttrs("rerank_count"), unit: "条" }),
        }),
      ) +
      row({
        label: "超出注入上限时按什么留",
        desc: "找到的太多、超过「更多设置 › 回响与守卫」里的注入上限、要删掉一部分时,按什么决定留谁:按相关度(推荐)留最相关的;旧版做法按时间线上的位置排,实际会留下最早的那些。",
        ctrl: sel({
          id: "rag_fusion_rank_mode",
          options: [
            ["relevance", "按相关度(推荐)"],
            ["legacy", "按时间顺序(旧版)"],
          ],
          value: v.fusion_rank_mode,
        }),
      }),
    foot: foot({ right: saveBtn({ id: "rag_btn_save_settings_top" }) }),
  });
}

function cardD(v) {
  const inj = v.injection;
  return card({
    id: "gm-ret-d",
    icon: "fa-location-crosshairs",
    title: "找到的记忆放在哪",
    scope: "global",
    jump: "放在哪",
    sub: "找到的记忆写进本聊天世界书里的一个条目(名叫 [GRUDGE_Chat_History_Container]),由酒馆按下面的设置放进提示词。",
    body:
      row({
        label: "什么时候插入",
        desc: "每轮都插(推荐);或者只在最近的聊天里出现下面的触发关键词时才插。",
        ctrl: sel({
          id: "rag_inject_strategy",
          options: [
            ["constant", "每轮都插(推荐)"],
            ["selective", "出现关键词时才插"],
          ],
          value: inj.strategy,
        }),
      }) +
      subRows(
        row({
          id: "gm-ret-inject-keys-row",
          label: "触发关键词",
          stack: true,
          desc: "选了「出现关键词时才插」才用:最近的聊天里出现这些词时才把找到的记忆放进去。用逗号或换行分开;留空时用旧的写死关键词,基本不会触发。",
          ctrl: area({ id: "gm-ret-inject-keys", value: inj.selective_keys, rows: 2, mono: false, placeholder: "用逗号或换行分开" }),
        }),
      ) +
      row({
        label: "插在哪里",
        desc: "按深度插入 = 插在聊天记录里倒数第几条的位置;也可以插在角色定义之前或之后。",
        ctrl: sel({
          id: "rag_inject_position",
          options: [
            ["at_depth", "按深度插入"],
            ["before_character_definition", "角色定义之前"],
            ["after_character_definition", "角色定义之后"],
          ],
          value: inj.position,
        }),
      }) +
      subRows(
        row({
          id: "gm-ret-inject-depth-row",
          label: "插入深度",
          desc: "按深度插入时,插在倒数第几条消息的位置(0 = 最后)。选了别的位置时用不到。",
          ctrl: num({ id: "rag_inject_depth", value: inj.depth, ...specAttrs("depth") }),
        }),
      ) +
      row({
        label: "排序",
        desc: "同一个位置有好几个条目时谁先谁后(数字小的在前)。",
        ctrl: num({ id: "rag_inject_order", value: inj.order, ...specAttrs("order") }),
      }) +
      row({
        label: "另外固定带上最新几条总结",
        desc: "0 = 不带。这几条最新的总结不参与检索,每轮直接放进去;模板里用 {{recent_history}} 指定放在哪,没写就接在末尾。",
        ctrl: num({ id: "rag_inject_recent_count", value: inj.recent_count, ...specAttrs("recent_count"), unit: "条" }),
      }) +
      `<div id="gm-ret-tpl-hint"></div>` +
      more({
        id: "gm-ret-d-more",
        title: "模板和身份",
        hint: "平时不用动",
        body:
          row({
            label: "以谁的身份插入",
            desc: "插进提示词时算谁说的:系统、你,还是 AI。",
            ctrl: sel({
              id: "rag_inject_role",
              options: [
                ["system", "系统"],
                ["user", "你"],
                ["assistant", "AI"],
              ],
              value: inj.role,
            }),
          }) +
          row({
            label: "插入的文字模板",
            stack: true,
            desc: "{{chatHistory}}(也可以写 {{rag}})换成找到的记忆,{{recent_history}} 换成最新几条总结。",
            ctrl: area({ id: "rag_inject_template", value: inj.template, rows: 6 }),
          }),
      }),
    foot: foot({
      note: "保存后马上改本聊天世界书里的注入条目(知识库的注入条目也会按知识库页的设置重写一遍)。",
      right: saveBtn({ id: "rag_btn_save_injection", manual: true }),
    }),
  });
}

function cardE() {
  return card({
    id: "gm-ret-e",
    icon: "fa-flask",
    title: "看看检索效果",
    jump: "看看检索效果",
    body:
      row({
        label: "最近一次检索",
        scope: "chat",
        desc: `上一轮生成前两种找法各找到了哪些记忆(分「按意思找」「按关键词找」两页),以及每一步怎么找的。只存在内存里:刷新网页或换聊天就清空。<span class="gm-unit" id="gm-ret-last-brief"></span>`,
        ctrl: btn({ id: "rag_btn_last_result", text: "打开看看", icon: "fa-magnifying-glass-chart", small: true }),
      }) +
      R2_HOST("gm-ret-e-bm25") +
      labCardHtml(),
  });
}

function queryVecSub(v) {
  return `<div class="gm-card gm-ret-sub" id="gm-ret-query-vec">
    <div class="gm-ret-subhead">按意思找(向量检索)用的检索词 ${scope("global")}</div>
    ${row({
      label: "检索词由哪些部分拼成",
      stack: true,
      desc: "从上到下按顺序拼:「最近几楼的聊天」加上你写的固定文字。拖左边的把手调顺序;固定文字的身份和名称只在预览里显示,不影响检索。",
      ctrl:
        `<div id="rag_prompt_list" class="gm-list gm-ret-prompts"></div>` +
        btns(
          btn({ id: "rag_btn_add_prompt_item", text: "添加一段固定文字", icon: "fa-plus", small: true }),
          btn({ id: "rag_btn_preview_query", text: "预览检索词", icon: "fa-eye", small: true, title: "用屏幕上的设置拼一遍看看,不调用模型" }),
        ),
    })}
    ${row({
      label: "清洗规则",
      stack: true,
      desc: "拼检索词之前,先用这些规则清洗最近几楼的文字。只清洗检索词这一步,写进库里的总结不经过它。关键词检索选了沿用按意思找的设置时,也用这一份。",
      ctrl: `<div id="rag_regex_list"></div>` + btns(btn({ id: "rag_btn_open_regex_modal", text: "添加清洗规则", icon: "fa-plus", small: true })),
    })}
    ${row({
      label: "开场白不算进检索词",
      desc: "打开后,第 0 楼(开场白)整楼不拼进检索词。关键词检索沿用这里的设置时也一样。",
      ctrl: sw({ id: "rag_skip_layer_zero", checked: v.skip_layer_zero }),
    })}
    ${row({
      label: "你的发言不清洗",
      desc: "打开后,你发的楼按原文拼进检索词,不过上面的清洗规则。关键词检索沿用这里的设置时也一样。",
      ctrl: sw({ id: "rag_regex_skip_user", checked: v.regex_skip_user }),
    })}
    ${R2_HOST("gm-ret-more-bm25-query")}
    ${foot({ note: "两种找法的检索词设置用这一个按钮一起存。", right: saveBtn({ id: "rag_btn_save_prompt_bottom" }) })}
  </div>`;
}

function strategySub() {
  return `<div class="gm-card gm-ret-sub" id="gm-ret-strategy">
    <div id="gm-ret-strategy-body"></div>
    ${foot({
      left:
        btn({ id: "rag_strategy_import", text: "导入检索策略", icon: "fa-file-import", small: true, kind: "plain", title: "用 JSON 文件覆盖本卡的检索策略" }) +
        btn({ id: "rag_strategy_export", text: "导出检索策略", icon: "fa-file-export", small: true, kind: "plain", title: "下载这张卡已保存的检索策略(屏幕上没保存的改动不算)" }) +
        `<input type="file" id="rag_input_strategy_json" accept=".json" style="display:none">`,
      right: saveBtn({ id: "rag_btn_save_settings_bottom", scope: "card", manual: true }),
    })}
  </div>`;
}

function guardSub(v) {
  const inj = v.injection;
  return `<div class="gm-card gm-ret-sub" id="gm-ret-guard">
    <div class="gm-ret-subhead">记忆回响:找到的记忆多留几轮</div>
    ${row({
      label: "本聊天的库加分",
      desc: "关联了好几个库时,本聊天自己的库里找到的记忆额外加这么多分(0 = 不加)。",
      ctrl: num({ id: "rag_recent_weight", value: v.recent_weight, ...specAttrs("recent_weight"), step: 0.01 }),
    })}
    ${row({
      label: "普通记忆多留几轮",
      desc: "放进提示词以后,之后还接着留几轮(名额没满、它也还排在前 50 名时)。最少 1 轮。",
      ctrl: num({ id: "rag_echo_base_life", value: v.base_life, ...specAttrs("base_life"), unit: "轮" }),
    })}
    ${row({
      label: "重要记忆多留几轮",
      desc: "带 Important 标签的记忆(总结时打的标签)接着留几轮。最少 1 轮。",
      ctrl: num({ id: "rag_echo_imp_life", value: v.imp_life, ...specAttrs("imp_life"), unit: "轮" }),
    })}
    ${row({
      label: "最多同时留几条",
      desc: "这一轮找到的加上多留的,合计不超过这个数;0 = 不多留。",
      ctrl: num({ id: "rag_echo_max_count", value: v.echo_max_count, ...specAttrs("echo_max_count"), unit: "条" }),
    })}
    <div class="gm-ret-subhead">注入上限</div>
    ${row({
      label: "最多注入几条",
      desc: "找到的聊天记忆放进提示词前,超过这个条数就按卡C「超出注入上限时按什么留」挑着删;0 = 不限。不含「另外固定带上的最新几条总结」和知识库。",
      ctrl: num({ id: "gm-ret-max-items", value: inj.max_inject_items, ...specAttrs("max_inject_items"), unit: "条" }),
    })}
    ${row({
      label: "最多注入多少字",
      desc: "同上,按字数算;0 = 不限。没设过时是 12000 字。",
      ctrl: num({ id: "gm-ret-max-chars", value: inj.max_inject_chars, ...specAttrs("max_inject_chars"), unit: "字" }),
    })}
    <div class="gm-ret-subhead">出错与换模型时的保护</div>
    ${row({
      label: "出错后暂停向量检索",
      desc: "向量模型或重排模型因为密钥或余额出错时,先暂停调用它们一段时间:期间按意思找改成只用关键词检索,重新排序改成按向量分数排。",
      ctrl: sw({ id: "rag_cooldown_enabled", checked: v.cooldown_enabled }),
    })}
    ${subRows(
      row({
        id: "gm-ret-cooldown-min-row",
        label: "暂停多久",
        desc: "1–1440 分钟;在「模型接口」页测试连接成功,或点卡A 黄条上的「立即恢复」,会提前结束。",
        ctrl: num({ id: "rag_cooldown_minutes", value: v.cooldown_minutes, ...specAttrs("cooldown_minutes"), unit: "分钟" }),
      }),
    )}
    ${row({
      label: "库与模型不匹配时跳过",
      desc: "换过向量模型后,维度对不上的库:检索时跳过,写入、合并、导入时拒绝。",
      ctrl: sw({ id: "rag_embed_guard_enabled", checked: v.embed_guard_enabled }),
    })}
    ${foot({ right: saveBtn({ id: "rag_btn_save_enhance" }) })}
  </div>`;
}

function moreSection(v) {
  return more({
    id: "gm-ret-more",
    big: true,
    title: "更多设置",
    hint: "检索前后的额外步骤 · 检索词怎么拼 · 检索策略 · 回响与守卫 · 关键词词典",
    jump: "更多设置",
    body:
      `<div class="gm-ret-sec">${extrasSectionHtml()}</div>` +
      sec({
        id: "gm-ret-more-query",
        title: "检索词怎么拼",
        desc: "每轮检索前,先把最近几楼聊天和你写的固定文字拼成一段「检索词」,再拿它去库里找。两种找法各拼各的。",
      }) +
      queryVecSub(v) +
      sec({
        id: "gm-ret-more-strategy",
        title: "检索策略",
        scope: "card",
        desc: "除了最相关的几条,还按标签另外找哪些记忆。存在角色卡里,每张卡可以不一样。",
      }) +
      strategySub() +
      sec({
        id: "gm-ret-more-guard",
        title: "回响与守卫",
        scope: "global",
        desc: "找到的记忆多留几轮、最多注入多少,以及模型出错、换过模型时的保护。",
      }) +
      guardSub(v) +
      // 「关键词词典」的小节标题由 R2 画在宿主里;这里只留跳转锚点(知识库页的「去改词典 →」指向它)
      `<div id="gm-ret-more-dict" class="gm-ret-anchor"></div>` +
      R2_HOST("gm-ret-more-bm25-dict"),
  });
}

function specAttrs(key) {
  const s = NUM_SPEC[key];
  return { min: s.min, max: s.max, step: s.int ? 1 : undefined };
}

// ==========================================
// 5. 初始化(可以反复调用)
// ==========================================
let _draft = null; // 「检索词怎么拼 › 按意思找」的暂存:{regex_strings, vector_prompt}
let _regexComp = null;
let _renderedChat = null;
let _renderedCard = null;
let _strategyCardKey = null;
let _pageHookAdded = false;

export function initRagSettings() {
  const container = $id("tab-rag");
  if (!container) return;
  const chatKey = currentChatKey();
  const cardKey = currentCardKey();
  if (!container.querySelector("#gm-ret-a")) {
    renderPage(container);
    bindPageEvents(container);
    if (!_pageHookAdded) {
      _pageHookAdded = true;
      onPageShow("retrieval", onRetrievalPageShow);
      window.addEventListener("grudge:master_changed", () => updateCooldownBanner(_cooldownState));
      // 别的页跳到本页某个元素(data-go-target,如知识库页的「去改词典 →」指向 #gm-ret-more-dict):
      // 目标在收起的「更多设置」等折叠区里时,先把外层折叠区打开,外壳随后滚过去才看得见。捕获阶段先于外壳执行
      document.addEventListener("click", openFoldsForJump, true);
    }
  } else {
    refreshChatScoped({ chatChanged: chatKey !== _renderedChat, cardChanged: cardKey !== _renderedCard });
  }
  _renderedChat = chatKey;
  _renderedCard = cardKey;
  updateCooldownBanner(_cooldownState);
  if (isPageVisible("retrieval")) onRetrievalPageShow();

  // 第一次打开这个聊天(还没存过关联列表):服务器上已有同名库就自动关联
  if (getChatRagFiles() === undefined && stCtx().chatId) tryAutoBindExistingDB();
}

function renderPage(container) {
  const v = getRagView();
  _draft = { regex_strings: structuredClone(v.regex_strings), vector_prompt: structuredClone(v.vector_prompt) };
  container.innerHTML = cardA(v) + cardB() + cardC(v) + cardD(v) + cardE() + moreSection(v);

  renderUnifiedFileList({ badges: false });
  renderQueryPromptList();
  _regexComp = new RegexListComponent(
    "rag_regex_list",
    () => _draft.regex_strings,
    (arr) => {
      _draft.regex_strings = arr;
      markDirty($id("gm-ret-query-vec"));
    },
  );
  _regexComp.render();
  renderStrategySection();
  updateMasterNote();
  updateRerankState();
  updateInjectKeysState();
  updateDepthState();
  updateTemplateHints();
  updateCooldownMinState();
  setLastResultBrief();
}

// 切聊天 / 同一聊天里再调:只刷新本聊天、本卡的部分
function refreshChatScoped({ chatChanged, cardChanged }) {
  renderUnifiedFileList({ badges: isPageVisible("retrieval") });
  clearDirty($id("gm-ret-b"));
  setLastResultBrief();
  if (chatChanged || cardChanged) {
    closeChatModals();
    if (chatChanged) clearLabResults();
    renderStrategySection();
  }
}

// 换了聊天或角色卡:上一个聊天 / 卡的弹窗都关掉,免得改到新聊天、新卡上
function closeChatModals() {
  ["gm-ret-vecstatus-modal", "gm-ret-libs-modal", "gm-ret-export-modal", "gm-ret-rules-modal", "gm-ret-period-modal", "gm-ret-holiday-modal", "gm-ret-preview-modal", "gm-ret-last-modal", "gm-ret-modal"].forEach((id) => closeModal(id));
}

function onRetrievalPageShow() {
  refreshCooldownBanner();
  renderUnifiedFileList({ badges: true });
  setLastResultBrief();
}

// 跳转目标在本页的折叠区里:把它外面所有收起的 <details> 打开
function openFoldsForJump(e) {
  const go = e.target instanceof Element ? e.target.closest("[data-go-target]") : null;
  if (!go) return;
  const target = $id(go.dataset.goTarget);
  const page = $id("tab-rag");
  if (!target || !page || !page.contains(target)) return;
  for (let el = target.parentElement; el && el !== page; el = el.parentElement) {
    if (el.tagName === "DETAILS") el.open = true;
  }
}

// 本卡的检索策略分区:按当前卡重画,卡里没保存的改动作废
function renderStrategySection() {
  const box = $id("gm-ret-strategy-body");
  if (!box) return;
  const info = getCardContext();
  box.innerHTML = strategyBodyHtml(getStrategyView(), info);
  _strategyCardKey = currentCardKey();
  const noCard = !info;
  const saveB = $id("rag_btn_save_settings_bottom");
  if (saveB) saveB.disabled = noCard;
  const impB = $id("rag_strategy_import");
  if (impB) impB.disabled = noCard;
  updateDistributedState();
  clearDirty($id("gm-ret-strategy"));
}

function strategyCardStillSame() {
  if (currentCardKey() === _strategyCardKey) return true;
  toast("warning", "已经换了角色卡,刚才的改动作废;已按现在这张卡重新显示");
  renderStrategySection();
  return false;
}

function renderQueryPromptList() {
  renderPromptList(_draft.vector_prompt, () => markDirty($id("gm-ret-query-vec")));
}

async function tryAutoBindExistingDB() {
  const smartId = getSmartCollectionId();
  if (!smartId) return;
  try {
    const availableDbs = await getAvailableCollections();
    if (availableDbs && availableDbs.includes(smartId) && getChatRagFiles() === undefined) {
      await saveChatRagFiles([smartId]);
      renderUnifiedFileList({ badges: isPageVisible("retrieval") });
    }
  } catch (e) {
    console.warn("[记恶 检索] 自动关联同名向量库失败:", e);
  }
}

// ---------- 联动显示 ----------
function setRowDisabled(rowId, inputId, disabled) {
  $id(rowId)?.classList.toggle("is-disabled", !!disabled);
  const inp = $id(inputId);
  if (inp) inp.disabled = !!disabled;
}

function updateMasterNote() {
  const on = !!$id("rag_master_switch")?.checked;
  $id("gm-ret-a-subs")?.classList.toggle("is-off", !on);
  const box = $id("gm-ret-off-note");
  if (box) box.innerHTML = on ? "" : callout("记忆检索关着:每轮不检索,下面的设置照样能改,打开后才起作用。", "warn");
}
function updateRerankState() {
  setRowDisabled("gm-ret-rerank-count-row", "rag_rerank_count", !$id("rag_rerank_switch")?.checked);
}
function updateInjectKeysState() {
  setRowDisabled("gm-ret-inject-keys-row", "gm-ret-inject-keys", $id("rag_inject_strategy")?.value !== "selective");
}
// 毛病 95:深度框一打开页面就按插入位置变灰,不用等切换位置
function updateDepthState() {
  setRowDisabled("gm-ret-inject-depth-row", "rag_inject_depth", $id("rag_inject_position")?.value !== "at_depth");
}
// 毛病 105:没开「出错后暂停」时暂停分钟数变灰
function updateCooldownMinState() {
  setRowDisabled("gm-ret-cooldown-min-row", "rag_cooldown_minutes", !$id("rag_cooldown_enabled")?.checked);
}
// 毛病 36:模板没写占位符时提示会怎样
function updateTemplateHints() {
  const box = $id("gm-ret-tpl-hint");
  if (!box) return;
  const hints = templateHints($id("rag_inject_template")?.value, $id("rag_inject_recent_count")?.value);
  box.innerHTML = hints.length ? callout(hints.map(esc).join("<br>").replace(/\{\{/g, "<code>{{").replace(/\}\}/g, "}}</code>"), "warn") : "";
}

// ==========================================
// 6. 事件
// ==========================================
function bindPageEvents(container) {
  if (container.__gmRetBound) return;
  container.__gmRetBound = true;
  const $c = $(container);
  const on = (evt, selector, fn) => $c.on(`${evt}.gmret`, selector, fn);

  // 卡A
  on("change", "#rag_master_switch", (e) => onMasterToggle(e.currentTarget.checked));
  on("change", "#rag_auto_vectorize", (e) => {
    const v = !!e.currentTarget.checked;
    patchRagGlobal({ auto_vectorize: v });
    toast("info", v ? "新总结会自动存进向量库" : "新总结不再自动存进向量库(之后可以在「本聊天向量状态」里补存)");
  });
  on("click", "#rag_btn_clear_cooldown", () => clearCooldown());

  // 卡B
  on("click", "#rag_btn_status", async () => {
    if (!stCtx().chatId) return toast("warning", "先打开一个聊天");
    try {
      await showVectorStatusModal();
    } catch (err) {
      toast("error", `读不到向量状态:${err?.message || err}`);
    }
  });
  on("click", "#rag_btn_import", () => openLibraryManager());
  on("click", "#rag_btn_upload_zip", () => $id("rag_input_import_zip")?.click());
  on("change", "#rag_input_import_zip", (e) => onImportZipChosen(e.currentTarget));
  on("click", "#rag_btn_download_zip", () => openExportModal());

  // 卡C
  on("change", "#rag_rerank_switch", () => updateRerankState());
  on("click", "#rag_btn_save_settings_top", () => saveCardC());

  // 卡D
  on("change", "#rag_inject_strategy", () => updateInjectKeysState());
  on("change", "#rag_inject_position", () => updateDepthState());
  on("input change", "#rag_inject_template, #rag_inject_recent_count", () => updateTemplateHints());
  on("click", "#rag_btn_save_injection", () => saveCardD());

  // 卡E
  on("click", "#rag_btn_last_result", () => openLastRetrievalModal());

  // 更多设置 › 检索词怎么拼
  on("click", "#rag_btn_open_regex_modal", () => _regexComp?.promptAdd("按意思找的检索词"));
  on("click", "#rag_btn_add_prompt_item", () => {
    commitOpenPromptEdit();
    _draft.vector_prompt.unshift({ type: "text", role: "system", title: "新条目", content: "" });
    renderQueryPromptList();
    markDirty($id("gm-ret-query-vec"));
  });
  on("click", "#gm-ret-add-context", () => {
    _draft.vector_prompt.unshift({ type: "context", count: 2 });
    renderQueryPromptList();
    markDirty($id("gm-ret-query-vec"));
  });
  on("click", "#rag_btn_preview_query", () => {
    commitOpenPromptEdit();
    openVectorPreview({
      vector_prompt: _draft.vector_prompt,
      regex_strings: _draft.regex_strings,
      skip_layer_zero: !!$id("rag_skip_layer_zero")?.checked,
      regex_skip_user: !!$id("rag_regex_skip_user")?.checked,
    });
  });
  on("click", "#rag_btn_save_prompt_bottom", () => saveQuerySection());
  bindPromptListEvents();

  // 更多设置 › 检索策略(本卡)
  on("change", "#rag_distributed_switch", () => updateDistributedState());
  on("click", "#rag_btn_save_settings_bottom", () => saveStrategySection());
  on("click", "#rag_strategy_export", () => exportStrategy());
  on("click", "#rag_strategy_import", () => {
    if (!getCardContext()) return toast("warning", "现在没有选角色卡,导入不了");
    $id("rag_input_strategy_json")?.click();
  });
  on("change", "#rag_input_strategy_json", (e) => onStrategyFileChosen(e.currentTarget));
  on("click", "#rag_btn_cfg_status_rules", () => strategyCardStillSame() && openStatusRulesModal(onStrategyModalSaved));
  on("click", "#rag_btn_cfg_period", () => strategyCardStillSame() && openPeriodModal(onStrategyModalSaved, !!$id("rag_virtual_time_switch")?.checked));
  on("click", "#rag_btn_cfg_holidays", () => strategyCardStillSame() && openHolidayModal(onStrategyModalSaved));

  // 更多设置 › 回响与守卫
  on("change", "#rag_cooldown_enabled", () => updateCooldownMinState());
  on("click", "#rag_btn_save_enhance", () => saveGuardSection());

  bindRetrievalExtras();
}

async function onMasterToggle(isOn) {
  patchRagGlobal({ rag_enabled: !!isOn });
  updateMasterNote();
  refreshNavDots();
  try {
    await toggleAllSummariesState(!!isOn);
  } catch (err) {
    toast("warning", `本聊天世界书里的总结条目没切换成功:${err?.message || err}`);
    reportIncident(MODULE, `记忆检索总开关切换时,总结条目启用状态没改成功: ${err?.message || err}`, String(err?.stack || err), { channel: "rag" });
  }
  if (isOn) {
    toast("success", "记忆检索已打开");
    if (getRagView().auto_vectorize) checkAndSyncDirtyVectors();
  } else {
    toast("info", "记忆检索已关闭:每轮不再检索,本聊天的总结条目改为整段发给主模型");
  }
}

// ---------- 读数字框:存的值写回框里 ----------
function takeNum(inputId, key) {
  const el = $id(inputId);
  const r = readNum(el?.value, NUM_SPEC[key]);
  if (el) el.value = String(r.value);
  return r.value;
}

function saveCardC() {
  saveRetrievalCounts({
    base_count: takeNum("rag_base_count", "base_count"),
    min_score: takeNum("rag_min_score", "min_score"),
    candidate_multiplier: takeNum("rag_multiplier", "candidate_multiplier"),
    rerank_enabled: !!$id("rag_rerank_switch")?.checked,
    rerank_count: takeNum("rag_rerank_count", "rerank_count"),
    fusion_rank_mode: $id("rag_fusion_rank_mode")?.value === "legacy" ? "legacy" : "relevance",
  });
  toast("success", "已保存(全局)");
}

async function saveCardD() {
  const cardEl = $id("gm-ret-d");
  const pos = $id("rag_inject_position")?.value;
  patchInjectionSettings({
    strategy: $id("rag_inject_strategy")?.value === "selective" ? "selective" : "constant",
    selective_keys: String($id("gm-ret-inject-keys")?.value || "").trim(),
    position: ["at_depth", "before_character_definition", "after_character_definition"].includes(pos) ? pos : "at_depth",
    role: ["user", "assistant"].includes($id("rag_inject_role")?.value) ? $id("rag_inject_role").value : "system",
    depth: takeNum("rag_inject_depth", "depth"),
    order: takeNum("rag_inject_order", "order"),
    recent_count: takeNum("rag_inject_recent_count", "recent_count"),
    template: String($id("rag_inject_template")?.value ?? ""),
  });
  clearDirty(cardEl);
  updateTemplateHints();
  try {
    await syncRagSettingsToWorldbook();
    toast("success", "已保存(全局),本聊天的注入条目也改好了");
  } catch (err) {
    toast("warning", `设置已保存;但本聊天世界书里的注入条目没改成功(${err?.message || err}),下一轮生成时会按新设置写`);
    reportIncident(MODULE, `保存注入设置后同步世界书注入条目失败: ${err?.message || err}`, String(err?.stack || err), { channel: "rag" });
  }
}

function saveQuerySection() {
  commitOpenPromptEdit();
  for (const it of _draft.vector_prompt) {
    if (it?.type === "context") it.count = readNum(it.count, NUM_SPEC.floor_count).value;
  }
  patchRagGlobal({
    regex_strings: _draft.regex_strings,
    vector_prompt: _draft.vector_prompt,
    skip_layer_zero: !!$id("rag_skip_layer_zero")?.checked,
    regex_skip_user: !!$id("rag_regex_skip_user")?.checked,
  });
  renderQueryPromptList();
  toast("success", "检索词设置已保存(全局)");
}

async function saveStrategySection() {
  const cardEl = $id("gm-ret-strategy");
  if (!strategyCardStillSame()) return;
  const info = getCardContext();
  if (!info) return toast("warning", "现在没有选角色卡,存不到卡上");
  const form = readStrategyForm();
  try {
    await writeCardStrategy((base) => applyStrategyForm(base, form));
    clearDirty(cardEl);
    renderStrategySection();
    toast("success", `检索策略已存到「${info.name || "这张卡"}」`);
  } catch (err) {
    toast("error", `没存上:${err?.message || err}`);
    reportIncident(MODULE, `检索策略写角色卡失败: ${err?.message || err}`, String(err?.stack || err), { channel: "rag" });
  }
}

// 策略弹窗(状态映射规则 / 周期事件 / 节日)确认后:只刷新表里的标签,不重画数量框(毛病 17)
function onStrategyModalSaved() {
  refreshStrategyBadges(getStrategyView(), getCardContext());
}

function saveGuardSection() {
  patchRagGlobal({
    recent_weight: takeNum("rag_recent_weight", "recent_weight"),
    base_life: takeNum("rag_echo_base_life", "base_life"),
    imp_life: takeNum("rag_echo_imp_life", "imp_life"),
    echo_max_count: takeNum("rag_echo_max_count", "echo_max_count"),
    cooldown_enabled: !!$id("rag_cooldown_enabled")?.checked,
    cooldown_minutes: takeNum("rag_cooldown_minutes", "cooldown_minutes"),
    embed_guard_enabled: !!$id("rag_embed_guard_enabled")?.checked,
  });
  patchInjectionSettings({
    max_inject_items: takeNum("gm-ret-max-items", "max_inject_items"),
    max_inject_chars: takeNum("gm-ret-max-chars", "max_inject_chars"),
  });
  toast("success", "已保存(全局)");
}

// ==========================================
// 7. 弹窗
// ==========================================

// 打开一个面板内弹窗(每次重建);返回弹窗根元素
export function showRetModal({ id, title, icon, body = "", foot: f = "", width = 720 }) {
  $id(id)?.remove();
  document.body.insertAdjacentHTML("beforeend", modal({ id, title, icon, body, foot: f, width }));
  openModal(id);
  return $id(id);
}

// 旧接口:标题 + 内容的通用弹窗
export function showRagModal(title, html) {
  return showRetModal({ id: "gm-ret-modal", title, icon: "fa-database", body: html });
}

// ---------- 最近一次检索 ----------
function fmtScore(v) {
  return typeof v === "number" ? v.toFixed(4) : String(v ?? "?");
}

function diagHtml(r) {
  const d = r?.diag || null;
  const issues = Array.isArray(r?._metrics?.issues) ? r._metrics.issues : [];
  const rows = [];
  const push = (k, v, warn = false) => rows.push(`<div class="gm-ret-diag-row${warn ? " warn" : ""}"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`);
  const http = (x) => `${x?.status ? ` HTTP ${x.status}` : ""}${x?.code != null ? ` 错误码 ${x.code}` : ""}`;
  if (d?.embed) {
    const e = d.embed;
    if (e.ok === true) push("向量模型", `成功,${e.ms ?? 0} 毫秒`);
    else if (e.ok === null) push("向量模型", "没调用(这一轮没有按意思找的检索词)");
    else push("向量模型", `失败:${categoryLabel(e.category)}${http(e)}${e.attempts ? `,试了 ${e.attempts} 次` : ""};这一轮只用关键词检索`, true);
  }
  if (d?.rerank) {
    const x = d.rerank;
    const skip = {
      few_candidates: "候选不比名额多,不用排",
      cooldown: "在出错后的暂停期里",
      budget: "耗时上限不够了",
      aborted: "这一轮已经中止",
      no_vector: "这一轮没有按意思找的检索词",
      simple_mode: "本卡没开「分几路额外找」",
      not_run: "这一轮没走到重新排序",
      no_config: "没配好重排模型",
      disabled: "没开",
    };
    if (x.ok) push("重新排序", `成功,送去 ${x.sent} 条、回来 ${x.returned ?? "?"} 条,${x.ms ?? 0} 毫秒`);
    else if (x.category) push("重新排序", `失败:${categoryLabel(x.category)}${http(x)},改按向量分数排`, true);
    else if (x.skipped) push("重新排序", `跳过:${skip[x.skipped] || x.skipped}`, x.skipped === "cooldown" || x.skipped === "budget");
  }
  (Array.isArray(d?.cooldown?.active) ? d.cooldown.active : []).forEach((c) =>
    push("暂停", `${c.channel === "rerank" ? "重新排序" : "按意思找"}因为${categoryLabel(c.category)}问题暂停到 ${fmtClock(c.until)}`, true),
  );
  if (d?.budget) {
    const b = d.budget;
    push("耗时", `${b.used_ms}/${b.budget_ms} 毫秒${b.exhausted?.length ? `,在「${b.exhausted.join("、")}」这一步用完了` : ""}`, !!b.exhausted?.length);
  }
  const g = d?.embed_guard;
  if (g) {
    (g.skipped || []).forEach((s) =>
      push("库与模型", `跳过 ${s.lib}:${s.reason === "model_mismatch" ? "换过向量模型(探测对不上)" : `库是 ${s.lib_dim ?? "?"} 维,现在的模型是 ${s.query_dim ?? "?"} 维`}`, true),
    );
    (g.warned || []).forEach((s) => push("库与模型", `提醒 ${s.lib}:${s.reason}${s.probe_cos != null ? `(探测相似度 ${s.probe_cos})` : ""}`));
    if (g.enabled === false) push("库与模型", "「库与模型不匹配时跳过」关着");
  }
  const mode = r?._metrics?.fusion?.rank_mode;
  if (mode) push("超出上限时", mode === "legacy" ? "按时间顺序留(旧版)" : "按相关度留");
  issues.forEach((s) => push("要注意", String(s), true));
  return rows.length ? `<div class="gm-ret-diag"><div class="gm-ret-subhead">这一轮的检查结果</div>${rows.join("")}</div>` : "";
}

function stepRowHtml(logItem) {
  let data = logItem;
  if (typeof logItem === "string") {
    try {
      data = JSON.parse(logItem);
    } catch (e) {
      data = null;
    }
  }
  if (!data || !data.step) return `<div class="gm-ret-step plain">${esc(typeof logItem === "string" ? logItem : JSON.stringify(logItem))}</div>`;
  const score = typeof data.score === "number" ? data.score.toFixed(4) : data.score && data.score !== "-" ? String(data.score) : "";
  return `<div class="gm-ret-step"><div class="gm-ret-step-head"><span class="gm-tag info">${esc(stepText(data.step))}</span><span class="gm-grow" title="${esc(data.library || "")}">${esc(data.library || "")}</span>${data.uniqueID && data.uniqueID !== "-" ? `<span class="gm-unit">编号 ${esc(data.uniqueID)}</span>` : ""}${score ? `<span class="gm-hit-score">${esc(score)}</span>` : ""}</div>${data.tags || data.info ? `<div class="gm-unit">${esc(data.tags || data.info)}</div>` : ""}</div>`;
}

// 「按关键词找」那一页的内容由 R2 的 bm25.js 给(bm25LastSearchHtml);拿不到时说明一句
async function bm25TabHtml() {
  try {
    const m = await import("./bm25.js");
    if (typeof m.bm25LastSearchHtml === "function") return m.bm25LastSearchHtml();
  } catch (err) {
    console.warn("[记恶 检索] 读不到按关键词找的最近一次检索:", err);
  }
  return `<div class="gm-empty">按关键词找的记录现在读不到(关键词检索的模块没加载好)。</div>`;
}

// 最近一次检索(毛病表第 267、287 号:向量和关键词合成一个弹窗,分两页)
async function openLastRetrievalModal(tab = "vec") {
  const vecHtml = vectorLastHtml();
  const kwHtml = await bm25TabHtml();
  const pane = (k, html) => `<div class="gm-ret-pane" data-pane="${k}"${k === tab ? "" : ` style="display:none"`}>${html}</div>`;
  const body =
    `<div class="gm-ret-tabs" role="tablist">${[
      ["vec", "按意思找"],
      ["bm25", "按关键词找"],
    ]
      .map(([k, t]) => `<span class="gm-chip${k === tab ? " is-on" : ""}" role="tab" tabindex="0" data-tab="${k}">${t}</span>`)
      .join("")}</div>` +
    pane("vec", vecHtml) +
    pane("bm25", kwHtml);
  const el = showRetModal({ id: "gm-ret-last-modal", title: "最近一次检索", icon: "fa-magnifying-glass-chart", body, width: 840 });
  const switchTo = (k) => {
    el?.querySelectorAll("[data-tab]").forEach((c) => c.classList.toggle("is-on", c.dataset.tab === k));
    el?.querySelectorAll("[data-pane]").forEach((p) => (p.style.display = p.dataset.pane === k ? "" : "none"));
  };
  el?.querySelector(".gm-ret-tabs")?.addEventListener("click", (e) => {
    const c = e.target.closest("[data-tab]");
    if (c) switchTo(c.dataset.tab);
  });
  el?.querySelector(".gm-ret-tabs")?.addEventListener("keydown", (e) => {
    const c = e.target.closest("[data-tab]");
    if (c && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      switchTo(c.dataset.tab);
    }
  });
}

function vectorLastHtml() {
  const r = _lastRetrievalResult;
  if (!r || (r._chat && r._chat !== currentChatKey())) {
    return `<div class="gm-empty">本聊天还没有按意思找的记录:生成一轮之后再来看(刷新网页或换聊天会清空)。</div>`;
  }
  const items = r.vector_chat_results || [];
  const logs = Array.isArray(r._debug_logs) ? r._debug_logs : [];
  const query = String(r.query || "");
  const total = items.reduce((n, it) => n + String(it.text || "").length, 0);
  const res = items.length
    ? items
        .map((it, i) => {
          const id = it.uniqueID || it.index || (it.chunk_index !== undefined ? `第 ${it.chunk_index} 块` : "?");
          const echo = it.is_echo === true;
          const rr = it.rerank_score !== undefined && it.rerank_score !== null;
          const score = rr ? `重排分 ${fmtScore(it.rerank_score)}(原相关度 ${fmtScore(it.score)})` : `相关度 ${fmtScore(it.score)}`;
          return `<div class="gm-ret-res${echo ? " is-echo" : rr ? " is-rerank" : ""}">
            <div class="gm-ret-res-meta"><span class="gm-hit-rank">#${i + 1}</span><b>编号 ${esc(id)}</b><span class="gm-hit-score">${esc(score)}</span>${echo ? tag("之前留下的", "info") : ""}${rr ? tag("重排过", "ok") : ""}<span class="gm-grow"></span><span class="gm-unit" title="来自哪个库"><i class="fa-solid fa-database"></i> ${esc(it.source || "未知库")}</span></div>
            <div class="gm-ret-res-text">${esc(it.text || "")}</div>
          </div>`;
        })
        .join("")
    : `<div class="gm-empty">这一轮按意思找没找到聊天记忆</div>`;
  return (
    `<div class="gm-row-desc">上一轮(${esc(fmtClock(r._at))})生成前按意思找的结果。紫边 = 之前留下的(回响),青边 = 重新排序过。</div>` +
    diagHtml(r) +
    `<div class="gm-ret-subhead">检索用的文字 <span class="gm-unit">${query.length} 字</span></div><div class="gm-pre">${esc(query || "(空)")}</div>` +
    `<div class="gm-ret-subhead">按意思找到的聊天记忆 <span class="gm-unit">${items.length} 条 · 共 ${total} 字</span></div>${res}` +
    (logs.length
      ? `<details class="gm-more"><summary><span class="gm-more-title">每一步找到了什么(高级)</span> <span class="gm-more-hint">${logs.length} 条</span></summary><div class="gm-more-body">${logs.map(stepRowHtml).join("")}</div></details>`
      : "")
  );
}

// ---------- 管理关联的库 ----------
function apiRagCredentials() {
  const parent = stCtx().extensionSettings?.[ROOT] || {};
  let cred = parent.api?.rag;
  if (!cred || !cred.key) cred = parent.rag;
  return cred && cred.key ? cred : null;
}

function libRowHtml(r) {
  const name = r.orphan ? `<s>${esc(r.id)}</s>` : esc(r.id);
  return `<div class="gm-list-row gm-ret-librow${r.orphan ? " is-orphan" : ""}" data-id="${esc(r.id)}"${r.orphan ? ` title="服务器上找不到这个库(文件已丢失);取消勾选再点「确定关联」就去掉"` : ""}>
    <label class="gm-checkline gm-grow"><input type="checkbox" class="collection-checkbox" value="${esc(r.id)}"${r.checked ? " checked" : ""}>${r.orphan ? `<i class="fa-solid fa-triangle-exclamation gm-ret-warn-ic"></i>` : `<i class="fa-solid fa-database${r.self ? " gm-ret-self-ic" : ""}"></i>`}<span class="gm-ret-libname" title="${esc(r.id)}">${name}</span></label>
    ${r.self ? tag("本聊天的库", "ok") : ""}${r.linked && !r.orphan ? tag("已关联", "info") : ""}${r.orphan ? tag("文件已丢失", "warn") : embedBadgePlaceholder(r.id)}
    ${r.orphan ? "" : `<button type="button" class="gm-btn danger small btn-delete-db-modal" data-id="${esc(r.id)}" title="从服务器永久删除这个向量库"><i class="fa-solid fa-trash"></i></button>`}
  </div>`;
}

async function openLibraryManager() {
  if (!stCtx().chatId) return toast("warning", "先打开一个聊天");
  const el = showRetModal({
    id: "gm-ret-libs-modal",
    title: "管理关联的库",
    icon: "fa-link",
    width: 760,
    body: `<div class="gm-empty">正在读服务器上的库列表…</div>`,
    foot:
      btn({ id: "btn_generic_rebuild", text: "用当前模型重建所选库", icon: "fa-rotate", kind: "danger", small: true, title: "所选库全部用现在的向量模型重新算一遍(耗额度)" }) +
      btn({ id: "btn_generic_merge", text: "合并成一个新库", icon: "fa-object-group", small: true, title: "把所选库的向量搬进一个新库,原来的库保留" }) +
      `<span class="gm-grow"></span>` +
      btn({ text: "取消", attrs: { "data-gm-close": true } }) +
      btn({ id: "btn_generic_confirm", text: "确定关联", kind: "primary" }),
  });
  const bodyEl = el?.querySelector(".gm-modal-body");
  let all;
  try {
    all = await listCollections();
  } catch (err) {
    if (bodyEl) bodyEl.innerHTML = callout(`拿不到服务器上的库列表:${esc(err?.message || err)}`, "danger");
    ["btn_generic_rebuild", "btn_generic_merge", "btn_generic_confirm"].forEach((id) => {
      const b = el?.querySelector(`#${id}`);
      if (b) b.disabled = true;
    });
    return;
  }
  const linked = getChatRagFiles() || [];
  const selfId = getSmartCollectionId();
  const rows = libraryRows(all, linked, selfId);
  if (bodyEl) {
    bodyEl.innerHTML =
      `<div class="gm-row-desc">勾上的库就是本聊天按意思找时要查的库(已关联的已经勾好)。点「确定关联」才生效;删除库、重建、合并是另外的一次性操作。知识库的库不在这里,在「知识库」页管。</div>` +
      `<div class="gm-list" id="gm-ret-libs-list">${rows.map(libRowHtml).join("") || `<div class="gm-list-empty">服务器上还没有聊天记忆库</div>`}</div>`;
    fillEmbedBadges(bodyEl);
  }
  const checkedIds = (onlyOnServer) =>
    [...(el?.querySelectorAll(".collection-checkbox:checked") || [])]
      .map((x) => x.value)
      .filter((id) => !onlyOnServer || all.includes(id));

  el?.querySelector("#btn_generic_confirm")?.addEventListener("click", async () => {
    const selected = checkedIds(false).filter((id) => !id.startsWith("kb_"));
    if (!selected.length && linked.length) {
      const ok = await confirm({
        title: "取消本聊天的全部关联?",
        items: ["一个库都不勾:本聊天每轮不再按意思找聊天记忆(知识库不受影响)", "之后可以再回来勾上"],
        okText: "全部取消",
      });
      if (!ok) return;
    }
    await saveChatRagFiles(selected);
    closeModal("gm-ret-libs-modal");
    renderUnifiedFileList({ badges: true });
    toast("success", `本聊天现在查 ${selected.length} 个向量库`);
  });

  el?.querySelectorAll(".btn-delete-db-modal").forEach((b) =>
    b.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = b.dataset.id;
      const isLinked = linked.includes(id);
      const ok = await confirm({
        title: `删除向量库「${id}」?`,
        items: [
          "从服务器上永久删除这个库的全部向量,不能恢复(想留底先「导出向量库」)",
          "对应的关键词库不删,世界书里的总结正文也不动",
          ...(isLinked ? ["本聊天的关联里还会留着它(显示为文件已丢失);取消勾选再点「确定关联」就去掉"] : []),
        ],
        okText: "永久删除",
      });
      if (!ok) return;
      b.disabled = true;
      const res = await deleteCollection(id);
      if (res && res.success) {
        toast("success", `已删除向量库:${id}`);
        const rowEl = b.closest(".gm-ret-librow");
        if (rowEl) {
          if (isLinked) rowEl.outerHTML = libRowHtml({ id, self: id === selfId, linked: true, orphan: true, checked: true });
          else rowEl.remove();
        }
        const at = all.indexOf(id);
        if (at >= 0) all.splice(at, 1);
      } else {
        b.disabled = false;
        toast("error", `没删掉:${res?.message || "后端返回失败"}`);
      }
    }),
  );

  el?.querySelector("#btn_generic_rebuild")?.addEventListener("click", () => rebuildLibraries(checkedIds(true), el));
  el?.querySelector("#btn_generic_merge")?.addEventListener("click", () => mergeLibraries(checkedIds(true), all, el));
}

async function rebuildLibraries(ids, el) {
  if (!ids.length) return toast("warning", "先勾上要重建的库(文件已丢失的不算)");
  const cred = apiRagCredentials();
  if (!cred) {
    await alertBox({ title: "还没配好向量模型", text: "到「模型接口」页的向量模型里填好地址、密钥和模型,再来重建。" });
    return;
  }
  const ok = await confirm({
    title: `用现在的向量模型重建所选的 ${ids.length} 个库?`,
    items: [
      `要重建的库:${ids.join("、")}`,
      `每一条都重新调用一次向量模型(${cred.model || "当前模型"};耗额度,库大时要好几分钟)`,
      "旧向量换成新算的;中途停下时,还没处理到的那些保留旧向量",
      "世界书里的总结正文不动",
    ],
    okText: "开始重建",
  });
  if (!ok) return;
  const buttons = el ? [...el.querySelectorAll(".gm-modal-foot .gm-btn")] : [];
  buttons.forEach((b) => (b.disabled = true));
  let okDb = 0;
  let failDb = 0;
  for (let i = 0; i < ids.length; i++) {
    const dbId = ids[i];
    toast("info", `正在重建(${i + 1}/${ids.length}):${dbId}`);
    try {
      const result = await new Promise((resolve, reject) => {
        $.ajax({
          type: "POST",
          url: "/api/plugins/grudge-rag/rebuild_collection",
          data: JSON.stringify({
            collectionId: dbId,
            apiConfig: { source: cred.source, url: cred.url, key: cred.key, model: cred.model },
            guardConfig: getGuardConfig(),
          }),
          contentType: "application/json",
          success: (res) => resolve(res),
          error: (xhr) => {
            const e = new Error(xhr.responseJSON?.message || xhr.responseText || xhr.statusText);
            e.category = xhr.responseJSON?.category || null;
            reject(e);
          },
        });
      });
      if (result.success) {
        okDb++;
        const failedN = Number(result.stats?.failed) || 0;
        if (failedN > 0 && !result.halted) {
          const le = result.last_error || {};
          reportIncident(
            "rag_embed",
            redactKnownSecrets(`数据库 ${dbId} 重建有 ${failedN} 条失败(${le.category || "unknown"}${le.message ? `: ${le.message}` : ""})`),
            redactKnownSecrets(JSON.stringify({ stats: result.stats, last_error: le })),
            { channel: "rag", category: le.category || "unknown" },
          );
          toast("warning", `${dbId} 重建完了,但有 ${failedN} 条失败(${categoryLabel(le.category || "unknown")}),详见「工具与排查 › 最近的问题」`);
        }
        if (result.halted) {
          reportIncident("rag_embed", `数据库 ${dbId} 重建中途停止(${result.halted.category})`, JSON.stringify(result.stats || {}), { channel: "rag", category: result.halted.category });
          toast("warning", `${dbId} 重建中途停了(${categoryLabel(result.halted.category)}),没处理到的保留旧向量`);
        }
        if (result.warning) {
          reportIncident("rag_embed", `数据库 ${dbId} 重建: ${result.warning}`, JSON.stringify(result.stats || {}), { channel: "rag" });
          toast("warning", `${dbId}:${result.warning}`);
        }
      } else {
        failDb++;
        reportIncident(
          "rag_embed",
          redactKnownSecrets(`数据库 ${dbId} 重建失败(${result.category || "unknown"}): ${result.message || "后端返回失败"}`),
          redactKnownSecrets(JSON.stringify(result || {})),
          { channel: "rag", category: result.category || "unknown" },
        );
      }
    } catch (err) {
      failDb++;
      toast("error", `${dbId} 重建失败:${err.message}`);
      reportIncident("rag_embed", redactKnownSecrets(`数据库 ${dbId} 重建失败(${err.category || "unknown"}): ${err.message}`), redactKnownSecrets(String(err.message || "")), {
        channel: "rag",
        category: err.category || "unknown",
      });
    }
  }
  buttons.forEach((b) => (b.disabled = false));
  if (failDb === 0) toast("success", `重建完成:${okDb} 个库`);
  else toast("warning", `重建结束:成功 ${okDb} 个,失败 ${failDb} 个`);
}

async function mergeLibraries(ids, all, el) {
  if (ids.length < 2) return toast("warning", "至少勾上 2 个库才能合并(文件已丢失的不算)");
  const def = `merged_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}_${Date.now().toString().slice(-4)}`;
  const typed = await gmPrompt({ title: "合并成的库叫什么?", text: "库名只能用字母、数字、中文和 @ - . _;和已有的库同名时会往那个库里追加。", value: def });
  if (typed === null) return;
  const target = safeLibName(typed);
  if (!target) return toast("error", "库名不能为空");
  const exists = all.includes(target);
  const ok = await confirm({
    title: `把 ${ids.length} 个库合并成「${target}」?`,
    items: [
      `来源:${ids.join("、")}`,
      exists ? `已经有叫「${target}」的库:这些向量会追加进那个库` : `会新建库「${target}」`,
      "原来的库都保留;不调用向量模型,直接搬已有的向量",
      "库之间向量维度对不上时整单拒绝,一条都不写",
    ],
    okText: "开始合并",
  });
  if (!ok) return;
  const mb = el?.querySelector("#btn_generic_merge");
  if (mb) mb.disabled = true;
  toast("info", "正在合并,请稍候…");
  try {
    const response = await new Promise((resolve, reject) => {
      $.ajax({
        type: "POST",
        url: "/api/plugins/grudge-rag/merge",
        data: JSON.stringify({ sourceIds: ids, targetId: target, guardConfig: getGuardConfig() }),
        contentType: "application/json",
        success: (res) => resolve(res),
        error: (xhr) => {
          if (xhr.status === 400 && /维度不一致/.test(xhr.responseText || "")) {
            reportIncident("rag_embed", `合并到 ${target} 被拒绝(维度不符)`, String(xhr.responseText || ""), { channel: "rag", category: "dim_mismatch" });
          }
          reject(new Error(xhr.responseText || xhr.statusText));
        },
      });
    });
    if (response.success) {
      toast("success", `合并好了:搬进 ${response.stats?.success ?? "?"} 条,失败 ${response.stats?.failed ?? 0} 条`);
      if (response.warning) {
        reportIncident(
          "rag_embed",
          redactKnownSecrets(`合并到 ${response.targetId || target}: ${response.warning}`),
          redactKnownSecrets(JSON.stringify(response)),
          { channel: "rag", category: "merge_identity" },
        );
        toast("warning", response.warning);
      }
      openLibraryManager(); // 重读列表
    } else {
      toast("error", "合并没有全部成功,详见浏览器控制台");
    }
  } catch (err) {
    toast("error", `合并失败:${err.message}`);
  } finally {
    if (mb) mb.disabled = false;
  }
}

// ---------- 导出 ----------
async function openExportModal() {
  const el = showRetModal({
    id: "gm-ret-export-modal",
    title: "导出向量库",
    icon: "fa-file-export",
    width: 640,
    body: `<div class="gm-empty">正在读服务器上的库列表…</div>`,
    foot: btn({ text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "gm-ret-export-confirm", text: "下载所选", icon: "fa-file-arrow-down", kind: "primary" }),
  });
  const bodyEl = el?.querySelector(".gm-modal-body");
  let all;
  try {
    all = await listCollections();
  } catch (err) {
    if (bodyEl) bodyEl.innerHTML = callout(`拿不到服务器上的库列表:${esc(err?.message || err)}`, "danger");
    const b = el?.querySelector("#gm-ret-export-confirm");
    if (b) b.disabled = true;
    return;
  }
  const rows = exportRows(all, getSmartCollectionId());
  if (bodyEl) {
    bodyEl.innerHTML =
      `<div class="gm-row-desc">勾上要备份的库,每个库下载成一个 zip。文件名就是库名,以后原样导回来还是同一个库。</div>` +
      `<div class="gm-list">${
        rows
          .map(
            (r) =>
              `<div class="gm-list-row"><label class="gm-checkline gm-grow"><input type="checkbox" class="collection-checkbox" value="${esc(r.id)}"${r.checked ? " checked" : ""}><i class="fa-solid ${r.kb ? "fa-book-atlas" : "fa-database"}"></i><span class="gm-ret-libname" title="${esc(r.id)}">${esc(r.id)}</span></label>${r.self ? tag("本聊天的库", "ok") : ""}${r.kb ? tag("知识库") : ""}${embedBadgePlaceholder(r.id)}</div>`,
          )
          .join("") || `<div class="gm-list-empty">服务器上还没有向量库</div>`
      }</div>`;
    fillEmbedBadges(bodyEl);
  }
  el?.querySelector("#gm-ret-export-confirm")?.addEventListener("click", async (e) => {
    const ids = [...(el.querySelectorAll(".collection-checkbox:checked") || [])].map((x) => x.value);
    if (!ids.length) return toast("warning", "一个库都没勾");
    const b = e.currentTarget;
    b.disabled = true;
    toast("info", `准备下载 ${ids.length} 个库;浏览器问能不能下载多个文件时请允许`);
    let failed = 0;
    for (let i = 0; i < ids.length; i++) {
      try {
        await downloadSingleCollection(ids[i]);
        if (i < ids.length - 1) await new Promise((r) => setTimeout(r, 1000));
      } catch (err) {
        failed++;
        toast("error", `${ids[i]} 导出失败:${err.message}`);
      }
    }
    b.disabled = false;
    if (!failed) toast("success", `${ids.length} 个库都下载好了`);
  });
}

function downloadSingleCollection(dbName) {
  return new Promise((resolve, reject) => {
    $.ajax({
      type: "POST",
      url: "/api/plugins/grudge-rag/export_collection",
      data: JSON.stringify({ collectionId: dbName }),
      contentType: "application/json",
      xhrFields: { responseType: "blob" },
      success: function (blob) {
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = exportFileName(dbName); // 毛病 96:文件名就是库名
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
        resolve();
      },
      error: function (xhr) {
        if (xhr.response instanceof Blob) {
          const reader = new FileReader();
          reader.onload = function () {
            reject(new Error(String(this.result || "") || "未知错误"));
          };
          reader.readAsText(xhr.response);
        } else reject(new Error(xhr.statusText || "未知错误"));
      },
    });
  });
}

// ---------- 导入 ----------
function checkCollectionExists(name) {
  return new Promise((resolve, reject) => {
    $.ajax({
      type: "POST",
      url: "/api/plugins/grudge-rag/check_collection_exists",
      data: JSON.stringify({ collectionId: name }),
      contentType: "application/json",
      success: (d) => resolve(!!d?.exists),
      error: (xhr) => reject(new Error(xhr.responseText || xhr.statusText || "后端没有回应")),
    });
  });
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = () => reject(new Error("读不了这个文件"));
    reader.readAsDataURL(file);
  });
}

async function onImportZipChosen(input) {
  const file = input?.files?.[0];
  if (input) input.value = "";
  if (!file) return;
  const typed = await gmPrompt({
    title: "导入成哪个库?",
    text: "库名只能用字母、数字、中文和 @ - . _(缺省按文件名,去掉了 .zip 和旧版导出加的 _backup)。和已有的库同名时会覆盖它,下一步会再问你。",
    value: importLibName(file.name),
  });
  if (typed === null) return;
  const name = safeLibName(typed);
  if (!name) return toast("error", "库名不能为空");
  let exists = false;
  try {
    exists = await checkCollectionExists(name);
  } catch (err) {
    return toast("error", `查不了这个库是否已存在:${err.message}`);
  }
  const ok = await confirm({
    title: exists ? `覆盖已有的向量库「${name}」?` : `导入向量库「${name}」?`,
    items: [
      exists ? "库里原来的向量全部换成文件里的,原来的不能恢复(想留底先导出一份)" : "新建这个库,把文件里的向量放进去",
      "文件里向量的维度和现在的向量模型对不上时会被拒绝",
      "导入后会问你要不要让本聊天也查这个库",
    ],
    okText: exists ? "覆盖导入" : "导入",
    danger: exists,
  });
  if (!ok) return;
  let base64;
  try {
    base64 = await readAsDataUrl(file);
  } catch (err) {
    return toast("error", err.message);
  }
  const ragApi = stCtx().extensionSettings?.[ROOT]?.api?.rag || {};
  toast("info", "正在上传并解压…");
  $.ajax({
    type: "POST",
    url: "/api/plugins/grudge-rag/import_collection",
    data: JSON.stringify({
      collectionId: name,
      zipData: base64,
      force: exists,
      // 后端据此核对导入包维度;还不知道该模型维度时用这份配置嵌入一次探测文本确认
      expect: { url: ragApi.url || "", model: ragApi.model || "" },
      apiConfig: { source: ragApi.source, url: ragApi.url, key: ragApi.key, model: ragApi.model },
      guardConfig: getGuardConfig(),
    }),
    contentType: "application/json",
    success: async (res) => {
      if (res?.success) {
        toast("success", `导入好了:${name}`);
        if (res.warning) {
          reportIncident("rag_embed", `导入数据库 ${name}: ${res.warning}`, JSON.stringify(res), { channel: "rag" });
          toast("warning", res.warning);
        }
        await offerLinkImported(name);
      } else {
        if (res?.reason === "dim_mismatch") {
          reportIncident("rag_embed", `导入数据库 ${name} 被拒绝(维度不符): ${res.message}`, JSON.stringify(res), { channel: "rag", category: "dim_mismatch" });
        }
        toast("error", res?.reason === "dim_mismatch" ? res.message : `导入失败${res?.message ? `:${res.message}` : ""}`);
      }
    },
    error: (xhr) => toast("error", `上传出错:${xhr.responseText || xhr.statusText}`),
  });
}

// 毛病 96:导入后问要不要关联本聊天
async function offerLinkImported(name) {
  if (!stCtx().chatId) return;
  const linked = getChatRagFiles() || [];
  if (linked.includes(name)) {
    renderUnifiedFileList({ badges: true });
    return;
  }
  const yes = await choose({
    title: "让本聊天也查这个库?",
    html: `<div class="gm-dlg-lead">要不要把「${esc(name)}」加进本聊天按意思找时要查的库?以后也可以在「管理关联的库」里改。</div>`,
    buttons: [
      { value: false, text: "先不关联" },
      { value: true, text: "关联到本聊天", kind: "primary" },
    ],
    escValue: false,
  });
  if (yes === true) {
    await saveChatRagFiles([...linked, name]);
    toast("success", `本聊天现在也查「${name}」`);
  }
  renderUnifiedFileList({ badges: true });
}

// ---------- 检索策略的导入导出 ----------
function exportStrategy() {
  const info = getCardContext();
  const data = pickCardStrategy(getStrategyView());
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `rag_strategy_${safeLibName(info?.name || "") || "default"}_${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast("success", info?.hasOwn ? "已下载这张卡已保存的检索策略" : "这张卡还没单独存过,下载的是现在生效的默认策略");
}

async function onStrategyFileChosen(input) {
  const file = input?.files?.[0];
  if (input) input.value = "";
  if (!file) return;
  if (!strategyCardStillSame()) return;
  const info = getCardContext();
  if (!info) return toast("warning", "现在没有选角色卡,导入不了");
  let obj;
  try {
    obj = JSON.parse(await file.text());
  } catch (err) {
    await alertBox({ title: "导入不了", text: `这个文件不是合法的 JSON:${err.message}` });
    return;
  }
  const { strategy, ignored, errors } = sanitizeStrategyImport(obj);
  if (!Object.keys(strategy).length) {
    await alertBox({ title: "导入不了", text: errors.join(";") || "文件里没有能导入的检索策略" });
    return;
  }
  const dirty = $id("gm-ret-strategy")?.classList.contains("is-dirty");
  const ok = await confirm({
    title: `用这个文件覆盖「${info.name || "这张卡"}」的检索策略?`,
    items: [
      ...describeStrategyImport(strategy).map((s) => `覆盖:${s}`),
      ...(ignored.length ? [`文件里这些不导入(是全局设置或认不出来):${ignored.join("、")}`] : []),
      ...(errors.length ? [`格式不对、跳过的:${errors.join(";")}`] : []),
      ...(dirty ? ["检索策略里还没保存的改动会丢掉"] : []),
      "马上写进角色卡,不能自动撤销;想留底先点「导出检索策略」",
    ],
    okText: "导入并存到本卡",
  });
  if (!ok) return;
  try {
    await writeCardStrategy((base) => mergeImportedStrategy(base, strategy));
    renderStrategySection();
    toast("success", "检索策略已导入并存到本卡");
  } catch (err) {
    toast("error", `没存上:${err?.message || err}`);
    reportIncident(MODULE, `导入检索策略写角色卡失败: ${err?.message || err}`, String(err?.stack || err), { channel: "rag" });
  }
}
