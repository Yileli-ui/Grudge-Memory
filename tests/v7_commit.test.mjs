// commit 单测(设计 D10 一 25):预览令牌(过期、快照对象变化、not_latest、切聊天作废、作废时恢复倒计时与 GC 待写);
// commitGc 的手改差分(令牌 ops 在前、你 的差分在后);previewDirect;clearFloorBusiness 之后该格只有种子、之后的抽取
// 沿用其锁、对这一楼本身重新提取后清空前的锁从种子恢复进 lock_ops(核验遗留 6),undoClearFloor 还原;无 $meta 旧楼与
// 带 P1 $meta 旧楼上 correctOldFloor 与 commitSnapshotEdit 只改目标路径、其余业务字段逐字保留、写后取得 floor_uid 且
// classifySlot 仍为 own(核验遗留 4);commitPreviewToken 带当前持锁令牌不被自己的锁拦下、不带照常被拦(核验遗留 6);
// restoreEvicted;renameEntity;confirmPendingDelete;applyGreetingPreset 在没有快照的第 0 楼建首份快照;直接提交的
// 目标解析(没有任何快照时 no_status_floor,最新状态楼之后的楼不是目标)。
// 另有:闸门各条件、撤销与重做与冲突、组撤销、带到现在、向后传播(批量只保存一次)、带入手改、锁与钉选、概览手改、
// 回滚准备的时效写回。
// 核验意见修复后补的(文件末尾一节):改名、带入改名、删真角色、删簿册行、新增列表项的撤销逐字复原与重做回原位;
// 最新状态楼以旧楼规则调用时闸门照最新状态楼规则拦下、向后传播途经它时只拦这一楼;带到现在与向后传播的键校验与
// 二次确认;开场白预设不写只剩 $meta 的数据;你 的变更全被拦下时旧楼也返回 invalid_input;非当前格的 Expect 核对;
// 组撤销区分"已撤销"与"楼不在";格归属判定缓存键含状态正则配置指纹。
// 假环境用 tests/harness/fake_st.mjs;真实的 engine、lineage、floor_io、gen_lifecycle、status_countdown、runner。
// 运行:在扩展目录下 node --test tests/v7_commit.test.mjs
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { hashText, normalizeFloorBody, toStatusView } from "../scripts/utils.js";
import { createFloorIo } from "../scripts/v7/floor_io.js";
import { classifySlot, readSeed, clearLineageCache, findLineageBase } from "../scripts/v7/lineage.js";
import { isBriefValid } from "../scripts/v7/modules/brief.js";
import * as realEngine from "../scripts/v7/engine.js";
import * as gen from "../scripts/gen_lifecycle.js";
import * as cd from "../scripts/status_countdown.js";
import { buildUndoOps, commitExtraOps, createV7Commit, findUndoConflicts, overlayToOps, partialText, resolveDirectTarget, restoreOverlay } from "../scripts/v7/commit.js";
import { createV7Runner } from "../scripts/v7/runner.js";
import { itemToken } from "../scripts/v7/paths.js";
import { carriableOverlayCount } from "../scripts/v7/meta.js";

const env = await installFakeSt({ loadLibs: false, captureConsole: false, chatId: "CHAT_A", pipeline: "v7" });
const chat = env.chat;

const U0 = "f00000000000a";
const U2 = "f00000000000b";
const U4 = "f00000000000c";
const U6 = "f00000000000d";

function v7snap(uid, biz, meta = {}) {
  return {
    ...biz,
    $meta: {
      v: 2,
      pipeline: "v7",
      floor_uid: uid,
      rev: 1,
      round: 1,
      base_uid: null,
      locks: {},
      lock_ops: [],
      overlay: {},
      rows: {},
      evicted: {},
      ts: {},
      incomplete: {},
      pending_delete: [],
      dropped: [],
      changes_src: {},
      oplog: [],
      derive_notes: [],
      ...meta,
    },
  };
}

const BIZ = (extra = {}) => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A", ...(extra.世界 ?? {}) },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" }, ...(extra.女性角色 ?? {}) },
  ...(extra.rest ?? {}),
});

const rawHashOf = (t) => hashText(normalizeFloorBody(t));

// 0 楼 AI(U0)· 1 楼用户 · 2 楼 AI(U2,最新状态楼)
function twoFloors({ biz2, meta2 = {}, biz0 } = {}) {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, biz0 ?? BIZ()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(U2, biz2 ?? BIZ(), { round: 2, base_uid: U0, ...meta2 }) }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

let active = [];
let master = true;
let statusOn = true;
let rec;
let replies;
let gcReplies;
let busy;
let engineOverride = null;
let stEditing = false;

function makeDeps(extra = {}) {
  const floorIo = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    reportIncident: (...a) => rec.incidents.push(a),
    reportIncidentMerged: (...a) => {
      rec.merged.push(a);
      return true;
    },
    syncWorldBook: () => {},
    emitEvent: () => {},
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    getPanelMode: () => "both",
    isBeautifyEnabled: () => false,
    classifySlot,
    readSeed,
    isBriefValid,
    savePollMs: 5,
  });
  const deps = {
    getContext: () => env.ctx,
    getContextData: () => ({ userName: "USER_A", charName: "CHAR_A", charDesc: "", userPersona: "" }),
    getStatusSettings: () => ({ status_enabled: statusOn, update_management: { panel_enabled: false } }),
    resolveStatusPipeline: () => "v7",
    getActiveModules: () => active,
    isBriefActive: () => false,
    getCardModuleConfig: () => null,
    getGlobalV7Config: () => null,
    getPanelMode: () => "both",
    isMasterEnabled: () => master,
    isStEditing: () => stEditing,
    getThinkingLevel: () => "off",
    async requestStatusCompletion(msgs, { run }) {
      rec.requests.push(msgs);
      run.apiCalls++;
      const r = replies.shift();
      if (r === undefined || r?.fail) return { ok: false, err: new Error("API_FAIL"), cls: { kind: "auth", status: 401 } };
      return { ok: true, meta: { text: typeof r === "string" ? r : r.text, finish_reason: "stop", usage: null, model: "MODEL_A" } };
    },
    async getIncrementalChatContext(t, b) {
      const lines = [];
      for (let i = Math.max(b + 1, 0); i <= t; i++) if (env.chat[i]) lines.push(env.chat[i].mes);
      return { text: lines.join("\n\n") };
    },
    getCleanedContextForGC: (_f, _c, { endIdx } = {}) => env.chat.slice(0, endIdx + 1).map((m) => m.mes).join("\n"),
    getGCSettings: () => ({ gcConfig: {}, gcPrompts: [] }),
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    shouldRequeueAfterStale: () => false,
    describeStatusApiFailure: () => "API_FAIL_TEXT",
    toastText: (m, l) => rec.toasts.push([l, m]),
    async generateText(msgs) {
      rec.gcGen.push(msgs);
      const r = gcReplies.shift();
      if (!r || r.fail) throw new Error("GC_FAIL");
      return { text: r.text, finish_reason: "stop" };
    },
    reportIncident: (...a) => rec.incidents.push(a),
    reportIncidentMerged: (...a) => {
      rec.merged.push(a);
      return true;
    },
    objectToYaml: (o) => JSON.stringify(o, null, 1),
    yamlToObject: (s) => JSON.parse(s),
    saveLastBadRaw: () => {},
    floorIo,
    genLifecycle: gen,
    countdown: cd,
    getBusyInfo: () => busy,
    setGcPending(flag, info) {
      rec.gcPending.push([flag, info?.tokenId ?? null]);
      busy.gcPending = flag ? { active: true, since: Date.now(), ...info } : { active: false };
    },
    ...(engineOverride ? { engine: engineOverride } : {}),
    ...extra,
  };
  const commit = createV7Commit(deps);
  const runner = createV7Runner({ ...deps, commit });
  return { deps, commit, runner, floorIo };
}

beforeEach(() => {
  twoFloors();
  active = [];
  master = true;
  statusOn = true;
  stEditing = false;
  rec = { incidents: [], merged: [], requests: [], toasts: [], gcPending: [], gcGen: [], engineInputs: [] };
  replies = [];
  gcReplies = [];
  busy = { locked: false, running: null, queued: [], armed: { active: false, since: 0 }, recallBusy: false, gcPending: { active: false }, lockHolder: null, editing: [] };
  engineOverride = null;
  env.winEvents.length = 0;
  env.setSwipeState("none");
  gen._resetGenLifecycleForTests?.();
  cd._resetCountdownForTests?.();
  cd.configureCountdown({ getChatInfo: () => ({ chatId: env.ctx.chatId, chat: env.chat }) });
  clearLineageCache();
});

const dataAt = (i, k = null) => chat[i].variables[k ?? chat[i].swipe_id ?? 0]?.grudge_data;
const expectOf = (i) => ({ chatId: env.ctx.chatId, msgRef: new WeakRef(chat[i]), swipeId: chat[i].swipe_id ?? 0, rawHash: rawHashOf(chat[i].mes), slotRef: dataAt(i) ?? null });
const setOp = (segs, value, extra = {}) => ({ kind: "set", segs, item: null, value, line: 0, raw: "", source: "你", flags: {}, ...extra });
const delOp = (segs, flags = {}) => ({ kind: "del", segs, item: null, value: null, line: 0, raw: "", source: "你", flags });
const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");

// ------------------------------------------------------------------ 预览令牌

test("previewDirect:基线重置先预览不写,令牌确认后以存下的变更行写入(来源 重置)", async () => {
  twoFloors({ biz2: BIZ({ 女性角色: { CHAR_F2: { 基本设定: "BASE_F2", 在场追踪: { 状态: "离场" }, 身体状态: "STATE_F2", 身体详情: "DETAIL_F2" } } }) });
  const { commit } = makeDeps();
  const ops = realEngine.buildBaselineResetOps(dataAt(2), null, ["离场瞬时"]);
  assert.equal(ops.length, 2);
  const before = dataAt(2);
  const p = await commit.previewDirect({ msgId: 2, mode: "latest", ops, source: "重置", purpose: "reset", expect: expectOf(2) });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.ok(p.token);
  assert.equal(p.preview.targetMsgId, 2);
  assert.equal(p.preview.targetFloorUid, U2);
  assert.equal(p.preview.dataAfter.女性角色.CHAR_F2.身体状态, undefined);
  assert.ok(p.preview.changes.some((c) => c.kind === "del"));
  assert.equal(dataAt(2), before, "预览不写");
  assert.equal(dataAt(2).女性角色.CHAR_F2.身体状态, "STATE_F2");
  const tok = commit.getPreviewToken(p.token);
  assert.equal(tok.purpose, "reset");
  assert.equal(tok.wasLatest, true);
  assert.equal(tok.expiresAt - tok.createdAt, 10 * 60 * 1000);
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.code, "ok");
  const d = dataAt(2);
  assert.equal(d.女性角色.CHAR_F2.身体状态, undefined);
  assert.equal(d.女性角色.CHAR_F2.身体详情, undefined);
  assert.equal(d.$meta.overlay["女性角色.CHAR_F2.身体状态"].src, "重置");
  assert.equal(d.$meta.rev, 2);
  assert.equal(commit.getPreviewToken(p.token), null, "提交后作废");
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "reset");
});

test("预览令牌:快照对象变化 → token_mismatch 并作废;最新状态楼变了 → not_latest(提示带到现在)", async () => {
  const { commit } = makeDeps();
  const ops = [setOp(["世界", "媒体焦点"], "FOCUS_A")];
  const p = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置", expect: expectOf(2) });
  // 别的写入换了快照对象
  chat[2].variables[0] = { ...chat[2].variables[0], grudge_data: structuredClone(dataAt(2)) };
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.code, "token_mismatch");
  assert.equal(commit.getPreviewToken(p.token), null);
  // not_latest
  const p2 = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置", expect: expectOf(2) });
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
  chat.push(aiFloor({ mes: "BODY_4", sendDate: "SD_4", vars: [{ grudge_data: v7snap(U4, BIZ(), { round: 3 }) }] }));
  const c2 = await env.hold(commit.commitPreviewToken(p2.token));
  assert.equal(c2.code, "not_latest");
  assert.ok(c2.reason.includes("带到现在"));
  assert.equal(dataAt(2).世界.媒体焦点, undefined);
  // 过期与未知令牌
  assert.equal((await commit.commitPreviewToken("tk_none")).code, "token_expired");
});

test("预览令牌:切聊天作废(onChatChanged);没收到事件时提交核对为 chat_changed;10 分钟过期", async () => {
  const { commit } = makeDeps();
  const ops = [setOp(["世界", "媒体焦点"], "FOCUS_A")];
  const p = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置" });
  commit.onChatChanged();
  assert.equal(commit.getPreviewToken(p.token), null);
  assert.equal((await commit.commitPreviewToken(p.token)).code, "token_expired");
  const p2 = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置" });
  env.ctx.chatId = "CHAT_B";
  assert.equal((await commit.commitPreviewToken(p2.token)).code, "chat_changed");
  assert.equal(commit.getPreviewToken(p2.token), null);
  env.ctx.chatId = "CHAT_A";
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const p3 = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置" });
    mock.timers.tick(10 * 60 * 1000);
    assert.equal(commit.getPreviewToken(p3.token), null, "到期即作废");
    assert.equal((await commit.commitPreviewToken(p3.token)).code, "token_expired");
  } finally {
    mock.timers.reset();
  }
  assert.equal(dataAt(2).世界.媒体焦点, undefined);
});

test("令牌作废时恢复它占用的倒计时暂停原因与 GC 待写(GC 令牌)", async () => {
  const { commit, runner } = makeDeps();
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
  chat.push(aiFloor({ mes: "BODY_4", sendDate: "SD_4" }));
  cd.startCountdown({ msgId: 4, msgRef: chat[4], chatId: "CHAT_A", swipeId: 0, sendDate: "SD_4", seconds: 5, onFire: () => {} });
  gcReplies.push({ text: JSON.stringify({ 世界: { 媒体焦点: "GC_VAL" } }) });
  const p = await env.hold(runner.runGcPreview({}));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(busy.gcPending.active, true);
  assert.equal(busy.gcPending.tokenId, p.token);
  assert.equal(cd.getCountdownState().paused, true);
  assert.ok(cd.getCountdownState().reasons.includes(`gc:${p.token}`));
  commit.onChatChanged();
  assert.equal(busy.gcPending.active, false, "GC 待写清除");
  assert.equal(cd.getCountdownState().paused, false, "倒计时恢复");
  cd.cancelCountdown({ silent: true });
});

test("commitPreviewToken:带当前持锁令牌不被自己的锁拦下;不带时照常被锁拦成 blocked_extracting", async () => {
  const { commit } = makeDeps();
  busy.locked = true;
  busy.lockHolder = { token: "LOCK_T", purpose: "directive_queue", since: Date.now() };
  busy.queued = [{ msgId: 2, kind: "auto", chatId: "CHAT_A" }];
  const ops = [setOp(["世界", "媒体焦点"], "FOCUS_Q")];
  const blocked = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置" });
  assert.equal(blocked.code, "blocked_extracting");
  const p = await commit.previewDirect({ msgId: 2, mode: "latest", ops, purpose: "reset", source: "重置", lockToken: "LOCK_T" });
  assert.equal(p.ok, true);
  const c1 = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c1.code, "blocked_extracting");
  assert.ok(commit.getPreviewToken(p.token), "被闸门拦下不作废令牌");
  const c2 = await env.hold(commit.commitPreviewToken(p.token, { lockToken: "LOCK_T" }));
  assert.equal(c2.ok, true, JSON.stringify(c2));
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_Q");
  // armed 与 recallBusy 不因持锁令牌豁免
  const p2 = await commit.previewDirect({ msgId: 2, mode: "latest", ops: [setOp(["世界", "媒体焦点"], "FOCUS_R")], purpose: "reset", source: "重置", lockToken: "LOCK_T" });
  busy.armed = { active: true, since: Date.now() };
  assert.equal((await env.hold(commit.commitPreviewToken(p2.token, { lockToken: "LOCK_T" }))).code, "blocked_extracting");
  busy.armed = { active: false, since: 0 };
  busy.recallBusy = true;
  assert.equal((await env.hold(commit.commitPreviewToken(p2.token, { lockToken: "LOCK_T" }))).code, "blocked_extracting");
});

