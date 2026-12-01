// @ts-nocheck
// scripts/bm25_logic.js —— 按关键词找(关键词检索,代码里叫 BM25)的逻辑层:词典存取、关键词索引的构建与重建、
// 检索词的拼法。界面在 scripts/bm25.js。
//
// 几处约定:
//  · 设置存在 extension_settings.grudge_memory_system.bm25:词典池 custom_dicts、库→词典映射 dict_mapping、
//    检索词设置 content_settings 等;知识库的「库→词典」映射另存在 grudge_memory_system.kb.dict_mapping。
//  · 关键词库的名字 = 聊天文件名去掉 .jsonl,再把空格等字符换成 _(和后端一致)。dict_mapping 一律用这个名字做键;
//    旧版单段构建用过没清洗的聊天 ID 做键,读的时候兼容,写的时候挪到新键上(毛病 58)。
//  · 建索引(单段、整库、按词典差异)一律用词典本身,不看「按关键词找」开没开;
//    getBm25BackendConfig 是给检索用的,开关关着时返回 {enabled:false}。
//
// 给别的页用的词典存取(知识库页「新增词典」等):getDictionaryNames / getDictionaryWords / createDictionary,
// 词条用 normalizeDictWords 整理;保存并按需重建用 saveDictionaryAndRebuild(参数和以前一样)。
import { getGrudgeConfig } from "./api.js"; // eslint-disable-line no-unused-vars
import { processMacros, applyRegexRules } from "./utils.js";
import { safeGetChatWorldbookName, getSummaryTextFromEntry } from "./worldbook_api.js";

// ======================= 旧接口(别再用) =======================
// 注意:下面两个读写的是另一个早就不用的设置键 grudge_bm25_system,不是真正在用的
// grudge_memory_system.bm25。保留只为不改导出;新代码请用 ensureBm25Settings / getDictionaryNames 等。
const DEFAULT_BM25_SETTINGS = {
  bm25_enabled: true,
  current_dict: "default_dict",
  auto_build: true,
  search_top_k: 3,
  dictionaries: {
    default_dict: [{ trigger: "魔法, 法术", index: "魔法" }],
  },
  chat_dict_bindings: {},
};

export function getBm25Settings() {
  const context = SillyTavern.getContext();
  let settings = context.extensionSettings?.["grudge_bm25_system"];
  if (!settings) {
    settings = JSON.parse(JSON.stringify(DEFAULT_BM25_SETTINGS));
    context.extensionSettings["grudge_bm25_system"] = settings;
  }
  return settings;
}

export async function saveBm25Settings(newSettings) {
  const context = SillyTavern.getContext();
  context.extensionSettings["grudge_bm25_system"] = newSettings;
  await context.saveSettings();
}

// ======================= 设置对象 =======================

/**
 * 取真正在用的关键词检索设置(活对象,没有的部分按缺省补上,只补内存,不存盘)。
 * 「按关键词找」「自动建关键词索引」两个开关没写过时按开处理(检索、自动构建的判断一直是「不等于 false 就算开」),
 * 这里把 undefined 补成 true,让界面显示和各处判断一致。
 */
export function ensureBm25Settings() {
  const { extensionSettings } = SillyTavern.getContext();
  if (!extensionSettings.grudge_memory_system) extensionSettings.grudge_memory_system = {};
  const root = extensionSettings.grudge_memory_system;
  if (!root.bm25) {
    root.bm25 = {
      bm25_enabled: true,
      auto_build: true,
      search_top_k: 3,
      custom_dicts: { default_dict: { words: [] } },
    };
  }
  const b = root.bm25;
  if (b.bm25_enabled === undefined) b.bm25_enabled = true;
  if (b.auto_build === undefined) b.auto_build = true;
  if (!b.content_settings) {
    b.content_settings = {
      reuse_rag_regex: true,
      regex_list: [],
      skip_layer_zero: true,
      regex_skip_user: false,
      exclude_user: false,
      prompt_items: [{ type: "core", id: "floor_content", count: 2 }],
    };
  }
  if (!b.dict_mapping) b.dict_mapping = {};
  if (!b.custom_dicts) b.custom_dicts = {};
  return b;
}

function saveSettingsSoon() {
  try {
    SillyTavern.getContext().saveSettingsDebounced?.();
  } catch (e) {
    /* 存不了就算了,下次别的保存会带上 */
  }
}

// 词典变了(新建、删除、自动并词)时通知界面刷新;没有页面(单元测试)时什么都不做
function notifyDictChanged(dictName, detail = {}) {
  try {
    if (typeof document === "undefined" || typeof document.dispatchEvent !== "function") return;
    if (typeof CustomEvent !== "function") return;
    document.dispatchEvent(new CustomEvent("grudge:bm25_dict_changed", { detail: { dictName, ...detail } }));
  } catch (e) {
    /* 通知失败不影响保存 */
  }
}

// ======================= 纯函数(可单测) =======================

const LIB_NAME_RE = /[^a-zA-Z0-9@\-\._一-龥]/g;

/** 库名清洗:和后端 rebuild_collection / delete_single 的写法一致 */
export function sanitizeLibName(name) {
  return String(name ?? "").replace(LIB_NAME_RE, "_");
}

/** 聊天文件名 → 关键词库名 */
export function chatIdToLibName(chatId) {
  return sanitizeLibName(rawChatKey(chatId));
}

/** 聊天文件名去掉 .jsonl(旧版单段构建拿它当映射的键,没清洗) */
export function rawChatKey(chatId) {
  return chatId ? String(chatId).replace(/\.jsonl?$/i, "") : "default";
}

/** 库→词典映射里取某个库的那一条:先按清洗过的库名,再按旧版没清洗的键(毛病 58) */
export function getLibMapping(dictMapping, libName, rawKey) {
  const m = dictMapping || {};
  if (libName && m[libName]) return m[libName];
  if (rawKey && rawKey !== libName && m[rawKey]) return m[rawKey];
  return null;
}

/** 这个库按关键词找时用哪个词典:库自己的映射优先,没有映射才用角色卡的默认词典 */
export function resolveChatDictName({ dictMapping, libName, rawKey, boundDict } = {}) {
  return getLibMapping(dictMapping, libName, rawKey)?.dict || boundDict || null;
}

