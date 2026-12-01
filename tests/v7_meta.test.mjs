// v7 楼级元数据单测(D10 一 9)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_meta.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  META_V2,
  META_CAPS,
  newFloorUid,
  FLOOR_UID_RE,
  allocateFloorUid,
  inheritMeta,
  originFromSeed,
  carriableOverlayCount,
  originOverlayCount,
  isAddDelMark,
  addTokenOf,
  buildLockSet,
  buildRenameMap,
  replayLockOps,
  pruneExpiredLocks,
  renameEntriesOf,
  mergeRenameEntries,
  applyRenames,
  renameKeysMulti,
  compressLockOps,
  computeBaseRound,
  metaCompareKey,
  snapshotCompareKey,
  revCompareKey,
  capMetaLists,
  metaBytes,
} from "../scripts/v7/meta.js";
import { clearLineageCache } from "../scripts/v7/lineage.js";
import { encodePathKey } from "../scripts/v7/paths.js";

const RK = (root, name) => encodePathKey([root, name], null, { entityOp: "rename" });

function ai(data, extra = {}) {
  const v = {};
  if (data !== undefined) v.grudge_data = data;
  if (extra.seed) v.grudge_seed = extra.seed;
  return { is_user: false, mes: extra.mes ?? "占位", swipe_id: 0, swipes: [extra.mes ?? "占位"], swipe_info: [{}], variables: [v] };
}
function user() {
  return { is_user: true, mes: "u", swipe_id: 0, swipes: ["u"], variables: [{}] };
}

test("newFloorUid:f + 12 位小写十六进制,每次不同", () => {
  const a = newFloorUid();
  const b = newFloorUid();
  assert.match(a, /^f[0-9a-f]{12}$/);
  assert.match(b, FLOOR_UID_RE);
  assert.notEqual(a, b);
});

test("allocateFloorUid:本槽可信 uid → 同消息其他格 → 本槽种子 → 新生成", () => {
  clearLineageCache();
  const own = ai({ 世界: { 百科: "一" }, $meta: { floor_uid: "f000000000001" } });
  assert.deepEqual(allocateFloorUid([own], 0, 0), { uid: "f000000000001", from: "own" });
  const sib = {
    is_user: false, mes: "新", swipe_id: 1, swipes: ["旧", "新"], swipe_info: [{}, {}],
    variables: [{ grudge_data: { 世界: { 百科: "二" }, $meta: { floor_uid: "f000000000002" } } }, {}],
  };
  assert.deepEqual(allocateFloorUid([sib], 0, 1), { uid: "f000000000002", from: "sibling" });
  const seeded = ai(undefined, { seed: { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "f000000000003", rev: 1 } });
  assert.deepEqual(allocateFloorUid([seeded], 0, 0), { uid: "f000000000003", from: "seed" });
  const fresh = allocateFloorUid([ai(undefined)], 0, 0);
  assert.equal(fresh.from, "new");
  assert.match(fresh.uid, FLOOR_UID_RE);
});

