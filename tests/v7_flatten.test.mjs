// v7 展平与差分单测(D10 一 3)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_flatten.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { flattenJsonDelta, diffToOps, FLATTEN_NOTE_CODES } from "../scripts/v7/flatten.js";
import { itemToken, itemRefs } from "../scripts/v7/paths.js";

const brief = (ops) => ops.map((o) => [o.kind, o.segs.join("|"), o.value]);
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- flattenJsonDelta ----

test("展平:单例字段逐字段生成 set / del,行号 0,原文为 json: 加路径,来源取传入值", () => {
  const ops = flattenJsonDelta({ 世界: { 天气: "值一", 媒体焦点: null, 百科: "值二" } });
  assert.deepEqual(brief(ops), [
    ["set", "世界|天气", "值一"],
    ["del", "世界|媒体焦点", null],
    ["set", "世界|百科", "值二"],
  ]);
  assert.ok(ops.every((o) => o.line === 0 && o.source === "模型" && o.item === null));
  assert.equal(ops[0].raw, "json:世界.天气");
  assert.deepEqual(ops[0].flags, {});
  const gc = flattenJsonDelta({ 世界: { 天气: "值一" } }, { source: "GC" });
  assert.equal(gc[0].source, "GC");
});

test("展平:字典区条目新建逐字段展开,条目 null 生成删条目", () => {
  const ops = flattenJsonDelta({
    女性角色: { 甲: { 基本设定: "值一", 身体状态: "值二" }, 乙: null },
    男性角色: { 丙: { 位置与活动: "值三" } },
  });
  assert.deepEqual(brief(ops), [
    ["set", "女性角色|甲|基本设定", "值一"],
    ["set", "女性角色|甲|身体状态", "值二"],
    ["del", "女性角色|乙", null],
    ["set", "男性角色|丙|位置与活动", "值三"],
  ]);
  // 条目名含英文句点时原文里的路径用「」包住
  const dotted = flattenJsonDelta({ 女性角色: { "甲.乙": { 穿着: "值一" } } });
  assert.deepEqual(dotted[0].segs, ["女性角色", "甲.乙", "穿着"]);
  assert.equal(dotted[0].raw, "json:女性角色.「甲.乙」.穿着");
});

test("展平:对象字段下钻到子字段;系统子字段与系统字段不生成变更行,只记 notes", () => {
  const ops = flattenJsonDelta({
    女性角色: {
      甲: {
        在场追踪: { 状态: "离场", 上次在场时间: "占位时刻", 离场时长: "占位时长" },
        服饰tag: "占位",
        穿着: "值一",
      },
    },
  });
  assert.deepEqual(brief(ops), [
    ["set", "女性角色|甲|在场追踪|状态", "离场"],
    ["set", "女性角色|甲|穿着", "值一"],
  ]);
  assert.equal(Array.isArray(ops.notes), true);
  assert.deepEqual(
    ops.notes.map((n) => [n.code, n.path]),
    [
      ["system_sub_ignored", "女性角色.甲.在场追踪.上次在场时间"],
      ["system_sub_ignored", "女性角色.甲.在场追踪.离场时长"],
      ["system_sub_ignored", "女性角色.甲.服饰tag"],
    ],
  );
  // notes 不可枚举:返回值仍是纯粹的 ParsedOp 数组
  assert.deepEqual(Object.keys(ops), ["0", "1"]);
  // 世界.时间 虽是派生字段,模型与 GC 仍可写
  assert.deepEqual(brief(flattenJsonDelta({ 世界: { 时间: "占位时刻" } })), [["set", "世界|时间", "占位时刻"]]);
});

test("展平:列表字段整值 put;对象列表各项去掉系统子字段", () => {
  const ops = flattenJsonDelta({
    世界: { 环境设定: ["项一", "项二"] },
    女性角色: {
      甲: {
        债务: [
          { 内容: "内容一", 方向: "甲_to_乙", 性质: "金钱", 发生时间: "占位时刻" },
          { 内容: "内容二", 方向: "乙_to_甲", 性质: "恩情" },
        ],
      },
    },
  });
  assert.deepEqual(brief(ops), [
    ["put", "世界|环境设定", ["项一", "项二"]],
    [
      "put",
      "女性角色|甲|债务",
      [
        { 内容: "内容一", 方向: "甲_to_乙", 性质: "金钱" },
        { 内容: "内容二", 方向: "乙_to_甲", 性质: "恩情" },
      ],
    ],
  ]);
  assert.deepEqual(
    ops.notes.map((n) => n.path),
    ["女性角色.甲.债务"],
  );
});

