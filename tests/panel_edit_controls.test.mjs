// 面板编辑控件与变更行编码(U8:scripts/panel/panel_edit_controls.js)单测,对应设计 D10 一 21 与 D7 七-乙(一):
// 每类控件生成的 ParsedOp 与前端校验(text、text_append 的追加与全文改写确认、list_text 的项编辑删除新增、锚词项数
// 与字数、list_obj 的新增项 new 标记与子字段、obj 状态下拉、enum 待核对首项不可保存、to_pair 拼接与校验、time 归一、
// number_or_text 的增减、open_text 新增标签);受保护删除带 confirmedProtected;新建角色(组选择、重名校验)与新建行
// (近期目标至少一个锚词、地点簿类型必选)生成一批变更;改名的"旧名加入别称";删除角色的两条路径。
// 纯编码函数直接调;控件部分装一个最小假 DOM,改输入框再 collect(),并断言全程不写 innerHTML。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/panel_edit_controls.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as C from "../scripts/panel/panel_edit_controls.js";
import { itemRefs, encodePathKey } from "../scripts/v7/paths.js";
import { getFieldMeta, getModuleDef } from "../scripts/v7/registry.js";

// ---------------------------------------------------------------- 最小假 DOM

const htmlWrites = [];
// 模拟浏览器单行输入框(<input type=text>)在赋值时剥掉换行;只在需要的用例里打开
let stripInputNewlines = false;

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
  get value() {
    return this._value;
  }
  set value(v) {
    const single = this.localName === "input" && (this.getAttribute("type") || "text") === "text";
    this._value = stripInputNewlines && single && typeof v === "string" ? v.replace(/[\r\n]/g, "") : v;
  }
}
class FDocument extends FNode {
  constructor() {
    super(null, 9);
    this.ownerDocument = this;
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
}
globalThis.document = new FDocument();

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
const input = (node, name) => {
  const list = byAttr(node, "data-gp-input", name);
  assert.ok(list.length, `找不到输入框 ${name}`);
  return list[0];
};
const fieldBox = (node, f) => {
  const list = byAttr(node, "data-gp-field", f);
  assert.ok(list.length, `找不到字段 ${f}`);
  return list[0];
};
function setVal(el, v) {
  el.value = v;
  el.dispatchEvent({ type: "input" });
  el.dispatchEvent({ type: "change" });
}
function check(el, on = true) {
  el.checked = on;
  el.dispatchEvent({ type: "change" });
}
const entry = (node, name) => {
  const list = byAttr(node, "data-gp-entry", name);
  assert.ok(list.length, `找不到入口 ${name}`);
  return list[0];
};

const P = "占位";
const F1 = "占位女甲";
const W = ["女性角色", F1];
const meta = (root, field, sub = null) => getFieldMeta(root, null, field, sub);
const T = (item) => ({ atSeg: item.atSeg, kind: item.kind, id: item.id });

// ================================================================== 纯编码

test("text:保存 → set;与原值相同(含时效尾戳、空白差异)不产生变更;清空 → del;超过 maxLen 阻止提交", () => {
  const m = meta("女性角色", "位置与活动");
  const set = C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: `${P}旧`, text: `  ${P}新  ` });
  assert.deepEqual(set.errors, []);
  assert.equal(set.ops.length, 1);
  assert.deepEqual(
    { kind: set.ops[0].kind, segs: set.ops[0].segs, value: set.ops[0].value, source: set.ops[0].source, item: set.ops[0].item, line: set.ops[0].line, raw: set.ops[0].raw },
    { kind: "set", segs: [...W, "位置与活动"], value: `${P}新`, source: "你", item: null, line: 0, raw: "" },
  );
  assert.equal(C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: `${P}旧[2000/01/02 07:00]`, text: `${P}旧` }).unchanged, true, "时效尾戳不算改动");
  // 尾戳与引擎迁移同一写法:年份不是四位、月日时不补零的也认
  for (const stamp of ["300/05/01 08:00", "2000/1/2 7:00", "12345/05/01 08:00"]) {
    assert.equal(C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: `${P}旧 [${stamp}]`, text: `${P}旧` }).unchanged, true, stamp);
  }
  assert.equal(C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: `${P} 旧`, text: `${P}   旧` }).unchanged, true);
  const del = C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: `${P}旧`, text: "  " });
  assert.equal(del.ops[0].kind, "del");
  assert.deepEqual(del.confirms, [], "普通字段清空不需确认");
  const long = C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: "", text: "字".repeat(501) });
  assert.equal(long.ops.length, 0);
  assert.match(long.errors[0], /不超过 500 字/);
  assert.equal(C.encodeText({ segs: [...W, "位置与活动"], meta: m, oldValue: undefined, text: "" }).unchanged, true);
});

test("受保护删除:清空 protectedDelete 为 field 的字段先列进 confirms;确认后带 confirmedProtected,其余变更行不带", () => {
  const r = C.encodeText({ segs: [...W, "基本设定"], meta: meta("女性角色", "基本设定"), oldValue: `${P}设定`, text: "" });
  assert.equal(r.ops[0].kind, "del");
  assert.equal(r.confirms.length, 1);
  assert.equal(r.confirms[0].code, "protected_delete");
  assert.equal(r.ops[0].flags.confirmedProtected, undefined, "确认前不带标记");
  const ops = C.applyConfirmations(r);
  assert.equal(ops[0].flags.confirmedProtected, true);
  const merged = C.mergeResults([{ label: "甲", result: r }, { label: "乙", result: C.encodeText({ segs: [...W, "穿着"], oldValue: "", text: `${P}穿着` }) }]);
  const out = C.applyConfirmations(merged);
  assert.equal(out.length, 2);
  assert.equal(out[0].flags.confirmedProtected, true);
  assert.equal(out[1].flags.confirmedProtected, undefined);
});

test("text_append(衣柜):追加一套 → add;已有这一套或超长阻止;编辑全文不含原内容先确认'将删除原有内容';清空为受保护删除", () => {
  const m = meta("女性角色", "衣柜");
  const old = `${P}套甲；${P}套乙`;
  const add = C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "append", text: `${P}套丙` });
  assert.equal(add.ops[0].kind, "add");
  assert.equal(add.ops[0].value, `${P}套丙`);
  assert.match(C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "append", text: `${P}套甲` }).errors[0], /已经有/);
  assert.match(C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "append", text: "" }).errors[0], /不能为空/);
  assert.match(C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "append", text: "字".repeat(4000) }).errors[0], /超过 4000 字/);
  const keep = C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "full", text: `${old}；${P}套丁` });
  assert.equal(keep.ops[0].kind, "set");
  assert.deepEqual(keep.confirms, [], "包含原内容不需确认");
  const drop = C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "full", text: `${P}全新` });
  assert.equal(drop.ops[0].kind, "set");
  assert.equal(drop.confirms[0].code, "overwrite");
  assert.match(drop.confirms[0].text, /原有内容将被删除/);
  assert.equal(C.applyConfirmations(drop)[0].flags.confirmedProtected, undefined, "改写不是删除,不带受保护标记");
  const clear = C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "full", text: "" });
  assert.equal(clear.ops[0].kind, "del");
  assert.equal(clear.confirms[0].code, "protected_delete");
  assert.equal(C.encodeAppend({ segs: [...W, "衣柜"], meta: m, oldValue: old, mode: "full", text: old }).unchanged, true);
});

