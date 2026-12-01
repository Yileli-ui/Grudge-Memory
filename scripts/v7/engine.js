// v7 规则引擎(设计 D4):十五个阶段中的 2 至 13 由本文件执行(阶段 1 解析由 runner 调解析器,
// 阶段 14 身份核对与 15 写入由 runner、commit 执行)。两个入口:
//  · computeExtract(input):血统重算。底座 = 目标楼之前最近的自有快照楼;改名先行 → 模型变更 → 重放覆盖层
//    → 系统写入 → 派生 → 生命周期 → 必填 → Zod → 对比,产出整份替换目标槽的新快照。
//  · applyDirect(input):直接提交。底座与 current 都是目标楼的自有快照(开场白预设写第 0 楼时为空);
//    接受的变更记进本楼覆盖层,不触发 TTL 与淘汰,不做近期目标逐条计数。
// 引擎是纯函数:不碰 window、DOM、SillyTavern,不读 chat,不 import status_logic.js 与 status_zod.js
// (Zod 检查由调用方注入 options.zodCheck);任何异常都转成 {ok:false, error, stack},不抛出。
// 本文件没有顶层副作用。
import { hashText, isSystemRootKey, toStatusView } from "../utils.js";
import { CORE_ROOTS, META_ROOT, MODULE_ROOTS, ROOT_ALIASES, isPlainObject, stableJson } from "../status_roots.js";
import { applyZodRollback, planZodRollback } from "../status_safety.js";
import { decodePathKey, encodePathKey, getAt, itemRefs, itemToken, setAt, unsetAt } from "./paths.js";
import {
  RESET_SCOPES,
  RETIRED_STATES,
  WORLD_STALE_ROUNDS as REG_WORLD_STALE_ROUNDS,
  buildEffectiveRegistry,
  getModuleDef,
  isSystemField,
  normalizeEnum,
  normalizeTime,
  normalizeToPair,
} from "./registry.js";
import {
  derivePresence,
  locateOutfitOwner,
  migrateStamps,
  minutesBetween,
  parseCharaSheets,
  parseOutfitLines,
  parseTimeline,
  parseWorldTime,
  presenceOf,
  stripStampTail,
  updateTs,
} from "./derive.js";
import {
  META_CAPS,
  META_V2,
  applyRenames,
  buildLockSet,
  buildRenameMap,
  capMetaLists,
  compressLockOps,
  inheritMeta,
  mergeRenameEntries,
  metaCompareKey,
  newFloorUid,
  normalizeLocks,
  pruneExpiredLocks,
  renameEntriesOf,
  renameKeyInPlace,
  renameKeyPrefix,
  revCompareKey,
} from "./meta.js";
import { FLATTEN_NOTE_CODES } from "./flatten.js";
import { MODULE_HOOKS, buildHookCore } from "./modules/index.js";

// ------------------------------------------------------------------ 常量(D4 十九;只在代码里,不进任何提示词)

export const MAX_LINES = 400;
export const MAX_VALUE_LEN = 2000;
export const WORLD_STALE_ROUNDS = REG_WORLD_STALE_ROUNDS;
export const DROPPED_CAP = META_CAPS.DROPPED_CAP;
export const EVICTED_CAP = META_CAPS.EVICTED_CAP;
export const OPLOG_CAP = META_CAPS.OPLOG_CAP;
export const OPLOG_BYTES = META_CAPS.OPLOG_BYTES;
export const BRIEF_MAX = 40;
export const PENDING_DELETE_CAP = META_CAPS.PENDING_DELETE_CAP;
export const SIZE_WARN_BYTES = 65536;
export const TIME_MISMATCH_NOTE_MIN = 180;
export const ECHO_WARN_MIN_LINES = 20;
export const ECHO_WARN_RATIO = 0.5;
export const FORMAT_ATTEMPTS_V7 = 3;

export const ENGINE_CONST = Object.freeze({
  MAX_LINES, MAX_VALUE_LEN, WORLD_STALE_ROUNDS, DROPPED_CAP, EVICTED_CAP, OPLOG_CAP, OPLOG_BYTES, BRIEF_MAX,
  PENDING_DELETE_CAP, SIZE_WARN_BYTES, TIME_MISMATCH_NOTE_MIN, ECHO_WARN_MIN_LINES, ECHO_WARN_RATIO,
  FORMAT_ATTEMPTS_V7,
});

// 来源(D0 五(二))与单字母代码(D0 五(十),$meta.changes_src 存单字母)
export const SOURCE = Object.freeze({
  MODEL: "模型", CODE: "代码", USER: "你", DIRECTIVE: "指令", GC: "GC", RESET: "重置", PRESET: "预设",
});
export const SRC_CODES = Object.freeze({ 模型: "m", 代码: "c", 你: "u", 指令: "d", GC: "g", 重置: "r", 预设: "p" });

// 丢弃原因码(D0 五(九)):label 为面板显示的中文名;layer 为所在层:
// parse(解析与路径解析层,计入整次失败判定)、perm(权限层)、value(值层)、policy(策略层,不计入 status_partial)
function dc(label, layer) {
  return Object.freeze({ label, layer });
}
export const DROP_CODES = Object.freeze({
  bad_syntax: dc("写法不符", "parse"),
  no_operator: dc("缺少运算符", "parse"),
  empty_value: dc("值为空", "parse"),
  bad_path: dc("路径不合法", "parse"),
  unknown_root: dc("未知区", "parse"),
  unknown_field: dc("未知字段", "parse"),
  bad_item_ref: dc("编号不存在", "parse"),
  multi_item_ref: dc("多重编号", "parse"),
  item_gone: dc("编号对应项已变", "parse"),
  over_limit: dc("超出行数上限", "parse"),
  system_field: dc("系统字段", "perm"),
  locked: dc("已锁定", "perm"),
  protected_delete: dc("受保护删除", "perm"),
  module_disabled: dc("模块未启用", "perm"),
  underscore_key: dc("下划线键", "perm"),
  compat_slot: dc("兼容槽不可写", "perm"),
  user_as_char: dc("主角写进角色区", "perm"),
  needs_confirm: dc("需二次确认", "perm"),
  bad_enum: dc("取值不在封闭集", "value"),
  ambiguous_enum: dc("取值有多个候选", "value"),
  bad_number: dc("不是数字", "value"),
  not_numeric: dc("当前值不是纯数字", "value"),
  bad_format: dc("格式不符", "value"),
  bad_operator: dc("运算符不适用", "value"),
  append_only: dc("只增不减", "value"),
  target_missing: dc("目标不存在", "value"),
  target_exists: dc("改名目标已存在", "value"),
  no_sheet_block: dc("本轮无档案块", "value"),
  too_long: dc("超长已截断", "value"),
  missing_required: dc("缺必填", "value"),
  overlay_conflict: dc("覆盖层重放失败", "value"),
  gc_forbidden: dc("校准不可写", "policy"),
  无本轮输入: dc("无本轮输入", "policy"),
  缺目标: dc("缺目标", "policy"),
  无有效锚词: dc("无有效锚词", "policy"),
  锚词非原文: dc("锚词非原文", "policy"),
  锚词为人名: dc("锚词为人名", "policy"),
  锚词被否定: dc("锚词被否定", "policy"),
  停用词: dc("停用词", "policy"),
  已有行只改进展: dc("已有行只改进展", "policy"),
  本轮未放行: dc("本轮未放行", "policy"),
  被取代: dc("被取代", "policy"),
  闲置: dc("闲置", "policy"),
  超上限: dc("超上限", "policy"),
  行键过长: dc("行键过长", "policy"),
  名称无出处: dc("名称无出处", "policy"),
  核心超额: dc("核心超额", "policy"),
  超出初始化范围: dc("超出初始化范围", "policy"),
  缺概览: dc("缺概览", "policy"),
});

// 注释类(D0 五(九)):不是丢弃,只进 $meta.derive_notes
export const NOTE_REASONS = Object.freeze({
  retire: "删除改为永久退场",
  crossGroup: "跨组改道",
  renameRoute: "改名改道",
  aliasRoute: "别称改道",
  listAsAdd: "整列写法按追加处理",
  softAppend: "改写不含原内容,已按追加处理",
  splitNew: "同编号重复子字段已拆成新项",
  sysSubIgnored: FLATTEN_NOTE_CODES.system_sub_ignored,
  atmoKept: "氛围标签沿用上轮",
  timeByTimeline: "时间以正文时间轴为准",
  timeKept: "时间沿用上轮",
  placeFilled: "地点由时间轴补全",
  weatherFilled: "天气由时间轴补全",
  awayNotComputed: "离场时长未计算",
  outfitNoOwner: "服饰行无对应女性角色",
  outfitBadLine: "服饰行无法解析",
  sheetBadLine: "档案行无法解析",
  timeNotGregorian: "正文时间轴不是公历格式,时间取模型值",
  timeNoTimeline: "正文没有时间轴,时间取模型值",
  factionOverSoft: "势力簿暂时超出软上限",
  merged: "并入",
  banned: "含禁用词",
});

const WORLD = "世界";
const USER_ROOT = "_user";
const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);
const SHEET_ROOT = "角色档案";
const GOAL_ROOT = "近期目标";
const PLACE_ROOT = "地点簿";
const FACTION_ROOT = "势力簿";
const KINDS = new Set(["set", "add", "sub", "del", "put", "rename"]);
const MODEL_LIKE = new Set([SOURCE.MODEL, SOURCE.DIRECTIVE]);
const LEGACY_DEL_SOURCES = new Set([SOURCE.USER, SOURCE.GC, SOURCE.RESET]);
const APPEND_CHECK_SOURCES = new Set([SOURCE.MODEL, SOURCE.DIRECTIVE, SOURCE.GC]);
const STAMP_VALUE_TAIL = /\s?\[\d{1,5}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}\]$/;
const RAW_MAX = 200;

// ------------------------------------------------------------------ 小工具

function clone(v) {
  if (v === undefined) return undefined;
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v));
}

function cpLen(s) {
  return [...String(s ?? "")].length;
}

function clip(s, max) {
  const chars = [...String(s)];
  return chars.length > max ? { text: chars.slice(0, max).join(""), cut: true } : { text: String(s), cut: false };
}

function isMissing(v) {
  return v === undefined || v === null;
}

function textFilled(v) {
  if (isMissing(v)) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

// 两边空白折叠后比较(D2 九 3、D4 六 10);数值与数字文字按字面比较,对象按稳定 JSON
function foldText(v) {
  return String(v).replace(/\s+/g, " ").trim();
}
function sameVal(a, b) {
  if (a === b) return true;
  if (isMissing(a) || isMissing(b)) return false;
  const sa = typeof a === "string" || typeof a === "number" || typeof a === "boolean";
  const sb = typeof b === "string" || typeof b === "number" || typeof b === "boolean";
  if (sa && sb) return typeof a === typeof b ? foldText(a) === foldText(b) : false;
  if (sa || sb) return false;
  return stableJson(a) === stableJson(b);
}

// 列表项的归一比较(去重与"原值已包含"判断)
function normItem(v) {
  if (typeof v === "string" || typeof v === "number") return String(v).normalize("NFKC").replace(/\s+/g, " ").trim();
  return stableJson(v);
}

function noWs(s) {
  return String(s ?? "").normalize("NFKC").replace(/\s+/g, "");
}

function realRows(src) {
  const out = {};
  if (!isPlainObject(src)) return out;
  for (const [k, v] of Object.entries(src)) if (!k.startsWith("_") && isPlainObject(v)) out[k] = v;
  return out;
}

function canonRoot(seg) {
  if (typeof seg !== "string") return seg;
  return Object.hasOwn(ROOT_ALIASES, seg) ? ROOT_ALIASES[seg] : seg;
}

function toKeySet(v) {
  if (v instanceof Set) return new Set([...v].map((x) => (isPlainObject(x) ? x.key : x)));
  if (Array.isArray(v)) return new Set(v.map((x) => (isPlainObject(x) ? x.key : x)).filter((x) => x != null));
  if (v instanceof Map) return new Set(v.keys());
  if (isPlainObject(v)) return new Set(Object.keys(v));
  return new Set();
}

function toMap(v) {
  if (v instanceof Map) return v;
  const m = new Map();
  if (isPlainObject(v)) for (const [k, x] of Object.entries(v)) m.set(k, x);
  return m;
}

function fieldMetaOf(def, name) {
  if (!def || name == null) return null;
  const f = String(name);
  if (isPlainObject(def.fields) && Object.hasOwn(def.fields, f)) return def.fields[f];
  if (isPlainObject(def.toleratedMeta) && Object.hasOwn(def.toleratedMeta, f)) return def.toleratedMeta[f];
  if (def.openField && isOpenLabelName(f)) return def.openField;
  return null;
}

function isOpenLabelName(s) {
  return typeof s === "string" && s.length > 0 && !s.startsWith("_") && cpLen(s) <= 20;
}

function entityKeyOf(root, entity) {
  return encodePathKey([root, entity]);
}

function nowTextOf(working) {
  const raw = working?.[WORLD]?.时间;
  return parseWorldTime(raw) ? normalizeTime(raw).value : null;
}

// ------------------------------------------------------------------ 丢弃与注释

function dropEntry(st, op, code, extra = {}) {
  const info = DROP_CODES[code] ?? dc(code, "value");
  const layer = extra.layer ?? info.layer;
  const policy = layer === "policy";
  let path = extra.path;
  if (path === undefined) {
    if (op?.pathKey) path = op.pathKey;
    else if (Array.isArray(op?.segs)) {
      try {
        path = encodePathKey(op.segs.map(String));
      } catch (_e) {
        path = op.segs.join(".");
      }
    } else path = "";
  }
  const entry = {
    code,
    path: String(path),
    line: Number.isInteger(op?.line) ? op.line : 0,
    raw: typeof op?.raw === "string" ? op.raw.slice(0, RAW_MAX) : "",
    source: op?.source ?? st?.defaultSource ?? SOURCE.MODEL,
    policy,
    counted: !policy,
    detail: extra.detail ?? null,
    layer,
  };
  if (st) {
    st.dropped.push(entry);
    if (layer === "parse") st.invalidCount++;
  }
  return entry;
}

function note(st, what, reason) {
  st.notes.push({ what: String(what ?? ""), reason: String(reason) });
}

// ------------------------------------------------------------------ 入口

function emptyOutput(extra = {}) {
  return {
    ok: false,
    error: null,
    stack: null,
    data: null,
    meta: null,
    changes: [],
    changesVsBase: [],
    dropped: [],
    invalidCount: 0,
    echoCount: 0,
    evicted: [],
    zod: { rolledBack: [], issues: [], failedTwice: false },
    skipWrite: false,
    bumpRev: false,
    warnings: [],
    overlayWrites: [],
    seedConsumed: false,
    ...extra,
  };
}

function safeRun(input, mode) {
  try {
    return runEngine({ ...(isPlainObject(input) ? input : {}), mode });
  } catch (err) {
    return emptyOutput({
      error: String(err?.message ?? err).slice(0, 500),
      stack: String(err?.stack ?? "").slice(0, 1500),
    });
  }
}

// 血统重算(D4 零 1)。EngineInput 见 D0 五(八);另可带:
//  lockOpsOut(meta.buildLockSet 的同名结果,新 $meta 的 lock_ops)、lockSourceMeta 与 skippedSeeds(没给 locks 时
//  引擎自己调 buildLockSet)、parseInvalid 与 parseNotes(ParseResult 的 invalid、notes,一并写进 $meta)。
export function computeExtract(input) {
  return safeRun(input, "extract");
}

// 直接提交(D4 零 2)
export function applyDirect(input) {
  return safeRun(input, "direct");
}

// runner 生成副模型视图用的底座(D5 二 11、D4 零 4):与引擎前置同一实现、同一输入——底座业务视图经 migrateStamps,
// 再以目标槽覆盖层的全部 "#rename" 条目改名(视图里的条目名因此与引擎 working 的键一致,核验遗留 3)。
// 入参同 computeExtract(用到 base、current、seed、registry、activeModules、locks 或 lockSourceMeta 与 skippedSeeds、ctx.round)。
// 返回 {ok, baseData, baseMeta(rows 与 ts 已随改名改键), locks, renameMap, lockOpsOut, R, renameConflicts, warnings}
// baseData 里被锁的路径已换成本楼现值(见 applyLockedValues),视图与引擎 working 看到同一份
export function prepareExtractBase(input) {
  try {
    const st = prelude({ ...(isPlainObject(input) ? input : {}), mode: "extract" });
    const baseMeta = st.baseMeta ? { ...st.baseMeta, rows: st.rows, ts: st.ts, incomplete: st.incomplete } : null;
    return {
      ok: true,
      baseData: st.viewBase ?? st.pre,
      baseMeta,
      locks: st.locks,
      renameMap: st.renameMap,
      lockOpsOut: st.lockOps,
      R: st.R,
      renameConflicts: st.renameConflicts,
      warnings: st.warnings,
    };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 500), stack: String(err?.stack ?? "").slice(0, 1500) };
  }
}

// ------------------------------------------------------------------ 引擎前置(D4 零 4)

function prelude(input) {
  const mode = input.mode === "direct" ? "direct" : "extract";
  const extract = mode === "extract";
  const ctx = isPlainObject(input.ctx) ? input.ctx : {};
  const options = isPlainObject(input.options) ? input.options : {};
  const warnings = [];
  const activeIn = Array.isArray(input.activeModules)
    ? input.activeModules
    : Array.isArray(input.registry?.activeModules)
      ? input.registry.activeModules
      : [];
  const active = new Set(activeIn.filter((m) => MODULE_ROOTS.includes(m)));
  const registry = input.registry ?? buildEffectiveRegistry({ activeModules: [...active] });
  const now = typeof ctx.now === "string" && ctx.now ? ctx.now : new Date().toISOString();

  const current = isPlainObject(input.current) ? input.current : null;
  const curData = current && isPlainObject(current.data) ? current.data : null;
  const curMetaRaw = current ? (isPlainObject(current.meta) ? current.meta : curData?.[META_ROOT]) : null;
  const curTrusted =
    !!current &&
    current.legacy !== true &&
    isPlainObject(curMetaRaw) &&
    typeof curMetaRaw.floor_uid === "string" &&
    curMetaRaw.floor_uid !== "";
  const curMeta = curTrusted ? curMetaRaw : null;

  const baseIn = isPlainObject(input.base) ? input.base : {};
  const baseData = extract
    ? isPlainObject(baseIn.data)
      ? baseIn.data
      : {}
    : curData ?? (isPlainObject(baseIn.data) ? baseIn.data : {});
  const baseMetaRaw = isPlainObject(baseData[META_ROOT]) ? baseData[META_ROOT] : null;
  let baseTrusted;
  if (!extract) baseTrusted = curTrusted;
  else if (typeof baseIn.trusted === "boolean") baseTrusted = baseIn.trusted && !!baseMetaRaw;
  else baseTrusted = !!baseMetaRaw && typeof baseIn.uid === "string" && baseIn.uid !== "" && baseMetaRaw.floor_uid === baseIn.uid;
  const baseMeta = baseTrusted ? baseMetaRaw : null;
  const seed = extract && isPlainObject(input.seed) ? input.seed : null;

  // 轮次:extract 为 ctx.round(runner 以 computeBaseRound(血统底座) + 1 算好);direct 为 current 的 round
  let R;
  if (extract) {
    R = Number.isInteger(ctx.round) ? ctx.round : null;
    if (R === null) {
      R = (Number.isInteger(baseMeta?.round) ? baseMeta.round : 0) + 1;
      warnings.push("round_missing");
    }
  } else if (Number.isInteger(curMeta?.round)) {
    R = curMeta.round;
  } else if (Number.isInteger(ctx.round)) {
    // legacy 快照没有 round:调用方(commit)按 computeBaseRound 补算后经 ctx.round 传入(D4 零 4)
    R = ctx.round;
  } else {
    // 缺了补算的轮次:照常写但报警告,写成 0 会让之后各楼的轮次从头数起(锁到期、近期目标计数、时效戳都受影响)
    R = 0;
    warnings.push("round_missing");
  }

  // working = 底座业务数据的深拷贝(toStatusView,去 $meta)。
  // 直接提交落在 legacy 旧楼上时,不把字段尾部的时效戳剥进时效表:只改目标路径、其余业务字段逐字保留
  // (D10 一 25、二 11 的验收口径;该楼之后作为 v7 楼被抽取或再次直接提交时照常迁移)。调用方可用
  // options.keepInlineStamps 显式指定(true 一律保留,false 一律迁移)
  let working = clone(toStatusView(baseData)) ?? {};
  let ts;
  const keepInline =
    options.keepInlineStamps === true ||
    (options.keepInlineStamps !== false && !extract && !curTrusted && !!curData);
  if (keepInline) {
    ts = isPlainObject(baseMeta?.ts) ? clone(baseMeta.ts) : {};
  } else {
    const mig = migrateStamps(working, baseMeta, registry, R);
    working = mig.data;
    ts = clone(mig.ts);
  }

  const hooks = {};
  for (const m of MODULE_ROOTS) hooks[m] = MODULE_HOOKS[m];

  // rows0:底座 rows 按数据补齐缺省、丢掉数据里没有的行;未启用模块(近期目标除外)原样继承
  const rowsIn = isPlainObject(baseMeta?.rows) ? clone(baseMeta.rows) : {};
  const rows = {};
  for (const [m, v] of Object.entries(rowsIn)) if (!MODULE_ROOTS.includes(m)) rows[m] = v;
  for (const m of MODULE_ROOTS) {
    const src = isPlainObject(rowsIn[m]) ? rowsIn[m] : null;
    if (!active.has(m) && m !== GOAL_ROOT) {
      if (src) rows[m] = src;
      continue;
    }
    const dataRows = realRows(working[m]);
    const out = {};
    for (const key of Object.keys(dataRows)) {
      out[key] = isPlainObject(src?.[key]) ? src[key] : hooks[m].rowSysDefault(R, SOURCE.USER);
    }
    if (Object.keys(out).length || src) rows[m] = out;
  }

  // 锁、改名映射与本槽 lock_ops
  let locks;
  let renameMap;
  let lockOps;
  const lockNotes = [];
  if (input.locks !== undefined && input.locks !== null) {
    locks = pruneExpiredLocks(normalizeLocks(input.locks), R);
    renameMap = input.renameMap !== undefined && input.renameMap !== null
      ? toMap(input.renameMap)
      : buildRenameMap(curMeta?.overlay);
    if (Array.isArray(input.lockOpsOut)) lockOps = clone(input.lockOpsOut);
    else if (curMeta) lockOps = Array.isArray(curMeta.lock_ops) ? clone(curMeta.lock_ops) : [];
    else if (seed) lockOps = buildLockSet({ seed, R }).lockOpsOut;
    else lockOps = [];
  } else {
    const ls = extract
      ? buildLockSet({
          lockSourceMeta: isPlainObject(input.lockSourceMeta) ? input.lockSourceMeta : baseMeta,
          skippedSeeds: Array.isArray(input.skippedSeeds) ? input.skippedSeeds : [],
          ownMeta: curMeta,
          seed: curMeta ? null : seed,
          R,
          overlay: curMeta?.overlay ?? null,
        })
      : buildLockSet({ lockSourceMeta: curMeta, R, overlay: curMeta?.overlay ?? null });
    locks = ls.locks;
    renameMap = input.renameMap !== undefined && input.renameMap !== null ? toMap(input.renameMap) : ls.renameMap;
    lockOps = Array.isArray(input.lockOpsOut)
      ? clone(input.lockOpsOut)
      : extract
        ? ls.lockOpsOut
        : Array.isArray(curMeta?.lock_ops)
          ? clone(curMeta.lock_ops)
          : [];
    lockNotes.push(...ls.notes);
  }
  const renameRev = new Map();
  for (const [oldK, newK] of renameMap) {
    if (!renameRev.has(newK)) renameRev.set(newK, []);
    renameRev.get(newK).push(oldK);
  }

  const identity = isPlainObject(ctx.identity) ? ctx.identity : {};
  let floorUid = identity.floorUid ?? curMeta?.floor_uid ?? seed?.floor_uid ?? null;
  if (!floorUid) {
    floorUid = newFloorUid();
    warnings.push("floor_uid_generated");
  }
  const metaSkel = inheritMeta(baseMeta, curMeta, {
    R,
    locks,
    lockOps,
    identity: { ...identity, floorUid },
    seed,
    now,
    keepRunInfo: !extract,
    runInfoFrom: !extract && !curTrusted && isPlainObject(curMetaRaw) ? curMetaRaw : null,
  });
  if (!extract && identity.baseUid === undefined) metaSkel.base_uid = curMeta?.base_uid ?? null;
  if (extract && identity.baseUid === undefined) metaSkel.base_uid = baseTrusted ? baseMeta.floor_uid : baseIn.uid ?? null;

  const st = {
    mode,
    extract,
    direct: !extract,
    purpose: input.purpose ?? (extract ? "auto" : "user"),
    ctx,
    options,
    registry,
    active,
    R,
    now,
    warnings,
    identity,
    input,
    current,
    curData,
    curMeta,
    curTrusted,
    baseData,
    baseMeta,
    baseTrusted,
    seed,
    working,
    pre: null,
    ts,
    rows,
    incomplete: isPlainObject(baseMeta?.incomplete) ? clone(baseMeta.incomplete) : {},
    evictedIn: isPlainObject(baseMeta?.evicted) ? clone(baseMeta.evicted) : {},
    pendingDelete: Array.isArray(baseMeta?.pending_delete) ? clone(baseMeta.pending_delete) : [],
    locks,
    lockOps,
    overlay: isPlainObject(curMeta?.overlay) ? clone(curMeta.overlay) : {},
    oplog: Array.isArray(curMeta?.oplog) ? clone(curMeta.oplog) : [],
    origin: metaSkel.origin,
    metaSkel,
    renameMap,
    renameRev,
    userWill: new Set(),
    dropped: [],
    notes: [...lockNotes],
    renameChanges: [],
    renames: [],
    renameConflicts: [],
    srcMap: new Map(),
    writtenPaths: new Set(),
    echoCount: 0,
    invalidCount: 0,
    counts: { converted: 0 },
    touched: new Map(),
    touchedEntities: new Set(),
    touchedFieldKeys: new Set(),
    newKeys: new Map(),
    newSrc: new Map(),
    createdEntities: new Set(),
    deletedEntities: new Set(),
    retiredThisRound: new Set(),
    evictedNow: [],
    newItems: new Map(),
    newItemSubs: new WeakMap(),
    newDebtItems: [],
    lateItemOverlay: [],
    trackers: new Map(),
    newRefSeq: 0,
    overlayWrites: new Set(),
    overlayItemRefs: new Map(),
    pendingAddOverlay: [],
    incompleteNow: new Set(),
    oplogOps: new Map(),
    superseded: [],
    promoteOrder: [],
    incidents: [],
    goalStats: { modelWrites: 0, rejected: 0 },
    hooks,
    defaultSource: extract ? SOURCE.MODEL : SOURCE.USER,
    timeByCode: false,
    keepInline,
    preDeleted: new Set(),
    consumedEvicted: new Set(),
    renameAliasAdds: new Map(),
  };

  // 改名先行(只 extract;核验遗留 3):目标槽覆盖层里的全部 "#rename" 条目先应用到底座副本上
  if (extract && curMeta) {
    const entries = renameEntriesOf(curMeta.overlay);
    if (entries.length) {
      preDeleteRenameTargets(st, entries);
      const aliasAdds = pendingRenameAliases(st.working, entries);
      const res = applyRenames(st.working, entries, {
        ts: st.ts,
        rows: st.rows,
        incomplete: st.incomplete,
        pendingDelete: st.pendingDelete,
        activeModules: [...active],
      });
      st.working = res.data;
      st.ts = res.ts;
      st.rows = res.rows;
      st.incomplete = res.incomplete;
      st.pendingDelete = res.pendingDelete;
      for (const a of res.applied) {
        if (MODULE_ROOTS.includes(a.root)) st.userWill.add(entityKeyOf(a.root, a.to));
        else st.userWill.add(a.k);
        st.renameChanges.push({ k: entityKeyOf(a.root, a.from), kind: "rename", before: a.from, after: a.to, src: a.src });
        // 改名目标上的删除标记必然早于改名(改名要求目标名空着;改名来的条目被删时改名条目随之撤掉),它删的是
        // 之前占着这个名字的条目,不是改名来的这一个:阶段 7 不再执行(底座里没有该名、或原条目正被本组另一条
        // 改走时,上面没有先删,这里只登记)
        const tk = entityKeyOf(a.root, a.to);
        if (isEntityDelMarker(curMeta.overlay[tk]) && !st.preDeleted.has(tk)) {
          st.preDeleted.add(tk);
          st.userWill.add(tk);
        }
        const lk = encodePathKey([a.root, a.to, "别称"]);
        const names = aliasAdds.get(`${a.root}\u0000${a.from}\u0000${a.to}`);
        if (names?.length) st.renameAliasAdds.set(lk, new Set(names.map((n) => itemToken(n))));
      }
      // 在本楼新建(底座里没有)又改了名的条目:两个名字在底座里都不存在,条目由覆盖层里新名下的条目重建,
      // 不算冲突(否则每次重提取都白记一条 overlay_conflict)
      st.renameConflicts = res.conflicts.filter((c) => {
        if (c.reason !== "none_exist") return true;
        const nk = entityKeyOf(c.root, c.to);
        return !Object.keys(curMeta.overlay).some((k) => k.startsWith(nk + "."));
      });
      // 被先删掉的目标名现在由改名来的条目占着,它已不是"被删的条目"
      for (const ek of st.preDeleted) {
        const d = decodePathKey(ek);
        if (isPlainObject(st.working[d.segs[0]]) && Object.hasOwn(st.working[d.segs[0]], d.segs[1])) st.deletedEntities.delete(ek);
      }
    }
  }

  st.pre = clone(st.working);
  // 被锁的路径换成本楼现值(只 extract)。pre 保持血统底座原样:changes_src、时效表与在场派生仍按"这一轮
  // 由谁、从什么改成什么"计算,与第一次抽取时一致;视图用换过值的这一份
  st.lockSrc = lockValueSource(st);
  st.lockPatched = new Set();
  st.lockValuePaths = new Set();
  if (st.lockSrc) applyLockedValues(st, "early");
  st.viewBase = st.lockPatched.size ? clone(st.working) : st.pre;
  st.aliasIndex = buildAliasIndex(st.working);
  return st;
}

