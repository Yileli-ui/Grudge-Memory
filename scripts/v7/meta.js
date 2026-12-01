// v7 楼级元数据 $meta v2(设计 D0 五(五)、D4 零 4、D4 十三、D4 二十):楼级 id、继承与本楼字段的分离、
// 轮次补算、锁的继承与重放、覆盖层改名的先行应用、比较集合与各列表上限。
// 字段三类:继承(引擎从锁源与底座计算后写入本楼)、本楼(每次写入重算)、本楼保留(重提取同一楼时从目标槽
// 自有快照原样带入)。只从 v7 可信元数据(自有快照 + floor_uid)继承;不可信或缺字段时按缺省补齐。
// 纯函数层:不碰 window、DOM、SillyTavern;除 newFloorUid 取随机数外没有副作用,本文件没有顶层副作用。
import { isPlainObject, stableJson } from "../status_roots.js";
import { toStatusView } from "../utils.js";
import { addTokenOf, carriableOverlayCount, decodePathKey, encodePathKey, isAddDelMark } from "./paths.js";
import { classifySlot, currentSwipeId, readSeed, siblingTrustedUid, varsAt } from "./lineage.js";

export const META_V2 = 2;

// 各列表上限(D4 十九;engine.js 以同名常量转出)
export const META_CAPS = Object.freeze({
  DROPPED_CAP: 60,
  EVICTED_CAP: 10,
  OPLOG_CAP: 30,
  OPLOG_BYTES: 32768,
  PENDING_DELETE_CAP: 20,
  DERIVE_NOTES_CAP: 60,
});

// 三类字段(D0 五(五))
export const META_FIELDS = Object.freeze({
  inherited: Object.freeze(["locks", "rows", "evicted", "ts", "incomplete", "pending_delete"]),
  floor: Object.freeze([
    "v", "pipeline", "base_uid", "round", "body_hash", "raw_hash", "send_date", "swipe_id",
    "model", "attempts", "format_attempt", "finish_reason", "cache_hit", "usage", "thinking_sent", "static_hash",
    "ops_text", "dropped", "changes_src", "derive_notes", "at",
  ]),
  retained: Object.freeze(["floor_uid", "rev", "overlay", "lock_ops", "oplog", "origin"]),
});

// 比较集合(D4 十三 2):不含用量、模型、尝试次数、结束原因、缓存、思考参数、send_date、swipe_id、
// dropped、changes_src、derive_notes、oplog、static_hash、at、rev
export const COMPARE_META_FIELDS = Object.freeze([
  "round", "floor_uid", "base_uid", "locks", "lock_ops", "overlay", "rows", "evicted", "ts",
  "incomplete", "pending_delete", "origin", "raw_hash", "body_hash",
]);

// 修订号的判定集合(D4 十三 4):业务视图之外的这些字段任一不同就加修订号;只有哈希变化不加
export const REV_META_FIELDS = Object.freeze([
  "rows", "locks", "lock_ops", "overlay", "evicted", "ts", "incomplete", "pending_delete", "origin",
]);

// 直接提交沿用本楼上次抽取的运行信息(面板用量表按楼读它);ops_text 是该次副模型输出的变更块内容,
// 后两轮的状态请求从这里取【近两轮输出】
const RUN_INFO_FIELDS = Object.freeze([
  "model", "attempts", "format_attempt", "finish_reason", "cache_hit", "usage", "thinking_sent", "static_hash", "ops_text",
]);

function clone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v));
}

function plainOr(v, dflt) {
  return isPlainObject(v) ? clone(v) : dflt;
}

function arrayOr(v, dflt) {
  return Array.isArray(v) ? clone(v) : dflt;
}

function isIntLike(v) {
  return typeof v === "number" && Number.isInteger(v);
}

// UTF-8 字节数(不依赖 TextEncoder)
export function utf8Bytes(str) {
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
  try {
    return utf8Bytes(JSON.stringify(v));
  } catch (_e) {
    return 0;
  }
}

// ------------------------------------------------------------------ 楼级 id

