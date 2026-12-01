// 卡升级(v6 → v7)向导的纯函数层(设计 D8 四)。
// 从旧 grudge_prompt_config 抽出破限、前提、背景说明、开关与第 10 条的字段说明,分成
// "可导入 / v7 已内置 / 与 v7 冲突 / 自加条目"四区;给破限与前提出句级替换建议;
// 生成 grudge_module_config;提供行级差异、备份对象与写卡回读核对用的比较函数。
// 不碰 window、DOM、SillyTavern。字段元数据来自 registry.js(调用方可传有效注册表,卡上配置已生效;没传时
// 用 registry.js 的代码缺省定义),v7 内置说明由调用方传入(rule_texts.js 由界面层加载)。
import { CORE_ROOTS, ROOT_ALIASES } from "./status_roots.js";
import * as REGISTRY from "./v7/registry.js";

// ---- 常量 ----

// 进入 v7 视图的核心区;_char 是兼容槽,不收说明
const V7_CORE_ROOTS = Object.freeze(["世界", "_user", "女性角色", "男性角色", "角色档案"]);
const CHAR_ROOTS = Object.freeze(["女性角色", "男性角色"]);

// 代码默认的时效字段清单(D1 六 2);卡上清单与它相同时不另存
export const DEFAULT_STAMP_FIELDS = Object.freeze([
  "身体状态", "身体详情", "穿着", "妆容", "认知", "人情债", "物品表", "位置与活动",
]);

// 备份对象收录的卡键(D8 四 3);管线键另行显式记录
export const BACKUP_KEYS = Object.freeze([
  "grudge_prompt_config",
  "grudge_gc_prompts",
  "grudge_gc_settings",
  "grudge_zod_config",
  "grudge_beautify_template",
  "grudge_greeting_presets",
  "grudge_module_config",
]);

// 破限"唯一任务"行的替换句:与 rule_texts.js 的 DEFAULT_JAILBREAK_V7 末行逐字相同(D3 五 1)。
// 界面层能加载 rule_texts.js 时以那边的原文为准,经 opts.replacementLine 传入。
export const JAILBREAK_TASK_LINE_V7 = "- 你的唯一任务:按下方规格输出状态变更块";
// 前提里要求输出 JSON、引用 <outdated_data> 的句子的替换句(D3 七 第 1 条)
export const PREMISE_FIX_SENTENCE_V7 = "以【当前状态】为底,输出一个遵守【输出契约】的变更块。";