// ------------------------------------------------------------------ 锁住的路径以本楼现值为准(extract)
// 血统重算以前一楼为底座,锁只挡非"你"来源的写入。锁住的若是本楼由模型写出、与底座不同的值,重提取(续写后
// 的重抽、手动同步、过期补跑)会把它静默改回前一楼的值,锁着又改不回来;swipe、regenerate 的新格经种子继承锁
// 时同样会被冻结成底座值。所以 extract 时被锁的路径(字段、子字段、列表项、条目、整根)先换成本楼现值:
// 目标格有可信自有快照取它;只有 swipe、regenerate 种子时取种子里记下的来源格锁定值(lock_vals)。
// 换值分两次:容器此刻就在的,在视图生成与变更应用之前换上,视图与引擎看到同一份,模型对它的改写照常记
// locked;字典区条目还不在的字段锁(本楼由模型新建、又锁了其中一个字段的条目),等阶段 7 之后条目由本轮
// 变更或覆盖层建出时再换上,建不出就不凭空建条目。整条目与整根:自有快照来源照样建出(本楼现状就有它);
// 种子来源不建(新回复未必出现这个条目,也可能是来源格改过名的条目)。
const SOURCE_BY_CODE = Object.freeze(Object.fromEntries(Object.entries(SRC_CODES).map(([s, c]) => [c, s])));

function lockValueSource(st) {
  if (!st.extract || !Object.keys(st.locks).length) return null;
  // 本楼最后一次是 v6 写的(同一正文上重写,$meta.pipeline 被改成 v6):v6 不认锁,本楼现值未必是锁住时的值,
  // 这时退回以血统底座为准(D0 六 3 的既有口径)
  if (st.curMeta?.pipeline === "v6") return null;
  if (st.curMeta && isPlainObject(st.curData)) {
    const view = st.keepInline
      ? clone(toStatusView(st.curData))
      : migrateStamps(clone(toStatusView(st.curData)), null, st.registry, st.R).data;
    return {
      kind: "current",
      read: (_k, segs, item) => readLockedAt(view, segs, item),
      changesSrc: isPlainObject(st.curMeta.changes_src) ? st.curMeta.changes_src : {},
    };
  }
  const seed = st.seed;
  if (!st.curMeta && isPlainObject(seed) && (seed.kind === "swipe" || seed.kind === "regenerate") && isPlainObject(seed.lock_vals)) {
    // 种子记的是来源格 toStatusView 的原样(v6 写的旧楼可能带内联尾戳):与本楼现值同一口径,先按路径拼成一份
    // 视图剥掉尾戳再取值;列表项锁的值原样(尾戳只在字段值上)
    const flat = {};
    const byPath = new Set();
    for (const [k, e] of Object.entries(seed.lock_vals)) {
      if (!isPlainObject(e) || e.found !== true) continue;
      const d = decodePathKey(k);
      if (d.item || d.entityOp || !d.segs.length) continue;
      setAt(flat, d.segs, clone(e.v));
      byPath.add(k);
    }
    const clean = st.keepInline || !byPath.size ? flat : migrateStamps(flat, null, st.registry, st.R).data;
    return {
      kind: "seed",
      read: (k) => {
        const e = seed.lock_vals[k];
        if (!isPlainObject(e) || typeof e.found !== "boolean") return null;
        if (!e.found) return { found: false };
        if (byPath.has(k)) {
          const g = getAt(clean, decodePathKey(k).segs);
          if (g.found) return { found: true, value: clone(g.value) };
        }
        return { found: true, value: clone(e.v) };
      },
      changesSrc: {},
    };
  }
  return null;
}

// 读锁定路径的值:{found, value};列表项锁按项引用(token 或 token~序号)在列表里找那一项
function readLockedAt(view, segs, item) {
  if (!item) {
    const g = getAt(view, segs);
    return g.found && g.value !== undefined ? { found: true, value: clone(g.value) } : { found: false };
  }
  if (item.kind !== "t") return null;
  const list = getAt(view, segs.slice(0, item.atSeg + 1));
  if (!list.found || !Array.isArray(list.value)) return { found: false };
  const at = itemRefs(list.value).findIndex((r) => r.ref === String(item.id));
  return at >= 0 ? { found: true, value: clone(list.value[at]) } : { found: false };
}

// 锁键换成 working 里的写法:根名归一;条目是改名前的旧名、旧名在 working 里空着时换成新名
function lockSegsInWorking(st, dec) {
  const segs = [...dec.segs];
  if (!segs.length) return segs;
  segs[0] = canonRoot(segs[0]);
  if (segs.length >= 2) {
    const nk = st.renameMap.get(entityKeyOf(segs[0], segs[1]));
    const grp = st.working?.[segs[0]];
    if (nk && !(isPlainObject(grp) && Object.hasOwn(grp, segs[1]))) segs[1] = decodePathKey(nk).segs[1] ?? segs[1];
  }
  return segs;
}

function applyLockedValues(st, phase) {
  const src = st.lockSrc;
  if (!src) return;
  for (const k of Object.keys(st.locks)) {
    if (st.lockPatched.has(k)) continue;
    const dec = decodePathKey(k);
    if (dec.entityOp || !dec.segs.length) continue;
    if (dec.item && dec.item.kind !== "t") continue;
    const segs = lockSegsInWorking(st, dec);
    const root = segs[0];
    if (root === GOAL_ROOT || isSystemRootKey(root)) continue; // 近期目标没有锁;系统根不是业务数据
    if (MODULE_ROOTS.includes(root) && !st.active.has(root)) continue;
    const got = src.kind === "current" ? src.read(k, segs, dec.item) : src.read(k);
    if (!got) continue;
    const dict = getModuleDef(root, st.registry)?.kind === "entity_dict";
    const targetSegs = dec.item ? segs.slice(0, dec.item.atSeg + 1) : segs;
    // 字典区:条目以下的路径要条目已在;条目、整根本身按来源决定能不能建
    if (dict && targetSegs.length >= 3) {
      const ent = st.working?.[root]?.[segs[1]];
      if (!isPlainObject(ent)) {
        if (phase === "late") st.lockPatched.add(k);
        continue; // 早一次:留给阶段 7 之后;晚一次:条目仍不在,不凭空建
      }
    } else if (src.kind === "seed" && (targetSegs.length === 1 || (dict && targetSegs.length === 2))) {
      if (!getAt(st.working, targetSegs).found) {
        st.lockPatched.add(k);
        continue;
      }
    }
    st.lockPatched.add(k);
    const before = getAt(st.working, targetSegs);
    // 这条路径此刻持有本楼现值(换上或本来就相同):改名先行追加的旧名在其中的位置已是本楼的样子,重放不再挪动
    if (!dec.item && got.found) st.lockValuePaths.add(encodePathKey(targetSegs));
    if (dec.item) {
      if (!got.found) continue; // 列表项不在本楼现状里:不去删 working 里的同值项(可能是底座原有的另一项)
      const list = before.found && Array.isArray(before.value) ? before.value : null;
      const token = itemToken(got.value);
      const want = Number(String(dec.item.id).split("~")[1]) || 1;
      const have = list ? list.filter((x) => itemToken(x) === token).length : 0;
      if (have >= want) continue;
      const next = list ? [...list] : [];
      for (let i = have; i < want; i++) next.push(clone(got.value));
      setAt(st.working, targetSegs, next);
    } else if (got.found) {
      if (before.found && sameVal(before.value, got.value)) continue;
      setAt(st.working, targetSegs, got.value);
    } else {
      // 本楼现状里没有这条路径:整条目与整根不在这里删(条目删除有退场、级联等规则,交给覆盖层重放)
      if (!before.found || targetSegs.length === 1 || (dict && targetSegs.length === 2)) continue;
      unsetAt(st.working, targetSegs);
    }
    adoptLockSrc(st, targetSegs, src);
    if (MODULE_ROOTS.includes(root) && segs.length >= 2) {
      if (!st.touched.has(root)) st.touched.set(root, new Set());
      st.touched.get(root).add(segs[1]);
    }
  }
}

// 换上的值沿用本楼 changes_src 里的来源(它是这一楼由谁写出的),否则 changes_src 会把它记成代码写入
function adoptLockSrc(st, segs, src) {
  const pk = encodePathKey(segs);
  let hit = false;
  for (const [k, code] of Object.entries(src.changesSrc)) {
    const s = SOURCE_BY_CODE[code];
    if (!s) continue;
    if (k === pk || k.startsWith(pk + ".") || k.startsWith(pk + "#")) {
      st.srcMap.set(k, s);
      hit = true;
    }
  }
  if (hit) return;
  for (const [k, code] of Object.entries(src.changesSrc)) {
    const s = SOURCE_BY_CODE[code];
    if (s && pk.startsWith(k + ".")) {
      st.srcMap.set(pk, s);
      return;
    }
  }
}

// 改名先行会追加进 别称 的旧名(条目 别称 里原来没有的):按 根、旧名、新名 分组。直接提交时这些旧名是在改名
// 那一刻追加到列表末尾的,排在更早新增的项之后;改名先行却把它们加在底座列表末尾、早于覆盖层新增项。阶段 7
// 重放到对应的 "#add:" 条目时据此把它挪回覆盖层里的先后位置(核验意见,别称顺序与直接提交一致)
function pendingRenameAliases(working, entries) {
  const out = new Map();
  for (const e of mergeRenameEntries(entries)) {
    if (!CHAR_GROUPS.includes(e.root) || !Array.isArray(e.aliasNames) || !e.aliasNames.length) continue;
    const ent = working?.[e.root]?.[e.from];
    if (!isPlainObject(ent)) continue;
    const cur = Array.isArray(ent.别称) ? ent.别称 : typeof ent.别称 === "string" && ent.别称.trim() ? [ent.别称] : [];
    const has = (n) => cur.some((x) => typeof x === "string" && x.trim() === n.trim());
    const names = e.aliasNames.filter((n) => typeof n === "string" && !has(n));
    if (names.length) out.set(`${e.root}\u0000${e.from}\u0000${e.to}`, names);
  }
  return out;
}

function isEntityDelMarker(e) {
  return isPlainObject(e) && e.del === true;
}

// 先删后改名(同一楼里你先删掉 T,再把 F 改名为 T):覆盖层里有 T 的条目删除标记、又有改到 T 的改名。底座里
// 还有原来的 T,改名先行会判两键并存;所以在改名先行之前先执行这条删除标记(阶段 7 不再重复执行),
// 结果与直接提交时一致:原 T 没了,F 以 T 为名(核验意见)。T 本身正被本组另一条改名改走、或底座里没有 T 时
// 不需要删;这类目标在改名成功后由 prelude 登记,阶段 7 同样跳过
function preDeleteRenameTargets(st, entries) {
  const overlay = st.curMeta?.overlay;
  if (!isPlainObject(overlay)) return;
  const merged = mergeRenameEntries(entries);
  const froms = new Set(merged.map((e) => entityKeyOf(e.root, e.from)));
  for (const e of merged) {
    if (MODULE_ROOTS.includes(e.root) && !st.active.has(e.root)) continue;
    const tk = entityKeyOf(e.root, e.to);
    if (!isEntityDelMarker(overlay[tk]) || froms.has(tk) || st.preDeleted.has(tk)) continue;
    const grp = st.working[e.root];
    if (!isPlainObject(grp) || !Object.hasOwn(grp, e.to)) continue;
    const before = clone(grp[e.to]);
    applyEntityDel(st, fakeRop(st, [e.root, e.to], "del", overlay[tk].src));
    // 这个名字马上由改名来的条目占用:删除本身不算对它的"触及",来源表也不留条目级来源
    st.touched.get(e.root)?.delete(e.to);
    st.touchedEntities.delete(tk);
    st.touchedFieldKeys.delete(tk);
    st.writtenPaths.delete(tk);
    st.srcMap.delete(tk);
    st.preDeleted.add(tk);
    st.userWill.add(tk);
    st.renameChanges.push({ k: tk, kind: "del", before, after: null, src: overlay[tk].src ?? SOURCE.USER });
  }
}

// 别称 → [{group, name}](改名先行之后建立;同一别称指向多人时不唯一)
function buildAliasIndex(working) {
  const idx = new Map();
  for (const g of CHAR_GROUPS) {
    const grp = working?.[g];
    if (!isPlainObject(grp)) continue;
    for (const [name, ent] of Object.entries(grp)) {
      const list = isPlainObject(ent) && Array.isArray(ent.别称) ? ent.别称 : [];
      for (const a of list) {
        if (typeof a !== "string") continue;
        const s = a.trim();
        if (!s || s === name) continue;
        if (!idx.has(s)) idx.set(s, []);
        const arr = idx.get(s);
        if (!arr.some((x) => x.group === g && x.name === name)) arr.push({ group: g, name });
      }
    }
  }
  return idx;
}

// ------------------------------------------------------------------ 整值写法展开

// 根或条目的整值替换(差分与展平在形态不符时会产生)展开为逐字段变更,之后一律按字段解析
function expandOps(ops) {
  const out = [];
  for (const op of ops) {
    if (!isPlainObject(op)) continue;
    if (op.kind === "put" && isPlainObject(op.value) && Array.isArray(op.segs) && !op.item) {
      const root = canonRoot(op.segs[0]);
      const def = getModuleDef(root);
      if (def && op.segs.length === 1 && def.kind === "singleton") {
        for (const [f, v] of Object.entries(op.value)) out.push(fieldOp(op, [root, f], v));
        continue;
      }
      if (def && op.segs.length === 1 && def.kind === "entity_dict") {
        for (const [e, ev] of Object.entries(op.value)) {
          if (ev === null) out.push({ ...op, kind: "del", segs: [root, e], value: null });
          else if (isPlainObject(ev)) for (const [f, v] of Object.entries(ev)) out.push(fieldOp(op, [root, e, f], v));
          else out.push({ ...op, segs: [root, e], value: ev });
        }
        continue;
      }
      if (def && op.segs.length === 2 && def.kind === "entity_dict") {
        for (const [f, v] of Object.entries(op.value)) out.push(fieldOp(op, [root, op.segs[1], f], v));
        continue;
      }
    }
    out.push(op);
  }
  return out;
}

function fieldOp(op, segs, v) {
  if (v === null) return { ...op, kind: "del", segs, value: null };
  const scalar = typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  return { ...op, kind: scalar ? "set" : "put", segs, value: v };
}

// ------------------------------------------------------------------ 阶段 2 路径解析(D4 二)

// env:{working, registry, viewMap, aliasIndex, renameMap, userNames, source, purpose, moduleInitTarget, activeModules}
// 返回 {rops, invalid, dropped, notes}:invalid 为路径解析层无效行(计入整次失败判定),dropped 为本阶段产生的
// 其他层丢弃(下划线键、兼容槽、主角写进角色区、目标不存在、行键过长、超出初始化范围)
export function resolveOps(ops, env = {}) {
  const st = {
    working: isPlainObject(env.working) ? env.working : {},
    registry: env.registry ?? buildEffectiveRegistry({ activeModules: env.activeModules ?? [] }),
    dropped: [],
    notes: [],
    invalidCount: 0,
    defaultSource: env.source ?? SOURCE.MODEL,
  };
  const renameMap = env.renameMap ? toMap(env.renameMap) : new Map();
  const renameRev = new Map();
  for (const [o, n] of renameMap) {
    if (!renameRev.has(n)) renameRev.set(n, []);
    renameRev.get(n).push(o);
  }
  const rctx = {
    working: st.working,
    registry: st.registry,
    viewMap: env.viewMap ?? null,
    aliasIndex: env.aliasIndex ?? buildAliasIndex(st.working),
    renameMap,
    renameRev,
    userNames: Array.isArray(env.userNames) ? env.userNames : [],
    purpose: env.purpose ?? "auto",
    moduleInitTarget: env.moduleInitTarget ?? null,
  };
  const rops = resolveAll(st, expandOps(Array.isArray(ops) ? ops : []), rctx);
  const invalid = st.dropped.filter((d) => d.layer === "parse");
  const dropped = st.dropped.filter((d) => d.layer !== "parse");
  return { rops, invalid, dropped, notes: st.notes };
}

function resolveAll(st, ops, rctx) {
  const rops = [];
  const pendingNew = new Set();
  ops.forEach((op, i) => {
    const r = resolveOne(st, op, rctx, pendingNew);
    if (r) {
      r.seq = i;
      rops.push(r);
    }
  });
  return rops;
}

function userNameSet(names) {
  const s = new Set(["_user"]);
  for (const n of names) if (typeof n === "string" && n.trim()) s.add(n.trim());
  return s;
}

function entityExists(working, root, name, pendingNew) {
  const grp = working?.[root];
  return (isPlainObject(grp) && Object.hasOwn(grp, name) && isPlainObject(grp[name])) || pendingNew.has(entityKeyOf(root, name));
}

// 角色区条目名解析顺序(D4 二 4):本组精确 → 另一组精确(改道)→ 改名映射(改道)→ 别称唯一(改道)→
// 主角名(user_as_char)→ 新条目
function resolveCharName(root, name, rctx, pendingNew) {
  const other = root === CHAR_GROUPS[0] ? CHAR_GROUPS[1] : CHAR_GROUPS[0];
  if (entityExists(rctx.working, root, name, pendingNew)) return { group: root, name, exists: true };
  if (entityExists(rctx.working, other, name, pendingNew)) return { group: other, name, exists: true, note: NOTE_REASONS.crossGroup };
  for (const g of [root, other]) {
    const target = rctx.renameMap.get(entityKeyOf(g, name));
    if (target) {
      const dec = decodePathKey(target);
      if (dec.segs.length === 2 && CHAR_GROUPS.includes(dec.segs[0])) {
        return {
          group: dec.segs[0],
          name: dec.segs[1],
          exists: entityExists(rctx.working, dec.segs[0], dec.segs[1], pendingNew),
          note: NOTE_REASONS.renameRoute,
        };
      }
    }
  }
  const owners = rctx.aliasIndex.get(String(name).trim());
  if (owners && owners.length === 1) {
    return { group: owners[0].group, name: owners[0].name, exists: true, note: NOTE_REASONS.aliasRoute };
  }
  if (userNameSet(rctx.userNames).has(String(name).trim())) return { userAsChar: true };
  return { group: root, name, exists: false };
}

function resolveOne(st, opIn, rctx, pendingNew) {
  const op = { ...opIn, flags: isPlainObject(opIn.flags) ? { ...opIn.flags } : {} };
  op.source = op.source ?? st.defaultSource;
  const drop = (code, extra) => {
    dropEntry(st, op, code, extra);
    return null;
  };
  if (typeof op.flags.invalid === "string" && op.flags.invalid) return drop(op.flags.invalid);
  if (!KINDS.has(op.kind)) return drop("bad_syntax");
  const segsIn = Array.isArray(op.segs) ? op.segs.map((s) => String(s ?? "")) : [];
  if (!segsIn.length || segsIn.some((s) => s === "")) return drop("bad_path");
  const root = canonRoot(segsIn[0]);
  const reg = rctx.registry;
  const def = typeof root === "string" && !isSystemRootKey(root) ? getModuleDef(root, reg) : null;
  const source = op.source;
  const cleanupDel = rctx.purpose === "cleanup" && op.kind === "del";

  if (!def) {
    if ((source === SOURCE.GC || source === SOURCE.USER) && op.kind === "del" && segsIn.length === 1 && !op.item &&
        !isSystemRootKey(root)) {
      return baseRop(op, { root, segs: [root], level: "root", strangeRoot: true });
    }
    return drop("unknown_root");
  }
  // 模块初始化越界(D4 二 6、十八"只放行目标模块根的行"):放在一切提前返回之前,条目级与根级删除同样拦下。
  // 角色跨组改道只在两组角色之间、簿册改名改道不出本根,所以按归一后的根判定即可
  if (rctx.purpose === "module_init" && rctx.moduleInitTarget && root !== rctx.moduleInitTarget) {
    return drop("超出初始化范围", { path: encodePathKey([root, ...segsIn.slice(1)]) });
  }
  if (def.kind === "compat") return drop("compat_slot");
  for (let i = 1; i < segsIn.length; i++) {
    if (segsIn[i].startsWith("_") && !cleanupDel) return drop("underscore_key");
  }

  const isDict = def.kind === "entity_dict";
  const segs = [root, ...segsIn.slice(1)];
  if (segs.length === 1) {
    if (op.item) return drop("bad_item_ref");
    if (op.kind === "del") return finishRop(st, op, rctx, { root, def, segs, level: "root" });
    return drop("bad_path");
  }

  let entity = null;
  let isNewEntity = false;
  let fieldIdx = 1;
  let group = null;
  if (isDict) {
    let name = segs[1];
    if (CHAR_GROUPS.includes(root)) {
      const r = resolveCharName(root, name, rctx, pendingNew);
      if (r.userAsChar) return drop("user_as_char");
      if (r.note) st.notes.push({ what: encodePathKey([root, name]), reason: r.note });
      segs[0] = r.group;
      segs[1] = r.name;
      name = r.name;
      group = r.group;
      isNewEntity = !r.exists;
    } else if (root === SHEET_ROOT) {
      isNewEntity = !entityExists(rctx.working, root, name, pendingNew);
      group = null;
    } else {
      group = root;
      if (!entityExists(rctx.working, root, name, pendingNew)) {
        const target = rctx.renameMap.get(entityKeyOf(root, name));
        const dec = target ? decodePathKey(target) : null;
        if (dec && dec.segs.length === 2 && dec.segs[0] === root) {
          st.notes.push({ what: encodePathKey([root, name]), reason: NOTE_REASONS.renameRoute });
          segs[1] = dec.segs[1];
          name = dec.segs[1];
          isNewEntity = !entityExists(rctx.working, root, name, pendingNew);
        } else {
          isNewEntity = true;
        }
      }
    }
    entity = name;
    fieldIdx = 2;
    const rootNow = segs[0];
    const defNow = getModuleDef(rootNow, reg);
    if (segs.length === 2) {
      if (op.item) return drop("bad_item_ref");
      if (op.kind === "del") {
        if (isNewEntity) return drop("target_missing", { path: entityKeyOf(rootNow, name) });
        return finishRop(st, op, rctx, { root: rootNow, def: defNow, segs, entity, group, level: "entity", isNewEntity });
      }
      if (op.kind === "rename") {
        if (isNewEntity) return drop("target_missing", { path: entityKeyOf(rootNow, name) });
        return finishRop(st, op, rctx, { root: rootNow, def: defNow, segs, entity, group, level: "entity", isNewEntity });
      }
      return drop("bad_path");
    }
    if (isNewEntity) {
      if (op.kind === "del" || op.kind === "sub") return drop("target_missing", { path: entityKeyOf(rootNow, name) });
      const ek = defNow.entityKey;
      if (defNow.isModule && ek?.rejectOver && cpLen(name) > ek.rejectOver) {
        return drop("行键过长", { path: entityKeyOf(rootNow, name) });
      }
    }
  }
  if (op.kind === "rename") return drop("bad_path");

  const rootNow = segs[0];
  const defNow = getModuleDef(rootNow, reg);
  const field = segs[fieldIdx];
  const meta = fieldMetaOf(defNow, field);
  const rest = segs.slice(fieldIdx + 1);
  if (!meta) {
    if (op.kind === "del" && LEGACY_DEL_SOURCES.has(source) && rest.length === 0 && !op.item) {
      return finishRop(st, op, rctx, {
        root: rootNow, def: defNow, segs, entity, group, field, level: "field", legacyField: true, isNewEntity,
      });
    }
    return drop("unknown_field");
  }

  // 项引用(D4 二 5)
  let itemMark = null;
  let kind = op.kind;
  let item = op.item;
  if (item) {
    if (!isPlainObject(item) || item.atSeg !== fieldIdx) return drop("bad_item_ref");
    if (meta.type !== "list_text" && meta.type !== "list_obj") return drop("bad_item_ref");
    const listSegs = segs.slice(0, fieldIdx + 1);
    if (item.kind === undefined && item.n !== undefined) {
      if (!MODEL_LIKE.has(source)) return drop("bad_item_ref");
      const n = Number(item.n);
      if (!Number.isInteger(n) || n < 1) return drop("bad_item_ref");
      const { entries, maxN } = viewListEntries(rctx, listSegs, opIn.segs, isNewEntity);
      if (n <= maxN) {
        const e = entries.find((x) => x.n === n);
        if (!e) return drop("bad_item_ref");
        itemMark = { atSeg: fieldIdx, kind: "t", id: String(e.ref) };
      } else if (meta.type === "list_obj") {
        itemMark = { atSeg: fieldIdx, kind: "new", id: String(n) };
      } else if (kind === "set" || kind === "add") {
        kind = "add";
        itemMark = null;
      } else {
        return drop("bad_item_ref");
      }
    } else if (item.kind === "t" || item.kind === "new" || item.kind === "add") {
      itemMark = { atSeg: fieldIdx, kind: item.kind, id: String(item.id ?? "") };
      if (!itemMark.id) return drop("bad_item_ref");
    } else {
      return drop("bad_item_ref");
    }
  }

  // 字段结构(D4 二 3、4)
  let sub = null;
  let subMeta = null;
  let level;
  let legacySub = false;
  if (meta.type === "obj") {
    if (rest.length === 0) level = "field";
    else if (rest.length === 1) {
      sub = rest[0];
      subMeta = isPlainObject(meta.sub) && Object.hasOwn(meta.sub, sub) ? meta.sub[sub] : null;
      // 对象字段里的旧子键(含下划线键):同样只放行 你、GC、重置 的删除
      if (!subMeta) {
        if (op.kind !== "del" || !LEGACY_DEL_SOURCES.has(source)) return drop("unknown_field");
        legacySub = true;
      }
      level = "sub";
    } else return drop("bad_path");
  } else if (meta.type === "list_obj") {
    if (itemMark) {
      if (rest.length === 0) level = "item";
      else if (rest.length === 1) {
        sub = rest[0];
        subMeta = isPlainObject(meta.sub) && Object.hasOwn(meta.sub, sub) ? meta.sub[sub] : null;
        if (!subMeta) return drop("unknown_field");
        level = "itemSub";
      } else return drop("bad_path");
    } else {
      if (rest.length) return drop("bad_path");
      level = "field";
    }
  } else if (meta.type === "list_text") {
    if (rest.length) return drop("bad_path");
    level = itemMark ? "item" : "field";
  } else {
    if (rest.length) return drop("bad_path");
    level = "field";
  }

  const rop = finishRop(st, { ...op, kind }, rctx, {
    root: rootNow, def: defNow, segs, entity, group, field, sub, meta, subMeta, itemMark, level, isNewEntity,
    legacyField: legacySub,
  });
  if (rop && isNewEntity && entity !== null && (kind === "set" || kind === "add" || kind === "put")) {
    pendingNew.add(entityKeyOf(rootNow, entity));
  }
  return rop;
}