test("inheritMeta:继承、本楼、本楼保留三类字段分离;重提取时 overlay、oplog、origin、lock_ops 保留", () => {
  const base = {
    floor_uid: "f00000000000b",
    round: 4,
    locks: { "世界.天气": { scope: "field", until_round: null, at_round: 1, at: "t" }, "世界.时间": { scope: "field", until_round: 3 } },
    rows: { 势力簿: { 甲: { born: 1, touched: 2 } } },
    evicted: { 势力簿: [{ key: "乙" }] },
    ts: { "世界.天气": { t: "占位", r: 1 } },
    incomplete: { "女性角色.甲": ["基本设定"] },
    pending_delete: [{ k: "女性角色.丙" }],
    overlay: { 基座: {} },
    oplog: [{ id: "基座" }],
    dropped: [{ code: "x" }],
    changes_src: { a: "m" },
    derive_notes: [{ what: "x" }],
    model: "占位模型",
  };
  const own = {
    floor_uid: "f00000000000c",
    rev: 7,
    round: 5,
    overlay: { "世界.天气": { v: "晴", src: "你" } },
    lock_ops: [{ k: "世界.天气", op: "lock" }],
    oplog: [{ id: "op1" }],
    origin: { kind: "swipe", carried: false },
    dropped: [{ code: "旧" }],
    model: "旧模型",
    raw_hash: "旧哈希",
  };
  const snapB = JSON.stringify(base);
  const snapO = JSON.stringify(own);
  const m = inheritMeta(base, own, { R: 5, identity: { rawHash: "新哈希", bodyHash: "b", sendDate: "sd", swipeId: 0 }, now: "占位时刻" });
  assert.equal(JSON.stringify(base), snapB);
  assert.equal(JSON.stringify(own), snapO);
  assert.equal(m.v, META_V2);
  assert.equal(m.pipeline, "v7");
  assert.equal(m.round, 5);
  // 继承
  assert.deepEqual(Object.keys(m.locks), ["世界.天气"], "过期锁在继承时剔除");
  assert.deepEqual(m.rows, base.rows);
  assert.notEqual(m.rows, base.rows, "深拷贝");
  assert.deepEqual(m.evicted, base.evicted);
  assert.deepEqual(m.ts, base.ts);
  assert.deepEqual(m.incomplete, base.incomplete);
  assert.deepEqual(m.pending_delete, base.pending_delete);
  // 本楼
  assert.deepEqual(m.dropped, []);
  assert.deepEqual(m.changes_src, {});
  assert.deepEqual(m.derive_notes, []);
  assert.equal(m.base_uid, "f00000000000b");
  assert.equal(m.raw_hash, "新哈希");
  assert.equal(m.model, undefined, "抽取的运行信息由 runner 另写");
  assert.equal(m.at, "占位时刻");
  // 本楼保留
  assert.equal(m.floor_uid, "f00000000000c");
  assert.equal(m.rev, 7);
  assert.deepEqual(m.overlay, own.overlay);
  assert.deepEqual(m.lock_ops, own.lock_ops);
  assert.deepEqual(m.oplog, own.oplog);
  assert.deepEqual(m.origin, own.origin);
  // 直接提交沿用运行信息
  const d = inheritMeta(own, own, { keepRunInfo: true });
  assert.equal(d.model, "旧模型");
  assert.equal(d.raw_hash, "旧哈希");
});

test("inheritMeta:没有自有快照时由种子补 floor_uid 与 origin;cleared 种子沿用 rev", () => {
  const seed = {
    v: 2, pipeline: "v7", kind: "swipe", floor_uid: "f00000000000d", rev: 3,
    origin: { from_floor_uid: "f00000000000d", from_swipe: 0, overlay_copy: { 甲: { v: 1 } }, at: "s" },
  };
  const m = inheritMeta(null, null, { R: 2, seed });
  assert.equal(m.floor_uid, "f00000000000d");
  assert.equal(m.rev, 0);
  assert.equal(m.origin.kind, "swipe");
  assert.equal(m.origin.overlay_count, 1);
  assert.equal(m.origin.carried, false);
  assert.deepEqual(m.origin.overlay_copy, { 甲: { v: 1 } });
  const cleared = inheritMeta(null, null, { R: 2, seed: { v: 2, pipeline: "v7", kind: "cleared", floor_uid: "f00000000000e", rev: 5 } });
  assert.equal(cleared.rev, 5);
  assert.equal(cleared.origin, undefined);
  assert.equal(originFromSeed({ kind: "cleared" }), undefined);
});

test("replayLockOps 与 pruneExpiredLocks:加锁、解锁、改到期;过期剔除", () => {
  const locks = {};
  replayLockOps(locks, [
    { k: "a", op: "lock", scope: "field", until_round: 5 },
    { k: "b", op: "lock", scope: "row" },
    { k: "a", op: "expiry", until_round: 9 },
    { k: "b", op: "unlock" },
    { k: "c", op: "expiry", until_round: 1 },
  ], 3);
  assert.deepEqual(locks, { a: { scope: "field", until_round: 9, at_round: 3, at: null } });
  assert.deepEqual(Object.keys(pruneExpiredLocks({ a: { until_round: 2 }, b: { until_round: 3 }, c: { until_round: null } }, 3)), ["b", "c"]);
});

