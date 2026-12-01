// 近期目标启用扫描单测(设计 D10 一 16,D6 三)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/goal_scan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { scanForGoalLeaks, collectScanSources } from "../scripts/goal_scan.js";

const src = (text, where = "位置占位") => [{ where, text }];
const rawCount = (text) => scanForGoalLeaks(src(text)).rawReads.length;
const labelCount = (text) => scanForGoalLeaks(src(text)).fixedLabels.length;

test("rawReads:整块读取 grudge_data 的两种宏", () => {
  assert.equal(rawCount("占位{{get_message_variable::grudge_data}}占位"), 1);
  assert.equal(rawCount("{{format_message_variable::grudge_data}}"), 1);
  assert.equal(rawCount("{{ get_message_variable :: grudge_data }}"), 1);
});

test("rawReads:近期目标子路径(点号与方括号写法)", () => {
  assert.equal(rawCount("{{get_message_variable::grudge_data.近期目标}}"), 1);
  assert.equal(rawCount("{{get_message_variable::grudge_data.近期目标.行甲.目标}}"), 1);
  assert.equal(rawCount("{{format_message_variable::grudge_data['近期目标']}}"), 1);
  assert.equal(rawCount('{{format_message_variable::grudge_data["近期目标"].行甲}}'), 1);
});

test("rawReads:不误报其他子路径与系统根子路径", () => {
  assert.equal(rawCount("{{get_message_variable::grudge_data.世界.时间}}"), 0);
  assert.equal(rawCount("{{get_message_variable::grudge_data.女性角色}}"), 0);
  assert.equal(rawCount("{{get_message_variable::grudge_data.$meta.round}}"), 0);
  assert.equal(rawCount("{{format_message_variable::grudge_data['世界']}}"), 0);
  assert.equal(rawCount("{{get_message_variable::grudge_data_占位}}"), 0);
  assert.equal(rawCount("{{get_message_variable::stat_data}}"), 0);
  assert.equal(rawCount("{{GRUDGE_BASE_STATUS::近期目标}}"), 0);
});

test("rawReads:EJS 段里的 grudge_data 读取", () => {
  assert.equal(rawCount("<% const d = getvar('grudge_data'); %>"), 1);
  assert.equal(rawCount("<%= JSON.stringify(variables.grudge_data) %>"), 1);
  assert.equal(rawCount("<% print(getvar('grudge_data.近期目标')) %>"), 1);
  assert.equal(rawCount("<% const x = grudge_data[k]; %>"), 1, "动态子路径按读取处理");
  assert.equal(rawCount("<% const x = getvar('grudge_data.' + k); %>"), 1);
  // 静态的其他字段与系统根不报;不含 grudge_data 的段落不报
  assert.equal(rawCount("<% print(getvar('grudge_data.世界.时间')) %>"), 0);
  assert.equal(rawCount("<% print(getvar('grudge_data.$meta')) %>"), 0);
  assert.equal(rawCount("<% print(getvar('stat_data')) %>"), 0);
  // 同一段里只要有一处整块读取就报
  assert.equal(rawCount("<% a(grudge_data.世界); b(grudge_data) %>"), 1);
});

test("rawReads:EJS 模板字符串拼路径按动态报;可选链按普通写法判子路径", () => {
  assert.equal(rawCount("<%- getvar(`grudge_data.${k}`) %>"), 1, "模板插值拼出的路径");
  assert.equal(rawCount("<%- getvar(`grudge_data.${'近期'+'目标'}`) %>"), 1);
  assert.equal(rawCount("<%- getvar(`grudge_data.世界`) %>"), 0, "没有插值的模板字符串按静态路径");
  assert.equal(rawCount("<% const a = variables.grudge_data?.世界 %>"), 0);
  assert.equal(rawCount("<% const a = variables.grudge_data?.['世界'] %>"), 0);
  assert.equal(rawCount("<% const a = variables.grudge_data?.近期目标 %>"), 1);
  assert.equal(rawCount('<% const a = variables.grudge_data?.["近期目标"] %>'), 1);
  assert.equal(rawCount("<% const a = variables.grudge_data?.[k] %>"), 1);
  assert.equal(rawCount("<% const a = variables.grudge_data?.$meta %>"), 0);
});

