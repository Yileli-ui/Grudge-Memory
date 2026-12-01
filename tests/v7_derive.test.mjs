// v7 派生层单测(D10 一 10)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_derive.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  parseWorldTime,
  formatAway,
  minutesBetween,
  parseTimeline,
  derivePresence,
  migrateStamps,
  updateTs,
  renderStamps,
  materializeStamps,
  parseOutfitLines,
  parseCharaSheets,
  supplementCharaSheets,
  locateOutfitOwner,
  stripStampTail,
  presenceOf,
} from "../scripts/v7/derive.js";
import { DEFAULT_STAMP_REGISTRY, buildEffectiveRegistry } from "../scripts/v7/registry.js";

const REG = DEFAULT_STAMP_REGISTRY;

test("parseWorldTime:公历日数计算、架空年份(一到五位)、非法格式返回 null", () => {
  const a = parseWorldTime("2026/01/05 09:05");
  assert.deepEqual({ y: a.y, m: a.m, d: a.d, hh: a.hh, mm: a.mm }, { y: 2026, m: 1, d: 5, hh: 9, mm: 5 });
  assert.equal(parseWorldTime("2026/01/06 09:05").minutes - a.minutes, 1440);
  assert.ok(parseWorldTime("9417/06/12 13:45"));
  assert.ok(parseWorldTime("12345/01/01 00:00"));
  assert.ok(parseWorldTime("1/01/01 00:00"));
  // 跨年、闰年
  assert.equal(minutesBetween("2024/03/01 00:00", "2024/02/28 00:00"), 2 * 1440);
  assert.equal(minutesBetween("2023/03/01 00:00", "2023/02/28 00:00"), 1440);
  assert.equal(minutesBetween("2026/01/01 00:10", "2025/12/31 23:50"), 20);
  // 全角与分隔符归一
  assert.ok(parseWorldTime("２０２６-1-5 9:05"));
  for (const bad of ["2026/13/01 10:00", "2026/02/30 10:00", "2026/01/01 24:00", "2026/01/01 10:60", "占位", "", null, {}]) {
    assert.equal(parseWorldTime(bad), null, String(bad));
  }
  assert.equal(minutesBetween("占位", "2026/01/01 00:00"), null);
});

test("formatAway:各档与省略(与 v6 口径一致)", () => {
  assert.equal(formatAway(0), "0 分钟");
  assert.equal(formatAway(45), "45 分钟");
  assert.equal(formatAway(60), "1 小时");
  assert.equal(formatAway(272), "4 小时 32 分");
  assert.equal(formatAway(1439), "23 小时 59 分");
  assert.equal(formatAway(1440), "1 天");
  assert.equal(formatAway(3 * 1440 + 14 * 60 + 5), "3 天 14 小时");
  assert.equal(formatAway(-1), "");
  assert.equal(formatAway(NaN), "");
});

const TL8 = "『✨ 2026/01/05 · 星期一 · 09:05 · 上午 · 距上轮：+9汉 · 地甲·地乙→地丙 · 在场：甲、乙(占位) · 晴，微风 ✨』";
const TL7 = "『✨ 2026/1/5 · 星期一 · 9:05 · 上午 · 地丁 · 在场：甲 · 阴 ✨』";

test("parseTimeline:八段与七段、公历判定、在场段前一段为地点、末段为天气", () => {
  const t8 = parseTimeline("Assistant: " + TL8 + "\n正文");
  assert.equal(t8.segs.length, 8);
  assert.equal(t8.gregorian, true);
  assert.equal(t8.time, "2026/01/05 09:05");
  assert.equal(t8.date, "2026/01/05");
  assert.equal(t8.clock, "09:05");
  assert.equal(t8.place, "地甲·地乙→地丙", "段内无空格的间隔点不是分隔符");
  assert.equal(t8.weather, "晴，微风");
  assert.deepEqual(t8.present, ["甲", "乙"]);
  const t7 = parseTimeline(TL7);
  assert.equal(t7.segs.length, 7);
  assert.equal(t7.time, "2026/01/05 09:05", "月日时分补零");
  assert.equal(t7.place, "地丁");
  assert.equal(t7.weather, "阴");
});

