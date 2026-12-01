// @ts-nocheck
// 记忆检索页(2026-11-28 面板重做,R1)的小部件:
//  · 检索策略分区(分几路额外找、按剧情日期、五路表)—— 存本卡,保存在 rag.js
//  · 按意思找的检索词条目列表(最近几楼 + 固定文字)
//  · 本聊天的向量库列表
//  · 检索词预览、状态映射规则 / 周期事件 / 节日三个弹窗
// 弹窗里的改动一律先改暂存副本,点「确认修改」才写本卡;关掉或「取消」就放弃(毛病 16、43)。
// 弹窗确认后只刷新五路表里的标签,不重画数量框(毛病 17)。
import { getChatRagFiles, getStrategyView, writeCardStrategy, getCardContext, showRetModal } from "./rag.js";
import { embedBadgePlaceholder, fillEmbedBadges } from "./db_api.js";
import { applyRegexRules, processMacros, getSmartCollectionId, reportIncident } from "./utils.js";
import { esc, tag, sw, num, btn, row, subRows, callout, readout, confirm, toast, closeModal } from "./mainpanel/kit.js";
import { getEffectiveSettings } from "./rag_logic.js";
import {
  NUM_SPEC,
  readNum,
  RULE_OPS,
  cleanRules,
  rulesLabels,
  holidayDateOk,
  cleanHoliday,
  legacyHolidayCount,
  periodDateOk,
  cleanPeriodEvent,
  periodEventsFromLegacy,
  buildVectorQueryPreview,
} from "./rag_panel_logic.js";

const ROLE_TEXT = { system: "系统", user: "你", assistant: "AI" };
const OP_TEXT = Object.fromEntries(RULE_OPS);
const $q = (sel, root = document) => root.querySelector(sel);

function badges(arr) {
  return arr && arr.length ? arr.map((t) => tag(t)).join(" ") : `<span class="gm-unit">(没有)</span>`;
}

function noCardToast() {
  toast("warning", "现在没有选角色卡(群聊或没打开聊天),检索策略改不了");
}

// ==========================================
// 1. 检索策略分区(本卡)
// ==========================================
function strategyNoteHtml(info) {
  if (!info) return callout("现在没有选角色卡(群聊或没打开聊天):下面显示的是检索时实际用的策略,这里改不了。", "warn");
  if (!info.hasOwn) return callout(`「${esc(info.name || "这张卡")}」还没单独存过检索策略,现在用的是默认策略;改了点「保存到本卡」才写进卡。`);
  return "";
}

function strategyTableHtml(ss, periodLabels, holidayLabels, dis) {
  const d = dis ? { disabled: true } : undefined;
  const cnt = (id, v) => num({ id, value: v, min: NUM_SPEC.strategy_count.min, max: NUM_SPEC.strategy_count.max, step: 1, width: "72px", attrs: d });
  return `<table class="gm-table gm-ret-strat-table">
    <thead><tr><th>哪一路</th><th>标签</th><th>设置</th><th class="gm-ret-num">找几条</th></tr></thead>
    <tbody>
      <tr id="rag_row_important"><td><b>重要</b><div class="gm-unit">带这些标签的(逗号分开)</div></td>
        <td><input type="text" class="gm-input tag-input" value="${esc(ss.important.labels.join(", "))}" placeholder="Important" title="逗号分开;空着按 Important"${dis ? " disabled" : ""}></td>
        <td class="gm-unit">—</td><td class="gm-ret-num">${cnt("rag_strat_imp_count", ss.important.count)}</td></tr>
      <tr id="rag_row_status"><td><b>状态</b><div class="gm-unit">规则命中、或最近几楼文字里出现这些标签时</div></td>
        <td><div class="view-mode" title="由状态映射规则自动生成,不能直接改">${badges(ss.status.labels)}</div></td>
        <td>${btn({ id: "rag_btn_cfg_status_rules", text: "状态映射规则…", icon: "fa-code-branch", small: true, title: "按状态数值触发标签的规则", attrs: d })}</td>
        <td class="gm-ret-num">${cnt("rag_strat_status_count", ss.status.count)}</td></tr>
      <tr id="rag_row_period"><td><b>生理周期</b><div class="gm-unit">周期事件活跃时</div></td>
        <td><div class="view-mode" title="取自周期事件设置">${badges(periodLabels)}</div></td>
        <td>${btn({ id: "rag_btn_cfg_period", text: "周期事件设置…", icon: "fa-heart-pulse", small: true, title: "设置周期事件的日期和天数", attrs: d })}</td>
        <td class="gm-ret-num">${cnt("rag_strat_period_count", ss.period.count)}</td></tr>
      <tr id="rag_row_holiday"><td><b>节日</b><div class="gm-unit">落在节日前后时</div></td>
        <td><div class="view-mode" title="已设置的节日名(也是标签)">${badges(holidayLabels)}</div></td>
        <td>${btn({ id: "rag_btn_cfg_holidays", text: "节日设置…", icon: "fa-calendar-days", small: true, title: "设置节日的日期和前后几天", attrs: d })}</td>
        <td class="gm-ret-num">${cnt("rag_strat_holiday_count", ss.special.count)}</td></tr>
      <tr id="rag_row_diversity"><td><b>丰富度</b></td>
        <td colspan="2" class="gm-unit">找不带上面这些标签的,增加多样性</td>
        <td class="gm-ret-num">${cnt("rag_strat_div_count", ss.diversity.count)}</td></tr>
    </tbody></table>`;
}

