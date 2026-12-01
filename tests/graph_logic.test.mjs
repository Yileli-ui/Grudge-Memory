// 记忆图谱(scripts/graph_logic.js)的单测:补整理最近一批按实际结果报告(毛病 40)、手改摘要的字数上限(毛病 31)、
// 导出写明是全部数据(毛病 63)、切开关/清空不为此新建世界书。
// 用假酒馆环境(tests/harness/fake_st.mjs):内存世界书 + 截获状态模型请求。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/*.test.mjs
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeSt } from "./harness/fake_st.mjs";

let env;
let g;
const BOOK = "BOOK_A";
const CHAT = "CHAT_A";

before(async () => {
  env = await installFakeSt({ chatId: CHAT, chatWorldbook: BOOK, document: { dispatchEvent() {} } });
  g = await import("../scripts/graph_logic.js");
});
after(() => env?.uninstall());

// 每条用例前:聊天绑 BOOK_A,里面一条第 1 批的总结;总结进度 = 第 1 批;图谱设置清空
beforeEach(() => {
  env.resetChat([]);
  env.worldbooks.clear();
  env.bindChatWorldbook(BOOK, [
    {
      uid: 1,
      name: "SUMMARY_ENTRY",
      content: "<1_1>SUMMARY_TEXT_A</1_1>",
      enabled: true,
      extra: { createdBy: "grudge_summary", source_file: CHAT, history: [{ batch_id: 1, unique_id: "1_1" }] },
    },
  ]);
  env.ctx.chatId = CHAT;
  env.ctx.chatMetadata = { grudge_last_summarized_index: 1 };
  delete env.extensionSettings.grudge_memory_system.graph;
  delete env.extensionSettings.grudge_memory_system.master_enabled;
});

const graphEntry = () => (env.worldbooks.get(BOOK) || []).find((e) => e.name === g.GRAPH_ENTRY_NAME);
const goodReply = JSON.stringify({
  nodes: [
    { name: "NODE_A", type: "人物", summary: "SUM_A" },
    { name: "NODE_B", type: "地点", summary: "SUM_B" },
  ],
  links: [{ source: "NODE_A", target: "NODE_B", type: "位于", weight: 3, note: "" }],
});

test("summaryLimitInfo:字数和上限;刚好 200 不算超", () => {
  assert.equal(g.NODE_SUMMARY_MAX, 200);
  assert.deepEqual(g.summaryLimitInfo("x".repeat(200)), { len: 200, max: 200, over: false, extra: 0 });
  assert.deepEqual(g.summaryLimitInfo("x".repeat(203)), { len: 203, max: 200, over: true, extra: 3 });
  assert.equal(g.summaryLimitInfo(null).len, 0);
});

test("补整理最近一批:不传批号就整理最新一批;自动整理关着也照样整理,并报告实际新增了什么(毛病 40)", async () => {
  env.extensionSettings.grudge_memory_system.graph = { enabled: false };
  env.replies.push(goodReply);
  const r = await env.hold(g.extractBatchNow());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.batch, 1);
  assert.equal(r.count, 1);
  assert.deepEqual(r.stats, { added: 2, updated: 0, addedLinks: 1, dropped: 0 });
  assert.equal(env.requests.length, 1, "调了一次状态模型");
  const entry = graphEntry();
  assert.ok(entry, "图谱写进了世界书");
  assert.equal(entry.extra.graph.nodes.length, 2);
  const m = g.extractResultMessage(r);
  assert.equal(m.kind, "success");
  assert.match(m.text, /第 1 批/);
  assert.match(m.text, /新增 2 个/);
});

test("补整理最近一批:模型回复读不出来时报告没整理,并记诊断日志(毛病 40)", async () => {
  env.replies.push("NOT_JSON_REPLY");
  const r = await env.hold(g.extractBatchNow());
  assert.equal(r.ok, false);
  assert.equal(r.code, "bad_reply");
  assert.equal(graphEntry(), undefined, "没写图谱");
  const inc = env.incidents.find((x) => x.module === "graph_extract");
  assert.ok(inc, "记了诊断日志");
  assert.equal(inc.extra.stage, "parse");
  assert.equal(g.extractResultMessage(r).kind, "warning");
});

