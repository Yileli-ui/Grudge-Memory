// 面板读数与计算(D7 五)。全部是纯函数:输入酒馆的 chat 数组与设置,不碰 window、DOM、SillyTavern;
// 直接读 chat[i].variables(不深拷贝,方案三(六)),写入者每次都换新对象,所以按对象身份缓存。
// 格归属判定、血统底座用 v7/lineage.js,时间轴解析与时效戳渲染用 v7/derive.js,概览有效性用 brief.js
// (D9 U6 依赖,与 runner、commit 同一实现);近期目标"本楼是否注入"直接调主模型宏同一个 projectMain,
// 两边不可能各算各的。本文件没有顶层副作用。
import { hashText, normalizeFloorBody, toStatusView } from "../utils.js";
import { META_ROOT, MODULE_ROOTS, isPlainObject, stableJson } from "../status_roots.js";
import { encodePathKey, decodePathKey, getAt, itemRefs } from "../v7/paths.js";
import { getFieldMeta, normalizeEnum, RETIRED_STATES, DEFAULT_STAMP_REGISTRY } from "../v7/registry.js";
import * as lineage from "../v7/lineage.js";
import { parseTimeline as deriveParseTimeline, renderStamps as deriveRenderStamps, stripStampTail } from "../v7/derive.js";
import { isBriefValid as briefIsValid } from "../v7/modules/brief.js";
import { projectMain } from "../status_project.js";
import { AVATAR_PALETTE } from "./panel_style.js";

// 快照体积告警线(方案三(六)):只告警不拒写
export const SIZE_WARN_BYTES = 64 * 1024;
const GOAL_ROOT = "近期目标";
const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);

// $meta.changes_src 的单字母来源 → 中文名(D0 五(十))
export const SRC_NAMES = Object.freeze({ m: "模型", c: "代码", u: "你", d: "指令", g: "GC", r: "重置", p: "预设" });

// 丢弃原因码的中文名(D0 五(九));策略码本身就是中文,原样显示
export const DROP_LABELS = Object.freeze({
  bad_syntax: "写法不符",
  no_operator: "缺少运算符",
  empty_value: "值为空",
  bad_path: "路径不合法",
  unknown_root: "未知区",
  unknown_field: "未知字段",
  bad_item_ref: "编号不存在",
  multi_item_ref: "多重编号",
  item_gone: "编号对应项已变",
  over_limit: "超出行数上限",
  system_field: "系统字段",
  locked: "已锁定",
  protected_delete: "受保护删除",
  module_disabled: "模块未启用",
  underscore_key: "下划线键",
  compat_slot: "兼容槽不可写",
  user_as_char: "主角写进角色区",
  needs_confirm: "需二次确认",
  bad_enum: "取值不在封闭集",
  ambiguous_enum: "取值有多个候选",
  bad_number: "不是数字",
  not_numeric: "当前值不是纯数字",
  bad_format: "格式不符",
  bad_operator: "运算符不适用",
  append_only: "只增不减",
  target_missing: "目标不存在",
  target_exists: "改名目标已存在",
  no_sheet_block: "本轮无档案块",
  too_long: "超长已截断",
  missing_required: "缺必填",
  overlay_conflict: "覆盖层重放失败",
  gc_forbidden: "校准不可写",
});

export function dropLabel(code) {
  const c = String(code ?? "");
  return Object.hasOwn(DROP_LABELS, c) ? DROP_LABELS[c] : c;
}

// 本楼变更页的四节丢弃记录(D7 七 4)
export const DROP_GROUPS = Object.freeze([
  Object.freeze({ id: "locked", title: "被锁拦下的模型改动" }),
  Object.freeze({ id: "parse", title: "解析与路径问题行" }),
  Object.freeze({ id: "other", title: "其他权限与取值问题" }),
  Object.freeze({ id: "policy", title: "策略拒收" }),
]);
// 解析层与路径解析层的无效码(D0 五(九)第一类)
const PARSE_CODES = new Set([
  "bad_syntax", "no_operator", "empty_value", "bad_path", "unknown_root", "unknown_field",
  "bad_item_ref", "multi_item_ref", "item_gone",
]);

// 状态灯取值与文字(D7 六 3)
export const LIGHT_LABELS = Object.freeze({
  generating: "生成中",
  syncing: "同步中",
  queued: "排队中",
  countdown: "倒计时",
  failed: "失败",
  unsaved: "未保存",
  misaligned: "错位",
  stale: "已过时",
  updated: "已更新",
  skipped: "跳过本轮",
  cancelled: "已取消",
  none: "无快照",
  ok: "正常",
});
// "已更新"在绿灯上停留的时长
export const UPDATED_GLOW_MS = 3000;

// ------------------------------------------------------------------ 小工具

const NONE_CLS = Object.freeze({ kind: "none", uid: null, legacy: false, trustedV7: false, v6Written: false });

export function currentSwipeId(msg) {
  const s = msg?.swipe_id;
  return Number.isInteger(s) && s >= 0 ? s : 0;
}

// 每一格的变量对象(数组形态与对象形态都认)
function* eachEntry(vars) {
  if (!vars || typeof vars !== "object") return;
  const list = Array.isArray(vars) ? vars : Object.values(vars);
  for (const e of list) if (isPlainObject(e)) yield e;
}

// 该格正文:当前格读 mes(swipes 可能滞后于续写),其余格读 swipes[k]
function slotBody(msg, swipeId) {
  if (!msg) return "";
  if (swipeId !== currentSwipeId(msg) && Array.isArray(msg.swipes)) return String(msg.swipes[swipeId] ?? "");
  return String(msg.mes ?? "");
}

// 宿主给的清洗口径是按楼的 (text, idx) → string:绑定本楼号作缺省,lineage 回溯别的楼时仍显式传楼号。
// 宿主可在这个函数上挂 bodyKey(状态正则配置指纹,与 runner、commit 同一写法),格归属判定的缓存键带上它,
// 面板与抽取读到的是同一份缓存,改了状态正则设置缓存自然失效(实现期修订三 4)
function bodyOfFloor(bodyOf, idx) {
  return typeof bodyOf === "function" ? (t, i) => bodyOf(t, Number.isInteger(i) ? i : idx) : undefined;
}

function clsOpts(bodyOf, idx = null) {
  const out = { bodyOf: Number.isInteger(idx) ? bodyOfFloor(bodyOf, idx) : bodyOf };
  if (typeof bodyOf?.bodyKey === "string" && bodyOf.bodyKey) out.bodyKey = bodyOf.bodyKey;
  return out;
}

function isUserMsg(m) {
  return !!m && m.is_user === true;
}

// 挂载条件(D7 二 1):不是用户楼、不是小型系统消息、不是工具调用楼;被总结隐藏的 AI 楼照样挂载
export function isMountable(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.is_user === true) return false;
  if (msg.extra?.isSmallSys === true) return false;
  if (Array.isArray(msg.extra?.tool_invocations)) return false;
  return true;
}

