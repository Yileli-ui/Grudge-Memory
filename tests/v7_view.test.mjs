// v7 副模型视图单测(D10 一 6)。夹具一律用占位符。
// 多数用例按 D6 零 的接口桩地点簿 selectForView 与各模块 calcLines;另有一组用 U4 的真实 MODULE_HOOKS 跑通。
// "改名后的底座"一条用 meta.applyRenames 的真实输出(与 runner、引擎前置同一函数)。
// 运行:在扩展目录下 node --test tests/v7_view.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { buildSubModelView, buildCalcLines } from "../scripts/v7/view.js";
import { buildEffectiveRegistry } from "../scripts/v7/registry.js";
import { STATE_EMPTY_TEXT } from "../scripts/v7/rule_texts.js";
import { encodePathKey, itemToken } from "../scripts/v7/paths.js";
import { parseOpsText } from "../scripts/v7/ops_parser.js";
import { MODULE_HOOKS } from "../scripts/v7/modules/index.js";
import { hashText } from "../scripts/utils.js";
import { applyRenames, buildRenameMap } from "../scripts/v7/meta.js";

const LOCK = " 〔锁〕";

// 时间函数桩(derive.js 的 parseWorldTime、formatAway 由调用方注入)
const fns = {
  parseWorldTime(s) {
    const m = /^(\d+)\/(\d+)\/(\d+) (\d+):(\d+)$/.exec(String(s ?? ""));
    if (!m) return null;
    const [y, mo, d, hh, mm] = m.slice(1).map(Number);
    return { minutes: ((y * 12 + mo) * 31 + d) * 1440 + hh * 60 + mm };
  },
  formatAway(min) {
    return `${min}分`;
  },
};

function baseFixture() {
  return {
    世界: {
      百科: "百科文本",
      环境设定: ["环境一", "环境二"],
      规则设定: ["规则一"],
      力量动态: "力量文本",
      当前地点: "地点文本",
      社会事件: "",
      媒体焦点: null,
      天气: "天气文本",
      时间: "2001/01/01 08:00",
      氛围标签: "Daily",
      事件追踪: "旧字段文本",
      _comment: "下划线文本",
      time: "漂移文本",
    },
    _user: { 信息: "信息文本\n第二行", 持有物品: "物品文本", 持有金钱: 100, 身体状态: "旧字段文本" },
    _char: { 占位: "兼容文本" },
    女性角色: {
      角色甲: {
        别称: ["称呼一"],
        基本设定: "设定甲",
        在场追踪: { 状态: "在场", 上次在场时间: "2001/01/01 07:00", 离场时长: "时长占位" },
        穿着: "穿着甲",
        衣柜: "衣柜甲",
        服饰tag: "标签甲",
        当前动机: "旧字段文本",
        _备注: "下划线文本",
        债务: [{ 内容: "债务内容一", 方向: "user_to_角色甲", 性质: "金钱", 发生时间: "2001/01/01 06:00" }],
        位置与活动: "活动甲",
      },
      角色乙: {
        别称: ["称呼二"],
        基本设定: "设定乙",
        在场追踪: { 状态: "已死亡" },
        穿着: "穿着乙",
        衣柜: "衣柜乙",
      },
      _隐藏: { 基本设定: "下划线条目" },
    },
    男性角色: {
      角色丙: {
        基本设定: "设定丙",
        在场追踪: { 状态: "离场", 上次在场时间: "2001/01/01 06:00" },
        人情债: "人情债丙",
        认知: "已去掉的字段",
        位置与活动: "活动丙",
        妆容: "男性不收的字段",
      },
    },
    角色档案: { 角色甲: { 标签占位: "档案文本" } },
  };
}

const EXPECTED_CORE = [
  "世界.百科 = 百科文本",
  "世界.环境设定#1 = 环境一",
  "世界.环境设定#2 = 环境二",
  "世界.规则设定#1 = 规则一",
  "",
  "女性角色.角色甲.基本设定 = 设定甲",
  "女性角色.角色甲.衣柜 = 衣柜甲",
  "女性角色.角色甲.债务#1.内容 = 债务内容一",
  "女性角色.角色甲.债务#1.方向 = user_to_角色甲",
  "女性角色.角色甲.债务#1.性质 = 金钱",
  "女性角色.角色乙.基本设定 = 设定乙",
  "女性角色.角色乙.在场追踪.状态 = 已死亡",
  "",
  "男性角色.角色丙.基本设定 = 设定丙",
  "",
  "世界.力量动态 = 力量文本",
  "世界.当前地点 = 地点文本",
  "世界.天气 = 天气文本",
  "",
  "_user.信息 = 信息文本 第二行",
  "_user.持有物品 = 物品文本",
  "_user.持有金钱 = 100",
  "",
  "女性角色.角色甲.在场追踪.状态 = 在场",
  "女性角色.角色甲.穿着 = 穿着甲",
  "女性角色.角色甲.位置与活动 = 活动甲",
  "",
  "男性角色.角色丙.在场追踪.状态 = 离场",
  "男性角色.角色丙.人情债 = 人情债丙",
  "男性角色.角色丙.位置与活动 = 活动丙",
  "",
  "世界.时间 = 2001/01/01 08:00",
  "世界.氛围标签 = Daily",
].join("\n");

test("【当前状态】全文:行格式、稳定段与易变段的行序、段间空行", () => {
  const { stateText } = buildSubModelView({ baseData: baseFixture(), registry: buildEffectiveRegistry({}) });
  assert.equal(stateText, EXPECTED_CORE);
});

test("系统字段、旧字段、下划线键、角色档案、_char 都不出行;在场追踪只出状态", () => {
  const { stateText } = buildSubModelView({ baseData: baseFixture() });
  for (const s of [
    "服饰tag", "标签甲", "上次在场时间", "离场时长", "时长占位", "发生时间", "事件追踪", "旧字段文本",
    "_comment", "下划线", "漂移文本", "角色档案", "档案文本", "_char", "兼容文本", "男性不收的字段", "穿着乙", "衣柜乙",
    // 别称(view:"omit"、系统字段)与已去掉的 认知、妆容 不出行
    "别称", "称呼一", "称呼二", "认知", "已去掉的字段", "妆容",
  ]) {
    assert.ok(!stateText.includes(s), s);
  }
});

