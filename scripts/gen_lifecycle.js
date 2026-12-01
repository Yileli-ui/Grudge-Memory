// 生成生命周期记录:主生成(normal/regenerate/swipe/continue)与旁路生成(quiet/impersonate)
// 各占一个槽位,旁路永远不覆盖主槽。斩杀、倒计时、写入闸门、近期目标闸门都从这里读
// "这次生成是什么、目标是哪几楼、结束了没有"(设计 D5 七 6)。
// 模块状态在进程内只有一份,index.js、status_logic.js、panel、status_countdown 共用同一份记录。
// 不碰 SillyTavern;DOM 只在 isMainGenerationActive 的缺省探针里读 body.dataset,
// 可用 setGenerationProbe 换掉(单测与 U12 注入 streamingProcessor 状态)。无顶层副作用。
import { hashText, normalizeFloorBody } from "./utils.js";
// 只引 paths.js(D0 一 6 的纯模块):本文件 v6 也静态加载,不把 meta.js 带进 v6 的加载面
import { carriableOverlayCount } from "./v7/paths.js";

// 旁路生成被视为"未结束"的最长时间:与主流式并行的 quiet 永远收不到结束事件
// (ST script.js:5693-5697 流式未结束时 unblockGeneration 提前返回),必须有上限
export const SIDE_GEN_MAX_MS = 60000;
// 主槽失效:超过 10 分钟;或斜杠命令中止的生成(收不到 after_commands)超过 3 秒
export const MAIN_GEN_MAX_MS = 10 * 60 * 1000;
export const NO_AFTER_COMMANDS_MS = 3000;
// 近期目标闸门只认 120 秒内开始的主生成:酒馆助手 generate 不发 STARTED,读不到残留类型只会漏放
export const GOAL_GATE_MAX_MS = 120000;

export const MAIN_TYPES = Object.freeze(["normal", "regenerate", "swipe", "continue"]);
export const SIDE_TYPES = Object.freeze(["quiet", "impersonate"]);

let mainSlot = null;
let sideSlot = null;
let seqCounter = 0;
// regenerate 开始时的旧末楼对象(只在内存,不进 ctx 与事件):酒馆在 GENERATION_STARTED 之后还要
// 等 AFTER_COMMANDS 与 pingServer 才删旧楼,这段时间里末条仍是旧楼,不能算主生成已有产出
const regenOldLast = new WeakMap();

// 缺省探针:body.dataset.generating 由酒馆在生成期间置 "true";流式状态读不到,由 U12 注入
const DEFAULT_PROBE = Object.freeze({
  bodyGenerating: () => {
    try {
      return globalThis.document?.body?.dataset?.generating === "true";
    } catch (e) {
      return false;
    }
  },
  streamingActive: () => false,
});
let probe = DEFAULT_PROBE;

export function setGenerationProbe(p) {
  probe = {
    bodyGenerating:
      typeof p?.bodyGenerating === "function" ? p.bodyGenerating : DEFAULT_PROBE.bodyGenerating,
    streamingActive:
      typeof p?.streamingActive === "function" ? p.streamingActive : DEFAULT_PROBE.streamingActive,
  };
}

function normType(type) {
  const t = typeof type === "string" ? type.trim() : "";
  return t || "normal";
}

export function isSideType(type) {
  return SIDE_TYPES.includes(normType(type));
}

