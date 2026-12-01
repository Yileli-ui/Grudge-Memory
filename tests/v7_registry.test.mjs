// v7 模块注册表单测(D10 一 5)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_registry.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  REGISTRY_VERSION,
  CORE_DEFS,
  MODULE_DEFS,
  ALL_DEFS,
  PSEUDO_PATHS,
  DEPRECATED,
  RESET_SCOPES,
  DEFAULT_STAMP_FIELDS,
  DEFAULT_STAMP_REGISTRY,
  WORLD_STALE_ROUNDS,
  PARAM_RANGES,
  RETIRED_STATES,
  ATMOSPHERE_VALUES,
  PRESENCE_VALUES,
  DEBT_NATURE_VALUES,
  PLACE_TYPE_VALUES,
  PLACE_IMPORTANCE_VALUES,
  FACTION_STATUS_VALUES,
  getFieldMeta,
  getModuleDef,
  canonicalRoot,
  isKnownField,
  isSystemField,
  isOpenLabel,
  normalizeEnum,
  normalizeTime,
  normalizeToPair,
  clampParam,
  buildEffectiveRegistry,
} from "../scripts/v7/registry.js";
import { MODULE_ROOTS, ALL_ROOTS } from "../scripts/status_roots.js";

// 字段表逐项核对的简表:[字段名, 类型, protectedDelete, stamp, stable, appendSoft, appendOnly]
function brief(def) {
  return Object.entries(def.fields).map(([name, m]) => [
    name, m.type, m.protectedDelete, m.stamp, m.stable, m.appendSoft, m.appendOnly,
  ]);
}

test("核心 6 根与三个模块根齐全,根序固定", () => {
  assert.equal(typeof REGISTRY_VERSION, "string");
  assert.ok(REGISTRY_VERSION.length > 0);
  assert.deepEqual(Object.keys(CORE_DEFS), ["世界", "_user", "_char", "女性角色", "男性角色", "角色档案"]);
  assert.deepEqual(Object.keys(MODULE_DEFS).sort(), [...MODULE_ROOTS].sort());
  assert.deepEqual(Object.keys(ALL_DEFS), [...Object.keys(CORE_DEFS), ...Object.keys(MODULE_DEFS)]);
  assert.equal(CORE_DEFS.世界.kind, "singleton");
  assert.equal(CORE_DEFS._user.kind, "singleton");
  assert.equal(CORE_DEFS._char.kind, "compat");
  for (const r of ["女性角色", "男性角色", "角色档案"]) assert.equal(CORE_DEFS[r].kind, "entity_dict");
  for (const r of MODULE_ROOTS) {
    assert.equal(MODULE_DEFS[r].kind, "entity_dict");
    assert.equal(MODULE_DEFS[r].isModule, true);
  }
  assert.ok(Object.isFrozen(CORE_DEFS) && Object.isFrozen(CORE_DEFS.世界.fields.百科));
});

test("世界 字段表:名称、顺序、类型、保护、时效、stable 与设计 D1 二 1、A6 五(二)一致", () => {
  assert.deepEqual(brief(CORE_DEFS.世界), [
    ["百科", "text", "none", null, true, false, false],
    ["环境设定", "list_text", "whole", null, true, false, false],
    ["规则设定", "list_text", "whole", null, true, false, false],
    ["力量动态", "text", "none", null, false, false, false],
    ["当前地点", "text", "none", null, false, false, false],
    ["社会事件", "text", "none", "world", false, false, false],
    ["媒体焦点", "text", "none", null, false, false, false],
    ["天气", "text", "none", "world", false, false, false],
    ["时间", "time", "none", null, false, false, false],
    ["氛围标签", "enum", "none", null, false, false, false],
  ]);
  const w = CORE_DEFS.世界.fields;
  assert.equal(w.百科.maxLen, 2000);
  assert.equal(w.环境设定.itemMaxLen, 400);
  assert.equal(w.当前地点.maxLen, 200);
  assert.equal(w.天气.maxLen, 300);
  assert.equal(w.时间.required, "per_round");
  assert.equal(w.时间.derived, "world_time");
  assert.equal(w.氛围标签.required, "per_round");
  assert.deepEqual([...w.氛围标签.values], ["Daily", "Event", "Mechanism", "Rule", "Sexual"]);
  assert.equal(CORE_DEFS.世界.protectedRoot, true);
  // 隐藏键:旧字段与英文漂移键
  for (const k of ["事件追踪", "事件历史", "互动与因果律", "current_location", "media_focus"]) {
    assert.ok(CORE_DEFS.世界.hidden.includes(k), k);
    assert.equal(getFieldMeta("世界", null, k), null, k);
  }
});

