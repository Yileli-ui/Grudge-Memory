// v7 模块注册表:核心 6 根与三个新模块的字段元数据、封闭取值与同义表、废弃清单、配置三层合并。
// 只存纯元数据与纯函数:不 import 模块钩子(钩子由 modules/index.js 的 MODULE_HOOKS 按模块名
// 提供,引擎自己组装,避开 ESM 循环与 TDZ),也不 import 提示词文字(依赖方向是
// rule_texts → registry)。卡上没有导入的破限、前提、背景说明在有效注册表里为 null,
// 由 prompt_v7 换成缺省文字。本文件不碰 window、DOM、SillyTavern,新增导出无顶层副作用。
import { MODULE_ROOTS, ROOT_ALIASES } from "../status_roots.js";

// 代码版本号只用于卡上 based_on 标注("registry@" + 版本);升级时不自动弹卡升级
export const REGISTRY_VERSION = "1.0.0";

function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

// ---- 封闭取值与同义表(同义表只在代码里用,写给模型的规则只列取值,D1 三 9) ----
export const ATMOSPHERE_VALUES = Object.freeze(["Daily", "Event", "Mechanism", "Rule", "Sexual"]);
const ATMOSPHERE_SYNONYMS = {
  日常: "Daily", 事件: "Event", 机制: "Mechanism", 规则: "Rule", 约定: "Rule",
  性: "Sexual", 性爱: "Sexual", nsfw: "Sexual",
};
export const PRESENCE_VALUES = Object.freeze(["在场", "离场", "已死亡", "永久退场"]);
const PRESENCE_SYNONYMS = {
  出场: "在场", 在场中: "在场",
  不在场: "离场", 缺席: "离场", 离开: "离场", 暂离: "离场",
  死亡: "已死亡", 已故: "已死亡", 身亡: "已死亡",
  退场: "永久退场", 已退场: "永久退场", 永久离场: "永久退场",
};
// 退场两态:视图只出三类行、主模型折叠、实体池口径都按它判
export const RETIRED_STATES = Object.freeze(["已死亡", "永久退场"]);
export const DEBT_NATURE_VALUES = Object.freeze(["金钱", "恩情", "庇护", "承诺", "帮助", "其他"]);
const DEBT_NATURE_SYNONYMS = {
  钱: "金钱", 借款: "金钱", 人情: "恩情", 保护: "庇护", 约定: "承诺", 协助: "帮助",
};
export const PLACE_TYPE_VALUES = Object.freeze([
  "居所", "旅宿", "学府", "办公", "商业", "餐饮", "娱乐", "医疗", "官署",
  "军事", "宗教", "交通", "公共", "场馆", "工业", "自然", "隐秘", "其他",
]);
export const PLACE_IMPORTANCE_VALUES = Object.freeze(["核心", "重要", "普通"]);
export const FACTION_STATUS_VALUES = Object.freeze(["存续", "覆灭"]);

// ---- 时效字段(D1 二 7;卡上 stamp_fields 可覆盖角色字段清单) ----
export const DEFAULT_STAMP_FIELDS = Object.freeze([
  "身体状态", "身体详情", "穿着", "人情债", "物品表", "位置与活动",
]);
export const WORLD_STAMP_FIELDS = Object.freeze(["社会事件", "天气"]);
// 世界字段多少轮未变才渲染戳(附录 13)
export const WORLD_STALE_ROUNDS = 3;
// v6 路径没有 v7 注册表时 renderStamps / materializeStamps 用的最小注册表(评审 R3-F15)
export const DEFAULT_STAMP_REGISTRY = deepFreeze({
  stampFields: [...DEFAULT_STAMP_FIELDS],
  worldStampFields: [...WORLD_STAMP_FIELDS],
  worldStaleRounds: WORLD_STALE_ROUNDS,
  WORLD_STALE_ROUNDS,
});

