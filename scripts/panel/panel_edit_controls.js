// 面板编辑控件与变更行编码(D7 七-乙(一))。按 FieldMeta.type 生成编辑控件,把控件结果编码成 ParsedOp
// (来源 你);一个编辑会话的全部变更是一批,由 panel_edit 经 commit 送进引擎 applyDirect。
// 前端校验只负责当场提示并阻止明显不合规的提交,最终以引擎为准。受保护删除一律列进 confirms,由调用方
// 先弹二次确认,确认后 applyConfirmations 给这些变更行带上 flags.confirmedProtected。
// 分两层:encode* 是纯函数(只看路径、元数据、旧值与输入,单测直接调);build* 在调用时建控件(只经 h()
// 建节点,字段值一律 textContent 或输入框的 value,绝不拼 HTML)。控件的 collect() 读输入框再调同名 encode*。
// 已有项"改没改"以输入框建好时的预填值为准:collect() 只把与预填不同的输入交给 encode*(浏览器的单行输入框
// 会剥掉换行,旧值两侧的空白也会被归一,拿旧值本身比会把没动过的项当成改动);encode* 自己再按旧值归一比较一次,
// 没改的项不产出变更、不做校验,旧数据里超长或写法不对的值不会挡住同一批里别的改动。
// 本文件没有顶层副作用:样式在第一次建控件时才经 addSharedCss 追加。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import { addSharedCss } from "./panel_style.js";
import { isPlainObject, stableJson } from "../status_roots.js";
import { encodePathKey, hasUnpairedQuote, itemRefs } from "../v7/paths.js";
import { getFieldMeta, getModuleDef, isOpenLabel, isSystemField, normalizeEnum, normalizeTime } from "../v7/registry.js";
import { stripStampTail } from "../v7/derive.js";
import { GOAL_CONST, normalizeForMatch } from "../recent_goals.js";

export const USER_SOURCE = "你";
export const CHAR_GROUPS = Object.freeze(["女性角色", "男性角色"]);
export const SHEET_ROOT = "角色档案";
const GOAL = "近期目标";
const PLACE = "地点簿";
const FACTION = "势力簿";
const SHEET_LABEL_MAX = 20;
const DEBT_SUBS = Object.freeze(["内容", "方向", "性质"]);
// 下拉里的两个特殊项:保持待核对的原值(不可保存)、未填(= 删除该字段)
export const ENUM_KEEP = "__gp_keep__";
export const ENUM_NONE = "__gp_none__";

// ================================================================== 小工具

// 来源为 你 的变更行(D0 五(二));项标记只保留引擎认的三项
export function userOp(kind, segs, value = null, item = null, flags = {}) {
  return {
    kind,
    segs: [...segs],
    item: item ? { atSeg: item.atSeg, kind: item.kind, id: String(item.id) } : null,
    value,
    line: 0,
    raw: "",
    source: USER_SOURCE,
    flags: { ...flags },
  };
}

function cpLen(s) {
  return [...String(s ?? "")].length;
}

function trimStr(v) {
  return v === null || v === undefined ? "" : String(v).trim();
}

// 空白折叠后的比较形态(与引擎"与当前值相同"同一口径)
function fold(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
  if (typeof v === "object") return stableJson(v);
  return String(v);
}

function squash(s) {
  return String(s ?? "").replace(/\s+/g, "");
}

export function isBlankValue(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

// 预填进输入框的文字:标量原样,标量数组以"；"连接,其余稳定 JSON
export function textOf(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.join("；");
  return stableJson(v);
}

// 受时效管理的字段:v6 楼把戳写在值尾,编辑框里不显示它(面板把时效另外显示成小字,D5 十 2)。认戳与引擎迁移
// 同一写法(derive.stripStampTail)
function stripStamp(v, meta) {
  return meta?.stamp && typeof v === "string" ? stripStampTail(v).value : v;
}

// 列表字段的值统一当数组看(旧数据里单个字符串的列表按一项算)
export function listOf(v) {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null || v === "") return [];
  return [v];
}

function segsOf(...parts) {
  return parts.filter((s) => s !== null && s !== undefined && s !== "");
}

function lastSeg(segs) {
  return Array.isArray(segs) && segs.length ? String(segs[segs.length - 1]) : "";
}

// ------------------------------------------------------------------ 结果

// Result = {ops, errors, confirms:[{code, text, flag:[ParsedOp]}], hint, unchanged}
export function makeResult({ ops = [], errors = [], confirms = [], hint = null, extra = null } = {}) {
  return { ops, errors, confirms, hint, extra, unchanged: ops.length === 0 && errors.length === 0 };
}

function fail(msg) {
  return makeResult({ errors: [msg] });
}

function protectedConfirm(name, ops, what = "") {
  return { code: "protected_delete", text: `将删除受保护的${what}「${name}」,确认后写入,可撤销`, flag: ops };
}

// 多个控件的结果合成一批(错误前加字段名)
export function mergeResults(list) {
  const out = { ops: [], errors: [], confirms: [], hint: null, extra: null };
  for (const it of list) {
    if (!it) continue;
    const r = it.result ?? it;
    const label = it.label ? `${it.label}:` : "";
    out.ops.push(...(r.ops || []));
    out.errors.push(...(r.errors || []).map((e) => (label && !String(e).startsWith(label) ? `${label}${e}` : e)));
    out.confirms.push(...(r.confirms || []));
    if (!out.hint && r.hint) out.hint = label ? `${label}${r.hint}` : r.hint;
  }
  return makeResult(out);
}

// 确认之后给受保护删除带上 confirmedProtected(D7 七-乙(一))
export function applyConfirmations(res) {
  const flagged = new Set();
  for (const c of res?.confirms || []) for (const op of c.flag || []) flagged.add(op);
  return (res?.ops || []).map((op) => (flagged.has(op) ? { ...op, flags: { ...(op.flags || {}), confirmedProtected: true } } : op));
}

// ================================================================== 纯编码函数

// text:保存 → set;清空后保存 → del(protectedDelete 为 field 的走二次确认);超过 maxLen 阻止提交。
// 只校验改过的值:没动的旧值即使超长(旧数据)也不拦,否则条目编辑器里一个没碰的字段会挡住整批
export function encodeText({ segs, meta = null, oldValue, text, label = null }) {
  const name = label || lastSeg(segs);
  const t = trimStr(text);
  if (!t) {
    if (isBlankValue(oldValue)) return makeResult();
    const op = userOp("del", segs);
    return makeResult({ ops: [op], confirms: meta?.protectedDelete === "field" ? [protectedConfirm(name, [op], "字段")] : [] });
  }
  if (!isBlankValue(oldValue) && fold(t) === fold(textOf(stripStamp(oldValue, meta)))) return makeResult();
  const max = meta?.maxLen;
  if (Number.isFinite(max) && cpLen(t) > max) return fail(`${name}不超过 ${max} 字(现在 ${cpLen(t)} 字)`);
  return makeResult({ ops: [userOp("set", segs, t)] });
}

// text_append(衣柜):追加一套 → add;编辑全文 → set(新值不包含旧值时先确认"将删除原有内容");
// 整字段删除受保护 → 二次确认后 del
export function encodeAppend({ segs, meta = null, oldValue, mode = "append", text, label = null }) {
  const name = label || lastSeg(segs);
  const old = textOf(oldValue);
  const t = trimStr(text);
  const max = meta?.maxLen;
  if (mode === "append") {
    if (!t) return fail(`要追加的内容不能为空`);
    if (old.trim() && squash(old).includes(squash(t))) return fail(`${name}里已经有这一套`);
    const sep = meta?.appendSep || "；";
    const total = old.trim() ? cpLen(old) + cpLen(sep) + cpLen(t) : cpLen(t);
    if (Number.isFinite(max) && total > max) return fail(`追加后${name}超过 ${max} 字`);
    return makeResult({ ops: [userOp("add", segs, t)] });
  }
  if (!t) {
    if (!old.trim()) return makeResult();
    const op = userOp("del", segs);
    return makeResult({ ops: [op], confirms: meta?.protectedDelete === "field" ? [protectedConfirm(name, [op], "字段")] : [] });
  }
  if (fold(t) === fold(old)) return makeResult();
  if (Number.isFinite(max) && cpLen(t) > max) return fail(`${name}不超过 ${max} 字(现在 ${cpLen(t)} 字)`);
  const confirms = [];
  if (old.trim() && !squash(t).includes(squash(old))) {
    confirms.push({ code: "overwrite", text: `新写的${name}不包含原有内容,保存后原有内容将被删除`, flag: [] });
  }
  return makeResult({ ops: [userOp("set", segs, t)], confirms });
}

// 锚词的比较形态与字数(与 recent_goals 同一归一口径)
function anchorKey(v) {
  return normalizeForMatch(v).replace(/\s+/g, "");
}

export function anchorLengthOk(v) {
  const n = cpLen(anchorKey(v));
  return n >= GOAL_CONST.ANCHOR_MIN && n <= GOAL_CONST.ANCHOR_MAX;
}

function isAnchorList(listSegs) {
  return listSegs[0] === GOAL && lastSeg(listSegs) === "锚词";
}

