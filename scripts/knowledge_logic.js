import { callBackend } from "./db_api.js"; // 复用底层请求函数(建向量库时要带向量模型的连接)
import { reportIncident } from "./utils.js";

// ==========================================
// 知识库的逻辑层(knowledge_logic.js)
// 上传建库 + 一组不碰界面的纯函数(设置补全、数字夹取、本卡勾选合并、检索载荷、词典、确认框文案),
// 界面在 knowledge.js。纯函数都有单元测试(tests/knowledge.test.mjs)。
// ==========================================

const API_BASE = "/api/plugins/grudge-rag";

// 知识库的默认设置(全局,存在 extension_settings.grudge_memory_system.kb_settings)
// 2026-11-28:去掉了 knowledge_base.scan_floors(前后端都没有代码读它);
// 加了 knowledge_injection.selective_keys(「按需」插入时的关键词,逗号或换行分隔,由世界书条目使用)
export const DEFAULT_KB_SETTINGS = {
  kb_enabled: true,
  knowledge_base: {
    delimiter: "",
    chunk_size: 500,
    write_vector: true,
    write_bm25: true,
    dictionary: "default",
    search_top_k: 3, // 按意思找(向量)每轮最多几段;0 = 这一路不查
    min_score: 0.5, // 按意思找的最低相关度;0 = 不设门槛
    bm25_top_k: 3, // 按关键词找每轮最多几段;0 = 这一路不查
    rotate_turns: 3, // 最近 N 轮放进过提示词的块下一轮先让位;0 = 关
    season_lock: "auto", // auto=看最近几条回复的时间头判断 / off=关 / 春夏秋冬=锁定
  },
  knowledge_injection: {
    strategy: "constant",
    selective_keys: "",
    position: "before_character_definition",
    role: "system",
    depth: 0,
    order: 100,
    template: "以下是相关设定：\n{{knowledge}}",
  },
};

export const SEASON_LOCKS = ["auto", "off", "春", "夏", "秋", "冬"];
export const INJECT_STRATEGIES = ["constant", "selective"];
export const INJECT_POSITIONS = ["before_character_definition", "after_character_definition", "at_depth"];
export const INJECT_ROLES = ["system", "user", "assistant"];

// 后端把 min_score 当假值处理(`min_score || 0.5`),填 0 会被换成 0.5。
// 发给后端时把 0 换成这个极小的正数,效果等于"不设门槛"(2026-11-28,毛病 56)
export const KB_MIN_SCORE_ZERO = 0.000001;

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function deepFill(target, defaults) {
  for (const [k, v] of Object.entries(defaults)) {
    if (isPlainObject(v)) {
      if (!isPlainObject(target[k])) target[k] = {};
      deepFill(target[k], v);
    } else if (target[k] === undefined) {
      target[k] = Array.isArray(v) ? [...v] : v;
    }
  }
}

// 把已存的知识库设置补全默认值:只补缺的键,已有的值(包括 0、空字符串)原样保留;
// 就地修改并返回同一个对象(别处拿着的引用不会失效)。顺手删掉没人读的 scan_floors。
export function fillKbDefaults(saved) {
  const base = isPlainObject(saved) ? saved : {};
  deepFill(base, DEFAULT_KB_SETTINGS);
  if (isPlainObject(base.knowledge_base)) delete base.knowledge_base.scan_floors;
  return base;
}

// 数字框取值:0 是合法值;空、非数字时用 fallback;超出范围夹到范围内(毛病 54–56 的写法)
export function clampNumber(value, { min = -Infinity, max = Infinity, fallback = 0, integer = false, decimals } = {}) {
  let n = typeof value === "number" ? value : parseFloat(String(value ?? "").trim());
  if (!Number.isFinite(n)) n = Number(fallback);
  if (!Number.isFinite(n)) n = Number.isFinite(min) ? min : 0;
  if (integer) n = Math.round(n);
  if (decimals !== undefined) n = Number(n.toFixed(decimals));
  return Math.min(max, Math.max(min, n));
}

// 知识库名 → 词典 的映射:兼容旧的纯字符串写法和新的 {dict, dirty}
export function readDictMapping(raw) {
  if (isPlainObject(raw)) return { dict: typeof raw.dict === "string" ? raw.dict : "", dirty: raw.dirty === true };
  if (typeof raw === "string") return { dict: raw, dirty: false };
  return { dict: "", dirty: false };
}