function randomBytes(n) {
  const out = new Uint8Array(n);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(out);
  } else {
    for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

// "f" + 12 位小写十六进制(6 字节随机数,D5 八 1)
export function newFloorUid() {
  return "f" + [...randomBytes(6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const FLOOR_UID_RE = /^f[0-9a-f]{12}$/;

// 写入前的楼级 id 分配顺序(D5 八 4):本槽可信 floor_uid → 同一消息其他格里 trustedV7 的 floor_uid →
// 本槽种子的 floor_uid → 新生成。返回 {uid, from:"own"|"sibling"|"seed"|"new"}
export function allocateFloorUid(chat, idx, swipeId, opts = {}) {
  const m = Array.isArray(chat) ? chat[idx] : null;
  const sid = Number.isInteger(swipeId) ? swipeId : currentSwipeId(m);
  if (m) {
    const cls = classifySlot(chat, idx, sid, opts);
    if (cls.kind === "own" && cls.trustedV7 && cls.uid) return { uid: cls.uid, from: "own" };
    const sib = siblingTrustedUid(chat, idx, sid, opts);
    if (sib) return { uid: sib, from: "sibling" };
    const seed = opts.seed !== undefined ? opts.seed : readSeed(chat, idx, sid);
    if (seed && typeof seed.floor_uid === "string" && seed.floor_uid) return { uid: seed.floor_uid, from: "seed" };
  }
  return { uid: newFloorUid(), from: "new" };
}

// ------------------------------------------------------------------ 锁

// 锁表形态统一为普通对象 {<PathKey>: {scope, until_round, at_round, at}};也接受 Map、Set、键数组
export function normalizeLocks(locks) {
  const out = {};
  if (!locks) return out;
  const put = (k, e) => {
    if (typeof k !== "string" || !k) return;
    out[k] = isPlainObject(e)
      ? {
          scope: e.scope ?? "field",
          until_round: e.until_round ?? null,
          at_round: e.at_round ?? null,
          at: e.at ?? null,
        }
      : { scope: "field", until_round: null, at_round: null, at: null };
  };
  if (locks instanceof Map) for (const [k, e] of locks) put(k, e);
  else if (locks instanceof Set) for (const k of locks) put(k, null);
  else if (Array.isArray(locks)) for (const k of locks) put(k, null);
  else if (isPlainObject(locks)) for (const [k, e] of Object.entries(locks)) put(k, e);
  return out;
}

// 剔除过期的锁(until_round 小于 R);until_round 为 null 表示永久
export function pruneExpiredLocks(locks, R) {
  const out = {};
  for (const [k, e] of Object.entries(isPlainObject(locks) ? locks : {})) {
    const u = e?.until_round;
    if (u !== null && u !== undefined && Number.isFinite(Number(u)) && Number.isFinite(R) && Number(u) < R) continue;
    out[k] = e;
  }
  return out;
}

// 在锁表上按顺序重放 lock_ops(就地改写 locks,返回它)。lock 建或覆盖、unlock 删除、expiry 改到期轮次
export function replayLockOps(locks, ops, R = null) {
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!isPlainObject(op) || typeof op.k !== "string" || !op.k) continue;
    if (op.op === "lock") {
      locks[op.k] = {
        scope: op.scope ?? "field",
        until_round: op.until_round ?? null,
        at_round: op.at_round ?? R ?? null,
        at: op.at ?? null,
      };
    } else if (op.op === "unlock") {
      delete locks[op.k];
    } else if (op.op === "expiry") {
      if (Object.hasOwn(locks, op.k)) locks[op.k] = { ...locks[op.k], until_round: op.until_round ?? null };
    }
  }
  return locks;
}

// 覆盖层里的改名条目(键 "<根>.<旧名>#rename",v 为 {to, addAlias}),按首次写入先后(覆盖层对象的插入序;
// 链式改名合并时原地更新那一条,位置不变,所以插入序就是首次写入序,见 D4 七(二) 3)。不按 rev 排:链式更新会把
// 旧条目的 rev 刷成最新,按 rev 排会打乱先后(核验意见)。
// 也接受已整理好的数组(元素为本函数的输出形态,或 {k, v, src, rev, at} 这种覆盖层条目带键的形态),按数组次序
export function renameEntriesOf(overlay) {
  if (Array.isArray(overlay)) {
    const out = [];
    overlay.forEach((e, i) => {
      if (!isPlainObject(e)) return;
      if (typeof e.root === "string" && typeof e.from === "string" && typeof e.to === "string") {
        out.push({
          ...e,
          k: e.k ?? encodePathKey([e.root, e.from], null, { entityOp: "rename" }),
          rev: Number.isFinite(Number(e.rev)) ? Number(e.rev) : 0,
          seq: i + 1,
        });
        return;
      }
      if (typeof e.k === "string") out.push(...renameEntriesOf({ [e.k]: e }).map((x) => ({ ...x, seq: i + 1 })));
    });
    return out;
  }
  if (!isPlainObject(overlay)) return [];
  const list = [];
  let seq = 0;
  for (const [k, e] of Object.entries(overlay)) {
    seq++;
    if (!isPlainObject(e)) continue;
    const dec = decodePathKey(k);
    if (dec.entityOp !== "rename" || dec.segs.length !== 2) continue;
    const to = isPlainObject(e.v) ? e.v.to : null;
    if (typeof to !== "string" || !to) continue;
    list.push({
      k,
      root: dec.segs[0],
      from: dec.segs[1],
      to,
      addAlias: !!e.v.addAlias,
      src: e.src ?? "你",
      rev: Number.isFinite(Number(e.rev)) ? Number(e.rev) : 0,
      at: typeof e.at === "string" ? e.at : "",
      seq,
    });
  }
  return list;
}

// 串联一条改名链的条件:后一条写在前一条之后(插入序更晚),且修订号严格更晚;两条都没有修订号(外来的
// 逐步改名清单)时只看先后。引擎自己写的覆盖层在记录时已合并链式改名(D4 七(二) 3),同一条目的后续改名只会
// 原地更新那一条,所以对它这个条件永远不成立——不会把名字恰好被重用的两次无关改名串起来(核验意见)
function chainable(m, e) {
  if (!((e.seq ?? 0) > (m.lastSeq ?? 0))) return false;
  const rev = Number.isFinite(e.rev) ? e.rev : 0;
  if (rev === 0 && m.lastRev === 0) return true;
  return rev > m.lastRev;
}

// 改名条目合并为"原始名 → 最终名"(renameEntriesOf 的结果或同形态的数组)。每条输出另带:
//  names(链上经过的中间名)、aliasNames(要追加进别称的旧名,按各步的 addAlias)、keys(合并进来的条目键)。
// 链回到原名的整条丢掉。不改入参
export function mergeRenameEntries(entries) {
  const out = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!isPlainObject(e) || typeof e.root !== "string" || typeof e.from !== "string" || typeof e.to !== "string") continue;
    const rev = Number.isFinite(e.rev) ? e.rev : 0;
    const m = out.find((x) => !x.dead && x.root === e.root && x.to === e.from && chainable(x, e));
    if (m) {
      m.names.push(m.to);
      if (e.addAlias) m.aliasNames.push(e.from);
      m.to = e.to;
      m.lastRev = rev;
      m.lastSeq = e.seq ?? 0;
      m.keys.push(e.k);
      m.addAlias = m.aliasNames.length > 0;
      if (m.to === m.from) m.dead = true;
      continue;
    }
    out.push({
      ...e,
      addAlias: !!e.addAlias,
      aliasNames: e.addAlias ? [e.from] : [],
      names: [],
      keys: [e.k],
      lastRev: rev,
      lastSeq: e.seq ?? 0,
    });
  }
  return out.filter((x) => !x.dead).map(({ dead: _d, lastRev: _r, lastSeq: _s, ...x }) => x);
}