// 最新 AI 楼:最后一条不是用户楼的消息(getTargetAIFloor 口径)
export function latestAiFloor(chat) {
  if (!Array.isArray(chat)) return -1;
  for (let i = chat.length - 1; i >= 0; i--) if (chat[i] && !isUserMsg(chat[i])) return i;
  return -1;
}

// UTF-8 字节数(不依赖 TextEncoder)
function utf8Len(str) {
  const s = String(str ?? "");
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function jsonBytes(v) {
  if (v === undefined) return 0;
  try {
    return utf8Len(JSON.stringify(v));
  } catch (_e) {
    return 0;
  }
}

function textOf(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return stableJson(v);
}

function numOrNull(v) {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) ? n : null;
}

// ------------------------------------------------------------------ 对象身份编号(D7 三 2)

let idSeq = 0;
const objIds = new WeakMap();

// 同一对象恒得同一编号;写入函数每次都换新对象,编号变了就说明数据变了
export function objId(obj) {
  if (!obj || typeof obj !== "object") return 0;
  let id = objIds.get(obj);
  if (!id) {
    id = ++idSeq;
    objIds.set(obj, id);
  }
  return id;
}

// dataFp = 当前格变量对象 + grudge_data + grudge_brief + grudge_seed 的身份编号 + $meta.rev + $meta.raw_hash;
// 不对 40KB 的快照做哈希
export function slotDataFp(msg) {
  if (!msg) return "";
  const entry = L.varsAt(msg, currentSwipeId(msg));
  const d = entry?.grudge_data;
  const meta = isPlainObject(d?.[META_ROOT]) ? d[META_ROOT] : null;
  return [
    objId(entry), objId(d), objId(entry?.grudge_brief), objId(entry?.grudge_seed),
    meta?.rev ?? "", meta?.raw_hash ?? "",
  ].join(":");
}

// 只去渲染标记的正文哈希($meta.raw_hash 口径,不受状态正则设置影响)
export function rawBodyHash(text) {
  return hashText(normalizeFloorBody(text));
}

// ------------------------------------------------------------------ 血统、派生与概览的实现

// 缺省就是真模块;configurePanelData 只供单测把其中几个换成替身(传空对象恢复)
const REAL = Object.freeze({
  hasBusiness: lineage.hasBusiness,
  varsAt: lineage.varsAt,
  classifySlot: lineage.classifySlot,
  findLineageBase: lineage.findLineageBase,
  latestStatusFloor: lineage.latestStatusFloor,
  readSeed: lineage.readSeed,
  floorFingerprint: lineage.floorFingerprint,
  businessHash: lineage.businessHash,
  isBriefValid: briefIsValid,
  parseTimeline: deriveParseTimeline,
  renderStamps: deriveRenderStamps,
});
let L = { ...REAL };
let injectedNames = [];

// 替身注入(传模块命名空间或同名函数对象);没给的函数保持真实现。返回实际换上的函数名
export function configurePanelData({ lineage: lin = null, brief = null, derive = null } = {}) {
  const next = { ...REAL };
  const names = [];
  const take = (src, list) => {
    for (const n of list) {
      if (src && typeof src[n] === "function") {
        next[n] = src[n];
        names.push(n);
      }
    }
  };
  take(lin, [
    "hasBusiness", "varsAt", "classifySlot", "findLineageBase", "latestStatusFloor",
    "readSeed", "floorFingerprint", "businessHash",
  ]);
  take(brief, ["isBriefValid"]);
  take(derive, ["parseTimeline", "renderStamps"]);
  L = next;
  injectedNames = names;
  return [...names];
}

export function panelDataLibInfo() {
  return { injected: [...injectedNames], fallback: [] };
}

// 对账开始时调用的钩子。格归属判定的缓存在 lineage 里,按对象身份、依赖楼与配置指纹自行校验(抽取与提交
// 共用),这里不整表清空:长的旧聊天逐楼回溯代价大,每帧清空会让每次对账都从头判定
export function invalidatePanelDataCache() {}

// 对外转出(页面与宿主用)
export function hasBusiness(grudgeData) {
  return L.hasBusiness(grudgeData);
}
export function varsAt(message, swipeId) {
  return L.varsAt(message, swipeId);
}
export function classifySlot(chat, idx, swipeId, opts = {}) {
  return L.classifySlot(chat, idx, swipeId, clsOpts(opts.bodyOf, idx)) || NONE_CLS;
}
export function findLineageBase(chat, targetIdx, opts = {}) {
  return L.findLineageBase(chat, targetIdx, clsOpts(opts.bodyOf)) || { idx: -1, swipeId: null, data: null, cls: null };
}
// opts.bodyOf 同 readSlot:格归属判定与本楼其他读数共用一条缓存(见 clsOpts)
export function floorFingerprint(chat, idx, swipeId, opts = {}) {
  return L.floorFingerprint(chat, idx, swipeId, clsOpts(opts.bodyOf, idx));
}
export function isBriefValid(brief, slotCls) {
  return L.isBriefValid(brief, slotCls) === true;
}

// 业务视图按原格式补回时效戳(D5 十 2 的出口口径:面板"复制为文本"、经典页),与主模型宏同一个
// derive.renderStamps。先深拷贝,绝不碰快照本体。registry 缺省为代码默认的时效字段表
export function stampedView(data, registry = null) {
  if (!isPlainObject(data)) return {};
  const meta = isPlainObject(data[META_ROOT]) ? data[META_ROOT] : null;
  const view = toStatusView(data);
  if (!isPlainObject(meta?.ts)) return view;
  const render = L.renderStamps;
  try {
    const copy = typeof structuredClone === "function" ? structuredClone(view) : JSON.parse(JSON.stringify(view));
    return render(copy, meta.ts, meta.round, registry || DEFAULT_STAMP_REGISTRY) ?? copy;
  } catch (_e) {
    return view;
  }
}

// 值尾的戳按引擎迁移的同一写法认(derive.stripStampTail,年份一到五位、月日时不补零也算);只对受时效管理的字段剥
function stampFieldSets(registry) {
  const reg = registry || DEFAULT_STAMP_REGISTRY;
  return {
    chars: new Set(reg.stampFields ?? DEFAULT_STAMP_REGISTRY.stampFields),
    world: new Set(reg.worldStampFields ?? DEFAULT_STAMP_REGISTRY.worldStampFields),
  };
}