test("列表编号:按存储顺序从 1 起,空项不出行也不占号;viewMap 记 n、ref、token、value 与 maxN", () => {
  const base = baseFixture();
  base.世界.环境设定 = ["环境一", "", "环境三", "环境一"];
  const { stateText, viewMap } = buildSubModelView({ baseData: base });
  assert.ok(stateText.includes("世界.环境设定#1 = 环境一\n世界.环境设定#2 = 环境三\n世界.环境设定#3 = 环境一"));
  const entries = viewMap.lists.get("世界.环境设定");
  const tok1 = itemToken("环境一");
  assert.deepEqual(entries, [
    { n: 1, ref: tok1, token: tok1, value: "环境一" },
    { n: 2, ref: itemToken("环境三"), token: itemToken("环境三"), value: "环境三" },
    { n: 3, ref: `${tok1}~2`, token: tok1, value: "环境一" },
  ]);
  assert.equal(viewMap.maxN.get("世界.环境设定"), 3);
  // 对象列表
  const debts = viewMap.lists.get("女性角色.角色甲.债务");
  assert.equal(debts.length, 1);
  assert.equal(debts[0].n, 1);
  assert.equal(viewMap.maxN.get("女性角色.角色甲.债务"), 1);
  // 空列表也登记 maxN 0(新增项从 1 起编)
  assert.equal(viewMap.maxN.get("男性角色.角色丙.债务"), 0);
});

test("列表字段存成非数组时按一行整值显示", () => {
  const base = baseFixture();
  base.世界.规则设定 = "整值文本";
  const { stateText } = buildSubModelView({ baseData: base });
  assert.ok(stateText.includes("世界.规则设定 = 整值文本"));
});

test("段名含英文句点等结构符时用「」包住", () => {
  const base = { 女性角色: { "角色.点": { 基本设定: "设定文本" }, "角色#1": { 基本设定: "设定文本二" } } };
  const { stateText } = buildSubModelView({ baseData: base });
  assert.ok(stateText.includes("女性角色.「角色.点」.基本设定 = 设定文本"));
  assert.ok(stateText.includes("女性角色.「角色#1」.基本设定 = 设定文本二"));
});

test("锁标记:字段、条目、根、列表项(同值重复项共用一把锁)、对象列表项与对象子字段", () => {
  const base = baseFixture();
  base.世界.环境设定 = ["同值", "环境二", "同值"];
  const locks = {
    "世界.百科": { scope: "field" },
    [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: itemToken("同值") })]: { scope: "item" },
    "女性角色.角色甲": { scope: "row" },
    男性角色: { scope: "module" },
  };
  const { stateText } = buildSubModelView({ baseData: base, locks });
  const lines = stateText.split("\n");
  const has = (l) => lines.includes(l);
  assert.ok(has("世界.百科 = 百科文本" + LOCK));
  assert.ok(has("世界.环境设定#1 = 同值" + LOCK));
  assert.ok(has("世界.环境设定#2 = 环境二"));
  assert.ok(has("世界.环境设定#3 = 同值" + LOCK));
  assert.ok(has("世界.规则设定#1 = 规则一"));
  for (const l of lines.filter((x) => x.startsWith("女性角色.角色甲."))) assert.ok(l.endsWith(LOCK), l);
  for (const l of lines.filter((x) => x.startsWith("女性角色.角色乙."))) assert.ok(!l.endsWith(LOCK), l);
  for (const l of lines.filter((x) => x.startsWith("男性角色."))) assert.ok(l.endsWith(LOCK), l);
  assert.ok(has("_user.持有物品 = 物品文本"));

  // 对象列表项锁与对象子字段锁
  const debtKey = encodePathKey(["女性角色", "角色甲", "债务"], {
    atSeg: 2, kind: "t", id: itemToken(base.女性角色.角色甲.债务[0]),
  });
  const v2 = buildSubModelView({ baseData: base, locks: { [debtKey]: {}, "女性角色.角色甲.在场追踪.状态": {} } }).stateText;
  assert.ok(v2.includes("女性角色.角色甲.债务#1.内容 = 债务内容一" + LOCK));
  assert.ok(v2.includes("女性角色.角色甲.债务#1.性质 = 金钱" + LOCK));
  assert.ok(v2.includes("女性角色.角色甲.在场追踪.状态 = 在场" + LOCK));
  assert.ok(v2.includes("女性角色.角色甲.穿着 = 穿着甲\n"));
});

test("锁表的容器形态:对象、Map、Set、键数组结果一致", () => {
  const keys = ["世界.天气", "女性角色.角色乙"];
  const a = buildSubModelView({ baseData: baseFixture(), locks: Object.fromEntries(keys.map((k) => [k, {}])) }).stateText;
  const b = buildSubModelView({ baseData: baseFixture(), locks: new Map(keys.map((k) => [k, {}])) }).stateText;
  const c = buildSubModelView({ baseData: baseFixture(), locks: new Set(keys) }).stateText;
  const d = buildSubModelView({ baseData: baseFixture(), locks: keys }).stateText;
  assert.equal(a, b);
  assert.equal(a, c);
  assert.equal(a, d);
  assert.ok(a.includes("世界.天气 = 天气文本" + LOCK));
  assert.ok(a.includes("女性角色.角色乙.基本设定 = 设定乙" + LOCK));
});