test("buildLockSet:锁源的锁 + 被跳过的 cleared 种子 lock_ops + 目标槽自有快照的 lock_ops;过期剔除", () => {
  const r = buildLockSet({
    lockSourceMeta: { locks: { 源锁: { scope: "field", until_round: null }, 过期: { scope: "field", until_round: 3 } } },
    skippedSeeds: [
      { kind: "cleared", floor_uid: "f1", lock_ops: [{ k: "清锁", op: "lock", scope: "field" }, { k: "源锁", op: "unlock" }] },
      { kind: "swipe", floor_uid: "f2", lock_ops: [{ k: "不收", op: "lock" }] },
    ],
    ownMeta: { lock_ops: [{ k: "本锁", op: "lock", scope: "row", until_round: 9 }], overlay: {} },
    R: 4,
  });
  assert.deepEqual(Object.keys(r.locks).sort(), ["本锁", "清锁"].sort());
  assert.deepEqual(r.lockOpsOut, [{ k: "本锁", op: "lock", scope: "row", until_round: 9 }]);
  assert.equal(r.notes.length, 1);
});

test("buildLockSet:目标槽只有 swipe 种子时,种子锁中不在结果里的转写为本槽 lock_ops", () => {
  const r = buildLockSet({
    lockSourceMeta: { locks: { 共有: { scope: "field", until_round: null } } },
    seed: { kind: "swipe", floor_uid: "f3", locks: { 共有: { scope: "row" }, 种子锁: { scope: "field", until_round: 8, at_round: 2, at: "t" } } },
    R: 4,
  });
  assert.deepEqual(r.lockOpsOut, [{ k: "种子锁", op: "lock", scope: "field", until_round: 8, at_round: 2, at: "t" }]);
  assert.equal(r.locks.共有.scope, "field", "结果里已有的锁不被种子覆盖");
  assert.ok(r.locks.种子锁);
});

test("buildLockSet:目标槽只有 cleared 种子(清空后对这一楼重新提取),lock_ops 按原顺序重放并原样转写", () => {
  const ops = [{ k: "甲", op: "lock", scope: "field" }, { k: "源", op: "unlock" }, { k: "乙", op: "lock", scope: "row" }];
  const r = buildLockSet({
    lockSourceMeta: { locks: { 源: { scope: "field" } } },
    seed: { kind: "cleared", floor_uid: "f4", rev: 3, lock_ops: ops },
    R: 5,
  });
  assert.deepEqual(Object.keys(r.locks).sort(), ["乙", "甲"]);
  assert.deepEqual(r.lockOpsOut, ops);
  assert.notEqual(r.lockOpsOut, ops);
});

test("buildRenameMap:按写入先后,链式改名取最终名", () => {
  const overlay = {
    [RK("女性角色", "甲")]: { v: { to: "乙", addAlias: true }, src: "你", rev: 1 },
    [RK("女性角色", "乙")]: { v: { to: "丙", addAlias: false }, src: "你", rev: 2 },
    "女性角色.丙.穿着": { v: "衣", src: "你", rev: 2 },
  };
  const m = buildRenameMap(overlay);
  assert.equal(m.get("女性角色.甲"), "女性角色.丙");
  assert.equal(m.get("女性角色.乙"), "女性角色.丙");
  assert.equal(m.size, 2);
  const entries = renameEntriesOf(overlay);
  assert.deepEqual(entries.map((e) => [e.from, e.to]), [["甲", "乙"], ["乙", "丙"]]);
  assert.equal(buildLockSet({ overlay, R: 1 }).renameMap.size, 2);
});

