// status_countdown 单测(设计 D10 一 18):走秒、暂停叠加与恢复、立即触发、跳过本轮、跨聊天、
// 重复开始、原因随实例清空、各原因上限、持有者先于倒计时登记、旁路生成(核验遗留 1)、
// 按序号恢复、按消息对象重定位(含 WeakRef)、到点前的原格核对与楼号格号同步、切聊天清空持有者、
// 编辑会话各收尾路径(占位,真实覆盖在 U8 的 tests/panel_edit.test.mjs)。
// 运行:在扩展目录下 node --test tests/status_countdown.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  PANEL_EDIT_IDLE_MS,
  TOKEN_PAUSE_MS,
  startCountdown,
  pauseCountdown,
  resumeCountdown,
  touchCountdownReason,
  fireCountdown,
  cancelCountdown,
  relocateCountdown,
  getCountdownState,
  getSkippedAt,
  clearSkippedFloor,
  clearCountdownHolders,
  configureCountdown,
  mountFloatingCountdown,
  reasonLabel,
  _resetCountdownForTests,
} from "../scripts/status_countdown.js";
import {
  SIDE_GEN_MAX_MS,
  recordGenerationStart,
  recordAfterCommands,
  recordGenerationEnd,
  _resetGenLifecycleForTests,
} from "../scripts/gen_lifecycle.js";

// window 事件:记下倒计时事件,并转给一个 EventTarget,悬浮窗视图经 addEventListener 订阅
const events = [];
const winTarget = new EventTarget();
globalThis.dispatchEvent = (e) => {
  if (e?.type === "grudge:status_countdown") events.push(e.detail);
  return winTarget.dispatchEvent(e);
};
globalThis.addEventListener = (type, fn, o) => winTarget.addEventListener(type, fn, o);
globalThis.removeEventListener = (type, fn, o) => winTarget.removeEventListener(type, fn, o);
const phases = () => events.map((d) => d.phase);

const T0 = 1_000_000;
// 自制假时钟:Node 自带的 mock timers 在一次 tick 里先把 Date 拨到终点再跑回调,回调里新排的
// 计时器落在终点之后,同一次 tick 内不会触发;倒计时每秒都在回调里排下一秒,所以这里逐个
// 计时器推进时间(同一时刻按排入先后)。测试结束时恢复原生计时器与 Date.now
function clock(t) {
  let now = T0;
  let seq = 0;
  const queue = new Map();
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const handle = { id: ++seq, unref: () => handle, ref: () => handle };
    queue.set(handle, { at: now + Math.max(0, Number(ms) || 0), seq: handle.id, fn, args });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    queue.delete(handle);
  };
  Date.now = () => now;
  t.after(() => {
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    Date.now = saved.now;
  });
  return (ms) => {
    const end = now + ms;
    for (;;) {
      let pick = null;
      for (const [handle, e] of queue) {
        if (e.at > end) continue;
        if (!pick || e.at < pick.e.at || (e.at === pick.e.at && e.seq < pick.e.seq)) pick = { handle, e };
      }
      if (!pick) break;
      queue.delete(pick.handle);
      now = pick.e.at;
      pick.e.fn(...pick.e.args);
    }
    now = end;
  };
}

const ai = (mes, extra = {}) => ({
  is_user: false,
  mes,
  swipes: [mes],
  swipe_id: 0,
  send_date: "SD_A",
  swipe_info: [{ send_date: "SD_A" }],
  variables: [{}],
  ...extra,
});
const user = (mes) => ({ is_user: true, mes, variables: [{}] });

let chat;
let chatId;
beforeEach(() => {
  _resetCountdownForTests();
  _resetGenLifecycleForTests();
  events.length = 0;
  chat = [ai("BODY_0"), user("BODY_1"), ai("BODY_2")];
  chatId = "CHAT_A";
  configureCountdown({ getChatInfo: () => ({ chatId, chat }) });
});

