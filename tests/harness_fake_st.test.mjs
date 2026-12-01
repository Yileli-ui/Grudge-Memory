// 假酒馆环境 tests/harness/fake_st.mjs 的自检:夹具构造器与假酒馆助手的口径必须与真实酒馆、
// 酒馆助手一致(message_id 取下标、正文取 mes、变量按 swipe 下标读写、世界书接口齐全),并用
// aiFloor 与 userFloor 夹具跑一次真实 status_logic.js 的 v6 自动更新,断言写入成功。
// D10 二 的管线用例与 D10 四 3 的离线回放都拿这个假环境当真环境,口径一回退它们就全部读空。
// 运行:在扩展目录下 node --test tests/harness_fake_st.test.mjs(依赖酒馆根目录 node_modules 的 lodash 与 zod)
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt, aiFloor, userFloor, curVars, setCurVars } from "./harness/fake_st.mjs";

const env = await installFakeSt({ chatId: "CHAT_A" });
const SL = await import("../scripts/status_logic.js");
const { createFloorIo, readFloorSlot } = await import("../scripts/v7/floor_io.js");
const { readSwipeGrudgeData } = await import("../scripts/status_safety.js");

const chat = env.chat;
const TH = env.TavernHelper;
const baseState = () => ({ 世界: { 天气: "VAL_W0" }, _user: { 信息: "VAL_I0" }, 女性角色: {}, 男性角色: {}, 角色档案: {} });

test("夹具形状同聊天 JSONL:正文只在 mes,不带 message 与 message_id", () => {
  for (const m of [aiFloor(), userFloor()]) {
    assert.equal("message" in m, false);
    assert.equal("message_id" in m, false);
    assert.equal(typeof m.mes, "string");
  }
  const m = aiFloor({ swipes: ["BODY_A", "BODY_B"], swipeId: 1 });
  assert.equal(m.mes, "BODY_B");
  assert.deepEqual(m.variables, [{}, {}]);
});

test("getChatMessages:message_id 取数组下标、message 取 mes;setChatMessages 写 mes 与当前格", () => {
  env.resetChat([aiFloor({ mes: "BODY_0" }), userFloor({ mes: "BODY_1" }), aiFloor({ mes: "BODY_2" })]);
  const last = TH.getChatMessages(-1)[0];
  assert.equal(last.message_id, 2, "handleStatusUpdate 取末楼 message_id");
  assert.equal(last.message, "BODY_2");
  assert.equal(last.role, "assistant");
  assert.deepEqual(TH.getChatMessages("0-{{lastMessageId}}").map((x) => x.message_id), [0, 1, 2]);
  assert.deepEqual(TH.getChatMessages("1-2").map((x) => [x.message_id, x.message]), [
    [1, "BODY_1"],
    [2, "BODY_2"],
  ]);
  assert.equal(TH.getChatMessages("2-2")[0].message_id, 2);
  assert.equal(TH.getChatMessages(1)[0].role, "user");
  assert.equal(TH.getChatMessages("0")[0].message, "BODY_0");
  // 越界截到末楼、负数从末尾数(与酒馆助手 string_to_range 相同)
  assert.deepEqual(TH.getChatMessages(9).map((x) => x.message_id), [2]);
  assert.deepEqual(TH.getChatMessages("-2--1").map((x) => x.message_id), [1, 2]);
  assert.deepEqual(TH.getChatMessages("2-0").map((x) => x.message_id), [0, 1, 2], "两端排序");
  assert.deepEqual(TH.getChatMessages("x"), []);

  TH.setChatMessages([{ message_id: 2, message: "BODY_2B" }]);
  assert.equal(chat[2].mes, "BODY_2B");
  assert.equal(chat[2].swipes[0], "BODY_2B");
  assert.equal("message" in chat[2], false);
  assert.equal(TH.getChatMessages(2)[0].message, "BODY_2B");

  // 只有 message 字段的旧 v6 夹具:读写都落在 message 上
  chat.push({ is_user: false, name: "CHAR_A", message: "BODY_OLD", variables: {} });
  assert.equal(TH.getChatMessages(3)[0].message, "BODY_OLD");
  TH.setChatMessages([{ message_id: 3, message: "BODY_OLD2" }]);
  assert.equal(chat[3].message, "BODY_OLD2");
  assert.equal("mes" in chat[3], false);
});

