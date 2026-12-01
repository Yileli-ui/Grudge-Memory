// v7 重试说明单测(D10 一 4)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_retry.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildRetryNoticeV7,
  retrySentencesV7,
  V7_FAIL_CODES,
  RETRY_NOTICE_MAX_V7,
} from "../scripts/v7/retry_v7.js";

// D3 六 1 的逐字全文(方括号处只在有模块启用时出现)
const LINE_RULES =
  "每行只能是覆盖、追加、减少、删除四种写法之一;路径逐字沿用【当前状态】与【模块规格】中的写法,单例区写 区名.字段名,字典区写 区名.条目名.字段名";
const BOOKS = ",簿册写 簿名.行键.栏目名";
const LINE_TAIL = ";列表字段每行只写一项。";
const SENTENCES = {
  empty: "上一次回复没有任何内容。本次必须输出变更块;本轮没有变化时,输出不含操作行的空块。",
  no_block:
    "上一次回复中没有找到变更块。本次只输出一个变更块,第一行是 <grudge_ops>,最后一行是 </grudge_ops>,块外不写任何文字。",
  all_invalid: "上一次回复的变更块中没有一行可用。" + LINE_RULES + LINE_TAIL,
  invalid_majority: "上一次回复的变更块中多数行不可用。" + LINE_RULES + LINE_TAIL,
  truncated:
    "上一次回复超出长度上限被截断。本次只写本轮发生变化的字段,不重复未变化的内容,并写出闭合的 </grudge_ops>。",
  engine: "上一次回复未能处理。本次严格按【输出契约】重新输出变更块。",
};
const REASONS = {
  empty: "回复为空",
  no_block: "缺少变更块",
  all_invalid: "没有可用的行",
  invalid_majority: "多数行不可用",
  truncated: "输出被截断",
  engine: "处理出错",
};

test("失败码与原因名一一对应", () => {
  assert.deepEqual({ ...V7_FAIL_CODES }, REASONS);
  assert.equal(RETRY_NOTICE_MAX_V7, 300);
});

test("每个失败码的说明句逐字相同,后接 上次失败原因:原因名。", () => {
  for (const [code, sentence] of Object.entries(SENTENCES)) {
    assert.equal(retrySentencesV7({ anyModule: false })[code], sentence, code);
    assert.equal(buildRetryNoticeV7({ code }), `${sentence}上次失败原因:${REASONS[code]}。`, code);
  }
});

test("簿册一句只在有模块启用时出现,只影响两种行不可用的说明", () => {
  for (const code of ["all_invalid", "invalid_majority"]) {
    const on = buildRetryNoticeV7({ code, anyModule: true });
    const off = buildRetryNoticeV7({ code, anyModule: false });
    assert.ok(on.includes(LINE_RULES + BOOKS + LINE_TAIL), code);
    assert.ok(!off.includes("簿册"), code);
  }
  for (const code of ["empty", "no_block", "truncated", "engine"]) {
    assert.equal(buildRetryNoticeV7({ code, anyModule: true }), buildRetryNoticeV7({ code, anyModule: false }));
  }
});

test("具体项:<路径文本>(<类别名>),最多 3 条、去重,不带行号与原文", () => {
  const text = buildRetryNoticeV7({
    code: "invalid_majority",
    items: [
      { line: 12345, raw: "原文占位甲", code: "no_operator" },
      { line: 23456, raw: "原文占位乙", code: "bad_path", path: "世界..天气" },
      { line: 34567, raw: "原文占位丙", code: "unknown_field", segs: ["女性角色", "甲.乙", "字段一"] },
      { line: 34568, raw: "原文占位丙", code: "unknown_field", segs: ["女性角色", "甲.乙", "字段一"] },
      { line: 45678, raw: "原文占位丁", code: "unknown_root", path: "区一.字段二" },
    ],
  });
  assert.ok(
    text.endsWith("上次失败原因:多数行不可用,涉及 缺少运算符、世界..天气(路径不合法)、女性角色.「甲.乙」.字段一(未知字段)。"),
    text,
  );
  for (const s of ["12345", "23456", "34567", "原文占位", "区一"]) assert.ok(!text.includes(s), s);
});

test("具体项:路径键里的项标记去掉,只留路径段;路径文本截 40 字", () => {
  const text = buildRetryNoticeV7({
    code: "all_invalid",
    items: [{ code: "item_gone", path: "世界.环境设定#t:0123456789abcd" }],
  });
  assert.ok(text.includes("世界.环境设定(编号对应项已变)"), text);
  assert.ok(!text.includes("#t:"));
  const long = buildRetryNoticeV7({ code: "all_invalid", items: [{ code: "bad_path", path: "占".repeat(60) }] });
  assert.ok(long.includes("占".repeat(40) + "…(路径不合法)"), long);
  assert.ok(!long.includes("占".repeat(41)));
});