test("parseTimeline:历法卡只给原文不给时刻;没有在场段不出地点与天气;没有时间轴为 null", () => {
  const cal = parseTimeline("『✨ 占位纪元占位年 · 月相 · 未时三刻 · 午后 · 地戊 · 在场：甲 · 雨 ✨』");
  assert.equal(cal.gregorian, false);
  assert.equal(cal.time, null);
  assert.ok(cal.raw.includes("未时三刻"));
  assert.equal(cal.place, "地戊");
  assert.equal(cal.weather, "雨");
  const noPresent = parseTimeline("『✨ 2026/01/05 · 星期一 · 09:05 · 地己 ✨』");
  assert.equal(noPresent.gregorian, true);
  assert.equal(noPresent.place, null);
  assert.equal(noPresent.weather, null);
  // 在场段不紧挨最后一段时不给天气
  const mid = parseTimeline("『✨ 2026/01/05 · 星期一 · 09:05 · 地庚 · 在场：甲 · 段一 · 段二 ✨』");
  assert.equal(mid.place, "地庚");
  assert.equal(mid.weather, null);
  assert.equal(parseTimeline("没有时间轴"), null);
  assert.equal(parseTimeline(null), null);
});

function chars(extra = {}) {
  return {
    世界: { 时间: "2026/01/05 12:00" },
    女性角色: {
      在: { 在场追踪: { 状态: "在场", 上次在场时间: "2026/01/05 08:00", 离场时长: "占位" } },
      离: { 在场追踪: { 状态: "离场", 上次在场时间: "2026/01/05 09:30" } },
      退: { 在场追踪: { 状态: "已死亡", 上次在场时间: "2026/01/01 00:00", 离场时长: "占位" } },
      ...extra,
    },
  };
}

test("derivePresence:在场刷新时刻并删离场时长;离场按时刻差算;退场不动", () => {
  const d = chars();
  const notes = derivePresence(d, null, {});
  assert.deepEqual(notes, []);
  assert.deepEqual(d.女性角色.在.在场追踪, { 状态: "在场", 上次在场时间: "2026/01/05 12:00" });
  assert.equal(d.女性角色.离.在场追踪.离场时长, "2 小时 30 分");
  assert.equal(d.女性角色.离.在场追踪.上次在场时间, "2026/01/05 09:30");
  assert.equal(d.女性角色.退.在场追踪.离场时长, "占位");
});

test("derivePresence:离场缺上次在场时间且底座为在场时取底座时间;解析不了或为负记注释", () => {
  const d = chars({ 缺: { 在场追踪: { 状态: "离场" } }, 负: { 在场追踪: { 状态: "离场", 上次在场时间: "2026/01/06 00:00" } } });
  const prev = { 世界: { 时间: "2026/01/05 11:00" }, 女性角色: { 缺: { 在场追踪: { 状态: "在场" } } } };
  const notes = derivePresence(d, prev, {});
  assert.equal(d.女性角色.缺.在场追踪.上次在场时间, "2026/01/05 11:00");
  assert.equal(d.女性角色.缺.在场追踪.离场时长, "1 小时");
  assert.deepEqual(notes, [{ what: "女性角色.负", reason: "离场时长未计算" }]);
  const bad = { 世界: { 时间: "占位" }, 女性角色: { 离: { 在场追踪: { 状态: "离场", 上次在场时间: "2026/01/05 09:30" } } } };
  assert.deepEqual(derivePresence(bad, null, {}), [{ what: "女性角色.离", reason: "离场时长未计算" }]);
});

