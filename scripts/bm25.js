// @ts-nocheck
// scripts/bm25.js —— 记忆检索页里「按关键词找」(关键词检索,代码里叫 BM25)的部分(2026-11-28 面板重做)。
//
// 整页骨架由 rag.js 画,在下面这些位置留了空宿主;这里只往宿主里画 row() 或 sec()+row(),不包卡片:
//   #gm-ret-a-bm25            卡A「检索开关」:按关键词找、自动建关键词索引(改了就生效)
//   #gm-ret-b-bm25            卡B「本聊天用到的记忆库」:关键词库状态、实际会查的库、全部关键词库(管理/导入/导出)、本卡关联(保存库绑定)
//   #gm-ret-c-bm25            卡C「每次找多少、怎么排」:关键词检索找几条(随卡C 的「保存」一起存)
//   #gm-ret-e-bm25            卡E「看看检索效果」:最近一次检索(按关键词)
//   #gm-ret-more-bm25-query   更多设置 › 检索词怎么拼 › 按关键词找的检索词(自带「保存」;这一节要是有公共的保存按钮,就随它一起存)
//   #gm-ret-more-bm25-dict    更多设置 › 关键词词典(「仅保存」「保存并用于本聊天」)
// 宿主不在(骨架还没画好)时,退回在 #tab-bm25 里自己画几张简单的卡装这些宿主。
//
// initBm25Settings() 可以重复调用:第一次画整块并绑事件;之后只刷新本卡、本聊天的部分(全局设置里没保存的改动留着)。
// 改动标记:宿主本身是一张不画外框的 .gm-card(骨架就这么给的;退路里自己这么建),卡B 的本卡关联、检索词、词典
// 三块各在自己的宿主上记「有改动未保存」,保存按钮放在宿主自己的底栏里。
import {
  esc,
  row,
  sec,
  sw,
  num,
  btn,
  btns,
  card,
  foot,
  saveBtn,
  more,
  modal,
  openModal,
  closeModal,
  confirm,
  prompt,
  toast,
  callout,
  readout,
  tag,
  scope,
  markDirty,
  clearDirty,
} from "./mainpanel/kit.js";
import { onPageShow, onPanelClosed, isPageVisible } from "./mainpanel/shell.js";
import { getSmartCollectionId, reportIncident } from "./utils.js";
import {
  ensureBm25Settings,
  getCurrentBm25LibName,
  rawChatKey,
  getLibMapping,
  resolveChatDictName,
  migrateLegacyMapping,
  clampInt,
  clampBm25TopK,
  BM25_TOPK_MIN,
  BM25_TOPK_MAX,
  BM25_TOPK_DEFAULT,
  splitTriggers,
  normalizeDictWords,
  mergeAutoCapturedWords,
  uniqueDictName,
  uniqueLibName,
  filterChatLibNames,
  listDirtyChatLibs,
  mergeBoundLibs,
  reorderPromptItems,
  planDictionaryDelete,
  buildBm25Query,
  ajaxErrorText,
  getBm25SyncList,
  getBm25SyncStats,
  triggerBm25BuildSingle,
  rebuildChatLibrary,
  getDictionaryNames,
  getDictionaryWords,
  createDictionary,
  deleteDictionaryEverywhere,
  saveDictionaryAndRebuild,
} from "./bm25_logic.js";
import { RegexListComponent } from "./regex_ui.js";
import { markAllBm25Unsynced } from "./worldbook_api.js";
import { getLastRetrievalPayload, getEffectiveSettings } from "./rag_logic.js";
import { getThinkSettings } from "./think_engine.js";

// ======================= 常量与状态 =======================

const HOSTS = {
  a: "gm-ret-a-bm25",
  b: "gm-ret-b-bm25",
  c: "gm-ret-c-bm25",
  e: "gm-ret-e-bm25",
  query: "gm-ret-more-bm25-query",
  dict: "gm-ret-more-bm25-dict",
};
const PAGE = "retrieval";
const WORDS_PER_PAGE = 10;
const SLICES_PER_PAGE = 20;
const FLOOR_MAX = 50;
const MODAL_SYNC = "gm-ret-bm25-sync-modal";
const MODAL_MANAGE = "gm-ret-bm25-manage-modal";
const MODAL_EXPORT_LIBS = "gm-ret-bm25-export-libs-modal";
const MODAL_EXPORT_DICTS = "gm-ret-bm25-export-dicts-modal";
const MODAL_LOG = "gm-ret-bm25-log-modal";
const MODAL_PREVIEW = "gm-ret-bm25-preview-modal";
const ROLE_TEXT = { system: "系统", user: "你", assistant: "AI" };
// 有草稿、要记「有改动未保存」的三块,各自的宿主
const DIRTY_HOST = { libs: "gm-ret-b-bm25", query: "gm-ret-more-bm25-query", dict: "gm-ret-more-bm25-dict" };

const S = {
  bound: false,
  // 检索词设置的草稿(开关、楼数、清洗规则、固定文字条目);保存才写进设置
  query: { draft: null, dirty: false },
  // 词典编辑器:正在编辑哪个词典、草稿词条、载入时的词条(合并总结自动并进的新词用)
  dict: { name: "", draft: [], base: [], page: 1, dirty: false, loaded: false },
  // 本卡关联的关键词库(草稿)
  libs: { draft: null, dirty: false },
  // 本聊天的读数:同步计数、服务器上的库清单
  stats: null,
  serverLibs: null,
  stale: true,
  refreshing: false,
  // 换聊天那一刻的「最近一次检索」对象;没变过说明本聊天还没检索过
  payloadAtSwitch: undefined,
  // 关键词库状态弹窗
  sync: { list: [], page: 1, wbName: "" },
  busy: new Set(),
};
let regexList = null;

const clone = (o) => JSON.parse(JSON.stringify(o ?? null));
const ctx = () => SillyTavern.getContext();
const settings = () => ensureBm25Settings();
function saveGlobal() {
  try {
    ctx().saveSettingsDebounced?.();
  } catch (e) {
    /* 存不了就算了 */
  }
}

function charIdOrNull() {
  const id = ctx().characterId;
  return id === undefined || id === null ? null : id;
}

// 本卡的关键词设置;没选中角色卡时返回 null
function getCharBm25Settings() {
  const id = charIdOrNull();
  if (id === null) return null;
  return ctx().characters?.[id]?.data?.extensions?.grudge_bm25_settings || {};
}

// 写本卡的关键词设置(在现有内容上改这几项)。成功返回 true
async function saveCharBm25Settings(patch) {
  const id = charIdOrNull();
  if (id === null) {
    toast("warning", "现在没选中角色卡(群聊或没打开聊天),本卡的设置存不了");
    return false;
  }
  try {
    await ctx().writeExtensionField(id, "grudge_bm25_settings", { ...(getCharBm25Settings() || {}), ...patch });
    return true;
  } catch (e) {
    const why = e?.message || String(e);
    toast("error", `没写进角色卡:${why}`);
    reportIncident("bm25_card", "关键词设置写进角色卡失败", why);
    return false;
  }
}

// 当前聊天:库名、映射、在用的词典、要不要重建
function currentChatInfo() {
  const c = ctx();
  const gs = settings();
  const libName = getCurrentBm25LibName();
  const rawKey = rawChatKey(c.chatId);
  const cardSet = getCharBm25Settings();
  const mapping = getLibMapping(gs.dict_mapping, libName, rawKey);
  return {
    hasChat: !!c.chatId,
    libName,
    rawKey,
    mapping,
    boundDict: cardSet?.bound_dict || null,
    dictName: resolveChatDictName({ dictMapping: gs.dict_mapping, libName, rawKey, boundDict: cardSet?.bound_dict }),
    dirty: mapping?.dirty === true,
  };
}

// 检索时按关键词实际会查的库:本聊天自己的(和拦截器同一个名字)+ 向量库关联的
function searchedLibIds() {
  const c = ctx();
  if (!c.chatId) return [];
  let cur = null;
  try {
    cur = getSmartCollectionId();
  } catch (e) {
    cur = null;
  }
  if (!cur) cur = getCurrentBm25LibName();
  const extra = Array.isArray(c.chatMetadata?.grudge_rag_active_files) ? c.chatMetadata.grudge_rag_active_files : [];
  return [...new Set([cur, ...extra].filter(Boolean))];
}

function smartIdOrLib() {
  try {
    return getSmartCollectionId() || getCurrentBm25LibName();
  } catch (e) {
    return getCurrentBm25LibName();
  }
}

// 知识库页的列表刷新一下(知识库那边自己的模块;页面上没有知识库页、或没有这个函数时什么都不做)
function refreshKbList() {
  if (!document.getElementById("tab-knowledge")) return;
  import("./knowledge.js")
    .then((m) => (typeof m.loadAndRenderKbList === "function" ? m.loadAndRenderKbList() : null))
    .catch(() => {});
}