const labelsOf = (view) => ({
  period: view.period_config.events.map((e) => e?.label).filter(Boolean),
  holiday: view.holidays.map((h) => h?.name).filter(Boolean),
});

// view:rag.getStrategyView();info:rag.getCardContext()(没有卡时为 null,整块只读)
export function strategyBodyHtml(view, info) {
  const dis = !info;
  const d = dis ? { disabled: true } : undefined;
  const lb = labelsOf(view);
  return (
    `<div id="gm-ret-strategy-note">${strategyNoteHtml(info)}</div>` +
    row({
      label: "分几路额外找",
      desc: "除了最相关的那几条,再按标签各找几条(下面五路)。关掉后只按最相关的找,「找到后重新排序」也不运行。",
      ctrl: sw({ id: "rag_distributed_switch", checked: view.distributed_retrieval, attrs: d }),
    }) +
    `<div id="rag_distributed_config">` +
    subRows(
      row({
        label: "按剧情里的日期算节日和周期",
        desc: "打开 = 用状态里的日期(或最近几楼里写的 [时间:…] 标记)算节日和生理周期,找不到日期时这两路不触发;关 = 用电脑当天的日期。",
        ctrl: sw({ id: "rag_virtual_time_switch", checked: view.virtual_time_mode, attrs: d }),
      }) +
        row({
          label: "按标签额外找的五路",
          stack: true,
          desc: "每一路找带对应标签的总结。标签要和总结时给每段打的标签一致才找得到;找几条填 0 = 这一路不找。",
          ctrl: `<div id="rag_strategy_table_container" class="gm-ret-table-wrap">${strategyTableHtml(view.strategy_settings, lb.period, lb.holiday, dis)}</div>`,
        }),
    ) +
    `</div>` +
    `<div id="rag_simple_config">${callout("现在只按最相关的找:每轮找卡C「每次至少找几条」那么多条;五路和「找到后重新排序」都不运行。")}</div>`
  );
}

// 弹窗确认后:只换标签那几格和顶上的提示,数量框、重要标签框里没保存的改动留着
export function refreshStrategyBadges(view, info) {
  const lb = labelsOf(view);
  const set = (sel, html) => {
    const el = $q(sel);
    if (el) el.innerHTML = html;
  };
  set("#rag_row_status .view-mode", badges(view.strategy_settings.status.labels));
  set("#rag_row_period .view-mode", badges(lb.period));
  set("#rag_row_holiday .view-mode", badges(lb.holiday));
  set("#gm-ret-strategy-note", strategyNoteHtml(info));
}

export function updateDistributedState() {
  const on = !!$q("#rag_distributed_switch")?.checked;
  const cfg = $q("#rag_distributed_config");
  const simple = $q("#rag_simple_config");
  if (cfg) cfg.style.display = on ? "" : "none";
  if (simple) simple.style.display = on ? "none" : "";
}

// 读检索策略表单;数量框里的值夹到范围内并写回(存的就是显示的)
export function readStrategyForm() {
  const take = (id) => {
    const el = $q(`#${id}`);
    const r = readNum(el?.value, NUM_SPEC.strategy_count);
    if (el) el.value = String(r.value);
    return r.value;
  };
  return {
    distributed: !!$q("#rag_distributed_switch")?.checked,
    virtualTime: !!$q("#rag_virtual_time_switch")?.checked,
    importantLabels: $q("#rag_row_important .tag-input")?.value || "",
    counts: {
      important: take("rag_strat_imp_count"),
      status: take("rag_strat_status_count"),
      period: take("rag_strat_period_count"),
      special: take("rag_strat_holiday_count"),
      diversity: take("rag_strat_div_count"),
    },
  };
}

// ==========================================
// 2. 按意思找的检索词条目(最近几楼 + 固定文字)
// ==========================================
let _plist = null; // rag.js 的暂存数组(原地改)
let _pOnChange = null;
let _pEditing = -1;

function ctxRowHtml(item, i) {
  // 显示值与检索时一致:parseInt(count) || 5
  const shown = parseInt(item.count, 10) || 5;
  return `<div class="gm-list-row gm-ret-prompt is-ctx" data-idx="${i}">
    <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
    <i class="fa-solid fa-comments gm-ret-ctx-ic"></i>
    <span class="gm-grow" title="拼检索词用最近几楼;「状态」那一路扫文字时也扫这么多楼">最近几楼的聊天</span>
    <span class="gm-unit">取最近</span><input type="number" class="gm-input num floor-count-input" value="${esc(shown)}" min="${NUM_SPEC.floor_count.min}" max="${NUM_SPEC.floor_count.max}" step="1" style="width:70px"><span class="gm-unit">楼</span>
  </div>`;
}