// list_text(环境设定、规则设定、别称、锚词):项编辑 → 带 "t" 项标记的 set;删项 → 带 "t" 项标记的 del;
// 新增 → add;整列删除:whole 受保护的二次确认,别称为普通 del,锚词不能整列删。
// 锚词前端校验 1 至 3 项、每项归一后 2 至 8 字;项数与"至少一个有效锚词"只在这批确有增删改时才核对,
// 旧行本来就超出的(旧数据)不挡住只改 目标、进展 的编辑。
// 结果的 extra = {deleteAll, final, itemNew}:final 为改后的整列(未删的旧项取改后值,再接新增项),
// itemNew 为各改过的已有项的新值(按项引用),供"仅订正并向后传播"还原整列或单项的新值
export function encodeListText({ listSegs, meta = null, list, edits = [], deletes = [], adds = [], deleteAll = false, label = null }) {
  const name = label || lastSeg(listSegs);
  const cur = listOf(list);
  const refs = itemRefs(cur);
  const byRef = new Map(refs.map((r) => [r.ref, r]));
  const atSeg = listSegs.length - 1;
  const anchors = isAnchorList(listSegs);
  if (deleteAll) {
    if (!cur.length) return makeResult();
    if (anchors) return fail("锚词至少保留一个,不能整列删除");
    const op = userOp("del", listSegs);
    return makeResult({ ops: [op], confirms: meta?.protectedDelete === "whole" ? [protectedConfirm(name, [op], "整列")] : [], extra: { deleteAll: true, final: null, itemNew: {} } });
  }
  const errors = [];
  const ops = [];
  const deleted = new Set();
  for (const ref of deletes) {
    const r = byRef.get(String(ref));
    if (!r) {
      errors.push(`找不到要删除的那一项,请刷新后重试`);
      continue;
    }
    if (deleted.has(r.ref)) continue;
    deleted.add(r.ref);
    ops.push(userOp("del", listSegs, null, { atSeg, kind: "t", id: r.ref }));
  }
  const edited = new Map();
  const touched = [];
  const maxItem = meta?.itemMaxLen;
  for (const e of edits) {
    const r = byRef.get(String(e?.ref));
    if (!r) {
      errors.push(`找不到要修改的那一项,请刷新后重试`);
      continue;
    }
    if (deleted.has(r.ref)) continue;
    const t = trimStr(e.text);
    // 没改的项跳过,不做校验:旧数据里超长的项、空项(null)原样留着,不挡住别的改动
    if (fold(t) === fold(textOf(cur[r.index]))) continue;
    if (!t) {
      errors.push(`列表项不能为空;要删除请用"删除"`);
      continue;
    }
    if (Number.isFinite(maxItem) && cpLen(t) > maxItem) {
      errors.push(`每项不超过 ${maxItem} 字(现在 ${cpLen(t)} 字)`);
      continue;
    }
    edited.set(r.ref, t);
    touched.push(t);
    ops.push(userOp("set", listSegs, t, { atSeg, kind: "t", id: r.ref }));
  }
  const added = [];
  for (const a of adds) {
    const t = trimStr(a);
    if (!t) continue;
    if (Number.isFinite(maxItem) && cpLen(t) > maxItem) {
      errors.push(`每项不超过 ${maxItem} 字(现在 ${cpLen(t)} 字)`);
      continue;
    }
    added.push(t);
    touched.push(t);
    ops.push(userOp("add", listSegs, t));
  }
  // 改后的整列:未删的旧项(改过的取新值,没动的保留原值)+ 新增项
  const final = [];
  for (const r of refs) {
    if (deleted.has(r.ref)) continue;
    final.push(edited.has(r.ref) ? edited.get(r.ref) : cur[r.index]);
  }
  final.push(...added);
  const finalText = final.map((v) => (typeof v === "string" ? v : textOf(v)));
  const keyOf = anchors ? anchorKey : (v) => fold(v).toLowerCase();
  const seen = new Map();
  for (const v of finalText) {
    const k = keyOf(v);
    if (!k) continue;
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  for (const t of touched) {
    if ((seen.get(keyOf(t)) || 0) > 1) {
      errors.push(`「${t}」在${name}里重复了`);
      break;
    }
  }
  if (anchors && ops.length) {
    for (const t of touched) {
      if (!anchorLengthOk(t)) errors.push(`锚词每项 ${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字(「${t}」为 ${cpLen(anchorKey(t))} 字)`);
    }
    if (added.length && finalText.length > GOAL_CONST.ANCHOR_COUNT_MAX) errors.push(`锚词至多 ${GOAL_CONST.ANCHOR_COUNT_MAX} 个`);
    if (!finalText.some((v) => anchorLengthOk(v))) errors.push(`至少保留一个 ${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字的锚词`);
  }
  if (errors.length) return makeResult({ errors: [...new Set(errors)] });
  return makeResult({ ops, extra: { deleteAll: false, final, itemNew: Object.fromEntries(edited) } });
}

// 债务.方向:"主体""对象"两个输入拼成 "<主体>_to_<对象>";两侧非空、各不超过 20 字、不含 "_to_"
export function encodeToPair({ subject, object } = {}) {
  const a = trimStr(subject);
  const b = trimStr(object);
  if (!a || !b) return { ok: false, value: null, error: "方向的主体与对象都要填" };
  if (a.includes("_to_") || b.includes("_to_")) return { ok: false, value: null, error: "主体与对象里不能含 _to_" };
  if (cpLen(a) > 20 || cpLen(b) > 20) return { ok: false, value: null, error: "主体与对象各不超过 20 字" };
  return { ok: true, value: `${a}_to_${b}`, error: null };
}

// 旧方向拆成两格预填:按 "_to_" 拆,两格去掉首尾空白(两侧带空白、一侧超过 20 字的旧数据照样拆得开)。
// 写成箭头之类认不出的旧值不拆:两格留空并提示重填,重填后按 主体_to_对象 写回(面板上显示为待核对的就是它们)
export function splitToPair(v) {
  const s = v === null || v === undefined || typeof v === "object" ? "" : String(v);
  const parts = s.split("_to_");
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) return { ok: true, subject: parts[0].trim(), object: parts[1].trim(), raw: s };
  return { ok: false, subject: "", object: "", raw: s };
}

// 两格输入与旧方向是不是同一个方向(按 "_to_" 拆开、去掉两侧空白后比):是就算没改,不产出变更、不做校验。
// 箭头写法的旧值不算相同:用户照着重填一遍,正是要把它改成 主体_to_对象
export function samePair(oldDir, subject, object) {
  const sp = splitToPair(oldDir);
  return sp.ok && sp.subject === trimStr(subject) && sp.object === trimStr(object);
}

// 下拉可选"未填"(= 删除)的封闭取值字段:不是必填、也没有缺省值(地点簿.类型)
export function enumAllowsMissing(meta) {
  return !!meta && !meta.required && meta.default === undefined;
}

// enum:当前值不在封闭集时,下拉首项为"<原值>(待核对)",选它不可保存;允许缺失的字段"未填" → del
export function encodeEnum({ segs, meta, oldValue, choice, label = null }) {
  const name = label || lastSeg(segs);
  if (choice === ENUM_KEEP) return makeResult({ hint: `${name}当前的取值不在封闭集里(待核对),请改选一个取值` });
  if (choice === ENUM_NONE) {
    if (!enumAllowsMissing(meta)) return fail(`${name}不能留空`);
    return isBlankValue(oldValue) ? makeResult() : makeResult({ ops: [userOp("del", segs)] });
  }
  if (choice === "" || choice === null || choice === undefined) return makeResult();
  const r = normalizeEnum(meta, choice);
  if (!r.ok) return fail(`${name}只能取 ${(meta?.values || []).join("、")} 之一`);
  if (!isBlankValue(oldValue)) {
    const o = normalizeEnum(meta, oldValue);
    if (o.ok && o.value === r.value) return makeResult();
  }
  return makeResult({ ops: [userOp("set", segs, r.value)] });
}

// time(世界.时间):按 YYYY/MM/DD HH:MM 校验(全角数字与分隔符先归一);没改的旧值(含历法卡的非公历写法)不校验
export function encodeTime({ segs, oldValue, text, label = null }) {
  const name = label || lastSeg(segs);
  const t = trimStr(text);
  if (!t) return isBlankValue(oldValue) ? makeResult() : fail(`${name}不能为空`);
  if (!isBlankValue(oldValue) && fold(t) === fold(textOf(oldValue))) return makeResult();
  const r = normalizeTime(t);
  if (!r.ok) return fail(`${name}的格式应为 年/月/日 时:分(YYYY/MM/DD HH:MM)`);
  if (!isBlankValue(oldValue)) {
    const o = normalizeTime(oldValue);
    if ((o.ok ? o.value : trimStr(oldValue)) === r.value) return makeResult();
  }
  return makeResult({ ops: [userOp("set", segs, r.value)] });
}

// 输入框里的数额:全角转半角、去千分位与空白;不是正数形式返回 NaN,空返回 null
function parseAmount(s) {
  const t = String(s ?? "")
    .normalize("NFKC")
    .replace(/[,，\s]/g, "");
  if (!t) return null;
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

// 当前值是否为纯数字(数字,或全角与千分位归一后的纯数字文字)
export function isPureNumber(v) {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "string") return false;
  const t = v.normalize("NFKC").replace(/[,，\s]/g, "");
  return /^-?\d+(\.\d+)?$/.test(t);
}

// number_or_text(持有金钱):文本框 → set;当前值为纯数字时另有"增加""减少" → add、sub
export function encodeNumberOrText({ segs, oldValue, text, add = "", sub = "", label = null }) {
  const name = label || lastSeg(segs);
  const a = parseAmount(add);
  const s = parseAmount(sub);
  const textGiven = text !== undefined && text !== null;
  const textChanged = textGiven && fold(trimStr(text)) !== fold(textOf(oldValue));
  if (a !== null || s !== null) {
    if (a !== null && s !== null) return fail("增加与减少只能填一个");
    if (textChanged) return fail(`直接改写${name}与增减只能选一种`);
    const n = a !== null ? a : s;
    if (!Number.isFinite(n) || n <= 0) return fail("增减的数额要填正数");
    if (!isPureNumber(oldValue)) return fail(`当前${name}不是纯数字,不能增减,请直接改写`);
    return makeResult({ ops: [userOp(a !== null ? "add" : "sub", segs, n)] });
  }
  const t = trimStr(text);
  if (!t) return isBlankValue(oldValue) ? makeResult() : makeResult({ ops: [userOp("del", segs)] });
  if (!textChanged) return makeResult();
  return makeResult({ ops: [userOp("set", segs, t)] });
}

// 角色档案的标签名:不以下划线开头、不超过 20 字、「」成对、不与已有标签重名
export function validateSheetLabel(label, existing = []) {
  const s = trimStr(label);
  if (!s) return "标签名不能为空";
  if (s.startsWith("_")) return "标签名不能以下划线开头";
  if (cpLen(s) > SHEET_LABEL_MAX || !isOpenLabel(s)) return `标签名不超过 ${SHEET_LABEL_MAX} 字`;
  if (hasUnpairedQuote(s)) return "标签名里的「」要成对";
  if (existing.includes(s)) return "已有同名标签";
  return null;
}

function sheetMaxLen() {
  return getModuleDef(SHEET_ROOT)?.openField?.maxLen ?? 2000;
}

// open_text(角色档案)某标签的值:改 → set;清空 → 删除该标签(档案删除需二次确认)
export function encodeSheetLabel({ name, label, oldValue, text }) {
  const segs = [SHEET_ROOT, name, label];
  const t = trimStr(text);
  if (!t) {
    if (isBlankValue(oldValue)) return makeResult();
    const op = userOp("del", segs);
    return makeResult({ ops: [op], confirms: [protectedConfirm(`${name} › ${label}`, [op], "档案标签")] });
  }
  if (!isBlankValue(oldValue) && fold(t) === fold(textOf(oldValue))) return makeResult();
  const max = sheetMaxLen();
  if (cpLen(t) > max) return fail(`${label}不超过 ${max} 字`);
  return makeResult({ ops: [userOp("set", segs, t)] });
}

// 新增标签 → set
export function encodeNewSheetLabel({ name, label, text, existing = [] }) {
  const e = validateSheetLabel(label, existing);
  if (e) return fail(e);
  const t = trimStr(text);
  if (!t) return fail("新标签的内容不能为空");
  const max = sheetMaxLen();
  if (cpLen(t) > max) return fail(`内容不超过 ${max} 字`);
  return makeResult({ ops: [userOp("set", [SHEET_ROOT, name, trimStr(label)], t)] });
}