test("list_text:项编辑 → 带 't' 项标记的 set;删项 → 带 't' 项标记的 del;新增 → add;同值重复项用 '~序号' 区分", () => {
  const m = meta("世界", "环境设定");
  const list = [`${P}设定甲`, `${P}设定乙`, `${P}设定甲`];
  const refs = itemRefs(list);
  assert.equal(refs[2].ref, `${refs[0].token}~2`);
  const r = C.encodeListText({
    listSegs: ["世界", "环境设定"],
    meta: m,
    list,
    edits: [{ ref: refs[1].ref, text: `${P}设定乙改` }, { ref: refs[0].ref, text: `${P}设定甲` }],
    deletes: [refs[2].ref],
    adds: ["", `${P}设定丙`],
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(
    r.ops.map((o) => [o.kind, o.segs.join("."), o.value, o.item && T(o.item)]),
    [
      ["del", "世界.环境设定", null, { atSeg: 1, kind: "t", id: refs[2].ref }],
      ["set", "世界.环境设定", `${P}设定乙改`, { atSeg: 1, kind: "t", id: refs[1].ref }],
      ["add", "世界.环境设定", `${P}设定丙`, null],
    ],
  );
  // 角色区的列表项标记挂在字段段(第 3 段)上
  const alias = C.encodeListText({ listSegs: [...W, "别称"], meta: meta("女性角色", "别称"), list: [`${P}别称`], deletes: [itemRefs([`${P}别称`])[0].ref] });
  assert.equal(alias.ops[0].item.atSeg, 2);
  assert.match(C.encodeListText({ listSegs: ["世界", "环境设定"], meta: m, list, edits: [{ ref: refs[0].ref, text: " " }] }).errors[0], /不能为空/);
  assert.match(C.encodeListText({ listSegs: ["世界", "环境设定"], meta: m, list, adds: [`${P}设定乙`] }).errors[0], /重复/);
  assert.match(C.encodeListText({ listSegs: [...W, "别称"], meta: meta("女性角色", "别称"), list: [], adds: ["字".repeat(31)] }).errors[0], /不超过 30 字/);
  assert.match(C.encodeListText({ listSegs: ["世界", "环境设定"], meta: m, list, deletes: ["不存在的引用"] }).errors[0], /找不到/);
});

test("list_text 整列删除:环境设定、规则设定受保护需确认;别称为普通 del;锚词不能整列删", () => {
  const env = C.encodeListText({ listSegs: ["世界", "规则设定"], meta: meta("世界", "规则设定"), list: [`${P}规则`], deleteAll: true });
  assert.deepEqual([env.ops[0].kind, env.ops[0].item, env.confirms[0].code], ["del", null, "protected_delete"]);
  const alias = C.encodeListText({ listSegs: [...W, "别称"], meta: meta("女性角色", "别称"), list: [`${P}别称`], deleteAll: true });
  assert.deepEqual([alias.ops[0].kind, alias.confirms.length], ["del", 0]);
  const anchors = C.encodeListText({ listSegs: ["近期目标", "占位行", "锚词"], meta: meta("近期目标", "锚词"), list: ["锚词甲"], deleteAll: true });
  assert.equal(anchors.ops.length, 0);
  assert.match(anchors.errors[0], /至少保留一个/);
});

test("锚词:1 至 3 项、每项归一后 2 至 8 字;删掉唯一的有效锚词被拦;全角与首尾标点先归一", () => {
  const ls = ["近期目标", "占位行", "锚词"];
  const m = meta("近期目标", "锚词");
  const list = ["锚词甲", "锚词乙"];
  const refs = itemRefs(list);
  assert.deepEqual(C.encodeListText({ listSegs: ls, meta: m, list, adds: ["锚词丙"] }).errors, []);
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list, adds: ["锚词丙", "锚词丁"] }).errors.join(), /至多 3 个/);
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list, adds: ["甲"] }).errors.join(), /2 至 8 字/);
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list, adds: ["一二三四五六七八九"] }).errors.join(), /2 至 8 字/);
  assert.deepEqual(C.encodeListText({ listSegs: ls, meta: m, list, adds: ["「锚词丙」"] }).errors, [], "首尾标点不计字数");
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list: ["锚词甲"], deletes: [itemRefs(["锚词甲"])[0].ref] }).errors.join(), /至少保留一个/);
  assert.deepEqual(C.encodeListText({ listSegs: ls, meta: m, list, deletes: [refs[0].ref] }).errors, []);
  assert.equal(C.anchorLengthOk("ＡＢ"), true);
  assert.equal(C.anchorLengthOk("。甲。"), false);
});

test("list_obj(债务):新增一项 → 同一 {kind:'new', id:'u<k>'} 标记的一组子字段 set;内容必填;项的子字段编辑只写改了的;删项;发生时间从不写", () => {
  const m = meta("女性角色", "债务");
  const list = [{ 内容: `${P}债甲`, 方向: `user_to_${F1}`, 性质: "金钱", 发生时间: "0001/01/01 00:00" }];
  const ref = itemRefs(list)[0].ref;
  const ls = [...W, "债务"];
  const add = C.encodeDebt({
    listSegs: ls,
    meta: m,
    list,
    adds: [
      { 内容: `${P}债乙`, 方向: { subject: F1, object: "user" }, 性质: "" },
      { 内容: "", 方向: { subject: "", object: "" }, 性质: "" },
      { 内容: `${P}债丙`, 方向: { subject: "", object: "" }, 性质: "承诺" },
    ],
  });
  assert.deepEqual(add.errors, []);
  assert.deepEqual(
    add.ops.map((o) => [o.kind, o.segs.slice(2).join("."), o.value, T(o.item)]),
    [
      ["set", "债务.内容", `${P}债乙`, { atSeg: 2, kind: "new", id: "u1" }],
      ["set", "债务.方向", `${F1}_to_user`, { atSeg: 2, kind: "new", id: "u1" }],
      ["set", "债务.内容", `${P}债丙`, { atSeg: 2, kind: "new", id: "u2" }],
      ["set", "债务.性质", "承诺", { atSeg: 2, kind: "new", id: "u2" }],
    ],
  );
  assert.match(C.encodeDebt({ listSegs: ls, meta: m, list, adds: [{ 内容: "", 方向: { subject: "user", object: F1 } }] }).errors[0], /要填内容/);
  assert.match(C.encodeDebt({ listSegs: ls, meta: m, list, adds: [{ 内容: `${P}债`, 方向: { subject: "user", object: "" } }] }).errors[0], /都要填/);
  const edit = C.encodeDebt({ listSegs: ls, meta: m, list, edits: [{ ref, subs: { 内容: `${P}债甲`, 方向: { subject: "user", object: F1 }, 性质: "恩情" } }] });
  assert.deepEqual(
    edit.ops.map((o) => [o.kind, o.segs.slice(3).join("."), o.value, T(o.item)]),
    [["set", "性质", "恩情", { atSeg: 2, kind: "t", id: ref }]],
    "只有性质改了",
  );
  assert.equal(C.encodeDebt({ listSegs: ls, meta: m, list, edits: [{ ref, subs: { 性质: C.ENUM_KEEP } }] }).unchanged, true);
  const del = C.encodeDebt({ listSegs: ls, meta: m, list, deletes: [ref] });
  assert.deepEqual([del.ops[0].kind, del.ops[0].segs.length, T(del.ops[0].item)], ["del", 3, { atSeg: 2, kind: "t", id: ref }]);
  const all = [...add.ops, ...edit.ops, ...del.ops];
  assert.ok(all.every((o) => !o.segs.includes("发生时间")));
});

test("to_pair(债务.方向):两个输入拼成 主体_to_对象;两侧非空、各不超过 20 字、不含 _to_;拆分旧值", () => {
  assert.deepEqual(C.encodeToPair({ subject: " user ", object: F1 }), { ok: true, value: `user_to_${F1}`, error: null });
  assert.equal(C.encodeToPair({ subject: "", object: F1 }).ok, false);
  assert.equal(C.encodeToPair({ subject: "a_to_b", object: F1 }).ok, false);
  assert.equal(C.encodeToPair({ subject: "字".repeat(21), object: F1 }).ok, false);
  assert.deepEqual(C.splitToPair(`${F1}_to_user`), { ok: true, subject: F1, object: "user", raw: `${F1}_to_user` });
  assert.equal(C.splitToPair(`${P}单值`).ok, false);
});

test("enum:当前值不在封闭集 → 下拉首项'<原值>(待核对)',选它不可保存;允许缺失的字段(地点簿.类型)有'未填' → del;同义词原值不算改动", () => {
  const atmo = meta("世界", "氛围标签");
  const bad = C.enumOptions(atmo, `${P}怪值`);
  assert.equal(bad.selected, C.ENUM_KEEP);
  assert.equal(bad.options[0].label, `${P}怪值(待核对)`);
  const keep = C.encodeEnum({ segs: ["世界", "氛围标签"], meta: atmo, oldValue: `${P}怪值`, choice: C.ENUM_KEEP });
  assert.equal(keep.ops.length, 0);
  assert.match(keep.hint, /待核对/);
  assert.equal(C.encodeEnum({ segs: ["世界", "氛围标签"], meta: atmo, oldValue: `${P}怪值`, choice: "Daily" }).ops[0].value, "Daily");
  assert.equal(C.encodeEnum({ segs: ["世界", "氛围标签"], meta: atmo, oldValue: "日常", choice: "Daily" }).unchanged, true, "同义词归一后相同");
  assert.match(C.encodeEnum({ segs: ["世界", "氛围标签"], meta: atmo, oldValue: "Daily", choice: C.ENUM_NONE }).errors[0], /不能留空/);
  assert.match(C.encodeEnum({ segs: ["世界", "氛围标签"], meta: atmo, oldValue: "Daily", choice: `${P}乱写` }).errors[0], /只能取/);
  const type = meta("地点簿", "类型");
  assert.equal(C.enumAllowsMissing(type), true);
  assert.equal(C.enumAllowsMissing(meta("地点簿", "重要度")), false);
  const none = C.enumOptions(type, undefined);
  assert.equal(none.selected, C.ENUM_NONE);
  assert.deepEqual(C.encodeEnum({ segs: ["地点簿", "占位行", "类型"], meta: type, oldValue: "居所", choice: C.ENUM_NONE }).ops.map((o) => o.kind), ["del"]);
  // 缺失且不允许缺失:占位"(未填)"不写入
  const imp = C.enumOptions(meta("地点簿", "重要度"), undefined);
  assert.equal(imp.selected, "");
  assert.equal(C.encodeEnum({ segs: ["地点簿", "占位行", "重要度"], meta: meta("地点簿", "重要度"), oldValue: undefined, choice: "" }).unchanged, true);
});

