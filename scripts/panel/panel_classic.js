// 经典皮肤(D7 十一 5):用卡上旧美化模板渲染本楼,作为展开区最前面的"经典"页签。
// 数据口径同旧宏 {{GRUDGE_STATUS::n}}(本楼自有快照,时效渲染后删 近期目标),由宿主经 panel_data.classicView 备好。
// 模板语法按 renderGrudgeTemplate(SL:3219-3479)与旧宏回调的第二遍替换(SL:2561-2618)移植:#each、#if、else、
// @key、@index、this、numOf、levelOf、_user. 与 _char. 前缀、key::、messageId、status 与 grudge_data、宏兜底、N/A。
// 与旧宏不同之处,都是为了"字段值按纯文本插入"与不让第三方卡的模板卡死页面:
//  · 字段值一律转义后代入;只有卡上 grudge_panel_settings.classic_raw_paths 明确声明的路径代入原始值(全面板
//    唯一例外,缺省为空),路径按数据里的绝对路径比对,段可写 * 匹配任意一段;
//  · 转义看值落在哪里:元素内容、带引号的属性值里转 & < > " ' `;落在标签内又没加引号的位置(属性名、不带引号的
//    属性值)时,空白、= 与 / 也转成字符引用,拆不出新属性(模板写成 <span class={{路径}}> 也安全);
//  · 代入的值先换成占位记号,全部替换与压缩做完才换回:值里的 {{…}} 不会被当成模板语法再解析一遍;
//  · {{…}} 标签用线性扫描识别,与旧实现的正则同一口径(标签内文不含 "}",紧跟 "}}" 结束),但不会在
//    "{{#each" 后接大段空白之类的输入上回溯到立方级;模板总长、单个标签内文与展开步数各有上限,超了只给说明;
//  · 代入后的整段经 window.DOMPurify.sanitize 净化(FORCE_BODY 保证模板开头的 <style> 不被丢弃),再放进一个
//    自带影子根的容器:模板的 <style> 只作用于这个容器内部,碰不到面板自己的界面。没有 DOMPurify 时不渲染 HTML。
// renderClassicHtml 是纯函数;renderClassic 只在调用时碰 document 与 window。本文件没有顶层副作用。
import { objectToYaml } from "../utils.js";

// 占位记号用私有区字符;模板里原有的这两个字符先剥掉,不会与记号混淆
const TOK_OPEN = "";
const TOK_CLOSE = "";
const TOKEN_RE = /(\d+)/g;
const TOKEN_CHARS_RE = /[]/g;

// 模板总长、单个 {{…}} 标签内文、#each 与块展开的总步数、块的嵌套层数、展开出的总字数上限:
// 第三方卡的模板再怪也不会让主线程卡住
export const CLASSIC_LIMITS = Object.freeze({ templateMax: 256 * 1024, tagMax: 2000, stepMax: 20000, depthMax: 64, outputMax: 4 * 1024 * 1024 });

