// v7 规则引擎单测(D10 一 12,按阶段组织)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_engine.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  computeExtract,
  applyDirect,
  resolveOps,
  checkPermissions,
  normalizeValues,
  applyOps,
  prepareExtractBase,
  buildBaselineResetOps,
  buildDeprecatedCleanupOps,
  diffBusiness,
  DROP_CODES,
  SOURCE,
  SRC_CODES,
  ENGINE_CONST,
  NOTE_REASONS,
} from "../scripts/v7/engine.js";
import { parseOpsText } from "../scripts/v7/ops_parser.js";
import { flattenJsonDelta, diffToOps } from "../scripts/v7/flatten.js";
import { buildEffectiveRegistry } from "../scripts/v7/registry.js";
import { buildSubModelView } from "../scripts/v7/view.js";
import { encodePathKey, itemToken, itemRefs } from "../scripts/v7/paths.js";
import { toStatusView } from "../scripts/utils.js";

const NOW = "2026-09-29T00:00:00.000Z";
const UID_BASE = "f0000000000b1";
const UID_T = "f0000000000c1";

function baseData() {
  return {
    世界: {
      百科: "占位百科",
      环境设定: ["设定一", "设定二"],
      规则设定: ["规则一"],
      当前地点: "地甲",
      天气: "晴",
      时间: "2026/01/05 10:00",
      氛围标签: "Daily",
    },
    _user: { 信息: "占位信息", 持有金钱: 100 },
    女性角色: {
      甲: {
        别称: ["阿甲"],
        基本设定: "占位甲",
        在场追踪: { 状态: "在场", 上次在场时间: "2026/01/05 10:00" },
        衣柜: "衣一",
        NSFW癖好: "癖一",
        债务: [{ 内容: "债一", 方向: "user_to_甲", 性质: "金钱", 发生时间: "2026/01/01 00:00" }],
      },
      乙: { 基本设定: "占位乙", 在场追踪: { 状态: "离场", 上次在场时间: "2026/01/05 08:00" } },
      壳: { 在场追踪: { 状态: "在场" } },
    },
    男性角色: { 丁: { 别称: ["阿丁"], 基本设定: "占位丁", 在场追踪: { 状态: "在场" } } },
    $meta: { v: 2, pipeline: "v7", floor_uid: UID_BASE, round: 3, rev: 2 },
  };
}

function reg(active = [], card = null, global = null) {
  return buildEffectiveRegistry({ activeModules: active, cardConfig: card, globalConfig: global });
}

function viewMapOf(base, registry, released = []) {
  return buildSubModelView({ baseData: toStatusView(base), baseMeta: base.$meta ?? null, registry, released }).viewMap;
}

function ops(text, source = "模型") {
  return parseOpsText(text, {}).ops.map((o) => ({ ...o, source }));
}

function block(...lines) {
  return ["<grudge_ops>", ...lines, "</grudge_ops>"].join("\n");
}

function extract(o = {}) {
  const base = o.base === undefined ? baseData() : o.base;
  const registry = o.registry ?? reg(o.active ?? []);
  const list = o.ops ?? (o.lines ? ops(block(...o.lines)) : []);
  return computeExtract({
    mode: "extract",
    purpose: o.purpose ?? "auto",
    base: { idx: 0, uid: base?.$meta?.floor_uid ?? null, data: base ?? {} },
    current: o.current ?? null,
    seed: o.seed ?? null,
    ops: list,
    metaOps: [],
    viewMap: o.viewMap === undefined ? (base ? viewMapOf(base, registry) : null) : o.viewMap,
    registry,
    activeModules: registry.activeModules,
    locks: o.locks,
    renameMap: o.renameMap,
    lockOpsOut: o.lockOpsOut,
    lockSourceMeta: o.lockSourceMeta,
    skippedSeeds: o.skippedSeeds,
    ctx: {
      round: 4,
      inputs: [],
      now: NOW,
      userNames: ["主角名"],
      identity: { floorUid: UID_T, rawHash: "rh", bodyHash: "bh", sendDate: "sd", swipeId: 0 },
      ...(o.ctx ?? {}),
    },
    options: o.options ?? {},
  });
}

function cur(out) {
  return { data: out.data, meta: out.data.$meta, legacy: false };
}

function direct(current, o = {}) {
  const registry = o.registry ?? reg(o.active ?? []);
  return applyDirect({
    mode: "direct",
    purpose: o.purpose ?? "user",
    base: { idx: 1, uid: current.meta?.floor_uid ?? null, data: current.data },
    current,
    ops: o.ops ?? [],
    metaOps: o.metaOps ?? [],
    viewMap: o.viewMap ?? null,
    registry,
    activeModules: registry.activeModules,
    ctx: { round: o.round, inputs: [], now: o.now ?? NOW, userNames: ["主角名"], ...(o.ctx ?? {}) },
    options: o.options ?? {},
  });
}

function you(kind, segs, value = null, extra = {}) {
  return { kind, segs, item: extra.item ?? null, value, line: 0, raw: "", source: extra.source ?? "你", flags: extra.flags ?? {} };
}

const dropCodes = (out) => out.dropped.map((d) => d.code);
const noteReasons = (out) => out.meta.derive_notes.map((n) => n.reason);
const T = (v) => itemToken(v);

// ================================================================== 基础

test("常量与原因码:引擎常量齐全,原因码按层归类", () => {
  assert.equal(ENGINE_CONST.MAX_LINES, 400);
  assert.equal(ENGINE_CONST.FORMAT_ATTEMPTS_V7, 3);
  assert.equal(ENGINE_CONST.SIZE_WARN_BYTES, 65536);
  assert.equal(DROP_CODES.unknown_field.layer, "parse");
  assert.equal(DROP_CODES.locked.layer, "perm");
  assert.equal(DROP_CODES.bad_enum.layer, "value");
  assert.equal(DROP_CODES.名称无出处.layer, "policy");
  assert.equal(SRC_CODES[SOURCE.USER], "u");
});

test("引擎异常转为 ok:false,带 message 与 stack,不抛出", () => {
  const bad = { get defs() { throw new Error("占位异常"); }, activeModules: [] };
  const out = computeExtract({ base: { data: baseData() }, ops: ops(block("世界.天气 = 雨")), registry: bad, ctx: { round: 1, now: NOW } });
  assert.equal(out.ok, false);
  assert.match(out.error, /占位异常/);
  assert.ok(out.stack.length > 0);
});

test("空状态首抽:底座为空时新建条目,轮次与楼级 id 写进 $meta", () => {
  const out = extract({ base: null, viewMap: null, lines: ["世界.时间 = 2026/01/01 08:00", "女性角色.甲.基本设定 = 占位", "世界.氛围标签 = Event"], ctx: { round: 1 } });
  assert.equal(out.ok, true);
  assert.equal(out.data.女性角色.甲.在场追踪.状态, "在场");
  assert.equal(out.meta.round, 1);
  assert.equal(out.meta.floor_uid, UID_T);
  assert.equal(out.meta.rev, 1);
  assert.equal(out.meta.base_uid, null);
});

// ================================================================== 阶段 2 路径解析

test("阶段2:别称唯一匹配改道到正名、另一组精确键改道,记注释", () => {
  const out = extract({ lines: ["女性角色.阿甲.穿着 = 衣甲", "女性角色.丁.穿着 = 衣丁"] });
  assert.equal(out.data.女性角色.甲.穿着, "衣甲");
  assert.equal(out.data.男性角色.丁.穿着, "衣丁");
  assert.equal(out.data.女性角色.丁, undefined);
  assert.ok(noteReasons(out).includes(NOTE_REASONS.aliasRoute));
  assert.ok(noteReasons(out).includes(NOTE_REASONS.crossGroup));
});

test("阶段2:多人共用的别称不匹配,按新条目处理;不做模糊归并", () => {
  const base = baseData();
  base.女性角色.甲.别称 = ["共"];
  base.女性角色.乙.别称 = ["共"];
  const out = extract({ base, lines: ["女性角色.共.基本设定 = 新人"] });
  assert.equal(out.data.女性角色.共.基本设定, "新人");
  assert.equal(out.data.女性角色.甲.基本设定, "占位甲");
});

test("阶段2:主角写进角色区记 user_as_char;新条目 set 建立,del 与 sub 对不存在条目记 target_missing", () => {
  const out = extract({ lines: ["女性角色.主角名.穿着 = 衣", "女性角色.丙.穿着 = 衣丙", "DEL 女性角色.无人", "_user.持有金钱 -= 5"] });
  assert.ok(dropCodes(out).includes("user_as_char"));
  assert.equal(out.data.女性角色.主角名, undefined);
  assert.equal(out.data.女性角色.丙.穿着, "衣丙");
  assert.ok(dropCodes(out).includes("target_missing"));
  assert.equal(out.data._user.持有金钱, 95);
});

test("阶段2:未知区、未知字段计入路径解析层无效数;下划线键与兼容槽属权限层", () => {
  const out = extract({ lines: ["世界.不存在 = 占位", "某区.某字段 = 占位", "世界._注 = 占位", "_char.某 = 占位", "世界.天气 = 雨"] });
  const codes = dropCodes(out);
  assert.ok(codes.includes("unknown_field"));
  assert.ok(codes.includes("unknown_root"));
  assert.ok(codes.includes("underscore_key"));
  assert.ok(codes.includes("compat_slot"));
  assert.equal(out.invalidCount, 2);
  assert.equal(out.counts.invalid, 2);
  assert.equal(out.counts.perm, 2);
  assert.equal(out.data.世界.天气, "雨");
});

test("阶段2:字段表之外的旧字段只放行 你、GC、重置 的删除", () => {
  const working = { 世界: { 事件追踪: "旧" } };
  const r1 = resolveOps([{ kind: "del", segs: ["世界", "事件追踪"], source: "模型" }], { working, registry: reg() });
  assert.equal(r1.rops.length, 0);
  assert.equal(r1.invalid[0].code, "unknown_field");
  const r2 = resolveOps([{ kind: "del", segs: ["世界", "事件追踪"], source: "你" }], { working, registry: reg() });
  assert.equal(r2.rops[0].legacyField, true);
});

test("阶段2:模块初始化只放行目标模块根,其余记策略码 超出初始化范围", () => {
  const r = resolveOps(
    [
      { kind: "set", segs: ["势力簿", "某会", "描述"], value: "占位", source: "模型" },
      { kind: "set", segs: ["地点簿", "某处", "描述"], value: "占位", source: "模型" },
    ],
    { working: {}, registry: reg(["地点簿", "势力簿"]), purpose: "module_init", moduleInitTarget: "地点簿" },
  );
  assert.equal(r.rops.length, 1);
  assert.equal(r.rops[0].root, "地点簿");
  assert.equal(r.dropped[0].code, "超出初始化范围");
  assert.equal(r.dropped[0].policy, true);
});

test("阶段2:视图编号换成项引用;list_text 超出编号的写入按追加、删除记 bad_item_ref;list_obj 超出为新项", () => {
  const base = baseData();
  const registry = reg();
  const vm = viewMapOf(base, registry);
  const r = resolveOps(ops(block("世界.环境设定#2 = 改", "世界.环境设定#5 = 新", "DEL 世界.环境设定#5", "女性角色.甲.债务#2.内容 = 新债")), {
    working: toStatusView(base),
    registry,
    viewMap: vm,
  });
  assert.equal(r.rops[0].itemMark.kind, "t");
  assert.equal(r.rops[0].itemMark.id, itemRefs(base.世界.环境设定)[1].ref);
  assert.equal(r.rops[1].kind, "add");
  assert.equal(r.rops[1].itemMark, null);
  assert.equal(r.invalid[0].code, "bad_item_ref");
  assert.deepEqual(r.rops[2].itemMark, { atSeg: 2, kind: "new", id: "2" });
  // 非模型来源不许用编号
  const r2 = resolveOps([{ kind: "set", segs: ["世界", "环境设定"], item: { atSeg: 1, n: 1 }, value: "x", source: "你" }], {
    working: toStatusView(base),
    registry,
    viewMap: vm,
  });
  assert.equal(r2.invalid[0].code, "bad_item_ref");
});

test("阶段2:锁键含本条路径键、列表项锁键(token 本体)、字段键、条目键、根键与改名前旧键", () => {
  const base = baseData();
  const registry = reg();
  const r = resolveOps(ops(block("女性角色.甲.穿着 = 衣", "女性角色.甲.债务#1.内容 = 改")), {
    working: toStatusView(base),
    registry,
    viewMap: viewMapOf(base, registry),
    renameMap: new Map([["女性角色.旧甲", "女性角色.甲"]]),
  });
  const k0 = r.rops[0].lockKeys;
  for (const k of ["女性角色", "女性角色.甲", "女性角色.甲.穿着", "女性角色.旧甲", "女性角色.旧甲.穿着"]) assert.ok(k0.includes(k), k);
  const tok = T(base.女性角色.甲.债务[0]);
  const k1 = r.rops[1].lockKeys;
  assert.ok(k1.includes(encodePathKey(["女性角色", "甲", "债务"], { atSeg: 2, kind: "t", id: tok })));
  assert.ok(k1.includes(encodePathKey(["女性角色", "甲", "债务", "内容"], { atSeg: 2, kind: "t", id: tok })));
});

// ================================================================== 阶段 3 权限

test("阶段3:系统字段只有 代码 放行(整值写入夹带的系统子字段静默忽略,见阶段 6)", () => {
  const out = extract({ lines: ["女性角色.甲.服饰tag = tag", "女性角色.甲.在场追踪.上次在场时间 = 2020/01/01 00:00", "女性角色.甲.债务#1.发生时间 = 2020/01/01 00:00"] });
  assert.deepEqual(dropCodes(out), ["system_field", "system_field", "system_field"]);
  const working = toStatusView(baseData());
  const r = resolveOps([{ kind: "set", segs: ["女性角色", "甲", "服饰tag"], value: "t", source: "代码" }], { working, registry: reg() });
  const p = checkPermissions(r.rops, { working, registry: reg() });
  assert.equal(p.rops.length, 1);
});

test("阶段3:锁对各来源:模型、指令、GC、预设、重置 丢 locked,你 放行(锁保留);条目锁与根锁同样生效", () => {
  const working = toStatusView(baseData());
  const locks = { "女性角色.甲.穿着": { scope: "field" }, "女性角色.乙": { scope: "row" }, 世界: { scope: "module" } };
  const mk = (source, segs, kind = "set", value = "x") => resolveOps([{ kind, segs, value, source }], { working, registry: reg() }).rops;
  for (const src of ["模型", "指令", "GC", "预设"]) {
    for (const segs of [["女性角色", "甲", "穿着"], ["女性角色", "乙", "穿着"], ["世界", "天气"]]) {
      const p = checkPermissions(mk(src, segs), { working, registry: reg(), locks });
      assert.equal(p.rops.length, 0, `${src} ${segs.join(".")}`);
      assert.equal(p.dropped[0].code, "locked");
    }
  }
  const p = checkPermissions(mk("重置", ["女性角色", "乙", "身体状态"], "del", null), { working, registry: reg(), locks });
  assert.equal(p.dropped[0].code, "locked");
  const ok = checkPermissions(mk("你", ["女性角色", "甲", "穿着"]), { working, registry: reg(), locks });
  assert.equal(ok.rops.length, 1);
});

test("阶段3:受保护删除与确认:模型 protected_delete;你 未确认 needs_confirm,确认后放行;whole 列表单项删除放行", () => {
  const working = toStatusView(baseData());
  const registry = reg();
  const one = (op, extra = {}) => {
    const r = resolveOps([op], { working, registry, viewMap: viewMapOf(baseData(), registry) });
    return checkPermissions(r.rops, { working, registry, ...extra });
  };
  const delBase = (source, flags = {}) => ({ kind: "del", segs: ["女性角色", "甲", "基本设定"], source, flags });
  assert.equal(one(delBase("模型")).dropped[0].code, "protected_delete");
  assert.equal(one(delBase("你")).dropped[0].code, "needs_confirm");
  assert.equal(one(delBase("你", { confirmedProtected: true })).rops.length, 1);
  assert.equal(one(delBase("你"), { confirmProtected: true }).rops.length, 1);
  assert.equal(one({ kind: "del", segs: ["世界", "环境设定"], source: "GC" }).dropped[0].code, "protected_delete");
  assert.equal(one({ kind: "del", segs: ["世界", "环境设定"], item: { atSeg: 1, n: 1 }, source: "模型" }).rops.length, 1);
  assert.equal(one({ kind: "del", segs: ["女性角色", "甲", "衣柜"], source: "指令" }).dropped[0].code, "protected_delete");
  // 必填字段与整个对象字段只有 你 能删
  assert.equal(one({ kind: "del", segs: ["世界", "时间"], source: "模型" }).dropped[0].code, "protected_delete");
  assert.equal(one({ kind: "del", segs: ["女性角色", "甲", "在场追踪"], source: "GC" }).dropped[0].code, "protected_delete");
});

test("阶段3:删整个核心根或模块根一律 protected_delete(含 你);陌生旧根只有 GC 与 你 能删", () => {
  const working = { ...toStatusView(baseData()), 旧根: { a: 1 }, 地点簿: { 某处: { 描述: "x" } } };
  const registry = reg(["地点簿"]);
  const run = (op) => {
    const r = resolveOps([op], { working, registry });
    return { r, p: checkPermissions(r.rops, { working, registry, activeModules: ["地点簿"], confirmProtected: true }) };
  };
  assert.equal(run({ kind: "del", segs: ["世界"], source: "你" }).p.dropped[0].code, "protected_delete");
  assert.equal(run({ kind: "del", segs: ["地点簿"], source: "你" }).p.dropped[0].code, "protected_delete");
  assert.equal(run({ kind: "del", segs: ["旧根"], source: "GC" }).p.rops.length, 1);
  assert.equal(run({ kind: "del", segs: ["旧根"], source: "你" }).p.rops.length, 1);
  assert.equal(run({ kind: "del", segs: ["旧根"], source: "模型" }).r.invalid[0].code, "unknown_root");
});

test("阶段3:未启用模块只有 你 的删除放行;近期目标 不接受 GC", () => {
  const base = { ...baseData(), 地点簿: { 某处: { 描述: "占位" } }, 近期目标: { 目: { 目标: "占位", 锚词: ["锚一"] } } };
  const out = extract({ base, lines: ["地点簿.某处.描述 = 改", "DEL 地点簿.某处"] });
  assert.deepEqual(dropCodes(out), ["module_disabled", "module_disabled"]);
  assert.equal(out.data.地点簿.某处.描述, "占位", "未启用模块数据原样保留");
  const d = direct(cur(extract({ base })), { ops: [you("del", ["地点簿", "某处"])] });
  assert.equal(d.data.地点簿, undefined);
  const g = extract({ base, active: ["近期目标"], ops: [{ ...you("set", ["近期目标", "目", "进展"], "改"), source: "GC" }] });
  assert.equal(g.dropped[0].code, "gc_forbidden");
  assert.equal(g.dropped[0].policy, true);
});

