// v7 管线用例(设计 D10 二 1–11):tests/harness/fake_st.mjs 假酒馆里跑真实的 status_logic.js、v7 runner/commit、
// floor_io、生成生命周期与倒计时;设置页按钮走真实 status.js 的处理函数(tests/harness/fake_dom.mjs 的 DOM 与
// jQuery 替身);生成事件经真实 index.js 的监听器(检索、总结、图谱等重依赖由 tests/harness/index_hooks.mjs
// 换成替身)。假卡带 data.extensions.grudge_status_pipeline = "v7",个别用例临时切 v6 做对照。
// 副模型的假回复一律是变更块文本(GC 为 JSON),不调用任何外部接口;夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_pipeline.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { installFakeDom } from "./harness/fake_dom.mjs";

// index.js 的重依赖换成替身(只影响 index.js 自己的 import;必须在 import index.js 之前登记)
register("./harness/index_hooks.mjs", import.meta.url);

const env = await installFakeSt({
  pipeline: "v7",
  chatId: "CHAT_A",
  captureConsole: true,
  status: { status_enabled: true, update_management: { panel_enabled: false } },
});
const dom = installFakeDom(env);
// js-yaml 缺席时 objectToYaml / yamlToObject 退回 JSON;有这个键 index.js 就不去加载本地库
globalThis.jsyaml = {};
// 失败原文留证写 localStorage(浏览器里才有)
const lsBag = new Map();
globalThis.localStorage = {
  getItem: (k) => (lsBag.has(k) ? lsBag.get(k) : null),
  setItem: (k, v) => lsBag.set(k, String(v)),
  removeItem: (k) => lsBag.delete(k),
};

const SL = await import("../scripts/status_logic.js");
SL.configureStatusHost({ isChatSaving: env.isChatSaving });
const U = await import("../scripts/utils.js");
const CD = await import("../scripts/status_countdown.js");
const GL = await import("../scripts/gen_lifecycle.js");
const LIN = await import("../scripts/v7/lineage.js");
const ENG = await import("../scripts/v7/engine.js");
const REG = await import("../scripts/v7/registry.js");
const PD = await import("../scripts/panel/panel_data.js");
const S = await import("../scripts/status.js");
const DYN = await import("./harness/index_stubs/dyn.mjs");

// 启动 index.js:入口挂在 $(document).ready 上,由这里调用
const readyBefore = dom.readyFns.length;
await import("../index.js");
for (const fn of dom.readyFns.slice(readyBefore)) fn();
await env.sleep(30);

const chat = env.chat;
const statusCfg = () => env.extensionSettings.grudge_memory_system.status;
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const U0 = "f0000000000a0";
const U2 = "f0000000000a2";

function v7snap(uid, biz, meta = {}) {
  return { ...biz, $meta: { v: 2, pipeline: "v7", floor_uid: uid, rev: 1, round: 1, ...meta } };
}
const BIZ0 = () => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A", 天气: "W_A" },
  _user: { 持有金钱: 10 },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
});

// 0 楼 AI(v7 自有快照)· 1 楼用户 · 2 楼 AI(还没有快照,抽取目标)
function baseChat({ floor2Vars } = {}) {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2 剧情正文。", sendDate: "SD_2", vars: floor2Vars ? [floor2Vars] : undefined }),
  ]);
  env.ctx.chatId = "CHAT_A";
  dom.toasts.length = 0;
}

const slot = (i, k = null) => {
  const m = chat[i];
  return m?.variables?.[k ?? m.swipe_id ?? 0];
};
const dataOf = (i, k = null) => slot(i, k)?.grudge_data;
const bizOf = (i, k = null) => U.toStatusView(dataOf(i, k) ?? {});
const incidentsOf = (mod) => env.incidents.filter((x) => x.module === mod);
const endsSince = (n) => env.eventsOf("grudge:status_sync_end").slice(n);
const promptOf = (req) => (req?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const commit = () => SL.getV7Commit();
const runner = () => SL.getV7Runner();

async function extract(idx, reply, opts = {}) {
  if (reply !== undefined) env.replies.push(reply);
  return env.hold(SL.triggerStatusUpdate(idx, opts));
}

// 与设置页、面板一样记 Expect(对象身份核对以 slotRef 为准)
function expectOf(idx, mode = "latest") {
  const m = chat[idx];
  const sw = LIN.currentSwipeId(m);
  const ad = LIN.varsAt(m, sw)?.grudge_data ?? null;
  return {
    chatId: env.ctx.chatId,
    msgRef: m,
    swipeId: sw,
    rawHash: U.hashText(U.normalizeFloorBody(LIN.slotBody(m, sw))),
    slotRef: ad,
    floorUid: ad?.$meta?.floor_uid ?? null,
    rev: ad?.$meta?.rev ?? null,
    mode,
  };
}

async function handEdit(idx, mutate, mode = "latest") {
  const c = await commit();
  const shown = U.toStatusView(dataOf(idx));
  const next = structuredClone(shown);
  mutate(next);
  return env.hold(c.commitSnapshotEdit({ msgId: idx, shownView: shown, newView: next, source: "你", expect: expectOf(idx, mode) }));
}

// ================================================================== 二 1 自动更新

test("二1 自动更新:正常块写入;底座、轮次、楼级 id、正文哈希记进 $meta;事件与保存各一次", async () => {
  baseChat();
  const n = env.eventsOf("grudge:status_sync_end").length;
  const ok = await extract(2, block("世界.当前地点 = PLACE_B", "女性角色.CHAR_F1.位置与活动 = ACT_B", "_user.持有金钱 += 5"));
  assert.equal(ok, true, JSON.stringify(env.incidents.map((i) => [i.module, i.reason])));
  const d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.女性角色.CHAR_F1.位置与活动, "ACT_B");
  assert.equal(Number(d._user.持有金钱), 15);
  assert.equal(d.世界.天气, "W_A", "没写的字段继承底座");
  assert.match(d.$meta.floor_uid, /^f[0-9a-f]{12}$/);
  assert.notEqual(d.$meta.floor_uid, U0);
  assert.equal(d.$meta.base_uid, U0);
  assert.equal(d.$meta.round, 2);
  assert.equal(d.$meta.pipeline, "v7");
  assert.equal(d.$meta.raw_hash, U.hashText(U.normalizeFloorBody(chat[2].mes)));
  const ends = endsSince(n);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].result, "written");
  assert.equal(ends[0].pipeline, "v7");
  assert.equal(ends[0].floorUid, d.$meta.floor_uid);
  assert.ok(env.eventsOf("grudge:status_updated").some((e) => e.msgId === 2 && e.reason === "v7_extract"));
  assert.ok(env.saves.length >= 1, "保存过聊天");
  assert.ok(env.saves.at(-1).chat[2].variables[0].grudge_data, "落盘内容含本次写入");
  assert.ok(chat[2].mes.includes("{{GRUDGE_STATUS::2}}"), "楼层显示两者并存时追加旧宏标记");
});

test("二1 自动更新:空块合法,只更新派生;没有模型变更也不当失败", async () => {
  baseChat();
  const ok = await extract(2, block());
  assert.equal(ok, true);
  const d = dataOf(2);
  const expected = BIZ0();
  expected.女性角色.CHAR_F1.在场追踪.上次在场时间 = expected.世界.时间;
  assert.deepEqual(U.toStatusView(d), expected, "业务与底座一致,只多了派生的上次在场时间");
  assert.deepEqual(Object.values(d.$meta.changes_src), ["c"], "变化全部来自代码派生");
  assert.equal(d.$meta.round, 2);
  assert.equal(incidentsOf("status_guard").length, 0);
});

test("二1 自动更新:只有概览——首抽写快照与概览,再抽只换概览(brief_only)", async () => {
  baseChat();
  statusCfg().brief_enabled = true;
  try {
    assert.equal(await extract(2, block("概览 = BRIEF_ONE")), true);
    const uid = dataOf(2).$meta.floor_uid;
    assert.equal(slot(2).grudge_brief.text, "BRIEF_ONE");
    assert.equal(slot(2).grudge_brief.to, uid, "概览的 to 是本格楼级 id");
    const n = env.eventsOf("grudge:status_sync_end").length;
    assert.equal(await extract(2, block("概览 = BRIEF_TWO"), { kind: "manual" }), true);
    assert.equal(slot(2).grudge_brief.text, "BRIEF_TWO");
    assert.equal(endsSince(n)[0].result, "brief_only");
    // 开着概览却缺概览行:照写,记策略码 缺概览
    assert.equal(await extract(2, block("世界.天气 = W_NB"), { kind: "manual" }), true);
    assert.ok((dataOf(2).$meta.dropped || []).some((x) => x.code === "缺概览" && x.policy === true));
  } finally {
    delete statusCfg().brief_enabled;
  }
});

test("二1 自动更新:没有变更块但回了 JSON,按兼容路写入", async () => {
  baseChat();
  assert.equal(await extract(2, JSON.stringify({ updates: { 世界: { 当前地点: "PLACE_J" } } })), true);
  assert.equal(dataOf(2).世界.当前地点, "PLACE_J");
});

test("二1 自动更新:整次失败后带重试说明再请求,成功即写;三次都失败不写、留证、提示", async () => {
  baseChat();
  env.replies.push("PROSE_ONLY_A", block("世界.当前地点 = PLACE_R"));
  assert.equal(await env.hold(SL.triggerStatusUpdate(2)), true);
  assert.equal(env.requests.length, 2);
  assert.ok(promptOf(env.requests[1]).includes(promptOf(env.requests[0]).slice(0, 200)), "重试沿用同一份消息前缀");
  assert.equal(dataOf(2).$meta.format_attempt, 2);
  assert.equal(incidentsOf("status_guard").length, 1);
  assert.equal(incidentsOf("status_guard")[0].extra.pipeline, "v7");

  baseChat();
  const n = env.eventsOf("grudge:status_sync_end").length;
  env.replies.push("PROSE_A", "PROSE_B", "PROSE_C");
  assert.equal(await env.hold(SL.triggerStatusUpdate(2)), false);
  assert.equal(env.requests.length, 3, "v7 最多 3 次格式尝试");
  assert.equal(dataOf(2), undefined, "不写");
  assert.equal(incidentsOf("status_guard").length, 3);
  assert.equal(globalThis.localStorage.getItem("grudge_last_bad_status_raw"), "PROSE_C", "原文留证");
  assert.ok(dom.toasts.some((t) => t.level === "warning"));
  assert.equal(endsSince(n)[0].result, "guard_failed");
  const f = (await runner()).getRecentFailures("CHAT_A");
  assert.equal(f[0].result, "guard_failed");
  assert.equal(f[0].msgId, 2);
});

test("二1 自动更新:输出达到长度上限照常写入并上报 status_truncated", async () => {
  baseChat();
  assert.equal(await extract(2, { content: block("世界.当前地点 = PLACE_T"), finish_reason: "length" }), true);
  assert.equal(dataOf(2).世界.当前地点, "PLACE_T");
  const t = incidentsOf("status_truncated");
  assert.equal(t.length, 1);
  assert.equal(t[0].extra.pipeline, "v7");
  assert.equal(dataOf(2).$meta.finish_reason, "length");
});

test("二1 自动更新:API 401 不重发、不写入,结果 api_failed", async () => {
  baseChat();
  const n = env.eventsOf("grudge:status_sync_end").length;
  assert.equal(await extract(2, { http: { status: 401 } }), false);
  assert.equal(env.requests.length, 1);
  assert.equal(dataOf(2), undefined);
  assert.equal(endsSince(n)[0].result, "api_failed");
  assert.ok(dom.toasts.some((t) => t.level === "error"));
});

// ================================================================== 二 2 统一底座

// 先把 2 楼抽成最新状态楼
async function seedFloor2(lines = ["世界.当前地点 = PLACE_B"]) {
  baseChat();
  assert.equal(await extract(2, block(...lines)), true);
  env.requests.length = 0;
  return dataOf(2).$meta.floor_uid;
}

test("二2 统一底座:手动同步重提取以血统底座重算,+N 不叠加;第一次抽错第二次纠正", async () => {
  await seedFloor2(["_user.持有金钱 += 5", "世界.当前地点 = PLACE_WRONG"]);
  assert.equal(Number(dataOf(2)._user.持有金钱), 15);
  const uid = dataOf(2).$meta.floor_uid;
  env.replies.push(block("_user.持有金钱 += 5", "世界.当前地点 = PLACE_RIGHT"));
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  const d = dataOf(2);
  assert.equal(Number(d._user.持有金钱), 15, "重提取不叠加");
  assert.equal(d.世界.当前地点, "PLACE_RIGHT", "第二次纠正第一次");
  assert.equal(d.$meta.floor_uid, uid, "同一楼沿用楼级 id");
  assert.equal(d.$meta.round, 2, "轮次幂等");
  assert.ok(d.$meta.rev > 1, "修订号递增");
  assert.ok(promptOf(env.requests[0]).includes("PLACE_A") && !promptOf(env.requests[0]).includes("PLACE_WRONG"), "给模型看的是血统底座");
});

