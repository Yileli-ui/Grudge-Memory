// 记恶自己的底层读写(设计 D5 十三):按楼号与 swipe 显式读写 message 变量,只动 grudge_data、
// grudge_brief、grudge_seed 三个键,写前按 Expect 同步核对,统一经 persistChat 保存。
// v7 与面板共用;不经酒馆助手的变量接口(它只写当前 swipe、带 1 秒防抖保存),不重绘楼层
// (唯一例外:旧宏标记新加且美化启用时请求一次该楼重绘)。
// 宿主能力全部经 createFloorIo(deps) 注入,不 import status_logic.js(评审 R3-F12):
//   getContext()、reportIncident、reportIncidentMerged、isChatSaving()、syncWorldBook()、
//   emitEvent(name, payload)(eventSource.emit,不 await)、statusBodyFor(msgId)、getPanelMode();
//   可选:isBeautifyEnabled()、redrawFloor(msgId)、dispatch(name, detail)(缺省 window 事件)、
//   getStatusBodyKey()(状态正则配置指纹,格归属判定的缓存键,与 runner、commit 同一口径)、
//   saveWaitMs、savePollMs、deferPollMs、deferMaxMs(单测缩短等待)。
// 写入的 Expect 必须带 chatId(D5 十三 1 的必核项):漏传时按 invalid_input 拒绝,免得 await
// 之后写进另一个聊天里同楼号的那一楼。楼号接受数字或数字串(面板从 DOM 的 mesid 读到的是串),
// 入口统一数字化,不是非负整数按 invalid_input 拒绝。
// 格归属判定与概览有效性用 lineage.classifySlot、lineage.readSeed、brief.isBriefValid(静态引用,
// 都是没有顶层副作用的纯模块,status_logic 本来就静态加载它们):deps 里给了就用 deps 的(U12 可注入同一实现,
// 单测注入替身);deps.judgeLoader 只供单测模拟"判定函数加载失败"。判定函数缺席时一律不删数据、不写种子。
import { ensureSwipeVariables } from "../status_safety.js";
import { classifySlot as lineageClassifySlot, readSeed as lineageReadSeed } from "./lineage.js";
import { isBriefValid as briefIsBriefValid } from "./modules/brief.js";

export const SAVE_WAIT_MS = 60000;
export const SAVE_POLL_MS = 50;
// 右划生成窗口里推迟的保存:每隔多久看一次窗口关了没有、最多等多久(与主槽失效同为 10 分钟)
export const DEFER_POLL_MS = 500;
export const DEFER_MAX_MS = 10 * 60 * 1000;
const INCIDENT_WINDOW_MS = 10 * 60 * 1000;
const MARKER_RE = /\{\{GRUDGE_STATUS::\d+\}\}/g;
const JUDGE_KEYS = Object.freeze(["classifySlot", "readSeed", "isBriefValid"]);
// 缺省判定函数:lineage 与 brief 的真实现
const DEFAULT_JUDGE = Object.freeze({
  classifySlot: lineageClassifySlot,
  readSeed: lineageReadSeed,
  isBriefValid: briefIsBriefValid,
});