test("applyRenames:新键在原位置;addAlias 追加别称且不重复;ts、rows、incomplete 的键同步改名;不改输入", () => {
  const data = {
    女性角色: { 前: { 基本设定: "a" }, 甲: { 基本设定: "b", 别称: ["阿甲"] }, 后: { 基本设定: "c" } },
    势力簿: { 旧会: { 描述: "d" } },
  };
  const ts = { "女性角色.甲.穿着": { t: "x", r: 1 }, "女性角色.甲甲.穿着": { t: "y", r: 1 } };
  const rows = { 势力簿: { 前行: {}, 旧会: { born: 1 }, 后行: {} } };
  const incomplete = { "女性角色.甲": ["基本设定"] };
  const snap = JSON.stringify({ data, ts, rows, incomplete });
  const overlay = {
    [RK("女性角色", "甲")]: { v: { to: "乙", addAlias: true }, src: "你", rev: 1 },
    [RK("势力簿", "旧会")]: { v: { to: "新会", addAlias: true }, src: "你", rev: 1 },
  };
  const res = applyRenames(data, overlay, { ts, rows, incomplete });
  assert.equal(JSON.stringify({ data, ts, rows, incomplete }), snap, "不改输入对象");
  assert.deepEqual(Object.keys(res.data.女性角色), ["前", "乙", "后"]);
  assert.deepEqual(res.data.女性角色.乙.别称, ["阿甲", "甲"]);
  assert.deepEqual(res.data.势力簿, { 新会: { 描述: "d" } }, "模块行没有别称");
  assert.deepEqual(Object.keys(res.ts), ["女性角色.乙.穿着", "女性角色.甲甲.穿着"], "只改旧键本身与旧键加句点开头的键");
  assert.deepEqual(Object.keys(res.rows.势力簿), ["前行", "新会", "后行"]);
  assert.deepEqual(res.incomplete, { "女性角色.乙": ["基本设定"] });
  assert.equal(res.applied.length, 2);
  assert.equal(res.applied[0].src, "你");
  // 别称里已有旧名时不重复
  const again = applyRenames({ 女性角色: { 甲: { 别称: ["甲"] } } }, overlay);
  assert.deepEqual(again.data.女性角色.乙.别称, ["甲"]);
});

test("applyRenames:链式改名依次应用得到最终名;旧键不在而新键在视为已应用;并存或都不存在记冲突;未启用模块跳过", () => {
  const chain = applyRenames(
    { 女性角色: { 甲: { 基本设定: "a" } } },
    [
      { root: "女性角色", from: "甲", to: "乙", addAlias: false, src: "你" },
      { root: "女性角色", from: "乙", to: "丙", addAlias: false, src: "你" },
    ],
  );
  assert.deepEqual(Object.keys(chain.data.女性角色), ["丙"]);
  const done = applyRenames({ 女性角色: { 乙: {} } }, { [RK("女性角色", "甲")]: { v: { to: "乙" } } });
  assert.equal(done.applied.length, 0);
  assert.equal(done.conflicts.length, 0);
  assert.equal(done.skipped[0].reason, "already_applied");
  const both = applyRenames({ 女性角色: { 甲: { a: 1 }, 乙: { b: 1 } } }, { [RK("女性角色", "甲")]: { v: { to: "乙" } } });
  assert.equal(both.conflicts[0].reason, "both_exist");
  assert.deepEqual(both.data.女性角色, { 甲: { a: 1 }, 乙: { b: 1 } }, "不移动、不合并");
  const none = applyRenames({ 女性角色: {} }, { [RK("女性角色", "甲")]: { v: { to: "乙" } } });
  assert.equal(none.conflicts[0].reason, "none_exist");
  const off = applyRenames({ 地点簿: { 旧: {} } }, { [RK("地点簿", "旧")]: { v: { to: "新" } } }, { activeModules: [] });
  assert.deepEqual(off.data, { 地点簿: { 旧: {} } });
  assert.equal(off.skipped[0].reason, "module_disabled");
});

