// runner 单测(设计 D10 一 26):格式尝试最多 3 次与重试说明替换;引擎异常同时报 status_guard 与 status_exception;
// 显式 slot 与 targetBodyOverride;swipe_moved 时正文来源切换;第 15 步分配的 floor_uid 用于概览 to;终算前快照
// 对象变化时重算;指令预览的输入含指令原文且只附 2 楼剧情;模块初始化剧情范围与越界拒收;GC 预览的 JSON 守门失败时的
// 兼容解析;失败记录与 getRecentFailures;buildPromptPreview 不发请求;改名楼重提取时视图与引擎用同一份改名后底座;
// 三种预览在自己持有的锁内调用闸门不被拦成 blocked_extracting,armed 与倒计时指向目标楼仍会拦下。
// 另有:每条退出路径都派发 sync_end、空增量不调 API、切聊天丢弃、API 失败、preview 选项不写、正文变化补跑。
// 假环境用 tests/harness/fake_st.mjs;真实的 engine、lineage、floor_io、gen_lifecycle、status_countdown;
// 副模型、增量剧情、GC 请求为假 deps。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_runner.test.mjs
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { normalizeFloorBody } from "../scripts/utils.js";
import { createFloorIo } from "../scripts/v7/floor_io.js";
import { classifySlot, readSeed, clearLineageCache } from "../scripts/v7/lineage.js";
import { isBriefValid } from "../scripts/v7/modules/brief.js";
import * as realEngine from "../scripts/v7/engine.js";
import * as gen from "../scripts/gen_lifecycle.js";
import * as cd from "../scripts/status_countdown.js";
import { createV7Commit } from "../scripts/v7/commit.js";
import { createV7Runner, judgeInvalid } from "../scripts/v7/runner.js";
import * as T from "../scripts/v7/rule_texts.js";

const env = await installFakeSt({ loadLibs: false, captureConsole: false, chatId: "CHAT_A", pipeline: "v7" });
const chat = env.chat;
cd.configureCountdown({ getChatInfo: () => ({ chatId: env.ctx.chatId, chat: env.chat }) });

const U0 = "f00000000000a";
const U2 = "f00000000000b";
const TL_A = "『✨ 0001/01/02 · SEG_1 · 08:30 · SEG_3 · PLACE_T · 在场:CHAR_F1 · WEATHER_T ✨』";
const TL_B = "『✨ 0001/01/05 · SEG_1 · 21:15 · SEG_3 · PLACE_U · 在场:CHAR_F1 · WEATHER_U ✨』";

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

const BIZ0 = () => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A" },
  女性角色: { CHAR_F1: { 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
});

const block = (...lines) => ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
const GOOD = block("世界.当前地点 = PLACE_B", "女性角色.CHAR_F1.位置与活动 = ACT_B");

// 0 楼 AI(v7 自有)· 1 楼用户 · 2 楼 AI(没有快照,抽取目标)
function baseChat() {
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(U0, BIZ0()) }] }),
    userFloor({ mes: "USER_INPUT_ALPHA" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2" }),
  ]);
  env.ctx.chatId = "CHAT_A";
}

let active = [];
let briefOn = false;
let master = true;
let rec;
let replies;
let gcReplies;
let busy;
let engineOverride = null;
let requestHook = null;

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
    getStatusSettings: () => ({ status_enabled: true, update_management: { panel_enabled: false } }),
    resolveStatusPipeline: () => "v7",
    getActiveModules: () => active,
    isBriefActive: () => briefOn,
    getCardModuleConfig: () => null,
    getGlobalV7Config: () => null,
    getPanelMode: () => "both",
    isMasterEnabled: () => master,
    getThinkingLevel: () => "off",
    getStatusMaxOutput: () => null,
    async requestStatusCompletion(msgs, { run }) {
      rec.requests.push(msgs);
      run.apiCalls++;
      if (requestHook) requestHook(rec.requests.length);
      const r = replies.shift();
      if (r === undefined || (r && r.fail)) return { ok: false, err: new Error("API_FAIL"), cls: { kind: "auth", status: 401 } };
      const reply = typeof r === "string" ? { text: r } : r;
      reply.before?.();
      return {
        ok: true,
        meta: { text: reply.text, finish_reason: reply.finish ?? "stop", usage: reply.usage ?? null, model: "MODEL_A", sent_thinking: null },
      };
    },
    async getIncrementalChatContext(t, b, _cd, o = {}) {
      rec.plotCalls.push({ t, b, o });
      const start = b >= 0 ? b + 1 : 0;
      const from = Math.max(start, t - 20);
      const lines = [];
      for (let i = from; i <= t; i++) {
        const m = env.chat[i];
        if (!m) continue;
        const body = i === t && o?.targetBodyOverride !== undefined ? o.targetBodyOverride : m.mes;
        lines.push(`${m.is_user ? "USER_A" : "Assistant"}: ${body}`);
      }
      return { text: lines.join("\n\n"), range: {} };
    },
    getCleanedContextForGC(floors, cfg, { endIdx } = {}) {
      rec.gcContext.push({ floors, endIdx });
      return env.chat.slice(0, endIdx + 1).map((m) => ({ role: m.is_user ? "user" : "assistant", displayContent: m.mes }));
    },
    getGCSettings: () => ({ gcConfig: {}, gcPrompts: [] }),
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    discardStaleStatusResult: (ident, verdict) => rec.stale.push(verdict),
    shouldRequeueAfterStale: (id, verdict) => verdict?.reason === "body_changed",
    triggerStatusUpdate: (...a) => rec.requeues.push(a),
    describeStatusApiFailure: () => "API_FAIL_TEXT",
    toastText: (m, l) => rec.toasts.push([l, m]),
    async generateText(msgs) {
      rec.gcGen.push(msgs);
      const r = gcReplies.shift();
      if (!r || r.fail) throw new Error("GC_FAIL");
      return { text: r.text, finish_reason: "stop", usage: null };
    },
    reportIncident: (...a) => rec.incidents.push(a),
    reportIncidentMerged: (...a) => {
      rec.merged.push(a);
      return true;
    },
    objectToYaml: (o) => JSON.stringify(o, null, 1),
    yamlToObject: (s) => JSON.parse(s),
    saveLastBadRaw: (t) => (rec.badRaw = t),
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
  baseChat();
  active = [];
  briefOn = false;
  master = true;
  rec = { incidents: [], merged: [], requests: [], toasts: [], requeues: [], gcPending: [], stale: [], plotCalls: [], gcGen: [], gcContext: [], badRaw: null };
  replies = [];
  gcReplies = [];
  busy = { locked: false, running: null, queued: [], armed: { active: false, since: 0 }, recallBusy: false, gcPending: { active: false }, lockHolder: null, editing: [] };
  engineOverride = null;
  requestHook = null;
  env.winEvents.length = 0;
  gen._resetGenLifecycleForTests?.();
  cd._resetCountdownForTests?.();
  cd.configureCountdown({ getChatInfo: () => ({ chatId: env.ctx.chatId, chat: env.chat }) });
  clearLineageCache();
});