test("二2 统一底座:覆盖层与锁在重提取后保留;锁拦下模型改写并记 locked", async () => {
  await seedFloor2();
  const e1 = await handEdit(2, (v) => (v.世界.天气 = "W_HAND"));
  assert.equal(e1.ok, true, JSON.stringify(e1));
  const c = await commit();
  const e2 = await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", scope: "field", expect: expectOf(2) }));
  assert.equal(e2.ok, true, JSON.stringify(e2));
  env.replies.push(block("世界.天气 = W_MODEL", "世界.当前地点 = PLACE_C", "女性角色.CHAR_F1.基本设定 = BASE_X"));
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  const d = dataOf(2);
  assert.equal(d.世界.天气, "W_HAND", "手改经覆盖层重放");
  assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1", "锁住的字段不被模型改写");
  assert.equal(d.世界.当前地点, "PLACE_C", "其余照写");
  assert.ok(Object.keys(d.$meta.overlay).some((k) => k.includes("天气")), "覆盖层仍在");
  assert.ok(d.$meta.locks["女性角色.CHAR_F1.基本设定"], "锁仍在");
  assert.ok(
    d.$meta.dropped.some((x) => x.code === "locked" && String(x.path).includes("基本设定")),
    JSON.stringify(d.$meta.dropped),
  );
});

test("二2 统一底座:前一楼只剩系统根、空对象或是克隆来的数据时不当底座", async () => {
  for (const hollow of [{ $meta: { v: 2, pipeline: "v7", floor_uid: "f0000000000ee", rev: 1 } }, {}, "clone"]) {
    baseChat();
    const f2 = hollow === "clone" ? structuredClone(dataOf(0)) : structuredClone(hollow);
    chat[2].variables[0] = { grudge_data: f2 };
    chat.push(userFloor({ mes: "USER_INPUT_BETA" }), aiFloor({ mes: "BODY_4 剧情。", sendDate: "SD_4" }));
    assert.equal(await extract(4, block("世界.天气 = W_4")), true);
    const d = dataOf(4);
    assert.equal(d.$meta.base_uid, U0, `底座是 0 楼(${JSON.stringify(hollow).slice(0, 20)})`);
    assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1");
    assert.equal(d.世界.天气, "W_4");
  }
});

test("二2 统一底座:最新状态楼改名后重提取,模型按新名写入,只有一个条目,改名前后的手改都在", async () => {
  await seedFloor2();
  assert.equal((await handEdit(2, (v) => (v.女性角色.CHAR_F1.位置与活动 = "ACT_HAND_1"))).ok, true);
  const c = await commit();
  const rn = await env.hold(c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_G1", addAlias: true, expect: expectOf(2) }));
  assert.equal(rn.ok, true, JSON.stringify(rn));
  assert.equal((await handEdit(2, (v) => (v.女性角色.CHAR_G1.基本设定 = "BASE_HAND_2"))).ok, true);
  env.replies.push(block("女性角色.CHAR_G1.身体状态 = BODY_M"));
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  const p = promptOf(env.requests.at(-1));
  assert.ok(p.includes("CHAR_G1"), "副模型视图用新名");
  const d = dataOf(2);
  assert.deepEqual(Object.keys(d.女性角色), ["CHAR_G1"], "只有一个条目");
  const g = d.女性角色.CHAR_G1;
  assert.equal(g.位置与活动, "ACT_HAND_1", "改名前的手改在");
  assert.equal(g.基本设定, "BASE_HAND_2", "改名后的手改在");
  assert.equal(g.身体状态, "BODY_M", "模型按新名写入");
  assert.ok(Array.isArray(g.别称) && g.别称.includes("CHAR_F1"), "旧名进别称");
  assert.ok(!d.$meta.dropped.some((x) => x.code === "overlay_conflict"), JSON.stringify(d.$meta.dropped));
});

// ================================================================== 二 3 身份核对

test("二3 身份核对:请求期间正文被改,结果丢弃并按新正文补跑一次", async () => {
  baseChat();
  const n = env.eventsOf("grudge:status_sync_end").length;
  env.replies.push(
    {
      content: block("世界.当前地点 = PLACE_OLD_BODY"),
      before: () => {
        chat[2].mes = "BODY_2 改过的正文。";
        chat[2].swipes[0] = chat[2].mes;
      },
    },
    block("世界.当前地点 = PLACE_NEW_BODY"),
  );
  assert.equal(await env.hold(SL.triggerStatusUpdate(2)), false);
  await env.hold(env.waitFor(() => dataOf(2)?.世界?.当前地点 === "PLACE_NEW_BODY"));
  assert.equal(env.requests.length, 2);
  assert.equal(dataOf(2).$meta.raw_hash, U.hashText(U.normalizeFloorBody("BODY_2 改过的正文。")));
  const ends = endsSince(n);
  assert.equal(ends[0].result, "stale");
  assert.equal(ends[1].kind, "stale_retry");
  assert.equal(ends[1].result, "written");
});

test("二3 身份核对:请求期间划到新 swipe,定向写回原格,用原格的覆盖层与正文;新格不动", async () => {
  await seedFloor2();
  assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_HAND"))).ok, true);
  const body0 = chat[2].mes;
  const n = env.eventsOf("grudge:status_sync_end").length;
  env.replies.push({
    content: block("世界.当前地点 = PLACE_SW"),
    before: () => {
      const m = chat[2];
      m.swipes.push("BODY_2B 另一个回复。");
      m.swipe_info.push({ send_date: "SD_2B" });
      m.variables.push({});
      m.swipe_id = 1;
      m.mes = m.swipes[1];
      m.send_date = "SD_2B";
    },
  });
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  const d0 = dataOf(2, 0);
  assert.equal(d0.世界.当前地点, "PLACE_SW");
  assert.equal(d0.世界.天气, "W_HAND", "原格覆盖层照常重放");
  assert.equal(d0.$meta.raw_hash, U.hashText(U.normalizeFloorBody(body0)), "身份取原格正文");
  assert.equal(d0.$meta.swipe_id, 0);
  assert.equal(dataOf(2, 1), undefined, "新格不动");
  assert.equal(endsSince(n)[0].result, "swipe_writeback");
});

test("二3 身份核对:请求期间切了聊天,结果丢弃不写", async () => {
  baseChat();
  const n = env.eventsOf("grudge:status_sync_end").length;
  env.replies.push({ content: block("世界.当前地点 = PLACE_GONE"), before: () => (env.ctx.chatId = "CHAT_OTHER") });
  try {
    assert.equal(await env.hold(SL.triggerStatusUpdate(2)), false);
  } finally {
    env.ctx.chatId = "CHAT_A";
  }
  assert.equal(dataOf(2), undefined);
  assert.equal(endsSince(n)[0].result, "stale");
});

test("二3 身份核对:请求期间快照对象被别的写入换掉,终算以新快照为本楼现状同步重算", async () => {
  await seedFloor2();
  const before = dataOf(2);
  env.replies.push({
    content: block("世界.当前地点 = PLACE_D"),
    before: () => {
      const next = structuredClone(before);
      next.世界.天气 = "W_CONC";
      next.$meta.overlay = { ...(next.$meta.overlay || {}), "世界.天气": { v: "W_CONC", del: false, src: "你", at: "2026-01-01T00:00:00.000Z", rev: 2 } };
      next.$meta.rev = 2;
      chat[2].variables[0] = { ...chat[2].variables[0], grudge_data: next };
    },
  });
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  const d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_D");
  assert.equal(d.世界.天气, "W_CONC", "新快照的覆盖层参与终算");
  assert.equal(d.$meta.rev, 3, "修订号接着新快照往上加");
});

// ================================================================== 二 4 幽灵斩杀与生命周期(经真实 index.js 的监听器)

const emit = (name, ...args) => env.hold(env.emitSt(name, ...args));
const setPipeline = (p) => (env.cardExtensions.grudge_status_pipeline = p);
const V6_OK = (weather) => JSON.stringify({ updates: { 世界: { 天气: weather } } });

// 换一整段聊天并按酒馆顺序发 chat_id_changed(index.js 据此清倒计时、生成槽位、队列与令牌)
async function switchTo(chatId, messages) {
  env.ctx.chatId = chatId;
  env.resetChat(messages);
  await emit("chat_id_changed", chatId);
  CD.cancelCountdown({ silent: true });
  dom.toasts.length = 0;
}

// 一次主生成:开始 → 斜杠命令处理完 → 酒馆落地新楼(mutate)→ 结束
async function mainGen(type, mutate, { afterCommands = true } = {}) {
  await emit("generation_started", type, {}, false);
  if (afterCommands) await emit("GENERATION_AFTER_COMMANDS", type, {}, false);
  mutate?.();
  await emit("generation_ended");
}

function pushNewAi(body, vars) {
  chat.push(aiFloor({ mes: body, sendDate: `SD_${chat.length}`, vars: vars ? [vars] : undefined }));
}

// 右划落地:补齐 swipes、swipe_info、变量与正文。提示词模板克隆进新格的是前一条消息的变量
// (用户楼,生成开始时已净化),新格落地时没有自有快照
function swipeLand(idx, body) {
  const m = chat[idx];
  m.swipes.push(body);
  m.swipe_info.push({ send_date: `SD_${idx}_${m.swipes.length - 1}` });
  m.variables.push(structuredClone(chat[idx - 1]?.variables?.[0] ?? {}));
  m.swipe_id = m.swipes.length - 1;
  m.mes = body;
  m.send_date = m.swipe_info.at(-1).send_date;
}

test("二4 v7 normal:新楼上克隆来的快照与概览被清掉,再以前一楼为底座抽取", async () => {
  setPipeline("v7");
  await seedFloor2();
  const u2 = dataOf(2).$meta.floor_uid;
  chat.push(userFloor({ mes: "USER_INPUT_GAMMA" }));
  env.replies.push(block("世界.当前地点 = PLACE_NEW"));
  await mainGen("normal", () =>
    pushNewAi("BODY_4 新的回复。", { grudge_data: structuredClone(dataOf(2)), grudge_brief: { v: 1, text: "BRIEF_CLONE", to: u2 } }),
  );
  await env.hold(env.waitFor(() => dataOf(4)?.世界?.当前地点 === "PLACE_NEW"));
  const d = dataOf(4);
  assert.notEqual(d.$meta.floor_uid, u2, "新楼另发楼级 id");
  assert.equal(d.$meta.base_uid, u2);
  assert.equal(slot(4).grudge_brief, undefined, "克隆来的概览被删");
  assert.ok(incidentsOf("status_ghost_kill").some((i) => i.extra?.pipeline === "v7" && i.extra?.cls === "clone"));
  assert.equal(SL.getStatusBusyInfo().armed.active, false);
});

test("二4 v7 swipe:新格写种子继承原格的锁,首次抽取后锁进本楼;续写后重抽锁与覆盖层仍在", async () => {
  setPipeline("v7");
  await seedFloor2();
  const c = await commit();
  assert.equal((await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(2) }))).ok, true);
  const u2 = dataOf(2).$meta.floor_uid;
  // 右划:酒馆先把 swipe_id 指到还没开格的新下标,再发 GENERATION_STARTED
  chat[2].swipe_id = 1;
  env.replies.push(block("世界.当前地点 = PLACE_SW1", "女性角色.CHAR_F1.基本设定 = BASE_TRY"));
  await emit("generation_started", "swipe", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "swipe", {}, false);
  chat[2].swipe_id = 0;
  swipeLand(2, "BODY_2B 新的一格。");
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2, 1)?.世界?.当前地点 === "PLACE_SW1"));
  const d1 = dataOf(2, 1);
  assert.equal(d1.$meta.floor_uid, u2, "同一楼各格共用楼级 id");
  assert.equal(slot(2, 1).grudge_seed, undefined, "种子随首次写入消费");
  assert.equal(d1.$meta.origin?.kind, "swipe", "种子的来源记录转进本楼");
  assert.equal(d1.$meta.origin?.from_swipe, 0);
  assert.equal(d1.$meta.origin?.from_floor_uid, u2);
  assert.ok(d1.$meta.locks["女性角色.CHAR_F1.基本设定"], "种子锁转进本楼");
  assert.equal(d1.女性角色.CHAR_F1.基本设定, "BASE_F1", "锁拦下模型改写");
  assert.ok(d1.$meta.lock_ops.some((o) => o.k === "女性角色.CHAR_F1.基本设定" && o.op === "lock"));
  assert.equal(dataOf(2, 0).世界.当前地点, "PLACE_B", "原格不动");
  // 手改一处后续写:不删数据,正文变了就重抽,锁与手改都在
  assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_HAND"))).ok, true);
  env.replies.push(block("世界.当前地点 = PLACE_CONT", "女性角色.CHAR_F1.基本设定 = BASE_TRY2"));
  await emit("generation_started", "continue", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "continue", {}, false);
  assert.ok(dataOf(2, 1), "续写期间数据还在");
  chat[2].mes = `${chat[2].mes}续写的部分。`;
  chat[2].swipes[1] = chat[2].mes;
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2, 1)?.世界?.当前地点 === "PLACE_CONT"));
  const d2 = dataOf(2, 1);
  assert.equal(d2.世界.天气, "W_HAND");
  assert.equal(d2.女性角色.CHAR_F1.基本设定, "BASE_F1");
  assert.ok(d2.$meta.locks["女性角色.CHAR_F1.基本设定"]);
  assert.equal(d2.$meta.raw_hash, U.hashText(U.normalizeFloorBody(chat[2].mes)));
});