// 改名映射(D4 二十 3):旧实体键 → 新实体键。覆盖层里每条 "#rename" 本身就是合并后的最终映射,直接取
// from → to,不再按名字跟链(名字被别的条目重用时按名字跟链会把两次无关的改名串起来,核验意见)。
// 外来的未合并清单按 mergeRenameEntries 的条件串联,链上的中间名同样映射到最终名(已是某条原始名的不覆盖)
export function buildRenameMap(overlay) {
  const merged = mergeRenameEntries(renameEntriesOf(overlay));
  const out = new Map();
  for (const e of merged) out.set(encodePathKey([e.root, e.from]), encodePathKey([e.root, e.to]));
  for (const e of merged) {
    for (const n of e.names) {
      const k = encodePathKey([e.root, n]);
      if (!out.has(k) && n !== e.to) out.set(k, encodePathKey([e.root, e.to]));
    }
  }
  return out;
}

// lock_ops 按键压缩(只保留每个键的最终效果;各键之间互不影响,所以重放结果不变)。本槽每次改名、加锁都往里
// 追加,不压缩会长期膨胀 $meta(核验意见)。最终效果:
//  · 最后是 unlock:留一条 unlock(还要去掉继承来的同键锁);
//  · 最后是 lock(其后可有 expiry):留一条 lock,until_round 取最后的到期设置;
//  · 只有 expiry:留最后一条 expiry(作用于继承来的同键锁)。
// 各键按首次出现的位置排列。不改入参
export function compressLockOps(ops) {
  const list = Array.isArray(ops) ? ops : [];
  const order = [];
  const state = new Map();
  for (const op of list) {
    if (!isPlainObject(op) || typeof op.k !== "string" || !op.k) continue;
    if (!state.has(op.k)) order.push(op.k);
    const cur = state.get(op.k) ?? null;
    if (op.op === "lock") state.set(op.k, { ...op });
    else if (op.op === "unlock") state.set(op.k, { k: op.k, op: "unlock" });
    else if (op.op === "expiry") {
      if (cur && cur.op === "lock") state.set(op.k, { ...cur, until_round: op.until_round ?? null });
      else if (cur && cur.op === "unlock") state.set(op.k, cur);
      else state.set(op.k, { k: op.k, op: "expiry", until_round: op.until_round ?? null });
    }
  }
  return order.filter((k) => state.has(k)).map((k) => state.get(k));
}