function startOn(idx, extra = {}) {
  const fired = [];
  const m = chat[idx];
  startCountdown({
    msgId: idx,
    msgRef: m,
    chatId,
    swipeId: m.swipe_id,
    sendDate: m.send_date,
    onFire: (target) => fired.push(target),
    ...extra,
  });
  return fired;
}

test("开始、每秒 tick、5 秒到点触发,触发目标带楼号与消息对象", (t) => {
  const tick = clock(t);
  const fired = startOn(2);
  assert.deepEqual(getCountdownState().active, true);
  assert.equal(getCountdownState().remaining, 5);
  tick(1000);
  assert.equal(getCountdownState().remaining, 4);
  tick(3000);
  assert.equal(fired.length, 0);
  tick(1000);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].msgId, 2);
  assert.equal(fired[0].msgRef, chat[2]);
  assert.equal(fired[0].slot, null);
  assert.equal(fired[0].expectSwipe, null);
  assert.equal(fired[0].byUser, false);
  assert.equal(getCountdownState().active, false);
  assert.deepEqual(phases(), ["start", "tick", "tick", "tick", "tick", "fire"]);
});

test("暂停叠加与恢复:全部恢复才继续,暂停期间不走秒,已走的部分秒保留", (t) => {
  const tick = clock(t);
  const fired = startOn(2);
  tick(1500); // 走过 1 秒 + 半秒
  assert.equal(getCountdownState().remaining, 4);
  assert.equal(pauseCountdown("directive:TOKEN_A"), true);
  pauseCountdown("gc:TOKEN_B");
  assert.equal(getCountdownState().paused, true);
  assert.deepEqual(getCountdownState().reasons, ["directive:TOKEN_A", "gc:TOKEN_B"]);
  tick(60000);
  assert.equal(getCountdownState().remaining, 4, "暂停期间不走秒");
  assert.equal(resumeCountdown("directive:TOKEN_A"), true);
  assert.equal(getCountdownState().paused, true);
  resumeCountdown("gc:TOKEN_B");
  assert.equal(getCountdownState().paused, false);
  tick(500); // 补完暂停前剩下的半秒
  assert.equal(getCountdownState().remaining, 3);
  tick(3000);
  assert.equal(fired.length, 1);
  assert.ok(phases().includes("pause"));
  assert.ok(phases().includes("resume"));
});

test("立即触发:暂停中也照样触发,原因随之清空", (t) => {
  clock(t);
  const fired = startOn(2);
  pauseCountdown("gc:TOKEN_A");
  const r = fireCountdown();
  assert.equal(r.fired, true);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].byUser, true);
  assert.equal(getCountdownState().active, false);
  assert.equal(fireCountdown().fired, false);
});

test("跳过本轮:cancelCountdown byUser 记进跳过记录并派发 byUser 的 cancel", (t) => {
  const tick = clock(t);
  const fired = startOn(2, { floorFp: "FP_A" });
  tick(1000);
  assert.equal(cancelCountdown({ byUser: true }), true);
  tick(10000);
  assert.equal(fired.length, 0);
  assert.equal(getSkippedAt("FP_A"), T0 + 1000);
  const last = events.at(-1);
  assert.equal(last.phase, "cancel");
  assert.equal(last.byUser, true);
  assert.equal(getCountdownState().lastCancel.byUser, true);
  assert.equal(clearSkippedFloor("FP_A"), true);
  assert.equal(getSkippedAt("FP_A"), null);
  assert.equal(cancelCountdown(), false, "没有倒计时时取消返回 false");
});

test("跨聊天:切聊天后到点静默取消,不触发", (t) => {
  const tick = clock(t);
  const fired = startOn(2);
  tick(2000);
  chatId = "CHAT_B";
  tick(3000);
  assert.equal(fired.length, 0);
  const last = events.at(-1);
  assert.equal(last.phase, "cancel");
  assert.equal(last.reason, "chat_changed");
  assert.equal(last.silent, true);
  // chat_id_changed 回调里的静默取消
  chatId = "CHAT_A";
  startOn(2);
  cancelCountdown({ silent: true, reason: "chat_changed" });
  assert.equal(getCountdownState().active, false);
  assert.equal(getCountdownState().lastCancel.reason, "chat_changed");
});