// 债务的子字段输入是不是"全空"(没填内容、方向两格都空、性质没选)
function debtSubsBlank(subs) {
  if (!subs || typeof subs !== "object") return true;
  if (trimStr(subs.内容)) return false;
  if (trimStr(subs.方向?.subject) || trimStr(subs.方向?.object)) return false;
  const n = subs.性质;
  return n === undefined || n === null || n === "" || n === ENUM_KEEP || n === ENUM_NONE;
}

// 债务(list_obj):项的子字段编辑 → 带 "t" 项标记的子字段 set;删项 → 带 "t" 项标记的 del;
// 新增一项 → 同一 {kind:"new", id:"u<k>"} 项标记的一组子字段 set(内容必填,方向、性质可选)。发生时间只读,从不写。
// 结果的 extra = {final, itemNew}:final 为改后的整列(改过的已有项并入改动的子字段,发生时间原样带着;新增项接在后面),
// itemNew 为各改过的已有项改后的整项(按项引用)
export function encodeDebt({ listSegs, meta = null, list, edits = [], deletes = [], adds = [], label = null, idPrefix = "u" }) {
  const name = label || lastSeg(listSegs);
  const cur = listOf(list);
  const refs = itemRefs(cur);
  const byRef = new Map(refs.map((r) => [r.ref, r]));
  const atSeg = listSegs.length - 1;
  const subMeta = (k) => (isPlainObject(meta?.sub) ? meta.sub[k] : null);
  const contentMax = subMeta("内容")?.maxLen ?? 300;
  const errors = [];
  const ops = [];
  const deleted = new Set();
  for (const ref of deletes) {
    const r = byRef.get(String(ref));
    if (!r) {
      errors.push(`找不到要删除的那一项,请刷新后重试`);
      continue;
    }
    if (deleted.has(r.ref)) continue;
    deleted.add(r.ref);
    ops.push(userOp("del", listSegs, null, { atSeg, kind: "t", id: r.ref }));
  }
  // 只校验改过的子字段:已有项没动的旧值(超长的内容、一侧超过 20 字或写法不对的旧方向)不挡住别的改动。
  // 返回 {ops, changes}:changes 为这一项实际改动的子字段值
  const subOps = (item, oldItem, subs) => {
    const out = [];
    const changes = {};
    const existing = item.kind === "t";
    // 旧写法的项(不是对象,只有一段文字或为空):没有子字段可改,只能删除;没填任何东西视为没改
    if (existing && !isPlainObject(oldItem)) {
      if (!debtSubsBlank(subs)) errors.push(`${name}里有一项是旧写法(不是对象),只能删除`);
      return { ops: out, changes };
    }
    const old = isPlainObject(oldItem) ? oldItem : {};
    if (Object.hasOwn(subs, "内容")) {
      const t = trimStr(subs.内容);
      if (existing && fold(t) === fold(textOf(old.内容))) {
        /* 没改 */
      } else if (!t) errors.push(`${name}的内容不能为空`);
      else if (cpLen(t) > contentMax) errors.push(`${name}的内容不超过 ${contentMax} 字`);
      else {
        out.push(userOp("set", [...listSegs, "内容"], t, item));
        changes.内容 = t;
      }
    }
    // 方向两格都空表示不改(写法认不出的旧值两格本来就是空的;方向没有单独删除);与旧方向归一后相同也算没改
    if (Object.hasOwn(subs, "方向")) {
      const d = subs.方向;
      const a = trimStr(d?.subject);
      const b = trimStr(d?.object);
      if ((a || b) && !(existing && samePair(old.方向, a, b))) {
        const r = encodeToPair({ subject: a, object: b });
        if (!r.ok) errors.push(r.error);
        else {
          out.push(userOp("set", [...listSegs, "方向"], r.value, item));
          changes.方向 = r.value;
        }
      }
    }
    if (Object.hasOwn(subs, "性质")) {
      const r = encodeEnum({ segs: [...listSegs, "性质"], meta: subMeta("性质"), oldValue: existing ? old.性质 : undefined, choice: subs.性质, label: "性质" });
      if (r.errors.length) errors.push(...r.errors);
      for (const op of r.ops) {
        if (op.kind !== "set") continue;
        out.push(userOp("set", [...listSegs, "性质"], op.value, item));
        changes.性质 = op.value;
      }
    }
    return { ops: out, changes };
  };
  const itemNew = {};
  for (const e of edits) {
    const r = byRef.get(String(e?.ref));
    if (!r) {
      errors.push(`找不到要修改的那一项,请刷新后重试`);
      continue;
    }
    if (deleted.has(r.ref)) continue;
    const subs = {};
    for (const k of DEBT_SUBS) if (e.subs && Object.hasOwn(e.subs, k)) subs[k] = e.subs[k];
    const got = subOps({ atSeg, kind: "t", id: r.ref }, cur[r.index], subs);
    ops.push(...got.ops);
    if (got.ops.length) itemNew[r.ref] = { ...cur[r.index], ...got.changes };
  }
  const newItems = [];
  let k = 0;
  for (const a of adds) {
    const content = trimStr(a?.内容);
    const dirOn = !!(trimStr(a?.方向?.subject) || trimStr(a?.方向?.object));
    const natureOn = a?.性质 !== undefined && a?.性质 !== null && a?.性质 !== "" && a?.性质 !== ENUM_KEEP && a?.性质 !== ENUM_NONE;
    if (!content && !dirOn && !natureOn) continue;
    if (!content) {
      errors.push(`新增的${name}要填内容`);
      continue;
    }
    k++;
    const subs = { 内容: content };
    if (dirOn) subs.方向 = a.方向;
    if (natureOn) subs.性质 = a.性质;
    const got = subOps({ atSeg, kind: "new", id: `${idPrefix}${k}` }, null, subs);
    ops.push(...got.ops);
    if (got.ops.length) newItems.push(got.changes);
  }
  if (errors.length) return makeResult({ errors: [...new Set(errors)] });
  const final = [];
  for (const r of refs) {
    if (deleted.has(r.ref)) continue;
    final.push(Object.hasOwn(itemNew, r.ref) ? itemNew[r.ref] : cur[r.index]);
  }
  final.push(...newItems);
  return makeResult({ ops, extra: { deleteAll: false, final, itemNew } });
}

// ------------------------------------------------------------------ 名称校验

function aliasList(v) {
  return listOf(v)
    .map((x) => trimStr(x))
    .filter(Boolean);
}

// 两组角色的现有键与别称索引:别称 → 指向的角色集合(同一别称指向多人时不唯一,引擎不据它改道)
export function entityNameIndex(view) {
  const keys = new Map();
  const alias = new Map();
  for (const g of CHAR_GROUPS) {
    const grp = isPlainObject(view?.[g]) ? view[g] : {};
    for (const [n, e] of Object.entries(grp)) {
      if (n.startsWith("_")) continue;
      keys.set(n, g);
      for (const a of aliasList(e?.别称)) {
        if (!alias.has(a)) alias.set(a, new Set());
        alias.get(a).add(n);
      }
    }
  }
  return { keys, alias };
}

// 新建角色与改名的姓名:不空、不以下划线开头、不超过上限、「」成对(路径键往返无损的前提,paths.hasUnpairedQuote)、
// 与两组现有键及唯一别称都不冲突、不是主角。self 为改名前的原名:它自己的别称不算冲突
export function validateEntityName(name, { view = null, userNames = [], self = null, max = 40 } = {}) {
  const s = trimStr(name);
  if (!s) return "姓名不能为空";
  if (s.startsWith("_")) return "姓名不能以下划线开头";
  if (cpLen(s) > max) return `姓名不超过 ${max} 字`;
  if (hasUnpairedQuote(s)) return "姓名里的「」要成对";
  const idx = entityNameIndex(view);
  if (idx.keys.has(s) && s !== self) return `已有同名角色(${idx.keys.get(s)})`;
  const owners = idx.alias.get(s);
  if (owners && owners.size === 1) {
    const [owner] = owners;
    if (owner !== self) return `与 ${owner} 的别称相同`;
  }
  if (userNames.some((u) => trimStr(u) === s) || s === "_user") return "不能用主角的名字";
  return null;
}

// 簿册行键:不空、不以下划线开头、不超过该模块的上限、「」成对、不与已有行重名
export function validateRowKey(key, { module, rows = null, self = null } = {}) {
  const def = getModuleDef(module);
  const max = def?.entityKey?.uiMax ?? 16;
  const s = trimStr(key);
  if (!s) return "行键不能为空";
  if (s.startsWith("_")) return "行键不能以下划线开头";
  if (cpLen(s) > max) return `行键不超过 ${max} 字`;
  if (hasUnpairedQuote(s)) return "行键里的「」要成对";
  if (isPlainObject(rows) && Object.hasOwn(rows, s) && s !== self) return "已有同名行";
  return null;
}

// ------------------------------------------------------------------ 新建、改名、删除

// 新建角色:先选组,再填姓名、基本设定(可空,空则由引擎记 incomplete)、在场状态(缺省 在场)→ 一批 set
export function encodeNewEntity({ group, name, base = "", presence = "在场", view = null, userNames = [] } = {}) {
  if (!CHAR_GROUPS.includes(group)) return fail("请选择 女性角色 或 男性角色");
  const def = getModuleDef(group);
  const e = validateEntityName(name, { view, userNames, max: def?.entityKey?.uiMax ?? 40 });
  if (e) return fail(e);
  const n = trimStr(name);
  const ops = [];
  const b = trimStr(base);
  const bMax = def?.fields?.基本设定?.maxLen;
  if (b) {
    if (Number.isFinite(bMax) && cpLen(b) > bMax) return fail(`基本设定不超过 ${bMax} 字`);
    ops.push(userOp("set", [group, n, "基本设定"], b));
  }
  const stMeta = def?.fields?.在场追踪?.sub?.状态;
  const pr = normalizeEnum(stMeta, trimStr(presence) || "在场");
  if (!pr.ok) return fail(`在场状态只能取 ${(stMeta?.values || []).join("、")} 之一`);
  ops.push(userOp("set", [group, n, "在场追踪", "状态"], pr.value));
  return makeResult({ ops });
}

function fieldMax(module, field) {
  return getModuleDef(module)?.fields?.[field]?.maxLen ?? null;
}