test("obj(在场追踪):状态下拉 → set 在场追踪.状态;同义旧值与所选相同不写", () => {
  const m = meta("女性角色", "在场追踪", "状态");
  const r = C.encodeEnum({ segs: [...W, "在场追踪", "状态"], meta: m, oldValue: "在场", choice: "离场" });
  assert.deepEqual([r.ops[0].kind, r.ops[0].segs, r.ops[0].value], ["set", [...W, "在场追踪", "状态"], "离场"]);
  assert.equal(C.encodeEnum({ segs: [...W, "在场追踪", "状态"], meta: m, oldValue: "已故", choice: "已死亡" }).unchanged, true);
});

test("time:全角数字与 - . 分隔符归一为 YYYY/MM/DD HH:MM;不合格式阻止;清空阻止;相同不写", () => {
  const r = C.encodeTime({ segs: ["世界", "时间"], oldValue: "0001/01/01 00:00", text: "０００１-１-２ ３:４" });
  assert.equal(r.ops[0].value, "0001/01/02 03:04");
  assert.match(C.encodeTime({ segs: ["世界", "时间"], oldValue: "0001/01/01 00:00", text: `${P}某日` }).errors[0], /格式/);
  assert.match(C.encodeTime({ segs: ["世界", "时间"], oldValue: "0001/01/01 00:00", text: "" }).errors[0], /不能为空/);
  assert.equal(C.encodeTime({ segs: ["世界", "时间"], oldValue: "0001/01/01 00:00", text: "0001.1.1 0:00" }).unchanged, true);
});

test("number_or_text(持有金钱):改写 → set;当前值为纯数字时'增加''减少' → add、sub;两种方式混用、非正数、当前非纯数字都阻止", () => {
  const segs = ["_user", "持有金钱"];
  assert.deepEqual(C.encodeNumberOrText({ segs, oldValue: 100, text: "100", add: "５０" }).ops.map((o) => [o.kind, o.value]), [["add", 50]]);
  assert.deepEqual(C.encodeNumberOrText({ segs, oldValue: "1,000", text: "1,000", sub: "30" }).ops.map((o) => [o.kind, o.value]), [["sub", 30]]);
  assert.match(C.encodeNumberOrText({ segs, oldValue: 100, text: "100", add: "1", sub: "2" }).errors[0], /只能填一个/);
  assert.match(C.encodeNumberOrText({ segs, oldValue: 100, text: "200", add: "1" }).errors[0], /只能选一种/);
  assert.match(C.encodeNumberOrText({ segs, oldValue: 100, text: "100", add: "0" }).errors[0], /正数/);
  assert.match(C.encodeNumberOrText({ segs, oldValue: 100, text: "100", add: "x" }).errors[0], /正数/);
  assert.match(C.encodeNumberOrText({ segs, oldValue: `${P}若干`, text: `${P}若干`, add: "5" }).errors[0], /不是纯数字/);
  assert.deepEqual(C.encodeNumberOrText({ segs, oldValue: 100, text: `${P}若干` }).ops.map((o) => [o.kind, o.value]), [["set", `${P}若干`]]);
  assert.deepEqual(C.encodeNumberOrText({ segs, oldValue: 100, text: "" }).ops.map((o) => o.kind), ["del"]);
  assert.equal(C.encodeNumberOrText({ segs, oldValue: 100, text: "100" }).unchanged, true);
  assert.equal(C.isPureNumber("１,２００"), true);
});

test("open_text(角色档案):标签值改 → set;清空 → 删除该标签需二次确认;新增标签校验名称(下划线、超 20 字、重名、「」不成对、内容为空)", () => {
  const r = C.encodeSheetLabel({ name: F1, label: "外观", oldValue: `${P}外观`, text: `${P}外观新` });
  assert.deepEqual([r.ops[0].kind, r.ops[0].segs], ["set", ["角色档案", F1, "外观"]]);
  const del = C.encodeSheetLabel({ name: F1, label: "外观", oldValue: `${P}外观`, text: "" });
  assert.equal(del.confirms.length, 1);
  assert.equal(C.applyConfirmations(del)[0].flags.confirmedProtected, true);
  const add = C.encodeNewSheetLabel({ name: F1, label: " DNA ", text: `${P}DNA`, existing: ["外观"] });
  assert.deepEqual([add.ops[0].kind, add.ops[0].segs, add.ops[0].value], ["set", ["角色档案", F1, "DNA"], `${P}DNA`]);
  assert.match(C.encodeNewSheetLabel({ name: F1, label: "_隐藏", text: "x", existing: [] }).errors[0], /下划线/);
  assert.match(C.encodeNewSheetLabel({ name: F1, label: "字".repeat(21), text: "x", existing: [] }).errors[0], /20 字/);
  assert.match(C.encodeNewSheetLabel({ name: F1, label: "外观", text: "x", existing: ["外观"] }).errors[0], /同名/);
  assert.match(C.encodeNewSheetLabel({ name: F1, label: "「半边", text: "x", existing: [] }).errors[0], /「」/);
  assert.match(C.encodeNewSheetLabel({ name: F1, label: "记忆点", text: " ", existing: [] }).errors[0], /不能为空/);
});

// ------------------------------------------------------------------ 新建、改名、删除

const VIEW = () => ({
  女性角色: { [F1]: { 别称: [`${P}唯一别称`, `${P}共用别称`], 基本设定: `${P}设定` } },
  男性角色: { 占位男甲: { 别称: [`${P}共用别称`], 基本设定: `${P}设定` } },
  地点簿: { 占位地点: { 类型: "居所" } },
  近期目标: { 占位目标: { 目标: `${P}目标`, 锚词: ["锚词甲"] } },
});