// 锁的计算(D4 二十)。调用方在进入引擎前算好:
//  · extract:lockSourceMeta 为血统上最近的 v7 可信楼的 $meta;skippedSeeds 为锁源与目标之间被清空的楼的
//    cleared 种子(按楼序,collectSkippedSeeds);ownMeta 为目标槽自有快照(可信)的 $meta;seed 为目标槽的种子。
//    目标槽有自有快照:重放其 lock_ops;只有 swipe、regenerate 种子:种子锁中不在结果里的转写为本槽 lock_ops;
//    只有 cleared 种子:按原顺序重放其 lock_ops 并原样转写。最后剔除 until_round 小于 R 的锁。
//  · direct:lockSourceMeta 传目标槽现有可信 $meta,其余不传(legacy 快照传 null,结果为空)。
// lockOpsOut 是新 $meta 应带的完整 lock_ops(目标槽自有快照的原样,或由种子转写的)。
// 返回 {locks, renameMap, lockOpsOut, notes}
export function buildLockSet({ lockSourceMeta = null, skippedSeeds = [], ownMeta = null, seed = null, R = null, overlay } = {}) {
  const notes = [];
  const locks = normalizeLocks(isPlainObject(lockSourceMeta) ? lockSourceMeta.locks : null);
  for (const s of Array.isArray(skippedSeeds) ? skippedSeeds : []) {
    if (!isPlainObject(s) || s.kind !== "cleared" || !Array.isArray(s.lock_ops) || !s.lock_ops.length) continue;
    replayLockOps(locks, s.lock_ops, R);
    notes.push({ what: String(s.floor_uid ?? ""), reason: "并入被清空楼的锁操作" });
  }
  let lockOpsOut = [];
  if (isPlainObject(ownMeta)) {
    const ops = Array.isArray(ownMeta.lock_ops) ? ownMeta.lock_ops : [];
    replayLockOps(locks, ops, R);
    lockOpsOut = clone(ops);
  } else if (isPlainObject(seed)) {
    if (seed.kind === "cleared") {
      const ops = Array.isArray(seed.lock_ops) ? seed.lock_ops : [];
      replayLockOps(locks, ops, R);
      lockOpsOut = clone(ops);
    } else if (seed.kind === "swipe" || seed.kind === "regenerate") {
      for (const [k, e] of Object.entries(normalizeLocks(seed.locks))) {
        if (Object.hasOwn(locks, k)) continue;
        // 种子锁缺 at_round 时按本轮补上,与之后重提取时 replayLockOps 的补法一致,首写与重提取的锁表相同
        // (否则第一次重提取必然多写一次、修订号白加一,核验意见)
        const atRound = e.at_round ?? (Number.isFinite(R) ? R : null);
        const op = { k, op: "lock", scope: e.scope, until_round: e.until_round };
        if (atRound !== null) op.at_round = atRound;
        if (e.at) op.at = e.at;
        lockOpsOut.push(op);
        locks[k] = { ...e, at_round: atRound };
      }
    }
  }
  const pruned = pruneExpiredLocks(locks, Number.isFinite(R) ? R : NaN);
  const ov = overlay !== undefined ? overlay : isPlainObject(ownMeta) ? ownMeta.overlay : null;
  return { locks: pruned, renameMap: buildRenameMap(ov), lockOpsOut, notes };
}

// ------------------------------------------------------------------ 改名先行

const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);

// 按插入序重建对象,把 oldKey 换成 newKey(原位置);视图行序因此不随改名跳动
export function renameKeyInPlace(obj, oldKey, newKey) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k === oldKey ? newKey : k] = v;
  return out;
}

// 以旧实体键为前缀(旧键本身与"旧键 + 英文句点"开头)的键改写为新键;不改入参
export function renameKeyPrefix(obj, oldPrefix, newPrefix) {
  if (!isPlainObject(obj)) return obj;
  let changed = false;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === oldPrefix || k.startsWith(oldPrefix + ".")) {
      out[newPrefix + k.slice(oldPrefix.length)] = v;
      changed = true;
    } else {
      out[k] = v;
    }
  }
  return changed ? out : obj;
}

