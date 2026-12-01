// v7 模块钩子与概览单测(设计 D10 一 14,D6 零、六、七、八)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_modules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

import { MODULE_HOOKS, HOOK_METHODS, MODULE_MAIN_ORDER, getModuleHooks, buildHookCore, resolveLeader } from "../scripts/v7/modules/index.js";
import { goalLifecycle } from "../scripts/recent_goals.js";
import { matchCurrent, normalizePlace, charactersAt } from "../scripts/v7/modules/place_book.js";
import {
  buildBrief,
  floorFingerprintOf,
  firstAiFingerprint,
  isBriefValid,
  briefValidAt,
  trustedUidAt,
  collectRoundBriefs,
  buildRoundBriefsBlock,
  ROUND_BRIEFS_HEAD,
  BRIEF_CONST,
} from "../scripts/v7/modules/brief.js";

const SPEC_PATH = process.env.GRUDGE_SPEC_FILE || "";
const F = MODULE_HOOKS.势力簿;
const P = MODULE_HOOKS.地点簿;
const G = MODULE_HOOKS.近期目标;

// ---------------------------------------------------------------- 接口

test("三个模块都实现 D6 零 的全部钩子方法", () => {
  assert.deepEqual(Object.keys(MODULE_HOOKS).sort(), ["势力簿", "地点簿", "近期目标"].sort());
  for (const [name, hooks] of Object.entries(MODULE_HOOKS)) {
    for (const m of HOOK_METHODS) assert.equal(typeof hooks[m], "function", `${name}.${m}`);
    assert.ok(Object.isFrozen(hooks));
  }
  assert.deepEqual(MODULE_MAIN_ORDER, ["地点簿", "势力簿", "近期目标"]);
  assert.equal(getModuleHooks("近期目标"), G);
  assert.equal(getModuleHooks("占位"), null);
});

test("不需要的方法返回空结果", () => {
  assert.deepEqual(F.validateBatch([1, 2]), { accepted: [1, 2], dropped: [], superseded: [] });
  assert.deepEqual(P.validateBatch(null), { accepted: [], dropped: [], superseded: [] });
  assert.deepEqual(G.admitNew({ key: "行甲", source: "模型", ctx: {} }), { ok: true, code: null });
  assert.deepEqual(G.calcLines({}), []);
  const sel = G.selectForView({ rows: { 行甲: {}, 行乙: {} } });
  assert.deepEqual([...sel.full], ["行甲", "行乙"]);
});

// ---------------------------------------------------------------- 近期目标钩子 = goalLifecycle 转接

test("goal_hooks.derive 与按 D6 零 转接后直接调用 goalLifecycle count 段逐字相同", () => {
  const working = { 近期目标: { 行甲: { 目标: "占位", 锚词: ["甲乙丙"] }, 行新: { 目标: "占位", 锚词: ["丁戊己"] } } };
  const a = {
    working,
    baseData: {},
    sysRows: { 行甲: { born: 1, hit_round: 1, miss: 1, last_hit: false, src: "模型" } },
    R: 4,
    retiredThisRound: [],
    touchedKeys: ["行新"],
    newKeys: ["行新"],
    newSrc: new Map([["行新", "你"]]),
    inputs: ["嗯嗯甲乙丙嗯嗯", "嗯嗯甲乙丙嗯嗯"],
    userWill: new Set(),
    core: {},
  };
  const viaHook = G.derive(a);
  const direct = goalLifecycle({
    rows: a.working.近期目标, sysRows: a.sysRows, inputs: a.inputs, R: a.R,
    newKeys: a.newKeys, newSrc: a.newSrc, superseded: [], phase: "count", userWill: a.userWill,
  });
  assert.deepEqual(viaHook.sysRows, direct.sysRows);
  assert.deepEqual(viaHook.notes, []);
});

test("goal_hooks.prune 与直接调用 goalLifecycle prune 段逐字相同,行写回 working", () => {
  const working = { 世界: { 当前地点: "占位" }, 近期目标: { 行甲: { 目标: "占位" }, 行乙: { 目标: "占位" } } };
  const a = {
    working,
    sysRows: { 行甲: { born: 1, hit_round: 1, miss: 3, last_hit: false }, 行乙: { born: 1, hit_round: 1, miss: 0, last_hit: true } },
    R: 5,
    params: { idle_inputs: 3, active_cap: 5 },
    locks: {},
    newKeys: [],
    touchedKeys: [],
    superseded: ["行乙"],
    userWill: new Set(),
    core: {},
  };
  const viaHook = G.prune(a);
  const direct = goalLifecycle({
    rows: working.近期目标, sysRows: a.sysRows, inputs: [], R: a.R, newKeys: a.newKeys, newSrc: new Map(),
    params: a.params, superseded: a.superseded, phase: "prune", userWill: a.userWill,
  });
  assert.deepEqual(viaHook.sysRows, direct.sysRows);
  assert.deepEqual(viaHook.evicted, direct.evicted);
  assert.deepEqual(viaHook.rejectedNew, direct.rejectedNew);
  assert.equal(viaHook.working.近期目标, undefined, "行全部删掉时删整根");
  assert.deepEqual(viaHook.working.世界, working.世界);
  assert.ok(working.近期目标.行甲, "不改入参");
});

test("goal_hooks.rowSysDefault:面板手建的行取缺省", () => {
  assert.deepEqual(G.rowSysDefault(7), { born: 7, hit_round: 7, miss: 0, last_hit: true, src: "你" });
  assert.deepEqual(G.rowSysDefault(7, "预设").src, "你");
  assert.deepEqual(G.rowSysDefault(7, "指令").src, "指令");
});

// ---------------------------------------------------------------- 势力簿