test("新建角色:组选择、姓名校验(空、下划线、超 40 字、两组重名、唯一别称冲突、共用别称放行、主角名、「」不成对)→ 一批 set", () => {
  const v = VIEW();
  const ok = C.encodeNewEntity({ group: "男性角色", name: `${P}新角色`, base: `${P}新设定`, presence: "暂离", view: v, userNames: ["占位主角"] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(
    ok.ops.map((o) => [o.kind, o.segs.join("."), o.value]),
    [
      ["set", `男性角色.${P}新角色.基本设定`, `${P}新设定`],
      ["set", `男性角色.${P}新角色.在场追踪.状态`, "离场"],
    ],
    "同义词归一为 离场",
  );
  const noBase = C.encodeNewEntity({ group: "女性角色", name: `${P}空设定`, view: v });
  assert.deepEqual(noBase.ops.map((o) => [o.segs.slice(2).join("."), o.value]), [["在场追踪.状态", "在场"]], "基本设定空时不写,由引擎记 incomplete;在场缺省");
  const errOf = (name, extra = {}) => C.encodeNewEntity({ group: "女性角色", name, view: v, userNames: ["占位主角"], ...extra }).errors[0] || "";
  assert.match(errOf(""), /不能为空/);
  assert.match(errOf("_占位"), /下划线/);
  assert.match(errOf("字".repeat(41)), /40 字/);
  assert.match(errOf(F1), /同名角色/);
  assert.match(errOf("占位男甲"), /同名角色/, "另一组的键同样冲突");
  assert.match(errOf(`${P}唯一别称`), /别称相同/);
  assert.equal(errOf(`${P}共用别称`), "", "多人共用的别称不唯一,引擎不据它改道,可用作新名");
  assert.match(errOf("占位主角"), /主角/);
  assert.match(errOf("_user"), /下划线|主角/);
  assert.match(errOf("「占位"), /「」/);
  assert.match(C.encodeNewEntity({ group: "角色档案", name: `${P}x`, view: v }).errors[0], /女性角色 或 男性角色/);
});

test("新建簿册行:近期目标必填目标与至少一个锚词、行键不超过 16 字;地点簿类型必选、重要度缺省普通;势力簿行键不超过 30 字、状态缺省存续", () => {
  const v = VIEW();
  const goal = C.encodeNewRow({ module: "近期目标", key: `${P}新目标`, fields: { 目标: `${P}结果`, 进展: "", 锚词: ["锚词甲", "", "锚词乙"] }, rows: v.近期目标 });
  assert.deepEqual(goal.errors, []);
  assert.deepEqual(
    goal.ops.map((o) => [o.kind, o.segs.slice(2).join("."), o.value]),
    [
      ["set", "目标", `${P}结果`],
      ["add", "锚词", "锚词甲"],
      ["add", "锚词", "锚词乙"],
    ],
  );
  assert.match(C.encodeNewRow({ module: "近期目标", key: `${P}行`, fields: { 目标: `${P}结果`, 锚词: [] } }).errors.join(), /至少填一个锚词/);
  assert.match(C.encodeNewRow({ module: "近期目标", key: `${P}行`, fields: { 目标: "", 锚词: ["锚词甲"] } }).errors.join(), /目标必填/);
  assert.match(C.encodeNewRow({ module: "近期目标", key: "字".repeat(17), fields: { 目标: "x", 锚词: ["锚词甲"] } }).errors.join(), /16 字/);
  assert.equal(C.encodeNewRow({ module: "近期目标", key: "字".repeat(16), fields: { 目标: "x", 锚词: ["锚词甲"] } }).errors.length, 0);
  assert.match(C.encodeNewRow({ module: "近期目标", key: "占位目标", fields: { 目标: "x", 锚词: ["锚词甲"] }, rows: v.近期目标 }).errors.join(), /同名行/);
  const place = C.encodeNewRow({ module: "地点簿", key: `${P}新地点`, fields: { 所属: "", 类型: "商业", 描述: `${P}描述` } });
  assert.deepEqual(place.ops.map((o) => [o.segs[2], o.value]), [["类型", "商业"], ["描述", `${P}描述`], ["重要度", "普通"]]);
  assert.match(C.encodeNewRow({ module: "地点簿", key: `${P}新地点`, fields: { 类型: "" } }).errors.join(), /类型必选/);
  assert.match(C.encodeNewRow({ module: "地点簿", key: `${P}新地点`, fields: { 类型: `${P}乱写` } }).errors.join(), /只能取/);
  const fac = C.encodeNewRow({ module: "势力簿", key: "字".repeat(30), fields: { 领袖: F1 } });
  assert.deepEqual(fac.ops.map((o) => [o.segs[2], o.value]), [["领袖", F1], ["状态", "存续"]]);
  assert.match(C.encodeNewRow({ module: "势力簿", key: "字".repeat(31), fields: {} }).errors.join(), /30 字/);
  assert.match(C.encodeNewRow({ module: "女性角色", key: "x", fields: {} }).errors.join(), /未知的簿册/);
});

test("改名:rename 变更行 {to, addAlias};角色缺省把旧名加入别称,簿册行一律不加;新名按新建的同样规则校验,自己的别称不算冲突", () => {
  const v = VIEW();
  const r = C.encodeRename({ root: "女性角色", from: F1, to: `${P}新名`, view: v });
  assert.deepEqual([r.ops[0].kind, r.ops[0].segs, r.ops[0].value, r.ops[0].source], ["rename", ["女性角色", F1], { to: `${P}新名`, addAlias: true }, "你"]);
  assert.equal(C.encodeRename({ root: "女性角色", from: F1, to: `${P}新名`, addAlias: false, view: v }).ops[0].value.addAlias, false);
  assert.equal(C.encodeRename({ root: "女性角色", from: F1, to: `${P}唯一别称`, view: v }).errors.length, 0, "改成自己的别称可以");
  assert.match(C.encodeRename({ root: "女性角色", from: F1, to: "占位男甲", view: v }).errors[0], /同名角色/);
  assert.match(C.encodeRename({ root: "女性角色", from: F1, to: F1, view: v }).errors[0], /相同/);
  const row = C.encodeRename({ root: "地点簿", from: "占位地点", to: `${P}新地点`, addAlias: true, view: v });
  assert.equal(row.ops[0].value.addAlias, false);
  assert.match(C.encodeRename({ root: "地点簿", from: "占位地点", to: "字".repeat(17), view: v }).errors[0], /16 字/);
  assert.match(C.encodeRename({ root: "角色档案", from: F1, to: "x", view: v }).errors[0], /不能改名/);
});

test("删除条目:角色缺省'标记永久退场'(set 在场追踪.状态);彻底删除为 del 带确认标记;档案同样要确认;簿册行直接 del", () => {
  const retire = C.encodeDeleteEntity({ root: "女性角色", key: F1, mode: "retire" });
  assert.deepEqual(retire.ops.map((o) => [o.kind, o.segs.join("."), o.value]), [["set", `女性角色.${F1}.在场追踪.状态`, "永久退场"]]);
  assert.equal(retire.confirms.length, 0);
  const purge = C.encodeDeleteEntity({ root: "男性角色", key: "占位男甲", mode: "purge" });
  assert.deepEqual([purge.ops[0].kind, purge.ops[0].segs], ["del", ["男性角色", "占位男甲"]]);
  assert.match(purge.confirms[0].text, /锁与本楼手改一并清除,可撤销/);
  assert.equal(C.applyConfirmations(purge)[0].flags.confirmedProtected, true);
  const sheet = C.encodeDeleteEntity({ root: "角色档案", key: F1 });
  assert.equal(C.applyConfirmations(sheet)[0].flags.confirmedProtected, true);
  const row = C.encodeDeleteEntity({ root: "地点簿", key: "占位地点", mode: "retire" });
  assert.deepEqual([row.ops[0].kind, row.confirms.length, row.ops[0].flags.confirmedProtected], ["del", 0, undefined]);
});

test("锁元操作:until_round = 当前轮次 + N,留空为永久;非正整数、没有轮次时阻止;解锁与改到期;自动锁跳过删除、改名与近期目标", () => {
  assert.deepEqual(C.encodeLockMeta({ action: "lock", pathKey: "世界.天气", scope: "field", round: 5, rounds: "３" }).metaOp, { kind: "lock", k: "世界.天气", scope: "field", until_round: 8 });
  assert.equal(C.encodeLockMeta({ action: "lock", pathKey: "世界.天气", round: 5, rounds: "" }).metaOp.until_round, null);
  assert.equal(C.encodeLockMeta({ action: "lock", pathKey: "世界.天气", round: 5, rounds: "0" }).ok, false);
  assert.equal(C.encodeLockMeta({ action: "lock", pathKey: "世界.天气", round: null, rounds: "2" }).ok, false);
  assert.deepEqual(C.encodeLockMeta({ action: "unlock", pathKey: "世界.天气" }).metaOp, { kind: "unlock", k: "世界.天气", scope: "field", until_round: null });
  assert.equal(C.encodeLockMeta({ action: "expiry", pathKey: "世界.天气", round: 5, rounds: "1" }).metaOp.kind, "lock_expiry");
  const list = [`${P}甲`];
  const ref = itemRefs(list)[0].ref;
  const auto = C.autoLockMetaOps(
    [
      C.userOp("set", ["世界", "天气"], "x"),
      C.userOp("set", ["世界", "天气"], "y"),
      C.userOp("del", ["世界", "社会事件"]),
      C.userOp("set", ["世界", "环境设定"], "z", { atSeg: 1, kind: "t", id: ref }),
      C.userOp("rename", ["女性角色", F1], { to: "x", addAlias: true }),
      C.userOp("set", ["近期目标", "占位", "目标"], "x"),
      C.userOp("set", ["世界", "当前地点"], "x"),
    ],
    { locks: { "世界.当前地点": { scope: "field" } } },
  );
  assert.deepEqual(auto.map((m) => m.k), ["世界.天气", "世界.环境设定"]);
  assert.equal(encodePathKey(["世界", "环境设定"]), "世界.环境设定");
});

// ================================================================== 控件(DOM)

test("控件:text 改值与清空、字数计数;字段值只进 value 与文本节点,从不写 innerHTML", () => {
  const form = C.createForm();
  const ctl = C.buildFieldControl({ root: "女性角色", entity: F1, field: "位置与活动", meta: meta("女性角色", "位置与活动"), value: `${P}<b>旧</b>[2000/01/02 07:00]`, form, key: "v" });
  const ta = input(ctl.el, "text");
  assert.equal(ta.value, `${P}<b>旧</b>`, "时效尾戳不进编辑框,尖括号原样作为文字");
  assert.equal(ctl.collect().unchanged, true);
  setVal(ta, `${P}新`);
  assert.equal(form.dirty(), true);
  assert.deepEqual(ctl.collect().ops.map((o) => [o.kind, o.value]), [["set", `${P}新`]]);
  const counter = findAll(ctl.el, (n) => n.getAttribute("class") === "gp-edit-count")[0];
  assert.equal(counter.textContent, `${[...`${P}新`].length} / 500`);
  setVal(ta, "");
  assert.deepEqual(ctl.collect().ops.map((o) => o.kind), ["del"]);
  assert.deepEqual(htmlWrites, []);
});

test("控件:衣柜在'追加一套'与'编辑全文'之间切换;编辑全文丢掉原内容时 collect 带出确认", () => {
  const ctl = C.buildFieldControl({ root: "女性角色", entity: F1, field: "衣柜", meta: meta("女性角色", "衣柜"), value: `${P}套甲`, intent: "append" });
  setVal(input(ctl.el, "append"), `${P}套乙`);
  assert.deepEqual(ctl.collect().ops.map((o) => [o.kind, o.value]), [["add", `${P}套乙`]]);
  entry(ctl.el, "mode-full").click();
  setVal(input(ctl.el, "full"), `${P}全新`);
  const r = ctl.collect();
  assert.deepEqual(r.ops.map((o) => o.kind), ["set"]);
  assert.equal(r.confirms[0].code, "overwrite");
  const pencil = C.buildFieldControl({ root: "女性角色", entity: F1, field: "衣柜", meta: meta("女性角色", "衣柜"), value: `${P}套甲` });
  assert.equal(input(pencil.el, "full").value, `${P}套甲`, "铅笔进入编辑全文");
});

test("控件:list_text 整列(逐项编辑、勾选删除、新增、再加一项、删除整列)、只改一项、只新增", () => {
  const list = [`${P}设定甲`, `${P}设定乙`];
  const refs = itemRefs(list);
  const form = C.createForm();
  const ctl = C.buildFieldControl({ root: "世界", field: "环境设定", meta: meta("世界", "环境设定"), value: list, form, key: "v" });
  setVal(input(ctl.el, `item:${refs[0].ref}`), `${P}设定甲改`);
  check(input(ctl.el, `del:${refs[1].ref}`));
  setVal(input(ctl.el, "new:0"), `${P}新项一`);
  entry(ctl.el, "list-more").click();
  setVal(input(ctl.el, "new:1"), `${P}新项二`);
  assert.deepEqual(
    ctl.collect().ops.map((o) => [o.kind, o.value, o.item?.id ?? null]),
    [
      ["del", null, refs[1].ref],
      ["set", `${P}设定甲改`, refs[0].ref],
      ["add", `${P}新项一`, null],
      ["add", `${P}新项二`, null],
    ],
  );
  check(input(ctl.el, "deleteAll"));
  const all = ctl.collect();
  assert.deepEqual([all.ops.length, all.ops[0].kind, all.confirms[0].code], [1, "del", "protected_delete"]);
  const one = C.buildFieldControl({ root: "世界", field: "环境设定", meta: meta("世界", "环境设定"), value: list, list, item: { atSeg: 1, kind: "t", id: refs[1].ref }, intent: "edit" });
  assert.equal(byAttr(one.el, "data-gp-ref").length, 1, "只列这一项");
  assert.equal(byAttr(one.el, "data-gp-input", "deleteAll").length, 0);
  setVal(input(one.el, `item:${refs[1].ref}`), `${P}设定乙改`);
  assert.deepEqual(one.collect().ops.map((o) => [o.kind, o.item.id]), [["set", refs[1].ref]]);
  const add = C.buildFieldControl({ root: "世界", field: "环境设定", meta: meta("世界", "环境设定"), value: list, intent: "add" });
  assert.equal(byAttr(add.el, "data-gp-ref").length, 0, "只新增时不列旧项");
  setVal(input(add.el, "new:0"), `${P}设定乙`);
  assert.match(add.collect().errors[0], /重复/);
});

test("控件:债务整列(改子字段、删项、新增项带方向快捷按钮)与新增一项;发生时间只读", () => {
  const m = meta("女性角色", "债务");
  const list = [{ 内容: `${P}债甲`, 方向: `user_to_${F1}`, 性质: `${P}怪性质`, 发生时间: "0001/01/01 00:00" }];
  const ref = itemRefs(list)[0].ref;
  const ctl = C.buildFieldControl({ root: "女性角色", entity: F1, field: "债务", meta: m, value: list });
  assert.ok(ctl.el.textContent.includes("发生时间(系统记录,只读):0001/01/01 00:00"));
  const card = byAttr(ctl.el, "data-gp-ref", ref)[0];
  assert.equal(input(card, "性质").value, C.ENUM_KEEP, "待核对的性质默认保持,不写");
  setVal(input(card, "内容"), `${P}债甲改`);
  entry(ctl.el, "debt-more").click();
  const fresh = byAttr(ctl.el, "data-gp-new", "0")[0];
  setVal(input(fresh, "内容"), `${P}债乙`);
  entry(fresh, "pair-object-user").click();
  assert.equal(input(fresh, "subject").value, F1, "对象为 user 时主体补为本角色");
  assert.equal(input(fresh, "object").value, "user");
  const r = ctl.collect();
  assert.deepEqual(
    r.ops.map((o) => [o.segs.slice(3).join("."), o.value, o.item.kind]),
    [
      ["内容", `${P}债甲改`, "t"],
      ["内容", `${P}债乙`, "new"],
      ["方向", `${F1}_to_user`, "new"],
    ],
  );
  const addOnly = C.buildFieldControl({ root: "女性角色", entity: F1, field: "债务", meta: m, value: list, intent: "add" });
  assert.equal(byAttr(addOnly.el, "data-gp-ref").length, 0);
  setVal(input(addOnly.el, "内容"), `${P}债丙`);
  setVal(input(addOnly.el, "性质"), "帮助");
  assert.deepEqual(addOnly.collect().ops.map((o) => [o.segs[3], o.value, o.item.id]), [["内容", `${P}债丙`, "u1"], ["性质", "帮助", "u1"]]);
});

test("控件:在场状态下拉、枚举待核对首项不可保存、时间失焦归一与'用正文时间轴时刻'、持有金钱的增减、档案标签", () => {
  const pres = C.buildFieldControl({ root: "女性角色", entity: F1, field: "在场追踪", meta: meta("女性角色", "在场追踪"), value: { 状态: "在场", 上次在场时间: "0001/01/01 00:00" } });
  assert.ok(pres.el.textContent.includes("上次在场时间:0001/01/01 00:00"));
  setVal(input(pres.el, "presence"), "永久退场");
  assert.deepEqual(pres.collect().ops.map((o) => [o.segs.slice(2).join("."), o.value]), [["在场追踪.状态", "永久退场"]]);
  const atmo = C.buildFieldControl({ root: "世界", field: "氛围标签", meta: meta("世界", "氛围标签"), value: `${P}怪值` });
  const sel = input(atmo.el, "enum");
  assert.equal(sel.value, C.ENUM_KEEP);
  assert.equal(findAll(sel, (n) => n.localName === "option")[0].textContent, `${P}怪值(待核对)`);
  const keep = atmo.collect();
  assert.equal(keep.ops.length, 0);
  assert.ok(keep.hint);
  const time = C.buildFieldControl({ root: "世界", field: "时间", meta: meta("世界", "时间"), value: "0001/01/01 00:00", timelineTime: "0001/01/01 08:30" });
  const tin = input(time.el, "time");
  tin.value = "０００１-２-３ ４:５";
  tin.dispatchEvent({ type: "blur" });
  assert.equal(tin.value, "0001/02/03 04:05");
  entry(time.el, "use-timeline").click();
  assert.equal(tin.value, "0001/01/01 08:30");
  assert.deepEqual(time.collect().ops.map((o) => o.value), ["0001/01/01 08:30"]);
  const money = C.buildFieldControl({ root: "_user", field: "持有金钱", meta: meta("_user", "持有金钱"), value: 100 });
  setVal(input(money.el, "sub"), "40");
  assert.deepEqual(money.collect().ops.map((o) => [o.kind, o.value]), [["sub", 40]]);
  const text = C.buildFieldControl({ root: "_user", field: "持有金钱", meta: meta("_user", "持有金钱"), value: `${P}若干` });
  assert.equal(byAttr(text.el, "data-gp-input", "add").length, 0, "当前值不是纯数字时没有增减");
  const sheetMeta = getModuleDef("角色档案").openField;
  const sheet = C.buildFieldControl({ root: "角色档案", entity: F1, field: "外观", meta: sheetMeta, value: `${P}外观` });
  setVal(input(sheet.el, "text"), "");
  const sr = sheet.collect();
  assert.deepEqual([sr.ops[0].kind, sr.confirms.length], ["del", 1]);
});

test("控件:系统字段与字段表之外的旧字段只读,collect 不产生变更", () => {
  const sys = C.buildFieldControl({ root: "女性角色", entity: F1, field: "在场追踪", sub: "离场时长", meta: meta("女性角色", "在场追踪", "离场时长"), value: `${P}时长` });
  assert.equal(sys.kind, "readonly");
  assert.equal(sys.collect().ops.length, 0);
  // 服饰tag 虽是系统字段,但标了 userEditable(10/6):给普通文本控件
  const tag = C.buildFieldControl({ root: "女性角色", entity: F1, field: "服饰tag", meta: meta("女性角色", "服饰tag"), value: `${P}tag` });
  assert.equal(tag.kind, "text");
  const old = C.buildFieldControl({ root: "女性角色", entity: F1, field: "心理弧线", meta: null, value: `${P}旧` });
  assert.equal(old.kind, "readonly");
});

test("表单:新建角色(组选择、姓名实时校验、在场缺省)、新建行(近期目标锚词、地点簿类型必选)、改名(旧名加入别称)", () => {
  const v = VIEW();
  const ne = C.buildNewEntityForm({ groups: ["女性角色", "男性角色"], defaultGroup: "男性角色", view: v, userNames: ["占位主角"] });
  assert.equal(input(ne.el, "group").value, "男性角色");
  assert.equal(input(ne.el, "presence").value, "在场");
  setVal(input(ne.el, "name"), F1);
  assert.match(byAttr(ne.el, "data-gp-name-check", "1")[0].textContent, /同名角色/);
  assert.match(ne.collect().errors[0], /同名角色/);
  setVal(input(ne.el, "name"), `${P}新人`);
  setVal(input(ne.el, "base"), `${P}设定`);
  assert.deepEqual(ne.collect().ops.map((o) => o.segs.join(".")), [`男性角色.${P}新人.基本设定`, `男性角色.${P}新人.在场追踪.状态`]);

  const goal = C.buildNewRowForm({ module: "近期目标", rows: v.近期目标 });
  setVal(input(goal.el, "key"), `${P}新目标`);
  setVal(input(goal.el, "目标"), `${P}结果`);
  assert.match(goal.collect().errors.join(), /至少填一个锚词/);
  setVal(input(goal.el, "锚词:1"), "锚词乙");
  assert.deepEqual(goal.collect().ops.map((o) => [o.kind, o.segs[2], o.value]), [["set", "目标", `${P}结果`], ["add", "锚词", "锚词乙"]]);

  const place = C.buildNewRowForm({ module: "地点簿", rows: v.地点簿 });
  setVal(input(place.el, "key"), `${P}新地点`);
  assert.match(place.collect().errors.join(), /类型必选/);
  assert.equal(input(place.el, "重要度").value, "普通");
  setVal(input(place.el, "类型"), "学府");
  assert.deepEqual(place.collect().ops.map((o) => [o.segs[2], o.value]), [["类型", "学府"], ["重要度", "普通"]]);

  const fac = C.buildNewRowForm({ module: "势力簿" });
  assert.equal(input(fac.el, "状态").value, "存续");

  const rn = C.buildRenameForm({ root: "女性角色", from: F1, addAliasDefault: true, view: v });
  assert.equal(input(rn.el, "alias").checked, true);
  setVal(input(rn.el, "name"), `${P}改后`);
  assert.deepEqual(rn.collect().ops[0].value, { to: `${P}改后`, addAlias: true });
  check(input(rn.el, "alias"), false);
  assert.equal(rn.collect().ops[0].value.addAlias, false);
  const rr = C.buildRenameForm({ root: "地点簿", from: "占位地点", view: v });
  assert.equal(byAttr(rr.el, "data-gp-input", "alias").length, 0, "簿册行没有别称");
});

test("条目编辑器:角色各字段一批提交(系统字段不给控件、NSFW 收进折叠、tolerated 只在有值时出现)", () => {
  const entryVal = { 别称: [`${P}称呼`], 基本设定: `${P}设定`, 在场追踪: { 状态: "在场" }, 服饰tag: `${P}tag`, 人情债: `${P}人情债`, NSFW癖好: `${P}癖好` };
  const ed = C.buildEntityEditor({ group: "女性角色", name: F1, entry: entryVal });
  assert.equal(byAttr(ed.el, "data-gp-field", "服饰tag").length, 0);
  assert.equal(byAttr(ed.el, "data-gp-field", "别称").length, 0, "别称 是系统字段,不给控件");
  assert.ok(findAll(ed.el, (n) => n.localName === "details").length === 1);
  setVal(input(fieldBox(ed.el, "基本设定"), "text"), `${P}设定改`);
  setVal(input(fieldBox(ed.el, "在场追踪"), "presence"), "离场");
  setVal(input(fieldBox(ed.el, "穿着"), "text"), `${P}穿着`);
  const r = ed.collect();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.ops.map((o) => o.segs.slice(2).join(".")), ["基本设定", "在场追踪.状态", "穿着"]);
  const male = C.buildEntityEditor({ group: "男性角色", name: "占位男甲", entry: { 基本设定: `${P}设定` } });
  assert.equal(byAttr(male.el, "data-gp-field", "人情债").length, 0, "男性的 tolerated 字段没有值时不出现");
  assert.equal(byAttr(male.el, "data-gp-field", "NSFW癖好").length, 0, "女性专有字段不出现");
  const male2 = C.buildEntityEditor({ group: "男性角色", name: "占位男甲", entry: { 人情债: `${P}人情债` } });
  assert.equal(byAttr(male2.el, "data-gp-field", "人情债").length, 1);
  const row = C.buildRowEditor({ module: "地点簿", key: "占位地点", row: { 类型: "居所" } });
  setVal(input(fieldBox(row.el, "描述"), "text"), `${P}描述`);
  assert.deepEqual(row.collect().ops.map((o) => [o.segs[2], o.value]), [["描述", `${P}描述`]]);
  const sheet = C.buildSheetEditor({ name: F1, sheet: { 外观: `${P}外观` }, intent: "add" });
  setVal(input(sheet.el, "label"), "DNA");
  setVal(byAttr(sheet.el, "data-gp-edit", "new_label")[0] && input(byAttr(sheet.el, "data-gp-edit", "new_label")[0], "text"), `${P}DNA`);
  assert.deepEqual(sheet.collect().ops.map((o) => o.segs.join(".")), [`角色档案.${F1}.DNA`]);
});

test("只校验改过的值:没动的旧值即使超长、写法不对(旧数据)也不挡住同一批里别的改动", () => {
  const longAlias = "字".repeat(36);
  const legacyDebt = { 内容: "字".repeat(320), 方向: `${P}旧写法`, 性质: "金钱" };
  const entryVal = { 别称: [longAlias], 身体状态: "字".repeat(1100), 债务: [legacyDebt], 在场追踪: { 状态: "在场" } };
  const ed = C.buildEntityEditor({ group: "女性角色", name: F1, entry: entryVal });
  assert.deepEqual(ed.collect().errors, [], "什么都没改:没有错误");
  setVal(input(fieldBox(ed.el, "位置与活动"), "text"), `${P}位置`);
  const debtCard = byAttr(fieldBox(ed.el, "债务"), "data-gp-ref")[0];
  assert.equal(input(debtCard, "subject").value, "", "旧方向不是 主体_to_对象,两格为空");
  setVal(input(debtCard, "性质"), "恩情");
  const r = ed.collect();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.ops.map((o) => o.segs.slice(2).join(".")), ["位置与活动", "债务.性质"]);
  // 真的改了才校验
  setVal(input(debtCard, "内容"), "字".repeat(301));
  assert.match(ed.collect().errors.join(), /不超过 300 字/);
  setVal(input(fieldBox(ed.el, "身体状态"), "text"), "字".repeat(1001));
  assert.match(ed.collect().errors.join(), /不超过 1000 字/);
  assert.equal(C.encodeTime({ segs: ["世界", "时间"], oldValue: `${P}某年某月`, text: `${P}某年某月` }).unchanged, true, "历法卡的旧时间没改不校验");
  assert.equal(C.encodeSheetLabel({ name: F1, label: "外观", oldValue: "字".repeat(2100), text: "字".repeat(2100) }).unchanged, true);
  assert.equal(C.encodeAppend({ segs: [...W, "衣柜"], meta: meta("女性角色", "衣柜"), oldValue: "字".repeat(4100), mode: "full", text: "字".repeat(4100) }).unchanged, true);
});