function textRowHtml(item, i, editing) {
  const role = item.role === "user" || item.role === "assistant" ? item.role : "system";
  if (!editing) {
    return `<div class="gm-list-row gm-ret-prompt is-text" data-idx="${i}">
      <div class="gm-ret-prompt-head"><i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>${tag(ROLE_TEXT[role], "old")}
        <span class="gm-grow view-title-text" title="点一下编辑">${item.title ? esc(item.title) : `<span class="gm-unit">(未命名条目)</span>`}</span>
        <button type="button" class="gm-btn plain small btn-edit-prompt" title="编辑"><i class="fa-solid fa-pen"></i></button>
        <button type="button" class="gm-btn plain small btn-del-prompt" title="删除这段固定文字"><i class="fa-solid fa-trash"></i></button></div>
      <div class="gm-ret-prompt-text">${item.content ? esc(item.content) : `<span class="gm-unit">(空,不会拼进检索词)</span>`}</div>
    </div>`;
  }
  return `<div class="gm-list-row gm-ret-prompt is-text is-editing" data-idx="${i}">
    <div class="gm-ret-prompt-head">
      <select class="gm-select role-select" data-instant title="身份只在预览里显示,不影响检索">${Object.entries(ROLE_TEXT)
        .map(([v, t]) => `<option value="${v}"${v === role ? " selected" : ""}>身份:${t}</option>`)
        .join("")}</select>
      <input type="text" class="gm-input title-input gm-grow" data-instant value="${esc(item.title || "")}" placeholder="条目名称(只显示用)">
      <button type="button" class="gm-btn primary small btn-confirm" title="确定"><i class="fa-solid fa-check"></i></button>
      <button type="button" class="gm-btn small btn-cancel" title="取消"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <textarea class="gm-textarea prose content-input" data-instant rows="3" placeholder="要拼进检索词的文字(支持酒馆的宏)">${esc(item.content || "")}</textarea>
  </div>`;
}

function rerenderPromptList() {
  const box = $q("#rag_prompt_list");
  if (!box || !_plist) return;
  if (_pEditing >= _plist.length) _pEditing = -1;
  const hasCtx = _plist.some((x) => x?.type === "context");
  const missing = hasCtx
    ? ""
    : `<div class="gm-list-row gm-ret-prompt-missing"><i class="fa-solid fa-triangle-exclamation"></i><span class="gm-grow">检索词里没有「最近几楼的聊天」:按意思找时只用固定文字${_plist.length ? "" : ",现在什么都拼不出来"}。</span>${btn({ id: "gm-ret-add-context", text: "加回来", icon: "fa-plus", small: true })}</div>`;
  box.innerHTML = missing + _plist.map((item, i) => (item?.type === "context" ? ctxRowHtml(item, i) : textRowHtml(item || {}, i, i === _pEditing))).join("");
  initPromptSortable(box);
  if (_pEditing >= 0) setTimeout(() => box.querySelector(".is-editing .content-input")?.focus(), 0);
}

// list:rag.js 暂存里的 vector_prompt(原地改);onChange:有改动时调(rag.js 用它标"有改动未保存")
export function renderPromptList(list, onChange) {
  if (list !== _plist) _pEditing = -1;
  _plist = list;
  if (onChange) _pOnChange = onChange;
  rerenderPromptList();
}

// 正在编辑的那一条按框里的内容写进暂存(点保存、预览、添加前调用);有改动返回 true
export function commitOpenPromptEdit() {
  if (_pEditing < 0 || !_plist) return false;
  const rowEl = $q(`#rag_prompt_list .gm-ret-prompt[data-idx="${_pEditing}"]`);
  const item = _plist[_pEditing];
  _pEditing = -1;
  if (!rowEl || !item) {
    rerenderPromptList();
    return false;
  }
  const roleV = rowEl.querySelector(".role-select")?.value;
  const next = {
    role: roleV === "user" || roleV === "assistant" ? roleV : "system",
    title: String(rowEl.querySelector(".title-input")?.value || "").trim(),
    content: String(rowEl.querySelector(".content-input")?.value ?? ""),
  };
  const changed = next.role !== (item.role || "system") || next.title !== (item.title || "") || next.content !== (item.content || "");
  Object.assign(item, next);
  rerenderPromptList();
  if (changed) _pOnChange?.();
  return changed;
}

