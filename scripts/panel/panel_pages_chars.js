// 角色页(D7 七 2):在场 / 离场 / 已退场 / 全部 筛选(各带人数)、姓名搜索、页头"新建角色";
// 女性角色、男性角色、角色档案三个分组各带根级锁;每个角色一张卡片(头像、姓名、状态胶囊、
// 条目锁、行菜单)与分节字段。编辑入口的位置按 D7 七-乙(二)2:行菜单里有编辑、改名、标记已死亡 /
// 永久退场、删除、锁定、历史;字段旁有编辑、字段级锁、历史,旧楼上另有"…"。
// 纯渲染函数:render(vm, api) → Element;筛选与搜索只重绘卡片列表,搜索框保持焦点。无顶层副作用。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import {
  CHAR_GROUPS,
  SHEET_ROOT,
  avatarEl,
  commitVia,
  copyBtn,
  detailsBlock,
  editEntry,
  emptyFieldChips,
  emptyNote,
  ensurePageCss,
  fieldLine,
  floorBanners,
  fmtValue,
  histBtn,
  isBlank,
  keyOf,
  lockBtn,
  makeTarget,
  oldFieldsBlock,
  oldMenuBtn,
  openHistory,
  pageCtx,
  presenceTag,
  rowMenuBtn,
  tag,
  textBtn,
  uiState,
  userOp,
} from "./panel_bar.js";
import * as PD from "./panel_data.js";
import { isRetagBusy, retagOutfit, wearBeforeEdit, wearText } from "./panel_retag.js";
import { isPlainObject } from "../status_roots.js";
import { getModuleDef, normalizeEnum, RETIRED_STATES } from "../v7/registry.js";

const FILTERS = Object.freeze([
  Object.freeze({ id: "present", label: "在场" }),
  Object.freeze({ id: "away", label: "离场" }),
  Object.freeze({ id: "retired", label: "已退场" }),
  Object.freeze({ id: "all", label: "全部" }),
]);

// 卡片分节:字段按设计列出的顺序归入各节(D7 七 2);基本设定单独一块黄条。
// 10/6:认知、妆容去掉;服饰tag 并进穿着一节(紧跟穿着,可改,右侧有"按穿着改");外观只在角色档案
const SECTIONS = Object.freeze([
  Object.freeze({ title: "衣着", fields: ["穿着", "服饰tag", "衣柜"] }),
  Object.freeze({ title: "身体", fields: ["身体状态", "身体详情"] }),
  Object.freeze({ title: "位置与物品", fields: ["位置与活动", "物品表"] }),
  Object.freeze({ title: "人情与债务", fields: ["人情债", "债务"] }),
]);
const NSFW_FIELDS = Object.freeze(["NSFW癖好", "NSFW经历"]);

function presenceMeta() {
  return getModuleDef("女性角色")?.fields?.在场追踪?.sub?.状态 ?? null;
}

function stateOf(entry) {
  const raw = entry?.在场追踪?.状态;
  if (raw === undefined || raw === null || raw === "") return { state: "", ok: false };
  const r = normalizeEnum(presenceMeta(), raw);
  return { state: r.ok ? r.value : String(raw), ok: !!r.ok };
}

function filterOf(entry) {
  const s = stateOf(entry);
  if (!s.ok) return "other";
  if (s.state === "在场") return "present";
  if (s.state === "离场") return "away";
  if (RETIRED_STATES.includes(s.state)) return "retired";
  return "other";
}

function aliasesOf(entry) {
  return Array.isArray(entry?.别称) ? entry.别称.map((a) => fmtValue(a)).filter(Boolean) : [];
}

function matchesSearch(name, entry, q) {
  if (!q) return true;
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  if (String(name).toLowerCase().includes(needle)) return true;
  return aliasesOf(entry).some((a) => a.toLowerCase().includes(needle));
}

function allChars(view) {
  const out = [];
  for (const g of CHAR_GROUPS) {
    const grp = isPlainObject(view?.[g]) ? view[g] : {};
    for (const [name, entry] of Object.entries(grp)) {
      if (name.startsWith("_") || !isPlainObject(entry)) continue;
      out.push({ group: g, name, entry });
    }
  }
  return out;
}

// ------------------------------------------------------------------ 卡片

