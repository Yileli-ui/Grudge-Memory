// v6 / v7 双向可读(设计 D10 一 22、D0 六 10):假酒馆里跑真实的 status_logic.js(v6 管线)与 v7 runner/commit。
// v7 写三楼 → 切 v6 写两楼 → 切回 v7 写一楼,核对字段、时效格式、锁、轮次、模块数据、概览;另加三条:
// v6 卡的面板读数能显示本楼;v6 在同一正文上重写 v7 楼后锁与覆盖层仍被 v7 认可并标"本楼曾由 v6 写入";
// 存在 v7 种子格与清空格时切 v6,v6 新楼抽取与 v6 GC 都不丢数据。
// 副模型的假回复:v7 为变更块文本,v6 为 JSON 增量;不调用任何外部接口。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_roundtrip.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";

const env = await installFakeSt({ pipeline: "v7", chatId: "CHAT_RT", captureConsole: true });
const SL = await import("../scripts/status_logic.js");
SL.configureStatusHost({ isChatSaving: env.isChatSaving });
SL.initStatusMacro();
const U = await import("../scripts/utils.js");
const LIN = await import("../scripts/v7/lineage.js");
const PD = await import("../scripts/panel/panel_data.js");
const { MODULE_ROOTS } = await import("../scripts/status_roots.js");

const chat = env.chat;
const statusCfg = () => env.extensionSettings.grudge_memory_system.status;
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const v6json = (updates) => JSON.stringify({ updates });
const setPipeline = (p) => (env.cardExtensions.grudge_status_pipeline = p);
const U0 = "f0000000000b0";
const T_AWAY = "0001/01/01 10:00";

function v7snap(uid, biz, meta = {}) {
  return { ...biz, $meta: { v: 2, pipeline: "v7", floor_uid: uid, rev: 1, round: 1, ...meta } };
}
const BIZ0 = () => ({
  世界: { 时间: "0001/01/01 08:00", 当前地点: "PLACE_A", 天气: "W_A" },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
});

const slot = (i) => chat[i]?.variables?.[chat[i].swipe_id ?? 0];
const dataOf = (i) => slot(i)?.grudge_data;
const bizOf = (i) => U.toStatusView(dataOf(i) ?? {});
const cls = (i) => LIN.classifySlot(chat, i, LIN.currentSwipeId(chat[i]), SL.statusClsOpts());
const promptOf = (req) => (req?.messages ?? []).map((m) => m.content).join("\n");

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

function panelBodyOf() {
  const f = (t, i) => SL.statusBodyFor(i)(t);
  f.bodyKey = `cfg:${SL.getStatusBodyKey()}`;
  return f;
}

function freshChat() {
  env.resetChat([aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] })]);
  env.ctx.chatId = "CHAT_RT";
  setPipeline("v7");
}

// 追加一轮(用户楼 + AI 楼)并抽取这一楼
async function round(body, reply) {
  chat.push(userFloor({ mes: `USER_${chat.length}` }), aiFloor({ mes: body, sendDate: `SD_${chat.length + 1}` }));
  const idx = chat.length - 1;
  env.replies.push(reply);
  const ok = await env.hold(SL.triggerStatusUpdate(idx));
  assert.equal(ok, true, `第 ${idx} 楼抽取失败:${JSON.stringify(env.incidents.map((i) => [i.module, i.reason]))}`);
  return idx;
}