/** 把旧键(没清洗的聊天 ID)上的映射挪到清洗过的库名上;两边都有时词典取新键的、「要重建」取两边任一 */
export function migrateLegacyMapping(dictMapping, libName, rawKey) {
  if (!dictMapping || !rawKey || !libName || rawKey === libName) return false;
  const legacy = dictMapping[rawKey];
  if (!legacy) return false;
  const cur = dictMapping[libName];
  dictMapping[libName] = {
    ...(cur || legacy),
    dict: cur?.dict || legacy.dict,
    dirty: cur?.dirty === true || legacy.dirty === true,
  };
  delete dictMapping[rawKey];
  return true;
}

/**
 * 数字框取值:空着、不是数、超出范围都夹到范围内,并给出原因(毛病 54–56)。
 * 返回 {value, changed, reason}:reason 为 "blank" | "nan" | "low" | "high" | "round" | null。
 */
export function clampInt(raw, { min = -Infinity, max = Infinity, fallback = min } = {}) {
  const s = String(raw ?? "").trim();
  if (s === "") return { value: fallback, changed: true, reason: "blank" };
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: fallback, changed: true, reason: "nan" };
  let v = Math.round(n);
  let reason = v !== n ? "round" : null;
  if (v < min) {
    v = min;
    reason = "low";
  } else if (v > max) {
    v = max;
    reason = "high";
  }
  return { value: v, changed: reason !== null, reason };
}

export const BM25_TOPK_MIN = 1;
export const BM25_TOPK_MAX = 20;
export const BM25_TOPK_DEFAULT = 3;

/** 关键词检索找几段:1–20;空着按缺省 3;0 夹成 1(后端 0 也会按 3 算,所以 0 不是合法值) */
export function clampBm25TopK(raw) {
  return clampInt(raw, { min: BM25_TOPK_MIN, max: BM25_TOPK_MAX, fallback: BM25_TOPK_DEFAULT });
}

/** 触发词串拆成数组:中英文逗号都当分隔,去空、去重 */
export function splitTriggers(str) {
  return [
    ...new Set(
      String(str ?? "")
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * 整理词条:去掉没填「记成哪个词」的;触发词统一成「a, b」(中文逗号也认);同一个「记成哪个词」出现多次时合并触发词。
 * 输入输出都是 [{trigger, index}]。
 */
export function normalizeDictWords(words) {
  const out = [];
  const byIndex = new Map();
  for (const w of Array.isArray(words) ? words : []) {
    if (!w || typeof w !== "object") continue;
    const index = String(w.index ?? "").trim();
    if (!index) continue;
    const triggers = splitTriggers(w.trigger);
    const hit = byIndex.get(index);
    if (hit) {
      hit.t = [...new Set([...hit.t, ...triggers])];
      continue;
    }
    const item = { index, t: triggers };
    byIndex.set(index, item);
    out.push(item);
  }
  return out.map((x) => ({ trigger: x.t.join(", "), index: x.index }));
}

/** 发给后端的词典格式 */
function formatDictionary(words) {
  return (words || []).map((word) => {
    const explicit = splitTriggers(word?.trigger);
    const indexWord = String(word?.index ?? "").trim();
    return {
      trigger: word?.trigger || "",
      index: indexWord,
      triggers: [...new Set([...explicit, indexWord])].filter(Boolean),
      indexWords: [indexWord].filter(Boolean),
    };
  });
}

/** 名字不重复:base、base_导入(1)、base_导入(2)… */
export function uniqueDictName(base, existing = []) {
  const taken = new Set(existing);
  const b = String(base ?? "").trim() || "词典";
  if (!taken.has(b)) return b;
  let i = 1;
  while (taken.has(`${b}_导入(${i})`)) i++;
  return `${b}_导入(${i})`;
}

/** 导入关键词库时的库名:先按后端规则清洗;重名时加 _导入1、_导入2…(不用括号,后端会把括号换成 _,再查重就对不上) */
export function uniqueLibName(base, existing = []) {
  const taken = new Set((Array.isArray(existing) ? existing : []).map(String));
  const b = sanitizeLibName(String(base ?? "").trim()) || "imported";
  if (!taken.has(b)) return b;
  let i = 1;
  while (taken.has(`${b}_导入${i}`)) i++;
  return `${b}_导入${i}`;
}

/**
 * 保存词典草稿前,把「编辑期间总结自动并进词典的新词」并进草稿,免得被草稿覆盖掉(三方合并):
 *  base=开始编辑时存着的词条,saved=现在存着的词条,draft=编辑器里要存的词条。
 *  · saved 里有、base 里没有的词(编辑期间新并进来的):草稿里没有就补到末尾,有就合并触发词;
 *  · base 里就有、saved 里多出来的触发词:并进草稿里同一个词;草稿里已经删掉的词不会被加回来。
 */
export function mergeAutoCapturedWords(base, saved, draft) {
  const baseMap = new Map(normalizeDictWords(base).map((w) => [w.index, splitTriggers(w.trigger)]));
  const out = normalizeDictWords(draft).map((w) => ({ ...w }));
  const byIndex = new Map(out.map((w) => [w.index, w]));
  for (const w of normalizeDictWords(saved)) {
    const savedTriggers = splitTriggers(w.trigger);
    const d = byIndex.get(w.index);
    if (!baseMap.has(w.index)) {
      if (d) d.trigger = [...new Set([...splitTriggers(d.trigger), ...savedTriggers])].join(", ");
      else {
        const n = { trigger: savedTriggers.join(", "), index: w.index };
        out.push(n);
        byIndex.set(w.index, n);
      }
      continue;
    }
    const added = savedTriggers.filter((t) => !baseMap.get(w.index).includes(t));
    if (added.length && d) d.trigger = [...new Set([...splitTriggers(d.trigger), ...added])].join(", ");
  }
  return out;
}

/** 后端库清单里只留聊天库(知识库的库都以 kb_ 开头;旧版按 kb 前缀过滤,会把名字以 kb 开头的聊天库也藏掉,毛病 59) */
export function filterChatLibNames(names) {
  return (Array.isArray(names) ? names : []).filter((n) => typeof n === "string" && n && !n.startsWith("kb_"));
}

/** 词典改过、还没重建的聊天库 */
export function listDirtyChatLibs(dictMapping) {
  return Object.entries(dictMapping || {})
    .filter(([n, m]) => m && m.dirty === true && !String(n).startsWith("kb_"))
    .map(([n, m]) => ({ name: n, dict: m.dict || null }));
}

/**
 * 写回本卡的关键词库关联列表:按名字保留原来那一条的全部字段(词典等),只用传进来的字段覆盖(毛病 20)。
 * entries:库名字符串,或 {name, dict?, …};顺序按 entries。
 */
export function mergeBoundLibs(existingLibs, entries) {
  const byName = new Map(
    (Array.isArray(existingLibs) ? existingLibs : []).filter((l) => l && l.name).map((l) => [l.name, l]),
  );
  const seen = new Set();
  const out = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    const name = typeof e === "string" ? e : e?.name;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const patch =
      typeof e === "string"
        ? {}
        : Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined && v !== null && v !== ""));
    out.push({ status: "normal", ...(byName.get(name) || {}), ...patch, name });
  }
  return out;
}