// ---- 模块参数范围(D1 四、D8 二 2) ----
export const PARAM_RANGES = deepFreeze({
  近期目标: { idle_inputs: { min: 1, max: 10, dflt: 3 }, active_cap: { min: 1, max: 8, dflt: 5 } },
  地点簿: { cap: { min: 8, max: 40, dflt: 20 } },
  势力簿: { soft_cap: { min: 4, max: 15, dflt: 8 } },
});

// ---- 字段元数据 ----
function defaultEditor(type, opts) {
  const systemLike = opts.system === true || (opts.derived && opts.derived !== "world_time");
  return systemLike ? "readonly" : type;
}

// FieldMeta 全字段一律给出(缺省值统一),下游不必判 undefined;default 可为 undefined
function fm(type, opts = {}) {
  const isList = type === "list_text" || type === "list_obj";
  return {
    type,
    values: null,
    synonyms: null,
    enumNorm: null, // "full":NFKC + 去首尾标点 + 大小写折叠 + 同义表;"width":只做全半角与空白归一
    fragments: false, // 归一前去括号内容、按 / 与 、 切分取第一个能归一的片段(债务.性质)
    pattern: null,
    sub: null,
    protectedDelete: "none",
    appendOnly: false,
    appendSoft: false,
    appendSep: null,
    system: false,
    derived: null,
    stamp: null,
    stable: false,
    maxLen: null,
    ruleLen: null, // 规则里写的上限,只作说明;代码按 maxLen 截断
    itemMaxLen: null,
    itemCount: null,
    itemLen: null,
    required: null,
    default: undefined,
    // 新条目(新项)缺这一字段时记进 $meta.incomplete(D4 十一);有 default 的先写缺省值再记
    markIncomplete: false,
    immutableForModel: false,
    view: isList ? "items" : "line",
    inject: "main",
    groupsOnly: null,
    resetTo: null,
    resetScope: null,
    tolerated: false,
    noteKey: null,
    ...opts,
    editor: opts.editor ?? defaultEditor(type, opts),
  };
}

function withNoteKey(fields, noteKey) {
  for (const meta of Object.values(fields)) {
    if (meta.noteKey == null) meta.noteKey = noteKey;
    if (meta.sub) for (const s of Object.values(meta.sub)) if (s.noteKey == null) s.noteKey = noteKey;
  }
  return fields;
}

const ENGLISH_DRIFT_WORLD = [
  "current_location", "time", "weather", "atmosphere_tag", "social_event",
  "environment_settings", "rule_settings", "location", "society_events", "media_focus",
];
const ENGLISH_DRIFT_CHAR = [
  "presence_tracking", "physical_state", "wearing", "wardrobe", "items",
  "position_and_activity", "appearance_tracking", "body_state", "closet", "cognition",
];

function worldFields() {
  return withNoteKey({
    百科: fm("text", { maxLen: 2000, stable: true }),
    环境设定: fm("list_text", { protectedDelete: "whole", itemMaxLen: 400, stable: true }),
    规则设定: fm("list_text", { protectedDelete: "whole", itemMaxLen: 400, stable: true }),
    力量动态: fm("text", { maxLen: 2000 }),
    当前地点: fm("text", { maxLen: 200 }),
    社会事件: fm("text", { maxLen: 1000, stamp: "world", resetTo: "del", resetScope: "世界时事" }),
    媒体焦点: fm("text", { maxLen: 1000, resetTo: "del", resetScope: "世界时事" }),
    天气: fm("text", { maxLen: 300, stamp: "world" }),
    // derived world_time:公历时间轴由代码写入,历法卡取模型值,所以不算系统字段(见 isSystemField)
    时间: fm("time", { required: "per_round", derived: "world_time" }),
    氛围标签: fm("enum", {
      values: ATMOSPHERE_VALUES, synonyms: ATMOSPHERE_SYNONYMS, enumNorm: "full", required: "per_round",
    }),
  }, "WORLD_RULES");
}

function userFields() {
  return withNoteKey({
    信息: fm("text", { maxLen: 2000 }),
    持有物品: fm("text", { maxLen: 2000 }),
    // 当前值为纯数字时才允许 add/sub,否则记 not_numeric(方案三(一)8)
    持有金钱: fm("number_or_text"),
  }, "USER_RULES");
}