const slotData = (i, k = null) => {
  const m = chat[i];
  return m.variables[k ?? m.swipe_id ?? 0]?.grudge_data;
};
const userMsg = (msgs) => msgs.find((x) => x.role === "user").content;
const sysMsg = (msgs) => msgs.find((x) => x.role === "system").content;
const incidentsOf = (mod) => rec.incidents.filter((a) => a[0] === mod);
const mergedOf = (mod) => rec.merged.filter((a) => a[0] === mod);
const syncEnds = () => env.eventsOf("grudge:status_sync_end");

// ------------------------------------------------------------------ 格式尝试

test("格式尝试最多 3 次:第 2、3 次在同一份消息末尾接重试说明,第 3 次替换而不叠加;成功即写入", async () => {
  const { runner } = makeDeps();
  replies.push("PROSE_ONLY_A", "PROSE_ONLY_B", GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "auto" }));
  assert.equal(r.result, "written");
  assert.equal(rec.requests.length, 3);
  const [u1, u2, u3] = rec.requests.map(userMsg);
  assert.ok(u2.startsWith(u1) && u3.startsWith(u1), "公共前缀延伸到任务段末尾");
  assert.equal(u1.includes("上次失败原因"), false);
  assert.equal((u2.match(/上次失败原因/g) ?? []).length, 1);
  assert.equal((u3.match(/上次失败原因/g) ?? []).length, 1, "第 3 次替换,不叠加");
  assert.equal(sysMsg(rec.requests[0]), sysMsg(rec.requests[2]), "system 段不变");
  assert.equal(rec.requests[0].length, 2, "[system, user] 两条");
  assert.equal(incidentsOf("status_guard").length, 2);
  assert.equal(incidentsOf("status_guard")[0][3].pipeline, "v7");
  assert.equal(incidentsOf("status_guard")[0][3].code, "no_block");
  const d = slotData(2);
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.女性角色.CHAR_F1.位置与活动, "ACT_B");
  assert.equal(d.$meta.format_attempt, 3);
  assert.equal(d.$meta.attempts, 3);
  assert.equal(d.$meta.base_uid, U0);
  assert.equal(d.$meta.round, 2, "底座轮次 1,本轮 2");
  assert.equal(d.$meta.model, "MODEL_A");
});

test("三次都失败:不写、留证、提示、记失败表;guard_failed", async () => {
  const { runner } = makeDeps();
  replies.push("PROSE_A", "PROSE_B", "PROSE_C");
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "guard_failed");
  assert.equal(r.ok, false);
  assert.equal(rec.requests.length, 3);
  assert.equal(slotData(2), undefined, "不写");
  assert.equal(rec.badRaw, "PROSE_C");
  assert.ok(rec.toasts.some(([l]) => l === "warning"));
  const f = runner.getRecentFailures("CHAT_A");
  assert.equal(f.length, 1);
  assert.equal(f[0].result, "guard_failed");
  assert.equal(f[0].msgId, 2);
  assert.equal(f[0].code, "no_block");
  assert.equal(env.eventsOf("grudge:failure_recorded").length, 1);
  assert.equal(syncEnds().at(-1).result, "guard_failed");
});

test("路径解析层无效行按 D2 十三 补判:全部无效记 all_invalid,重试说明带路径与类别名、不带原文", async () => {
  const { runner } = makeDeps();
  replies.push(block("ROOT_X.FIELD_Y = VAL_1"), GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  const g = incidentsOf("status_guard");
  assert.equal(g.length, 1);
  assert.equal(g[0][3].code, "all_invalid");
  const u2 = userMsg(rec.requests[1]);
  assert.ok(u2.includes("没有可用的行"));
  assert.ok(u2.includes("ROOT_X.FIELD_Y"), "具体项带路径");
  assert.equal(u2.includes("VAL_1"), false, "不贴模型原文");
  // judgeInvalid 的边界:空块合法;无效不少于 3 条且过半记 invalid_majority;length 时改记 truncated
  assert.equal(judgeInvalid({ stats: { opLines: 0, valid: 0, invalid: 0 } }, { invalidCount: 0 }, "stop"), null);
  assert.equal(judgeInvalid({ stats: { opLines: 5, valid: 5, invalid: 0 } }, { invalidCount: 3, dropped: [] }, "stop").code, "invalid_majority");
  assert.equal(judgeInvalid({ stats: { opLines: 5, valid: 5, invalid: 0 } }, { invalidCount: 2, dropped: [] }, "stop"), null);
  assert.equal(judgeInvalid({ stats: { opLines: 2, valid: 2, invalid: 0 } }, { invalidCount: 2, dropped: [] }, "length").code, "truncated");
});

test("引擎异常同时报 status_guard(engine)与 status_exception(kind engine),并进入下一次尝试", async () => {
  let calls = 0;
  engineOverride = {
    ...realEngine,
    computeExtract(input) {
      if (input.options?.preview && ++calls === 1) return { ok: false, error: "ENGINE_BOOM", stack: "STACK_X" };
      return realEngine.computeExtract(input);
    },
  };
  const { runner } = makeDeps();
  replies.push(GOOD, GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  assert.equal(rec.requests.length, 2);
  const g = incidentsOf("status_guard");
  assert.equal(g.length, 1);
  assert.equal(g[0][3].code, "engine");
  const ex = incidentsOf("status_exception");
  assert.equal(ex.length, 1);
  assert.equal(ex[0][3].kind, "engine");
  assert.equal(ex[0][1], "ENGINE_BOOM");
  assert.equal(ex[0][2], "STACK_X");
  assert.ok(userMsg(rec.requests[1]).includes("处理出错"), "重试说明按 engine");
});

test("截断:finish_reason 为 length 报 status_truncated,解析失败码改记 truncated", async () => {
  const { runner } = makeDeps();
  replies.push({ text: "<grudge_ops>\n世界.当前地点 = PLACE_B\n世界.天", finish: "length" });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  assert.equal(incidentsOf("status_truncated").length, 1);
  // 缺闭合且 length:丢末行后仍有一行有效,不算失败(只有 1 次请求)
  assert.equal(rec.requests.length, 1);
  assert.equal(slotData(2).世界.当前地点, "PLACE_B");
  assert.equal(slotData(2).$meta.finish_reason, "length");
  replies.push({ text: "PROSE_ONLY", finish: "length" }, GOOD);
  baseChat();
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r2.result, "written");
  assert.equal(incidentsOf("status_guard").at(-1)[3].code, "truncated");
  assert.ok(userMsg(rec.requests.at(-1)).includes("输出被截断"), "重试说明按截断措辞");
});

// ------------------------------------------------------------------ 定位与身份

test("显式 slot:按该格正文取材(targetBodyOverride)、写回该格,结果 swipe_writeback", async () => {
  const { runner } = makeDeps();
  chat[2] = aiFloor({ swipes: ["BODY_2A " + TL_A, "BODY_2B"], swipeId: 1, sendDate: "SD_2" });
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", slot: 0 }));
  assert.equal(r.result, "swipe_writeback");
  assert.equal(rec.plotCalls[0].o.targetBodyOverride, "BODY_2A " + TL_A);
  assert.equal(chat[2].variables[1].grudge_data, undefined, "当前格不动");
  const d = chat[2].variables[0].grudge_data;
  assert.equal(d.世界.当前地点, "PLACE_B");
  assert.equal(d.世界.时间, "0001/01/02 08:30", "时间取该格正文的时间轴");
  assert.equal(d.$meta.swipe_id, 0);
  assert.equal(d.$meta.send_date, "SD_2_0");
  assert.equal(r.swipeId, 0);
});

test("expectSwipe:当前格不是原格时按 send_date 找原格;找不到为 stale(swipe_gone)", async () => {
  const { runner } = makeDeps();
  chat[2] = aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2" });
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", expectSwipe: { swipeId: 0, sendDate: "SD_2_0" } }));
  assert.equal(r.result, "swipe_writeback");
  assert.ok(chat[2].variables[0].grudge_data);
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", expectSwipe: { swipeId: 0, sendDate: "SD_NONE" } }));
  assert.equal(r2.result, "stale");
  assert.equal(r2.code, "swipe_gone");
});

test("swipe_moved:请求期间划到新回复,结果写回原格,正文来源(时间轴)与自有快照都用原格", async () => {
  const { runner } = makeDeps();
  chat[2] = aiFloor({ mes: "BODY_2A " + TL_A, sendDate: "SD_2" });
  replies.push({
    text: GOOD,
    before() {
      // 模拟右划出新回复:新格正文带另一条时间轴,当前格改为新格
      const m = chat[2];
      m.swipes.push("BODY_2B " + TL_B);
      m.swipe_info.push({ send_date: "SD_2_NEW" });
      m.variables.push({});
      m.swipe_id = 1;
      m.mes = m.swipes[1];
      m.send_date = "SD_2_NEW";
    },
  });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "swipe_writeback");
  assert.equal(r.swipeId, 0);
  assert.equal(chat[2].variables[1].grudge_data, undefined, "新格不写");
  const d = chat[2].variables[0].grudge_data;
  assert.equal(d.世界.时间, "0001/01/02 08:30", "取原格正文的时间轴,不是当前 mes 的");
  assert.equal(d.$meta.swipe_id, 0);
});

