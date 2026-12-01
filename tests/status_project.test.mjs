// 状态投影单测(设计 D10 一 15,D6 九、D6 二 3)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/status_project.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import lodash from "lodash";

import {
  MODULE_BLOCK_COMMENT,
  INJECT_BUDGET,
  projectMain,
  resolveMainMacroText,
  projectGcView,
  stripModuleRoots,
  stripAuxOnlyRoots,
  formatModuleBlocks,
  foldRetiredCharacters,
  hideOldFields,
} from "../scripts/status_project.js";
import { renderStamps } from "../scripts/v7/derive.js";
import { toStatusView } from "../scripts/utils.js";
import { MODULE_HOOKS } from "../scripts/v7/modules/index.js";

const SPEC_PATH = process.env.GRUDGE_SPEC_FILE || "";

// 注入件:确定性的 dump(模拟 js-yaml 末尾换行)、lodash.get、去掉读酒馆上下文的 createRenderContext
const dumpYaml = (obj) => JSON.stringify(obj, null, 2) + "\n";
const getPath = lodash.get;
const createRenderContext = (data) => {
  const ctx = { ...data };
  if (!Object.hasOwn(data, "_user")) ctx._user = {};
  if (!Object.hasOwn(data, "_char")) ctx._char = {};
  return ctx;
};
const INJ = { dumpYaml, getPath, createRenderContext };

// 改造前 resolveBaseStatusMacro 的取值逻辑(status_logic.js 3752-3787 与 767-784),逐行照抄作对照
const OLD_RETIRED = ["已死亡", "永久退场"];
function oldFold(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  let out = data;
  for (const group of ["女性角色", "男性角色"]) {
    const g = data[group];
    if (!g || typeof g !== "object") continue;
    for (const [name, ch] of Object.entries(g)) {
      const st = ch?.在场追踪?.状态;
      if (!OLD_RETIRED.includes(st)) continue;
      if (out === data) out = { ...data };
      if (out[group] === g) out[group] = { ...g };
      const folded = { 在场追踪: { 状态: st } };
      if (ch.基本设定) folded.基本设定 = ch.基本设定;
      out[group][name] = folded;
    }
  }
  return out;
}
function oldResolve(data, keyPath) {
  const baseData = toStatusView(oldFold(data || {}));
  if (keyPath && keyPath.trim()) {
    const contextData = createRenderContext(baseData);
    const val = lodash.get(contextData, keyPath.trim());
    if (val === undefined) return "";
    if (typeof val === "object") return dumpYaml(val).trim();
    return String(val);
  }
  return Object.keys(baseData).length > 0 ? dumpYaml(baseData) : "{}";
}

// 纯 v6 数据:没有 ts、没有模块根,只有 P1 的 $meta
const v6Data = () => ({
  世界: { 时间: "时刻占位", 天气: "天气占位[0000/00/00 00:00]", 事件追踪: "旧字段占位" },
  _user: { 信息: "信息占位", 持有金钱: 0 },
  女性角色: {
    人甲: { 基本设定: "设定占位", 在场追踪: { 状态: "在场" }, 穿着: "穿着占位", 当前动机: "旧字段占位" },
    人乙: { 基本设定: "设定占位", 在场追踪: { 状态: "已死亡" }, 穿着: "穿着占位" },
  },
  男性角色: { 人丙: { 基本设定: "", 在场追踪: { 状态: "永久退场" }, 认知: "占位" } },
  角色档案: { 人甲: { 外观: "占位" } },
  $meta: { v: 1, body_hash: "占位哈希" },
});

// ---------------------------------------------------------------- 与改造前逐字相同

test("纯 v6 数据:核心 YAML 与改造前逐字相同(v6 卡,整块与各路径)", () => {
  const data = v6Data();
  const snapshot = JSON.stringify(data);
  const opts = { ...INJ, pipeline: "v6", activeModules: [], audience: "main" };
  assert.equal(resolveMainMacroText(data, undefined, opts), oldResolve(data));
  assert.equal(resolveMainMacroText(data, "", opts), oldResolve(data, ""));
  assert.equal(resolveMainMacroText(data, "  ", opts), oldResolve(data, "  "));
  for (const p of ["世界", "世界.时间", " 世界.天气 ", "女性角色", "女性角色.人乙", "_user.持有金钱", "_char", "$meta.body_hash", "不存在", "角色档案.人甲.外观"]) {
    assert.equal(resolveMainMacroText(data, p, opts), oldResolve(data, p), p);
  }
  // aux 与 main 在 v6 卡上没有区别
  assert.equal(resolveMainMacroText(data, undefined, { ...opts, audience: "aux" }), oldResolve(data));
  // 空底座
  assert.equal(resolveMainMacroText({}, undefined, opts), "{}");
  assert.equal(resolveMainMacroText(null, "世界", opts), "");
  assert.equal(resolveMainMacroText({ $meta: { v: 1 } }, undefined, opts), "{}");
  assert.equal(JSON.stringify(data), snapshot, "不改入参");
});

