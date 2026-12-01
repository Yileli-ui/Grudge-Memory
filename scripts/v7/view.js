// v7 副模型视图(D3 一至三):【当前状态】逐行完整路径、【系统计算】各行,以及本次请求的编号映射 ViewMap。
// 纯函数:同一输入产出逐字相同的文本(键序按注册表与数据插入序)。时间计算(parseWorldTime、formatAway)
// 属于 derive.js,这里不 import,由调用方经 calc.fns 注入或直接给出算好的文字。
//
// 给编排层(runner)的接口约定,设计 D3 一只写了"calc:【系统计算】所需输入",以下两项由本文件定死:
//  · calc.fns = {parseWorldTime, formatAway}(derive.js 的两个函数原样传入)。不传时"距上轮经过"与
//    按时间现算的离场时长这两类内容算不出(离场时长退回底座记的 离场时长),并记一条 calc_fns_missing。
//  · calc.timeline 接受 {time, place, weather}(time 只在公历格式时给,值为"日期 时刻"),
//    或 {date, clock, place, weather};带 gregorian:false 时一律不出时刻。parseTimeline 的结果
//    若不是这两种形态,由 runner 转换后再传。
// 形态不认识的入参不静默改变语义:照常按缺省处理,同时在返回值 diagnostics 里记一条,供 runner 上报。
import { hashText } from "../utils.js";
import { encodePathKey, hasUnpairedQuote, itemRefs, quoteSeg } from "./paths.js";
import {
  RETIRED_STATES,
  buildEffectiveRegistry,
  getModuleDef,
  isSystemField,
  normalizeEnum,
} from "./registry.js";
import { CALC_LABELS, CALC_LABEL_ORDER, STATE_EMPTY_TEXT } from "./rule_texts.js";

const LOCK_MARK = "〔锁〕";
const CHAR_ROOTS = ["女性角色", "男性角色"];
// 已退场角色在视图里只出这三类行(D3 二 8)
const RETIRED_FIELDS = ["别称", "基本设定", "在场追踪"];

function isPlainObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isHiddenKey(k) {
  return typeof k !== "string" || k.startsWith("_");
}

// 条目名或行键含换行时,"一行一条完整路径"的格式会被打断;「」不成对时路径读不回原样。
// 模型建的键不会这样,只有面板或旧数据可能带进来:这种条目整条不出行,记一条诊断
function isUnreadableKey(k) {
  return /[\r\n]/.test(k) || hasUnpairedQuote(k);
}

// 值文本:换行替换为一个空格;不截断(模型要改写的内容必须看全);空串、null、缺失不出行
function valueText(v) {
  if (v === null || v === undefined) return null;
  let s;
  if (typeof v === "string") s = v;
  else if (typeof v === "number" || typeof v === "boolean") s = String(v);
  else s = JSON.stringify(v);
  s = s.replace(/\r\n|\r|\n/g, " ");
  return s.trim() === "" ? null : s;
}

// ---- 照抄回读预演 ----
// 解析器(D2 四 4、六 1、2、4)对值的改写:去开头连续等号、去首尾空白、剥首尾抄录标记、去一层成对引号、再剥标记;
// 覆盖写的值恰为 null 时改成删除。模型把未变的行原样抄回时,底座里恰好是这几种形态的值就会被改掉或删掉。
// 这里按同样规则预演(须与 ops_parser.js 保持一致,v7_view 单测用真解析器核对),决定这一行怎么显示
const COPIED_MARKERS = ["〔锁〕", "〔系统〕", "〔只读〕", "〔此处〕"];
const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
];

function stripMarkers(v) {
  let s = v.trim();
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of COPIED_MARKERS) {
      if (s.startsWith(m)) {
        s = s.slice(m.length).trim();
        changed = true;
      }
      if (s.endsWith(m)) {
        s = s.slice(0, -m.length).trim();
        changed = true;
      }
    }
  }
  return s;
}

function stripQuotes(v) {
  if (v.length < 2) return v;
  for (const [a, b] of QUOTE_PAIRS) if (v.startsWith(a) && v.endsWith(b)) return v.slice(a.length, v.length - b.length);
  return v;
}

