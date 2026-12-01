// floor_io 单测(设计 D10 一 24):Expect 各项核对与失败码(chatId 必填)、楼号数字化、只改三个键、
// 种子写入与删除、marker 规则(当前格以 mes 为准)、persistChat 先等 isChatSaving 为假再保存、等待期间
// 切聊天、超时置未保存、右划生成窗口里推迟保存与自动补存、批量只保存一次与汇总事件、
// status_updated 每次写入只派发一次、克隆清理、两格对齐、判定函数的注入与加载。
// 假环境用 tests/harness/fake_st.mjs;格归属判定用按设计签名写的最小桩(lineage 与 brief 另有单测)。
// 运行:在扩展目录下 node --test tests/v7_floor_io.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { createFloorIo, readFloorSlot } from "../scripts/v7/floor_io.js";

const env = await installFakeSt({ loadLibs: false, captureConsole: false, chatId: "CHAT_A" });

// ---- 判定函数桩:floor_uid 为 UID_CLONE 的快照与种子算克隆,其余带 uid 的算可信自有 ----
const CLONE = "UID_CLONE";
const stubJudge = {
  classifySlot(chat, idx, sw) {
    const d = readFloorSlot(chat, idx, sw)?.grudge_data;
    if (!d) return { kind: "none", uid: null, trustedV7: false };
    const uid = d.$meta?.floor_uid ?? null;
    if (uid === CLONE) return { kind: "clone", uid, trustedV7: false };
    return { kind: "own", uid, trustedV7: !!uid };
  },
  readSeed(chat, idx, sw) {
    const s = readFloorSlot(chat, idx, sw)?.grudge_seed;
    return s && s.floor_uid !== CLONE ? s : null;
  },
  isBriefValid(brief, cls) {
    return !!brief && cls?.trustedV7 === true && brief.to === cls.uid;
  },
};

let panelMode = "both";
let beautify = true;

function makeIo(extra = {}, { judge = true } = {}) {
  const calls = { incidents: [], merged: [], worldbook: 0, emits: [], redraws: [] };
  const io = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    reportIncident: (...a) => calls.incidents.push(a),
    reportIncidentMerged: (...a) => calls.merged.push(a),
    syncWorldBook: () => {
      calls.worldbook += 1;
    },
    emitEvent: (name, payload) => calls.emits.push({ name, payload }),
    statusBodyFor: () => (t) => t,
    getPanelMode: () => panelMode,
    isBeautifyEnabled: () => beautify,
    redrawFloor: (id) => calls.redraws.push(id),
    savePollMs: 5,
    ...(judge ? stubJudge : {}),
    ...extra,
  });
  return { io, calls };
}

const snap = (uid, val) => ({ ROOT_A: { FIELD_A: val }, $meta: { v: 2, floor_uid: uid } });
// 写入的 Expect 至少带 chatId(D5 十三 1 的必核项)
const EX = Object.freeze({ chatId: "CHAT_A" });

// 0 楼 AI(自有)· 1 楼用户 · 2 楼 AI 两格,当前格 1 有自有快照与别的变量,格 0 只有别的变量
function fixture() {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: snap("UID_0", "VAL_0") }] }),
    userFloor({ mes: "BODY_1" }),
    aiFloor({
      swipes: ["BODY_2A", "BODY_2B"],
      swipeId: 1,
      sendDate: "SD_2",
      vars: [
        { OTHER_VAR: { KEY_A: "VAL_X" } },
        { OTHER_VAR: { KEY_A: "VAL_Y" }, grudge_data: snap("UID_2", "VAL_2") },
      ],
    }),
  ]);
  env.ctx.chatId = "CHAT_A";
  env.setChatSaving(false);
}

beforeEach(() => {
  fixture();
  panelMode = "both";
  beautify = true;
});

const chat = env.chat;
const updated = () => env.eventsOf("grudge:status_updated");

