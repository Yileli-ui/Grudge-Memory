// @ts-nocheck
// 「剧情总结」页(2026-11-28 按新面板重做,代号 U):
//  卡A 自动总结(全局设置 + 本聊天进度读数、修改进度、看看下一批会发什么)
//  卡B 手动总结一段(本聊天)
//  卡C 已有的总结 → 总结管理弹窗(看 / 改 / 删 / 重新生成 / 新增)
//  卡D 卷与画像(本聊天读数、按当前规则重写)
//  更多设置:总结提示词 / 送去总结前先清洗 / 模型回复不是 JSON 时的清洗 / 卷与画像设置
// 保存规则:每张卡(更多设置里每一节)只存自己负责的那几个键,先取现有设置再改这几项再写回——
// 以前几处用打开页面那一刻的设置副本整份写回,会把别处刚存的值悄悄改回去(毛病 1、27)。
// 开关类改了立刻生效;数字、提示词、清洗规则点各节的「保存」。切聊天时只刷新"本聊天"的读数和卡片,
// 全局卡里没保存的改动留着(毛病 67)。
import {
  getSummarySettings,
  saveSummarySettings,
  saveSummaryProgress,
  processMessagesWithRegex,
  buildSummaryPromptSegments,
  getLastSummarizedId,
  getLastSummarizedIndex,
  runSummarizationTask,
  getIsSummarizing,
  planNextAutoBatch,
  deleteSummaryAndMaybeRewind,
  cleanupLegacyChatAutoRun,
  cleanupLegacyGlobalSummaryKeys,
  alignHiddenToWatermark,
} from "./summary_logic.js";
import { isMasterEnabled } from "./utils.js";
import {
  readSummarySlices,
  getTakenBatchIds,
  addSingleSummaryItem,
  updateSummaryContent,
  getSummaryTextFromEntry,
  migrateSummaryOwnership,
  rebindSameNameWorldbook,
} from "./worldbook_api.js";
import {
  getReflectionSettings,
  saveReflectionSettings,
  getSealedVolumeCount,
  getPortraitState,
  regenerateVolumesAndPortrait,
} from "./reflection.js";
import { RegexListComponent } from "./regex_ui.js";
import { isBranchUndecided } from "./branch_adopt.js";
import {
  esc,
  tag,
  sw,
  num,
  txt,
  sel,
  area,
  btn,
  row,
  card,
  foot,
  saveBtn,
  more,
  sec,
  callout,
  readout,
  btns,
  modal,
  openModal,
  closeModal,
  confirm,
  alertBox,
  choose,
  toast,
  markDirty,
  clearDirty,
} from "./mainpanel/kit.js";
import { onPageShow, onPanelClosed, isPageVisible, refreshNavDots, showPage } from "./mainpanel/shell.js";
import {
  LIMITS,
  clampInt,
  batchIdOf,
  sliceIdOf,
  uniqueIdOf,
  isManualSlice,
  sliceLabel,
  batchSummary,
  pickAutoBatchIndex,
  estimatePendingBatches,
  describeNextBatch,
  describeProgressEdit,
  describeManualRun,
  planSummaryDelete,
  normalizeImportedPrompts,
  isContextItem,
} from "./summary_rules.js";

const HIST_MODAL = "grudge-summary-modal";
const PREVIEW_MODAL = "gm-sum-preview-modal";
const ADD_MODAL = "grudge-add-summary-modal";
const PAGE_SIZE = 20;
const ROLE_TEXT = { system: "系统", user: "你", assistant: "AI" };
const SPECIAL_NAME = { char_info: "「角色卡信息」", user_info: "「你的人设」", prev_summaries: "「前文总结」" };

// ---------------------------------------------------------------- 页面状态
let rendered = false;
let modalsBound = false;
let globalBound = false;
let lastChatKey; // 上次按哪个聊天刷新过(换了聊天才重填"本聊天"的卡)
let metaEditing = false;
// 「更多设置」里三张列表的暂存:改动先进这里,点那一节的「保存」才写设置
let promptDraft = [];
let preDraft = [];
let postDraft = [];
let editingIdx = null; // 总结提示词里正在编辑的那一条
let preList = null;
let postList = null;
// 总结管理弹窗的数据
const hist = { wbName: null, bound: false, items: [], page: 1, batches: new Map() };

// ---------------------------------------------------------------- 小工具
function ctx() {
  try {
    return SillyTavern.getContext();
  } catch (e) {
    return null;
  }
}
function chatId() {
  return ctx()?.chatId || null;
}
// 最新一楼的楼号(= 楼层下标);没有楼返回 -1
function latestFloorId() {
  const chat = ctx()?.chat;
  return Array.isArray(chat) && chat.length ? chat.length - 1 : -1;
}
function hiddenFloorCount() {
  const chat = ctx()?.chat;
  return Array.isArray(chat) ? chat.filter((m) => m && m.is_system).length : 0;
}
function el(id) {
  return document.getElementById(id);
}
function isDirty(id) {
  return !!el(id)?.classList.contains("is-dirty");
}
function intOf(id) {
  const s = String(el(id)?.value ?? "").trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}