const charView = (extra = {}) => ({
  世界: { 力量动态: "占位动态提及势力丙", 当前地点: "占位地点" },
  女性角色: {
    人甲: { 在场追踪: { 状态: "在场" }, 别称: ["称甲"] },
    人乙: { 在场追踪: { 状态: "已死亡" }, 别称: ["称乙", "共称"] },
    人丙: { 在场追踪: { 状态: "离场" }, 别称: ["共称"] },
  },
  男性角色: { 人丁: { 在场追踪: { 状态: "永久退场" } } },
  ...extra,
});

test("势力簿 admitNew:名称出处、行键长度、你与预设直接放行", () => {
  const ctx = { plotText: "剧情里有势力甲", inputsText: "输入里有势力乙", coreText: "核心里有势力丙" };
  for (const k of ["势力甲", "势力乙", "势力丙"]) {
    assert.deepEqual(F.admitNew({ key: k, source: "模型", ctx }), { ok: true, code: null }, k);
  }
  assert.deepEqual(F.admitNew({ key: "势力丁", source: "模型", ctx }), { ok: false, code: "名称无出处" });
  assert.deepEqual(F.admitNew({ key: "势力丁", source: "GC", ctx }).code, "名称无出处");
  assert.deepEqual(F.admitNew({ key: "势力丁", source: "指令", ctx }).code, "名称无出处");
  assert.deepEqual(F.admitNew({ key: "势力丁", source: "你", ctx }), { ok: true, code: null });
  assert.deepEqual(F.admitNew({ key: "势力丁", source: "预设", ctx }), { ok: true, code: null });
  assert.equal(F.admitNew({ key: "势".repeat(31), source: "模型", ctx: { plotText: "势".repeat(40) } }).code, "行键过长");
  // 全半角差异不算改字
  assert.equal(F.admitNew({ key: "势力Ａ", source: "模型", ctx: { plotText: "势力A" } }).ok, true);
});

test("势力簿 derive:覆灭记 ended,复兴清 ended;待核对的置位与清除", () => {
  const base = { 势力簿: { 行甲: { 状态: "存续" }, 行乙: { 状态: "覆灭" }, 行丙: { 状态: "覆灭" }, 行丁: { 领袖: "人乙" }, 行戊: { 领袖: "人甲" } } };
  const working = {
    ...charView(),
    势力簿: {
      行甲: { 状态: "覆灭" },
      行乙: { 状态: "存续" },
      行丙: { 状态: "覆灭" },
      行丁: { 领袖: "人乙" },
      行戊: { 领袖: "人甲" },
      行己: { 领袖: "称乙" },
      行庚: { 领袖: "共称" },
    },
  };
  const sysRows = {
    行甲: { born: 1, touched: 1, ended: null, check: false },
    行乙: { born: 1, touched: 1, ended: 3, check: false },
    行丙: { born: 1, touched: 1, ended: 2, check: false },
    行丁: { born: 1, touched: 1, ended: null, check: false },
    行戊: { born: 1, touched: 1, ended: null, check: true },
  };
  const r = F.derive({
    working, baseData: base, sysRows, R: 6, retiredThisRound: ["人乙"], touchedKeys: [], newKeys: [], core: working,
  });
  assert.equal(r.sysRows.行甲.ended, 6);
  assert.equal(r.sysRows.行乙.ended, null);
  assert.equal(r.sysRows.行丙.ended, 2, "一直覆灭保留原终结轮");
  assert.equal(r.sysRows.行丁.check, true, "领袖本轮刚退场");
  assert.equal(r.sysRows.行戊.check, false, "领袖已不是退场角色");
  assert.equal(r.sysRows.行己.check, true, "唯一别称解析到本轮退场的角色");
  assert.equal(r.sysRows.行庚.check, false, "多人共用的别称不解析");
  assert.deepEqual([r.sysRows.行己.born, r.sysRows.行己.touched], [6, 6], "缺系统字段的行按缺省补齐");

  // 本轮被触及的行清除待核对(领袖不是本轮刚退场)
  const r2 = F.derive({
    working, baseData: base, sysRows: { ...sysRows, 行丁: { born: 1, touched: 1, ended: null, check: true } },
    R: 7, retiredThisRound: [], touchedKeys: ["行丁"], newKeys: [], core: working,
  });
  assert.equal(r2.sysRows.行丁.check, false);
  assert.equal(r2.sysRows.行丁.touched, 7);
  // 待核对仍成立的行跨轮保留
  const r3 = F.derive({
    working, baseData: base, sysRows: r.sysRows, R: 7, retiredThisRound: [], touchedKeys: [], newKeys: [], core: working,
  });
  assert.equal(r3.sysRows.行丁.check, true);

  // 按 D6 六 4 的先后:同一批里领袖刚退场、该行又被触及或是本轮新建,视为已核对,不置位
  const r4 = F.derive({
    working, baseData: base, sysRows, R: 6, retiredThisRound: ["人乙"], touchedKeys: ["行丁"], newKeys: ["行己"], core: working,
  });
  assert.equal(r4.sysRows.行丁.check, false);
  assert.equal(r4.sysRows.行己.check, false);
  assert.deepEqual([r4.sysRows.行己.born, r4.sysRows.行己.touched], [6, 6]);
});

