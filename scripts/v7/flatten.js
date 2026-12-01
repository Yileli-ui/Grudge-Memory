// v7 变更行的两个非模型来源:
// - flattenJsonDelta:把守门通过的 JSON 增量(旧格式输出、GC 输出)展平为变更行(D2 十);
// - diffToOps:把两份业务视图的差异算成变更行(YAML 编辑器、楼层管理器、开场白预设、GC 结果框手改,D2 十一)。
// 两者都只产出 ParsedOp,权限、值归一、应用全部交给引擎。纯函数,不碰 window、DOM 与 SillyTavern。
// 接口约定:
// - flattenJsonDelta 的返回数组带一个不可枚举的 .notes(不计丢弃的注释,码见 FLATTEN_NOTE_CODES)。
//   返回数组的 .notes 必须在任何拷贝之前读取:展开、slice、filter、map 出来的新数组都不带它。
// - 路径段(根、条目名、字段名、子字段名)含不成对「」时编码读不回原样(见 paths.js hasUnpairedQuote),
//   这类变更只生成一条、不再下钻,并带 flags.invalid = "bad_path",由引擎在路径解析阶段按该码丢弃。
import { CORE_ROOTS, MODULE_ROOTS, isPlainObject, stableJson } from "../status_roots.js";
import { isSystemRootKey } from "../utils.js";
import { encodePathKey, hasUnpairedQuote, itemRefs, itemToken } from "./paths.js";
import { ALL_DEFS, getFieldMeta as registryFieldMeta, isOpenLabel, isSystemField } from "./registry.js";

// flattenJsonDelta 返回数组 .notes 的注释码与中文名(D0 五(九) 注释类)
export const FLATTEN_NOTE_CODES = Object.freeze({
  system_sub_ignored: "系统子字段已忽略",
});

// ---- 字段元数据 ----
// 来源是 registry.js:调用方传入的有效注册表(buildEffectiveRegistry 的结果,{defs:{<根>: ModuleDef}},卡上
// 配置已生效)优先;没传或缺某个根时取 registry.js 的代码缺省定义 ALL_DEFS。系统字段的判定口径是
// registry.isSystemField(D1),角色档案的开放标签是 registry.isOpenLabel,这里都不另写一份。
const ROOT_ORDER = [...CORE_ROOTS, ...MODULE_ROOTS];
const CHAR_ROOTS = ["女性角色", "男性角色"];
const SHEET_ROOT = "角色档案";

function normalizeDefs(defs) {
  if (Array.isArray(defs)) {
    const out = {};
    for (const d of defs) if (d && typeof d.name === "string") out[d.name] = d;
    return out;
  }
  return isPlainObject(defs) ? defs : {};
}

