// 面板页面(U7:状态条与六个页面文件)的单测。本机没有 jsdom:这里自写最小假 DOM,并把 innerHTML /
// outerHTML / insertAdjacentHTML 的每次写入记下来,断言页面从不经过它们;夹具里带尖括号的占位值必须以
// 文字出现、不被解析成元素;各页签与各编辑入口都生成。夹具一律用占位符(tests/panel_fixture.js)。
// 运行:在扩展目录下 node --test tests/panel_pages.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

// 静态 import 在装假 DOM 之前求值:任何一个页面文件在顶层碰 document 都会在这里直接报错
import * as BAR from "../scripts/panel/panel_bar.js";
import * as OVERVIEW from "../scripts/panel/panel_pages_overview.js";
import * as CHARS from "../scripts/panel/panel_pages_chars.js";
import * as MODULES from "../scripts/panel/panel_pages_modules.js";
import * as HISTORY from "../scripts/panel/panel_pages_history.js";
import * as TOOLS from "../scripts/panel/panel_pages_tools.js";
import * as PD from "../scripts/panel/panel_data.js";
import { h } from "../scripts/panel/panel_dom.js";
import { icon } from "../scripts/panel/panel_icons.js";
import * as FX from "./panel_fixture.js";

// ---------------------------------------------------------------- 最小假 DOM

const htmlWrites = [];

class FNode {
  constructor(doc, type) {
    this.ownerDocument = doc;
    this.nodeType = type;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get nextSibling() {
    const p = this.parentNode;
    return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument;
  }
  _adopt(child) {
    if (child.nodeType === 11) {
      const kids = [...child.childNodes];
      child.childNodes = [];
      return kids;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    return [child];
  }
  appendChild(child) {
    for (const k of this._adopt(child)) {
      k.parentNode = this;
      this.childNodes.push(k);
    }
    return child;
  }
  append(...kids) {
    for (const k of kids) this.appendChild(typeof k === "string" ? this.ownerDocument.createTextNode(k) : k);
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    const list = this._adopt(child);
    const i = this.childNodes.indexOf(ref);
    for (const k of list) k.parentNode = this;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, ...list);
    return child;
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...kids) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...kids);
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (v !== "" && v !== null && v !== undefined) this.appendChild(this.ownerDocument.createTextNode(String(v)));
  }
}

class FText extends FNode {
  constructor(doc, data) {
    super(doc, 3);
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
}

class FFragment extends FNode {
  constructor(doc) {
    super(doc, 11);
  }
}

class FElement extends FNode {
  constructor(doc, tag, ns = null) {
    super(doc, 1);
    this.localName = String(tag).toLowerCase();
    this.tagName = ns ? String(tag) : String(tag).toUpperCase();
    this.namespaceURI = ns;
    this.attrs = new Map();
    this.listeners = [];
    const styleMap = new Map();
    this.style = {
      setProperty: (k, v) => styleMap.set(k, String(v)),
      getPropertyValue: (k) => styleMap.get(k) ?? "",
      removeProperty: (k) => styleMap.delete(k),
      _map: styleMap,
    };
    const self = this;
    this.classList = {
      contains: (c) => String(self.getAttribute("class") || "").split(/\s+/).includes(c),
    };
  }
  setAttribute(k, v) {
    this.attrs.set(String(k), String(v));
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  addEventListener(type, fn) {
    this.listeners.push({ type, fn });
  }
  removeEventListener(type, fn) {
    this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn));
  }
  dispatchEvent(ev) {
    ev.target = ev.target ?? this;
    ev.currentTarget = this;
    for (const l of this.listeners) if (l.type === ev.type) l.fn(ev);
    return true;
  }
  click() {
    this.dispatchEvent({ type: "click", stopPropagation() {}, preventDefault() {} });
  }
  focus() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  get innerHTML() {
    return "";
  }
  set innerHTML(v) {
    htmlWrites.push(["innerHTML", this.localName, String(v)]);
  }
  get outerHTML() {
    return "";
  }
  set outerHTML(v) {
    htmlWrites.push(["outerHTML", this.localName, String(v)]);
  }
  insertAdjacentHTML(pos, v) {
    htmlWrites.push(["insertAdjacentHTML", this.localName, String(v)]);
  }
}

class FDocument extends FNode {
  constructor() {
    super(null, 9);
    this.ownerDocument = this;
    this.body = new FElement(this, "body");
    this.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag) {
    return new FElement(this, tag);
  }
  createElementNS(ns, tag) {
    return new FElement(this, tag, ns);
  }
  createTextNode(t) {
    return new FText(this, t);
  }
  createDocumentFragment() {
    return new FFragment(this);
  }
  getElementById() {
    return null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

globalThis.document = new FDocument();

// ---------------------------------------------------------------- 查找工具

function walk(node, fn) {
  fn(node);
  for (const c of node.childNodes || []) walk(c, fn);
}
function findAll(node, pred) {
  const out = [];
  walk(node, (n) => {
    if (n.nodeType === 1 && pred(n)) out.push(n);
  });
  return out;
}
const byAttr = (node, k, v) => findAll(node, (n) => (v === undefined ? n.hasAttribute(k) : n.getAttribute(k) === v));
const entries = (node, name) => byAttr(node, "data-gp-entry", name);
const one = (node, k, v) => {
  const list = byAttr(node, k, v);
  assert.ok(list.length > 0, `找不到 [${k}${v === undefined ? "" : `="${v}"`}]`);
  return list[0];
};
const flush = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------- 夹具与视图模型

const ACTIVE = ["近期目标", "地点簿"];
const SETTINGS = Object.freeze({
  mode: "both",
  skin: "theme",
  custom_css: "",
  classic_raw_paths: [],
  expand: "latest",
  show_inherited: true,
  nsfw_collapsed: true,
  max_floors: 20,
  reduce_motion: "off",
  countdown_display: "both",
  auto_lock_on_edit: false,
});

function fixture(variant = "countdown") {
  return FX.buildFixtureChat({ variant });
}

function makeVm(chat, idx, { pipeline = "v7", activeModules = ACTIVE, extra = {} } = {}) {
  const bodyOf = FX.bodyOf;
  PD.invalidatePanelDataCache();
  const latestStatusIdx = PD.latestStatusFloor(chat, { bodyOf });
  const latestAiIdx = PD.latestAiFloor(chat);
  const vm = PD.buildFloorVM(chat, idx, {
    pipeline,
    bodyOf,
    bodyOfV6: bodyOf,
    activeModules: pipeline === "v7" ? activeModules : [],
    roleCtx: { latestStatusIdx, latestAiIdx, targets: [] },
  });
  const light = PD.computeLight({ own: vm.own, legacy: vm.legacy, v6Written: vm.v6Written, role: vm.role, check: vm.check, lastWriteAt: vm.meta?.at ?? null });
  return {
    ...vm,
    light,
    countdown: null,
    failure: null,
    generating: false,
    expanded: true,
    isLatestAi: idx === latestAiIdx,
    settings: SETTINGS,
    hostId: "h-测试",
    actions: {},
    ...extra,
  };
}

function makeApi(chat, vm, { page = "overview", module = null, edit = null, commit = null, runner = null, pipeline = vm.pipeline, host = {} } = {}) {
  const calls = { toast: [], setPage: [], jump: [], popovers: [], sync: 0, copy: [], download: [], rerender: 0, settings: 0, upgrade: 0, retry: 0 };
  const api = {
    host,
    hostId: vm.hostId,
    idx: vm.idx,
    page,
    module,
    dialog: false,
    close: null,
    chat,
    chatId: "占位聊天",
    settings: SETTINGS,
    pipeline,
    activeModules: pipeline === "v7" ? ACTIVE : [],
    isV7: pipeline === "v7",
    bodyOf: FX.bodyOf,
    data: PD,
    h,
    icon,
    openPopover: (opts) => {
      const container = document.createElement("div");
      let closed = false;
      const close = (why) => {
        if (closed) return;
        closed = true;
        opts.onClose?.(why);
      };
      const content = opts.build?.({ close, container, root: null, kind: opts.kind });
      if (content && content !== container) container.appendChild(content);
      const rec = { opts, container, close, get closed() { return closed; } };
      calls.popovers.push(rec);
      return { close, el: container };
    },
    closeAllPopovers: () => {},
    toast: (m, l) => calls.toast.push([String(m), l]),
    copyText: async (t) => {
      calls.copy.push(t);
      return true;
    },
    downloadJson: (n) => calls.download.push(n),
    scheduleReconcile: () => {},
    rerender: () => calls.rerender++,
    setPage: (p) => calls.setPage.push(p),
    expand: () => {},
    collapse: () => {},
    jumpToFloor: (n) => calls.jump.push(n),
    openFloorDialog: () => {},
    openSettings: () => calls.settings++,
    openUpgradeWizard: () => calls.upgrade++,
    triggerSync: () => {
      calls.sync++;
    },
    fireCountdown: () => {},
    skipCountdown: () => {},
    retrySave: () => calls.retry++,
    getRunner: async () => runner,
    getCommit: async () => commit,
    edit: async () => edit,
    getBusyInfo: () => null,
    getCountdown: () => ({ active: false }),
    getFailures: () => [],
    getSaveState: () => ({ unsaved: false }),
    fetchIncidents: async () => [],
    reportIncident: () => {},
    reportIncidentMerged: () => {},
    setEditing: () => {},
    getEditing: () => null,
  };
  return { api, calls };
}

// 记录调用的假 panel_edit:D7 一 8 列出的入口全部实现
function fakeEdit() {
  const calls = [];
  const names = [
    "beginEdit", "closeEditor", "commitSession", "openLockDialog", "openRowMenu", "undoLast", "redoLast", "bringToLatestDialog",
    "correctOldFloorDialog", "propagateDialog", "carryBanner", "restoreEvictedAction", "newEntityDialog", "newRowDialog",
    "renameDialog", "deleteEntityDialog",
  ];
  const mod = {};
  for (const n of names) {
    mod[n] = (...args) => {
      calls.push({ name: n, args });
      // 行菜单交还给页面自己的菜单,便于断言菜单项
      return n === "openRowMenu" ? false : null;
    };
  }
  return { mod, calls };
}

function fakeCommit() {
  const calls = [];
  const c = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === "then") return undefined;
        return async (...args) => {
          calls.push({ name: String(name), args });
          return { ok: true, code: "ok", reason: "已写入(假)" };
        };
      },
    },
  );
  return { commit: c, calls };
}

function textIn(node) {
  return node.textContent;
}

// ---------------------------------------------------------------- 测试

test("页面模块:导出 render 与宿主认得的专名函数,导入时不碰 document", () => {
  assert.equal(typeof BAR.renderBar, "function");
  assert.equal(typeof BAR.renderCountdownRing, "function");
  for (const m of [OVERVIEW, CHARS, MODULES, HISTORY, TOOLS]) assert.equal(typeof m.render, "function");
  assert.equal(typeof OVERVIEW.renderOverview, "function");
  assert.equal(typeof CHARS.renderChars, "function");
  for (const n of ["renderPlaceBook", "renderFactionBook", "renderRecentGoals", "renderModule"]) assert.equal(typeof MODULES[n], "function", n);
  for (const n of ["renderChanges", "renderTimeline", "renderFieldHistory"]) assert.equal(typeof HISTORY[n], "function", n);
  assert.equal(typeof TOOLS.renderTools, "function");
});