test("势力簿 derive:退场与领袖按本批写后的 working 判,引擎传来的 core 是底座视图也不影响;退场登记接受普通对象", () => {
  const baseView = { 女性角色: { 人甲: { 在场追踪: { 状态: "在场" }, 别称: ["称甲"] } }, 势力簿: { 行甲: { 领袖: "称甲", 状态: "存续" } } };
  const working = { 女性角色: { 人甲: { 在场追踪: { 状态: "已死亡" }, 别称: ["称甲"] } }, 势力簿: { 行甲: { 领袖: "称甲", 状态: "存续" } } };
  const sysRows = { 行甲: { born: 1, touched: 1, ended: null, check: false } };
  const common = { working, baseData: baseView, sysRows, R: 5, touchedKeys: [], newKeys: [] };
  const forms = [
    ["人甲"], ["女性角色.人甲"], new Map([["女性角色.人甲", "已死亡"]]), { 人甲: "已死亡" }, [{ name: "人甲" }],
    new Set(["人甲"]), new Set(["女性角色.人甲"]), new Set([{ name: "人甲" }]),
  ];
  for (const retiredThisRound of forms) {
    const label = retiredThisRound instanceof Set ? `Set${JSON.stringify([...retiredThisRound])}` : JSON.stringify(retiredThisRound);
    for (const core of [undefined, baseView, working, buildHookCore(baseView)]) {
      const r = F.derive({ ...common, retiredThisRound, core });
      assert.equal(r.sysRows.行甲.check, true, `${label} / core ${core === baseView ? "底座" : "其他"}`);
    }
  }
  // working 里没有角色区时才退回 core
  const bare = F.derive({ ...common, working: { 势力簿: working.势力簿 }, retiredThisRound: ["人甲"], core: working });
  assert.equal(bare.sysRows.行甲.check, true);
});

test("势力簿与地点簿:参数为 null、空串、非数字时取缺省(软上限 8、上限 20),与注册表同口径", () => {
  const many = {};
  const sys = {};
  for (let i = 0; i < 12; i++) {
    many[`势${String(i).padStart(2, "0")}`] = { 状态: "存续" };
    sys[`势${String(i).padStart(2, "0")}`] = { born: i, touched: i };
  }
  for (const params of [{}, { softCap: null }, { soft_cap: null }, { soft_cap: "" }, { softCap: "占位" }, { softCap: "", soft_cap: null }]) {
    const r = F.prune({ working: { 势力簿: many }, sysRows: sys, R: 20, params, locks: {}, newKeys: [], touchedKeys: [], userWill: new Set(), core: {} });
    assert.equal(Object.keys(r.working.势力簿).length, 8, JSON.stringify(params));
  }
  assert.equal(Object.keys(F.prune({ working: { 势力簿: many }, sysRows: sys, R: 20, params: { softCap: "", soft_cap: 5 }, core: {} }).working.势力簿).length, 5);
  assert.equal(F.calcLines({ rows: many, params: { soft_cap: null } })[0].text, "势力簿 0/8");
  const pl = {};
  const ps = {};
  for (let i = 0; i < 30; i++) {
    pl[`地${String(i).padStart(2, "0")}`] = { 重要度: "普通" };
    ps[`地${String(i).padStart(2, "0")}`] = { born: i, touched: i };
  }
  for (const params of [{}, { cap: null }, { cap: "" }, { cap: "占位" }]) {
    const r = P.prune({ working: { 地点簿: pl }, sysRows: ps, R: 40, params, locks: {}, newKeys: [], touchedKeys: [], userWill: new Set(), core: {} });
    assert.equal(Object.keys(r.working.地点簿).length, 20, JSON.stringify(params));
  }
  assert.equal(Object.keys(P.prune({ working: { 地点簿: pl }, sysRows: ps, R: 40, params: { cap: "0" } }).working.地点簿).length, 8, "数字文字照常钳制");
  assert.equal(P.calcLines({ rows: pl, params: { cap: "" } })[0].text, "地点簿 0/20");
});

test("势力簿与地点簿:下划线键与非对象条目不算行,派生、淘汰、计数都不碰,存储原样保留", () => {
  const fRows = { _说明: "占位", 行杂: "占位", 行甲: { 状态: "存续" }, 行乙: { 状态: "存续" }, 行丙: { 状态: "存续" }, 行丁: { 状态: "存续" }, 行戊: { 状态: "存续" } };
  const fSys = { 行甲: { born: 1, touched: 1 }, 行乙: { born: 1, touched: 2 }, 行丙: { born: 1, touched: 3 }, 行丁: { born: 1, touched: 4 }, 行戊: { born: 1, touched: 5 } };
  const d = F.derive({ working: { 势力簿: fRows }, baseData: {}, sysRows: fSys, R: 6, touchedKeys: [], newKeys: [], retiredThisRound: [] });
  assert.deepEqual(Object.keys(d.sysRows), ["行甲", "行乙", "行丙", "行丁", "行戊"]);
  const fp = F.prune({ working: { 势力簿: fRows }, sysRows: fSys, R: 6, params: { soft_cap: 4 }, core: {} });
  assert.deepEqual(fp.evicted.map((e) => e.key), ["行甲"]);
  assert.deepEqual(Object.keys(fp.working.势力簿), ["_说明", "行杂", "行乙", "行丙", "行丁", "行戊"]);
  assert.deepEqual(F.calcLines({ rows: fRows, params: { soft_cap: 8 } })[0].text, "势力簿 3/8");
  assert.deepEqual(F.selectForMain({ rows: fRows, sysRows: fSys, core: {} }).keys.includes("行杂"), false);

  const pRows = { _说明: "占位" };
  const pSys = {};
  for (let i = 0; i < 9; i++) {
    pRows[`地${i}`] = { 重要度: "普通" };
    pSys[`地${i}`] = { born: i, touched: i };
  }
  const pd = P.derive({ working: { 地点簿: pRows }, baseData: {}, sysRows: pSys, R: 10, touchedKeys: [], newKeys: [] });
  assert.equal(Object.keys(pd.sysRows).includes("_说明"), false);
  const pp = P.prune({ working: { 地点簿: pRows }, sysRows: pSys, R: 10, params: { cap: 8 } });
  assert.deepEqual(pp.evicted.map((e) => e.key), ["地0"]);
  assert.equal(pp.working.地点簿._说明, "占位");
  assert.equal(Object.keys(pp.working.地点簿).length, 9);
  // 行全删光但留有下划线键时,根保留
  const only = F.prune({ working: { 势力簿: { _说明: "占位" } }, sysRows: {}, R: 1, params: {}, core: {} });
  assert.deepEqual(only.working.势力簿, { _说明: "占位" });
  assert.deepEqual(P.selectForView({ rows: pRows, sysRows: pSys, R: 10 }).others.includes("_说明"), false);
});

