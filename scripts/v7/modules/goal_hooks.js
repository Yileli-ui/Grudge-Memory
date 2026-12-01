// 近期目标的模块钩子(设计 D6 零、D6 一)。只做参数转接,计数、清理、准入与格式都在
// recent_goals.js 里,保证引擎、主模型闸门与面板用的是同一份实现(核验遗留 2)。
// 本模块不设锁、不设待核对、不出现在【系统计算】里(规格八 简化5,规格一(六)1)。
import {
  GOAL_ROOT,
  GOAL_CONST,
  validateGoalOps,
  goalLifecycle,
  formatGoalsForMain,
} from "../../recent_goals.js";

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function rowsOf(working) {
  return isObj(working) && isObj(working[GOAL_ROOT]) ? working[GOAL_ROOT] : {};
}

// 面板手建、YAML 编辑、一键恢复出来的行:未命中 0、上条命中为真、诞生轮与命中轮为本楼 round(规格一(二)5)
function rowSysDefault(R, src = "你") {
  return { born: R, hit_round: R, miss: 0, last_hit: true, src: src === "模型" || src === "指令" ? src : "你" };
}

// 近期目标的准入全在 validateBatch 里整批完成,这里恒放行
function admitNew() {
  return { ok: true, code: null };
}

function validateBatch(rops, ctx) {
  return validateGoalOps(rops, ctx);
}

// = goalLifecycle 的 count 段;count 段不读 params,notes 恒为空
function derive(a = {}) {
  const res = goalLifecycle({
    rows: rowsOf(a.working),
    sysRows: a.sysRows,
    inputs: a.inputs,
    R: a.R,
    newKeys: a.newKeys,
    newSrc: a.newSrc,
    superseded: [],
    phase: "count",
    userWill: a.userWill,
  });
  return { sysRows: res.sysRows, notes: [] };
}

// = goalLifecycle 的 prune 段;返回的行写回 working.近期目标,行全部被删时删掉整个根
function prune(a = {}) {
  const res = goalLifecycle({
    rows: rowsOf(a.working),
    sysRows: a.sysRows,
    inputs: [],
    R: a.R,
    newKeys: a.newKeys,
    newSrc: new Map(),
    params: a.params,
    superseded: a.superseded ?? [],
    phase: "prune",
    userWill: a.userWill,
  });
  let working = a.working;
  if (isObj(a.working) && Object.hasOwn(a.working, GOAL_ROOT)) {
    working = { ...a.working };
    if (Object.keys(res.rows).length) working[GOAL_ROOT] = res.rows;
    else delete working[GOAL_ROOT];
  }
  return {
    working,
    sysRows: res.sysRows,
    evicted: res.evicted,
    rejectedNew: res.rejectedNew,
    notes: [],
  };
}

// 副模型视图只出本轮放行的行,由视图按 released 过滤;钩子本身返回全部行
function selectForView({ rows } = {}) {
  return { full: new Set(Object.keys(isObj(rows) ? rows : {})), others: [], matchedKey: null };
}

// 主模型:status_project 先跑闸门(gateRecentGoals),这里只按放行顺序取行键
function selectForMain({ rows, gate } = {}) {
  const r = isObj(rows) ? rows : {};
  const released = Array.isArray(gate?.released) ? gate.released : [];
  const keys = released
    .map((x) => (typeof x === "string" ? x : x?.key))
    .filter((k) => k != null && Object.hasOwn(r, k))
    .slice(0, GOAL_CONST.INJECT_CAP);
  return { keys, extra: { reasons: gate?.reasons ?? {} } };
}

function formatForMain(selection, rows) {
  const r = isObj(rows) ? rows : {};
  const keys = Array.isArray(selection?.keys) ? selection.keys : [];
  return formatGoalsForMain(
    keys.filter((k) => Object.hasOwn(r, k)).map((k) => ({ key: k, 目标: r[k]?.目标, 进展: r[k]?.进展 })),
  );
}

function calcLines() {
  return [];
}

export const GOAL_HOOKS = Object.freeze({
  admitNew,
  validateBatch,
  derive,
  prune,
  selectForView,
  selectForMain,
  formatForMain,
  calcLines,
  rowSysDefault,
});
