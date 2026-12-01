// 面板编辑(U8:scripts/panel/panel_edit.js)单测,对应设计 D10 一 20 与 D7 十:
// 闸门各条件(被拒时保留编辑框与草稿)、Expect 按打开时记下的那一份核对、mode latest 的 not_latest、撤销核对冲突
// 与重做、组撤销按 grp 扫描整个聊天并与 grp_floors 核对、向后传播的范围(跳过继承楼、遇到改写停止、50 楼上限、
// 批量只保存一次)、带入的定位顺序(raw_hash 唯一匹配 → 保存的副本)、closeEditor 各路径都恢复倒计时并注销登记、
// Ctrl+Z 只在宿主内且焦点不在输入控件时生效。前半用假 commit(只记录调用、按脚本返回);后半接真实的 commit、
// engine、lineage、floor_io(tests/harness/fake_st.mjs 假环境),核对闸门与 Expect 的真实拒写、批量只保存一次。
// 倒计时用真实的 status_countdown。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/panel_edit.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

// ---------------------------------------------------------------- 最小假 DOM(先装好,再装假酒馆环境)

const htmlWrites = [];
class FNode {
  constructor(doc, type) {
    this.ownerDocument = doc;
    this.nodeType = type;
    this.parentNode = null;
    this.childNodes = [];
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument;
  }
  appendChild(child) {
    if (child.nodeType === 11) {
      for (const k of [...child.childNodes]) this.appendChild(k);
      return child;
    }
    child.parentNode?.removeChild?.(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  append(...kids) {
    for (const k of kids) this.appendChild(typeof k === "string" ? this.ownerDocument.createTextNode(k) : k);
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    child.parentNode?.removeChild?.(child);
    child.parentNode = this;
    this.childNodes.splice(Math.max(0, this.childNodes.indexOf(ref)), 0, child);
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
    this.append(...kids.filter((k) => k !== null && k !== undefined));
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
class FElement extends FNode {
  constructor(doc, tag, ns = null) {
    super(doc, 1);
    this.localName = String(tag).toLowerCase();
    this.tagName = ns ? String(tag) : String(tag).toUpperCase();
    this.attrs = new Map();
    this.listeners = [];
    const style = new Map();
    this.style = { setProperty: (k, v) => style.set(k, String(v)), getPropertyValue: (k) => style.get(k) ?? "" };
    const self = this;
    this.classList = { contains: (c) => String(self.getAttribute("class") || "").split(/\s+/).includes(c) };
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
    for (const l of [...this.listeners]) if (l.type === ev.type) l.fn(ev);
    return true;
  }
  click() {
    this.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
  }
  focus() {}
  set innerHTML(v) {
    htmlWrites.push(String(v));
  }
  get innerHTML() {
    return "";
  }
}
class FDocument extends FNode {
  constructor() {
    super(null, 9);
    this.ownerDocument = this;
    this.body = new FElement(this, "body");
    this.appendChild(this.body);
  }
  createElement(t) {
    return new FElement(this, t);
  }
  createElementNS(ns, t) {
    return new FElement(this, t, ns);
  }
  createTextNode(t) {
    return new FText(this, t);
  }
  createDocumentFragment() {
    return new FNode(this, 11);
  }
  querySelector() {
    return null;
  }
}
const fakeDoc = new FDocument();
globalThis.document = fakeDoc;

const { installFakeSt, aiFloor, userFloor } = await import("./harness/fake_st.mjs");
const env = await installFakeSt({ loadLibs: false, captureConsole: false, chatId: "CHAT_A", pipeline: "v7", document: fakeDoc });

const { normalizeFloorBody, hashText, toStatusView } = await import("../scripts/utils.js");
const lineage = await import("../scripts/v7/lineage.js");
const brief = await import("../scripts/v7/modules/brief.js");
const derive = await import("../scripts/v7/derive.js");
const PD = await import("../scripts/panel/panel_data.js");
const cd = await import("../scripts/status_countdown.js");
const gen = await import("../scripts/gen_lifecycle.js");
const { createFloorIo } = await import("../scripts/v7/floor_io.js");
const { createV7Commit } = await import("../scripts/v7/commit.js");
const E = await import("../scripts/panel/panel_edit.js");
const { itemRefs, encodePathKey } = await import("../scripts/v7/paths.js");
const { getFieldMeta } = await import("../scripts/v7/registry.js");

PD.configurePanelData({ lineage, brief, derive });

// ---------------------------------------------------------------- 查找与交互

function findAll(node, pred) {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 1 && pred(n)) out.push(n);
    for (const c of n.childNodes || []) walk(c);
  };
  walk(node);
  return out;
}
const byAttr = (node, k, v) => findAll(node, (n) => (v === undefined ? n.hasAttribute(k) : n.getAttribute(k) === v));
const one = (node, k, v) => {
  const list = byAttr(node, k, v);
  assert.ok(list.length, `找不到 [${k}="${v}"]`);
  return list[0];
};
const input = (node, name) => one(node, "data-gp-input", name);
const btnOf = (node, name) => one(node, "data-gp-entry", name);
function setVal(el, v) {
  el.value = v;
  el.dispatchEvent({ type: "input" });
  el.dispatchEvent({ type: "change" });
}
const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------- 夹具

const P = "占位";
const CHAT_ID = "占位聊天";
const UID = (n) => `f0000000000${String(n).padStart(2, "0")}`.slice(0, 13);

function v7snap(uid, biz, meta = {}) {
  return {
    ...biz,
    $meta: { v: 2, pipeline: "v7", floor_uid: uid, rev: 1, round: 1, base_uid: null, locks: {}, lock_ops: [], overlay: {}, rows: {}, evicted: {}, ts: {}, incomplete: {}, pending_delete: [], dropped: [], changes_src: {}, oplog: [], derive_notes: [], ...meta },
  };
}
const BIZ = (place = `${P}地点甲`) => ({
  世界: { 时间: "0001/01/01 00:00", 当前地点: place, 天气: `${P}天气` },
  女性角色: { 占位女甲: { 基本设定: `${P}设定`, 在场追踪: { 状态: "在场" }, 衣柜: `${P}套甲`, 别称: [`${P}别称`] } },
});

// 0 AI · 1 用户 · 2 AI(最新状态楼)
function smallChat({ meta2 = {} } = {}) {
  return [
    aiFloor({ mes: `${P}正文零`, sendDate: "SD_0", vars: [{ grudge_data: v7snap(UID(0), BIZ()) }] }),
    userFloor({ mes: `${P}输入` }),
    aiFloor({ mes: `${P}正文二`, sendDate: "SD_2", vars: [{ grudge_data: v7snap(UID(2), BIZ(), { round: 2, ...meta2 }) }] }),
  ];
}

function fakeCommit({ gate = null } = {}) {
  const calls = [];
  const queue = {};
  const ok = (extra = {}) => ({ ok: true, code: "ok", reason: "已写入(假)", msgId: null, swipeId: null, oplogId: null, changes: [], dropped: [], warnings: [], conflicts: null, ...extra });
  const c = {};
  for (const n of ["commitFloorOps", "correctOldFloor", "commitBrief", "undoOplog", "redoLast", "undoGroup", "bringToLatest", "propagateForward", "commitPreviewToken", "carrySwipeEdits", "dismissCarry", "restoreEvicted"]) {
    c[n] = async (...args) => {
      calls.push({ name: n, args });
      const q = queue[n];
      const r = q && q.length ? q.shift() : ok();
      return typeof r === "function" ? r(...args) : r;
    };
  }
  c.cancelPreviewToken = (t) => {
    calls.push({ name: "cancelPreviewToken", args: [t] });
    return true;
  };
  c.isFloorWriteBlocked = (id, o) => {
    calls.push({ name: "isFloorWriteBlocked", args: [id, o] });
    return gate ?? { blocked: false, code: null, reason: "" };
  };
  const push = (name, ...rs) => {
    (queue[name] ||= []).push(...rs);
  };
  const of = (name) => calls.filter((x) => x.name === name);
  return { commit: c, calls, push, of, ok };
}

function makeApi({ chat, commit, hostId = "h1", host = null, isV7 = true, settings = {}, chatId = CHAT_ID } = {}) {
  const rec = { toast: [], popovers: [], editing: [] };
  let editing = null;
  const api = {
    host,
    hostId,
    chat,
    chatId,
    isV7,
    settings,
    bodyOf: (t) => normalizeFloorBody(t),
    getCommit: async () => commit,
    openPopover: (opts) => {
      const container = fakeDoc.createElement("div");
      const p = { opts, container, closed: false, why: null };
      p.close = (why) => {
        if (p.closed) return;
        p.closed = true;
        p.why = why;
        opts.onClose?.(why);
      };
      const content = opts.build?.({ close: p.close, container, root: null, kind: opts.kind });
      if (content && content !== container) container.appendChild(content);
      rec.popovers.push(p);
      return { close: p.close, el: container, isOpen: () => !p.closed };
    },
    toast: (m, l) => rec.toast.push([String(m), l]),
    setEditing: (s) => {
      editing = s || null;
      rec.editing.push(s ? s.id : null);
    },
    getEditing: () => editing,
  };
  const open = () => rec.popovers.filter((p) => !p.closed);
  const top = () => open().at(-1) ?? null;
  return { api, rec, open, top };
}

function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    get size() {
      return m.size;
    },
  };
}

const rawHashOf = (t) => hashText(normalizeFloorBody(t));
function expectOf(chat, i, mode = "latest") {
  const m = chat[i];
  return { chatId: CHAT_ID, msgRef: new WeakRef(m), swipeId: m.swipe_id ?? 0, rawHash: rawHashOf(m.mes), slotRef: m.variables[m.swipe_id ?? 0]?.grudge_data ?? null, floorUid: null, rev: 1, mode };
}
const target = (kind, o) => ({ kind, group: null, entity: null, field: null, sub: null, item: null, meta: null, value: undefined, intent: null, ...o });
function fieldTarget(root, entity, field, value, intent = null) {
  const segs = [root, entity, field].filter(Boolean);
  return target("field", { root, entity, field, meta: getFieldMeta(root, null, field), value, intent, pathKey: encodePathKey(segs) });
}

let store;
beforeEach(() => {
  E._resetPanelEditForTests();
  cd._resetCountdownForTests();
  store = fakeStorage();
  E.configurePanelEdit({ sessionStorage: store });
  PD.invalidatePanelDataCache();
  lineage.clearLineageCache();
});

// 倒计时指向一个新楼(通常是刚生成、尚无快照的楼),编辑会话以自己的原因暂停它
function startCd(chat, idx = 3) {
  cd.configureCountdown({ getChatInfo: () => ({ chatId: CHAT_ID, chat }) });
  cd.startCountdown({ msgId: idx, chatId: CHAT_ID, seconds: 600 });
}

// ================================================================== 会话、提交与闸门(假 commit)

test("beginEdit:登记会话(listEditSessions、宿主 setEditing)、以 panel_edit:<宿主>:<会话> 暂停倒计时;提交成功后恢复并注销", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, rec, top } = makeApi({ chat, commit: fc.commit });
  startCd(chat);
  const s = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "当前地点", `${P}地点甲`) });
  assert.ok(s && s.id);
  assert.deepEqual(E.listEditSessions().map((x) => [x.sessionId, x.hostId, x.msgId, x.mode]), [[s.id, "h1", 2, "latest"]]);
  assert.equal(api.getEditing(), s);
  const st = cd.getCountdownState();
  assert.equal(st.paused, true);
  assert.deepEqual(st.reasons, [`panel_edit:h1:${s.id}`]);
  const pop = top();
  assert.equal(pop.opts.kind, "drawer");
  setVal(input(pop.container, "text"), `${P}地点乙`);
  btnOf(pop.container, "edit-save").click();
  await flush();
  const call = fc.of("commitFloorOps")[0].args[0];
  assert.deepEqual(
    { msgId: call.msgId, mode: call.mode, source: call.source, purpose: call.purpose, ops: call.ops.map((o) => [o.kind, o.segs.join("."), o.value, o.source]) },
    { msgId: 2, mode: "latest", source: "你", purpose: "user", ops: [["set", "世界.当前地点", `${P}地点乙`, "你"]] },
  );
  assert.equal(pop.closed, true);
  assert.equal(pop.why, "commit");
  assert.deepEqual(E.listEditSessions(), []);
  assert.equal(api.getEditing(), null);
  assert.equal(cd.getCountdownState().paused, false);
  assert.ok(rec.toast.some(([m, l]) => l === "success" && m.includes("已写入")));
  assert.deepEqual(htmlWrites, []);
});