test("草稿:表单快照含动态新增行,恢复时先建行再填值", () => {
  const list = [`${P}设定甲`];
  const f1 = C.createForm();
  const a = C.buildFieldControl({ root: "世界", field: "规则设定", meta: meta("世界", "规则设定"), value: list, form: f1, key: "v" });
  setVal(input(a.el, "new:0"), `${P}新一`);
  entry(a.el, "list-more").click();
  setVal(input(a.el, "new:1"), `${P}新二`);
  const snap = JSON.parse(JSON.stringify(f1.snapshot()));
  const f2 = C.createForm();
  const b = C.buildFieldControl({ root: "世界", field: "规则设定", meta: meta("世界", "规则设定"), value: list, form: f2, key: "v" });
  f2.restore(snap);
  assert.equal(input(b.el, "new:1").value, `${P}新二`);
  assert.deepEqual(b.collect().ops.map((o) => o.value), [`${P}新一`, `${P}新二`]);
  assert.deepEqual(htmlWrites, []);
});

test("概览控件:不超过 40 字,换行折成空格;相同不写", () => {
  const b = C.buildBriefControl({ value: `${P}概览` });
  assert.equal(b.collect().extra, null);
  setVal(input(b.el, "brief"), `${P}第一句\n${P}第二句`);
  assert.equal(b.collect().extra.brief, `${P}第一句 ${P}第二句`);
  setVal(input(b.el, "brief"), "字".repeat(41));
  assert.match(b.collect().errors[0], /40 字/);
});