// 文件名 → 知识库名(和后端 /import_knowledge 的算法一致)
export function kbNameFromFile(fileName) {
  const safe = String(fileName ?? "")
    .replace(/\.[^/.]+$/, "")
    .replace(/[^a-zA-Z0-9@\-\._一-龥]/g, "_");
  return `kb_${safe}`;
}

export function kbDisplayName(kbName) {
  return String(kbName ?? "").replace(/^kb_/, "");
}

// 「保存到本卡」:把列表里显示的勾选合并进角色卡上原有的记录(毛病 23)。
//  existing:卡上原来的 [{name, vector_enabled, bm25_enabled}]
//  rows:列表里显示的 [{name, vector, bm25}];vector / bm25 为 null 表示那一种库的清单没读到,沿用卡上原值
//  vectorOk / bm25Ok:两种库的清单这次是否都读到了。都读到时,卡上记着、但两种库都已不存在的去掉;
//  只要有一种没读到,列表里没显示的库一律原样保留(以前会被整份覆盖清掉)。
// 两个开关都关的库不写进卡(和以前一样)。
export function mergeCardLibs(existing, rows, { vectorOk = true, bm25Ok = true } = {}) {
  const map = new Map();
  for (const lib of Array.isArray(existing) ? existing : []) {
    if (!lib || typeof lib.name !== "string" || !lib.name) continue;
    map.set(lib.name, { ...lib, vector_enabled: lib.vector_enabled === true, bm25_enabled: lib.bm25_enabled === true });
  }
  const shown = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r.name !== "string" || !r.name) continue;
    shown.add(r.name);
    const prev = map.get(r.name) || { name: r.name, vector_enabled: false, bm25_enabled: false };
    const next = { ...prev };
    if (r.vector === true || r.vector === false) next.vector_enabled = r.vector;
    if (r.bm25 === true || r.bm25 === false) next.bm25_enabled = r.bm25;
    map.set(r.name, next);
  }
  if (vectorOk && bm25Ok) {
    for (const name of [...map.keys()]) if (!shown.has(name)) map.delete(name);
  }
  return [...map.values()].filter((l) => l.vector_enabled || l.bm25_enabled);
}

function readTopK(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 3;
}

// 发给后端的检索参数:knowledge_base 的副本,min_score 填 0 时换成极小正数
export function backendStrategy(kbBase) {
  const s = { ...(isPlainObject(kbBase) ? kbBase : {}) };
  const ms = Number(s.min_score);
  if (Number.isFinite(ms) && ms <= 0) s.min_score = KB_MIN_SCORE_ZERO;
  return s;
}

// 轮换冷却:最近 rotateTurns 轮注入过的块(doc_name#chunk_index)
export function excludeKeysFromWindow(win, rotateTurns) {
  const n = Number(rotateTurns);
  if (!Number.isFinite(n) || n <= 0 || !Array.isArray(win)) return [];
  return [...new Set(win.slice(-Math.floor(n)).flatMap((e) => (Array.isArray(e?.keys) ? e.keys : [])))];
}

// 每轮检索的知识库载荷(getKbSearchPayload 的核心,不碰酒馆全局)。
//  settings:补全过默认值的 kb_settings;charLibs:本卡勾选;dictMapping:知识库名→词典;
//  customDicts:全部词典;recentWindow:本聊天的轮换记录;season:已判断出的季节或 null
// 知识库关着时返回空载荷(不查知识库);某一路的数量填 0 时那一路不查。
export function buildKbSearchPayload({ settings, charLibs, dictMapping, customDicts, recentWindow, season } = {}) {
  const s = isPlainObject(settings) ? settings : {};
  const kbBase = isPlainObject(s.knowledge_base) ? s.knowledge_base : {};
  const strategy = backendStrategy(kbBase);
  if (s.kb_enabled === false) {
    return { kbContext: { ids: [], strategy }, bm25ConfigsKb: [] };
  }
  const vecOn = readTopK(kbBase.search_top_k) > 0;
  const bmOn = readTopK(kbBase.bm25_top_k) > 0;
  const ids = [];
  const bm25ConfigsKb = [];
  for (const lib of Array.isArray(charLibs) ? charLibs : []) {
    if (!lib || typeof lib.name !== "string" || !lib.name) continue;
    if (lib.vector_enabled && vecOn) ids.push(lib.name);
    if (lib.bm25_enabled && bmOn) {
      const { dict } = readDictMapping(dictMapping?.[lib.name]);
      const words = dict ? customDicts?.[dict]?.words : null;
      bm25ConfigsKb.push({ dbId: lib.name, dictionary: Array.isArray(words) ? words : [] });
    }
  }
  return {
    kbContext: {
      ids,
      strategy,
      exclude_keys: excludeKeysFromWindow(recentWindow, kbBase.rotate_turns ?? 3),
      season: season ?? null,
    },
    bm25ConfigsKb,
  };
}