test("derivePresence:两项被锁时跳过;only 只处理指定角色;状态经同义归一", () => {
  const d = chars({ 同: { 在场追踪: { 状态: "离开", 上次在场时间: "2026/01/05 11:00" } } });
  derivePresence(d, null, { isLocked: (segs) => segs[1] === "离", only: new Set(["女性角色.同"]) });
  assert.equal(d.女性角色.同.在场追踪.离场时长, "1 小时");
  assert.equal(d.女性角色.离.在场追踪.离场时长, undefined);
  assert.equal(d.女性角色.在.在场追踪.上次在场时间, "2026/01/05 08:00", "不在 only 里不处理");
  const d2 = chars();
  derivePresence(d2, null, { isLocked: (segs) => segs[1] === "离" });
  assert.equal(d2.女性角色.离.在场追踪.离场时长, undefined, "两项都锁时跳过");
  assert.equal(presenceOf({ 在场追踪: { 状态: "身亡" } }), "已死亡");
});

test("migrateStamps:无空格与一个空格的尾戳都剥进时效表;清单外字段不碰;世界字段 r 记为 R−3", () => {
  const data = {
    世界: { 天气: "晴 [2026/01/01 10:00]", 社会事件: "占位[2026/01/02 10:00]", 百科: "百科[2026/01/03 10:00]" },
    女性角色: {
      甲: {
        身体状态: "占位[2026/01/04 10:00]",
        基本设定: "设定[2026/01/05 10:00]",
        穿着: "无戳",
        债务: [{ 内容: "债[2026/01/06 10:00]" }],
      },
    },
  };
  const snapshot = JSON.stringify(data);
  const { data: out, ts } = migrateStamps(data, { ts: { "世界.天气": { t: "旧", r: 1 }, "女性角色.甲.穿着": { t: "2025/01/01 00:00", r: 2 } } }, REG, 10);
  assert.equal(JSON.stringify(data), snapshot, "不改入参");
  assert.equal(out.世界.天气, "晴");
  assert.equal(out.世界.社会事件, "占位");
  assert.equal(out.世界.百科, "百科[2026/01/03 10:00]");
  assert.equal(out.女性角色.甲.身体状态, "占位");
  assert.equal(out.女性角色.甲.基本设定, "设定[2026/01/05 10:00]");
  assert.equal(out.女性角色.甲.债务[0].内容, "债[2026/01/06 10:00]");
  assert.deepEqual(ts["世界.天气"], { t: "2026/01/01 10:00", r: 7 }, "剥出的优先,r = R − 3");
  assert.deepEqual(ts["世界.社会事件"], { t: "2026/01/02 10:00", r: 7 });
  assert.deepEqual(ts["女性角色.甲.身体状态"], { t: "2026/01/04 10:00", r: 10 });
  assert.deepEqual(ts["女性角色.甲.穿着"], { t: "2025/01/01 00:00", r: 2 }, "底座原有条目保留");
  // 幂等
  const again = migrateStamps(out, { ts }, REG, 10);
  assert.equal(again.data, out, "没有戳时原样返回");
  assert.deepEqual(again.ts, ts);
});