// ================================================================== 核验修复(第 1 轮)补充

test("行键与改名的「」不成对拒收(新建簿册行、簿册行改名、角色改名);成对的放行", () => {
  assert.match(C.validateRowKey("「占位", { module: "地点簿" }), /「」/);
  assert.match(C.validateRowKey("占位」", { module: "势力簿" }), /「」/);
  assert.equal(C.validateRowKey("「占位」", { module: "地点簿" }), null);
  assert.match(C.encodeNewRow({ module: "近期目标", key: "占位「行", fields: { 目标: "x", 锚词: ["锚词甲"] } }).errors.join(), /「」/);
  const v = VIEW();
  assert.match(C.encodeRename({ root: "地点簿", from: "占位地点", to: "新「地点", view: v }).errors[0], /「」/);
  assert.match(C.encodeRename({ root: "女性角色", from: F1, to: "新」名", view: v }).errors[0], /「」/);
  assert.equal(C.encodeRename({ root: "女性角色", from: F1, to: "「新名」", view: v }).errors.length, 0);
});

test("旧方向拆成两格:按 _to_ 拆并去掉两侧空白(一侧超过 20 字的也拆得开),与旧方向同一写法算没改;箭头写法不拆,重填即写成 主体_to_对象", () => {
  assert.deepEqual(C.splitToPair(`${F1} _to_ user`), { ok: true, subject: F1, object: "user", raw: `${F1} _to_ user` });
  assert.deepEqual(C.splitToPair(`${F1} → user`), { ok: false, subject: "", object: "", raw: `${F1} → user` });
  const long = "长".repeat(22);
  assert.deepEqual([C.splitToPair(`${long}_to_user`).subject, C.splitToPair(`${long}_to_user`).object], [long, "user"]);
  assert.equal(C.samePair(`${F1} _to_ user`, ` ${F1} `, "user"), true);
  assert.equal(C.samePair(`${long}_to_user`, long, "user"), true);
  assert.equal(C.samePair(`${F1} → user`, F1, "user"), false, "箭头写法照着重填一遍就是要改写成规范写法");
  assert.equal(C.samePair(`${F1}_to_user`, "user", F1), false);
  const arrow = [{ 内容: `${P}欠物`, 方向: `${F1} → user` }];
  const ar = C.encodeDebt({ listSegs: [...W, "债务"], meta: meta("女性角色", "债务"), list: arrow, edits: [{ ref: itemRefs(arrow)[0].ref, subs: { 方向: { subject: F1, object: "user" } } }] });
  assert.deepEqual(ar.ops.map((o) => [o.segs.at(-1), o.value]), [["方向", `${F1}_to_user`]]);
  const m = meta("女性角色", "债务");
  const list = [
    { 内容: `${P}欠钱`, 方向: `${F1} _to_ user`, 性质: "金钱" },
    { 内容: `${P}欠情`, 方向: `${long}_to_user`, 性质: "恩情" },
  ];
  const refs = itemRefs(list);
  // 两格照旧(去了空白)、另一项一侧超过 20 字:都不产出变更、不做校验
  const r = C.encodeDebt({
    listSegs: [...W, "债务"],
    meta: m,
    list,
    edits: [
      { ref: refs[0].ref, subs: { 方向: { subject: F1, object: "user" } } },
      { ref: refs[1].ref, subs: { 方向: { subject: long, object: "user" }, 内容: `${P}欠情` } },
    ],
  });
  assert.deepEqual([r.ops.length, r.errors], [0, []]);
  // 真改了才校验
  assert.match(C.encodeDebt({ listSegs: [...W, "债务"], meta: m, list, edits: [{ ref: refs[1].ref, subs: { 方向: { subject: long, object: F1 } } }] }).errors[0], /20 字/);
});