test("splitStamp:值尾时效戳与引擎迁移同一写法拆开(年份不是四位、月日时不补零也认),不是戳的原样", () => {
  assert.deepEqual(BAR.splitStamp("占位值[2000/01/02 07:00]"), { text: "占位值", stamp: "2000/01/02 07:00" });
  assert.deepEqual(BAR.splitStamp("占位值 [300/05/01 08:00]"), { text: "占位值", stamp: "300/05/01 08:00" });
  assert.deepEqual(BAR.splitStamp("占位值[2000/1/2 7:00]"), { text: "占位值", stamp: "2000/1/2 7:00" });
  assert.deepEqual(BAR.splitStamp("占位值[12345/05/01 08:00]"), { text: "占位值", stamp: "12345/05/01 08:00" });
  assert.deepEqual(BAR.splitStamp("占位值[占位]"), { text: "占位值[占位]", stamp: null });
  assert.deepEqual(BAR.splitStamp(7), { text: 7, stamp: null });
});

test("变更行文字:主角区显示为主角,对象项按 内容 · 键 值 排成一行,嵌套对象仍按 JSON", () => {
  assert.equal(BAR.rootLabel("_user"), "主角");
  assert.equal(BAR.rootLabel("世界"), "世界");
  assert.equal(BAR.pathLabel("_user.持有金钱"), "主角 › 持有金钱");
  assert.equal(BAR.fmtChangeValue({ 内容: "占位债", 发生时间: "2000/01/01 00:00", 性质: "其他", 方向: "" }), "占位债 · 发生时间 2000/01/01 00:00 · 性质 其他");
  assert.equal(BAR.fmtChangeValue({ 性质: "其他" }), "性质 其他");
  assert.equal(BAR.fmtChangeValue("占位"), "占位");
  assert.equal(BAR.fmtChangeValue({ 内容: "占位", 子: { 甲: 1 } }), BAR.fmtValue({ 内容: "占位", 子: { 甲: 1 } }));
  const line = BAR.changeLine({ k: "女性角色.甲", kind: "add", after: { 内容: "占位债", 性质: "其他" } });
  assert.ok(line.textContent.includes("占位债 · 性质 其他"));
  assert.ok(!line.textContent.includes("{"));
});

test("状态条:时间地点天气、氛围胶囊、头像最多 6 个加 +n、变更数、锁数、状态灯与展开箭头,不显示近期目标", () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const bar = BAR.renderBar(vm);
  assert.equal(bar.getAttribute("class"), "gp-bar");
  assert.equal(bar.getAttribute("data-gp-action"), "toggle");
  const t = textIn(bar);
  assert.ok(t.includes(vm.time) && t.includes(vm.place) && t.includes(vm.weather));
  assert.equal(byAttr(bar, "data-atmo").length, 1, "氛围胶囊");
  const avatars = findAll(bar, (n) => /\bgp-avatar\b/.test(n.getAttribute("class") || ""));
  assert.equal(vm.presentChars.length, 7);
  assert.equal(avatars.length, 7, "6 个头像加一个 +n");
  assert.ok(t.includes("+1"));
  assert.ok(t.includes(String(vm.changesCount)));
  assert.ok(vm.locksCount > 0 && t.includes(String(vm.locksCount)));
  assert.equal(byAttr(bar, "data-state").length >= 1, true);
  const exp = findAll(bar, (n) => /gp-expander/.test(n.getAttribute("class") || ""));
  assert.equal(exp.length, 1);
  assert.equal(exp[0].getAttribute("data-gp-action"), "toggle");
  assert.ok(!t.includes(FX.GOAL_A) && !t.includes("占位-目标甲"), "折叠状态条不显示近期目标文字");
});

test("状态条:倒计时环与暂停原因、立即更新与跳过本轮;失败可点开、未保存可点按重试;继承楼标出底座", () => {
  const { chat } = fixture();
  const cd = { active: true, paused: true, reasons: ["panel_edit:h1:s1", "gen_side:3"], remaining: 3, total: 5 };
  const vm = makeVm(chat, FX.IDX.latestAi, { extra: { countdown: cd } });
  const bar = BAR.renderBar(vm);
  const ring = one(bar, "data-gp-countdown", "1");
  assert.equal(ring.getAttribute("data-paused"), "1");
  assert.ok(textIn(ring).includes("编辑暂停中") && textIn(ring).includes("后台生成中"));
  assert.equal(byAttr(bar, "data-gp-action", "cd-fire").length, 1);
  assert.equal(byAttr(bar, "data-gp-action", "cd-skip").length, 1);
  assert.ok(textIn(bar).includes(`以 #${FX.IDX.latestStatus} 为准`), "尚无快照的最新 AI 楼标出继承来源");

  const running = BAR.renderCountdownRing({ active: true, paused: false, reasons: [], remaining: 2, total: 4 });
  assert.equal(running.getAttribute("data-paused"), "0");
  assert.ok(textIn(running).includes("2s"));
  const circle = findAll(running, (n) => n.getAttribute("class") === "gp-ring-value")[0];
  assert.ok(Number(circle.getAttribute("stroke-dashoffset")) > 0, "剩余一半时圆环收缩一半");

  const failed = BAR.renderBar({ ...makeVm(chat, FX.IDX.latestAi), light: { state: "failed", label: "失败", tags: [], detail: "占位原因" } });
  const fb = one(failed, "data-state", "failed");
  assert.equal(fb.localName, "button");
  assert.equal(fb.getAttribute("data-gp-action"), "expand");
  assert.ok(fb.getAttribute("title").includes("占位原因"));
  const unsaved = BAR.renderBar({ ...makeVm(chat, FX.IDX.latestStatus), light: { state: "unsaved", label: "未保存", tags: [], detail: null } });
  assert.equal(one(unsaved, "data-state", "unsaved").getAttribute("data-gp-action"), "save-retry");
});

test("世界页(最新状态楼):世界的根级锁、字段锁与编辑、带入横幅、待确认删除、本楼概览;主角单独成页", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api } = makeApi(chat, vm, { commit });
  const page = OVERVIEW.render(vm, api);
  assert.equal(page.getAttribute("data-gp-view"), "overview");
  for (const s of ["world", "brief"]) assert.equal(byAttr(page, "data-gp-section", s).length, 1, s);
  // 10/6:主角单独成页;地点簿、势力簿、近期目标各有页签,本轮变化在本楼变更里,世界页不再摘要
  for (const s of ["user", "goals", "place", "faction", "summary"]) assert.equal(byAttr(page, "data-gp-section", s).length, 0, s);
  const userPage = OVERVIEW.renderUserPage(vm, api);
  assert.equal(userPage.getAttribute("data-gp-view"), "user");
  assert.equal(byAttr(userPage, "data-gp-section", "user").length, 1);
  assert.ok(byAttr(userPage, "data-gp-lock-scope", "module").some((n) => n.getAttribute("data-gp-path") === "_user"), "主角 分节标题的根级锁");
  const moduleLocks = byAttr(page, "data-gp-lock-scope", "module");
  assert.ok(moduleLocks.some((n) => n.getAttribute("data-gp-path") === "世界"), "世界 分节标题的根级锁");
  assert.equal(moduleLocks.find((n) => n.getAttribute("data-gp-path") === "世界").getAttribute("data-locked"), "1");
  const fieldLocks = byAttr(page, "data-gp-lock-scope", "field");
  assert.ok(fieldLocks.length >= 5);
  assert.ok(fieldLocks.every((n) => n.getAttribute("aria-disabled") === null), "最新状态楼上锁图标可点");
  assert.ok(entries(page, "edit").length >= 5, "字段旁的编辑铅笔");
  assert.ok(entries(page, "history").length >= 5);
  assert.equal(entries(page, "old-menu").length, 0, "最新状态楼没有旧楼菜单");
  // 列表项的锁标记在项上(锁定的环境设定第 2 项)
  assert.ok(byAttr(page, "data-gp-lock-scope", "item").length >= 1);
  // 带入横幅与待确认删除
  const carry = one(page, "data-gp-entry", "carry-banner");
  assert.ok(textIn(carry).includes("2 处手改"));
  one(page, "data-gp-entry", "pending-delete");
  entries(page, "pending-confirm")[0].click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "confirmPendingDelete");
  const arg = cc.at(-1).args[0];
  assert.equal(arg.msgId, FX.IDX.latestStatus);
  assert.equal(arg.entityKey, `男性角色.${FX.M2}`);
  assert.equal(arg.expect.chatId, "占位聊天");
  assert.equal(arg.expect.mode, "latest");
  assert.equal(arg.expect.slotRef, vm.slot.entry.grudge_data, "Expect 以对象身份记下快照");
  // 本楼概览
  assert.ok(textIn(one(page, "data-gp-section", "brief")).includes("占位-本楼概览"));
});