test("没注入 dump 与取值器时用与原实现同口径的后备", () => {
  const data = v6Data();
  const out = resolveMainMacroText(data, undefined, { pipeline: "v6" });
  assert.equal(out, JSON.stringify(toStatusView(oldFold(data)), null, 2));
  assert.equal(resolveMainMacroText(data, "世界.时间", { pipeline: "v6" }), "时刻占位");
});

test("foldRetiredCharacters:与 status_logic 原实现相同,不改入参", () => {
  const data = v6Data();
  assert.deepEqual(foldRetiredCharacters(data), oldFold(data));
  assert.deepEqual(foldRetiredCharacters(data).女性角色.人乙, { 在场追踪: { 状态: "已死亡" }, 基本设定: "设定占位" });
  assert.deepEqual(foldRetiredCharacters(data).男性角色.人丙, { 在场追踪: { 状态: "永久退场" } });
  assert.equal(data.女性角色.人乙.穿着, "穿着占位");
  const plain = { 世界: {} };
  assert.equal(foldRetiredCharacters(plain), plain);
  assert.equal(foldRetiredCharacters(null), null);
});

// ---------------------------------------------------------------- 时效渲染

const T1 = "0000/00/01 00:00";
const T2 = "0000/00/02 00:00";

test("时效渲染:离场角色的受时效字段、多轮未变的世界字段补回尾戳,已带戳的不重复", () => {
  const data = {
    世界: { 社会事件: "事件占位", 天气: "天气占位", 时间: "时刻占位" },
    女性角色: {
      人甲: { 在场追踪: { 状态: "离场" }, 穿着: "穿着占位", 身体详情: `详情占位[${T2}]`, 基本设定: "设定占位" },
      人乙: { 在场追踪: { 状态: "在场" }, 穿着: "穿着占位" },
    },
    $meta: {
      v: 2,
      round: 10,
      ts: {
        "世界.社会事件": { t: T1, r: 7 },
        "世界.天气": { t: T1, r: 8 },
        "女性角色.人甲.穿着": { t: T1, r: 9 },
        "女性角色.人甲.身体详情": { t: T1, r: 9 },
        "女性角色.人甲.基本设定": { t: T1, r: 9 },
        "女性角色.人乙.穿着": { t: T1, r: 9 },
      },
    },
  };
  const view = projectMain(data, { pipeline: "v7", activeModules: [], audience: "main" }).coreView;
  assert.equal(view.世界.社会事件, `事件占位[${T1}]`);
  assert.equal(view.世界.天气, "天气占位", "只差 2 轮不渲染");
  assert.equal(view.女性角色.人甲.穿着, `穿着占位[${T1}]`);
  assert.equal(view.女性角色.人甲.身体详情, `详情占位[${T2}]`, "已带戳的不重复加");
  assert.equal(view.女性角色.人甲.基本设定, "设定占位", "不在时效清单的字段不碰");
  assert.equal(view.女性角色.人乙.穿着, "穿着占位", "在场角色不渲染");
  assert.equal(data.女性角色.人甲.穿着, "穿着占位", "不改入参");
  // 没有 ts 时原样返回同一对象(缺省即 derive.renderStamps)
  const plain = { 世界: { 天气: "占位" } };
  assert.equal(renderStamps(plain, undefined, 3), plain);
  assert.equal(projectMain(plain, { pipeline: "v6", audience: "main" }).coreView.世界, plain.世界);
});

test("时效渲染的替身经 opts.renderStamps 注入:按 (视图, ts, round, 注册表) 调用", () => {
  const calls = [];
  const renderStamps = (view, ts, round, reg) => {
    calls.push({ ts, round, hasReg: !!reg });
    return { ...view, 世界: { ...view.世界, 天气: "已渲染" } };
  };
  const data = { 世界: { 天气: "占位" }, $meta: { round: 4, ts: { "世界.天气": { t: T1, r: 1 } } } };
  const out = resolveMainMacroText(data, "世界.天气", { ...INJ, pipeline: "v6", renderStamps });
  assert.equal(out, "已渲染");
  assert.deepEqual(calls, [{ ts: data.$meta.ts, round: 4, hasReg: true }]);
});