// 本次视图里这个列表的编号表;没有 viewMap 时按当前数据现编(与视图同一口径:值为空的项不编号)
function viewListEntries(rctx, listSegs, rawSegs, isNewEntity) {
  const vm = rctx.viewMap;
  if (vm && vm.lists instanceof Map) {
    const keys = [encodePathKey(listSegs)];
    if (Array.isArray(rawSegs)) {
      try {
        keys.push(encodePathKey([canonRoot(String(rawSegs[0])), ...rawSegs.slice(1, listSegs.length).map(String)]));
      } catch (_e) {
        /* 原始段编码失败时只按解析后的段查 */
      }
    }
    for (const k of keys) {
      if (vm.lists.has(k)) {
        const entries = vm.lists.get(k) ?? [];
        const maxN = vm.maxN instanceof Map && vm.maxN.has(k) ? vm.maxN.get(k) : entries.length;
        return { entries, maxN };
      }
    }
    return { entries: [], maxN: 0 };
  }
  if (isNewEntity) return { entries: [], maxN: 0 };
  const r = getAt(rctx.working, listSegs);
  const list = r.found && Array.isArray(r.value) ? r.value : [];
  const refs = itemRefs(list);
  const entries = [];
  list.forEach((v, i) => {
    if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return;
    entries.push({ n: entries.length + 1, ref: refs[i].ref, token: refs[i].token, value: v });
  });
  return { entries, maxN: entries.length };
}

function baseRop(op, parts) {
  return {
    ...op,
    segs: parts.segs,
    root: parts.root,
    group: null,
    entity: null,
    field: null,
    sub: null,
    meta: null,
    subMeta: null,
    itemMark: null,
    level: parts.level,
    isNewEntity: false,
    isNewItem: false,
    strangeRoot: !!parts.strangeRoot,
    legacyField: false,
    pathKey: encodePathKey(parts.segs),
    lockKeys: [encodePathKey([parts.root])],
    fieldKey: encodePathKey(parts.segs),
    entityKey: null,
  };
}

// 生成 ResolvedOp(D4 二 7、8):锁键含本条路径键、所在列表项锁键(#t: 加 itemToken 本体)、字段键、条目键、根键;
// 条目键是改名映射的目标时,旧条目键构成的对应键一并加入(继承来的锁可能仍以旧键记录)
function finishRop(st, op, rctx, p) {
  const segs = p.segs;
  const root = p.root;
  const entityKey = p.entity !== null && p.entity !== undefined ? entityKeyOf(root, p.entity) : null;
  const fieldDepth = p.field !== undefined && p.field !== null ? (entityKey ? 3 : 2) : segs.length;
  const fieldSegs = segs.slice(0, fieldDepth);
  const fieldKey = encodePathKey(fieldSegs);
  const itemMark = p.itemMark ?? null;
  const pathKey = encodePathKey(segs, itemMark);
  const keys = new Set([encodePathKey([root])]);
  if (entityKey) keys.add(entityKey);
  if (p.field !== undefined && p.field !== null) keys.add(fieldKey);
  if (p.sub !== null && p.sub !== undefined && !itemMark) keys.add(encodePathKey([...fieldSegs, p.sub]));
  if (itemMark && itemMark.kind === "t") {
    const token = String(itemMark.id).split("~")[0];
    const ids = token === itemMark.id ? [token] : [token, itemMark.id];
    for (const id of ids) {
      const mark = { atSeg: fieldDepth - 1, kind: "t", id };
      keys.add(encodePathKey(fieldSegs, mark));
      if (p.sub) keys.add(encodePathKey([...fieldSegs, p.sub], mark));
    }
  }
  keys.add(pathKey);
  if (entityKey && rctx.renameRev?.has(entityKey)) {
    for (const oldK of liveOldKeys(rctx.renameRev, rctx.working, entityKey)) {
      for (const k of [...keys]) {
        if (k === entityKey) keys.add(oldK);
        else if (k.startsWith(entityKey + ".") || k.startsWith(entityKey + "#")) keys.add(oldK + k.slice(entityKey.length));
      }
    }
  }
  return {
    kind: op.kind,
    segs,
    item: op.item ?? null,
    value: op.value,
    line: Number.isInteger(op.line) ? op.line : 0,
    raw: typeof op.raw === "string" ? op.raw : "",
    source: op.source,
    flags: op.flags ?? {},
    root,
    group: p.group ?? null,
    entity: p.entity ?? null,
    field: p.field ?? null,
    sub: p.sub ?? null,
    meta: p.meta ?? null,
    subMeta: p.subMeta ?? null,
    itemMark,
    level: p.level,
    isNewEntity: !!p.isNewEntity,
    isNewItem: itemMark?.kind === "new",
    strangeRoot: !!p.strangeRoot,
    legacyField: !!p.legacyField,
    pathKey,
    fieldKey,
    entityKey,
    lockKeys: [...keys],
    def: p.def ?? null,
  };
}

// ------------------------------------------------------------------ 锁的判定

function hasLock(st, k) {
  return Object.hasOwn(st.locks, k);
}

// 改名前旧键的锁查找(D4 二十 3)只在旧名空着时做:旧名已被别的条目占着(互换名字、改名到空出的名字)时,
// 旧键上的锁属于那个条目,拿来拦改名后的条目会错拦(核验意见)
function liveOldKeys(renameRev, working, ek) {
  const olds = renameRev?.get(ek);
  if (!Array.isArray(olds) || !olds.length) return [];
  return olds.filter((oldK) => {
    const d = decodePathKey(oldK);
    const grp = working?.[d.segs[0]];
    return !(d.segs.length === 2 && isPlainObject(grp) && Object.hasOwn(grp, d.segs[1]));
  });
}

// 删除类变更:后代路径被锁同样拦下(删整行会连带删掉被锁的字段)
function descendantLocked(st, rop) {
  const bases = [rop.pathKey];
  if (rop.entityKey && st.renameRev.has(rop.entityKey)) {
    for (const oldK of liveOldKeys(st.renameRev, st.working, rop.entityKey)) bases.push(oldK + rop.pathKey.slice(rop.entityKey.length));
  }
  for (const k of Object.keys(st.locks)) {
    for (const b of bases) if (k.startsWith(b + ".") || k.startsWith(b + "#")) return true;
  }
  return false;
}

function ropLocked(st, rop) {
  if (rop.lockKeys.some((k) => hasLock(st, k))) return true;
  if (rop.kind === "del") return descendantLocked(st, rop);
  // 整项替换一个对象列表项:该项的子字段被锁同样拦下(对象字段整体写入的子字段锁在应用时逐个判,见 applyObj)
  if (rop.level === "item" && isPlainObject(rop.value)) {
    const bases = rop.lockKeys.filter((k) => decodePathKey(k).item);
    return Object.keys(st.locks).some((k) => bases.some((b) => k.startsWith(b + ".")));
  }
  return false;
}

// 某路径(无项标记)是否被锁:根、条目、字段、子字段逐级前缀,含改名前的旧键
function pathLocked(st, segs) {
  const keys = [];
  for (let i = 1; i <= segs.length; i++) keys.push(encodePathKey(segs.slice(0, i)));
  if (segs.length >= 2) {
    const ek = entityKeyOf(segs[0], segs[1]);
    for (const oldK of liveOldKeys(st.renameRev, st.working, ek)) {
      for (const k of [...keys]) {
        if (k === ek) keys.push(oldK);
        else if (k.startsWith(ek + ".")) keys.push(oldK + k.slice(ek.length));
      }
    }
  }
  return keys.some((k) => hasLock(st, k));
}

// 覆盖层触及的路径(阶段 8、10 跳过):路径本身或其任一上层键在 userWill 里
function inUserWill(st, segs) {
  for (let i = 1; i <= segs.length; i++) if (st.userWill.has(encodePathKey(segs.slice(0, i)))) return true;
  return false;
}

// ------------------------------------------------------------------ 阶段 3 权限(D4 三、十八)

function isConfirmed(st, rop) {
  return st.options.confirmProtected === true || rop.flags?.confirmedProtected === true;
}

function stripSystemSubs(st, rop) {
  const m = rop.meta;
  if (!m || !isPlainObject(m.sub)) return;
  const sysSubs = Object.entries(m.sub).filter(([, sm]) => isSystemField(sm)).map(([k]) => k);
  if (!sysSubs.length) return;
  let stripped = false;
  const clean = (obj) => {
    if (!isPlainObject(obj)) return obj;
    const out = { ...obj };
    for (const k of sysSubs) {
      if (Object.hasOwn(out, k)) {
        delete out[k];
        stripped = true;
      }
    }
    return out;
  };
  if (m.type === "obj" && rop.level === "field" && isPlainObject(rop.value)) rop.value = clean(rop.value);
  else if (m.type === "list_obj" && Array.isArray(rop.value)) rop.value = rop.value.map(clean);
  else if (m.type === "list_obj" && isPlainObject(rop.value)) rop.value = clean(rop.value);
  if (stripped) note(st, rop.fieldKey, NOTE_REASONS.sysSubIgnored);
}

// 删整个真角色的三种结果(D4 三 6,评审 R5-R18)
function mergeTarget(st, rop, batch) {
  const name = noWs(rop.entity);
  for (const other of batch) {
    if (other === rop || !CHAR_GROUPS.includes(other.root) || other.field !== "别称" || other.kind === "del") continue;
    // 别称 是系统字段(10/6):只有能写进去的来源(你、代码)的那行才算并入迹象,模型写的会被权限层丢下
    if (other.source !== SOURCE.USER && other.source !== SOURCE.CODE) continue;
    if (other.entity === rop.entity && other.root === rop.root) continue;
    const vals = Array.isArray(other.value) ? other.value : [other.value];
    if (vals.some((v) => typeof v === "string" && noWs(v) === name)) return other.entity;
  }
  for (const g of CHAR_GROUPS) {
    const grp = st.pre?.[g];
    if (!isPlainObject(grp)) continue;
    for (const [n, ent] of Object.entries(grp)) {
      if (n === rop.entity && g === rop.root) continue;
      const list = isPlainObject(ent) && Array.isArray(ent.别称) ? ent.别称 : [];
      if (list.some((a) => typeof a === "string" && noWs(a) === name)) return n;
    }
  }
  return null;
}

function checkOne(st, rop, batch) {
  const src = rop.source;
  const user = src === SOURCE.USER;
  const drop = (code, extra) => {
    dropEntry(st, rop, code, extra);
    return null;
  };
  // 1. 未启用模块:你 的删除放行
  if (MODULE_ROOTS.includes(rop.root) && !st.active.has(rop.root)) {
    if (!(user && rop.kind === "del")) return drop("module_disabled");
  }
  // 2. 近期目标 不接受 GC
  if (rop.root === GOAL_ROOT && src === SOURCE.GC) return drop("gc_forbidden");
  // 改名只有 你;重置 只做删除
  if (rop.kind === "rename" && !user) return drop("bad_operator");
  if (src === SOURCE.RESET && rop.kind !== "del") return drop("bad_operator");
  // 3. 系统字段
  const targetMeta = rop.subMeta ?? rop.meta;
  // 标了 userEditable 的系统字段(服饰tag、别称)模型仍不能写,你可以改(10/6)
  if (targetMeta && isSystemField(targetMeta) && src !== SOURCE.CODE && !(user && targetMeta.userEditable === true)) {
    return drop("system_field");
  }
  if (rop.kind !== "del" && !rop.flags?.cleanup) stripSystemSubs(st, rop);
  // 4. 角色档案
  if (rop.root === SHEET_ROOT && MODEL_LIKE.has(src)) {
    if (st.registry.charaSheetMode === "code") return drop("system_field");
    if (!st.sheetPresent) return drop("no_sheet_block");
  }
  // 5. 锁:你 放行(锁保留)
  if (!user && ropLocked(st, rop)) return drop("locked");
  // 6. 删除
  if (rop.kind === "del") {
    if (rop.level === "root") return rop.strangeRoot ? rop : drop("protected_delete");
    if (src === SOURCE.RESET) {
      const resetOk =
        (rop.level === "field" && rop.meta?.resetTo === "del") ||
        (rop.level === "entity" && rop.root === GOAL_ROOT);
      if (!resetOk) return drop("protected_delete");
    }
    if (rop.level === "entity") {
      if (CHAR_GROUPS.includes(rop.root)) {
        if (user) return isConfirmed(st, rop) ? rop : drop("needs_confirm");
        const ent = st.pre?.[rop.root]?.[rop.entity];
        const shell = !isPlainObject(ent) || !textFilled(ent.基本设定);
        if (shell) return rop;
        const into = mergeTarget(st, rop, batch);
        if (into) {
          note(st, rop.entityKey, `${NOTE_REASONS.merged} ${into}`);
          return rop;
        }
        return convertToRetire(st, rop, ent);
      }
      if (rop.root === SHEET_ROOT) {
        if (!user) return drop("protected_delete");
        return isConfirmed(st, rop) ? rop : drop("needs_confirm");
      }
      return rop;
    }
    if (rop.level === "item") return rop;
    if (rop.root === SHEET_ROOT) {
      if (!user) return drop("protected_delete");
      return isConfirmed(st, rop) ? rop : drop("needs_confirm");
    }
    const m = rop.level === "sub" || rop.level === "itemSub" ? rop.subMeta : rop.meta;
    if (m && rop.level === "field" && (m.protectedDelete === "field" || m.protectedDelete === "whole")) {
      if (!user) return drop("protected_delete");
      return isConfirmed(st, rop) ? rop : drop("needs_confirm");
    }
    // 必填字段与整个对象字段只有 你 能删(D4 六 5)
    if (!user && m && (m.required === "on_create" || m.required === "per_round")) return drop("protected_delete");
    if (!user && rop.level === "field" && rop.meta?.type === "obj") return drop("protected_delete");
  }
  return rop;
}

// 模型、指令、GC、预设、重置 删真角色:改写为 在场追踪.状态 = 永久退场,登记待确认删除
function convertToRetire(st, rop, ent) {
  const segs = [rop.root, rop.entity, "在场追踪", "状态"];
  const def = getModuleDef(rop.root, st.registry);
  const meta = fieldMetaOf(def, "在场追踪");
  const conv = finishRop(st, { ...rop, kind: "set", value: "永久退场" }, { renameRev: st.renameRev, working: st.working }, {
    root: rop.root, def, segs, entity: rop.entity, group: rop.group, field: "在场追踪", sub: "状态", meta,
    subMeta: meta?.sub?.状态 ?? null, level: "sub", isNewEntity: false,
  });
  conv.retireFrom = rop.source;
  conv.convertedFromDel = true;
  note(st, rop.entityKey, NOTE_REASONS.retire);
  if (ropLocked(st, conv)) {
    dropEntry(st, conv, "locked");
    return null;
  }
  const already = RETIRED_STATES.includes(presenceOf(ent));
  conv.noopRetire = already;
  return conv;
}

// env:{source, registry, locks, activeModules, confirmProtected, sheetPresent, charaSheetMode, working, batch}
// 返回 {rops, dropped}(D4 三 7)
export function checkPermissions(rops, env = {}) {
  const st = {
    registry: env.registry ?? buildEffectiveRegistry({ activeModules: env.activeModules ?? [] }),
    active: new Set(Array.isArray(env.activeModules) ? env.activeModules : []),
    locks: normalizeLocks(env.locks),
    renameRev: new Map(),
    options: { confirmProtected: env.confirmProtected === true },
    sheetPresent: env.sheetPresent === true,
    pre: isPlainObject(env.working) ? env.working : {},
    dropped: [],
    notes: [],
    pendingAdds: [],
    invalidCount: 0,
    defaultSource: env.source ?? SOURCE.MODEL,
  };
  if (env.charaSheetMode) st.registry = { ...st.registry, charaSheetMode: env.charaSheetMode };
  const batch = Array.isArray(env.batch) ? env.batch : rops;
  const out = [];
  for (const rop of Array.isArray(rops) ? rops : []) {
    const r = checkOne(st, rop, batch);
    if (r) out.push(r);
  }
  return { rops: out, dropped: st.dropped, notes: st.notes };
}

// ------------------------------------------------------------------ 阶段 4 值联动(D4 四)

function nameSetOf(st) {
  const names = new Set();
  for (const g of CHAR_GROUPS) {
    const grp = st.working?.[g];
    if (!isPlainObject(grp)) continue;
    for (const [n, ent] of Object.entries(grp)) {
      names.add(n);
      const list = isPlainObject(ent) && Array.isArray(ent.别称) ? ent.别称 : [];
      for (const a of list) if (typeof a === "string" && a.trim()) names.add(a.trim());
    }
  }
  for (const n of Array.isArray(st.ctx.userNames) ? st.ctx.userNames : []) if (typeof n === "string" && n.trim()) names.add(n.trim());
  return names;
}

function linkValues(st, rops) {
  let list = rops;
  // 1. 近期目标:整批准入核验(模块启用时)
  if (st.active.has(GOAL_ROOT)) {
    const goalOps = list.filter((r) => r.root === GOAL_ROOT);
    if (goalOps.length) {
      const res = st.hooks[GOAL_ROOT].validateBatch(goalOps, {
        source: st.defaultSource,
        inputs: Array.isArray(st.ctx.inputs) ? st.ctx.inputs : [],
        released: st.ctx.released ?? st.input.viewMap?.released ?? [],
        rows: isPlainObject(st.working[GOAL_ROOT]) ? st.working[GOAL_ROOT] : {},
        sysRows: isPlainObject(st.rows[GOAL_ROOT]) ? st.rows[GOAL_ROOT] : {},
        nameSet: nameSetOf(st),
        R: st.R,
      });
      const accepted = new Map();
      for (const a of res.accepted) accepted.set(a.seq, a);
      for (const d of res.dropped) {
        const entry = { ...d, layer: "policy", policy: true, counted: false };
        st.dropped.push(entry);
      }
      st.superseded = Array.isArray(res.superseded) ? [...res.superseded] : [];
      st.goalStats.modelWrites = goalOps.filter((r) => r.source === SOURCE.MODEL).length;
      st.goalStats.rejected = goalOps.filter((r) => r.source === SOURCE.MODEL && !accepted.has(r.seq)).length;
      list = list.flatMap((r) => (r.root !== GOAL_ROOT ? [r] : accepted.has(r.seq) ? [accepted.get(r.seq)] : []));
    }
  }
  // 2. 势力簿、地点簿 新建行的名称出处。"新建行"按本批开始时(改名先行之后)的底座判定,不看逐条的
  // isNewEntity:同批第一条变更把行登记为待建之后,后续变更的 isNewEntity 为假,只查第一条就会让其余字段
  // 照样把行建出来(核验意见)。按行键收集本批写这一行的全部变更,准入按来源分别判,失败的来源整组丢弃。
  // 覆盖层里在本楼由你新建的行(重提取时要由覆盖层重放建出)不查
  const admitCtx = () => buildAdmitCtx(st, list);
  let cachedCtx = null;
  const overlayRows = new Set();
  if (st.extract && isPlainObject(st.overlay)) {
    for (const k of Object.keys(st.overlay)) {
      const d = decodePathKey(k);
      if (d.segs.length >= 3 && MODULE_ROOTS.includes(canonRoot(d.segs[0]))) overlayRows.add(entityKeyOf(canonRoot(d.segs[0]), d.segs[1]));
    }
  }
  for (const m of [FACTION_ROOT, PLACE_ROOT]) {
    if (!st.active.has(m)) continue;
    const preRows = isPlainObject(st.pre?.[m]) ? st.pre[m] : {};
    const groups = new Map();
    for (const r of list) {
      if (r.root !== m || r.entity === null || r.entity === undefined) continue;
      if (Object.hasOwn(preRows, r.entity) || overlayRows.has(entityKeyOf(m, r.entity))) continue;
      if (!groups.has(r.entity)) groups.set(r.entity, []);
      groups.get(r.entity).push(r);
    }
    for (const [key, ops] of groups) {
      if (!ops.some((r) => r.kind === "set" || r.kind === "add" || r.kind === "put")) continue;
      const bySrc = new Map();
      for (const r of ops) {
        if (!bySrc.has(r.source)) bySrc.set(r.source, []);
        bySrc.get(r.source).push(r);
      }
      for (const [source, sops] of bySrc) {
        cachedCtx = cachedCtx ?? admitCtx();
        const res = st.hooks[m].admitNew({ key, source, ctx: cachedCtx });
        if (res?.ok) continue;
        const code = res?.code ?? "名称无出处";
        const bad = new Set(sops);
        for (const r of sops) dropEntry(st, r, code, { path: entityKeyOf(m, key) });
        list = list.filter((r) => !bad.has(r));
      }
    }
  }
  // 3、4. 衣柜只增不减;NSFW 累积字段改写转追加;5. 退场登记
  const out = [];
  for (const r of list) {
    const m = r.level === "field" ? r.meta : null;
    if (m && r.kind === "set" && APPEND_CHECK_SOURCES.has(r.source) && (m.appendOnly || m.appendSoft)) {
      const old = getAt(st.working, r.segs.slice(0, r.entity ? 3 : 2));
      const oldV = old.found && typeof old.value === "string" ? old.value : "";
      if (oldV.trim() && typeof r.value === "string" && !noWs(r.value).includes(noWs(oldV))) {
        if (m.appendOnly) {
          dropEntry(st, r, "append_only");
          continue;
        }
        note(st, r.pathKey, NOTE_REASONS.softAppend);
        st.counts.converted++;
        out.push({ ...r, kind: "add", convertedSoft: true });
        continue;
      }
    }
    if (r.field === "在场追踪" && r.sub === "状态" && r.kind === "set" && CHAR_GROUPS.includes(r.root)) {
      const n = normalizeEnum(r.subMeta, r.value);
      const before = presenceOf(st.pre?.[r.root]?.[r.entity]);
      if (n.ok && RETIRED_STATES.includes(n.value) && !RETIRED_STATES.includes(before)) st.retiredThisRound.add(r.entity);
    }
    out.push(r);
  }
  return out;
}

// admitNew 的 ctx(D6 零):本轮剧情、本轮输入、底座核心状态文字、本批写后的 世界.当前地点 与各角色 位置与活动
function buildAdmitCtx(st, rops) {
  const core = {};
  for (const r of CORE_ROOTS) if (Object.hasOwn(st.pre, r)) core[r] = st.pre[r];
  let place = st.working?.[WORLD]?.当前地点;
  const acts = new Map();
  for (const g of CHAR_GROUPS) {
    const grp = st.working?.[g];
    if (!isPlainObject(grp)) continue;
    for (const [n, ent] of Object.entries(grp)) {
      if (isPlainObject(ent) && typeof ent.位置与活动 === "string") acts.set(`${g}\u0000${n}`, ent.位置与活动);
    }
  }
  for (const r of rops) {
    if (r.kind !== "set" && r.kind !== "put") continue;
    if (r.root === WORLD && r.field === "当前地点") place = r.value;
    if (CHAR_GROUPS.includes(r.root) && r.field === "位置与活动") acts.set(`${r.root}\u0000${r.entity}`, r.value);
  }
  return {
    plotText: String(st.ctx.newPlotText ?? ""),
    inputsText: (Array.isArray(st.ctx.inputs) ? st.ctx.inputs : []).join("\n"),
    coreText: stableJson(core),
    currentPlaceAfter: place == null ? "" : String(place),
    activitiesAfter: [...acts.values()].map(String),
  };
}

// ------------------------------------------------------------------ 阶段 5 值归一(D4 五)

function isStampField(st, rop) {
  if (rop.sub || rop.itemMark) return false;
  if (rop.root === WORLD) return (st.registry.worldStampFields ?? ["社会事件", "天气"]).includes(rop.field);
  if (CHAR_GROUPS.includes(rop.root)) return rop.meta?.stamp === "char" || (st.registry.stampFields ?? []).includes(rop.field);
  return false;
}

function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.normalize("NFKC").trim().replace(/(\d)[,，](?=\d{3}(?:\D|$))/g, "$1");
  return /^[+-]?\d+(?:\.\d+)?$/.test(s) ? Number(s) : null;
}

// 标量值按字段类型归一。返回 {ok, value, code, tooLong}
function normScalar(st, meta, value, { stamp = false, maxLen = null } = {}) {
  if (!meta) return { ok: true, value };
  switch (meta.type) {
    case "enum": {
      const r = normalizeEnum(meta, value);
      return r.ok ? { ok: true, value: r.value } : { ok: false, code: r.code ?? "bad_enum", detail: r.candidates ?? null };
    }
    case "pattern": {
      const r = normalizeToPair(value);
      return r.ok ? { ok: true, value: r.value } : { ok: false, code: "bad_format" };
    }
    case "time": {
      // normalizeTime 只核写法;月日时分的范围(含各月天数与闰年)再由 parseWorldTime 核一次,不合法的日期时刻
      // 写进去之后派生算不出离场时长(核验意见)
      const r = normalizeTime(value);
      return r.ok && parseWorldTime(r.value) ? { ok: true, value: r.value } : { ok: false, code: "bad_format" };
    }
    default: {
      let s;
      if (typeof value === "string") s = value;
      else if (typeof value === "number" || typeof value === "boolean") s = String(value);
      else return { ok: false, code: "bad_format" };
      if (stamp) s = stripStampTail(s).value;
      s = s.trim();
      if (!s) return { ok: false, code: "empty_value" };
      const lim = maxLen ?? meta.maxLen;
      if (Number.isFinite(lim) && lim > 0) {
        const c = clip(s, lim);
        return { ok: true, value: c.text, tooLong: c.cut, maxLen: lim };
      }
      return { ok: true, value: s };
    }
  }
}

// 对象值(在场追踪 的整值、债务 的一项)逐子字段归一;归不了的子字段去掉并记值层丢弃
function normObject(st, rop, meta, obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const sm = isPlainObject(meta?.sub) && Object.hasOwn(meta.sub, k) ? meta.sub[k] : null;
    if (!sm) {
      out[k] = v;
      continue;
    }
    if (isMissing(v)) continue;
    const r = normScalar(st, sm, v);
    if (!r.ok) {
      dropEntry(st, rop, r.code, { path: `${rop.fieldKey}.${k}`, detail: r.detail ?? null, layer: "value" });
      continue;
    }
    if (r.tooLong) dropEntry(st, rop, "too_long", { path: `${rop.fieldKey}.${k}`, detail: { maxLen: r.maxLen } });
    out[k] = r.value;
  }
  return out;
}