test("updateTs:在场删全部条目;离场的写入字段记本轮时刻,未写且无条目的记上次在场时间;退场不新增;世界字段变化才更新", () => {
  const prev = {
    世界: { 时间: "2026/01/05 10:00", 天气: "晴", 社会事件: "事一" },
    女性角色: {
      在: { 在场追踪: { 状态: "在场" }, 穿着: "衣" },
      离: { 在场追踪: { 状态: "在场" }, 穿着: "衣", 物品表: "物" },
      退: { 在场追踪: { 状态: "离场" }, 穿着: "衣" },
    },
  };
  const next = {
    世界: { 时间: "2026/01/05 12:00", 天气: "雨", 社会事件: "事一" },
    女性角色: {
      在: { 在场追踪: { 状态: "在场" }, 穿着: "衣" },
      离: { 在场追踪: { 状态: "离场", 上次在场时间: "2026/01/05 11:00" }, 穿着: "新衣", 物品表: "物", 身体详情: "" },
      退: { 在场追踪: { 状态: "永久退场" }, 穿着: "衣", 物品表: "物" },
    },
  };
  const ts0 = {
    "女性角色.在.穿着": { t: "x", r: 1 },
    "女性角色.离.身体详情": { t: "x", r: 1 },
    "女性角色.退.穿着": { t: "y", r: 1 },
    "世界.社会事件": { t: "z", r: 2 },
    "女性角色.已删.穿着": { t: "w", r: 1 },
  };
  const ts = updateTs(prev, next, ts0, 5, REG);
  assert.equal(ts["女性角色.在.穿着"], undefined);
  assert.deepEqual(ts["女性角色.离.穿着"], { t: "2026/01/05 12:00", r: 5 });
  assert.deepEqual(ts["女性角色.离.物品表"], { t: "2026/01/05 11:00", r: 5 });
  assert.equal(ts["女性角色.离.身体详情"], undefined, "变空删条目");
  assert.deepEqual(ts["女性角色.退.穿着"], { t: "y", r: 1 }, "退场保留已有条目");
  assert.equal(ts["女性角色.退.物品表"], undefined, "退场不新增");
  assert.deepEqual(ts["世界.天气"], { t: "2026/01/05 12:00", r: 5 });
  assert.deepEqual(ts["世界.社会事件"], { t: "z", r: 2 });
  assert.equal(ts["女性角色.已删.穿着"], undefined, "条目已不存在的角色删除");
  assert.ok(ts0["女性角色.在.穿着"], "不改入参");
  // only:只处理指定角色
  const ts2 = updateTs(prev, next, ts0, 5, REG, { only: new Set(["女性角色.离"]) });
  assert.deepEqual(ts2["女性角色.在.穿着"], { t: "x", r: 1 });
  assert.deepEqual(ts2["女性角色.离.穿着"], { t: "2026/01/05 12:00", r: 5 });
});

test("renderStamps:离场才渲染角色字段;世界字段满三轮才渲染;不重复加戳;不改入参", () => {
  const view = {
    世界: { 天气: "晴", 社会事件: "事" },
    女性角色: {
      离: { 在场追踪: { 状态: "离场" }, 穿着: "衣", 物品表: "物[2026/01/01 00:00]" },
      在: { 在场追踪: { 状态: "在场" }, 穿着: "衣" },
    },
  };
  const ts = {
    "世界.天气": { t: "2026/01/02 00:00", r: 7 },
    "世界.社会事件": { t: "2026/01/03 00:00", r: 8 },
    "女性角色.离.穿着": { t: "2026/01/04 00:00", r: 1 },
    "女性角色.离.物品表": { t: "2026/01/05 00:00", r: 1 },
    "女性角色.在.穿着": { t: "2026/01/06 00:00", r: 1 },
  };
  const snap = JSON.stringify(view);
  const out = renderStamps(view, ts, 10, REG);
  assert.equal(JSON.stringify(view), snap);
  assert.equal(out.世界.天气, "晴[2026/01/02 00:00]");
  assert.equal(out.世界.社会事件, "事", "10 − 8 < 3 不渲染");
  assert.equal(out.女性角色.离.穿着, "衣[2026/01/04 00:00]");
  assert.equal(out.女性角色.离.物品表, "物[2026/01/01 00:00]");
  assert.equal(out.女性角色.在.穿着, "衣");
  assert.equal(renderStamps(view, {}, 10, REG), view, "没有条目原样返回");
  assert.equal(renderStamps(view, null, 10, REG), view);
  assert.equal(renderStamps(view, ts, undefined, REG).世界.天气, "晴", "没有轮次时世界字段不渲染");
  // 有效注册表的时效字段清单同样生效
  const reg = buildEffectiveRegistry({ cardConfig: { stamp_fields: ["物品表"] } });
  const out2 = renderStamps(view, ts, 10, reg);
  assert.equal(out2.女性角色.离.穿着, "衣", "卡上清单不含穿着");
});