// 返回解析器读回的值;读成删除时返回 null
function echoOf(text) {
  const v = stripMarkers(stripQuotes(stripMarkers(text.replace(/^\s*[=＝]+/, "").trim())));
  return /^null$/i.test(v) ? null : v;
}

// 与底座比较"是否复读"时两边都折叠空白(D2 九 3),这里同样折叠
function foldWs(s) {
  return s.replace(/\s+/g, " ").trim();
}

// 【当前状态】里的值:原样照抄能读回原值就原样显示;否则外加一层半角双引号(解析器正好去掉这一层);
// 怎样显示都会读成删除的(字面 null)不出行,与空值同样处理;其余读不回的原样显示并记诊断
function stateValueText(v, note) {
  const s = valueText(v);
  if (s == null) return null;
  const want = foldWs(s);
  const back = echoOf(s);
  if (back !== null && foldWs(back) === want) return s;
  const quoted = `"${s}"`;
  const qBack = echoOf(quoted);
  if (qBack !== null && foldWs(qBack) === want) return quoted;
  if (back === null) {
    note("null_literal_hidden");
    return null;
  }
  note("echo_rewrites_value");
  return s;
}

function pathText(segs) {
  return segs.map(quoteSeg).join(".");
}

// 锁表可能是 $meta.locks 形态的普通对象、Map、Set 或键数组
function lockLookup(locks) {
  if (!locks) return () => false;
  if (locks instanceof Map || locks instanceof Set) return (k) => locks.has(k);
  if (Array.isArray(locks)) {
    const s = new Set(locks);
    return (k) => s.has(k);
  }
  if (typeof locks === "object") return (k) => Object.hasOwn(locks, k);
  return () => false;
}

function entriesOf(mapLike) {
  if (!mapLike) return [];
  if (mapLike instanceof Map) return [...mapLike.entries()];
  if (typeof mapLike === "object") return Object.entries(mapLike);
  return [];
}

// 一行要查的全部锁键:根、条目、字段逐级前缀,列表项的 "#t:" + token 本体(同值重复项共用一把锁)
// 与带序号的 ref,以及对象列表项的子字段键。锁在上层就覆盖下层,所以逐级前缀都查。
function lineKeys(segs, item) {
  const keys = [];
  const upto = item ? item.atSeg + 1 : segs.length;
  for (let i = 1; i <= upto; i++) keys.push(encodePathKey(segs.slice(0, i)));
  if (item) {
    const head = segs.slice(0, item.atSeg + 1);
    const ids = item.ref === item.token ? [item.token] : [item.token, item.ref];
    for (const id of ids) keys.push(encodePathKey(head, { atSeg: item.atSeg, kind: "t", id }));
    if (segs.length > head.length) {
      for (const id of ids) keys.push(encodePathKey(segs, { atSeg: item.atSeg, kind: "t", id }));
    }
  }
  return keys;
}

// 改名已先行应用,视图只出新名;继承来的锁可能仍记在旧实体键上,新名条目同时查旧键构成的对应键
function makeLockChecker(locks, renameMap) {
  const has = lockLookup(locks);
  const oldKeysOf = new Map();
  for (const [oldKey, newKey] of entriesOf(renameMap)) {
    if (typeof oldKey !== "string" || typeof newKey !== "string" || oldKey === newKey) continue;
    if (!oldKeysOf.has(newKey)) oldKeysOf.set(newKey, []);
    oldKeysOf.get(newKey).push(oldKey);
  }
  return (keys, entityKey) => {
    for (const k of keys) if (has(k)) return true;
    const olds = entityKey ? oldKeysOf.get(entityKey) : null;
    if (!olds) return false;
    for (const oldE of olds) {
      for (const k of keys) {
        if (k === entityKey) {
          if (has(oldE)) return true;
        } else if (k.startsWith(entityKey + ".") || k.startsWith(entityKey + "#")) {
          if (has(oldE + k.slice(entityKey.length))) return true;
        }
      }
    }
    return false;
  };
}