test("地点簿 prune:核心超额的丢弃记录用路径键、来源取被撤销那次写入的来源", () => {
  const baseRows = { 核一: { 重要度: "核心" }, 核二: { 重要度: "核心" }, 核三: { 重要度: "核心" }, 核四: { 重要度: "核心" }, 核五: { 重要度: "核心" }, "升.甲": { 重要度: "重要" }, 升乙: { 重要度: "普通" } };
  const rows = { ...baseRows, "升.甲": { 重要度: "核心" }, 升乙: { 重要度: "核心" } };
  const common = { working: { 世界: {}, 地点簿: rows }, baseData: { 地点簿: baseRows }, sysRows: {}, R: 3, params: { cap: 40 }, locks: {}, newKeys: [], touchedKeys: [], userWill: new Set() };
  const r = P.prune({
    ...common,
    promoteOrder: [{ key: "升.甲", source: "指令", line: 0, raw: "" }, { key: "升乙", source: "模型", line: 7, raw: "占位行" }],
  });
  assert.deepEqual(r.dropped.map((d) => [d.path, d.source, d.line, d.raw]), [
    ["地点簿.升乙.重要度", "模型", 7, "占位行"],
    ["地点簿.「升.甲」.重要度", "指令", 0, ""],
  ]);
  assert.deepEqual(r.notes.map((n) => n.what), ["地点簿.升乙.重要度", "地点簿.「升.甲」.重要度"]);
  assert.equal(r.working.地点簿["升.甲"].重要度, "重要");
  // promoteOrder 只给行键:来源取入参 source,缺省为 模型
  assert.deepEqual(P.prune({ ...common, promoteOrder: ["升.甲", "升乙"], source: "指令" }).dropped.map((d) => d.source), ["指令", "指令"]);
  assert.deepEqual(P.prune({ ...common, promoteOrder: ["升.甲", "升乙"] }).dropped.map((d) => d.source), ["模型", "模型"]);
});

function factionRows(n, prefix = "行") {
  const rows = {};
  const sys = {};
  for (let i = 1; i <= n; i++) {
    const k = `${prefix}${String(i).padStart(2, "0")}`;
    rows[k] = { 状态: "存续" };
    sys[k] = { born: i, touched: i, ended: null, check: false };
  }
  return { rows, sys };
}

test("势力簿 prune:超硬顶拒收本轮最晚新建", () => {
  const { rows, sys } = factionRows(10);
  const r = F.prune({
    working: { ...charView(), 势力簿: rows }, sysRows: sys, R: 11, params: { softCap: 4 }, locks: {},
    newKeys: ["行09", "行10"], touchedKeys: [], userWill: new Set(), core: charView(),
  });
  assert.deepEqual(r.rejectedNew, ["行10", "行09"]);
  // 硬顶 8 之后再按软上限淘汰,新建行本轮跳过
  assert.equal(Object.keys(r.working.势力簿).length, 4);
  assert.deepEqual(r.evicted.map((e) => e.key), ["行01", "行02", "行03", "行04"]);
  assert.ok(r.evicted.every((e) => e.reason === "超上限"));
});

test("势力簿 prune:先淘汰覆灭(终结轮早先),再淘汰存续(触及轮早先),各类行跳过", () => {
  const rows = {
    行存旧: { 状态: "存续" },
    行存新: { 状态: "存续" },
    行灭晚: { 状态: "覆灭" },
    行灭早: { 状态: "覆灭" },
    行锁: { 状态: "存续" },
    行钉: { 状态: "存续" },
    行你: { 状态: "存续" },
    行触: { 状态: "存续" },
    行领: { 状态: "存续", 领袖: "人甲" },
    势力丙: { 状态: "存续" },
  };
  const sys = {
    行存旧: { born: 1, touched: 1 },
    行存新: { born: 1, touched: 5 },
    行灭晚: { born: 1, touched: 1, ended: 6 },
    行灭早: { born: 1, touched: 1, ended: 3 },
    行锁: { born: 1, touched: 0 },
    行钉: { born: 1, touched: 0, pin: true },
    行你: { born: 1, touched: 0 },
    行触: { born: 1, touched: 0 },
    行领: { born: 1, touched: 0 },
    势力丙: { born: 1, touched: 0 },
  };
  const view = charView();
  const r = F.prune({
    working: { ...view, 势力簿: rows }, sysRows: sys, R: 9, params: { soft_cap: 4 },
    locks: { "势力簿.行锁.描述": { scope: "field" } }, newKeys: [], touchedKeys: ["行触"],
    userWill: new Set(["势力簿.行你.描述"]), core: view,
  });
  assert.deepEqual(r.evicted.map((e) => e.key), ["行灭早", "行灭晚", "行存旧", "行存新"]);
  assert.equal(r.notes.length, 1, "剩下的全被跳过时允许暂时超出软上限");
  assert.equal(r.notes[0].reason, "势力簿暂时超出软上限");
  assert.equal(Object.keys(r.working.势力簿).length, 6);
});