test("闸门拒写(抽取中、倒计时指向该楼、生成中…):编辑框与草稿保留、会话仍在、倒计时仍暂停;之后放行即写入", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  startCd(chat);
  for (const code of ["blocked_extracting", "blocked_countdown", "blocked_generating", "blocked_gc_pending", "blocked_swiping"]) {
    fc.push("commitFloorOps", { ok: false, code, reason: `${P}${code}` });
  }
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  const pop = top();
  const ta = input(pop.container, "text");
  setVal(ta, `${P}新天气`);
  for (const code of ["blocked_extracting", "blocked_countdown", "blocked_generating", "blocked_gc_pending", "blocked_swiping"]) {
    btnOf(pop.container, "edit-save").click();
    await flush();
    assert.equal(pop.closed, false, code);
    assert.equal(ta.value, `${P}新天气`, "草稿保留");
    const err = one(pop.container, "data-gp-edit-errors", "1").textContent;
    assert.ok(err.includes(`${P}${code}`) && err.includes("保留"), err);
    assert.equal(E.listEditSessions().length, 1);
    assert.equal(cd.getCountdownState().paused, true);
  }
  btnOf(pop.container, "edit-save").click();
  await flush();
  assert.equal(pop.closed, true);
  assert.equal(fc.of("commitFloorOps").length, 6);
  assert.equal(cd.getCountdownState().paused, false);
});

test("Expect:提交时带的是打开编辑时记下的那一份(之后快照对象被别的写入换掉也不重读);没给时按楼号现取;Expect 类失败保留草稿", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const ex = expectOf(chat, 2);
  const original = ex.slotRef;
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: ex, target: fieldTarget("世界", null, "天气", `${P}天气`) });
  // 打开之后该格被别的写入换成新对象(v6 updateVariablesWith、斩杀、抽取都会这样)
  chat[2].variables[0].grudge_data = structuredClone(chat[2].variables[0].grudge_data);
  for (const code of ["data_changed", "swipe_changed", "body_changed", "floor_moved", "chat_changed"]) fc.push("commitFloorOps", { ok: false, code, reason: `${P}${code}` });
  setVal(input(top().container, "text"), `${P}新天气`);
  for (const code of ["data_changed", "swipe_changed", "body_changed", "floor_moved", "chat_changed"]) {
    btnOf(top().container, "edit-save").click();
    await flush();
    assert.ok(one(top().container, "data-gp-edit-errors", "1").textContent.includes(`${P}${code}`));
  }
  const sent = fc.of("commitFloorOps").map((c) => c.args[0].expect);
  assert.ok(sent.every((e) => e.slotRef === original), "始终是打开时的对象");
  assert.ok(sent.every((e) => e.msgRef.deref() === chat[2]));
  top().close("cancel");
  // 没给 Expect:按楼号现取(chatId、消息对象引用、格号、正文哈希、快照对象、楼级 id)
  await E.beginEdit({ api, msgId: 2, mode: "latest", target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(top().container, "text"), `${P}新天气二`);
  btnOf(top().container, "edit-save").click();
  await flush();
  const now = fc.of("commitFloorOps").at(-1).args[0].expect;
  assert.equal(now.chatId, CHAT_ID);
  assert.equal(now.msgRef.deref(), chat[2]);
  assert.equal(now.swipeId, 0);
  assert.equal(now.rawHash, rawHashOf(chat[2].mes));
  assert.equal(now.slotRef, chat[2].variables[0].grudge_data);
  assert.equal(now.floorUid, UID(2));
});

test("mode latest 时最新状态楼已变:提示'本楼已不是最新状态楼,可改用带到现在',草稿保留", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  fc.push("commitFloorOps", { ok: false, code: "not_latest", reason: "本楼已不是最新状态楼" });
  const { api, top } = makeApi({ chat, commit: fc.commit });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(top().container, "text"), `${P}新天气`);
  btnOf(top().container, "edit-save").click();
  await flush();
  const err = one(top().container, "data-gp-edit-errors", "1").textContent;
  assert.ok(err.includes("本楼已不是最新状态楼") && err.includes("带到现在"), err);
  assert.equal(E.reasonText({ code: "not_latest", reason: "本楼已不是最新状态楼,可改用带到现在" }).match(/带到现在/g).length, 1, "不重复拼接");
});

test("仅订正本楼(mode old):提交走 correctOldFloor({msgId, ops, metaOps, expect}),不走 commitFloorOps", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  await E.correctOldFloorDialog({ api, msgId: 0, mode: "old", expect: expectOf(chat, 0, "old"), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  assert.ok(top().container.textContent.includes("仅订正本楼"));
  setVal(input(top().container, "text"), `${P}订正`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.equal(fc.of("commitFloorOps").length, 0);
  const c = fc.of("correctOldFloor")[0].args[0];
  assert.deepEqual([c.msgId, c.ops.map((o) => o.value), c.metaOps, c.expect.mode], [0, [`${P}订正`], [], "old"]);
});

test("受保护删除:清空衣柜先弹二次确认;取消不写,确认后带 confirmedProtected;引擎回 needs_confirm 时补一次确认再带标记重交", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top, open } = makeApi({ chat, commit: fc.commit });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("女性角色", "占位女甲", "衣柜", `${P}套甲`) });
  const editor = top();
  setVal(input(editor.container, "full"), "");
  btnOf(editor.container, "edit-save").click();
  await flush();
  let confirm = top();
  assert.notEqual(confirm, editor);
  assert.ok(confirm.container.textContent.includes("受保护"));
  btnOf(confirm.container, "edit-confirm-cancel").click();
  await flush();
  assert.equal(fc.of("commitFloorOps").length, 0);
  assert.equal(editor.closed, false);
  btnOf(editor.container, "edit-save").click();
  await flush();
  btnOf(top().container, "edit-confirm-ok").click();
  await flush();
  const op = fc.of("commitFloorOps")[0].args[0].ops[0];
  assert.deepEqual([op.kind, op.flags.confirmedProtected], ["del", true]);
  assert.equal(editor.closed, true);
  // 引擎判出本批含未确认的受保护删除:整批不写,面板补确认后只给那几条带标记重交
  // (面板自己不弹确认的删除:清空普通字段 身体状态)
  fc.push("commitFloorOps", { ok: false, code: "needs_confirm", dropped: [{ code: "needs_confirm", path: "女性角色.占位女甲.身体状态" }] });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("女性角色", "占位女甲", "身体状态", `${P}状态`) });
  const ed2 = top();
  setVal(input(ed2.container, "text"), "");
  btnOf(ed2.container, "edit-save").click();
  await flush();
  confirm = top();
  assert.notEqual(confirm, ed2);
  assert.ok(confirm.container.textContent.includes("女性角色 › 占位女甲 › 身体状态"));
  btnOf(confirm.container, "edit-needs-confirm-ok").click();
  await flush();
  const last2 = fc.of("commitFloorOps").slice(-2).map((c) => c.args[0].ops[0]);
  assert.deepEqual(last2.map((o) => o.kind), ["del", "del"]);
  assert.deepEqual(last2.map((o) => o.flags.confirmedProtected ?? false), [false, true]);
  assert.equal(open().length, 0);
});

test("手改后自动锁定(auto_lock_on_edit 打开):同批带上字段锁;近期目标、删除不加", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit, settings: { auto_lock_on_edit: true } });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(top().container, "text"), `${P}新天气`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[0].args[0].metaOps, [{ kind: "lock", k: "世界.天气", scope: "field", until_round: null }]);
});

// ================================================================== closeEditor 的每条路径

test("closeEditor 各路径(取消、点外部、Esc、closeAllPopovers、切聊天、宿主重建、总开关关闭、提交):倒计时恢复、登记注销、浮层关闭;非提交非取消的关闭存草稿,重开时可恢复", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const paths = [
    ["cancel", (s, pop) => btnOf(pop.container, "edit-cancel").click(), false],
    ["outside", (s, pop) => pop.close("outside"), true],
    ["escape", (s, pop) => pop.close("escape"), true],
    ["close_all", (s, pop) => pop.close("close_all"), true],
    ["chat_changed", () => E.closeAllEditors("chat_changed"), true],
    ["rebuild", (s) => E.closeEditor(s, "rebuild"), true],
    ["master_changed", () => E.closeAllEditors("master_changed"), true],
    ["destroy", (s) => E.closeEditor(s, "destroy"), true],
  ];
  for (const [why, doClose, keepsDraft] of paths) {
    E._resetPanelEditForTests();
    cd._resetCountdownForTests();
    store = fakeStorage();
    E.configurePanelEdit({ sessionStorage: store });
    const { api, top } = makeApi({ chat, commit: fc.commit, hostId: `h-${why}` });
    startCd(chat);
    const s = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
    const pop = top();
    setVal(input(pop.container, "text"), `${P}草稿-${why}`);
    assert.equal(cd.getCountdownState().paused, true, why);
    doClose(s, pop);
    assert.equal(cd.getCountdownState().paused, false, `${why}:倒计时恢复`);
    assert.deepEqual(E.listEditSessions(), [], `${why}:注销`);
    assert.equal(api.getEditing(), null, `${why}:宿主登记清空`);
    assert.equal(pop.closed, true, `${why}:浮层关闭`);
    assert.equal(store.size, keepsDraft ? 1 : 0, `${why}:草稿`);
    assert.equal(E.closeEditor(s, "again"), false, "幂等");
    if (keepsDraft) {
      await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
      const again = top();
      btnOf(again.container, "draft-restore").click();
      assert.equal(input(again.container, "text").value, `${P}草稿-${why}`);
      assert.equal(byAttr(again.container, "data-gp-entry", "draft-banner").length, 0);
      btnOf(again.container, "edit-cancel").click();
      assert.equal(store.size, 0, "恢复后提交或取消即删草稿");
    }
  }
});

test("编辑框有输入即续期:倒计时的暂停到上限自动恢复后,再输入会重新以本会话原因暂停", async () => {
  const chat = smallChat();
  const { api, top } = makeApi({ chat, commit: fakeCommit().commit });
  startCd(chat);
  const s = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  cd.resumeCountdown(s.pauseReason); // 模拟 2 分钟闲置上限到点
  assert.equal(cd.getCountdownState().paused, false);
  setVal(input(top().container, "text"), `${P}继续输入`);
  assert.equal(cd.getCountdownState().paused, true);
  assert.ok(cd.getCountdownState().reasons.includes(s.pauseReason));
  top().close("cancel");
  assert.equal(cd.getCountdownState().paused, false);
});