function safeFileName(s) {
  return String(s ?? "").replace(/[\\/:*?"<>|\s]+/g, "_") || "未命名";
}

function downloadJson(obj, fileName, pretty = false) {
  const blob = new Blob([JSON.stringify(obj, null, pretty ? 2 : 0)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function pickFiles(accept = ".json") {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = true;
    input.onchange = () => resolve(Array.from(input.files || []));
    input.click();
  });
}

function setBtnBusy(el, busy) {
  if (!el) return;
  el.disabled = !!busy;
  el.classList.toggle("is-busy", !!busy);
}

// 面板内弹窗:第一次建,之后换标题、内容、底栏
function showModal(id, title, icon, bodyHtml, footHtml = "", width = 760) {
  let el = document.getElementById(id);
  if (!el) {
    document.body.insertAdjacentHTML("beforeend", modal({ id, title, icon, body: "", foot: "<span></span>", width }));
    el = document.getElementById(id);
  }
  if (!el) return null;
  const t = el.querySelector(".gm-modal-title");
  if (t) t.textContent = title;
  const ic = el.querySelector(".gm-modal-head > i");
  if (ic && icon) ic.className = `fa-solid ${icon}`;
  const body = el.querySelector(".gm-modal-body");
  if (body) body.innerHTML = bodyHtml;
  const f = el.querySelector(".gm-modal-foot");
  if (f) {
    f.innerHTML = footHtml;
    f.style.display = footHtml ? "" : "none";
  }
  openModal(id);
  return el;
}

// 旧导出(没人用了,留着兼容):用面板内弹窗显示一段 HTML
export function showBm25Modal(title, html) {
  showModal("gm-ret-bm25-misc-modal", title, "fa-circle-info", html, "", 760);
}

// ======================= 改动标记 =======================

// 宿主就是这一块的改动单位(一张不画外框的 .gm-card):公共的改动标记在它上面记、外壳关面板前也查得到
function dirtyHostEl(key) {
  const id = DIRTY_HOST[key];
  return id ? document.getElementById(id) : null;
}
function setScopeDirty(key, on) {
  if (S[key]) S[key].dirty = !!on;
  const el = dirtyHostEl(key);
  if (!el) return;
  if (on) {
    markDirty(el);
    // 保存按钮在外面那张卡上(检索词和按意思找共用一个保存)时,外面那张卡也标上,它底栏的提示才会亮
    const outer = outerSaveCard(el);
    if (outer) markDirty(outer);
  } else clearDirty(el);
}

// 宿主外面那张卡里有管到这个宿主的保存按钮时,返回那张卡
function outerSaveCard(host) {
  const outer = host?.parentElement?.closest?.(".gm-card");
  if (!outer) return null;
  return externalSaveButtonsFor(host).some((b) => outer.contains(b)) ? outer : null;
}

// 保存按钮 btn 点了之后,host 里的设置要不要一起存:
//  · 普通卡片:同一张卡里的保存按钮都算;
//  · 「更多设置」大卡:底栏的保存按钮算整张;小节里的保存按钮只管同一小节(按文档顺序前面最近的小节标题;
//    这里自己画的小节标题不算),在小折叠里的只管同一个折叠
const DOC_POSITION_PRECEDING = 2; // Node.DOCUMENT_POSITION_PRECEDING
function precedingSec(el, root) {
  let found = null;
  for (const s of root.querySelectorAll(".gm-sec")) {
    if (s.closest("[data-r2-host]")) continue;
    if (el.contains(s)) continue;
    if (el.compareDocumentPosition(s) & DOC_POSITION_PRECEDING) found = s;
    else break;
  }
  return found;
}
function belongsToSaveOf(saveBtnEl, host) {
  const fold = saveBtnEl.closest("details.gm-more:not(.big)");
  if (fold) return fold.contains(host);
  const cardEl = saveBtnEl.closest(".gm-card");
  if (!cardEl || !cardEl.contains(host)) return false;
  if (!cardEl.classList.contains("big")) return true;
  if (saveBtnEl.closest(".gm-card-foot")) return true;
  const hostFold = host.closest("details.gm-more:not(.big)");
  if (hostFold && hostFold !== cardEl) return false;
  return precedingSec(saveBtnEl, cardEl) === precedingSec(host, cardEl);
}
function externalSaveButtonsFor(host) {
  const root = document.getElementById("grudge-panel") || document;
  return [...root.querySelectorAll("[data-save],[data-save-manual]")].filter(
    (b) => !host.contains(b) && belongsToSaveOf(b, host),
  );
}

// 「检索词怎么拼」这一节要是有公共的保存按钮(和按意思找共用一个),就不显示自带的底栏
function syncOwnSaveVisibility() {
  const qHost = document.getElementById(HOSTS.query);
  if (!qHost) return;
  const external = externalSaveButtonsFor(qHost).length > 0;
  qHost.querySelector(":scope > .gm-card-foot")?.classList.toggle("gm-hidden", external);
}

// 点任何保存按钮之前(捕获阶段,先于按钮自己的处理):卡C 的保存顺带存「关键词检索找几条」;
// 「检索词怎么拼」那一节要是有公共的保存按钮,顺带存关键词检索词
function onSaveClickCapture(e) {
  const b = e.target instanceof Element ? e.target.closest("[data-save],[data-save-manual]") : null;
  if (!b || b.disabled) return;
  try {
    const cHost = document.getElementById(HOSTS.c);
    if (cHost && !cHost.contains(b) && belongsToSaveOf(b, cHost)) {
      saveTopKFromUI();
      clearDirty(cHost);
    }
    const qHost = document.getElementById(HOSTS.query);
    if (qHost && !qHost.contains(b) && belongsToSaveOf(b, qHost) && S.query.dirty) saveQuerySection({ quiet: true });
  } catch (err) {
    console.warn("[记恶 关键词检索] 跟着保存时出错:", err);
  }
}

// ======================= 各块的 HTML =======================

const partMark = (k) => `<span class="gm-r2-mark" data-r2-part="${k}" hidden></span>`;

function htmlA() {
  const s = settings();
  return (
    partMark("a") +
    row({
      id: "gm-ret-bm25-row-switch",
      label: "按关键词找(关键词检索)",
      desc: "按词典里的词,从聊天记忆里找出提到同样人名、地名、物品的总结。只管聊天记忆,知识库的关键词检索在「知识库」页设。上面的「启用记忆检索」关着时,这一路也不找。",
      ctrl: sw({ id: "bm25_master_switch", checked: s.bm25_enabled !== false, instant: true }),
    }) +
    row({
      id: "gm-ret-bm25-row-autobuild",
      label: "自动建关键词索引",
      desc: "新总结放进向量库后,顺手给它建关键词索引;手改总结、改词典后,也自动重建受影响的部分。关掉后只记下「待重建」,要到「关键词库状态」里手动建。",
      ctrl: sw({ id: "bm25_auto_build", checked: s.auto_build !== false, instant: true }),
    })
  );
}

function htmlB() {
  return (
    partMark("b") +
    `<div class="gm-ret-subhead gm-r2-subhead" id="gm-ret-bm25-b-head">关键词库(按关键词找)</div>` +
    `<div class="gm-row-desc">每段总结要先建好关键词索引,才能按关键词找到它。</div>` +
    row({
      id: "gm-ret-bm25-row-sync",
      label: "关键词库状态",
      scope: "chat",
      desc: "本聊天的总结是不是都建好了关键词索引。点「查看」可以逐段或整库重建。",
      ctrl: `<span id="gm-ret-bm25-sync-state" class="gm-tag">读取中…</span>${btn({ id: "btn_bm25_scan_build", text: "查看", icon: "fa-list-check", small: true })}`,
    }) +
    row({
      id: "gm-ret-bm25-row-searched",
      label: "按关键词实际会查的库",
      scope: "chat",
      stack: true,
      desc: "本聊天自己的库,加上在向量库「管理关联的库」里关联的库——按关键词找跟着向量库的关联走。",
      ctrl: `<div class="gm-list gm-r2-libs" id="gm-ret-bm25-searched"><div class="gm-list-empty">读取中…</div></div>`,
    }) +
    row({
      id: "gm-ret-bm25-row-all",
      label: "全部关键词库",
      scope: "global",
      desc: "管理:给各库换词典、按词典重建、彻底删除、关联到本卡。导出:选库下载备份(知识库的库也能导出)。导入:上传备份文件,重名自动改名;只导入,不会自动关联,检索时查不查它跟着向量库的关联走。",
      ctrl: btns(
        btn({ id: "btn_bm25_manage_libs", text: "管理", icon: "fa-bars-progress", small: true }),
        btn({ id: "btn_bm25_lib_import", text: "导入", icon: "fa-file-import", small: true }),
        btn({ id: "btn_bm25_lib_export", text: "导出", icon: "fa-file-export", small: true }),
      ),
    }) +
    row({
      id: "gm-ret-bm25-row-bound",
      label: "本卡关联的关键词库",
      scope: "card",
      stack: true,
      desc: "存在角色卡里,只用来在这里列出来看,不影响检索;要让别的库参与检索,到向量库「管理关联的库」里关联同名的库。每行标了检索时会不会查它。点 × 从列表去掉,再点「保存库绑定」写进角色卡。",
      ctrl: `<div class="gm-list gm-r2-libs" id="bm25_current_libs_container"></div>`,
    }) +
    foot({ right: saveBtn({ id: "btn_bm25_lib_bind_save", scope: "card", text: "保存库绑定", manual: true }) })
  );
}

function topKForDisplay() {
  const raw = Number(settings().search_top_k);
  // 和拦截器一致:没存过或存成 0 时按 3 条算;其余照实际存的显示(超出范围的,点保存时夹回并提示)
  if (!Number.isFinite(raw) || raw < BM25_TOPK_MIN) return BM25_TOPK_DEFAULT;
  return Math.round(raw);
}

function htmlC() {
  return (
    partMark("c") +
    row({
      id: "gm-ret-bm25-row-topk",
      label: "关键词检索找几条",
      desc: `按关键词找时,聊天记忆每次最多取几条(${BM25_TOPK_MIN}–${BM25_TOPK_MAX})。只管聊天记忆,知识库的在「知识库」页设。`,
      ctrl: num({ id: "bm25_search_k", value: topKForDisplay(), min: BM25_TOPK_MIN, max: BM25_TOPK_MAX, step: 1, unit: "条" }),
    })
  );
}

function htmlE() {
  return (
    partMark("e") +
    row({
      id: "gm-ret-bm25-row-log",
      label: "最近一次检索(按关键词)",
      scope: "chat",
      desc: "上一轮生成前按关键词找的结果:用的检索词、找到的几条、各自的得分和命中的词。只记在浏览器里,刷新网页、换聊天后就没了。",
      ctrl: btn({ id: "btn_bm25_view_log", text: "打开看看", icon: "fa-magnifying-glass-chart", small: true }),
    })
  );
}

// ---------- 检索词设置(草稿) ----------
function savedFloorCount() {
  const it = (settings().content_settings.prompt_items || []).find((i) => i?.id === "floor_content");
  return clampInt(it?.count ?? 2, { min: 1, max: FLOOR_MAX, fallback: 2 }).value;
}

function queryDraftFromSettings() {
  const c = settings().content_settings;
  const items = clone(c.prompt_items || []);
  if (!items.some((i) => i?.id === "floor_content")) items.unshift({ type: "core", id: "floor_content", count: 2 });
  return {
    reuse_rag_regex: !!c.reuse_rag_regex,
    skip_layer_zero: c.skip_layer_zero ?? true,
    regex_skip_user: c.regex_skip_user ?? false,
    exclude_user: c.exclude_user ?? false,
    floor: String(savedFloorCount()),
    regex_list: clone(c.regex_list || []),
    prompt_items: items,
  };
}

function ensureQueryDraft() {
  if (!S.query.draft) S.query.draft = queryDraftFromSettings();
  return S.query.draft;
}

function htmlQuery(host) {
  const d = ensureQueryDraft();
  const inFallback = !!host?.closest?.("#tab-bm25");
  return (
    partMark("query") +
    (inFallback ? sec({ title: "检索词怎么拼", id: "gm-ret-bm25-query-sec" }) : "") +
    `<div class="gm-ret-subhead gm-r2-subhead">按关键词找(关键词检索)用的检索词 ${scope("global")}</div>` +
    `<div class="gm-row-desc">每轮检索前,把最近几楼的文字和下面的固定文字条目拼成一段检索词,拿去按关键词找。这里只影响检索词,不改总结,也不改聊天。</div>` +
    row({
      label: "沿用按意思找的那套清洗",
      desc: "开=直接用上面「按意思找」的清洗规则和开场白、你的发言两个开关,下面四项不起作用(「不把你的发言算进检索词」按关处理)。关=用下面这套。",
      ctrl: sw({ id: "bm25_reuse_rag_regex", checked: d.reuse_rag_regex }),
    }) +
    `<div id="bm25_specific_content_settings" class="gm-sub-rows"${d.reuse_rag_regex ? ' style="display:none"' : ""}>` +
    row({
      label: "清洗规则(关键词检索词专用)",
      stack: true,
      desc: "按顺序清洗拼进检索词的楼层文字。提取=只保留匹配到的部分,排除=删掉匹配到的部分;排除先做,提取后做。",
      ctrl: `<div id="bm25_regex_list"></div><div class="gm-btns gm-r2-gap">${btn({ id: "bm25_btn_open_regex_modal", text: "添加规则", icon: "fa-plus", small: true })}</div>`,
    }) +
    row({
      label: "开场白不算进检索词",
      desc: "开=第 0 楼(开场白)整条不拼进检索词。",
      ctrl: sw({ id: "bm25_skip_layer_zero", checked: d.skip_layer_zero }),
    }) +
    row({
      label: "你的发言不清洗",
      desc: "开=你发的楼照样拼进检索词,只是不跑上面的清洗规则。",
      ctrl: sw({ id: "bm25_regex_skip_user", checked: d.regex_skip_user }),
    }) +
    row({
      label: "不把你的发言算进检索词",
      desc: "开=你发的楼整条不拼进检索词;「取最近几楼」只数剩下的楼。",
      ctrl: sw({ id: "bm25_exclude_user", checked: d.exclude_user }),
    }) +
    `</div>` +
    row({
      label: "取最近几楼",
      desc: `检索词里放最近几楼的文字(1–${FLOOR_MAX})。开场白或你的发言被排除时,往前多取,凑够这个数。`,
      ctrl: num({ id: "bm25_prompt_floor_count", value: d.floor, min: 1, max: FLOOR_MAX, step: 1, unit: "楼" }),
    }) +
    row({
      label: "固定文字条目",
      stack: true,
      desc: "按列表顺序拼进检索词(可以写常提到的人名、地名)。拖左边的把手调顺序;条目名称和身份只是给你看的标签,不影响检索。",
      ctrl: `<div class="gm-list gm-r2-prompts" id="bm25_prompt_list"></div><div class="gm-btns gm-r2-gap">${btn({ id: "bm25_btn_add_prompt_item", text: "添加条目", icon: "fa-plus", small: true })}</div>`,
    }) +
    row({
      label: "预览检索词",
      desc: "按这里现在的设置(没保存的改动也算)和聊天现在的样子现算一遍,和实际检索用同一套拼法。",
      ctrl: btn({ id: "bm25_btn_preview_query", text: "预览", icon: "fa-eye", small: true }),
    }) +
    foot({ right: saveBtn({ id: "bm25_btn_save_content_settings", manual: true }) })
  );
}

function htmlDict() {
  const s = settings();
  return (
    partMark("dict") +
    sec({
      title: "关键词词典",
      id: "gm-ret-bm25-dict-sec",
      scope: "global",
      desc: "词典决定按关键词找时认哪些词:一段总结里出现左边任一个触发词,就给它记上右边那个词;检索词里出现同样的词,就能找到这段。词典里有词时,检索词里至少要出现一个词典里的词,这一轮才会按关键词找聊天记忆。",
    }) +
    row({
      label: "总结时自动把新词并进词典",
      desc: "总结模型在总结里顺带给出的新词,自动并进本聊天在用的词典(改了就生效)。本聊天还没有词典时,会自动新建一个「角色名-1」词典,并写进角色卡当本卡的默认词典。",
      ctrl: sw({ id: "bm25_auto_capture_tags", checked: s.auto_capture_tags !== false, instant: true }),
    }) +
    row({
      label: "正在编辑的词典",
      desc: `选要编辑哪个词典。只换编辑对象,不改本聊天用哪个词典(要换,编辑好后点下面的「保存并用于本聊天」)。本聊天现在用:<b id="gm-ret-bm25-dict-inuse">—</b>`,
      ctrl:
        `<select class="gm-select" id="bm25_dict_select" data-instant></select>` +
        btn({ id: "btn_bm25_new_dict", text: "新建", icon: "fa-plus", small: true }) +
        btn({ id: "btn_bm25_del_dict", text: "删除", icon: "fa-trash", small: true, kind: "danger" }),
    }) +
    row({
      label: "词典备份",
      scope: "once",
      desc: "导出:勾选词典下载备份(导出的是已保存的词条)。导入:上传备份文件,重名自动改名。",
      ctrl: btns(
        btn({ id: "btn_bm25_dict_import", text: "导入", icon: "fa-file-import", small: true }),
        btn({ id: "btn_bm25_dict_export", text: "导出", icon: "fa-file-export", small: true }),
      ),
    }) +
    row({
      label: "词条",
      stack: true,
      desc: "触发词可以留空(只认右边那个词本身),多个用逗号隔开;「记成哪个词」必填。改动先记在这里,点下面的保存才生效。",
      ctrl:
        `<div class="gm-r2-words-wrap"><div class="gm-r2-word-row gm-r2-words-head"><div>触发词(出现任一个就算)</div><div>记成哪个词</div><div></div></div><div id="bm25_words_list" class="gm-r2-words"></div></div>` +
        `<div class="gm-pager">${btn({ id: "btn_bm25_prev_page", icon: "fa-chevron-left", small: true, kind: "plain", title: "上一页" })}<span id="bm25_page_info"></span>${btn({ id: "btn_bm25_next_page", icon: "fa-chevron-right", small: true, kind: "plain", title: "下一页" })}</div>` +
        `<div class="gm-btns">${btn({ id: "btn_bm25_add_word", text: "添加词条", icon: "fa-plus", small: true })}</div>`,
    }) +
    foot({
      right:
        btn({ id: "btn_bm25_dict_save_only", text: "仅保存", icon: "fa-floppy-disk", saveManual: true, title: "只保存词条(全局),不改本聊天用哪个词典" }) +
        btn({ id: "btn_bm25_dict_save", text: "保存并用于本聊天", icon: "fa-link", kind: "primary", saveManual: true, title: "保存词条(全局),并设为本聊天关键词库的词典和本卡的默认词典(写角色卡)" }),
    })
  );
}

const PART_HTML = { a: htmlA, b: htmlB, c: htmlC, e: htmlE, query: htmlQuery, dict: htmlDict };

// 宿主不在时的退路:在 #tab-bm25 里画几张简单的卡装宿主。有草稿的三块(卡B、检索词、词典)的宿主
// 自己是一张不画外框的 .gm-card,好单独记改动;卡C 的数字框跟退路卡底栏的「保存」走
function fallbackHtml(missing) {
  const has = (k) => missing.includes(k);
  const h = (k) => (DIRTY_HOST[k] || k === "b" ? `<div id="${HOSTS[k]}" class="gm-card gm-r2-host"></div>` : `<div id="${HOSTS[k]}"></div>`);
  let out = "";
  if (has("a")) out += card({ id: "gm-ret-bm25-fb-a", icon: "fa-toggle-on", title: "关键词检索", scope: "global", body: h("a") });
  if (has("b")) out += card({ id: "gm-ret-bm25-fb-b", icon: "fa-database", title: "本聊天用到的关键词库", body: h("b") });
  if (has("c"))
    out += card({ id: "gm-ret-bm25-fb-c", icon: "fa-sliders", title: "关键词检索找几条", scope: "global", body: h("c"), foot: foot({ right: saveBtn({ id: "btn_bm25_work_save" }) }) });
  if (has("e")) out += card({ id: "gm-ret-bm25-fb-e", icon: "fa-flask", title: "看看关键词检索的效果", body: h("e") });
  if (has("query") || has("dict"))
    out += more({
      id: "gm-ret-bm25-fb-more",
      big: true,
      title: "关键词检索的更多设置",
      hint: "检索词怎么拼 · 关键词词典",
      body: (has("query") ? h("query") : "") + (has("dict") ? h("dict") : ""),
    });
  return out;
}

// ======================= 渲染与刷新 =======================

function hostOutside(id, tab) {
  return [...document.querySelectorAll(`[id="${id}"]`)].find((el) => !(tab && tab.contains(el))) || null;
}

// 宿主里还没画(第一次,或骨架重画把它清掉了)就画上;返回有没有地方画
function ensureRendered() {
  const tab = document.getElementById("tab-bm25");
  const keys = Object.keys(HOSTS);
  const outside = {};
  const missing = [];
  for (const k of keys) {
    const el = hostOutside(HOSTS[k], tab);
    if (el) outside[k] = el;
    else missing.push(k);
  }
  if (tab) {
    const want = missing.join(",");
    if ((tab.dataset.r2Fallback || "") !== want) {
      tab.innerHTML = missing.length ? fallbackHtml(missing) : "";
      tab.dataset.r2Fallback = want;
    }
  }
  let any = false;
  for (const k of keys) {
    const host = outside[k] || (tab ? tab.querySelector(`[id="${HOSTS[k]}"]`) : null);
    if (!host) continue;
    any = true;
    // 卡E:记忆检索页的「最近一次检索」已经分「按意思找」「按关键词找」两页(关键词那页用 bm25LastSearchHtml),
    // 这里不再另放一个入口;宿主留空(空宿主样式上不显示)
    if (k === "e" && !(tab && tab.contains(host)) && document.getElementById("rag_btn_last_result")) {
      if (host.innerHTML) host.innerHTML = "";
      continue;
    }
    if (!host.querySelector(`:scope > .gm-r2-mark[data-r2-part="${k}"]`)) {
      host.dataset.r2Host = k;
      // 有草稿的三块要单独记改动:宿主不是 .gm-card 时补上(样式里把它画成不带外框)
      if ((k === "b" || DIRTY_HOST[k]) && !host.classList.contains("gm-card")) host.classList.add("gm-card", "gm-r2-host");
      host.innerHTML = PART_HTML[k](host);
      afterRender(k);
    }
  }
  syncOwnSaveVisibility();
  return any;
}

function afterRender(k) {
  if (k === "b") {
    renderSyncState();
    renderSearchedLibs();
    renderBoundLibs();
    setScopeDirty("libs", S.libs.dirty);
  } else if (k === "query") {
    mountRegexList();
    renderPromptList();
    setScopeDirty("query", S.query.dirty);
  } else if (k === "dict") {
    if (!S.dict.loaded) loadEditorDict(defaultEditorDict());
    else {
      renderDictSelect();
      renderWords();
      setScopeDirty("dict", S.dict.dirty);
    }
    updateDictInUse();
  }
}

// 读本聊天的同步计数和服务器上的库清单(读世界书、调后端;只在页面看得见或明确要求时做)
async function refreshChatParts() {
  if (S.refreshing) {
    S.refreshAgain = true; // 正在读:读完再来一遍(中途换了聊天时,上一遍的结果会作废)
    return;
  }
  S.refreshing = true;
  const chatAt = ctx().chatId;
  try {
    let stats = null;
    if (chatAt) {
      try {
        stats = await getBm25SyncStats();
      } catch (e) {
        stats = null;
      }
    }
    let libs = null;
    try {
      libs = await $.ajax({ url: "/api/plugins/grudge-rag/bm25/list", type: "GET", dataType: "json" });
    } catch (e) {
      libs = null;
    }
    if (ctx().chatId !== chatAt) return; // 读的时候换了聊天:作废
    S.stats = stats;
    S.serverLibs = Array.isArray(libs) ? libs : null;
    S.stale = false;
    renderSyncState();
    renderSearchedLibs();
    renderBoundLibs();
  } finally {
    S.refreshing = false;
    if (S.refreshAgain) {
      S.refreshAgain = false;
      refreshChatParts();
    }
  }
}

function renderSyncState() {
  const el = document.getElementById("gm-ret-bm25-sync-state");
  if (!el) return;
  const info = currentChatInfo();
  let text = "读取中…";
  let cls = "";
  if (!info.hasChat) [text, cls] = ["没有打开聊天", "old"];
  else if (S.stats) {
    const { total, unsynced, wbName } = S.stats;
    if (info.dirty) [text, cls] = ["词典改过,要重建", "warn"];
    else if (!wbName || !total) [text, cls] = ["还没有总结", "old"];
    else if (unsynced) [text, cls] = [`待重建 ${unsynced} 段`, "warn"];
    else [text, cls] = [`已同步 · ${total} 段`, "ok"];
  } else if (info.dirty) [text, cls] = ["词典改过,要重建", "warn"];
  el.className = `gm-tag${cls ? " " + cls : ""}`;
  el.textContent = text;
}

function renderSearchedLibs() {
  const box = document.getElementById("gm-ret-bm25-searched");
  if (!box) return;
  const c = ctx();
  if (!c.chatId) {
    box.innerHTML = `<div class="gm-list-empty">没有打开聊天</div>`;
    return;
  }
  const s = settings();
  const cur = smartIdOrLib();
  const ids = searchedLibIds();
  const cardSet = getCharBm25Settings();
  const server = S.serverLibs ? new Set(S.serverLibs) : null;
  const off =
    s.bm25_enabled === false
      ? `<div class="gm-list-row"><span class="gm-tag warn">按关键词找关着</span><span class="gm-grow gm-unit">这一轮这些库都不会查</span></div>`
      : "";
  box.innerHTML =
    off +
    ids
      .map((id) => {
        const m = getLibMapping(s.dict_mapping, id, null);
        const dict = m?.dict || cardSet?.bound_dict || "";
        const tags = [id === cur ? tag("本聊天", "info") : tag("向量库关联的")];
        if (server && !server.has(id)) tags.push(tag("服务器上还没有这个库", "warn"));
        if (m?.dirty) tags.push(tag("词典改过,要重建", "warn"));
        return `<div class="gm-list-row"><i class="fa-solid fa-database gm-r2-ico"></i><span class="gm-grow gm-r2-lib-name" title="${esc(id)}">${esc(id)}</span>${tags.join("")}<span class="gm-unit">词典:${esc(dict || "没有")}</span></div>`;
      })
      .join("");
}

function renderBoundLibs() {
  const box = document.getElementById("bm25_current_libs_container");
  if (!box) return;
  const saveEl = document.getElementById("btn_bm25_lib_bind_save");
  const cardSet = getCharBm25Settings();
  if (cardSet === null) {
    box.innerHTML = `<div class="gm-list-empty">现在没选中角色卡(群聊或没打开聊天),没有本卡的关联</div>`;
    if (saveEl) saveEl.disabled = true;
    return;
  }
  if (saveEl) saveEl.disabled = false;
  if (!S.libs.draft) S.libs.draft = clone(cardSet.libs || []);
  const libs = S.libs.draft;
  if (!libs.length) {
    box.innerHTML = `<div class="gm-list-empty">本卡还没有关联的关键词库(在「全部关键词库 › 管理」里勾选)</div>`;
    return;
  }
  const s = settings();
  const cur = getCurrentBm25LibName();
  const searched = new Set(searchedLibIds());
  const unsynced = S.stats?.unsynced || 0;
  box.innerHTML = libs
    .map((lib, i) => {
      const isCur = lib.name === cur;
      const m = s.dict_mapping?.[lib.name];
      const tags = [isCur ? tag("本聊天", "info") : tag("其他聊天", "old")];
      if (m?.dirty) tags.push(tag("词典改过,要重建", "warn"));
      else if (isCur && unsynced) tags.push(tag(`待重建 ${unsynced} 段`, "warn"));
      tags.push(searched.has(lib.name) ? tag("检索时会查", "ok") : tag("检索时不查"));
      return `<div class="gm-list-row" data-lib-idx="${i}"><i class="fa-solid ${isCur ? "fa-database" : "fa-box-archive"} gm-r2-ico"></i><span class="gm-grow gm-r2-lib-name" title="${esc(lib.name)}">${esc(lib.name)}</span>${tags.join("")}<button type="button" class="gm-btn plain small gm-r2-unbind" title="从本卡列表去掉(点「保存库绑定」后才写进角色卡)"><i class="fa-solid fa-xmark"></i></button></div>`;
    })
    .join("");
}

// ---------- 检索词:清洗规则列表、固定文字条目 ----------
function mountRegexList() {
  if (!document.getElementById("bm25_regex_list")) return;
  regexList = new RegexListComponent(
    "bm25_regex_list",
    () => ensureQueryDraft().regex_list,
    (next) => {
      ensureQueryDraft().regex_list = next;
      setScopeDirty("query", true);
    },
  );
  regexList.render();
}

function floorCountFromDraft() {
  return clampInt(ensureQueryDraft().floor, { min: 1, max: FLOOR_MAX, fallback: savedFloorCount() }).value;
}

function promptRowHtml(it, i) {
  if (it?.id === "floor_content") {
    return `<div class="gm-list-row gm-r2-prompt-row is-core" data-idx="${i}"><i class="fa-solid fa-lock gm-r2-ico" title="固定条目,不能拖动"></i><span class="gm-grow">最近几楼的文字</span><span class="gm-unit">取最近 <b class="gm-r2-floor-n">${floorCountFromDraft()}</b> 楼(在上面设)</span></div>`;
  }
  if (it?.type !== "text") {
    return `<div class="gm-list-row gm-r2-prompt-row is-core" data-idx="${i}"><span class="gm-grow gm-unit">(认不出的条目,原样保留)</span></div>`;
  }
  if (it._isEditing) {
    const role = it._pr ?? it.role ?? "system";
    return `<div class="gm-list-row gm-r2-prompt-row is-editing" data-idx="${i}">
      <div class="gm-r2-prompt-head"><i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
        <select class="gm-select edit-role" title="身份只是标签,不影响检索">${Object.entries(ROLE_TEXT)
          .map(([v, t]) => `<option value="${v}"${v === role ? " selected" : ""}>${t}</option>`)
          .join("")}</select>
        <input type="text" class="gm-input edit-title" value="${esc(it._pt ?? it.title ?? "")}" placeholder="条目名称">
        <button type="button" class="gm-btn primary small btn-save-prompt" title="确定"><i class="fa-solid fa-check"></i></button>
        <button type="button" class="gm-btn small btn-cancel-prompt" title="取消"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <textarea class="gm-textarea prose prompt-content-val" rows="3" placeholder="要拼进检索词的文字">${esc(it._pc ?? it.content ?? "")}</textarea>
    </div>`;
  }
  const len = String(it.content || "").length;
  return `<div class="gm-list-row gm-r2-prompt-row${it._open ? " is-open" : ""}" data-idx="${i}">
    <div class="gm-r2-prompt-head"><i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i><span class="gm-tag" title="身份只是标签,不影响检索">${esc(ROLE_TEXT[it.role] || "系统")}</span><span class="gm-grow gm-r2-prompt-title">${esc(it.title || "未命名条目")}</span><span class="gm-unit">${len} 字</span>
      <button type="button" class="gm-btn plain small btn-toggle-prompt" title="${it._open ? "收起" : "展开"}"><i class="fa-solid ${it._open ? "fa-chevron-up" : "fa-chevron-down"}"></i></button>
      <button type="button" class="gm-btn plain small btn-edit-prompt" title="编辑"><i class="fa-solid fa-pen"></i></button>
      <button type="button" class="gm-btn plain small btn-del-prompt" title="删除"><i class="fa-solid fa-trash"></i></button>
    </div>
    ${it._open ? `<div class="gm-pre gm-r2-prompt-body">${esc(it.content || "(空的)")}</div>` : ""}
  </div>`;
}

function renderPromptList() {
  const box = document.getElementById("bm25_prompt_list");
  if (!box) return;
  const items = ensureQueryDraft().prompt_items;
  box.innerHTML = items.length ? items.map(promptRowHtml).join("") : `<div class="gm-list-empty">还没有条目</div>`;
  initPromptSortable();
}

// 固定文字条目拖动排序(旧版的拖动图标没绑,拖不动,毛病 42)
function initPromptSortable() {
  const $list = $("#bm25_prompt_list");
  if (!$list.length || typeof $list.sortable !== "function") return;
  if ($list.data("ui-sortable")) $list.sortable("destroy");
  $list.sortable({
    handle: ".gm-handle",
    items: "> .gm-r2-prompt-row:not(.is-core)",
    stop() {
      const order = $list
        .children(".gm-r2-prompt-row")
        .map(function () {
          return Number(this.dataset.idx);
        })
        .get();
      const d = ensureQueryDraft();
      d.prompt_items = reorderPromptItems(d.prompt_items, order);
      renderPromptList();
      setScopeDirty("query", true);
    },
  });
}

// 编辑中的条目:把输入框里的(还没点 ✓ 的)内容收进条目
function commitEditingPrompts(items) {
  for (const it of items || []) {
    if (!it || !it._isEditing) continue;
    it.role = it._pr ?? it.role ?? "system";
    it.title = String(it._pt ?? it.title ?? "").trim() || "未命名条目";
    it.content = it._pc ?? it.content ?? "";
    delete it._isEditing;
    delete it._isNew;
    delete it._pr;
    delete it._pt;
    delete it._pc;
  }
}

// 存进设置的条目:去掉界面用的临时字段,楼数写进固定条目(没有就补在最前)
function cleanPromptItems(items, floorCount) {
  const out = (items || []).map((it) => {
    if (!it || typeof it !== "object") return it;
    if (it._isEditing) {
      return {
        type: "text",
        role: it._pr ?? it.role ?? "system",
        title: String(it._pt ?? it.title ?? "").trim() || "未命名条目",
        content: it._pc ?? it.content ?? "",
      };
    }
    const o = {};
    for (const [k, v] of Object.entries(it)) if (!k.startsWith("_")) o[k] = v;
    return o;
  });
  let floor = out.find((i) => i?.id === "floor_content");
  if (!floor) {
    floor = { type: "core", id: "floor_content", count: floorCount };
    out.unshift(floor);
  }
  floor.count = floorCount;
  return out;
}

function previewContentSettings() {
  const d = ensureQueryDraft();
  return {
    reuse_rag_regex: !!d.reuse_rag_regex,
    regex_list: d.regex_list || [],
    skip_layer_zero: !!d.skip_layer_zero,
    regex_skip_user: !!d.regex_skip_user,
    exclude_user: !!d.exclude_user,
    prompt_items: cleanPromptItems(d.prompt_items, floorCountFromDraft()),
  };
}

function clampNote(label, r, unit, { min, max, def }) {
  if (r.reason === "blank") return `「${label}」没填,按默认 ${def} ${unit}保存`;
  if (r.reason === "nan") return `「${label}」填的不是数字,按默认 ${def} ${unit}保存`;
  if (r.reason === "low") return `「${label}」最少 ${min} ${unit},已按 ${r.value} ${unit}保存`;
  if (r.reason === "high") return `「${label}」最多 ${max} ${unit},已按 ${r.value} ${unit}保存`;
  if (r.reason === "round") return `「${label}」要填整数,已按 ${r.value} ${unit}保存`;
  return "";
}

// 存「按关键词找的检索词」这一块:只改 content_settings 里这几项
function saveQuerySection({ quiet = false } = {}) {
  if (!document.getElementById("bm25_prompt_list")) return false;
  const d = ensureQueryDraft();
  const c = settings().content_settings;
  const prevFloor = savedFloorCount();
  const floor = clampInt(d.floor, { min: 1, max: FLOOR_MAX, fallback: prevFloor });
  commitEditingPrompts(d.prompt_items);
  c.reuse_rag_regex = !!d.reuse_rag_regex;
  c.skip_layer_zero = !!d.skip_layer_zero;
  c.regex_skip_user = !!d.regex_skip_user;
  c.exclude_user = !!d.exclude_user;
  c.regex_list = clone(d.regex_list || []);
  c.prompt_items = cleanPromptItems(d.prompt_items, floor.value);
  saveGlobal();
  S.query.draft = queryDraftFromSettings();
  const input = document.getElementById("bm25_prompt_floor_count");
  if (input) input.value = String(floor.value);
  renderPromptList();
  regexList?.render();
  setScopeDirty("query", false);
  const note = floor.changed ? clampNote("取最近几楼", floor, "楼", { min: 1, max: FLOOR_MAX, def: prevFloor }) : "";
  if (note) toast("warning", note);
  if (!quiet) toast("success", "按关键词找的检索词设置已保存");
  return true;
}

// 卡C 的「关键词检索找几条」:随卡C 的保存一起存(毛病 56:空着按默认 3 条,0 夹成 1 条,框里改成实际存的值);
// 只改 search_top_k 这一项(旧版这里还把没界面的 auto_capture_tags 写成 undefined,毛病 28)
function saveTopKFromUI() {
  const el = document.getElementById("bm25_search_k");
  if (!el) return;
  const r = clampBm25TopK(el.value);
  el.value = String(r.value);
  settings().search_top_k = r.value;
  saveGlobal();
  const note = clampNote("关键词检索找几条", r, "条", { min: BM25_TOPK_MIN, max: BM25_TOPK_MAX, def: BM25_TOPK_DEFAULT });
  if (note) toast("warning", note);
}

function resetTopKInput() {
  const el = document.getElementById("bm25_search_k");
  if (el) el.value = String(topKForDisplay());
}

// ---------- 词典编辑器 ----------
function defaultEditorDict() {
  const names = getDictionaryNames();
  const info = currentChatInfo();
  if (info.dictName && names.includes(info.dictName)) return info.dictName;
  const cur = settings().current_dict;
  if (cur && names.includes(cur)) return cur;
  return names[0] || "";
}

function loadEditorDict(name) {
  S.dict.name = name && getDictionaryWords(name) ? name : "";
  S.dict.draft = S.dict.name ? getDictionaryWords(S.dict.name) || [] : [];
  S.dict.base = normalizeDictWords(S.dict.draft);
  S.dict.page = 1;
  S.dict.loaded = true;
  setScopeDirty("dict", false);
  renderDictSelect();
  renderWords();
  updateDictInUse();
}

function renderDictSelect() {
  const el = document.getElementById("bm25_dict_select");
  if (!el) return;
  const names = getDictionaryNames();
  el.innerHTML = names.length
    ? names.map((n) => `<option value="${esc(n)}"${n === S.dict.name ? " selected" : ""}>${esc(n)}</option>`).join("")
    : `<option value="">(还没有词典)</option>`;
  el.value = S.dict.name || "";
}

function updateDictInUse() {
  const el = document.getElementById("gm-ret-bm25-dict-inuse");
  if (!el) return;
  const info = currentChatInfo();
  if (!info.hasChat) {
    el.textContent = "(没有打开聊天)";
    return;
  }
  const names = getDictionaryNames();
  let t = info.dictName ? `「${info.dictName}」` : "没有词典";
  if (info.dictName && !names.includes(info.dictName)) t += "(这个词典已经不在了)";
  else if (info.dictName && !info.mapping?.dict) t += "(跟着本卡的默认词典)";
  if (info.boundDict && info.boundDict !== info.dictName) t += `;本卡默认:「${info.boundDict}」`;
  el.textContent = t;
}

function wordRowHtml(w, abs) {
  if (w._isEditing) {
    return `<div class="gm-r2-word-row is-editing" data-abs-idx="${abs}">
      <input type="text" class="gm-input edit-trigger-val" value="${esc(w._pt ?? w.trigger ?? "")}" placeholder="可留空;多个用逗号隔开">
      <input type="text" class="gm-input edit-index-val" value="${esc(w._pi ?? w.index ?? "")}" placeholder="必填">
      <div class="gm-r2-row-actions"><button type="button" class="gm-btn primary small btn-save-word" title="确定"><i class="fa-solid fa-check"></i></button><button type="button" class="gm-btn small btn-cancel-word" title="取消"><i class="fa-solid fa-xmark"></i></button></div>
    </div>`;
  }
  const triggers = splitTriggers(w.trigger);
  const tHtml = triggers.length
    ? triggers.map((t) => `<span class="gm-r2-chip">${esc(t)}</span>`).join("")
    : `<span class="gm-unit">(只认右边那个词本身)</span>`;
  return `<div class="gm-r2-word-row" data-abs-idx="${abs}">
    <div class="gm-r2-chips">${tHtml}</div>
    <div class="gm-r2-chips"><span class="gm-r2-chip idx">${esc(w.index)}</span></div>
    <div class="gm-r2-row-actions"><button type="button" class="gm-btn plain small btn-edit-word" title="编辑"><i class="fa-solid fa-pen"></i></button><button type="button" class="gm-btn plain small btn-del-word" title="删除"><i class="fa-solid fa-trash"></i></button></div>
  </div>`;
}

function renderWords() {
  const box = document.getElementById("bm25_words_list");
  const words = S.dict.draft || [];
  const total = words.length;
  const pages = Math.max(1, Math.ceil(total / WORDS_PER_PAGE));
  S.dict.page = Math.min(Math.max(1, S.dict.page), pages);
  const start = (S.dict.page - 1) * WORDS_PER_PAGE;
  if (box) {
    if (!S.dict.name) box.innerHTML = `<div class="gm-list-empty">还没有词典,先点上面的「新建」</div>`;
    else if (!total) box.innerHTML = `<div class="gm-list-empty">这个词典还没有词条,点「添加词条」加一条</div>`;
    else box.innerHTML = words.slice(start, start + WORDS_PER_PAGE).map((w, i) => wordRowHtml(w, start + i)).join("");
  }
  $("#bm25_page_info").text(`第 ${S.dict.page} / ${pages} 页(共 ${total} 条)`);
  $("#btn_bm25_prev_page").prop("disabled", S.dict.page <= 1);
  $("#btn_bm25_next_page").prop("disabled", S.dict.page >= pages);
  $("#btn_bm25_add_word, #btn_bm25_dict_save_only, #btn_bm25_dict_save, #btn_bm25_del_dict").prop("disabled", !S.dict.name);
}

// 草稿里编辑中的词条收进来,整理成要存的词条:
//  · 编辑中、填了「记成哪个词」的,按输入框里的存;编辑中把原来的词清空了的,按原来的存(没改成);
//  · 新加的行只填了触发词、没填「记成哪个词」的,丢掉并计数(提示用);什么都没填的新行直接忽略
function collectDraftWords() {
  let dropped = 0;
  const raw = [];
  for (const w of S.dict.draft || []) {
    let trigger = String(w.trigger ?? "");
    let index = String(w.index ?? "").trim();
    if (w._isEditing) {
      const pi = String(w._pi ?? w.index ?? "").trim();
      if (pi) {
        index = pi;
        trigger = String(w._pt ?? w.trigger ?? "");
      } else if (!index) {
        if (String(w._pt ?? "").trim()) dropped++;
        continue;
      }
    }
    if (!index) {
      dropped++;
      continue;
    }
    raw.push({ trigger, index });
  }
  return { words: normalizeDictWords(raw), dropped };
}

// ======================= 弹窗:关键词库同步状态 =======================

function matchDictWords(text, dictWords) {
  const out = [];
  const t = String(text || "");
  for (const rule of dictWords || []) {
    const indexWord = String(rule?.index ?? "").trim();
    if (!indexWord) continue;
    const triggers = [...new Set([...splitTriggers(rule.trigger), indexWord])];
    if (triggers.some((x) => t.includes(x))) out.push(indexWord);
  }
  return [...new Set(out)];
}

function cleanText(s) {
  return String(s || "")
    .split("\n")
    .map((line) => line.replace(/^[ \f\r\t\v　 ]+|[ \f\r\t\v　 ]+$/g, ""))
    .filter((line) => line.length > 0)
    .join("\n");
}

function sliceRowHtml(item, dictWords) {
  const synced = item.is_bm25_synced;
  const words = matchDictWords(item.fullText, dictWords);
  return `<div class="gm-r2-slice slice-sync-row${synced ? "" : " is-unsynced"}" data-uid="${esc(item.unique_id)}" data-entryuid="${esc(item.entryUid)}" data-batchid="${esc(item.batch_id)}" data-tags="${esc(JSON.stringify(item.tags || []))}">
    <div class="gm-r2-slice-head toggle-content-area" title="点一下展开或收起全文">
      <span class="gm-r2-slice-id">#${esc(item.unique_id)}</span>
      ${synced ? tag("已同步", "ok") : tag("待重建", "warn")}
      <span class="gm-unit">第 ${esc(item.range_start)}–${esc(item.range_end)} 楼</span>
      <span class="gm-grow"></span>
      <button type="button" class="gm-btn small${synced ? " plain" : ""} btn-rebuild-single-slice" title="只重建这一段的关键词索引"><i class="fa-solid fa-rotate-right"></i><span>${synced ? "重建" : "建索引"}</span></button>
      <i class="fa-solid fa-chevron-right gm-r2-caret"></i>
    </div>
    <div class="gm-r2-slice-words">${words.length ? `命中的词:${words.map((w) => `<span class="gm-r2-chip idx">${esc(w)}</span>`).join("")}` : `<span class="gm-unit">没命中词典里的词</span>`}</div>
    <div class="gm-r2-slice-text" style="display:none">${esc(cleanText(item.fullText))}</div>
  </div>`;
}

function renderSlicePage() {
  const box = document.getElementById("bm25_slice_list_container");
  if (!box) return;
  const list = S.sync.list;
  if (!list.length) {
    box.innerHTML = `<div class="gm-empty">本聊天还没有总结</div>`;
    return;
  }
  const pages = Math.max(1, Math.ceil(list.length / SLICES_PER_PAGE));
  S.sync.page = Math.min(Math.max(1, S.sync.page), pages);
  const start = (S.sync.page - 1) * SLICES_PER_PAGE;
  const dictName = currentChatInfo().dictName;
  const dictWords = dictName ? getDictionaryWords(dictName) || [] : [];
  box.innerHTML =
    list
      .slice(start, start + SLICES_PER_PAGE)
      .map((it) => sliceRowHtml(it, dictWords))
      .join("") +
    `<div class="gm-pager">${btn({ id: "btn_slice_prev_page", icon: "fa-chevron-left", small: true, kind: "plain", title: "上一页", attrs: { disabled: S.sync.page <= 1 } })}<span id="slice_page_info">第 ${S.sync.page} / ${pages} 页</span>${btn({ id: "btn_slice_next_page", icon: "fa-chevron-right", small: true, kind: "plain", title: "下一页", attrs: { disabled: S.sync.page >= pages } })}</div>`;
}

async function loadSyncList() {
  const box = document.getElementById("bm25_slice_list_container");
  if (box) box.innerHTML = `<div class="gm-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在读世界书…</div>`;
  const chatAt = ctx().chatId;
  let data;
  try {
    data = await getBm25SyncList();
  } catch (e) {
    if (box) box.innerHTML = callout(`读不到世界书:${esc(e?.message || e)}`, "danger");
    return;
  }
  if (ctx().chatId !== chatAt) return;
  S.sync.list = data.list || [];
  S.sync.wbName = data.wbName;
  const unsynced = S.sync.list.filter((i) => !i.is_bm25_synced).length;
  S.stats = { wbName: data.wbName === "未绑定" ? null : data.wbName, total: S.sync.list.length, unsynced };
  $("#bm25_sync_wb_name").text(data.wbName === "未绑定" ? "还没绑世界书" : data.wbName);
  $("#bm25_sync_dict_name").text(currentChatInfo().dictName || "没有词典");
  $("#bm25_sync_total").text(String(S.sync.list.length));
  $("#bm25_sync_unsynced").text(String(unsynced));
  renderSlicePage();
  renderSyncState();
  renderBoundLibs();
}

async function openSyncModal() {
  const info = currentChatInfo();
  if (!info.hasChat) {
    toast("warning", "先打开一个聊天");
    return;
  }
  S.sync.page = 1;
  const body =
    `<div class="gm-sec-desc">本聊天每段总结的关键词索引情况。新总结要先成功放进向量库,才会自动建关键词索引,所以向量化失败的段常显示「待重建」,可以在这里手动建。</div>` +
    (info.dirty ? callout("本聊天关键词库的词典改过,现有的关键词索引还是按旧词典建的,建议点「全部重建」。", "warn") : "") +
    readout([
      { k: "世界书", v: `<span id="bm25_sync_wb_name">读取中…</span>` },
      { k: "用的词典", v: `<span id="bm25_sync_dict_name">${esc(info.dictName || "没有词典")}</span>` },
      { k: "共几段", v: `<span id="bm25_sync_total">—</span>` },
      { k: "待重建", v: `<span id="bm25_sync_unsynced">—</span>` },
    ]) +
    `<div class="gm-btns">${btn({ id: "btn_bm25_sync_refresh", text: "刷新", icon: "fa-arrows-rotate", small: true })}${btn({ id: "btn_modal_rebuild_all_dirty", text: "全部重建", icon: "fa-hammer", kind: "primary", small: true, title: "按本聊天的词典,把全部总结的关键词索引逐段重建" })}</div>` +
    `<div id="bm25_rebuild_progress_container" class="gm-r2-progress" style="display:none"><div class="gm-r2-progress-line"><span>正在逐段重建关键词索引…</span><span id="bm25_progress_text">0 / 0</span></div><div class="gm-progress"><i id="bm25_progress_bar"></i></div></div>` +
    `<div id="bm25_slice_list_container" class="gm-r2-slices"></div>`;
  showModal(MODAL_SYNC, "关键词库同步状态", "fa-list-check", body, "", 820);
  await loadSyncList();
}

async function rebuildAllSlices(btnEl) {
  if (S.busy.has("syncAll")) return;
  const items = S.sync.list.slice();
  if (!items.length) {
    toast("info", "本聊天还没有总结,没什么可重建的");
    return;
  }
  const info = currentChatInfo();
  const ok = await confirm({
    title: "重建本聊天全部关键词索引?",
    items: [
      `按词典「${info.dictName || "没有词典"}」把本聊天 ${items.length} 段总结的关键词索引逐段重建`,
      "原文取自世界书里的总结,不需要向量库;不调模型",
      "每段直接覆盖旧索引;关键词库里不在世界书的旧段不动",
      "段数多时要等一会儿,别关网页",
    ],
    okText: "全部重建",
    danger: false,
  });
  if (!ok) return;
  S.busy.add("syncAll");
  setBtnBusy(btnEl, true);
  const chatAt = ctx().chatId;
  const $box = $("#bm25_rebuild_progress_container");
  $box.show();
  $("#bm25_progress_bar").css("width", "0%");
  $("#bm25_progress_text").text(`0 / ${items.length}`);
  let okCount = 0;
  let failCount = 0;
  let lastErr = "";
  let aborted = false;
  try {
    for (let i = 0; i < items.length; i++) {
      if (ctx().chatId !== chatAt) {
        aborted = true;
        break;
      }
      const it = items[i];
      try {
        if (await triggerBm25BuildSingle(it.unique_id, it.entryUid, it.batch_id, it.tags, true)) okCount++;
        else failCount++;
      } catch (e) {
        failCount++;
        lastErr = ajaxErrorText(e);
      }
      $("#bm25_progress_bar").css("width", `${Math.round(((i + 1) / items.length) * 100)}%`);
      $("#bm25_progress_text").text(`${i + 1} / ${items.length}`);
    }
    if (aborted) {
      toast("warning", "换了聊天,重建停在一半;回到这个聊天后可以再点一次");
    } else if (!failCount) {
      const gs = settings();
      migrateLegacyMapping(gs.dict_mapping, info.libName, info.rawKey);
      if (gs.dict_mapping[info.libName]) {
        gs.dict_mapping[info.libName].dirty = false;
        saveGlobal();
      }
      toast("success", `全部重建好了:${okCount} 段`);
    } else {
      toast("warning", `重建好 ${okCount} 段,${failCount} 段没建成(${lastErr || "后端没说原因"});「词典改过」的标记先留着`);
      reportIncident("bm25_rebuild", "逐段重建关键词索引有失败", lastErr || "", { ok: okCount, failed: failCount });
    }
  } finally {
    S.busy.delete("syncAll");
    setBtnBusy(btnEl, false);
    setTimeout(() => $box.hide(), 1500);
  }
  if (!aborted) {
    await loadSyncList();
    renderSearchedLibs();
  }
}

async function rebuildOneSlice(btnEl) {
  const rowEl = btnEl.closest(".slice-sync-row");
  if (!rowEl) return;
  const uid = rowEl.dataset.uid;
  const entryUid = Number.isFinite(Number(rowEl.dataset.entryuid)) ? Number(rowEl.dataset.entryuid) : rowEl.dataset.entryuid;
  const batchId = Number.isFinite(Number(rowEl.dataset.batchid)) ? Number(rowEl.dataset.batchid) : rowEl.dataset.batchid;
  let tags = [];
  try {
    tags = JSON.parse(rowEl.dataset.tags || "[]");
  } catch (e) {
    tags = [];
  }
  const item = S.sync.list.find((x) => String(x.unique_id) === String(uid));
  setBtnBusy(btnEl, true);
  try {
    const ok = await triggerBm25BuildSingle(item ? item.unique_id : uid, item ? item.entryUid : entryUid, item ? item.batch_id : batchId, item ? item.tags : tags);
    if (ok) {
      toast("success", `第 ${uid} 段的关键词索引建好了`);
      await loadSyncList();
    } else {
      toast("warning", `第 ${uid} 段没建成,可以再试一次`);
      setBtnBusy(btnEl, false);
    }
  } catch (e) {
    toast("error", `第 ${uid} 段没建成:${ajaxErrorText(e)}`);
    setBtnBusy(btnEl, false);
  }
}

// ======================= 弹窗:管理关键词库 =======================

function manageRowTags(name) {
  const s = settings();
  const cur = getCurrentBm25LibName();
  const m = s.dict_mapping?.[name];
  const tags = [name === cur ? tag("本聊天", "info") : tag("其他聊天", "old")];
  if (m?.dirty) tags.push(tag("词典改过,要重建", "warn"));
  else if (name === cur && S.stats?.unsynced) tags.push(tag(`待重建 ${S.stats.unsynced} 段`, "warn"));
  return tags.join("");
}

function manageBodyHtml(libs) {
  if (!libs.length) {
    return `<div class="gm-empty">服务器上还没有聊天关键词库(有总结建过关键词索引后才会出现)。知识库的库在「知识库」页管。</div>`;
  }
  const s = settings();
  const cardSet = getCharBm25Settings();
  // 勾选状态按卡B 里现在的列表(含没保存的 ×)来,字段按角色卡里存的
  const savedBound = new Map((cardSet?.libs || []).map((l) => [l.name, l]));
  const bound = new Map((S.libs.draft || cardSet?.libs || []).map((l) => [l.name, savedBound.get(l.name) || l]));
  const dicts = getDictionaryNames();
  const rows = libs
    .map((name) => {
      const m = s.dict_mapping?.[name];
      const value = m?.dict || bound.get(name)?.dict || cardSet?.bound_dict || "";
      const opts =
        `<option value=""${value ? "" : " selected"}>(没有词典)</option>` +
        dicts.map((d) => `<option value="${esc(d)}"${d === value ? " selected" : ""}>${esc(d)}</option>`).join("") +
        (value && !dicts.includes(value) ? `<option value="${esc(value)}" selected>${esc(value)}(已不在了)</option>` : "");
      return `<tr class="bm25-modal-row" data-libname="${esc(name)}">
        <td><div class="gm-r2-lib-name modal-lib-name" data-libname="${esc(name)}">${esc(name)}</div><div class="gm-r2-tags">${manageRowTags(name)}</div></td>
        <td><select class="gm-select modal-lib-dict-select">${opts}</select></td>
        <td class="gm-r2-center"><input type="checkbox" class="gm-check modal-lib-checkbox"${bound.has(name) ? " checked" : ""}${cardSet === null ? " disabled" : ""} title="加进「本卡关联的关键词库」列表(只影响显示)"></td>
        <td class="gm-r2-td-actions"><button type="button" class="gm-btn small btn-rebuild-modal-lib" title="按左边选的词典整库重建这个库"><i class="fa-solid fa-rotate-right"></i><span>重建</span></button><button type="button" class="gm-btn small danger btn-del-modal-lib" title="从服务器彻底删除这个关键词库"><i class="fa-solid fa-trash"></i></button></td>
      </tr>`;
    })
    .join("");
  return (
    callout(
      "改「用哪个词典」会马上记下,但要点这一行的「重建」才按新词典生效。「关联到本卡」只影响「本卡关联的关键词库」那份显示用的列表,不影响检索;改完点下面的「保存关联」写进角色卡。知识库的库在「知识库」页管。",
    ) +
    (cardSet === null ? callout("现在没选中角色卡(群聊或没打开聊天),「关联到本卡」用不了。", "warn") : "") +
    `<div class="gm-r2-table-wrap"><table class="gm-table gm-r2-manage"><thead><tr><th>关键词库</th><th>用哪个词典</th><th class="gm-r2-center">关联到本卡</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
  );
}

async function openManageModal() {
  if (S.busy.has("manage")) return;
  S.busy.add("manage");
  try {
    let all;
    try {
      all = await $.ajax({ url: "/api/plugins/grudge-rag/bm25/list", type: "GET", dataType: "json" });
    } catch (e) {
      toast("error", `读不到服务器上的关键词库清单:${ajaxErrorText(e)}`);
      return;
    }
    S.serverLibs = Array.isArray(all) ? all : [];
    const libs = filterChatLibNames(S.serverLibs);
    const footHtml =
      `<button type="button" class="gm-btn" data-gm-close title="已改的词典不会撤销">关闭</button>` +
      (libs.length ? btn({ id: "btn_modal_save_lib_bind", text: "保存关联", icon: "fa-id-card", kind: "primary", title: "把勾选的库写进角色卡" }) : "");
    showModal(MODAL_MANAGE, "管理关键词库", "fa-bars-progress", manageBodyHtml(libs), footHtml, 860);
  } finally {
    S.busy.delete("manage");
  }
}

function onManageDictChange(selectEl) {
  const rowEl = selectEl.closest(".bm25-modal-row");
  if (!rowEl) return;
  const lib = rowEl.dataset.libname;
  const next = selectEl.value;
  const gs = settings();
  const old = gs.dict_mapping[lib]?.dict;
  if (old === next) return;
  if (!next) {
    // 选回「没有词典」:去掉这个库的映射(之后按本卡默认词典算)
    delete gs.dict_mapping[lib];
  } else {
    gs.dict_mapping[lib] = { ...(gs.dict_mapping[lib] || {}), dict: next, dirty: true };
  }
  saveGlobal();
  const tagsEl = rowEl.querySelector(".gm-r2-tags");
  if (tagsEl) tagsEl.innerHTML = manageRowTags(lib);
  renderSearchedLibs();
  renderBoundLibs();
  renderSyncState();
  updateDictInUse();
  toast("info", next ? `「${lib}」改用词典「${next}」,点这一行的「重建」后生效` : `「${lib}」不再专门指定词典`);
}

async function onManageRebuild(btnEl) {
  const rowEl = btnEl.closest(".bm25-modal-row");
  if (!rowEl) return;
  const lib = rowEl.dataset.libname;
  const dict = rowEl.querySelector(".modal-lib-dict-select")?.value || "";
  if (!dict) {
    toast("warning", "先给这个库选一个词典");
    return;
  }
  const ok = await confirm({
    title: "按词典重建这个关键词库?",
    items: [
      `库:${lib}`,
      `按词典「${dict}」整库重建关键词索引,不调模型`,
      "原文取自同名向量库;向量库里没有的段,从旧关键词库里保留,不会丢",
      "直接覆盖旧索引,不先删;建不成时旧索引还在",
    ],
    okText: "重建",
    danger: false,
  });
  if (!ok) return;
  setBtnBusy(btnEl, true);
  try {
    const res = await rebuildChatLibrary(lib, dict);
    if (!res?.success) throw new Error(res?.message || "后端没说原因");
    toast(
      "success",
      `「${lib}」重建好了:共 ${res.count ?? 0} 段${res.keptFromOld ? `(其中 ${res.keptFromOld} 段向量库里没有,从旧关键词库保留)` : ""}`,
    );
    const tagsEl = rowEl.querySelector(".gm-r2-tags");
    if (lib === getCurrentBm25LibName()) await refreshChatParts();
    if (tagsEl) tagsEl.innerHTML = manageRowTags(lib);
    renderSearchedLibs();
    renderBoundLibs();
    renderSyncState();
  } catch (e) {
    const why = ajaxErrorText(e);
    toast("error", `「${lib}」没重建成:${why}`);
    reportIncident("bm25_rebuild", "整库重建关键词库失败", why, { lib, dict });
  } finally {
    setBtnBusy(btnEl, false);
  }
}

async function onManageDelete(btnEl) {
  const rowEl = btnEl.closest(".bm25-modal-row");
  if (!rowEl) return;
  const lib = rowEl.dataset.libname;
  const cardSet = getCharBm25Settings();
  const isBound = !!cardSet?.libs?.some((l) => l.name === lib);
  const isCur = lib === getCurrentBm25LibName();
  const items = [
    `库:${lib}`,
    "从服务器永久删除这个关键词库文件,不能恢复(想留底先「导出」)",
    "同名的向量库不受影响;以后可以按词典从向量库重新建关键词库",
  ];
  if (isCur) items.push("这是本聊天的库:删掉后本聊天的总结都会显示「待重建」");
  if (isBound) items.push("本卡关联列表里也会去掉它(写进角色卡)");
  const ok = await confirm({ title: "彻底删除这个关键词库?", items, okText: "删除" });
  if (!ok) return;
  setBtnBusy(btnEl, true);
  try {
    const res = await $.ajax({
      url: "/api/plugins/grudge-rag/bm25/delete_single",
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({ libName: lib }),
      dataType: "json",
    });
    if (!res?.success) throw new Error(res?.message || "后端没说原因");
    rowEl.remove();
    if (Array.isArray(S.serverLibs)) S.serverLibs = S.serverLibs.filter((n) => n !== lib);
    toast("success", `关键词库「${lib}」已删除`);
    if (isCur) {
      try {
        await markAllBm25Unsynced();
      } catch (e) {
        console.warn("[记恶 关键词检索] 删库后改同步标记失败:", e);
      }
    }
    if (isBound) {
      const next = mergeBoundLibs(cardSet.libs, cardSet.libs.filter((l) => l.name !== lib));
      if (await saveCharBm25Settings({ libs: next })) {
        if (S.libs.draft) S.libs.draft = S.libs.draft.filter((l) => l.name !== lib);
      }
    }
    await refreshChatParts();
  } catch (e) {
    const why = ajaxErrorText(e);
    toast("error", `没删成:${why}`);
    setBtnBusy(btnEl, false);
  }
}

async function onManageSaveBind(btnEl) {
  const modalEl = document.getElementById(MODAL_MANAGE);
  if (!modalEl) return;
  const cardSet = getCharBm25Settings();
  if (cardSet === null) {
    toast("warning", "现在没选中角色卡,关联存不了");
    return;
  }
  const entries = [];
  modalEl.querySelectorAll(".bm25-modal-row").forEach((rowEl) => {
    if (!rowEl.querySelector(".modal-lib-checkbox")?.checked) return;
    entries.push({ name: rowEl.dataset.libname, dict: rowEl.querySelector(".modal-lib-dict-select")?.value || "" });
  });
  // 只写本卡的关联列表,不碰各库「词典改过」的标记(旧版会把它清掉,黄灯变绿而索引没重建,毛病 19)
  const next = mergeBoundLibs(cardSet.libs || [], entries);
  setBtnBusy(btnEl, true);
  const ok = await saveCharBm25Settings({ libs: next });
  setBtnBusy(btnEl, false);
  if (!ok) return;
  S.libs.draft = clone(next);
  setScopeDirty("libs", false);
  closeModal(MODAL_MANAGE);
  renderBoundLibs();
  toast("success", `本卡关联的关键词库已写进角色卡(${next.length} 个)`);
}

// ======================= 本卡关联(卡B) =======================

async function saveBoundLibs(btnEl) {
  const cardSet = getCharBm25Settings();
  if (cardSet === null) {
    toast("warning", "现在没选中角色卡,关联存不了");
    return;
  }
  // 按名字保留每个库原来记的词典等字段(旧版只留库名和状态,毛病 20)
  const next = mergeBoundLibs(cardSet.libs || [], S.libs.draft || []);
  setBtnBusy(btnEl, true);
  const ok = await saveCharBm25Settings({ libs: next });
  setBtnBusy(btnEl, false);
  if (!ok) return;
  S.libs.draft = clone(next);
  setScopeDirty("libs", false);
  renderBoundLibs();
  toast("success", "本卡关联的关键词库已写进角色卡");
}

// ======================= 导入导出 =======================

async function openExportLibs() {
  let all;
  try {
    all = await $.ajax({ url: "/api/plugins/grudge-rag/bm25/list", type: "GET", dataType: "json" });
  } catch (e) {
    toast("error", `读不到服务器上的关键词库清单:${ajaxErrorText(e)}`);
    return;
  }
  if (!Array.isArray(all) || !all.length) {
    toast("warning", "服务器上还没有关键词库可以导出");
    return;
  }
  const rows = all
    .map(
      (name) =>
        `<label class="gm-list-row gm-r2-pick"><input type="checkbox" class="gm-check export-lib-cb" value="${esc(name)}"><span class="gm-grow gm-r2-lib-name">${esc(name)}</span>${name.startsWith("kb_") ? tag("知识库", "info") : ""}</label>`,
    )
    .join("");
  showModal(
    MODAL_EXPORT_LIBS,
    "选择要导出的关键词库",
    "fa-file-export",
    `<div class="gm-sec-desc">勾选要备份的库,每个库下载一个文件(浏览器问能不能下载多个文件时点允许)。</div><div class="gm-list">${rows}</div>`,
    `<button type="button" class="gm-btn" data-gm-close>取消</button>${btn({ id: "btn_confirm_export_libs", text: "导出所选", icon: "fa-download", kind: "primary" })}`,
    560,
  );
}

async function confirmExportLibs(btnEl) {
  const selected = [...document.querySelectorAll(`#${MODAL_EXPORT_LIBS} .export-lib-cb:checked`)].map((x) => x.value);
  if (!selected.length) {
    toast("warning", "至少勾选一个库");
    return;
  }
  setBtnBusy(btnEl, true);
  let okCount = 0;
  for (const libName of selected) {
    try {
      const res = await $.ajax({
        url: "/api/plugins/grudge-rag/bm25/export_single",
        type: "POST",
        contentType: "application/json",
        data: JSON.stringify({ libName }),
        dataType: "json",
      });
      if (!res?.success) throw new Error(res?.message || "后端没说原因");
      downloadJson({ type: "grudge_bm25_index", version: 1, name: libName, raw: res.data }, `bm25_index_${safeFileName(libName)}.json`);
      okCount++;
    } catch (e) {
      toast("error", `「${libName}」没导出成:${ajaxErrorText(e)}`);
    }
  }
  setBtnBusy(btnEl, false);
  closeModal(MODAL_EXPORT_LIBS);
  if (okCount) toast("success", `开始下载 ${okCount} 个关键词库的备份`);
}

async function importLibs() {
  const files = await pickFiles(".json");
  if (!files.length) return;
  toast("info", "正在上传导入,请稍候…");
  let existing = [];
  try {
    existing = (await $.ajax({ url: "/api/plugins/grudge-rag/bm25/list", type: "GET", dataType: "json" })) || [];
  } catch (e) {
    existing = [];
  }
  let okCount = 0;
  const renamed = [];
  for (const file of files) {
    let json;
    try {
      json = JSON.parse(await file.text());
    } catch (e) {
      toast("error", `「${file.name}」读不出来,文件可能坏了`);
      continue;
    }
    // 改名前导出的备份签名前缀不同,按 _bm25_index 结尾认(代码里不写旧名)
    if (!json || typeof json.type !== "string" || !json.type.endsWith("_bm25_index") || !json.name || !json.raw) {
      toast("warning", `「${file.name}」不是记恶的关键词库备份,跳过`);
      continue;
    }
    const target = uniqueLibName(json.name, existing);
    try {
      const res = await $.ajax({
        url: "/api/plugins/grudge-rag/bm25/import_single",
        type: "POST",
        contentType: "application/json",
        data: JSON.stringify({ libName: target, data: json.raw }),
        dataType: "json",
      });
      if (!res?.success) throw new Error(res?.message || "后端没说原因");
      existing.push(target);
      okCount++;
      if (target !== json.name) renamed.push(`${json.name} → ${target}`);
    } catch (e) {
      toast("error", `「${file.name}」没导入成:${ajaxErrorText(e)}`);
    }
  }
  if (okCount) {
    toast(
      "success",
      `导入了 ${okCount} 个关键词库${renamed.length ? `(重名改了名:${renamed.join("、")})` : ""}。只导入,没有关联;检索时要不要查它,跟着向量库的关联走`,
    );
    refreshChatParts();
  }
}

function openExportDicts() {
  const names = getDictionaryNames();
  if (!names.length) {
    toast("warning", "还没有词典可以导出");
    return;
  }
  const rows = names
    .map(
      (name) =>
        `<label class="gm-list-row gm-r2-pick"><input type="checkbox" class="gm-check export-dict-cb" value="${esc(name)}"><span class="gm-grow">${esc(name)}</span><span class="gm-unit">${(getDictionaryWords(name) || []).length} 条</span></label>`,
    )
    .join("");
  showModal(
    MODAL_EXPORT_DICTS,
    "选择要导出的词典",
    "fa-file-export",
    `<div class="gm-sec-desc">勾选要备份的词典,每个词典下载一个文件。导出的是已保存的词条,编辑器里还没保存的改动不在里面。</div><div class="gm-list">${rows}</div>`,
    `<button type="button" class="gm-btn" data-gm-close>取消</button>${btn({ id: "btn_confirm_export_dicts", text: "导出所选", icon: "fa-download", kind: "primary" })}`,
    520,
  );
}

function confirmExportDicts() {
  const selected = [...document.querySelectorAll(`#${MODAL_EXPORT_DICTS} .export-dict-cb:checked`)].map((x) => x.value);
  if (!selected.length) {
    toast("warning", "至少勾选一个词典");
    return;
  }
  for (const name of selected) {
    downloadJson(
      { type: "grudge_bm25_dictionary", version: 1, name, data: { words: getDictionaryWords(name) || [] } },
      `grudge_dict_${safeFileName(name)}.json`,
      true,
    );
  }
  closeModal(MODAL_EXPORT_DICTS);
  toast("success", `开始下载 ${selected.length} 个词典的备份`);
}

async function importDicts() {
  const files = await pickFiles(".json");
  if (!files.length) return;
  let last = "";
  const done = [];
  for (const file of files) {
    let json;
    try {
      json = JSON.parse(await file.text());
    } catch (e) {
      toast("error", `「${file.name}」读不出来,文件可能坏了`);
      continue;
    }
    // 改名前导出的备份签名前缀不同,按 _bm25_dictionary 结尾认(代码里不写旧名)
    if (!json || typeof json.type !== "string" || !json.type.endsWith("_bm25_dictionary") || !json.name || !json.data) {
      toast("warning", `「${file.name}」不是记恶的词典备份,跳过`);
      continue;
    }
    const target = uniqueDictName(json.name, getDictionaryNames());
    const r = createDictionary(target, Array.isArray(json.data.words) ? json.data.words : []);
    if (!r.ok) {
      toast("warning", `「${file.name}」没导入成:${r.message}`);
      continue;
    }
    last = r.name;
    done.push(target !== json.name ? `${json.name} → ${target}` : target);
  }
  if (!done.length) return;
  renderDictSelect();
  if (!S.dict.dirty && last) {
    settings().current_dict = last;
    saveGlobal();
    loadEditorDict(last);
  }
  toast("success", `导入了 ${done.length} 个词典:${done.join("、")}${S.dict.dirty ? "(你这里还有没保存的改动,所以没切过去)" : ""}`);
}

// ======================= 词典操作 =======================

async function confirmDropDictDraft() {
  if (!S.dict.dirty) return true;
  return confirm({
    title: "放弃没保存的词条改动?",
    items: [`「${S.dict.name}」还有没保存的词条改动,继续的话这些改动会丢掉`, "想留着就点「取消」,先点「仅保存」"],
    okText: "不保存,继续",
  });
}

async function onDictSelectChange(selectEl) {
  const next = selectEl.value;
  if (next === S.dict.name) return;
  if (!(await confirmDropDictDraft())) {
    selectEl.value = S.dict.name;
    return;
  }
  settings().current_dict = next;
  saveGlobal();
  loadEditorDict(next);
}

// 新建词典:编辑器切到一个空草稿(旧版不清草稿,会把上一个词典的词条带进新词典,毛病 21)
async function newDictionary() {
  if (!(await confirmDropDictDraft())) return false;
  const name = await prompt({ title: "新建词典", text: "给新词典起个名字(不能和已有的重名)。", placeholder: "例如:魔法世界专属词典", okText: "新建" });
  if (name === null || name === undefined) return false;
  const r = createDictionary(name, []);
  if (!r.ok) {
    toast("warning", r.message);
    return false;
  }
  settings().current_dict = r.name;
  saveGlobal();
  loadEditorDict(r.name);
  toast("success", `已新建空词典「${r.name}」,现在编辑的就是它`);
  return true;
}

// 删除词典:引用它的库、知识库、角色卡一起改用剩下的词典(旧版不清理,那些库之后按空词典检索,毛病 22)
async function deleteDictionary() {
  const name = S.dict.name;
  if (!name) return false;
  const c = ctx();
  const plan = planDictionaryDelete({
    bm25: settings(),
    kb: c.extensionSettings?.grudge_memory_system?.kb,
    characters: c.characters,
    dictName: name,
  });
  if (!plan.replacement) {
    toast("warning", "至少要留一个词典,最后一个删不了");
    return false;
  }
  const items = [`永久删掉词典「${name}」和它的 ${plan.wordCount} 个词条,不能恢复(想留底先点「导出」)`];
  if (plan.chatLibs.length) items.push(`${plan.chatLibs.length} 个聊天关键词库在用它:改用词典「${plan.replacement}」,并标记「词典改过,要重建」`);
  if (plan.kbLibs.length) items.push(`${plan.kbLibs.length} 个知识库在用它:改用词典「${plan.replacement}」,在「知识库」页会提示要重建`);
  if (plan.cards.length) {
    const names = plan.cards.slice(0, 5).map((x) => x.name).join("、") + (plan.cards.length > 5 ? " 等" : "");
    items.push(`${plan.cards.length} 张角色卡(${names})把它当默认词典:改成「${plan.replacement}」(写进这些角色卡)`);
  }
  if (S.dict.dirty) items.push("编辑器里没保存的词条改动也一起丢掉");
  const ok = await confirm({ title: `删除词典「${name}」?`, items, okText: "删除" });
  if (!ok) return false;
  const res = await deleteDictionaryEverywhere(name, plan.replacement);
  if (!res.ok) {
    toast("error", "没删成:这个词典或用来替换的词典已经找不到了");
    return false;
  }
  if (res.cardErrors?.length) {
    toast("warning", `词典「${name}」已删除,但 ${res.cardErrors.length} 张角色卡的默认词典没改成:${res.cardErrors[0].error}`);
    reportIncident("bm25_card", "删除词典后改角色卡默认词典失败", res.cardErrors.map((x) => `${x.name}:${x.error}`).join("\n"));
  } else {
    toast("success", `词典「${name}」已删除${res.chatLibs.length || res.kbLibs.length ? `;用到它的库改用「${plan.replacement}」,已标记要重建` : ""}`);
  }
  settings().current_dict = plan.replacement;
  saveGlobal();
  loadEditorDict(plan.replacement);
  renderSearchedLibs();
  renderBoundLibs();
  renderSyncState();
  refreshKbList();
  return true;
}

// 保存前:总结在你编辑期间往这个词典里并了新词的话,把它们并进草稿,别被覆盖掉
function mergeAutoWordsIntoDraft(words) {
  const saved = normalizeDictWords(getDictionaryWords(S.dict.name) || []);
  return mergeAutoCapturedWords(S.dict.base, saved, words);
}

function afterDictSaved(name, res, { dropped = 0, bind = false } = {}) {
  S.dict.draft = getDictionaryWords(name) || [];
  S.dict.base = normalizeDictWords(S.dict.draft);
  setScopeDirty("dict", false);
  renderDictSelect();
  renderWords();
  updateDictInUse();
  const extra = [];
  let warn = false;
  if (res.reason === "auto_build_off" && (res.isContentChanged || res.isDictSwitched)) {
    extra.push("自动建关键词索引关着:用到它的关键词库只标记了「待重建」");
  } else {
    if (res.fullResult && res.fullResult.success !== true) {
      warn = true;
      extra.push(`本聊天的关键词库没重建成(${res.fullResult.error || res.fullResult.message || "后端没说原因"}),已标记「待重建」`);
      reportIncident("bm25_rebuild", "换词典后整库重建本聊天关键词库失败", String(res.fullResult.error || res.fullResult.message || ""), { dict: name });
    }
    if (res.targetedResult && res.targetedResult.success !== true) {
      warn = true;
      extra.push("有的关键词库没按新词条重建成,已标记「待重建」");
      reportIncident("bm25_rebuild", "词典改动后按差异重建失败", String(res.targetedResult.error || ""), { dict: name });
    }
  }
  if (res.kbDirtyLibs?.length) extra.push(`知识库里有 ${res.kbDirtyLibs.length} 个库也用这个词典,已标记「词典改过」,到「知识库」页重建`);
  if (bind && res.cardError === "no_character") extra.push("现在没选中角色卡,本卡的默认词典没改");
  else if (bind && res.cardError) {
    warn = true;
    extra.push(`没写进角色卡(本卡的默认词典没改):${res.cardError}`);
    reportIncident("bm25_card", "保存词典时写角色卡失败", res.cardError);
  }
  if (dropped) {
    warn = true;
    extra.push(`${dropped} 行没填「记成哪个词」,没保存`);
  }
  if (res.reason === "no_change" && !bind && !extra.length) {
    toast("info", `词典「${name}」没有变化`);
  } else {
    const head = bind ? `词典「${name}」已保存,并用于本聊天` : `词典「${name}」已保存`;
    toast(warn ? "warning" : "success", [head, ...extra].join(";"));
  }
  renderSearchedLibs();
  renderBoundLibs();
  renderSyncState();
  if (isPageVisible(PAGE)) refreshChatParts();
  refreshKbList();
  try {
    document.dispatchEvent(new CustomEvent("grudge:bm25_dict_saved", { detail: { dictName: name } }));
  } catch (e) {
    /* 通知失败不影响 */
  }
}

async function saveDictOnly(btnEl) {
  const name = S.dict.name;
  if (!name) {
    toast("warning", "先新建或选一个词典");
    return false;
  }
  if (S.busy.has("dict")) return false;
  const { words, dropped } = collectDraftWords();
  S.busy.add("dict");
  setBtnBusy(btnEl, true);
  try {
    const res = await saveDictionaryAndRebuild(name, mergeAutoWordsIntoDraft(words), false);
    afterDictSaved(name, res, { dropped, bind: false });
    return true;
  } catch (e) {
    const why = e?.message || String(e);
    toast("error", `词典没保存成:${why}`);
    reportIncident("bm25_rebuild", "保存词典出错", why);
    return false;
  } finally {
    S.busy.delete("dict");
    setBtnBusy(btnEl, false);
  }
}

async function saveDictAndUse(btnEl) {
  const name = S.dict.name;
  if (!name) {
    toast("warning", "先新建或选一个词典");
    return false;
  }
  const c = ctx();
  if (!c.chatId) {
    toast("warning", "先打开一个聊天");
    return false;
  }
  if (S.busy.has("dict")) return false;
  const info = currentChatInfo();
  const s = settings();
  const switched = info.mapping?.dict !== name;
  const kbUsing = Object.values(c.extensionSettings?.grudge_memory_system?.kb?.dict_mapping || {}).filter(
    (m) => (m && typeof m === "object" ? m.dict : m) === name,
  ).length;
  const from = info.mapping?.dict ? `「${info.mapping.dict}」` : "没专门指定词典";
  const items = [`词典「${name}」的词条存进词典库(所有用它的库都按新词条算)`];
  if (charIdOrNull() !== null) items.push(`本卡的默认词典改成「${name}」(写进角色卡;这张卡以后新开的聊天默认用它)`);
  else items.push("现在没选中角色卡:只保存词典、改本聊天的库,不写角色卡");
  if (switched) {
    if (s.auto_build === false)
      items.push(`本聊天的关键词库从${from}改用「${name}」;自动建关键词索引关着,只标记「待重建」,要到「关键词库状态」里手动重建`);
    else
      items.push(`本聊天的关键词库从${from}改用「${name}」,并按它整库重建:不调模型;原文取自同名向量库,向量库里没有的段从旧关键词库里保留;直接覆盖旧索引,不先删,建不成时旧索引还在`);
  } else {
    items.push(`本聊天的关键词库本来就用「${name}」:只重建受这次改动影响的段`);
  }
  if (kbUsing) items.push(`${kbUsing} 个知识库也用这个词典:词条有改动时标记「词典改过」,到「知识库」页重建`);
  const ok = await confirm({ title: "保存词典并用于本聊天?", items, okText: "保存并使用", danger: false });
  if (!ok) return false;
  const { words, dropped } = collectDraftWords();
  S.busy.add("dict");
  setBtnBusy(btnEl, true);
  try {
    const res = await saveDictionaryAndRebuild(name, mergeAutoWordsIntoDraft(words), true);
    afterDictSaved(name, res, { dropped, bind: true });
    return true;
  } catch (e) {
    const why = e?.message || String(e);
    toast("error", `词典没保存成:${why}`);
    reportIncident("bm25_rebuild", "保存并使用词典出错", why);
    return false;
  } finally {
    S.busy.delete("dict");
    setBtnBusy(btnEl, false);
  }
}

// 总结往词典里自动并了新词、或别处新建/删除了词典
function onDictChangedElsewhere(e) {
  const d = e?.detail || {};
  renderDictSelect();
  if (d.deleted && d.dictName === S.dict.name) {
    loadEditorDict(d.replacement || defaultEditorDict());
  } else if (d.auto && d.dictName === S.dict.name && !S.dict.dirty) {
    const page = S.dict.page;
    loadEditorDict(S.dict.name);
    S.dict.page = page;
    renderWords();
  } else if (!S.dict.name && getDictionaryNames().length) {
    loadEditorDict(defaultEditorDict());
  }
  updateDictInUse();
}

// ======================= 弹窗:最近一次检索 =======================

const UI_STOP_WORDS = new Set(["放", "回", "问", "手", "耳", "后", "还", "去", "来", "像", "般", "为", "内"]);
function filterTerms(terms) {
  return (terms || [])
    .map((t) => String(t).trim())
    .filter((t) => t && !(t.length === 1 && /[a-zA-Z0-9]/.test(t)) && /[一-龥a-zA-Z]/.test(t) && !UI_STOP_WORDS.has(t))
    .join("、");
}

function hitHtml(it, i) {
  const isIntent = it._is_intent === true;
  const id = it.index ?? it.id ?? "?";
  const src = it.source || it.dbId || it.collectionId || it._source_collection || "";
  const score = isIntent ? "按时间先后直接取" : typeof it.score === "number" ? `得分 ${it.score.toFixed(3)}` : `得分 ${it.score ?? "—"}`;
  const terms = filterTerms(it.match && typeof it.match === "object" ? Object.keys(it.match) : Array.isArray(it.terms) ? it.terms : []);
  return `<div class="gm-r2-hit${isIntent ? " is-intent" : ""}">
    <div class="gm-r2-hit-meta"><span class="gm-r2-hit-rank">#${i + 1}</span>${isIntent ? `<span class="gm-tag info" title="你的发言里问到了某人某物的第一次或最近一次,这一段是按时间先后直接取来的,不按得分排">问到第一次/最近一次</span>` : ""}<span class="gm-r2-hit-score">${esc(score)}</span><span>第 ${esc(id)} 段</span>${src ? `<span class="gm-r2-hit-src" title="来自哪个库">${esc(src)}</span>` : ""}</div>
    ${terms ? `<div class="gm-r2-hit-terms">命中的词:${esc(terms)}</div>` : ""}
    <div class="gm-r2-hit-text">${esc(it.text || "")}</div>
  </div>`;
}

/** 「最近一次检索 · 按关键词」的内容(记忆检索页想把向量和关键词合进一个分页签弹窗时,直接拿这段 HTML) */
export function bm25LastSearchHtml() {
  const payload = getLastRetrievalPayload();
  if (!payload || payload === S.payloadAtSwitch) {
    return `<div class="gm-empty">本聊天还没有检索记录:先正常生成一轮(记忆检索开着时),再来看。</div>`;
  }
  const results = (payload.bm25_chat_results || []).slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
  const q = String(payload.bm25Query || payload.query || "");
  const total = results.reduce((n, it) => n + String(it.text || "").length, 0);
  return (
    readout([
      { k: "检索词", v: esc(q.length), small: "字" },
      { k: "找到", v: esc(results.length), small: "段" },
      { k: "这些段一共", v: esc(total), small: "字" },
    ]) +
    `<div class="gm-sec-title">检索词</div><div class="gm-pre">${esc(q || "(没有记录)")}</div>` +
    `<div class="gm-sec-desc">思考引擎开着时,末尾重复两遍的那行是它这一轮想出的关键词。</div>` +
    `<div class="gm-sec-title">找到的聊天记忆</div>` +
    (results.length
      ? results.map(hitHtml).join("")
      : `<div class="gm-empty">这一轮按关键词没找到聊天记忆。常见原因:词典里有词,但检索词里一个词典里的词都没出现;按关键词找关着;本聊天的关键词库还没建。</div>`)
  );
}

function openLogModal() {
  showModal(MODAL_LOG, "最近一次检索 · 按关键词", "fa-magnifying-glass-chart", bm25LastSearchHtml(), "", 820);
}

// ======================= 弹窗:预览检索词 =======================

function previewHtml(r, msgCount) {
  const st = r.settings;
  const notes = [
    st.isReuse ? "清洗:沿用按意思找的那套" : `清洗:关键词检索词专用规则 ${st.regexCount} 条`,
    st.skipZero ? "开场白:不算进检索词" : "开场白:算进检索词",
    st.excludeUser ? "你的发言:不算进检索词" : st.skipUser ? "你的发言:算进,但不清洗" : "你的发言:算进,也清洗",
  ];
  let think = false;
  try {
    think = getThinkSettings()?.enabled !== false;
  } catch (e) {
    think = false;
  }
  let html = `<div class="gm-btns gm-r2-notes">${notes.map((t) => `<span class="gm-tag">${esc(t)}</span>`).join("")}</div>`;
  if (!msgCount) html += callout("没有打开聊天,或者聊天还是空的;下面只有固定文字条目。", "warn");
  for (const item of r.items) {
    if (item.kind === "floors") {
      const rows = item.floors.length
        ? item.floors
            .map(
              (f) =>
                `<div class="gm-r2-floor"><div class="gm-r2-floor-meta">第 ${esc(f.id)} 楼 · ${f.isUser ? "你" : "AI"}${f.cleaned ? "" : " · 没清洗"}${f.text ? "" : " · 清洗后是空的,不放进检索词"}</div>${f.text ? `<div class="gm-r2-floor-text">${esc(f.text)}</div>` : ""}</div>`,
            )
            .join("")
        : `<div class="gm-empty">一楼都没取到(可能都被排除或清洗光了)</div>`;
      html += `<details class="gm-more" open><summary><span class="gm-more-title">最近几楼的文字</span> <span class="gm-more-hint">要取 ${item.count} 楼,实际取到 ${item.floors.length} 楼</span></summary><div class="gm-more-body">${rows}</div></details>`;
    } else {
      html += `<details class="gm-more"><summary><span class="gm-more-title">${esc(item.title || "未命名条目")}</span> <span class="gm-more-hint">固定文字 · ${esc(ROLE_TEXT[item.role] || "系统")}</span></summary><div class="gm-more-body">${item.text ? `<div class="gm-pre">${esc(item.text)}</div>` : `<div class="gm-empty">空的,不放进检索词</div>`}</div></details>`;
    }
  }
  html += `<div class="gm-sec-title">拼好的检索词(共 ${r.text.length} 字)</div><div class="gm-pre">${esc(r.text || "(空的:这一轮不会按关键词找)")}</div>`;
  html += `<div class="gm-sec-desc">真正生成时,你刚发的那条也会算进去。${think ? "思考引擎开着:实际检索时末尾还会加上它这一轮想出的关键词(重复一遍加权),这里预览不到。" : ""}</div>`;
  return html;
}

function openPreview() {
  let allMsgs = [];
  try {
    if (ctx().chatId && window.TavernHelper?.getChatMessages) {
      allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", { include_swipes: false }) || [];
    }
  } catch (e) {
    allMsgs = [];
  }
  let rag = {};
  try {
    rag = getEffectiveSettings() || {};
  } catch (e) {
    rag = {};
  }
  const r = buildBm25Query(allMsgs, previewContentSettings(), rag);
  showModal(MODAL_PREVIEW, "预览:按关键词找的检索词", "fa-eye", previewHtml(r, allMsgs.length), "", 820);
}

// ======================= 打开「自动建关键词索引」时补建 =======================

async function offerCatchUp() {
  const dirtyLibs = listDirtyChatLibs(settings().dict_mapping);
  let unsynced = 0;
  if (ctx().chatId) {
    try {
      unsynced = (await getBm25SyncStats()).unsynced || 0;
    } catch (e) {
      unsynced = 0;
    }
  }
  if (!dirtyLibs.length && !unsynced) return;
  const items = [];
  if (dirtyLibs.length)
    items.push(
      `${dirtyLibs.length} 个聊天关键词库的词典改过,按各自的词典整库重建:不调模型;原文取自同名向量库,向量库里没有的段从旧关键词库里保留;直接覆盖,建不成时旧索引还在`,
    );
  if (unsynced) items.push(`本聊天 ${unsynced} 段总结还没建关键词索引,逐段补建`);
  items.push("点「以后再说」就不补:以后有新总结、改词典时会自动建,这些旧的可以到「关键词库状态」里手动建");
  const ok = await confirm({ title: "现在把没建好的关键词索引补上?", items, okText: "现在补建", cancelText: "以后再说", danger: false });
  if (!ok) return;
  runCatchUp(dirtyLibs);
}

async function runCatchUp(dirtyLibs) {
  if (S.busy.has("catchup")) return;
  S.busy.add("catchup");
  const chatAt = ctx().chatId;
  let libOk = 0;
  let libFail = 0;
  let sliceOk = 0;
  let sliceFail = 0;
  let lastErr = "";
  try {
    for (const { name, dict } of dirtyLibs) {
      try {
        const res = await rebuildChatLibrary(name, dict);
        if (res?.success) libOk++;
        else {
          libFail++;
          lastErr = res?.message || lastErr;
        }
      } catch (e) {
        libFail++;
        lastErr = ajaxErrorText(e);
      }
    }
    if (chatAt && ctx().chatId === chatAt) {
      const data = await getBm25SyncList();
      for (const it of (data.list || []).filter((x) => !x.is_bm25_synced)) {
        if (ctx().chatId !== chatAt) break;
        try {
          if (await triggerBm25BuildSingle(it.unique_id, it.entryUid, it.batch_id, it.tags, true)) sliceOk++;
          else sliceFail++;
        } catch (e) {
          sliceFail++;
          lastErr = ajaxErrorText(e);
        }
      }
    }
    const parts = [];
    if (libOk || libFail) parts.push(`重建了 ${libOk} 个关键词库${libFail ? `,${libFail} 个没成` : ""}`);
    if (sliceOk || sliceFail) parts.push(`补建了 ${sliceOk} 段${sliceFail ? `,${sliceFail} 段没成` : ""}`);
    if (libFail || sliceFail) {
      toast("warning", `${parts.join(";")}(${lastErr || "后端没说原因"})`);
      reportIncident("bm25_rebuild", "打开自动建关键词索引后补建有失败", lastErr || "", { libOk, libFail, sliceOk, sliceFail });
    } else if (parts.length) {
      toast("success", parts.join(";"));
    }
  } catch (e) {
    const why = ajaxErrorText(e);
    toast("error", `补建出错:${why}`);
    reportIncident("bm25_rebuild", "打开自动建关键词索引后补建出错", why);
  } finally {
    S.busy.delete("catchup");
    if (isPageVisible(PAGE)) refreshChatParts();
  }
}

// ======================= 事件 =======================

function wordAt(el) {
  const rowEl = el.closest("[data-abs-idx]");
  if (!rowEl) return { idx: -1, w: null };
  const idx = Number(rowEl.dataset.absIdx);
  return { idx, w: S.dict.draft[idx] || null };
}

function promptAt(el) {
  const rowEl = el.closest(".gm-r2-prompt-row");
  if (!rowEl) return { idx: -1, it: null };
  const idx = Number(rowEl.dataset.idx);
  return { idx, it: ensureQueryDraft().prompt_items[idx] || null };
}

function saveWordRow(el) {
  const { w } = wordAt(el);
  if (!w) return;
  const index = String(w._pi ?? w.index ?? "").trim();
  if (!index) {
    toast("warning", "「记成哪个词」不能空着");
    return;
  }
  w.trigger = splitTriggers(w._pt ?? w.trigger).join(", ");
  w.index = index;
  delete w._isEditing;
  delete w._isNew;
  delete w._pt;
  delete w._pi;
  renderWords();
  setScopeDirty("dict", true);
}

function cancelWordRow(el) {
  const { idx, w } = wordAt(el);
  if (!w) return;
  if (w._isNew && !String(w._pi ?? "").trim() && !String(w._pt ?? "").trim()) S.dict.draft.splice(idx, 1);
  else {
    delete w._isEditing;
    delete w._pt;
    delete w._pi;
    delete w._isNew;
  }
  renderWords();
}

function savePromptRow(el) {
  const { it } = promptAt(el);
  if (!it) return;
  const title = String(it._pt ?? it.title ?? "").trim();
  if (!title) {
    toast("warning", "条目名称不能空着");
    return;
  }
  it.role = it._pr ?? it.role ?? "system";
  it.title = title;
  it.content = it._pc ?? it.content ?? "";
  delete it._isEditing;
  delete it._isNew;
  delete it._pr;
  delete it._pt;
  delete it._pc;
  renderPromptList();
  setScopeDirty("query", true);
}

function cancelPromptRow(el) {
  const { idx, it } = promptAt(el);
  if (!it) return;
  if (it._isNew && !String(it._pc ?? "").trim()) ensureQueryDraft().prompt_items.splice(idx, 1);
  else {
    delete it._isEditing;
    delete it._isNew;
    delete it._pr;
    delete it._pt;
    delete it._pc;
  }
  renderPromptList();
}

function bindOnce() {
  if (S.bound) return;
  S.bound = true;
  const $d = $(document);

  // ---- 卡A:两个开关,改了就生效 ----
  $d.on("change.gmR2", "#bm25_master_switch", function () {
    const on = !!this.checked;
    settings().bm25_enabled = on;
    saveGlobal();
    toast("info", on ? "按关键词找已打开" : "按关键词找已关掉:聊天记忆不再按关键词找(知识库照常)");
    renderSearchedLibs();
  });
  $d.on("change.gmR2", "#bm25_auto_build", async function () {
    const on = !!this.checked;
    settings().auto_build = on;
    saveGlobal();
    toast("info", on ? "自动建关键词索引已打开" : "自动建关键词索引已关掉:以后只记下「待重建」");
    if (on) await offerCatchUp();
  });

  // ---- 卡B ----
  $d.on("click.gmR2", "#btn_bm25_scan_build", () => openSyncModal());
  $d.on("click.gmR2", "#btn_bm25_manage_libs", () => openManageModal());
  $d.on("click.gmR2", "#btn_bm25_lib_import", () => importLibs());
  $d.on("click.gmR2", "#btn_bm25_lib_export", () => openExportLibs());
  $d.on("click.gmR2", "#bm25_current_libs_container .gm-r2-unbind", function () {
    const rowEl = this.closest("[data-lib-idx]");
    if (!rowEl || !S.libs.draft) return;
    S.libs.draft.splice(Number(rowEl.dataset.libIdx), 1);
    renderBoundLibs();
    setScopeDirty("libs", true);
  });
  $d.on("click.gmR2", "#btn_bm25_lib_bind_save", function () {
    saveBoundLibs(this);
  });

  // ---- 卡C:跟着卡C 的保存(捕获阶段,先于保存按钮自己的处理) ----
  document.addEventListener("click", onSaveClickCapture, true);

  // ---- 卡E ----
  $d.on("click.gmR2", "#btn_bm25_view_log", () => openLogModal());

  // ---- 检索词 ----
  $d.on("change.gmR2", "#bm25_reuse_rag_regex", function () {
    ensureQueryDraft().reuse_rag_regex = !!this.checked;
    $("#bm25_specific_content_settings").toggle(!this.checked);
  });
  $d.on("change.gmR2", "#bm25_skip_layer_zero", function () {
    ensureQueryDraft().skip_layer_zero = !!this.checked;
  });
  $d.on("change.gmR2", "#bm25_regex_skip_user", function () {
    ensureQueryDraft().regex_skip_user = !!this.checked;
  });
  $d.on("change.gmR2", "#bm25_exclude_user", function () {
    ensureQueryDraft().exclude_user = !!this.checked;
  });
  $d.on("input.gmR2 change.gmR2", "#bm25_prompt_floor_count", function () {
    ensureQueryDraft().floor = String(this.value);
    $(".gm-r2-floor-n").text(String(floorCountFromDraft()));
  });
  $d.on("click.gmR2", "#bm25_btn_open_regex_modal", () => {
    if (regexList) regexList.promptAdd("关键词检索词");
  });
  $d.on("click.gmR2", "#bm25_btn_add_prompt_item", () => {
    ensureQueryDraft().prompt_items.push({ type: "text", role: "system", title: "新条目", content: "", _isEditing: true, _isNew: true });
    renderPromptList();
    setScopeDirty("query", true);
    document.querySelector("#bm25_prompt_list .gm-r2-prompt-row:last-child")?.scrollIntoView?.({ block: "nearest" });
  });
  $d.on("click.gmR2", "#bm25_prompt_list .btn-toggle-prompt", function () {
    const { it } = promptAt(this);
    if (!it) return;
    it._open = !it._open;
    renderPromptList();
  });
  $d.on("click.gmR2", "#bm25_prompt_list .btn-edit-prompt", function () {
    const { it } = promptAt(this);
    if (!it) return;
    it._isEditing = true;
    renderPromptList();
  });
  $d.on("click.gmR2", "#bm25_prompt_list .btn-save-prompt", function () {
    savePromptRow(this);
  });
  $d.on("click.gmR2", "#bm25_prompt_list .btn-cancel-prompt", function () {
    cancelPromptRow(this);
  });
  $d.on("click.gmR2", "#bm25_prompt_list .btn-del-prompt", async function () {
    const { it } = promptAt(this);
    if (!it) return;
    const ok = await confirm({
      title: "删除这条固定文字?",
      items: [`条目:${it.title || "未命名条目"}`, "删掉后它不再拼进关键词检索词(点这一节的「保存」后生效)"],
      okText: "删除",
    });
    if (!ok) return;
    const items = ensureQueryDraft().prompt_items;
    const at = items.indexOf(it);
    if (at >= 0) items.splice(at, 1);
    renderPromptList();
    setScopeDirty("query", true);
  });
  $d.on("input.gmR2 change.gmR2", "#bm25_prompt_list .edit-role, #bm25_prompt_list .edit-title, #bm25_prompt_list .prompt-content-val", function () {
    const { it } = promptAt(this);
    if (!it) return;
    if (this.classList.contains("edit-role")) it._pr = this.value;
    else if (this.classList.contains("edit-title")) it._pt = this.value;
    else it._pc = this.value;
  });
  $d.on("click.gmR2", "#bm25_btn_preview_query", () => openPreview());
  $d.on("click.gmR2", "#bm25_btn_save_content_settings", () => saveQuerySection());

  // ---- 词典 ----
  $d.on("change.gmR2", "#bm25_auto_capture_tags", function () {
    const on = !!this.checked;
    settings().auto_capture_tags = on;
    saveGlobal();
    toast("info", on ? "总结时会自动把新词并进词典" : "总结时不再自动并词");
  });
  $d.on("change.gmR2", "#bm25_dict_select", function () {
    onDictSelectChange(this);
  });
  $d.on("click.gmR2", "#btn_bm25_new_dict", () => newDictionary());
  $d.on("click.gmR2", "#btn_bm25_del_dict", () => deleteDictionary());
  $d.on("click.gmR2", "#btn_bm25_dict_import", () => importDicts());
  $d.on("click.gmR2", "#btn_bm25_dict_export", () => openExportDicts());
  $d.on("click.gmR2", "#btn_bm25_prev_page", () => {
    S.dict.page--;
    renderWords();
  });
  $d.on("click.gmR2", "#btn_bm25_next_page", () => {
    S.dict.page++;
    renderWords();
  });
  $d.on("click.gmR2", "#btn_bm25_add_word", () => {
    if (!S.dict.name) return;
    S.dict.draft.push({ trigger: "", index: "", _isEditing: true, _isNew: true });
    S.dict.page = Math.ceil(S.dict.draft.length / WORDS_PER_PAGE);
    renderWords();
    setScopeDirty("dict", true);
    document.querySelector("#bm25_words_list .gm-r2-word-row:last-child .edit-trigger-val")?.focus?.();
  });
  $d.on("click.gmR2", "#bm25_words_list .btn-edit-word", function () {
    const { w } = wordAt(this);
    if (!w) return;
    w._isEditing = true;
    renderWords();
  });
  $d.on("click.gmR2", "#bm25_words_list .btn-save-word", function () {
    saveWordRow(this);
  });
  $d.on("click.gmR2", "#bm25_words_list .btn-cancel-word", function () {
    cancelWordRow(this);
  });
  $d.on("click.gmR2", "#bm25_words_list .btn-del-word", async function () {
    const { w } = wordAt(this);
    if (!w) return;
    const trig = splitTriggers(w.trigger);
    const ok = await confirm({
      title: "删除这个词条?",
      items: [`「${w.index}」${trig.length ? `(触发词:${trig.join("、")})` : "(只认它本身)"}`, "先从这里删掉,点「仅保存」或「保存并用于本聊天」后才真正删掉"],
      okText: "删除",
    });
    if (!ok) return;
    const at = S.dict.draft.indexOf(w);
    if (at >= 0) S.dict.draft.splice(at, 1);
    renderWords();
    setScopeDirty("dict", true);
  });
  $d.on("input.gmR2", "#bm25_words_list .edit-trigger-val, #bm25_words_list .edit-index-val", function () {
    const { w } = wordAt(this);
    if (!w) return;
    if (this.classList.contains("edit-trigger-val")) w._pt = this.value;
    else w._pi = this.value;
  });
  $d.on("keydown.gmR2", "#bm25_words_list input", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      saveWordRow(this);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      cancelWordRow(this);
    }
  });
  $d.on("click.gmR2", "#btn_bm25_dict_save_only", function () {
    saveDictOnly(this);
  });
  $d.on("click.gmR2", "#btn_bm25_dict_save", function () {
    saveDictAndUse(this);
  });

  // ---- 有草稿的三块:输入一改就记下(宿主上的「有改动未保存」由公共的改动标记打上;带 data-instant 的不算) ----
  const draftInputs = [HOSTS.b, HOSTS.query, HOSTS.dict].map((id) => `#${id} input, #${id} select, #${id} textarea`).join(", ");
  $d.on("input.gmR2 change.gmR2", draftInputs, function () {
    if (this.type === "file" || this.closest("[data-instant]")) return;
    const key = this.closest(`#${HOSTS.query}`) ? "query" : this.closest(`#${HOSTS.dict}`) ? "dict" : this.closest(`#${HOSTS.b}`) ? "libs" : null;
    if (key) setScopeDirty(key, true);
  });
  // 卡C 的数字框:宿主自己也是 .gm-card 时,把外面卡C 也标上「有改动未保存」(保存按钮在卡C 的底栏)
  $d.on("input.gmR2 change.gmR2", "#bm25_search_k", function () {
    const outer = outerSaveCard(document.getElementById(HOSTS.c));
    if (outer) markDirty(outer);
  });

  // ---- 弹窗:管理关键词库 ----
  $d.on("change.gmR2", `#${MODAL_MANAGE} .modal-lib-dict-select`, function () {
    onManageDictChange(this);
  });
  $d.on("click.gmR2", `#${MODAL_MANAGE} .btn-rebuild-modal-lib`, function () {
    onManageRebuild(this);
  });
  $d.on("click.gmR2", `#${MODAL_MANAGE} .btn-del-modal-lib`, function () {
    onManageDelete(this);
  });
  $d.on("click.gmR2", "#btn_modal_save_lib_bind", function () {
    onManageSaveBind(this);
  });

  // ---- 弹窗:导出 ----
  $d.on("click.gmR2", "#btn_confirm_export_libs", function () {
    confirmExportLibs(this);
  });
  $d.on("click.gmR2", "#btn_confirm_export_dicts", () => confirmExportDicts());

  // ---- 弹窗:关键词库同步状态 ----
  $d.on("click.gmR2", "#btn_bm25_sync_refresh", async function () {
    setBtnBusy(this, true);
    await loadSyncList();
    setBtnBusy(this, false);
  });
  $d.on("click.gmR2", "#btn_modal_rebuild_all_dirty", function () {
    rebuildAllSlices(this);
  });
  $d.on("click.gmR2", "#btn_slice_prev_page", () => {
    S.sync.page--;
    renderSlicePage();
  });
  $d.on("click.gmR2", "#btn_slice_next_page", () => {
    S.sync.page++;
    renderSlicePage();
  });
  $d.on("click.gmR2", "#bm25_slice_list_container .toggle-content-area", function (e) {
    if (e.target instanceof Element && e.target.closest(".btn-rebuild-single-slice")) return;
    const rowEl = this.closest(".slice-sync-row");
    const text = rowEl?.querySelector(".gm-r2-slice-text");
    if (!text) return;
    const open = text.style.display === "none";
    text.style.display = open ? "" : "none";
    rowEl.classList.toggle("is-open", open);
  });
  $d.on("click.gmR2", "#bm25_slice_list_container .btn-rebuild-single-slice", function (e) {
    e.stopPropagation();
    rebuildOneSlice(this);
  });

  // ---- 酒馆和页面的事件 ----
  try {
    const { eventSource, event_types } = ctx();
    if (eventSource && event_types?.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, () => onChatChanged());
  } catch (e) {
    /* 没有事件源就不监听 */
  }
  document.addEventListener("grudge_summary_written", () => {
    S.stale = true;
    if (isPageVisible(PAGE)) refreshChatParts();
  });
  document.addEventListener("grudge:bm25_dict_changed", onDictChangedElsewhere);
  // 知识库页新建词典后派发的(window 上):下拉框马上出现新词典
  try {
    window.addEventListener("grudge:dicts_changed", () => onDictChangedElsewhere({ detail: {} }));
  } catch (e) {
    /* 没有 window 就算了 */
  }
  onPageShow(PAGE, () => onPageShown());
  onPanelClosed(() => onClosed());
}

function onPageShown() {
  ensureRendered();
  // 别的页(知识库)可能新建了词典:下拉框重排一下;编辑器还空着时载入一个
  if (!S.dict.name && !S.dict.dirty && getDictionaryNames().length) loadEditorDict(defaultEditorDict());
  else renderDictSelect();
  updateDictInUse();
  renderSearchedLibs();
  renderBoundLibs();
  renderSyncState();
  syncOwnSaveVisibility();
  refreshChatParts();
}

// 关面板时选了「不保存,关闭」:外壳清掉了改动标记,这里把没保存的草稿也扔掉,下次打开显示已保存的值
function onClosed() {
  for (const key of ["query", "dict", "libs"]) {
    if (!S[key].dirty) continue;
    const el = dirtyHostEl(key);
    if (el && !el.classList.contains("is-dirty")) discardDraft(key);
  }
  resetTopKInput();
}

function discardDraft(key) {
  if (key === "query") {
    S.query.draft = null;
    S.query.dirty = false;
    const host = document.getElementById(HOSTS.query);
    if (host) {
      host.innerHTML = htmlQuery(host);
      afterRender("query");
      syncOwnSaveVisibility();
    }
  } else if (key === "dict") {
    loadEditorDict(S.dict.name);
  } else if (key === "libs") {
    S.libs.draft = null;
    setScopeDirty("libs", false);
    renderBoundLibs();
  }
}

// 换了聊天(或角色卡):本卡、本聊天的部分重读;全局设置的草稿留着
function onChatChanged() {
  S.payloadAtSwitch = getLastRetrievalPayload();
  S.stats = null;
  S.stale = true;
  // 上一个聊天的弹窗(同步状态、库管理、最近一次检索、预览)都关掉,免得改到新聊天上
  [MODAL_SYNC, MODAL_MANAGE, MODAL_LOG, MODAL_PREVIEW].forEach((id) => closeModal(id));
  if (!ensureRendered()) return;
  // 本卡关联:已经不是同一张卡了,没保存的草稿作废
  S.libs.draft = null;
  setScopeDirty("libs", false);
  // 词典编辑器:草稿没改动时换到本聊天在用的词典
  if (!S.dict.dirty) loadEditorDict(defaultEditorDict());
  updateDictInUse();
  renderSyncState();
  renderSearchedLibs();
  renderBoundLibs();
  if (isPageVisible(PAGE)) refreshChatParts();
}

// ======================= 入口 =======================

/**
 * 画「按关键词找」的几块并绑事件。可以重复调用:第一次画整块;之后(换聊天时)只刷新本卡、本聊天的部分。
 */
export function initBm25Settings() {
  try {
    const first = !S.bound;
    ensureRendered();
    bindOnce();
    if (!first) onChatChanged();
  } catch (e) {
    console.error("[记恶 关键词检索] 初始化失败:", e);
  }
}

/** 旧导出(没人用了,留着兼容):刷新卡B 的库列表和状态 */
export async function refreshLibsUI() {
  renderBoundLibs();
  await refreshChatParts();
}

// 单元测试用(Node 里没有真页面,直接调这些流程)
export const __r2 = {
  state: S,
  newDictionary,
  deleteDictionary,
  saveDictOnly,
  saveDictAndUse,
  loadEditorDict,
  saveTopKFromUI,
  saveQuerySection,
  belongsToSaveOf,
  collectDraftWords,
  cleanPromptItems,
  partHtml: (k) => PART_HTML[k](null),
  manageBodyHtml,
  previewHtml,
  sliceRowHtml,
  wordRowHtml,
  promptRowHtml,
};