const ESC_MAP = Object.freeze({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" });

// 纯文本转义:元素内容与带引号的属性值里安全;标签内没加引号的位置另用 escapeAttrValue
export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"'`]/g, (c) => ESC_MAP[c]);
}

// 标签内、没加引号的位置(属性名、不带引号的属性值):空白会结束属性值、= 与 / 能拆出新属性,一并转成字符引用。
// 属性值里的字符引用照常解码,显示不变
export function escapeAttrValue(s) {
  return escapeHtml(s).replace(/[\t\n\f\r /=]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// 全部事件处理属性(净化配置的 FORBID_ATTR)。DOMPurify 缺省本就不放行这些属性,这里显式列出是按设计
// 再加一道;浏览器里另把 HTMLElement、Document、Window 原型上的 on* 属性名并进来,新事件也不会漏
const STATIC_EVENT_ATTRS = Object.freeze([
  "onabort", "onafterprint", "onanimationcancel", "onanimationend", "onanimationiteration", "onanimationstart",
  "onauxclick", "onbeforecopy", "onbeforecut", "onbeforeinput", "onbeforematch", "onbeforepaste", "onbeforeprint",
  "onbeforetoggle", "onbeforeunload", "onbegin", "onblur", "oncancel", "oncanplay", "oncanplaythrough", "onchange",
  "onclick", "onclose", "oncontentvisibilityautostatechange", "oncontextlost", "oncontextmenu", "oncontextrestored",
  "oncopy", "oncuechange", "oncut", "ondblclick", "ondrag", "ondragend", "ondragenter", "ondragexit", "ondragleave",
  "ondragover", "ondragstart", "ondrop", "ondurationchange", "onemptied", "onend", "onended", "onerror", "onfocus",
  "onfocusin", "onfocusout", "onformdata", "onfullscreenchange", "onfullscreenerror", "ongotpointercapture",
  "onhashchange", "oninput", "oninvalid", "onkeydown", "onkeypress", "onkeyup", "onlanguagechange", "onload",
  "onloadeddata", "onloadedmetadata", "onloadend", "onloadstart", "onlostpointercapture", "onmessage",
  "onmessageerror", "onmousedown", "onmouseenter", "onmouseleave", "onmousemove", "onmouseout", "onmouseover",
  "onmouseup", "onmousewheel", "onoffline", "ononline", "onpagehide", "onpagereveal", "onpageshow", "onpageswap",
  "onpaste", "onpause", "onplay", "onplaying", "onpointercancel", "onpointerdown", "onpointerenter",
  "onpointerleave", "onpointermove", "onpointerout", "onpointerover", "onpointerrawupdate", "onpointerup",
  "onpopstate", "onprogress", "onratechange", "onrejectionhandled", "onrepeat", "onreset", "onresize", "onscroll",
  "onscrollend", "onscrollsnapchange", "onscrollsnapchanging", "onsearch", "onsecuritypolicyviolation", "onseeked",
  "onseeking", "onselect", "onselectionchange", "onselectstart", "onslotchange", "onstalled", "onstorage",
  "onsubmit", "onsuspend", "ontimeupdate", "ontoggle", "ontouchcancel", "ontouchend", "ontouchmove",
  "ontouchstart", "ontransitioncancel", "ontransitionend", "ontransitionrun", "ontransitionstart",
  "onunhandledrejection", "onunload", "onvolumechange", "onwaiting", "onwebkitanimationend",
  "onwebkitanimationiteration", "onwebkitanimationstart", "onwebkittransitionend", "onwheel",
]);

export function eventAttributeNames() {
  const set = new Set(STATIC_EVENT_ATTRS);
  const scan = (proto) => {
    if (!proto) return;
    try {
      for (const k in proto) if (typeof k === "string" && /^on[a-z]+$/.test(k)) set.add(k);
    } catch (_e) {
      /* 取不到原型属性时只用静态清单 */
    }
  };
  scan(globalThis.HTMLElement?.prototype);
  scan(globalThis.Document?.prototype);
  scan(globalThis.Window?.prototype);
  scan(globalThis.SVGElement?.prototype);
  return [...set].sort();
}

// 净化配置(D7 十一 5):FORCE_BODY 让以 <style> 开头的模板不被解析进 head 而丢掉;RETURN_DOM_FRAGMENT
// 直接拿文档片段,不再经 innerHTML 回写
export function classicPurifyConfig() {
  return {
    FORCE_BODY: true,
    RETURN_DOM_FRAGMENT: true,
    ADD_TAGS: ["style"],
    FORBID_TAGS: ["script"],
    FORBID_ATTR: eventAttributeNames(),
  };
}

// ------------------------------------------------------------------ 路径

function isObj(v) {
  return !!v && typeof v === "object";
}

// 路径文字 → 段数组:英文句点分段,另认 a[0]、a["键"]、a['键'](lodash 的写法,行键含英文句点时要用它)
export function parseTemplatePath(text) {
  const p = String(text ?? "");
  const segs = [];
  let cur = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === ".") {
      if (cur !== "") segs.push(cur);
      cur = "";
      continue;
    }
    if (ch === "[") {
      const end = p.indexOf("]", i);
      if (end < 0) {
        cur += p.slice(i);
        break;
      }
      if (cur !== "") segs.push(cur);
      cur = "";
      let inner = p.slice(i + 1, end).trim();
      if ((inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) || (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)) {
        inner = inner.slice(1, -1);
      }
      segs.push(inner);
      i = end;
      continue;
    }
    cur += ch;
  }
  if (cur !== "") segs.push(cur);
  return segs;
}

// 只走自有属性,数组按下标;取不到(或值为 undefined)算没找到,与旧宏 lodash.get 的 undefined 口径一致
function getBySegs(obj, segs) {
  let cur = obj;
  for (const s of segs) {
    if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, s)) return { found: false, value: undefined };
    cur = cur[s];
  }
  return cur === undefined ? { found: false, value: undefined } : { found: true, value: cur };
}