// 时效字段值尾部的戳:v6 楼把戳写在值里,v7 楼迁进 $meta.ts。比较前后两楼(本楼变更、字段历史、
// 对比两楼)时两边都剥掉,否则 v6 楼之后的第一个 v7 楼会把每个带戳字段都报成"修改"。
// 写时复制,不碰传入的视图;面板把时效另外显示成字段旁的小字(D5 十 2),不拼进值
export function stripStampTails(view, registry = null) {
  if (!isPlainObject(view)) return view;
  const { chars, world } = stampFieldSets(registry);
  let out = view;
  const own = () => {
    if (out === view) out = { ...view };
    return out;
  };
  const w = view.世界;
  if (isPlainObject(w)) {
    let nw = null;
    for (const f of world) {
      const s = stripStampTail(w[f]);
      if (s.stamp) {
        nw = nw || { ...w };
        nw[f] = s.value;
      }
    }
    if (nw) own().世界 = nw;
  }
  for (const g of CHAR_GROUPS) {
    const grp = view[g];
    if (!isPlainObject(grp)) continue;
    let ng = null;
    for (const [name, entry] of Object.entries(grp)) {
      if (!isPlainObject(entry)) continue;
      let ne = null;
      for (const f of chars) {
        const s = stripStampTail(entry[f]);
        if (s.stamp) {
          ne = ne || { ...entry };
          ne[f] = s.value;
        }
      }
      if (ne) {
        ng = ng || { ...grp };
        ng[name] = ne;
      }
    }
    if (ng) own()[g] = ng;
  }
  return out;
}

// 某路径在 v6 写法的值尾部带的戳(没有时为 null)
function tailStampAt(view, segs) {
  const r = getAt(view, segs);
  if (!r.found || typeof r.value !== "string") return null;
  return stripStampTail(r.value).stamp;
}

// 经典页与旧宏 {{GRUDGE_STATUS::n}} 同一口径:时效渲染后删 近期目标
export function classicView(data) {
  const v = { ...stampedView(data) };
  delete v[GOAL_ROOT];
  return v;
}

// ------------------------------------------------------------------ 读格(D7 五 1)

// readSlot(chat, idx, {bodyOf, lineage}) → {idx, msg, swipeId, entry, data, meta, brief(有效时), seed, cls, own,
// legacy, v6Written, inheritedFrom}。v6 楼与旧楼只要是自有快照就正常显示;克隆槽与空槽按继承显示。
// lineage 为 false 时不回溯底座(inheritedFrom 为 null):逐楼扫描只看自有快照的调用方用,免得 O(n²)
export function readSlot(chat, idx, opts = {}) {
  const msg = Array.isArray(chat) ? chat[idx] : undefined;
  if (!msg || typeof msg !== "object") return null;
  const swipeId = currentSwipeId(msg);
  const entry = L.varsAt(msg, swipeId);
  const cls = L.classifySlot(chat, idx, swipeId, clsOpts(opts.bodyOf, idx)) || NONE_CLS;
  const own = cls.kind === "own";
  const data = own ? entry?.grudge_data ?? null : null;
  const meta = own && isPlainObject(data?.[META_ROOT]) ? data[META_ROOT] : null;
  const brief = L.isBriefValid(entry?.grudge_brief, cls) === true ? entry.grudge_brief : null;
  const seed = L.readSeed(chat, idx, swipeId) || null;
  let inheritedFrom = null;
  if (!own && opts.lineage !== false) {
    const b = L.findLineageBase(chat, idx, clsOpts(opts.bodyOf));
    inheritedFrom = b && Number.isInteger(b.idx) ? b.idx : -1;
  }
  return {
    idx,
    msg,
    swipeId,
    entry,
    data,
    meta,
    brief,
    seed,
    cls,
    own,
    legacy: !!cls.legacy,
    v6Written: !!cls.v6Written,
    inheritedFrom,
  };
}

// ------------------------------------------------------------------ 正文哈希自校验(D7 五 2)

// 在同楼其他格里找记录的哈希等于当前正文哈希的那一格
function otherSlotsMatching(msg, sid, hash, pick) {
  const hits = [];
  const vars = msg?.variables;
  if (!vars || typeof vars !== "object") return hits;
  const keys = Array.isArray(vars) ? vars.map((_, i) => i) : Object.keys(vars).map(Number).filter(Number.isInteger);
  for (const k of keys) {
    if (k === sid) continue;
    const e = L.varsAt(msg, k);
    const m = isPlainObject(e?.grudge_data?.[META_ROOT]) ? e.grudge_data[META_ROOT] : null;
    if (m && pick(m) === hash) hits.push(k);
  }
  return hits;
}

// selfCheck(msg, slot, {bodyOfV6}) → {state, via?, realignTo?, mutual?, orphan?, ambiguous?, note?}
// state:skip(不是自有快照,不做)| pending | ok | misaligned | stale_body | no_hash。
// 同一格的判断以 swipe 下标为准,不以 send_date 为准(续写会改写 send_date):续写后当前格正文变了、
// 别的格也对不上,就是"已过时"而不是"错位"。
// misaligned 时:mutual = 对方格的正文正是本格变量记下的那一份(两格互相匹配);orphan = 本格变量记下的
// 正文在本楼任何一格都找不到了,而且对方格自己也没对齐(它的正文与它的变量对不上),交换不会让对方格
// 更糟。只有这两种情况才允许自动交换(D7 五 3)。对方格自己已经对齐(两格正文相同)时不交换:
// 换过去会把对方格正确的数据搬走,切回对方格又换回来,来回互换

export function selfCheck(msg, slot, { bodyOfV6 } = {}) {
  if (!slot || !slot.own || !msg) return { state: "skip" };
  const sid = slot.swipeId;
  if (Array.isArray(msg.swipes) && msg.swipes.length > 0 && sid >= msg.swipes.length) return { state: "pending" };
  const meta = slot.meta || {};
  let via;
  let recorded;
  let hashOf;
  let pick;
  let staleNote = null;
  if (typeof meta.raw_hash === "string" && meta.raw_hash) {
    via = "raw_hash";
    recorded = meta.raw_hash;
    hashOf = rawBodyHash;
    pick = (m) => m.raw_hash;
  } else if (typeof meta.body_hash === "string" && meta.body_hash) {
    via = "body_hash";
    if (typeof bodyOfV6 !== "function") return { state: "no_hash", via };
    recorded = meta.body_hash;
    hashOf = (t) => hashText(bodyOfV6(t, slot.idx));
    pick = (m) => m.body_hash;
    // P1 口径的哈希经状态正则清洗,正则设置改过也会失配(A1 R4)
    staleNote = "可能因状态正则设置变化";
  } else {
    return { state: "no_hash" };
  }
  let h;
  try {
    h = hashOf(String(msg.mes ?? ""));
  } catch (_e) {
    return { state: "no_hash", via };
  }
  if (h === recorded) return { state: "ok", via };
  const hits = otherSlotsMatching(msg, sid, h, pick);
  if (hits.length > 1) return { state: "misaligned", ambiguous: true, via };
  if (hits.length === 1) {
    const k = hits[0];
    const safeHash = (t) => {
      try {
        return hashOf(t);
      } catch (_e) {
        return null;
      }
    };
    const bodyHashK = safeHash(slotBody(msg, k));
    const mutual = bodyHashK === recorded;
    // 对方格被选中是因为它的变量记下的正是当前正文;它自己的正文也等于当前正文,就是已对齐
    const otherAligned = !mutual && bodyHashK === h;
    let orphan = false;
    if (!mutual && !otherAligned) {
      const n = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes.length : 1;
      orphan = true;
      for (let j = 0; j < n; j++) {
        if (safeHash(slotBody(msg, j)) === recorded) {
          orphan = false;
          break;
        }
      }
    }
    const out = { state: "misaligned", realignTo: k, mutual, orphan, via };
    if (otherAligned) out.note = "同楼另一格正文相同且已对齐,未自动交换";
    return out;
  }
  return staleNote ? { state: "stale_body", via, note: staleNote } : { state: "stale_body", via };
}

