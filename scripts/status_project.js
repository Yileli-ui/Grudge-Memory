// 状态投影(设计 D6 九、D6 二 3、D0 三 甲 2/13/14):主模型宏、GC 视图、面板预览三种出口。
// 纯函数层:不碰 window、DOM、SillyTavern。依赖浏览器全局的 createRenderContext、objectToYaml、
// lodash.get 与事故上报一律由调用方经 opts 注入;没注入时用本文件里与原实现同口径的后备。
// 时效戳渲染直接用 derive.renderStamps(D0 四:derive.js ← status_project.js),各出口只有这一份渲染规则。
//
// 主模型宏处理顺序(规格一(五)3):
//  (1) 原始底座 → 渲染时效戳(按底座 $meta.ts 与 round)
//  (2) 已死亡 / 永久退场角色折叠
//  (3) 近期目标闸门:只在 audience 为 main 且模块对本卡生效时放行;否则整根删掉。异常 fail-closed
//  (4) 去掉系统根
//  (5) v7 卡隐藏字段表之外的旧字段;模块根从核心视图拿出,按各自规则选行;v6 卡直接删模块根
//  (6) keyPath 取值,或"核心 YAML + 附属簿册"手工拼接(objectToYaml 写不出注释行,A2 5.5)
// 纯 v6 数据(没有 ts、没有模块根)经本文件输出与改造前逐字相同。
import { toStatusView } from "./utils.js";
import { MODULE_ROOTS, META_ROOT } from "./status_roots.js";
import {
  getFieldMeta,
  getModuleDef,
  RETIRED_STATES,
  DEFAULT_STAMP_REGISTRY,
} from "./v7/registry.js";
import { renderStamps } from "./v7/derive.js";
import { GOAL_ROOT, resolveGateInputs, gateRecentGoals } from "./recent_goals.js";
import { MODULE_HOOKS, MODULE_MAIN_ORDER, buildHookCore } from "./v7/modules/index.js";
import { projectPlaceRow } from "./v7/modules/place_book.js";
import { projectFactionRow } from "./v7/modules/faction_book.js";

// 规格六7 原文注释行;至少一个模块渲染出内容时才输出
export const MODULE_BLOCK_COMMENT = "# 以下为附属簿册，与上方核心状态冲突时以核心状态为准";

// 注入预算(字数,D5 十二 2):超出只上报,不截断
export const INJECT_BUDGET = Object.freeze({ 地点簿: 600, 势力簿: 600, 近期目标: 300 });