function normalizeOne(st, rop) {
  if (rop.kind === "del" || rop.kind === "rename" || rop.legacyField || rop.level === "root" || rop.level === "entity") {
    return rop;
  }
  const meta = rop.meta;
  if (!meta) return rop;
  // 清理废弃字段的整项替换(值是去掉废弃子键之后的原项):原样通过,不重新归一(归一失败会把原有子字段一并去掉)
  if (rop.flags?.cleanup) return rop;
  // 层级按原因码表(D0 五(九)):empty_value 属解析层,计入整次失败判定与无效行数;其余属值层
  const fail = (code, detail = null) => {
    dropEntry(st, rop, code, { detail });
    return null;
  };
  const tooLong = (r) => {
    if (r.tooLong) dropEntry(st, rop, "too_long", { detail: { maxLen: r.maxLen } });
  };
  const listItemMeta = { type: "text", maxLen: meta.itemMaxLen ?? null };
  switch (meta.type) {
    case "number_or_text": {
      if (rop.kind === "add" || rop.kind === "sub") {
        const n = parseNum(rop.value);
        if (n === null) return fail("bad_number");
        return { ...rop, numValue: n };
      }
      const s = typeof rop.value === "number" ? rop.value : typeof rop.value === "string" ? rop.value.trim() : null;
      if (s === null || s === "") return fail(s === "" ? "empty_value" : "bad_format");
      return { ...rop, value: s, numValue: parseNum(s) };
    }
    case "obj": {
      if (rop.level === "sub") {
        if (rop.kind === "add" || rop.kind === "sub") return fail("bad_operator");
        const r = normScalar(st, rop.subMeta, rop.value);
        if (!r.ok) return fail(r.code, r.detail);
        tooLong(r);
        return { ...rop, value: r.value, kind: "set" };
      }
      if (!isPlainObject(rop.value)) return fail(rop.kind === "add" || rop.kind === "sub" ? "bad_operator" : "bad_format");
      return { ...rop, value: normObject(st, rop, meta, rop.value) };
    }
    case "list_text": {
      if (rop.kind === "sub") return fail("bad_operator");
      if (rop.kind === "put" && Array.isArray(rop.value)) {
        const vals = [];
        for (const v of rop.value) {
          const r = normScalar(st, listItemMeta, v);
          if (!r.ok) continue;
          tooLong(r);
          vals.push(r.value);
        }
        return { ...rop, value: vals };
      }
      const r = normScalar(st, listItemMeta, rop.value);
      if (!r.ok) return fail(r.code, r.detail);
      tooLong(r);
      return { ...rop, value: r.value, kind: rop.kind === "put" ? "set" : rop.kind };
    }
    case "list_obj": {
      if (rop.kind === "sub") return fail("bad_operator");
      if (rop.level === "itemSub") {
        if (rop.kind === "add") return fail("bad_operator");
        const r = normScalar(st, rop.subMeta, rop.value);
        if (!r.ok) return fail(r.code, r.detail);
        tooLong(r);
        return { ...rop, value: r.value, kind: "set" };
      }
      const contentMeta = meta.sub?.内容 ?? { type: "text" };
      const normItemVal = (v) => {
        if (isPlainObject(v)) return normObject(st, rop, meta, v);
        const r = normScalar(st, contentMeta, v);
        if (!r.ok) return null;
        tooLong(r);
        return r.value;
      };
      if (rop.kind === "put" && Array.isArray(rop.value)) {
        return { ...rop, value: rop.value.map((v) => (isPlainObject(v) ? normObject(st, rop, meta, v) : v)) };
      }
      const nv = normItemVal(rop.value);
      if (nv === null) return fail("empty_value");
      return { ...rop, value: nv };
    }
    default: {
      if ((rop.kind === "add" || rop.kind === "sub") && meta.type !== "text" && meta.type !== "text_append" && meta.type !== "open_text") {
        return fail("bad_operator");
      }
      if (rop.kind === "sub") return fail("bad_operator");
      const r = normScalar(st, meta, rop.value, { stamp: isStampField(st, rop) });
      if (!r.ok) return fail(r.code, r.detail);
      tooLong(r);
      return { ...rop, value: r.value, kind: rop.kind === "put" ? "set" : rop.kind };
    }
  }
}

// 禁用词(D4 五 6):注册表 bannedWords 目前为空,机制保留为"只标记、不拒收"
function markBanned(st, rop) {
  const words = Array.isArray(st.registry?.bannedWords) ? st.registry.bannedWords.filter((w) => typeof w === "string" && w) : [];
  if (!words.length || rop.value === null || rop.value === undefined) return;
  const text = typeof rop.value === "string" ? rop.value : stableJson(rop.value);
  if (words.some((w) => text.includes(w))) note(st, rop.pathKey, NOTE_REASONS.banned);
}

// 阶段 5 的对外入口(单测与编排层按阶段调用):返回 {rops, dropped}
export function normalizeValues(rops, registry) {
  const st = {
    registry: registry ?? buildEffectiveRegistry({}),
    dropped: [],
    invalidCount: 0,
    defaultSource: SOURCE.MODEL,
  };
  const out = [];
  for (const r of Array.isArray(rops) ? rops : []) {
    const n = normalizeOne(st, r);
    if (n) out.push(n);
  }
  return { rops: out, dropped: st.dropped };
}

// ------------------------------------------------------------------ 阶段 6 应用(D4 六)

function markTouched(st, rop) {
  if (rop.entityKey) st.touchedEntities.add(rop.entityKey);
  if (rop.fieldKey) st.touchedFieldKeys.add(rop.fieldKey);
  if (rop.entity !== null && MODULE_ROOTS.includes(rop.root)) {
    if (!st.touched.has(rop.root)) st.touched.set(rop.root, new Set());
    st.touched.get(rop.root).add(rop.entity);
  }
}

function srcKeyOf(rop) {
  if (rop.level === "sub" && rop.sub) return encodePathKey([...rop.segs.slice(0, rop.entity ? 3 : 2), rop.sub]);
  if (rop.level === "entity") return rop.entityKey;
  if (rop.level === "root") return encodePathKey([rop.root]);
  return rop.fieldKey;
}

function recordChange(st, rop) {
  st.srcMap.set(srcKeyOf(rop), rop.source);
  st.writtenPaths.add(rop.fieldKey);
  if (rop.sub) st.writtenPaths.add(encodePathKey([...rop.segs.slice(0, rop.entity ? 3 : 2), rop.sub]));
  markTouched(st, rop);
}

function noop(st, rop) {
  if (rop.source === SOURCE.MODEL) st.echoCount++;
  markTouched(st, rop);
}

// 条目容器(单例区为根对象,字典区为条目对象);create 为真时补建,新条目登记为本轮新建
function containerFor(st, rop, create) {
  const w = st.working;
  if (!isPlainObject(w[rop.root])) {
    if (!create) return null;
    w[rop.root] = {};
  }
  if (rop.entity === null) return w[rop.root];
  const grp = w[rop.root];
  if (!isPlainObject(grp[rop.entity])) {
    if (!create) return null;
    grp[rop.entity] = {};
    noteCreated(st, rop.root, rop.entity, rop.source);
  }
  return grp[rop.entity];
}

// fromOverlay:由覆盖层重放建出(extract 阶段 7)。直接提交与覆盖层重放建出的簿册行会消耗同名行最新的一条
// 淘汰记录(同一楼里删掉又建回、恢复淘汰行),两种模式对淘汰记录的结果一致;模型新建同名行不动淘汰记录
function noteCreated(st, root, entity, source, { fromOverlay = false } = {}) {
  const ek = entityKeyOf(root, entity);
  const existedBefore = isPlainObject(st.pre?.[root]) && Object.hasOwn(st.pre[root], entity) && !st.deletedEntities.has(ek);
  if (existedBefore) return;
  st.createdEntities.add(ek);
  st.deletedEntities.delete(ek);
  if (MODULE_ROOTS.includes(root)) {
    if (!st.newKeys.has(root)) st.newKeys.set(root, new Set());
    if (!st.newSrc.has(root)) st.newSrc.set(root, new Map());
    st.newKeys.get(root).add(entity);
    if (!st.newSrc.get(root).has(entity)) st.newSrc.get(root).set(entity, source);
    if (st.direct || fromOverlay) consumeEvicted(st, root, entity);
  }
}

// 消耗一条淘汰记录:本次先前刚记下的(同一次里删掉又建回)优先,否则取继承来的该行最新一条
function consumeEvicted(st, m, key) {
  const tag = `${m}\u0000${key}`;
  if (!st.consumedEvicted || st.consumedEvicted.has(tag)) return;
  if (Array.isArray(st.evictedNow)) {
    for (let i = st.evictedNow.length - 1; i >= 0; i--) {
      const e = st.evictedNow[i];
      if (e?.module === m && e.key === key) {
        st.evictedNow.splice(i, 1);
        st.consumedEvicted.add(tag);
        return;
      }
    }
  }
  const list = st.evictedIn?.[m];
  if (!Array.isArray(list)) return;
  const i = list.findIndex((x) => x?.key === key);
  if (i < 0) return;
  oplogMeta(st, "evicted", entityKeyOf(m, key), list[i], null);
  st.evictedIn[m] = list.filter((_x, j) => j !== i);
  st.consumedEvicted.add(tag);
}

// 列表跟踪器:按批开始时的项引用(itemRefs)定位项,项被改值后 token 变了也能找到;
// 前面删掉 #2 之后,后面写 #3 仍指向视图里原来的第 3 项(D2 九 2)
function tracker(st, listKey, arr) {
  let tr = st.trackers.get(listKey);
  if (tr && tr.arr === arr) return tr;
  tr = { arr, refs: itemRefs(arr).map((r) => r.ref) };
  st.trackers.set(listKey, tr);
  return tr;
}

function trackerPush(st, tr, v) {
  tr.arr.push(v);
  st.newRefSeq++;
  tr.refs.push(`\u0000new${st.newRefSeq}`);
  return tr.arr.length - 1;
}

function trackerRemove(tr, i) {
  tr.arr.splice(i, 1);
  tr.refs.splice(i, 1);
}

// 项标记在当前列表中的下标;找不到返回 -1
function findItemIndex(st, tr, mark) {
  if (mark.kind === "t") return tr.refs.indexOf(String(mark.id));
  if (mark.kind === "add") return tr.arr.findIndex((x) => itemToken(x) === mark.id);
  return -1;
}

function listSegsOf(rop) {
  return rop.segs.slice(0, rop.entity ? 3 : 2);
}

// 你 改动了被锁列表项的值:锁跟着改键(追加 unlock 旧键、lock 新键两条 lock_ops,评审 R2-M7)
function moveItemLock(st, rop, oldToken, newToken) {
  if (oldToken === newToken || rop.source !== SOURCE.USER) return;
  const listSegs = listSegsOf(rop);
  const atSeg = listSegs.length - 1;
  const oldK = encodePathKey(listSegs, { atSeg, kind: "t", id: oldToken });
  const newK = encodePathKey(listSegs, { atSeg, kind: "t", id: newToken });
  for (const k of Object.keys(st.locks)) {
    if (k !== oldK && !k.startsWith(oldK + ".")) continue;
    const nk = newK + k.slice(oldK.length);
    const e = st.locks[k];
    oplogMeta(st, "lock", k, e, null);
    oplogMeta(st, "lock", nk, st.locks[nk] ?? null, e);
    delete st.locks[k];
    st.locks[nk] = e;
    st.lockOps.push({ k, op: "unlock" });
    st.lockOps.push({ k: nk, op: "lock", scope: e.scope, until_round: e.until_round ?? null, at_round: e.at_round ?? st.R, at: e.at ?? st.now });
  }
}

function applyOne(st, rop) {
  if (rop.level === "root") return applyRootDel(st, rop);
  if (rop.level === "entity") return rop.kind === "rename" ? applyRename(st, rop) : applyEntityDel(st, rop);
  if (rop.legacyField && rop.sub) return applyObj(st, rop);
  if (rop.legacyField) return applyScalar(st, rop, { type: "text" });
  switch (rop.meta?.type) {
    case "obj":
      return applyObj(st, rop);
    case "list_text":
      return applyListText(st, rop);
    case "list_obj":
      return applyListObj(st, rop);
    case "number_or_text":
      return applyNumber(st, rop);
    default:
      return applyScalar(st, rop, rop.meta);
  }
}

function applyRootDel(st, rop) {
  if (!Object.hasOwn(st.working, rop.root)) {
    dropEntry(st, rop, "target_missing");
    return;
  }
  const before = st.working[rop.root];
  delete st.working[rop.root];
  recordChange(st, rop);
  overlayWrite(st, encodePathKey([rop.root]), null, true, rop.source, before, false);
}

function applyScalar(st, rop, meta) {
  const c = containerFor(st, rop, rop.kind !== "del");
  const f = rop.field;
  if (rop.kind === "del") {
    if (!c || !Object.hasOwn(c, f)) {
      dropEntry(st, rop, "target_missing");
      return;
    }
    const before = c[f];
    delete c[f];
    recordChange(st, rop);
    overlayWrite(st, rop.fieldKey, null, true, rop.source, before, false);
    return;
  }
  const had = Object.hasOwn(c, f) && !isMissing(c[f]);
  const before = had ? c[f] : undefined;
  let next;
  if (rop.kind === "set") {
    next = rop.value;
  } else if (rop.kind === "add") {
    const cur = typeof before === "string" ? before : isMissing(before) ? "" : String(before);
    if (!cur.trim()) next = rop.value;
    else if (noWs(cur).includes(noWs(rop.value))) next = before;
    else {
      next = cur + (meta?.appendSep ?? "；") + rop.value;
      const lim = meta?.maxLen;
      if (Number.isFinite(lim) && cpLen(next) > lim) {
        next = clip(next, lim).text;
        dropEntry(st, rop, "too_long", { detail: { maxLen: lim } });
      }
    }
  } else {
    dropEntry(st, rop, "bad_operator");
    return;
  }
  if (had && sameVal(before, next)) return noop(st, rop);
  c[f] = next;
  recordChange(st, rop);
  overlayWrite(st, rop.fieldKey, next, false, rop.source, before, !had);
}

function applyNumber(st, rop) {
  const c = containerFor(st, rop, rop.kind !== "del");
  const f = rop.field;
  if (rop.kind === "del") return applyScalar(st, rop, rop.meta);
  const had = Object.hasOwn(c, f) && !isMissing(c[f]);
  const before = had ? c[f] : undefined;
  let next;
  if (rop.kind === "set") {
    // 纯数字且(当前值是数字或当前缺失)则存数字,否则存原文(方案三(一)8);0 与空串各自保留
    next = rop.numValue !== null && rop.numValue !== undefined && (!had || typeof before === "number") ? rop.numValue : rop.value;
  } else {
    const cur = typeof before === "number" ? before : parseNum(before);
    if (!had || cur === null) {
      dropEntry(st, rop, "not_numeric");
      return;
    }
    next = rop.kind === "add" ? cur + rop.numValue : cur - rop.numValue;
    next = Math.round(next * 1e6) / 1e6;
  }
  if (had && sameVal(before, next)) return noop(st, rop);
  c[f] = next;
  recordChange(st, rop);
  overlayWrite(st, rop.fieldKey, next, false, rop.source, before, !had);
}

function applyObj(st, rop) {
  const f = rop.field;
  if (rop.level === "sub") {
    const c = containerFor(st, rop, rop.kind !== "del");
    const subKey = encodePathKey([...rop.segs.slice(0, rop.entity ? 3 : 2), rop.sub]);
    if (rop.kind === "del") {
      if (!c || !isPlainObject(c[f]) || !Object.hasOwn(c[f], rop.sub)) {
        dropEntry(st, rop, "target_missing");
        return;
      }
      const before = c[f][rop.sub];
      c[f] = { ...c[f] };
      delete c[f][rop.sub];
      recordChange(st, rop);
      overlayWrite(st, subKey, null, true, rop.source, before, false);
      return;
    }
    // 删真角色转成的永久退场,而该角色已是退场状态(已死亡或永久退场):空操作,不改写状态值(D4 三 6 (c)),
    // 只照常登记待确认删除(注释已在转换时记下);不算复读
    if (rop.noopRetire || (rop.convertedFromDel && RETIRED_STATES.includes(presenceOf(c)))) {
      markTouched(st, rop);
      registerPendingDelete(st, rop);
      return;
    }
    const obj = isPlainObject(c[f]) ? c[f] : {};
    const had = Object.hasOwn(obj, rop.sub) && !isMissing(obj[rop.sub]);
    const before = had ? obj[rop.sub] : undefined;
    if (had && sameVal(before, rop.value)) {
      if (rop.retireFrom) registerPendingDelete(st, rop);
      return noop(st, rop);
    }
    c[f] = { ...obj, [rop.sub]: rop.value };
    recordChange(st, rop);
    overlayWrite(st, subKey, rop.value, false, rop.source, before, !had);
    if (rop.retireFrom) registerPendingDelete(st, rop);
    return;
  }
  const c = containerFor(st, rop, rop.kind !== "del");
  if (rop.kind === "del") {
    if (!c || !Object.hasOwn(c, f)) {
      dropEntry(st, rop, "target_missing");
      return;
    }
    const before = c[f];
    delete c[f];
    recordChange(st, rop);
    overlayWrite(st, rop.fieldKey, null, true, rop.source, before, false);
    return;
  }
  if (!isPlainObject(rop.value)) {
    dropEntry(st, rop, "bad_format");
    return;
  }
  const obj = isPlainObject(c[f]) ? c[f] : {};
  let changed = false;
  let lockedAny = false;
  const next = { ...obj };
  const fieldSegs = rop.segs.slice(0, rop.entity ? 3 : 2);
  for (const [k, v] of Object.entries(rop.value)) {
    if (isMissing(v)) continue;
    if (Object.hasOwn(obj, k) && sameVal(obj[k], v)) continue;
    const subKey = encodePathKey([...fieldSegs, k]);
    // 整值写入不绕过子字段锁:被锁的子字段跳过并记 locked,其余照写(你 放行,锁保留)
    if (rop.source !== SOURCE.USER && pathLocked(st, [...fieldSegs, k])) {
      dropEntry(st, rop, "locked", { path: subKey });
      lockedAny = true;
      continue;
    }
    next[k] = v;
    changed = true;
    overlayWrite(st, subKey, v, false, rop.source, obj[k], !Object.hasOwn(obj, k));
    st.srcMap.set(subKey, rop.source);
  }
  if (!changed) return lockedAny ? undefined : noop(st, rop);
  c[f] = next;
  recordChange(st, rop);
}

// 待确认删除的登记(模型、指令、GC 删真角色被转成永久退场时,D4 三 6 (c))
function registerPendingDelete(st, rop) {
  const k = rop.entityKey;
  if (st.pendingDelete.some((p) => p?.k === k)) return;
  const prev = Array.isArray(st.curMeta?.pending_delete)
    ? st.curMeta.pending_delete.find((p) => p?.k === k && p.round === st.R && p.from === rop.retireFrom)
    : null;
  st.pendingDelete.push({ k, from: rop.retireFrom, round: st.R, at: prev?.at ?? st.now });
}

function ensureList(st, rop, create) {
  const c = containerFor(st, rop, create);
  if (!c) return null;
  const f = rop.field;
  if (!Array.isArray(c[f])) {
    if (!create) return null;
    const cur = c[f];
    c[f] = typeof cur === "string" && cur.trim() ? [cur] : [];
  }
  return tracker(st, rop.fieldKey, c[f]);
}

function applyListText(st, rop) {
  const f = rop.field;
  const mark = rop.itemMark;
  if (mark && mark.kind !== "new" && rop.kind !== "add") {
    const c = containerFor(st, rop, false);
    if (!c || !Array.isArray(c[f])) {
      dropEntry(st, rop, "item_gone");
      return;
    }
    const tr = tracker(st, rop.fieldKey, c[f]);
    const i = findItemIndex(st, tr, mark);
    if (i < 0) {
      dropEntry(st, rop, "item_gone");
      return;
    }
    const before = tr.arr[i];
    const oldToken = itemToken(before);
    if (rop.kind === "del") {
      itemOverlay(st, rop, before, null, true);
      trackerRemove(tr, i);
      recordChange(st, rop);
      return;
    }
    if (rop.kind !== "set") {
      dropEntry(st, rop, "bad_operator");
      return;
    }
    if (sameVal(before, rop.value)) return noop(st, rop);
    tr.arr[i] = rop.value;
    itemOverlay(st, rop, before, rop.value, false);
    moveItemLock(st, rop, oldToken, itemToken(rop.value));
    recordChange(st, rop);
    return;
  }
  if (rop.kind === "del") {
    return applyScalar(st, rop, rop.meta);
  }
  if (rop.kind === "put") return applyListPut(st, rop);
  // add,或不带项标记的 set:列表为空或缺失时建成单项列表,否则按追加处理并记注释
  const c0 = containerFor(st, rop, false);
  const cur0 = c0 ? c0[f] : undefined;
  const wasEmpty = Array.isArray(cur0) ? cur0.length === 0 : !(typeof cur0 === "string" && cur0.trim());
  const tr = ensureList(st, rop, true);
  if (tr.arr.some((x) => normItem(x) === normItem(rop.value))) return noop(st, rop);
  if (rop.kind === "set" && !wasEmpty) note(st, rop.fieldKey, NOTE_REASONS.listAsAdd);
  trackerPush(st, tr, rop.value);
  addOverlay(st, rop, rop.value);
  recordChange(st, rop);
}

// put 在应用前按 itemToken 与当前列表对齐拆成逐项变更:旧有新无删、新有旧无加、顺序差异忽略;
// 被锁的项不删并记 locked(评审 R2-m4)
function applyListPut(st, rop) {
  const newVals = Array.isArray(rop.value) ? rop.value : [rop.value];
  const tr = ensureList(st, rop, true);
  const oldTokens = tr.arr.map((x) => itemToken(x));
  const newTokens = newVals.map((x) => itemToken(x));
  const need = new Map();
  for (const t of newTokens) need.set(t, (need.get(t) || 0) + 1);
  const keepCount = new Map();
  const toDelete = [];
  oldTokens.forEach((t, i) => {
    const k = (keepCount.get(t) || 0) + 1;
    keepCount.set(t, k);
    if (k > (need.get(t) || 0)) toDelete.push(i);
  });
  const have = new Map();
  for (const t of oldTokens) have.set(t, (have.get(t) || 0) + 1);
  const toAdd = [];
  const seenNew = new Map();
  newVals.forEach((v, i) => {
    const t = newTokens[i];
    const k = (seenNew.get(t) || 0) + 1;
    seenNew.set(t, k);
    if (k > (have.get(t) || 0)) toAdd.push(v);
  });
  let changed = false;
  const listSegs = listSegsOf(rop);
  for (const i of toDelete.reverse()) {
    const token = oldTokens[i];
    const lockK = encodePathKey(listSegs, { atSeg: listSegs.length - 1, kind: "t", id: token });
    if (rop.source !== SOURCE.USER && (hasLock(st, lockK) || [...Object.keys(st.locks)].some((k) => k.startsWith(lockK + ".")))) {
      dropEntry(st, rop, "locked", { path: lockK });
      continue;
    }
    const itemRop = { ...rop, itemMark: { atSeg: listSegs.length - 1, kind: "t", id: tr.refs[i] } };
    itemOverlay(st, itemRop, tr.arr[i], null, true);
    trackerRemove(tr, i);
    changed = true;
  }
  for (const v of toAdd) {
    if (rop.meta.type === "list_text" && tr.arr.some((x) => normItem(x) === normItem(v))) continue;
    trackerPush(st, tr, v);
    addOverlay(st, rop, v);
    changed = true;
  }
  if (!changed) return noop(st, rop);
  recordChange(st, rop);
}

// 新对象项:阶段 9 补 发生时间、阶段 11 核必填;它的 "#add:" 覆盖层条目等本批写完再记(键取成形之后的 token,
// 同一批新增多项时各有各的键)
function noteNewItem(st, rop, element) {
  if (!isPlainObject(element)) return;
  st.newDebtItems.push({ element, rop, listKey: rop.fieldKey, entityKey: rop.entityKey });
  if (st.direct) st.pendingAddOverlay.push({ rop, element });
}

function flushPendingAddOverlay(st) {
  for (const { rop, element } of st.pendingAddOverlay) {
    const listSegs = listSegsOf(rop);
    const lr = getAt(st.working, listSegs);
    if (!lr.found || !Array.isArray(lr.value) || !lr.value.includes(element)) continue;
    addOverlay(st, rop, clone(element), element);
  }
  st.pendingAddOverlay = [];
}

function applyListObj(st, rop) {
  const f = rop.field;
  const mark = rop.itemMark;
  if (!mark) {
    if (rop.kind === "del") return applyScalar(st, rop, rop.meta);
    if (rop.kind === "put") return applyObjPut(st, rop);
    // add 于 债务 本身,或不带编号的 set:值作为新项的 内容(对象则整项),按追加处理
    const c0 = containerFor(st, rop, false);
    const nonEmpty = !!(c0 && Array.isArray(c0[f]) && c0[f].length);
    const tr = ensureList(st, rop, true);
    const item = isPlainObject(rop.value) ? { ...rop.value } : { 内容: rop.value };
    if (tr.arr.some((x) => isPlainObject(x) && noWs(x.内容) === noWs(item.内容) && sameVal(stripSys(rop, x), item))) {
      return noop(st, rop);
    }
    if (rop.kind === "set" && nonEmpty) note(st, rop.fieldKey, NOTE_REASONS.listAsAdd);
    const idx = trackerPush(st, tr, item);
    noteNewItem(st, rop, tr.arr[idx]);
    recordChange(st, rop);
    return;
  }
  if (mark.kind === "new") {
    const tr = ensureList(st, rop, true);
    const key = `${rop.fieldKey}#${mark.id}`;
    let el = st.newItems.get(key);
    const sub = rop.level === "itemSub" ? rop.sub : null;
    const subsDone = el ? st.newItemSubs.get(el) : null;
    if (el && sub && subsDone?.has(sub)) {
      note(st, rop.fieldKey, NOTE_REASONS.splitNew);
      el = null;
    }
    if (!el || !tr.arr.includes(el)) {
      if (rop.kind === "del") {
        dropEntry(st, rop, "item_gone");
        return;
      }
      el = {};
      const idx = trackerPush(st, tr, el);
      el = tr.arr[idx];
      st.newItems.set(key, el);
      st.newItemSubs.set(el, new Set());
      noteNewItem(st, rop, el);
    }
    if (rop.kind === "del") {
      if (sub) delete el[sub];
      recordChange(st, rop);
      return;
    }
    if (sub) {
      el[sub] = rop.value;
      st.newItemSubs.get(el)?.add(sub);
    } else if (isPlainObject(rop.value)) {
      Object.assign(el, rop.value);
      for (const k of Object.keys(rop.value)) st.newItemSubs.get(el)?.add(k);
    } else {
      el.内容 = rop.value;
      st.newItemSubs.get(el)?.add("内容");
    }
    recordChange(st, rop);
    return;
  }
  const c = containerFor(st, rop, false);
  if (!c || !Array.isArray(c[f])) {
    dropEntry(st, rop, "item_gone");
    return;
  }
  const tr = tracker(st, rop.fieldKey, c[f]);
  const i = findItemIndex(st, tr, mark);
  if (i < 0) {
    dropEntry(st, rop, "item_gone");
    return;
  }
  const before = tr.arr[i];
  const oldToken = itemToken(before);
  if (rop.kind === "del") {
    if (rop.level === "itemSub") {
      if (!isPlainObject(before) || !Object.hasOwn(before, rop.sub)) {
        dropEntry(st, rop, "target_missing");
        return;
      }
      const next = { ...before };
      delete next[rop.sub];
      tr.arr[i] = next;
      itemOverlay(st, rop, before, next, false);
      moveItemLock(st, rop, oldToken, itemToken(next));
    } else {
      itemOverlay(st, rop, before, null, true);
      trackerRemove(tr, i);
    }
    recordChange(st, rop);
    return;
  }
  let next;
  if (rop.level === "itemSub") {
    if (!isPlainObject(before)) {
      dropEntry(st, rop, "bad_format");
      return;
    }
    if (Object.hasOwn(before, rop.sub) && sameVal(before[rop.sub], rop.value)) return noop(st, rop);
    next = { ...before, [rop.sub]: rop.value };
  } else if (isPlainObject(rop.value)) {
    // 整项替换:保留旧项的系统子字段(发生时间 等)
    next = { ...keepSys(rop, before), ...rop.value };
    if (sameVal(before, next)) return noop(st, rop);
  } else {
    if (isPlainObject(before) && sameVal(before.内容, rop.value)) return noop(st, rop);
    next = { ...(isPlainObject(before) ? before : {}), 内容: rop.value };
  }
  tr.arr[i] = next;
  itemOverlay(st, rop, before, next, false);
  moveItemLock(st, rop, oldToken, itemToken(next));
  recordChange(st, rop);
}

function sysSubNames(rop) {
  const sub = rop.meta?.sub;
  return isPlainObject(sub) ? Object.entries(sub).filter(([, m]) => isSystemField(m)).map(([k]) => k) : [];
}

function keepSys(rop, item) {
  const out = {};
  if (!isPlainObject(item)) return out;
  for (const k of sysSubNames(rop)) if (Object.hasOwn(item, k)) out[k] = item[k];
  return out;
}

function stripSys(rop, item) {
  if (!isPlainObject(item)) return item;
  const out = { ...item };
  for (const k of sysSubNames(rop)) delete out[k];
  return out;
}

// 对象项的业务身份:去掉系统子字段,缺省子字段按阶段 11 的口径补齐后取 token。模型刚写出、还没派生的项与成形后的
// 同一项得到同一个值;对象项的顶替、领养与手加记录的原始身份(ob)都用它
function bizTokenBy(subs, x) {
  if (!isPlainObject(x)) return itemToken(x);
  const out = { ...x };
  for (const [sk, sm] of Object.entries(isPlainObject(subs) ? subs : {})) {
    if (isSystemField(sm)) delete out[sk];
    else if (sk !== "内容" && sm.default !== undefined && !textFilled(out[sk])) out[sk] = clone(sm.default);
  }
  return itemToken(out);
}

