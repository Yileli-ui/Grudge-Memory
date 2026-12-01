// 可暂停的状态更新倒计时控制器(两条管线共用,设计 D5 七 5、D5 六 1)。
// 同一时刻只有一个倒计时;暂停原因可叠加,全部恢复才继续走秒。原因字符串:
//   panel_edit:<宿主实例 id>:<会话 id> · gen_side:<序号> · directive:<令牌> · gc:<令牌> · module_init:<令牌>
// 编辑会话与三类令牌是"持有者":没有倒计时时调用 pauseCountdown 也会登记下来,之后开出的
// 倒计时一启动就以这些原因暂停(D5 七 5"启动时已有……就以暂停开始"靠的就是这份登记)。
// 接线约定(交给 U5b runner/commit 与 U8 panel_edit):令牌或编辑会话一创建就无条件
// pauseCountdown(原因, {until: 到期时刻}),不论此刻有没有倒计时、倒计时指向哪一楼;作废、
// 提交、取消或收尾时 resumeCountdown(原因)。只在"有倒计时指向别的楼"时才暂停,会让预览
// 期间新开的倒计时照常走秒。gen_side 不登记,启动时只看 gen_lifecycle.isSideGenerationActive
// (未结束且开始不超过 60 秒的旁路)。切聊天时登记一并清空(cancelCountdown 的 chat_changed、
// clearCountdownHolders)。每个原因都有上限时长,到时自动恢复,防止漏注销把倒计时永久卡住。
// 楼引用 msgRef 可以是消息对象或它的 WeakRef(D0 七 一 5),读取时一律先解开。
// 事件一律 window.dispatchEvent(grudge:status_countdown);DOM 只在 mountFloatingCountdown 里碰。
// 无顶层副作用;读聊天经 configureCountdown 注入(缺省读 SillyTavern.getContext())。
import { isSideGenerationActive, getSideCtx, SIDE_GEN_MAX_MS } from "./gen_lifecycle.js";

export const DEFAULT_COUNTDOWN_SECONDS = 5;
// 编辑会话 2 分钟无操作自动恢复(编辑框有输入即续期,见 touchCountdownReason)
export const PANEL_EDIT_IDLE_MS = 2 * 60 * 1000;
// 令牌类原因的上限 = 预览令牌有效期
export const TOKEN_PAUSE_MS = 10 * 60 * 1000;
const SKIPPED_MAX = 50;

const HOLDER_KINDS = Object.freeze(["panel_edit", "directive", "gc", "module_init"]);

export const REASON_LABELS = Object.freeze({
  panel_edit: "编辑暂停中",
  gen_side: "后台生成中",
  directive: "指令预览中",
  gc: "校准待确认",
  module_init: "模块初始化中",
});

export function reasonKind(reason) {
  return String(reason ?? "").split(":")[0];
}

export function reasonLabel(reason) {
  return REASON_LABELS[reasonKind(reason)] || "已暂停";
}

// Expect 与倒计时里的楼引用可能是 WeakRef
function deref(v) {
  return v && typeof v.deref === "function" ? v.deref() : v;
}

function genSideSeq(reason) {
  const n = Number(String(reason).split(":")[1]);
  return Number.isFinite(n) ? n : null;
}

let cd = null; // 当前倒计时实例
let idCounter = 0;
const standing = new Map(); // 持有者原因 → 到期时刻
const skippedFloors = new Map(); // 楼指纹 → 跳过时刻("跳过本轮"状态灯)
let lastCancel = null;
let floatingUnmount = null;

function defaultChatInfo() {
  try {
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx) return null;
    return { chatId: ctx.chatId ?? ctx.getCurrentChatId?.() ?? null, chat: ctx.chat };
  } catch (e) {
    return null;
  }
}
let getChatInfo = defaultChatInfo;

// U12 注入与 status_logic 同口径的 {chatId, chat} 读取器;单测注入假聊天
export function configureCountdown({ getChatInfo: fn } = {}) {
  getChatInfo = typeof fn === "function" ? fn : defaultChatInfo;
}