function setReadout(id, v, small = "") {
  const box = el(id)?.querySelector(".v");
  if (box) box.innerHTML = `${esc(v)}${small ? ` <small>${esc(small)}</small>` : ""}`;
}
async function withBusy(button, fn) {
  if (button) {
    button.disabled = true;
    button.classList.add("is-busy");
  }
  try {
    return await fn();
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("is-busy");
    }
  }
}
function branchUndecidedAlert() {
  return alertBox({
    title: "先决定这个分支聊天怎么处理",
    text: "这是从别的聊天分出来的分支,现在还挂在父聊天的世界书上。先到「工具与排查 › 重新检查分支收养」选「收养父线记忆」或「从零开始」,再来总结,免得写进父聊天的世界书。",
  });
}
function masterOffAlert() {
  return alertBox({ title: "记恶总开关关着", text: "总开关关着时不总结、不写卷与画像。先打开右上角的总开关再试。" });
}
function goToolsAdopt() {
  showPage("tools");
  setTimeout(() => el("gm-tools-cmd")?.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
}
// 本聊天世界书里的情况(只读,不改绑定)
async function gatherFacts() {
  const s = getSummarySettings();
  const r = getReflectionSettings();
  let all = { wbName: null, bound: false, slices: [] };
  try {
    all = await readSummarySlices();
  } catch (e) {
    console.warn("[记恶 总结页] 读世界书失败:", e);
  }
  const taken = new Set();
  for (const sl of all.slices) {
    const b = batchIdOf(sl);
    if (b !== null) taken.add(b);
  }
  const id = chatId();
  return {
    lastId: getLastSummarizedId(),
    lastIdx: getLastSummarizedIndex(),
    latestId: latestFloorId(),
    keep: Number.isFinite(Number(s.hide_skip_count)) ? Number(s.hide_skip_count) : 5,
    volSize: Number(r.volume_size) || 4,
    lastSealed: getSealedVolumeCount(),
    slices: all.slices,
    mine: all.slices.filter((sl) => (sl.source_file ?? sl.entrySource) === id),
    takenIds: taken,
    wbName: all.wbName,
    bound: all.bound,
  };
}

// ---------------------------------------------------------------- 页面模板
function reflSubText() {
  const r = getReflectionSettings();
  const base = `每满 ${esc(r.volume_size)} 批总结封成一卷,写一段卷摘要;再从卷摘要提炼人物画像,一直放在提示词里。最近 ${esc(r.keep_resident_volumes)} 卷的卷摘要常驻,更早的靠检索调出。`;
  return r.enabled === false ? `${base} <b>现在关着</b>:不封卷、不写画像(在「更多设置 › 卷与画像设置」打开)。` : base;
}

function cardA(s) {
  const iv = LIMITS.trigger_interval;
  const hs = LIMITS.hide_skip_count;
  return card({
    id: "gm-sum-a",
    icon: "fa-clock-rotate-left",
    title: "自动总结",
    jump: "自动总结",
    sub: "每攒够一定楼数,后台让总结模型把这段写成一批总结存进本聊天的世界书;总结过的旧楼随后隐藏。",
    body:
      readout([
        { k: "本聊天已总结到", v: "—", id: "gm-sum-ro-progress" },
        { k: "下一批大约在", v: "—", id: "gm-sum-ro-next" },
        { k: "已隐藏的楼", v: "—", id: "gm-sum-ro-hidden" },
      ]) +
      row({
        label: "后台自动总结",
        scope: "global",
        desc: "开着时每来新楼就检查,欠下的批次自动补上(会调用总结模型);关掉后只能用下面的「手动总结一段」。改了立刻生效。",
        ctrl: sw({ id: "grudge_auto_run", checked: !!s.auto_run, instant: true }),
      }) +
      row({
        label: "每多少楼总结一次",
        scope: "global",
        desc: `攒够这么多新楼就总结一批。可填 ${iv.min}–${iv.max}。`,
        ctrl: num({ id: "grudge_trigger_interval", value: s.trigger_interval, min: iv.min, max: iv.max, step: 1, unit: "楼" }),
      }) +
      row({
        label: "总结后保留最近多少楼不隐藏",
        scope: "global",
        desc: "总结过的旧楼会隐藏(不再整段发给主模型),只留最近这几楼;填 0 = 总结过的全部隐藏。改大不会把已经隐藏的楼放出来,只影响以后。",
        ctrl: num({ id: "grudge_hide_skip", value: s.hide_skip_count, min: hs.min, max: hs.max, step: 1, unit: "楼" }),
      }) +
      row({
        label: "改本聊天的总结进度",
        scope: "chat",
        desc: "只在要重做或跳过一段时用;改错会让一段剧情没人总结。确认前会把后果列出来。",
        ctrl: btn({ id: "btn_edit_meta", text: "修改进度…", icon: "fa-pen", small: true, kind: "danger" }),
      }) +
      `<div id="gm-sum-meta-edit" class="gm-sub-rows" style="display:none">` +
      row({ label: "总结到第几楼", desc: "填 -1 = 还没总结过", ctrl: num({ id: "in_meta_id", value: -1, min: -1, step: 1, unit: "楼", instant: true }) }) +
      row({ label: "已写到第几批", desc: "下一批自动总结接着这个编号往后写(世界书里已有的批号会跳过)", ctrl: num({ id: "in_meta_idx", value: 0, min: 0, step: 1, unit: "批", instant: true }) }) +
      `<div class="gm-btns gm-sum-meta-btns">${btn({ id: "btn_cancel_meta", text: "取消", small: true })}${btn({ id: "btn_save_meta", text: "确认修改", icon: "fa-check", small: true, kind: "danger" })}</div></div>`,
    foot: foot({
      left: btn({ id: "grudge-btn-simulate-trigger", text: "看看下一批会发什么(不调模型)", icon: "fa-eye", small: true, kind: "plain" }),
      right: saveBtn({ id: "grudge-btn-save-automation", manual: true }),
    }),
  });
}

function cardB() {
  const n = (id, ph) => num({ id, min: 0, step: 1, instant: true, width: "84px", placeholder: ph });
  return card({
    id: "gm-sum-b",
    icon: "fa-hand-pointer",
    title: "手动总结一段",
    scope: "chat",
    jump: "手动总结一段",
    sub: "补漏或重做某一段时用:把指定的几楼总结成一批,写进本聊天的世界书。楼号和批号只用这一次,不保存。",
    body: row({
      label: "范围",
      desc: `<span id="gm-sum-b-hint">批号留空 = 接着上一批(不会覆盖已有的批次);填已有的批号会整批覆盖那一批。</span>`,
      ctrl: `<span class="gm-unit">从第</span>${n("grudge_manual_start")}<span class="gm-unit">楼到第</span>${n("grudge_manual_end")}<span class="gm-unit">楼,写成第</span>${n("grudge_manual_index", "自动")}<span class="gm-unit">批</span>`,
      cls: "gm-sum-range-row",
    }),
    foot: foot({
      right:
        btn({ id: "grudge-btn-manual-preview", text: "预览要发的内容", icon: "fa-eye" }) +
        btn({ id: "grudge-btn-manual-run", text: "开始总结", icon: "fa-play", kind: "primary" }),
    }),
  });
}

function cardC() {
  return card({
    id: "gm-sum-c",
    icon: "fa-list-check",
    title: "已有的总结",
    scope: "chat",
    jump: "已有的总结",
    sub: `<span id="gm-sum-c-count">读取中…</span>`,
    foot: foot({ right: btn({ id: "grudge-btn-view-history", text: "打开总结管理", icon: "fa-folder-open", kind: "primary" }) }),
  });
}

function cardD() {
  return card({
    id: "gm-sum-d",
    icon: "fa-scroll",
    title: "卷与画像",
    scope: "chat",
    jump: "卷与画像",
    sub: `<span id="gm-sum-d-sub">${reflSubText()}</span>`,
    body: readout([
      { k: "已封存的卷", v: "—", id: "gm-sum-ro-vols" },
      { k: "人物画像", v: "—", id: "gm-sum-ro-portrait" },
    ]),
    foot: foot({
      left: `<span class="gm-tile-link" id="gm-sum-d-settings" role="button" tabindex="0">卷与画像设置 →</span>`,
      right: btn({
        id: "grudge-btn-regen-volumes",
        text: "按当前规则重写卷摘要与画像",
        icon: "fa-rotate",
        kind: "danger",
        title: "卷摘要与画像的写法规则改过之后用:把本聊天已封存的卷逐卷重写,再重建人物画像。会调用总结模型,每卷一次,画像一次。",
      }),
    }),
  });
}

// 「更多设置」里的一节:自己是一张(看起来是平的)卡片,有自己的「有改动未保存」和保存按钮
function subCard(id, inner, footHtml) {
  return `<div class="gm-card gm-sum-sub" id="${id}">${inner}${footHtml}</div>`;
}

function promptSection() {
  return subCard(
    "gm-sum-more-prompts",
    sec({
      title: "总结提示词",
      scope: "global",
      desc: "从上到下拼成发给总结模型的内容;相邻、同一身份的几条发送时合成一条。锁着的「要总结的剧情」不能删改,只能拖动。正文里可以用 {{char}} {{user}} 等宏。",
    }) +
      `<div id="grudge_prompt_list" class="gm-list gm-sum-prompt-list"></div>` +
      btns(
        btn({ id: "grudge-btn-add-msg", text: "添加条目", icon: "fa-plus", small: true }),
        btn({ id: "grudge-btn-import-prompts", text: "导入", icon: "fa-file-import", small: true, title: "用 JSON 文件整份替换总结提示词" }),
        btn({ id: "grudge-btn-export-prompts", text: "导出", icon: "fa-file-export", small: true, title: "把列表里现在的总结提示词下载成 JSON" }),
      ) +
      `<input type="file" id="grudge_import_prompt_file" accept=".json" style="display:none">`,
    foot({ note: "点「保存」后,下一次总结才用改过的版本", right: saveBtn({ id: "gm-sum-prompts-save", manual: true }) }),
  );
}

function preSection(s) {
  return subCard(
    "gm-sum-more-pre",
    sec({
      title: "送去总结前先清洗",
      scope: "global",
      desc: "总结前对每一楼按规则处理:先删掉「排除」规则匹配到的,再只留「提取」规则匹配到的部分(有括号分组就只取分组)。只要有一条启用的提取规则,匹配不到的楼会整楼丢掉。&lt;recall&gt; 回忆块总会先去掉。",
    }) +
      `<div id="grudge_regex_list_pre"></div>` +
      btns(btn({ id: "grudge_btn_open_regex_modal_pre", text: "添加清洗规则", icon: "fa-plus", small: true })) +
      row({ label: "开场白不清洗", desc: "开着时第 0 楼(开场白)原样送去总结,不过上面的规则。", ctrl: sw({ id: "grudge_skip_layer_zero", checked: s.skip_layer_zero !== false }) }) +
      row({ label: "你的发言不清洗", desc: "开着时你发的楼原样送去总结,不过上面的规则。", ctrl: sw({ id: "grudge_regex_skip_user", checked: s.regex_skip_user !== false }) }) +
      row({
        label: "完全不发送你的发言",
        scope: "chat",
        desc: "开着时你发的楼一概不给总结模型(比上一项优先)。改了立刻生效,只管当前这个聊天。",
        ctrl: sw({ id: "grudge_exclude_user", checked: !!s.exclude_user, instant: true }),
      }),
    foot({ note: "规则和两个开关点「保存」才生效;「完全不发送你的发言」改了就生效", right: saveBtn({ id: "grudge-btn-save-preprocess", manual: true }) }),
  );
}

function postSection() {
  return subCard(
    "gm-sum-more-post",
    sec({
      title: "模型回复不是 JSON 时的清洗",
      scope: "global",
      desc: "总结模型没按格式回、整段被当成一条总结时,先用这些规则清一遍再存。回复是 JSON 时不用这些规则。",
    }) +
      `<div id="grudge_regex_list_post"></div>` +
      btns(btn({ id: "grudge_btn_open_regex_modal_post", text: "添加清洗规则", icon: "fa-plus", small: true })),
    foot({ right: saveBtn({ id: "grudge-btn-save", manual: true }) }),
  );
}

function reflSection() {
  const r = getReflectionSettings();
  const L = LIMITS;
  return subCard(
    "gm-sum-more-refl",
    sec({ title: "卷与画像设置", scope: "global", desc: "以前没有界面、只能改设置文件的几项。卷摘要和人物画像都由总结模型写。" }) +
      row({ label: "启用卷与画像", desc: "关掉后不再封卷、不再写人物画像;已经写好的卷摘要和画像还留在世界书里。", ctrl: sw({ id: "gm-sum-refl-enabled", checked: r.enabled !== false }) }) +
      row({
        label: "几批总结封成一卷",
        desc: `每满这么多批,把这几批压成一段卷摘要。最好在聊天还没封卷时定好:已经封好的卷不会重新划分。可填 ${L.volume_size.min}–${L.volume_size.max}。`,
        ctrl: num({ id: "gm-sum-refl-volume-size", value: r.volume_size, min: L.volume_size.min, max: L.volume_size.max, step: 1, unit: "批" }),
      }) +
      row({
        label: "常驻最近几卷",
        desc: `最近这几卷的卷摘要一直放在提示词里;更早的卷不占提示词,靠检索调出。填 0 = 一卷都不常驻。可填 ${L.keep_resident_volumes.min}–${L.keep_resident_volumes.max}。`,
        ctrl: num({ id: "gm-sum-refl-keep", value: r.keep_resident_volumes, min: L.keep_resident_volumes.min, max: L.keep_resident_volumes.max, step: 1, unit: "卷" }),
      }) +
      row({
        label: "人物画像最多多少字",
        desc: `整份人物画像的字数上限(写给模型的要求);卷摘要按它的一半。可填 ${L.max_chars.min}–${L.max_chars.max}。`,
        ctrl: num({ id: "gm-sum-refl-max-chars", value: r.max_chars, min: L.max_chars.min, max: L.max_chars.max, step: 100, unit: "字" }),
      }) +
      row({
        label: "画像里每个角色最多多少字",
        desc: `人物画像里每人写一段,这是每段的字数上限。可填 ${L.portrait_per_character.min}–${L.portrait_per_character.max}。`,
        ctrl: num({ id: "gm-sum-refl-per-char", value: r.portrait_per_character, min: L.portrait_per_character.min, max: L.portrait_per_character.max, step: 10, unit: "字" }),
      }),
    foot({ right: saveBtn({ id: "gm-sum-refl-save", manual: true }) }),
  );
}

function pageHtml(s) {
  return (
    cardA(s) +
    cardB() +
    cardC() +
    cardD() +
    more({
      id: "gm-sum-more",
      big: true,
      title: "更多设置",
      hint: "总结提示词 · 送去总结前先清洗 · 模型回复不是 JSON 时的清洗 · 卷与画像设置",
      jump: "更多设置",
      body: promptSection() + preSection(s) + postSection() + reflSection(),
    })
  );
}

function histBodyHtml() {
  return `<div class="gm-sum-hist-top"><span id="gm-sum-hist-info" class="gm-unit"></span><span class="gm-grow"></span>${btn({ id: "grudge-btn-open-add-modal", text: "新增一条总结", icon: "fa-plus", small: true })}${btn({ id: "grudge-btn-refresh-list", text: "刷新", icon: "fa-rotate", small: true, kind: "plain" })}</div>
    <div id="gm-sum-hist-callout"></div>
    <div id="grudge-history-list-container" class="gm-sum-hist-list"></div>
    <div id="grudge-history-pagination" class="gm-pager"></div>`;
}

function addBodyHtml() {
  return (
    row({ label: "写成第几批第几段", desc: "格式「批号_段号」,比如 3_4;已经有这个编号就不让写。", ctrl: txt({ id: "grudge_add_summary_index", placeholder: "比如 3_4" }) }) +
    row({ label: "总结内容", stack: true, ctrl: area({ id: "grudge_add_summary_content", rows: 6, mono: false, placeholder: "这一段总结的正文" }) }) +
    row({ label: "标签(选填)", desc: "多个标签用逗号隔开,中英文逗号都行。", ctrl: txt({ id: "grudge_add_summary_tags", wide: true, placeholder: "标签,用逗号隔开" }) }) +
    callout("手工补的总结没有对应的楼层:不推进总结进度,也不能「重新生成」。写完会自动进向量库(向量检索和自动向量化开着时)。")
  );
}

function ensureModals() {
  if (!el(HIST_MODAL)) document.body.insertAdjacentHTML("beforeend", modal({ id: HIST_MODAL, title: "总结管理", icon: "fa-list-check", width: 880, body: histBodyHtml() }));
  if (!el(PREVIEW_MODAL)) document.body.insertAdjacentHTML("beforeend", modal({ id: PREVIEW_MODAL, title: "要发给总结模型的内容(预览)", icon: "fa-eye", width: 880 }));
  if (!el(ADD_MODAL)) {
    document.body.insertAdjacentHTML(
      "beforeend",
      modal({
        id: ADD_MODAL,
        title: "新增一条总结",
        icon: "fa-plus",
        width: 580,
        body: addBodyHtml(),
        foot: btn({ id: "grudge-btn-cancel-add", text: "取消" }) + btn({ id: "grudge-btn-confirm-add", text: "确认新增", icon: "fa-check", kind: "primary" }),
      }),
    );
  }
  if (!modalsBound) {
    bindModals();
    modalsBound = true;
  }
}

// ---------------------------------------------------------------- 读数刷新
// 卡A 进度读数与修改框(index.js 在切聊天、总结写完时也会调)
export function updateStatusInputs() {
  if (!el("gm-sum-a")) return;
  const open = !!chatId();
  const lastId = open ? getLastSummarizedId() : -1;
  const lastIdx = open ? getLastSummarizedIndex() : 0;
  if (!open) setReadout("gm-sum-ro-progress", "—", "没有打开聊天");
  else if (lastId < 0) setReadout("gm-sum-ro-progress", "还没有", "本聊天还没总结过");
  else setReadout("gm-sum-ro-progress", `第 ${lastId} 楼`, `第 ${lastIdx} 批`);
  if (!metaEditing) {
    const a = el("in_meta_id");
    const b = el("in_meta_idx");
    if (a) a.value = lastId;
    if (b) b.value = lastIdx;
  }
  const s = getSummarySettings();
  const nx = describeNextBatch({ chatOpen: open, lastId, latestId: latestFloorId(), interval: s.trigger_interval, autoRun: !!s.auto_run });
  setReadout("gm-sum-ro-next", nx.v, nx.small);
  if (!open) setReadout("gm-sum-ro-hidden", "—", "");
  else setReadout("gm-sum-ro-hidden", `${hiddenFloorCount()} 楼`, `保留最近 ${s.hide_skip_count ?? 5} 楼`);
}

async function refreshManualHint() {
  const hint = el("gm-sum-b-hint");
  if (!hint) return;
  if (!chatId()) {
    hint.textContent = "没有打开聊天。";
    return;
  }
  let taken = new Set();
  try {
    taken = await getTakenBatchIds();
  } catch (e) {
    /* 读不到就不写下一个批号 */
  }
  const next = pickAutoBatchIndex(getLastSummarizedIndex(), taken);
  hint.textContent = `批号留空 = 接着上一批(这次会写成第 ${next} 批,不会覆盖已有的批次);填已有的批号会整批覆盖那一批。`;
}

async function refreshCounts() {
  const box = el("gm-sum-c-count");
  if (!box) return;
  const id = chatId();
  if (!id) {
    box.textContent = "没有打开聊天。";
    return;
  }
  try {
    const all = await readSummarySlices();
    if (!all.wbName) {
      box.textContent = "本聊天还没有世界书,也就还没有总结(第一次总结时会自动建一本)。";
      return;
    }
    const mine = all.slices.filter((sl) => (sl.source_file ?? sl.entrySource) === id);
    const batches = new Set(mine.map(batchIdOf).filter((b) => b !== null)).size;
    const manual = mine.filter(isManualSlice).length;
    let t = mine.length
      ? `本聊天世界书「${all.wbName}」里有 ${mine.length} 段总结(${batches} 批${manual ? `,其中 ${manual} 段是手工补的` : ""})。可以查看、修改、删除、重新生成,或手工补一段。`
      : `世界书「${all.wbName}」里还没有本聊天的总结。`;
    if (!all.bound) t += " 这本世界书和本聊天同名,但现在没绑在本聊天上。";
    box.textContent = t;
  } catch (e) {
    box.textContent = `读世界书失败:${e?.message || e}`;
  }
}

async function refreshCardD() {
  const sub = el("gm-sum-d-sub");
  if (sub) sub.innerHTML = reflSubText();
  if (!chatId()) {
    setReadout("gm-sum-ro-vols", "—", "没有打开聊天");
    setReadout("gm-sum-ro-portrait", "—", "");
    return;
  }
  const r = getReflectionSettings();
  setReadout("gm-sum-ro-vols", `${getSealedVolumeCount()} 卷`, `常驻最近 ${r.keep_resident_volumes} 卷`);
  try {
    const p = await getPortraitState();
    if (p.exists) setReadout("gm-sum-ro-portrait", "有", p.dirty ? "标了要重写,下一批总结写完后重写" : "");
    else setReadout("gm-sum-ro-portrait", "还没有", p.dirty ? "下一批总结写完后写" : "封出第一卷后写");
  } catch (e) {
    setReadout("gm-sum-ro-portrait", "—", "读不到");
  }
}

function refreshAll() {
  updateStatusInputs();
  refreshManualHint();
  refreshCounts();
  refreshCardD();
}

// 手动总结的起止楼:从下一个还没总结的楼到最新一楼;都总结过了就填最近一个间隔(重做用)
function fillManualRange() {
  const start = el("grudge_manual_start");
  const end = el("grudge_manual_end");
  const idx = el("grudge_manual_index");
  if (!start || !end || !idx) return;
  idx.value = "";
  const latest = latestFloorId();
  if (!chatId() || latest < 0) {
    start.value = "";
    end.value = "";
    return;
  }
  const lastId = getLastSummarizedId();
  const iv = Number(getSummarySettings().trigger_interval) || 30;
  let s0 = lastId + 1;
  if (s0 > latest) s0 = Math.max(0, latest - iv + 1);
  start.value = s0;
  end.value = latest;
}

// 只刷新"本聊天"的东西;换了聊天时重填手动范围、关掉本聊天的弹窗、取消改进度
function refreshChatScoped() {
  const id = chatId();
  const changed = id !== lastChatKey;
  lastChatKey = id;
  if (changed) {
    exitMetaEdit();
    fillManualRange();
    closeModal(HIST_MODAL);
    closeModal(PREVIEW_MODAL);
    closeModal(ADD_MODAL);
    clearDirty(el("gm-sum-b"));
  }
  // 两个立刻生效的开关跟着已存的值走(它们没有"没保存的改动")
  const s = getSummarySettings();
  const ar = el("grudge_auto_run");
  if (ar) ar.checked = !!s.auto_run;
  const ex = el("grudge_exclude_user");
  if (ex) {
    ex.checked = !!s.exclude_user;
    ex.disabled = !id;
  }
  updateStatusInputs();
  if (isPageVisible("summary")) {
    refreshManualHint();
    refreshCounts();
    refreshCardD();
  }
}

// ---------------------------------------------------------------- 卡A:自动总结
async function onAutoRunChange(input) {
  const on = input.checked;
  if (!on) {
    await saveSummarySettings({ auto_run: false });
    toast("info", "后台自动总结已关:以后只在你手动总结时总结");
    refreshNavDots();
    updateStatusInputs();
    return;
  }
  const open = !!chatId();
  const s = getSummarySettings();
  const est = open ? estimatePendingBatches(getLastSummarizedId(), latestFloorId(), s.trigger_interval) : { count: 0 };
  if (est.count > 0) {
    const ok = await confirm({
      title: "打开后台自动总结?",
      items: [
        `本聊天还有大约 ${est.count} 批没总结(第 ${est.from}–${est.to} 楼):打开后马上开始补,会调用大约 ${est.count} 次总结模型`,
        `总结过的旧楼会按「保留最近 ${s.hide_skip_count} 楼」隐藏`,
        `以后每攒够 ${s.trigger_interval} 楼自动总结一批;别的聊天下次打开时也会补上欠下的批次`,
      ],
      okText: "打开并开始补",
    });
    if (!ok) {
      input.checked = false;
      return;
    }
  }
  await saveSummarySettings({ auto_run: true });
  refreshNavDots();
  updateStatusInputs();
  if (!isMasterEnabled()) {
    toast("warning", "后台自动总结已开;记恶总开关关着,打开总开关后才会自动总结");
    return;
  }
  if (open && isBranchUndecided()) {
    toast("warning", "后台自动总结已开;这是还没决定怎么处理的分支聊天,先到「工具与排查 › 重新检查分支收养」选好,本聊天才会自动总结");
    return;
  }
  toast("success", est.count > 0 ? "后台自动总结已开,开始补欠下的批次" : "后台自动总结已开");
  if (open) runSummarizationTask({ force: false }).then(() => refreshAll());
}

async function saveAutomation() {
  const cardEl = el("gm-sum-a");
  const s = getSummarySettings();
  const notes = [];
  const patch = {};
  const fields = [
    ["trigger_interval", "grudge_trigger_interval", "每多少楼总结一次"],
    ["hide_skip_count", "grudge_hide_skip", "总结后保留最近多少楼不隐藏"],
  ];
  for (const [key, id, name] of fields) {
    const lim = LIMITS[key];
    const r = clampInt(el(id)?.value, lim);
    if (r.invalid) {
      el(id).value = s[key];
      notes.push(`「${name}」没填数字,保留原来的 ${s[key]}`);
      continue;
    }
    patch[key] = r.value;
    el(id).value = r.value;
    if (r.clamped) notes.push(`「${name}」可填 ${lim.min}–${lim.max},按 ${r.value} 存`);
  }
  await saveSummarySettings(patch);
  clearDirty(cardEl);
  updateStatusInputs();
  if (notes.length) toast("warning", `已保存。${notes.join(";")}`);
  else toast("success", "自动总结的设置已保存");
}

function enterMetaEdit() {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  metaEditing = true;
  el("in_meta_id").value = getLastSummarizedId();
  el("in_meta_idx").value = getLastSummarizedIndex();
  el("gm-sum-meta-edit").style.display = "";
  el("btn_edit_meta").disabled = true;
  el("in_meta_id").focus();
}

function exitMetaEdit() {
  metaEditing = false;
  const box = el("gm-sum-meta-edit");
  if (box) box.style.display = "none";
  const b = el("btn_edit_meta");
  if (b) b.disabled = false;
  if (el("in_meta_id")) el("in_meta_id").value = chatId() ? getLastSummarizedId() : -1;
  if (el("in_meta_idx")) el("in_meta_idx").value = chatId() ? getLastSummarizedIndex() : 0;
}

async function saveMetaEdit() {
  if (!chatId()) return;
  if (getIsSummarizing()) {
    toast("warning", "正在总结,等这一批写完再改进度");
    return;
  }
  const newId = intOf("in_meta_id");
  const newIdx = intOf("in_meta_idx");
  const f = await gatherFacts();
  const d = describeProgressEdit({
    oldId: f.lastId,
    oldIdx: f.lastIdx,
    newId: newId === null ? NaN : newId,
    newIdx: newIdx === null ? NaN : newIdx,
    latestId: f.latestId,
    slices: f.mine,
    takenIds: f.takenIds,
  });
  if (d.errors.length) {
    toast("warning", d.errors.join(";"));
    return;
  }
  if (!d.changed) {
    toast("info", "进度没变");
    exitMetaEdit();
    return;
  }
  const ok = await confirm({
    title: "修改本聊天的总结进度?",
    items: [`改成:${newId < 0 ? "还没总结过" : `已总结到第 ${newId} 楼`},已写到第 ${newIdx} 批`, ...d.items, "进度以后还能再改"],
    okText: "确认修改",
  });
  if (!ok) return;
  await saveSummaryProgress(newId, newIdx);
  if (d.alignHidden) await alignHiddenToWatermark(newId);
  exitMetaEdit();
  updateStatusInputs();
  refreshManualHint();
  toast("success", `进度已改成:${newId < 0 ? "还没总结过" : `已总结到第 ${newId} 楼`},第 ${newIdx} 批`);
}

async function previewNextBatch() {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  if (getIsSummarizing()) {
    toast("warning", "正在总结,稍后再看");
    return;
  }
  const plan = await planNextAutoBatch();
  const notes = [];
  let start;
  let end;
  switch (plan.state) {
    case "ok":
      start = plan.start;
      end = plan.end;
      notes.push(`下一批:第 ${start}–${end} 楼,写成第 ${plan.index} 批。范围和真正自动总结时一样(末楼是你的发言会退一楼、会对齐到场景断点)。`);
      break;
    case "not_yet":
      if (plan.start > plan.end) {
        toast("info", `没有新楼要总结(已总结到第 ${plan.lastId} 楼,最新是第 ${plan.latestId} 楼)`);
        return;
      }
      start = plan.start;
      end = plan.end;
      notes.push(`还没到总结的时候:要到第 ${plan.target} 楼才总结这一批(还差 ${plan.need} 楼)。下面先按现有的第 ${start}–${end} 楼预览,到时末楼可能有一两楼的出入。`);
      break;
    case "wait_next":
      start = plan.start;
      end = plan.end;
      notes.push(`第 ${plan.target} 楼是 AI 的回复,要等下一楼出现才会总结(防止你还要重新生成这条)。下面按第 ${start}–${end} 楼预览。`);
      break;
    case "empty":
      toast("info", "聊天里还没有楼");
      return;
    default:
      toast("warning", "这次算不出下一批的范围(楼层读不到或范围无效),多几楼再看");
      return;
  }
  if (!plan.autoRun) notes.push("后台自动总结关着:这一批不会自动跑;要现在总结,用「手动总结一段」。");
  if (!isMasterEnabled()) notes.push("记恶总开关关着:现在不会总结。");
  await previewSummary(start, end, plan.index, { title: "看看下一批会发什么", notes });
}

// ---------------------------------------------------------------- 卡B:手动总结一段
function readManualInputs() {
  const idxRaw = String(el("grudge_manual_index")?.value ?? "").trim();
  return {
    start: intOf("grudge_manual_start"),
    end: intOf("grudge_manual_end"),
    idxGiven: idxRaw !== "",
    idx: idxRaw === "" ? null : Number(idxRaw),
  };
}

async function manualPreview() {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  const inp = readManualInputs();
  const f = await gatherFacts();
  const d = describeManualRun({ ...inp, ...f, start: inp.start ?? NaN, end: inp.end ?? NaN });
  if (d.errors.length) {
    toast("warning", d.errors.join(";"));
    return;
  }
  await previewSummary(inp.start, inp.end, d.idx, {
    title: "手动总结预览",
    notes: [`第 ${inp.start}–${inp.end} 楼,写成第 ${d.idx} 批${inp.idxGiven ? "" : "(批号留空 = 接着上一批)"}。`],
  });
}

async function manualRun(button) {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  if (!isMasterEnabled()) return masterOffAlert();
  if (isBranchUndecided()) return branchUndecidedAlert();
  if (getIsSummarizing()) {
    toast("warning", "正在总结别的批次,等它写完再试");
    return;
  }
  const inp = readManualInputs();
  const f = await gatherFacts();
  const d = describeManualRun({ ...inp, ...f, start: inp.start ?? NaN, end: inp.end ?? NaN });
  if (d.errors.length) {
    toast("warning", d.errors.join(";"));
    return;
  }
  const ok = await confirm({
    title: `开始总结第 ${inp.start}–${inp.end} 楼?`,
    items: [...d.items, "写进世界书后不能撤销(之后可以在总结管理里删掉或重新生成)"],
    okText: "开始总结",
  });
  if (!ok) return;
  if (getIsSummarizing()) {
    toast("warning", "正在总结别的批次,等它写完再试");
    return;
  }
  await withBusy(button, async () => {
    const r = await runSummarizationTask({ force: true, customRange: { start: inp.start, end: inp.end }, manualIndex: d.idx, confirmed: true });
    if (r?.reason === "busy") toast("warning", "正在总结别的批次,等它写完再试");
    else if (r?.reason === "master_off") masterOffAlert();
    else if (r?.reason === "rollback") toast("warning", "正在处理删楼后的总结回退,稍后再试");
  });
  fillManualRange();
  refreshAll();
}

// ---------------------------------------------------------------- 预览(卡A「看看下一批会发什么」、卡B「预览要发的内容」)
function segHtml(seg, contextArr) {
  let body;
  if (seg.kind === "context") {
    body = contextArr.length
      ? contextArr
          .map(
            (m) =>
              `<div class="gm-sum-pv-floor"><div class="gm-sum-pv-floor-meta">第 ${esc(m.id)} 楼 · ${m.role === "user" ? "你" : "AI"}${m.skippedRegex ? " " + tag("没清洗", "old") : ""}</div><div class="gm-sum-pv-floor-text">${esc(m.content)}</div></div>`,
          )
          .join("")
      : `<div class="gm-empty">这段范围里没有要总结的内容:可能楼层不够,或者都被「完全不发送你的发言」、清洗规则滤掉了。</div>`;
  } else {
    body = `<div class="gm-pre">${esc(seg.content || "(空)")}</div>`;
  }
  return `<div class="gm-sum-pv-block${seg.auto ? " is-auto" : ""}">
    <div class="gm-sum-pv-title" data-pv-toggle>${tag(ROLE_TEXT[seg.role] || seg.role || "系统")}<span class="gm-grow">${esc(seg.label)}</span>${seg.auto ? tag("自动加", "info") : ""}<span class="gm-unit">${esc(String(seg.content || "").length)} 字</span><i class="fa-solid fa-chevron-down gm-sum-pv-arrow"></i></div>
    <div class="gm-sum-pv-body" style="display:none">${body}</div>
  </div>`;
}

function showPreview(title, html) {
  ensureModals();
  const m = el(PREVIEW_MODAL);
  const t = m?.querySelector(".gm-modal-title");
  if (t) t.textContent = title;
  const b = m?.querySelector(".gm-modal-body");
  if (b) b.innerHTML = html;
  openModal(PREVIEW_MODAL);
}

// 拼出整份要发的内容给你看:用已保存的设置、和真正发送同一个拼法(含代码自动加的三段,毛病 73);不调模型、不写任何东西
async function previewSummary(startId, endId, targetIndex, { title = "要发给总结模型的内容(预览)", notes = [] } = {}) {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  try {
    const msgs = window.TavernHelper?.getChatMessages(`${startId}-${endId}`, { include_swipes: false }) || [];
    const settings = getSummarySettings();
    const contextArr = msgs.length ? processMessagesWithRegex(msgs, settings) : [];
    const segments = await buildSummaryPromptSegments(settings, contextArr, targetIndex, endId, startId, { rebind: false });
    const warns = [];
    if (isDirty("gm-sum-more-prompts")) warns.push("「总结提示词」有改动还没保存:下面按已保存的版本预览(真正总结也用已保存的)。");
    if (isDirty("gm-sum-more-pre")) warns.push("「送去总结前先清洗」有改动还没保存:下面按已保存的规则清洗。");
    const dropped = msgs.length - contextArr.length;
    const html =
      readout([
        { k: "批号", v: esc(`第 ${targetIndex} 批`) },
        { k: "楼层", v: esc(`第 ${startId}–${endId} 楼`) },
        { k: "要总结的楼", v: esc(contextArr.length), small: dropped > 0 ? esc(`共 ${msgs.length} 楼,${dropped} 楼没内容或被滤掉`) : "" },
      ]) +
      notes.map((n) => callout(esc(n))).join("") +
      warns.map((w) => callout(esc(w), "warn")).join("") +
      `<div class="gm-unit gm-sum-pv-tip">点每一块的标题展开。相邻、同一身份的几块,发送时会合成一条消息。标「自动加」的是代码固定加的,不在总结提示词列表里。</div>` +
      `<div class="gm-sum-pv-list">${segments.map((sg) => segHtml(sg, contextArr)).join("") || `<div class="gm-empty">没有要发的内容(总结提示词是空的)</div>`}</div>`;
    showPreview(title, html);
  } catch (e) {
    console.error("[记恶 总结页] 预览出错:", e);
    toast("error", `预览出错:${e?.message || e}`);
  }
}

// ---------------------------------------------------------------- 卡C:总结管理
async function loadHistoryData({ silent = false } = {}) {
  const id = chatId();
  const all = await readSummarySlices();
  if (!all.wbName) {
    if (!silent) alertBox({ title: "还没有总结", text: "本聊天还没有世界书,也就还没有总结。第一次总结时会自动建一本、绑到本聊天。" });
    return null;
  }
  const mine = all.slices.filter((sl) => (sl.source_file ?? sl.entrySource) === id);
  if (!mine.length) {
    if (all.slices.length) {
      if (!silent) await handleForeignSummaries(all.wbName, all.slices);
      return null;
    }
    if (!silent) alertBox({ title: "还没有总结", text: `世界书「${all.wbName}」里还没有记恶写的总结。` });
    return null;
  }
  hist.wbName = all.wbName;
  hist.bound = all.bound;
  hist.items = mine
    .map((sl) => ({
      uid: sl.entryUid,
      entryName: sl.entryName,
      unique_id: uniqueIdOf(sl),
      batch_id: batchIdOf(sl),
      slice_id: sliceIdOf(sl),
      range_start: sl.range_start,
      range_end: sl.range_end,
      tags: Array.isArray(sl.tags) ? sl.tags : [],
      manual: isManualSlice(sl),
      raw: sl,
    }))
    .sort((a, b) => (b.batch_id ?? 0) - (a.batch_id ?? 0) || b.slice_id - a.slice_id);
  hist.batches = new Map();
  const raws = hist.items.map((it) => it.raw);
  for (const it of hist.items) if (!hist.batches.has(it.batch_id)) hist.batches.set(it.batch_id, batchSummary(raws, it.batch_id));
  return hist;
}

// 世界书里有总结、但一段都不属于本聊天(ST 分支或复制聊天带过来的):写清后果再让你选(毛病 100)
async function handleForeignSummaries(wbName, slices) {
  if (isBranchUndecided()) {
    await branchUndecidedAlert();
    return;
  }
  const owners = [...new Set(slices.map((sl) => sl.source_file ?? sl.entrySource).filter(Boolean))];
  const ownerText = owners.length
    ? owners
        .slice(0, 3)
        .map((o) => `「${o}」`)
        .join("、") + (owners.length > 3 ? ` 等 ${owners.length} 个聊天` : "")
    : "别的聊天";
  const isBranch = !!ctx()?.chatMetadata?.main_chat;
  const html = `<div class="gm-dlg-lead">世界书「${esc(wbName)}」里有 ${slices.length} 段总结,但都记在${esc(ownerText)}名下,没有一段属于本聊天。多半是用酒馆的「分支」或「复制聊天」带过来的。</div>
    <ul>
      <li><b>迁到本聊天</b>:把这本世界书里全部总结改记到本聊天名下。如果${esc(ownerText)}还在用这本世界书,回到那边时这些总结就不算它的了(它会像本聊天现在这样看不到总结)。迁完要到「记忆检索」页重新建库,这些总结才能被检索到。</li>
      ${isBranch ? `<li><b>更稳妥的做法</b>:本聊天是分支,到「工具与排查 › 重新检查分支收养」选「收养父线记忆」——那是复制一份给本聊天,父聊天的数据一点不动。</li>` : ""}
      <li>点「取消」什么都不改。</li>
    </ul>`;
  const buttons = [{ value: "cancel", text: "取消" }];
  if (isBranch) buttons.push({ value: "adopt", text: "去分支收养" });
  buttons.push({ value: "migrate", text: "迁到本聊天", kind: "danger" });
  const v = await choose({ title: "这本世界书的总结属于别的聊天,迁到这里?", html, buttons, escValue: "cancel", icon: "fa-code-branch" });
  if (v === "adopt") {
    goToolsAdopt();
    return;
  }
  if (v !== "migrate") return;
  try {
    const n = await migrateSummaryOwnership(wbName, chatId());
    toast("success", `已把 ${n} 段总结迁到本聊天;到「记忆检索」页重新建库后才能被检索到`);
  } catch (e) {
    toast("error", `迁移失败:${e?.message || e}`);
    return;
  }
  const data = await loadHistoryData({ silent: true });
  if (data) {
    renderHistory();
    openModal(HIST_MODAL);
  }
  refreshCounts();
}

async function openHistory() {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  if (!window.TavernHelper) return;
  ensureModals();
  let data = null;
  try {
    data = await loadHistoryData();
  } catch (e) {
    toast("error", `读世界书失败:${e?.message || e}`);
    return;
  }
  if (!data) return;
  hist.page = 1;
  renderHistory();
  openModal(HIST_MODAL);
}

async function reloadHistory() {
  const keepPage = hist.page;
  const data = await loadHistoryData({ silent: true });
  if (!data) {
    closeModal(HIST_MODAL);
    toast("info", "本聊天的总结都删完了");
    refreshCounts();
    return;
  }
  hist.page = Math.min(keepPage, Math.max(1, Math.ceil(hist.items.length / PAGE_SIZE)));
  renderHistory();
  refreshCounts();
}

function renderHistory() {
  const info = el("gm-sum-hist-info");
  if (info) info.textContent = `世界书「${hist.wbName}」· 本聊天 ${hist.items.length} 段总结(${hist.batches.size} 批),新的在上面`;
  const co = el("gm-sum-hist-callout");
  if (co) {
    co.innerHTML = hist.bound
      ? ""
      : callout(
          `这本世界书和本聊天同名,但现在没绑在本聊天上。只是查看不会改绑定;修改、重新生成、新增这些要写这本世界书的操作,会顺手把它绑回本聊天。 <span class="gm-tile-link" id="gm-sum-hist-rebind" role="button" tabindex="0">现在绑回 →</span>`,
          "warn",
        );
  }
  renderHistoryPage();
}

function histRowHtml(it) {
  const b = hist.batches.get(it.batch_id) || { start: null };
  const canRegen = b.start !== null && it.batch_id !== null;
  const range = it.manual ? tag("手工补的", "warn") : Number.isFinite(Number(it.range_start)) && it.range_end !== undefined ? tag(`第 ${it.range_start}–${it.range_end} 楼`) : "";
  const tagsHtml = it.tags.length ? it.tags.map((t) => tag(t, "info")).join(" ") : `<span class="gm-unit">没有标签</span>`;
  const regenTip = canRegen ? "重新生成这一批(调总结模型,整批覆盖)" : "手工补的总结没有对应的楼层,不能重新生成";
  return `<div class="gm-sum-hist" data-unique-id="${esc(it.unique_id)}" data-batch-id="${esc(it.batch_id)}" data-uid="${esc(it.uid)}">
    <div class="gm-sum-hist-head" data-hist-toggle title="存在世界书条目「${esc(it.entryName)}」里">
      <span class="gm-sum-hist-id">${esc(sliceLabel(it.raw))}</span>${range}
      <span class="gm-grow"></span>
      <span class="gm-sum-hist-actions">
        <span class="actions-normal">
          <button type="button" class="gm-btn plain small btn-regen-item" title="${esc(regenTip)}"${canRegen ? "" : " disabled"}><i class="fa-solid fa-rotate"></i></button>
          <button type="button" class="gm-btn plain small btn-edit-item" title="编辑这一段的正文和标签"><i class="fa-solid fa-pen-to-square"></i></button>
          <button type="button" class="gm-btn plain small btn-del-item" title="删除这一段"><i class="fa-solid fa-trash"></i></button>
        </span>
        <span class="actions-editing" style="display:none">
          <button type="button" class="gm-btn primary small btn-save-edit" title="保存修改"><i class="fa-solid fa-check"></i></button>
          <button type="button" class="gm-btn small btn-cancel-edit" title="取消"><i class="fa-solid fa-xmark"></i></button>
        </span>
      </span>
      <i class="fa-solid fa-chevron-right gm-sum-hist-arrow"></i>
    </div>
    <div class="gm-sum-hist-body" data-loaded="false" style="display:none"><span class="gm-unit"><i class="fa-solid fa-circle-notch fa-spin"></i> 读取中…</span></div>
    <div class="gm-sum-hist-tags">
      <div class="tags-view-mode"><i class="fa-solid fa-tags"></i> ${tagsHtml}</div>
      <div class="tags-edit-mode" style="display:none"><input type="text" class="gm-input full tags-input" value="${esc(it.tags.join(", "))}" placeholder="标签,用逗号隔开(中英文逗号都行)"></div>
    </div>
  </div>`;
}

function renderHistoryPage() {
  const box = el("grudge-history-list-container");
  const pager = el("grudge-history-pagination");
  if (!box || !pager) return;
  const maxPage = Math.max(1, Math.ceil(hist.items.length / PAGE_SIZE));
  if (hist.page > maxPage) hist.page = maxPage;
  const items = hist.items.slice((hist.page - 1) * PAGE_SIZE, hist.page * PAGE_SIZE);
  box.innerHTML = items.length ? items.map(histRowHtml).join("") : `<div class="gm-empty">还没有记录</div>`;
  pager.innerHTML =
    maxPage <= 1
      ? ""
      : `<button type="button" class="gm-btn small page-btn" data-action="prev"${hist.page === 1 ? " disabled" : ""}><i class="fa-solid fa-chevron-left"></i></button><span>第 ${hist.page} / ${maxPage} 页</span><button type="button" class="gm-btn small page-btn" data-action="next"${hist.page === maxPage ? " disabled" : ""}><i class="fa-solid fa-chevron-right"></i></button>`;
}

function itemOf(entryEl) {
  const uniqueId = entryEl?.dataset.uniqueId;
  return hist.items.find((x) => String(x.unique_id) === String(uniqueId) && String(x.uid) === String(entryEl?.dataset.uid)) || null;
}

async function ensureLoaded(entryEl) {
  const body = entryEl.querySelector(".gm-sum-hist-body");
  if (body.dataset.loaded === "true") return body.__text ?? body.textContent;
  const it = itemOf(entryEl);
  let text = "";
  try {
    text = await getSummaryTextFromEntry(it?.uid, it?.unique_id, hist.wbName);
  } catch (e) {
    text = `(读取失败:${e?.message || e})`;
  }
  if (text === "(内容标签丢失或为空)") text = "(这一段的文字在条目里找不到,或者是空的)";
  if (text === "(条目已丢失)") text = "(这一段所在的世界书条目找不到了)";
  body.__text = text;
  body.textContent = text;
  body.dataset.loaded = "true";
  return text;
}

function toggleEntry(entryEl, show) {
  const body = entryEl.querySelector(".gm-sum-hist-body");
  const vis = body.style.display !== "none";
  const want = show === undefined ? !vis : show;
  body.style.display = want ? "" : "none";
  entryEl.classList.toggle("is-open", want);
}

async function histEnterEdit(entryEl) {
  const text = await ensureLoaded(entryEl);
  toggleEntry(entryEl, true);
  const body = entryEl.querySelector(".gm-sum-hist-body");
  body.__original = text;
  body.classList.add("editing");
  body.innerHTML = `<textarea class="gm-textarea prose gm-sum-hist-edit" rows="8">${esc(text)}</textarea>`;
  const tagsInput = entryEl.querySelector(".tags-input");
  tagsInput.__original = tagsInput.value;
  entryEl.querySelector(".tags-view-mode").style.display = "none";
  entryEl.querySelector(".tags-edit-mode").style.display = "";
  entryEl.querySelector(".actions-normal").style.display = "none";
  entryEl.querySelector(".actions-editing").style.display = "";
  body.querySelector("textarea")?.focus();
}

function histExitEdit(entryEl, text) {
  const body = entryEl.querySelector(".gm-sum-hist-body");
  body.classList.remove("editing");
  body.__text = text;
  body.textContent = text;
  entryEl.querySelector(".tags-edit-mode").style.display = "none";
  entryEl.querySelector(".tags-view-mode").style.display = "";
  entryEl.querySelector(".actions-editing").style.display = "none";
  entryEl.querySelector(".actions-normal").style.display = "";
}

async function histSaveEdit(entryEl, button) {
  const it = itemOf(entryEl);
  if (!it) return;
  const body = entryEl.querySelector(".gm-sum-hist-body");
  const newText = String(body.querySelector("textarea")?.value ?? "");
  const tagsInput = entryEl.querySelector(".tags-input");
  const tagsStr = String(tagsInput.value || "").trim();
  if (!newText.trim()) {
    toast("warning", "正文不能为空");
    return;
  }
  if (newText === body.__original && tagsStr === String(tagsInput.__original || "").trim()) {
    toast("info", "没有改动");
    histExitEdit(entryEl, body.__original);
    return;
  }
  const newTags = tagsStr
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean);
  await withBusy(button, async () => {
    try {
      await updateSummaryContent(hist.wbName, it.uid, it.unique_id, newText, newTags);
      it.tags = newTags;
      tagsInput.value = newTags.join(", ");
      entryEl.querySelector(".tags-view-mode").innerHTML = `<i class="fa-solid fa-tags"></i> ${newTags.length ? newTags.map((t) => tag(t, "info")).join(" ") : `<span class="gm-unit">没有标签</span>`}`;
      histExitEdit(entryEl, newText);
      toast("success", `${sliceLabel(it.raw)}已保存;会自动重新存进向量库`);
    } catch (e) {
      console.error(e);
      toast("error", `保存失败:${e?.message || e}`);
    }
  });
}