// 对象列表字段的子字段表;不是对象列表时为 null
function listObjSubsAt(st, listSegs) {
  if (!Array.isArray(listSegs) || listSegs.length < 2) return null;
  const lm = fieldMetaOf(getModuleDef(canonRoot(listSegs[0]), st.registry), listSegs[listSegs.length - 1]);
  return lm?.type === "list_obj" && isPlainObject(lm.sub) ? lm.sub : null;
}

// 债务 put(D4 六 4):先按 itemToken 对齐,剩余新旧项按 内容 归一后相等配对为同一项(保留旧项系统子字段,
// 只改变化的子字段),剩余旧项删(被锁的保留并记 locked),剩余新项追加(发生时间 在阶段 9 派生)
function applyObjPut(st, rop) {
  const newVals = (Array.isArray(rop.value) ? rop.value : [rop.value]).map((v) => (isPlainObject(v) ? v : { 内容: v }));
  const tr = ensureList(st, rop, true);
  const listSegs = listSegsOf(rop);
  const atSeg = listSegs.length - 1;
  const oldStripped = tr.arr.map((x) => itemToken(stripSys(rop, x)));
  const newTokens = newVals.map((x) => itemToken(stripSys(rop, x)));
  const oldFree = tr.arr.map((_x, i) => i);
  const newFree = [];
  const used = new Set();
  newTokens.forEach((t, ni) => {
    const oi = oldFree.find((i) => !used.has(i) && oldStripped[i] === t);
    if (oi === undefined) newFree.push(ni);
    else used.add(oi);
  });
  const oldLeft = oldFree.filter((i) => !used.has(i));
  const pairs = [];
  const newUnpaired = [];
  for (const ni of newFree) {
    const key = noWs(newVals[ni].内容);
    const at = key ? oldLeft.findIndex((i) => isPlainObject(tr.arr[i]) && noWs(tr.arr[i].内容) === key) : -1;
    if (at < 0) newUnpaired.push(ni);
    else {
      pairs.push([oldLeft[at], ni]);
      oldLeft.splice(at, 1);
    }
  }
  let changed = false;
  for (const [oi, ni] of pairs) {
    const before = tr.arr[oi];
    const next = { ...before };
    let diff = false;
    for (const [k, v] of Object.entries(newVals[ni])) {
      if (sysSubNames(rop).includes(k) || isMissing(v)) continue;
      if (!Object.hasOwn(before, k) || !sameVal(before[k], v)) {
        next[k] = v;
        diff = true;
      }
    }
    if (!diff) continue;
    const token = itemToken(before);
    const lockK = encodePathKey(listSegs, { atSeg, kind: "t", id: token });
    if (rop.source !== SOURCE.USER && (hasLock(st, lockK) || Object.keys(st.locks).some((k) => k.startsWith(lockK + ".")))) {
      dropEntry(st, rop, "locked", { path: lockK });
      continue;
    }
    const itemRop = { ...rop, itemMark: { atSeg, kind: "t", id: tr.refs[oi] } };
    tr.arr[oi] = next;
    itemOverlay(st, itemRop, before, next, false);
    moveItemLock(st, itemRop, token, itemToken(next));
    changed = true;
  }
  for (const oi of [...oldLeft].sort((a, b) => b - a)) {
    const token = itemToken(tr.arr[oi]);
    const lockK = encodePathKey(listSegs, { atSeg, kind: "t", id: token });
    if (rop.source !== SOURCE.USER && (hasLock(st, lockK) || Object.keys(st.locks).some((k) => k.startsWith(lockK + ".")))) {
      dropEntry(st, rop, "locked", { path: lockK });
      continue;
    }
    const itemRop = { ...rop, itemMark: { atSeg, kind: "t", id: tr.refs[oi] } };
    itemOverlay(st, itemRop, tr.arr[oi], null, true);
    trackerRemove(tr, oi);
    changed = true;
  }
  for (const ni of newUnpaired) {
    const v = stripSys(rop, newVals[ni]);
    const idx = trackerPush(st, tr, v);
    noteNewItem(st, rop, tr.arr[idx]);
    changed = true;
  }
  if (!changed) return noop(st, rop);
  recordChange(st, rop);
}

// 删整个条目(D4 六 11、七(二) 2):模块行连同 rows 系统字段写进淘汰记录;角色的后代锁、覆盖层等在级联里清
function applyEntityDel(st, rop) {
  const grp = st.working[rop.root];
  if (!isPlainObject(grp) || !Object.hasOwn(grp, rop.entity)) {
    dropEntry(st, rop, "target_missing");
    return;
  }
  const before = grp[rop.entity];
  delete grp[rop.entity];
  if (MODULE_ROOTS.includes(rop.root) && !Object.keys(grp).length) delete st.working[rop.root];
  const ek = rop.entityKey;
  st.deletedEntities.add(ek);
  st.createdEntities.delete(ek);
  if (MODULE_ROOTS.includes(rop.root)) {
    st.evictedNow.push({
      module: rop.root,
      key: rop.entity,
      row: clone(before),
      sys: clone(st.rows?.[rop.root]?.[rop.entity] ?? null),
      reason: `删除·${rop.source}`,
    });
    if (isPlainObject(st.rows[rop.root])) delete st.rows[rop.root][rop.entity];
    st.newKeys.get(rop.root)?.delete(rop.entity);
  }
  recordChange(st, rop);
  if (st.direct) {
    // 条目级删除标记(D4 七(二) 2)。不用 overlayWrite:它会连带删掉 "<实体键>#rename"(底座里的同名条目
    // 已改名走、这里删的是之后新建的同名条目时,那条改名必须留着)
    overlayPut(st, ek, null, true, rop.source, before, false);
    for (const k of Object.keys(st.overlay)) {
      if (k.startsWith(ek + ".")) {
        oplogTouch(st, k, undefined, true);
        delete st.overlay[k];
      }
    }
    // 删的是本槽改名改来的条目(覆盖层里有改到这个名字的 "#rename"):改名条目撤掉,删除标记记到它在底座里的
    // 原名上。否则重提取时"改名先行 + 删除标记"与"先删 T 再把 F 改名为 T"无法区分(见 preDeleteRenameTargets)
    const chainKey = Object.keys(st.overlay).find((k) => {
      const d = decodePathKey(k);
      return d.entityOp === "rename" && d.segs[0] === rop.root && st.overlay[k]?.v?.to === rop.entity;
    });
    if (chainKey) {
      const origin = decodePathKey(chainKey).segs[1];
      oplogTouch(st, chainKey, undefined, true);
      delete st.overlay[chainKey];
      st.overlayWrites.add(chainKey);
      const ok = entityKeyOf(rop.root, origin);
      if (!isEntityDelMarker(st.overlay[ok])) overlayPut(st, ok, null, true, rop.source, undefined, true);
    }
  }
  cascadeEntity(st, ek);
}

// 条目被删时当场级联(D4 十 5,直接提交与重提取同一口径;阶段末的 cascadeDeleted 再兜一次):
// ts、incomplete、pending_delete 中该条目及其后代的键一律清掉;锁只清后代键(条目级锁照设计保留):
//  · direct:后代锁全清,本槽 lock_ops 里后代键的旧操作一并删掉(之后在同一楼新建同名条目时从干净状态开始);
//  · extract:只清不是由本槽 lock_ops 建立的后代锁(继承来的旧锁),本槽 lock_ops 是本楼保留的用户数据,不动。
//    直接提交删条目时已删掉当时的后代 lock_ops,留下的只能是之后新建同名条目时加的锁。
// 覆盖层在 extract 一律不动(D4 七(一) 4:找不到目标的条目保留,面板可移除);direct 的后代条目已在上面删掉
function cascadeEntity(st, ek) {
  const under = (k) => typeof k === "string" && k.startsWith(ek + ".");
  if (isPlainObject(st.locks)) {
    let own = null;
    if (!st.direct) {
      own = new Set();
      for (const o of Array.isArray(st.lockOps) ? st.lockOps : []) {
        if (!isPlainObject(o) || typeof o.k !== "string") continue;
        if (o.op === "lock") own.add(o.k);
        else if (o.op === "unlock") own.delete(o.k);
      }
    }
    for (const k of Object.keys(st.locks)) {
      if (!under(k) || (own && own.has(k))) continue;
      oplogMeta(st, "lock", k, st.locks[k], null);
      delete st.locks[k];
    }
  }
  if (st.direct && Array.isArray(st.lockOps)) st.lockOps = st.lockOps.filter((o) => !under(o?.k));
  if (isPlainObject(st.ts)) for (const k of Object.keys(st.ts)) if (under(k)) delete st.ts[k];
  if (isPlainObject(st.incomplete)) {
    delete st.incomplete[ek];
    for (const k of Object.keys(st.incomplete)) if (under(k)) delete st.incomplete[k];
  }
  if (Array.isArray(st.pendingDelete)) st.pendingDelete = st.pendingDelete.filter((p) => p?.k !== ek && !under(p?.k));
}

// 改名(D4 六 9,只来自 你):条目移到新键(原位置);本槽 $meta 中以旧条目键为前缀的键改写为新键;
// 继承来的锁在本槽 lock_ops 里追加 unlock 旧键与 lock 新键;可选把旧名加入 别称
function applyRename(st, rop) {
  const v = isPlainObject(rop.value) ? rop.value : {};
  const to = typeof v.to === "string" ? v.to.trim() : "";
  const grp = st.working[rop.root];
  if (!to || !isPlainObject(grp) || !Object.hasOwn(grp, rop.entity)) {
    dropEntry(st, rop, "target_missing");
    return;
  }
  if (Object.hasOwn(grp, to)) {
    dropEntry(st, rop, "target_exists");
    return;
  }
  const from = rop.entity;
  let entity = grp[from];
  const addAlias = CHAR_GROUPS.includes(rop.root) && v.addAlias === true;
  let aliasAdded = false;
  if (addAlias && isPlainObject(entity)) {
    const list = Array.isArray(entity.别称) ? [...entity.别称] : typeof entity.别称 === "string" && entity.别称.trim() ? [entity.别称] : [];
    if (!list.some((a) => typeof a === "string" && a.trim() === from)) {
      list.push(from);
      aliasAdded = true;
    }
    entity = { ...entity, 别称: list };
  }
  const next = renameKeyInPlace(grp, from, to);
  next[to] = entity;
  st.working[rop.root] = next;
  const oldK = entityKeyOf(rop.root, from);
  const newK = entityKeyOf(rop.root, to);
  if (isPlainObject(st.rows[rop.root]) && Object.hasOwn(st.rows[rop.root], from)) {
    st.rows[rop.root] = renameKeyInPlace(st.rows[rop.root], from, to);
  }
  st.ts = renameKeyPrefix(st.ts, oldK, newK);
  st.incomplete = renameKeyPrefix(st.incomplete, oldK, newK);
  st.pendingDelete = st.pendingDelete.map((p) =>
    isPlainObject(p) && typeof p.k === "string" && (p.k === oldK || p.k.startsWith(oldK + "."))
      ? { ...p, k: newK + p.k.slice(oldK.length) }
      : p,
  );
  // 本槽 lock_ops 里已有的旧键操作不改键:其中的 unlock 解的是继承来的旧键锁,改成新键就失效,重提取时旧锁
  // 复活(核验意见)。改名时仍生效的旧键锁(继承来的与本槽加的)一律由下面追加 unlock 旧键、lock 新键两条;
  // lock_ops 逐键重放,结果与直接提交后的锁表一致
  for (const k of Object.keys(st.locks)) {
    if (k !== oldK && !k.startsWith(oldK + ".")) continue;
    const nk = newK + k.slice(oldK.length);
    const e = st.locks[k];
    oplogMeta(st, "lock", k, e, null);
    oplogMeta(st, "lock", nk, st.locks[nk] ?? null, e);
    delete st.locks[k];
    st.locks[nk] = e;
    st.lockOps.push({ k, op: "unlock" });
    st.lockOps.push({ k: nk, op: "lock", scope: e.scope, until_round: e.until_round ?? null, at_round: e.at_round ?? st.R, at: e.at ?? st.now });
  }
  if (st.renameRev.has(oldK)) {
    const olds = st.renameRev.get(oldK);
    st.renameRev.delete(oldK);
    st.renameRev.set(newK, [...(st.renameRev.get(newK) ?? []), ...olds, oldK]);
  } else {
    st.renameRev.set(newK, [...(st.renameRev.get(newK) ?? []), oldK]);
  }
  st.renames.push({ root: rop.root, from, to, src: rop.source });
  st.srcMap.set(newK, rop.source);
  markTouched(st, { ...rop, entity: to, entityKey: newK });
  if (st.direct) {
    // 覆盖层:只把后代条目键改写为新名(D4 七(二) 3)。旧名上的条目级删除标记不跟着走:它删的是底座里的原条目
    // (或本楼更早被删掉的同名条目),不是正在改名的这一个;新名上已有的删除标记也原样留着、不与之合并。
    // 否则重提取时删除标记落到改名后的条目上,把它删掉、让被删的原条目复活(核验意见)
    const chainKey = Object.keys(st.overlay).find((k) => {
      const d = decodePathKey(k);
      return d.entityOp === "rename" && d.segs[0] === rop.root && st.overlay[k]?.v?.to === from;
    });
    const rk = encodePathKey([rop.root, from], null, { entityOp: "rename" });
    // 旧名上的条目不是底座里的原条目:删后重建的(旧名有删除标记),或旧名已有 "#rename"(原条目已改名走;
    // 按旧名写入一般经改名改道落到新名上,这里只是兜底)。它完全由覆盖层里的后代条目建出,改名只需给后代条目
    // 改键;写 "<旧名>#rename" 会让重提取把底座里的原条目改过来(或冲掉原条目那条改名)
    const rebuilt = !chainKey && (isEntityDelMarker(st.overlay[oldK]) || Object.hasOwn(st.overlay, rk));
    const renamed = {};
    for (const [k, e] of Object.entries(st.overlay)) {
      if (k.startsWith(oldK + ".")) {
        const nk = newK + k.slice(oldK.length);
        oplogTouch(st, k, undefined, true);
        oplogTouch(st, nk, undefined, true);
        renamed[nk] = e;
        st.overlayWrites.add(nk);
      } else if (!Object.hasOwn(renamed, k)) renamed[k] = e;
    }
    st.overlay = renamed;
    if (chainKey) {
      // 旧名本身来自本槽更早的改名:更新那一条的 to(链式合并)。addAlias 只取第一步的:之后各步追加进别称的
      // 中间名由各自的 "#add:" 条目重放,合并条目的 addAlias 只管原始名
      const e = st.overlay[chainKey];
      const origin = decodePathKey(chainKey).segs[1];
      if (origin === to) {
        oplogTouch(st, chainKey, e.v, false);
        delete st.overlay[chainKey];
        st.overlayWrites.add(chainKey);
        // 改回原名:这个名字上更早的删除标记删的是原条目改走之后占过这个名字、又被删掉的条目(改名进来的等);
        // 改名条目撤掉后它会在重提取时删掉原条目,所以一并撤掉
        if (isEntityDelMarker(st.overlay[newK])) {
          oplogTouch(st, newK, undefined, true);
          delete st.overlay[newK];
          st.overlayWrites.add(newK);
        }
        if (e.v?.addAlias === true && CHAR_GROUPS.includes(rop.root)) foldRenameAlias(st, rop.root, to);
      } else {
        overlayPut(st, chainKey, { to, addAlias: !!e.v?.addAlias }, false, rop.source, e.v, false);
      }
    } else if (!rebuilt) {
      // addAlias 记实际效果:旧名此刻已在 别称 里(底座本来就有,或本楼先由新增、改值写进来)时记为假,
      // 重提取时改名先行不再追加,由底座或那些覆盖层条目给出(否则底座里没有、而本楼改值写进来的会被加两次)
      overlayPut(st, rk, { to, addAlias: aliasAdded }, false, rop.source, undefined, true);
    }
    // 追加进别称的旧名另记一条新增项:合并后的改名条目只带原始名,链上中间名的别称、以及本楼新建(底座里没有、
    // 改名先行不会执行)的条目的别称,重提取时都靠它重放
    if (aliasAdded) {
      addOverlay(st, { segs: [rop.root, to, "别称"], entity: to, source: rop.source }, from);
    }
  }
}

// ------------------------------------------------------------------ 覆盖层记录(direct,D4 七(二))与操作日志

function oplogTouch(st, k, before, beforeMissing) {
  if (!st.direct || st.oplogOps.has(k)) return;
  st.oplogOps.set(k, {
    k,
    b: beforeMissing ? null : clone(before) ?? null,
    bd: !!beforeMissing,
    ovb: Object.hasOwn(st.overlay, k) ? clone(st.overlay[k]) : null,
  });
}

// 元数据类改动(锁、钉选、带入、待确认删除)记进操作日志:键加 "$<类>:" 前缀,供撤销区分
function oplogMeta(st, kind, k, before, after) {
  if (!st.direct) return;
  const key = `$${kind}:${k}`;
  if (!st.oplogOps.has(key)) {
    st.oplogOps.set(key, { k: key, b: clone(before) ?? null, bd: isMissing(before), ovb: null, m: kind });
  }
  const e = st.oplogOps.get(key);
  e.a = clone(after) ?? null;
  e.ad = isMissing(after);
}

function overlayPut(st, key, v, del, src, before, beforeMissing) {
  oplogTouch(st, key, before, beforeMissing);
  st.overlay[key] = { v: del ? null : clone(v), del: !!del, src, at: st.now, rev: null };
  st.overlayWrites.add(key);
}

// 字段级覆盖层条目;del 为真时写删除标记
function overlayWrite(st, key, v, del, src, before, beforeMissing) {
  if (!st.direct) return;
  overlayPut(st, key, v, del, src, before, beforeMissing);
  if (del) {
    // 删除一个字段(或列表)时,其项条目随之移除
    for (const k of Object.keys(st.overlay)) {
      if (k !== key && (k.startsWith(key + "#") || k.startsWith(key + "."))) {
        oplogTouch(st, k, undefined, true);
        delete st.overlay[k];
      }
    }
  }
}

// 现有列表项的覆盖层条目:后续编辑合并进该项最初的条目(按已有条目 v 的 token 回查);"#add:" 新增项的
// 后续编辑更新该条目的 v,删除时直接移除该条目;否则以 "#t:<编辑前的项引用>" 为键新建
function itemOverlay(st, rop, before, after, del) {
  if (!st.direct) return;
  const listSegs = listSegsOf(rop);
  const atSeg = listSegs.length - 1;
  const listKey = encodePathKey(listSegs);
  const beforeToken = itemToken(before);
  markRenameAliasItem(st, listSegs, before);
  let key = null;
  for (const [k, e] of Object.entries(st.overlay)) {
    if (!k.startsWith(listKey + "#")) continue;
    const d = decodePathKey(k);
    if (!d.item || !isPlainObject(e) || e.del) continue;
    if (d.item.kind !== "add" && d.item.kind !== "t") continue;
    if (!isMissing(e.v) && itemToken(e.v) === beforeToken) {
      key = k;
      break;
    }
  }
  // 对象项找不到同值的记录时,按业务身份找唯一一条手加记录:重提取时你手加的项被模型写出的同一项顶替(或带入时
  // 领养了模型写的那一项),此刻列表里显示的是模型那一项(发生时间 不同),你改它删它都是在改删那条手加
  const objSubs = listObjSubsAt(st, listSegs);
  if (!key && objSubs && isPlainObject(before)) {
    const want = bizTokenBy(objSubs, before);
    const hits = Object.entries(st.overlay).filter(([k, e]) => {
      if (!k.startsWith(listKey + "#") || !isPlainObject(e) || e.del || e.twin || !isPlainObject(e.v)) return false;
      return decodePathKey(k).item?.kind === "add" && bizTokenBy(objSubs, e.v) === want;
    });
    if (hits.length === 1) key = hits[0][0];
  }
  if (key && decodePathKey(key).item.kind === "add") {
    const prevAdd = isPlainObject(st.overlay[key]) ? st.overlay[key] : null;
    const keepAddMarks = () => {
      if (typeof prevAdd?.ob === "string") st.overlay[key].ob = prevAdd.ob;
      if (prevAdd?.twin === true) st.overlay[key].twin = true;
    };
    if (del) {
      // 不移除条目,改成删除标记(对 D4 七(二) 1"直接移除"的偏离,核验意见):追加这一项时列表可能随之建出
      // (原来缺失)或由单个字串转成了列表,删掉这一项不撤销这一点;移除条目后重提取不再建出或转换列表,
      // 直接提交留下空列表或单项列表、重提取却是缺失或字串。删除标记的 "#add:" 条目重放时不追加项,只保证
      // 条目还在时列表本身在;之后再加回同值时由新增条目原位覆盖
      overlayPut(st, key, null, true, rop.source, before, false);
      keepAddMarks();
      st.overlayItemRefs.delete(key);
    } else {
      overlayPut(st, key, after, false, rop.source, before, false);
      keepAddMarks();
      if (isPlainObject(after)) st.overlayItemRefs.set(key, after);
    }
    return;
  }
  if (!key) {
    const ref = rop.itemMark?.kind === "t" ? String(rop.itemMark.id) : beforeToken;
    key = encodePathKey(listSegs, { atSeg, kind: "t", id: ref });
  }
  // bt:该项最初的业务 token(去掉系统子字段)。模型本轮新建的对象项在重提取时要到派生之后才成形,世界时间变了
  // 发生时间 也跟着变,键里的 token 对不上时按它唯一匹配(见 lateItemReplay);合并进已有条目时沿用最初的值
  const prevBt = isPlainObject(st.overlay[key]) ? st.overlay[key].bt : undefined;
  overlayPut(st, key, after, del, rop.source, before, false);
  const bt = typeof prevBt === "string" ? prevBt : isPlainObject(before) && sysSubNames(rop).length ? itemToken(stripSys(rop, before)) : null;
  if (bt) st.overlay[key].bt = bt;
  if (!del && isPlainObject(after)) st.overlayItemRefs.set(key, after);
}

// 改名时按 addAlias 追加进 别称 的原始名,之后被你删掉或改掉(核验意见):重提取时改名先行仍会先把原始名加回来,
// 只移除或更新那条 "#add:" 条目,原始名就会回来。所以这次改动按改名后列表里已有的项记 "#t:" 条目(由调用方
// 接着写);"#add:" 条目不删,改成删除标记,作为"原始名是改名追加的"记号:它在重提取时不追加任何项,只保证
// 列表本身在(追加时建出的空列表、由单个字串转成的列表);改回原名、改名条目撤掉时据此把 "#t:" 条目折回
// "#add:"(见 foldRenameAlias)。链上中间名只由各自的 "#add:" 条目重放,不走这里
function markRenameAliasItem(st, listSegs, before) {
  if (listSegs.length !== 3 || !CHAR_GROUPS.includes(listSegs[0]) || listSegs[2] !== "别称") return;
  if (typeof before !== "string") return;
  // 整个 别称 字段另有覆盖层条目(先删了字段再改名)时,重提取先由改名加上原始名、再被字段删除条目清掉,
  // 原始名只靠 "#add:" 条目补回,按普通新增项处理即可
  if (Object.hasOwn(st.overlay, encodePathKey(listSegs))) return;
  const hit = Object.entries(st.overlay).some(([k, e]) => {
    if (!isPlainObject(e) || !isPlainObject(e.v) || e.v.addAlias !== true || e.v.to !== listSegs[1]) return false;
    const d = decodePathKey(k);
    return d.entityOp === "rename" && d.segs.length === 2 && d.segs[0] === listSegs[0] && d.segs[1] === before;
  });
  if (!hit) return;
  const listKey = encodePathKey(listSegs);
  const tok = itemToken(before);
  for (const [k, e] of Object.entries(st.overlay)) {
    if (!k.startsWith(listKey + "#") || !isPlainObject(e) || e.del || isMissing(e.v) || itemToken(e.v) !== tok) continue;
    if (decodePathKey(k).item?.kind !== "add") continue;
    overlayPut(st, k, null, true, e.src ?? SOURCE.USER, e.v, false);
    st.overlayItemRefs.delete(k);
  }
}

// 改回原名(改名条目撤掉)时,原始名不再由改名先行追加:记号("#add:" 删除标记)在时,针对原始名那一项的
// "#t:" 条目失去了依托——删除的直接撤掉(记号留着,重提取时列表照样建出或转换);改值的折回 "#add:" 条目
function foldRenameAlias(st, root, name) {
  const listSegs = [root, name, "别称"];
  const listKey = encodePathKey(listSegs);
  const tok = itemToken(name);
  const addKey = Object.keys(st.overlay).find((k) => {
    if (!k.startsWith(listKey + "#") || !isPlainObject(st.overlay[k]) || !st.overlay[k].del) return false;
    const it = decodePathKey(k).item;
    return it?.kind === "add" && (it.id === tok || String(it.id).startsWith(tok + "~"));
  });
  if (!addKey) return;
  const tKey = encodePathKey(listSegs, { atSeg: 2, kind: "t", id: tok });
  const te = st.overlay[tKey];
  if (!isPlainObject(te)) return;
  oplogTouch(st, tKey, undefined, true);
  delete st.overlay[tKey];
  st.overlayWrites.add(tKey);
  if (!te.del && !isMissing(te.v)) overlayPut(st, addKey, te.v, false, te.src ?? SOURCE.USER, undefined, true);
}

// 新增项的覆盖层条目 "#add:<首次写入值的 token>"
// 同一键上已有一条仍生效、但值已被改成别的的新增项条目(先加了这个值、又把它改掉,再加一次这个值)时换用
// "<token>~n",不覆盖前一条(核验意见);key 只作区分,重放按 v 找项
function addOverlay(st, rop, v, element = null) {
  if (!st.direct) return;
  const listSegs = listSegsOf(rop);
  const key = addOverlayKey(st, listSegs, itemToken(v));
  // 加回一个删过的新增项:删除标记先拿掉再写,新条目排到覆盖层末尾(重放按插入序追加,与这一项此刻在列表末尾一致)
  if (isPlainObject(st.overlay[key]) && st.overlay[key].del) {
    oplogTouch(st, key, undefined, true);
    delete st.overlay[key];
  }
  overlayPut(st, key, v, false, rop.source, undefined, true);
  markAddIdentity(st, key, listSegs, v, element);
  if (element && isPlainObject(element)) st.overlayItemRefs.set(key, element);
}

// "#add:<token>" 键;同一键上已有一条仍生效、但值已被改成别的的新增项条目时换用 "<token>~n"
function addOverlayKey(st, listSegs, tok) {
  const atSeg = listSegs.length - 1;
  let key = encodePathKey(listSegs, { atSeg, kind: "add", id: tok });
  for (let n = 2; ; n++) {
    const e = st.overlay[key];
    if (!isPlainObject(e) || e.del || isMissing(e.v) || itemToken(e.v) === tok) break;
    key = encodePathKey(listSegs, { atSeg, kind: "add", id: `${tok}~${n}` });
  }
  return key;
}

// 对象项手加记录的身份:ob 为这一项最初的业务身份(之后被改或删,重提取时仍能认出模型写出的同一项);列表里此刻
// 已有业务相同的另一项时记 twin,表示你有意多加了一份,重放与带入时不被模型写出的同样一项顶替
function markAddIdentity(st, key, listSegs, v, element) {
  if (!isPlainObject(st.overlay[key])) return;
  const subs = listObjSubsAt(st, listSegs);
  if (!subs) {
    if (typeof v === "string" || typeof v === "number") st.overlay[key].ob = itemToken(v);
    return;
  }
  if (!isPlainObject(v)) return;
  const ob = bizTokenBy(subs, v);
  st.overlay[key].ob = ob;
  const lr = getAt(st.working, listSegs);
  const list = lr.found && Array.isArray(lr.value) ? lr.value : [];
  if (list.some((x) => x !== element && isPlainObject(x) && bizTokenBy(subs, x) === ob)) st.overlay[key].twin = true;
}

// ------------------------------------------------------------------ 元操作(D4 六 13)

