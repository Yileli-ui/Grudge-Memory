// 地点簿模块钩子(规格 v1.1 第三部分,设计 D6 七)。
// "此处"只从 世界.当前地点 派生,模型写不了;匹配不到时什么也不做(不自动建行、不提示未入簿)。
// 纯函数,不碰 window、DOM、SillyTavern。
import { encodePathKey } from "../paths.js";
import { clampParam, PARAM_RANGES } from "../registry.js";

export const PLACE = "地点簿";
export const PLACE_CONST = Object.freeze({
  CAP_DEFAULT: 20,
  CAP_MIN: 8,
  CAP_MAX: 40,
  KEY_REJECT: 16,
  CORE_MAX: 5,
  MAIN_CAP: 6,
  RECENT_ROUNDS: 5,
  MATCH_MIN: 2,
  MATCH_MIN_LATIN: 3,
});

const IMPORTANCE = ["核心", "重要", "普通"];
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
function toArr(v) {
  return v instanceof Set ? [...v] : Array.isArray(v) ? v : [];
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
// 上限钳制与注册表同一口径:null、空串、非数字取缺省 20,而不是钳到下限
function capOf(params) {
  const v = params?.cap;
  if (v == null || (typeof v === "string" && v.trim() === "")) return PARAM_RANGES.地点簿.cap.dflt;
  return clampParam(v, PARAM_RANGES.地点簿.cap);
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
function textOf(v) {
  if (Array.isArray(v)) return v.map((x) => String(x ?? "")).join("\n");
  return v == null ? "" : String(v);
}
function nfkcNoWs(s) {
  return String(s ?? "").normalize("NFKC").replace(/\s+/g, "");
}
function containsVerbatim(text, key) {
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
// 覆盖层触及的行(userWill)
function inUserWill(userWill, module, key) {
  return hitsRow(userWill, module, key, false);
}
// 锁定行:模块根锁、行锁或该行任一字段锁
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
  return realRows(isObj(data) ? data[PLACE] : null);
}

// 淘汰或回退后的模块根:按原顺序保留下划线键、非对象条目与未被删的行;什么都不剩时返回 null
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

export function placeImportance(row) {
  const s = str(isObj(row) ? row.重要度 : "").normalize("NFKC");
  return IMPORTANCE.includes(s) ? s : "普通";
}

// ---------------------------------------------------------------- 匹配

// 规格三4:NFKC,去空白与标点,拉丁字母转小写
export function normalizePlace(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .replace(/[\p{P}\p{Z}\s]/gu, "")
    .toLowerCase();
}

function matchable(nk) {
  const n = cpLen(nk);
  if (/^[\p{Script=Latin}\p{Nd}]+$/u.test(nk)) return n >= PLACE_CONST.MATCH_MIN_LATIN;
  return n >= PLACE_CONST.MATCH_MIN;
}

// 先找被 当前地点 包含的行键取最长的(同长按字典序);找不到再看 当前地点 是否被唯一一条行键包含
export function matchCurrent(currentPlace, rowKeys) {
  const cp = normalizePlace(currentPlace);
  if (!cp) return null;
  const cands = [];
  for (const key of toArr(rowKeys)) {
    const nk = normalizePlace(key);
    if (nk && matchable(nk)) cands.push({ key, nk });
  }
  const inside = cands.filter((c) => cp.includes(c.nk));
  if (inside.length) {
    inside.sort((x, y) => cpLen(y.nk) - cpLen(x.nk) || cmpStr(x.key, y.key));
    return inside[0].key;
  }
  const around = cands.filter((c) => c.nk.includes(cp));
  return around.length === 1 ? around[0].key : null;
}

// 此刻的 当前地点:优先本批写后的 working;没给时取 core(钩子读数形态或核心视图都接受)
function placeOf(working, core) {
  const w = isObj(working) && isObj(working.世界) ? working.世界.当前地点 : undefined;
  if (w != null && String(w).trim() !== "") return w;
  if (!core) return "";
  if (core.__hookCore) return core.currentPlace;
  return core.currentPlace ?? (isObj(core.世界) ? core.世界.当前地点 : "");
}

function lastSeen(s) {
  const t = num(s?.touched, -Infinity);
  const v = num(s?.visit_round, -Infinity);
  return Math.max(t, v);
}
function isRecent(s, R) {
  const seen = lastSeen(s);
  return Number.isFinite(seen) && Number.isFinite(R) && R - seen <= PLACE_CONST.RECENT_ROUNDS;
}

// 面板派生"此处的角色":各角色 位置与活动 归一后包含该行键;只显示,不写入、不注入(规格三9)
export function charactersAt(key, view) {
  const nk = normalizePlace(key);
  const out = [];
  if (!nk || !matchable(nk)) return out;
  const v = isObj(view) ? view : {};
  for (const g of CHAR_GROUPS) {
    for (const [name, ch] of Object.entries(isObj(v[g]) ? v[g] : {})) {
      if (normalizePlace(isObj(ch) ? ch.位置与活动 : "").includes(nk)) out.push(name);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 钩子

function rowSysDefault(R, _src) {
  return { born: R, touched: R, visit_round: null, visits: 0 };
}

function admitNew({ key, source, ctx } = {}) {
  if (!CHECKED_SOURCES.has(source)) return { ok: true, code: null };
  if (cpLen(key) > PLACE_CONST.KEY_REJECT) return { ok: false, code: "行键过长" };
  const c = ctx ?? {};
  const pool = [c.plotText, c.inputsText, c.currentPlaceAfter, ...toArr(c.activitiesAfter)];
  return pool.some((t) => containsVerbatim(t, key))
    ? { ok: true, code: null }
    : { ok: false, code: "名称无出处" };
}

function validateBatch(rops) {
  return { accepted: Array.isArray(rops) ? rops : [], dropped: [], superseded: [] };
}

// 规格三4:匹配到的行 visit_round = R;匹配结果与底座的匹配结果不同时 visits + 1。
// 底座不变时重提取同一楼结果不变(visits 从底座的 rows 起算)
function derive(a = {}) {
  const R = num(a.R, 0);
  const rows = moduleRows(a.working);
  const base = moduleRows(a.baseData);
  const touched = toSet(a.touchedKeys);
  const fresh = toSet(a.newKeys);
  const matched = matchCurrent(a.working?.世界?.当前地点, Object.keys(rows));
  const baseMatched = matchCurrent(a.baseData?.世界?.当前地点, Object.keys(base));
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
    if (key === matched) {
      sys.visit_round = R;
      if (matched !== baseMatched) sys.visits = num(sys.visits, 0) + 1;
    }
    out[key] = sys;
  }
  return { sysRows: out, notes: [] };
}

function evictOrder(rows, sys) {
  return (x, y) => {
    const ix = placeImportance(rows[x]) === "重要" ? 1 : 0;
    const iy = placeImportance(rows[y]) === "重要" ? 1 : 0;
    if (ix !== iy) return ix - iy;
    const lx = lastSeen(sys[x]);
    const ly = lastSeen(sys[y]);
    if (lx !== ly) return lx < ly ? -1 : 1;
    return num(sys[x]?.born, 0) - num(sys[y]?.born, 0) || cmpStr(x, y);
  };
}

// promoteOrder 的一项:行键,或 {key, source, line, raw}(被撤销那次写入的来源与行号)
function promoteItem(x) {
  if (typeof x === "string" || typeof x === "number") return { key: String(x) };
  if (isObj(x) && x.key != null) return { ...x, key: String(x.key) };
  return null;
}

// 规格三3、6:先回退超额的"升为核心"(你的写入不回退),再按上限淘汰或拒收本轮最晚新建。
// 两个可选入参 D6 零 的 prune 签名里没有,引擎在阶段 10 调用时须一并传入:
//  baseData:底座业务数据(回退用的底座值,也用来判断哪些行是本轮才升为核心的);
//  promoteOrder:本批升为核心的写入,按行号升序,每项为行键或 {key, source, line, raw};
//  另可传 source(本批缺省来源)。丢弃记录的来源取被撤销那次写入的来源。
// 没给 promoteOrder 时按行在数据中的先后近似行号,后出现的先撤销。没给 baseData 时无从判断
// 已有行是不是本轮才升的,只回退本轮新建的核心行,宁可少退也不把早已是核心的行降级
function prune(a = {}) {
  const R = num(a.R, 0);
  const cap = capOf(a.params);
  const rows = { ...moduleRows(a.working) };
  const sys = {};
  for (const k of Object.keys(rows)) sys[k] = isObj(a.sysRows?.[k]) ? a.sysRows[k] : rowSysDefault(R);
  const baseKnown = isObj(a.baseData);
  const base = moduleRows(a.baseData);
  const fresh = toSet(a.newKeys);
  const evicted = [];
  const rejectedNew = [];
  const notes = [];
  const dropped = [];

  const coreCount = () => Object.keys(rows).filter((k) => placeImportance(rows[k]) === "核心").length;
  if (coreCount() > PLACE_CONST.CORE_MAX) {
    const wasCore = (k) => (baseKnown ? Object.hasOwn(base, k) && placeImportance(base[k]) === "核心" : !fresh.has(k));
    const promoted = (k) =>
      Object.hasOwn(rows, k) &&
      placeImportance(rows[k]) === "核心" &&
      !wasCore(k) &&
      !inUserWill(a.userWill, PLACE, k) &&
      !rowLocked(a.locks, PLACE, k);
    const given = Array.isArray(a.promoteOrder) && a.promoteOrder.length;
    const order = (given ? a.promoteOrder : Object.keys(rows)).map(promoteItem).filter(Boolean);
    // 同一行被写了多次时以最后一次为准
    const byKey = new Map();
    for (const it of order) {
      byKey.delete(it.key);
      byKey.set(it.key, it);
    }
    const stack = [...byKey.values()].filter((it) => promoted(it.key));
    while (coreCount() > PLACE_CONST.CORE_MAX && stack.length) {
      const it = stack.pop();
      const k = it.key;
      const back = Object.hasOwn(base, k) ? placeImportance(base[k]) : "普通";
      rows[k] = { ...rows[k], 重要度: back };
      const path = encodePathKey([PLACE, k, "重要度"]);
      const source = [it.source, a.source].find((v) => typeof v === "string" && v) ?? "模型";
      notes.push({ what: path, reason: "核心超额" });
      dropped.push({
        code: "核心超额",
        path,
        line: Number.isInteger(it.line) ? it.line : 0,
        raw: typeof it.raw === "string" ? it.raw : "",
        source,
        policy: true,
        counted: false,
        detail: { restored: back },
      });
    }
  }

  const matched = matchCurrent(placeOf(a.working, a.core), Object.keys(rows));
  const skip = (k) =>
    placeImportance(rows[k]) === "核心" ||
    rowLocked(a.locks, PLACE, k) ||
    !!sys[k]?.pin ||
    inUserWill(a.userWill, PLACE, k) ||
    fresh.has(k) ||
    k === matched;
  const newest = [...fresh].filter((k) => Object.hasOwn(rows, k) && !inUserWill(a.userWill, PLACE, k));
  while (Object.keys(rows).length > cap) {
    const cands = Object.keys(rows).filter((k) => !skip(k)).sort(evictOrder(rows, sys));
    if (cands.length) {
      const k = cands[0];
      evicted.push({ key: k, row: rows[k], sys: sys[k], reason: "超上限" });
      delete rows[k];
      delete sys[k];
      continue;
    }
    const k = newest.pop();
    if (k === undefined) break;
    delete rows[k];
    delete sys[k];
    rejectedNew.push(k);
  }

  let working = a.working;
  if (isObj(a.working) && Object.hasOwn(a.working, PLACE)) {
    working = { ...a.working };
    const root = rebuildRoot(a.working[PLACE], rows);
    if (root) working[PLACE] = root;
    else delete working[PLACE];
  }
  return { working, sysRows: sys, evicted, rejectedNew, notes, dropped };
}

// 规格三7:全量显示 此刻匹配中、核心、行键出现在本轮剧情里、最近 5 轮内触及或到访过的行;
// 其余只在【系统计算】列名字
function selectForView({ rows, sysRows, R, plotText, currentPlace } = {}) {
  const r = realRows(rows);
  const keys = Object.keys(r);
  const matchedKey = matchCurrent(currentPlace, keys);
  const plot = textOf(plotText);
  const full = new Set();
  const others = [];
  for (const k of keys) {
    const show =
      k === matchedKey ||
      placeImportance(r[k]) === "核心" ||
      (plot && containsVerbatim(plot, k)) ||
      isRecent(sysRows?.[k], num(R, NaN));
    if (show) full.add(k);
    else others.push(k);
  }
  return { full, others, matchedKey };
}

// 规格三8:此刻匹配中 → 行键出现在本轮输入里 → 核心 → 最近 5 轮内触及或到访,取前 6
function selectForMain({ rows, sysRows, core, roundInputsText, R } = {}) {
  const r = realRows(rows);
  const keys = Object.keys(r);
  const matchedKey = matchCurrent(placeOf(null, core), keys);
  const inputs = textOf(roundInputsText);
  const picked = [];
  const add = (k) => {
    if (picked.length < PLACE_CONST.MAIN_CAP && !picked.includes(k)) picked.push(k);
  };
  if (matchedKey) add(matchedKey);
  if (inputs) for (const k of keys) if (containsVerbatim(inputs, k)) add(k);
  for (const k of keys) if (placeImportance(r[k]) === "核心") add(k);
  const round = num(R, NaN);
  const recent = keys
    .filter((k) => isRecent(sysRows?.[k], round))
    .sort((x, y) => {
      const lx = lastSeen(sysRows?.[x]);
      const ly = lastSeen(sysRows?.[y]);
      if (lx !== ly) return lx > ly ? -1 : 1;
      return num(sysRows?.[y]?.born, 0) - num(sysRows?.[x]?.born, 0) || cmpStr(x, y);
    });
  for (const k of recent) add(k);
  return { keys: picked, matchedKey, extra: { matchedKey } };
}

// 主模型投影:只含 类型、所属、描述;空字段不出
export function projectPlaceRow(row) {
  const out = {};
  const type = oneLine(row?.类型);
  const owner = oneLine(row?.所属);
  const desc = oneLine(row?.描述);
  if (type) out.类型 = type;
  if (owner) out.所属 = owner;
  if (desc) out.描述 = desc;
  return out;
}

// 规格六7:"  <行键>: 〔此处〕<类型> · <所属> · <描述>",〔此处〕只加在匹配中的那一行
function formatForMain(selection, rows) {
  const r = realRows(rows);
  const out = [];
  for (const k of Array.isArray(selection?.keys) ? selection.keys : []) {
    if (!Object.hasOwn(r, k)) continue;
    const p = projectPlaceRow(r[k]);
    const body = [p.类型, p.所属, p.描述].filter(Boolean).join(" · ");
    const here = k === selection.matchedKey ? "〔此处〕" : "";
    const tail = here + body;
    out.push(tail ? `  ${k}: ${tail}` : `  ${k}:`);
  }
  return out;
}

// 【系统计算】:簿册剩余容量(与势力簿同一标签,由视图合并成一行)、当前地点对应、地点簿其余条目
function calcLines({ rows, params, matchedKey, others } = {}) {
  const n = Object.keys(realRows(rows)).length;
  const cap = capOf(params);
  const out = [{ label: "簿册剩余容量", text: `${PLACE} ${Math.max(0, cap - n)}/${cap}` }];
  if (matchedKey) out.push({ label: "当前地点对应", text: String(matchedKey) });
  const rest = toArr(others);
  if (rest.length) out.push({ label: "地点簿其余条目", text: rest.join("、") });
  return out;
}

export const PLACE_HOOKS = Object.freeze({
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