// 季节判断:手动锁优先;auto 时看最近 3 条 AI 回复开头的时间头(『✨ 日期 · … · 天气 ✨』),
// 日期→月份→季节,读不到月份再看天气词,都没有就不过滤。后端只按 夏↔冬 互斥过滤向量那一路。
export function detectSeasonFromChat(chat, lock = "auto") {
  if (lock === "off") return null;
  if (["春", "夏", "秋", "冬"].includes(lock)) return lock;
  const list = Array.isArray(chat) ? chat : [];
  let checked = 0;
  for (let i = list.length - 1; i >= 0 && checked < 3; i--) {
    const msg = list[i];
    if (!msg || msg.is_user || msg.is_system) continue;
    checked++;
    const header = String(msg.mes || "").match(/『✨(.+?)✨』/);
    if (!header) continue;
    const h = header[1];
    const dm = h.match(/\d{4}[\/年.\-](\d{1,2})/) || h.match(/(?:^|\D)(\d{1,2})月/);
    const month = dm ? parseInt(dm[1], 10) : NaN;
    if (month >= 1 && month <= 12) {
      if (month >= 3 && month <= 5) return "春";
      if (month >= 6 && month <= 8) return "夏";
      if (month >= 9 && month <= 11) return "秋";
      return "冬";
    }
    if (/雪|严寒|冰封|寒潮|凛冬/.test(h)) return "冬";
    if (/酷暑|炎热|闷热|热浪|盛夏/.test(h)) return "夏";
  }
  return null;
}

// ---------- 词典 ----------
function splitWords(s, re = /[,，、|\n]/) {
  return [...new Set(String(s ?? "").split(re).map((t) => t.trim()).filter(Boolean))];
}

// 新词典的名字:不能空、不能和已有的重名
export function validateNewDictName(name, existingNames = []) {
  const n = String(name ?? "").trim();
  if (!n) return "先填词典名称";
  if (n.length > 60) return "词典名称太长了(最多 60 个字)";
  if ((existingNames || []).includes(n)) return `已经有叫「${n}」的词典了,换个名字`;
  return "";
}