test("重复开始先静默取消旧的,旧的不会再触发", (t) => {
  const tick = clock(t);
  const firedA = startOn(0);
  tick(2000);
  const firedB = startOn(2);
  const cancel = events.find((d) => d.phase === "cancel");
  assert.equal(cancel.reason, "restart");
  assert.equal(cancel.msgId, 0);
  tick(5000);
  assert.equal(firedA.length, 0);
  assert.equal(firedB.length, 1);
  assert.equal(firedB[0].msgId, 2);
});

test("暂停原因挂在实例上:取消后新开的倒计时不带旧原因", (t) => {
  const tick = clock(t);
  startOn(2);
  pauseCountdown("gen_side:99");
  assert.equal(getCountdownState().paused, true);
  cancelCountdown({ silent: true });
  const fired = startOn(2);
  assert.equal(getCountdownState().paused, false);
  assert.deepEqual(getCountdownState().reasons, []);
  tick(5000);
  assert.equal(fired.length, 1);
});

test("各原因到时自动恢复:panel_edit 2 分钟、令牌类 10 分钟;有输入即续期", (t) => {
  const tick = clock(t);
  const fired = startOn(2);
  pauseCountdown("panel_edit:HOST_A:SESSION_A");
  tick(100000);
  assert.equal(touchCountdownReason("panel_edit:HOST_A:SESSION_A"), true, "输入续期");
  const eventsBefore = events.length;
  tick(PANEL_EDIT_IDLE_MS - 1);
  assert.equal(getCountdownState().paused, true, "续期后从最后一次输入重新计 2 分钟");
  assert.equal(events.length, eventsBefore, "续期本身不派发事件");
  tick(1);
  assert.equal(getCountdownState().paused, false);
  assert.equal(events.at(-1).phase, "resume");
  tick(5000);
  assert.equal(fired.length, 1);

  const fired2 = startOn(2);
  pauseCountdown("module_init:TOKEN_M");
  tick(TOKEN_PAUSE_MS - 1);
  assert.equal(getCountdownState().paused, true);
  tick(1);
  assert.equal(getCountdownState().paused, false);
  tick(5000);
  assert.equal(fired2.length, 1);
  // 到期的持有者原因同时注销,下一次倒计时不再被它暂停
  startOn(2);
  assert.equal(getCountdownState().paused, false);
});

test("pauseCountdown 可指定到期时刻(令牌 expiresAt)", (t) => {
  const tick = clock(t);
  startOn(2);
  pauseCountdown("directive:TOKEN_A", { until: T0 + 30000 });
  tick(29999);
  assert.equal(getCountdownState().paused, true);
  tick(1);
  assert.equal(getCountdownState().paused, false);
});

test("启动时已有登记的编辑会话或令牌:倒计时以这些原因暂停开始,注销后才走秒", (t) => {
  const tick = clock(t);
  assert.equal(pauseCountdown("panel_edit:HOST_A:SESSION_A"), false, "没有倒计时时只登记");
  pauseCountdown("directive:TOKEN_A");
  const fired = startOn(2);
  const st = getCountdownState();
  assert.equal(st.paused, true);
  assert.deepEqual(st.reasons.sort(), ["directive:TOKEN_A", "panel_edit:HOST_A:SESSION_A"]);
  assert.deepEqual(phases(), ["start", "pause"]);
  tick(10000);
  assert.equal(fired.length, 0);
  resumeCountdown("panel_edit:HOST_A:SESSION_A");
  resumeCountdown("directive:TOKEN_A");
  tick(5000);
  assert.equal(fired.length, 1);
  // 已注销的持有者不影响之后的倒计时
  startOn(2);
  assert.equal(getCountdownState().paused, false);
});