test("势力簿 selectForMain:输入提及 → 领袖在场 → 力量动态提及 → 触及轮近;覆灭只收名字", () => {
  const rows = {
    行一: { 状态: "存续" },
    行二: { 状态: "存续", 领袖: "人甲" },
    势力丙: { 状态: "存续" },
    行四: { 状态: "存续", 领袖: "称甲" },
    行五: { 状态: "存续" },
    行六: { 状态: "存续" },
    行七: { 状态: "存续" },
    行八: { 状态: "覆灭" },
    行输: { 状态: "存续" },
  };
  const sys = { 行一: { born: 1, touched: 2 }, 行五: { born: 1, touched: 8 }, 行六: { born: 2, touched: 8 }, 行七: { born: 1, touched: 1 }, 行输: { born: 1, touched: 0 } };
  const sel = F.selectForMain({ rows, sysRows: sys, core: charView(), roundInputsText: "占位行输占位" });
  assert.deepEqual(sel.keys, ["行输", "行二", "行四", "势力丙", "行六", "行五"]);
  assert.deepEqual(sel.ended, ["行八"]);
});

test("势力簿 formatForMain:空字段连分隔符省略,退场标记只在渲染时派生,覆灭行一行名字", () => {
  const view = charView();
  const rows = {
    行甲: { 描述: "占位描述", 领袖: "人乙", 据点: "占位据点" },
    行乙: { 领袖: "人丁" },
    行丙: { 描述: "占位描述" },
    行丁: {},
    行灭一: { 状态: "覆灭", 描述: "占位" },
    行灭二: { 状态: "覆灭" },
  };
  const lines = F.formatForMain({ keys: ["行甲", "行乙", "行丙", "行丁"], ended: ["行灭一", "行灭二"] }, rows, view);
  assert.deepEqual(lines, [
    "  行甲: 占位描述 · 领袖 人乙〔已死亡〕 · 据点 占位据点",
    "  行乙: 领袖 人丁〔永久退场〕",
    "  行丙: 占位描述",
    "  行丁:",
    "  〔已覆灭〕: 行灭一、行灭二",
  ]);
  assert.equal(rows.行甲.领袖, "人乙", "不写入存储");
});

test("势力簿 calcLines 与 selectForView", () => {
  const { rows, sys } = factionRows(3);
  sys.行02.check = true;
  assert.deepEqual(F.calcLines({ rows, sysRows: sys, params: { soft_cap: 8 } }), [
    { label: "簿册剩余容量", text: "势力簿 5/8" },
    { label: "势力簿待核对", text: "行02" },
  ]);
  const big = factionRows(18);
  const v = F.selectForView({ rows: big.rows, sysRows: big.sys });
  assert.equal(v.full.size, 16);
  assert.deepEqual(v.others.sort(), ["行01", "行02"]);
  // 待核对的行即使触及轮最旧也留在视图里
  big.sys.行01.check = true;
  const v2 = F.selectForView({ rows: big.rows, sysRows: big.sys });
  assert.equal(v2.full.size, 16);
  assert.ok(v2.full.has("行01"));
  assert.deepEqual(v2.others.sort(), ["行02", "行03"]);
});

test("buildHookCore 与 resolveLeader:精确键或唯一别称", () => {
  const core = buildHookCore(charView());
  assert.equal(resolveLeader(core, "人甲"), "人甲");
  assert.equal(resolveLeader(core, "称甲"), "人甲");
  assert.equal(resolveLeader(core, "共称"), null);
  assert.equal(resolveLeader(core, ""), null);
  assert.ok(core.present.has("人甲"));
  assert.equal(core.retired.get("人丁"), "永久退场");
});

// ---------------------------------------------------------------- 地点簿

test("normalizePlace 与 matchCurrent:包含取最长、唯一被包含、长度门槛", () => {
  assert.equal(normalizePlace(" 甲 乙，Ａb "), "甲乙ab");
  assert.equal(matchCurrent("区甲楼乙室丙", ["楼乙", "楼乙室丙", "区甲"]), "楼乙室丙");
  // 同长按字典序
  assert.equal(matchCurrent("甲乙丙丁", ["丙丁", "甲乙"]), "丙丁" < "甲乙" ? "丙丁" : "甲乙");
  // 当前地点被唯一一条行键包含
  assert.equal(matchCurrent("楼乙", ["区甲楼乙室", "区丙"]), "区甲楼乙室");
  assert.equal(matchCurrent("楼乙", ["区甲楼乙室", "区丙楼乙"]), null);
  // 行键至少 2 字,纯拉丁至少 3 字
  assert.equal(matchCurrent("甲乙丙", ["甲"]), null);
  assert.equal(matchCurrent("ab cd", ["ab"]), null);
  assert.equal(matchCurrent("abc d", ["abc"]), "abc");
  assert.equal(matchCurrent("", ["甲乙"]), null);
});

test("地点簿 admitNew:本轮剧情、输入、写后当前地点、写后位置与活动都算出处", () => {
  const ctx = { plotText: "剧情地点甲", inputsText: "输入地点乙", currentPlaceAfter: "地点丙", activitiesAfter: ["在地点丁"] };
  for (const k of ["地点甲", "地点乙", "地点丙", "地点丁"]) assert.equal(P.admitNew({ key: k, source: "模型", ctx }).ok, true, k);
  assert.equal(P.admitNew({ key: "地点戊", source: "模型", ctx }).code, "名称无出处");
  assert.equal(P.admitNew({ key: "地点戊", source: "你", ctx }).ok, true);
  assert.equal(P.admitNew({ key: "地".repeat(17), source: "模型", ctx: { plotText: "地".repeat(20) } }).code, "行键过长");
});

