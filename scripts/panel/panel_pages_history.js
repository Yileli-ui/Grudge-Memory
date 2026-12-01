// 本楼变更、时间线、字段历史三页(D7 七 4、5、6)。
// · 本楼变更:相对血统底座按根与条目分组,每条显示路径、变化类型、前后值(纯文本)与来源;四节丢弃记录、
//   本轮淘汰行(可恢复)、覆盖层冲突(可移除该覆盖)、derive_notes;每条变更可单独撤回。
// · 时间线:跨楼列出楼号、轮次、时间、地点、概览与来源,读数据不读界面,每批 50 条。
// · 字段历史:路径选择器(由当前楼数据生成)与逐楼列表;任一字段的"历史"按钮直接带路径打开。
// 纯渲染函数,无顶层副作用。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import { openPopover as realOpenPopover } from "./panel_popover.js";
import * as PD from "./panel_data.js";
import {
  CHAR_GROUPS,
  COMMIT_LABELS,
  changeLine,
  commitVia,
  confirmDialog,
  editBtn,
  emptyNote,
  ensurePageCss,
  entryOrCommit,
  floorBanners,
  floorRefFor,
  fmtValue,
  iconBtn,
  isBlank,
  makeTarget,
  pageCtx,
  pathLabel,
  rootLabel,
  sectionTitle,
  tag,
  takeHistoryTarget,
  textBtn,
  uiState,
  undoRedo,
  userOp,
} from "./panel_bar.js";
import { META_ROOT, MODULE_ROOTS, isPlainObject } from "../status_roots.js";
import { decodePathKey, encodePathKey, getAt, itemRefs, itemToken } from "../v7/paths.js";
import { getFieldMeta, getModuleDef, isSystemField } from "../v7/registry.js";

const TIMELINE_BATCH = 50;
// 这些来源的变更按操作日志与覆盖层原样撤回;模型、代码的变更以"你"手改改回底座值(D7 七 4)
const USERISH = Object.freeze(["你", "指令", "GC", "重置", "预设"]);
const ROOT_ORDER = Object.freeze(["世界", "_user", ...CHAR_GROUPS, "角色档案", ...MODULE_ROOTS]);

// ================================================================== 本楼变更

function groupKeyOf(k) {
  const d = decodePathKey(String(k));
  const segs = Array.isArray(d?.segs) ? d.segs : [];
  const root = segs[0] ?? "其他";
  const def = getModuleDef(root);
  if (def?.kind === "entity_dict" && segs.length > 1) return `${root} › ${segs[1]}`;
  return root;
}

// 分组键 → 标题(根键换显示名,条目名不动)
function groupTitle(g) {
  const [root, ...rest] = String(g).split(" › ");
  return [rootLabel(root), ...rest].join(" › ");
}

// 路径键是否指向一个列表项本身(项标记在末段,后面没有子路径)
function itemKeyOf(k) {
  const d = decodePathKey(String(k ?? ""));
  return d.item && d.item.atSeg === d.segs.length - 1 && !d.entityOp ? d : null;
}

// 这条日志记录是否写出了 listKey 列表里值的 token 为 tok 的那一项(项键、改后仍在、改后值同 token)
function producedItem(o, listKey, tok) {
  if (!o || o.m || o.ad || typeof o.k !== "string") return false;
  const d = itemKeyOf(o.k);
  return !!d && encodePathKey(d.segs) === listKey && itemToken(o.a) === tok;
}

// 变更行在操作日志里最近一条未撤销的记录 {entry, op}。先按路径键找;列表项的"新增"行的键是按改后值算的
// 项引用,而日志键是改前引用(改值)或 "#add:<首次写入值的 token>"(新增),对不上,再按改后值回查写出这一项的记录
function logOpFor(meta, c) {
  const log = Array.isArray(meta?.oplog) ? meta.oplog : [];
  const d = c?.kind === "add" ? itemKeyOf(c.k) : null;
  const listKey = d ? encodePathKey(d.segs) : null;
  const tok = d ? itemToken(c.after) : null;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (!e || e.undone || e.big || !Array.isArray(e.ops)) continue;
    const op = e.ops.find((o) => o?.k === c?.k) ?? (d ? e.ops.find((o) => producedItem(o, listKey, tok)) : undefined);
    if (op) return { entry: e, op };
  }
  return null;
}

