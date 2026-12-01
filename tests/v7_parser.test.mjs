// v7 变更行解析器单测(D10 一 2)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_parser.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { parseOpsText, PARSE_CODES, PARSE_FAIL_CODES, locateOpsLines } from "../scripts/v7/ops_parser.js";
import { CORE_ROOTS, ROOT_ALIASES } from "../scripts/status_roots.js";

const KNOWN = [...CORE_ROOTS, ...Object.keys(ROOT_ALIASES), "地点簿", "概览"];
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const parse = (text, opts = {}) => parseOpsText(text, { knownRoots: KNOWN, ...opts });
const brief = (ops) => ops.map((o) => [o.kind, o.segs.join("|"), o.value]);

// 守门会对剥掉的键打 console.warn,测试里静音
function quiet(fn) {
  const { warn, log } = console;
  console.warn = () => {};
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
    console.log = log;
  }
}

test("单块:四种写法、行号、原文与来源", () => {
  const r = parse(block("世界.天气 = 值一", "_user.持有金钱 += 5", "_user.持有金钱 -= 2", "DEL 世界.媒体焦点"));
  assert.equal(r.ok, true);
  assert.equal(r.failCode, null);
  assert.equal(r.mode, "block");
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["add", "_user|持有金钱", "5"],
    ["sub", "_user|持有金钱", "2"],
    ["del", "世界|媒体焦点", null],
  ]);
  assert.deepEqual(
    r.ops.map((o) => o.line),
    [1, 2, 3, 4],
  );
  assert.equal(r.ops[0].raw, "世界.天气 = 值一");
  assert.ok(r.ops.every((o) => o.source === "模型" && o.item === null));
  assert.deepEqual(r.stats, { opLines: 4, valid: 4, invalid: 0, overLimit: 0 });
  assert.deepEqual(r.truncated, { tailDropped: false, unclosed: false });
});

test("多个完整块取最后一个;块外文字不读", () => {
  const text = ["说明文字占位", block("世界.天气 = 值一"), "中间文字占位", block("世界.天气 = 值二"), "尾部文字占位"].join("\n");
  const r = parse(text);
  assert.deepEqual(brief(r.ops), [["set", "世界|天气", "值二"]]);
  // 开标签连出两个、只有一个闭标签:配给最近的开标签
  const r2 = parse(["<grudge_ops>", "世界.天气 = 值一", "<grudge_ops>", "世界.天气 = 值二", "</grudge_ops>"].join("\n"));
  assert.deepEqual(brief(r2.ops), [["set", "世界|天气", "值二"]]);
});

test("开标签同行的内容算第一行,闭标签同行的内容算最后一行", () => {
  const r = parse("<grudge_ops>世界.天气 = 值一\n世界.时间 = 值二\n世界.当前地点 = 值三</grudge_ops>");
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["set", "世界|时间", "值二"],
    ["set", "世界|当前地点", "值三"],
  ]);
  const one = parse("<grudge_ops> 世界.天气 = 值一 </grudge_ops>");
  assert.deepEqual(brief(one.ops), [["set", "世界|天气", "值一"]]);
});

test("缺闭合:stop 全收,length 丢末行", () => {
  const text = ["<grudge_ops>", "世界.天气 = 值一", "世界.时间 = 值二", "世界.当前地点 = 值"].join("\n");
  const stop = parse(text, { finishReason: "stop" });
  assert.equal(stop.ok, true);
  assert.equal(stop.ops.length, 3);
  assert.deepEqual(stop.truncated, { tailDropped: false, unclosed: true });
  const len = parse(text + "\n", { finishReason: "length" });
  assert.equal(len.ok, true);
  assert.deepEqual(brief(len.ops), [
    ["set", "世界|天气", "值一"],
    ["set", "世界|时间", "值二"],
  ]);
  assert.deepEqual(len.truncated, { tailDropped: true, unclosed: true });
});

test("全角等号与全角加号、减号;双等号容忍", () => {
  const r = parse(block("世界.天气 ＝ 值一", "_user.持有金钱 ＋＝ 3", "_user.持有金钱 －= 1", "_user.持有金钱 −= 1", "世界.时间 == 值二"));
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["add", "_user|持有金钱", "3"],
    ["sub", "_user|持有金钱", "1"],
    ["sub", "_user|持有金钱", "1"],
    ["set", "世界|时间", "值二"],
  ]);
});