test("核对为 same 但下标变了(删掉前面的 swipe):写回这份正文现在的下标", async () => {
  const { runner } = makeDeps();
  chat[2] = aiFloor({ swipes: ["BODY_2A", "BODY_2B"], swipeId: 1, sendDate: "SD_2" });
  replies.push({
    text: GOOD,
    before() {
      const m = chat[2];
      m.swipes.splice(0, 1);
      m.swipe_info.splice(0, 1);
      m.variables.splice(0, 1);
      m.swipe_id = 0;
    },
  });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  assert.equal(r.swipeId, 0);
  assert.ok(chat[2].variables[0].grudge_data);
  assert.equal(chat[2].variables.length, 1);
});

test("正文在请求期间被改:stale(body_changed),丢弃并按 P1 规则补跑一次", async () => {
  const { runner } = makeDeps();
  replies.push({ text: GOOD, before: () => (chat[2].mes = chat[2].swipes[0] = "BODY_2_EDITED") });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "stale");
  assert.equal(r.code, "body_changed");
  assert.equal(slotData(2), undefined);
  assert.equal(rec.stale.length, 1);
  assert.equal(rec.requeues.length, 1);
  assert.equal(rec.requeues[0][1].staleRetry, true);
  assert.equal(rec.requeues[0][1].pipeline, "v7");
  assert.equal(runner.getRecentFailures("CHAT_A")[0].result, "stale");
});

test("第 15 步分配的 floor_uid 用于概览 to;from 为 (底座, 目标] 内第一个 AI 楼(即目标楼)", async () => {
  briefOn = true;
  const { runner } = makeDeps();
  replies.push(block("世界.当前地点 = PLACE_B", "概览 = BRIEF_TEXT_A"));
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  const v = chat[2].variables[0];
  assert.match(v.grudge_data.$meta.floor_uid, /^f[0-9a-f]{12}$/);
  assert.equal(v.grudge_brief.to, v.grudge_data.$meta.floor_uid);
  assert.equal(v.grudge_brief.from, v.grudge_data.$meta.floor_uid);
  assert.equal(v.grudge_brief.text, "BRIEF_TEXT_A");
  assert.deepEqual(v.grudge_brief.range, [2, 2]);
  assert.equal(r.floorUid, v.grudge_data.$meta.floor_uid);
  // 缺概览行:记策略码 缺概览,不重试
  baseChat();
  replies.push(GOOD);
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(rec.requests.length, 2);
  assert.ok(slotData(2).$meta.dropped.some((x) => x.code === "缺概览" && x.policy === true));
});

test("只有概览变化:业务无变化时只写概览(brief_only);都没变为 unchanged", async () => {
  briefOn = true;
  const { runner } = makeDeps();
  replies.push(block("世界.当前地点 = PLACE_B", "概览 = BRIEF_A"));
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  const first = slotData(2);
  replies.push(block("世界.当前地点 = PLACE_B", "概览 = BRIEF_B"));
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.equal(r2.result, "brief_only");
  assert.equal(slotData(2), first, "快照对象不换");
  assert.equal(chat[2].variables[0].grudge_brief.text, "BRIEF_B");
  replies.push(block("世界.当前地点 = PLACE_B", "概览 = BRIEF_B"));
  const r3 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.equal(r3.result, "unchanged");
});

