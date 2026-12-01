// 面板的最小建树工具。面板里一切字段值都是用户与模型写出的纯文本,这里只用
// createTextNode / setAttribute / textContent 落进 DOM,从不经过 innerHTML:
// 既防注入,也避开小白 X 对 innerHTML setter 的全局劫持(A5 零17)。
// 本文件只有函数,没有顶层副作用;document 在调用时才取。

const SVG_NS = "http://www.w3.org/2000/svg";

// 这些键会把字符串当 HTML 或脚本解释,一律拒收
const FORBIDDEN_KEYS = new Set(["innerHTML", "outerHTML", "html", "srcdoc", "insertAdjacentHTML"]);
// 这些属性的值若以 javascript: 开头会在点击时执行
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "poster"]);
// 这些键按属性(property)赋值:textarea 的值、勾选状态不是 HTML 属性能表达的
const PROP_KEYS = new Set(["value", "checked", "disabled", "selected", "indeterminate", "readOnly", "multiple"]);
// 其中这几个要等子节点都放进去之后再赋:h("select", {value}, ...options) 若先赋值,那时还没有选项,
// 选项放进去后浏览器默认选中第一项,值就悄悄丢了
const LATE_PROPS = new Set(["value", "checked", "selected", "indeterminate"]);

let warnedForbidden = false;

function kebab(s) {
  return String(s).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function appendChildren(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) {
      appendChildren(el, c);
    } else if (typeof c === "object" && typeof c.nodeType === "number") {
      el.appendChild(c);
    } else {
      // 数字、字符串以及其它一切值都按纯文本插入
      el.appendChild(document.createTextNode(String(c)));
    }
  }
}

// late:收集要在子节点之后赋值的属性;不给时当场赋值
function applyAttrs(el, attrs, late = null) {
  if (!attrs) return;
  for (const [key, value] of Object.entries(attrs)) {
    if (FORBIDDEN_KEYS.has(key)) {
      if (!warnedForbidden) {
        warnedForbidden = true;
        console.warn("[记恶面板] h() 拒收会按 HTML 解释的属性:", key);
      }
      continue;
    }
    if (value === null || value === undefined || value === false) continue;
    if (key === "ref") {
      if (typeof value === "function") value(el);
      continue;
    }
    if (key.startsWith("on") && key.length > 2) {
      // 只接受函数;字符串形式的内联事件属性会被浏览器当脚本执行,绝不写入
      if (typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
      continue;
    }
    if (key === "class" || key === "className") {
      const cls = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
      if (cls) el.setAttribute("class", cls);
      continue;
    }
    if (key === "style") {
      if (typeof value === "string") {
        el.setAttribute("style", value);
      } else if (typeof value === "object") {
        for (const [p, v] of Object.entries(value)) {
          if (v === null || v === undefined || v === false) continue;
          el.style.setProperty(p.startsWith("--") ? p : kebab(p), String(v));
        }
      }
      continue;
    }
    if (key === "dataset" && typeof value === "object") {
      for (const [p, v] of Object.entries(value)) {
        if (v === null || v === undefined || v === false) continue;
        el.setAttribute(`data-${kebab(p)}`, v === true ? "" : String(v));
      }
      continue;
    }
    if (key === "text") {
      el.textContent = String(value);
      continue;
    }
    if (PROP_KEYS.has(key)) {
      const v = key === "value" ? String(value) : !!value;
      if (late && LATE_PROPS.has(key)) late.push([key, v]);
      else el[key] = v;
      continue;
    }
    if (URL_ATTRS.has(key) && /^\s*javascript:/i.test(String(value))) continue;
    el.setAttribute(key, value === true ? "" : String(value));
  }
}

// h(tag, attrs, ...children) → Element
// · tag 以 "svg:" 开头时在 SVG 命名空间里创建(如 "svg:circle")
// · attrs:class/className(字符串或数组)、style(字符串或对象,对象键可为 --自定义属性)、
//   dataset(对象 → data-* 属性)、on<事件>(函数)、ref(函数,拿到元素)、text(纯文本内容)、
//   value/checked/disabled/selected 等按属性赋值(value/checked/selected/indeterminate 在子节点
//   放好之后才赋);其余经 setAttribute,true 写空串、false/null/undefined 跳过
// · children:字符串与数字一律 createTextNode;节点原样追加;数组展开;null/undefined/布尔跳过
export function h(tag, attrs, ...children) {
  const t = String(tag);
  const el = t.startsWith("svg:")
    ? document.createElementNS(SVG_NS, t.slice(4))
    : document.createElement(t);
  const late = [];
  applyAttrs(el, attrs, late);
  appendChildren(el, children);
  for (const [k, v] of late) el[k] = v;
  return el;
}

// 文档片段,children 规则同 h()
export function frag(...children) {
  const f = document.createDocumentFragment();
  appendChildren(f, children);
  return f;
}

// 以纯文本替换元素内容;null/undefined 写空串
export function text(el, v) {
  if (!el) return el;
  el.textContent = v === null || v === undefined ? "" : String(v);
  return el;
}

// 清空子节点
export function clear(el) {
  if (!el) return el;
  if (typeof el.replaceChildren === "function") {
    el.replaceChildren();
  } else {
    while (el.firstChild) el.removeChild(el.firstChild);
  }
  return el;
}

// 注册事件,返回注销函数
export function on(el, type, fn, opts) {
  if (!el || typeof fn !== "function") return () => {};
  el.addEventListener(type, fn, opts);
  return () => el.removeEventListener(type, fn, opts);
}

// 以新子节点整体替换(children 规则同 h())
export function replace(el, ...children) {
  clear(el);
  appendChildren(el, children);
  return el;
}