test("改名先行:视图只出新名;新名条目同时查 renameMap 中旧键构成的锁键", () => {
  const base = baseFixture();
  const renameMap = new Map([["女性角色.旧名占位", "女性角色.角色甲"]]);
  const v1 = buildSubModelView({ baseData: base, renameMap, locks: { "女性角色.旧名占位.穿着": {} } }).stateText;
  assert.ok(v1.includes("女性角色.角色甲.穿着 = 穿着甲" + LOCK));
  assert.ok(v1.includes("女性角色.角色甲.位置与活动 = 活动甲\n"));
  assert.ok(!v1.includes("旧名占位"));
  // 条目级旧键锁覆盖新名条目的全部行
  const v2 = buildSubModelView({ baseData: base, renameMap, locks: { "女性角色.旧名占位": {} } }).stateText;
  for (const l of v2.split("\n").filter((x) => x.startsWith("女性角色.角色甲."))) assert.ok(l.endsWith(LOCK), l);
  // 旧键的列表项锁
  const debtKey = encodePathKey(["女性角色", "旧名占位", "债务"], {
    atSeg: 2, kind: "t", id: itemToken(base.女性角色.角色甲.债务[0]),
  });
  const v3 = buildSubModelView({ baseData: base, renameMap: { "女性角色.旧名占位": "女性角色.角色甲" }, locks: { [debtKey]: {} } })
    .stateText;
  assert.ok(v3.includes("女性角色.角色甲.债务#1.内容 = 债务内容一" + LOCK));
  assert.ok(v3.includes("女性角色.角色甲.穿着 = 穿着甲\n"));
  // 没有改名映射时旧键不影响新名
  const v4 = buildSubModelView({ baseData: base, locks: { "女性角色.旧名占位": {} } }).stateText;
  assert.ok(!v4.includes(LOCK));
});

test("改名后的底座(applyRenames 的结果):新名在原位置,addAlias 的旧名追加进 别称(别称不出行)", () => {
  // 底座经 meta.applyRenames 按覆盖层的改名条目改名:新键占据旧键原来的位置,旧名追加进 别称
  const raw = {
    女性角色: {
      角色丁: { 基本设定: "设定丁" },
      旧名占位: { 别称: ["称呼一"], 基本设定: "设定甲" },
      角色戊: { 基本设定: "设定戊" },
    },
  };
  const overlay = { "女性角色.旧名占位#rename": { v: { to: "新名占位", addAlias: true }, del: false, src: "你", at: "占位", rev: 1 } };
  const r = applyRenames(raw, overlay);
  assert.deepEqual(r.conflicts, []);
  const base = r.data;
  assert.deepEqual(Object.keys(base.女性角色), ["角色丁", "新名占位", "角色戊"]);
  assert.deepEqual(base.女性角色.新名占位.别称, ["称呼一", "旧名占位"]);
  const { stateText } = buildSubModelView({ baseData: base, renameMap: buildRenameMap(overlay) });
  assert.equal(
    stateText,
    [
      "女性角色.角色丁.基本设定 = 设定丁",
      "女性角色.新名占位.基本设定 = 设定甲",
      "女性角色.角色戊.基本设定 = 设定戊",
    ].join("\n"),
  );
});

test("退场角色只出 基本设定、在场追踪.状态(别称不出行),同义取值也按退场判", () => {
  const base = {
    男性角色: {
      角色丙: {
        别称: ["称呼三"],
        基本设定: "设定丙",
        在场追踪: { 状态: "已退场" },
        穿着: "穿着丙",
        位置与活动: "活动丙",
        债务: [{ 内容: "内容丙", 方向: "user_to_角色丙", 性质: "恩情" }],
      },
    },
  };
  const { stateText } = buildSubModelView({ baseData: base });
  assert.equal(
    stateText,
    ["男性角色.角色丙.基本设定 = 设定丙", "男性角色.角色丙.在场追踪.状态 = 已退场"].join("\n"),
  );
});

function moduleFixture() {
  const base = baseFixture();
  base.近期目标 = {
    目标甲: { 目标: "目标文本甲", 进展: "进展甲", 锚词: ["锚词一", "锚词二"] },
    目标乙: { 目标: "目标文本乙", 锚词: ["锚词三"] },
  };
  base.地点簿 = {
    地点甲: { 所属: "区域甲", 类型: "居所", 描述: "描述甲", 重要度: "核心" },
    地点乙: { 类型: "餐饮", 重要度: "普通" },
  };
  base.势力簿 = { 势力甲: { 描述: "描述势", 领袖: "角色甲", 状态: "存续" } };
  return base;
}

// 地点簿钩子 selectForView 的桩:{full:Set, others:string[], matchedKey}
const placeSelStub = { full: new Set(["地点甲"]), others: ["地点乙"], matchedKey: "地点甲" };

test("模块:只出启用的;地点簿按裁剪、势力簿全量都在稳定段;近期目标只出放行行、在易变段末尾之前", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["近期目标", "地点簿", "势力簿"] });
  const { stateText, viewMap } = buildSubModelView({
    baseData: moduleFixture(),
    registry,
    released: ["目标乙"],
    placeSel: placeSelStub,
    locks: { 近期目标: {}, "地点簿.地点甲.描述": {} },
  });
  const expected = EXPECTED_CORE.replace(
    "男性角色.角色丙.基本设定 = 设定丙\n\n",
    [
      "男性角色.角色丙.基本设定 = 设定丙",
      "",
      "地点簿.地点甲.所属 = 区域甲",
      "地点簿.地点甲.类型 = 居所",
      "地点簿.地点甲.描述 = 描述甲" + LOCK,
      "地点簿.地点甲.重要度 = 核心",
      "",
      "势力簿.势力甲.描述 = 描述势",
      "势力簿.势力甲.领袖 = 角色甲",
      "势力簿.势力甲.状态 = 存续",
      "",
      "",
    ].join("\n"),
  ).replace(
    "男性角色.角色丙.位置与活动 = 活动丙\n\n",
    ["男性角色.角色丙.位置与活动 = 活动丙", "", "近期目标.目标乙.目标 = 目标文本乙", "近期目标.目标乙.锚词#1 = 锚词三", "", ""].join("\n"),
  );
  assert.equal(stateText, expected);
  assert.ok(!stateText.includes("目标甲"));
  assert.ok(!stateText.includes("地点乙"));
  assert.deepEqual(viewMap.released, ["目标乙"]);
  assert.deepEqual([...viewMap.shownRows.get("地点簿")], ["地点甲"]);
  assert.deepEqual([...viewMap.shownRows.get("势力簿")], ["势力甲"]);
  assert.deepEqual([...viewMap.shownRows.get("近期目标")], ["目标乙"]);
  assert.equal(viewMap.maxN.get("近期目标.目标乙.锚词"), 1);
  assert.equal(viewMap.lists.has("近期目标.目标甲.锚词"), false);
});