function presenceOf(entity, registry) {
  const pt = entity?.在场追踪;
  const raw = isPlainObj(pt) ? pt.状态 : undefined;
  if (raw === undefined || raw === null) return null;
  const meta = getModuleDef("女性角色", registry)?.fields?.在场追踪?.sub?.状态;
  const r = meta ? normalizeEnum(meta, raw) : null;
  return r && r.ok ? r.value : String(raw);
}

function fieldMetaOf(def, name) {
  if (Object.hasOwn(def.fields, name)) return def.fields[name];
  if (def.toleratedMeta && Object.hasOwn(def.toleratedMeta, name)) return def.toleratedMeta[name];
  return null;
}

// 裁剪结果的 full:Set、键数组(元素也可为 {key})、Map(取键)或其他可迭代对象;
// null/缺失表示不裁剪;形态认不出返回 undefined,由调用方记诊断后按不裁剪处理
function toKeySet(v) {
  if (v === undefined || v === null) return null;
  if (v instanceof Set) return v;
  if (v instanceof Map) return new Set(v.keys());
  if (typeof v !== "string" && typeof v[Symbol.iterator] === "function") {
    return new Set(Array.from(v, (x) => (isPlainObj(x) ? x.key : x)));
  }
  return undefined;
}

// 视图构造器:逐行写入,同时登记列表编号
function createEmitter({ isLocked, viewMap, diag }) {
  const registerList = (segs, entries) => {
    const k = encodePathKey(segs);
    viewMap.lists.set(k, entries);
    viewMap.maxN.set(k, entries.length);
  };

  const show = (v, segs) => stateValueText(v, (code) => diag.push({ code, path: pathText(segs) }));

  const push = (out, segs, text, { item = null, n = null, subSegs = null, entityKey, lockable }) => {
    const shownSegs = subSegs ?? segs;
    let path = pathText(segs);
    if (n != null) path += `#${n}`;
    if (subSegs) path += "." + subSegs.slice(segs.length).map(quoteSeg).join(".");
    const locked = lockable && isLocked(lineKeys(shownSegs, item), entityKey);
    out.push(`${path} = ${text}${locked ? " " + LOCK_MARK : ""}`);
  };

  // 输出一个字段的全部行;registerEmpty 为真时空列表也登记 maxN 0(新增项从 1 起编)
  const field = (out, segs, meta, value, { entityKey = null, lockable = true, registerEmpty = true } = {}) => {
    const atSeg = segs.length - 1;
    const opt = { entityKey, lockable };
    if (meta.type === "list_text") {
      if (!Array.isArray(value)) {
        if (registerEmpty) registerList(segs, []);
        const t = show(value, segs);
        if (t != null) push(out, segs, t, opt);
        return;
      }
      const refs = itemRefs(value);
      const entries = [];
      value.forEach((v, i) => {
        const t = show(v, segs);
        if (t == null) return;
        const { ref, token } = refs[i];
        entries.push({ n: entries.length + 1, ref, token, value: v });
        push(out, segs, t, { ...opt, n: entries.length, item: { atSeg, ref, token } });
      });
      if (entries.length || registerEmpty) registerList(segs, entries);
      return;
    }
    if (meta.type === "list_obj") {
      if (!Array.isArray(value)) {
        if (registerEmpty) registerList(segs, []);
        const t = show(value, segs);
        if (t != null) push(out, segs, t, opt);
        return;
      }
      const subs = Object.entries(meta.sub ?? {}).filter(([, m]) => m.view !== "omit" && !isSystemField(m));
      const refs = itemRefs(value);
      const entries = [];
      value.forEach((v, i) => {
        const { ref, token } = refs[i];
        const item = { atSeg, ref, token };
        if (!isPlainObj(v)) {
          const t = show(v, segs);
          if (t == null) return;
          entries.push({ n: entries.length + 1, ref, token, value: v });
          push(out, segs, t, { ...opt, n: entries.length, item });
          return;
        }
        const lines = [];
        for (const [subName] of subs) {
          if (isHiddenKey(subName)) continue;
          const t = show(v[subName], [...segs, subName]);
          if (t != null) lines.push([subName, t]);
        }
        if (!lines.length) return;
        entries.push({ n: entries.length + 1, ref, token, value: v });
        for (const [subName, t] of lines) {
          push(out, segs, t, { ...opt, n: entries.length, item, subSegs: [...segs, subName] });
        }
      });
      if (entries.length || registerEmpty) registerList(segs, entries);
      return;
    }
    if (meta.type === "obj") {
      if (!isPlainObj(value)) return;
      // 只出可写的子字段(在场追踪 只出 状态;上次在场时间、离场时长 进【系统计算】)
      for (const [subName, subMeta] of Object.entries(meta.sub ?? {})) {
        if (subMeta.view !== "line" || isSystemField(subMeta)) continue;
        const subSegs = [...segs, subName];
        const t = show(value[subName], subSegs);
        if (t == null) continue;
        const locked = lockable && isLocked(lineKeys(subSegs, null), entityKey);
        out.push(`${pathText(subSegs)} = ${t}${locked ? " " + LOCK_MARK : ""}`);
      }
      return;
    }
    const t = show(value, segs);
    if (t != null) push(out, segs, t, opt);
  };

  return { field };
}