// ------------------------------------------------------------------ 最新状态楼与楼的角色(D7 三 4)

export function latestStatusFloor(chat, opts = {}) {
  const r = L.latestStatusFloor(chat, clsOpts(opts.bodyOf));
  return Number.isInteger(r) ? r : -1;
}

// ctx:{latestStatusIdx, latestAiIdx, targets:Set|number[], own, bodyOf};没给的现算
export function statusRoleOf(chat, idx, ctx = {}) {
  const latestStatusIdx = Number.isInteger(ctx.latestStatusIdx) ? ctx.latestStatusIdx : latestStatusFloor(chat, ctx);
  if (idx === latestStatusIdx) return "latest_status";
  const own = typeof ctx.own === "boolean" ? ctx.own : !!readSlot(chat, idx, ctx)?.own;
  const latestAi = Number.isInteger(ctx.latestAiIdx) ? ctx.latestAiIdx : latestAiFloor(chat);
  if (idx === latestAi && !own) return "latest_ai_pending";
  const t = ctx.targets;
  const isTarget = t instanceof Set ? t.has(idx) : Array.isArray(t) ? t.includes(idx) : false;
  if (isTarget) return "target";
  return own ? "own" : "inherited";
}

// ------------------------------------------------------------------ 角色与世界读数

const PRESENCE_META = () => getFieldMeta("女性角色", null, "在场追踪", "状态");
const ATMO_META = () => getFieldMeta("世界", null, "氛围标签");

function presenceOf(entry) {
  const raw = entry?.在场追踪?.状态;
  if (raw === undefined || raw === null || raw === "") return { state: "", raw: "", ok: false };
  const r = normalizeEnum(PRESENCE_META(), raw);
  return { state: r.ok ? r.value : String(raw), raw: String(raw), ok: !!r.ok };
}

function eachChar(view, fn) {
  if (!isPlainObject(view)) return;
  for (const group of CHAR_GROUPS) {
    const g = view[group];
    if (!isPlainObject(g)) continue;
    for (const [name, entry] of Object.entries(g)) {
      if (name.startsWith("_") || !isPlainObject(entry)) continue;
      fn(name, group, entry);
    }
  }
}

// 在场角色:[{name, group, state, raw, ok}]
export function presentChars(view) {
  const out = [];
  eachChar(toStatusView(view), (name, group, entry) => {
    const p = presenceOf(entry);
    if (p.ok && p.state === "在场") out.push({ name, group, ...p });
  });
  return out;
}

// 已退场角色(已死亡、永久退场)
export function retiredChars(view) {
  const out = [];
  eachChar(toStatusView(view), (name, group, entry) => {
    const p = presenceOf(entry);
    if (p.ok && RETIRED_STATES.includes(p.state)) out.push({ name, group, ...p });
  });
  return out;
}

function atmoOf(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const r = normalizeEnum(ATMO_META(), raw);
  return { value: r.ok ? r.value : String(raw), raw: String(raw), ok: !!r.ok };
}

// 时间轴解析结果的读法:真模块给出 place、weather 时直接取;给出分段数组时按 D3 三 4、5 取
// "在场"段的前一段为地点、紧跟在场段的末段为天气
// derive.parseTimeline 的 Timeline {raw, segs, gregorian, date, clock, time, place, weather, present, presentIdx}:
// 地点与天气已由它按"在场段前一段、末段"取好(没有时为 null)
function timelineFacts(tl) {
  const out = { place: "", weather: "" };
  if (!tl || typeof tl !== "object") return out;
  if (typeof tl.place === "string") out.place = tl.place;
  if (typeof tl.weather === "string") out.weather = tl.weather;
  return out;
}

function safeTimeline(msg) {
  try {
    return timelineFacts(L.parseTimeline(String(msg?.mes ?? "")));
  } catch (_e) {
    return { place: "", weather: "" };
  }
}

function moduleSummary(view, activeModules) {
  const act = Array.isArray(activeModules) ? activeModules : [];
  const out = {};
  for (const name of MODULE_ROOTS) {
    const rows = isPlainObject(view?.[name]) ? view[name] : null;
    const count = rows ? Object.keys(rows).length : 0;
    out[name] = { count, active: act.includes(name), hasData: count > 0 };
  }
  return out;
}

function briefOut(brief) {
  if (!isPlainObject(brief)) return null;
  return {
    text: String(brief.text ?? ""),
    truncated: brief.truncated === true,
    src: brief.src ?? null,
    from: brief.from ?? null,
    to: brief.to ?? null,
    range: Array.isArray(brief.range) ? brief.range : null,
    round: numOrNull(brief.round),
  };
}

// ------------------------------------------------------------------ 楼的视图模型(D7 五 4)

// settings:{pipeline, role, roleCtx, bodyOf, bodyOfV6, activeModules, light, slot}
export function buildFloorVM(chat, idx, settings = {}) {
  const slot = settings.slot || readSlot(chat, idx, settings);
  if (!slot) return null;
  const msg = slot.msg;
  let src = null;
  let srcIdx = null;
  if (slot.own) {
    src = slot.data;
    srcIdx = idx;
  } else {
    const b = L.findLineageBase(chat, idx, clsOpts(settings.bodyOf));
    if (b && Number.isInteger(b.idx) && b.idx >= 0) {
      src = b.data;
      srcIdx = b.idx;
    }
  }
  const meta = slot.meta;
  const srcMeta = isPlainObject(src?.[META_ROOT]) ? src[META_ROOT] : null;
  const view = isPlainObject(src) ? toStatusView(src) : {};
  const world = isPlainObject(view.世界) ? view.世界 : {};
  const role =
    settings.role || statusRoleOf(chat, idx, { ...(settings.roleCtx || {}), bodyOf: settings.bodyOf, own: slot.own });
  const pipeline = settings.pipeline === "v7" ? "v7" : "v6";
  const tl = safeTimeline(msg);
  return {
    idx,
    round: numOrNull((meta || srcMeta)?.round),
    own: slot.own,
    role,
    legacy: slot.legacy,
    v6Written: slot.v6Written,
    inheritedFrom: slot.own ? null : srcIdx ?? -1,
    time: textOf(world.时间),
    place: textOf(world.当前地点),
    weather: textOf(world.天气),
    atmo: atmoOf(world.氛围标签),
    timelinePlace: tl.place,
    timelineWeather: tl.weather,
    presentChars: presentChars(view),
    retiredChars: retiredChars(view),
    changesCount: slot.own && isPlainObject(meta?.changes_src) ? Object.keys(meta.changes_src).length : null,
    locksCount: slot.own && isPlainObject(meta?.locks) ? Object.keys(meta.locks).length : 0,
    light: settings.light ?? null,
    brief: briefOut(slot.brief),
    check: slot.own ? selfCheck(msg, slot, { bodyOfV6: settings.bodyOfV6 }) : { state: "skip" },
    editable: pipeline === "v7" && role === "latest_status",
    modules: moduleSummary(view, settings.activeModules),
    sizeBytes: slot.own ? sizeOf(slot.data) : 0,
    metaBytes: slot.own ? metaSizeOf(meta) : { total: 0, overlay: 0, oplog: 0 },
    pipeline,
    origin: isPlainObject(meta?.origin) ? meta.origin : null,
    pendingDelete: Array.isArray(meta?.pending_delete) ? meta.pending_delete : [],
    // 以下是页面渲染要直接用的原始读数(设计清单之外的补充字段,只读,不得就地修改)
    swipeId: slot.swipeId,
    swipesLen: Array.isArray(msg.swipes) ? msg.swipes.length : 0,
    hidden: msg.is_system === true,
    data: src,
    view,
    meta,
    dataFrom: srcIdx,
    seed: slot.seed,
    floorFp: L.floorFingerprint(chat, idx, slot.swipeId, clsOpts(settings.bodyOf, idx)),
    slot,
  };
}