/** 按新顺序(原下标数组)重排检索词条目;没出现在 order 里的条目按原顺序接在后面 */
export function reorderPromptItems(items, order) {
  const src = Array.isArray(items) ? items : [];
  const out = [];
  const used = new Set();
  for (const i of Array.isArray(order) ? order : []) {
    const n = Number(i);
    if (Number.isInteger(n) && n >= 0 && n < src.length && !used.has(n)) {
      used.add(n);
      out.push(src[n]);
    }
  }
  src.forEach((it, i) => {
    if (!used.has(i)) out.push(it);
  });
  return out;
}

/**
 * 删词典前算清后果(毛病 22):哪些聊天库、知识库、角色卡在用它,删了改用哪个。
 * 返回 {exists, remaining, replacement, chatLibs, kbLibs, cards:[{index,name}], wordCount}
 */
export function planDictionaryDelete({ bm25, kb, characters, dictName } = {}) {
  const dicts = Object.keys(bm25?.custom_dicts || {});
  const remaining = dicts.filter((d) => d !== dictName);
  const chatLibs = Object.entries(bm25?.dict_mapping || {})
    .filter(([, m]) => m?.dict === dictName)
    .map(([n]) => n);
  const kbLibs = Object.entries(kb?.dict_mapping || {})
    .filter(([, m]) => (m && typeof m === "object" ? m.dict : m) === dictName)
    .map(([n]) => n);
  const cards = (Array.isArray(characters) ? characters : [])
    .map((c, i) => ({
      index: i,
      name: c?.name || c?.data?.name || `角色${i}`,
      bound: c?.data?.extensions?.grudge_bm25_settings?.bound_dict,
    }))
    .filter((x) => x.bound === dictName)
    .map(({ index, name }) => ({ index, name }));
  return {
    exists: dicts.includes(dictName),
    remaining,
    replacement: remaining[0] || null,
    chatLibs,
    kbLibs,
    cards,
    wordCount: (bm25?.custom_dicts?.[dictName]?.words || []).length,
  };
}

/** 删词典:词典池里删掉;引用它的聊天库、知识库映射改用 replacement 并标记要重建。角色卡另写(见 deleteDictionaryEverywhere) */
export function applyDictionaryDelete({ bm25, kb, dictName, replacement } = {}) {
  if (!bm25?.custom_dicts?.[dictName] || !replacement || replacement === dictName || !bm25.custom_dicts[replacement]) {
    return { ok: false, chatLibs: [], kbLibs: [] };
  }
  delete bm25.custom_dicts[dictName];
  const chatLibs = [];
  for (const [n, m] of Object.entries(bm25.dict_mapping || {})) {
    if (m?.dict === dictName) {
      bm25.dict_mapping[n] = { ...m, dict: replacement, dirty: true };
      chatLibs.push(n);
    }
  }
  const kbLibs = [];
  for (const [n, m] of Object.entries(kb?.dict_mapping || {})) {
    const d = m && typeof m === "object" ? m.dict : m;
    if (d === dictName) {
      kb.dict_mapping[n] = { dict: replacement, dirty: true };
      kbLibs.push(n);
    }
  }
  if (bm25.current_dict === dictName) bm25.current_dict = replacement;
  return { ok: true, chatLibs, kbLibs };
}

/**
 * 关键词检索词的拼法。和 interceptor.js 的 constructBm25Query 一步一步对齐:先按开场白、你的发言筛楼,
 * 再取最后 N 楼,再清洗;固定文字条目按顺序接上。预览和实际检索都该用这一份(毛病 72)。
 * allMsgs:酒馆助手 getChatMessages("0-{{lastMessageId}}") 的结果(或酒馆原始 chat 数组);
 * cSettings:bm25.content_settings;ragSettings:按意思找的设置(沿用那套清洗时用);
 * helpers:{processMacros, applyRegexRules}(单测可替换)。
 * 返回 {text, items:[{kind:"floors",count,floors}|{kind:"text",title,role,text}], floors, floorCount, settings}
 */