test("rawReads:EJS 命中时片段以 grudge_data 为中心取前后各 20 字,长段不整段显示", () => {
  const pad = "字".repeat(200);
  const r = scanForGoalLeaks(src(`<% ${pad} const d = getvar('grudge_data'); ${pad} %>`));
  assert.equal(r.rawReads.length, 1);
  const snip = r.rawReads[0].snippet;
  assert.ok(snip.includes("grudge_data"));
  assert.ok([...snip].length <= 20 + "grudge_data".length + 20, snip);
  assert.equal(snip, `字 const d = getvar('grudge_data'); ${"字".repeat(16)}`);
});

test("fixedLabels:同一行前面有固定文字", () => {
  assert.equal(labelCount("标签占位:{{GRUDGE_BASE_STATUS::近期目标}}"), 1);
  assert.equal(labelCount("正文占位\n  标签占位 {{GRUDGE_BASE_STATUS::近期目标.行甲}}\n"), 1);
  // 前面只有宏或空白不算
  assert.equal(labelCount("  {{GRUDGE_BASE_STATUS::地点簿}}{{GRUDGE_BASE_STATUS::近期目标}}"), 0);
});

test("fixedLabels:独占一行时看上一行是不是非空的纯文字行", () => {
  assert.equal(labelCount("标签占位\n{{GRUDGE_BASE_STATUS::近期目标}}"), 1);
  assert.equal(labelCount("<标签占位>\r\n{{GRUDGE_BASE_STATUS:: 近期目标}}"), 1);
  assert.equal(labelCount("标签占位\n\n{{GRUDGE_BASE_STATUS::近期目标}}"), 0, "上一行为空");
  assert.equal(labelCount("{{GRUDGE_BASE_STATUS}}\n{{GRUDGE_BASE_STATUS::近期目标}}"), 0, "上一行只有宏");
  assert.equal(labelCount("{{GRUDGE_BASE_STATUS::近期目标}}"), 0, "位于开头");
  // 其他模块与整块宏不查
  assert.equal(labelCount("标签占位\n{{GRUDGE_BASE_STATUS::地点簿}}"), 0);
  assert.equal(labelCount("标签占位{{GRUDGE_BASE_STATUS}}"), 0);
});

test("scanForGoalLeaks:逐来源记位置与前后各 20 字片段,取材说明原样带出", () => {
  const pad = "字".repeat(30);
  const r = scanForGoalLeaks([
    { where: "预设:占位", text: `${pad}{{get_message_variable::grudge_data}}${pad}` },
    { where: "世界书", text: "", note: "世界书未能扫描" },
    null,
    { where: "角色卡:占位", text: 12 },
  ]);
  assert.equal(r.rawReads.length, 1);
  assert.equal(r.rawReads[0].where, "预设:占位");
  assert.equal(r.rawReads[0].snippet, `${"字".repeat(20)}{{get_message_variable::grudge_data}}${"字".repeat(20)}`);
  assert.deepEqual(r.notes, [{ where: "世界书", note: "世界书未能扫描" }]);
  assert.deepEqual(scanForGoalLeaks(null), { rawReads: [], fixedLabels: [], notes: [] });
});