test("Expect 各项核对与失败码;chatId 必填;失败不改任何数据并按 incidentModule 上报", async () => {
  const { io, calls } = makeIo({}, { judge: true });
  const before = JSON.stringify(chat);
  const w = (o) =>
    env.hold(io.writeFloorSnapshot({ grudgeData: snap("UID_2", "VAL_NEW"), save: false, ...o, expect: { ...EX, ...o.expect } }));

  // chatId 漏传:按 invalid_input 拒绝,不论其余各项是否相符
  const raw = (o) => env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, grudgeData: snap("UID_2", "VAL_NEW"), save: false, ...o }));
  assert.equal((await raw({})).code, "invalid_input", "没有 expect");
  assert.equal((await raw({ expect: { msgRef: chat[2], slotRef: chat[2].variables[1].grudge_data } })).code, "invalid_input");
  assert.equal((await raw({ expect: { chatId: undefined } })).code, "invalid_input");
  assert.equal(calls.merged.at(-1)[4], "");
  assert.equal(calls.merged.at(-1)[5].detail, "chat_id");

  assert.equal((await w({ msgId: 2, swipeId: 1, expect: { chatId: "CHAT_B" } })).code, "chat_changed");
  assert.equal((await w({ msgId: 9, swipeId: 0 })).code, "floor_missing");
  assert.equal((await w({ msgId: 1, swipeId: 0 })).code, "floor_missing", "用户楼不可写");
  assert.equal((await w({ msgId: 2, swipeId: 1, expect: { msgRef: chat[0] } })).code, "floor_moved");
  assert.equal((await w({ msgId: 2, swipeId: -1 })).code, "invalid_input");
  assert.equal((await w({ msgId: 2, swipeId: 0.5 })).code, "invalid_input");
  assert.equal((await w({ msgId: 2, swipeId: 5 })).code, "swipe_changed");
  assert.equal((await w({ msgId: 2, swipeId: 1, expect: { slotRef: {} } })).code, "data_changed");
  assert.equal((await w({ msgId: 2, swipeId: 1, expect: { slotRef: null } })).code, "data_changed", "null 表示此刻没有快照");
  assert.equal(JSON.stringify(chat), before, "失败不改数据");

  // 右划生成窗口:当前格指向还没开的新格
  chat[2].swipe_id = 2;
  assert.equal((await w({ msgId: 2, swipeId: 2 })).code, "pending_slot");
  chat[2].swipe_id = 1;

  // 上报:缺省 status_write,键带聊天与失败码;指定 incidentModule 时用它
  assert.ok(calls.merged.every((c) => c[0] === "status_write"));
  assert.ok(calls.merged.some((c) => c[1] === "CHAT_A|data_changed"));
  assert.ok(calls.merged.some((c) => c[1] === "CHAT_A|invalid_input"));
  assert.equal(calls.merged[0][2], 10 * 60 * 1000);
  await w({ msgId: 9, swipeId: 0, incidentModule: "panel_commit" });
  assert.equal(calls.merged.at(-1)[0], "panel_commit");
  assert.equal(updated().length, 0, "失败不派发 status_updated");

  // 全部相符(msgRef 可为 WeakRef,slotRef 为该格当前对象或 null)才写入
  const ok1 = await w({
    msgId: 2,
    swipeId: 1,
    expect: { chatId: "CHAT_A", msgRef: new WeakRef(chat[2]), slotRef: chat[2].variables[1].grudge_data },
  });
  assert.deepEqual(ok1, { ok: true, code: "not_saved" });
  const ok0 = await w({ msgId: 2, swipeId: 0, expect: { chatId: "CHAT_A", msgRef: chat[2], slotRef: null } });
  assert.equal(ok0.ok, true);
  assert.equal(chat[2].variables[0].grudge_data.ROOT_A.FIELD_A, "VAL_NEW");

  // writeSeed 与 realign 同样要求 chatId
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "UID_2", rev: 0 };
  chat[2].variables[0] = { OTHER_VAR: { KEY_A: "VAL_X" } };
  assert.equal((await env.hold(io.writeSeed({ msgId: 2, swipeId: 0, seed }))).code, "invalid_input");
  assert.equal("grudge_seed" in chat[2].variables[0], false);
  assert.equal((await env.hold(io.realignSwipeVariables({ msgId: 2, a: 1, b: 0 }))).code, "invalid_input");
});

test("楼号数字化:数字串照常写入,世界书同步与事件里是数字;空、负数、小数、布尔拒绝", async () => {
  const { io, calls } = makeIo();
  const r = await env.hold(
    io.writeFloorSnapshot({ msgId: "2", swipeId: 1, expect: EX, grudgeData: snap("UID_2", "VAL_S"), reason: "panel_edit" }),
  );
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.equal(calls.worldbook, 1, "最新 AI 楼照常同步世界书");
  assert.deepEqual(updated(), [{ msgId: 2, swipeId: 1, reason: "panel_edit" }]);
  assert.equal(calls.emits[0].payload.messageId, 2);
  for (const bad of [null, undefined, "", " ", -1, 1.5, true, "NOT_A_NUMBER"]) {
    const res = await env.hold(io.writeFloorSnapshot({ msgId: bad, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "VAL_B"), save: false }));
    assert.equal(res.code, "invalid_input", String(bad));
  }
  assert.equal(chat[0].variables[0].grudge_data.ROOT_A.FIELD_A, "VAL_0", "空楼号不会落到第 0 楼");

  // clearClonedSlot、writeSeed、finishBatch 同样数字化
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  assert.equal(io.clearClonedSlot({ msgId: null, swipeId: 1 }).changed, false);
  const cc = io.clearClonedSlot({ msgId: "2", swipeId: 1 });
  assert.equal(cc.changed, true);
  await env.hold(cc.saving);
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "UID_2", rev: 0 };
  assert.equal((await env.hold(io.writeSeed({ msgId: null, swipeId: 0, expect: EX, seed }))).code, "invalid_input");
  assert.equal((await env.hold(io.writeSeed({ msgId: "2", swipeId: 0, expect: EX, seed }))).ok, true);
  assert.equal(chat[2].variables[0].grudge_seed, seed);
  await env.hold(io.finishBatch({ chatId: "CHAT_A", msgIds: ["2", 2, null], reason: "propagate" }));
  assert.deepEqual(updated().at(-1), { reason: "propagate", group: null, msgIds: [2] });
});