// ---- 样例标记(D8 四 4,复用 D3 九 的禁用串;禁用引导词与对错符号一律以 Unicode 转义书写,
// 源文件里不出现字面)----
const EXAMPLE_WORDS = Object.freeze([
  "\u4f8b\u5982",
  "\u6bd4\u5982",
  "\u793a\u4f8b",
  "\u4e3e\u4f8b",
  "正确",
  "错误",
  "对照",
  "正反\u4f8b",
  "常用词",
]);
const EXAMPLE_PATTERNS = Object.freeze([
  /\u5982[:\uff1a]/,
  /\u4f8b[:\uff1a]/,
  /[(\uff08][\u5982\u4f8b]/,
  /e\.g\./i,
  /for\s+example/i,
  /such\s+as/i,
  /[\u2713\u2714\u2717\u2718\u274c\u2705]/,
  // 括号枚举:半角或全角括号内出现斜杠分隔的多项(半角或全角斜杠)
  /[(\uff08][^()\uff08\uff09]*[/\uff0f][^()\uff08\uff09]*[)\uff09]/,
  // 括号枚举:括号内以顿号列出三项以上(方案三(三)4 的"括号枚举")
  /[(\uff08][^()\uff08\uff09]*\u3001[^()\uff08\uff09]*\u3001[^()\uff08\uff09]*[)\uff09]/,
]);

export function detectExampleMarks(text) {
  const s = String(text ?? "");
  if (!s) return false;
  for (const w of EXAMPLE_WORDS) if (s.includes(w)) return true;
  for (const re of EXAMPLE_PATTERNS) if (re.test(s)) return true;
  return false;
}

// ---- 与 v7 冲突的句子主题(D8 四 4 (甲))----
// 字段说明按句检查:命中的句子从候选里去掉并记原因,剩下的仍按字段分区;整条都被去掉才归冲突区。
const CONFLICT_TOPICS = Object.freeze([
  { re: /\bnull\b|\bdeletion\b/i, reason: "用 null 删除的写法,v7 的删除写法由输出契约规定" },
  { re: /json/i, reason: "JSON 结构要求,v7 输出变更块" },
  { re: /yaml|双引号|引号包裹/i, reason: "YAML 安全输出与引号要求,v7 不输出 YAML" },
  { re: /数组|\barray\b|方括号|\bobject\b|\bmap\b/i, reason: "数组与对象形态要求,v7 的列表逐项书写" },
  { re: /时间戳|时效|打戳|\[\s*YYYY/i, reason: "时间戳与时效标记,v7 由系统维护" },
  { re: /每轮必|每轮都|必更|必填|必输出|必维护/, reason: "每轮必须输出的要求,v7 只写本轮有变化的内容" },
  { re: /root\s*(?:key|categor)|根键|顶层\s*key|顶层键/i, reason: "根键限定,由输出契约规定" },
  { re: /partial\s+update|omit\s+unchanged|only\s+output|增量/i, reason: "增量输出规则,由输出契约规定" },
  { re: /string\s+updates?|complete\s+updated\s+string/i, reason: "改写规则,由输出契约规定" },
  { re: /已废弃字段|deprecated/i, reason: "旧字段由系统隐藏" },
  { re: /silently|静默|<thinking>|never\s+output|禁止输出|不要输出|绝不要包含/i, reason: "思考与输出控制类指令" },
  { re: /\bkeys?\b/i, reason: "键名与结构要求,由输出契约规定" },
]);

const REASON = Object.freeze({
  header: "输出格式与思考类指令,v7 由输出契约取代",
  analyze: "静默分析步骤(思考类指令),v7 不发送",
  format: "格式要求,v7 由输出契约与前提取代",
  check: "自检清单,v7 由输出契约与代码校验取代",
  structure: "结构说明,v7 由模块规格取代",
  sheet: "角色档案按块内标签逐字抄录,固定字段说明与 v7 冲突",
  // 未知区与未知字段不进可导入区:照着说明写出的行会被引擎记为 unknown_root / unknown_field 丢弃,
  // 还计入整次失败判定(D2 十二、D4 二),导入只会引出无效行与重试
  unknownRoot: "v7 没有这个区,模型写进这个区的内容会被丢弃并计为无效行",
  unknownField: "v7 字段表中没有该字段,模型写它会被丢弃并计为无效行",
  system: "由系统写入的字段,模型不写",
  noTarget: "未指向具体字段,可作为补充规则",
  userEntry: "第 10 条之外的自加条目",
  rule10Fragment: "第 10 条中未指向具体字段的规则",
});

// ---- 小工具 ----

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

// 键序无关的稳定 JSON(与 status_roots.js 内部的 stableJson 同口径;那边的导出由 U0 提供,
// 本文件不依赖它,避免第一批合入顺序影响)
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  const s = JSON.stringify(value);
  return s === undefined ? "undefined" : s;
}

export function stableEqual(a, b) {
  return stableJson(a) === stableJson(b);
}

// 写卡回读核对:value 的每个键在服务器值里都在且稳定 JSON 相同;对象逐键递归,数组与标量
// 整体比较;服务器多出的旧子键不算不一致(服务器 deepMerge 删不掉子键,D8 一 3)。
export function subsetEqual(value, serverValue) {
  if (isPlainObject(value)) {
    if (!isPlainObject(serverValue)) return false;
    for (const k of Object.keys(value)) {
      if (value[k] === undefined) continue;
      if (!Object.hasOwn(serverValue, k)) return false;
      if (!subsetEqual(value[k], serverValue[k])) return false;
    }
    return true;
  }
  return stableEqual(value, serverValue);
}

function canonicalRoot(name) {
  const k = String(name ?? "").trim();
  if (CORE_ROOTS.includes(k)) return k;
  return Object.hasOwn(ROOT_ALIASES, k) ? ROOT_ALIASES[k] : null;
}

// 去掉 markdown 强调与行内代码记号、列表符号与序号,保留「」
function cleanText(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^\s*(?:\d+[.、)）]|[-*•])\s+/, "")
        .replace(/\*\*|__/g, "")
        .replace(/`/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join("\n")
    .trim();
}

// ---- 断句(破限按行、前提与字段说明按句;括号内不断)----
const OPEN_BRACKETS = "([{（【「『《";
const CLOSE_BRACKETS = ")]}）】」』》";
const SENTENCE_ENDS = "。！？；!?;";

// 返回 [{text, sep}],text + sep 依次拼接恒等于原文;sep 是句末之后的空白(含换行与缩进)
export function splitSentences(text) {
  const s = String(text ?? "");
  const out = [];
  let buf = "";
  let depth = 0;
  let i = 0;
  const takeWs = () => {
    let sep = "";
    while (i < s.length && /\s/.test(s[i])) sep += s[i++];
    return sep;
  };
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\n" || ch === "\r") {
      // 换行一律断句;括号深度随行清零,单行没闭合的括号不拖累后文
      depth = 0;
      const sep = takeWs();
      if (buf) out.push({ text: buf, sep });
      else if (out.length) out[out.length - 1].sep += sep;
      else out.push({ text: "", sep });
      buf = "";
      continue;
    }
    buf += ch;
    i++;
    if (OPEN_BRACKETS.includes(ch)) depth++;
    else if (CLOSE_BRACKETS.includes(ch) && depth > 0) depth--;
    if (depth > 0) continue;
    let end = SENTENCE_ENDS.includes(ch);
    // 英文句点只在后面是空白或结尾、前面不是数字时断句(避开小数与序号)
    if (!end && ch === "." && (i >= s.length || /\s/.test(s[i])) && !/\d/.test(buf[buf.length - 2] || "")) {
      end = true;
    }
    if (end) {
      const sep = takeWs();
      out.push({ text: buf, sep });
      buf = "";
    }
  }
  if (buf) out.push({ text: buf, sep: "" });
  return out;
}

function joinSentences(list) {
  return list.map((x) => x.text + x.sep).join("");
}

function conflictReasonsOf(sentence) {
  const cleaned = cleanText(sentence);
  const reasons = [];
  for (const t of CONFLICT_TOPICS) if (t.re.test(cleaned)) reasons.push(t.reason);
  return reasons;
}

// 按句剔除与 v7 冲突的内容:{kept 原文(未清洗), removed:[{text, reason}]}
function stripConflictSentences(rawText) {
  const parts = splitSentences(rawText);
  const kept = [];
  const removed = [];
  for (const p of parts) {
    const reasons = conflictReasonsOf(p.text);
    if (reasons.length) removed.push({ text: cleanText(p.text), reason: reasons[0] });
    else kept.push(p);
  }
  return { kept: joinSentences(kept).trim(), removed };
}

// ---- 破限与前提的句级替换建议 ----

const JAILBREAK_CONFLICT = /json|schema|yaml|outdated_data/i;
const PREMISE_CONFLICT = /json|yaml|outdated_data/i;

// 替换建议只给第一个冲突项(默认勾选替换);其后的冲突项默认删除(不保留原句、不再追加替换句),
// 否则多行冲突时同一句替换会重复进入 v7 静态段。冲突项取消替换或手动保留时保留原句。
// 带样例标记的原句默认不保留;导出时仍带标记的原句一律丢弃(写给模型的文字不带样例,D8 四 4)。
function markLineItems(items, pattern, replacement, reasons) {
  let offered = false;
  return items.map((it) => {
    const conflict = pattern.test(it.text);
    const example = detectExampleMarks(it.text);
    const first = conflict && !offered;
    if (first) offered = true;
    return {
      ...it,
      replace: first ? replacement : null,
      checked: first,
      conflict,
      reason: conflict ? (first ? reasons.first : reasons.rest) : null,
      example,
      keep: !example && !(conflict && !first),
    };
  });
}

// 破限按行:与变更块契约冲突的行给出替换建议
export function proposeJailbreakFix(text, { replacementLine = JAILBREAK_TASK_LINE_V7 } = {}) {
  const src = String(text ?? "");
  const lines = markLineItems(
    src.split(/\r?\n/).map((line) => ({ text: line })),
    JAILBREAK_CONFLICT,
    replacementLine,
    {
      first: "与变更块输出契约冲突",
      rest: "与变更块输出契约冲突;替换句已给在前面,这一行默认删除",
    },
  );
  return { original: src, lines };
}

// 导出一项原句:手动保留且不带样例标记才导出
function keptText(item) {
  if (item.keep === false) return null;
  return detectExampleMarks(item.text) ? null : item.text;
}

export function applyJailbreakFix(fix) {
  if (!fix || !Array.isArray(fix.lines)) return "";
  const out = [];
  const used = new Set();
  for (const l of fix.lines) {
    if (l.replace && l.checked) {
      // 手工拼出的多条同句替换只留第一条
      if (!used.has(l.replace)) out.push(l.replace);
      used.add(l.replace);
      continue;
    }
    const t = keptText(l);
    if (t !== null) out.push(t);
  }
  return out.join("\n");
}

// 前提按句:要求输出 JSON、引用 <outdated_data> 的句子给出句级替换建议
export function proposePremiseFix(text, { replacementSentence = PREMISE_FIX_SENTENCE_V7 } = {}) {
  const src = String(text ?? "");
  const sentences = markLineItems(
    splitSentences(src).map((p) => ({ text: p.text, sep: p.sep })),
    PREMISE_CONFLICT,
    replacementSentence,
    {
      first: "要求输出 JSON 或引用 <outdated_data>,与变更块输出契约冲突",
      rest: "要求输出 JSON 或引用 <outdated_data>;替换句已给在前面,这一句默认删除",
    },
  );
  return { original: src, sentences };
}

export function applyPremiseFix(fix) {
  if (!fix || !Array.isArray(fix.sentences)) return "";
  let out = "";
  const used = new Set();
  for (const s of fix.sentences) {
    const sep = typeof s.sep === "string" ? s.sep : "";
    if (s.replace && s.checked) {
      if (!used.has(s.replace)) out += s.replace + sep;
      else out += sep.includes("\n") ? sep : "";
      used.add(s.replace);
      continue;
    }
    const t = keptText(s);
    // 删掉的句子只留下它后面的换行,保持段落结构
    if (t !== null) out += t + sep;
    else if (sep.includes("\n")) out += sep;
  }
  return out;
}

// ---- v7 内置说明(rule_texts.js 的 WORLD_RULES、USER_RULES、CHAR_RULES)----

// 解析成 Map:"<区>|" → 整块文字;"<区>|<字段>" 或 "<区>|<字段>.<子字段>" → 该行说明
export function parseBuiltinNotes(texts) {
  const map = new Map();
  const list = Array.isArray(texts) ? texts : Object.values(texts || {});
  const addBlock = (root, line) => {
    const k = `${root}|`;
    map.set(k, map.has(k) ? `${map.get(k)}\n${line}` : line);
  };
  for (const block of list) {
    if (typeof block !== "string") continue;
    let roots = [];
    for (const line of block.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("【")) {
        const heads = [...t.matchAll(/【([^】]+)】/g)]
          .map((m) => canonicalRoot(m[1]))
          .filter(Boolean);
        if (heads.length) {
          roots = heads;
          for (const r of roots) addBlock(r, t);
          continue;
        }
      }
      if (!roots.length) continue;
      for (const r of roots) addBlock(r, t);
      const m = t.match(/^([^\s,，。:：]{1,20})[:：](.+)$/);
      if (!m) continue;
      for (const r of roots) {
        const k = `${r}|${m[1]}`;
        if (!map.has(k)) map.set(k, m[2].trim());
      }
    }
  }
  return map;
}

function lookupBuiltin(notes, root, field, sub) {
  if (!(notes instanceof Map)) return null;
  if (!field) return notes.get(`${root}|`) ?? null;
  if (sub) {
    const t = notes.get(`${root}|${field}.${sub}`);
    if (t != null) return t;
  }
  const t = notes.get(`${root}|${field}`);
  if (t != null) return t;
  // 父字段只有带点的子项说明时(在场追踪.状态),取第一条
  const prefix = `${root}|${field}.`;
  for (const [k, v] of notes) if (k.startsWith(prefix)) return v;
  return null;
}

// ---- 字段元数据查询(registry.js 的两种形态;没传时直接用 registry.js)----

const W_ONLY = Object.freeze(["女性角色"]);

// registry 可以是 registry.js 的模块命名空间(有 getFieldMeta),也可以是 buildEffectiveRegistry
// 的结果(有 defs);没传时用 registry.js 本身(代码缺省定义)
export function metaLookup(registry) {
  const reg = registry ?? REGISTRY;
  if (reg && typeof reg.getFieldMeta === "function") {
    return (root, field, sub) => {
      try {
        const group = CHAR_ROOTS.includes(root) ? root : null;
        return reg.getFieldMeta(root, group, field, sub || undefined) || null;
      } catch {
        return null;
      }
    };
  }
  if (reg && isPlainObject(reg.defs)) {
    return (root, field, sub) => {
      const def = reg.defs[root];
      let meta = def?.fields?.[field] ?? null;
      if (!meta && isPlainObject(def?.toleratedMeta) && def.toleratedMeta[field]) meta = def.toleratedMeta[field];
      if (!meta && Array.isArray(def?.tolerated) && def.tolerated.includes(field)) {
        meta = { tolerated: true, groupsOnly: W_ONLY };
      }
      if (!meta) return null;
      if (!sub) return meta;
      return meta.sub?.[sub] ?? null;
    };
  }
  return () => null;
}

// 系统字段的唯一判定口径(registry.isSystemField):世界.时间 虽是派生字段,不算系统字段
function isSystemMeta(meta) {
  return REGISTRY.isSystemField(meta);
}

// ---- 分区判定 ----

// candidate:{roots|root, field, sub, source};返回是否与 v7 冲突及原因(D8 四 4 (甲))
export function classifyConflict(candidate, registry) {
  const c = candidate || {};
  if (c.presetConflict) return { conflict: true, reason: c.presetConflict };
  const roots = Array.isArray(c.roots) && c.roots.length ? c.roots : c.root ? [c.root] : [];
  if (!roots.length) return { conflict: false, reason: null };
  for (const r of roots) {
    if (r === "角色档案") return { conflict: true, reason: REASON.sheet };
    if (!V7_CORE_ROOTS.includes(r)) return { conflict: true, reason: REASON.unknownRoot };
  }
  if (!c.field) return { conflict: false, reason: null };
  const look = metaLookup(registry);
  let known = false;
  for (const r of roots) {
    const meta = look(r, c.field, c.sub);
    if (!meta) continue;
    known = true;
    if (isSystemMeta(meta)) return { conflict: true, reason: REASON.system };
  }
  if (!known) return { conflict: true, reason: REASON.unknownField };
  return { conflict: false, reason: null };
}

// 该候选在 v7 内置规则里是否已有说明;有则返回说明原文(拿不到原文时为空串),没有返回 null
function builtinTextFor(c, registry, notes) {
  const look = metaLookup(registry);
  const roots = c.roots || [c.root];
  const texts = [];
  for (const r of roots) {
    if (!c.field) {
      const t = lookupBuiltin(notes, r, null, null);
      if (t != null) texts.push(t);
      else if (!(notes instanceof Map) && V7_CORE_ROOTS.includes(r)) texts.push("");
      continue;
    }
    const meta = look(r, c.field, c.sub);
    if (!meta) continue;
    // 只用于女性角色的字段在男性角色区只是"接受写入",v7 规则不宣传,不算内置
    if (meta.tolerated === true) continue;
    if (Array.isArray(meta.groupsOnly) && !meta.groupsOnly.includes(r)) continue;
    if (notes instanceof Map) {
      const t = lookupBuiltin(notes, r, c.field, c.sub);
      if (t != null) texts.push(t);
    } else if (meta.builtin === true || meta.noteKey) {
      texts.push("");
    }
  }
  if (!texts.length) return null;
  return [...new Set(texts)].join("\n");
}

// ---- 第 10 条解析 ----

function sectionKindOf(title) {
  const m = String(title).match(/step\s*(\d)/i);
  if (!m) return "generic";
  return { 1: "analyze", 2: "format", 3: "rules", 4: "check" }[m[1]] || "generic";
}

function splitRule10(text) {
  const sections = [{ kind: "header", title: "", lines: [] }];
  const schema = [];
  let inFence = false;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      schema.push(line);
      continue;
    }
    if (/^\s*<\/?response_format>\s*$/i.test(line)) continue;
    const h = line.match(/^\s*#{1,3}\s+(.+)$/);
    if (h) {
      sections.push({ kind: sectionKindOf(h[1]), title: h[1].trim(), lines: [] });
      continue;
    }
    sections[sections.length - 1].lines.push(line);
  }
  return { sections, schema };
}

// 按条目切分:顶格(缩进不超过 2)的序号或列表符号开新条目;缩进的 **标题** 段落另起一条
function splitItems(lines, { splitBoldParagraphs = false } = {}) {
  const items = [];
  let cur = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const top = /^\s{0,2}(?:\d+[.、)）]|[-*•])\s+/.test(line);
    const bold = splitBoldParagraphs && /^\s+\*\*[^*]+\*\*/.test(line);
    if (top || bold || !cur) {
      cur = { lines: [line] };
      items.push(cur);
    } else {
      cur.lines.push(line);
    }
  }
  return items.map((it) => it.lines.map((l) => l.trim()).join("\n"));
}

function splitSchemaValue(rest) {
  const r = String(rest ?? "").trim();
  if (!r) return { value: "", comment: "" };
  if (r.startsWith('"')) {
    let i = 1;
    let v = "";
    while (i < r.length) {
      if (r[i] === "\\" && i + 1 < r.length) {
        v += r[i + 1];
        i += 2;
        continue;
      }
      if (r[i] === '"') break;
      v += r[i++];
    }
    const after = r.slice(i + 1).trim();
    return { value: v, comment: after.startsWith("#") ? after.replace(/^#+\s*/, "") : "" };
  }
  if (r.startsWith("#")) return { value: "", comment: r.replace(/^#+\s*/, "") };
  const idx = r.search(/\s#/);
  if (idx >= 0) return { value: r.slice(0, idx).trim(), comment: r.slice(idx).replace(/^\s*#+\s*/, "") };
  return { value: r, comment: "" };
}

// YAML schema 段 → 字段说明 [{roots, field, sub, parts}] 与顶格结构注释
function parseSchema(lines) {
  const fields = [];
  const structural = [];
  const stack = []; // {indent, type:"root"|"entity"|"field"|"items"|"sub", name, cand}
  const byKey = new Map();
  const fieldCand = (root, field, sub) => {
    const k = `${root}|${field}|${sub ?? ""}`;
    if (!byKey.has(k)) {
      const c = { roots: [root], root, field, sub: sub ?? null, parts: [] };
      byKey.set(k, c);
      fields.push(c);
    }
    return byKey.get(k);
  };
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const indent = raw.match(/^\s*/)[0].replace(/\t/g, "  ").length;
    const t = raw.trim();
    if (t.startsWith("#")) {
      const c = t.replace(/^#+\s*/, "").trim();
      if (!c) continue;
      if (indent === 0) {
        structural.push(c);
        continue;
      }
      // 缩进的注释并进它上方最近的字段或子字段
      let target = null;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].indent < indent && stack[i].cand) {
          target = stack[i].cand;
          break;
        }
      }
      if (target) target.parts.push(c);
      else structural.push(c);
      continue;
    }
    const m = t.match(/^([^:：]+?)\s*[:：]\s*(.*)$/);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1] || null;
    if (!m) {
      if (parent?.cand) parent.cand.parts.push(t);
      continue;
    }
    const key = m[1].trim();
    const { value, comment } = splitSchemaValue(m[2]);
    const text = [value, comment].filter(Boolean).join(" ");
    if (indent === 0 || !parent) {
      const root = canonicalRoot(key) || key;
      stack.push({ indent, type: "root", name: root });
      continue;
    }
    const rootName = stack[0]?.name;
    if (parent.type === "root") {
      if (/^\[.*\]$/.test(key)) {
        stack.push({ indent, type: "entity", name: key });
        continue;
      }
      const cand = fieldCand(rootName, key, null);
      if (text) cand.parts.push(text);
      stack.push({ indent, type: "field", name: key, cand });
      continue;
    }
    if (parent.type === "entity") {
      const cand = fieldCand(rootName, key, null);
      if (text) cand.parts.push(text);
      stack.push({ indent, type: "field", name: key, cand });
      continue;
    }
    if (parent.type === "field" || parent.type === "items") {
      const fieldName = parent.type === "field" ? parent.name : parent.field;
      // 列表字段的"每项格式"这类说明层:只是分组,其下才是子字段
      if (parent.type === "field" && !value && /每项|格式|item/i.test(key)) {
        if (comment) parent.cand.parts.push(comment);
        stack.push({ indent, type: "items", name: key, field: fieldName, cand: parent.cand });
        continue;
      }
      const cand = fieldCand(rootName, fieldName, key);
      if (text) cand.parts.push(text);
      stack.push({ indent, type: "sub", name: key, cand });
      continue;
    }
    // 更深的层级按续行并进当前子字段
    if (parent.cand) parent.cand.parts.push(`${key}:${text}`);
  }
  return { fields, structural };
}

// 规则条目里用「」、『』或行内代码标出的字段与区
const MARK_RE = /「([^」]{1,40})」|`([^`]{1,40})`|『([^』]{1,40})』/g;

function detectTargets(rawText, fieldIndex) {
  const rootsMentioned = new Set();
  const fields = new Map();
  for (const m of String(rawText).matchAll(MARK_RE)) {
    const name = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!name) continue;
    const segs = name.split(".").map((s) => s.trim()).filter(Boolean);
    const r0 = canonicalRoot(segs[0]);
    const rest = r0 ? segs.slice(1) : segs;
    const [field, sub] = rest;
    const key = sub ? `${field}.${sub}` : field;
    let roots = field ? fieldIndex.get(key) : null;
    if (r0) {
      // "区名.字段" 只在该区确有这个字段时算字段;否则按提到该区处理
      if (!roots || !roots.has(r0)) {
        rootsMentioned.add(r0);
        continue;
      }
      roots = new Set([r0]);
    }
    if (!roots || !roots.size) continue;
    const prev = fields.get(key);
    if (prev) for (const r of roots) prev.roots.add(r);
    else fields.set(key, { field, sub: sub ?? null, roots: new Set(roots) });
  }
  if (fields.size === 1) {
    const f = [...fields.values()][0];
    return { kind: "field", field: f.field, sub: f.sub, roots: [...f.roots] };
  }
  const allRoots = new Set(rootsMentioned);
  for (const f of fields.values()) for (const r of f.roots) allRoots.add(r);
  if (allRoots.size === 1) return { kind: "root", roots: [...allRoots] };
  return { kind: "none", roots: [] };
}

function buildFieldIndex(schemaFields) {
  const idx = new Map();
  const add = (k, r) => {
    if (!idx.has(k)) idx.set(k, new Set());
    idx.get(k).add(r);
  };
  for (const c of schemaFields) {
    add(c.sub ? `${c.field}.${c.sub}` : c.field, c.root);
  }
  // v7 字段表也进索引(含男性角色容忍的字段):卡上 schema 被改短时,规则条目仍能指到 v7 字段
  for (const root of ["世界", "_user", ...CHAR_ROOTS]) {
    const def = REGISTRY.ALL_DEFS[root];
    const fields = { ...(isPlainObject(def?.fields) ? def.fields : {}), ...(isPlainObject(def?.toleratedMeta) ? def.toleratedMeta : {}) };
    for (const [field, meta] of Object.entries(fields)) {
      add(field, root);
      for (const sub of Object.keys(meta?.sub || {})) add(`${field}.${sub}`, root);
    }
  }
  return idx;
}

// ---- 抽取入口 ----

function isStructuralContent(content) {
  const t = String(content ?? "").trim();
  if (!t) return true;
  if (t === "{{status}}" || t === "{{chat_context}}") return true;
  const rest = t
    .replace(/<\/?(?:background_info|outdated_data|new_plot|status|chat_context)>/gi, "")
    .trim();
  return !rest;
}

function parseStampLists(rule10) {
  const text = String(rule10 ?? "");
  const pick = (re) => {
    const m = text.match(re);
    if (!m) return null;
    return m[1]
      .replace(/\*\*|`/g, "")
      .split(/[/／、]/)
      .map((s) => s.replace(/[。.\s]+$/g, "").replace(/[(（].*$/, "").trim())
      .filter(Boolean);
  };
  const stamped = pick(/(?<!不)打戳的字段\**\s*[:：]\s*([^\n]+)/);
  const exempt = pick(/豁免不打戳的字段\**\s*[:：]\s*([^\n]+)/);
  return { stamped, exempt };
}

// config:grudge_prompt_config 数组;opts:{registry, builtinNotes(Map 或 rule_texts 常量对象),
// replacementLine, replacementSentence}
// 返回:{found, jailbreak, premise, background, charInfo, userInfo, stampFields, stampNote,
// rule10Text, importable, builtin, conflicts, extras, charaSheetMode}
export function extractFromPromptConfig(config, opts = {}) {
  const registry = opts.registry ?? null;
  const notes =
    opts.builtinNotes instanceof Map
      ? opts.builtinNotes
      : opts.builtinNotes
        ? parseBuiltinNotes(opts.builtinNotes)
        : null;
  const list = Array.isArray(config) ? config : [];
  const result = {
    found: { config: list.length > 0, jailbreak: false, premise: false, background: false, rule10: false },
    jailbreak: null,
    premise: null,
    background: null,
    charInfo: list.length ? false : true,
    userInfo: list.length ? false : true,
    stampFields: [],
    stampNote: null,
    rule10Text: "",
    importable: [],
    builtin: [],
    conflicts: [],
    extras: [],
    charaSheetMode: null,
  };
  let seq = 0;
  const nextId = () => `c${++seq}`;
  let rule10 = null;

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const content = typeof entry.content === "string" ? entry.content : "";
    const title = String(entry.title ?? "");
    if (entry.type === "char_info") {
      result.charInfo = entry.enabled !== false;
      continue;
    }
    if (entry.type === "user_info") {
      result.userInfo = entry.enabled !== false;
      continue;
    }
    if (isStructuralContent(content)) continue;
    if (!rule10 && (/<response_format>/i.test(content) || title.includes("状态更新提示词"))) {
      rule10 = content;
      continue;
    }
    if (!result.jailbreak && (title.includes("破限") || /^\s*\[SYSTEM/i.test(content))) {
      result.jailbreak = proposeJailbreakFix(content, { replacementLine: opts.replacementLine });
      result.found.jailbreak = true;
      continue;
    }
    if (!result.premise && (title.trim() === "前提" || /<task>/i.test(content))) {
      result.premise = proposePremiseFix(content, { replacementSentence: opts.replacementSentence });
      result.found.premise = true;
      continue;
    }
    if (!result.background && /^\s*<background_info>/i.test(content)) {
      const text = content.replace(/^\s*<background_info>\s*/i, "").replace(/<\/background_info>\s*$/i, "").trim();
      if (text) {
        const example = detectExampleMarks(text);
        result.background = { text, checked: !example, example };
        result.found.background = true;
      }
      continue;
    }
    const text = content.trim();
    const example = detectExampleMarks(text);
    result.extras.push({
      id: nextId(),
      zone: "extra",
      source: "entry",
      title: title || "",
      role: entry.role ?? null,
      text,
      original: text,
      checked: false,
      example,
      reason: REASON.userEntry,
      removed: [],
    });
  }

  if (rule10 != null) {
    result.found.rule10 = true;
    result.rule10Text = rule10;
    const { sections, schema } = splitRule10(rule10);
    const { fields: schemaFields, structural } = parseSchema(schema);
    const fieldIndex = buildFieldIndex(schemaFields);

    const pushCandidate = (c) => {
      const cand = { id: nextId(), removed: [], ...c };
      cand.root = cand.roots?.[0] ?? cand.root ?? null;
      const verdict = classifyConflict(cand, registry);
      if (verdict.conflict) {
        cand.zone = "conflict";
        cand.reason = verdict.reason;
        cand.checked = false;
        cand.example = detectExampleMarks(cand.text || cand.original);
        result.conflicts.push(cand);
        return;
      }
      cand.example = detectExampleMarks(cand.text);
      const bt = builtinTextFor(cand, registry, notes);
      if (bt != null) {
        cand.zone = "builtin";
        cand.builtinText = bt;
        cand.checked = false;
        result.builtin.push(cand);
      } else {
        cand.zone = "importable";
        cand.checked = !cand.example;
        result.importable.push(cand);
      }
    };

    // 顶格结构注释:一条冲突候选
    if (structural.length) {
      const text = structural.join("\n");
      pushCandidate({ source: "schema", roots: [], field: null, sub: null, text, original: text, presetConflict: REASON.structure });
    }
    // 字段说明:逐字段
    for (const f of schemaFields) {
      const raw = f.parts.join("\n").trim();
      if (!raw) continue;
      const original = cleanText(raw);
      const base = { source: "schema", roots: f.roots, field: f.field, sub: f.sub, original };
      // 先判字段本身,系统字段、角色档案整条冲突,不必再按句拆
      const pre = classifyConflict(base, registry);
      if (pre.conflict) {
        pushCandidate({ ...base, text: original });
        continue;
      }
      const { kept, removed } = stripConflictSentences(raw);
      const text = cleanText(kept);
      if (!text) {
        pushCandidate({ ...base, text: "", removed, presetConflict: removed[0]?.reason || REASON.format });
        continue;
      }
      pushCandidate({ ...base, text, removed });
    }
    // 各步骤
    for (const sec of sections) {
      const body = sec.lines.filter((l) => l.trim());
      if (!body.length) continue;
      if (sec.kind === "header" || sec.kind === "check") {
        const text = cleanText(body.join("\n"));
        pushCandidate({
          source: sec.kind,
          roots: [],
          field: null,
          sub: null,
          text,
          original: text,
          presetConflict: sec.kind === "header" ? REASON.header : REASON.check,
        });
        continue;
      }
      if (sec.kind === "analyze" || sec.kind === "format") {
        for (const item of splitItems(body)) {
          const text = cleanText(item);
          if (!text) continue;
          pushCandidate({
            source: sec.kind,
            roots: [],
            field: null,
            sub: null,
            text,
            original: text,
            presetConflict: sec.kind === "analyze" ? REASON.analyze : REASON.format,
          });
        }
        continue;
      }
      // rules / generic:逐条按句剔除冲突内容,再看指向哪个字段
      for (const item of splitItems(body, { splitBoldParagraphs: true })) {
        const original = cleanText(item);
        if (!original) continue;
        // 条目的加粗标题本身就是冲突主题(YAML 安全输出、时效标记之类)时整条归冲突,
        // 不再按句拆出残句
        const title = item.replace(/^\s*(?:\d+[.、)）]|[-*•])\s+/, "").match(/^\*\*([^*]+)\*\*/);
        const titleReasons = title ? conflictReasonsOf(title[1]) : [];
        if (titleReasons.length) {
          pushCandidate({
            source: "step3",
            roots: [],
            field: null,
            sub: null,
            text: "",
            original,
            presetConflict: titleReasons[0],
          });
          continue;
        }
        const { kept, removed } = stripConflictSentences(item);
        const text = cleanText(kept);
        if (!text) {
          pushCandidate({
            source: "step3",
            roots: [],
            field: null,
            sub: null,
            text: "",
            original,
            removed,
            presetConflict: removed[0]?.reason || REASON.format,
          });
          continue;
        }
        const target = detectTargets(kept, fieldIndex);
        if (target.kind === "none") {
          const example = detectExampleMarks(text);
          result.extras.push({
            id: nextId(),
            zone: "extra",
            source: "step3",
            title: "",
            role: null,
            text,
            original,
            checked: false,
            example,
            reason: REASON.rule10Fragment,
            removed,
          });
          continue;
        }
        pushCandidate({
          source: "step3",
          roots: target.roots,
          field: target.kind === "field" ? target.field : null,
          sub: target.kind === "field" ? target.sub : null,
          text,
          original,
          removed,
        });
      }
    }

    // 时效清单:与代码默认相同就不另存;豁免清单缺 衣柜、服饰tag 只作说明(A6 二(一)3)
    const { stamped, exempt } = parseStampLists(rule10);
    if (stamped && stamped.length) {
      const same =
        stamped.length === DEFAULT_STAMP_FIELDS.length &&
        stamped.every((f) => DEFAULT_STAMP_FIELDS.includes(f));
      const look = metaLookup(null);
      result.stampFields = same ? [] : stamped.filter((f) => !!look("女性角色", f) || !!look("男性角色", f));
    }
    if (exempt && !(exempt.includes("衣柜") && exempt.includes("服饰tag"))) {
      result.stampNote =
        "本卡的时效豁免清单没有列出 衣柜、服饰tag。这两个字段在 v7 下本来就不打时效标记,这一差异只作说明,不改变行为。";
    }
  }
  // 设计里的 flags.example 口径;example 字段保留给界面直接读
  for (const zone of [result.importable, result.builtin, result.conflicts, result.extras]) {
    for (const c of zone) c.flags = { example: c.example === true };
  }
  return result;
}

export function candidatePathLabel(c) {
  if (!c) return "";
  const roots = (c.roots && c.roots.length ? c.roots : c.root ? [c.root] : []).map((r) => `【${r}】`).join("");
  const path = c.field ? (c.sub ? `${c.field}.${c.sub}` : c.field) : "";
  return `${roots}${path}`;
}

// 按选择结果(extractFromPromptConfig 的结果,经向导修改 checked 与 text)生成 grudge_module_config。
// 全部子键整体写出;冲突区与带样例标记的条目一律不导出(界面已禁勾,这里再兜一次)。
export function buildModuleConfig(selection, { registryVersion } = {}) {
  const sel = selection || {};
  const nonEmpty = (s) => {
    const t = String(s ?? "").trim();
    return t ? t : null;
  };
  const jailbreak = sel.jailbreak ? nonEmpty(applyJailbreakFix(sel.jailbreak)) : null;
  const premise = sel.premise ? nonEmpty(applyPremiseFix(sel.premise)) : null;
  const background_note =
    sel.background && sel.background.checked && !detectExampleMarks(sel.background.text)
      ? nonEmpty(sel.background.text)
      : null;
  const field_notes = [];
  const extra_rules = [];
  const seen = new Set();
  for (const c of [...(sel.importable || []), ...(sel.builtin || [])]) {
    if (!c || !c.checked || c.zone === "conflict") continue;
    const text = String(c.text ?? "").trim();
    if (!text || detectExampleMarks(text)) continue;
    const roots = c.roots && c.roots.length ? c.roots : c.root ? [c.root] : [];
    if (c.field) {
      for (const root of roots) {
        const note = { root, field: c.field, sub: c.sub ?? null, text };
        const k = stableJson(note);
        if (seen.has(k)) continue;
        seen.add(k);
        field_notes.push(note);
      }
    } else if (roots.length) {
      // 区级说明没有字段名,按"【区名】说明"写成补充规则
      const head = roots.map((r) => `【${r}】`).join("");
      extra_rules.push({ title: head, content: `${head}${text}` });
    }
  }
  for (const c of sel.extras || []) {
    if (!c || !c.checked) continue;
    const text = String(c.text ?? "").trim();
    if (!text || detectExampleMarks(text)) continue;
    extra_rules.push({ title: String(c.title ?? ""), content: text });
  }
  const mode = sel.charaSheetMode === "model" || sel.charaSheetMode === "code" ? sel.charaSheetMode : null;
  return {
    v: 1,
    based_on: `registry@${registryVersion ?? sel.registryVersion ?? "unknown"}`,
    jailbreak,
    premise,
    background_note,
    char_info: sel.charInfo !== false,
    user_info: sel.userInfo !== false,
    chara_sheet_mode: mode,
    stamp_fields: Array.isArray(sel.stampFields) ? [...sel.stampFields] : [],
    field_notes,
    extra_rules,
  };
}

// 离线回放与向导默认口径:按默认勾选直接生成(D10 四 4)
export function buildDefaultModuleConfig(config, opts = {}) {
  return buildModuleConfig(extractFromPromptConfig(config, opts), opts);
}

// 卡上字段说明指向已不存在的路径(状态内核卡提示用)
export function findStaleFieldNotes(cardConfig, registry) {
  const notes = Array.isArray(cardConfig?.field_notes) ? cardConfig.field_notes : [];
  const look = metaLookup(registry);
  const stale = [];
  for (const n of notes) {
    if (!n || typeof n !== "object") continue;
    if (!n.root || !n.field || !look(n.root, n.field, n.sub || null)) {
      stale.push({ root: n.root ?? null, field: n.field ?? null, sub: n.sub ?? null });
    }
  }
  return stale;
}

// ---- 行级差异(LCS 按行)----
export function lineDiff(a, b, { maxCells = 4_000_000 } = {}) {
  const A = String(a ?? "").split(/\r?\n/);
  const B = String(b ?? "").split(/\r?\n/);
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const out = A.slice(0, pre).map((text) => ({ op: " ", text }));
  const n = a2.length;
  const m = b2.length;
  if (n * m > maxCells) {
    // 太大时不做 LCS:中段整体按删后增输出,结果仍正确只是不够细
    for (const text of a2) out.push({ op: "-", text });
    for (const text of b2) out.push({ op: "+", text });
  } else if (n || m) {
    // dp[i][j] = a2[i:] 与 b2[j:] 的 LCS 长度,正向回溯即得按原序的差异
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          a2[i] === b2[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) {
        out.push({ op: " ", text: a2[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        out.push({ op: "-", text: a2[i++] });
      } else {
        out.push({ op: "+", text: b2[j++] });
      }
    }
    while (i < n) out.push({ op: "-", text: a2[i++] });
    while (j < m) out.push({ op: "+", text: b2[j++] });
  }
  for (const text of A.slice(A.length - suf)) out.push({ op: " ", text });
  return out;
}

// ---- 备份与恢复 ----

// 本地时间戳 YYYYMMDD-HHMMSS(备份子键名,D8 四 3)
export function formatBackupTs(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// extensions:卡上 data.extensions(以服务器回读为准);管线键缺失时显式记 "v6"(评审 R3-F23)
export function buildBackupObject(extensions, { takenAt = new Date().toISOString(), extVersion = "1.5.0" } = {}) {
  const ext = isPlainObject(extensions) ? extensions : {};
  const keys = {};
  for (const k of BACKUP_KEYS) {
    if (Object.hasOwn(ext, k) && ext[k] !== undefined && ext[k] !== null) keys[k] = cloneJson(ext[k]);
  }
  keys.grudge_status_pipeline = ext.grudge_status_pipeline === "v7" ? "v7" : "v6";
  return { taken_at: takenAt, ext_version: extVersion, keys };
}

// grudge_v6_backup 的全部时间戳,新的在前
export function listBackups(backupRoot) {
  if (!isPlainObject(backupRoot)) return [];
  return Object.keys(backupRoot)
    .filter((ts) => isPlainObject(backupRoot[ts]))
    .sort()
    .reverse()
    .map((ts) => {
      const b = backupRoot[ts];
      return {
        ts,
        taken_at: b.taken_at ?? null,
        ext_version: b.ext_version ?? null,
        keyCount: isPlainObject(b.keys) ? Object.keys(b.keys).length : 0,
      };
    });
}

// 恢复计划:逐键对比备份值与卡上现值;管线键一定显式写回,旧备份缺它按 v6 处理并注明;
// 顺序为规则类键在前、管线键最后(与升级写入的顺序一致)
export function planRestore(backupEntry, currentExtensions) {
  const keys = isPlainObject(backupEntry?.keys) ? backupEntry.keys : null;
  if (!keys) return { ok: false, items: [] };
  const cur = isPlainObject(currentExtensions) ? currentExtensions : {};
  const names = Object.keys(keys).filter((k) => k !== "grudge_status_pipeline");
  names.sort((x, y) => {
    const ix = BACKUP_KEYS.indexOf(x);
    const iy = BACKUP_KEYS.indexOf(y);
    return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy) || (x < y ? -1 : x > y ? 1 : 0);
  });
  const items = names.map((key) => ({
    key,
    value: cloneJson(keys[key]),
    current: cloneJson(cur[key]),
    same: stableEqual(keys[key], cur[key]),
    note: null,
  }));
  const hasPipeline = keys.grudge_status_pipeline === "v6" || keys.grudge_status_pipeline === "v7";
  const pipeline = hasPipeline ? keys.grudge_status_pipeline : "v6";
  items.push({
    key: "grudge_status_pipeline",
    value: pipeline,
    current: cur.grudge_status_pipeline,
    same: cur.grudge_status_pipeline === pipeline,
    note: hasPipeline ? null : "这份备份没有记录管线,按 v6 处理",
  });
  return { ok: true, items };
}