test("二4 v7 regenerate:新楼继承旧楼的锁,旧楼的手改可一键带入", async () => {
  setPipeline("v7");
  await seedFloor2();
  assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_HAND"))).ok, true);
  const c = await commit();
  assert.equal((await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(2) }))).ok, true);
  const u2 = dataOf(2).$meta.floor_uid;
  env.replies.push(block("世界.当前地点 = PLACE_RG", "女性角色.CHAR_F1.基本设定 = BASE_TRY"));
  await mainGen("regenerate", () => {
    chat.pop();
    pushNewAi("BODY_2R 重新生成的回复。");
  });
  await env.hold(env.waitFor(() => dataOf(2)?.世界?.当前地点 === "PLACE_RG"));
  const d = dataOf(2);
  assert.notEqual(d.$meta.floor_uid, u2, "重生成的新楼另发楼级 id");
  assert.ok(d.$meta.locks["女性角色.CHAR_F1.基本设定"], "锁从旧楼继承");
  assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1");
  assert.equal(d.世界.天气, "W_A", "手改不自动套用");
  assert.equal(d.$meta.origin?.from_floor_uid, u2);
  assert.equal(d.$meta.origin?.overlay_count, 1);
  const r = await env.hold(c.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(dataOf(2).世界.天气, "W_HAND", "一键带入");
  assert.equal(dataOf(2).$meta.origin.carried, true);
});

test("二4 quiet 与 impersonate:不斩杀、不抽取;倒计时期间发生时暂停、结束后恢复并照常抽取", async () => {
  setPipeline("v7");
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_INPUT_Q" }), aiFloor({ mes: "BODY_4 等待同步。", sendDate: "SD_4" }));
  statusCfg().update_management = { panel_enabled: true };
  try {
    await env.hold(SL.handleStatusUpdate());
    assert.equal(CD.getCountdownState().active, true);
    for (const side of ["quiet", "impersonate"]) {
      await emit("generation_started", side, { quiet_prompt: "Q" }, false);
      const st = CD.getCountdownState();
      assert.equal(st.paused, true, `${side} 期间暂停`);
      assert.ok(st.reasons.some((r) => r.startsWith("gen_side:")));
      await emit("generation_ended");
      assert.equal(CD.getCountdownState().paused, false, `${side} 结束恢复`);
      assert.equal(CD.getCountdownState().active, true);
    }
    assert.equal(env.requests.length, 0, "旁路生成不触发抽取");
    assert.equal(dataOf(4), undefined);
    env.replies.push(block("世界.当前地点 = PLACE_Q"));
    CD.fireCountdown();
    await env.hold(env.waitFor(() => dataOf(4)?.世界?.当前地点 === "PLACE_Q"));
  } finally {
    CD.cancelCountdown({ silent: true });
    statusCfg().update_management = { panel_enabled: false };
  }
});

for (const pipeline of ["v7", "v6"]) {
  test(`二4 主生成流式期间插入不发结束事件的 quiet:主生成结束后倒计时照常开出、不以 gen_side 暂停,连续三轮(${pipeline} 卡)`, async () => {
    setPipeline(pipeline);
    try {
      await switchTo(`CHAT_PAR_${pipeline}`, [
        aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: pipeline === "v7" ? v7snap(U0, BIZ0()) : BIZ0() }] }),
      ]);
      statusCfg().update_management = { panel_enabled: true };
      for (let round = 1; round <= 3; round++) {
        chat.push(userFloor({ mes: `USER_INPUT_R${round}` }));
        await emit("generation_started", "normal", {}, false);
        await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
        // 与主流式并行的 quiet:酒馆在 unblockGeneration 里提前返回,永远不发结束事件
        await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
        pushNewAi(`BODY_R${round} 第${round}轮回复。`);
        await emit("generation_ended");
        const st = CD.getCountdownState();
        assert.equal(st.active, true, `第 ${round} 轮倒计时开出`);
        assert.equal(st.paused, false, `第 ${round} 轮不暂停:${JSON.stringify(st.reasons)}`);
        assert.equal(st.total, 5);
        assert.equal(GL.isSideGenerationActive(Date.now()), null);
        const idx = chat.length - 1;
        env.replies.push(pipeline === "v7" ? block(`世界.天气 = W_R${round}`) : V6_OK(`W_R${round}`));
        CD.fireCountdown();
        await env.hold(env.waitFor(() => dataOf(idx)?.世界?.天气 === `W_R${round}`));
      }
    } finally {
      CD.cancelCountdown({ silent: true });
      statusCfg().update_management = { panel_enabled: false };
      setPipeline("v7");
    }
  });
}

test("二4 主生成组装提示词期间结束的 quiet:不斩杀、不抽取、不提前结束主槽;主生成真正结束时照常处理", async () => {
  setPipeline("v7");
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_INPUT_ASM" }));
  await emit("generation_started", "normal", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
  await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
  await emit("generation_ended"); // 主生成还没有产出:记给旁路
  assert.equal(env.requests.length, 0);
  assert.equal(GL.getGenerationCtx().phase, "started", "主槽保持 started");
  env.replies.push(block("世界.当前地点 = PLACE_ASM"));
  pushNewAi("BODY_4 组装后的回复。", { grudge_data: structuredClone(dataOf(2)) });
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(4)?.世界?.当前地点 === "PLACE_ASM"));
  assert.notEqual(dataOf(4).$meta.floor_uid, dataOf(2).$meta.floor_uid, "克隆被清后重抽");
});

test("二4 状态功能关时不斩杀(v6 卡);v6 卡的原斩杀行为回归", async () => {
  setPipeline("v6");
  try {
    await switchTo("CHAT_V6KILL", [aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: BIZ0() }] }), userFloor({ mes: "USER_V6" })]);
    statusCfg().status_enabled = false;
    await mainGen("normal", () => pushNewAi("BODY_2 回复。", { grudge_data: BIZ0() }));
    assert.ok(dataOf(2), "状态功能关时不斩杀");
    assert.equal(env.requests.length, 0);
    statusCfg().status_enabled = true;
    chat.push(userFloor({ mes: "USER_V6_B" }));
    env.replies.push(V6_OK("W_V6"));
    await mainGen("normal", () => pushNewAi("BODY_4 回复。", { grudge_data: BIZ0() }));
    await env.hold(env.waitFor(() => dataOf(4)?.世界?.天气 === "W_V6"));
    assert.equal(dataOf(4).$meta.pipeline, "v6");
    assert.ok(incidentsOf("status_ghost_kill").some((i) => i.extra?.pipeline === "v6"), "斩杀前记诊断");
  } finally {
    statusCfg().status_enabled = true;
    setPipeline("v7");
  }
});

test("二4 停止竞态:酒馆先发结束、后发停止时,本次不斩杀、不抽取", async () => {
  setPipeline("v7");
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_STOP" }));
  await emit("generation_started", "normal", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
  pushNewAi("BODY_4 半截", { grudge_data: structuredClone(dataOf(2)) });
  const p = env.emitSt("generation_ended");
  await emit("generation_stopped");
  await env.hold(p);
  await env.sleep(30);
  assert.equal(env.requests.length, 0, "不抽取");
  assert.equal(dataOf(4), undefined, "判定为克隆的数据照样清掉(非破坏性)");
  assert.ok(dataOf(2), "前一楼不动");
});

test("二4 armed:六条早退路径(quiet、impersonate、停止、swipe 失败回退、完整性不过、斜杠命令中止)之后都不阻塞写入", async () => {
  setPipeline("v7");
  await seedFloor2();
  const writable = (why) => {
    assert.equal(SL.getStatusBusyInfo().armed.active, false, `${why}:armed 已清`);
    const g = SL.isFloorWriteBlocked(2, { mode: "latest" });
    assert.equal(g.blocked, false, `${why}:${JSON.stringify(g)}`);
  };
  for (const side of ["quiet", "impersonate"]) {
    await emit("generation_started", side, {}, false);
    await emit("generation_ended");
    writable(side);
  }
  // 停止
  chat.push(userFloor({ mes: "USER_ARM" }));
  await emit("generation_started", "normal", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
  await emit("generation_stopped");
  await emit("generation_ended");
  writable("停止");
  chat.pop();
  // swipe 失败回退:内容没变
  chat[2].swipe_id = 1;
  await emit("generation_started", "swipe", {}, false);
  chat[2].swipe_id = 0;
  await emit("generation_ended");
  writable("swipe 失败回退");
  // 完整性不过:新楼正文像被截断
  chat.push(userFloor({ mes: "USER_ARM2" }));
  await mainGen("normal", () => pushNewAi("BODY_TRUNCATED_WITHOUT_END"));
  writable("完整性不过");
  assert.equal(env.requests.length, 0);
  chat.splice(3);
  // 斜杠命令中止:没有 after_commands,也没有新楼
  chat.push(userFloor({ mes: "/abort" }));
  await mainGen("normal", null, { afterCommands: false });
  writable("斜杠命令中止");
  assert.equal(env.requests.length, 0);
  chat.splice(3);
  assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_AFTER_ARM"))).ok, true, "写入照常");
});

// ================================================================== 二 5 写入口(设置页按钮走真实 status.js 处理函数)

globalThis.confirm = () => true;
// 状态页的确认框改用面板的 kit.confirm(删除楼层状态、写入校准结果、手动同步都会先问):测试里一律答"确定"
globalThis.__gmAutoDialog = () => true;
const { $, fire } = dom;

// 设置页刷新一次:第一次调用画整页,之后按"切聊天"的口径只刷新本卡 / 本聊天的部分(编辑态收起、
// 楼层选择清空、本卡暂存重读),并清掉上一轮的片段登记
function openSettings() {
  S.initStatusSettings();
  dom.htmlJqs.length = 0;
  dom.toasts.length = 0;
}

async function yamlEditOpen() {
  await fire("#grudge-btn-edit-status");
  return JSON.parse($("#status-yaml-content").val());
}
async function yamlEditConfirm(view) {
  $("#status-yaml-content").val(JSON.stringify(view));
  await fire("#btn-confirm-status");
}

// 楼层管理器:打开、选楼(按列表项里的楼号)
async function historySelect(idx) {
  dom.htmlJqs.length = 0;
  await fire("#btn-open-history-modal");
  const item = dom.htmlJqs.find((x) => /gm-st-hist-item/.test(x.html) && new RegExp(`data-floor="${idx}"`).test(x.html));
  assert.ok(item, `楼层管理器里没有第 ${idx} 楼:${dom.htmlJqs.map((x) => x.html.slice(0, 60)).join(" | ")}`);
  // 列表项按楼号去重(处理函数万一叠加时同一楼会列出几遍)
  lastListed = [
    ...new Set(
      dom.htmlJqs.filter((x) => /gm-st-hist-item/.test(x.html)).map((x) => Number(x.html.match(/data-floor="(\d+)"/)?.[1])),
    ),
  ].sort((a, b) => a - b);
  assert.ok(new RegExp(`第 ${idx} 楼`).test(item.html), "列表项写楼号");
  for (const f of item.jq.__st.handlers.click || []) await f({ preventDefault() {} });
  return JSON.parse($("#hist-yaml-content").val());
}
// 最近一次打开楼层管理器时列出的楼号
let lastListed = [];
const historyListed = () => lastListed;

test("二5 YAML 编辑器:差分进覆盖层、保留 $meta;会话登记与注销", async () => {
  await seedFloor2();
  openSettings();
  const shown = await yamlEditOpen();
  assert.equal(shown.世界.当前地点, "PLACE_B");
  assert.equal(shown.$meta, undefined, "编辑框不含系统根");
  const busy = SL.getStatusBusyInfo();
  assert.equal(busy.editing.length, 1);
  assert.equal(busy.editing[0].msgId, 2);
  const before = dataOf(2).$meta;
  shown.世界.天气 = "W_YAML";
  await yamlEditConfirm(shown);
  const d = dataOf(2);
  assert.equal(d.世界.天气, "W_YAML", JSON.stringify(dom.toasts));
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.$meta.floor_uid, before.floor_uid, "楼级 id 不变");
  assert.equal(d.$meta.base_uid, before.base_uid);
  assert.ok(d.$meta.rev > before.rev);
  assert.ok(d.$meta.overlay["世界.天气"], "改动记进覆盖层");
  assert.equal(SL.getStatusBusyInfo().editing.length, 0);
});

test("二5 YAML 编辑器:最新 AI 楼还没有快照时显示并写入最新状态楼;该楼不生成快照", async () => {
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_Y" }), aiFloor({ mes: "BODY_4 尚未同步。", sendDate: "SD_4" }));
  openSettings();
  const shown = await yamlEditOpen();
  assert.ok(dom.toasts.some((t) => t.msg.includes("第 2 楼")), JSON.stringify(dom.toasts));
  shown.世界.天气 = "W_INHERIT_EDIT";
  await yamlEditConfirm(shown);
  assert.equal(dataOf(2).世界.天气, "W_INHERIT_EDIT");
  assert.equal(dataOf(4), undefined, "最新 AI 楼不因编辑生成零变更快照");
  // 之后对 4 楼的抽取以编辑后的 2 楼为底座
  assert.equal(await extract(4, block("世界.当前地点 = PLACE_4")), true);
  assert.equal(dataOf(4).世界.天气, "W_INHERIT_EDIT");
});

test("二5 YAML 编辑器:打开后快照被重新提取改写,确认被拒并保留草稿;取消后会话注销", async () => {
  await seedFloor2();
  openSettings();
  const shown = await yamlEditOpen();
  env.replies.push(block("世界.当前地点 = PLACE_RE"));
  assert.equal(await env.hold(SL.triggerManualSync()), true);
  shown.世界.天气 = "W_LOST";
  await yamlEditConfirm(shown);
  assert.equal(dataOf(2).世界.天气, "W_A", "拒写");
  assert.equal(dataOf(2).世界.当前地点, "PLACE_RE");
  assert.ok(dom.toasts.some((t) => t.level === "warning" && /已被其他写入改变|数据已被/.test(t.msg)), JSON.stringify(dom.toasts));
  assert.ok($("#status-yaml-content").val().includes("W_LOST"), "草稿保留");
  assert.equal(SL.getStatusBusyInfo().editing.length, 1, "会话仍在");
  await fire("#btn-cancel-status");
  assert.equal(SL.getStatusBusyInfo().editing.length, 0);
});

test("二5 楼层管理器:只列自有快照楼;旧楼保存只订正本楼", async () => {
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_H" }), aiFloor({ mes: "BODY_4 同步过。", sendDate: "SD_4" }));
  assert.equal(await extract(4, block("世界.天气 = W_4")), true);
  // 6 楼的变量是提示词模板克隆来的(与 4 楼同一楼级 id):不列
  chat.push(userFloor({ mes: "USER_H2" }), aiFloor({ mes: "BODY_6 克隆。", sendDate: "SD_6", vars: [{ grudge_data: structuredClone(dataOf(4)) }] }));
  const u2 = dataOf(2).$meta.floor_uid;
  openSettings();
  const shown = await historySelect(0);
  assert.deepEqual(historyListed(), [0, 2, 4]);
  assert.equal(shown.世界.当前地点, "PLACE_A");
  await fire("#btn-hist-edit");
  assert.equal(SL.getStatusBusyInfo().editing[0]?.mode, "old");
  shown.世界.当前地点 = "PLACE_OLD_FIX";
  $("#hist-yaml-content").val(JSON.stringify(shown));
  await fire("#btn-hist-confirm");
  assert.equal(dataOf(0).世界.当前地点, "PLACE_OLD_FIX", JSON.stringify(dom.toasts));
  assert.equal(dataOf(0).$meta.floor_uid, U0);
  assert.equal(dataOf(2).世界.当前地点, "PLACE_B", "后面的楼不动");
  assert.equal(dataOf(2).$meta.floor_uid, u2);
  assert.equal(dataOf(4).世界.当前地点, "PLACE_B");
  assert.equal(SL.getStatusBusyInfo().editing.length, 0);
});

test("二5 楼层管理器删除:只清业务数据、留 cleared 种子,该楼退回继承;下一次抽取沿用它的锁", async () => {
  await seedFloor2();
  const c = await commit();
  assert.equal((await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(2) }))).ok, true);
  const u2 = dataOf(2).$meta.floor_uid;
  statusCfg().brief_enabled = true;
  slot(2).grudge_brief = { v: 1, text: "BRIEF_KEEP", to: u2 };
  try {
    openSettings();
    await historySelect(2);
    await fire("#btn-hist-delete");
    assert.equal(dataOf(2), undefined, JSON.stringify(dom.toasts));
    const seed = slot(2).grudge_seed;
    assert.equal(seed?.kind, "cleared");
    assert.equal(seed.floor_uid, u2);
    assert.ok(seed.lock_ops.some((o) => o.k === "女性角色.CHAR_F1.基本设定"));
    assert.equal(slot(2).grudge_brief?.text, "BRIEF_KEEP", "概览保留");
    chat.push(userFloor({ mes: "USER_D" }), aiFloor({ mes: "BODY_4 删后的新楼。", sendDate: "SD_4" }));
    assert.equal(await extract(4, block("女性角色.CHAR_F1.基本设定 = BASE_TRY", "世界.天气 = W_4")), true);
    const d = dataOf(4);
    assert.equal(d.$meta.base_uid, U0, "2 楼退回继承,底座是 0 楼");
    assert.equal(d.世界.当前地点, "PLACE_A");
    assert.ok(d.$meta.locks["女性角色.CHAR_F1.基本设定"], "被跳过的 cleared 种子的锁并入");
    assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1");
  } finally {
    delete statusCfg().brief_enabled;
  }
});