test("会话一创建就无条件暂停倒计时(实现期修订四 3):倒计时指向本楼、指向别的楼、此刻没有倒计时(之后开出的一启动就暂停)都一样;收尾恢复", async () => {
  const chat = smallChat();
  const fc = fakeCommit({ gate: { blocked: true, code: "blocked_countdown", reason: "该楼倒计时中" } });
  const { api, top } = makeApi({ chat, commit: fc.commit });
  cd.configureCountdown({ getChatInfo: () => ({ chatId: CHAT_ID, chat }) });
  // 倒计时指向被编辑的这一楼本身:照样暂停;打开时提示提交会被拒,并说明可在状态条上立即更新或跳过本轮
  cd.startCountdown({ msgId: 2, msgRef: chat[2], chatId: CHAT_ID, seconds: 600 });
  const s = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  await flush();
  assert.equal(cd.getCountdownState().paused, true);
  assert.deepEqual(cd.getCountdownState().reasons, [s.pauseReason]);
  const gate = one(top().container, "data-gp-edit-gate", "1").textContent;
  assert.ok(gate.includes("该楼倒计时中") && gate.includes("立即更新") && gate.includes("跳过本轮"), gate);
  cd.resumeCountdown(s.pauseReason); // 闲置上限到点
  setVal(input(top().container, "text"), `${P}输入`);
  assert.equal(cd.getCountdownState().paused, true, "输入即续期");
  top().close("cancel");
  assert.equal(cd.getCountdownState().paused, false);
  // 此刻没有倒计时:会话登记为持有者,之后开出的倒计时(哪一楼都一样)一启动就暂停
  cd.cancelCountdown({ silent: true });
  const s2 = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  cd.startCountdown({ msgId: 2, msgRef: chat[2], chatId: CHAT_ID, seconds: 600 });
  assert.equal(cd.getCountdownState().paused, true);
  assert.deepEqual(cd.getCountdownState().reasons, [s2.pauseReason]);
  top().close("escape");
  assert.equal(cd.getCountdownState().paused, false);
  // 指向别的楼
  cd.startCountdown({ msgId: 3, chatId: CHAT_ID, seconds: 600 });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  assert.equal(cd.getCountdownState().paused, true);
  top().close("cancel");
  assert.equal(cd.getCountdownState().paused, false);
});

test("面板之外的编辑框(设置页 YAML 编辑器)按同一规则登记会话,closeEditor 收尾", () => {
  const chat = smallChat();
  E.configurePanelEdit({ sessionStorage: store, getContext: () => ({ chat, chatId: CHAT_ID }) });
  startCd(chat);
  const s = E.openEditSession({ hostId: "settings", msgId: 2, mode: "latest", expect: expectOf(chat, 2), kind: "yaml" });
  assert.deepEqual(E.listEditSessions().map((x) => [x.hostId, x.msgId, x.mode]), [["settings", 2, "latest"]]);
  assert.equal(cd.getCountdownState().paused, true);
  assert.equal(E.touchEditSession(s), true);
  assert.equal(E.closeEditor(s, "tab_rebuilt"), true);
  assert.equal(cd.getCountdownState().paused, false);
  assert.equal(E.touchEditSession(s), false);
});

test("设置页的两个编辑框同时开着:缺省 hostId 按种类分开(settings:<kind>),互不收尾;同一种再开才替换旧的", () => {
  const chat = smallChat();
  E.configurePanelEdit({ sessionStorage: store, getContext: () => ({ chat, chatId: CHAT_ID }) });
  startCd(chat);
  const yaml = E.openEditSession({ msgId: 2, mode: "latest", expect: expectOf(chat, 2), kind: "yaml" });
  const mgr = E.openEditSession({ msgId: 0, mode: "old", expect: expectOf(chat, 0, "old"), kind: "floor_manager" });
  assert.deepEqual(
    E.listEditSessions().map((x) => [x.hostId, x.msgId, x.mode]),
    [
      ["settings:yaml", 2, "latest"],
      ["settings:floor_manager", 0, "old"],
    ],
  );
  assert.equal(yaml.closed, false, "后开的楼层管理器不收尾 YAML 编辑器");
  assert.deepEqual(cd.getCountdownState().reasons.sort(), [yaml.pauseReason, mgr.pauseReason].sort());
  const yaml2 = E.openEditSession({ msgId: 2, mode: "latest", expect: expectOf(chat, 2), kind: "yaml" });
  assert.equal(yaml.closed, true);
  assert.equal(yaml.closeWhy, "replaced");
  assert.equal(mgr.closed, false);
  E.closeEditor(yaml2, "cancel");
  E.closeEditor(mgr, "cancel");
  assert.equal(cd.getCountdownState().paused, false);
});

test("同一宿主上再开编辑:遗留的会话先收尾(replaced),不会两个会话同时暂停倒计时", async () => {
  const chat = smallChat();
  const { api } = makeApi({ chat, commit: fakeCommit().commit });
  const a = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  const b = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "当前地点", `${P}地点甲`) });
  assert.equal(a.closed, true);
  assert.equal(a.closeWhy, "replaced");
  assert.deepEqual(E.listEditSessions().map((x) => x.sessionId), [b.id]);
});

test("v6 卡只读、提交接口不在时保留编辑框", async () => {
  const chat = smallChat();
  const { api, rec } = makeApi({ chat, commit: fakeCommit().commit, isV7: false });
  assert.equal(await E.beginEdit({ api, msgId: 2, mode: "latest", target: fieldTarget("世界", null, "天气", `${P}天气`) }), null);
  assert.ok(rec.toast.some(([m]) => m.includes("本卡为 v6")));
  const m2 = makeApi({ chat, commit: null });
  await E.beginEdit({ api: m2.api, msgId: 2, mode: "latest", target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(m2.top().container, "text"), `${P}x`);
  btnOf(m2.top().container, "edit-save").click();
  await flush();
  assert.ok(one(m2.top().container, "data-gp-edit-errors", "1").textContent.includes("提交接口尚未就位"));
});

test("打开时先查一次闸门:会被拒时在编辑框里提前提示,照样可以编辑", async () => {
  const chat = smallChat();
  const fc = fakeCommit({ gate: { blocked: true, code: "blocked_extracting", reason: "正在同步状态" } });
  const { api, top } = makeApi({ chat, commit: fc.commit });
  await E.beginEdit({ api, msgId: 2, mode: "latest", target: fieldTarget("世界", null, "天气", `${P}天气`) });
  await flush();
  assert.deepEqual(fc.of("isFloorWriteBlocked")[0].args, [2, { mode: "latest" }]);
  assert.ok(one(top().container, "data-gp-edit-gate", "1").textContent.includes("正在同步状态"));
});

// ================================================================== 列表项、新建、改名、删除、锁、概览

test("删一项:先确认再以带 't' 项标记的 del 写入;取消不写", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const list = [`${P}别称`];
  const ref = itemRefs(list)[0].ref;
  const t = target("item", { root: "女性角色", entity: "占位女甲", field: "别称", meta: getFieldMeta("女性角色", null, "别称"), value: list[0], item: { atSeg: 2, kind: "t", id: ref, token: ref, index: 0 }, intent: "delete" });
  const p = E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: t });
  await flush();
  btnOf(top().container, "delete-item-ok").click();
  await p;
  const op = fc.of("commitFloorOps")[0].args[0].ops[0];
  assert.deepEqual([op.kind, op.segs.join("."), op.item], ["del", "女性角色.占位女甲.别称", { atSeg: 2, kind: "t", id: ref }]);
  assert.deepEqual(E.listEditSessions(), []);
});

test("新建角色、新建行、改名:表单校验不过不写;通过后一批变更经 commitFloorOps", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  await E.newEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), groups: ["女性角色", "男性角色"], defaultGroup: "女性角色" });
  setVal(input(top().container, "name"), "占位女甲");
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.equal(fc.of("commitFloorOps").length, 0);
  assert.ok(one(top().container, "data-gp-edit-errors", "1").textContent.includes("同名角色"));
  setVal(input(top().container, "name"), `${P}新角色`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[0].args[0].ops.map((o) => o.segs.join(".")), [`女性角色.${P}新角色.在场追踪.状态`]);
  await E.newRowDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), module: "地点簿" });
  setVal(input(top().container, "key"), `${P}新地点`);
  setVal(input(top().container, "类型"), "自然");
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[1].args[0].ops.map((o) => [o.segs.slice(2).join("."), o.value]), [["类型", "自然"], ["重要度", "普通"]]);
  await E.renameDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), root: "女性角色", from: "占位女甲", addAliasDefault: true });
  setVal(input(top().container, "name"), `${P}改名`);
  btnOf(top().container, "edit-save").click();
  await flush();
  const rn = fc.of("commitFloorOps")[2].args[0].ops[0];
  assert.deepEqual([rn.kind, rn.segs, rn.value], ["rename", ["女性角色", "占位女甲"], { to: `${P}改名`, addAlias: true }]);
});

test("删除角色两条路径:默认按钮'标记永久退场' → set 在场追踪.状态;'彻底删除'再确认一次 → del 带 confirmedProtected;簿册行确认后 del", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  let p = E.deleteEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), root: "女性角色", key: "占位女甲", entry: BIZ().女性角色.占位女甲 });
  await flush();
  assert.ok(byAttr(top().container, "data-gp-entry", "delete-retire").length === 1);
  btnOf(top().container, "delete-retire").click();
  await p;
  assert.deepEqual(fc.of("commitFloorOps")[0].args[0].ops.map((o) => [o.kind, o.segs.slice(2).join("."), o.value]), [["set", "在场追踪.状态", "永久退场"]]);
  p = E.deleteEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), root: "女性角色", key: "占位女甲" });
  await flush();
  btnOf(top().container, "delete-purge").click();
  await flush();
  assert.ok(top().container.textContent.includes("锁与本楼手改一并清除,可撤销"));
  btnOf(top().container, "delete-purge-confirm-ok").click();
  await p;
  const del = fc.of("commitFloorOps")[1].args[0].ops[0];
  assert.deepEqual([del.kind, del.segs, del.flags.confirmedProtected], ["del", ["女性角色", "占位女甲"], true]);
  p = E.deleteEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), root: "地点簿", key: `${P}地点`, module: "地点簿" });
  await flush();
  assert.ok(top().container.textContent.includes("淘汰记录"));
  btnOf(top().container, "delete-confirm").click();
  await p;
  const rowDel = fc.of("commitFloorOps")[2].args[0].ops[0];
  assert.deepEqual([rowDel.kind, rowDel.segs, rowDel.flags.confirmedProtected], ["del", ["地点簿", `${P}地点`], undefined]);
  assert.deepEqual(E.listEditSessions(), []);
});

test("锁对话框:到期轮数 → until_round = 当前轮次 + N;已锁时可解锁与改到期;近期目标没有锁;旧楼不能加锁", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  await E.openLockDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), pathKey: "世界.天气", scope: "field", lock: null, round: 5 });
  setVal(input(top().container, "rounds"), "3");
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[0].args[0].metaOps, [{ kind: "lock", k: "世界.天气", scope: "field", until_round: 8 }]);
  await E.openLockDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), pathKey: "世界", scope: "module", lock: { scope: "module", until_round: 9 }, round: 5 });
  assert.equal(input(top().container, "rounds").value, "4");
  btnOf(top().container, "lock-unlock").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[1].args[0].metaOps, [{ kind: "unlock", k: "世界", scope: "module", until_round: null }]);
  await E.openLockDialog({ api, msgId: 2, mode: "latest", pathKey: "世界.天气", lock: { scope: "field", until_round: 6 }, round: 5 });
  setVal(input(top().container, "rounds"), "");
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[2].args[0].metaOps, [{ kind: "lock_expiry", k: "世界.天气", scope: "field", until_round: null }]);
  assert.equal(await E.openLockDialog({ api, msgId: 2, mode: "latest", pathKey: "近期目标.占位行" }), null);
  assert.equal(await E.openLockDialog({ api, msgId: 0, mode: "old", pathKey: "世界.天气" }), null);
  assert.ok(rec.toast.some(([m]) => m.includes("只能在最新状态楼上加锁")));
});

test("本楼概览手改:commitBrief({msgId, swipeId, text, expect});超过 40 字不提交", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const ex = expectOf(chat, 2);
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: ex, target: target("brief", { root: "概览", pathKey: "概览", value: `${P}概览`, intent: "edit" }) });
  setVal(input(top().container, "brief"), "字".repeat(41));
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.equal(fc.of("commitBrief").length, 0);
  setVal(input(top().container, "brief"), `${P}新概览`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitBrief")[0].args[0], { msgId: 2, swipeId: 0, text: `${P}新概览`, expect: ex });
});

// ================================================================== 撤销与重做

function oplogChat(oplog) {
  return smallChat({ meta2: { oplog } });
}