test("_user 字段表与隐藏键", () => {
  assert.deepEqual(brief(CORE_DEFS._user), [
    ["信息", "text", "none", null, false, false, false],
    ["持有物品", "text", "none", null, false, false, false],
    ["持有金钱", "number_or_text", "none", null, false, false, false],
  ]);
  for (const k of ["身体状态", "information", "held_items", "info", "items"]) {
    assert.ok(CORE_DEFS._user.hidden.includes(k), k);
    assert.equal(isKnownField("_user", k), false, k);
  }
});

test("女性角色 字段表:顺序、类型、保护、时效、stable、appendSoft 与只增", () => {
  assert.deepEqual(brief(CORE_DEFS.女性角色), [
    ["别称", "list_text", "none", null, true, false, false],
    ["基本设定", "text", "field", null, true, false, false],
    ["在场追踪", "obj", "none", null, false, false, false],
    ["身体状态", "text", "none", "char", false, false, false],
    ["身体详情", "text", "none", "char", false, false, false],
    ["穿着", "text", "none", "char", false, false, false],
    ["衣柜", "text_append", "field", null, true, false, true],
    ["服饰tag", "text", "field", null, false, false, false],
    ["人情债", "text", "none", "char", false, false, false],
    ["物品表", "text", "none", "char", false, false, false],
    ["NSFW癖好", "text", "field", null, true, true, false],
    ["NSFW经历", "text", "field", null, true, true, false],
    ["位置与活动", "text", "none", "char", false, false, false],
    ["债务", "list_obj", "none", null, true, false, false],
  ]);
  const f = CORE_DEFS.女性角色.fields;
  assert.equal(f.别称.itemMaxLen, 30);
  // 别称:系统字段(模型不写),你可以改;不进副模型视图、不注入主模型、面板不显示
  assert.equal(f.别称.system, true);
  assert.equal(f.别称.userEditable, true);
  assert.equal(f.别称.view, "omit");
  assert.equal(f.别称.inject, "none");
  assert.equal(f.别称.panel, "hide");
  assert.equal(f.别称.editor, "readonly");
  assert.equal(isSystemField(f.别称), true);
  assert.equal(f.基本设定.required, "on_create");
  assert.equal(f.基本设定.default, "");
  assert.equal(f.衣柜.appendSep, "；");
  assert.equal(f.衣柜.maxLen, 4000);
  assert.equal(f.服饰tag.system, true);
  assert.equal(f.服饰tag.derived, "outfit");
  assert.equal(f.服饰tag.view, "omit");
  assert.equal(f.服饰tag.inject, "main");
  assert.equal(f.服饰tag.userEditable, true);
  assert.equal(f.服饰tag.editor, "text");
  for (const k of ["身体详情", "服饰tag", "人情债", "NSFW癖好", "NSFW经历"]) {
    assert.deepEqual(f[k].groupsOnly, ["女性角色"], k);
  }
  // 普通字段没有 userEditable 标记
  assert.equal(f.穿着.userEditable, undefined);
  // 离场瞬时的基线重置范围
  const resetFields = Object.entries(f).filter(([, m]) => m.resetScope === "离场瞬时").map(([n]) => n);
  assert.deepEqual(resetFields, ["身体状态", "身体详情"]);
  // 在场追踪 子字段
  const pt = f.在场追踪.sub;
  assert.deepEqual(Object.keys(pt), ["状态", "上次在场时间", "离场时长"]);
  assert.deepEqual([...pt.状态.values], ["在场", "离场", "已死亡", "永久退场"]);
  assert.equal(pt.状态.default, "在场");
  assert.equal(pt.状态.required, "on_create");
  assert.equal(pt.上次在场时间.system, true);
  assert.equal(pt.上次在场时间.derived, "presence_last");
  assert.equal(pt.上次在场时间.view, "calc");
  assert.equal(pt.离场时长.derived, "presence_away");
  // 债务 子字段
  const debt = f.债务.sub;
  assert.deepEqual(Object.keys(debt), ["内容", "方向", "性质", "发生时间"]);
  assert.equal(debt.内容.required, "on_create");
  assert.equal(debt.内容.maxLen, 300);
  assert.equal(debt.方向.type, "pattern");
  assert.deepEqual(debt.方向.pattern, { kind: "to_pair" });
  assert.deepEqual([...debt.性质.values], ["金钱", "恩情", "庇护", "承诺", "帮助", "其他"]);
  assert.equal(debt.性质.default, "其他");
  assert.equal(debt.发生时间.system, true);
  assert.equal(debt.发生时间.derived, "debt_time");
  // 隐藏
  for (const k of ["当前动机", "心理弧线", "地点与活动", "持有金钱", "认知", "妆容", "presence_tracking", "wardrobe"]) {
    assert.ok(CORE_DEFS.女性角色.hidden.includes(k), k);
    assert.equal(isKnownField("女性角色", k), false, k);
  }
  assert.equal(CORE_DEFS.女性角色.entityKey.aliasField, "别称");
  assert.equal(CORE_DEFS.女性角色.entityKey.uiMax, 40);
});

