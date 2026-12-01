// 势力簿模块钩子(规格 v1.1 第二部分,设计 D6 六)。
// 只记各势力相对稳定的档案;格局与关系归 世界.力量动态。纯函数,不碰 window、DOM、SillyTavern。
// 另提供钩子共用的核心视图读数 buildHookCore:角色状态、别称索引、当前地点、力量动态。
import { encodePathKey } from "../paths.js";
import { clampParam, PARAM_RANGES } from "../registry.js";

export const FACTION = "势力簿";
export const FACTION_CONST = Object.freeze({
  SOFT_CAP_DEFAULT: 8,
  SOFT_CAP_MIN: 4,
  SOFT_CAP_MAX: 15,
  KEY_REJECT: 30,
  MAIN_CAP: 6,
  VIEW_CAP: 16,
});

const RETIRED = new Set(["已死亡", "永久退场"]);
const STATES = new Set(["存续", "覆灭"]);
// 名称出处只查这三种写入者;你、预设 等用户侧来源直接放行(D6 零)
const CHECKED_SOURCES = new Set(["模型", "指令", "GC"]);
const CHAR_GROUPS = ["女性角色", "男性角色"];

// ---------------------------------------------------------------- 小工具

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function toSet(v) {
  if (v instanceof Set) return v;
  if (Array.isArray(v)) return new Set(v);
  if (v instanceof Map) return new Set(v.keys());
  if (isObj(v)) return new Set(Object.keys(v));
  return new Set();
}
function keyList(coll) {
  if (!coll) return [];
  if (coll instanceof Map || coll instanceof Set) return [...coll.keys()];
  if (Array.isArray(coll)) return coll;
  if (typeof coll === "object") return Object.keys(coll);
  return [];
}
function cpLen(s) {
  return [...String(s ?? "")].length;
}
function num(v, dflt) {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}
// 软上限钳制与注册表同一口径:null、空串、非数字取缺省 8,而不是钳到下限;两个别名取第一个给了值的
function softCapOf(params) {
  for (const v of [params?.softCap, params?.soft_cap]) {
    if (v == null || (typeof v === "string" && v.trim() === "")) continue;
    return clampParam(v, PARAM_RANGES.势力簿.soft_cap);
  }
  return PARAM_RANGES.势力簿.soft_cap.dflt;
}
function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function str(v) {
  return v == null ? "" : String(v).trim();
}
function oneLine(v) {
  return v == null ? "" : String(v).replace(/\s*[\r\n]+\s*/g, " ").trim();
}
function nfkcNoWs(s) {
  return String(s ?? "").normalize("NFKC").replace(/\s+/g, "");
}
function textOf(v) {
  if (Array.isArray(v)) return v.map((x) => String(x ?? "")).join("\n");
  return v == null ? "" : String(v);
}
// "逐字出现":原文直接包含;全半角与空白差异不算改字(比设计的"逐字"略宽,NFKC 之后字形相同、
// 只差空白的写法仍视为照抄,地点簿同一口径)
export function containsVerbatim(text, key) {
  const k = str(key);
  if (!k) return false;
  const t = textOf(text);
  return t.includes(k) || nfkcNoWs(t).includes(nfkcNoWs(k));
}

// 锁与 userWill 都以路径键(encodePathKey)记录:该行键本身或其后代键(英文句点或 # 接续)出现即算
function hitsRow(coll, module, key, includeRoot) {
  const keys = keyList(coll);
  if (!keys.length) return false;
  const rk = encodePathKey([module, String(key)]);
  return keys.some(
    (k) =>
      typeof k === "string" &&
      ((includeRoot && k === module) || k === rk || k.startsWith(rk + ".") || k.startsWith(rk + "#")),
  );
}
// 覆盖层触及的行
function inUserWill(userWill, module, key) {
  return hitsRow(userWill, module, key, false);
}
// 锁定行:模块根锁、行锁,或该行任一字段被锁(淘汰整行会连带删掉被锁的字段)
function rowLocked(locks, module, key) {
  return hitsRow(locks, module, key, true);
}