test("阶段3:角色档案:无档案块 no_sheet_block;code 模式模型写入 system_field;删档案模型 protected_delete、你 需确认", () => {
  const base = { ...baseData(), 角色档案: { 甲: { 外观: "占位" } } };
  const noBlock = extract({ base, lines: ["角色档案.甲.外观 = 改"] });
  assert.equal(noBlock.dropped[0].code, "no_sheet_block");
  const withBlock = extract({ base, lines: ["角色档案.甲.外观 = 改"], ctx: { targetBody: '<chara_sheet name="甲">\n外观: 改\n</chara_sheet>' } });
  assert.equal(withBlock.data.角色档案.甲.外观, "改");
  const code = extract({ base, registry: reg([], { chara_sheet_mode: "code" }), lines: ["角色档案.甲.外观 = 改"], ctx: { targetBody: "" } });
  assert.equal(code.dropped[0].code, "system_field");
  const del = extract({ base, lines: ["DEL 角色档案.甲"], ctx: { sheetPresent: true } });
  assert.equal(del.dropped[0].code, "protected_delete");
  const d = direct(cur(extract({ base })), { ops: [you("del", ["角色档案", "甲", "外观"])] });
  assert.equal(d.dropped[0].code, "needs_confirm");
});

test("阶段3:删真角色的三种结果:空壳照删;有并入迹象照删;其余转永久退场并登记待确认删除", () => {
  const shell = extract({ lines: ["DEL 女性角色.壳"] });
  assert.equal(shell.data.女性角色.壳, undefined);
  // 别称 是系统字段(10/6):模型同一批写的别称行被权限层丢下,不算并入迹象,删除转为永久退场
  const modelAlias = extract({ lines: ["女性角色.甲.别称 += 乙", "DEL 女性角色.乙"] });
  assert.equal(modelAlias.data.女性角色.乙.在场追踪.状态, "永久退场");
  assert.ok(!noteReasons(modelAlias).some((r) => r.startsWith(NOTE_REASONS.merged)));
  assert.ok(modelAlias.dropped.some((d) => d.code === "system_field"));
  assert.deepEqual(modelAlias.meta.pending_delete, [{ k: "女性角色.乙", from: "模型", round: 4, at: NOW }]);
  const base = baseData();
  base.男性角色.丁.别称.push("乙");
  const merged2 = extract({ base, lines: ["DEL 女性角色.乙"] });
  assert.equal(merged2.data.女性角色.乙, undefined, "working 里另一角色的别称已含这个名字");
  const retire = extract({ lines: ["DEL 女性角色.乙"] });
  assert.equal(retire.data.女性角色.乙.在场追踪.状态, "永久退场");
  assert.equal(retire.data.女性角色.乙.基本设定, "占位乙");
  assert.deepEqual(retire.meta.pending_delete, [{ k: "女性角色.乙", from: "模型", round: 4, at: NOW }]);
  assert.ok(noteReasons(retire).includes(NOTE_REASONS.retire));
});

test("阶段3:你 删真角色需要确认;确认后真删", () => {
  const t1 = extract();
  const no = direct(cur(t1), { ops: [you("del", ["女性角色", "乙"])] });
  assert.equal(no.dropped[0].code, "needs_confirm");
  const yes = direct(cur(t1), { ops: [you("del", ["女性角色", "乙"], null, { flags: { confirmedProtected: true } })] });
  assert.equal(yes.data.女性角色.乙, undefined);
  assert.deepEqual(yes.meta.overlay["女性角色.乙"].del, true);
});

test("阶段3:改名只有 你;重置 只限声明字段", () => {
  const working = toStatusView(baseData());
  const registry = reg();
  const r = resolveOps([{ kind: "rename", segs: ["女性角色", "甲"], value: { to: "新" }, source: "模型" }], { working, registry });
  assert.equal(checkPermissions(r.rops, { working, registry }).dropped[0].code, "bad_operator");
  const r2 = resolveOps([{ kind: "del", segs: ["世界", "百科"], source: "重置" }], { working, registry });
  assert.equal(checkPermissions(r2.rops, { working, registry }).dropped[0].code, "protected_delete");
  const r3 = resolveOps([{ kind: "del", segs: ["女性角色", "乙", "身体状态"], source: "重置" }], { working, registry });
  assert.equal(checkPermissions(r3.rops, { working, registry }).rops.length, 1);
});

test("阶段3:下划线键所有来源都丢,清理废弃字段的删除除外", () => {
  const working = { 世界: { _注: "x" } };
  const a = resolveOps([{ kind: "del", segs: ["世界", "_注"], source: "你" }], { working, registry: reg() });
  assert.equal(a.dropped[0].code, "underscore_key");
  const b = resolveOps([{ kind: "del", segs: ["世界", "_注"], source: "你" }], { working, registry: reg(), purpose: "cleanup" });
  assert.equal(b.rops.length, 1);
});

// ================================================================== 阶段 4 值联动

test("阶段4:衣柜只增不减:改写不含原值记 append_only;含原值放行;追加以全角分号连接", () => {
  const a = extract({ lines: ["女性角色.甲.衣柜 = 衣二"] });
  assert.equal(a.dropped[0].code, "append_only");
  assert.equal(a.data.女性角色.甲.衣柜, "衣一");
  const b = extract({ lines: ["女性角色.甲.衣柜 = 衣一；衣二"] });
  assert.equal(b.data.女性角色.甲.衣柜, "衣一；衣二");
  const c = extract({ lines: ["女性角色.甲.衣柜 += 衣三"] });
  assert.equal(c.data.女性角色.甲.衣柜, "衣一；衣三");
  const d = direct(cur(extract()), { ops: [you("set", ["女性角色", "甲", "衣柜"], "衣全新")] });
  assert.equal(d.data.女性角色.甲.衣柜, "衣全新", "你 可以整体改写");
});

test("阶段4:NSFW 累积字段改写不含原内容时转为追加并计 converted", () => {
  const out = extract({ lines: ["女性角色.甲.NSFW癖好 = 癖二"] });
  assert.equal(out.data.女性角色.甲.NSFW癖好, "癖一；癖二");
  assert.equal(out.counts.converted, 1);
  assert.ok(noteReasons(out).includes(NOTE_REASONS.softAppend));
});

test("阶段4:势力簿、地点簿新建行的名称出处经钩子判定;你 与 预设 不查;行键过长", () => {
  const active = ["地点簿", "势力簿"];
  const a = extract({ active, lines: ["地点簿.某处.描述 = 占位"], ctx: { newPlotText: "剧情里没有" } });
  assert.equal(a.dropped[0].code, "名称无出处");
  assert.equal(a.data.地点簿, undefined);
  const b = extract({ active, lines: ["地点簿.某处.描述 = 占位", "地点簿.某处.类型 = 居所"], ctx: { newPlotText: "他们来到某处" } });
  assert.equal(b.data.地点簿.某处.描述, "占位");
  assert.equal(b.data.地点簿.某处.重要度, "普通");
  const c = direct(cur(extract({ active })), { active, ops: [you("set", ["势力簿", "某会", "描述"], "占位")] });
  assert.equal(c.data.势力簿.某会.状态, "存续");
  const long = "长".repeat(31);
  const d = extract({ active, lines: [`势力簿.${long}.描述 = 占位`], ctx: { newPlotText: long } });
  assert.equal(d.dropped[0].code, "行键过长");
});

test("阶段4:近期目标整批准入:无本轮输入拒收;锚词逐字出现在输入里才建行;已有行未放行不改进展", () => {
  const active = ["近期目标"];
  const none = extract({ active, lines: ["近期目标.买物.目标 = 去买东西", "近期目标.买物.锚词 += 买东西"] });
  assert.ok(dropCodes(none).includes("无本轮输入"));
  assert.equal(none.goalStats.modelWrites, 2);
  assert.equal(none.goalStats.rejected, 2);
  const ok = extract({ active, lines: ["近期目标.买物.目标 = 去买东西", "近期目标.买物.锚词 += 买东西"], ctx: { inputs: ["我要去买东西了"] } });
  assert.deepEqual(ok.data.近期目标.买物, { 目标: "去买东西", 锚词: ["买东西"] });
  assert.equal(ok.meta.rows.近期目标.买物.src, "模型");
  assert.equal(ok.meta.rows.近期目标.买物.born, 4);
  const base = { ...baseData(), 近期目标: { 目: { 目标: "占位", 锚词: ["锚一"] } } };
  const stale = extract({ base, active, lines: ["近期目标.目.进展 = 有进展"], ctx: { inputs: ["无关的输入内容"] } });
  assert.equal(stale.dropped[0].code, "本轮未放行");
  const released = extract({ base, active, lines: ["近期目标.目.进展 = 有进展"], ctx: { inputs: ["x"], released: ["目"] } });
  assert.equal(released.data.近期目标.目.进展, "有进展");
});

test("阶段4:角色本轮刚退场时势力簿领袖行置待核对", () => {
  const base = { ...baseData(), 势力簿: { 某会: { 描述: "占位", 领袖: "甲", 状态: "存续" } } };
  base.$meta.rows = { 势力簿: { 某会: { born: 1, touched: 1, ended: null, check: false } } };
  const out = extract({ base, active: ["势力簿"], lines: ["女性角色.甲.在场追踪.状态 = 已死亡"] });
  assert.equal(out.meta.rows.势力簿.某会.check, true);
});

// ================================================================== 阶段 5 值归一

test("阶段5:枚举按同义表归一,不中记 bad_enum", () => {
  const out = extract({ lines: ["女性角色.甲.在场追踪.状态 = 暂离", "世界.氛围标签 = 日常", "女性角色.乙.在场追踪.状态 = 占位态"] });
  assert.equal(out.data.女性角色.甲.在场追踪.状态, "离场");
  assert.equal(out.data.世界.氛围标签, "Daily");
  assert.deepEqual(dropCodes(out), ["bad_enum"]);
  assert.equal(out.dropped[0].layer, "value");
  assert.equal(out.invalidCount, 0, "值层丢弃不算无效行");
});

test("阶段5:持有金钱:纯数字存数字、非纯数字存原文;增减要求数字且当前值为数字;0 不被吞成默认值", () => {
  assert.equal(extract({ lines: ["_user.持有金钱 = 1,000"] }).data._user.持有金钱, 1000);
  assert.equal(extract({ lines: ["_user.持有金钱 += 50"] }).data._user.持有金钱, 150);
  assert.equal(extract({ lines: ["_user.持有金钱 = 0"] }).data._user.持有金钱, 0);
  assert.equal(extract({ lines: ["_user.持有金钱 = 若干"] }).data._user.持有金钱, "若干");
  const base = baseData();
  base._user.持有金钱 = "若干";
  const nn = extract({ base, lines: ["_user.持有金钱 += 5"] });
  assert.equal(nn.dropped[0].code, "not_numeric");
  const bn = extract({ lines: ["_user.持有金钱 += 很多"] });
  assert.equal(bn.dropped[0].code, "bad_number");
  const strNum = baseData();
  strNum._user.持有金钱 = "200";
  assert.equal(extract({ base: strNum, lines: ["_user.持有金钱 -= 50"] }).data._user.持有金钱, 150, "纯数字文字也可增减");
  const zero = baseData();
  zero._user.持有金钱 = 0;
  assert.equal(extract({ base: zero, lines: ["_user.持有金钱 += 7"] }).data._user.持有金钱, 7);
});

test("阶段5:时间归一与 bad_format;对象关系方向归一", () => {
  const t = extract({ lines: ["世界.时间 = 2026-1-6 9:05"] });
  assert.equal(t.data.世界.时间, "2026/01/06 09:05");
  const bad = extract({ lines: ["世界.时间 = 某日"] });
  assert.equal(bad.dropped[0].code, "bad_format");
  const dir = extract({ lines: ["女性角色.甲.债务#1.方向 = 甲 -> user", "女性角色.甲.债务#1.性质 = 借款(占位)"] });
  assert.equal(dir.data.女性角色.甲.债务[0].方向, "甲_to_user");
  assert.equal(dir.data.女性角色.甲.债务[0].性质, "金钱");
  const badDir = extract({ lines: ["女性角色.甲.债务#1.方向 = 占位"] });
  assert.equal(badDir.dropped[0].code, "bad_format");
});

test("阶段5:超过上限截断并记 too_long(不丢);只对受时效管理的字段剥值尾戳;空值记 empty_value", () => {
  const long = "字".repeat(250);
  const out = extract({ lines: [`世界.当前地点 = ${long}`, "女性角色.甲.身体状态 = 伤[2026/01/05 09:00]", "女性角色.甲.基本设定 = 设定[2026/01/05 09:00]"] });
  assert.equal([...out.data.世界.当前地点].length, 200);
  assert.equal(out.dropped[0].code, "too_long");
  assert.equal(out.dropped[0].counted, true);
  assert.equal(out.data.女性角色.甲.身体状态, "伤");
  assert.equal(out.data.女性角色.甲.基本设定, "设定[2026/01/05 09:00]");
  const empty = extract({ ops: [{ kind: "set", segs: ["世界", "天气"], value: "   ", source: "GC", line: 0, raw: "" }] });
  assert.equal(empty.dropped[0].code, "empty_value");
  // 值归一阶段的 empty_value 按原因码表属解析层(D0 五(九)),计入无效行数与整次失败判定
  assert.equal(empty.dropped[0].layer, "parse");
  assert.equal(empty.invalidCount, 1);
  const stampOnly = extract({ lines: ["女性角色.甲.身体状态 = [2026/01/05 09:00]"] });
  assert.equal(stampOnly.dropped[0].code, "empty_value");
  assert.equal(stampOnly.dropped[0].layer, "parse");
  assert.equal(stampOnly.invalidCount, 1);
  const n = normalizeValues(resolveOps([{ kind: "set", segs: ["世界", "氛围标签"], value: "机制", source: "模型" }], { working: {}, registry: reg() }).rops, reg());
  assert.equal(n.rops[0].value, "Mechanism");
});

// ================================================================== 阶段 6 应用

test("阶段6:列表追加去重(复读计 echoCount);项标记替换与删除;整列写法按追加处理", () => {
  const a = extract({ lines: ["世界.规则设定 += 规则一", "世界.规则设定 += 规则二"] });
  assert.deepEqual(a.data.世界.规则设定, ["规则一", "规则二"]);
  assert.equal(a.echoCount, 1);
  const b = extract({ lines: ["世界.环境设定#1 = 设定一改", "DEL 世界.环境设定#2"] });
  assert.deepEqual(b.data.世界.环境设定, ["设定一改"]);
  const c = extract({ lines: ["世界.环境设定 = 设定三"] });
  assert.deepEqual(c.data.世界.环境设定, ["设定一", "设定二", "设定三"]);
  assert.ok(noteReasons(c).includes(NOTE_REASONS.listAsAdd));
  const base = baseData();
  delete base.世界.规则设定;
  const d = extract({ base, lines: ["世界.规则设定 = 唯一"] });
  assert.deepEqual(d.data.世界.规则设定, ["唯一"], "列表缺失时建成单项列表");
});

test("阶段6:前面删掉的项之后的编号仍指向视图原位;对已删的项再写记 item_gone", () => {
  const base = baseData();
  base.世界.环境设定 = ["一", "二", "三"];
  const a = extract({ base, lines: ["DEL 世界.环境设定#2", "世界.环境设定#3 = 三改"] });
  assert.deepEqual(a.data.世界.环境设定, ["一", "三改"]);
  const b = extract({ base, lines: ["DEL 世界.环境设定#1", "世界.环境设定#1 = 复活"] });
  assert.ok(dropCodes(b).includes("item_gone"));
  assert.equal(b.invalidCount, 1);
  assert.deepEqual(b.data.世界.环境设定, ["二", "三"]);
});

test("阶段6:put 按项对齐拆成逐项变更,被锁的项不删并记 locked", () => {
  const locks = { [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("设定一") })]: { scope: "item" } };
  const out = extract({
    locks,
    ops: [{ kind: "put", segs: ["世界", "环境设定"], value: ["设定二", "设定三"], source: "GC", line: 0, raw: "", flags: {} }],
  });
  assert.deepEqual(out.data.世界.环境设定, ["设定一", "设定二", "设定三"]);
  assert.equal(out.dropped[0].code, "locked");
});

test("阶段6:债务 put 按内容配对保留发生时间;新项在阶段 9 补发生时间、阶段 11 补性质并记不完整", () => {
  const upd = flattenJsonDelta(
    { 女性角色: { 甲: { 债务: [{ 内容: "债一", 方向: "甲_to_user", 性质: "金钱", 发生时间: "2000/01/01 00:00" }, { 内容: "债二", 方向: "user_to_甲" }] } } },
    { registry: reg(), source: "GC" },
  );
  const out = extract({ ops: upd });
  const debts = out.data.女性角色.甲.债务;
  assert.equal(debts.length, 2);
  assert.deepEqual(debts[0], { 内容: "债一", 方向: "甲_to_user", 性质: "金钱", 发生时间: "2026/01/01 00:00" });
  assert.equal(debts[1].发生时间, "2026/01/05 10:00");
  assert.equal(debts[1].性质, "其他");
  assert.deepEqual(out.meta.incomplete["女性角色.甲"], ["债务.性质"]);
  assert.ok(noteReasons(out).includes(NOTE_REASONS.sysSubIgnored));
});

test("阶段6:同编号重复子字段拆成新项并记注释", () => {
  const out = extract({ lines: ["女性角色.甲.债务#2.内容 = 债二", "女性角色.甲.债务#2.方向 = user_to_甲", "女性角色.甲.债务#2.内容 = 债三"] });
  const debts = out.data.女性角色.甲.债务;
  assert.deepEqual(debts.map((d) => d.内容), ["债一", "债二", "债三"]);
  assert.equal(debts[1].方向, "user_to_甲");
  assert.ok(noteReasons(out).includes(NOTE_REASONS.splitNew));
  assert.deepEqual([...out.meta.incomplete["女性角色.甲"]].sort(), ["债务.性质", "债务.方向"].sort());
});

test("阶段6:整值写入夹带的系统子字段静默去掉并记注释,不拒整条", () => {
  const out = extract({ ops: [{ kind: "put", segs: ["女性角色", "甲", "在场追踪"], value: { 状态: "离场", 上次在场时间: "2000/01/01 00:00" }, source: "GC", line: 0, raw: "", flags: {} }] });
  assert.equal(out.data.女性角色.甲.在场追踪.状态, "离场");
  assert.equal(out.data.女性角色.甲.在场追踪.上次在场时间, "2026/01/05 10:00");
  assert.ok(noteReasons(out).includes(NOTE_REASONS.sysSubIgnored));
  assert.equal(out.dropped.length, 0);
});

