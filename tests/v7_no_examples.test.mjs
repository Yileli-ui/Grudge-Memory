// 写给模型的文字零样例自检(D3 九,D10 一 8)。
// 禁用串一律以 Unicode 转义书写,本文件与被测源文件里都不出现它们的字面。
// 范围:rule_texts.js 的全部导出(函数按全部取值组合展开)、契约两种拼接、retry_v7.js 的全部说明句、
// 指令包裹与模块初始化包裹拼接后的文本,以及用缺省文字组装出的状态与 GC 静态段。
// 卡上导入的破限与用户确认过的补充规则属于用户内容,不在断言范围内。
// 运行:在扩展目录下 node --test tests/v7_no_examples.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as T from "../scripts/v7/rule_texts.js";
import { assembleStatusMessages, assembleGcMessages } from "../scripts/v7/prompt_v7.js";
import {
  buildEffectiveRegistry,
  ATMOSPHERE_VALUES,
  PRESENCE_VALUES,
  DEBT_NATURE_VALUES,
  PLACE_TYPE_VALUES,
  PLACE_IMPORTANCE_VALUES,
} from "../scripts/v7/registry.js";

let retry = null;
try {
  retry = await import("../scripts/v7/retry_v7.js");
} catch {
  retry = null;
}

// ---- 禁用集合(全部 Unicode 转义) ----
const BANNED_SUBSTRINGS = ["\u4f8b\u5982", "\u6bd4\u5982", "\u793a\u4f8b", "\u4e3e\u4f8b"];
const BANNED_PATTERNS = [
  /\u5982[:\uff1a]/,
  /\u4f8b[:\uff1a]/,
  /e\.g\./i,
  /for\s+example/i,
  /such\s+as/i,
  /[\u2713\u2714\u2717\u2718\u274c\u2705]/,
  /[(\uff08][\u5982\u4f8b]/,
];
// 成对引号里只允许写法骨架
const QUOTE_WHITELIST = new Set([
  "\u8def\u5f84 = \u503c",
  "\u8def\u5f84 += \u503c",
  "\u8def\u5f84 -= \u503c",
  "DEL \u8def\u5f84",
  "\u8def\u5f84#\u7f16\u53f7",
  "\u8def\u5f84#\u7f16\u53f7.\u5b50\u5b57\u6bb5",
  "\u6982\u89c8 = \u503c",
]);
const QUOTE_PAIRS = [
  [/"([^"\n]*)"/g, false],
  [/\u201c([^\u201d\n]*)\u201d/g, false],
  [/\u2018([^\u2019\n]*)\u2019/g, false],
  // 直角引号在规则里只作为"用它把一段包住"的符号本身出现,里面不许有内容
  [/\u300c([^\u300d\n]*)\u300d/g, true],
];

function violations(text) {
  const out = [];
  const s = String(text);
  for (const b of BANNED_SUBSTRINGS) if (s.includes(b)) out.push(`banned:${b}`);
  for (const re of BANNED_PATTERNS) if (re.test(s)) out.push(`pattern:${re}`);
  for (const [re, emptyOnly] of QUOTE_PAIRS) {
    for (const m of s.matchAll(re)) {
      const inner = m[1];
      if (emptyOnly ? inner !== "" : !QUOTE_WHITELIST.has(inner)) out.push(`quote:${m[0]}`);
    }
  }
  return out;
}

// 封闭取值集只出现在字段定义句里:所在行以(可带中文序号的)字段名加冒号开头
const CLOSED_SETS = [
  ATMOSPHERE_VALUES.join("\u3001"),
  PRESENCE_VALUES.join("\u3001"),
  DEBT_NATURE_VALUES.join("\u3001"),
  PLACE_TYPE_VALUES.join("\u3001"),
  PLACE_IMPORTANCE_VALUES.join("\u3001"),
  "\u5b58\u7eed \u6216 \u8986\u706d",
];
const FIELD_DEF_LINE = /^(?:[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]+\u3001)?[^\s:\uff1a\u3002\uff1b;]{1,12}[:\uff1a]/;

function closedSetMisuse(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    for (const set of CLOSED_SETS) {
      if (line.includes(set) && !FIELD_DEF_LINE.test(line)) out.push(line.slice(0, 40));
    }
  }
  return out;
}