export function buildBm25Query(allMsgs, cSettings, ragSettings, helpers = {}) {
  const pm = typeof helpers.processMacros === "function" ? helpers.processMacros : processMacros;
  const ar = typeof helpers.applyRegexRules === "function" ? helpers.applyRegexRules : applyRegexRules;
  const c = cSettings || {};
  const r = ragSettings || {};
  const isReuse = !!c.reuse_rag_regex;
  const regexList = (isReuse ? r.regex_strings : c.regex_list) || [];
  const skipZero = isReuse ? (r.skip_layer_zero ?? true) : (c.skip_layer_zero ?? true);
  const skipUser = isReuse ? (r.regex_skip_user ?? false) : (c.regex_skip_user ?? false);
  const excludeUser = isReuse ? false : (c.exclude_user ?? false);

  const msgs = Array.isArray(allMsgs) ? allMsgs : [];
  const filtered = [];
  msgs.forEach((msg, idx) => {
    if (!msg) return;
    if (msg.is_system && !msg.role) return;
    if (skipZero && (String(msg.message_id) === "0" || idx === 0)) return;
    const isUser = msg.role === "user" || msg.is_user === true;
    if (excludeUser && isUser) return;
    if (!msg.mes && !msg.message) return;
    filtered.push({ msg, idx, isUser });
  });

  const parts = [];
  const items = [];
  let floors = [];
  let floorCount = 0;
  for (const item of c.prompt_items || []) {
    if (item?.id === "floor_content") {
      const count = parseInt(item.count) || 1;
      floorCount = count;
      const lines = [];
      floors = filtered.slice(-count).map(({ msg, idx, isUser }) => {
        let content = msg.message || msg.mes || "";
        content = pm(content);
        const cleanRegex = /^[\s\r\n]*(&gt;|>)[\s\r\n]*/i;
        while (cleanRegex.test(content)) content = content.replace(cleanRegex, "");
        const cleaned = !(skipUser && isUser);
        if (cleaned) content = ar(content, regexList || []);
        content = content?.trim() || "";
        if (content) lines.push(`${isUser ? "user" : "assistant"}: ${content}`);
        return { id: msg.message_id ?? idx, isUser, text: content, cleaned };
      });
      if (lines.length > 0) parts.push(lines.join("\n"));
      items.push({ kind: "floors", count, floors });
    } else if (item?.type === "text") {
      let t = "";
      if (item.content && item.content.trim()) {
        t = pm(item.content.trim());
        parts.push(t);
      }
      items.push({ kind: "text", title: item.title || "", role: item.role || "system", text: t });
    }
  }
  return {
    text: parts.join("\n\n").trim(),
    items,
    floors,
    floorCount,
    settings: {
      isReuse,
      skipZero,
      skipUser,
      excludeUser,
      regexCount: regexList.filter((x) => x && x.enabled !== false).length,
    },
  };
}

// ======================= 检索用的词典包 =======================

function currentChatDictInfo(ctx, globalSettings) {
  const libName = chatIdToLibName(ctx.chatId);
  const rawKey = rawChatKey(ctx.chatId);
  const charId = ctx.characterId;
  const charSettings =
    charId !== undefined && charId !== null
      ? ctx.characters?.[charId]?.data?.extensions?.grudge_bm25_settings || {}
      : {};
  return {
    libName,
    rawKey,
    boundDict: charSettings.bound_dict || null,
    dictName: resolveChatDictName({
      dictMapping: globalSettings.dict_mapping,
      libName,
      rawKey,
      boundDict: charSettings.bound_dict,
    }),
  };
}

/**
 * 发给后端检索用的关键词配置包。
 * @param {string} targetDictName 指定词典名;不传则取当前聊天库映射的词典,没有映射再取角色卡默认词典
 */
export function getBm25BackendConfig(targetDictName = null) {
  const context = SillyTavern.getContext();
  const globalSettings = context.extensionSettings?.grudge_memory_system?.bm25 || {};
  if (globalSettings.bm25_enabled === false) return { enabled: false };
  const activeDictName = targetDictName || currentChatDictInfo(context, globalSettings).dictName;
  return {
    enabled: true,
    dictionary: formatDictionary(globalSettings.custom_dicts?.[activeDictName]?.words),
  };
}

/** 建索引用的词典包:不看「按关键词找」开没开(关着时建的索引也要带上词典) */
export function dictionaryConfigFor(dictName) {
  const globalSettings = SillyTavern.getContext().extensionSettings?.grudge_memory_system?.bm25 || {};
  return { enabled: true, dictionary: formatDictionary(globalSettings.custom_dicts?.[dictName]?.words) };
}

// audit 修(#14 混轴):narrative_time 缺失的兜底绝不落 Date.now()——墙钟恒大于
// 聊天文件创建时间,会让旧数据被后端时间线/衰减判成"最新"。优先 metadata 缓存
// 的叙事时间,拿不到退 0(=最老,宁旧勿新)。
function fallbackNarrativeTime() {
  try {
    const raw = SillyTavern.getContext().chatMetadata?.grudge_narrative_time;
    let t = Number(raw);
    // 二次审查修:兼容旧版缓存的 ISO 字符串形态
    if ((!Number.isFinite(t) || t <= 0) && typeof raw === "string") {
      t = new Date(raw).getTime();
    }
    if (Number.isFinite(t) && t > 0) return t;
  } catch {}
  return 0;
}

/** 后端 $.ajax 失败时的说明文字 */
export function ajaxErrorText(e) {
  return e?.responseJSON?.message || e?.responseText || e?.message || e?.statusText || String(e ?? "未知错误");
}

// ======================= 本聊天的同步状态 =======================

/**
 * 本聊天全部总结的关键词索引同步状态
 * 返回 { wbName, list: [{unique_id, entryUid, batch_id, slice_id, range_start, range_end, tags, is_bm25_synced, vectorized, fullText, narrative_time}] }
 */
export async function getBm25SyncList() {
  if (!window.TavernHelper) return { wbName: "未绑定", list: [] };
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return { wbName: "未绑定", list: [] };

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const syncList = [];

  for (const entry of entries) {
    if (entry.extra && entry.extra.createdBy === "grudge_summary" && Array.isArray(entry.extra.history)) {
      for (const h of entry.extra.history) {
        const fullText = await getSummaryTextFromEntry(entry.uid, h.unique_id || h.index);
        syncList.push({
          unique_id: h.unique_id || h.index,
          entryUid: entry.uid,
          batch_id: h.batch_id,
          slice_id: h.slice_id,
          range_start: h.range_start || 0,
          range_end: h.range_end || 0,
          tags: h.tags || [],
          is_bm25_synced: h.is_bm25_synced === true,
          vectorized: h.vectorized === true, // 二次审查修:标绿过滤要用
          fullText: fullText,
          narrative_time: h.narrative_time || fallbackNarrativeTime(),
        });
      }
    }
  }

  syncList.sort((a, b) => {
    if (a.batch_id !== b.batch_id) return b.batch_id - a.batch_id;
    return b.slice_id - a.slice_id;
  });

  return { wbName, list: syncList };
}

/**
 * 本聊天的同步计数(只读一次世界书,不取全文;面板读数用)
 * 返回 {wbName, total, unsynced};没绑世界书时 wbName 为 null
 */
