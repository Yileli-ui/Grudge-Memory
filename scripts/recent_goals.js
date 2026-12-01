// 近期目标(规格 v1.1 第一部分)的全部纯函数:归一、整分句否定、方向命中、主模型闸门、
// 准入核验、计数与清理、主模型注入格式。
// 纯函数层:不碰 window、DOM、SillyTavern;下面的常量只在代码里用,不进任何提示词(规格一(三)6)。
// 闸门(宏展开)与生命周期(抽取落盘前)共用同一个 goalStep,底座落后时两边结果也一致(规格一(七)9)。
import { encodePathKey, itemRefs } from "./v7/paths.js";
import { clampParam, PARAM_RANGES } from "./v7/registry.js";

export const GOAL_ROOT = "近期目标";

export const GOAL_CONST = Object.freeze({
  SHORT_INPUT_MIN: 4,
  INJECT_CAP: 3,
  GATE_CTX_TTL_MS: 120000,
  ROW_KEY_REJECT: 16,
  ANCHOR_MIN: 2,
  ANCHOR_MAX: 8,
  ANCHOR_COUNT_MAX: 3,
  // 下面六项与 registry.PARAM_RANGES.近期目标 相同,只作展示;钳制一律走注册表
  IDLE_INPUTS_DEFAULT: 3,
  IDLE_INPUTS_MIN: 1,
  IDLE_INPUTS_MAX: 10,
  ACTIVE_CAP_DEFAULT: 5,
  ACTIVE_CAP_MIN: 1,
  ACTIVE_CAP_MAX: 8,
  // 句读切分:NFKC 之后全角逗号、分号、问号、叹号、冒号会变成半角,两种都列上
  CLAUSE_SEPARATORS: Object.freeze([
    ",", "，", "、", "､", ";", "；", "。", "｡", ".", "．",
    "?", "？", "!", "！", ":", "：", "…", "⋯", "\n", "\r",
  ]),
  NEG_MARKERS: Object.freeze([
    "不", "没", "别", "莫", "勿", "未", "无需", "算了", "放弃", "取消", "停止", "作罢",
  ]),
  DEFER_MARKERS: Object.freeze([
    "改天", "下次", "以后", "回头", "晚点", "过几天", "再说",
  ]),
  EXEMPT: Object.freeze([
    "不错", "不过", "不断", "不久", "不少", "不仅", "不但", "不如", "不管", "不论",
    "不停", "不得不", "差不多", "了不起", "忍不住", "没错", "特别", "别人", "别的",
    "别处", "分别", "区别", "类别", "级别", "性别", "个别", "告别", "离别", "道别",
    "送别", "差别", "辨别", "识别", "鉴别", "派别", "别墅", "别样", "未来", "未婚",
    "莫名", "无论", "无比",
  ]),
  STOPWORDS: Object.freeze([
    "我", "你", "他", "她", "它", "我们", "你们", "他们", "她们", "自己", "大家",
    "这个", "那个", "这些", "那些", "这里", "那里", "这样", "那样", "什么", "怎么",
    "为什么", "一下", "一起", "一些", "东西", "事情", "时候", "今天", "明天", "昨天",
    "现在", "刚才", "马上", "以后", "之前", "然后", "可以", "应该", "想要", "准备",
    "打算", "继续", "开始", "结束", "看看", "试试", "一点",
  ]),
});

const SEP_SET = new Set(GOAL_CONST.CLAUSE_SEPARATORS);
const MARKERS = [...GOAL_CONST.NEG_MARKERS, ...GOAL_CONST.DEFER_MARKERS];
const STOP_SET = new Set(GOAL_CONST.STOPWORDS);
const USER_SOURCES = new Set(["你", "预设"]);
// 规格一(三)4:系统字段 src 只取这三个值;预设、重置等用户侧来源一律记"你"
const ROW_SRC = new Set(["模型", "你", "指令"]);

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

// 参数钳制与注册表同一口径(registry.clampParam):null、空串、非数字一律取缺省,而不是钳到下限。
// 两个别名取第一个真正给了值的
function paramOf(params, names, range) {
  for (const n of names) {
    const v = params?.[n];
    if (v == null || (typeof v === "string" && v.trim() === "")) continue;
    return clampParam(v, range);
  }
  return range.dflt;
}