function normReleased(released) {
  if (!Array.isArray(released)) return new Set();
  return new Set(released.map((x) => (isPlainObj(x) ? x.key : x)).filter((x) => typeof x === "string"));
}

// ---- 【当前状态】 ----
// 入参见 D3 一;另有 factionSel(势力簿裁剪,形态同 placeSel,取 FACTION_HOOKS.selectForView 的结果;
// 不传时全量显示,模块初始化就是这样)。
// 返回 {stateText, calcText, viewMap, diagnostics};diagnostics 为 [{code, path?, detail?}],没有问题时为空数组
export function buildSubModelView({
  baseData = {},
  baseMeta = null,
  registry = null,
  locks = null,
  renameMap = null,
  released = [],
  placeSel = null,
  factionSel = null,
  calc = null,
} = {}) {
  const reg = registry ?? buildEffectiveRegistry({});
  const data = isPlainObj(baseData) ? baseData : {};
  const active = Array.isArray(reg.activeModules) ? reg.activeModules : [];
  const diag = [];
  const viewMap = {
    viewId: null,
    baseUid: baseMeta?.floor_uid ?? null,
    baseRev: baseMeta?.rev ?? null,
    lists: new Map(),
    maxN: new Map(),
    released: [],
    shownRows: new Map(),
  };
  const isLocked = makeLockChecker(locks, renameMap);
  const em = createEmitter({ isLocked, viewMap, diag });
  const readableKey = (root, key) => {
    if (!isUnreadableKey(key)) return true;
    diag.push({ code: "unreadable_key", path: root, detail: key });
    return false;
  };

  // 稳定段与易变段各由若干"根块"组成;块与块之间空一行(D3 二 9)
  const stable = { world: [], 女性角色: [], 男性角色: [], 地点簿: [], 势力簿: [] };
  const volatile = { world: [], _user: [], 女性角色: [], 男性角色: [], 近期目标: [], worldTail: [] };

  // 世界:百科、环境设定、规则设定在稳定段;每轮必写的时间与氛围标签排在易变段最后
  const worldDef = getModuleDef("世界", reg);
  const world = data.世界;
  if (worldDef && isPlainObj(world)) {
    for (const [name, meta] of Object.entries(worldDef.fields)) {
      if (meta.view === "omit" || isSystemField(meta)) continue;
      const target = meta.stable ? stable.world : meta.required === "per_round" ? volatile.worldTail : volatile.world;
      em.field(target, ["世界", name], meta, world[name]);
    }
  }

  const userDef = getModuleDef("_user", reg);
  const user = data._user;
  if (userDef && isPlainObj(user)) {
    for (const [name, meta] of Object.entries(userDef.fields)) {
      if (meta.view === "omit" || isSystemField(meta)) continue;
      em.field(volatile._user, ["_user", name], meta, user[name]);
    }
  }

  // 角色:各组按数据插入序;stable 字段进稳定段,其余进易变段;已退场角色只出三类行且全在稳定段
  for (const root of CHAR_ROOTS) {
    const def = getModuleDef(root, reg);
    const group = data[root];
    if (!def || !isPlainObj(group)) continue;
    for (const name of Object.keys(group)) {
      if (isHiddenKey(name)) continue;
      const entity = group[name];
      if (!isPlainObj(entity) || !readableKey(root, name)) continue;
      const entityKey = encodePathKey([root, name]);
      const retired = RETIRED_STATES.includes(presenceOf(entity, reg));
      for (const fieldName of def.viewOrder) {
        const meta = fieldMetaOf(def, fieldName);
        if (!meta || meta.view === "omit" || isSystemField(meta)) continue;
        if (retired && !RETIRED_FIELDS.includes(fieldName)) continue;
        const target = retired || meta.stable ? stable[root] : volatile[root];
        em.field(target, [root, name, fieldName], meta, entity[fieldName], { entityKey });
      }
    }
  }

  // 模块:只出启用的。地点簿按 placeSel 裁剪、势力簿按 factionSel 裁剪(最多 16 行,由钩子决定),
  // 都在稳定段;近期目标只出本次放行的行。行序为数据插入序(整数形式的行键会被 JS 排到其他键之前,
  // 行键是名称,实际不会出现)
  const rel = normReleased(released);
  const selOf = (sel, code) => {
    if (sel === null || sel === undefined) return null;
    const set = isPlainObj(sel) ? toKeySet(sel.full) : undefined;
    if (set !== undefined) return set;
    diag.push({ code });
    return null;
  };
  const fullRows = {
    地点簿: selOf(placeSel, "bad_place_sel"),
    势力簿: selOf(factionSel, "bad_faction_sel"),
  };
  for (const mod of active) {
    const def = getModuleDef(mod, reg);
    const rows = data[mod];
    if (!def) continue;
    const shown = new Set();
    viewMap.shownRows.set(mod, shown);
    if (!isPlainObj(rows)) continue;
    const target = mod === "近期目标" ? volatile.近期目标 : stable[mod];
    if (!target) continue;
    const full = fullRows[mod] ?? null;
    for (const key of Object.keys(rows)) {
      if (isHiddenKey(key)) continue;
      const row = rows[key];
      if (!isPlainObj(row)) continue;
      if (mod === "近期目标" && !rel.has(key)) continue;
      if (full && !full.has(key)) continue;
      if (!readableKey(mod, key)) continue;
      shown.add(key);
      if (mod === "近期目标") viewMap.released.push(key);
      const entityKey = encodePathKey([mod, key]);
      for (const [fieldName, meta] of Object.entries(def.fields)) {
        if (meta.view === "omit" || isSystemField(meta)) continue;
        em.field(target, [mod, key, fieldName], meta, row[fieldName], { entityKey, lockable: def.lockable });
      }
    }
  }

  const blocks = [
    stable.world, stable.女性角色, stable.男性角色, stable.地点簿, stable.势力簿,
    volatile.world, volatile._user, volatile.女性角色, volatile.男性角色, volatile.近期目标, volatile.worldTail,
  ].filter((b) => b.length);
  const stateText = blocks.length ? blocks.map((b) => b.join("\n")).join("\n\n") : STATE_EMPTY_TEXT;
  viewMap.viewId = hashText(stateText);

  const calcLines = buildCalcLines({ ...(calc ?? {}), baseData: data, baseMeta, registry: reg, placeSel, diagnostics: diag });
  return { stateText, calcText: calcLines.join("\n"), viewMap, diagnostics: diag };
}