// 女性角色的完整字段表;男性角色取其中的子集,人情债、身体详情作为 tolerated。
// 10/6 用户定:认知、妆容去掉(进 hidden,旧数据清理脚本删除);别称不再由模型写、不显示、不注入,
// 只留给改名时由代码记旧名(userEditable 让改名的覆盖层重放能写进来)
function femaleFields() {
  const stampChar = (maxLen, extra = {}) => fm("text", { stamp: "char", maxLen, ...extra });
  const onlyF = { groupsOnly: ["女性角色"] };
  return withNoteKey({
    别称: fm("list_text", { itemMaxLen: 30, stable: true, system: true, userEditable: true, view: "omit", inject: "none", panel: "hide" }),
    基本设定: fm("text", {
      protectedDelete: "field", required: "on_create", default: "", markIncomplete: true, maxLen: 2000, stable: true,
    }),
    在场追踪: fm("obj", {
      sub: {
        状态: fm("enum", {
          values: PRESENCE_VALUES, synonyms: PRESENCE_SYNONYMS, enumNorm: "full",
          required: "on_create", default: "在场",
        }),
        上次在场时间: fm("time", { system: true, derived: "presence_last", view: "calc" }),
        离场时长: fm("text", { system: true, derived: "presence_away", view: "calc" }),
      },
    }),
    身体状态: stampChar(1000, { resetTo: "del", resetScope: "离场瞬时" }),
    身体详情: stampChar(1000, { ...onlyF, resetTo: "del", resetScope: "离场瞬时" }),
    穿着: stampChar(1000),
    衣柜: fm("text_append", {
      protectedDelete: "field", appendOnly: true, maxLen: 4000, appendSep: "；", stable: true,
    }),
    // 服饰tag 由代码从正文 <outfit_state> 写入,模型不写;你可以在面板里改,也可以按改后的穿着让模型重写(10/6)
    服饰tag: fm("text", {
      system: true, derived: "outfit", protectedDelete: "field", ...onlyF, view: "omit", userEditable: true, editor: "text",
    }),
    人情债: stampChar(1000, onlyF),
    物品表: stampChar(1000),
    NSFW癖好: fm("text", {
      protectedDelete: "field", appendSoft: true, ...onlyF, maxLen: 2000, stable: true,
    }),
    NSFW经历: fm("text", {
      protectedDelete: "field", appendSoft: true, ...onlyF, maxLen: 3000, stable: true,
    }),
    位置与活动: stampChar(500),
    债务: fm("list_obj", {
      stable: true,
      sub: {
        内容: fm("text", { maxLen: 300, required: "on_create" }),
        方向: fm("pattern", { pattern: { kind: "to_pair" }, required: "on_create", markIncomplete: true }),
        性质: fm("enum", {
          values: DEBT_NATURE_VALUES, synonyms: DEBT_NATURE_SYNONYMS, enumNorm: "full",
          fragments: true, default: "其他", markIncomplete: true,
        }),
        发生时间: fm("time", { system: true, derived: "debt_time", view: "omit" }),
      },
    }),
  }, "CHAR_RULES");
}

const MALE_FIELD_NAMES = ["别称", "基本设定", "在场追踪", "身体状态", "穿着", "衣柜", "物品表", "位置与活动", "债务"];
const MALE_TOLERATED = ["人情债", "身体详情"];

