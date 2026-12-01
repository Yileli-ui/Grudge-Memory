// gen_lifecycle 单测(设计 D10 一 17):主槽与旁路槽、槽匹配规则、失效、目标范围、闸门口径、regenCapture。
// 运行:在扩展目录下 node --test tests/gen_lifecycle.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  SIDE_GEN_MAX_MS,
  MAIN_GEN_MAX_MS,
  recordGenerationStart,
  recordAfterCommands,
  recordGenerationEnd,
  recordGenerationStop,
  clearOnChatChange,
  getGenerationCtx,
  getSideCtx,
  getGoalGateCtx,
  isFloorGenerating,
  isMainGenerationActive,
  isSideGenerationActive,
  mainHasOutput,
  readRegenCapture,
  _resetGenLifecycleForTests,
} from "../scripts/gen_lifecycle.js";

const events = [];
globalThis.dispatchEvent = (e) => {
  if (e?.type === "grudge:gen_lifecycle") events.push(e.detail);
  return true;
};

const GEN = { bodyGenerating: () => true, streamingActive: () => false };
const IDLE = { bodyGenerating: () => false, streamingActive: () => false };
const STREAM = { bodyGenerating: () => false, streamingActive: () => true };

const ai = (mes = "BODY_A", extra = {}) => ({
  is_user: false,
  mes,
  swipes: [mes],
  swipe_id: 0,
  send_date: "SD_A",
  swipe_info: [{ send_date: "SD_A" }],
  variables: [{}],
  ...extra,
});
const user = (mes = "BODY_U") => ({ is_user: true, mes, variables: [{}] });

function baseChat() {
  return [ai("BODY_0"), user("BODY_1"), ai("BODY_2")];
}

beforeEach(() => {
  _resetGenLifecycleForTests();
  events.length = 0;
});

test("dry 生成只返回不记录", () => {
  const chat = baseChat();
  const r = recordGenerationStart("normal", {}, true, chat, "CHAT_A", { now: 1000 });
  assert.equal(r.recorded, false);
  assert.equal(getGenerationCtx(), null);
  assert.equal(getSideCtx(), null);
  assert.equal(recordAfterCommands("normal", {}, true), false);
  assert.equal(events.length, 0);
});

test("旁路生成不覆盖主槽;主槽结束时斩杀读到的是主槽类型", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 1000 });
  recordAfterCommands("normal", {}, false);
  const s = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 1500 });
  assert.equal(s.slot, "side");
  assert.equal(getGenerationCtx().type, "normal");
  assert.equal(getSideCtx().type, "quiet");
  // 主生成产出新楼
  chat.push(user("BODY_3"), ai("BODY_4"));
  const end = recordGenerationEnd({ chat, now: 5000 });
  assert.equal(end.slot, "main");
  assert.equal(end.ctx.type, "normal");
  assert.equal(end.unknown, false);
  assert.deepEqual(end.sideClosed, [s.ctx.seq]);
  assert.equal(getGenerationCtx().phase, "ended");
  assert.equal(getSideCtx().phase, "ended");
  assert.equal(getSideCtx().endedBy, "main");
});

test("主生成已有产出时结束主槽:normal、regenerate、swipe、continue 各一例", () => {
  // normal:末条下标不小于 targetFrom 且不是用户楼
  let chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  chat.push(user("BODY_3"));
  assert.equal(mainHasOutput(getGenerationCtx(), chat), false, "只有用户楼时不算产出");
  chat.push(ai("BODY_4"));
  assert.equal(recordGenerationEnd({ chat, now: 20 }).slot, "main");

  // regenerate:被删并重生成的位置
  _resetGenLifecycleForTests();
  chat = baseChat();
  recordGenerationStart("regenerate", {}, false, chat, "CHAT_A", { now: 0 });
  const rc = getGenerationCtx();
  assert.equal(rc.targetIdx, 2);
  assert.equal(rc.targetFrom, 2);
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  chat.pop(); // 酒馆在事件之后删旧楼
  assert.equal(mainHasOutput(rc, chat), false);
  chat.push(ai("BODY_2B"));
  assert.equal(recordGenerationEnd({ chat, now: 20 }).slot, "main");

  // swipe:末条 swipes 数量大于 originSwipeId + 1
  _resetGenLifecycleForTests();
  chat = baseChat();
  chat[2].swipes = ["BODY_2", "BODY_2S"];
  chat[2].swipe_info = [{ send_date: "SD_A" }, { send_date: "SD_B" }];
  chat[2].swipe_id = 1;
  chat[2].send_date = "SD_B";
  recordGenerationStart("swipe", {}, false, chat, "CHAT_A", { now: 0 });
  const sc = getGenerationCtx();
  assert.equal(sc.originSwipeId, 1);
  assert.equal(sc.originSwipeSendDate, "SD_B");
  assert.equal(sc.targetIdx, 2);
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  chat[2].swipe_id = 2; // 右划窗口:新格还没开
  assert.equal(mainHasOutput(sc, chat), false);
  chat[2].swipes.push("BODY_2T");
  assert.equal(recordGenerationEnd({ chat, now: 20 }).slot, "main");

  // continue:末条正文哈希变化
  _resetGenLifecycleForTests();
  chat = baseChat();
  recordGenerationStart("continue", {}, false, chat, "CHAT_A", { now: 0 });
  const cc = getGenerationCtx();
  assert.equal(cc.targetIdx, 2);
  assert.ok(cc.bodyHashAtStart);
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  assert.equal(mainHasOutput(cc, chat), false);
  chat[2].mes += "BODY_MORE";
  assert.equal(recordGenerationEnd({ chat, now: 20 }).slot, "main");
});