test("展平:number_or_text 字段的带符号数字字符串转追加或减少,其余照常覆盖", () => {
  const ops = flattenJsonDelta({ _user: { 持有金钱: "+100" } });
  assert.deepEqual(brief(ops), [["add", "_user|持有金钱", "100"]]);
  assert.deepEqual(brief(flattenJsonDelta({ _user: { 持有金钱: "-5" } })), [["sub", "_user|持有金钱", "5"]]);
  assert.deepEqual(brief(flattenJsonDelta({ _user: { 持有金钱: "＋２０" } })), [["add", "_user|持有金钱", "２０"]]);
  assert.deepEqual(brief(flattenJsonDelta({ _user: { 持有金钱: "100" } })), [["set", "_user|持有金钱", "100"]]);
  assert.deepEqual(brief(flattenJsonDelta({ _user: { 持有金钱: 100 } })), [["set", "_user|持有金钱", 100]]);
  assert.deepEqual(brief(flattenJsonDelta({ _user: { 持有金钱: "+值一" } })), [["set", "_user|持有金钱", "+值一"]]);
  // 不是 number_or_text 的字段不转换
  assert.deepEqual(brief(flattenJsonDelta({ 世界: { 天气: "+1" } })), [["set", "世界|天气", "+1"]]);
});

test("展平:陌生根的 null 生成删根,交给引擎按来源判定;形态不对的值原样 put", () => {
  assert.deepEqual(brief(flattenJsonDelta({ 旧根: null })), [["del", "旧根", null]]);
  assert.deepEqual(brief(flattenJsonDelta({ 世界: "值一" })), [["put", "世界", "值一"]]);
  assert.deepEqual(brief(flattenJsonDelta({ 女性角色: { 甲: "值一" } })), [["put", "女性角色|甲", "值一"]]);
  assert.deepEqual(flattenJsonDelta(null), []);
  assert.deepEqual(flattenJsonDelta([]), []);
});

test("展平:notes 的码都在 FLATTEN_NOTE_CODES 里,中文名取自它;拷贝后的数组不带 notes", () => {
  assert.deepEqual({ ...FLATTEN_NOTE_CODES }, { system_sub_ignored: "系统子字段已忽略" });
  assert.equal(Object.isFrozen(FLATTEN_NOTE_CODES), true);
  const ops = flattenJsonDelta({ 女性角色: { 甲: { 服饰tag: "占位", 穿着: "值一" } } });
  assert.ok(ops.notes.length > 0);
  for (const n of ops.notes) {
    assert.ok(Object.hasOwn(FLATTEN_NOTE_CODES, n.code), n.code);
    assert.equal(n.note, FLATTEN_NOTE_CODES[n.code]);
  }
  // 接口约定:notes 必须在任何拷贝之前读取
  assert.equal([...ops].notes, undefined);
  assert.equal(ops.slice().notes, undefined);
  assert.equal(ops.filter(Boolean).notes, undefined);
});

// 三种不成对写法:只有开引号(段中、段首)、只有闭引号
const BAD_NAMES = ["甲「乙", "「甲", "甲」乙"];

test("展平:条目名含不成对「」时只生成一条带 bad_path 标记的变更行,不再下钻", () => {
  for (const bad of BAD_NAMES) {
    const ops = flattenJsonDelta({
      女性角色: { [bad]: { 基本设定: "值一", 在场追踪: { 状态: "离场", 离场时长: "占位" } }, 乙: { 穿着: "值二" } },
    });
    assert.deepEqual(
      ops.map((o) => [o.kind, o.segs.join("|"), o.flags.invalid ?? null]),
      [
        ["put", `女性角色|${bad}`, "bad_path"],
        ["set", "女性角色|乙|穿着", null],
      ],
      bad,
    );
    // 坏条目的系统子字段不再展开,也就不记 notes
    assert.deepEqual(ops.notes, [], bad);
    // 删除坏名条目同样拒绝
    const del = flattenJsonDelta({ 女性角色: { [bad]: null } });
    assert.deepEqual(
      del.map((o) => [o.kind, o.flags.invalid]),
      [["del", "bad_path"]],
      bad,
    );
  }
});