test("只改三个键:其他变量原样、换新格对象、别的格不动;undefined 不动、null 删除", async () => {
  const { io } = makeIo();
  const oldEntry0 = chat[2].variables[0];
  const oldEntry1 = chat[2].variables[1];
  const other = oldEntry1.OTHER_VAR;
  const data = snap("UID_2", "VAL_NEW");
  const brief = { v: 1, text: "TEXT_A", to: "UID_2" };
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "UID_2", rev: 0 };
  const r = await env.hold(
    io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: data, brief, seed, reason: "panel_edit" }),
  );
  assert.equal(r.ok, true);
  const e1 = chat[2].variables[1];
  assert.notEqual(e1, oldEntry1, "换成新格对象");
  assert.equal(e1.OTHER_VAR, other, "其他变量原样带过去");
  assert.equal(e1.grudge_data, data);
  assert.equal(e1.grudge_brief, brief);
  assert.equal(e1.grudge_seed, seed);
  assert.equal(chat[2].variables[0], oldEntry0, "别的格不动");
  assert.deepEqual(Object.keys(e1).sort(), ["OTHER_VAR", "grudge_brief", "grudge_data", "grudge_seed"]);

  // undefined 不动;null 删除
  await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, brief: null, seed: null, reason: "panel_edit" }));
  const e2 = chat[2].variables[1];
  assert.equal(e2.grudge_data, data, "grudgeData 未给出时不动");
  assert.equal("grudge_brief" in e2, false);
  assert.equal("grudge_seed" in e2, false);
  assert.equal(e2.OTHER_VAR, other);

  // 值不是对象时拒绝
  assert.equal(
    (await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: [], save: false }))).code,
    "invalid_input",
  );
});

test("对象形态的 variables:readFloorSlot 按下标键读且不拷贝;写入时转成数组并保留其他格", async () => {
  const { io } = makeIo();
  const entry0 = { OTHER_VAR: { KEY_A: "VAL_X" } };
  const entry1 = { grudge_data: snap("UID_2", "VAL_2") };
  chat[2].variables = { 0: entry0, 1: entry1 };
  assert.equal(readFloorSlot(chat, 2, 1), entry1);
  assert.equal(readFloorSlot(chat, 2, 0), entry0);
  assert.equal(readFloorSlot(chat, 2), entry1, "缺省读当前格");
  assert.equal(readFloorSlot(chat, 2, 7), null);
  assert.equal(readFloorSlot(chat, 9, 0), null);
  assert.equal(io.readFloorSlot(chat, 2, 1), entry1);
  await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 0, expect: EX, grudgeData: snap("UID_2", "VAL_NEW"), save: false }));
  assert.ok(Array.isArray(chat[2].variables));
  assert.equal(chat[2].variables[1], entry1);
  assert.equal(chat[2].variables[0].OTHER_VAR, entry0.OTHER_VAR);
});

test("种子:writeSeed 只在该格没有自有快照时写,必填字段不全拒绝;快照写入可删除种子", async () => {
  const { io } = makeIo();
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "UID_2", rev: 0, locks: {}, at: "AT_0" };
  const r = await env.hold(io.writeSeed({ msgId: 2, swipeId: 0, expect: { chatId: "CHAT_A", slotRef: null }, seed }));
  assert.equal(r.ok, true);
  assert.equal(chat[2].variables[0].grudge_seed, seed);
  assert.equal(chat[2].variables[0].OTHER_VAR.KEY_A, "VAL_X");
  assert.deepEqual(updated().at(-1), { msgId: 2, swipeId: 0, reason: "swipe_seed" });
  assert.equal(env.saves.length, 1);

  const own = await env.hold(io.writeSeed({ msgId: 2, swipeId: 1, expect: EX, seed }));
  assert.deepEqual(own, { ok: false, code: "has_snapshot" });
  assert.equal("grudge_seed" in chat[2].variables[1], false);
  for (const bad of [{ ...seed, floor_uid: "" }, { ...seed, v: undefined }, { ...seed, pipeline: "" }, { ...seed, rev: undefined }, null]) {
    assert.equal((await env.hold(io.writeSeed({ msgId: 2, swipeId: 0, expect: EX, seed: bad }))).code, "invalid_input");
  }

  // 第一次 v7 写入快照时消费种子:同一次写入删掉它
  const data = snap("UID_2", "VAL_NEW");
  await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 0, expect: EX, grudgeData: data, seed: null, reason: "v7_extract" }));
  assert.equal("grudge_seed" in chat[2].variables[0], false);
  assert.equal(chat[2].variables[0].grudge_data, data);
});