test("computeBaseRound:可信 v7 底座取其 round;v6 与旧楼夹在中间时补算;没有 v7 楼时按自有快照楼计数", () => {
  clearLineageCache();
  const v7 = (n, uid) => ai({ 世界: { 百科: "v7" + n }, $meta: { floor_uid: uid, round: n } });
  const v6 = (n) => ai({ 世界: { 百科: "v6" + n } });
  const chat = [v6(1), user(), v7(5, "f00000000aa01"), user(), v6(2), user(), v6(3), user(), ai(undefined)];
  assert.equal(computeBaseRound(chat, 2), 5);
  assert.equal(computeBaseRound(chat, 4), 6);
  assert.equal(computeBaseRound(chat, 6), 7);
  const pure = [v6(1), user(), v6(2), user(), v6(3)];
  assert.equal(computeBaseRound(pure, 4), 3);
  assert.equal(computeBaseRound(pure, -1), 0);
  // 自定义判定函数
  assert.equal(computeBaseRound(pure, 4, () => ({ kind: "none" })), 0);
});

test("metaCompareKey:排除用量、模型、尝试、结束原因、缓存、思考、send_date、swipe_id、dropped、changes_src、derive_notes、oplog、static_hash、at、rev", () => {
  const m = { round: 3, floor_uid: "f1", rows: {}, locks: {}, raw_hash: "h", body_hash: "b" };
  const k = metaCompareKey(m, { 世界: {} });
  const noisy = {
    ...m, usage: { a: 1 }, model: "x", attempts: 2, format_attempt: 2, finish_reason: "stop", cache_hit: true,
    thinking_sent: "off", send_date: "sd", swipe_id: 3, dropped: [1], changes_src: { a: "m" }, derive_notes: [1],
    oplog: [1], static_hash: "s", at: "t", rev: 9,
  };
  assert.equal(metaCompareKey(noisy, { 世界: {} }), k);
  for (const [f, v] of [["rows", { a: {} }], ["locks", { a: {} }], ["raw_hash", "h2"], ["round", 4], ["overlay", { a: 1 }], ["origin", { a: 1 }], ["base_uid", "f2"]]) {
    assert.notEqual(metaCompareKey({ ...m, [f]: v }, { 世界: {} }), k, f);
  }
  assert.notEqual(metaCompareKey(m, { 世界: { 百科: "x" } }), k, "业务视图参与比较");
  assert.equal(snapshotCompareKey({ 世界: {}, $meta: noisy }), k);
  // 修订号判定不看哈希
  assert.equal(revCompareKey({ ...m, raw_hash: "另" }, { 世界: {} }), revCompareKey(m, { 世界: {} }));
  assert.notEqual(revCompareKey({ ...m, rows: { a: {} } }, { 世界: {} }), revCompareKey(m, { 世界: {} }));
});

test("capMetaLists:dropped、evicted、pending_delete、oplog 的条数与字节上限;单条超限只存路径清单并标 big", () => {
  const meta = {
    dropped: Array.from({ length: 70 }, (_v, i) => ({ code: "x", line: i })),
    evicted: { 势力簿: Array.from({ length: 12 }, (_v, i) => ({ key: "k" + i })) },
    pending_delete: Array.from({ length: 25 }, (_v, i) => ({ k: "p" + i })),
    oplog: Array.from({ length: 35 }, (_v, i) => ({ id: "o" + i, ops: [{ k: "a", b: "x", a: "y" }] })),
  };
  const out = capMetaLists(meta);
  assert.equal(meta.dropped.length, 70, "不改入参");
  assert.equal(out.dropped.length, META_CAPS.DROPPED_CAP);
  assert.equal(out.dropped[0].line, 0);
  assert.equal(out.evicted.势力簿.length, META_CAPS.EVICTED_CAP);
  assert.equal(out.evicted.势力簿[0].key, "k0", "新的在前,保留最前面的");
  assert.equal(out.pending_delete.length, META_CAPS.PENDING_DELETE_CAP);
  assert.equal(out.pending_delete[0].k, "p5", "丢最旧的");
  assert.equal(out.oplog.length, META_CAPS.OPLOG_CAP);
  assert.equal(out.oplog[0].id, "o5");
  // 字节上限
  const big = "字".repeat(12000);
  const bytes = capMetaLists({ oplog: [
    { id: "a", ops: [{ k: "x", b: big.slice(0, 4000), a: "" }] },
    { id: "b", ops: [{ k: "y", b: big.slice(0, 4000), a: "" }] },
    { id: "c", ops: [{ k: "z", b: big.slice(0, 4000), a: "" }] },
  ] });
  assert.deepEqual(bytes.oplog.map((e) => e.id), ["b", "c"], "总字节超过 32KB 丢最旧的");
  const huge = capMetaLists({ oplog: [{ id: "h", ops: [{ k: "q", b: big, a: big }] }] });
  assert.equal(huge.oplog[0].big, true);
  assert.deepEqual(huge.oplog[0].ops, [{ k: "q" }]);
  assert.ok(metaBytes({ overlay: { a: 1 }, oplog: [] }).total > 0);
});

