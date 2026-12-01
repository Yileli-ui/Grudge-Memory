// 「知识库」页(2026-11-28 面板重做):
//  卡A 知识库        —— 启用知识库(全局,改了就存);本卡启用哪些库(列表,每行:向量 / 关键词两个勾、查看内容、更多操作),保存到本卡
//  卡B 每次查多少    —— 两种找法各取几段、最低相关度(全局);最近一次检索
//  卡C 建一个新库    —— 选文件、切分方式、建哪两种库、用哪个词典(+ 新建词典),保存 / 一键构建
//  卡D 找到的内容放在哪 —— 世界书条目的插入策略、按需关键词、位置、身份、深度、排序、模板(全局)
//  更多设置 › 轮换与季节
// 对外导出(别的模块在用,名字和返回形状不变):initKnowledgeSettings、loadAndRenderKbList、getKbSearchPayload、DEFAULT_KB_SETTINGS。
// 纯逻辑(设置补全、勾选合并、检索载荷、词典、确认框文案)在 knowledge_logic.js。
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
  card,
  foot,
  saveBtn,
  more,
  sec,
  callout,
  readout,
  modal,
  openModal,
  closeModal,
  confirm as gmConfirm,
  choose,
  toast,
  markDirty,
  clearDirty,
} from "./mainpanel/kit.js";
import { onPageShow, isPageVisible, refreshNavDots } from "./mainpanel/shell.js";
import { reportIncident } from "./utils.js";
import {
  uploadKnowledgeBase,
  fillKbDefaults,
  clampNumber,
  readDictMapping,
  kbNameFromFile,
  kbDisplayName,
  mergeCardLibs,
  buildKbSearchPayload,
  detectSeasonFromChat,
  createDictionary,
  matchDictWords,
  filterMatchedTerms,
  bm25RebuildConfirmItems,
  deleteConfirmItems,
  vectorRebuildConfirmItems,
  buildConfirmItems,
  SEASON_LOCKS,
  INJECT_STRATEGIES,
  INJECT_POSITIONS,
  INJECT_ROLES,
} from "./knowledge_logic.js";
import { getLastRetrievalPayload, describeRetrievalCategory } from "./rag_logic.js";
import { embedBadgePlaceholder, fillEmbedBadges, getGuardConfig, redactKnownSecrets } from "./db_api.js";
import { getGrudgeConfig } from "./api.js";
import { syncRagSettingsToWorldbook, clearKnowledgeEntry } from "./worldbook_api.js";

export { DEFAULT_KB_SETTINGS } from "./knowledge_logic.js";

const PAGE_ID = "kb";
const ROOT_ID = "tab-knowledge";
const API = "/api/plugins/grudge-rag";
const VIEW_MODAL_ID = "gm-kb-view-modal";
const LOG_MODAL_ID = "gm-kb-log-modal";
const BM25_MODAL_ID = "gm-kb-bm25-modal";
const DICT_MODAL_ID = "gm-kb-dict-modal";
const NO_DICT_LABEL = "不用词典(只按原文分词)";
const SLICES_PER_PAGE = 20;

// ---------- 模块状态 ----------
let globalBound = false; // 文档级事件、页面切换回调、酒馆事件只挂一次
let listSeq = 0; // 库清单请求序号:只认最后一次(面板关着时不读,切到本页时读)
let lastList = null; // 最近一次读到的库清单 {vectorOk, bm25Ok, vectorLibs, bm25Libs, names, charKey, ...}
let lastCharKey = null; // 本卡部分是按哪张角色卡画的
let ctxTimer = null;
let selectedFiles = [];
let buildRunning = false;
const busyLibs = new Set();
let pendingBm25 = null; // 重建关键词库小窗正在处理的库
let viewSeq = 0;
const viewState = { slices: [], page: 1, words: [], vectorLibs: [], bm25Libs: [], vectorOk: true, bm25Ok: true };

// ==========================================
// 设置读写
// ==========================================
function stCtx() {
  try {
    return SillyTavern.getContext();
  } catch (e) {
    return null;
  }
}

function rootSettings() {
  const ctx = stCtx();
  if (!ctx?.extensionSettings) return {};
  if (!ctx.extensionSettings.grudge_memory_system) ctx.extensionSettings.grudge_memory_system = {};
  return ctx.extensionSettings.grudge_memory_system;
}

// 全局知识库设置(补全默认值,就地修改,不换对象)。保存时一律现取再改要改的那几项。
function kbSettings() {
  const root = rootSettings();
  root.kb_settings = fillKbDefaults(root.kb_settings);
  return root.kb_settings;
}

// 知识库名 → 词典 的映射(全局)
function kbStore() {
  const root = rootSettings();
  if (!root.kb || typeof root.kb !== "object") root.kb = {};
  if (!root.kb.dict_mapping || typeof root.kb.dict_mapping !== "object") root.kb.dict_mapping = {};
  return root.kb;
}

// 关键词词典池(只读;词典的增删改在记忆检索页,这里只有「新建词典」会写)
function customDicts() {
  return rootSettings().bm25?.custom_dicts || {};
}
function dictNames() {
  return Object.keys(customDicts());
}

function saveSettings() {
  try {
    stCtx()?.saveSettingsDebounced?.();
  } catch (e) {
    console.warn("[记恶 KB] 保存设置失败:", e);
  }
}

function hasVectorModel() {
  try {
    const c = getGrudgeConfig()?.api?.rag || {};
    return !!(c.key && c.model);
  } catch (e) {
    return false;
  }
}

// ==========================================
// 角色卡
// ==========================================
function currentCharacter() {
  const ctx = stCtx();
  const id = ctx?.characterId;
  if (id === undefined || id === null || id === "") return null;
  const ch = ctx.characters?.[id];
  if (!ch) return null;
  return { id, ch, key: `${id}|${ch.avatar || ch.name || ""}`, name: ch.name || ch.data?.name || "" };
}

function charKbSettings() {
  const c = currentCharacter();
  const v = c?.ch?.data?.extensions?.grudge_kb_settings;
  return v && typeof v === "object" ? v : { libs: [] };
}

// ==========================================
// 后端
// ==========================================
function isKbName(name) {
  return typeof name === "string" && name.startsWith("kb_");
}

function ajaxErrorText(e) {
  if (!e) return "未知错误";
  if (e.responseJSON?.message) return String(e.responseJSON.message);
  if (e.responseJSON?.error) return String(e.responseJSON.error);
  if (typeof e.responseText === "string" && e.responseText.trim()) {
    return e.responseText.replace(/<[^>]*>?/gm, "").trim().replace(/\s+/g, " ").slice(0, 150);
  }
  if (e.status === 0) return "连不上后端(检查后端是否启动)";
  if (e.message) return String(e.message);
  if (e.statusText) return String(e.statusText);
  return String(e);
}

function postJson(path, data) {
  return $.ajax({ url: `${API}${path}`, type: "POST", contentType: "application/json", data: JSON.stringify(data) });
}

// 读两种库的清单;某一种读失败时单独标出来(以前失败了当成"没有库",保存时会把卡上的勾选清掉)
async function fetchLibNames() {
  const get = (path) =>
    new Promise((resolve, reject) => {
      $.ajax({ url: `${API}${path}`, type: "GET", dataType: "json", timeout: 15000 })
        .done((d) => resolve(d))
        .fail((xhr, textStatus) => {
          const msg = textStatus === "timeout" ? "请求超时" : xhr?.status === 0 ? "连不上后端" : `后端报错(HTTP ${xhr?.status})`;
          reject(new Error(msg));
        });
    });
  const [v, b] = await Promise.allSettled([get("/list"), get("/bm25/list")]);
  const vectorOk = v.status === "fulfilled" && Array.isArray(v.value);
  const bm25Ok = b.status === "fulfilled" && Array.isArray(b.value);
  const errOf = (r) => (r.status === "rejected" ? r.reason?.message || "读取失败" : "返回的不是清单");
  return {
    vectorOk,
    bm25Ok,
    vectorLibs: vectorOk ? v.value.filter(isKbName) : [],
    bm25Libs: bm25Ok ? b.value.filter(isKbName) : [],
    vectorError: vectorOk ? "" : errOf(v),
    bm25Error: bm25Ok ? "" : errOf(b),
  };
}

// ==========================================
// 页面模板
// ==========================================
function pickDict(names, wanted) {
  if (wanted === "") return "";
  if (names.includes(wanted)) return wanted;
  return names[0] ?? "";
}

function dictOptionsHtml(names, value) {
  const opts = names.map((n) => `<option value="${esc(n)}"${n === value ? " selected" : ""}>${esc(n)}</option>`);
  opts.push(`<option value=""${value === "" ? " selected" : ""}>${esc(NO_DICT_LABEL)}</option>`);
  return opts.join("");
}

function cardAHtml(s) {
  return card({
    id: "gm-kb-a",
    icon: "fa-book-open",
    title: "知识库",
    jump: "知识库",
    sub: "每轮生成前,从本卡勾选的库里查出和剧情相关的几段资料,放进提示词。",
    body:
      row({
        label: "启用知识库",
        scope: "global",
        desc: "关掉后所有聊天都不查知识库,本聊天世界书里已经放进去的资料马上清空;各卡勾选的库不会丢,打开就恢复。改了马上生效。",
        ctrl: sw({ id: "kb_master_switch", checked: s.kb_enabled !== false, instant: true }),
      }) +
      `<div class="gm-kb-sub">
        <div class="gm-sec-title">本卡启用哪些库 ${scope("card")}<span class="gm-unit" id="gm-kb-card-name"></span></div>
        <div class="gm-sec-desc">每个库有两种找法:勾「向量」= 按意思找,勾「关键词」= 按关键词找。改完点下面的「保存到本卡」。某种库还没建时,点它的勾会先问你要不要建。</div>
        <div id="gm-kb-list-note"></div>
        <div class="gm-list gm-kb-list" id="kb_management_list"><div class="gm-list-empty">打开这一页时读取库清单</div></div>
      </div>`,
    foot: foot({
      left: btn({ id: "btn_kb_refresh_list", text: "刷新列表", icon: "fa-rotate", small: true, kind: "plain", title: "重新读取后端的知识库清单(没保存的勾选会留着)" }),
      right: saveBtn({ id: "btn_kb_save_char_settings", scope: "card", manual: true }),
    }),
  });
}