test("二5 GC:预览出结果框;手改结果框后写入(GC 在前、你的差分在后);近期目标挂回;删真角色转永久退场", async () => {
  statusCfg().enabled_modules = ["近期目标"];
  try {
    await seedFloor2();
    chat[2].variables[0].grudge_data = structuredClone(dataOf(2));
    // 用户在面板手加的一行近期目标(GC 视图看不到它,写回时要原样留着)
    const c = await commit();
    const addGoal = await env.hold(
      c.commitFloorOps({
        msgId: 2,
        mode: "latest",
        ops: [
          { kind: "set", segs: ["近期目标", "GOAL_ROW", "目标"], item: null, value: "GOAL_TEXT", line: 0, raw: "", source: "你", flags: {} },
          { kind: "add", segs: ["近期目标", "GOAL_ROW", "锚词"], item: null, value: "锚词占位", line: 0, raw: "", source: "你", flags: {} },
        ],
        expect: expectOf(2),
      }),
    );
    assert.equal(addGoal.ok, true, JSON.stringify(addGoal));
    assert.equal(dataOf(2).近期目标?.GOAL_ROW?.目标, "GOAL_TEXT");
    openSettings();
    env.replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_GC" }, 女性角色: { CHAR_F1: null } }));
    await fire("#btn-gc-execute");
    const shown = JSON.parse($("#gc-result-content").val());
    assert.equal(shown.世界.当前地点, "PLACE_GC", JSON.stringify(dom.toasts));
    assert.equal(shown.近期目标, undefined, "GC 视图不含近期目标");
    assert.equal(SL.getStatusBusyInfo().gcPending.active, true);
    assert.equal(dataOf(2).世界.当前地点, "PLACE_B", "写入前不动");
    shown.世界.天气 = "W_GC_HAND";
    $("#gc-result-content").val(JSON.stringify(shown));
    await fire("#btn-gc-apply");
    const d = dataOf(2);
    assert.equal(d.世界.当前地点, "PLACE_GC", JSON.stringify(dom.toasts));
    assert.equal(d.世界.天气, "W_GC_HAND", "结果框手改一并写入");
    assert.equal(d.近期目标?.GOAL_ROW?.目标, "GOAL_TEXT", "近期目标挂回");
    assert.ok(d.女性角色.CHAR_F1, "真角色不删");
    assert.equal(d.女性角色.CHAR_F1.在场追踪.状态, "永久退场");
    assert.ok(d.$meta.pending_delete.some((p) => String(p.k).includes("CHAR_F1")), "登记待确认删除");
    assert.equal(SL.getStatusBusyInfo().gcPending.active, false, "写入后清 GC 待写");
  } finally {
    delete statusCfg().enabled_modules;
  }
});

test("二5 GC:结果框的放弃、切聊天都作废令牌并清 GC 待写", async () => {
  await seedFloor2();
  openSettings();
  env.replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_GC_X" } }));
  await fire("#btn-gc-execute");
  assert.equal(SL.getStatusBusyInfo().gcPending.active, true);
  await fire("#btn-gc-discard");
  assert.equal(SL.getStatusBusyInfo().gcPending.active, false);
  assert.equal(CD.getCountdownState().paused, false);
  env.replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_GC_Y" } }));
  await fire("#btn-gc-execute");
  assert.equal(SL.getStatusBusyInfo().gcPending.active, true);
  const saved = chat.slice();
  await switchTo("CHAT_GC_SWITCH", [aiFloor({ mes: "OTHER_CHAT" })]);
  await env.sleep(10);
  assert.equal(SL.getStatusBusyInfo().gcPending.active, false, "切聊天清 GC 待写");
  assert.equal(saved[2].variables[0].grudge_data.世界.当前地点, "PLACE_B", "原聊天不写");
  env.ctx.chatId = "CHAT_A";
});

test("二5 开场白预设:没有快照的第 0 楼建首份快照(来源 预设)", async () => {
  env.resetChat([aiFloor({ mes: "GREETING_TEXT", sendDate: "SD_0" })]);
  const origGet = env.TavernHelper.getCharData;
  env.TavernHelper.getCharData = () => ({ first_mes: "GREETING_TEXT", data: { alternate_greetings: [] } });
  env.cardExtensions.grudge_greeting_presets = { 0: { 世界: { 当前地点: "PLACE_G" } } };
  try {
    await env.hold(SL.handleGreetingSwipe(true));
    const d = dataOf(0);
    assert.equal(d?.世界?.当前地点, "PLACE_G", JSON.stringify(chat[0].variables));
    assert.match(d.$meta.floor_uid, /^f[0-9a-f]{12}$/);
    assert.ok(Object.values(d.$meta.changes_src).includes("p"), "来源记 预设");
  } finally {
    env.TavernHelper.getCharData = origGet;
    delete env.cardExtensions.grudge_greeting_presets;
  }
});

test("二5 基线重置:确定性预览,确认后按令牌提交(来源 重置);清理废弃字段先预览再提交", async () => {
  await seedFloor2();
  // 离场角色的瞬时字段在基线重置范围内
  const d0 = structuredClone(dataOf(2));
  d0.女性角色.CHAR_F1.在场追踪 = { 状态: "离场" };
  d0.女性角色.CHAR_F1.身体状态 = "BODY_STATE_A";
  d0.世界.事件追踪 = "LEGACY_EVENTS";
  chat[2].variables[0].grudge_data = d0;
  openSettings();
  env.requests.length = 0;
  const p = fire("#btn-directive-baseline", "click", true);
  // 状态页的预览确认框(新面板样式,挂在 body 下)
  const modal = await dom.waitModal((c) => String(c.className).includes("gm-st-dialog"));
  assert.ok(modal, JSON.stringify(dom.toasts));
  assert.match(modal.textContent, /身体状态/);
  assert.match(modal.textContent, /一键重置临时状态/, "标题用新名字");
  const ok = dom.buttonIn(modal, "确认写入");
  assert.ok(ok && !ok.disabled);
  ok.fire("click");
  await env.hold(p);
  const d = dataOf(2);
  assert.equal(d.女性角色.CHAR_F1.身体状态, undefined, JSON.stringify(dom.toasts));
  assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1");
  assert.ok(Object.values(d.$meta.changes_src).includes("r"), "来源记 重置");
  assert.equal(env.requests.length, 0, "基线重置不调模型");
  modal.remove();
  // 清理废弃字段
  const c = await commit();
  const reg = REG.buildEffectiveRegistry({ activeModules: [] });
  const ops = ENG.buildDeprecatedCleanupOps(dataOf(2), reg);
  assert.ok(ops.some((o) => o.segs.join(".") === "世界.事件追踪"));
  const pre = await env.hold(c.previewDirect({ msgId: 2, mode: "latest", ops, source: "你", purpose: "cleanup", expect: expectOf(2) }));
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(dataOf(2).世界.事件追踪, "LEGACY_EVENTS", "预览不写");
  const res = await env.hold(c.commitPreviewToken(pre.token));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(dataOf(2).世界.事件追踪, undefined);
  assert.equal(dataOf(2).世界.当前地点, "PLACE_B");
});

// ================================================================== 二 6 指令

// 在串行锁上挂一个一直占着的预览,返回放锁函数与它的 Promise
function holdLock() {
  let release;
  const gate = new Promise((r) => (release = r));
  const held = SL.runLockedPreview(() => gate);
  return { release: () => release("done"), held };
}

test("二6 指令预览:不排队,锁被占直接返回 busy,不请求模型", async () => {
  await seedFloor2();
  const lock = holdLock();
  try {
    const pre = await SL.triggerDirectiveUpdate("DIRECTIVE_BUSY", { preview: true });
    assert.equal(pre.ok, false);
    assert.equal(pre.code, "busy");
    assert.equal(SL.getStatusBusyInfo().queued.length, 0, "预览不排队");
  } finally {
    lock.release();
    await lock.held;
  }
  assert.equal(env.requests.length, 0);
});