function histCancelEdit(entryEl) {
  const body = entryEl.querySelector(".gm-sum-hist-body");
  const tagsInput = entryEl.querySelector(".tags-input");
  tagsInput.value = tagsInput.__original ?? tagsInput.value;
  histExitEdit(entryEl, body.__original ?? body.__text ?? "");
}

async function histRegen(entryEl) {
  const it = itemOf(entryEl);
  if (!it) return;
  if (!isMasterEnabled()) return masterOffAlert();
  if (isBranchUndecided()) return branchUndecidedAlert();
  if (getIsSummarizing()) {
    toast("warning", "正在总结,稍后再试");
    return;
  }
  const b = hist.batches.get(it.batch_id);
  if (!b || b.start === null) {
    toast("warning", "手工补的总结没有对应的楼层,不能重新生成");
    return;
  }
  const r = getReflectionSettings();
  const vol = Math.ceil(it.batch_id / (Number(r.volume_size) || 4));
  const items = [
    `按第 ${b.start}–${b.end} 楼重新总结,调用一次总结模型`,
    `第 ${it.batch_id} 批现在的 ${b.count} 段会被新内容整批覆盖${b.manualCount ? `(包括手工补的 ${b.manualCount} 段)` : ""},原来的文字和向量一起删掉`,
  ];
  if (getSealedVolumeCount() >= vol) items.push(`第 ${it.batch_id} 批在已封存的第 ${vol} 卷里:写完还会重写这一卷的卷摘要(再调一次总结模型)`);
  items.push("不能撤销");
  const ok = await confirm({ title: `重新生成第 ${it.batch_id} 批?`, items, okText: "重新生成" });
  if (!ok) return;
  closeModal(HIST_MODAL);
  const res = await runSummarizationTask({ force: true, customRange: { start: b.start, end: b.end }, manualIndex: it.batch_id, confirmed: true });
  if (res?.reason === "busy") toast("warning", "正在总结,稍后再试");
  refreshAll();
}