// classic_raw_paths 编译成段模式;* 匹配任意一段
function compileRawPaths(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (typeof p !== "string" || !p.trim()) continue;
    const segs = parseTemplatePath(p.trim());
    if (segs.length) out.push(segs);
  }
  return out;
}

function matchesRaw(patterns, absSegs) {
  if (!Array.isArray(absSegs) || !absSegs.length) return false;
  return patterns.some((pat) => pat.length === absSegs.length && pat.every((s, i) => s === "*" || s === String(absSegs[i])));
}

// 与 createRenderContext 同一口径:字面 _user、_char 已存在就原样用;否则按名字指向同名根;都没有给空对象
function buildRoot(data, { userName, charName }) {
  const src = isObj(data) && !Array.isArray(data) ? data : {};
  const ctx = { ...src };
  if (!Object.prototype.hasOwnProperty.call(src, "_user")) {
    ctx._user = userName && isObj(src[userName]) ? src[userName] : {};
  }
  if (!Object.prototype.hasOwnProperty.call(src, "_char")) {
    ctx._char = charName && isObj(src[charName]) ? src[charName] : {};
  }
  return ctx;
}

// ------------------------------------------------------------------ {{…}} 标签扫描(线性)

// 与旧实现的正则同一口径:从某个 "{{" 起,标签内文到其后第一个 "}" 为止,且那个 "}" 后面紧跟 "}"。
// match(inner) 返回捕获值(不为 null 表示这一遍要处理这个标签);不处理时从下一个字符接着找(与正则逐位置尝试
// 相同,内文里另有 "{{" 的照样有机会被识别)。同一段里的各个 "{{" 共用同一个 "}" 位置,整遍只扫一次:O(n)
function scanTags(tpl, match) {
  const out = [];
  let from = 0;
  let close = -1;
  for (;;) {
    const a = tpl.indexOf("{{", from);
    if (a < 0) break;
    if (close < a + 2) close = tpl.indexOf("}", a + 2);
    if (close < 0) break;
    if (tpl.charCodeAt(close + 1) !== 125) {
      // 单个 "}":这一段里的 "{{" 都配不上
      from = close + 1;
      continue;
    }
    if (close - a - 2 <= CLASSIC_LIMITS.tagMax) {
      const cap = match(tpl.slice(a + 2, close));
      if (cap !== null && cap !== undefined) {
        out.push({ start: a, end: close + 2, cap });
        from = close + 2;
        continue;
      }
    }
    from = a + 1;
  }
  return out;
}

// 把这一遍识别出的标签换成 replace(cap, 原文) 的结果;一次拼接,不反复切整串
function replaceTags(tpl, match, replace) {
  const tags = scanTags(tpl, match);
  if (!tags.length) return tpl;
  let out = "";
  let last = 0;
  for (const t of tags) {
    out += tpl.slice(last, t.start) + replace(t.cap, tpl.slice(t.start, t.end));
    last = t.end;
  }
  return out + tpl.slice(last);
}

// 各类标签的内文判定(与旧正则逐一对应;只有全是空白的块头之类的退化写法不再当成标签)
const WS_RE = /\s/;
function wordHead(inner, word) {
  const t = inner.trimStart();
  if (!t.startsWith(word)) return null;
  const rest = t.slice(word.length);
  if (!rest || !WS_RE.test(rest[0])) return null;
  const head = rest.trim();
  return head || null;
}
const eachOpen = (inner) => wordHead(inner, "#each");
const ifOpen = (inner) => wordHead(inner, "#if");
const exact = (word) => (inner) => (inner.trim() === word ? word : null);
const eachClose = exact("/each");
const ifClose = exact("/if");
// splitElse 的旧正则:#if 后跟一个空白即算开块(条件可空),/if、else
function ifElseTag(inner) {
  const t = inner.trim();
  if (t === "/if" || t === "else") return t;
  const s = inner.trimStart();
  return s.startsWith("#if") && s.length > 3 && WS_RE.test(s[3]) ? "#if" : null;
}
// 普通字段:内文去掉开头空白后首字符不是 # / @,捕获去掉首尾空白的路径
function fieldTag(inner) {
  const s = inner.trimStart();
  if (!s || s[0] === "#" || s[0] === "/" || s[0] === "@") return null;
  return s.trimEnd();
}
// 第二遍:去掉首尾空白后不含空白的整串
function secondPassTag(inner) {
  const t = inner.trim();
  return t && !WS_RE.test(t) ? t : null;
}