test("缺少变更块且 JSON 守门失败时,具体项为守门原因类别名", () => {
  const text = buildRetryNoticeV7({
    code: "no_block",
    items: [{ code: "bad_path", path: "世界.天气" }],
    jsonGuard: { ok: false, code: "json_parse", reason: "原因占位" },
  });
  assert.ok(text.endsWith("上次失败原因:缺少变更块,涉及 JSON 语法不合法。"), text);
  assert.ok(!text.includes("原因占位"));
  const unknownGuard = buildRetryNoticeV7({ code: "no_block", jsonGuard: { ok: false, code: "未知码占位" } });
  assert.equal(unknownGuard, SENTENCES.no_block + "上次失败原因:缺少变更块。");
});

test("不含模型原文:认不出的字符串项一律丢掉,原因码字符串转为类别名", () => {
  const text = buildRetryNoticeV7({
    code: "all_invalid",
    items: ["世界.天气 = 模型原文占位", "locked", "unknown_root"],
  });
  assert.ok(!text.includes("模型原文占位"), text);
  assert.ok(text.endsWith("上次失败原因:没有可用的行,涉及 已锁定、未知区。"), text);
});

test("对象项的码认不出时整项丢掉,不自造类别名;守门码与原因码照常", () => {
  const text = buildRetryNoticeV7({
    code: "invalid_majority",
    items: [
      { code: "未知码占位", path: "世界.天气" },
      { code: null, path: "世界.百科" },
      { path: "世界.媒体焦点" },
      { code: "bad_path", path: "世界..环境设定" },
    ],
  });
  assert.ok(text.endsWith("上次失败原因:多数行不可用,涉及 世界..环境设定(路径不合法)。"), text);
  for (const s of ["世界.天气", "世界.百科", "世界.媒体焦点", "未知码占位"]) assert.ok(!text.includes(s), s);
  // 全部认不出时不出现 涉及 一段
  const none = buildRetryNoticeV7({ code: "all_invalid", items: [{ code: "未知码占位", path: "世界.天气" }] });
  assert.equal(none, SENTENCES.all_invalid + "上次失败原因:没有可用的行。");
  // 认不出的项不占 3 条的名额
  const many = buildRetryNoticeV7({
    code: "all_invalid",
    items: [
      { code: "未知码甲", path: "区一.字段一" },
      { code: "未知码乙", path: "区一.字段二" },
      { code: "未知码丙", path: "区一.字段三" },
      { code: "locked", path: "世界.天气" },
    ],
  });
  assert.ok(many.endsWith("涉及 世界.天气(已锁定)。"), many);
});

test("总长不超过 300 字", () => {
  const items = [];
  for (let i = 0; i < 10; i++) items.push({ code: "unknown_field", path: `区${i}.` + "占".repeat(80) });
  for (const anyModule of [false, true]) {
    for (const code of Object.keys(SENTENCES)) {
      const text = buildRetryNoticeV7({ code, items, anyModule });
      assert.ok(text.length <= 300, `${code} ${text.length}`);
    }
  }
  const text = buildRetryNoticeV7({ code: "invalid_majority", items, anyModule: true });
  assert.equal((text.match(/未知字段/g) || []).length, 3);
});

test("未知失败码退回 engine 的说明句", () => {
  assert.equal(buildRetryNoticeV7({ code: "未知码占位" }), SENTENCES.engine);
  assert.equal(buildRetryNoticeV7(null), SENTENCES.engine);
});

test("说明句不含引导写法、对错符号与括号引导(D3 九)", () => {
  // 禁用串以 Unicode 转义书写,源文件里不出现字面(D3 九)
  const banned = [
    "\u4f8b\u5982",
    "\u6bd4\u5982",
    "\u5982:",
    "\u5982\uff1a",
    "\u4f8b:",
    "\u4f8b\uff1a",
    "\u793a\u4f8b",
    "\u4e3e\u4f8b",
    "\u0065\u002e\u0067\u002e",
    "\u0066\u006f\u0072\u0020\u0065\u0078\u0061\u006d\u0070\u006c\u0065",
    "\u0073\u0075\u0063\u0068\u0020\u0061\u0073",
    "(\u5982",
    "\uff08\u5982",
    "(\u4f8b",
    "\uff08\u4f8b",
  ];
  const marks = /[\u2713\u2714\u2717\u2718\u274c\u2705]/u;
  const texts = [
    ...Object.values(retrySentencesV7({ anyModule: false })),
    ...Object.values(retrySentencesV7({ anyModule: true })),
  ];
  for (const t of texts) {
    for (const b of banned) assert.ok(!t.toLowerCase().includes(b), `${b} in ${t}`);
    assert.ok(!marks.test(t), t);
    // 成对引号包住的内容一律不出现(白名单骨架在这里也用不到)
    assert.ok(!/["\u201c\u2018]/.test(t), t);
  }
});