test("角色页:筛选人数、搜索、新建角色、三个分组的根级锁、卡片的条目锁与行菜单、字段锁、NSFW 折叠、旧字段、档案复制", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { commit, calls: cc } = fakeCommit();
  const { api, calls } = makeApi(chat, vm, { page: "chars", edit: mod, commit });
  const page = CHARS.render(vm, api);
  const chip = (id) => one(page, "data-gp-filter", id);
  assert.ok(textIn(chip("present")).endsWith("7"));
  assert.ok(textIn(chip("away")).endsWith("1"));
  assert.ok(textIn(chip("retired")).endsWith("2"));
  assert.ok(textIn(chip("all")).endsWith("11"));
  const groups = byAttr(page, "data-gp-group").filter((n) => n.localName === "section").map((n) => n.getAttribute("data-gp-group"));
  assert.deepEqual(groups, ["女性角色", "男性角色", "角色档案"]);
  for (const g of groups) assert.ok(byAttr(page, "data-gp-path", g).some((n) => n.getAttribute("data-gp-lock-scope") === "module"), `${g} 的根级锁`);
  const card = byAttr(page, "data-gp-entity", FX.F1).find((n) => n.getAttribute("data-gp-group") === "女性角色");
  assert.ok(card);
  assert.ok(byAttr(card, "data-gp-lock-scope", "row").some((n) => n.getAttribute("data-gp-path") === `女性角色.${FX.F1}` && n.getAttribute("data-locked") === "1"));
  assert.ok(byAttr(card, "data-gp-lock-scope", "field").every((n) => n.getAttribute("data-locked") === "parent"), "条目锁定时字段锁显示上级已锁");
  const nsfw = byAttr(card, "data-gp-sub", "NSFW")[0];
  assert.equal(nsfw.localName, "details");
  assert.equal(nsfw.hasAttribute("open"), false, "NSFW 默认折叠");
  assert.equal(byAttr(card, "data-gp-old-fields").length, 1, "旧字段折叠区");
  assert.equal(byAttr(card, "data-gp-sheet", FX.F1).length, 1, "卡片里的角色档案");
  assert.ok(entries(card, "copy").length >= 3, "档案字段带复制按钮");
  assert.ok(textIn(card).includes("占位-衣柜二"), "衣柜切成显示条目");
  // 待核对的在场状态
  const odd = byAttr(page, "data-gp-entity", FX.F4)[0];
  assert.ok(textIn(odd).includes("待核对"));
  // 离场角色受时效字段旁的"更新于"
  const away = byAttr(page, "data-gp-entity", FX.F2)[0];
  assert.ok(textIn(away).includes("更新于 2000/01/02 07:00"));
  // 筛选与搜索只重绘卡片列表
  chip("retired").click();
  const list = one(page, "data-gp-char-list", "1");
  assert.deepEqual(
    byAttr(list, "data-gp-entity").filter((n) => n.getAttribute("data-gp-group") !== "角色档案").map((n) => n.getAttribute("data-gp-entity")),
    [FX.F3, FX.M2],
  );
  chip("all").click();
  const search = findAll(page, (n) => n.localName === "input" && n.getAttribute("type") === "search")[0];
  search.value = "丙别称";
  search.dispatchEvent({ type: "input", target: search });
  assert.deepEqual(
    byAttr(list, "data-gp-entity").filter((n) => n.getAttribute("data-gp-group") !== "角色档案").map((n) => n.getAttribute("data-gp-entity")),
    [FX.F3],
  );
  search.value = "";
  search.dispatchEvent({ type: "input", target: search });
  // 新建角色
  one(page, "data-gp-entry", "new-entity").click();
  await flush();
  assert.equal(ec.at(-1).name, "newEntityDialog");
  assert.deepEqual(ec.at(-1).args[0].groups, ["女性角色", "男性角色"]);
  // 行菜单:编辑、改名、标记已死亡、标记永久退场、删除、锁定、历史
  const card2 = byAttr(list, "data-gp-entity", FX.F1).find((n) => n.getAttribute("data-gp-group") === "女性角色");
  entries(card2, "row-menu")[0].click();
  await flush();
  await flush();
  const menu = calls.popovers.at(-1).container;
  const menuEntries = findAll(menu, (n) => n.hasAttribute("data-gp-entry")).map((n) => n.getAttribute("data-gp-entry"));
  for (const e of ["edit", "rename", "mark-dead", "mark-retired", "delete", "lock", "history"]) assert.ok(menuEntries.includes(e), e);
  entries(menu, "mark-dead")[0].click();
  await flush();
  await flush();
  const last = cc.at(-1);
  assert.equal(last.name, "commitFloorOps");
  assert.deepEqual(last.args[0].ops[0].segs, ["女性角色", FX.F1, "在场追踪", "状态"]);
  assert.equal(last.args[0].ops[0].value, "已死亡");
  assert.equal(last.args[0].ops[0].source, "你");
  // 字段的"历史"切到字段历史页并带上路径
  const hist = entries(card2, "history").find((n) => n.getAttribute("data-gp-path") === `女性角色.${FX.F1}.穿着`);
  hist.click();
  assert.deepEqual(calls.setPage, ["history"]);
  assert.equal(BAR.takeHistoryTarget(api), `女性角色.${FX.F1}.穿着`);
});

test("模块页:地点簿表格与卡片、此处、此处的角色、钉选、根级锁与新建行", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { commit, calls: cc } = fakeCommit();
  const { api, calls } = makeApi(chat, vm, { page: "place", module: "地点簿", edit: mod, commit });
  const page = MODULES.render(vm, api);
  assert.equal(page.getAttribute("data-gp-view"), "place");
  assert.equal(byAttr(page, "data-gp-layout", "table").length, 1);
  assert.equal(byAttr(page, "data-gp-layout", "cards").length, 1);
  const rootLock = byAttr(page, "data-gp-lock-scope", "module");
  assert.equal(rootLock.length, 1);
  assert.equal(rootLock[0].getAttribute("data-gp-path"), "地点簿");
  const rowA = byAttr(page, "data-gp-row", FX.PLACE_A);
  assert.equal(rowA.length, 2, "表格一行、卡片一张");
  assert.ok(textIn(rowA[0]).includes("此处"));
  assert.ok(textIn(rowA[0]).includes(FX.F1), "此处的角色");
  assert.ok(textIn(rowA[0]).includes("已到访 ×3"));
  assert.ok(textIn(rowA[1]).includes("钉选"));
  assert.ok(textIn(byAttr(page, "data-gp-row", "占位丙地")[0]).includes("待核对"), "类型不在封闭集");
  assert.deepEqual(
    byAttr(page, "data-gp-group-row").map((n) => n.getAttribute("data-gp-group-row")),
    ["占位-甲区", "未归属"],
    "表格按 所属 分组",
  );
  one(page, "data-gp-entry", "new-row").click();
  await flush();
  assert.equal(ec.at(-1).name, "newRowDialog");
  assert.equal(ec.at(-1).args[0].module, "地点簿");
  entries(rowA[1], "row-menu")[0].click();
  await flush();
  await flush();
  const menu = calls.popovers.at(-1).container;
  const got = findAll(menu, (n) => n.hasAttribute("data-gp-entry")).map((n) => n.getAttribute("data-gp-entry"));
  for (const e of ["edit", "lock", "unpin", "rename", "history", "delete"]) assert.ok(got.includes(e), e);
  entries(menu, "unpin")[0].click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "unpinRow");
  assert.deepEqual({ module: cc.at(-1).args[0].module, key: cc.at(-1).args[0].key }, { module: "地点簿", key: FX.PLACE_A });
  assert.ok(byAttr(page, "data-gp-evicted", "占位丁地").length === 1, "淘汰记录");
});

test("模块页:未启用的势力簿只读,行菜单只有删除;领袖派生退场标记与待核对", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod } = fakeEdit();
  const { api, calls } = makeApi(chat, vm, { page: "faction", module: "势力簿", edit: mod });
  const page = MODULES.render(vm, api);
  assert.equal(byAttr(page, "data-gp-inactive", "1").length, 1, "标未启用");
  assert.equal(entries(page, "new-row").length, 0, "未启用不能新建");
  assert.equal(entries(page, "edit").length, 0, "未启用没有编辑铅笔");
  const rowA = byAttr(page, "data-gp-row", FX.FACTION_A)[0];
  assert.ok(textIn(rowA).includes("〔已死亡〕"));
  assert.ok(textIn(rowA).includes("待核对"));
  assert.equal(byAttr(page, "data-gp-dead", "1").length, 1, "覆灭行收进分组");
  entries(rowA, "row-menu")[0].click();
  await flush();
  await flush();
  const got = findAll(calls.popovers.at(-1).container, (n) => n.hasAttribute("data-gp-entry")).map((n) => n.getAttribute("data-gp-entry"));
  assert.deepEqual(got, ["delete"]);
});

test("模块页:近期目标没有锁,已注入与未注入分开,未注入区收纳未放行行与本轮淘汰(可恢复),页尾是更早的淘汰", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api } = makeApi(chat, vm, { page: "goals", module: "近期目标", commit });
  const page = MODULES.render(vm, api);
  assert.equal(byAttr(page, "data-gp-lock-scope").length, 0, "近期目标没有锁");
  assert.equal(entries(page, "lock-mark").length, 0, "锚词项上也没有锁标记");
  const a = byAttr(page, "data-gp-row", FX.GOAL_A)[0];
  assert.equal(a.getAttribute("data-gp-injected"), "1");
  assert.ok(textIn(a).includes("本楼生成时:已注入"));
  assert.ok(textIn(a).includes("未命中 0/3"));
  const box = one(page, "data-gp-not-injected", "1");
  assert.equal(box.localName, "details");
  assert.equal(box.hasAttribute("open"), false);
  const b = byAttr(box, "data-gp-row", FX.GOAL_B)[0];
  assert.ok(textIn(b).includes("未注入 · 未命中"));
  assert.ok(textIn(b).includes("未命中 2/3"));
  assert.equal(byAttr(box, "data-gp-evicted", "占位目标丙").length, 1, "本轮淘汰行在未注入区");
  assert.equal(byAttr(page, "data-gp-evicted", "占位目标丁").length, 1, "更早的淘汰在页尾");
  entries(byAttr(box, "data-gp-evicted", "占位目标丙")[0], "restore")[0].click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "restoreEvicted");
  assert.deepEqual({ module: cc.at(-1).args[0].module, key: cc.at(-1).args[0].key }, { module: "近期目标", key: "占位目标丙" });
});

test("本楼变更页:按根与条目分组、四节丢弃、本轮淘汰、覆盖层冲突可移除、单条撤回按来源走不同路径", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  assert.equal(page.getAttribute("data-gp-view"), "changes");
  for (const g of ["locked", "parse", "other", "policy"]) {
    const sec = one(page, "data-gp-drop-group", g);
    assert.ok(byAttr(sec, "data-gp-drop").length >= 1, g);
  }
  const t = textIn(page);
  for (const title of ["被锁拦下的模型改动", "解析与路径问题行", "其他权限与取值问题", "策略拒收"]) assert.ok(t.includes(title), title);
  assert.equal(byAttr(one(page, "data-gp-evicted-this-round", "1"), "data-gp-evicted").length, 2);
  one(page, "data-gp-overlay-conflicts", "1");
  assert.ok(byAttr(page, "data-gp-change-group").length >= 2);
  assert.ok(one(page, "data-gp-derive-notes", "1"));
  // 你 改的天气:撤销写下它的那条操作日志
  const weather = entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === "世界.天气");
  weather.click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "undoOplog");
  assert.equal(cc.at(-1).args[0].oplogId, "op-占位-1");
  assert.equal(cc.at(-1).args[0].msgId, FX.IDX.latestStatus);
  // 模型改的时间:以 你 手改改回底座值
  const time = entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === "世界.时间");
  time.click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "commitFloorOps");
  const op = cc.at(-1).args[0].ops[0];
  assert.deepEqual(op.segs, ["世界", "时间"]);
  assert.equal(op.kind, "set");
  assert.equal(op.source, "你");
  entries(page, "remove-overlay")[0].click();
  await flush();
  await flush();
  assert.equal(cc.at(-1).name, "removeOverlayEntry");
});

