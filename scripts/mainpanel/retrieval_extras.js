// 记忆检索页的两块(2026-11-28 从旧「实验性功能」页拆出来):
//  · 检索前后的额外步骤:思考引擎、净化滤层(rag.js 放进记忆检索页「更多设置」里)
//  · 检索实验室:输入任意一句话直接打两路检索,看命中和分数(rag.js 放进卡E「看看检索效果」里)
// 各返回 HTML 字符串,由记忆检索页(scripts/rag.js)决定放哪;bindRetrievalExtras() 绑事件(只绑一次)。
// initRetrievalExtras() 只绑事件:两块已经由 rag.js 放好,#tab-retrieval-extras 留空。
import { esc, row, sw, sel, num, area, btn, sec, toast } from "./kit.js";
import { getThinkSettings, saveThinkSettings, getRefineSettings, saveRefineSettings } from "../think_engine.js";
import { queryDual } from "../rag_logic.js";
import { getKbSearchPayload } from "../knowledge.js";
import { getBm25BackendConfig } from "../bm25_logic.js";
import { getSmartCollectionId, isMasterEnabled } from "../utils.js";

const MODEL_OPTIONS = [
  ["status", "状态模型"],
  ["llm", "总结模型"],
];
const REFINE_MIN = 2;
const REFINE_MAX = 30;

// 「更多设置 › 检索前后的额外步骤」的内容(小节标题 + 六行)
export function extrasSectionHtml() {
  const think = getThinkSettings();
  const refine = getRefineSettings();
  return (
    sec({
      title: "检索前后的额外步骤",
      scope: "global",
      desc: "两个步骤都要多调一次模型、多等一会儿;出错时自动跳过,检索照常。",
      id: "gm-ret-extras",
    }) +
    row({
      label: "检索前先想一想(思考引擎)",
      desc: "每轮检索前,让模型看当前状态和最近几轮对话,想出这轮要找什么、用哪些关键词,再拿去检索。",
      ctrl: sw({ id: "grudge-think-enable", checked: think.enabled !== false, instant: true }),
    }) +
    row({
      label: "用哪个模型想",
      desc: "在「模型接口」页设置这两个模型。",
      ctrl: sel({ id: "grudge-think-channel", options: MODEL_OPTIONS, value: think.channel || "status", instant: true }),
    }) +
    row({
      label: "想出的方向也加进按意思找的检索词",
      desc: "想出的关键词总会加进按关键词找;这个开关决定要不要把方向和关键词也加进按意思找(向量)的检索词。",
      ctrl: sw({ id: "grudge-think-feedvec", checked: think.feed_vector !== false, instant: true }),
    }) +
    row({
      label: "放进提示词前筛一遍(净化滤层)",
      desc: "找到的记忆放进提示词前,让模型去掉和这轮无关的、压缩啰嗦的;时间、批次、人名原样保留,拿不准的保留原文。记恶的记忆本来就是摘要,收益有限,所以缺省关。",
      ctrl: sw({ id: "grudge-refine-enable", checked: refine.enabled === true, instant: true }),
    }) +
    row({
      label: "至少找到几段才筛",
      desc: `找到的段数少于这个数就不筛(不值得多调一次模型)。可填 ${REFINE_MIN}–${REFINE_MAX}。`,
      ctrl: num({ id: "grudge-refine-min", value: clampRefineMin(refine.min_slices), min: REFINE_MIN, max: REFINE_MAX, step: 1, unit: "段", instant: true }),
    }) +
    row({
      label: "筛选用哪个模型",
      desc: "以前固定用状态模型,现在可以选。",
      ctrl: sel({ id: "grudge-refine-channel", options: MODEL_OPTIONS, value: refine.channel || "status", instant: true }),
    })
  );
}

function clampRefineMin(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return 4;
  return Math.min(REFINE_MAX, Math.max(REFINE_MIN, n));
}

// 卡E「看看检索效果」里的检索实验室(一行设置的样子,放在卡里;不再自己包一张卡)
export function labCardHtml() {
  return `<div id="gm-ret-lab">${row({
    label: "检索实验室",
    scope: "once",
    stack: true,
    desc: "输入任意一句话,看看两路检索各找到哪些记忆、分数多少。只是看看:不写回响、不影响轮换,也不放进提示词。",
    ctrl: `${area({ id: "grudge-lab-query", rows: 2, mono: false, placeholder: "输入要测试的一句话(同时当作按意思找和按关键词找的检索词)", instant: true })}
      <div class="gm-btns" style="margin-top:8px">${btn({ id: "grudge-lab-run", text: "试一试", icon: "fa-play", kind: "primary", small: true })}<span id="grudge-lab-stats" class="gm-unit"></span></div>
      <div id="grudge-lab-results" class="gm-lab-results"></div>`,
  })}</div>`;
}

// 换聊天时清掉上一个聊天的实验结果(输入框里的话留着)
export function clearLabResults() {
  const out = document.getElementById("grudge-lab-results");
  if (out) out.innerHTML = "";
  const stats = document.getElementById("grudge-lab-stats");
  if (stats) stats.textContent = "";
}

const TYPE_TEXT = { bm25: "按关键词", vector: "按意思", hybrid: "两路都中", both: "两路都中" };

