// v7 格归属判定与血统底座单测(D10 一 11)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_lineage.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  hasBusiness,
  varsAt,
  classifySlot,
  findLineageBase,
  latestStatusFloor,
  readOwnSnapshot,
  readSeed,
  collectSkippedSeeds,
  floorFingerprint,
  businessHash,
  findLockSource,
  siblingTrustedUid,
  clearLineageCache,
  slotBody,
  slotSendDate,
} from "../scripts/v7/lineage.js";
import { hashText, normalizeFloorBody } from "../scripts/utils.js";

const UID_A = "f0000000000a1";
const UID_B = "f0000000000b2";

function ai(mes, data, extra = {}) {
  const vars = [{}];
  if (data !== undefined) vars[0].grudge_data = data;
  if (extra.seed) vars[0].grudge_seed = extra.seed;
  return {
    is_user: false,
    mes,
    swipe_id: 0,
    swipes: [mes],
    swipe_info: [{ send_date: extra.sendDate ?? "sd-" + mes }],
    variables: vars,
    ...(extra.msg ?? {}),
  };
}

function user(mes, data) {
  const vars = [{}];
  if (data !== undefined) vars[0].grudge_data = data;
  return { is_user: true, mes, swipe_id: 0, swipes: [mes], variables: vars };
}

const biz = (tag) => ({ 世界: { 百科: "占位" + tag } });

test("hasBusiness:空对象、只剩 $meta 不算,有业务根才算", () => {
  assert.equal(hasBusiness({}), false);
  assert.equal(hasBusiness({ $meta: { floor_uid: UID_A } }), false);
  assert.equal(hasBusiness(null), false);
  assert.equal(hasBusiness([]), false);
  assert.equal(hasBusiness({ 世界: {} }), true);
  assert.equal(hasBusiness({ _user: {} }), true);
});

test("varsAt:数组形态按下标,对象形态按下标键", () => {
  const m1 = { variables: [{ a: 1 }, { a: 2 }], swipe_id: 1 };
  assert.deepEqual(varsAt(m1, 1), { a: 2 });
  assert.deepEqual(varsAt(m1), { a: 2 });
  const m2 = { variables: { 0: { b: 1 }, 1: { b: 2 } }, swipe_id: 0 };
  assert.deepEqual(varsAt(m2, 1), { b: 2 });
  assert.equal(varsAt({ variables: [null] }, 0), null);
  assert.equal(varsAt({}, 0), null);
});

test("slotBody 与 slotSendDate:当前格读 mes,其余格读 swipes 与 swipe_info", () => {
  const m = { mes: "当前", swipe_id: 1, swipes: ["零", "旧当前"], swipe_info: [{ send_date: "s0" }, {}], send_date: "sm" };
  assert.equal(slotBody(m, 1), "当前");
  assert.equal(slotBody(m, 0), "零");
  assert.equal(slotSendDate(m, 0), "s0");
  assert.equal(slotSendDate(m, 1), "sm");
});

test("classifySlot:带 floor_uid 且之前没出现过为自有(trustedV7)", () => {
  clearLineageCache();
  const chat = [ai("甲", { ...biz(1), $meta: { v: 2, pipeline: "v7", floor_uid: UID_A } })];
  const c = classifySlot(chat, 0, 0);
  assert.equal(c.kind, "own");
  assert.equal(c.trustedV7, true);
  assert.equal(c.uid, UID_A);
  assert.equal(c.legacy, false);
  assert.equal(c.v6Written, false);
});

test("classifySlot:floor_uid 在更早的楼出现过为克隆(含种子里的 uid)", () => {
  clearLineageCache();
  const chat = [
    ai("甲", { ...biz(1), $meta: { floor_uid: UID_A } }),
    user("u"),
    ai("乙", { ...biz(1), $meta: { floor_uid: UID_A } }),
  ];
  const c = classifySlot(chat, 2, 0);
  assert.equal(c.kind, "clone");
  assert.equal(c.trustedV7, false);
  assert.equal(c.uid, null);
  const chat2 = [ai("甲", undefined, { seed: { v: 2, pipeline: "v7", kind: "swipe", floor_uid: UID_B, rev: 1 } }), ai("乙", { ...biz(2), $meta: { floor_uid: UID_B } })];
  assert.equal(classifySlot(chat2, 1, 0).kind, "clone");
});

test("classifySlot:P1 body_hash 与正文相符的旧快照为自有(legacy)", () => {
  clearLineageCache();
  const body = "占位正文";
  const chat = [ai(body, { ...biz(1), $meta: { v: 1, body_hash: hashText(normalizeFloorBody(body)) } })];
  const c = classifySlot(chat, 0, 0);
  assert.equal(c.kind, "own");
  assert.equal(c.legacy, true);
  assert.equal(c.trustedV7, false);
  // 注入的清洗口径参与比较
  const bodyOf = (t) => "前缀" + t;
  const chat2 = [ai(body, { ...biz(2), $meta: { v: 1, body_hash: hashText("前缀" + body) } })];
  assert.equal(classifySlot(chat2, 0, 0, { bodyOf }).kind, "own");
});