test("时间线:含隐藏楼与覆盖范围,只收有效概览;长聊天每批 50 条,更多按钮追加", () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { api, calls } = makeApi(chat, vm, { page: "timeline" });
  const page = HISTORY.render(vm, api);
  const rows = byAttr(page, "data-gp-floor");
  assert.equal(rows.length, 12, "12 个 AI 楼");
  assert.equal(rows[0].getAttribute("data-gp-floor"), String(FX.IDX.latestAi), "新的在前");
  const hidden = rows.find((n) => n.getAttribute("data-gp-floor") === String(FX.IDX.hidden));
  assert.ok(textIn(hidden).includes("已隐藏"));
  const multi = rows.find((n) => n.getAttribute("data-gp-floor") === String(FX.IDX.multiSwipe));
  assert.ok(textIn(multi).includes(`覆盖 #${FX.IDX.inherited} 到 #${FX.IDX.multiSwipe}`));
  const old = rows.find((n) => n.getAttribute("data-gp-floor") === String(FX.IDX.old));
  assert.ok(textIn(old).includes("无概览"), "to 不匹配的概览不算");
  entries(rows[0], "jump")[0].click();
  assert.deepEqual(calls.jump, [FX.IDX.latestAi]);

  const long = FX.buildLongChat(120);
  const vm2 = makeVm(long, long.length - 2);
  const { api: api2 } = makeApi(long, { ...vm2, hostId: "h-长" }, { page: "timeline" });
  const page2 = HISTORY.renderTimeline(vm2, api2);
  const list = one(page2, "data-gp-timeline", "1");
  assert.equal(list.children.length, 50);
  const more = entries(page2, "timeline-more")[0];
  more.click();
  assert.equal(list.children.length, 100);
  more.click();
  assert.equal(list.children.length, 120);
  assert.equal(more.hasAttribute("hidden"), true);
});

test("字段历史:路径选择器由当前楼数据生成,带路径打开时选中该路径,逐楼列表合并相邻同值", () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { api } = makeApi(chat, { ...vm, hostId: "h-历史" }, { page: "history" });
  BAR.openHistory(api, "世界.媒体焦点");
  const page = HISTORY.renderFieldHistory(vm, api);
  const select = findAll(page, (n) => n.localName === "select")[0];
  assert.equal(select.value, "世界.媒体焦点");
  const groups = findAll(select, (n) => n.localName === "optgroup").map((n) => n.getAttribute("label"));
  assert.deepEqual(groups.slice(0, 4), ["世界", "主角", "女性角色", "男性角色"]);
  const rows = byAttr(one(page, "data-gp-history-list", "1"), "data-gp-floor");
  assert.equal(rows.length, 1, "媒体焦点各楼相同,合并成一条");
  assert.ok(textIn(rows[0]).includes("#0–#20"));
});

test("工具页:v7 最新状态楼的各项工具;v6 卡只显示不写数据的项与升级入口", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { api, calls } = makeApi(chat, vm, { page: "tools" });
  const page = TOOLS.render(vm, api);
  const tools = byAttr(page, "data-gp-tool").map((n) => n.getAttribute("data-gp-tool"));
  for (const t of ["directive", "reset", "cleanup", "module-init", "undo", "compare", "export", "locks", "size", "usage", "save", "settings"]) assert.ok(tools.includes(t), t);
  assert.equal(tools.includes("sync"), false, "重新提取只在最新 AI 楼");
  assert.equal(byAttr(page, "data-gp-module", "地点簿").length, 1, "只列已启用的可初始化模块");
  assert.equal(byAttr(page, "data-gp-module", "势力簿").length, 0);
  assert.ok(byAttr(one(page, "data-gp-tool", "locks"), "data-gp-path").length >= 6, "锁定清单");
  assert.equal(byAttr(page, "data-gp-usage", "1").length, 1);
  assert.ok(textIn(one(page, "data-gp-tool", "reset")).includes("离场角色的瞬时字段"));
  entries(page, "copy-yaml")[0].click();
  await flush();
  assert.equal(calls.copy.length, 1);
  assert.ok(calls.copy[0].includes("占位"), "复制本楼业务视图");
  entries(page, "export-json")[0].click();
  assert.equal(calls.download.length, 1);

  const vm6 = makeVm(chat, FX.IDX.latestStatus, { pipeline: "v6" });
  const { api: api6, calls: c6 } = makeApi(chat, vm6, { page: "tools", pipeline: "v6" });
  const p6 = TOOLS.render(vm6, api6);
  const t6 = byAttr(p6, "data-gp-tool").map((n) => n.getAttribute("data-gp-tool"));
  for (const t of ["directive", "reset", "cleanup", "module-init", "undo"]) assert.equal(t6.includes(t), false, t);
  entries(p6, "upgrade")[0].click();
  assert.equal(c6.upgrade, 1);

  const vmAi = makeVm(chat, FX.IDX.latestAi);
  const { api: apiAi, calls: cAi } = makeApi(chat, vmAi, { page: "tools" });
  const pAi = TOOLS.render(vmAi, apiAi);
  entries(pAi, "sync")[0].click();
  assert.equal(cAi.sync, 1);
});

test("旧楼:字段旁是“…”菜单而没有编辑铅笔;菜单里是带到现在、仅订正本楼与折叠的向后传播", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.old);
  assert.equal(vm.role, "own");
  const { mod, calls: ec } = fakeEdit();
  const { api, calls } = makeApi(chat, vm, { page: "overview", edit: mod });
  const page = OVERVIEW.render(vm, api);
  assert.equal(entries(page, "edit").length, 0);
  assert.ok(byAttr(page, "data-gp-lock-scope", "field").every((n) => n.getAttribute("aria-disabled") === "true"), "旧楼上锁图标不可点");
  const menus = entries(page, "old-menu");
  assert.ok(menus.length >= 5);
  const place = menus.find((n) => n.getAttribute("data-gp-path") === "世界.当前地点");
  place.click();
  const menu = calls.popovers.at(-1).container;
  assert.ok(entries(menu, "bring").length === 1 && entries(menu, "correct").length === 1);
  const adv = findAll(menu, (n) => n.localName === "details")[0];
  assert.ok(adv && !adv.hasAttribute("open"), "向后传播默认折叠");
  assert.equal(entries(adv, "propagate").length, 1);
  entries(menu, "bring")[0].click();
  await flush();
  await flush();
  assert.equal(ec.at(-1).name, "bringToLatestDialog");
  assert.deepEqual(ec.at(-1).args[0].pathKeys, ["世界.当前地点"]);
  assert.equal(ec.at(-1).args[0].mode, "old");
  // 角色页旧楼:没有"新建角色",只有"仅订正本楼:新建角色"
  const cp = CHARS.render(vm, makeApi(chat, vm, { page: "chars", edit: mod }).api);
  assert.equal(entries(cp, "new-entity").length, 0);
  assert.equal(entries(cp, "correct-new-entity").length, 1);
});

test("继承楼横幅:最新 AI 楼尚无快照时只读显示继承数据,给出“到 #n 编辑”与“立即同步本楼”", () => {
  const { chat } = fixture("failed");
  const vm = makeVm(chat, FX.IDX.latestAi);
  assert.equal(vm.role, "latest_ai_pending");
  const { api, calls } = makeApi(chat, vm, { page: "overview" });
  for (const r of [OVERVIEW.render, CHARS.render]) {
    const page = r(vm, api);
    const b = one(page, "data-gp-entry", "inherit-banner");
    assert.ok(textIn(b).includes(`当前状态以 #${FX.IDX.latestStatus} 为准`));
    assert.equal(entries(page, "edit").length, 0, "继承数据只读");
    entries(b, "goto-base")[0].click();
    entries(b, "sync")[0].click();
  }
  assert.deepEqual(calls.jump, [FX.IDX.latestStatus, FX.IDX.latestStatus]);
  assert.equal(calls.sync, 2);
  // 种子里有上一个回复的手改:提示同步后可带入
  const ov = OVERVIEW.render(vm, api);
  assert.ok(textIn(one(ov, "data-gp-entry", "carry-banner")).includes("同步后可带入"));
});

test("编辑入口:panel_edit 缺席时弹说明浮层,不写数据;有 panel_edit 时按约定参数调用同名函数", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api, calls } = makeApi(chat, vm, { page: "overview", commit });
  const page = OVERVIEW.render(vm, api);
  const pencil = entries(page, "edit").find((n) => n.getAttribute("data-gp-path") === "世界.天气");
  pencil.click();
  await flush();
  await flush();
  const pop = calls.popovers.at(-1);
  assert.equal(pop.opts.kind, "dialog");
  assert.equal(byAttr(pop.container, "data-gp-stub", "beginEdit").length, 1);
  assert.ok(textIn(pop.container).includes("世界 › 天气"));
  assert.equal(cc.length, 0, "说明浮层不写数据");
  assert.ok(BAR.getEntryLog().some((e) => e.name === "beginEdit" && e.via === "stub"));

  const { mod, calls: ec } = fakeEdit();
  const { api: api2 } = makeApi(chat, vm, { page: "overview", edit: mod, commit });
  const page2 = OVERVIEW.render(vm, api2);
  entries(page2, "edit").find((n) => n.getAttribute("data-gp-path") === "世界.天气").click();
  const lock = byAttr(page2, "data-gp-lock-scope", "field").find((n) => n.getAttribute("data-gp-path") === "世界.当前地点");
  lock.click();
  await flush();
  await flush();
  const be = ec.find((c) => c.name === "beginEdit").args[0];
  assert.equal(be.msgId, FX.IDX.latestStatus);
  assert.equal(be.mode, "latest");
  assert.equal(be.target.pathKey, "世界.天气");
  assert.equal(be.target.kind, "field");
  assert.equal(be.target.meta.type, "text");
  assert.ok(be.expect && be.api === api2);
  const lk = ec.find((c) => c.name === "openLockDialog").args[0];
  assert.equal(lk.pathKey, "世界.当前地点");
  assert.equal(lk.scope, "field");
  assert.equal(lk.lock.until_round, vm.round + 3);
  // 带入横幅:入口在时交给 carryBanner
  entries(page2, "carry")[0].click();
  await flush();
  await flush();
  assert.equal(ec.at(-1).name, "carryBanner");
  assert.equal(ec.at(-1).args[0].action, "carry");
});

test("所有页签都生成;全程没有 innerHTML 写入;夹具的尖括号占位值以文字出现、没有被解析成元素", async () => {
  const { chat } = fixture();
  const { PAGE_DEFS } = await import("../scripts/panel/panel_host.js");
  const modOf = { overview: OVERVIEW, user: OVERVIEW, chars: CHARS, place: MODULES, faction: MODULES, goals: MODULES, changes: HISTORY, timeline: HISTORY, history: HISTORY, tools: TOOLS };
  const nameOf = {
    overview: "renderOverview",
    user: "renderUserPage",
    chars: "renderChars",
    place: "renderPlaceBook",
    faction: "renderFactionBook",
    goals: "renderRecentGoals",
    changes: "renderChanges",
    timeline: "renderTimeline",
    history: "renderFieldHistory",
    tools: "renderTools",
  };
  let text = "";
  for (const idx of [FX.IDX.first, FX.IDX.legacy, FX.IDX.v6, FX.IDX.hidden, FX.IDX.multiSwipe, FX.IDX.misaligned, FX.IDX.edited, FX.IDX.old, FX.IDX.latestStatus, FX.IDX.latestAi]) {
    const vm = makeVm(chat, idx);
    for (const def of PAGE_DEFS) {
      if (def.id === "classic") continue;
      const { api } = makeApi(chat, vm, { page: def.id, module: def.module ?? null });
      const el = modOf[def.id][nameOf[def.id]](vm, api);
      assert.equal(el.nodeType, 1, `${idx}/${def.id}`);
      assert.equal(el.getAttribute("data-gp-view"), def.id, `${idx}/${def.id}`);
      text += textIn(el);
      assert.equal(findAll(el, (n) => n.localName === FX.PROBE_TAG || n.hasAttribute("data-gp-probe")).length, 0, `${idx}/${def.id} 没有被解析出的占位元素`);
    }
    text += textIn(BAR.renderBar(vm));
  }
  for (const p of FX.PROBES) assert.ok(text.includes(p), `占位值以文字出现:${p}`);
  assert.deepEqual(htmlWrites, [], "页面从不写 innerHTML、outerHTML、insertAdjacentHTML");
});