test("近期目标:released 接受 {key,pos} 形态;没有放行行时整区不出;模块未启用时不出任何模块行", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["近期目标"] });
  const r1 = buildSubModelView({ baseData: moduleFixture(), registry, released: [{ key: "目标甲", pos: 0 }] });
  assert.ok(r1.stateText.includes("近期目标.目标甲.进展 = 进展甲"));
  assert.ok(r1.stateText.includes("近期目标.目标甲.锚词#2 = 锚词二"));
  assert.ok(!r1.stateText.includes("目标乙"));
  const r2 = buildSubModelView({ baseData: moduleFixture(), registry, released: [] });
  assert.ok(!r2.stateText.includes("近期目标"));
  assert.deepEqual(r2.viewMap.released, []);
  const r3 = buildSubModelView({ baseData: moduleFixture(), released: ["目标甲"], placeSel: placeSelStub });
  assert.equal(r3.stateText, EXPECTED_CORE);
  assert.equal(r3.viewMap.shownRows.size, 0);
});

test("地点簿:没有裁剪结果时全量显示(模块初始化与未裁剪)", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["地点簿"] });
  const { stateText, viewMap } = buildSubModelView({ baseData: moduleFixture(), registry });
  assert.ok(stateText.includes("地点簿.地点甲.所属 = 区域甲"));
  assert.ok(stateText.includes("地点簿.地点乙.类型 = 餐饮"));
  assert.deepEqual([...viewMap.shownRows.get("地点簿")], ["地点甲", "地点乙"]);
});

test("底座为空:【当前状态】为固定句;只有隐藏内容的底座同样为空", () => {
  assert.equal(buildSubModelView({ baseData: {} }).stateText, STATE_EMPTY_TEXT);
  assert.equal(buildSubModelView({}).stateText, STATE_EMPTY_TEXT);
  const onlyHidden = { 世界: { 事件追踪: "旧字段文本" }, 角色档案: { 角色甲: { 标签: "档案" } }, _char: { 占位: "值" } };
  const r = buildSubModelView({ baseData: onlyHidden });
  assert.equal(r.stateText, STATE_EMPTY_TEXT);
  assert.equal(r.viewMap.viewId, hashText(STATE_EMPTY_TEXT));
});

test("viewMap 与 stateText 对应;viewId 为 stateText 的哈希;底座 uid 与修订号", () => {
  const { stateText, viewMap } = buildSubModelView({ baseData: baseFixture(), baseMeta: { floor_uid: "f000000000001", rev: 4 } });
  assert.equal(viewMap.viewId, hashText(stateText));
  assert.equal(viewMap.baseUid, "f000000000001");
  assert.equal(viewMap.baseRev, 4);
  const lines = new Set(stateText.split("\n").map((l) => l.replace(LOCK, "")));
  for (const [listKey, entries] of viewMap.lists) {
    assert.equal(viewMap.maxN.get(listKey), entries.length, listKey);
    for (const e of entries) {
      const hit = [...lines].some((l) => l.startsWith(`${listKey}#${e.n} = `) || l.startsWith(`${listKey}#${e.n}.`));
      assert.ok(hit, `${listKey}#${e.n}`);
      assert.equal(e.token, itemToken(e.value));
    }
  }
  assert.equal(buildSubModelView({ baseData: baseFixture() }).viewMap.baseUid, null);
});

test("同一输入逐字相同;新角色只改变其所在位置之后的行", () => {
  const input = () => ({
    baseData: baseFixture(),
    registry: buildEffectiveRegistry({ activeModules: ["地点簿"] }),
    placeSel: placeSelStub,
    calc: { round: 3, fns },
  });
  const a = buildSubModelView(input());
  const b = buildSubModelView(input());
  assert.equal(a.stateText, b.stateText);
  assert.equal(a.calcText, b.calcText);
  assert.equal(a.viewMap.viewId, b.viewMap.viewId);

  const withNew = baseFixture();
  withNew.男性角色.角色新 = { 基本设定: "设定新" };
  const c = buildSubModelView({ baseData: withNew }).stateText;
  const prefix = EXPECTED_CORE.slice(0, EXPECTED_CORE.indexOf("男性角色.角色丙.基本设定 = 设定丙\n") + "男性角色.角色丙.基本设定 = 设定丙\n".length);
  assert.ok(c.startsWith(prefix + "男性角色.角色新.基本设定 = 设定新\n"));
});

test("【系统计算】:各行标签、顺序与出现条件", () => {
  const { calcText } = buildSubModelView({
    baseData: baseFixture(),
    calc: {
      round: 5,
      timeline: { time: "2001/01/01 09:30", place: "时间轴地点", weather: "时间轴天气" },
      fns,
    },
  });
  assert.equal(
    calcText,
    [
      "本轮轮次:5",
      "上轮场景时间:2001/01/01 08:00",
      "正文时间轴时刻:2001/01/01 09:30",
      "正文时间轴地点:时间轴地点",
      "正文时间轴天气:时间轴天气",
      "距上轮经过:90分",
      "离场角色的离场时长:角色丙 210分",
      "已退场角色:角色乙(已死亡)",
      "已有角色档案:角色甲",
    ].join("\n"),
  );
});

test("【系统计算】:非公历时间轴不出时刻与经过;差值为负不出经过;地点与天气单独出现", () => {
  const base = baseFixture();
  const r1 = buildCalcLines({ baseData: base, round: 2, timeline: { time: "2001/01/01 09:30", gregorian: false, place: "时间轴地点" }, fns });
  assert.deepEqual(r1.filter((l) => l.startsWith("正文时间轴") || l.startsWith("距上轮")), ["正文时间轴地点:时间轴地点"]);
  const r2 = buildCalcLines({ baseData: base, round: 2, timeline: { time: "2001/01/01 07:00", weather: "时间轴天气" }, fns });
  assert.ok(r2.includes("正文时间轴时刻:2001/01/01 07:00"));
  assert.ok(r2.includes("正文时间轴天气:时间轴天气"));
  assert.ok(!r2.some((l) => l.startsWith("距上轮经过")));
  assert.ok(!r2.some((l) => l.startsWith("正文时间轴地点")));
  // {date, clock} 形态
  const r3 = buildCalcLines({ baseData: base, round: 2, timeline: { date: "2001/01/01", clock: "08:30" }, fns });
  assert.ok(r3.includes("正文时间轴时刻:2001/01/01 08:30"));
  assert.ok(r3.includes("距上轮经过:30分"));
});