test("用 aiFloor 与 userFloor 夹具跑真实 v6 自动更新:读到增量并写入成功", async () => {
  env.resetChat([
    aiFloor({ mes: "BODY_0", vars: [{ grudge_data: baseState() }] }),
    userFloor({ mes: "BODY_1" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2" }),
  ]);
  env.logs.length = 0;
  env.replies.push(JSON.stringify({ updates: { 世界: { 天气: "VAL_W1" } } }));
  const ok = await env.hold(SL.triggerStatusUpdate(2));
  assert.equal(ok, true, env.logs.slice(-6).join(" | "));
  assert.equal(env.requests.length, 1);
  assert.equal(chat[2].variables[0].grudge_data.世界.天气, "VAL_W1");
  assert.equal(chat[2].variables[0].grudge_data._user.信息, "VAL_I0", "底座从第 0 楼读到");
  assert.ok(!env.logs.some((l) => l.includes("本轮增量为空")));
  // v6 经酒馆助手补的标记:写进 mes,再经 getChatMessages 读得到
  assert.ok(chat[2].mes.endsWith("{{GRUDGE_STATUS::2}}"));
  assert.ok(TH.getChatMessages(2)[0].message.endsWith("{{GRUDGE_STATUS::2}}"));
  assert.equal(TH.getVariables({ type: "message", message_id: 2 }).grudge_data.世界.天气, "VAL_W1");
  assert.ok(!env.logs.some((l) => l.includes("禁用状态注入条目失败")), "世界书接口齐全");
});

test("floor_io 往 mes 追加的旧宏标记经假酒馆助手可见;写入的格与酒馆助手读的是同一份", async () => {
  env.resetChat([aiFloor({ mes: "BODY_0", vars: [{ grudge_data: baseState() }] }), userFloor(), aiFloor({ mes: "BODY_2" })]);
  const io = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    syncWorldBook: () => {},
    emitEvent: () => {},
    getPanelMode: () => "both",
    isBeautifyEnabled: () => false,
    classifySlot: () => ({ kind: "own", uid: null, trustedV7: false }),
    readSeed: () => null,
    isBriefValid: () => false,
  });
  const data = baseState();
  const r = await env.hold(
    io.writeFloorSnapshot({ msgId: 2, swipeId: 0, expect: { chatId: "CHAT_A" }, grudgeData: data, reason: "v7_extract", marker: true }),
  );
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.equal(TH.getChatMessages(2)[0].message, "BODY_2\n\n{{GRUDGE_STATUS::2}}");
  assert.deepEqual(TH.getVariables({ type: "message", message_id: 2 }).grudge_data, data);
  const got = TH.getChatMessages(2)[0].data;
  assert.notEqual(got.grudge_data, data, "返回深拷贝,不是当前格变量本身");
  assert.deepEqual(got.grudge_data, data);
  got.grudge_data.世界.天气 = "VAL_CHANGED";
  assert.equal(chat[2].variables[0].grudge_data.世界.天气, data.世界.天气, "改返回值不影响聊天");
});