// 模块根下真正的行:行键不以下划线开头、值为对象(与 status_project 的 moduleRowsOf 同一口径)。
// 下划线键与非对象条目存储保留,计数、清理、闸门都不碰(D1 五 3)
export function goalRowKeys(rows) {
  if (!isObj(rows)) return [];
  return Object.keys(rows).filter((k) => !k.startsWith("_") && isObj(rows[k]));
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// userWill 与锁都以路径键(encodePathKey)记录;某行的键本身或其后代键(英文句点或 # 接续)
// 出现即算该行被触及。只认编码后的写法:未加「」的裸拼接会把 "行.字段" 误认成另一行
export function rowTouchedBy(coll, module, key) {
  const keys = keyList(coll);
  if (!keys.length) return false;
  const rk = encodePathKey([module, String(key)]);
  return keys.some(
    (k) => typeof k === "string" && (k === rk || k.startsWith(rk + ".") || k.startsWith(rk + "#")),
  );
}

// ---------------------------------------------------------------- 归一与计数

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const MACRO_RESIDUE = /\{\{[\s\S]*?\}\}/g;
const EDGE_PUNCT = /^[\p{P}\p{Z}\s]+|[\p{P}\p{Z}\s]+$/gu;

// 规格一(二)2:NFKC → 小写 → 去零宽 → 去 {{…}} 残留 → 去首尾标点与空白
export function normalizeForMatch(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(ZERO_WIDTH, "")
    .replace(MACRO_RESIDUE, "")
    .replace(EDGE_PUNCT, "");
}

// 有效字数:去掉全部空白、标点与符号后的字符数(短输入冻结的门槛)
export function effectiveLength(text) {
  return cpLen(String(text ?? "").replace(/[\p{P}\p{S}\p{Z}\s]/gu, ""));
}

// 与 chat_context 同一清洗口径:逐行剥开头的">",去掉 HTML 标签本身(标签之间的文字保留),OOC 保留
export function cleanUserText(mes) {
  return String(mes ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^[ \t]*(?:>[ \t]*)+/, ""))
    .join("\n")
    .replace(/<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g, "")
    .trim();
}

function nonWsLen(s) {
  return cpLen(String(s ?? "").replace(/\s+/g, ""));
}

// ---------------------------------------------------------------- 命中与否定

function isLatinAnchor(a) {
  return /^[\p{Script=Latin}\p{Nd}\s]+$/u.test(a);
}
function isWordChar(c) {
  return !!c && /[\p{Script=Latin}\p{Nd}]/u.test(c);
}

// 把归一后的输入转成比对形态,并记下每个字符在归一串里的位置(不同锚词的位置才能互相比较)。
// 规格一(五)6:中文锚词在去掉全部空白(含换行)的文本上比对;拉丁锚词空白(含换行)折叠为一个空格。
// 换行同时是分句符,但比对串里已经没有它了,所以另记"此处之前有分句界"的位置 brk。
function transformInput(norm, latin) {
  let t = "";
  const map = [];
  const brk = new Set();
  let i = 0;
  while (i < norm.length) {
    if (/\s/.test(norm[i])) {
      let j = i;
      let nl = false;
      while (j < norm.length && /\s/.test(norm[j])) {
        if (norm[j] === "\n" || norm[j] === "\r") nl = true;
        j++;
      }
      if (nl) brk.add(t.length);
      if (latin) {
        t += " ";
        map.push(i);
      }
      i = j;
      continue;
    }
    t += norm[i];
    map.push(i);
    i++;
  }
  return { t, map, brk };
}

// 一次切好全部分句:cid[k] 为 t[k] 所在分句的序号,句读字符本身为 -1
function buildClauses(t, brk) {
  const cid = new Int32Array(t.length).fill(-1);
  const starts = [];
  const ends = [];
  let open = false;
  for (let k = 0; k < t.length; k++) {
    if (SEP_SET.has(t[k])) {
      if (open) {
        ends.push(k);
        open = false;
      }
      continue;
    }
    if (open && brk.has(k)) {
      ends.push(k);
      open = false;
    }
    if (!open) {
      starts.push(k);
      open = true;
    }
    cid[k] = starts.length - 1;
  }
  if (open) ends.push(t.length);
  return { cid, starts, ends };
}

function allIndexOf(hay, needle) {
  const out = [];
  if (!needle) return out;
  let k = hay.indexOf(needle);
  while (k >= 0) {
    out.push(k);
    k = hay.indexOf(needle, k + 1);
  }
  return out;
}

// 规格一(五)6:分句里任意位置(含锚词自身的字)有否定或推迟标记即算否定;只有落在豁免词内部的
// 标记不算。宁可漏放也不误放,所以不为锚词自身开口子。
// reach[k] = 起点不晚于 k 的豁免词里最远的终点:标记 [k, me) 落在某个豁免词内部 ⇔ reach[k] ≥ me,
// 每个标记 O(1) 判定,长分句里满是豁免词也不会退化成平方
function clauseNegatedText(clause) {
  const hits = [];
  for (const m of MARKERS) {
    for (const k of allIndexOf(clause, m)) hits.push([k, k + m.length]);
  }
  if (!hits.length) return false;
  const reach = new Int32Array(clause.length).fill(-1);
  for (const w of GOAL_CONST.EXEMPT) {
    for (const k of allIndexOf(clause, w)) reach[k] = Math.max(reach[k], k + w.length);
  }
  for (let k = 1; k < reach.length; k++) reach[k] = Math.max(reach[k], reach[k - 1]);
  return hits.some(([k, me]) => reach[k] < me);
}