async function histDelete(entryEl) {
  const it = itemOf(entryEl);
  if (!it) return;
  if (getIsSummarizing()) {
    toast("warning", "正在总结,等这一批写完再删");
    return;
  }
  const plan = planSummaryDelete({ batchId: it.batch_id, slices: hist.items.map((x) => x.raw), lastId: getLastSummarizedId() });
  const ragOff = ctx()?.extensionSettings?.grudge_memory_system?.rag?.rag_enabled === false;
  const label = sliceLabel(it.raw);
  const items = [`删掉${label}:世界书里的这段文字,和记忆库里它的向量、关键词索引${ragOff ? "(向量检索现在关着:记忆库那边删不掉,只删世界书里的文字)" : ""}`];
  if (plan.batch.start !== null) {
    items.push(`不勾下面的选项就不退进度:第 ${plan.batch.start}–${plan.batch.end} 楼已经总结过、多半也已隐藏,删掉后这段剧情既不在楼里也不在总结里,自动总结不会补`);
  } else {
    items.push("这是手工补的一段,没有对应的楼层,删了不影响进度");
  }
  if (plan.onlySlice) items.push(`第 ${it.batch_id} 批只有这一段,删完这一批就没有了`);
  items.push("不能撤销");
  let optHtml = "";
  if (plan.canRewind) {
    optHtml = `<label class="gm-checkline gm-sum-del-opt"><input type="checkbox" id="gm-sum-del-rewind">删完把进度退到这一批之前(${plan.rewindTo.id < 0 ? "退回还没总结过" : `第 ${esc(plan.rewindTo.id)} 楼`}),之后重新总结第 ${esc(plan.batch.start)}–${esc(plan.batch.end)} 楼</label>
      <div class="gm-unit gm-sum-del-note">勾了会把第 ${esc(it.batch_id)} 批的 ${esc(plan.batch.count)} 段全删掉(重新总结时整批重写),并解除这些楼的隐藏;下一批从第 ${esc(plan.batch.start)} 楼开始总结。</div>`;
  } else if (plan.reason === "later") {
    optHtml = `<div class="gm-unit gm-sum-del-note">不能顺便退进度:后面还有第 ${esc(plan.laterBatches.slice(0, 5).join("、"))}${plan.laterBatches.length > 5 ? " 等" : ""} 批(总结到第 ${esc(plan.laterEnd)} 楼)。想重写这一批,用「重新生成这一批」。</div>`;
  } else if (plan.reason === "ahead") {
    optHtml = `<div class="gm-unit gm-sum-del-note">这一批在当前进度之后,删了也不用退进度。</div>`;
  }
  const html = `<div class="gm-dlg-lead">会发生这些事:</div><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>${optHtml}`;
  const pending = confirm({ title: `删除${label}?`, html, okText: "删除" });
  let rewind = false;
  const cb = typeof document !== "undefined" ? document.getElementById("gm-sum-del-rewind") : null;
  cb?.addEventListener("change", () => (rewind = cb.checked));
  const res = await pending;
  if (!res) return;
  if (res && typeof res === "object" && "rewind" in res) rewind = !!res.rewind; // 单测钩子 __gmAutoDialog 可以直接给勾选结果
  if (!plan.canRewind) rewind = false;
  const r = await deleteSummaryAndMaybeRewind({
    wbName: hist.wbName,
    entryUid: it.uid,
    uniqueId: it.unique_id,
    batchId: it.batch_id,
    rewind,
    rewindTo: plan.rewindTo,
  });
  if (!r.ok) {
    toast("warning", r.reason === "busy" ? "正在总结,稍后再删" : `没删成(${r.reason})`);
    return;
  }
  toast("success", r.rewound ? `已删掉第 ${it.batch_id} 批,进度退到${plan.rewindTo.id < 0 ? "还没总结过" : `第 ${plan.rewindTo.id} 楼`};之后会重新总结这段` : `已删掉${label}`);
  await reloadHistory();
  updateStatusInputs();
  refreshManualHint();
}