// 变更行的来源。引擎把写入的列表项记在 changes_src 的 "#add:<项值 token>" 键下,按变更行的键(项引用)
// 查不到时 panel_data 记为"未知";这里先按 #add 键补查,再取写出这一项的日志记录的来源
function lineSrc(meta, c) {
  if (c?.src !== "未知" || c.kind !== "add") return c?.src;
  const d = itemKeyOf(c.k);
  if (!d) return c.src;
  const cs = isPlainObject(meta?.changes_src) ? meta.changes_src : {};
  const addKey = encodePathKey(d.segs, { atSeg: d.item.atSeg, kind: "add", id: itemToken(c.after) });
  if (Object.hasOwn(cs, addKey)) return Object.hasOwn(PD.SRC_NAMES, cs[addKey]) ? PD.SRC_NAMES[cs[addKey]] : String(cs[addKey]);
  const hit = logOpFor(meta, c);
  return typeof hit?.entry?.src === "string" && hit.entry.src ? hit.entry.src : c.src;
}

// 值与 value 同 token 的项在列表里的当前引用;没有返回 null
function currentItemRef(list, value) {
  const tok = itemToken(value);
  return itemRefs(list).find((r) => r.token === tok)?.ref ?? null;
}

function scalar(v) {
  return typeof v === "string" || typeof v === "number";
}

// 路径指向的字段元数据(单例区:根.字段.子字段;字典区与簿册:根.条目.字段.子字段)
function fieldMetaOfKey(k) {
  const d = decodePathKey(String(k ?? ""));
  const segs = Array.isArray(d?.segs) ? d.segs : [];
  const def = getModuleDef(segs[0]);
  if (!def) return null;
  const at = def.kind === "entity_dict" ? 2 : 1;
  if (segs.length <= at) return null;
  return getFieldMeta(segs[0], null, segs[at], segs[at + 1] ?? null);
}

// 以"你"手改把该路径改回底座值的变更行;复杂值(对象、整列)不自动撤回
function revertOps(c) {
  const d = decodePathKey(String(c?.k ?? ""));
  if (!Array.isArray(d?.segs) || !d.segs.length || d.entityOp) return null;
  if (d.item) {
    const listSegs = d.segs.slice(0, d.item.atSeg + 1);
    const rest = d.segs.slice(d.item.atSeg + 1);
    if (rest.length) return c.kind === "mod" && scalar(c.before) ? [userOp("set", d.segs, c.before, d.item)] : null;
    if (c.kind === "add") return [userOp("del", listSegs, null, d.item)];
    if (c.kind === "del" && scalar(c.before)) return [userOp("add", listSegs, c.before)];
    return null;
  }
  if (c.kind === "add") return [userOp("del", d.segs)];
  if ((c.kind === "mod" || c.kind === "del") && scalar(c.before)) return [userOp("set", d.segs, c.before)];
  return null;
}

const removeOverlay = (k) => ({ kind: "remove_overlay", k, scope: null, until_round: null });