test("变量口径:缺省按 swipe 下标读写,与 floor_io、status_safety 一致;普通对象不按下标键时读不到", () => {
  assert.equal(env.objectVarsMode, "indexed");
  const D1 = baseState();
  // 按下标键的普通对象形态(提示词模板旧写法)
  const keyed = aiFloor({ swipes: ["BODY_A", "BODY_B"], swipeId: 1 });
  keyed.variables = { 0: { OTHER_VAR: "VAL_X" }, 1: { grudge_data: D1 } };
  // 不按下标键的普通对象形态:酒馆助手读 variables[0],读不到
  const flat = aiFloor({ mes: "BODY_F" });
  flat.variables = { grudge_data: baseState() };
  env.resetChat([keyed, flat]);

  assert.deepEqual(TH.getVariables({ type: "message", message_id: 0 }).grudge_data, D1);
  assert.equal(readFloorSlot(chat, 0, 1).grudge_data, D1);
  assert.deepEqual(readSwipeGrudgeData(keyed, 1), D1);
  assert.deepEqual(TH.getVariables({ type: "message", message_id: 1 }), {});
  assert.equal(readFloorSlot(chat, 1, 0), null);
  assert.equal(readSwipeGrudgeData(flat, 0), null);

  // 写入与酒馆助手 replaceVariables 相同:普通对象按下标键转成数组,只换当前格
  TH.replaceVariables({ grudge_data: { 世界: { 天气: "VAL_W2" } } }, { message_id: 0 });
  assert.ok(Array.isArray(keyed.variables));
  assert.equal(keyed.variables.length, 2);
  assert.deepEqual(keyed.variables[0], { OTHER_VAR: "VAL_X" });
  assert.equal(keyed.variables[1].grudge_data.世界.天气, "VAL_W2");
  const none = aiFloor();
  delete none.variables;
  setCurVars(none, { K: 1 });
  assert.deepEqual(none.variables, [{ K: 1 }]);

  // 旧 v6 用例口径:普通对象整体就是当前这份
  const legacy = { is_user: false, mes: "BODY_L", variables: { grudge_data: { K: 2 } } };
  assert.deepEqual(curVars(legacy, "whole"), { grudge_data: { K: 2 } });
  assert.equal(curVars(legacy), undefined);
  setCurVars(legacy, { K: 3 }, "whole");
  assert.deepEqual(legacy.variables, { K: 3 });
});

test("世界书接口:未绑定时 getChatWorldbookName 为 null;注入开启时 v6 同步建出聊天世界书与条目", async () => {
  assert.equal(TH.getChatWorldbookName("current"), null);
  const inj = env.extensionSettings.grudge_memory_system.status;
  const saved = inj.injection_settings;
  inj.injection_settings = { enabled: true };
  try {
    await env.hold(SL.syncStatusToWorldBook(null, true));
  } finally {
    inj.injection_settings = saved;
  }
  assert.equal(TH.getChatWorldbookName("current"), "CHAT_A");
  const entries = await TH.getWorldbook("CHAT_A");
  assert.equal(entries.filter((e) => e.name === "[grudge_status]").length, 1);
  env.bindChatWorldbook(null);
  assert.equal(TH.getChatWorldbookName("current"), null);
});

test("objectVarsMode whole:假酒馆助手按旧口径读写普通对象形态(只给移植的旧 v6 用例)", async () => {
  const legacyEnv = await installFakeSt({ chatId: "CHAT_B", objectVarsMode: "whole", loadLibs: false });
  try {
    legacyEnv.resetChat([{ is_user: false, mes: "BODY_L", variables: { grudge_data: { K: 1 } } }]);
    assert.deepEqual(legacyEnv.TavernHelper.getVariables({ type: "message", message_id: 0 }), { grudge_data: { K: 1 } });
    legacyEnv.TavernHelper.replaceVariables({ grudge_data: { K: 2 } }, { message_id: 0 });
    assert.deepEqual(legacyEnv.chat[0].variables, { grudge_data: { K: 2 } });
  } finally {
    legacyEnv.uninstall();
  }
});

test("世界书绑定:选项 chatWorldbook 与 switchChat 绑定的书不存在时先建一本空书", async () => {
  const e2 = await installFakeSt({ chatId: "CHAT_C", chatWorldbook: "BOOK_A", loadLibs: false });
  try {
    assert.equal(e2.TavernHelper.getChatWorldbookName("current"), "BOOK_A");
    assert.deepEqual(await e2.TavernHelper.getWorldbook("BOOK_A"), []);
    await e2.switchChat("CHAT_D", [], { chatWorldbook: "BOOK_B" });
    assert.equal(e2.TavernHelper.getChatWorldbookName("current"), "BOOK_B");
    assert.deepEqual(await e2.TavernHelper.getWorldbook("BOOK_B"), []);
  } finally {
    e2.uninstall();
  }
});