// ---- 取材 ----
function collectStrings(value, name, out) {
  if (typeof value === "string") out.push([name, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => collectStrings(v, `${name}[${i}]`, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) collectStrings(v, `${name}.${k}`, out);
  return out;
}

function subsets(list) {
  const out = [];
  for (let mask = 1; mask < 1 << list.length; mask++) out.push(list.filter((_, i) => mask & (1 << i)));
  return out;
}

const MODULES = ["\u5730\u70b9\u7c3f", "\u52bf\u529b\u7c3f", "\u8fd1\u671f\u76ee\u6807"];

function ruleTextCorpus() {
  const out = [];
  for (const [name, v] of Object.entries(T)) {
    if (typeof v === "function") continue;
    collectStrings(v, name, out);
  }
  for (const a of [false, true]) for (const b of [false, true]) out.push([`contractText(${a},${b})`, T.contractText(a, b)]);
  for (const s of subsets(MODULES)) out.push([`booksGeneral(${s.join("+")})`, T.booksGeneral(s)]);
  for (const m of MODULES.slice(0, 2)) out.push([`MODULE_INIT_WRAP(${m})`, T.MODULE_INIT_WRAP(m)]);
  out.push(["DIRECTIVE_WRAP+\u6307\u4ee4", T.DIRECTIVE_WRAP + "\n\u6307\u4ee4\u5360\u4f4d"]);
  for (const r of [1, 12, null]) out.push([`historyRoundLabel(${r})`, T.historyRoundLabel(r)]);
  return out;
}

function retryCorpus() {
  if (!retry) return [];
  const out = [];
  for (const anyModule of [false, true]) {
    for (const [code, text] of Object.entries(retry.retrySentencesV7({ anyModule }))) out.push([`retry.${code}(${anyModule})`, text]);
    for (const code of Object.keys(retry.V7_FAIL_CODES)) {
      const items = [{ code: "unknown_field", segs: ["\u4e16\u754c", "\u5360\u4f4d"] }, "bad_syntax"];
      out.push([`notice.${code}(${anyModule})`, retry.buildRetryNoticeV7({ code, items, anyModule })]);
    }
  }
  collectStrings(retry.V7_FAIL_CODES, "V7_FAIL_CODES", out);
  return out;
}

function assembledCorpus() {
  const out = [];
  for (const mods of [[], ...subsets(MODULES)]) {
    for (const briefActive of [false, true]) {
      for (const mode of ["model", "code"]) {
        const registry = buildEffectiveRegistry({ activeModules: mods, briefActive, cardConfig: { chara_sheet_mode: mode } });
        const tag = `${mods.join("+") || "none"}/${briefActive}/${mode}`;
        const s = assembleStatusMessages({ registry, stateText: "", calcText: "" }).segments;
        // 带世界书与【近两轮输出】时新增的说明句与轮次标题(世界书与历史正文用占位符)
        const sx = assembleStatusMessages({
          registry,
          stateText: "",
          calcText: "",
          worldInfoBefore: "占位",
          history: [{ round: 1, text: "占位" }, { round: 2, text: "占位" }],
        }).segments;
        out.push([`S2+世界书 ${tag}`, sx[1]], [`S3+历史 ${tag}`, sx[2]]);
        out.push([`S1 ${tag}`, s[0]], [`S2 ${tag}`, s[1]], [`S6 ${tag}`, s[5]]);
        const g = assembleGcMessages({ registry }).segments;
        out.push([`G1 ${tag}`, g[0]], [`G5 ${tag}`, g[4]]);
      }
    }
  }
  return out;
}

// ---- 断言 ----

test("检测器自身:能识别每一类违规写法", () => {
  assert.ok(violations("\u4f8b\u5982\u5360\u4f4d").length);
  assert.ok(violations("\u6bd4\u5982\u5360\u4f4d").length);
  assert.ok(violations("\u5360\u4f4d\u5982\uff1a\u5360\u4f4d").length);
  assert.ok(violations("\u5360\u4f4d\u4f8b:\u5360\u4f4d").length);
  assert.ok(violations("\u793a\u4f8b").length);
  assert.ok(violations("\u4e3e\u4f8b").length);
  assert.ok(violations("E\u002eG\u002e x").length);
  assert.ok(violations("For\u0020Example x").length);
  assert.ok(violations("such\u0020\u0020as x").length);
  for (const c of ["\u2713", "\u2714", "\u2717", "\u2718", "\u274c", "\u2705"]) assert.ok(violations(c).length, c);
  assert.ok(violations("\uff08\u5982\u5360\u4f4d\uff09").length);
  assert.ok(violations("(\u4f8b\u5360\u4f4d)").length);
  assert.ok(violations('\u5199"\u5360\u4f4d"').length);
  assert.ok(violations("\u5199\u201c\u5360\u4f4d\u201d").length);
  assert.ok(violations("\u5199\u300c\u5360\u4f4d\u300d").length);
  assert.deepEqual(violations('\u5199"\u8def\u5f84 = \u503c"\u4e0e\u300c\u300d'), []);
  assert.ok(closedSetMisuse("\u5360\u4f4d\u53e5\u5b50\u91cc\u5199 " + CLOSED_SETS[0]).length);
  assert.deepEqual(closedSetMisuse("\u5b57\u6bb5:\u5c01\u95ed\u53d6\u503c " + CLOSED_SETS[0]), []);
});

test("rule_texts.js 全部导出与函数展开:无禁用引导词、对错符号、括号样例,引号内只有写法骨架", () => {
  const corpus = ruleTextCorpus();
  assert.ok(corpus.length > 40);
  for (const [name, text] of corpus) {
    assert.deepEqual(violations(text), [], name);
    assert.deepEqual(closedSetMisuse(text), [], name);
  }
});

test("契约两种拼接结果与指令、模块初始化包裹", () => {
  for (const text of [T.contractText(false), T.contractText(true), T.contractText(true, true)]) {
    assert.deepEqual(violations(text), []);
  }
  const quoted = [...T.contractText(true).matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(quoted, ["\u8def\u5f84 = \u503c", "\u8def\u5f84 += \u503c", "\u8def\u5f84 -= \u503c", "DEL \u8def\u5f84", "\u8def\u5f84#\u7f16\u53f7", "\u8def\u5f84#\u7f16\u53f7.\u5b50\u5b57\u6bb5"]);
});

test("retry_v7.js 的全部说明句与重试说明", { skip: !retry && "retry_v7.js \u672a\u80fd\u52a0\u8f7d" }, () => {
  const corpus = retryCorpus();
  assert.ok(corpus.length >= 12);
  for (const [name, text] of corpus) {
    assert.deepEqual(violations(text), [], name);
    assert.deepEqual(closedSetMisuse(text), [], name);
  }
});

test("用缺省文字组装出的状态请求与 GC 请求静态段", () => {
  const corpus = assembledCorpus();
  for (const [name, text] of corpus) {
    assert.deepEqual(violations(text), [], name);
    assert.deepEqual(closedSetMisuse(text), [], name);
  }
});