export async function getBm25SyncStats() {
  if (!window.TavernHelper) return { wbName: null, total: 0, unsynced: 0 };
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return { wbName: null, total: 0, unsynced: 0 };
  const entries = (await window.TavernHelper.getWorldbook(wbName)) || [];
  let total = 0;
  let unsynced = 0;
  for (const e of entries) {
    if (e?.extra?.createdBy !== "grudge_summary" || !Array.isArray(e.extra.history)) continue;
    for (const h of e.extra.history) {
      total++;
      if (h?.is_bm25_synced !== true) unsynced++;
    }
  }
  return { wbName, total, unsynced };
}

/** 把某一段标成「已建关键词索引」 */
export async function markBm25Synced(uniqueId) {
  if (!window.TavernHelper) return;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;

  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    for (const e of entries) {
      if (e.extra && Array.isArray(e.extra.history)) {
        const target = e.extra.history.find((h) => String(h.unique_id || h.index) === String(uniqueId));
        if (target) {
          target.is_bm25_synced = true;
          break;
        }
      }
    }
    return entries;
  });
}

/** 一次把多段标成「已建关键词索引」(只写一次世界书) */
export async function markAllBm25SyncedBatch(uniqueIds) {
  if (!window.TavernHelper) return;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName || !uniqueIds || uniqueIds.length === 0) return;

  const idSet = new Set(uniqueIds.map(String));
  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    for (const e of entries) {
      if (e.extra && Array.isArray(e.extra.history)) {
        for (const h of e.extra.history) {
          if (idSet.has(String(h.unique_id || h.index)) && !h.is_bm25_synced) h.is_bm25_synced = true;
        }
      }
    }
    return entries;
  });
}

/**
 * 整库重建成功后更新本聊天的「已同步」标记:后端重建时,向量库里的段一定在新索引里(标成已同步);
 * 原来就在旧关键词库里的段也被保留并按新词典重新索引(原来是已同步的保持不变);其余不动。
 */
export async function markSyncedAfterWholeRebuild() {
  const data = await getBm25SyncList();
  const ids = (data.list || []).filter((i) => i.vectorized === true && !i.is_bm25_synced).map((i) => i.unique_id);
  if (ids.length) await markAllBm25SyncedBatch(ids);
  return ids.length;
}

// ======================= 建索引 =======================

/** 当前聊天对应的关键词库名(清洗过) */
export function getCurrentBm25LibName() {
  return chatIdToLibName(SillyTavern.getContext().chatId);
}

// 单段/批量构建成功后记下「这个库用这个词典」:写到清洗过的键上,旧键挪过来;已有的「要重建」标记保留
function rememberLibDict(globalSettings, libName, rawKey, dictName) {
  if (!dictName || !globalSettings.custom_dicts?.[dictName]) return;
  if (!globalSettings.dict_mapping) globalSettings.dict_mapping = {};
  migrateLegacyMapping(globalSettings.dict_mapping, libName, rawKey);
  const existing = globalSettings.dict_mapping[libName];
  globalSettings.dict_mapping[libName] = {
    dict: dictName,
    // 单段构建成功不代表整库已经按这个词典重建过,已有的 dirty=true 要留着
    dirty: existing?.dirty === true,
  };
  saveSettingsSoon();
}

/**
 * 给本聊天的某一段建关键词索引(连后端)。参数和以前一样;skipCapture 已不用,留着兼容。
 */
export async function triggerBm25BuildSingle(uniqueId, entryUid, batchId, tags, skipCapture = false) { // eslint-disable-line no-unused-vars
  const text = await getSummaryTextFromEntry(entryUid, uniqueId);

  // 从世界书里取这一段的叙事时间
  let narrativeTime = fallbackNarrativeTime(); // 兜底:叙事轴,绝不落墙钟(#14)
  if (window.TavernHelper) {
    const wbName = await safeGetChatWorldbookName();
    if (wbName) {
      const entries = await window.TavernHelper.getWorldbook(wbName);
      const entry = entries.find((e) => e.uid === entryUid);
      if (entry && entry.extra && Array.isArray(entry.extra.history)) {
        const targetH = entry.extra.history.find((h) => String(h.unique_id || h.index) === String(uniqueId));
        if (targetH && targetH.narrative_time) narrativeTime = targetH.narrative_time;
      }
    }
  }

  const context = SillyTavern.getContext();
  const globalSettings = context.extensionSettings?.grudge_memory_system?.bm25 || {};
  const { libName, rawKey, dictName } = currentChatDictInfo(context, globalSettings);

  try {
    const res = await $.ajax({
      url: "/api/plugins/grudge-rag/bm25/rebuild_slice",
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({
        collectionId: libName,
        index: uniqueId,
        text: text,
        tags: tags,
        timestamp: narrativeTime,
        batch_id: batchId,
        bm25Config: dictionaryConfigFor(dictName),
      }),
      dataType: "json",
    });

    if (res.success) {
      rememberLibDict(globalSettings, libName, rawKey, dictName);
      await markBm25Synced(uniqueId);
      return true;
    }
    return false;
  } catch (e) {
    console.error("[记恶 关键词检索] 建这一段的关键词索引失败:", e);
    throw e;
  }
}

/**
 * 把多段一次发给后端建索引(只写一次硬盘)
 * @param {Array} dirtyItems getBm25SyncList 的列表项
 */
export async function triggerBm25BuildBatch(dirtyItems) {
  if (!dirtyItems || dirtyItems.length === 0) return true;

  const context = SillyTavern.getContext();
  const globalSettings = context.extensionSettings?.grudge_memory_system?.bm25 || {};
  const { libName, rawKey, dictName } = currentChatDictInfo(context, globalSettings);

  const slicesPayload = dirtyItems.map((item) => ({
    index: item.unique_id,
    text: item.fullText,
    tags: item.tags || [],
    timestamp: item.narrative_time || fallbackNarrativeTime(),
    batch_id: item.batch_id, // 二次审查修:漏传会被后端钢印成 0,删楼按批清扫失配
  }));

  try {
    const res = await $.ajax({
      url: "/api/plugins/grudge-rag/bm25/rebuild_slice_batch",
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({
        collectionId: libName,
        slices: slicesPayload,
        bm25Config: dictionaryConfigFor(dictName),
      }),
      dataType: "json",
    });

    if (res.success) {
      rememberLibDict(globalSettings, libName, rawKey, dictName);
      await markAllBm25SyncedBatch(dirtyItems.map((i) => i.unique_id));
      return res.count;
    }
    return false;
  } catch (e) {
    console.error("[记恶 关键词检索] 批量建关键词索引失败:", e);
    throw e;
  }
}