// 占位:这里只验证"同一原因串先暂停再恢复之后 paused 为假"这条倒计时侧的契约,并没有走到
// panel_edit.closeEditor。D10 一 18 的"closeEditor 每条路径之后 paused 为假"由 U8 的
// tests/panel_edit.test.mjs(D10 一 20)用真实的 status_countdown 模块逐条断言
test("编辑会话的各收尾路径都恢复:之后 paused 为假(倒计时侧契约,closeEditor 覆盖见 U8)", (t) => {
  clock(t);
  const paths = ["commit", "cancel", "outside", "escape", "close_all_popovers", "chat_changed", "destroy_all_hosts", "master_changed", "host_rebuilt"];
  for (const p of paths) {
    startOn(2);
    const reason = `panel_edit:HOST_A:SESSION_${p}`;
    pauseCountdown(reason);
    assert.equal(getCountdownState().paused, true, p);
    resumeCountdown(reason); // closeEditor(session, why) 一律经这里收尾
    assert.equal(getCountdownState().paused, false, p);
    cancelCountdown({ silent: true });
  }
});

test("并行 quiet 从未发结束事件,主槽结束时已一并结束:下一次倒计时不以 gen_side 暂停,5 秒照常触发", (t) => {
  const tick = clock(t);
  for (let round = 0; round < 3; round++) {
    recordGenerationStart("normal", {}, false, chat, chatId);
    recordAfterCommands();
    const q = recordGenerationStart("quiet", {}, false, chat, chatId);
    pauseCountdown(`gen_side:${q.ctx.seq}`); // 旁路开始时没有倒计时:不登记
    tick(2000);
    chat.push(user("BODY_U"), ai("BODY_R"));
    const end = recordGenerationEnd({ chat });
    assert.deepEqual(end.sideClosed, [q.ctx.seq]);
    for (const seq of end.sideClosed) resumeCountdown(`gen_side:${seq}`);
    const fired = startOn(chat.length - 1);
    assert.equal(getCountdownState().paused, false, `第 ${round + 1} 轮`);
    tick(5000);
    assert.equal(fired.length, 1, `第 ${round + 1} 轮 5 秒触发`);
  }
});

test("旁路开始超过 60 秒后启动的倒计时不暂停", (t) => {
  const tick = clock(t);
  recordGenerationStart("quiet", {}, false, chat, chatId);
  tick(SIDE_GEN_MAX_MS + 1);
  const fired = startOn(2);
  assert.equal(getCountdownState().paused, false);
  tick(5000);
  assert.equal(fired.length, 1);
});

test("旁路开始 50 秒后启动的倒计时,在旁路开始满 60 秒时自动恢复", (t) => {
  const tick = clock(t);
  const q = recordGenerationStart("impersonate", {}, false, chat, chatId);
  tick(50000);
  const fired = startOn(2);
  assert.deepEqual(getCountdownState().reasons, [`gen_side:${q.ctx.seq}`]);
  tick(9999);
  assert.equal(getCountdownState().paused, true);
  tick(1);
  assert.equal(getCountdownState().paused, false, "上限从旁路开始时刻起算");
  tick(5000);
  assert.equal(fired.length, 1);
});

test("旁路在倒计时期间开始与结束:暂停后恢复并照常触发", (t) => {
  const tick = clock(t);
  const fired = startOn(2);
  tick(2000);
  const q = recordGenerationStart("quiet", {}, false, chat, chatId);
  pauseCountdown(`gen_side:${q.ctx.seq}`);
  tick(20000);
  assert.equal(fired.length, 0);
  const end = recordGenerationEnd({ chat });
  assert.equal(end.slot, "side");
  resumeCountdown(`gen_side:${end.ctx.seq}`);
  tick(3000);
  assert.equal(fired.length, 1);
});

test('resumeCountdown("gen_side:<n>") 恢复序号不大于 n 的全部 gen_side 原因', (t) => {
  clock(t);
  startOn(2);
  pauseCountdown("gen_side:3");
  pauseCountdown("gen_side:5");
  pauseCountdown("gen_side:8");
  pauseCountdown("gc:TOKEN_A");
  resumeCountdown("gen_side:5");
  assert.deepEqual(getCountdownState().reasons.sort(), ["gc:TOKEN_A", "gen_side:8"]);
  resumeCountdown("gen_side:9");
  assert.deepEqual(getCountdownState().reasons, ["gc:TOKEN_A"]);
  assert.equal(getCountdownState().paused, true);
});