test("撤销:取最后一条未撤销的日志;冲突时列出冲突路径,'仍然撤销'以同一 oplogId force 重交;成功后提示附'重做'", async () => {
  const chat = oplogChat([
    { id: "op1", t: "x", src: "u", ops: [] },
    { id: "op2", t: "x", src: "u", ops: [] },
    { id: "op3", t: "x", src: "u", ops: [], undo_of: "op0" },
  ]);
  const fc = fakeCommit();
  fc.push("undoOplog", { ok: false, code: "conflict", reason: "撤销冲突", conflicts: [{ k: "世界.天气", expected: `${P}写入值`, actual: `${P}现值` }] });
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  const p = E.undoLast(2, { api });
  await flush();
  const dlg = top();
  assert.ok(dlg.container.textContent.includes(`世界 › 天气:现为 ${P}现值,原写入 ${P}写入值`));
  assert.equal(E.listEditSessions().length, 1, "冲突框开着时登记会话");
  btnOf(dlg.container, "undo-conflict-ok").click();
  await p;
  assert.deepEqual(fc.of("undoOplog").map((c) => c.args[0]), [{ msgId: 2, oplogId: "op2", force: false }, { msgId: 2, oplogId: "op2", force: true }]);
  const notice = top();
  assert.equal(notice.opts.kind, "menu");
  assert.equal(one(notice.container, "data-gp-undo-notice", "undo").textContent.includes("已撤销"), true);
  btnOf(notice.container, "notice-redo").click();
  await flush();
  assert.deepEqual(fc.of("redoLast")[0].args[0], { msgId: 2, force: false });
  assert.deepEqual(E.listEditSessions(), []);
  assert.ok(!rec.toast.some(([, l]) => l === "error"));
});

test("撤销冲突选'取消'不写;值过大的日志提示不可撤销;没有日志时提示", async () => {
  const fc = fakeCommit();
  fc.push("undoOplog", { ok: false, code: "conflict", conflicts: [{ k: "世界.天气", expected: "a", actual: "b" }] });
  const chat = oplogChat([{ id: "op1", ops: [] }]);
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  const p = E.undoLast(2, { api });
  await flush();
  btnOf(top().container, "undo-conflict-cancel").click();
  await p;
  assert.equal(fc.of("undoOplog").length, 1);
  const big = makeApi({ chat: oplogChat([{ id: "op1", big: true, ops: [] }]), commit: fc.commit });
  assert.equal(await E.undoLast(2, { api: big.api }), null);
  assert.ok(big.rec.toast.some(([m]) => m.includes("值过大")));
  const none = makeApi({ chat: smallChat(), commit: fc.commit });
  assert.equal(await E.undoLast(2, { api: none.api }), null);
  assert.ok(none.rec.toast.some(([m]) => m.includes("没有可撤销")));
  assert.equal(fc.of("undoOplog").length, 1);
  void rec;
});

test("重做:commit.redoLast;冲突时'仍然重做' force 重交", async () => {
  const fc = fakeCommit();
  fc.push("redoLast", { ok: false, code: "conflict", conflicts: [{ k: "世界.天气", expected: "a", actual: "b" }] });
  const { api, top } = makeApi({ chat: smallChat(), commit: fc.commit });
  const p = E.redoLast(2, { api });
  await flush();
  btnOf(top().container, "redo-conflict-ok").click();
  await p;
  assert.deepEqual(fc.of("redoLast").map((c) => c.args[0].force), [false, true]);
  assert.equal(top().opts.kind, "menu");
  assert.ok(byAttr(top().container, "data-gp-undo-notice", "redo").length === 1);
});

test("撤销提示开着时焦点在浮层容器上:在容器上连按 Ctrl+Z 继续撤销、Ctrl+Shift+Z 重做", async () => {
  const fc = fakeCommit();
  fc.push("undoOplog", { ok: true, code: "ok" });
  fc.push("undoOplog", { ok: true, code: "ok" });
  fc.push("redoLast", { ok: true, code: "ok" });
  const chat = oplogChat([
    { id: "op1", t: "x", src: "u", ops: [] },
    { id: "op2", t: "x", src: "u", ops: [] },
  ]);
  const { api, top } = makeApi({ chat, commit: fc.commit });
  await E.undoLast(2, { api });
  await flush();
  const key = (shiftKey) => ({ type: "keydown", key: shiftKey ? "Z" : "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey, target: null, preventDefault() {} });
  top().container.dispatchEvent(key(false));
  await flush();
  assert.equal(fc.of("undoOplog").length, 2, "容器上的 Ctrl+Z 再撤销一步");
  top().container.dispatchEvent(key(true));
  await flush();
  assert.equal(fc.of("redoLast").length, 1, "容器上的 Ctrl+Shift+Z 重做");
});

function groupChat() {
  // 2、4、6 是向后传播写过的三楼;grp_floors 另列一个已不在聊天里的楼级 id
  const grp = "g占位组";
  const floors = [UID(2), UID(4), UID(6), "f00000000099"];
  const e = (id, extra = {}) => ({ id, grp, ops: [], ...extra });
  return {
    grp,
    chat: [
      aiFloor({ mes: `${P}零`, sendDate: "SD_0", vars: [{ grudge_data: v7snap(UID(0), BIZ()) }] }),
      userFloor({ mes: `${P}一` }),
      aiFloor({ mes: `${P}二`, sendDate: "SD_2", vars: [{ grudge_data: v7snap(UID(2), BIZ(), { oplog: [e("g2", { grp_floors: floors })] }) }] }),
      userFloor({ mes: `${P}三` }),
      aiFloor({ mes: `${P}四`, sendDate: "SD_4", vars: [{ grudge_data: v7snap(UID(4), BIZ(), { oplog: [e("g4")] }) }] }),
      userFloor({ mes: `${P}五` }),
      aiFloor({ mes: `${P}六`, sendDate: "SD_6", vars: [{ grudge_data: v7snap(UID(6), BIZ(), { oplog: [e("g6", { undone: true })] }) }] }),
    ],
  };
}

test("组撤销:按 grp 扫描整个聊天各楼的 oplog,与发起楼 grp_floors 核对;找不到的楼逐一列出,确认后一起撤销", async () => {
  const { grp, chat } = groupChat();
  const plan = E.planGroupUndo(chat, grp);
  assert.deepEqual(plan.found.map((f) => [f.msgId, f.entryId]), [[2, "g2"], [4, "g4"]]);
  assert.deepEqual(plan.undone.map((u) => u.msgId), [6], "楼还在、组记录已撤销");
  assert.deepEqual(plan.missing, [{ uid: "f00000000099", msgId: null, reason: "楼已不存在" }]);
  const fc = fakeCommit();
  fc.push("undoGroup", { ok: false, code: "conflict", conflicts: [], floors: [{ msgId: null, floorUid: "f00000000099", ok: false, code: "floor_missing" }] });
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const p = E.undoLast(2, { api });
  await flush();
  const dlg = top();
  assert.ok(dlg.container.textContent.includes("f00000000099:楼已不存在"));
  btnOf(dlg.container, "undo-group-missing-ok").click();
  await p;
  assert.deepEqual(fc.of("undoGroup").map((c) => c.args[0]), [{ grp, force: false }, { grp, force: true }]);
  assert.equal(fc.of("undoOplog").length, 0);
});

test("Ctrl+Z / Cmd+Z 撤销,Ctrl+Shift+Z / Ctrl+Y 重做:只在宿主内有焦点且焦点不在输入控件上时生效", () => {
  const mk = (within, active) => ({ matches: (s) => s === ":focus-within" && within, shadowRoot: { activeElement: active } });
  const div = fakeDoc.createElement("div");
  const ta = fakeDoc.createElement("textarea");
  const ev = (key, o = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true }), mk(true, div)), "undo");
  assert.equal(E.undoKeyAction(ev("Z", { metaKey: true }), mk(true, div)), "undo");
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true, shiftKey: true }), mk(true, div)), "redo");
  assert.equal(E.undoKeyAction(ev("y", { ctrlKey: true }), mk(true, div)), "redo");
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true }), mk(false, div)), null, "焦点不在宿主内");
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true }), mk(true, ta)), null, "焦点在输入控件上");
  const ce = fakeDoc.createElement("div");
  ce.setAttribute("contenteditable", "true");
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true }), mk(true, ce)), null);
  assert.equal(E.undoKeyAction(ev("z"), mk(true, div)), null, "没有修饰键");
  assert.equal(E.undoKeyAction(ev("z", { ctrlKey: true, altKey: true }), mk(true, div)), null);
});

// ================================================================== 旧楼:带到现在、向后传播

test("带到现在:先预览(bringToLatest preview)再确认 commitPreviewToken;取消作废令牌;预览里有受保护删除时先确认再带 confirmProtected 重新预览", async () => {
  const fc = fakeCommit();
  fc.push("bringToLatest", { ok: true, code: "ok", token: "tk1", preview: { targetMsgId: 2, changes: [{ k: "世界.天气", kind: "mod", before: "a", after: "b", src: "你" }], dropped: [] } });
  const { api, top } = makeApi({ chat: smallChat(), commit: fc.commit });
  let p = E.bringToLatestDialog({ api, msgId: 0, mode: "old", fromMsgId: 0, pathKeys: ["世界.天气"] });
  await flush();
  assert.deepEqual(fc.of("bringToLatest")[0].args[0], { fromMsgId: 0, pathKeys: ["世界.天气"], preview: true });
  assert.equal(E.listEditSessions()[0].msgId, 2, "预览期间以最新状态楼登记会话");
  btnOf(top().container, "preview-confirm").click();
  await p;
  assert.deepEqual(fc.of("commitPreviewToken")[0].args, ["tk1", {}]);
  fc.push("bringToLatest", { ok: true, code: "ok", token: "tk2", preview: { targetMsgId: 2, changes: [], dropped: [] } });
  p = E.bringToLatestDialog({ api, msgId: 0, fromMsgId: 0, pathKeys: ["世界.天气"] });
  await flush();
  btnOf(top().container, "preview-cancel").click();
  await p;
  assert.deepEqual(fc.of("cancelPreviewToken").at(-1).args, ["tk2"]);
  fc.push(
    "bringToLatest",
    { ok: true, code: "ok", token: "tk3", preview: { targetMsgId: 2, changes: [], dropped: [{ code: "needs_confirm", path: "女性角色.占位女甲.衣柜" }] } },
    { ok: true, code: "ok", token: "tk4", preview: { targetMsgId: 2, changes: [], dropped: [] } },
  );
  p = E.bringToLatestDialog({ api, msgId: 0, fromMsgId: 0, pathKeys: ["女性角色.占位女甲.衣柜"] });
  await flush();
  btnOf(top().container, "bring-needs-confirm-ok").click();
  await flush();
  assert.equal(fc.of("bringToLatest").at(-1).args[0].confirmProtected, true);
  assert.ok(fc.of("cancelPreviewToken").some((c) => c.args[0] === "tk3"));
  top().close("escape");
  await p;
  assert.deepEqual(E.listEditSessions(), []);
});

test("带到现在:受保护删除的确认框登记在会话上,会话收尾(切聊天、宿主重建)时一并关闭、不再重新预览", async () => {
  const fc = fakeCommit();
  fc.push("bringToLatest", { ok: true, code: "ok", token: "tk5", preview: { targetMsgId: 2, changes: [], dropped: [{ code: "needs_confirm", path: "女性角色.占位女甲.衣柜" }] } });
  const { api } = makeApi({ chat: smallChat(), commit: fc.commit });
  const p = E.bringToLatestDialog({ api, msgId: 0, fromMsgId: 0, pathKeys: ["女性角色.占位女甲.衣柜"] });
  await flush();
  assert.equal(E.listEditSessions().length, 1, "确认框打开期间已有会话(倒计时随之暂停)");
  E.closeAllEditors("chat_changed");
  await p;
  assert.equal(fc.of("bringToLatest").length, 1, "没有带 confirmProtected 重新预览");
  assert.ok(fc.of("cancelPreviewToken").some((c) => c.args[0] === "tk5"));
  assert.deepEqual(E.listEditSessions(), []);
});