test("二6 预览在自己持有的串行锁内过闸门:指令预览、模块初始化、GC 预览都不被拦成 blocked_extracting;armed 仍会拦下", async () => {
  await seedFloor2();
  statusCfg().enabled_modules = ["地点簿"];
  try {
    const r = await runner();
    const c = await commit();
    env.replies.push(block("世界.天气 = W_DP"));
    const dp = await env.hold(SL.runLockedPreview(({ lockToken }) => r.runDirectivePreview({ text: "DIRECTIVE_P", lockToken })));
    assert.equal(dp.ok, true, JSON.stringify(dp));
    assert.ok(dp.token);
    c.cancelPreviewToken(dp.token);
    env.replies.push(block("地点簿.PLACE_A.类型 = 公共", "地点簿.PLACE_A.重要度 = 普通", "地点簿.PLACE_A.描述 = DESC_PA"));
    const mi = await env.hold(SL.runLockedPreview(({ lockToken }) => r.runModuleInit({ module: "地点簿", lockToken })));
    assert.equal(mi.ok, true, JSON.stringify(mi));
    c.cancelPreviewToken(mi.token);
    env.replies.push(JSON.stringify({ 世界: { 天气: "W_GCP" } }));
    const gp = await env.hold(SL.runLockedPreview(({ lockToken }) => r.runGcPreview({ lockToken })));
    assert.equal(gp.ok, true, JSON.stringify(gp));
    c.cancelPreviewToken(gp.token);
    assert.equal(SL.getStatusBusyInfo().gcPending.active, false);
    // 主生成刚结束、还没交接(armed):照样拦下
    const t = SL.armStatusSync();
    try {
      const n = env.requests.length;
      const blocked = await env.hold(SL.runLockedPreview(({ lockToken }) => r.runDirectivePreview({ text: "DIRECTIVE_ARMED", lockToken })));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, "blocked_extracting");
      assert.equal(env.requests.length, n, "被拦下时不请求模型");
    } finally {
      SL.disarmStatusSync(t);
    }
    assert.equal(dataOf(2).世界.天气, "W_A", "预览都不写");
  } finally {
    delete statusCfg().enabled_modules;
  }
});

test("二6 指令:预览后按令牌提交不再调模型;预览期间最新状态楼被改写则提交被拒", async () => {
  await seedFloor2();
  const c = await commit();
  env.replies.push(block("世界.天气 = W_DIR1"));
  const pre = await env.hold(SL.triggerDirectiveUpdate("DIRECTIVE_ONE", { preview: true }));
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.ok(promptOf(env.requests[0]).includes("DIRECTIVE_ONE"), "指令原文进 <user_input>");
  const res = await env.hold(c.commitPreviewToken(pre.token));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(env.requests.length, 1, "提交不再调模型");
  assert.equal(dataOf(2).世界.天气, "W_DIR1");
  assert.ok(Object.values(dataOf(2).$meta.changes_src).includes("d"), "来源记 指令");
  // 预览 → 期间手改换掉快照 → 提交被拒
  env.replies.push(block("世界.天气 = W_DIR2"));
  const pre2 = await env.hold(SL.triggerDirectiveUpdate("DIRECTIVE_TWO", { preview: true }));
  assert.equal(pre2.ok, true);
  assert.equal((await handEdit(2, (v) => (v.世界.当前地点 = "PLACE_MID"))).ok, true);
  const res2 = await env.hold(c.commitPreviewToken(pre2.token));
  assert.equal(res2.ok, false);
  assert.ok(["data_changed", "token_mismatch"].includes(res2.code), res2.code);
  assert.equal(dataOf(2).世界.天气, "W_DIR1");
  assert.equal(dataOf(2).世界.当前地点, "PLACE_MID");
});

test("二6 排队的非预览指令:保留参数、轮到时持锁预览并自动提交;排在它之后的自动抽取读到指令结果", async () => {
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_QD" }), aiFloor({ mes: "BODY_4 等指令。", sendDate: "SD_4" }));
  const lock = holdLock();
  const directive = SL.triggerDirectiveUpdate("DIRECTIVE_QUEUED");
  SL.triggerStatusUpdate(4);
  const busy = SL.getStatusBusyInfo();
  assert.deepEqual(busy.queued.map((q) => q.kind), ["directive", "auto"]);
  env.replies.push(block("世界.天气 = W_QD"), block("世界.当前地点 = PLACE_AFTER"));
  lock.release();
  await lock.held;
  assert.equal(await env.hold(directive), true, JSON.stringify(dom.toasts));
  await env.hold(env.waitFor(() => dataOf(4)?.世界?.当前地点 === "PLACE_AFTER"));
  assert.equal(dataOf(2).世界.天气, "W_QD", "指令写在最新状态楼");
  assert.ok(promptOf(env.requests[0]).includes("DIRECTIVE_QUEUED"));
  assert.ok(promptOf(env.requests[1]).includes("W_QD"), "之后的抽取以指令结果为底座");
  assert.equal(dataOf(4).世界.天气, "W_QD");
  const ends = env.eventsOf("grudge:status_sync_end");
  const dirEnd = ends.find((e) => e.kind === "directive");
  assert.equal(dirEnd.result, "written");
});

// ================================================================== 二 7 队列与倒计时

// 0 楼(v7 快照)· 1 用户 · 2 AI(已抽)· 3 用户 · 4 AI(还没有快照)
async function fourFloors() {
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_INPUT_4" }), aiFloor({ mes: "BODY_4 新楼正文。", sendDate: "SD_4" }));
}

test("二7 队列:排队条目带 chatId 与消息对象;切聊天后丢弃,不请求", async () => {
  await fourFloors();
  const lock = holdLock();
  assert.equal(await SL.triggerStatusUpdate(4), false);
  const q = SL.getStatusBusyInfo().queued;
  assert.equal(q.length, 1);
  assert.equal(q[0].chatId, "CHAT_A");
  assert.equal(q[0].msgRef, chat[4]);
  assert.equal(env.eventsOf("grudge:status_sync_queued").at(-1).chatId, "CHAT_A");
  const saved = chat.slice();
  await switchTo("CHAT_Q_OTHER", [aiFloor({ mes: "OTHER" })]);
  assert.equal(SL.getStatusBusyInfo().queued.length, 0, "切聊天即丢弃");
  lock.release();
  await lock.held;
  await env.sleep(30);
  assert.equal(env.requests.length, 0);
  assert.equal(saved[4].variables[0].grudge_data, undefined);
  env.ctx.chatId = "CHAT_A";
});

test("二7 队列:删中间楼后条目按消息对象重新定位;v7 普通排队补跑改为最新 AI 楼", async () => {
  await fourFloors();
  const target = chat[2];
  let lock = holdLock();
  // 过期补跑保留原目标:删掉 1 楼后它在下标 1
  SL.triggerStatusUpdate(2, { staleRetry: true, kind: "stale_retry" });
  chat.splice(1, 1);
  env.replies.push(block("世界.天气 = W_RELOC"));
  lock.release();
  await lock.held;
  await env.hold(env.waitFor(() => target.variables[0].grudge_data?.世界?.天气 === "W_RELOC"));
  assert.equal(chat[1], target);
  assert.equal(dataOf(3), undefined, "没写到别的楼上");
  // 普通条目:原目标已不是最新 AI 楼,改为最新 AI 楼
  await fourFloors();
  lock = holdLock();
  SL.triggerStatusUpdate(2);
  env.replies.push(block("世界.天气 = W_LATEST"));
  lock.release();
  await lock.held;
  await env.hold(env.waitFor(() => dataOf(4)?.世界?.天气 === "W_LATEST"));
  assert.equal(dataOf(2).世界.天气, "W_A", "原目标不重抽");
});

test("二7 倒计时:切聊天取消;删楼按消息对象重新定位,目标被删才取消", async () => {
  await fourFloors();
  statusCfg().update_management = { panel_enabled: true };
  try {
    await env.hold(SL.handleStatusUpdate());
    let st = CD.getCountdownState();
    assert.equal(st.active, true);
    assert.equal(st.msgId, 4);
    // 删掉中间的用户楼
    chat.splice(1, 1);
    await emit("message_deleted", chat.length);
    st = CD.getCountdownState();
    assert.equal(st.active, true);
    assert.equal(st.msgId, 3, "按消息对象改指向");
    // 删掉目标楼本身
    chat.splice(3, 1);
    await emit("message_deleted", chat.length);
    assert.equal(CD.getCountdownState().active, false, "目标被删则取消");
    // 切聊天
    await fourFloors();
    await env.hold(SL.handleStatusUpdate());
    assert.equal(CD.getCountdownState().active, true);
    await switchTo("CHAT_CD_OTHER", [aiFloor({ mes: "OTHER" })]);
    assert.equal(CD.getCountdownState().active, false, "切聊天取消");
    await env.sleep(30);
    assert.equal(env.requests.length, 0);
  } finally {
    CD.cancelCountdown({ silent: true });
    statusCfg().update_management = { panel_enabled: false };
    env.ctx.chatId = "CHAT_A";
  }
});

test("二7 倒计时:设置页 YAML 编辑期间暂停、收尾时恢复;用户切到别的回复后到点定向抽取原格", async () => {
  await fourFloors();
  statusCfg().update_management = { panel_enabled: true };
  try {
    await env.hold(SL.handleStatusUpdate());
    openSettings();
    await yamlEditOpen();
    let st = CD.getCountdownState();
    assert.equal(st.paused, true, "编辑期间暂停");
    assert.ok(st.reasons.some((r) => r.startsWith("panel_edit:")), JSON.stringify(st.reasons));
    await fire("#btn-cancel-status");
    assert.equal(CD.getCountdownState().paused, false, "取消编辑后恢复");
    // 倒计时期间用户在 4 楼切到另一个回复
    const m = chat[4];
    m.swipes.push("BODY_4B 另一个回复。");
    m.swipe_info.push({ send_date: "SD_4B" });
    m.variables.push({});
    m.swipe_id = 1;
    m.mes = m.swipes[1];
    m.send_date = "SD_4B";
    env.replies.push(block("世界.天气 = W_ORIGIN_SLOT"));
    CD.fireCountdown();
    await env.hold(env.waitFor(() => dataOf(4, 0)?.世界?.天气 === "W_ORIGIN_SLOT"));
    assert.equal(dataOf(4, 1), undefined, "当前格不动");
    assert.equal(dataOf(4, 0).$meta.raw_hash, U.hashText(U.normalizeFloorBody("BODY_4 新楼正文。")));
    assert.ok(promptOf(env.requests.at(-1)).includes("BODY_4 新楼正文"), "取材用原格正文");
  } finally {
    CD.cancelCountdown({ silent: true });
    statusCfg().update_management = { panel_enabled: false };
  }
});

test("二7 事件:v7 每条退出路径都派发恰好一次 sync_end", async (t) => {
  const after = (fn) => t.after(fn);
  let starts = [];
  let ends = [];
  const cases = [
    ["written", async () => {
      baseChat();
      env.replies.push(block("世界.天气 = W_E1"));
      return SL.triggerStatusUpdate(2);
    }],
    ["unchanged", async () => {
      await seedFloor2();
      starts = [];
      ends = [];
      env.replies.push(block("世界.当前地点 = PLACE_B"));
      return SL.triggerStatusUpdate(2, { kind: "manual" });
    }],
    ["empty_increment", async () => {
      baseChat();
      chat[1].mes = "";
      chat[2].mes = "";
      chat[2].swipes = [""];
      return SL.triggerStatusUpdate(2);
    }],
    ["noop", async () => {
      baseChat();
      return SL.triggerStatusUpdate(2, { msgRef: { detached: true } });
    }],
    ["stale", async () => {
      baseChat();
      return SL.triggerStatusUpdate(2, { chatId: "CHAT_ELSEWHERE" });
    }],
    ["guard_failed", async () => {
      baseChat();
      env.replies.push("PROSE_1", "PROSE_2", "PROSE_3");
      return SL.triggerStatusUpdate(2);
    }],
    ["api_failed", async () => {
      baseChat();
      env.replies.push({ http: { status: 401 } });
      return SL.triggerStatusUpdate(2);
    }],
    ["aborted", async () => {
      baseChat();
      statusCfg().status_enabled = false;
      try {
        return await SL.triggerStatusUpdate(2);
      } finally {
        statusCfg().status_enabled = true;
      }
    }],
    ["noop", async () => {
      // 右划生成窗口:swipe_id 已指向还没开格的新下标
      baseChat();
      chat[2].swipe_id = 1;
      return SL.triggerStatusUpdate(2);
    }],
  ];
  // 各用例的准备会换聊天(清空假环境的事件记录),事件改由监听器收
  const onStart = (e) => starts.push(e.detail);
  const onEnd = (e) => ends.push(e.detail);
  globalThis.addEventListener("grudge:status_sync_start", onStart);
  globalThis.addEventListener("grudge:status_sync_end", onEnd);
  after(() => {
    globalThis.removeEventListener("grudge:status_sync_start", onStart);
    globalThis.removeEventListener("grudge:status_sync_end", onEnd);
  });
  for (const [want, run] of cases) {
    starts = [];
    ends = [];
    await env.hold(run());
    await env.sleep(5);
    assert.equal(ends.length, 1, `${want}:sync_end 恰好一次 ${JSON.stringify(ends)}`);
    assert.equal(ends[0].result, want, JSON.stringify(ends[0]));
    assert.ok(starts.length <= 1);
    for (const k of ["msgId", "swipeId", "chatId", "kind", "pipeline", "result", "reason", "floorUid"]) {
      assert.ok(k in ends[0], `${want}:sync_end 缺 ${k}`);
    }
  }
});

// ================================================================== 二 8 出口

const TE = await import("../scripts/think_engine.js");
const ROOTS = await import("../scripts/status_roots.js");