test("【系统计算】:离场时长的三种来源(调用方给出、按时间计算、底座记录)与只列姓名", () => {
  const base = baseFixture();
  // 没有时间函数:取底座记的 离场时长;底座也没有时只列姓名
  assert.ok(buildCalcLines({ baseData: base, round: 1 }).includes("离场角色的离场时长:角色丙"));
  base.男性角色.角色丙.在场追踪.离场时长 = "记录时长";
  assert.ok(buildCalcLines({ baseData: base, round: 1 }).includes("离场角色的离场时长:角色丙 记录时长"));
  // 没有时间轴时以底座 世界.时间 为此刻
  assert.ok(buildCalcLines({ baseData: base, round: 1, fns }).includes("离场角色的离场时长:角色丙 120分"));
  // 调用方给出的优先
  assert.ok(
    buildCalcLines({ baseData: base, round: 1, fns, awayDurations: new Map([["角色丙", "给定时长"]]) }).includes(
      "离场角色的离场时长:角色丙 给定时长",
    ),
  );
  base.女性角色.角色甲.在场追踪.状态 = "离场";
  assert.ok(
    buildCalcLines({ baseData: base, round: 1, awayDurations: { 角色甲: "时长甲", 角色丙: "时长丙" } }).includes(
      "离场角色的离场时长:角色甲 时长甲;角色丙 时长丙",
    ),
  );
});

test("【系统计算】:簿册剩余容量只列启用的地点簿与势力簿;当前地点对应、其余条目、待核对;近期目标不出现", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["近期目标", "地点簿", "势力簿"] });
  const baseMeta = { rows: { 势力簿: { 势力甲: { check: true } } } };
  const { calcText } = buildSubModelView({
    baseData: moduleFixture(),
    baseMeta,
    registry,
    released: ["目标甲"],
    placeSel: placeSelStub,
    calc: { round: 7 },
  });
  const lines = calcText.split("\n");
  assert.ok(lines.includes("簿册剩余容量:地点簿 18/20;势力簿 7/8"));
  assert.ok(lines.includes("当前地点对应:地点甲"));
  assert.ok(lines.includes("地点簿其余条目:地点乙"));
  assert.ok(lines.includes("势力簿待核对:势力甲"));
  assert.ok(!calcText.includes("近期目标"));
  assert.ok(!calcText.includes("目标甲"));
  // 顺序:容量 → 地点对应 → 其余条目 → 待核对
  const idx = (p) => lines.findIndex((l) => l.startsWith(p));
  assert.ok(idx("已有角色档案") < idx("簿册剩余容量"));
  assert.ok(idx("簿册剩余容量") < idx("当前地点对应"));
  assert.ok(idx("当前地点对应") < idx("地点簿其余条目"));
  assert.ok(idx("地点簿其余条目") < idx("势力簿待核对"));

  // 只启用势力簿;参数按注册表
  const reg2 = buildEffectiveRegistry({ activeModules: ["势力簿"], globalConfig: { module_config: { 势力簿: { soft_cap: 4 } } } });
  const c2 = buildCalcLines({ baseData: moduleFixture(), registry: reg2, round: 1 });
  assert.ok(c2.includes("簿册剩余容量:势力簿 3/4"));
  assert.ok(!c2.some((l) => l.includes("地点簿")));
  // 都不启用
  const c3 = buildCalcLines({ baseData: moduleFixture(), round: 1 });
  assert.ok(!c3.some((l) => l.startsWith("簿册剩余容量")));
});

test("【系统计算】:空簿的容量为满额", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["地点簿"] });
  const c = buildCalcLines({ baseData: {}, registry, round: 1, placeSel: { full: new Set(), others: [], matchedKey: null } });
  assert.deepEqual(c, ["本轮轮次:1", "簿册剩余容量:地点簿 20/20"]);
});

test("【系统计算】:模块钩子 calcLines 的输出优先,未知标签追加在末尾;近期目标钩子输出被忽略", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["近期目标", "地点簿", "势力簿"] });
  const moduleLines = {
    地点簿: [
      { label: "簿册剩余容量", text: "地点簿 1/2" },
      { label: "当前地点对应", text: "地点乙" },
      { label: "占位标签", text: "占位内容" },
    ],
    势力簿: [{ label: "簿册剩余容量", text: "3/4" }],
    近期目标: [{ label: "占位标签二", text: "不该出现" }],
  };
  const c = buildCalcLines({ baseData: moduleFixture(), registry, round: 1, moduleLines, placeSel: placeSelStub });
  assert.ok(c.includes("簿册剩余容量:地点簿 1/2;势力簿 3/4"));
  assert.ok(c.includes("当前地点对应:地点乙"));
  assert.ok(!c.some((l) => l.startsWith("地点簿其余条目")));
  assert.equal(c[c.length - 1], "占位标签:占位内容");
  assert.ok(!c.join("\n").includes("不该出现"));
});

test("【系统计算】:内容为空的行不出;没有任何可算内容时为空", () => {
  assert.deepEqual(buildCalcLines({}), []);
  assert.deepEqual(buildCalcLines({ baseData: {}, round: 1 }), ["本轮轮次:1"]);
  assert.equal(buildSubModelView({ baseData: {} }).calcText, "");
  // R 作为 round 的别名
  assert.deepEqual(buildCalcLines({ R: 9 }), ["本轮轮次:9"]);
});