// 操作日志里一条路径的记录 {k, b, a, bd, ad, ovb} → 只把这一条路径写回旧值的"你"变更 {ops, metaOps};
// 改之前覆盖层没有这条(ovb 为空)时同批 remove_overlay。data 是本楼当前数据。
// 旧值是对象或整列、或本楼已找不到这一项时拼不出逐条变更,返回 null(改走二次确认后整条撤销)。
// 列表项的日志键是改前引用或 "#add:<首次写入值的 token>",而项引用随值改变:改值与新增都按改后值 a 在当前
// 列表里重新定位这一项,不能拿日志键里的项标记去找(引擎找不到项记 item_gone,撤回落空,覆盖层条目却被移除)
function logOpOps(o, data) {
  const d = decodePathKey(String(o?.k ?? ""));
  if (!Array.isArray(d?.segs) || !d.segs.length || d.entityOp) return null;
  if (!o.bd && !scalar(o.b)) return null;
  const drop = o.ovb === null || o.ovb === undefined ? [removeOverlay(o.k)] : [];
  if (!d.item) return { ops: [o.bd ? userOp("del", d.segs) : userOp("set", d.segs, o.b)], metaOps: drop };
  const listSegs = d.segs.slice(0, d.item.atSeg + 1);
  // 项键后还有子路径,或前后都没有(删整列时连带清掉的项条目):日志里没有能单独写回的值
  if (d.segs.length > listSegs.length || (o.bd && o.ad)) return null;
  if (o.ad) {
    // 这一项是这次删掉的 → 以"你"加回。加回会新建 "#add:<旧值 token>" 覆盖层条目;改之前没有覆盖层时
    // 连它一并移除,覆盖层才回到改之前的样子
    const addKey = encodePathKey(listSegs, { atSeg: d.item.atSeg, kind: "add", id: itemToken(o.b) });
    const overlay = isPlainObject(data?.[META_ROOT]?.overlay) ? data[META_ROOT].overlay : {};
    const extra = drop.length && addKey !== o.k && !Object.hasOwn(overlay, addKey) ? [removeOverlay(addKey)] : [];
    return { ops: [userOp("add", listSegs, o.b)], metaOps: [...drop, ...extra] };
  }
  const list = getAt(data, listSegs).value;
  const ref = Array.isArray(list) ? currentItemRef(list, o.a) : null;
  if (!ref) return null;
  const cur = { atSeg: d.item.atSeg, kind: "t", id: ref };
  // 这一项是这次新增的 → 删掉;否则(改值)改回旧值
  return { ops: [o.bd ? userOp("del", listSegs, null, cur) : userOp("set", listSegs, o.b, cur)], metaOps: drop };
}

// 单条撤回的做法(D7 七 4"每条变更可单独撤回"):
//  · undo:日志条目只涉及这一条路径(且不是组传播、不是撤销记录)→ 按日志原样撤销(写回旧值、覆盖层恢复 ovb);
//  · ops:条目还涉及别的路径 → 只把这一条路径按日志的 b / bd 写回(来源 你),覆盖层同批复原(见 logOpOps),
//    效果与撤销这一条相同,其余路径不动;列表项改值在本页显示为删一加一两行,两行都对应同一条日志记录;
//  · confirm:拼不出逐条变更时,先列出将一并撤回的全部路径,确认后整条撤销;
//  · base:模型、代码的变更,或日志已裁掉、最近一条是撤销记录时,以"你"手改改回底座值(记入覆盖层)
function revertPlan(pctx, c, data) {
  const srcs = String(c?.src ?? "").split("、");
  if (srcs.length === 1 && USERISH.includes(srcs[0])) {
    const hit = logOpFor(pctx.meta, c);
    if (hit && !hit.entry.undo_of) {
      const { entry: e, op: o } = hit;
      // 附加记录($created、$newlist、$evictnew、$entdel、$pending 与锁、钉选等,带 m 字段)是 commit 与引擎为撤销
      // 记的元数据,不是用户看得到的路径:不计数、不列出(撤销时由 commit 一并处理)
      const paths = [...new Set(e.ops.filter((x) => x && !x.m && !String(x.k ?? "").startsWith("$")).map((x) => x.k).filter(Boolean))];
      if (!e.grp && paths.length === 1 && paths[0] === o.k) return { kind: "undo", entry: e };
      const plan = logOpOps(o, data);
      if (plan) return { kind: "ops", ...plan };
      return { kind: "confirm", entry: e, paths };
    }
  }
  const ops = revertOps(c);
  return ops ? { kind: "ops", ops, metaOps: [] } : null;
}