test("运算符取第一个不在「」里的等号", () => {
  const r = parse(block("女性角色.「甲=乙」.基本设定 = 值=一", "世界.「甲.乙」 += 值二"));
  assert.deepEqual(brief(r.ops), [
    ["set", "女性角色|甲=乙|基本设定", "值=一"],
    ["add", "世界|甲.乙", "值二"],
  ]);
});

test("DEL 与 删除 与大小写;冒号写法", () => {
  const r = parse(block("DEL 世界.天气", "del 世界.时间", "Del: 世界.当前地点", "删除 世界.媒体焦点", "删除:世界.社会事件", "删除： 世界.百科"));
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.ops.map((o) => [o.kind, o.segs[1]]),
    [
      ["del", "天气"],
      ["del", "时间"],
      ["del", "当前地点"],
      ["del", "媒体焦点"],
      ["del", "社会事件"],
      ["del", "百科"],
    ],
  );
  assert.ok(r.ops.every((o) => o.value === null));
});

test("覆盖写 null 转删除并带标记", () => {
  const r = parse(block("世界.天气 = null", "世界.时间 = NULL", "世界.当前地点 = 值null"));
  assert.deepEqual(
    r.ops.map((o) => [o.kind, o.value, !!o.flags.nullAsDel]),
    [
      ["del", null, true],
      ["del", null, true],
      ["set", "值null", false],
    ],
  );
});

test("成对引号去一层,「」保留;〔锁〕〔系统〕等标记剥净", () => {
  const r = parse(
    block(
      '世界.天气 = "值一"',
      "世界.时间 = '值二'",
      "世界.当前地点 = “值三”",
      "世界.媒体焦点 = 「值四」",
      "世界.社会事件 = 值五 〔锁〕",
      "世界.力量动态 = 〔系统〕值六〔只读〕 〔此处〕",
      '世界.百科 = "值七" 〔锁〕',
    ),
  );
  assert.deepEqual(
    r.ops.map((o) => o.value),
    ["值一", "值二", "值三", "「值四」", "值五", "值六", "值七"],
  );
});

test("值尾的方括号时刻在解析层原样保留", () => {
  const r = parse(block("女性角色.甲.身体状态 = 值一[2000/01/01 00:00]", "世界.百科 = 值二 [2000/01/01 00:00]"));
  assert.deepEqual(
    r.ops.map((o) => o.value),
    ["值一[2000/01/01 00:00]", "值二 [2000/01/01 00:00]"],
  );
});

test("行首列表符号与序号各去一次", () => {
  const r = parse(
    block(
      "- 世界.天气 = 值一",
      "* 世界.时间 = 值二",
      "• 世界.当前地点 = 值三",
      "1. 世界.媒体焦点 = 值四",
      "2、世界.社会事件 = 值五",
      "3) 世界.力量动态 = 值六",
      "（4）世界.百科 = 值七",
      "- - 世界.天气 = 值八",
    ),
  );
  assert.deepEqual(
    r.ops.slice(0, 7).map((o) => o.segs.join("|")),
    ["世界|天气", "世界|时间", "世界|当前地点", "世界|媒体焦点", "世界|社会事件", "世界|力量动态", "世界|百科"],
  );
  // 只去一次:第二个短横留在路径首段里(区名是否认得由引擎判定)
  assert.deepEqual(r.ops[7].segs, ["- 世界", "天气"]);
  assert.equal(r.invalid.length, 0);
});

test("围栏、标题、分隔线、注释行忽略且不计数;空行跳过", () => {
  const r = parse(block("```", "## 标题占位", "世界.天气 = 值一", "", "---", "// 注释占位", "* * *", "```"));
  assert.equal(r.ok, true);
  assert.equal(r.ops.length, 1);
  assert.equal(r.ignored, 6);
  assert.equal(r.stats.opLines, 1);
});