/**
 * 整库重建一个聊天关键词库(后端:原文取自同名向量库,向量库里没有的段从旧关键词库里保留;直接覆盖,不先删)。
 * 成功后记下「这个库用这个词典、已重建」;是本聊天的库时顺带更新同步标记。失败抛错(带后端原因)。
 * 返回后端结果 {success, count, keptFromOld}
 */
export async function rebuildChatLibrary(libName, dictName) {
  const res = await $.ajax({
    url: "/api/plugins/grudge-rag/bm25/rebuild_collection",
    type: "POST",
    contentType: "application/json",
    data: JSON.stringify({ collectionId: libName, bm25Config: dictionaryConfigFor(dictName) }),
    dataType: "json",
  });
  if (res?.success) {
    const gs = ensureBm25Settings();
    gs.dict_mapping[libName] = { ...(gs.dict_mapping[libName] || {}), dict: dictName || gs.dict_mapping[libName]?.dict, dirty: false };
    saveSettingsSoon();
    if (libName === getCurrentBm25LibName()) {
      try {
        await markSyncedAfterWholeRebuild();
      } catch (e) {
        console.warn("[记恶 关键词检索] 重建后更新同步标记失败:", e);
      }
    }
  }
  return res;
}

async function rebuildAffectedChatLibraries(dictName, oldDictionary, newDictionary, excludedCollectionIds = []) {
  const globalSettings = ensureBm25Settings();
  const excludedIds = new Set(excludedCollectionIds.map(String));
  const collectionIds = Object.entries(globalSettings.dict_mapping || {})
    .filter(([libName, mapInfo]) => !libName.startsWith("kb_") && mapInfo?.dict === dictName && !excludedIds.has(String(libName)))
    .map(([libName]) => libName);

  if (collectionIds.length === 0) {
    return { success: true, scanned: 0, matched: 0, rebuilt: 0 };
  }

  collectionIds.forEach((libName) => {
    globalSettings.dict_mapping[libName].dirty = true;
  });
  saveSettingsSoon();

  try {
    const result = await $.ajax({
      url: "/api/plugins/grudge-rag/bm25/rebuild_dictionary_affected",
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({ collectionIds, oldDictionary, newDictionary }),
      dataType: "json",
    });

    if (result.success === true && Array.isArray(result.affectedTerms) && result.affectedTerms.length === 0) {
      collectionIds.forEach((libName) => {
        if (globalSettings.dict_mapping?.[libName]) globalSettings.dict_mapping[libName].dirty = false;
      });
    } else {
      (result.results || []).forEach((libResult) => {
        const mappingId = libResult.requestedCollectionId || libResult.collectionId;
        if (libResult.success === true && globalSettings.dict_mapping?.[mappingId]) {
          globalSettings.dict_mapping[mappingId].dirty = false;
        }
      });
    }
    saveSettingsSoon();

    if (result.success !== true) {
      console.warn(`[记恶 关键词检索] 词典「${dictName}」改动后,部分关键词库没重建成功:`, result.results);
    } else {
      console.log(
        `[记恶 关键词检索] 词典「${dictName}」改动后按差异重建:扫描 ${result.scanned || 0} 段,命中 ${result.matched || 0} 段,重建 ${result.rebuilt || 0} 段`,
      );
    }
    return result;
  } catch (error) {
    console.error(`[记恶 关键词检索] 词典「${dictName}」改动后的重建请求失败:`, error);
    return { success: false, scanned: 0, matched: 0, rebuilt: 0, error: ajaxErrorText(error) };
  }
}

async function rebuildCurrentChatCollection(dictName) {
  const currentLibName = getCurrentBm25LibName();
  try {
    return await rebuildChatLibrary(currentLibName, dictName);
  } catch (error) {
    console.warn(`[记恶 关键词检索] 本聊天的关键词库 ${currentLibName} 整库重建失败:`, error);
    return { success: false, error: ajaxErrorText(error) };
  }
}

/**
 * 总结时自动把模型给的新词并进本聊天的词典(「总结时自动把新词并进词典」开着才做)。
 * 本聊天还没有词典时,新建「角色名-1」并写进角色卡当默认词典。
 */