function charDef(root) {
  const all = femaleFields();
  const female = root === "女性角色";
  const fields = {};
  const toleratedMeta = {};
  const viewOrder = [];
  for (const [name, meta] of Object.entries(all)) {
    if (female) {
      fields[name] = meta;
      viewOrder.push(name);
    } else if (MALE_FIELD_NAMES.includes(name)) {
      fields[name] = meta;
      viewOrder.push(name);
    } else if (MALE_TOLERATED.includes(name)) {
      // 真实数据里男性也在用:接受写入、视图有值才显示、规则不宣传(A6 五(六)4)
      toleratedMeta[name] = { ...meta, groupsOnly: null, tolerated: true };
      viewOrder.push(name);
    }
  }
  return {
    name: root,
    kind: "entity_dict",
    groups: [root],
    entityKey: { ruleLen: null, rejectOver: null, uiMax: 40, aliasField: "别称" },
    fields,
    tolerated: female ? [] : [...MALE_TOLERATED],
    toleratedMeta,
    viewOrder,
    hidden: ["当前动机", "心理弧线", "地点与活动", "持有金钱", "认知", "妆容", ...ENGLISH_DRIFT_CHAR],
    openField: null,
    protectedEntity: true,
    protectedRoot: true,
    isModule: false,
    resetScopes: ["离场瞬时"],
    injection: { main: "yaml", fold: true },
    lockable: true,
    viewSegment: "mixed",
    noteKey: "CHAR_RULES",
  };
}

function singletonDef(name, fields, hidden, extra = {}) {
  return {
    name,
    kind: "singleton",
    groups: null,
    entityKey: null,
    fields,
    tolerated: [],
    toleratedMeta: {},
    viewOrder: Object.keys(fields),
    hidden,
    openField: null,
    protectedEntity: false,
    protectedRoot: true, // 删整个核心根一律 protected_delete(D4 三 6)
    isModule: false,
    resetScopes: [],
    injection: { main: "yaml", fold: false },
    lockable: true,
    viewSegment: "mixed",
    noteKey: null,
    ...extra,
  };
}

function moduleDef(name, fields, entityKey, extra = {}) {
  return {
    name,
    kind: "entity_dict",
    groups: null,
    entityKey,
    fields,
    tolerated: [],
    toleratedMeta: {},
    viewOrder: Object.keys(fields),
    hidden: [],
    openField: null,
    protectedEntity: false,
    protectedRoot: true,
    isModule: true,
    resetScopes: [],
    injection: { main: "module_block", fold: false },
    lockable: true,
    viewSegment: "stable",
    noteKey: null,
    ...extra,
  };
}

// 角色档案字段名是开放标签:不以下划线开头、不超过 20 字
const SHEET_LABEL_MAX = 20;
export function isOpenLabel(label) {
  const s = String(label ?? "");
  return s.length > 0 && !s.startsWith("_") && [...s].length <= SHEET_LABEL_MAX;
}

export const CORE_DEFS = deepFreeze({
  世界: singletonDef("世界", worldFields(), ["事件追踪", "事件历史", "互动与因果律", ...ENGLISH_DRIFT_WORLD], {
    resetScopes: ["世界时事"], noteKey: "WORLD_RULES",
  }),
  _user: singletonDef("_user", userFields(), ["身体状态", "information", "held_items", "info", "items"], {
    noteKey: "USER_RULES",
  }),
  // 兼容槽:不进副模型视图,模型写入记 compat_slot,数据原样保留,主模型投影沿用现状
  _char: {
    ...singletonDef("_char", {}, []),
    kind: "compat",
    injection: { main: "yaml", fold: false },
    lockable: false,
  },
  女性角色: charDef("女性角色"),
  男性角色: charDef("男性角色"),
  角色档案: {
    name: "角色档案",
    kind: "entity_dict",
    groups: null,
    entityKey: { ruleLen: null, rejectOver: null, uiMax: 40, aliasField: null },
    fields: {},
    tolerated: [],
    toleratedMeta: {},
    viewOrder: [],
    hidden: [],
    openField: fm("open_text", { maxLen: 2000, view: "omit", noteKey: "SHEET_RULES", labelMaxLen: SHEET_LABEL_MAX }),
    protectedEntity: true,
    protectedRoot: true,
    isModule: false,
    resetScopes: [],
    injection: { main: "yaml", fold: false },
    lockable: true,
    viewSegment: "omit",
    noteKey: "SHEET_RULES",
  },
});