function openAdd() {
  if (isBranchUndecided()) return branchUndecidedAlert();
  el("grudge_add_summary_index").value = "";
  el("grudge_add_summary_content").value = "";
  el("grudge_add_summary_tags").value = "";
  openModal(ADD_MODAL);
  setTimeout(() => el("grudge_add_summary_index")?.focus(), 30);
}

async function confirmAdd(button) {
  if (isBranchUndecided()) return branchUndecidedAlert();
  const indexStr = String(el("grudge_add_summary_index").value || "").trim();
  const content = String(el("grudge_add_summary_content").value || "").trim();
  const tagsStr = String(el("grudge_add_summary_tags").value || "").trim();
  if (!/^\d+_\d+$/.test(indexStr)) {
    toast("warning", "编号要写成「批号_段号」,比如 3_4");
    return;
  }
  const [batchId, sliceId] = indexStr.split("_").map(Number);
  if (batchId < 1 || sliceId < 1) {
    toast("warning", "批号和段号都从 1 开始");
    return;
  }
  if (!content) {
    toast("warning", "总结内容不能为空");
    return;
  }
  const tags = tagsStr
    ? tagsStr
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  await withBusy(button, async () => {
    try {
      const all = await readSummarySlices();
      const dup = all.slices.find((sl) => uniqueIdOf(sl) === indexStr);
      if (dup) {
        toast("error", `第 ${batchId} 批第 ${sliceId} 段已经有了(在条目「${dup.entryName}」里),换一个编号`);
        return;
      }
      const groupSize = Number(getSummarySettings().group_size) || 10;
      await addSingleSummaryItem(indexStr, batchId, sliceId, content, tags, groupSize);
      toast("success", `已写入第 ${batchId} 批第 ${sliceId} 段;正在后台存进向量库`);
      closeModal(ADD_MODAL);
      await reloadHistory();
    } catch (e) {
      console.error(e);
      toast("error", `写入失败:${e?.message || e}`);
    }
  });
}