test("地点簿 derive:匹配到的行记到访轮,匹配结果与底座不同时到访次数才加一", () => {
  const rows = { 地点甲: {}, 地点乙: {} };
  const baseSame = { 世界: { 当前地点: "地点甲" }, 地点簿: rows };
  const baseOther = { 世界: { 当前地点: "地点乙" }, 地点簿: rows };
  const working = { 世界: { 当前地点: "地点甲的一角" }, 地点簿: rows };
  const sys = { 地点甲: { born: 1, touched: 1, visit_round: 2, visits: 1 }, 地点乙: { born: 1, touched: 1, visit_round: 3, visits: 2 } };
  const same = P.derive({ working, baseData: baseSame, sysRows: sys, R: 5, touchedKeys: [], newKeys: [] });
  assert.deepEqual(same.sysRows.地点甲, { born: 1, touched: 1, visit_round: 5, visits: 1 });
  const moved = P.derive({ working, baseData: baseOther, sysRows: sys, R: 5, touchedKeys: [], newKeys: [] });
  assert.deepEqual(moved.sysRows.地点甲, { born: 1, touched: 1, visit_round: 5, visits: 2 });
  assert.deepEqual(moved.sysRows.地点乙, sys.地点乙);
  // 同一底座重提取结果不变
  assert.deepEqual(P.derive({ working, baseData: baseOther, sysRows: sys, R: 5, touchedKeys: [], newKeys: [] }), moved);
  // 新建与触及
  const n = P.derive({ working: { 世界: {}, 地点簿: { 地点丙: {} } }, baseData: {}, sysRows: {}, R: 4, touchedKeys: [], newKeys: ["地点丙"] });
  assert.deepEqual(n.sysRows.地点丙, { born: 4, touched: 4, visit_round: null, visits: 0 });
});

test("地点簿 prune:核心超额按行号倒序撤销本轮升级(你的升级不撤,新行回普通)", () => {
  const baseRows = { 核一: { 重要度: "核心" }, 核二: { 重要度: "核心" }, 核三: { 重要度: "核心" }, 核四: { 重要度: "核心" }, 升甲: { 重要度: "重要" }, 升你: { 重要度: "普通" } };
  const rows = { ...baseRows, 升甲: { 重要度: "核心" }, 升你: { 重要度: "核心" }, 新乙: { 重要度: "核心" } };
  const r = P.prune({
    working: { 世界: { 当前地点: "占位" }, 地点簿: rows }, baseData: { 地点簿: baseRows }, sysRows: {}, R: 3,
    params: { cap: 40 }, locks: {}, newKeys: ["新乙"], touchedKeys: [], userWill: new Set(["地点簿.升你.重要度"]),
    promoteOrder: ["升甲", "新乙"],
  });
  assert.equal(r.working.地点簿.新乙.重要度, "普通");
  assert.equal(r.working.地点簿.升甲.重要度, "重要");
  assert.equal(r.working.地点簿.升你.重要度, "核心");
  assert.deepEqual(r.dropped.map((d) => d.code), ["核心超额", "核心超额"]);
  assert.ok(r.notes.every((n) => n.reason === "核心超额"));
  assert.ok(r.dropped.every((d) => d.policy === true && d.counted === false));
  assert.equal(baseRows.升甲.重要度, "重要", "不改入参");
  assert.equal(rows.新乙.重要度, "核心", "不改入参");
});

test("地点簿 prune:没给底座时只回退本轮新建的核心行,不把已有核心行降级", () => {
  const rows = {
    核一: { 重要度: "核心" }, 核二: { 重要度: "核心" }, 核三: { 重要度: "核心" },
    核四: { 重要度: "核心" }, 核五: { 重要度: "核心" }, 新甲: { 重要度: "核心" },
  };
  const r = P.prune({
    working: { 世界: {}, 地点簿: rows }, sysRows: {}, R: 3, params: { cap: 40 }, locks: {},
    newKeys: ["新甲"], touchedKeys: [], userWill: new Set(),
  });
  assert.equal(r.working.地点簿.新甲.重要度, "普通");
  for (const k of ["核一", "核二", "核三", "核四", "核五"]) assert.equal(r.working.地点簿[k].重要度, "核心", k);
  // 已有行超额而无从判断是谁刚升的:什么都不退
  const r2 = P.prune({
    working: { 世界: {}, 地点簿: { ...rows, 新甲: { 重要度: "普通" }, 核六: { 重要度: "核心" } } }, sysRows: {}, R: 3,
    params: { cap: 40 }, locks: {}, newKeys: [], touchedKeys: [], userWill: new Set(),
  });
  assert.equal(r2.dropped.length, 0);
  assert.equal(r2.working.地点簿.核六.重要度, "核心");
});

test("地点簿 prune:上限淘汰顺序(普通先于重要,max(触及,到访) 小的先删,再比诞生、行键)与各类跳过", () => {
  const rows = {};
  const sys = {};
  const add = (k, imp, touched, visit, born, extra = {}) => {
    rows[k] = { 重要度: imp };
    sys[k] = { born, touched, visit_round: visit, visits: 0, ...extra };
  };
  add("普旧", "普通", 1, null, 1);
  add("普到", "普通", 1, 9, 1);
  add("普乙", "普通", 2, null, 2);
  add("普甲", "普通", 2, null, 2);
  add("重旧", "重要", 0, null, 0);
  add("核心行", "核心", 0, null, 0);
  add("锁行", "普通", 0, null, 0);
  add("钉行", "普通", 0, null, 0, { pin: true });
  add("你行", "普通", 0, null, 0);
  add("此处行", "普通", 0, null, 0);
  add("新行", "普通", 0, null, 0);
  const r = P.prune({
    working: { 世界: { 当前地点: "在此处行里" }, 地点簿: rows }, sysRows: sys, R: 10, params: { cap: 8 },
    locks: { "地点簿.锁行": { scope: "row" } }, newKeys: ["新行"], touchedKeys: [], userWill: new Set(["地点簿.你行.描述"]),
  });
  // 普甲、普乙 同轮同诞生,按行键字典序
  assert.deepEqual(r.evicted.map((e) => e.key), ["普旧", ...["普甲", "普乙"].sort()]);
  assert.equal(Object.keys(r.working.地点簿).length, 8);
});