export const MODULE_DEFS = deepFreeze({
  势力簿: moduleDef("势力簿", withNoteKey({
    描述: fm("text", { maxLen: 40, ruleLen: 30, markIncomplete: true, stable: true }),
    领袖: fm("text", { maxLen: 30, stable: true }),
    据点: fm("text", { maxLen: 30, stable: true }),
    状态: fm("enum", { values: FACTION_STATUS_VALUES, enumNorm: "width", default: "存续", stable: true }),
  }, "FACTION_RULES"), { ruleLen: null, rejectOver: 30, uiMax: 30, aliasField: null }, { noteKey: "FACTION_RULES" }),
  地点簿: moduleDef("地点簿", withNoteKey({
    所属: fm("text", { maxLen: 16, ruleLen: 12, stable: true }),
    类型: fm("enum", { values: PLACE_TYPE_VALUES, enumNorm: "width", markIncomplete: true, stable: true }),
    描述: fm("text", { maxLen: 40, ruleLen: 30, markIncomplete: true, stable: true }),
    重要度: fm("enum", { values: PLACE_IMPORTANCE_VALUES, enumNorm: "width", default: "普通", stable: true }),
  }, "PLACE_RULES"), { ruleLen: 12, rejectOver: 16, uiMax: 16, aliasField: null }, { noteKey: "PLACE_RULES" }),
  // 近期目标不设锁(规格八 简化5),只出本次放行的行,放在易变段
  近期目标: moduleDef("近期目标", withNoteKey({
    目标: fm("text", { required: "on_create", immutableForModel: true, maxLen: 40, ruleLen: 30 }),
    进展: fm("text", { maxLen: 30, ruleLen: 20 }),
    锚词: fm("list_text", {
      itemCount: { min: 1, max: 3 }, itemLen: { min: 2, max: 8 }, immutableForModel: true, inject: "none",
    }),
  }, "GOAL_RULES"), { ruleLen: 12, rejectOver: 16, uiMax: 16, aliasField: null }, {
    lockable: false, viewSegment: "volatile", resetScopes: ["近期目标清空"], noteKey: "GOAL_RULES",
  }),
});

const ALL_DEFS = Object.freeze({ ...CORE_DEFS, ...MODULE_DEFS });
export { ALL_DEFS };

// 概览是保留伪路径:永不作为根,不进 ALL_ROOTS、MODULE_ROOTS 与守门;解析器在守门前摘出
export const PSEUDO_PATHS = deepFreeze({ 概览: { maxLen: 40 } });

// 清理预览的分组说明用;判定"旧字段"一律按字段表(D1 五 1),不靠这张表
export const DEPRECATED = deepFreeze({
  世界: { legacy: ["事件追踪", "事件历史", "互动与因果律"], english: ENGLISH_DRIFT_WORLD },
  _user: { legacy: ["身体状态"], english: ["information", "held_items", "info", "items"] },
  女性角色: { legacy: ["当前动机", "心理弧线", "地点与活动", "持有金钱", "认知", "妆容"], english: ENGLISH_DRIFT_CHAR },
  男性角色: { legacy: ["当前动机", "心理弧线", "地点与活动", "持有金钱", "认知", "妆容"], english: ENGLISH_DRIFT_CHAR },
});

// 确定性基线重置的范围(D4 十六;缺省只勾 离场瞬时)
export const RESET_SCOPES = deepFreeze({
  离场瞬时: { defaultOn: true, module: null },
  世界时事: { defaultOn: false, module: null },
  近期目标清空: { defaultOn: false, module: "近期目标" },
});

// ---- 查询 ----
export function canonicalRoot(root) {
  if (typeof root !== "string") return null;
  if (Object.hasOwn(ALL_DEFS, root)) return root;
  return Object.hasOwn(ROOT_ALIASES, root) ? ROOT_ALIASES[root] : root;
}

export function getModuleDef(root, registry = null) {
  const r = canonicalRoot(root);
  if (r == null) return null;
  const defs = registry?.defs ?? ALL_DEFS;
  return Object.hasOwn(defs, r) ? defs[r] : null;
}