// 行菜单(D7 七-乙(二)2):编辑、改名、标记已死亡 / 永久退场、删除、锁定、历史
function charMenuItems(pctx, api, vm, { group, name, entry }) {
  const rowKey = keyOf(group, name);
  const lock = Object.hasOwn(pctx.locks, rowKey) ? pctx.locks[rowKey] : null;
  const common = { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect };
  const st = stateOf(entry);
  const markState = (value) =>
    commitVia(api, pctx, "commitFloorOps", {
      mode: pctx.mode,
      ops: [userOp("set", [group, name, "在场追踪", "状态"], value)],
      metaOps: [],
      source: "你",
      purpose: "user",
    });
  return [
    { label: "编辑", icon: "edit", entry: "edit", run: () => editEntry(api, "beginEdit", { ...common, target: makeTarget("entity", { root: group, entity: name, value: entry, intent: "edit" }) }) },
    { label: "改名", icon: "edit", entry: "rename", run: () => editEntry(api, "renameDialog", { ...common, root: group, from: name, key: name, addAliasDefault: true }) },
    { sep: true },
    st.state === "已死亡" ? null : { label: "标记已死亡", icon: "warning", entry: "mark-dead", run: () => markState("已死亡") },
    st.state === "永久退场" ? null : { label: "标记永久退场", icon: "eye-off", entry: "mark-retired", run: () => markState("永久退场") },
    { label: "删除", icon: "delete", tone: "danger", entry: "delete", run: () => editEntry(api, "deleteEntityDialog", { ...common, root: group, key: name, entry }) },
    { sep: true },
    {
      label: lock ? "解锁或改到期" : "锁定条目",
      icon: lock ? "unlock" : "lock",
      entry: "lock",
      run: () => editEntry(api, "openLockDialog", { ...common, pathKey: rowKey, scope: "row", lock, round: pctx.round }),
    },
    { label: "历史", icon: "history", entry: "history", run: () => openHistory(api, rowKey) },
  ];
}

// 档案的操作入口(D7 七-乙(一)10):最新状态楼上是行菜单(编辑、删除整个档案、锁定、历史),
// 旧楼上是"…"菜单(仅订正本楼等);删除走 deleteEntityDialog,二次确认后 del
function sheetMenu(pctx, api, vm, name, sheet) {
  const rowKey = keyOf(SHEET_ROOT, name);
  if (!pctx.editable) return oldMenuBtn(pctx, api, vm, makeTarget("entity", { root: SHEET_ROOT, entity: name, value: sheet }));
  const lock = Object.hasOwn(pctx.locks, rowKey) ? pctx.locks[rowKey] : null;
  const common = { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect };
  return rowMenuBtn(api, {
    label: `${name} 的档案操作`,
    vm,
    msgId: pctx.idx,
    mode: pctx.mode,
    root: SHEET_ROOT,
    key: name,
    items: [
      { label: "编辑", icon: "edit", entry: "edit", run: () => editEntry(api, "beginEdit", { ...common, target: makeTarget("entity", { root: SHEET_ROOT, entity: name, value: sheet, intent: "edit" }) }) },
      {
        label: lock ? "解锁或改到期" : "锁定档案",
        icon: lock ? "unlock" : "lock",
        entry: "lock",
        run: () => editEntry(api, "openLockDialog", { ...common, pathKey: rowKey, scope: "row", lock, round: pctx.round }),
      },
      { label: "历史", icon: "history", entry: "history", run: () => openHistory(api, rowKey) },
      { sep: true },
      { label: "删除整个档案", icon: "delete", tone: "danger", entry: "delete", run: () => editEntry(api, "deleteEntityDialog", { ...common, root: SHEET_ROOT, key: name, entry: sheet }) },
    ],
  });
}