test("阶段6:你 改动被锁列表项的值后锁跟着改键(追加 unlock 旧键、lock 新键)", () => {
  const t1 = extract();
  const oldK = encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("设定一") });
  const locked = direct(cur(t1), { metaOps: [{ kind: "lock", k: oldK, scope: "item", until_round: null }] });
  assert.ok(locked.meta.locks[oldK]);
  const ref = itemRefs(locked.data.世界.环境设定)[0].ref;
  const edited = direct(cur(locked), { ops: [you("set", ["世界", "环境设定"], "设定一改", { item: { atSeg: 1, kind: "t", id: ref } })] });
  const newK = encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("设定一改") });
  assert.equal(edited.meta.locks[oldK], undefined);
  assert.ok(edited.meta.locks[newK]);
  const tail = edited.meta.lock_ops.slice(-2);
  assert.deepEqual(tail.map((o) => [o.op, o.k]), [["unlock", oldK], ["lock", newK]]);
  // 同值重复项共用一把锁:删后一个重复项同样被拦
  const base = baseData();
  base.世界.环境设定 = ["同", "同"];
  const dupLock = { [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("同") })]: { scope: "item" } };
  const dup = extract({ base, locks: dupLock, lines: ["DEL 世界.环境设定#2"] });
  assert.equal(dup.dropped[0].code, "locked");
  assert.deepEqual(dup.data.世界.环境设定, ["同", "同"]);
});

test("阶段6:applyOps 按阶段单独调用返回变更与触及的行", () => {
  const working = { 世界: { 天气: "晴" }, 地点簿: { 某处: { 描述: "a" } } };
  const registry = reg(["地点簿"]);
  const r = resolveOps([{ kind: "set", segs: ["世界", "天气"], value: "雨", source: "你" }, { kind: "set", segs: ["地点簿", "某处", "描述"], value: "b", source: "你" }], { working, registry });
  const res = applyOps(working, r.rops, { registry });
  assert.equal(res.working.世界.天气, "雨");
  assert.equal(working.世界.天气, "晴", "不改入参");
  assert.deepEqual(res.touchedEntities, { 地点簿: ["某处"] });
  assert.deepEqual(res.changes.map((c) => c.k), ["世界.天气", "地点簿.某处.描述"]);
  assert.equal(res.changes[0].src, "你");
});

// ================================================================== 阶段 7 覆盖层

test("阶段7:直接提交记进覆盖层;重提取时覆盖层重放且优先于模型,来源记 你", () => {
  const t1 = extract({ lines: ["世界.天气 = 雨"] });
  const t2 = direct(cur(t1), { ops: [you("set", ["女性角色", "甲", "穿着"], "手改衣")] });
  assert.deepEqual(t2.meta.overlay["女性角色.甲.穿着"], { v: "手改衣", del: false, src: "你", at: NOW, rev: t1.meta.rev + 1 });
  assert.deepEqual(t2.overlayWrites, ["女性角色.甲.穿着"]);
  const t3 = extract({ current: cur(t2), lines: ["世界.天气 = 雨", "女性角色.甲.穿着 = 模型衣"] });
  assert.equal(t3.data.女性角色.甲.穿着, "手改衣");
  assert.equal(t3.meta.changes_src["女性角色.甲.穿着"], "u");
  assert.equal(t3.meta.changes_src["世界.天气"], "m");
  assert.deepEqual(t3.meta.overlay, t2.meta.overlay, "本楼保留");
  assert.deepEqual(t3.meta.oplog, t2.meta.oplog);
  assert.equal(t3.meta.floor_uid, UID_T);
});

test("阶段7:重放顺序 删除 → 值 → 项 → 新增;真删的角色重提取后不复活", () => {
  const t1 = extract();
  const refB = itemRefs(t1.data.世界.环境设定)[1].ref;
  const t2 = direct(cur(t1), {
    ops: [
      you("del", ["女性角色", "乙"], null, { flags: { confirmedProtected: true } }),
      you("set", ["世界", "天气"], "手改天气"),
      you("set", ["世界", "环境设定"], "设定二手改", { item: { atSeg: 1, kind: "t", id: refB } }),
      you("add", ["世界", "规则设定"], "规则新"),
    ],
  });
  const keys = Object.keys(t2.meta.overlay);
  assert.ok(keys.includes("女性角色.乙"));
  assert.ok(keys.includes(encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: refB })));
  assert.ok(keys.includes(encodePathKey(["世界", "规则设定"], { atSeg: 1, kind: "add", id: T("规则新") })));
  const t3 = extract({ current: cur(t2), lines: ["女性角色.乙.穿着 = 复活衣", "世界.天气 = 模型天气"] });
  assert.equal(t3.data.女性角色.乙, undefined);
  assert.equal(t3.data.世界.天气, "手改天气");
  assert.deepEqual(t3.data.世界.环境设定, ["设定一", "设定二手改"]);
  assert.deepEqual(t3.data.世界.规则设定, ["规则一", "规则新"]);
  assert.equal(dropCodes(t3).length, 0);
});

test("阶段7:找不到目标记 overlay_conflict(计入 status_partial),该覆盖层条目保留", () => {
  const t1 = extract();
  const ghost = encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("不存在") });
  const current = cur(t1);
  current.data = { ...current.data, $meta: { ...current.meta, overlay: { [ghost]: { v: "x", del: false, src: "你", at: NOW, rev: 1 } } } };
  current.meta = current.data.$meta;
  const out = extract({ current });
  assert.equal(out.dropped[0].code, "overlay_conflict");
  assert.equal(out.dropped[0].counted, true);
  assert.ok(out.meta.overlay[ghost]);
});

test("阶段7:改名后重提取:模型按新名写入只有一个条目,手改与锁都在,不记冲突;changes 记 rename", () => {
  const t1 = extract();
  const t2 = direct(cur(t1), {
    ops: [you("rename", ["女性角色", "甲"], { to: "甲新", addAlias: true }), you("set", ["女性角色", "甲新", "穿着"], "手改衣")],
    metaOps: [{ kind: "lock", k: "女性角色.甲新.身体详情", scope: "field", until_round: null }],
  });
  assert.deepEqual(Object.keys(t2.data.女性角色), ["甲新", "乙", "壳"], "新键在原位置");
  assert.deepEqual(t2.meta.overlay[encodePathKey(["女性角色", "甲"], null, { entityOp: "rename" })].v, { to: "甲新", addAlias: true });
  const t3 = extract({ current: cur(t2), lines: ["女性角色.甲新.身体状态 = 伤", "女性角色.甲.身体状态 = 伤二", "女性角色.甲.身体详情 = 改"] });
  assert.deepEqual(Object.keys(t3.data.女性角色), ["甲新", "乙", "壳"]);
  assert.equal(t3.data.女性角色.甲新.身体状态, "伤二", "旧名写入经改名改道落到新名");
  assert.equal(t3.data.女性角色.甲新.穿着, "手改衣");
  assert.deepEqual(t3.data.女性角色.甲新.别称, ["阿甲", "甲"]);
  assert.ok(t3.meta.locks["女性角色.甲新.身体详情"]);
  assert.ok(dropCodes(t3).includes("locked"));
  assert.equal(dropCodes(t3).includes("overlay_conflict"), false);
  assert.ok(noteReasons(t3).includes(NOTE_REASONS.renameRoute));
  const ren = t3.changesVsBase.find((c) => c.kind === "rename");
  assert.deepEqual(ren, { k: "女性角色.甲", kind: "rename", before: "甲", after: "甲新", src: "你" });
  // 继承来的锁仍以旧键记录时,改名后的条目同样被锁住
  const t4 = extract({ current: cur(t2), lockSourceMeta: { locks: { "女性角色.甲.衣柜": { scope: "field" } } }, lines: ["女性角色.甲新.衣柜 += 衣二"] });
  assert.equal(t4.dropped[0].code, "locked");
});

test("阶段7:addAlias 为假时旧名同样改道;底座里新旧两名并存时记 overlay_conflict 且不合并", () => {
  const t1 = extract();
  const t2 = direct(cur(t1), { ops: [you("rename", ["女性角色", "甲"], { to: "甲新", addAlias: false })] });
  const t3 = extract({ current: cur(t2), lines: ["女性角色.甲.穿着 = 衣"] });
  assert.equal(t3.data.女性角色.甲新.穿着, "衣");
  assert.deepEqual(t3.data.女性角色.甲新.别称, ["阿甲"]);
  assert.equal(t3.data.女性角色.甲, undefined);
  const base = baseData();
  base.女性角色.甲新 = { 基本设定: "另一人" };
  const t5 = extract({ base, current: cur(t2) });
  assert.ok(dropCodes(t5).includes("overlay_conflict"));
  assert.equal(t5.data.女性角色.甲.基本设定, "占位甲");
  assert.equal(t5.data.女性角色.甲新.基本设定, "另一人");
});

test("阶段7:覆盖层里同一项的后续编辑合并进最初的条目(链式);删除新增项时条目改为删除标记,重放不追加项", () => {
  const t1 = extract();
  const ref0 = itemRefs(t1.data.世界.环境设定)[0].ref;
  const t2 = direct(cur(t1), { ops: [you("set", ["世界", "环境设定"], "改一", { item: { atSeg: 1, kind: "t", id: ref0 } })] });
  const ref1 = itemRefs(t2.data.世界.环境设定)[0].ref;
  const t3 = direct(cur(t2), { ops: [you("set", ["世界", "环境设定"], "改二", { item: { atSeg: 1, kind: "t", id: ref1 } })] });
  const itemKeys = Object.keys(t3.meta.overlay).filter((k) => k.startsWith("世界.环境设定#"));
  assert.deepEqual(itemKeys, [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: ref0 })]);
  assert.equal(t3.meta.overlay[itemKeys[0]].v, "改二");
  const t4 = direct(cur(t3), { ops: [you("add", ["世界", "规则设定"], "新规")] });
  const addKey = encodePathKey(["世界", "规则设定"], { atSeg: 1, kind: "add", id: T("新规") });
  assert.ok(t4.meta.overlay[addKey]);
  const refNew = itemRefs(t4.data.世界.规则设定)[1].ref;
  const t5 = direct(cur(t4), { ops: [you("del", ["世界", "规则设定"], null, { item: { atSeg: 1, kind: "t", id: refNew } })] });
  assert.equal(t5.meta.overlay[addKey].del, true, "删除标记,保留追加时建出或转换列表的效果");
  assert.equal(t5.meta.overlay[addKey].v, null);
  const r5 = extract({ current: cur(t5) });
  assert.deepEqual(r5.data.世界.规则设定, ["规则一"]);
  assert.equal(dropCodes(r5).length, 0);
  // 再加回同值:删除标记拿掉,新条目排到覆盖层末尾
  const t6 = direct(cur(t5), { ops: [you("add", ["世界", "规则设定"], "新规")] });
  assert.equal(t6.meta.overlay[addKey].v, "新规");
  assert.equal(Object.keys(t6.meta.overlay).at(-1), addKey);
});

// ================================================================== 阶段 8 系统写入

test("阶段8:服饰tag 写到女性角色,对不上或对应到男性时不建空壳只记注释", () => {
  const body = "<outfit_state>\n甲: tag一\n阿丁: tag二\n无名: tag三\n坏行\n</outfit_state>";
  const out = extract({ ctx: { targetBody: body } });
  assert.equal(out.data.女性角色.甲.服饰tag, "tag一");
  assert.equal(out.data.女性角色.无名, undefined);
  assert.equal(out.data.男性角色.丁.服饰tag, undefined);
  assert.equal(noteReasons(out).filter((r) => r === NOTE_REASONS.outfitNoOwner).length, 2);
  assert.ok(noteReasons(out).includes(NOTE_REASONS.outfitBadLine));
  assert.equal(out.incidents[0].module, "status_outfit");
  assert.equal(out.meta.changes_src["女性角色.甲.服饰tag"], "c");
});

test("阶段8:公历时间轴时 世界.时间 由代码写入并替换模型值,相差超过 180 分钟记注释;历法卡保留模型值", () => {
  const tl = "『✨ 2026/01/05 · 星期一 · 10:30 · 上午 · 地乙 · 在场：甲 · 雨 ✨』";
  const far = extract({ lines: ["世界.时间 = 2026/01/05 20:00"], ctx: { targetBody: tl } });
  assert.equal(far.data.世界.时间, "2026/01/05 10:30");
  assert.ok(noteReasons(far).includes(NOTE_REASONS.timeByTimeline));
  assert.equal(far.meta.changes_src["世界.时间"], "c");
  const near = extract({ lines: ["世界.时间 = 2026/01/05 11:00"], ctx: { targetBody: tl } });
  assert.equal(near.data.世界.时间, "2026/01/05 10:30");
  assert.equal(noteReasons(near).includes(NOTE_REASONS.timeByTimeline), false);
  const cal = extract({ lines: ["世界.时间 = 9417/06/12 13:45"], ctx: { targetBody: "『✨ 占位纪元 · 月相 · 未时三刻 · 午后 · 地丙 · 在场：甲 · 阴 ✨』" } });
  assert.equal(cal.data.世界.时间, "9417/06/12 13:45");
  assert.ok(noteReasons(cal).includes(NOTE_REASONS.timeNotGregorian));
});

test("阶段8:当前地点与天气只在本批结束后为空时由时间轴补全", () => {
  const tl = "『✨ 2026/01/05 · 星期一 · 10:30 · 上午 · 地乙 · 在场：甲 · 雨 ✨』";
  const base = baseData();
  delete base.世界.天气;
  const out = extract({ base, ctx: { targetBody: tl } });
  assert.equal(out.data.世界.当前地点, "地甲", "非空不覆盖模型值");
  assert.equal(out.data.世界.天气, "雨");
  assert.ok(noteReasons(out).includes(NOTE_REASONS.weatherFilled));
  assert.equal(noteReasons(out).includes(NOTE_REASONS.placeFilled), false);
});

test("阶段8:角色档案 code 模式按块逐标签写入,不删块里没有的旧字段", () => {
  const base = { ...baseData(), 角色档案: { 甲: { 外观: "旧", DNA: "保留" } } };
  const out = extract({
    base,
    registry: reg([], { chara_sheet_mode: "code" }),
    ctx: { targetBody: '<chara_sheet name="甲">\n外观: 新\n妆容: 妆\n</chara_sheet>\n<chara_sheet name="乙">\n外观: 乙外观\n</chara_sheet>' },
  });
  assert.deepEqual(out.data.角色档案.甲, { 外观: "新", DNA: "保留", 妆容: "妆" });
  assert.deepEqual(out.data.角色档案.乙, { 外观: "乙外观" });
});

test("阶段8:系统写入跳过被锁路径与覆盖层触及的路径", () => {
  const tl = "『✨ 2026/01/05 · 星期一 · 10:30 · 上午 · 地乙 · 在场：甲 · 雨 ✨』\n<outfit_state>\n甲: tag一\n</outfit_state>";
  const out = extract({ locks: { "女性角色.甲.服饰tag": { scope: "field" }, "世界.时间": { scope: "field" } }, ctx: { targetBody: tl } });
  assert.equal(out.data.女性角色.甲.服饰tag, undefined);
  assert.equal(out.data.世界.时间, "2026/01/05 10:00");
  const t1 = extract();
  const t2 = direct(cur(t1), { ops: [you("set", ["世界", "时间"], "2026/01/05 09:00")] });
  const t3 = extract({ current: cur(t2), ctx: { targetBody: tl } });
  assert.equal(t3.data.世界.时间, "2026/01/05 09:00", "覆盖层的时间是用户意志");
});

// ================================================================== 阶段 9 派生

test("阶段9:在场派生、债务发生时间、模块行的诞生与触及轮次", () => {
  const out = extract({ active: ["地点簿"], lines: ["世界.时间 = 2026/01/05 12:00", "地点簿.某处.描述 = 占位", "女性角色.甲.债务 += 新债"], ctx: { newPlotText: "某处" } });
  assert.equal(out.data.女性角色.甲.在场追踪.上次在场时间, "2026/01/05 12:00");
  assert.equal(out.data.女性角色.乙.在场追踪.离场时长, "4 小时");
  assert.equal(out.data.女性角色.甲.债务[1].发生时间, "2026/01/05 12:00");
  assert.deepEqual(out.meta.rows.地点簿.某处, { born: 4, touched: 4, visit_round: null, visits: 0 });
  assert.equal(out.meta.round, 4);
});

test("阶段9:轮次幂等:同一楼重提取结果逐字相同", () => {
  const lines = ["世界.天气 = 雨", "女性角色.乙.身体状态 = 倦", "DEL 女性角色.乙"];
  const a = extract({ lines, active: ["近期目标"], ctx: { inputs: ["占位输入内容"] } });
  const b = extract({ lines, active: ["近期目标"], ctx: { inputs: ["占位输入内容"] } });
  assert.equal(JSON.stringify(a.data), JSON.stringify(b.data));
  const c = extract({ lines, active: ["近期目标"], current: cur(a), ctx: { inputs: ["占位输入内容"] } });
  assert.equal(c.skipWrite, true);
});

test("阶段9:离场角色受时效字段写进时效表;在场时删除;主模型出口按原格式渲染", () => {
  const out = extract({ lines: ["女性角色.乙.身体状态 = 倦", "女性角色.甲.身体状态 = 好"] });
  assert.deepEqual(out.meta.ts["女性角色.乙.身体状态"], { t: "2026/01/05 10:00", r: 4 });
  assert.equal(out.meta.ts["女性角色.甲.身体状态"], undefined);
  assert.equal(out.data.女性角色.乙.身体状态, "倦", "存储不带戳");
});

// ================================================================== 阶段 10 生命周期

function goalBase(rows, sys) {
  const base = baseData();
  base.近期目标 = rows;
  base.$meta.rows = { 近期目标: sys };
  return base;
}

test("阶段10:近期目标在模块关闭时照样闲置清理;覆盖层触及的行跳过", () => {
  const base = goalBase({ 闲: { 目标: "占位", 锚词: ["锚一"] } }, { 闲: { born: 1, hit_round: 1, miss: 2, last_hit: false, src: "模型" } });
  const off = extract({ base, ctx: { inputs: ["无关的输入内容"] } });
  assert.equal(off.data.近期目标, undefined);
  assert.equal(off.meta.evicted.近期目标[0].key, "闲");
  assert.equal(off.meta.evicted.近期目标[0].reason, "闲置");
  assert.equal(off.meta.evicted.近期目标[0].round, 4);
  // 模块关闭时没有输入整轮冻结
  const frozen = extract({ base });
  assert.ok(frozen.data.近期目标.闲);
  // 覆盖层触及的行不删
  const t1 = extract({ base, active: ["近期目标"] });
  const t2 = direct(cur(t1), { active: ["近期目标"], ops: [you("set", ["近期目标", "闲", "进展"], "手改")] });
  const t3 = extract({ base, active: ["近期目标"], current: cur(t2), ctx: { inputs: ["无关的输入内容"] } });
  assert.equal(t3.data.近期目标.闲.进展, "手改");
});