function initPromptSortable(box) {
  const $el = window.$ ? $(box) : null;
  if (!$el || typeof $el.sortable !== "function") return;
  if ($el.data("ui-sortable")) $el.sortable("destroy");
  $el.sortable({
    handle: ".gm-handle",
    items: "> .gm-ret-prompt",
    stop() {
      if (!_plist) return;
      const next = [];
      $el.children(".gm-ret-prompt").each(function () {
        const it = _plist[Number(this.dataset.idx)];
        if (it) next.push(it);
      });
      if (next.length !== _plist.length) return rerenderPromptList();
      const editingItem = _pEditing >= 0 ? _plist[_pEditing] : null;
      _plist.length = 0;
      _plist.push(...next);
      _pEditing = editingItem ? _plist.indexOf(editingItem) : -1;
      rerenderPromptList();
      _pOnChange?.();
    },
  });
}

let _pBound = false;
export function bindPromptListEvents() {
  if (_pBound) return;
  _pBound = true;
  const idxOf = (el) => Number(el.closest(".gm-ret-prompt")?.dataset.idx);
  $(document).on("change.gmretp", "#rag_prompt_list .floor-count-input", function () {
    const item = _plist?.[idxOf(this)];
    if (!item) return;
    const r = readNum(this.value, NUM_SPEC.floor_count);
    item.count = r.value;
    this.value = String(r.value);
    _pOnChange?.();
  });
  $(document).on("click.gmretp", "#rag_prompt_list .btn-edit-prompt, #rag_prompt_list .view-title-text", function () {
    const i = idxOf(this);
    commitOpenPromptEdit();
    _pEditing = i;
    rerenderPromptList();
  });
  $(document).on("click.gmretp", "#rag_prompt_list .btn-cancel", () => {
    _pEditing = -1;
    rerenderPromptList();
  });
  $(document).on("click.gmretp", "#rag_prompt_list .btn-confirm", () => commitOpenPromptEdit());
  $(document).on("click.gmretp", "#rag_prompt_list .btn-del-prompt", async function () {
    const item = _plist?.[idxOf(this)];
    if (!item) return;
    const ok = await confirm({
      title: "删除这段固定文字?",
      items: [`「${item.title || "未命名条目"}」${item.content ? `:${String(item.content).slice(0, 60)}` : "(空)"}`, "删掉后点下面的「保存」才生效;不保存的话刷新页面就回来"],
      okText: "删除",
    });
    if (!ok) return;
    const at = _plist.indexOf(item);
    if (at < 0) return;
    if (_pEditing === at) _pEditing = -1;
    else if (_pEditing > at) _pEditing--;
    _plist.splice(at, 1);
    rerenderPromptList();
    _pOnChange?.();
  });
}

// ==========================================
// 3. 本聊天的向量库列表
// ==========================================
export function renderUnifiedFileList({ badges: withBadges = true } = {}) {
  const box = $q("#rag_file_list");
  if (!box) return;
  let chatId = null;
  try {
    chatId = SillyTavern.getContext().chatId;
  } catch (e) {
    chatId = null;
  }
  if (!chatId) {
    box.innerHTML = `<div class="gm-list-empty">没有打开聊天</div>`;
    return;
  }
  const files = getChatRagFiles() || [];
  const selfId = getSmartCollectionId();
  if (!files.length) {
    box.innerHTML = `<div class="gm-list-empty">本聊天现在不查任何向量库。第一批总结存进向量库时会自动关联本聊天自己的库;也可以点「管理关联的库」来选。</div>`;
    return;
  }
  box.innerHTML = files
    .map(
      (id) =>
        `<div class="gm-list-row"><i class="fa-solid fa-database${id === selfId ? " gm-ret-self-ic" : ""}"></i><span class="gm-grow" title="${esc(id)}">${esc(id)}</span>${id === selfId ? tag("本聊天的库", "ok") : ""}${embedBadgePlaceholder(id)}</div>`,
    )
    .join("");
  if (withBadges) fillEmbedBadges(box);
}

// 旧名字
export function renderFileList() {
  renderUnifiedFileList();
}