test("超过 maxLines 的行不再解析,只记一条 over_limit 且不计入整次失败", () => {
  const lines = [];
  for (let i = 0; i < 403; i++) lines.push(`世界.天气 = 值${i}`);
  const r = parse(block(...lines));
  assert.equal(r.ok, true);
  assert.equal(r.ops.length, 400);
  assert.equal(r.stats.opLines, 400);
  assert.equal(r.stats.overLimit, 3);
  assert.deepEqual(
    r.invalid.map((x) => x.code),
    ["over_limit"],
  );
  assert.equal(r.stats.invalid, 0);
  const small = parse(block("世界.天气 = 值一", "世界.时间 = 值二", "世界.当前地点 = 值三"), { maxLines: 2 });
  assert.equal(small.ops.length, 2);
  assert.equal(small.stats.overLimit, 1);
});

test("超长值截断并记 too_long;按字符截断", () => {
  const r = parse(block("世界.百科 = " + "占".repeat(30), "世界.天气 = 值一"), { maxValueLen: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.ops[0].value, "占".repeat(10));
  assert.deepEqual(r.notes, [{ line: 1, code: "too_long" }]);
  assert.equal(r.ops[1].value, "值一");
});

test("列表项编号挂在路径上", () => {
  const r = parse(block("世界.环境设定#2 = 值一", "DEL 世界.规则设定#1", "女性角色.甲.债务#3.方向 = 值二"));
  assert.deepEqual(
    r.ops.map((o) => o.item),
    [
      { atSeg: 1, n: 2 },
      { atSeg: 1, n: 1 },
      { atSeg: 2, n: 3 },
    ],
  );
  assert.deepEqual(r.ops[2].segs, ["女性角色", "甲", "债务", "方向"]);
});

test("概览行摘出不进 ops;只含概览的块合法;覆盖与追加都按覆盖,最后一次为准", () => {
  const r = parse(block("世界.天气 = 值一", "概览 = 概览一", "概览 += 概览二"));
  assert.equal(r.ok, true);
  assert.equal(r.ops.length, 1);
  assert.deepEqual(r.brief, { text: "概览二", truncated: false });
  const only = parse(block("概览 = 概览一"));
  assert.equal(only.ok, true);
  assert.deepEqual(only.ops, []);
  assert.deepEqual(only.brief, { text: "概览一", truncated: false });
  assert.equal(only.stats.valid, 1);
  // 超过 40 字截断;全角与空白不影响识别;DEL 忽略
  const long = parse(block(" 概 览 = " + "占".repeat(45), "DEL 概览"));
  assert.deepEqual(long.brief, { text: "占".repeat(40), truncated: true });
  assert.equal(long.ops.length, 0);
});

test("松散模式:没有开标签时只收已知区名(含别名)开头的行,其余静默忽略", () => {
  const text = [
    "说明文字占位",
    "世界.天气 = 值一",
    "world.时间 = 值二",
    "某区.字段 = 值三",
    "- 女性角色.甲.基本设定 = 值四",
    "概览 = 概览一",
    "乙丙 = 值五",
    "</grudge_ops>",
  ].join("\n");
  const r = parse(text);
  assert.equal(r.ok, true);
  assert.equal(r.mode, "loose");
  // 根名按别名归一,原文仍留在 raw 里
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["set", "世界|时间", "值二"],
    ["set", "女性角色|甲|基本设定", "值四"],
  ]);
  assert.equal(r.ops[1].raw, "world.时间 = 值二");
  assert.deepEqual(r.brief, { text: "概览一", truncated: false });
  assert.equal(r.invalid.length, 0);
  // 未传 knownRoots 时只认核心根、别名与概览,模块根不收
  const r2 = parseOpsText("地点簿.甲.描述 = 值一\n世界.天气 = 值二");
  assert.deepEqual(brief(r2.ops), [["set", "世界|天气", "值二"]]);
});

test("松散模式遇 length:末行若是收到的行则丢掉", () => {
  const r = parse("世界.天气 = 值一\n世界.时间 = 值", { finishReason: "length" });
  assert.equal(r.mode, "loose");
  assert.deepEqual(brief(r.ops), [["set", "世界|天气", "值一"]]);
  assert.equal(r.truncated.tailDropped, true);
});

