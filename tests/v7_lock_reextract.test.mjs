// 锁住的值在重提取、续写、右划、重生成之后不变(U12 核验 blocker):锁住一个由模型在本楼写入、与血统底座
// 不同的字段后,对这一楼重新提取(手动同步、续写后的重抽)或经种子开新格(右划、重生成),值都保持锁住时的
// 那一份,不退回前一楼的值;模型再写同一路径照常记 locked。
// 与 v7_pipeline.test.mjs 同一套假酒馆:真实 status_logic、runner、commit、floor_io、生成生命周期与 index.js 的
// 监听器(重依赖由 tests/harness/index_hooks.mjs 换成替身)。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_lock_reextract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { installFakeDom } from "./harness/fake_dom.mjs";

register("./harness/index_hooks.mjs", import.meta.url);

const env = await installFakeSt({
  pipeline: "v7",
  chatId: "CHAT_L",
  captureConsole: true,
  status: { status_enabled: true, update_management: { panel_enabled: false } },
});
const dom = installFakeDom(env);
globalThis.jsyaml = {};
const lsBag = new Map();
globalThis.localStorage = {
  getItem: (k) => (lsBag.has(k) ? lsBag.get(k) : null),
  setItem: (k, v) => lsBag.set(k, String(v)),
  removeItem: (k) => lsBag.delete(k),
};

const SL = await import("../scripts/status_logic.js");
SL.configureStatusHost({ isChatSaving: env.isChatSaving });
const U = await import("../scripts/utils.js");
const LIN = await import("../scripts/v7/lineage.js");
const ENG = await import("../scripts/v7/engine.js");
const PATHS = await import("../scripts/v7/paths.js");

const readyBefore = dom.readyFns.length;
await import("../index.js");
for (const fn of dom.readyFns.slice(readyBefore)) fn();
await env.sleep(30);

const chat = env.chat;
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const U0 = "f0000000000a0";
const LOC = "世界.当前地点";

function v7snap(uid, biz, meta = {}) {
  return { ...biz, $meta: { v: 2, pipeline: "v7", floor_uid: uid, rev: 1, round: 1, ...meta } };
}
const BIZ0 = () => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A", 天气: "W_A" },
  _user: { 持有金钱: 10 },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
});

function baseChat() {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2 剧情正文。", sendDate: "SD_2" }),
  ]);
  env.ctx.chatId = "CHAT_L";
  dom.toasts.length = 0;
}

const slot = (i, k = null) => {
  const m = chat[i];
  return m?.variables?.[k ?? m.swipe_id ?? 0];
};
const dataOf = (i, k = null) => slot(i, k)?.grudge_data;
const promptOf = (req) =>
  (req?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const emit = (name, ...args) => env.hold(env.emitSt(name, ...args));

function expectOf(idx) {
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
    mode: "latest",
  };
}

// 2 楼先由模型抽成与底座不同的值,再把这些路径锁上
async function seedAndLock(lines, lockKeys, scope = "field") {
  baseChat();
  env.replies.push(block(...lines));
  assert.equal(await env.hold(SL.triggerStatusUpdate(2, {})), true);
  const c = await SL.getV7Commit();
  for (const k of lockKeys) {
    const r = await env.hold(c.setLock({ msgId: 2, pathKey: k, scope, expect: expectOf(2) }));
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  env.requests.length = 0;
}

async function manualSync(...lines) {
  env.replies.push(block(...lines));
  assert.equal(await env.hold(SL.triggerManualSync()), true);
}

test("手动同步:锁住的模型写入值不退回前一楼;模型再写记 locked;视图给模型看的是锁住的值;来源仍记模型", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  await manualSync("世界.天气 = W_X");
  let d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.世界.天气, "W_X", "其余照写");
  assert.ok(promptOf(env.requests.at(-1)).includes("PLACE_B"), "视图里锁住的一行是本楼现值");
  assert.equal(d.$meta.changes_src[LOC], "m", "本楼这一处仍记为模型写入");
  await manualSync(`${LOC} = PLACE_C`);
  d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_B", "锁拦下模型改写");
  assert.ok(d.$meta.dropped.some((x) => x.code === "locked" && String(x.path).includes("当前地点")), JSON.stringify(d.$meta.dropped));
  assert.ok(d.$meta.locks[LOC], "锁仍在");
});

test("手动同步两次同一回复:第二次不改数据(幂等)", async () => {
  await seedAndLock([`${LOC} = PLACE_B`, "世界.天气 = W_B"], [LOC]);
  await manualSync("世界.天气 = W_B");
  const d1 = dataOf(2);
  await manualSync("世界.天气 = W_B");
  const d2 = dataOf(2);
  assert.deepEqual(U.toStatusView(d2), U.toStatusView(d1));
  assert.equal(d2.$meta.rev, d1.$meta.rev, "没有变化不加修订号");
});

