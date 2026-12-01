// v7 路径工具单测(D10 一 1)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_paths.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  splitPath,
  encodePathKey,
  decodePathKey,
  quoteSeg,
  hasUnpairedQuote,
  getAt,
  setAt,
  unsetAt,
  itemToken,
  itemRefs,
} from "../scripts/v7/paths.js";

test("splitPath:「」内的英文句点与等号不是结构符,引号被去掉", () => {
  assert.deepEqual(splitPath("世界.「甲.乙=丙」"), { segs: ["世界", "甲.乙=丙"], item: null, error: null });
  assert.deepEqual(splitPath("女性角色.「甲」.基本设定").segs, ["女性角色", "甲", "基本设定"]);
  // 全角句点与间隔点不是分隔符
  assert.deepEqual(splitPath("女性角色.甲．乙·丙.基本设定").segs, ["女性角色", "甲．乙·丙", "基本设定"]);
});

test("splitPath:段内空格保留,段首尾空白去掉", () => {
  assert.deepEqual(splitPath("女性角色.甲 乙.基本设定").segs, ["女性角色", "甲 乙", "基本设定"]);
  assert.deepEqual(splitPath(" 世界 . 天气 ").segs, ["世界", "天气"]);
  // 引号内的首尾空白属于名字本身
  assert.deepEqual(splitPath("女性角色.「 甲 」.基本设定").segs, ["女性角色", " 甲 ", "基本设定"]);
});

test("splitPath:段尾 #n 挂在该段,之后的段是子字段", () => {
  assert.deepEqual(splitPath("女性角色.甲.债务#2.方向"), {
    segs: ["女性角色", "甲", "债务", "方向"],
    item: { atSeg: 2, n: 2 },
    error: null,
  });
  assert.deepEqual(splitPath("世界.环境设定#12").item, { atSeg: 1, n: 12 });
  assert.deepEqual(splitPath("世界.环境设定 #3").segs, ["世界", "环境设定"]);
  assert.deepEqual(splitPath("世界.环境设定＃２").item, { atSeg: 1, n: 2 });
  // 引号外的 #n 才是编号
  assert.deepEqual(splitPath("女性角色.甲.「债务」#4.内容").item, { atSeg: 2, n: 4 });
  assert.deepEqual(splitPath("世界.「甲#2」"), { segs: ["世界", "甲#2"], item: null, error: null });
  // 四位数字不是编号,原样留在段名里
  assert.deepEqual(splitPath("世界.甲#1234"), { segs: ["世界", "甲#1234"], item: null, error: null });
});

test("splitPath:#n 独立成段时挂到前一段", () => {
  assert.deepEqual(splitPath("女性角色.甲.债务.#3.内容"), {
    segs: ["女性角色", "甲", "债务", "内容"],
    item: { atSeg: 2, n: 3 },
    error: null,
  });
  assert.equal(splitPath("#1.世界").error, "bad_path");
});

test("splitPath:两个以上项引用记 multi_item_ref,编号小于 1 记 bad_item_ref", () => {
  assert.equal(splitPath("女性角色.甲#1.债务#2").error, "multi_item_ref");
  assert.equal(splitPath("世界.环境设定#1#2").error, "multi_item_ref");
  assert.equal(splitPath("世界.环境设定.#1.#2").error, "multi_item_ref");
  assert.equal(splitPath("世界.环境设定#0").error, "bad_item_ref");
});

test("splitPath:空段记 bad_path,出错时仍给出能切出的段", () => {
  assert.equal(splitPath("世界..天气").error, "bad_path");
  assert.deepEqual(splitPath("世界..天气").segs, ["世界", "天气"]);
  assert.equal(splitPath("世界.").error, "bad_path");
  assert.equal(splitPath(".世界").error, "bad_path");
  assert.equal(splitPath("").error, "bad_path");
  assert.equal(splitPath("「」").error, "bad_path");
});

test("quoteSeg:含句点、等号、井号、「」或以 #数字 结尾时包住,普通段原样", () => {
  assert.equal(quoteSeg("甲"), "甲");
  assert.equal(quoteSeg("甲 乙"), "甲 乙");
  assert.equal(quoteSeg("甲.乙"), "「甲.乙」");
  assert.equal(quoteSeg("甲=乙"), "「甲=乙」");
  assert.equal(quoteSeg("甲＝乙"), "「甲＝乙」");
  assert.equal(quoteSeg("甲#乙"), "「甲#乙」");
  assert.equal(quoteSeg("甲#2"), "「甲#2」");
  assert.equal(quoteSeg("「甲」"), "「「甲」」");
  // 读回时会被当成运算符或去掉的边缘字符同样包住
  assert.equal(quoteSeg("甲+"), "「甲+」");
  assert.equal(quoteSeg("甲-"), "「甲-」");
  assert.equal(quoteSeg(" 甲"), "「 甲」");
});

test("quoteSeg 拼出的路径文本经 splitPath 读回原样", () => {
  const segs = ["女性角色", "甲.乙", "丙#1", "「丁」", "戊=", " 己 ", "庚-", "辛 壬"];
  const text = segs.map(quoteSeg).join(".");
  assert.deepEqual(splitPath(text), { segs, item: null, error: null });
});