// ------------------------------------------------------------------ GC

test("commitGc:结果框手改时令牌 ops(来源 GC)在前、你 的差分在后;近期目标不参与差分;写后清 GC 待写", async () => {
  active = ["近期目标"];
  twoFloors({ biz2: BIZ({ rest: { 近期目标: { GOAL_A: { 目标: "GOAL_TEXT", 锚词: ["ANCHOR_A"] } } } }) });
  let seen = null;
  engineOverride = {
    ...realEngine,
    applyDirect(input) {
      if (!input.options?.preview && input.purpose === "gc") seen = input.ops.map((o) => [o.source, o.segs.join(".")]);
      return realEngine.applyDirect(input);
    },
  };
  const { commit, runner } = makeDeps();
  gcReplies.push({ text: JSON.stringify({ 世界: { 媒体焦点: "GC_VAL", 社会事件: "GC_EVT" } }) });
  const p = await env.hold(runner.runGcPreview({}));
  assert.equal(p.ok, true, JSON.stringify(p));
  const gcView = commit.getPreviewToken(p.token).gcView;
  assert.equal(gcView.近期目标, undefined, "GC 视图不含近期目标");
  const edited = structuredClone(gcView);
  edited.世界.媒体焦点 = "USER_VAL";
  edited.世界.天气 = "USER_W";
  // 非法 YAML:拒绝并保留令牌
  const bad = await env.hold(commit.commitGc(p.token, "{not json"));
  assert.equal(bad.code, "invalid_input");
  assert.ok(commit.getPreviewToken(p.token));
  const c = await env.hold(commit.commitGc(p.token, JSON.stringify(edited)));
  assert.equal(c.ok, true, JSON.stringify(c));
  const firstUser = seen.findIndex(([s]) => s === "你");
  assert.ok(firstUser > 0, "有你的差分");
  assert.ok(seen.slice(0, firstUser).every(([s]) => s === "GC"), "GC 行在前");
  assert.ok(seen.slice(firstUser).every(([s]) => s === "你"), "你 的行在后");
  const d = dataAt(2);
  assert.equal(d.世界.媒体焦点, "USER_VAL");
  assert.equal(d.世界.社会事件, "GC_EVT");
  assert.equal(d.世界.天气, "USER_W");
  assert.deepEqual(d.近期目标.GOAL_A.锚词, ["ANCHOR_A"], "近期目标原样挂回");
  assert.equal(d.$meta.overlay["世界.媒体焦点"].src, "你");
  assert.equal(d.$meta.overlay["世界.社会事件"].src, "GC");
  assert.equal(busy.gcPending.active, false);
  assert.equal(commit.getPreviewToken(p.token), null);
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "gc_write");
});

test("commitGc:没改结果框就用令牌里的变更行;GC 删真角色转为永久退场并登记待确认删除", async () => {
  twoFloors({ biz2: BIZ({ 女性角色: { CHAR_F3: { 基本设定: "BASE_F3", 在场追踪: { 状态: "在场" } } } }) });
  const { commit, runner } = makeDeps();
  gcReplies.push({ text: JSON.stringify({ 女性角色: { CHAR_F3: null } }) });
  const p = await env.hold(runner.runGcPreview({}));
  assert.equal(p.ok, true, JSON.stringify(p));
  const c = await env.hold(commit.commitGc(p.token, null));
  assert.equal(c.ok, true, JSON.stringify(c));
  const d = dataAt(2);
  assert.equal(d.女性角色.CHAR_F3.在场追踪.状态, "永久退场");
  assert.ok(d.$meta.pending_delete.some((x) => x.k === "女性角色.CHAR_F3"));
});

// ------------------------------------------------------------------ 楼层管理器删除(W8)

function threeFloors() {
  const lockE = { scope: "field", until_round: null, at_round: 2, at: "AT" };
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({
      mes: "BODY_2",
      sendDate: "SD_2",
      vars: [
        {
          grudge_data: v7snap(U2, BIZ(), {
            round: 2,
            base_uid: U0,
            locks: { "世界.当前地点": lockE },
            lock_ops: [{ k: "世界.当前地点", op: "lock", scope: "field", until_round: null, at_round: 2, at: "AT" }],
          }),
          grudge_brief: { v: 1, text: "BRIEF_2", round: 2, from: U2, to: U2, range: [2, 2], src: "模型", truncated: false, at: "AT" },
          OTHER_VAR: { KEY_A: "VAL_KEEP" },
        },
      ],
    }),
    userFloor({ mes: "USER_INPUT_BETA" }),
    aiFloor({ mes: "BODY_4", sendDate: "SD_4" }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

test("clearFloorBusiness:该格只剩种子(cleared)与概览;之后的抽取以前一个自有快照楼为底座并沿用本楼的锁", async () => {
  threeFloors();
  const { commit, runner } = makeDeps();
  const orig = dataAt(2);
  const r = await env.hold(commit.clearFloorBusiness({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.undoHandle);
  const v = chat[2].variables[0];
  assert.equal(v.grudge_data, undefined);
  assert.equal(v.grudge_seed.kind, "cleared");
  assert.equal(v.grudge_seed.floor_uid, U2);
  assert.equal(v.grudge_seed.rev, 1);
  assert.deepEqual(v.grudge_seed.lock_ops.map((o) => o.k), ["世界.当前地点"]);
  assert.equal(v.grudge_brief.text, "BRIEF_2", "概览保留");
  assert.deepEqual(v.OTHER_VAR, { KEY_A: "VAL_KEEP" }, "其他变量不动");
  assert.equal(findLineageBase(chat, 4).idx, 0, "本楼退回继承");
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "cleared");
  // 之后 4 楼的抽取:底座是 0 楼,被跳过的清空楼的锁并入
  replies.push(block("世界.当前地点 = PLACE_Z", "世界.媒体焦点 = FOCUS_Z"));
  const e4 = await env.hold(runner.runExtract(4, { chatId: "CHAT_A" }));
  assert.equal(e4.result, "written", JSON.stringify(e4));
  const d4 = dataAt(4);
  assert.equal(d4.$meta.base_uid, U0);
  assert.ok(d4.$meta.locks["世界.当前地点"], "沿用被清空楼的锁");
  assert.equal(d4.世界.当前地点, "PLACE_A", "锁拦下模型改写");
  assert.equal(d4.世界.媒体焦点, "FOCUS_Z");
  void orig;
});

test("清空后对这一楼本身重新提取:清空前的锁从种子重放并转写为本槽 lock_ops,楼级 id 沿用,种子被消费(核验遗留 6)", async () => {
  threeFloors();
  const { commit, runner } = makeDeps();
  await env.hold(commit.clearFloorBusiness({ msgId: 2, expect: expectOf(2) }));
  replies.push(block("世界.当前地点 = PLACE_Z", "世界.媒体焦点 = FOCUS_Y"));
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.equal(r.result, "written", JSON.stringify(r));
  const v = chat[2].variables[0];
  assert.equal(v.grudge_seed, undefined, "种子被消费");
  assert.equal(v.grudge_data.$meta.floor_uid, U2);
  assert.ok(v.grudge_data.$meta.locks["世界.当前地点"]);
  assert.ok(v.grudge_data.$meta.lock_ops.some((o) => o.k === "世界.当前地点" && o.op === "lock"));
  assert.equal(v.grudge_data.世界.当前地点, "PLACE_A");
  assert.equal(v.grudge_data.世界.媒体焦点, "FOCUS_Y");
  // 再重提取一次,锁仍在
  replies.push(block("世界.当前地点 = PLACE_W"));
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.ok(dataAt(2).$meta.locks["世界.当前地点"]);
});

test("undoClearFloor:还原原整份 grudge_data 与原种子;之后有写入则拒绝", async () => {
  threeFloors();
  const { commit } = makeDeps();
  const orig = dataAt(2);
  const r = await env.hold(commit.clearFloorBusiness({ msgId: 2, expect: expectOf(2) }));
  const u = await env.hold(commit.undoClearFloor(r.undoHandle));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2), orig, "原对象还原");
  assert.equal(chat[2].variables[0].grudge_seed, undefined);
  assert.equal((await commit.undoClearFloor(r.undoHandle)).code, "invalid_input", "撤销记录只用一次");
  // 清空后又被写过:拒绝
  const r2 = await env.hold(commit.clearFloorBusiness({ msgId: 2, expect: expectOf(2) }));
  chat[2].variables[0] = { ...chat[2].variables[0], grudge_seed: { ...chat[2].variables[0].grudge_seed } };
  assert.equal((await env.hold(commit.undoClearFloor(r2.undoHandle))).code, "data_changed");
});

// ------------------------------------------------------------------ 旧楼写入回归(核验遗留 4)

const LEGACY_BIZ = () => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_L", 媒体焦点: "FOCUS_L", OLD_FIELD_X: "OLD_X" },
  女性角色: {
    CHAR_F1: {
      基本设定: "BASE_L",
      在场追踪: { 状态: "离场", 上次在场时间: "0001/01/01 00:00", 离场时长: "DURATION_L" },
      身体状态: "STATE_L[0001/01/01 00:00]",
      OLD_FIELD_Y: "OLD_Y",
    },
  },
});