test("展平:根名、字段名、子字段名含不成对「」同样记 bad_path;成对的「」照常展开", () => {
  const ops = flattenJsonDelta({
    [BAD_NAMES[0]]: { 字段: "值一" },
    世界: { [BAD_NAMES[1]]: "值二", 天气: "值三" },
    女性角色: { 甲: { 在场追踪: { [BAD_NAMES[2]]: "值四", 状态: "在场" } } },
  });
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join("|"), o.flags.invalid ?? null]),
    [
      ["put", BAD_NAMES[0], "bad_path"],
      ["set", `世界|${BAD_NAMES[1]}`, "bad_path"],
      ["set", "世界|天气", null],
      ["set", `女性角色|甲|在场追踪|${BAD_NAMES[2]}`, "bad_path"],
      ["set", "女性角色|甲|在场追踪|状态", null],
    ],
  );
  const paired = flattenJsonDelta({ 女性角色: { "「甲」乙": { 穿着: "值一" } } });
  assert.deepEqual(
    paired.map((o) => [o.kind, o.segs.join("|"), o.flags.invalid ?? null]),
    [["set", "女性角色|「甲」乙|穿着", null]],
  );
});

test("展平:注册表以参数注入时优先按它判定字段元数据", () => {
  // 最小桩:只给出 D1 的结构(defs 与 getFieldMeta),把 世界.天气 标成系统字段
  const registry = {
    defs: { 世界: { kind: "singleton", fields: { 天气: { type: "text", system: true } } } },
    getFieldMeta(root, _group, field) {
      const d = this.defs[root];
      return d && Object.hasOwn(d.fields, field) ? d.fields[field] : null;
    },
  };
  const ops = flattenJsonDelta({ 世界: { 天气: "值一", 百科: "值二" } }, { registry });
  assert.deepEqual(brief(ops), [["set", "世界|百科", "值二"]]);
  assert.equal(ops.notes[0].path, "世界.天气");
});

// ---- diffToOps ----

const BASE = () => ({
  世界: { 百科: "值一", 天气: "值二", 环境设定: ["项一", "项二", "项三"] },
  _user: { 信息: "值三", 持有金钱: 10 },
  女性角色: {
    甲: {
      基本设定: "值四",
      在场追踪: { 状态: "在场", 上次在场时间: "占位时刻", 离场时长: "占位时长" },
      穿着: "值五",
    },
    乙: { 基本设定: "值六" },
  },
  $meta: { v: 2, rev: 1 },
});

test("差分:相同视图不生成变更行,系统根不参与比较", () => {
  const a = BASE();
  const b = clone(a);
  b.$meta = { v: 2, rev: 9 };
  assert.deepEqual(diffToOps(a, b), []);
});

test("差分:删根、删条目、改字段、删字段,来源取传入值", () => {
  const a = BASE();
  a.旧根 = { 字段: "值一" };
  const b = clone(a);
  delete b.旧根;
  delete b.女性角色.乙;
  b.世界.天气 = "值七";
  delete b.世界.百科;
  const ops = diffToOps(a, b, { source: "你" });
  assert.deepEqual(brief(ops), [
    ["del", "世界|百科", null],
    ["set", "世界|天气", "值七"],
    ["del", "女性角色|乙", null],
    ["del", "旧根", null],
  ]);
  assert.ok(ops.every((o) => o.source === "你" && o.line === 0 && o.raw === ""));
});

test("差分:对象字段下钻到子字段,系统子字段的差异不生成变更行", () => {
  const a = BASE();
  const b = clone(a);
  b.女性角色.甲.在场追踪.状态 = "离场";
  b.女性角色.甲.在场追踪.离场时长 = "占位时长二";
  delete b.女性角色.甲.在场追踪.上次在场时间;
  assert.deepEqual(brief(diffToOps(a, b)), [["set", "女性角色|甲|在场追踪|状态", "离场"]]);
});

test("差分:文本列表按项身份对齐生成逐项变更,不生成整列 put;只改顺序不生成变更", () => {
  const a = BASE();
  const b = clone(a);
  b.世界.环境设定 = ["项一", "项三", "项四"];
  const ops = diffToOps(a, b);
  const refs = itemRefs(a.世界.环境设定);
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join("|"), o.value, o.item]),
    [
      ["del", "世界|环境设定", null, { atSeg: 1, kind: "t", id: refs[1].ref }],
      ["add", "世界|环境设定", "项四", null],
    ],
  );
  assert.ok(ops.every((o) => o.kind !== "put"));
  const reordered = clone(a);
  reordered.世界.环境设定 = ["项三", "项一", "项二"];
  assert.deepEqual(diffToOps(a, reordered), []);
});