// ------------------------------------------------------------------ 时间线(D7 五 5)

// 楼指纹 → 楼号:floor_uid 取第一次出现的楼(克隆只会出现在其后),send_date 覆盖每一格
function fingerprintIndex(chat) {
  const map = new Map();
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    if (!m || isUserMsg(m)) continue;
    for (const e of eachEntry(m.variables)) {
      const uid = e.grudge_data?.[META_ROOT]?.floor_uid;
      if (typeof uid === "string" && uid && !map.has(uid)) map.set(uid, i);
    }
    const dates = [m.send_date];
    if (Array.isArray(m.swipe_info)) for (const info of m.swipe_info) dates.push(info?.send_date);
    for (const d of dates) {
      if (d === undefined || d === null || d === "") continue;
      const k = `sd:${d}`;
      if (!map.has(k)) map.set(k, i);
    }
  }
  return map;
}

// buildTimeline(chat, {from, limit, bodyOf}) → [{idx, round, time, place, brief, briefFrom, briefTo, src, hidden, own, …}]
// 读数据不读界面:被总结隐藏、不在截断窗口里的旧楼也能列出;brief 只取有效概览
export function buildTimeline(chat, { from = 0, limit = Infinity, bodyOf } = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const out = [];
  const fpIdx = fingerprintIndex(list);
  const start = Math.max(0, Number.isInteger(from) ? from : 0);
  for (let i = start; i < list.length && out.length < limit; i++) {
    const m = list[i];
    if (!isMountable(m)) continue;
    const slot = readSlot(list, i, { bodyOf, lineage: false });
    if (!slot) continue;
    const view = slot.own ? toStatusView(slot.data) : {};
    const world = isPlainObject(view.世界) ? view.世界 : {};
    const b = briefOut(slot.brief);
    out.push({
      idx: i,
      round: numOrNull(slot.meta?.round),
      time: slot.own ? textOf(world.时间) : "",
      place: slot.own ? textOf(world.当前地点) : "",
      brief: b ? b.text : null,
      briefTruncated: b ? b.truncated : false,
      briefFrom: b && b.from != null && fpIdx.has(b.from) ? fpIdx.get(b.from) : null,
      briefTo: b ? i : null,
      briefRange: b ? b.range : null,
      src: b ? b.src : null,
      hidden: m.is_system === true,
      own: slot.own,
    });
  }
  return out;
}

// ------------------------------------------------------------------ 路径取值与来源

// 按路径键在业务视图上取值;#t: 项标记按项引用(或 token)找列表项
function valueAtKey(view, segs, item) {
  if (!item) return getAt(view, segs);
  const listSegs = segs.slice(0, item.atSeg + 1);
  const lst = getAt(view, listSegs);
  if (!lst.found || !Array.isArray(lst.value)) return { found: false, value: undefined };
  const refs = itemRefs(lst.value);
  const hit = refs.find((r) => r.ref === item.id) || refs.find((r) => r.token === item.id);
  if (!hit) return { found: false, value: undefined };
  const rest = segs.slice(item.atSeg + 1);
  const v = lst.value[hit.index];
  if (!rest.length) return { found: true, value: v };
  return getAt(v, rest);
}

// 该楼某路径由谁造成:精确键;没有时取以它为前缀的叶子(对象字段、条目);都没有为"未知"
function srcFor(meta, key) {
  const cs = isPlainObject(meta?.changes_src) ? meta.changes_src : null;
  if (!cs) return "未知";
  const name = (c) => (Object.hasOwn(SRC_NAMES, c) ? SRC_NAMES[c] : String(c));
  if (Object.hasOwn(cs, key)) return name(cs[key]);
  const base = String(key).replace(/#t:[^.#]*$/, "");
  if (base !== key && Object.hasOwn(cs, base)) return name(cs[base]);
  const found = new Set();
  for (const [k, c] of Object.entries(cs)) {
    if (k.startsWith(`${key}.`) || k.startsWith(`${key}#`)) found.add(name(c));
  }
  return found.size ? [...found].join("、") : "未知";
}

// ------------------------------------------------------------------ 字段历史(D7 五 6)

// fieldHistory(chat, pathKey, {upto, bodyOf, registry}) → [{idx, round, time, value, missing, ts, changed, src, untilIdx}]
// 逐楼读当前格自有快照(含 v6 楼与旧楼),相邻相同的值合并为一条(untilIdx 为该值持续到的楼)。
// 值一律按剥掉时效戳后的写法比较与显示:v6 楼的戳写在值里、v7 楼的戳在 $meta.ts,不剥就合并不了;
// ts 取 $meta.ts,没有时取 v6 值尾部的戳
export function fieldHistory(chat, pathKey, { upto, bodyOf, registry = null } = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const { segs, item } = decodePathKey(pathKey);
  const end = Number.isInteger(upto) ? Math.min(upto, list.length - 1) : list.length - 1;
  const out = [];
  let prevKey;
  for (let i = 0; i <= end; i++) {
    const m = list[i];
    if (!m || isUserMsg(m)) continue;
    const slot = readSlot(list, i, { bodyOf, lineage: false });
    if (!slot || !slot.own) continue;
    const rawView = toStatusView(slot.data);
    const view = stripStampTails(rawView, registry);
    const v = valueAtKey(view, segs, item);
    const key = v.found ? stableJson(v.value) : "\u0000missing";
    if (key === prevKey) {
      out[out.length - 1].untilIdx = i;
      continue;
    }
    const world = isPlainObject(view.世界) ? view.世界 : {};
    const tsEntry = isPlainObject(slot.meta?.ts) ? slot.meta.ts[pathKey] : null;
    const ts = isPlainObject(tsEntry) ? tsEntry.t ?? null : item ? null : tailStampAt(rawView, segs);
    out.push({
      idx: i,
      round: numOrNull(slot.meta?.round),
      time: textOf(world.时间),
      value: v.found ? v.value : null,
      missing: !v.found,
      ts,
      changed: prevKey !== undefined,
      src: srcFor(slot.meta, pathKey),
      untilIdx: i,
    });
    prevKey = key;
  }
  return out;
}

// ------------------------------------------------------------------ 叶子级差分(D7 五 7)

function leafDiff(out, segs, a, b, item) {
  const key = () => encodePathKey(segs, item);
  const aHas = a !== undefined;
  const bHas = b !== undefined;
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...Object.keys(a)];
    for (const k of Object.keys(b)) if (!Object.hasOwn(a, k)) keys.push(k);
    if (!keys.length) return;
    for (const k of keys) leafDiff(out, [...segs, k], Object.hasOwn(a, k) ? a[k] : undefined, Object.hasOwn(b, k) ? b[k] : undefined, item);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    listDiff(out, segs, a, b, item);
    return;
  }
  // 一侧缺失:展开存在的那一侧,逐叶子记新增或删除
  if (!aHas && bHas) {
    expandSide(out, segs, b, "add", item);
    return;
  }
  if (aHas && !bHas) {
    expandSide(out, segs, a, "del", item);
    return;
  }
  if (stableJson(a) !== stableJson(b)) out.push({ k: key(), kind: "mod", before: a, after: b });
}