test("【系统计算】:调用方给出的整行内容优先;extraLines 的已知标签覆盖现算、容量逐条累积;底座时间别名", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["地点簿", "势力簿"] });
  const base = moduleFixture();
  const c1 = buildCalcLines({
    baseData: base,
    registry,
    round: 3,
    placeSel: placeSelStub,
    extraLines: [
      { label: "簿册剩余容量", text: "地点簿 5/9" },
      { label: "簿册剩余容量", text: "势力簿 1/2" },
      { label: "势力簿待核对", text: ["势力甲", "势力乙"] },
      { label: "占位标签", text: "占位内容" },
    ],
  });
  assert.ok(c1.includes("簿册剩余容量:地点簿 5/9;势力簿 1/2"));
  assert.ok(c1.includes("势力簿待核对:势力甲、势力乙"));
  assert.ok(c1.includes("当前地点对应:地点甲"));
  assert.equal(c1[c1.length - 1], "占位标签:占位内容");

  const c2 = buildCalcLines({
    baseData: base,
    registry,
    round: 3,
    placeSel: placeSelStub,
    本轮轮次: "轮次占位",
    timelinePlace: "给定地点",
    placeOthers: ["其余一", "其余二"],
    capacity: null,
    retired: [],
    awayDurations: ["角色丙 给定时长", "角色丁 给定时长"],
  });
  assert.ok(c2.includes("本轮轮次:轮次占位"));
  assert.ok(c2.includes("正文时间轴地点:给定地点"));
  assert.ok(c2.includes("地点簿其余条目:其余一、其余二"));
  assert.ok(c2.includes("离场角色的离场时长:角色丙 给定时长;角色丁 给定时长"));
  assert.ok(!c2.some((l) => l.startsWith("簿册剩余容量")));
  assert.ok(!c2.some((l) => l.startsWith("已退场角色")));

  const c3 = buildCalcLines({ baseData: {}, round: 1, baseTime: "2001/01/01 08:00", timeline: { time: "2001/01/01 08:45" }, fns });
  assert.deepEqual(c3, ["本轮轮次:1", "上轮场景时间:2001/01/01 08:00", "正文时间轴时刻:2001/01/01 08:45", "距上轮经过:45分"]);
});

// ---- 核验修复第 1 轮 ----

function factionRows(n) {
  const rows = {};
  const sys = {};
  for (let i = 1; i <= n; i++) {
    const key = `势力${String(i).padStart(2, "0")}`;
    rows[key] = { 描述: `描述${i}`, 状态: "存续" };
    sys[key] = { born: 1, touched: i, ended: null, check: false, pin: false };
  }
  return { rows, sys };
}

function factionKeysIn(stateText) {
  const keys = new Set();
  for (const l of stateText.split("\n")) {
    const m = /^势力簿\.([^.]+)\./.exec(l);
    if (m) keys.add(m[1]);
  }
  return keys;
}

test("势力簿裁剪:factionSel 取真实钩子 selectForView,软上限 15、25 行时只出 16 行;不传时全量", () => {
  const registry = buildEffectiveRegistry({
    activeModules: ["势力簿"],
    globalConfig: { module_config: { 势力簿: { soft_cap: 15 } } },
  });
  const { rows, sys } = factionRows(25);
  const factionSel = MODULE_HOOKS.势力簿.selectForView({ rows, sysRows: sys, R: 30 });
  assert.equal(factionSel.full.size, 16);
  const v = buildSubModelView({ baseData: { 势力簿: rows }, registry, factionSel, calc: { round: 30 } });
  const shown = factionKeysIn(v.stateText);
  assert.equal(shown.size, 16);
  assert.deepEqual([...shown], [...factionSel.full].sort(), "按数据插入序出行");
  assert.deepEqual([...v.viewMap.shownRows.get("势力簿")], [...shown]);
  for (const k of factionSel.others) assert.ok(!v.stateText.includes(`势力簿.${k}.`), k);
  assert.ok(v.calcText.includes("簿册剩余容量:势力簿 0/15"));
  assert.deepEqual(v.diagnostics, []);
  // 不传裁剪结果(模块初始化):全量
  const all = buildSubModelView({ baseData: { 势力簿: rows }, registry });
  assert.equal(factionKeysIn(all.stateText).size, 25);
  // 裁剪结果只对势力簿生效,地点簿不受影响
  const reg2 = buildEffectiveRegistry({ activeModules: ["地点簿", "势力簿"] });
  const both = buildSubModelView({
    baseData: { 势力簿: rows, 地点簿: { 地点甲: { 类型: "居所" } } },
    registry: reg2,
    factionSel: { full: new Set(["势力01"]), others: [], matchedKey: null },
  });
  assert.ok(both.stateText.includes("地点簿.地点甲.类型 = 居所"));
  assert.deepEqual([...factionKeysIn(both.stateText)], ["势力01"]);
});

test("真实模块钩子:地点簿 selectForView 与两簿 calcLines 的结果直接交给视图,与视图自算一致", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["近期目标", "地点簿", "势力簿"] });
  const base = moduleFixture();
  base.世界.当前地点 = "区域甲地点甲";
  base.地点簿.地点丙 = { 类型: "公共", 重要度: "普通" };
  const rows = {
    地点簿: {
      地点甲: { born: 1, touched: 1, visit_round: 1, visits: 1, pin: false },
      地点乙: { born: 1, touched: 1, visit_round: 1, visits: 0, pin: false },
      地点丙: { born: 1, touched: 9, visit_round: 1, visits: 0, pin: false },
    },
    势力簿: { 势力甲: { born: 1, touched: 1, ended: null, check: true, pin: false } },
  };
  const R = 10;
  const place = MODULE_HOOKS.地点簿;
  const faction = MODULE_HOOKS.势力簿;
  const placeSel = place.selectForView({
    rows: base.地点簿,
    sysRows: rows.地点簿,
    R,
    plotText: "剧情占位",
    currentPlace: base.世界.当前地点,
  });
  const factionSel = faction.selectForView({ rows: base.势力簿, sysRows: rows.势力簿, R });
  assert.equal(placeSel.matchedKey, "地点甲");
  assert.ok(placeSel.full.has("地点丙"), "最近 5 轮内触及");
  assert.deepEqual(placeSel.others, ["地点乙"]);
  const moduleLines = {
    地点簿: place.calcLines({
      rows: base.地点簿,
      sysRows: rows.地点簿,
      params: registry.params.地点簿,
      matchedKey: placeSel.matchedKey,
      others: placeSel.others,
    }),
    势力簿: faction.calcLines({ rows: base.势力簿, sysRows: rows.势力簿, params: registry.params.势力簿 }),
  };
  const common = { baseData: base, baseMeta: { rows }, registry, released: [], placeSel, factionSel };
  const withHooks = buildSubModelView({ ...common, calc: { round: R, moduleLines, fns } });
  const selfCalc = buildSubModelView({ ...common, calc: { round: R, fns } });
  assert.equal(withHooks.stateText, selfCalc.stateText);
  assert.equal(withHooks.calcText, selfCalc.calcText);
  const lines = withHooks.calcText.split("\n");
  assert.ok(lines.includes("簿册剩余容量:地点簿 17/20;势力簿 7/8"));
  assert.ok(lines.includes("当前地点对应:地点甲"));
  assert.ok(lines.includes("地点簿其余条目:地点乙"));
  assert.ok(lines.includes("势力簿待核对:势力甲"));
  assert.ok(withHooks.stateText.includes("地点簿.地点丙.类型 = 公共"));
  assert.ok(!withHooks.stateText.includes("地点簿.地点乙."));
  assert.deepEqual(withHooks.diagnostics, []);
});