// 2 楼有一行近期目标(锚词不在本轮输入里,不放行)与一行地点簿;4 楼之后是本轮用户输入
async function goalChat({ userInput = "USER_TALKS_ABOUT_OTHER_THINGS" } = {}) {
  await seedFloor2();
  const c = await commit();
  const r = await env.hold(
    c.commitFloorOps({
      msgId: 2,
      mode: "latest",
      ops: [
        { kind: "set", segs: ["近期目标", "GOAL_ROW", "目标"], item: null, value: "GOAL_SECRET_TEXT", line: 0, raw: "", source: "你", flags: {} },
        { kind: "add", segs: ["近期目标", "GOAL_ROW", "锚词"], item: null, value: "锚词占位", line: 0, raw: "", source: "你", flags: {} },
      ],
      expect: expectOf(2),
    }),
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  chat.push(userFloor({ mes: userInput }));
}

test("二8 出口:近期目标未放行时,主模型宏、processMacros、变量宏、{{GRUDGE_STATUS::n}}、思考引擎、世界书模板、状态提示词预览都取不到", async () => {
  statusCfg().enabled_modules = ["近期目标"];
  try {
    await goalChat();
    assert.equal(dataOf(2).近期目标.GOAL_ROW.目标, "GOAL_SECRET_TEXT");
    const leak = (s, where) => assert.ok(!String(s).includes("GOAL_SECRET_TEXT") && !String(s).includes("锚词占位"), `${where} 泄漏:${String(s).slice(0, 300)}`);
    // 主模型宏(酒馆助手注册的那一条,audience main)
    const th = env.macros.find((m) => m.regex.source.includes("GRUDGE_BASE_STATUS"));
    const main = th.fn({}, "{{GRUDGE_BASE_STATUS}}", undefined);
    assert.ok(main.includes("PLACE_B"), main);
    leak(main, "主模型宏");
    leak(th.fn({}, "{{GRUDGE_BASE_STATUS::近期目标}}", "近期目标"), "主模型宏::近期目标");
    // 旁路出口
    leak(U.processMacros("{{GRUDGE_BASE_STATUS}}"), "processMacros 状态宏");
    for (const t of [
      "{{get_message_variable::grudge_data}}",
      "{{format_message_variable::grudge_data}}",
      "{{get_message_variable::grudge_data.近期目标}}",
      "{{format_message_variable::grudge_data.近期目标.GOAL_ROW}}",
      "{{status}}",
    ]) {
      leak(U.processMacros(t), t);
    }
    const st = env.macros.find((m) => m.regex.source.includes("GRUDGE_STATUS::"));
    const html = st.fn({}, "{{GRUDGE_STATUS::2}}", "2");
    assert.ok(html.includes("PLACE_B"));
    leak(html, "{{GRUDGE_STATUS::n}}");
    // 思考引擎(它读最新一楼的状态;常规流程下读不到状态是既有行为,附录 16):末楼暂时换成 2 楼
    const userTail = chat.pop();
    env.replies.push('{"intent":"x","keywords":[]}');
    await env.hold(TE.runThinkEngine("最近对话文本"));
    chat.push(userTail);
    const thinkReq = promptOf(env.requests.at(-1));
    assert.ok(thinkReq.includes("【当前状态】"), thinkReq.slice(0, 300));
    leak(thinkReq, "思考引擎");
    // 世界书模板:原始读取近期目标的写法被清掉,整块写法换成主模型宏
    assert.equal(
      ROOTS.sanitizeStatusTemplate("A{{get_message_variable::grudge_data.近期目标.GOAL_ROW}}B"),
      "AB",
    );
    env.bindChatWorldbook("BOOK_A");
    statusCfg().injection_settings = { enabled: true, template: "S {{format_message_variable::grudge_data.近期目标}} {{get_message_variable::grudge_data}} E" };
    try {
      await SL.syncStatusToWorldBook(null, true);
      const entry = env.worldbooks.get("BOOK_A").find((e) => e.name === "[grudge_status]");
      assert.ok(entry, "条目已写");
      assert.ok(!entry.content.includes("近期目标") && !entry.content.includes("get_message_variable::grudge_data"), entry.content);
      assert.ok(entry.content.includes("{{GRUDGE_BASE_STATUS}}"), entry.content);
    } finally {
      statusCfg().injection_settings = { enabled: false };
      env.bindChatWorldbook(null);
    }
    // 状态提示词预览(v7 副模型视图:只出本轮放行的行)
    chat.push(aiFloor({ mes: "BODY_4 新楼。", sendDate: "SD_4" }));
    const pv = await (await runner()).buildPromptPreview({ msgId: 4, kind: "extract" });
    const pvText = pv.messages.map((m) => m.content).join("\n");
    assert.ok(pvText.includes("PLACE_B"));
    leak(pvText, "状态提示词预览");
  } finally {
    delete statusCfg().enabled_modules;
  }
});

test("二8 出口:本轮输入命中锚词时,主模型宏放行这一行(对照,证明上一条不是空转)", async () => {
  statusCfg().enabled_modules = ["近期目标"];
  try {
    await goalChat({ userInput: "我现在就去做锚词占位这件事" });
    const th = env.macros.find((m) => m.regex.source.includes("GRUDGE_BASE_STATUS"));
    const main = th.fn({}, "{{GRUDGE_BASE_STATUS}}", undefined);
    assert.ok(main.includes("GOAL_SECRET_TEXT"), main);
    assert.ok(!main.includes("锚词占位"), "锚词不进主模型");
    assert.ok(!U.processMacros("{{GRUDGE_BASE_STATUS}}").includes("GOAL_SECRET_TEXT"), "旁路出口仍然剥掉");
  } finally {
    delete statusCfg().enabled_modules;
  }
});

test("二8 出口:v6 卡的副模型视图、GC 视图、主模型视图都不含模块根;v6 状态提示词里的变量宏取不到近期目标", async () => {
  setPipeline("v6");
  env.cardExtensions.grudge_prompt_config = [
    { role: "system", content: "{{status}}" },
    { role: "user", content: "{{chat_context}}" },
  ];
  try {
    const biz = { ...BIZ0(), 地点簿: { PLACE_ROW: { 描述: "DESC_ROW" } }, 近期目标: { GOAL_ROW: { 目标: "GOAL_SECRET_TEXT", 锚词: ["锚词占位"] } } };
    env.resetChat([
      aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: biz }] }),
      userFloor({ mes: "我现在就去做锚词占位这件事" }),
      aiFloor({ mes: "BODY_2 剧情正文。", sendDate: "SD_2" }),
    ]);
    const pv = await SL.previewStatusPayload();
    const text = pv.messages.map((m) => m.content).join("\n");
    assert.ok(text.includes("PLACE_A"), text.slice(0, 300));
    assert.ok(!text.includes("DESC_ROW") && !text.includes("GOAL_SECRET_TEXT"), "副模型视图不含模块根");
    // 卡上规则里原始读取变量的写法(getVariableValueByString):照原样给数据,只剥近期目标(D0 三 甲 16)
    env.cardExtensions.grudge_prompt_config = [
      { role: "system", content: "RULE_HEAD {{format_message_variable::grudge_data}} RULE_TAIL" },
      { role: "user", content: "{{chat_context}}" },
    ];
    const raw = (await SL.previewStatusPayload()).messages.map((m) => m.content).join("\n");
    assert.ok(raw.includes("RULE_HEAD") && raw.includes("PLACE_A"), raw.slice(0, 300));
    assert.ok(!raw.includes("GOAL_SECRET_TEXT"), "原始读取取不到近期目标");
    const gc = await SL.buildGCPayload();
    const gtext = gc.messages.map((m) => m.content).join("\n");
    assert.ok(!gtext.includes("DESC_ROW") && !gtext.includes("GOAL_SECRET_TEXT"), "GC 视图不含模块根");
    const main = SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS}}", undefined, "main");
    assert.ok(main.includes("PLACE_A"));
    assert.ok(!main.includes("DESC_ROW") && !main.includes("GOAL_SECRET_TEXT"), "主模型视图不含模块根");
    assert.equal(SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS::地点簿}}", "地点簿", "main"), "");
  } finally {
    delete env.cardExtensions.grudge_prompt_config;
    setPipeline("v7");
  }
});

test("二8 宏位置检测:定位不到用户楼时只记诊断不提示;状态宏排在最后一个用户楼之前时告警一次;dry 跳过", async () => {
  await switchTo("CHAT_MACRO_POS", [aiFloor({ mes: "BODY_0" }), userFloor({ mes: "USER_LAST_TEXT" })]);
  const pos = () => env.incidents.filter((i) => i.module === "status_macro_position");
  const warned = () => dom.toasts.filter((t) => t.level === "warning" && t.msg.includes("GRUDGE_BASE_STATUS"));
  await emit("generate_after_data", { prompt: [{ role: "system", content: "S {{GRUDGE_BASE_STATUS}}" }, { role: "user", content: "SOMETHING_ELSE" }] }, false);
  assert.equal(pos().length, 1);
  assert.equal(pos()[0].reason, "unlocated");
  assert.equal(warned().length, 0, "定位不到只记诊断");
  const prompt = [
    { role: "system", content: "S {{GRUDGE_BASE_STATUS}}" },
    { role: "user", content: "USER_LAST_TEXT" },
  ];
  await emit("generate_after_data", { prompt }, true);
  assert.equal(pos().length, 1, "dry 跳过");
  await emit("generate_after_data", { prompt }, false);
  assert.equal(pos().length, 2);
  assert.equal(warned().length, 1);
  await emit("generate_after_data", { prompt }, false);
  assert.equal(warned().length, 1, "会话内只提示一次");
  env.ctx.chatId = "CHAT_A";
});

// ================================================================== 二 9 总结(真实 summary_logic)

const SUM = await import("../scripts/summary_logic.js");
const SUMMARY_SETTINGS = { summary_messages: [{ role: "user", content: "{{context}}" }] };

const briefSnap = (uid, time, extraWorld = {}) => v7snap(uid, { 世界: { 时间: time, 当前地点: "PLACE_S", ...extraWorld } });
const uidN = (n) => `f${String(n).padStart(12, "0")}`;

test("二9 总结:<round_briefs> 紧跟状态锚点、在 <retrieval_style> 之前;只收有效概览;开关关时不出现;事件追踪死代码已删", async () => {
  env.ctx.chatMetadata = {};
  env.resetChat([
    userFloor({ mes: "U0" }),
    aiFloor({
      mes: "A1",
      vars: [
        {
          grudge_data: briefSnap(uidN(1), "TIME_1", { 事件追踪: [{ 标题: "EVENT_TITLE_X" }] }),
          grudge_brief: { v: 1, text: "BRIEF_ONE", to: uidN(1) },
        },
      ],
    }),
    userFloor({ mes: "U2" }),
    aiFloor({ mes: "A3", vars: [{ grudge_data: briefSnap(uidN(3), "TIME_3"), grudge_brief: { v: 1, text: "BRIEF_CLONE", to: uidN(1) } }] }),
  ]);
  statusCfg().brief_enabled = true;
  try {
    env.replies.push("{}");
    await env.hold(SUM.requestSummaryFromAPI(SUMMARY_SETTINGS, [{ role: "user", content: "C" }], 1, 3, 0));
    const text = promptOf(env.requests.at(-1));
    assert.ok(text.includes("<round_briefs>"), text.slice(0, 400));
    assert.ok(text.includes("TIME_1 BRIEF_ONE"));
    assert.ok(!text.includes("BRIEF_CLONE"), "克隆来的概览不收");
    // 锚点取锚定楼之前的状态楼(差一个状态楼是既有口径,附录 16)
    const iAnchor = text.indexOf("时间: TIME_1");
    assert.ok(iAnchor >= 0 && iAnchor < text.indexOf("<round_briefs>"), "锚点在前");
    assert.ok(text.indexOf("<round_briefs>") < text.indexOf("<retrieval_style>"));
    assert.ok(!text.includes("EVENT_TITLE_X") && !text.includes("进行中事件"), "事件追踪不再进锚点");
    statusCfg().brief_enabled = false;
    env.replies.push("{}");
    await env.hold(SUM.requestSummaryFromAPI(SUMMARY_SETTINGS, [{ role: "user", content: "C" }], 1, 3, 0));
    assert.ok(!promptOf(env.requests.at(-1)).includes("<round_briefs>"));
  } finally {
    delete statusCfg().brief_enabled;
  }
});

test("二9 总结:逐轮概览最多收 40 条", async () => {
  env.ctx.chatMetadata = {};
  const floors = [];
  for (let i = 0; i < 45; i++) {
    floors.push(userFloor({ mes: `U${i}` }));
    const idx = floors.length;
    floors.push(aiFloor({ mes: `A${idx}`, vars: [{ grudge_data: briefSnap(uidN(idx), `TIME_${idx}`), grudge_brief: { v: 1, text: `BRIEF_${idx}`, to: uidN(idx) } }] }));
  }
  env.resetChat(floors);
  statusCfg().brief_enabled = true;
  try {
    env.replies.push("{}");
    await env.hold(SUM.requestSummaryFromAPI(SUMMARY_SETTINGS, [{ role: "user", content: "C" }], 1, floors.length - 1, 0));
    const text = promptOf(env.requests.at(-1));
    const block = text.slice(text.indexOf("<round_briefs>"), text.indexOf("</round_briefs>"));
    assert.equal((block.match(/BRIEF_\d+/g) || []).length, 40);
  } finally {
    delete statusCfg().brief_enabled;
  }
});

// ================================================================== 二 10 保存