test("classifySlot:无 $meta 且与前一自有楼业务相同为克隆,不同为自有(legacy)", () => {
  clearLineageCache();
  const chat = [ai("甲", biz(1)), user("u"), ai("乙", biz(1)), user("v"), ai("丙", biz(2))];
  assert.equal(classifySlot(chat, 0, 0).kind, "own");
  assert.equal(classifySlot(chat, 2, 0).kind, "clone");
  const c = classifySlot(chat, 4, 0);
  assert.equal(c.kind, "own");
  assert.equal(c.legacy, true);
});

test("classifySlot:与两者之间的用户楼任一格业务相同也为克隆", () => {
  clearLineageCache();
  const chat = [ai("甲", biz(1)), user("u", biz(9)), ai("乙", biz(9))];
  assert.equal(classifySlot(chat, 2, 0).kind, "clone");
});

test("classifySlot:v6Written 识别(v7 楼被 v6 在同一正文上重写)", () => {
  clearLineageCache();
  const chat = [ai("甲", { ...biz(1), $meta: { v: 1, pipeline: "v6", floor_uid: UID_A } })];
  const c = classifySlot(chat, 0, 0);
  assert.equal(c.kind, "own");
  assert.equal(c.trustedV7, true);
  assert.equal(c.v6Written, true);
});

test("classifySlot:种子不算业务数据;只剩 $meta 的格为 none", () => {
  clearLineageCache();
  const chat = [
    ai("甲", undefined, { seed: { v: 2, pipeline: "v7", kind: "cleared", floor_uid: UID_A, rev: 2 } }),
    ai("乙", { $meta: { floor_uid: UID_B } }),
  ];
  assert.equal(classifySlot(chat, 0, 0).kind, "none");
  assert.equal(classifySlot(chat, 1, 0).kind, "none");
});

test("classifySlot:前一自有楼的快照换了对象后,依赖它的判定当场重算", () => {
  clearLineageCache();
  const chat = [ai("甲", biz(1)), user("u"), ai("乙", biz(2))];
  assert.equal(classifySlot(chat, 2, 0).kind, "own");
  chat[0].variables[0].grudge_data = biz(2);
  assert.equal(classifySlot(chat, 2, 0).kind, "clone");
});

test("findLineageBase:跳过用户楼、空对象、只剩系统根、克隆槽;不跳过隐藏 AI 楼", () => {
  clearLineageCache();
  const hidden = ai("隐", biz(5), { msg: { is_system: true } });
  const chat = [
    ai("甲", biz(1)),
    hidden,
    user("u", biz(7)),
    ai("乙", {}),
    ai("丙", { $meta: { floor_uid: UID_A } }),
    ai("丁", biz(5)),
    ai("目标", undefined),
  ];
  const b = findLineageBase(chat, 6);
  assert.equal(b.idx, 1, "克隆槽(与隐藏楼业务相同)被跳过,隐藏 AI 楼本身是底座");
  assert.equal(b.data, hidden.variables[0].grudge_data, "返回原引用不拷贝");
  assert.equal(b.cls.kind, "own");
  const none = findLineageBase([user("u"), ai("甲", {})], 2);
  assert.deepEqual(none, { idx: -1, swipeId: null, data: {}, cls: null });
});

test("findLineageBase:对象形态的 variables 同样按下标键读", () => {
  clearLineageCache();
  const m = { is_user: false, mes: "甲", swipe_id: 1, swipes: ["x", "甲"], variables: { 0: {}, 1: { grudge_data: biz(3) } } };
  const chat = [m, ai("乙")];
  const b = findLineageBase(chat, 1);
  assert.equal(b.idx, 0);
  assert.equal(b.swipeId, 1);
});

test("latestStatusFloor:最后一个当前格为自有快照的 AI 楼;没有为 -1", () => {
  clearLineageCache();
  const chat = [ai("甲", biz(1)), user("u"), ai("乙", biz(2)), user("v"), ai("丙")];
  assert.equal(latestStatusFloor(chat), 2);
  assert.equal(latestStatusFloor([ai("甲")]), -1);
  assert.equal(latestStatusFloor([]), -1);
});

test("readOwnSnapshot:自有快照给出数据与元数据;克隆与 none 为 null", () => {
  clearLineageCache();
  const d = { ...biz(1), $meta: { floor_uid: UID_A, rev: 3 } };
  const chat = [ai("甲", d), ai("乙", { ...biz(2), $meta: { floor_uid: UID_A } }), ai("丙")];
  const own = readOwnSnapshot(chat, 0, 0);
  assert.equal(own.data, d);
  assert.equal(own.meta.rev, 3);
  assert.equal(own.trustedV7, true);
  assert.equal(own.legacy, false);
  assert.equal(readOwnSnapshot(chat, 1, 0), null);
  assert.equal(readOwnSnapshot(chat, 2, 0), null);
});