test("主生成组装期间结束的 quiet 记给旁路槽,主槽保持 started;主生成真正结束仍记给主槽", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands("normal", {}, false);
  const q = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 100 });
  chat.push(user("BODY_3")); // 用户楼已进聊天,AI 楼还没来
  const e1 = recordGenerationEnd({ chat, now: 800 });
  assert.equal(e1.slot, "side");
  assert.equal(e1.ctx.seq, q.ctx.seq);
  assert.deepEqual(e1.sideClosed, []);
  assert.equal(getSideCtx().endedBy, "event");
  assert.equal(getGenerationCtx().phase, "started");
  assert.equal(getGoalGateCtx("CHAT_A", 900)?.type, "normal", "主槽仍在,闸门口径不变");
  chat.push(ai("BODY_4"));
  const e2 = recordGenerationEnd({ chat, now: 5000 });
  assert.equal(e2.slot, "main");
  assert.equal(e2.ctx.type, "normal");
  assert.equal(getGenerationCtx().phase, "ended");
});

test("regenerate:酒馆删旧楼之前结束的 quiet 记给旁路;删旧楼、新楼落地后的结束仍记给主槽", () => {
  // 酒馆在 GENERATION_STARTED 之后还要等 AFTER_COMMANDS 与 pingServer 才删旧楼,这段时间末条仍是旧楼
  const chat = baseChat();
  recordGenerationStart("regenerate", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  const q = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  assert.equal(mainHasOutput(getGenerationCtx(), chat), false, "末条还是开始时的旧楼");
  const e1 = recordGenerationEnd({ chat, now: 20 });
  assert.equal(e1.slot, "side");
  assert.equal(e1.ctx.seq, q.ctx.seq);
  assert.equal(getGenerationCtx().phase, "started", "主槽没被提前结束");
  chat.pop();
  chat.push(ai("BODY_2N"));
  const e2 = recordGenerationEnd({ chat, now: 5000 });
  assert.equal(e2.slot, "main");
  assert.equal(e2.unknown, false);
  assert.equal(e2.ctx.type, "regenerate");
});

test("旁路认领上限:主生成期间开始、那次主生成仍在进行的不受 60 秒限;主生成结束后才开始或主槽已失效的按 60 秒", () => {
  // 主生成仍在进行:旁路开始超过 60 秒也可认领(主生成可以很长)
  let chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  const q = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 1000 });
  assert.equal(q.ctx.duringMainSeq, getGenerationCtx().seq);
  const e1 = recordGenerationEnd({ chat, now: 1000 + SIDE_GEN_MAX_MS + 5000 });
  assert.equal(e1.slot, "side");
  assert.equal(getGenerationCtx().phase, "started");

  // 主生成结束之后才开始、从没发结束事件的旁路:一小时后的无主结束事件按 unknown
  _resetGenLifecycleForTests();
  chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  chat.push(user("BODY_3"), ai("BODY_4"));
  assert.equal(recordGenerationEnd({ chat, now: 1000 }).slot, "main");
  const late = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 2000 });
  assert.equal(late.ctx.duringMainSeq, null);
  assert.equal(recordGenerationEnd({ chat, now: 2000 + SIDE_GEN_MAX_MS }).slot, "side", "60 秒内仍可认领");
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 3000 });
  const e2 = recordGenerationEnd({ chat, now: 3000 + 3600 * 1000 });
  assert.equal(e2.slot, "main");
  assert.equal(e2.unknown, true);

  // 主生成期间开始,但那次主生成已失效(10 分钟):同样按 60 秒
  _resetGenLifecycleForTests();
  chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 1000 });
  const e3 = recordGenerationEnd({ chat, now: MAIN_GEN_MAX_MS + 2000 });
  assert.equal(e3.slot, "main");
  assert.equal(e3.unknown, true);
});