test("阶段10:近期目标钩子:derive 收到 inputs 与 newSrc,prune 收到 superseded;删除顺序 闲置 → 被取代 → 超上限", () => {
  const rows = {
    闲: { 目标: "占位闲", 锚词: ["锚闲"] },
    旧: { 目标: "占位旧", 锚词: ["买东西"] },
    丙: { 目标: "占位丙", 锚词: ["锚丙"] },
    丁: { 目标: "占位丁", 锚词: ["锚丁"] },
  };
  const sys = {
    闲: { born: 1, hit_round: 1, miss: 2, last_hit: false, src: "模型" },
    旧: { born: 1, hit_round: 3, miss: 0, last_hit: true, src: "模型" },
    丙: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" },
    丁: { born: 2, hit_round: 2, miss: 0, last_hit: true, src: "模型" },
  };
  const base = goalBase(rows, sys);
  const registry = reg(["近期目标"], null, { module_config: { 近期目标: { active_cap: 2 } } });
  const out = extract({
    base,
    registry,
    lines: ["近期目标.新.目标 = 去买东西", "近期目标.新.锚词 += 买东西"],
    ctx: { inputs: ["我要去买东西了"] },
  });
  assert.deepEqual(out.meta.evicted.近期目标.map((e) => [e.key, e.reason]), [["闲", "闲置"], ["旧", "被取代"], ["丙", "超上限"]]);
  assert.deepEqual(Object.keys(out.data.近期目标).sort(), ["丁", "新"].sort());
  assert.equal(out.meta.rows.近期目标.新.src, "模型");
  assert.equal(out.meta.rows.近期目标.丁.miss, 1, "derive 按 inputs 计数");
  // 模块关闭时 superseded 为空:模型写入被拦,旧行不因被取代删除
  const off = extract({ base, lines: ["近期目标.新.目标 = 去买东西", "近期目标.新.锚词 += 买东西"], ctx: { inputs: ["我要去买东西了"] } });
  assert.equal(off.meta.evicted.近期目标.some((e) => e.reason === "被取代"), false);
  assert.ok(off.data.近期目标.旧);
});

test("阶段10:覆盖层重放新建的近期目标行 src 记 你", () => {
  const registry = reg(["近期目标"]);
  const t1 = extract({ registry });
  const t2 = direct(cur(t1), { registry, ops: [you("set", ["近期目标", "手建", "目标"], "占位目标"), you("add", ["近期目标", "手建", "锚词"], "锚手")] });
  assert.equal(t2.meta.rows.近期目标.手建.src, "你");
  const t3 = extract({ registry, current: cur(t2), ctx: { inputs: ["占位输入内容"] } });
  assert.ok(t3.data.近期目标.手建);
  assert.equal(t3.meta.rows.近期目标.手建.src, "你");
  assert.equal(t3.meta.rows.近期目标.手建.born, 4);
});

test("阶段10:地点簿核心超额回退模型的升级,不回退你的升级", () => {
  const places = {};
  for (const k of ["核一", "核二", "核三", "核四", "核五"]) places[k] = { 类型: "居所", 描述: "占位", 重要度: "核心" };
  places.普一 = { 类型: "居所", 描述: "占位", 重要度: "普通" };
  const base = { ...baseData(), 地点簿: places };
  const active = ["地点簿"];
  const model = extract({ base, active, lines: ["地点簿.普一.重要度 = 核心"] });
  assert.equal(model.data.地点簿.普一.重要度, "普通");
  assert.ok(dropCodes(model).includes("核心超额"));
  const t2 = direct(cur(extract({ base, active })), { active, ops: [you("set", ["地点簿", "普一", "重要度"], "核心")] });
  const t3 = extract({ base, active, current: cur(t2) });
  assert.equal(t3.data.地点簿.普一.重要度, "核心");
});

test("阶段10:直接提交不触发淘汰与计数", () => {
  const base = goalBase({ 闲: { 目标: "占位", 锚词: ["锚一"] } }, { 闲: { born: 1, hit_round: 1, miss: 5, last_hit: false, src: "模型" } });
  const t1 = { data: base, meta: base.$meta, legacy: false };
  const d = direct(t1, { active: ["近期目标"], ops: [you("set", ["世界", "天气"], "雨")], ctx: { inputs: ["无关的输入内容"] } });
  assert.ok(d.data.近期目标.闲);
  assert.equal(d.meta.rows.近期目标.闲.miss, 5);
});

// ================================================================== 阶段 11 必填与默认

test("阶段11:新角色缺基本设定写空串并记不完整、状态缺省在场;补齐后移除", () => {
  const out = extract({ lines: ["女性角色.丙.穿着 = 衣丙"] });
  assert.equal(out.data.女性角色.丙.基本设定, "");
  assert.equal(out.data.女性角色.丙.在场追踪.状态, "在场");
  assert.deepEqual(out.meta.incomplete["女性角色.丙"], ["基本设定"]);
  assert.deepEqual(out.incompleteAdded, [{ k: "女性角色.丙", fields: ["基本设定"] }]);
  const fix = direct(cur(out), { ops: [you("set", ["女性角色", "丙", "基本设定"], "补上")] });
  assert.equal(fix.meta.incomplete["女性角色.丙"], undefined);
});

test("阶段11:新债务项缺内容整项移除并记 missing_required", () => {
  const out = extract({ lines: ["女性角色.甲.债务#2.方向 = user_to_甲"] });
  assert.equal(out.data.女性角色.甲.债务.length, 1);
  assert.equal(out.dropped[0].code, "missing_required");
});

test("阶段11:待确认删除在角色不再是退场状态时移除;每轮必写字段未写时记沿用上轮", () => {
  const base = baseData();
  base.女性角色.乙.在场追踪.状态 = "永久退场";
  base.$meta.pending_delete = [{ k: "女性角色.乙", from: "模型", round: 2, at: "t" }];
  const keep = extract({ base });
  assert.equal(keep.meta.pending_delete.length, 1);
  assert.ok(noteReasons(keep).includes(NOTE_REASONS.timeKept));
  assert.ok(noteReasons(keep).includes(NOTE_REASONS.atmoKept));
  const back = extract({ base, lines: ["女性角色.乙.在场追踪.状态 = 在场"] });
  assert.deepEqual(back.meta.pending_delete, []);
});

// ================================================================== 阶段 12 Zod

test("阶段12:Zod 失败时按路径回退为底座值再查;再查通过记 rolledBack", () => {
  const zodCheck = (view) =>
    view.世界.天气 === "坏" ? { ok: false, issues: [{ path: ["世界", "天气"], code: "x", message: "占位" }] } : { ok: true, issues: [] };
  const out = extract({ lines: ["世界.天气 = 坏", "世界.当前地点 = 地乙"], options: { zodCheck } });
  assert.equal(out.data.世界.天气, "晴");
  assert.equal(out.data.世界.当前地点, "地乙");
  assert.deepEqual(out.zod.rolledBack, ["世界.天气"]);
  assert.equal(out.zod.failedTwice, false);
});

test("阶段12:两次失败或路径无法定位时按原样接受候选数据,绝不整轮拒写", () => {
  const always = () => ({ ok: false, issues: [{ path: ["世界", "天气"], code: "x", message: "占位" }] });
  const out = extract({ lines: ["世界.天气 = 坏"], options: { zodCheck: always } });
  assert.equal(out.ok, true);
  assert.equal(out.data.世界.天气, "坏");
  assert.equal(out.zod.failedTwice, true);
  const root = () => ({ ok: false, issues: [{ path: [], code: "x", message: "占位" }] });
  const r = extract({ lines: ["世界.天气 = 坏"], options: { zodCheck: root } });
  assert.equal(r.zod.failedTwice, true);
  assert.equal(r.data.世界.天气, "坏");
});

// ================================================================== 阶段 13 对比

test("阶段13:与现有可信快照完全相同跳过写入;只有哈希变化写入但不加修订号;只有 rows 变化也写", () => {
  const base = goalBase({ 目: { 目标: "占位", 锚词: ["锚一"] } }, { 目: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" } });
  const t1 = extract({ base, lines: ["世界.天气 = 雨"] });
  const same = extract({ base, current: cur(t1), lines: ["世界.天气 = 雨"] });
  assert.equal(same.skipWrite, true);
  assert.equal(same.meta.rev, t1.meta.rev);
  const hash = extract({ base, current: cur(t1), lines: ["世界.天气 = 雨"], ctx: { identity: { floorUid: UID_T, rawHash: "新", bodyHash: "新", sendDate: "sd", swipeId: 0 } } });
  assert.equal(hash.skipWrite, false);
  assert.equal(hash.bumpRev, false);
  assert.equal(hash.meta.rev, t1.meta.rev);
  const rows = extract({ base, current: cur(t1), lines: ["世界.天气 = 雨"], ctx: { inputs: ["无关的输入内容"] } });
  assert.deepEqual(toStatusView(rows.data), toStatusView(t1.data));
  assert.equal(rows.skipWrite, false);
  assert.equal(rows.bumpRev, true);
  assert.equal(rows.meta.rev, t1.meta.rev + 1);
});

test("阶段13:目标槽只有 legacy 快照时永远写;新楼第一次写入 rev 为 1", () => {
  const t1 = extract({ lines: ["世界.天气 = 雨"] });
  const legacyData = { ...toStatusView(t1.data), $meta: { v: 1, body_hash: "x" } };
  const out = extract({ current: { data: legacyData, meta: legacyData.$meta, legacy: true }, lines: ["世界.天气 = 雨"] });
  assert.equal(out.skipWrite, false);
  assert.equal(out.meta.rev, 1);
  assert.equal(t1.meta.rev, 1);
});

test("阶段13:changes 相对目标槽现有数据,changesVsBase 相对血统底座,changes_src 取单字母来源", () => {
  const t1 = extract({ lines: ["世界.天气 = 雨"] });
  const t2 = extract({ current: cur(t1), lines: ["世界.天气 = 雨", "世界.当前地点 = 地乙"] });
  assert.deepEqual(t2.changes.map((c) => c.k), ["世界.当前地点"]);
  assert.ok(t2.changesVsBase.some((c) => c.k === "世界.天气" && c.kind === "mod" && c.src === "模型"));
  assert.equal(t2.meta.changes_src["世界.当前地点"], "m");
  assert.equal(t2.meta.changes_src["女性角色.甲.在场追踪.上次在场时间"], undefined, "未变化的叶子不记");
});

test("阶段13:种子(swipe)在第一次写入时转入:floor_uid、锁转 lock_ops、origin;seedConsumed", () => {
  const seed = {
    v: 2, pipeline: "v7", kind: "swipe", floor_uid: "f0000000000d1", rev: 3,
    locks: { "世界.天气": { scope: "field", until_round: null } },
    origin: { from_floor_uid: "f0000000000d1", from_swipe: 0, from_send_date: "s", from_raw_hash: "r", from_rev: 3, overlay_count: 1, overlay_copy: { "世界.天气": { v: "手改" } }, at: "t" },
  };
  const out = extract({ seed, lines: ["世界.天气 = 雨"], ctx: { identity: { floorUid: "f0000000000d1", rawHash: "rh", bodyHash: "bh", sendDate: "sd", swipeId: 1 } } });
  assert.equal(out.seedConsumed, true);
  assert.equal(out.data.世界.天气, "晴", "种子锁拦下模型改写");
  // 种子锁缺 at_round 时按本轮补上,与重提取时 replayLockOps 的补法一致
  assert.deepEqual(out.meta.lock_ops, [{ k: "世界.天气", op: "lock", scope: "field", until_round: null, at_round: 4 }]);
  const again = extract({ seed, current: cur(out), lines: ["世界.天气 = 雨"], ctx: { identity: { floorUid: "f0000000000d1", rawHash: "rh", bodyHash: "bh", sendDate: "sd", swipeId: 1 } } });
  assert.equal(again.skipWrite, true, "种子转入后第一次重提取幂等");
  assert.equal(again.meta.rev, out.meta.rev);
  assert.equal(out.meta.origin.kind, "swipe");
  assert.equal(out.meta.origin.overlay_count, 1);
  assert.equal(out.meta.floor_uid, "f0000000000d1");
});

test("阶段13:清空后对这一楼重新提取,cleared 种子的锁从种子恢复进 lock_ops", () => {
  const seed = { v: 2, pipeline: "v7", kind: "cleared", floor_uid: UID_T, rev: 5, lock_ops: [{ k: "世界.天气", op: "lock", scope: "field" }], cleared: { at: "t", rev_before: 5 } };
  const out = extract({ seed, lines: ["世界.天气 = 雨"] });
  assert.equal(out.data.世界.天气, "晴");
  assert.deepEqual(out.meta.lock_ops, seed.lock_ops);
  assert.equal(out.meta.rev, 6);
});

// ================================================================== 直接提交的元操作与操作日志

test("直接提交:操作日志记前后值与覆盖层旧条目;撤销标记;rev 递增", () => {
  const t1 = extract();
  const d = direct(cur(t1), { ops: [you("set", ["世界", "天气"], "雨")], options: { groupId: "g1", groupFloors: [UID_T] } });
  const log = d.meta.oplog.at(-1);
  assert.equal(log.src, "你");
  assert.equal(log.grp, "g1");
  assert.deepEqual(log.grp_floors, [UID_T]);
  assert.equal(log.rev_from, t1.meta.rev);
  assert.equal(log.rev_to, t1.meta.rev + 1);
  assert.deepEqual(log.ops, [{ k: "世界.天气", b: "晴", a: "雨", bd: false, ad: false, ovb: null }]);
  assert.equal(d.oplogId, log.id);
  const undo = direct(cur(d), { ops: [you("set", ["世界", "天气"], "晴", { flags: { undoOf: log.id } })] });
  const last = undo.meta.oplog.at(-1);
  assert.equal(last.undo_of, log.id);
  assert.equal(undo.meta.oplog.find((e) => e.id === log.id).undone, true);
  assert.deepEqual(last.ops[0].ovb, d.meta.overlay["世界.天气"]);
  const none = direct(cur(d), { ops: [you("set", ["世界", "天气"], "雨")] });
  assert.equal(none.skipWrite, true, "无变化");
});

test("直接提交的元操作:加锁、解锁、改到期、钉选、移除覆盖、带入完成、忽略待确认删除", () => {
  const base = { ...baseData(), 势力簿: { 某会: { 描述: "占位", 状态: "存续" } } };
  base.女性角色.乙.在场追踪.状态 = "永久退场";
  base.$meta.pending_delete = [{ k: "女性角色.乙", from: "模型", round: 2, at: "t" }];
  base.$meta.origin = { kind: "swipe", overlay_count: 1, overlay_copy: { a: 1 }, carried: false };
  base.$meta.overlay = { "世界.天气": { v: "晴", del: false, src: "你", at: "t", rev: 1 } };
  const current = { data: base, meta: base.$meta, legacy: false };
  const d = direct(current, {
    active: ["势力簿"],
    metaOps: [
      { kind: "lock", k: "世界.天气", scope: "field", until_round: 9 },
      { kind: "lock_expiry", k: "世界.天气", until_round: 12 },
      { kind: "lock", k: "近期目标.某", scope: "row" },
      { kind: "pin", k: "势力簿.某会" },
      { kind: "remove_overlay", k: "世界.天气" },
      { kind: "carry_done", k: "origin" },
      { kind: "pending_delete_dismiss", k: "女性角色.乙" },
    ],
  });
  assert.equal(d.meta.locks["世界.天气"].until_round, 12);
  assert.equal(d.meta.locks["近期目标.某"], undefined, "近期目标没有锁");
  // lock_ops 按键压缩:加锁之后改到期合成一条加锁,until_round 取最后的设置
  assert.deepEqual(d.meta.lock_ops.map((o) => [o.op, o.k, o.until_round]), [["lock", "世界.天气", 12]]);
  assert.equal(d.meta.rows.势力簿.某会.pin, true);
  assert.equal(d.meta.overlay["世界.天气"], undefined);
  assert.equal(d.meta.origin.carried, true);
  assert.equal(d.meta.origin.overlay_copy, undefined);
  assert.deepEqual(d.meta.pending_delete, []);
  assert.ok(d.meta.oplog.at(-1).ops.some((o) => o.m === "lock"));
  const un = direct(cur(d), { active: ["势力簿"], metaOps: [{ kind: "unlock", k: "世界.天气" }, { kind: "unpin", k: "势力簿.某会" }] });
  assert.equal(un.meta.locks["世界.天气"], undefined);
  assert.equal(un.meta.rows.势力簿.某会.pin, undefined);
});

test("直接提交:真删角色时级联清掉其后代的锁、lock_ops、覆盖层与时效条目,条目级删除标记保留", () => {
  const t1 = extract({ lines: ["女性角色.乙.身体状态 = 倦"] });
  const locked = direct(cur(t1), {
    ops: [you("set", ["女性角色", "乙", "穿着"], "手改")],
    metaOps: [{ kind: "lock", k: "女性角色.乙.身体状态", scope: "field" }],
  });
  assert.ok(locked.meta.ts["女性角色.乙.身体状态"]);
  const del = direct(cur(locked), { ops: [you("del", ["女性角色", "乙"], null, { flags: { confirmedProtected: true } })] });
  assert.equal(del.meta.locks["女性角色.乙.身体状态"], undefined);
  assert.equal(del.meta.lock_ops.some((o) => o.k.startsWith("女性角色.乙.")), false);
  assert.equal(del.meta.overlay["女性角色.乙.穿着"], undefined);
  assert.equal(del.meta.overlay["女性角色.乙"].del, true);
  assert.equal(del.meta.ts["女性角色.乙.身体状态"], undefined);
});

test("直接提交:恢复淘汰行从淘汰记录里移除该条,系统字段取缺省", () => {
  const base = goalBase({}, {});
  delete base.近期目标;
  base.$meta.evicted = { 近期目标: [{ key: "旧目", row: { 目标: "占位", 锚词: ["锚一"] }, sys: {}, reason: "闲置", round: 2, at: "t" }] };
  const current = { data: base, meta: base.$meta, legacy: false };
  const d = direct(current, {
    active: ["近期目标"],
    purpose: "restore",
    ops: [
      you("set", ["近期目标", "旧目", "目标"], "占位", { flags: { restore: true } }),
      you("add", ["近期目标", "旧目", "锚词"], "锚一", { flags: { restore: true } }),
    ],
  });
  assert.equal(d.meta.evicted.近期目标, undefined, "记录消耗光的模块不留空数组");
  assert.deepEqual(d.meta.rows.近期目标.旧目, { born: 3, hit_round: 3, miss: 0, last_hit: true, src: "你" });
});

test("直接提交:改名写 #rename 条目,旧名来自本槽更早的改名时更新那一条;锁随改名改键", () => {
  const t1 = extract();
  const l = direct(cur(t1), { metaOps: [{ kind: "lock", k: "女性角色.甲.穿着", scope: "field" }] });
  const r1 = direct(cur(l), { ops: [you("rename", ["女性角色", "甲"], { to: "乙二", addAlias: true })] });
  assert.ok(r1.meta.locks["女性角色.乙二.穿着"]);
  assert.equal(r1.meta.locks["女性角色.甲.穿着"], undefined);
  const r2 = direct(cur(r1), { ops: [you("rename", ["女性角色", "乙二"], { to: "丙三", addAlias: false })] });
  const renameKeys = Object.keys(r2.meta.overlay).filter((k) => k.endsWith("#rename"));
  assert.deepEqual(renameKeys, [encodePathKey(["女性角色", "甲"], null, { entityOp: "rename" })]);
  assert.equal(r2.meta.overlay[renameKeys[0]].v.to, "丙三");
  const exists = direct(cur(r2), { ops: [you("rename", ["女性角色", "丙三"], { to: "乙" })] });
  assert.equal(exists.dropped[0].code, "target_exists");
});

// ================================================================== 基线重置与清理

test("buildBaselineResetOps:离场瞬时(缺省)、世界时事、近期目标清空;受保护字段不在范围;被锁的在提交时跳过", () => {
  const base = baseData();
  base.女性角色.乙.身体状态 = "倦";
  base.女性角色.乙.身体详情 = "详";
  base.女性角色.乙.衣柜 = "衣";
  base.世界.社会事件 = "事";
  base.世界.媒体焦点 = "焦";
  base.近期目标 = { 目: { 目标: "x", 锚词: ["锚"] } };
  const registry = reg(["近期目标"]);
  const dflt = buildBaselineResetOps(base, registry);
  assert.deepEqual(dflt.map((o) => o.segs.join(".")), ["女性角色.乙.身体状态", "女性角色.乙.身体详情"]);
  assert.ok(dflt.every((o) => o.source === "重置" && o.kind === "del"));
  const all = buildBaselineResetOps(base, registry, ["离场瞬时", "世界时事", "近期目标清空"]);
  assert.deepEqual(all.map((o) => o.segs.join(".")), ["女性角色.乙.身体状态", "女性角色.乙.身体详情", "世界.社会事件", "世界.媒体焦点", "近期目标.目"]);
  assert.deepEqual(buildBaselineResetOps(base, reg([]), ["近期目标清空"]), [], "模块未启用时没有这一项");
  const current = { data: base, meta: base.$meta, legacy: false };
  const locks = { "女性角色.乙.身体详情": { scope: "field", until_round: null } };
  current.meta = { ...current.meta, locks };
  current.data = { ...base, $meta: current.meta };
  const d = direct(current, { registry, purpose: "reset", ops: all });
  assert.equal(d.data.女性角色.乙.身体状态, undefined);
  assert.equal(d.data.女性角色.乙.身体详情, "详");
  assert.ok(dropCodes(d).includes("locked"));
  assert.equal(d.data.近期目标, undefined);
  assert.equal(d.meta.evicted.近期目标[0].reason, "删除·重置");
});

test("buildDeprecatedCleanupOps:字段表之外的旧字段、英文漂移键、任意层级下划线键、陌生根;档案开放标签与兼容槽不动", () => {
  const base = baseData();
  base.世界.事件追踪 = "旧";
  base.世界._注 = "注";
  base.女性角色.甲.当前动机 = "旧";
  base.女性角色.甲.wearing = "x";
  base.女性角色.甲.在场追踪._x = 1;
  base.女性角色._隐 = {};
  base.旧根 = { a: 1 };
  base._char = { 某: 1 };
  base.角色档案 = { 甲: { 外观: "a" } };
  const opsList = buildDeprecatedCleanupOps(base, reg());
  const paths = opsList.map((o) => o.segs.join("."));
  assert.deepEqual(paths.sort(), ["世界.事件追踪", "世界._注", "女性角色.甲.当前动机", "女性角色.甲.wearing", "女性角色.甲.在场追踪._x", "女性角色._隐", "旧根"].sort());
  assert.ok(opsList.every((o) => o.source === "你" && o.flags.cleanup));
  const d = direct({ data: base, meta: base.$meta, legacy: false }, { purpose: "cleanup", ops: opsList });
  assert.equal(d.data.世界.事件追踪, undefined);
  assert.equal(d.data.世界._注, undefined);
  assert.equal(d.data.女性角色.甲.当前动机, undefined);
  assert.equal(d.data.女性角色._隐, undefined);
  assert.equal(d.data.旧根, undefined);
  assert.deepEqual(d.data._char, { 某: 1 });
  assert.equal(d.dropped.length, 0);
});

// ================================================================== 杂项

test("复读统计:与合并底座完全相同的覆盖行当空操作,计入 echoCount 不计错", () => {
  const out = extract({ lines: ["世界.天气 = 晴", "世界.当前地点 =  地甲 ", "世界.百科 = 占位百科"] });
  assert.equal(out.echoCount, 3);
  assert.equal(out.dropped.length, 0);
  assert.deepEqual(out.changes.filter((c) => c.src === "模型"), []);
});

test("受保护字段回归:模型改写受保护字段放行,删除一律拦下", () => {
  const out = extract({ lines: ["女性角色.甲.基本设定 = 新设定", "DEL 女性角色.甲.NSFW癖好", "DEL 世界.规则设定", "DEL 女性角色.甲.衣柜"] });
  assert.equal(out.data.女性角色.甲.基本设定, "新设定");
  assert.equal(out.data.女性角色.甲.NSFW癖好, "癖一");
  assert.deepEqual(out.data.世界.规则设定, ["规则一"]);
  assert.deepEqual(dropCodes(out), ["protected_delete", "protected_delete", "protected_delete"]);
});

test("GC 结果框手改:GC 行在前、你 的差分在后,同一批混合来源", () => {
  const t1 = extract();
  const gcOps = flattenJsonDelta({ 世界: { 天气: "GC天气", 当前地点: "GC地点" } }, { registry: reg(), source: "GC" });
  const shown = { ...toStatusView(t1.data), 世界: { ...t1.data.世界, 天气: "GC天气", 当前地点: "GC地点" } };
  const edited = { ...shown, 世界: { ...shown.世界, 当前地点: "手改地点" } };
  const userOps = diffToOps(shown, edited, { registry: reg(), source: "你", excludeRoots: ["近期目标"], scope: "visible" });
  const d = direct(cur(t1), { purpose: "gc", ops: [...gcOps, ...userOps] });
  assert.equal(d.data.世界.天气, "GC天气");
  assert.equal(d.data.世界.当前地点, "手改地点");
  assert.equal(d.meta.overlay["世界.天气"].src, "GC");
  assert.equal(d.meta.overlay["世界.当前地点"].src, "你");
});

test("diffBusiness:叶子级差异,列表按项对齐", () => {
  const a = { 世界: { 天气: "晴", 环境设定: ["一", "二"] } };
  const b = { 世界: { 天气: "雨", 环境设定: ["二", "三"] } };
  const d = diffBusiness(a, b);
  assert.deepEqual(d.map((c) => c.kind), ["del", "add", "mod"], "字段按注册表顺序");
  assert.equal(d[2].k, "世界.天气");
  assert.equal(d[0].k, encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: T("一") }));
});