function cardBHtml(s) {
  const kb = s.knowledge_base;
  return card({
    id: "gm-kb-b",
    icon: "fa-sliders",
    title: "每次查多少",
    scope: "global",
    jump: "每次查多少",
    sub: "两种找法各取各的,合并去重后放进提示词。",
    body:
      row({
        label: "按意思找几段(向量)",
        desc: "每轮最多从勾了「向量」的库里取几段;填 0 = 这一路不查知识库。可填 0–20。",
        ctrl: num({ id: "kb_search_vector_k", value: kb.search_top_k, min: 0, max: 20, step: 1, unit: "段" }),
      }) +
      row({
        label: "相关度低于多少不要",
        desc: "只管按意思找这一路:相关度(0–1)低于这个数的段不要;填 0 = 不设门槛。",
        ctrl: num({ id: "kb_search_min_score", value: kb.min_score, min: 0, max: 1, step: 0.05 }),
      }) +
      row({
        label: "按关键词找几段",
        desc: "每轮最多从勾了「关键词」的库里取几段;填 0 = 这一路不查知识库。可填 0–20。库用了词典时,检索词里一个词典里的词都没出现,这一轮就不查。",
        ctrl: num({ id: "kb_search_bm25_k", value: kb.bm25_top_k, min: 0, max: 20, step: 1, unit: "段" }),
      }),
    foot: foot({
      left: btn({ id: "btn_kb_view_log", text: "最近一次检索", icon: "fa-magnifying-glass-chart", small: true, kind: "plain", title: "看上一轮知识库两种找法各找到了什么" }),
      right: saveBtn({ id: "btn_kb_save_search" }),
    }),
  });
}

function cardCHtml(s) {
  const kb = s.knowledge_base;
  const names = dictNames();
  return card({
    id: "gm-kb-c",
    icon: "fa-hammer",
    title: "建一个新库",
    jump: "建一个新库",
    sub: "选资料文件,切成小块后建成知识库。每个文件建一个库,库名取文件名;同名的库会被清空重建。",
    body:
      row({
        label: "选文件",
        scope: "once",
        desc: ".txt、.md、.json 都行(都按纯文本切),可以一次选多个。",
        ctrl:
          `<input type="file" id="kb_input_file" accept=".txt,.md,.json" multiple style="display:none">` +
          btn({ id: "btn_kb_select_file", text: "选文件", icon: "fa-file-circle-plus", small: true }) +
          btn({ id: "btn_kb_clear_file", text: "清空所选", icon: "fa-eraser", small: true, kind: "plain", title: "只清掉选择,不删任何库" }),
      }) +
      `<div id="kb_selected_files_area" class="gm-list gm-kb-files" style="display:none"></div>` +
      row({
        id: "gm-kb-row-delimiter",
        label: "按这个符号切块",
        desc: "填了就只按这个符号切,下面的字数不起作用;不填就按字数切。",
        ctrl: txt({ id: "kb_build_delimiter", value: kb.delimiter ?? "", placeholder: "不填 = 按字数切" }),
      }) +
      row({
        id: "gm-kb-row-chunk",
        label: "每块大约多少字",
        desc: "没填切分符时用:到了这个字数后,在往后 100 字以内找换行或句号断开。最少 50。",
        ctrl: num({ id: "kb_build_chunk_size", value: kb.chunk_size, min: 50, max: 20000, step: 50, unit: "字" }),
      }) +
      row({
        label: "建向量库",
        desc: "把每一块发给向量模型存成向量,之后能按意思找;要花向量模型的额度,大文件要等几分钟。改了马上记住。",
        ctrl: sw({ id: "kb_build_write_vector", checked: kb.write_vector !== false, instant: true }),
      }) +
      row({
        label: "建关键词库",
        desc: "给每一块建关键词索引,之后能按关键词找;不调模型。两项至少开一项。改了马上记住。",
        ctrl: sw({ id: "kb_build_write_bm25", checked: kb.write_bm25 !== false, instant: true }),
      }) +
      row({
        label: "关键词库用哪个词典",
        desc: `建关键词库时,文本里出现词典的触发词,就给这一块记上对应的词;以后也能换词典重建。右边的 + 新建一个词典。<span class="gm-tile-link" data-go="retrieval" data-go-target="gm-ret-more-dict">去改词典 →</span>`,
        ctrl:
          `<select class="gm-select" id="kb_build_dict_select">${dictOptionsHtml(names, pickDict(names, kb.dictionary))}</select>` +
          btn({ id: "btn_kb_add_dict", icon: "fa-plus", small: true, title: "新建词典" }),
      }),
    foot: foot({
      note: "「一键构建」按框里现在填的值来建,不用先保存",
      right:
        btn({ id: "btn_kb_save_config", text: "保存", icon: "fa-floppy-disk", save: true, title: "保存切分方式和默认词典(全局)" }) +
        btn({ id: "btn_kb_execute_build", text: "一键构建", icon: "fa-bolt", kind: "primary" }),
    }),
  });
}

function cardDHtml(s) {
  const inj = s.knowledge_injection;
  return card({
    id: "gm-kb-d",
    icon: "fa-syringe",
    title: "找到的内容放在哪",
    scope: "global",
    jump: "找到的内容放在哪",
    sub: "查到的资料写进本聊天世界书里单独一个条目「[GRUDGE_Knowledge_Container]」,由酒馆按下面的设置插进提示词。",
    body:
      row({
        label: "什么时候插入",
        desc: "每轮都插(推荐);按需 = 最近的聊天里出现下面的关键词才插(按酒馆世界书的扫描规则)。",
        ctrl: sel({
          id: "kb_inject_strategy",
          value: inj.strategy,
          options: [
            ["constant", "每轮都插(推荐)"],
            ["selective", "按需(出现关键词才插)"],
          ],
        }),
      }) +
      row({
        id: "gm-kb-row-keys",
        label: "按需的关键词",
        stack: true,
        desc: "只在选「按需」时用:最近的聊天里出现这些词之一,才把查到的资料插进去。多个词用逗号或换行隔开;不填的话按需模式基本不会插入。下次生成时写进条目。",
        ctrl: area({ id: "gm-kb-selective-keys", value: inj.selective_keys ?? "", rows: 2, mono: false, placeholder: "多个词用逗号或换行隔开" }),
      }) +
      row({
        label: "插在哪里",
        desc: "角色定义之前(默认)、角色定义之后,或者按深度插进聊天记录里。",
        ctrl: sel({
          id: "kb_inject_position",
          value: inj.position,
          options: [
            ["before_character_definition", "角色定义之前"],
            ["after_character_definition", "角色定义之后"],
            ["at_depth", "按深度插进聊天记录"],
          ],
        }),
      }) +
      row({
        id: "gm-kb-row-role",
        label: "以谁的身份插入",
        desc: "只在「按深度插进聊天记录」时有用。",
        ctrl: sel({
          id: "kb_inject_role",
          value: inj.role,
          options: [
            ["system", "系统"],
            ["user", "你"],
            ["assistant", "AI"],
          ],
        }),
      }) +
      row({
        id: "gm-kb-row-depth",
        label: "插入深度",
        desc: "只在「按深度插进聊天记录」时有用:插在倒数第几条消息的位置,0 = 放在最后面。",
        ctrl: num({ id: "kb_inject_depth", value: inj.depth, min: 0, max: 999, step: 1 }),
      }) +
      row({
        label: "排序",
        desc: "同一位置有好几个世界书条目时的先后,数字越大越靠后。可以填 0。",
        ctrl: num({ id: "kb_inject_order", value: inj.order, min: 0, max: 9999, step: 1 }),
      }) +
      row({
        label: "插入的文字模板",
        stack: true,
        desc: "<code>{{knowledge}}</code> 的位置换成查到的资料;留空 = 用默认模板。改了下次生成才用上。",
        ctrl: area({ id: "kb_inject_template", value: inj.template ?? "", rows: 4, mono: false }),
      }),
    foot: foot({
      note: "保存后,本聊天世界书里已有的知识库条目马上按新的位置和顺序调整",
      right: saveBtn({ id: "btn_kb_save_injection", manual: true }),
    }),
  });
}

function moreHtml(s) {
  const kb = s.knowledge_base;
  return more({
    id: "gm-kb-more",
    big: true,
    title: "更多设置",
    hint: "轮换与季节",
    jump: "更多设置",
    body:
      sec({ title: "轮换与季节", scope: "global", desc: "决定哪些块这一轮先让位,免得每轮放进提示词的都是那几段。" }) +
      row({
        label: "最近用过的先让位(轮数)",
        desc: "最近 N 轮放进过提示词的块,下一轮先让给排在后面的块(两种找法都算);0 = 关。用过的记录存在本聊天里。可填 0–20。",
        ctrl: num({ id: "gm-kb-rotate-turns", value: kb.rotate_turns, min: 0, max: 20, step: 1, unit: "轮" }),
      }) +
      row({
        label: "按季节过滤",
        desc: "只筛按意思找这一路,只在夏天、冬天起作用:看块里写的「季节:」,夏天去掉只标了冬季的块,冬天去掉只标了夏季的块;春秋不筛。自动 = 按最近几条回复开头的时间头(『✨…✨』)里的月份判断,没写月份再看天气词(雪、严寒、酷暑、炎热等),都看不出就不筛。",
        ctrl: sel({
          id: "gm-kb-season-lock",
          value: kb.season_lock,
          options: [
            ["auto", "自动判断"],
            ["off", "关"],
            ["春", "锁定春"],
            ["夏", "锁定夏"],
            ["秋", "锁定秋"],
            ["冬", "锁定冬"],
          ],
        }),
      }) +
      `<div class="gm-kb-more-foot"><span class="gm-dirty"><i class="fa-solid fa-circle-exclamation"></i>有改动未保存</span><span class="gm-grow"></span>${saveBtn({ id: "gm-kb-save-more" })}</div>`,
  });
}

function pageHtml() {
  const s = kbSettings();
  return cardAHtml(s) + cardBHtml(s) + cardCHtml(s) + cardDHtml(s) + moreHtml(s);
}

