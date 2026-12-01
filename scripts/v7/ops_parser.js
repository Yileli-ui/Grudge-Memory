// v7 变更行解析器(D2):块定位、行预处理、四种写法、截断、概览摘出、松散模式与 JSON 兼容路。
// 只做文本层面的切分与记录,路径是否存在、权限、取值都交给引擎。
// 纯函数,不抛异常,不碰 window、DOM 与 SillyTavern。
import {
  CORE_ROOTS,
  MODULE_ROOTS,
  ROOT_ALIASES,
  isPlainObject,
  parseAndGuardStatusDelta,
} from "../status_roots.js";
import { extractJsonResult } from "../utils.js";
import { hasUnpairedQuote, splitPath } from "./paths.js";
import { flattenJsonDelta } from "./flatten.js";

// 行级原因码(ParseResult.invalid 与 notes 的 code),中文名给面板与重试说明
export const PARSE_CODES = Object.freeze({
  bad_syntax: "写法不符",
  no_operator: "缺少运算符",
  empty_value: "值为空",
  bad_path: "路径不合法",
  multi_item_ref: "多重编号",
  bad_item_ref: "编号不存在",
  over_limit: "超出行数上限",
  too_long: "超长已截断",
});

// 整次失败码(ParseResult.failCode)
export const PARSE_FAIL_CODES = Object.freeze([
  "empty",
  "no_block",
  "all_invalid",
  "invalid_majority",
  "truncated",
]);

const BRIEF_KEY = "概览";
// 概览的代码硬上限(规格四3);与 engine.js 的 BRIEF_MAX 同值,解析层不依赖引擎所以各记一份
const BRIEF_MAX = 40;
const RAW_MAX = 200;
const PATH_NOTE_MAX = 80;

const OPEN_TAG = /^\s*<grudge_ops>\s*(.*)$/i;
const CLOSE_TAG = /^(.*?)<\/grudge_ops>\s*$/i;