test("二10 保存:另一次保存进行中提交编辑,等它结束后再存,最终落盘内容包含这次编辑", async () => {
  await seedFloor2();
  const n = env.saves.length;
  env.setChatSaving(true);
  const p = handEdit(2, (v) => (v.世界.天气 = "W_SAVED"));
  try {
    await env.hold(env.sleep(120));
    assert.equal(env.saves.length, n, "别的保存进行中时不抢着存");
    assert.equal(dataOf(2).世界.天气, "W_SAVED", "内存里已经改好");
  } finally {
    env.setChatSaving(false);
  }
  const r = await p;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.code, "ok");
  assert.ok(env.saves.length > n);
  assert.equal(env.saves.at(-1).chat[2].variables[0].grudge_data.世界.天气, "W_SAVED");
});

// ================================================================== 二 11 旧楼写入回归(没有 $meta 的旧楼、带 P1 $meta 的旧楼)

const U4 = "f0000000000a4";
const OLD_STAMP = "0001/01/01 12:00";
const OLD_BODY = "BODY_2 旧楼正文。";
// 旧楼的业务与前一个自有快照楼(0 楼)不同;带一个字段表之外的旧字段与一个内联时效戳
const OLD_BIZ = () => ({
  世界: { 时间: "0001/01/02 00:00", 当前地点: "PLACE_OLD", 天气: "W_OLD" },
  _user: { 持有金钱: 20 },
  女性角色: {
    CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "离场" }, 位置与活动: `ACT_OLD[${OLD_STAMP}]`, 当前动机: "MOTIVE_OLD" },
  },
});
function oldFloorData(kind, idx) {
  const d = OLD_BIZ();
  if (kind === "p1") d.$meta = { v: 1, pipeline: "v6", body_hash: U.hashText(SL.statusBodyFor(idx)(OLD_BODY)) };
  return d;
}

// layout "before":0 楼 v7 · 1 用户 · 2 旧楼 · 3 用户 · 4 楼 v7(最新状态楼);"latest":旧楼就是最新 AI 楼与最新状态楼
function oldChat(kind, layout) {
  const floors = [
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] }),
    userFloor({ mes: "USER_OLD_1" }),
    aiFloor({ mes: OLD_BODY, sendDate: "SD_2", vars: [{ grudge_data: oldFloorData(kind, 2) }] }),
  ];
  if (layout === "before") {
    floors.push(
      userFloor({ mes: "USER_OLD_3" }),
      aiFloor({ mes: "BODY_4 后面的楼。", sendDate: "SD_4", vars: [{ grudge_data: v7snap(U4, { ...OLD_BIZ(), 世界: { ...OLD_BIZ().世界, 当前地点: "PLACE_4" } }) }] }),
    );
  }
  env.resetChat(floors);
  env.ctx.chatId = "CHAT_A";
  dom.toasts.length = 0;
}

// 面板读数的清洗口径:与 panel_host 同一写法(按楼清洗,函数上挂配置指纹)
function panelBodyOf() {
  const f = (t, i) => SL.statusBodyFor(i)(t);
  f.bodyKey = `cfg:${SL.getStatusBodyKey()}`;
  return f;
}
function assertPanelOwn(idx, why) {
  const bodyOf = panelBodyOf();
  const s = PD.readSlot(chat, idx, { bodyOf });
  assert.equal(s.own, true, `${why}:面板把该楼当作自有快照`);
  const hist = PD.fieldHistory(chat, "世界.天气", { bodyOf });
  assert.ok(hist.some((h) => h.idx === idx), `${why}:字段历史含该楼`);
}
function expectedOld(mutate) {
  const e = OLD_BIZ();
  mutate?.(e);
  return e;
}

for (const kind of ["bare", "p1"]) {
  const label = kind === "bare" ? "没有 $meta 的旧楼" : "带 P1 $meta 的旧楼";

  test(`二11 ${label}:仅订正本楼只改目标路径,取得楼级 id 且仍是自有快照,其后各楼不变`, async () => {
    oldChat(kind, "before");
    const cls = SL.statusClsOpts();
    assert.equal(LIN.classifySlot(chat, 2, 0, cls).kind, "own", "夹具:旧楼判为自有快照");
    assert.equal(LIN.classifySlot(chat, 2, 0, cls).legacy, true);
    const after4 = structuredClone(dataOf(4));
    const base4 = LIN.findLineageBase(chat, 4, cls).idx;
    const c = await commit();
    const r = await env.hold(
      c.correctOldFloor({
        msgId: 2,
        ops: [{ kind: "set", segs: ["世界", "天气"], item: null, value: "W_FIX", line: 0, raw: "", source: "你", flags: {} }],
        expect: expectOf(2, "old"),
      }),
    );
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(bizOf(2), expectedOld((e) => (e.世界.天气 = "W_FIX")), "只有目标路径变化,其余逐字保留");
    assert.match(dataOf(2).$meta.floor_uid, /^f[0-9a-f]{12}$/);
    assert.equal(LIN.classifySlot(chat, 2, 0, SL.statusClsOpts()).kind, "own");
    assert.deepEqual(dataOf(4), after4, "后面的楼不动");
    assert.equal(LIN.findLineageBase(chat, 4, SL.statusClsOpts()).idx, base4, "底座判定不变");
    assertPanelOwn(2, "仅订正本楼");
  });

  test(`二11 ${label}:作为最新状态楼经 YAML 编辑器保存,按差分改、旧字段原样、改动进覆盖层、不退回继承`, async () => {
    oldChat(kind, "latest");
    openSettings();
    const shown = await yamlEditOpen();
    assert.equal(shown.世界.当前地点, "PLACE_OLD", "编辑的是旧楼本身");
    shown.世界.天气 = "W_YAML_OLD";
    await yamlEditConfirm(shown);
    assert.deepEqual(bizOf(2), expectedOld((e) => (e.世界.天气 = "W_YAML_OLD")), JSON.stringify(dom.toasts));
    assert.ok(dataOf(2).$meta.overlay["世界.天气"], "改动记进本楼覆盖层");
    assert.equal(LIN.classifySlot(chat, 2, 0, SL.statusClsOpts()).kind, "own");
    assertPanelOwn(2, "YAML 保存");
  });

  test(`二11 ${label}:在最新状态楼之前时经楼层管理器保存(仅订正本楼),同样只按差分改`, async () => {
    oldChat(kind, "before");
    const after4 = structuredClone(dataOf(4));
    openSettings();
    const shown = await historySelect(2);
    assert.equal(shown.世界.当前地点, "PLACE_OLD");
    await fire("#btn-hist-edit");
    shown.世界.天气 = "W_HIST_OLD";
    $("#hist-yaml-content").val(JSON.stringify(shown));
    await fire("#btn-hist-confirm");
    assert.deepEqual(bizOf(2), expectedOld((e) => (e.世界.天气 = "W_HIST_OLD")), JSON.stringify(dom.toasts));
    assert.ok(dataOf(2).$meta.overlay["世界.天气"]);
    assert.deepEqual(dataOf(4), after4);
    assertPanelOwn(2, "楼层管理器保存");
  });

  // 续写:先经面板改一个字段并加一把锁,再对它续写(经 index.js 的生成事件)
  async function editLockThenContinue() {
    oldChat(kind, "latest");
    assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_PANEL"))).ok, true);
    const c = await commit();
    assert.equal((await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(2) }))).ok, true);
    const before = structuredClone(bizOf(2));
    await emit("generation_started", "continue", {}, false);
    await emit("GENERATION_AFTER_COMMANDS", "continue", {}, false);
    chat[2].mes = `${OLD_BODY}续写的内容。`;
    chat[2].swipes[0] = chat[2].mes;
    return before;
  }

  test(`二11 ${label}:续写时 v7 不删数据;重提取成功后手改与锁都在`, async () => {
    await editLockThenContinue();
    env.replies.push(block("世界.当前地点 = PLACE_CONT", "女性角色.CHAR_F1.基本设定 = BASE_TRY"));
    await emit("generation_ended");
    await env.hold(env.waitFor(() => dataOf(2)?.世界?.当前地点 === "PLACE_CONT"));
    const d = dataOf(2);
    assert.equal(d.世界.天气, "W_PANEL", "手改在");
    assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1", "锁在");
    assert.ok(d.$meta.locks["女性角色.CHAR_F1.基本设定"]);
    assert.equal(d.$meta.raw_hash, U.hashText(U.normalizeFloorBody(chat[2].mes)));
    assertPanelOwn(2, "续写重提取");
  });

  test(`二11 ${label}:续写后重提取失败、被跳过或状态功能关着时,该楼业务数据原样保留`, async () => {
    // 重提取失败
    let before = await editLockThenContinue();
    env.replies.push({ http: { status: 401 } });
    await emit("generation_ended");
    await env.sleep(20);
    assert.deepEqual(bizOf(2), before, "API 失败不动数据");
    assertPanelOwn(2, "重提取失败");
    // 被跳过(倒计时里点跳过本轮)
    statusCfg().update_management = { panel_enabled: true };
    try {
      before = await editLockThenContinue();
      await emit("generation_ended");
      assert.equal(CD.getCountdownState().active, true);
      SL.cancelStatusTimer(false);
      await env.sleep(20);
      assert.deepEqual(bizOf(2), before, "跳过本轮不动数据");
    } finally {
      CD.cancelCountdown({ silent: true });
      statusCfg().update_management = { panel_enabled: false };
    }
    // 状态功能关着
    before = await editLockThenContinue();
    statusCfg().status_enabled = false;
    try {
      await emit("generation_ended");
      await env.sleep(20);
      assert.deepEqual(bizOf(2), before, "状态功能关时不动数据");
    } finally {
      statusCfg().status_enabled = true;
    }
    assertPanelOwn(2, "被跳过或关闭");
  });
}

// ================================================================== 二 6 续:设置页附属簿册卡的模块初始化

const V7UI = await import("../scripts/status_v7_ui.js");

// 与 status.js mountV7SettingsCards 同一接法(实现期修订七 4)
function settingsCardDeps() {
  return {
    getV7LoadError: () => SL.getV7LoadError(),
    refreshStatusTab: () => {},
    getV7Commit: () => SL.getV7Commit(),
    getV7Runner: () => SL.getV7Runner(),
    runModuleInit: async (args) => {
      const r = await SL.getV7Runner();
      return SL.runLockedPreview(({ lockToken } = {}) => r.runModuleInit({ ...(args || {}), lockToken }));
    },
    getStatusBusyInfo: SL.getStatusBusyInfo,
  };
}
// 附加记录卡的初始化预览框(2026-11-28 面板重做后用 gm 样式,类名带 gm-v7-preview)
const isPreviewModal = (c) => String(c.className || "").split(/\s+/).includes("gm-v7-preview");
function findButton(root, text) {
  let b = null;
  root.walk((n) => {
    if (!b && n.tagName === "BUTTON" && n.textContent.includes(text)) b = n;
  });
  return b;
}

test("二6 设置页模块初始化:预览确认后按令牌提交;提交被闸门拦下时作废令牌,倒计时不再挂着暂停", async () => {
  // 剧情里要出现行名(名称出处核对)
  baseChat();
  chat[2].mes = "BODY_2 在 PLACE_A 发生的事。";
  chat[2].swipes[0] = chat[2].mes;
  assert.equal(await extract(2, block("世界.天气 = W_MI")), true);
  statusCfg().enabled_modules = ["地点簿"];
  const host = new dom.FakeNode("div");
  host.setConnected(true);
  try {
    V7UI.initModulesCard(host, settingsCardDeps());
    const initBtn = findButton(host, "从当前剧情初始化");
    assert.ok(initBtn, "附属簿册卡有初始化按钮");
    // 第一次:确认后写入
    env.replies.push(block("地点簿.PLACE_A.类型 = 公共", "地点簿.PLACE_A.重要度 = 普通", "地点簿.PLACE_A.描述 = DESC_PA"));
    initBtn.fire("click");
    let modal = await dom.waitModal(isPreviewModal);
    assert.ok(modal, "预览框出现");
    dom.buttonIn(modal, "确认写入").fire("click");
    await env.hold(env.waitFor(() => dataOf(2)?.地点簿?.PLACE_A?.描述 === "DESC_PA"));
    assert.equal((await commit())._tokenCount(), 0);
    // 第二次:预览框开着的时候最新状态楼开出倒计时,确认时被闸门拦下(blocked_countdown)
    await env.sleep(20);
    const btn2 = findButton(host, "从当前剧情初始化");
    env.replies.push(block("地点簿.PLACE_A.描述 = DESC_PA2"));
    btn2.fire("click");
    modal = await dom.waitModal(isPreviewModal);
    assert.ok(modal);
    CD.startCountdown({ msgId: 2, msgRef: chat[2], chatId: "CHAT_A", swipeId: 0, seconds: 5, onFire: () => {} });
    assert.equal(CD.getCountdownState().paused, true, "有未作废的模块初始化令牌,倒计时以它暂停");
    dom.buttonIn(modal, "确认写入").fire("click");
    await env.hold(env.waitFor(() => (dom.body.children.find(isPreviewModal) ? false : true) && CD.getCountdownState().paused === false, 2000));
    assert.equal(dataOf(2).地点簿.PLACE_A.描述, "DESC_PA", "被拦下,不写");
    assert.equal((await commit())._tokenCount(), 0, "令牌已作废");
    assert.equal(CD.getCountdownState().active, true);
    assert.equal(CD.getCountdownState().paused, false, "倒计时照常走");
  } finally {
    CD.cancelCountdown({ silent: true });
    delete statusCfg().enabled_modules;
    host.remove();
  }
});