test("旧快照、v6 写入、过时与错位的楼顶部有对应标注", () => {
  const { chat } = fixture();
  const t = (idx) => textIn(OVERVIEW.render(makeVm(chat, idx), makeApi(chat, makeVm(chat, idx)).api));
  assert.ok(t(FX.IDX.legacy).includes("旧快照"));
  assert.ok(t(FX.IDX.v6).includes("本楼曾由 v6 写入"));
  assert.ok(t(FX.IDX.edited).includes("快照已过时"));
  assert.ok(t(FX.IDX.misaligned).includes("错位"));
  // v6 楼值尾的时效戳拆成小字
  const v6c = CHARS.render(makeVm(chat, FX.IDX.v6), makeApi(chat, makeVm(chat, FX.IDX.v6), { page: "chars" }).api);
  const away = byAttr(v6c, "data-gp-entity", FX.F2)[0];
  assert.ok(textIn(away).includes("更新于 2000/01/02 07:00"));
  assert.ok(!textIn(away).includes("状态[2000"), "值里不再带尾戳");
});

test("接上真的血统与派生模块后各页照常渲染(模块尚未落地时跳过)", async (t) => {
  let lineage;
  let derive;
  try {
    lineage = await import("../scripts/v7/lineage.js");
    derive = await import("../scripts/v7/derive.js");
  } catch (err) {
    t.skip(`lineage.js 或 derive.js 尚未就位:${err.message}`);
    return;
  }
  const injected = PD.configurePanelData({ lineage, derive });
  try {
    assert.ok(injected.includes("classifySlot"));
    const { chat } = fixture("failed");
    for (const idx of [FX.IDX.legacy, FX.IDX.v6, FX.IDX.old, FX.IDX.latestStatus, FX.IDX.latestAi]) {
      const vm = makeVm(chat, idx);
      for (const [page, fn] of [
        ["overview", OVERVIEW.renderOverview],
        ["chars", CHARS.renderChars],
        ["place", MODULES.renderPlaceBook],
        ["goals", MODULES.renderRecentGoals],
        ["changes", HISTORY.renderChanges],
        ["timeline", HISTORY.renderTimeline],
        ["history", HISTORY.renderFieldHistory],
        ["tools", TOOLS.renderTools],
      ]) {
        const { api } = makeApi(chat, vm, { page, module: page === "place" ? "地点簿" : page === "goals" ? "近期目标" : null });
        const el = fn(vm, api);
        assert.equal(el.getAttribute("data-gp-view"), page, `${idx}/${page}`);
      }
    }
    const vm = makeVm(chat, FX.IDX.latestStatus);
    assert.equal(vm.role, "latest_status");
    const goals = MODULES.renderRecentGoals(vm, makeApi(chat, vm, { page: "goals", module: "近期目标" }).api);
    assert.equal(byAttr(goals, "data-gp-row", FX.GOAL_A)[0].getAttribute("data-gp-injected"), "1");
    assert.equal(makeVm(chat, FX.IDX.latestAi).role, "latest_ai_pending");
  } finally {
    PD.configurePanelData({});
  }
});

// ---------------------------------------------------------------- 第 1 轮修复补测

const flushN = async (n = 6) => {
  for (let i = 0; i < n; i++) await flush();
};
const lastPop = (calls) => calls.popovers.at(-1);
const K = (...segs) => segs.join(".");

test("本楼变更页:一次操作改了多处时,单条撤回只写回这一条路径(来源 你,改前没有覆盖层时同批 remove_overlay);只有一条路径的日志才整条撤销", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  const btn = (p) => entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === p);
  // op-占位-2(指令)同时改了 社会事件 与 氛围标签
  assert.equal(btn("世界.社会事件").getAttribute("data-gp-revert"), "ops");
  assert.equal(btn("世界.氛围标签").getAttribute("data-gp-revert"), "ops");
  assert.equal(btn("世界.天气").getAttribute("data-gp-revert"), "undo", "只有一条路径的日志照旧整条撤销");
  btn("世界.社会事件").click();
  await flushN();
  assert.deepEqual(cc.map((c) => c.name), ["commitFloorOps"], "没有调 undoOplog");
  const a = cc[0].args[0];
  assert.equal(a.msgId, FX.IDX.latestStatus);
  assert.equal(a.source, "你");
  assert.deepEqual(
    a.ops.map((o) => [o.kind, o.segs.join("."), o.value, o.source]),
    [["set", "世界.社会事件", "占位-旧社会事件", "你"]],
    "只动目标路径,另一处(氛围标签)不在变更行里",
  );
  assert.deepEqual(a.metaOps.map((m) => [m.kind, m.k]), [["remove_overlay", "世界.社会事件"]]);
  assert.equal(a.expect.slotRef, vm.slot.entry.grudge_data);
});

test("本楼变更页:多路径日志里的列表项改值、新增、删除,单条撤回的变更送进真引擎后只恢复这一项(按改后值定位当前项,不落 item_gone)", async () => {
  const engine = await import("../scripts/v7/engine.js");
  const { buildEffectiveRegistry } = await import("../scripts/v7/registry.js");
  const { itemRefs, itemToken } = await import("../scripts/v7/paths.js");
  const { chat } = fixture();
  const idx = FX.IDX.latestStatus;
  const m = chat[idx];
  const data0 = JSON.parse(JSON.stringify(m.variables[m.swipe_id].grudge_data));
  // 夹具锁了世界根;这里只看撤回,去掉锁让指令写得进去
  data0.$meta.locks = {};
  data0.$meta.lock_ops = [];
  const registry = buildEffectiveRegistry({ activeModules: ACTIVE });
  const direct = (data, ops, metaOps, purpose) => {
    const copy = JSON.parse(JSON.stringify(data));
    return engine.applyDirect({
      mode: "direct",
      purpose,
      base: { idx, uid: copy.$meta.floor_uid, data: copy },
      current: { data: copy, meta: copy.$meta, legacy: false },
      ops,
      metaOps,
      viewMap: null,
      registry,
      activeModules: ACTIVE,
      ctx: { round: copy.$meta.round, inputs: [], now: new Date().toISOString(), userNames: [] },
      options: { preview: false, confirmProtected: false },
    });
  };
  const op = (kind, segs, value, item = null) => ({ kind, segs, item, value, line: 0, raw: "", source: "指令", flags: {} });
  const env0 = data0.世界.环境设定;
  const refs = itemRefs(env0);
  const [OLD, , GONE] = env0;
  const MOD = "占位-指令改过的环境设定";
  const ADD = "占位-指令新增的环境设定";
  // 一条"指令"日志同时写了 天气(标量)、改了一项、加了一项、删了一项
  const out1 = direct(
    data0,
    [
      op("set", ["世界", "天气"], "占位-指令天气"),
      op("set", ["世界", "环境设定"], MOD, { atSeg: 1, kind: "t", id: refs[0].ref }),
      op("add", ["世界", "环境设定"], ADD),
      op("del", ["世界", "环境设定"], null, { atSeg: 1, kind: "t", id: refs[2].ref }),
    ],
    [],
    "directive",
  );
  assert.equal(out1.ok, true);
  assert.deepEqual(out1.dropped, []);
  assert.equal(out1.data.$meta.oplog.at(-1).ops.length >= 4, true, "一条日志涉及多处");
  m.variables[m.swipe_id].grudge_data = out1.data;
  const vm = makeVm(chat, idx);
  const { commit, calls: cc } = fakeCommit();
  const { api } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  const envKey = (v, kind = "t") => `世界.环境设定#${kind}:${itemToken(v)}`;
  const line = (k) => byAttr(page, "data-gp-change").find((n) => n.getAttribute("data-gp-path") === k);
  // 改值显示为删一加一两行;加出来的那一行来源也认得出是指令
  for (const k of [envKey(OLD), envKey(MOD), envKey(ADD), envKey(GONE)]) {
    assert.ok(line(k), `变更行 ${k}`);
    assert.equal(findAll(line(k), (n) => n.getAttribute("title") === "来源")[0]?.textContent, "指令", `${k} 的来源`);
    assert.equal(entries(line(k), "revert")[0]?.getAttribute("data-gp-revert"), "ops", `${k} 只撤这一条`);
  }
  const revert = async (k) => {
    cc.length = 0;
    entries(line(k), "revert")[0].click();
    await flushN();
    assert.deepEqual(cc.map((c) => c.name), ["commitFloorOps"], k);
    const a = cc[0].args[0];
    assert.ok(a.ops.every((o) => o.source === "你"));
    const out2 = direct(out1.data, a.ops, a.metaOps, "user");
    assert.equal(out2.ok, true, k);
    assert.deepEqual(out2.dropped.map((d) => d.code), [], `${k} 没有 item_gone 之类的丢弃`);
    assert.equal(out2.data.世界.天气, "占位-指令天气", `${k}:别的路径不动`);
    return out2.data;
  };
  const ovKeys = (d) => Object.keys(d.$meta.overlay).filter((k) => k.startsWith("世界.环境设定"));
  // 改值:删一行与加一行都把这一项改回原值,改前没有的覆盖层条目随之移除,新增与删除两处不动
  for (const k of [envKey(OLD), envKey(MOD)]) {
    const d = await revert(k);
    const env = d.世界.环境设定;
    assert.ok(env.includes(OLD) && !env.includes(MOD), `${k}:恢复原值`);
    assert.ok(env.includes(ADD) && !env.includes(GONE), `${k}:同一日志的另两处不动`);
    assert.equal(ovKeys(d).includes(envKey(OLD)), false, `${k}:改值的覆盖层条目移除`);
    assert.ok(ovKeys(d).includes(envKey(ADD, "add")) && ovKeys(d).includes(envKey(GONE)));
  }
  // 新增:删掉这一项,它的 #add 覆盖层条目一起没了
  {
    const d = await revert(envKey(ADD));
    const env = d.世界.环境设定;
    assert.ok(!env.includes(ADD) && env.includes(MOD) && !env.includes(GONE));
    assert.equal(ovKeys(d).includes(envKey(ADD, "add")), false);
    assert.ok(ovKeys(d).includes(envKey(OLD)), "改值那一处的覆盖层条目仍在");
  }
  // 删除:加回原值;删除标记与加回时新建的 #add 条目都移除,覆盖层回到改之前
  {
    const d = await revert(envKey(GONE));
    const env = d.世界.环境设定;
    assert.ok(env.includes(GONE) && env.includes(MOD) && env.includes(ADD));
    assert.equal(ovKeys(d).includes(envKey(GONE)), false);
    assert.equal(ovKeys(d).includes(envKey(GONE, "add")), false);
  }
  // 当前列表里已找不到改后值(之后又被别处改过):拼不出逐条变更,改走一并撤回的确认框
  const d3 = JSON.parse(JSON.stringify(out1.data));
  d3.世界.环境设定 = d3.世界.环境设定.map((v) => (v === MOD ? "占位-后来又改的值" : v));
  m.variables[m.swipe_id].grudge_data = d3;
  const vm3 = makeVm(chat, idx);
  const p3 = HISTORY.render(vm3, makeApi(chat, vm3, { page: "changes", commit }).api);
  const oldLine = byAttr(p3, "data-gp-change").find((n) => n.getAttribute("data-gp-path") === envKey(OLD));
  assert.equal(entries(oldLine, "revert")[0].getAttribute("data-gp-revert"), "confirm");
});

