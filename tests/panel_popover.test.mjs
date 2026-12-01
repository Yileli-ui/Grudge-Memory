// 面板浮层单测(设计 D10 一 19 附带、D9 U6、D7 十三、十五)。
// 覆盖:浮层挂在 body 下的影子宿主;打开期间 window 捕获阶段的 keydown 监听拦截目标在浮层外的按键
// (stopPropagation,不 preventDefault),Esc 只关最上层,全部关闭后监听移除;浮层宿主冒泡阶段拦下三种按键;
// 打开时聚焦第一个输入控件或容器,关闭时焦点归还;Tab 在浮层内循环;底部抽屉跟随软键盘。
// 本机没有 jsdom:测试文件里自写最小假 DOM(与 panel_dom.test.mjs 同一份)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/panel_popover.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { h } from "../scripts/panel/panel_dom.js";
import { adoptSharedStyles, applySkin, getSharedSheet, _resetPanelStyleForTests } from "../scripts/panel/panel_style.js";
import {
  openPopover,
  closeAllPopovers,
  openPopoverCount,
  isInsidePopover,
  deepActiveElement,
  listFocusables,
} from "../scripts/panel/panel_popover.js";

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

  class FShadow extends FNode {
    constructor(doc, host, mode) {
      super(doc, 11);
      this.host = host;
      this.mode = mode;
      // 可构造样式表模式的用例打开这个开关:影子根带 adoptedStyleSheets
      if (doc._adoptedMode) this.adoptedStyleSheets = [];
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
      return new FElement(this, String(t).toLowerCase());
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

// ---------------------------------------------------------------- 夹具

// 模拟一个挂在楼里的面板宿主:body > #chat > .mes > .mes_block > .grudge-host(影子根里放按钮)
function panelHost(skin = "neon") {
  const host = h("div", { class: "grudge-host", "data-grudge-skin": skin, "data-reduce-motion": "1" });
  const root = host.attachShadow({ mode: "open" });
  const btn = h("button", { class: "gp-icon-btn", type: "button" }, "占位按钮");
  btn._rect = { left: 100, top: 200, right: 126, bottom: 226, width: 26, height: 26 };
  root.appendChild(h("div", { class: "gp-root" }, btn));
  const mes = h("div", { class: "mes", mesid: 0 }, h("div", { class: "mes_block" }, h("div", { class: "mes_text" }), host));
  const chat = h("div", { id: "chat" }, mes);
  document.body.appendChild(chat);
  return { host, root, btn, chat, mes };
}

const captureKeydown = () => dom.win.listeners("keydown", true);

function fireWindowKeydown(key, target, extra = {}) {
  const ev = keyEvent("keydown", key, target, extra);
  for (const fn of captureKeydown()) fn(ev);
  return ev;
}

function popHost() {
  return document.body.children.find((c) => c.getAttribute("class") === "grudge-pop-host") || null;
}

function cleanup() {
  closeAllPopovers("test_cleanup");
  for (const c of [...document.body.children]) if (c.getAttribute("id") === "chat") c.remove();
  document._focus = null;
  delete globalThis.matchMedia;
  dom.win.visualViewport = null;
  dom.win.innerWidth = 1024;
  dom.win.innerHeight = 800;
}

// ---------------------------------------------------------------- 挂载位置与皮肤

test("浮层挂在 document.body 下的影子宿主里,带 data-swipe-ignore,复用触发它的宿主的皮肤", () => {
  const { btn } = panelHost("neon");
  try {
    const before = dom.htmlWrites.length;
    const p = openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, h("button", { class: "gp-menu-item" }, "<b>占位项</b>")) });
    const ph = popHost();
    assert.ok(ph, "浮层宿主在 body 的直接子节点里");
    assert.equal(ph.parentNode, document.body);
    assert.equal(ph.getAttribute("data-swipe-ignore"), "true");
    assert.equal(ph.getAttribute("data-grudge-pop"), "1");
    assert.equal(ph.style.getPropertyValue("position"), "fixed");
    assert.ok(ph.shadowRoot, "浮层内容在影子根里");
    assert.ok(ph.shadowRoot.children.some((c) => c.getAttribute("data-gp-shared") === "1"), "复用共享样式");
    assert.equal(ph.getAttribute("data-grudge-skin"), "neon");
    assert.equal(ph.getAttribute("data-reduce-motion"), "1");
    assert.equal(p.kind, "menu");
    assert.equal(p.el.getAttribute("role"), "menu");
    assert.equal(p.el.getAttribute("tabindex"), "-1");
    assert.equal(isInsidePopover(p.el), true);
    assert.equal(isInsidePopover(btn), false);
    // 菜单按锚点定位:锚点下方
    assert.equal(p.el.style.getPropertyValue("left"), "100px");
    assert.equal(p.el.style.getPropertyValue("top"), "230px");
    assert.ok(p.el.textContent.includes("<b>占位项</b>"), "内容以纯文本出现");
    assert.equal(dom.htmlWrites.length, before, "没有 innerHTML 写入");
    p.close();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- window 捕获监听

test("打开期间 window 捕获 keydown 监听拦截浮层外的按键(stopPropagation,不 preventDefault);浮层内的不拦;关闭后移除", () => {
  const { btn, chat } = panelHost();
  try {
    assert.equal(captureKeydown().length, 0, "打开前没有监听");
    let input = null;
    const p = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => h("div", {}, h("input", { class: "gp-input", ref: (x) => (input = x) })),
    });
    assert.equal(captureKeydown().length, 1, "打开后在 window 捕获阶段挂一个监听");
    const outside = chat.querySelector(".mes_text");
    const cases = [
      ["ArrowLeft", {}],
      ["ArrowRight", {}],
      ["Enter", { ctrlKey: true }],
      ["Enter", { altKey: true }],
      ["Enter", {}],
    ];
    for (const [key, mods] of cases) {
      const ev = fireWindowKeydown(key, outside, mods);
      assert.equal(ev.stopped, true, `浮层外的 ${key} 被拦下`);
      assert.equal(ev.prevented, false, `浮层外的 ${key} 不 preventDefault`);
    }
    // 焦点落在 body(点到对话框空白处之后)同样拦下
    const bodyEv = fireWindowKeydown("ArrowLeft", document.body);
    assert.equal(bodyEv.stopped, true);
    assert.equal(bodyEv.prevented, false);
    // 浮层内的按键交给浮层自己
    const inEv = fireWindowKeydown("ArrowLeft", input);
    assert.equal(inEv.stopped, false, "浮层内的方向键不被 window 监听拦下");
    assert.equal(inEv.prevented, false);
    assert.equal(p.isOpen(), true);
    p.close("done");
    assert.equal(captureKeydown().length, 0, "关闭后移除");
    const after = fireWindowKeydown("ArrowLeft", outside);
    assert.equal(after.stopped, false, "没有浮层时不再拦截");
  } finally {
    cleanup();
  }
});

