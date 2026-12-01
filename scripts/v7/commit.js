// v7 直接提交的统一提交口与预览令牌(设计 D0 七 二、D0 七 四、D5 三 4、D5 四、D5 七 2、D7 十)。
// 一切非模型写入(面板、YAML 编辑器、楼层管理器、GC 写入、开场白预设、基线重置、清理、恢复、撤销、
// 带到现在、仅订正本楼、向后传播、指令与模块初始化的确认)都经这里进引擎 applyDirect,再经 floor_io 写入。
// 每个写函数内部顺序固定:闸门 → Expect 核对 → 读目标槽自有快照 → 引擎 → 写入(带 Expect)→ 保存 → 返回;
// 批量函数每一步重新核对聊天,切聊天立即中止并报告已完成的楼数。
// 宿主能力全部经 createV7Commit(deps) 注入(D0 七 六),不 import status_logic.js;本文件没有顶层副作用。
// 写入闸门 isFloorWriteBlocked(D5 七 2)也在这里(createWriteGate),runner 的预览前置与面板共用同一实现。
import { hashText, normalizeFloorBody, reportIncident as utilReport, reportIncidentMerged as utilReportMerged, toStatusView } from "../utils.js";
import { META_ROOT, isPlainObject, stableJson } from "../status_roots.js";
import * as realEngine from "./engine.js";
import { diffToOps } from "./flatten.js";
import {
  classifySlot,
  currentSwipeId,
  findLineageBase,
  hasBusiness,
  latestStatusFloor,
  readOwnSnapshot,
  slotBody,
  slotSendDate,
  varsAt,
} from "./lineage.js";
import { addTokenOf, allocateFloorUid, capMetaLists, computeBaseRound, revCompareKey } from "./meta.js";
import { buildEffectiveRegistry, getFieldMeta, getModuleDef, isSystemField } from "./registry.js";
import { decodePathKey, encodePathKey, getAt, itemRefs, itemToken, setAt, unsetAt } from "./paths.js";
import { materializeStamps } from "./derive.js";
import { buildBrief, firstAiFingerprint } from "./modules/brief.js";

// ------------------------------------------------------------------ 常量

// 预览令牌有效期(D0 七 四)
export const TOKEN_TTL_MS = 10 * 60 * 1000;
// armed 令牌的硬超时、GC 待写的失效时长(D5 七 1)
export const ARMED_MAX_MS = 15 * 1000;
export const GC_PENDING_MAX_MS = 10 * 60 * 1000;
// 向后传播的楼数上限(D7 十 6)
export const PROPAGATE_MAX = 50;
const INCIDENT_WINDOW_MS = 10 * 60 * 1000;
const PARTIAL_WINDOW_MS = 30 * 60 * 1000;

// CommitCode(D0 七 一 4),中文名给面板提示;末尾几项是 runner 预览返回的码
export const COMMIT_CODES = Object.freeze({
  ok: "已写入",
  unchanged: "无变化",
  blocked_master: "总开关已关",
  blocked_status_off: "状态功能已关",
  not_v7: "本卡不是 v7",
  no_status_floor: "本聊天还没有状态快照",
  chat_changed: "已切换聊天",
  floor_missing: "楼已不存在",
  floor_moved: "楼已被改绑或删除",
  swipe_changed: "已切到其他回复",
  pending_slot: "该回复正在生成",
  body_changed: "正文已改变",
  data_changed: "数据已被其他写入改变",
  not_latest: "本楼已不是最新状态楼",
  blocked_generating: "该楼正在生成",
  blocked_extracting: "正在同步状态",
  blocked_countdown: "该楼倒计时中",
  blocked_gc_pending: "校准待确认",
  blocked_swiping: "正在切换回复",
  blocked_st_editing: "酒馆正在编辑该楼",
  token_expired: "预览已过期",
  token_mismatch: "预览对应的楼已变化",
  needs_confirm: "需要二次确认",
  conflict: "撤销冲突",
  invalid_input: "输入不合规",
  busy: "同步进行中,预览请稍后",
  engine_error: "处理出错",
  write_failed: "写入失败",
  save_unconfirmed: "已写入但保存未确认",
  api_failed: "副模型请求失败",
  guard_failed: "副模型输出无法使用",
  aborted: "已取消",
  module_disabled: "模块未启用",
});

// 令牌用途(D0 七 四)→ 引擎 purpose(D0 五(八))与写入事件的 reason(D5 七 3)
const TOKEN_PURPOSE = Object.freeze({
  directive: { engine: "directive", reason: "panel_edit" },
  module_init: { engine: "module_init", reason: "panel_edit" },
  gc: { engine: "gc", reason: "gc_write" },
  reset: { engine: "reset", reason: "reset" },
  cleanup: { engine: "cleanup", reason: "panel_edit" },
  bring: { engine: "user", reason: "bring" },
  propagate: { engine: "user", reason: "floor_fix" },
  restore: { engine: "restore", reason: "restore" },
});

// 写入后 CommitResult.ok 为真的码
const OK_CODES = new Set(["ok", "unchanged", "save_unconfirmed"]);
// 令牌核对失败时一并作废的码(楼已不是那一楼或已不是最新状态楼,重新预览才有意义;作废同时恢复它占用的
// 倒计时暂停与 GC 待写)。闸门拦下(抽取中、倒计时中等暂时状态)不作废,稍后可再提交
const TOKEN_DEAD_CODES = new Set(["token_expired", "token_mismatch", "chat_changed", "floor_missing", "floor_moved", "not_latest"]);
// floor_io 写入失败码里可以原样透出的
const WRITE_PASS_CODES = new Set([
  "chat_changed", "floor_missing", "floor_moved", "swipe_changed", "pending_slot", "data_changed", "invalid_input",
]);
const USER = "你";
const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);

// ------------------------------------------------------------------ 小工具

function clone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v));
}

function deref(v) {
  return v && typeof v.deref === "function" ? v.deref() : v;
}

function weak(obj) {
  return obj && typeof obj === "object" && typeof WeakRef === "function" ? new WeakRef(obj) : obj;
}

// 楼号数字化:数字或数字串(面板从 DOM 的 mesid 读到的是串);其余一律无效
export function toIndex(v) {
  let n = NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && v.trim() !== "") n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function curSwipe(m) {
  return currentSwipeId(m);
}

function isScalar(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function randId(prefix) {
  const c = globalThis.crypto;
  let hex = "";
  if (c && typeof c.getRandomValues === "function") {
    const b = new Uint8Array(6);
    c.getRandomValues(b);
    hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  } else {
    hex = Math.random().toString(16).slice(2, 14).padEnd(12, "0");
  }
  return prefix + hex;
}

// 空白折叠后的宽松相等(与引擎"与当前值相同"同一口径)
function looseEqual(a, b) {
  const fold = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v);
  if (isScalar(a) && isScalar(b)) return String(fold(a)) === String(fold(b)) && typeof a === typeof b;
  return stableJson(a ?? null) === stableJson(b ?? null);
}

function reasonOf(code) {
  return COMMIT_CODES[code] ?? String(code ?? "");
}

// CommitResult(D0 七 一 1);ok 缺省按码判定
export function commitResult(code, extra = {}) {
  const { ok, reason, ...rest } = extra;
  return {
    ok: typeof ok === "boolean" ? ok : OK_CODES.has(code),
    code,
    reason: reason ?? reasonOf(code),
    msgId: null,
    swipeId: null,
    oplogId: null,
    changes: [],
    dropped: [],
    warnings: [],
    conflicts: null,
    ...rest,
  };
}

// PreviewResult(D0 七 一 3)
export function previewResult(code, extra = {}) {
  const { ok, reason, token = null, preview = null, ...rest } = extra;
  return { ok: typeof ok === "boolean" ? ok : code === "ok", code, reason: reason ?? reasonOf(code), token, preview, ...rest };
}

// 变更行数组可能带不可枚举的 notes(展平的"系统子字段已忽略"),拼接后挂回去
function withNotes(list, notes) {
  if (Array.isArray(notes) && notes.length) Object.defineProperty(list, "notes", { value: notes, enumerable: false });
  return list;
}

// ------------------------------------------------------------------ 与宿主有关的读取(runner 共用)

function safe(fn, dflt) {
  try {
    return fn();
  } catch (_e) {
    return dflt;
  }
}

export function readHost(deps = {}) {
  const getCtx = () => safe(() => deps.getContext?.() ?? null, null);
  const chatIdOf = (ctx) => (ctx ? ctx.chatId ?? safe(() => ctx.getCurrentChatId?.(), null) ?? null : null);
  const env = () => {
    const ctx = getCtx();
    return { ctx, chat: Array.isArray(ctx?.chat) ? ctx.chat : [], chatId: chatIdOf(ctx) };
  };
  // 状态正文清洗(statusBodyFor(msgId) 返回 (text) → string);没注入时只去渲染标记
  const bodyFor = (idx) => {
    const f = safe(() => deps.statusBodyFor?.(idx), null);
    return typeof f === "function" ? f : normalizeFloorBody;
  };
  // bodyKey 是清洗配置指纹(D5 八 3 (7)):格归属判定的缓存键含它,改了状态正则之后按 P1 body_hash 的判定会重算。
  // 取自 deps.getStatusBodyKey()(U12 注入);没注入时与 lineage 缺省口径相同("fn")。每次读取都现取
  const cls = {
    bodyOf: (text, idx) => {
      try {
        return bodyFor(idx)(text);
      } catch (_e) {
        return normalizeFloorBody(text);
      }
    },
    get bodyKey() {
      const k = safe(() => deps.getStatusBodyKey?.(), null);
      return typeof k === "string" && k ? `cfg:${k}` : "fn";
    },
  };
  const masterOn = () => safe(() => (typeof deps.isMasterEnabled === "function" ? deps.isMasterEnabled() !== false : true), true);
  const statusOn = () =>
    safe(() => {
      const s = deps.getStatusSettings?.();
      return !s || s.status_enabled !== false;
    }, true);
  const isV7 = () => safe(() => (typeof deps.resolveStatusPipeline === "function" ? deps.resolveStatusPipeline() === "v7" : true), false);
  const report = (module, reason, raw, extra) =>
    safe(() => (typeof deps.reportIncident === "function" ? deps.reportIncident : utilReport)(module, reason, raw ?? "", extra ?? null));
  const reportMerged = (module, key, windowMs, reason, raw, extra) =>
    safe(() =>
      (typeof deps.reportIncidentMerged === "function" ? deps.reportIncidentMerged : utilReportMerged)(
        module, key, windowMs, reason, raw ?? "", extra ?? null,
      ),
    false);
  const dispatch = (name, detail) => {
    if (typeof deps.dispatch === "function") return safe(() => deps.dispatch(name, detail));
    try {
      if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
        globalThis.dispatchEvent(new CustomEvent(name, { detail }));
      }
    } catch (_e) {
      /* 事件派发失败不影响主流程 */
    }
  };
  const registry = () => {
    const active = safe(() => deps.getActiveModules?.(), []);
    return buildEffectiveRegistry({
      cardConfig: safe(() => deps.getCardModuleConfig?.(), null),
      globalConfig: safe(() => deps.getGlobalV7Config?.(), null),
      activeModules: Array.isArray(active) ? active : [],
      briefActive: safe(() => deps.isBriefActive?.(), false) === true,
    });
  };
  const userNames = () => {
    const ctx = getCtx();
    const data = safe(() => deps.getContextData?.(), null) ?? {};
    const names = [data.userName, ctx?.name1, ctx?.userName, ctx?.powerUserSettings?.persona_name, "_user"];
    return [...new Set(names.filter((n) => typeof n === "string" && n.trim()))];
  };
  // Zod 宽容检查(D4 十二 1):validateStatusData 抛错即不通过,issues 取 zodIssues
  const zodCheck = () => {
    if (typeof deps.validateStatusData !== "function") return null;
    const config = safe(() => deps.getZodConfig?.(), undefined);
    return (view, baseView) => {
      try {
        deps.validateStatusData(view, baseView, config ? { config } : undefined);
        return { ok: true, issues: [] };
      } catch (err) {
        const issues = Array.isArray(err?.zodIssues) ? err.zodIssues : Array.isArray(err?.issues) ? err.issues : [];
        return { ok: false, issues };
      }
    };
  };
  const panelMode = () => safe(() => deps.getPanelMode?.() ?? "both", "both");
  const genLifecycle = deps.genLifecycle ?? null;
  const countdown = deps.countdown ?? null;
  const countdownState = () => safe(() => countdown?.getCountdownState?.() ?? null, null);
  return {
    getCtx, chatIdOf, env, bodyFor, cls, masterOn, statusOn, isV7, report, reportMerged, dispatch, registry,
    userNames, zodCheck, panelMode, genLifecycle, countdown, countdownState,
  };
}

// 该格身份字段(D0 五(八) ctx.identity);floorUid 由调用方按 D5 八 4 分配
export function slotIdentity(host, chat, idx, swipeId, floorUid) {
  const m = chat[idx];
  const body = slotBody(m, swipeId);
  let bodyHash;
  try {
    bodyHash = hashText(host.bodyFor(idx)(body));
  } catch (_e) {
    bodyHash = hashText(normalizeFloorBody(body));
  }
  return {
    floorUid,
    rawHash: hashText(normalizeFloorBody(body)),
    bodyHash,
    sendDate: slotSendDate(m, swipeId) || null,
    swipeId,
  };
}

// ------------------------------------------------------------------ 写入闸门(D5 七 2)

// 酒馆正在编辑该楼:deps.isStEditing(idx) 给了就用;否则查 .mes[mesid] .mes_text 内的 .edit_textarea
function stEditing(deps, idx) {
  if (typeof deps.isStEditing === "function") return safe(() => !!deps.isStEditing(idx), false);
  return safe(() => {
    const doc = globalThis.document;
    if (!doc || typeof doc.querySelector !== "function") return false;
    return !!doc.querySelector(`.mes[mesid="${idx}"] .mes_text .edit_textarea`);
  }, false);
}

function armedActive(armed, now) {
  if (!armed || !armed.active) return false;
  const since = Number(armed.since);
  return !Number.isFinite(since) || now - since <= ARMED_MAX_MS;
}

function gcPendingActive(p, now) {
  if (!p || !p.active) return false;
  const since = Number(p.since);
  return !Number.isFinite(since) || now - since <= GC_PENDING_MAX_MS;
}

// 返回 isFloorWriteBlocked(msgId, {mode, purpose, lockToken, gcTokenId, allowNoSnapshot}) → {blocked, code, reason}。
// 持锁者豁免(核验遗留 6):lockToken 等于 lockHolder.token 时 locked 不算抽取中,排在持锁者之后的队列条目也不计;
// armed、补读与其余条件照查。gcTokenId 等于 GC 待写的令牌时(该 GC 令牌自己的提交)不按 gc_pending 拦。
// allowNoSnapshot:开场白预设写第 0 楼、清空楼的撤销(目标本来就没有快照),不按"最新状态楼之后"判 not_latest。
// 用哪套忙碌规则看目标楼实际是不是最新状态楼(D5 七 2"mode 为 latest(目标是最新状态楼)"),不信调用方给的 mode:
// 最新状态楼是下一次抽取的底座,仅订正、向后传播、旧楼保存等以 old 调用时写到它,同样要查锁、排队、armed、补读、
// GC 待写与倒计时,否则抽取读到的是写入前的底座,写入的值带不到新楼。allowNoSnapshot 的目标在最新状态楼之后时,
// 写入后它就成了最新状态楼,同样按这套规则
export function createWriteGate(deps = {}, hostIn = null) {
  const host = hostIn ?? readHost(deps);
  return function isFloorWriteBlocked(msgId, { mode = "latest", lockToken = null, gcTokenId = null, allowNoSnapshot = false } = {}) {
    const block = (code) => ({ blocked: true, code, reason: reasonOf(code) });
    if (!host.masterOn()) return block("blocked_master");
    if (!host.statusOn()) return block("blocked_status_off");
    const { ctx, chat } = host.env();
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || typeof m !== "object" || m.is_user === true) return block("floor_missing");
    if (Array.isArray(m.swipes) && m.swipes.length && curSwipe(m) >= m.swipes.length) return block("pending_slot");
    if (stEditing(deps, idx)) return block("blocked_st_editing");
    const swipeState = safe(() => ctx?.swipe?.state?.(), undefined);
    if (swipeState !== undefined && swipeState !== null && swipeState !== "none") return block("blocked_swiping");
    if (safe(() => !!host.genLifecycle?.isFloorGenerating?.(idx), false)) return block("blocked_generating");
    // 最新状态楼之后的 AI 楼不是直接提交目标(D5 三 4)
    const latest = latestStatusFloor(chat, host.cls);
    if (!allowNoSnapshot && idx > latest) return block("not_latest");
    const busy = safe(() => deps.getBusyInfo?.(), null) ?? {};
    const now = Date.now();
    const cd = busy.countdown ?? host.countdownState();
    const queued = Array.isArray(busy.queued) ? busy.queued : [];
    if (mode === "old" && idx < latest) {
      if (busy.running && toIndex(busy.running.msgId) === idx) return block("blocked_extracting");
      if (queued.some((q) => toIndex(q?.msgId) === idx)) return block("blocked_extracting");
      if (cd?.active && toIndex(cd.msgId) === idx) return block("blocked_countdown");
      return { blocked: false, code: null, reason: "" };
    }
    const holder = !!lockToken && busy.lockHolder?.token === lockToken;
    const locked = !!busy.locked && !holder;
    if (locked || (!holder && queued.length > 0) || armedActive(busy.armed, now) || !!busy.recallBusy) {
      return block("blocked_extracting");
    }
    if (gcPendingActive(busy.gcPending, now) && !(gcTokenId && busy.gcPending.tokenId === gcTokenId)) {
      return block("blocked_gc_pending");
    }
    // 倒计时指向该楼本身时拒写;指向别的楼(刚生成、尚无快照的新楼)时允许,由编辑会话以自己的原因暂停
    if (cd?.active && toIndex(cd.msgId) === idx) return block("blocked_countdown");
    return { blocked: false, code: null, reason: "" };
  };
}