test("本楼变更页:拼不出逐条变更时先弹确认框列出将一并撤回的全部路径,确认后才整条撤销;系统与派生字段没有撤回按钮", async () => {
  const { chat } = fixture();
  const m = chat[FX.IDX.latestStatus];
  const log = m.variables[m.swipe_id].grudge_data.$meta.oplog;
  // 让氛围标签那一条的旧值是对象:无法拼成逐条变更
  log[1].ops[1].b = { 占位: "对象旧值" };
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit, calls: cc } = fakeCommit();
  const { api, calls } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  const atmo = entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === "世界.氛围标签");
  assert.equal(atmo.getAttribute("data-gp-revert"), "confirm");
  atmo.click();
  await flushN();
  assert.equal(cc.length, 0, "确认之前不写");
  const dlg = lastPop(calls).container;
  one(dlg, "data-gp-confirm", "revert-group");
  const t = textIn(dlg);
  assert.ok(t.includes("世界 › 社会事件") && t.includes("世界 › 氛围标签"), "列出同一次操作的全部路径");
  entries(dlg, "revert-group-ok")[0].click();
  await flushN();
  assert.deepEqual(cc.map((c) => c.name), ["undoOplog"]);
  assert.equal(cc[0].args[0].oplogId, "op-占位-2");
  assert.equal(cc[0].args[0].force, false);
  // 取消则不写
  const before = cc.length;
  atmo.click();
  await flushN();
  entries(lastPop(calls).container, "revert-group-cancel")[0].click();
  await flushN();
  assert.equal(cc.length, before);
  // 系统与派生字段:变更照常列出,但没有撤回按钮
  const sysChanges = byAttr(page, "data-gp-change").filter((n) => /上次在场时间/.test(n.getAttribute("data-gp-path") || ""));
  assert.ok(sysChanges.length >= 1, "夹具里确有系统字段的变更");
  assert.equal(entries(page, "revert").filter((n) => /上次在场时间|离场时长|发生时间|服饰tag/.test(n.getAttribute("data-gp-path"))).length, 0);
});

test("撤销冲突:给出“仍然撤销”(force)与“取消”两个选择", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const cc = [];
  const commit = {
    undoOplog: async (a) => {
      cc.push(a);
      if (!a.force) return { ok: false, code: "conflict", reason: "撤销冲突", conflicts: [{ k: "世界.天气", expected: "占位-甲", actual: "占位-乙" }] };
      return { ok: true, code: "ok", reason: "已写入(假)" };
    },
  };
  const { api, calls } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  const weather = entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === "世界.天气");
  // 取消:只有第一次调用
  weather.click();
  await flushN();
  let dlg = lastPop(calls).container;
  one(dlg, "data-gp-confirm", "undo-conflict");
  assert.ok(textIn(dlg).includes("占位-乙"));
  entries(dlg, "undo-conflict-cancel")[0].click();
  await flushN();
  assert.equal(cc.length, 1);
  assert.equal(calls.toast.some(([msg]) => msg === "撤销冲突"), false, "冲突不另弹一句提示,交给选择框");
  // 仍然撤销:第二次带 force
  weather.click();
  await flushN();
  dlg = lastPop(calls).container;
  entries(dlg, "undo-conflict-ok")[0].click();
  await flushN();
  assert.equal(cc.length, 3);
  assert.equal(cc[2].force, true);
  assert.equal(cc[2].oplogId, "op-占位-1");
});

test("模块页:未启用模块上的根级锁与行锁都不可点(aria-disabled),标题说明原因", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api } = makeApi(chat, vm, { page: "faction", module: "势力簿", edit: mod });
  const page = MODULES.render(vm, api);
  const locks = byAttr(page, "data-gp-lock-scope").filter((n) => n.localName === "button");
  assert.ok(locks.some((n) => n.getAttribute("data-gp-lock-scope") === "module"));
  assert.ok(locks.some((n) => n.getAttribute("data-gp-lock-scope") === "row"));
  assert.ok(locks.some((n) => n.getAttribute("data-gp-lock-scope") === "field"), "表格与卡片的字段锁同样常显");
  assert.ok(locks.every((n) => n.getAttribute("aria-disabled") === "true"), "未启用模块页上所有锁按钮都不可点");
  assert.ok(locks.every((n) => n.getAttribute("title").includes("模块未启用")));
  for (const n of locks) n.click();
  await flushN();
  assert.equal(ec.filter((c) => c.name === "openLockDialog").length, 0);
  assert.equal(entries(page, "old-menu").length, 0, "未启用模块的字段没有旧楼菜单");
});

test("模块页:宽屏表格的每个字段单元格都有字段级锁与编辑入口;旧楼表格是“…”菜单;启用的势力簿有新建行", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api } = makeApi(chat, vm, { page: "place", module: "地点簿", edit: mod });
  const page = MODULES.render(vm, api);
  const table = one(page, "data-gp-layout", "table");
  const trs = findAll(table, (n) => n.localName === "tr" && n.hasAttribute("data-gp-row"));
  assert.equal(trs.length, 3);
  for (const tr of trs) {
    const key = tr.getAttribute("data-gp-row");
    const locks = byAttr(tr, "data-gp-lock-scope", "field");
    assert.deepEqual(
      locks.map((n) => n.getAttribute("data-gp-path")).sort(),
      ["类型", "所属", "描述", "重要度"].map((f) => K("地点簿", key, f)).sort(),
      `${key} 的四个字段都有字段级锁`,
    );
    assert.ok(locks.every((n) => n.getAttribute("aria-disabled") === null));
    assert.equal(entries(tr, "edit").length + entries(tr, "add").length, 4, `${key} 的四个字段都有编辑入口`);
    assert.equal(entries(tr, "history").filter((n) => (n.getAttribute("data-gp-path") || "").split(".").length === 3).length, 4);
  }
  // 表格里点字段锁:按字段级打开锁对话框
  byAttr(table, "data-gp-lock-scope", "field").find((n) => n.getAttribute("data-gp-path") === K("地点簿", "占位乙地", "描述")).click();
  await flushN();
  const lk = ec.find((c) => c.name === "openLockDialog").args[0];
  assert.equal(lk.scope, "field");
  assert.equal(lk.pathKey, K("地点簿", "占位乙地", "描述"));
  // 表格里的铅笔
  entries(table, "edit").find((n) => n.getAttribute("data-gp-path") === K("地点簿", "占位乙地", "描述")).click();
  await flushN();
  assert.equal(ec.at(-1).name, "beginEdit");
  assert.equal(ec.at(-1).args[0].target.pathKey, K("地点簿", "占位乙地", "描述"));

  // 势力簿启用时:新建行、表格字段入口
  const act = [...ACTIVE, "势力簿"];
  const vmF = makeVm(chat, FX.IDX.latestStatus, { activeModules: act });
  const { api: apiF } = makeApi(chat, vmF, { page: "faction", module: "势力簿", edit: mod });
  apiF.activeModules = act;
  const pf = MODULES.render(vmF, apiF);
  assert.equal(entries(pf, "new-row").length, 1);
  const ft = one(pf, "data-gp-layout", "table");
  const frow = findAll(ft, (n) => n.localName === "tr" && n.getAttribute("data-gp-row") === FX.FACTION_A)[0];
  assert.equal(byAttr(frow, "data-gp-lock-scope", "field").length, 4);
  assert.equal(entries(frow, "edit").length, 4);
  assert.ok(textIn(frow).includes("〔已死亡〕"), "领袖列仍带派生退场标记");

  // 旧楼:表格单元格是“…”菜单,没有铅笔,锁不可点
  const vmOld = makeVm(chat, FX.IDX.old);
  const { api: apiOld } = makeApi(chat, vmOld, { page: "place", module: "地点簿", edit: mod });
  const po = MODULES.render(vmOld, apiOld);
  const ot = one(po, "data-gp-layout", "table");
  assert.equal(entries(ot, "edit").length, 0);
  assert.ok(entries(ot, "old-menu").filter((n) => (n.getAttribute("data-gp-path") || "").split(".").length === 3).length >= 10, "旧楼每个字段单元格都有“…”");
  assert.ok(byAttr(ot, "data-gp-lock-scope", "field").every((n) => n.getAttribute("aria-disabled") === "true"));
});

test("模块页:近期目标宽屏也是表格(行键、目标、进展、锚词、诞生轮、命中轮、未命中、注入、操作),窄屏卡片;表格单元格有编辑入口、没有锁", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api } = makeApi(chat, vm, { page: "goals", module: "近期目标", edit: mod });
  const page = MODULES.render(vm, api);
  const tables = byAttr(page, "data-gp-layout", "table");
  assert.equal(tables.length, 2, "已注入区与未注入区各一份表格");
  assert.equal(byAttr(page, "data-gp-layout", "cards").length, 2);
  const heads = findAll(tables[0], (n) => n.localName === "th").map((n) => textIn(n));
  assert.deepEqual(heads.slice(0, 8), ["行键", "目标", "进展", "锚词", "诞生轮", "命中轮", "未命中", "注入"]);
  const tr = findAll(tables[0], (n) => n.localName === "tr" && n.getAttribute("data-gp-row") === FX.GOAL_A)[0];
  assert.equal(tr.getAttribute("data-gp-injected"), "1");
  assert.ok(textIn(tr).includes("未命中 0/3") && textIn(tr).includes("本楼生成时:已注入"));
  assert.ok(entries(tr, "edit").some((n) => n.getAttribute("data-gp-path") === K("近期目标", FX.GOAL_A, "目标")));
  assert.ok(entries(tr, "edit").some((n) => n.getAttribute("data-gp-path") === K("近期目标", FX.GOAL_A, "进展")));
  assert.ok(entries(tr, "row-menu").length >= 2, "锚词逐项菜单与行菜单");
  assert.equal(byAttr(page, "data-gp-lock-scope").length, 0);
  entries(page, "new-row")[0].click();
  await flushN();
  assert.equal(ec.at(-1).name, "newRowDialog");
  assert.equal(ec.at(-1).args[0].module, "近期目标");
});