test("marker 规则:只补一次;去掉别的楼号的旧标记;只在旧宏或并存、美化启用、标记新加且在屏上时重绘", async () => {
  const { io, calls } = makeIo();
  const tag = "{{GRUDGE_STATUS::2}}";
  const w = (o) => env.hold(io.writeFloorSnapshot({ expect: EX, save: false, marker: true, ...o }));
  await w({ msgId: 2, swipeId: 1, grudgeData: snap("UID_2", "V1") });
  assert.equal(chat[2].swipes[1], `BODY_2B\n\n${tag}`);
  assert.equal(chat[2].mes, `BODY_2B\n\n${tag}`, "当前格同步改 mes");
  assert.deepEqual(calls.redraws, [2]);

  await w({ msgId: 2, swipeId: 1, grudgeData: snap("UID_2", "V2") });
  assert.equal(chat[2].swipes[1], `BODY_2B\n\n${tag}`, "已有标记不重复追加");
  assert.deepEqual(calls.redraws, [2], "标记不是新加的不重绘");

  // 不在屏上的格:改 swipes 不改 mes,不重绘;别的楼号的旧标记被换掉
  chat[2].swipes[0] = "BODY_2A\n\n{{GRUDGE_STATUS::7}}";
  await w({ msgId: 2, swipeId: 0, grudgeData: snap("UID_2", "V3") });
  assert.equal(chat[2].swipes[0], `BODY_2A\n\n${tag}`);
  assert.equal(chat[2].mes, `BODY_2B\n\n${tag}`);
  assert.deepEqual(calls.redraws, [2]);

  // 面板模式或美化未启用:标记照补,不重绘;marker 为假不碰正文
  panelMode = "panel";
  await w({ msgId: 0, swipeId: 0, grudgeData: snap("UID_0", "V4") });
  assert.equal(chat[0].mes, "BODY_0\n\n{{GRUDGE_STATUS::0}}");
  panelMode = "legacy";
  beautify = false;
  chat[0].swipes[0] = chat[0].mes = "BODY_0";
  await w({ msgId: 0, swipeId: 0, grudgeData: snap("UID_0", "V5") });
  assert.deepEqual(calls.redraws, [2]);
  beautify = true;
  chat[0].swipes[0] = chat[0].mes = "BODY_0";
  await w({ msgId: 0, swipeId: 0, grudgeData: snap("UID_0", "V6"), marker: false });
  assert.equal(chat[0].mes, "BODY_0");
  assert.deepEqual(calls.redraws, [2]);
  await w({ msgId: 0, swipeId: 0, grudgeData: snap("UID_0", "V7") });
  assert.deepEqual(calls.redraws, [2, 0], "旧宏模式、美化启用、新加标记:重绘");
});

test("marker 以 mes 为准:当前格 mes 与 swipes 不一致时在 mes 上追加并写回两处,只改 mes 的编辑不被撤回", async () => {
  const { io } = makeIo();
  const tag = "{{GRUDGE_STATUS::2}}";
  // 别的扩展只改了 mes(swipes 里还是旧正文)
  chat[2].mes = "BODY_2B_EDITED_IN_MES";
  const r = await env.hold(
    io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: snap("UID_2", "V1"), marker: true, save: false }),
  );
  assert.equal(r.ok, true);
  assert.equal(chat[2].mes, `BODY_2B_EDITED_IN_MES\n\n${tag}`);
  assert.equal(chat[2].swipes[1], chat[2].mes, "结果同时写回当前格的 swipes");
  assert.equal(chat[2].swipes[0], "BODY_2A", "别的格不动");

  // mes 已带本楼标记:不再追加,也不去动 swipes
  chat[2].swipes[1] = "BODY_2B_OTHER";
  await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: snap("UID_2", "V2"), marker: true, save: false }));
  assert.equal(chat[2].mes, `BODY_2B_EDITED_IN_MES\n\n${tag}`);
  assert.equal(chat[2].swipes[1], "BODY_2B_OTHER");
});

