// v7 路径工具:路径段切分(「」引号、#n 项引用)、路径键编解码、按路径读写对象、列表项身份哈希。
// 路径键 PathKey 是锁、覆盖层、时效表、变更来源表、操作日志的统一键,编解码必须往返无损。
// 往返无损的前提是段名里的「」成对:这套写法没有转义符,不成对的段由入口拒绝(hasUnpairedQuote)。
// 纯函数,不碰 window、DOM 与 SillyTavern。
import { hashText } from "../utils.js";
import { stableJson } from "../status_roots.js";

const QUOTE_OPEN = "「";
const QUOTE_CLOSE = "」";
const ITEM_KINDS = Object.freeze(["t", "new", "add"]);

// 全角数字归半角:模型偶尔写"＃２"
function toHalfDigits(s) {
  return String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

// 段末尾的 #n(n 为一到三位数字),# 与数字都必须在引号外
const ITEM_TAIL = /[#＃]([0-9０-９]{1,3})$/;

// 逐字符扫描:引号外的英文句点是段分隔符;引号内的内容逐字保留。
// 深度计数只让最外层的「」成为结构符,内层的原样保留;多余的」按字面保留。
// 返回每段的字符与"是否在引号内"标记,供判定段尾 #n 是否在引号外。
function scanSegments(text) {
  const segs = [];
  let chars = [];
  let quoted = [];
  let depth = 0;
  for (const ch of String(text)) {
    if (ch === QUOTE_OPEN) {
      if (depth > 0) {
        chars.push(ch);
        quoted.push(true);
      }
      depth++;
      continue;
    }
    if (ch === QUOTE_CLOSE && depth > 0) {
      depth--;
      if (depth > 0) {
        chars.push(ch);
        quoted.push(true);
      }
      continue;
    }
    if (ch === "." && depth === 0) {
      segs.push({ chars, quoted });
      chars = [];
      quoted = [];
      continue;
    }
    chars.push(ch);
    quoted.push(depth > 0);
  }
  segs.push({ chars, quoted });
  return segs;
}

// 去掉段首尾的引号外空白(引号内的空白属于名字本身)
function trimSeg(seg) {
  let a = 0;
  let b = seg.chars.length;
  while (a < b && !seg.quoted[a] && /\s/.test(seg.chars[a])) a++;
  while (b > a && !seg.quoted[b - 1] && /\s/.test(seg.chars[b - 1])) b--;
  return { chars: seg.chars.slice(a, b), quoted: seg.quoted.slice(a, b) };
}

// 段尾的 #n(全部在引号外)切出来;没有返回 null
function cutItemTail(seg) {
  const text = seg.chars.join("");
  const m = ITEM_TAIL.exec(text);
  if (!m) return null;
  // m.index 是 UTF-16 下标;这里的字符都是 BMP(# 与数字),按字符数回推
  const tailLen = [...m[0]].length;
  const start = seg.chars.length - tailLen;
  if (seg.quoted.slice(start).some(Boolean)) return null;
  const rest = trimSeg({ chars: seg.chars.slice(0, start), quoted: seg.quoted.slice(0, start) });
  return { n: Number(toHalfDigits(m[1])), rest };
}

// 路径文本切分(D2 五)。返回 {segs, item:{atSeg, n}|null, error:null|"bad_path"|"multi_item_ref"|"bad_item_ref"}。
// 出错时 segs 仍尽量给出(松散模式要看首段判断是不是状态行)。
export function splitPath(pathText) {
  const raw = scanSegments(pathText).map(trimSeg);
  const segs = [];
  const refs = [];
  let error = null;
  for (const seg of raw) {
    if (seg.chars.length === 0) {
      error = error || "bad_path";
      continue;
    }
    // 段尾可能连写多个 #n,逐个切下,全部计入项引用(两个以上即 multi_item_ref)
    let rest = seg;
    const ns = [];
    for (let cut = cutItemTail(rest); cut; cut = cutItemTail(rest)) {
      ns.unshift(cut.n);
      rest = cut.rest;
    }
    if (rest.chars.length > 0) segs.push(rest.chars.join(""));
    if (ns.length === 0) continue;
    // "#n" 单独成段:挂到前一段
    if (segs.length === 0) {
      error = error || "bad_path";
      continue;
    }
    for (const n of ns) refs.push({ atSeg: segs.length - 1, n });
  }
  if (segs.length === 0) error = error || "bad_path";
  if (refs.length > 1) error = error || "multi_item_ref";
  const item = refs.length ? refs[0] : null;
  if (item && item.n < 1) error = error || "bad_item_ref";
  return { segs, item, error };
}

// 需要「」包住的段:含英文句点、等号、井号、「」,或以 #数字 结尾。
// 另外两种也包住,保证 splitPath 读回原样:以加减号结尾(作运算符左侧最后一段时会被
// 误判为追加或减少)、首尾有空白(切分时引号外的首尾空白会被去掉)。
const NEEDS_QUOTE = /[.=＝#＃「」]/;
const EDGE_RISK = /[+＋\-－−]$|^\s|\s$/;
export function quoteSeg(seg) {
  const s = String(seg);
  if (NEEDS_QUOTE.test(s) || EDGE_RISK.test(s)) return QUOTE_OPEN + s + QUOTE_CLOSE;
  return s;
}

// 段名里的「」是否不成对:按出现先后配对,没闭合的「、没有「在前的」都算。
// 不成对的段经 quoteSeg 拼接后读不回原样,路径键会指到另一个条目;
// 展平与差分记 bad_path 交引擎丢弃,面板新建与改名的校验同样用它拒绝。
export function hasUnpairedQuote(seg) {
  let depth = 0;
  for (const ch of String(seg ?? "")) {
    if (ch === QUOTE_OPEN) {
      depth++;
    } else if (ch === QUOTE_CLOSE) {
      if (depth === 0) return true;
      depth--;
    }
  }
  return depth !== 0;
}

// 路径键编码:各段 quoteSeg 后以英文句点连接;项标记 "#<kind>:<id>" 接在列表字段段之后;
// opts.entityOp 为 "rename" 时在末段(条目段)后接 "#rename"。
export function encodePathKey(segs, item = null, opts = {}) {
  const list = Array.isArray(segs) ? segs : [];
  if (item && !ITEM_KINDS.includes(item.kind)) {
    throw new Error(`encodePathKey: 未知项标记种类 ${item.kind}`);
  }
  const parts = list.map((seg, i) => {
    let s = quoteSeg(seg);
    if (item && item.atSeg === i) s += `#${item.kind}:${String(item.id)}`;
    return s;
  });
  let key = parts.join(".");
  if (opts && opts.entityOp === "rename") key += "#rename";
  return key;
}

// 键里引号外的 #标记:#t:<id>、#new:<id>、#add:<id>、#rename
const KEY_MARK = /#(?:(t|new|add):([^.#]*)|(rename))$/;

// 路径键解码:{segs, item:ItemMark|null, entityOp:"rename"|null}。与 encodePathKey 往返无损。
export function decodePathKey(key) {
  const raw = scanSegments(String(key ?? ""));
  const segs = [];
  let item = null;
  let entityOp = null;
  for (const seg of raw) {
    // 引号外尾部的标记;标记前的部分才是段名
    let end = seg.chars.length;
    while (end > 0 && !seg.quoted[end - 1]) end--;
    const tail = seg.chars.slice(end).join("");
    const hashAt = tail.indexOf("#");
    let name = seg.chars.join("");
    if (hashAt >= 0) {
      const mark = tail.slice(hashAt);
      const m = KEY_MARK.exec(mark);
      if (m && m.index === 0) {
        name = seg.chars.slice(0, end).join("") + tail.slice(0, hashAt);
        if (m[3]) entityOp = "rename";
        else if (!item) item = { atSeg: segs.length, kind: m[1], id: m[2] };
      }
    }
    segs.push(name);
  }
  if (segs.length === 1 && segs[0] === "") segs.length = 0;
  return { segs, item, entityOp };
}

function isPlainObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// 直接赋值 "__proto__" 会改原型;一律按自有属性写
function assignOwn(obj, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

// 按路径段读取;只走普通对象的自有属性(constructor 这类键不会取到原型)
export function getAt(obj, segs) {
  let cur = obj;
  for (const seg of segs || []) {
    if (!isPlainObj(cur) || !Object.hasOwn(cur, seg)) return { found: false, value: undefined };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

// 按路径段写入;缺失或不是普通对象的中间层建成空对象(调用方负责先判类型)。返回 obj。
export function setAt(obj, segs, value) {
  if (!isPlainObj(obj) || !Array.isArray(segs) || segs.length === 0) return obj;
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (!Object.hasOwn(cur, seg) || !isPlainObj(cur[seg])) assignOwn(cur, seg, {});
    cur = cur[seg];
  }
  assignOwn(cur, segs[segs.length - 1], value);
  return obj;
}

// 按路径段删除叶子键;不清理变空的上层(去留由引擎决定)。返回是否删到了。
export function unsetAt(obj, segs) {
  if (!Array.isArray(segs) || segs.length === 0) return false;
  const parent = getAt(obj, segs.slice(0, -1));
  if (!parent.found || !isPlainObj(parent.value)) return false;
  const last = segs[segs.length - 1];
  if (!Object.hasOwn(parent.value, last)) return false;
  delete parent.value[last];
  return true;
}

// 列表项身份:项值的稳定 JSON 的哈希(对象键序无关)
export function itemToken(value) {
  return hashText(stableJson(value));
}

// 列表各项的引用:同值重复项的 ref 为 token + "~" + 序号(序号从 2 起),首个就是 token 本身
export function itemRefs(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Map();
  return list.map((value, index) => {
    const token = itemToken(value);
    const k = (seen.get(token) || 0) + 1;
    seen.set(token, k);
    return { ref: k === 1 ? token : `${token}~${k}`, token, index };
  });
}

// ------------------------------------------------------------------ 覆盖层条目的键判定
// 放在这里而不放 meta.js:gen_lifecycle 是 v6 也要静态加载的模块(D0 一 6),要用 carriableOverlayCount,
// 不能因此把 meta.js 带进 v6 的加载面。meta.js 原样转出这三个函数

// "#add:" 新增项的 id 可能带 "~n"(同一键上已有一条被改过值的新增项时换用,见 engine addOverlay):
// 后缀只作区分,首次写入值的 token 是 "~" 之前的部分
export function addTokenOf(id) {
  return String(id ?? "").split("~")[0];
}

// 删除标记的 "#add:" 条目 {v:null, del:true}(新增项被删后留下,重提取时只保证列表本身在,见 engine itemOverlay
// 与 markRenameAliasItem):它不代表一处可带入、可标"手改"的项
export function isAddDelMark(key, entry) {
  if (!isPlainObj(entry) || entry.del !== true) return false;
  return decodePathKey(key).item?.kind === "add";
}

// 覆盖层里可带入的手改条数(种子与 origin 的 overlay_count、swipe 横幅"有手改可带入"):不计删除标记的
// "#add:" 条目(实现期修订三 2)
export function carriableOverlayCount(overlay) {
  if (!isPlainObj(overlay)) return 0;
  let n = 0;
  for (const [k, e] of Object.entries(overlay)) if (isPlainObj(e) && !isAddDelMark(k, e)) n++;
  return n;
}