function addAliasTo(entity, oldName) {
  const cur = entity.别称;
  let list;
  if (Array.isArray(cur)) list = [...cur];
  else if (typeof cur === "string" && cur.trim()) list = [cur];
  else list = [];
  if (list.some((a) => typeof a === "string" && a.trim() === oldName.trim())) return entity;
  list.push(oldName);
  return { ...entity, 别称: list };
}

// 以多个旧实体键为前缀的键同时改写为各自的新键(keyMap:旧实体键 → 新实体键)。同时改写,交换两个名字时
// 不会被逐条改写来回覆盖。不改入参
export function renameKeysMulti(obj, keyMap) {
  if (!isPlainObject(obj) || !(keyMap instanceof Map) || !keyMap.size) return obj;
  let changed = false;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    let nk = k;
    for (const [o, n] of keyMap) {
      if (k === o || k.startsWith(o + ".")) {
        nk = n + k.slice(o.length);
        break;
      }
    }
    if (nk !== k) changed = true;
    out[nk] = v;
  }
  return changed ? out : obj;
}

// 覆盖层改名的先行应用(D4 零 4,核验遗留 3)。renameEntries 为整个覆盖层对象、renameEntriesOf 的结果,或
// {root, from, to, addAlias, src} 的逐步改名清单(按 mergeRenameEntries 的条件先串成"原始名 → 最终名")。
// 覆盖层里的每条 "#rename" 都是合并后的最终映射,彼此没有先后依赖,所以整组同时应用:交换两个名字、
// 先把甲改走再把乙改成甲这类情形都与写入次序无关(核验意见)。每条:
// (a) 旧键在、新键不在或新键正被本组另一条改走 → 条目移到新键(原位置);addAlias 且角色区 别称 里没有旧名时
//     追加旧名;ts、rows、incomplete(与可选的 pendingDelete)里以旧实体键为前缀的键同步改为新键;
// (b) 旧键不在而新键在 → 视为已应用,跳过;
// (c) 旧键不在、新键也不在 → 记 conflicts(none_exist);新键被本组之外的条目占着 → 记 conflicts(both_exist);
//     两条改到同一个新键 → 后一条记 conflicts(target_taken)。冲突的条目不移动、不合并;
// (d) 指向未启用模块时跳过并保留(opts.activeModules 给出时才按此跳过)。
// 纯函数,不改输入对象。返回 {data, ts, rows, incomplete, pendingDelete, applied, conflicts, skipped}
export function applyRenames(data, renameEntries, opts = {}) {
  const entries = mergeRenameEntries(renameEntriesOf(renameEntries));
  let out = isPlainObject(data) ? data : {};
  let ts = opts.ts;
  let rows = opts.rows;
  let incomplete = opts.incomplete;
  let pendingDelete = opts.pendingDelete;
  const active = Array.isArray(opts.activeModules) ? new Set(opts.activeModules) : null;
  const moduleRoots = opts.moduleRoots ?? ["势力簿", "地点簿", "近期目标"];
  const applied = [];
  const conflicts = [];
  const skipped = [];
  const byRoot = new Map();
  for (const e of entries) {
    if (active && moduleRoots.includes(e.root) && !active.has(e.root)) {
      skipped.push({ k: e.k, reason: "module_disabled" });
      continue;
    }
    if (!byRoot.has(e.root)) byRoot.set(e.root, []);
    byRoot.get(e.root).push(e);
  }
  const keyMap = new Map();
  for (const [root, list] of byRoot) {
    const group = isPlainObject(out[root]) ? out[root] : null;
    const has = (n) => !!group && Object.hasOwn(group, n);
    let cand = [];
    for (const e of list) {
      const hasOld = has(e.from);
      const hasNew = has(e.to);
      if (e.from === e.to) {
        conflicts.push({ k: e.k, root, from: e.from, to: e.to, reason: hasOld ? "both_exist" : "none_exist" });
      } else if (!hasOld && hasNew) {
        skipped.push({ k: e.k, reason: "already_applied" });
      } else if (!hasOld) {
        conflicts.push({ k: e.k, root, from: e.from, to: e.to, reason: "none_exist" });
      } else {
        cand.push(e);
      }
    }
    // 目标名必须空着,或正被本组另一条(仍然成立的)改走;一条被判冲突后,依赖它腾出名字的条目随之重判
    let changed = true;
    while (changed) {
      changed = false;
      const froms = new Set(cand.map((e) => e.from));
      const claimed = new Set();
      const keep = [];
      for (const e of cand) {
        if (has(e.to) && !froms.has(e.to)) {
          conflicts.push({ k: e.k, root, from: e.from, to: e.to, reason: "both_exist" });
          changed = true;
        } else if (claimed.has(e.to)) {
          conflicts.push({ k: e.k, root, from: e.from, to: e.to, reason: "target_taken" });
          changed = true;
        } else {
          claimed.add(e.to);
          keep.push(e);
        }
      }
      cand = keep;
    }
    if (!cand.length) continue;
    const byFrom = new Map(cand.map((e) => [e.from, e]));
    const nextGroup = {};
    for (const [k, v] of Object.entries(group)) {
      const e = byFrom.get(k);
      if (!e) {
        nextGroup[k] = v;
        continue;
      }
      let entity = v;
      if (CHAR_GROUPS.includes(root) && isPlainObject(entity)) {
        for (const n of e.aliasNames ?? (e.addAlias ? [e.from] : [])) entity = addAliasTo(entity, n);
      }
      nextGroup[e.to] = entity;
    }
    out = { ...out, [root]: nextGroup };
    if (isPlainObject(rows) && isPlainObject(rows[root]) && cand.some((e) => Object.hasOwn(rows[root], e.from))) {
      const r = {};
      for (const [k, v] of Object.entries(rows[root])) r[byFrom.has(k) ? byFrom.get(k).to : k] = v;
      rows = { ...rows, [root]: r };
    }
    for (const e of cand) {
      keyMap.set(encodePathKey([root, e.from]), encodePathKey([root, e.to]));
      applied.push({ k: e.k, root, from: e.from, to: e.to, addAlias: !!e.addAlias, src: e.src ?? "你" });
    }
  }
  if (keyMap.size) {
    if (isPlainObject(ts)) ts = renameKeysMulti(ts, keyMap);
    if (isPlainObject(incomplete)) incomplete = renameKeysMulti(incomplete, keyMap);
    if (Array.isArray(pendingDelete)) {
      pendingDelete = pendingDelete.map((p) => {
        if (!isPlainObject(p) || typeof p.k !== "string") return p;
        const moved = renameKeysMulti({ [p.k]: true }, keyMap);
        const nk = Object.keys(moved)[0];
        return nk === p.k ? p : { ...p, k: nk };
      });
    }
  }
  return { data: out, ts, rows, incomplete, pendingDelete, applied, conflicts, skipped };
}