// root 为根名(可带别名);group 只为与调用方的 ResolvedOp 字段对齐而保留,根已决定分组;
// registry 给出时按有效注册表取(卡上 stamp_fields 已应用到 stamp)
export function getFieldMeta(root, group, field, sub = null, registry = null) {
  const def = getModuleDef(root ?? group, registry);
  if (!def || field == null) return null;
  const f = String(field);
  if (f.startsWith("_")) return null;
  let meta = Object.hasOwn(def.fields, f) ? def.fields[f] : null;
  if (!meta && Object.hasOwn(def.toleratedMeta, f)) meta = def.toleratedMeta[f];
  if (!meta && def.openField && isOpenLabel(f)) meta = def.openField;
  if (!meta) return null;
  if (sub == null || sub === "") return meta;
  return meta.sub && Object.hasOwn(meta.sub, sub) ? meta.sub[sub] : null;
}

// 字段表或 tolerated 里的键(档案为开放标签);其余都是旧字段,视图与主模型投影不输出
export function isKnownField(root, field, registry = null) {
  return getFieldMeta(root, null, field, null, registry) != null;
}

// 系统字段只由代码写。世界.时间 虽为派生,历法卡仍靠模型写,不算系统字段。
// 这是"系统字段"的唯一判定口径:引擎权限阶段(D4 三 3)应调用它,不要照字面直接读 meta.derived,
// 否则历法卡上模型写的 世界.时间 会被整批丢成 system_field,与 D4 八 2"保留模型值"矛盾。
// flatten.js 与 status_upgrade_logic.js 各自内联了同一口径,改这里时要一并核对
export function isSystemField(meta) {
  if (!meta) return false;
  return meta.system === true || (meta.derived != null && meta.derived !== "world_time");
}

// ---- 值归一 ----
const EDGE_PUNCT = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
function foldKey(s) {
  return String(s ?? "").normalize("NFKC").replace(EDGE_PUNCT, "").toLowerCase();
}
function widthKey(s) {
  return String(s ?? "").normalize("NFKC").replace(/\s+/g, "");
}

function pickEnum(hits, via) {
  const uniq = [...new Set(hits)];
  if (uniq.length === 1) return { ok: true, value: uniq[0], via, code: null };
  if (uniq.length > 1) return { ok: false, value: null, via: null, code: "ambiguous_enum", candidates: uniq };
  return null;
}

function lookupEnum(meta, raw) {
  const key = foldKey(raw);
  if (!key) return null;
  const direct = meta.values.filter((v) => foldKey(v) === key);
  const byValue = pickEnum(direct, String(raw) === direct[0] ? "exact" : "normalized");
  if (byValue) return byValue;
  if (!meta.synonyms) return null;
  const syn = [];
  for (const [k, v] of Object.entries(meta.synonyms)) if (foldKey(k) === key) syn.push(v);
  return pickEnum(syn, "synonym");
}

// 封闭取值归一(D1 三):NFKC → 去首尾空白与首尾标点 → 大小写折叠 → 查 values → 查 synonyms;
// 命中多个候选记 ambiguous_enum,都不中记 bad_enum。enumNorm 为 width 的字段只做全半角与空白归一。
export function normalizeEnum(meta, raw) {
  const bad = { ok: false, value: null, via: null, code: "bad_enum" };
  if (!meta || !Array.isArray(meta.values) || meta.values.length === 0) return bad;
  if (raw === null || raw === undefined || typeof raw === "object") return bad;
  const text = String(raw);
  if (meta.enumNorm === "width") {
    const key = widthKey(text);
    const hits = meta.values.filter((v) => widthKey(v) === key);
    return pickEnum(hits, text === hits[0] ? "exact" : "normalized") ?? bad;
  }
  if (meta.fragments) {
    // 去括号及其内容(可嵌套,反复剥),再按 / 与 、 切分,取第一个能归一的片段
    let s = text;
    for (let prev = null; prev !== s; ) {
      prev = s;
      s = s.replace(/[(（][^()（）]*[)）]/g, "");
    }
    for (const frag of s.split(/[/／、]/)) {
      const r = lookupEnum(meta, frag);
      if (r) return r.ok && frag !== text ? { ...r, via: "fragment" } : r;
    }
    return bad;
  }
  return lookupEnum(meta, text) ?? bad;
}