test("readSeed:必填字段齐全才有效;uid 出现在更早的楼里视为克隆", () => {
  clearLineageCache();
  const seed = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: UID_B, rev: 1, locks: {} };
  const chat = [ai("甲", { ...biz(1), $meta: { floor_uid: UID_A } }), ai("乙", undefined, { seed })];
  assert.equal(readSeed(chat, 1, 0), seed);
  const bad = [ai("甲", undefined, { seed: { v: 2, floor_uid: UID_B, rev: 1 } })];
  assert.equal(readSeed(bad, 0, 0), null, "缺 pipeline");
  const cloned = [ai("甲", undefined, { seed }), ai("乙", undefined, { seed: { ...seed } })];
  assert.equal(readSeed(cloned, 1, 0), null);
  assert.equal(readSeed(cloned, 0, 0), seed);
});

test("collectSkippedSeeds:两楼之间当前格没有自有快照的 cleared 种子,按楼序;swipe 种子与有快照的楼不收", () => {
  clearLineageCache();
  const c1 = { v: 2, pipeline: "v7", kind: "cleared", floor_uid: "f000000000c01", rev: 2, lock_ops: [{ k: "世界.天气", op: "lock" }] };
  const c2 = { v: 2, pipeline: "v7", kind: "cleared", floor_uid: "f000000000c02", rev: 1, lock_ops: [] };
  const sw = { v: 2, pipeline: "v7", kind: "swipe", floor_uid: "f000000000c03", rev: 1 };
  const chat = [
    ai("源", { ...biz(1), $meta: { floor_uid: UID_A } }),
    ai("清一", undefined, { seed: c1 }),
    user("u"),
    ai("清二", undefined, { seed: c2 }),
    ai("划", undefined, { seed: sw }),
    ai("目标"),
  ];
  assert.deepEqual(collectSkippedSeeds(chat, 0, 5), [c1, c2]);
  assert.deepEqual(collectSkippedSeeds(chat, 1, 5), [c2]);
});

test("floorFingerprint:可信 floor_uid,否则 sd: + 该格 send_date", () => {
  clearLineageCache();
  const chat = [ai("甲", { ...biz(1), $meta: { floor_uid: UID_A } }), ai("乙", biz(2), { sendDate: "占位时刻" })];
  assert.equal(floorFingerprint(chat, 0), UID_A);
  assert.equal(floorFingerprint(chat, 1, 0), "sd:占位时刻");
  assert.equal(floorFingerprint(chat, 9), "");
});

test("floorFingerprint:按调用方的清洗口径与配置指纹判定,与同一格的 classifySlot 共用缓存,不来回重算", () => {
  clearLineageCache();
  let calls = 0;
  const clean = (t) => String(t).replace(/<占位标记>[\s\S]*?<\/占位标记>/g, "");
  const opts = {
    bodyOf: (t) => {
      calls++;
      return clean(t);
    },
    bodyKey: "cfg:占位指纹",
  };
  const body = "<占位标记>略</占位标记>正文乙";
  // P1 旧楼:body_hash 只在状态正则清洗后的正文上相符
  const chat = [ai("甲", { ...biz(1), $meta: { floor_uid: UID_A } }), ai(body, { ...biz(2), $meta: { v: 1, body_hash: hashText(clean(body)) } }, { sendDate: "占位时刻" })];
  const cls = classifySlot(chat, 1, 0, opts);
  assert.equal(cls.kind, "own");
  assert.equal(cls.via, "body_hash");
  const n = calls;
  assert.equal(floorFingerprint(chat, 1, 0, opts), "sd:占位时刻");
  assert.equal(classifySlot(chat, 1, 0, opts), cls, "同一口径命中同一条缓存");
  assert.equal(calls, n, "楼指纹与之后的判定都没有重算清洗");
});

test("businessHash:按对象身份缓存,键序无关,系统根不参与", () => {
  const a = { 世界: { 百科: "x", 时间: "y" }, $meta: { rev: 1 } };
  const b = { 世界: { 时间: "y", 百科: "x" }, $meta: { rev: 2 } };
  assert.equal(businessHash(a), businessHash(b));
  assert.equal(businessHash(a), businessHash(a));
  assert.notEqual(businessHash(a), businessHash({ 世界: { 百科: "z" } }));
  assert.equal(businessHash(null), "");
});

test("findLockSource:沿血统回溯到最近的可信 v7 楼,越过 v6 楼", () => {
  clearLineageCache();
  const chat = [
    ai("甲", { ...biz(1), $meta: { floor_uid: UID_A, locks: { "世界.天气": { scope: "field" } } } }),
    ai("乙", biz(2)),
    ai("丙"),
  ];
  const src = findLockSource(chat, 2);
  assert.equal(src.idx, 0);
  assert.deepEqual(Object.keys(src.meta.locks), ["世界.天气"]);
  assert.equal(findLockSource([ai("乙", biz(2))], 1), null);
});

test("siblingTrustedUid:同一消息其他格里的可信 uid", () => {
  clearLineageCache();
  const m = {
    is_user: false,
    mes: "新",
    swipe_id: 1,
    swipes: ["旧", "新"],
    swipe_info: [{}, {}],
    variables: [{ grudge_data: { ...biz(1), $meta: { floor_uid: UID_A } } }, {}],
  };
  assert.equal(siblingTrustedUid([m], 0, 1), UID_A);
  assert.equal(siblingTrustedUid([m], 0, 0), null);
});