test("终算前快照对象变化(请求期间面板改了本楼):以新快照为 current 同步重算,手改由覆盖层重放", async () => {
  const { runner } = makeDeps();
  // 先抽一次,本楼有了可信 v7 快照
  replies.push(GOOD);
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  const first = slotData(2);
  const uid = first.$meta.floor_uid;
  replies.push({
    text: block("女性角色.CHAR_F1.位置与活动 = ACT_C"),
    before() {
      // 面板手改:换成新对象,覆盖层记下 世界.媒体焦点
      const next = structuredClone(first);
      next.世界.媒体焦点 = "USER_VAL";
      next.$meta.overlay = { "世界.媒体焦点": { v: "USER_VAL", del: false, src: "你", at: "AT_X", rev: 2 } };
      next.$meta.rev = 2;
      chat[2].variables[0] = { ...chat[2].variables[0], grudge_data: next };
    },
  });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.equal(r.result, "written");
  const d = slotData(2);
  assert.equal(d.世界.媒体焦点, "USER_VAL", "手改保留");
  assert.equal(d.女性角色.CHAR_F1.位置与活动, "ACT_C");
  assert.equal(d.世界.当前地点, "PLACE_A", "重提取以血统底座重算,上一次模型写的值不叠加");
  assert.equal(d.$meta.floor_uid, uid);
  assert.ok(d.$meta.overlay["世界.媒体焦点"]);
});

test("空增量不调 API(empty_increment);切聊天为 stale(chat_changed);目标是用户楼为 noop;右划窗口为 noop(pending)", async () => {
  const { runner } = makeDeps();
  const r0 = await env.hold(runner.runExtract(2, { chatId: "CHAT_OTHER" }));
  assert.equal(r0.result, "stale");
  assert.equal(r0.code, "chat_changed");
  // 开头的 stale 出口同样记失败表(记在请求所属的聊天名下,不取当前聊天的楼指纹)并派发 failure_recorded
  const f0 = runner.getRecentFailures("CHAT_OTHER");
  assert.equal(f0.length, 1);
  assert.equal(f0[0].result, "stale");
  assert.equal(f0[0].code, "chat_changed");
  assert.equal(f0[0].floorFp, "");
  assert.equal(runner.getRecentFailures("CHAT_A").length, 0);
  assert.deepEqual(env.eventsOf("grudge:failure_recorded").at(-1), { chatId: "CHAT_OTHER", msgId: 2 });
  const r1 = await env.hold(runner.runExtract(1, { chatId: "CHAT_A" }));
  assert.equal(r1.result, "noop");
  assert.equal(r1.code, "floor_missing");
  chat[2].swipe_id = 1;
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r2.result, "noop");
  assert.equal(r2.code, "pending");
  chat[2].swipe_id = 0;
  // msgRef 指向已不在聊天里的对象
  const r3 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", msgRef: { detached: true } }));
  assert.equal(r3.code, "floor_missing");
  // 增量为空
  const { runner: r4runner } = makeDeps({ getIncrementalChatContext: async () => ({ text: "   " }) });
  const r4 = await env.hold(r4runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r4.result, "empty_increment");
  assert.equal(rec.requests.length, 0);
  // 每条退出路径都派发 sync_start 与 sync_end(pipeline v7);事件的 chatId 是请求所属的聊天
  const starts = env.eventsOf("grudge:status_sync_start");
  const ends = syncEnds();
  assert.equal(starts.length, 5);
  assert.equal(ends.length, 5);
  assert.ok(ends.every((e) => e.pipeline === "v7"));
  assert.deepEqual(starts.map((e) => e.chatId), ["CHAT_OTHER", "CHAT_A", "CHAT_A", "CHAT_A", "CHAT_A"]);
  assert.deepEqual(ends.map((e) => e.chatId), ["CHAT_OTHER", "CHAT_A", "CHAT_A", "CHAT_A", "CHAT_A"]);
  assert.deepEqual(ends.map((e) => e.result), ["stale", "noop", "noop", "noop", "empty_increment"]);
});

test("msgRef 重新定位:删了前面的楼后按消息对象找到目标", async () => {
  const { runner } = makeDeps();
  const target = chat[2];
  chat.splice(1, 1);
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", msgRef: target }));
  assert.equal(r.msgId, 1);
  assert.equal(r.result, "written");
  assert.ok(chat[1].variables[0].grudge_data);
});

test("API 失败:api_failed,错误提示,记失败表;总开关关掉时不抽取", async () => {
  const { runner } = makeDeps();
  replies.push({ fail: true });
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "api_failed");
  assert.ok(rec.toasts.some(([l, m]) => l === "error" && m === "API_FAIL_TEXT"));
  assert.equal(runner.getRecentFailures("CHAT_A")[0].result, "api_failed");
  master = false;
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r2.result, "aborted");
  assert.equal(rec.requests.length, 1);
});

test("取消:signal 已取消时 aborted;请求中取消也是 aborted 且不写", async () => {
  const { runner } = makeDeps({
    throwIfStatusSyncAborted(signal) {
      if (signal?.aborted) {
        const e = new Error("x");
        e.name = "AbortError";
        throw e;
      }
    },
  });
  const ac = new AbortController();
  ac.abort();
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", signal: ac.signal }));
  assert.equal(r.result, "aborted");
  const ac2 = new AbortController();
  replies.push({ text: GOOD, before: () => ac2.abort() });
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", signal: ac2.signal }));
  assert.equal(r2.result, "aborted");
  assert.equal(slotData(2), undefined);
  assert.equal(syncEnds().at(-1).result, "aborted");
});

test("失败表:每聊天最多 5 条、新的在前,按聊天分开", async () => {
  const { runner } = makeDeps();
  for (let i = 0; i < 6; i++) {
    replies.push({ fail: true });
    await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  }
  const f = runner.getRecentFailures("CHAT_A");
  assert.equal(f.length, 5);
  assert.ok(f[0].ts >= f[4].ts);
  assert.ok(f.every((x) => x.floorFp.startsWith("sd:")), "没有快照的楼用 send_date 指纹");
  assert.deepEqual(runner.getRecentFailures("CHAT_OTHER"), []);
  f[0].result = "MUTATED";
  assert.notEqual(runner.getRecentFailures("CHAT_A")[0].result, "MUTATED", "返回副本");
});

test("preview 选项:到第 15 步为止,不写,返回变更与写后数据", async () => {
  const { runner } = makeDeps();
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", preview: true }));
  assert.equal(r.result, "preview");
  assert.equal(slotData(2), undefined);
  assert.equal(r.dataAfter.世界.当前地点, "PLACE_B");
  assert.ok(r.changes.length >= 2);
  assert.equal(syncEnds().at(-1).result, "preview");
});

test("丢弃行汇总:计入类丢弃报 status_partial(带 counts 与 pipeline);锁拦下模型改写记 locked", async () => {
  const { runner } = makeDeps();
  chat[0].variables[0].grudge_data.$meta.locks = { "世界.当前地点": { scope: "field", until_round: null, at_round: 1, at: "AT" } };
  replies.push(block("世界.当前地点 = PLACE_B", "女性角色.CHAR_F1.位置与活动 = ACT_B"));
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  const d = slotData(2);
  assert.equal(d.世界.当前地点, "PLACE_A", "被锁不改");
  assert.ok(d.$meta.dropped.some((x) => x.code === "locked"));
  const p = mergedOf("status_partial");
  assert.equal(p.length, 1);
  assert.equal(p[0][5].pipeline, "v7");
  assert.equal(p[0][5].counts.perm, 1);
  // 视图里被锁的行带〔锁〕
  assert.ok(sysMsg(rec.requests[0]).includes("世界.当前地点 = PLACE_A 〔锁〕"));
});