// ================================================================== 核验修复(第 1 轮)

test("renameEntriesOf 按首次写入(插入序)排列,不按 rev;buildRenameMap 不按名字跟链,名字被重用的两次改名不串起来", () => {
  // 先 甲→B(之后链式更新为 D,rev 被刷成最新),再 乙→甲
  const overlay = {
    [RK("女性角色", "甲")]: { v: { to: "D", addAlias: false }, src: "你", rev: 4 },
    [RK("女性角色", "乙")]: { v: { to: "甲", addAlias: false }, src: "你", rev: 3 },
  };
  assert.deepEqual(renameEntriesOf(overlay).map((e) => [e.from, e.to]), [["甲", "D"], ["乙", "甲"]]);
  const m = buildRenameMap(overlay);
  assert.equal(m.get("女性角色.甲"), "女性角色.D");
  assert.equal(m.get("女性角色.乙"), "女性角色.甲", "模型写旧名 乙 落到原 乙 的现名 甲");
  assert.equal(m.size, 2);
  // 同一批的 甲→B、乙→甲(B 还没有再改)
  const m2 = buildRenameMap({
    [RK("女性角色", "甲")]: { v: { to: "B" }, rev: 1 },
    [RK("女性角色", "乙")]: { v: { to: "甲" }, rev: 2 },
  });
  assert.equal(m2.get("女性角色.乙"), "女性角色.甲");
  assert.equal(m2.get("女性角色.甲"), "女性角色.B");
});

test("mergeRenameEntries:外来的逐步改名清单按先后串成原始名 → 最终名,记下中间名与各步追加的别称;链回原名的丢掉", () => {
  const steps = [
    { root: "女性角色", from: "甲", to: "临时", addAlias: true },
    { root: "女性角色", from: "乙", to: "甲", addAlias: false },
    { root: "女性角色", from: "临时", to: "乙", addAlias: true },
    { root: "女性角色", from: "丙", to: "丁" },
    { root: "女性角色", from: "丁", to: "丙" },
  ];
  const merged = mergeRenameEntries(renameEntriesOf(steps));
  assert.deepEqual(merged.map((e) => [e.from, e.to, e.names, e.aliasNames]), [
    ["甲", "乙", ["临时"], ["甲", "临时"]],
    ["乙", "甲", [], []],
  ]);
});