// ---------------------------------------------------------------- 近期目标闸门

const A1 = "甲乙丙";
const A2 = "丁戊己";
const HIT = `嗯嗯${A1}嗯嗯`;
const ai = (mes = "占位") => ({ is_user: false, mes });
const user = (mes) => ({ is_user: true, mes });

const v7Data = () => ({
  世界: { 时间: "时刻占位", 当前地点: "在地点甲", 力量动态: "占位" },
  女性角色: { 人甲: { 基本设定: "设定占位", 在场追踪: { 状态: "在场" }, 别称: ["称甲"] }, 人乙: { 基本设定: "设定占位", 在场追踪: { 状态: "已死亡" }, 别称: ["称乙"] } },
  近期目标: {
    行甲: { 目标: "目标占位甲", 进展: "进展占位", 锚词: [A1] },
    行乙: { 目标: "目标占位乙", 锚词: [A2] },
  },
  地点簿: { 地点甲: { 类型: "居所", 所属: "所属占位", 描述: "描述占位" } },
  势力簿: { 势力甲: { 描述: "描述占位", 领袖: "称乙", 据点: "据点占位" }, 势力乙: { 状态: "覆灭" } },
  $meta: {
    v: 2,
    round: 5,
    rows: {
      近期目标: { 行甲: { born: 1, hit_round: 4, miss: 0, last_hit: true }, 行乙: { born: 1, hit_round: 4, miss: 0, last_hit: true } },
      地点簿: { 地点甲: { born: 1, touched: 5, visits: 1, visit_round: 5 } },
      势力簿: { 势力甲: { born: 1, touched: 5 }, 势力乙: { born: 1, touched: 2, ended: 2 } },
    },
  },
});
const ALL = ["势力簿", "地点簿", "近期目标"];
const gateOpts = (extra = {}) => ({
  ...INJ,
  pipeline: "v7",
  activeModules: ALL,
  audience: "main",
  chat: [ai(), user(HIT)],
  chatId: "聊天占位",
  baseIdx: 0,
  gateCtx: { type: "normal" },
  ...extra,
});

test("main 闸门:只放行方向命中的行,只出 目标 与 进展;核心在前、附属簿册在后", () => {
  const out = resolveMainMacroText(v7Data(), undefined, gateOpts());
  const core = dumpYaml(projectMain(v7Data(), gateOpts()).coreView);
  assert.ok(out.startsWith(core));
  assert.equal(
    out.slice(core.length),
    [
      MODULE_BLOCK_COMMENT,
      "地点簿:",
      "  地点甲: 〔此处〕居所 · 所属占位 · 描述占位",
      "势力簿:",
      "  势力甲: 描述占位 · 领袖 称乙〔已死亡〕 · 据点 据点占位",
      "  〔已覆灭〕: 势力乙",
      "近期目标:",
      "  行甲: 目标占位甲 · 进展 进展占位",
      "",
    ].join("\n"),
  );
  assert.ok(!out.includes("目标占位乙"));
  assert.ok(!out.includes(A1), "锚词不进主模型");
  assert.ok(!out.includes("born"), "系统字段不进主模型");
});

test("aux 无条件剥掉近期目标;其余模块照常", () => {
  const out = resolveMainMacroText(v7Data(), undefined, gateOpts({ audience: "aux" }));
  assert.ok(!out.includes("近期目标"));
  assert.ok(!out.includes("目标占位甲"));
  assert.ok(out.includes("地点簿:"));
  assert.equal(resolveMainMacroText(v7Data(), "近期目标", gateOpts({ audience: "aux" })), "");
  // 缺省 audience 按 aux
  assert.ok(!resolveMainMacroText(v7Data(), undefined, gateOpts({ audience: undefined })).includes("近期目标"));
});