test("v7 写三楼 → 切 v6 写两楼 → 切回 v7 写一楼:字段、时效格式、锁、轮次、模块数据、概览都接得上", async () => {
  freshChat();
  statusCfg().enabled_modules = ["地点簿"];
  statusCfg().brief_enabled = true;
  try {
    // ---- v7 三楼 ----
    const f2 = await round(
      "BODY_2 在 PLACE_ROWX 发生的事。",
      block("世界.时间 = 0001/01/01 09:00", "世界.天气 = W_2", "地点簿.PLACE_ROWX.类型 = 公共", "地点簿.PLACE_ROWX.重要度 = 普通", "地点簿.PLACE_ROWX.描述 = DESC_X", "概览 = BRIEF_2"),
    );
    const f4 = await round(
      "BODY_4 剧情。",
      block(`世界.时间 = ${T_AWAY}`, "女性角色.CHAR_F1.在场追踪.状态 = 离场", "女性角色.CHAR_F1.位置与活动 = ACT_4", "概览 = BRIEF_4"),
    );
    const c = await SL.getV7Commit();
    const lk = await env.hold(c.setLock({ msgId: f4, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(f4) }));
    assert.equal(lk.ok, true, JSON.stringify(lk));
    const f6 = await round("BODY_6 剧情。", block("世界.时间 = 0001/01/01 11:00", "女性角色.CHAR_F1.基本设定 = BASE_TRY", "概览 = BRIEF_6"));
    const r6 = dataOf(f6).$meta.round;
    assert.deepEqual([dataOf(f2).$meta.round, dataOf(f4).$meta.round, r6], [2, 3, 4]);
    assert.equal(dataOf(f6).女性角色.CHAR_F1.基本设定, "BASE_F1", "v7 楼上锁生效");
    assert.equal(dataOf(f6).女性角色.CHAR_F1.位置与活动, "ACT_4", "v7 楼的尾戳在 $meta.ts 里,字段本身不带");
    assert.equal(dataOf(f6).$meta.ts["女性角色.CHAR_F1.位置与活动"].t, T_AWAY);

    // ---- 切 v6 两楼 ----
    setPipeline("v6");
    const f8 = await round("BODY_8 剧情。", v6json({ 世界: { 时间: "0001/01/01 12:00" } }));
    const p8 = promptOf(env.requests.at(-1));
    assert.ok(p8.includes(`ACT_4[${T_AWAY}]`), "v6 副模型看到的时效格式与改造前一致");
    assert.ok(!p8.includes("DESC_X") && !p8.includes("PLACE_ROWX"), "v6 副模型视图不含模块根");
    const f10 = await round("BODY_10 剧情。", v6json({ 世界: { 时间: "0001/01/01 13:00" } }));
    for (const i of [f8, f10]) {
      const d = dataOf(i);
      assert.equal(d.女性角色.CHAR_F1.位置与活动, `ACT_4[${T_AWAY}]`, `v6 楼 ${i} 把尾戳写回字段本身`);
      assert.deepEqual(d.地点簿, { PLACE_ROWX: { 类型: "公共", 重要度: "普通", 描述: "DESC_X" } }, `v6 楼 ${i} 模块数据原样留着`);
      assert.equal(d.$meta.pipeline, "v6");
      assert.equal(d.$meta.floor_uid, undefined, "v6 新楼不带楼级 id");
      assert.equal(slot(i).grudge_brief, undefined, "v6 不写概览");
      assert.equal(cls(i).kind, "own");
    }
    assert.equal(dataOf(f10).世界.时间, "0001/01/01 13:00");
    // v6 卡的主模型视图:尾戳照旧,模块根不出
    const mainV6 = SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS}}", undefined, "main");
    assert.ok(mainV6.includes(`ACT_4[${T_AWAY}]`) && !mainV6.includes("DESC_X"), mainV6);

    // ---- 切回 v7 一楼 ----
    setPipeline("v7");
    const f12 = await round("BODY_12 在 PLACE_ROWX 继续。", block("世界.时间 = 0001/01/01 14:00", "女性角色.CHAR_F1.基本设定 = BASE_TRY2", "概览 = BRIEF_12"));
    const d12 = dataOf(f12);
    assert.equal(d12.$meta.round, r6 + 3, "轮次:最近的可信 v7 楼 + 其后自有快照楼数 + 1");
    assert.ok(d12.$meta.locks["女性角色.CHAR_F1.基本设定"], "锁沿血统从最近的可信 v7 楼接上");
    assert.equal(d12.女性角色.CHAR_F1.基本设定, "BASE_F1", "锁照样拦下模型改写");
    assert.ok(d12.$meta.dropped.some((x) => x.code === "locked"));
    assert.equal(d12.女性角色.CHAR_F1.位置与活动, "ACT_4", "v6 楼的尾戳迁回 $meta.ts");
    assert.equal(d12.$meta.ts["女性角色.CHAR_F1.位置与活动"].t, T_AWAY, "戳值以戳本身为准");
    assert.deepEqual(d12.地点簿, { PLACE_ROWX: { 类型: "公共", 重要度: "普通", 描述: "DESC_X" } }, "模块数据接上");
    assert.ok(d12.$meta.rows.地点簿.PLACE_ROWX, "rows 缺省补齐");
    assert.equal(d12.世界.时间, "0001/01/01 14:00");
    assert.equal(d12.世界.天气, "W_2");
    assert.equal(slot(f12).grudge_brief.text, "BRIEF_12");
    assert.equal(slot(f12).grudge_brief.to, d12.$meta.floor_uid);
    for (const [i, text] of [[f2, "BRIEF_2"], [f4, "BRIEF_4"], [f6, "BRIEF_6"]]) {
      assert.equal(slot(i).grudge_brief.text, text, `第 ${i} 楼的概览仍在`);
      assert.equal(PD.readSlot(chat, i, { bodyOf: panelBodyOf() }).brief?.text, text, "概览仍然有效");
    }
    // 主模型看到的时效格式与改造前一致
    chat.push(userFloor({ mes: "USER_LAST" }));
    const main = SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS}}", undefined, "main");
    assert.ok(main.includes(`ACT_4[${T_AWAY}]`), main);
    // 字段历史跨三段都连得上(v6 楼的戳写在值里,比较时剥掉)
    const hist = PD.fieldHistory(chat, "女性角色.CHAR_F1.位置与活动", { bodyOf: panelBodyOf() });
    assert.deepEqual(
      hist.map((h) => h.value),
      ["ACT_A", "ACT_4"],
    );
  } finally {
    delete statusCfg().enabled_modules;
    delete statusCfg().brief_enabled;
    setPipeline("v7");
  }
});