test("男性角色:字段子集同女性元数据,人情债、身体详情为 tolerated", () => {
  assert.deepEqual(Object.keys(CORE_DEFS.男性角色.fields), [
    "别称", "基本设定", "在场追踪", "身体状态", "穿着", "衣柜", "物品表", "位置与活动", "债务",
  ]);
  assert.deepEqual([...CORE_DEFS.男性角色.tolerated], ["人情债", "身体详情"]);
  for (const k of ["人情债", "身体详情"]) {
    const m = getFieldMeta("男性角色", null, k);
    assert.ok(m, k);
    assert.equal(m.tolerated, true, k);
    assert.equal(m.stamp, "char", k);
    assert.equal(m.groupsOnly, null, k);
  }
  for (const k of ["认知", "妆容", "服饰tag", "NSFW癖好", "NSFW经历"]) {
    assert.equal(getFieldMeta("男性角色", null, k), null, k);
  }
  for (const k of ["认知", "妆容"]) assert.ok(CORE_DEFS.男性角色.hidden.includes(k), k);
  // 别称 与女性同一份元数据:系统字段、你可改、不进视图与主模型
  const alias = CORE_DEFS.男性角色.fields.别称;
  assert.equal(isSystemField(alias), true);
  assert.equal(alias.userEditable, true);
  assert.equal(alias.view, "omit");
  assert.equal(alias.inject, "none");
  assert.equal(CORE_DEFS.男性角色.fields.衣柜.appendOnly, true);
  assert.equal(CORE_DEFS.男性角色.fields.基本设定.protectedDelete, "field");
});

test("角色档案:开放标签,下划线开头与超 20 字不是合法字段名", () => {
  const m = getFieldMeta("角色档案", null, "标签占位");
  assert.ok(m);
  assert.equal(m.type, "open_text");
  assert.equal(m.maxLen, 2000);
  assert.equal(m.view, "omit");
  assert.equal(m.inject, "main");
  assert.equal(getFieldMeta("角色档案", null, "_标签"), null);
  assert.equal(getFieldMeta("角色档案", null, "占".repeat(21)), null);
  assert.ok(getFieldMeta("角色档案", null, "占".repeat(20)));
  assert.equal(isOpenLabel(""), false);
  assert.equal(CORE_DEFS.角色档案.protectedRoot, true);
  assert.equal(CORE_DEFS.角色档案.protectedEntity, true);
});