// ------------------------------------------------------------------ 块配对(按栈配对,取最外层)

function findOuterBlocks(tpl, openMatch, closeMatch) {
  const tags = [
    ...scanTags(tpl, openMatch).map((t) => ({ ...t, kind: "open" })),
    ...scanTags(tpl, closeMatch).map((t) => ({ ...t, kind: "close" })),
  ].sort((a, b) => a.start - b.start);
  const stack = [];
  const blocks = [];
  for (const t of tags) {
    if (t.kind === "open") {
      stack.push(t);
      continue;
    }
    const op = stack.pop();
    if (!op) continue;
    if (stack.length === 0) {
      blocks.push({ openStart: op.start, closeEnd: t.end, head: op.cap, content: tpl.substring(op.end, t.start) });
    }
  }
  return blocks;
}

// 本层(不在嵌套 #if 里)的第一个 {{else}};旧实现取第一个出现的 else,嵌套时会拆错,这里按深度找
function splitElse(content) {
  let depth = 0;
  for (const t of scanTags(content, ifElseTag)) {
    if (t.cap === "#if") depth++;
    else if (t.cap === "/if") depth = Math.max(0, depth - 1);
    else if (depth === 0) return [content.slice(0, t.start), content.slice(t.end)];
  }
  return [content, ""];
}

// ------------------------------------------------------------------ 值所在位置(标签内未加引号 → 严格转义)

// HTML 分词器的简化版,只为判断每个占位记号落在哪里:标签内且不在引号里(标签名、属性名、不带引号的属性值)的
// 记号返回在集合里。紧跟在 "<" 或 "</" 之后的记号(模板写成 <{{路径}}>)同样算标签名位置。<style> 这类原始文本
// 元素与 <textarea>、<title> 里不识别标签(紧跟在 "<"、"</" 之后的记号仍按标签名位置严格转义),注释整段跳过
const RAW_TEXT_TAGS = new Set(["style", "script", "xmp", "iframe", "noembed", "noframes", "noscript", "textarea", "title"]);
const TAG_STATES = new Set(["tag_name", "before_attr_name", "attr_name", "after_attr_name", "before_attr_value", "attr_value_unquoted", "after_attr_value_quoted", "self_closing"]);
const HTML_WS = new Set(["\t", "\n", "\f", "\r", " "]);
const ASCII_ALPHA = /[A-Za-z]/;