test("encodePathKey 与 decodePathKey:三种项标记与 #rename 往返无损", () => {
  const cases = [
    { segs: ["世界", "天气"], item: null, entityOp: null },
    { segs: ["世界", "环境设定"], item: { atSeg: 1, kind: "t", id: "0123456789abcd" }, entityOp: null },
    { segs: ["世界", "环境设定"], item: { atSeg: 1, kind: "t", id: "0123456789abcd~2" }, entityOp: null },
    { segs: ["女性角色", "甲", "债务", "方向"], item: { atSeg: 2, kind: "new", id: "3" }, entityOp: null },
    { segs: ["女性角色", "甲.乙", "债务", "内容"], item: { atSeg: 2, kind: "add", id: "fedcba98765432" }, entityOp: null },
    { segs: ["女性角色", "甲"], item: null, entityOp: "rename" },
    { segs: ["地点簿", "丙#1"], item: null, entityOp: "rename" },
    { segs: ["女性角色", "「丁」", "别称"], item: { atSeg: 2, kind: "t", id: "00000000000001" }, entityOp: null },
  ];
  for (const c of cases) {
    const key = encodePathKey(c.segs, c.item, { entityOp: c.entityOp });
    assert.deepEqual(decodePathKey(key), c, key);
  }
  assert.equal(encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: "ab" }), "世界.环境设定#t:ab");
  assert.equal(encodePathKey(["女性角色", "甲"], null, { entityOp: "rename" }), "女性角色.甲#rename");
  assert.equal(encodePathKey(["女性角色", "甲.乙", "基本设定"]), "女性角色.「甲.乙」.基本设定");
  assert.throws(() => encodePathKey(["世界"], { atSeg: 0, kind: "x", id: "1" }));
});

// 三种不成对写法:只有开引号(段中、段首)、只有闭引号,另加闭在开前
const UNPAIRED = ["甲「乙", "「甲", "甲」乙", "」甲「"];
const PAIRED = ["甲", "「甲」", "甲「乙」丙", "「「甲」」", "「甲」乙「丙」", "甲.乙"];

test("hasUnpairedQuote:三种不成对写法判真,成对与不含引号的判假", () => {
  for (const s of UNPAIRED) assert.equal(hasUnpairedQuote(s), true, s);
  for (const s of PAIRED) assert.equal(hasUnpairedQuote(s), false, s);
  assert.equal(hasUnpairedQuote(""), false);
  assert.equal(hasUnpairedQuote(null), false);
  assert.equal(hasUnpairedQuote(undefined), false);
});

test("hasUnpairedQuote 与往返无损一致:判假的段经路径文本与路径键都读回原样,判真的读不回", () => {
  const roundTrips = (seg) => {
    const segs = ["女性角色", seg, "基本设定"];
    const viaText = splitPath(segs.map(quoteSeg).join("."));
    const viaKey = decodePathKey(encodePathKey(segs));
    return (
      viaText.error === null &&
      JSON.stringify(viaText.segs) === JSON.stringify(segs) &&
      JSON.stringify(viaKey.segs) === JSON.stringify(segs)
    );
  };
  for (const s of PAIRED) assert.equal(roundTrips(s), true, s);
  // 正因为读不回(会落到另一个条目),入口必须拒绝这类名字
  for (const s of UNPAIRED) assert.equal(roundTrips(s), false, s);
});

test("decodePathKey:引号内的井号不当标记", () => {
  assert.deepEqual(decodePathKey("地点簿.「甲#t:乙」.描述"), {
    segs: ["地点簿", "甲#t:乙", "描述"],
    item: null,
    entityOp: null,
  });
});

test("getAt、setAt、unsetAt:只走自有属性,缺失的中间层自动建成空对象", () => {
  const obj = { 世界: { 天气: "值一" } };
  assert.deepEqual(getAt(obj, ["世界", "天气"]), { found: true, value: "值一" });
  assert.deepEqual(getAt(obj, ["世界", "时间"]), { found: false, value: undefined });
  assert.equal(getAt(obj, ["世界", "constructor"]).found, false);
  assert.equal(getAt(obj, ["世界", "天气", "length"]).found, false);

  setAt(obj, ["女性角色", "甲", "基本设定"], "值二");
  assert.deepEqual(obj.女性角色, { 甲: { 基本设定: "值二" } });
  assert.equal(unsetAt(obj, ["女性角色", "甲", "基本设定"]), true);
  assert.deepEqual(obj.女性角色, { 甲: {} });
  assert.equal(unsetAt(obj, ["女性角色", "乙", "基本设定"]), false);

  // __proto__ 按自有属性写,不改原型
  const target = {};
  setAt(target, ["__proto__", "polluted"], "值三");
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(target), Object.prototype);
  assert.deepEqual(getAt(target, ["__proto__", "polluted"]), { found: true, value: "值三" });
});

test("itemToken:同值同 token,对象键序无关;不同值不同 token", () => {
  assert.equal(itemToken("项一"), itemToken("项一"));
  assert.notEqual(itemToken("项一"), itemToken("项二"));
  assert.equal(itemToken({ 内容: "甲", 方向: "乙" }), itemToken({ 方向: "乙", 内容: "甲" }));
  assert.match(itemToken("项一"), /^[0-9a-f]{14}$/);
});

test("itemRefs:同值重复项的 ref 追加 ~序号(从 2 起),token 不变", () => {
  const refs = itemRefs(["项一", "项二", "项一", "项一"]);
  const t1 = itemToken("项一");
  assert.deepEqual(
    refs.map((r) => r.ref),
    [t1, itemToken("项二"), `${t1}~2`, `${t1}~3`],
  );
  assert.deepEqual(
    refs.map((r) => r.token),
    [t1, itemToken("项二"), t1, t1],
  );
  assert.deepEqual(
    refs.map((r) => r.index),
    [0, 1, 2, 3],
  );
  assert.deepEqual(itemRefs(null), []);
  assert.deepEqual(itemRefs("项一"), []);
});