// ==========================================
// 4. 检索词预览
// ==========================================
// s:{vector_prompt, regex_strings, skip_layer_zero, regex_skip_user}(屏幕上的值,含没保存的改动)
export function openVectorPreview(s) {
  let msgs = [];
  try {
    const c = SillyTavern.getContext();
    msgs = window.TavernHelper?.getChatMessages
      ? window.TavernHelper.getChatMessages("0-{{lastMessageId}}", { include_swipes: false }) || []
      : Array.isArray(c.chat)
        ? c.chat
        : [];
  } catch (e) {
    try {
      msgs = SillyTavern.getContext().chat || [];
    } catch (e2) {
      msgs = [];
    }
  }
  if (!msgs.length) {
    toast("warning", "本聊天还没有消息,没法预览");
    return;
  }
  const { blocks, query } = buildVectorQueryPreview(msgs, s, { regex: applyRegexRules, macros: processMacros });
  const blockHtml = blocks
    .map((b) => {
      if (b.type === "context") {
        const inner = b.lines.length
          ? b.lines
              .map(
                (l) =>
                  `<div class="gm-ret-pv-line"><div class="gm-ret-pv-meta">${tag(l.role === "user" ? "你" : "AI", l.role === "user" ? "ok" : "info")}<span class="gm-unit">第 ${esc(l.floor)} 楼</span>${l.raw ? tag("原文,没清洗", "old") : ""}</div><div class="gm-ret-pv-text">${esc(l.content)}</div></div>`,
              )
              .join("")
          : `<div class="gm-empty">这几楼拼不出文字(可能被清洗规则洗空了)</div>`;
        return `<details class="gm-more" open><summary><span class="gm-more-title">最近 ${esc(b.count)} 楼的聊天</span> <span class="gm-more-hint">${b.lines.length} 楼有内容 · ${b.text.length} 字</span></summary><div class="gm-more-body">${inner}</div></details>`;
      }
      return `<details class="gm-more"><summary><span class="gm-more-title">固定文字:${esc(b.title || "未命名条目")}</span> <span class="gm-more-hint">身份:${esc(ROLE_TEXT[b.role] || b.role)}(只显示用)· ${b.text.length} 字</span></summary><div class="gm-more-body"><div class="gm-pre">${b.text ? esc(b.text) : "(空,不会拼进检索词)"}</div></div></details>`;
    })
    .join("");
  const body =
    callout("按屏幕上的设置拼(包括还没保存的改动),不调用任何模型。实际检索时如果开了「检索前先想一想」,还可能加上想出来的方向和关键词。") +
    readout([
      { k: "检索词总字数", v: esc(query.length), small: "字" },
      { k: "拼进来的部分", v: esc(blocks.length), small: "段" },
    ]) +
    blockHtml +
    `<div class="gm-ret-subhead">合起来的检索词(发给向量模型的就是这段)</div><div class="gm-pre">${esc(query || "(空:这一轮不会按意思找)")}</div>`;
  showRetModal({ id: "gm-ret-preview-modal", title: "按意思找的检索词预览", icon: "fa-eye", body, width: 780 });
}

// ==========================================
// 5. 状态映射规则 / 周期事件 / 节日 弹窗(本卡)
// ==========================================
async function writeStrategyOrToast(mutator, what) {
  try {
    await writeCardStrategy(mutator);
    return true;
  } catch (err) {
    toast("error", `没存上:${err?.message || err}`);
    reportIncident("rag_panel", `${what}写角色卡失败: ${err?.message || err}`, String(err?.stack || err), { channel: "rag" });
    return false;
  }
}

const rowBtns = (editing) =>
  editing
    ? `<button type="button" class="gm-btn primary small btn-save-row" title="暂存这一行"><i class="fa-solid fa-check"></i></button><button type="button" class="gm-btn small btn-cancel-row" title="取消这一行的编辑"><i class="fa-solid fa-xmark"></i></button>`
    : `<button type="button" class="gm-btn plain small btn-edit-row" title="编辑"><i class="fa-solid fa-pen"></i></button><button type="button" class="gm-btn plain small btn-del-row" title="删除"><i class="fa-solid fa-trash"></i></button>`;