function expandSide(out, segs, v, kind, item) {
  const put = (s, val, it) => out.push({ k: encodePathKey(s, it), kind, before: kind === "del" ? val : undefined, after: kind === "add" ? val : undefined });
  if (isPlainObject(v) && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v)) expandSide(out, [...segs, k], x, kind, item);
    return;
  }
  if (Array.isArray(v) && v.length && !item) {
    for (const r of itemRefs(v)) put(segs, v[r.index], { atSeg: segs.length - 1, kind: "t", id: r.ref });
    return;
  }
  // 空容器(如只建了根的 _user:{})没有可显示的内容,不记新增或删除
  if (!item && (isPlainObject(v) || Array.isArray(v))) return;
  put(segs, v, item);
}

// 列表按项引用对齐:两边都有的项不动;只在一边的记新增或删除(改过的项表现为删一加一)
function listDiff(out, segs, a, b, item) {
  if (item) {
    // 已在项标记之内的嵌套列表:整值比较
    if (stableJson(a) !== stableJson(b)) out.push({ k: encodePathKey(segs, item), kind: "mod", before: a, after: b });
    return;
  }
  const ra = itemRefs(a);
  const rb = itemRefs(b);
  const inB = new Set(rb.map((r) => r.ref));
  const inA = new Set(ra.map((r) => r.ref));
  const mark = (ref) => ({ atSeg: segs.length - 1, kind: "t", id: ref });
  for (const r of ra) if (!inB.has(r.ref)) out.push({ k: encodePathKey(segs, mark(r.ref)), kind: "del", before: a[r.index], after: undefined });
  for (const r of rb) if (!inA.has(r.ref)) out.push({ k: encodePathKey(segs, mark(r.ref)), kind: "add", before: undefined, after: b[r.index] });
}

// diffViews(a, b, {ignoreStamps, registry}) → [{k, kind:"add"|"mod"|"del", before, after}];两边先去掉系统根。
// ignoreStamps 缺省为真:时效字段尾部的戳两边都剥掉再比(v6 楼写在值里、v7 楼在 $meta.ts,口径不同)
export function diffViews(a, b, { ignoreStamps = true, registry = null } = {}) {
  const out = [];
  let va = isPlainObject(a) ? toStatusView(a) : {};
  let vb = isPlainObject(b) ? toStatusView(b) : {};
  if (ignoreStamps) {
    va = stripStampTails(va, registry);
    vb = stripStampTails(vb, registry);
  }
  leafDiff(out, [], va, vb, null);
  return out;
}

// ------------------------------------------------------------------ 本楼变更(D7 五 8)

function dropGroupOf(d) {
  if (d?.policy === true) return "policy";
  if (d?.code === "locked") return "locked";
  if (PARSE_CODES.has(d?.code)) return "parse";
  return "other";
}

function emptyGroups() {
  const g = {};
  for (const x of DROP_GROUPS) g[x.id] = [];
  return g;
}

// changesForFloor(chat, idx, {bodyOf, registry}) → {changes, dropped:{locked, parse, other, policy}, evictedThisRound,
// overlayConflicts, pendingDelete, v6Written, legacy, own, baseIdx, deriveNotes}
// changes 两边都按剥掉时效戳的写法比(diffViews 缺省口径)
export function changesForFloor(chat, idx, { bodyOf, registry = null } = {}) {
  const slot = readSlot(chat, idx, { bodyOf });
  const res = {
    changes: [],
    dropped: emptyGroups(),
    evictedThisRound: [],
    overlayConflicts: [],
    pendingDelete: [],
    v6Written: false,
    legacy: false,
    own: false,
    baseIdx: null,
    deriveNotes: [],
  };
  if (!slot) return res;
  if (!slot.own) return { ...res, baseIdx: slot.inheritedFrom };
  const meta = slot.meta || {};
  const base = L.findLineageBase(chat, idx, clsOpts(bodyOf));
  res.own = true;
  res.baseIdx = base && Number.isInteger(base.idx) ? base.idx : -1;
  res.v6Written = slot.v6Written;
  res.legacy = slot.legacy;
  res.changes = diffViews(base?.data ?? {}, slot.data, { registry }).map((c) => ({ ...c, src: srcFor(meta, c.k) }));
  for (const d of Array.isArray(meta.dropped) ? meta.dropped : []) {
    if (!d || typeof d !== "object") continue;
    const entry = { ...d, label: dropLabel(d.code) };
    res.dropped[dropGroupOf(d)].push(entry);
    if (d.code === "overlay_conflict") res.overlayConflicts.push(entry);
  }
  const round = numOrNull(meta.round);
  if (isPlainObject(meta.evicted)) {
    for (const [module, list] of Object.entries(meta.evicted)) {
      for (const e of Array.isArray(list) ? list : []) {
        if (isPlainObject(e) && round !== null && numOrNull(e.round) === round) res.evictedThisRound.push({ module, ...e });
      }
    }
  }
  res.pendingDelete = Array.isArray(meta.pending_delete) ? meta.pending_delete : [];
  res.deriveNotes = Array.isArray(meta.derive_notes) ? meta.derive_notes : [];
  return res;
}

// ------------------------------------------------------------------ 近期目标注入重算(规格一(五)8)