function legacyChat(kind) {
  const legacy = LEGACY_BIZ();
  if (kind === "p1") {
    legacy.$meta = { v: 1, pipeline: "v6", body_hash: rawHashOf("BODY_2"), model: "MODEL_P1", attempts: 1, format_attempt: 1, finish_reason: "stop" };
  }
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: legacy }] }),
    userFloor({ mes: "USER_INPUT_BETA" }),
    aiFloor({ mes: "BODY_4", sendDate: "SD_4", vars: [{ grudge_data: v7snap(U4, BIZ({ 世界: { 媒体焦点: "FOCUS_4" } }), { round: 3 }) }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

for (const kind of ["none", "p1"]) {
  test(`旧楼(${kind === "none" ? "无 $meta" : "带 P1 $meta"}):correctOldFloor 只改目标路径,其余业务字段逐字保留,写后取得 floor_uid 且仍为 own`, async () => {
    legacyChat(kind);
    const { commit } = makeDeps();
    assert.equal(classifySlot(chat, 2, 0).kind, "own", "夹具:旧楼判为自有");
    const beforeView = structuredClone(toStatusView(dataAt(2)));
    const d4 = dataAt(4);
    const r = await env.hold(commit.correctOldFloor({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_NEW")], expect: expectOf(2) }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const after = dataAt(2);
    const want = structuredClone(beforeView);
    want.世界.媒体焦点 = "FOCUS_NEW";
    assert.deepEqual(toStatusView(after), want, "只有目标路径变化");
    assert.match(after.$meta.floor_uid, /^f[0-9a-f]{12}$/);
    const cls = classifySlot(chat, 2, 0);
    assert.equal(cls.kind, "own");
    assert.equal(cls.trustedV7, true);
    assert.equal(after.$meta.overlay["世界.媒体焦点"].v, "FOCUS_NEW");
    assert.equal(dataAt(4), d4, "其后各楼不动");
    assert.equal(findLineageBase(chat, 4).idx, 2, "其后各楼的底座判定不变");
    if (kind === "p1") assert.equal(after.$meta.model, "MODEL_P1", "P1 运行信息保留");
    assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "floor_fix");
  });

  test(`旧楼(${kind === "none" ? "无 $meta" : "带 P1 $meta"}):commitSnapshotEdit(mode old)按差分改变,未改字段与旧字段原样,改动记入覆盖层`, async () => {
    legacyChat(kind);
    const { commit } = makeDeps();
    const shown = structuredClone(toStatusView(dataAt(2)));
    const next = structuredClone(shown);
    next.世界.力量动态 = "POWER_EDIT";
    const r = await env.hold(commit.commitSnapshotEdit({ msgId: 2, shownView: shown, newView: next, source: "你", expect: { ...expectOf(2), mode: "old" } }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const want = structuredClone(shown);
    want.世界.力量动态 = "POWER_EDIT";
    assert.deepEqual(toStatusView(dataAt(2)), want, "只按差分改变,旧字段与带尾戳的值原样");
    assert.equal(dataAt(2).$meta.overlay["世界.力量动态"].v, "POWER_EDIT");
    assert.match(dataAt(2).$meta.floor_uid, /^f[0-9a-f]{12}$/);
    assert.equal(classifySlot(chat, 2, 0).kind, "own");
  });
}

test("commitSnapshotEdit(mode latest):打开后快照被改写则拒写;目标已不是最新状态楼为 not_latest", async () => {
  const { commit } = makeDeps();
  const shown = structuredClone(toStatusView(dataAt(2)));
  const ex = { ...expectOf(2), mode: "latest" };
  const next = structuredClone(shown);
  next.世界.媒体焦点 = "FOCUS_YAML";
  chat[2].variables[0] = { grudge_data: structuredClone(dataAt(2)) };
  assert.equal((await env.hold(commit.commitSnapshotEdit({ msgId: 2, shownView: shown, newView: next, expect: ex }))).code, "data_changed");
  const ex2 = { ...expectOf(2), mode: "latest" };
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
  chat.push(aiFloor({ mes: "BODY_4", sendDate: "SD_4", vars: [{ grudge_data: v7snap(U4, BIZ(), { round: 3 }) }] }));
  assert.equal((await env.hold(commit.commitSnapshotEdit({ msgId: 2, shownView: shown, newView: next, expect: ex2 }))).code, "not_latest");
  chat.length = 3;
  const ok = await env.hold(commit.commitSnapshotEdit({ msgId: 2, shownView: shown, newView: next, expect: ex2 }));
  assert.equal(ok.ok, true);
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_YAML");
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "yaml_edit");
});

// ------------------------------------------------------------------ 恢复、改名、待确认删除、开场白

test("restoreEvicted:按你手改走引擎,行回到数据里,系统字段取缺省,从淘汰记录中移除", async () => {
  active = ["地点簿"];
  twoFloors({
    meta2: {
      evicted: { 地点簿: [{ key: "PLACE_X", row: { 类型: "居所", 描述: "DESC_X" }, sys: { born: 1, touched: 1, visit_round: null, visits: 0 }, reason: "删除·你", round: 2, at: "AT" }] },
    },
  });
  const { commit } = makeDeps();
  const r = await env.hold(commit.restoreEvicted({ msgId: 2, module: "地点簿", key: "PLACE_X", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = dataAt(2);
  assert.deepEqual(d.地点簿.PLACE_X, { 类型: "居所", 描述: "DESC_X", 重要度: "普通" });
  assert.equal((d.$meta.evicted.地点簿 ?? []).some((e) => e.key === "PLACE_X"), false);
  assert.ok(d.$meta.rows.地点簿.PLACE_X);
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "restore");
  assert.equal((await env.hold(commit.restoreEvicted({ msgId: 2, module: "地点簿", key: "PLACE_X" }))).code, "invalid_input");
});

test("renameEntity:条目移到新键(原位置),旧名入别称,覆盖层记改名;重提取仍是新名", async () => {
  twoFloors({ biz2: BIZ({ 女性角色: { CHAR_F9: { 基本设定: "BASE_F9", 在场追踪: { 状态: "在场" } } } }) });
  const { commit, runner } = makeDeps();
  const r = await env.hold(commit.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_F2", addAlias: true, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = dataAt(2);
  assert.deepEqual(Object.keys(d.女性角色), ["CHAR_F2", "CHAR_F9"], "原位置");
  assert.deepEqual(d.女性角色.CHAR_F2.别称, ["CHAR_F1"]);
  assert.deepEqual(d.$meta.overlay["女性角色.CHAR_F1#rename"].v, { to: "CHAR_F2", addAlias: true });
  const clash = await env.hold(commit.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F2", to: "CHAR_F9" }));
  assert.equal(clash.code, "invalid_input", "新键已存在:不写,按输入不合规返回");
  assert.ok(clash.dropped.some((x) => x.code === "target_exists"));
  assert.ok(clash.reason.includes("改名目标已存在"));
  replies.push(block("女性角色.CHAR_F2.位置与活动 = ACT_R"));
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  // 重提取以血统底座(0 楼)重算:改名先行,只有新名条目,旧名不复出
  assert.ok(dataAt(2).女性角色.CHAR_F2);
  assert.equal(dataAt(2).女性角色.CHAR_F1, undefined);
  assert.equal(dataAt(2).女性角色.CHAR_F2.位置与活动, "ACT_R");
  assert.deepEqual(dataAt(2).女性角色.CHAR_F2.别称, ["CHAR_F1"]);
});

test("删除改过名的条目后撤销再重做:日志里只动了覆盖层的改名键不参与冲突核对,重做不报假冲突", async () => {
  twoFloors();
  const { commit } = makeDeps();
  const rn = await env.hold(commit.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_RX", addAlias: false, expect: expectOf(2) }));
  assert.equal(rn.ok, true, JSON.stringify(rn));
  const del = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_RX"], { confirmedProtected: true })], expect: expectOf(2) }));
  assert.equal(del.ok, true, JSON.stringify(del));
  assert.equal(dataAt(2).女性角色.CHAR_RX, undefined);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2).女性角色.CHAR_RX.基本设定, "BASE_F1");
  assert.deepEqual(dataAt(2).$meta.overlay["女性角色.CHAR_F1#rename"]?.v, { to: "CHAR_RX", addAlias: false }, "改名记录随撤销复原");
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.code, "ok", JSON.stringify(rd));
  assert.equal(dataAt(2).女性角色.CHAR_RX, undefined);
});

test("confirmPendingDelete 以你真删并清登记;dismissPendingDelete 只清登记", async () => {
  const pd = [{ k: "女性角色.CHAR_F3", from: "模型", round: 2, at: "AT" }];
  twoFloors({ biz2: BIZ({ 女性角色: { CHAR_F3: { 基本设定: "BASE_F3", 在场追踪: { 状态: "永久退场" } } } }), meta2: { pending_delete: pd } });
  const { commit } = makeDeps();
  const r = await env.hold(commit.confirmPendingDelete({ msgId: 2, entityKey: "女性角色.CHAR_F3", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(dataAt(2).女性角色.CHAR_F3, undefined);
  assert.deepEqual(dataAt(2).$meta.pending_delete, []);
  assert.equal(dataAt(2).$meta.overlay["女性角色.CHAR_F3"].del, true, "条目级删除标记");
  twoFloors({ biz2: BIZ({ 女性角色: { CHAR_F3: { 基本设定: "BASE_F3", 在场追踪: { 状态: "永久退场" } } } }), meta2: { pending_delete: pd } });
  const r2 = await env.hold(commit.dismissPendingDelete({ msgId: 2, entityKey: "女性角色.CHAR_F3" }));
  assert.equal(r2.ok, true);
  assert.ok(dataAt(2).女性角色.CHAR_F3);
  assert.deepEqual(dataAt(2).$meta.pending_delete, []);
});

test("applyGreetingPreset:没有快照的第 0 楼以空底座建立首份快照(来源 预设),之后的抽取以它为底座", async () => {
  env.resetChat([aiFloor({ mes: "GREETING_0", sendDate: "SD_0" }), userFloor({ mes: "USER_INPUT_ALPHA" }), aiFloor({ mes: "BODY_2", sendDate: "SD_2" })]);
  const { commit, runner } = makeDeps();
  assert.equal(commit.resolveDirectTarget().code, "no_status_floor");
  const r = await env.hold(commit.applyGreetingPreset({ swipeId: 0, newView: { 世界: { 当前地点: "PLACE_P" }, 女性角色: { CHAR_F1: { 基本设定: "BASE_P" } } } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = dataAt(0);
  assert.equal(d.世界.当前地点, "PLACE_P");
  assert.equal(d.女性角色.CHAR_F1.基本设定, "BASE_P");
  assert.equal(d.女性角色.CHAR_F1.在场追踪.状态, "在场", "必填缺省");
  assert.match(d.$meta.floor_uid, /^f[0-9a-f]{12}$/);
  assert.equal(d.$meta.round, 1);
  assert.equal(d.$meta.overlay["世界.当前地点"].src, "预设");
  assert.equal(classifySlot(chat, 0, 0).kind, "own");
  assert.ok(chat[0].mes.includes("{{GRUDGE_STATUS::0}}"), "非面板模式补旧宏标记");
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "preset");
  replies.push(block("世界.媒体焦点 = FOCUS_G"));
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(dataAt(2).$meta.base_uid, d.$meta.floor_uid);
  assert.equal(dataAt(2).$meta.round, 2);
  // 已有快照时按差分写,只改变了的
  const r2 = await env.hold(commit.applyGreetingPreset({ swipeId: 0, newView: { 世界: { 当前地点: "PLACE_Q" }, 女性角色: { CHAR_F1: { 基本设定: "BASE_P", 在场追踪: { 状态: "在场" } } } } }));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(dataAt(0).世界.当前地点, "PLACE_Q");
});

test("直接提交的目标解析:没有任何快照为 no_status_floor;最新状态楼之后的楼不是目标(not_latest);继承楼为 no_status_floor", async () => {
  const { commit } = makeDeps();
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
  chat.push(aiFloor({ mes: "BODY_4", sendDate: "SD_4" }));
  assert.deepEqual([commit.resolveDirectTarget().ok, commit.resolveDirectTarget().idx], [true, 2]);
  assert.equal(commit.resolveDirectTarget({ explicitIdx: 4 }).code, "not_latest");
  assert.equal(commit.resolveDirectTarget({ explicitIdx: 1 }).code, "floor_missing", "用户楼");
  const r = await env.hold(commit.commitFloorOps({ msgId: 4, ops: [setOp(["世界", "媒体焦点"], "X")] }));
  assert.equal(r.code, "not_latest");
  assert.equal(dataAt(4), undefined, "不为尚无快照的楼生成零变更快照");
  // 继承楼(夹在两个自有快照之间、没有自有快照)
  chat[4].variables[0].grudge_data = v7snap(U4, BIZ(), { round: 3 });
  chat[2].variables[0] = {};
  clearLineageCache();
  assert.equal(resolveDirectTarget(chat, { explicitIdx: 2 }).code, "no_status_floor");
  assert.equal((await env.hold(commit.correctOldFloor({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "X")] }))).code, "no_status_floor");
  env.resetChat([aiFloor({ mes: "BODY_0" }), userFloor({ mes: "U" }), aiFloor({ mes: "BODY_2" })]);
  assert.equal(resolveDirectTarget(chat).code, "no_status_floor");
});

// ------------------------------------------------------------------ 闸门

test("写入闸门各条件:总开关、状态功能、右划窗口、酒馆编辑、切换回复、生成中、倒计时、GC 待写、旧楼规则", async () => {
  const { commit } = makeDeps();
  const g = (id = 2, o = {}) => commit.isFloorWriteBlocked(id, { mode: "latest", ...o }).code;
  assert.equal(g(), null);
  master = false;
  assert.equal(g(), "blocked_master");
  master = true;
  statusOn = false;
  assert.equal(g(), "blocked_status_off");
  statusOn = true;
  chat[2].swipe_id = 1;
  assert.equal(g(), "pending_slot");
  chat[2].swipe_id = 0;
  stEditing = true;
  assert.equal(g(), "blocked_st_editing");
  stEditing = false;
  env.setSwipeState("swiping");
  assert.equal(g(), "blocked_swiping");
  env.setSwipeState("none");
  gen.setGenerationProbe({ bodyGenerating: () => true });
  gen.recordGenerationStart("swipe", {}, false, chat, "CHAT_A");
  gen.recordAfterCommands("swipe", {}, false);
  assert.equal(g(), "blocked_generating");
  gen._resetGenLifecycleForTests();
  cd.startCountdown({ msgId: 2, msgRef: chat[2], chatId: "CHAT_A", swipeId: 0, sendDate: "SD_2", seconds: 5, onFire: () => {} });
  assert.equal(g(), "blocked_countdown");
  assert.equal(g(0, { mode: "old" }), null, "倒计时指向别的楼时旧楼可写");
  cd.cancelCountdown({ silent: true });
  busy.gcPending = { active: true, since: Date.now(), tokenId: "TK_GC" };
  assert.equal(g(), "blocked_gc_pending");
  assert.equal(g(2, { gcTokenId: "TK_GC" }), null, "该 GC 令牌自己的提交不拦");
  busy.gcPending = { active: true, since: Date.now() - 11 * 60 * 1000, tokenId: "TK_GC" };
  assert.equal(g(), null, "超过 10 分钟视为未置真");
  busy.gcPending = { active: false };
  busy.running = { msgId: 0, kind: "auto" };
  busy.locked = true;
  assert.equal(g(), "blocked_extracting");
  assert.equal(g(0, { mode: "old" }), "blocked_extracting", "旧楼:running 指向它");
  busy.running = { msgId: 2, kind: "auto" };
  assert.equal(g(0, { mode: "old" }), null, "旧楼:锁被占不影响");
  busy.locked = false;
  busy.running = null;
  busy.queued = [{ msgId: 0 }];
  assert.equal(g(0, { mode: "old" }), "blocked_extracting");
  assert.equal(g(), "blocked_extracting", "最新楼:有排队即拦");
  busy.queued = [];
  chat.push(userFloor({ mes: "U" }));
  chat.push(aiFloor({ mes: "BODY_4", sendDate: "SD_4" }));
  assert.equal(g(4), "not_latest", "最新状态楼之后的 AI 楼");
  assert.equal(g(1), "floor_missing");
});

// ------------------------------------------------------------------ 撤销与重做

test("撤销与重做:按 b 写回、覆盖层恢复为 ovb、日志标 undone 并追加 undo_of;重做撤销那条撤销记录", async () => {
  const { commit } = makeDeps();
  const c = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_1")], expect: expectOf(2) }));
  assert.equal(c.ok, true);
  assert.ok(c.oplogId);
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_1");
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  let d = dataAt(2);
  assert.equal(d.世界.媒体焦点, undefined);
  assert.equal(d.$meta.overlay["世界.媒体焦点"], undefined, "覆盖层恢复为撤销前(原来没有就删除)");
  const log = d.$meta.oplog;
  assert.equal(log.find((e) => e.id === c.oplogId).undone, true);
  assert.equal(log.at(-1).undo_of, c.oplogId);
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "undo");
  const r = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  d = dataAt(2);
  assert.equal(d.世界.媒体焦点, "FOCUS_1");
  assert.equal(d.$meta.overlay["世界.媒体焦点"].v, "FOCUS_1");
  assert.equal(d.$meta.oplog.find((e) => e.id === c.oplogId).undone, false, "原记录恢复为未撤销");
  assert.equal((await env.hold(commit.redoLast({ msgId: 2 }))).code, "invalid_input", "没有可重做的");
});

test("撤销冲突:路径当前值已不是当时写入的值时列出冲突;force 仍然撤销", async () => {
  const { commit } = makeDeps();
  const c1 = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_1")] }));
  await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_2")] }));
  const u = await env.hold(commit.undoOplog({ msgId: 2, oplogId: c1.oplogId }));
  assert.equal(u.code, "conflict");
  assert.equal(u.ok, false);
  assert.equal(u.conflicts[0].k, "世界.媒体焦点");
  assert.equal(u.conflicts[0].actual, "FOCUS_2");
  const f = await env.hold(commit.undoOplog({ msgId: 2, oplogId: c1.oplogId, force: true }));
  assert.equal(f.ok, true);
  assert.equal(dataAt(2).世界.媒体焦点, undefined);
});

test("撤销元操作:加锁与钉选各自撤回", async () => {
  active = ["地点簿"];
  twoFloors({ biz2: BIZ({ rest: { 地点簿: { PLACE_A: { 类型: "居所", 重要度: "普通" } } } }), meta2: { rows: { 地点簿: { PLACE_A: { born: 2, touched: 2, visit_round: null, visits: 0 } } } } });
  const { commit } = makeDeps();
  assert.equal((await env.hold(commit.setLock({ msgId: 2, pathKey: "世界.当前地点", scope: "field", untilRound: 5 }))).ok, true);
  assert.equal(dataAt(2).$meta.locks["世界.当前地点"].until_round, 5);
  assert.equal((await env.hold(commit.setLockExpiry({ msgId: 2, pathKey: "世界.当前地点", untilRound: 9 }))).ok, true);
  assert.equal(dataAt(2).$meta.locks["世界.当前地点"].until_round, 9);
  assert.equal((await env.hold(commit.pinRow({ msgId: 2, module: "地点簿", key: "PLACE_A" }))).ok, true);
  assert.equal(dataAt(2).$meta.rows.地点簿.PLACE_A.pin, true);
  assert.equal((await env.hold(commit.undoOplog({ msgId: 2 }))).ok, true, "撤销钉选");
  assert.equal(dataAt(2).$meta.rows.地点簿.PLACE_A.pin, undefined);
  assert.equal((await env.hold(commit.removeLock({ msgId: 2, pathKey: "世界.当前地点" }))).ok, true);
  assert.equal(dataAt(2).$meta.locks["世界.当前地点"], undefined);
  assert.equal((await env.hold(commit.undoOplog({ msgId: 2 }))).ok, true, "撤销解锁");
  assert.equal(dataAt(2).$meta.locks["世界.当前地点"].until_round, 9);
  assert.equal((await env.hold(commit.unpinRow({ msgId: 2, module: "地点簿", key: "PLACE_A" }))).ok, true);
});

test("撤销新建条目:整条删掉(不留空对象);撤销删除列表项:加回", async () => {
  const { commit } = makeDeps();
  const c = await env.hold(
    commit.commitFloorOps({
      msgId: 2,
      ops: [setOp(["女性角色", "CHAR_NEW", "基本设定"], "BASE_NEW"), setOp(["女性角色", "CHAR_NEW", "位置与活动"], "ACT_NEW")],
    }),
  );
  assert.equal(c.ok, true);
  assert.ok(dataAt(2).女性角色.CHAR_NEW);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2).女性角色.CHAR_NEW, undefined);
  assert.equal(Object.keys(dataAt(2).$meta.overlay).some((k) => k.includes("CHAR_NEW")), false);
  // 列表项删除与撤销
  twoFloors({ biz2: BIZ({ 世界: { 环境设定: ["ENV_1", "ENV_2"] } }) });
  const { commit: c2 } = makeDeps();
  const refs = (await import("../scripts/v7/paths.js")).itemRefs(dataAt(2).世界.环境设定);
  const d1 = await env.hold(c2.commitFloorOps({ msgId: 2, ops: [{ ...delOp(["世界", "环境设定"]), item: { atSeg: 1, kind: "t", id: refs[0].ref } }] }));
  assert.equal(d1.ok, true, JSON.stringify(d1));
  assert.deepEqual(dataAt(2).世界.环境设定, ["ENV_2"]);
  const u2 = await env.hold(c2.undoOplog({ msgId: 2 }));
  assert.equal(u2.ok, true, JSON.stringify(u2));
  assert.deepEqual([...dataAt(2).世界.环境设定].sort(), ["ENV_1", "ENV_2"]);
});

test("findUndoConflicts 与 overlayToOps 的纯函数口径", () => {
  const entry = { id: "OP", ops: [{ k: "世界.媒体焦点", b: null, bd: true, a: "X", ad: false, ovb: null }, { k: "$lock:世界.时间", b: null, bd: true, a: { scope: "field", until_round: null }, ad: false, ovb: null, m: "lock" }] };
  assert.equal(findUndoConflicts(entry, { view: { 世界: { 媒体焦点: "X" } }, meta: { locks: { "世界.时间": { scope: "field", until_round: null } } } }).length, 0);
  assert.equal(findUndoConflicts(entry, { view: { 世界: { 媒体焦点: "Y" } }, meta: { locks: {} } }).length, 2);
  const ops = overlayToOps({
    "女性角色.CHAR_A#rename": { v: { to: "CHAR_B", addAlias: true }, del: false, src: "你" },
    "世界.媒体焦点": { v: "VAL", del: false, src: "你" },
    "世界.社会事件": { v: null, del: true, src: "你" },
  });
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join(".")]),
    [["rename", "女性角色.CHAR_A"], ["set", "世界.媒体焦点"], ["del", "世界.社会事件"]],
  );
  assert.ok(ops.every((o) => o.source === "你"));
});

// ------------------------------------------------------------------ 带到现在、向后传播、组撤销

function fourOwnFloors() {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "U1" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(U2, BIZ({ 世界: { 媒体焦点: "OLD" } }), { round: 2 }) }] }),
    userFloor({ mes: "U3" }),
    aiFloor({ mes: "BODY_4", sendDate: "SD_4", vars: [{ grudge_data: v7snap(U4, BIZ({ 世界: { 媒体焦点: "OLD" } }), { round: 3 }) }] }),
    userFloor({ mes: "U5" }),
    aiFloor({ mes: "BODY_6", sendDate: "SD_6" }),
    userFloor({ mes: "U7" }),
    aiFloor({ mes: "BODY_8", sendDate: "SD_8", vars: [{ grudge_data: v7snap(U6, BIZ({ 世界: { 媒体焦点: "DIFF" } }), { round: 4 }) }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

test("bringToLatest:取旧楼路径的值作为手改写到最新状态楼,先预览再提交", async () => {
  fourOwnFloors();
  const { commit } = makeDeps();
  const p = await env.hold(commit.bringToLatest({ fromMsgId: 2, pathKeys: ["世界.媒体焦点"], preview: true }));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.preview.targetMsgId, 8);
  assert.equal(p.preview.dataAfter.世界.媒体焦点, "OLD");
  assert.equal(commit.getPreviewToken(p.token).purpose, "bring");
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(dataAt(8).世界.媒体焦点, "OLD");
  assert.equal(env.eventsOf("grudge:status_updated").at(-1).reason, "bring");
});

test("propagateForward:从发起楼起只处理自有快照楼、值仍为旧值才同步,遇到改写过的楼就停;批量只保存一次;组撤销整组撤回", async () => {
  fourOwnFloors();
  const { commit } = makeDeps();
  const pv = await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: true }));
  assert.equal(pv.ok, true, JSON.stringify(pv));
  assert.deepEqual(pv.floors, [2, 4], "6 楼是继承楼跳过,8 楼值已不同停下");
  const saves0 = env.saves.length;
  env.winEvents.length = 0;
  const r = await env.hold(commit.commitPreviewToken(pv.token));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.floors.map((f) => [f.msgId, f.ok]), [[2, true], [4, true]]);
  assert.equal(dataAt(2).世界.媒体焦点, "NEW");
  assert.equal(dataAt(4).世界.媒体焦点, "NEW");
  assert.equal(dataAt(8).世界.媒体焦点, "DIFF");
  assert.equal(env.saves.length - saves0, 1, "只保存一次");
  const ups = env.eventsOf("grudge:status_updated");
  assert.equal(ups.length, 1, "只派发一次汇总");
  assert.equal(ups[0].reason, "propagate");
  assert.deepEqual(ups[0].msgIds, [2, 4]);
  const e2 = dataAt(2).$meta.oplog.at(-1);
  const e4 = dataAt(4).$meta.oplog.at(-1);
  assert.equal(e2.grp, e4.grp);
  assert.deepEqual(e2.grp_floors, [U2, U4]);
  const u = await env.hold(commit.undoGroup({ grp: e2.grp }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2).世界.媒体焦点, "OLD");
  assert.equal(dataAt(4).世界.媒体焦点, "OLD");
});

