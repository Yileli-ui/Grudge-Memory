// 种子里的锁定值 lock_vals(index.js 的 captureLockValues):右划、重生成写种子时,记下来源格被锁路径的值,
// 供新格首抽时换上;来源格最后一次由 v6 重写($meta.pipeline 为 v6)时不带,新格退回以血统底座为准,
// 与引擎重提取本楼时 current 来源的口径一致(U12 第 2 轮核验)。
// 这里只核对种子内容:在副模型请求发出的那一刻读新格的 grudge_seed(种子随首写消费,之后就读不到了)。
// 与 v7_pipeline.test.mjs 同一套假酒馆:真实 status_logic、runner、commit、floor_io、生成生命周期与 index.js 的
// 监听器(重依赖由 tests/harness/index_hooks.mjs 换成替身)。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_seed_lock_vals.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { installFakeDom } from "./harness/fake_dom.mjs";

register("./harness/index_hooks.mjs", import.meta.url);

const env = await installFakeSt({
  pipeline: "v7",
  chatId: "CHAT_S",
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

const readyBefore = dom.readyFns.length;
await import("../index.js");
for (const fn of dom.readyFns.slice(readyBefore)) fn();
await env.sleep(30);

const chat = env.chat;
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const U0 = "f0000000000a0";
const LOC = "世界.当前地点";
const emit = (name, ...args) => env.hold(env.emitSt(name, ...args));

function v7snap(uid, biz, meta = {}) {
  return { ...biz, $meta: { v: 2, pipeline: "v7", floor_uid: uid, rev: 1, round: 1, ...meta } };
}
const BIZ0 = () => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A", 天气: "W_A" },
  _user: { 持有金钱: 10 },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
});

const slot = (i, k = null) => {
  const m = chat[i];
  return m?.variables?.[k ?? m.swipe_id ?? 0];
};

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

// 2 楼先由模型抽成与底座不同的值(PLACE_B),再把这条路径锁上
async function seedAndLock() {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2 剧情正文。", sendDate: "SD_2" }),
  ]);
  env.ctx.chatId = "CHAT_S";
  dom.toasts.length = 0;
  env.replies.push(block(`${LOC} = PLACE_B`));
  assert.equal(await env.hold(SL.triggerStatusUpdate(2, {})), true);
  const c = await SL.getV7Commit();
  const r = await env.hold(c.setLock({ msgId: 2, pathKey: LOC, scope: "field", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(slot(2).grudge_data.世界.当前地点, "PLACE_B");
  env.requests.length = 0;
}

// 模拟 v6 在同一正文上重写了 2 楼:v6 保留 floor_uid 与锁等 v7 字段,只改写 pipeline 与 v;值由 v6 写成别的。
// 换新对象(归属判定按对象身份缓存)
function rewriteAsV6(idx) {
  const s = slot(idx);
  const ad = structuredClone(s.grudge_data);
  ad.世界.当前地点 = "PLACE_V6";
  ad.$meta = { ...ad.$meta, v: 1, pipeline: "v6" };
  s.grudge_data = ad;
  const cls = LIN.classifySlot(chat, idx, LIN.currentSwipeId(chat[idx]));
  assert.equal(cls.kind, "own");
  assert.equal(cls.trustedV7, true, "v6 重写过的楼仍是可信 v7 楼,锁照样继承");
  assert.equal(cls.v6Written, true);
}

// 右划到新格;副模型请求发出时读下新格的种子
async function swipeAndPeekSeed() {
  let seen;
  env.replies.push({
    content: block("世界.天气 = W_SW"),
    before: () => {
      seen = structuredClone(slot(2, 1)?.grudge_seed ?? null);
    },
  });
  chat[2].swipe_id = 1;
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
  await env.hold(env.waitFor(() => slot(2, 1)?.grudge_data?.世界?.天气 === "W_SW"));
  return seen;
}

// 重生成:旧楼在开始之后才被酒馆删掉;副模型请求发出时读下新楼的种子
async function regenerateAndPeekSeed() {
  let seen;
  env.replies.push({
    content: block("世界.天气 = W_RG"),
    before: () => {
      seen = structuredClone(slot(2)?.grudge_seed ?? null);
    },
  });
  await emit("generation_started", "regenerate", {}, false);
  await emit("GENERATION_AFTER_COMMANDS", "regenerate", {}, false);
  chat.pop();
  chat.push(aiFloor({ mes: "BODY_2R 重新生成的回复。", sendDate: "SD_2R" }));
  await emit("generation_ended");
  await env.hold(env.waitFor(() => slot(2)?.grudge_data?.世界?.天气 === "W_RG"));
  return seen;
}

test("右划:种子带来源格被锁路径的值,且只带被锁路径", async () => {
  await seedAndLock();
  const seed = await swipeAndPeekSeed();
  assert.equal(seed?.kind, "swipe", JSON.stringify(seed));
  assert.ok(seed.locks[LOC]);
  assert.deepEqual(seed.lock_vals, { [LOC]: { found: true, v: "PLACE_B" } });
});

test("右划:来源格最后由 v6 重写时,种子照样继承锁,但不带锁定值", async () => {
  await seedAndLock();
  rewriteAsV6(2);
  const seed = await swipeAndPeekSeed();
  assert.equal(seed?.kind, "swipe", JSON.stringify(seed));
  assert.ok(seed.locks[LOC], "锁照样继承");
  assert.equal(Object.hasOwn(seed, "lock_vals"), false, JSON.stringify(seed.lock_vals));
  assert.ok(slot(2, 1).grudge_data.$meta.locks[LOC], "新格首写后锁仍在");
});

test("重生成:种子带旧楼被锁路径的值", async () => {
  await seedAndLock();
  const seed = await regenerateAndPeekSeed();
  assert.equal(seed?.kind, "regenerate", JSON.stringify(seed));
  assert.ok(seed.locks[LOC]);
  assert.deepEqual(seed.lock_vals, { [LOC]: { found: true, v: "PLACE_B" } });
});

test("重生成:旧楼最后由 v6 重写时,种子照样继承锁,但不带锁定值", async () => {
  await seedAndLock();
  rewriteAsV6(2);
  const seed = await regenerateAndPeekSeed();
  assert.equal(seed?.kind, "regenerate", JSON.stringify(seed));
  assert.ok(seed.locks[LOC], "锁照样继承");
  assert.equal(Object.hasOwn(seed, "lock_vals"), false, JSON.stringify(seed.lock_vals));
  assert.ok(slot(2).grudge_data.$meta.locks[LOC], "新楼首写后锁仍在");
});