test("Esc 由 window 监听关闭最上层浮层;叠放时逐层关闭,全部关闭后监听移除;输入法选词中的 Esc 不关", () => {
  const { btn, chat } = panelHost();
  try {
    const closed = [];
    const menu = openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, "占位菜单"), onClose: (r) => closed.push(["menu", r]) });
    const dlg = openPopover({ anchor: btn, kind: "dialog", build: () => h("div", {}, "占位对话框"), onClose: (r) => closed.push(["dialog", r]) });
    assert.equal(openPopoverCount(), 2);
    assert.equal(captureKeydown().length, 1, "叠放时仍只有一个监听");
    const outside = chat.querySelector(".mes_text");
    const composing = fireWindowKeydown("Escape", outside, { isComposing: true });
    assert.equal(openPopoverCount(), 2, "选词中的 Esc 不关浮层");
    assert.equal(composing.stopped, true, "浮层外的仍拦下");
    const e1 = fireWindowKeydown("Escape", dlg.el);
    assert.equal(e1.stopped, true, "Esc 不再交给酒馆去停止生成");
    assert.equal(e1.prevented, false);
    assert.deepEqual(closed, [["dialog", "escape"]]);
    assert.equal(menu.isOpen(), true);
    assert.equal(captureKeydown().length, 1);
    fireWindowKeydown("Escape", outside);
    assert.deepEqual(closed, [["dialog", "escape"], ["menu", "escape"]]);
    assert.equal(openPopoverCount(), 0);
    assert.equal(captureKeydown().length, 0);
  } finally {
    cleanup();
  }
});