// ------------------------------------------------------------------ 改名楼重提取(核验遗留 3)

test("改名楼重提取:视图与引擎 working 用同一份改名后底座;按新名、旧名写入都落到同一条目", async () => {
  const { runner } = makeDeps();
  const renamed = v7snap(
    U2,
    {
      世界: { 时间: "0001/01/01 00:00", 当前地点: "PLACE_A" },
      女性角色: { CHAR_F2: { 别称: ["CHAR_F1"], 基本设定: "BASE_F1", 在场追踪: { 状态: "在场" }, 位置与活动: "ACT_A" } },
    },
    {
      round: 2,
      base_uid: U0,
      overlay: {
        "女性角色.CHAR_F1#rename": { v: { to: "CHAR_F2", addAlias: true }, del: false, src: "你", at: "AT", rev: 2 },
        "女性角色.CHAR_F2.基本设定": { v: "BASE_USER", del: false, src: "你", at: "AT", rev: 2 },
      },
    },
  );
  renamed.女性角色.CHAR_F2.基本设定 = "BASE_USER";
  chat[2] = aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: renamed }] });
  replies.push(block("女性角色.CHAR_F2.位置与活动 = ACT_NEW"));
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  assert.equal(r.result, "written");
  const state = sysMsg(rec.requests[0]);
  assert.ok(state.includes("女性角色.CHAR_F2.基本设定 = BASE_USER") === false, "视图基于底座改名,手改由覆盖层在引擎里重放");
  assert.ok(state.includes("女性角色.CHAR_F2.位置与活动 = ACT_A"), "视图里是新名");
  assert.ok(!/女性角色\.CHAR_F1\./.test(state), "视图里没有旧名路径");
  assert.ok(!/女性角色\.CHAR_F2\.别称/.test(state), "别称不进副模型视图");
  let d = slotData(2);
  assert.deepEqual(Object.keys(d.女性角色), ["CHAR_F2"]);
  assert.deepEqual(d.女性角色.CHAR_F2.别称, ["CHAR_F1"], "addAlias 时旧名记在别称里");
  assert.equal(d.女性角色.CHAR_F2.位置与活动, "ACT_NEW");
  assert.equal(d.女性角色.CHAR_F2.基本设定, "BASE_USER", "手改仍在");
  assert.equal(d.$meta.dropped.some((x) => x.code === "overlay_conflict"), false);
  // 模型按旧名写入:经改名改道落到新名条目
  replies.push(block("女性角色.CHAR_F1.身体状态 = BODY_STATE_A"));
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "manual" }));
  d = slotData(2);
  assert.deepEqual(Object.keys(d.女性角色), ["CHAR_F2"]);
  assert.equal(d.女性角色.CHAR_F2.身体状态, "BODY_STATE_A");
});

// ------------------------------------------------------------------ 指令、模块初始化、GC

function withLatestOwn() {
  // 2 楼有 v7 快照,是最新状态楼
  chat[2] = aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(U2, BIZ0(), { round: 2, base_uid: U0 }) }] });
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
}

test("指令预览:输入含指令原文(作为最后一条)、只附目标楼及其前 1 楼剧情;确认提交不再调模型", async () => {
  active = ["近期目标"];
  withLatestOwn();
  const { runner, commit } = makeDeps();
  replies.push(block("世界.媒体焦点 = DIRECTIVE_VAL"));
  const p = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_A" }));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual([rec.plotCalls[0].t, rec.plotCalls[0].b], [2, 0], "getIncrementalChatContext(目标, 目标 − 2)");
  const u = userMsg(rec.requests[0]);
  const ui = u.match(/<user_input>\n([\s\S]*?)\n<\/user_input>/);
  assert.ok(ui, "有 <user_input>");
  assert.ok(ui[1].endsWith("DIRECTIVE_TEXT_A"), "指令原文是最后一条输入");
  assert.ok(ui[1].includes("USER_INPUT_ALPHA"));
  assert.ok(u.lastIndexOf("DIRECTIVE_TEXT_A") > u.indexOf("</user_input>"), "指令原文同时在任务段");
  assert.equal(slotData(2).世界.媒体焦点, undefined, "预览不写");
  assert.equal(p.preview.targetMsgId, 2);
  assert.ok(p.preview.changes.some((c) => c.k === "世界.媒体焦点"));
  assert.equal(p.preview.dataAfter.世界.媒体焦点, "DIRECTIVE_VAL");
  const tok = commit.getPreviewToken(p.token);
  assert.equal(tok.purpose, "directive");
  assert.equal(tok.wasLatest, true);
  assert.ok(tok.pauseReason.startsWith("directive:"));
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(rec.requests.length, 1, "确认不再调模型");
  const d = slotData(2);
  assert.equal(d.世界.媒体焦点, "DIRECTIVE_VAL");
  assert.equal(d.$meta.overlay["世界.媒体焦点"].src, "指令");
  assert.equal(commit.getPreviewToken(p.token), null, "提交后令牌作废");
});

test("指令预览:API 失败返回 api_failed 并恢复倒计时暂停;没有状态楼为 no_status_floor", async () => {
  withLatestOwn();
  const { runner } = makeDeps();
  cd.startCountdown({ msgId: 4, msgRef: null, chatId: "CHAT_A", swipeId: 0, sendDate: null, seconds: 5, onFire: () => {} });
  replies.push({ fail: true });
  const p = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_B" }));
  assert.equal(p.code, "api_failed");
  assert.equal(cd.getCountdownState().paused, false, "恢复");
  cd.cancelCountdown({ silent: true });
  baseChat();
  chat[0].variables[0] = {};
  const p2 = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_B" }));
  assert.equal(p2.code, "no_status_floor");
  const p3 = await env.hold(runner.runDirectivePreview({ text: "  " }));
  assert.equal(p3.code, "invalid_input");
});