// 时间归一(D1 三 5):全角转半角,"-" 与 "." 分隔的日期转 "/",T 与多个空白转单个空格,
// 月日时分补前导零;最终必须满足 YYYY/MM/DD HH:MM(年 1 至 5 位)。只核形式不核范围(架空历法)。
export function normalizeTime(raw) {
  if (raw === null || raw === undefined || typeof raw === "object") {
    return { ok: false, value: null, code: "bad_format" };
  }
  let s = String(raw).normalize("NFKC").trim();
  s = s.replace(/(\d)\s*T\s*(\d)/g, "$1 $2").replace(/\s+/g, " ");
  const m = s.match(/^(\d{1,5})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{1,2}) (\d{1,2})\s*:\s*(\d{1,2})$/);
  if (!m) return { ok: false, value: null, code: "bad_format" };
  const p2 = (x) => x.padStart(2, "0");
  return { ok: true, value: `${m[1]}/${p2(m[2])}/${p2(m[3])} ${p2(m[4])}:${p2(m[5])}`, code: null };
}

// 债务.方向 归一(D1 三 4):→、-> 连同两侧空白归一为 "_to_";必须恰好一处 "_to_",
// 两侧非空、各不超过 20 字。开放形态"主体_to_对象",不再只认两值(附录 5)。
export function normalizeToPair(raw) {
  const bad = { ok: false, value: null, code: "bad_format" };
  if (raw === null || raw === undefined || typeof raw === "object") return bad;
  const s = String(raw)
    .trim()
    .replace(/\s*(?:->|→|－>|－＞)\s*/g, "_to_")
    .replace(/\s*_to_\s*/g, "_to_");
  const parts = s.split("_to_");
  if (parts.length !== 2) return bad;
  const [a, b] = parts.map((x) => x.trim());
  if (!a || !b || [...a].length > 20 || [...b].length > 20) return bad;
  return { ok: true, value: `${a}_to_${b}`, code: null };
}

// ---- 配置三层合并 ----
export function clampParam(value, range) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return range.dflt;
  return Math.min(range.max, Math.max(range.min, Math.round(n)));
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function sheetMode(v) {
  return v === "model" || v === "code" ? v : null;
}

// 模块只取 MODULE_ROOTS 里的名字,并按 MODULE_ROOTS 排序:静态段在启用集合相同时逐字不变
function orderModules(list) {
  if (!Array.isArray(list)) return [];
  return MODULE_ROOTS.filter((m) => list.includes(m));
}

function buildParams(globalConfig) {
  const mc = globalConfig?.module_config ?? {};
  const g = mc.近期目标 ?? {};
  const p = mc.地点簿 ?? {};
  const f = mc.势力簿 ?? {};
  const softCap = clampParam(f.soft_cap, PARAM_RANGES.势力簿.soft_cap);
  return {
    近期目标: {
      idle_inputs: clampParam(g.idle_inputs, PARAM_RANGES.近期目标.idle_inputs),
      active_cap: clampParam(g.active_cap, PARAM_RANGES.近期目标.active_cap),
    },
    地点簿: { cap: clampParam(p.cap, PARAM_RANGES.地点簿.cap) },
    // 硬顶 = 2 × 软上限(规格二7);驼峰别名给钩子的 params:{softCap} 用
    势力簿: { soft_cap: softCap, hard_cap: softCap * 2, softCap, hardCap: softCap * 2 },
  };
}

// 卡上 stamp_fields 只在非空时覆盖默认;向导整体写出时空数组表示"未定制",不能清掉全部时效
function resolveStampFields(card) {
  const list = Array.isArray(card?.stamp_fields)
    ? card.stamp_fields.filter((x) => typeof x === "string" && x.trim() !== "")
    : [];
  return list.length ? [...new Set(list)] : [...DEFAULT_STAMP_FIELDS];
}