test("近期目标零痕迹:一行都不放行时不留区名、不留注释、不留占位", () => {
  const onlyGoals = gateOpts({ activeModules: ["近期目标"], chat: [ai(), user("嗯嗯嗯嗯嗯嗯")] });
  const data = v7Data();
  const out = resolveMainMacroText(data, undefined, onlyGoals);
  assert.ok(!out.includes("近期目标"));
  assert.ok(!out.includes(MODULE_BLOCK_COMMENT));
  assert.ok(!out.includes("目标占位"));
  assert.equal(out, dumpYaml(projectMain(data, onlyGoals).coreView));
  // 生成类型为旁路或结构推断为无输入时同样零痕迹
  for (const ctx of [{ type: "quiet" }, { type: "impersonate" }]) {
    assert.ok(!resolveMainMacroText(data, undefined, gateOpts({ activeModules: ["近期目标"], gateCtx: ctx })).includes("近期目标"));
  }
  assert.ok(!resolveMainMacroText(data, undefined, gateOpts({ activeModules: ["近期目标"], gateCtx: null, chat: [ai(), user(HIT), ai()] })).includes("近期目标"));
});

test("闸门异常 fail-closed:整根不注入并上报 goal_gate,其余照常", () => {
  const bad = { is_user: true, get mes() { throw new Error("占位异常"); } };
  const reports = [];
  const report = (...args) => reports.push(args);
  const out = resolveMainMacroText(v7Data(), undefined, gateOpts({ chat: [ai(), bad], report }));
  assert.ok(!out.includes("近期目标"));
  assert.ok(!out.includes("目标占位甲"));
  assert.ok(out.includes("地点簿:"));
  const g = reports.find((r) => r[0] === "goal_gate");
  assert.ok(g, "上报 goal_gate");
  assert.equal(g[1], "聊天占位|exception");
  assert.equal(g[3], "exception");
  // 上报本身抛错也不影响输出
  const out2 = resolveMainMacroText(v7Data(), undefined, gateOpts({ chat: [ai(), bad], report: () => { throw new Error("占位"); } }));
  assert.ok(!out2.includes("近期目标"));
});

test("注释行只在有模块内容时出现,文字与规格六7 原文一致", () => {
  if (existsSync(SPEC_PATH)) {
    const spec = readFileSync(SPEC_PATH, "utf8");
    const line = spec.split(/\r?\n/).find((l) => l.trim().startsWith("# 以下为附属簿册"));
    assert.ok(line, "规格文件里找到注释行");
    assert.equal(MODULE_BLOCK_COMMENT, line.trim());
  }
  assert.equal(formatModuleBlocks({}), "");
  assert.equal(formatModuleBlocks({ 近期目标: { lines: [] } }), "");
  assert.equal(formatModuleBlocks({ 近期目标: { lines: ["  行: 占位"] } }, { withComment: false }), "近期目标:\n  行: 占位\n");
  assert.equal(
    formatModuleBlocks({ 近期目标: { lines: ["  行: 占位"] }, 地点簿: ["  地: 占位"] }),
    `${MODULE_BLOCK_COMMENT}\n地点簿:\n  地: 占位\n近期目标:\n  行: 占位\n`,
  );
  // 只有模块、没有核心时只输出附属簿册
  const onlyBooks = { 近期目标: { 行甲: { 目标: "目标占位甲", 锚词: [A1] } }, $meta: { round: 1 } };
  assert.equal(
    resolveMainMacroText(onlyBooks, undefined, gateOpts()),
    `${MODULE_BLOCK_COMMENT}\n近期目标:\n  行甲: 目标占位甲\n`,
  );
});

test("::模块名 返回格式化行(不缩进、不带注释与区名);更深路径在投影数据上取值", () => {
  const data = v7Data();
  const o = gateOpts();
  assert.equal(resolveMainMacroText(data, "近期目标", o), "行甲: 目标占位甲 · 进展 进展占位");
  assert.equal(resolveMainMacroText(data, " 近期目标 ", o), "行甲: 目标占位甲 · 进展 进展占位");
  assert.equal(resolveMainMacroText(data, "近期目标.行甲.目标", o), "目标占位甲");
  assert.equal(resolveMainMacroText(data, "近期目标[行甲].进展", o), "进展占位");
  assert.equal(resolveMainMacroText(data, "近期目标.行甲", o), dumpYaml({ 目标: "目标占位甲", 进展: "进展占位" }).trim());
  assert.equal(resolveMainMacroText(data, "近期目标.行甲.锚词", o), "", "锚词取不到");
  assert.equal(resolveMainMacroText(data, "近期目标.行乙.目标", o), "", "未放行的行取不到");
  assert.equal(resolveMainMacroText(data, "地点簿", o), "地点甲: 〔此处〕居所 · 所属占位 · 描述占位");
  assert.equal(resolveMainMacroText(data, "势力簿.势力甲.领袖", o), "称乙〔已死亡〕");
  assert.equal(resolveMainMacroText(data, "势力簿.势力乙", o), "", "覆灭势力的详情不给");
  // 核心路径取不到模块根
  assert.equal(resolveMainMacroText(data, "世界.时间", o), "时刻占位");
});