// 按日志撤销;撤销冲突时给出"仍然撤销"(force)与"取消"(D7 十 9)
async function undoEntry(api, pctx, entry) {
  const res = await commitVia(api, pctx, "undoOplog", { oplogId: entry.id, force: false }, { withExpect: false, quiet: ["conflict"] });
  if (res?.code !== "conflict") return res;
  const conflicts = Array.isArray(res.conflicts) ? res.conflicts : [];
  const go = await confirmDialog(api, {
    title: "撤销冲突",
    hint: "这些路径在这次改动之后又被改过;仍然撤销会把它们一并写回改动前的值",
    lines: conflicts.length ? conflicts.map((x) => `${pathLabel(x.k)}:现为 ${fmtValue(x.actual)},原写入 ${fmtValue(x.expected)}`) : [res.reason || COMMIT_LABELS.conflict],
    confirmText: "仍然撤销",
    tone: "danger",
    entry: "undo-conflict",
  });
  if (!go) return res;
  return commitVia(api, pctx, "undoOplog", { oplogId: entry.id, force: true }, { withExpect: false });
}

// 以"你"写回;受保护删除先二次确认再带 confirmedProtected 重交(D7 七-乙(一))
async function commitUserOps(api, pctx, ops, metaOps) {
  const args = { mode: pctx.mode, ops, metaOps, source: "你", purpose: "user" };
  const res = await commitVia(api, pctx, "commitFloorOps", args, { quiet: ["needs_confirm"] });
  if (res?.code !== "needs_confirm") return res;
  const go = await confirmDialog(api, {
    title: "受保护的删除",
    hint: "撤回这条变更需要删除受保护的内容,确认后写入,可撤销",
    lines: ops.map((o) => pathLabel(encodePathKey(o.segs, o.item ?? null))),
    confirmText: "确认撤回",
    tone: "danger",
    entry: "revert-protected",
  });
  if (!go) return res;
  const flagged = ops.map((o) => ({ ...o, flags: { ...(o.flags || {}), confirmedProtected: true } }));
  return commitVia(api, pctx, "commitFloorOps", { ...args, ops: flagged, confirmProtected: true });
}

function revertBtn(api, pctx, c, data) {
  if (!pctx.editable) return null;
  // 系统与派生字段只由代码写,"你"写不进去,不给撤回按钮
  if (isSystemField(fieldMetaOfKey(c?.k))) return null;
  const plan = revertPlan(pctx, c, data);
  if (!plan) return null;
  let run;
  if (plan.kind === "undo") run = () => undoEntry(api, pctx, plan.entry);
  else if (plan.kind === "ops") run = () => commitUserOps(api, pctx, plan.ops, plan.metaOps);
  else {
    run = async () => {
      const go = await confirmDialog(api, {
        title: "一并撤回",
        hint: `这一处与下列 ${plan.paths.length} 处是同一次操作写下的,无法单独撤回;确认后整次操作一起撤销`,
        lines: plan.paths.map((k) => pathLabel(k)),
        confirmText: "一并撤回",
        tone: "danger",
        entry: "revert-group",
      });
      if (go) await undoEntry(api, pctx, plan.entry);
    };
  }
  return iconBtn("undo", "撤回这条变更", run, { entry: "revert", extraData: { gpPath: c.k, gpRevert: plan.kind } });
}

function droppedEntry(d) {
  return h(
    "div",
    { class: "gp-row gp-wrap gp-small", dataset: { gpDrop: String(d.code ?? "") } },
    tag(d.label || PD.dropLabel(d.code), d.policy ? "muted" : "warn"),
    d.path ? h("span", { class: "gp-mono" }, pathLabel(d.path)) : null,
    d.source ? tag(String(d.source), "muted", { title: "来源" }) : null,
    Number(d.line) > 0 ? h("span", { class: "gp-muted" }, `第 ${d.line} 行`) : null,
    d.raw ? h("div", { class: "gp-copy-block", style: { flex: "1 1 100%" } }, String(d.raw)) : null,
    d.detail ? h("span", { class: "gp-muted" }, fmtValue(d.detail)) : null,
  );
}