test("unknown 结束只在主槽确实由 started 变为 ended 时派发事件", () => {
  const chat = baseChat();
  // 主槽已失效但仍为 started:结束它并派发一次(带 unknown)
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  events.length = 0;
  const e1 = recordGenerationEnd({ chat, now: 5000 });
  assert.equal(e1.unknown, true);
  assert.deepEqual(
    events.map((d) => [d.phase, d.slot, d.unknown ?? null]),
    [["ended", "main", true]],
  );
  // 主槽早已 ended:不派发
  events.length = 0;
  assert.equal(recordGenerationEnd({ chat, now: 6000 }).unknown, true);
  assert.deepEqual(events, []);
  // 主槽 stopped:不派发,phase 仍为 stopped
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 7000 });
  recordAfterCommands();
  recordGenerationStop({ now: 7100 });
  events.length = 0;
  assert.equal(recordGenerationEnd({ chat, now: 7200 }).unknown, true);
  assert.deepEqual(events, []);
  assert.equal(getGenerationCtx().phase, "stopped");
  // 没有主槽:不派发
  _resetGenLifecycleForTests();
  events.length = 0;
  assert.equal(recordGenerationEnd({ chat, now: 0 }).ctx, null);
  assert.deepEqual(events, []);
});

test("主生成开始之前就已开始的旁路不随主槽结束", () => {
  const chat = baseChat();
  const q = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 0 });
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 1000 });
  recordAfterCommands();
  chat.push(user("BODY_3"), ai("BODY_4"));
  const end = recordGenerationEnd({ chat, now: 3000 });
  assert.equal(end.slot, "main");
  assert.deepEqual(end.sideClosed, []);
  assert.equal(getSideCtx().seq, q.ctx.seq);
  assert.equal(getSideCtx().phase, "started");
  assert.deepEqual(isSideGenerationActive(3000), { seq: q.ctx.seq, type: "quiet", ts: 0 });
  // 它自己的结束事件稍后到达:主槽已结束,旁路可认领
  const e2 = recordGenerationEnd({ chat, now: 20000 });
  assert.equal(e2.slot, "side");
  assert.equal(e2.unknown, false);
});

test("recordGenerationStop 作用于主槽时一并结束期间开始的旁路", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  const q = recordGenerationStart("impersonate", {}, false, chat, "CHAT_A", { now: 50 });
  const st = recordGenerationStop({ now: 100 });
  assert.equal(st.slot, "main");
  assert.deepEqual(st.sideClosed, [q.ctx.seq]);
  assert.equal(getGenerationCtx().phase, "stopped");
  assert.equal(getGenerationCtx().stoppedAt, 100);
  assert.equal(getSideCtx().phase, "stopped");
  assert.equal(getSideCtx().endedBy, "main");
  // 停止之后的结束事件:两个槽都不是 started,按主槽 unknown 返回,主槽仍为 stopped 供复查
  const end = recordGenerationEnd({ chat, now: 150 });
  assert.equal(end.slot, "main");
  assert.equal(end.unknown, true);
  assert.equal(getGenerationCtx().phase, "stopped");
});

test("只有旁路在生成时停止作用于旁路;停止晚于结束到达时主槽补记 stopped", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  chat.push(user("BODY_3"), ai("BODY_4"));
  recordGenerationEnd({ chat, now: 1000 });
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 2000 });
  const st = recordGenerationStop({ now: 2100 });
  assert.equal(st.slot, "side");
  assert.equal(getSideCtx().phase, "stopped");
  assert.equal(getGenerationCtx().phase, "ended");
  const late = recordGenerationStop({ now: 2200 });
  assert.equal(late.slot, "main");
  assert.equal(getGenerationCtx().phase, "stopped");
});