// 与 deps.judgeLoader 同形的缺省加载结果(给想显式走加载路径的调用方)
export async function defaultJudgeLoader() {
  return { ...DEFAULT_JUDGE, errors: [] };
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function curSwipe(m) {
  const n = Number(m?.swipe_id);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// 右划生成窗口:ST 先把 swipe_id 指到还没开格的新下标,回复落地才补格
function inPendingWindow(m) {
  return (
    !!m && Array.isArray(m.swipes) && m.swipes.length > 0 && curSwipe(m) >= m.swipes.length
  );
}

// Expect 里的引用可能是 WeakRef(D0 七 一 5)
function deref(v) {
  return v && typeof v.deref === "function" ? v.deref() : v;
}

// 楼号数字化:数字或数字串;null、空串、布尔等一律无效(Number(null) 为 0,会写到第 0 楼)
function toIndex(v) {
  let n = NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && v.trim() !== "") n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// 该格变量对象(不拷贝);对象形态的 variables 按下标键读,与酒馆助手的兼容规则一致
export function readFloorSlot(chat, idx, swipeId) {
  const m = Array.isArray(chat) ? chat[idx] : undefined;
  if (!m || typeof m !== "object") return null;
  const k = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
  const vars = m.variables;
  if (!Array.isArray(vars) && !isPlainObject(vars)) return null;
  const entry = vars[k];
  return isPlainObject(entry) ? entry : null;
}

export function createFloorIo(deps = {}) {
  const saveState = { unsaved: false, lastOkAt: null, lastCode: null, chatId: null };
  const waitMs = Number.isFinite(deps.saveWaitMs) ? deps.saveWaitMs : SAVE_WAIT_MS;
  const pollMs = Number.isFinite(deps.savePollMs) ? deps.savePollMs : SAVE_POLL_MS;
  const deferPollMs = Number.isFinite(deps.deferPollMs) ? deps.deferPollMs : DEFER_POLL_MS;
  const deferMaxMs = Number.isFinite(deps.deferMaxMs) ? deps.deferMaxMs : DEFER_MAX_MS;

  const safe = (fn, dflt = undefined) => {
    try {
      return fn();
    } catch (e) {
      return dflt;
    }
  };
  const getCtx = () => safe(() => deps.getContext?.() ?? null, null);
  const chatIdOf = (ctx) => (ctx ? ctx.chatId ?? safe(() => ctx.getCurrentChatId?.()) ?? null : null);
  const isSaving = () => !!safe(() => deps.isChatSaving?.(), false);
  const sleep = (ms) =>
    new Promise((r) => {
      const t = setTimeout(r, ms);
      t?.unref?.();
    });

  function dispatch(name, detail) {
    if (typeof deps.dispatch === "function") {
      safe(() => deps.dispatch(name, detail));
      return;
    }
    try {
      if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
        globalThis.dispatchEvent(new CustomEvent(name, { detail }));
      }
    } catch (e) {
      /* 事件派发失败不影响写入 */
    }
  }

  function report(module, key, reason, extra) {
    safe(() => {
      if (typeof deps.reportIncidentMerged === "function") {
        deps.reportIncidentMerged(module, key, INCIDENT_WINDOW_MS, reason, "", extra);
      } else {
        deps.reportIncident?.(module, reason, "", extra);
      }
    });
  }

  // ---- 判定函数(见文件头)----
  const judge = {};
  for (const k of JUDGE_KEYS) judge[k] = typeof deps[k] === "function" ? deps[k] : null;
  const judgeMissing = () => JUDGE_KEYS.filter((k) => !judge[k]);
  let judgeReady = Promise.resolve();
  if (judgeMissing().length && typeof deps.judgeLoader !== "function") {
    for (const k of JUDGE_KEYS) if (!judge[k]) judge[k] = DEFAULT_JUDGE[k];
  } else if (judgeMissing().length) {
    const loader = deps.judgeLoader;
    judgeReady = Promise.resolve()
      .then(() => loader())
      .then(
        (got) => {
          for (const k of JUDGE_KEYS) {
            if (!judge[k] && typeof got?.[k] === "function") judge[k] = got[k];
          }
          if (Array.isArray(got?.errors) && got.errors.length) {
            safe(() =>
              deps.reportIncident?.("v7_load", "floor_io 判定函数加载失败", "", {
                errors: got.errors,
                pipeline: "v7",
              }),
            );
          }
        },
        (e) =>
          safe(() =>
            deps.reportIncident?.("v7_load", "floor_io 判定函数加载失败", "", {
              errors: [{ what: "loader", error: String(e?.message || e) }],
              pipeline: "v7",
            }),
          ),
      );
  }
  // 格归属判定的清洗口径与配置指纹(D5 八 3 (7)):bodyKey 与 commit.readHost 同一写法,缓存条目彼此通用
  function clsOptsFor(msgId) {
    const bodyOf = safe(() => deps.statusBodyFor?.(msgId));
    const key = safe(() => deps.getStatusBodyKey?.(), null);
    return typeof key === "string" && key ? { bodyOf, bodyKey: `cfg:${key}` } : { bodyOf };
  }

  // 同步路径上判定函数还没就位时只报一次,不删不写
  let judgeWarned = false;
  function judgeUnavailable(where) {
    if (judgeWarned) return;
    judgeWarned = true;
    report("status_write", "judge_unavailable", "格归属判定函数未就位,本次不清理不写种子", {
      where,
      missing: judgeMissing(),
      pipeline: "v7",
    });
  }

  function isLatestAiFloor(chat, msgId) {
    if (!Array.isArray(chat)) return false;
    for (let i = chat.length - 1; i >= 0; i--) {
      const m = chat[i];
      if (m && typeof m === "object" && m.is_user !== true) return i === msgId;
    }
    return false;
  }

  function syncWorldBook() {
    try {
      const p = deps.syncWorldBook?.();
      if (p && typeof p.catch === "function") {
        p.catch((e) =>
          report("status_write", "worldbook", "世界书同步出错", { error: String(e?.message || e) }),
        );
      }
    } catch (e) {
      report("status_write", "worldbook", "世界书同步出错", { error: String(e?.message || e) });
    }
  }

  // 同步段内的逐项核对(D5 十三 1);通过时返回 {ok:true, ctx, chat, m, chatId}。
  // msgId 由调用方经 toIndex 数字化过(无效为 null)
  function checkTarget({ msgId, swipeId, expect = {}, reason, incidentModule }) {
    const ctx = getCtx();
    const chatId = chatIdOf(ctx);
    const chat = ctx?.chat;
    const fail = (code, detail = null) => {
      report(incidentModule || "status_write", `${chatId ?? ""}|${code}`, `写入被拒:${code}`, {
        msg_id: msgId ?? null,
        swipe_id: swipeId ?? null,
        reason: reason ?? null,
        code,
        detail,
        pipeline: "v7",
      });
      return { ok: false, code };
    };
    const ex = isPlainObject(expect) ? expect : {};
    // chatId 必填:await 之后切了聊天,同楼号可能是另一个聊天里的楼
    if (ex.chatId === undefined) return fail("invalid_input", "chat_id");
    if ((ex.chatId ?? null) !== chatId) return fail("chat_changed");
    if (msgId === null) return fail("invalid_input", "msg_id");
    const m = Array.isArray(chat) ? chat[msgId] : undefined;
    if (!m || typeof m !== "object" || m.is_user === true) return fail("floor_missing");
    if (ex.msgRef !== undefined && ex.msgRef !== null && deref(ex.msgRef) !== m) {
      return fail("floor_moved");
    }
    if (!Number.isInteger(swipeId) || swipeId < 0) return fail("invalid_input", "swipe_id");
    const len = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.length : 1;
    if (swipeId >= len) {
      return fail(swipeId === curSwipe(m) && inPendingWindow(m) ? "pending_slot" : "swipe_changed");
    }
    // slotRef 提供了(包括 null)就按对象身份核对:null 表示"此刻没有 grudge_data"
    if (Object.hasOwn(ex, "slotRef") && ex.slotRef !== undefined) {
      const cur = readFloorSlot(chat, msgId, swipeId)?.grudge_data ?? null;
      const want = ex.slotRef === null ? null : deref(ex.slotRef) ?? {};
      if (cur !== want) return fail("data_changed");
    }
    return { ok: true, ctx, chat, m, chatId };
  }

  // 追加旧宏标记;返回是否新加。先去掉别的楼号的旧标记(删中间楼后楼号变了),与 v6 同写法。
  // 当前格以 mes 为准(酒馆 syncMesToSwipe 是把 mes 抄进 swipes,ST script.js:6896):只改了 mes
  // 的编辑(其他扩展只改 mes 的清理)不能被 swipes 里的旧正文顶回去;结果同时写回 mes 与 swipes。
  // 不在屏上的格只有 swipes 一份
  function appendMarker(m, msgId, swipeId) {
    const tag = `{{GRUDGE_STATUS::${msgId}}}`;
    const hasSwipes = Array.isArray(m.swipes) && m.swipes.length > 0;
    const isCur = swipeId === curSwipe(m);
    const body = isCur && typeof m.mes === "string" ? m.mes : hasSwipes ? m.swipes[swipeId] : undefined;
    if (typeof body !== "string" || body.includes(tag)) return false;
    const next = body.replace(MARKER_RE, "").trimEnd() + `\n\n${tag}`;
    if (hasSwipes) m.swipes[swipeId] = next;
    if (isCur) m.mes = next;
    return true;
  }

  function maybeRedraw(m, msgId, swipeId) {
    const mode = safe(() => deps.getPanelMode?.(), "both") ?? "both";
    if (mode !== "legacy" && mode !== "both") return;
    if (safe(() => deps.isBeautifyEnabled?.(), false) !== true) return;
    // 不在屏上的格改了正文也看不见,不必重绘
    if (swipeId !== curSwipe(m)) return;
    try {
      const p = deps.redrawFloor?.(msgId);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {
      /* 重绘失败不影响数据 */
    }
  }

  // ---- 右划生成窗口里推迟的保存 ----
  // 越界的 swipe_id 不能落盘(ST 自己在此期间也取消防抖保存),但推迟不等于完成:右划失败回退时
  // 酒馆不保存(ST script.js:10073-10094),这次改动会只留在内存里。所以推迟时置未保存、派发
  // save_state,窗口关闭后自动补存一次;U12 也可在 GENERATION_ENDED、GENERATION_STOPPED、
  // MESSAGE_SWIPED 时调 flushDeferredSave 提前补存。补存成功才清未保存
  let deferredSave = null; // {chatId, since, timer}
  const lastInPending = (c) =>
    Array.isArray(c?.chat) && c.chat.length > 0 && inPendingWindow(c.chat[c.chat.length - 1]);

  function dropDeferred() {
    if (deferredSave?.timer) clearTimeout(deferredSave.timer);
    deferredSave = null;
  }

  function armDeferred() {
    const d = deferredSave;
    if (!d || d.timer) return;
    d.timer = setTimeout(() => {
      d.timer = null;
      if (deferredSave !== d) return;
      Promise.resolve(checkDeferred(d)).catch(() => {});
    }, deferPollMs);
    d.timer?.unref?.();
  }

  function markDeferred(chatId) {
    const already = saveState.unsaved && saveState.lastCode === "deferred" && saveState.chatId === chatId;
    saveState.unsaved = true;
    saveState.lastCode = "deferred";
    saveState.chatId = chatId;
    // 同一段推迟里的多次写入只派发一次
    if (!already) dispatch("grudge:save_state", { unsaved: true, code: "deferred" });
    if (!deferredSave || deferredSave.chatId !== chatId) {
      dropDeferred();
      deferredSave = { chatId, since: Date.now(), timer: null };
    }
    armDeferred();
    return { ok: true, code: "deferred" };
  }

  // 窗口关了就补存;还开着就接着等(到上限放弃,未保存灯留着供"重试保存");切了聊天就作罢
  function checkDeferred(d) {
    const ctx = getCtx();
    if (chatIdOf(ctx) !== d.chatId) {
      dropDeferred();
      report("status_save", `${d.chatId ?? ""}|chat_changed`, "补存前聊天已切换,改动随旧聊天丢弃", {
        pipeline: "v7",
        deferred: true,
      });
      // 未保存灯只对当前聊天有意义
      if (saveState.unsaved && saveState.chatId === d.chatId) {
        saveState.unsaved = false;
        saveState.lastCode = "chat_changed";
        dispatch("grudge:save_state", { unsaved: false, code: "chat_changed" });
      }
      return { ok: false, code: "chat_changed" };
    }
    if (lastInPending(ctx)) {
      if (Date.now() - d.since >= deferMaxMs) {
        dropDeferred();
        report("status_save", `${d.chatId ?? ""}|deferred_timeout`, "右划生成窗口长时间未关闭,补存放弃", {
          pipeline: "v7",
        });
        return { ok: false, code: "deferred_timeout" };
      }
      armDeferred();
      return { ok: true, code: "deferred" };
    }
    dropDeferred();
    return persistChat({ chatId: d.chatId });
  }

  // 有推迟的保存时立即核对一次(窗口已关就补存);没有时返回 null
  function flushDeferredSave() {
    const d = deferredSave;
    if (!d) return Promise.resolve(null);
    if (d.timer) {
      clearTimeout(d.timer);
      d.timer = null;
    }
    return Promise.resolve(checkDeferred(d));
  }

  // 统一保存:先等酒馆当前的保存结束再 saveChat。酒馆 saveChatConditional 在已有保存进行
  // 超过 1 秒时会静默放弃(ST script.js:9412-9418),前置等待就是为了避开它;等待结束时,
  // 在本次改动之前开始的保存都已完成,之后任何一次保存都包含本次改动
  async function persistChat({ chatId } = {}) {
    const ctx0 = getCtx();
    const startId = chatId !== undefined ? chatId ?? null : chatIdOf(ctx0);
    const chatChanged = () => {
      report("status_save", `${startId ?? ""}|chat_changed`, "保存前聊天已切换,改动随旧聊天丢弃", {
        pipeline: "v7",
      });
      saveState.lastCode = "chat_changed";
      return { ok: false, code: "chat_changed" };
    };
    const markUnsaved = (code, detail) => {
      saveState.unsaved = true;
      saveState.lastCode = code;
      saveState.chatId = startId;
      dispatch("grudge:save_state", { unsaved: true, code });
      report("status_save", `${startId ?? ""}|${code}`, "聊天保存未确认", { pipeline: "v7", detail });
      return { ok: false, code };
    };
    // 右划生成窗口里不保存,改为推迟(见上)
    const deferred = (c) => (lastInPending(c) ? markDeferred(startId) : null);
    if (chatIdOf(ctx0) !== startId) return chatChanged();
    const d0 = deferred(ctx0);
    if (d0) return d0;
    const deadline = Date.now() + waitMs;
    while (isSaving()) {
      if (Date.now() >= deadline) return markUnsaved("timeout", null);
      await sleep(pollMs);
      if (chatIdOf(getCtx()) !== startId) return chatChanged();
    }
    const ctx = getCtx();
    if (chatIdOf(ctx) !== startId) return chatChanged();
    const d1 = deferred(ctx);
    if (d1) return d1;
    try {
      await ctx.saveChat();
    } catch (e) {
      return markUnsaved("error", String(e?.message || e));
    }
    // 这次保存已含之前推迟的改动
    if (deferredSave && deferredSave.chatId === startId) dropDeferred();
    saveState.unsaved = false;
    saveState.lastOkAt = Date.now();
    saveState.lastCode = "saved";
    saveState.chatId = startId;
    dispatch("grudge:save_state", { unsaved: false, code: "saved" });
    return { ok: true, code: "saved" };
  }

  // grudgeData / brief / seed:undefined 不动,null 删除,对象写入
  async function writeFloorSnapshot({
    msgId,
    swipeId,
    expect = {},
    grudgeData,
    brief,
    seed,
    reason,
    marker = false,
    save = true,
    emit = true,
    incidentModule,
  } = {}) {
    msgId = toIndex(msgId);
    const chk = checkTarget({ msgId, swipeId, expect, reason, incidentModule });
    if (!chk.ok) return chk;
    const bad = (v) => v !== undefined && v !== null && !isPlainObject(v);
    if (bad(grudgeData) || bad(brief) || bad(seed)) {
      report(
        incidentModule || "status_write",
        `${chk.chatId ?? ""}|invalid_input`,
        "写入被拒:数据不是对象",
        { msg_id: msgId, swipe_id: swipeId, reason: reason ?? null, pipeline: "v7" },
      );
      return { ok: false, code: "invalid_input" };
    }
    const { chat, m, chatId } = chk;
    const vars = ensureSwipeVariables(m, swipeId);
    const prev = isPlainObject(vars[swipeId]) ? vars[swipeId] : {};
    const oldData = prev.grudge_data;
    // 换一个新的格对象:面板按对象身份判断数据变化;该格其他变量原样带过去
    const next = { ...prev };
    const put = (key, v) => {
      if (v === undefined) return;
      if (v === null) delete next[key];
      else next[key] = v;
    };
    put("grudge_data", grudgeData);
    put("grudge_brief", brief);
    put("grudge_seed", seed);
    vars[swipeId] = next;

    if (marker && appendMarker(m, msgId, swipeId)) maybeRedraw(m, msgId, swipeId);

    if (emit) {
      if (isLatestAiFloor(chat, msgId)) syncWorldBook();
      // 与 v6 同载荷(多带 oldData);不 await,监听方出错不影响写入
      if (isPlainObject(grudgeData)) {
        const p = safe(() =>
          deps.emitEvent?.("GRUDGE_VARIABLE_UPDATE_ENDED", {
            type: reason,
            messageId: msgId,
            oldData,
            newData: grudgeData,
            timestamp: Date.now(),
          }),
        );
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
      dispatch("grudge:status_updated", { msgId, swipeId, reason });
    }

    if (!save) return { ok: true, code: "not_saved" };
    // 右划生成窗口里 persistChat 推迟保存并置未保存(见上)
    const res = await persistChat({ chatId });
    return { ok: true, code: res.code };
  }

  // 生成结束时的非破坏性清理:只删判定为克隆的 grudge_data 与 grudge_seed、无效的 grudge_brief。
  // keepData 为真(续写)时不删 grudge_data。同步返回 {changed, removed, saving}
  // (saving 为保存的 Promise,调用方可不等)
  function clearClonedSlot({ msgId, swipeId, keepData = false } = {}) {
    const none = { changed: false, removed: [], saving: null };
    msgId = toIndex(msgId);
    if (msgId === null) return none;
    const ctx = getCtx();
    const chat = ctx?.chat;
    const m = Array.isArray(chat) ? chat[msgId] : undefined;
    if (!m || typeof m !== "object" || m.is_user === true) return none;
    const sw = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
    const len = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.length : 1;
    if (sw < 0 || sw >= len) return none;
    const entry = readFloorSlot(chat, msgId, sw);
    if (!entry) return none;
    if (!judge.classifySlot || !judge.readSeed) {
      judgeUnavailable("clearClonedSlot");
      return none;
    }
    let cls;
    try {
      cls = judge.classifySlot(chat, msgId, sw, clsOptsFor(msgId));
    } catch (e) {
      report("status_write", `${chatIdOf(ctx) ?? ""}|classify`, "格归属判定出错", {
        msg_id: msgId,
        swipe_id: sw,
        error: String(e?.message || e),
        pipeline: "v7",
      });
      return none;
    }
    const removed = [];
    if (!keepData && cls?.kind === "clone" && entry.grudge_data !== undefined) {
      removed.push("grudge_data");
    }
    let seedOk = null;
    if (entry.grudge_seed !== undefined) {
      // readSeed 出错时按"有效"处理:判不准就不删
      seedOk = safe(() => judge.readSeed(chat, msgId, sw), entry.grudge_seed);
      if (!seedOk) removed.push("grudge_seed");
    }
    // 概览有效性函数不在时不动概览
    if (entry.grudge_brief !== undefined && judge.isBriefValid) {
      const b = entry.grudge_brief;
      let valid = !!safe(() => judge.isBriefValid(b, cls), true);
      // 楼层管理器清空的格保留概览:cleared 种子只由本格自己的清空写入,它的 floor_uid 就是本格的
      if (!valid && seedOk?.kind === "cleared" && isPlainObject(b) && b.to && b.to === seedOk.floor_uid) {
        valid = true;
      }
      if (!valid) removed.push("grudge_brief");
    }
    if (!removed.length) return none;
    const vars = ensureSwipeVariables(m, sw);
    const next = { ...(isPlainObject(vars[sw]) ? vars[sw] : {}) };
    for (const k of removed) delete next[k];
    vars[sw] = next;
    dispatch("grudge:status_updated", { msgId, swipeId: sw, reason: "clone_cleared" });
    const saving = persistChat({ chatId: chatIdOf(ctx) });
    return { changed: true, removed, saving };
  }

  // 该格没有自有快照时写入种子(swipe、regenerate);cleared 种子由 commit 经 writeFloorSnapshot 写
  async function writeSeed({ msgId, swipeId, expect = {}, seed, reason = "swipe_seed" } = {}) {
    msgId = toIndex(msgId);
    if (
      msgId === null ||
      !isPlainObject(seed) ||
      !seed.floor_uid ||
      seed.v === undefined ||
      !seed.pipeline ||
      seed.rev === undefined
    ) {
      return { ok: false, code: "invalid_input" };
    }
    // 生成结束回调里调用:等判定函数就位(通常早已就位),其后到写入之间没有 await
    await judgeReady;
    if (!judge.classifySlot) {
      judgeUnavailable("writeSeed");
      return { ok: false, code: "not_ready" };
    }
    const ctx = getCtx();
    const chat = ctx?.chat;
    const m = Array.isArray(chat) ? chat[msgId] : undefined;
    if (m && typeof m === "object" && Number.isInteger(swipeId) && readFloorSlot(chat, msgId, swipeId)) {
      let cls = null;
      try {
        cls = judge.classifySlot(chat, msgId, swipeId, clsOptsFor(msgId));
      } catch (e) {
        // 判不准时不写:种子会在该格第一次抽取时被消费,误写会把错的楼级 id 带进快照
        return { ok: false, code: "not_ready" };
      }
      if (cls?.kind === "own") return { ok: false, code: "has_snapshot" };
    }
    return writeFloorSnapshot({ msgId, swipeId, expect, seed, reason, marker: false });
  }

  // 两格变量整体互换(面板自校验的错位自动对齐,D7 五 3)。两格是否互相匹配由调用方
  // (panel_data.selfCheck)判定;这里只核对楼与两格快照都没变:expect.slotRef 核对 a 格、
  // expect.slotRefB 核对 b 格的 grudge_data 对象身份(评审 R2-m8),提供了才比
  async function realignSwipeVariables({ msgId, a, b, expect = {} } = {}) {
    msgId = toIndex(msgId);
    const ex = isPlainObject(expect) ? expect : {};
    const { slotRefB, ...exA } = ex;
    const chk = checkTarget({
      msgId,
      swipeId: a,
      expect: exA,
      reason: "realign",
      incidentModule: "status_swipe_align",
    });
    if (!chk.ok) return chk;
    const { m, chat, chatId } = chk;
    const len = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.length : 1;
    if (!Number.isInteger(b) || b < 0 || b >= len || a === b) return { ok: false, code: "invalid_input" };
    if (slotRefB !== undefined) {
      const cur = readFloorSlot(chat, msgId, b)?.grudge_data ?? null;
      const want = slotRefB === null ? null : deref(slotRefB) ?? {};
      if (cur !== want) {
        report("status_swipe_align", `${chatId ?? ""}|data_changed`, "写入被拒:data_changed", {
          msg_id: msgId,
          swipe_id: b,
          reason: "realign",
          code: "data_changed",
          pipeline: "v7",
        });
        return { ok: false, code: "data_changed" };
      }
    }
    const vars = ensureSwipeVariables(m, Math.max(a, b));
    const va = vars[a];
    vars[a] = vars[b];
    vars[b] = va;
    report("status_swipe_align", `${chatId ?? ""}|hash_realign`, "正文与变量错位,已交换两格变量", {
      msg_id: msgId,
      a,
      b,
      pipeline: "v7",
    });
    if (isLatestAiFloor(chat, msgId)) syncWorldBook();
    dispatch("grudge:status_updated", { msgId, swipeId: curSwipe(m), reason: "realign" });
    const res = await persistChat({ chatId });
    return { ok: true, code: res.code };
  }

  // 批量写入(向后传播、组撤销、回滚准备)逐楼以 save:false、emit:false 写完后调用一次:
  // 世界书同步一次、派发一次汇总的 status_updated、保存一次
  async function finishBatch({ chatId, msgIds = [], reason, group = null } = {}) {
    const ctx = getCtx();
    if (chatId !== undefined && chatIdOf(ctx) !== (chatId ?? null)) {
      return { ok: false, code: "chat_changed" };
    }
    const ids = [...new Set((Array.isArray(msgIds) ? msgIds : []).map(toIndex).filter((v) => v !== null))];
    if (ids.some((id) => isLatestAiFloor(ctx?.chat, id))) syncWorldBook();
    dispatch("grudge:status_updated", { reason, group, msgIds: ids });
    return persistChat({ chatId: chatId === undefined ? chatIdOf(ctx) : chatId });
  }

  // deferred:有一次推迟的保存还在等右划生成窗口关闭
  function getSaveState() {
    return { ...saveState, deferred: !!deferredSave };
  }

  return {
    writeFloorSnapshot,
    readFloorSlot,
    clearClonedSlot,
    writeSeed,
    realignSwipeVariables,
    persistChat,
    getSaveState,
    finishBatch,
    flushDeferredSave,
    // 判定函数就位(加载完成或失败)时兑现;单测与 U12 初始化可以先等它
    ready: () => judgeReady,
  };
}