// ---------- 弹窗 ----------
function viewModalBody() {
  return `<div class="gm-kb-view-head">
      <label class="gm-kb-field"><span class="gm-unit">看哪个库</span><select class="gm-select" id="modal_kb_select"></select></label>
      <div class="gm-kb-field"><span class="gm-unit">记的词典</span><b id="modal_kb_dict_display">—</b></div>
      ${btn({ id: "btn_modal_kb_refresh", text: "刷新", icon: "fa-rotate", small: true })}
    </div>
    <div class="gm-kb-view-stats"><span>共 <b id="modal_kb_total">0</b> 块</span><span id="modal_kb_status_badges" class="gm-btns"></span></div>
    <div class="gm-unit gm-kb-view-note">内容读自向量库,没有向量库时读关键词库里存的原文;「记上的词」按这个库记的词典现算。这里只能看,不能改。</div>
    <div id="kb_slice_list_container" class="gm-kb-slices"></div>`;
}

function dictRowHtml(trigger = "", index = "") {
  return `<div class="gm-kb-dict-row kb-dict-row">
    <input type="text" class="gm-input dict-trigger" value="${esc(trigger)}" placeholder="可留空">
    <input type="text" class="gm-input dict-index" value="${esc(index)}" placeholder="必填">
    <button type="button" class="gm-btn small plain btn-del-dict-row" title="删除这一行"><i class="fa-solid fa-xmark"></i></button>
  </div>`;
}

function dictModalBody() {
  return (
    row({ label: "词典名称", ctrl: txt({ id: "kb_new_dict_name", placeholder: "给词典起个名字", wide: true }) }) +
    callout(
      "文本里出现左边任一个触发词(或右边的词本身),就给这一块记上右边的词;触发词留空 = 只认右边的词本身。保存后在「记忆检索 › 更多设置 › 关键词词典」里也能看到和修改。",
    ) +
    `<div class="gm-kb-dict-head"><span>触发词(逗号隔开)</span><span>记成哪个词</span><span></span></div>
    <div id="kb_dict_rows_container" class="gm-kb-dict-rows"></div>
    <div class="gm-btns" style="margin-top:8px">${btn({ id: "btn_kb_dict_add_row", text: "添加词条", icon: "fa-plus", small: true })}</div>`
  );
}

function ensureModals() {
  const add = (id, html) => {
    if (!document.getElementById(id)) document.body.insertAdjacentHTML("beforeend", html);
  };
  add(VIEW_MODAL_ID, modal({ id: VIEW_MODAL_ID, title: "知识库内容", icon: "fa-folder-open", width: 820, body: viewModalBody() }));
  add(LOG_MODAL_ID, modal({ id: LOG_MODAL_ID, title: "最近一次知识库检索", icon: "fa-magnifying-glass-chart", width: 820, body: `<div id="gm-kb-log-body"></div>` }));
  add(
    BM25_MODAL_ID,
    modal({
      id: BM25_MODAL_ID,
      title: "重建关键词库",
      icon: "fa-layer-group",
      width: 560,
      body: `<div id="gm-kb-bm25-body"></div>`,
      foot: btn({ text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "btn_modal_confirm_bm25", text: "开始重建", icon: "fa-bolt", kind: "primary" }),
    }),
  );
  add(
    DICT_MODAL_ID,
    modal({
      id: DICT_MODAL_ID,
      title: "新建词典",
      icon: "fa-spell-check",
      width: 640,
      body: dictModalBody(),
      foot: btn({ text: "取消", attrs: { "data-gm-close": true } }) + btn({ id: "btn_kb_dict_save_modal", text: "保存词典", icon: "fa-check", kind: "primary" }),
    }),
  );
}

// ==========================================
// 卡A:库清单
// ==========================================
function rowEl(name) {
  return [...document.querySelectorAll("#kb_management_list .gm-kb-row")].find((r) => r.dataset.name === name) || null;
}

function setBusy(name, on) {
  if (on) busyLibs.add(name);
  else busyLibs.delete(name);
  rowEl(name)?.classList.toggle("is-busy", !!on);
}

// 某个库现在有哪几种(以最近一次读到的清单为准;那一种清单没读到时 known=false)
function libInfo(name) {
  const l = lastList;
  return {
    display: kbDisplayName(name),
    vectorKnown: !!l?.vectorOk,
    bm25Known: !!l?.bm25Ok,
    hasVector: !!l?.vectorOk && l.vectorLibs.includes(name),
    hasBm25: !!l?.bm25Ok && l.bm25Libs.includes(name),
  };
}

// 列表里显示的勾选(没读到清单的那一种记 null,保存时沿用卡上原值)
function collectRowStates() {
  const map = new Map();
  document.querySelectorAll("#kb_management_list .gm-kb-row").forEach((r) => {
    const v = r.querySelector(".kb-toggle-vector");
    const b = r.querySelector(".kb-toggle-bm25");
    map.set(r.dataset.name, {
      vector: v && v.dataset.known === "1" ? v.checked : null,
      bm25: b && b.dataset.known === "1" ? b.checked : null,
    });
  });
  return map;
}

function toggleHtml(kind, name, { listOk, exists, prefOn, kept, charOk }) {
  const isVec = kind === "vector";
  const known = listOk && charOk;
  let checked;
  if (!listOk) checked = prefOn; // 清单没读到:显示卡上原来的勾选,先不能改
  else if (!exists) checked = false; // 这种库不存在:不勾(刚删掉的也一样)
  else if (kept === true || kept === false) checked = kept; // 没保存的改动
  else checked = prefOn;
  const lib = isVec ? "向量库" : "关键词库";
  const title = !listOk
    ? `${lib}的清单没读到,先不能改;保存时卡上原来的勾选不变`
    : !charOk
      ? "现在没有打开角色卡的聊天,勾选存不了"
      : exists
        ? `本卡检索时${isVec ? "按意思" : "按关键词"}查这个库`
        : `这个库还没有${lib},勾上会先问你要不要建`;
  return `<label class="gm-checkline${listOk && !exists ? " is-missing" : ""}" title="${esc(title)}"><input type="checkbox" class="${isVec ? "kb-toggle-vector" : "kb-toggle-bm25"}" data-name="${esc(name)}" data-exists="${exists ? 1 : 0}" data-known="${known ? 1 : 0}"${checked ? " checked" : ""}${known ? "" : " disabled"}>${isVec ? "向量" : "关键词"}</label>`;
}

function libRowHtml(name, { res, pref, keep, charOk }) {
  const hasVector = res.vectorOk && res.vectorLibs.includes(name);
  const hasBm25 = res.bm25Ok && res.bm25Libs.includes(name);
  const mapping = readDictMapping(kbStore().dict_mapping[name]);
  const dictDirty = mapping.dirty && hasBm25;
  const tags = [];
  if (res.vectorOk && !hasVector) tags.push(tag("没有向量库", "warn"));
  if (res.bm25Ok && !hasBm25) tags.push(tag("没有关键词库", "warn"));
  if (dictDirty) {
    tags.push(
      tag("词典改过,需要重建", "warn") +
        `<button type="button" class="gm-btn small btn-rebuild-bm25" data-name="${esc(name)}" title="用词典「${esc(mapping.dict)}」重建这个库的关键词库"><i class="fa-solid fa-rotate"></i><span>重建</span></button>`,
    );
  }
  const kept = keep?.get(name) || {};
  const meta = hasBm25 ? `关键词库的词典:${mapping.dict || "没记录"}` : "";
  return `<div class="gm-list-row gm-kb-row${dictDirty ? " is-dict-dirty" : ""}${busyLibs.has(name) ? " is-busy" : ""}" data-name="${esc(name)}">
    <i class="fa-solid fa-book gm-kb-icon"></i>
    <div class="gm-kb-name">
      <div class="gm-kb-name-line"><span class="gm-kb-name-text" title="${esc(name)}">${esc(kbDisplayName(name))}</span>${hasVector ? embedBadgePlaceholder(name) : ""}${tags.join("")}</div>
      ${meta ? `<div class="gm-kb-meta">${esc(meta)}</div>` : ""}
    </div>
    <div class="gm-kb-toggles">${toggleHtml("vector", name, { listOk: res.vectorOk, exists: hasVector, prefOn: pref?.vector_enabled === true, kept: kept.vector, charOk })}${toggleHtml("bm25", name, { listOk: res.bm25Ok, exists: hasBm25, prefOn: pref?.bm25_enabled === true, kept: kept.bm25, charOk })}</div>
    <div class="gm-kb-acts">
      <button type="button" class="gm-btn small plain btn-kb-view" data-name="${esc(name)}" title="查看内容"><i class="fa-solid fa-eye"></i></button>
      <button type="button" class="gm-btn small plain btn-kb-more" data-name="${esc(name)}" title="更多操作:重新向量化、重建关键词库、删除"><i class="fa-solid fa-ellipsis"></i></button>
    </div>
  </div>`;
}

function updateCardAState() {
  const char = currentCharacter();
  const nameEl = document.getElementById("gm-kb-card-name");
  if (nameEl) nameEl.textContent = char ? `(${char.name || "这张卡"})` : "(没有打开角色卡)";
  const canSave = !!char && !!lastList && (lastList.vectorOk || lastList.bm25Ok) && lastList.charKey === char.key;
  const b = document.getElementById("btn_kb_save_char_settings");
  if (b) b.disabled = !canSave;
}