test("getFieldMeta:别名根、子字段、下划线键、未知根与未知字段", () => {
  assert.equal(canonicalRoot("world"), "世界");
  assert.equal(canonicalRoot("主角"), "_user");
  assert.equal(canonicalRoot("档案"), "角色档案");
  assert.equal(getFieldMeta("world", null, "百科"), CORE_DEFS.世界.fields.百科);
  assert.equal(getFieldMeta("女性角色", "女性角色", "在场追踪", "状态"), CORE_DEFS.女性角色.fields.在场追踪.sub.状态);
  assert.equal(getFieldMeta("女性角色", null, "在场追踪", "占位子字段"), null);
  assert.equal(getFieldMeta("女性角色", null, "_占位"), null);
  assert.equal(getFieldMeta("未知根占位", null, "字段占位"), null);
  assert.equal(getFieldMeta("世界", null, "字段占位"), null);
  assert.equal(getModuleDef("未知根占位"), null);
  assert.equal(getFieldMeta(null, "男性角色", "穿着"), CORE_DEFS.男性角色.fields.穿着);
  // 系统字段:世界.时间 历法卡仍由模型写,不算系统字段
  assert.equal(isSystemField(CORE_DEFS.女性角色.fields.服饰tag), true);
  assert.equal(isSystemField(CORE_DEFS.女性角色.fields.在场追踪.sub.离场时长), true);
  assert.equal(isSystemField(CORE_DEFS.女性角色.fields.债务.sub.发生时间), true);
  assert.equal(isSystemField(CORE_DEFS.世界.fields.时间), false);
  assert.equal(isSystemField(CORE_DEFS.世界.fields.百科), false);
  assert.equal(isSystemField(null), false);
});

test("三个模块:键规则、字段与封闭取值", () => {
  const g = MODULE_DEFS.近期目标;
  assert.equal(g.lockable, false);
  assert.deepEqual({ ...g.entityKey }, { ruleLen: 12, rejectOver: 16, uiMax: 16, aliasField: null });
  assert.deepEqual(Object.keys(g.fields), ["目标", "进展", "锚词"]);
  assert.equal(g.fields.目标.required, "on_create");
  assert.equal(g.fields.目标.immutableForModel, true);
  assert.equal(g.fields.目标.maxLen, 40);
  assert.equal(g.fields.进展.maxLen, 30);
  assert.deepEqual({ ...g.fields.锚词.itemCount }, { min: 1, max: 3 });
  assert.deepEqual({ ...g.fields.锚词.itemLen }, { min: 2, max: 8 });
  assert.equal(g.fields.锚词.inject, "none");
  assert.equal(g.fields.锚词.immutableForModel, true);

  const f = MODULE_DEFS.势力簿;
  assert.equal(f.entityKey.rejectOver, 30);
  assert.deepEqual(Object.keys(f.fields), ["描述", "领袖", "据点", "状态"]);
  assert.equal(f.fields.描述.maxLen, 40);
  assert.equal(f.fields.状态.default, "存续");
  assert.deepEqual([...FACTION_STATUS_VALUES], ["存续", "覆灭"]);

  const p = MODULE_DEFS.地点簿;
  assert.deepEqual({ ...p.entityKey }, { ruleLen: 12, rejectOver: 16, uiMax: 16, aliasField: null });
  assert.deepEqual(Object.keys(p.fields), ["所属", "类型", "描述", "重要度"]);
  assert.equal(p.fields.所属.maxLen, 16);
  assert.equal(PLACE_TYPE_VALUES.length, 18);
  assert.equal(p.fields.重要度.default, "普通");
  assert.deepEqual([...PLACE_IMPORTANCE_VALUES], ["核心", "重要", "普通"]);
  // 新条目缺失时记 incomplete 的字段(D4 十一)
  assert.equal(p.fields.类型.markIncomplete, true);
  assert.equal(p.fields.描述.markIncomplete, true);
  assert.equal(f.fields.描述.markIncomplete, true);
  assert.equal(CORE_DEFS.女性角色.fields.债务.sub.方向.markIncomplete, true);
  assert.equal(CORE_DEFS.女性角色.fields.债务.sub.性质.markIncomplete, true);
  assert.equal(CORE_DEFS.女性角色.fields.基本设定.markIncomplete, true);
  assert.equal(CORE_DEFS.女性角色.fields.在场追踪.sub.状态.markIncomplete, false);
});