test("角色页:档案小节与孤立档案都有行菜单(编辑、删除整个档案、锁定、历史),删除走 deleteEntityDialog;旧楼上是“…”", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api, calls } = makeApi(chat, vm, { page: "chars", edit: mod });
  const page = CHARS.render(vm, api);
  const sheet = one(page, "data-gp-sheet", FX.F1);
  const menuBtn = findAll(sheet, (n) => n.getAttribute("data-gp-entry") === "row-menu" && n.getAttribute("aria-label") === `${FX.F1} 的档案操作`)[0];
  assert.ok(menuBtn, "档案小节标题上的行菜单");
  menuBtn.click();
  await flushN();
  const menu = lastPop(calls).container;
  const got = findAll(menu, (n) => n.hasAttribute("data-gp-entry")).map((n) => n.getAttribute("data-gp-entry"));
  for (const e of ["edit", "lock", "history", "delete"]) assert.ok(got.includes(e), e);
  entries(menu, "delete")[0].click();
  await flushN();
  const del = ec.at(-1);
  assert.equal(del.name, "deleteEntityDialog");
  assert.equal(del.args[0].root, "角色档案");
  assert.equal(del.args[0].key, FX.F1);
  assert.ok(entries(sheet, "add").length >= 1, "新增标签");
  // 孤立档案:卡片头有条目锁与行菜单
  const orphan = byAttr(page, "data-gp-entity", "占位孤档").find((n) => n.getAttribute("data-gp-group") === "角色档案");
  assert.ok(byAttr(orphan, "data-gp-lock-scope", "row").some((n) => n.getAttribute("data-gp-path") === "角色档案.占位孤档"));
  entries(orphan, "row-menu")[0].click();
  await flushN();
  entries(lastPop(calls).container, "delete")[0].click();
  await flushN();
  assert.equal(ec.at(-1).name, "deleteEntityDialog");
  assert.equal(ec.at(-1).args[0].key, "占位孤档");
  // 旧楼
  const vmOld = makeVm(chat, FX.IDX.old);
  const po = CHARS.render(vmOld, makeApi(chat, vmOld, { page: "chars", edit: mod }).api);
  const so = one(po, "data-gp-sheet", FX.F1);
  assert.ok(entries(so, "old-menu").some((n) => n.getAttribute("data-gp-path") === `角色档案.${FX.F1}`), "旧楼档案小节是“…”菜单");
  assert.equal(entries(so, "row-menu").length, 0);
});

test("各编辑入口都生成:衣柜追加一套、列表项与债务项的项菜单、档案新增标签、本楼概览铅笔、时间线逐楼概览铅笔", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api, calls } = makeApi(chat, vm, { page: "chars", edit: mod });
  const cp = CHARS.render(vm, api);
  const card = byAttr(cp, "data-gp-entity", FX.F1).find((n) => n.getAttribute("data-gp-group") === "女性角色");
  const append = entries(card, "append");
  assert.equal(append.length, 1, "衣柜的“追加一套”");
  append[0].click();
  await flushN();
  assert.equal(ec.at(-1).args[0].target.intent, "append");
  assert.equal(ec.at(-1).args[0].target.pathKey, `女性角色.${FX.F1}.衣柜`);
  // 债务项菜单
  const debtMenus = findAll(card, (n) => n.getAttribute("data-gp-entry") === "row-menu" && n.getAttribute("aria-label") === "债务项操作");
  assert.equal(debtMenus.length, 2);
  debtMenus[0].click();
  await flushN();
  const dm = findAll(lastPop(calls).container, (n) => n.hasAttribute("data-gp-entry")).map((n) => n.getAttribute("data-gp-entry"));
  assert.deepEqual(dm, ["edit", "delete", "lock"]);
  assert.ok(entries(card, "add").some((n) => textIn(n).includes("新增一项")), "债务与别称的“新增一项”");
  assert.ok(entries(one(card, "data-gp-sheet", FX.F1), "add").some((n) => textIn(n).includes("新增标签")));
  // 列表项菜单(环境设定)、本楼概览铅笔
  const ov = OVERVIEW.render(vm, makeApi(chat, vm, { page: "overview", edit: mod }).api);
  const itemMenus = findAll(ov, (n) => n.getAttribute("data-gp-entry") === "row-menu" && n.getAttribute("aria-label") === "列表项操作");
  assert.ok(itemMenus.length >= 5, "环境设定与规则设定的每一项");
  const brief = one(ov, "data-gp-section", "brief");
  assert.equal(entries(brief, "edit").filter((n) => n.getAttribute("data-gp-path") === "概览").length, 1);
  // 时间线:有自有快照的 v7 楼都有概览铅笔
  const tl = HISTORY.renderTimeline(vm, makeApi(chat, vm, { page: "timeline", edit: mod }).api);
  const pencils = findAll(tl, (n) => ["edit", "add"].includes(n.getAttribute("data-gp-entry")) && n.getAttribute("data-gp-path") === "概览");
  assert.ok(pencils.length >= 8);
});

test("时间线概览铅笔:按该楼现读的视图模型与 Expect 进编辑;删了前面的楼后楼号改指别的消息时不进编辑", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { mod, calls: ec } = fakeEdit();
  const { api, calls } = makeApi(chat, vm, { page: "timeline", edit: mod });
  const tl = HISTORY.renderTimeline(vm, api);
  const pencil = (idx) => findAll(tl, (n) => n.getAttribute("aria-label") === `编辑 #${idx} 的概览`)[0];
  pencil(FX.IDX.old).click();
  await flushN();
  const a = ec.at(-1).args[0];
  assert.equal(a.msgId, FX.IDX.old);
  assert.equal(a.mode, "old");
  assert.ok(a.vm && a.vm.idx === FX.IDX.old && a.vm.slot.msg === chat[FX.IDX.old], "vm 不为空");
  assert.ok(a.expect, "expect 不为空");
  assert.equal(a.expect.mode, "old");
  assert.equal(a.expect.slotRef, chat[FX.IDX.old].variables[0].grudge_data);
  assert.equal(a.expect.msgRef.deref(), chat[FX.IDX.old]);
  assert.equal(a.target.floorUid, FX.uidOf(FX.IDX.old));
  pencil(FX.IDX.latestStatus).click();
  await flushN();
  assert.equal(ec.at(-1).args[0].mode, "latest");
  // 删掉前面两楼(时间线不重绘):楼号 18 现在是原来的 #20
  const n = ec.length;
  chat.splice(1, 2);
  pencil(FX.IDX.old).click();
  await flushN();
  assert.equal(ec.length, n, "不把编辑送到别的楼上");
  assert.ok(calls.toast.some(([msg]) => msg.includes("楼已被改绑或删除")));
});

test("覆盖层标记:子字段与列表项的手改同样标“下一轮以此为准”", async () => {
  const { itemToken } = await import("../scripts/v7/paths.js");
  const { chat } = fixture();
  const m = chat[FX.IDX.latestStatus];
  const d = m.variables[m.swipe_id].grudge_data;
  const env = d.世界.环境设定[0];
  d.$meta.overlay[`女性角色.${FX.F1}.在场追踪.状态`] = { v: "在场", del: false, src: "你", at: "占位", rev: 5 };
  d.$meta.overlay[`世界.环境设定#add:${itemToken(env)}`] = { v: env, del: false, src: "你", at: "占位", rev: 5 };
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const cp = CHARS.render(vm, makeApi(chat, vm, { page: "chars" }).api);
  const row = byAttr(cp, "data-gp-path", `女性角色.${FX.F1}.在场追踪`).find((n) => n.getAttribute("data-gp-field") === "在场追踪");
  assert.ok(textIn(row).includes("下一轮以此为准"), "在场追踪.状态 的手改标在 在场追踪 行上");
  const ov = OVERVIEW.render(vm, makeApi(chat, vm, { page: "overview" }).api);
  const envRow = byAttr(ov, "data-gp-field", "环境设定")[0];
  assert.equal(byAttr(envRow, "data-gp-overlay", "1").length, 2, "字段行一处、被手加的那一项一处");
  const items = byAttr(envRow, "data-gp-item");
  assert.equal(byAttr(items[0], "data-gp-overlay", "1").length, 1);
  assert.equal(byAttr(items[1], "data-gp-overlay", "1").length, 0, "没手改的项不标");
  // 精确键 世界.天气 仍然标出;相邻同名前缀不误标
  assert.ok(textIn(byAttr(ov, "data-gp-field", "天气")[0]).includes("下一轮以此为准"));
  assert.equal(BAR.overlayHas({ overlay: { "世界.天气预报": {} } }, "世界.天气"), false);
});

test("覆盖层标记:#add 键带 ~n 与改过值的新增项按条目的 v 认项;删除标记的 #add 不标;带入横幅不计删除标记", async () => {
  const { itemToken } = await import("../scripts/v7/paths.js");
  const { chat } = fixture();
  const m = chat[FX.IDX.latestStatus];
  const d = m.variables[m.swipe_id].grudge_data;
  const [e0, e1] = d.世界.环境设定;
  // e1 是"先加了 e0 这个值、改掉之后又加了一次"的第二条(键带 ~2);e0 的首条已改成 e1 的值;
  // 另有一条删除标记:它不标任何项
  d.$meta.overlay[`世界.环境设定#add:${itemToken(e0)}`] = { v: e1, del: false, src: "你", at: "占位", rev: 5 };
  d.$meta.overlay[`世界.环境设定#add:${itemToken(e0)}~2`] = { v: e0, del: false, src: "你", at: "占位", rev: 5 };
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const ov = OVERVIEW.render(vm, makeApi(chat, vm, { page: "overview" }).api);
  const items = byAttr(byAttr(ov, "data-gp-field", "环境设定")[0], "data-gp-item");
  assert.equal(byAttr(items[0], "data-gp-overlay", "1").length, 1, "~2 键的新增项按 v 标出");
  assert.equal(byAttr(items[1], "data-gp-overlay", "1").length, 1, "改过值的新增项按 v 标出");
  for (const k of Object.keys(d.$meta.overlay)) if (k.startsWith("世界.环境设定#")) delete d.$meta.overlay[k];
  d.$meta.overlay[`世界.环境设定#add:${itemToken(e0)}`] = { v: null, del: true, src: "你", at: "占位", rev: 5 };
  const vm2 = makeVm(chat, FX.IDX.latestStatus);
  const ov2 = OVERVIEW.render(vm2, makeApi(chat, vm2, { page: "overview" }).api);
  const items2 = byAttr(byAttr(ov2, "data-gp-field", "环境设定")[0], "data-gp-item");
  assert.equal(byAttr(items2[0], "data-gp-overlay", "1").length, 0, "删除标记不标项");

  // 带入横幅的条数不计删除标记的 #add 条目;全是删除标记时不出横幅
  const origin = {
    kind: "swipe",
    overlay_count: 3,
    overlay_copy: {
      [`世界.环境设定#add:${itemToken(e0)}`]: { v: null, del: true, src: "你", at: "占位", rev: 5 },
      "世界.天气": { v: "天气占位", del: false, src: "你", at: "占位", rev: 5 },
    },
    carried: false,
  };
  const vm3 = { ...makeVm(chat, FX.IDX.latestStatus), origin };
  const ov3 = OVERVIEW.render(vm3, makeApi(chat, vm3, { page: "overview" }).api);
  assert.ok(textIn(one(ov3, "data-gp-entry", "carry-banner")).includes("上一个回复有 1 处手改"));
  const onlyMarks = { ...origin, overlay_copy: { [`世界.环境设定#add:${itemToken(e0)}`]: { v: null, del: true, src: "你", at: "占位", rev: 5 } } };
  const vm4 = { ...makeVm(chat, FX.IDX.latestStatus), origin: onlyMarks };
  const ov4 = OVERVIEW.render(vm4, makeApi(chat, vm4, { page: "overview" }).api);
  assert.equal(byAttr(ov4, "data-gp-entry", "carry-banner").length, 0);
});