test("模块初始化:剧情为目标楼及之前(基准 −1),没有 <user_input>,该模块全量显示;其他根的行记 超出初始化范围", async () => {
  active = ["地点簿"];
  withLatestOwn();
  chat[1].mes = "USER_INPUT_ALPHA PLACE_NEW_A";
  const { runner, commit } = makeDeps();
  replies.push(block("地点簿.PLACE_NEW_A.类型 = 居所", "地点簿.PLACE_NEW_A.描述 = DESC_A", "世界.天气 = WEATHER_X"));
  const p = await env.hold(runner.runModuleInit({ module: "地点簿" }));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual([rec.plotCalls[0].t, rec.plotCalls[0].b], [2, -1]);
  const u = userMsg(rec.requests[0]);
  assert.equal(u.includes("<user_input>"), false);
  assert.ok(u.includes("地点簿"), "任务段为模块初始化包裹");
  assert.ok(p.preview.dropped.some((x) => x.code === "超出初始化范围" && x.policy === true));
  assert.equal(p.preview.dataAfter.世界.天气, undefined);
  assert.equal(p.preview.dataAfter.地点簿.PLACE_NEW_A.描述, "DESC_A");
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.ok, true);
  assert.equal(slotData(2).地点簿.PLACE_NEW_A.类型, "居所");
  const bad = await env.hold(runner.runModuleInit({ module: "近期目标" }));
  assert.equal(bad.code, "invalid_input");
  active = [];
  const off = await env.hold(runner.runModuleInit({ module: "势力簿" }));
  assert.equal(off.code, "module_disabled");
});

test("GC 预览:JSON 守门失败时用变更块兼容解析;令牌带 gcView;置 GC 待写,取消后清除", async () => {
  withLatestOwn();
  const { runner, commit } = makeDeps();
  gcReplies.push({ text: block("世界.媒体焦点 = GC_VAL") });
  const p = await env.hold(runner.runGcPreview({}));
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(rec.gcGen.length, 1);
  assert.equal(rec.gcContext[0].endIdx, 2, "GC 只看到目标楼为止的剧情");
  assert.equal(p.preview.dataAfter.世界.媒体焦点, "GC_VAL");
  assert.ok(p.preview.viewText.includes("GC_VAL"));
  assert.deepEqual(rec.gcPending.at(-1), [true, p.token]);
  const tok = commit.getPreviewToken(p.token);
  assert.equal(tok.purpose, "gc");
  assert.equal(tok.gcView.世界.媒体焦点, "GC_VAL");
  assert.equal(commit.cancelPreviewToken(p.token), true);
  assert.deepEqual(rec.gcPending.at(-1), [false, p.token]);
  // JSON 输出正常走守门与展平
  gcReplies.push({ text: JSON.stringify({ 世界: { 社会事件: "GC_EVENT" } }) });
  const p2 = await env.hold(runner.runGcPreview({}));
  assert.equal(p2.ok, true);
  assert.equal(p2.preview.dataAfter.世界.社会事件, "GC_EVENT");
  commit.cancelPreviewToken(p2.token);
  // 都解析不了:status_gc(stage guard),清 GC 待写
  gcReplies.push({ text: "PROSE_ONLY" });
  const p3 = await env.hold(runner.runGcPreview({}));
  assert.equal(p3.code, "guard_failed");
  assert.equal(incidentsOf("status_gc").at(-1)[3].stage, "guard");
  assert.deepEqual(rec.gcPending.at(-1)[0], false);
  // 请求失败:status_gc(stage request)
  gcReplies.push({ fail: true });
  const p4 = await env.hold(runner.runGcPreview({}));
  assert.equal(p4.code, "api_failed");
  assert.equal(incidentsOf("status_gc").at(-1)[3].stage, "request");
  assert.equal(busy.gcPending.active, false);
});

test("buildPromptPreview 只组装不请求:抽取、指令、模块初始化、GC 各一次", async () => {
  active = ["地点簿"];
  const { runner } = makeDeps();
  const a = await runner.buildPromptPreview({ msgId: 2, kind: "extract" });
  assert.equal(a.messages.length, 2);
  assert.ok(a.staticHash);
  assert.equal(a.segments.length, 6);
  withLatestOwn();
  const b = await runner.buildPromptPreview({ kind: "directive", text: "DIRECTIVE_TEXT_C" });
  assert.ok(userMsg(b.messages).includes("DIRECTIVE_TEXT_C"));
  const c = await runner.buildPromptPreview({ kind: "module_init", module: "地点簿" });
  assert.equal(c.messages.length, 2);
  const g = await runner.buildPromptPreview({ kind: "gc" });
  assert.equal(g.messages.length, 2);
  assert.equal(rec.requests.length, 0);
  assert.equal(rec.gcGen.length, 0);
  assert.equal(rec.gcPending.length, 0, "不置 GC 待写");
  assert.equal(cd.getCountdownState().active, false);
});