function applyMetaOps(st, metaOps) {
  for (const mo of Array.isArray(metaOps) ? metaOps : []) {
    if (!isPlainObject(mo) || typeof mo.k !== "string") continue;
    if (mo.source && mo.source !== SOURCE.USER) {
      st.warnings.push(`meta_op_source:${mo.kind}`);
      continue;
    }
    const k = mo.k;
    const dec = decodePathKey(k);
    const root = canonRoot(dec.segs[0]);
    switch (mo.kind) {
      case "lock": {
        if (getModuleDef(root, st.registry)?.lockable === false) {
          st.warnings.push(`not_lockable:${k}`);
          break;
        }
        const e = { scope: mo.scope ?? "field", until_round: mo.until_round ?? null, at_round: st.R, at: st.now };
        oplogMeta(st, "lock", k, st.locks[k] ?? null, e);
        st.locks[k] = e;
        st.lockOps.push({ k, op: "lock", scope: e.scope, until_round: e.until_round, at_round: st.R, at: st.now });
        break;
      }
      case "unlock": {
        oplogMeta(st, "lock", k, st.locks[k] ?? null, null);
        delete st.locks[k];
        st.lockOps.push({ k, op: "unlock" });
        break;
      }
      case "lock_expiry": {
        const before = st.locks[k] ?? null;
        if (before) {
          const e = { ...before, until_round: mo.until_round ?? null };
          oplogMeta(st, "lock", k, before, e);
          st.locks[k] = e;
        }
        st.lockOps.push({ k, op: "expiry", until_round: mo.until_round ?? null });
        break;
      }
      case "pin":
      case "unpin": {
        if (dec.segs.length !== 2 || !MODULE_ROOTS.includes(root)) break;
        const key = dec.segs[1];
        if (!isPlainObject(st.rows[root]) || !isPlainObject(st.rows[root][key])) {
          st.warnings.push(`pin_target_missing:${k}`);
          break;
        }
        const before = !!st.rows[root][key].pin;
        const row = { ...st.rows[root][key] };
        if (mo.kind === "pin") row.pin = true;
        else delete row.pin;
        st.rows[root] = { ...st.rows[root], [key]: row };
        oplogMeta(st, "pin", k, before, mo.kind === "pin");
        break;
      }
      case "carry_done":
      case "carry_dismiss": {
        if (isPlainObject(st.origin)) {
          const before = clone(st.origin);
          st.origin = { ...st.origin, carried: true };
          delete st.origin.overlay_copy;
          oplogMeta(st, "origin", "origin", before, st.origin);
        }
        break;
      }
      case "remove_overlay": {
        if (Object.hasOwn(st.overlay, k)) {
          oplogTouch(st, k, undefined, true);
          delete st.overlay[k];
          st.overlayWrites.add(k);
        }
        break;
      }
      case "adopt_add": {
        // 带入(D7 十 8):目标格的模型也写了你在原格手加的那一项(对象项,业务相同),不追加第二份,只在本格覆盖层
        // 记下这条手加并指向那一项;你在原格改过的业务字段套上去。之后本格重提取:模型写了由它顶替,没写就按手加补回
        const listSegs = [root, ...dec.segs.slice(1)];
        const subs = listObjSubsAt(st, listSegs);
        if (!subs) {
          // 文本项:目标列表里的同一项(按最初的值)记成这条手加;你改过的值替换上去
          if (typeof mo.v !== "string" || !mo.v) {
            st.warnings.push(`adopt_add_bad:${k}`);
            break;
          }
          const tok0 = typeof mo.ob === "string" && mo.ob ? mo.ob : itemToken(mo.v);
          const lr0 = getAt(st.working, listSegs);
          const list0 = lr0.found && Array.isArray(lr0.value) ? lr0.value : null;
          const at = list0 ? list0.findIndex((x) => !isPlainObject(x) && itemToken(x) === tok0) : -1;
          if (at < 0) {
            st.warnings.push(`adopt_add_missing:${k}`);
            break;
          }
          const before0 = list0[at];
          if (!list0.some((x, j) => j !== at && itemToken(x) === itemToken(mo.v))) list0[at] = mo.v;
          const key0 = addOverlayKey(st, listSegs, itemToken(list0[at]));
          if (isPlainObject(st.overlay[key0]) && st.overlay[key0].del) {
            oplogTouch(st, key0, undefined, true);
            delete st.overlay[key0];
          }
          overlayPut(st, key0, list0[at], false, SOURCE.USER, before0, false);
          st.overlay[key0].ob = tok0;
          if (before0 !== list0[at]) st.srcMap.set(encodePathKey(listSegs), SOURCE.USER);
          break;
        }
        if (!isPlainObject(mo.v)) {
          st.warnings.push(`adopt_add_bad:${k}`);
          break;
        }
        const ob = typeof mo.ob === "string" && mo.ob ? mo.ob : bizTokenBy(subs, mo.v);
        const lr = getAt(st.working, listSegs);
        const list = lr.found && Array.isArray(lr.value) ? lr.value : null;
        const taken = st.adoptedItems ?? (st.adoptedItems = new Set());
        let i = -1;
        if (list) {
          for (let j = list.length - 1; j >= 0; j--) {
            if (isPlainObject(list[j]) && !taken.has(list[j]) && bizTokenBy(subs, list[j]) === ob) {
              i = j;
              break;
            }
          }
        }
        if (i < 0) {
          st.warnings.push(`adopt_add_missing:${k}`);
          break;
        }
        const before = list[i];
        const next = { ...before };
        for (const [sk, sm] of Object.entries(subs)) {
          if (isSystemField(sm)) continue;
          if (Object.hasOwn(mo.v, sk)) next[sk] = clone(mo.v[sk]);
          else delete next[sk];
        }
        list[i] = next;
        taken.add(next);
        const key = addOverlayKey(st, listSegs, itemToken(next));
        if (isPlainObject(st.overlay[key]) && st.overlay[key].del) {
          oplogTouch(st, key, undefined, true);
          delete st.overlay[key];
        }
        overlayPut(st, key, next, false, SOURCE.USER, before, false);
        st.overlay[key].ob = ob;
        st.overlayItemRefs.set(key, next);
        if (!sameVal(before, next)) st.srcMap.set(encodePathKey(listSegs), SOURCE.USER);
        break;
      }
      case "pending_delete_dismiss": {
        const idx = st.pendingDelete.findIndex((p) => p?.k === k);
        if (idx >= 0) {
          oplogMeta(st, "pending", k, st.pendingDelete[idx], null);
          st.pendingDelete.splice(idx, 1);
        }
        break;
      }
      default:
        st.warnings.push(`unknown_meta_op:${mo.kind}`);
    }
  }
}

// 阶段 6 的对外入口(单测按阶段调用):在 working 的副本上逐条应用,返回 {working, changes, touchedEntities, dropped}
export function applyOps(working, rops, opts = {}) {
  const st = miniState(working, opts);
  for (const r of Array.isArray(rops) ? rops : []) applyOne(st, r);
  flushPendingAddOverlay(st);
  return {
    working: st.working,
    changes: diffBusiness(st.pre, st.working, st.registry).map((c) => ({ ...c, src: srcOfKey(st, c.k) })),
    touchedEntities: Object.fromEntries([...st.touched].map(([m, s]) => [m, [...s]])),
    dropped: st.dropped,
    echoCount: st.echoCount,
    notes: st.notes,
  };
}

function miniState(working, opts) {
  const w = clone(isPlainObject(working) ? working : {});
  return {
    direct: opts.mode === "direct",
    extract: opts.mode !== "direct",
    registry: opts.registry ?? buildEffectiveRegistry({ activeModules: opts.activeModules ?? [] }),
    working: w,
    pre: clone(w),
    locks: normalizeLocks(opts.locks),
    lockOps: [],
    overlay: {},
    rows: {},
    ts: {},
    incomplete: {},
    pendingDelete: [],
    renameRev: new Map(),
    renames: [],
    srcMap: new Map(),
    writtenPaths: new Set(),
    touched: new Map(),
    touchedEntities: new Set(),
    touchedFieldKeys: new Set(),
    newKeys: new Map(),
    newSrc: new Map(),
    createdEntities: new Set(),
    deletedEntities: new Set(),
    evictedNow: [],
    newItems: new Map(),
    newItemSubs: new WeakMap(),
    newDebtItems: [],
    lateItemOverlay: [],
    trackers: new Map(),
    newRefSeq: 0,
    overlayWrites: new Set(),
    overlayItemRefs: new Map(),
    pendingAddOverlay: [],
    incompleteNow: new Set(),
    oplogOps: new Map(),
    dropped: [],
    notes: [],
    echoCount: 0,
    invalidCount: 0,
    counts: { converted: 0 },
    R: opts.R ?? 0,
    now: opts.now ?? "",
    warnings: [],
    defaultSource: SOURCE.MODEL,
    curMeta: null,
  };
}

// ------------------------------------------------------------------ 阶段 7 覆盖层重放(extract,D4 七(一))

function overlayCategory(k, e) {
  const d = decodePathKey(k);
  if (d.entityOp === "rename") return { cat: "rename", d };
  if (d.item?.kind === "t") return { cat: "item", d };
  if (d.item?.kind === "add") return { cat: "add", d };
  if (e?.del) return { cat: "del", d };
  return { cat: "value", d };
}

function replayOverlay(st) {
  if (!st.curMeta || !isPlainObject(st.overlay)) return;
  // 覆盖层重放之前的数据(阶段 6 之后):文本项"模型这次写出"只认此刻已在、底座里没有的项,不认重放中由你的改动变出来的
  const beforeReplay = clone(st.working);
  const conflict = (k, reason, e) => {
    dropEntry(st, { source: e?.src ?? SOURCE.USER, line: 0, raw: "" }, "overlay_conflict", { path: k, detail: { reason } });
  };
  // 改名先行的冲突(每条只记一次)。两个名字在底座里都不存在的改名,新名条目此刻已在(本楼模型建的条目被你
  // 改了名,重提取时模型按旧名写入经改名改道落到新名上)时不算冲突(核验意见)
  for (const c of st.renameConflicts) {
    if (c.reason === "none_exist" && isPlainObject(st.working?.[c.root]) && Object.hasOwn(st.working[c.root], c.to)) continue;
    conflict(c.k, c.reason, st.overlay[c.k]);
  }
  const groups = { del: [], value: [], item: [], add: [] };
  for (const [k, e] of Object.entries(st.overlay)) {
    if (!isPlainObject(e)) continue;
    const { cat, d } = overlayCategory(k, e);
    if (cat === "rename") continue;
    if (!d.segs.length) continue;
    const root = canonRoot(d.segs[0]);
    if (MODULE_ROOTS.includes(root) && !st.active.has(root)) continue; // 未启用模块:跳过并保留
    groups[cat].push({ k, e, d, root });
  }
  // 覆盖层里带条目级删除标记的条目:直接提交写删除标记时已清掉当时的后代条目,留下的后代条目只能是之后在本楼
  // 删后重建(同名新建、恢复淘汰行)时写的,所以它们按新建重放,不算"条目已被删"的冲突(核验意见)
  const delMarked = new Set();
  for (const { d, root } of groups.del) {
    if (d.segs.length === 2 && getModuleDef(root, st.registry)?.kind === "entity_dict") delMarked.add(entityKeyOf(root, d.segs[1]));
  }
  // 条目已被删:只看本批模型与代码删掉的(底座里有、现在没有);被覆盖层自身删除组删掉的不算,见上
  const entityGone = (root, segs) => {
    if (segs.length < 2) return false;
    const def = getModuleDef(root, st.registry);
    if (def?.kind !== "entity_dict") return false;
    if (delMarked.has(entityKeyOf(root, segs[1]))) return false;
    const existedPre = isPlainObject(st.pre?.[root]) && Object.hasOwn(st.pre[root], segs[1]);
    const existsNow = isPlainObject(st.working?.[root]) && Object.hasOwn(st.working[root], segs[1]);
    return existedPre && !existsNow;
  };
  // 覆盖层重放建出的条目(你 在本楼新建或删后重建的角色与簿册行)登记为本轮新建,newSrc 取该覆盖层条目的来源
  const touchRow = (root, segs, src) => {
    if (segs.length < 2 || getModuleDef(root, st.registry)?.kind !== "entity_dict") return;
    const existsBefore = isPlainObject(st.working?.[root]) && Object.hasOwn(st.working[root], segs[1]);
    if (!existsBefore) noteCreated(st, root, segs[1], src ?? SOURCE.USER, { fromOverlay: true });
  };
  // 实体与字段的删除条目(改名先行之前已执行过的跳过,见 preDeleteRenameTargets)
  for (const { k, e, d, root } of groups.del) {
    if (st.preDeleted.has(k)) {
      st.userWill.add(k);
      continue;
    }
    const segs = [root, ...d.segs.slice(1)];
    const r = getAt(st.working, segs);
    if (r.found) {
      if (segs.length === 2 && getModuleDef(root, st.registry)?.kind === "entity_dict") {
        applyEntityDel(st, fakeRop(st, segs, "del", e.src));
      } else {
        unsetAt(st.working, segs);
        st.srcMap.set(encodePathKey(segs), e.src ?? SOURCE.USER);
      }
    } else if (segs.length === 2) {
      st.deletedEntities.add(encodePathKey(segs));
    }
    st.userWill.add(k);
  }
  // 值条目
  for (const { k, e, d, root } of groups.value) {
    const segs = [root, ...d.segs.slice(1)];
    if (entityGone(root, segs)) {
      conflict(k, "entity_gone", e);
      continue;
    }
    touchRow(root, segs, e.src);
    const cur = getAt(st.working, segs);
    if (!cur.found || !sameVal(cur.value, e.v)) setAt(st.working, segs, clone(e.v));
    st.srcMap.set(encodePathKey(segs), e.src ?? SOURCE.USER);
    st.userWill.add(k);
  }
  // "#t:" 项条目:按键里的项引用找项,替换或删除。列表还是单个字串时先转成单项列表:直接提交里能对它记项条目,
  // 说明当时已经由追加转成了列表(ensureList),而 "#add:" 条目排在本组之后才重放(核验意见)
  // 同一列表里同 token 的 "#add:" 删除标记:这一项是追加进来的(改名追加的原始名被删改后留下,见
  // markRenameAliasItem),重放时可能根本没被追加(改名没能在底座上执行:条目是本楼新建的)。这时 "#t:" 找不到
  // 项不算冲突,改值的留到新增组、在标记的位置追加(核验意见)
  const tokOf = (id) => String(id).split("~")[0];
  const hasAddMark = (listSegs, id) => {
    const listKey = encodePathKey(listSegs);
    return Object.keys(st.overlay).some((k2) => {
      if (!k2.startsWith(listKey + "#") || !st.overlay[k2]?.del) return false;
      const it = decodePathKey(k2).item;
      return it?.kind === "add" && tokOf(it.id) === tokOf(id);
    });
  };
  // 本轮模型新建的对象项(债务等)要到阶段 9 补 发生时间、阶段 11 补缺省才成形,而直接提交记下的 "#t:" 项引用
  // 取的是成形后的 token:这类列表里按项引用找不到的条目挪到派生之后再匹配(lateItemReplay),不当场判冲突,
  // 删除条目也不当作"项已不在"跳过
  const freshModelItems = new Set(
    st.newDebtItems.filter((it) => !it.fromOverlay && isPlainObject(it.element)).map((it) => it.element),
  );
  const lateEligible = (root, listSegs, list) => {
    if (!freshModelItems.size || !list.some((x) => freshModelItems.has(x))) return false;
    return fieldMetaOf(getModuleDef(root, st.registry), listSegs[listSegs.length - 1])?.type === "list_obj";
  };
  const deferred = new Map();
  for (const { k, e, d, root } of groups.item) {
    const listSegs = [root, ...d.segs.slice(1, d.item.atSeg + 1)];
    const subSegs = d.segs.slice(d.item.atSeg + 1);
    let lr = getAt(st.working, listSegs);
    if (lr.found && typeof lr.value === "string" && lr.value.trim()) {
      setAt(st.working, listSegs, [lr.value]);
      lr = getAt(st.working, listSegs);
    }
    const defer = () => {
      if (e.del || subSegs.length || !hasAddMark(listSegs, d.item.id)) return false;
      deferred.set(`${encodePathKey(listSegs)}\u0000${tokOf(d.item.id)}`, e);
      st.userWill.add(k);
      return true;
    };
    if (!lr.found || !Array.isArray(lr.value)) {
      if (e.del) {
        st.userWill.add(k);
        continue;
      }
      if (defer()) continue;
      conflict(k, "list_gone", e);
      continue;
    }
    const list = lr.value;
    const refs = itemRefs(list);
    const i = refs.findIndex((r) => r.ref === d.item.id);
    if (i < 0) {
      if (lateEligible(root, listSegs, list)) {
        st.lateItemOverlay.push({ k, e, d, root, listSegs, subSegs });
        st.userWill.add(k);
        continue;
      }
      if (e.del || (!isMissing(e.v) && list.some((x) => itemToken(x) === itemToken(e.v)))) {
        st.userWill.add(k);
        continue;
      }
      if (defer()) continue;
      conflict(k, "item_gone", e);
      continue;
    }
    if (subSegs.length) {
      if (!isPlainObject(list[i])) {
        conflict(k, "item_shape", e);
        continue;
      }
      list[i] = { ...list[i] };
      if (e.del) delete list[i][subSegs[0]];
      else list[i][subSegs[0]] = clone(e.v);
    } else if (e.del) {
      list.splice(i, 1);
    } else {
      list[i] = clone(e.v);
    }
    st.srcMap.set(encodePathKey(listSegs), e.src ?? SOURCE.USER);
    st.userWill.add(k);
  }
  // "#add:" 新增项:当前列表里没有与 v 同 token 的项时追加。缺失的列表新建;单个字串先转成单项列表(与直接
  // 提交时追加的 ensureList 同一口径,否则重提取会把原来那一项冲掉)
  const listOf = (listSegs, lr, src) => {
    if (lr.found && Array.isArray(lr.value)) return lr.value;
    const list = typeof lr.value === "string" && lr.value.trim() ? [lr.value] : [];
    setAt(st.working, listSegs, list);
    st.srcMap.set(encodePathKey(listSegs), src ?? SOURCE.USER);
    return list;
  };
  // 改名先行追加的旧名排到它在覆盖层里的先后位置(见 pendingRenameAliases):轮到对应的 "#add:" 条目(或它
  // 被删改后留下的删除标记)时,把那一项(被改过值的取 "#t:" 条目的现值)挪到列表末尾,之后的新增项接在后面
  const lockHeld = (listSegs) => {
    for (let i = 1; i <= listSegs.length; i++) if (st.lockValuePaths?.has(encodePathKey(listSegs.slice(0, i)))) return true;
    return false;
  };
  const moveRenameAlias = (listSegs, tok, curV) => {
    const pend = st.renameAliasAdds.get(encodePathKey(listSegs));
    if (!pend?.has(tok)) return;
    pend.delete(tok);
    if (lockHeld(listSegs)) return;
    const lr = getAt(st.working, listSegs);
    if (!lr.found || !Array.isArray(lr.value) || isMissing(curV)) return;
    const at = lr.value.findIndex((x) => itemToken(x) === itemToken(curV));
    if (at >= 0 && at < lr.value.length - 1) lr.value.push(...lr.value.splice(at, 1));
  };
  // 对象项的 "#add:" 条目与本轮模型新建的某一项业务相同(去掉系统子字段后比):模型这次也写出了你手加的那一项,
  // 不再追加第二份(文本列表按同值去重,这里是对象项的同一口径)。新建项此刻还没有派生子字段与缺省(阶段 9、11
  // 才补),按 lateItemReplay 同一口径补齐缺省再比。只认本轮模型新建的项:底座里原有的同样内容不算,你在它之外
  // 另加的一份照常追加;每个新建项只顶替一条。同一列表里有挪到派生之后的 "#t:" 条目(你改过或删过的模型新建项)
  // 与它业务相同时不顶替:文本列表的项条目先于新增组执行,这里同样让那一项先归那条改动,你另加的这一份照常追加
  // 手加记录带 ob(最初的业务身份)时按 ob 认:你改过或删过这一项之后,模型写出的仍是它最初的样子;有意多加的一份
  // (twin)不顶替
  const absorbed = new Set();
  const freshTwin = (root, listSegs, list, e) => {
    if (!freshModelItems.size || !isPlainObject(e) || e.twin === true) return null;
    const subs = listObjSubsAt(st, listSegs);
    if (!subs) return null;
    const want = typeof e.ob === "string" && e.ob ? e.ob : isPlainObject(e.v) ? bizTokenBy(subs, e.v) : null;
    if (!want) return null;
    const lk = encodePathKey(listSegs);
    if (st.lateItemOverlay.some((x) => x.e?.bt === want && encodePathKey(x.listSegs) === lk)) return null;
    return list.find((x) => isPlainObject(x) && freshModelItems.has(x) && !absorbed.has(x) && bizTokenBy(subs, x) === want) ?? null;
  };
  // 文本项:列表里 token 为 tok、底座里没有、也不是覆盖层本轮追加的那一项的下标(模型这次写出的);文本列表同值去重,
  // 至多一项
  const overlayTextPushed = new Set();
  const freshTextAt = (listSegs, list, tok) => {
    if (typeof tok !== "string" || !tok || overlayTextPushed.has(`${encodePathKey(listSegs)}\u0000${tok}`)) return -1;
    // 被锁的列表此刻是本楼现值(见 applyLockedValues),里面的项不是模型这次写出的
    if (lockHeld(listSegs)) return -1;
    const listAt = (src) => {
      const r = getAt(src, listSegs);
      return r.found && Array.isArray(r.value) ? r.value : typeof r.value === "string" && r.value.trim() ? [r.value] : [];
    };
    if (listAt(st.pre).some((x) => itemToken(x) === tok)) return -1;
    if (!listAt(beforeReplay).some((x) => itemToken(x) === tok)) return -1;
    return list.findIndex((x) => !isPlainObject(x) && itemToken(x) === tok);
  };
  // 顶替时把你改过的业务字段套到模型写的那一项上(就地改,保留它在本轮新建项登记里的身份,阶段 9、11 照常派生与补缺省)
  const adoptInto = (listSegs, item, v) => {
    const subs = listObjSubsAt(st, listSegs);
    if (!subs || !isPlainObject(item) || !isPlainObject(v)) return;
    for (const [sk, sm] of Object.entries(subs)) {
      if (isSystemField(sm)) continue;
      if (Object.hasOwn(v, sk)) {
        if (!sameVal(item[sk], v[sk])) item[sk] = clone(v[sk]);
      } else if (Object.hasOwn(item, sk)) {
        delete item[sk];
      }
    }
  };
  for (const { k, e, d, root } of groups.add) {
    const listSegs = [root, ...d.segs.slice(1, d.item.atSeg + 1)];
    if (e.del || isMissing(e.v)) {
      // 删除标记的 "#add:" 条目(新增项被删后留下,见 itemOverlay 与 markRenameAliasItem):不追加项,只保证
      // 条目还在时列表本身在
      const ent = getAt(st.working, listSegs.slice(0, -1));
      if (e.del && ent.found && isPlainObject(ent.value)) listOf(listSegs, getAt(st.working, listSegs), e.src);
      // 手加记录被删:模型这次又写出了同一项(对象项按最初的业务身份认,文本项按最初的值认)时一并删掉,与直接提交
      // 后这一项不在一致
      if (e.del && typeof e.ob === "string" && e.twin !== true) {
        const lr0 = getAt(st.working, listSegs);
        const list0 = lr0.found && Array.isArray(lr0.value) ? lr0.value : null;
        const hit = list0 ? freshTwin(root, listSegs, list0, e) : null;
        if (hit) {
          absorbed.add(hit);
          list0.splice(list0.indexOf(hit), 1);
          st.srcMap.set(encodePathKey(listSegs), e.src ?? SOURCE.USER);
        } else if (list0 && !listObjSubsAt(st, listSegs)) {
          const at = freshTextAt(listSegs, list0, e.ob);
          if (at >= 0) {
            list0.splice(at, 1);
            st.srcMap.set(encodePathKey(listSegs), e.src ?? SOURCE.USER);
          }
        }
      }
      if (e.del) {
        const tok = tokOf(d.item.id);
        const lk = encodePathKey(listSegs);
        const dv = deferred.get(`${lk}\u0000${tok}`);
        if (dv) {
          // 项组里没找到这一项的改值条目:在这里(这一项当初追加的位置)按改后的值追加
          deferred.delete(`${lk}\u0000${tok}`);
          const lr2 = getAt(st.working, listSegs);
          if (lr2.found && Array.isArray(lr2.value) && !lr2.value.some((x) => itemToken(x) === itemToken(dv.v))) {
            lr2.value.push(clone(dv.v));
            st.srcMap.set(lk, dv.src ?? SOURCE.USER);
          }
        } else {
          const tk = Object.keys(st.overlay).find((k2) => {
            if (!k2.startsWith(lk + "#")) return false;
            const it = decodePathKey(k2).item;
            return it?.kind === "t" && tokOf(it.id) === tok;
          });
          const te = tk ? st.overlay[tk] : null;
          moveRenameAlias(listSegs, tok, isPlainObject(te) && !te.del ? te.v : null);
        }
      }
      st.userWill.add(k);
      continue;
    }
    if (entityGone(root, listSegs)) {
      conflict(k, "entity_gone", e);
      continue;
    }
    touchRow(root, listSegs, e.src);
    const list = listOf(listSegs, getAt(st.working, listSegs), e.src);
    moveRenameAlias(listSegs, itemToken(e.v), e.v);
    // 有意多加的一份(twin)每条都追加一份,与直接提交时列表里的份数一致
    const exact = !(e.twin === true && isPlainObject(e.v)) && list.some((x) => itemToken(x) === itemToken(e.v));
    const twin = exact ? null : freshTwin(root, listSegs, list, e);
    // 文本项:你把手加的这一项改过,模型这次又写出了它最初的样子:就地换成改后的值,不再多出一项
    const textAt = exact || twin || isPlainObject(e.v) || typeof e.ob !== "string" || e.ob === itemToken(e.v) ? -1 : freshTextAt(listSegs, list, e.ob);
    if (twin) {
      absorbed.add(twin);
      adoptInto(listSegs, twin, e.v);
    } else if (textAt >= 0) {
      list[textAt] = clone(e.v);
      overlayTextPushed.add(`${encodePathKey(listSegs)}\u0000${itemToken(e.v)}`);
    } else if (!exact) {
      if (!isPlainObject(e.v)) overlayTextPushed.add(`${encodePathKey(listSegs)}\u0000${itemToken(e.v)}`);
      list.push(clone(e.v));
      const fm = getAt(getModuleDef(root, st.registry)?.fields ?? {}, [listSegs[listSegs.length - 1]]);
      if (fm.found && fm.value?.type === "list_obj" && isPlainObject(list[list.length - 1])) {
        st.newDebtItems.push({
          element: list[list.length - 1],
          listKey: encodePathKey(listSegs),
          entityKey: listSegs.length >= 3 ? entityKeyOf(root, listSegs[1]) : null,
          fromOverlay: true,
        });
      }
    }
    st.srcMap.set(encodePathKey(listSegs), e.src ?? SOURCE.USER);
    st.userWill.add(k);
  }
}