function emit(detail) {
  try {
    if (typeof globalThis.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
    globalThis.dispatchEvent(new CustomEvent("grudge:gen_lifecycle", { detail }));
  } catch (e) {
    /* 事件派发失败不影响记录 */
  }
}

function emitMain(phase, ctx, extra = {}) {
  emit({
    phase,
    slot: "main",
    type: ctx?.type ?? "unknown",
    targetFrom: ctx?.targetFrom ?? null,
    chatId: ctx?.chatId ?? null,
    ...extra,
  });
}

function emitSide(phase, ctx, by) {
  emit({
    phase,
    slot: "side",
    type: ctx?.type ?? null,
    targetFrom: null,
    chatId: ctx?.chatId ?? null,
    ...(by ? { by } : {}),
  });
}

const bodyHash = (text) => hashText(normalizeFloorBody(text));

// 主槽是否已失效(D5 七 6):失效的 started 槽不再算"正在生成"
function mainExpired(ctx, now) {
  if (!ctx) return true;
  const age = now - ctx.ts;
  if (age > MAIN_GEN_MAX_MS) return true;
  return !ctx.afterCommands && age > NO_AFTER_COMMANDS_MS;
}

function mainLive(now) {
  return !!mainSlot && mainSlot.phase === "started" && !mainExpired(mainSlot, now);
}

// 旁路可认领:仍为 started,且开始不超过上限;在主生成期间开始、那次主生成仍未结束也未失效的
// 不受上限(主生成可以很长)。只看 ts 不够:主生成结束之后才开始、又从没发结束事件的旁路
// (pingServer 失败提前返回,停止按钮还没显示)会无限期认领之后的无主结束事件
function sideClaimable(now) {
  if (!sideSlot || sideSlot.phase !== "started") return false;
  const seq = sideSlot.duringMainSeq;
  if (seq !== null && seq !== undefined && mainSlot?.seq === seq && mainLive(now)) return true;
  return now - sideSlot.ts <= SIDE_GEN_MAX_MS;
}

// 主生成此刻是否已有产出(D5 七 6 (e))。不看 streamingProcessor:主生成真正结束时它同样
// 已结束,非流式生成则从来没有它,分不开"组装期间结束的 quiet"与"主生成真正结束"
export function mainHasOutput(ctx, chat) {
  if (!ctx || !Array.isArray(chat) || chat.length === 0) return false;
  const lastIdx = chat.length - 1;
  const last = chat[lastIdx];
  if (!last || typeof last !== "object") return false;
  switch (ctx.type) {
    case "regenerate":
      // 末条还是开始时的旧楼说明酒馆还没删它,新楼没来
      return lastIdx >= ctx.targetIdx && last.is_user !== true && last !== regenOldLast.get(ctx);
    case "swipe": {
      const n = Array.isArray(last.swipes) ? last.swipes.length : 0;
      return n > (ctx.originSwipeId ?? -1) + 1;
    }
    case "continue":
      return bodyHash(last.mes) !== ctx.bodyHashAtStart;
    default:
      return lastIdx >= ctx.targetFrom && last.is_user !== true;
  }
}

// 主槽结束或停止时,一并结束在主生成期间开始、仍为 started 的旁路槽:与主流式并行的
// quiet 永远不发结束事件。主生成开始之前就已开始的旁路不在此列
function closeSidesOfMain(now, phase) {
  if (!sideSlot || !mainSlot || sideSlot.phase !== "started" || sideSlot.ts < mainSlot.ts) {
    return [];
  }
  sideSlot.phase = phase === "stopped" ? "stopped" : "ended";
  sideSlot.endedBy = "main";
  sideSlot.endedAt = now;
  emitSide(sideSlot.phase, sideSlot, "main");
  return [sideSlot.seq];
}

// regenerate 的默认抓取:酒馆在 GENERATION_STARTED 之后才删旧楼,这里同步读出旧楼当前格的
// 锁、覆盖层副本与身份。本卡是否为 v7、生效锁怎么算由调用方决定:
// classify 为 lineage.classifySlot(判定克隆,克隆槽的 uid 与覆盖层不属于本楼),
// locksOf(chat, idx, swipeId) 为生效锁的计算(缺省取本槽 $meta.locks 原样)。
// 只用于 regenerate:读的是该楼此刻的当前格。swipe 种子不能用它(右划后当前格已是新格或挂起格),
// 按 D5 五 5 在 generation_ended 从原格 ctx.originSwipeId 读锁与覆盖层,overlay_count 同样用 carriableOverlayCount
export function readRegenCapture(chat, idx, { classify, locksOf, bodyOf, now = Date.now() } = {}) {
  const m = Array.isArray(chat) ? chat[idx] : undefined;
  if (!m || typeof m !== "object" || m.is_user) return null;
  const swipeId = Number.isInteger(Number(m.swipe_id)) && Number(m.swipe_id) >= 0 ? Number(m.swipe_id) : 0;
  const vars = m.variables;
  const entry = vars && typeof vars === "object" ? vars[swipeId] : undefined;
  const ad = entry && typeof entry === "object" ? entry.grudge_data : undefined;
  const meta = ad && typeof ad === "object" ? ad.$meta : undefined;
  let trusted = !!meta?.floor_uid;
  if (typeof classify === "function") {
    try {
      const cls = classify(chat, idx, swipeId, { bodyOf });
      trusted = cls?.kind === "own" && cls?.trustedV7 === true;
    } catch (e) {
      trusted = false;
    }
  }
  let locks = {};
  try {
    locks =
      typeof locksOf === "function"
        ? locksOf(chat, idx, swipeId) ?? {}
        : trusted && meta?.locks && typeof meta.locks === "object"
          ? structuredClone(meta.locks)
          : {};
  } catch (e) {
    locks = {};
  }
  const overlay = trusted && meta?.overlay && typeof meta.overlay === "object" ? meta.overlay : {};
  const info = Array.isArray(m.swipe_info) ? m.swipe_info[swipeId] : undefined;
  return {
    idx,
    swipeId,
    floor_uid: trusted ? meta.floor_uid : null,
    send_date: m.send_date ?? info?.send_date ?? null,
    raw_hash: bodyHash(m.mes),
    rev: trusted && Number.isInteger(meta?.rev) ? meta.rev : null,
    locks,
    overlay_copy: structuredClone(overlay),
    // 删除标记的 "#add:" 条目不算可带入的手改(实现期修订三 2)
    overlay_count: carriableOverlayCount(overlay),
    at: new Date(now).toISOString(),
  };
}

// generation_started 回调最前(总开关判断之前)调用。
// extra.captureRegen(chat, idx) 只在本卡为 v7 时由调用方传入;extra.now 供单测
export function recordGenerationStart(type, opts, dry, chat, chatId, extra = {}) {
  if (dry) return { recorded: false, slot: null, ctx: null };
  const now = Number.isFinite(extra?.now) ? extra.now : Date.now();
  const t = normType(type);
  const list = Array.isArray(chat) ? chat : [];

  if (SIDE_TYPES.includes(t)) {
    let superseded = null;
    if (sideSlot && sideSlot.phase === "started") {
      sideSlot.phase = "ended";
      sideSlot.endedBy = "superseded";
      sideSlot.endedAt = now;
      superseded = sideSlot.seq;
      emitSide("ended", sideSlot, "superseded");
    }
    sideSlot = {
      type: t,
      chatId: chatId ?? null,
      ts: now,
      seq: ++seqCounter,
      phase: "started",
      endedBy: null,
      endedAt: null,
      // 开始时主槽正在生成(started 且未失效)就记下那次主生成的序号,供认领规则用
      duringMainSeq: mainLive(now) ? mainSlot.seq : null,
    };
    emitSide("started", sideSlot);
    return { recorded: true, slot: "side", ctx: sideSlot, superseded };
  }

  const lastIdx = list.length - 1;
  const last = lastIdx >= 0 ? list[lastIdx] : null;
  const lastIsAi = !!last && typeof last === "object" && last.is_user !== true;
  let targetFrom = list.length;
  let targetIdx = null;
  let originSwipeId = null;
  let originSwipeSendDate = null;
  let bodyHashAtStart = null;
  let regenCapture = null;
  if (t === "regenerate") {
    // 被删并重生成的位置:末条是 AI 楼时就是它,否则新楼接在末尾
    targetIdx = lastIsAi ? lastIdx : list.length;
    targetFrom = targetIdx;
    if (lastIsAi && typeof extra?.captureRegen === "function") {
      try {
        regenCapture = extra.captureRegen(list, lastIdx) ?? null;
      } catch (e) {
        regenCapture = null;
      }
    }
  } else if (t === "swipe" || t === "continue") {
    targetIdx = lastIdx;
    targetFrom = lastIdx;
    if (t === "swipe") {
      // 过划只发生在最后一个 swipe 上;新 swipe 要等回复落地才进 swipes
      const n = Array.isArray(last?.swipes) ? last.swipes.length : 0;
      originSwipeId = n > 0 ? n - 1 : 0;
      const info = Array.isArray(last?.swipe_info) ? last.swipe_info[originSwipeId] : undefined;
      originSwipeSendDate =
        info?.send_date ?? (Number(last?.swipe_id) === originSwipeId ? last?.send_date ?? null : null);
    } else {
      bodyHashAtStart = bodyHash(last?.mes);
    }
  }
  mainSlot = {
    type: t,
    chatId: chatId ?? null,
    ts: now,
    dry: false,
    automatic: !!opts?.automatic_trigger,
    hasQuietPrompt: !!opts?.quiet_prompt,
    afterCommands: false,
    targetFrom,
    targetIdx,
    swipeIdAtStart: last && Number.isInteger(Number(last.swipe_id)) ? Number(last.swipe_id) : null,
    originSwipeId,
    originSwipeSendDate,
    bodyHashAtStart,
    regenCapture,
    phase: "started",
    stoppedAt: null,
    endedAt: null,
    seq: ++seqCounter,
  };
  if (t === "regenerate" && lastIsAi) regenOldLast.set(mainSlot, last);
  emitMain("started", mainSlot);
  return { recorded: true, slot: "main", ctx: mainSlot };
}

// GENERATION_AFTER_COMMANDS:只给主槽置位。旁路与 dry 的 after_commands 不算(它们同样会发)
export function recordAfterCommands(type, _opts, dry) {
  if (dry) return false;
  if (type !== undefined && isSideType(type)) return false;
  if (!mainSlot || mainSlot.phase !== "started" || mainSlot.afterCommands) return false;
  mainSlot.afterCommands = true;
  emitMain("after_commands", mainSlot);
  return true;
}

// generation_ended 回调第一行调用;按槽匹配规则(D5 七 6 (a)–(f))决定这次结束属于哪个槽。
// 返回 {slot, ctx, unknown, sideClosed}:sideClosed 为随主槽一并结束的旁路序号
export function recordGenerationEnd({ chat, now = Date.now() } = {}) {
  const claimable = sideClaimable(now);
  if (mainLive(now)) {
    if (claimable && !mainHasOutput(mainSlot, chat)) {
      // 主生成组装提示词期间完成的 quiet 会发一次 GENERATION_ENDED,主生成真正结束时还会再发一次
      return endSide(now);
    }
    mainSlot.phase = "ended";
    mainSlot.endedAt = now;
    const sideClosed = closeSidesOfMain(now, "ended");
    emitMain("ended", mainSlot);
    return { slot: "main", ctx: mainSlot, unknown: false, sideClosed };
  }
  if (claimable) return endSide(now);
  // 两个槽都认领不了:按主槽 unknown 处理,斩杀照旧(与改造前每次 ENDED 都斩杀的 v6 行为一致)。
  // 只有主槽确实由 started 变为 ended(已失效的主槽)才派发;早已 ended 或 stopped、或没有主槽时
  // 没有槽被结束,不派发,免得面板重复对账
  if (mainSlot && mainSlot.phase === "started") {
    mainSlot.phase = "ended";
    mainSlot.endedAt = now;
    emitMain("ended", mainSlot, { unknown: true });
  }
  return { slot: "main", ctx: mainSlot, unknown: true, sideClosed: [] };
}

function endSide(now) {
  sideSlot.phase = "ended";
  sideSlot.endedBy = "event";
  sideSlot.endedAt = now;
  emitSide("ended", sideSlot);
  return { slot: "side", ctx: sideSlot, unknown: false, sideClosed: [] };
}

// generation_stopped:优先作用于主槽。主槽不在生成时停的是旁路;两者都不在生成时
// (停止与结束同时发生的竞态,STOPPED 晚于 ENDED 到达)把主槽补记为 stopped,供 50ms 后的复查
export function recordGenerationStop({ now = Date.now() } = {}) {
  if (mainSlot && mainSlot.phase === "started") {
    mainSlot.phase = "stopped";
    mainSlot.stoppedAt = now;
    const sideClosed = closeSidesOfMain(now, "stopped");
    emitMain("stopped", mainSlot);
    return { slot: "main", ctx: mainSlot, sideClosed };
  }
  if (sideSlot && sideSlot.phase === "started") {
    sideSlot.phase = "stopped";
    sideSlot.endedBy = "event";
    sideSlot.endedAt = now;
    emitSide("stopped", sideSlot);
    return { slot: "side", ctx: sideSlot, sideClosed: [] };
  }
  if (mainSlot) {
    mainSlot.phase = "stopped";
    mainSlot.stoppedAt = now;
    emitMain("stopped", mainSlot);
    return { slot: "main", ctx: mainSlot, sideClosed: [] };
  }
  return { slot: null, ctx: null, sideClosed: [] };
}

// chat_id_changed:两个槽位清空。返回被清掉的旁路序号,调用方可据此恢复 gen_side 暂停
export function clearOnChatChange() {
  const sideSeq = sideSlot && sideSlot.phase === "started" ? sideSlot.seq : null;
  const hadMain = !!mainSlot;
  const hadSide = !!sideSlot;
  mainSlot = null;
  sideSlot = null;
  if (hadMain) emit({ phase: "cleared", slot: "main", type: null, targetFrom: null, chatId: null });
  if (hadSide) emit({ phase: "cleared", slot: "side", type: null, targetFrom: null, chatId: null });
  return { sideSeq };
}

// 返回的是槽位里的原对象(斩杀与重抽判断要读类型与抓取),调用方只读
export function getGenerationCtx() {
  return mainSlot;
}

export function getSideCtx() {
  return sideSlot;
}

// 倒计时启动时据此决定是否以 gen_side 暂停:只认开始不超过 60 秒、仍为 started 的旁路
export function isSideGenerationActive(now = Date.now()) {
  if (!sideSlot || sideSlot.phase !== "started") return null;
  if (now - sideSlot.ts > SIDE_GEN_MAX_MS) return null;
  return { seq: sideSlot.seq, type: sideSlot.type, ts: sideSlot.ts };
}

// 只看主槽:组装期间结束的 quiet 会清掉 body.dataset.generating,所以 after_commands 之后
// 还要看流式是否仍在进行
export function isMainGenerationActive(now = Date.now(), p = probe) {
  if (!mainSlot || mainSlot.phase !== "started") return false;
  const age = now - mainSlot.ts;
  if (age > MAIN_GEN_MAX_MS) return false;
  if (!mainSlot.afterCommands) return age <= NO_AFTER_COMMANDS_MS;
  let body = false;
  let streaming = false;
  try {
    body = !!p?.bodyGenerating?.();
  } catch (e) {
    body = false;
  }
  try {
    streaming = !!p?.streamingActive?.();
  } catch (e) {
    streaming = false;
  }
  return body || streaming;
}

// 只拦以该楼为目标的主生成。空楼号一律为假:Number(null) 为 0,会与空聊天的 targetFrom 相等
export function isFloorGenerating(msgId, now = Date.now(), p = probe) {
  if (typeof msgId !== "number" && !(typeof msgId === "string" && msgId.trim() !== "")) return false;
  const id = Number(msgId);
  if (!Number.isInteger(id) || id < 0) return false;
  if (!isMainGenerationActive(now, p)) return false;
  switch (mainSlot.type) {
    case "regenerate":
      return id >= mainSlot.targetIdx;
    case "swipe":
    case "continue":
      return id === mainSlot.targetIdx;
    default:
      return id >= mainSlot.targetFrom;
  }
}

// 近期目标闸门的生成类型:ended 与 stopped 之后一律为空(规格一(五)4)
export function getGoalGateCtx(chatId, now = Date.now()) {
  if (!mainLive(now)) return null;
  if ((mainSlot.chatId ?? null) !== (chatId ?? null)) return null;
  if (now - mainSlot.ts > GOAL_GATE_MAX_MS) return null;
  return { type: mainSlot.type };
}

// 单测专用:清空槽位与探针(序号不回退,gen_side 原因按序号比较)
export function _resetGenLifecycleForTests() {
  mainSlot = null;
  sideSlot = null;
  probe = DEFAULT_PROBE;
}