test("概览是伪路径:不进 ALL_ROOTS、MODULE_ROOTS 与注册表根", () => {
  assert.equal(PSEUDO_PATHS.概览.maxLen, 40);
  assert.equal(ALL_ROOTS.includes("概览"), false);
  assert.equal(MODULE_ROOTS.includes("概览"), false);
  assert.equal(Object.hasOwn(ALL_DEFS, "概览"), false);
  assert.equal(getModuleDef("概览"), null);
});

test("废弃清单与基线重置范围", () => {
  assert.ok(DEPRECATED.世界.legacy.includes("事件追踪"));
  assert.ok(DEPRECATED.女性角色.legacy.includes("当前动机"));
  for (const g of ["女性角色", "男性角色"]) {
    for (const k of ["认知", "妆容"]) assert.ok(DEPRECATED[g].legacy.includes(k), `${g}.${k}`);
  }
  assert.ok(DEPRECATED._user.legacy.includes("身体状态"));
  assert.equal(RESET_SCOPES.离场瞬时.defaultOn, true);
  assert.equal(RESET_SCOPES.世界时事.defaultOn, false);
  assert.equal(RESET_SCOPES.近期目标清空.module, "近期目标");
  const worldReset = Object.entries(CORE_DEFS.世界.fields).filter(([, m]) => m.resetScope === "世界时事").map(([n]) => n);
  assert.deepEqual(worldReset, ["社会事件", "媒体焦点"]);
  assert.deepEqual([...RETIRED_STATES], ["已死亡", "永久退场"]);
});

test("normalizeEnum:原值、大小写与全半角、首尾标点、同义词、不中", () => {
  const atm = CORE_DEFS.世界.fields.氛围标签;
  assert.deepEqual(normalizeEnum(atm, "Daily"), { ok: true, value: "Daily", via: "exact", code: null });
  assert.equal(normalizeEnum(atm, "daily").value, "Daily");
  assert.equal(normalizeEnum(atm, "daily").via, "normalized");
  assert.equal(normalizeEnum(atm, "ＳＥＸＵＡＬ").value, "Sexual");
  assert.equal(normalizeEnum(atm, " 「Event」。").value, "Event");
  assert.equal(normalizeEnum(atm, "日常").value, "Daily");
  assert.equal(normalizeEnum(atm, "日常").via, "synonym");
  assert.equal(normalizeEnum(atm, "约定").value, "Rule");
  assert.equal(normalizeEnum(atm, "NSFW").value, "Sexual");
  const bad = normalizeEnum(atm, "占位取值");
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "bad_enum");
  assert.equal(normalizeEnum(atm, "").code, "bad_enum");
  assert.equal(normalizeEnum(atm, null).code, "bad_enum");
  assert.equal(normalizeEnum(atm, { v: 1 }).code, "bad_enum");
  assert.equal(normalizeEnum(null, "Daily").code, "bad_enum");

  const st = CORE_DEFS.女性角色.fields.在场追踪.sub.状态;
  assert.equal(normalizeEnum(st, "离场").via, "exact");
  assert.equal(normalizeEnum(st, "不在场").value, "离场");
  assert.equal(normalizeEnum(st, "已故").value, "已死亡");
  assert.equal(normalizeEnum(st, "永久离场").value, "永久退场");
  assert.equal(normalizeEnum(st, "出场").value, "在场");
});

test("normalizeEnum:命中多个候选记 ambiguous_enum", () => {
  const meta = {
    values: ["值甲", "值乙"],
    synonyms: { 同义占位: "值甲", "同义占位。": "值乙" },
    enumNorm: "full",
  };
  const r = normalizeEnum(meta, "同义占位");
  assert.equal(r.ok, false);
  assert.equal(r.code, "ambiguous_enum");
  assert.deepEqual(r.candidates.sort(), ["值乙", "值甲"].sort());
});