test("覆盖层标记:债务项的 发生时间 与 #t 条目 v 里改时的值不同时,按业务口径(去掉系统子字段)仍认出这一项", async () => {
  const { itemToken, itemRefs } = await import("../scripts/v7/paths.js");
  const { chat } = fixture();
  const m = chat[FX.IDX.latestStatus];
  const d = m.variables[m.swipe_id].grudge_data;
  const debts = d.女性角色[FX.F1].债务;
  const { 发生时间: _t, ...biz } = debts[0];
  // 条目键是改前的项引用,v 是改后的值、发生时间 是改时的;重提取后数据里的 发生时间 已按新的世界时间派生
  d.$meta.overlay[`女性角色.${FX.F1}.债务#t:${itemToken({ ...debts[0], 内容: "改前内容" })}`] = {
    v: { ...debts[0], 发生时间: "占位旧时间" },
    del: false,
    src: "你",
    at: "占位",
    rev: 5,
    bt: itemToken({ ...biz, 内容: "改前内容" }),
  };
  const ref0 = itemRefs(debts)[0].ref;
  const ref1 = itemRefs(debts)[1].ref;
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const page = CHARS.render(vm, makeApi(chat, vm, { page: "chars" }).api);
  const card = byAttr(page, "data-gp-entity", FX.F1).find((n) => n.getAttribute("data-gp-group") === "女性角色");
  const item0 = byAttr(card, "data-gp-item", ref0)[0];
  const item1 = byAttr(card, "data-gp-item", ref1)[0];
  assert.ok(item0 && item1);
  assert.equal(byAttr(item0, "data-gp-overlay", "1").length, 1, "只差系统子字段:标出手改");
  assert.equal(byAttr(item1, "data-gp-overlay", "1").length, 0, "业务内容不同的项不标");
});

test("浮层对话框里的楼(没有宿主):世界页不再放跳页入口,“清理”关掉当前对话框并按工具页重开", () => {
  const { chat } = fixture();
  const vm = { ...makeVm(chat, FX.IDX.latestStatus), dialog: true };
  const { api, calls } = makeApi(chat, vm, { page: "overview", host: null });
  const opened = [];
  let closed = 0;
  api.dialog = true;
  api.close = () => closed++;
  api.openFloorDialog = (n, p) => opened.push([n, p]);
  const page = OVERVIEW.render(vm, api);
  for (const e of ["goto-goals", "goto-place", "goto-faction", "goto-changes"]) {
    assert.equal(entries(page, e).length, 0, e);
  }
  const b = entries(page, "cleanup");
  assert.ok(b.length >= 1, "cleanup");
  b[0].click();
  assert.deepEqual(opened, [[FX.IDX.latestStatus, "tools"]]);
  assert.equal(closed, 1);
  assert.deepEqual(calls.setPage, [], "没有宿主时不调 setPage");
});

test("工具页预览:runLockedPreview 或 v7 runner 缺席时拒绝预览,不退回会直接写楼的 triggerDirectiveUpdate", async () => {
  const { chat } = fixture();
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const sl = { tdu: 0, locked: 0 };
  const statusLogic = {
    triggerDirectiveUpdate: async () => {
      sl.tdu++;
      return { ok: true, token: "不该出现" };
    },
    runLockedPreview: async (fn) => {
      sl.locked++;
      return fn({ lockToken: "占位持锁令牌" });
    },
  };
  const lp = TOOLS._toolsInternals.lockedPreview;
  const { api } = makeApi(chat, vm, { page: "tools", runner: null });
  const r1 = await lp(api, "directive", { text: "占位指令" }, statusLogic);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, "not_ready");
  assert.equal(r1.token, null);
  assert.equal(sl.tdu, 0, "不调 triggerDirectiveUpdate");
  const r2 = await lp(api, "directive", { text: "占位指令" }, { triggerDirectiveUpdate: statusLogic.triggerDirectiveUpdate });
  assert.equal(r2.ok, false);
  assert.equal(sl.tdu, 0);
  const r3 = await lp(api, "module_init", { module: "地点簿" }, null);
  assert.equal(r3.code, "not_ready");
  // 两者都在:经串行锁调 runner,持锁令牌传进去
  const seen = [];
  const runner = { runDirectivePreview: async (a) => (seen.push(a), { ok: true, code: "ok", token: "占位令牌", preview: { changes: [] } }) };
  const { api: api2 } = makeApi(chat, vm, { page: "tools", runner });
  const r4 = await lp(api2, "directive", { text: "占位指令" }, statusLogic);
  assert.equal(r4.token, "占位令牌");
  assert.equal(sl.locked, 1);
  assert.deepEqual(seen, [{ text: "占位指令", lockToken: "占位持锁令牌" }]);
  assert.equal(sl.tdu, 0);
});

test("工具页基线重置:只把当前可见的范围交给引擎(模块关掉后先前勾过的“清空近期目标”不再参与)", async () => {
  const { chat } = fixture();
  const vm = { ...makeVm(chat, FX.IDX.latestStatus), hostId: "h-重置" };
  const { commit, calls: cc } = fakeCommit();
  const r1 = makeApi(chat, vm, { page: "tools", commit });
  const p1 = TOOLS.renderTools(vm, r1.api);
  const box = byAttr(p1, "data-gp-scope", "近期目标清空")[0];
  box.dispatchEvent({ type: "change", target: { checked: true } });
  const r2 = makeApi(chat, vm, { page: "tools", commit });
  r2.api.activeModules = ["地点簿"];
  const p2 = TOOLS.renderTools(vm, r2.api);
  assert.deepEqual(byAttr(p2, "data-gp-scope").map((n) => n.getAttribute("data-gp-scope")), ["离场瞬时", "世界时事"]);
  entries(p2, "reset-preview")[0].click();
  await flushN(20);
  const pd = cc.find((c) => c.name === "previewDirect");
  assert.ok(pd, "经 commit.previewDirect 预览");
  assert.ok(pd.args[0].ops.length > 0);
  assert.ok(pd.args[0].ops.every((o) => o.flags?.resetScope !== "近期目标清空"));
});

test("夹具的假 commit 与 runner 按引擎真函数算预览:变更、被锁拦下与来源都来自 applyDirect", async () => {
  const saved = globalThis.SillyTavern;
  try {
    const env = FX.installFixtureEnv({ variant: "countdown" });
    const engine = await import("../scripts/v7/engine.js");
    const { buildEffectiveRegistry } = await import("../scripts/v7/registry.js");
    const m = env.ctx.chat[FX.IDX.latestStatus];
    const data = m.variables[m.swipe_id].grudge_data;
    const ops = engine.buildBaselineResetOps(data, buildEffectiveRegistry({ activeModules: ["近期目标", "地点簿"] }), ["离场瞬时", "世界时事"]);
    const res = await env.commit.previewDirect({ msgId: FX.IDX.latestStatus, mode: "latest", ops, metaOps: [], source: "重置", purpose: "reset" });
    assert.equal(res.ok, true);
    assert.ok(res.token);
    assert.equal(res.preview.engine, true, "走的是引擎,不是占位差分");
    const del = res.preview.changes.filter((c) => c.kind === "del").map((c) => [c.k, c.src]);
    assert.ok(del.some(([k, s]) => k === `女性角色.${FX.F2}.身体状态` && s === "重置"));
    assert.ok(res.preview.dropped.some((d) => d.code === "locked" && d.path === "世界.社会事件"), "世界根已锁:世界时事被锁拦下");
    assert.equal(data.女性角色[FX.F2].身体状态, "占位-离场身体状态", "预览不改夹具数据");
    const dir = await env.runner.runDirectivePreview({ text: "占位指令", lockToken: "占位持锁令牌" });
    assert.equal(dir.preview.engine, true);
    assert.ok(dir.preview.changes.some((c) => c.k === "_user.信息" && c.src === "指令"));
    assert.ok(dir.preview.dropped.some((d) => d.code === "locked" && d.path === "世界.天气"));
    const clean = await env.commit.previewDirect({ msgId: FX.IDX.latestStatus, mode: "latest", ops: engine.buildDeprecatedCleanupOps(data, buildEffectiveRegistry({})), purpose: "cleanup", source: "你" });
    assert.ok(clean.preview.changes.some((c) => c.k === "世界.事件追踪" && c.kind === "del"));
  } finally {
    if (saved === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = saved;
  }
});

test("码表同名:面板的 COMMIT_LABELS 与 commit 的 COMMIT_CODES、panel_data 的 DROP_LABELS 与引擎 DROP_CODES 逐条一致", async () => {
  const { COMMIT_CODES } = await import("../scripts/v7/commit.js");
  const { DROP_CODES } = await import("../scripts/v7/engine.js");
  for (const [code, label] of Object.entries(COMMIT_CODES)) {
    const mine = BAR.COMMIT_LABELS[code];
    if (code === "not_latest") assert.ok(mine.startsWith(label), code);
    else assert.equal(mine, label, code);
  }
  for (const code of Object.keys(BAR.COMMIT_LABELS)) assert.ok(Object.hasOwn(COMMIT_CODES, code), code);
  for (const [code, d] of Object.entries(DROP_CODES)) {
    if (!/^[a-z_]+$/.test(code)) continue; // 策略码本身就是中文
    assert.equal(PD.dropLabel(code), d.label, code);
  }
});

test("本楼变更页:日志里 commit 附加的元数据记录($newlist、$evictnew 等,带 m 字段)不算路径,单路径日志照旧整条撤销", () => {
  const { chat } = fixture();
  const m = chat[FX.IDX.latestStatus];
  const d = m.variables[m.swipe_id].grudge_data;
  const e = d.$meta.oplog.find((x) => x.id === "op-占位-1");
  e.ops.push({ k: "$newlist:世界.环境设定", b: null, bd: true, a: true, ad: false, ovb: null, m: "newlist" });
  e.ops.push({ k: "$evictnew:地点簿.占位", b: null, bd: true, a: {}, ad: false, ovb: null, m: "evictnew" });
  const vm = makeVm(chat, FX.IDX.latestStatus);
  const { commit } = fakeCommit();
  const { api } = makeApi(chat, vm, { page: "changes", commit });
  const page = HISTORY.render(vm, api);
  const btn = entries(page, "revert").find((n) => n.getAttribute("data-gp-path") === "世界.天气");
  assert.equal(btn.getAttribute("data-gp-revert"), "undo", "元数据记录不让它变成需要确认的多路径撤回");
});