const BUDGET_WINDOW_MS = 30 * 60 * 1000;
// reportIncidentMerged 的窗口取无穷大即"会话内一次"
const SESSION_ONCE_MS = Infinity;
const CHAR_GROUPS = ["女性角色", "男性角色"];

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function cpLen(s) {
  return [...String(s ?? "")].length;
}
function oneLine(v) {
  return v == null ? "" : String(v).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

// 上报永远不能打断出口
function safeReport(opts, module, key, windowMs, reason, raw, extra) {
  if (typeof opts?.report !== "function") return;
  try {
    opts.report(module, key, windowMs, reason, raw, extra);
  } catch {
    /* 诊断上报不影响主流程 */
  }
}

// ---------------------------------------------------------------- 后备实现

// objectToYaml 在没有 jsyaml 时的同口径后备
function fallbackDump(obj) {
  return JSON.stringify(obj, null, 2);
}

// 原 resolveBaseStatusMacro 在没有 lodash 时的取值写法
function fallbackGet(obj, path) {
  return String(path)
    .split(".")
    .reduce((o, k) => (o || {})[k], obj);
}

// createRenderContext 去掉读酒馆上下文那部分后的等价物:字面 _user、_char 缺失时补空对象
function fallbackRenderContext(data) {
  const ctx = { ...data };
  if (!Object.hasOwn(data, "_user")) ctx._user = {};
  if (!Object.hasOwn(data, "_char")) ctx._char = {};
  return ctx;
}

// ---------------------------------------------------------------- 时效戳

// 时效戳按原格式补回(D4 九 3):derive.renderStamps;opts.renderStamps 只供单测换成替身
function stampFn(opts) {
  return typeof opts?.renderStamps === "function" ? opts.renderStamps : renderStamps;
}

// ---------------------------------------------------------------- 根与字段的剥离

// 主模型视图:已死亡 / 永久退场的角色折叠为 在场追踪.状态 + 基本设定。
// 完整数据仍在快照里,副模型视图与面板不受影响。不改动传入对象。(自 status_logic.js 移入,行为不变)
export function foldRetiredCharacters(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  let out = data;
  for (const group of CHAR_GROUPS) {
    const g = data[group];
    if (!g || typeof g !== "object") continue;
    for (const [name, ch] of Object.entries(g)) {
      const st = ch?.在场追踪?.状态;
      if (!RETIRED_STATES.includes(st)) continue;
      if (out === data) out = { ...data };
      if (out[group] === g) out[group] = { ...g };
      const folded = { 在场追踪: { 状态: st } };
      if (ch.基本设定) folded.基本设定 = ch.基本设定;
      out[group][name] = folded;
    }
  }
  return out;
}

// 去掉模块根(keep 里的保留);不改入参
export function stripModuleRoots(view, keep) {
  if (!isObj(view)) return view;
  const kept = new Set(keep instanceof Set ? keep : Array.isArray(keep) ? keep : []);
  let out = view;
  for (const root of MODULE_ROOTS) {
    if (kept.has(root) || !Object.hasOwn(view, root)) continue;
    if (out === view) out = { ...view };
    delete out[root];
  }
  return out;
}

// 旁路出口(aux 宏、processMacros、getVariableValueByString、{{GRUDGE_STATUS::n}} 渲染副本、
// 思考引擎)一律不经闸门,近期目标整根剥掉(规格一(五)2、(六)5-8);不改入参
export function stripAuxOnlyRoots(view) {
  if (!isObj(view) || !Object.hasOwn(view, GOAL_ROOT)) return view;
  const out = { ...view };
  delete out[GOAL_ROOT];
  return out;
}

// 任意层级下划线开头的键不输出(D1 五 3);数组逐项处理
function stripUnderscoreDeep(v) {
  if (Array.isArray(v)) return v.map(stripUnderscoreDeep);
  if (!isObj(v)) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k.startsWith("_")) continue;
    out[k] = stripUnderscoreDeep(x);
  }
  return out;
}

function filterFields(root, obj, registry) {
  const out = {};
  for (const [f, v] of Object.entries(obj)) {
    if (f.startsWith("_")) continue;
    const meta = getFieldMeta(root, null, f, null, registry);
    if (!meta) continue;
    // 不注入主模型的字段(别称,10/6)
    if (meta.inject === "none") continue;
    if (meta.type === "obj" && isObj(meta.sub) && isObj(v)) {
      const sub = {};
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith("_") || !Object.hasOwn(meta.sub, sk)) continue;
        sub[sk] = stripUnderscoreDeep(sv);
      }
      out[f] = sub;
    } else {
      out[f] = stripUnderscoreDeep(v);
    }
  }
  return out;
}

// v7 投影:字段表之外的旧字段(不含 tolerated)与下划线键不输出,存储保留(D1 五 1)。
// _char 兼容槽与字段表之外的根沿用现状原样输出
export function hideOldFields(view, registry = null) {
  if (!isObj(view)) return view;
  const out = {};
  for (const [root, val] of Object.entries(view)) {
    const def = root === "_char" ? null : getModuleDef(root, registry);
    if (!def || !isObj(val)) {
      out[root] = val;
      continue;
    }
    if (def.kind === "singleton") {
      out[root] = filterFields(root, val, registry);
    } else if (def.kind === "entity_dict") {
      const group = {};
      for (const [name, ent] of Object.entries(val)) {
        if (name.startsWith("_")) continue;
        group[name] = isObj(ent) ? filterFields(root, ent, registry) : ent;
      }
      out[root] = group;
    } else {
      out[root] = val;
    }
  }
  return out;
}