test("status_updated 每次写入只派发一次;世界书只在最新 AI 楼同步;兼容事件带新旧数据", async () => {
  const { io, calls } = makeIo();
  const old2 = chat[2].variables[1].grudge_data;
  const data = snap("UID_2", "VAL_NEW");
  const r = await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: data, reason: "v7_extract" }));
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.deepEqual(updated(), [{ msgId: 2, swipeId: 1, reason: "v7_extract" }]);
  assert.equal(calls.worldbook, 1);
  assert.equal(calls.emits.length, 1);
  const ev = calls.emits[0];
  assert.equal(ev.name, "GRUDGE_VARIABLE_UPDATE_ENDED");
  assert.equal(ev.payload.type, "v7_extract");
  assert.equal(ev.payload.messageId, 2);
  assert.equal(ev.payload.newData, data);
  assert.equal(ev.payload.oldData, old2);
  assert.equal(env.saves.length, 1);

  await env.hold(io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "V"), reason: "floor_fix" }));
  assert.equal(calls.worldbook, 1, "旧楼不同步世界书");
  assert.equal(updated().length, 2);

  // 只写概览:仍派发一次 status_updated,不发兼容事件
  await env.hold(
    io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, brief: { v: 1, text: "T", to: "UID_2" }, reason: "v7_extract" }),
  );
  assert.equal(updated().length, 3);
  assert.equal(calls.emits.length, 2);

  // emit 为假:不派发、不同步、不发兼容事件
  await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: snap("UID_2", "V9"), emit: false }));
  assert.equal(updated().length, 3);
  assert.equal(calls.worldbook, 2);
  assert.equal(calls.emits.length, 2);
});

test("persistChat 先等 isChatSaving 为假再保存:另一次保存进行中提交的改动最终落盘", async () => {
  const { io } = makeIo();
  // 另一次保存在改动之前开始,它写盘的内容不含这次改动
  env.setChatSaving(true);
  const otherSaveContent = JSON.stringify(chat);
  const p = io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: snap("UID_2", "VAL_EDIT"), reason: "panel_edit" });
  await env.hold(env.sleep(40));
  assert.equal(env.saves.length, 0, "另一次保存结束前不调 saveChat");
  assert.ok(!otherSaveContent.includes("VAL_EDIT"));
  env.setChatSaving(false);
  const r = await env.hold(p);
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.equal(env.saves.length, 1);
  assert.equal(env.saves[0].chat[2].variables[1].grudge_data.ROOT_A.FIELD_A, "VAL_EDIT", "最终落盘含这次改动");
  assert.deepEqual(env.eventsOf("grudge:save_state").at(-1), { unsaved: false, code: "saved" });
  const st = io.getSaveState();
  assert.equal(st.unsaved, false);
  assert.equal(st.lastCode, "saved");
  assert.ok(st.lastOkAt);
});

test("persistChat 等待期间切聊天返回 chat_changed,不保存并上报", async () => {
  const { io, calls } = makeIo();
  env.setChatSaving(true);
  const p = io.persistChat({ chatId: "CHAT_A" });
  await env.hold(env.sleep(15));
  env.ctx.chatId = "CHAT_B";
  const r = await env.hold(p);
  assert.deepEqual(r, { ok: false, code: "chat_changed" });
  assert.equal(env.saves.length, 0);
  const inc = calls.merged.find((c) => c[0] === "status_save");
  assert.equal(inc[1], "CHAT_A|chat_changed");
  env.setChatSaving(false);
  // 调用时就已不是那个聊天
  assert.deepEqual(await env.hold(io.persistChat({ chatId: "CHAT_A" })), { ok: false, code: "chat_changed" });
  assert.equal(env.saves.length, 0);
});

test("persistChat 超时置未保存并派发 save_state;之后保存成功清除;写入本身仍算已写入", async () => {
  const { io, calls } = makeIo({ saveWaitMs: 30 });
  env.setChatSaving(true);
  const r = await env.hold(io.persistChat());
  assert.deepEqual(r, { ok: false, code: "timeout" });
  assert.equal(io.getSaveState().unsaved, true);
  assert.equal(io.getSaveState().lastCode, "timeout");
  assert.deepEqual(env.eventsOf("grudge:save_state").at(-1), { unsaved: true, code: "timeout" });
  assert.ok(calls.merged.some((c) => c[0] === "status_save" && c[1] === "CHAT_A|timeout"));
  assert.equal(env.saves.length, 0);

  const w = await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 1, expect: EX, grudgeData: snap("UID_2", "VAL_T") }));
  assert.deepEqual(w, { ok: true, code: "timeout" }, "内存已写入,保存结果如实返回");
  assert.equal(chat[2].variables[1].grudge_data.ROOT_A.FIELD_A, "VAL_T");

  env.setChatSaving(false);
  const r2 = await env.hold(io.persistChat());
  assert.deepEqual(r2, { ok: true, code: "saved" });
  assert.equal(io.getSaveState().unsaved, false);
  assert.deepEqual(env.eventsOf("grudge:save_state").at(-1), { unsaved: false, code: "saved" });
  assert.equal(env.saves.at(-1).chat[2].variables[1].grudge_data.ROOT_A.FIELD_A, "VAL_T");
});