export function renderChanges(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  const page = h("div", { class: "gp-page", dataset: { gpView: "changes" } }, ...floorBanners(vm, api, pctx));
  if (!vm?.own) {
    page.appendChild(emptyNote("本楼没有自有快照,没有变更记录"));
    return page;
  }
  let res;
  try {
    res = PD.changesForFloor(api?.chat ?? [], vm.idx, { bodyOf: api?.bodyOf });
  } catch (err) {
    console.error("[记恶面板] 本楼变更读取出错", err);
    page.appendChild(emptyNote("本楼变更读取出错"));
    return page;
  }
  const changes = (Array.isArray(res.changes) ? res.changes : []).map((c) => ({ ...c, src: lineSrc(pctx.meta, c) }));
  const data = isPlainObject(vm.data) ? vm.data : {};
  page.appendChild(
    h(
      "div",
      { class: "gp-page-head" },
      h("span", { class: "gp-page-title" }, "本楼变更"),
      h("span", { class: "gp-hint" }, res.baseIdx >= 0 ? `相对底座 #${res.baseIdx}` : "本楼是第一份快照"),
      tag(`${changes.length} 处`, "muted"),
      res.v6Written ? tag("本楼曾由 v6 写入", "warn") : null,
      res.legacy ? tag("旧快照", "muted") : null,
      h("span", { class: "gp-spacer" }),
      pctx.editable ? textBtn("撤销上一步", () => undoRedo(api, "undo", vm.idx), { iconName: "undo", entry: "undo" }) : null,
      pctx.editable ? textBtn("重做", () => undoRedo(api, "redo", vm.idx), { iconName: "redo", entry: "redo" }) : null,
    ),
  );
  // 按根与条目分组
  const groups = new Map();
  for (const c of changes) {
    const g = groupKeyOf(c.k);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(c);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const ra = ROOT_ORDER.indexOf(a.split(" › ")[0]);
    const rb = ROOT_ORDER.indexOf(b.split(" › ")[0]);
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || a.localeCompare(b);
  });
  if (!changes.length) page.appendChild(emptyNote("相对底座没有变化"));
  for (const g of order) {
    page.appendChild(
      h(
        "section",
        { class: "gp-section", dataset: { gpChangeGroup: g } },
        h("div", { class: "gp-group-title" }, groupTitle(g)),
        ...groups.get(g).map((c) => changeLine(c, { actions: [revertBtn(api, pctx, c, data)] })),
      ),
    );
  }
  // 四节丢弃记录(D7 七 4)
  for (const grp of PD.DROP_GROUPS) {
    const list = Array.isArray(res.dropped?.[grp.id]) ? res.dropped[grp.id] : [];
    page.appendChild(
      h(
        "section",
        { class: "gp-section", dataset: { gpDropGroup: grp.id } },
        sectionTitle(`${grp.title}(${list.length})`, { iconName: grp.id === "locked" ? "lock" : grp.id === "policy" ? "filter" : "warning" }),
        list.length ? h("div", { class: "gp-col" }, ...list.map(droppedEntry)) : emptyNote("没有"),
      ),
    );
  }
  // 本轮被淘汰的行,可一键恢复
  const ev = Array.isArray(res.evictedThisRound) ? res.evictedThisRound : [];
  page.appendChild(
    h(
      "section",
      { class: "gp-section", dataset: { gpEvictedThisRound: "1" } },
      sectionTitle(`本轮淘汰(${ev.length})`, { iconName: "broom" }),
      ev.length
        ? h(
            "div",
            { class: "gp-col" },
            ...ev.map((e) =>
              h(
                "div",
                { class: "gp-row gp-wrap", dataset: { gpEvicted: String(e.key ?? "") } },
                tag(String(e.module ?? ""), "muted"),
                h("span", { class: "gp-diff-del" }, String(e.key ?? "")),
                e.reason ? tag(String(e.reason), "muted") : null,
                h("span", { class: "gp-spacer" }),
                pctx.editable
                  ? textBtn(
                      "恢复",
                      () =>
                        entryOrCommit(
                          api,
                          pctx,
                          "restoreEvictedAction",
                          { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, module: e.module, key: e.key, entry: e },
                          "restoreEvicted",
                          { module: e.module, key: e.key },
                        ),
                      { iconName: "undo", entry: "restore" },
                    )
                  : null,
              ),
            ),
          )
        : emptyNote("没有"),
    ),
  );
  // 覆盖层冲突,每条可"移除该覆盖"
  const oc = Array.isArray(res.overlayConflicts) ? res.overlayConflicts : [];
  if (oc.length) {
    page.appendChild(
      h(
        "section",
        { class: "gp-section", dataset: { gpOverlayConflicts: "1" } },
        sectionTitle(`覆盖层冲突(${oc.length})`, { iconName: "warning" }),
        ...oc.map((d) =>
          h(
            "div",
            { class: "gp-row gp-wrap" },
            droppedEntry(d),
            pctx.editable && d.path
              ? textBtn("移除该覆盖", () => commitVia(api, pctx, "removeOverlayEntry", { pathKey: d.path }), { iconName: "delete", entry: "remove-overlay" })
              : null,
          ),
        ),
      ),
    );
  }
  const notes = Array.isArray(res.deriveNotes) ? res.deriveNotes : [];
  if (notes.length) {
    page.appendChild(
      h(
        "section",
        { class: "gp-section", dataset: { gpDeriveNotes: "1" } },
        sectionTitle("派生说明", { iconName: "clock" }),
        ...notes.map((n) => h("div", { class: "gp-small gp-muted" }, `${fmtValue(n?.what)}:${fmtValue(n?.reason)}`)),
      ),
    );
  }
  return page;
}