test("normalizeEnum:债务.性质 去括号、按斜杠与顿号切分取第一个能归一的片段", () => {
  const nat = CORE_DEFS.女性角色.fields.债务.sub.性质;
  assert.equal(normalizeEnum(nat, "承诺").value, "承诺");
  assert.equal(normalizeEnum(nat, "承诺（占位说明）").value, "承诺");
  assert.equal(normalizeEnum(nat, "占位/恩情").value, "恩情");
  assert.equal(normalizeEnum(nat, "占位、钱").value, "金钱");
  assert.equal(normalizeEnum(nat, "占位(一(二))/庇护").value, "庇护");
  assert.equal(normalizeEnum(nat, "占位/占位").code, "bad_enum");
});

test("normalizeEnum:地点簿.类型 只做全半角与空白归一,不认同义词", () => {
  const t = MODULE_DEFS.地点簿.fields.类型;
  assert.equal(normalizeEnum(t, "居所").via, "exact");
  assert.equal(normalizeEnum(t, " 居 所 ").value, "居所");
  assert.equal(normalizeEnum(t, "占位").code, "bad_enum");
  const imp = MODULE_DEFS.地点簿.fields.重要度;
  assert.equal(normalizeEnum(imp, "核心").value, "核心");
  assert.equal(normalizeEnum(imp, "核心。").code, "bad_enum");
  assert.equal(normalizeEnum(MODULE_DEFS.势力簿.fields.状态, "覆灭").value, "覆灭");
});

test("normalizeTime:分隔符、全角、T、补零与非法格式", () => {
  assert.deepEqual(normalizeTime("2026/03/04 09:05"), { ok: true, value: "2026/03/04 09:05", code: null });
  assert.equal(normalizeTime("2026-3-4 9:5").value, "2026/03/04 09:05");
  assert.equal(normalizeTime("2026.3.4T9:05").value, "2026/03/04 09:05");
  assert.equal(normalizeTime("２０２６／０３／０４　０９：０５").value, "2026/03/04 09:05");
  assert.equal(normalizeTime("  2026/3/4    21:30 ").value, "2026/03/04 21:30");
  // 架空纪年:年 1 至 5 位
  assert.equal(normalizeTime("3/1/1 0:0").value, "3/01/01 00:00");
  assert.equal(normalizeTime("12345/12/31 23:59").value, "12345/12/31 23:59");
  for (const bad of ["123456/1/1 0:0", "2026/03/04", "占位", "", null, undefined, {}]) {
    assert.equal(normalizeTime(bad).ok, false, String(bad));
    assert.equal(normalizeTime(bad).code, "bad_format");
  }
});

test("normalizeToPair:箭头归一、恰好一处 _to_、两侧非空且不超过 20 字", () => {
  assert.deepEqual(normalizeToPair("user_to_甲"), { ok: true, value: "user_to_甲", code: null });
  assert.equal(normalizeToPair("甲 -> 乙").value, "甲_to_乙");
  assert.equal(normalizeToPair("甲→乙").value, "甲_to_乙");
  assert.equal(normalizeToPair(" 甲 _to_ user ").value, "甲_to_user");
  for (const bad of ["甲乙", "甲_to_乙_to_丙", "_to_乙", "甲_to_", "占".repeat(21) + "_to_乙", null, 3]) {
    const r = normalizeToPair(bad);
    assert.equal(r.ok, false, String(bad));
    assert.equal(r.code, "bad_format");
  }
});