function hitHtml(it, i) {
  const score =
    it.rerank_score != null
      ? `重排分 ${Number(it.rerank_score).toFixed(3)}`
      : it.score != null
        ? `分数 ${Number(it.score).toFixed(3)}`
        : "没有分数";
  const type = TYPE_TEXT[String(it.type || "").toLowerCase()] || String(it.type || "");
  const src = String(it.source || it.doc_name || "");
  const idx = it.index ?? it.chunk_index ?? "";
  const full = String(it.text || "");
  const text = full.length > 200 ? full.slice(0, 200) + "…" : full;
  return `<div class="gm-hit">
    <div class="gm-hit-meta"><span class="gm-hit-rank">#${i + 1}</span><span class="gm-hit-score">${esc(score)}</span>${type ? `<span class="gm-tag">${esc(type)}</span>` : ""}<span class="gm-hit-src">${esc(src)}${idx !== "" ? ` · 第 ${esc(idx)} 段` : ""}</span></div>
    <div class="gm-hit-text">${esc(text)}</div>
  </div>`;
}

async function runLab() {
  if (!isMasterEnabled()) {
    toast("warning", "记恶总开关关着,检索实验室用不了");
    return;
  }
  const q = String($("#grudge-lab-query").val() || "").trim();
  if (!q) {
    toast("warning", "先输入一句要测试的话");
    return;
  }
  const $btn = $("#grudge-lab-run");
  const $stats = $("#grudge-lab-stats");
  const $out = $("#grudge-lab-results");
  $btn.prop("disabled", true);
  $stats.text("检索中…");
  try {
    const ctx = SillyTavern.getContext();
    const extSettings = ctx.extensionSettings?.grudge_memory_system || {};
    const bm25Settings = extSettings.bm25 || {};
    const currentChatId = getSmartCollectionId();
    const extraChatFiles = ctx.chatMetadata?.["grudge_rag_active_files"] || [];
    const dictMapping = bm25Settings.dict_mapping || {};
    const bm25Configs = { chat: [], kb: [], chat_top_k: bm25Settings.search_top_k || 3 };
    const pushChat = (dbId) => {
      if (!dbId) return;
      const dictName = dictMapping[dbId]?.dict || bm25Settings.current_dict || "default_dict";
      const cfg = getBm25BackendConfig(dictName);
      if (cfg.enabled) bm25Configs.chat.push({ dbId, dictionary: cfg.dictionary });
    };
    pushChat(currentChatId);
    extraChatFiles.forEach((id) => {
      if (id !== currentChatId) pushChat(id);
    });
    const kbPayload = getKbSearchPayload();
    bm25Configs.kb = kbPayload.bm25ConfigsKb || [];

    // 实验室语义:不做接力排除(excludeIds 空 = 全库真实排序),skipEcho 只读不写回响;轮换记账只在拦截器,天然不受影响
    const res = await queryDual({
      searchText: q,
      bm25SearchText: q,
      currentChatId,
      extraChatFiles,
      excludeIds: [],
      isSilent: true,
      skipEcho: true,
      bm25Configs,
      kbPayload,
    });

    const chatHits = res?.merged_chat_results || [];
    const kbHits = res?.merged_kb_results || [];
    $stats.text(`聊天记忆 ${chatHits.length} 段 · 知识库 ${kbHits.length} 段`);
    const none = `<div class="gm-empty">没有找到</div>`;
    $out.html(
      `<div class="gm-sec-title" style="margin:6px 0 4px">聊天记忆(全库排序,不排除最近放过的)</div>` +
        (chatHits.map(hitHtml).join("") || none) +
        `<div class="gm-sec-title" style="margin:12px 0 4px">知识库</div>` +
        (kbHits.map(hitHtml).join("") || none),
    );
  } catch (e) {
    $stats.text("失败");
    $out.html(`<div class="gm-callout danger"><i class="fa-solid fa-triangle-exclamation"></i><div>${esc(e?.message || String(e))}</div></div>`);
  } finally {
    $btn.prop("disabled", false);
  }
}

// 事件用委托挂在 document 上:记忆检索页重画这两块 HTML 后不用重绑
let bound = false;
export function bindRetrievalExtras() {
  if (bound) return;
  bound = true;
  $(document).on("change", "#grudge-think-enable", function () {
    const on = $(this).prop("checked");
    saveThinkSettings({ enabled: on });
    toast("info", on ? "检索前会先想一想(思考引擎已开)" : "思考引擎已关");
  });
  $(document).on("change", "#grudge-think-channel", function () {
    saveThinkSettings({ channel: $(this).val() });
  });
  $(document).on("change", "#grudge-think-feedvec", function () {
    saveThinkSettings({ feed_vector: $(this).prop("checked") });
  });
  $(document).on("change", "#grudge-refine-enable", function () {
    const on = $(this).prop("checked");
    saveRefineSettings({ enabled: on });
    toast("info", on ? "放进提示词前会先筛一遍(净化滤层已开)" : "净化滤层已关");
  });
  $(document).on("change", "#grudge-refine-min", function () {
    const v = clampRefineMin($(this).val());
    $(this).val(v); // 框里显示的就是存下的值
    saveRefineSettings({ min_slices: v });
  });
  $(document).on("change", "#grudge-refine-channel", function () {
    saveRefineSettings({ channel: $(this).val() });
  });
  $(document).on("click", "#grudge-lab-run", () => runLab());
}

// 两块已经由 rag.js 放进卡E 和「更多设置」;这里只绑事件(#tab-retrieval-extras 留空)
export function initRetrievalExtras() {
  bindRetrievalExtras();
}