test("解析层无效行由 runner 传入时一并写进 $meta.dropped,不算路径解析层无效数", () => {
  const out = computeExtract({
    base: { idx: 0, uid: UID_BASE, data: baseData() },
    ops: [],
    parseInvalid: [{ line: 3, raw: "占位", code: "no_operator", path: "" }, { line: 9, raw: "占位", code: "over_limit" }],
    parseNotes: [{ line: 4, code: "too_long" }],
    registry: reg(),
    ctx: { round: 4, now: NOW, identity: { floorUid: UID_T } },
  });
  assert.deepEqual(dropCodes(out), ["no_operator", "over_limit", "too_long"]);
  assert.equal(out.invalidCount, 0);
  assert.equal(out.dropped[1].counted, false);
});

// ================================================================== 补充:别名、权限矩阵、编排层用的底座

test("阶段2:根名按 ROOT_ALIASES 归一(展平与差分的根同样归一)", () => {
  const out = extract({ ops: [{ kind: "set", segs: ["user", "信息"], value: "新信息", source: "GC", line: 0, raw: "", flags: {} }] });
  assert.equal(out.data._user.信息, "新信息");
  const out2 = extract({ ops: [{ kind: "set", segs: ["World", "天气"], value: "雨", source: "模型", line: 1, raw: "", flags: {} }] });
  assert.equal(out2.data.世界.天气, "雨");
});

test("权限矩阵:普通字段各来源放行;删模块行各来源放行(近期目标的 GC 除外);写系统字段只有代码,标了 userEditable 的系统字段 你 也能写", () => {
  const working = { ...toStatusView(baseData()), 地点簿: { 某处: { 描述: "x" } }, 近期目标: { 目: { 目标: "x", 锚词: ["锚一"] } } };
  const registry = reg(["地点簿", "近期目标"]);
  const env = { working, registry, activeModules: ["地点簿", "近期目标"] };
  const pass = (op) => checkPermissions(resolveOps([op], env).rops, env).rops.length === 1;
  const dropCode = (op) => checkPermissions(resolveOps([op], env).rops, env).dropped.map((d) => d.code);
  for (const src of ["模型", "指令", "GC", "你", "预设"]) {
    const user = src === "你";
    assert.ok(pass({ kind: "set", segs: ["世界", "天气"], value: "雨", source: src }), `写普通字段 ${src}`);
    assert.ok(pass({ kind: "del", segs: ["地点簿", "某处"], source: src }), `删模块行 ${src}`);
    // 服饰tag、别称 标了 userEditable:只有 你 放行,其余来源记 system_field
    for (const [field, kind] of [["服饰tag", "set"], ["别称", "add"]]) {
      const op = { kind, segs: ["女性角色", "甲", field], value: "占位", source: src };
      assert.equal(pass(op), user, `${field} ${src}`);
      if (!user) assert.deepEqual(dropCode(op), ["system_field"], `${field} ${src}`);
    }
    // 没标 userEditable 的系统子字段,你 也不能写
    assert.deepEqual(dropCode({ kind: "set", segs: ["女性角色", "甲", "在场追踪", "离场时长"], value: "占位", source: src }), ["system_field"], `系统子字段 ${src}`);
  }
  assert.ok(pass({ kind: "set", segs: ["女性角色", "甲", "服饰tag"], value: "t", source: "代码" }), "代码写系统字段放行");
  assert.deepEqual(dropCode({ kind: "del", segs: ["女性角色", "甲", "别称"], source: "重置" }), ["system_field"], "重置不能删别称");
  assert.equal(pass({ kind: "del", segs: ["近期目标", "目"], source: "GC" }), false);
  assert.ok(pass({ kind: "del", segs: ["近期目标", "目"], source: "模型" }));
  assert.ok(pass({ kind: "del", segs: ["女性角色", "壳"], source: "预设" }), "删空壳所有来源放行");
});

test("prepareExtractBase:给视图的底座与引擎 working 同一份改名后数据;视图出新名、旧名进别称", () => {
  const t1 = extract();
  const t2 = direct(cur(t1), { ops: [you("rename", ["女性角色", "甲"], { to: "甲新", addAlias: true })] });
  const registry = reg();
  const prep = prepareExtractBase({ base: { idx: 0, uid: UID_BASE, data: baseData() }, current: cur(t2), registry, ctx: { round: 4 } });
  assert.equal(prep.ok, true);
  assert.deepEqual(Object.keys(prep.baseData.女性角色), ["甲新", "乙", "壳"]);
  assert.deepEqual(prep.baseData.女性角色.甲新.别称, ["阿甲", "甲"]);
  assert.equal(prep.renameMap.get("女性角色.甲"), "女性角色.甲新");
  assert.equal(prep.R, 4);
  const view = buildSubModelView({ baseData: prep.baseData, baseMeta: prep.baseMeta, registry, locks: prep.locks, renameMap: prep.renameMap });
  assert.ok(view.stateText.includes("女性角色.甲新.基本设定 = 占位甲"));
  assert.equal(view.stateText.includes("女性角色.甲.基本设定"), false);
  // 用这份视图的编号写入,落在改名后的条目上
  const out = extract({ current: cur(t2), viewMap: view.viewMap, lines: ["女性角色.甲新.债务#1.内容 = 债一改"] });
  assert.equal(out.data.女性角色.甲新.债务[0].内容, "债一改");
});

test("重提取稳定:淘汰记录与待确认删除沿用现有条目的时刻,同一输入跳过写入", () => {
  const base = goalBase({ 闲: { 目标: "占位", 锚词: ["锚一"] } }, { 闲: { born: 1, hit_round: 1, miss: 2, last_hit: false, src: "模型" } });
  const a = extract({ base, lines: ["DEL 女性角色.乙"], ctx: { inputs: ["无关的输入内容"] } });
  const b = extract({ base, current: cur(a), lines: ["DEL 女性角色.乙"], ctx: { inputs: ["无关的输入内容"], now: "2026-09-30T00:00:00.000Z" } });
  assert.equal(b.skipWrite, true);
  assert.equal(b.meta.evicted.近期目标[0].at, NOW);
  assert.equal(b.meta.pending_delete[0].at, NOW);
});

test("阶段7:覆盖层条目指向未启用模块时跳过并保留", () => {
  const active = ["地点簿"];
  const base = { ...baseData(), 地点簿: { 某处: { 描述: "占位" } } };
  const t1 = extract({ base, active });
  const t2 = direct(cur(t1), { active, ops: [you("set", ["地点簿", "某处", "描述"], "手改")] });
  const off = extract({ base, current: cur(t2) });
  assert.equal(off.data.地点簿.某处.描述, "占位");
  assert.ok(off.meta.overlay["地点簿.某处.描述"]);
  assert.equal(off.dropped.length, 0);
  const on = extract({ base, active, current: cur(off) });
  assert.equal(on.data.地点簿.某处.描述, "手改");
});

test("直接提交:簿册行改名时 rows 系统字段随行改键;重提取时该行登记为覆盖层触及,不被淘汰", () => {
  const active = ["势力簿"];
  const registry = reg(active);
  const tight = reg(active, null, { module_config: { 势力簿: { soft_cap: 4 } } });
  const rows = {};
  const sys = {};
  for (const k of ["会一", "会二", "会三", "会四", "会五"]) {
    rows[k] = { 描述: "占位", 状态: "存续" };
    sys[k] = { born: 1, touched: 1, ended: null, check: false };
  }
  const base = { ...baseData(), 势力簿: rows };
  base.$meta.rows = { 势力簿: sys };
  const t1 = extract({ base, registry });
  const t2 = direct(cur(t1), { registry, ops: [you("rename", ["势力簿", "会一"], { to: "新会", addAlias: false })] });
  assert.deepEqual(Object.keys(t2.meta.rows.势力簿)[0], "新会");
  const t3 = extract({ base, registry: tight, current: cur(t2), ctx: { newPlotText: "" } });
  assert.ok(t3.data.势力簿.新会, "改名的行在 userWill 里,不参与淘汰");
  assert.equal(Object.keys(t3.data.势力簿).length, 4);
  assert.equal(t3.meta.evicted.势力簿[0].key, ["会二", "会三", "会四", "会五"].sort()[0], "同轮次同诞生按行键字典序");
  assert.deepEqual(t3.meta.rows.势力簿.新会, sys.会一, "系统字段随改名改键");
});

test("开场白预设:第 0 楼没有快照时以空底座建立首份快照(来源 预设)", () => {
  const view = { 世界: { 时间: "2026/01/01 08:00", 当前地点: "地甲" }, 女性角色: { 甲: { 基本设定: "占位" } } };
  const presetOps = diffToOps({}, view, { registry: reg(), source: "预设" });
  const out = applyDirect({ purpose: "preset", base: { idx: 0, uid: null, data: {} }, current: null, ops: presetOps, registry: reg(), ctx: { round: 0, now: NOW, identity: { floorUid: UID_T } } });
  assert.equal(out.ok, true);
  assert.equal(out.data.女性角色.甲.在场追踪.状态, "在场");
  assert.equal(out.meta.floor_uid, UID_T);
  assert.equal(out.meta.rev, 1);
  assert.equal(out.meta.overlay["世界.当前地点"].src, "预设");
});

test("直接提交落在 legacy 旧楼上:只改目标路径,其余业务字段保留,取得楼级 id", () => {
  const legacy = toStatusView(baseData());
  legacy.$meta = { v: 1, body_hash: "占位" };
  const out = direct({ data: legacy, meta: legacy.$meta, legacy: true }, { purpose: "user", round: 3, ctx: { identity: { floorUid: UID_T } }, ops: [you("set", ["世界", "天气"], "雨")] });
  assert.equal(out.meta.floor_uid, UID_T);
  const before = toStatusView(legacy);
  const after = toStatusView(out.data);
  assert.deepEqual({ ...after, 世界: { ...after.世界, 天气: before.世界.天气 } }, before);
  assert.deepEqual(out.changes.map((c) => c.k), ["世界.天气"]);
  assert.deepEqual(out.meta.changes_src, { "世界.天气": "u" });
});

test("直接提交的时效表只处理被触及的字段;在场状态被改成离场时补齐该角色其余字段", () => {
  const base = baseData();
  base.女性角色.乙.穿着 = "衣";
  base.女性角色.乙.物品表 = "物";
  const t1 = extract({ base });
  assert.deepEqual(Object.keys(t1.meta.ts).sort(), ["女性角色.乙.物品表", "女性角色.乙.穿着"].sort());
  const cleared = { ...t1.meta, ts: {} };
  const cur0 = { data: { ...t1.data, $meta: cleared }, meta: cleared, legacy: false };
  const one = direct(cur0, { ops: [you("set", ["女性角色", "乙", "穿着"], "新衣")] });
  assert.deepEqual(Object.keys(one.meta.ts), ["女性角色.乙.穿着"]);
  assert.equal(one.meta.ts["女性角色.乙.穿着"].t, "2026/01/05 10:00");
  const leave = direct(cur(extract()), { ops: [you("set", ["女性角色", "甲", "在场追踪", "状态"], "离场"), you("set", ["女性角色", "甲", "穿着"], "衣甲")] });
  assert.ok(leave.meta.ts["女性角色.甲.穿着"]);
  assert.equal(leave.data.女性角色.甲.在场追踪.离场时长, "0 分钟");
});