// 同一条输入对各锚词只转换、切句一次;每个分句(按起止位置)的否定只算一次。
// memo 只活在一次 gate / 计数 / 核验调用里,不跨调用记忆
function prepareInput(input, latin, memo) {
  const key = memo ? (latin ? "L\u0000" : "C\u0000") + String(input ?? "") : null;
  if (key && memo.has(key)) return memo.get(key);
  const { t, map, brk } = transformInput(normalizeForMatch(input), latin);
  const prep = { t, map, cl: buildClauses(t, brk), neg: new Map() };
  if (key) memo.set(key, prep);
  return prep;
}

// 这处出现 [p, pe) 所在的分句;出现跨分句界时取并起来的范围(更容易判为否定,方向是漏放)
function occurrenceNegated(prep, p, pe) {
  const { cid, starts, ends } = prep.cl;
  let a = p;
  while (a < pe && cid[a] < 0) a++;
  let b = pe - 1;
  while (b >= a && cid[b] < 0) b--;
  const cs = a < pe ? Math.min(p, starts[cid[a]]) : p;
  const ce = a < pe ? Math.max(pe, ends[cid[b]]) : pe;
  const key = `${cs}:${ce}`;
  let neg = prep.neg.get(key);
  if (neg === undefined) {
    neg = clauseNegatedText(prep.t.slice(cs, ce));
    prep.neg.set(key, neg);
  }
  return neg;
}

// 规格一(五)6:每处出现单独判否定;hit = 至少一处未被否定;位置以 normalizeForMatch(input) 为坐标。
// 第三个参数只供本文件内部复用转换结果
export function anchorHit(input, anchor, memo = null) {
  const a = normalizeForMatch(anchor);
  const miss = { hit: false, firstPos: -1, occ: [] };
  if (!a) return miss;
  const latin = isLatinAnchor(a);
  const needle = latin ? a.replace(/\s+/g, " ") : a.replace(/\s+/g, "");
  if (!needle) return miss;
  const prep = prepareInput(input, latin, memo instanceof Map ? memo : null);
  const { t, map } = prep;
  const occ = [];
  for (const p of allIndexOf(t, needle)) {
    const pe = p + needle.length;
    if (latin && (isWordChar(t[p - 1]) || isWordChar(t[pe]))) continue;
    occ.push({ pos: map[p], negated: occurrenceNegated(prep, p, pe) });
  }
  const first = occ.find((o) => !o.negated);
  return { hit: !!first, firstPos: first ? first.pos : -1, occ };
}

export function anchorsOf(row) {
  const v = isObj(row) ? row.锚词 : undefined;
  const list = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  return list.filter((x) => typeof x === "string" && x.trim());
}

function defaultSys(R, src = "你") {
  return { born: R, hit_round: R, miss: 0, last_hit: true, src };
}

function normSys(s, R) {
  const base = isObj(s) ? s : {};
  return {
    ...base,
    born: num(base.born, R),
    hit_round: num(base.hit_round, R),
    miss: num(base.miss, 0),
    last_hit: base.last_hit !== false,
    src: ROW_SRC.has(base.src) ? base.src : "你",
  };
}

// 规格一(四)1 的逐条判定。短输入冻结:两个状态都不动,原对象原样返回。memo 同 anchorHit
export function goalStep(sys, input, anchors, R, memo = null) {
  if (effectiveLength(input) < GOAL_CONST.SHORT_INPUT_MIN) {
    return { sys, counted: false, raw: false, dir: false };
  }
  const list = Array.isArray(anchors) ? anchors : [];
  const raw = list.some((a) => anchorHit(input, a, memo).hit);
  const prevHit = !isObj(sys) || sys.last_hit !== false;
  const dir = raw && prevHit;
  const next = { ...(isObj(sys) ? sys : {}) };
  if (dir) {
    next.miss = 0;
    next.hit_round = R;
  } else {
    next.miss = num(next.miss, 0) + 1;
  }
  next.last_hit = raw;
  return { sys: next, counted: true, raw, dir };
}

// ---------------------------------------------------------------- 本轮输入

function isHidden(m) {
  return !!m && m.is_system === true;
}
function isUserFloor(m) {
  return !!m && m.is_user === true;
}