test("JSON 兼容路:通过时展平为变更行,来源 模型,行号 0", () => {
  const text = JSON.stringify({ 世界: { 天气: "值一" }, 女性角色: { 甲: null } });
  const r = quiet(() => parse(text));
  assert.equal(r.ok, true);
  assert.equal(r.mode, "json");
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["del", "女性角色|甲", null],
  ]);
  assert.ok(r.ops.every((o) => o.line === 0 && o.source === "模型" && o.raw.startsWith("json:")));
  assert.equal(r.jsonGuard.ok, true);
  assert.equal(r.stats.valid, 2);
  // 系统子字段不生成变更行,只进 notes
  const sys = quiet(() => parse(JSON.stringify({ 女性角色: { 甲: { 在场追踪: { 状态: "离场", 离场时长: "占位" } } } })));
  assert.deepEqual(brief(sys.ops), [["set", "女性角色|甲|在场追踪|状态", "离场"]]);
  assert.deepEqual(
    sys.notes.map((n) => n.code),
    ["system_sub_ignored"],
  );
});

test("JSON 兼容路:空更新是合法的无变化;失败记 no_block 并带回守门结果", () => {
  const empty = quiet(() => parse("{}"));
  assert.equal(empty.ok, true);
  assert.equal(empty.mode, "json");
  assert.deepEqual(empty.ops, []);
  const bad = quiet(() => parse("说明文字占位,没有任何变更"));
  assert.equal(bad.ok, false);
  assert.equal(bad.failCode, "no_block");
  assert.equal(bad.jsonGuard.ok, false);
  assert.equal(typeof bad.jsonGuard.code, "string");
  // 未启用的模块根被守门剥掉
  const mod = quiet(() => parse(JSON.stringify({ 势力簿: { 甲: { 描述: "值一" } } })));
  assert.equal(mod.ok, false);
  assert.equal(mod.jsonGuard.code, "unknown_roots");
  // knownRoots 含已启用模块根时放行
  const on = quiet(() => parseOpsText(JSON.stringify({ 势力簿: { 甲: { 描述: "值一" } } }), { knownRoots: [...KNOWN, "势力簿"] }));
  assert.equal(on.ok, true);
  assert.deepEqual(brief(on.ops), [["set", "势力簿|甲|描述", "值一"]]);
});

test("JSON 兼容路:顶层 概览 键在守门之前摘出,只有概览时也合法", () => {
  const r = quiet(() => parse(JSON.stringify({ 世界: { 天气: "值一" }, 概览: "概览一" })));
  assert.equal(r.ok, true);
  assert.equal(r.mode, "json");
  assert.deepEqual(brief(r.ops), [["set", "世界|天气", "值一"]]);
  assert.deepEqual(r.brief, { text: "概览一", truncated: false });
  assert.equal(r.stats.valid, 2);
  const only = quiet(() => parse(JSON.stringify({ 概览: "占".repeat(45) })));
  assert.equal(only.ok, true);
  assert.deepEqual(only.ops, []);
  assert.deepEqual(only.brief, { text: "占".repeat(40), truncated: true });
});

test("JSON 兼容路:段名含不成对「」的展平结果记 bad_path 无效行,不进 ops;全部如此时整次失败", () => {
  // 三种不成对写法:只有开引号(段中、段首)、只有闭引号
  const bad = ["甲「乙", "「甲", "甲」乙"];
  const r = quiet(() =>
    parse(JSON.stringify({ 世界: { 天气: "值一" }, 女性角色: { [bad[0]]: { 穿着: "值二" }, 乙: { 穿着: "值三" } } })),
  );
  assert.equal(r.ok, true);
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["set", "女性角色|乙|穿着", "值三"],
  ]);
  assert.deepEqual(
    r.invalid.map((x) => [x.line, x.code, x.path]),
    [[0, "bad_path", `女性角色.「${bad[0]}」`]],
  );
  assert.ok(r.ops.every((o) => !o.flags.invalid));
  assert.deepEqual(r.stats, { opLines: 3, valid: 2, invalid: 1, overLimit: 0 });

  const all = quiet(() => parse(JSON.stringify({ 女性角色: Object.fromEntries(bad.map((b) => [b, { 穿着: "值一" }])) })));
  assert.equal(all.ok, false);
  assert.equal(all.failCode, "all_invalid");
  assert.deepEqual(
    all.invalid.map((x) => x.code),
    ["bad_path", "bad_path", "bad_path"],
  );
  // 多数无效:3 条坏名对 1 条正常
  const most = quiet(() =>
    parse(JSON.stringify({ 世界: { 天气: "值一" }, 女性角色: Object.fromEntries(bad.map((b) => [b, null])) })),
  );
  assert.equal(most.ok, false);
  assert.equal(most.failCode, "invalid_majority");
  // 有概览时概览算有效行
  const withBrief = quiet(() => parse(JSON.stringify({ 女性角色: { [bad[1]]: null }, 概览: "概览一" })));
  assert.equal(withBrief.ok, true);
  assert.deepEqual(withBrief.ops, []);
  assert.equal(withBrief.invalid.length, 1);
  // length 截断时失败码改记 truncated
  const cut = quiet(() => parse(JSON.stringify({ 女性角色: { [bad[2]]: null } }), { finishReason: "length" }));
  assert.equal(cut.failCode, "truncated");
});