export function tagContextSlots(html) {
  const hits = new Set();
  const n = html.length;
  let state = "data";
  let tagName = "";
  let endTag = false;
  let rawEnd = "";
  const finishTag = () => {
    if (!endTag && RAW_TEXT_TAGS.has(tagName)) {
      rawEnd = `</${tagName}`;
      return "raw";
    }
    return "data";
  };
  for (let i = 0; i < n; i++) {
    const ch = html[i];
    if (ch === TOK_OPEN) {
      const j = html.indexOf(TOK_CLOSE, i + 1);
      if (j < 0) break;
      if (TAG_STATES.has(state)) hits.add(Number(html.slice(i + 1, j)));
      // 记号代表一段值:对分词器而言按普通字符处理
      if (state === "before_attr_name" || state === "after_attr_name" || state === "after_attr_value_quoted" || state === "self_closing") state = "attr_name";
      else if (state === "before_attr_value") state = "attr_value_unquoted";
      i = j;
      continue;
    }
    switch (state) {
      case "data":
        if (ch !== "<") break;
        if (html.startsWith("!--", i + 1)) {
          const e = html.indexOf("-->", i + 4);
          if (e < 0) return hits;
          i = e + 2;
        } else if (ASCII_ALPHA.test(html[i + 1] || "") || html[i + 1] === TOK_OPEN) {
          state = "tag_name";
          tagName = "";
          endTag = false;
        } else if (html[i + 1] === "/" && (ASCII_ALPHA.test(html[i + 2] || "") || html[i + 2] === TOK_OPEN)) {
          state = "tag_name";
          tagName = "";
          endTag = true;
          i += 1;
        }
        break;
      case "raw": {
        if (ch !== "<") break;
        // "<记号" 或 "</记号":可能拼出结束标签,值按标签名位置严格转义(不改状态,判不出是否结束)
        const at = html[i + 1] === TOK_OPEN ? i + 1 : html[i + 1] === "/" && html[i + 2] === TOK_OPEN ? i + 2 : -1;
        if (at >= 0) {
          const j = html.indexOf(TOK_CLOSE, at + 1);
          if (j >= 0) hits.add(Number(html.slice(at + 1, j)));
        } else if (html.slice(i, i + rawEnd.length).toLowerCase() === rawEnd) {
          state = "tag_name";
          tagName = "";
          endTag = true;
          i += 1;
        }
        break;
      }
      case "tag_name":
        if (HTML_WS.has(ch)) state = "before_attr_name";
        else if (ch === "/") state = "self_closing";
        else if (ch === ">") state = finishTag();
        else tagName += ch.toLowerCase();
        break;
      case "before_attr_name":
        if (HTML_WS.has(ch)) break;
        if (ch === "/") state = "self_closing";
        else if (ch === ">") state = finishTag();
        else state = "attr_name";
        break;
      case "attr_name":
        if (HTML_WS.has(ch)) state = "after_attr_name";
        else if (ch === "/") state = "self_closing";
        else if (ch === "=") state = "before_attr_value";
        else if (ch === ">") state = finishTag();
        break;
      case "after_attr_name":
        if (HTML_WS.has(ch)) break;
        if (ch === "/") state = "self_closing";
        else if (ch === "=") state = "before_attr_value";
        else if (ch === ">") state = finishTag();
        else state = "attr_name";
        break;
      case "before_attr_value":
        if (HTML_WS.has(ch)) break;
        if (ch === '"') state = "attr_value_dq";
        else if (ch === "'") state = "attr_value_sq";
        else if (ch === ">") state = finishTag();
        else state = "attr_value_unquoted";
        break;
      case "attr_value_dq":
        if (ch === '"') state = "after_attr_value_quoted";
        break;
      case "attr_value_sq":
        if (ch === "'") state = "after_attr_value_quoted";
        break;
      case "attr_value_unquoted":
        if (HTML_WS.has(ch)) state = "before_attr_name";
        else if (ch === ">") state = finishTag();
        break;
      case "after_attr_value_quoted":
        if (HTML_WS.has(ch)) state = "before_attr_name";
        else if (ch === "/") state = "self_closing";
        else if (ch === ">") state = finishTag();
        else state = "attr_name";
        break;
      case "self_closing":
        if (ch === ">") state = finishTag();
        else if (!HTML_WS.has(ch)) state = "attr_name";
        else state = "before_attr_name";
        break;
      default:
        break;
    }
  }
  return hits;
}

// ------------------------------------------------------------------ 渲染

function limitError(what) {
  const err = new Error(`经典模板${what}`);
  err.code = "classic_limit";
  return err;
}