test("条目编辑器:旧方向两侧带空白、写成箭头、一侧超过 20 字,旧写法的字符串或空的债务项,空的列表项——什么都没改时没有变更也没有错误;只改基本设定只有一条变更", () => {
  const long = "长".repeat(22);
  const entryVal = {
    基本设定: `${P}设定`,
    在场追踪: { 状态: "出场" },
    别称: [null, `${P}别称`, { 占位键: 1 }],
    债务: [
      { 内容: `${P}欠钱`, 方向: `${F1} _to_ user`, 性质: "借款(大额)", 发生时间: "0001/01/01 00:00" },
      `${P}一顿饭`,
      null,
      { 内容: `${P}欠情`, 方向: `${long}_to_user`, 性质: "恩情" },
      { 内容: `${P}欠物`, 方向: `${F1} → user` },
    ],
  };
  const ed = C.buildEntityEditor({ group: "女性角色", name: F1, entry: entryVal });
  const r0 = ed.collect();
  assert.deepEqual([r0.ops.map((o) => o.segs.join(".")), r0.errors], [[], []]);
  const debtBox = fieldBox(ed.el, "债务");
  assert.equal(byAttr(debtBox, "data-gp-legacy", "1").length, 2, "字符串项与空项只显示原文,只能删除");
  const arrowCard = byAttr(debtBox, "data-gp-ref", itemRefs(entryVal.债务)[4].ref)[0];
  assert.deepEqual([input(arrowCard, "subject").value, input(arrowCard, "object").value], ["", ""], "箭头写法认不出:两格留空");
  assert.ok(arrowCard.textContent.includes("请重填"));
  setVal(input(fieldBox(ed.el, "基本设定"), "text"), `${P}新设定`);
  const r1 = ed.collect();
  assert.deepEqual([r1.ops.map((o) => o.segs.join(".")), r1.errors], [[`女性角色.${F1}.基本设定`], []]);
  // 箭头写法重填:写成 主体_to_对象(同一批里内容也改了,两处都写)
  setVal(input(arrowCard, "subject"), F1);
  setVal(input(arrowCard, "object"), "user");
  setVal(input(arrowCard, "内容"), `${P}欠物改`);
  assert.deepEqual(
    ed.collect().ops.filter((o) => o.item).map((o) => [o.segs.at(-1), o.value]),
    [
      ["内容", `${P}欠物改`],
      ["方向", `${F1}_to_user`],
    ],
  );
  // 删掉字符串项:照常是带 t 项标记的 del
  const legacyRef = itemRefs(entryVal.债务)[1].ref;
  check(input(debtBox, `del:${legacyRef}`));
  const r2 = ed.collect();
  assert.deepEqual(r2.ops.filter((o) => o.kind === "del").map((o) => o.item.id), [legacyRef]);
  // 纯编码:给字符串项填了内容才报错
  assert.equal(C.encodeDebt({ listSegs: [...W, "债务"], meta: meta("女性角色", "债务"), list: entryVal.债务, edits: [{ ref: legacyRef, subs: { 内容: "", 方向: { subject: "", object: "" }, 性质: "" } }] }).errors.length, 0);
  assert.match(C.encodeDebt({ listSegs: [...W, "债务"], meta: meta("女性角色", "债务"), list: entryVal.债务, edits: [{ ref: legacyRef, subs: { 内容: `${P}改` } }] }).errors[0], /旧写法/);
  // 空列表项:没动时不报"不能为空"
  assert.equal(C.encodeListText({ listSegs: [...W, "别称"], meta: meta("女性角色", "别称"), list: entryVal.别称, edits: [{ ref: itemRefs(entryVal.别称)[0].ref, text: "" }] }).errors.length, 0);
});