function userInputsBetween(chat, fromExclusive, toInclusive) {
  const out = [];
  const lo = Math.max(0, (Number.isInteger(fromExclusive) ? fromExclusive : -1) + 1);
  for (let i = lo; i <= toInclusive && i < chat.length; i++) {
    const m = chat[i];
    if (isUserFloor(m) && !isHidden(m)) out.push(cleanUserText(m.mes));
  }
  return out;
}

// 规格一(五)4、5:主模型宏展开时取本轮输入。直接读 chat[i].mes、is_user、is_system,不读 lastGenerationType。
// gateCtx 为 getGoalGateCtx 的结果(已判过同聊天、started、120 秒内),无效时按结构推断。
// swipe、continue 的口径与该楼第一次生成(normal)以及对它 regenerate 时完全相同:被重生成或续写的
// 楼紧挨着的前一楼必须是未隐藏的用户楼。中间隔着隐藏楼时,第一次生成与 regenerate 都取不到输入,
// 这里若跳过隐藏楼往前找就会误放(规格一(五)5 的"判定逐字一致")
export function resolveGateInputs(chat, gateCtx, baseIdx) {
  const list = Array.isArray(chat) ? chat : [];
  const last = list.length - 1;
  let type;
  if (gateCtx && typeof gateCtx.type === "string" && gateCtx.type) type = gateCtx.type;
  else type = last >= 0 && isUserFloor(list[last]) && !isHidden(list[last]) ? "normal" : "none";
  const empty = { inputs: [], lastIdx: null, lastCounted: false, type };
  if (last < 0) return empty;
  let lastIdx = null;
  if (type === "normal" || type === "regenerate") {
    if (isUserFloor(list[last]) && !isHidden(list[last])) lastIdx = last;
  } else if (type === "swipe" || type === "continue") {
    const j = last - 1;
    if (j >= 0 && isUserFloor(list[j]) && !isHidden(list[j])) lastIdx = j;
  }
  if (lastIdx === null) return empty;
  const inputs = userInputsBetween(list, baseIdx, lastIdx);
  const lastText = cleanUserText(list[lastIdx].mes);
  return {
    inputs,
    lastIdx,
    lastCounted: effectiveLength(lastText) >= GOAL_CONST.SHORT_INPUT_MIN,
    type,
  };
}

// 面板"本楼生成时是否注入"的重算(规格一(五)8):对某个 AI 楼按续写口径取它之前的那条用户楼
export function resolveFloorGateInputs(chat, aiIdx, baseIdx) {
  const list = Array.isArray(chat) ? chat.slice(0, Math.max(0, aiIdx + 1)) : [];
  return resolveGateInputs(list, { type: "continue" }, baseIdx);
}

// 抽取用:(baseIdx, targetIdx] 内全部未隐藏用户楼的清洗原文,按先后
export function collectRoundInputs(chat, baseIdx, targetIdx) {
  const list = Array.isArray(chat) ? chat : [];
  return userInputsBetween(list, baseIdx, targetIdx);
}

// ---------------------------------------------------------------- 闸门

// 规格一(五)6、7:只在内存里逐条跑 goalStep,不写回;最后一条计入且方向命中才放行,取前 3 条
export function gateRecentGoals(rows, sysRows, inputs, { lastCounted = false } = {}) {
  const rowObj = isObj(rows) ? rows : {};
  const keys = goalRowKeys(rowObj);
  const list = Array.isArray(inputs) ? inputs : [];
  const reasons = {};
  if (!list.length || !lastCounted) {
    const code = list.length ? "短输入" : "无本轮输入";
    for (const k of keys) reasons[k] = code;
    return { released: [], reasons };
  }
  const lastInput = list[list.length - 1];
  const memo = new Map();
  const cands = [];
  for (const key of keys) {
    const anchors = anchorsOf(rowObj[key]);
    let sys = isObj(sysRows?.[key]) ? sysRows[key] : { miss: 0, last_hit: true };
    let step = null;
    for (const inp of list) {
      step = goalStep(sys, inp, anchors, 0, memo);
      sys = step.sys;
    }
    if (step && step.counted && step.dir) {
      let pos = Infinity;
      for (const a of anchors) {
        const h = anchorHit(lastInput, a, memo);
        if (h.hit && h.firstPos < pos) pos = h.firstPos;
      }
      cands.push({ key, pos });
      continue;
    }
    if (step && step.raw) {
      reasons[key] = "仅单次命中";
    } else {
      const negated = anchors.some((a) => anchorHit(lastInput, a, memo).occ.length > 0);
      reasons[key] = negated ? "锚词被否定" : "未命中";
    }
  }
  // 稳定排序:同一位置按行的插入序
  cands.sort((x, y) => x.pos - y.pos);
  const released = cands.slice(0, GOAL_CONST.INJECT_CAP);
  for (const c of cands.slice(GOAL_CONST.INJECT_CAP)) reasons[c.key] = "超出注入上限";
  return { released, reasons };
}