// 新建簿册行:近期目标必填 目标 与至少一个锚词(2 至 8 字),行键不超过 16 字;地点簿行键不超过 16 字,
// 类型必选,重要度缺省 普通;势力簿行键不超过 30 字,状态缺省 存续 → 一批 set(锚词逐项 add)
export function encodeNewRow({ module, key, fields = {}, rows = null } = {}) {
  const def = getModuleDef(module);
  if (!def?.isModule) return fail("未知的簿册");
  const ke = validateRowKey(key, { module, rows });
  if (ke) return fail(ke);
  const k = trimStr(key);
  const errors = [];
  const ops = [];
  const text = (f, { required = false } = {}) => {
    const t = trimStr(fields[f]);
    const max = fieldMax(module, f);
    if (!t) {
      if (required) errors.push(`${f}必填`);
      return;
    }
    if (Number.isFinite(max) && cpLen(t) > max) {
      errors.push(`${f}不超过 ${max} 字`);
      return;
    }
    ops.push(userOp("set", [module, k, f], t));
  };
  const choose = (f, dflt, { required = false } = {}) => {
    const meta = def.fields[f];
    const raw = trimStr(fields[f]);
    const v = raw && raw !== ENUM_NONE && raw !== ENUM_KEEP ? raw : dflt;
    if (!v) {
      if (required) errors.push(`${f}必选`);
      return;
    }
    const r = normalizeEnum(meta, v);
    if (!r.ok) {
      errors.push(`${f}只能取 ${(meta?.values || []).join("、")} 之一`);
      return;
    }
    ops.push(userOp("set", [module, k, f], r.value));
  };
  if (module === GOAL) {
    text("目标", { required: true });
    text("进展");
    const anchors = listOf(fields.锚词)
      .map((a) => trimStr(a))
      .filter(Boolean);
    const seen = new Set();
    for (const a of anchors) {
      if (!anchorLengthOk(a)) errors.push(`锚词每项 ${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字(「${a}」为 ${cpLen(anchorKey(a))} 字)`);
      const ak = anchorKey(a);
      if (seen.has(ak)) errors.push(`锚词「${a}」重复了`);
      seen.add(ak);
    }
    if (!anchors.length) errors.push(`至少填一个锚词(${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字)`);
    if (anchors.length > GOAL_CONST.ANCHOR_COUNT_MAX) errors.push(`锚词至多 ${GOAL_CONST.ANCHOR_COUNT_MAX} 个`);
    if (!errors.length) for (const a of anchors) ops.push(userOp("add", [module, k, "锚词"], a));
  } else if (module === PLACE) {
    text("所属");
    choose("类型", null, { required: true });
    text("描述");
    choose("重要度", def.fields.重要度?.default ?? "普通");
  } else if (module === FACTION) {
    text("描述");
    text("领袖");
    text("据点");
    choose("状态", def.fields.状态?.default ?? "存续");
  } else {
    return fail("这个簿册不能在面板新建行");
  }
  if (errors.length) return makeResult({ errors: [...new Set(errors)] });
  return makeResult({ ops });
}

// 改名 → rename 变更行;角色可选把旧名加入别称(面板缺省勾选),簿册行没有别称
export function encodeRename({ root, from, to, addAlias = true, view = null, userNames = [] } = {}) {
  const def = getModuleDef(root);
  if (!def || def.kind !== "entity_dict" || root === SHEET_ROOT) return fail("这个区不能改名");
  const f = String(from ?? "");
  const t = trimStr(to);
  if (!t) return fail("新名称不能为空");
  if (t === f) return fail("新名称与原名相同");
  const isChar = CHAR_GROUPS.includes(root);
  const e = isChar
    ? validateEntityName(t, { view, userNames, self: f, max: def.entityKey?.uiMax ?? 40 })
    : validateRowKey(t, { module: root, rows: view?.[root] ?? null, self: f });
  if (e) return fail(e);
  return makeResult({ ops: [userOp("rename", [root, f], { to: t, addAlias: isChar ? addAlias !== false : false })] });
}

// 删除条目:角色的缺省动作是标记永久退场(set 在场追踪.状态);彻底删除为 del 并带确认标记;
// 角色档案整个删除同样要确认;簿册行删除直接 del(进淘汰记录,可恢复)
export function encodeDeleteEntity({ root, key, mode = "purge" } = {}) {
  if (CHAR_GROUPS.includes(root) && mode === "retire") {
    return makeResult({ ops: [userOp("set", [root, key, "在场追踪", "状态"], "永久退场")] });
  }
  const op = userOp("del", [root, key]);
  if (CHAR_GROUPS.includes(root)) {
    return makeResult({ ops: [op], confirms: [{ code: "purge", text: `彻底删除「${key}」:该角色的锁与本楼手改一并清除,可撤销`, flag: [op] }] });
  }
  if (root === SHEET_ROOT) {
    return makeResult({ ops: [op], confirms: [{ code: "purge", text: `删除「${key}」的整个角色档案,可撤销`, flag: [op] }] });
  }
  return makeResult({ ops: [op] });
}

// 锁对话框的元操作:until_round = 当前轮次 + N,留空为永久(D7 七-乙(二)4)
export function encodeLockMeta({ action = "lock", pathKey, scope = "field", round = null, rounds = "" } = {}) {
  if (typeof pathKey !== "string" || !pathKey) return { ok: false, error: "路径不合规", metaOp: null };
  if (action === "unlock") return { ok: true, error: null, metaOp: { kind: "unlock", k: pathKey, scope, until_round: null } };
  const r = String(rounds ?? "")
    .normalize("NFKC")
    .trim();
  let until = null;
  if (r) {
    const n = Number(r);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: "到期轮数要填正整数,留空为永久", metaOp: null };
    if (!Number.isFinite(round)) return { ok: false, error: "本楼没有轮次,只能永久锁定", metaOp: null };
    until = round + n;
  }
  return { ok: true, error: null, metaOp: { kind: action === "expiry" ? "lock_expiry" : "lock", k: pathKey, scope, until_round: until } };
}

// 一条 set 写的是不是该字段的缺省值(新建条目与新建行里表单缺省填上的 在场追踪.状态、状态、重要度 之类)
function isDefaultFill(op) {
  if (!op || op.kind !== "set" || op.item || !Array.isArray(op.segs)) return false;
  const def = getModuleDef(op.segs[0]);
  if (!def) return false;
  const at = def.kind === "entity_dict" ? 2 : 1;
  const meta = getFieldMeta(op.segs[0], null, op.segs[at], op.segs[at + 1] ?? null);
  if (!meta || meta.default === undefined || meta.default === "") return false;
  if (meta.type === "enum") {
    const a = normalizeEnum(meta, op.value);
    const b = normalizeEnum(meta, meta.default);
    return a.ok && b.ok && a.value === b.value;
  }
  return fold(op.value) === fold(meta.default);
}

// 手改后自动锁定(status.panel.auto_lock_on_edit,缺省关):给本批写入的字段各加一把永久字段锁。
// 删除与改名不加;列表项的改动锁整个列表字段;不可锁的模块(近期目标)跳过;已锁的不重复。
// skipDefaults(新建角色、新建行):表单缺省填上的值不锁,否则副模型从此改不了新角色的在场状态、标不了势力覆灭
export function autoLockMetaOps(ops, { locks = {}, skipDefaults = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const op of ops || []) {
    if (!op || op.kind === "del" || op.kind === "rename" || !Array.isArray(op.segs) || !op.segs.length) continue;
    if (skipDefaults && isDefaultFill(op)) continue;
    const def = getModuleDef(op.segs[0]);
    if (!def || def.lockable === false || def.kind === "compat") continue;
    const segs = op.item ? op.segs.slice(0, op.item.atSeg + 1) : op.segs;
    const k = encodePathKey(segs);
    if (seen.has(k) || (isPlainObject(locks) && Object.hasOwn(locks, k))) continue;
    seen.add(k);
    out.push({ kind: "lock", k, scope: "field", until_round: null });
  }
  return out;
}

// ================================================================== 控件(DOM)

const EDIT_CSS = `
.gp-edit { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.gp-edit-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.gp-edit-label { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 0.9em; color: var(--gp-accent2); }
.gp-edit-count { margin-left: auto; font-size: 0.8em; color: var(--gp-muted); font-variant-numeric: tabular-nums; }
.gp-edit-count[data-over="1"] { color: #ef4444; }
.gp-edit-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.gp-edit-row > .gp-input, .gp-edit-row > .gp-select { flex: 1 1 8em; min-width: 0; width: auto; }
.gp-edit-items { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.gp-edit-item { display: flex; align-items: center; gap: 6px; min-width: 0; }
.gp-edit-item > .gp-input { flex: 1 1 auto; min-width: 0; width: auto; }
.gp-edit-item[data-deleted="1"] > .gp-input { text-decoration: line-through; opacity: 0.55; }
.gp-edit-sub { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border: 1px dashed var(--gp-line); border-radius: 8px; }
.gp-edit-sub[data-deleted="1"] { opacity: 0.55; }
.gp-edit-ro { font-size: 0.86em; color: var(--gp-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-edit-seg { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--gp-card-border); border-radius: 8px; }
.gp-edit-seg > .gp-btn[aria-pressed="true"] { border-color: var(--gp-accent); color: var(--gp-accent); }
.gp-edit-group { margin-top: 4px; }
.gp-edit-group > summary { font-size: 0.86em; }
`;

let cssAdded = false;
export function ensureEditCss() {
  if (cssAdded) return;
  cssAdded = true;
  try {
    addSharedCss(EDIT_CSS);
  } catch (_e) {
    /* 没有共享样式表时控件照常可用 */
  }
}