test("参数钳制:缺省、上下限、字符串数字、非数字", () => {
  const r = PARAM_RANGES.近期目标.idle_inputs;
  assert.equal(clampParam(undefined, r), 3);
  assert.equal(clampParam(0, r), 1);
  assert.equal(clampParam(99, r), 10);
  assert.equal(clampParam("4", r), 4);
  assert.equal(clampParam("占位", r), 3);
  assert.equal(clampParam(2.6, r), 3);

  const dflt = buildEffectiveRegistry({});
  assert.deepEqual({ ...dflt.params.近期目标 }, { idle_inputs: 3, active_cap: 5 });
  assert.equal(dflt.params.地点簿.cap, 20);
  assert.equal(dflt.params.势力簿.soft_cap, 8);
  assert.equal(dflt.params.势力簿.hard_cap, 16);

  const reg = buildEffectiveRegistry({
    globalConfig: { module_config: { 近期目标: { idle_inputs: 0, active_cap: 50 }, 地点簿: { cap: 3 }, 势力簿: { soft_cap: "12" } } },
  });
  assert.equal(reg.params.近期目标.idle_inputs, 1);
  assert.equal(reg.params.近期目标.active_cap, 8);
  assert.equal(reg.params.地点簿.cap, 8);
  assert.equal(reg.params.势力簿.soft_cap, 12);
  assert.equal(reg.params.势力簿.hard_cap, 24);
  assert.equal(reg.params.势力簿.softCap, 12);
});

test("三层优先级:卡 > 全局 > 代码(角色档案模式)", () => {
  assert.equal(buildEffectiveRegistry({}).charaSheetMode, "model");
  assert.equal(buildEffectiveRegistry({ globalConfig: { v7: { chara_sheet_mode: "code" } } }).charaSheetMode, "code");
  assert.equal(
    buildEffectiveRegistry({ cardConfig: { chara_sheet_mode: "model" }, globalConfig: { v7: { chara_sheet_mode: "code" } } })
      .charaSheetMode,
    "model",
  );
  assert.equal(
    buildEffectiveRegistry({ cardConfig: { chara_sheet_mode: "占位" }, globalConfig: { v7: { chara_sheet_mode: "code" } } })
      .charaSheetMode,
    "code",
  );
});

test("卡上时效字段清单覆盖代码默认;空数组按未定制处理", () => {
  const dflt = buildEffectiveRegistry({ cardConfig: { stamp_fields: [] } });
  assert.deepEqual([...dflt.stampFields], [...DEFAULT_STAMP_FIELDS]);
  assert.equal(dflt.defs.女性角色, ALL_DEFS.女性角色);

  const reg = buildEffectiveRegistry({ cardConfig: { stamp_fields: ["穿着", "衣柜", "人情债"] } });
  assert.deepEqual([...reg.stampFields], ["穿着", "衣柜", "人情债"]);
  assert.equal(reg.getFieldMeta("女性角色", null, "穿着").stamp, "char");
  assert.equal(reg.getFieldMeta("女性角色", null, "身体状态").stamp, null);
  // 衣柜 不是 text,不受时效清单影响;男性 tolerated 字段跟着变
  assert.equal(reg.getFieldMeta("女性角色", null, "衣柜").stamp, null);
  assert.equal(reg.getFieldMeta("男性角色", null, "人情债").stamp, "char");
  assert.equal(reg.getFieldMeta("男性角色", null, "身体详情").stamp, null);
  // 模块级查询带 registry 参数时同样生效,不带时取代码默认
  assert.equal(getFieldMeta("女性角色", null, "身体状态", null, reg).stamp, null);
  assert.equal(getFieldMeta("女性角色", null, "身体状态").stamp, "char");
});