// ================================================================== 时间线

function timelineRow(api, vm, r, latestStatusIdx) {
  const isV7 = vm?.pipeline === "v7";
  const covered = Number.isInteger(r.briefFrom) && r.briefFrom !== r.idx ? tag(`覆盖 #${r.briefFrom} 到 #${r.idx}`, "info") : null;
  // 概览可手改(来源 你,只限有自有快照的楼;D7 七 5)。每一行是别的楼:渲染时按该楼现读最小视图模型与
  // Expect(与 pageCtx 同一口径,含消息对象的 WeakRef),点铅笔时 editEntry 先核对楼号仍指向这条消息,
  // 删了前面的楼而时间线没重绘时不会把编辑送到别的楼上
  let pencil = null;
  if (isV7 && r.own) {
    const mode = r.idx === latestStatusIdx ? "latest" : "old";
    const ref = floorRefFor(api, r.idx, { mode, pipeline: vm?.pipeline ?? null });
    if (ref.vm) {
      const rowCtx = { editable: true, idx: r.idx, mode, expect: ref.expect };
      const target = makeTarget("brief", { root: "概览", pathKey: "概览", value: r.brief ?? "", intent: r.brief != null ? "edit" : "add" });
      pencil = editBtn(rowCtx, api, ref.vm, { ...target, floorUid: ref.expect?.floorUid ?? null, sendDate: ref.vm.slot?.msg?.send_date ?? null }, `编辑 #${r.idx} 的概览`);
    }
  }
  return h(
    "div",
    { class: "gp-tl-row", dataset: { gpFloor: String(r.idx) } },
    textBtn(`#${r.idx}`, () => api?.jumpToFloor?.(r.idx), { entry: "jump", extraData: { gpTarget: String(r.idx) } }),
    h("span", { class: "gp-muted gp-num gp-small" }, Number.isFinite(r.round) ? `第 ${r.round} 轮` : ""),
    h("span", {}, [r.time, r.place].filter((x) => !isBlank(x)).join(" · ") || (r.own ? "" : "无快照")),
    h("span", { class: "gp-row" }, r.hidden ? tag("已隐藏", "muted") : null, r.src ? tag(String(r.src), "muted", { title: "来源" }) : null, pencil),
    h("div", { class: "gp-tl-brief" }, r.brief != null ? h("span", {}, r.brief) : emptyNote("无概览"), r.briefTruncated ? tag("已截断", "warn") : null, covered),
  );
}