// ------------------------------------------------------------------ 目标楼与 Expect

// 直接提交的目标楼(D5 三 4):缺省为最新状态楼;给了楼号时该楼必须有自有快照。
// 最新状态楼之后的楼(尚未抽取、倒计时中、跳过、失败、只有种子)一律不是目标,返回 not_latest
export function resolveDirectTarget(chat, { explicitIdx = null, cls = {} } = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const latest = latestStatusFloor(list, cls);
  if (explicitIdx === null || explicitIdx === undefined) {
    if (latest < 0) return { ok: false, idx: -1, code: "no_status_floor", reason: reasonOf("no_status_floor") };
    return { ok: true, idx: latest, code: "ok", reason: "", latest };
  }
  const idx = toIndex(explicitIdx);
  const m = idx === null ? null : list[idx];
  if (!m || typeof m !== "object" || m.is_user === true) {
    return { ok: false, idx: idx ?? -1, code: "floor_missing", reason: reasonOf("floor_missing") };
  }
  if (classifySlot(list, idx, curSwipe(m), cls).kind === "own") return { ok: true, idx, code: "ok", reason: "", latest };
  const code = idx > latest ? "not_latest" : "no_status_floor";
  return { ok: false, idx, code, reason: code === "no_status_floor" ? "该楼没有自有快照" : reasonOf(code), latest };
}

// Expect 逐项核对(D0 七 一 5);返回失败码或 null。mode 为 latest 时再核对最新状态楼仍是目标。
// swipeId 为本次实际要写的那一格(楼层管理器与概览手改可以指定非当前格);没给时为当前格。swipeId、rawHash、
// slotRef、rev、floorUid 都按这一格核对:调用方为非当前格记下的 Expect 不会被误判为 data_changed
function checkExpect(host, env, idx, ex, { mode, allowNoSnapshot = false, swipeId = null } = {}) {
  const { chat, chatId } = env;
  const m = chat[idx];
  if (!m || typeof m !== "object" || m.is_user === true) return "floor_missing";
  const sw = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
  if (isPlainObject(ex)) {
    if (ex.chatId !== undefined && (ex.chatId ?? null) !== chatId) return "chat_changed";
    if (ex.msgRef !== undefined && ex.msgRef !== null) {
      const want = deref(ex.msgRef);
      if (!want) return "floor_moved";
      if (want !== m) return "floor_moved";
    }
    if (Number.isInteger(ex.swipeId) && ex.swipeId !== sw) return "swipe_changed";
    if (typeof ex.rawHash === "string" && ex.rawHash && hashText(normalizeFloorBody(slotBody(m, sw))) !== ex.rawHash) {
      return "body_changed";
    }
    if (Object.hasOwn(ex, "slotRef") && ex.slotRef !== undefined) {
      const cur = varsAt(m, sw)?.grudge_data ?? null;
      const want = ex.slotRef === null ? null : deref(ex.slotRef) ?? {};
      if (cur !== want) return "data_changed";
    } else if (Number.isInteger(ex.rev)) {
      // rev 只作辅助:没给 slotRef 时才用它
      const cur = varsAt(m, sw)?.grudge_data?.[META_ROOT]?.rev;
      if (cur !== ex.rev) return "data_changed";
    }
    // 打开时记下的楼级 id 与此刻该格的可信 id 不同:这一格已属于别的楼(改绑或克隆)
    if (typeof ex.floorUid === "string" && ex.floorUid) {
      const cls = classifySlot(chat, idx, sw, host.cls);
      if (cls.kind === "own" && cls.trustedV7 && cls.uid && cls.uid !== ex.floorUid) return "floor_moved";
    }
  }
  if (mode === "latest" && !allowNoSnapshot && latestStatusFloor(chat, host.cls) !== idx) return "not_latest";
  return null;
}

// ------------------------------------------------------------------ 撤销用的纯函数(D7 十 9)

function metaKindOf(o) {
  if (typeof o?.m === "string" && o.m) return o.m;
  const k = String(o?.k ?? "");
  if (!k.startsWith("$")) return null;
  const at = k.indexOf(":");
  return at > 1 ? k.slice(1, at) : null;
}

function metaTargetOf(o) {
  const k = String(o?.k ?? "");
  const at = k.indexOf(":");
  return k.startsWith("$") && at > 0 ? k.slice(at + 1) : k;
}

// 业务口径的比较值:去掉系统字段与系统子字段(服饰tag、在场追踪的上次在场时间与离场时长、债务的发生时间)。
// 它们由代码派生,撤销与重做时引擎按当时的数据重新派生;整条目、整字段或对象项核对时不能因此判成冲突。
// segs 为值所在的路径(字典区两段是条目、三段是字段;单例区一段是整个根、两段是字段),其余层级原样返回
function bizValueOf(segs, value) {
  if (!Array.isArray(segs) || !segs.length || (!isPlainObject(value) && !Array.isArray(value))) return value;
  const root = segs[0];
  const def = getModuleDef(root);
  if (!def) return value;
  const stripField = (field, v) => {
    const fm = getFieldMeta(root, null, field);
    if (!fm || !isPlainObject(fm.sub)) return v;
    const sys = Object.entries(fm.sub).filter(([, sm]) => isSystemField(sm)).map(([k]) => k);
    if (!sys.length) return v;
    const clean = (o) => {
      if (!isPlainObject(o)) return o;
      const x = { ...o };
      for (const k of sys) delete x[k];
      return x;
    };
    return Array.isArray(v) ? v.map(clean) : clean(v);
  };
  const stripHolder = (obj) => {
    if (!isPlainObject(obj)) return obj;
    const x = {};
    for (const [f, fv] of Object.entries(obj)) {
      const fm = getFieldMeta(root, null, f);
      if (fm && isSystemField(fm)) continue;
      x[f] = stripField(f, fv);
    }
    return x;
  };
  const holderLen = def.kind === "entity_dict" ? 2 : 1;
  if (segs.length === holderLen) return stripHolder(value);
  if (segs.length === holderLen + 1) return stripField(segs[holderLen], value);
  return value;
}

// 列表项按业务口径的身份(对象项去掉系统子字段后再取 token)
function bizItemToken(listSegs, item) {
  return itemToken(isPlainObject(item) ? bizValueOf(listSegs, [item])[0] : item);
}

// 一条操作日志相对当前数据的冲突(撤销前核对:每个路径的当前值是否仍等于当时写入的值 a)。
// 系统字段与系统子字段不参与比较(见 bizValueOf):撤销删除、重做新建时它们会被重新派生
export function findUndoConflicts(entry, { view, meta }) {
  const out = [];
  const v = viewForEntry(entry, view);
  const mt = isPlainObject(meta) ? meta : {};
  for (const o of Array.isArray(entry?.ops) ? entry.ops : []) {
    if (!o || typeof o.k !== "string") continue;
    const kind = metaKindOf(o);
    if (kind) {
      const t = metaTargetOf(o);
      const want = o.ad ? null : o.a;
      let actual;
      let same;
      if (kind === "lock") {
        actual = mt.locks?.[t] ?? null;
        same = !!actual === !!want && (!actual || (actual.until_round ?? null) === (want.until_round ?? null));
      } else if (kind === "pin") {
        const d = decodePathKey(t);
        actual = !!mt.rows?.[d.segs[0]]?.[d.segs[1]]?.pin;
        same = actual === !!want;
      } else if (kind === "origin") {
        actual = mt.origin ?? null;
        same = (actual?.carried === true) === (want?.carried === true) && !!actual === !!want;
      } else if (kind === "pending") {
        actual = (Array.isArray(mt.pending_delete) ? mt.pending_delete : []).find((p) => p?.k === t) ?? null;
        same = !!actual === !!want;
      } else if (kind === "evicted") {
        const d = decodePathKey(t);
        actual = (Array.isArray(mt.evicted?.[d.segs[0]]) ? mt.evicted[d.segs[0]] : []).find((e) => e?.key === d.segs[1]) ?? null;
        same = !!actual === !!want;
      } else {
        same = true;
      }
      if (!same) out.push({ k: o.k, expected: want ?? null, actual: actual ?? null });
      continue;
    }
    const d = decodePathKey(o.k);
    if (d.entityOp === "rename") {
      // 前后都没有改名的(删掉改过名的条目时连带移除的改名记录)只动了覆盖层,覆盖层按 ovb 复原,不核对;
      // 否则镜像出的撤销记录拿"没有改名"去比已复原的改名记录,重做必报假冲突
      if (o.bd && o.ad) continue;
      const cur = mt.overlay?.[o.k];
      const now = isPlainObject(cur) && !cur.del ? cur.v ?? null : null;
      const want = o.ad ? null : o.a ?? null;
      if (stableJson(now) !== stableJson(want)) out.push({ k: o.k, expected: want, actual: now });
      continue;
    }
    // 前后都没有数据的是只动了覆盖层的条目(移除覆盖、删除标记),不核对数据
    if (o.bd && o.ad) continue;
    if (d.item) {
      if (o.ad) continue;
      const listSegs = d.segs.slice(0, d.item.atSeg + 1);
      const list = getAt(v, listSegs).value;
      const want = bizItemToken(listSegs, o.a);
      const has = Array.isArray(list) && list.some((x) => bizItemToken(listSegs, x) === want);
      if (!has) out.push({ k: o.k, expected: o.a ?? null, actual: null });
      continue;
    }
    const cur = getAt(v, d.segs);
    if (o.ad) {
      if (cur.found) out.push({ k: o.k, expected: null, actual: cur.value });
    } else if (!cur.found || !looseEqual(bizValueOf(d.segs, cur.value), bizValueOf(d.segs, o.a))) {
      out.push({ k: o.k, expected: o.a ?? null, actual: cur.found ? cur.value : null });
    }
  }
  return out;
}

// 字典区的根(角色两组、角色档案、模块簿册):两段路径是条目
function isEntityRoot(root) {
  return getModuleDef(root)?.kind === "entity_dict";
}

function isSingletonRoot(root) {
  return getModuleDef(root)?.kind === "singleton";
}

// 引擎本次实际执行的改名(changes 里 kind 为 rename 的,按执行顺序):[{root, from, to}]
function renamesOf(changes) {
  const out = [];
  for (const c of Array.isArray(changes) ? changes : []) {
    if (c?.kind !== "rename" || typeof c.k !== "string" || typeof c.after !== "string" || !c.after) continue;
    const d = decodePathKey(c.k);
    if (d.segs.length !== 2) continue;
    out.push({ root: d.segs[0], from: typeof c.before === "string" && c.before ? c.before : d.segs[1], to: c.after });
  }
  return out;
}

// 把提交前的业务视图按本次改名换成提交后的名字(原位置,链式改名依次执行);只换键,不拷贝条目
function renamedView(view, renames) {
  let out = isPlainObject(view) ? view : {};
  for (const r of renames) {
    const grp = out[r.root];
    if (!isPlainObject(grp) || !Object.hasOwn(grp, r.from) || Object.hasOwn(grp, r.to)) continue;
    const next = {};
    for (const [k, val] of Object.entries(grp)) next[k === r.from ? r.to : k] = val;
    out = { ...out, [r.root]: next };
  }
  return out;
}

// 提交后的名字在提交前叫什么(按本次改名倒推)
function nameBefore(renames, root, name) {
  let n = name;
  for (let i = renames.length - 1; i >= 0; i--) if (renames[i].root === root && renames[i].to === n) n = renames[i].from;
  return n;
}

// obj 里等于 ek 或以 "ek." 开头的键(副本)
function pickUnder(obj, ek) {
  const out = {};
  for (const [k, val] of Object.entries(isPlainObject(obj) ? obj : {})) if (k === ek || k.startsWith(ek + ".")) out[k] = clone(val);
  return out;
}

// obj 里 ek 及其后代的键整体换成 repl 里的(返回新对象)
function replaceUnder(obj, ek, repl) {
  const out = {};
  for (const [k, val] of Object.entries(isPlainObject(obj) ? obj : {})) if (k !== ek && !k.startsWith(ek + ".")) out[k] = val;
  for (const [k, val] of Object.entries(isPlainObject(repl) ? repl : {})) out[k] = clone(val);
  return out;
}