// ---------------------------------------------------------------- 卡D:卷与画像
async function regenVolumes(button) {
  if (!chatId()) {
    toast("warning", "先打开一个聊天");
    return;
  }
  if (!isMasterEnabled()) return masterOffAlert();
  const r = getReflectionSettings();
  if (r.enabled === false) {
    alertBox({ title: "卷与画像关着", text: "先到「更多设置 › 卷与画像设置」打开「启用卷与画像」并保存。" });
    return;
  }
  const total = getSealedVolumeCount();
  if (total < 1) {
    alertBox({ title: "还没有封存的卷", text: `前 ${r.volume_size} 批写满、写到第 ${Number(r.volume_size) + 1} 批时才会封第一卷,本聊天还没到。` });
    return;
  }
  const ok = await confirm({
    title: "重写本聊天全部卷摘要和画像?",
    items: [
      `会调用总结模型 ${total + 1} 次:每卷一次(共 ${total} 卷),人物画像一次`,
      "已封存的卷摘要和人物画像会被新写的覆盖,不能撤销",
      "某一卷写失败时保留它原来的内容,接着写下一卷",
    ],
    okText: "开始重写",
  });
  if (!ok) return;
  const REASONS = {
    busy: "正在整合记忆(封卷或写画像),稍后再试",
    disabled: "卷与画像没有启用",
    no_volume: "本聊天还没有封存的卷",
    all_failed: "模型没有返回能用的内容,原来的卷和画像没动",
  };
  await withBusy(button, async () => {
    try {
      const res = await regenerateVolumesAndPortrait();
      if (res?.ok) toast("success", `已重写 ${res.volumes}/${res.total} 卷,人物画像${res.portrait ? "已重写" : "没写成,下次封卷时会再试"}`);
      else toast("warning", REASONS[res?.reason] || `没有重写:${res?.reason || "原因不明"}`);
    } catch (e) {
      console.error("[记恶] 重写卷摘要与画像失败", e);
      toast("error", `重写失败:${e?.message || e}`);
    }
  });
  refreshCardD();
}