// goalInjectionStatus(chat, idx, {pipeline, activeModules, moduleActive, bodyOf, registry}) → {<行键>: {injected, reason, recomputed:true}}
// 与主模型宏同一口径,而且就是同一个函数:对该 AI 楼的血统底座调用 status_project.projectMain
// (audience main),输入按续写口径取该楼之前的那条用户楼及其前面、底座之后的未隐藏用户楼;
// 用户事后编辑过这些用户楼时按当前文本算,所以带 recomputed 标记。只统计对象行(与主模型取行一致)。
// 调用约定:调用方必须传本卡管线与启用模块(pipeline 为 "v7" 且 activeModules 含 近期目标 才算启用),
// 或直接传 moduleActive 布尔值;什么都不传按未启用处理。主模型那边的闸门出错即不注入,这里的缺省
// 同样偏向"未注入",漏传参数时面板不会把实际没注入的行标成已注入
export function goalInjectionStatus(chat, idx, { pipeline = null, activeModules = null, moduleActive, bodyOf, registry = null } = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const base = L.findLineageBase(list, idx, clsOpts(bodyOf));
  const src = isPlainObject(base?.data?.[GOAL_ROOT]) ? base.data[GOAL_ROOT] : null;
  const out = {};
  if (!src) return out;
  const keys = Object.keys(src).filter((k) => !k.startsWith("_") && isPlainObject(src[k]));
  if (!keys.length) return out;
  const markAll = (reason) => {
    for (const k of keys) out[k] = { injected: false, reason, recomputed: true };
    return out;
  };
  let active = false;
  if (typeof moduleActive === "boolean") active = moduleActive;
  else if (pipeline === "v7") active = Array.isArray(activeModules) && activeModules.includes(GOAL_ROOT);
  if (!active) return markAll(pipeline === "v6" && typeof moduleActive !== "boolean" ? "本卡为 v6" : "模块未启用");
  let proj;
  try {
    proj = projectMain(base.data, {
      audience: "main",
      pipeline: "v7",
      activeModules: [GOAL_ROOT],
      registry,
      chat: list.slice(0, Math.max(0, idx + 1)),
      gateCtx: { type: "continue" },
      baseIdx: Number.isInteger(base.idx) ? base.idx : -1,
      renderStamps: typeof L.renderStamps === "function" ? L.renderStamps : undefined,
    });
  } catch (_e) {
    // 与主模型闸门一样 fail-closed
    return markAll("闸门出错");
  }
  if (!proj || (Array.isArray(proj.failed) && proj.failed.includes(GOAL_ROOT))) return markAll("闸门出错");
  const injected = new Set(Array.isArray(proj.modules?.[GOAL_ROOT]?.keys) ? proj.modules[GOAL_ROOT].keys : []);
  const reasons = isPlainObject(proj.gate?.reasons) ? proj.gate.reasons : {};
  for (const k of keys) {
    out[k] = injected.has(k)
      ? { injected: true, reason: null, recomputed: true }
      : { injected: false, reason: reasons[k] ?? "未命中", recomputed: true };
  }
  return out;
}

// ------------------------------------------------------------------ 体积与用量(D7 五 10、11)

// 业务字节数:不含 $meta 的紧凑 JSON
export function sizeOf(data) {
  if (!isPlainObject(data)) return 0;
  return jsonBytes(toStatusView(data));
}

export function metaSizeOf(meta) {
  if (!isPlainObject(meta)) return { total: 0, overlay: 0, oplog: 0 };
  return { total: jsonBytes(meta), overlay: jsonBytes(meta.overlay), oplog: jsonBytes(meta.oplog) };
}

// 聊天总体积估算:各楼全部格变量的紧凑 JSON 字节数 + 各楼正文字节数
export function chatSizeEstimate(chat) {
  const list = Array.isArray(chat) ? chat : [];
  let vars = 0;
  let text = 0;
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    for (const e of eachEntry(m.variables)) vars += jsonBytes(e);
    text += utf8Len(m.mes ?? "");
  }
  return { total: vars + text, vars, text, floors: list.length, estimated: true };
}

function median(nums) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// usageTable(chat, {limit:20, bodyOf}) → {rows:[{idx, prompt, hit, miss, reasoning, completion, finish_reason, cacheRate}],
// sum, finishDist, medianCacheRate};取各楼自有快照 $meta.usage 与 finish_reason,按楼号升序
export function usageTable(chat, { limit = 20, bodyOf } = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const rows = [];
  for (let i = list.length - 1; i >= 0 && rows.length < limit; i--) {
    const m = list[i];
    if (!m || isUserMsg(m)) continue;
    const slot = readSlot(list, i, { bodyOf, lineage: false });
    if (!slot?.own || !isPlainObject(slot.meta)) continue;
    const u = isPlainObject(slot.meta.usage) ? slot.meta.usage : null;
    if (!u && slot.meta.finish_reason == null) continue;
    const prompt = numOrNull(u?.prompt_tokens);
    const hit = numOrNull(u?.prompt_cache_hit_tokens);
    rows.push({
      idx: i,
      prompt,
      hit,
      miss: numOrNull(u?.prompt_cache_miss_tokens),
      reasoning: numOrNull(u?.reasoning_tokens),
      completion: numOrNull(u?.completion_tokens),
      finish_reason: slot.meta.finish_reason ?? null,
      cacheRate: prompt && hit !== null ? hit / prompt : null,
    });
  }
  rows.reverse();
  const sum = { prompt: 0, hit: 0, miss: 0, reasoning: 0, completion: 0 };
  const finishDist = {};
  for (const r of rows) {
    for (const k of Object.keys(sum)) sum[k] += r[k] ?? 0;
    const fr = r.finish_reason ?? "未知";
    finishDist[fr] = (finishDist[fr] || 0) + 1;
  }
  return { rows, sum, finishDist, medianCacheRate: median(rows.map((r) => r.cacheRate)) };
}

// ------------------------------------------------------------------ 锁、头像色

// locksOf(meta, {round}) → [{k, scope, until_round, at_round, at, remaining}](按键排序);remaining 为离到期还差几轮
export function locksOf(meta, { round } = {}) {
  const locks = isPlainObject(meta?.locks) ? meta.locks : isPlainObject(meta?.[META_ROOT]?.locks) ? meta[META_ROOT].locks : null;
  if (!locks) return [];
  const R = numOrNull(round ?? meta?.round ?? meta?.[META_ROOT]?.round);
  return Object.keys(locks)
    .sort()
    .map((k) => {
      const l = isPlainObject(locks[k]) ? locks[k] : {};
      const until = numOrNull(l.until_round);
      return {
        k,
        scope: l.scope ?? "field",
        until_round: until,
        at_round: numOrNull(l.at_round),
        at: l.at ?? null,
        remaining: until !== null && R !== null ? until - R : null,
      };
    });
}

// 首字头像色:hashText(name) 对该组色板取模,返回 "r,g,b"
export function avatarColor(name, group) {
  const g = String(group ?? "");
  const pal = g === "男性角色" || g === "男" ? AVATAR_PALETTE.男 : AVATAR_PALETTE.女;
  const h = hashText(String(name ?? ""));
  const n = parseInt(h.slice(-8), 16) || 0;
  return pal[n % pal.length];
}

// ------------------------------------------------------------------ 失败记录与状态灯(D7 六 3、八)

// 时刻统一换成毫秒:数字、纯数字串、ISO 串都认;认不出为 null。失败记录的 ts 格式设计没有规定,
// runner 按别处惯例写 ISO 串时也要能比先后、能显示
export function toMs(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : null;
  }
  const str = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(str)) return Number(str);
  const t = Date.parse(str);
  return Number.isFinite(t) ? t : null;
}