test("块内与松散模式:段里有不成对「」的行记 bad_path,不进 ops;成对的照常", () => {
  // 引号外多出的」、段中只有开引号、DEL 写法;旧数据名 甲」乙 经 quoteSeg 显示后照抄回来读成 甲乙」,同样拒收
  const r = parse(
    block(
      "女性角色.甲」乙.基本设定 = 值一",
      "DEL 女性角色.甲」乙",
      "世界.天」气 = 值二",
      "女性角色.「甲」乙」.基本设定 = 值三",
      "女性角色.「甲「乙」丙」.基本设定 = 值四",
      "世界.天气 = 值五",
      "世界.媒体焦点 = 值六",
      "世界.社会事件 = 值七",
      "世界.力量动态 = 值八",
      "世界.当前地点 = 值九",
    ),
  );
  // 4 条无效对 10 行,不到多数
  assert.equal(r.ok, true);
  assert.deepEqual(brief(r.ops).slice(0, 2), [
    ["set", "女性角色|甲「乙」丙|基本设定", "值四"],
    ["set", "世界|天气", "值五"],
  ]);
  assert.equal(r.ops.length, 6);
  assert.deepEqual(
    r.invalid.map((x) => [x.line, x.code]),
    [
      [1, "bad_path"],
      [2, "bad_path"],
      [3, "bad_path"],
      [4, "bad_path"],
    ],
  );
  // 松散模式同一口径
  const loose = parse(["女性角色.甲」乙.基本设定 = 值一", "世界.天气 = 值二"].join("\n"));
  assert.equal(loose.mode, "loose");
  assert.deepEqual(brief(loose.ops), [["set", "世界|天气", "值二"]]);
  assert.deepEqual(
    loose.invalid.map((x) => x.code),
    ["bad_path"],
  );
});

test("行级无效码:缺少运算符、值为空、路径不合法、多重编号、编号不存在、写法不符", () => {
  const r = parse(
    block(
      "世界.天气 = 值一",
      "世界.天气",
      "世界.时间 =",
      "世界.当前地点 = 〔锁〕",
      " = 值二",
      "世界..天气 = 值三",
      "女性角色.甲#1.债务#2 = 值四",
      "世界.环境设定#0 = 值五",
      "DEL 世界.天气 = 值六",
      "世界.时间 = 值七",
      "世界.当前地点 = 值八",
      "世界.媒体焦点 = 值九",
      "世界.社会事件 = 值十",
      "世界.百科 = 值十一",
      "世界.力量动态 = 值十二",
      "世界.天气 = 值十三",
      "世界.时间 = 值十四",
      "世界.当前地点 = 值十五",
    ),
  );
  assert.deepEqual(
    r.invalid.map((x) => [x.line, x.code]),
    [
      [2, "no_operator"],
      [3, "empty_value"],
      [4, "empty_value"],
      [5, "bad_path"],
      [6, "bad_path"],
      [7, "multi_item_ref"],
      [8, "bad_item_ref"],
      [9, "bad_syntax"],
    ],
  );
  assert.equal(r.invalid[1].path, "世界.时间");
  assert.equal(r.stats.invalid, 8);
  // 8 条无效没有超过 18 条操作行的一半,部分应用
  assert.equal(r.ok, true);
  assert.equal(r.ops.length, 10);
  for (const code of r.invalid.map((x) => x.code)) assert.ok(Object.hasOwn(PARSE_CODES, code), code);
});