test("v6 卡不输出任何模块根(整块与路径),即使快照里留有模块数据", () => {
  const data = v7Data();
  const o = { ...INJ, pipeline: "v6", activeModules: ALL, audience: "main", chat: [ai(), user(HIT)], gateCtx: { type: "normal" } };
  const out = resolveMainMacroText(data, undefined, o);
  for (const m of ALL) {
    assert.ok(!out.includes(m), m);
    assert.equal(resolveMainMacroText(data, m, o), "", m);
  }
  assert.ok(!out.includes(MODULE_BLOCK_COMMENT));
  // v6 卡不隐藏旧字段
  const legacy = { 世界: { 事件追踪: "旧字段占位" } };
  assert.equal(resolveMainMacroText(legacy, "世界.事件追踪", o), "旧字段占位");
});

test("v7 卡隐藏字段表之外的旧字段与下划线键、不注入主模型的别称,tolerated 与档案标签照出,_char 原样", () => {
  const data = {
    世界: { 时间: "时刻占位", 事件追踪: "旧字段占位", _comment: "占位" },
    男性角色: {
      人丙: {
        基本设定: "设定占位", 别称: ["称丙"], 人情债: "占位", 认知: "旧字段占位", 妆容: "旧字段占位", 当前动机: "旧字段占位",
        在场追踪: { 状态: "在场", 其他: "占位" },
      },
    },
    女性角色: { 人甲: { 基本设定: "设定占位", 别称: ["称甲"], 服饰tag: "标签占位" } },
    角色档案: { 人丙: { 外观: "占位", _隐藏: "占位" } },
    _char: { 旧: "占位" },
    $meta: { v: 2 },
  };
  const view = projectMain(data, { pipeline: "v7", activeModules: [] }).coreView;
  assert.deepEqual(view.世界, { 时间: "时刻占位" });
  assert.deepEqual(view.男性角色.人丙, { 基本设定: "设定占位", 人情债: "占位", 在场追踪: { 状态: "在场" } });
  // 别称 inject:"none" 不进主模型;服饰tag 虽是系统字段仍注入
  assert.deepEqual(view.女性角色.人甲, { 基本设定: "设定占位", 服饰tag: "标签占位" });
  assert.deepEqual(view.角色档案.人丙, { 外观: "占位" });
  assert.deepEqual(view._char, { 旧: "占位" });
  assert.deepEqual(hideOldFields({ 陌生根: { 甲: 1 } }), { 陌生根: { 甲: 1 } });
});

test("地点簿\"最近 5 轮\":主模型按 底座轮次 + 1 算,与副模型视图(本轮 R)覆盖同样的轮次", () => {
  const data = {
    世界: { 时间: "时刻占位", 当前地点: "别处占位" },
    地点簿: { 地点五: { 类型: "居所" }, 地点六: { 类型: "居所" }, 地点十: { 类型: "居所" } },
    $meta: { v: 2, round: 10, rows: { 地点簿: { 地点五: { born: 1, touched: 5 }, 地点六: { born: 1, touched: 6 }, 地点十: { born: 1, visit_round: 10 } } } },
  };
  const opts = gateOpts({ activeModules: ["地点簿"], chat: [ai(), user("嗯嗯嗯嗯嗯嗯")] });
  const main = projectMain(data, opts).modules.地点簿.keys;
  assert.deepEqual(main, ["地点十", "地点六"]);
  // 副模型视图:runner 传本轮 R = 底座轮次 + 1
  const view = MODULE_HOOKS.地点簿.selectForView({ rows: data.地点簿, sysRows: data.$meta.rows.地点簿, R: 11, plotText: "", currentPlace: "别处占位" });
  assert.deepEqual([...view.full].sort(), [...main].sort());
  assert.deepEqual(view.others, ["地点五"]);
  // 底座没有轮次:按"最近"那一档不出行
  const noRound = { ...data, $meta: { ...data.$meta, round: undefined } };
  assert.equal(projectMain(noRound, opts).modules.地点簿, undefined);
});