// ---- 行预处理(D2 三)----
const FENCE_LINE = /^(?:```|~~~)/;
const HEADING_LINE = /^#{1,6}\s/;
const RULE_LINE = /^(?:[-=*]\s*){3,}$/;
// 行首列表符号只去一次:符号加空白、一到三位序号加分隔符、括号包住的一到三位序号
const LIST_MARK =
  /^(?:[-*•·・●○◦+＋－]\s+|[0-9０-９]{1,3}[.、)）]\s*|[(（[【][0-9０-９]{1,3}[)）\]】]\s*)/;

// 返回 null 表示空行(跳过、不计数);{ignored:true} 表示标记行;否则 {text, raw}
function preprocessLine(line) {
  const t = String(line ?? "").trim();
  if (!t) return null;
  if (FENCE_LINE.test(t) || HEADING_LINE.test(t) || t.startsWith("//") || RULE_LINE.test(t)) {
    return { ignored: true };
  }
  const text = t.replace(LIST_MARK, "").trim();
  if (!text) return { ignored: true };
  return { text, raw: t };
}

// ---- 行语法(D2 四)----
const DEL_SPACED = /^(DEL|删除)\s*[:：]?\s+(.+)$/i;
const DEL_COLON = /^(DEL|删除)[:：]\s*(.+)$/i;

// 从左往右找第一个不在「」里的等号
function findOperator(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "「") depth++;
    else if (c === "」") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === "=" || c === "＝")) return i;
  }
  return -1;
}

// 返回 {kind, pathText, valueText, code};code 非空表示语法层已判无效
function readSyntax(text) {
  const del = DEL_SPACED.exec(text) || DEL_COLON.exec(text);
  if (del) {
    const pathText = stripMarkers(del[2]);
    // "DEL 路径" 里不该再出现运算符,出现就是两种写法混在一行
    if (findOperator(pathText) >= 0) return { kind: "del", pathText, valueText: null, code: "bad_syntax" };
    return { kind: "del", pathText, valueText: null, code: pathText ? null : "bad_path" };
  }
  const at = findOperator(text);
  if (at < 0) return { kind: null, pathText: "", valueText: null, code: "no_operator" };
  let left = text.slice(0, at).trimEnd();
  let kind = "set";
  const last = left.slice(-1);
  if (last === "+" || last === "＋") kind = "add";
  else if (last === "-" || last === "－" || last === "−") kind = "sub";
  if (kind !== "set") left = left.slice(0, -1);
  const pathText = left.trim();
  // 容忍双等号:右侧开头的连续等号去掉
  const valueText = text.slice(at + 1).replace(/^\s*[=＝]+/, "").trim();
  if (!pathText) return { kind, pathText, valueText, code: "bad_path" };
  return { kind, pathText, valueText, code: null };
}

// ---- 值处理(D2 六)----
const COPIED_MARKERS = ["〔锁〕", "〔系统〕", "〔只读〕", "〔此处〕"];

function stripMarkers(v) {
  let s = String(v ?? "").trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of COPIED_MARKERS) {
      if (s.startsWith(m)) {
        s = s.slice(m.length).trim();
        changed = true;
      }
      if (s.endsWith(m)) {
        s = s.slice(0, -m.length).trim();
        changed = true;
      }
    }
  }
  return s;
}

const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
];

// 只去一层成对引号;「」是值的一部分,不去
function stripQuotes(v) {
  if (v.length < 2) return v;
  for (const [a, b] of QUOTE_PAIRS) {
    if (v.startsWith(a) && v.endsWith(b)) return v.slice(a.length, v.length - b.length);
  }
  return v;
}

// 按字符(码点)截断,不切坏代理对
function clip(s, max) {
  if (s.length <= max) return { text: s, cut: false };
  const chars = Array.from(s);
  if (chars.length <= max) return { text: s, cut: false };
  return { text: chars.slice(0, max).join(""), cut: true };
}

function normalizeKey(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "");
}

function isBriefPath(split) {
  return !split.error && !split.item && split.segs.length === 1 && normalizeKey(split.segs[0]) === BRIEF_KEY;
}

function canonicalRoot(seg) {
  return Object.hasOwn(ROOT_ALIASES, seg) ? ROOT_ALIASES[seg] : seg;
}

function toSet(roots) {
  if (roots instanceof Set) return roots;
  if (Array.isArray(roots)) return new Set(roots);
  return new Set([...CORE_ROOTS, ...Object.keys(ROOT_ALIASES), BRIEF_KEY]);
}

// 松散模式:首段经别名归一后属于 knownRoots 的行才收
function isKnownLine(analysis, known) {
  const split = analysis.split;
  if (!split || split.segs.length === 0) return false;
  if (split.segs.length === 1 && !split.item && normalizeKey(split.segs[0]) === BRIEF_KEY) {
    return known.has(BRIEF_KEY);
  }
  const first = split.segs[0];
  return known.has(first) || known.has(canonicalRoot(first));
}

// 一条预处理后的行:语法 → 路径切分(松散模式据此判断收不收)
function analyzeLine(pre, lineNo) {
  const syn = readSyntax(pre.text);
  const split = syn.kind !== null && syn.pathText ? splitPath(syn.pathText) : null;
  return { ...syn, split, line: lineNo, raw: pre.raw };
}

function emptyResult() {
  return {
    ok: false,
    failCode: null,
    mode: "none",
    ops: [],
    brief: null,
    // 采用的那一行概览的行号(与 ops、invalid 里的 line 同一口径);没有概览或走 JSON 兼容路时为 null
    briefLine: null,
    invalid: [],
    ignored: 0,
    notes: [],
    truncated: { tailDropped: false, unclosed: false },
    stats: { opLines: 0, valid: 0, invalid: 0, overLimit: 0 },
    jsonGuard: null,
    error: null,
  };
}

// ---- 块定位(D2 二)----
// 返回 {kind:"block"|"unclosed"|"none", lines:[{text, lineNo}]}
function locateBlock(allLines) {
  const opens = [];
  allLines.forEach((line, idx) => {
    const m = OPEN_TAG.exec(line);
    if (m) opens.push({ idx, rest: m[1] });
  });
  if (opens.length === 0) return { kind: "none", lines: [] };

  // 每个开标签配它之后最近的闭标签;取开标签最靠后的完整块
  for (let k = opens.length - 1; k >= 0; k--) {
    const o = opens[k];
    const sameLine = CLOSE_TAG.exec(o.rest);
    if (sameLine) return { kind: "block", lines: collect(allLines, o, o.idx, sameLine[1]) };
    for (let j = o.idx + 1; j < allLines.length; j++) {
      const c = CLOSE_TAG.exec(allLines[j]);
      if (c) return { kind: "block", lines: collect(allLines, o, j, c[1]) };
    }
  }
  const last = opens[opens.length - 1];
  return { kind: "unclosed", lines: collect(allLines, last, allLines.length, null) };
}

// 块内行:开标签同行之后的内容算第一行,闭标签同行之前的内容算最后一行;行号在块内从 1 起
function collect(allLines, open, closeIdx, closePrefix) {
  const out = [];
  if (closeIdx === open.idx) {
    if (String(closePrefix).trim()) out.push(closePrefix);
  } else {
    if (String(open.rest).trim()) out.push(open.rest);
    for (let i = open.idx + 1; i < Math.min(closeIdx, allLines.length); i++) out.push(allLines[i]);
    if (closePrefix !== null && String(closePrefix).trim()) out.push(closePrefix);
  }
  return out.map((text, i) => ({ text, lineNo: i + 1 }));
}

// finish_reason 为 length 时最后一行多半不完整:丢掉最后一个非空行
function dropLastNonEmpty(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (String(lines[i].text).trim()) return [...lines.slice(0, i), ...lines.slice(i + 1)];
  }
  return lines;
}

// 解析器眼中的候选行,行号与 ops、invalid、briefLine 同一口径:有变更块时取开标签最靠后的完整块(未闭合取到结尾)
// 的块内行;没有块时为全部行,闭标签本身去掉。供"存进 $meta 的本轮输出"按行号筛出被采用的行
export function locateOpsLines(text) {
  const allLines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const located = locateBlock(allLines);
  if (located.kind !== "none") return { mode: "block", lines: located.lines };
  return {
    mode: "loose",
    lines: allLines.map((line, i) => {
      const c = CLOSE_TAG.exec(line);
      return { text: c ? c[1] : line, lineNo: i + 1 };
    }),
  };
}

// 解析 text。options:
// - finishReason:本次结束原因("length" 时缺闭合块丢末行,整次失败码改记 truncated);
// - knownRoots:松散模式认的区名(核心根、别名、已启用模块根、概览);缺省只认核心根与别名、概览;
// - maxLines(缺省 400)、maxValueLen(缺省 2000);
// - enabledModules:JSON 兼容路守门用,缺省取 knownRoots 里的模块根;
// - registry、base、source:JSON 兼容路展平用(source 缺省 模型)。
export function parseOpsText(text, options = {}) {
  const result = emptyResult();
  try {
    return parseInner(String(text ?? ""), options, result);
  } catch (err) {
    // 解析器不抛异常;调用方见 error 非空时按 engine 错误上报
    const out = emptyResult();
    out.failCode = "empty";
    out.error = String(err?.message ?? err);
    return out;
  }
}

function parseInner(rawText, options, result) {
  const {
    finishReason = null,
    knownRoots,
    maxLines = 400,
    maxValueLen = 2000,
    enabledModules,
    registry = null,
    base = null,
    source = "模型",
  } = options || {};
  const isLength = finishReason === "length";
  const fail = (code) => {
    result.ok = false;
    result.failCode = isLength ? "truncated" : code;
    return result;
  };

  const normalized = rawText.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return fail("empty");

  const allLines = normalized.split("\n");
  const located = locateBlock(allLines);
  const known = toSet(knownRoots);

  let candidates;
  if (located.kind === "none") {
    // 松散模式:只有闭标签的也走这里,闭标签本身忽略
    const lines = allLines.map((line, i) => {
      const c = CLOSE_TAG.exec(line);
      return { text: c ? c[1] : line, lineNo: i + 1 };
    });
    let kept = [];
    for (const l of lines) {
      const pre = preprocessLine(l.text);
      if (!pre || pre.ignored) continue;
      const a = analyzeLine(pre, l.lineNo);
      if (isKnownLine(a, known)) kept.push(a);
    }
    if (isLength && kept.length) {
      const lastNonEmpty = [...lines].reverse().find((l) => String(l.text).trim());
      if (lastNonEmpty && kept[kept.length - 1].line === lastNonEmpty.lineNo) {
        kept = kept.slice(0, -1);
        result.truncated.tailDropped = true;
      }
    }
    if (kept.length === 0) return parseJsonFallback(rawText, { known, enabledModules, registry, base, source }, result, fail);
    result.mode = "loose";
    candidates = kept;
  } else {
    result.mode = "block";
    let lines = located.lines;
    if (located.kind === "unclosed") {
      result.truncated.unclosed = true;
      if (isLength) {
        const before = lines.length;
        lines = dropLastNonEmpty(lines);
        result.truncated.tailDropped = lines.length < before;
      }
    }
    candidates = [];
    for (const l of lines) {
      const pre = preprocessLine(l.text);
      if (!pre) continue;
      if (pre.ignored) {
        result.ignored++;
        continue;
      }
      candidates.push(analyzeLine(pre, l.lineNo));
    }
  }

  for (const a of candidates) {
    if (result.stats.opLines >= maxLines) {
      // 超出行数上限的行不再解析,只记一条(不计入整次失败判定)
      if (result.stats.overLimit === 0) {
        result.invalid.push({ line: a.line, raw: a.raw.slice(0, RAW_MAX), code: "over_limit" });
      }
      result.stats.overLimit++;
      continue;
    }
    result.stats.opLines++;
    finishLine(a, { maxValueLen, source, result });
  }

  result.stats.invalid = result.invalid.filter((x) => x.code !== "over_limit").length;
  const { opLines, valid, invalid } = result.stats;
  if (opLines > 0 && valid === 0) return fail("all_invalid");
  if (invalid >= 3 && invalid * 2 > opLines) return fail("invalid_majority");
  result.ok = true;
  return result;
}

function pushInvalid(result, a, code) {
  const entry = { line: a.line, raw: a.raw.slice(0, RAW_MAX), code };
  if (a.pathText) entry.path = clip(a.pathText, PATH_NOTE_MAX).text;
  result.invalid.push(entry);
  return "invalid";
}

// 一行的结局:"op" | "brief" | "invalid" | "ignored"
function finishLine(a, { maxValueLen, source, result }) {
  if (a.code) return pushInvalid(result, a, a.code);
  if (a.split?.error) return pushInvalid(result, a, a.split.error);
  // 段里有不成对的「」(引号外多出的」被 splitPath 当普通字符留下):编码读不回原样,照抄回来会落到另一个
  // 条目上;与 JSON 兼容路、展平、差分同一口径入口拒绝(实现期修订二 2)
  if (a.split.segs.some((s) => hasUnpairedQuote(s))) return pushInvalid(result, a, "bad_path");

  let kind = a.kind;
  let value = null;
  const flags = {};
  if (kind !== "del") {
    value = stripMarkers(stripQuotes(stripMarkers(a.valueText)));
    if (kind === "set" && /^null$/i.test(value)) {
      // 容忍 v6 习惯:覆盖写 null 视为删除
      kind = "del";
      value = null;
      flags.nullAsDel = true;
    } else if (!value) {
      return pushInvalid(result, a, "empty_value");
    }
  }

  if (isBriefPath(a.split)) {
    // 概览行不进 ops:覆盖与追加都按覆盖,多次出现以最后一次为准,删除与减少忽略
    if (kind === "del" || kind === "sub") {
      result.ignored++;
      result.stats.opLines--;
      return "ignored";
    }
    const c = clip(value, BRIEF_MAX);
    result.brief = { text: c.text, truncated: c.cut };
    result.briefLine = Number.isInteger(a.line) ? a.line : null;
    result.stats.valid++;
    return "brief";
  }

  if (value !== null) {
    const c = clip(value, maxValueLen);
    if (c.cut) result.notes.push({ line: a.line, code: "too_long" });
    value = c.text;
  }
  // ParsedOp 的根名只做别名归一(D0 五(一)1),其余段原样交给引擎解析;引擎再归一一次也不变
  const segs = [canonicalRoot(a.split.segs[0]), ...a.split.segs.slice(1)];
  result.ops.push({
    kind,
    segs,
    item: a.split.item,
    value,
    line: a.line,
    raw: a.raw.slice(0, RAW_MAX),
    source,
    flags,
  });
  result.stats.valid++;
  return "op";
}

// 概览是伪路径,不进守门(D1 四 4):JSON 顶层带 概览 键时先摘出,其余原样交给守门。
// 返回 null 表示没有概览键;否则 {text:去掉概览后的 JSON 文本, brief:概览字符串或 null}
function takeJsonBrief(rawText) {
  const payload = extractJsonResult(rawText);
  const obj = Array.isArray(payload) ? payload[0] : payload;
  if (!isPlainObject(obj)) return null;
  const key = Object.keys(obj).find((k) => normalizeKey(k) === BRIEF_KEY);
  if (key === undefined) return null;
  const rest = { ...obj };
  delete rest[key];
  const v = obj[key];
  return { text: JSON.stringify(rest), brief: typeof v === "string" && v.trim() ? v.trim() : null };
}

// 松散模式一行也没收到:走现有 JSON 守门,把旧格式增量展平成变更行(D2 七 4)
function parseJsonFallback(rawText, { known, enabledModules, registry, base, source }, result, fail) {
  const modules = Array.isArray(enabledModules)
    ? enabledModules
    : MODULE_ROOTS.filter((m) => known.has(m));
  const taken = takeJsonBrief(rawText);
  const guard = parseAndGuardStatusDelta(taken ? taken.text : rawText, { enabledModules: modules });
  result.jsonGuard = guard;
  if (!guard.ok) return fail(rawText.trim() ? "no_block" : "empty");
  result.mode = "json";
  if (!guard.isEmpty) {
    const ops = flattenJsonDelta(guard.updates, { base, registry, source });
    // .notes 是不可枚举属性,先读再拷贝
    for (const n of ops.notes || []) result.notes.push({ line: 0, code: n.code, path: n.path });
    // 展平标了解析层无效码的(段名含不成对「」)在这里就记无效,与块内的 bad_path 同一口径
    for (const op of ops) {
      if (op.flags?.invalid) {
        const path = op.raw.startsWith("json:") ? op.raw.slice(5) : op.raw;
        result.invalid.push({
          line: 0,
          raw: op.raw.slice(0, RAW_MAX),
          code: op.flags.invalid,
          path: clip(path, PATH_NOTE_MAX).text,
        });
      } else {
        result.ops.push(op);
      }
    }
  }
  result.stats.opLines = result.ops.length + result.invalid.length;
  result.stats.valid = result.ops.length;
  result.stats.invalid = result.invalid.length;
  if (taken?.brief) {
    const c = clip(taken.brief, BRIEF_MAX);
    result.brief = { text: c.text, truncated: c.cut };
    result.stats.opLines++;
    result.stats.valid++;
  }
  const { opLines, valid, invalid } = result.stats;
  if (opLines > 0 && valid === 0) return fail("all_invalid");
  if (invalid >= 3 && invalid * 2 > opLines) return fail("invalid_majority");
  result.ok = true;
  return result;
}