// 模块根下真正的行:行键不以下划线开头、值为对象(与 status_project 的 moduleRowsOf 同一口径)。
// 下划线键与非对象条目存储保留,派生、淘汰、计数都不碰(D1 五 3)
function realRows(src) {
  const out = {};
  if (!isObj(src)) return out;
  for (const [k, v] of Object.entries(src)) if (!k.startsWith("_") && isObj(v)) out[k] = v;
  return out;
}

function moduleRows(data) {
  return realRows(isObj(data) ? data[FACTION] : null);
}

// 淘汰后的模块根:按原顺序保留下划线键、非对象条目与未被删的行;什么都不剩时返回 null
function rebuildRoot(original, rows) {
  const out = {};
  for (const [k, v] of Object.entries(isObj(original) ? original : {})) {
    if (!k.startsWith("_") && isObj(v)) {
      if (Object.hasOwn(rows, k)) out[k] = rows[k];
    } else {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

function hasCharGroups(data) {
  return isObj(data) && CHAR_GROUPS.some((g) => isObj(data[g]));
}

// 退场状态、领袖解析、在场名单、力量动态一律取本批写入之后的 working:引擎传来的 core 若是按
// 底座建的,本轮刚退场的领袖在里面还是在场,待核对会被立即清掉。working 里没有角色区时才用 core
function batchCore(a) {
  return hasCharGroups(a.working) ? buildHookCore(a.working) : asCore(a.core ?? a.working);
}

// ---------------------------------------------------------------- 核心视图读数

// core 是核心视图(本批写后)的只读引用;钩子只读 世界.当前地点、世界.力量动态、各角色的状态与别称。
// 引擎与 status_project 都可以直接传核心视图,钩子内部经 asCore 统一成这里的形态。
export function buildHookCore(view) {
  const v = isObj(view) ? view : {};
  const world = isObj(v.世界) ? v.世界 : {};
  const stateOf = new Map();
  const aliasIndex = new Map();
  for (const g of CHAR_GROUPS) {
    const group = isObj(v[g]) ? v[g] : {};
    for (const [name, ch] of Object.entries(group)) {
      if (!stateOf.has(name)) stateOf.set(name, str(isObj(ch) ? ch?.在场追踪?.状态 : ""));
      const aliases = isObj(ch) && Array.isArray(ch.别称) ? ch.别称 : [];
      for (const a of aliases) {
        const s = str(a);
        if (!s) continue;
        if (!aliasIndex.has(s)) aliasIndex.set(s, new Set());
        aliasIndex.get(s).add(name);
      }
    }
  }
  const present = new Set();
  const retired = new Map();
  for (const [name, st] of stateOf) {
    if (st === "在场") present.add(name);
    if (RETIRED.has(st)) retired.set(name, st);
  }
  return Object.freeze({
    __hookCore: true,
    currentPlace: str(world.当前地点),
    powerText: textOf(world.力量动态),
    stateOf,
    aliasIndex,
    present,
    retired,
  });
}

export function asCore(core) {
  return core && core.__hookCore ? core : buildHookCore(core);
}

// 领袖解析:精确等于某角色键,或唯一别称(多人共用的别称不算)
export function resolveLeader(core, text) {
  const c = asCore(core);
  const t = str(text);
  if (!t) return null;
  if (c.stateOf.has(t)) return t;
  const owners = c.aliasIndex.get(t);
  return owners && owners.size === 1 ? [...owners][0] : null;
}

function leaderMark(core, text) {
  const name = resolveLeader(core, text);
  const st = name ? asCore(core).retired.get(name) : undefined;
  return st ? `〔${st}〕` : "";
}

// 退场登记可能是姓名、组内路径键或 {name} 对象的数组或 Set,也可能是以它们为键的 Map 或普通对象
function retiredNames(v) {
  const out = new Set();
  // Set 也过得了 isObj,必须先于普通对象认,否则 Object.keys(Set) 为空、整批登记丢失
  const list =
    v instanceof Map ? [...v.keys()] : v instanceof Set || Array.isArray(v) ? [...v] : isObj(v) ? Object.keys(v) : [];
  for (const item of list) {
    if (isObj(item) && item.name) {
      out.add(String(item.name));
      continue;
    }
    if (typeof item !== "string") continue;
    let s = item;
    for (const g of CHAR_GROUPS) {
      if (s.startsWith(g + ".")) s = s.slice(g.length + 1);
    }
    out.add(s.replace(/^「(.*)」$/, "$1"));
  }
  return out;
}

export function factionState(row) {
  const s = str(isObj(row) ? row.状态 : "").normalize("NFKC");
  return STATES.has(s) ? s : "存续";
}

// ---------------------------------------------------------------- 钩子

function rowSysDefault(R, _src) {
  return { born: R, touched: R, ended: null, check: false };
}

function admitNew({ key, source, ctx } = {}) {
  if (!CHECKED_SOURCES.has(source)) return { ok: true, code: null };
  if (cpLen(key) > FACTION_CONST.KEY_REJECT) return { ok: false, code: "行键过长" };
  const c = ctx ?? {};
  const found = [c.plotText, c.inputsText, c.coreText].some((t) => containsVerbatim(t, key));
  return found ? { ok: true, code: null } : { ok: false, code: "名称无出处" };
}

function validateBatch(rops) {
  return { accepted: Array.isArray(rops) ? rops : [], dropped: [], superseded: [] };
}

// 规格二6、8:覆灭与复兴记 ended。待核对按 D6 六 4 的先后:领袖本轮刚退场 → 置位;
// 本轮被触及 → 清除(同一批里已动过这一行,视为副模型已核对);领袖已不是退场角色 → 清除
function derive(a = {}) {
  const R = num(a.R, 0);
  const rows = moduleRows(a.working);
  const base = moduleRows(a.baseData);
  const core = batchCore(a);
  const touched = toSet(a.touchedKeys);
  const fresh = toSet(a.newKeys);
  const retiredNow = retiredNames(a.retiredThisRound);
  const out = {};
  for (const key of Object.keys(rows)) {
    const prev = isObj(a.sysRows?.[key]) ? a.sysRows[key] : null;
    const sys = { ...rowSysDefault(R), ...(prev ?? {}) };
    if (fresh.has(key)) {
      sys.born = R;
      sys.touched = R;
    } else if (touched.has(key)) {
      sys.touched = R;
    }
    const st = factionState(rows[key]);
    const bst = Object.hasOwn(base, key) ? factionState(base[key]) : "存续";
    if (st === "覆灭" && bst !== "覆灭") sys.ended = R;
    else if (st !== "覆灭" && bst === "覆灭") sys.ended = null;
    const leader = resolveLeader(core, rows[key]?.领袖);
    if (leader && retiredNow.has(leader)) sys.check = true;
    if (touched.has(key) || fresh.has(key)) sys.check = false;
    if (sys.check && !(leader && core.retired.has(leader))) sys.check = false;
    out[key] = sys;
  }
  return { sysRows: out, notes: [] };
}

function evictOrder(rows, sys) {
  return (x, y) => {
    const dx = factionState(rows[x]) === "覆灭";
    const dy = factionState(rows[y]) === "覆灭";
    if (dx !== dy) return dx ? -1 : 1;
    const sx = sys[x] ?? {};
    const sy = sys[y] ?? {};
    if (dx) {
      const ex = num(sx.ended, num(sx.born, 0));
      const ey = num(sy.ended, num(sy.born, 0));
      if (ex !== ey) return ex - ey;
    } else {
      const tx = num(sx.touched, num(sx.born, 0));
      const ty = num(sy.touched, num(sy.born, 0));
      if (tx !== ty) return tx - ty;
    }
    return num(sx.born, 0) - num(sy.born, 0) || cmpStr(x, y);
  };
}

// 规格二7:超硬顶(2 × 软上限)拒收本轮最晚新建;超软上限逐个淘汰,先覆灭后存续;
// 找不到可淘汰的行时暂时超出软上限并记注释
function prune(a = {}) {
  const softCap = softCapOf(a.params);
  const hardCap = softCap * 2;
  const rows = moduleRows(a.working);
  const sys = {};
  for (const k of Object.keys(rows)) {
    sys[k] = isObj(a.sysRows?.[k]) ? a.sysRows[k] : rowSysDefault(num(a.R, 0));
  }
  const core = batchCore(a);
  const fresh = toSet(a.newKeys);
  const touched = toSet(a.touchedKeys);
  const evicted = [];
  const rejectedNew = [];
  const notes = [];
  const count = () => Object.keys(rows).length;
  const drop = (k) => {
    delete rows[k];
    delete sys[k];
  };

  const newest = [...fresh].filter((k) => Object.hasOwn(rows, k) && !inUserWill(a.userWill, FACTION, k));
  while (count() > hardCap && newest.length) {
    const k = newest.pop();
    drop(k);
    rejectedNew.push(k);
  }

  const skip = (k) => {
    if (rowLocked(a.locks, FACTION, k)) return true;
    if (sys[k]?.pin) return true;
    if (inUserWill(a.userWill, FACTION, k)) return true;
    if (fresh.has(k) || touched.has(k)) return true;
    const leader = resolveLeader(core, rows[k]?.领袖);
    if (leader && core.present.has(leader)) return true;
    return core.powerText.includes(k);
  };
  while (count() > softCap) {
    const cands = Object.keys(rows).filter((k) => !skip(k)).sort(evictOrder(rows, sys));
    if (!cands.length) {
      notes.push({ what: FACTION, reason: "势力簿暂时超出软上限" });
      break;
    }
    const k = cands[0];
    evicted.push({ key: k, row: rows[k], sys: sys[k], reason: "超上限" });
    drop(k);
  }

  let working = a.working;
  if (isObj(a.working) && Object.hasOwn(a.working, FACTION)) {
    working = { ...a.working };
    const root = rebuildRoot(a.working[FACTION], rows);
    if (root) working[FACTION] = root;
    else delete working[FACTION];
  }
  return { working, sysRows: sys, evicted, rejectedNew, notes };
}

function stableDiff(a, b) {
  // -Infinity - -Infinity 是 NaN,排序比较里当作相等
  const d = a - b;
  return Number.isNaN(d) ? 0 : d;
}

// 副模型视图全量显示,最多 16 行(规格二9)。超出时待核对的行(check 为真)排在最前:【系统计算】的
// "势力簿待核对"要求模型按剧情修正这些行,视图里必须看得到它们当前的领袖与描述;其余按触及轮近、诞生轮近、行键
function selectForView({ rows, sysRows } = {}) {
  const keys = Object.keys(realRows(rows));
  if (keys.length <= FACTION_CONST.VIEW_CAP) return { full: new Set(keys), others: [], matchedKey: null };
  const sorted = [...keys].sort((x, y) => {
    const sx = sysRows?.[x] ?? {};
    const sy = sysRows?.[y] ?? {};
    return (
      stableDiff(sy.check === true ? 1 : 0, sx.check === true ? 1 : 0) ||
      stableDiff(num(sy.touched, -Infinity), num(sx.touched, -Infinity)) ||
      stableDiff(num(sy.born, -Infinity), num(sx.born, -Infinity)) ||
      cmpStr(x, y)
    );
  });
  const full = new Set(sorted.slice(0, FACTION_CONST.VIEW_CAP));
  return { full, others: keys.filter((k) => !full.has(k)), matchedKey: null };
}

// 规格二10:存续行按 本轮输入提及 → 领袖在场 → 力量动态提及 → 触及轮近 取前 6;覆灭行只收名字
function selectForMain({ rows, sysRows, core, roundInputsText } = {}) {
  const r = realRows(rows);
  const c = asCore(core);
  const inputs = textOf(roundInputsText);
  const alive = [];
  const ended = [];
  for (const k of Object.keys(r)) (factionState(r[k]) === "覆灭" ? ended : alive).push(k);
  const tier = (k) => {
    const leaderText = str(r[k]?.领袖);
    if (inputs && (inputs.includes(k) || (leaderText && inputs.includes(leaderText)))) return 0;
    const leader = resolveLeader(c, leaderText);
    if (leader && c.present.has(leader)) return 1;
    if (c.powerText.includes(k)) return 2;
    return 3;
  };
  const tiers = new Map(alive.map((k) => [k, tier(k)]));
  const sys = isObj(sysRows) ? sysRows : {};
  const keys = [...alive]
    .sort((x, y) => {
      const sx = sys[x] ?? {};
      const sy = sys[y] ?? {};
      return (
        tiers.get(x) - tiers.get(y) ||
        stableDiff(num(sy.touched, -Infinity), num(sx.touched, -Infinity)) ||
        stableDiff(num(sy.born, -Infinity), num(sx.born, -Infinity)) ||
        cmpStr(x, y)
      );
    })
    .slice(0, FACTION_CONST.MAIN_CAP);
  return { keys, ended, extra: { ended } };
}

// 规格六7:"  <行键>: <描述> · 领袖 <名字><退场标记> · 据点 <名称>",空字段连同分隔符省略;
// 覆灭行只出一行名字。退场标记只在渲染时派生,不写入存储
function formatForMain(selection, rows, core) {
  const r = realRows(rows);
  const out = [];
  for (const k of Array.isArray(selection?.keys) ? selection.keys : []) {
    if (!Object.hasOwn(r, k)) continue;
    out.push(`  ${k}:${partsLine(projectRow(r[k], core))}`);
  }
  const ended = Array.isArray(selection?.ended) ? selection.ended.filter((k) => Object.hasOwn(r, k)) : [];
  if (ended.length) out.push(`  〔已覆灭〕: ${ended.join("、")}`);
  return out;
}

function partsLine(p) {
  const parts = [];
  if (p.描述) parts.push(p.描述);
  if (p.领袖) parts.push(`领袖 ${p.领袖}`);
  if (p.据点) parts.push(`据点 ${p.据点}`);
  return parts.length ? ` ${parts.join(" · ")}` : "";
}

// 主模型投影:只含 描述、领袖(带派生退场标记)、据点;空字段不出
export function projectFactionRow(row, core) {
  return projectRow(row, core);
}
function projectRow(row, core) {
  const out = {};
  const desc = oneLine(row?.描述);
  const leader = oneLine(row?.领袖);
  const seat = oneLine(row?.据点);
  if (desc) out.描述 = desc;
  if (leader) out.领袖 = leader + leaderMark(core, leader);
  if (seat) out.据点 = seat;
  return out;
}

// 【系统计算】两行:簿册剩余容量(与地点簿同一标签,由视图合并成一行)、势力簿待核对
function calcLines({ rows, sysRows, params } = {}) {
  const keys = Object.keys(realRows(rows));
  const softCap = softCapOf(params);
  const out = [{ label: "簿册剩余容量", text: `${FACTION} ${Math.max(0, softCap - keys.length)}/${softCap}` }];
  const checks = keys.filter((k) => sysRows?.[k]?.check === true);
  if (checks.length) out.push({ label: "势力簿待核对", text: checks.join("、") });
  return out;
}

export const FACTION_HOOKS = Object.freeze({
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