// ---------------------------------------------------------------- 准入核验

function opPath(op) {
  if (op?.pathKey) return String(op.pathKey);
  return [op?.root, op?.entity, op?.field, op?.sub].filter((s) => s != null && s !== "").join(".");
}

// 丢弃记录与 $meta.dropped 同形;对应的变更行挂在不可枚举的 op 上,供引擎与面板回查,
// 引擎把整条写进 $meta 时也不会把变更行对象序列化进快照
function dropEntry(op, code, src, detail = null) {
  const entry = {
    code,
    path: opPath(op),
    line: op?.line ?? 0,
    raw: op?.raw ?? "",
    source: src,
    policy: true,
    counted: false,
    detail,
  };
  Object.defineProperty(entry, "op", { value: op, enumerable: false });
  return entry;
}

function valuesOf(op) {
  if (Array.isArray(op?.value)) return op.value.map((v) => (v == null ? "" : String(v)));
  if (op?.value == null) return [];
  return [String(op.value)];
}

function isAnchorWrite(op) {
  return op?.field === "锚词" && op.kind !== "del";
}

function normNames(nameSet) {
  const out = [];
  for (const n of toSet(nameSet)) {
    const s = normalizeForMatch(n).replace(/\s+/g, "");
    if (s) out.push(s);
  }
  return out;
}

// 模型与指令新建行的逐个锚词核验;顺序按设计 D6 一 10:字数 → 原文 → 否定 → 人名 → 停用词
function judgeAnchorStrict(value, inputs, names, memo) {
  const a = normalizeForMatch(value);
  const len = nonWsLen(a);
  if (len < GOAL_CONST.ANCHOR_MIN || len > GOAL_CONST.ANCHOR_MAX) return "无有效锚词";
  const hits = inputs.map((inp) => anchorHit(inp, value, memo));
  if (!hits.some((h) => h.occ.length > 0)) return "锚词非原文";
  if (!hits.some((h) => h.hit)) return "锚词被否定";
  const bare = a.replace(/\s+/g, "");
  if (names.some((n) => n === bare || n.includes(bare))) return "锚词为人名";
  if (STOP_SET.has(bare)) return "停用词";
  return null;
}

function judgeAnchorLoose(value) {
  const len = nonWsLen(normalizeForMatch(value));
  return len < GOAL_CONST.ANCHOR_MIN || len > GOAL_CONST.ANCHOR_MAX ? "无有效锚词" : null;
}

// 对一行的全部锚词写入逐项核验。返回每条变更行的处理结果与有效锚词(归一形态)。
// 逐项丢掉不合格的锚词,不做截取挽救;超过 3 个的有效锚词按"超上限"丢掉。judge(值, 变更行)
function screenAnchors(anchorOps, judge) {
  const decisions = new Map();
  const valid = [];
  let lastReason = null;
  for (const op of anchorOps) {
    const vals = valuesOf(op);
    const kept = [];
    let opReason = null;
    for (const v of vals) {
      let code = judge(v, op);
      const bare = normalizeForMatch(v).replace(/\s+/g, "");
      if (!code && !valid.includes(bare) && valid.length >= GOAL_CONST.ANCHOR_COUNT_MAX) code = "超上限";
      if (code) {
        opReason = code;
        lastReason = code;
        continue;
      }
      if (!valid.includes(bare)) valid.push(bare);
      kept.push(v);
    }
    if (!kept.length) {
      decisions.set(op, { ok: false, code: opReason ?? "无有效锚词", detail: { anchors: vals } });
    } else if (Array.isArray(op.value) && kept.length !== vals.length) {
      decisions.set(op, { ok: true, replacement: { ...op, value: kept }, partial: opReason });
    } else {
      decisions.set(op, { ok: true });
    }
  }
  return { decisions, valid, lastReason };
}

// released 可以是行键的 Set 或数组,也可以直接传 gateRecentGoals 的 released([{key, pos}])或整个闸门结果;
// 与 goal_hooks.selectForMain 同一写法
function releasedKeys(v) {
  const out = new Set();
  const add = (x) => {
    if (typeof x === "string" || typeof x === "number") out.add(String(x));
    else if (isObj(x) && x.key != null) out.add(String(x.key));
  };
  if (v instanceof Set || Array.isArray(v)) for (const x of v) add(x);
  else if (v instanceof Map) for (const k of v.keys()) add(k);
  else if (isObj(v) && Array.isArray(v.released)) for (const x of v.released) add(x);
  else if (isObj(v)) for (const k of Object.keys(v)) out.add(k);
  return out;
}