// 字段元数据的统一读取口:有效注册表优先,缺的根取 registry.js 的代码缺省定义
function metaSource(registry) {
  const defs = normalizeDefs(registry?.defs);
  const lookup =
    typeof registry?.getFieldMeta === "function" ? registry.getFieldMeta.bind(registry) : registryFieldMeta;
  // 一律走 hasOwn:constructor 这类名字不能取到原型上的东西
  const def = (root) =>
    (Object.hasOwn(defs, root) ? defs[root] : Object.hasOwn(ALL_DEFS, root) ? ALL_DEFS[root] : null) || null;
  const rootOrder = [...Object.keys(defs), ...ROOT_ORDER.filter((r) => !Object.hasOwn(defs, r))];
  const isOpen = (root) => {
    const d = def(root);
    return !d || root === SHEET_ROOT || d.kind === "compat" || !isPlainObject(d.fields);
  };
  const tolerated = (root) => {
    const t = def(root)?.tolerated;
    return Array.isArray(t) ? t : [];
  };
  const field = (root, name) => {
    if (lookup) {
      const m = lookup(root, CHAR_ROOTS.includes(root) ? root : null, name);
      if (m) return m;
    }
    const d = def(root);
    if (d && isPlainObject(d.fields) && Object.hasOwn(d.fields, name)) return d.fields[name];
    if (d && isPlainObject(d.toleratedMeta) && Object.hasOwn(d.toleratedMeta, name)) return d.toleratedMeta[name];
    // 男性角色容忍的字段沿用女性角色同名字段的元数据
    if (tolerated(root).includes(name)) return field("女性角色", name);
    // 角色档案的开放标签
    if (d && isPlainObject(d.openField) && isOpenLabel(name)) return d.openField;
    return null;
  };
  return {
    rootOrder,
    kind: (root) => def(root)?.kind ?? null,
    isDict: (root) => def(root)?.kind === "entity_dict",
    // 注册表给出 viewOrder(含容忍字段的原位)时按它,否则字段表键序在前、容忍字段在后
    fieldOrder: (root) => {
      const d = def(root);
      if (!d || !isPlainObject(d.fields)) return [];
      const base = Array.isArray(d.viewOrder) ? d.viewOrder : Object.keys(d.fields);
      return [...base, ...tolerated(root).filter((t) => !base.includes(t))];
    },
    field,
    sub: (root, name, subName) => {
      const m = field(root, name);
      return m && isPlainObject(m.sub) && Object.hasOwn(m.sub, subName) ? m.sub[subName] : null;
    },
    subOrder: (root, name) => {
      const m = field(root, name);
      return m && isPlainObject(m.sub) ? Object.keys(m.sub) : [];
    },
    // 注册表判定为隐藏的字段:下划线键、字段表与容忍表之外的旧字段(含英文漂移键)
    isHiddenField: (root, name) => {
      if (String(name).startsWith("_")) return true;
      if (root === SHEET_ROOT) return !isOpenLabel(name);
      if (isOpen(root)) return false;
      return !field(root, name);
    },
    isKnownRoot: (root) => !!def(root),
  };
}

// 系统字段只由代码写;世界.时间 虽是派生字段,模型与 GC 仍可写,不算在内(registry.isSystemField 的口径)
function isSystemMeta(meta) {
  return isSystemField(meta);
}

function present(v) {
  return v !== undefined && v !== null;
}

function sameValue(a, b) {
  return stableJson(a) === stableJson(b);
}