// ---- 【系统计算】 ----
const LABEL_TO_KEY = new Map();
for (const [k, label] of Object.entries(CALC_LABELS)) {
  LABEL_TO_KEY.set(k, k);
  LABEL_TO_KEY.set(label, k);
}

// 数组、Set 与其他可迭代对象按项连接,Map 取键;普通对象认不出,返回空串并由 onBad 记诊断
function joinText(v, sep = "、", onBad = null) {
  if (v === undefined || v === null) return "";
  if (typeof v !== "object") return valueText(v) ?? "";
  let list;
  if (Array.isArray(v)) list = v;
  else if (v instanceof Map) list = [...v.keys()];
  else if (typeof v[Symbol.iterator] === "function") list = Array.from(v);
  else {
    onBad?.();
    return "";
  }
  return list.map(valueText).filter((x) => x != null).join(sep);
}

function lookupMapLike(m, key) {
  if (!m) return undefined;
  if (m instanceof Map) return m.get(key);
  if (typeof m === "object" && Object.hasOwn(m, key)) return m[key];
  return undefined;
}

// 注入的时间函数出错时这一项按"算不出"处理,不让整个视图抛出。
// 两个时刻都有、却没注入时间函数时记 calc_fns_missing(调用方漏传,这类行会整批缺失)
function diffMinutes(fns, later, earlier, note) {
  if (!later || !earlier) return null;
  if (!fns || typeof fns.parseWorldTime !== "function" || typeof fns.formatAway !== "function") {
    note("calc_fns_missing");
    return null;
  }
  try {
    const a = fns.parseWorldTime(later);
    const b = fns.parseWorldTime(earlier);
    if (!a || !b || !Number.isFinite(a.minutes) || !Number.isFinite(b.minutes)) return null;
    const d = a.minutes - b.minutes;
    return d >= 0 ? valueText(fns.formatAway(d)) : null;
  } catch (err) {
    note("calc_fn_error", String(err?.message ?? err));
    return null;
  }
}