test("materializeStamps:按渲染规则把戳写回字段本身,$meta 原样保留", () => {
  const data = {
    女性角色: { 离: { 在场追踪: { 状态: "离场" }, 穿着: "衣" } },
    $meta: { round: 5, ts: { "女性角色.离.穿着": { t: "2026/01/04 00:00", r: 5 } } },
  };
  const out = materializeStamps(data, data.$meta.ts, data.$meta.round, REG);
  assert.equal(out.女性角色.离.穿着, "衣[2026/01/04 00:00]");
  assert.equal(out.$meta, data.$meta);
  assert.equal(data.女性角色.离.穿着, "衣");
  assert.equal(materializeStamps(data, undefined, undefined, REG).女性角色.离.穿着, "衣[2026/01/04 00:00]", "缺省取 $meta");
});

test("stripStampTail:只剥值尾一个戳", () => {
  assert.deepEqual(stripStampTail("占位 [2026/01/01 10:00]"), { value: "占位", stamp: "2026/01/01 10:00" });
  assert.deepEqual(stripStampTail("占位"), { value: "占位", stamp: null });
  assert.deepEqual(stripStampTail(5), { value: 5, stamp: null });
});

test("parseOutfitLines:逐行解析、括号续行并入上一行、坏行单列;没有块为 found:false", () => {
  const body = "正文\n<outfit_state>\n甲: tag1, tag2\n(续行)\n乙：tag3\n坏行没有冒号\n</outfit_state>";
  const r = parseOutfitLines(body);
  assert.equal(r.found, true);
  assert.deepEqual([...r.rows], [["甲", "tag1, tag2(续行)"], ["乙", "tag3"]]);
  assert.deepEqual(r.bad, ["坏行没有冒号"]);
  const lead = parseOutfitLines("<outfit_state>\n(无主续行)\n</outfit_state>");
  assert.deepEqual(lead.bad, ["(无主续行)"]);
  assert.deepEqual(parseOutfitLines("无块"), { rows: new Map(), bad: [], found: false });
});

test("parseCharaSheets:按块开放抄录标签,同名块合并;坏行记在 bad 上", () => {
  const body = [
    '<chara_sheet name="甲">',
    "外观: 占位外观",
    "妆容: 占位妆",
    "_隐: 不收",
    "无冒号行",
    "</chara_sheet>",
    "<chara_sheet name='乙 丙'>",
    "外观：占位二",
    "</chara_sheet>",
    '<chara_sheet name="甲">',
    "外观: 覆盖",
    "</chara_sheet>",
    "<chara_sheet>缺名</chara_sheet>",
  ].join("\n");
  const m = parseCharaSheets(body);
  assert.deepEqual([...m.keys()], ["甲", "乙 丙"]);
  assert.deepEqual([...m.get("甲")], [["外观", "覆盖"], ["妆容", "占位妆"]]);
  assert.equal(m.get("乙 丙").get("外观"), "占位二");
  assert.equal(m.bad.length, 3);
  assert.equal(Object.keys(m).includes("bad"), false, "bad 不可枚举");
  assert.equal(parseCharaSheets("无块").size, 0);
});