// 重读库清单并重画列表。preserve:同一张卡、卡片标着未保存时,保留列表里没保存的勾选
async function renderKbList({ preserve = true } = {}) {
  const box = document.getElementById("kb_management_list");
  if (!box) return;
  const seq = ++listSeq;
  if (box.querySelector(".gm-kb-row")) box.classList.add("is-loading");
  else box.innerHTML = `<div class="gm-list-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在读取库清单…</div>`;
  const res = await fetchLibNames();
  if (seq !== listSeq) return; // 期间又发了新的请求,以新的为准
  box.classList.remove("is-loading");
  // 读回来以后再收集列表里的勾选(读的这段时间里点的也算进去)
  const cardEl = document.getElementById("gm-kb-a");
  const char = currentCharacter();
  const charKey = char?.key || "";
  const keep = preserve && lastList && lastList.charKey === charKey && cardEl?.classList.contains("is-dirty") ? collectRowStates() : null;
  const names = [...new Set([...res.vectorLibs, ...res.bm25Libs])].sort((a, b) => a.localeCompare(b, "zh"));
  lastList = { ...res, names, charKey };
  const prefs = new Map((charKbSettings().libs || []).filter((l) => l && l.name).map((l) => [l.name, l]));

  const notes = [];
  if (!char) notes.push(callout("现在没有打开角色卡的聊天(比如在群聊里)。知识库勾选按卡保存,打开一张角色卡的聊天再来勾。", "warn"));
  if (!res.vectorOk && !res.bm25Ok) {
    notes.push(callout(`读不到库清单(${esc(res.vectorError || res.bm25Error)})。卡上已有的勾选没动;后端好了以后点「刷新列表」。`, "danger"));
  } else {
    if (!res.vectorOk) notes.push(callout(`向量库的清单没读到(${esc(res.vectorError)}):「向量」那一列先不能改,保存时卡上原来的向量勾选不变。`, "warn"));
    if (!res.bm25Ok) notes.push(callout(`关键词库的清单没读到(${esc(res.bm25Error)}):「关键词」那一列先不能改,保存时卡上原来的关键词勾选不变。`, "warn"));
  }
  const noteBox = document.getElementById("gm-kb-list-note");
  if (noteBox) noteBox.innerHTML = notes.join("");

  if (!res.vectorOk && !res.bm25Ok) box.innerHTML = `<div class="gm-list-empty">没读到库清单</div>`;
  else if (!names.length) box.innerHTML = `<div class="gm-list-empty">还没有建过知识库。在下面「建一个新库」里建一个。</div>`;
  else box.innerHTML = names.map((n) => libRowHtml(n, { res, pref: prefs.get(n), keep, charOk: !!char })).join("");
  try {
    fillEmbedBadges($(box));
  } catch (e) {
    /* 徽章加载失败不影响列表 */
  }
  updateCardAState();
}

// bm25.js 改完词典后会调它。面板关着或不在本页时不读(切到本页时会重读),省得面板关着还发请求
export async function loadAndRenderKbList() {
  if (!document.getElementById("kb_management_list")) return;
  if (!isPageVisible(PAGE_ID)) return;
  await renderKbList();
}

// 保存到本卡:只改角色卡上 grudge_kb_settings.libs,列表里没显示的库原样保留(毛病 23)
async function saveCardLibs() {
  const char = currentCharacter();
  const cardEl = document.getElementById("gm-kb-a");
  if (!char) {
    toast("warning", "现在没有打开角色卡的聊天(比如在群聊里)。知识库勾选按卡保存,先打开一张角色卡的聊天。");
    return;
  }
  if (!lastList || lastList.charKey !== char.key) {
    toast("warning", "角色卡换过了,列表重新读取后再保存。");
    renderKbList({ preserve: false });
    return;
  }
  if (!lastList.vectorOk && !lastList.bm25Ok) {
    toast("error", "库清单没读到,现在保存会把卡上的勾选弄乱。先点「刷新列表」。");
    return;
  }
  const rows = [...collectRowStates()].map(([name, st]) => ({ name, vector: st.vector, bm25: st.bm25 }));
  const existingObj = char.ch.data?.extensions?.grudge_kb_settings;
  const base = existingObj && typeof existingObj === "object" ? existingObj : {};
  const merged = mergeCardLibs(base.libs || [], rows, { vectorOk: lastList.vectorOk, bm25Ok: lastList.bm25Ok });
  const b = document.getElementById("btn_kb_save_char_settings");
  if (b) b.disabled = true;
  try {
    await stCtx().writeExtensionField(char.id, "grudge_kb_settings", { ...base, libs: merged });
    clearDirty(cardEl);
    toast("success", `已存进角色卡「${char.name || "这张卡"}」:本卡查 ${merged.length} 个知识库`);
  } catch (e) {
    const msg = e?.message || String(e);
    reportIncident("kb_manage", `知识库勾选没存进角色卡:${msg}`, String(e?.stack || msg), { channel: "rag" });
    toast("error", `没存进角色卡:${msg}`);
  } finally {
    updateCardAState();
  }
}

async function onMasterSwitch(e) {
  const on = !!e.currentTarget.checked;
  const s = kbSettings();
  s.kb_enabled = on;
  saveSettings();
  try {
    refreshNavDots();
  } catch (err) {
    /* 导航圆点刷新失败无所谓 */
  }
  if (on) {
    toast("success", "知识库已开启:之后每轮生成前会查本卡勾选的库");
    return;
  }
  // 关掉时马上清空本聊天世界书里已放进去的资料(别的聊天切进去时 index.js 会清)
  let cleared = true;
  try {
    await clearKnowledgeEntry();
  } catch (err) {
    cleared = false;
    console.warn("[记恶 KB] 关闭时清空本聊天的知识库条目失败(下次检索时会清):", err);
  }
  toast("info", `知识库已关闭:之后不再查知识库${cleared ? ",本聊天世界书里的知识库条目已清空" : ";本聊天世界书里的知识库条目没清成,下次检索时会清"}`);
}

// 点到「还没建」的那种库的勾:先问要不要建,不直接勾上
function onToggleClick(e) {
  const el = e.currentTarget;
  if (el.dataset.known !== "1") return;
  if (el.dataset.exists === "1" || !el.checked) return;
  e.preventDefault();
  const name = el.dataset.name;
  if (el.classList.contains("kb-toggle-vector")) runVectorRebuild(name, { checkAfter: "vector" });
  else openBm25Rebuild(name, { checkAfter: "bm25" });
}

// 建好之后把列表里那个勾勾上(要保存到本卡才生效)
function checkRowToggle(name, kind) {
  const el = rowEl(name)?.querySelector(kind === "vector" ? ".kb-toggle-vector" : ".kb-toggle-bm25");
  if (!el || el.disabled) return;
  el.checked = true;
  markDirty(document.getElementById("gm-kb-a"));
  toast("info", `已在列表里勾上「${kbDisplayName(name)}」的${kind === "vector" ? "向量" : "关键词"};要让本卡查它,点「保存到本卡」`);
}

// 每行的「更多操作」
async function openRowActions(name) {
  const info = libInfo(name);
  if (busyLibs.has(name)) {
    toast("info", `「${info.display}」正在处理,等它做完`);
    return;
  }
  const canBm25 = info.bm25Known && (info.hasBm25 || info.hasVector);
  const canVector = info.vectorKnown && (info.hasVector || info.hasBm25);
  const items = [];
  const buttons = [{ value: null, text: "取消" }];
  if (info.hasBm25) buttons.push({ value: "del-bm25", text: "删关键词库", kind: "danger" });
  if (info.hasVector) buttons.push({ value: "del-vector", text: "删向量库", kind: "danger" });
  if (canBm25) {
    buttons.push({ value: "rebuild-bm25", text: info.hasBm25 ? "按词典重建关键词库" : "建关键词库" });
    items.push(info.hasBm25 ? "按词典重建关键词库:换了词典、或词典改过以后用;不花额度" : "建关键词库:拿向量库里的原文建;不花额度");
  }
  if (canVector) {
    buttons.push({ value: "rebuild-vector", text: info.hasVector ? "重新向量化" : "从关键词库建向量库", kind: "primary" });
    items.push(info.hasVector ? "重新向量化:把每一段重新发给向量模型、存成新向量(花额度),一般换了向量模型以后用" : "从关键词库建向量库:拿关键词库里的原文建向量库(花额度)");
  }
  if (info.hasBm25 || info.hasVector) items.push("删向量库 / 删关键词库:点了还会再确认一次");
  if (!info.vectorKnown || !info.bm25Known) items.push("有一种库的清单没读到,和它有关的操作先不提供;点「刷新列表」再试");
  const choice = await choose({ title: `「${info.display}」要做什么?`, items, buttons, escValue: null, icon: "fa-ellipsis" });
  if (choice === "rebuild-vector") runVectorRebuild(name);
  else if (choice === "rebuild-bm25") openBm25Rebuild(name);
  else if (choice === "del-vector") runDelete("vector", name);
  else if (choice === "del-bm25") runDelete("bm25", name);
}

// ---------- 重建 / 新建关键词库 ----------
function openBm25Rebuild(name, { checkAfter } = {}) {
  const info = libInfo(name);
  if (busyLibs.has(name)) {
    toast("info", `「${info.display}」正在处理,等它做完`);
    return;
  }
  if (!info.bm25Known || (!info.hasBm25 && !info.hasVector)) {
    toast("warning", "这个库现在没有能取原文的地方(向量库、关键词库都读不到),建不了关键词库");
    return;
  }
  ensureModals();
  const names = dictNames();
  const rawMapping = kbStore().dict_mapping[name];
  const mapping = readDictMapping(rawMapping);
  // 有记录就默认选记下的词典(记的是「不用词典」也照选);没记录时选第一个词典
  const value = rawMapping !== undefined ? pickDict(names, mapping.dict) : names[0] ?? "";
  pendingBm25 = { name, checkAfter };
  const m = document.getElementById(BM25_MODAL_ID);
  const title = m?.querySelector(".gm-modal-title");
  if (title) title.textContent = `${info.hasBm25 ? "重建" : "建"}关键词库:${info.display}`;
  const okLabel = document.querySelector("#btn_modal_confirm_bm25 span");
  if (okLabel) okLabel.textContent = info.hasBm25 ? "开始重建" : "开始建";
  const body = document.getElementById("gm-kb-bm25-body");
  if (body) {
    body.innerHTML =
      row({
        label: "用哪个词典",
        stack: true,
        desc: `${mapping.dirty && info.hasBm25 ? "这个库记的词典改过了,用它重建就能跟上。" : ""}文本里出现词典的触发词,就给那一块记上对应的词。词典在「记忆检索 › 更多设置 › 关键词词典」里改。`,
        ctrl: `<select class="gm-select" id="modal_bm25_dict_select">${dictOptionsHtml(names, value)}</select>`,
      }) +
      callout(
        info.hasVector
          ? "原文取自这个库的向量库;关键词库里有、向量库里没有的段也会保留。不调模型,不花额度。"
          : "这个库没有向量库,原文取自现有的关键词库。不调模型,不花额度。",
      );
  }
  openModal(BM25_MODAL_ID);
}