test("组撤销:发起楼清单里有楼找不到时逐一列出,不 force 不撤", async () => {
  fourOwnFloors();
  const { commit } = makeDeps();
  const r = await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: false }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const grp = dataAt(2).$meta.oplog.at(-1).grp;
  // 4 楼被删
  chat.splice(3, 2);
  const u = await env.hold(commit.undoGroup({ grp }));
  assert.equal(u.code, "conflict");
  assert.ok(u.floors.some((f) => f.floorUid === U4 && f.code === "floor_missing"));
  assert.equal(dataAt(2).世界.媒体焦点, "NEW");
  const f = await env.hold(commit.undoGroup({ grp, force: true }));
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(dataAt(2).世界.媒体焦点, "OLD");
});

// ------------------------------------------------------------------ 带入手改、概览手改、回滚准备

test("carrySwipeEdits:swipe 来源按 from_raw_hash 在同楼找唯一一格用其覆盖层;找不到用 overlay_copy;同批 carry_done", async () => {
  const src = v7snap(U2, BIZ({ 世界: { 媒体焦点: "USER_VAL" } }), { round: 2, overlay: { "世界.媒体焦点": { v: "USER_VAL", del: false, src: "你", at: "AT", rev: 2 } } });
  const cur = v7snap(U2, BIZ(), {
    round: 2,
    origin: { kind: "swipe", from_floor_uid: U2, from_swipe: 0, from_send_date: "SD_2_0", from_raw_hash: rawHashOf("BODY_2A"), from_rev: 2, overlay_count: 1, overlay_copy: { "世界.媒体焦点": { v: "COPY_VAL", del: false, src: "你", at: "AT", rev: 2 } }, carried: false, at: "AT" },
  });
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "U1" }),
    aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2", vars: [{ grudge_data: src }, { grudge_data: cur }] }),
  ]);
  const { commit } = makeDeps();
  const r = await env.hold(commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = dataAt(2);
  assert.equal(d.世界.媒体焦点, "USER_VAL", "用原格当前覆盖层");
  assert.equal(d.$meta.origin.carried, true);
  assert.equal(d.$meta.origin.overlay_copy, undefined);
  assert.equal((await env.hold(commit.carrySwipeEdits({ msgId: 2 }))).code, "invalid_input", "带入后横幅不再出现");
  // 原格找不到:用保存的副本
  const cur2 = structuredClone(cur);
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "U1" }),
    aiFloor({ swipes: ["BODY_2A_EDITED", "BODY_2B"], swipeId: 1, sendDate: "SD_2", vars: [{ grudge_data: structuredClone(src) }, { grudge_data: cur2 }] }),
  ]);
  const r2 = await env.hold(commit.carrySwipeEdits({ msgId: 2 }));
  assert.equal(r2.ok, true);
  assert.equal(dataAt(2).世界.媒体焦点, "COPY_VAL");
  assert.ok(r2.warnings.some((w) => w.includes("原回复已不在")));
  // 不带入
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "U1" }),
    aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2", vars: [{ grudge_data: structuredClone(src) }, { grudge_data: structuredClone(cur) }] }),
  ]);
  const r3 = await env.hold(commit.dismissCarry({ msgId: 2 }));
  assert.equal(r3.ok, true);
  assert.equal(dataAt(2).$meta.origin.carried, true);
  assert.equal(dataAt(2).世界.媒体焦点, undefined);
});

test("commitBrief:src 记你、to 取该格可信 floor_uid;清空文字即删除概览", async () => {
  const { commit } = makeDeps();
  const r = await env.hold(commit.commitBrief({ msgId: 2, swipeId: 0, text: "BRIEF_USER", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const b = chat[2].variables[0].grudge_brief;
  assert.equal(b.text, "BRIEF_USER");
  assert.equal(b.src, "你");
  assert.equal(b.to, U2);
  assert.equal(isBriefValid(b, classifySlot(chat, 2, 0)), true);
  const d = dataAt(2);
  assert.equal((await env.hold(commit.commitBrief({ msgId: 2, swipeId: 0, text: "" }))).ok, true);
  assert.equal(chat[2].variables[0].grudge_brief, undefined);
  assert.equal(dataAt(2), d, "只动概览");
});

test("materializeChatStamps:把 v7 楼的时效写回字段、保留 $meta、可重复执行;批量只保存一次", async () => {
  twoFloors({
    biz2: BIZ({ 女性角色: { CHAR_F2: { 基本设定: "BASE_F2", 在场追踪: { 状态: "离场", 上次在场时间: "0001/01/01 00:00" }, 身体状态: "STATE_F2" } } }),
    meta2: { ts: { "女性角色.CHAR_F2.身体状态": { t: "0001/01/01 00:00", r: 2 } } },
  });
  const { commit } = makeDeps();
  const saves0 = env.saves.length;
  const progress = [];
  const r = await env.hold(commit.materializeChatStamps({ onProgress: (p) => progress.push(p) }));
  assert.equal(r.floors, 1);
  assert.equal(r.done, 1);
  assert.equal(r.stoppedReason, null);
  assert.equal(dataAt(2).女性角色.CHAR_F2.身体状态, "STATE_F2[0001/01/01 00:00]");
  assert.ok(dataAt(2).$meta.ts["女性角色.CHAR_F2.身体状态"], "$meta 不删");
  assert.equal(env.saves.length - saves0, 1);
  assert.deepEqual(progress.at(-1), { done: 1, total: 1 });
  const again = dataAt(2);
  await env.hold(commit.materializeChatStamps({}));
  assert.equal(dataAt(2), again, "已写回的不再改");
  const list = await commit.listChatsWithV7Floors();
  assert.deepEqual(list, [{ chatFile: "CHAT_A", v7Floors: 2 }]);
});

test("不是 v7 卡:所有直接提交返回 not_v7", async () => {
  const { commit } = makeDeps({ resolveStatusPipeline: () => "v6" });
  assert.equal((await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "X")] }))).code, "not_v7");
  assert.equal((await env.hold(commit.clearFloorBusiness({ msgId: 2 }))).code, "not_v7");
  assert.equal(dataAt(2).世界.媒体焦点, undefined);
});

test("受保护删除缺二次确认:整批不写,返回 needs_confirm;带确认标记后写入", async () => {
  const { commit } = makeDeps();
  const before = dataAt(2);
  const r = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_F1", "基本设定"]), setOp(["世界", "媒体焦点"], "FOCUS_C")] }));
  assert.equal(r.code, "needs_confirm");
  assert.equal(r.ok, false);
  assert.ok(r.dropped.some((d) => d.code === "needs_confirm"));
  assert.equal(dataAt(2), before, "整批不写");
  const r2 = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_F1", "基本设定"], { confirmedProtected: true }), setOp(["世界", "媒体焦点"], "FOCUS_C")] }));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(dataAt(2).女性角色.CHAR_F1.基本设定, undefined);
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_C");
});

test("removeOverlayEntry:只移除覆盖层条目,业务数据不变;Expect 的楼级 id 对不上为 floor_moved", async () => {
  const { commit } = makeDeps();
  await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_O")] }));
  assert.ok(dataAt(2).$meta.overlay["世界.媒体焦点"]);
  const bad = await env.hold(commit.removeOverlayEntry({ msgId: 2, pathKey: "世界.媒体焦点", expect: { ...expectOf(2), floorUid: "f0000000000ff" } }));
  assert.equal(bad.code, "floor_moved");
  const r = await env.hold(commit.removeOverlayEntry({ msgId: 2, pathKey: "世界.媒体焦点", expect: { ...expectOf(2), floorUid: U2 } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(dataAt(2).$meta.overlay["世界.媒体焦点"], undefined);
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_O");
});

test("写入失败码原样透出;保存超时为 save_unconfirmed(已写入)", async () => {
  const { commit } = makeDeps();
  env.setChatSaving(true);
  const slow = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    reportIncident: () => {},
    reportIncidentMerged: () => true,
    syncWorldBook: () => {},
    emitEvent: () => {},
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    getPanelMode: () => "both",
    classifySlot,
    readSeed,
    isBriefValid,
    saveWaitMs: 30,
    savePollMs: 5,
  });
  const { commit: c2 } = makeDeps({ floorIo: slow });
  const r = await env.hold(c2.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_S")] }));
  env.setChatSaving(false);
  assert.equal(r.code, "save_unconfirmed");
  assert.equal(r.ok, true);
  assert.equal(dataAt(2).世界.媒体焦点, "FOCUS_S");
  void commit;
});

for (const kind of ["none", "p1"]) {
  test(`旧楼(${kind === "none" ? "无 $meta" : "带 P1 $meta"})作为最新 AI 楼:面板改一个字段加一把锁,续写后重提取,手改与锁仍在;重提取失败时原样保留`, async () => {
    legacyChat(kind);
    chat.length = 3;
    const { commit, runner } = makeDeps();
    const e1 = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["世界", "媒体焦点"], "FOCUS_HAND")], expect: expectOf(2) }));
    assert.equal(e1.ok, true, JSON.stringify(e1));
    const e2 = await env.hold(commit.setLock({ msgId: 2, pathKey: "世界.当前地点", scope: "field" }));
    assert.equal(e2.ok, true, JSON.stringify(e2));
    // 续写:正文变长
    chat[2].mes = chat[2].swipes[0] = "BODY_2 CONTINUED";
    const kept = dataAt(2);
    replies.push({ fail: true });
    const f = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
    assert.equal(f.result, "api_failed");
    assert.equal(dataAt(2), kept, "重提取失败时本楼数据原样保留");
    replies.push(block("世界.当前地点 = PLACE_MODEL", "世界.社会事件 = EVENT_MODEL"));
    const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
    assert.equal(r.result, "written", JSON.stringify(r));
    const d = dataAt(2);
    assert.equal(d.世界.媒体焦点, "FOCUS_HAND", "手改仍在");
    assert.ok(d.$meta.locks["世界.当前地点"], "锁仍在");
    assert.equal(d.世界.当前地点, "PLACE_L", "锁拦下模型改写,保持锁住时本楼的值(不退回底座值)");
    assert.equal(d.世界.社会事件, "EVENT_MODEL");
    assert.equal(d.$meta.raw_hash, rawHashOf("BODY_2 CONTINUED"));
    assert.equal(classifySlot(chat, 2, 0).kind, "own");
  });
}

// ------------------------------------------------------------------ 核验意见修复:撤销逐字复原、闸门、键校验

const T0 = "0001/01/01 00:00";
// 派生字段已就位的在场角色(上次在场时间等于世界时间):提交与撤销时引擎的派生不再改动它,便于逐字比较
const settled = (base, extra = {}) => ({ 基本设定: base, 在场追踪: { 状态: "在场", 上次在场时间: T0 }, ...extra });
const worldOf = (extra = {}) => ({ 时间: T0, 当前地点: "PLACE_A", ...extra });

// 0 楼 AI(U0)· 1 楼用户 · 2 楼 AI(U2,最新状态楼,已写过 raw_hash)
function floorsWith(biz2, meta2 = {}) {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, { 世界: worldOf() }) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(U2, biz2, { round: 2, base_uid: U0, raw_hash: rawHashOf("BODY_2"), ...meta2 }) }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

// 业务视图、各区条目的键序(条目要回到原位置)与覆盖层
function snapOf(i) {
  const d = dataAt(i);
  const biz = structuredClone(toStatusView(d));
  const order = {};
  for (const [k, v] of Object.entries(biz)) if (v && typeof v === "object" && !Array.isArray(v)) order[k] = Object.keys(v);
  return { biz, order, overlay: structuredClone(d.$meta.overlay ?? {}) };
}