test("浏览器单行输入框会剥掉换行:预填读回的值与旧值不同也不算改动(列表项、债务内容)", () => {
  stripInputNewlines = true;
  try {
    const list = [`${P}甲\n${P}乙`, `${P}丙`];
    const ctl = C.buildFieldControl({ root: "世界", field: "环境设定", meta: meta("世界", "环境设定"), value: list });
    assert.equal(input(ctl.el, `item:${itemRefs(list)[0].ref}`).value, `${P}甲${P}乙`);
    assert.deepEqual(ctl.collect().ops, []);
    const debts = [{ 内容: `${P}欠\n${P}钱`, 方向: `${F1}_to_user`, 性质: "金钱" }];
    const dc = C.buildFieldControl({ root: "女性角色", entity: F1, field: "债务", meta: meta("女性角色", "债务"), value: debts });
    assert.deepEqual(dc.collect().ops, []);
    // 真改了照常出变更
    setVal(input(ctl.el, `item:${itemRefs(list)[1].ref}`), `${P}丙改`);
    assert.deepEqual(ctl.collect().ops.map((o) => [o.kind, o.value]), [["set", `${P}丙改`]]);
  } finally {
    stripInputNewlines = false;
  }
});

test("近期目标旧行的锚词(4 个、长度不合、空):只改目标或进展能提交;锚词确有增删改时才核对,新增后超过 3 个才拦,删到没有有效锚词才拦", () => {
  const four = ["锚词甲", "锚词乙", "锚词丙", "锚词丁"];
  const row = C.buildRowEditor({ module: "近期目标", key: "占位行", row: { 目标: `${P}目标`, 进展: `${P}进展`, 锚词: four } });
  setVal(input(fieldBox(row.el, "进展"), "text"), `${P}新进展`);
  const r = row.collect();
  assert.deepEqual([r.errors, r.ops.map((o) => o.segs[2])], [[], ["进展"]]);
  const bad = C.buildRowEditor({ module: "近期目标", key: "占位行二", row: { 目标: `${P}目标`, 锚词: ["一"] } });
  setVal(input(fieldBox(bad.el, "目标"), "text"), `${P}新目标`);
  assert.deepEqual(bad.collect().errors, []);
  const none = C.buildRowEditor({ module: "近期目标", key: "占位行三", row: { 目标: `${P}目标`, 锚词: null } });
  setVal(input(fieldBox(none.el, "目标"), "text"), `${P}新目标`);
  assert.deepEqual(none.collect().errors, []);
  const ls = ["近期目标", "占位行", "锚词"];
  const m = meta("近期目标", "锚词");
  const refs = itemRefs(four);
  assert.deepEqual(C.encodeListText({ listSegs: ls, meta: m, list: four, edits: [{ ref: refs[0].ref, text: "锚词戊" }] }).errors, [], "改一项不增项数");
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list: four, adds: ["锚词己"] }).errors.join(), /至多 3 个/);
  assert.match(C.encodeListText({ listSegs: ls, meta: m, list: ["一", "锚词甲"], deletes: [itemRefs(["一", "锚词甲"])[1].ref] }).errors.join(), /至少保留一个/);
});

test("autoLockMetaOps(skipDefaults):新建角色、新建行表单缺省的在场、存续、普通不锁;用户填的基本设定、类型、非缺省的状态照锁", () => {
  const ne = C.encodeNewEntity({ group: "女性角色", name: `${P}新人`, base: `${P}设定`, presence: "在场", view: {}, userNames: [] });
  assert.deepEqual(C.autoLockMetaOps(ne.ops, { skipDefaults: true }).map((x) => x.k), [`女性角色.${P}新人.基本设定`]);
  assert.deepEqual(C.autoLockMetaOps(ne.ops).map((x) => x.k), [`女性角色.${P}新人.基本设定`, `女性角色.${P}新人.在场追踪.状态`], "不跳过时照旧全锁");
  const gone = C.encodeNewEntity({ group: "男性角色", name: `${P}新人二`, presence: "离场", view: {}, userNames: [] });
  assert.deepEqual(C.autoLockMetaOps(gone.ops, { skipDefaults: true }).map((x) => x.k), [`男性角色.${P}新人二.在场追踪.状态`]);
  const fac = C.encodeNewRow({ module: "势力簿", key: `${P}新势力`, fields: { 描述: `${P}描述` } });
  assert.deepEqual(C.autoLockMetaOps(fac.ops, { skipDefaults: true }).map((x) => x.k), [`势力簿.${P}新势力.描述`]);
  const place = C.encodeNewRow({ module: "地点簿", key: `${P}新地点`, fields: { 类型: "自然" } });
  assert.deepEqual(C.autoLockMetaOps(place.ops, { skipDefaults: true }).map((x) => x.k), [`地点簿.${P}新地点.类型`]);
});

test("整列编码的 extra:final 为改后的整列(改过的取新值、没动的保留原值、新增接在后面),itemNew 为改过的项;债务并入改动的子字段,发生时间原样", () => {
  const list = [`${P}甲`, { 占位键: 1 }, `${P}丙`];
  const refs = itemRefs(list);
  const r = C.encodeListText({ listSegs: ["世界", "环境设定"], meta: meta("世界", "环境设定"), list, edits: [{ ref: refs[2].ref, text: `${P}丙改` }], deletes: [refs[0].ref], adds: [`${P}丁`] });
  assert.deepEqual(r.extra.final, [{ 占位键: 1 }, `${P}丙改`, `${P}丁`]);
  assert.deepEqual(r.extra.itemNew, { [refs[2].ref]: `${P}丙改` });
  assert.equal(r.extra.deleteAll, false);
  const all = C.encodeListText({ listSegs: ["世界", "环境设定"], meta: meta("世界", "环境设定"), list, deleteAll: true });
  assert.deepEqual([all.extra.deleteAll, all.extra.final], [true, null]);
  const debts = [{ 内容: `${P}欠`, 方向: `${F1}_to_user`, 性质: "金钱", 发生时间: "0001/01/01 00:00" }];
  const dref = itemRefs(debts)[0].ref;
  const d = C.encodeDebt({ listSegs: [...W, "债务"], meta: meta("女性角色", "债务"), list: debts, edits: [{ ref: dref, subs: { 内容: `${P}欠改` } }], adds: [{ 内容: `${P}新债`, 方向: { subject: "user", object: F1 } }] });
  assert.deepEqual(d.extra.itemNew[dref], { 内容: `${P}欠改`, 方向: `${F1}_to_user`, 性质: "金钱", 发生时间: "0001/01/01 00:00" });
  assert.deepEqual(d.extra.final, [d.extra.itemNew[dref], { 内容: `${P}新债`, 方向: `user_to_${F1}` }]);
});

test("向后传播的值编辑器:没动时 unchanged;列表项可勾'删除这一项'(新值 null);债务项旧方向一侧超长、没动时不校验,只改内容时其余子字段原样", () => {
  const text = C.buildValueEditor({ meta: meta("世界", "天气"), value: `${P}晴[0001/01/01 00:00]` });
  assert.equal(text.read().unchanged, true, "时效尾戳不进编辑框,也不算改动");
  setVal(input(text.el, "text"), `${P}雨`);
  assert.deepEqual(text.read(), { ok: true, value: `${P}雨`, unchanged: false });
  const item = C.buildValueEditor({ meta: meta("世界", "环境设定"), value: `${P}设定`, item: true });
  setVal(input(item.el, "text"), "");
  assert.equal(item.read().ok, false);
  check(input(item.el, "del"));
  assert.deepEqual(item.read(), { ok: true, value: null, unchanged: false });
  const long = "长".repeat(22);
  const old = { 内容: `${P}欠`, 方向: `${long}_to_user`, 性质: "金钱", 发生时间: "0001/01/01 00:00" };
  const debt = C.buildValueEditor({ meta: meta("女性角色", "债务"), value: old, item: true, entityName: F1 });
  assert.equal(debt.read().unchanged, true);
  setVal(input(debt.el, "内容"), `${P}欠改`);
  assert.deepEqual(debt.read(), { ok: true, value: { ...old, 内容: `${P}欠改` }, unchanged: false });
  const en = C.buildValueEditor({ meta: meta("地点簿", "重要度"), value: "普通" });
  assert.equal(en.read().unchanged, true);
  setVal(input(en.el, "enum"), "核心");
  assert.deepEqual(en.read(), { ok: true, value: "核心", unchanged: false });
});