function isScalar(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function makeOp(kind, segs, value, source, item = null, raw = "", invalid = null) {
  const flags = invalid ? { invalid } : {};
  return { kind, segs: [...segs], item, value, line: 0, raw, source, flags };
}

// 整值写法:null 删除,标量覆盖,其余整值替换
function wholeKind(value) {
  return value === null ? "del" : isScalar(value) ? "set" : "put";
}

// notes 挂在返回数组上(不可枚举),返回值仍是 ParsedOp[]
function withNotes(ops, notes) {
  Object.defineProperty(ops, "notes", { value: notes, enumerable: false });
  return ops;
}

// ---- JSON 增量展平(D2 十)----

// 持有金钱这类字段的 "+100" "-50":转为追加或减少,值只留数字部分
const SIGNED_NUMBER = /^([+＋]|[-－−])\s*([0-9０-９][0-9０-９,，]*(?:[.．][0-9０-９]+)?)$/;

// updates 为 parseAndGuardStatusDelta 通过后的增量(根已归一,系统根、未启用模块、受保护字段的 null 已剥)。
// base 暂不参与展平:条目是否存在、字段类型是否相符都由引擎判定。
export function flattenJsonDelta(updates, { base = null, registry = null, source = "模型" } = {}) {
  void base;
  const src = metaSource(registry);
  const ops = [];
  const notes = [];
  if (!isPlainObject(updates)) return withNotes(ops, notes);

  const emit = (kind, segs, value, invalid = null) => {
    ops.push(makeOp(kind, segs, value, source, null, "json:" + encodePathKey(segs), invalid));
  };
  // 末段含不成对「」:整值生成一条交引擎按 bad_path 丢弃,不再下钻(一个坏条目名只记一条)
  const rejectBadSeg = (segs, value) => {
    if (!hasUnpairedQuote(segs[segs.length - 1])) return false;
    emit(wholeKind(value), segs, value, "bad_path");
    return true;
  };
  const noteSystem = (segs) => {
    const code = "system_sub_ignored";
    notes.push({ code, note: FLATTEN_NOTE_CODES[code], path: encodePathKey(segs) });
  };

  // 列表对象的各项去掉系统子字段(发生时间等由代码派生)
  const stripItemSystem = (root, name, list, segs) => {
    let stripped = false;
    const out = list.map((it) => {
      if (!isPlainObject(it)) return it;
      const copy = {};
      for (const [k, v] of Object.entries(it)) {
        if (isSystemMeta(src.sub(root, name, k))) {
          stripped = true;
          continue;
        }
        copy[k] = v;
      }
      return copy;
    });
    if (stripped) noteSystem(segs);
    return out;
  };

  const flattenField = (root, prefix, name, value) => {
    const segs = [...prefix, name];
    if (rejectBadSeg(segs, value)) return;
    const meta = src.field(root, name);
    if (isSystemMeta(meta)) {
      noteSystem(segs);
      return;
    }
    if (value === null) return emit("del", segs, null);
    if (meta?.type === "obj" && isPlainObject(value)) {
      for (const [subName, subValue] of Object.entries(value)) {
        const subSegs = [...segs, subName];
        if (rejectBadSeg(subSegs, subValue)) continue;
        if (isSystemMeta(src.sub(root, name, subName))) {
          noteSystem(subSegs);
          continue;
        }
        if (subValue === null) emit("del", subSegs, null);
        else if (isScalar(subValue)) emit("set", subSegs, subValue);
        else emit("put", subSegs, subValue);
      }
      return;
    }
    if (Array.isArray(value)) {
      const v = meta?.type === "list_obj" ? stripItemSystem(root, name, value, segs) : value;
      return emit("put", segs, v);
    }
    if (isPlainObject(value)) return emit("put", segs, value);
    if (meta?.type === "number_or_text" && typeof value === "string") {
      const m = SIGNED_NUMBER.exec(value.trim());
      if (m) return emit(/[+＋]/.test(m[1]) ? "add" : "sub", segs, m[2]);
    }
    emit("set", segs, value);
  };

  const flattenFields = (root, prefix, obj) => {
    for (const [name, value] of Object.entries(obj)) flattenField(root, prefix, name, value);
  };

  for (const [root, value] of Object.entries(updates)) {
    if (rejectBadSeg([root], value)) continue;
    if (value === null) {
      emit("del", [root], null);
      continue;
    }
    if (!isPlainObject(value)) {
      // 形态不对的根原样交给引擎,由它记丢弃原因
      emit("put", [root], value);
      continue;
    }
    if (!src.isDict(root)) {
      flattenFields(root, [root], value);
      continue;
    }
    for (const [entry, entryValue] of Object.entries(value)) {
      if (rejectBadSeg([root, entry], entryValue)) continue;
      if (entryValue === null) emit("del", [root, entry], null);
      else if (isPlainObject(entryValue)) flattenFields(root, [root, entry], entryValue);
      else emit("put", [root, entry], entryValue);
    }
  }
  return withNotes(ops, notes);
}

// ---- 快照差分(D2 十一)----

// 注册表顺序在前,其后是新视图独有的键(新视图键序),最后是旧视图独有的键
function orderKeys(regOrder, newObj, oldObj) {
  const out = [];
  const seen = new Set();
  const push = (k) => {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  };
  const has = (o, k) => isPlainObject(o) && Object.hasOwn(o, k);
  for (const k of regOrder) if (has(newObj, k) || has(oldObj, k)) push(k);
  if (isPlainObject(newObj)) Object.keys(newObj).forEach(push);
  if (isPlainObject(oldObj)) Object.keys(oldObj).forEach(push);
  return out;
}

function ownValue(obj, key) {
  return isPlainObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

// 债务 等对象列表按 内容 配对前的归一:全半角与空白差异不算不同
function normContent(item) {
  if (!isPlainObject(item) || !isScalar(item.内容)) return null;
  return String(item.内容).normalize("NFKC").replace(/\s+/g, "");
}

// 两个列表按项身份(token)做多重集合对齐:同值重复项按出现先后配对,多出来的旧项、新项各自返回
function alignByToken(oldList, newList) {
  const oldRefs = itemRefs(oldList);
  const newTokens = newList.map(itemToken);
  const newCount = new Map();
  for (const t of newTokens) newCount.set(t, (newCount.get(t) || 0) + 1);
  const oldCount = new Map();
  for (const r of oldRefs) oldCount.set(r.token, (oldCount.get(r.token) || 0) + 1);

  const oldSeen = new Map();
  const oldLeft = [];
  for (const r of oldRefs) {
    const k = (oldSeen.get(r.token) || 0) + 1;
    oldSeen.set(r.token, k);
    if (k > (newCount.get(r.token) || 0)) oldLeft.push(r);
  }
  const newSeen = new Map();
  const newLeft = [];
  newTokens.forEach((t, index) => {
    const k = (newSeen.get(t) || 0) + 1;
    newSeen.set(t, k);
    if (k > (oldCount.get(t) || 0)) newLeft.push(index);
  });
  return { oldLeft, newLeft };
}

export function diffToOps(
  oldView,
  newView,
  { registry = null, source = "你", excludeRoots = [], scope = "all" } = {},
) {
  const src = metaSource(registry);
  const visible = scope === "visible";
  const exclude = new Set(Array.isArray(excludeRoots) ? excludeRoots : []);
  const ops = [];
  const emit = (kind, segs, value, item = null, invalid = null) =>
    ops.push(makeOp(kind, segs, value, source, item, "", invalid));

  // 两边先去掉系统根
  const clean = (view) => {
    const out = {};
    if (!isPlainObject(view)) return out;
    for (const [k, v] of Object.entries(view)) if (!isSystemRootKey(k)) out[k] = v;
    return out;
  };
  const oldV = clean(oldView);
  const newV = clean(newView);

  // 标量或整值字段:不同就覆盖,新视图没有就删除
  const diffValue = (segs, o, n, item = null, invalid = null) => {
    if (!present(n)) {
      if (present(o)) emit("del", segs, null, item, invalid);
      return;
    }
    if (present(o) && sameValue(o, n)) return;
    emit(isScalar(n) ? "set" : "put", segs, n, item, invalid);
  };
  // 末段含不成对「」:没变化不管;有变化按整值只生成一条交引擎按 bad_path 丢弃,不再下钻
  const rejectBadSeg = (segs, o, n, item = null) => {
    if (!hasUnpairedQuote(segs[segs.length - 1])) return false;
    diffValue(segs, o, n, item, "bad_path");
    return true;
  };

  const diffTextList = (segs, o, n) => {
    const oldList = Array.isArray(o) ? o : [];
    const { oldLeft, newLeft } = alignByToken(oldList, n);
    const item = (ref) => ({ atSeg: segs.length - 1, kind: "t", id: ref });
    for (const r of oldLeft) emit("del", segs, null, item(r.ref));
    for (const i of newLeft) emit("add", segs, n[i]);
  };

  const diffObjList = (root, name, segs, o, n) => {
    const oldList = Array.isArray(o) ? o : [];
    const atSeg = segs.length - 1;
    const { oldLeft, newLeft } = alignByToken(oldList, n);
    // 剩下的新旧项按 内容 配对为同一项
    const pairOf = new Map();
    const newUnpaired = [];
    const oldFree = [...oldLeft];
    for (const ni of newLeft) {
      const key = normContent(n[ni]);
      const at = key === null ? -1 : oldFree.findIndex((r) => normContent(oldList[r.index]) === key);
      if (at < 0) {
        newUnpaired.push(ni);
        continue;
      }
      pairOf.set(oldFree[at].ref, ni);
      oldFree.splice(at, 1);
    }
    const subNames = (a, b) => orderKeys(src.subOrder(root, name), b, a);
    const subSkipped = (subName) =>
      isSystemMeta(src.sub(root, name, subName)) ||
      (visible && (String(subName).startsWith("_") || !src.sub(root, name, subName)));

    for (const r of oldLeft) {
      const mark = { atSeg, kind: "t", id: r.ref };
      if (!pairOf.has(r.ref)) {
        emit("del", segs, null, mark);
        continue;
      }
      const oldItem = oldList[r.index];
      const newItem = n[pairOf.get(r.ref)];
      for (const subName of subNames(oldItem, newItem)) {
        if (subSkipped(subName)) continue;
        const subSegs = [...segs, subName];
        const ov = ownValue(oldItem, subName);
        const nv = ownValue(newItem, subName);
        if (rejectBadSeg(subSegs, ov, nv, mark)) continue;
        diffValue(subSegs, ov, nv, mark);
      }
    }
    let seq = 0;
    for (const ni of newUnpaired) {
      const newItem = n[ni];
      if (!isPlainObject(newItem)) {
        if (present(newItem)) emit("add", segs, newItem);
        continue;
      }
      seq += 1;
      const mark = { atSeg, kind: "new", id: String(seq) };
      for (const subName of subNames(undefined, newItem)) {
        if (subSkipped(subName)) continue;
        const v = newItem[subName];
        if (!present(v)) continue;
        const subSegs = [...segs, subName];
        if (rejectBadSeg(subSegs, undefined, v, mark)) continue;
        emit(isScalar(v) ? "set" : "put", subSegs, v, mark);
      }
    }
  };

  const diffField = (root, prefix, name, o, n) => {
    const segs = [...prefix, name];
    if (rejectBadSeg(segs, o, n)) return;
    const meta = src.field(root, name);
    if (isSystemMeta(meta)) return;
    if (!present(n)) {
      if (present(o)) emit("del", segs, null);
      return;
    }
    const oldFits = (check) => !present(o) || check(o);
    if (meta?.type === "obj" && isPlainObject(n) && oldFits(isPlainObject)) {
      for (const subName of orderKeys(src.subOrder(root, name), n, o)) {
        const subMeta = src.sub(root, name, subName);
        if (isSystemMeta(subMeta)) continue;
        if (visible && (String(subName).startsWith("_") || !subMeta)) continue;
        const subSegs = [...segs, subName];
        const ov = ownValue(o, subName);
        const nv = ownValue(n, subName);
        if (rejectBadSeg(subSegs, ov, nv)) continue;
        diffValue(subSegs, ov, nv);
      }
      return;
    }
    if (meta?.type === "list_text" && Array.isArray(n) && oldFits(Array.isArray)) {
      return diffTextList(segs, o, n);
    }
    if (meta?.type === "list_obj" && Array.isArray(n) && oldFits(Array.isArray)) {
      return diffObjList(root, name, segs, o, n);
    }
    diffValue(segs, o, n);
  };

  const diffFields = (root, prefix, o, n) => {
    for (const name of orderKeys(src.fieldOrder(root), n, o)) {
      if (visible && src.isHiddenField(root, name)) continue;
      diffField(root, prefix, name, ownValue(o, name), ownValue(n, name));
    }
  };

  for (const root of orderKeys(src.rootOrder, newV, oldV)) {
    if (exclude.has(root)) continue;
    if (visible && !src.isKnownRoot(root)) continue;
    const o = ownValue(oldV, root);
    const n = ownValue(newV, root);
    if (rejectBadSeg([root], o, n)) continue;
    if (!present(n)) {
      if (present(o)) emit("del", [root], null);
      continue;
    }
    if (present(o) && sameValue(o, n)) continue;
    if (!isPlainObject(n) || (present(o) && !isPlainObject(o))) {
      emit("put", [root], n);
      continue;
    }
    if (!src.isDict(root)) {
      diffFields(root, [root], o, n);
      continue;
    }
    for (const entry of orderKeys([], n, o)) {
      if (visible && String(entry).startsWith("_")) continue;
      const oe = ownValue(o, entry);
      const ne = ownValue(n, entry);
      if (rejectBadSeg([root, entry], oe, ne)) continue;
      if (!present(ne)) {
        if (present(oe)) emit("del", [root, entry], null);
        continue;
      }
      if (present(oe) && sameValue(oe, ne)) continue;
      if (!isPlainObject(ne) || (present(oe) && !isPlainObject(oe))) {
        emit("put", [root, entry], ne);
        continue;
      }
      diffFields(root, [root, entry], oe, ne);
    }
  }
  return ops;
}