export async function autoUpdateDictionary(dictUpdates) {
  if (!dictUpdates || !Array.isArray(dictUpdates) || dictUpdates.length === 0) return false;

  const context = SillyTavern.getContext();
  const globalSettings = ensureBm25Settings();

  // 开关没写过时按开(和界面显示一致)
  if (globalSettings.auto_capture_tags === false) return false;

  const charId = context.characterId;
  if (charId === undefined || charId === null) return false;

  const charSettings = context.characters[charId]?.data?.extensions?.grudge_bm25_settings || {};
  const { libName: currentLibName, rawKey } = currentChatDictInfo(context, globalSettings);
  migrateLegacyMapping(globalSettings.dict_mapping, currentLibName, rawKey);

  const mappedDictName = globalSettings.dict_mapping[currentLibName]?.dict;
  const roleDictName = charSettings.bound_dict || null;
  let dictName =
    (mappedDictName && globalSettings.custom_dicts[mappedDictName] ? mappedDictName : null) ||
    (roleDictName && globalSettings.custom_dicts[roleDictName] ? roleDictName : null);
  let createdForRole = false;

  if (!dictName) {
    const characterName =
      String(context.characters[charId]?.name || context.characters[charId]?.data?.name || `角色${charId}`).trim() ||
      `角色${charId}`;
    let suffix = 1;
    let candidateName = `${characterName}-${suffix}`;
    while (globalSettings.custom_dicts[candidateName]) {
      suffix++;
      candidateName = `${characterName}-${suffix}`;
    }
    dictName = candidateName;
    globalSettings.custom_dicts[dictName] = { words: [] };
    try {
      await context.writeExtensionField(charId, "grudge_bm25_settings", { ...charSettings, bound_dict: dictName });
    } catch (e) {
      console.warn("[记恶 关键词检索] 新建的词典没能写进角色卡:", e);
    }
    globalSettings.current_dict = dictName;
    createdForRole = true;
    if (window.toastr) {
      toastr.info(`本聊天还没有关键词词典,已新建「${dictName}」并设为本卡默认词典(写进了角色卡)`, "记恶");
    }
  }

  const oldMapping = globalSettings.dict_mapping[currentLibName];
  const mappingChanged = oldMapping?.dict !== dictName;
  globalSettings.dict_mapping[currentLibName] = {
    dict: dictName,
    dirty: oldMapping?.dirty === true || (oldMapping !== undefined && mappingChanged),
  };

  const dictData = globalSettings.custom_dicts[dictName];
  if (!dictData) return false;
  if (!dictData.words) dictData.words = [];
  const oldDictionary = dictionaryConfigFor(dictName).dictionary || [];

  let isChanged = false;
  dictUpdates.forEach((update) => {
    const indexWord = String(update?.index || "").trim();
    if (!indexWord) return;
    const newTriggers = splitTriggers(update?.trigger);
    const existingWord = dictData.words.find((w) => String(w.index ?? "").trim() === indexWord);
    if (existingWord) {
      const merged = [...new Set([...splitTriggers(existingWord.trigger), ...newTriggers])].join(", ");
      if (existingWord.trigger !== merged) {
        existingWord.trigger = merged;
        isChanged = true;
      }
    } else {
      dictData.words.push({ trigger: newTriggers.join(", "), index: indexWord });
      isChanged = true;
    }
  });

  if (isChanged) {
    // 用这个词典的知识库、聊天库都先标记「要重建」(毛病 37;聊天库下面重建成功会清掉)
    markRelatedLibsDirty(dictName);
    saveSettingsSoon();
    const newDictionary = dictionaryConfigFor(dictName).dictionary || [];

    if (globalSettings.auto_build !== false) {
      if (createdForRole) {
        if (globalSettings.dict_mapping?.[currentLibName]) globalSettings.dict_mapping[currentLibName].dirty = true;
        await rebuildCurrentChatCollection(dictName);
      } else {
        await rebuildAffectedChatLibraries(dictName, oldDictionary, newDictionary);
      }
    }
    saveSettingsSoon();
    notifyDictChanged(dictName, { created: createdForRole, auto: true });
    return true;
  }

  if (createdForRole || mappingChanged) saveSettingsSoon();
  if (createdForRole) notifyDictChanged(dictName, { created: true, auto: true });
  return createdForRole;
}

/**
 * 把所有标了「词典改过」的聊天库和知识库在后台整库重建一遍(「自动建关键词索引」关着时不做)。
 * 现在没有地方自动调它,留着给控制台和以后用。
 */
export async function triggerFullBm25Rebuild(silent = false) {
  const context = SillyTavern.getContext();
  const globalSettings = ensureBm25Settings();
  if (globalSettings.auto_build === false) return;

  let chatSuccessCount = 0;
  let kbSuccessCount = 0;
  try {
    for (const { name, dict } of listDirtyChatLibs(globalSettings.dict_mapping)) {
      try {
        const res = await rebuildChatLibrary(name, dict);
        if (res?.success) chatSuccessCount++;
      } catch (err) {
        console.error(`[记恶 关键词检索] 重建聊天关键词库 ${name} 失败`, err);
      }
    }

    const kbSettings = context.extensionSettings?.grudge_memory_system?.kb;
    if (kbSettings && kbSettings.dict_mapping) {
      const dirtyKbs = Object.entries(kbSettings.dict_mapping).filter(
        ([, mapInfo]) => typeof mapInfo === "object" && mapInfo?.dirty === true,
      );
      for (const [kbName, mapInfo] of dirtyKbs) {
        try {
          const dictContent = globalSettings.custom_dicts[mapInfo.dict]?.words || [];
          const resKb = await $.ajax({
            url: "/api/plugins/grudge-rag/bm25/rebuild_collection",
            type: "POST",
            contentType: "application/json",
            data: JSON.stringify({ collectionId: kbName, bm25Config: { enabled: true, dictionary: dictContent } }),
            dataType: "json",
          });
          if (resKb.success) {
            kbSettings.dict_mapping[kbName].dirty = false;
            kbSuccessCount++;
          }
        } catch (err) {
          console.error(`[记恶 知识库] 重建知识库关键词索引 ${kbName} 失败`, err);
        }
      }
    }

    saveSettingsSoon();
    if (!silent && window.toastr && (chatSuccessCount > 0 || kbSuccessCount > 0)) {
      toastr.success(`后台重建完成:聊天关键词库 ${chatSuccessCount} 个、知识库 ${kbSuccessCount} 个。`, "记恶");
    }
  } catch (e) {
    console.error("[记恶 关键词检索] 后台整库重建出错:", e);
  }
}

/**
 * 把用某个词典的聊天库和知识库都标记「词典改过,要重建」。不存盘(调用方存)。
 * 返回 {chatLibs, kbLibs}:被标记的库名。
 */
export function markRelatedLibsDirty(dictName) {
  const context = SillyTavern.getContext();
  const globalSettings = context.extensionSettings?.grudge_memory_system?.bm25 || {};
  const chatLibs = [];
  const kbLibs = [];

  if (globalSettings.dict_mapping) {
    for (const [libName, mapInfo] of Object.entries(globalSettings.dict_mapping)) {
      if (mapInfo?.dict === dictName) {
        mapInfo.dirty = true;
        chatLibs.push(libName);
      }
    }
  }

  const kbSettings = context.extensionSettings?.grudge_memory_system?.kb;
  if (kbSettings && kbSettings.dict_mapping) {
    for (const [kbName, mapInfo] of Object.entries(kbSettings.dict_mapping)) {
      const kbDictName = typeof mapInfo === "object" && mapInfo !== null ? mapInfo.dict : mapInfo;
      if (kbDictName === dictName) {
        kbSettings.dict_mapping[kbName] = { dict: dictName, dirty: true };
        kbLibs.push(kbName);
      }
    }
  }
  return { chatLibs, kbLibs };
}

// ======================= 词典存取 =======================

/** 全部词典名(按存的顺序) */
export function getDictionaryNames() {
  return Object.keys(ensureBm25Settings().custom_dicts || {});
}

/** 某个词典的词条(深拷贝);没有这个词典返回 null */
export function getDictionaryWords(name) {
  const d = ensureBm25Settings().custom_dicts?.[name];
  return d ? JSON.parse(JSON.stringify(d.words || [])) : null;
}

