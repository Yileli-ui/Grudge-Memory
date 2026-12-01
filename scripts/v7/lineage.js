// v7 格归属判定与血统底座(设计 D5 三、D5 八)。直接读酒馆的 chat 数组(不深拷贝,方案三(六)):
// 格(slot)= chat[i].variables[k];写入者每次都换新对象,所以判定结果按 grudge_data 对象身份缓存。
// 三种判定:none(没有业务数据)、own(自有快照)、clone(提示词模板把前一条消息的整份变量克隆进来的)。
// v7 可信元数据 = 自有快照并且 $meta 带 floor_uid;只有它的锁、覆盖层、rows、时效表会被继承或重放。
// 纯函数层:不碰 window、DOM、SillyTavern;本文件没有顶层副作用。
import { hashText, normalizeFloorBody, toStatusView } from "../utils.js";
import { META_ROOT, isPlainObject, stableJson } from "../status_roots.js";

// 克隆查重回看的楼数(D5 八 3 (2))
export const UID_LOOKBACK = 200;

const NONE = Object.freeze({ kind: "none", uid: null, legacy: false, trustedV7: false, v6Written: false, via: null });
const OWN_LEGACY_BODY = Object.freeze({
  kind: "own", uid: null, legacy: true, trustedV7: false, v6Written: false, via: "body_hash",
});
const OWN_LEGACY_LINEAGE = Object.freeze({
  kind: "own", uid: null, legacy: true, trustedV7: false, v6Written: false, via: "lineage",
});
const CLONE_LINEAGE = Object.freeze({
  kind: "clone", uid: null, legacy: false, trustedV7: false, v6Written: false, via: "lineage",
});

// ------------------------------------------------------------------ 读格