test("【系统计算】:本轮轮次接受数字文字;非数字不出这一行并记诊断", () => {
  assert.deepEqual(buildCalcLines({ round: "5" }), ["本轮轮次:5"]);
  assert.deepEqual(buildCalcLines({ R: " 7 " }), ["本轮轮次:7"]);
  assert.deepEqual(buildCalcLines({ round: 0 }), ["本轮轮次:0"]);
  const diagnostics = [];
  assert.deepEqual(buildCalcLines({ round: "占位", diagnostics }), []);
  assert.deepEqual(diagnostics, [{ code: "bad_round" }]);
  const v = buildSubModelView({ baseData: {}, calc: { round: Number.NaN } });
  assert.equal(v.calcText, "");
  assert.deepEqual(v.diagnostics.map((d) => d.code), ["bad_round"]);
});

test("【系统计算】:注入的时间函数抛错时这一项按算不出处理,视图不抛出", () => {
  const boom = {
    parseWorldTime() {
      throw new Error("占位错误");
    },
    formatAway: fns.formatAway,
  };
  const r = buildSubModelView({
    baseData: baseFixture(),
    calc: { round: 2, timeline: { time: "2001/01/01 09:30" }, fns: boom },
  });
  const lines = r.calcText.split("\n");
  assert.ok(lines.includes("正文时间轴时刻:2001/01/01 09:30"));
  assert.ok(!lines.some((l) => l.startsWith("距上轮经过")));
  // 离场时长退回底座记录(夹具里没有,只列姓名)
  assert.ok(lines.includes("离场角色的离场时长:角色丙"));
  assert.ok(r.diagnostics.length >= 1);
  assert.ok(r.diagnostics.every((d) => d.code === "calc_fn_error" && d.detail === "占位错误"));
});

test("容器形态:others 为 Set、full 为 Map 或键数组都认;认不出的形态按不裁剪处理并记诊断", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["地点簿"] });
  const base = moduleFixture();
  const calc = { round: 1, fns };
  const bySet = buildSubModelView({
    baseData: base,
    registry,
    placeSel: { full: new Map([["地点甲", true]]), others: new Set(["地点乙"]), matchedKey: null },
    calc,
  });
  assert.ok(bySet.calcText.split("\n").includes("地点簿其余条目:地点乙"));
  assert.ok(!bySet.stateText.includes("地点簿.地点乙."));
  assert.deepEqual(bySet.diagnostics, []);
  const byArr = buildSubModelView({ baseData: base, registry, placeSel: { full: ["地点乙"], others: [] }, calc });
  assert.ok(byArr.stateText.includes("地点簿.地点乙.类型 = 餐饮"));
  assert.ok(!byArr.stateText.includes("地点簿.地点甲."));
  // full 是数值、others 是普通对象:全量显示,不出"{}",各记一条诊断
  const bad = buildSubModelView({ baseData: base, registry, placeSel: { full: 3, others: { 占位: 1 } }, calc });
  assert.ok(bad.stateText.includes("地点簿.地点甲.所属 = 区域甲"));
  assert.ok(bad.stateText.includes("地点簿.地点乙.类型 = 餐饮"));
  assert.ok(!bad.calcText.includes("{}"));
  assert.ok(!bad.calcText.includes("地点簿其余条目"));
  assert.deepEqual(bad.diagnostics.map((d) => d.code), ["bad_place_sel", "bad_place_sel"]);
  // full 认不出或缺失、others 有值:视图全量显示,others 不再列为"其余条目",各记一条诊断
  for (const sel of [{ full: "地点甲", others: ["地点乙"] }, { others: ["地点乙"] }]) {
    const r = buildSubModelView({ baseData: base, registry, placeSel: sel, calc });
    assert.ok(r.stateText.includes("地点簿.地点乙.类型 = 餐饮"), JSON.stringify(sel));
    assert.ok(!r.calcText.includes("地点簿其余条目"), JSON.stringify(sel));
    assert.deepEqual(r.diagnostics.map((d) => d.code), ["bad_place_sel"], JSON.stringify(sel));
  }
  const badFaction = buildSubModelView({
    baseData: base,
    registry: buildEffectiveRegistry({ activeModules: ["势力簿"] }),
    factionSel: "占位",
    calc,
  });
  assert.ok(badFaction.stateText.includes("势力簿.势力甲.描述 = 描述势"));
  assert.deepEqual(badFaction.diagnostics.map((d) => d.code), ["bad_faction_sel"]);
});