// 阶段 7 挪过来的 "#t:" 对象项条目(阶段 11 之后,只 extract)。本轮模型新建的项此时已由阶段 9 补上 发生时间、
// 由阶段 11 补齐缺省并记好不完整,与原抽取成形的样子相同,项引用也就与直接提交时记下的同一口径;对不上的再按
// 条目里的 bt(去掉系统子字段的业务 token)找唯一一项,覆盖续写后世界时间变了、发生时间 随之不同的情形。
// 整项替换时系统子字段取本次派生的值(你改的是业务字段)。放在阶段 11 之后,是为了让不完整记录先按模型写出的
// 那一项算出来,再按你的改动复核(recheckLateIncomplete),与直接提交时"继承的记录按改后的值复核"同一口径
function lateItemReplay(st) {
  const late = st.lateItemOverlay;
  st.lateItemOverlay = [];
  if (!late.length) return;
  const conflict = (k, reason, e) => {
    dropEntry(st, { source: e?.src ?? SOURCE.USER, line: 0, raw: "" }, "overlay_conflict", { path: k, detail: { reason } });
  };
  const touched = new Map(); // 条目键 → Map(列表字段名 → 你写过的子字段集合)
  for (const { k, e, d, root, listSegs, subSegs } of late) {
    const lr = getAt(st.working, listSegs);
    if (!lr.found || !Array.isArray(lr.value)) {
      if (!e.del) conflict(k, "list_gone", e);
      continue;
    }
    const list = lr.value;
    const fieldName = listSegs[listSegs.length - 1];
    const lm = fieldMetaOf(getModuleDef(root, st.registry), fieldName);
    const subs = isPlainObject(lm?.sub) ? lm.sub : {};
    const complete = (x) => {
      if (!isPlainObject(x)) return x;
      const out = { ...x };
      for (const [sk, sm] of Object.entries(subs)) {
        if (isSystemField(sm) || sk === "内容" || sm.default === undefined) continue;
        if (!textFilled(out[sk])) out[sk] = clone(sm.default);
      }
      return out;
    };
    const business = (x) => {
      if (!isPlainObject(x)) return x;
      const out = { ...x };
      for (const [sk, sm] of Object.entries(subs)) if (isSystemField(sm)) delete out[sk];
      return out;
    };
    const done = list.map(complete);
    let i = itemRefs(done).findIndex((r) => r.ref === d.item.id);
    if (i < 0 && typeof e.bt === "string") {
      const hits = [];
      done.forEach((x, j) => {
        if (itemToken(business(x)) === e.bt) hits.push(j);
      });
      if (hits.length === 1) i = hits[0];
    }
    if (i < 0) {
      if (e.del || (!isMissing(e.v) && list.some((x) => itemToken(complete(x)) === itemToken(e.v)))) continue;
      conflict(k, "item_gone", e);
      continue;
    }
    const before = list[i];
    let after = null;
    if (subSegs.length) {
      if (!isPlainObject(before)) {
        conflict(k, "item_shape", e);
        continue;
      }
      after = { ...before };
      if (e.del) delete after[subSegs[0]];
      else after[subSegs[0]] = clone(e.v);
      list[i] = after;
    } else if (e.del) {
      list.splice(i, 1);
    } else {
      const sys = {};
      for (const [sk, sm] of Object.entries(subs)) {
        if (isSystemField(sm) && isPlainObject(before) && Object.hasOwn(before, sk)) sys[sk] = before[sk];
      }
      after = isPlainObject(e.v) ? { ...clone(e.v), ...sys } : clone(e.v);
      list[i] = after;
    }
    st.srcMap.set(encodePathKey(listSegs), e.src ?? SOURCE.USER);
    if (listSegs.length >= 3) {
      const ek = entityKeyOf(root, listSegs[1]);
      if (!touched.has(ek)) touched.set(ek, new Map());
      const byField = touched.get(ek);
      if (!byField.has(fieldName)) byField.set(fieldName, new Set());
      const written = byField.get(fieldName);
      for (const [sk, sm] of Object.entries(subs)) {
        if (isSystemField(sm) || !isPlainObject(after)) continue;
        if (!sameVal(isPlainObject(before) ? before[sk] : undefined, after[sk])) written.add(sk);
      }
    }
  }
  for (const [ek, byField] of touched) recheckLateIncomplete(st, ek, byField);
}

// 被挪后重放改过的列表字段:它们的不完整记录按改后的列表复核,不再受"本轮新记"的保留(直接提交时这些记录是从
// 上一次抽取继承来的,阶段 11 第 7 步只按值复核);你写过的子字段即使取值等于缺省也算补齐(同直接提交的 written)
function recheckLateIncomplete(st, ek, byField) {
  const fields = st.incomplete[ek];
  if (!Array.isArray(fields)) return;
  const { segs } = decodePathKey(ek);
  const grp = segs.length === 2 ? st.working?.[segs[0]] : null;
  const ent = isPlainObject(grp) ? grp[segs[1]] : null;
  if (!isPlainObject(ent)) {
    delete st.incomplete[ek];
    return;
  }
  const def = getModuleDef(segs[0], st.registry);
  const left = fields.filter((f) => {
    const [field, sub] = String(f).split(".");
    if (!sub || !byField.has(field)) return true;
    st.incompleteNow.delete(`${ek}\u0000${f}`);
    if (incompleteFilled(st, segs, ent, def, f)) return false;
    const arr = Array.isArray(ent[field]) ? ent[field] : [];
    return !(byField.get(field).has(sub) && arr.length && arr.every((it) => isPlainObject(it) && textFilled(it[sub])));
  });
  if (left.length) st.incomplete[ek] = left;
  else delete st.incomplete[ek];
}

function fakeRop(st, segs, kind, src) {
  const root = segs[0];
  return {
    kind, segs, root, entity: segs[1] ?? null, field: null, sub: null, level: "entity",
    source: src ?? SOURCE.USER, flags: {}, line: 0, raw: "",
    entityKey: segs.length >= 2 ? entityKeyOf(root, segs[1]) : null,
    fieldKey: encodePathKey(segs), pathKey: encodePathKey(segs), lockKeys: [],
  };
}

// ------------------------------------------------------------------ 阶段 8 系统写入(extract,D4 八)

function codeWrite(st, segs, value) {
  if (pathLocked(st, segs) || inUserWill(st, segs)) return false;
  const cur = getAt(st.working, segs);
  if (cur.found && sameVal(cur.value, value)) return false;
  setAt(st.working, segs, value);
  st.srcMap.set(encodePathKey(segs), SOURCE.CODE);
  return true;
}

function systemWrites(st) {
  const ctx = st.ctx;
  const body = typeof ctx.targetBody === "string" ? ctx.targetBody : null;
  // 1. 服饰tag
  let outfits = ctx.outfits;
  let bad = [];
  if (outfits === undefined && body !== null) {
    const p = parseOutfitLines(body);
    outfits = p.rows;
    bad = p.bad;
  } else if (isPlainObject(outfits) && outfits.rows instanceof Map) {
    bad = Array.isArray(outfits.bad) ? outfits.bad : [];
    outfits = outfits.rows;
  }
  if (outfits instanceof Map || isPlainObject(outfits)) {
    const entries = outfits instanceof Map ? [...outfits] : Object.entries(outfits);
    for (const [name, tags] of entries) {
      const owner = locateOutfitOwner(st.working, name);
      if (!owner || owner.group !== "女性角色") {
        note(st, name, NOTE_REASONS.outfitNoOwner);
        continue;
      }
      codeWrite(st, ["女性角色", owner.name, "服饰tag"], String(tags));
    }
  }
  for (const line of bad) {
    note(st, String(line).slice(0, 60), NOTE_REASONS.outfitBadLine);
    st.incidents.push({ module: "status_outfit", reason: NOTE_REASONS.outfitBadLine, raw: String(line).slice(0, 200) });
  }
  // 2. 世界.时间(公历时间轴由代码写入;历法卡保留模型值)
  const tl = ctx.timeline !== undefined ? ctx.timeline : body !== null ? parseTimeline(body) : null;
  const timePath = [WORLD, "时间"];
  const timeKey = encodePathKey(timePath);
  if (tl && tl.gregorian && typeof tl.time === "string") {
    const cur = st.working?.[WORLD]?.时间;
    const modelWrote = st.writtenPaths.has(timeKey) && st.srcMap.get(timeKey) !== SOURCE.CODE;
    if (!pathLocked(st, timePath) && !inUserWill(st, timePath)) {
      if (!sameVal(cur, tl.time)) {
        const diff = minutesBetween(cur, tl.time);
        if (modelWrote && diff !== null && Math.abs(diff) > TIME_MISMATCH_NOTE_MIN) note(st, timeKey, NOTE_REASONS.timeByTimeline);
        if (!isPlainObject(st.working[WORLD])) st.working[WORLD] = {};
        codeWrite(st, timePath, tl.time);
      }
      st.timeByCode = true;
    }
  } else if (ctx.timeline !== undefined || body !== null) {
    note(st, timeKey, tl ? NOTE_REASONS.timeNotGregorian : NOTE_REASONS.timeNoTimeline);
  }
  // 3. 当前地点、天气:本批结束后仍为空时由时间轴补全,非空一律不覆盖
  if (tl) {
    const w = isPlainObject(st.working[WORLD]) ? st.working[WORLD] : null;
    if (tl.place && !textFilled(w?.当前地点)) {
      if (!isPlainObject(st.working[WORLD])) st.working[WORLD] = {};
      if (codeWrite(st, [WORLD, "当前地点"], tl.place)) note(st, encodePathKey([WORLD, "当前地点"]), NOTE_REASONS.placeFilled);
    }
    if (tl.weather && !textFilled(st.working?.[WORLD]?.天气)) {
      if (!isPlainObject(st.working[WORLD])) st.working[WORLD] = {};
      if (codeWrite(st, [WORLD, "天气"], tl.weather)) note(st, encodePathKey([WORLD, "天气"]), NOTE_REASONS.weatherFilled);
    }
  }
  // 4. 角色档案(code 模式):按块逐标签写入对应条目的同名字段,不删块里没有的旧字段
  if (st.registry.charaSheetMode === "code") {
    const sheets = ctx.charaSheets instanceof Map ? ctx.charaSheets : body !== null ? parseCharaSheets(body) : null;
    if (sheets instanceof Map) {
      for (const [name, labels] of sheets) {
        if (!(labels instanceof Map)) continue;
        for (const [label, value] of labels) {
          const segs = [SHEET_ROOT, name, label];
          if (!isPlainObject(st.working[SHEET_ROOT])) st.working[SHEET_ROOT] = {};
          const existed = isPlainObject(st.working[SHEET_ROOT][name]);
          if (codeWrite(st, segs, String(value)) && !existed) noteCreated(st, SHEET_ROOT, name, SOURCE.CODE);
        }
      }
      for (const b of Array.isArray(sheets.bad) ? sheets.bad : []) {
        note(st, String(b?.line ?? "").slice(0, 60), NOTE_REASONS.sheetBadLine);
        st.incidents.push({ module: "status_sheet", reason: NOTE_REASONS.sheetBadLine, raw: String(b?.line ?? "").slice(0, 200) });
      }
    }
  }
}

// ------------------------------------------------------------------ 阶段 9 派生(D4 九)

function lockCheckerForSegs(st) {
  return (segs) => pathLocked(st, segs);
}

const PRESENCE_DERIVED = Object.freeze(["上次在场时间", "离场时长"]);

function presenceSnapshot(working) {
  const snap = new Map();
  for (const g of CHAR_GROUPS) {
    const grp = working?.[g];
    if (!isPlainObject(grp)) continue;
    for (const [name, ent] of Object.entries(grp)) {
      const pt = isPlainObject(ent) && isPlainObject(ent.在场追踪) ? ent.在场追踪 : {};
      snap.set(`${g}\u0000${name}`, PRESENCE_DERIVED.map((k) => pt[k]));
    }
  }
  return snap;
}

function deriveStage(st) {
  const R = st.R;
  // 2. 在场派生。派生改动过的子字段在来源表里显式记 代码(D4 十三 6):否则按路径逐级回查会继承整值写入
  // 在场追踪 的那条变更的来源(核验意见)
  const only = st.direct ? new Set(st.touchedEntities) : null;
  const presBefore = presenceSnapshot(st.working);
  const presNotes = derivePresence(st.working, st.pre, { isLocked: lockCheckerForSegs(st), only });
  for (const n of presNotes) note(st, n.what, n.reason);
  for (const [key, after] of presenceSnapshot(st.working)) {
    const before = presBefore.get(key) ?? [];
    const [g, name] = key.split("\u0000");
    PRESENCE_DERIVED.forEach((sub, i) => {
      if (!sameVal(before[i], after[i]) && !(isMissing(before[i]) && isMissing(after[i]))) {
        st.srcMap.set(encodePathKey([g, name, "在场追踪", sub]), SOURCE.CODE);
      }
    });
  }
  // 3. 时效表(direct 只处理被触及的字段;在场状态被改的角色整个处理,离场时补齐其余字段的时效)
  let tsOnly = null;
  if (st.direct) {
    tsOnly = new Set(st.touchedFieldKeys);
    for (const k of st.touchedFieldKeys) {
      const { segs } = decodePathKey(k);
      if (segs.length === 3 && CHAR_GROUPS.includes(segs[0]) && segs[2] === "在场追踪") tsOnly.add(entityKeyOf(segs[0], segs[1]));
    }
    for (const ek of st.createdEntities) tsOnly.add(ek);
  }
  st.ts = updateTs(st.pre, st.working, st.ts, R, st.registry, { only: tsOnly });
  // 4. 债务 发生时间:新项缺失时写 now
  const nowText = nowTextOf(st.working);
  for (const it of st.newDebtItems) {
    if (!isPlainObject(it.element) || textFilled(it.element.发生时间)) continue;
    if (nowText) it.element.发生时间 = nowText;
  }
  // 5. 模块 rows
  deriveRows(st);
}

function rowSrcName(v) {
  return v === SOURCE.MODEL || v === SOURCE.DIRECTIVE ? v : SOURCE.USER;
}

function deriveRows(st) {
  const R = st.R;
  for (const m of MODULE_ROOTS) {
    const dataRows = realRows(st.working[m]);
    const sys = isPlainObject(st.rows[m]) ? st.rows[m] : {};
    const hasData = Object.keys(dataRows).length > 0;
    if (!st.active.has(m) && m !== GOAL_ROOT) continue; // 未启用模块:rows 原样继承不更新
    const fresh = st.newKeys.get(m) ?? new Set();
    const srcs = st.newSrc.get(m) ?? new Map();
    const touched = st.touched.get(m) ?? new Set();
    const out = {};
    for (const key of Object.keys(dataRows)) {
      let s = isPlainObject(sys[key]) && !fresh.has(key) ? { ...sys[key] } : null;
      if (!s) s = st.hooks[m].rowSysDefault(R, rowSrcName(srcs.get(key)));
      if (st.direct && touched.has(key) && m !== GOAL_ROOT && !fresh.has(key)) s.touched = R;
      out[key] = s;
    }
    if (hasData || Object.keys(sys).length) st.rows[m] = out;
    else delete st.rows[m];
  }
  if (!st.extract) return;
  const core = buildHookCore(st.working);
  const baseData = st.pre;
  // 6. 近期目标逐条计数(快照里有行就执行,不论模块是否启用)
  if (Object.keys(realRows(st.working[GOAL_ROOT])).length) {
    const newSrcMap = new Map();
    for (const [k, v] of st.newSrc.get(GOAL_ROOT) ?? new Map()) newSrcMap.set(k, rowSrcName(v));
    const res = st.hooks[GOAL_ROOT].derive({
      working: st.working,
      baseData,
      sysRows: st.rows[GOAL_ROOT] ?? {},
      R,
      retiredThisRound: st.retiredThisRound,
      touchedKeys: [...(st.touched.get(GOAL_ROOT) ?? [])],
      newKeys: [...(st.newKeys.get(GOAL_ROOT) ?? [])],
      newSrc: newSrcMap,
      inputs: Array.isArray(st.ctx.inputs) ? st.ctx.inputs : [],
      userWill: st.userWill,
      core,
    });
    st.rows[GOAL_ROOT] = res.sysRows;
  }
  // 7、8. 地点簿、势力簿(启用时)
  for (const m of [PLACE_ROOT, FACTION_ROOT]) {
    if (!st.active.has(m) || !Object.keys(realRows(st.working[m])).length) continue;
    const res = st.hooks[m].derive({
      working: st.working,
      baseData,
      sysRows: st.rows[m] ?? {},
      R,
      retiredThisRound: st.retiredThisRound,
      touchedKeys: [...(st.touched.get(m) ?? [])],
      newKeys: [...(st.newKeys.get(m) ?? [])],
      newSrc: st.newSrc.get(m) ?? new Map(),
      inputs: Array.isArray(st.ctx.inputs) ? st.ctx.inputs : [],
      userWill: st.userWill,
      core,
    });
    st.rows[m] = res.sysRows;
    for (const n of res.notes ?? []) note(st, n.what, n.reason);
  }
}

// ------------------------------------------------------------------ 阶段 10 生命周期(extract,D4 十)

// 模块参数:EngineInput.ctx 的 goalParams、placeParams、factionParams 给出时优先,否则取有效注册表(已钳制)
function moduleParams(st) {
  const p = st.registry.params ?? {};
  const pick = (v, dflt) => (isPlainObject(v) ? { ...dflt, ...v } : dflt ?? {});
  return {
    [GOAL_ROOT]: pick(st.ctx.goalParams, p[GOAL_ROOT]),
    [PLACE_ROOT]: pick(st.ctx.placeParams, p[PLACE_ROOT]),
    [FACTION_ROOT]: pick(st.ctx.factionParams, p[FACTION_ROOT]),
  };
}

function lifecycleStage(st) {
  const R = st.R;
  const params = moduleParams(st);
  const evictedPrune = [];
  const core = () => buildHookCore(st.working);
  const runPrune = (m, extra = {}) => {
    const res = st.hooks[m].prune({
      working: st.working,
      sysRows: st.rows[m] ?? {},
      R,
      params: params[m] ?? {},
      locks: st.locks,
      newKeys: [...(st.newKeys.get(m) ?? [])],
      touchedKeys: [...(st.touched.get(m) ?? [])],
      superseded: [],
      userWill: st.userWill,
      core: core(),
      ...extra,
    });
    if (isPlainObject(res.working)) st.working = res.working;
    st.rows[m] = res.sysRows ?? {};
    if (!Object.keys(st.rows[m]).length && !Object.keys(realRows(st.working[m])).length) delete st.rows[m];
    for (const ev of res.evicted ?? []) {
      evictedPrune.push({ module: m, key: ev.key, row: clone(ev.row), sys: clone(ev.sys), reason: ev.reason });
    }
    for (const k of res.rejectedNew ?? []) {
      dropEntry(st, { source: st.newSrc.get(m)?.get(k) ?? SOURCE.MODEL, line: 0, raw: "" }, "超上限", {
        path: entityKeyOf(m, k),
      });
      st.createdEntities.delete(entityKeyOf(m, k));
    }
    for (const n of res.notes ?? []) note(st, n.what, n.reason);
    for (const d of res.dropped ?? []) st.dropped.push({ ...d, layer: "policy", policy: true, counted: false });
  };
  // 1. 近期目标(快照里有行就执行);模块关闭时不产生被取代名单
  if (Object.keys(realRows(st.working[GOAL_ROOT])).length) {
    runPrune(GOAL_ROOT, { superseded: st.active.has(GOAL_ROOT) ? st.superseded : [] });
  }
  // 2. 势力簿
  if (st.active.has(FACTION_ROOT) && Object.keys(realRows(st.working[FACTION_ROOT])).length) runPrune(FACTION_ROOT);
  // 3. 地点簿(核心超额回退需要底座与本批升为核心的写入顺序)
  if (st.active.has(PLACE_ROOT) && Object.keys(realRows(st.working[PLACE_ROOT])).length) {
    runPrune(PLACE_ROOT, { baseData: st.pre, promoteOrder: st.promoteOrder, source: st.defaultSource });
  }
  return evictedPrune;
}

// 淘汰记录:新的在前,每模块最多 10 条;同楼重提取时沿用 current 里同一条的时刻,结果逐字稳定
function mergeEvicted(st, fresh) {
  const out = clone(st.evictedIn) ?? {};
  const curEv = isPlainObject(st.curMeta?.evicted) ? st.curMeta.evicted : {};
  const byModule = new Map();
  for (const e of fresh) {
    if (!byModule.has(e.module)) byModule.set(e.module, []);
    const prev = Array.isArray(curEv[e.module])
      ? curEv[e.module].find((x) => x?.key === e.key && x.reason === e.reason && x.round === st.R)
      : null;
    byModule.get(e.module).push({
      key: e.key,
      row: e.row ?? null,
      sys: e.sys ?? null,
      reason: e.reason,
      round: st.R,
      at: prev?.at ?? st.now,
    });
  }
  for (const [m, list] of byModule) {
    out[m] = [...list, ...(Array.isArray(out[m]) ? out[m] : [])].slice(0, EVICTED_CAP);
  }
  // 记录被消耗光的模块不留空数组:直接提交与重提取的结果形状一致(比较集合含 evicted)
  for (const m of Object.keys(out)) if (Array.isArray(out[m]) && !out[m].length) delete out[m];
  return out;
}

// 级联(D4 十 5):条目被真删(阶段末仍不在)时只删其后代路径的 locks、ts、incomplete 键,条目级的删除标记保留;
// 同时移除 pending_delete 中该条目的登记。本楼保留的用户数据只在直接提交时连带清理(lock_ops、覆盖层后代条目):
// 重提取时模型删掉了你手改过的条目,覆盖层条目记 overlay_conflict 并保留(D4 七(一) 4),下次模型不再删时
// 手改照常重放,不因一次重提取永久丢失(核验意见)。删除时已由 cascadeEntity 当场级联,这里兜底
function cascadeDeleted(st) {
  for (const ek of st.deletedEntities) {
    const dec = decodePathKey(ek);
    const stillThere = dec.segs.length === 2 && isPlainObject(st.working?.[dec.segs[0]]) && Object.hasOwn(st.working[dec.segs[0]], dec.segs[1]);
    if (stillThere) continue;
    const under = (k) => typeof k === "string" && k.startsWith(ek + ".");
    for (const k of Object.keys(st.locks)) {
      if (under(k)) {
        oplogMeta(st, "lock", k, st.locks[k], null);
        delete st.locks[k];
      }
    }
    if (st.direct) {
      st.lockOps = st.lockOps.filter((o) => !under(o?.k));
      for (const k of Object.keys(st.overlay)) {
        if (under(k)) {
          oplogTouch(st, k, undefined, true);
          delete st.overlay[k];
        }
      }
    }
    for (const k of Object.keys(st.ts)) if (under(k)) delete st.ts[k];
    delete st.incomplete[ek];
    for (const k of Object.keys(st.incomplete)) if (under(k)) delete st.incomplete[k];
    st.pendingDelete = st.pendingDelete.filter((p) => p?.k !== ek && !under(p?.k));
  }
}

// ------------------------------------------------------------------ 阶段 11 必填与默认(D4 十一)

function addIncomplete(st, ek, field) {
  const list = Array.isArray(st.incomplete[ek]) ? st.incomplete[ek] : [];
  if (!list.includes(field)) st.incomplete[ek] = [...list, field];
  st.incompleteNow.add(`${ek}\u0000${field}`);
}

function fillRequired(st) {
  const R = st.R;
  void R;
  // 1、3、4. 新条目(角色、势力簿行、地点簿行)的缺省与不完整记录;近期目标的必填在阶段 4 拒收
  for (const ek of st.createdEntities) {
    const { segs } = decodePathKey(ek);
    if (segs.length !== 2) continue;
    const [root, name] = segs;
    if (root === GOAL_ROOT || root === SHEET_ROOT) continue;
    const grp = st.working?.[root];
    if (!isPlainObject(grp) || !isPlainObject(grp[name])) continue;
    const def = getModuleDef(root, st.registry);
    if (!def?.fields) continue;
    const ent = grp[name];
    for (const [f, m] of Object.entries(def.fields)) {
      if (m.type === "obj" && isPlainObject(m.sub)) {
        for (const [sk, sm] of Object.entries(m.sub)) {
          if (sm.default === undefined || isSystemField(sm)) continue;
          const obj = isPlainObject(ent[f]) ? ent[f] : null;
          if (!obj || isMissing(obj[sk]) || obj[sk] === "") {
            ent[f] = { ...(obj ?? {}), [sk]: clone(sm.default) };
            st.srcMap.set(encodePathKey([root, name, f, sk]), SOURCE.CODE);
            // 新角色的状态缺省为 在场 时,在场派生(阶段 9)已经跑过;按派生规则当场补上 上次在场时间 = 本轮世界时间,
            // 面板不必等下一轮才出现(核验意见)。被锁或本来就有时不动
            if (f === "在场追踪" && sk === "状态" && CHAR_GROUPS.includes(root) && ent[f].状态 === "在场") {
              const nowText = nowTextOf(st.working);
              const lastSegs = [root, name, "在场追踪", "上次在场时间"];
              if (nowText && isMissing(ent[f].上次在场时间) && !pathLocked(st, lastSegs)) {
                ent[f] = { ...ent[f], 上次在场时间: nowText };
                st.srcMap.set(encodePathKey(lastSegs), SOURCE.CODE);
              }
            }
          }
        }
        continue;
      }
      if (m.type === "list_obj" || m.type === "list_text" || isSystemField(m)) continue;
      const missing = isMissing(ent[f]) || (typeof ent[f] === "string" && !ent[f].trim());
      if (!missing) continue;
      if (m.default !== undefined) {
        if (isMissing(ent[f])) {
          ent[f] = clone(m.default);
          st.srcMap.set(encodePathKey([root, name, f]), SOURCE.CODE);
        }
      }
      if (m.markIncomplete) addIncomplete(st, ek, f);
    }
  }
  // 2. 新债务项:内容 缺失整项移除并记缺必填;方向 缺失记不完整;性质 缺失写 其他 并记不完整
  for (const it of st.newDebtItems) {
    const el = it.element;
    if (!isPlainObject(el)) continue;
    const trSegs = decodePathKey(it.listKey).segs;
    const lr = getAt(st.working, trSegs);
    if (!lr.found || !Array.isArray(lr.value) || !lr.value.includes(el)) continue;
    const def = getModuleDef(trSegs[0], st.registry);
    const lm = fieldMetaOf(def, trSegs[trSegs.length - 1]);
    const subs = isPlainObject(lm?.sub) ? lm.sub : {};
    const ek = it.entityKey ?? encodePathKey(trSegs.slice(0, 2));
    const fieldName = trSegs[trSegs.length - 1];
    if (!textFilled(el.内容) && subs.内容) {
      lr.value.splice(lr.value.indexOf(el), 1);
      dropEntry(st, it.rop ?? { source: SOURCE.MODEL, line: 0, raw: "" }, "missing_required", {
        path: `${it.listKey}.内容`,
      });
      // 直接提交时该项的 "#add:" 覆盖层条目已在阶段 6 末记下:一并撤掉,不留看不见的条目(否则这次提交被判为
      // 有变化,之后每次重提取都重放它、再报一次 missing_required,核验意见)
      if (st.direct) {
        for (const [k, ref] of st.overlayItemRefs) {
          if (ref !== el) continue;
          const prev = st.oplogOps.get(k)?.ovb ?? null;
          if (prev) st.overlay[k] = prev;
          else {
            delete st.overlay[k];
            st.overlayWrites.delete(k);
          }
          st.overlayItemRefs.delete(k);
        }
      }
      continue;
    }
    for (const [sk, sm] of Object.entries(subs)) {
      if (isSystemField(sm) || sk === "内容") continue;
      if (textFilled(el[sk])) continue;
      if (sm.default !== undefined) el[sk] = clone(sm.default);
      if (sm.markIncomplete || sm.required === "on_create") addIncomplete(st, ek, `${fieldName}.${sk}`);
    }
  }
  // 6. 每轮必写字段(extract):世界.时间 缺失保留底座值;两者都只记注释,不计丢弃
  if (st.extract) {
    const timeKey = encodePathKey([WORLD, "时间"]);
    const atmoKey = encodePathKey([WORLD, "氛围标签"]);
    const w = st.working[WORLD];
    if (isPlainObject(st.pre?.[WORLD])) {
      if (!isPlainObject(w) || isMissing(w.时间)) {
        if (!isMissing(st.pre[WORLD].时间)) {
          if (!isPlainObject(st.working[WORLD])) st.working[WORLD] = {};
          st.working[WORLD].时间 = st.pre[WORLD].时间;
        }
      }
      if (!isPlainObject(st.working[WORLD]) || isMissing(st.working[WORLD].氛围标签)) {
        if (!isMissing(st.pre[WORLD].氛围标签)) {
          if (!isPlainObject(st.working[WORLD])) st.working[WORLD] = {};
          st.working[WORLD].氛围标签 = st.pre[WORLD].氛围标签;
        }
      }
    }
    if (!st.writtenPaths.has(timeKey) && !st.timeByCode && !isMissing(st.working?.[WORLD]?.时间)) note(st, timeKey, NOTE_REASONS.timeKept);
    if (!st.writtenPaths.has(atmoKey) && !isMissing(st.working?.[WORLD]?.氛围标签)) note(st, atmoKey, NOTE_REASONS.atmoKept);
  }
  // 7. 不完整记录:已补齐的字段移除,整个条目被删的移除
  for (const [ek, fields] of Object.entries(st.incomplete)) {
    const { segs } = decodePathKey(ek);
    const grp = segs.length === 2 ? st.working?.[segs[0]] : null;
    const ent = isPlainObject(grp) ? grp[segs[1]] : null;
    if (!isPlainObject(ent) || !Array.isArray(fields)) {
      delete st.incomplete[ek];
      continue;
    }
    const def = getModuleDef(segs[0], st.registry);
    const left = fields.filter((f) => st.incompleteNow.has(`${ek}\u0000${f}`) || !incompleteFilled(st, segs, ent, def, f));
    if (left.length) st.incomplete[ek] = left;
    else delete st.incomplete[ek];
  }
  // 8. 待确认删除:条目已不存在、或状态已不是退场的登记移除;超过 20 条丢最旧的
  st.pendingDelete = st.pendingDelete.filter((p) => {
    if (!isPlainObject(p) || typeof p.k !== "string") return false;
    const { segs } = decodePathKey(p.k);
    const ent = segs.length === 2 && isPlainObject(st.working?.[segs[0]]) ? st.working[segs[0]][segs[1]] : null;
    return isPlainObject(ent) && RETIRED_STATES.includes(presenceOf(ent));
  });
  if (st.pendingDelete.length > PENDING_DELETE_CAP) st.pendingDelete = st.pendingDelete.slice(-PENDING_DELETE_CAP);
}