export function renderTimeline(vm, api) {
  ensurePageCss();
  const st = uiState(api, "timeline", { shown: TIMELINE_BATCH });
  let all = [];
  let latestStatusIdx = -1;
  try {
    all = PD.buildTimeline(api?.chat ?? [], { bodyOf: api?.bodyOf }).reverse();
    latestStatusIdx = PD.latestStatusFloor(api?.chat ?? [], { bodyOf: api?.bodyOf });
  } catch (err) {
    console.error("[记恶面板] 时间线读取出错", err);
  }
  const listEl = h("div", { class: "gp-col", dataset: { gpTimeline: "1" } });
  let drawn = 0;
  const more = textBtn("更多", () => appendBatch(), { iconName: "expand", entry: "timeline-more" });
  // 分批渲染:每次只追加下一批,已画的不重画
  const appendBatch = () => {
    const next = all.slice(drawn, drawn + TIMELINE_BATCH);
    for (const r of next) listEl.appendChild(timelineRow(api, vm, r, latestStatusIdx));
    drawn += next.length;
    st.shown = Math.max(st.shown, drawn);
    if (drawn >= all.length) more.setAttribute("hidden", "");
    else more.removeAttribute("hidden");
  };
  while (drawn < Math.min(st.shown, all.length) || drawn === 0) {
    const before = drawn;
    appendBatch();
    if (drawn === before) break;
  }
  if (!all.length) more.setAttribute("hidden", "");
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "timeline" } },
    h("div", { class: "gp-page-head" }, h("span", { class: "gp-page-title" }, "时间线"), tag(`${all.length} 楼`, "muted"), h("span", { class: "gp-hint" }, "新的在前;点楼号跳到该楼")),
    all.length ? listEl : emptyNote("本聊天还没有 AI 楼"),
    more,
  );
}

// ================================================================== 字段历史

// 由当前楼数据生成路径树:单例区列字段,字典区列条目与字段;对象字段再列子字段
export function pathOptions(view) {
  const out = [];
  const v = isPlainObject(view) ? view : {};
  const roots = [
    ...ROOT_ORDER.filter((r) => isPlainObject(v[r])),
    ...Object.keys(v).filter((r) => !ROOT_ORDER.includes(r) && r !== META_ROOT && !r.startsWith("_") && isPlainObject(v[r])),
  ];
  for (const root of roots) {
    const def = getModuleDef(root);
    const obj = v[root];
    const items = [];
    const push = (segs) => items.push({ key: encodePathKey(segs), label: segs.slice(1).join(" › ") || rootLabel(root) });
    const fieldsOf = (prefix, o) => {
      for (const [f, val] of Object.entries(o)) {
        if (f.startsWith("_")) continue;
        push([...prefix, f]);
        if (isPlainObject(val)) for (const s of Object.keys(val)) if (!s.startsWith("_")) push([...prefix, f, s]);
      }
    };
    if (def?.kind === "entity_dict") {
      for (const [ent, e] of Object.entries(obj)) {
        if (ent.startsWith("_") || !isPlainObject(e)) continue;
        push([root, ent]);
        fieldsOf([root, ent], e);
      }
    } else {
      fieldsOf([root], obj);
    }
    if (items.length) out.push({ root, items });
  }
  return out;
}