test("有效注册表:模块按 MODULE_ROOTS 排序过滤、概览开关、卡上文字与开关、冻结", () => {
  const reg = buildEffectiveRegistry({
    cardConfig: {
      based_on: "registry@占位",
      jailbreak: "破限占位",
      premise: "  ",
      background_note: "背景占位",
      char_info: false,
      field_notes: [
        { root: "女性角色", field: "穿着", text: "说明占位" },
        { root: "档案", field: "标签占位", sub: "", text: "说明占位" },
        { root: "世界", field: "百科", text: "" },
        "坏条目",
      ],
      extra_rules: [{ title: "标题占位", content: "规则占位" }, { content: "" }, null],
    },
    activeModules: ["近期目标", "占位模块", "地点簿", "势力簿"],
    briefActive: true,
  });
  assert.deepEqual([...reg.activeModules], ["势力簿", "地点簿", "近期目标"]);
  assert.equal(reg.briefActive, true);
  assert.equal(buildEffectiveRegistry({ briefActive: "true" }).briefActive, false);
  assert.equal(reg.basedOn, "registry@占位");
  assert.equal(reg.jailbreak, "破限占位");
  assert.equal(reg.premise, null);
  assert.equal(reg.backgroundNote, "背景占位");
  assert.equal(reg.charInfo, false);
  assert.equal(reg.userInfo, true);
  assert.deepEqual(reg.fieldNotes.map((n) => ({ ...n })), [
    { root: "女性角色", field: "穿着", sub: null, text: "说明占位" },
    { root: "角色档案", field: "标签占位", sub: null, text: "说明占位" },
  ]);
  assert.deepEqual(reg.extraRules.map((r) => ({ ...r })), [{ title: "标题占位", content: "规则占位" }]);
  assert.ok(Object.isFrozen(reg));
  assert.ok(Object.isFrozen(reg.params.近期目标));
  assert.ok(Object.isFrozen(reg.activeModules));
  assert.throws(() => {
    "use strict";
    reg.activeModules.push("占位");
  });
  const empty = buildEffectiveRegistry();
  assert.deepEqual([...empty.activeModules], []);
  assert.equal(empty.jailbreak, null);
  assert.equal(empty.premise, null);
  assert.equal(empty.backgroundNote, null);
  assert.equal(empty.version, REGISTRY_VERSION);
  // 禁用词机制保留,目前为空(D4 五 6)
  assert.deepEqual([...empty.bannedWords], []);
  assert.deepEqual([...reg.bannedWords], []);
  assert.ok(Object.isFrozen(empty.bannedWords));
});

test("DEFAULT_STAMP_REGISTRY:时效字段清单与世界时效轮数", () => {
  assert.deepEqual([...DEFAULT_STAMP_REGISTRY.stampFields], [
    "身体状态", "身体详情", "穿着", "人情债", "物品表", "位置与活动",
  ]);
  assert.deepEqual([...DEFAULT_STAMP_FIELDS], [...DEFAULT_STAMP_REGISTRY.stampFields]);
  assert.deepEqual([...DEFAULT_STAMP_REGISTRY.worldStampFields], ["社会事件", "天气"]);
  assert.equal(DEFAULT_STAMP_REGISTRY.WORLD_STALE_ROUNDS, 3);
  assert.equal(DEFAULT_STAMP_REGISTRY.worldStaleRounds, WORLD_STALE_ROUNDS);
  assert.ok(Object.isFrozen(DEFAULT_STAMP_REGISTRY));
  // 与字段表的 stamp 标记一致
  const charStamped = Object.entries(CORE_DEFS.女性角色.fields).filter(([, m]) => m.stamp === "char").map(([n]) => n);
  assert.deepEqual(charStamped, [...DEFAULT_STAMP_REGISTRY.stampFields]);
});

test("封闭取值常量与字段元数据同源", () => {
  assert.deepEqual([...ATMOSPHERE_VALUES], [...CORE_DEFS.世界.fields.氛围标签.values]);
  assert.deepEqual([...PRESENCE_VALUES], [...CORE_DEFS.女性角色.fields.在场追踪.sub.状态.values]);
  assert.deepEqual([...DEBT_NATURE_VALUES], [...CORE_DEFS.女性角色.fields.债务.sub.性质.values]);
  assert.deepEqual([...PLACE_TYPE_VALUES], [...MODULE_DEFS.地点簿.fields.类型.values]);
});

test("registry.js 不 import 模块钩子与提示词文字(依赖方向 rule_texts → registry)", () => {
  const src = fs.readFileSync(new URL("../scripts/v7/registry.js", import.meta.url), "utf8");
  const imports = src.split("\n").filter((l) => /^\s*import\s/.test(l));
  for (const l of imports) {
    assert.ok(!/modules\//.test(l), l);
    assert.ok(!/rule_texts/.test(l), l);
    assert.ok(!/status_logic|utils\.js/.test(l), l);
  }
});