// 输入登记:草稿快照与恢复、改动通知(编辑框有输入即续期倒计时)
export function createForm() {
  const inputs = new Map();
  const hooks = new Map();
  const listeners = new Set();
  let dirty = false;
  const notify = () => {
    dirty = true;
    for (const fn of listeners) {
      try {
        fn();
      } catch (_e) {
        /* 通知失败不影响输入 */
      }
    }
  };
  const form = {
    reg(key, el, prop = "value") {
      inputs.set(key, { el, prop });
      el.addEventListener?.("input", notify);
      el.addEventListener?.("change", notify);
      return el;
    },
    // 动态行(新增项)要先按草稿建好行再填值:控件登记 {get, set}
    hook(key, get, set) {
      hooks.set(key, { get, set });
    },
    snapshot() {
      const values = {};
      for (const [k, { el, prop }] of inputs) values[k] = el[prop];
      const extra = {};
      for (const [k, hk] of hooks) {
        try {
          extra[k] = hk.get();
        } catch (_e) {
          /* 取不到就不存 */
        }
      }
      return { values, extra };
    },
    restore(snap) {
      if (!snap || typeof snap !== "object") return;
      for (const [k, v] of Object.entries(snap.extra || {})) {
        const hk = hooks.get(k);
        if (hk) {
          try {
            hk.set(v);
          } catch (_e) {
            /* 恢复失败保留当前 */
          }
        }
      }
      for (const [k, v] of Object.entries(snap.values || {})) {
        const r = inputs.get(k);
        if (r) r.el[r.prop] = v;
      }
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    touch: notify,
    dirty: () => dirty,
    scope(prefix) {
      const p = `${prefix}/`;
      return {
        ...form,
        reg: (key, el, prop) => form.reg(p + key, el, prop),
        hook: (key, get, set) => form.hook(p + key, get, set),
        scope: (sub) => form.scope(p + sub),
      };
    },
  };
  return form;
}

function btn(text, onClick, { iconName = null, tone = null, entry = null, pressed = null, small = true } = {}) {
  return h(
    "button",
    {
      class: ["gp-btn", small ? "gp-btn-small" : null, tone === "danger" ? "gp-btn-danger" : null],
      type: "button",
      "aria-pressed": pressed === null ? null : pressed ? "true" : "false",
      dataset: { gpEntry: entry || undefined },
      onclick: (e) => onClick?.(e),
    },
    iconName ? icon(iconName) : null,
    text,
  );
}

function counterFor(input, max) {
  if (!Number.isFinite(max)) return null;
  const el = h("span", { class: "gp-edit-count", "aria-live": "polite" });
  const upd = () => {
    const n = cpLen(input.value ?? "");
    el.textContent = `${n} / ${max}`;
    if (n > max) el.setAttribute("data-over", "1");
    else el.removeAttribute("data-over");
  };
  input.addEventListener?.("input", upd);
  upd();
  return el;
}

// 多行文本框随内容增高
function autoGrow(ta) {
  const fit = () => {
    try {
      if (typeof ta.scrollHeight !== "number" || !ta.style) return;
      ta.style.setProperty("height", "auto");
      ta.style.setProperty("height", `${Math.min(ta.scrollHeight + 2, 480)}px`);
    } catch (_e) {
      /* 布局不可用时保持缺省高度 */
    }
  };
  ta.addEventListener?.("input", fit);
  return ta;
}

function textArea(value, { rows = 3, input = "text", placeholder = null } = {}) {
  return autoGrow(h("textarea", { class: "gp-textarea", rows: String(rows), placeholder, value: value ?? "", dataset: { gpInput: input } }));
}

function lineInput(value, { input = "text", placeholder = null, inputmode = null } = {}) {
  return h("input", { class: "gp-input", type: "text", value: value ?? "", placeholder, inputmode, dataset: { gpInput: input } });
}

function fieldBox(label, body, { counter = null, hint = null, field = null, kind = null } = {}) {
  return h(
    "div",
    { class: "gp-edit-field", dataset: { gpField: field ?? undefined, gpEdit: kind ?? undefined } },
    h("div", { class: "gp-edit-label" }, h("span", {}, label), counter),
    ...(Array.isArray(body) ? body : [body]),
    hint ? h("div", { class: "gp-hint" }, hint) : null,
  );
}

// 封闭取值下拉:当前值归不进封闭集时首项为"<原值>(待核对)";允许缺失的字段有"未填";缺失且不允许缺失时
// 首项为不写入的占位"(未填)"
export function enumOptions(meta, current) {
  const values = Array.isArray(meta?.values) ? meta.values : [];
  const opts = [];
  let selected = "";
  const blank = isBlankValue(current);
  if (!blank) {
    const r = normalizeEnum(meta, current);
    if (r.ok) selected = r.value;
    else {
      opts.push({ value: ENUM_KEEP, label: `${textOf(current)}(待核对)` });
      selected = ENUM_KEEP;
    }
  }
  if (enumAllowsMissing(meta)) {
    opts.push({ value: ENUM_NONE, label: "未填" });
    if (blank) selected = ENUM_NONE;
  } else if (blank) {
    opts.push({ value: "", label: "(未填)" });
    selected = "";
  }
  for (const v of values) opts.push({ value: v, label: v });
  return { options: opts, selected };
}

function selectEl(options, selected, { input = "enum" } = {}) {
  return h(
    "select",
    { class: "gp-select", value: selected, dataset: { gpInput: input } },
    ...options.map((o) => h("option", { value: o.value, disabled: o.disabled ? true : null }, o.label)),
  );
}

function readOnlyLine(label, value) {
  return h("div", { class: "gp-edit-ro" }, `${label}:${textOf(value) || "(空)"}`);
}

// Control = {kind, el, collect() → Result, focus()}
function control(kind, el, collect, focusEl = null) {
  return {
    kind,
    el,
    collect,
    focus: () => {
      try {
        focusEl?.focus?.({ preventScroll: true });
      } catch (_e) {
        /* 无法聚焦 */
      }
    },
  };
}

// ---- text ----
export function buildTextControl({ segs, meta = null, value, label = null, form = createForm(), key = "text", rows = 3 }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const ta = form.reg(key, textArea(textOf(stripStamp(value, meta)), { rows, input: "text" }));
  const hint = meta?.protectedDelete === "field" ? "清空后保存即删除(受保护,需二次确认)" : "清空后保存即删除";
  const el = fieldBox(name, ta, { counter: counterFor(ta, meta?.maxLen), hint, field: lastSeg(segs), kind: "text" });
  return control("text", el, () => encodeText({ segs, meta, oldValue: value, text: ta.value, label: name }), ta);
}

// ---- text_append(衣柜)----
export function buildAppendControl({ segs, meta = null, value, label = null, form = createForm(), key = "append", mode = "append" }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const old = textOf(value);
  const items = old
    .split(/[；;、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const list = h("div", { class: "gp-wardrobe" }, ...items.map((s) => h("span", { class: "gp-tag" }, s)));
  const appendIn = form.reg(`${key}/add`, lineInput("", { input: "append", placeholder: "追加一套(单行)" }));
  const fullIn = form.reg(`${key}/full`, textArea(old, { rows: 4, input: "full" }));
  const modeHolder = { v: mode === "full" ? "full" : "append" };
  const appendBox = h("div", { class: "gp-edit-row", dataset: { gpMode: "append" } }, appendIn);
  const fullBox = h("div", { class: "gp-col", dataset: { gpMode: "full" } }, fullIn, h("div", { class: "gp-hint" }, "新内容不包含原有内容时会先确认;清空后保存即删除(受保护,需二次确认)"));
  const modeBtns = {};
  const setMode = (m) => {
    modeHolder.v = m;
    if (m === "append") {
      appendBox.removeAttribute("hidden");
      fullBox.setAttribute("hidden", "");
    } else {
      fullBox.removeAttribute("hidden");
      appendBox.setAttribute("hidden", "");
    }
    for (const [k, b] of Object.entries(modeBtns)) b.setAttribute("aria-pressed", k === m ? "true" : "false");
  };
  modeBtns.append = btn("追加一套", () => setMode("append"), { entry: "mode-append", pressed: modeHolder.v === "append" });
  modeBtns.full = btn("编辑全文", () => setMode("full"), { entry: "mode-full", pressed: modeHolder.v === "full" });
  form.hook(`${key}/mode`, () => modeHolder.v, (m) => setMode(m === "full" ? "full" : "append"));
  setMode(modeHolder.v);
  const el = fieldBox(name, [list, h("div", { class: "gp-edit-seg" }, modeBtns.append, modeBtns.full), appendBox, fullBox], { field: lastSeg(segs), kind: "text_append" });
  return control(
    "text_append",
    el,
    () => {
      if (modeHolder.v === "full") return encodeAppend({ segs, meta, oldValue: value, mode: "full", text: fullIn.value, label: name });
      if (!trimStr(appendIn.value)) return makeResult();
      return encodeAppend({ segs, meta, oldValue: value, mode: "append", text: appendIn.value, label: name });
    },
    modeHolder.v === "full" ? fullIn : appendIn,
  );
}

// ---- list_text ----
// only:"add"(只新增)、{ref}(只改这一项)或 null(整列:逐项编辑、删项、新增、整列删除)
export function buildListControl({ listSegs, meta = null, list, label = null, form = createForm(), key = "list", only = null }) {
  ensureEditCss();
  const name = label || lastSeg(listSegs);
  const cur = listOf(list);
  const refs = itemRefs(cur);
  const anchors = isAnchorList(listSegs);
  const rows = [];
  const ul = h("ul", { class: "gp-edit-items" });
  const onlyRef = only && typeof only === "object" ? String(only.ref ?? "") : null;
  if (only !== "add") {
    for (const r of refs) {
      if (onlyRef !== null && r.ref !== onlyRef) continue;
      const input = form.reg(`${key}/item:${r.ref}`, lineInput(textOf(cur[r.index]), { input: `item:${r.ref}` }));
      const li = h("li", { class: "gp-edit-item", dataset: { gpRef: r.ref } }, input);
      let delBox = null;
      if (onlyRef === null) {
        delBox = form.reg(`${key}/del:${r.ref}`, h("input", { type: "checkbox", checked: false, dataset: { gpInput: `del:${r.ref}` } }), "checked");
        delBox.addEventListener?.("change", () => li.setAttribute("data-deleted", delBox.checked ? "1" : "0"));
        li.appendChild(h("label", { class: "gp-check gp-small" }, delBox, "删除"));
      }
      // 预填值取输入框建好后读回的那一份(浏览器会剥掉换行):与它相同就是没改
      rows.push({ ref: r.ref, input, delBox, initial: input.value });
      ul.appendChild(li);
    }
  }
  const newRows = [];
  const newBox = h("div", { class: "gp-col" });
  const addNewRow = () => {
    const i = newRows.length;
    const input = form.reg(`${key}/new:${i}`, lineInput("", { input: `new:${i}`, placeholder: "新增一项" }));
    newRows.push(input);
    newBox.appendChild(h("div", { class: "gp-edit-item", dataset: { gpNew: String(i) } }, input));
    return input;
  };
  let deleteAll = null;
  const parts = [ul];
  if (onlyRef === null) {
    addNewRow();
    parts.push(newBox, btn("再加一项", () => addNewRow().focus?.(), { iconName: "plus", entry: "list-more" }));
    form.hook(`${key}/newRows`, () => newRows.length, (n) => {
      while (newRows.length < Math.min(Number(n) || 0, 20)) addNewRow();
    });
    if (only !== "add" && cur.length && !anchors) {
      deleteAll = form.reg(`${key}/deleteAll`, h("input", { type: "checkbox", checked: false, dataset: { gpInput: "deleteAll" } }), "checked");
      const note = meta?.protectedDelete === "whole" ? "(受保护,需二次确认)" : "";
      parts.push(h("label", { class: "gp-check gp-small", dataset: { gpEntry: "delete-all" } }, deleteAll, `删除整列${note}`));
    }
  }
  const hint = anchors ? `锚词 ${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字,共 1 至 ${GOAL_CONST.ANCHOR_COUNT_MAX} 个` : Number.isFinite(meta?.itemMaxLen) ? `每项不超过 ${meta.itemMaxLen} 字` : null;
  const el = fieldBox(name, parts, { hint, field: lastSeg(listSegs), kind: "list_text" });
  const collect = () =>
    encodeListText({
      listSegs,
      meta,
      list: cur,
      edits: rows.filter((r) => r.input.value !== r.initial).map((r) => ({ ref: r.ref, text: r.input.value })),
      deletes: rows.filter((r) => r.delBox?.checked).map((r) => r.ref),
      adds: newRows.map((x) => x.value),
      deleteAll: !!deleteAll?.checked,
      label: name,
    });
  return control("list_text", el, collect, rows[0]?.input ?? newRows[0] ?? null);
}

// ---- 债务方向(pattern to_pair)----
// 返回 {el, get, focusEl, changed}:changed() 为两格是否与预填不同(预填取输入框建好后读回的值)
export function buildToPairControl({ value, form = createForm(), key = "dir", entityName = null }) {
  ensureEditCss();
  const cur = splitToPair(value);
  const subj = form.reg(`${key}/subject`, lineInput(cur.ok ? cur.subject : "", { input: "subject", placeholder: "主体" }));
  const obj = form.reg(`${key}/object`, lineInput(cur.ok ? cur.object : "", { input: "object", placeholder: "对象" }));
  const initial = { subject: subj.value, object: obj.value };
  const quick = (which) => () => {
    const other = which === "object" ? subj : obj;
    const mine = which === "object" ? obj : subj;
    mine.value = "user";
    if (!trimStr(other.value) && entityName) other.value = entityName;
    form.touch();
  };
  const el = h(
    "div",
    { class: "gp-col", dataset: { gpEdit: "to_pair" } },
    h("div", { class: "gp-edit-row" }, subj, h("span", { class: "gp-muted" }, "→"), obj),
    h(
      "div",
      { class: "gp-edit-row" },
      btn("对象为 user", quick("object"), { entry: "pair-object-user" }),
      btn("主体为 user", quick("subject"), { entry: "pair-subject-user" }),
      !cur.ok && cur.raw ? h("span", { class: "gp-hint" }, `原值「${cur.raw}」不是 主体_to_对象 的形式,请重填`) : null,
    ),
  );
  return {
    el,
    get: () => ({ subject: subj.value, object: obj.value }),
    changed: () => subj.value !== initial.subject || obj.value !== initial.object,
    focusEl: subj,
  };
}

// ---- list_obj(债务)----
// only:"add"(新增一项)、{ref}(只改这一项)或 null(整列:逐项改、删、新增)
export function buildDebtControl({ listSegs, meta = null, list, label = null, form = createForm(), key = "debt", only = null, entityName = null }) {
  ensureEditCss();
  const name = label || lastSeg(listSegs);
  const cur = listOf(list);
  const refs = itemRefs(cur);
  const natureMeta = isPlainObject(meta?.sub) ? meta.sub.性质 : null;
  const onlyRef = only && typeof only === "object" ? String(only.ref ?? "") : null;
  const itemRows = [];
  const box = h("div", { class: "gp-col" });
  const subForm = (prefix, item, { isNew }) => {
    const v = isPlainObject(item) ? item : {};
    const content = form.reg(`${prefix}/内容`, lineInput(textOf(v.内容), { input: "内容", placeholder: "内容(必填)" }));
    const dir = buildToPairControl({ value: v.方向, form, key: `${prefix}/方向`, entityName });
    const eo = enumOptions(natureMeta, isNew ? undefined : v.性质);
    const natureOpts = isNew ? [{ value: "", label: "(不填,缺省 其他)" }, ...eo.options.filter((o) => o.value !== "" && o.value !== ENUM_NONE)] : eo.options;
    const nature = form.reg(`${prefix}/性质`, selectEl(natureOpts, isNew ? "" : eo.selected, { input: "性质" }));
    const kids = [
      h("div", { class: "gp-edit-label" }, "内容"),
      content,
      h("div", { class: "gp-edit-label" }, "方向"),
      dir.el,
      h("div", { class: "gp-edit-label" }, "性质"),
      nature,
    ];
    if (!isNew && !isBlankValue(v.发生时间)) kids.push(readOnlyLine("发生时间(系统记录,只读)", v.发生时间));
    // 预填值取输入框建好后读回的那一份:与它相同的子字段不交给编码,没动过的旧值不产出变更、不做校验
    const init = { content: content.value, nature: nature.value };
    const changedSubs = () => {
      const subs = {};
      if (content.value !== init.content) subs.内容 = content.value;
      if (dir.changed()) subs.方向 = dir.get();
      if (nature.value !== init.nature) subs.性质 = nature.value;
      return subs;
    };
    return { kids, content, dir, nature, changedSubs };
  };
  if (only !== "add") {
    for (const r of refs) {
      if (onlyRef !== null && r.ref !== onlyRef) continue;
      const item = cur[r.index];
      // 旧写法的项(不是对象):没有子字段可改,只显示原文,整列编辑时可以删除
      const sf = isPlainObject(item) ? subForm(`${key}/item:${r.ref}`, item, { isNew: false }) : null;
      const card = sf
        ? h("div", { class: "gp-edit-sub", dataset: { gpRef: r.ref } }, ...sf.kids)
        : h("div", { class: "gp-edit-sub", dataset: { gpRef: r.ref, gpLegacy: "1" } }, readOnlyLine("旧写法(不是 内容、方向、性质 的形式),只能删除", item));
      let delBox = null;
      if (onlyRef === null) {
        delBox = form.reg(`${key}/del:${r.ref}`, h("input", { type: "checkbox", checked: false, dataset: { gpInput: `del:${r.ref}` } }), "checked");
        delBox.addEventListener?.("change", () => card.setAttribute("data-deleted", delBox.checked ? "1" : "0"));
        card.appendChild(h("label", { class: "gp-check gp-small" }, delBox, "删除本项"));
      }
      itemRows.push({ ref: r.ref, sf, delBox });
      box.appendChild(card);
    }
  }
  const newRows = [];
  const newBox = h("div", { class: "gp-col" });
  const addNewRow = () => {
    const i = newRows.length;
    const sf = subForm(`${key}/new:${i}`, null, { isNew: true });
    newRows.push(sf);
    newBox.appendChild(h("div", { class: "gp-edit-sub", dataset: { gpNew: String(i) } }, h("div", { class: "gp-small gp-muted" }, "新增一项"), ...sf.kids));
    return sf;
  };
  const parts = [box];
  if (onlyRef === null) {
    if (only === "add" || !refs.length) addNewRow();
    parts.push(newBox, btn(only === "add" ? "再加一项" : "新增一项", () => addNewRow().content.focus?.(), { iconName: "plus", entry: "debt-more" }));
    form.hook(`${key}/newRows`, () => newRows.length, (n) => {
      while (newRows.length < Math.min(Number(n) || 0, 20)) addNewRow();
    });
  }
  const el = fieldBox(name, parts, { hint: "发生时间由系统记录;删除单项不受保护", field: lastSeg(listSegs), kind: "list_obj" });
  const collect = () =>
    encodeDebt({
      listSegs,
      meta,
      list: cur,
      edits: itemRows
        .filter((r) => r.sf)
        .map((r) => ({ ref: r.ref, subs: r.sf.changedSubs() }))
        .filter((e) => Object.keys(e.subs).length),
      deletes: itemRows.filter((r) => r.delBox?.checked).map((r) => r.ref),
      adds: newRows.map((sf) => ({ 内容: sf.content.value, 方向: sf.dir.get(), 性质: sf.nature.value })),
      label: name,
    });
  return control("list_obj", el, collect, itemRows.find((r) => r.sf)?.sf.content ?? newRows[0]?.content ?? null);
}

// ---- enum ----
export function buildEnumControl({ segs, meta, value, label = null, form = createForm(), key = "enum" }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const eo = enumOptions(meta, value);
  const sel = form.reg(key, selectEl(eo.options, eo.selected, { input: "enum" }));
  const hint = eo.selected === ENUM_KEEP ? "当前取值不在封闭集里,需改选后才能保存" : null;
  const el = fieldBox(name, sel, { hint, field: lastSeg(segs), kind: "enum" });
  return control("enum", el, () => encodeEnum({ segs, meta, oldValue: value, choice: sel.value, label: name }), sel);
}

// ---- obj(在场追踪):状态下拉,上次在场时间、离场时长只读 ----
export function buildPresenceControl({ segs, meta, value, label = "在场状态", form = createForm(), key = "presence" }) {
  ensureEditCss();
  const stMeta = isPlainObject(meta?.sub) ? meta.sub.状态 : null;
  const v = isPlainObject(value) ? value : {};
  const eo = enumOptions(stMeta, v.状态);
  const sel = form.reg(key, selectEl(eo.options, eo.selected, { input: "presence" }));
  const ro = [];
  if (!isBlankValue(v.上次在场时间)) ro.push(readOnlyLine("上次在场时间", v.上次在场时间));
  if (!isBlankValue(v.离场时长)) ro.push(readOnlyLine("离场时长", v.离场时长));
  const hint = eo.selected === ENUM_KEEP ? "当前取值不在封闭集里,需改选后才能保存" : null;
  const el = fieldBox(label, [sel, ...ro], { hint, field: lastSeg(segs), kind: "obj" });
  return control("obj", el, () => encodeEnum({ segs: [...segs, "状态"], meta: stMeta, oldValue: v.状态, choice: sel.value, label }), sel);
}

// ---- time ----
export function buildTimeControl({ segs, value, label = null, form = createForm(), key = "time", timelineTime = null }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const input = form.reg(key, lineInput(textOf(value), { input: "time", placeholder: "YYYY/MM/DD HH:MM", inputmode: "numeric" }));
  // 失焦时归一全角数字与分隔符
  input.addEventListener?.("blur", () => {
    const r = normalizeTime(input.value);
    if (r.ok && r.value !== input.value) input.value = r.value;
  });
  const extra = timelineTime
    ? btn(
        "用正文时间轴时刻",
        () => {
          input.value = timelineTime;
          form.touch();
        },
        { iconName: "clock", entry: "use-timeline" },
      )
    : null;
  const el = fieldBox(name, h("div", { class: "gp-edit-row" }, input, extra), { hint: "格式 YYYY/MM/DD HH:MM", field: lastSeg(segs), kind: "time" });
  return control("time", el, () => encodeTime({ segs, oldValue: value, text: input.value, label: name }), input);
}

// ---- number_or_text(持有金钱)----
export function buildNumberControl({ segs, value, label = null, form = createForm(), key = "number" }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const input = form.reg(`${key}/text`, lineInput(textOf(value), { input: "text" }));
  const parts = [input];
  let addIn = null;
  let subIn = null;
  if (isPureNumber(value)) {
    addIn = form.reg(`${key}/add`, lineInput("", { input: "add", placeholder: "增加", inputmode: "decimal" }));
    subIn = form.reg(`${key}/sub`, lineInput("", { input: "sub", placeholder: "减少", inputmode: "decimal" }));
    parts.push(h("div", { class: "gp-edit-row" }, h("span", { class: "gp-small gp-muted" }, "或"), addIn, subIn));
  }
  const el = fieldBox(name, parts, { hint: addIn ? "直接改写与增减只能选一种" : "当前值不是纯数字,只能直接改写", field: lastSeg(segs), kind: "number_or_text" });
  return control(
    "number_or_text",
    el,
    () => encodeNumberOrText({ segs, oldValue: value, text: input.value, add: addIn?.value ?? "", sub: subIn?.value ?? "", label: name }),
    input,
  );
}

// ---- open_text(角色档案某标签)----
export function buildSheetLabelControl({ name, label, value, form = createForm(), key = "sheet" }) {
  ensureEditCss();
  const ta = form.reg(key, textArea(textOf(value), { rows: 3, input: "text" }));
  const el = fieldBox(label, ta, { counter: counterFor(ta, sheetMaxLen()), hint: "清空后保存即删除该标签(需二次确认)", field: label, kind: "open_text" });
  return control("open_text", el, () => encodeSheetLabel({ name, label, oldValue: value, text: ta.value }), ta);
}

// ---- 新增档案标签 ----
export function buildNewSheetLabelControl({ name, existing = [], form = createForm(), key = "newlabel" }) {
  ensureEditCss();
  const labelIn = form.reg(`${key}/label`, lineInput("", { input: "label", placeholder: "标签名(不超过 20 字)" }));
  const ta = form.reg(`${key}/text`, textArea("", { rows: 3, input: "text", placeholder: "内容" }));
  const el = fieldBox("新增标签", [labelIn, ta], { hint: "标签名不以下划线开头、不与已有标签重名", kind: "new_label" });
  return control(
    "new_label",
    el,
    () => {
      if (!trimStr(labelIn.value) && !trimStr(ta.value)) return makeResult();
      return encodeNewSheetLabel({ name, label: labelIn.value, text: ta.value, existing });
    },
    labelIn,
  );
}

// ---- 只读(系统与派生字段、字段表之外的旧字段)----
function buildReadonlyControl({ segs, value, label = null, reason = "只读字段,不能在面板编辑" }) {
  ensureEditCss();
  const name = label || lastSeg(segs);
  const el = fieldBox(name, readOnlyLine("当前值", value), { hint: reason, field: lastSeg(segs), kind: "readonly" });
  return control("readonly", el, () => makeResult({ hint: reason }), null);
}

// buildFieldControl(spec):按 FieldMeta.type 分派。spec = {root, entity, field, sub, meta, value, list, item, intent,
// form, key, label, timelineTime, entityName}。item 为 {ref} 时只改那一项;intent "add" 为新增一项,"append" 为追加一套
export function buildFieldControl(spec) {
  const { root, entity = null, field, sub = null, meta = null, value, intent = null, form = createForm(), key = field ?? "f" } = spec;
  const label = spec.label ?? (sub ? `${field} › ${sub}` : field);
  const segs = segsOf(root, entity, field, sub);
  if (!meta) return buildReadonlyControl({ segs, value, label, reason: "字段表之外的旧字段只读;可在工具页清理废弃字段" });
  if (isSystemField(meta) && meta.userEditable !== true) return buildReadonlyControl({ segs, value, label, reason: "系统字段由代码维护,只读" });
  const listSegs = segsOf(root, entity, field);
  const ref = spec.item ? { ref: spec.item.id ?? spec.item.ref } : null;
  switch (meta.type) {
    case "text":
      return buildTextControl({ segs, meta, value, label, form, key });
    case "text_append":
      return buildAppendControl({ segs, meta, value, label, form, key, mode: intent === "append" || intent === "add" ? "append" : "full" });
    case "list_text":
      return buildListControl({ listSegs, meta, list: spec.list ?? value, label, form, key, only: intent === "add" ? "add" : ref });
    case "list_obj":
      return buildDebtControl({ listSegs, meta, list: spec.list ?? value, label, form, key, only: intent === "add" ? "add" : ref, entityName: spec.entityName ?? entity });
    case "obj":
      return buildPresenceControl({ segs, meta, value, label: spec.label ?? "在场状态", form, key });
    case "enum":
      return buildEnumControl({ segs, meta, value, label, form, key });
    case "pattern": {
      const pair = buildToPairControl({ value, form, key, entityName: spec.entityName ?? entity });
      const el = fieldBox(label, pair.el, { field: lastSeg(segs), kind: "pattern" });
      return control(
        "pattern",
        el,
        () => {
          // 两格没动(或与旧方向归一后相同)就是没改,旧值写法不对、一侧超长也不拦
          const got = pair.get();
          if (!pair.changed() || samePair(value, got.subject, got.object)) return makeResult();
          const r = encodeToPair(got);
          if (!r.ok) return fail(r.error);
          return makeResult({ ops: [userOp("set", segs, r.value)] });
        },
        pair.focusEl,
      );
    }
    case "time":
      return buildTimeControl({ segs, value, label, form, key, timelineTime: spec.timelineTime ?? null });
    case "number_or_text":
      return buildNumberControl({ segs, value, label, form, key });
    case "open_text":
      return buildSheetLabelControl({ name: entity, label: field, value, form, key });
    default:
      return buildReadonlyControl({ segs, value, label });
  }
}

// ================================================================== 条目级编辑器

// 多个字段控件合成一个(一个编辑会话的全部变更为一批)
function composite(kind, el, parts, focusEl = null) {
  return control(kind, el, () => mergeResults(parts.map((p) => ({ label: p.label, result: p.ctl.collect() }))), focusEl ?? parts[0]?.ctl ?? null);
}

// 角色卡片"编辑"(各字段进入编辑):字段表(含 tolerated 中已有值的)逐字段给控件;系统字段、另一组专有
// 字段与字段表之外的旧字段不给控件;NSFW 两项收进默认折叠的分组
const NSFW_FIELDS = Object.freeze(["NSFW癖好", "NSFW经历"]);
export function buildEntityEditor({ group, name, entry, form = createForm(), timelineTime = null, nsfwCollapsed = true }) {
  ensureEditCss();
  const def = getModuleDef(group);
  const e = isPlainObject(entry) ? entry : {};
  const parts = [];
  const main = h("div", { class: "gp-edit" });
  const nsfwBox = h("div", { class: "gp-edit" });
  const order = Array.isArray(def?.viewOrder) ? def.viewOrder : Object.keys(def?.fields || {});
  for (const f of order) {
    const meta = def.fields[f] ?? def.toleratedMeta?.[f] ?? null;
    if (!meta || isSystemField(meta)) continue;
    if (meta.groupsOnly && !meta.groupsOnly.includes(group)) continue;
    if (meta.tolerated && isBlankValue(e[f])) continue;
    const ctl = buildFieldControl({ root: group, entity: name, field: f, meta, value: e[f], form: form.scope(f), key: "v", timelineTime, entityName: name, label: f === "在场追踪" ? "在场状态" : f });
    parts.push({ label: f === "在场追踪" ? "在场状态" : f, ctl });
    (NSFW_FIELDS.includes(f) ? nsfwBox : main).appendChild(ctl.el);
  }
  const known = new Set([...Object.keys(def?.fields || {}), ...Object.keys(def?.toleratedMeta || {})]);
  const legacy = Object.keys(e).filter((k) => !k.startsWith("_") && !known.has(k));
  const el = h(
    "div",
    { class: "gp-edit", dataset: { gpEdit: "entity", gpEntity: name } },
    main,
    nsfwBox.childNodes?.length ? h("details", { class: "gp-details gp-edit-group", open: nsfwCollapsed ? null : true }, h("summary", {}, "NSFW"), nsfwBox) : null,
    legacy.length ? h("div", { class: "gp-hint" }, `字段表之外的旧字段(${legacy.join("、")})只读,可在工具页清理`) : null,
  );
  return composite("entity", el, parts);
}

// 簿册行"编辑":按模块栏目逐字段给控件
export function buildRowEditor({ module, key, row, form = createForm() }) {
  ensureEditCss();
  const def = getModuleDef(module);
  const r = isPlainObject(row) ? row : {};
  const parts = [];
  const el = h("div", { class: "gp-edit", dataset: { gpEdit: "row", gpRow: key } });
  for (const f of Object.keys(def?.fields || {})) {
    const meta = def.fields[f];
    const ctl = buildFieldControl({ root: module, entity: key, field: f, meta, value: r[f], form: form.scope(f), key: "v", label: f });
    parts.push({ label: f, ctl });
    el.appendChild(ctl.el);
  }
  return composite("row", el, parts);
}

// 角色档案"编辑"(intent edit:逐标签改,另可新增)与"新增标签"(intent add)
export function buildSheetEditor({ name, sheet, form = createForm(), intent = "edit" }) {
  ensureEditCss();
  const s = isPlainObject(sheet) ? sheet : {};
  const labels = Object.keys(s).filter((k) => !k.startsWith("_"));
  const parts = [];
  const el = h("div", { class: "gp-edit", dataset: { gpEdit: "sheet", gpEntity: name } });
  if (intent !== "add") {
    for (const label of labels) {
      const ctl = buildSheetLabelControl({ name, label, value: s[label], form: form.scope(`label:${label}`), key: "v" });
      parts.push({ label, ctl });
      el.appendChild(ctl.el);
    }
  }
  const add = buildNewSheetLabelControl({ name, existing: labels, form: form.scope("new"), key: "v" });
  parts.push({ label: "新增标签", ctl: add });
  el.appendChild(add.el);
  return composite("sheet", el, parts, intent === "add" ? add : parts[0]?.ctl);
}

// ================================================================== 表单:新建、改名、删除

// 新建角色:先选组(女性角色 / 男性角色),再填姓名、基本设定、在场状态(缺省 在场)
export function buildNewEntityForm({ groups = CHAR_GROUPS, defaultGroup = null, view = null, userNames = [], form = createForm() } = {}) {
  ensureEditCss();
  const list = (Array.isArray(groups) && groups.length ? groups : CHAR_GROUPS).filter((g) => CHAR_GROUPS.includes(g));
  const group = form.reg("group", selectEl(list.map((g) => ({ value: g, label: g })), defaultGroup && list.includes(defaultGroup) ? defaultGroup : list[0], { input: "group" }));
  const name = form.reg("name", lineInput("", { input: "name", placeholder: "角色的正式姓名(不超过 40 字)" }));
  const check = h("div", { class: "gp-error-text", role: "alert", dataset: { gpNameCheck: "1" } });
  name.addEventListener?.("input", () => {
    const e = trimStr(name.value) ? validateEntityName(name.value, { view, userNames, max: getModuleDef(group.value)?.entityKey?.uiMax ?? 40 }) : null;
    check.textContent = e || "";
  });
  const base = form.reg("base", textArea("", { rows: 3, input: "base", placeholder: "基本设定(可空,空则记为待补)" }));
  const stMeta = getModuleDef(CHAR_GROUPS[0])?.fields?.在场追踪?.sub?.状态;
  const presence = form.reg("presence", selectEl((stMeta?.values || []).map((v) => ({ value: v, label: v })), stMeta?.default ?? "在场", { input: "presence" }));
  const el = h(
    "div",
    { class: "gp-edit", dataset: { gpEdit: "new_entity" } },
    fieldBox("分组", group, { kind: "group" }),
    fieldBox("姓名", [name, check], { hint: "不以下划线开头;不与现有角色或其唯一别称重名", kind: "name" }),
    fieldBox("基本设定", base, { counter: counterFor(base, getModuleDef(CHAR_GROUPS[0])?.fields?.基本设定?.maxLen), kind: "base" }),
    fieldBox("在场状态", presence, { kind: "presence" }),
  );
  return control("new_entity", el, () => encodeNewEntity({ group: group.value, name: name.value, base: base.value, presence: presence.value, view, userNames }), name);
}

// 新建簿册行:表单按模块栏目给控件
export function buildNewRowForm({ module, rows = null, form = createForm() } = {}) {
  ensureEditCss();
  const def = getModuleDef(module);
  const max = def?.entityKey?.uiMax ?? 16;
  const keyIn = form.reg("key", lineInput("", { input: "key", placeholder: `行键(不超过 ${max} 字)` }));
  const fields = {};
  const boxes = [fieldBox("行键", keyIn, { hint: "不以下划线开头、不与已有行重名", kind: "key" })];
  const textF = (f, { multiline = false, required = false } = {}) => {
    const m = def?.fields?.[f];
    const input = form.reg(f, multiline ? textArea("", { rows: 2, input: f }) : lineInput("", { input: f }));
    fields[f] = () => input.value;
    boxes.push(fieldBox(required ? `${f}(必填)` : f, input, { counter: counterFor(input, m?.maxLen), field: f, kind: "text" }));
  };
  const enumF = (f, { required = false } = {}) => {
    const m = def?.fields?.[f];
    const dflt = m?.default;
    const opts = (m?.values || []).map((v) => ({ value: v, label: v }));
    const sel = form.reg(f, selectEl(dflt === undefined ? [{ value: "", label: required ? "(请选择)" : "(不填)" }, ...opts] : opts, dflt ?? "", { input: f }));
    fields[f] = () => sel.value;
    boxes.push(fieldBox(required ? `${f}(必选)` : f, sel, { field: f, kind: "enum" }));
  };
  if (module === GOAL) {
    textF("目标", { required: true });
    textF("进展");
    const anchors = [];
    const anchorBox = h("div", { class: "gp-col" });
    for (let i = 0; i < GOAL_CONST.ANCHOR_COUNT_MAX; i++) {
      const input = form.reg(`锚词:${i}`, lineInput("", { input: `锚词:${i}`, placeholder: i === 0 ? "锚词(至少一个)" : "锚词(可空)" }));
      anchors.push(input);
      anchorBox.appendChild(input);
    }
    fields.锚词 = () => anchors.map((a) => a.value);
    boxes.push(fieldBox("锚词", anchorBox, { hint: `每项 ${GOAL_CONST.ANCHOR_MIN} 至 ${GOAL_CONST.ANCHOR_MAX} 字,1 至 ${GOAL_CONST.ANCHOR_COUNT_MAX} 个`, field: "锚词", kind: "list_text" }));
  } else if (module === PLACE) {
    textF("所属");
    enumF("类型", { required: true });
    textF("描述");
    enumF("重要度");
  } else if (module === FACTION) {
    textF("描述");
    textF("领袖");
    textF("据点");
    enumF("状态");
  }
  const el = h("div", { class: "gp-edit", dataset: { gpEdit: "new_row", gpModule: module } }, ...boxes);
  return control(
    "new_row",
    el,
    () => {
      const vals = {};
      for (const [f, get] of Object.entries(fields)) vals[f] = get();
      return encodeNewRow({ module, key: keyIn.value, fields: vals, rows });
    },
    keyIn,
  );
}

// 改名:新名按新建时的同样规则校验;角色另有"旧名加入别称"(缺省勾选)
export function buildRenameForm({ root, from, addAliasDefault = true, view = null, userNames = [], form = createForm() } = {}) {
  ensureEditCss();
  const isChar = CHAR_GROUPS.includes(root);
  const name = form.reg("name", lineInput(from ?? "", { input: "name", placeholder: "新名称" }));
  const parts = [fieldBox(`把「${from}」改名为`, name, { kind: "name" })];
  let alias = null;
  if (isChar) {
    alias = form.reg("alias", h("input", { type: "checkbox", checked: addAliasDefault !== false, dataset: { gpInput: "alias" } }), "checked");
    parts.push(h("label", { class: "gp-check", dataset: { gpEntry: "rename-alias" } }, alias, "旧名加入别称"));
  }
  const el = h("div", { class: "gp-edit", dataset: { gpEdit: "rename" } }, ...parts);
  return control("rename", el, () => encodeRename({ root, from, to: name.value, addAlias: alias ? !!alias.checked : false, view, userNames }), name);
}

// 本楼概览手改:不超过 40 字(D6 八 1);清空后保存即删除本楼概览
export function buildBriefControl({ value, max = 40, form = createForm() } = {}) {
  ensureEditCss();
  const ta = form.reg("brief", textArea(textOf(value), { rows: 2, input: "brief", placeholder: "一句话概览本轮剧情" }));
  const el = fieldBox("本楼概览", ta, { counter: counterFor(ta, max), hint: `不超过 ${max} 字;清空后保存即删除本楼概览`, kind: "brief" });
  return control(
    "brief",
    el,
    () => {
      const t = trimStr(ta.value).replace(/\s*[\r\n]+\s*/g, " ");
      if (cpLen(t) > max) return fail(`概览不超过 ${max} 字(现在 ${cpLen(t)} 字)`);
      if (fold(t) === fold(textOf(value))) return makeResult();
      return makeResult({ extra: { brief: t } });
    },
    ta,
  );
}

// 向后传播里的"删除这一项":勾上后新值为 null(各楼仍等于旧值的这一项一并删除)
function itemDeleteBox(form) {
  const box = form.reg("del", h("input", { type: "checkbox", checked: false, dataset: { gpInput: "del" } }), "checked");
  const el = h("label", { class: "gp-check", dataset: { gpEntry: "propagate-delete-item" } }, box, "删除这一项(各楼一并删除)");
  return { box, el };
}

// 向后传播的值编辑器:单个路径的新值(字段或列表项);整列用 buildListControl / buildDebtControl,
// 整个条目先选字段(panel_edit.propagateDialog)。返回 {el, read() → {ok, value, error, unchanged}};
// value 为 null 表示删除;unchanged 为输入与预填相同(没有改动,调用方不必预览)。
// 列表项另有"删除这一项";债务项没动的子字段原样带着(旧写法的方向不重新校验)
export function buildValueEditor({ meta, value, form = createForm(), label = "新值", item = false, entityName = null }) {
  ensureEditCss();
  const t = meta?.type;
  const same = { ok: true, value, unchanged: true };
  if (item && t === "list_obj") {
    const v = isPlainObject(value) ? value : {};
    const content = form.reg("内容", lineInput(textOf(v.内容), { input: "内容" }));
    const dir = buildToPairControl({ value: v.方向, form, key: "方向", entityName });
    const natureMeta = isPlainObject(meta?.sub) ? meta.sub.性质 : null;
    const eo = enumOptions(natureMeta, v.性质);
    const nature = form.reg("性质", selectEl(eo.options, eo.selected, { input: "性质" }));
    const init = { content: content.value, nature: nature.value };
    const del = itemDeleteBox(form);
    const contentMax = (isPlainObject(meta?.sub) ? meta.sub.内容?.maxLen : null) ?? 300;
    const el = h("div", { class: "gp-edit" }, fieldBox("内容", content), fieldBox("方向", dir.el), fieldBox("性质", nature), del.el);
    return {
      el,
      focusEl: content,
      read: () => {
        if (del.box.checked) return { ok: true, value: null, unchanged: false };
        const out = { ...v };
        let changed = false;
        if (content.value !== init.content) {
          const c = trimStr(content.value);
          if (!c) return { ok: false, error: "内容不能为空;要删除这一项请勾选删除" };
          if (cpLen(c) > contentMax) return { ok: false, error: `内容不超过 ${contentMax} 字` };
          if (fold(c) !== fold(textOf(v.内容))) {
            out.内容 = c;
            changed = true;
          }
        }
        if (dir.changed()) {
          const d = dir.get();
          if (!samePair(v.方向, d.subject, d.object)) {
            const r = encodeToPair(d);
            if (!r.ok) return { ok: false, error: r.error };
            out.方向 = r.value;
            changed = true;
          }
        }
        if (nature.value !== init.nature && nature.value !== ENUM_KEEP && nature.value !== "" && nature.value !== ENUM_NONE) {
          const r = normalizeEnum(natureMeta, nature.value);
          if (!r.ok) return { ok: false, error: "性质不在封闭集里" };
          out.性质 = r.value;
          changed = true;
        }
        return changed ? { ok: true, value: out, unchanged: false } : same;
      },
    };
  }
  if (t === "enum") {
    const eo = enumOptions(meta, value);
    const sel = form.reg("v", selectEl(eo.options, eo.selected, { input: "enum" }));
    const init = sel.value;
    return {
      el: fieldBox(label, sel, { kind: "enum" }),
      focusEl: sel,
      read: () => {
        if (sel.value === init) return same;
        if (sel.value === ENUM_KEEP) return { ok: false, error: "请改选一个取值" };
        if (sel.value === ENUM_NONE || sel.value === "") return { ok: true, value: null, unchanged: false };
        const r = normalizeEnum(meta, sel.value);
        return r.ok ? { ok: true, value: r.value, unchanged: false } : { ok: false, error: "取值不在封闭集里" };
      },
    };
  }
  if (t === "time") {
    const input = form.reg("v", lineInput(textOf(value), { input: "time" }));
    const init = input.value;
    return {
      el: fieldBox(label, input, { kind: "time" }),
      focusEl: input,
      read: () => {
        if (input.value === init) return same;
        const r = normalizeTime(input.value);
        if (!r.ok) return { ok: false, error: "时间格式应为 YYYY/MM/DD HH:MM" };
        const o = normalizeTime(value);
        return o.ok && o.value === r.value ? same : { ok: true, value: r.value, unchanged: false };
      },
    };
  }
  if (t === "pattern") {
    const pair = buildToPairControl({ value, form, key: "v", entityName });
    return {
      el: fieldBox(label, pair.el, { kind: "pattern" }),
      focusEl: pair.focusEl,
      read: () => {
        const got = pair.get();
        if (!pair.changed() || samePair(value, got.subject, got.object)) return same;
        const r = encodeToPair(got);
        return r.ok ? { ok: true, value: r.value, unchanged: false } : { ok: false, error: r.error };
      },
    };
  }
  const ta = form.reg("v", textArea(textOf(stripStamp(value, meta)), { rows: 3, input: "text" }));
  const init = ta.value;
  const max = item ? meta?.itemMaxLen : meta?.maxLen;
  const del = item ? itemDeleteBox(form) : null;
  return {
    el: fieldBox(label, del ? [ta, del.el] : ta, { counter: counterFor(ta, max), hint: item ? null : "清空即删除该字段", kind: "text" }),
    focusEl: ta,
    read: () => {
      if (del?.box.checked) return { ok: true, value: null, unchanged: false };
      // 与预填相同(含时效尾戳不进编辑框的旧值、空白差异)就是没改
      if (ta.value === init || fold(ta.value) === fold(init)) return same;
      const v = trimStr(ta.value);
      if (!v) return item ? { ok: false, error: "列表项不能为空;要删除这一项请勾选删除" } : { ok: true, value: null, unchanged: false };
      if (Number.isFinite(max) && cpLen(v) > max) return { ok: false, error: `不超过 ${max} 字` };
      return { ok: true, value: v, unchanged: false };
    },
  };
}
