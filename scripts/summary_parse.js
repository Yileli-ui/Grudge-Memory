// 总结回复的解析与校验(10/22 从 summary_logic 抽出来的纯函数,可单测):
//  parseSummaryResponse(rawResult, {outputRegex}) → {summaryBatch:[{content, tags}], dictUpdates:[]}
//  · 回复看上去是 JSON(剥掉前置思考块、取围栏内容后以 { 或 [ 开头)而解析失败 → 抛错,带原文长度与
//    首尾片段;不再把整段坏 JSON 当纯文本总结存进世界书;
//  · 顶层对象的 summaries / summary / data 包装都解开;只有 dict_updates 没有总结的按没有条目报错;
//  · 每条总结必须有非空的 summary/content/text 字符串,缺一条整批拒收,不静默丢;
//  · dict_updates 只从同一份解析结果取,整段坏掉时没有词典行(调用方在校验通过后才写词典)。
//  纯文本回复(模型没按格式写)仍按一条总结收,经 output_regex 清洗;清洗后为空照旧报错。
//  抛出的错误信息都带"API返回片段",summary_logic 的 catch 据此弹窗而不是只 toast。
import { extractJsonResult, looksLikeJsonResponse, applyRegexRules } from "./utils.js";

const SNIPPET = 400;
const WRAPPER_KEYS = ["summaries", "summary", "data"];

export function summaryParseError(rawResult, reason) {
  const text = typeof rawResult === "string" ? rawResult : String(rawResult ?? "");
  return new Error(
    `${reason}。原文长度:${text.length} 字符。API返回片段:\n开头:\n${text.slice(0, SNIPPET)}\n末尾:\n${text.slice(-SNIPPET)}`,
  );
}

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function contentOf(item) {
  if (!isObj(item)) return undefined;
  for (const k of ["summary", "Summary", "content", "Content", "text", "Text"]) {
    if (item[k] !== undefined && item[k] !== null && item[k] !== "") return item[k];
  }
  return undefined;
}

// 标签:数组照收;对象按值收(数组展开、字符串直接收、true 的键名首字母大写);字符串单收
function tagsOf(item) {
  let tags = [];
  const rawTags = item.tags || item.Tags || item.tag || item.Tag;
  if (Array.isArray(rawTags)) tags = rawTags;
  else if (isObj(rawTags)) {
    for (const [key, val] of Object.entries(rawTags)) {
      if (Array.isArray(val)) tags = tags.concat(val);
      else if (typeof val === "string") tags.push(val);
      else if (val === true) tags.push(key.charAt(0).toUpperCase() + key.slice(1));
    }
  } else if (typeof rawTags === "string") tags = [rawTags];
  return [...new Set(tags)].filter((t) => t);
}

function dictKeyOf(root) {
  return Object.keys(root).find((k) => k.toLowerCase() === "dict_updates") ?? null;
}

export function parseSummaryResponse(rawResult, { outputRegex = [], applyRegex = applyRegexRules } = {}) {
  const raw = typeof rawResult === "string" ? rawResult : String(rawResult ?? "");
  const jsonShaped = looksLikeJsonResponse(raw);
  const parsed = extractJsonResult(raw);
  if (!parsed) {
    if (jsonShaped) {
      throw summaryParseError(raw, "JSON 格式错误或内容不完整(多为值内引号未转义、缺逗号、响应被截断),本批没有写入");
    }
    // 模型没按格式写:整段当一条总结
    let finalContent = raw;
    if (Array.isArray(outputRegex) && outputRegex.length > 0) finalContent = applyRegex(raw, outputRegex);
    const content = typeof finalContent === "string" ? finalContent.trim() : "";
    if (!content) throw summaryParseError(raw, "解析失败(空内容),请检查格式是否为合法JSON");
    return { summaryBatch: [{ content, tags: [] }], dictUpdates: [] };
  }
  // 顶层对象:包装键里的数组是条目;只有 dict_updates 的对象没有条目;别的单对象自己是一条
  let root = null;
  let items = parsed;
  if (parsed.length === 1 && isObj(parsed[0])) {
    root = parsed[0];
    const wrapped = WRAPPER_KEYS.find((k) => Array.isArray(root[k]));
    if (wrapped) items = root[wrapped];
    else if (dictKeyOf(root) && Object.keys(root).length === 1) items = [];
    else items = [root];
  }
  const dictKey = root ? dictKeyOf(root) : null;
  const dictUpdates = dictKey && Array.isArray(root[dictKey]) ? root[dictKey].filter(isObj) : [];
  if (!items.length) throw summaryParseError(raw, "总结结构错误:没有总结条目");
  const summaryBatch = items.map((item, i) => {
    const content = contentOf(item);
    if (typeof content !== "string" || !content.trim()) {
      throw summaryParseError(raw, `总结结构错误:第 ${i + 1} 条没有非空的 summary/content/text 字段,整批拒收`);
    }
    return { content, tags: tagsOf(item) };
  });
  return { summaryBatch, dictUpdates };
}