for (const addAlias of [false, true]) {
  test(`撤销改名(角色,addAlias=${addAlias}):旧名条目及字段逐字复原、新名消失、覆盖层与锁复原;重做回到改名后原位置`, async () => {
    const lockE = { scope: "field", until_round: null, at_round: 2, at: "AT" };
    // 旧名下已有字段手改与列表新增项的覆盖层条目:改名把它们搬到新名下,撤销时数据不能被当成新建而删掉
    floorsWith(
      { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 位置与活动: "ACT_A", 别称: ["AL_X"] }), CHAR_F9: settled("BASE_F9") } },
      {
        overlay: {
          "女性角色.CHAR_F1.位置与活动": { v: "ACT_A", del: false, src: "你", at: "AT", rev: 1 },
          [`女性角色.CHAR_F1.别称#add:${itemToken("AL_X")}`]: { v: "AL_X", del: false, src: "你", at: "AT", rev: 1 },
        },
        locks: { "女性角色.CHAR_F1.基本设定": lockE },
        lock_ops: [{ k: "女性角色.CHAR_F1.基本设定", op: "lock", scope: "field", until_round: null, at_round: 2, at: "AT" }],
      },
    );
    const { commit } = makeDeps();
    const s0 = snapOf(2);
    const r = await env.hold(commit.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_F2", addAlias, expect: expectOf(2) }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const s1 = snapOf(2);
    assert.deepEqual(s1.order.女性角色, ["CHAR_F2", "CHAR_F9"]);
    assert.equal(dataAt(2).$meta.oplog.at(-1).ops.some((o) => o.k.startsWith("$created:")), false, "改名改来的条目不算新建");
    assert.ok(dataAt(2).$meta.locks["女性角色.CHAR_F2.基本设定"], "锁随条目改名");
    assert.deepEqual(dataAt(2).女性角色.CHAR_F2.别称, addAlias ? ["AL_X", "CHAR_F1"] : ["AL_X"]);
    assert.equal(dataAt(2).女性角色.CHAR_F2.位置与活动, "ACT_A");
    const u = await env.hold(commit.undoOplog({ msgId: 2 }));
    assert.equal(u.ok, true, JSON.stringify(u));
    const s2 = snapOf(2);
    assert.deepEqual(s2.biz, s0.biz, "旧名条目及其字段逐字复原,新名消失(原来没有的别称列表不留)");
    assert.deepEqual(s2.order, s0.order, "条目在原位置");
    assert.deepEqual(s2.overlay, s0.overlay, "覆盖层复原:改名记录与别称新增项都不留");
    assert.deepEqual(Object.keys(dataAt(2).$meta.locks), ["女性角色.CHAR_F1.基本设定"], "锁回到旧名");
    const rd = await env.hold(commit.redoLast({ msgId: 2 }));
    assert.equal(rd.ok, true, JSON.stringify(rd));
    const s3 = snapOf(2);
    assert.deepEqual(s3.biz, s1.biz, "重做回到改名后");
    assert.deepEqual(s3.order, s1.order, "重做后条目仍在原位置");
    assert.deepEqual(s3.overlay, s1.overlay);
    assert.deepEqual(Object.keys(dataAt(2).$meta.locks), ["女性角色.CHAR_F2.基本设定"]);
    const u2 = await env.hold(commit.undoOplog({ msgId: 2 }));
    assert.equal(u2.ok, true, JSON.stringify(u2));
    assert.deepEqual(snapOf(2), s0, "再撤销一次同样逐字复原");
  });
}

test("撤销改名(地点簿行):行、系统字段与位置复原;重做回到改名后", async () => {
  active = ["地点簿"];
  const rows = { 地点簿: { ROW_A: { born: 1, touched: 2, visit_round: null, visits: 0, pin: true }, ROW_B: { born: 1, touched: 2, visit_round: null, visits: 0 } } };
  floorsWith(
    { 世界: worldOf(), 地点簿: { ROW_A: { 类型: "居所", 描述: "DESC_A", 重要度: "普通" }, ROW_B: { 类型: "商业", 描述: "DESC_B", 重要度: "重要" } } },
    { rows },
  );
  const { commit } = makeDeps();
  const s0 = snapOf(2);
  const r = await env.hold(commit.renameEntity({ msgId: 2, root: "地点簿", from: "ROW_A", to: "ROW_C", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const s1 = snapOf(2);
  assert.deepEqual(s1.order.地点簿, ["ROW_C", "ROW_B"]);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(snapOf(2), s0, "行键、行内容、位置与覆盖层复原");
  assert.deepEqual(dataAt(2).$meta.rows, rows, "系统字段(含钉选)复原");
  assert.equal(dataAt(2).$meta.evicted.地点簿, undefined, "撤销改名不产生淘汰记录");
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.deepEqual(snapOf(2), s1);
});

test("带入手改(含改名与改名后条目的手改)后撤销:数据、覆盖层与带入标记逐字复原;重做回到带入后", async () => {
  const origin = {
    kind: "swipe",
    from_floor_uid: U2,
    from_swipe: 0,
    from_send_date: "SD_X",
    from_raw_hash: "RAW_NONE",
    from_rev: 1,
    overlay_count: 2,
    overlay_copy: {
      "女性角色.CHAR_F1#rename": { v: { to: "CHAR_F1B", addAlias: true }, del: false, src: "你", at: "AT", rev: 1 },
      "女性角色.CHAR_F1B.位置与活动": { v: "ACT_CARRIED", del: false, src: "你", at: "AT", rev: 1 },
    },
    carried: false,
    at: "AT",
  };
  // 本格旧名下已有 位置与活动 的手改:带入把角色改名后又改了这一字段,撤销要回到带入前的值
  floorsWith(
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 位置与活动: "ACT_A" }), CHAR_F9: settled("BASE_F9") } },
    { origin, overlay: { "女性角色.CHAR_F1.位置与活动": { v: "ACT_A", del: false, src: "你", at: "AT", rev: 1 } } },
  );
  const { commit } = makeDeps();
  const s0 = snapOf(2);
  const r = await env.hold(commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const s1 = snapOf(2);
  assert.deepEqual(s1.order.女性角色, ["CHAR_F1B", "CHAR_F9"]);
  assert.equal(dataAt(2).女性角色.CHAR_F1B.位置与活动, "ACT_CARRIED");
  assert.deepEqual(dataAt(2).女性角色.CHAR_F1B.别称, ["CHAR_F1"]);
  assert.equal(dataAt(2).$meta.origin.carried, true);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(snapOf(2), s0, "角色回到原名,字段逐字复原,原来没有的别称列表不留,覆盖层没有多出的手改");
  assert.deepEqual(dataAt(2).$meta.origin, origin, "带入标记复原");
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.deepEqual(snapOf(2), s1, "重做回到带入后");
  assert.equal(dataAt(2).$meta.origin.carried, true);
});

test("撤销确认删除真角色:按删前整值放回(系统字段、派生子字段、位置、时效表、不完整记录、锁、待确认登记);重做再删不报冲突", async () => {
  const f2 = {
    基本设定: "BASE_F2",
    在场追踪: { 状态: "永久退场", 上次在场时间: T0, 离场时长: "AWAY_X" },
    身体状态: "STATE_F2",
    服饰tag: "TAG_F2",
    债务: [{ 内容: "DEBT_A", 方向: "CHAR_F2_to_USER_A", 性质: "其他", 发生时间: T0 }],
  };
  const lockE = { scope: "field", until_round: null, at_round: 2, at: "AT" };
  floorsWith(
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1"), CHAR_F2: f2, CHAR_F9: settled("BASE_F9") } },
    {
      ts: { "女性角色.CHAR_F2.身体状态": { t: T0, r: 1 } },
      incomplete: { "女性角色.CHAR_F2": ["FIELD_X"] },
      pending_delete: [{ k: "女性角色.CHAR_F2", from: "模型", round: 2, at: "AT" }],
      locks: { "女性角色.CHAR_F2.身体状态": lockE },
      lock_ops: [{ k: "女性角色.CHAR_F2.身体状态", op: "lock", scope: "field", until_round: null, at_round: 2, at: "AT" }],
    },
  );
  const { commit } = makeDeps();
  const pick = () => {
    const d = dataAt(2);
    return {
      ...snapOf(2),
      ts: structuredClone(d.$meta.ts),
      incomplete: structuredClone(d.$meta.incomplete),
      pending: d.$meta.pending_delete.map((p) => p.k),
      locks: Object.keys(d.$meta.locks),
    };
  };
  const s0 = pick();
  const r = await env.hold(commit.confirmPendingDelete({ msgId: 2, entityKey: "女性角色.CHAR_F2", expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const s1 = pick();
  assert.equal(s1.biz.女性角色.CHAR_F2, undefined);
  assert.deepEqual(s1.pending, []);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(pick(), s0, "整值、位置、时效表、不完整记录、锁、待确认登记全部复原");
  assert.deepEqual(dataAt(2).女性角色.CHAR_F2, f2, "服饰tag 与派生子字段都在");
  // 重建时不带系统字段(写后修补按删前整值放回):不出用户没遇到的丢弃行
  assert.deepEqual(u.dropped.filter((d) => d.code === "system_field"), []);
  assert.deepEqual((dataAt(2).$meta.dropped ?? []).filter((d) => d.code === "system_field"), []);
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.code, "ok", JSON.stringify(rd));
  assert.deepEqual(pick(), s1, "重做回到删除后");
  const u2 = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u2.ok, true);
  assert.deepEqual(pick(), s0);
});

test("撤销删除簿册行:系统字段(born、touched、pin)按淘汰记录复原、行回到原位置、淘汰记录移除;重做把淘汰记录加回", async () => {
  active = ["地点簿"];
  const rows = { 地点簿: { ROW_A: { born: 1, touched: 1, visit_round: null, visits: 3, pin: true }, ROW_B: { born: 1, touched: 2, visit_round: null, visits: 0 } } };
  floorsWith(
    { 世界: worldOf(), 地点簿: { ROW_A: { 类型: "居所", 描述: "DESC_A", 重要度: "普通" }, ROW_B: { 类型: "商业", 描述: "DESC_B", 重要度: "重要" } } },
    { rows },
  );
  const { commit } = makeDeps();
  const s0 = snapOf(2);
  const r = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [delOp(["地点簿", "ROW_A"])], expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const s1 = snapOf(2);
  const ev1 = structuredClone(dataAt(2).$meta.evicted);
  assert.equal(ev1.地点簿[0].key, "ROW_A");
  assert.deepEqual(ev1.地点簿[0].sys, rows.地点簿.ROW_A);
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(snapOf(2), s0, "行内容与位置复原");
  assert.deepEqual(dataAt(2).$meta.rows, rows, "系统字段不被重置成缺省值");
  assert.equal(dataAt(2).$meta.evicted.地点簿, undefined, "撤销后淘汰记录里没有这一行");
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.deepEqual(snapOf(2), s1);
  assert.deepEqual(dataAt(2).$meta.evicted, ev1, "重做后淘汰记录回来,可以再恢复");
  assert.equal(dataAt(2).$meta.rows.地点簿.ROW_A, undefined);
});

test("撤销新增列表项:原来没有该列表时不留空列表;原来是单个值时还原成那个值;重做照旧", async () => {
  floorsWith({ 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 别称: "ALIAS_S" }) } });
  const { commit } = makeDeps();
  const s0 = snapOf(2);
  const debt = (f, v) => setOp(["女性角色", "CHAR_F1", "债务", f], v, { item: { atSeg: 2, kind: "new", id: "n1" } });
  const c1 = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [debt("内容", "DEBT_A"), debt("方向", "CHAR_F1_to_USER_A")], expect: expectOf(2) }));
  assert.equal(c1.ok, true, JSON.stringify(c1));
  assert.equal(dataAt(2).女性角色.CHAR_F1.债务.length, 1);
  assert.equal((await env.hold(commit.undoOplog({ msgId: 2 }))).ok, true);
  assert.equal(Object.hasOwn(dataAt(2).女性角色.CHAR_F1, "债务"), false, "原来没有 债务,撤销后不留空列表");
  assert.deepEqual(snapOf(2), s0);
  assert.equal((await env.hold(commit.redoLast({ msgId: 2 }))).ok, true);
  assert.equal(dataAt(2).女性角色.CHAR_F1.债务[0].内容, "DEBT_A");
  assert.equal((await env.hold(commit.undoOplog({ msgId: 2 }))).ok, true);
  const add = { kind: "add", segs: ["女性角色", "CHAR_F1", "别称"], item: null, value: "ALIAS_T", line: 0, raw: "", source: "你", flags: {} };
  const c2 = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [add], expect: expectOf(2) }));
  assert.equal(c2.ok, true, JSON.stringify(c2));
  assert.deepEqual(dataAt(2).女性角色.CHAR_F1.别称, ["ALIAS_S", "ALIAS_T"]);
  assert.equal((await env.hold(commit.undoOplog({ msgId: 2 }))).ok, true);
  assert.equal(dataAt(2).女性角色.CHAR_F1.别称, "ALIAS_S", "原来是单个值,撤销后还原");
  assert.deepEqual(snapOf(2), s0);
  assert.equal((await env.hold(commit.redoLast({ msgId: 2 }))).ok, true);
  assert.deepEqual(dataAt(2).女性角色.CHAR_F1.别称, ["ALIAS_S", "ALIAS_T"]);
});