export function openStatusRulesModal(onSaved) {
  if (!getCardContext()) return noCardToast();
  const temp = (getStrategyView().strategy_settings.status.rules || []).map((r) => ({
    tag: String(r?.tag ?? ""),
    path: String(r?.path ?? ""),
    op: r?.op || "eq",
    value: String(r?.value ?? ""),
  }));
  const el = showRetModal({
    id: "gm-ret-rules-modal",
    title: "状态映射规则",
    icon: "fa-code-branch",
    width: 820,
    body:
      `<div class="gm-row-desc">状态里某一项满足条件时,就触发对应的标签,「状态」那一路去找带这个标签的总结。「看状态里哪一项」写这一项在状态里的位置,一层层的名字用点连起来(如 Player.HP);比较值里的数字和 true / false 会自动识别。改动先暂存,点「确认修改」才存进本卡;关掉或点「取消」就放弃。</div>` +
      `<div class="gm-btns" style="margin:6px 0">${btn({ id: "btn_add_rule", text: "添加规则", icon: "fa-plus", small: true })}</div>` +
      `<div class="gm-ret-table-wrap"><table class="gm-table gm-ret-rules-table"><thead><tr><th>标签</th><th>看状态里哪一项</th><th>比较方式</th><th>比较值</th><th></th></tr></thead><tbody id="grudge_status_rules_tbody"></tbody></table></div>`,
    foot: btn({ id: "rag_btn_cancel_rules", text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "rag_btn_save_rules", text: "确认修改", kind: "primary" }),
  });
  if (!el) return;
  const tbody = el.querySelector("#grudge_status_rules_tbody");
  const syncFromDom = () => {
    tbody.querySelectorAll("tr[data-idx]").forEach((tr) => {
      const i = Number(tr.dataset.idx);
      if (!temp[i]) return;
      temp[i] = {
        tag: tr.querySelector(".rule-tag")?.value ?? "",
        path: tr.querySelector(".rule-path")?.value ?? "",
        op: tr.querySelector(".rule-op")?.value || "eq",
        value: tr.querySelector(".rule-val")?.value ?? "",
      };
    });
  };
  const render = () => {
    tbody.innerHTML = temp.length
      ? temp
          .map(
            (r, i) => `<tr data-idx="${i}">
          <td><input type="text" class="gm-input rule-tag" value="${esc(r.tag)}" placeholder="标签"></td>
          <td><input type="text" class="gm-input rule-path" value="${esc(r.path)}" placeholder="如 Player.HP"></td>
          <td><select class="gm-select rule-op">${RULE_OPS.map(([v, t]) => `<option value="${v}"${r.op === v ? " selected" : ""}>${esc(t)}</option>`).join("")}</select></td>
          <td><input type="text" class="gm-input rule-val" value="${esc(r.value)}" placeholder="数字、文字或 true / false"${r.op === "exists" ? " disabled" : ""}></td>
          <td><button type="button" class="gm-btn danger small btn-del-rule" title="删除这条规则"><i class="fa-solid fa-trash"></i></button></td>
        </tr>`,
          )
          .join("")
      : `<tr><td colspan="5" class="gm-empty">还没有规则,点「添加规则」</td></tr>`;
  };
  render();
  el.querySelector("#btn_add_rule")?.addEventListener("click", () => {
    syncFromDom();
    temp.push({ tag: "", path: "", op: "eq", value: "" });
    render();
  });
  tbody.addEventListener("change", (e) => {
    if (e.target.matches(".rule-op")) {
      const v = e.target.closest("tr")?.querySelector(".rule-val");
      if (v) v.disabled = e.target.value === "exists";
    }
  });
  tbody.addEventListener("click", async (e) => {
    const b = e.target.closest(".btn-del-rule");
    if (!b) return;
    syncFromDom();
    const i = Number(b.closest("tr")?.dataset.idx);
    const r = temp[i];
    if (!r) return;
    const ok = await confirm({
      title: "删除这条规则?",
      items: [`标签「${r.tag || "(空)"}」:${r.path || "(没填)"} ${OP_TEXT[r.op] || r.op}${r.op === "exists" ? "" : ` ${r.value}`}`, "点「确认修改」后才真的从本卡删掉;点「取消」可以放弃"],
      okText: "删除",
    });
    if (!ok) return;
    syncFromDom();
    temp.splice(i, 1);
    render();
  });
  el.querySelector("#rag_btn_save_rules")?.addEventListener("click", async () => {
    syncFromDom();
    const { rules, dropped } = cleanRules(temp);
    if (dropped.length) {
      const go = await confirm({
        title: "有几行没填完,不会保存",
        items: [`第 ${dropped.join("、")} 行的标签或路径空着,这几行不存`, "其余的照常存进本卡"],
        okText: "照样保存",
        danger: false,
      });
      if (!go) return;
    }
    const ok = await writeStrategyOrToast((base) => {
      base.strategy_settings.status.rules = rules;
      base.strategy_settings.status.labels = rulesLabels(rules);
      return base;
    }, "状态映射规则");
    if (!ok) return;
    closeModal("gm-ret-rules-modal");
    onSaved?.();
    toast("success", `状态映射规则已存进本卡(${rules.length} 条)`);
  });
}

// 周期事件 / 节日 共用的"行内编辑表":view 行显示,edit 行输入;改的都是暂存副本
function editableTable({ el, tbodySel, temp, emptyText, viewCells, editCells, readRow, newRow, describe }) {
  const tbody = el.querySelector(tbodySel);
  const state = { editIdx: -1, isNew: false };
  const cols = viewCells({}).length + 1;
  const render = () => {
    tbody.innerHTML = temp.length
      ? temp
          .map((it, i) => {
            const editing = i === state.editIdx;
            const cells = editing ? editCells(it) : viewCells(it);
            return `<tr data-idx="${i}"${editing ? ` class="is-editing"` : ""}>${cells.map((c) => `<td>${c}</td>`).join("")}<td class="gm-ret-rowbtns">${rowBtns(editing)}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="${cols}" class="gm-empty">${esc(emptyText)}</td></tr>`;
    if (state.editIdx >= 0) setTimeout(() => tbody.querySelector("tr.is-editing input")?.focus(), 0);
  };
  const busy = () => {
    if (state.editIdx < 0) return false;
    toast("warning", "先把正在编辑的那一行暂存(✓)或取消(✗)");
    return true;
  };
  tbody.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const i = Number(b.closest("tr")?.dataset.idx);
    if (b.classList.contains("btn-edit-row")) {
      if (busy()) return;
      state.editIdx = i;
      state.isNew = false;
      render();
    } else if (b.classList.contains("btn-cancel-row")) {
      if (state.isNew) temp.splice(state.editIdx, 1);
      state.editIdx = -1;
      state.isNew = false;
      render();
    } else if (b.classList.contains("btn-save-row")) {
      const res = readRow(b.closest("tr"));
      if (res.error) return toast("warning", res.error);
      temp[i] = res.value;
      state.editIdx = -1;
      state.isNew = false;
      render();
    } else if (b.classList.contains("btn-del-row")) {
      if (busy()) return;
      const it = temp[i];
      const ok = await confirm({ title: "删除这一行?", items: [describe(it), "点「确认修改」后才真的从本卡删掉;点「取消」可以放弃"], okText: "删除" });
      if (!ok) return;
      temp.splice(i, 1);
      render();
    }
  });
  render();
  return {
    add() {
      if (busy()) return;
      temp.push(newRow());
      state.editIdx = temp.length - 1;
      state.isNew = true;
      render();
    },
    busy,
  };
}