function propagateChat({ n = 9 } = {}) {
  // 0 AI · 1 用户 · 2 AI(发起楼,旧值)· 3 用户 · 4 AI(没有快照,继承楼)· 5 用户 · 6 AI(旧值)· 7 用户 · 8 AI(已被改写)
  const chat = [];
  for (let i = 0; i < n; i++) {
    if (i % 2 === 1) {
      chat.push(userFloor({ mes: `${P}输入${i}` }));
      continue;
    }
    const place = i === 8 ? `${P}改写过` : `${P}地点甲`;
    chat.push(aiFloor({ mes: `${P}正文${i}`, sendDate: `SD_${i}`, vars: [i === 4 ? {} : { grudge_data: v7snap(UID(i), BIZ(place)) }] }));
  }
  return chat;
}

test("向后传播的范围说明:列出的楼、其间跳过的继承楼、停在哪一楼", () => {
  const chat = propagateChat();
  const info = E.describePropagation(chat, 2, [2, 6]);
  assert.deepEqual(info, { floors: [2, 6], skipped: [4], stoppedAt: 8 });
  assert.deepEqual(E.describePropagation(chat, 2, []).floors, []);
});

test("向后传播:先填新值再预览(propagateForward preview),范围里标出跳过的继承楼与停止楼;确认后只提交一次令牌;关闭即作废令牌", async () => {
  const chat = propagateChat();
  const fc = fakeCommit();
  fc.push("propagateForward", { ok: true, code: "ok", token: "tkP", floors: [2, 6], capped: false, preview: { floors: [2, 6] } });
  fc.push("commitPreviewToken", { ok: true, code: "ok", floors: [{ msgId: 2, ok: true, code: "ok" }, { msgId: 6, ok: true, code: "ok" }] });
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  const t = fieldTarget("世界", null, "当前地点", `${P}地点甲`);
  await E.propagateDialog({ api, msgId: 2, mode: "old", expect: expectOf(chat, 2, "old"), fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, target: t });
  const dlg = top();
  setVal(input(dlg.container, "text"), `${P}地点乙`);
  btnOf(dlg.container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("propagateForward")[0].args[0], { fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, newValue: `${P}地点乙`, preview: true, confirmProtected: false });
  const range = one(dlg.container, "data-gp-propagate-range", "1");
  assert.ok(range.textContent.includes("#2、#6(共 2 楼)"));
  assert.equal(one(range, "data-gp-skipped", "4").textContent, "跳过继承楼 #4");
  assert.equal(one(range, "data-gp-stopped", "8").textContent.includes("#8"), true);
  btnOf(dlg.container, "propagate-confirm").click();
  await flush();
  assert.deepEqual(fc.of("commitPreviewToken").map((c) => c.args), [["tkP", {}]]);
  assert.equal(dlg.closed, true);
  assert.ok(rec.toast.some(([m]) => m.includes("写入 2 楼")));
  // 上限:显示已达 50 楼;关闭编辑框作废令牌
  fc.push("propagateForward", { ok: true, code: "ok", token: "tkQ", floors: [2, 6], capped: true });
  await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, target: t });
  setVal(input(top().container, "text"), `${P}地点丙`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.ok(one(top().container, "data-gp-capped", "1").textContent.includes("50 楼"));
  top().close("escape");
  assert.deepEqual(fc.of("cancelPreviewToken").at(-1).args, ["tkQ"]);
});

test("向后传播:整个条目(角色卡片、簿册行)先选字段,再按该字段传播;在场追踪按状态子字段传播;系统字段不列出", async () => {
  const chat = propagateChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const entry = BIZ().女性角色.占位女甲;
  const p = E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: "女性角色.占位女甲", target: target("entity", { root: "女性角色", entity: "占位女甲", value: entry }) });
  await flush();
  const menu = top();
  assert.equal(menu.opts.kind, "menu");
  const fields = byAttr(menu.container, "data-gp-entry", "propagate-field").map((b) => b.getAttribute("data-gp-field"));
  assert.ok(fields.includes("基本设定") && fields.includes("在场追踪") && fields.includes("债务"), fields.join(","));
  assert.ok(!fields.includes("服饰tag"), "系统字段不列出");
  assert.ok(!fields.includes("别称"), "别称 是系统字段,不列出");
  one(menu.container, "data-gp-field", "在场追踪").click();
  const s = await p;
  assert.ok(s && s.id, "返回所选字段的传播编辑框会话");
  setVal(input(top().container, "enum"), "离场");
  btnOf(top().container, "edit-save").click();
  await flush();
  const a = fc.of("propagateForward")[0].args[0];
  assert.deepEqual([a.pathKey, a.oldValue, a.newValue], ["女性角色.占位女甲.在场追踪.状态", "在场", "离场"]);
  top().close("cancel");
  // 簿册行
  const row = { 类型: "居所", 描述: `${P}描述`, 重要度: "普通" };
  const p2 = E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: `地点簿.${P}地点`, target: target("row", { root: "地点簿", entity: `${P}地点`, value: row }) });
  await flush();
  assert.deepEqual(byAttr(top().container, "data-gp-entry", "propagate-field").map((b) => b.getAttribute("data-gp-field")), ["所属", "类型", "描述", "重要度"]);
  one(top().container, "data-gp-field", "描述").click();
  await p2;
  setVal(input(top().container, "text"), `${P}新描述`);
  btnOf(top().container, "edit-save").click();
  await flush();
  const b = fc.of("propagateForward")[1].args[0];
  assert.deepEqual([b.pathKey, b.oldValue, b.newValue], [`地点簿.${P}地点.描述`, `${P}描述`, `${P}新描述`]);
  // 值没改不预览
  top().close("cancel");
  await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, target: fieldTarget("世界", null, "当前地点", `${P}地点甲`) });
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.equal(fc.of("propagateForward").length, 2);
  assert.ok(one(top().container, "data-gp-edit-errors", "1").textContent.includes("没有改动"));
  top().close("cancel");
});

test("向后传播:整列(环境设定)逐项改删增 → 按整列传播(旧列表 → 新列表);只改一项或只删一项 → 按这一项传播;整列删除受保护要确认", async () => {
  const chat = propagateChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const list = [`${P}环一`, `${P}环二`, `${P}环三`];
  const refs = itemRefs(list);
  const open = async () => {
    await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: "世界.环境设定", oldValue: list, target: fieldTarget("世界", null, "环境设定", list) });
    return top();
  };
  const save = async (dlg) => {
    btnOf(dlg.container, "edit-save").click();
    await flush();
    return fc.of("propagateForward").at(-1).args[0];
  };
  fc.push("propagateForward", { ok: true, code: "ok", token: "tkL", floors: [2, 6], capped: false });
  // 改一项、删一项、新增一项:整列
  let dlg = await open();
  setVal(input(dlg.container, `item:${refs[0].ref}`), `${P}环一改`);
  input(dlg.container, `del:${refs[1].ref}`).checked = true;
  setVal(input(dlg.container, "new:0"), `${P}环四`);
  let a = await save(dlg);
  assert.deepEqual([a.pathKey, a.oldValue, a.newValue], ["世界.环境设定", list, [`${P}环一改`, `${P}环三`, `${P}环四`]]);
  const range = one(dlg.container, "data-gp-propagate-range", "1");
  assert.equal(one(range, "data-gp-scope", "list").textContent.includes("按整列"), true);
  // 预览之后又改了内容:旧令牌作废,要重新预览
  setVal(input(dlg.container, "new:0"), `${P}环五`);
  assert.deepEqual(fc.of("cancelPreviewToken").at(-1).args, ["tkL"]);
  assert.equal(byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length, 0);
  assert.equal(byAttr(dlg.container, "data-gp-stale", "1").length, 1);
  dlg.close("cancel");
  // 只改一项:按这一项
  dlg = await open();
  setVal(input(dlg.container, `item:${refs[1].ref}`), `${P}环二改`);
  a = await save(dlg);
  assert.deepEqual([a.pathKey, a.oldValue, a.newValue], [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: refs[1].ref }), `${P}环二`, `${P}环二改`]);
  assert.equal(byAttr(dlg.container, "data-gp-scope", "item").length, 1);
  dlg.close("cancel");
  // 只删一项:按这一项删除(新值 null,不要二次确认)
  dlg = await open();
  input(dlg.container, `del:${refs[2].ref}`).checked = true;
  a = await save(dlg);
  assert.deepEqual([a.pathKey, a.newValue, a.confirmProtected], [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: refs[2].ref }), null, false]);
  dlg.close("cancel");
  // 整列删除:受保护,确认后带 confirmProtected
  dlg = await open();
  input(dlg.container, "deleteAll").checked = true;
  btnOf(dlg.container, "edit-save").click();
  await flush();
  btnOf(top().container, "propagate-protected-ok").click();
  await flush();
  a = fc.of("propagateForward").at(-1).args[0];
  assert.deepEqual([a.pathKey, a.oldValue, a.newValue, a.confirmProtected], ["世界.环境设定", list, null, true]);
  dlg.close("cancel");
});

test("向后传播:列表项的值编辑器可勾'删除这一项'(新值 null);没改不预览;系统字段(别称)的项不能传播", async () => {
  const chat = propagateChat();
  const fc = fakeCommit();
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  // 别称 是系统字段:不开编辑框,提示不能向后传播
  const aliasList = [`${P}别称`];
  const aliasRef = itemRefs(aliasList)[0].ref;
  const aliasItem = { atSeg: 2, kind: "t", id: aliasRef, token: aliasRef, index: 0 };
  const aliasKey = encodePathKey(["女性角色", "占位女甲", "别称"], aliasItem);
  const aliasT = target("item", { root: "女性角色", entity: "占位女甲", field: "别称", item: aliasItem, meta: getFieldMeta("女性角色", null, "别称"), value: aliasList[0], pathKey: aliasKey });
  assert.equal(await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: aliasKey, oldValue: aliasList[0], target: aliasT }), null);
  assert.equal(top(), null);
  assert.ok(rec.toast.at(-1)[0].includes("系统字段"), rec.toast.at(-1)[0]);
  const list = [`${P}环一`];
  const ref = itemRefs(list)[0].ref;
  const item = { atSeg: 1, kind: "t", id: ref, token: ref, index: 0 };
  const key = encodePathKey(["世界", "环境设定"], item);
  const t = target("item", { root: "世界", field: "环境设定", item, meta: getFieldMeta("世界", null, "环境设定"), value: list[0], pathKey: key });
  await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: key, oldValue: list[0], target: t });
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.equal(fc.of("propagateForward").length, 0);
  input(top().container, "del").checked = true;
  btnOf(top().container, "edit-save").click();
  await flush();
  const a = fc.of("propagateForward")[0].args[0];
  assert.deepEqual([a.pathKey, a.oldValue, a.newValue], [key, list[0], null]);
  top().close("cancel");
});

// ================================================================== 带入手改、恢复淘汰行

test("carryBanner 与 restoreEvictedAction 是动作函数:各调一次 commit 并返回 CommitResult;带入的来源说明只按 commit 的 warnings", async () => {
  const chat = [aiFloor({ swipes: [`${P}原回复`, `${P}新回复`], swipeId: 1, vars: [{}, { grudge_data: v7snap(UID(0), BIZ()) }] })];
  const origin = { kind: "swipe", from_raw_hash: rawHashOf(`${P}原回复`), overlay_count: 1 };
  const fc = fakeCommit();
  const { api, rec } = makeApi({ chat, commit: fc.commit });
  const ex = expectOf(chat, 0);
  const r1 = await E.carryBanner({ api, msgId: 0, expect: ex, action: "carry", origin });
  assert.equal(r1.ok, true);
  assert.deepEqual(fc.of("carrySwipeEdits")[0].args[0], { msgId: 0, expect: ex });
  assert.deepEqual(rec.toast.at(-1), ["已带入手改", "success"]);
  fc.push("carrySwipeEdits", { ok: true, code: "ok", warnings: ["原回复已不在,按保存的手改带入"] });
  await E.carryBanner({ api, msgId: 0, expect: ex, action: "carry", origin });
  assert.ok(rec.toast.some(([m]) => m.includes("原回复已不在")));
  await E.carryBanner({ api, msgId: 0, expect: ex, action: "dismiss" });
  assert.deepEqual(fc.of("dismissCarry")[0].args[0], { msgId: 0, expect: ex });
  const r2 = await E.restoreEvictedAction({ api, msgId: 0, expect: ex, module: "地点簿", key: `${P}地点`, entry: { key: `${P}地点` } });
  assert.equal(r2.ok, true);
  assert.deepEqual(fc.of("restoreEvicted")[0].args[0], { msgId: 0, module: "地点簿", key: `${P}地点`, expect: ex });
  assert.equal(E.openRowMenu({ items: [] }), false, "行菜单交还给页面");
});