// 一楼的全部楼指纹:当前格指纹、各格的 floor_uid 与种子 uid、各格的 "sd:" + send_date。
// 失败记录、倒计时取消记录按其中任一匹配认楼(楼号会因删中间楼而变,指纹不会)。
// opts.bodyOf 同 readSlot:每次对账都会走到这里,口径不同会把同一格的判定缓存顶掉
export function floorFingerprintSet(chat, idx, opts = {}) {
  const msg = chat?.[idx];
  const fps = new Set();
  if (!msg || typeof msg !== "object") return fps;
  const fp = L.floorFingerprint(chat, idx, currentSwipeId(msg), clsOpts(opts.bodyOf, idx));
  if (fp) fps.add(fp);
  const dates = [msg.send_date];
  if (Array.isArray(msg.swipe_info)) for (const info of msg.swipe_info) dates.push(info?.send_date);
  for (const d of dates) if (d !== undefined && d !== null && d !== "") fps.add(`sd:${d}`);
  for (const e of eachEntry(msg.variables)) {
    const uid = e.grudge_data?.[META_ROOT]?.floor_uid;
    if (typeof uid === "string" && uid) fps.add(uid);
    if (isPlainObject(e.grudge_seed) && typeof e.grudge_seed.floor_uid === "string") fps.add(e.grudge_seed.floor_uid);
  }
  return fps;
}

// 失败记录按楼指纹(floor_uid 或 "sd:" + send_date,任一格)挂到失败的那一楼;取最新的一条。opts 同 floorFingerprintSet
export function failureForFloor(chat, idx, failures, opts = {}) {
  const msg = chat?.[idx];
  if (!msg || !Array.isArray(failures) || !failures.length) return null;
  const fps = floorFingerprintSet(chat, idx, opts);
  let best = null;
  for (const f of failures) {
    if (!f || !fps.has(f.floorFp)) continue;
    if (!best || (toMs(f.ts) ?? 0) > (toMs(best.ts) ?? 0)) best = f;
  }
  return best;
}

// 倒计时的"已取消"记录是否属于这一楼(status_countdown 的 lastCancel:{msgId, floorFp, chatId, msgRef, reason,
// byUser, silent, at})。用户"跳过本轮"另有记录、静默取消不显示;floor_missing 时那一楼已经不在,整条忽略;
// swipe_gone 按消息对象认楼;其余有楼指纹时按指纹认楼,不按楼号(楼号会被别的聊天或后来占到这个号的楼沿用)。
// opts 同 floorFingerprintSet
export function cancelledForFloor(lastCancel, chat, idx, chatId = null, opts = {}) {
  const lc = lastCancel;
  if (!lc || typeof lc !== "object" || lc.byUser || lc.silent) return null;
  if (lc.reason === "floor_missing") return null;
  const knownChat = lc.chatId !== undefined && lc.chatId !== null && chatId !== null;
  if (knownChat && lc.chatId !== chatId) return null;
  // 原格被删(swipe_gone):那一格的 send_date 已不在本楼的指纹里,按取消记录里的消息对象认楼
  if (lc.reason === "swipe_gone") {
    let ref = lc.msgRef;
    if (ref && typeof ref.deref === "function") {
      try {
        ref = ref.deref();
      } catch (_e) {
        ref = null;
      }
    }
    if (ref && typeof ref === "object") return Array.isArray(chat) && chat[idx] === ref ? lc : null;
  }
  const fp = typeof lc.floorFp === "string" ? lc.floorFp : "";
  if (fp && !fp.startsWith("msg:")) {
    if (floorFingerprintSet(chat, idx, opts).has(fp)) return lc;
    // 原格被删又没有消息对象引用:确知同一聊天时退回按楼号
    return lc.reason === "swipe_gone" && knownChat && lc.msgId === idx ? lc : null;
  }
  return lc.msgId === idx ? lc : null;
}

// 忙碌信息里的一条(running 或 queued 的条目)此刻对应的楼号:有 msgRef(对象或 WeakRef)时按消息
// 对象在 chat 里重新定位(删中间楼后楼号会变,条目执行时也是按 msgRef 改到新楼号,D0 三 甲 7),
// 找不到为 -1;没有 msgRef 时用 msgId
export function busyFloorIndex(entry, chat) {
  if (!entry || typeof entry !== "object") return -1;
  let ref = entry.msgRef;
  if (ref && typeof ref.deref === "function") {
    try {
      ref = ref.deref();
    } catch (_e) {
      ref = null;
    }
  }
  if (ref && typeof ref === "object") return Array.isArray(chat) ? chat.indexOf(ref) : -1;
  return Number.isInteger(entry.msgId) && entry.msgId >= 0 ? entry.msgId : -1;
}

// computeLight(input) → {state, label, tags:[…], detail};输入全部由宿主算好传入(纯函数)
// 优先级:生成中 > 同步中 > 排队 > 倒计时 > 失败 > 未保存 > 错位 > 已过时 > 已更新 > 跳过本轮 > 已取消 > 无快照 > 正常
export function computeLight({
  own = false,
  legacy = false,
  v6Written = false,
  role = "own",
  check = null,
  generating = false,
  syncing = false,
  queued = false,
  countdown = null,
  failure = null,
  lastWriteAt = null,
  unsaved = false,
  updatedAt = null,
  skippedAt = null,
  cancelled = null,
  now = Date.now(),
} = {}) {
  const tags = [];
  if (legacy) tags.push("旧快照");
  if (v6Written) tags.push("v6 写入");
  const make = (state, detail = null) => ({ state, label: LIGHT_LABELS[state], tags, detail });
  if (generating) return make("generating");
  if (syncing) return make("syncing");
  if (queued) return make("queued");
  if (countdown && countdown.active) return make("countdown", countdown.paused ? "已暂停" : null);
  if (failure) {
    const fts = toMs(failure.ts);
    const wts = toMs(lastWriteAt);
    if (wts === null || (fts !== null && fts > wts)) return make("failed", failure.reason ?? failure.code ?? null);
  }
  if (unsaved && role === "latest_status") return make("unsaved", "点按重试保存");
  if (check?.state === "misaligned") return make("misaligned", check.ambiguous ? "有歧义,未自动对齐" : check.note ?? null);
  if (check?.state === "stale_body") return make("stale", check.note ?? null);
  if (updatedAt !== null && now - updatedAt < UPDATED_GLOW_MS) return make("updated");
  // "跳过本轮""已取消"一直显示到下一次写入为止(续写后被跳过的楼本身有快照,也要亮)
  const wts = toMs(lastWriteAt);
  const afterWrite = (t) => t !== null && (wts === null || t > wts);
  if (afterWrite(toMs(skippedAt))) return make("skipped");
  if (cancelled && afterWrite(toMs(cancelled.at) ?? now)) return make("cancelled", cancelled.reason ?? null);
  if (!own) return make("none");
  return make("ok");
}