function isRowDel(op) {
  return op?.kind === "del" && (op.field == null || op.field === "");
}

// 规格一(二)2 至 5、D6 一 10。rops 为路径解析后的变更行(root 为 近期目标);
// ctx = {source, inputs, released, rows, sysRows, nameSet, R}。全部丢弃都是策略码,不计入 status_partial。
// 被取代的旧行本批不删,交给 goalLifecycle 的 prune 段按顺序处理。
// 同一行的变更按先后分段:整行 DEL 永远放行,DEL 之后同一行键的写入按新建行核验(副模型删旧行、
// 用同一行键另建时就是这样);底座里没有这一行且只有 DEL 的,放行交给引擎记 target_missing。
// 每条变更行按它自己的来源判定:你、预设 走宽松口径,模型、指令 走逐字核验。
export function validateGoalOps(rops, ctx = {}) {
  const list = Array.isArray(rops) ? rops : [];
  const rows = isObj(ctx.rows) ? ctx.rows : {};
  const inputs = Array.isArray(ctx.inputs) ? ctx.inputs.map((s) => String(s ?? "")) : [];
  const released = releasedKeys(ctx.released);
  const names = normNames(ctx.nameSet);
  const memo = new Map();
  const decisions = new Map();
  const dropped = [];
  const superseded = [];
  const srcOf = (op) => op?.source ?? ctx.source ?? "模型";
  const isUserOp = (op) => USER_SOURCES.has(srcOf(op));
  const drop = (op, code, detail = null) => {
    decisions.set(op, { ok: false });
    dropped.push(dropEntry(op, code, srcOf(op), detail));
  };

  // 按行分组,保持原顺序
  const groups = new Map();
  for (const op of list) {
    if (!op || op.root !== GOAL_ROOT || op.entity == null || op.entity === "") continue;
    const key = String(op.entity);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(op);
  }

  const existingAnchors = new Map();
  for (const k of goalRowKeys(rows)) {
    existingAnchors.set(
      k,
      anchorsOf(rows[k]).map((a) => normalizeForMatch(a).replace(/\s+/g, "")),
    );
  }

  // 已有行:进展 只在本轮放行时可改;目标、锚词 只有你与预设能改
  const judgeExisting = (key, ops) => {
    const userAnchorOps = [];
    for (const op of ops) {
      const user = isUserOp(op);
      if (op.field === "进展") {
        if (!user && !released.has(key)) drop(op, "本轮未放行");
        continue;
      }
      if (op.field === "目标" || op.field === "锚词") {
        if (!user) {
          drop(op, "已有行只改进展");
          continue;
        }
        if (op.field === "锚词") userAnchorOps.push(op);
      }
    }
    if (userAnchorOps.length) screenUserAnchorEdits(userAnchorOps, rows[key], decisions, drop);
  };

  // 新建行。纯模型或指令一组时判定顺序按 D6 一 10:无本轮输入 → 缺目标 → 行键过长 → 逐个锚词
  const judgeNew = (key, ops) => {
    if (ops.every((op) => op.kind === "del")) return;
    let alive = [...ops];
    const dropOps = (targets, code, detail = null) => {
      for (const op of targets) if (!decisions.has(op)) drop(op, code, detail);
      alive = alive.filter((op) => !decisions.has(op));
    };
    const strict = () => alive.filter((op) => !isUserOp(op));
    if (strict().length && !inputs.length) dropOps(strict(), "无本轮输入");
    if (strict().length) {
      const hasGoal = alive.some(
        (op) => op.field === "目标" && op.kind !== "del" && valuesOf(op).some((v) => v.trim()),
      );
      if (!hasGoal) dropOps(strict(), "缺目标");
    }
    if (!alive.length) return;
    if (cpLen(key) > GOAL_CONST.ROW_KEY_REJECT) {
      dropOps(alive, "行键过长");
      return;
    }
    const anchorOps = alive.filter(isAnchorWrite);
    const screened = screenAnchors(anchorOps, (v, op) =>
      isUserOp(op) ? judgeAnchorLoose(v) : judgeAnchorStrict(v, inputs, names, memo),
    );
    if (!screened.valid.length) {
      // 一个有效锚词都不剩:整行拒收;锚词行记各自原因,其余行记"无有效锚词"并附最后一个丢弃原因
      for (const op of anchorOps) {
        const d = screened.decisions.get(op);
        drop(op, d && !d.ok ? d.code : "无有效锚词", d?.detail ?? null);
      }
      dropOps(alive, "无有效锚词", { last: screened.lastReason });
      return;
    }
    for (const op of anchorOps) {
      const d = screened.decisions.get(op);
      if (!d) continue;
      if (!d.ok) drop(op, d.code, d.detail);
      else if (d.replacement) {
        decisions.set(op, { ok: true, replacement: d.replacement });
        dropped.push(dropEntry(op, d.partial, srcOf(op), { partial: true }));
      }
    }
    // 被取代:新建行任一有效锚词与现有行的锚词归一后完全相同
    for (const [oldKey, oldAnchors] of existingAnchors) {
      if (oldKey === key || superseded.includes(oldKey)) continue;
      if (oldAnchors.some((a) => screened.valid.includes(a))) superseded.push(oldKey);
    }
  };

  for (const [key, ops] of groups) {
    let exists = Object.hasOwn(rows, key);
    let seg = [];
    const flush = () => {
      if (seg.length) (exists ? judgeExisting : judgeNew)(key, seg);
      seg = [];
    };
    for (const op of ops) {
      if (isRowDel(op)) {
        flush();
        exists = false;
        continue;
      }
      // 改名只由面板与覆盖层产生,原样交给引擎
      if (op.kind === "rename") continue;
      seg.push(op);
    }
    flush();
  }

  const accepted = [];
  for (const op of list) {
    const d = decisions.get(op);
    if (!d) accepted.push(op);
    else if (d.ok) accepted.push(d.replacement ?? op);
  }
  return { accepted, dropped, superseded };
}