test("预览在自己持有的锁内调用闸门:带当前持锁令牌不被拦成 blocked_extracting;armed、倒计时指向目标楼仍拦下", async () => {
  active = ["地点簿"];
  withLatestOwn();
  const { runner, commit } = makeDeps();
  busy.locked = true;
  busy.lockHolder = { token: "LOCK_T1", purpose: "preview", since: Date.now() };
  busy.queued = [{ msgId: 4, kind: "auto", chatId: "CHAT_A" }];
  // 不带令牌:被锁拦下
  assert.equal((await runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_D" })).code, "blocked_extracting");
  assert.equal((await runner.runModuleInit({ module: "地点簿" })).code, "blocked_extracting");
  assert.equal((await runner.runGcPreview({})).code, "blocked_extracting");
  assert.equal(rec.requests.length + rec.gcGen.length, 0);
  // 带当前持锁令牌:放行
  replies.push(block("世界.媒体焦点 = VAL_D"), block("地点簿.PLACE_A.类型 = 居所"));
  gcReplies.push({ text: block("世界.社会事件 = VAL_G") });
  const d = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_D", lockToken: "LOCK_T1" }));
  assert.equal(d.ok, true, JSON.stringify(d));
  commit.cancelPreviewToken(d.token);
  const mi = await env.hold(runner.runModuleInit({ module: "地点簿", lockToken: "LOCK_T1" }));
  assert.equal(mi.ok, true, JSON.stringify(mi));
  commit.cancelPreviewToken(mi.token);
  const g = await env.hold(runner.runGcPreview({ lockToken: "LOCK_T1" }));
  assert.equal(g.ok, true, JSON.stringify(g));
  commit.cancelPreviewToken(g.token);
  // 别的令牌不算持锁者
  assert.equal((await runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_D", lockToken: "LOCK_OTHER" })).code, "blocked_extracting");
  // armed 照查
  busy.armed = { active: true, since: Date.now() };
  assert.equal((await runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_D", lockToken: "LOCK_T1" })).code, "blocked_extracting");
  busy.armed = { active: true, since: Date.now() - 20000 };
  // 硬超时 15 秒后不算
  replies.push(block("世界.媒体焦点 = VAL_E"));
  const d2 = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_E", lockToken: "LOCK_T1" }));
  assert.equal(d2.ok, true);
  commit.cancelPreviewToken(d2.token);
  // 倒计时指向目标楼照查
  cd.startCountdown({ msgId: 2, msgRef: chat[2], chatId: "CHAT_A", swipeId: 0, sendDate: "SD_2", seconds: 5, onFire: () => {} });
  assert.equal((await runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_D", lockToken: "LOCK_T1" })).code, "blocked_countdown");
  assert.equal((await runner.runGcPreview({ lockToken: "LOCK_T1" })).code, "blocked_countdown");
  cd.cancelCountdown({ silent: true });
  // 倒计时指向别的楼:允许,并以令牌原因暂停它,取消令牌后恢复
  cd.startCountdown({ msgId: 4, msgRef: null, chatId: "CHAT_A", swipeId: 0, sendDate: null, seconds: 5, onFire: () => {} });
  replies.push(block("世界.媒体焦点 = VAL_F"));
  const d3 = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_F", lockToken: "LOCK_T1" }));
  assert.equal(d3.ok, true);
  assert.equal(cd.getCountdownState().paused, true);
  assert.ok(cd.getCountdownState().reasons.includes(`directive:${d3.token}`));
  commit.cancelPreviewToken(d3.token);
  assert.equal(cd.getCountdownState().paused, false);
  cd.cancelCountdown({ silent: true });
});

test("近期目标:启用时 <user_input> 出现,放行行才进视图;模块关闭时 <user_input> 不出现", async () => {
  active = ["近期目标"];
  chat[0].variables[0].grudge_data.近期目标 = {
    GOAL_A: { 目标: "GOAL_TEXT_A", 锚词: ["ALPHA"] },
    GOAL_B: { 目标: "GOAL_TEXT_B", 锚词: ["OMEGA"] },
  };
  chat[0].variables[0].grudge_data.$meta.rows = { 近期目标: { GOAL_A: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "你" }, GOAL_B: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "你" } } };
  chat[1].mes = "USER_INPUT ALPHA ONE";
  const { runner } = makeDeps();
  replies.push(GOOD);
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  const s = sysMsg(rec.requests[0]);
  assert.ok(s.includes("近期目标.GOAL_A.目标 = GOAL_TEXT_A"));
  assert.equal(s.includes("GOAL_TEXT_B"), false, "未放行的行对副模型隐藏");
  assert.ok(userMsg(rec.requests[0]).includes("<user_input>\nUSER_INPUT ALPHA ONE\n</user_input>"));
  active = [];
  baseChat();
  replies.push(GOOD);
  await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(userMsg(rec.requests[1]).includes("<user_input>"), false);
});

test("种子消费:本格有 swipe 种子时首次抽取转入楼级 id、锁与 origin,并删除种子", async () => {
  const { runner } = makeDeps();
  chat[2].variables[0].grudge_seed = {
    v: 2,
    pipeline: "v7",
    kind: "swipe",
    floor_uid: U2,
    rev: 0,
    locks: { "世界.当前地点": { scope: "field", until_round: null, at_round: 1, at: "AT" } },
    origin: { from_floor_uid: U2, from_swipe: 1, from_send_date: "SD_X", from_raw_hash: "H_X", from_rev: 1, overlay_count: 1, overlay_copy: { "世界.媒体焦点": { v: "OLD_USER", del: false, src: "你", at: "AT", rev: 1 } }, at: "AT" },
    at: "AT",
  };
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r.result, "written");
  const v = chat[2].variables[0];
  assert.equal(v.grudge_seed, undefined, "种子随这次写入删除");
  assert.equal(v.grudge_data.$meta.floor_uid, U2);
  assert.ok(v.grudge_data.$meta.locks["世界.当前地点"]);
  assert.equal(v.grudge_data.世界.当前地点, "PLACE_A", "种子锁拦下模型改写");
  assert.equal(v.grudge_data.$meta.origin.overlay_count, 1);
  assert.equal(v.grudge_data.$meta.origin.carried, false);
});

test("管线以入队时解析的 options.pipeline 为准:为 v7 时照 v7 执行(卡此刻已切回 v6 也一样);为 v6、或没给且卡不是 v7 时 noop(not_v7)", async () => {
  const { runner } = makeDeps({ resolveStatusPipeline: () => "v6" });
  replies.push(GOOD);
  const r = await env.hold(runner.runExtract(2, { chatId: "CHAT_A", pipeline: "v7" }));
  assert.equal(r.result, "written", JSON.stringify(r));
  assert.equal(chat[2].variables[0].grudge_data.世界.当前地点, "PLACE_B");
  const r2 = await env.hold(runner.runExtract(2, { chatId: "CHAT_A" }));
  assert.equal(r2.result, "noop");
  assert.equal(r2.code, "not_v7");
  const { runner: v7Runner } = makeDeps();
  const r3 = await env.hold(v7Runner.runExtract(2, { chatId: "CHAT_A", pipeline: "v6" }));
  assert.equal(r3.code, "not_v7");
  assert.equal(rec.requests.length, 1, "只有第一次请求了副模型");
});

test("mock 计时器不影响:令牌 10 分钟后过期,提交返回 token_expired", async () => {
  withLatestOwn();
  const { runner, commit } = makeDeps();
  replies.push(block("世界.媒体焦点 = VAL_T"));
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const p = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_T" }));
    assert.equal(p.ok, true);
    mock.timers.tick(10 * 60 * 1000 + 1);
    const c = await env.hold(commit.commitPreviewToken(p.token));
    assert.equal(c.code, "token_expired");
    assert.equal(commit.getPreviewToken(p.token), null);
  } finally {
    mock.timers.reset();
  }
});

// ------------------------------------------------------------------ 对接:视图诊断与解析层注记

test("视图诊断上报 status_exception(kind view,同聊天同一组码合并);指令的解析层注记与超长记录随令牌带到提交", async () => {
  // 世界.社会事件 的值字面是 null:照抄回来会被读成删除,视图不出这一行并记诊断
  chat[2] = aiFloor({
    mes: "BODY_2",
    sendDate: "SD_2",
    vars: [{ grudge_data: v7snap(U2, { ...BIZ0(), 世界: { ...BIZ0().世界, 社会事件: "null" } }, { round: 2, base_uid: U0 }) }],
  });
  chat.push(userFloor({ mes: "USER_INPUT_BETA" }));
  const { runner, commit } = makeDeps();
  // JSON 旧格式:在场追踪 的系统子字段被展平忽略(注记),同时有一个正常改动
  replies.push(
    JSON.stringify({
      世界: { 媒体焦点: "DIRECTIVE_VAL" },
      女性角色: { CHAR_F1: { 在场追踪: { 状态: "在场", 上次在场时间: "0001/01/01 00:00" } } },
    }),
  );
  const p = await env.hold(runner.runDirectivePreview({ text: "DIRECTIVE_TEXT_N" }));
  assert.equal(p.ok, true, JSON.stringify(p));
  const diag = mergedOf("status_exception").filter((a) => a[5]?.kind === "view");
  assert.equal(diag.length, 1);
  assert.ok(diag[0][1].includes("|view|") && diag[0][1].includes("null_literal_hidden"));
  const tok = commit.getPreviewToken(p.token);
  assert.ok(Array.isArray(tok.parseNotes) && tok.parseNotes.some((n) => n.code === "system_sub_ignored"));
  const c = await env.hold(commit.commitPreviewToken(p.token));
  assert.equal(c.ok, true, JSON.stringify(c));
  const notes = slotData(2).$meta.derive_notes ?? [];
  assert.ok(notes.some((n) => n.reason === "系统子字段已忽略"), "展平注记并入提交后的 derive_notes");
});

// ------------------------------------------------------------------ 背景段世界书与【近两轮输出】(10/1)

test("背景段带宿主给的世界书'角色定义前'内容与说明句,按目标楼取;宿主抛错时照常请求、不带这一段", async () => {
  const seen = [];
  const { runner } = makeDeps({
    async getWorldInfoBefore(id) {
      seen.push(id);
      return "WI_BEFORE_TEXT";
    },
  });
  replies.push(GOOD);
  assert.equal((await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "auto" }))).result, "written");
  assert.deepEqual(seen, [2]);
  const sys = sysMsg(rec.requests[0]);
  assert.ok(sys.includes(T.WORLD_INFO_NOTE_V7 + "\nWI_BEFORE_TEXT\n</background_info>"));
  assert.ok(!userMsg(rec.requests[0]).includes("WI_BEFORE_TEXT"));

  baseChat();
  clearLineageCache();
  rec.requests.length = 0;
  const { runner: r2 } = makeDeps({
    async getWorldInfoBefore() {
      throw new Error("WI_FAIL");
    },
  });
  replies.push(GOOD);
  assert.equal((await env.hold(r2.runExtract(2, { chatId: "CHAT_A", kind: "auto" }))).result, "written");
  assert.equal(sysMsg(rec.requests[0]).includes(T.WORLD_INFO_NOTE_V7), false);
});

test("写入时 $meta.ops_text 存本次变更块的块内内容;只经面板改过、没有这份输出的楼不出现在【近两轮输出】里", async () => {
  const { runner } = makeDeps();
  replies.push("PREFACE_TEXT\n" + GOOD + "\nTAIL_TEXT");
  assert.equal((await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "auto" }))).result, "written");
  assert.equal(slotData(2).$meta.ops_text, "世界.当前地点 = PLACE_B\n女性角色.CHAR_F1.位置与活动 = ACT_B");
  // 0 楼的快照没有 ops_text:第 2 楼的请求里没有【近两轮输出】
  assert.equal(sysMsg(rec.requests[0]).includes(T.HISTORY_NOTE_V7), false);
});

