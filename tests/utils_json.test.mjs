// 副模型 JSON 回复的提取、宽容修复与总结解析(10/22,对照上游 PR#1 的病例加记恶自己补的)。
// 夹具一律用占位文字。运行:在扩展目录下 node --test tests/utils_json.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt } from "./harness/fake_st.mjs";

await installFakeSt({ loadLibs: false, captureConsole: true, chatId: "CHAT_J", pipeline: "v7" });
const { extractJsonResult, looksLikeJsonResponse, quoteCloses } = await import("../scripts/utils.js");
const { parseSummaryResponse } = await import("../scripts/summary_parse.js");

const Q = '"';
const wrap = (t) => "```json\n" + t + "\n```";
const tags = { vibe: "Angst", special: [], important: true };
const body = (s) => JSON.stringify({ summaries: [{ summary: s, tags }] });
const rawQuotes = (s) => s.replaceAll('\\"', Q);
const plain = (v) => JSON.parse(JSON.stringify(v));
const parse = (raw, opts = {}) => parseSummaryResponse(raw, { outputRegex: [], ...opts });
const first = (raw) => parse(raw).summaryBatch[0].content;
const JSON_ERR = /JSON|总结/;

test("引号闭合判定:逗号冒号之后接 JSON 记号才算闭合;}、] 与文末算闭合;换行后接引号算闭合", () => {
  assert.equal(quoteCloses('x", "y"', 2), true);
  assert.equal(quoteCloses('x",1', 2), true);
  assert.equal(quoteCloses('x", {', 2), true);
  assert.equal(quoteCloses('x",}', 2), true);
  assert.equal(quoteCloses('x": "y"', 2), true);
  assert.equal(quoteCloses('x"：{', 2), true);
  assert.equal(quoteCloses('x"}', 2), true);
  assert.equal(quoteCloses('x" ]', 2), true);
  assert.equal(quoteCloses('x"', 2), true);
  assert.equal(quoteCloses('x", // 注', 2), true);
  assert.equal(quoteCloses('x"\n  "y"', 2), true);
  assert.equal(quoteCloses('x"，随后', 2), false);
  assert.equal(quoteCloses('x", 随后', 2), false);
  assert.equal(quoteCloses('x"：好', 2), false);
  assert.equal(quoteCloses('x"。', 2), false);
  assert.equal(quoteCloses('x"随后', 2), false);
  assert.equal(quoteCloses('x" "y"', 2), false);
});

test("总结:值内未转义引号后接全角逗号、全角句号、半角逗号加中文,整句原样保住", () => {
  const texts = [
    "她收到一条留言：\"吃饭了吗？\"随后关闭了通讯器。",
    "城市发生\"静默\"，值班员听到：\"请保持联络。\"随后记录了结果。",
    "所谓\"静默\"，随后记录。",
    "她只说了\"好\"。",
    "城市发生\"静默\", 值班员记录了结果。",
    "她说：\"打开 {系统} 和 [日志]\"。",
  ];
  for (const t of texts) {
    assert.equal(first(wrap(rawQuotes(body(t)))), t, t);
    assert.equal(first(rawQuotes(body(t))), t, t);
  }
  assert.equal(first(wrap(body(texts[0]))), texts[0], "本来就合法的原样");
});

test("总结:围栏里的整段坏 JSON、没有任何完整子对象的截断,一律报错,不把原文当纯文本存", () => {
  for (const raw of [
    wrap("{\"summaries\":[{\"summary\":\"很长的一段被截断了"),
    "{\"summaries\":[{\"summary\":\"很长的一段被截断了",
    "[{\"summary\":\"第一段\",\"tags\":{\"vibe\":\"Angst\"}},{\"summary\":\"第二",
    "{\"summaries\":[{\"summary\":\"第一段\",\"tags\":{\"vibe\":\"Angst\"}}, {\"summary\":\"第二",
    "{\"dict_updates\":[{\"index\":\"T\",\"trigger\":\"AI\"}],\"summaries\":[",
  ]) {
    assert.throws(() => parse(raw), (e) => JSON_ERR.test(e.message) && e.message.includes("API返回片段") && e.message.includes("原文长度") && e.message.includes("末尾"), raw);
  }
});