/**
 * 新建一个词典并存盘(不会覆盖同名的,除非 overwrite)。词条按 normalizeDictWords 整理。
 * 返回 {ok:true, name} 或 {ok:false, reason:"empty"|"too_long"|"exists", message}
 */
export function createDictionary(name, words = [], { overwrite = false } = {}) {
  const n = String(name ?? "").trim();
  if (!n) return { ok: false, reason: "empty", message: "词典名字不能为空" };
  if (n.length > 60) return { ok: false, reason: "too_long", message: "词典名字太长了(最多 60 个字)" };
  const root = ensureBm25Settings();
  if (root.custom_dicts[n] && !overwrite) return { ok: false, reason: "exists", name: n, message: `已经有叫「${n}」的词典了` };
  root.custom_dicts[n] = { words: normalizeDictWords(words) };
  saveSettingsSoon();
  notifyDictChanged(n, { created: true });
  return { ok: true, name: n };
}

/**
 * 删词典:词典池里删掉;用它的聊天库、知识库改用 replacement 并标记要重建;把它当默认词典的角色卡改成 replacement。
 * 返回 {ok, chatLibs, kbLibs, cards, cardErrors}
 */
export async function deleteDictionaryEverywhere(dictName, replacement) {
  const ctx = SillyTavern.getContext();
  const bm25 = ensureBm25Settings();
  const kb = ctx.extensionSettings?.grudge_memory_system?.kb;
  const plan = planDictionaryDelete({ bm25, kb, characters: ctx.characters, dictName });
  const res = applyDictionaryDelete({ bm25, kb, dictName, replacement });
  if (!res.ok) return { ...res, cards: [], cardErrors: [] };
  saveSettingsSoon();
  const cardErrors = [];
  for (const card of plan.cards) {
    try {
      const cur = ctx.characters?.[card.index]?.data?.extensions?.grudge_bm25_settings || {};
      await ctx.writeExtensionField(card.index, "grudge_bm25_settings", { ...cur, bound_dict: replacement });
    } catch (e) {
      cardErrors.push({ ...card, error: e?.message || String(e) });
    }
  }
  notifyDictChanged(dictName, { deleted: true, replacement });
  return { ...res, cards: plan.cards, cardErrors };
}

/**
 * 保存词典词条,并按需要重建(界面「仅保存」「保存并用于本聊天」共用;参数和以前一样)。
 * bindToChar=true:同时设为本聊天关键词库的词典和本卡的默认词典(写角色卡)。
 * 返回 {rebuilt, reason?, isContentChanged, isDictSwitched, targetedResult?, fullResult?, kbDirtyLibs, cardWritten, cardError}
 *   reason:"auto_build_off"(自动建关键词索引关着,只做了标记)| "no_change"
 *   cardError:写角色卡失败的原因;没选中角色卡时为 "no_character"
 */
export async function saveDictionaryAndRebuild(dictName, cleanWords, bindToChar = false) {
  const context = SillyTavern.getContext();
  const globalSettings = ensureBm25Settings();

  const words = normalizeDictWords(cleanWords);
  const existed = !!globalSettings.custom_dicts[dictName];
  const oldWords = normalizeDictWords(globalSettings.custom_dicts[dictName]?.words || []);
  const oldDictionary = existed ? dictionaryConfigFor(dictName).dictionary : [];
  const isContentChanged = JSON.stringify(oldWords) !== JSON.stringify(words);

  // 1. 写词典
  globalSettings.custom_dicts[dictName] = { words };
  globalSettings.current_dict = dictName;
  const newDictionary = dictionaryConfigFor(dictName).dictionary;

  // 2. 词典内容变了:用它的聊天库、知识库都先标记「要重建」(毛病 37;聊天库下面重建成功会清掉)
  let kbDirtyLibs = [];
  if (isContentChanged) kbDirtyLibs = markRelatedLibsDirty(dictName).kbLibs;

  // 3. 用于本聊天:本聊天的库改用它;本卡默认词典改成它(写角色卡,失败不影响前面)
  let isDictSwitched = false;
  let cardWritten = false;
  let cardError = null;
  const currentLibName = getCurrentBm25LibName();
  if (bindToChar) {
    if (context.chatId) {
      migrateLegacyMapping(globalSettings.dict_mapping, currentLibName, rawChatKey(context.chatId));
      const oldMapping = globalSettings.dict_mapping[currentLibName];
      isDictSwitched = oldMapping?.dict !== dictName;
      // 角色词典只作为新库的默认值;应用时只绑定当前聊天库
      globalSettings.dict_mapping[currentLibName] = {
        dict: dictName,
        dirty: oldMapping?.dirty === true || isContentChanged || isDictSwitched,
      };
    }
    if (context.characterId !== undefined && context.characterId !== null) {
      try {
        const charSettings = context.characters[context.characterId]?.data?.extensions?.grudge_bm25_settings || {};
        await context.writeExtensionField(context.characterId, "grudge_bm25_settings", { ...charSettings, bound_dict: dictName });
        cardWritten = true;
      } catch (e) {
        cardError = e?.message || String(e);
      }
    } else {
      cardError = "no_character";
    }
  }

  saveSettingsSoon();
  const base = { isContentChanged, isDictSwitched, kbDirtyLibs, cardWritten, cardError };

  // 4. 重建(自动建关键词索引关着时只留标记;判据保持 === false,缺省即开)
  if (globalSettings.auto_build === false) {
    return { rebuilt: false, reason: "auto_build_off", ...base };
  }

  if (isContentChanged || isDictSwitched) {
    let targetedResult = null;
    if (isContentChanged) {
      targetedResult = await rebuildAffectedChatLibraries(
        dictName,
        oldDictionary,
        newDictionary,
        isDictSwitched ? [currentLibName] : [],
      );
    }
    if (isDictSwitched) {
      const fullResult = await rebuildCurrentChatCollection(dictName);
      return {
        rebuilt: fullResult.success === true && (!targetedResult || targetedResult.success === true),
        targetedResult,
        fullResult,
        ...base,
      };
    }
    return { rebuilt: targetedResult?.success === true, targetedResult, ...base };
  }

  return { rebuilt: false, reason: "no_change", ...base };
}