test("v6 卡的面板读数能显示本楼:v6 写的楼按自有快照显示,字段历史含 v6 楼", async () => {
  freshChat();
  setPipeline("v6");
  try {
    const f2 = await round("BODY_2 剧情。", v6json({ 世界: { 天气: "W_V6_2" } }));
    const f4 = await round("BODY_4 剧情。", v6json({ 世界: { 天气: "W_V6_4" } }));
    const bodyOf = panelBodyOf();
    for (const i of [f2, f4]) {
      const s = PD.readSlot(chat, i, { bodyOf });
      assert.equal(s.own, true, `v6 楼 ${i} 按自有快照显示`);
      assert.equal(s.legacy, true);
      assert.equal(U.toStatusView(s.data).世界.天气, i === f2 ? "W_V6_2" : "W_V6_4");
    }
    const vm = PD.buildFloorVM(chat, f4, { bodyOf, pipeline: "v6" });
    assert.ok(vm, "楼层视图可建");
    const hist = PD.fieldHistory(chat, "世界.天气", { bodyOf });
    assert.deepEqual(
      hist.map((h) => [h.idx, h.value]),
      [
        [0, "W_A"],
        [f2, "W_V6_2"],
        [f4, "W_V6_4"],
      ],
    );
  } finally {
    setPipeline("v7");
  }
});

test("v6 在同一正文上重写 v7 楼:锁与覆盖层仍被 v7 认可,该楼标 v6 写入;切回 v7 重提取后手改与锁都在", async () => {
  freshChat();
  const f2 = await round("BODY_2 剧情。", block("世界.当前地点 = PLACE_2"));
  const c = await SL.getV7Commit();
  // 面板手改一处并加一把锁
  const shown = U.toStatusView(dataOf(f2));
  const next = structuredClone(shown);
  next.世界.天气 = "W_HAND";
  assert.equal((await env.hold(c.commitSnapshotEdit({ msgId: f2, shownView: shown, newView: next, source: "你", expect: expectOf(f2) }))).ok, true);
  assert.equal((await env.hold(c.setLock({ msgId: f2, pathKey: "女性角色.CHAR_F1.基本设定", expect: expectOf(f2) }))).ok, true);
  const uid = dataOf(f2).$meta.floor_uid;
  // 切 v6,对同一楼(正文不变)重新同步
  setPipeline("v6");
  try {
    env.replies.push(v6json({ 世界: { 当前地点: "PLACE_V6" }, 女性角色: { CHAR_F1: { 基本设定: "BASE_V6" } } }));
    assert.equal(await env.hold(SL.triggerStatusUpdate(f2)), true);
    const d6 = dataOf(f2);
    assert.equal(d6.$meta.pipeline, "v6");
    assert.equal(d6.$meta.v, 1);
    assert.equal(d6.$meta.floor_uid, uid, "v6 保留楼级 id");
    assert.ok(d6.$meta.locks["女性角色.CHAR_F1.基本设定"], "v6 保留锁");
    assert.ok(d6.$meta.overlay["世界.天气"], "v6 保留覆盖层");
    const k = cls(f2);
    assert.equal(k.kind, "own");
    assert.equal(k.trustedV7, true, "不因 v6 重写判不可信");
    assert.equal(k.v6Written, true, "标本楼曾由 v6 写入");
    const bodyOf = panelBodyOf();
    assert.equal(PD.readSlot(chat, f2, { bodyOf }).v6Written, true);
    assert.equal(PD.changesForFloor(chat, f2, { bodyOf }).v6Written, true);
  } finally {
    setPipeline("v7");
  }
  // 切回 v7 重提取同一楼:覆盖层重放、锁生效
  env.replies.push(block("世界.当前地点 = PLACE_V7", "女性角色.CHAR_F1.基本设定 = BASE_TRY"));
  assert.equal(await env.hold(SL.triggerStatusUpdate(f2, { kind: "manual" })), true);
  const d = dataOf(f2);
  assert.equal(d.$meta.pipeline, "v7");
  assert.equal(d.$meta.floor_uid, uid);
  assert.equal(d.世界.天气, "W_HAND", "手改经覆盖层重放");
  assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_F1", "锁仍拦下模型改写");
  assert.equal(d.世界.当前地点, "PLACE_V7");
});