test("禁用词只标记不拒收;ctx 给出的模块参数优先于注册表", () => {
  const base = { ...reg() };
  const registry = Object.freeze({ ...base, bannedWords: ["禁词"] });
  const out = extract({ registry, lines: ["世界.天气 = 含禁词的天气"] });
  assert.equal(out.data.世界.天气, "含禁词的天气");
  assert.ok(noteReasons(out).includes(NOTE_REASONS.banned));
  const goals = goalBase(
    { 一: { 目标: "x", 锚词: ["锚一"] }, 二: { 目标: "y", 锚词: ["锚二"] } },
    { 一: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" }, 二: { born: 2, hit_round: 2, miss: 0, last_hit: true, src: "模型" } },
  );
  const capped = extract({ base: goals, ctx: { goalParams: { active_cap: 1 } } });
  assert.deepEqual(Object.keys(capped.data.近期目标), ["二"]);
  assert.equal(capped.meta.evicted.近期目标[0].reason, "超上限");
});

test("引擎不改任何入参(runner 先以预览方式跑一次再终算,两次输入必须相同)", () => {
  const base = baseData();
  base.女性角色.乙.身体状态 = "倦[2026/01/05 09:00]";
  const t1 = extract();
  const t2 = direct(cur(t1), { ops: [you("set", ["女性角色", "甲", "穿着"], "手改衣"), you("add", ["女性角色", "甲", "债务"], "手债")] });
  const current = cur(t2);
  const list = [
    ...ops(block("世界.天气 = 雨", "女性角色.甲.债务#2.内容 = 新债", "DEL 女性角色.乙")),
    { kind: "put", segs: ["世界", "环境设定"], value: ["设定二", "设定三"], source: "GC", line: 0, raw: "", flags: {} },
  ];
  const snap = JSON.stringify({ base, current: current.data, list });
  const a = extract({ base, current, ops: list, ctx: { targetBody: "『✨ 2026/01/05 · 星期一 · 10:30 · 上午 · 地乙 · 在场：甲 · 雨 ✨』" } });
  const b = extract({ base, current, ops: list, ctx: { targetBody: "『✨ 2026/01/05 · 星期一 · 10:30 · 上午 · 地乙 · 在场：甲 · 雨 ✨』" } });
  assert.equal(JSON.stringify({ base, current: current.data, list }), snap);
  assert.equal(JSON.stringify(a.data), JSON.stringify(b.data));
  const dsnap = JSON.stringify(current.data);
  direct(current, { ops: [you("del", ["女性角色", "乙"], null, { flags: { confirmedProtected: true } })], metaOps: [{ kind: "lock", k: "世界.天气" }] });
  assert.equal(JSON.stringify(current.data), dsnap);
});

// ================================================================== 核验修复(第 1 轮)

function placeBase() {
  const base = baseData();
  base.女性角色.乙.身体状态 = "旧伤";
  base.地点簿 = { 某处: { 类型: "居所", 描述: "占位处", 重要度: "核心" } };
  base.$meta.rows = { 地点簿: { 某处: { born: 1, touched: 3, visit_round: null, visits: 0 } } };
  return base;
}
const confirmDel = (segs) => you("del", segs, null, { flags: { confirmedProtected: true } });

test("覆盖层删后重建:删行后恢复、删角色后同名重建(分两次提交与同一次提交),重提取数据保留、不记冲突、旧字段不回来", () => {
  const active = ["地点簿"];
  const t1 = extract({ base: placeBase(), active });
  // 簿册行:删掉后恢复淘汰行
  const t2 = direct(cur(t1), { active, ops: [you("del", ["地点簿", "某处"])] });
  assert.equal(t2.data.地点簿, undefined);
  assert.equal(t2.meta.evicted.地点簿[0].key, "某处");
  const restore = (f, v) => you("set", ["地点簿", "某处", f], v, { flags: { restore: true } });
  const t3 = direct(cur(t2), { active, purpose: "restore", ops: [restore("类型", "居所"), restore("描述", "占位处"), restore("重要度", "核心")] });
  assert.equal(t3.meta.evicted.地点簿, undefined, "恢复后淘汰记录移除");
  const t4 = extract({ base: placeBase(), active, current: cur(t3) });
  assert.deepEqual(t4.data.地点簿.某处, t3.data.地点簿.某处);
  assert.equal(dropCodes(t4).includes("overlay_conflict"), false);
  assert.equal(t4.meta.evicted.地点簿, undefined, "同一楼里删掉又建回的行不留淘汰记录");
  assert.equal(t4.meta.overlay["地点簿.某处"].del, true, "条目级删除标记保留");
  // 角色:确认真删后,下一次提交同名重建
  const c2 = direct(cur(t1), { active, ops: [confirmDel(["女性角色", "乙"])] });
  const c3 = direct(cur(c2), { active, ops: [you("set", ["女性角色", "乙", "基本设定"], "重建乙")] });
  assert.deepEqual(Object.keys(c3.meta.overlay), ["女性角色.乙", "女性角色.乙.基本设定"]);
  const c4 = extract({ base: placeBase(), active, current: cur(c3) });
  assert.deepEqual(c4.data.女性角色.乙, c3.data.女性角色.乙);
  assert.equal(c4.data.女性角色.乙.身体状态, undefined, "删之前的旧字段不回来");
  assert.equal(dropCodes(c4).length, 0);
  // 以这次重提取结果为底座的下一楼照样有它
  const next = extract({ base: c4.data, active, ctx: { round: 5, identity: { floorUid: "f0000000000d9" } } });
  assert.equal(next.data.女性角色.乙.基本设定, "重建乙");
  // 同一次提交里删掉又建回
  const s2 = direct(cur(t1), { active, ops: [confirmDel(["女性角色", "乙"]), you("set", ["女性角色", "乙", "基本设定"], "同批乙")] });
  assert.deepEqual(s2.data.女性角色.乙, { 基本设定: "同批乙", 在场追踪: { 状态: "在场", 上次在场时间: "2026/01/05 10:00" } });
  const s3 = extract({ base: placeBase(), active, current: cur(s2) });
  assert.deepEqual(s3.data.女性角色.乙, s2.data.女性角色.乙);
  assert.equal(dropCodes(s3).length, 0);
  assert.equal(extract({ base: placeBase(), active, current: cur(s3) }).skipWrite, true, "重提取稳定");
});

test("删后重建的条目:删之前继承来的锁不带到重建的条目上;重建后加的锁照常保留(直接提交与重提取一致)", () => {
  const base = () => {
    const b = baseData();
    b.$meta.locks = { "女性角色.乙.穿着": { scope: "field", until_round: null, at_round: 1, at: "t" } };
    return b;
  };
  const t1 = extract({ base: base() });
  assert.ok(t1.meta.locks["女性角色.乙.穿着"]);
  const d2 = direct(cur(t1), { ops: [confirmDel(["女性角色", "乙"])] });
  const d3 = direct(cur(d2), { ops: [you("set", ["女性角色", "乙", "基本设定"], "新乙")], metaOps: [{ kind: "lock", k: "女性角色.乙.身体状态", scope: "field" }] });
  assert.deepEqual(Object.keys(d3.meta.locks), ["女性角色.乙.身体状态"]);
  const r = extract({ base: base(), current: cur(d3) });
  assert.deepEqual(Object.keys(r.meta.locks), ["女性角色.乙.身体状态"]);
  assert.deepEqual(r.meta.lock_ops, d3.meta.lock_ops);
  // 同一次提交里删掉又建回
  const s = direct(cur(t1), { ops: [confirmDel(["女性角色", "乙"]), you("set", ["女性角色", "乙", "基本设定"], "同批乙")] });
  assert.deepEqual(Object.keys(s.meta.locks), []);
  assert.deepEqual(Object.keys(extract({ base: base(), current: cur(s) }).meta.locks), []);
});

test("改名到刚删掉的名字:改名先行之前先执行目标名的删除标记;再删改名来的条目时删除标记落到原名", () => {
  const t1 = extract();
  const r2 = direct(cur(t1), { ops: [confirmDel(["女性角色", "乙"])] });
  const r3 = direct(cur(r2), { ops: [you("rename", ["女性角色", "甲"], { to: "乙", addAlias: true })] });
  assert.deepEqual(Object.keys(r3.data.女性角色), ["乙", "壳"]);
  const r4 = extract({ current: cur(r3), lines: ["女性角色.甲.身体状态 = 旧名写入"] });
  assert.deepEqual(Object.keys(r4.data.女性角色), ["乙", "壳"]);
  assert.equal(r4.data.女性角色.乙.基本设定, "占位甲");
  assert.equal(r4.data.女性角色.乙.身体状态, "旧名写入", "旧名写入经改名改道");
  assert.deepEqual(r4.data.女性角色.乙.别称, ["阿甲", "甲"]);
  assert.equal(dropCodes(r4).includes("overlay_conflict"), false);
  assert.ok(r4.changesVsBase.some((c) => c.k === "女性角色.乙" && c.kind === "del" && c.before.基本设定 === "占位乙"));
  assert.ok(r4.changesVsBase.some((c) => c.kind === "rename" && c.before === "甲" && c.after === "乙"));
  // 再删改名来的 乙:改名条目撤掉,删除标记记到原名 甲
  const r5 = direct(cur(r3), { ops: [confirmDel(["女性角色", "乙"])] });
  assert.equal(r5.meta.overlay[encodePathKey(["女性角色", "甲"], null, { entityOp: "rename" })], undefined);
  assert.equal(r5.meta.overlay["女性角色.甲"].del, true);
  assert.equal(r5.meta.overlay["女性角色.乙"].del, true);
  const r6 = extract({ current: cur(r5) });
  assert.deepEqual(Object.keys(r6.data.女性角色), ["壳"]);
  assert.equal(dropCodes(r6).length, 0);
});

test("模型删掉有覆盖层手改的行与空壳角色:覆盖层条目记冲突并原样保留,之后模型不再删时手改照常回来", () => {
  const active = ["地点簿"];
  const t1 = extract({ base: placeBase(), active });
  const d1 = direct(cur(t1), { active, ops: [you("set", ["女性角色", "壳", "基本设定"], "手写设定"), you("set", ["地点簿", "某处", "描述"], "手写描述")] });
  const d2 = extract({ base: placeBase(), active, current: cur(d1), lines: ["DEL 女性角色.壳", "DEL 地点簿.某处"] });
  assert.equal(d2.data.女性角色.壳, undefined);
  assert.equal(d2.data.地点簿, undefined);
  assert.equal(dropCodes(d2).filter((c) => c === "overlay_conflict").length, 2);
  assert.deepEqual(d2.meta.overlay, d1.meta.overlay, "覆盖层原样保留");
  const d3 = extract({ base: placeBase(), active, current: cur(d2) });
  assert.equal(d3.data.女性角色.壳.基本设定, "手写设定");
  assert.equal(d3.data.地点簿.某处.描述, "手写描述");
  assert.equal(dropCodes(d3).length, 0);
});

test("模块初始化:其他根的条目级删除与根级删除一律记 超出初始化范围,不转永久退场、不删行", () => {
  const active = ["地点簿", "势力簿"];
  const base = { ...baseData(), 势力簿: { 某会: { 描述: "占位", 状态: "存续" } } };
  const t1 = extract({ base, active });
  const list = [
    ...ops(block("DEL 女性角色.甲", "DEL 势力簿.某会", "地点簿.某处.描述 = 占位")),
    { kind: "del", segs: ["世界"], item: null, value: null, line: 9, raw: "", source: "模型", flags: {} },
  ];
  const out = direct(cur(t1), { active, purpose: "module_init", ops: list, ctx: { moduleInitTarget: "地点簿", newPlotText: "某处" } });
  assert.deepEqual(out.dropped.map((d) => [d.code, d.path]), [
    ["超出初始化范围", "女性角色.甲"],
    ["超出初始化范围", "势力簿.某会"],
    ["超出初始化范围", "世界"],
  ]);
  assert.ok(out.dropped.every((d) => d.policy === true && d.counted === false));
  assert.equal(out.data.女性角色.甲.在场追踪.状态, "在场");
  assert.deepEqual(out.meta.pending_delete, []);
  assert.deepEqual(out.data.势力簿.某会, { 描述: "占位", 状态: "存续" });
  assert.equal(out.data.地点簿.某处.描述, "占位");
  const r = resolveOps(ops(block("DEL 女性角色.甲", "DEL 势力簿.某会")), { working: toStatusView(base), registry: reg(active), purpose: "module_init", moduleInitTarget: "地点簿" });
  assert.deepEqual(r.rops, []);
  assert.deepEqual(r.dropped.map((d) => d.code), ["超出初始化范围", "超出初始化范围"]);
});

test("删已是退场状态的真角色:模型与 GC 都作空操作,状态保持 已死亡,只登记待确认删除;GC 直接提交不写覆盖层", () => {
  const base = baseData();
  base.女性角色.乙.在场追踪 = { 状态: "已死亡", 上次在场时间: "2026/01/03 08:00" };
  const m = extract({ base, lines: ["DEL 女性角色.乙"] });
  assert.equal(m.data.女性角色.乙.在场追踪.状态, "已死亡");
  assert.deepEqual(m.meta.pending_delete.map((p) => [p.k, p.from]), [["女性角色.乙", "模型"]]);
  assert.ok(noteReasons(m).includes(NOTE_REASONS.retire));
  assert.equal(m.changesVsBase.some((c) => c.k.startsWith("女性角色.乙.")), false);
  assert.equal(m.echoCount, 0);
  const g = direct(cur(extract({ base })), { purpose: "gc", ops: flattenJsonDelta({ 女性角色: { 乙: null } }, { source: "GC" }) });
  assert.equal(g.data.女性角色.乙.在场追踪.状态, "已死亡");
  assert.deepEqual(Object.keys(g.meta.overlay), []);
  assert.deepEqual(g.meta.pending_delete.map((p) => p.from), ["GC"]);
  // 同一批里先写 已死亡 再删:同样不改成 永久退场
  const both = extract({ lines: ["女性角色.乙.在场追踪.状态 = 已死亡", "DEL 女性角色.乙"] });
  assert.equal(both.data.女性角色.乙.在场追踪.状态, "已死亡");
  // 在场的真角色照旧转成 永久退场
  assert.equal(extract({ lines: ["DEL 女性角色.甲"] }).data.女性角色.甲.在场追踪.状态, "永久退场");
});

test("legacy 旧楼直接提交:沿用 P1 运行信息与哈希;字段尾部的时效戳逐字保留;缺轮次时报 round_missing", () => {
  const legacy = toStatusView(baseData());
  legacy.女性角色.乙.身体状态 = "倦 [2026/01/05 08:00]";
  legacy.世界.天气 = "晴[2026/01/05 09:00]";
  legacy.$meta = { v: 1, body_hash: "占位哈希", model: "占位模型", usage: { prompt_tokens: 1 }, finish_reason: "stop", attempts: 2 };
  const snap = JSON.stringify(legacy);
  const current = { data: legacy, meta: legacy.$meta, legacy: true };
  const edit = [you("set", ["女性角色", "甲", "穿着"], "手改")];
  const out = direct(current, { round: 3, ctx: { identity: { floorUid: UID_T } }, ops: edit });
  assert.equal(JSON.stringify(legacy), snap, "不改入参");
  assert.equal(out.meta.model, "占位模型");
  assert.deepEqual(out.meta.usage, { prompt_tokens: 1 });
  assert.equal(out.meta.finish_reason, "stop");
  assert.equal(out.meta.attempts, 2);
  assert.equal(out.meta.body_hash, "占位哈希");
  const expected = toStatusView(legacy);
  expected.女性角色.甲.穿着 = "手改";
  assert.deepEqual(toStatusView(out.data), expected, "只改目标路径,其余业务字段逐字保留(含尾戳)");
  assert.deepEqual(out.meta.ts, {});
  assert.equal(out.warnings.includes("round_missing"), false);
  const noRound = direct(current, { ctx: { identity: { floorUid: UID_T } }, ops: edit });
  assert.ok(noRound.warnings.includes("round_missing"));
  assert.equal(noRound.meta.round, 0);
  // 显式要求迁移时照 D4 零 4 把尾戳剥进时效表
  const mig = direct(current, { round: 3, options: { keepInlineStamps: false }, ctx: { identity: { floorUid: UID_T } }, ops: edit });
  assert.equal(mig.data.女性角色.乙.身体状态, "倦");
  assert.deepEqual(mig.meta.ts["女性角色.乙.身体状态"], { t: "2026/01/05 08:00", r: 3 });
});

test("来源表:派生改动的在场子字段记 代码,不继承整值写入 在场追踪 那条变更的来源", () => {
  const out = extract({ ops: [{ kind: "put", segs: ["女性角色", "甲", "在场追踪"], value: { 状态: "离场" }, item: null, line: 0, raw: "", source: "GC", flags: {} }] });
  assert.equal(out.data.女性角色.甲.在场追踪.离场时长, "0 分钟");
  assert.equal(out.meta.changes_src["女性角色.甲.在场追踪.状态"], "g");
  assert.equal(out.meta.changes_src["女性角色.甲.在场追踪.离场时长"], "c");
});

test("锁:整值写入对象字段不绕过子字段锁(你 放行);整项替换对象列表项不绕过项内子字段锁", () => {
  const lk = { "女性角色.甲.在场追踪.状态": { scope: "field", until_round: null } };
  const put = { kind: "put", segs: ["女性角色", "甲", "在场追踪"], value: { 状态: "离场" }, item: null, line: 0, raw: "", source: "GC", flags: {} };
  const o = extract({ locks: lk, ops: [put] });
  assert.deepEqual(o.dropped.map((d) => [d.code, d.path]), [["locked", "女性角色.甲.在场追踪.状态"]]);
  assert.equal(o.data.女性角色.甲.在场追踪.状态, "在场");
  assert.equal(o.echoCount, 0);
  const locked = extract({ locks: lk });
  const u = direct(cur(locked), { ops: [{ ...put, source: "你" }] });
  assert.equal(u.data.女性角色.甲.在场追踪.状态, "离场");
  assert.ok(u.meta.locks["女性角色.甲.在场追踪.状态"], "锁保留");
  const debt = baseData().女性角色.甲.债务;
  const itemLock = { [encodePathKey(["女性角色", "甲", "债务", "方向"], { atSeg: 2, kind: "t", id: T(debt[0]) })]: { scope: "field" } };
  const rep = extract({
    locks: itemLock,
    ops: [{ kind: "set", segs: ["女性角色", "甲", "债务"], item: { atSeg: 2, kind: "t", id: itemRefs(debt)[0].ref }, value: { 内容: "债一", 方向: "甲_to_user", 性质: "金钱" }, source: "GC", line: 0, raw: "", flags: {} }],
  });
  assert.deepEqual(dropCodes(rep), ["locked"]);
  assert.equal(rep.data.女性角色.甲.债务[0].方向, "user_to_甲");
});

test("新建行的名称出处:同批多行写同一新行,名称无出处时整行都不建;覆盖层里由你新建的行不查", () => {
  const active = ["地点簿", "势力簿"];
  const o = extract({
    active,
    ctx: { newPlotText: "两人在家里聊天" },
    lines: ["地点簿.虚构港.类型 = 交通", "地点簿.虚构港.描述 = 占位", "地点簿.虚构港.重要度 = 核心", "势力簿.虚构会.描述 = 占位", "势力簿.虚构会.领袖 = 某人", "势力簿.虚构会.状态 = 存续"],
  });
  assert.equal(o.data.地点簿, undefined);
  assert.equal(o.data.势力簿, undefined);
  assert.equal(dropCodes(o).filter((c) => c === "名称无出处").length, 6);
  assert.equal(o.meta.rows.地点簿, undefined);
  assert.equal(o.meta.rows.势力簿, undefined);
  const t1 = extract({ active });
  const d = direct(cur(t1), { active, ops: [you("set", ["地点簿", "手建处", "描述"], "占位")] });
  const r = extract({ active, current: cur(d), ctx: { newPlotText: "无关" }, lines: ["地点簿.手建处.类型 = 居所"] });
  assert.equal(dropCodes(r).includes("名称无出处"), false);
  assert.deepEqual(r.data.地点簿.手建处, { 类型: "居所", 描述: "占位", 重要度: "普通" });
});

test("改名先行整组同时应用:交换两个名字、先把甲改走再把乙改成甲,重提取与直接提交一致;模型按旧名写入落到对的条目", () => {
  const bs = (o) => Object.fromEntries(Object.entries(o.data.女性角色).map(([k, v]) => [k, v.基本设定 ?? null]));
  const t1 = extract();
  const s1 = direct(cur(t1), { ops: [you("rename", ["女性角色", "甲"], { to: "临时" })] });
  const s2 = direct(cur(s1), { ops: [you("rename", ["女性角色", "乙"], { to: "甲" })] });
  const s3 = direct(cur(s2), { ops: [you("rename", ["女性角色", "临时"], { to: "乙" })] });
  assert.deepEqual(bs(s3), { 乙: "占位甲", 甲: "占位乙", 壳: null });
  const r = extract({ current: cur(s3) });
  assert.deepEqual(Object.keys(r.data.女性角色), Object.keys(s3.data.女性角色));
  assert.deepEqual(bs(r), bs(s3));
  assert.equal(dropCodes(r).length, 0);
  const u1 = direct(cur(t1), { ops: [you("rename", ["女性角色", "甲"], { to: "B" })] });
  const u2 = direct(cur(u1), { ops: [you("rename", ["女性角色", "乙"], { to: "甲" })] });
  const w = extract({ current: cur(u2), lines: ["女性角色.乙.身体状态 = 写给原乙"] });
  assert.equal(w.data.女性角色.甲.身体状态, "写给原乙");
  assert.equal(w.data.女性角色.B.身体状态, undefined);
  const u3 = direct(cur(u2), { ops: [you("rename", ["女性角色", "B"], { to: "D" })] });
  const r3 = extract({ current: cur(u3) });
  assert.deepEqual(bs(r3), { D: "占位甲", 甲: "占位乙", 壳: null });
  assert.equal(dropCodes(r3).length, 0);
});

test("在本楼新建又改名的条目:重提取不记冲突;改名时追加的别称(含链上中间名)照样重放", () => {
  const t1 = extract();
  const u1 = direct(cur(t1), { ops: [you("set", ["女性角色", "新人", "基本设定"], "占位新")] });
  const u2 = direct(cur(u1), { ops: [you("rename", ["女性角色", "新人"], { to: "改名人", addAlias: true })] });
  const u3 = extract({ current: cur(u2) });
  assert.equal(dropCodes(u3).length, 0);
  assert.deepEqual(u3.data.女性角色.改名人, u2.data.女性角色.改名人);
  assert.deepEqual(u3.data.女性角色.改名人.别称, ["新人"]);
  const c1 = direct(cur(t1), { ops: [you("rename", ["女性角色", "甲"], { to: "X", addAlias: true })] });
  const c2 = direct(cur(c1), { ops: [you("rename", ["女性角色", "X"], { to: "Y", addAlias: true })] });
  assert.deepEqual(c2.data.女性角色.Y.别称, ["阿甲", "甲", "X"]);
  const c3 = extract({ current: cur(c2) });
  assert.deepEqual(c3.data.女性角色.Y.别称, ["阿甲", "甲", "X"]);
  assert.equal(dropCodes(c3).length, 0);
});

test("值归一:世界.时间 不合法的日期时刻记 bad_format,保留底座值;闰日合法", () => {
  for (const v of ["2026/02/30 10:00", "2026/01/06 24:00", "2026/13/01 10:00", "2026/01/06 10:60"]) {
    const o = extract({ lines: [`世界.时间 = ${v}`] });
    assert.deepEqual(dropCodes(o), ["bad_format"], v);
    assert.equal(o.data.世界.时间, "2026/01/05 10:00");
  }
  assert.equal(extract({ lines: ["世界.时间 = 2024/02/29 10:00"] }).data.世界.时间, "2024/02/29 10:00");
});

test("新角色缺状态时补 在场,同一轮按派生规则补上 上次在场时间", () => {
  const o = extract({ lines: ["女性角色.新人.基本设定 = 占位"] });
  assert.deepEqual(o.data.女性角色.新人.在场追踪, { 状态: "在场", 上次在场时间: "2026/01/05 10:00" });
  const d = direct(cur(extract()), { ops: [you("set", ["女性角色", "新人", "基本设定"], "占位")] });
  assert.deepEqual(d.data.女性角色.新人.在场追踪, { 状态: "在场", 上次在场时间: "2026/01/05 10:00" });
});

test("直接提交新增的对象项缺内容被移除时不留覆盖层条目,这次提交无变化;重提取不再报缺必填", () => {
  const t1 = extract();
  const d = direct(cur(t1), {
    ops: [{ kind: "set", segs: ["女性角色", "甲", "债务", "方向"], item: { atSeg: 2, kind: "new", id: "1" }, value: "甲_to_user", line: 0, raw: "", source: "你", flags: {} }],
  });
  assert.deepEqual(dropCodes(d), ["missing_required"]);
  assert.deepEqual(Object.keys(d.meta.overlay), []);
  assert.deepEqual(d.overlayWrites, []);
  assert.equal(d.skipWrite, true);
  assert.equal(d.meta.oplog.length, t1.meta.oplog.length);
  assert.equal(dropCodes(extract({ current: cur(d) })).length, 0);
});

test("清理废弃字段:对象列表项里的下划线键与字段表外的子键经整项替换去掉,其余子字段与发生时间原样", () => {
  const base = baseData();
  base.女性角色.甲.债务 = [
    { 内容: "债一", 方向: "user_to_甲", 性质: "金钱", 发生时间: "2026/01/01 00:00", _备注: "占位", 旧键: "占位" },
    { 内容: "债二", 方向: "不合规", 性质: "金钱" },
  ];
  const opsList = buildDeprecatedCleanupOps(base, reg());
  const itemOps = opsList.filter((o) => o.item);
  assert.equal(itemOps.length, 1);
  assert.deepEqual(itemOps[0].item, { atSeg: 2, kind: "t", id: itemRefs(base.女性角色.甲.债务)[0].ref });
  assert.deepEqual(itemOps[0].value, { 内容: "债一", 方向: "user_to_甲", 性质: "金钱", 发生时间: "2026/01/01 00:00" });
  const d = direct({ data: base, meta: base.$meta, legacy: false }, { purpose: "cleanup", ops: opsList });
  assert.deepEqual(d.data.女性角色.甲.债务, [
    { 内容: "债一", 方向: "user_to_甲", 性质: "金钱", 发生时间: "2026/01/01 00:00" },
    { 内容: "债二", 方向: "不合规", 性质: "金钱" },
  ]);
  assert.equal(d.dropped.length, 0);
  assert.equal(noteReasons(d).includes(NOTE_REASONS.sysSubIgnored), false);
});

// ================================================================== 直接提交序列 → 重提取 一致(核验第 2 轮)

function sortKeysDeep(o) {
  if (Array.isArray(o)) return o.map(sortKeysDeep);
  if (o && typeof o === "object") return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeysDeep(o[k])]));
  return o;
}
const bizJ = (d) => JSON.stringify(sortKeysDeep(toStatusView(d)));