test("applyRenames 整组同时应用:交换两个名字;先把甲改走再把乙改成甲与写入次序无关;目标被占时连带重判;两条改到同一新键", () => {
  const data = { 女性角色: { 甲: { a: 1 }, 乙: { b: 1 }, 丙: { c: 1 } } };
  const snap = JSON.stringify(data);
  const swap = applyRenames(
    data,
    { [RK("女性角色", "甲")]: { v: { to: "乙" }, rev: 3 }, [RK("女性角色", "乙")]: { v: { to: "甲" }, rev: 2 } },
    { ts: { "女性角色.甲.穿着": { t: "x", r: 1 }, "女性角色.乙.穿着": { t: "y", r: 1 } }, rows: {}, incomplete: { "女性角色.甲": ["基本设定"] } },
  );
  assert.equal(JSON.stringify(data), snap, "不改输入");
  assert.deepEqual(Object.keys(swap.data.女性角色), ["乙", "甲", "丙"], "各自在原位置");
  assert.deepEqual(swap.data.女性角色, { 乙: { a: 1 }, 甲: { b: 1 }, 丙: { c: 1 } });
  assert.deepEqual(swap.ts, { "女性角色.乙.穿着": { t: "x", r: 1 }, "女性角色.甲.穿着": { t: "y", r: 1 } });
  assert.deepEqual(swap.incomplete, { "女性角色.乙": ["基本设定"] });
  assert.equal(swap.conflicts.length, 0);
  assert.equal(swap.applied.length, 2);
  // 乙→甲 写在 甲→B 之后,覆盖层插入序里 乙 的条目反而在前:结果相同
  const vacate = applyRenames(data, { [RK("女性角色", "乙")]: { v: { to: "甲" }, rev: 2 }, [RK("女性角色", "甲")]: { v: { to: "B" }, rev: 1 } });
  assert.deepEqual(vacate.data.女性角色, { B: { a: 1 }, 甲: { b: 1 }, 丙: { c: 1 } });
  // 甲→丙 的目标被本组之外的条目占着:冲突;依赖它腾出 甲 的 乙→甲 随之冲突,都不移动
  const blocked = applyRenames(data, { [RK("女性角色", "甲")]: { v: { to: "丙" }, rev: 1 }, [RK("女性角色", "乙")]: { v: { to: "甲" }, rev: 2 } });
  assert.deepEqual(blocked.data.女性角色, data.女性角色);
  assert.deepEqual(blocked.conflicts.map((c) => [c.from, c.reason]), [["甲", "both_exist"], ["乙", "both_exist"]]);
  const taken = applyRenames(data, { [RK("女性角色", "甲")]: { v: { to: "丁" }, rev: 1 }, [RK("女性角色", "乙")]: { v: { to: "丁" }, rev: 2 } });
  assert.deepEqual(Object.keys(taken.data.女性角色), ["丁", "乙", "丙"]);
  assert.deepEqual(taken.conflicts.map((c) => [c.from, c.reason]), [["乙", "target_taken"]]);
  // 多键同时改前缀
  assert.deepEqual(
    renameKeysMulti({ "女性角色.甲.x": 1, "女性角色.乙": 2, "女性角色.甲乙.x": 3 }, new Map([["女性角色.甲", "女性角色.乙"], ["女性角色.乙", "女性角色.甲"]])),
    { "女性角色.乙.x": 1, "女性角色.甲": 2, "女性角色.甲乙.x": 3 },
  );
});

test("compressLockOps:按键只留最终效果,各键按首次出现排列,重放结果不变", () => {
  const ops = [
    { k: "甲", op: "lock", scope: "field", until_round: null, at_round: 1 },
    { k: "乙", op: "unlock" },
    { k: "甲", op: "expiry", until_round: 9 },
    { k: "丙", op: "expiry", until_round: 5 },
    { k: "乙", op: "lock", scope: "row", until_round: null },
    { k: "丁", op: "lock", scope: "field" },
    { k: "丁", op: "unlock" },
    { k: "丁", op: "expiry", until_round: 3 },
    { k: "丙", op: "expiry", until_round: 7 },
  ];
  const out = compressLockOps(ops);
  assert.deepEqual(out, [
    { k: "甲", op: "lock", scope: "field", until_round: 9, at_round: 1 },
    { k: "乙", op: "lock", scope: "row", until_round: null },
    { k: "丙", op: "expiry", until_round: 7 },
    { k: "丁", op: "unlock" },
  ]);
  const inherited = () => ({
    乙: { scope: "field", until_round: null, at_round: 0, at: null },
    丙: { scope: "field", until_round: null, at_round: 0, at: null },
    丁: { scope: "field", until_round: null, at_round: 0, at: null },
  });
  assert.deepEqual(replayLockOps(inherited(), out, 4), replayLockOps(inherited(), ops, 4));
  assert.deepEqual(compressLockOps(out), out, "幂等");
});

test("capMetaLists:dropped 超出上限时优先留 overlay_conflict 与计入类,留下的保持原有先后", () => {
  const dropped = [];
  for (let i = 0; i < 70; i++) dropped.push({ code: "名称无出处", policy: true, counted: false, i });
  dropped.push({ code: "overlay_conflict", policy: false, counted: true, i: 70 });
  dropped.push({ code: "locked", policy: false, counted: true, i: 71 });
  const c = capMetaLists({ dropped });
  assert.equal(c.dropped.length, META_CAPS.DROPPED_CAP);
  assert.deepEqual(c.dropped.map((d) => d.i), [...Array.from({ length: 58 }, (_x, i) => i), 70, 71]);
});