test("撤销核对不因派生子字段判冲突;附加日志与覆盖层复原的纯函数口径", () => {
  // 对象值去掉系统子字段后比较
  const entry = { id: "OP", ops: [{ k: "女性角色.CHAR_F1", b: null, bd: true, a: settled("BASE_F1"), ad: false, ovb: null }] };
  const view = { 女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场", 上次在场时间: "0001/01/02 00:00", 离场时长: "AWAY_Y" } } } };
  assert.equal(findUndoConflicts(entry, { view, meta: {} }).length, 0);
  view.女性角色.CHAR_F1.基本设定 = "BASE_OTHER";
  assert.equal(findUndoConflicts(entry, { view, meta: {} }).length, 1, "业务字段不同照常判冲突");
  // 附加日志:改名改来的条目不记 $created;新建条目、建出的列表、删掉的条目各记一条
  const out = {
    data: {
      女性角色: { CHAR_F2: { 基本设定: "B", 别称: ["CHAR_F1"] }, CHAR_NEW: { 基本设定: "N" } },
      $meta: { evicted: {}, pending_delete: [] },
    },
    meta: { evicted: {}, pending_delete: [] },
    changes: [{ k: "女性角色.CHAR_F1", kind: "rename", before: "CHAR_F1", after: "CHAR_F2", src: "你" }],
    evicted: [],
  };
  const extra = commitExtraOps({ beforeData: { 女性角色: { CHAR_F1: { 基本设定: "B" }, CHAR_GONE: { 基本设定: "G" } } }, beforeMeta: { ts: {}, incomplete: {} }, out });
  assert.deepEqual(extra.map((o) => o.k).sort(), ["$created:女性角色.CHAR_NEW", "$entdel:女性角色.CHAR_GONE", "$newlist:女性角色.CHAR_F2.别称"].sort());
  // 旧日志里即便误记了改名目标的 $created,撤销也不整条删,交给反向改名
  const plan = buildUndoOps(
    {
      id: "OP2",
      ops: [
        { k: "女性角色.CHAR_F1#rename", b: null, bd: true, a: { to: "CHAR_F2", addAlias: false }, ad: false, ovb: null },
        { k: "$created:女性角色.CHAR_F2", b: null, bd: true, a: true, ad: false, ovb: null, m: "created" },
      ],
    },
    { view: { 女性角色: { CHAR_F2: { 基本设定: "B" } } } },
  );
  assert.deepEqual(plan.wholeDel, []);
  assert.deepEqual(plan.ops.map((o) => [o.kind, o.segs.join(".")]), [["rename", "女性角色.CHAR_F2"]]);
  // 撤销记录(重做)先改名、后写数据
  const redo = buildUndoOps(
    {
      id: "OP3",
      undo_of: "OP2",
      ops: [
        { k: "女性角色.CHAR_F1#rename", b: { to: "CHAR_F2", addAlias: false }, bd: false, a: null, ad: true, ovb: null },
        { k: "女性角色.CHAR_F2.位置与活动", b: "ACT_B", bd: false, a: "ACT_A", ad: false, ovb: null },
      ],
    },
    { view: { 女性角色: { CHAR_F1: { 基本设定: "B", 位置与活动: "ACT_A" } } } },
  );
  assert.deepEqual(redo.ops.map((o) => o.kind), ["rename", "set"]);
  // 覆盖层:记过的键取 ovb,其余键随改名换名,不在日志里的引擎产物不留
  const ov = restoreOverlay(
    { "女性角色.CHAR_F2.衣柜": { v: "W", del: false }, "女性角色.CHAR_F1#rename": { v: { to: "CHAR_F2" }, del: false } },
    { ops: [{ k: "女性角色.CHAR_F1#rename", ovb: null }] },
    [["女性角色.CHAR_F2", "女性角色.CHAR_F1"]],
  );
  assert.deepEqual(Object.keys(ov), ["女性角色.CHAR_F1.衣柜"]);
});

function latestAndPending() {
  // 0 楼、2 楼有快照(2 楼是最新状态楼),4 楼刚生成、正被抽取
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ({ 世界: { 媒体焦点: "OLD" } }), { raw_hash: rawHashOf("BODY_0") }) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(U2, BIZ({ 世界: { 媒体焦点: "OLD" } }), { round: 2, base_uid: U0, raw_hash: rawHashOf("BODY_2") }) }] }),
    userFloor({ mes: "USER_INPUT_BETA" }),
    aiFloor({ mes: "BODY_4", sendDate: "SD_4" }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

test("闸门看目标楼的实际位置:最新状态楼以旧楼规则调用(仅订正、YAML 旧楼保存)时照最新状态楼规则拦下;真正的旧楼照旧楼规则", async () => {
  latestAndPending();
  const { commit } = makeDeps();
  const edit = (v) => [setOp(["世界", "媒体焦点"], v)];
  busy.locked = true;
  busy.running = { msgId: 4, kind: "auto", pipeline: "v7", chatId: "CHAT_A" };
  assert.equal((await env.hold(commit.correctOldFloor({ msgId: 2, ops: edit("X1"), expect: expectOf(2) }))).code, "blocked_extracting");
  const shown = structuredClone(toStatusView(dataAt(2)));
  const next = structuredClone(shown);
  next.世界.媒体焦点 = "X2";
  assert.equal((await env.hold(commit.commitSnapshotEdit({ msgId: 2, shownView: shown, newView: next, expect: { ...expectOf(2), mode: "old" } }))).code, "blocked_extracting");
  assert.equal(dataAt(2).世界.媒体焦点, "OLD", "最新状态楼没被写");
  // 真正的旧楼:锁被占、抽取的是别的楼,照写
  const old = await env.hold(commit.correctOldFloor({ msgId: 0, ops: edit("X0"), expect: expectOf(0) }));
  assert.equal(old.ok, true, JSON.stringify(old));
  busy.locked = false;
  busy.running = null;
  busy.armed = { active: true, since: Date.now() };
  assert.equal((await env.hold(commit.correctOldFloor({ msgId: 2, ops: edit("X3") }))).code, "blocked_extracting", "armed");
  busy.armed = { active: false, since: 0 };
  busy.gcPending = { active: true, since: Date.now(), msgId: 2, tokenId: "TK_GC" };
  assert.equal((await env.hold(commit.correctOldFloor({ msgId: 2, ops: edit("X4") }))).code, "blocked_gc_pending");
  busy.gcPending = { active: false };
  cd.startCountdown({ msgId: 2, msgRef: chat[2], chatId: "CHAT_A", swipeId: 0, sendDate: "SD_2", seconds: 5, onFire: () => {} });
  assert.equal((await env.hold(commit.correctOldFloor({ msgId: 2, ops: edit("X5") }))).code, "blocked_countdown");
  cd.cancelCountdown({ silent: true });
  const ok = await env.hold(commit.correctOldFloor({ msgId: 2, ops: edit("X6") }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(dataAt(2).世界.媒体焦点, "X6");
});

test("清空楼的撤销:被清空的是最新状态楼时,撤销按最新状态楼规则过闸门(抽取进行中拦下,之后可撤销)", async () => {
  latestAndPending();
  const { commit } = makeDeps();
  const orig = dataAt(2);
  const r = await env.hold(commit.clearFloorBusiness({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  busy.locked = true;
  busy.running = { msgId: 4, kind: "auto", pipeline: "v7", chatId: "CHAT_A" };
  assert.equal((await env.hold(commit.undoClearFloor(r.undoHandle))).code, "blocked_extracting");
  assert.equal(dataAt(2), undefined);
  busy.locked = false;
  busy.running = null;
  const u = await env.hold(commit.undoClearFloor(r.undoHandle));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2), orig);
});

test("向后传播途经最新状态楼:抽取进行中只拦下这一楼(blocked_extracting),其余旧楼照写,整体结果写明已完成几楼", async () => {
  latestAndPending();
  const { commit } = makeDeps();
  busy.locked = true;
  busy.running = { msgId: 4, kind: "auto", pipeline: "v7", chatId: "CHAT_A" };
  const saves0 = env.saves.length;
  const r = await env.hold(commit.propagateForward({ fromMsgId: 0, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: false }));
  assert.equal(r.ok, false);
  assert.equal(r.code, "blocked_extracting");
  assert.ok(r.reason.includes("已完成 1 楼"), r.reason);
  assert.deepEqual(r.floors.map((f) => [f.msgId, f.code]), [[0, "ok"], [2, "blocked_extracting"]]);
  assert.equal(dataAt(0).世界.媒体焦点, "NEW");
  assert.equal(dataAt(2).世界.媒体焦点, "OLD", "最新状态楼没被写,抽取读到的底座与写入一致");
  assert.equal(env.saves.length - saves0, 1, "写成的楼照常保存一次");
  // 持锁者(指令队列的自动提交)经令牌提交时豁免自己的锁
  latestAndPending();
  busy.lockHolder = { token: "LOCK_P", purpose: "directive_queue", since: Date.now() };
  const pv = await env.hold(commit.propagateForward({ fromMsgId: 0, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: true }));
  const c = await env.hold(commit.commitPreviewToken(pv.token, { lockToken: "LOCK_P" }));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(dataAt(2).世界.媒体焦点, "NEW");
});

test("带到现在:改名键与整区键拒收;来源楼没有的条目不带入删除;条目整体带入不带系统字段;删字段要二次确认;来源楼没有的列表项在最新楼删掉", async () => {
  env.resetChat([
    aiFloor({
      mes: "BODY_0",
      sendDate: "SD_0",
      vars: [
        {
          grudge_data: v7snap(U0, {
            世界: worldOf(),
            女性角色: { CHAR_F1: settled("BASE_F1", { 位置与活动: "ACT_OLD", 别称: ["AL_A"] }), CHAR_F2: settled("BASE_F2", { 服饰tag: "TAG_F2", 穿着: "WEAR_F2" }) },
          }, { raw_hash: rawHashOf("BODY_0") }),
        },
      ],
    }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({
      mes: "BODY_2",
      sendDate: "SD_2",
      vars: [
        {
          grudge_data: v7snap(U2, {
            世界: worldOf(),
            女性角色: { CHAR_F1: settled("BASE_F1", { 位置与活动: "ACT_NEW", 别称: ["AL_A", "AL_B"], 衣柜: "WARD_2", 身体状态: "STATE_2" }) },
          }, { round: 2, base_uid: U0, raw_hash: rawHashOf("BODY_2") }),
        },
      ],
    }),
  ]);
  env.ctx.chatId = "CHAT_A";
  const { commit } = makeDeps();
  const bring = (pathKeys, extra = {}) => env.hold(commit.bringToLatest({ fromMsgId: 0, pathKeys, preview: false, ...extra }));
  assert.equal((await bring(["女性角色.CHAR_F1#rename"])).code, "invalid_input");
  assert.equal((await bring(["世界"])).code, "invalid_input");
  const gone = await bring(["女性角色.CHAR_GONE"]);
  assert.equal(gone.code, "invalid_input", "来源楼没有这一条目:不生成删除");
  assert.ok(dataAt(2).女性角色.CHAR_F1);
  // 条目整体带入:按字段写,系统字段不带、也不因此出现丢弃行
  const ent = await bring(["女性角色.CHAR_F2"]);
  assert.equal(ent.ok, true, JSON.stringify(ent));
  assert.equal(dataAt(2).女性角色.CHAR_F2.穿着, "WEAR_F2");
  assert.equal(dataAt(2).女性角色.CHAR_F2.服饰tag, undefined);
  assert.equal(ent.dropped.some((d) => d.code === "system_field"), false);
  // 来源楼没有的受保护字段:不自动确认
  const p = await env.hold(commit.bringToLatest({ fromMsgId: 0, pathKeys: ["女性角色.CHAR_F1.衣柜"], preview: true }));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.ok(p.preview.dropped.some((d) => d.code === "needs_confirm"), "预览里标出需要二次确认");
  assert.equal((await env.hold(commit.commitPreviewToken(p.token))).code, "needs_confirm");
  assert.equal(dataAt(2).女性角色.CHAR_F1.衣柜, "WARD_2");
  const pc = await bring(["女性角色.CHAR_F1.衣柜"], { confirmProtected: true });
  assert.equal(pc.ok, true, JSON.stringify(pc));
  assert.equal(dataAt(2).女性角色.CHAR_F1.衣柜, undefined);
  // 不受保护的字段照删
  assert.equal((await bring(["女性角色.CHAR_F1.身体状态"])).ok, true);
  assert.equal(dataAt(2).女性角色.CHAR_F1.身体状态, undefined);
  // 来源楼没有的列表项:在最新状态楼删掉(而不是报"相同")
  const it = await bring([`女性角色.CHAR_F1.别称#t:${itemToken("AL_B")}`]);
  assert.equal(it.ok, true, JSON.stringify(it));
  assert.deepEqual(dataAt(2).女性角色.CHAR_F1.别称, ["AL_A"]);
  // 向后传播同样的键校验:改名键拒收,整个条目不向后传播删除,受保护字段删除不自动确认
  assert.equal((await env.hold(commit.propagateForward({ fromMsgId: 0, pathKey: "女性角色.CHAR_F1#rename", oldValue: null, newValue: null, preview: false }))).code, "invalid_input");
  assert.equal((await env.hold(commit.propagateForward({ fromMsgId: 0, pathKey: "女性角色.CHAR_F1", oldValue: null, newValue: null, preview: false }))).code, "invalid_input");
  assert.ok(dataAt(0).女性角色.CHAR_F1);
  const pp = await env.hold(commit.propagateForward({ fromMsgId: 0, pathKey: "女性角色.CHAR_F1.基本设定", oldValue: "BASE_F1", newValue: null, preview: false }));
  assert.equal(pp.code, "needs_confirm");
  assert.equal(dataAt(0).女性角色.CHAR_F1.基本设定, "BASE_F1");
});

test("开场白预设:第 0 楼没有快照、预设里没有可写的状态数据时不写(不留下只剩 $meta 的 grudge_data)", async () => {
  for (const nv of [{}, { 世界: {} }, { UNKNOWN_ROOT: { KEY_X: "VAL_X" } }]) {
    env.resetChat([aiFloor({ mes: "GREETING_0", sendDate: "SD_0" }), userFloor({ mes: "USER_INPUT_ALPHA" }), aiFloor({ mes: "BODY_2", sendDate: "SD_2" })]);
    const { commit } = makeDeps();
    const r = await env.hold(commit.applyGreetingPreset({ swipeId: 0, newView: nv }));
    assert.equal(r.code, "invalid_input", JSON.stringify(nv));
    assert.equal(r.ok, false);
    assert.equal(dataAt(0), undefined, "没有写出任何 grudge_data");
    assert.equal(commit.resolveDirectTarget().code, "no_status_floor");
  }
});

test("你 的变更全被拦下而没有实际改动:无 $meta 旧楼与写过的 v7 楼同样返回 invalid_input,数据不动", async () => {
  for (const legacy of [true, false]) {
    env.resetChat([
      aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
      userFloor({ mes: "USER_INPUT_ALPHA" }),
      aiFloor({
        mes: "BODY_2",
        sendDate: "SD_2",
        vars: [{ grudge_data: legacy ? BIZ({ 世界: { 当前地点: "PLACE_OLD2" } }) : v7snap(U2, BIZ({ 世界: { 当前地点: "PLACE_OLD2" } }), { round: 2, raw_hash: rawHashOf("BODY_2") }) }],
      }),
    ]);
    const { commit } = makeDeps();
    const before = dataAt(2);
    const r = await env.hold(commit.commitFloorOps({ msgId: 2, ops: [setOp(["女性角色", "CHAR_F1", "在场追踪", "状态"], "VALUE_NOT_IN_ENUM")], expect: expectOf(2) }));
    assert.equal(r.code, "invalid_input", `legacy=${legacy}`);
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes("取值不在封闭集"), r.reason);
    assert.equal(dataAt(2), before, "没有写入");
  }
});

test("非当前格:clearFloorBusiness 与 commitBrief 按指定的那一格核对 Expect 并写那一格", async () => {
  const snap0 = v7snap(U2, BIZ({ 世界: { 媒体焦点: "SW_0" } }), { round: 2, raw_hash: rawHashOf("BODY_2A") });
  const snap1 = v7snap(U2, BIZ({ 世界: { 媒体焦点: "SW_1" } }), { round: 2, raw_hash: rawHashOf("BODY_2B") });
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2", vars: [{ grudge_data: snap0 }, { grudge_data: snap1 }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
  const { commit } = makeDeps();
  const ex0 = { chatId: "CHAT_A", msgRef: new WeakRef(chat[2]), swipeId: 0, rawHash: rawHashOf("BODY_2A"), slotRef: snap0 };
  const b = await env.hold(commit.commitBrief({ msgId: 2, swipeId: 0, text: "BRIEF_SW0", expect: ex0 }));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(chat[2].variables[0].grudge_brief.text, "BRIEF_SW0");
  assert.equal(chat[2].variables[1].grudge_brief, undefined);
  // 指定格的快照被换过:照常 data_changed
  const stale = { ...ex0, slotRef: structuredClone(snap0) };
  assert.equal((await env.hold(commit.clearFloorBusiness({ msgId: 2, swipeId: 0, expect: stale }))).code, "data_changed");
  const c = await env.hold(commit.clearFloorBusiness({ msgId: 2, swipeId: 0, expect: ex0 }));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(chat[2].variables[0].grudge_data, undefined);
  assert.equal(chat[2].variables[1].grudge_data, snap1, "当前格不动");
});

test("组撤销:清单里的楼已撤销时标为已撤销(带楼号),楼不在了才标 floor_missing", async () => {
  fourOwnFloors();
  const { commit } = makeDeps();
  const r = await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: false }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const grp = r.groupId;
  assert.equal((await env.hold(commit.undoGroup({ grp }))).ok, true);
  const again = await env.hold(commit.undoGroup({ grp, force: true }));
  assert.equal(again.code, "invalid_input");
  assert.deepEqual(again.floors.map((f) => [f.msgId, f.floorUid, f.code]), [[2, U2, "unchanged"], [4, U4, "unchanged"]]);
  assert.ok(again.floors.every((f) => f.ok === true && f.reason.includes("已撤销")));
  // 重做一次(发起楼的撤销记录),再删掉 4 楼:只有 4 楼标 floor_missing
  await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW2", preview: false, groupId: "GRP_T" }));
  chat.splice(3, 2);
  const u = await env.hold(commit.undoGroup({ grp: "GRP_T" }));
  assert.equal(u.code, "conflict");
  assert.deepEqual(u.floors.filter((f) => f.code === "floor_missing").map((f) => f.floorUid), [U4]);
});

test("格归属判定的缓存键含状态正则配置指纹:改了清洗口径与指纹后,按 P1 body_hash 的判定重算", async () => {
  // 2 楼是带 P1 body_hash 的旧快照,业务与 0 楼相同:body_hash 相符时为自有快照,不相符时按规则判为克隆
  let mode = "A";
  let key = "KEY_A";
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: { ...BIZ(), $meta: { v: 1, pipeline: "v6", body_hash: hashText("CLEAN_A") } } }] }),
  ]);
  const { commit } = makeDeps({
    statusBodyFor: () => (t) => (mode === "A" ? "CLEAN_A" : normalizeFloorBody(t)),
    getStatusBodyKey: () => key,
  });
  assert.equal(commit.resolveDirectTarget({ explicitIdx: 2 }).ok, true, "清洗口径 A:body_hash 相符,自有快照");
  mode = "B";
  key = "KEY_B";
  const t = commit.resolveDirectTarget({ explicitIdx: 2 });
  assert.equal(t.ok, false, "口径与指纹变了:缓存失效,重新判定为克隆(不再是直接提交目标)");
  assert.equal(classifySlot(chat, 2, 0, { bodyOf: (x) => normalizeFloorBody(x), bodyKey: "KEY_B" }).kind, "clone");
});