test("整次失败:空文本、没有块、全部无效、多数无效", () => {
  assert.equal(parse("").failCode, "empty");
  assert.equal(parse("   \n  ").failCode, "empty");
  assert.equal(parse(null).failCode, "empty");
  assert.equal(quiet(() => parse("说明文字占位")).failCode, "no_block");
  const all = parse(block("世界.天气", "占位"));
  assert.equal(all.ok, false);
  assert.equal(all.failCode, "all_invalid");
  const most = parse(block("世界.天气 = 值一", "世界.时间 = 值二", "占位一", "占位二", "占位三"));
  assert.equal(most.failCode, "invalid_majority");
  // 无效不足 3 条不算多数
  const few = parse(block("世界.天气 = 值一", "占位一", "占位二"));
  assert.equal(few.ok, true);
  for (const r of [all, most]) assert.ok(PARSE_FAIL_CODES.includes(r.failCode));
});

test("finish_reason 为 length 时,整次失败码改记 truncated", () => {
  assert.equal(parse("", { finishReason: "length" }).failCode, "truncated");
  assert.equal(quiet(() => parse("说明文字占位", { finishReason: "length" })).failCode, "truncated");
  assert.equal(parse(block("占位一", "占位二"), { finishReason: "length" }).failCode, "truncated");
  // 没有失败时 length 不改变结果
  const ok = parse(block("世界.天气 = 值一"), { finishReason: "length" });
  assert.equal(ok.ok, true);
  assert.equal(ok.failCode, null);
});

test("空块是合法的无变化", () => {
  for (const text of [block(), "<grudge_ops></grudge_ops>", "<GRUDGE_OPS>\n\n</GRUDGE_OPS>"]) {
    const r = parse(text);
    assert.equal(r.ok, true, text);
    assert.equal(r.mode, "block");
    assert.deepEqual(r.ops, []);
    assert.equal(r.stats.opLines, 0);
  }
});

test("换行统一;解析器不抛异常", () => {
  const r = parse("<grudge_ops>\r\n世界.天气 = 值一\r世界.时间 = 值二\r\n</grudge_ops>");
  assert.deepEqual(brief(r.ops), [
    ["set", "世界|天气", "值一"],
    ["set", "世界|时间", "值二"],
  ]);
  const throwing = {
    get maxLines() {
      throw new Error("占位异常");
    },
  };
  const bad = parseOpsText(block("世界.天气 = 值一"), throwing);
  assert.equal(bad.ok, false);
  assert.equal(bad.failCode, "empty");
  assert.equal(bad.error, "占位异常");
});

// ------------------------------------------------------------------ 存进 $meta 的本轮输出(10/1)

test("briefLine 记下被采用的那一行概览的行号;locateOpsLines 的行号与 ops、invalid 同一口径", () => {
  const text = "前言占位\n" + block("世界.天气 = 值一", "概览 = 概览一", "坏行占位", "", "概览 = 概览二") + "\n后记占位";
  const r = parse(text);
  assert.equal(r.briefLine, 5);
  assert.deepEqual(r.ops.map((o) => o.line), [1]);
  assert.deepEqual(r.invalid.map((x) => x.line), [3]);
  const { mode, lines } = locateOpsLines(text);
  assert.equal(mode, "block");
  assert.deepEqual(lines.map((l) => [l.lineNo, l.text]), [[1, "世界.天气 = 值一"], [2, "概览 = 概览一"], [3, "坏行占位"], [4, ""], [5, "概览 = 概览二"]]);
  // 没有块:全部行,闭标签本身去掉;行号与松散模式一致
  const loose = "世界.天气 = 值一\r\n世界.时间 = 0001/01/01 00:00</grudge_ops>";
  const lr = parse(loose);
  assert.equal(lr.mode, "loose");
  assert.deepEqual(lr.ops.map((o) => o.line), [1, 2]);
  assert.deepEqual(locateOpsLines(loose), {
    mode: "loose",
    lines: [
      { text: "世界.天气 = 值一", lineNo: 1 },
      { text: "世界.时间 = 0001/01/01 00:00", lineNo: 2 },
    ],
  });
  // 没有概览时为空;空输入是一行空行
  assert.equal(parse(block("世界.天气 = 值一")).briefLine, null);
  assert.deepEqual(locateOpsLines(null), { mode: "loose", lines: [{ text: "", lineNo: 1 }] });
});