test("closeAllPopovers:从上到下全部关闭,onClose 各恰好一次,监听移除", () => {
  const { btn } = panelHost();
  try {
    const calls = [];
    const a = openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, "占位甲"), onClose: (r) => calls.push(["a", r]) });
    openPopover({ anchor: btn, kind: "dialog", build: () => h("div", {}, "占位乙"), onClose: (r) => calls.push(["b", r]) });
    closeAllPopovers("chat_changed");
    assert.deepEqual(calls, [["b", "chat_changed"], ["a", "chat_changed"]]);
    a.close("again");
    assert.equal(calls.length, 2, "重复关闭不再回调");
    assert.equal(captureKeydown().length, 0);
    assert.equal(popHost().shadowRoot.children.find((c) => c.getAttribute("class") === "gp-pop-layer").children.length, 0);
  } finally {
    cleanup();
  }
});

test("点外部:遮罩上的 pointerdown 关闭浮层,onClose 恰好一次", () => {
  const { btn } = panelHost();
  try {
    const calls = [];
    const p = openPopover({ anchor: btn, kind: "dialog", build: () => h("div", {}, "占位"), onClose: (r) => calls.push(r) });
    const wrap = p.el.parentNode;
    const shield = wrap.children[0];
    assert.equal(shield.getAttribute("class"), "gp-backdrop");
    const ev = { stopped: false, stopPropagation() { this.stopped = true; } };
    for (const fn of shield.listeners("pointerdown")) fn(ev);
    for (const fn of shield.listeners("mousedown")) fn({ stopPropagation() {} });
    assert.deepEqual(calls, ["outside"]);
    assert.equal(ev.stopped, true);
    assert.equal(p.isOpen(), false);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- 浮层宿主自身的冒泡拦截

test("浮层宿主在冒泡阶段对 keydown、keyup、keypress 一律 stopPropagation,不 preventDefault", () => {
  const { btn } = panelHost();
  try {
    const p = openPopover({ anchor: btn, kind: "dialog", build: () => h("input", {}) });
    const ph = popHost();
    for (const t of ["keydown", "keyup", "keypress"]) {
      const ls = ph.listeners(t);
      assert.ok(ls.length >= 1, `${t} 有冒泡监听`);
      const ev = keyEvent(t, "ArrowRight", p.el);
      for (const fn of ls) fn(ev);
      assert.equal(ev.stopped, true);
      assert.equal(ev.prevented, false);
    }
    p.close();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- 焦点

test("焦点:打开时落在第一个输入控件;关闭时还给打开它的元素", () => {
  const { btn, host } = panelHost();
  try {
    btn.focus();
    assert.equal(deepActiveElement(), btn);
    assert.equal(document.activeElement, host, "影子根里的焦点对外表现为宿主");
    let input = null;
    const p = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () =>
        h("div", {}, h("button", { type: "button" }, "占位一"), h("textarea", { ref: (x) => (input = x) }), h("button", { type: "button" }, "占位二")),
    });
    assert.equal(deepActiveElement(), input, "聚焦第一个输入控件(不是第一个按钮)");
    assert.equal(popHost().shadowRoot.activeElement, input);
    p.close("done");
    assert.equal(deepActiveElement(), btn, "焦点归还给打开它的元素");
  } finally {
    cleanup();
  }
});

test("焦点:没有输入控件时聚焦容器(tabindex=-1);returnFocus 指定归还目标;归还目标已不在文档时不强行聚焦", () => {
  const { btn, root } = panelHost();
  try {
    const other = h("button", { type: "button" }, "占位");
    root.appendChild(other);
    const p = openPopover({ anchor: btn, returnFocus: other, kind: "dialog", build: () => h("div", {}, h("span", {}, "只有文字")) });
    assert.equal(deepActiveElement(), p.el, "聚焦容器");
    assert.equal(p.el.getAttribute("tabindex"), "-1");
    assert.equal(p.el.getAttribute("aria-modal"), "true");
    p.close();
    assert.equal(deepActiveElement(), other);

    const gone = h("button", { type: "button" }, "占位");
    root.appendChild(gone);
    const p2 = openPopover({ anchor: gone, kind: "menu", build: () => h("button", {}, "占位项") });
    const inside = deepActiveElement();
    gone.remove();
    p2.close();
    assert.notEqual(deepActiveElement(), gone, "已移除的元素不再获得焦点");
    assert.ok(inside);
  } finally {
    cleanup();
  }
});

test("焦点:onClose 里再开新浮层时焦点留在新浮层;新浮层的打开者随旧浮层移除时,它关闭后焦点还给最初的打开者", () => {
  const { btn } = panelHost();
  try {
    btn.focus();
    let innerBtn = null;
    let second = null;
    let secondInput = null;
    const first = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => h("div", {}, h("button", { type: "button", ref: (x) => (innerBtn = x) }, "占位一")),
      onClose: () => {
        second = openPopover({
          anchor: innerBtn,
          kind: "dialog",
          build: () => h("div", {}, h("textarea", { ref: (x) => (secondInput = x) })),
        });
      },
    });
    first.close("done");
    assert.equal(second.isOpen(), true);
    assert.equal(openPopoverCount(), 1);
    assert.equal(deepActiveElement(), secondInput, "焦点留在新浮层的输入控件,不还给遮罩后面的打开者");
    second.close("done");
    assert.equal(deepActiveElement(), btn, "新浮层关闭后还给最初的打开者");

    // 新浮层自己的打开者仍在文档里:照常还给它
    const other = h("button", { type: "button" }, "占位二");
    btn.parentNode.appendChild(other);
    let third = null;
    const p = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => h("div", {}, h("span", {}, "占位三")),
      onClose: () => {
        third = openPopover({ anchor: other, kind: "dialog", build: () => h("div", {}, h("textarea", {})) });
      },
    });
    p.close("done");
    third.close("done");
    assert.equal(deepActiveElement(), other);
  } finally {
    cleanup();
  }
});