function rtBase(locks = null) {
  const b = baseData();
  b.女性角色.乙.身体状态 = "旧伤";
  b.女性角色.乙.穿着 = "外套";
  b.女性角色.丙 = { 基本设定: "占位丙", 在场追踪: { 状态: "在场" }, 身体状态: "丙伤" };
  if (locks) b.$meta.locks = locks;
  return b;
}
const fieldLock = (k) => ({ [k]: { scope: "field", until_round: null, at_round: 1, at: "t" } });

// 每步一次直接提交(都须被接受、不丢),之后以同一底座重提取两次
function roundtrip(mkBase, steps, { active = [] } = {}) {
  let c = extract({ base: mkBase(), active });
  for (const s of steps) {
    const r = direct(cur(c), { active, ...s });
    assert.equal(r.ok, true);
    assert.deepEqual(dropCodes(r), []);
    c = r;
  }
  const x1 = extract({ base: mkBase(), active, current: cur(c) });
  const x2 = extract({ base: mkBase(), active, current: cur(x1) });
  return { c, x1, x2 };
}

function assertSame(name, rt) {
  assert.equal(bizJ(rt.x1.data), bizJ(rt.c.data), `${name}:业务数据`);
  assert.deepEqual(Object.keys(rt.x1.meta.locks).sort(), Object.keys(rt.c.meta.locks).sort(), `${name}:锁`);
  assert.deepEqual(dropCodes(rt.x1), [], `${name}:不记冲突`);
  assert.equal(rt.x2.skipWrite, true, `${name}:再次重提取跳过写入`);
}

const F = "女性角色";
const rDel = (n, g = F) => ({ ops: [confirmDel([g, n])] });
const rRen = (a, b, addAlias = false, g = F) => ({ ops: [you("rename", [g, a], { to: b, addAlias })] });
const rSet = (n, f, v, g = F) => ({ ops: [you("set", [g, n, f], v)] });
const aliasRef = (rt, n, v) => itemRefs(rt.data[F][n].别称).find((r) => rt.data[F][n].别称[r.index] === v).ref;
const bsOf = (out) => Object.fromEntries(Object.entries(out.data[F]).map(([k, v]) => [k, v.基本设定 ?? null]));

test("删除、改名、同名重建交替:删除标记不跟着改名走,改名目标上的删除标记不删改名来的条目(S13、S19、R2、R2b、R3)", () => {
  const s13 = roundtrip(rtBase, [rDel("乙"), rRen("甲", "乙"), rRen("乙", "Z")]);
  assertSame("S13", s13);
  assert.deepEqual(bsOf(s13.x1), { Z: "占位甲", 壳: null, 丙: "占位丙" });
  assert.equal(s13.c.meta.overlay["女性角色.乙"].del, true, "删除标记留在原名上");
  assert.equal(s13.c.meta.overlay["女性角色.Z"], undefined);

  const s19 = roundtrip(rtBase, [rDel("乙"), rRen("甲", "乙"), rRen("乙", "甲")]);
  assertSame("S19", s19);
  assert.deepEqual(bsOf(s19.x1), { 甲: "占位甲", 壳: null, 丙: "占位丙" });

  const r2 = roundtrip(rtBase, [rSet("B", "基本设定", "新B"), rDel("B"), rRen("乙", "B")]);
  assertSame("R2", r2);
  assert.equal(r2.x1.data[F].B.基本设定, "占位乙");
  assert.equal(r2.x1.data[F].B.身体状态, "旧伤");

  const r2b = roundtrip(rtBase, [rRen("乙", "Z"), rDel("Z"), rRen("甲", "Z")]);
  assertSame("R2b", r2b);
  assert.deepEqual(bsOf(r2b.x1), { Z: "占位甲", 壳: null, 丙: "占位丙" });

  const r3 = roundtrip(rtBase, [rDel("乙"), rDel("甲"), rSet("甲", "身体状态", "新"), rRen("甲", "乙")]);
  assertSame("R3", r3);
  assert.equal(r3.x1.data[F].乙.身体状态, "新");
  assert.equal(r3.x1.data[F].乙.基本设定, "", "已删原甲的字段不复活");
  assert.equal(r3.x1.data[F].乙.别称, undefined);
  assert.equal(r3.c.meta.overlay["女性角色.甲#rename"], undefined, "删后重建的条目改名只给后代条目改键");
});

test("删除、改名交替:地点簿行(M2);改回原名时撤掉该名上的删除标记;空出的名字被改名占用后再改走", () => {
  const active = ["地点簿"];
  const pb = () => {
    const b = rtBase();
    b.地点簿 = { 地甲: { 类型: "居所", 描述: "占位家", 重要度: "核心" }, 地乙: { 类型: "交通", 描述: "占位站", 重要度: "普通" } };
    b.$meta.rows = { 地点簿: { 地甲: { born: 1, touched: 3, visit_round: 3, visits: 2 }, 地乙: { born: 2, touched: 2, visit_round: null, visits: 0 } } };
    return b;
  };
  const P = "地点簿";
  const m2 = roundtrip(pb, [rDel("地甲", P), rRen("地乙", "地甲", false, P), rRen("地甲", "地丙", false, P)], { active });
  assertSame("M2", m2);
  assert.deepEqual(Object.keys(m2.x1.data.地点簿), ["地丙"]);
  assert.equal(m2.x1.data.地点簿.地丙.描述, "占位站");
  assert.deepEqual(Object.keys(m2.x1.meta.rows.地点簿), ["地丙"]);
  // 甲改走、乙改进空出的名字又被删掉(删除标记落在 甲 与 乙 上)、再把 B 改回 甲:甲 上那条删除标记撤掉
  const back = roundtrip(rtBase, [rRen("甲", "B"), rRen("乙", "甲"), rDel("甲"), rRen("B", "甲")]);
  assertSame("改回原名", back);
  assert.equal(back.x1.data[F].甲.基本设定, "占位甲");
  assert.equal(back.x1.data[F].乙, undefined);
  assert.equal(back.c.meta.overlay["女性角色.甲"], undefined);
  assert.equal(back.c.meta.overlay["女性角色.乙"].del, true);
  // 空出的名字被改名占用后再改走:原甲那条改名不受影响
  const reuse = roundtrip(rtBase, [rRen("甲", "B"), rRen("乙", "甲"), rRen("甲", "C")]);
  assertSame("空名被占后再改走", reuse);
  assert.equal(reuse.x1.data[F].B.基本设定, "占位甲");
  assert.equal(reuse.x1.data[F].C.基本设定, "占位乙");
});

test("删后重建再改名:被删条目继承来的锁不留在本楼;下一楼新建同名条目不被旧锁拦(L1)", () => {
  const mk = () => rtBase(fieldLock("女性角色.乙.穿着"));
  const l1 = roundtrip(mk, [rDel("乙"), rSet("乙", "基本设定", "新乙"), rRen("乙", "B")]);
  assertSame("L1", l1);
  assert.deepEqual(Object.keys(l1.x1.meta.locks), []);
  const next = extract({
    base: l1.x1.data,
    lines: ["女性角色.乙.基本设定 = 下一楼新乙", "女性角色.乙.穿着 = 新衣"],
    ctx: { round: 5, identity: { floorUid: "f0000000000d9" } },
  });
  assert.deepEqual(dropCodes(next), []);
  assert.equal(next.data[F].乙.穿着, "新衣");
});

test("改名追加的原始名被删或被改:重提取不补回(AL1、AL2);链式改名 addAlias 只取第一步(R4)", () => {
  const t1 = extract({ base: rtBase() });
  const d1 = direct(cur(t1), rRen("甲", "B", true));
  const ref = aliasRef(d1, "B", "甲");
  const al1 = roundtrip(rtBase, [rRen("甲", "B", true), { ops: [you("del", [F, "B", "别称"], null, { item: { atSeg: 2, kind: "t", id: ref } })] }]);
  assertSame("AL1", al1);
  assert.deepEqual(al1.x1.data[F].B.别称, ["阿甲"]);
  const al2 = roundtrip(rtBase, [rRen("甲", "B", true), { ops: [you("set", [F, "B", "别称"], "甲改", { item: { atSeg: 2, kind: "t", id: ref } })] }]);
  assertSame("AL2", al2);
  assert.deepEqual(al2.x1.data[F].B.别称, ["阿甲", "甲改"]);
  const r4 = roundtrip(rtBase, [rRen("乙", "B"), rRen("B", "Z", true)]);
  assertSame("R4", r4);
  assert.deepEqual(r4.x1.data[F].Z.别称, ["B"]);
  assert.equal(r4.c.meta.overlay["女性角色.乙#rename"].v.addAlias, false);
  // 原来没有 别称 的条目:改名建出列表、再删掉追加的旧名,两边都是空列表
  const refZ = aliasRef(direct(cur(extract({ base: rtBase() })), rRen("乙", "Z", true)), "Z", "乙");
  const empty = roundtrip(rtBase, [rRen("乙", "Z", true), { ops: [you("del", [F, "Z", "别称"], null, { item: { atSeg: 2, kind: "t", id: refZ } })] }]);
  assertSame("列表由改名建出", empty);
  assert.deepEqual(empty.x1.data[F].Z.别称, []);
});

test("改名追加的原始名被改或被删后再改回原名:项条目折回新增项,列表形态一致", () => {
  const d0 = direct(cur(extract({ base: rtBase() })), rRen("乙", "Z", true));
  const ref = aliasRef(d0, "Z", "乙");
  const edited = roundtrip(rtBase, [
    rRen("乙", "Z", true),
    { ops: [you("set", [F, "Z", "别称"], "乙改", { item: { atSeg: 2, kind: "t", id: ref } })] },
    rRen("Z", "乙"),
  ]);
  assertSame("改值后改回", edited);
  assert.deepEqual(edited.x1.data[F].乙.别称, ["乙改"]);
  const removed = roundtrip(rtBase, [
    rRen("乙", "Z", true),
    { ops: [you("del", [F, "Z", "别称"], null, { item: { atSeg: 2, kind: "t", id: ref } })] },
    rRen("Z", "乙"),
  ]);
  assertSame("删除后改回", removed);
  assert.deepEqual(removed.x1.data[F].乙.别称, []);
  // 本楼新建的条目改名(改名先行在底座上不执行)后改掉追加的原始名:在追加的位置按改后值补上,不记冲突
  const fresh = roundtrip(rtBase, [
    rSet("新人", "身体状态", "占位"),
    rRen("新人", "改名人", true),
    { ops: [you("set", [F, "改名人", "别称"], "新人改", { item: { atSeg: 2, kind: "t", id: T("新人") } })] },
  ]);
  assertSame("新建条目改名后改别称", fresh);
  assert.deepEqual(fresh.x1.data[F].改名人.别称, ["新人改"]);
});

test("别称列表的形态与顺序:单个字串先转成列表再重放项条目;新增项删掉后列表仍在;改名追加的旧名排在更早的新增项之后", () => {
  const strBase = () => {
    const b = rtBase();
    b.女性角色.丙.别称 = "丙字串";
    return b;
  };
  const t1 = extract({ base: strBase() });
  const a1 = direct(cur(t1), { ops: [you("add", [F, "丙", "别称"], "新名")] });
  const refStr = aliasRef(a1, "丙", "丙字串");
  const s1 = roundtrip(strBase, [{ ops: [you("add", [F, "丙", "别称"], "新名")] }, { ops: [you("del", [F, "丙", "别称"], null, { item: { atSeg: 2, kind: "t", id: refStr } })] }]);
  assertSame("字串列表删原项", s1);
  assert.deepEqual(s1.x1.data[F].丙.别称, ["新名"]);
  const refNew = aliasRef(a1, "丙", "新名");
  const s2 = roundtrip(strBase, [{ ops: [you("add", [F, "丙", "别称"], "新名")] }, { ops: [you("del", [F, "丙", "别称"], null, { item: { atSeg: 2, kind: "t", id: refNew } })] }]);
  assertSame("字串列表删新增项", s2);
  assert.deepEqual(s2.x1.data[F].丙.别称, ["丙字串"]);
  const s3 = roundtrip(rtBase, [{ ops: [you("add", [F, "乙", "别称"], "新名")] }, { ops: [you("del", [F, "乙", "别称"], null, { item: { atSeg: 2, kind: "t", id: T("新名") } })] }]);
  assertSame("缺失列表加一项再删", s3);
  assert.deepEqual(s3.x1.data[F].乙.别称, []);
  const order = roundtrip(rtBase, [{ ops: [you("add", [F, "甲", "别称"], "新名")] }, rRen("甲", "B", true), { ops: [you("add", [F, "B", "别称"], "后加")] }]);
  assertSame("顺序", order);
  assert.deepEqual(order.x1.data[F].B.别称, ["阿甲", "新名", "甲", "后加"]);
  // 加了一个值、改掉、再加同值:两条新增项条目各自保留
  const refX = T("值一");
  const twice = roundtrip(rtBase, [
    { ops: [you("add", [F, "乙", "别称"], "值一")] },
    { ops: [you("set", [F, "乙", "别称"], "值二", { item: { atSeg: 2, kind: "t", id: refX } })] },
    { ops: [you("add", [F, "乙", "别称"], "值一")] },
  ]);
  assertSame("同值再加", twice);
  assert.deepEqual(twice.x1.data[F].乙.别称, ["值二", "值一"]);
});