// 模块行:只收对象行,下划线行键不收
function moduleRowsOf(view, mod) {
  const src = isObj(view) ? view[mod] : null;
  const rows = {};
  if (!isObj(src)) return rows;
  for (const [k, row] of Object.entries(src)) {
    if (k.startsWith("_") || !isObj(row)) continue;
    rows[k] = row;
  }
  return rows;
}

function sysRowsOf(meta, mod) {
  const r = isObj(meta?.rows) ? meta.rows[mod] : null;
  return isObj(r) ? r : {};
}

function pipelineIsV7(opts) {
  return opts?.pipeline === "v7";
}

function activeSet(opts) {
  if (!pipelineIsV7(opts)) return new Set();
  const list = Array.isArray(opts?.activeModules) ? opts.activeModules : [];
  return new Set(list.filter((m) => MODULE_ROOTS.includes(m)));
}

// ---------------------------------------------------------------- 主模型投影

// 近期目标闸门之后的投影数据:{<行键>: {目标, 进展}};进展为空时不出该键
function goalData(keys, rows) {
  const out = {};
  for (const k of keys) {
    const g = oneLine(rows[k]?.目标);
    const p = oneLine(rows[k]?.进展);
    const row = {};
    if (g) row.目标 = g;
    if (p) row.进展 = p;
    out[k] = row;
  }
  return out;
}