test("总结:外层截断但前几条完整时不再只存前几条;数组里一项缺 summary 整批拒收;只有 tags 的对象报结构错", () => {
  assert.throws(() => parse("[{\"summary\":\"完整\"},{\"summary\":\"第二"), JSON_ERR);
  assert.throws(() => parse("{\"summaries\":[{\"summary\":\"完整\"},{\"tags\":{\"vibe\":\"Angst\"}}]}"), /总结.*(字段|结构)/);
  assert.throws(() => parse("{\"vibe\":\"Angst\"}"), /总结.*(字段|结构)/);
  assert.throws(() => parse("{\"summaries\":[{\"summary\":42}]}"), /总结.*(字段|结构)/);
  assert.throws(() => parse("{\"dict_updates\":[{\"index\":\"T\",\"trigger\":\"AI\"}]}"), /总结.*条目/);
});

test("总结:顶层数组、summaries/summary/data 包装、单对象、tags 为 null、标签对象展开", () => {
  assert.equal(first("[{\"summary\":\"故事\"}]"), "故事");
  assert.equal(first("{\"summaries\":[{\"summary\":\"故事\"}]}"), "故事");
  assert.equal(first("{\"summary\":[{\"content\":\"故事\"}]}"), "故事");
  assert.equal(first("{\"data\":[{\"content\":\"故事\"}]}"), "故事");
  assert.equal(first("{\"summary\":\"故事\",\"tags\":[\"A\"]}"), "故事");
  assert.equal(first("{\"summaries\":[{\"summary\":\"故事\",\"tags\":null}]}"), "故事");
  const r = parse(body("故事"));
  assert.deepEqual(r.summaryBatch[0].tags, ["Angst", "Important"]);
  assert.deepEqual(r.dictUpdates, []);
});

test("总结:纯文本回复仍按一条收(含不配对的括号、开头像标签的);经 output_regex 清洗;清洗后为空报错", () => {
  assert.equal(first("第一天：她醒了。"), "第一天：她醒了。");
  const t = "她在便签上写下 [待定，门牌是 {北门}。";
  assert.equal(first(t), t);
  assert.equal(first("[第一天] 她醒了"), "[第一天] 她醒了");
  const cleaned = parse("前缀 正文", { applyRegex: (s) => s.replace("前缀 ", ""), outputRegex: [{ a: 1 }] });
  assert.equal(cleaned.summaryBatch[0].content, "正文");
  assert.throws(() => parse("全部被洗掉", { applyRegex: () => "", outputRegex: [{ a: 1 }] }), /空内容/);
});

test("总结:词典行从同一份解析结果取,值内引号修好不丢 index;名字里的括号原样;整段坏了没有词典行", () => {
  const r = parse(wrap("{\"summaries\":[{\"summary\":\"故事\"}],\"dict_updates\":[{\"index\":\"代号\"A\"\",\"trigger\":\"系统\"}]}"));
  assert.deepEqual(plain(r.dictUpdates), [{ index: "代号\"A\"", trigger: "系统" }]);
  const r2 = parse(JSON.stringify({ summaries: [{ summary: "故事" }], dict_updates: [{ index: "站点[北区] {A}", trigger: "" }] }));
  assert.deepEqual(plain(r2.dictUpdates), [{ index: "站点[北区] {A}", trigger: "" }]);
  assert.throws(() => parse("{\"dict_updates\":[{\"index\":\"T\",\"trigger\":\"AI\"}],\"summaries\":["), JSON_ERR);
});

test("总结:前置思考块剥掉;正文里字面的 thinking 标签是内容;真转义的反斜杠与引号原样;字面换行与路径反斜杠可修", () => {
  const t = "记录中的原文是 <thinking>不要删除这段</thinking>。";
  for (const raw of [body(t), wrap(body(t)), "<think>先整理</think>\n" + wrap(body(t))]) assert.equal(first(raw), t);
  const p = "路径 C:\\ship\\logs，她说：\"别走\"。";
  assert.equal(first(body(p)), p);
  assert.equal(first("{\"summaries\":[{\"summary\":\"第一行\n第二行\"}]}"), "第一行\n第二行");
  assert.equal(first("{\"summaries\":[{\"summary\":\"路径 C:\\ship\\logs\"}]}"), "路径 C:\\ship\\logs");
});