// withHead:角色卡片里的档案小节带自己的标题行(锁与菜单);孤立档案的卡片头已有这些,不再重复
function sheetRows(pctx, api, vm, name, { withHead = true } = {}) {
  const sheets = isPlainObject(pctx.view?.[SHEET_ROOT]) ? pctx.view[SHEET_ROOT] : {};
  const sheet = isPlainObject(sheets[name]) ? sheets[name] : null;
  if (!sheet) return null;
  const def = getModuleDef(SHEET_ROOT);
  const rootKey = keyOf(SHEET_ROOT);
  const rowKey = keyOf(SHEET_ROOT, name);
  const labels = Object.keys(sheet).filter((k) => !k.startsWith("_"));
  const rows = labels.map((label) =>
    fieldLine(pctx, api, vm, {
      root: SHEET_ROOT,
      entity: name,
      field: label,
      meta: def?.openField ?? null,
      value: sheet[label],
      parents: [rowKey, rootKey],
      display: h("div", { class: "gp-row" }, h("div", { class: "gp-copy-block", style: { flex: "1 1 auto" } }, fmtValue(sheet[label])), copyBtn(api, fmtValue(sheet[label]), `复制 ${label}`)),
    }),
  );
  const addLabel = pctx.editable
    ? textBtn(
        "新增标签",
        (e) =>
          editEntry(api, "beginEdit", {
            vm,
            msgId: pctx.idx,
            mode: pctx.mode,
            expect: pctx.expect,
            anchor: e.currentTarget,
            target: makeTarget("entity", { root: SHEET_ROOT, entity: name, meta: def?.openField ?? null, value: sheet, intent: "add" }),
          }),
        { iconName: "plus", entry: "add" },
      )
    : null;
  return h(
    "div",
    { class: "gp-sub", dataset: { gpSheet: name } },
    withHead
      ? h(
          "div",
          { class: "gp-sub-title" },
          icon("user"),
          "外观(角色档案)",
          lockBtn(pctx, api, vm, { key: rowKey, scope: "row", parents: [rootKey], label: `${name} 的档案` }),
          h("span", { class: "gp-spacer" }),
          sheetMenu(pctx, api, vm, name, sheet),
        )
      : null,
    h("div", { class: "gp-fields" }, ...rows),
    addLabel,
  );
}