// 新词典的词条:rows=[{trigger, index}];整行空的跳过;有触发词没填「记成哪个词」的报错;
// 触发词统一成「词, 词」的写法(后端按逗号切),完全重复的行只留一条
export function normalizeDictWords(rows) {
  const words = [];
  const errors = [];
  const seen = new Set();
  (Array.isArray(rows) ? rows : []).forEach((r, i) => {
    const trigger = splitWords(r?.trigger).join(", ");
    const index = String(r?.index ?? "").trim();
    if (!index && !trigger) return;
    if (!index) {
      errors.push(`第 ${i + 1} 行没填「记成哪个词」`);
      return;
    }
    const key = `${trigger}\u0000${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    words.push({ trigger, index });
  });
  return { words, errors };
}

// 在 bm25.custom_dicts 里建一个新词典(真正存下;调用方负责保存设置)。返回 {ok, error, words}
// 只动 custom_dicts 这一个键:不改「正在编辑的词典」(current_dict),也不碰任何库的词典记录
export function createDictionary(bm25Settings, name, rows) {
  if (!isPlainObject(bm25Settings)) return { ok: false, error: "关键词检索的设置还没准备好" };
  if (!isPlainObject(bm25Settings.custom_dicts)) bm25Settings.custom_dicts = {};
  const n = String(name ?? "").trim();
  const nameErr = validateNewDictName(n, Object.keys(bm25Settings.custom_dicts));
  if (nameErr) return { ok: false, error: nameErr };
  const { words, errors } = normalizeDictWords(rows);
  if (errors.length) return { ok: false, error: errors[0] };
  bm25Settings.custom_dicts[n] = { words };
  return { ok: true, name: n, words };
}

// 一段文字会被词典记上哪些词(和后端建关键词库时的规则一致:触发词或「记成的词」本身出现就记上)
export function matchDictWords(text, words) {
  const t = String(text ?? "");
  const out = [];
  for (const w of Array.isArray(words) ? words : []) {
    const idx = splitWords(w?.index, /[,，|]/);
    const trig = splitWords(w?.trigger, /[,，|]/);
    const all = [...new Set([...trig, ...idx])];
    if (all.some((x) => t.includes(x))) out.push(...idx);
  }
  return [...new Set(out)];
}

// 检索记录里「命中的词」:去掉单个字母数字、纯符号和几个没意义的单字
const UI_STOP_WORDS = new Set(["放", "回", "问", "手", "耳", "后", "还", "去", "来", "像", "般", "为", "内"]);
export function filterMatchedTerms(terms) {
  return (Array.isArray(terms) ? terms : [])
    .map((t) => String(t ?? "").trim())
    .filter((t) => {
      if (!t) return false;
      if (t.length === 1 && /[a-zA-Z0-9]/.test(t)) return false;
      if (!/[一-龥a-zA-Z]/.test(t)) return false;
      return !UI_STOP_WORDS.has(t);
    });
}

// ---------- 确认框文案(和后端的实际行为对齐;单元测试里核对关键说法)----------
// 重建 / 新建关键词库(毛病 4:后端重建时保留向量库里没有的段、建好才替换,不先删)
export function bm25RebuildConfirmItems({ display, dictLabel, hasVector, hasBm25 }) {
  const items = [];
  items.push(
    hasBm25
      ? `按词典「${dictLabel}」把「${display}」的关键词索引整个重算一遍;不调模型,不花额度`
      : `按词典「${dictLabel}」给「${display}」建关键词库;不调模型,不花额度`,
  );
  if (hasVector && hasBm25) items.push("原文取自这个库的向量库;关键词库里有、向量库里没有的段(比如当初向量化失败的)也会保留,不会丢");
  else if (hasVector) items.push("原文取自这个库的向量库");
  else items.push("这个库没有向量库,原文取自现有的关键词库");
  items.push(hasBm25 ? "建好后直接替换旧的关键词库;中途失败的话,旧的关键词库和词典记录都原样不动" : "中途失败的话,词典记录不改");
  items.push(`以后这个库记作用词典「${dictLabel}」${hasBm25 ? ",「词典改过,需要重建」的提示会消掉" : ""}`);
  return items;
}

// 删向量库 / 删关键词库(毛病 92:删了向量库还能从关键词库的原文重建)
export function deleteConfirmItems(kind, { display, hasVector, hasBm25 }) {
  if (kind === "vector") {
    return [
      `删掉「${display}」的向量文件,按意思找就查不到这个库了`,
      hasBm25
        ? "关键词库不动,还能按关键词查;以后想要回向量库,可以用「从关键词库建向量库」拿关键词库里的原文重建(要花向量模型的额度)"
        : "这个库没有关键词库:删掉后库里的原文就没了,只能拿原文件重新建库",
      "删除不能撤销",
    ];
  }
  return [
    `删掉「${display}」的关键词索引文件,按关键词找就查不到这个库了`,
    hasVector
      ? "向量库不动,还能按意思查;以后可以用「按词典重建关键词库」拿向量库里的原文重建,不花额度"
      : "这个库没有向量库:删掉后库里的原文就没了,只能拿原文件重新建库",
    "这个库记的词典(和「词典改过」的提示)一起清掉",
    "删除不能撤销",
  ];
}

// 重新向量化 / 从关键词库建向量库
export function vectorRebuildConfirmItems({ display, hasVector }) {
  return hasVector
    ? [
        `把「${display}」向量库里的每一段重新发给向量模型,存成新的向量`,
        "会花向量模型的额度;段多的话要等好几分钟,这期间别关酒馆页面",
        "一般在换了向量模型之后用;中途因为额度或密钥问题停下时,没处理到的段保留旧向量",
        "关键词库不受影响",
      ]
    : [
        `从「${display}」的关键词库里取出原文,逐段发给向量模型,建一个新的向量库`,
        "会花向量模型的额度;段多的话要等好几分钟,这期间别关酒馆页面",
        "关键词库不受影响",
      ];
}

// 一键构建
//  names:要建的库名(每个文件一个);existing:已经有的库名;listKnown:两种库的清单是否都读到了
export function buildConfirmItems({ names, existing, listKnown = true, delimiter, chunkSize, writeVector, writeBm25, dictLabel }) {
  const list = Array.isArray(names) ? names : [];
  const have = new Set(Array.isArray(existing) ? existing : []);
  const shown = list.map(kbDisplayName);
  const items = [`建 ${list.length} 个库:${shown.join("、")}(每个文件一个库,库名取文件名)`];
  items.push(String(delimiter ?? "").trim() ? `按「${delimiter}」切块(字数设置不起作用)` : `按字数切块,每块大约 ${chunkSize} 字`);
  items.push(writeVector ? "建向量库:每一块都要发给向量模型,会花向量模型的额度;大文件要等几分钟,这期间别关酒馆页面" : "不建向量库(不调向量模型)");
  items.push(writeBm25 ? `建关键词库,用词典「${dictLabel}」,不调模型` : "不建关键词库");
  const dup = [...new Set(list.filter((n) => have.has(n)))];
  if (dup.length) {
    const kinds = [writeVector ? "向量库" : "", writeBm25 ? "关键词库" : ""].filter(Boolean).join("和");
    items.push(`${dup.map(kbDisplayName).join("、")} 已经有了:它的${kinds}会先清空再重建,原来的内容不能恢复`);
  }
  if (!listKnown) items.push("库清单没读全,没法确认有没有同名的库:同名的库会被清空重建");
  if (new Set(list).size < list.length) items.push("有几个文件去掉扩展名后同名,后建的会覆盖先建的");
  items.push("建好的库默认不参与检索:要在上面「知识库」卡里勾上,再点「保存到本卡」");
  return items;
}

// ---------- 上传建库 ----------
function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(String(e.target?.result ?? ""));
    reader.onerror = () => reject(new Error(`读不出文件 ${file?.name || ""}`));
    reader.readAsText(file);
  });
}

// 只建关键词库时用:不调向量模型,也就不要求先填好向量模型(callBackend 发 POST 前会检查向量模型的密钥)
function postBackendJson(endpoint, data) {
  return new Promise((resolve, reject) => {
    $.ajax({
      url: `${API_BASE}${endpoint}`,
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify(data),
      timeout: 0, // 建库是长任务,不限时
      success: (res) => resolve(res),
      error: (xhr) => {
        let msg = "";
        try {
          msg = JSON.parse(xhr.responseText)?.message || "";
        } catch (e) {
          msg = String(xhr.responseText || "")
            .replace(/<[^>]*>?/gm, "")
            .trim()
            .slice(0, 150);
        }
        if (!msg) msg = xhr.status === 0 ? "连不上后端(检查后端是否启动)" : `后端报错(HTTP ${xhr.status})`;
        const err = new Error(msg);
        err.status = xhr.status;
        reject(err);
      },
    });
  });
}

// 上传一个文件建成知识库。config: {delimiter, chunk_size, write_vector, write_bm25, dictName, dictContent}
export async function uploadKnowledgeBase(file, config) {
  const content = await readFileAsText(file);
  const payload = {
    fileName: file.name,
    fileContent: content,
    settings: {
      delimiter: config.delimiter,
      chunk_size: config.chunk_size,
    },
    vectorConfig: { enabled: !!config.write_vector },
    bm25Config: {
      enabled: !!config.write_bm25,
      dictionary: config.dictContent || [],
    },
  };

  // 建库是长任务:后端在单次请求内逐块调 embed,大文件合法耗时数分钟,
  // 必须不限时(timeoutMs=0),否则 30s 超时半途而废。quiet:失败由调用方统一提示,不弹两遍
  const response = config.write_vector
    ? await callBackend("/import_knowledge", payload, "POST", 0, { quiet: true })
    : await postBackendJson("/import_knowledge", payload);

  // 后端返回真实成功数;有片段向量化失败时记事故日志(分类见 response.category)
  if (response && Number(response.failed) > 0) {
    reportIncident(
      "rag_embed",
      `知识库 ${file.name} 向量化失败 ${response.failed}/${response.chunks ?? "?"} 片段(${response.category || "unknown"})`,
      JSON.stringify({
        collectionId: response.collectionId,
        count: response.count,
        failed: response.failed,
        category: response.category,
        until: response.until,
      }),
      { channel: "rag", category: response.category || null },
    );
  }
  if (response && response.warning) {
    reportIncident(
      "rag_embed",
      `知识库 ${file.name} 身份文件: ${response.warning}`,
      JSON.stringify({ collectionId: response.collectionId }),
      { channel: "rag" },
    );
  }
  return response;
}