// ---------------------------------------------------------------- 更多设置:总结提示词
function promptRowHtml(m, i) {
  const handle = `<i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>`;
  if (m.type === "char_info" || m.type === "user_info") {
    const isChar = m.type === "char_info";
    return `<div class="gm-list-row gm-sum-pr" data-idx="${i}" data-kind="${m.type}">${handle}${tag(isChar ? "卡" : "你")}<span class="gm-grow"><b>${isChar ? "带上角色卡信息" : "带上你的人设"}</b> <span class="gm-unit">${isChar ? "把角色卡的描述发给总结模型" : "把你的人设(用户设定)发给总结模型"}</span></span>${sw({ checked: m.enabled !== false, instant: true, title: "开 = 发给总结模型", attrs: { "data-pr": "toggle" } })}</div>`;
  }
  if (m.type === "prev_summaries") {
    const lim = LIMITS.prev_count;
    return `<div class="gm-list-row gm-sum-pr" data-idx="${i}" data-kind="prev_summaries">${handle}${tag("前文")}<span class="gm-grow"><b>带上最近几段总结作参考</b> <span class="gm-unit">按段数算(不是批数);0 = 不带</span></span>${num({ value: Number(m.count) || 0, min: lim.min, max: lim.max, step: 1, instant: true, width: "72px", attrs: { "data-pr": "count" } })}<span class="gm-unit">段</span></div>`;
  }
  if (isContextItem(m)) {
    return `<div class="gm-list-row gm-sum-pr" data-idx="${i}" data-kind="context">${handle}${tag("你")}<span class="gm-grow"><b>要总结的剧情</b> <i class="fa-solid fa-lock gm-sum-lock" title="固定条目:不能删改,只能拖动"></i> <span class="gm-unit">清洗后的楼层原文;发送时前面还会自动加状态快照、每轮概览、检索文风要求三段</span></span></div>`;
  }
  const role = ROLE_TEXT[m.role] ? m.role : "system";
  if (editingIdx === i) {
    return `<div class="gm-list-row gm-sum-pr is-editing" data-idx="${i}" data-kind="normal">
      <div class="gm-sum-pr-line"><i class="fa-solid fa-grip-vertical gm-sum-handle-off"></i>${sel({ options: [["system", "系统"], ["user", "你"], ["assistant", "AI"]], value: role, instant: true, attrs: { "data-pr": "role", title: "以什么身份发送" } })}${txt({ value: m.title || "", placeholder: "条目名称(只给你看,不发给模型)", instant: true, attrs: { "data-pr": "title-input" } })}${btn({ icon: "fa-check", small: true, kind: "primary", title: "确定修改", attrs: { "data-pr": "ok" } })}${btn({ icon: "fa-xmark", small: true, title: "取消", attrs: { "data-pr": "cancel" } })}</div>
      ${area({ value: m.content || "", rows: 5, mono: false, instant: true, placeholder: "条目正文(可以用 {{char}} {{user}} 等宏)", attrs: { "data-pr": "content" } })}
    </div>`;
  }
  const title = m.title ? esc(m.title) : `<span class="gm-unit">未命名条目</span>`;
  const preview = String(m.content || "").trim();
  return `<div class="gm-list-row gm-sum-pr is-normal" data-idx="${i}" data-kind="normal">
    <div class="gm-sum-pr-line">${handle}${tag(ROLE_TEXT[role])}<span class="gm-grow gm-sum-pr-title" data-pr="title" title="点一下编辑">${title}</span>${btn({ icon: "fa-pen", small: true, kind: "plain", title: "编辑", attrs: { "data-pr": "edit" } })}${btn({ icon: "fa-trash", small: true, kind: "plain", title: "删除", attrs: { "data-pr": "del" } })}</div>
    <div class="gm-sum-pr-preview">${preview ? esc(preview.length > 160 ? preview.slice(0, 160) + "…" : preview) : `<span class="gm-unit">(空)</span>`}</div>
  </div>`;
}

function renderPromptList() {
  const box = el("grudge_prompt_list");
  if (!box) return;
  box.innerHTML = promptDraft.length ? promptDraft.map((m, i) => promptRowHtml(m, i)).join("") : `<div class="gm-list-empty">还没有条目</div>`;
  initPromptSortable(box);
}

function initPromptSortable(box) {
  const $box = window.$ ? $(box) : null;
  if (!$box || typeof $box.sortable !== "function") return;
  if ($box.data("ui-sortable")) $box.sortable("destroy");
  if (editingIdx !== null) return; // 有一条在编辑时不让拖(拖完要重画,编辑框里没确定的字会丢)
  $box.sortable({
    handle: ".gm-handle",
    items: "> .gm-sum-pr",
    tolerance: "pointer",
    stop() {
      const next = [];
      $box.children(".gm-sum-pr").each(function () {
        const m = promptDraft[Number(this.dataset.idx)];
        if (m) next.push(m);
      });
      if (next.length === promptDraft.length) promptDraft = next;
      editingIdx = null;
      markDirty(el("gm-sum-more-prompts"));
      renderPromptList();
    },
  });
}

function promptsDirty() {
  markDirty(el("gm-sum-more-prompts"));
}

function bindPromptList() {
  const box = el("grudge_prompt_list");
  if (!box) return;
  box.addEventListener("change", (e) => {
    const t = e.target;
    const rowEl = t.closest?.(".gm-sum-pr");
    if (!rowEl) return;
    const m = promptDraft[Number(rowEl.dataset.idx)];
    if (!m) return;
    if (t.dataset.pr === "toggle") {
      m.enabled = t.checked;
      promptsDirty();
    } else if (t.dataset.pr === "count") {
      const r = clampInt(t.value, LIMITS.prev_count);
      m.count = r.invalid ? 0 : r.value;
      t.value = m.count;
      promptsDirty();
    }
  });
  box.addEventListener("click", async (e) => {
    const t = e.target.closest?.("[data-pr]");
    if (!t) return;
    const rowEl = t.closest(".gm-sum-pr");
    const idx = Number(rowEl?.dataset.idx);
    const m = promptDraft[idx];
    if (!m) return;
    const act = t.dataset.pr;
    if (act === "edit" || act === "title") {
      if (editingIdx !== null && editingIdx !== idx) {
        toast("warning", "先把正在编辑的那一条点 ✓ 确定或 ✗ 取消");
        return;
      }
      editingIdx = idx;
      renderPromptList();
      box.querySelector(`.gm-sum-pr[data-idx="${idx}"] [data-pr="content"]`)?.focus();
    } else if (act === "cancel") {
      editingIdx = null;
      renderPromptList();
    } else if (act === "ok") {
      const role = rowEl.querySelector('[data-pr="role"]')?.value || "system";
      const title = String(rowEl.querySelector('[data-pr="title-input"]')?.value || "").trim();
      const content = String(rowEl.querySelector('[data-pr="content"]')?.value ?? "");
      promptDraft[idx] = { ...m, role, title, content };
      editingIdx = null;
      promptsDirty();
      renderPromptList();
    } else if (act === "del") {
      const ok = await confirm({
        title: "删除这条总结提示词?",
        items: [`条目:${m.title || "未命名条目"}`, "点这一节的「保存」后才真正删掉;保存之后找不回"],
        okText: "删除",
      });
      if (!ok) return;
      const at = promptDraft.indexOf(m);
      if (at >= 0) promptDraft.splice(at, 1);
      editingIdx = null;
      promptsDirty();
      renderPromptList();
    }
  });
  // 拖动把手里的输入框不能触发拖动
  box.addEventListener("mousedown", (e) => {
    if (e.target.closest?.("textarea, input, select")) e.stopPropagation();
  });
}

async function savePrompts() {
  if (editingIdx !== null) {
    toast("warning", "有一条还在编辑:先点 ✓ 确定或 ✗ 取消,再保存");
    return;
  }
  await saveSummarySettings({ summary_messages: structuredClone(promptDraft) });
  promptDraft = structuredClone(getSummarySettings().summary_messages || []);
  renderPromptList();
  clearDirty(el("gm-sum-more-prompts"));
  toast("success", "总结提示词已保存");
}

