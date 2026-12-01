// v7 执行流程(设计 D5 二、D5 二-乙、D0 七 三):血统重算的自动抽取 runExtract、指令预览、模块初始化、
// GC 预览与提示词预览。只调用副模型与引擎,写入交给 floor_io,预览令牌交给 commit(同一实例)。
// 宿主能力全部经 createV7Runner(deps) 注入(D0 七 六),不 import status_logic.js;本文件没有顶层副作用。
// deps 除设计列出的各项外可带:commit(createV7Commit 的实例;不给时自建一个,令牌只在这个实例里可见)、
// isMasterEnabled()、isFloorWriteBlocked(不给时用 commit 的闸门)、engine(单测替身)。
import { hashText, normalizeFloorBody, toStatusView } from "../utils.js";
import { CORE_ROOTS, ROOT_ALIASES, isPlainObject, parseAndGuardStatusDelta } from "../status_roots.js";
import { buildStatusMeta, captureFloorIdentity, verifyFloorIdentity } from "../status_safety.js";
import * as realEngine from "./engine.js";
import { ECHO_WARN_MIN_LINES, ECHO_WARN_RATIO, FORMAT_ATTEMPTS_V7, SIZE_WARN_BYTES } from "./engine.js";
import { locateOpsLines, parseOpsText } from "./ops_parser.js";
import { flattenJsonDelta } from "./flatten.js";
import { buildSubModelView } from "./view.js";
import { MODULE_INIT_TARGETS, appendRetryNotice, assembleGcMessages, assembleStatusMessages, opsTextForHistory } from "./prompt_v7.js";
import { V7_FAIL_CODES, buildRetryNoticeV7 } from "./retry_v7.js";
import {
  classifySlot,
  collectSkippedSeeds,
  currentSwipeId,
  findLineageBase,
  findLockSource,
  floorFingerprint,
  latestStatusFloor,
  readOwnSnapshot,
  readSeed,
  slotBody,
  slotSendDate,
  varsAt,
} from "./lineage.js";
import { allocateFloorUid, buildLockSet, computeBaseRound, metaBytes, utf8Bytes } from "./meta.js";
import { formatAway, migrateStamps, parseCharaSheets, parseOutfitLines, parseTimeline, parseWorldTime, renderStamps, supplementCharaSheets } from "./derive.js";
import { GOAL_CONST, cleanUserText, collectRoundInputs, effectiveLength, gateRecentGoals } from "../recent_goals.js";
import { MODULE_HOOKS } from "./modules/index.js";
import { buildBrief, firstAiFingerprint } from "./modules/brief.js";
import { projectGcView } from "../status_project.js";
import { TOKEN_TTL_MS, createV7Commit, createWriteGate, partialText, previewResult, readHost, slotIdentity, toIndex } from "./commit.js";

const GOAL_ROOT = "近期目标";
const PLACE_ROOT = "地点簿";
const FACTION_ROOT = "势力簿";
const BRIEF_KEY = "概览";
const RAW_REPORT_MAX = 12000;
const FAILURES_PER_CHAT = 5;
const RAW_TAIL_MAX = 500;
// 近期目标:同一聊天中副模型对本模块的写入连续 5 轮全部被拒,本会话报一次(D4 十七 3)
const GOAL_REJECT_STREAK = 5;
const MERGE_30_MIN = 30 * 60 * 1000;
const MERGE_6_H = 6 * 60 * 60 * 1000;
const MERGE_10_MIN = 10 * 60 * 1000;
// 【近两轮输出】:沿血统往回最多看 6 个状态楼,凑满两轮存有副模型输出的为止
const HISTORY_WANT = 2;
const HISTORY_SCAN_HOPS = 6;

// sync_end 的 result(D5 七 3)里算成功的
const OK_RESULTS = new Set(["written", "brief_only", "swipe_writeback", "unchanged", "preview"]);
// 进内存失败表的(D5 二 开头)
const FAILURE_RESULTS = new Set(["guard_failed", "api_failed", "exception", "stale"]);

// 身份核对与定位失败的中文原因(与 v6 的 STALE_REASON_TEXT 同口径)
const REASON_TEXT = Object.freeze({
  aborted: "已取消",
  blocked_master: "总开关已关",
  blocked_status_off: "状态功能已关",
  chat_changed: "聊天已切换",
  floor_missing: "目标楼已不存在",
  pending_slot: "该回复正在生成",
  pending: "该回复正在生成",
  swipe_gone: "原 swipe 已不存在",
  swipe_ambiguous: "原 swipe 无法唯一确定",
  body_changed: "目标楼正文已变化",
  slot_changed: "目标格的快照已被其他写入改变",
  empty_increment: "本轮没有新剧情",
  unchanged: "状态无变化",
  written: "已写入",
  brief_only: "只更新了概览",
  swipe_writeback: "已写回原回复",
  guard_failed: "本轮状态更新异常,已跳过(旧状态保留)",
  api_failed: "副模型请求失败",
  exception: "处理出错",
  engine: "处理出错",
  preview: "预览",
  not_v7: "本卡不是 v7",
});

function clone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v));
}

function deref(v) {
  return v && typeof v.deref === "function" ? v.deref() : v;
}

function safe(fn, dflt) {
  try {
    return fn();
  } catch (_e) {
    return dflt;
  }
}

function isAbort(err) {
  return err?.name === "AbortError";
}

function makeAbortError() {
  if (typeof DOMException !== "undefined") return new DOMException("请求已取消", "AbortError");
  const e = new Error("请求已取消");
  e.name = "AbortError";
  return e;
}

// RunResult(D0 七 一 2)
function runResult(result, code, reason, state = {}, extra = {}) {
  return {
    ok: OK_RESULTS.has(result),
    result,
    code: code ?? result,
    reason: reason ?? REASON_TEXT[code] ?? REASON_TEXT[result] ?? "",
    msgId: state.msgId ?? null,
    swipeId: state.swipeId ?? null,
    floorUid: state.floorUid ?? null,
    changes: extra.changes ?? [],
    dropped: extra.dropped ?? [],
    ...extra,
  };
}

// 正文里的时间轴、服饰行、角色档案块(D5 二 10)
function parseBodies(body) {
  return {
    timeline: safe(() => parseTimeline(body), null),
    outfits: safe(() => parseOutfitLines(body), null),
    sheets: safe(() => parseCharaSheets(body), null),
  };
}

// 档案块跨楼捡漏(2026-11-02 用户定,只看目标楼之前 20 条消息):code 模式下,前面 AI 楼正文里的 <chara_sheet> 块,
// 名字既不在底座角色档案里、也不在本楼自己块里的,补进本楼要抄的块。某一楼漏抄的档案以后重提任何一楼都能捡回来
function withSheetLookback(bodies, chat, msgId, baseData, registry) {
  if (registry?.charaSheetMode !== "code") return bodies;
  bodies.sheets = safe(() => supplementCharaSheets(chat, msgId, isPlainObject(baseData) ? baseData["角色档案"] : null, bodies.sheets), bodies.sheets);
  return bodies;
}

// 解析层的失败具体项(不带原文):{code, path}
function parseItems(parsed) {
  return (Array.isArray(parsed?.invalid) ? parsed.invalid : [])
    .filter((x) => x && x.code !== "over_limit")
    .map((x) => ({ code: x.code, path: typeof x.path === "string" ? x.path : undefined }));
}

// 松散模式认的区名:核心根、别名、已启用模块根、概览(D2 一)
function knownRootsOf(registry) {
  return [...CORE_ROOTS, ...Object.keys(ROOT_ALIASES), ...(registry?.activeModules ?? []), BRIEF_KEY];
}

// 两段式整次失败判定的第二步(D2 十三 3、4、7):路径解析层无效数由引擎预览给出
function judgeInvalid(parsed, pre, finishReason) {
  const st = parsed?.stats ?? {};
  const opLines = Number(st.opLines) || 0;
  if (opLines <= 0) return null;
  const pathInvalid = Number(pre?.invalidCount) || 0;
  const totalInvalid = (Number(st.invalid) || 0) + pathInvalid;
  const valid = Math.max(0, (Number(st.valid) || 0) - pathInvalid);
  let code = null;
  if (valid === 0) code = "all_invalid";
  else if (totalInvalid >= 3 && totalInvalid * 2 > opLines) code = "invalid_majority";
  if (!code) return null;
  if (finishReason === "length") code = "truncated";
  // 路径解析层的无效行(解析层的那些引擎也会原样记进 dropped,这里只取路径解析层的码,免得重复)
  const pathItems = (Array.isArray(pre?.dropped) ? pre.dropped : [])
    .filter((d) => d && d.layer === "parse" && PATH_LAYER_CODES.has(d.code))
    .map((d) => ({ code: d.code, path: d.path }));
  return { code, items: [...parseItems(parsed), ...pathItems] };
}

const PATH_LAYER_CODES = new Set(["unknown_root", "unknown_field", "bad_item_ref", "item_gone"]);