test("地点簿 prune:找不到可淘汰的行时拒收本轮最晚新建的那一行", () => {
  const rows = {};
  for (let i = 0; i < 8; i++) rows[`核${i}`] = { 重要度: i < 5 ? "核心" : "普通" };
  rows.新甲 = { 重要度: "普通" };
  rows.新乙 = { 重要度: "普通" };
  const r = P.prune({
    working: { 世界: {}, 地点簿: rows }, sysRows: {}, R: 2, params: { cap: 8 }, locks: { 地点簿: { scope: "module" } },
    newKeys: ["新甲", "新乙"], touchedKeys: [], userWill: new Set(),
  });
  assert.deepEqual(r.rejectedNew, ["新乙", "新甲"]);
  assert.deepEqual(r.evicted, []);
});

test("地点簿 selectForView:匹配中、核心、剧情提及、最近 5 轮触及或到访全量显示,其余只列名字", () => {
  const rows = { 地点甲: {}, 地点乙: { 重要度: "核心" }, 地点丙: {}, 地点丁: {}, 地点戊: {} };
  const sysRows = { 地点丁: { touched: 6, visit_round: null }, 地点戊: { touched: 1, visit_round: 2 } };
  const sel = P.selectForView({ rows, sysRows, R: 10, plotText: "剧情提到地点丙", currentPlace: "地点甲门口" });
  assert.deepEqual([...sel.full], ["地点甲", "地点乙", "地点丙", "地点丁"]);
  assert.deepEqual(sel.others, ["地点戊"]);
  assert.equal(sel.matchedKey, "地点甲");
});

test("地点簿 selectForMain:此刻匹配 → 输入提及 → 核心 → 最近触及或到访,取前 6", () => {
  const rows = { 地一: {}, 地二: { 重要度: "核心" }, 地三: {}, 地四: {}, 地五: {}, 地六: {}, 地七: {}, 地八: {} };
  const sysRows = { 地四: { touched: 9, born: 1 }, 地五: { visit_round: 10, born: 1 }, 地六: { touched: 8, born: 1 }, 地七: { touched: 7, born: 1 }, 地八: { touched: 1, born: 1 } };
  const sel = P.selectForMain({ rows, sysRows, core: { 世界: { 当前地点: "在地三" } }, roundInputsText: "去地一", R: 10 });
  assert.deepEqual(sel.keys, ["地三", "地一", "地二", "地五", "地四", "地六"]);
  assert.equal(sel.matchedKey, "地三");
});

test("地点簿 formatForMain:〔此处〕只加在匹配行,空字段连分隔符省略", () => {
  const rows = {
    地甲: { 类型: "居所", 所属: "占位区", 描述: "占位描述" },
    地乙: { 描述: "占位描述" },
    地丙: {},
  };
  assert.deepEqual(P.formatForMain({ keys: ["地甲", "地乙", "地丙"], matchedKey: "地甲" }, rows), [
    "  地甲: 〔此处〕居所 · 占位区 · 占位描述",
    "  地乙: 占位描述",
    "  地丙:",
  ]);
});

test("地点簿 calcLines 与面板派生的此处角色", () => {
  assert.deepEqual(P.calcLines({ rows: { 甲地: {}, 乙地: {} }, params: { cap: 20 }, matchedKey: "甲地", others: ["乙地"] }), [
    { label: "簿册剩余容量", text: "地点簿 18/20" },
    { label: "当前地点对应", text: "甲地" },
    { label: "地点簿其余条目", text: "乙地" },
  ]);
  const view = { 女性角色: { 人甲: { 位置与活动: "在甲地休息" }, 人乙: { 位置与活动: "占位" } }, 男性角色: { 人丙: { 位置与活动: "甲 地" } } };
  assert.deepEqual(charactersAt("甲地", view), ["人甲", "人丙"]);
});

// ---------------------------------------------------------------- 概览

const UID1 = "f00000000000a";
const UID2 = "f00000000000b";
const aiFloor = ({ uid, brief, time, sendDate = "sd", hidden = false, seedUid } = {}) => {
  const slot = {};
  if (uid !== undefined) slot.grudge_data = { 世界: { 时间: time ?? "时刻" }, $meta: uid ? { floor_uid: uid } : {} };
  if (brief) slot.grudge_brief = brief;
  if (seedUid) slot.grudge_seed = { v: 2, floor_uid: seedUid };
  return { is_user: false, is_system: hidden, mes: "占位", swipe_id: 0, send_date: sendDate, variables: [slot] };
};
const userFloor = () => ({ is_user: true, mes: "占位", variables: [{}] });