test("右划生成窗口里推迟保存:内存照写、置未保存并派发一次 save_state;窗口关闭(含右划失败回退)后自动补存一次", async () => {
  const { io } = makeIo({ deferPollMs: 5 });
  chat[2].swipe_id = 2; // 最后一楼正在生成新的一格
  const r = await env.hold(io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "VAL_D") }));
  assert.deepEqual(r, { ok: true, code: "deferred" });
  assert.equal(chat[0].variables[0].grudge_data.ROOT_A.FIELD_A, "VAL_D");
  assert.equal(io.getSaveState().unsaved, true);
  assert.equal(io.getSaveState().lastCode, "deferred");
  assert.equal(io.getSaveState().deferred, true);
  assert.deepEqual(env.eventsOf("grudge:save_state"), [{ unsaved: true, code: "deferred" }]);
  // 同一段推迟里再写一次(同一楼的已有格):照写,不重复派发
  const r2 = await env.hold(io.writeFloorSnapshot({ msgId: 2, swipeId: 0, expect: EX, grudgeData: snap("UID_2", "VAL_D") }));
  assert.deepEqual(r2, { ok: true, code: "deferred" });
  assert.equal(env.eventsOf("grudge:save_state").length, 1);
  await env.hold(env.sleep(40));
  assert.equal(env.saves.length, 0, "窗口开着不保存");

  // 右划失败回退(酒馆这条路径不保存):窗口关闭后自动补存,改动落盘
  chat[2].swipe_id = 1;
  await env.hold(env.waitFor(() => env.saves.length === 1 && !io.getSaveState().unsaved, 2000));
  assert.equal(env.saves[0].chat[0].variables[0].grudge_data.ROOT_A.FIELD_A, "VAL_D");
  assert.equal(env.saves[0].chat[2].variables[0].grudge_data.ROOT_A.FIELD_A, "VAL_D");
  assert.deepEqual(env.eventsOf("grudge:save_state").at(-1), { unsaved: false, code: "saved" });
  assert.equal(io.getSaveState().deferred, false);
  await env.hold(env.sleep(40));
  assert.equal(env.saves.length, 1, "只补存一次");
});

test("推迟的保存:flushDeferredSave 立即核对;切聊天作罢并熄灭未保存灯;别的保存成功顺带清掉;等太久放弃但灯留着", async () => {
  const { io, calls } = makeIo({ deferPollMs: 60000 }); // 只靠手动补存
  chat[2].swipe_id = 2;
  await env.hold(io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "V1") }));
  assert.deepEqual(await env.hold(io.flushDeferredSave()), { ok: true, code: "deferred" }, "窗口还开着");
  assert.equal(env.saves.length, 0);
  chat[2].swipe_id = 1;
  assert.deepEqual(await env.hold(io.flushDeferredSave()), { ok: true, code: "saved" });
  assert.equal(env.saves.length, 1);
  assert.equal(io.getSaveState().unsaved, false);
  assert.equal(await io.flushDeferredSave(), null, "没有推迟的保存");

  // 推迟期间切了聊天:作罢、上报,未保存灯只对当前聊天有意义,熄灭
  chat[2].swipe_id = 2;
  await env.hold(io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "V2") }));
  env.ctx.chatId = "CHAT_B";
  assert.deepEqual(await env.hold(io.flushDeferredSave()), { ok: false, code: "chat_changed" });
  assert.equal(io.getSaveState().unsaved, false);
  assert.deepEqual(env.eventsOf("grudge:save_state").at(-1), { unsaved: false, code: "chat_changed" });
  assert.ok(calls.merged.some((c) => c[0] === "status_save" && c[1] === "CHAT_A|chat_changed"));
  assert.equal(env.saves.length, 1);

  // 窗口关闭后别的写入先保存成功:推迟随之清掉
  env.ctx.chatId = "CHAT_A";
  await env.hold(io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "V3") }));
  assert.equal(io.getSaveState().deferred, true);
  chat[2].swipe_id = 1;
  assert.deepEqual(await env.hold(io.persistChat({ chatId: "CHAT_A" })), { ok: true, code: "saved" });
  assert.equal(io.getSaveState().deferred, false);
  assert.equal(await io.flushDeferredSave(), null);

  // 窗口一直不关:到上限放弃补存并上报,未保存灯留着供"重试保存"
  const b = makeIo({ deferPollMs: 5, deferMaxMs: 20 });
  chat[2].swipe_id = 2;
  await env.hold(b.io.writeFloorSnapshot({ msgId: 0, swipeId: 0, expect: EX, grudgeData: snap("UID_0", "V4") }));
  await env.hold(env.waitFor(() => !b.io.getSaveState().deferred, 2000));
  assert.equal(b.io.getSaveState().unsaved, true);
  assert.ok(b.calls.merged.some((c) => c[0] === "status_save" && c[1] === "CHAT_A|deferred_timeout"));
  assert.equal(env.saves.length, 2);
  chat[2].swipe_id = 1;
});