test("簿册选行出错:该模块整段不注入,以 status_exception(kind module_select)上报", () => {
  const data = v7Data();
  data.地点簿.地点甲 = { get 重要度() { throw new Error("占位异常"); }, 类型: "居所" };
  const reports = [];
  const out = resolveMainMacroText(data, undefined, gateOpts({ report: (...a) => reports.push(a) }));
  assert.ok(!out.includes("地点簿:"));
  assert.ok(out.includes("势力簿:"));
  const r = reports.find((x) => x[0] === "status_exception");
  assert.ok(r, "上报 status_exception");
  assert.equal(r[1], "聊天占位|module_select|地点簿");
  assert.equal(r[3], "exception");
  assert.equal(r[5].kind, "module_select");
  assert.equal(r[5].module, "地点簿");
  assert.ok(!reports.some((x) => x[0] === "status_project"), "不用清单之外的模块名");
  assert.deepEqual(projectMain(data, gateOpts()).failed, ["地点簿"]);
});

test("注入预算:超出只上报 status_inject_budget,不截断", () => {
  const data = v7Data();
  data.地点簿.地点甲.描述 = "字".repeat(INJECT_BUDGET.地点簿 + 10);
  const reports = [];
  const out = resolveMainMacroText(data, undefined, gateOpts({ report: (...a) => reports.push(a) }));
  assert.ok(out.includes("字".repeat(INJECT_BUDGET.地点簿 + 10)));
  const b = reports.find((r) => r[0] === "status_inject_budget");
  assert.ok(b);
  assert.equal(b[1], "聊天占位|地点簿");
  assert.equal(b[5].module, "地点簿");
  // aux 不计预算
  const r2 = [];
  resolveMainMacroText(data, undefined, gateOpts({ audience: "aux", report: (...a) => r2.push(a) }));
  assert.equal(r2.length, 0);
});

// ---------------------------------------------------------------- GC 视图与剥离

test("projectGcView:剔除近期目标、未启用模块与旧字段,渲染时效戳", () => {
  const data = v7Data();
  data.世界.事件追踪 = "旧字段占位";
  data.世界.社会事件 = "事件占位";
  data.$meta.ts = { "世界.社会事件": { t: T1, r: 1 } };
  const gc = projectGcView(data, { activeModules: ["地点簿"] });
  assert.equal(gc.近期目标, undefined);
  assert.equal(gc.势力簿, undefined);
  assert.deepEqual(gc.地点簿, data.地点簿);
  assert.equal(gc.世界.事件追踪, undefined);
  assert.equal(gc.世界.社会事件, `事件占位[${T1}]`);
  assert.equal(gc.$meta, undefined);
  // 结果框手改后以同一投影为旧值,近期目标不在视图里,写回时不会被当成删除
  assert.ok(data.近期目标.行甲);
  // 注册表里的启用清单作为缺省
  const gc2 = projectGcView(data, { registry: { activeModules: ["势力簿"] } });
  assert.ok(gc2.势力簿);
  assert.equal(gc2.地点簿, undefined);
});

test("stripModuleRoots 与 stripAuxOnlyRoots:不改入参,keep 保留指定模块", () => {
  const view = { 世界: {}, 近期目标: {}, 地点簿: {}, 势力簿: {} };
  assert.deepEqual(Object.keys(stripModuleRoots(view)), ["世界"]);
  assert.deepEqual(Object.keys(stripModuleRoots(view, ["地点簿"])), ["世界", "地点簿"]);
  assert.deepEqual(Object.keys(stripModuleRoots(view, new Set(["势力簿"]))), ["世界", "势力簿"]);
  assert.deepEqual(Object.keys(view), ["世界", "近期目标", "地点簿", "势力簿"]);
  const plain = { 世界: {} };
  assert.equal(stripModuleRoots(plain), plain);
  assert.deepEqual(Object.keys(stripAuxOnlyRoots(view)), ["世界", "地点簿", "势力簿"]);
  assert.equal(stripAuxOnlyRoots(plain), plain);
  assert.equal(stripAuxOnlyRoots(null), null);
});

test("面板预览与主模型同一口径:projectMain 的 modules 与宏输出一致", () => {
  const p = projectMain(v7Data(), gateOpts());
  assert.deepEqual(Object.keys(p.modules), ["近期目标", "地点簿", "势力簿"].filter((m) => p.modules[m]));
  assert.deepEqual(p.modules.近期目标.keys, ["行甲"]);
  assert.deepEqual(p.gate.released.map((x) => x.key), ["行甲"]);
  assert.equal(p.gate.reasons.行乙, "未命中");
  assert.equal(p.coreView.近期目标, undefined);
  assert.deepEqual(p.failed, []);
});