test("差分:同值重复项按出现先后配对,多出的那项以带序号的 ref 删除", () => {
  const a = { 世界: { 规则设定: ["项一", "项一", "项二"] } };
  const b = { 世界: { 规则设定: ["项一", "项二"] } };
  const ops = diffToOps(a, b);
  assert.deepEqual(
    ops.map((o) => [o.kind, o.item]),
    [["del", { atSeg: 1, kind: "t", id: `${itemToken("项一")}~2` }]],
  );
});

test("差分:债务按身份对齐后再按 内容 配对,配对成功逐子字段改写,其余删旧项、新项按 new 编号分组", () => {
  const old0 = { 内容: "内容一", 方向: "甲_to_乙", 性质: "金钱", 发生时间: "占位时刻" };
  const old1 = { 内容: "内容二", 方向: "乙_to_甲", 性质: "恩情" };
  const a = { 女性角色: { 甲: { 债务: [old0, old1] } } };
  const b = {
    女性角色: {
      甲: {
        债务: [
          { 内容: "内容一", 方向: "乙_to_甲", 性质: "金钱" },
          { 内容: "内容三", 方向: "甲_to_乙", 性质: "其他", 发生时间: "占位时刻" },
        ],
      },
    },
  };
  const ops = diffToOps(a, b);
  const t0 = { atSeg: 2, kind: "t", id: itemToken(old0) };
  const t1 = { atSeg: 2, kind: "t", id: itemToken(old1) };
  const n1 = { atSeg: 2, kind: "new", id: "1" };
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join("|"), o.value, o.item]),
    [
      ["set", "女性角色|甲|债务|方向", "乙_to_甲", t0],
      ["del", "女性角色|甲|债务", null, t1],
      ["set", "女性角色|甲|债务|内容", "内容三", n1],
      ["set", "女性角色|甲|债务|方向", "甲_to_乙", n1],
      ["set", "女性角色|甲|债务|性质", "其他", n1],
    ],
  );
  // 内容只差全半角与空白也算同一项
  const c = { 女性角色: { 甲: { 债务: [{ 内容: "内容 一", 方向: "甲_to_乙", 性质: "金钱" }] } } };
  const ops2 = diffToOps({ 女性角色: { 甲: { 债务: [old0] } } }, c);
  assert.deepEqual(
    ops2.map((o) => [o.kind, o.segs[3], o.item?.kind]),
    [["set", "内容", "t"]],
  );
});

test("差分:新条目对每个字段逐一生成,列表字段逐项追加;系统字段 别称 不生成", () => {
  const a = BASE();
  const b = clone(a);
  b.男性角色 = {
    丙: {
      基本设定: "值一",
      别称: ["称呼一", "称呼二"],
      在场追踪: { 状态: "在场" },
      债务: [{ 内容: "内容一", 方向: "丙_to_丁" }, { 内容: "内容二", 方向: "丁_to_丙" }],
    },
  };
  b.近期目标 = { 行新: { 目标: "值二", 锚词: ["项一", "项二"] } };
  const ops = diffToOps(a, b);
  assert.deepEqual(brief(ops), [
    ["set", "男性角色|丙|基本设定", "值一"],
    ["set", "男性角色|丙|在场追踪|状态", "在场"],
    ["set", "男性角色|丙|债务|内容", "内容一"],
    ["set", "男性角色|丙|债务|方向", "丙_to_丁"],
    ["set", "男性角色|丙|债务|内容", "内容二"],
    ["set", "男性角色|丙|债务|方向", "丁_to_丙"],
    ["set", "近期目标|行新|目标", "值二"],
    ["add", "近期目标|行新|锚词", "项一"],
    ["add", "近期目标|行新|锚词", "项二"],
  ]);
  const n1 = { atSeg: 2, kind: "new", id: "1" };
  const n2 = { atSeg: 2, kind: "new", id: "2" };
  assert.deepEqual(ops.slice(2, 6).map((o) => o.item), [n1, n1, n2, n2]);
  assert.ok(!ops.some((o) => o.segs.includes("别称")));
});