// virtualTime:检索策略表单里「按剧情里的日期算」现在的开关(只用来写说明)
export function openPeriodModal(onSaved, virtualTime) {
  if (!getCardContext()) return noCardToast();
  const view = getStrategyView();
  let legacy = null;
  try {
    legacy = periodEventsFromLegacy(getEffectiveSettings()?.period_config);
  } catch (e) {
    legacy = null;
  }
  const temp = legacy || view.period_config.events.map(cleanPeriodEvent);
  let enabled = view.period_config.enabled;
  const el = showRetModal({
    id: "gm-ret-period-modal",
    title: "周期事件设置",
    icon: "fa-heart-pulse",
    width: 860,
    body:
      (legacy ? callout("这张卡存的是很早的旧写法(检索时不认),下面已经转成新写法;点「确认修改」才存。", "warn") : "") +
      row({
        label: "启用周期事件",
        desc: `关掉后「生理周期」那一路永远不触发。现在按${virtualTime ? "<b>剧情里的日期</b>" : "<b>电脑当天的日期</b>"}算(在检索策略的「按剧情里的日期算节日和周期」里改)。`,
        ctrl: sw({ id: "rag_period_enabled_temp", checked: enabled }),
      }) +
      `<div class="gm-row-desc">落在某次开始日前后的这几天里,就触发这个标签。日期写 2025-01-30 或 01-30(不写年份按当年算);周期、持续天数空着或填 0 分别按 28、5 天算。改动先暂存,点「确认修改」才存进本卡;关掉或点「取消」就放弃。</div>` +
      `<div class="gm-btns" style="margin:6px 0">${btn({ id: "btn_period_add", text: "添加事件", icon: "fa-plus", small: true })}</div>` +
      `<div class="gm-ret-table-wrap"><table class="gm-table gm-ret-edit-table"><thead><tr><th>标签</th><th>某次开始的日期</th><th>周期(天)</th><th>持续(天)</th><th>提前几天</th><th>结束后几天</th><th></th></tr></thead><tbody id="grudge_period_tbody"></tbody></table></div>`,
    foot: btn({ id: "btn_period_cancel_all", text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "btn_period_save_all", text: "确认修改", kind: "primary" }),
  });
  if (!el) return;
  const numIn = (cls, v, min) => `<input type="number" class="gm-input num ${cls}" value="${esc(v)}" min="${min}" step="1" style="width:76px">`;
  const table = editableTable({
    el,
    tbodySel: "#grudge_period_tbody",
    temp,
    emptyText: "还没有周期事件,点「添加事件」",
    viewCells: (ev) => [esc(ev.label ?? ""), esc(ev.start_date ?? ""), esc(ev.cycle_length ?? ""), esc(ev.duration ?? ""), esc(ev.range_before ?? ""), esc(ev.range_after ?? "")],
    editCells: (ev) => [
      `<input type="text" class="gm-input p-label" value="${esc(ev.label)}" placeholder="标签(必填)" style="width:110px">`,
      `<input type="text" class="gm-input p-start" value="${esc(ev.start_date)}" placeholder="2025-01-30 或 01-30" style="width:130px">`,
      numIn("p-cycle", ev.cycle_length, 0),
      numIn("p-dur", ev.duration, 0),
      numIn("p-before", ev.range_before, 0),
      numIn("p-after", ev.range_after, 0),
    ],
    readRow: (tr) => {
      const raw = {
        label: tr.querySelector(".p-label")?.value,
        start_date: tr.querySelector(".p-start")?.value,
        cycle_length: tr.querySelector(".p-cycle")?.value,
        duration: tr.querySelector(".p-dur")?.value,
        range_before: tr.querySelector(".p-before")?.value,
        range_after: tr.querySelector(".p-after")?.value,
      };
      const v = cleanPeriodEvent(raw);
      if (!v.label) return { error: "标签要填" };
      if (!periodDateOk(v.start_date)) return { error: "开始日期写成 2025-01-30 或 01-30" };
      return { value: v };
    },
    newRow: () => ({ label: "", start_date: "", cycle_length: 28, duration: 5, range_before: 2, range_after: 2 }),
    describe: (ev) => `周期事件「${ev.label || "(没填标签)"}」:从 ${ev.start_date || "(没填日期)"} 起,每 ${ev.cycle_length} 天一次`,
  });
  el.querySelector("#btn_period_add")?.addEventListener("click", () => table.add());
  el.querySelector("#rag_period_enabled_temp")?.addEventListener("change", (e) => (enabled = !!e.target.checked));
  el.querySelector("#btn_period_save_all")?.addEventListener("click", async () => {
    if (table.busy()) return;
    const ok = await writeStrategyOrToast((base) => {
      base.period_config = { enabled, events: temp.map(cleanPeriodEvent) };
      return base;
    }, "周期事件");
    if (!ok) return;
    closeModal("gm-ret-period-modal");
    onSaved?.();
    toast("success", `周期事件已存进本卡(${temp.length} 个)`);
  });
}