// ------------------------------------------------------------------ 带入手改的对接规则(实现期修订三 2)

// 2 楼两格:格 0 是原回复(带覆盖层 srcOverlay),格 1 是新 swipe(已抽取,origin 指向格 0)
function carryFloors(srcBiz, srcOverlay, curBiz) {
  const src = v7snap(U2, srcBiz, { round: 2, base_uid: U0, overlay: srcOverlay });
  const cur = v7snap(U2, curBiz, {
    round: 2,
    base_uid: U0,
    origin: { kind: "swipe", from_floor_uid: U2, from_swipe: 0, from_send_date: "SD_X", from_raw_hash: rawHashOf("BODY_2A"), from_rev: 2, overlay_count: 1, overlay_copy: srcOverlay, carried: false, at: "AT" },
  });
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, curBiz) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2", vars: [{ grudge_data: src }, { grudge_data: cur }] }),
  ]);
  env.ctx.chatId = "CHAT_A";
}
const ovE = (v, extra = {}) => ({ v, del: false, src: "你", at: "AT", rev: 1, ...extra });
const DEL_MARK = Object.freeze({ v: null, del: true, src: "你", at: "AT", rev: 1 });

test("overlayToOps:删除标记的 #add 跳过;~n 新增项按 v 追加;改名目标名上的删除排在改名之前,改名条目名下的删除换回原名排在改名之前", () => {
  const tokA = itemToken("ENV_A");
  const ops = overlayToOps({
    "女性角色.CHAR_F#rename": ovE({ to: "CHAR_T", addAlias: false }),
    "女性角色.CHAR_T": { ...DEL_MARK },
    "女性角色.CHAR_T.身体状态": { ...DEL_MARK },
    "女性角色.CHAR_T.位置与活动": ovE("ACT_X"),
    [`世界.环境设定#add:${tokA}`]: { ...DEL_MARK },
    [`世界.环境设定#add:${tokA}~2`]: ovE("ENV_A"),
  });
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join(".")]),
    [
      ["del", "女性角色.CHAR_T"],
      ["del", "女性角色.CHAR_F.身体状态"],
      ["rename", "女性角色.CHAR_F"],
      ["set", "女性角色.CHAR_T.位置与活动"],
      ["add", "世界.环境设定"],
    ],
  );
  assert.equal(ops.find((o) => o.kind === "add").value, "ENV_A");
});

test("carrySwipeEdits:改名追加的旧名被删改、改名后删字段、先删 T 再改名为 T 都与原格一致", async () => {
  const tokF1 = itemToken("CHAR_F1");
  // 改名(旧名入别称)后删掉这条别称,再删一个字段
  carryFloors(
    { 世界: worldOf(), 女性角色: { CHAR_F1B: settled("BASE_F1") } },
    {
      "女性角色.CHAR_F1#rename": ovE({ to: "CHAR_F1B", addAlias: true }),
      [`女性角色.CHAR_F1B.别称#add:${tokF1}`]: { ...DEL_MARK },
      [`女性角色.CHAR_F1B.别称#t:${tokF1}`]: { ...DEL_MARK },
      "女性角色.CHAR_F1B.身体状态": { ...DEL_MARK },
    },
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 身体状态: "STATE_X" }) } },
  );
  const { commit } = makeDeps();
  const r = await env.hold(commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.dropped, []);
  const f = dataAt(2, 1).女性角色;
  assert.deepEqual(Object.keys(f), ["CHAR_F1B"]);
  assert.equal(f.CHAR_F1B.别称, undefined, "删掉的旧名不再追加");
  assert.equal(f.CHAR_F1B.身体状态, undefined, "改名条目名下的删除生效");
  assert.ok(dataAt(2, 1).$meta.overlay["女性角色.CHAR_F1B.身体状态"]?.del, "删除条目随改名落在新名下");

  // 改名后改掉这条别称:按旧名 token 定位
  carryFloors(
    { 世界: worldOf(), 女性角色: { CHAR_F1B: settled("BASE_F1", { 别称: ["AL_NEW"] }) } },
    {
      "女性角色.CHAR_F1#rename": ovE({ to: "CHAR_F1B", addAlias: true }),
      [`女性角色.CHAR_F1B.别称#add:${tokF1}`]: { ...DEL_MARK },
      [`女性角色.CHAR_F1B.别称#t:${tokF1}`]: ovE("AL_NEW"),
    },
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1") } },
  );
  const r2 = await env.hold(makeDeps().commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(dataAt(2, 1).女性角色.CHAR_F1B.别称, ["AL_NEW"]);

  // 先删 T,再把 F 改名为 T
  carryFloors(
    { 世界: worldOf(), 女性角色: { CHAR_T: settled("BASE_F") } },
    { "女性角色.CHAR_T": { ...DEL_MARK }, "女性角色.CHAR_F#rename": ovE({ to: "CHAR_T", addAlias: false }) },
    { 世界: worldOf(), 女性角色: { CHAR_T: settled("BASE_T"), CHAR_F: settled("BASE_F") } },
  );
  const r3 = await env.hold(makeDeps().commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.deepEqual(r3.dropped, []);
  assert.deepEqual(Object.keys(dataAt(2, 1).女性角色), ["CHAR_T"]);
  assert.equal(dataAt(2, 1).女性角色.CHAR_T.基本设定, "BASE_F");
});

test("carrySwipeEdits:债务项的项引用对不上时按条目的 bt 找唯一一项,bt 原样带到新格;撤销后覆盖层条目连同 bt 复原", async () => {
  const T1 = "0001/01/01 00:05";
  const debtSrc = { 内容: "DEBT_A", 方向: "CHAR_F1_to_USER_A", 性质: "其他", 发生时间: T0 };
  const { 发生时间: _t, ...biz } = debtSrc;
  const bt = itemToken(biz);
  carryFloors(
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [{ ...debtSrc, 内容: "DEBT_B" }] }) } },
    { [`女性角色.CHAR_F1.债务#t:${itemToken(debtSrc)}`]: ovE({ ...debtSrc, 内容: "DEBT_B" }, { bt }) },
    { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [{ ...debtSrc, 发生时间: T1 }] }) } },
  );
  const { commit } = makeDeps();
  const r = await env.hold(commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.dropped.filter((d) => d.code === "item_gone"), [], "按 bt 找到了");
  const list = dataAt(2, 1).女性角色.CHAR_F1.债务;
  assert.equal(list.length, 1);
  assert.equal(list[0].内容, "DEBT_B");
  assert.equal(list[0].发生时间, T1, "发生时间 由代码维护,取目标格的");
  const ovNow = dataAt(2, 1).$meta.overlay;
  const k = Object.keys(ovNow).find((x) => x.includes("债务#t:"));
  assert.equal(ovNow[k].bt, bt, "bt 与原格条目相同");
  const u = await env.hold(commit.undoOplog({ msgId: 2 }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2, 1).女性角色.CHAR_F1.债务[0].内容, "DEBT_A");
  const rd = await env.hold(commit.redoLast({ msgId: 2 }));
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.equal(dataAt(2, 1).$meta.overlay[k]?.bt, bt, "重做后 bt 仍在");
});

test("带入与带到现在的对象新项:系统子字段不写、不出丢弃行,由引擎按目标楼派生;业务相同只差发生时间的项不重复加", async () => {
  const T1 = "0001/01/01 00:05";
  const tokF1 = itemToken("CHAR_F1");
  const debtN = { 内容: "DEBT_N", 方向: "CHAR_F1_to_USER_A", 性质: "其他", 发生时间: T0 };
  // 带入:改名与新名下的新增债务在同一批
  carryFloors(
    { 世界: worldOf(), 女性角色: { CHAR_F1B: settled("BASE_F1", { 别称: ["CHAR_F1"], 债务: [debtN] }) } },
    {
      "女性角色.CHAR_F1#rename": ovE({ to: "CHAR_F1B", addAlias: true }),
      [`女性角色.CHAR_F1B.别称#add:${tokF1}`]: ovE("CHAR_F1"),
      [`女性角色.CHAR_F1B.债务#add:${itemToken(debtN)}`]: ovE(debtN),
    },
    { 世界: worldOf({ 时间: T1 }), 女性角色: { CHAR_F1: settled("BASE_F1") } },
  );
  const r = await env.hold(makeDeps().commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.dropped, [], "系统子字段不写,不出丢弃行");
  const f = dataAt(2, 1).女性角色.CHAR_F1B;
  assert.deepEqual(f.别称, ["CHAR_F1"]);
  assert.deepEqual(f.债务.map((x) => [x.内容, x.发生时间]), [["DEBT_N", T1]], "发生时间 按目标格的世界时间派生");
  assert.ok(Object.keys(dataAt(2, 1).$meta.overlay).some((k) => k.startsWith("女性角色.CHAR_F1B.债务#add:")), "新名下记下新增项");

  // 带到现在:来源楼 0 的两笔债,最新楼已有其中一笔(发生时间不同)
  const debtA = { 内容: "DEBT_A", 方向: "CHAR_F1_to_USER_A", 性质: "其他", 发生时间: T0 };
  const debtB = { ...debtA, 内容: "DEBT_B" };
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [debtA, debtB] }) } }, { raw_hash: rawHashOf("BODY_0") }) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({
      mes: "BODY_2",
      sendDate: "SD_2",
      vars: [{ grudge_data: v7snap(U2, { 世界: worldOf({ 时间: T1 }), 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [{ ...debtA, 发生时间: T1 }] }) } }, { round: 2, base_uid: U0, raw_hash: rawHashOf("BODY_2") }) }],
    }),
  ]);
  env.ctx.chatId = "CHAT_A";
  const { commit } = makeDeps();
  const same = await env.hold(commit.bringToLatest({ fromMsgId: 0, pathKeys: [`女性角色.CHAR_F1.债务#t:${itemToken(debtA)}`], preview: false }));
  assert.equal(same.code, "unchanged", JSON.stringify(same));
  assert.equal(dataAt(2).女性角色.CHAR_F1.债务.length, 1);
  const add = await env.hold(commit.bringToLatest({ fromMsgId: 0, pathKeys: [`女性角色.CHAR_F1.债务#t:${itemToken(debtB)}`], preview: false }));
  assert.equal(add.ok, true, JSON.stringify(add));
  assert.deepEqual(add.dropped.filter((d) => d.code === "system_field"), []);
  assert.deepEqual(dataAt(2).女性角色.CHAR_F1.债务.map((x) => [x.内容, x.发生时间]), [["DEBT_A", T1], ["DEBT_B", T1]]);
});

test("组重做 redoGroup:组撤销之后整组重做,逐楼写、只保存一次、派发一次汇总;组改动仍有效的楼标 unchanged", async () => {
  fourOwnFloors();
  const { commit } = makeDeps();
  const r = await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.媒体焦点", oldValue: "OLD", newValue: "NEW", preview: false, groupId: "GRP_R" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const u = await env.hold(commit.undoGroup({ grp: "GRP_R" }));
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(dataAt(2).世界.媒体焦点, "OLD");
  const saves0 = env.saves.length;
  env.winEvents.length = 0;
  const rd = await env.hold(commit.redoGroup({ grp: "GRP_R" }));
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.equal(dataAt(2).世界.媒体焦点, "NEW");
  assert.equal(dataAt(4).世界.媒体焦点, "NEW");
  assert.equal(env.saves.length - saves0, 1, "只保存一次");
  const ups = env.eventsOf("grudge:status_updated");
  assert.equal(ups.length, 1);
  assert.deepEqual(ups[0].msgIds, [2, 4]);
  // 已重做过:再来一次没有可重做的记录
  const again = await env.hold(commit.redoGroup({ grp: "GRP_R" }));
  assert.equal(again.code, "invalid_input");
});

// ------------------------------------------------------------------ 带入手改与重放同一口径(对接核验第 1 轮)

// 原格的覆盖层由真实的 commit 各入口产生(不手拼):2 楼先抽取、按 edits 逐步手改;再按 D5 五 5 的口径从原格
// 写 swipe 种子、抽取新格,然后带入,最后对新格重提取一次。返回原格、带入结果、带入后与重提取后的业务视图
async function carryAfterSwipe(edits, { biz0 = null, reply1 = null, reply2 = null } = {}) {
  env.resetChat([
    aiFloor({
      mes: "BODY_0",
      sendDate: "SD_0",
      vars: [{ grudge_data: v7snap(U0, biz0 ?? { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 别称: ["AL_OLD"] }) } }, { raw_hash: rawHashOf("BODY_0") }) }],
    }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2A", sendDate: "SD_2A", swipes: ["BODY_2A"] }),
  ]);
  env.ctx.chatId = "CHAT_A";
  const { commit, runner, floorIo } = makeDeps();
  replies.push(reply1 ?? block("世界.媒体焦点 = MEDIA_M"));
  const r1 = await env.hold(runner.runExtract(2, { kind: "auto", chatId: "CHAT_A" }));
  assert.equal(r1.result, "written", JSON.stringify(r1));
  for (const step of edits) {
    const res = await env.hold(step(commit));
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  const src = structuredClone(toStatusView(dataAt(2)));
  const meta0 = dataAt(2).$meta;
  const m2 = chat[2];
  m2.swipes.push("BODY_2B");
  m2.swipe_info.push({ send_date: "SD_2B" });
  m2.variables.push({});
  m2.swipe_id = 1;
  m2.mes = "BODY_2B";
  m2.send_date = "SD_2B";
  const seed = {
    v: 2,
    pipeline: "v7",
    kind: "swipe",
    floor_uid: meta0.floor_uid,
    rev: meta0.rev,
    locks: structuredClone(meta0.locks ?? {}),
    origin: {
      from_floor_uid: meta0.floor_uid,
      from_swipe: 0,
      from_send_date: "SD_2A",
      from_raw_hash: rawHashOf("BODY_2A"),
      from_rev: meta0.rev,
      overlay_count: carriableOverlayCount(meta0.overlay),
      overlay_copy: structuredClone(meta0.overlay),
      at: "AT",
    },
    at: "AT",
  };
  const ws = await env.hold(floorIo.writeSeed({ msgId: 2, swipeId: 1, expect: { chatId: "CHAT_A", msgRef: m2 }, seed }));
  assert.equal(ws.ok, true, JSON.stringify(ws));
  const rep2 = reply2 ?? block("世界.媒体焦点 = MEDIA_M2");
  replies.push(rep2);
  const r2 = await env.hold(runner.runExtract(2, { kind: "auto", chatId: "CHAT_A" }));
  assert.equal(r2.result, "written", JSON.stringify(r2));
  const carry = await env.hold(commit.carrySwipeEdits({ msgId: 2, expect: expectOf(2) }));
  const got = structuredClone(toStatusView(dataAt(2, 1)));
  replies.push(rep2);
  const r3 = await env.hold(runner.runExtract(2, { kind: "manual", chatId: "CHAT_A" }));
  const again = structuredClone(toStatusView(dataAt(2, 1)));
  return { src, carry, got, again, reextract: r3, runner, commit };
}

test("带入:改名(旧名入别称)后整列删掉别称,带入后新格没有别称,重提取后仍然没有(与原格重放一致)", async () => {
  const res = await carryAfterSwipe([
    (c) => c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_F1B", addAlias: true, expect: expectOf(2) }),
    (c) => c.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_F1B", "别称"], { confirmedProtected: true })], expect: expectOf(2) }),
  ]);
  assert.equal(res.src.女性角色.CHAR_F1B.别称, undefined, "原格没有别称");
  assert.equal(res.carry.ok, true, JSON.stringify(res.carry));
  assert.deepEqual(res.carry.dropped, []);
  assert.deepEqual(Object.keys(res.got.女性角色), ["CHAR_F1B"]);
  assert.equal(res.got.女性角色.CHAR_F1B.别称, undefined, "旧名不作为别称回来");
  assert.equal(res.again.女性角色.CHAR_F1B.别称, undefined, "重提取后仍然没有");
  assert.deepEqual(res.again.女性角色, res.got.女性角色);
});