function emit(phase, inst, extra = {}) {
  try {
    if (typeof globalThis.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
    globalThis.dispatchEvent(
      new CustomEvent("grudge:status_countdown", {
        detail: {
          phase,
          msgId: inst?.msgId ?? null,
          chatId: inst?.chatId ?? null,
          remaining: inst?.remaining ?? 0,
          total: inst?.total ?? 0,
          reasons: inst ? [...inst.reasons.keys()] : [],
          byUser: false,
          ...extra,
        },
      }),
    );
  } catch (e) {
    /* 事件派发失败不影响倒计时 */
  }
}

function pauseLimit(reason, now) {
  const kind = reasonKind(reason);
  if (kind === "panel_edit") return now + PANEL_EDIT_IDLE_MS;
  if (kind === "gen_side") {
    // 上限从该旁路开始时刻起算:启动时补上的暂停只剩余下的时长
    const side = getSideCtx();
    const seq = genSideSeq(reason);
    const from = side && side.seq === seq ? side.ts : now;
    return from + SIDE_GEN_MAX_MS;
  }
  return now + TOKEN_PAUSE_MS;
}

// ---- 走秒与上限计时 ----
function run(now) {
  const inst = cd;
  if (!inst || inst.running || inst.reasons.size) return;
  inst.running = true;
  inst.tickAt = now + inst.nextTickIn;
  inst.tickTimer = setTimeout(() => onTick(inst.id), inst.nextTickIn);
  inst.tickTimer?.unref?.();
}

function halt(now) {
  const inst = cd;
  if (!inst || !inst.running) return;
  clearTimeout(inst.tickTimer);
  inst.tickTimer = null;
  // 暂停前已走过的部分秒保留下来,恢复后不白等一整秒
  inst.nextTickIn = Math.max(0, inst.tickAt - now);
  inst.running = false;
}

function onTick(id) {
  const inst = cd;
  if (!inst || inst.id !== id) return;
  inst.tickTimer = null;
  inst.running = false;
  inst.remaining -= 1;
  inst.nextTickIn = 1000;
  if (inst.remaining <= 0) {
    doFire(inst, false);
    return;
  }
  emit("tick", inst);
  run(Date.now());
}

function scheduleCap(now) {
  const inst = cd;
  if (!inst) return;
  if (inst.capTimer) clearTimeout(inst.capTimer);
  inst.capTimer = null;
  if (!inst.reasons.size) return;
  const next = Math.min(...inst.reasons.values());
  const id = inst.id;
  inst.capTimer = setTimeout(() => onCap(id), Math.max(0, next - now));
  inst.capTimer?.unref?.();
}

function onCap(id) {
  const inst = cd;
  if (!inst || inst.id !== id) return;
  inst.capTimer = null;
  const now = Date.now();
  let changed = false;
  for (const [r, until] of [...inst.reasons]) {
    if (until <= now) {
      inst.reasons.delete(r);
      standing.delete(r);
      changed = true;
    }
  }
  if (changed) afterReasonsChanged(now, true);
  else scheduleCap(now);
}

function afterReasonsChanged(now, removed) {
  const inst = cd;
  if (!inst) return;
  if (inst.reasons.size) {
    halt(now);
    emit("pause", inst);
  } else if (removed) {
    emit("resume", inst);
    run(now);
  }
  scheduleCap(now);
}

function clearTimers(inst) {
  if (inst.tickTimer) clearTimeout(inst.tickTimer);
  if (inst.capTimer) clearTimeout(inst.capTimer);
  inst.tickTimer = null;
  inst.capTimer = null;
  inst.running = false;
}

// ---- 到点前的核对(D5 六 1):切聊天静默取消;楼不在了取消并亮灯;用户切到别的回复时
// 按 send_date 找原格定向抽取,找不到取消并亮灯 ----
function curSwipe(m) {
  const n = Number(m?.swipe_id);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function sendDateAt(m, k) {
  const info = Array.isArray(m?.swipe_info) ? m.swipe_info[k] : undefined;
  if (k === curSwipe(m)) return m?.send_date ?? info?.send_date ?? null;
  return info?.send_date ?? null;
}

function resolveTarget(inst) {
  const base = {
    msgId: inst.msgId,
    msgRef: deref(inst.msgRef) ?? null,
    chatId: inst.chatId,
    swipeId: inst.swipeId,
    sendDate: inst.sendDate,
    floorFp: inst.floorFp,
    slot: null,
    expectSwipe: null,
  };
  let info = null;
  try {
    info = getChatInfo();
  } catch (e) {
    info = null;
  }
  if (!info || !Array.isArray(info.chat)) return { action: "fire", ...base };
  if (inst.chatId !== null && inst.chatId !== undefined && (info.chatId ?? null) !== inst.chatId) {
    return { action: "cancel", why: "chat_changed", silent: true };
  }
  // WeakRef 已被回收说明那条消息早已不在聊天里
  const ref = inst.msgRef ? deref(inst.msgRef) : null;
  const idx = inst.msgRef ? (ref ? info.chat.indexOf(ref) : -1) : inst.msgId;
  const m = Number.isInteger(idx) && idx >= 0 ? info.chat[idx] : undefined;
  if (!m || typeof m !== "object" || m.is_user) return { action: "cancel", why: "floor_missing" };
  // 楼号、格号都换成到点时的实际值:期间插删了楼或删了前面的 swipe,旧值会指错楼、指到挂起格
  const target = { action: "fire", ...base, msgId: idx, msgRef: m };
  if (inst.swipeId === null || inst.swipeId === undefined) return target;
  const swipes = Array.isArray(m.swipes) ? m.swipes : [];
  const cur = curSwipe(m);
  const pending = swipes.length > 0 && cur >= swipes.length;
  const hasDate = inst.sendDate !== null && inst.sendDate !== undefined;
  if (!pending) {
    const sameCur = hasDate ? sendDateAt(m, cur) === inst.sendDate : cur === inst.swipeId;
    if (sameCur) return { ...target, swipeId: cur };
  }
  let k = -1;
  if (hasDate) {
    for (let i = 0; i < swipes.length; i++) {
      if (i !== cur && sendDateAt(m, i) === inst.sendDate) {
        k = i;
        break;
      }
    }
  } else if (inst.swipeId < swipes.length && inst.swipeId !== cur) {
    k = inst.swipeId;
  }
  if (k < 0) return { action: "cancel", why: "swipe_gone", msgId: idx, msgRef: m };
  return {
    ...target,
    swipeId: k,
    slot: k,
    // 原值照留:runner 以 sendDate 找原格(D5 二 3)
    expectSwipe: { swipeId: inst.swipeId, sendDate: inst.sendDate ?? null },
  };
}

// 取消记录带聊天与目标消息对象(WeakRef):原格被删(swipe_gone)后该格的 send_date 已不在本楼,
// 面板的"已取消"灯按消息对象认楼(panel_data.cancelledForFloor)
function finishCancel(inst, { silent, byUser, reason, msg = null }) {
  const now = Date.now();
  if (byUser && inst.floorFp) {
    skippedFloors.delete(inst.floorFp);
    skippedFloors.set(inst.floorFp, now);
    while (skippedFloors.size > SKIPPED_MAX) skippedFloors.delete(skippedFloors.keys().next().value);
  }
  const target = msg ?? deref(inst.msgRef) ?? null;
  lastCancel = {
    msgId: inst.msgId,
    floorFp: inst.floorFp,
    chatId: inst.chatId ?? null,
    msgRef: target && typeof target === "object" && typeof WeakRef === "function" ? new WeakRef(target) : null,
    reason: reason ?? (byUser ? "user" : null),
    byUser: !!byUser,
    silent: !!silent,
    at: now,
  };
  inst.reasons.clear();
  emit("cancel", inst, { byUser: !!byUser, reason: lastCancel.reason, silent: !!silent });
  try {
    inst.onCancel?.({ byUser: !!byUser, reason: lastCancel.reason, silent: !!silent });
  } catch (e) {
    console.error("[记恶] 倒计时取消回调出错", e);
  }
}

function doFire(inst, byUser) {
  clearTimers(inst);
  if (cd === inst) cd = null;
  const target = resolveTarget(inst);
  // 事件与"已取消"灯按到点时的实际楼号(楼已不在时保留旧值)
  if (Number.isInteger(target.msgId)) inst.msgId = target.msgId;
  if (target.action === "cancel") {
    finishCancel(inst, { silent: !!target.silent, byUser: false, reason: target.why, msg: target.msgRef ?? null });
    return { fired: false, reason: target.why };
  }
  inst.reasons.clear();
  emit("fire", inst, { byUser: !!byUser });
  const { action: _a, ...fireTarget } = target;
  try {
    const r = inst.onFire?.({ ...fireTarget, byUser: !!byUser });
    if (r && typeof r.then === "function") {
      r.catch((e) => console.error("[记恶] 倒计时触发执行出错", e));
    }
  } catch (e) {
    console.error("[记恶] 倒计时触发执行出错", e);
  }
  return { fired: true, target: fireTarget };
}

// ---- 对外接口 ----

// 已有倒计时先静默取消;启动时已有持有者或未结束的旁路生成就立即以这些原因暂停
export function startCountdown({
  msgId,
  msgRef = null,
  chatId = null,
  swipeId = null,
  sendDate = null,
  seconds = DEFAULT_COUNTDOWN_SECONDS,
  onFire = null,
  onCancel = null,
  floorFp = null,
} = {}) {
  if (cd) cancelCountdown({ silent: true, reason: "restart" });
  const now = Date.now();
  const total = Number.isFinite(seconds) && seconds >= 1 ? Math.round(seconds) : DEFAULT_COUNTDOWN_SECONDS;
  const inst = {
    id: ++idCounter,
    msgId,
    msgRef,
    chatId,
    swipeId: Number.isInteger(swipeId) ? swipeId : null,
    sendDate: sendDate ?? null,
    floorFp: floorFp || (sendDate ? `sd:${sendDate}` : `msg:${msgId}`),
    total,
    remaining: total,
    reasons: new Map(),
    onFire,
    onCancel,
    running: false,
    nextTickIn: 1000,
    tickAt: 0,
    tickTimer: null,
    capTimer: null,
    startedAt: now,
  };
  cd = inst;
  for (const [r, until] of [...standing]) {
    if (until <= now) standing.delete(r);
    else inst.reasons.set(r, until);
  }
  const side = isSideGenerationActive(now);
  if (side) inst.reasons.set(`gen_side:${side.seq}`, side.ts + SIDE_GEN_MAX_MS);
  emit("start", inst);
  if (inst.reasons.size) {
    emit("pause", inst);
    scheduleCap(now);
  } else {
    run(now);
  }
  return getCountdownState();
}

// 同一原因再次调用即续期。opts.until 可指定到期时刻(令牌的 expiresAt)
export function pauseCountdown(reason, { until } = {}) {
  const r = String(reason ?? "");
  if (!r) return false;
  const now = Date.now();
  const kind = reasonKind(r);
  const expiry = Number.isFinite(until) ? until : pauseLimit(r, now);
  if (HOLDER_KINDS.includes(kind)) standing.set(r, expiry);
  if (!cd) return false;
  const renew = cd.reasons.has(r);
  cd.reasons.set(r, expiry);
  // 续期只改到期时刻,不再派发事件:编辑框每次输入都会续期,不能每个字都让面板重绘
  if (renew) scheduleCap(now);
  else afterReasonsChanged(now, false);
  return true;
}

// 只给已登记的原因续期(编辑框有输入时调用),不新增原因
export function touchCountdownReason(reason) {
  const r = String(reason ?? "");
  if (!standing.has(r) && !cd?.reasons.has(r)) return false;
  pauseCountdown(r);
  return true;
}

// gen_side:<n> 恢复序号不大于 n 的全部 gen_side 原因(被替换的旧旁路随新旁路一起恢复)
export function resumeCountdown(reason) {
  const r = String(reason ?? "");
  if (!r) return false;
  const now = Date.now();
  const drop = [];
  if (reasonKind(r) === "gen_side") {
    const n = genSideSeq(r);
    if (cd && n !== null) {
      for (const key of cd.reasons.keys()) {
        if (reasonKind(key) !== "gen_side") continue;
        const s = genSideSeq(key);
        if (s !== null && s <= n) drop.push(key);
      }
    }
  } else {
    standing.delete(r);
    if (cd?.reasons.has(r)) drop.push(r);
  }
  if (!cd || !drop.length) return false;
  for (const key of drop) cd.reasons.delete(key);
  afterReasonsChanged(now, true);
  return true;
}

// 立即触发(面板"立即更新"、浮窗确认按钮);暂停中也照样触发
export function fireCountdown() {
  if (!cd) return { fired: false, reason: "none" };
  return doFire(cd, true);
}

// byUser 为真表示"跳过本轮",记进 skippedFloors 供状态灯显示。
// reason 为 chat_changed(chat_id_changed 回调)时一并清空持有者登记:旧聊天漏掉收尾的
// 持有者不能让新聊天的倒计时一开始就暂停
export function cancelCountdown({ silent = false, byUser = false, reason = null } = {}) {
  if (reason === "chat_changed") standing.clear();
  const inst = cd;
  if (!inst) return false;
  clearTimers(inst);
  cd = null;
  finishCancel(inst, { silent, byUser, reason });
  return true;
}

// 清空持有者登记(切聊天时 U12 可直接调用;当前倒计时上已挂的原因不动)
export function clearCountdownHolders() {
  const n = standing.size;
  standing.clear();
  return n;
}

// message_deleted:按消息对象重新定位;找不到才取消并亮灯
export function relocateCountdown(chat) {
  if (!cd) return { status: "none", msgId: null };
  let list = chat;
  if (!Array.isArray(list)) {
    try {
      list = getChatInfo()?.chat;
    } catch (e) {
      list = null;
    }
  }
  if (!cd.msgRef || !Array.isArray(list)) return { status: "same", msgId: cd.msgId };
  const ref = deref(cd.msgRef);
  const idx = ref ? list.indexOf(ref) : -1;
  if (idx === cd.msgId) return { status: "same", msgId: idx };
  if (idx >= 0) {
    const from = cd.msgId;
    cd.msgId = idx;
    emit(cd.reasons.size ? "pause" : "tick", cd, { movedFrom: from });
    return { status: "moved", msgId: idx, from };
  }
  const inst = cd;
  clearTimers(inst);
  cd = null;
  finishCancel(inst, { silent: false, byUser: false, reason: "floor_missing" });
  return { status: "cancelled", msgId: inst.msgId };
}

export function getCountdownState() {
  if (!cd) {
    return {
      active: false,
      paused: false,
      reasons: [],
      msgId: null,
      msgRef: null,
      chatId: null,
      swipeId: null,
      sendDate: null,
      floorFp: null,
      remaining: 0,
      total: 0,
      lastCancel,
    };
  }
  return {
    active: true,
    paused: cd.reasons.size > 0,
    reasons: [...cd.reasons.keys()],
    msgId: cd.msgId,
    // 解开 WeakRef:面板按对象身份比对
    msgRef: deref(cd.msgRef) ?? null,
    chatId: cd.chatId,
    swipeId: cd.swipeId,
    sendDate: cd.sendDate,
    floorFp: cd.floorFp,
    remaining: cd.remaining,
    total: cd.total,
    lastCancel,
  };
}

// ---- "跳过本轮"记录(内存) ----
export function getSkippedAt(floorFp) {
  return skippedFloors.get(floorFp) ?? null;
}

export function clearSkippedFloor(floorFp) {
  return skippedFloors.delete(floorFp);
}

export function getLastCancel() {
  return lastCancel;
}

// ---- 悬浮窗:原 #grudge-status-countdown 外观,改为订阅事件的视图 ----
const FLOAT_ID = "grudge-status-countdown";
const FLOAT_STYLE_ID = "grudge-status-countdown-style";
const FLOAT_CSS = `
.grudge-floating-panel {
  position: fixed; bottom: 120px; right: 20px; z-index: 10002;
  background: var(--smart-background, #ffffff);
  background-color: var(--smart-background, #ffffff);
  border: 1px solid var(--smart-border-color);
  border-radius: 8px; padding: 8px 12px;
  box-shadow: 0 4px 12px rgba(0,0,0,0.5);
  display: flex; align-items: center; gap: 10px;
  animation: slideIn 0.3s ease-out; overflow: hidden;
  contain: layout;
  color: var(--smart-text-color, #373333);
}
@media (max-width: 768px) {
  .grudge-floating-panel { bottom: auto; top: 80px; right: 10px; max-width: 90%; }
}
.grudge-timer-bar {
  position: absolute; bottom: 0; left: 0; height: 3px; background: #10b981;
  width: 100%; transition: width 1s linear;
}
.grudge-floating-panel.grudge-paused .grudge-timer-bar { background: #f59e0b; }
.grudge-panel-content { display: flex; align-items: center; gap: 10px; font-size: 0.9em; }
.grudge-btn-group { display: flex; gap: 5px; }
.grudge-btn-group button {
  background: transparent; border: 1px solid var(--smart-border-color);
  color: var(--smart-text-color); border-radius: 4px; cursor: pointer;
  padding: 4px 8px; transition: 0.2s;
}
.grudge-btn-group button:hover { background: var(--smart-accent-color); color: white; }
@keyframes slideIn { from { transform: translateY(20px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
`;

// shouldShow() 在每次开始与走秒时读取(显示位置设置为"悬浮"或"两者"时为真),改设置不必重挂。
// 返回卸载函数;重复调用返回同一个卸载函数
export function mountFloatingCountdown({ shouldShow = () => true, doc = globalThis.document } = {}) {
  if (floatingUnmount) return floatingUnmount;
  if (!doc?.body || typeof globalThis.addEventListener !== "function") return () => {};

  const ensureStyle = () => {
    if (doc.getElementById(FLOAT_STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = FLOAT_STYLE_ID;
    style.textContent = FLOAT_CSS;
    (doc.head || doc.body).appendChild(style);
  };
  const removePanel = () => doc.getElementById(FLOAT_ID)?.remove();
  const button = (title, icon, onClick) => {
    const b = doc.createElement("button");
    b.type = "button";
    b.title = title;
    const i = doc.createElement("i");
    i.className = icon;
    b.appendChild(i);
    b.addEventListener("click", onClick);
    return b;
  };
  const build = () => {
    ensureStyle();
    const panel = doc.createElement("div");
    panel.id = FLOAT_ID;
    panel.className = "grudge-floating-panel";
    const bar = doc.createElement("div");
    bar.className = "grudge-timer-bar";
    const content = doc.createElement("div");
    content.className = "grudge-panel-content";
    const label = doc.createElement("span");
    label.className = "grudge-countdown-label";
    const group = doc.createElement("div");
    group.className = "grudge-btn-group";
    group.appendChild(button("立即更新", "fa-solid fa-check", () => fireCountdown()));
    group.appendChild(
      button("跳过本轮", "fa-solid fa-xmark", () =>
        cancelCountdown({ byUser: true, reason: "user" }),
      ),
    );
    content.appendChild(label);
    content.appendChild(group);
    const text = doc.createElement("div");
    text.className = "grudge-countdown-text";
    panel.appendChild(bar);
    panel.appendChild(content);
    panel.appendChild(text);
    doc.body.appendChild(panel);
    return panel;
  };
  const render = (d) => {
    let showIt = true;
    try {
      showIt = !!shouldShow();
    } catch (e) {
      showIt = true;
    }
    if (!showIt) {
      removePanel();
      return;
    }
    const panel = doc.getElementById(FLOAT_ID) || build();
    const paused = Array.isArray(d.reasons) && d.reasons.length > 0;
    panel.classList.toggle("grudge-paused", paused);
    const label = panel.querySelector(".grudge-countdown-label");
    if (label) {
      label.textContent = paused
        ? `更新状态?(${[...new Set(d.reasons.map(reasonLabel))].join("、")})`
        : "更新状态?";
    }
    const text = panel.querySelector(".grudge-countdown-text");
    if (text) text.textContent = `${Math.max(0, d.remaining)}s`;
    const bar = panel.querySelector(".grudge-timer-bar");
    if (bar && d.total > 0) bar.style.width = `${(Math.max(0, d.remaining) / d.total) * 100}%`;
  };
  const listener = (e) => {
    const d = e?.detail || {};
    if (d.phase === "cancel" || d.phase === "fire") removePanel();
    else render(d);
  };
  globalThis.addEventListener("grudge:status_countdown", listener);
  const st = getCountdownState();
  if (st.active) render(st);
  floatingUnmount = () => {
    globalThis.removeEventListener?.("grudge:status_countdown", listener);
    removePanel();
    floatingUnmount = null;
  };
  return floatingUnmount;
}

// 单测专用:清空实例、持有者、跳过记录、注入与悬浮窗
export function _resetCountdownForTests() {
  if (floatingUnmount) floatingUnmount();
  if (cd) clearTimers(cd);
  cd = null;
  standing.clear();
  skippedFloors.clear();
  lastCancel = null;
  getChatInfo = defaultChatInfo;
}