// ================================================================== 接真实 commit(假酒馆环境)

const RS = { active: [], busy: null };
function realCommit() {
  const floorIo = createFloorIo({
    getContext: () => env.ctx,
    isChatSaving: env.isChatSaving,
    reportIncident: () => {},
    reportIncidentMerged: () => true,
    syncWorldBook: () => {},
    emitEvent: () => {},
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    getPanelMode: () => "both",
    isBeautifyEnabled: () => false,
    classifySlot: lineage.classifySlot,
    readSeed: lineage.readSeed,
    isBriefValid: brief.isBriefValid,
    savePollMs: 5,
  });
  return createV7Commit({
    getContext: () => env.ctx,
    getContextData: () => ({ userName: "USER_A", charName: "CHAR_A" }),
    getStatusSettings: () => ({ status_enabled: true }),
    resolveStatusPipeline: () => "v7",
    getActiveModules: () => RS.active,
    isBriefActive: () => false,
    getCardModuleConfig: () => null,
    getGlobalV7Config: () => null,
    getPanelMode: () => "both",
    isMasterEnabled: () => true,
    isStEditing: () => false,
    statusBodyFor: () => (t) => normalizeFloorBody(t),
    reportIncident: () => {},
    reportIncidentMerged: () => true,
    floorIo,
    genLifecycle: gen,
    countdown: cd,
    getBusyInfo: () => RS.busy,
  });
}
function realApi(commit) {
  const m = makeApi({ chat: env.chat, commit, chatId: "CHAT_A" });
  Object.defineProperty(m.api, "chat", { get: () => env.chat });
  Object.defineProperty(m.api, "chatId", { get: () => env.ctx.chatId });
  return m;
}
function resetReal(messages) {
  env.resetChat(messages);
  env.ctx.chatId = "CHAT_A";
  RS.busy = { locked: false, running: null, queued: [], armed: { active: false }, recallBusy: false, gcPending: { active: false }, lockHolder: null, editing: [] };
  lineage.clearLineageCache();
  PD.invalidatePanelDataCache();
}
const realData = (i) => env.chat[i].variables[env.chat[i].swipe_id ?? 0]?.grudge_data;
const realExpect = (i, mode = "latest") => ({ chatId: "CHAT_A", msgRef: new WeakRef(env.chat[i]), swipeId: env.chat[i].swipe_id ?? 0, rawHash: rawHashOf(env.chat[i].mes), slotRef: realData(i), mode });

test("真实 commit:编辑写入最新状态楼并记进覆盖层(来源 你);打开后快照被别的写入换掉 → data_changed,编辑框与草稿保留", async () => {
  resetReal(smallChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: realExpect(2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(top().container, "text"), `${P}晴`);
  btnOf(top().container, "edit-save").click();
  await env.hold(env.waitFor(() => E.listEditSessions().length === 0));
  assert.equal(realData(2).世界.天气, `${P}晴`);
  assert.equal(realData(2).$meta.overlay["世界.天气"].src, "你");
  // 再开一次;打开后另一次写入把该格快照换成新对象
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: realExpect(2), target: fieldTarget("世界", null, "天气", `${P}晴`) });
  const pop = top();
  setVal(input(pop.container, "text"), `${P}雨`);
  env.chat[2].variables[0].grudge_data = structuredClone(realData(2));
  btnOf(pop.container, "edit-save").click();
  await env.hold(env.waitFor(() => one(pop.container, "data-gp-edit-errors", "1").textContent !== ""));
  assert.ok(one(pop.container, "data-gp-edit-errors", "1").textContent.includes("数据已被其他写入改变"));
  assert.equal(pop.closed, false);
  assert.equal(input(pop.container, "text").value, `${P}雨`);
  assert.equal(realData(2).世界.天气, `${P}晴`, "没有写入");
  pop.close("cancel");
});

test("真实 commit:抽取进行中(串行锁被占)拒写 blocked_extracting;新的状态楼出现后 mode latest 的提交返回 not_latest", async () => {
  resetReal(smallChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: realExpect(2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  const pop = top();
  setVal(input(pop.container, "text"), `${P}雪`);
  RS.busy.locked = true;
  btnOf(pop.container, "edit-save").click();
  await env.hold(env.waitFor(() => one(pop.container, "data-gp-edit-errors", "1").textContent !== ""));
  assert.ok(one(pop.container, "data-gp-edit-errors", "1").textContent.includes("正在同步状态"));
  RS.busy.locked = false;
  env.chat.push(userFloor({ mes: `${P}新输入` }), aiFloor({ mes: `${P}新正文`, sendDate: "SD_4", vars: [{ grudge_data: v7snap(UID(4), BIZ(), { round: 3 }) }] }));
  lineage.clearLineageCache();
  btnOf(pop.container, "edit-save").click();
  await env.hold(env.waitFor(() => one(pop.container, "data-gp-edit-errors", "1").textContent.includes("最新状态楼")));
  assert.ok(one(pop.container, "data-gp-edit-errors", "1").textContent.includes("带到现在"));
  assert.equal(realData(2).世界.天气, `${P}天气`);
  pop.close("cancel");
});

test("真实 commit:向后传播只处理自有快照楼、跳过继承楼、遇到改写就停,整批只保存一次;组撤销一次撤回", async () => {
  resetReal(propagateChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  const t = fieldTarget("世界", null, "当前地点", `${P}地点甲`);
  await E.propagateDialog({ api, msgId: 2, fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, target: t, expect: realExpect(2, "old") });
  const dlg = top();
  setVal(input(dlg.container, "text"), `${P}地点乙`);
  btnOf(dlg.container, "edit-save").click();
  await env.hold(env.waitFor(() => byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length === 1));
  const range = one(dlg.container, "data-gp-propagate-range", "1").textContent;
  assert.ok(range.includes("#2、#6(共 2 楼)") && range.includes("跳过继承楼 #4") && range.includes("#8"), range);
  const savesBefore = env.saves.length;
  btnOf(dlg.container, "propagate-confirm").click();
  await env.hold(env.waitFor(() => dlg.closed));
  assert.equal(realData(2).世界.当前地点, `${P}地点乙`);
  assert.equal(realData(6).世界.当前地点, `${P}地点乙`);
  assert.equal(realData(8).世界.当前地点, `${P}改写过`, "停止楼不改");
  assert.equal(env.chat[4].variables[0].grudge_data, undefined, "继承楼不生成快照");
  assert.equal(env.saves.length - savesBefore, 1, "批量只保存一次");
  const grp = realData(2).$meta.oplog.at(-1).grp;
  assert.ok(grp);
  assert.deepEqual(realData(2).$meta.oplog.at(-1).grp_floors, [UID(2), UID(6)]);
  // 在发起楼按 Ctrl+Z:整组一起撤销
  const p = E.undoLast(2, { api });
  await env.hold(p);
  assert.equal(realData(2).世界.当前地点, `${P}地点甲`);
  assert.equal(realData(6).世界.当前地点, `${P}地点甲`);
  assert.deepEqual(E.listEditSessions(), []);
});

// ================================================================== 核验修复(第 1 轮)补充:假 commit

test("写入进行中关掉编辑框(Esc):写成了草稿作废、重开不提示恢复;没写成才存草稿", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const t = fieldTarget("世界", null, "天气", `${P}天气`);
  // 写成了
  let release;
  let gate = new Promise((r) => (release = r));
  fc.push("commitFloorOps", async () => {
    await gate;
    return fc.ok();
  });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: t });
  let pop = top();
  setVal(input(pop.container, "text"), `${P}雨`);
  btnOf(pop.container, "edit-save").click();
  await flush();
  pop.close("escape");
  assert.equal(store.size, 0, "写入结果出来之前不存草稿");
  release();
  await flush();
  assert.equal(store.size, 0, "写成了:草稿作废");
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: t });
  assert.equal(byAttr(top().container, "data-gp-entry", "draft-banner").length, 0, "重开不提示恢复");
  top().close("cancel");
  // 没写成(被闸门拒)
  gate = new Promise((r) => (release = r));
  fc.push("commitFloorOps", async () => {
    await gate;
    return { ok: false, code: "blocked_extracting", reason: "正在同步状态" };
  });
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: t });
  pop = top();
  setVal(input(pop.container, "text"), `${P}雪`);
  btnOf(pop.container, "edit-save").click();
  await flush();
  pop.close("outside");
  release();
  await flush();
  assert.equal(store.size, 1, "没写成:存草稿");
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: t });
  btnOf(top().container, "draft-restore").click();
  assert.equal(input(top().container, "text").value, `${P}雪`);
  top().close("cancel");
});

test("会话里弹出的确认框登记在会话上:closeAllEditors 时一并关闭、按取消兑现,不写入(彻底删除的二次确认、撤销冲突框)", async () => {
  const chat = oplogChat([{ id: "op1", ops: [] }]);
  const fc = fakeCommit();
  const { api, top, open } = makeApi({ chat, commit: fc.commit });
  startCd(chat);
  const p = E.deleteEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), root: "女性角色", key: "占位女甲" });
  await flush();
  btnOf(top().container, "delete-purge").click();
  await flush();
  const confirm = top();
  assert.ok(confirm.container.textContent.includes("一并清除"));
  E.closeAllEditors("chat_changed");
  assert.equal(confirm.closed, true, "确认框随会话收尾关闭");
  assert.equal(await p, null);
  assert.equal(fc.of("commitFloorOps").length, 0);
  assert.equal(cd.getCountdownState().paused, false);
  // 撤销冲突框
  fc.push("undoOplog", { ok: false, code: "conflict", conflicts: [{ k: "世界.天气", expected: "a", actual: "b" }] });
  const u = E.undoLast(2, { api });
  await flush();
  const dlg = top();
  assert.equal(byAttr(dlg.container, "data-gp-confirm", "undo-conflict").length, 1);
  E.closeAllEditors("rebuild");
  assert.equal(dlg.closed, true);
  const res = await u;
  assert.equal(res.code, "conflict");
  assert.equal(fc.of("undoOplog").length, 1, "没有以 force 重交");
  assert.equal(open().length, 0);
  assert.deepEqual(E.listEditSessions(), []);
});

test("correctOldFloorDialog 的条目菜单:返回选中动作的结果(编辑框会话);选'改名'返回改名框会话", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit });
  const entry = BIZ().女性角色.占位女甲;
  const p = E.correctOldFloorDialog({ api, msgId: 0, mode: "old", expect: expectOf(chat, 0, "old"), target: target("entity", { root: "女性角色", entity: "占位女甲", value: entry, pathKey: "女性角色.占位女甲" }) });
  await flush();
  assert.deepEqual(byAttr(top().container, "data-gp-menu", "correct").length, 1);
  btnOf(top().container, "correct-edit").click();
  const s = await p;
  assert.ok(s && typeof s.id === "string", `返回值:${s}`);
  assert.equal(s.mode, "old");
  assert.equal(E.listEditSessions()[0].sessionId, s.id);
  top().close("cancel");
  const p2 = E.correctOldFloorDialog({ api, msgId: 0, mode: "old", expect: expectOf(chat, 0, "old"), target: target("row", { root: "地点簿", entity: `${P}地点`, value: { 类型: "居所" } }) });
  await flush();
  btnOf(top().container, "correct-rename").click();
  const s2 = await p2;
  assert.equal(s2?.kind, "rename");
  top().close("cancel");
  // 菜单点外部关闭:按"没选"返回 null
  const p3 = E.correctOldFloorDialog({ api, msgId: 0, mode: "old", target: target("entity", { root: "女性角色", entity: "占位女甲", value: entry }) });
  await flush();
  top().close("outside");
  assert.equal(await p3, null);
});