test("续写后的重抽:锁住的值不变,续写的正文照常取材", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  env.replies.push(block(`${LOC} = PLACE_CONT`, "世界.天气 = W_CONT"));
  await emit("generation_started", "continue", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "continue", {}, false);
  chat[2].mes = `${chat[2].mes}续写的部分。`;
  chat[2].swipes[0] = chat[2].mes;
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2)?.世界?.天气 === "W_CONT"));
  const d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.$meta.raw_hash, U.hashText(U.normalizeFloorBody(chat[2].mes)));
});

test("右划:新格经种子继承锁与锁住的值,首抽与之后的重提取都保持;原格不动", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  chat[2].swipe_id = 1;
  env.replies.push(block(`${LOC} = PLACE_SW`, "世界.天气 = W_SW"));
  await emit("generation_started", "swipe", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "swipe", {}, false);
  const m = chat[2];
  m.swipe_id = 0;
  m.swipes.push("BODY_2B 新的一格。");
  m.swipe_info.push({ send_date: "SD_2_1" });
  m.variables.push(structuredClone(chat[1]?.variables?.[0] ?? {}));
  m.swipe_id = 1;
  m.mes = m.swipes[1];
  m.send_date = "SD_2_1";
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2, 1)?.世界?.天气 === "W_SW"));
  let d = dataOf(2, 1);
  assert.equal(d.世界.当前地点, "PLACE_B", "新格首抽保持原格锁住的值");
  assert.ok(d.$meta.locks[LOC]);
  assert.equal(slot(2, 1).grudge_seed, undefined, "种子随首写消费");
  await manualSync("世界.天气 = W_SW2");
  d = dataOf(2, 1);
  assert.equal(d.世界.当前地点, "PLACE_B", "新格之后的重提取同样保持");
  assert.equal(dataOf(2, 0).世界.当前地点, "PLACE_B", "原格不动");
});

test("重生成:新楼经种子继承锁与锁住的值", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  env.replies.push(block(`${LOC} = PLACE_RG`, "世界.天气 = W_RG"));
  await emit("generation_started", "regenerate", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "regenerate", {}, false);
  chat.pop();
  chat.push(aiFloor({ mes: "BODY_2R 重新生成的回复。", sendDate: "SD_2R" }));
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2)?.世界?.天气 === "W_RG"));
  const d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.ok(d.$meta.locks[LOC]);
});

test("锁住本楼由模型新建的整个条目:重提取时模型不提它,条目照样在", async () => {
  await seedAndLock(
    ["女性角色.CHAR_NEW.基本设定 = BASE_NEW", "女性角色.CHAR_NEW.在场追踪.状态 = 在场", "女性角色.CHAR_NEW.位置与活动 = ACT_NEW"],
    ["女性角色.CHAR_NEW"],
    "row",
  );
  const before = structuredClone(dataOf(2).女性角色.CHAR_NEW);
  await manualSync("世界.天气 = W_X");
  const d = dataOf(2);
  assert.ok(d.女性角色.CHAR_NEW, "条目还在");
  assert.equal(d.女性角色.CHAR_NEW.基本设定, "BASE_NEW");
  assert.equal(d.女性角色.CHAR_NEW.位置与活动, before.位置与活动);
  assert.equal(d.$meta.changes_src["女性角色.CHAR_NEW.基本设定"] ?? d.$meta.changes_src["女性角色.CHAR_NEW"], "m");
});

test("锁住本楼新建条目的一个字段:模型重建条目时该字段保持锁住的值;模型不提这个条目时不凭空建出", async () => {
  await seedAndLock(
    ["女性角色.CHAR_NEW.基本设定 = BASE_NEW", "女性角色.CHAR_NEW.在场追踪.状态 = 在场", "女性角色.CHAR_NEW.位置与活动 = ACT_NEW"],
    ["女性角色.CHAR_NEW.基本设定"],
  );
  await manualSync("女性角色.CHAR_NEW.基本设定 = BASE_OTHER", "女性角色.CHAR_NEW.在场追踪.状态 = 在场", "女性角色.CHAR_NEW.位置与活动 = ACT_2");
  let d = dataOf(2);
  assert.equal(d.女性角色.CHAR_NEW.基本设定, "BASE_NEW", "锁住的字段保持");
  assert.equal(d.女性角色.CHAR_NEW.位置与活动, "ACT_2", "其余字段照写");
  await manualSync("世界.天气 = W_Y");
  d = dataOf(2);
  assert.equal(d.女性角色?.CHAR_NEW, undefined, "条目不因为一个字段锁被凭空建出");
});