test("批量写入:逐楼不保存不派发,收尾只保存一次、只派发一次汇总事件、世界书同步一次", async () => {
  const { io, calls } = makeIo();
  for (const [msgId, swipeId] of [
    [0, 0],
    [2, 1],
  ]) {
    const r = await env.hold(
      io.writeFloorSnapshot({
        msgId,
        swipeId,
        expect: EX,
        grudgeData: snap(`UID_${msgId}`, "VAL_B"),
        reason: "propagate",
        save: false,
        emit: false,
      }),
    );
    assert.deepEqual(r, { ok: true, code: "not_saved" });
  }
  assert.equal(env.saves.length, 0);
  assert.equal(updated().length, 0);
  assert.equal(calls.worldbook, 0);
  assert.equal(calls.emits.length, 0);
  const r = await env.hold(io.finishBatch({ chatId: "CHAT_A", msgIds: [0, 2, 2], reason: "propagate", group: "GRP_A" }));
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.equal(env.saves.length, 1);
  assert.deepEqual(updated(), [{ reason: "propagate", group: "GRP_A", msgIds: [0, 2] }]);
  assert.equal(calls.worldbook, 1);

  env.ctx.chatId = "CHAT_B";
  assert.deepEqual(await env.hold(io.finishBatch({ chatId: "CHAT_A", msgIds: [0], reason: "undo_group" })), {
    ok: false,
    code: "chat_changed",
  });
  assert.equal(env.saves.length, 1);
  assert.equal(updated().length, 1);
});

test("clearClonedSlot:只删克隆的快照与种子、无效概览;续写不删快照;清空格保留自己的概览;无改动不保存", async () => {
  const { io } = makeIo();
  const other = chat[2].variables[1].OTHER_VAR;
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  chat[2].variables[1].grudge_seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: CLONE, rev: 0 };
  chat[2].variables[1].grudge_brief = { v: 1, text: "T", to: CLONE };
  const r = io.clearClonedSlot({ msgId: 2, swipeId: 1 });
  assert.equal(r.changed, true);
  assert.deepEqual(r.removed.sort(), ["grudge_brief", "grudge_data", "grudge_seed"]);
  assert.deepEqual(Object.keys(chat[2].variables[1]), ["OTHER_VAR"]);
  assert.equal(chat[2].variables[1].OTHER_VAR, other);
  assert.deepEqual(updated(), [{ msgId: 2, swipeId: 1, reason: "clone_cleared" }]);
  assert.deepEqual(await env.hold(r.saving), { ok: true, code: "saved" });
  assert.equal(env.saves.length, 1);

  // 续写(keepData):快照不删,克隆概览照删
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  chat[2].variables[1].grudge_brief = { v: 1, text: "T", to: CLONE };
  const r2 = io.clearClonedSlot({ msgId: 2, swipeId: 1, keepData: true });
  assert.deepEqual(r2.removed, ["grudge_brief"]);
  assert.equal(chat[2].variables[1].grudge_data.$meta.floor_uid, CLONE);
  await env.hold(r2.saving);

  // 自有快照与有效概览:不动、不派发、不保存
  chat[2].variables[1] = { grudge_data: snap("UID_2", "V"), grudge_brief: { v: 1, text: "T", to: "UID_2" } };
  const savesBefore = env.saves.length;
  const eventsBefore = updated().length;
  const r3 = io.clearClonedSlot({ msgId: 2 });
  assert.equal(r3.changed, false);
  assert.equal(env.saves.length, savesBefore);
  assert.equal(updated().length, eventsBefore);

  // 楼层管理器清空的格:只剩 cleared 种子,概览指向本格楼级 id,保留
  chat[2].variables[1] = {
    grudge_seed: { v: 2, pipeline: "v7", kind: "cleared", floor_uid: "UID_2", rev: 3 },
    grudge_brief: { v: 1, text: "T", to: "UID_2" },
  };
  assert.equal(io.clearClonedSlot({ msgId: 2, swipeId: 1 }).changed, false);

  // 用户楼、越界格、没有变量:不动
  assert.equal(io.clearClonedSlot({ msgId: 1, swipeId: 0 }).changed, false);
  assert.equal(io.clearClonedSlot({ msgId: 2, swipeId: 5 }).changed, false);
  assert.equal(io.clearClonedSlot({ msgId: 9, swipeId: 0 }).changed, false);
});