async function onConfirmBm25() {
  if (!pendingBm25) return;
  const { name, checkAfter } = pendingBm25;
  const info = libInfo(name);
  const dict = String($("#modal_bm25_dict_select").val() ?? "");
  const ok = await gmConfirm({
    title: `${info.hasBm25 ? "重建" : "建"}「${info.display}」的关键词库?`,
    items: bm25RebuildConfirmItems({ display: info.display, dictLabel: dict || "不用词典", hasVector: info.hasVector, hasBm25: info.hasBm25 }),
    okText: info.hasBm25 ? "开始重建" : "开始建",
    danger: false,
  });
  if (!ok) return;
  closeModal(BM25_MODAL_ID);
  pendingBm25 = null;
  await runBm25Rebuild(name, dict, { checkAfter });
}

async function runBm25Rebuild(name, dictName, { checkAfter } = {}) {
  const info = libInfo(name);
  if (busyLibs.has(name)) return;
  setBusy(name, true);
  const verb = info.hasBm25 ? "重建" : "建";
  const words = dictName ? customDicts()[dictName]?.words : null;
  toast("info", `正在${verb}「${info.display}」的关键词库…`);
  let success = false;
  try {
    const res = await postJson("/bm25/rebuild_collection", {
      collectionId: name,
      bm25Config: { enabled: true, dictionary: Array.isArray(words) ? words : [] },
    });
    if (!res || res.success !== true) throw new Error(res?.message || "后端没有说成功");
    // 建成以后才记下这个库用哪个词典(毛病 24:以前先改记录再重建,失败了也不改回)
    kbStore().dict_mapping[name] = { dict: dictName, dirty: false };
    saveSettings();
    success = true;
    toast(
      "success",
      `「${info.display}」的关键词库${verb}好了:共 ${res.count ?? "?"} 段${res.keptFromOld ? `(其中 ${res.keptFromOld} 段向量库里没有,从旧关键词库保留)` : ""}`,
    );
  } catch (e) {
    const msg = ajaxErrorText(e);
    reportIncident("kb_manage", `知识库 ${name} 关键词库${verb}失败:${msg}`, msg, { channel: "rag" });
    toast("error", `关键词库没${verb}成(旧的关键词库和词典记录都没动):${msg}`);
  } finally {
    setBusy(name, false);
  }
  if (success && checkAfter) checkRowToggle(name, checkAfter);
  renderKbList();
}

// ---------- 重新向量化 / 从关键词库建向量库 ----------
async function runVectorRebuild(name, { checkAfter } = {}) {
  const info = libInfo(name);
  if (busyLibs.has(name)) {
    toast("info", `「${info.display}」正在处理,等它做完`);
    return;
  }
  if (!info.vectorKnown || (!info.hasVector && !info.hasBm25)) {
    toast("warning", "这个库没有关键词库可以取原文,建不了向量库");
    return;
  }
  const fullConfig = typeof getGrudgeConfig === "function" ? getGrudgeConfig() : {};
  const apiConfig = fullConfig?.api?.rag || {};
  if (!apiConfig.key) {
    toast("warning", "要先在「模型接口」页填好向量模型(密钥)才能向量化");
    return;
  }
  const ok = await gmConfirm({
    title: info.hasVector ? `重新向量化「${info.display}」?` : `从关键词库建「${info.display}」的向量库?`,
    items: vectorRebuildConfirmItems(info),
    okText: "开始",
    danger: false,
  });
  if (!ok) return;
  setBusy(name, true);
  let success = false;
  try {
    if (!info.hasVector) success = await rebuildVectorFromBm25(name, info, apiConfig);
    else success = await washVectorLib(name, info, apiConfig);
  } finally {
    setBusy(name, false);
  }
  if (success && checkAfter) checkRowToggle(name, checkAfter);
  renderKbList();
}

// 向量库没了:从关键词库取原文重建(逻辑沿用旧版)
async function rebuildVectorFromBm25(name, info, apiConfig) {
  toast("info", `正在从关键词库取原文、建「${info.display}」的向量库,请耐心等待…`);
  try {
    const res = await postJson("/rebuild_vector_from_bm25", { collectionId: name, apiConfig, guardConfig: getGuardConfig() });
    if (!res?.success) {
      reportIncident(
        "rag_embed",
        redactKnownSecrets(`知识库 ${name} 逆向重构失败(${res?.category || "unknown"}): ${res?.message || "后端返回失败"}`),
        redactKnownSecrets(JSON.stringify(res || {})),
        { channel: "rag", category: res?.category || "unknown" },
      );
      toast("error", `向量库没建成:${res?.message || "后端返回失败"}`);
      return false;
    }
    toast("success", `「${info.display}」的向量库建好了:共 ${res.count} 段`);
    if (res.failed > 0) {
      reportIncident(
        "rag_embed",
        `知识库 ${name} 逆向重构有 ${res.failed} 条向量化失败(${res.category || "unknown"})`,
        JSON.stringify({ count: res.count, failed: res.failed, category: res.category }),
        { channel: "rag", category: res.category || null },
      );
      toast("warning", `${res.failed} 段向量化失败(${describeRetrievalCategory(res.category)})`);
    }
    if (res.warning) {
      // 新库身份文件的探针嵌入失败:不影响向量本身,只留事故记录
      reportIncident("rag_embed", `知识库 ${name} 逆向重构: ${res.warning}`, JSON.stringify({ count: res.count }), { channel: "rag" });
      toast("warning", res.warning);
    }
    return true;
  } catch (e) {
    const cat = e?.responseJSON?.category;
    const msg = ajaxErrorText(e);
    reportIncident("rag_embed", redactKnownSecrets(`知识库逆向重构失败(${cat || "unknown"}): ${msg}`), redactKnownSecrets(String(msg)), {
      channel: "rag",
      category: cat || "unknown",
    });
    toast("error", `向量库没建成${cat ? `(${describeRetrievalCategory(cat)})` : ""}:${msg}`);
    return false;
  }
}

// 向量库还在:用库里的原文重新向量化(换了向量模型后用;逻辑沿用旧版)
async function washVectorLib(name, info, apiConfig) {
  toast("info", `正在把「${info.display}」重新向量化…`);
  try {
    const res = await postJson("/rebuild_collection", { collectionId: name, apiConfig, guardConfig: getGuardConfig() });
    if (!res?.success) {
      reportIncident(
        "rag_embed",
        redactKnownSecrets(`知识库 ${name} 洗盘失败(${res?.category || "unknown"}): ${res?.message || "后端返回失败"}`),
        redactKnownSecrets(JSON.stringify(res || {})),
        { channel: "rag", category: res?.category || "unknown" },
      );
      toast("error", `重新向量化失败:${res?.message || "后端返回失败"}`);
      return false;
    }
    toast("success", `「${info.display}」重新向量化完成:更新了 ${res.stats?.success ?? 0} 段`);
    // 有条目失败但没有中途停止:事故里留失败条数与最后一次失败的类别/原因
    const failedN = Number(res.stats?.failed) || 0;
    if (failedN > 0 && !res.halted) {
      const le = res.last_error || {};
      reportIncident(
        "rag_embed",
        redactKnownSecrets(`知识库 ${name} 洗盘有 ${failedN} 条失败(${le.category || "unknown"}${le.message ? `: ${le.message}` : ""})`),
        redactKnownSecrets(JSON.stringify({ stats: res.stats, last_error: le })),
        { channel: "rag", category: le.category || "unknown" },
      );
      toast("warning", `有 ${failedN} 段失败(${describeRetrievalCategory(le.category || "unknown")}),详见「工具与排查 › 最近的问题」`);
    }
    if (res.halted) {
      reportIncident("rag_embed", `知识库洗盘中途停止(${res.halted.category})`, JSON.stringify(res.stats || {}), {
        channel: "rag",
        category: res.halted.category,
      });
      toast("warning", `中途停下了(${describeRetrievalCategory(res.halted.category)}),没处理到的段保留旧向量`);
    }
    if (res.warning) {
      reportIncident("rag_embed", `知识库 ${name} 洗盘: ${res.warning}`, JSON.stringify(res.stats || {}), { channel: "rag" });
      toast("warning", res.warning);
    }
    return true;
  } catch (e) {
    const cat = e?.responseJSON?.category;
    const msg = ajaxErrorText(e);
    reportIncident("rag_embed", redactKnownSecrets(`知识库洗盘失败(${cat || "unknown"}): ${msg}`), redactKnownSecrets(String(msg)), {
      channel: "rag",
      category: cat || "unknown",
    });
    toast("error", `重新向量化失败${cat ? `(${describeRetrievalCategory(cat)})` : ""}:${msg}`);
    return false;
  }
}