test("relocateCountdown:按消息对象重新定位;找不到时取消并记下原因", (t) => {
  const tick = clock(t);
  const target = chat[2];
  const fired = startOn(2);
  chat.splice(0, 1); // 删掉前面一楼,目标楼号变成 1
  const r = relocateCountdown(chat);
  assert.equal(r.status, "moved");
  assert.equal(r.msgId, 1);
  assert.equal(getCountdownState().msgId, 1);
  assert.equal(events.at(-1).movedFrom, 2);
  tick(5000);
  assert.equal(fired[0].msgId, 1);
  assert.equal(fired[0].msgRef, target);

  startOn(1);
  chat.splice(1, 1);
  const r2 = relocateCountdown(chat);
  assert.equal(r2.status, "cancelled");
  assert.equal(getCountdownState().active, false);
  assert.equal(getCountdownState().lastCancel.reason, "floor_missing");
  assert.equal(relocateCountdown(chat).status, "none");
});

test("到点前核对:楼被删取消;用户切到别的回复时按 send_date 定向原格;原格不在取消", (t) => {
  const tick = clock(t);
  // 楼被删
  const fired = startOn(2);
  chat.pop();
  tick(5000);
  assert.equal(fired.length, 0);
  assert.equal(getCountdownState().lastCancel.reason, "floor_missing");

  // 切到别的回复:原格仍在
  chat.push(ai("BODY_2"));
  const m = chat[2];
  const fired2 = startOn(2);
  m.swipes.push("BODY_2B");
  m.swipe_info.push({ send_date: "SD_B" });
  m.swipe_id = 1;
  m.mes = "BODY_2B";
  m.send_date = "SD_B";
  tick(5000);
  assert.equal(fired2.length, 1);
  assert.equal(fired2[0].slot, 0);
  assert.equal(fired2[0].swipeId, 0, "改道原格时格号就是原格");
  assert.deepEqual(fired2[0].expectSwipe, { swipeId: 0, sendDate: "SD_A" });

  // 原格被删掉
  const fired3 = startOn(2); // 当前格 1(SD_B)
  m.swipes.splice(1, 1);
  m.swipe_info.splice(1, 1);
  m.swipe_id = 0;
  m.mes = "BODY_2";
  m.send_date = "SD_A";
  tick(5000);
  assert.equal(fired3.length, 0);
  assert.equal(getCountdownState().lastCancel.reason, "swipe_gone");
});

test("到点时楼号与格号按实际值同步:前面插了楼、删了前面的格,事件与触发目标都用新值", (t) => {
  const tick = clock(t);
  const target = chat[2];
  const fired = startOn(2);
  // 目标楼前插入一条消息,没有调 relocate
  chat.splice(1, 0, user("BODY_INS"));
  tick(5000);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].msgId, 3);
  assert.equal(fired[0].msgRef, target);
  const fire = events.find((d) => d.phase === "fire");
  assert.equal(fire.msgId, 3, "面板按事件里的楼号收环");

  // 当前格是第 1 格;删掉它前面的第 0 格后 send_date 仍对得上,格号变成 0
  const m = chat[3];
  m.swipes = ["BODY_X", "BODY_Y"];
  m.swipe_info = [{ send_date: "SD_X" }, { send_date: "SD_Y" }];
  m.swipe_id = 1;
  m.mes = "BODY_Y";
  m.send_date = "SD_Y";
  const fired2 = startOn(3);
  assert.equal(getCountdownState().swipeId, 1);
  m.swipes.splice(0, 1);
  m.swipe_info.splice(0, 1);
  m.swipe_id = 0;
  tick(5000);
  assert.equal(fired2.length, 1);
  assert.equal(fired2[0].swipeId, 0, "不能留着旧的 1:那已是越界的挂起格");
  assert.equal(fired2[0].slot, null, "就是当前格,不改道");
  assert.equal(fired2[0].expectSwipe, null);

  // 原格没了而取消时,"已取消"灯落在实际楼号上
  const fired3 = startOn(3);
  chat.splice(0, 1); // 目标楼号变成 2
  m.send_date = "SD_OTHER";
  m.swipe_info[0].send_date = "SD_OTHER";
  tick(5000);
  assert.equal(fired3.length, 0);
  assert.equal(getCountdownState().lastCancel.reason, "swipe_gone");
  assert.equal(getCountdownState().lastCancel.msgId, 2);
  assert.equal(events.at(-1).msgId, 2);
});