// 列表项标记(ItemMark {kind, id} 或未换算的 {atSeg, n})指向现有锚词的哪一项;找不到返回 null
function findItem(items, op) {
  const mark = op?.itemMark ?? op?.item;
  if (!isObj(mark) || mark.id == null) return null;
  const id = String(mark.id);
  if (mark.kind === "t") return items.find((it) => it.alive && it.ref === id) ?? null;
  if (mark.kind === "add") return items.find((it) => it.alive && it.token === id) ?? null;
  return null;
}

// 你与预设改已有行的锚词:不做逐字核验,但改完至少要剩一个 2 至 8 字的有效锚词(D6 一 10)。
// 只数有效锚词:删掉唯一的有效锚词、只剩 1 字锚词时,闸门永远命中不了这一行。
// 按项删除时能认出是哪一项就按那一项是否有效计;认不出的按删掉了一个有效锚词算(宁可拒删)
function screenUserAnchorEdits(ops, row, decisions, drop) {
  const raw = isObj(row) ? row.锚词 : undefined;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const items = itemRefs(list).map((r, i) => ({
    ref: r.ref,
    token: r.token,
    alive: true,
    valid: typeof list[i] === "string" && !!list[i].trim() && !judgeAnchorLoose(list[i]),
  }));
  let count = items.filter((it) => it.valid).length;
  const validDels = [];
  for (const op of ops) {
    const hasItem = !!(op.itemMark || op.item);
    if (op.kind === "del") {
      if (!hasItem) {
        drop(op, "无有效锚词");
        continue;
      }
      const it = findItem(items, op);
      if (it) it.alive = false;
      if (!it || it.valid) {
        count--;
        validDels.push(op);
      }
      continue;
    }
    const vals = valuesOf(op);
    const ok = vals.filter((v) => v.trim() && !judgeAnchorLoose(v));
    if (!ok.length) {
      drop(op, "无有效锚词");
      continue;
    }
    if (op.kind === "put") {
      const kept = ok.slice(0, GOAL_CONST.ANCHOR_COUNT_MAX);
      count = kept.length;
      for (const it of items) it.alive = false;
      validDels.length = 0;
      if (kept.length !== vals.length) decisions.set(op, { ok: true, replacement: { ...op, value: kept } });
      continue;
    }
    if (Array.isArray(op.value) && ok.length !== vals.length) {
      decisions.set(op, { ok: true, replacement: { ...op, value: ok } });
    }
    if (op.kind === "add" || !hasItem) {
      count += ok.length;
    } else {
      // 改写某一项:原项无效、改成有效时有效数加一;认不出原项时不加(宁可少算)
      const it = findItem(items, op);
      if (it && !it.valid) {
        it.valid = true;
        count++;
      }
    }
  }
  while (count < 1 && validDels.length) {
    drop(validDels.pop(), "无有效锚词");
    count++;
  }
}

// ---------------------------------------------------------------- 生命周期

function srcName(v) {
  if (ROW_SRC.has(v)) return v;
  return v == null ? "模型" : "你";
}

function mapGet(m, k) {
  if (m instanceof Map) return m.get(k);
  if (isObj(m)) return Object.hasOwn(m, k) ? m[k] : undefined;
  return undefined;
}

function evictOrder(a, b) {
  return (
    b.sys.miss - a.sys.miss ||
    a.sys.hit_round - b.sys.hit_round ||
    a.sys.born - b.sys.born ||
    cmpStr(a.key, b.key)
  );
}