export function createV7Runner(deps = {}) {
  const host = readHost(deps);
  const engine = deps.engine ?? realEngine;
  const commit = deps.commit ?? createV7Commit(deps);
  const gate =
    typeof deps.isFloorWriteBlocked === "function"
      ? deps.isFloorWriteBlocked
      : typeof commit?.isFloorWriteBlocked === "function"
        ? commit.isFloorWriteBlocked
        : createWriteGate(deps, host);
  const failures = new Map();
  const goalStreak = new Map();
  const goalReported = new Set();

  const thinkingLevel = () => safe(() => deps.getThinkingLevel?.() ?? "off", "off");
  const contextData = () => safe(() => deps.getContextData?.(), null) ?? {};
  const throwIfAborted = (signal) => {
    if (typeof deps.throwIfStatusSyncAborted === "function") deps.throwIfStatusSyncAborted(signal);
    else if (signal?.aborted || !host.masterOn()) throw makeAbortError();
  };
  const toast = (text, level = "info") => safe(() => deps.toastText?.(text, level));
  const toYaml = (obj) => {
    try {
      if (typeof deps.objectToYaml === "function") return deps.objectToYaml(obj);
    } catch (_e) {
      /* 退回 JSON */
    }
    return JSON.stringify(obj ?? {}, null, 2);
  };
  const statusSettings = () => safe(() => deps.getStatusSettings?.(), null) ?? {};

  // ---- 失败表(D7 八 1:内存,每聊天最多 5 条,新的在前)----
  // 记在请求所属的聊天名下;楼指纹只在那个聊天仍是当前聊天时才取(否则楼号指的是另一个聊天的楼)
  function recordFailure(chatId, { msgId, swipeId, result, reason, code, finishReason, rawTail }) {
    const key = String(chatId ?? "");
    const list = failures.get(key) ?? [];
    const { chat, chatId: curChatId } = host.env();
    const here = (curChatId ?? null) === (chatId ?? null);
    const floorFp = here && Number.isInteger(msgId) && chat[msgId] ? safe(() => floorFingerprint(chat, msgId, swipeId, host.cls), "") : "";
    list.unshift({
      floorFp,
      msgId: msgId ?? null,
      swipeId: swipeId ?? null,
      result,
      reason: reason ?? "",
      code: code ?? result,
      finish_reason: finishReason ?? null,
      ts: Date.now(),
      rawTail: String(rawTail ?? "").slice(-RAW_TAIL_MAX),
    });
    failures.set(key, list.slice(0, FAILURES_PER_CHAT));
    host.dispatch("grudge:failure_recorded", { chatId: chatId ?? null, msgId: msgId ?? null });
  }

  function getRecentFailures(chatId) {
    return (failures.get(String(chatId ?? "")) ?? []).map((x) => ({ ...x }));
  }

  // ---- 事故上报的公共 extra(D4 十七 7:pipeline、实际发出的思考参数、结束原因)----
  function incidentExtraOf(run, msgId, flow) {
    return (extra = {}) => ({
      msg_id: msgId,
      channel: "status",
      directive: flow === "directive",
      flow,
      thinking: run.thinking,
      sent_thinking: run.meta?.sent_thinking ?? null,
      finish_reason: run.meta?.finish_reason ?? null,
      pipeline: "v7",
      ...extra,
    });
  }

  // ---- 格式尝试循环(D5 二 13):最多 3 次;第 2、3 次在同一份 baseMessages 末尾接上次失败的重试说明 ----
  async function formatLoop({ baseMessages, signal, run, incExtra, parseOpts, engineCheck, flow, anyModule }) {
    let lastFailure = null;
    let lastText = "";
    for (let attempt = 1; attempt <= FORMAT_ATTEMPTS_V7; attempt++) {
      run.attempt = attempt;
      throwIfAborted(signal);
      const msgs = attempt === 1 || !lastFailure ? baseMessages : appendRetryNotice(baseMessages, buildRetryNoticeV7({ ...lastFailure, anyModule }));
      run.lastMessages = msgs;
      const api = await deps.requestStatusCompletion(msgs, { signal, thinkingLevel: run.thinking, run, incidentExtra: incExtra });
      if (!api || api.ok !== true) return { kind: "api_failed", api, attempt };
      run.meta = api.meta ?? {};
      const text = typeof run.meta.text === "string" ? run.meta.text : "";
      lastText = text;
      const finish = run.meta.finish_reason ?? null;
      throwIfAborted(signal);
      if (finish === "length") {
        host.report("status_truncated", `[尝试${attempt}/${FORMAT_ATTEMPTS_V7}] 输出达到长度上限`, text, incExtra({
          attempt,
          usage: run.meta.usage ?? null,
          max_output: safe(() => deps.getStatusMaxOutput?.(), null),
        }));
      }
      const parsed = parseOpsText(text, { ...parseOpts, finishReason: finish });
      if (parsed.error) {
        host.report("status_guard", `[尝试${attempt}/${FORMAT_ATTEMPTS_V7}] ${V7_FAIL_CODES.engine}`, text.slice(0, RAW_REPORT_MAX), incExtra({ code: "engine", attempt, kind: flow }));
        host.report("status_exception", String(parsed.error).slice(0, 500), "", incExtra({ kind: "engine", attempt, stage: "parse" }));
        lastFailure = { code: "engine", items: [] };
        continue;
      }
      if (!parsed.ok) {
        const code = parsed.failCode ?? "no_block";
        host.report("status_guard", `[尝试${attempt}/${FORMAT_ATTEMPTS_V7}] ${V7_FAIL_CODES[code] ?? code}`, text.slice(0, RAW_REPORT_MAX), incExtra({
          code,
          attempt,
          kind: flow,
          reasoning_tokens: run.meta.usage?.reasoning_tokens ?? null,
        }));
        lastFailure = { code, items: parseItems(parsed), jsonGuard: parsed.jsonGuard ?? null };
        continue;
      }
      const pre = engineCheck(parsed);
      if (!pre || pre.ok !== true) {
        host.report("status_guard", `[尝试${attempt}/${FORMAT_ATTEMPTS_V7}] ${V7_FAIL_CODES.engine}`, text.slice(0, RAW_REPORT_MAX), incExtra({ code: "engine", attempt, kind: flow }));
        host.report("status_exception", String(pre?.error ?? "引擎未返回结果").slice(0, 500), String(pre?.stack ?? "").slice(0, 1500), incExtra({
          kind: "engine",
          attempt,
          message: String(pre?.error ?? "").slice(0, 500),
        }));
        lastFailure = { code: "engine", items: [] };
        continue;
      }
      const bad = judgeInvalid(parsed, pre, finish);
      if (bad) {
        host.report("status_guard", `[尝试${attempt}/${FORMAT_ATTEMPTS_V7}] ${V7_FAIL_CODES[bad.code] ?? bad.code}`, text.slice(0, RAW_REPORT_MAX), incExtra({ code: bad.code, attempt, kind: flow }));
        lastFailure = bad;
        continue;
      }
      return { kind: "ok", parsed, pre, text, finish, attempt };
    }
    return { kind: "guard_failed", lastFailure, text: lastText, attempt: FORMAT_ATTEMPTS_V7 };
  }

  function saveBadRaw(text) {
    if (typeof deps.saveLastBadRaw === "function") return safe(() => deps.saveLastBadRaw(text));
    safe(() => globalThis.localStorage?.setItem?.("grudge_last_bad_status_raw", String(text ?? "")));
  }

  // ---- 【系统计算】与模块视图裁剪的输入 ----
  function moduleSelections({ registry, baseData, baseMeta, R, plotText, fullModule = null }) {
    const active = registry.activeModules ?? [];
    const rowsOf = (m) => (isPlainObject(baseData?.[m]) ? baseData[m] : {});
    const sysOf = (m) => (isPlainObject(baseMeta?.rows?.[m]) ? baseMeta.rows[m] : {});
    const allOf = (m) => ({ full: new Set(Object.keys(rowsOf(m)).filter((k) => !k.startsWith("_"))), others: [], matchedKey: null });
    let placeSel = null;
    let factionSel = null;
    const moduleLines = {};
    if (active.includes(PLACE_ROOT)) {
      const currentPlace = baseData?.世界?.当前地点 ?? null;
      placeSel =
        fullModule === PLACE_ROOT
          ? { ...allOf(PLACE_ROOT), matchedKey: safe(() => MODULE_HOOKS[PLACE_ROOT].selectForView({ rows: rowsOf(PLACE_ROOT), sysRows: sysOf(PLACE_ROOT), R, plotText, currentPlace }).matchedKey, null) }
          : safe(() => MODULE_HOOKS[PLACE_ROOT].selectForView({ rows: rowsOf(PLACE_ROOT), sysRows: sysOf(PLACE_ROOT), R, plotText, currentPlace }), null);
      moduleLines[PLACE_ROOT] = safe(
        () => MODULE_HOOKS[PLACE_ROOT].calcLines({ rows: rowsOf(PLACE_ROOT), sysRows: sysOf(PLACE_ROOT), params: registry.params?.[PLACE_ROOT], matchedKey: placeSel?.matchedKey ?? null, others: placeSel?.others ?? [] }),
        null,
      );
    }
    if (active.includes(FACTION_ROOT)) {
      factionSel = fullModule === FACTION_ROOT ? allOf(FACTION_ROOT) : safe(() => MODULE_HOOKS[FACTION_ROOT].selectForView({ rows: rowsOf(FACTION_ROOT), sysRows: sysOf(FACTION_ROOT), R }), null);
      moduleLines[FACTION_ROOT] = safe(
        () => MODULE_HOOKS[FACTION_ROOT].calcLines({ rows: rowsOf(FACTION_ROOT), sysRows: sysOf(FACTION_ROOT), params: registry.params?.[FACTION_ROOT] }),
        null,
      );
    }
    for (const k of Object.keys(moduleLines)) if (!Array.isArray(moduleLines[k])) delete moduleLines[k];
    return { placeSel, factionSel, moduleLines };
  }

  // 副模型视图的诊断(view.js 对认不出的入参、读不回原样的值与键记下的,D3 一):不影响本次请求,只上报,
  // 同一聊天同一组码 30 分钟内合并。事故模块沿用 D11 四 的 status_exception,kind 为 view
  function reportViewDiag(view, { chatId, msgId, flow }) {
    const diag = Array.isArray(view?.diagnostics) ? view.diagnostics : [];
    if (!diag.length) return;
    const codes = [...new Set(diag.map((d) => String(d?.code ?? "")).filter(Boolean))].sort();
    if (!codes.length) return;
    host.reportMerged(
      "status_exception",
      `${chatId ?? ""}|view|${codes.join(",")}`,
      MERGE_30_MIN,
      `副模型视图诊断:${codes.join("、")}`,
      "",
      { kind: "view", flow, msg_id: msgId ?? null, pipeline: "v7", diagnostics: diag.slice(0, 10) },
    );
  }

  function calcInput({ R, baseData, timeline, moduleLines }) {
    return {
      round: R,
      prevTime: baseData?.世界?.时间 ?? undefined,
      timeline: timeline ?? null,
      fns: { parseWorldTime, formatAway },
      moduleLines,
    };
  }

  function namesForPrompt() {
    const cd = contextData();
    const ctx = host.getCtx();
    return {
      userName: cd.userName ?? ctx?.name1 ?? "",
      charName: cd.charName ?? ctx?.name2 ?? "",
      charDesc: cd.charDesc ?? "",
      persona: cd.userPersona ?? cd.persona ?? "",
    };
  }

  // 背景段的世界书:酒馆世界书"角色定义前"的内容,扫描到 msgId 为止的聊天(宿主 getWorldInfoBefore 提供)。
  // 取不到、出错或宿主没提供时按没有处理,不影响本次请求;出错由宿主上报
  async function worldInfoBeforeFor(msgId) {
    if (typeof deps.getWorldInfoBefore !== "function") return "";
    try {
      const text = await deps.getWorldInfoBefore(msgId);
      return typeof text === "string" ? text : "";
    } catch (_e) {
      return "";
    }
  }

  // 存进本楼 $meta.ops_text 的本轮输出:只留解析成操作或概览、且没被代码丢掉的行(超长截断后照写的除外),
  // 按原顺序。被丢掉的行不进【近两轮输出】,免得下一轮照着错误写法学(10/1 回放实测会传染)。JSON 兼容路的输出不存
  function historyTextOf(loop, out) {
    const parsed = loop?.parsed;
    if (!parsed || parsed.mode === "json") return "";
    const keep = new Set();
    for (const o of Array.isArray(parsed.ops) ? parsed.ops : []) if (Number.isInteger(o?.line) && o.line > 0) keep.add(o.line);
    if (Number.isInteger(parsed.briefLine) && parsed.briefLine > 0) keep.add(parsed.briefLine);
    for (const d of Array.isArray(out?.dropped) ? out.dropped : []) {
      if (d && d.code !== "too_long" && Number.isInteger(d.line) && d.line > 0) keep.delete(d.line);
    }
    const lines = locateOpsLines(loop.text).lines.filter((l) => keep.has(l.lineNo));
    return opsTextForHistory(lines.map((l) => String(l.text).trim()).filter(Boolean).join("\n"));
  }

  // 【近两轮输出】:沿血统取 msgId 之前最近的、存有副模型输出($meta.ops_text)的可信 v7 状态楼,
  // 最多两轮,按先后排列。更新前写的楼、v6 楼和只经面板改过的旧楼没有这份输出,跳过
  function collectOpsHistory(chat, msgId) {
    const out = [];
    let idx = msgId;
    for (let hop = 0; hop < HISTORY_SCAN_HOPS && out.length < HISTORY_WANT; hop++) {
      const b = findLineageBase(chat, idx, host.cls);
      if (!b || !Number.isInteger(b.idx) || b.idx < 0) break;
      const meta = isPlainObject(b.data?.$meta) ? b.data.$meta : null;
      if (b.cls?.trustedV7 && meta && typeof meta.ops_text === "string" && meta.ops_text.trim()) {
        out.unshift({ round: Number.isInteger(meta.round) ? meta.round : null, text: meta.ops_text });
      }
      idx = b.idx;
    }
    return out;
  }

  // ================================================================== runExtract(D5 二)

  // 第 3 至 12 步:定位、身份、底座、视图、消息。返回 {stop} 或完整计划
  async function planExtract(targetMsgId, opts, state) {
    const { chat, chatId } = host.env();
    state.chatId = chatId;
    let msgId = toIndex(targetMsgId);
    if (opts.msgRef) {
      const ref = deref(opts.msgRef);
      msgId = ref ? chat.indexOf(ref) : -1;
      state.msgId = msgId >= 0 ? msgId : state.msgId;
      if (msgId < 0) return { stop: ["noop", "floor_missing"] };
    }
    const m = msgId === null || msgId < 0 ? null : chat[msgId];
    state.msgId = msgId;
    if (!m || typeof m !== "object" || m.is_user === true) return { stop: ["noop", "floor_missing"] };
    const cur = currentSwipeId(m);
    let slot = Number.isInteger(opts.slot) ? opts.slot : cur;
    const nSw = Array.isArray(m.swipes) ? m.swipes.length : 0;
    state.swipeId = slot;
    if (nSw > 0 && slot >= nSw) return { stop: ["noop", "pending"] };
    if (isPlainObject(opts.expectSwipe) && opts.expectSwipe.sendDate !== undefined && opts.expectSwipe.sendDate !== null) {
      const want = String(opts.expectSwipe.sendDate);
      if (slotSendDate(m, slot) !== want) {
        let found = -1;
        for (let k = 0; k < Math.max(1, nSw); k++) {
          if (slotSendDate(m, k) === want) {
            found = k;
            break;
          }
        }
        if (found < 0) return { stop: ["stale", "swipe_gone"] };
        slot = found;
        state.swipeId = slot;
      }
    }
    // 4 身份:针对该格
    const targetBody = slotBody(m, slot);
    const bodyOf = host.bodyFor(msgId);
    const ident =
      slot === cur
        ? captureFloorIdentity(chat, chatId, msgId, { bodyOf })
        : {
            chatId: chatId ?? null,
            msgId,
            swipeId: slot,
            sendDate: Array.isArray(m.swipe_info) ? m.swipe_info[slot]?.send_date ?? null : null,
            bodyHash: hashText(safe(() => bodyOf(targetBody), normalizeFloorBody(targetBody))),
          };
    // 5 底座
    const base = findLineageBase(chat, msgId, host.cls);
    const own = readOwnSnapshot(chat, msgId, slot, host.cls);
    const seed = readSeed(chat, msgId, slot);
    // 6 注册表
    const registry = host.registry();
    const active = registry.activeModules ?? [];
    // 7 轮次
    const R = computeBaseRound(chat, base.idx, host.cls) + 1;
    // 8 本轮输入
    const inputs = collectRoundInputs(chat, base.idx, msgId);
    const lastCounted = inputs.length > 0 && effectiveLength(inputs[inputs.length - 1]) >= GOAL_CONST.SHORT_INPUT_MIN;
    // 锁源与被跳过的清空楼(D4 二十 1):在等待剧情之前同步读好,与底座出自同一时刻的聊天
    const lockSrc = findLockSource(chat, msgId, host.cls);
    const skippedSeeds = collectSkippedSeeds(chat, lockSrc ? lockSrc.idx : -1, msgId, host.cls);
    // 9 新剧情
    const plot = await deps.getIncrementalChatContext(msgId, base.idx, contextData(), {
      targetBodyOverride: slot !== cur ? targetBody : undefined,
    });
    // 等待期间切了聊天:不必再请求副模型
    if (host.env().chatId !== chatId) return { stop: ["stale", "chat_changed"] };
    const plotText = String(plot?.text ?? "");
    if (!plotText.trim()) return { stop: ["empty_increment", "empty_increment"] };
    // 9.1 背景段的世界书与【近两轮输出】(10/1 用户定)
    const worldInfoBefore = await worldInfoBeforeFor(msgId);
    if (host.env().chatId !== chatId) return { stop: ["stale", "chat_changed"] };
    const history = collectOpsHistory(chat, msgId);
    // 10 正文块
    const bodies = parseBodies(targetBody);
    // 11 视图:与引擎前置同一函数、同一输入的改名后底座
    const engineBase = {
      idx: base.idx,
      uid: base.cls?.trustedV7 ? base.cls.uid : null,
      data: isPlainObject(base.data) ? base.data : {},
      trusted: !!base.cls?.trustedV7,
    };
    withSheetLookback(bodies, chat, msgId, engineBase.data, registry);
    const inputFor = (ownNow, seedNow) => ({
      mode: "extract",
      purpose: opts.kind === "auto" || !opts.kind ? "auto" : "reextract",
      base: engineBase,
      current: ownNow ? { data: ownNow.data, meta: ownNow.meta, legacy: ownNow.legacy } : null,
      seed: seedNow ?? null,
      registry,
      activeModules: active,
      lockSourceMeta: lockSrc?.meta ?? null,
      skippedSeeds,
      ctx: { round: R },
    });
    const prep = engine.prepareExtractBase(inputFor(own, seed));
    if (!prep || prep.ok !== true) {
      return { stop: ["exception", "engine"], error: prep?.error, stack: prep?.stack };
    }
    const released = active.includes(GOAL_ROOT)
      ? gateRecentGoals(prep.baseData?.[GOAL_ROOT], prep.baseMeta?.rows?.[GOAL_ROOT], inputs, { lastCounted }).released
      : [];
    const sel = moduleSelections({ registry, baseData: prep.baseData, baseMeta: prep.baseMeta, R, plotText });
    const view = buildSubModelView({
      baseData: prep.baseData,
      baseMeta: prep.baseMeta,
      registry,
      locks: prep.locks,
      renameMap: prep.renameMap,
      released,
      placeSel: sel.placeSel,
      factionSel: sel.factionSel,
      calc: calcInput({ R, baseData: prep.baseData, timeline: bodies.timeline, moduleLines: sel.moduleLines }),
    });
    // 12 消息
    const names = namesForPrompt();
    const assembled = assembleStatusMessages({
      registry,
      ...names,
      worldInfoBefore,
      stateText: view.stateText,
      calcText: view.calcText,
      history,
      newPlotText: plotText,
      userInputs: active.includes(GOAL_ROOT) ? inputs : [],
    });
    return {
      chat,
      chatId,
      msgId,
      m,
      cur,
      slot,
      targetBody,
      ident,
      base,
      own,
      seed,
      registry,
      active,
      R,
      inputs,
      lastCounted,
      plotText,
      bodies,
      inputFor,
      prep,
      released,
      view,
      assembled,
    };
  }

  function extractCtx(plan, { targetBody, bodies, identity, now }) {
    return {
      round: plan.R,
      inputs: plan.inputs,
      lastInputCounted: plan.lastCounted,
      newPlotText: plan.plotText,
      targetBody,
      timeline: bodies.timeline,
      outfits: bodies.outfits,
      charaSheets: bodies.sheets instanceof Map ? bodies.sheets : null,
      userNames: host.userNames(),
      now,
      released: plan.released,
      briefEnabled: plan.registry.briefActive === true,
      moduleInitTarget: null,
      identity,
    };
  }

  // 第 15 步:终算。同步重读目标槽(对象身份变了就以新快照为 current,种子同理),分配楼级 id
  function finalizeExtract(plan, loop, slot, { preview }) {
    const { chat } = host.env();
    const m = plan.m;
    const entryNow = varsAt(m, slot);
    const ownNow = readOwnSnapshot(chat, plan.msgId, slot, host.cls);
    const seedNow = readSeed(chat, plan.msgId, slot);
    const uid = allocateFloorUid(chat, plan.msgId, slot, { ...host.cls, seed: seedNow }).uid;
    const identity = slotIdentity(host, chat, plan.msgId, slot, uid);
    identity.baseUid = plan.base.cls?.trustedV7 ? plan.base.cls.uid : null;
    const targetBody = slotBody(m, slot);
    const bodies = slot === plan.slot ? plan.bodies : withSheetLookback(parseBodies(targetBody), chat, plan.msgId, plan.base?.data, plan.registry);
    const now = new Date().toISOString();
    const out = engine.computeExtract({
      ...plan.inputFor(ownNow, seedNow),
      ops: loop.parsed.ops,
      parseInvalid: loop.parsed.invalid,
      parseNotes: loop.parsed.notes,
      viewMap: plan.view.viewMap,
      ctx: extractCtx(plan, { targetBody, bodies, identity, now }),
      options: { preview: !!preview, zodCheck: preview ? null : host.zodCheck() },
    });
    return { out, ownNow, seedNow, uid, identity, slotObj: entryNow?.grudge_data ?? null, entryNow, now };
  }

  function reportAfterWrite(plan, loop, fin, run, chatId) {
    const out = fin.out;
    const incExtra = incidentExtraOf(run, plan.msgId, "extract");
    // Zod(D4 十二 4、5)
    if (out.zod?.failedTwice) {
      host.report("status_zod", "回退出错路径后仍未通过,按原样接受候选数据", "", incExtra({ kind: "rollback_failed", issues: (out.zod.issues ?? []).slice(0, 5) }));
    } else if (Array.isArray(out.zod?.rolledBack) && out.zod.rolledBack.length) {
      host.report("status_zod", `按字段整体回退 ${out.zod.rolledBack.length} 处为底座值,其余照写`, "", incExtra({ paths: out.zod.rolledBack, rolled_back: out.zod.rolledBack.length }));
    }
    // 丢弃行汇总(D4 十七 1)
    const c = out.counts ?? {};
    const n = (c.invalid ?? 0) + (c.perm ?? 0) + (c.value ?? 0) + (c.converted ?? 0);
    const inc = Array.isArray(out.incompleteAdded) ? out.incompleteAdded : [];
    if (n > 0 || inc.length) {
      const cats = ["invalid", "perm", "value", "converted"].filter((x) => (c[x] ?? 0) > 0);
      const counted = (out.dropped ?? []).filter((d) => d && d.counted && !d.policy);
      host.reportMerged(
        "status_partial",
        `${chatId ?? ""}|${cats.join(",") || "incomplete"}`,
        MERGE_30_MIN,
        partialText(n, cats, c, inc),
        counted.slice(0, 3).map((d) => String(d.raw || d.path || "").slice(0, 120)).join("\n"),
        incExtra({
          floor_uid: fin.uid,
          counts: { invalid: c.invalid ?? 0, perm: c.perm ?? 0, value: c.value ?? 0, converted: c.converted ?? 0 },
          incomplete: inc,
          attempt: loop.attempt,
        }),
      );
    }
    // 复读告警(D4 十七 4)
    const opLines = Number(loop.parsed?.stats?.opLines) || 0;
    const echo = Number(out.echoCount) || 0;
    if (opLines >= ECHO_WARN_MIN_LINES && echo > opLines * ECHO_WARN_RATIO) {
      host.reportMerged("status_echo", String(chatId ?? ""), MERGE_6_H, `模型复读未变化的行 ${echo}/${opLines}`, "", incExtra({ op_lines: opLines, echo_lines: echo }));
    }
    // 近期目标连续拒收(D4 十七 3)
    const gs = out.goalStats ?? {};
    const key = String(chatId ?? "");
    if ((gs.modelWrites ?? 0) > 0) {
      const streak = gs.rejected === gs.modelWrites ? (goalStreak.get(key) ?? 0) + 1 : 0;
      goalStreak.set(key, streak);
      if (streak >= GOAL_REJECT_STREAK && !goalReported.has(key)) {
        goalReported.add(key);
        host.report("status_goal_policy", `副模型对近期目标的写入连续 ${streak} 轮全部被拒`, "", incExtra({ streak }));
      }
    }
    // 引擎带出的服饰行、档案块问题
    for (const x of Array.isArray(out.incidents) ? out.incidents : []) {
      host.reportMerged(x.module, String(chatId ?? ""), MERGE_30_MIN, x.reason, x.raw ?? "", incExtra({}));
    }
    // 快照体积(D0 五(五)体积,只计业务数据)
    const bizBytes = utf8Bytes(JSON.stringify(toStatusView(out.data) ?? {}));
    if (bizBytes > SIZE_WARN_BYTES) {
      const mb = metaBytes(out.meta);
      host.reportMerged("status_size", String(chatId ?? ""), MERGE_6_H, `本楼快照 ${bizBytes} 字节,超过告警阈值`, "", incExtra({
        biz_bytes: bizBytes,
        meta_bytes: mb.total,
        overlay_bytes: mb.overlay,
        oplog_bytes: mb.oplog,
      }));
    }
  }

  async function extractInner(targetMsgId, opts, state) {
    const signal = opts.signal ?? null;
    const stop = (result, code, extra = {}) => runResult(result, code, REASON_TEXT[code] ?? REASON_TEXT[result], state, extra);
    if (signal?.aborted) return stop("aborted", "aborted");
    const env0 = host.env();
    // 2 已切换聊天:不写;与其余 stale 结果一样记失败表(D5 二 开头),记在请求所属的聊天名下
    if (opts.chatId !== undefined && (opts.chatId ?? null) !== env0.chatId) {
      recordFailure(state.chatId, { msgId: state.msgId, swipeId: state.swipeId, result: "stale", reason: REASON_TEXT.chat_changed, code: "chat_changed", finishReason: null, rawTail: "" });
      return stop("stale", "chat_changed");
    }
    state.chatId = env0.chatId;
    // 管线以入队时解析好的 options.pipeline 为准(D5 一 2:补跑沿用,排队期间切换管线不影响已排进来的这一次);
    // 没给时现取 resolveStatusPipeline()
    if (opts.pipeline === "v6" || (opts.pipeline !== "v7" && !host.isV7())) return stop("noop", "not_v7");
    if (!host.masterOn()) return stop("aborted", "blocked_master");
    if (!host.statusOn()) return stop("aborted", "blocked_status_off");

    const plan = await planExtract(targetMsgId, opts, state);
    if (plan.stop) {
      if (plan.stop[1] === "engine") {
        host.report("status_exception", String(plan.error ?? "").slice(0, 500), String(plan.stack ?? "").slice(0, 1500), {
          msg_id: state.msgId,
          channel: "status",
          kind: "engine",
          pipeline: "v7",
          stage: "prepare",
        });
        recordFailure(state.chatId, { msgId: state.msgId, swipeId: state.swipeId, result: "exception", reason: REASON_TEXT.engine, code: "engine", finishReason: null, rawTail: "" });
      } else if (plan.stop[0] === "stale") {
        recordFailure(state.chatId, { msgId: state.msgId, swipeId: state.swipeId, result: "stale", reason: REASON_TEXT[plan.stop[1]] ?? plan.stop[1], code: plan.stop[1], finishReason: null, rawTail: "" });
      }
      return stop(plan.stop[0], plan.stop[1]);
    }
    const { chatId } = plan;
    reportViewDiag(plan.view, { chatId, msgId: plan.msgId, flow: "extract" });
    const run = { attempt: 0, apiCalls: 0, apiRetried: false, meta: null, thinking: thinkingLevel(), maxAttempts: FORMAT_ATTEMPTS_V7 };
    const incExtra = incidentExtraOf(run, plan.msgId, "extract");
    const engineCheck = (parsed) =>
      engine.computeExtract({
        ...plan.inputFor(plan.own, plan.seed),
        ops: parsed.ops,
        parseInvalid: parsed.invalid,
        parseNotes: parsed.notes,
        viewMap: plan.view.viewMap,
        ctx: extractCtx(plan, {
          targetBody: plan.targetBody,
          bodies: plan.bodies,
          identity: { floorUid: plan.own?.uid ?? plan.seed?.floor_uid ?? undefined },
          now: new Date().toISOString(),
        }),
        options: { preview: true, zodCheck: null },
      });
    // 13 格式尝试循环
    const loop = await formatLoop({
      baseMessages: plan.assembled.messages,
      signal,
      run,
      incExtra,
      parseOpts: {
        knownRoots: knownRootsOf(plan.registry),
        enabledModules: plan.active,
        registry: plan.registry,
        base: plan.prep.baseData,
        source: "模型",
      },
      engineCheck,
      flow: "extract",
      anyModule: plan.active.length > 0,
    });
    if (loop.kind === "api_failed") {
      const msg = safe(() => deps.describeStatusApiFailure?.(loop.api), null) ?? REASON_TEXT.api_failed;
      toast(msg, "error");
      recordFailure(chatId, { msgId: plan.msgId, swipeId: state.swipeId, result: "api_failed", reason: msg, code: loop.api?.cls?.kind ?? "api_failed", finishReason: null, rawTail: "" });
      return stop("api_failed", loop.api?.cls?.kind ?? "api_failed", { reason: msg });
    }
    // 14 三次都失败:留证、提示、不写
    if (loop.kind !== "ok") {
      saveBadRaw(loop.text);
      toast(REASON_TEXT.guard_failed, "warning");
      const code = loop.lastFailure?.code ?? "no_block";
      recordFailure(chatId, { msgId: plan.msgId, swipeId: state.swipeId, result: "guard_failed", reason: V7_FAIL_CODES[code] ?? code, code, finishReason: run.meta?.finish_reason, rawTail: loop.text });
      return stop("guard_failed", code);
    }
    const parsed = loop.parsed;

    // 24 预览:到第 15 步为止,不写
    if (opts.preview) {
      const fin = finalizeExtract(plan, loop, plan.slot, { preview: true });
      if (!fin.out?.ok) return stop("exception", "engine");
      state.floorUid = fin.uid;
      const brief =
        plan.registry.briefActive && parsed.brief?.text
          ? buildBrief({ text: parsed.brief.text, truncated: parsed.brief.truncated, R: plan.R, fromFp: null, toFp: fin.uid, range: null, src: "模型" })
          : null;
      return stop("preview", "preview", {
        changes: fin.out.changes,
        dropped: fin.out.dropped,
        evicted: fin.out.evicted,
        dataAfter: fin.out.data,
        brief,
      });
    }

    // 16 身份核对(同步,紧接写入,中间没有 await)
    const envNow = host.env();
    const verdict = verifyFloorIdentity(plan.ident, envNow.chat, envNow.chatId, { bodyOf: host.bodyFor(plan.msgId) });
    if (verdict.verdict === "stale") {
      const requeue = !!safe(() => deps.shouldRequeueAfterStale?.(plan.msgId, verdict, opts), false);
      if (typeof deps.discardStaleStatusResult === "function") {
        safe(() => deps.discardStaleStatusResult(plan.ident, verdict, incExtra({ attempt: loop.attempt, requeue })));
      } else {
        host.reportMerged("status_stale", `${plan.ident?.chatId ?? ""}|${verdict.reason}`, MERGE_10_MIN, `结果已过期,丢弃不写:${REASON_TEXT[verdict.reason] ?? verdict.reason}`, "", incExtra({ stale_reason: verdict.reason, requeue }));
      }
      if (requeue) {
        safe(() =>
          deps.triggerStatusUpdate?.(plan.msgId, {
            signal: opts.signal,
            staleRetry: true,
            kind: "stale_retry",
            chatId,
            msgRef: plan.m,
            pipeline: "v7",
          }),
        );
      }
      recordFailure(chatId, { msgId: plan.msgId, swipeId: state.swipeId, result: "stale", reason: REASON_TEXT[verdict.reason] ?? verdict.reason, code: verdict.reason, finishReason: run.meta?.finish_reason, rawTail: loop.text });
      return stop("stale", verdict.reason);
    }
    let slot = plan.slot;
    // 原格被切走而正文未变:定向写回那一格,正文来源与自有快照都换成那一格(评审 R3-F22)。
    // same 也取核对给出的格号:删掉前面的 swipe 后同一份正文换了下标,写回的是它现在的下标
    if ((verdict.verdict === "swipe_moved" || verdict.verdict === "same") && Number.isInteger(verdict.swipeId)) {
      slot = verdict.swipeId;
    }
    state.swipeId = slot;
    // 15 终算
    const fin = finalizeExtract(plan, loop, slot, { preview: false });
    const out = fin.out;
    state.floorUid = fin.uid;
    if (!out || out.ok !== true) {
      host.report("status_guard", `[终算] ${V7_FAIL_CODES.engine}`, loop.text.slice(0, RAW_REPORT_MAX), incExtra({ code: "engine", attempt: loop.attempt, kind: "extract" }));
      host.report("status_exception", String(out?.error ?? "").slice(0, 500), String(out?.stack ?? "").slice(0, 1500), incExtra({ kind: "engine", attempt: loop.attempt, stage: "final" }));
      recordFailure(chatId, { msgId: plan.msgId, swipeId: slot, result: "exception", reason: REASON_TEXT.engine, code: "engine", finishReason: run.meta?.finish_reason, rawTail: loop.text });
      return stop("exception", "engine");
    }
    if (!host.masterOn()) return stop("aborted", "blocked_master");
    if (!host.statusOn()) return stop("aborted", "blocked_status_off");
    // 17 本楼非比较字段
    const fresh = buildStatusMeta({
      model: run.meta?.model,
      attempts: run.apiCalls,
      formatAttempt: loop.attempt,
      finishReason: run.meta?.finish_reason,
      usage: run.meta?.usage,
    });
    Object.assign(out.meta, {
      model: fresh.model,
      attempts: fresh.attempts,
      format_attempt: fresh.format_attempt,
      finish_reason: fresh.finish_reason,
      cache_hit: fresh.cache_hit,
      usage: fresh.usage,
      thinking_sent: run.meta?.sent_thinking ?? null,
      static_hash: plan.assembled.staticHash ?? null,
      ops_text: historyTextOf(loop, out),
      at: out.meta.at ?? fin.now,
    });
    // 18 概览
    let brief;
    if (plan.registry.briefActive) {
      if (parsed.brief && typeof parsed.brief.text === "string" && parsed.brief.text.trim()) {
        let firstIdx = plan.msgId;
        for (let i = Math.max(0, plan.base.idx + 1); i <= plan.msgId; i++) {
          if (plan.chat[i] && plan.chat[i].is_user !== true) {
            firstIdx = i;
            break;
          }
        }
        const fromFp =
          firstIdx === plan.msgId
            ? fin.uid
            : firstAiFingerprint(plan.chat, plan.base.idx, plan.msgId, { classify: (c, i, s) => classifySlot(c, i, s, host.cls), bodyOf: host.cls.bodyOf });
        brief = buildBrief({ text: parsed.brief.text, truncated: parsed.brief.truncated, R: plan.R, fromFp, toFp: fin.uid, range: [firstIdx, plan.msgId], src: "模型" });
      } else {
        out.meta.dropped = [
          ...(Array.isArray(out.meta.dropped) ? out.meta.dropped : []),
          { code: "缺概览", path: BRIEF_KEY, line: 0, raw: "", source: "模型", policy: true, counted: false, detail: null, layer: "policy" },
        ];
      }
    }
    const prevBrief = isPlainObject(fin.entryNow?.grudge_brief) ? fin.entryNow.grudge_brief : null;
    const briefSame =
      brief === undefined ||
      (!!prevBrief && prevBrief.text === brief.text && prevBrief.to === brief.to && prevBrief.from === brief.from && !!prevBrief.truncated === !!brief.truncated);
    // 19 写入
    if (out.skipWrite && briefSame) {
      reportAfterWrite(plan, loop, fin, run, chatId);
      return stop("unchanged", "unchanged", { changes: out.changes, dropped: out.dropped });
    }
    const w = await deps.floorIo.writeFloorSnapshot({
      msgId: plan.msgId,
      swipeId: slot,
      expect: { chatId, msgRef: plan.m, slotRef: fin.slotObj },
      grudgeData: out.skipWrite ? undefined : out.data,
      brief: briefSame ? undefined : brief,
      seed: out.seedConsumed ? null : undefined,
      reason: "v7_extract",
      marker: host.panelMode() !== "panel",
      save: true,
      incidentModule: "status_write",
    });
    if (!w || w.ok !== true) {
      host.reportMerged("status_stale", `${chatId ?? ""}|slot_changed`, MERGE_10_MIN, "写入前目标格已变化,丢弃不写", "", incExtra({ stale_reason: "slot_changed", write_code: w?.code ?? null }));
      recordFailure(chatId, { msgId: plan.msgId, swipeId: slot, result: "stale", reason: REASON_TEXT.slot_changed, code: "slot_changed", finishReason: run.meta?.finish_reason, rawTail: loop.text });
      return stop("stale", "slot_changed");
    }
    // 20 上报
    reportAfterWrite(plan, loop, fin, run, chatId);
    // 21 变更提示(纯文本,不拼模型写的值)
    if (statusSettings()?.update_management?.panel_enabled === true) {
      const n = Array.isArray(out.changes) ? out.changes.length : 0;
      if (n > 0) toast(`本楼更新 ${n} 处`, "info");
    }
    // 22 结果
    const result = slot !== currentSwipeId(plan.m) ? "swipe_writeback" : out.skipWrite ? "brief_only" : "written";
    return stop(result, result, { changes: out.changes, dropped: out.dropped, saveCode: w.code });
  }

  async function runExtract(targetMsgId, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const kind = opts.kind ?? (opts.staleRetry ? "stale_retry" : "auto");
    const env0 = host.env();
    // 这次同步所属的聊天:调用方给了 chatId(入队时记下)就以它为准,开始与结束事件、失败表都记在它名下;
    // 它已不是当前聊天时楼号指的是那个聊天的楼,不从当前聊天读格号
    const reqChatId = opts.chatId !== undefined ? opts.chatId ?? null : env0.chatId;
    const here = reqChatId === env0.chatId;
    const m0 = !here || toIndex(targetMsgId) === null ? null : env0.chat[toIndex(targetMsgId)];
    const state = {
      msgId: toIndex(targetMsgId),
      swipeId: Number.isInteger(opts.slot) ? opts.slot : m0 ? currentSwipeId(m0) : null,
      floorUid: null,
      chatId: reqChatId,
    };
    // 1 开始事件
    host.dispatch("grudge:status_sync_start", { msgId: state.msgId, swipeId: state.swipeId, chatId: reqChatId, kind, pipeline: "v7" });
    let res = null;
    try {
      res = await extractInner(targetMsgId, { ...opts, kind }, state);
    } catch (err) {
      if (isAbort(err)) {
        res = runResult("aborted", "aborted", REASON_TEXT.aborted, state);
      } else {
        // 23 其余异常
        host.report("status_exception", String(err?.message ?? err).slice(0, 500), String(err?.stack ?? "").slice(0, 1500), {
          msg_id: state.msgId,
          channel: "status",
          kind: "internal",
          pipeline: "v7",
        });
        toast(`状态更新异常: ${String(err?.message ?? err).slice(0, 120)}`, "error");
        recordFailure(state.chatId, { msgId: state.msgId, swipeId: state.swipeId, result: "exception", reason: String(err?.message ?? err).slice(0, 200), code: "internal", finishReason: null, rawTail: "" });
        res = runResult("exception", "internal", REASON_TEXT.exception, state);
      }
    } finally {
      const r = res ?? runResult("exception", "internal", REASON_TEXT.exception, state);
      host.dispatch("grudge:status_sync_end", {
        msgId: r.msgId,
        swipeId: r.swipeId,
        chatId: state.chatId ?? null,
        kind,
        pipeline: "v7",
        result: r.result,
        reason: r.reason,
        floorUid: r.floorUid ?? null,
      });
    }
    return res;
  }

  // ================================================================== 指令、模块初始化(D5 二-乙 一、二)

  // 指令与模块初始化的底座是目标楼自有快照:可信 v7 快照与引擎一样把尾戳剥进时效表,legacy 快照保持原样
  function directBaseView(own, registry, R) {
    const view = clone(toStatusView(own.data)) ?? {};
    if (!own.trustedV7) return view;
    return safe(() => migrateStamps(view, own.meta, registry, R).data, view);
  }

  // 两条流程共用的组装(不请求、不改任何状态);flow 为 directive 或 module_init
  async function planModelPreview({ flow, directive, module }) {
    const { chat, chatId } = host.env();
    const target = latestStatusFloor(chat, host.cls);
    if (target < 0) return { stop: "no_status_floor" };
    const m = chat[target];
    const sw = currentSwipeId(m);
    const own = readOwnSnapshot(chat, target, sw, host.cls);
    if (!own) return { stop: "no_status_floor" };
    const registry = host.registry();
    const active = registry.activeModules ?? [];
    if (flow === "module_init" && !active.includes(module)) return { stop: "module_disabled" };
    const R = own.trustedV7 && Number.isInteger(own.meta?.round) ? own.meta.round : computeBaseRound(chat, target, host.cls);
    const baseData = directBaseView(own, registry, R);
    const baseMeta = own.trustedV7 ? own.meta : null;
    let inputs = [];
    let lastCounted = false;
    let plot;
    if (flow === "directive") {
      const bIdx = findLineageBase(chat, target, host.cls).idx;
      const clean = cleanUserText(directive);
      inputs = [...collectRoundInputs(chat, bIdx, target), clean].filter((s) => typeof s === "string" && s.trim());
      lastCounted = effectiveLength(clean) >= GOAL_CONST.SHORT_INPUT_MIN;
      // 只附目标楼及其前 1 楼作参考(方案三(五)3)
      plot = await deps.getIncrementalChatContext(target, target - 2, contextData(), {});
    } else {
      // 目标楼及之前最多 21 条消息(沿用 20 楼上限);本轮输入为空,<user_input> 不出现
      plot = await deps.getIncrementalChatContext(target, -1, contextData(), {});
    }
    if (host.env().chatId !== chatId) return { stop: "chat_changed" };
    const plotText = String(plot?.text ?? "");
    // 背景段同样带世界书"角色定义前"的内容;指令与模块初始化不带【近两轮输出】
    const worldInfoBefore = await worldInfoBeforeFor(target);
    if (host.env().chatId !== chatId) return { stop: "chat_changed" };
    const released =
      flow === "directive" && active.includes(GOAL_ROOT)
        ? gateRecentGoals(baseData?.[GOAL_ROOT], baseMeta?.rows?.[GOAL_ROOT], inputs, { lastCounted }).released
        : [];
    const ls = buildLockSet({ lockSourceMeta: baseMeta, R, overlay: baseMeta?.overlay ?? null });
    const targetBody = slotBody(m, sw);
    const bodies = withSheetLookback(parseBodies(targetBody), chat, target, baseData, registry);
    const sel = moduleSelections({ registry, baseData, baseMeta, R, plotText, fullModule: flow === "module_init" ? module : null });
    const view = buildSubModelView({
      baseData,
      baseMeta,
      registry,
      locks: ls.locks,
      renameMap: ls.renameMap,
      released,
      placeSel: sel.placeSel,
      factionSel: sel.factionSel,
      calc: calcInput({ R, baseData, timeline: bodies.timeline, moduleLines: sel.moduleLines }),
    });
    const assembled = assembleStatusMessages({
      registry,
      ...namesForPrompt(),
      worldInfoBefore,
      stateText: view.stateText,
      calcText: view.calcText,
      newPlotText: plotText,
      userInputs: flow === "directive" ? inputs : [],
      directiveText: flow === "directive" ? directive : undefined,
      moduleInitName: flow === "module_init" ? module : undefined,
    });
    const uid = allocateFloorUid(chat, target, sw, host.cls).uid;
    const identity = slotIdentity(host, chat, target, sw, uid);
    const engineCtx = {
      inputs,
      released,
      newPlotText: plotText,
      targetBody,
      timeline: bodies.timeline,
      charaSheets: bodies.sheets instanceof Map ? bodies.sheets : null,
      moduleInitTarget: flow === "module_init" ? module : null,
    };
    return { chat, chatId, target, m, sw, own, registry, active, R, inputs, plotText, view, assembled, identity, engineCtx, targetBody };
  }

  async function runModelPreview({ flow, directive, module, signal, lockToken }) {
    if (!host.isV7()) return previewResult("not_v7");
    if (!host.masterOn()) return previewResult("blocked_master");
    if (!host.statusOn()) return previewResult("blocked_status_off");
    const { chat } = host.env();
    const target = latestStatusFloor(chat, host.cls);
    if (target < 0) return previewResult("no_status_floor");
    // 预览在自己持有的锁内做前置检查:锁这一项豁免,其余条件照查(核验遗留 6)
    const g = gate(target, { mode: "latest", purpose: flow, lockToken: lockToken ?? null });
    if (g?.blocked) return previewResult(g.code, { reason: g.reason });
    const tokenId = `tk${hashText(`${Date.now()}|${Math.random()}|${flow}`).slice(0, 12)}`;
    const pauseReason = `${flow}:${tokenId}`;
    safe(() => host.countdown?.pauseCountdown?.(pauseReason, { until: Date.now() + TOKEN_TTL_MS }));
    let kept = false;
    try {
      const plan = await planModelPreview({ flow, directive, module });
      if (plan.stop) return previewResult(plan.stop);
      reportViewDiag(plan.view, { chatId: plan.chatId, msgId: plan.target, flow });
      const run = { attempt: 0, apiCalls: 0, apiRetried: false, meta: null, thinking: thinkingLevel(), maxAttempts: FORMAT_ATTEMPTS_V7 };
      const incExtra = incidentExtraOf(run, plan.target, flow);
      const source = flow === "directive" ? "指令" : "模型";
      const baseInput = (ops, parsed) => ({
        mode: "direct",
        purpose: flow,
        base: { idx: plan.target, uid: plan.own.uid ?? null, data: plan.own.data },
        current: { data: plan.own.data, meta: plan.own.meta, legacy: plan.own.legacy },
        ops,
        parseInvalid: parsed?.invalid,
        parseNotes: parsed?.notes,
        viewMap: plan.view.viewMap,
        registry: plan.registry,
        activeModules: plan.active,
        ctx: { round: plan.R, userNames: host.userNames(), now: new Date().toISOString(), identity: plan.identity, ...plan.engineCtx },
        options: { preview: true, zodCheck: null },
      });
      const loop = await formatLoop({
        baseMessages: plan.assembled.messages,
        signal,
        run,
        incExtra,
        parseOpts: {
          knownRoots: knownRootsOf(plan.registry),
          enabledModules: plan.active,
          registry: plan.registry,
          base: toStatusView(plan.own.data),
          source,
        },
        engineCheck: (parsed) => engine.applyDirect(baseInput(parsed.ops, parsed)),
        flow,
        anyModule: plan.active.length > 0,
      });
      if (loop.kind === "api_failed") {
        const msg = safe(() => deps.describeStatusApiFailure?.(loop.api), null) ?? REASON_TEXT.api_failed;
        return previewResult("api_failed", { reason: msg });
      }
      if (loop.kind !== "ok") {
        saveBadRaw(loop.text);
        const code = loop.lastFailure?.code ?? "no_block";
        return previewResult("guard_failed", { reason: `${REASON_TEXT.guard_failed}:${V7_FAIL_CODES[code] ?? code}`, failCode: code });
      }
      const pre = loop.pre;
      const ops = loop.parsed.ops.map((o) => ({ ...o, source: o.source ?? source }));
      if (Array.isArray(loop.parsed.ops.notes)) Object.defineProperty(ops, "notes", { value: loop.parsed.ops.notes, enumerable: false });
      const t = commit.registerPreviewToken({
        id: tokenId,
        purpose: flow,
        chatId: plan.chatId,
        msg: plan.m,
        msgId: plan.target,
        floorUid: plan.own.uid ?? null,
        swipeId: plan.sw,
        rawHash: plan.identity.rawHash,
        slotRef: plan.own.data,
        rev: plan.own.meta?.rev ?? null,
        wasLatest: true,
        mode: "latest",
        ops,
        metaOps: [],
        viewMap: plan.view.viewMap,
        dataAfter: pre.data,
        pauseReason,
        source,
        engineCtx: plan.engineCtx,
        // 解析层的无效行与注记(too_long、展平的"系统子字段已忽略"):提交时与预览一样进 $meta.dropped 与
        // derive_notes(实现期修订二 3),不因令牌只存变更行而丢掉
        parseInvalid: loop.parsed.invalid,
        parseNotes: loop.parsed.notes,
      });
      kept = true;
      return previewResult("ok", {
        token: t.id,
        preview: {
          targetMsgId: plan.target,
          targetFloorUid: plan.own.uid ?? null,
          changes: pre.changes ?? [],
          dropped: pre.dropped ?? [],
          evicted: pre.evicted ?? [],
          dataAfter: pre.data,
          viewText: null,
        },
        brief: null,
      });
    } catch (err) {
      if (isAbort(err)) return previewResult("aborted");
      host.report("status_exception", String(err?.message ?? err).slice(0, 500), String(err?.stack ?? "").slice(0, 1500), {
        channel: "status",
        kind: "internal",
        flow,
        pipeline: "v7",
      });
      return previewResult("engine_error", { reason: `${REASON_TEXT.exception}:${String(err?.message ?? err).slice(0, 120)}` });
    } finally {
      // 令牌没生成(失败、取消)时恢复倒计时;生成了就由令牌持有,提交、取消、过期时恢复
      if (!kept) safe(() => host.countdown?.resumeCountdown?.(pauseReason));
    }
  }

  async function runDirectivePreview({ text, signal = null, lockToken = null } = {}) {
    const directive = String(text ?? "").trim();
    if (!directive) return previewResult("invalid_input", { reason: "指令为空" });
    return runModelPreview({ flow: "directive", directive: directive.slice(0, 2000), signal, lockToken });
  }

  async function runModuleInit({ module, signal = null, lockToken = null } = {}) {
    if (!MODULE_INIT_TARGETS.includes(module)) return previewResult("invalid_input", { reason: "只能初始化地点簿或势力簿" });
    return runModelPreview({ flow: "module_init", module, signal, lockToken });
  }

  // ================================================================== GC 预览(D5 二-乙 三)

  function gcPlotText(target) {
    const settings = safe(() => deps.getGCSettings?.(), null) ?? {};
    const gcConfig = settings.gcConfig ?? {};
    const prompts = Array.isArray(settings.gcPrompts) ? settings.gcPrompts : [];
    const floors = Number(prompts.find((p) => p?.type === "chat_context_placeholder")?.floors) || 30;
    const raw = safe(() => deps.getCleanedContextForGC?.(floors, gcConfig, { endIdx: target }), "");
    if (typeof raw === "string") return { text: raw, prompts };
    if (Array.isArray(raw)) {
      const text = raw
        .map((m) => `[${String(m?.role ?? "").toUpperCase()}]\n${m?.displayContent ?? m?.content ?? ""}`)
        .join("\n\n");
      return { text, prompts };
    }
    return { text: "", prompts };
  }

  function planGc() {
    const { chat, chatId } = host.env();
    const target = latestStatusFloor(chat, host.cls);
    if (target < 0) return { stop: "no_status_floor" };
    const m = chat[target];
    const sw = currentSwipeId(m);
    const own = readOwnSnapshot(chat, target, sw, host.cls);
    if (!own) return { stop: "no_status_floor" };
    const registry = host.registry();
    const view0 = projectGcView(own.data, { registry, renderStamps });
    const yaml = toYaml(view0);
    const plot = gcPlotText(target);
    const assembled = assembleGcMessages({
      registry,
      ...namesForPrompt(),
      gcPrompts: plot.prompts,
      gcViewYaml: yaml,
      recentPlotText: plot.text,
    });
    const R = own.trustedV7 && Number.isInteger(own.meta?.round) ? own.meta.round : computeBaseRound(chat, target, host.cls);
    const uid = allocateFloorUid(chat, target, sw, host.cls).uid;
    const identity = slotIdentity(host, chat, target, sw, uid);
    return { chat, chatId, target, m, sw, own, registry, view0, yaml, assembled, R, identity };
  }

  async function runGcPreview({ signal = null, lockToken = null } = {}) {
    if (!host.isV7()) return previewResult("not_v7");
    if (!host.masterOn()) return previewResult("blocked_master");
    if (!host.statusOn()) return previewResult("blocked_status_off");
    const { chat } = host.env();
    const target = latestStatusFloor(chat, host.cls);
    if (target < 0) return previewResult("no_status_floor");
    const g = gate(target, { mode: "latest", purpose: "gc", lockToken: lockToken ?? null });
    if (g?.blocked) return previewResult(g.code, { reason: g.reason });
    const tokenId = `tk${hashText(`${Date.now()}|${Math.random()}|gc`).slice(0, 12)}`;
    const pauseReason = `gc:${tokenId}`;
    safe(() => deps.setGcPending?.(true, { msgId: target, tokenId }));
    safe(() => host.countdown?.pauseCountdown?.(pauseReason, { until: Date.now() + TOKEN_TTL_MS }));
    let kept = false;
    const gcExtra = (extra = {}) => ({ msg_id: target, channel: "llm", pipeline: "v7", ...extra });
    try {
      const plan = planGc();
      if (plan.stop) return previewResult(plan.stop);
      let res;
      try {
        res = await deps.generateText(plan.assembled.messages, "llm", null, { signal, returnMeta: true, reasoningFallback: false });
      } catch (err) {
        if (isAbort(err)) throw err;
        host.report("status_gc", String(err?.message ?? err).slice(0, 500), "", gcExtra({ stage: "request", finish_reason: null, usage: null }));
        return previewResult("api_failed", { reason: `${REASON_TEXT.api_failed}:${String(err?.message ?? err).slice(0, 120)}` });
      }
      throwIfAborted(signal);
      const meta = res && typeof res === "object" ? res : { text: res };
      const text = typeof meta.text === "string" ? meta.text : "";
      const finish = meta.finish_reason ?? null;
      if (finish === "length") {
        host.report("status_truncated", "GC 输出达到长度上限", text, gcExtra({ usage: meta.usage ?? null, finish_reason: finish }));
      }
      // 解析:JSON 守门;失败再用变更块兼容解析(D3 八)
      const gcModules = (plan.registry.activeModules ?? []).filter((x) => x !== GOAL_ROOT);
      const baseView = toStatusView(plan.own.data);
      const guard = parseAndGuardStatusDelta(text, { enabledModules: gcModules });
      let ops = null;
      let parsedGc = null;
      if (guard.ok) {
        ops = guard.isEmpty ? [] : flattenJsonDelta(guard.updates, { base: baseView, registry: plan.registry, source: "GC" });
      } else {
        const parsed = parseOpsText(text, {
          finishReason: finish,
          knownRoots: [...CORE_ROOTS, ...Object.keys(ROOT_ALIASES), ...gcModules],
          enabledModules: gcModules,
          registry: plan.registry,
          base: baseView,
          source: "GC",
        });
        if (parsed.ok && parsed.ops.length) {
          ops = parsed.ops;
          parsedGc = parsed;
        }
      }
      if (!ops) {
        host.report("status_gc", `GC 输出守门拦截:${guard.reason ?? guard.code ?? ""}`, text.slice(0, RAW_REPORT_MAX), gcExtra({ stage: "guard", finish_reason: finish, usage: meta.usage ?? null }));
        return previewResult("guard_failed", { reason: `${REASON_TEXT.guard_failed}:${guard.reason ?? ""}` });
      }
      const pre = engine.applyDirect({
        mode: "direct",
        purpose: "gc",
        base: { idx: plan.target, uid: plan.own.uid ?? null, data: plan.own.data },
        current: { data: plan.own.data, meta: plan.own.meta, legacy: plan.own.legacy },
        ops,
        parseInvalid: parsedGc?.invalid,
        parseNotes: parsedGc?.notes,
        registry: plan.registry,
        activeModules: plan.registry.activeModules,
        ctx: { round: plan.R, userNames: host.userNames(), now: new Date().toISOString(), identity: plan.identity },
        options: { preview: true, zodCheck: null },
      });
      if (!pre || pre.ok !== true) {
        host.report("status_gc", `GC 结果处理出错:${String(pre?.error ?? "").slice(0, 200)}`, text.slice(0, RAW_REPORT_MAX), gcExtra({ stage: "engine", finish_reason: finish, usage: meta.usage ?? null }));
        host.report("status_exception", String(pre?.error ?? "").slice(0, 500), String(pre?.stack ?? "").slice(0, 1500), gcExtra({ kind: "engine", channel: "llm" }));
        return previewResult("engine_error");
      }
      const gcView = projectGcView(pre.data, { registry: plan.registry, renderStamps });
      const t = commit.registerPreviewToken({
        id: tokenId,
        purpose: "gc",
        chatId: plan.chatId,
        msg: plan.m,
        msgId: plan.target,
        floorUid: plan.own.uid ?? null,
        swipeId: plan.sw,
        rawHash: plan.identity.rawHash,
        slotRef: plan.own.data,
        rev: plan.own.meta?.rev ?? null,
        wasLatest: true,
        mode: "latest",
        ops,
        dataAfter: pre.data,
        gcView,
        pauseReason,
        source: "GC",
        parseInvalid: parsedGc?.invalid,
        parseNotes: parsedGc?.notes,
      });
      kept = true;
      return previewResult("ok", {
        token: t.id,
        preview: {
          targetMsgId: plan.target,
          targetFloorUid: plan.own.uid ?? null,
          changes: pre.changes ?? [],
          dropped: pre.dropped ?? [],
          evicted: pre.evicted ?? [],
          dataAfter: pre.data,
          viewText: toYaml(gcView),
        },
        oldViewText: plan.yaml,
      });
    } catch (err) {
      if (isAbort(err)) return previewResult("aborted");
      host.report("status_gc", String(err?.message ?? err).slice(0, 500), "", gcExtra({ stage: "internal" }));
      return previewResult("engine_error", { reason: `${REASON_TEXT.exception}:${String(err?.message ?? err).slice(0, 120)}` });
    } finally {
      if (!kept) {
        safe(() => deps.setGcPending?.(false, { msgId: target, tokenId }));
        safe(() => host.countdown?.resumeCountdown?.(pauseReason));
      }
    }
  }

  // ================================================================== 提示词预览(只组装,不请求)

  async function buildPromptPreview({ msgId = null, kind = "extract", text = "", module = null } = {}) {
    const empty = (code) => ({ messages: [], staticHash: null, segments: [], code });
    try {
      if (kind === "gc") {
        const plan = planGc();
        if (plan.stop) return empty(plan.stop);
        return { messages: plan.assembled.messages, staticHash: plan.assembled.staticHash, segments: plan.assembled.segments ?? [] };
      }
      if (kind === "directive" || kind === "module_init") {
        if (kind === "module_init" && !MODULE_INIT_TARGETS.includes(module)) return empty("invalid_input");
        const plan = await planModelPreview({ flow: kind, directive: String(text ?? "").slice(0, 2000), module });
        if (plan.stop) return empty(plan.stop);
        return { messages: plan.assembled.messages, staticHash: plan.assembled.staticHash, segments: plan.assembled.segments ?? [] };
      }
      const { chat } = host.env();
      let target = toIndex(msgId);
      if (target === null) {
        for (let i = chat.length - 1; i >= 0; i--) {
          if (chat[i] && chat[i].is_user !== true) {
            target = i;
            break;
          }
        }
      }
      if (target === null || target < 0) return empty("floor_missing");
      const state = { msgId: target, swipeId: null };
      const plan = await planExtract(target, { kind: "preview" }, state);
      if (plan.stop) return empty(plan.stop[1]);
      return { messages: plan.assembled.messages, staticHash: plan.assembled.staticHash, segments: plan.assembled.segments ?? [] };
    } catch (err) {
      return { ...empty("engine_error"), error: String(err?.message ?? err).slice(0, 200) };
    }
  }

  return {
    runExtract,
    runDirectivePreview,
    runModuleInit,
    runGcPreview,
    buildPromptPreview,
    getRecentFailures,
    // 与 runner 同一实例的提交口(U12 可直接取它)
    commit,
  };
}

// 这两个函数给单测与集成单元核对口径
export { judgeInvalid, knownRootsOf };