function rowCount(rows) {
  return isPlainObj(rows) ? Object.keys(rows).filter((k) => !isHiddenKey(k)).length : 0;
}

// 本轮轮次:数值或数字文字都认;给了但不是有限数时不出这一行并记诊断
function roundText(round, note) {
  if (round === undefined || round === null || round === "") return null;
  let n = NaN;
  if (typeof round === "number") n = round;
  else if (typeof round === "string" && round.trim() !== "") n = Number(round.trim());
  if (Number.isFinite(n)) return String(n);
  note("bad_round");
  return null;
}

// 时间轴:调用方把 parseTimeline 的结果转成 {time, place, weather}(time 只在公历格式时给出,
// 值为"日期 时刻");也接受 {date, clock} 与 gregorian:false
function timelineParts(tl, note) {
  if (tl === undefined || tl === null) return { time: null, place: null, weather: null };
  if (!isPlainObj(tl)) {
    note("bad_timeline");
    return { time: null, place: null, weather: null };
  }
  let time = valueText(tl.time);
  if (time == null && tl.date && tl.clock) time = valueText(`${tl.date} ${tl.clock}`);
  if (tl.gregorian === false) time = null;
  return { time, place: valueText(tl.place), weather: valueText(tl.weather) };
}

// 模块钩子 calcLines 的输出:[{label, text}];label 可以是中文标签或 CALC_LABELS 的键
function splitHookLines(lines, note) {
  const known = new Map();
  const extra = [];
  for (const l of lines) {
    if (!isPlainObj(l)) continue;
    const key = LABEL_TO_KEY.get(l.label);
    const text = joinText(l.text, "、", () => note("bad_calc_text", l.label));
    if (!text) continue;
    if (key) known.set(key, text);
    else if (typeof l.label === "string" && l.label) extra.push(`${l.label}:${text}`);
  }
  return { known, extra };
}

// 调用方直接给出的整行内容:字符串与数值原样,数组与 Set 按该行的分隔符连接;null 与空串表示这一行不出。
// 普通对象与 Map 不算覆盖,返回 undefined(awayDurations 的 {姓名: 时长} 与 Map 是逐人时长入参,不是整行)
function overrideText(key, raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return "";
  if (typeof raw === "string" || typeof raw === "number") return valueText(raw) ?? "";
  if (Array.isArray(raw) || raw instanceof Set) {
    return joinText(raw, key === "awayDurations" || key === "capacity" ? ";" : "、");
  }
  return undefined;
}

// 这三项的英文键本身就是入参(见下),不按整行覆盖处理;中文标签名仍可整行覆盖
const SEMANTIC_KEYS = new Set(["round", "prevTime", "elapsed"]);