// 规格一(四)、D6 一 11。count 段(引擎阶段 9)只动系统字段;prune 段(引擎阶段 10)按
// 闲置 → 被取代 → 超上限 的固定顺序删行。模块关闭时也照跑,重新开启时该清的已经清掉。
// 覆盖层触及的行(userWill)与本轮新建的行不参与删除(D4 十 总则)。
export function goalLifecycle({
  rows,
  sysRows,
  inputs = [],
  R,
  newKeys = [],
  newSrc = new Map(),
  params = {},
  superseded = [],
  phase,
  userWill,
} = {}) {
  const rowObj = isObj(rows) ? rows : {};
  const round = num(R, 0);
  const fresh = toSet(newKeys);
  const list = Array.isArray(inputs) ? inputs : [];
  // 下划线键与非对象条目原样留在 rows 里,不生成系统字段、不计数、不删
  const keys = goalRowKeys(rowObj);

  if (phase === "count") {
    const out = {};
    const memo = new Map();
    for (const key of keys) {
      if (fresh.has(key)) {
        out[key] = defaultSys(round, srcName(mapGet(newSrc, key)));
        continue;
      }
      let sys = normSys(sysRows?.[key], round);
      const anchors = anchorsOf(rowObj[key]);
      for (const inp of list) sys = goalStep(sys, inp, anchors, round, memo).sys;
      out[key] = sys;
    }
    return { rows: rowObj, sysRows: out, evicted: [], rejectedNew: [] };
  }

  if (phase !== "prune") {
    return { rows: rowObj, sysRows: isObj(sysRows) ? sysRows : {}, evicted: [], rejectedNew: [] };
  }

  const idle = paramOf(params, ["idle_inputs", "idleInputs"], PARAM_RANGES.近期目标.idle_inputs);
  const cap = paramOf(params, ["active_cap", "activeCap"], PARAM_RANGES.近期目标.active_cap);
  const outRows = { ...rowObj };
  const outSys = {};
  for (const key of keys) outSys[key] = normSys(sysRows?.[key], round);
  const evicted = [];
  const rejectedNew = [];
  const protectedRow = (key) => fresh.has(key) || rowTouchedBy(userWill, GOAL_ROOT, key);
  const evict = (key, reason) => {
    evicted.push({ key, row: outRows[key], sys: outSys[key], reason });
    delete outRows[key];
    delete outSys[key];
  };

  for (const key of keys) {
    if (!protectedRow(key) && outSys[key].miss >= idle) evict(key, "闲置");
  }
  for (const key of Array.isArray(superseded) ? superseded : [...toSet(superseded)]) {
    if (Object.hasOwn(outSys, key) && !protectedRow(key)) evict(key, "被取代");
  }
  const alive = () => keys.filter((k) => Object.hasOwn(outSys, k));
  let count = alive().length;
  if (count > cap) {
    const cands = alive()
      .filter((k) => !protectedRow(k))
      .map((k) => ({ key: k, sys: outSys[k] }))
      .sort(evictOrder);
    while (count > cap && cands.length) {
      evict(cands.shift().key, "超上限");
      count--;
    }
    // 剩下的全是本轮新建仍超限:拒收本轮最晚新建的行(你新建的不拒)
    const newest = [...fresh].filter(
      (k) => Object.hasOwn(outSys, k) && !rowTouchedBy(userWill, GOAL_ROOT, k),
    );
    while (count > cap && newest.length) {
      const k = newest.pop();
      delete outRows[k];
      delete outSys[k];
      rejectedNew.push(k);
      count--;
    }
  }
  return { rows: outRows, sysRows: outSys, evicted, rejectedNew };
}

// ---------------------------------------------------------------- 主模型注入格式

function oneLine(v) {
  return v == null ? "" : String(v).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

// D6 一 13:每个放行行一行"  <行键>: <目标> · 进展 <进展>";空字段连同分隔符省略。
// 只接收 目标 与 进展,锚词与系统字段永远不进入。入参为 [{key, 目标, 进展}] 或 [[key, row]]。
export function formatGoalsForMain(releasedRows) {
  const out = [];
  for (const item of Array.isArray(releasedRows) ? releasedRows : []) {
    const key = Array.isArray(item) ? item[0] : item?.key;
    const row = Array.isArray(item) ? item[1] : item;
    if (key == null || key === "") continue;
    const parts = [];
    const goal = oneLine(row?.目标);
    const prog = oneLine(row?.进展);
    if (goal) parts.push(goal);
    if (prog) parts.push(`进展 ${prog}`);
    out.push(parts.length ? `  ${key}: ${parts.join(" · ")}` : `  ${key}:`);
  }
  return out;
}