// 把 obj 的 key 挪到第 pos 个位置(按插入序,越界放末尾),返回新对象
function placeAt(obj, key, pos) {
  const keys = Object.keys(obj).filter((k) => k !== key);
  keys.splice(Math.max(0, Math.min(pos, keys.length)), 0, key);
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

// 本次直接提交的附加日志:撤销与重做要用、引擎日志里没有的几类(都以 "$<类>:" 为键,核对冲突时不参与):
//  · $created:<实体键>  本次新建的条目(提交前没有、提交后有;改名改来的不算,提交前的名字先按本次改名换过):
//    撤销时整条删掉,不按字段逐个删(新建时引擎按必填与派生补上的字段不在日志里,逐个删会留下空壳)
//  · $newlist:<字段键>  本次建出的列表字段(原来没有,或原来是单个值):撤销后列表空了就删掉,只剩原来那个值就还原
//  · $evictnew:<实体键> 本次删行时记下的淘汰记录(含系统字段 sys):撤销时移除它并按 sys 复原行的系统字段,重做时加回
//  · $entdel:<实体键>   本次删掉的条目删前的位置、时效表与不完整记录:撤销时按原样放回
//  · $pending:<实体键>  本次新增或连带移除的待确认删除登记(引擎日志只记"忽略"这一种):撤销时按 b 复原
// 各条 b、a 的含义与普通路径相同(bd、ad 为"那一侧没有"),镜像成撤销记录后照常互换
export function commitExtraOps({ beforeData = null, beforeMeta = null, out } = {}) {
  const extra = [];
  if (!out || !isPlainObject(out.data)) return extra;
  const rec = (kind, target, b, a) => ({
    k: `$${kind}:${target}`,
    b: b === undefined ? null : b,
    bd: b === undefined,
    a: a === undefined ? null : a,
    ad: a === undefined,
    ovb: null,
    m: kind,
  });
  const present = (o, k) => isPlainObject(o) && Object.hasOwn(o, k) && o[k] !== undefined && o[k] !== null;
  const renames = renamesOf(out.changes);
  const before = renamedView(toStatusView(isPlainObject(beforeData) ? beforeData : {}), renames);
  const after = toStatusView(out.data);
  for (const [root, grp] of Object.entries(after)) {
    if (!isPlainObject(grp)) continue;
    const pre = isPlainObject(before[root]) ? before[root] : {};
    if (isEntityRoot(root)) {
      for (const [name, ent] of Object.entries(grp)) {
        if (!Object.hasOwn(pre, name)) {
          extra.push(rec("created", encodePathKey([root, name]), undefined, true));
          continue;
        }
        if (!isPlainObject(ent)) continue;
        const pent = isPlainObject(pre[name]) ? pre[name] : {};
        for (const [f, val] of Object.entries(ent)) {
          if (!Array.isArray(val) || Array.isArray(pent[f])) continue;
          extra.push(rec("newlist", encodePathKey([root, name, f]), present(pent, f) ? clone(pent[f]) : undefined, true));
        }
      }
    } else if (isSingletonRoot(root)) {
      for (const [f, val] of Object.entries(grp)) {
        if (!Array.isArray(val) || Array.isArray(pre[f])) continue;
        extra.push(rec("newlist", encodePathKey([root, f]), present(pre, f) ? clone(pre[f]) : undefined, true));
      }
    }
  }
  for (const [root, grp] of Object.entries(before)) {
    if (!isEntityRoot(root) || !isPlainObject(grp)) continue;
    const post = isPlainObject(after[root]) ? after[root] : {};
    const names = Object.keys(grp);
    for (const name of names) {
      if (Object.hasOwn(post, name)) continue;
      const preEk = encodePathKey([root, nameBefore(renames, root, name)]);
      const info = { pos: names.indexOf(name), ts: pickUnder(beforeMeta?.ts, preEk), incomplete: pickUnder(beforeMeta?.incomplete, preEk) };
      extra.push(rec("entdel", encodePathKey([root, name]), info, undefined));
    }
  }
  const evNow = isPlainObject(out.meta?.evicted) ? out.meta.evicted : {};
  for (const e of Array.isArray(out.evicted) ? out.evicted : []) {
    if (typeof e?.module !== "string" || typeof e.key !== "string") continue;
    const stored = (Array.isArray(evNow[e.module]) ? evNow[e.module] : []).find((x) => x?.key === e.key);
    if (stored) extra.push(rec("evictnew", encodePathKey([e.module, e.key]), undefined, clone(stored)));
  }
  const byK = (list) => new Map((Array.isArray(list) ? list : []).filter((p) => typeof p?.k === "string").map((p) => [p.k, p]));
  const pb = byK(beforeMeta?.pending_delete);
  const pa = byK(out.meta?.pending_delete);
  for (const [k, p] of pa) if (!pb.has(k)) extra.push(rec("pending", k, undefined, clone(p)));
  for (const [k, p] of pb) if (!pa.has(k)) extra.push(rec("pending", k, clone(p), undefined));
  return extra;
}

// 改名时引擎把旧名下的覆盖层条目搬到新名下,新名一侧的日志按"原来没有"记(b 为空);这些字段与列表项提交前其实都在,
// 只是名字不同。按提交前的数据(字段)或旧名一侧日志里的覆盖层旧条目(列表项)把 b 补上:撤销时按原值写回,
// 不会当成本次新建而删掉(同批里又改了或删了这一字段时同样写回原值)。ops 就地修改
export function fixMovedOps(ops, renames, beforeView) {
  if (!Array.isArray(ops) || !Array.isArray(renames) || !renames.length) return;
  const byKey = new Map(ops.filter((o) => typeof o?.k === "string").map((o) => [o.k, o]));
  const before = isPlainObject(beforeView) ? beforeView : {};
  for (const o of ops) {
    if (!o || typeof o.k !== "string" || metaKindOf(o) || !o.bd) continue;
    const d = decodePathKey(o.k);
    if (d.entityOp || d.segs.length < 3) continue;
    const [root, name] = d.segs;
    const pre = nameBefore(renames, root, name);
    if (pre === name) continue;
    const newEk = encodePathKey([root, name]);
    if (!o.k.startsWith(newEk + ".")) continue;
    const oldKey = encodePathKey([root, pre]) + o.k.slice(newEk.length);
    if (!d.item) {
      const got = getAt(before, [root, pre, ...d.segs.slice(2)]);
      if (got.found) {
        o.b = clone(got.value);
        o.bd = false;
      }
      continue;
    }
    const e = byKey.get(oldKey)?.ovb;
    if (isPlainObject(e) && !e.del && e.v !== undefined && e.v !== null) {
      o.b = clone(e.v);
      o.bd = false;
    } else if (d.item.kind === "t") {
      const list = getAt(before, [root, pre, ...d.segs.slice(2, d.item.atSeg + 1)]).value;
      const hit = itemRefs(Array.isArray(list) ? list : []).find((r) => r.ref === String(d.item.id));
      if (hit) {
        o.b = clone(list[hit.index]);
        o.bd = false;
      }
    }
  }
}

// 撤销或重做一条日志时要执行的改名(与 buildUndoOps 同一口径):[{root, from, to}]
function undoRenamesOf(entry) {
  const out = [];
  for (const o of Array.isArray(entry?.ops) ? entry.ops : []) {
    if (!o || typeof o.k !== "string" || metaKindOf(o)) continue;
    const d = decodePathKey(o.k);
    if (d.entityOp !== "rename" || d.segs.length !== 2) continue;
    const cur = o.ad ? d.segs[1] : o.a?.to;
    const target = o.bd ? d.segs[1] : o.b?.to;
    if (typeof cur === "string" && typeof target === "string" && cur && target && cur !== target) out.push({ root: d.segs[0], from: cur, to: target });
  }
  return out;
}

// 按日志里数据路径所用的名字查的视图:撤销原始记录时就是当前视图;撤销一条撤销记录(重做)时当前是提交前的名字,
// 先按重做要执行的改名换成提交后的名字
function viewForEntry(entry, view) {
  const v = isPlainObject(view) ? view : {};
  return entry?.undo_of ? renamedView(v, undoRenamesOf(entry)) : v;
}

// 撤销后的覆盖层(D7 十 9"覆盖层对应条目恢复为 ovb"):以撤销前的覆盖层为底,日志里记过的键一律取 ovb(原来没有就
// 删掉);其余键按本次撤销实际执行的改名换到现在的名字(之后的提交在改名后的条目上留下的手改随条目回到原名)。
// 引擎为撤销本身写下的覆盖层条目一律不要:撤销不是一次新的手改,留下它们会让重提取时多出原来没有的手改或删除标记。
// dropPrefixes 下的键(本次整条删掉的新建条目的后代)一并去掉。
// 键序:撤销前就在的键原位保留或原位换成 ovb;日志里记过而撤销前已不在的键(被这次提交删掉或移走的)接在末尾
export function restoreOverlay(preOverlay, entry, moves = [], dropPrefixes = []) {
  const logged = new Map();
  for (const o of Array.isArray(entry?.ops) ? entry.ops : []) {
    if (o && typeof o.k === "string" && !metaKindOf(o)) logged.set(o.k, isPlainObject(o.ovb) ? o.ovb : null);
  }
  const moveKey = (k) => {
    let x = k;
    for (const [a, b] of moves) if (x.startsWith(a + ".")) x = b + x.slice(a.length);
    return x;
  };
  const out = {};
  const placed = new Set();
  const place = (k) => {
    if (placed.has(k)) return;
    placed.add(k);
    const e = logged.get(k);
    if (e) out[k] = clone(e);
  };
  for (const [k, e] of Object.entries(isPlainObject(preOverlay) ? preOverlay : {})) {
    if (logged.has(k)) {
      place(k);
      continue;
    }
    if (dropPrefixes.some((p) => k.startsWith(p))) continue;
    const t = moveKey(k);
    if (logged.has(t)) {
      place(t);
      continue;
    }
    if (!Object.hasOwn(out, t)) out[t] = e;
  }
  for (const k of logged.keys()) place(k);
  return out;
}

function mkOp(kind, segs, value, item = null, flags = {}) {
  return { kind, segs: [...segs], item, value: value ?? null, line: 0, raw: "", source: USER, flags: { ...flags } };
}

// 列表里与 value 对应的项的引用:先按原值找,找不到再按业务口径(对象项去掉系统子字段)找
function refOfItem(listSegs, list, value) {
  if (!Array.isArray(list)) return null;
  const refs = itemRefs(list);
  const exact = itemToken(value);
  const want = bizItemToken(listSegs, value);
  const hit = refs.find((r) => r.token === exact) ?? refs.find((r) => bizItemToken(listSegs, list[r.index]) === want);
  return hit ? hit.ref : null;
}

// 撤销一条日志要执行的变更:数据路径按旧值 b 写回,改名条目反向改名,元数据类改动转元操作或写后修补(post)。
// view 为当前业务视图。日志里的数据路径用的是那次提交之后的名字:撤销原始记录时当前正是这些名字,先写数据、后反向
// 改名;撤销一条撤销记录(即重做)时当前是提交前的名字,先改名、后写数据。
// 返回 {ops, metaOps, post, wholeDel, renames}:
//  · wholeDel 为整条删掉的新建条目(日志里的 $created;改名改来的名字不算,交给反向改名);
//  · post.entities 为这次提交删掉、撤销时要按删前整值放回的条目(带 $entdel 记下的位置、时效表与不完整记录);
//  · post.rowSys、post.newLists、post.evicted、post.pending、post.origin 由写后修补执行
export function buildUndoOps(entry, { view }) {
  const v = viewForEntry(entry, view);
  const list = Array.isArray(entry?.ops) ? entry.ops : [];
  const dataOps = [];
  const renameOps = [];
  const metaOps = [];
  const post = { origin: undefined, pending: [], evicted: [], rowSys: [], newLists: [], entities: [] };
  // 本条日志里改名改到的名字:那是改名改来的条目,不是新建的,不整条删(防护;提交时记 $created 已排除它们)
  const renameTargets = new Set();
  for (const o of list) {
    if (!o || typeof o.k !== "string" || metaKindOf(o)) continue;
    const d = decodePathKey(o.k);
    if (d.entityOp === "rename" && d.segs.length === 2 && !o.ad && typeof o.a?.to === "string") renameTargets.add(encodePathKey([d.segs[0], o.a.to]));
  }
  // 这条日志新建的条目(提交时记下的 $created):撤销改为整条删掉,其下各字段不再逐个处理
  const wholeDel = new Set();
  for (const o of list) {
    if (metaKindOf(o) !== "created" || !o.bd) continue;
    const ek = metaTargetOf(o);
    if (renameTargets.has(ek)) continue;
    const d = decodePathKey(ek);
    if (d.segs.length !== 2 || !isPlainObject(getAt(v, d.segs).value)) continue;
    wholeDel.add(ek);
    dataOps.push(mkOp("del", d.segs, null, null, { confirmedProtected: true }));
  }
  const underWhole = (segs) => segs.length >= 3 && wholeDel.has(encodePathKey(segs.slice(0, 2)));
  const entdel = new Map();
  for (const o of list) {
    if (!o || typeof o.k !== "string") continue;
    const kind = metaKindOf(o);
    if (kind) {
      const t = metaTargetOf(o);
      const b = o.bd ? null : o.b ?? null;
      if (kind === "created") continue;
      if (kind === "lock") {
        metaOps.push(
          b ? { kind: "lock", k: t, scope: b.scope ?? "field", until_round: b.until_round ?? null, source: USER } : { kind: "unlock", k: t, source: USER },
        );
      } else if (kind === "pin") {
        metaOps.push({ kind: b ? "pin" : "unpin", k: t, scope: "row", source: USER });
      } else if (kind === "origin") {
        post.origin = b;
      } else if (kind === "pending") {
        post.pending.push({ k: t, entry: b });
      } else if (kind === "evicted") {
        post.evicted.push({ k: t, entry: b });
      } else if (kind === "evictnew") {
        // 这次删行记下的淘汰记录:撤销时移除它、行的系统字段按它的 sys 复原;撤销记录里(重做)把它加回
        if (o.bd && isPlainObject(o.a)) {
          post.evicted.push({ k: t, entry: null });
          if (isPlainObject(o.a.sys)) post.rowSys.push({ k: t, sys: o.a.sys });
        } else if (!o.bd && isPlainObject(o.b)) {
          post.evicted.push({ k: t, entry: o.b });
        }
      } else if (kind === "newlist") {
        if (o.a === true) post.newLists.push({ k: t, before: o.bd ? undefined : o.b });
      } else if (kind === "entdel") {
        if (!o.bd && isPlainObject(o.b)) entdel.set(t, o.b);
      }
      continue;
    }
    const d = decodePathKey(o.k);
    if (d.entityOp === "rename") {
      const root = d.segs[0];
      const orig = d.segs[1];
      const cur = o.ad ? orig : o.a?.to;
      const target = o.bd ? orig : o.b?.to;
      if (typeof cur === "string" && typeof target === "string" && cur && target && cur !== target) {
        // 整条删掉的新建条目不再改名回去
        if (!wholeDel.has(encodePathKey([root, cur]))) renameOps.push(mkOp("rename", [root, cur], { to: target, addAlias: false }));
      }
      continue;
    }
    if (o.bd && o.ad) continue;
    if (underWhole(d.segs)) continue;
    if (d.item) {
      const listSegs = d.segs.slice(0, d.item.atSeg + 1);
      const cur = getAt(v, listSegs).value;
      if (!o.ad) {
        const ref = refOfItem(listSegs, cur, o.a);
        if (!ref) continue;
        const item = { atSeg: listSegs.length - 1, kind: "t", id: ref };
        if (o.bd) dataOps.push(mkOp("del", listSegs, null, item));
        else dataOps.push(mkOp("set", listSegs, clone(o.b), item));
      } else if (!o.bd) {
        // 该项被删:加回(对象项整项追加)
        dataOps.push(mkOp("add", listSegs, clone(o.b)));
      }
      continue;
    }
    if (o.bd) {
      dataOps.push(mkOp("del", d.segs, null, null, { confirmedProtected: true }));
    } else {
      // 系统字段与系统子字段不随"你"的写入(写了只会被引擎丢弃并记账,出现用户没遇到的丢弃行与事故):
      // 由引擎按当时的数据派生
      dataOps.push(mkOp(isScalar(o.b) ? "set" : "put", d.segs, isScalar(o.b) ? o.b : bizValueOf(d.segs, clone(o.b))));
      // 这次提交删掉了整个条目:引擎按你手改重建会补派生字段,写后修补再按日志里删前的整值(含系统字段)原样放回
      if (o.ad && d.segs.length === 2 && isEntityRoot(d.segs[0]) && isPlainObject(o.b)) post.entities.push({ k: o.k, value: clone(o.b) });
    }
  }
  for (const e of post.entities) e.info = entdel.get(e.k) ?? null;
  const ops = entry?.undo_of ? [...renameOps, ...dataOps] : [...dataOps, ...renameOps];
  return {
    ops,
    metaOps,
    post,
    wholeDel: [...wholeDel],
    renames: renameOps.map((r) => ({ root: r.segs[0], from: r.segs[1], to: r.value.to })),
  };
}

// 撤销记录:与被撤销的那条镜像(b 与 a 互换),撤销它即重做
function mirrorOps(entry, curOverlay) {
  return (Array.isArray(entry?.ops) ? entry.ops : []).map((o) => {
    const m = metaKindOf(o);
    const out = { k: o.k, b: o.a ?? null, bd: !!o.ad, a: o.b ?? null, ad: !!o.bd, ovb: m ? null : clone(curOverlay?.[o.k] ?? null) };
    if (typeof o.m === "string") out.m = o.m;
    return out;
  });
}

// 覆盖层条目转成变更行(来源 你):带入手改(D7 十 8)。对接规则(实现期修订三 2):
//  · 删除标记的 "#add:" 条目跳过;"#add:" 的 "~n" 后缀只作区分,按条目的 v 追加;
//  · 改名追加的旧名(同一别称列表里有同 token 的删除标记 "#add:")的 "#t:" 条目按旧名 token 定位:改值的在改名之后
//    按旧名 token 改;删掉的不另写删除,改为改名时不追加旧名(改名之后删新名下的项,路径解析时新名还不在,会被当成
//    目标不存在丢掉);
//  · 其余 "#t:" 条目:opts.view(带入目标格的业务视图,带入前)给出时,按键里的项引用在目标列表里找,找不到而条目带
//    bt(去掉系统子字段的业务 token)时按 bt 找唯一一项,改用该项此刻的引用;删除找不到、或改后的值已在的,不再生成。
//  · 新名下整个 别称 字段被删:改名不再追加旧名(重放是改名先行追加、字段删除在后清掉;带入时这条删除换回原名排在
//    改名之前,改名再追加就多出一个别称)。
// 给了 view 时,在目标格上落空的变更不生成,与重放同一口径(重放对它们不记丢弃,带入也不该报"没有生效"):
//  · 删除(条目、字段、列表项)只对目标格此刻有的对象生成;排在改名之后的条目删除,被改名改走的原名算没有;
//  · 原名不在目标格的改名:目标格已有新名、或新名下另有覆盖层条目会把它建出来时不生成(同重放"两个名字都不在、
//    新名由覆盖层重建"不算冲突),针对改名追加的旧名的改值条目改为追加;其余照常生成,由引擎记目标不存在;
//  · "#add:" 对象项:目标列表里已有业务相同(去掉系统子字段)的项,且这类项比 opts.baseView(目标格血统底座的
//    业务视图)多出来,说明目标格的模型这次也写了这一项,不再追加第二份,每一项只顶替一条。底座里原有的同样内容
//    不算:你在它之外另加的一份照常带入(与引擎重放 "#add:" 对象项同一口径)。
// 顺序与重提取时覆盖层的重放同一口径(改名先行,删除标记排在改名之前的只有改名目标名上的):
//  改名目标名上的条目删除 → 改名条目名下的删除(换回改名前的名字,在改名之前执行)→ 改名 → 其余条目删除 → 字段值
//  → 列表项 → 新增项。改名之后按新名写入的只有写入类(set、put、add):新名在路径解析时还不存在,删除会被判目标不存在
export function overlayToOps(overlay, { view = null, baseView = null } = {}) {
  const entries = Object.entries(isPlainObject(overlay) ? overlay : {}).filter(([, e]) => isPlainObject(e));
  const v = isPlainObject(view) ? view : null;
  const bv = isPlainObject(baseView) ? baseView : null;
  // 目标格此刻有没有这个路径;没给 view 时一律当作有(照常生成,由引擎判)
  const has = (segs) => !v || getAt(v, segs).found;
  // 改名条目(链式改名已合并成"原名 → 最终名")
  const renames = [];
  for (const [k, e] of entries) {
    const d = decodePathKey(k);
    if (d.entityOp !== "rename" || d.segs.length !== 2) continue;
    if (!isPlainObject(e.v) || typeof e.v.to !== "string" || !e.v.to) continue;
    const r = { root: d.segs[0], from: d.segs[1], to: e.v.to, addAlias: !!e.v.addAlias, skip: false };
    // alias:生成的改名是否追加旧名(addAlias 记的是原格里的实际效果,下面按删除条目再调整)
    r.alias = r.addAlias;
    if (!has([r.root, r.from])) {
      const under = `${encodePathKey([r.root, r.to])}.`;
      // 改名自己追加旧名的那条别称 "#add:"(v 为原名)不算"新名会由覆盖层建出",否则会凭空建出只有别称的空壳
      const ownAlias = (k2, e2) => {
        const d2 = decodePathKey(k2);
        return d2.item?.kind === "add" && d2.segs.length === 3 && d2.segs[0] === r.root && d2.segs[1] === r.to && d2.segs[2] === "别称" && e2?.v === r.from;
      };
      r.skip = has([r.root, r.to]) || entries.some(([k2, e2]) => k2.startsWith(under) && !ownAlias(k2, e2));
      // 两个名字都不在、也没有别的条目建出新名:这一回复里没有这个角色,改名与它追加旧名的别称都不生成
      r.drop = !r.skip;
    }
    renames.push(r);
  }
  const live = renames.filter((r) => !r.skip && !r.drop);
  const dropped = renames.filter((r) => r.drop);
  const droppedAlias = (listSegs, value) =>
    listSegs.length === 3 && listSegs[2] === "别称" && dropped.some((r) => r.root === listSegs[0] && r.to === listSegs[1] && value === r.from);
  // 新名条目键 → 原名(只算生成的改名):按改名前的名字读目标格,改名条目名下的删除换回原名
  const oldNameOf = new Map(live.map((r) => [encodePathKey([r.root, r.to]), r.from]));
  // 被改名改走的原名:排在改名之后的条目删除、字段删除落在这里的,原名已经不在
  const movedAway = new Set(live.filter((r) => has([r.root, r.from])).map((r) => encodePathKey([r.root, r.from])));
  const entityGone = (segs) => segs.length >= 2 && isEntityRoot(segs[0]) && movedAway.has(encodePathKey(segs.slice(0, 2)));
  for (const [k, e] of entries) {
    if (e.del !== true) continue;
    const d = decodePathKey(k);
    if (d.item || d.entityOp || d.segs.length !== 3 || d.segs[2] !== "别称") continue;
    for (const r of live) if (r.root === d.segs[0] && r.to === d.segs[1]) r.alias = false;
  }
  // 路径按改名前的名字(目标格此刻的名字)
  const toOld = (segs) => {
    if (segs.length < 2) return segs;
    const old = oldNameOf.get(encodePathKey(segs.slice(0, 2)));
    return old === undefined ? segs : [segs[0], old, ...segs.slice(2)];
  };
  const underRenamed = (segs) => segs.length >= 3 && oldNameOf.has(encodePathKey(segs.slice(0, 2)));
  // 改名追加旧名的记号:别称列表上与旧名同 token 的删除标记 "#add:"
  const aliasMarks = new Set();
  for (const [k, e] of entries) {
    const d = decodePathKey(k);
    if (d.item?.kind !== "add" || e.del !== true || d.segs.length !== 3 || d.segs[2] !== "别称") continue;
    aliasMarks.add(`${encodePathKey(d.segs)}\u0000${addTokenOf(d.item.id)}`);
  }
  const aliasRename = (listSegs, id) => {
    if (listSegs.length !== 3 || listSegs[2] !== "别称") return null;
    const r = renames.find((x) => x.addAlias && x.root === listSegs[0] && x.to === listSegs[1]);
    if (!r || itemToken(r.from) !== addTokenOf(id)) return null;
    return aliasMarks.has(`${encodePathKey(listSegs)}\u0000${addTokenOf(id)}`) ? r : null;
  };
  // 目标格此刻的列表(按改名前的名字读)
  const listIn = (listSegs) => {
    if (!v) return null;
    const got = getAt(v, toOld(listSegs));
    return got.found && Array.isArray(got.value) ? got.value : null;
  };
  // "#add:" 对象项被目标格的模型新写出的同样一项顶替的次数(按列表与业务 token 计)。同一列表里有 "#t:" 条目的 bt
  // 与它业务相同(你改过或删过同样内容的一项)时不顶替:目标格里那一项归那条改动
  const editedBts = new Set();
  for (const [k, e] of entries) {
    const d = decodePathKey(k);
    if (d.item?.kind === "t" && typeof e.bt === "string" && e.bt) editedBts.add(`${encodePathKey(d.segs.slice(0, d.item.atSeg + 1))}\u0000${e.bt}`);
  }
  // 目标格里业务身份为 want 的项比血统底座多出来(这次模型新写的)且还没被认领的,认领一项,返回它此刻的项引用
  const absorbed = new Map();
  const claimTwinRef = (listSegs, want) => {
    const list = listIn(listSegs);
    if (!list) return null;
    if (editedBts.has(`${encodePathKey(listSegs)}\u0000${want}`)) return null;
    const count = (arr) => (Array.isArray(arr) ? arr.filter((x) => bizItemToken(listSegs, x) === want).length : 0);
    const key = `${encodePathKey(listSegs)}\u0000${want}`;
    const used = absorbed.get(key) ?? 0;
    if (count(list) - count(bv ? getAt(bv, toOld(listSegs)).value : null) - used <= 0) return null;
    absorbed.set(key, used + 1);
    const refs = itemRefs(list);
    for (let i = refs.length - 1; i >= 0; i--) if (bizItemToken(listSegs, list[refs[i].index]) === want) return refs[i].ref;
    return null;
  };
  // 手加记录的身份:带 ob(最初的业务身份)的按 ob,你有意多加的一份(twin)不参与认领
  const addIdentity = (listSegs, e) => {
    if (e?.twin === true) return null;
    if (typeof e?.ob === "string" && e.ob) return e.ob;
    if (isPlainObject(e?.v)) return bizItemToken(listSegs, e.v);
    return typeof e?.v === "string" && e.v ? itemToken(e.v) : null;
  };
  const adopts = [];
  // "#t:" 条目在目标格的项引用;undefined 表示不必生成(删除找不到、改后的值已在)
  const locateRef = (listSegs, id, e, subSegs) => {
    const list = listIn(listSegs);
    if (!list) return v && e.del ? undefined : id;
    const refs = itemRefs(list);
    if (refs.some((r) => r.ref === id)) return id;
    if (typeof e.bt === "string" && e.bt) {
      const hits = refs.filter((r) => bizItemToken(listSegs, list[r.index]) === e.bt);
      if (hits.length === 1) return hits[0].ref;
    }
    if (e.del) return undefined;
    if (!subSegs.length && e.v !== null && e.v !== undefined && list.some((x) => itemToken(x) === itemToken(e.v))) return undefined;
    return id;
  };

  const out = { targetDels: [], preDels: [], entityDels: [], fields: [], items: [], adds: [] };
  let nid = 0;
  for (const [k, e] of entries) {
    const d = decodePathKey(k);
    if (!d.segs.length || d.entityOp === "rename") continue;
    // 字典区的条目级条目(单例区两段是字段,不在此列):只有删除标记
    if (!d.item && d.segs.length === 2 && isEntityRoot(d.segs[0])) {
      if (!e.del || !has(d.segs)) continue;
      const op = mkOp("del", d.segs, null, null, { confirmedProtected: true });
      // 删的是改名的目标名(先删原来的同名条目,再把别的条目改名过来):排在改名之前
      if (oldNameOf.has(encodePathKey(d.segs))) out.targetDels.push(op);
      else if (!entityGone(d.segs)) out.entityDels.push(op);
      continue;
    }
    if (d.item) {
      const listSegs = d.segs.slice(0, d.item.atSeg + 1);
      const subSegs = d.segs.slice(d.item.atSeg + 1);
      const atSeg = listSegs.length - 1;
      if (d.item.kind === "add") {
        if (e.del || e.v === null || e.v === undefined) {
          // 对象项的手加记录被删:目标格的模型这次也写出了同一项(比底座多出来)时删掉那一项,与重放同一口径
          if (e.del && typeof e.ob === "string" && e.twin !== true) {
            const ref = claimTwinRef(listSegs, e.ob);
            if (ref) {
              const item = { atSeg, kind: "t", id: ref };
              if (underRenamed(listSegs)) out.preDels.push(mkOp("del", toOld(listSegs), null, item));
              else out.items.push(mkOp("del", listSegs, null, item));
            }
          }
          continue;
        }
        if (droppedAlias(listSegs, e.v)) continue;
        if (isPlainObject(e.v)) {
          // 目标格的模型也写了这一项:不追加第二份,改由元操作 adopt_add 在本格记下这条手加并指向那一项
          const want = addIdentity(listSegs, e);
          if (want && claimTwinRef(listSegs, want)) {
            adopts.push({ kind: "adopt_add", k: encodePathKey(listSegs), v: bizValueOf(listSegs, [clone(e.v)])[0], ob: want, source: USER });
            continue;
          }
          nid++;
          // 系统子字段(债务的发生时间)由引擎按目标格派生,"你"写入只会被丢弃并记账:不生成(同 diffToOps 的新项)
          for (const [sk, sv] of Object.entries(bizValueOf(listSegs, [e.v])[0])) {
            out.adds.push(mkOp("set", [...listSegs, sk], clone(sv), { atSeg, kind: "new", id: `c${nid}` }));
          }
        } else {
          // 文本项:目标格的模型也写了它最初的样子(比底座多出来)时同样领养,改过的值由 adopt_add 换上去
          const want = addIdentity(listSegs, e);
          if (want && claimTwinRef(listSegs, want)) {
            adopts.push({ kind: "adopt_add", k: encodePathKey(listSegs), v: e.v, ob: want, source: USER });
            continue;
          }
          out.adds.push(mkOp("add", listSegs, e.v));
        }
        continue;
      }
      if (d.item.kind !== "t") continue;
      const id = String(d.item.id);
      const ar = subSegs.length ? null : aliasRename(listSegs, id);
      if (ar?.drop) continue;
      if (ar) {
        // 改名追加的旧名:删掉的改为不追加;改值的在改名之后按旧名 token 改。改名没有生成(或不追加旧名)时旧名
        // 不会出现在别称里,改值按新增追加(同重放时推迟到新增组、在标记的位置追加)
        if (e.del) ar.alias = false;
        else if (ar.skip || !ar.alias) out.adds.push(mkOp("add", listSegs, clone(e.v)));
        else out.items.push(mkOp("set", listSegs, clone(e.v), { atSeg, kind: "t", id: addTokenOf(id) }));
        continue;
      }
      const ref = locateRef(listSegs, id, e, subSegs);
      if (ref === undefined) continue;
      const item = { atSeg, kind: "t", id: ref };
      if (e.del) {
        if (underRenamed(listSegs)) out.preDels.push(mkOp("del", [...toOld(listSegs), ...subSegs], null, item));
        else out.items.push(mkOp("del", [...listSegs, ...subSegs], null, item));
      } else {
        out.items.push(mkOp("set", [...listSegs, ...subSegs], clone(e.v), item));
      }
      continue;
    }
    if (e.del) {
      const segs = underRenamed(d.segs) ? toOld(d.segs) : d.segs;
      if (!has(segs) || (!underRenamed(d.segs) && entityGone(segs))) continue;
      const op = mkOp("del", segs, null, null, { confirmedProtected: true });
      if (underRenamed(d.segs)) out.preDels.push(op);
      else out.fields.push(op);
    } else {
      out.fields.push(mkOp(isScalar(e.v) ? "set" : "put", d.segs, clone(e.v)));
    }
  }
  const renameOps = live.map((r) => mkOp("rename", [r.root, r.from], { to: r.to, addAlias: r.alias }));
  const result = [...out.targetDels, ...out.preDels, ...renameOps, ...out.entityDels, ...out.fields, ...out.items, ...out.adds];
  // 领养类改动(adopt_add 元操作)挂在返回数组上,由 carrySwipeEdits 并进 metaOps;数组本身仍是变更行
  Object.defineProperty(result, "adopts", { value: adopts, enumerable: false });
  return result;
}

// 某楼业务视图里一个路径键的值(带到现在):{found, value, item}
function valueForBring(view, k) {
  const d = decodePathKey(k);
  if (d.entityOp) return { found: false, segs: d.segs, item: null };
  if (!d.item) {
    const r = getAt(view, d.segs);
    return { found: r.found, value: r.value, segs: d.segs, item: null };
  }
  const listSegs = d.segs.slice(0, d.item.atSeg + 1);
  const list = getAt(view, listSegs).value;
  const refs = itemRefs(Array.isArray(list) ? list : []);
  const hit = refs.find((r) => r.ref === String(d.item.id) || r.token === String(d.item.id));
  return { found: !!hit, value: hit ? list[hit.index] : undefined, segs: listSegs, item: d.item };
}

// status_partial 事故的原因文字(runner 抽取与本模块提交共用):有丢弃行时报丢弃数与分类,
// 新条目缺必填另计;只有缺必填时不写"丢弃 0 行"
export function partialText(n, cats, counts, incomplete) {
  const parts = [];
  if (n > 0) parts.push(`本楼丢弃 ${n} 行:${cats.map((x) => `${x} ${counts[x]}`).join("、")}`);
  const inc = Array.isArray(incomplete) ? incomplete.length : 0;
  if (inc > 0) parts.push(`${inc} 个新条目缺必填(已写入,待补)`);
  return parts.join(";");
}

// ------------------------------------------------------------------ 主体

export function createV7Commit(deps = {}) {
  const host = readHost(deps);
  const engine = deps.engine ?? realEngine;
  const gate = typeof deps.isFloorWriteBlocked === "function" ? deps.isFloorWriteBlocked : createWriteGate(deps, host);
  const floorIo = deps.floorIo ?? null;
  const tokens = new Map();
  const clearUndo = new Map();

  const nowIso = () => new Date().toISOString();

  function writeCode(w) {
    if (!w || w.ok !== true) {
      const c = w?.code;
      return WRITE_PASS_CODES.has(c) ? c : "write_failed";
    }
    if (w.code === "saved" || w.code === "not_saved" || w.code === "deferred" || w.code === undefined) return "ok";
    return "save_unconfirmed";
  }

  function reportPartial(out, { chatId, msgId, uid, purpose }) {
    const c = out?.counts ?? {};
    const n = (c.invalid ?? 0) + (c.perm ?? 0) + (c.value ?? 0) + (c.converted ?? 0);
    const inc = Array.isArray(out?.incompleteAdded) ? out.incompleteAdded : [];
    if (n <= 0 && !inc.length) return;
    const cats = ["invalid", "perm", "value", "converted"].filter((x) => (c[x] ?? 0) > 0);
    const counted = (out.dropped ?? []).filter((d) => d && d.counted && !d.policy);
    host.reportMerged(
      "status_partial",
      `${chatId ?? ""}|${cats.join(",") || "incomplete"}`,
      PARTIAL_WINDOW_MS,
      partialText(n, cats, c, inc),
      counted.slice(0, 3).map((d) => String(d.raw || d.path || "").slice(0, 120)).join("\n"),
      { msg_id: msgId, floor_uid: uid ?? null, pipeline: "v7", counts: { invalid: c.invalid ?? 0, perm: c.perm ?? 0, value: c.value ?? 0, converted: c.converted ?? 0 }, incomplete: inc, purpose },
    );
  }

  function reportCommitError(env, code, detail) {
    host.reportMerged("panel_commit", `${env?.chatId ?? ""}|${code}`, INCIDENT_WINDOW_MS, `直接提交出错:${code}`, "", {
      pipeline: "v7",
      ...(detail ?? {}),
    });
  }

  // ---- 核心:一次直接提交(或预览)----
  // p:{msgId, mode, ops, metaOps, source, purpose, expect, confirmProtected, groupId, groupFloors, save, emit,
  //    lockToken, gcTokenId, reason, allowNoSnapshot, swipeId, preview, viewMap, extraCtx, postFix, marker,
  //    clearSeed, registry, forceWrite, skipGate, parseInvalid, parseNotes}
  //  parseInvalid、parseNotes:模型输出(指令、模块初始化、GC 兼容解析)解析层的无效行与注记,原样交给引擎
  async function runDirect(p) {
    const env = host.env();
    const { chat, chatId } = env;
    const msgId = toIndex(p.msgId);
    const base = { msgId, swipeId: null };
    if (!host.isV7()) return { res: commitResult("not_v7", base) };
    if (msgId === null) return { res: commitResult("invalid_input", base) };
    const m = chat[msgId];
    if (!m || typeof m !== "object" || m.is_user === true) return { res: commitResult("floor_missing", base) };
    const swipeId = Number.isInteger(p.swipeId) ? p.swipeId : curSwipe(m);
    base.swipeId = swipeId;
    const mode = p.mode === "old" ? "old" : "latest";
    if (!p.skipGate) {
      const g = gate(msgId, { mode, purpose: p.purpose, lockToken: p.lockToken ?? null, gcTokenId: p.gcTokenId ?? null, allowNoSnapshot: !!p.allowNoSnapshot });
      if (g?.blocked) return { res: commitResult(g.code, { ...base, reason: g.reason || reasonOf(g.code) }) };
    }
    const bad = checkExpect(host, env, msgId, p.expect, { mode, allowNoSnapshot: !!p.allowNoSnapshot, swipeId });
    if (bad) return { res: commitResult(bad, base) };
    const own = readOwnSnapshot(chat, msgId, swipeId, host.cls);
    if (!own && !p.allowNoSnapshot) {
      const code = msgId > latestStatusFloor(chat, host.cls) ? "not_latest" : "no_status_floor";
      return { res: commitResult(code, base) };
    }
    const entry = varsAt(m, swipeId);
    const slotObj = entry?.grudge_data ?? null;
    const registry = p.registry ?? host.registry();
    let round;
    if (own?.trustedV7 && Number.isInteger(own.meta?.round)) round = own.meta.round;
    else if (own) round = computeBaseRound(chat, msgId, host.cls);
    else round = computeBaseRound(chat, findLineageBase(chat, msgId, host.cls).idx, host.cls) + 1;
    const uid = allocateFloorUid(chat, msgId, swipeId, host.cls).uid;
    const identity = slotIdentity(host, chat, msgId, swipeId, uid);
    const now = nowIso();
    const srcDefault = p.source ?? USER;
    const opsIn = Array.isArray(p.ops) ? p.ops : [];
    const ops = withNotes(opsIn.map((o) => ({ ...o, source: o?.source ?? srcDefault })), opsIn.notes);
    const input = {
      mode: "direct",
      purpose: p.purpose ?? "user",
      base: { idx: msgId, uid: own?.uid ?? null, data: own ? own.data : {} },
      current: own ? { data: own.data, meta: own.meta, legacy: own.legacy } : null,
      seed: null,
      ops,
      metaOps: Array.isArray(p.metaOps) ? p.metaOps.map((x) => ({ source: USER, ...x })) : [],
      viewMap: p.viewMap ?? null,
      parseInvalid: Array.isArray(p.parseInvalid) ? p.parseInvalid : undefined,
      parseNotes: Array.isArray(p.parseNotes) ? p.parseNotes : undefined,
      registry,
      activeModules: registry.activeModules,
      ctx: {
        round,
        inputs: [],
        newPlotText: "",
        targetBody: slotBody(m, swipeId),
        userNames: host.userNames(),
        now,
        identity,
        ...(isPlainObject(p.extraCtx) ? p.extraCtx : {}),
      },
      options: {
        preview: !!p.preview,
        zodCheck: host.zodCheck(),
        confirmProtected: !!p.confirmProtected,
        groupId: p.groupId ?? null,
        groupFloors: Array.isArray(p.groupFloors) ? p.groupFloors : null,
      },
    };
    if (p.undoOf) input.options.undoOf = p.undoOf;
    const out = engine.applyDirect(input);
    if (!out || out.ok !== true) {
      reportCommitError(env, "engine_error", { msg_id: msgId, error: String(out?.error ?? "").slice(0, 500), stack: String(out?.stack ?? "").slice(0, 1500), purpose: p.purpose });
      return { res: commitResult("engine_error", { ...base, reason: `${reasonOf("engine_error")}:${String(out?.error ?? "").slice(0, 120)}` }) };
    }
    const ctxInfo = { env, own, m, msgId, swipeId, slotObj, uid, round, registry, identity, now };
    // 撤销与重做要用的附加记录(新建条目、建出的列表、淘汰记录、删前位置与时效、待确认删除,见 commitExtraOps)
    // 记进这次的操作日志。撤销自己的日志由写后修补重建,这里不加
    if (!p.preview && typeof p.postFix !== "function" && out.oplogId && Array.isArray(out.meta?.oplog)) {
      const e = out.meta.oplog.find((x) => x?.id === out.oplogId);
      if (e && !e.big) {
        const baseOps = Array.isArray(e.ops) ? e.ops.map((o) => ({ ...o })) : [];
        fixMovedOps(baseOps, renamesOf(out.changes), own ? toStatusView(own.data) : {});
        const have = new Set(baseOps.map((o) => o?.k));
        const extraOps = commitExtraOps({ beforeData: own?.data ?? null, beforeMeta: own?.trustedV7 ? own.meta : null, out }).filter((o) => !have.has(o.k));
        e.ops = [...baseOps, ...extraOps];
        // 加长之后重新按条数与字节上限收一次(单条超限只存路径清单,与引擎同一口径)
        out.meta.oplog = capMetaLists({ oplog: out.meta.oplog }).oplog;
      }
    }
    if (typeof p.postFix === "function") {
      try {
        p.postFix(out, ctxInfo);
      } catch (err) {
        reportCommitError(env, "engine_error", { msg_id: msgId, error: String(err?.message ?? err).slice(0, 500), stage: "post_fix" });
        return { res: commitResult("engine_error", base) };
      }
    }
    if (p.preview) return { out, ...ctxInfo };
    const common = { ...base, changes: out.changes ?? [], dropped: out.dropped ?? [], warnings: out.warnings ?? [], oplogId: out.oplogId ?? null };
    // 受保护删除缺二次确认:整批不写,交面板确认后带 confirmedProtected 重交
    if ((out.dropped ?? []).some((d) => d?.code === "needs_confirm")) {
      return { out, ...ctxInfo, res: commitResult("needs_confirm", { ...common, oplogId: null }) };
    }
    if (!p.forceWrite) {
      // 你 的变更全被拦下(改名目标已存在、取值不合规等)而没有任何实际改动:不是"无变化",按输入不合规告诉面板。
      // 不以 skipWrite 为前提:无 $meta 或缺 raw_hash 的旧楼每次都要补写元数据、不会 skipWrite,同样的输入不能
      // 因楼而异地报"已写入"。实际改动 = 引擎记了操作日志,或有来源不是代码的变更(代码派生的不算)
      const userDrops = (out.dropped ?? []).filter((d) => d && !d.policy && d.counted !== false && d.source === USER);
      const codeSrc = (engine.SOURCE ?? realEngine.SOURCE)?.CODE ?? "代码";
      const effective = !!out.oplogId || (out.changes ?? []).some((c) => c && c.src !== codeSrc);
      if (userDrops.length && !effective) {
        const label = (engine.DROP_CODES ?? realEngine.DROP_CODES)?.[userDrops[0].code]?.label ?? userDrops[0].code;
        return { out, ...ctxInfo, res: commitResult("invalid_input", { ...common, oplogId: null, ok: false, reason: `未写入:${label}` }) };
      }
      if (out.skipWrite) return { out, ...ctxInfo, res: commitResult("unchanged", { ...common, oplogId: null }) };
    }
    // grudge_data 永远不写成只剩 $meta 的形态(D0 五(六)):写入后没有业务数据就不写
    if (!hasBusiness(out.data)) {
      return { out, ...ctxInfo, res: commitResult("invalid_input", { ...common, oplogId: null, ok: false, reason: "写入后没有状态数据,未写入" }) };
    }
    if (!host.masterOn()) return { res: commitResult("blocked_master", base) };
    if (!floorIo || typeof floorIo.writeFloorSnapshot !== "function") {
      reportCommitError(env, "write_failed", { msg_id: msgId, detail: "floor_io_missing" });
      return { res: commitResult("write_failed", common) };
    }
    const w = await floorIo.writeFloorSnapshot({
      msgId,
      swipeId,
      expect: { chatId, msgRef: m, slotRef: slotObj },
      grudgeData: out.data,
      brief: p.brief,
      seed: p.clearSeed && entry && Object.hasOwn(entry, "grudge_seed") ? null : undefined,
      reason: p.reason ?? "panel_edit",
      marker: !!p.marker,
      save: p.save !== false,
      emit: p.emit !== false,
      incidentModule: "panel_commit",
    });
    const code = writeCode(w);
    if (code === "ok" || code === "save_unconfirmed") reportPartial(out, { chatId, msgId, uid, purpose: p.purpose });
    const warnings = [...common.warnings];
    if (w?.code === "deferred") warnings.push("save_deferred");
    return { out, ...ctxInfo, res: commitResult(code, { ...common, warnings, oplogId: code === "ok" || code === "save_unconfirmed" ? out.oplogId ?? null : null }) };
  }

  async function commitDirect(p) {
    const r = await runDirect(p);
    return r.res;
  }

  function modeOf(chat, idx) {
    return latestStatusFloor(chat, host.cls) === idx ? "latest" : "old";
  }

  function reasonForPurpose(purpose, mode) {
    if (purpose === "user") return mode === "old" ? "floor_fix" : "panel_edit";
    if (purpose === "gc") return "gc_write";
    if (["preset", "reset", "restore", "undo", "bring"].includes(purpose)) return purpose;
    return "panel_edit";
  }

  // ---- 预览令牌(D0 七 四)----
  function registerPreviewToken(spec = {}) {
    const id = typeof spec.id === "string" && spec.id ? spec.id : randId("tk");
    const createdAt = Date.now();
    const t = {
      id,
      purpose: spec.purpose ?? "reset",
      chatId: spec.chatId ?? null,
      msgRef: spec.msgRef !== undefined ? spec.msgRef : weak(spec.msg ?? null),
      msgId: spec.msgId ?? null,
      floorUid: spec.floorUid ?? null,
      swipeId: spec.swipeId ?? null,
      rawHash: spec.rawHash ?? null,
      slotRef: spec.slotRef ?? null,
      rev: spec.rev ?? null,
      wasLatest: !!spec.wasLatest,
      mode: spec.mode ?? (spec.wasLatest ? "latest" : "old"),
      ops: Array.isArray(spec.ops) ? spec.ops : [],
      metaOps: Array.isArray(spec.metaOps) ? spec.metaOps : [],
      viewMap: spec.viewMap ?? null,
      dataAfter: spec.dataAfter ?? null,
      gcView: spec.gcView ?? null,
      createdAt,
      expiresAt: createdAt + TOKEN_TTL_MS,
      pauseReason: spec.pauseReason ?? null,
      source: spec.source ?? null,
      engineCtx: spec.engineCtx ?? null,
      parseInvalid: Array.isArray(spec.parseInvalid) ? spec.parseInvalid : null,
      parseNotes: Array.isArray(spec.parseNotes) ? spec.parseNotes : null,
      floors: spec.floors ?? null,
      groupId: spec.groupId ?? null,
      extra: spec.extra ?? null,
      timer: null,
    };
    // 到期自动作废(同时恢复它占用的倒计时暂停原因与 GC 待写)
    const tm = setTimeout(() => {
      if (tokens.get(id) === t) invalidateToken(id, "expired");
    }, TOKEN_TTL_MS);
    tm?.unref?.();
    t.timer = tm;
    tokens.set(id, t);
    return t;
  }

  function invalidateToken(id, _why) {
    const t = tokens.get(id);
    if (!t) return false;
    tokens.delete(id);
    if (t.timer) clearTimeout(t.timer);
    if (t.pauseReason) safe(() => host.countdown?.resumeCountdown?.(t.pauseReason));
    if (t.purpose === "gc") {
      const busy = safe(() => deps.getBusyInfo?.(), null);
      const pendingTok = busy?.gcPending?.tokenId;
      if (!busy || !busy.gcPending || !pendingTok || pendingTok === id) {
        safe(() => deps.setGcPending?.(false, { tokenId: id, msgId: t.msgId }));
      }
    }
    return true;
  }

  function cancelPreviewToken(tokenId) {
    return invalidateToken(tokenId, "cancel");
  }

  function getPreviewToken(tokenId) {
    const t = tokens.get(tokenId);
    if (!t) return null;
    if (Date.now() >= t.expiresAt) {
      invalidateToken(tokenId, "expired");
      return null;
    }
    const { timer: _t, ...rest } = t;
    return rest;
  }

  // chat_id_changed:全部令牌作废(D5 六 2)
  function onChatChanged() {
    for (const id of [...tokens.keys()]) invalidateToken(id, "chat_changed");
  }

  // message_deleted:目标楼已被删除的令牌作废
  function pruneTokens() {
    const { chat, chatId } = host.env();
    let n = 0;
    for (const [id, t] of [...tokens]) {
      const msg = deref(t.msgRef);
      if (t.chatId !== chatId || !msg || chat.indexOf(msg) < 0) {
        invalidateToken(id, "floor_missing");
        n++;
      }
    }
    return n;
  }

  function tokenExpect(t) {
    return { chatId: t.chatId, msgRef: t.msgRef, swipeId: t.swipeId, rawHash: t.rawHash, slotRef: t.slotRef };
  }

  // 提交时逐项核对(D0 七 四);返回失败码或 null
  function verifyToken(t) {
    if (Date.now() >= t.expiresAt) return "token_expired";
    const { chat, chatId } = host.env();
    if (t.chatId !== chatId) return "chat_changed";
    const msg = deref(t.msgRef);
    const idx = msg ? chat.indexOf(msg) : -1;
    if (idx < 0 || idx !== t.msgId) return "token_mismatch";
    if (Number.isInteger(t.swipeId) && curSwipe(msg) !== t.swipeId) return "token_mismatch";
    if (t.rawHash && hashText(normalizeFloorBody(slotBody(msg, curSwipe(msg)))) !== t.rawHash) return "token_mismatch";
    const cur = varsAt(msg, curSwipe(msg))?.grudge_data ?? null;
    if (cur !== (t.slotRef ?? null)) return "token_mismatch";
    if (t.wasLatest && latestStatusFloor(chat, host.cls) !== idx) return "not_latest";
    return null;
  }

  function previewOf(r, { viewText = null } = {}) {
    return {
      targetMsgId: r.msgId,
      targetFloorUid: r.uid ?? null,
      changes: r.out?.changes ?? [],
      dropped: r.out?.dropped ?? [],
      evicted: r.out?.evicted ?? [],
      dataAfter: r.out?.data ?? null,
      viewText,
    };
  }

  // previewDirect(D0 七 二 3):只跑 applyDirect 预览、不调模型,生成令牌
  async function previewDirect({ msgId, mode, ops = [], metaOps = [], source = USER, purpose = "reset", expect = null, lockToken = null } = {}) {
    const env = host.env();
    const idx = toIndex(msgId);
    const md = mode === "old" || mode === "latest" ? mode : idx === null ? "latest" : modeOf(env.chat, idx);
    const tp = TOKEN_PURPOSE[purpose] ? purpose : "reset";
    const r = await runDirect({ msgId: idx, mode: md, ops, metaOps, source, purpose: TOKEN_PURPOSE[tp].engine, expect, lockToken, preview: true });
    if (r.res) return previewResult(r.res.code, { reason: r.res.reason });
    const t = registerPreviewToken({
      purpose: tp,
      chatId: r.env.chatId,
      msg: r.m,
      msgId: r.msgId,
      floorUid: r.uid,
      swipeId: r.swipeId,
      rawHash: r.identity.rawHash,
      slotRef: r.slotObj,
      rev: r.own?.meta?.rev ?? null,
      wasLatest: md === "latest",
      mode: md,
      ops,
      metaOps,
      dataAfter: r.out.data,
      source,
    });
    return previewResult("ok", { token: t.id, preview: previewOf(r) });
  }

  async function commitPreviewToken(tokenId, { extraOps = [], lockToken = null } = {}) {
    const t = tokens.get(tokenId);
    if (!t) return commitResult("token_expired");
    const bad = verifyToken(t);
    if (bad) {
      if (TOKEN_DEAD_CODES.has(bad)) invalidateToken(tokenId, bad);
      return commitResult(bad, { msgId: t.msgId, swipeId: t.swipeId, reason: bad === "not_latest" ? `${reasonOf("not_latest")},可改用带到现在` : reasonOf(bad) });
    }
    if (t.purpose === "propagate") return runPropagate(t, { lockToken });
    const tp = TOKEN_PURPOSE[t.purpose] ?? TOKEN_PURPOSE.reset;
    const ops = withNotes([...t.ops, ...(Array.isArray(extraOps) ? extraOps : [])], t.ops.notes);
    const res = await commitDirect({
      msgId: t.msgId,
      mode: t.mode,
      ops,
      metaOps: t.metaOps,
      source: t.source ?? USER,
      purpose: tp.engine,
      expect: tokenExpect(t),
      lockToken,
      gcTokenId: t.purpose === "gc" ? t.id : null,
      viewMap: t.viewMap,
      extraCtx: t.engineCtx,
      parseInvalid: t.parseInvalid,
      parseNotes: t.parseNotes,
      reason: tp.reason,
    });
    if (res.ok || TOKEN_DEAD_CODES.has(res.code)) invalidateToken(tokenId, res.ok ? "committed" : res.code);
    return res;
  }

  // commitGc(D5 二-乙 三 9):结果框没改就用令牌里的变更行;改过就在其后接上 你 的差分
  async function commitGc(tokenId, editedYaml = null) {
    const t = tokens.get(tokenId);
    if (!t || t.purpose !== "gc") return commitResult("token_expired");
    const bad = verifyToken(t);
    if (bad) {
      if (TOKEN_DEAD_CODES.has(bad)) invalidateToken(tokenId, bad);
      return commitResult(bad, { msgId: t.msgId, swipeId: t.swipeId });
    }
    let ops = t.ops;
    if (typeof editedYaml === "string" && editedYaml.trim()) {
      let newView;
      try {
        newView = typeof deps.yamlToObject === "function" ? deps.yamlToObject(editedYaml) : null;
      } catch (_e) {
        newView = null;
      }
      if (!isPlainObject(newView)) return commitResult("invalid_input", { msgId: t.msgId, swipeId: t.swipeId, reason: "结果框内容不是合法的 YAML 对象" });
      const registry = host.registry();
      const userOps = diffToOps(t.gcView ?? {}, newView, { registry, source: USER, excludeRoots: ["近期目标"], scope: "visible" });
      ops = withNotes([...t.ops, ...userOps], t.ops.notes);
    }
    const res = await commitDirect({
      msgId: t.msgId,
      mode: "latest",
      ops,
      source: "GC",
      purpose: "gc",
      expect: tokenExpect(t),
      gcTokenId: t.id,
      parseInvalid: t.parseInvalid,
      parseNotes: t.parseNotes,
      reason: "gc_write",
    });
    if (res.ok || TOKEN_DEAD_CODES.has(res.code)) invalidateToken(tokenId, res.ok ? "committed" : res.code);
    return res;
  }

  // ---- 一般直接提交 ----
  async function commitFloorOps({ msgId, mode, ops = [], metaOps = [], source = USER, purpose = "user", expect = null, confirmProtected = false, groupId = null, save = true, lockToken = null } = {}) {
    const env = host.env();
    const idx = toIndex(msgId);
    const md = mode === "old" || mode === "latest" ? mode : idx === null ? "latest" : modeOf(env.chat, idx);
    return commitDirect({ msgId: idx, mode: md, ops, metaOps, source, purpose, expect, confirmProtected, groupId, save, lockToken, reason: reasonForPurpose(purpose, md) });
  }

  // YAML 编辑器与楼层管理器保存(D5 四 W6、W7):差分以打开编辑时展示的那一份为旧值
  async function commitSnapshotEdit({ msgId, shownView, newView, source = USER, expect = null, scope = "all", confirmProtected = false } = {}) {
    if (!isPlainObject(shownView) || !isPlainObject(newView)) return commitResult("invalid_input", { msgId: toIndex(msgId) });
    const env = host.env();
    const idx = toIndex(msgId);
    const md = expect?.mode === "old" || expect?.mode === "latest" ? expect.mode : idx === null ? "latest" : modeOf(env.chat, idx);
    const ops = diffToOps(shownView, newView, { registry: host.registry(), source, scope });
    if (!ops.length) return commitResult("unchanged", { msgId: idx, swipeId: idx === null ? null : curSwipe(env.chat[idx]) });
    return commitDirect({ msgId: idx, mode: md, ops, source, purpose: "user", expect, confirmProtected, reason: md === "old" ? "floor_fix" : "yaml_edit" });
  }

  // 仅订正本楼(D7 十 6):只改这一楼,闸门按旧楼规则;目标恰是最新状态楼时闸门照最新状态楼的规则查(见 createWriteGate)
  async function correctOldFloor({ msgId, ops = [], metaOps = [], expect = null } = {}) {
    return commitDirect({ msgId, mode: "old", ops, metaOps, source: USER, purpose: "user", expect, reason: "floor_fix" });
  }

  // ---- 楼层管理器"删除"(W8)与撤销 ----
  async function clearFloorBusiness({ msgId, swipeId = null, expect = null } = {}) {
    const env = host.env();
    const { chat, chatId } = env;
    const idx = toIndex(msgId);
    if (!host.isV7()) return commitResult("not_v7", { msgId: idx });
    const m = idx === null ? null : chat[idx];
    if (!m || typeof m !== "object" || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const sw = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
    const base = { msgId: idx, swipeId: sw };
    const md = modeOf(chat, idx);
    const g = gate(idx, { mode: md });
    if (g?.blocked) return commitResult(g.code, { ...base, reason: g.reason });
    const bad = checkExpect(host, env, idx, expect, { mode: "old", swipeId: sw });
    if (bad) return commitResult(bad, base);
    const own = readOwnSnapshot(chat, idx, sw, host.cls);
    if (!own) return commitResult("no_status_floor", { ...base, reason: "该楼没有自有快照" });
    const meta = own.trustedV7 && isPlainObject(own.meta) ? own.meta : null;
    const uid = own.trustedV7 && own.uid ? own.uid : allocateFloorUid(chat, idx, sw, host.cls).uid;
    const rev = Number.isInteger(meta?.rev) ? meta.rev : 0;
    const at = nowIso();
    const seed = {
      v: 2,
      pipeline: "v7",
      kind: "cleared",
      floor_uid: uid,
      rev,
      lock_ops: clone(Array.isArray(meta?.lock_ops) ? meta.lock_ops : []),
      cleared: { at, rev_before: rev },
      at,
    };
    const entry = varsAt(m, sw);
    const handle = randId("uc");
    clearUndo.set(handle, {
      chatId,
      msgRef: weak(m),
      msgId: idx,
      swipeId: sw,
      data: own.data,
      prevSeed: entry && Object.hasOwn(entry, "grudge_seed") ? entry.grudge_seed : null,
      seedObj: seed,
    });
    if (!floorIo) return commitResult("write_failed", base);
    const w = await floorIo.writeFloorSnapshot({
      msgId: idx,
      swipeId: sw,
      expect: { chatId, msgRef: m, slotRef: own.data },
      grudgeData: null,
      seed,
      reason: "cleared",
      incidentModule: "panel_commit",
    });
    const code = writeCode(w);
    if (code !== "ok" && code !== "save_unconfirmed") {
      clearUndo.delete(handle);
      return commitResult(code, base);
    }
    return { ...commitResult(code, base), undoHandle: handle };
  }

  async function undoClearFloor(undoHandle) {
    const h = clearUndo.get(undoHandle);
    if (!h) return commitResult("invalid_input", { reason: "撤销记录已不在" });
    const env = host.env();
    const { chat, chatId } = env;
    if (chatId !== h.chatId) return commitResult("chat_changed", { msgId: h.msgId });
    const m = deref(h.msgRef);
    const idx = m ? chat.indexOf(m) : -1;
    if (idx < 0) {
      clearUndo.delete(undoHandle);
      return commitResult("floor_missing", { msgId: h.msgId });
    }
    const base = { msgId: idx, swipeId: h.swipeId };
    const g = gate(idx, { mode: "old", allowNoSnapshot: true });
    if (g?.blocked) return commitResult(g.code, { ...base, reason: g.reason });
    const entry = varsAt(m, h.swipeId);
    if ((entry?.grudge_data ?? null) !== null || (entry?.grudge_seed ?? null) !== h.seedObj) return commitResult("data_changed", base);
    if (!floorIo) return commitResult("write_failed", base);
    const w = await floorIo.writeFloorSnapshot({
      msgId: idx,
      swipeId: h.swipeId,
      expect: { chatId, msgRef: m, slotRef: null },
      grudgeData: h.data,
      seed: h.prevSeed ?? null,
      reason: "undo",
      incidentModule: "panel_commit",
    });
    const code = writeCode(w);
    if (code === "ok" || code === "save_unconfirmed") clearUndo.delete(undoHandle);
    return commitResult(code, base);
  }

  // ---- 撤销与重做(D7 十 9)----
  // 撤销取该楼最后一条未撤销的原始记录(撤销记录与重做记录不算);指定了 id 就取那一条
  function pickUndoEntry(log, oplogId) {
    const list = Array.isArray(log) ? log : [];
    if (oplogId) return list.find((e) => e?.id === oplogId) ?? null;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e || e.undone || e.undo_of) continue;
      return e;
    }
    return null;
  }

  function pickRedoEntry(log) {
    const list = Array.isArray(log) ? log : [];
    const byId = new Map(list.map((e) => [e?.id, e]));
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e || e.undone || !e.undo_of) continue;
      const target = byId.get(e.undo_of);
      if (target && !target.undo_of) return e;
    }
    return null;
  }

  // 撤销写后修补(D7 十 9):覆盖层恢复为 ovb、其余键随反向改名换名(restoreOverlay);这次提交删掉的条目按删前
  // 整值原样放回(位置、时效表、不完整记录、簿册行的系统字段一并复原);这次建出的列表撤销后空了就删掉;淘汰记录、
  // 待确认删除、带入标记按日志复原;操作日志由这里记(引擎为撤销本身记的那条不要)
  function undoPostFix(entry, plan, { groupId = null } = {}) {
    return (out, info) => {
      const curMeta = isPlainObject(info.own?.meta) ? info.own.meta : {};
      const meta = out.meta;
      const data = out.data;
      // 本次撤销实际执行的改名(撤销时是反向改名,重做时是正向):日志里的路径据此换到现在的名字
      const moves = renamesOf(out.changes).map((r) => [encodePathKey([r.root, r.from]), encodePathKey([r.root, r.to])]);
      const moveKey = (k) => {
        let x = k;
        for (const [a, b] of moves) {
          if (x === a) x = b;
          else if (x.startsWith(a + ".")) x = b + x.slice(a.length);
        }
        return x;
      };
      meta.overlay = restoreOverlay(curMeta.overlay, entry, moves, (plan.wholeDel ?? []).map((ek) => ek + "."));
      for (const e of plan.post.entities) {
        const [root, name] = decodePathKey(moveKey(e.k)).segs;
        if (!isPlainObject(data[root]) || !Object.hasOwn(data[root], name)) continue;
        data[root][name] = clone(e.value);
        const ed = e.info;
        if (!isPlainObject(ed)) continue;
        if (Number.isInteger(ed.pos)) data[root] = placeAt(data[root], name, ed.pos);
        const ek = encodePathKey([root, name]);
        meta.ts = replaceUnder(meta.ts, ek, ed.ts);
        meta.incomplete = replaceUnder(meta.incomplete, ek, ed.incomplete);
      }
      for (const { k, sys } of plan.post.rowSys) {
        const [mod, key] = decodePathKey(moveKey(k)).segs;
        if (!isPlainObject(data[mod]) || !Object.hasOwn(data[mod], key)) continue;
        const rows = isPlainObject(meta.rows) ? { ...meta.rows } : {};
        rows[mod] = { ...(isPlainObject(rows[mod]) ? rows[mod] : {}), [key]: clone(sys) };
        meta.rows = rows;
      }
      for (const { k, before } of plan.post.newLists) {
        const segs = decodePathKey(moveKey(k)).segs;
        const cur = getAt(data, segs);
        if (!cur.found || !Array.isArray(cur.value)) continue;
        if (before === undefined) {
          if (!cur.value.length) unsetAt(data, segs);
        } else if (cur.value.length === 1 && looseEqual(cur.value[0], before)) {
          setAt(data, segs, clone(before));
        }
      }
      // 淘汰记录:撤销本身不产生新的淘汰(引擎把本次新记的排在各模块最前,去掉这几条);日志里被消耗掉的按 b 复原
      const fresh = new Map();
      for (const x of Array.isArray(out.evicted) ? out.evicted : []) fresh.set(x?.module, (fresh.get(x?.module) ?? 0) + 1);
      const ev = {};
      for (const [mod, list] of Object.entries(isPlainObject(meta.evicted) ? meta.evicted : {})) {
        ev[mod] = (Array.isArray(list) ? list : []).slice(fresh.get(mod) ?? 0);
      }
      for (const { k, entry: b } of plan.post.evicted) {
        const d = decodePathKey(k);
        const mod = d.segs[0];
        const key = d.segs[1];
        const list = Array.isArray(ev[mod]) ? ev[mod] : [];
        if (b) {
          if (!list.some((e) => e?.key === key)) ev[mod] = [clone(b), ...list];
        } else {
          const i = list.findIndex((e) => e?.key === key);
          if (i >= 0) ev[mod] = list.filter((_e, j) => j !== i);
        }
      }
      // 与引擎同一形状:被消耗光的模块不留空数组
      for (const mod of Object.keys(ev)) if (!Array.isArray(ev[mod]) || !ev[mod].length) delete ev[mod];
      meta.evicted = ev;
      if (plan.post.pending.length) {
        let pd = Array.isArray(meta.pending_delete) ? [...meta.pending_delete] : [];
        for (const { k, entry: b } of plan.post.pending) {
          pd = pd.filter((p) => p?.k !== k);
          if (b) pd.push(clone(b));
        }
        meta.pending_delete = pd;
      }
      if (plan.post.origin !== undefined) {
        if (plan.post.origin) meta.origin = clone(plan.post.origin);
        else delete meta.origin;
      }
      // 操作日志:去掉引擎为这次提交记的那条,标记被撤销的一条,追加镜像的撤销记录
      const log = (Array.isArray(curMeta.oplog) ? curMeta.oplog : []).map((e) => ({ ...e }));
      const target = log.find((e) => e?.id === entry.id);
      if (target) {
        target.undone = true;
        if (target.undo_of) {
          const orig = log.find((e) => e?.id === target.undo_of);
          if (orig) orig.undone = false;
        }
      }
      const curBiz = toStatusView(info.own?.data ?? {});
      const biz = toStatusView(out.data);
      const rev0 = Number.isInteger(curMeta.rev) ? curMeta.rev : 0;
      const bump = revCompareKey(curMeta, curBiz) !== revCompareKey(meta, biz);
      meta.rev = Math.max(1, rev0 + (bump ? 1 : 0));
      const id = "op" + hashText(stableJson([info.now, meta.rev, entry.id, "undo"])).slice(0, 12);
      log.push({
        id,
        t: info.now,
        src: USER,
        grp: groupId ?? entry.grp ?? null,
        grp_floors: null,
        rev_from: rev0,
        rev_to: meta.rev,
        undone: false,
        undo_of: entry.id,
        big: false,
        ops: mirrorOps(entry, curMeta.overlay),
      });
      meta.oplog = capMetaLists({ oplog: log }).oplog;
      out.oplogId = id;
      out.skipWrite = false;
      out.data[META_ROOT] = meta;
    };
  }

  async function undoEntryOnFloor({ msgId, entry, force = false, save = true, emit = true, groupId = null }) {
    const env = host.env();
    const { chat } = env;
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const own = readOwnSnapshot(chat, idx, curSwipe(m), host.cls);
    if (!own || !own.trustedV7) return commitResult("no_status_floor", { msgId: idx, swipeId: curSwipe(m) });
    if (entry.big) return commitResult("invalid_input", { msgId: idx, swipeId: curSwipe(m), reason: "值过大不可撤销" });
    if (entry.undone) return commitResult("invalid_input", { msgId: idx, swipeId: curSwipe(m), reason: "这条记录已撤销" });
    const view = toStatusView(own.data);
    const conflicts = findUndoConflicts(entry, { view, meta: own.meta });
    if (conflicts.length && !force) return commitResult("conflict", { msgId: idx, swipeId: curSwipe(m), conflicts, ok: false });
    const plan = buildUndoOps(entry, { view });
    return commitDirect({
      msgId: idx,
      mode: modeOf(chat, idx),
      ops: plan.ops,
      metaOps: plan.metaOps,
      source: USER,
      purpose: "undo",
      expect: { chatId: env.chatId, msgRef: m, slotRef: own.data },
      confirmProtected: true,
      reason: "undo",
      postFix: undoPostFix(entry, plan, { groupId }),
      forceWrite: true,
      save,
      emit,
    });
  }

  async function undoOplog({ msgId, oplogId = null, force = false } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const own = readOwnSnapshot(chat, idx, curSwipe(m), host.cls);
    if (!own) return commitResult("no_status_floor", { msgId: idx });
    const entry = pickUndoEntry(own.meta?.oplog, oplogId);
    if (!entry) return commitResult("invalid_input", { msgId: idx, swipeId: curSwipe(m), reason: "没有可撤销的记录" });
    if (entry.grp && !oplogId) {
      // 带组号的记录走组撤销(D7 十 9)
      return undoGroup({ grp: entry.grp, force });
    }
    return undoEntryOnFloor({ msgId: idx, entry, force });
  }

  async function redoLast({ msgId, force = false } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const own = readOwnSnapshot(chat, idx, curSwipe(m), host.cls);
    if (!own) return commitResult("no_status_floor", { msgId: idx });
    const entry = pickRedoEntry(own.meta?.oplog);
    if (!entry) return commitResult("invalid_input", { msgId: idx, swipeId: curSwipe(m), reason: "没有可重做的记录" });
    return undoEntryOnFloor({ msgId: idx, entry, force });
  }

  // 批量写入(向后传播、组撤销)结束:各楼写完后保存一次、派发一次汇总事件,再给出整体结果。全部写成为 ok
  // (保存超时为 save_unconfirmed);有楼没写成时 ok 为假,码取第一个没写成的楼的码,原因写明已完成几楼与那一楼
  // 的原因;中途切了聊天为 chat_changed
  async function finishBatchResult({ chatId, results, done, stopped, reason, group }) {
    let saved = null;
    if (done.length && floorIo?.finishBatch) saved = await floorIo.finishBatch({ chatId, msgIds: done, reason, group });
    if (stopped) return commitResult(stopped, { ok: false, reason: `已切换聊天,已完成 ${done.length} 楼` });
    const bad = results.find((r) => r && r.ok === false);
    if (bad) {
      const code = bad.code ?? "write_failed";
      const where = Number.isInteger(bad.msgId) ? `#${bad.msgId}` : "有一楼";
      return commitResult(code, { ok: false, reason: `已完成 ${done.length} 楼;${where} 未写入:${bad.reason || reasonOf(code)}` });
    }
    if (saved && saved.ok !== true) {
      if (saved.code === "chat_changed") return commitResult("chat_changed", { ok: false, reason: `已切换聊天,已完成 ${done.length} 楼` });
      return commitResult("save_unconfirmed");
    }
    return commitResult("ok");
  }

  // 组撤销:按 grp 扫描整个聊天各楼的操作日志,并与发起楼的 grp_floors 核对。清单里的楼分三种:还有未撤销的
  // 组记录(执行撤销);楼还在、组记录都已撤销(已撤销,不必再做);楼不在了或楼里已没有这条组记录(列出,不 force 不撤)
  async function undoGroup({ grp, force = false } = {}) {
    if (typeof grp !== "string" || !grp) return { ...commitResult("invalid_input"), floors: [] };
    const env0 = host.env();
    const { chat, chatId } = env0;
    const found = [];
    const seen = new Map();
    let expected = null;
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (!m || m.is_user === true) continue;
      const own = readOwnSnapshot(chat, i, curSwipe(m), host.cls);
      if (!own?.trustedV7) continue;
      const log = Array.isArray(own.meta?.oplog) ? own.meta.oplog : [];
      const mine = log.filter((e) => e?.grp === grp && !e.undo_of);
      if (own.uid && !seen.has(own.uid)) seen.set(own.uid, { msgId: i, has: mine.length > 0 });
      for (const e of mine) if (Array.isArray(e.grp_floors) && e.grp_floors.length) expected = e.grp_floors;
      const active = [...mine].reverse().find((e) => !e.undone);
      if (active) found.push({ msgId: i, uid: own.uid, entry: active, own });
    }
    const floors = [];
    let blocking = 0;
    for (const u of expected ?? []) {
      if (found.some((f) => f.uid === u)) continue;
      const s = seen.get(u);
      if (s?.has) {
        floors.push({ msgId: s.msgId, floorUid: u, ok: true, code: "unchanged", reason: "该楼的组记录已撤销" });
      } else if (s) {
        blocking++;
        floors.push({ msgId: s.msgId, floorUid: u, ok: false, code: "invalid_input", reason: "该楼已没有这条组记录" });
      } else {
        blocking++;
        floors.push({ msgId: null, floorUid: u, ok: false, code: "floor_missing", reason: reasonOf("floor_missing") });
      }
    }
    if (!found.length) return { ...commitResult("invalid_input", { reason: "没有可撤销的组记录" }), floors };
    const conflicts = [];
    for (const f of found) {
      const c = findUndoConflicts(f.entry, { view: toStatusView(f.own.data), meta: f.own.meta });
      for (const x of c) conflicts.push({ ...x, msgId: f.msgId });
    }
    if ((conflicts.length || blocking) && !force) {
      return { ...commitResult("conflict", { conflicts, ok: false }), floors: [...floors, ...found.map((f) => ({ msgId: f.msgId, floorUid: f.uid, ok: false, code: "pending" }))] };
    }
    const done = [];
    const results = [];
    let stopped = null;
    for (const f of found) {
      if (host.env().chatId !== chatId) {
        stopped = "chat_changed";
        break;
      }
      const r = await undoEntryOnFloor({ msgId: f.msgId, entry: f.entry, force: true, save: false, emit: false, groupId: grp });
      const row = { msgId: f.msgId, floorUid: f.uid, ok: r.ok, code: r.code, reason: r.reason };
      floors.push(row);
      results.push(row);
      if (r.ok) done.push(f.msgId);
    }
    const res = await finishBatchResult({ chatId, results, done, stopped, reason: "undo_group", group: grp });
    return { ...res, floors };
  }

  // 组重做:按 grp 扫描整个聊天各楼的操作日志,取每楼撤销了该组原始记录、自身还没被撤销的那条撤销记录(撤销它即
  // 重做),与发起楼的 grp_floors 核对。清单里的楼分三种:有可重做的撤销记录(执行);楼还在、这组改动在该楼仍然
  // 有效(不必重做);楼不在了或没有可重做的记录(列出,不 force 不做)。与组撤销一样以 save:false 逐楼写、
  // 每步核对聊天,最后保存一次、派发一次汇总事件
  async function redoGroup({ grp, force = false } = {}) {
    if (typeof grp !== "string" || !grp) return { ...commitResult("invalid_input"), floors: [] };
    const env0 = host.env();
    const { chat, chatId } = env0;
    const found = [];
    const seen = new Map();
    let expected = null;
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (!m || m.is_user === true) continue;
      const own = readOwnSnapshot(chat, i, curSwipe(m), host.cls);
      if (!own?.trustedV7) continue;
      const log = Array.isArray(own.meta?.oplog) ? own.meta.oplog : [];
      const byId = new Map(log.map((e) => [e?.id, e]));
      const origs = log.filter((e) => e?.grp === grp && !e.undo_of);
      for (const e of origs) if (Array.isArray(e.grp_floors) && e.grp_floors.length) expected = e.grp_floors;
      if (own.uid && !seen.has(own.uid)) seen.set(own.uid, { msgId: i, active: origs.some((e) => !e.undone) });
      let redo = null;
      for (let k = log.length - 1; k >= 0; k--) {
        const e = log[k];
        if (!e || e.undone || !e.undo_of) continue;
        const t = byId.get(e.undo_of);
        if (t && !t.undo_of && t.grp === grp) {
          redo = e;
          break;
        }
      }
      if (redo) found.push({ msgId: i, uid: own.uid, entry: redo, own });
    }
    const floors = [];
    let blocking = 0;
    for (const u of expected ?? []) {
      if (found.some((f) => f.uid === u)) continue;
      const s = seen.get(u);
      if (s?.active) {
        floors.push({ msgId: s.msgId, floorUid: u, ok: true, code: "unchanged", reason: "这组改动在该楼仍然有效" });
      } else if (s) {
        blocking++;
        floors.push({ msgId: s.msgId, floorUid: u, ok: false, code: "invalid_input", reason: "该楼已没有可重做的组记录" });
      } else {
        blocking++;
        floors.push({ msgId: null, floorUid: u, ok: false, code: "floor_missing", reason: reasonOf("floor_missing") });
      }
    }
    if (!found.length) return { ...commitResult("invalid_input", { reason: "没有可重做的组记录" }), floors };
    const conflicts = [];
    for (const f of found) {
      const c = findUndoConflicts(f.entry, { view: toStatusView(f.own.data), meta: f.own.meta });
      for (const x of c) conflicts.push({ ...x, msgId: f.msgId });
    }
    if ((conflicts.length || blocking) && !force) {
      return { ...commitResult("conflict", { conflicts, ok: false }), floors: [...floors, ...found.map((f) => ({ msgId: f.msgId, floorUid: f.uid, ok: false, code: "pending" }))] };
    }
    const done = [];
    const results = [];
    let stopped = null;
    for (const f of found) {
      if (host.env().chatId !== chatId) {
        stopped = "chat_changed";
        break;
      }
      const r = await undoEntryOnFloor({ msgId: f.msgId, entry: f.entry, force: true, save: false, emit: false, groupId: grp });
      const row = { msgId: f.msgId, floorUid: f.uid, ok: r.ok, code: r.code, reason: r.reason, dropped: r.dropped ?? [], warnings: r.warnings ?? [] };
      floors.push(row);
      results.push(row);
      if (r.ok) done.push(f.msgId);
    }
    const res = await finishBatchResult({ chatId, results, done, stopped, reason: "undo_group", group: grp });
    return { ...res, floors };
  }

  // 带到现在、向后传播接受的路径键:字段、子字段、列表项与整个条目(面板的条目卡片与簿册行菜单传条目键);
  // 改名记录("#rename")与整个区不接受。返回拒收原因或 null
  function badBringKey(k) {
    if (typeof k !== "string" || !k) return "路径不合规";
    const d = decodePathKey(k);
    if (d.entityOp) return "改名记录不能带过去,请在最新状态楼上改名";
    if (!d.segs.length || (d.segs.length < 2 && !d.item)) return "整个区不能带过去";
    return null;
  }

  // 字典区的两段路径(整个条目)
  function isEntityPath(segs, item) {
    return !item && Array.isArray(segs) && segs.length === 2 && isEntityRoot(segs[0]);
  }

  // ---- 带到现在(D7 十 6)----
  // 来源楼有这一路径:取它的值作为你的手改写到最新状态楼(整个条目按字段逐个写,系统字段不带);来源楼没有这一字段:
  // 删掉最新状态楼的这一字段(受保护字段照常要二次确认:预览里出现 needs_confirm 时,用户确认后带 confirmProtected
  // 重新预览);来源楼没有这一项:删掉最新状态楼的这一项;来源楼没有这一条目:不带入删除,按输入不合规返回
  async function bringToLatest({ fromMsgId, pathKeys = [], preview = true, confirmProtected = false } = {}) {
    const env = host.env();
    const { chat } = env;
    const R = preview ? previewResult : commitResult;
    const from = toIndex(fromMsgId);
    const m = from === null ? null : chat[from];
    if (!m || m.is_user === true) return R("floor_missing");
    const keys = Array.isArray(pathKeys) ? pathKeys : [];
    for (const k of keys) {
      const why = badBringKey(k);
      if (why) return R("invalid_input", { reason: why });
    }
    const own = readOwnSnapshot(chat, from, curSwipe(m), host.cls);
    if (!own) return R("no_status_floor", { reason: "来源楼没有自有快照" });
    const target = resolveDirectTarget(chat, { cls: host.cls });
    if (!target.ok) return R(target.code);
    const view = toStatusView(own.data);
    const latestOwn = readOwnSnapshot(chat, target.idx, curSwipe(chat[target.idx]), host.cls);
    const latestView = toStatusView(latestOwn?.data ?? {});
    const delFlags = confirmProtected ? { confirmedProtected: true } : {};
    const ops = [];
    let nid = 0;
    for (const k of keys) {
      const got = valueForBring(view, k);
      if (!got.item) {
        if (got.found) {
          const value = isScalar(got.value) ? got.value : bizValueOf(got.segs, clone(got.value));
          ops.push(mkOp(isScalar(value) ? "set" : "put", got.segs, value));
        } else if (isEntityPath(got.segs, null)) {
          return R("invalid_input", { reason: "来源楼没有这一条目,不能带过去删除" });
        } else if (getAt(latestView, got.segs).found) {
          ops.push(mkOp("del", got.segs, null, null, delFlags));
        }
        continue;
      }
      if (!got.found) {
        const exist = getAt(latestView, got.segs).value;
        const hit = itemRefs(Array.isArray(exist) ? exist : []).find((r) => r.ref === String(got.item.id) || r.token === String(got.item.id));
        if (hit) ops.push(mkOp("del", got.segs, null, { atSeg: got.segs.length - 1, kind: "t", id: hit.ref }));
        continue;
      }
      const exist = getAt(latestView, got.segs).value;
      // 按业务口径比:同一笔债在两楼的发生时间可能不同(重提取时按当时的世界时间派生),不能因此再加一份
      const want = bizItemToken(got.segs, got.value);
      if (Array.isArray(exist) && exist.some((x) => bizItemToken(got.segs, x) === want)) continue;
      if (isPlainObject(got.value)) {
        nid++;
        // 同整字段带入:系统子字段不带,由引擎按最新状态楼派生
        for (const [sk, sv] of Object.entries(bizValueOf(got.segs, [got.value])[0])) {
          ops.push(mkOp("set", [...got.segs, sk], clone(sv), { atSeg: got.segs.length - 1, kind: "new", id: `b${nid}` }));
        }
      } else {
        ops.push(mkOp("add", got.segs, got.value));
      }
    }
    if (!ops.length) return (preview ? previewResult : commitResult)("unchanged", { ok: preview ? false : true, reason: "所选路径与最新状态楼相同" });
    const latestMsg = chat[target.idx];
    const expect = {
      chatId: env.chatId,
      msgRef: latestMsg,
      swipeId: curSwipe(latestMsg),
      slotRef: varsAt(latestMsg, curSwipe(latestMsg))?.grudge_data ?? null,
    };
    if (preview) return previewDirect({ msgId: target.idx, mode: "latest", ops, source: USER, purpose: "bring", expect });
    return commitDirect({ msgId: target.idx, mode: "latest", ops, source: USER, purpose: "user", expect, reason: "bring" });
  }

  // ---- 向后传播(D7 十 6)----
  // 从 fromMsgId 起逐楼检查:只处理当前格为自有快照的楼(继承楼跳过),该路径的值仍等于改动前的旧值才同步,
  // 遇到已被改写过的楼就停;上限 50 楼。发起楼本身一并写入(即"仅订正并向后传播")
  function planPropagate(chat, from, pathKey, oldValue) {
    const floors = [];
    const d = decodePathKey(pathKey);
    const pick = (view) => (d.item ? valueForBring(view, pathKey) : getAt(view, d.segs));
    for (let i = from; i < chat.length && floors.length < PROPAGATE_MAX + 1; i++) {
      const m = chat[i];
      if (!m || m.is_user === true) continue;
      const own = readOwnSnapshot(chat, i, curSwipe(m), host.cls);
      if (!own) continue;
      if (i !== from) {
        // 系统子字段(派生的时刻与时长)每楼各不相同,不参与"仍等于旧值"的判定
        const cur = pick(toStatusView(own.data));
        const same =
          oldValue === undefined || oldValue === null
            ? !cur.found
            : cur.found && (d.item ? looseEqual(cur.value, oldValue) : looseEqual(bizValueOf(d.segs, cur.value), bizValueOf(d.segs, oldValue)));
        if (!same) break;
      }
      floors.push({ msgId: i, msgRef: weak(m), swipeId: curSwipe(m), slotRef: own.data, rawHash: hashText(normalizeFloorBody(slotBody(m, curSwipe(m)))), uid: own.trustedV7 ? own.uid : null });
    }
    return floors.slice(0, PROPAGATE_MAX + 1);
  }

  // 删除受保护字段照常要二次确认(D7 十 1):不自动带确认标记,调用方确认后以 confirmProtected 重新预览或提交
  function propagateOps(pathKey, newValue, confirmProtected = false) {
    const d = decodePathKey(pathKey);
    if (d.item) {
      const listSegs = d.segs.slice(0, d.item.atSeg + 1);
      const item = { atSeg: listSegs.length - 1, kind: "t", id: String(d.item.id) };
      if (newValue === undefined || newValue === null) return [mkOp("del", listSegs, null, item)];
      return [mkOp("set", listSegs, clone(newValue), item)];
    }
    if (newValue === undefined || newValue === null) return [mkOp("del", d.segs, null, null, confirmProtected ? { confirmedProtected: true } : {})];
    return [mkOp(isScalar(newValue) ? "set" : "put", d.segs, isScalar(newValue) ? newValue : bizValueOf(d.segs, clone(newValue)))];
  }

  async function propagateForward({ fromMsgId, pathKey, oldValue, newValue, preview = true, groupId = null, confirmProtected = false } = {}) {
    const env = host.env();
    const { chat, chatId } = env;
    const R = preview ? previewResult : commitResult;
    const from = toIndex(fromMsgId);
    if (from === null || typeof pathKey !== "string" || !pathKey) return R("invalid_input");
    const why = badBringKey(pathKey);
    if (why) return R("invalid_input", { reason: why });
    const dk = decodePathKey(pathKey);
    // 整个条目不向后传播删除(逐楼真删角色或簿册行只能在各楼分别确认)
    if (isEntityPath(dk.segs, dk.item) && (newValue === undefined || newValue === null)) return R("invalid_input", { reason: "整个条目不能向后传播删除" });
    const m = chat[from];
    if (!m || m.is_user === true) return R("floor_missing");
    if (!readOwnSnapshot(chat, from, curSwipe(m), host.cls)) return R("no_status_floor", { reason: "该楼没有自有快照" });
    const floors = planPropagate(chat, from, pathKey, oldValue);
    const capped = floors.length > PROPAGATE_MAX;
    const list = floors.slice(0, PROPAGATE_MAX);
    const ops = propagateOps(pathKey, newValue, confirmProtected);
    const grp = groupId ?? randId("g");
    if (preview) {
      const t = registerPreviewToken({
        purpose: "propagate",
        chatId,
        msg: m,
        msgId: from,
        floorUid: list[0]?.uid ?? null,
        swipeId: curSwipe(m),
        rawHash: list[0]?.rawHash ?? null,
        slotRef: list[0]?.slotRef ?? null,
        wasLatest: false,
        mode: "old",
        ops,
        floors: list,
        groupId: grp,
        source: USER,
      });
      return previewResult("ok", {
        token: t.id,
        floors: list.map((f) => f.msgId),
        capped,
        preview: { targetMsgId: from, targetFloorUid: list[0]?.uid ?? null, changes: [], dropped: [], evicted: [], dataAfter: null, viewText: null, floors: list.map((f) => f.msgId) },
      });
    }
    return runPropagate({ chatId, floors: list, ops, groupId: grp, id: null });
  }

  async function runPropagate(t, { lockToken = null } = {}) {
    const floors = Array.isArray(t.floors) ? t.floors : [];
    const chatId = t.chatId;
    const grpFloors = floors.map((f) => f.uid).filter(Boolean);
    const results = [];
    const done = [];
    let stopped = null;
    for (let i = 0; i < floors.length; i++) {
      const f = floors[i];
      const env = host.env();
      if (env.chatId !== chatId) {
        stopped = "chat_changed";
        break;
      }
      const msg = deref(f.msgRef);
      const idx = msg ? env.chat.indexOf(msg) : -1;
      if (idx < 0) {
        results.push({ msgId: f.msgId, ok: false, code: "floor_missing", reason: reasonOf("floor_missing") });
        continue;
      }
      // 途经最新状态楼时按最新状态楼的规则过闸门(它是下一次抽取的底座,抽取进行中要拦下);其余旧楼照旧。
      // 持锁令牌一并透传(指令队列的自动提交在自己的锁内执行)
      const r = await commitDirect({
        msgId: idx,
        mode: modeOf(env.chat, idx),
        ops: t.ops,
        source: USER,
        purpose: "user",
        expect: { chatId, msgRef: msg, slotRef: f.slotRef },
        groupId: t.groupId,
        groupFloors: i === 0 ? grpFloors : null,
        save: false,
        emit: false,
        lockToken,
        reason: "floor_fix",
      });
      results.push({ msgId: idx, ok: r.ok, code: r.code, reason: r.reason });
      if (r.ok && r.code !== "unchanged") done.push(idx);
    }
    if (t.id) invalidateToken(t.id, "committed");
    const res = await finishBatchResult({ chatId, results, done, stopped, reason: "propagate", group: t.groupId });
    return { ...res, floors: results, groupId: t.groupId };
  }

  // ---- 恢复淘汰行(D7 十 11)----
  async function restoreEvicted({ msgId, module, key, expect = null } = {}) {
    const env = host.env();
    const { chat } = env;
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const own = readOwnSnapshot(chat, idx, curSwipe(m), host.cls);
    if (!own) return commitResult("no_status_floor", { msgId: idx });
    const list = own.meta?.evicted?.[module];
    const ent = Array.isArray(list) ? list.find((e) => e?.key === key) : null;
    if (!ent || !isPlainObject(ent.row)) return commitResult("invalid_input", { msgId: idx, reason: "淘汰记录里没有这一行" });
    const view = toStatusView(own.data);
    if (isPlainObject(view[module]) && Object.hasOwn(view[module], key)) return commitResult("invalid_input", { msgId: idx, reason: "该行已存在" });
    const ops = [];
    for (const [f, v] of Object.entries(ent.row)) {
      if (f.startsWith("_") || v === undefined || v === null) continue;
      ops.push(mkOp(isScalar(v) ? "set" : "put", [module, key, f], clone(v), null, { restore: true }));
    }
    if (!ops.length) return commitResult("invalid_input", { msgId: idx, reason: "淘汰记录的内容为空" });
    return commitDirect({ msgId: idx, mode: modeOf(chat, idx), ops, source: USER, purpose: "restore", expect, reason: "restore" });
  }

  // ---- 带入手改(D7 十 8)----
  async function carrySwipeEdits({ msgId, expect = null } = {}) {
    const env = host.env();
    const { chat } = env;
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const sw = curSwipe(m);
    const own = readOwnSnapshot(chat, idx, sw, host.cls);
    if (!own?.trustedV7) return commitResult("no_status_floor", { msgId: idx });
    const origin = own.meta?.origin;
    if (!isPlainObject(origin) || origin.carried === true) return commitResult("invalid_input", { msgId: idx, reason: "没有可带入的手改" });
    let overlay = null;
    const warnings = [];
    if (origin.kind === "swipe" && origin.from_raw_hash) {
      const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
      const hits = [];
      for (let k = 0; k < n; k++) {
        if (k === sw) continue;
        if (hashText(normalizeFloorBody(slotBody(m, k))) !== origin.from_raw_hash) continue;
        hits.push(k);
      }
      if (hits.length === 1) {
        const src = readOwnSnapshot(chat, idx, hits[0], host.cls);
        if (src?.trustedV7 && isPlainObject(src.meta?.overlay)) overlay = src.meta.overlay;
      }
    }
    if (!overlay) {
      overlay = isPlainObject(origin.overlay_copy) ? origin.overlay_copy : {};
      warnings.push("原回复已不在,按保存的手改带入");
    }
    // 按目标格此刻的数据定位列表项(项引用对不上时用条目的 bt);底座视图用来分辨目标格里哪些对象项是这次模型新写的
    const base = findLineageBase(chat, idx, host.cls);
    const ops = overlayToOps(overlay, {
      view: toStatusView(own.data),
      baseView: base.idx >= 0 && isPlainObject(base.data) ? toStatusView(base.data) : {},
    });
    const res = await commitDirect({
      msgId: idx,
      mode: modeOf(chat, idx),
      ops,
      metaOps: [...(Array.isArray(ops.adopts) ? ops.adopts : []), { kind: "carry_done", k: "origin", scope: "field", until_round: null }],
      source: USER,
      purpose: "carry",
      expect,
      confirmProtected: true,
      reason: "panel_edit",
    });
    return { ...res, warnings: [...(res.warnings ?? []), ...warnings] };
  }

  async function dismissCarry({ msgId, expect = null } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [],
      metaOps: [{ kind: "carry_dismiss", k: "origin", scope: "field", until_round: null }],
      source: USER,
      purpose: "carry",
      expect,
      reason: "panel_edit",
    });
  }

  // ---- 锁、钉选、改名、覆盖层、待确认删除(只在最新状态楼上加锁与解锁,D7 十 7)----
  function lockMeta(kind, { msgId, pathKey, scope = "field", untilRound = null, expect = null }) {
    if (typeof pathKey !== "string" || !pathKey) return Promise.resolve(commitResult("invalid_input", { msgId: toIndex(msgId) }));
    const mo = { kind, k: pathKey, scope, until_round: Number.isFinite(untilRound) ? untilRound : null };
    return commitDirect({ msgId, mode: "latest", ops: [], metaOps: [mo], source: USER, purpose: "user", expect, reason: "panel_edit" });
  }

  const setLock = ({ msgId, pathKey, scope = "field", untilRound = null, expect = null } = {}) =>
    lockMeta("lock", { msgId, pathKey, scope, untilRound, expect });
  const removeLock = ({ msgId, pathKey, expect = null } = {}) => lockMeta("unlock", { msgId, pathKey, expect });
  const setLockExpiry = ({ msgId, pathKey, untilRound = null, expect = null } = {}) =>
    lockMeta("lock_expiry", { msgId, pathKey, untilRound, expect });

  function pinMeta(kind, { msgId, module, key, expect = null }) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    if (typeof module !== "string" || typeof key !== "string" || !key) return Promise.resolve(commitResult("invalid_input", { msgId: idx }));
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [],
      metaOps: [{ kind, k: encodePathKey([module, key]), scope: "row", until_round: null }],
      source: USER,
      purpose: "user",
      expect,
      reason: "panel_edit",
    });
  }
  const pinRow = (a = {}) => pinMeta("pin", a);
  const unpinRow = (a = {}) => pinMeta("unpin", a);

  async function renameEntity({ msgId, root, from, to, addAlias = true, expect = null } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    const name = typeof to === "string" ? to.trim() : "";
    if (typeof root !== "string" || typeof from !== "string" || !from || !name || name === from || name.startsWith("_")) {
      return commitResult("invalid_input", { msgId: idx });
    }
    const op = mkOp("rename", [root, from], { to: name, addAlias: CHAR_GROUPS.includes(root) ? addAlias !== false : false });
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [op],
      source: USER,
      purpose: "user",
      expect,
      reason: "panel_edit",
    });
  }

  async function removeOverlayEntry({ msgId, pathKey, expect = null } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    if (typeof pathKey !== "string" || !pathKey) return commitResult("invalid_input", { msgId: idx });
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [],
      metaOps: [{ kind: "remove_overlay", k: pathKey, scope: "field", until_round: null }],
      source: USER,
      purpose: "user",
      expect,
      reason: "panel_edit",
    });
  }

  async function confirmPendingDelete({ msgId, entityKey, expect = null } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    const d = decodePathKey(entityKey);
    if (d.segs.length !== 2 || d.item || d.entityOp) return commitResult("invalid_input", { msgId: idx });
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [mkOp("del", d.segs, null, null, { confirmedProtected: true })],
      source: USER,
      purpose: "user",
      expect,
      confirmProtected: true,
      reason: "panel_edit",
    });
  }

  async function dismissPendingDelete({ msgId, entityKey, expect = null } = {}) {
    const { chat } = host.env();
    const idx = toIndex(msgId);
    if (typeof entityKey !== "string" || !entityKey) return commitResult("invalid_input", { msgId: idx });
    return commitDirect({
      msgId: idx,
      mode: idx === null || !chat[idx] ? "latest" : modeOf(chat, idx),
      ops: [],
      metaOps: [{ kind: "pending_delete_dismiss", k: entityKey, scope: "row", until_round: null }],
      source: USER,
      purpose: "user",
      expect,
      reason: "panel_edit",
    });
  }

  // ---- 本楼概览手改(D5 九 5)----
  async function commitBrief({ msgId, swipeId = null, text, expect = null } = {}) {
    const env = host.env();
    const { chat, chatId } = env;
    const idx = toIndex(msgId);
    const m = idx === null ? null : chat[idx];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: idx });
    const sw = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
    const base = { msgId: idx, swipeId: sw };
    if (!host.isV7()) return commitResult("not_v7", base);
    const g = gate(idx, { mode: modeOf(chat, idx) });
    if (g?.blocked) return commitResult(g.code, { ...base, reason: g.reason });
    const bad = checkExpect(host, env, idx, expect, { mode: "old", swipeId: sw });
    if (bad) return commitResult(bad, base);
    const own = readOwnSnapshot(chat, idx, sw, host.cls);
    if (!own?.trustedV7 || !own.uid) return commitResult("no_status_floor", { ...base, reason: "该楼还没有楼级 id,先同步本楼" });
    const entry = varsAt(m, sw);
    const prev = isPlainObject(entry?.grudge_brief) ? entry.grudge_brief : null;
    const clean = typeof text === "string" ? text.replace(/\s*[\r\n]+\s*/g, " ").trim() : "";
    let brief = null;
    if (clean) {
      const baseIdx = findLineageBase(chat, idx, host.cls).idx;
      brief = buildBrief({
        text: clean,
        R: Number.isInteger(own.meta?.round) ? own.meta.round : null,
        // classify 包一层:判定用本实例的清洗口径与配置指纹(host.cls),不只带 bodyOf
        fromFp:
          prev?.to === own.uid && prev?.from
            ? prev.from
            : firstAiFingerprint(chat, baseIdx, idx, { classify: (c, i, s) => classifySlot(c, i, s, host.cls), bodyOf: host.cls.bodyOf }),
        toFp: own.uid,
        range: prev?.to === own.uid && Array.isArray(prev.range) ? prev.range : [Math.max(0, baseIdx + 1), idx],
        src: USER,
      });
    }
    if (!floorIo) return commitResult("write_failed", base);
    const w = await floorIo.writeFloorSnapshot({
      msgId: idx,
      swipeId: sw,
      expect: { chatId, msgRef: m, slotRef: own.data },
      brief,
      reason: "panel_edit",
      incidentModule: "panel_commit",
    });
    return commitResult(writeCode(w), base);
  }

  // ---- 开场白预设(W9,只写第 0 楼;没有快照时以空底座建立首份快照)----
  // 没有快照、预设里又没有可写的状态数据时不写(否则落下一份只剩 $meta 的 grudge_data,D0 五(六));
  // 预设里只有引擎不接受的内容时,由 runDirect 的"写入后没有业务数据"一关拦下
  async function applyGreetingPreset({ swipeId = null, newView } = {}) {
    if (!isPlainObject(newView)) return commitResult("invalid_input", { msgId: 0 });
    const { chat } = host.env();
    const m = chat[0];
    if (!m || m.is_user === true) return commitResult("floor_missing", { msgId: 0 });
    const sw = Number.isInteger(swipeId) ? swipeId : curSwipe(m);
    const own = readOwnSnapshot(chat, 0, sw, host.cls);
    const oldView = own ? toStatusView(own.data) : {};
    const ops = diffToOps(oldView, newView, { registry: host.registry(), source: "预设" });
    if (!ops.length && own) return commitResult("unchanged", { msgId: 0, swipeId: sw });
    if (!ops.length) return commitResult("invalid_input", { msgId: 0, swipeId: sw, reason: "预设里没有可写入的状态数据" });
    const latest = latestStatusFloor(chat, host.cls);
    return commitDirect({
      msgId: 0,
      swipeId: sw,
      mode: latest <= 0 ? "latest" : "old",
      ops,
      source: "预设",
      purpose: "preset",
      allowNoSnapshot: !own,
      clearSeed: !own,
      marker: host.panelMode() !== "panel",
      reason: "preset",
      forceWrite: !own,
    });
  }

  // ---- 回滚准备:把本聊天 v7 楼的时效写回字段(D11 三 5;只写业务字段、不删 $meta,可重复执行)----
  async function materializeChatStamps({ onProgress = null } = {}) {
    const env = host.env();
    const { chat, chatId } = env;
    const stats = { floors: 0, done: 0, stoppedReason: null };
    if (!host.masterOn()) return { ...stats, stoppedReason: "blocked_master" };
    const registry = host.registry();
    const jobs = [];
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (!m || m.is_user === true) continue;
      const n = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.length : 1;
      for (let k = 0; k < n; k++) {
        const own = readOwnSnapshot(chat, i, k, host.cls);
        const ts = own?.meta?.ts;
        if (!own?.trustedV7 || !isPlainObject(ts) || !Object.keys(ts).length) continue;
        jobs.push({ i, k, m, data: own.data });
      }
    }
    stats.floors = jobs.length;
    const done = [];
    for (const j of jobs) {
      if (host.env().chatId !== chatId) {
        stats.stoppedReason = "chat_changed";
        break;
      }
      const g = gate(j.i, { mode: "old" });
      if (g?.blocked && g.code !== "not_latest") continue;
      const next = materializeStamps(j.data, j.data[META_ROOT]?.ts, j.data[META_ROOT]?.round, registry);
      if (next !== j.data && floorIo) {
        const w = await floorIo.writeFloorSnapshot({
          msgId: j.i,
          swipeId: j.k,
          expect: { chatId, msgRef: j.m, slotRef: j.data },
          grudgeData: next,
          reason: "materialize",
          save: false,
          emit: false,
          incidentModule: "panel_commit",
        });
        if (!w?.ok) continue;
        done.push(j.i);
      }
      stats.done++;
      if (typeof onProgress === "function") safe(() => onProgress({ done: stats.done, total: stats.floors }));
    }
    if (done.length && floorIo?.finishBatch) await floorIo.finishBatch({ chatId, msgIds: done, reason: "materialize" });
    return stats;
  }

  // ---- 本卡含 v7 楼的聊天清单(只读,供回滚准备)----
  // 读其他聊天需要 deps.listCharacterChats() → [{file_name}] 与 deps.loadChatMessages(fileName) → 消息数组;
  // 没注入时只报告当前聊天
  async function listChatsWithV7Floors() {
    const env = host.env();
    const countV7 = (list) => {
      let n = 0;
      for (const m of Array.isArray(list) ? list : []) {
        if (!m || m.is_user === true) continue;
        const vars = m.variables;
        const slots = Array.isArray(vars) ? vars : isPlainObject(vars) ? Object.values(vars) : [];
        if (slots.some((s) => isPlainObject(s?.grudge_data?.[META_ROOT]) && s.grudge_data[META_ROOT].pipeline === "v7" && s.grudge_data[META_ROOT].floor_uid)) n++;
      }
      return n;
    };
    const out = [];
    const cur = countV7(env.chat);
    if (cur > 0) out.push({ chatFile: String(env.chatId ?? ""), v7Floors: cur });
    if (typeof deps.listCharacterChats !== "function" || typeof deps.loadChatMessages !== "function") return out;
    let files = [];
    try {
      files = (await deps.listCharacterChats()) ?? [];
    } catch (err) {
      host.report("v7_load", "读取本卡聊天清单失败", "", { error: String(err?.message ?? err), pipeline: "v7" });
      return out;
    }
    for (const f of Array.isArray(files) ? files : []) {
      const name = String(f?.file_name ?? f ?? "").replace(/\.jsonl$/i, "");
      if (!name || name === String(env.chatId ?? "")) continue;
      try {
        const msgs = await deps.loadChatMessages(name);
        const n = countV7(msgs);
        if (n > 0) out.push({ chatFile: name, v7Floors: n });
      } catch (err) {
        host.report("v7_load", "读取聊天失败", "", { file: name, error: String(err?.message ?? err), pipeline: "v7" });
      }
    }
    return out;
  }

  return {
    // D0 七 二
    commitFloorOps,
    commitSnapshotEdit,
    previewDirect,
    commitPreviewToken,
    commitGc,
    cancelPreviewToken,
    getPreviewToken,
    clearFloorBusiness,
    undoClearFloor,
    undoOplog,
    redoLast,
    undoGroup,
    redoGroup, // 组重做(D7 十 9 的整组撤销的反向;批量写、最后保存一次)
    bringToLatest,
    correctOldFloor,
    propagateForward,
    restoreEvicted,
    carrySwipeEdits,
    dismissCarry,
    setLock,
    removeLock,
    setLockExpiry,
    pinRow,
    unpinRow,
    renameEntity,
    commitBrief,
    removeOverlayEntry,
    confirmPendingDelete,
    dismissPendingDelete,
    applyGreetingPreset,
    materializeChatStamps,
    listChatsWithV7Floors,
    // 编排层共用
    isFloorWriteBlocked: gate,
    resolveDirectTarget: ({ explicitIdx = null } = {}) => resolveDirectTarget(host.env().chat, { explicitIdx, cls: host.cls }),
    registerPreviewToken,
    onChatChanged,
    pruneTokens,
    _tokenCount: () => tokens.size,
  };
}