export function currentSwipeId(message) {
  const n = Number(message?.swipe_id);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function isUserFloor(m) {
  return !!m && typeof m === "object" && m.is_user === true;
}

// 该格的变量对象(不拷贝)。变量为数组形态按下标取;对象形态按下标键取(与酒馆助手的兼容规则一致)
export function varsAt(message, swipeId) {
  const vars = message?.variables;
  if (!vars || typeof vars !== "object") return null;
  const k = Number.isInteger(swipeId) ? swipeId : currentSwipeId(message);
  const v = Array.isArray(vars) ? vars[k] : Object.hasOwn(vars, String(k)) ? vars[String(k)] : undefined;
  return isPlainObject(v) ? v : null;
}

// 该楼全部格的变量对象
function allSlots(message) {
  const vars = message?.variables;
  if (!vars || typeof vars !== "object") return [];
  return (Array.isArray(vars) ? vars : Object.values(vars)).filter(isPlainObject);
}

// 该格正文:当前格读 mes(续写后 swipes 可能滞后),其余格读 swipes[k]
export function slotBody(message, swipeId) {
  if (!message) return "";
  const k = Number.isInteger(swipeId) ? swipeId : currentSwipeId(message);
  if (k !== currentSwipeId(message) && Array.isArray(message.swipes)) return String(message.swipes[k] ?? "");
  return String(message.mes ?? "");
}

// 该格的 send_date:swipe_info[k].send_date,当前格缺失时退回消息本身的 send_date
export function slotSendDate(message, swipeId) {
  if (!message) return "";
  const k = Number.isInteger(swipeId) ? swipeId : currentSwipeId(message);
  const info = Array.isArray(message.swipe_info) ? message.swipe_info[k] : null;
  if (info && info.send_date != null) return String(info.send_date);
  if (k === currentSwipeId(message) && message.send_date != null) return String(message.send_date);
  return "";
}

// 业务视图(去掉系统根)至少一个键才算有业务数据;只剩 $meta 的对象与空对象都不算(修 A1 R3)
export function hasBusiness(grudgeData) {
  if (!isPlainObject(grudgeData)) return false;
  return Object.keys(toStatusView(grudgeData)).length > 0;
}

const bizHashCache = new WeakMap();

// 业务视图哈希,按对象身份缓存(写入者每次都换新对象,缓存天然失效)
export function businessHash(grudgeData) {
  if (!isPlainObject(grudgeData)) return "";
  let h = bizHashCache.get(grudgeData);
  if (h === undefined) {
    h = hashText(stableJson(toStatusView(grudgeData)));
    bizHashCache.set(grudgeData, h);
  }
  return h;
}

function metaOf(data) {
  return isPlainObject(data?.[META_ROOT]) ? data[META_ROOT] : null;
}

function uidOf(obj) {
  const u = isPlainObject(obj) ? obj.floor_uid : null;
  return typeof u === "string" && u !== "" ? u : null;
}

// uid 是否在 [max(0, idx − 200), idx − 1] 各楼各格的 grudge_data.$meta.floor_uid 或 grudge_seed.floor_uid 里出现过。
// 同一楼的各 swipe 共用一个 floor_uid,所以只查更早的楼
export function uidSeenBefore(chat, idx, uid) {
  if (!uid || !Array.isArray(chat)) return -1;
  const lo = Math.max(0, idx - UID_LOOKBACK);
  for (let j = Math.min(idx, chat.length) - 1; j >= lo; j--) {
    for (const slot of allSlots(chat[j])) {
      if (uidOf(metaOf(slot.grudge_data)) === uid) return j;
      if (uidOf(slot.grudge_seed) === uid) return j;
    }
  }
  return -1;
}

// ------------------------------------------------------------------ 判定缓存
// WeakMap<grudge_data 对象, {key, result, dep}>:key 含楼号、格号、聊天长度、该格 rawHash 与正文清洗口径;
// dep 为规则(4)与克隆查重所依赖的另一楼(楼号 + 当时该楼当前格的 grudge_data 对象),那一格换了对象就重算。
// runner 与 commit 读到的是同一口径的实时结果:缓存命中前逐项核对,核对不上当场重算(评审 R2-M10)。
let clsCache = new WeakMap();

// 缓存全部作废(面板每次对账开始时可调用;判定依赖更早的楼)
export function clearLineageCache() {
  clsCache = new WeakMap();
}

function bodyKeyOf(opts) {
  if (typeof opts?.bodyKey === "string") return opts.bodyKey;
  return typeof opts?.bodyOf === "function" ? "fn" : "-";
}

// 该格 rawHash(只去渲染标记的正文哈希),按消息对象与格号缓存:正文串没变(同一字符串)就不重算,
// 长聊天逐楼回溯时不必把每楼上万字的正文反复哈希
const rawHashCache = new WeakMap();
function slotRawHash(m, swipeId) {
  const text = slotBody(m, swipeId);
  let per = rawHashCache.get(m);
  if (!per) {
    per = new Map();
    rawHashCache.set(m, per);
  }
  const hit = per.get(swipeId);
  if (hit && hit.text === text) return hit.hash;
  const hash = hashText(normalizeFloorBody(text));
  per.set(swipeId, { text, hash });
  return hash;
}

// 楼号与格号进键:删掉更早的楼会让后面各楼的楼号整体前移,缓存随之失效;新楼追加在后面不影响更早的楼
function cacheKey(chat, idx, swipeId, opts) {
  return `${idx}|${swipeId}|${slotRawHash(chat[idx], swipeId)}|${bodyKeyOf(opts)}`;
}

function depAlive(chat, dep) {
  if (!dep) return true;
  const m = chat[dep.idx];
  if (!m) return false;
  if (dep.any) return allSlots(m).some((s) => s.grudge_data === dep.obj || s.grudge_seed === dep.obj);
  return varsAt(m, currentSwipeId(m))?.grudge_data === dep.obj;
}

function cacheGet(chat, data, key) {
  const hit = clsCache.get(data);
  if (!hit || hit.key !== key || !depAlive(chat, hit.dep)) return null;
  return hit.result;
}

function cacheSet(data, key, result, dep = null) {
  clsCache.set(data, { key, result, dep });
  return result;
}

// ------------------------------------------------------------------ 判定

// 正文清洗口径:调用方注入的 bodyOf 可能是 (text) → string 或 (text, idx) → string;没注入时只去渲染标记
function bodyHashOf(chat, idx, swipeId, bodyOf) {
  const text = slotBody(chat[idx], swipeId);
  try {
    return hashText(typeof bodyOf === "function" ? bodyOf(text, idx) : normalizeFloorBody(text));
  } catch (_e) {
    return hashText(normalizeFloorBody(text));
  }
}

// 规则(2)(3):只看本格与 uid 查重就能定下来的;要按规则(4)回看前一个自有楼才能定的返回 null
function classifyDirect(chat, idx, swipeId, data, opts) {
  const meta = metaOf(data);
  const uid = uidOf(meta);
  if (uid) {
    const seenAt = uidSeenBefore(chat, idx, uid);
    if (seenAt >= 0) {
      const src = chat[seenAt];
      const obj = allSlots(src).find((s) => uidOf(metaOf(s.grudge_data)) === uid || uidOf(s.grudge_seed) === uid);
      return {
        result: Object.freeze({ kind: "clone", uid: null, legacy: false, trustedV7: false, v6Written: false, via: "uid" }),
        dep: obj ? { idx: seenAt, obj: uidOf(metaOf(obj.grudge_data)) === uid ? obj.grudge_data : obj.grudge_seed, any: true } : null,
      };
    }
    const v6Written = meta.v === 1 || meta.pipeline === "v6";
    return {
      result: Object.freeze({ kind: "own", uid, legacy: false, trustedV7: true, v6Written, via: "uid" }),
      dep: null,
    };
  }
  if (typeof meta?.body_hash === "string" && meta.body_hash && bodyHashOf(chat, idx, swipeId, opts?.bodyOf) === meta.body_hash) {
    return { result: OWN_LEGACY_BODY, dep: null };
  }
  return null;
}

// 某楼当前格的判定;要按规则(4)才能定的返回 undefined(待定)
function peekCurrent(chat, j, opts) {
  const m = chat[j];
  const sid = currentSwipeId(m);
  const data = varsAt(m, sid)?.grudge_data;
  if (!hasBusiness(data)) return NONE;
  const key = cacheKey(chat, j, sid, opts);
  const hit = cacheGet(chat, data, key);
  if (hit) return hit;
  const d = classifyDirect(chat, j, sid, data, opts);
  return d ? cacheSet(data, key, d.result, d.dep) : undefined;
}

// 规则(4):业务与"往前最近一个当前格为自有快照的楼"的当前格相同,或与两者之间任一用户楼任一格相同 → 克隆;
// 否则自有(legacy)。迭代实现,深度不随楼数增长:先往回走到最近一个本身就能定为自有的楼(锚点),
// 途中同样要按本规则判定的楼先记下;再从锚点往后逐楼推进,依次定下这些楼并缓存,最后定目标格
function classifyByLineage(chat, idx, data, opts) {
  const pending = [];
  let anchor = -1;
  for (let j = idx - 1; j >= 0; j--) {
    const m = chat[j];
    if (!m || typeof m !== "object" || isUserFloor(m)) continue;
    const c = peekCurrent(chat, j, opts);
    if (c === undefined) {
      pending.push(j);
      continue;
    }
    if (c.kind === "own") {
      anchor = j;
      break;
    }
  }
  const anchorData = anchor >= 0 ? varsAt(chat[anchor], currentSwipeId(chat[anchor]))?.grudge_data : null;
  let ownHash = anchorData ? businessHash(anchorData) : null;
  let ownIdx = anchor;
  let ownObj = anchorData ?? null;
  let userHashes = new Set();
  const decide = (bh) => (bh === ownHash || userHashes.has(bh) ? CLONE_LINEAGE : OWN_LEGACY_LINEAGE);
  let pi = pending.length - 1;
  for (let j = anchor + 1; j < idx; j++) {
    const m = chat[j];
    if (!m || typeof m !== "object") continue;
    if (isUserFloor(m)) {
      for (const s of allSlots(m)) if (hasBusiness(s.grudge_data)) userHashes.add(businessHash(s.grudge_data));
      continue;
    }
    if (pi < 0 || pending[pi] !== j) continue;
    pi--;
    const sid = currentSwipeId(m);
    const d = varsAt(m, sid).grudge_data;
    const bh = businessHash(d);
    const c = cacheSet(d, cacheKey(chat, j, sid, opts), decide(bh), ownIdx >= 0 ? { idx: ownIdx, obj: ownObj } : null);
    if (c.kind === "own") {
      ownHash = bh;
      ownIdx = j;
      ownObj = d;
      userHashes = new Set();
    }
  }
  return { result: decide(businessHash(data)), dep: ownIdx >= 0 ? { idx: ownIdx, obj: ownObj } : null };
}

// 格归属判定(D5 八 3)→ {kind:"none"|"own"|"clone", uid, legacy, trustedV7, v6Written, via}。
// uid 只在 trustedV7 为真时给出(克隆来的 uid 不属于本楼);via 为判定依据("uid"|"body_hash"|"lineage"),只作诊断。
// opts.bodyOf 为状态正文清洗(statusBodyFor(msgId) 或 (text, idx) 形式);opts.bodyKey 为清洗配置指纹,
// 给了就参与缓存键(状态正则设置改了缓存自然失效)
export function classifySlot(chat, idx, swipeId, opts = {}) {
  if (!Array.isArray(chat) || !Number.isInteger(idx) || idx < 0 || idx >= chat.length) return NONE;
  const m = chat[idx];
  if (!m || typeof m !== "object") return NONE;
  const sid = Number.isInteger(swipeId) ? swipeId : currentSwipeId(m);
  const data = varsAt(m, sid)?.grudge_data;
  if (!hasBusiness(data)) return NONE;
  const key = cacheKey(chat, idx, sid, opts);
  const hit = cacheGet(chat, data, key);
  if (hit) return hit;
  const d = classifyDirect(chat, idx, sid, data, opts) ?? classifyByLineage(chat, idx, data, opts);
  return cacheSet(data, key, d.result, d.dep);
}

// ------------------------------------------------------------------ 血统与读取

// 血统底座(D5 三 1):从 targetIdx − 1 往前找第一条"不是用户楼、当前格为自有快照"的楼;
// 不跳过被隐藏的 AI 楼;空对象、只剩系统根、克隆槽都按没有数据跳过。data 为原引用,不拷贝
export function findLineageBase(chat, targetIdx, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const from = Math.min(Number.isInteger(targetIdx) ? targetIdx : list.length, list.length);
  for (let j = from - 1; j >= 0; j--) {
    const m = list[j];
    if (!m || typeof m !== "object" || isUserFloor(m)) continue;
    const sid = currentSwipeId(m);
    const cls = classifySlot(list, j, sid, opts);
    if (cls.kind === "own") return { idx: j, swipeId: sid, data: varsAt(m, sid).grudge_data, cls };
  }
  return { idx: -1, swipeId: null, data: {}, cls: null };
}

// 最新状态楼:最后一个当前格为自有快照的 AI 楼;没有返回 -1
export function latestStatusFloor(chat, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  return findLineageBase(list, list.length, opts).idx;
}

// 目标槽的自有快照;none 与 clone 返回 null。种子另由 readSeed 读
export function readOwnSnapshot(chat, idx, swipeId, opts = {}) {
  const cls = classifySlot(chat, idx, swipeId, opts);
  if (cls.kind !== "own") return null;
  const m = chat[idx];
  const data = varsAt(m, Number.isInteger(swipeId) ? swipeId : currentSwipeId(m)).grudge_data;
  return {
    data,
    meta: metaOf(data),
    legacy: !cls.trustedV7,
    trustedV7: cls.trustedV7,
    v6Written: cls.v6Written,
    uid: cls.uid,
    cls,
  };
}

// 种子(D0 五(六)):v、pipeline、floor_uid、rev 必填;floor_uid 出现在更早的楼里的种子是克隆来的,返回 null
export function readSeed(chat, idx, swipeId) {
  if (!Array.isArray(chat)) return null;
  const m = chat[idx];
  if (!m || typeof m !== "object") return null;
  const seed = varsAt(m, Number.isInteger(swipeId) ? swipeId : currentSwipeId(m))?.grudge_seed;
  if (!isPlainObject(seed)) return null;
  const uid = uidOf(seed);
  if (!uid || seed.v === undefined || seed.v === null || !seed.pipeline || seed.rev === undefined || seed.rev === null) {
    return null;
  }
  return uidSeenBefore(chat, idx, uid) >= 0 ? null : seed;
}

// 锁源(D4 二十 1):targetIdx 之前最近的 v7 可信楼(当前格为自有快照且带 floor_uid)。没有返回 null
export function findLockSource(chat, targetIdx, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const from = Math.min(Number.isInteger(targetIdx) ? targetIdx : list.length, list.length);
  for (let j = from - 1; j >= 0; j--) {
    const m = list[j];
    if (!m || typeof m !== "object" || isUserFloor(m)) continue;
    const sid = currentSwipeId(m);
    const cls = classifySlot(list, j, sid, opts);
    if (cls.kind === "own" && cls.trustedV7) {
      const data = varsAt(m, sid).grudge_data;
      return { idx: j, swipeId: sid, data, meta: metaOf(data), cls };
    }
  }
  return null;
}

// 被跳过的清空楼的种子(D4 二十 1):(fromIdx, toIdx) 之间、当前格没有自有快照但有 cleared 种子的 AI 楼,按楼序。
// 这些楼被楼层管理器清空后退回继承,血统回溯越过它们时其 lock_ops 并入锁源(评审 R2-M1 第 3 点)
export function collectSkippedSeeds(chat, fromIdx, toIdx, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const lo = Math.max(0, (Number.isInteger(fromIdx) ? fromIdx : -1) + 1);
  const hi = Math.min(Number.isInteger(toIdx) ? toIdx : list.length, list.length);
  const out = [];
  for (let j = lo; j < hi; j++) {
    const m = list[j];
    if (!m || typeof m !== "object" || isUserFloor(m)) continue;
    const sid = currentSwipeId(m);
    if (classifySlot(list, j, sid, opts).kind === "own") continue;
    const seed = readSeed(list, j, sid);
    if (seed && seed.kind === "cleared") out.push(seed);
  }
  return out;
}

// 楼指纹(D5 八 6):该格可信 floor_uid;没有时 "sd:" + 该格 send_date。只作弱标识(概览覆盖范围、跳过记录、失败卡片)。
// opts 同 classifySlot,调用方传自己判定格归属时用的那一份(runner、commit 的 host.cls,面板的清洗口径):判定缓存
// 每个 grudge_data 对象只存一条、键含配置指纹,口径不同就互相顶掉,对账时整条血统反复重算
export function floorFingerprint(chat, idx, swipeId, opts = {}) {
  if (!Array.isArray(chat)) return "";
  const m = chat[idx];
  if (!m || typeof m !== "object") return "";
  const sid = Number.isInteger(swipeId) ? swipeId : currentSwipeId(m);
  const cls = classifySlot(chat, idx, sid, opts);
  if (cls.kind === "own" && cls.trustedV7 && cls.uid) return cls.uid;
  return "sd:" + slotSendDate(m, sid);
}

// 同一消息其他格里 trustedV7 的 floor_uid(楼级 id 分配顺序的第二步,D5 八 4)
export function siblingTrustedUid(chat, idx, exceptSwipeId, opts = {}) {
  const m = Array.isArray(chat) ? chat[idx] : null;
  const vars = m?.variables;
  if (!vars || typeof vars !== "object") return null;
  const keys = Array.isArray(vars) ? vars.map((_v, i) => i) : Object.keys(vars).map(Number).filter(Number.isInteger);
  for (const k of keys) {
    if (k === exceptSwipeId) continue;
    const cls = classifySlot(chat, idx, k, opts);
    if (cls.kind === "own" && cls.trustedV7 && cls.uid) return cls.uid;
  }
  return null;
}