test("锁住本楼由模型追加的一个列表项:重提取时模型不提它,这一项照样在,不重复", async () => {
  await seedAndLock(["世界.环境设定 += ENV_NEW"], []);
  const itemKey = PATHS.encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: PATHS.itemToken("ENV_NEW") });
  const c = await SL.getV7Commit();
  const r = await env.hold(c.setLock({ msgId: 2, pathKey: itemKey, scope: "item", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  await manualSync("世界.天气 = W_X");
  assert.deepEqual(dataOf(2).世界.环境设定, ["ENV_NEW"]);
  await manualSync("世界.环境设定 += ENV_NEW");
  assert.deepEqual(dataOf(2).世界.环境设定, ["ENV_NEW"], "模型再写同一项不重复");
});

test("锁住的值与底座相同(原有用例的情形)照旧;解锁后重提取恢复按模型写", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  const c = await SL.getV7Commit();
  const r = await env.hold(c.removeLock({ msgId: 2, pathKey: LOC, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  await manualSync("世界.天气 = W_X");
  assert.equal(dataOf(2).世界.当前地点, "PLACE_A", "解锁后本楼按血统底座与本轮变更重算");
});

// 模拟 v6 在同一正文上重写了这一楼:v6 保留 floor_uid 与锁等 v7 字段,只改写 pipeline 与 v;值由 v6 写成别的。
// 换新对象(归属判定按对象身份缓存)
function rewriteAsV6(idx) {
  const s = slot(idx);
  const ad = structuredClone(s.grudge_data);
  ad.世界.当前地点 = "PLACE_V6";
  ad.$meta = { ...ad.$meta, v: 1, pipeline: "v6" };
  s.grudge_data = ad;
  assert.equal(LIN.classifySlot(chat, idx, LIN.currentSwipeId(chat[idx])).v6Written, true);
}

test("本楼最后由 v6 重写:重提取时被锁路径不取本楼现值,退回血统底座;锁照样生效", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  rewriteAsV6(2);
  await manualSync(`${LOC} = PLACE_C`, "世界.天气 = W_X");
  const d = dataOf(2);
  assert.equal(d.世界.当前地点, "PLACE_A", "v6 不认锁,本楼现值未必是锁住时的值");
  assert.equal(d.世界.天气, "W_X");
  assert.ok(d.$meta.locks[LOC], "锁仍在");
  assert.ok(d.$meta.dropped.some((x) => x.code === "locked" && String(x.path).includes("当前地点")), JSON.stringify(d.$meta.dropped));
});

test("右划:来源格最后由 v6 重写时,新格继承锁但不取来源格的值,首抽退回血统底座", async () => {
  await seedAndLock([`${LOC} = PLACE_B`], [LOC]);
  rewriteAsV6(2);
  chat[2].swipe_id = 1;
  env.replies.push(block(`${LOC} = PLACE_SW`, "世界.天气 = W_SW"));
  await emit("generation_started", "swipe", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "swipe", {}, false);
  const m = chat[2];
  m.swipe_id = 0;
  m.swipes.push("BODY_2B 新的一格。");
  m.swipe_info.push({ send_date: "SD_2_1" });
  m.variables.push(structuredClone(chat[1]?.variables?.[0] ?? {}));
  m.swipe_id = 1;
  m.mes = m.swipes[1];
  m.send_date = "SD_2_1";
  await emit("generation_ended");
  await env.hold(env.waitFor(() => dataOf(2, 1)?.世界?.天气 === "W_SW"));
  const d = dataOf(2, 1);
  assert.equal(d.世界.当前地点, "PLACE_A", "不取 v6 写出的值,也不让模型改写");
  assert.ok(d.$meta.locks[LOC], "锁照样继承");
  assert.equal(dataOf(2, 0).世界.当前地点, "PLACE_V6", "原格不动");
});

test("引擎:prepareExtractBase 给视图的底座里被锁路径是本楼现值,pre 仍是血统底座;直接提交不受影响", () => {
  const base = { 世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A" } };
  const cur = {
    世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_B" },
    $meta: { v: 2, pipeline: "v7", floor_uid: "f0000000000c2", rev: 2, round: 2, locks: { [LOC]: { scope: "field", until_round: null, at_round: 2 } }, lock_ops: [{ k: LOC, op: "lock", scope: "field", until_round: null, at_round: 2 }], changes_src: { [LOC]: "m" } },
  };
  const input = {
    base: { idx: 0, uid: U0, data: v7snap(U0, base), trusted: true },
    current: { data: cur, meta: cur.$meta, legacy: false },
    registry: undefined,
    activeModules: [],
    lockSourceMeta: v7snap(U0, base).$meta,
    skippedSeeds: [],
    ctx: { round: 2 },
  };
  const prep = ENG.prepareExtractBase(input);
  assert.equal(prep.ok, true, prep.error);
  assert.equal(prep.baseData.世界.当前地点, "PLACE_B");
  const out = ENG.computeExtract({ ...input, ops: [], ctx: { round: 2, identity: { floorUid: "f0000000000c2" } } });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.data.世界.当前地点, "PLACE_B");
  assert.ok(out.changesVsBase.some((c) => c.k === LOC), "相对血统底座仍记这一处变化");
  assert.equal(out.meta.changes_src[LOC], "m");
});