// 主模型与面板预览共用的投影。返回:
//  coreView:核心视图(已渲染时效戳、已折叠退场角色、已去掉全部模块根;v7 卡另隐藏旧字段);
//  modules:{<模块名>: {keys, lines, data, selection}},只含至少一行可注入的模块;
//  gate:近期目标闸门结果 {released, reasons} 或 null;failed:闸门或选行出错而被整段丢弃的模块。
// opts:
//  audience "main" | "aux"(缺省 aux:近期目标一律剥掉);pipeline "v6" | "v7";
//  activeModules getActiveModules() 的结果(v6 卡为空);registry 有效注册表(可空);
//  chat、chatId、baseIdx、gateCtx 闸门取数(chat 直接读,不拷贝);
//  renderStamps 缺省为 derive.renderStamps(只在单测里换替身);
//  report(module, key, windowMs, reason, raw, extra) 即 reportIncidentMerged。
export function projectMain(rawBase, opts = {}) {
  const raw = isObj(rawBase) ? rawBase : {};
  const meta = isObj(raw[META_ROOT]) ? raw[META_ROOT] : null;
  const isV7 = pipelineIsV7(opts);
  const active = activeSet(opts);
  const audience = opts.audience === "main" ? "main" : "aux";
  const registry = opts.registry ?? null;

  // (1) 时效戳按原格式补回;(4) 系统根在这里一并去掉(闸门只读 $meta.rows,已单独取出)
  const rendered = stampFn(opts)(toStatusView(raw), meta?.ts, meta?.round, registry ?? DEFAULT_STAMP_REGISTRY);
  // (2) 折叠退场角色
  const folded = foldRetiredCharacters(rendered);

  const modules = {};
  const failed = [];
  let gate = null;
  // 本轮轮次 = 底座轮次 + 1,与副模型视图(runner 传本轮 R)同一口径:"最近 5 轮"两边覆盖同样的轮次。
  // 底座没有轮次时为 NaN,按"最近"判的那一档不出任何行
  const baseRound = typeof meta?.round === "number" && Number.isFinite(meta.round) ? meta.round : NaN;
  const R = baseRound + 1;

  const wantGoals = audience === "main" && active.has(GOAL_ROOT) && isObj(rendered[GOAL_ROOT]);
  const wantBooks = active.has("地点簿") || active.has("势力簿");
  let inputs = [];
  let lastCounted = false;
  let gateInputsOk = true;
  if (wantGoals || wantBooks) {
    try {
      const gi = resolveGateInputs(opts.chat, opts.gateCtx ?? null, opts.baseIdx);
      inputs = gi.inputs;
      lastCounted = gi.lastCounted;
    } catch (e) {
      gateInputsOk = false;
      inputs = [];
      lastCounted = false;
      if (wantGoals) failGoals(e);
    }
  }

  // (3) 近期目标:只在 main 且模块生效时经闸门放行;任何异常整根不注入(fail-closed)
  function failGoals(e) {
    failed.push(GOAL_ROOT);
    delete modules[GOAL_ROOT];
    gate = null;
    safeReport(opts, "goal_gate", `${opts.chatId ?? ""}|exception`, SESSION_ONCE_MS, "exception",
      String(e?.message ?? e).slice(0, 500), { audience, pipeline: isV7 ? "v7" : "v6" });
  }
  if (wantGoals && gateInputsOk) {
    try {
      const rows = moduleRowsOf(rendered, GOAL_ROOT);
      const sysRows = sysRowsOf(meta, GOAL_ROOT);
      gate = gateRecentGoals(rows, sysRows, inputs, { lastCounted });
      const hooks = MODULE_HOOKS[GOAL_ROOT];
      const selection = hooks.selectForMain({ rows, sysRows, gate, R });
      const lines = hooks.formatForMain(selection, rows);
      if (lines.length) {
        modules[GOAL_ROOT] = { keys: selection.keys, lines, data: goalData(selection.keys, rows), selection };
      }
    } catch (e) {
      failGoals(e);
    }
  }

  // (5) 地点簿、势力簿:领袖与别称按未折叠的视图解析(折叠会拿掉退场角色的别称)
  if (wantBooks) {
    const hookCore = buildHookCore(rendered);
    const roundInputsText = inputs.join("\n");
    for (const mod of ["地点簿", "势力簿"]) {
      if (!active.has(mod) || !isObj(rendered[mod])) continue;
      try {
        const rows = moduleRowsOf(rendered, mod);
        const sysRows = sysRowsOf(meta, mod);
        const hooks = MODULE_HOOKS[mod];
        const selection = hooks.selectForMain({ rows, sysRows, core: hookCore, roundInputsText, R, gate: null });
        const lines = hooks.formatForMain(selection, rows, hookCore);
        if (!lines.length) continue;
        const data = {};
        for (const k of selection.keys ?? []) {
          if (!Object.hasOwn(rows, k)) continue;
          data[k] = mod === "地点簿" ? projectPlaceRow(rows[k]) : projectFactionRow(rows[k], hookCore);
        }
        modules[mod] = { keys: selection.keys ?? [], lines, data, selection };
      } catch (e) {
        // 事故模块用 D11 四 清单里的 status_exception(kind 区分),该模块整段不注入
        failed.push(mod);
        safeReport(opts, "status_exception", `${opts.chatId ?? ""}|module_select|${mod}`, SESSION_ONCE_MS, "exception",
          String(e?.message ?? e).slice(0, 500), { kind: "module_select", module: mod, pipeline: isV7 ? "v7" : "v6" });
      }
    }
  }

  // 核心视图:全部模块根拿出;v7 卡隐藏旧字段
  let coreView = stripModuleRoots(folded);
  if (isV7) coreView = hideOldFields(coreView, registry);
  return { coreView, modules, gate, failed };
}

// 附属簿册:按 地点簿 → 势力簿 → 近期目标 的固定顺序;块名顶格、行缩进两格;
// 没有可注入行的模块不出现;全部为空时返回空串(近期目标全不放行时零痕迹)
export function formatModuleBlocks(modules, { withComment = true } = {}) {
  const parts = [];
  for (const mod of MODULE_MAIN_ORDER) {
    const m = isObj(modules) ? modules[mod] : null;
    const lines = Array.isArray(m) ? m : Array.isArray(m?.lines) ? m.lines : [];
    if (!lines.length) continue;
    parts.push(`${mod}:`, ...lines);
  }
  if (!parts.length) return "";
  if (withComment) parts.unshift(MODULE_BLOCK_COMMENT);
  return parts.join("\n") + "\n";
}