// renderClassicHtml(template, data, {rawPaths, userName, charName, msgId, toYaml, resolveMacro}) → 代入并压缩后的
// HTML 字符串(尚未净化)。字段值已按所在位置转义(声明为原始值的路径除外)。toYaml 缺省按 JSON(纯函数);
// renderClassic 缺省换成与旧宏同一个 objectToYaml。超过 CLASSIC_LIMITS 时抛出 code 为 classic_limit 的错误
export function renderClassicHtml(template, data, opts = {}) {
  if (typeof template !== "string" || !template) return "";
  if (template.length > CLASSIC_LIMITS.templateMax) throw limitError(`超过 ${Math.round(CLASSIC_LIMITS.templateMax / 1024)}KB`);
  const userName = typeof opts.userName === "string" && opts.userName ? opts.userName : null;
  const charName = typeof opts.charName === "string" && opts.charName ? opts.charName : null;
  const patterns = compileRawPaths(opts.rawPaths);
  const rootValue = buildRoot(data, { userName, charName });
  const rootFrame = { value: rootValue, path: [] };
  // 代入的值:{s, esc};esc 为真的在换回时按所在位置转义,为假的原样放(声明为原始值的路径、数字、N/A)
  const slots = [];
  const put = (s, esc = true) => {
    slots.push({ s: String(s), esc });
    return `${TOK_OPEN}${slots.length - 1}${TOK_CLOSE}`;
  };
  const emit = (value, absSegs) => put(String(value), !matchesRaw(patterns, absSegs));
  let steps = 0;
  let produced = 0;
  let depth = 0;
  const step = () => {
    steps++;
    if (steps > CLASSIC_LIMITS.stepMax) throw limitError(`展开次数超过 ${CLASSIC_LIMITS.stepMax}`);
  };
  const grow = (n) => {
    produced += n;
    if (produced > CLASSIC_LIMITS.outputMax) throw limitError(`展开后超过 ${Math.round(CLASSIC_LIMITS.outputMax / 1024 / 1024)}MB`);
  };

  // _user. 与 _char. 前缀先按名字取同名根(旧宏把前缀换成名字),取不到再按字面键取
  const candidatesOf = (p) => {
    const list = [];
    if (p.startsWith("_char.") && charName) list.push(`${charName}.${p.slice(6)}`);
    if (p.startsWith("_user.") && userName) list.push(`${userName}.${p.slice(6)}`);
    list.push(p);
    return list;
  };

  // 相对当前层解析,取不到再回退到根(旧实现:#each 里也能访问全局字段)。返回 {found, value, path}
  const resolve = (rawPath, frame) => {
    let p = String(rawPath ?? "").trim();
    if (p === "this" || p === "") return { found: true, value: frame.value, path: frame.path };
    if (p.startsWith("this.")) p = p.slice(5);
    for (const cand of candidatesOf(p)) {
      const segs = parseTemplatePath(cand);
      if (!segs.length) continue;
      const own = getBySegs(frame.value, segs);
      if (own.found) return { found: true, value: own.value, path: [...frame.path, ...segs] };
      if (frame !== rootFrame) {
        const r = getBySegs(rootFrame.value, segs);
        if (r.found) return { found: true, value: r.value, path: segs };
      }
    }
    return { found: false, value: undefined, path: null };
  };

  const evaluateSingle = (cond, frame) => {
    let path = cond.trim();
    let expected;
    let op = null;
    const opMatch = path.match(/(==|!=|>=|<=|>|<)/);
    if (opMatch) {
      op = opMatch[0];
      const parts = path.split(op);
      path = parts[0].trim();
      expected = String(parts[1] ?? "").trim().replace(/^["']|["']$/g, "");
    }
    const r = resolve(path, frame);
    const v = r.found ? r.value : undefined;
    if (op) {
      if (v === undefined || v === null) return false;
      let left = v;
      let right = expected;
      const nL = Number(left);
      const nR = Number(right);
      if (!Number.isNaN(nL) && !Number.isNaN(nR) && right !== "") {
        left = nL;
        right = nR;
      } else {
        left = String(left).trim();
        right = String(right).trim();
        if (right === "true") right = true;
        if (right === "false") right = false;
        if (left === "true") left = true;
        if (left === "false") left = false;
      }
      switch (op) {
        case "==":
          return left == right; // eslint-disable-line eqeqeq
        case "!=":
          return left != right; // eslint-disable-line eqeqeq
        case ">":
          return left > right;
        case "<":
          return left < right;
        case ">=":
          return left >= right;
        case "<=":
          return left <= right;
        default:
          return false;
      }
    }
    return v !== undefined && v !== null && v !== "" && v !== "null" && v !== "false" && v !== "N/A";
  };

  const evaluateCondition = (cond, frame) => {
    for (const og of String(cond).split("||")) {
      let ok = true;
      for (const ac of og.split("&&")) {
        if (!evaluateSingle(ac, frame)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  };

  const applyHelpers = (tpl, frame) => {
    let out = replaceTags(
      tpl,
      (inner) => wordHead(inner, "numOf"),
      (p) => {
        const r = resolve(p, frame);
        const mm = String(r.found ? r.value ?? "" : "").match(/-?\d+/);
        return put(mm ? mm[0] : "0", false);
      },
    );
    out = replaceTags(
      out,
      (inner) => wordHead(inner, "levelOf"),
      (p) => {
        const r = resolve(p, frame);
        const sv = String(r.found ? r.value ?? "" : "");
        const mm = sv.match(/\(([^)]+)\)/);
        return emit(mm ? mm[1] : sv, r.path);
      },
    );
    return out;
  };

  const replaceFields = (tpl, frame, loop) => {
    let out = tpl;
    if (loop) {
      out = replaceTags(out, exact("@key"), () => put(String(loop.key)));
      out = replaceTags(out, exact("@index"), () => put(String(loop.index), false));
    }
    if (!isObj(frame.value)) out = replaceTags(out, exact("this"), () => emit(frame.value ?? "", frame.path));
    return replaceTags(out, fieldTag, (p, m) => {
      if (p === "else" || /^numOf\s/.test(p) || /^levelOf\s/.test(p) || p.startsWith("key::")) return m;
      const r = resolve(p, frame);
      return r.found && r.value !== null ? emit(r.value, r.path) : m;
    });
  };

  const processEach = (tpl, frame) => {
    const blocks = findOuterBlocks(tpl, eachOpen, eachClose);
    if (!blocks.length) return tpl;
    let result = "";
    let last = 0;
    for (const b of blocks) {
      step();
      const r = resolve(b.head, frame);
      let out = "";
      if (r.found && isObj(r.value)) {
        Object.keys(r.value).forEach((key, index) => {
          step();
          const item = { value: r.value[key], path: [...(r.path || []), key] };
          const piece = renderInner(b.content, item, { key, index });
          grow(piece.length);
          out += piece;
        });
      }
      result += tpl.substring(last, b.openStart) + out;
      last = b.closeEnd;
    }
    return result + tpl.substring(last);
  };

  const processIf = (tpl, frame) => {
    const blocks = findOuterBlocks(tpl, ifOpen, ifClose);
    if (!blocks.length) return tpl;
    let result = "";
    let last = 0;
    for (const b of blocks) {
      step();
      const [yes, no] = splitElse(b.content);
      const chosen = evaluateCondition(b.head, frame) ? yes : no;
      result += tpl.substring(last, b.openStart) + renderInner(chosen, frame, null);
      last = b.closeEnd;
    }
    return result + tpl.substring(last);
  };

  function renderInner(tpl, frame, loop) {
    if (!tpl) return "";
    depth++;
    try {
      if (depth > CLASSIC_LIMITS.depthMax) throw limitError(`块的嵌套超过 ${CLASSIC_LIMITS.depthMax} 层`);
      let out = processEach(tpl, frame);
      out = processIf(out, frame);
      out = applyHelpers(out, frame);
      return replaceFields(out, frame, loop);
    } finally {
      depth--;
    }
  }

  let html = renderInner(template.replace(TOKEN_CHARS_RE, ""), rootFrame, null);

  // 第二遍(旧宏回调):key::、messageId、status 与 grudge_data、从根取值、宏兜底,最后 N/A
  const toYaml = typeof opts.toYaml === "function" ? opts.toYaml : (o) => JSON.stringify(o, null, 2);
  html = replaceTags(html, secondPassTag, (path) => {
    if (path.startsWith("key::")) {
      const target = path.slice(5).trim();
      const r = getBySegs(rootValue, parseTemplatePath(target));
      if (r.found && isObj(r.value) && !Array.isArray(r.value)) return put(Object.keys(r.value).join(", "));
      const segs = parseTemplatePath(target);
      return put(segs.length ? segs[segs.length - 1] : "");
    }
    if (path === "messageId") return put(opts.msgId ?? "");
    if (path === "status" || path === "grudge_data") {
      let y = "";
      try {
        y = String(toYaml(rootValue) ?? "");
      } catch (_e) {
        y = "";
      }
      return put(y);
    }
    const segs = parseTemplatePath(path);
    const r = segs.length ? getBySegs(rootValue, segs) : { found: false };
    if (r.found) return emit(r.value, segs);
    if (typeof opts.resolveMacro === "function") {
      const tag = `{{${path}}}`;
      try {
        const v = opts.resolveMacro(tag);
        if (typeof v === "string" && v && v !== tag) return put(v);
      } catch (_e) {
        /* 宏取不到按 N/A */
      }
    }
    return put("N/A", false);
  });

  // 压缩(与旧宏同):去换行、去标签之间与标签两侧的空白。值已换成记号,不受影响。
  // "标签前的空白"不用 /[\t ]+</:没有 "<" 的长空白段会让它逐位置回溯成平方级,改为整段匹配后看下一个字符
  html = html
    .replace(/[\r\n]+/g, "")
    .replace(/>\s+</g, "><")
    .replace(/[\t ]+/g, (m, off, s) => (s.charCodeAt(off + m.length) === 60 ? "" : m))
    .replace(/>[\t ]+/g, ">");

  // 换回记号:落在标签内又没加引号的位置的值另转空白、= 与 /
  const inTag = tagContextSlots(html);
  return html.replace(TOKEN_RE, (_m, n) => {
    const i = Number(n);
    const slot = slots[i];
    if (!slot) return "";
    if (!slot.esc) return slot.s;
    return inTag.has(i) ? escapeAttrValue(slot.s) : escapeHtml(slot.s);
  });
}

// ------------------------------------------------------------------ 净化与挂载

function readNames() {
  try {
    const ctx = globalThis.SillyTavern?.getContext?.();
    return {
      userName: typeof ctx?.name1 === "string" ? ctx.name1 : null,
      charName: typeof ctx?.name2 === "string" ? ctx.name2 : null,
    };
  } catch (_e) {
    return { userName: null, charName: null };
  }
}

// {{user}}、{{char}} 这类酒馆宏:经典页只认这两个名字,其余按 N/A
function nameMacro(names) {
  return (tag) => {
    const t = String(tag).replace(/^\{\{\s*|\s*\}\}$/g, "").toLowerCase();
    if (t === "user" && names.userName) return names.userName;
    if (t === "char" && names.charName) return names.charName;
    return tag;
  };
}

// {{status}} 与 {{grudge_data}} 与旧宏同一口径:utils.objectToYaml(酒馆页面里有 window.jsyaml);
// 取不到 js-yaml 时退回缩进 JSON
export function defaultClassicYaml(obj) {
  try {
    if (typeof globalThis.window?.jsyaml?.dump === "function") return objectToYaml(obj);
  } catch (_e) {
    /* 退回 JSON */
  }
  return JSON.stringify(obj, null, 2);
}

function notice(doc, text) {
  const div = doc.createElement("div");
  div.setAttribute("class", "gp-hint");
  div.setAttribute("data-gp-classic-notice", "1");
  div.textContent = text;
  return div;
}

// renderClassic(template, data, {rawPaths, msgId}) → DocumentFragment(D7 一 10)。msgId 为本楼楼号({{messageId}},
// 宿主传 vm.idx);opts 另可给 purify(替代 window.DOMPurify)、document、userName、charName、toYaml、resolveMacro
export function renderClassic(template, data, opts = {}) {
  const doc = opts.document ?? globalThis.document;
  const frag = doc.createDocumentFragment();
  const got = readNames();
  const names = {
    userName: opts.userName ?? got.userName,
    charName: opts.charName ?? got.charName,
  };
  let html;
  try {
    html = renderClassicHtml(template, data, {
      ...opts,
      ...names,
      toYaml: typeof opts.toYaml === "function" ? opts.toYaml : defaultClassicYaml,
      resolveMacro: typeof opts.resolveMacro === "function" ? opts.resolveMacro : nameMacro(names),
    });
  } catch (err) {
    if (err?.code === "classic_limit") {
      frag.appendChild(notice(doc, `${err.message},未渲染`));
      return frag;
    }
    console.error("[记恶面板] 经典模板渲染出错", err);
    frag.appendChild(notice(doc, "经典模板渲染出错"));
    return frag;
  }
  const purify = opts.purify ?? globalThis.window?.DOMPurify ?? globalThis.DOMPurify ?? null;
  if (!purify || typeof purify.sanitize !== "function") {
    frag.appendChild(notice(doc, "经典皮肤需要 DOMPurify,当前不可用,未渲染模板"));
    return frag;
  }
  let clean;
  try {
    clean = purify.sanitize(html, classicPurifyConfig());
  } catch (err) {
    console.error("[记恶面板] 经典模板净化出错", err);
    frag.appendChild(notice(doc, "经典模板净化出错,未渲染"));
    return frag;
  }
  // 容器自带影子根:模板的 <style> 只作用于容器内部;不支持影子根时直接放进容器
  const box = doc.createElement("div");
  box.setAttribute("class", "gp-classic-box");
  box.setAttribute("data-gp-classic", "1");
  box.style?.setProperty?.("font-family", "inherit");
  box.style?.setProperty?.("line-height", "1.5");
  let target = box;
  if (typeof box.attachShadow === "function") {
    try {
      target = box.attachShadow({ mode: "open" });
    } catch (_e) {
      target = box;
    }
  }
  let node;
  if (clean && typeof clean.nodeType === "number") {
    node = typeof doc.importNode === "function" && clean.ownerDocument && clean.ownerDocument !== doc ? doc.importNode(clean, true) : clean;
  } else {
    // 净化器没按要求返回片段时,只当纯文本放
    node = doc.createTextNode(String(clean ?? ""));
  }
  target.appendChild(node);
  frag.appendChild(box);
  return frag;
}