// 【系统计算】各行 "<标签>:<内容>",内容为空的行不出(D3 三)。近期目标不出现在任何一行。
// input:{baseData, baseMeta, registry, placeSel,
//        round(或 R;数值或数字文字), prevTime?(或 baseTime), timeline?:{time, place, weather}, elapsed?,
//        awayDurations?:{姓名: 时长}|Map, fns?:{parseWorldTime, formatAway},
//        moduleLines?:{地点簿?:[{label,text}], 势力簿?:[{label,text}]}, extraLines?:[{label,text}],
//        diagnostics?:数组(给了就把诊断推进去)}
// 取值优先级(高到低):input 上以 CALC_LABELS 的键或中文标签为名的整行内容 → extraLines 里的已知标签
// (簿册剩余容量逐条累积)→ moduleLines 某模块的钩子输出 → 按底座与参数现算。
// extraLines 里的未知标签按原样追加在末尾(将来有 TTL 的模块从这里追加"即将过期的条目")。
export function buildCalcLines(input = {}) {
  const {
    baseData = {},
    baseMeta = null,
    registry = null,
    placeSel = null,
    timeline = null,
    elapsed = undefined,
    awayDurations = null,
    fns = null,
    moduleLines = null,
    extraLines = null,
  } = input;
  const diag = Array.isArray(input.diagnostics) ? input.diagnostics : [];
  // 同一种"缺时间函数"只记一次,免得每个离场角色各记一条
  let fnsMissingNoted = false;
  const note = (code, detail) => {
    if (code === "calc_fns_missing") {
      if (fnsMissingNoted) return;
      fnsMissingNoted = true;
    }
    diag.push(detail === undefined ? { code } : { code, detail });
  };
  // 调用方整行给出的行(取法同文末的覆盖)不必现算:现算会在没注入时间函数时记一条虚假的 calc_fns_missing
  const wholeLine = (key) => {
    let raw;
    if (Object.hasOwn(input, CALC_LABELS[key])) raw = input[CALC_LABELS[key]];
    else if (!SEMANTIC_KEYS.has(key) && Object.hasOwn(input, key)) raw = input[key];
    return overrideText(key, raw) !== undefined;
  };
  const prevTime = input.prevTime !== undefined ? input.prevTime : input.baseTime;
  const reg = registry ?? buildEffectiveRegistry({});
  const data = isPlainObj(baseData) ? baseData : {};
  const active = Array.isArray(reg.activeModules) ? reg.activeModules : [];
  const v = {};

  const r = roundText(input.round ?? input.R, note);
  if (r) v.round = r;
  const prev = prevTime !== undefined ? valueText(prevTime) : valueText(data.世界?.时间);
  if (prev) v.prevTime = prev;
  const tl = timelineParts(timeline, note);
  if (tl.time) v.timelineTime = tl.time;
  if (tl.place) v.timelinePlace = tl.place;
  if (tl.weather) v.timelineWeather = tl.weather;
  const el = elapsed !== undefined ? valueText(elapsed) : wholeLine("elapsed") ? null : diffMinutes(fns, tl.time, prev, note);
  if (el) v.elapsed = el;

  // 角色:离场的逐个给时长,退场的列名字与状态;两组按数据插入序。视图里不出行的条目这里也不列
  const away = [];
  const retired = [];
  const now = tl.time ?? prev;
  const awayWhole = wholeLine("awayDurations");
  for (const root of CHAR_ROOTS) {
    const group = data[root];
    if (!isPlainObj(group)) continue;
    for (const name of Object.keys(group)) {
      if (isHiddenKey(name) || isUnreadableKey(name) || !isPlainObj(group[name])) continue;
      const status = presenceOf(group[name], reg);
      if (RETIRED_STATES.includes(status)) {
        retired.push(`${name}(${status})`);
      } else if (status === "离场" && !awayWhole) {
        const pt = isPlainObj(group[name].在场追踪) ? group[name].在场追踪 : {};
        const dur =
          valueText(lookupMapLike(awayDurations, name)) ??
          diffMinutes(fns, now, valueText(pt.上次在场时间), note) ??
          valueText(pt.离场时长);
        away.push(dur ? `${name} ${dur}` : name);
      }
    }
  }
  if (away.length) v.awayDurations = away.join(";");
  if (retired.length) v.retired = retired.join("、");
  const sheets = isPlainObj(data.角色档案)
    ? Object.keys(data.角色档案).filter((k) => !isHiddenKey(k) && !isUnreadableKey(k))
    : [];
  if (sheets.length) v.sheets = sheets.join("、");

  // 簿册:只列启用的地点簿与势力簿
  const extras = [];
  const capacity = [];
  const hookOf = (mod) => {
    const l = lookupMapLike(moduleLines, mod);
    return Array.isArray(l) ? splitHookLines(l, note) : null;
  };
  const withName = (mod, text) => (text.startsWith(mod) ? text : `${mod} ${text}`);
  if (active.includes("地点簿")) {
    const hook = hookOf("地点簿");
    if (hook) {
      if (hook.known.has("capacity")) capacity.push(withName("地点簿", hook.known.get("capacity")));
      if (hook.known.has("placeMatch")) v.placeMatch = hook.known.get("placeMatch");
      if (hook.known.has("placeOthers")) v.placeOthers = hook.known.get("placeOthers");
      extras.push(...hook.extra);
    } else {
      const cap = reg.params?.地点簿?.cap ?? 20;
      capacity.push(`地点簿 ${Math.max(0, cap - rowCount(data.地点簿))}/${cap}`);
      const matched = valueText(placeSel?.matchedKey);
      if (matched) v.placeMatch = matched;
      const others = joinText(placeSel?.others, "、", () => note("bad_place_sel"));
      // 其余条目只在视图按 full 裁剪过时才列:full 缺失或认不出时视图全量显示,再列就自相矛盾。
      // 认不出的 full 已由视图记过诊断;缺失而又给了 others 的在这里记
      const fullSet = toKeySet(placeSel?.full);
      if (others && fullSet) v.placeOthers = others;
      else if (others && fullSet === null) note("bad_place_sel");
    }
  }
  if (active.includes("势力簿")) {
    const hook = hookOf("势力簿");
    if (hook) {
      if (hook.known.has("capacity")) capacity.push(withName("势力簿", hook.known.get("capacity")));
      if (hook.known.has("factionCheck")) v.factionCheck = hook.known.get("factionCheck");
      extras.push(...hook.extra);
    } else {
      const soft = reg.params?.势力簿?.soft_cap ?? 8;
      capacity.push(`势力簿 ${Math.max(0, soft - rowCount(data.势力簿))}/${soft}`);
      const sys = baseMeta?.rows?.势力簿;
      const rows = data.势力簿;
      if (isPlainObj(sys) && isPlainObj(rows)) {
        const check = Object.keys(rows).filter((k) => !isHiddenKey(k) && !isUnreadableKey(k) && sys[k]?.check === true);
        if (check.length) v.factionCheck = check.join("、");
      }
    }
  }
  if (capacity.length) v.capacity = capacity.join(";");

  if (Array.isArray(extraLines)) {
    const extraCapacity = [];
    for (const l of extraLines) {
      if (!isPlainObj(l)) continue;
      const text = joinText(l.text, "、", () => note("bad_calc_text", l.label));
      if (!text) continue;
      const key = LABEL_TO_KEY.get(l.label);
      if (key === "capacity") extraCapacity.push(text);
      else if (key) v[key] = text;
      else if (typeof l.label === "string" && l.label) extras.push(`${l.label}:${text}`);
    }
    if (extraCapacity.length) v.capacity = extraCapacity.join(";");
  }
  for (const key of CALC_LABEL_ORDER) {
    const label = CALC_LABELS[key];
    let raw;
    if (Object.hasOwn(input, label)) raw = input[label];
    else if (!SEMANTIC_KEYS.has(key) && Object.hasOwn(input, key)) raw = input[key];
    const t = overrideText(key, raw);
    if (t !== undefined) v[key] = t;
    else if (raw !== undefined && !(key === "awayDurations" && (isPlainObj(raw) || raw instanceof Map))) {
      note("bad_calc_text", label);
    }
  }

  const out = [];
  for (const key of CALC_LABEL_ORDER) if (v[key]) out.push(`${CALC_LABELS[key]}:${v[key]}`);
  out.push(...extras);
  return out;
}