test("带入:目标格上落空的条目删除与改名不生成变更行,不报假的'没有生效',数据与原格一致", async () => {
  const cases = [
    [
      "改名后删掉改名后的角色",
      [
        (c) => c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_F1B", addAlias: true, expect: expectOf(2) }),
        (c) => c.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_F1B"], { confirmedProtected: true })], expect: expectOf(2), confirmProtected: true }),
      ],
    ],
    [
      "新建角色后改名",
      [
        (c) => c.commitFloorOps({ msgId: 2, ops: [setOp(["女性角色", "CHAR_N", "基本设定"], "BASE_N"), setOp(["女性角色", "CHAR_N", "在场追踪", "状态"], "在场")], expect: expectOf(2) }),
        (c) => c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_N", to: "CHAR_N2", addAlias: true, expect: expectOf(2) }),
      ],
    ],
    [
      "删掉新建的 T 再把别人改名为 T",
      [
        (c) => c.commitFloorOps({ msgId: 2, ops: [setOp(["女性角色", "CHAR_T", "基本设定"], "BASE_T")], expect: expectOf(2) }),
        (c) => c.commitFloorOps({ msgId: 2, ops: [delOp(["女性角色", "CHAR_T"], { confirmedProtected: true })], expect: expectOf(2), confirmProtected: true }),
        (c) => c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_F1", to: "CHAR_T", addAlias: true, expect: expectOf(2) }),
      ],
    ],
  ];
  for (const [label, edits] of cases) {
    const res = await carryAfterSwipe(edits);
    assert.equal(res.carry.ok, true, `${label}:${JSON.stringify(res.carry)}`);
    assert.deepEqual(res.carry.dropped, [], `${label}:不报没有生效`);
    assert.equal(dataAt(2, 1).$meta.origin?.carried, true, `${label}:记下已带入`);
    assert.deepEqual(res.got.女性角色 ?? {}, res.src.女性角色 ?? {}, `${label}:与原格一致`);
    assert.deepEqual(res.again.女性角色 ?? {}, res.got.女性角色 ?? {}, `${label}:重提取后不变`);
  }
});

test("带入:手加的债务新格的模型也写了只留一份;底座里原有的同样一项之外你另加的一份照常带入", async () => {
  const debtOps = (内容, 方向) => [
    setOp(["女性角色", "CHAR_F1", "债务", "内容"], 内容, { item: { atSeg: 2, kind: "new", id: "u1" } }),
    setOp(["女性角色", "CHAR_F1", "债务", "方向"], 方向, { item: { atSeg: 2, kind: "new", id: "u1" } }),
  ];
  const res = await carryAfterSwipe([(c) => c.commitFloorOps({ msgId: 2, ops: debtOps("DEBT_U", "USER_A_to_CHAR_F1"), expect: expectOf(2) })], {
    reply2: block("世界.媒体焦点 = MEDIA_M2", "女性角色.CHAR_F1.债务#1.内容 = DEBT_U", "女性角色.CHAR_F1.债务#1.方向 = USER_A_to_CHAR_F1"),
  });
  assert.equal(res.carry.ok, true, JSON.stringify(res.carry));
  assert.deepEqual(res.got.女性角色.CHAR_F1.债务.map((x) => x.内容), ["DEBT_U"], "不追加第二份");
  assert.deepEqual(res.again.女性角色.CHAR_F1.债务.map((x) => x.内容), ["DEBT_U"]);

  // 底座里已有 DEBT_X,你在原格另加一份业务相同的(世界时间已变,发生时间不同):新格没写它,带入后两份都在
  const debtX = { 内容: "DEBT_X", 方向: "USER_A_to_CHAR_F1", 性质: "其他", 发生时间: T0 };
  const T1 = "0001/01/01 00:30";
  const res2 = await carryAfterSwipe([(c) => c.commitFloorOps({ msgId: 2, ops: debtOps("DEBT_X", "USER_A_to_CHAR_F1"), expect: expectOf(2) })], {
    biz0: { 世界: worldOf(), 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [debtX] }) } },
    reply1: block(`世界.时间 = ${T1}`),
    reply2: block(`世界.时间 = ${T1}`, "世界.媒体焦点 = MEDIA_M2"),
  });
  assert.equal(res2.src.女性角色.CHAR_F1.债务.length, 2);
  assert.equal(res2.carry.ok, true, JSON.stringify(res2.carry));
  assert.deepEqual(res2.got.女性角色.CHAR_F1.债务.map((x) => [x.内容, x.发生时间]), [["DEBT_X", T0], ["DEBT_X", T1]]);
  assert.deepEqual(res2.again.女性角色.CHAR_F1.债务, res2.got.女性角色.CHAR_F1.债务);
});

test("带入:手加项被新格模型写出的同一项领养(对象与文本),新格覆盖层记下这条手加;之后新格重提取模型不再写它,手加补回", async () => {
  const debtOps = [
    setOp(["女性角色", "CHAR_F1", "债务", "内容"], "DEBT_U", { item: { atSeg: 2, kind: "new", id: "u1" } }),
    setOp(["女性角色", "CHAR_F1", "债务", "方向"], "USER_A_to_CHAR_F1", { item: { atSeg: 2, kind: "new", id: "u1" } }),
  ];
  const envOp = { kind: "add", segs: ["世界", "环境设定"], item: null, value: "ENV_U", line: 0, raw: "", source: "你", flags: {} };
  const res = await carryAfterSwipe([(c) => c.commitFloorOps({ msgId: 2, ops: [...debtOps, envOp], expect: expectOf(2) })], {
    reply2: block("世界.媒体焦点 = MEDIA_M2", "女性角色.CHAR_F1.债务#1.内容 = DEBT_U", "女性角色.CHAR_F1.债务#1.方向 = USER_A_to_CHAR_F1", "世界.环境设定 += ENV_U"),
  });
  assert.equal(res.carry.ok, true, JSON.stringify(res.carry));
  assert.deepEqual(res.carry.dropped, []);
  assert.deepEqual(res.got.女性角色.CHAR_F1.债务.map((x) => x.内容), ["DEBT_U"], "对象项不追加第二份");
  assert.deepEqual(res.got.世界.环境设定.filter((x) => x === "ENV_U"), ["ENV_U"], "文本项不追加第二份");
  const ov = dataAt(2, 1).$meta.overlay;
  const adds = Object.entries(ov).filter(([k]) => k.includes("#add:"));
  assert.equal(adds.filter(([k]) => k.startsWith("女性角色.CHAR_F1.债务#add:")).length, 1, "新格覆盖层记下对象项手加");
  assert.equal(adds.filter(([k]) => k.startsWith("世界.环境设定#add:")).length, 1, "新格覆盖层记下文本项手加");
  assert.ok(adds.every(([, e]) => typeof e.ob === "string" && e.ob), "手加记录带原始身份");
  // 新格重提取时模型不再写它们:手加补回
  replies.push(block("世界.媒体焦点 = MEDIA_M3"));
  const r4 = await env.hold(res.runner.runExtract(2, { kind: "manual", chatId: "CHAT_A" }));
  assert.equal(r4.result, "written", JSON.stringify(r4));
  const after = toStatusView(dataAt(2, 1));
  assert.deepEqual(after.女性角色.CHAR_F1.债务.map((x) => x.内容), ["DEBT_U"]);
  assert.ok(after.世界.环境设定.includes("ENV_U"));
});

test("带入:你有意多加的与模型所写相同的一份照常带入;新格模型没写的角色被改名(旧名入别称)时不建空壳", async () => {
  const dupOps = [
    setOp(["女性角色", "CHAR_F1", "债务", "内容"], "DEBT_M", { item: { atSeg: 2, kind: "new", id: "u1" } }),
    setOp(["女性角色", "CHAR_F1", "债务", "方向"], "CHAR_F1_to_USER_A", { item: { atSeg: 2, kind: "new", id: "u1" } }),
  ];
  const withDebt = block("世界.媒体焦点 = MEDIA_M", "女性角色.CHAR_F1.债务#1.内容 = DEBT_M", "女性角色.CHAR_F1.债务#1.方向 = CHAR_F1_to_USER_A");
  const res = await carryAfterSwipe([(c) => c.commitFloorOps({ msgId: 2, ops: dupOps, expect: expectOf(2) })], {
    reply1: withDebt,
    reply2: block("世界.媒体焦点 = MEDIA_M2", "女性角色.CHAR_F1.债务#1.内容 = DEBT_M", "女性角色.CHAR_F1.债务#1.方向 = CHAR_F1_to_USER_A"),
  });
  assert.equal(res.src.女性角色.CHAR_F1.债务.length, 2, "原格两份");
  assert.equal(res.carry.ok, true, JSON.stringify(res.carry));
  assert.equal(res.got.女性角色.CHAR_F1.债务.length, 2, "带入后两份");
  assert.equal(res.again.女性角色.CHAR_F1.债务.length, 2, "新格重提取后两份");

  const res2 = await carryAfterSwipe(
    [(c) => c.renameEntity({ msgId: 2, root: "女性角色", from: "CHAR_N", to: "CHAR_N2", addAlias: true, expect: expectOf(2) })],
    { reply1: block("世界.媒体焦点 = MEDIA_M", "女性角色.CHAR_N.基本设定 = BASE_N") },
  );
  assert.ok(res2.src.女性角色.CHAR_N2, "原格改名成功");
  assert.equal(res2.carry.ok, true, JSON.stringify(res2.carry));
  assert.deepEqual(res2.carry.dropped, [], "不报没有生效");
  assert.equal(res2.got.女性角色.CHAR_N2, undefined, "新格没有这个角色,不建空壳");
  assert.equal(res2.again.女性角色.CHAR_N2, undefined);
});

test("overlayToOps(给了目标格视图):落空的删除与改名不生成;原名改走后的条目删除不生成;新名下整列删别称时改名不追加旧名", () => {
  const view = {
    世界: { 时间: T0, 环境设定: ["ENV_A"] },
    女性角色: { CHAR_F: settled("BASE_F", { 别称: ["AL_OLD"] }), CHAR_G: settled("BASE_G") },
  };
  const ops = overlayToOps(
    {
      "女性角色.CHAR_F#rename": ovE({ to: "CHAR_FB", addAlias: true }),
      "女性角色.CHAR_FB.别称": { ...DEL_MARK },
      // 改名改走原名之后又建了同名条目、再删掉:删的不是改名走的那一个
      "女性角色.CHAR_F": { ...DEL_MARK },
      // 目标格里没有的条目与字段
      "女性角色.CHAR_GONE": { ...DEL_MARK },
      "世界.社会事件": { ...DEL_MARK },
      [`世界.规则设定#t:${itemToken("RULE_X")}`]: { ...DEL_MARK },
      // 本楼新建又改名的条目:目标格里两个名字都没有,新名由覆盖层条目建出
      "女性角色.CHAR_N#rename": ovE({ to: "CHAR_N2", addAlias: true }),
      "女性角色.CHAR_N2.基本设定": ovE("BASE_N"),
      [`女性角色.CHAR_N2.别称#add:${itemToken("CHAR_N")}`]: ovE("CHAR_N"),
      // 目标格里没有原名、也没有东西建出新名的改名:这一回复里没有这个角色,不生成(同其他落空的变更)
      "女性角色.CHAR_Q#rename": ovE({ to: "CHAR_Q2", addAlias: false }),
      // 目标格里有的:照常生成
      "女性角色.CHAR_G": { ...DEL_MARK },
      "世界.时间": ovE("0001/01/01 01:00"),
    },
    { view },
  );
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join(".")]),
    [
      ["del", "女性角色.CHAR_F.别称"],
      ["rename", "女性角色.CHAR_F"],
      ["del", "女性角色.CHAR_G"],
      ["set", "女性角色.CHAR_N2.基本设定"],
      ["set", "世界.时间"],
      ["add", "女性角色.CHAR_N2.别称"],
    ],
  );
  assert.deepEqual(ops.find((o) => o.kind === "rename" && o.segs[1] === "CHAR_F").value, { to: "CHAR_FB", addAlias: false }, "整列删了别称:不追加旧名");
  // 没给视图:照旧全部生成,由引擎判
  const blind = overlayToOps({ "女性角色.CHAR_GONE": { ...DEL_MARK }, "世界.社会事件": { ...DEL_MARK } });
  assert.deepEqual(blind.map((o) => o.segs.join(".")), ["女性角色.CHAR_GONE", "世界.社会事件"]);
});

test("overlayToOps(给了目标格与底座视图):#add 对象项被目标格新写出的同一项顶替,底座里原有的不算,每项只顶替一条", () => {
  const d1 = { 内容: "DEBT_A", 方向: "USER_A_to_CHAR_F1", 性质: "其他", 发生时间: T0 };
  const d1b = { ...d1, 发生时间: "0001/01/01 00:30" };
  const dX = { 内容: "DEBT_X", 方向: "USER_A_to_CHAR_F1", 性质: "其他", 发生时间: T0 };
  const addKey = (v, n = "") => `女性角色.CHAR_F1.债务#add:${itemToken(v)}${n}`;
  const overlay = { [addKey(d1)]: ovE(d1), [addKey(d1b)]: ovE(d1b), [addKey(dX)]: ovE(dX) };
  const view = { 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [{ ...dX, 发生时间: "0001/01/01 00:10" }, { ...d1, 发生时间: "0001/01/01 00:40" }] }) } };
  const baseView = { 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [dX] }) } };
  const ops = overlayToOps(overlay, { view, baseView });
  const added = [...new Set(ops.filter((o) => o.item?.kind === "new").map((o) => o.item.id))].map((id) =>
    Object.fromEntries(ops.filter((o) => o.item?.id === id).map((o) => [o.segs.at(-1), o.value])),
  );
  assert.deepEqual(added, [{ 内容: "DEBT_A", 方向: "USER_A_to_CHAR_F1", 性质: "其他" }, { 内容: "DEBT_X", 方向: "USER_A_to_CHAR_F1", 性质: "其他" }], "两条 DEBT_A 只顶替一条;DEBT_X 在底座里本来就有,另加的一份照常带入");
  // 你改过同样内容的一项(#t 条目的 bt 与它业务相同):目标格里那一项归那条改动,另加的一份照常带入
  const { 发生时间: _t, ...bizA } = d1;
  const edited = overlayToOps(
    {
      [`女性角色.CHAR_F1.债务#t:${itemToken(d1)}`]: ovE({ ...d1, 内容: "DEBT_A2" }, { bt: itemToken(bizA) }),
      [addKey(d1)]: ovE(d1),
    },
    { view: { 女性角色: { CHAR_F1: settled("BASE_F1", { 债务: [{ ...d1, 发生时间: "0001/01/01 00:40" }] }) } }, baseView: { 女性角色: { CHAR_F1: settled("BASE_F1") } } },
  );
  assert.deepEqual(edited.filter((o) => o.item?.kind === "t").map((o) => o.value.内容), ["DEBT_A2"]);
  assert.deepEqual(edited.filter((o) => o.item?.kind === "new" && o.segs.at(-1) === "内容").map((o) => o.value), ["DEBT_A"]);
});

test("status_partial 原因文字:只有新条目缺必填时不写丢弃 0 行;丢弃与缺必填并存时两段都写", () => {
  const z = { invalid: 0, perm: 0, value: 0, converted: 0 };
  assert.equal(partialText(0, [], z, [{ k: "女性角色.甲", fields: ["债务.方向"] }]), "1 个新条目缺必填(已写入,待补)");
  assert.equal(partialText(2, ["invalid"], { ...z, invalid: 2 }, []), "本楼丢弃 2 行:invalid 2");
  assert.equal(partialText(3, ["invalid", "value"], { ...z, invalid: 1, value: 2 }, [{}, {}]), "本楼丢弃 3 行:invalid 1、value 2;2 个新条目缺必填(已写入,待补)");
});