test("buildBrief:超过 40 字截断并标记,结构齐全", () => {
  const long = "字".repeat(45);
  const b = buildBrief({ text: long, R: 3, fromFp: "sd:占位", toFp: UID1, range: [1, 4], src: "模型", at: "时刻" });
  assert.equal([...b.text].length, BRIEF_CONST.MAX_CHARS);
  assert.equal(b.truncated, true);
  assert.deepEqual(
    { ...b, text: "" },
    { v: 1, text: "", round: 3, from: "sd:占位", to: UID1, range: [1, 4], src: "模型", truncated: true, at: "时刻" },
  );
  const s = buildBrief({ text: " 占位\n概览 ", truncated: false, R: 1, toFp: UID1, src: "占位", at: "时刻" });
  assert.equal(s.text, "占位 概览");
  assert.equal(s.truncated, false);
  assert.equal(s.src, "模型");
  assert.equal(buildBrief({ text: "占位", truncated: true, toFp: UID1 }).truncated, true);
});

test("楼指纹:可信 floor_uid,没有时 sd: + send_date;克隆来的 uid 不可信", () => {
  const chat = [aiFloor({ uid: UID1, sendDate: "sd0" }), userFloor(), aiFloor({ uid: UID1, sendDate: "sd2" }), aiFloor({ uid: null, sendDate: "sd3" }), aiFloor({ sendDate: "sd4" })];
  assert.equal(floorFingerprintOf(chat, 0), UID1);
  assert.equal(floorFingerprintOf(chat, 2), "sd:sd2", "uid 在前面出现过即为克隆");
  assert.equal(floorFingerprintOf(chat, 3), "sd:sd3");
  assert.equal(floorFingerprintOf(chat, 4), "sd:sd4");
  assert.equal(trustedUidAt(chat, 2, 0), null);
  // 种子里的 uid 同样算出现过
  const seeded = [aiFloor({ seedUid: UID2 }), aiFloor({ uid: UID2 })];
  assert.equal(trustedUidAt(seeded, 1, 0), null);
  // (底座, 目标] 内第一个 AI 楼
  assert.equal(firstAiFingerprint(chat, 0, 4), "sd:sd2");
  // 注入的 classify 优先
  const cls = () => ({ kind: "own", uid: UID2, trustedV7: true });
  assert.equal(floorFingerprintOf(chat, 3, 0, { classify: cls }), UID2);
});

test("isBriefValid:只有 to 等于该格可信 floor_uid 才有效,克隆来的概览无效", () => {
  const brief = { v: 1, text: "占位", to: UID1 };
  assert.equal(isBriefValid(brief, { kind: "own", uid: UID1, trustedV7: true }), true);
  assert.equal(isBriefValid(brief, { kind: "clone", uid: UID1, trustedV7: false }), false);
  assert.equal(isBriefValid(brief, { kind: "own", uid: null, legacy: true, trustedV7: false }), false);
  assert.equal(isBriefValid(brief, { kind: "own", uid: UID2, trustedV7: true }), false);
  assert.equal(isBriefValid({ ...brief, text: " " }, { kind: "own", uid: UID1, trustedV7: true }), false);
  assert.equal(isBriefValid(null, { kind: "own", uid: UID1, trustedV7: true }), false);
  // 整份变量被克隆进下一楼:下一楼的概览随 uid 一起失效
  const chat = [aiFloor({ uid: UID1, brief }), aiFloor({ uid: UID1, brief })];
  assert.equal(briefValidAt(chat, 0, 0), true);
  assert.equal(briefValidAt(chat, 1, 0), false);
});

test("collectRoundBriefs:只收有效概览,跳过用户楼,含隐藏 AI 楼,超出保留最近 40 条", () => {
  const b = (uid, text) => ({ v: 1, text, to: uid });
  const chat = [
    aiFloor({ uid: "f000000000001", brief: b("f000000000001", "概览一"), time: "时刻一" }),
    userFloor(),
    aiFloor({ uid: "f000000000001", brief: b("f000000000001", "克隆概览") }),
    aiFloor({ uid: "f000000000003", brief: b("f000000000003", "概览三"), time: "时刻三", hidden: true }),
    aiFloor({ uid: "f000000000004", brief: b("f0000000000ff", "错位概览") }),
    aiFloor({ uid: "f000000000005", brief: b("f000000000005", "概览五"), time: "" }),
  ];
  assert.deepEqual(collectRoundBriefs(chat, 0, 5), [
    { idx: 0, time: "时刻一", text: "概览一" },
    { idx: 3, time: "时刻三", text: "概览三" },
    { idx: 5, time: "", text: "概览五" },
  ]);
  assert.deepEqual(collectRoundBriefs(chat, 1, 3).map((x) => x.idx), [3]);

  const many = [];
  for (let i = 0; i < 45; i++) {
    const uid = "f" + i.toString(16).padStart(12, "0");
    many.push(aiFloor({ uid, brief: b(uid, `概览${i}`) }));
  }
  const got = collectRoundBriefs(many, 0, 44);
  assert.equal(got.length, 40);
  assert.equal(got[0].idx, 5);
  assert.equal(got[39].idx, 44);
  assert.equal(collectRoundBriefs(many, 0, 44, { max: 3 }).length, 3);
});

test("buildRoundBriefsBlock:区块文字与规格四5 原文一致,有时间时带时间", () => {
  if (existsSync(SPEC_PATH)) {
    const spec = readFileSync(SPEC_PATH, "utf8");
    const m = /块首一句："([^"]+)"/.exec(spec);
    assert.ok(m, "规格文件里找到块首一句");
    assert.equal(ROUND_BRIEFS_HEAD, m[1]);
  }
  const text = buildRoundBriefsBlock([
    { idx: 1, time: "时刻一", text: "概览一" },
    { idx: 2, time: "", text: "概览二" },
    { idx: 3, time: "时刻三", text: "" },
  ]);
  assert.equal(text, ["<round_briefs>", ROUND_BRIEFS_HEAD, "时刻一 概览一", "概览二", "</round_briefs>"].join("\n"));
  assert.equal(buildRoundBriefsBlock([]), "");
});