test("差分:excludeRoots 里的根不参与比较", () => {
  const a = { ...BASE(), 近期目标: { 行一: { 目标: "值一" } } };
  const b = clone(a);
  b.近期目标.行一.目标 = "值二";
  b.世界.天气 = "值八";
  assert.deepEqual(brief(diffToOps(a, b, { excludeRoots: ["近期目标"] })), [["set", "世界|天气", "值八"]]);
  delete b.近期目标;
  assert.deepEqual(brief(diffToOps(a, b, { excludeRoots: ["近期目标"] })), [["set", "世界|天气", "值八"]]);
});

test("差分:scope visible 不对隐藏旧字段、下划线键生成变更;scope all 照常比较", () => {
  const a = BASE();
  a.世界.事件追踪 = "旧值一";
  a.世界._comment = "旧值二";
  a.世界.weather = "旧值三";
  a.女性角色.甲.当前动机 = "旧值四";
  const b = clone(a);
  delete b.世界.事件追踪;
  delete b.世界._comment;
  delete b.世界.weather;
  delete b.女性角色.甲.当前动机;
  assert.deepEqual(diffToOps(a, b, { scope: "visible" }), []);
  assert.deepEqual(brief(diffToOps(a, b, { scope: "all" })), [
    ["del", "世界|事件追踪", null],
    ["del", "世界|_comment", null],
    ["del", "世界|weather", null],
    ["del", "女性角色|甲|当前动机", null],
  ]);
});

test("差分:GC 结果框手改一个字段,只生成这一行,底座里的旧字段不受影响", () => {
  // GC 视图(已剔除旧字段)作为 oldView,手改后的结果框作为 newView
  const gcView = {
    世界: { 百科: "值一", 天气: "值二" },
    女性角色: { 甲: { 基本设定: "值三", 穿着: "值四" } },
  };
  const edited = clone(gcView);
  edited.女性角色.甲.穿着 = "值五";
  const ops = diffToOps(gcView, edited, { source: "你", scope: "visible" });
  assert.deepEqual(brief(ops), [["set", "女性角色|甲|穿着", "值五"]]);
  assert.ok(ops.every((o) => o.kind !== "del"));
});

test("差分:输出顺序确定——根按注册表顺序、条目按新视图键序、字段按注册表顺序", () => {
  const a = {
    世界: { 百科: "值一", 天气: "值二" },
    女性角色: { 甲: { 穿着: "值三" }, 乙: { 穿着: "值四" } },
  };
  const b = {
    女性角色: { 乙: { 穿着: "值五" }, 甲: { 穿着: "值六" } },
    世界: { 天气: "值七", 百科: "值八" },
  };
  const expected = [
    ["set", "世界|百科", "值八"],
    ["set", "世界|天气", "值七"],
    ["set", "女性角色|乙|穿着", "值五"],
    ["set", "女性角色|甲|穿着", "值六"],
  ];
  assert.deepEqual(brief(diffToOps(a, b)), expected);
  assert.deepEqual(diffToOps(a, b), diffToOps(clone(a), clone(b)));
});

test("差分:整值替换(类型变化)生成 put,标量生成 set", () => {
  const a = { 世界: { 百科: "值一" }, 女性角色: { 甲: { 穿着: "值二" } } };
  const b = { 世界: { 百科: { 子项: "值三" } }, 女性角色: { 甲: "值四" } };
  assert.deepEqual(brief(diffToOps(a, b)), [
    ["put", "世界|百科", { 子项: "值三" }],
    ["put", "女性角色|甲", "值四"],
  ]);
});

test("差分:条目名含不成对「」,没变化不生成;改动或删除只生成一条带 bad_path 标记的行", () => {
  for (const bad of BAD_NAMES) {
    const a = BASE();
    a.女性角色[bad] = { 基本设定: "值一", 穿着: "值二" };
    // 原样保留:不生成任何行
    const same = clone(a);
    same.世界.天气 = "值九";
    assert.deepEqual(brief(diffToOps(a, same)), [["set", "世界|天气", "值九"]], bad);
    // 改其中一个字段:整条目一条,不下钻到字段
    const edited = clone(a);
    edited.女性角色[bad].穿着 = "值三";
    const ops = diffToOps(a, edited);
    assert.deepEqual(
      ops.map((o) => [o.kind, o.segs.join("|"), o.value, o.flags.invalid]),
      [["put", `女性角色|${bad}`, { 基本设定: "值一", 穿着: "值三" }, "bad_path"]],
      bad,
    );
    // 删除与新建同样拒绝
    const removed = clone(a);
    delete removed.女性角色[bad];
    assert.deepEqual(
      diffToOps(a, removed).map((o) => [o.kind, o.segs.join("|"), o.flags.invalid]),
      [["del", `女性角色|${bad}`, "bad_path"]],
      bad,
    );
    const created = BASE();
    created.男性角色 = { [bad]: { 基本设定: "值四" } };
    assert.deepEqual(
      diffToOps(BASE(), created).map((o) => [o.kind, o.segs.join("|"), o.flags.invalid]),
      [["put", `男性角色|${bad}`, "bad_path"]],
      bad,
    );
  }
});