test("新的旁路开始时旧的仍为 started 的记为 superseded", () => {
  const chat = baseChat();
  const a = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 0 });
  events.length = 0;
  const b = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 500 });
  assert.equal(b.superseded, a.ctx.seq);
  assert.equal(a.ctx.phase, "ended");
  assert.equal(a.ctx.endedBy, "superseded");
  assert.equal(getSideCtx().seq, b.ctx.seq);
  assert.ok(b.ctx.seq > a.ctx.seq);
  assert.deepEqual(
    events.map((d) => [d.phase, d.slot, d.by ?? null]),
    [
      ["ended", "side", "superseded"],
      ["started", "side", null],
    ],
  );
});

test("isSideGenerationActive 在旁路开始超过 60 秒后返回 null", () => {
  const chat = baseChat();
  const q = recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 1000 });
  assert.deepEqual(isSideGenerationActive(1000 + SIDE_GEN_MAX_MS), { seq: q.ctx.seq, type: "quiet", ts: 1000 });
  assert.equal(isSideGenerationActive(1000 + SIDE_GEN_MAX_MS + 1), null);
  // 超过 60 秒、主槽也不在:不可认领,结束事件按主槽 unknown 处理
  const end = recordGenerationEnd({ chat, now: 1000 + SIDE_GEN_MAX_MS + 5000 });
  assert.equal(end.slot, "main");
  assert.equal(end.unknown, true);
  assert.equal(end.ctx, null);
});

test("两个槽都不是 started 时的结束事件按主槽 unknown 返回", () => {
  const chat = baseChat();
  const end = recordGenerationEnd({ chat, now: 0 });
  assert.equal(end.slot, "main");
  assert.equal(end.unknown, true);
  assert.equal(end.ctx, null);
  assert.deepEqual(end.sideClosed, []);
});

test("斜杠命令中止(没有 after_commands)3 秒后主槽失效", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  assert.equal(isMainGenerationActive(2999, IDLE), true, "3 秒内视为生成中");
  assert.equal(isMainGenerationActive(3001, GEN), false);
  assert.equal(getGoalGateCtx("CHAT_A", 3001), null);
  assert.equal(isFloorGenerating(3, 3001, GEN), false);
  const end = recordGenerationEnd({ chat, now: 3500 });
  assert.equal(end.unknown, true, "失效的主槽按 unknown 处理");
  assert.equal(end.ctx.type, "normal");
  assert.equal(getGenerationCtx().phase, "ended");
});

test("after_commands 之后:10 分钟过期;dataset 或流式任一为真才算生成中", () => {
  const chat = baseChat();
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  assert.equal(recordAfterCommands("quiet", {}, false), false, "旁路的 after_commands 不置主槽");
  assert.equal(getGenerationCtx().afterCommands, false);
  assert.equal(recordAfterCommands("normal", {}, false), true);
  assert.equal(isMainGenerationActive(60000, GEN), true);
  assert.equal(isMainGenerationActive(60000, STREAM), true);
  assert.equal(isMainGenerationActive(60000, IDLE), false);
  assert.equal(isMainGenerationActive(10 * 60 * 1000 + 1, GEN), false);
  assert.equal(getGoalGateCtx("CHAT_A", 10 * 60 * 1000 + 1), null);
});