// 不完整字段是否已补齐:值非空且不是缺省值,或本批写过这一字段(缺省值被显式写入也算补齐)
function incompleteFilled(st, segs, ent, def, f) {
  const [field, sub] = String(f).split(".");
  const fm = fieldMetaOf(def, field);
  const written = st.writtenPaths.has(encodePathKey(sub ? [...segs, field, sub] : [...segs, field]));
  if (sub) {
    const list = Array.isArray(ent[field]) ? ent[field] : [];
    const sm = isPlainObject(fm?.sub) ? fm.sub[sub] : null;
    if (!list.length) return true;
    if (sm?.default !== undefined) return written && list.every((it) => isPlainObject(it) && textFilled(it[sub]));
    return list.every((it) => isPlainObject(it) && textFilled(it[sub]));
  }
  const v = ent[field];
  if (!textFilled(v)) return false;
  if (fm?.default !== undefined && sameVal(v, fm.default)) return written;
  return true;
}

// ------------------------------------------------------------------ 阶段 12 Zod 宽容检查(D4 十二)

function zodStage(st) {
  const zod = { rolledBack: [], issues: [], failedTwice: false };
  const check = st.options.zodCheck;
  if (typeof check !== "function") return zod;
  const baseView = st.pre;
  let first;
  try {
    first = check(toStatusView(st.working), baseView);
  } catch (err) {
    st.warnings.push(`zod_check_error:${String(err?.message ?? err).slice(0, 120)}`);
    zod.failedTwice = true;
    return zod;
  }
  if (!first || first.ok !== false) return zod;
  zod.issues = Array.isArray(first.issues) ? first.issues : [];
  const plan = planZodRollback(zod.issues, { data: st.working });
  if (plan.unlocatable || !plan.paths.length) {
    zod.failedTwice = true;
    return zod;
  }
  const rolled = applyZodRollback(st.working, baseView, plan.paths);
  let second;
  try {
    second = check(toStatusView(rolled.data), baseView);
  } catch (_e) {
    second = { ok: false };
  }
  if (second && second.ok !== false) {
    st.working = rolled.data;
    zod.rolledBack = [...rolled.restored, ...rolled.removed];
    for (const p of plan.paths) st.srcMap.set(encodePathKey(p), SOURCE.CODE);
  } else {
    zod.failedTwice = true;
  }
  return zod;
}

// ------------------------------------------------------------------ 差异(changes 与 changesVsBase)

const ROOT_ORDER = [...CORE_ROOTS, ...MODULE_ROOTS];

function orderedKeys(a, b, prefer = []) {
  const out = [];
  const seen = new Set();
  const push = (k) => {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  };
  for (const k of prefer) if ((isPlainObject(a) && Object.hasOwn(a, k)) || (isPlainObject(b) && Object.hasOwn(b, k))) push(k);
  if (isPlainObject(a)) Object.keys(a).forEach(push);
  if (isPlainObject(b)) Object.keys(b).forEach(push);
  return out;
}

function leaf(out, k, before, after) {
  if (before === undefined && after === undefined) return;
  if (before === undefined) out.push({ k, kind: "add", before: null, after: clone(after) });
  else if (after === undefined) out.push({ k, kind: "del", before: clone(before), after: null });
  else if (!sameVal(before, after)) out.push({ k, kind: "mod", before: clone(before), after: clone(after) });
}

function diffTextList(out, segs, a, b) {
  const atSeg = segs.length - 1;
  const refsA = itemRefs(a);
  const need = new Map();
  for (const v of b) need.set(itemToken(v), (need.get(itemToken(v)) || 0) + 1);
  const seenA = new Map();
  refsA.forEach((r, i) => {
    const k = (seenA.get(r.token) || 0) + 1;
    seenA.set(r.token, k);
    if (k > (need.get(r.token) || 0)) out.push({ k: encodePathKey(segs, { atSeg, kind: "t", id: r.ref }), kind: "del", before: clone(a[i]), after: null });
  });
  const have = new Map();
  for (const r of refsA) have.set(r.token, (have.get(r.token) || 0) + 1);
  const seenB = new Map();
  for (const v of b) {
    const t = itemToken(v);
    const k = (seenB.get(t) || 0) + 1;
    seenB.set(t, k);
    if (k > (have.get(t) || 0)) out.push({ k: encodePathKey(segs, { atSeg, kind: "add", id: t }), kind: "add", before: null, after: clone(v) });
  }
}

function diffObjList(out, segs, a, b) {
  const atSeg = segs.length - 1;
  const refsA = itemRefs(a);
  const tokensB = b.map(itemToken);
  const usedA = new Set();
  const freeB = [];
  tokensB.forEach((t, bi) => {
    const ai = refsA.findIndex((r, i) => !usedA.has(i) && r.token === t);
    if (ai < 0) freeB.push(bi);
    else usedA.add(ai);
  });
  const freeA = refsA.map((_r, i) => i).filter((i) => !usedA.has(i));
  const pairs = [];
  const newOnly = [];
  for (const bi of freeB) {
    const key = isPlainObject(b[bi]) ? noWs(b[bi].内容) : null;
    const at = key ? freeA.findIndex((i) => isPlainObject(a[i]) && noWs(a[i].内容) === key) : -1;
    if (at < 0) newOnly.push(bi);
    else {
      pairs.push([freeA[at], bi]);
      freeA.splice(at, 1);
    }
  }
  for (const [ai, bi] of pairs) {
    const mark = { atSeg, kind: "t", id: refsA[ai].ref };
    for (const sk of orderedKeys(a[ai], b[bi])) {
      leaf(out, encodePathKey([...segs, sk], mark), a[ai]?.[sk], b[bi]?.[sk]);
    }
  }
  for (const ai of freeA) out.push({ k: encodePathKey(segs, { atSeg, kind: "t", id: refsA[ai].ref }), kind: "del", before: clone(a[ai]), after: null });
  for (const bi of newOnly) out.push({ k: encodePathKey(segs, { atSeg, kind: "add", id: tokensB[bi] }), kind: "add", before: null, after: clone(b[bi]) });
}

function diffFields(out, def, prefix, a, b) {
  const order = Array.isArray(def?.viewOrder) ? def.viewOrder : [];
  for (const f of orderedKeys(a, b, order)) {
    const av = isPlainObject(a) && Object.hasOwn(a, f) ? a[f] : undefined;
    const bv = isPlainObject(b) && Object.hasOwn(b, f) ? b[f] : undefined;
    if (av === undefined && bv === undefined) continue;
    const m = fieldMetaOf(def, f);
    const segs = [...prefix, f];
    if (m?.type === "list_text" && Array.isArray(av) && Array.isArray(bv)) diffTextList(out, segs, av, bv);
    else if (m?.type === "list_obj" && Array.isArray(av) && Array.isArray(bv)) diffObjList(out, segs, av, bv);
    else if (m?.type === "obj" && isPlainObject(av) && isPlainObject(bv)) {
      for (const sk of orderedKeys(av, bv, Object.keys(m.sub ?? {}))) leaf(out, encodePathKey([...segs, sk]), av[sk], bv[sk]);
    } else leaf(out, encodePathKey(segs), av, bv);
  }
}

// 叶子级差异:单例字段、角色与簿册行的字段、对象字段的子字段、列表项(按 itemToken 对齐,债务再按 内容 配对)
export function diffBusiness(before, after, registry = null) {
  const out = [];
  const a = isPlainObject(before) ? toStatusView(before) : {};
  const b = isPlainObject(after) ? toStatusView(after) : {};
  for (const root of orderedKeys(a, b, ROOT_ORDER)) {
    const av = a[root];
    const bv = b[root];
    if (av === undefined && bv === undefined) continue;
    const def = getModuleDef(root, registry);
    if (!def || def.kind === "compat" || !isPlainObject(av ?? {}) || !isPlainObject(bv ?? {})) {
      leaf(out, encodePathKey([root]), av, bv);
      continue;
    }
    if (def.kind === "singleton") {
      diffFields(out, def, [root], av ?? {}, bv ?? {});
      continue;
    }
    for (const e of orderedKeys(av, bv)) {
      const ae = isPlainObject(av) && Object.hasOwn(av, e) ? av[e] : undefined;
      const be = isPlainObject(bv) && Object.hasOwn(bv, e) ? bv[e] : undefined;
      if (ae === undefined && be === undefined) continue;
      if (be === undefined) {
        out.push({ k: encodePathKey([root, e]), kind: "del", before: clone(ae), after: null });
        continue;
      }
      if (!isPlainObject(be) || (ae !== undefined && !isPlainObject(ae))) {
        leaf(out, encodePathKey([root, e]), ae, be);
        continue;
      }
      diffFields(out, def, [root, e], ae ?? {}, be);
    }
  }
  return out;
}

// 变更的来源:按路径键逐级回查(子字段 → 字段 → 条目 → 根)
function srcOfKey(st, k) {
  const { segs } = decodePathKey(k);
  for (let i = segs.length; i >= 1; i--) {
    const key = encodePathKey(segs.slice(0, i));
    if (st.srcMap.has(key)) return st.srcMap.get(key);
  }
  return SOURCE.CODE;
}

// ------------------------------------------------------------------ 主流程

function runEngine(input) {
  const st = prelude(input);
  const reg = st.registry;
  st.sheetPresent =
    st.ctx.sheetPresent === true ||
    (st.ctx.charaSheets instanceof Map && st.ctx.charaSheets.size > 0) ||
    (typeof st.ctx.targetBody === "string" && /<chara_sheet\b/i.test(st.ctx.targetBody));

  // 解析层的无效行与注释一并写进 $meta(runner 传入时)
  for (const inv of Array.isArray(input.parseInvalid) ? input.parseInvalid : []) {
    const entry = dropEntry(null, { source: SOURCE.MODEL, line: inv.line, raw: inv.raw }, inv.code, { path: inv.path ?? "" });
    entry.counted = inv.code !== "over_limit";
    st.dropped.push(entry);
  }
  for (const n of Array.isArray(input.parseNotes) ? input.parseNotes : []) {
    if (n?.code === "too_long") {
      st.dropped.push(dropEntry(null, { source: SOURCE.MODEL, line: n.line, raw: "" }, "too_long", { path: n.path ?? "" }));
    } else if (n?.code && FLATTEN_NOTE_CODES[n.code]) {
      note(st, n.path ?? "", FLATTEN_NOTE_CODES[n.code]);
    }
  }
  const opsIn = Array.isArray(input.ops) ? input.ops : [];
  for (const n of Array.isArray(opsIn.notes) ? opsIn.notes : []) {
    note(st, n.path ?? "", FLATTEN_NOTE_CODES[n.code] ?? n.note ?? n.code);
  }

  // 阶段 2 路径解析
  const rctx = {
    working: st.working,
    registry: reg,
    viewMap: input.viewMap ?? null,
    aliasIndex: st.aliasIndex,
    renameMap: st.renameMap,
    renameRev: st.renameRev,
    userNames: Array.isArray(st.ctx.userNames) ? st.ctx.userNames : [],
    purpose: st.purpose,
    moduleInitTarget: st.ctx.moduleInitTarget ?? input.moduleInitTarget ?? null,
  };
  let rops = resolveAll(st, expandOps(opsIn.map((o) => ({ ...o, source: o?.source ?? st.defaultSource }))), rctx);

  // 阶段 3 权限
  const batch = rops;
  rops = rops.map((r) => checkOne(st, r, batch)).filter(Boolean);

  // 阶段 4 值联动
  rops = linkValues(st, rops);

  // 阶段 5 值归一
  rops = rops.map((r) => normalizeOne(st, r)).filter(Boolean);
  for (const r of rops) markBanned(st, r);

  // 地点簿"升为核心"的写入顺序(阶段 10 核心超额回退用)
  for (const r of rops) {
    if (r.root === PLACE_ROOT && r.field === "重要度" && r.value === "核心" && r.source !== SOURCE.USER) {
      st.promoteOrder.push({ key: r.entity, source: r.source, line: r.line, raw: r.raw });
    }
  }

  // 阶段 6 应用
  for (const r of rops) applyOne(st, r);
  flushPendingAddOverlay(st);
  if (st.direct) applyMetaOps(st, input.metaOps);
  else if (Array.isArray(input.metaOps) && input.metaOps.length) st.warnings.push("meta_ops_ignored_in_extract");

  // 恢复淘汰行(D7 十 11):从淘汰记录里移除该条。行在本次被建出时已由 noteCreated 消耗(同一行只消耗一条);
  // 这里补上行本来就在的情形
  if (st.direct) {
    for (const r of rops) {
      if (!r.flags?.restore || !MODULE_ROOTS.includes(r.root) || !r.entity) continue;
      consumeEvicted(st, r.root, r.entity);
    }
  }

  // 阶段 7 覆盖层(extract 重放;direct 已在阶段 6 逐条记录)
  if (st.extract) replayOverlay(st);
  // 锁住的字段所在条目在阶段 6、7 才建出的,这时换上本楼现值(见 applyLockedValues)
  if (st.lockSrc) applyLockedValues(st, "late");

  // 阶段 8 系统写入
  if (st.extract) systemWrites(st);

  // 阶段 9 派生
  deriveStage(st);

  // 阶段 10 生命周期
  const evictedPrune = st.extract ? lifecycleStage(st) : [];
  cascadeDeleted(st);

  // 阶段 11 必填与默认
  fillRequired(st);
  // 阶段 7 挪到这里的 "#t:" 对象项条目(本轮模型新建的项此时才成形)
  if (st.extract) lateItemReplay(st);
  // 地点簿核心超额回退等生命周期写入与必填后的 rows 与数据再对齐一次(行被删的丢掉系统字段)
  for (const m of MODULE_ROOTS) {
    if (!isPlainObject(st.rows[m])) continue;
    if (!st.active.has(m) && m !== GOAL_ROOT) continue;
    const dataRows = realRows(st.working[m]);
    for (const k of Object.keys(st.rows[m])) if (!Object.hasOwn(dataRows, k)) delete st.rows[m][k];
  }

  // 阶段 12 Zod
  const zod = zodStage(st);

  // 覆盖层里新增项的值刷新为派生之后的最终值(发生时间 等)
  for (const [k, el] of st.overlayItemRefs) {
    if (Object.hasOwn(st.overlay, k) && isPlainObject(el)) st.overlay[k] = { ...st.overlay[k], v: clone(el) };
  }

  // 阶段 13 对比
  return assemble(st, zod, evictedPrune);
}

// status_partial 的分项计数(D4 十七 1):策略类单列;counted 为假的(超出行数上限)不计
function countDropped(dropped) {
  const counts = { invalid: 0, perm: 0, value: 0, policy: 0 };
  for (const d of dropped) {
    if (d.layer === "policy") counts.policy++;
    else if (d.counted === false) continue;
    else if (d.layer === "parse") counts.invalid++;
    else if (d.layer === "perm") counts.perm++;
    else counts.value++;
  }
  return counts;
}

function assemble(st, zod, evictedPrune) {
  const reg = st.registry;
  const biz = st.working;
  const meta = { ...st.metaSkel };
  meta.round = st.R;
  meta.locks = pruneExpiredLocks(st.locks, st.R);
  meta.lock_ops = compressLockOps(st.lockOps);
  meta.overlay = st.overlay;
  meta.rows = st.rows;
  meta.evicted = mergeEvicted(st, [...st.evictedNow, ...evictedPrune]);
  meta.ts = st.ts;
  meta.incomplete = st.incomplete;
  meta.pending_delete = st.pendingDelete;
  if (st.origin !== undefined) meta.origin = st.origin;
  else delete meta.origin;
  meta.oplog = st.oplog;
  meta.dropped = st.dropped.map((d) => ({ ...d }));
  meta.derive_notes = st.notes.map((n) => ({ ...n }));
  meta.at = st.now;
  meta.v = META_V2;
  meta.pipeline = "v7";

  // changes(相对目标槽现有数据)与 changesVsBase(相对血统底座:改名先行之后的底座副本)
  const renamePre = st.renames.length
    ? applyRenames(st.pre, st.renames.map((r) => ({ root: r.root, from: r.from, to: r.to, addAlias: false, src: r.src }))).data
    : st.pre;
  const vsBase = [
    ...st.renameChanges,
    ...st.renames.map((r) => ({ k: entityKeyOf(r.root, r.from), kind: "rename", before: r.from, after: r.to, src: r.src })),
    ...diffBusiness(renamePre, biz, reg).map((c) => ({ ...c, src: srcOfKey(st, c.k) })),
  ];
  let changes;
  if (st.extract && st.curData) {
    const curView = st.keepInline
      ? toStatusView(st.curData)
      : migrateStamps(clone(toStatusView(st.curData)), null, reg, st.R).data;
    changes = diffBusiness(curView, biz, reg).map((c) => ({ ...c, src: srcOfKey(st, c.k) }));
  } else {
    changes = vsBase;
  }

  // changes_src:extract 为相对血统底座各叶子的来源;direct 在现有表上把本次触及的叶子改成本次来源
  const changesSrc = st.extract ? {} : isPlainObject(st.curMeta?.changes_src) ? { ...st.curMeta.changes_src } : {};
  for (const c of vsBase) changesSrc[c.k] = SRC_CODES[c.src] ?? "c";
  meta.changes_src = changesSrc;

  const capped = capMetaLists(meta);
  Object.assign(meta, capped);

  // 比较集合与修订号
  let skipWrite = false;
  let bumpRev = true;
  if (st.curTrusted) {
    const curBiz = toStatusView(st.curData);
    skipWrite = metaCompareKey(st.curMeta, curBiz) === metaCompareKey(meta, biz);
    bumpRev = revCompareKey(st.curMeta, curBiz) !== revCompareKey(meta, biz);
  }
  const rev0 = Number.isInteger(st.metaSkel.rev) ? st.metaSkel.rev : 0;
  meta.rev = rev0 + (bumpRev ? 1 : 0);
  if (meta.rev < 1) meta.rev = 1;

  // 覆盖层条目的 rev 与操作日志(direct,有实际改动时)
  let oplogId = null;
  if (st.direct) {
    for (const k of st.overlayWrites) if (isPlainObject(meta.overlay[k]) && meta.overlay[k].rev === null) meta.overlay[k] = { ...meta.overlay[k], rev: meta.rev };
    if (bumpRev && st.oplogOps.size) {
      const ops = [];
      for (const [k, o] of st.oplogOps) {
        if (o.m) {
          ops.push({ k, b: o.b, a: o.a ?? null, bd: o.bd, ad: o.ad ?? true, ovb: null, m: o.m });
          continue;
        }
        const e = meta.overlay[k];
        // 前后都没有、也没有覆盖层旧条目的键(同一次里记下又撤掉)没有可撤销的内容,不进日志
        if (o.bd && !e && o.ovb === null) continue;
        ops.push({ k, b: o.b, a: e && !e.del ? clone(e.v) : null, bd: o.bd, ad: !e || !!e.del, ovb: o.ovb });
      }
      const undoOf = st.input.ops?.find?.((o) => o?.flags?.undoOf)?.flags?.undoOf ?? st.options.undoOf ?? null;
      oplogId = "op" + hashText(stableJson([st.now, meta.rev, ops.map((o) => o.k)])).slice(0, 12);
      const log = Array.isArray(meta.oplog) ? meta.oplog.map((e) => ({ ...e })) : [];
      if (undoOf) {
        const target = log.find((e) => e?.id === undoOf);
        if (target) {
          target.undone = true;
          if (target.undo_of) {
            const orig = log.find((e) => e?.id === target.undo_of);
            if (orig) orig.undone = false;
          }
        }
      }
      const src = st.input.ops?.[0]?.source ?? (Array.isArray(st.input.metaOps) && st.input.metaOps.length ? SOURCE.USER : st.defaultSource);
      log.push({
        id: oplogId,
        t: st.now,
        src,
        grp: st.options.groupId ?? null,
        grp_floors: Array.isArray(st.options.groupFloors) ? [...st.options.groupFloors] : null,
        rev_from: rev0,
        rev_to: meta.rev,
        undone: false,
        undo_of: undoOf,
        big: false,
        ops,
      });
      meta.oplog = capMetaLists({ oplog: log }).oplog;
    }
  }

  // 输出数据:业务 + 其余系统根(原样带着)+ 新 $meta
  const data = { ...biz };
  const sysSrc = st.curData ?? st.baseData;
  for (const [k, v] of Object.entries(isPlainObject(sysSrc) ? sysSrc : {})) {
    if (k !== META_ROOT && isSystemRootKey(k)) data[k] = clone(v);
  }
  data[META_ROOT] = meta;

  const counts = countDropped(st.dropped);
  counts.converted = st.counts.converted;
  const incompleteAdded = [];
  const baseInc = isPlainObject(st.baseMeta?.incomplete) ? st.baseMeta.incomplete : {};
  for (const [ek, fields] of Object.entries(meta.incomplete)) {
    const before = Array.isArray(baseInc[ek]) ? baseInc[ek] : [];
    const added = (fields ?? []).filter((f) => !before.includes(f));
    if (added.length) incompleteAdded.push({ k: ek, fields: added });
  }

  return {
    ok: true,
    error: null,
    stack: null,
    data,
    meta,
    changes,
    changesVsBase: vsBase,
    dropped: meta.dropped,
    invalidCount: st.invalidCount,
    echoCount: st.echoCount,
    evicted: [...st.evictedNow, ...evictedPrune],
    zod,
    skipWrite,
    bumpRev,
    warnings: st.warnings,
    overlayWrites: [...st.overlayWrites],
    seedConsumed: st.extract && !!st.seed,
    counts,
    incompleteAdded,
    incidents: st.incidents,
    goalStats: st.goalStats,
    oplogId,
    renameConflicts: st.renameConflicts,
    notes: meta.derive_notes,
  };
}

// ------------------------------------------------------------------ 基线重置与清理(D4 十六)

function delOp(segs, source, flags = {}) {
  return { kind: "del", segs, item: null, value: null, line: 0, raw: "", source, flags };
}

// 确定性基线重置(来源 重置):范围"离场瞬时"(缺省)删离场角色的 身体状态、身体详情、妆容;
// "世界时事"删 世界.社会事件、世界.媒体焦点;"近期目标清空"(模块启用时)删全部近期目标行。
// 受保护字段永远不在任何范围内;被锁的路径由引擎按 locked 拦下,预览里显示为被锁跳过
export function buildBaselineResetOps(data, registry, scopes) {
  const reg = registry ?? buildEffectiveRegistry({});
  const want = new Set(
    Array.isArray(scopes) || scopes instanceof Set
      ? [...scopes]
      : Object.entries(RESET_SCOPES).filter(([, v]) => v.defaultOn).map(([k]) => k),
  );
  const view = isPlainObject(data) ? toStatusView(data) : {};
  const ops = [];
  const resetFieldsOf = (root, scope) => {
    const def = getModuleDef(root, reg);
    const out = [];
    for (const [f, m] of Object.entries(def?.fields ?? {})) {
      if (m.resetTo === "del" && m.resetScope === scope && m.protectedDelete === "none") out.push(f);
    }
    for (const [f, m] of Object.entries(def?.toleratedMeta ?? {})) {
      if (m.resetTo === "del" && m.resetScope === scope && m.protectedDelete === "none" && !out.includes(f)) out.push(f);
    }
    return out;
  };
  if (want.has("离场瞬时")) {
    for (const g of CHAR_GROUPS) {
      const grp = view[g];
      if (!isPlainObject(grp)) continue;
      const fields = resetFieldsOf(g, "离场瞬时");
      for (const [name, ent] of Object.entries(grp)) {
        if (!isPlainObject(ent) || presenceOf(ent) !== "离场") continue;
        for (const f of fields) if (textFilled(ent[f])) ops.push(delOp([g, name, f], SOURCE.RESET, { resetScope: "离场瞬时" }));
      }
    }
  }
  if (want.has("世界时事") && isPlainObject(view[WORLD])) {
    for (const f of resetFieldsOf(WORLD, "世界时事")) {
      if (textFilled(view[WORLD][f])) ops.push(delOp([WORLD, f], SOURCE.RESET, { resetScope: "世界时事" }));
    }
  }
  if (want.has("近期目标清空") && (reg.activeModules ?? []).includes(GOAL_ROOT)) {
    for (const key of Object.keys(realRows(view[GOAL_ROOT]))) {
      ops.push(delOp([GOAL_ROOT, key], SOURCE.RESET, { resetScope: "近期目标清空" }));
    }
  }
  return ops;
}

// 对象列表项去掉下划线键与字段表外的子键;子字段值里嵌套的对象同样去掉下划线键。返回 {value, changed}
function cleanItem(item, listMeta) {
  let changed = false;
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!isPlainObject(v)) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k.startsWith("_")) {
        changed = true;
        continue;
      }
      out[k] = strip(x);
    }
    return out;
  };
  const value = {};
  for (const [k, x] of Object.entries(item)) {
    if (k.startsWith("_") || !(isPlainObject(listMeta?.sub) && Object.hasOwn(listMeta.sub, k))) {
      changed = true;
      continue;
    }
    value[k] = strip(x);
  }
  return { value, changed };
}

// 清理废弃字段(来源 你,purpose cleanup):字段表之外的旧字段、英文漂移键、任意层级的下划线键、
// 陌生顶层根(D1 五)。_char 兼容槽与角色档案的开放标签不动
export function buildDeprecatedCleanupOps(data, registry) {
  const reg = registry ?? buildEffectiveRegistry({});
  const view = isPlainObject(data) ? toStatusView(data) : {};
  const ops = [];
  // 清理只经"先预览、确认后提交"触发(D4 十六 3),预览确认即二次确认
  const flags = { cleanup: true, confirmedProtected: true };
  for (const [root, rv] of Object.entries(view)) {
    const def = getModuleDef(root, reg);
    if (!def) {
      ops.push(delOp([root], SOURCE.USER, flags));
      continue;
    }
    if (def.kind === "compat" || !isPlainObject(rv)) continue;
    const scanFields = (prefix, obj) => {
      for (const [f, v] of Object.entries(obj)) {
        const m = fieldMetaOf(def, f);
        if (!m || f.startsWith("_")) {
          ops.push(delOp([...prefix, f], SOURCE.USER, flags));
          continue;
        }
        if (m.type === "obj" && isPlainObject(v)) {
          for (const sk of Object.keys(v)) {
            if (sk.startsWith("_") || !(isPlainObject(m.sub) && Object.hasOwn(m.sub, sk))) {
              ops.push(delOp([...prefix, f, sk], SOURCE.USER, flags));
            }
          }
        }
        // 对象列表项(债务各项)里的下划线键与字段表外的子键:路径定位不到项内的这类子键,所以对含它们的项生成
        // 带 "#t:" 项标记的整项替换,值为去掉这些子键之后的原项(D1 五 3"任意层级",核验意见)
        if (m.type === "list_obj" && Array.isArray(v)) {
          const refs = itemRefs(v);
          v.forEach((it, i) => {
            if (!isPlainObject(it)) return;
            const cleaned = cleanItem(it, m);
            if (!cleaned.changed) return;
            ops.push({
              kind: "set",
              segs: [...prefix, f],
              item: { atSeg: prefix.length, kind: "t", id: refs[i].ref },
              value: cleaned.value,
              line: 0,
              raw: "",
              source: SOURCE.USER,
              flags,
            });
          });
        }
      }
    };
    if (def.kind === "singleton") {
      scanFields([root], rv);
      continue;
    }
    for (const [name, ent] of Object.entries(rv)) {
      if (name.startsWith("_")) {
        ops.push(delOp([root, name], SOURCE.USER, flags));
        continue;
      }
      if (!isPlainObject(ent)) continue;
      scanFields([root, name], ent);
    }
  }
  return ops;
}