test("【近两轮输出】:取目标楼之前最近两轮存有输出的可信 v7 楼,按先后排列,接在【系统计算】之后;更早的与没存输出的不出现", async () => {
  const UA = "f000000000a01";
  const UB = "f000000000a02";
  const UC = "f000000000a03";
  const UD = "f000000000a04";
  env.resetChat([
    aiFloor({ mes: "BODY_0", sendDate: "SD_0", vars: [{ grudge_data: v7snap(UA, BIZ0(), { round: 1, ops_text: "OPS_R1" }) }] }),
    userFloor({ mes: "U_1" }),
    aiFloor({ mes: "BODY_2", sendDate: "SD_2", vars: [{ grudge_data: v7snap(UB, BIZ0(), { round: 2, base_uid: UA, ops_text: "OPS_R2" }) }] }),
    userFloor({ mes: "U_3" }),
    aiFloor({ mes: "BODY_4", sendDate: "SD_4", vars: [{ grudge_data: v7snap(UC, BIZ0(), { round: 3, base_uid: UB }) }] }),
    userFloor({ mes: "U_5" }),
    aiFloor({ mes: "BODY_6", sendDate: "SD_6", vars: [{ grudge_data: v7snap(UD, BIZ0(), { round: 4, base_uid: UC, ops_text: "OPS_R4" }) }] }),
    userFloor({ mes: "U_7" }),
    aiFloor({ mes: "BODY_8", sendDate: "SD_8" }),
  ]);
  env.ctx.chatId = "CHAT_A";
  clearLineageCache();
  const { runner } = makeDeps();
  replies.push(GOOD);
  assert.equal((await env.hold(runner.runExtract(8, { chatId: "CHAT_A", kind: "auto" }))).result, "written");
  const sys = sysMsg(rec.requests[0]);
  const iNote = sys.indexOf(T.HISTORY_NOTE_V7);
  const i2 = sys.indexOf(T.historyRoundLabel(2) + "\nOPS_R2");
  const i4 = sys.indexOf(T.historyRoundLabel(4) + "\nOPS_R4");
  assert.ok(iNote > sys.indexOf("【系统计算】"), "接在【系统计算】之后");
  assert.ok(i2 > iNote && i4 > i2, "按先后排列");
  assert.equal(sys.includes("OPS_R1"), false, "只取最近两轮");
  assert.equal(sys.includes(T.historyRoundLabel(3)), false, "没存输出的楼跳过");
  assert.equal(userMsg(rec.requests[0]).includes("OPS_R"), false);
});

test("$meta.ops_text 只留被采用的行:解析或路径层被拒的行不存,概览行保留,顺序不变;JSON 兼容路的输出不存", async () => {
  briefOn = true;
  const { runner } = makeDeps();
  replies.push(block("世界.当前地点 = PLACE_B", "【角色档案】CHAR_F1 = SHEET_X", "没有运算符的行", "女性角色.CHAR_F1.位置与活动 = ACT_B", "概览 = BRIEF_A"));
  assert.equal((await env.hold(runner.runExtract(2, { chatId: "CHAT_A", kind: "auto" }))).result, "written");
  assert.equal(slotData(2).$meta.ops_text, "世界.当前地点 = PLACE_B\n女性角色.CHAR_F1.位置与活动 = ACT_B\n概览 = BRIEF_A");

  baseChat();
  clearLineageCache();
  briefOn = false;
  const { runner: r2 } = makeDeps();
  replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_J" } }));
  const res = await env.hold(r2.runExtract(2, { chatId: "CHAT_A", kind: "auto" }));
  assert.equal(res.result, "written");
  assert.equal(slotData(2).世界.当前地点, "PLACE_J");
  assert.equal(slotData(2).$meta.ops_text, "");
});