test("差分:字段名、对象子字段名、对象列表子字段名含不成对「」时同样只记一条 bad_path", () => {
  const [b0, b1, b2] = BAD_NAMES;
  const old0 = { 内容: "内容一", 方向: "甲_to_乙", 性质: "金钱" };
  const a = BASE();
  a.女性角色.甲.债务 = [old0];
  const b = clone(a);
  b.世界[b0] = "值一";
  b.女性角色.甲.在场追踪[b1] = "值二";
  b.女性角色.甲.债务 = [{ ...old0, 方向: "乙_to_甲", [b2]: "值三" }, { 内容: "内容二", [b2]: "值四" }];
  const ops = diffToOps(a, b);
  const t0 = { atSeg: 2, kind: "t", id: itemToken(old0) };
  const n1 = { atSeg: 2, kind: "new", id: "1" };
  assert.deepEqual(
    ops.map((o) => [o.kind, o.segs.join("|"), o.value, o.item, o.flags.invalid ?? null]),
    [
      ["set", `世界|${b0}`, "值一", null, "bad_path"],
      ["set", `女性角色|甲|在场追踪|${b1}`, "值二", null, "bad_path"],
      ["set", "女性角色|甲|债务|方向", "乙_to_甲", t0, null],
      ["set", `女性角色|甲|债务|${b2}`, "值三", t0, "bad_path"],
      ["set", "女性角色|甲|债务|内容", "内容二", n1, null],
      ["set", `女性角色|甲|债务|${b2}`, "值四", n1, "bad_path"],
    ],
  );
  // 正常的行不带 invalid 标记
  assert.ok(ops.filter((o) => !o.flags.invalid).every((o) => Object.keys(o.flags).length === 0));
});

// 不传注册表时按 registry.js 的代码缺省定义:结果与传入有效注册表(卡上配置为空)一致
test("注册表对照:传入有效注册表与不传(取 registry.js 缺省定义)的展平与差分结果一致", async (t) => {
  let buildEffectiveRegistry;
  try {
    ({ buildEffectiveRegistry } = await import("../scripts/v7/registry.js"));
  } catch {
    t.skip("registry.js 尚不可用");
    return;
  }
  if (typeof buildEffectiveRegistry !== "function") {
    t.skip("registry.js 尚未导出 buildEffectiveRegistry");
    return;
  }
  const registry = buildEffectiveRegistry({ activeModules: ["势力簿", "地点簿", "近期目标"] });
  const delta = {
    世界: { 天气: "值一", 时间: "占位时刻", 环境设定: ["项一"] },
    _user: { 持有金钱: "+3" },
    女性角色: {
      甲: {
        在场追踪: { 状态: "离场", 离场时长: "占位" },
        服饰tag: "占位",
        债务: [{ 内容: "内容一", 发生时间: "占位时刻" }],
      },
    },
    男性角色: { 乙: { 人情债: "值二" } },
    角色档案: { 甲: { 标签一: "值三" } },
    地点簿: { 丙: { 类型: "其他" } },
  };
  assert.deepEqual(flattenJsonDelta(delta, { registry }), flattenJsonDelta(delta));
  assert.deepEqual(
    flattenJsonDelta(delta, { registry }).notes,
    flattenJsonDelta(delta).notes,
  );

  const a = BASE();
  a.男性角色 = { 乙: { 基本设定: "值一", 人情债: "值二", 当前动机: "旧值" } };
  const b = clone(a);
  b.男性角色.乙.人情债 = "值三";
  b.男性角色.乙.基本设定 = "值四";
  delete b.男性角色.乙.当前动机;
  b.世界.环境设定.push("项四");
  b.女性角色.甲.在场追踪.状态 = "离场";
  for (const scope of ["all", "visible"]) {
    assert.deepEqual(diffToOps(a, b, { registry, scope }), diffToOps(a, b, { scope }), scope);
  }
});