test("Tab 在浮层内循环:末项 Tab 回到首项,首项 Shift+Tab 到末项;焦点跑到浮层外时 Tab 拉回浮层", () => {
  const { btn, chat } = panelHost();
  try {
    let a = null;
    let b = null;
    const p = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => h("div", {}, h("button", { type: "button", ref: (x) => (a = x) }, "首"), h("button", { type: "button", disabled: true }, "禁用"), h("button", { type: "button", ref: (x) => (b = x) }, "末")),
    });
    assert.deepEqual(listFocusables(p.el), [a, b], "禁用的按钮不在循环里");
    b.focus();
    let ev = keyEvent("keydown", "Tab", b);
    for (const fn of p.el.listeners("keydown")) fn(ev);
    assert.equal(ev.prevented, true);
    assert.equal(deepActiveElement(), a);
    ev = keyEvent("keydown", "Tab", a, { shiftKey: true });
    for (const fn of p.el.listeners("keydown")) fn(ev);
    assert.equal(deepActiveElement(), b);
    // 焦点在浮层外(点到了页面别处)
    document._focus = null;
    const out = fireWindowKeydown("Tab", chat.querySelector(".mes_text"));
    assert.equal(out.stopped, true);
    assert.equal(deepActiveElement(), a, "拉回浮层内的第一个可聚焦元素");
    p.close();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- 抽屉与软键盘

test("drawer:桌面宽屏细指针时退回居中对话框;粗指针且有 visualViewport 时为底部抽屉并跟随软键盘", () => {
  const { btn } = panelHost();
  try {
    const d1 = openPopover({ anchor: btn, kind: "drawer", build: () => h("input", {}) });
    assert.equal(d1.kind, "dialog");
    d1.close();

    globalThis.matchMedia = (q) => ({ matches: q === "(pointer: coarse)" });
    const vvLs = [];
    dom.win.innerHeight = 800;
    dom.win.visualViewport = {
      height: 500,
      offsetTop: 0,
      addEventListener: (t, fn) => vvLs.push([t, fn]),
      removeEventListener: (t, fn) => {
        const i = vvLs.findIndex(([tt, ff]) => tt === t && ff === fn);
        if (i >= 0) vvLs.splice(i, 1);
      },
    };
    const d2 = openPopover({ anchor: btn, kind: "drawer", build: () => h("textarea", {}) });
    assert.equal(d2.kind, "drawer");
    assert.equal(d2.el.getAttribute("class"), "gp-pop gp-drawer");
    assert.equal(d2.el.style.getPropertyValue("bottom"), "300px", "bottom = innerHeight − (可视高度 + offsetTop)");
    assert.equal(d2.el.style.getPropertyValue("max-height"), "450px", "max-height 为可视高度的 90%");
    assert.deepEqual(vvLs.map(([t]) => t).sort(), ["resize", "scroll"]);
    // 软键盘弹出:可视视口变矮并下移
    dom.win.visualViewport.height = 380;
    dom.win.visualViewport.offsetTop = 20;
    for (const [t, fn] of vvLs) if (t === "resize") fn();
    assert.equal(d2.el.style.getPropertyValue("bottom"), "400px");
    assert.equal(d2.el.style.getPropertyValue("max-height"), "342px");
    d2.close();
    assert.equal(vvLs.length, 0, "关闭后不再跟随");

    // 粗指针但不支持 visualViewport:退回居中对话框
    dom.win.visualViewport = null;
    const d3 = openPopover({ anchor: btn, kind: "drawer", build: () => h("input", {}) });
    assert.equal(d3.kind, "dialog");
    d3.close();
  } finally {
    cleanup();
  }
});

test("build 抛错时浮层显示纯文本错误,仍可正常关闭并移除监听", () => {
  const { btn } = panelHost();
  const err = console.error;
  console.error = () => {};
  try {
    const p = openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => {
        throw new Error("占位错误");
      },
    });
    assert.equal(p.el.textContent, "内容构建失败");
    p.close();
    assert.equal(captureKeydown().length, 0);
  } finally {
    console.error = err;
    cleanup();
  }
});