test("提取:状态/图谱/心流共用——值内引号修复后整个对象保留;截断、缺值、缺逗号都返回 null,不退到内层子对象", () => {
  assert.deepEqual(plain(extractJsonResult("{\"updates\":{\"note\":\"她说：\"别走\"。\",\"nested\":{\"hp\":10}}}")), [{ updates: { note: "她说：\"别走\"。", nested: { hp: 10 } } }]);
  assert.equal(extractJsonResult("{\"updates\":{\"hp\":10}"), null);
  assert.equal(extractJsonResult("{\"updates\":{\"hp\":}}"), null);
  assert.equal(extractJsonResult("{\"updates\":{\"hp\":10 \"mp\":20}}"), null);
  assert.equal(extractJsonResult(wrap("{\"summaries\":[{\"summary\":\"未闭合")), null);
  assert.equal(extractJsonResult("{\"a\":[1,2}"), null, "括号类型错配");
  assert.equal(extractJsonResult(""), null);
  assert.equal(extractJsonResult(null), null);
});

test("提取:正文里的 [status] 整段跳过;前置思考块里的草稿对象不算;围栏坏了不再往正文里捡子对象", () => {
  assert.deepEqual(plain(extractJsonResult("I check [status]... {\"updates\":{\"hp\":10}} End")), [{ updates: { hp: 10 } }]);
  assert.deepEqual(plain(extractJsonResult("<thinking>草稿 {\"updates\":{\"hp\":1}}，注意未闭合符号 [</thinking>\n{\"updates\":{\"hp\":10}}")), [{ updates: { hp: 10 } }]);
  assert.equal(extractJsonResult(wrap("{\"summaries\":[{\"summary\":\"坏\"\"\"},{\"tags\":{\"vibe\":\"Angst\"}}]} 坏") + "\n{\"vibe\":\"Angst\"}"), null, "围栏里坏了就到此为止");
  assert.deepEqual(plain(extractJsonResult("说明\n```json\n{\"a\":1}\n```\n尾注")), [{ a: 1 }]);
  assert.deepEqual(plain(extractJsonResult("```\n不是 JSON\n```\n{\"a\":2}")), [{ a: 2 }], "围栏里不是 JSON 时照旧扫正文");
});

test("提取:7 月那套修复不退步——尾逗号(半角全角)、全角结构标点、// 与 /* */ 注释、字符串内裸换行与制表符", () => {
  assert.deepEqual(plain(extractJsonResult("{\"a\":1,}")), [{ a: 1 }]);
  assert.deepEqual(plain(extractJsonResult("{\"a\":[1,2,],}")), [{ a: [1, 2] }]);
  assert.deepEqual(plain(extractJsonResult("{\"a\":1，}")), [{ a: 1 }]);
  assert.deepEqual(plain(extractJsonResult("{\"summaries\"：[{\"summary\"：\"故事\"}]}")), [{ summaries: [{ summary: "故事" }] }]);
  assert.deepEqual(plain(extractJsonResult("{\"a\"：1，\"b\"：2}")), [{ a: 1, b: 2 }]);
  assert.deepEqual(plain(extractJsonResult("{\n  \"summaries\": [ // 本轮两条\n    {\"summary\": \"故事\"}\n  ]\n}")), [{ summaries: [{ summary: "故事" }] }]);
  assert.deepEqual(plain(extractJsonResult("{/* 注 */\"a\":1}")), [{ a: 1 }]);
  assert.deepEqual(plain(extractJsonResult("{\"a\":\"x\ny\tz\"}")), [{ a: "x\ny\tz" }]);
  assert.deepEqual(plain(extractJsonResult("{\"a\":\"x\"}\n{\"b\":2}")), [{ a: "x" }], "两段 JSON 取第一段");
});

test("像不像 JSON:围栏与前置思考块都看穿;开头像标签的纯文本不算", () => {
  assert.equal(looksLikeJsonResponse("{\"a\":1}"), true);
  assert.equal(looksLikeJsonResponse("[{\"summary\":\"x\"}]"), true);
  assert.equal(looksLikeJsonResponse(wrap("{\"a\":")), true);
  assert.equal(looksLikeJsonResponse("<think>草稿</think>\n[{\"a\":1"), true);
  assert.equal(looksLikeJsonResponse("[第一天] 她醒了"), false);
  assert.equal(looksLikeJsonResponse("她在便签上写下 [待定，门牌是 {北门}。"), false);
  assert.equal(looksLikeJsonResponse("```\n不是 JSON\n```"), false);
  assert.equal(looksLikeJsonResponse(""), false);
});