test("inheritMeta:直接提交落在 legacy 旧楼上时运行信息与哈希取自原有的 P1 $meta(runInfoFrom);抽取不带", () => {
  const p1 = { v: 1, body_hash: "占位哈希", model: "占位模型", usage: { prompt_tokens: 1 }, finish_reason: "stop", attempts: 2 };
  const m = inheritMeta(null, null, { R: 3, keepRunInfo: true, runInfoFrom: p1, identity: { floorUid: "f000000000001" } });
  assert.equal(m.model, "占位模型");
  assert.deepEqual(m.usage, { prompt_tokens: 1 });
  assert.equal(m.finish_reason, "stop");
  assert.equal(m.attempts, 2);
  assert.equal(m.body_hash, "占位哈希");
  const withId = inheritMeta(null, null, { R: 3, keepRunInfo: true, runInfoFrom: p1, identity: { bodyHash: "新哈希" } });
  assert.equal(withId.body_hash, "新哈希", "identity 给出时以它为准");
  const ext = inheritMeta(null, null, { R: 3, keepRunInfo: false, runInfoFrom: p1 });
  assert.equal(ext.model, undefined);
  assert.equal(ext.body_hash, null);
});

test("buildLockSet:swipe 种子的锁缺 at_round 时按本轮补上,与重放口径一致", () => {
  const r = buildLockSet({ seed: { kind: "swipe", floor_uid: "f4", locks: { 种子锁: { scope: "field" } } }, R: 5 });
  assert.deepEqual(r.lockOpsOut, [{ k: "种子锁", op: "lock", scope: "field", until_round: null, at_round: 5 }]);
  assert.equal(r.locks.种子锁.at_round, 5);
  assert.deepEqual(replayLockOps({}, r.lockOpsOut, 5).种子锁, r.locks.种子锁);
});

test("覆盖层的公共判定:删除标记的 #add 不算可带入的手改;~n 后缀只作区分;origin 与种子按副本重数", () => {
  const ov = {
    "世界.天气": { v: "值甲", del: false },
    "世界.环境设定#add:TOK_A": { v: null, del: true },
    "世界.环境设定#add:TOK_A~2": { v: "值乙", del: false },
    "世界.社会事件": { v: null, del: true },
    "女性角色.甲#rename": { v: { to: "乙", addAlias: true }, del: false },
  };
  assert.equal(isAddDelMark("世界.环境设定#add:TOK_A", ov["世界.环境设定#add:TOK_A"]), true);
  assert.equal(isAddDelMark("世界.社会事件", ov["世界.社会事件"]), false, "字段删除不是新增项的删除标记");
  assert.equal(addTokenOf("TOK_A~2"), "TOK_A");
  assert.equal(addTokenOf("TOK_A"), "TOK_A");
  assert.equal(carriableOverlayCount(ov), 4);
  assert.equal(carriableOverlayCount(null), 0);
  assert.equal(originOverlayCount({ overlay_count: 5, overlay_copy: ov }), 4, "有副本按副本重数");
  assert.equal(originOverlayCount({ overlay_count: 2, overlay_copy: {} }), 2, "副本为空取记下的条数");
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "f00000000000d", rev: 1, origin: { overlay_count: 5, overlay_copy: ov } };
  assert.equal(originFromSeed(seed).overlay_count, 4);
});

test("覆盖层的公共判定只有一份实现:meta 转出的就是 paths 里的函数(gen_lifecycle 直接取 paths 的)", async () => {
  const paths = await import("../scripts/v7/paths.js");
  assert.equal(carriableOverlayCount, paths.carriableOverlayCount);
  assert.equal(isAddDelMark, paths.isAddDelMark);
  assert.equal(addTokenOf, paths.addTokenOf);
});