function firstSegment(path) {
  const m = /^([^.[]+)/.exec(path);
  return m ? m[1].trim() : "";
}

function valueText(val, dump) {
  if (val === undefined) return "";
  if (typeof val === "object") return String(dump(val)).trim();
  return String(val);
}

function checkBudget(proj, opts) {
  if (opts.audience !== "main" || typeof opts.report !== "function") return;
  for (const [mod, budget] of Object.entries(INJECT_BUDGET)) {
    const m = proj.modules[mod];
    if (!m) continue;
    const chars = m.lines.reduce((n, l) => n + cpLen(String(l).trim()), 0);
    if (chars <= budget) continue;
    safeReport(opts, "status_inject_budget", `${opts.chatId ?? ""}|${mod}`, BUDGET_WINDOW_MS,
      `附属簿册 ${mod} 超出注入预算`, "", { module: mod, chars, budget, rows: m.lines.length });
  }
}

// {{GRUDGE_BASE_STATUS}} 与 {{GRUDGE_BASE_STATUS::<路径>}} 的取值(D6 九 3、4)。全程同步,不 await。
// opts 同 projectMain,另有 dumpYaml(即 objectToYaml)、createRenderContext、getPath(lodash.get)。
// 首段不是模块名:对核心视图 createRenderContext 后取值,与改造前同口径;
// 恰为模块名:返回该模块的格式化行(不带注释行、不带"模块名:"行首,行不缩进);
// 更深的模块路径:在已闸门、已选行、已投影的数据上取值,取不到一律空串。
// 行键含英文句点时要用 lodash 的方括号写法才能取到(A2 5.6)。
export function resolveMainMacroText(rawBase, keyPath, opts = {}) {
  const dump = typeof opts.dumpYaml === "function" ? opts.dumpYaml : fallbackDump;
  const getPath = typeof opts.getPath === "function" ? opts.getPath : fallbackGet;
  const makeCtx = typeof opts.createRenderContext === "function" ? opts.createRenderContext : fallbackRenderContext;
  const proj = projectMain(rawBase, opts);

  const path = typeof keyPath === "string" ? keyPath.trim() : "";
  if (path) {
    const first = firstSegment(path);
    if (MODULE_ROOTS.includes(first)) {
      const m = proj.modules[first];
      if (!m) return "";
      checkBudget({ modules: { [first]: m } }, opts);
      if (path === first) return m.lines.map((l) => String(l).replace(/^ {2}/, "")).join("\n");
      return valueText(getPath({ [first]: m.data }, path), dump);
    }
    return valueText(getPath(makeCtx(proj.coreView), path), dump);
  }

  checkBudget(proj, opts);
  const hasCore = isObj(proj.coreView) && Object.keys(proj.coreView).length > 0;
  let coreYaml = hasCore ? String(dump(proj.coreView)) : "";
  const blocks = formatModuleBlocks(proj.modules, { withComment: true });
  if (!coreYaml && !blocks) return "{}";
  if (coreYaml && blocks && !coreYaml.endsWith("\n")) coreYaml += "\n";
  return coreYaml + blocks;
}

// ---------------------------------------------------------------- GC 视图

// v7 GC 结果框与 GC 提示词的【当前状态】(D3 八 G3、D6 四 2):渲染时效戳,剔除近期目标、
// 未启用模块的根与旧字段。手改结果框后的差分以同一投影为旧值,写回不会删掉被剔除的部分。
// opts:{activeModules, registry}(renderStamps 同 projectMain)
export function projectGcView(rawData, opts = {}) {
  const raw = isObj(rawData) ? rawData : {};
  const meta = isObj(raw[META_ROOT]) ? raw[META_ROOT] : null;
  const registry = opts.registry ?? null;
  const list = Array.isArray(opts.activeModules)
    ? opts.activeModules
    : Array.isArray(registry?.activeModules)
      ? registry.activeModules
      : [];
  const active = new Set(list);
  const view = stampFn(opts)(toStatusView(raw), meta?.ts, meta?.round, registry ?? DEFAULT_STAMP_REGISTRY);
  const out = {};
  for (const [root, v] of Object.entries(isObj(view) ? view : {})) {
    if (root === GOAL_ROOT) continue;
    if (MODULE_ROOTS.includes(root) && !active.has(root)) continue;
    out[root] = v;
  }
  return hideOldFields(out, registry);
}