// ---------- 删除 ----------
async function runDelete(kind, name) {
  const info = libInfo(name);
  if (busyLibs.has(name)) {
    toast("info", `「${info.display}」正在处理,等它做完`);
    return;
  }
  const isVec = kind === "vector";
  const ok = await gmConfirm({
    title: isVec ? `删除「${info.display}」的向量库?` : `删除「${info.display}」的关键词库?`,
    items: deleteConfirmItems(kind, info),
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  setBusy(name, true);
  try {
    if (isVec) {
      await postJson("/delete_collection", { collectionId: name });
      // 词典记录跟着关键词库走:关键词库还在就留着(以前一起删,剩下的关键词库就按空词典检索了)
      if (info.bm25Known && !info.hasBm25) {
        delete kbStore().dict_mapping[name];
        saveSettings();
      }
      toast("success", `「${info.display}」的向量库删掉了`);
    } else {
      await postJson("/bm25/delete_single", { libName: name });
      delete kbStore().dict_mapping[name];
      saveSettings();
      toast("success", `「${info.display}」的关键词库删掉了`);
    }
  } catch (e) {
    const msg = ajaxErrorText(e);
    reportIncident("kb_manage", `删除知识库 ${name} 的${isVec ? "向量库" : "关键词库"}失败:${msg}`, msg, { channel: "rag" });
    toast("error", `没删成:${msg}`);
  } finally {
    setBusy(name, false);
  }
  renderKbList();
}

// ==========================================
// 卡A:查看内容(弹窗)
// ==========================================
async function openViewModal(name) {
  ensureModals();
  const names = lastList?.names?.length ? lastList.names : [name];
  viewState.vectorLibs = lastList?.vectorLibs || [];
  viewState.bm25Libs = lastList?.bm25Libs || [];
  viewState.vectorOk = lastList ? lastList.vectorOk : true;
  viewState.bm25Ok = lastList ? lastList.bm25Ok : true;
  const select = document.getElementById("modal_kb_select");
  if (select) select.innerHTML = names.map((n) => `<option value="${esc(n)}"${n === name ? " selected" : ""}>${esc(kbDisplayName(n))}</option>`).join("");
  openModal(VIEW_MODAL_ID);
  await loadViewSlices();
}

async function loadViewSlices({ refetch = false } = {}) {
  const kb = String($("#modal_kb_select").val() || "");
  if (!kb) return;
  const seq = ++viewSeq;
  const listBox = $("#kb_slice_list_container");
  listBox.html(`<div class="gm-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在读取…</div>`);
  $("#modal_kb_total").text("…");
  if (refetch) {
    const r = await fetchLibNames();
    if (seq !== viewSeq) return;
    Object.assign(viewState, { vectorLibs: r.vectorLibs, bm25Libs: r.bm25Libs, vectorOk: r.vectorOk, bm25Ok: r.bm25Ok });
  }
  const hasV = viewState.vectorLibs.includes(kb);
  const hasB = viewState.bm25Libs.includes(kb);
  const badge = (ok, has, lib) => (!ok ? tag(`${lib}:清单没读到`, "warn") : tag(has ? `有${lib}` : `没有${lib}`, has ? "ok" : "warn"));
  $("#modal_kb_status_badges").html(badge(viewState.vectorOk, hasV, "向量库") + badge(viewState.bm25Ok, hasB, "关键词库"));
  const mapping = readDictMapping(kbStore().dict_mapping[kb]);
  $("#modal_kb_dict_display").text(mapping.dict || (hasB ? "没记录" : "(没有关键词库)"));
  const words = mapping.dict ? customDicts()[mapping.dict]?.words : null;
  viewState.words = Array.isArray(words) ? words : [];
  try {
    const res = await postJson("/view_collection", { collectionId: kb });
    if (seq !== viewSeq) return;
    viewState.slices = Array.isArray(res?.items) ? res.items : [];
  } catch (err) {
    if (seq !== viewSeq) return;
    viewState.slices = [];
    $("#modal_kb_total").text("0");
    listBox.html(callout(`读取失败:${esc(ajaxErrorText(err))}`, "danger"));
    return;
  }
  viewState.page = 1;
  $("#modal_kb_total").text(String(viewState.slices.length));
  renderViewPage();
}

function sliceHtml(item, absIdx) {
  const text = String(item?.text || "");
  const chunk = item?.metadata?.chunk_index ?? absIdx;
  const doc = item?.metadata?.doc_name || "不知道来源";
  const flat = text.replace(/[\r\n]+/g, " ").trim();
  const brief = flat.length > 35 ? `${flat.slice(0, 35)}…` : flat;
  const words = matchDictWords(text, viewState.words);
  return `<div class="gm-kb-slice slice-sync-row">
    <div class="gm-kb-slice-head toggle-content-area" role="button" tabindex="0">
      <span class="gm-kb-slice-no">第 ${esc(chunk)} 块</span>
      <span class="gm-kb-slice-doc" title="${esc(doc)}"><i class="fa-solid fa-file-lines"></i> ${esc(doc)}</span>
      <span class="gm-kb-slice-brief">${esc(brief)}</span>
      <i class="fa-solid fa-chevron-right gm-kb-slice-caret"></i>
    </div>
    <div class="gm-kb-slice-body" style="display:none">${esc(text)}</div>
    <div class="gm-kb-slice-tags">${words.length ? `记上的词:${words.map((w) => tag(w, "info")).join(" ")}` : `<span class="gm-unit">没有记上词典里的词</span>`}</div>
  </div>`;
}

function renderViewPage() {
  const box = document.getElementById("kb_slice_list_container");
  if (!box) return;
  const total = viewState.slices.length;
  const pages = Math.max(1, Math.ceil(total / SLICES_PER_PAGE));
  viewState.page = Math.min(pages, Math.max(1, viewState.page));
  if (!total) {
    box.innerHTML = `<div class="gm-empty">这个库里没有内容(可能是空库,或者文件坏了)</div>`;
    return;
  }
  const start = (viewState.page - 1) * SLICES_PER_PAGE;
  const rows = viewState.slices
    .slice(start, start + SLICES_PER_PAGE)
    .map((item, i) => sliceHtml(item, start + i))
    .join("");
  box.innerHTML =
    rows +
    `<div class="gm-pager"><button type="button" class="gm-btn small" id="btn_kb_modal_prev_page"${viewState.page <= 1 ? " disabled" : ""} title="上一页"><i class="fa-solid fa-chevron-left"></i></button><span>第 ${viewState.page} / ${pages} 页</span><button type="button" class="gm-btn small" id="btn_kb_modal_next_page"${viewState.page >= pages ? " disabled" : ""} title="下一页"><i class="fa-solid fa-chevron-right"></i></button></div>`;
  box.scrollTop = 0;
}

// ==========================================
// 卡B:每次查多少 + 最近一次检索
// ==========================================
function saveSearchCard() {
  const kb = kbSettings().knowledge_base;
  const vk = clampNumber($("#kb_search_vector_k").val(), { min: 0, max: 20, integer: true, fallback: kb.search_top_k ?? 3 });
  const ms = clampNumber($("#kb_search_min_score").val(), { min: 0, max: 1, decimals: 4, fallback: kb.min_score ?? 0.5 });
  const bk = clampNumber($("#kb_search_bm25_k").val(), { min: 0, max: 20, integer: true, fallback: kb.bm25_top_k ?? 3 });
  kb.search_top_k = vk;
  kb.min_score = ms;
  kb.bm25_top_k = bk;
  $("#kb_search_vector_k").val(vk);
  $("#kb_search_min_score").val(ms);
  $("#kb_search_bm25_k").val(bk);
  saveSettings();
  const off = [vk === 0 ? "按意思找" : "", bk === 0 ? "按关键词找" : ""].filter(Boolean);
  toast("success", `已保存(全局)${off.length ? `。${off.join("、")}填了 0,这一路不查知识库` : ""}`);
}

function queryBlockHtml(text) {
  const t = String(text || "");
  return `<div class="gm-kb-query"><div class="gm-kb-query-head"><span>检索词</span><span>${t.length} 字</span></div><div class="gm-pre">${esc(t || "(没有记录)")}</div></div>`;
}

function hitHtml(item, i, isBm25) {
  const score = Number(item?.score);
  const scoreText = Number.isFinite(score) ? (isBm25 ? `得分 ${score.toFixed(2)}` : `相关度 ${score.toFixed(4)}`) : "";
  const chunk = item?.chunk_index ?? item?.metadata?.chunk_index;
  const doc = item?.doc_name || item?.metadata?.doc_name || "不知道来源";
  const lib = item?._source_collection || item?.source || "";
  let terms = "";
  if (isBm25) {
    const raw = item?.match && typeof item.match === "object" ? Object.keys(item.match) : Array.isArray(item?.terms) ? item.terms : [];
    const t = filterMatchedTerms(raw);
    if (t.length) terms = `<div class="gm-kb-hit-terms">命中的词:${esc(t.join("、"))}</div>`;
  }
  return `<div class="gm-kb-hit">
    <div class="gm-kb-hit-meta"><span class="gm-kb-hit-rank">#${i + 1}</span>${chunk !== undefined && chunk !== null ? tag(`第 ${chunk} 块`, "info") : ""}<span class="gm-kb-hit-src" title="${esc(lib ? `库:${lib}` : "")}">${esc(doc)}</span><span class="gm-grow"></span><span class="gm-unit">${esc(scoreText)}</span></div>
    ${terms}
    <div class="gm-kb-hit-text">${esc(item?.text || "")}</div>
  </div>`;
}

function renderLogBody() {
  const s = kbSettings();
  const active = (charKbSettings().libs || []).filter((l) => l && (l.vector_enabled || l.bm25_enabled));
  let html = "";
  if (s.kb_enabled === false) html += callout("知识库现在是关着的:检索时不查知识库。下面是最后一次的记录(如果有)。", "warn");
  else if (!active.length) html += callout("本卡还没有勾选任何知识库(或者还没「保存到本卡」),检索时不查知识库。", "warn");
  const p = getLastRetrievalPayload();
  if (!p) return html + `<div class="gm-empty">还没有检索记录:发一条消息,等生成前的检索跑完再来看。</div>`;
  const byScore = (a, b) => (parseFloat(b?.score) || 0) - (parseFloat(a?.score) || 0);
  const vec = [...(p.kb_results || p.vector_kb_results || [])].sort(byScore);
  const bm = [...(p.bm25_kb_results || [])].sort(byScore);
  const none = `<div class="gm-empty">这一路没找到</div>`;
  html += readout([
    { k: "按意思找到", v: esc(vec.length), small: "段" },
    { k: "按关键词找到", v: esc(bm.length), small: "段" },
  ]);
  html += `<div class="gm-sec-title">按意思找(向量)</div>` + queryBlockHtml(p.query) + (vec.map((it, i) => hitHtml(it, i, false)).join("") || none);
  html += `<div class="gm-sec-title">按关键词找</div>` + queryBlockHtml(p.bm25Query) + (bm.map((it, i) => hitHtml(it, i, true)).join("") || none);
  html += `<div class="gm-unit" style="display:block;margin-top:8px">这是两种找法各自找到的;合并去重后才放进提示词,真正放进去的内容在「工具与排查 › 最近一次注入的记忆」。</div>`;
  return html;
}

function openLogModal() {
  ensureModals();
  const body = document.getElementById("gm-kb-log-body");
  if (body) body.innerHTML = renderLogBody();
  openModal(LOG_MODAL_ID);
}

// ==========================================
// 卡C:建一个新库
// ==========================================
function renderSelectedFiles() {
  const box = document.getElementById("kb_selected_files_area");
  if (!box) return;
  if (!selectedFiles.length) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "";
  box.innerHTML = selectedFiles
    .map(
      (f) =>
        `<div class="gm-list-row"><i class="fa-solid fa-file-lines"></i><span class="gm-kb-file-name" title="${esc(f.name)}">${esc(f.name)}</span><span class="gm-unit">库名:${esc(kbDisplayName(kbNameFromFile(f.name)))} · ${(f.size / 1024).toFixed(1)} KB</span></div>`,
    )
    .join("");
}

function onFilesChosen() {
  const input = document.getElementById("kb_input_file");
  selectedFiles = Array.from(input?.files || []);
  renderSelectedFiles();
}

function clearChosenFiles() {
  selectedFiles = [];
  const input = document.getElementById("kb_input_file");
  if (input) input.value = "";
  renderSelectedFiles();
  toast("info", "已清空所选文件(没有删任何库)");
}

function onWriteToggles() {
  const kb = kbSettings().knowledge_base;
  kb.write_vector = !!$("#kb_build_write_vector").prop("checked");
  kb.write_bm25 = !!$("#kb_build_write_bm25").prop("checked");
  saveSettings();
  if (!kb.write_vector && !kb.write_bm25) toast("warning", "两项都关着时没法建库,至少开一项");
}

function saveBuildCard() {
  const kb = kbSettings().knowledge_base;
  kb.delimiter = String($("#kb_build_delimiter").val() ?? "");
  const cs = clampNumber($("#kb_build_chunk_size").val(), { min: 50, max: 20000, integer: true, fallback: kb.chunk_size ?? 500 });
  kb.chunk_size = cs;
  $("#kb_build_chunk_size").val(cs);
  kb.dictionary = String($("#kb_build_dict_select").val() ?? "");
  saveSettings();
  toast("success", "已保存切分方式和默认词典(全局)");
}

function refreshDictSelect(selectName) {
  const el = document.getElementById("kb_build_dict_select");
  if (!el) return;
  const names = dictNames();
  const want = selectName ?? el.value;
  const value = want === "" || names.includes(want) ? want : pickDict(names, kbSettings().knowledge_base.dictionary);
  el.innerHTML = dictOptionsHtml(names, value);
  el.value = value;
}

async function runBuild() {
  if (buildRunning) {
    toast("info", "正在建库,等这一批做完");
    return;
  }
  if (!selectedFiles.length) {
    toast("warning", "先点「选文件」选好资料文件");
    return;
  }
  const kbBase = kbSettings().knowledge_base;
  const delimiter = String($("#kb_build_delimiter").val() ?? "");
  const chunkSize = clampNumber($("#kb_build_chunk_size").val(), { min: 50, max: 20000, integer: true, fallback: kbBase.chunk_size ?? 500 });
  const writeVector = !!$("#kb_build_write_vector").prop("checked");
  const writeBm25 = !!$("#kb_build_write_bm25").prop("checked");
  if (!writeVector && !writeBm25) {
    toast("warning", "「建向量库」和「建关键词库」至少开一项");
    return;
  }
  if (writeVector && !hasVectorModel()) {
    toast("warning", "建向量库要先在「模型接口」页填好向量模型(密钥和模型名);只想建关键词库就把「建向量库」关掉");
    return;
  }
  const dictName = writeBm25 ? String($("#kb_build_dict_select").val() ?? "") : "";
  const files = [...selectedFiles];
  const names = files.map((f) => kbNameFromFile(f.name));
  const existing = lastList ? [...lastList.vectorLibs, ...lastList.bm25Libs] : [];
  const listKnown = !!lastList && lastList.vectorOk && lastList.bm25Ok;
  const ok = await gmConfirm({
    title: "开始建库?",
    items: buildConfirmItems({ names, existing, listKnown, delimiter, chunkSize, writeVector, writeBm25, dictLabel: dictName || "不用词典" }),
    okText: "开始建库",
    danger: !listKnown || names.some((n) => existing.includes(n)),
  });
  if (!ok) return;

  buildRunning = true;
  const btnEl = document.getElementById("btn_kb_execute_build");
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>建库中…</span>`;
  }
  const words = dictName ? customDicts()[dictName]?.words : null;
  const dictContent = Array.isArray(words) ? words : [];
  const done = [];
  const failed = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const kbName = names[i];
      toast("info", `正在建「${kbDisplayName(kbName)}」(${i + 1}/${files.length})…`);
      try {
        const r = await uploadKnowledgeBase(file, {
          delimiter,
          chunk_size: chunkSize,
          write_vector: writeVector,
          write_bm25: writeBm25,
          dictName,
          dictContent,
        });
        if (r && Number(r.failed) > 0) {
          toast("warning", `${file.name}:${r.failed}/${r.chunks ?? "?"} 块向量化失败(${describeRetrievalCategory(r.category)}),关键词库不受影响`);
        }
        if (r && r.warning) toast("warning", `${file.name}:${r.warning}`);
        // 建了关键词库就记下这个库用哪个词典
        if (writeBm25) {
          kbStore().dict_mapping[kbName] = { dict: dictName, dirty: false };
          saveSettings();
        }
        done.push(kbName);
      } catch (err) {
        const msg = err?.responseJSON?.message || err?.message || String(err);
        reportIncident("kb_manage", redactKnownSecrets(`知识库 ${file.name} 没建成:${msg}`), redactKnownSecrets(String(err?.stack || msg)), { channel: "rag" });
        failed.push(`${file.name}(${msg})`);
      }
    }
  } finally {
    buildRunning = false;
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = `<i class="fa-solid fa-bolt"></i><span>一键构建</span>`;
    }
  }
  if (done.length && !failed.length) {
    toast("success", `建好了 ${done.length} 个库。新库默认不参与检索:在上面「知识库」卡里勾上它,再点「保存到本卡」。`);
  } else if (done.length) {
    toast("warning", `建好 ${done.length} 个,${failed.length} 个没建成:${failed.join("、")}`);
  } else {
    toast("error", `一个都没建成:${failed.join("、")}`);
  }
  // 建好的从「已选」里去掉,没建成的留着方便重试
  selectedFiles = files.filter((_f, i) => !done.includes(names[i]));
  if (!selectedFiles.length) {
    const input = document.getElementById("kb_input_file");
    if (input) input.value = "";
  }
  renderSelectedFiles();
  renderKbList();
}

// ---------- 新建词典(弹窗;真正存进词典池,批准的新增项) ----------
function openDictModal() {
  ensureModals();
  $("#kb_new_dict_name").val("");
  $("#kb_dict_rows_container").html(dictRowHtml());
  openModal(DICT_MODAL_ID);
  setTimeout(() => document.getElementById("kb_new_dict_name")?.focus(), 30);
}

function addDictRow() {
  const box = document.getElementById("kb_dict_rows_container");
  if (!box) return;
  box.insertAdjacentHTML("beforeend", dictRowHtml());
  box.lastElementChild?.querySelector(".dict-trigger")?.focus();
  box.scrollTop = box.scrollHeight;
}

async function onDelDictRow(e) {
  const r = e.currentTarget.closest(".kb-dict-row");
  if (!r) return;
  const t = String(r.querySelector(".dict-trigger")?.value || "").trim();
  const ix = String(r.querySelector(".dict-index")?.value || "").trim();
  if (t || ix) {
    const ok = await gmConfirm({ title: "删除这一行词条?", items: [`「${ix || t}」这一行会从还没保存的新词典里去掉`], okText: "删除", danger: true });
    if (!ok) return;
  }
  r.remove();
}

function saveNewDict() {
  const root = rootSettings();
  if (!root.bm25 || typeof root.bm25 !== "object") root.bm25 = {};
  const name = String($("#kb_new_dict_name").val() ?? "");
  const rows = [...document.querySelectorAll(`#${DICT_MODAL_ID} .kb-dict-row`)].map((r) => ({
    trigger: r.querySelector(".dict-trigger")?.value ?? "",
    index: r.querySelector(".dict-index")?.value ?? "",
  }));
  // 只往词典池里加这一个词典:不改「正在编辑的词典」,也不碰任何库的词典记录
  const res = createDictionary(root.bm25, name, rows);
  if (!res.ok) {
    toast("warning", res.error);
    return;
  }
  saveSettings();
  closeModal(DICT_MODAL_ID);
  refreshDictSelect(res.name);
  markDirty(document.getElementById("gm-kb-c"));
  try {
    window.dispatchEvent(new CustomEvent("grudge:dicts_changed", { detail: { name: res.name, from: "kb" } }));
  } catch (e) {
    /* 通知别的页失败无所谓,它们切页时会重读 */
  }
  toast("success", `词典「${res.name}」已保存(${res.words.length} 条),已在「关键词库用哪个词典」里选上;要把它当默认词典,点这张卡的「保存」。`);
}