test("改名与锁:先解继承锁再改名,解锁不随改名改键;旧名被别的条目占着时不按旧键查锁", () => {
  const u = roundtrip(() => rtBase(fieldLock("女性角色.乙.穿着")), [{ ops: [], metaOps: [{ kind: "unlock", k: "女性角色.乙.穿着" }] }, rRen("乙", "B", true)]);
  assertSame("解锁后改名", u);
  assert.deepEqual(Object.keys(u.x1.meta.locks), []);
  assert.ok(u.c.meta.lock_ops.some((o) => o.k === "女性角色.乙.穿着" && o.op === "unlock"));
  // 条目锁跟着 甲 走到 壳 这个名字上;原 壳 改名为 B 后,B 的在场派生与模型写入不被 壳 名下的锁拦
  const mk = () => rtBase({ "女性角色.甲": { scope: "entity", until_round: null, at_round: 1, at: "t" } });
  const w = roundtrip(mk, [rRen("壳", "B"), rRen("甲", "壳")]);
  assertSame("旧名被占", w);
  assert.ok(w.x1.meta.locks["女性角色.壳"]);
  assert.equal(w.x1.data[F].B.在场追踪.上次在场时间, "2026/01/05 10:00");
  const m = extract({ base: mk(), current: cur(w.c), lines: ["女性角色.B.基本设定 = 模型写给B"] });
  assert.deepEqual(dropCodes(m), []);
  assert.equal(m.data[F].B.基本设定, "模型写给B");
});

test("本楼模型新建的条目被你改名:重提取时模型按旧名写入落到新名上,不记冲突", () => {
  const lines = ["女性角色.新人.基本设定 = 模型建的"];
  for (const addAlias of [false, true]) {
    const t1 = extract({ base: rtBase(), lines });
    const d = direct(cur(t1), rRen("新人", "改名人", addAlias));
    const x = extract({ base: rtBase(), current: cur(d), lines });
    assert.deepEqual(dropCodes(x), [], `addAlias ${addAlias}`);
    assert.equal(bizJ(x.data), bizJ(d.data));
    assert.equal(x.data[F].新人, undefined);
  }
});

test("性质:随机直接提交序列(删、改名、新建、改字段、别称增删改、字段锁)→ 重提取,业务数据与锁一致、不记冲突、再次重提取跳过写入", () => {
  let seed = 20260930;
  const rnd = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = (a) => a[rnd(a.length)];
  const NAMES = ["甲", "乙", "丙", "B", "Z"];
  const mk = () => rtBase({ ...fieldLock("女性角色.乙.穿着"), ...fieldLock("女性角色.丙.身体状态") });
  let fresh = 0;
  const step = (data) => {
    const chars = Object.keys(data[F] ?? {});
    const t = rnd(9);
    if (t === 0 && chars.length) return { d: "del", ops: [confirmDel([F, pick(chars)])] };
    if (t === 1 && chars.length) return { d: "ren", ops: [you("rename", [F, pick(chars)], { to: pick(NAMES), addAlias: rnd(2) === 0 })] };
    if (t === 2) return { d: "set", ops: [you("set", [F, pick(NAMES), pick(["基本设定", "身体状态", "穿着"])], `值${rnd(100)}`)] };
    if ((t === 3 || t === 4) && chars.length) {
      const n = pick(chars);
      const al = data[F][n]?.别称;
      if (Array.isArray(al) && al.length) {
        const r = pick(itemRefs(al));
        const item = { atSeg: 2, kind: "t", id: r.ref };
        if (t === 3) return { d: "delalias", ops: [you("del", [F, n, "别称"], null, { item })] };
        return { d: "editalias", ops: [you("set", [F, n, "别称"], `改名项${++fresh}`, { item })] };
      }
    }
    if (t === 5 && chars.length) return { d: "addalias", ops: [you("add", [F, pick(chars), "别称"], `加名项${++fresh}`)] };
    if (t === 6 && chars.length) {
      const k = `女性角色.${pick(chars)}.${pick(["穿着", "身体状态", "基本设定"])}`;
      return { d: "lock", ops: [], metaOps: [{ kind: rnd(3) === 0 ? "unlock" : "lock", k, scope: "field" }] };
    }
    return { d: "set", ops: [you("set", [F, pick(NAMES), "穿着"], `衣${rnd(100)}`)] };
  };
  const bad = [];
  for (let i = 0; i < 300; i++) {
    let c = extract({ base: mk() });
    const log = [];
    const len = 2 + rnd(5);
    for (let s = 0; s < len; s++) {
      const st = step(c.data);
      const r = direct(cur(c), { ops: st.ops, metaOps: st.metaOps ?? [] });
      assert.equal(r.ok, true);
      log.push(st.d);
      c = r;
    }
    const x1 = extract({ base: mk(), current: cur(c) });
    const x2 = extract({ base: mk(), current: cur(x1) });
    const ok =
      bizJ(x1.data) === bizJ(c.data) &&
      JSON.stringify(Object.keys(x1.meta.locks).sort()) === JSON.stringify(Object.keys(c.meta.locks).sort()) &&
      !dropCodes(x1).includes("overlay_conflict") &&
      x2.skipWrite === true;
    if (!ok) bad.push(`${i}: ${log.join(" ; ")}`);
  }
  assert.deepEqual(bad, []);
});

// ================================================================== 模型本轮新建的对象项被你改或删后重提取

// 模型新建的债务项到阶段 9、11 才补上 发生时间 与缺省 性质,直接提交记下的 "#t:" 项引用取的是成形后的
// token;重提取时这类条目挪到阶段 11 之后再匹配(对不上再按去掉系统子字段的业务 token 唯一匹配)
test("模型本轮新建的债务项被你改或删后重提取:业务数据与不完整记录同直接提交,不记冲突,再次重提取跳过写入", () => {
  const lines = ["女性角色.甲.债务 += 模型新债"];
  const cases = [
    ["改内容", (r) => [you("set", [F, "甲", "债务", "内容"], "改债", { item: { atSeg: 2, kind: "t", id: r[1].ref } })]],
    ["删项", (r) => [you("del", [F, "甲", "债务"], null, { item: { atSeg: 2, kind: "t", id: r[1].ref } })]],
    ["补方向", (r) => [you("set", [F, "甲", "债务", "方向"], "user_to_甲", { item: { atSeg: 2, kind: "t", id: r[1].ref } })]],
    ["改性质", (r) => [you("set", [F, "甲", "债务", "性质"], "金钱", { item: { atSeg: 2, kind: "t", id: r[1].ref } })]],
    ["整项替换", (r, list) => [you("set", [F, "甲", "债务"], { ...list[1], 内容: "整换" }, { item: { atSeg: 2, kind: "t", id: r[1].ref } })]],
  ];
  for (const [label, mk] of cases) {
    const o1 = extract({ lines });
    const list = o1.data[F].甲.债务;
    assert.equal(list.length, 2, label);
    const d = direct(cur(o1), { ops: mk(itemRefs(list), list) });
    const x = extract({ current: cur(d), lines });
    assert.deepEqual(dropCodes(x).filter((c) => c === "overlay_conflict"), [], `${label}:冲突`);
    assert.equal(bizJ(x.data), bizJ(d.data), `${label}:业务数据`);
    assert.deepEqual(x.meta.incomplete ?? {}, d.meta.incomplete ?? {}, `${label}:不完整记录`);
    const x2 = extract({ current: cur(x), lines });
    assert.equal(x2.skipWrite, true, `${label}:再次重提取`);
  }
});

test("模型本轮新建的债务项:续写后世界时间变了,你的改动按业务 token 找到这一项,发生时间 取本次派生的值;模型没再写它时改值记冲突、删除安静跳过", () => {
  const lines = ["女性角色.甲.债务 += 模型新债"];
  const o1 = extract({ lines });
  const r = itemRefs(o1.data[F].甲.债务);
  const edited = direct(cur(o1), { ops: [you("set", [F, "甲", "债务", "内容"], "改债", { item: { atSeg: 2, kind: "t", id: r[1].ref } })] });
  const removed = direct(cur(o1), { ops: [you("del", [F, "甲", "债务"], null, { item: { atSeg: 2, kind: "t", id: r[1].ref } })] });
  const later = [...lines, "世界.时间 = 2026/01/05 11:30"];
  const xe = extract({ current: cur(edited), lines: later });
  assert.deepEqual(dropCodes(xe).filter((c) => c === "overlay_conflict"), []);
  assert.equal(xe.data[F].甲.债务.length, 2);
  assert.equal(xe.data[F].甲.债务[1].内容, "改债");
  assert.equal(xe.data[F].甲.债务[1].发生时间, "2026/01/05 11:30");
  const xr = extract({ current: cur(removed), lines: later });
  assert.equal(xr.data[F].甲.债务.length, 1);
  const other = ["女性角色.甲.衣柜 += 衣二"];
  assert.deepEqual(dropCodes(extract({ current: cur(edited), lines: other })).filter((c) => c === "overlay_conflict"), ["overlay_conflict"]);
  const xg = extract({ current: cur(removed), lines: other });
  assert.deepEqual(dropCodes(xg).filter((c) => c === "overlay_conflict"), []);
  assert.equal(xg.data[F].甲.债务.length, 1);
});

// ================================================================== 覆盖层 "#add:" 对象项与模型本轮新建的同一项

// 你手加的对象项之后模型也写了出来:重放时业务相同(去掉系统子字段、补齐缺省后比)的本轮新建项顶替这条 "#add:",
// 不留两份;底座里原有的同样内容不顶替(你另加的一份照常追加);每个新建项只顶替一条
const newDebt = (id, 内容, 方向) => [
  you("set", [F, "甲", "债务", "内容"], 内容, { item: { atSeg: 2, kind: "new", id } }),
  you("set", [F, "甲", "债务", "方向"], 方向, { item: { atSeg: 2, kind: "new", id } }),
];

test("覆盖层 #add 对象项:模型本轮也写出业务相同的一项时只留一份(发生时间不同也算),不记冲突,再次重提取跳过写入", () => {
  const o1 = extract();
  const d = direct(cur(o1), { ops: newDebt("u1", "手加债", "user_to_甲") });
  assert.equal(d.data[F].甲.债务.length, 2);
  const addKey = Object.keys(d.meta.overlay).find((k) => k.includes("债务#add:"));
  assert.ok(addKey, "手加的一项记成 #add 条目");
  const same = ["女性角色.甲.债务#2.内容 = 手加债", "女性角色.甲.债务#2.方向 = user_to_甲"];
  for (const lines of [same, [...same, "世界.时间 = 2026/01/05 11:30"]]) {
    const x = extract({ current: cur(d), lines });
    const list = x.data[F].甲.债务;
    assert.deepEqual(list.map((it) => it.内容), ["债一", "手加债"], JSON.stringify(list));
    assert.equal(list[1].发生时间, x.data.世界.时间, "留下的是模型这一轮写的那一项,发生时间 按本轮派生");
    assert.deepEqual(dropCodes(x), []);
    assert.ok(x.meta.overlay[addKey], "覆盖层条目原样保留");
    assert.equal(extract({ current: cur(x), lines }).skipWrite, true);
  }
  // 模型写的业务内容不同(方向不同)就不是同一项:照常追加你手加的那一份
  const diff = extract({ current: cur(d), lines: ["女性角色.甲.债务#2.内容 = 手加债", "女性角色.甲.债务#2.方向 = 甲_to_user"] });
  assert.deepEqual(diff.data[F].甲.债务.map((it) => [it.内容, it.方向]), [["债一", "user_to_甲"], ["手加债", "甲_to_user"], ["手加债", "user_to_甲"]]);
});

test("覆盖层 #add 对象项:底座里原有业务相同的一项不顶替,你另加的一份照常追加;一个新建项只顶替一条", () => {
  const o1 = extract();
  // 底座里已有 债一,你又加了一份业务相同的(发生时间不同)
  const d = direct(cur(o1), { ops: newDebt("u1", "债一", "user_to_甲").concat([you("set", [F, "甲", "债务", "性质"], "金钱", { item: { atSeg: 2, kind: "new", id: "u1" } })]) });
  assert.equal(d.data[F].甲.债务.length, 2);
  const x = extract({ current: cur(d) });
  assert.equal(bizJ(x.data), bizJ(d.data), "模型没写这一项:两份都在,与直接提交一致");
  assert.deepEqual(dropCodes(x), []);
  // 两条 #add 业务相同(只差发生时间),模型本轮只写出一项:顶替一条,另一条照常追加
  const v1 = { 内容: "手加债", 方向: "user_to_甲", 性质: "其他", 发生时间: "2026/01/05 09:00" };
  const v2 = { ...v1, 发生时间: "2026/01/05 09:30" };
  const k1 = encodePathKey([F, "甲", "债务"], { atSeg: 2, kind: "add", id: T(v1) });
  const k2 = encodePathKey([F, "甲", "债务"], { atSeg: 2, kind: "add", id: T(v2) });
  const current = cur(o1);
  const ov = { [k1]: { v: v1, del: false, src: "你", at: NOW, rev: 2 }, [k2]: { v: v2, del: false, src: "你", at: NOW, rev: 3 } };
  current.data = { ...current.data, $meta: { ...current.meta, overlay: ov } };
  current.meta = current.data.$meta;
  const y = extract({ current, lines: ["女性角色.甲.债务#2.内容 = 手加债", "女性角色.甲.债务#2.方向 = user_to_甲"] });
  assert.deepEqual(y.data[F].甲.债务.map((it) => it.内容), ["债一", "手加债", "手加债"]);
  assert.deepEqual(dropCodes(y), []);
});

test("覆盖层 #add 对象项:你改过模型新建的一项、又另加了一份它原来的样子,重提取时那一项归改动,另加的照常追加", () => {
  const lines = ["女性角色.甲.债务 += 模型新债"];
  const o1 = extract({ lines });
  const r = itemRefs(o1.data[F].甲.债务);
  const d = direct(cur(o1), {
    ops: [
      you("set", [F, "甲", "债务", "内容"], "改债", { item: { atSeg: 2, kind: "t", id: r[1].ref } }),
      you("set", [F, "甲", "债务", "内容"], "模型新债", { item: { atSeg: 2, kind: "new", id: "u1" } }),
    ],
  });
  assert.deepEqual(d.data[F].甲.债务.map((it) => it.内容), ["债一", "改债", "模型新债"]);
  const x = extract({ current: cur(d), lines });
  assert.equal(bizJ(x.data), bizJ(d.data), "业务数据同直接提交");
  assert.deepEqual(dropCodes(x).filter((c) => c === "overlay_conflict"), []);
});

// ================================================================== 手加项与模型所写同一项(领养与有意重复)

test("有意多加的一份:模型写了一笔债,你再手加一份或两份业务相同的,重提取份数不变", () => {
  const lines = ["女性角色.甲.债务 += 模型新债"];
  const o1 = extract({ lines });
  const addOne = (id) => [you("set", [F, "甲", "债务", "内容"], "模型新债", { item: { atSeg: 2, kind: "new", id } })];
  const d1 = direct(cur(o1), { ops: addOne("u1") });
  assert.equal(d1.data[F].甲.债务.length, 3);
  const d2 = direct(cur(d1), { ops: addOne("u2") });
  assert.equal(d2.data[F].甲.债务.length, 4);
  assert.ok(Object.values(d2.meta.overlay).every((e) => e.twin === true), "两条手加都记有意重复");
  const x = extract({ current: cur(d2), lines });
  assert.deepEqual(dropCodes(x).filter((c) => c === "overlay_conflict"), []);
  assert.equal(x.data[F].甲.债务.length, 4);
  assert.equal(extract({ current: cur(x), lines }).skipWrite, true);
});

test("手加项被模型写出的同一项领养后你再删或再改:重提取与直接提交一致(对象项与文本项)", () => {
  const later = ["女性角色.甲.债务 += 手加债", "世界.环境设定 += 手加设定"];
  const o1 = extract({ lines: ["世界.天气 = 雨"] });
  const added = direct(cur(o1), {
    ops: [
      you("set", [F, "甲", "债务", "内容"], "手加债", { item: { atSeg: 2, kind: "new", id: "u1" } }),
      you("add", ["世界", "环境设定"], "手加设定"),
    ],
  });
  // 续写后重提取:模型也写了这两项,各只留一份
  const merged = extract({ current: cur(added), lines: later });
  assert.equal(merged.data[F].甲.债务.filter((d) => d.内容 === "手加债").length, 1);
  assert.equal(merged.data.世界.环境设定.filter((v) => v === "手加设定").length, 1);
  const debtRef = (out) => itemRefs(out.data[F].甲.债务).find((r) => out.data[F].甲.债务[r.index].内容 === "手加债").ref;
  const envRef = (out) => itemRefs(out.data.世界.环境设定).find((r) => out.data.世界.环境设定[r.index] === "手加设定").ref;
  const cases = [
    ["删", [you("del", [F, "甲", "债务"], null, { item: { atSeg: 2, kind: "t", id: debtRef(merged) } }), you("del", ["世界", "环境设定"], null, { item: { atSeg: 1, kind: "t", id: envRef(merged) } })]],
    ["改", [you("set", [F, "甲", "债务", "内容"], "改后债", { item: { atSeg: 2, kind: "t", id: debtRef(merged) } }), you("set", ["世界", "环境设定"], "改后设定", { item: { atSeg: 1, kind: "t", id: envRef(merged) } })]],
  ];
  for (const [label, ops] of cases) {
    const d = direct(cur(merged), { ops });
    const x = extract({ current: cur(d), lines: later });
    assert.deepEqual(dropCodes(x).filter((c) => c === "overlay_conflict"), [], label);
    assert.equal(bizJ(x.data), bizJ(d.data), `${label}:业务数据同直接提交`);
    assert.equal(extract({ current: cur(x), lines: later }).skipWrite, true, `${label}:再次重提取`);
  }
});

test("右划与重生成的新格首抽:种子里的锁定值与本楼现值同一口径,带内联尾戳的先剥戳,模型改写记 locked", () => {
  const LOCKK = "女性角色.甲.位置与活动";
  for (const kind of ["swipe", "regenerate"]) {
    const seed = {
      v: 2,
      pipeline: "v7",
      kind,
      floor_uid: UID_T,
      locks: { [LOCKK]: { scope: "field", until_round: null, at_round: 3, at: "AT" } },
      lock_vals: { [LOCKK]: { found: true, v: "锁住的活动[2026/01/05 09:00]" } },
    };
    const out = extract({ seed, lines: ["女性角色.甲.位置与活动 = 模型的活动"] });
    assert.equal(out.ok, true, kind);
    assert.equal(out.data[F].甲.位置与活动, "锁住的活动", `${kind}:值里不留尾戳`);
    assert.ok(dropCodes(out).includes("locked"), `${kind}:模型改写记 locked`);
  }
});