test("isFloorGenerating 的目标范围:normal、regenerate、swipe、continue", () => {
  let chat = baseChat(); // 长度 3
  recordGenerationStart("normal", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.equal(isFloorGenerating(2, 10, GEN), false);
  assert.equal(isFloorGenerating(3, 10, GEN), true);
  assert.equal(isFloorGenerating(4, 10, GEN), true);
  assert.equal(isFloorGenerating(4, 10, IDLE), false);

  _resetGenLifecycleForTests();
  recordGenerationStart("regenerate", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.equal(isFloorGenerating(1, 10, GEN), false);
  assert.equal(isFloorGenerating(2, 10, GEN), true);
  assert.equal(isFloorGenerating(3, 10, GEN), true);

  _resetGenLifecycleForTests();
  chat = [ai("BODY_0"), user("BODY_1")]; // 末条是用户楼:regenerate 的新楼接在末尾
  recordGenerationStart("regenerate", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.equal(getGenerationCtx().targetIdx, 2);
  assert.equal(isFloorGenerating(1, 10, GEN), false);

  for (const type of ["swipe", "continue"]) {
    _resetGenLifecycleForTests();
    chat = baseChat();
    recordGenerationStart(type, {}, false, chat, "CHAT_A", { now: 0 });
    recordAfterCommands();
    assert.equal(isFloorGenerating(2, 10, GEN), true, type);
    assert.equal(isFloorGenerating("2", 10, GEN), true, `${type} 数字串`);
    assert.equal(isFloorGenerating(1, 10, GEN), false, type);
    assert.equal(isFloorGenerating(3, 10, GEN), false, type);
  }
});

test("isFloorGenerating 的空楼号一律为假:Number(null) 为 0,不能与空聊天的 targetFrom 或 targetIdx 0 相等", () => {
  // 空聊天的 normal:targetFrom 为 0
  recordGenerationStart("normal", {}, false, [], "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.equal(getGenerationCtx().targetFrom, 0);
  for (const bad of [null, undefined, "", " ", false, -1, 0.5]) {
    assert.equal(isFloorGenerating(bad, 10, GEN), false, String(bad));
  }
  assert.equal(isFloorGenerating(0, 10, GEN), true);
  assert.equal(isFloorGenerating("0", 10, GEN), true);
  // 只有开场白一楼时的 regenerate:targetIdx 为 0
  _resetGenLifecycleForTests();
  recordGenerationStart("regenerate", {}, false, [ai("BODY_0")], "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.equal(getGenerationCtx().targetIdx, 0);
  assert.equal(isFloorGenerating(null, 10, GEN), false);
  assert.equal(isFloorGenerating(0, 10, GEN), true);
});

test("ended 与 stopped 之后 getGoalGateCtx 为空;不同聊天与 120 秒外也为空", () => {
  const chat = baseChat();
  recordGenerationStart("swipe", {}, false, chat, "CHAT_A", { now: 0 });
  recordAfterCommands();
  assert.deepEqual(getGoalGateCtx("CHAT_A", 1000), { type: "swipe" });
  assert.equal(getGoalGateCtx("CHAT_B", 1000), null);
  assert.equal(getGoalGateCtx("CHAT_A", 120001), null);
  chat[2].swipes.push("BODY_2T");
  recordGenerationEnd({ chat, now: 2000 });
  assert.equal(getGoalGateCtx("CHAT_A", 2001), null);

  recordGenerationStart("continue", {}, false, chat, "CHAT_A", { now: 3000 });
  recordAfterCommands();
  assert.deepEqual(getGoalGateCtx("CHAT_A", 3001), { type: "continue" });
  recordGenerationStop({ now: 3500 });
  assert.equal(getGoalGateCtx("CHAT_A", 3501), null);
});

test("旁路生成不影响闸门口径:主槽空时 quiet 进行中 getGoalGateCtx 为空", () => {
  const chat = baseChat();
  recordGenerationStart("quiet", { quiet_prompt: "PROMPT_Q" }, false, chat, "CHAT_A", { now: 0 });
  assert.equal(getGoalGateCtx("CHAT_A", 10), null);
  assert.equal(isMainGenerationActive(10, GEN), false);
});

test("regenCapture:v7 卡由调用方传入抓取函数;readRegenCapture 读出旧楼锁、覆盖层副本与身份", () => {
  const chat = baseChat();
  const meta = {
    floor_uid: "fUID_A",
    rev: 3,
    locks: { "PATH_A": { scope: "field", until_round: null, at_round: 1, at: "AT_0" } },
    overlay: { "PATH_B": { v: "VAL_B", del: false, src: "你", at: "AT_1", rev: 2 } },
  };
  chat[2].variables = [{ grudge_data: { ROOT_A: { FIELD_A: "VAL_A" }, $meta: meta } }];
  let seen = null;
  recordGenerationStart("regenerate", {}, false, chat, "CHAT_A", {
    now: 0,
    captureRegen: (c, idx) => {
      seen = idx;
      return readRegenCapture(c, idx, { now: 0 });
    },
  });
  const cap = getGenerationCtx().regenCapture;
  assert.equal(seen, 2);
  assert.equal(cap.floor_uid, "fUID_A");
  assert.equal(cap.rev, 3);
  assert.equal(cap.send_date, "SD_A");
  assert.ok(cap.raw_hash);
  assert.deepEqual(cap.locks, meta.locks);
  assert.deepEqual(cap.overlay_copy, meta.overlay);
  assert.equal(cap.overlay_count, 1);
  // 删除标记的 "#add:" 条目不计入可带入的手改
  const withMark = { ...meta.overlay, "ROOT_A.LIST_A#add:TOK_A": { v: null, del: true, src: "你", at: "AT", rev: 1 } };
  chat[2].variables[0].grudge_data.$meta.overlay = withMark;
  assert.equal(readRegenCapture(chat, 2, { now: 0 }).overlay_count, 1);
  chat[2].variables[0].grudge_data.$meta.overlay = meta.overlay;
  assert.notEqual(cap.overlay_copy, meta.overlay, "覆盖层是副本");
  // 旧楼随后被删,抓取结果不受影响
  chat.pop();
  assert.equal(getGenerationCtx().regenCapture.floor_uid, "fUID_A");

  // 判定为克隆的槽:uid 与覆盖层不属于本楼
  const c2 = baseChat();
  c2[2].variables = [{ grudge_data: { ROOT_A: {}, $meta: meta } }];
  const cap2 = readRegenCapture(c2, 2, { classify: () => ({ kind: "clone", trustedV7: false }) });
  assert.equal(cap2.floor_uid, null);
  assert.deepEqual(cap2.overlay_copy, {});
  assert.deepEqual(cap2.locks, {});
  // 没传抓取函数(v6 卡)时不抓
  _resetGenLifecycleForTests();
  recordGenerationStart("regenerate", {}, false, baseChat(), "CHAT_A", { now: 0 });
  assert.equal(getGenerationCtx().regenCapture, null);
});

test("phase 与事件:started、after_commands、ended(旁路带 by)、cleared", () => {
  const chat = baseChat();
  recordGenerationStart(undefined, { automatic_trigger: true }, false, chat, "CHAT_A", { now: 0 });
  assert.equal(getGenerationCtx().type, "normal", "缺省类型按 normal");
  assert.equal(getGenerationCtx().automatic, true);
  recordAfterCommands();
  recordGenerationStart("quiet", {}, false, chat, "CHAT_A", { now: 10 });
  chat.push(ai("BODY_3"));
  recordGenerationEnd({ chat, now: 20 });
  const r = clearOnChatChange();
  assert.equal(r.sideSeq, null, "旁路已随主槽结束");
  assert.equal(getGenerationCtx(), null);
  assert.equal(getSideCtx(), null);
  assert.deepEqual(
    events.map((d) => [d.phase, d.slot, d.by ?? null]),
    [
      ["started", "main", null],
      ["after_commands", "main", null],
      ["started", "side", null],
      ["ended", "side", "main"],
      ["ended", "main", null],
      ["cleared", "main", null],
      ["cleared", "side", null],
    ],
  );
  const started = events[0];
  assert.equal(started.chatId, "CHAT_A");
  assert.equal(started.targetFrom, 3);
  assert.equal(started.type, "normal");
});

test("切聊天时仍在进行的旁路序号随清空返回", () => {
  const chat = baseChat();
  const q = recordGenerationStart("impersonate", {}, false, chat, "CHAT_A", { now: 0 });
  assert.deepEqual(clearOnChatChange(), { sideSeq: q.ctx.seq });
  assert.equal(isSideGenerationActive(10), null);
});

// v6 也要静态加载的新文件(D0 一 6 与 D0 三 乙 1:status_logic 静态引用的五个)连同其静态依赖,只能落在 D0 一 6 列出的
// 纯模块与旧文件里:任何一个 v7 编排、引擎或面板文件在求值期出错都不能拖垮 v6(评审 R3-F11)
test("v6 的静态加载面:status_project、lineage、gen_lifecycle、status_countdown、floor_io 的静态依赖闭包不含其余 v7 文件", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const starts = ["scripts/status_project.js", "scripts/v7/lineage.js", "scripts/gen_lifecycle.js", "scripts/status_countdown.js", "scripts/v7/floor_io.js"];
  const allowed = new Set([
    ...starts,
    "scripts/recent_goals.js",
    "scripts/v7/derive.js",
    "scripts/v7/registry.js",
    "scripts/v7/paths.js",
    "scripts/utils.js",
    "scripts/status_roots.js",
    "scripts/status_safety.js",
  ]);
  const isAllowed = (f) => allowed.has(f) || f.startsWith("scripts/v7/modules/");
  const importRe = /^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm;
  const seen = new Set();
  const queue = [...starts];
  const outside = [];
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!isAllowed(f)) outside.push(f);
    const src = fs.readFileSync(path.join(root, f), "utf8");
    for (const m of src.matchAll(importRe)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith(".")) queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), spec)));
    }
  }
  assert.deepEqual(outside, []);
  assert.ok(seen.has("scripts/v7/paths.js") && !seen.has("scripts/v7/meta.js"), "gen_lifecycle 取 carriableOverlayCount 走 paths.js");
});