test("realignSwipeVariables:交换两格变量、上报并派发 realign;两格快照身份任一变化拒绝", async () => {
  const { io, calls } = makeIo();
  const e0 = chat[2].variables[0];
  const e1 = chat[2].variables[1];
  assert.deepEqual(
    await env.hold(io.realignSwipeVariables({ msgId: 2, a: 1, b: 0, expect: { chatId: "CHAT_A", slotRef: {} } })),
    { ok: false, code: "data_changed" },
  );
  assert.deepEqual(
    await env.hold(io.realignSwipeVariables({ msgId: 2, a: 1, b: 0, expect: { ...EX, slotRef: e1.grudge_data, slotRefB: {} } })),
    { ok: false, code: "data_changed" },
  );
  assert.equal((await env.hold(io.realignSwipeVariables({ msgId: 2, a: 1, b: 1, expect: EX }))).code, "invalid_input");
  assert.equal((await env.hold(io.realignSwipeVariables({ msgId: 2, a: 1, b: 4, expect: EX }))).code, "invalid_input");
  assert.equal(chat[2].variables[0], e0, "拒绝时不动");

  const r = await env.hold(
    io.realignSwipeVariables({ msgId: 2, a: 1, b: 0, expect: { chatId: "CHAT_A", msgRef: chat[2], slotRef: e1.grudge_data, slotRefB: null } }),
  );
  assert.deepEqual(r, { ok: true, code: "saved" });
  assert.equal(chat[2].variables[0], e1);
  assert.equal(chat[2].variables[1], e0);
  assert.ok(calls.merged.some((c) => c[0] === "status_swipe_align" && c[1] === "CHAT_A|hash_realign"));
  assert.deepEqual(updated(), [{ msgId: 2, swipeId: 1, reason: "realign" }]);
  assert.equal(calls.worldbook, 1);
  assert.equal(env.saves.length, 1);
});

test("判定函数:deps 未给时由加载器补上;加载失败时不删不写、上报 v7_load 与一次未就位", async () => {
  // 加载器补上
  const { io } = makeIo({ judgeLoader: async () => ({ ...stubJudge }) }, { judge: false });
  await io.ready();
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  const cleared = io.clearClonedSlot({ msgId: 2, swipeId: 1 });
  assert.equal(cleared.changed, true);
  await env.hold(cleared.saving);

  // 加载失败
  fixture();
  const b = makeIo({ judgeLoader: async () => ({ errors: [{ what: "lineage", error: "ERR_A" }] }) }, { judge: false });
  await b.io.ready();
  assert.equal(b.calls.incidents.length, 1);
  assert.equal(b.calls.incidents[0][0], "v7_load");
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  assert.equal(b.io.clearClonedSlot({ msgId: 2, swipeId: 1 }).changed, false);
  assert.equal(chat[2].variables[1].grudge_data.$meta.floor_uid, CLONE, "判不准不删");
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "UID_2", rev: 0 };
  assert.deepEqual(await env.hold(b.io.writeSeed({ msgId: 2, swipeId: 0, expect: EX, seed })), { ok: false, code: "not_ready" });
  assert.equal("grudge_seed" in chat[2].variables[0], false);
  assert.equal(b.calls.merged.filter((c) => c[1] === "judge_unavailable").length, 1, "未就位只报一次");

  // 加载器本身抛错
  const c = makeIo({ judgeLoader: () => Promise.reject(new Error("ERR_B")) }, { judge: false });
  await c.io.ready();
  assert.equal(c.calls.incidents[0][0], "v7_load");

  // 只缺概览有效性函数:克隆快照照删,概览不动
  fixture();
  const d = makeIo({ isBriefValid: null, judgeLoader: async () => ({}) });
  await d.io.ready();
  chat[2].variables[1].grudge_data = snap(CLONE, "VAL_C");
  chat[2].variables[1].grudge_brief = { v: 1, text: "T", to: CLONE };
  const rd = d.io.clearClonedSlot({ msgId: 2, swipeId: 1 });
  assert.deepEqual(rd.removed, ["grudge_data"]);
  assert.ok(chat[2].variables[1].grudge_brief);
  await env.hold(rd.saving);
});

test("判定函数:deps 与加载器都没给时直接用 lineage 与 brief 的真实现,创建后同步可用;传给判定的带配置指纹", async () => {
  const { classifySlot, clearLineageCache } = await import("../scripts/v7/lineage.js");
  clearLineageCache();
  const seen = [];
  const io = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    reportIncident: () => {},
    reportIncidentMerged: () => {},
    syncWorldBook: () => {},
    emitEvent: () => {},
    statusBodyFor: () => (t) => t,
    getStatusBodyKey: () => {
      seen.push("key");
      return "KEY_A";
    },
    getPanelMode: () => "both",
    savePollMs: 5,
  });
  // 2 楼格 1 的快照 uid 与 0 楼相同:真实 classifySlot 判为克隆
  chat[2].variables[1].grudge_data = snap("UID_0", "VAL_C");
  assert.equal(classifySlot(chat, 2, 1).kind, "clone");
  const r = io.clearClonedSlot({ msgId: 2, swipeId: 1 });
  assert.equal(r.changed, true, "不必先等 ready()");
  assert.deepEqual(r.removed, ["grudge_data"]);
  assert.ok(seen.length > 0, "判定时取了配置指纹");
  await env.hold(r.saving);
});