function exportPrompts() {
  try {
    const blob = new Blob([JSON.stringify(promptDraft, null, 4)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `grudge_summary_prompts_${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast("success", isDirty("gm-sum-more-prompts") ? "已导出(导出的是列表里现在的内容,其中有改动还没保存)" : "已导出总结提示词");
  } catch (e) {
    console.error(e);
    toast("error", `导出失败:${e?.message || e}`);
  }
}

async function importPromptsFile(input) {
  const file = input.files?.[0];
  if (!file) return;
  let text = "";
  try {
    text = await file.text();
  } catch (e) {
    toast("error", "读文件失败");
    input.value = "";
    return;
  }
  input.value = ""; // 同一个文件可以再选一次
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    toast("error", `不是合法的 JSON:${e.message}`);
    return;
  }
  const n = normalizeImportedPrompts(json);
  if (n.error) {
    toast("error", n.error);
    return;
  }
  const items = ["现在的总结提示词会被这份文件整份替换(这一节没保存的改动也会丢掉)", `文件里有 ${n.items.length - (n.addedContext ? 1 : 0)} 条`];
  if (n.dropped) items.push(`有 ${n.dropped} 项不是条目,会跳过`);
  if (n.addedContext) items.push("文件里没有「要总结的剧情」那一条({{context}}),导入时自动补在末尾");
  if (n.missingSpecial.length) items.push(`文件里没有${n.missingSpecial.map((t) => SPECIAL_NAME[t]).join("、")},会自动补上`);
  items.push("建议先点「导出」备份现在的;导入后不能撤销");
  const ok = await confirm({ title: "导入会替换全部总结提示词,继续?", items, okText: "导入" });
  if (!ok) return;
  await saveSummarySettings({ summary_messages: n.items });
  promptDraft = structuredClone(getSummarySettings().summary_messages || []);
  editingIdx = null;
  renderPromptList();
  clearDirty(el("gm-sum-more-prompts"));
  toast("success", "总结提示词已导入并保存");
}

// ---------------------------------------------------------------- 更多设置:两组清洗规则、卷与画像设置
async function savePreprocess() {
  await saveSummarySettings({
    regex_strings: structuredClone(preDraft),
    skip_layer_zero: !!el("grudge_skip_layer_zero")?.checked,
    regex_skip_user: !!el("grudge_regex_skip_user")?.checked,
  });
  clearDirty(el("gm-sum-more-pre"));
  toast("success", "送去总结前的清洗设置已保存");
}

async function savePostprocess() {
  await saveSummarySettings({ output_regex: structuredClone(postDraft) });
  clearDirty(el("gm-sum-more-post"));
  toast("success", "模型回复的清洗规则已保存");
}

async function onExcludeUserChange(input) {
  const on = input.checked;
  if (!chatId()) {
    input.checked = !on;
    toast("warning", "先打开一个聊天:这一项只管当前聊天");
    return;
  }
  const r = await saveSummarySettings({ exclude_user: on });
  if (!r.savedLocal?.length) {
    input.checked = !on;
    toast("warning", "没存上:没有打开聊天");
    return;
  }
  toast("info", on ? "本聊天总结时不再发送你的发言(只管这个聊天)" : "本聊天总结时会带上你的发言(只管这个聊天)");
}

async function saveRefl() {
  const cur = getReflectionSettings();
  const patch = { enabled: !!el("gm-sum-refl-enabled")?.checked };
  const notes = [];
  const fields = [
    ["volume_size", "gm-sum-refl-volume-size", "几批总结封成一卷"],
    ["keep_resident_volumes", "gm-sum-refl-keep", "常驻最近几卷"],
    ["max_chars", "gm-sum-refl-max-chars", "人物画像最多多少字"],
    ["portrait_per_character", "gm-sum-refl-per-char", "画像里每个角色最多多少字"],
  ];
  for (const [key, id, name] of fields) {
    const lim = LIMITS[key];
    const r = clampInt(el(id)?.value, lim);
    if (r.invalid) {
      el(id).value = cur[key];
      notes.push(`「${name}」没填数字,保留原来的 ${cur[key]}`);
      continue;
    }
    patch[key] = r.value;
    el(id).value = r.value;
    if (r.clamped) notes.push(`「${name}」可填 ${lim.min}–${lim.max},按 ${r.value} 存`);
  }
  if (patch.volume_size !== undefined && patch.volume_size !== Number(cur.volume_size)) {
    const ok = await confirm({
      title: "改「几批总结封成一卷」?",
      items: [
        `对所有聊天生效:每 ${cur.volume_size} 批一卷 → 每 ${patch.volume_size} 批一卷`,
        "已经封过卷的聊天,旧卷不会重新划分;之后封新卷按新批数算,新卷覆盖的批次可能和旧卷重叠",
        "想让某个聊天的已封卷也按新批数重写:打开那个聊天,点「卷与画像」卡的「按当前规则重写卷摘要与画像」",
      ],
      okText: "保存",
    });
    if (!ok) return;
  }
  saveReflectionSettings(patch);
  clearDirty(el("gm-sum-more-refl"));
  refreshCardD();
  if (notes.length) toast("warning", `已保存。${notes.join(";")}`);
  else toast("success", "卷与画像设置已保存");
}

function openReflSettings() {
  const m = el("gm-sum-more");
  if (m) m.open = true;
  setTimeout(() => el("gm-sum-more-refl")?.scrollIntoView({ block: "start", behavior: "smooth" }), 30);
}

// ---------------------------------------------------------------- 事件绑定
function on(id, ev, fn) {
  el(id)?.addEventListener(ev, fn);
}

function bindPage() {
  // 卡A
  on("grudge_auto_run", "change", (e) => onAutoRunChange(e.target));
  on("grudge-btn-save-automation", "click", () => saveAutomation());
  on("grudge-btn-simulate-trigger", "click", () => previewNextBatch());
  on("btn_edit_meta", "click", () => enterMetaEdit());
  on("btn_cancel_meta", "click", () => exitMetaEdit());
  on("btn_save_meta", "click", () => saveMetaEdit());
  // 卡B
  on("grudge-btn-manual-preview", "click", () => manualPreview());
  on("grudge-btn-manual-run", "click", (e) => manualRun(e.currentTarget));
  // 卡C
  on("grudge-btn-view-history", "click", () => openHistory());
  // 卡D
  on("grudge-btn-regen-volumes", "click", (e) => regenVolumes(e.currentTarget));
  on("gm-sum-d-settings", "click", () => openReflSettings());
  on("gm-sum-d-settings", "keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openReflSettings();
    }
  });
  // 更多设置 › 总结提示词
  renderPromptList();
  bindPromptList();
  on("grudge-btn-add-msg", "click", () => {
    if (editingIdx !== null) {
      toast("warning", "先把正在编辑的那一条点 ✓ 确定或 ✗ 取消");
      return;
    }
    promptDraft.unshift({ role: "system", title: "新条目", content: "" });
    editingIdx = 0;
    promptsDirty();
    renderPromptList();
    el("grudge_prompt_list")?.querySelector('.gm-sum-pr[data-idx="0"] [data-pr="content"]')?.focus();
  });
  on("grudge-btn-export-prompts", "click", () => exportPrompts());
  on("grudge-btn-import-prompts", "click", () => el("grudge_import_prompt_file")?.click());
  on("grudge_import_prompt_file", "change", (e) => importPromptsFile(e.target));
  on("gm-sum-prompts-save", "click", () => savePrompts());
  // 更多设置 › 送去总结前先清洗(列表上的改动只进暂存,点保存才写设置)
  preList = new RegexListComponent(
    "grudge_regex_list_pre",
    () => preDraft,
    (arr) => {
      preDraft = arr;
      markDirty(el("gm-sum-more-pre"));
    },
  );
  preList.render();
  on("grudge_btn_open_regex_modal_pre", "click", () => preList.promptAdd("送去总结前"));
  on("grudge_exclude_user", "change", (e) => onExcludeUserChange(e.target));
  on("grudge-btn-save-preprocess", "click", () => savePreprocess());
  // 更多设置 › 模型回复不是 JSON 时的清洗(以前保存回调写错函数名,列表上点什么都报错,毛病 29)
  postList = new RegexListComponent(
    "grudge_regex_list_post",
    () => postDraft,
    (arr) => {
      postDraft = arr;
      markDirty(el("gm-sum-more-post"));
    },
  );
  postList.render();
  on("grudge_btn_open_regex_modal_post", "click", () => postList.promptAdd("模型回复不是 JSON 时"));
  on("grudge-btn-save", "click", () => savePostprocess());
  // 更多设置 › 卷与画像设置
  on("gm-sum-refl-save", "click", () => saveRefl());
}

function bindModals() {
  // 总结管理
  on("grudge-btn-refresh-list", "click", () => {
    hist.page = 1; // 刷新 = 重读世界书,回到第 1 页
    reloadHistory();
  });
  on("grudge-btn-open-add-modal", "click", () => openAdd());
  el("gm-sum-hist-callout")?.addEventListener("click", async (e) => {
    if (!e.target.closest?.("#gm-sum-hist-rebind")) return;
    try {
      const name = await rebindSameNameWorldbook();
      if (name) toast("success", `已把「${name}」绑回本聊天`);
      await reloadHistory();
    } catch (err) {
      toast("error", `绑回失败:${err?.message || err}`);
    }
  });
  el("grudge-history-pagination")?.addEventListener("click", (e) => {
    const b = e.target.closest?.(".page-btn");
    if (!b || b.disabled) return;
    hist.page += b.dataset.action === "prev" ? -1 : 1;
    renderHistoryPage();
  });
  el("grudge-history-list-container")?.addEventListener("click", async (e) => {
    const entryEl = e.target.closest?.(".gm-sum-hist");
    if (!entryEl) return;
    const button = e.target.closest("button");
    if (button) {
      e.stopPropagation();
      if (button.disabled) return;
      if (button.classList.contains("btn-edit-item")) return histEnterEdit(entryEl);
      if (button.classList.contains("btn-cancel-edit")) return histCancelEdit(entryEl);
      if (button.classList.contains("btn-save-edit")) return histSaveEdit(entryEl, button);
      if (button.classList.contains("btn-regen-item")) return histRegen(entryEl);
      if (button.classList.contains("btn-del-item")) return histDelete(entryEl);
      return;
    }
    if (!e.target.closest("[data-hist-toggle]")) return;
    if (entryEl.querySelector(".gm-sum-hist-body")?.classList.contains("editing")) return;
    const body = entryEl.querySelector(".gm-sum-hist-body");
    const show = body.style.display === "none";
    toggleEntry(entryEl, show);
    if (show) await ensureLoaded(entryEl);
  });
  // 新增一条总结
  on("grudge-btn-cancel-add", "click", () => closeModal(ADD_MODAL));
  on("grudge-btn-confirm-add", "click", (e) => confirmAdd(e.currentTarget));
  // 预览:点块标题展开 / 收起
  el(PREVIEW_MODAL)?.addEventListener("click", (e) => {
    const t = e.target.closest?.("[data-pv-toggle]");
    if (!t) return;
    const body = t.nextElementSibling;
    if (!body) return;
    const show = body.style.display === "none";
    body.style.display = show ? "" : "none";
    t.parentElement?.classList.toggle("is-open", show);
  });
}

// 关面板时(没保存的改动已经确认丢掉,或者本来就没有):全局卡和「更多设置」各节回到已保存的值,
// 免得下次打开时框里还是没保存的内容、却没有「有改动未保存」的提示
function resetGlobalCardsFromSaved() {
  if (!el("gm-sum-a")) return;
  const s = getSummarySettings();
  if (el("grudge_trigger_interval")) el("grudge_trigger_interval").value = s.trigger_interval;
  if (el("grudge_hide_skip")) el("grudge_hide_skip").value = s.hide_skip_count;
  if (el("grudge_skip_layer_zero")) el("grudge_skip_layer_zero").checked = s.skip_layer_zero !== false;
  if (el("grudge_regex_skip_user")) el("grudge_regex_skip_user").checked = s.regex_skip_user !== false;
  promptDraft = structuredClone(s.summary_messages || []);
  editingIdx = null;
  renderPromptList();
  preDraft = structuredClone(s.regex_strings || []);
  preList?.render();
  postDraft = structuredClone(s.output_regex || []);
  postList?.render();
  const r = getReflectionSettings();
  if (el("gm-sum-refl-enabled")) el("gm-sum-refl-enabled").checked = r.enabled !== false;
  if (el("gm-sum-refl-volume-size")) el("gm-sum-refl-volume-size").value = r.volume_size;
  if (el("gm-sum-refl-keep")) el("gm-sum-refl-keep").value = r.keep_resident_volumes;
  if (el("gm-sum-refl-max-chars")) el("gm-sum-refl-max-chars").value = r.max_chars;
  if (el("gm-sum-refl-per-char")) el("gm-sum-refl-per-char").value = r.portrait_per_character;
  for (const id of ["gm-sum-a", "gm-sum-more-prompts", "gm-sum-more-pre", "gm-sum-more-post", "gm-sum-more-refl"]) clearDirty(el(id));
  exitMetaEdit();
}

function bindGlobal() {
  if (globalBound) return;
  globalBound = true;
  onPageShow("summary", () => refreshAll());
  onPanelClosed(() => resetGlobalCardsFromSaved());
  // 总结写完、删楼回退、分支收养等改了进度时(saveSummaryProgress 派发)
  document.addEventListener("grudge_progress_updated", () => updateStatusInputs());
  document.addEventListener("grudge_summary_written", () => {
    if (isPageVisible("summary")) {
      refreshCounts();
      refreshCardD();
      refreshManualHint();
    }
  });
}

// ---------------------------------------------------------------- 对外入口
// 可以重复调用(切聊天时 index.js 会再调):第一次画整页;之后只按当前聊天刷新"本聊天"的卡和读数,
// 全局卡不重画(没保存的改动留着)
export function initSummarySettings() {
  const root = document.getElementById("tab-summary");
  if (!root) return;
  if (!rendered || !el("gm-sum-a")) {
    if (cleanupLegacyGlobalSummaryKeys()) {
      try {
        SillyTavern.getContext().saveSettingsDebounced?.();
      } catch (e) {
        /* 存不了下次再存 */
      }
    }
    const s = getSummarySettings();
    promptDraft = structuredClone(s.summary_messages || []);
    preDraft = structuredClone(s.regex_strings || []);
    postDraft = structuredClone(s.output_regex || []);
    editingIdx = null;
    metaEditing = false;
    root.innerHTML = pageHtml(s);
    ensureModals();
    bindPage();
    bindGlobal();
    rendered = true;
    lastChatKey = undefined;
  }
  cleanupLegacyChatAutoRun();
  refreshChatScoped();
}

// index.js 在切聊天后调用:清掉旧聊天残留的单聊天「后台自动总结」开关,刷新本聊天的卡和读数(不碰全局卡)
export function refreshAutomationUI() {
  cleanupLegacyChatAutoRun();
  if (!el("gm-sum-a")) return;
  refreshChatScoped();
}