test("collectScanSources:取预设、角色卡、各层世界书与作者注释;接口缺失时记说明", async () => {
  const ctx = {
    chatCompletionSettings: { prompts: [{ name: "条目甲", content: "预设占位" }, { identifier: "条目乙", content: "" }] },
    characterId: 0,
    characters: [
      {
        avatar: "卡占位.png",
        description: "描述占位",
        personality: "性格占位",
        scenario: "",
        first_mes: "开场占位",
        mes_example: "",
        data: {
          system_prompt: "系统占位",
          post_history_instructions: "后置占位",
          alternate_greetings: ["备选占位"],
          extensions: { depth_prompt: { prompt: "深度占位" } },
          character_book: { entries: [{ comment: "内置条目", content: "内置占位" }] },
        },
      },
    ],
    chatMetadata: { note_prompt: "注释占位" },
    extensionSettings: { note: { chara: [{ name: "卡占位", prompt: "角色注释占位" }, { name: "别的卡", prompt: "不取" }] } },
    powerUserSettings: { persona_description_lorebook: "书丁" },
  };
  const books = { 书甲: [{ name: "条一", content: "书甲内容" }], 书乙: [{ uid: 3, content: "书乙内容" }], 书丙: [], 书丁: [{ name: "条四", content: "书丁内容" }] };
  const helper = {
    getGlobalWorldbookNames: () => ["书甲"],
    getCharWorldbookNames: () => ({ primary: "书乙", additional: ["书甲"] }),
    getChatWorldbookName: () => "书丙",
    getWorldbook: async (n) => books[n] ?? [],
  };
  const out = await collectScanSources({ getContext: () => ctx, helper });
  const byWhere = Object.fromEntries(out.map((s) => [s.where, s.text]));
  assert.equal(byWhere["预设:条目甲"], "预设占位");
  assert.equal(byWhere["角色卡:description"], "描述占位");
  assert.equal(byWhere["角色卡:personality"], "性格占位");
  assert.equal(byWhere["角色卡:first_mes"], "开场占位");
  assert.equal(byWhere["角色卡:system_prompt"], "系统占位");
  assert.equal(byWhere["角色卡:post_history_instructions"], "后置占位");
  assert.equal(byWhere["角色卡:alternate_greetings#1"], "备选占位");
  assert.equal(byWhere["角色卡:depth_prompt"], "深度占位");
  assert.equal(byWhere["角色卡:内置世界书/内置条目"], "内置占位");
  assert.equal(byWhere["世界书:书甲/条一"], "书甲内容");
  assert.equal(byWhere["世界书:书乙/3"], "书乙内容");
  assert.equal(byWhere["世界书:书丁/条四"], "书丁内容");
  assert.equal(byWhere["作者注释:本聊天"], "注释占位");
  assert.equal(byWhere["作者注释:本角色"], "角色注释占位");
  assert.ok(!out.some((s) => s.text === "不取"));
  assert.ok(!out.some((s) => s.note));
  // 同名世界书只读一次
  assert.equal(out.filter((s) => s.where.startsWith("世界书:书甲")).length, 1);

  const noHelper = await collectScanSources({ getContext: () => ctx, helper: {} });
  assert.ok(noHelper.some((s) => s.note === "世界书未能扫描"));
  const noCtx = await collectScanSources({ getContext: () => null, helper });
  assert.deepEqual(noCtx, [{ where: "酒馆上下文", text: "", note: "未能读取酒馆上下文", chatId: null }]);
});

test("collectScanSources:每条来源带取材开始时的聊天 id,异步读取期间切聊天也认得出旧结果", async () => {
  let current = "聊天甲";
  const ctx = () => ({ chatId: current, chatCompletionSettings: { prompts: [{ name: "条目", content: "预设占位" }] } });
  const helper = {
    getGlobalWorldbookNames: () => ["书甲"],
    getWorldbook: async () => {
      current = "聊天乙";
      return [{ name: "条一", content: "书甲内容" }];
    },
  };
  const out = await collectScanSources({ getContext: ctx, helper });
  assert.ok(out.length >= 2);
  assert.ok(out.every((s) => s.chatId === "聊天甲"), "取的是开始时的聊天");
  assert.notEqual(current, out[0].chatId, "调用方据此丢弃过期结果");
  // 上下文只给 getCurrentChatId 时同样取得到;都没有时为 null
  const viaFn = await collectScanSources({ getContext: () => ({ getCurrentChatId: () => "聊天丙" }), helper: {} });
  assert.ok(viaFn.every((s) => s.chatId === "聊天丙"));
  const none = await collectScanSources({ getContext: () => ({}), helper: {} });
  assert.ok(none.every((s) => s.chatId === null));
  // 扫描结果不受 chatId 字段影响
  assert.equal(scanForGoalLeaks(out).rawReads.length, 0);
});