test("parseCharaSheets:块上漏写 name 时回退取块内姓名行当条目名,该行不再当字段;值太长或没有姓名行仍算缺名", () => {
  const body = [
    "<chara_sheet>",
    "姓名：林知夏",
    "性别：女 ｜ 年龄：20岁",
    "外貌（DNA，入画时逐字沿用）: 占位外貌",
    "</chara_sheet>",
    "<chara_sheet>",
    "name: Emily Carter",
    "外观: 占位",
    "</chara_sheet>",
    "<chara_sheet>",
    "姓名：这个值太长了不可能是一个人的名字所以不认",
    "外观: 占位",
    "</chara_sheet>",
    "<chara_sheet>",
    "外观: 没有姓名行",
    "</chara_sheet>",
  ].join("\n");
  const m = parseCharaSheets(body);
  assert.deepEqual([...m.keys()], ["林知夏", "Emily Carter"]);
  assert.deepEqual([...m.get("林知夏")], [["性别", "女 ｜ 年龄：20岁"], ["外貌（DNA，入画时逐字沿用）", "占位外貌"]]);
  assert.equal(m.get("林知夏").has("姓名"), false, "姓名行用作条目名后不再当字段");
  assert.equal(m.get("Emily Carter").get("外观"), "占位");
  assert.equal(m.bad.length, 2, "值太长的和没有姓名行的两块算缺名");
  assert.ok(m.bad.every((b) => b.name === null));
  // 有 name 属性时照旧,块内姓名行当普通字段
  const m2 = parseCharaSheets('<chara_sheet name="甲">\n姓名: 乙\n外观: 占位\n</chara_sheet>');
  assert.deepEqual([...m2.get("甲")], [["姓名", "乙"], ["外观", "占位"]]);
});

test("supplementCharaSheets:前面 AI 楼的档案块补进本楼;本楼与底座已有的不动;同名取最近;用户楼与窗口外不看", () => {
  const ai = (mes) => ({ is_user: false, mes });
  const user = (mes) => ({ is_user: true, mes });
  const blk = (name, v) => `<chara_sheet name="${name}">\n外观: ${v}\n</chara_sheet>`;
  const chat = [
    ai(blk("远", "窗口外")),
    ai(blk("甲", "旧版")),
    user(blk("戊", "用户楼不算")),
    ai(`${blk("甲", "新版")}\n${blk("乙", "乙的")}`),
    ai(blk("丁", "底座已有")),
    ai("<chara_sheet>\n姓名：丙\n外观: 无属性回退\n</chara_sheet>"),
    ai(blk("己", "本楼自己")),
  ];
  const own = parseCharaSheets(chat[6].mes);
  const out = supplementCharaSheets(chat, 6, { 丁: { 外观: "x" } }, own, { lookback: 5 });
  assert.equal(out, own, "补在本楼的 Map 上");
  assert.deepEqual([...out.keys()].sort(), ["丙", "乙", "己", "甲"].sort());
  assert.equal(out.get("甲").get("外观"), "新版", "同名取最近的一块");
  assert.equal(out.get("丙").get("外观"), "无属性回退", "缺 name 属性的块也经姓名行回退捡回");
  assert.equal(out.has("丁"), false, "底座已有的不动");
  assert.equal(out.has("戊"), false, "用户楼不看");
  assert.equal(out.has("远"), false, "窗口外不看");
  assert.equal(out.bad.length, 0, "bad 只算本楼自己的");
  assert.equal(supplementCharaSheets(chat, 6, null, null, { lookback: 20 }).has("远"), true, "本楼没有块时新建 Map,缺省窗口够大");
  assert.equal(supplementCharaSheets(chat, 0, null, null).size, 0, "第 0 楼前面没有楼");
});

test("locateOutfitOwner:女性精确键 → 别称唯一;对应到男性给出男性组;多人共用别称为 null", () => {
  const data = {
    女性角色: { 甲: { 别称: ["阿一"] }, 乙: { 别称: ["共"] } },
    男性角色: { 丁: { 别称: ["阿二", "共"] } },
  };
  assert.deepEqual(locateOutfitOwner(data, "甲"), { group: "女性角色", name: "甲" });
  assert.deepEqual(locateOutfitOwner(data, "阿一"), { group: "女性角色", name: "甲" });
  assert.deepEqual(locateOutfitOwner(data, "阿二"), { group: "男性角色", name: "丁" });
  assert.equal(locateOutfitOwner(data, "共"), null);
  assert.equal(locateOutfitOwner(data, "无"), null);
});