function charCard(pctx, api, vm, { group, name, entry }, settings) {
  const def = getModuleDef(group);
  const rootKey = keyOf(group);
  const rowKey = keyOf(group, name);
  const parents = [rowKey, rootKey];
  const meta = (f) => def?.fields?.[f] ?? def?.toleratedMeta?.[f] ?? null;
  const st = stateOf(entry);
  const presenceRaw = entry?.在场追踪?.状态;

  const head = h(
    "div",
    { class: "gp-char-head" },
    avatarEl(name, group),
    h("span", { class: "gp-card-title" }, name),
    presenceTag(presenceRaw),
    lockBtn(pctx, api, vm, { key: rowKey, scope: "row", parents: [rootKey], label: name }),
    h("span", { class: "gp-spacer" }),
    histBtn(api, rowKey, name),
    pctx.editable
      ? rowMenuBtn(api, { label: `${name} 的操作`, vm, msgId: pctx.idx, mode: pctx.mode, root: group, key: name, items: charMenuItems(pctx, api, vm, { group, name, entry }) })
      : oldMenuBtn(pctx, api, vm, makeTarget("entity", { root: group, entity: name, value: entry })),
  );

  const empties = [];
  const line = (f, extra = {}) => {
    const v = entry[f];
    if (isBlank(v)) {
      // 未填字段只列本组字段表里的:系统字段、另一组专有字段与 tolerated 字段(规则不宣传)都不列
      const m = meta(f);
      if (m && !m.system && !m.tolerated && !(m.groupsOnly && !m.groupsOnly.includes(group))) empties.push({ field: f, meta: m });
      return null;
    }
    return fieldLine(pctx, api, vm, { root: group, entity: name, field: f, meta: meta(f), value: v, parents, ...extra });
  };

  const basic = [];
  // 在场状态放在最前:头部显示了摘要,这里给出锁、编辑与历史入口
  basic.push(
    fieldLine(pctx, api, vm, {
      root: group,
      entity: name,
      field: "在场追踪",
      label: "在场",
      meta: meta("在场追踪"),
      value: entry.在场追踪,
      parents,
      display: presenceTag(presenceRaw),
    }),
  );
  const baseInfo = entry.基本设定;
  const baseBlock = isBlank(baseInfo)
    ? null
    : h("div", { class: "gp-baseinfo" }, h("div", { class: "gp-fields" }, line("基本设定")));
  if (isBlank(baseInfo)) line("基本设定");

  // 服饰tag(只女性角色):正文 <outfit_state> 写入的英文标签,你可以改;右侧"按穿着改"调一次副模型,
  // 按改前与改后的中文穿着在现有标签上改出新标签(没改过穿着时以上一状态楼的穿着为原值)
  const outfitLine = () => {
    const m = meta("服饰tag");
    if (!m || (m.groupsOnly && !m.groupsOnly.includes(group))) return null;
    const v = entry.服饰tag;
    if (isBlank(v) && isBlank(entry.穿着)) return null;
    const retag = pctx.editable
      ? textBtn(
          "按穿着改",
          () => {
            const before = wearBeforeEdit(api?.chatId, pctx.idx, group, name);
            const base = PD.findLineageBase(api?.chat ?? [], pctx.idx, { bodyOf: api?.bodyOf });
            const baseWear = base?.data?.[group]?.[name]?.穿着;
            const oldWear = before ?? wearText(baseWear);
            const newWear = wearText(entry.穿着);
            retagOutfit(api, pctx, { group, name, oldWear, newWear, tags: typeof v === "string" ? v : "" });
          },
          { iconName: "refresh", entry: "retag", disabled: isRetagBusy(pctx, group, name) || isBlank(entry.穿着) },
        )
      : null;
    return fieldLine(pctx, api, vm, {
      root: group,
      entity: name,
      field: "服饰tag",
      meta: m,
      value: v,
      parents,
      display: isBlank(v) ? emptyNote("还没有标签") : h("div", { class: "gp-copy-block" }, fmtValue(v)),
      actions: [retag],
    });
  };

  const sections = [];
  for (const sec of SECTIONS) {
    const rows = sec.fields.map((f) => (f === "服饰tag" ? outfitLine() : line(f))).filter(Boolean);
    if (rows.length) sections.push(h("div", { class: "gp-sub", dataset: { gpSub: sec.title } }, h("div", { class: "gp-sub-title" }, sec.title), h("div", { class: "gp-fields" }, ...rows)));
  }
  // NSFW 默认折叠(设置 nsfw_collapsed)
  const nsfwRows = NSFW_FIELDS.map((f) => line(f)).filter(Boolean);
  const nsfw = nsfwRows.length
    ? detailsBlock("NSFW", [h("div", { class: "gp-fields" }, ...nsfwRows)], { open: settings?.nsfw_collapsed === false, attrs: { dataset: { gpSub: "NSFW" } } })
    : null;
  // 系统信息:上次在场时间、离场时长,小字只读
  const tr = isPlainObject(entry.在场追踪) ? entry.在场追踪 : {};
  const sysBits = [];
  if (!isBlank(tr.上次在场时间)) sysBits.push(h("span", {}, `上次在场 ${fmtValue(tr.上次在场时间)}`));
  if (!isBlank(tr.离场时长)) sysBits.push(h("span", {}, `离场 ${fmtValue(tr.离场时长)}`));
  const sysInfo = sysBits.length
    ? h("div", { class: "gp-sub gp-row gp-wrap gp-tiny gp-muted", dataset: { gpSub: "系统信息" } }, icon("clock"), ...sysBits, copyBtn(api, sysBits.map((b) => b.textContent).join(" "), "复制系统信息"))
    : null;

  return h(
    "div",
    { class: "gp-card gp-char-card", tabindex: "0", dataset: { gpEntity: name, gpGroup: group, gpState: filterOf(entry) } },
    head,
    baseBlock,
    sheetRows(pctx, api, vm, name),
    h("div", { class: "gp-fields gp-sub" }, ...basic.filter(Boolean)),
    ...sections,
    nsfw,
    emptyFieldChips(pctx, api, vm, { root: group, entity: name, fields: empties, group }),
    oldFieldsBlock(pctx, api, def, entry),
    sysInfo,
    !st.ok && !isBlank(presenceRaw) ? h("div", { class: "gp-hint" }, "在场状态不在封闭取值里,请核对") : null,
  );
}

// 没有对应角色的档案:放在"角色档案"分组里
function orphanSheets(pctx, api, vm) {
  const sheets = isPlainObject(pctx.view?.[SHEET_ROOT]) ? pctx.view[SHEET_ROOT] : {};
  const names = new Set(allChars(pctx.view).map((c) => c.name));
  return Object.keys(sheets)
    .filter((n) => !n.startsWith("_") && !names.has(n) && isPlainObject(sheets[n]))
    .map((n) =>
      h(
        "div",
        { class: "gp-card gp-char-card", tabindex: "0", dataset: { gpEntity: n, gpGroup: SHEET_ROOT } },
        h(
          "div",
          { class: "gp-char-head" },
          h("span", { class: "gp-card-title" }, n),
          tag("只有档案", "muted"),
          lockBtn(pctx, api, vm, { key: keyOf(SHEET_ROOT, n), scope: "row", parents: [keyOf(SHEET_ROOT)], label: `${n} 的档案` }),
          h("span", { class: "gp-spacer" }),
          histBtn(api, keyOf(SHEET_ROOT, n), n),
          sheetMenu(pctx, api, vm, n, sheets[n]),
        ),
        sheetRows(pctx, api, vm, n, { withHead: false }),
      ),
    );
}

