// 面板 DOM 工具、图标、样式与宿主外壳的单测(设计 D10 一 19 附带、D9 U6、D7 二、十一、十二)。
// 本机没有 jsdom:测试文件里自写最小假 DOM(节点树、属性、事件登记、影子根、简单选择器),
// 并在假元素上把 innerHTML / outerHTML / insertAdjacentHTML 的每次写入记下来,断言面板从不经过它们。
// 夹具一律用占位符。运行:在扩展目录下 node --test tests/panel_dom.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { h, frag, text, clear, on, replace } from "../scripts/panel/panel_dom.js";
import { ICONS, ICON_NAMES, icon, resolveIconName } from "../scripts/panel/panel_icons.js";
import {
  GP_VAR_NAMES,
  SKIN_VARS,
  SKINS,
  ATMO_COLORS,
  PRESENCE_COLORS,
  AVATAR_PALETTE,
  getSharedSheet,
  getSharedCssText,
  adoptSharedStyles,
  applySkin,
  syncReducedMotion,
  getCustomCss,
  _resetPanelStyleForTests,
} from "../scripts/panel/panel_style.js";
import { hashText, normalizeFloorBody } from "../scripts/utils.js";

// ---------------------------------------------------------------- 最小假 DOM

function makeDom() {
  const htmlWrites = [];
  const style = () => {
    const m = new Map();
    return {
      setProperty: (k, v) => m.set(k, String(v)),
      getPropertyValue: (k) => m.get(k) ?? "",
      removeProperty: (k) => m.delete(k),
      _map: m,
    };
  };

  class FNode {
    constructor(doc, type) {
      this.ownerDocument = doc;
      this.nodeType = type;
      this.parentNode = null;
      this.childNodes = [];
      this._ls = [];
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get nextSibling() {
      const p = this.parentNode;
      return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null;
    }
    get nextElementSibling() {
      let n = this.nextSibling;
      while (n && n.nodeType !== 1) n = n.nextSibling;
      return n;
    }
    _adopt(n) {
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this;
    }
    appendChild(n) {
      if (n.nodeType === 11 && !n.host) {
        for (const c of [...n.childNodes]) this.appendChild(c);
        return n;
      }
      this._adopt(n);
      this.childNodes.push(n);
      return n;
    }
    insertBefore(n, ref) {
      if (!ref) return this.appendChild(n);
      if (n === ref) return n;
      if (n.nodeType === 11 && !n.host) {
        for (const c of [...n.childNodes]) this.insertBefore(c, ref);
        return n;
      }
      this._adopt(n);
      const i = this.childNodes.indexOf(ref);
      if (i < 0) throw new Error("参照节点不是子节点");
      this.childNodes.splice(i, 0, n);
      return n;
    }
    removeChild(n) {
      const i = this.childNodes.indexOf(n);
      if (i < 0) throw new Error("不是子节点");
      this.childNodes.splice(i, 1);
      n.parentNode = null;
      return n;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(typeof n === "string" ? this.ownerDocument.createTextNode(n) : n);
    }
    get textContent() {
      return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      if (this.nodeType === 3) {
        this.data = String(v);
        return;
      }
      this.replaceChildren();
      if (v !== "" && v !== null && v !== undefined) this.appendChild(this.ownerDocument.createTextNode(String(v)));
    }
    getRootNode() {
      let n = this;
      while (n.parentNode) n = n.parentNode;
      return n;
    }
    get isConnected() {
      const r = this.getRootNode();
      if (r === this.ownerDocument) return true;
      return !!(r.host && r.host.isConnected);
    }
    contains(n) {
      while (n) {
        if (n === this) return true;
        n = n.parentNode;
      }
      return false;
    }
    addEventListener(type, fn, opts) {
      this._ls.push({ type, fn, capture: opts === true || !!opts?.capture });
    }
    removeEventListener(type, fn, opts) {
      const cap = opts === true || !!opts?.capture;
      this._ls = this._ls.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    }
    listeners(type, capture = false) {
      return this._ls.filter((l) => l.type === type && l.capture === capture).map((l) => l.fn);
    }
    querySelectorAll(sel) {
      return queryAll(this, sel);
    }
    querySelector(sel) {
      return queryAll(this, sel)[0] ?? null;
    }
  }

  class FElement extends FNode {
    constructor(doc, tag, ns = null) {
      super(doc, 1);
      this.namespaceURI = ns;
      this.localName = tag;
      this.tagName = ns ? tag : tag.toUpperCase();
      this._attrs = new Map();
      this.style = style();
      this.shadowRoot = null;
    }
    setAttribute(k, v) {
      this._attrs.set(String(k), String(v));
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(k);
    }
    removeAttribute(k) {
      this._attrs.delete(k);
    }
    getAttributeNames() {
      return [...this._attrs.keys()];
    }
    get classList() {
      const el = this;
      const list = () => (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
      return {
        contains: (c) => list().includes(c),
        add: (...cs) => el.setAttribute("class", [...new Set([...list(), ...cs])].join(" ")),
        remove: (...cs) => el.setAttribute("class", list().filter((x) => !cs.includes(x)).join(" ")),
      };
    }
    set innerHTML(v) {
      htmlWrites.push({ el: this, prop: "innerHTML", v });
    }
    get innerHTML() {
      return "";
    }
    set outerHTML(v) {
      htmlWrites.push({ el: this, prop: "outerHTML", v });
    }
    insertAdjacentHTML(pos, v) {
      htmlWrites.push({ el: this, prop: "insertAdjacentHTML", v });
    }
    attachShadow({ mode }) {
      const r = new FShadow(this.ownerDocument, this, mode);
      this.shadowRoot = r;
      return r;
    }
    focus() {
      if (this.isConnected) this.ownerDocument._focus = this;
    }
    getBoundingClientRect() {
      return this._rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    matches(sel) {
      if (sel === ":focus-within") {
        let f = this.ownerDocument._focus;
        while (f) {
          if (f === this || this.contains(f)) return true;
          const r = f.getRootNode();
          f = r.host || null;
        }
        return false;
      }
      return matchSimple(this, parseSimple(sel), null);
    }
  }

  // 下拉框:按浏览器的行为建模——值在赋值那一刻按现有选项找,找不到就不选;放进第一个选项时若还没有
  // 选中项就默认选中它(h() 若先赋 value 再放选项,值就会丢)
  class FSelect extends FElement {
    constructor(doc) {
      super(doc, "select");
      this.selectedIndex = -1;
    }
    get options() {
      return this.children.filter((c) => c.localName === "option");
    }
    _optVal(o) {
      return o.value !== undefined ? String(o.value) : o.textContent;
    }
    get value() {
      const o = this.options[this.selectedIndex];
      return o ? this._optVal(o) : "";
    }
    set value(v) {
      this.selectedIndex = this.options.findIndex((o) => this._optVal(o) === String(v));
    }
    appendChild(n) {
      const r = super.appendChild(n);
      if (n.localName === "option") {
        if (n.selected === true) this.selectedIndex = this.options.indexOf(n);
        else if (this.selectedIndex < 0) this.selectedIndex = this.options.indexOf(n);
      }
      return r;
    }
  }

  class FShadow extends FNode {
    constructor(doc, host, mode) {
      super(doc, 11);
      this.host = host;
      this.mode = mode;
    }
    get activeElement() {
      let el = this.ownerDocument._focus;
      while (el) {
        const r = el.getRootNode();
        if (r === this) return el;
        el = r.host || null;
      }
      return null;
    }
  }

  class FDoc extends FNode {
    constructor() {
      super(null, 9);
      this.ownerDocument = this;
      this._focus = null;
      this.documentElement = new FElement(this, "html");
      this.appendChild(this.documentElement);
      this.body = new FElement(this, "body");
      this.documentElement.appendChild(this.body);
    }
    createElement(t) {
      const tag = String(t).toLowerCase();
      return tag === "select" ? new FSelect(this) : new FElement(this, tag);
    }
    createElementNS(ns, t) {
      return new FElement(this, String(t), ns);
    }
    createTextNode(d) {
      const n = new FNode(this, 3);
      n.data = String(d);
      return n;
    }
    createDocumentFragment() {
      return new FNode(this, 11);
    }
    get activeElement() {
      let el = this._focus;
      if (!el || !el.isConnected) return this.body;
      for (;;) {
        const r = el.getRootNode();
        if (r.host) el = r.host;
        else return el;
      }
    }
    getElementById(id) {
      return queryAll(this, `#${id}`)[0] ?? null;
    }
  }

  // 只支持面板实际用到的选择器:复合选择器(标签、#id、.类、[属性="值"]、:scope)与 " "、">" 两种组合符
  function parseSimple(s) {
    const out = { scope: false, tag: null, id: null, classes: [], attrs: [] };
    if (s === ":scope") {
      out.scope = true;
      return out;
    }
    const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
    let m;
    while ((m = re.exec(s))) {
      if (m[1]) out.tag = m[1].toLowerCase();
      else if (m[2]) out.id = m[2];
      else if (m[3]) out.classes.push(m[3]);
      else if (m[4]) out.attrs.push([m[4], m[5] ?? null]);
    }
    return out;
  }
  function parseSel(sel) {
    const parts = [];
    let comb = null;
    const re = /\s*(>)\s*|\s+|([^\s>]+)/g;
    let m;
    const s = sel.trim();
    while ((m = re.exec(s))) {
      if (m[1]) comb = ">";
      else if (m[2]) {
        parts.push({ comb: parts.length ? comb || " " : null, simple: parseSimple(m[2]) });
        comb = null;
      }
    }
    return parts;
  }
  function matchSimple(el, sp, scopeEl) {
    if (!el || el.nodeType !== 1) return sp.scope && el === scopeEl;
    if (sp.scope) return el === scopeEl;
    if (sp.tag && el.localName.toLowerCase() !== sp.tag) return false;
    if (sp.id && el.getAttribute("id") !== sp.id) return false;
    for (const c of sp.classes) if (!el.classList.contains(c)) return false;
    for (const [k, v] of sp.attrs) {
      const a = el.getAttribute(k);
      if (a === null || (v !== null && a !== v)) return false;
    }
    return true;
  }
  function chain(el, parts, i, scopeEl) {
    if (!matchSimple(el, parts[i].simple, scopeEl)) return false;
    if (i === 0) return true;
    if (parts[i].comb === ">") return !!el.parentNode && chain(el.parentNode, parts, i - 1, scopeEl);
    for (let a = el.parentNode; a; a = a.parentNode) if (chain(a, parts, i - 1, scopeEl)) return true;
    return false;
  }
  function queryAll(root, sel) {
    const parts = parseSel(sel);
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType !== 1) continue;
        if (chain(c, parts, parts.length - 1, root)) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  }

  const doc = new FDoc();
  const win = {
    innerWidth: 1024,
    innerHeight: 800,
    visualViewport: null,
    _ls: [],
    addEventListener(type, fn, opts) {
      this._ls.push({ type, fn, capture: opts === true || !!opts?.capture });
    },
    removeEventListener(type, fn, opts) {
      const cap = opts === true || !!opts?.capture;
      this._ls = this._ls.filter((l) => !(l.type === type && l.fn === fn && l.capture === cap));
    },
    listeners(type, capture = false) {
      return this._ls.filter((l) => l.type === type && l.capture === capture).map((l) => l.fn);
    },
  };
  return { doc, win, htmlWrites, FElement };
}

const dom = makeDom();
globalThis.document = dom.doc;
globalThis.window = dom.win;
globalThis.addEventListener = dom.win.addEventListener.bind(dom.win);
globalThis.removeEventListener = dom.win.removeEventListener.bind(dom.win);

function keyEvent(type, key, target, extra = {}) {
  return {
    type,
    key,
    target,
    stopped: false,
    prevented: false,
    ...extra,
    composedPath() {
      const out = [];
      for (let n = target; n; n = n.parentNode || n.host || null) out.push(n);
      return out;
    },
    stopPropagation() {
      this.stopped = true;
    },
    preventDefault() {
      this.prevented = true;
    },
  };
}

// ---------------------------------------------------------------- h() 与小工具

test("h():字符串子节点一律成为文本节点,带尖括号的值原样显示,不写 innerHTML", () => {
  const before = dom.htmlWrites.length;
  const el = h("div", { class: "gp-x" }, "<b>占位值</b>", 42, ["<i>甲</i>", ["乙"]], null, undefined, false, true);
  assert.equal(el.tagName, "DIV");
  assert.equal(el.children.length, 0, "没有任何值被解析成元素");
  assert.deepEqual(el.childNodes.map((n) => n.nodeType), [3, 3, 3, 3]);
  assert.equal(el.textContent, "<b>占位值</b>42<i>甲</i>乙");
  assert.equal(dom.htmlWrites.length, before);
});

test("h():拒收 innerHTML/outerHTML/html/srcdoc 属性、字符串形式的内联事件与 javascript: 链接", () => {
  const before = dom.htmlWrites.length;
  const warn = console.warn;
  console.warn = () => {};
  let clicked = 0;
  try {
    const el = h("a", {
      innerHTML: "<img src=x>",
      outerHTML: "<p>",
      html: "<p>",
      srcdoc: "<p>",
      onclick: () => clicked++,
      onmouseover: "alert(1)",
      href: "javascript:alert(1)",
    });
    assert.equal(dom.htmlWrites.length, before, "innerHTML setter 从未被调用");
    for (const k of ["innerHTML", "outerHTML", "html", "srcdoc", "onmouseover", "onclick", "href"]) {
      assert.equal(el.getAttribute(k), null, `${k} 没有写成属性`);
    }
    assert.equal(el.listeners("click").length, 1);
    el.listeners("click")[0]();
    assert.equal(clicked, 1);
    assert.equal(el.listeners("mouseover").length, 0);
    const ok = h("a", { href: "https://example.invalid/占位" });
    assert.equal(ok.getAttribute("href"), "https://example.invalid/占位");
  } finally {
    console.warn = warn;
  }
});

test("h():class、style、dataset、text、属性值与布尔属性的写法", () => {
  const el = h("input", {
    class: ["gp-a", null, "gp-b"],
    style: { color: "red", "--gp-accent": "#000", marginTop: "1px", skip: null },
    dataset: { gpAction: "toggle", gpEmpty: true, gone: false },
    value: 0,
    checked: true,
    disabled: false,
    "aria-label": "占位",
    hidden: true,
    title: null,
  });
  assert.equal(el.getAttribute("class"), "gp-a gp-b");
  assert.equal(el.style.getPropertyValue("color"), "red");
  assert.equal(el.style.getPropertyValue("--gp-accent"), "#000");
  assert.equal(el.style.getPropertyValue("margin-top"), "1px");
  assert.equal(el.style._map.has("skip"), false);
  assert.equal(el.getAttribute("data-gp-action"), "toggle");
  assert.equal(el.getAttribute("data-gp-empty"), "");
  assert.equal(el.getAttribute("data-gone"), null);
  assert.equal(el.value, "0", "value 按属性赋值且转成字符串");
  assert.equal(el.checked, true);
  assert.equal(el.getAttribute("value"), null);
  assert.equal(el.getAttribute("aria-label"), "占位");
  assert.equal(el.getAttribute("hidden"), "");
  assert.equal(el.getAttribute("title"), null);
  const t = h("span", { text: "<b>纯文本</b>" });
  assert.equal(t.children.length, 0);
  assert.equal(t.textContent, "<b>纯文本</b>");
  const s = h("div", { style: "display:none" });
  assert.equal(s.getAttribute("style"), "display:none");
  let got = null;
  const r = h("div", { ref: (x) => (got = x) });
  assert.equal(got, r);
});

test("h():svg: 前缀在 SVG 命名空间里建元素", () => {
  const c = h("svg:circle", { r: 3, cx: 4 });
  assert.equal(c.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(c.localName, "circle");
  assert.equal(c.getAttribute("r"), "3");
});

test("text / clear / replace / frag / on", () => {
  const before = dom.htmlWrites.length;
  const el = h("div", {}, h("span", {}, "旧"));
  text(el, "<i>新</i>");
  assert.equal(el.children.length, 0);
  assert.equal(el.textContent, "<i>新</i>");
  text(el, null);
  assert.equal(el.textContent, "");
  assert.equal(text(null, "x"), null);
  el.appendChild(h("b", {}, "一"));
  el.appendChild(h("b", {}, "二"));
  clear(el);
  assert.equal(el.childNodes.length, 0);
  replace(el, "甲", h("i", {}, "乙"), ["丙"]);
  assert.equal(el.textContent, "甲乙丙");
  const f = frag("一", h("b", {}, "二"));
  const host = h("div", {}, f);
  assert.equal(host.textContent, "一二");
  let n = 0;
  const off = on(host, "click", () => n++);
  host.listeners("click")[0]();
  off();
  assert.equal(host.listeners("click").length, 0);
  assert.equal(n, 1);
  assert.equal(typeof on(null, "click", () => {}), "function");
  assert.equal(dom.htmlWrites.length, before);
});

// ---------------------------------------------------------------- 图标

const DESIGN_ICONS = [
  "锁", "解锁", "撤销", "重做", "历史", "钉选", "复制", "眼睛开", "眼睛关", "展开", "收起", "刷新", "时钟", "警告",
  "加载", "编辑", "删除", "确认", "取消", "加号", "搜索", "跳转", "地点", "天气", "用户", "多人", "筛选", "导出",
  "更多", "闪电", "扫帚", "保存",
];

test("图标:设计列出的 32 个图标都有内联 SVG 路径,中文名与 Font Awesome 原名都能解析", () => {
  assert.equal(ICON_NAMES.length, 32);
  for (const zh of DESIGN_ICONS) {
    const key = resolveIconName(zh);
    assert.ok(key, `缺少图标 ${zh}`);
    assert.match(ICONS[key].viewBox, /^0 0 \d+ \d+$/);
    assert.ok(ICONS[key].d.startsWith("M"));
  }
  assert.equal(new Set(DESIGN_ICONS.map(resolveIconName)).size, 32);
  assert.equal(resolveIconName("trash-can"), "delete");
  assert.equal(resolveIconName("不存在的名字"), null);
});

test("icon():svg + path,fill 为 currentColor,标题为纯文本,认不出的名字给占位", () => {
  const before = dom.htmlWrites.length;
  const s = icon("lock", { size: 14 });
  assert.equal(s.localName, "svg");
  assert.equal(s.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(s.getAttribute("fill"), "currentColor");
  assert.equal(s.getAttribute("width"), "14px");
  assert.equal(s.getAttribute("aria-hidden"), "true");
  assert.equal(s.children[0].localName, "path");
  assert.equal(s.children[0].getAttribute("d"), ICONS.lock.d);
  const t = icon("锁", { title: "<b>占位</b>" });
  assert.equal(t.getAttribute("role"), "img");
  assert.equal(t.children[0].localName, "title");
  assert.equal(t.children[0].textContent, "<b>占位</b>");
  const miss = icon("没有这个");
  assert.equal(miss.getAttribute("data-gp-icon-missing"), "没有这个");
  assert.equal(miss.children.length, 0);
  assert.equal(dom.htmlWrites.length, before);
});

// ---------------------------------------------------------------- 样式与皮肤

test("皮肤变量:四套皮肤各给全 14 个变量;跟随主题只用酒馆真实变量名,不用 --smart-*", () => {
  assert.equal(GP_VAR_NAMES.length, 14);
  for (const skin of ["ink", "theme", "neon", "paper"]) {
    assert.deepEqual(Object.keys(SKIN_VARS[skin]).sort(), [...GP_VAR_NAMES].sort(), skin);
  }
  const themeVals = Object.values(SKIN_VARS.theme).join(" ");
  for (const v of ["--SmartThemeBodyColor", "--SmartThemeEmColor", "--SmartThemeQuoteColor", "--SmartThemeBotMesBlurTintColor", "--SmartThemeShadowColor", "--mainFontFamily", "--monoFontFamily"]) {
    assert.ok(themeVals.includes(v), v);
  }
  const css = getSharedCssText();
  assert.ok(!/--smart-/.test(css), "共享样式不含酒馆里不存在的 --smart-* 变量");
  assert.ok(!themeVals.includes("--SmartThemeBorderColor"), "线与卡边用正文色混合");
  assert.equal(SKIN_VARS.neon["--gp-accent"], "#ff2d55");
  assert.equal(SKIN_VARS.paper["--gp-bg"], "#faf7f0");
  assert.deepEqual([...SKINS], ["ink", "theme", "neon", "paper", "classic"]);
  assert.ok(css.includes(':host([data-grudge-skin="neon"])'));
  assert.ok(css.includes(':host([data-grudge-skin="ink"])'));
  assert.ok(css.includes("color-scheme: dark"));
  assert.ok(css.includes('calc(var(--mainFontSize, 15px) * 0.8)'));
  assert.ok(css.includes(':host([data-reduce-motion="1"])'));
  assert.ok(!css.replace(/\/\*[\s\S]*?\*\//g, "").includes(":host-context"), "规则里不用 :host-context");
  assert.ok(css.includes(':host([data-last="1"]) { padding-bottom: 45px; }'));
});

test("共享常量:五种氛围色与美化模板同源,在场标签四色,头像色板 8 + 5", () => {
  assert.deepEqual(Object.keys(ATMO_COLORS), ["Daily", "Event", "Mechanism", "Rule", "Sexual"]);
  assert.equal(ATMO_COLORS.Event.bg, "linear-gradient(135deg, #ef4444, #b91c1c)");
  assert.deepEqual(Object.keys(PRESENCE_COLORS), ["在场", "离场", "已死亡", "永久退场"]);
  assert.equal(AVATAR_PALETTE.女.length, 8);
  assert.equal(AVATAR_PALETTE.男.length, 5);
});

test("adoptSharedStyles / applySkin / syncReducedMotion:样式以 textContent 放进影子根,自定义 CSS 排在共享样式之后", () => {
  const before = dom.htmlWrites.length;
  assert.equal(typeof getSharedSheet(), "string", "不支持可构造样式表时退回 CSS 字符串");
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.appendChild(document.createElement("div"));
  adoptSharedStyles(root);
  const shared = root.children[0];
  assert.equal(shared.localName, "style");
  assert.equal(shared.getAttribute("data-gp-shared"), "1");
  assert.equal(shared.textContent, getSharedCssText());
  applySkin(host, "neon", ".gp-bar { outline: 1px solid; }");
  assert.equal(host.getAttribute("data-grudge-skin"), "neon");
  const custom = root.children[1];
  assert.equal(custom.getAttribute("data-gp-custom"), "1");
  assert.equal(custom.textContent, ".gp-bar { outline: 1px solid; }");
  applySkin(host, "不存在的皮肤", "");
  assert.equal(host.getAttribute("data-grudge-skin"), "theme");
  assert.equal(root.children.filter((c) => c.getAttribute("data-gp-custom")).length, 0, "自定义 CSS 为空时移除");
  assert.equal(syncReducedMotion(host, "on"), true);
  assert.equal(host.getAttribute("data-reduce-motion"), "1");
  syncReducedMotion(host, "off");
  assert.equal(host.getAttribute("data-reduce-motion"), "0");
  document.body.classList.add("reduced-motion");
  syncReducedMotion(host, "auto");
  assert.equal(host.getAttribute("data-reduce-motion"), "1", "auto 时跟随 body 的 reduced-motion 类");
  document.body.classList.remove("reduced-motion");
  syncReducedMotion(host, "auto");
  assert.equal(host.getAttribute("data-reduce-motion"), "0");
  assert.equal(dom.htmlWrites.length, before);
});

// ---------------------------------------------------------------- 宿主外壳(panel_host)

const FORBIDDEN_HOST_CLASSES = [
  "mes", "mes_text", "mes_block", "last_mes", "interactable", "custom_interactable", "menu_button",
  "mes_button", "swipe_left", "swipe_right", "auto-select",
];

const rawHash = (t) => hashText(normalizeFloorBody(t));
let uidSeq = 0;
function v7(body, tag) {
  return {
    世界: { 时间: "2000/01/01 00:00", 当前地点: `地点${tag}`, 天气: `天气${tag}`, 氛围标签: "Daily" },
    $meta: { v: 2, pipeline: "v7", floor_uid: `f${String(++uidSeq).padStart(12, "0")}`, raw_hash: rawHash(body), round: 1, rev: 1 },
  };
}
function aiMsg(body, grudge) {
  return { is_user: false, mes: body, swipes: [body], swipe_id: 0, send_date: `SD${body}`, variables: [grudge ? { grudge_data: grudge } : {}] };
}
function userMsg(t) {
  return { is_user: true, mes: t, swipes: [t], swipe_id: 0, send_date: `SD${t}`, variables: [{}] };
}

function mesEl(idx, { withMedia = true, last = false } = {}) {
  const el = h("div", { class: last ? "mes last_mes" : "mes", mesid: idx });
  const block = h("div", { class: "mes_block" }, h("div", { class: "mes_text" }, "<p>正文占位</p>"));
  if (withMedia) block.appendChild(h("div", { class: "mes_media_wrapper" }));
  el.appendChild(block);
  return el;
}

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// 酒馆 eventSource 的替身:记下注册的事件名与处理函数,后面的用例可以直接触发(initPanelHost 只注册一次)
const stEs = {
  names: [],
  fns: {},
  makeLast(name, fn) {
    this.names.push(name);
    this.fns[name] = fn;
  },
  on(name, fn) {
    this.names.push(name);
    this.fns[name] = fn;
  },
};

test("宿主:挂在 .mes_block 的媒体区之前,无 mesid 与禁用类,有 data-swipe-ignore;按键在宿主上 stopPropagation 不 preventDefault", async () => {
  const H = await import("../scripts/panel/panel_host.js");
  const before = dom.htmlWrites.length;
  const chatEl = h("div", { id: "chat" }, mesEl(0), mesEl(1), mesEl(2, { withMedia: false, last: true }), mesEl(3, { last: false }));
  // 第 3 个元素对应的楼不存在:不挂
  document.body.appendChild(chatEl);
  const b0 = "正文占位零";
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位"), aiMsg("正文占位二")];
  const es = stEs;
  const flags = { master: true, status: true, settings: { mode: "both", skin: "neon", expand: "collapsed", show_inherited: false } };
  const ctx = { chat, chatId: "占位聊天", eventSource: es, eventTypes: {}, swipe: { state: () => "none" } };
  const api = H.initPanelHost({
    getContext: () => ctx,
    getPanelSettings: () => flags.settings,
    isMasterOn: () => flags.master,
    isStatusOn: () => flags.status,
    getPipeline: () => "v7",
    getActiveModules: () => [],
    getBusyInfo: () => null,
    statusLogic: {},
  });
  assert.equal(typeof api.scheduleReconcile, "function");
  await wait();

  const hostsOf = () => document.querySelectorAll("#chat .grudge-host");
  assert.equal(hostsOf().length, 2, "AI 楼各挂一个,用户楼与不存在的楼不挂");
  const [el0, el1, el2, el3] = chatEl.children;
  assert.equal(el1.querySelector(":scope > .mes_block > .grudge-host"), null);
  assert.equal(el3.querySelector(":scope > .mes_block > .grudge-host"), null);

  const block0 = el0.querySelector(":scope > .mes_block");
  const host0 = block0.children[1];
  assert.deepEqual(block0.children.map((c) => c.getAttribute("class")), ["mes_text", "grudge-host", "mes_media_wrapper"], "插在媒体区之前");
  const block2 = el2.querySelector(":scope > .mes_block");
  const host2 = block2.children[1];
  assert.deepEqual(block2.children.map((c) => c.getAttribute("class")), ["mes_text", "grudge-host"], "没有媒体区时放在正文之后");

  for (const host of [host0, host2]) {
    assert.equal(host.getAttribute("class"), "grudge-host");
    assert.equal(host.getAttribute("data-swipe-ignore"), "true");
    assert.equal(host.getAttribute("data-grudge-host"), "1");
    assert.equal(host.hasAttribute("mesid"), false, "不带 mesid");
    for (const c of FORBIDDEN_HOST_CLASSES) assert.equal(host.classList.contains(c), false, c);
    assert.ok(host.shadowRoot, "开了 Shadow DOM");
    assert.equal(host.getAttribute("data-grudge-skin"), "neon");
    for (const t of ["keydown", "keyup", "keypress"]) {
      const ls = host.listeners(t);
      assert.ok(ls.length >= 1, `${t} 有冒泡监听`);
      for (const key of ["ArrowLeft", "ArrowRight", "Escape", "Enter"]) {
        const ev = keyEvent(t, key, host, { ctrlKey: key === "Enter" });
        for (const fn of ls) fn(ev);
        assert.equal(ev.stopped, true, `${t} ${key} 被拦下`);
        assert.equal(ev.prevented, false, `${t} ${key} 不 preventDefault`);
      }
    }
  }
  assert.equal(host0.getAttribute("data-last"), "0");
  assert.equal(host2.getAttribute("data-last"), "1", "镜像父 .mes 的 last_mes");
  assert.equal(H.getHostState(host0).role, "latest_status");
  assert.equal(H.getHostState(host2).role, "latest_ai_pending");
  assert.equal(H.getHost(0), host0);
  // 字段值以纯文本进状态条
  assert.ok(host0.shadowRoot.textContent.includes("地点A"));
  assert.ok(host2.shadowRoot.textContent.includes("地点A"), "尚无快照的最新 AI 楼显示继承的读数");

  // 不在 document 上挂任何监听;事件清单
  assert.equal(document.listeners("keydown").length + document.listeners("keydown", true).length, 0);
  for (const n of [
    "character_message_rendered", "user_message_rendered", "message_updated", "message_edited", "message_swiped",
    "message_swipe_deleted", "message_deleted", "more_messages_loaded", "chat_id_changed", "chatLoaded",
    "generation_started", "generation_ended", "generation_stopped",
  ]) {
    assert.ok(es.names.includes(n), `监听 ${n}`);
  }
  assert.ok(!es.names.includes("stream_token_received"), "不监听流式 token");
  const winTypes = new Set(dom.win._ls.map((l) => l.type));
  for (const n of [
    "grudge:status_updated", "grudge:status_sync_queued", "grudge:status_sync_start", "grudge:status_sync_end",
    "grudge:status_countdown", "grudge:gen_lifecycle", "grudge:failure_recorded", "grudge:save_state",
    "grudge:master_changed", "grudge:status_enabled_changed", "grudge:panel_settings_changed", "grudge:status_settings_changed",
  ]) {
    assert.ok(winTypes.has(n), `监听 ${n}`);
  }

  // 删除模式下点面板不选中整楼
  const clickEv = () => ({ stopped: false, stopPropagation() { this.stopped = true; } });
  const clickLs = host0.listeners("click");
  let ev = clickEv();
  for (const fn of clickLs) fn(ev);
  assert.equal(ev.stopped, false);
  const delBtn = h("div", { id: "dialogue_del_mes" });
  document.body.appendChild(delBtn);
  ev = clickEv();
  for (const fn of clickLs) fn(ev);
  assert.equal(ev.stopped, true, "删除模式下拦下 click");
  delBtn.remove();

  // 元素被改绑到别的消息对象:整个宿主按新消息重建
  chat[0] = { ...chat[0] };
  H.scheduleReconcile(0);
  await wait();
  const host0b = el0.querySelector(":scope > .mes_block > .grudge-host");
  assert.ok(host0b && host0b !== host0, "重建了宿主");
  assert.equal(host0.isConnected, false);

  // 继承楼缺省不显示任何内容
  // 原先对不上楼的第 3 个元素现在对应新的用户楼,另加第 4 楼
  chat.push(userMsg("输入占位二"), aiMsg("正文占位四"));
  const el4 = mesEl(4, { last: true });
  el2.setAttribute("class", "mes");
  chatEl.appendChild(el4);
  // 第 2 楼不再是最新 AI 楼,也没有快照:继承楼
  H.scheduleReconcile("all");
  await wait();
  const host2b = el2.querySelector(":scope > .mes_block > .grudge-host");
  assert.equal(H.getHostState(host2b).role, "inherited");
  assert.equal(host2b.getAttribute("data-grudge-empty"), "1");
  assert.equal(host2b.getAttribute("data-last"), "0");
  flags.settings = { ...flags.settings, show_inherited: true };
  for (const fn of dom.win.listeners("grudge:panel_settings_changed")) fn({ detail: { scope: "global" } });
  await wait();
  assert.equal(host2b.hasAttribute("data-grudge-empty"), false);
  assert.ok(host2b.shadowRoot.textContent.includes("继承自 #0"));
  // 墨卷皮肤(10/6 新增、代码缺省)要原样落到宿主上,不能被宿主自己的取值表归一回跟随主题
  flags.settings = { ...flags.settings, skin: "ink" };
  for (const fn of dom.win.listeners("grudge:panel_settings_changed")) fn({ detail: { scope: "card" } });
  await wait();
  for (const host of hostsOf()) assert.equal(host.getAttribute("data-grudge-skin"), "ink");
  flags.settings = { ...flags.settings, skin: "neon" };
  for (const fn of dom.win.listeners("grudge:panel_settings_changed")) fn({ detail: { scope: "card" } });
  await wait();

  // 总开关关闭:全部宿主移除;再打开重新挂载
  flags.master = false;
  for (const fn of dom.win.listeners("grudge:master_changed")) fn({ detail: { on: false } });
  assert.equal(hostsOf().length, 0, "立即移除");
  flags.master = true;
  for (const fn of dom.win.listeners("grudge:master_changed")) fn({ detail: { on: true } });
  await wait();
  assert.equal(hostsOf().length, 3);
  // 楼层显示模式为旧宏:不挂
  flags.settings = { ...flags.settings, mode: "legacy" };
  H.scheduleReconcile("all");
  await wait();
  assert.equal(hostsOf().length, 0);

  assert.equal(dom.htmlWrites.length, before, "整个过程没有任何 innerHTML 写入");
  H.destroyAllHosts("test_end");
  chatEl.remove();
});

// ---------------------------------------------------------------- 核验第 1 轮的回归用例

test("h():value 等在子节点之后赋值,下拉框带选项与 value 时选中对应项", () => {
  const sel = h("select", { value: "乙" }, h("option", { value: "甲" }, "占位甲"), h("option", { value: "乙" }, "占位乙"), h("option", { value: "丙" }, "占位丙"));
  assert.equal(sel.value, "乙", "没有落回第一项");
  assert.equal(sel.selectedIndex, 1);
  // 数组形式的选项同样
  const sel2 = h("select", { value: "丙" }, ["甲", "乙", "丙"].map((v) => h("option", { value: v }, v)));
  assert.equal(sel2.value, "丙");
  // 选项自己的 value 也在其文本之后赋,取值不受影响
  const opt = h("option", { value: "占位值" }, "占位文本");
  assert.equal(opt.value, "占位值");
  assert.equal(opt.textContent, "占位文本");
  // 勾选框
  const cb = h("input", { type: "checkbox", checked: true });
  assert.equal(cb.checked, true);
});

// 可构造样式表的替身:只记下文本
class FakeSheet {
  constructor() {
    this.cssText = "";
  }
  replaceSync(t) {
    this.cssText = String(t);
  }
}

test("可构造样式表模式:自定义 CSS 做成样式表排在 adoptedStyleSheets 末尾,为空时摘掉;同一段 CSS 共用一张表", () => {
  const before = dom.htmlWrites.length;
  globalThis.CSSStyleSheet = FakeSheet;
  _resetPanelStyleForTests();
  try {
    const shared = getSharedSheet();
    assert.ok(shared instanceof FakeSheet, "支持时返回可构造样式表");
    const mk = () => {
      const host = document.createElement("div");
      const root = host.attachShadow({ mode: "open" });
      root.adoptedStyleSheets = [];
      root.appendChild(document.createElement("div"));
      adoptSharedStyles(root);
      return { host, root };
    };
    const { host, root } = mk();
    assert.deepEqual(root.adoptedStyleSheets, [shared]);
    assert.equal(root.children.filter((c) => c.localName === "style").length, 0, "不再放 <style>");
    const css = ".gp-btn { color: rgb(255, 0, 0); }";
    applySkin(host, "neon", css);
    assert.equal(host.getAttribute("data-grudge-skin"), "neon");
    assert.equal(root.adoptedStyleSheets.length, 2);
    assert.equal(root.adoptedStyleSheets[0], shared, "共享样式在前");
    const custom = root.adoptedStyleSheets[1];
    assert.ok(custom instanceof FakeSheet);
    assert.equal(custom.cssText, css, "自定义 CSS 在后,同等优先级下覆盖共享样式");
    assert.equal(root.children.filter((c) => c.getAttribute("data-gp-custom")).length, 0, "不用会被压住的 <style>");
    assert.equal(getCustomCss(host), css);
    // 重绘时内容不变:不重设数组(不触发整根样式重算)
    const arr = root.adoptedStyleSheets;
    applySkin(host, "neon", css);
    assert.equal(root.adoptedStyleSheets, arr);
    // 别的宿主同一段 CSS:共用同一张表
    const b = mk();
    applySkin(b.host, "paper", css);
    assert.equal(b.root.adoptedStyleSheets[1], custom);
    // 再次挂共享样式(页签重建)自定义表仍排最后
    root.adoptedStyleSheets = [custom, shared];
    adoptSharedStyles(root);
    assert.deepEqual(root.adoptedStyleSheets, [shared, custom]);
    // 换一段 CSS:旧表摘掉换新表
    applySkin(host, "neon", ".gp-bar { outline: 1px solid; }");
    assert.equal(root.adoptedStyleSheets.length, 2);
    assert.notEqual(root.adoptedStyleSheets[1], custom);
    assert.equal(root.adoptedStyleSheets[1].cssText, ".gp-bar { outline: 1px solid; }");
    // 为空时从数组里去掉
    applySkin(host, "theme", "  ");
    assert.deepEqual(root.adoptedStyleSheets, [shared]);
    assert.equal(getCustomCss(host), "");
    assert.equal(dom.htmlWrites.length, before);
  } finally {
    delete globalThis.CSSStyleSheet;
    _resetPanelStyleForTests();
  }
  assert.equal(typeof getSharedSheet(), "string", "复位后回到 <style> 退回路径");
});

test("骨架屏的渐变色标只用纯色(霓虹皮肤的 --gp-card 本身是渐变,不能当色标)", () => {
  const css = getSharedCssText();
  const at = css.indexOf(".gp-skeleton {");
  assert.ok(at >= 0);
  const rule = css.slice(at, css.indexOf("}", at));
  assert.ok(rule.includes("linear-gradient("));
  assert.ok(!rule.includes("--gp-card"), "不拿 --gp-card 当色标");
  assert.ok(rule.includes("color-mix(in srgb, var(--gp-text)"));
});

// 新用例共用的宿主环境:每个用例一个新聊天,结束时拆掉
let hostChatSeq = 0;
async function setupHost({ chat, settings, busy = null, extra = {} }) {
  const H = await import("../scripts/panel/panel_host.js");
  const chatEl = h("div", { id: "chat" }, ...chat.map((_, i) => mesEl(i, { last: i === chat.length - 1 })));
  document.body.appendChild(chatEl);
  const state = { chat, settings, busy, chatId: `占位聊天-${++hostChatSeq}`, swipe: "none" };
  const ctx = {
    get chat() {
      return state.chat;
    },
    get chatId() {
      return state.chatId;
    },
    eventSource: stEs,
    eventTypes: {},
    swipe: { state: () => state.swipe },
  };
  H.initPanelHost({
    getContext: () => ctx,
    getPanelSettings: () => state.settings,
    isMasterOn: () => true,
    isStatusOn: () => true,
    getPipeline: () => "v7",
    getActiveModules: () => [],
    getBusyInfo: () => state.busy,
    floorIo: undefined,
    isFloorWriteBlocked: undefined,
    loadEdit: undefined,
    statusLogic: {},
    ...extra,
  });
  await wait();
  const hostAt = (i) => chatEl.children[i]?.querySelector(":scope > .mes_block > .grudge-host") ?? null;
  const st = (i) => H.getHostState(hostAt(i));
  const addMes = (i) => {
    for (const el of chatEl.children) el.setAttribute("class", "mes");
    chatEl.appendChild(mesEl(i, { last: true }));
  };
  const done = () => {
    H.destroyAllHosts("test_end");
    chatEl.remove();
  };
  return { H, chatEl, state, hostAt, st, addMes, done };
}

const winFire = (name, detail) => {
  for (const fn of dom.win.listeners(name)) fn({ detail });
};

test("展开:expand 为 latest 时只在宿主首次挂载时展开最新状态楼;回退或换新的最新状态楼都不自动展开,展开的也不自动折叠", async () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位一"), aiMsg(b2, v7(b2, "B"))];
  const env = await setupHost({ chat, settings: { mode: "both", skin: "theme", expand: "latest" } });
  const { H, state, st, addMes } = env;
  try {
    assert.equal(st(2).role, "latest_status");
    assert.equal(st(2).expanded, true, "首次挂载时就是最新状态楼:展开");
    assert.equal(st(0).expanded, false);

    // 对最新状态楼右划、新 swipe 生成中:当前格越界,最新状态楼暂时回退到 #0
    chat[2].swipe_id = 1;
    H.scheduleReconcile("all");
    await wait();
    assert.equal(st(0).role, "latest_status");
    assert.equal(st(0).expanded, false, "回退成最新状态楼的旧楼不自动展开");
    assert.equal(st(2).expanded, true, "展开过的楼不自动折叠");
    chat[2].swipe_id = 0;
    H.scheduleReconcile("all");
    await wait();
    assert.equal(st(0).expanded, false, "回到原样后 #0 仍折叠");

    // 新一轮:新楼挂载时尚无快照,之后写入成为最新状态楼,也不自动展开
    chat.push(userMsg("输入占位三"), aiMsg("正文占位四"));
    addMes(3);
    addMes(4);
    H.scheduleReconcile(4);
    await wait();
    assert.equal(st(4).role, "latest_ai_pending");
    assert.equal(st(4).expanded, false);
    // 写入函数在同一个消息对象上换新的变量对象(换掉消息对象本身属于改绑,按新消息重建宿主)
    chat[4].variables = [{ grudge_data: v7("正文占位四", "C") }];
    H.scheduleReconcile(4);
    await wait();
    assert.equal(st(4).role, "latest_status");
    assert.equal(st(4).expanded, false, "不是首次挂载:不自动展开");
    assert.equal(st(2).expanded, true);

    // 换聊天(整聊天重载)后宿主全部重新挂载:这时的最新状态楼展开,其余不展开
    state.chatId = `${state.chatId}-重载`;
    H.scheduleReconcile("all");
    await wait();
    assert.equal(st(4).expanded, true);
    assert.equal(st(2).expanded, false);
    assert.equal(st(0).expanded, false);
  } finally {
    env.done();
  }
});

test("划到已有的格:message_swiped 到来时还在划动中被推迟,swipe 状态复位后不再有事件也会补一次对账", async () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const b2b = "正文占位二乙";
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位一"), aiMsg(b2, v7(b2, "B"))];
  chat[2].swipes = [b2, b2b];
  chat[2].variables = [{ grudge_data: v7(b2, "B") }, { grudge_data: v7(b2b, "C") }];
  const env = await setupHost({ chat, settings: { mode: "both", skin: "theme", expand: "collapsed" } });
  const { H, state, st } = env;
  try {
    assert.equal(st(2).fullVm.data.世界.当前地点, "地点B");
    // 酒馆的顺序:先换格、发 message_swiped(此时仍在划动中),动画结束才复位状态,之后没有事件
    state.swipe = "swiping";
    chat[2].swipe_id = 1;
    chat[2].mes = b2b;
    H.scheduleReconcile(2);
    await wait();
    assert.equal(st(2).fullVm.data.世界.当前地点, "地点B", "划动中末楼推迟");
    state.swipe = "none";
    await wait(400);
    assert.equal(st(2).fullVm.data.世界.当前地点, "地点C", "状态复位后自动补对账");
  } finally {
    env.done();
  }
});

test("角色:新的 AI 楼到来时前一个最新 AI 楼一并重算,不再停在 latest_ai_pending", async () => {
  const b0 = "正文占位零";
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位一"), aiMsg("正文占位二")];
  const env = await setupHost({ chat, settings: { mode: "both", skin: "theme", expand: "collapsed" } });
  const { H, st, addMes } = env;
  try {
    assert.equal(st(2).role, "latest_ai_pending");
    assert.equal(st(2).fullVm.isLatestAi, true);
    chat.push(userMsg("输入占位三"), aiMsg("正文占位四"));
    addMes(3);
    addMes(4);
    // 只排新楼(character_message_rendered 的口径);最新状态楼没变
    H.scheduleReconcile(4);
    await wait();
    assert.equal(st(4).role, "latest_ai_pending");
    assert.equal(st(2).role, "inherited", "前一个最新 AI 楼退回继承楼");
  } finally {
    env.done();
  }
});

test("同步中与排队中:拿得到 getStatusBusyInfo 时以它为准(按消息对象定位),本地标记只作后备;删楼时本地标记清空", async () => {
  const b0 = "正文占位零";
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位一"), aiMsg("正文占位二")];
  const env = await setupHost({ chat, settings: { mode: "both", skin: "theme", expand: "collapsed" }, busy: { running: null, queued: [] } });
  const { H, state, st } = env;
  const light = () => st(2).fullVm.light.state;
  try {
    winFire("grudge:status_sync_queued", { msgId: 2 });
    await wait();
    assert.notEqual(light(), "queued", "权威状态里没有排队,残留的本地标记不压过它");
    state.busy = { running: null, queued: [{ msgId: 7, msgRef: chat[2] }] };
    H.scheduleReconcile("all");
    await wait();
    assert.equal(light(), "queued", "条目按消息对象定位到本楼");
    state.busy = { running: { msgId: 9, msgRef: chat[2] }, queued: [] };
    H.scheduleReconcile("all");
    await wait();
    assert.equal(light(), "syncing");
    // 拿不到忙碌信息时退回本地标记
    state.busy = null;
    H.scheduleReconcile("all");
    await wait();
    assert.equal(light(), "queued");
    stEs.fns.message_deleted(chat.length);
    await wait();
    assert.notEqual(light(), "queued", "删楼后楼号作废,本地标记清空");
  } finally {
    env.done();
  }
});

test("异常:最新状态楼算不出来时其余楼照常对账;点展开时本楼对账出错不从点击处理器冒出", async () => {
  const b0 = "正文占位零";
  const bad = aiMsg("正文占位二");
  Object.defineProperty(bad, "variables", {
    get() {
      throw new Error("占位坏变量");
    },
  });
  const chat = [aiMsg(b0, v7(b0, "A")), userMsg("输入占位一"), bad];
  const origErr = console.error;
  console.error = () => {};
  const env = await setupHost({ chat, settings: { mode: "both", skin: "theme", expand: "collapsed" } });
  const { hostAt, st } = env;
  try {
    assert.ok(hostAt(0), "坏楼在末尾时(最新状态楼的回看从它开始)#0 仍然挂上并渲染");
    assert.ok(st(0).vm);
    assert.ok(hostAt(0).shadowRoot.textContent.includes("地点A"));
    // 坏楼的宿主已建但对账失败;点它的展开箭头走同步的单楼对账
    const host2 = hostAt(2);
    assert.ok(host2);
    const btn = h("button", { dataset: { gpAction: "toggle" } });
    const ev = { target: btn, composedPath: () => [btn, host2.shadowRoot, host2] };
    for (const fn of host2.shadowRoot.listeners("click")) assert.doesNotThrow(() => fn(ev));
  } finally {
    console.error = origErr;
    env.done();
  }
});

test("自动对齐:写入闸门拦下时不记为已尝试,该楼同步结束后重试;放行后只交换一次", async () => {
  const a = "正文占位甲";
  const b = "正文占位乙";
  const m = aiMsg(b);
  // 分支预览器拖动排序:只交换正文不动变量
  m.swipes = [b, a];
  m.variables = [{ grudge_data: v7(a, "A") }, { grudge_data: v7(b, "B") }];
  const calls = [];
  const gate = { blocked: true };
  const env = await setupHost({
    chat: [m],
    settings: { mode: "both", skin: "theme", expand: "collapsed" },
    extra: {
      floorIo: {
        realignSwipeVariables: (args) => {
          calls.push(args);
          return Promise.resolve({ ok: true });
        },
      },
      isFloorWriteBlocked: () => (gate.blocked ? { blocked: true, code: "blocked_extracting" } : { blocked: false }),
    },
  });
  const { H, st } = env;
  try {
    assert.equal(st(0).vm.check.state, "misaligned");
    assert.equal(st(0).vm.check.mutual, true);
    assert.equal(calls.length, 0, "闸门拦下");
    winFire("grudge:status_sync_end", { msgId: 0, result: "written" });
    await wait();
    assert.equal(calls.length, 0, "仍被拦下");
    gate.blocked = false;
    winFire("grudge:status_sync_end", { msgId: 0, result: "written" });
    await wait();
    assert.equal(calls.length, 1, "同步结束后重试并发起交换");
    assert.equal(calls[0].msgId, 0);
    assert.equal(calls[0].a, 0);
    assert.equal(calls[0].b, 1);
    assert.equal(calls[0].expect.slotRef, m.variables[0].grudge_data, "快照未变按对象身份核对");
    H.scheduleReconcile("all");
    winFire("grudge:save_state", { unsaved: false });
    await wait();
    assert.equal(calls.length, 1, "同一份数据只交换一次");
  } finally {
    env.done();
  }
});

test("编辑会话收尾:页面自己登记的会话在宿主销毁时经 closeEditor 收尾(panel_edit 尚未加载也一样)", async () => {
  const b0 = "正文占位零";
  const closed = [];
  const all = [];
  const editMod = {
    closeEditor: (s, why) => closed.push([s, why]),
    closeAllEditors: (why) => all.push(why),
  };
  const env = await setupHost({
    chat: [aiMsg(b0, v7(b0, "A"))],
    settings: { mode: "both", skin: "theme", expand: "collapsed" },
    extra: { loadEdit: () => editMod },
  });
  const { H, hostAt } = env;
  try {
    const api = H.getHostApi(hostAt(0));
    assert.ok(api);
    assert.deepEqual(api.activeModules, []);
    assert.equal(api.pipeline, "v7");
    const session = { id: "占位会话" };
    api.setEditing(session);
    assert.equal(api.getEditing(), session);
    // 立刻销毁(panel_edit 的加载还没完成)
    H.destroyAllHosts("chat_changed");
    await wait();
    assert.deepEqual(closed, [[session, "chat_changed"]], "经 closeEditor 收尾,没有被静默丢掉");
  } finally {
    env.done();
  }
});

test("接线自检:panelHostWiring 如实报出哪些依赖已注入", async () => {
  const H = await import("../scripts/panel/panel_host.js");
  H.initPanelHost({ floorIo: undefined, isFloorWriteBlocked: undefined, getBusyInfo: undefined, statusLogic: {} });
  let w = H.panelHostWiring();
  assert.equal(w.floorIo, false);
  assert.equal(w.isFloorWriteBlocked, false);
  H.initPanelHost({ floorIo: {}, isFloorWriteBlocked: () => ({ blocked: false }), getBusyInfo: () => null });
  w = H.panelHostWiring();
  assert.equal(w.floorIo, true);
  assert.equal(w.isFloorWriteBlocked, true);
  assert.equal(w.getBusyInfo, true);
  H.initPanelHost({ floorIo: undefined, isFloorWriteBlocked: undefined, getBusyInfo: undefined });
  H.destroyAllHosts("test_end");
});