function applyStampFields(def, stampFields) {
  const adjust = (name, meta) => {
    if (meta.type !== "text" || meta.system) return meta;
    const want = stampFields.includes(name) ? "char" : null;
    return meta.stamp === want ? meta : { ...meta, stamp: want };
  };
  const fields = {};
  for (const [n, m] of Object.entries(def.fields)) fields[n] = adjust(n, m);
  const toleratedMeta = {};
  for (const [n, m] of Object.entries(def.toleratedMeta)) toleratedMeta[n] = adjust(n, m);
  return { ...def, fields, toleratedMeta };
}

function cleanFieldNotes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const n of list) {
    if (!n || typeof n !== "object") continue;
    if (typeof n.root !== "string" || typeof n.field !== "string" || !nonEmptyString(n.text)) continue;
    out.push({
      root: canonicalRoot(n.root),
      field: n.field,
      sub: typeof n.sub === "string" && n.sub !== "" ? n.sub : null,
      text: n.text,
    });
  }
  return out;
}

function cleanExtraRules(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== "object" || !nonEmptyString(r.content)) continue;
    out.push({ title: typeof r.title === "string" ? r.title : "", content: r.content });
  }
  return out;
}

// 读取优先级写死为 卡 > 全局 > 代码(D1 六)。模块开关与参数只来自全局(规格七5);
// activeModules 由调用方给出(getActiveModules() 已与本卡为 v7 求交)。返回深冻结对象。
export function buildEffectiveRegistry({ cardConfig = null, globalConfig = null, activeModules = [], briefActive = false } = {}) {
  const card = cardConfig && typeof cardConfig === "object" ? cardConfig : {};
  const stampFields = resolveStampFields(card);
  const defs = { ...ALL_DEFS };
  const sameStamps =
    stampFields.length === DEFAULT_STAMP_FIELDS.length && stampFields.every((x) => DEFAULT_STAMP_FIELDS.includes(x));
  if (!sameStamps) {
    defs.女性角色 = applyStampFields(ALL_DEFS.女性角色, stampFields);
    defs.男性角色 = applyStampFields(ALL_DEFS.男性角色, stampFields);
  }
  const reg = {
    version: REGISTRY_VERSION,
    basedOn: nonEmptyString(card.based_on),
    defs,
    activeModules: orderModules(activeModules),
    briefActive: briefActive === true,
    stampFields,
    worldStampFields: [...WORLD_STAMP_FIELDS],
    worldStaleRounds: WORLD_STALE_ROUNDS,
    charaSheetMode: sheetMode(card.chara_sheet_mode) ?? sheetMode(globalConfig?.v7?.chara_sheet_mode) ?? "model",
    fieldNotes: cleanFieldNotes(card.field_notes),
    extraRules: cleanExtraRules(card.extra_rules),
    // 卡上没有导入时为 null(注册表不持有提示词文字,依赖方向是 rule_texts → registry)。
    // 取实际生效的文字一律经 prompt_v7.resolveCardTexts(卡值,否则 DEFAULT_*_V7),不要直接读这三项
    jailbreak: nonEmptyString(card.jailbreak),
    premise: nonEmptyString(card.premise),
    backgroundNote: nonEmptyString(card.background_note),
    // 禁用词:目前为空,机制保留为"只标记、不拒收"(D4 五 6)
    bannedWords: [],
    charInfo: typeof card.char_info === "boolean" ? card.char_info : true,
    userInfo: typeof card.user_info === "boolean" ? card.user_info : true,
    params: buildParams(globalConfig),
  };
  // 按本注册表取字段元数据(卡上 stamp_fields 已生效);签名同模块级 getFieldMeta 的前四参
  reg.getFieldMeta = (root, group, field, sub = null) => getFieldMeta(root, group, field, sub, reg);
  return deepFreeze(reg);
}