test("msgRef 可以是 WeakRef:到点、重定位、状态读取都先解开", (t) => {
  const tick = clock(t);
  const target = chat[2];
  const fired = [];
  startCountdown({
    msgId: 2,
    msgRef: new WeakRef(target),
    chatId,
    swipeId: 0,
    sendDate: "SD_A",
    onFire: (x) => fired.push(x),
  });
  assert.equal(getCountdownState().msgRef, target, "状态里是消息对象本身,面板按身份比对");
  chat.splice(0, 1);
  assert.deepEqual(relocateCountdown(chat), { status: "moved", msgId: 1, from: 2 });
  tick(5000);
  assert.equal(fired.length, 1, "不会被当成楼已删除");
  assert.equal(fired[0].msgId, 1);
  assert.equal(fired[0].msgRef, target);

  // 楼真被删掉:照常按 floor_missing 取消
  startCountdown({ msgId: 1, msgRef: new WeakRef(target), chatId, swipeId: 0, sendDate: "SD_A" });
  chat.splice(1, 1);
  tick(5000);
  assert.equal(getCountdownState().lastCancel.reason, "floor_missing");
});

test("切聊天清空持有者登记:旧聊天漏掉收尾的持有者不让新聊天的倒计时暂停", (t) => {
  const tick = clock(t);
  // 没有倒计时时切聊天也要清
  pauseCountdown("gc:TOKEN_OLD");
  pauseCountdown("panel_edit:HOST_A:SESSION_OLD");
  assert.equal(cancelCountdown({ silent: true, reason: "chat_changed" }), false);
  chatId = "CHAT_B";
  const fired = startOn(2);
  assert.equal(getCountdownState().paused, false);
  tick(5000);
  assert.equal(fired.length, 1);

  // 有倒计时时:取消并清空,新倒计时不带旧持有者
  pauseCountdown("directive:TOKEN_OLD");
  startOn(2);
  assert.equal(getCountdownState().paused, true);
  cancelCountdown({ silent: true, reason: "chat_changed" });
  startOn(2);
  assert.equal(getCountdownState().paused, false);
  cancelCountdown({ silent: true });

  // 其他原因的取消不清持有者;clearCountdownHolders 可直接清
  pauseCountdown("module_init:TOKEN_M");
  cancelCountdown({ silent: true, reason: "restart" });
  startOn(2);
  assert.deepEqual(getCountdownState().reasons, ["module_init:TOKEN_M"]);
  cancelCountdown({ silent: true });
  assert.equal(clearCountdownHolders(), 1);
  startOn(2);
  assert.equal(getCountdownState().paused, false);
});

// 最小假 document:只实现悬浮窗用到的 createElement、getElementById、appendChild、remove、
// querySelector(单个类名)、classList.toggle、事件与 click;没有 innerHTML,拼 HTML 会直接报错
function fakeDoc() {
  const byId = new Map();
  const make = (tag) => {
    let id = "";
    const cls = new Set();
    const el = {
      tagName: tag,
      children: [],
      parent: null,
      style: {},
      textContent: "",
      className: "",
      listeners: {},
      get id() {
        return id;
      },
      set id(v) {
        id = v;
      },
      classList: {
        toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)),
        contains: (c) => cls.has(c) || String(el.className).split(/\s+/).includes(c),
      },
      appendChild(c) {
        c.parent = el;
        el.children.push(c);
        if (c.id) byId.set(c.id, c);
        return c;
      },
      remove() {
        if (el.parent) el.parent.children = el.parent.children.filter((x) => x !== el);
        el.parent = null;
        if (id) byId.delete(id);
      },
      querySelector(sel) {
        const want = sel.slice(1);
        const walk = (n) => {
          for (const c of n.children) {
            if (String(c.className).split(/\s+/).includes(want)) return c;
            const r = walk(c);
            if (r) return r;
          }
          return null;
        };
        return walk(el);
      },
      addEventListener(type, fn) {
        (el.listeners[type] ||= []).push(fn);
      },
      click() {
        for (const fn of el.listeners.click || []) fn();
      },
    };
    return el;
  };
  return {
    body: make("body"),
    head: make("head"),
    createElement: make,
    getElementById: (x) => byId.get(x) ?? null,
  };
}