function historyRows(api, key) {
  if (!key) return [emptyNote("请选择一个字段")];
  let list = [];
  try {
    list = PD.fieldHistory(api?.chat ?? [], key, { bodyOf: api?.bodyOf }).slice().reverse();
  } catch (err) {
    console.error("[记恶面板] 字段历史读取出错", err);
    return [emptyNote("字段历史读取出错")];
  }
  if (!list.length) return [emptyNote("没有任何楼记录过这个字段")];
  return list.map((r) =>
    h(
      "div",
      { class: "gp-hist-row", dataset: { gpFloor: String(r.idx) } },
      textBtn(r.untilIdx !== r.idx ? `#${r.idx}–#${r.untilIdx}` : `#${r.idx}`, () => api?.jumpToFloor?.(r.idx), { entry: "jump", extraData: { gpTarget: String(r.idx) } }),
      h(
        "div",
        { class: "gp-col" },
        r.missing ? emptyNote("(无此字段)") : h("span", { class: "gp-pre" }, fmtValue(r.value)),
        h("span", { class: "gp-muted gp-tiny" }, [Number.isFinite(r.round) ? `第 ${r.round} 轮` : null, r.time || null, r.ts ? `时效 ${r.ts}` : null].filter(Boolean).join(" · ")),
      ),
      tag(String(r.src ?? "未知"), "muted", { title: "来源" }),
    ),
  );
}

export function renderFieldHistory(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  const st = uiState(api, "history", { path: null });
  const target = takeHistoryTarget(api);
  if (target) st.path = target;
  const groups = pathOptions(pctx.view);
  const keys = new Set(groups.flatMap((g) => g.items.map((i) => i.key)));
  if (!st.path) st.path = groups[0]?.items?.[0]?.key ?? null;
  const listEl = h("div", { class: "gp-col", dataset: { gpHistoryList: "1" } });
  const draw = () => listEl.replaceChildren(...historyRows(api, st.path));
  const select = h(
    "select",
    {
      class: "gp-select",
      "aria-label": "选择字段路径",
      dataset: { gpEntry: "history-path" },
      value: st.path ?? "",
      onchange: (e) => {
        st.path = String(e.target?.value ?? "");
        draw();
      },
    },
    st.path && !keys.has(st.path) ? h("option", { value: st.path }, pathLabel(st.path)) : null,
    ...groups.map((g) => h("optgroup", { label: rootLabel(g.root) },...g.items.map((i) => h("option", { value: i.key }, i.label)))),
  );
  draw();
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "history" } },
    h("div", { class: "gp-page-head" }, h("span", { class: "gp-page-title" }, "字段历史"), h("span", { class: "gp-hint" }, "逐楼读自有快照,相邻相同的值合并")),
    groups.length || st.path ? select : emptyNote("本楼没有可选的字段"),
    listEl,
  );
}

// 浮层对话框里的楼点"历史"时:另开一个只含这条路径的对话框
export function openFieldHistoryDialog(api, pathKey) {
  const open = typeof api?.openPopover === "function" ? api.openPopover : realOpenPopover;
  ensurePageCss();
  return open({
    kind: "dialog",
    label: "字段历史",
    build: ({ close }) =>
      h(
        "div",
        { class: "gp-col" },
        h("div", { class: "gp-pop-head" }, icon("history"), `字段历史 · ${pathLabel(pathKey)}`),
        h("div", { class: "gp-pop-body" }, ...historyRows(api, pathKey)),
        h("div", { class: "gp-pop-foot" }, textBtn("关闭", () => close("done"), { small: false })),
      ),
  });
}

// ================================================================== 分派

export function render(vm, api) {
  if (api?.page === "timeline") return renderTimeline(vm, api);
  if (api?.page === "history") return renderFieldHistory(vm, api);
  return renderChanges(vm, api);
}