test("值照抄回读:以等号开头、被成对引号包住的值外加一层引号,真解析器读回原值;字面 null 不出行", () => {
  const base = {
    世界: {
      百科: "=占位值",
      力量动态: '"占位值"',
      当前地点: "null",
      社会事件: "'占位值'",
      媒体焦点: "NULL ",
      天气: "“占位值”",
      环境设定: ["null", "＝占位项", "普通项", 'a"b"c'],
    },
    女性角色: { 角色甲: { 基本设定: '"null"', 在场追踪: { 状态: "在场" } } },
  };
  const { stateText, viewMap, diagnostics } = buildSubModelView({ baseData: base });
  const lines = stateText.split("\n");
  assert.ok(lines.includes('世界.百科 = "=占位值"'));
  assert.ok(lines.includes('世界.力量动态 = ""占位值""'));
  assert.ok(lines.includes("世界.社会事件 = \"'占位值'\""));
  assert.ok(lines.includes('世界.天气 = "“占位值”"'));
  assert.ok(lines.includes('世界.环境设定#1 = "＝占位项"'));
  assert.ok(lines.includes("世界.环境设定#2 = 普通项"));
  assert.ok(lines.includes('世界.环境设定#3 = a"b"c'));
  assert.ok(lines.includes('女性角色.角色甲.基本设定 = ""null""'));
  assert.ok(!stateText.includes("世界.当前地点"));
  assert.ok(!stateText.includes("世界.媒体焦点"));
  assert.equal(viewMap.maxN.get("世界.环境设定"), 3);
  assert.deepEqual(
    diagnostics.map((d) => [d.code, d.path]),
    [
      ["null_literal_hidden", "世界.环境设定"],
      ["null_literal_hidden", "世界.当前地点"],
      ["null_literal_hidden", "世界.媒体焦点"],
    ],
  );

  // 把整段视图原样当作模型输出交给真解析器:每行都读回底座原值,没有一行变成删除
  const parsed = parseOpsText("<grudge_ops>\n" + stateText + "\n</grudge_ops>", { finishReason: "stop" });
  assert.equal(parsed.invalid.length, 0);
  assert.ok(parsed.ops.every((op) => op.kind === "set"));
  const got = new Map(parsed.ops.map((op) => [op.segs.join(".") + (op.item ? `#${op.item.n}` : ""), op.value]));
  assert.equal(got.get("世界.百科"), "=占位值");
  assert.equal(got.get("世界.力量动态"), '"占位值"');
  assert.equal(got.get("世界.社会事件"), "'占位值'");
  assert.equal(got.get("世界.天气"), "“占位值”");
  assert.equal(got.get("世界.环境设定#1"), "＝占位项");
  assert.equal(got.get("世界.环境设定#3"), 'a"b"c');
  assert.equal(got.get("女性角色.角色甲.基本设定"), '"null"');
});

test("值照抄回读:首尾是抄录标记的值读不回,原样显示并记诊断", () => {
  const { stateText, diagnostics } = buildSubModelView({ baseData: { 世界: { 百科: "占位值〔此处〕" } } });
  assert.equal(stateText, "世界.百科 = 占位值〔此处〕");
  assert.deepEqual(diagnostics, [{ code: "echo_rewrites_value", path: "世界.百科" }]);
});

test("条目名或行键含换行、或「」不成对时整条不出行,【系统计算】也不列,记诊断", () => {
  const registry = buildEffectiveRegistry({ activeModules: ["地点簿"] });
  const base = {
    女性角色: {
      "甲\n乙": { 基本设定: "设定文本", 在场追踪: { 状态: "离场" } },
      角色甲: { 基本设定: "设定甲" },
      "角色「丙": { 基本设定: "设定丙", 在场追踪: { 状态: "已死亡" } },
    },
    角色档案: { "档\r案": { 标签: "占位" } },
    地点簿: { "地点\n甲": { 类型: "居所" }, 地点乙: { 类型: "餐饮" } },
  };
  const { stateText, calcText, diagnostics } = buildSubModelView({ baseData: base, registry, calc: { round: 1 } });
  assert.equal(stateText, ["女性角色.角色甲.基本设定 = 设定甲", "", "地点簿.地点乙.类型 = 餐饮"].join("\n"));
  for (const l of stateText.split("\n")) assert.ok(l === "" || / = /.test(l), l);
  assert.deepEqual(calcText.split("\n"), ["本轮轮次:1", "簿册剩余容量:地点簿 18/20"]);
  assert.deepEqual(
    diagnostics.map((d) => [d.code, d.path, d.detail]),
    [
      ["unreadable_key", "女性角色", "甲\n乙"],
      ["unreadable_key", "女性角色", "角色「丙"],
      ["unreadable_key", "地点簿", "地点\n甲"],
    ],
  );
});

test("诊断:没有任何问题时 diagnostics 为空数组;漏传时间函数只记一次;整行覆盖给了普通对象记诊断", () => {
  const ok = buildSubModelView({ baseData: baseFixture(), calc: { round: 1, fns } });
  assert.deepEqual(ok.diagnostics, []);
  // 公历时间轴与离场角色都在,却没注入时间函数:距上轮经过与现算离场时长缺失,记一条 calc_fns_missing
  const missing = buildSubModelView({ baseData: baseFixture(), calc: { round: 1, timeline: { time: "2001/01/01 09:30" } } });
  assert.ok(!missing.calcText.includes("距上轮经过"));
  assert.deepEqual(missing.diagnostics, [{ code: "calc_fns_missing" }]);
  const diagnostics = [];
  const c = buildCalcLines({ round: 1, 已退场角色: { 占位: 1 }, awayDurations: { 角色丙: "时长" }, diagnostics });
  assert.deepEqual(c, ["本轮轮次:1"]);
  assert.deepEqual(diagnostics, [{ code: "bad_calc_text", detail: "已退场角色" }]);
});

test("诊断:距上轮经过、离场时长由调用方整行给出时不现算,没注入时间函数也不记 calc_fns_missing;整行给了认不出的形态照旧现算", () => {
  const calc = { round: 1, timeline: { time: "2001/01/01 09:30" }, 距上轮经过: "给定经过", 离场角色的离场时长: "角色丙 给定时长" };
  const whole = buildSubModelView({ baseData: baseFixture(), calc });
  assert.ok(whole.calcText.includes("距上轮经过:给定经过"));
  assert.ok(whole.calcText.includes("离场角色的离场时长:角色丙 给定时长"));
  assert.deepEqual(whole.diagnostics, []);
  // 只整行给了其中一行:另一行照旧现算,缺时间函数照旧记一条
  const half = buildSubModelView({ baseData: baseFixture(), calc: { ...calc, 离场角色的离场时长: undefined } });
  assert.deepEqual(half.diagnostics, [{ code: "calc_fns_missing" }]);
  // 整行给了普通对象(认不出):照旧现算,记 bad_calc_text 与 calc_fns_missing
  const bad = buildSubModelView({ baseData: baseFixture(), calc: { ...calc, 距上轮经过: { 占位: 1 }, 离场角色的离场时长: undefined } });
  assert.deepEqual(bad.diagnostics.map((d) => d.code).sort(), ["bad_calc_text", "calc_fns_missing"]);
});