// ==========================================
// 卡D:找到的内容放在哪
// ==========================================
async function saveInjectCard() {
  const cardEl = document.getElementById("gm-kb-d");
  const template = String($("#kb_inject_template").val() ?? "");
  const strategy = String($("#kb_inject_strategy").val() ?? "constant");
  const keys = String($("#gm-kb-selective-keys").val() ?? "").trim();
  if (template.trim() && !/\{\{knowledge\}\}/i.test(template)) {
    const ok = await gmConfirm({
      title: "模板里没有 {{knowledge}},照样保存?",
      items: ["查到的资料只会填进 {{knowledge}} 的位置;模板里没有它,资料就放不进去,只会插入模板里的固定文字", "想放资料就点「取消」,在模板里加上 {{knowledge}}"],
      okText: "照样保存",
    });
    if (!ok) return;
  }
  if (strategy === "selective" && !keys) {
    const ok = await gmConfirm({
      title: "选了「按需」却没填关键词,照样保存?",
      items: ["不填关键词时,条目只认一个内部用的关键词,聊天里几乎不会出现,等于基本不插入", "想每轮都插就选「每轮都插」"],
      okText: "照样保存",
    });
    if (!ok) return;
  }
  const inj = kbSettings().knowledge_injection;
  inj.strategy = INJECT_STRATEGIES.includes(strategy) ? strategy : "constant";
  inj.selective_keys = keys;
  const pos = String($("#kb_inject_position").val() ?? "");
  inj.position = INJECT_POSITIONS.includes(pos) ? pos : "before_character_definition";
  const role = String($("#kb_inject_role").val() ?? "");
  inj.role = INJECT_ROLES.includes(role) ? role : "system";
  inj.depth = clampNumber($("#kb_inject_depth").val(), { min: 0, max: 999, integer: true, fallback: inj.depth ?? 0 });
  inj.order = clampNumber($("#kb_inject_order").val(), { min: 0, max: 9999, integer: true, fallback: inj.order ?? 100 });
  inj.template = template;
  $("#kb_inject_depth").val(inj.depth);
  $("#kb_inject_order").val(inj.order);
  saveSettings();
  clearDirty(cardEl);
  // 立刻把新的位置、顺序写进本聊天世界书里已有的条目(顺带也按记忆检索页已保存的设置调整聊天记忆条目)
  try {
    if (typeof syncRagSettingsToWorldbook === "function") await syncRagSettingsToWorldbook();
    toast("success", "已保存(全局)。本聊天世界书里已有的知识库条目也按新设置调整了;下次生成按新设置插入。");
  } catch (e) {
    toast("warning", `设置已保存,但本聊天世界书里的条目没改成:${e?.message || e}。下次生成时会按新设置写。`);
  }
}