// ------------------------------------------------------------------ 覆盖层条目的公共判定
// addTokenOf、isAddDelMark、carriableOverlayCount 实现在 paths.js(v6 也静态加载的 gen_lifecycle 要用,
// 不经本文件),这里原样转出,原有调用方不必改

export { addTokenOf, isAddDelMark, carriableOverlayCount };

// origin(或种子的 origin)记着的可带入条数:有覆盖层副本时按副本重数(不计删除标记),副本为空或缺失时
// 取记下的 overlay_count
export function originOverlayCount(origin) {
  if (!isPlainObject(origin)) return 0;
  const copy = origin.overlay_copy;
  if (isPlainObject(copy) && Object.keys(copy).length) return carriableOverlayCount(copy);
  const n = Number(origin.overlay_count);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ------------------------------------------------------------------ 继承

// 种子(swipe、regenerate)转入的 origin(D0 五(五) 23);cleared 种子没有 origin。
// overlay_count 按 originOverlayCount 重数(不计删除标记的 "#add:" 条目)
export function originFromSeed(seed, at = null) {
  if (!isPlainObject(seed) || (seed.kind !== "swipe" && seed.kind !== "regenerate")) return undefined;
  const o = isPlainObject(seed.origin) ? seed.origin : {};
  const copy = isPlainObject(o.overlay_copy) ? clone(o.overlay_copy) : {};
  const origin = {
    kind: seed.kind,
    from_floor_uid: o.from_floor_uid ?? null,
    from_swipe: o.from_swipe ?? null,
    from_send_date: o.from_send_date ?? null,
    from_raw_hash: o.from_raw_hash ?? null,
    from_rev: o.from_rev ?? null,
    overlay_count: originOverlayCount(o),
    overlay_copy: copy,
    carried: false,
    at: o.at ?? seed.at ?? at ?? null,
  };
  if (o.note !== undefined) origin.note = o.note;
  return origin;
}

// 新 $meta 的骨架(D0 五(五)、D4 十三 1):继承字段取自 baseMeta(血统底座的可信 $meta;不可信时传 null),
// 本楼保留字段取自 ownMeta(目标槽自有快照的可信 $meta;没有时由种子补 floor_uid、origin、cleared 的 rev),
// 本楼字段按 opts 重算。opts:{R, locks, lockOps, identity:{floorUid, baseUid, rawHash, bodyHash, sendDate, swipeId},
// seed, now, keepRunInfo(直接提交沿用 ownMeta 的运行信息), runInfoFrom(ownMeta 为空时运行信息的来源:
// 直接提交落在 legacy 旧楼上时传该楼原有的 P1 $meta,面板用量表不因第一次 v7 直接提交丢掉这一楼)}。不改入参
export function inheritMeta(baseMeta, ownMeta, opts = {}) {
  const base = isPlainObject(baseMeta) ? baseMeta : null;
  const own = isPlainObject(ownMeta) ? ownMeta : null;
  const runSrc = opts.keepRunInfo ? own ?? (isPlainObject(opts.runInfoFrom) ? opts.runInfoFrom : null) : null;
  const seed = isPlainObject(opts.seed) ? opts.seed : null;
  const id = isPlainObject(opts.identity) ? opts.identity : {};
  const R = Number.isFinite(opts.R) ? opts.R : isIntLike(own?.round) ? own.round : null;
  const pick = (k, dflt) => (id[k] !== undefined ? id[k] : dflt);
  const rev0 = own
    ? isIntLike(own.rev)
      ? own.rev
      : 0
    : seed?.kind === "cleared" && isIntLike(seed.rev)
      ? seed.rev
      : 0;
  const locks =
    opts.locks !== undefined
      ? normalizeLocks(opts.locks)
      : pruneExpiredLocks(normalizeLocks(base?.locks), Number.isFinite(R) ? R : NaN);
  const meta = {
    v: META_V2,
    pipeline: "v7",
    rev: rev0,
    floor_uid: pick("floorUid", own?.floor_uid ?? seed?.floor_uid ?? null),
    base_uid: pick("baseUid", base?.floor_uid ?? null),
    round: R,
    body_hash: pick("bodyHash", runSrc?.body_hash ?? null),
    raw_hash: pick("rawHash", runSrc?.raw_hash ?? null),
    send_date: pick("sendDate", runSrc?.send_date ?? null),
    swipe_id: pick("swipeId", runSrc?.swipe_id ?? null),
    locks,
    lock_ops: opts.lockOps !== undefined ? arrayOr(opts.lockOps, []) : arrayOr(own?.lock_ops, []),
    overlay: plainOr(own?.overlay, {}),
    rows: plainOr(base?.rows, {}),
    evicted: plainOr(base?.evicted, {}),
    dropped: [],
    changes_src: {},
    oplog: arrayOr(own?.oplog, []),
    ts: plainOr(base?.ts, {}),
    incomplete: plainOr(base?.incomplete, {}),
    derive_notes: [],
    pending_delete: arrayOr(base?.pending_delete, []),
    at: opts.now ?? null,
  };
  const origin = own ? (own.origin !== undefined ? clone(own.origin) : undefined) : originFromSeed(seed, opts.now);
  if (origin !== undefined) meta.origin = origin;
  if (runSrc) {
    for (const k of RUN_INFO_FIELDS) if (runSrc[k] !== undefined) meta[k] = clone(runSrc[k]);
  }
  return meta;
}

// ------------------------------------------------------------------ 轮次

// 血统底座的轮次(D0 六 4,D4 零 4):底座是可信 v7 楼取其 round;v6 楼与旧楼夹在中间时,沿血统找最近的
// 可信 v7 楼,加上其后(含底座)的自有快照楼数;没有任何 v7 楼时按 [0, baseIdx] 内的自有快照楼计数。
// baseIdx 为 -1(本聊天第一次抽取)时为 0。classify 为 classifySlot 的替身函数,或 {bodyOf} 选项
export function computeBaseRound(chat, baseIdx, classify) {
  if (!Array.isArray(chat) || !Number.isInteger(baseIdx) || baseIdx < 0) return 0;
  const cls =
    typeof classify === "function"
      ? classify
      : (c, i, s) => classifySlot(c, i, s, isPlainObject(classify) ? classify : {});
  let count = 0;
  for (let j = Math.min(baseIdx, chat.length - 1); j >= 0; j--) {
    const m = chat[j];
    if (!m || typeof m !== "object" || m.is_user === true) continue;
    const sid = currentSwipeId(m);
    const c = cls(chat, j, sid);
    if (!c || c.kind !== "own") continue;
    if (c.trustedV7) {
      const r = varsAt(m, sid)?.grudge_data?.$meta?.round;
      if (isIntLike(r)) return r + count;
    }
    count++;
  }
  return count;
}

// ------------------------------------------------------------------ 比较与上限

function pickCompare(meta) {
  const m = isPlainObject(meta) ? meta : {};
  const out = {};
  for (const k of COMPARE_META_FIELDS) out[k] = m[k] === undefined ? null : m[k];
  return out;
}

// 比较集合(D4 十三 2):stableJson({biz: 业务视图, meta: 比较字段});biz 不给时只比元数据部分
export function metaCompareKey(meta, biz) {
  return stableJson(biz === undefined ? { meta: pickCompare(meta) } : { biz, meta: pickCompare(meta) });
}

// 整份 grudge_data(带 $meta)的比较集合
export function snapshotCompareKey(data) {
  if (!isPlainObject(data)) return metaCompareKey(null, {});
  return metaCompareKey(data.$meta, toStatusView(data));
}

// 修订号判定用的键:业务视图与 REV_META_FIELDS
export function revCompareKey(meta, biz) {
  const m = isPlainObject(meta) ? meta : {};
  const out = {};
  for (const k of REV_META_FIELDS) out[k] = m[k] === undefined ? null : m[k];
  return stableJson({ biz: biz ?? null, meta: out });
}

// 单条操作日志超过字节上限时只存路径清单并置 big(面板标"值过大不可撤销",评审 R2-m4)
function shrinkOplogEntry(e) {
  const ops = Array.isArray(e?.ops) ? e.ops.map((o) => ({ k: o?.k ?? null })) : [];
  return { ...e, ops, big: true };
}

// 各列表上限(D4 十九、D0 五(五)):dropped 60、每模块 evicted 10(新的在前)、pending_delete 20(丢最旧)、
// derive_notes 60、oplog 30 条且总字节不超过 32KB(丢最旧;单条超限只存路径清单)。返回新对象,不改入参
export function capMetaLists(meta) {
  if (!isPlainObject(meta)) return meta;
  const out = { ...meta };
  if (Array.isArray(out.dropped) && out.dropped.length > META_CAPS.DROPPED_CAP) {
    // 超出时优先留覆盖层重放失败(面板要据此"移除该覆盖")与计入类,再留策略类;留下的保持原有先后
    const rank = (d) => (d?.code === "overlay_conflict" ? 0 : d?.policy ? 2 : 1);
    const keep = out.dropped
      .map((d, i) => ({ i, r: rank(d) }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .slice(0, META_CAPS.DROPPED_CAP)
      .map((x) => x.i)
      .sort((a, b) => a - b);
    out.dropped = keep.map((i) => out.dropped[i]);
  }
  if (Array.isArray(out.derive_notes) && out.derive_notes.length > META_CAPS.DERIVE_NOTES_CAP) {
    out.derive_notes = out.derive_notes.slice(0, META_CAPS.DERIVE_NOTES_CAP);
  }
  if (isPlainObject(out.evicted)) {
    const ev = {};
    for (const [m, list] of Object.entries(out.evicted)) {
      ev[m] = Array.isArray(list) ? list.slice(0, META_CAPS.EVICTED_CAP) : list;
    }
    out.evicted = ev;
  }
  if (Array.isArray(out.pending_delete) && out.pending_delete.length > META_CAPS.PENDING_DELETE_CAP) {
    out.pending_delete = out.pending_delete.slice(out.pending_delete.length - META_CAPS.PENDING_DELETE_CAP);
  }
  if (Array.isArray(out.oplog)) {
    let log = out.oplog.map((e) => (jsonBytes(e) > META_CAPS.OPLOG_BYTES ? shrinkOplogEntry(e) : e));
    if (log.length > META_CAPS.OPLOG_CAP) log = log.slice(log.length - META_CAPS.OPLOG_CAP);
    let total = log.reduce((s, e) => s + jsonBytes(e), 0);
    while (log.length > 1 && total > META_CAPS.OPLOG_BYTES) {
      total -= jsonBytes(log[0]);
      log = log.slice(1);
    }
    out.oplog = log;
  }
  return out;
}

// $meta 体积分项(快照体积告警只计业务数据,$meta 单独上报与显示,评审 R2-m4)
export function metaBytes(meta) {
  if (!isPlainObject(meta)) return { total: 0, overlay: 0, oplog: 0 };
  return { total: jsonBytes(meta), overlay: jsonBytes(meta.overlay ?? {}), oplog: jsonBytes(meta.oplog ?? []) };
}