test("悬浮窗:订阅事件的视图;文字只经 textContent;暂停显示原因;立即更新与跳过本轮按钮;触发与取消后移除", (t) => {
  const tick = clock(t);
  const doc = fakeDoc();
  let show = true;
  const unmount = mountFloatingCountdown({ doc, shouldShow: () => show });
  assert.equal(mountFloatingCountdown({ doc }), unmount, "重复挂载返回同一个卸载函数");
  assert.equal(doc.getElementById("grudge-status-countdown"), null, "没有倒计时时不显示");
  const fired = startOn(2, { floorFp: "FP_A" });
  const panel = doc.getElementById("grudge-status-countdown");
  assert.ok(panel);
  assert.ok(doc.getElementById("grudge-status-countdown-style"));
  const text = () => panel.querySelector(".grudge-countdown-text").textContent;
  const label = () => panel.querySelector(".grudge-countdown-label").textContent;
  assert.equal(text(), "5s");
  assert.equal(label(), "更新状态?");
  tick(1000);
  assert.equal(text(), "4s");
  assert.equal(panel.querySelector(".grudge-timer-bar").style.width, "80%");
  pauseCountdown("panel_edit:HOST_A:SESSION_A");
  assert.ok(panel.classList.contains("grudge-paused"));
  assert.equal(label(), "更新状态?(编辑暂停中)");
  resumeCountdown("panel_edit:HOST_A:SESSION_A");
  assert.equal(panel.classList.contains("grudge-paused"), false);
  const [btnNow, btnSkip] = panel.querySelector(".grudge-btn-group").children;
  assert.equal(btnNow.title, "立即更新");
  assert.equal(btnSkip.title, "跳过本轮");
  btnNow.click();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].byUser, true);
  assert.equal(doc.getElementById("grudge-status-countdown"), null, "触发后移除");

  startOn(2, { floorFp: "FP_B" });
  assert.equal(doc.head.children.length, 1, "重建浮窗不重复插样式");
  doc.getElementById("grudge-status-countdown").querySelector(".grudge-btn-group").children[1].click();
  assert.equal(getCountdownState().active, false);
  assert.equal(getSkippedAt("FP_B"), Date.now(), "跳过本轮记下");
  assert.equal(doc.getElementById("grudge-status-countdown"), null, "取消后移除");

  // 显示位置不含悬浮:不挂;卸载后不再响应
  show = false;
  startOn(2);
  assert.equal(doc.getElementById("grudge-status-countdown"), null);
  cancelCountdown({ silent: true });
  unmount();
  show = true;
  startOn(2);
  tick(1000);
  assert.equal(doc.getElementById("grudge-status-countdown"), null);
});

test("原因文字与悬浮窗:没有 document 时挂载返回空卸载函数", () => {
  assert.equal(reasonLabel("panel_edit:HOST_A:SESSION_A"), "编辑暂停中");
  assert.equal(reasonLabel("gen_side:1"), "后台生成中");
  assert.equal(reasonLabel("directive:TOKEN_A"), "指令预览中");
  assert.equal(reasonLabel("gc:TOKEN_A"), "校准待确认");
  const unmount = mountFloatingCountdown({ doc: undefined });
  assert.equal(typeof unmount, "function");
  unmount();
});