test("存在 v7 种子格与清空格时切 v6:v6 新楼抽取与 v6 GC 都不丢数据,种子原样留着", async () => {
  freshChat();
  statusCfg().enabled_modules = ["地点簿"];
  try {
    const f2 = await round(
      "BODY_2 在 PLACE_ROWX 发生的事。",
      block("世界.当前地点 = PLACE_2", "地点簿.PLACE_ROWX.类型 = 公共", "地点簿.PLACE_ROWX.重要度 = 普通", "地点簿.PLACE_ROWX.描述 = DESC_X"),
    );
    const f4 = await round("BODY_4 剧情。", block("世界.天气 = W_4"));
    const c = await SL.getV7Commit();
    // 4 楼经楼层管理器"删除":只留 cleared 种子
    const cleared = await env.hold(c.clearFloorBusiness({ msgId: f4, expect: expectOf(f4, "latest") }));
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(dataOf(f4), undefined);
    assert.equal(slot(f4).grudge_seed.kind, "cleared");
    // 6 楼:新 swipe 刚写了种子、还没抽取
    chat.push(userFloor({ mes: "USER_5" }), aiFloor({ mes: "BODY_6 新回复。", sendDate: "SD_6" }));
    const f6 = chat.length - 1;
    const seed6 = {
      v: 2,
      pipeline: "v7",
      kind: "swipe",
      floor_uid: "f0000000000c6",
      rev: 0,
      locks: {},
      origin: { from_floor_uid: null, from_swipe: 0, from_send_date: null, from_raw_hash: null, from_rev: null, overlay_count: 0, overlay_copy: {}, at: "2026-01-01T00:00:00.000Z" },
      at: "2026-01-01T00:00:00.000Z",
    };
    slot(f6).grudge_seed = structuredClone(seed6);
    const seed4 = structuredClone(slot(f4).grudge_seed);
    // 切 v6:新楼抽取以 2 楼为底座(种子格与清空格都没有业务数据)
    setPipeline("v6");
    assert.equal(SL.findBaseStatus(f6 + 2).id, f2);
    const f8 = await round("BODY_8 剧情。", v6json({ 世界: { 天气: "W_V6" } }));
    const d8 = dataOf(f8);
    assert.equal(d8.世界.当前地点, "PLACE_2");
    assert.equal(d8.世界.天气, "W_V6");
    assert.equal(d8.女性角色.CHAR_F1.基本设定, "BASE_F1");
    assert.deepEqual(d8.地点簿, { PLACE_ROWX: { 类型: "公共", 重要度: "普通", 描述: "DESC_X" } });
    // v6 GC:结果框里没有模块根,写回时从本楼挂回(与设置页"写入"按钮同一写法)
    env.replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_GC6" } }));
    const gc = await env.hold(SL.executeGCProcess());
    assert.equal(gc.targetMsgId, f8);
    const shown = U.yamlToObject(gc.yaml);
    delete shown.地点簿;
    assert.equal(await SL.saveStatusToMessage(gc.targetMsgId, { grudge_data: shown }, "manual_ui", { reattachRoots: MODULE_ROOTS }), true);
    const g8 = dataOf(f8);
    assert.equal(g8.世界.当前地点, "PLACE_GC6");
    assert.equal(g8.世界.天气, "W_V6");
    assert.deepEqual(g8.地点簿, { PLACE_ROWX: { 类型: "公共", 重要度: "普通", 描述: "DESC_X" } }, "模块根挂回");
    assert.deepEqual(slot(f4).grudge_seed, seed4, "清空格的种子不动");
    assert.deepEqual(slot(f6).grudge_seed, seed6, "种子格不动");
    assert.equal(dataOf(f4), undefined);
    assert.equal(dataOf(f6), undefined);
    // 切回 v7:清空格的锁与种子仍被认出
    setPipeline("v7");
    assert.equal(LIN.readSeed(chat, f4, 0)?.kind, "cleared");
  } finally {
    delete statusCfg().enabled_modules;
    setPipeline("v7");
  }
});