// ---------------------------------------------------------------- 核验第 1 轮的回归用例

test("closeAllPopovers:某个 onClose 里又开了新浮层时不会卡死,新开的留着", () => {
  const { btn } = panelHost();
  try {
    let reopened = null;
    openPopover({
      anchor: btn,
      kind: "dialog",
      build: () => h("div", {}, "占位甲"),
      onClose: () => {
        reopened = openPopover({ anchor: btn, kind: "dialog", build: () => h("div", {}, "占位确认") });
      },
    });
    openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, "占位乙") });
    closeAllPopovers("chat_changed");
    assert.ok(reopened, "onClose 里开了新浮层");
    assert.equal(openPopoverCount(), 1, "快照里的都关了,新开的那个留着");
    assert.equal(reopened.isOpen(), true);
    assert.equal(captureKeydown().length, 1, "还有浮层,监听保留");
    reopened.close("done");
    assert.equal(captureKeydown().length, 0);
  } finally {
    cleanup();
  }
});

class FakeSheet {
  constructor() {
    this.cssText = "";
  }
  replaceSync(t) {
    this.cssText = String(t);
  }
}

test("可构造样式表模式:浮层照搬触发它的宿主的自定义 CSS,作为样式表排在共享样式之后;宿主没有时摘掉", () => {
  // 让浮层宿主按可构造样式表模式重建
  closeAllPopovers("test_setup");
  popHost()?.remove();
  document._adoptedMode = true;
  globalThis.CSSStyleSheet = FakeSheet;
  _resetPanelStyleForTests();
  const { host, root, btn } = panelHost("neon");
  try {
    const shared = getSharedSheet();
    adoptSharedStyles(root);
    const css = ".gp-menu-item { color: rgb(255, 0, 0); }";
    applySkin(host, "paper", css);
    const p = openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, "占位") });
    const ph = popHost();
    const sheets = ph.shadowRoot.adoptedStyleSheets;
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0], shared, "共享样式在前");
    assert.equal(sheets[1].cssText, css, "自定义 CSS 在后,能覆盖共享样式");
    assert.equal(ph.getAttribute("data-grudge-skin"), "paper");
    assert.equal(ph.shadowRoot.children.filter((c) => c.getAttribute("data-gp-custom")).length, 0, "不用会被压住的 <style>");
    p.close();
    applySkin(host, "neon", "");
    const p2 = openPopover({ anchor: btn, kind: "menu", build: () => h("div", {}, "占位") });
    assert.deepEqual(ph.shadowRoot.adoptedStyleSheets, [shared], "宿主没有自定义 CSS 时摘掉");
    assert.equal(ph.getAttribute("data-grudge-skin"), "neon");
    p2.close();
  } finally {
    cleanup();
    popHost()?.remove();
    document._adoptedMode = false;
    delete globalThis.CSSStyleSheet;
    _resetPanelStyleForTests();
  }
});

test("退回 <style> 模式:浮层的自定义 CSS 放在共享 <style> 之后", () => {
  const { host, btn } = panelHost("neon");
  try {
    applySkin(host, "neon", ".gp-pop { outline: 1px solid; }");
    const p = openPopover({ anchor: btn, kind: "dialog", build: () => h("div", {}, "占位") });
    const kids = popHost().shadowRoot.children;
    const iShared = kids.findIndex((c) => c.getAttribute("data-gp-shared") === "1");
    const iCustom = kids.findIndex((c) => c.getAttribute("data-gp-custom") === "1");
    assert.ok(iShared >= 0 && iCustom > iShared, "自定义 <style> 排在共享 <style> 之后");
    assert.equal(kids[iCustom].textContent, ".gp-pop { outline: 1px solid; }");
    p.close();
  } finally {
    cleanup();
  }
});
