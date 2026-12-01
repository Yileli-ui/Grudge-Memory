// 最小 DOM 与 jQuery 替身:让设置页(status.js、status_gc_ui.js)的真实按钮处理函数与 index.js 的初始化在 Node 里跑。
// 用法:在 installFakeSt 之后调用 installFakeDom(env),它把 document、$、jQuery、toastr 换成替身
// ($.ajax 沿用假酒馆的副 API 截获),返回句柄:
//  · $(选择器) 按选择器串登记同一个替身对象,on/off 记处理函数(委托写法记成 "事件@选择器");
//  · fire(选择器, 事件, 委托?) 按登记顺序 await 调用处理函数,this 为该选择器的节点;
//  · htmlJqs:$("<...>") 造出来的片段(html 原文与替身),楼层管理器等拼出来的列表项从这里找;
//  · body:document.body,模态框(className 为 grudge-modal)挂在它下面,waitModal / buttonIn 找按钮;
//  · readyFns:$(document).ready(fn) 收下的启动函数(index.js 的入口),由测试决定何时调用;
//  · toasts:toastr 各级提示 {level, msg, opts}。
// 本文件只导出函数,import 时不装任何全局。夹具文字一律用占位符。

export class FakeNode {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.className = "";
    this._text = "";
    this.parent = null;
    this.disabled = false;
    this.type = "";
    this.value = "";
    this._connected = false;
    this.dataset = {};
    const self = this;
    this.classList = {
      contains: (c) => String(self.className).split(/\s+/).includes(c),
      add: (...cs) => {
        for (const c of cs) if (!self.classList.contains(c)) self.className = `${self.className} ${c}`.trim();
      },
      remove: (...cs) => {
        self.className = String(self.className)
          .split(/\s+/)
          .filter((x) => x && !cs.includes(x))
          .join(" ");
      },
      toggle: (c, on) => {
        const want = on === undefined ? !self.classList.contains(c) : !!on;
        if (want) self.classList.add(c);
        else self.classList.remove(c);
        return want;
      },
    };
  }
  get isConnected() {
    return this._connected;
  }
  setConnected(v) {
    this._connected = v;
    for (const c of this.children) if (c instanceof FakeNode) c.setConnected(v);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  hasAttribute(k) {
    return Object.hasOwn(this.attrs, k);
  }
  append(...ns) {
    for (const n of ns) {
      const node = n instanceof FakeNode ? n : textNode(String(n));
      node.parent = this;
      this.children.push(node);
      node.setConnected(this._connected);
    }
  }
  prepend(...ns) {
    this.append(...ns);
  }
  appendChild(n) {
    this.append(n);
    return n;
  }
  replaceChildren(...ns) {
    for (const c of this.children) {
      c.parent = null;
      if (c instanceof FakeNode) c.setConnected(false);
    }
    this.children = [];
    this._text = "";
    this.append(...ns);
  }
  insertAdjacentHTML(_pos, html) {
    this._html = `${this._html ?? ""}${html}`;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
    this.setConnected(false);
  }
  addEventListener(t, fn) {
    (this.listeners[t] ||= []).push(fn);
  }
  removeEventListener(t, fn) {
    this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn);
  }
  fire(t, extra = {}) {
    for (const f of [...(this.listeners[t] || [])]) {
      f({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra });
    }
  }
  focus() {}
  blur() {}
  select() {}
  click() {
    this.fire("click");
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set innerHTML(v) {
    this._html = String(v);
  }
  get innerHTML() {
    return this._html ?? "";
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
  contains(n) {
    let cur = n;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }
  walk(fn) {
    fn(this);
    for (const c of this.children) if (c instanceof FakeNode) c.walk(fn);
  }
}

function textNode(t) {
  const n = new FakeNode("#text");
  n._text = t;
  return n;
}

export function installFakeDom(env) {
  const body = new FakeNode("body");
  body.setConnected(true);
  const head = new FakeNode("head");
  head.setConnected(true);
  const overlay = new FakeNode("div");
  overlay.setConnected(true);
  const tabStatus = new FakeNode("div");
  tabStatus.setConnected(true);
  const extMenu = new FakeNode("div");
  extMenu.setConnected(true);
  // 记恶的外壳由 index.js initPlugin 插进 body;插入之前 #grudge-panel 不存在(initPlugin 据此判重)
  let shellMounted = false;
  const origInsert = body.insertAdjacentHTML.bind(body);
  body.insertAdjacentHTML = (pos, html) => {
    origInsert(pos, html);
    if (String(html).includes('id="grudge-panel"')) shellMounted = true;
  };
  const document = {
    body,
    head,
    documentElement: body,
    readyState: "complete",
    createElement: (t) => new FakeNode(t),
    createTextNode: (t) => textNode(t),
    getElementById: (id) => {
      if (id === "tab-status") return tabStatus;
      if (id === "grudge-panel") return shellMounted ? overlay : null;
      if (id === "extensionsMenu") return extMenu;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };

  const jqBySel = new Map();
  const htmlJqs = [];
  const jqByNode = new WeakMap();
  const readyFns = [];

  function makeJq(node, key) {
    if (jqByNode.has(node)) return jqByNode.get(node);
    const st = { val: "", props: {}, data: {}, attrs: {}, handlers: {}, html: "", text: "", visible: true, classes: new Set() };
    node.__st = st;
    const proxy = new Proxy(function () {}, {
      get(_t, k) {
        if (k === "length") return 1;
        if (k === 0 || k === "0") return node;
        if (k === "__st") return st;
        if (k === "__key") return key;
        if (k === "ready")
          return (fn) => {
            readyFns.push(fn);
            return proxy;
          };
        if (k === "on")
          return (evt, a, b) => {
            const fn = typeof a === "function" ? a : b;
            const del = typeof a === "string" ? a : null;
            for (const e of String(evt).split(/\s+/)) {
              const hk = e.split(".")[0] + (del ? `@${del}` : "");
              (st.handlers[hk] ||= []).push(fn);
            }
            return proxy;
          };
        if (k === "off")
          return (evt, del) => {
            if (!evt) st.handlers = {};
            else for (const e of String(evt).split(/\s+/)) delete st.handlers[e.split(".")[0] + (typeof del === "string" ? `@${del}` : "")];
            return proxy;
          };
        if (k === "val")
          return (v) => {
            if (v === undefined) return st.val;
            st.val = String(v);
            return proxy;
          };
        if (k === "prop" || k === "attr" || k === "data")
          return (a, v) => {
            const bag = k === "prop" ? st.props : k === "attr" ? st.attrs : st.data;
            if (v === undefined && typeof a === "string") return bag[a];
            if (typeof a === "object") Object.assign(bag, a);
            else bag[a] = v;
            return proxy;
          };
        if (k === "html" || k === "text")
          return (v) => {
            if (v === undefined) return st[k];
            st[k] = String(v);
            return proxy;
          };
        if (["show", "fadeIn", "slideDown"].includes(k))
          return () => {
            st.visible = true;
            return proxy;
          };
        if (["hide", "fadeOut", "slideUp"].includes(k))
          return () => {
            st.visible = false;
            return proxy;
          };
        if (k === "is") return (q) => (q === ":visible" ? st.visible : false);
        if (k === "hasClass") return (c) => st.classes.has(c);
        if (k === "addClass")
          return (c) => {
            st.classes.add(c);
            return proxy;
          };
        if (k === "removeClass")
          return (c) => {
            st.classes.delete(c);
            return proxy;
          };
        if (k === "toggleClass")
          return (c, on) => {
            if (on === undefined ? !st.classes.has(c) : on) st.classes.add(c);
            else st.classes.delete(c);
            return proxy;
          };
        if (k === "css")
          return (a, v) => {
            if (typeof a === "string" && v === undefined) return "";
            return proxy;
          };
        if (["find", "closest", "first", "children", "parent", "siblings", "next", "prev", "eq", "filter"].includes(k))
          return (q) => $(`${key}>>${k}:${q ?? ""}`);
        if (k === "trigger" || k === "click")
          return (evt = "click") => {
            for (const f of st.handlers[String(evt).split(".")[0]] || []) {
              f.call(node, { preventDefault() {}, stopPropagation() {}, isTrigger: true });
            }
            return proxy;
          };
        if (k === "each") return () => proxy;
        if (k === "then") return undefined;
        if (k === Symbol.iterator) return function* () {};
        return () => proxy;
      },
      apply() {
        return proxy;
      },
    });
    jqByNode.set(node, proxy);
    return proxy;
  }

  function $(x) {
    if (typeof x === "string") {
      if (x.trim().startsWith("<")) {
        const jq = makeJq(new FakeNode("div"), `html#${htmlJqs.length}:${Math.random()}`);
        htmlJqs.push({ html: x, jq });
        return jq;
      }
      if (!jqBySel.has(x)) {
        const n = new FakeNode("div");
        n.setConnected(true);
        n.setSelectionRange = () => {};
        n.scrollTop = 0;
        jqBySel.set(x, makeJq(n, x));
      }
      return jqBySel.get(x);
    }
    if (typeof x === "function") {
      readyFns.push(x);
      return makeJq(new FakeNode("div"), "fn");
    }
    if (x && typeof x === "object") {
      if (!jqByNode.has(x)) makeJq(x, "obj");
      return jqByNode.get(x);
    }
    return makeJq(new FakeNode("div"), "empty");
  }
  $.ajax = env?.TavernHelper ? globalThis.$?.ajax : undefined;
  $.fn = {};
  $.extend = Object.assign;

  const toasts = [];
  const toastr = new Proxy(
    {},
    {
      get: (_t, level) => (msg, title, opts) => {
        toasts.push({ level: String(level), msg: String(msg), title, opts });
        // 假酒馆的 toasts 同步记一份(旧用例按 env.toasts 查)
        if (env && (level === "warning" || level === "error")) env.toasts.push([String(level), String(msg)]);
        return {};
      },
    },
  );

  globalThis.document = document;
  // 设置卡的 h() 按 instanceof Node 区分节点与文字
  if (typeof globalThis.Node !== "function") globalThis.Node = FakeNode;
  globalThis.$ = $;
  globalThis.jQuery = $;
  globalThis.toastr = toastr;
  globalThis.innerWidth = 1280;
  if (typeof globalThis.requestAnimationFrame !== "function") {
    globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
    globalThis.cancelAnimationFrame = (t) => clearTimeout(t);
  }

  // 按选择器调用处理函数;delegate 为真时找 $(document) 上的委托写法
  async function fire(sel, evt = "click", delegate = false) {
    const jq = delegate ? $(document) : $(sel);
    const hk = delegate ? `${evt}@${sel}` : evt;
    const hs = jq.__st.handlers[hk] || [];
    if (!hs.length) throw new Error(`没有绑定处理函数:${sel} ${evt}`);
    const node = $(sel)[0];
    for (const f of hs) await f.call(node, { preventDefault() {}, stopPropagation() {}, originalEvent: {}, target: node });
  }

  async function waitModal(pred = (c) => c.className === "grudge-modal", ticks = 400) {
    for (let i = 0; i < ticks; i++) {
      const m = body.children.find(pred);
      if (m) return m;
      await new Promise((r) => setImmediate(r));
    }
    return null;
  }

  function buttonIn(modal, text) {
    let b = null;
    modal?.walk((n) => {
      if (n.tagName === "BUTTON" && n.textContent === text) b = n;
    });
    return b;
  }

  return { document, body, head, overlay, tabStatus, $, fire, htmlJqs, readyFns, toasts, waitModal, buttonIn, FakeNode };
}