// 只在「按需」时可填关键词;只在按深度插入时可选身份和深度;填了切分符时字数不起作用
function syncDependentRows() {
  const setRow = (rowId, ctrlIds, enabled) => {
    document.getElementById(rowId)?.classList.toggle("is-disabled", !enabled);
    for (const id of ctrlIds) {
      const el = document.getElementById(id);
      if (el) el.disabled = !enabled;
    }
  };
  setRow("gm-kb-row-keys", ["gm-kb-selective-keys"], $("#kb_inject_strategy").val() === "selective");
  const atDepth = $("#kb_inject_position").val() === "at_depth";
  setRow("gm-kb-row-role", ["kb_inject_role"], atDepth);
  setRow("gm-kb-row-depth", ["kb_inject_depth"], atDepth);
  setRow("gm-kb-row-chunk", ["kb_build_chunk_size"], String($("#kb_build_delimiter").val() ?? "").trim() === "");
}

// ==========================================
// 更多设置 › 轮换与季节
// ==========================================
function saveMoreCard() {
  const kb = kbSettings().knowledge_base;
  const rt = clampNumber($("#gm-kb-rotate-turns").val(), { min: 0, max: 20, integer: true, fallback: kb.rotate_turns ?? 3 });
  kb.rotate_turns = rt;
  $("#gm-kb-rotate-turns").val(rt);
  const lock = String($("#gm-kb-season-lock").val() ?? "auto");
  kb.season_lock = SEASON_LOCKS.includes(lock) ? lock : "auto";
  saveSettings();
  toast("success", `已保存(全局)${rt === 0 ? "。轮换已关" : ""}`);
}

// ==========================================
// 事件
// ==========================================
function bindPageEvents(root) {
  if (root.__gmKbBound) return;
  root.__gmKbBound = true;
  const $r = $(root);
  $r.on("change", "#kb_master_switch", onMasterSwitch);
  $r.on("click", "#btn_kb_refresh_list", () => renderKbList());
  $r.on("click", "#btn_kb_save_char_settings", () => saveCardLibs());
  $r.on("click", ".kb-toggle-vector, .kb-toggle-bm25", onToggleClick);
  $r.on("click", ".btn-kb-view", (e) => openViewModal(e.currentTarget.dataset.name));
  $r.on("click", ".btn-kb-more", (e) => openRowActions(e.currentTarget.dataset.name));
  $r.on("click", ".btn-rebuild-bm25", (e) => openBm25Rebuild(e.currentTarget.dataset.name));
  $r.on("click", "#btn_kb_save_search", saveSearchCard);
  $r.on("click", "#btn_kb_view_log", openLogModal);
  $r.on("click", "#btn_kb_select_file", () => document.getElementById("kb_input_file")?.click());
  $r.on("change", "#kb_input_file", onFilesChosen);
  $r.on("click", "#btn_kb_clear_file", clearChosenFiles);
  $r.on("input change", "#kb_build_delimiter", syncDependentRows);
  $r.on("change", "#kb_build_write_vector, #kb_build_write_bm25", onWriteToggles);
  $r.on("click", "#btn_kb_add_dict", openDictModal);
  $r.on("click", "#btn_kb_save_config", saveBuildCard);
  $r.on("click", "#btn_kb_execute_build", runBuild);
  $r.on("change", "#kb_inject_strategy, #kb_inject_position", syncDependentRows);
  $r.on("click", "#btn_kb_save_injection", saveInjectCard);
  $r.on("click", "#gm-kb-save-more", saveMoreCard);
  // 跳到别的页的折叠区里:外壳只会展开目标本身是折叠区的情况,这里先把目标外面那层折叠区打开(本处理先于外壳执行)
  $r.on("click", "[data-go-target]", (e) => {
    const target = document.getElementById(e.currentTarget.dataset.goTarget || "");
    const details = target?.closest("details");
    if (details) details.open = true;
  });
}

// 弹窗挂在 #gm-layer 里(不在页面容器下),事件委托在 document 上;页面切换回调、酒馆的切聊天事件也只挂一次
function bindGlobalOnce() {
  if (globalBound) return;
  globalBound = true;
  const $d = $(document);
  $d.on("change", "#modal_kb_select", () => loadViewSlices());
  $d.on("click", "#btn_modal_kb_refresh", () => loadViewSlices({ refetch: true }));
  $d.on("click", "#btn_kb_modal_prev_page", () => {
    viewState.page--;
    renderViewPage();
  });
  $d.on("click", "#btn_kb_modal_next_page", () => {
    viewState.page++;
    renderViewPage();
  });
  $d.on("click keydown", `#${VIEW_MODAL_ID} .toggle-content-area`, function (e) {
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    const slice = this.closest(".gm-kb-slice");
    const body = slice?.querySelector(".gm-kb-slice-body");
    if (!body) return;
    const open = body.style.display === "none";
    body.style.display = open ? "" : "none";
    slice.classList.toggle("is-open", open);
  });
  $d.on("click", "#btn_modal_confirm_bm25", () => onConfirmBm25());
  $d.on("click", "#btn_kb_dict_add_row", () => addDictRow());
  $d.on("click", `#${DICT_MODAL_ID} .btn-del-dict-row`, onDelDictRow);
  $d.on("click", "#btn_kb_dict_save_modal", () => saveNewDict());

  // 切到本页时刷新:词典列表(别的页可能新建了词典)、库清单(保留没保存的勾选)
  onPageShow(PAGE_ID, () => {
    refreshDictSelect();
    updateCardAState();
    renderKbList();
  });

  // 切聊天 / 换角色卡:只刷新本卡的部分
  try {
    const ctx = stCtx();
    const ev = ctx?.event_types?.CHAT_CHANGED || "chat_id_changed";
    ctx?.eventSource?.on?.(ev, () => onContextChanged());
  } catch (e) {
    console.warn("[记恶 KB] 挂切聊天事件失败(index.js 重调 initKnowledgeSettings 时照样会刷新):", e);
  }
}

// 换了角色卡:本卡列表里没保存的勾选作废,按新卡重读;同一张卡换聊天什么都不做(勾选按卡存,和聊天无关)
function onContextChanged() {
  clearTimeout(ctxTimer);
  ctxTimer = setTimeout(() => {
    const key = currentCharacter()?.key || "";
    if (key === lastCharKey) return;
    lastCharKey = key;
    clearDirty(document.getElementById("gm-kb-a"));
    updateCardAState();
    if (isPageVisible(PAGE_ID)) renderKbList({ preserve: false });
  }, 30);
}

// ==========================================
// 初始化(可以重复调用:第一次画整页;之后只按当前角色卡刷新本卡部分,全局卡里没保存的改动留着)
// ==========================================
export function initKnowledgeSettings() {
  const root = document.getElementById(ROOT_ID);
  if (!root) return;
  if (!root.querySelector("#gm-kb-a")) {
    root.innerHTML = pageHtml();
    ensureModals();
    bindPageEvents(root);
    bindGlobalOnce();
    lastCharKey = currentCharacter()?.key || "";
    syncDependentRows();
    updateCardAState();
    if (isPageVisible(PAGE_ID)) renderKbList({ preserve: false });
    return;
  }
  onContextChanged();
}

// ==========================================
// 供检索调用的载荷(interceptor.js、recall.js、检索实验室在用;名字和返回形状不变)
//  { kbContext: { ids, strategy, exclude_keys, season }, bm25ConfigsKb: [{dbId, dictionary}] }
//  知识库关着时 { kbContext: { ids: [], strategy }, bm25ConfigsKb: [] }:检索时不查知识库
// ==========================================
export function getKbSearchPayload() {
  const settings = kbSettings();
  const ctx = stCtx();
  const root = rootSettings();
  let recentWindow = [];
  try {
    recentWindow = ctx?.chatMetadata?.["grudge_kb_recent_keys"] || [];
  } catch (e) {
    console.warn("[记恶 KB 轮换] 读取冷却窗口失败(按无冷却继续):", e);
  }
  let season = null;
  if (settings.kb_enabled !== false) {
    try {
      season = detectSeasonFromChat(ctx?.chat || [], settings.knowledge_base?.season_lock ?? "auto");
    } catch (e) {
      console.warn("[记恶 KB 季节] 检测失败,按不过滤处理:", e);
    }
  }
  const payload = buildKbSearchPayload({
    settings,
    charLibs: charKbSettings().libs || [],
    dictMapping: root.kb?.dict_mapping || {},
    customDicts: root.bm25?.custom_dicts || {},
    recentWindow,
    season,
  });
  console.log("[记恶 KB Payload] 知识库检索载荷:", {
    enabled: settings.kb_enabled !== false,
    vectorIds: payload.kbContext.ids,
    bm25Libs: payload.bm25ConfigsKb.map((c) => c.dbId),
    kbExcludeKeys: payload.kbContext.exclude_keys?.length || 0,
    season: payload.kbContext.season || "(不过滤)",
  });
  return payload;
}