export function openHolidayModal(onSaved) {
  if (!getCardContext()) return noCardToast();
  const view = getStrategyView();
  const legacyN = legacyHolidayCount(view.holidays);
  // 显示检索实际用的节前节后(旧写法 trigger_days 检索不认,按 0 天)
  const temp = view.holidays.map(cleanHoliday);
  const el = showRetModal({
    id: "gm-ret-holiday-modal",
    title: "节日设置",
    icon: "fa-calendar-days",
    width: 720,
    body:
      (legacyN
        ? callout(`有 ${legacyN} 个节日带着旧写法(trigger_days),检索不认这个写法,只在节日当天触发。下面显示的节前、节后就是检索实际用的天数;改好后点「确认修改」就换成新写法。`, "warn")
        : "") +
      `<div class="gm-row-desc">当天落在节日前后这几天内,就用节日名当标签,「节日」那一路去找带这个标签的总结。日期写 06-15 这样的月-日;节前、节后填 0 表示只算当天。改动先暂存,点「确认修改」才存进本卡;关掉或点「取消」就放弃。</div>` +
      `<div class="gm-btns" style="margin:6px 0">${btn({ id: "btn_holiday_add", text: "添加节日", icon: "fa-plus", small: true })}</div>` +
      `<div class="gm-ret-table-wrap"><table class="gm-table gm-ret-edit-table"><thead><tr><th>日期(月-日)</th><th>节日名(也是标签)</th><th>节前几天</th><th>节后几天</th><th></th></tr></thead><tbody id="grudge_holiday_tbody"></tbody></table></div>`,
    foot: btn({ id: "btn_holiday_cancel_all", text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "btn_holiday_save_all", text: "确认修改", kind: "primary" }),
  });
  if (!el) return;
  const table = editableTable({
    el,
    tbodySel: "#grudge_holiday_tbody",
    temp,
    emptyText: "还没有节日,点「添加节日」",
    viewCells: (h) => [esc(h.date ?? ""), esc(h.name ?? ""), esc(h.range_before ?? ""), esc(h.range_after ?? "")],
    editCells: (h) => [
      `<input type="text" class="gm-input h-date" value="${esc(h.date)}" placeholder="06-15" style="width:90px">`,
      `<input type="text" class="gm-input h-name" value="${esc(h.name)}" placeholder="节日名(必填)" style="width:150px">`,
      `<input type="number" class="gm-input num h-before" value="${esc(h.range_before)}" min="0" step="1" style="width:76px">`,
      `<input type="number" class="gm-input num h-after" value="${esc(h.range_after)}" min="0" step="1" style="width:76px">`,
    ],
    readRow: (tr) => {
      const v = cleanHoliday({
        date: tr.querySelector(".h-date")?.value,
        name: tr.querySelector(".h-name")?.value,
        range_before: tr.querySelector(".h-before")?.value,
        range_after: tr.querySelector(".h-after")?.value,
      });
      if (!holidayDateOk(v.date)) return { error: "日期写成 06-15 这样的月-日" };
      if (!v.name) return { error: "节日名要填" };
      return { value: v };
    },
    newRow: () => ({ date: "", name: "", range_before: 0, range_after: 0 }),
    describe: (h) => `节日「${h.name || "(没填名字)"}」:${h.date || "(没填日期)"},节前 ${h.range_before} 天、节后 ${h.range_after} 天`,
  });
  el.querySelector("#btn_holiday_add")?.addEventListener("click", () => table.add());
  el.querySelector("#btn_holiday_save_all")?.addEventListener("click", async () => {
    if (table.busy()) return;
    const ok = await writeStrategyOrToast((base) => {
      base.holidays = temp.map(cleanHoliday);
      return base;
    }, "节日");
    if (!ok) return;
    closeModal("gm-ret-holiday-modal");
    onSaved?.();
    toast("success", `节日已存进本卡(${temp.length} 个)`);
  });
}