test("写入成功但一部分改动被引擎丢下:提示为 warning,列出没有生效的路径与原因;超长截断另列;策略类与模型来源的不算", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  fc.push(
    "commitFloorOps",
    fc.ok({
      dropped: [
        { code: "item_gone", path: "女性角色.占位女甲.别称#t:占位引用", source: "你", policy: false, counted: true },
        { code: "too_long", path: "世界.天气", source: "你", policy: false, counted: true },
        { code: "locked", path: "世界.当前地点", source: "模型", policy: false, counted: true },
        { code: "无本轮输入", path: "近期目标.占位", source: "你", policy: true, counted: false },
      ],
    }),
  );
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), target: fieldTarget("世界", null, "天气", `${P}天气`) });
  setVal(input(top().container, "text"), `${P}新天气`);
  btnOf(top().container, "edit-save").click();
  await flush();
  const [text, level] = rec.toast.at(-1);
  assert.equal(level, "warning");
  assert.ok(text.includes("没有生效") && text.includes("女性角色 › 占位女甲 › 别称 › 某项:编号对应项已变"), text);
  assert.ok(text.includes("世界 › 天气:超长已截断"), text);
  assert.ok(!text.includes("当前地点") && !text.includes("近期目标"), text);
  assert.deepEqual(E.listEditSessions(), [], "其余改动已写入,编辑框收尾");
  assert.deepEqual(E.lostUserDrops({ dropped: [{ code: "needs_confirm", source: "你" }] }), [], "受保护删除另有确认流程");
});

test("撤销提示的按钮按消息对象重新定位:提示停留期间删了前面的楼,重做落到原来那条消息;那条消息被删就放弃", async () => {
  const chat = oplogChat([{ id: "op1", ops: [] }]);
  const fc = fakeCommit();
  const { api, top, rec } = makeApi({ chat, commit: fc.commit });
  await E.undoLast(2, { api });
  const notice = top();
  assert.equal(notice.opts.kind, "menu");
  chat.splice(0, 1); // 删掉第 0 楼:原来的 #2 现在是 #1
  lineage.clearLineageCache();
  btnOf(notice.container, "notice-redo").click();
  await flush();
  assert.equal(fc.of("redoLast")[0].args[0].msgId, 1);
  const notice2 = top();
  const msg = chat[1];
  chat.splice(1, 1); // 那条消息被删
  lineage.clearLineageCache();
  btnOf(notice2.container, "notice-undo").click();
  await flush();
  assert.equal(fc.of("undoOplog").length, 1, "没有对别的楼撤销");
  assert.ok(rec.toast.some(([m]) => m.includes("已被删除或改绑")));
  void msg;
});

test("手改后自动锁定:新建角色、新建行时表单缺省的在场、存续、普通不锁,用户填的照锁", async () => {
  const chat = smallChat();
  const fc = fakeCommit();
  const { api, top } = makeApi({ chat, commit: fc.commit, settings: { auto_lock_on_edit: true } });
  await E.newEntityDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), groups: ["女性角色", "男性角色"], defaultGroup: "女性角色" });
  setVal(input(top().container, "name"), `${P}新角色`);
  setVal(input(top().container, "base"), `${P}设定`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[0].args[0].metaOps.map((m) => m.k), [`女性角色.${P}新角色.基本设定`]);
  await E.newRowDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), module: "势力簿" });
  setVal(input(top().container, "key"), `${P}新势力`);
  setVal(input(top().container, "描述"), `${P}描述`);
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[1].args[0].metaOps.map((m) => m.k), [`势力簿.${P}新势力.描述`]);
  await E.newRowDialog({ api, msgId: 2, mode: "latest", expect: expectOf(chat, 2), module: "地点簿" });
  setVal(input(top().container, "key"), `${P}新地点`);
  setVal(input(top().container, "类型"), "自然");
  btnOf(top().container, "edit-save").click();
  await flush();
  assert.deepEqual(fc.of("commitFloorOps")[2].args[0].metaOps.map((m) => m.k), [`地点簿.${P}新地点.类型`]);
});

test("planGroupRedo:按 grp 找各楼撤销了该组原始记录、自身未撤销的撤销记录;楼不在、没有可重做记录、组改动仍在的分开列", () => {
  const grp = "g占位组";
  const floors = [UID(2), UID(4), UID(6), UID(8), "f00000000099"];
  const chat = [
    aiFloor({ mes: `${P}零`, sendDate: "SD_0", vars: [{ grudge_data: v7snap(UID(0), BIZ()) }] }),
    userFloor({ mes: `${P}一` }),
    aiFloor({ mes: `${P}二`, sendDate: "SD_2", vars: [{ grudge_data: v7snap(UID(2), BIZ(), { oplog: [{ id: "g2", grp, grp_floors: floors, undone: true, ops: [] }, { id: "u2", grp, undo_of: "g2", ops: [] }, { id: "x2", ops: [] }] }) }] }),
    userFloor({ mes: `${P}三` }),
    aiFloor({ mes: `${P}四`, sendDate: "SD_4", vars: [{ grudge_data: v7snap(UID(4), BIZ(), { oplog: [{ id: "g4", grp, undone: true, ops: [] }, { id: "u4", grp, undo_of: "g4", ops: [] }] }) }] }),
    userFloor({ mes: `${P}五` }),
    aiFloor({ mes: `${P}六`, sendDate: "SD_6", vars: [{ grudge_data: v7snap(UID(6), BIZ(), { oplog: [{ id: "g6", grp, ops: [] }] }) }] }),
    userFloor({ mes: `${P}七` }),
    aiFloor({ mes: `${P}八`, sendDate: "SD_8", vars: [{ grudge_data: v7snap(UID(8), BIZ(), { oplog: [] }) }] }),
  ];
  const plan = E.planGroupRedo(chat, grp);
  assert.deepEqual(plan.found.map((f) => [f.msgId, f.entryId]), [[2, "u2"], [4, "u4"]]);
  assert.ok(plan.found.every((f) => f.msgRef && f.msgRef.deref() === chat[f.msgId]));
  assert.deepEqual(plan.active, [{ uid: UID(6), msgId: 6 }], "组改动仍在,不必重做");
  assert.deepEqual(plan.missing, [
    { uid: UID(8), msgId: 8, reason: "该楼已没有可重做的组记录" },
    { uid: "f00000000099", msgId: null, reason: "楼已不存在" },
  ]);
  // 最后一条未撤销的撤销记录在 #2 是 x2 之前的 u2;单楼重做的口径与 commit.pickRedoEntry 一致
  assert.equal(E.pickRedoEntry(chat[2].variables[0].grudge_data.$meta.oplog).id, "u2");
});

// ================================================================== 核验修复(第 1 轮)补充:接真实 commit