// ------------------------------------------------------------------ 页面

export function renderChars(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  const settings = api?.settings || vm?.settings || {};
  const chars = allChars(pctx.view);
  const counts = { present: 0, away: 0, retired: 0, all: chars.length };
  for (const c of chars) {
    const f = filterOf(c.entry);
    if (Object.hasOwn(counts, f)) counts[f]++;
  }
  const st = uiState(api, "chars", { filter: "all", q: "" });
  const listEl = h("div", { class: "gp-col", dataset: { gpCharList: "1" } });
  const chipEls = new Map();

  const renderList = () => {
    const blocks = [];
    for (const g of CHAR_GROUPS) {
      const rootKey = keyOf(g);
      const cards = chars
        .filter((c) => c.group === g && (st.filter === "all" || filterOf(c.entry) === st.filter) && matchesSearch(c.name, c.entry, st.q))
        .map((c) => charCard(pctx, api, vm, c, settings));
      blocks.push(
        h(
          "section",
          { class: "gp-section", dataset: { gpGroup: g } },
          h("div", { class: "gp-group-title" }, icon(g === "男性角色" ? "user" : "users"), g, lockBtn(pctx, api, vm, { key: rootKey, scope: "module", label: g })),
          cards.length ? cards : emptyNote(chars.some((c) => c.group === g) ? "没有符合条件的角色" : "没有角色"),
        ),
      );
    }
    const sheetKey = keyOf(SHEET_ROOT);
    blocks.push(
      h(
        "section",
        { class: "gp-section", dataset: { gpGroup: SHEET_ROOT } },
        h("div", { class: "gp-group-title" }, icon("copy"), SHEET_ROOT, lockBtn(pctx, api, vm, { key: sheetKey, scope: "module", label: SHEET_ROOT })),
        ...(() => {
          const o = orphanSheets(pctx, api, vm);
          return o.length ? o : [h("div", { class: "gp-hint" }, "各角色的档案显示在角色卡片里")];
        })(),
      ),
    );
    listEl.replaceChildren(...blocks);
  };

  const chips = FILTERS.map((f) => {
    const el = h(
      "button",
      {
        class: "gp-chip",
        type: "button",
        "aria-pressed": st.filter === f.id ? "true" : "false",
        dataset: { gpFilter: f.id },
        onclick: () => {
          st.filter = f.id;
          for (const [id, c] of chipEls) c.setAttribute("aria-pressed", id === f.id ? "true" : "false");
          renderList();
        },
      },
      f.label,
      h("span", { class: "gp-tab-count" }, String(counts[f.id] ?? 0)),
    );
    chipEls.set(f.id, el);
    return el;
  });
  const search = h("input", {
    class: "gp-input gp-search",
    type: "search",
    placeholder: "搜索姓名",
    "aria-label": "搜索角色",
    value: st.q,
    oninput: (e) => {
      st.q = String(e.target?.value ?? "");
      renderList();
    },
  });
  // 页头"新建角色"(D7 七-乙(二)2);旧楼上只能经"仅订正本楼"
  const create = pctx.editable
    ? textBtn(
        "新建角色",
        (e) =>
          editEntry(api, "newEntityDialog", {
            vm,
            msgId: pctx.idx,
            mode: pctx.mode,
            expect: pctx.expect,
            anchor: e.currentTarget,
            groups: [...CHAR_GROUPS],
            defaultGroup: CHAR_GROUPS[0],
          }),
        { iconName: "plus", entry: "new-entity", primary: true },
      )
    : pctx.oldEditable
      ? textBtn(
          "仅订正本楼:新建角色",
          (e) =>
            editEntry(api, "correctOldFloorDialog", {
              vm,
              msgId: pctx.idx,
              mode: "old",
              expect: pctx.expect,
              anchor: e.currentTarget,
              target: makeTarget("entity", { root: null, intent: "add" }),
            }),
          { iconName: "plus", entry: "correct-new-entity" },
        )
      : null;

  renderList();
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "chars" } },
    ...floorBanners(vm, api, pctx),
    h(
      "div",
      { class: "gp-page-head" },
      h("span", { class: "gp-page-title" }, "角色"),
      ...chips,
      h("span", { class: "gp-spacer" }),
      search,
      create,
    ),
    listEl,
  );
}

export function render(vm, api) {
  return renderChars(vm, api);
}

// 仅供单测:筛选归类与搜索
export const _charsInternals = Object.freeze({ filterOf, matchesSearch });