test("补整理最近一批:状态模型调用失败时报告失败原因,不说完成(毛病 40)", async () => {
  env.replies.push({ http: { status: 500, body: "UPSTREAM_DOWN" } });
  const r = await env.hold(g.extractBatchNow());
  assert.equal(r.ok, false);
  assert.equal(r.code, "model_error");
  assert.match(r.reason, /状态模型调用失败/);
  assert.equal(g.extractResultMessage(r).kind, "error");
  assert.ok(env.incidents.some((x) => x.module === "graph_extract" && x.extra?.stage === "request"));
});

test("补整理最近一批:还没总结过、总开关关着时直接说明原因,不调模型", async () => {
  env.ctx.chatMetadata = { grudge_last_summarized_index: 0 };
  let r = await g.extractBatchNow();
  assert.equal(r.ok, false);
  assert.equal(r.code, "no_batch");
  env.ctx.chatMetadata = { grudge_last_summarized_index: 1 };
  env.extensionSettings.grudge_memory_system.master_enabled = false;
  r = await g.extractBatchNow();
  assert.equal(r.code, "master_off");
  assert.equal(env.requests.length, 0);
});

test("总结后自动整理:开关关着时不调模型,返回 disabled", async () => {
  env.extensionSettings.grudge_memory_system.graph = { enabled: false };
  const r = await g.maybeExtractGraph(1, [{ content: "SUMMARY_TEXT_A" }], CHAT);
  assert.equal(r.code, "disabled");
  assert.equal(env.requests.length, 0);
  assert.equal(g.isGraphRunning(), false);
});

test("手改摘要:超过 200 字时保存只留前 200 字(面板会先问),并标成手改过", async () => {
  env.replies.push(goodReply);
  await env.hold(g.extractBatchNow());
  const ok = await g.updateGraphNode("node_a", { summary: "y".repeat(250) });
  assert.equal(ok, true);
  const node = graphEntry().extra.graph.nodes.find((n) => n.id === "node_a");
  assert.equal(node.summary.length, 200);
  assert.equal(node.manual, true);
});

test("切换「把关系摘要加进提示词」、清空图谱:当前聊天没有世界书时不为此新建一本", async () => {
  env.bindChatWorldbook(null);
  env.worldbooks.clear();
  assert.equal(await g.refreshDigestEntry(), false);
  assert.equal(await g.clearGraph(), true);
  assert.equal(env.worldbooks.size, 0, "没有新建世界书");
});

test("导出:是全部数据(含画布上暂时不显示的),文件里写明;文件名去掉不能用的字符(毛病 63)", () => {
  const raw = {
    version: 1,
    nodes: [
      { id: "a", name: "NODE_A", type: "人物", summary: "", src_batches: [1] },
      { id: "b", name: "NODE_B", type: "地点", summary: "", src_batches: [5] }, // 第 5 批:总结进度只到第 2 批,画布上不显示
    ],
    links: [{ source: "a", target: "b", type: "位于", weight: 2, src_batch: 5 }],
  };
  const data = g.buildGraphExport({ raw, chatId: CHAT, watermark: 2, exportedAt: new Date("2026-11-28T10:00:00Z") });
  assert.equal(data.format, "grudge_memory_graph");
  assert.deepEqual(data.counts, { nodes: 2, links: 1, visible_nodes: 1, visible_links: 0 });
  assert.equal(data.graph.nodes.length, 2);
  assert.match(data.note, /全部数据/);
  assert.equal(data.summarized_batch, 2);
  const name = g.graphExportFileName('A:B/C*D?.jsonl', new Date(2026, 10, 28, 9, 5));
  assert.equal(name, "记恶图谱_A_B_C_D_20261128-0905.json");
  assert.equal(g.graphExportFileName("", new Date(2026, 0, 2, 3, 4)), "记恶图谱_未命名聊天_20260102-0304.json");
});