test("真实 commit:向后传播 → 组撤销 → 提示里的'重做'整组重做,各楼一致;再 Ctrl+Z 又整组撤销", async () => {
  resetReal(propagateChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  const w = await env.hold(commit.propagateForward({ fromMsgId: 2, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, newValue: `${P}地点乙`, preview: false }));
  assert.equal(w.ok, true);
  const vals = () => [2, 6].map((i) => realData(i).世界.当前地点);
  assert.deepEqual(vals(), [`${P}地点乙`, `${P}地点乙`]);
  const u = await env.hold(E.undoLast(2, { api }));
  assert.equal(u?.ok, true);
  assert.deepEqual(vals(), [`${P}地点甲`, `${P}地点甲`]);
  const notice = top();
  assert.ok(notice.container.textContent.includes("整组 2 楼"), notice.container.textContent);
  const savesBefore = env.saves.length;
  btnOf(notice.container, "notice-redo").click();
  await env.hold(env.waitFor(() => realData(6).世界.当前地点 === `${P}地点乙` && realData(2).世界.当前地点 === `${P}地点乙`));
  assert.deepEqual(vals(), [`${P}地点乙`, `${P}地点乙`], "同一次传播在各楼一起重做");
  await env.hold(env.waitFor(() => top() !== notice && top()?.opts.kind === "menu"));
  assert.ok(top().container.textContent.includes("已重做 #2 的改动(整组 2 楼)"), top().container.textContent);
  assert.ok(env.saves.length - savesBefore >= 1);
  assert.equal(realData(8).世界.当前地点, `${P}改写过`, "停止楼不动");
  // 重做之后再撤销:又是整组
  const u2 = await env.hold(E.undoLast(2, { api }));
  assert.equal(u2?.ok, true);
  assert.deepEqual(vals(), [`${P}地点甲`, `${P}地点甲`]);
  // 键盘重做(onHostKeydown 的 redo)同样整组
  const r2 = await env.hold(E.redoLast(2, { api }));
  assert.equal(r2?.ok, true);
  assert.deepEqual(vals(), [`${P}地点乙`, `${P}地点乙`]);
  assert.deepEqual(E.listEditSessions(), []);
});

function listChat() {
  // 0 AI · 1 U · 2 AI · 3 U · 4 AI(继承楼)· 5 U · 6 AI · 7 U · 8 AI(环境设定与别称都多一项)
  const biz = (extra) => ({
    世界: { 时间: "0001/01/01 00:00", 当前地点: `${P}地点甲`, 环境设定: [`${P}环一`, `${P}环二`, ...(extra ? [`${P}环三`] : [])] },
    女性角色: {
      占位女甲: {
        基本设定: `${P}设定`,
        在场追踪: { 状态: "在场" },
        别称: [`${P}别甲`, `${P}别乙`, ...(extra ? [`${P}别丙`] : [])],
        债务: [{ 内容: `${P}欠钱`, 方向: "占位女甲_to_user", 性质: "金钱", 发生时间: "0001/01/01 00:00" }],
      },
    },
  });
  const chat = [];
  for (let i = 0; i < 9; i++) {
    if (i % 2 === 1) chat.push(userFloor({ mes: `${P}输入${i}` }));
    else chat.push(aiFloor({ mes: `${P}正文${i}`, sendDate: `SD_${i}`, vars: [i === 4 ? {} : { grudge_data: v7snap(UID(i), biz(i === 8), { round: i + 1 }) }] }));
  }
  return chat;
}

test("真实 commit:旧楼整列(环境设定)新增一项 → 按整列传播,各楼列表同步、继承楼跳过、整列不同的楼停止、只保存一次", async () => {
  resetReal(listChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  const list = realData(0).世界.环境设定;
  await E.propagateDialog({ api, msgId: 0, fromMsgId: 0, pathKey: "世界.环境设定", oldValue: list, target: fieldTarget("世界", null, "环境设定", list), expect: realExpect(0, "old") });
  const dlg = top();
  setVal(input(dlg.container, "new:0"), `${P}环四`);
  btnOf(dlg.container, "edit-save").click();
  await env.hold(env.waitFor(() => byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length === 1));
  const range = one(dlg.container, "data-gp-propagate-range", "1").textContent;
  assert.ok(range.includes("按整列") && range.includes("#0、#2、#6(共 3 楼)") && range.includes("跳过继承楼 #4") && range.includes("#8"), range);
  const savesBefore = env.saves.length;
  btnOf(dlg.container, "propagate-confirm").click();
  await env.hold(env.waitFor(() => dlg.closed));
  for (const i of [0, 2, 6]) assert.deepEqual(realData(i).世界.环境设定, [`${P}环一`, `${P}环二`, `${P}环四`], `#${i}`);
  assert.deepEqual(realData(8).世界.环境设定, [`${P}环一`, `${P}环二`, `${P}环三`], "整列不同,停止");
  assert.equal(env.chat[4].variables[0].grudge_data, undefined);
  assert.equal(env.saves.length - savesBefore, 1, "批量只保存一次");
  // 组撤销整列传播
  const u = await env.hold(E.undoLast(0, { api }));
  assert.equal(u?.ok, true);
  for (const i of [0, 2, 6]) assert.deepEqual(realData(i).世界.环境设定, [`${P}环一`, `${P}环二`], `撤销 #${i}`);
});

test("真实 commit:整列编辑里只改一项(别称)→ 按这一项传播,整列多一项的楼照样改到、其余项不动;债务只改一项的内容,各楼发生时间保留", async () => {
  resetReal(listChat());
  const commit = realCommit();
  const { api, top } = realApi(commit);
  const aliases = realData(0).女性角色.占位女甲.别称;
  const refs = itemRefs(aliases);
  await E.propagateDialog({ api, msgId: 0, fromMsgId: 0, pathKey: "女性角色.占位女甲.别称", oldValue: aliases, target: fieldTarget("女性角色", "占位女甲", "别称", aliases), expect: realExpect(0, "old") });
  let dlg = top();
  setVal(input(dlg.container, `item:${refs[1].ref}`), `${P}别乙改`);
  btnOf(dlg.container, "edit-save").click();
  await env.hold(env.waitFor(() => byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length === 1));
  const range = one(dlg.container, "data-gp-propagate-range", "1").textContent;
  assert.ok(range.includes("按这一项") && range.includes("#0、#2、#6、#8(共 4 楼)"), range);
  btnOf(dlg.container, "propagate-confirm").click();
  await env.hold(env.waitFor(() => dlg.closed));
  for (const i of [0, 2, 6]) assert.deepEqual(realData(i).女性角色.占位女甲.别称, [`${P}别甲`, `${P}别乙改`], `#${i}`);
  assert.deepEqual(realData(8).女性角色.占位女甲.别称, [`${P}别甲`, `${P}别乙改`, `${P}别丙`], "按项传播:整列多一项的楼照样改到,顺序不动");
  // 债务:在整列编辑里只改一项的内容
  const debts = realData(0).女性角色.占位女甲.债务;
  const dref = itemRefs(debts)[0].ref;
  await E.propagateDialog({ api, msgId: 0, fromMsgId: 0, pathKey: "女性角色.占位女甲.债务", oldValue: debts, target: fieldTarget("女性角色", "占位女甲", "债务", debts), expect: realExpect(0, "old") });
  dlg = top();
  setVal(input(one(dlg.container, "data-gp-ref", dref), "内容"), `${P}欠钱改`);
  btnOf(dlg.container, "edit-save").click();
  await env.hold(env.waitFor(() => byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length === 1));
  assert.ok(one(dlg.container, "data-gp-propagate-range", "1").textContent.includes("按这一项"));
  btnOf(dlg.container, "propagate-confirm").click();
  await env.hold(env.waitFor(() => dlg.closed));
  for (const i of [0, 2, 6, 8]) {
    const d = realData(i).女性角色.占位女甲.债务[0];
    assert.deepEqual([d.内容, d.方向, d.发生时间], [`${P}欠钱改`, "占位女甲_to_user", "0001/01/01 00:00"], `#${i}`);
  }
});

test("真实 commit:超过 50 楼的向后传播:预览标出已达上限,实写 50 楼、保存一次,第 51 楼起不改", async () => {
  const chat = [];
  for (let i = 0; i < 56; i++) chat.push(aiFloor({ mes: `${P}正文${i}`, sendDate: `SD_${i}`, vars: [{ grudge_data: v7snap(UID(i), BIZ(), { round: i + 1 }) }] }));
  resetReal(chat);
  const commit = realCommit();
  const { api, top } = realApi(commit);
  await E.propagateDialog({ api, msgId: 0, fromMsgId: 0, pathKey: "世界.当前地点", oldValue: `${P}地点甲`, target: fieldTarget("世界", null, "当前地点", `${P}地点甲`), expect: realExpect(0, "old") });
  const dlg = top();
  setVal(input(dlg.container, "text"), `${P}地点乙`);
  btnOf(dlg.container, "edit-save").click();
  await env.hold(env.waitFor(() => byAttr(dlg.container, "data-gp-entry", "propagate-confirm").length === 1));
  const range = one(dlg.container, "data-gp-propagate-range", "1");
  assert.ok(range.textContent.includes("共 50 楼"), range.textContent);
  assert.equal(byAttr(range, "data-gp-capped", "1").length, 1);
  const savesBefore = env.saves.length;
  btnOf(dlg.container, "propagate-confirm").click();
  await env.hold(env.waitFor(() => dlg.closed, 20000));
  const changed = env.chat.map((_m, i) => realData(i).世界.当前地点 === `${P}地点乙`);
  assert.equal(changed.filter(Boolean).length, 50);
  assert.ok(changed.slice(0, 50).every(Boolean) && !changed.slice(50).some(Boolean));
  assert.equal(env.saves.length - savesBefore, 1, "50 楼只保存一次");
});

test("真实 commit:带入的定位顺序:原回复按 from_raw_hash 唯一找到时用它当前的覆盖层;找不到时用保存的副本并说明", async () => {
  const ov = (v) => ({ "世界.天气": { v, del: false, src: "你", at: "2000-01-01T00:00:00.000Z", rev: 1 } });
  const mk = (firstBody) => [
    aiFloor({
      swipes: [firstBody, `${P}新回复`],
      swipeId: 1,
      sendDate: "SD_0",
      vars: [
        { grudge_data: v7snap(UID(0), { ...BIZ(), 世界: { ...BIZ().世界, 天气: `${P}原格手改` } }, { overlay: ov(`${P}原格手改`) }) },
        {
          grudge_data: v7snap(UID(0), BIZ(), {
            origin: { kind: "swipe", from_floor_uid: UID(0), from_swipe: 0, from_raw_hash: rawHashOf(`${P}原回复`), overlay_count: 1, overlay_copy: ov(`${P}副本手改`), carried: false, at: "2000-01-01T00:00:00.000Z" },
          }),
        },
      ],
    }),
  ];
  resetReal(mk(`${P}原回复`));
  let commit = realCommit();
  let m = realApi(commit);
  const r1 = await env.hold(E.carryBanner({ api: m.api, msgId: 0, expect: realExpect(0), action: "carry" }));
  assert.equal(r1?.ok, true, JSON.stringify(r1 && { code: r1.code, reason: r1.reason }));
  assert.equal(realData(0).世界.天气, `${P}原格手改`, "用原回复当前的覆盖层");
  assert.equal(realData(0).$meta.origin.carried, true);
  assert.deepEqual(m.rec.toast.at(-1), ["已带入手改", "success"]);
  // 原回复的正文变了(找不到):用保存的副本,提示说明
  resetReal(mk(`${P}原回复被改过`));
  commit = realCommit();
  m = realApi(commit);
  const r2 = await env.hold(E.carryBanner({ api: m.api, msgId: 0, expect: realExpect(0), action: "carry" }));
  assert.equal(r2?.ok, true);
  assert.equal(realData(0).世界.天气, `${P}副本手改`);
  assert.ok(m.rec.toast.at(-1)[0].includes("原回复已不在"), m.rec.toast.at(-1)[0]);
});

test("真实 commit:债务存成字符串的旧楼,一批里删掉债务那一项被引擎丢下 → 基本设定照常写入,提示列出没有生效的债务;别称不给控件", async () => {
  const biz = { 世界: { 时间: "0001/01/01 00:00" }, 女性角色: { 占位女甲: { 基本设定: `${P}设定`, 在场追踪: { 状态: "在场" }, 别称: `${P}阿甲`, 债务: `${P}一顿饭` } } };
  resetReal([
    aiFloor({ mes: `${P}正文零`, sendDate: "SD_0", vars: [{ grudge_data: v7snap(UID(0), structuredClone(biz)) }] }),
    userFloor({ mes: `${P}输入` }),
    aiFloor({ mes: `${P}正文二`, sendDate: "SD_2", vars: [{ grudge_data: v7snap(UID(2), structuredClone(biz), { round: 2 }) }] }),
  ]);
  const commit = realCommit();
  const { api, top, rec } = realApi(commit);
  await E.beginEdit({ api, msgId: 2, mode: "latest", expect: realExpect(2), target: target("entity", { root: "女性角色", entity: "占位女甲", value: realData(2).女性角色.占位女甲 }) });
  const pop = top();
  assert.equal(byAttr(pop.container, "data-gp-field", "别称").length, 0, "别称 是系统字段,条目编辑器不给控件");
  const debtBox = one(pop.container, "data-gp-field", "债务");
  assert.equal(byAttr(debtBox, "data-gp-legacy", "1").length, 1, "字符串债务项只显示原文");
  const delIn = findAll(debtBox, (n) => String(n.getAttribute("data-gp-input") || "").startsWith("del:"))[0];
  delIn.checked = true;
  delIn.dispatchEvent({ type: "change" });
  const baseBox = byAttr(pop.container, "data-gp-field", "基本设定").find((n) => n.getAttribute("data-gp-edit") === "text");
  setVal(input(baseBox, "text"), `${P}新设定`);
  btnOf(pop.container, "edit-save").click();
  await env.hold(env.waitFor(() => pop.closed || one(pop.container, "data-gp-edit-errors", "1").textContent !== ""));
  assert.equal(realData(2).女性角色.占位女甲.基本设定, `${P}新设定`);
  assert.equal(realData(2).女性角色.占位女甲.债务, `${P}一顿饭`, "被丢下的那一项原样保留");
  const [text, level] = rec.toast.at(-1);
  assert.equal(level, "warning");
  assert.ok(text.includes("没有生效") && text.includes("债务"), text);
});

test("真实 commit:条目编辑器只改基本设定——旧方向两侧带空白、旧写法字符串债务项、一侧超过 20 字的方向都不产生改动也不挡提交;覆盖层只记一条", async () => {
  const longName = "长".repeat(22);
  const biz = {
    世界: { 时间: "0001/01/01 00:00" },
    女性角色: {
      占位女甲: {
        基本设定: `${P}设定`,
        在场追踪: { 状态: "在场" },
        别称: [null, `${P}别称`],
        债务: [
          { 内容: `${P}欠钱`, 方向: "占位女甲 _to_ user", 性质: "金钱", 发生时间: "0001/01/01 00:00" },
          `${P}一顿饭`,
          { 内容: `${P}欠情`, 方向: `${longName}_to_user`, 性质: "恩情" },
          { 内容: `${P}欠物`, 方向: "占位女甲 → user" },
        ],
      },
    },
  };
  resetReal([
    aiFloor({ mes: `${P}正文零`, sendDate: "SD_0", vars: [{ grudge_data: v7snap(UID(0), structuredClone(biz)) }] }),
    userFloor({ mes: `${P}输入` }),
    aiFloor({ mes: `${P}正文二`, sendDate: "SD_2", vars: [{ grudge_data: v7snap(UID(2), structuredClone(biz), { round: 2 }) }] }),
  ]);
  const commit = realCommit();
  const { api, top } = realApi(commit);
  const s = await E.beginEdit({ api, msgId: 2, mode: "latest", expect: realExpect(2), target: target("entity", { root: "女性角色", entity: "占位女甲", value: realData(2).女性角色.占位女甲 }) });
  const pop = top();
  const r0 = s.control.collect();
  assert.deepEqual([r0.ops.length, r0.errors], [0, []], JSON.stringify(r0.ops.map((o) => o.segs.join("."))));
  assert.equal(byAttr(pop.container, "data-gp-legacy", "1").length, 1, "字符串债务项只显示原文");
  const baseBox = byAttr(pop.container, "data-gp-field", "基本设定").find((n) => n.getAttribute("data-gp-edit") === "text");
  setVal(input(baseBox, "text"), `${P}新设定`);
  const r1 = s.control.collect();
  assert.deepEqual(r1.ops.map((o) => o.segs.join(".")), ["女性角色.占位女甲.基本设定"]);
  btnOf(pop.container, "edit-save").click();
  await env.hold(env.waitFor(() => pop.closed || one(pop.container, "data-gp-edit-errors", "1").textContent !== ""));
  assert.equal(pop.closed, true, one(pop.container, "data-gp-edit-errors", "1").textContent);
  const d = realData(2);
  assert.equal(d.女性角色.占位女甲.基本设定, `${P}新设定`);
  assert.equal(d.女性角色.占位女甲.债务[0].方向, "占位女甲 _to_ user", "没动的旧方向原样保留");
  assert.deepEqual(Object.keys(d.$meta.overlay), ["女性角色.占位女甲.基本设定"]);
});