test("二7 倒计时:编辑框先开着、之后才开出的倒计时一开始就以编辑会话暂停,收尾时恢复", async () => {
  await fourFloors();
  statusCfg().update_management = { panel_enabled: true };
  try {
    openSettings();
    await yamlEditOpen();
    assert.equal(CD.getCountdownState().active, false);
    await env.hold(SL.handleStatusUpdate());
    const st = CD.getCountdownState();
    assert.equal(st.active, true);
    assert.equal(st.paused, true, "启动时已有登记的编辑会话");
    assert.ok(st.reasons.some((r) => r.startsWith("panel_edit:")), JSON.stringify(st.reasons));
    await fire("#btn-cancel-status");
    assert.equal(CD.getCountdownState().paused, false);
    assert.equal(SL.getStatusBusyInfo().editing.length, 0);
  } finally {
    CD.cancelCountdown({ silent: true });
    statusCfg().update_management = { panel_enabled: false };
  }
});

// ================================================================== U12 集成修复(第 1 轮核验意见)

const RAG_STUB = await import("./harness/index_stubs/rag_logic.mjs");
const WB_STUB = await import("./harness/index_stubs/worldbook_api.mjs");

test("修复:状态功能关时,v7 卡的停止与停止竞态都不做克隆清理(克隆清理属于斩杀流程)", async () => {
  setPipeline("v7");
  await seedFloor2();
  statusCfg().status_enabled = false;
  try {
    chat.push(userFloor({ mes: "USER_OFF_STOP" }));
    await emit("generation_started", "normal", {}, false);
    await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
    pushNewAi("BODY_4 半截", { grudge_data: structuredClone(dataOf(2)) });
    await emit("generation_stopped");
    await emit("generation_ended");
    assert.ok(dataOf(4), "停止:状态功能关时不清");
    chat.splice(3);
    chat.push(userFloor({ mes: "USER_OFF_RACE" }));
    await emit("generation_started", "normal", {}, false);
    await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
    pushNewAi("BODY_4 半截", { grudge_data: structuredClone(dataOf(2)) });
    const p = env.emitSt("generation_ended");
    await emit("generation_stopped");
    await env.hold(p);
    await env.sleep(30);
    assert.ok(dataOf(4), "停止竞态:状态功能关时不清");
    assert.equal(env.requests.length, 0);
  } finally {
    statusCfg().status_enabled = true;
    chat.splice(3);
  }
});

test("修复:倒计时正指向最新状态楼时,YAML 编辑器与楼层管理器不进入编辑、不暂停倒计时,提示先立即更新或跳过本轮", async () => {
  await seedFloor2();
  statusCfg().update_management = { panel_enabled: true };
  try {
    await env.hold(SL.handleStatusUpdate());
    assert.equal(CD.getCountdownState().active, true);
    assert.equal(CD.getCountdownState().msgId, 2, "倒计时指向最新状态楼本身");
    openSettings();
    await fire("#grudge-btn-edit-status");
    let st = CD.getCountdownState();
    assert.equal(st.paused, false, "不暂停倒计时");
    assert.equal(SL.getStatusBusyInfo().editing.length, 0, "不开编辑会话");
    assert.ok(dom.toasts.some((t) => t.level === "warning" && t.msg.includes("立即更新") && t.msg.includes("跳过本轮")), JSON.stringify(dom.toasts));
    dom.toasts.length = 0;
    await historySelect(2);
    await fire("#btn-hist-edit");
    st = CD.getCountdownState();
    assert.equal(st.paused, false, "楼层管理器同样不暂停");
    assert.equal(SL.getStatusBusyInfo().editing.length, 0);
    assert.ok(dom.toasts.some((t) => t.level === "warning" && t.msg.includes("立即更新")), JSON.stringify(dom.toasts));
    // 倒计时跑完(立即更新)之后照常进入编辑
    env.replies.push(block("世界.天气 = W_AFTER_CD"));
    CD.fireCountdown();
    await env.hold(env.waitFor(() => dataOf(2)?.世界?.天气 === "W_AFTER_CD"));
    const shown = await yamlEditOpen();
    assert.equal(shown.世界.天气, "W_AFTER_CD");
    assert.equal(SL.getStatusBusyInfo().editing.length, 1);
    await fire("#btn-cancel-status");
  } finally {
    CD.cancelCountdown({ silent: true });
    statusCfg().update_management = { panel_enabled: false };
  }
});

test("修复:主生成组装期间开始又结束的 quiet 不动检索的重绘状态、不清检索条目;没有主生成时单独的旁路生成照旧清理", async () => {
  setPipeline("v7");
  await seedFloor2();
  chat.push(userFloor({ mes: "USER_SIDE" }));
  await emit("generation_started", "normal", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "normal", {}, false);
  RAG_STUB.calls.length = 0;
  WB_STUB.calls.length = 0;
  await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
  await emit("generation_ended"); // 主生成还没有产出:记给旁路
  assert.deepEqual(RAG_STUB.calls, [], "quiet 开始与结束都不改重绘状态");
  assert.deepEqual(WB_STUB.calls, [], "不清主生成刚注入的检索条目");
  env.replies.push(block("世界.当前地点 = PLACE_SIDE"));
  pushNewAi("BODY_4 组装后的回复。");
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(4)?.世界?.当前地点 === "PLACE_SIDE"));
  assert.ok(WB_STUB.calls.some((c) => c[0] === "clearRagEntry"), "主生成结束时才清");
  // 没有主生成在进行:impersonate 单独进行时检索照常注入,结束时照常清理
  WB_STUB.calls.length = 0;
  await emit("generation_started", "impersonate", {}, false);
  await emit("generation_ended");
  assert.ok(WB_STUB.calls.some((c) => c[0] === "clearRagEntry"), "单独的旁路生成照旧清理");
});

test("修复:右划来源格的下标被别的扩展挪动时按发送时间认出真正的来源格;认不出就不继承锁、不留覆盖层副本与正文哈希", async () => {
  setPipeline("v7");
  for (const variant of ["moved", "gone"]) {
    await seedFloor2();
    assert.equal((await handEdit(2, (v) => (v.世界.天气 = "W_HAND"))).ok, true);
    const c = await commit();
    assert.equal((await env.hold(c.setLock({ msgId: 2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(2) }))).ok, true);
    const m = chat[2];
    const origVars = m.variables[0];
    m.swipe_id = 1;
    env.replies.push(block("世界.当前地点 = PLACE_SW_" + variant));
    await emit("generation_started", "swipe", {}, false);
    await emit("GENERATION_AFTER_COMMANDS", "swipe", {}, false);
    // 别的扩展在原格前面插进一格(原格挪到下标 1),或把原格的发送时间改掉(认不出)
    if (variant === "moved") {
      m.swipes = ["BODY_2X 别处插进来的一格。", m.swipes[0], "BODY_2N 新的一格。"];
      m.swipe_info = [{ send_date: "SD_2X" }, m.swipe_info[0], { send_date: "SD_2N" }];
      m.variables = [{}, origVars, structuredClone(chat[1]?.variables?.[0] ?? {})];
    } else {
      m.swipes = [m.swipes[0], "BODY_2N 新的一格。"];
      m.swipe_info = [{ send_date: "SD_2_CHANGED" }, { send_date: "SD_2N" }];
      m.variables = [origVars, structuredClone(chat[1]?.variables?.[0] ?? {})];
    }
    m.swipe_id = m.swipes.length - 1;
    m.mes = m.swipes[m.swipe_id];
    m.send_date = "SD_2N";
    const nw = m.swipe_id;
    await emit("generation_ended");
    await env.hold(env.waitFor(() => dataOf(2, nw)?.世界?.当前地点 === "PLACE_SW_" + variant));
    const o = dataOf(2, nw).$meta.origin;
    if (variant === "moved") {
      assert.equal(o.from_swipe, 1, "按发送时间认出挪到下标 1 的来源格");
      assert.equal(o.from_raw_hash, U.hashText(U.normalizeFloorBody(m.swipes[1])));
      assert.equal(o.overlay_count, 1, "来源格的手改可带入");
      assert.ok(dataOf(2, nw).$meta.locks["女性角色.CHAR_F1.基本设定"], "继承来源格的锁");
    } else {
      assert.equal(o.from_swipe, null);
      assert.equal(o.from_raw_hash, null, "不留正文哈希,之后带入不会按它找到别的回复");
      assert.equal(o.overlay_count, 0);
      assert.deepEqual(o.overlay_copy ?? {}, {});
      assert.ok(String(o.note ?? "").includes("核对不符"), JSON.stringify(o));
      assert.equal(dataOf(2, nw).$meta.locks["女性角色.CHAR_F1.基本设定"], undefined, "不继承锁");
    }
  }
});

test("修复:近期目标的方括号写法同样被旁路出口拦下(processMacros、世界书模板、路径判定)", () => {
  for (const t of [
    "{{get_message_variable::grudge_data['近期目标']}}",
    '{{format_message_variable::grudge_data["近期目标"].GOAL_ROW}}',
    "{{get_message_variable::grudge_data[近期目标]}}",
    "{{get_message_variable::grudge_data[ '近期目标' ].GOAL_ROW.目标}}",
  ]) {
    assert.equal(U.processMacros(t), "", t);
    assert.equal(ROOTS.sanitizeStatusTemplate(`A${t}B`), "AB", t);
  }
  assert.equal(ROOTS.sanitizeStatusTemplate("A{{get_message_variable::grudge_data['$meta'].x}}B"), "AB", "方括号写法直取系统根同样置空");
  assert.equal(
    ROOTS.sanitizeStatusTemplate("A{{get_message_variable::grudge_data['世界'].天气}}B"),
    "A{{get_message_variable::grudge_data['世界'].天气}}B",
    "其余业务路径原样保留",
  );
  for (const p of ["grudge_data.近期目标", "grudge_data.近期目标.GOAL_ROW", "grudge_data['近期目标']", 'grudge_data["近期目标"].X', "grudge_data[近期目标]", "grudge_data.近期目标[0]"]) {
    assert.equal(U.isGoalStatusPath(p), true, p);
  }
  for (const p of ["grudge_data.近期目标X", "grudge_data['近期目标X']", "grudge_data.世界", "grudge_data", "stat_data.近期目标"]) {
    assert.equal(U.isGoalStatusPath(p), false, p);
  }
});

test("修复:启用扫描复查的提示按原文显示位置名,交给 toastr 自己转义(不重复转义)", async () => {
  setPipeline("v7");
  statusCfg().enabled_modules = ["近期目标"];
  DYN.scan.rawReads = [{ where: "WHERE_A&B<C>", kind: "raw" }];
  try {
    env.ctx.chatId = "CHAT_SCAN_ESC";
    env.resetChat([aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] })]);
    dom.toasts.length = 0;
    await emit("chat_id_changed", "CHAT_SCAN_ESC");
    await env.hold(env.waitFor(() => dom.toasts.some((t) => t.msg.includes("按原始变量读取"))));
    const t = dom.toasts.find((x) => x.msg.includes("按原始变量读取"));
    assert.ok(t.msg.includes("WHERE_A&B<C>"), t.msg);
    assert.ok(!t.msg.includes("&amp;") && !t.msg.includes("&lt;"), t.msg);
  } finally {
    DYN.scan.rawReads = [];
    delete statusCfg().enabled_modules;
    CD.cancelCountdown({ silent: true });
  }
});

test("修复:旁路生成后的补抽兜底同一楼只做一次;这一楼刚抽取失败过就不做", async () => {
  setPipeline("v7");
  // 这一楼刚抽取失败过(副 API 401):之后的 quiet 结束不再补抽
  await fourFloors();
  assert.equal(await extract(4, { http: { status: 401 } }), false);
  env.requests.length = 0;
  await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
  await emit("generation_ended");
  await env.sleep(30);
  assert.equal(env.requests.length, 0, "刚失败过的楼不补抽");
  // v6 卡上副模型回复认不出(没有写入、也不进 v7 的失败表):第一次 quiet 结束补抽,之后同一楼不再补抽
  setPipeline("v6");
  try {
    await switchTo("CHAT_FB_V6", [
      aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: BIZ0() }] }),
      userFloor({ mes: "USER_FB" }),
      aiFloor({ mes: "BODY_2 等待同步。", sendDate: "SD_2" }),
    ]);
    env.requests.length = 0;
    env.replies.push("NOT_A_STATUS_REPLY", "NOT_A_STATUS_REPLY", "NOT_A_STATUS_REPLY");
    await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
    await emit("generation_ended");
    await env.hold(env.waitFor(() => env.requests.length > 0 && !SL.getStatusBusyInfo().running && !SL.getStatusBusyInfo().locked));
    await env.sleep(30);
    const n = env.requests.length;
    assert.ok(n >= 1, "第一次补抽");
    assert.equal(dataOf(2), undefined, "回复认不出,没有写入");
    for (let i = 0; i < 3; i++) {
      await emit("generation_started", "quiet", { quiet_prompt: "Q" }, false);
      await emit("generation_ended");
    }
    await env.sleep(30);
    assert.equal(env.requests.length, n, "同一楼不反复补抽");
  } finally {
    env.replies.length = 0;
    setPipeline("v7");
  }
});
