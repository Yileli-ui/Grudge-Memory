// 模块页(D7 七 3):地点簿、势力簿、近期目标。容器宽不小于 560px 显示表格,窄屏显示卡片(容器查询,
// 两种排版都生成,由共享样式按宽度切换);两种排版的单元格与字段行共用 fieldCell / fieldLine 的部件,
// 字段级锁、编辑铅笔、历史与旧楼"…"在哪种宽度下都在;页头"新建行"与根级锁(近期目标没有锁);枚举显示为标签。
// 行菜单:编辑、锁定(近期目标没有)、钉选(势力簿、地点簿)、删除、改名、历史。模块未启用但有数据时
// 只读显示并标"未启用",行菜单只保留"删除"(D7 七-乙(二)3)。
// 纯渲染函数:renderPlaceBook / renderFactionBook / renderRecentGoals(vm, api),以及
// renderModule(vm, api, 模块名) 与 render(vm, api)(按 api.module 分派)。无顶层副作用。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import * as PD from "./panel_data.js";
import {
  commitVia,
  detailsBlock,
  editEntry,
  emptyFieldChips,
  emptyNote,
  ensurePageCss,
  entryOrCommit,
  enumTag,
  fieldCell,
  fieldLine,
  floorBanners,
  fmtValue,
  histBtn,
  isBlank,
  keyOf,
  lockBtn,
  makeTarget,
  oldMenuBtn,
  openHistory,
  pageCtx,
  rowMenuBtn,
  tag,
  textBtn,
} from "./panel_bar.js";
import { isPlainObject } from "../status_roots.js";
import { getModuleDef, PARAM_RANGES } from "../v7/registry.js";
import { matchCurrent, charactersAt, buildHookCore, resolveLeader } from "../v7/modules/index.js";
import { factionState } from "../v7/modules/faction_book.js";
import { placeImportance } from "../v7/modules/place_book.js";
import { getModuleParams } from "../status_v7_settings.js";

const GOAL = "近期目标";
const PLACE = "地点簿";
const FACTION = "势力簿";
const IMPORTANCE_TONE = Object.freeze({ 核心: "accent", 重要: "warn", 普通: "muted" });

function moduleParams() {
  try {
    return getModuleParams();
  } catch (_e) {
    return {
      近期目标: { idle_inputs: PARAM_RANGES.近期目标.idle_inputs.dflt, active_cap: PARAM_RANGES.近期目标.active_cap.dflt },
      地点簿: { cap: PARAM_RANGES.地点簿.cap.dflt },
      势力簿: { soft_cap: PARAM_RANGES.势力簿.soft_cap.dflt, hard_cap: PARAM_RANGES.势力簿.soft_cap.dflt * 2 },
    };
  }
}

function activeOf(vm, api, name) {
  if (vm?.modules?.[name]) return !!vm.modules[name].active;
  return Array.isArray(api?.activeModules) && api.activeModules.includes(name);
}

// 模块页共用读数
function modCtx(vm, api, name) {
  const pctx = pageCtx(vm, api);
  const rows = isPlainObject(pctx.view?.[name]) ? pctx.view[name] : {};
  const keys = Object.keys(rows).filter((k) => !k.startsWith("_") && isPlainObject(rows[k]));
  const sysRows = isPlainObject(pctx.srcMeta?.rows?.[name]) ? pctx.srcMeta.rows[name] : {};
  const active = activeOf(vm, api, name);
  const def = getModuleDef(name);
  return {
    pctx,
    // 字段、锁与页头用的上下文:未启用而有数据时只读(铅笔、锁、旧楼"…"都不可用),只有行菜单里的"删除"
    // (D7 七 3、七-乙(二)3);锁图标照常显示状态,标题说明原因
    vctx: active ? pctx : { ...pctx, editable: false, oldEditable: false, readonlyReason: "模块未启用,只能删除" },
    name,
    def,
    rows,
    keys,
    sysRows,
    active,
    canEdit: pctx.editable && active,
    deleteOnly: pctx.editable && !active,
    lockable: def?.lockable !== false,
  };
}

// ------------------------------------------------------------------ 行菜单与行头

function rowMenuItems(mc, api, vm, key) {
  const { pctx, name } = mc;
  const rowKey = keyOf(name, key);
  const common = { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect };
  const del = { label: "删除", icon: "delete", tone: "danger", entry: "delete", run: () => editEntry(api, "deleteEntityDialog", { ...common, root: name, key, entry: mc.rows[key], module: name }) };
  if (mc.deleteOnly) return [del];
  const lock = Object.hasOwn(pctx.locks, rowKey) ? pctx.locks[rowKey] : null;
  const pinned = mc.sysRows?.[key]?.pin === true;
  return [
    { label: "编辑", icon: "edit", entry: "edit", run: () => editEntry(api, "beginEdit", { ...common, target: makeTarget("row", { root: name, entity: key, value: mc.rows[key], intent: "edit" }) }) },
    mc.lockable
      ? {
          label: lock ? "解锁或改到期" : "锁定",
          icon: lock ? "unlock" : "lock",
          entry: "lock",
          run: () => editEntry(api, "openLockDialog", { ...common, pathKey: rowKey, scope: "row", lock, round: pctx.round }),
        }
      : null,
    name === GOAL
      ? null
      : {
          label: pinned ? "取消钉选" : "钉选",
          icon: "pin",
          entry: pinned ? "unpin" : "pin",
          run: () => commitVia(api, pctx, pinned ? "unpinRow" : "pinRow", { module: name, key }),
        },
    { label: "改名", icon: "edit", entry: "rename", run: () => editEntry(api, "renameDialog", { ...common, root: name, from: key, key, addAliasDefault: false, module: name }) },
    { label: "历史", icon: "history", entry: "history", run: () => openHistory(api, rowKey) },
    { sep: true },
    { ...del, label: "删除(进淘汰记录,可恢复)" },
  ];
}

function rowControls(mc, api, vm, key) {
  const { pctx, vctx, name } = mc;
  const rowKey = keyOf(name, key);
  const rootKey = keyOf(name);
  return [
    mc.lockable ? lockBtn(vctx, api, vm, { key: rowKey, scope: "row", parents: [rootKey], label: key }) : null,
    histBtn(api, rowKey, key),
    mc.canEdit || mc.deleteOnly
      ? rowMenuBtn(api, { label: `${key} 的操作`, vm, msgId: pctx.idx, mode: pctx.mode, root: name, key, module: name, items: rowMenuItems(mc, api, vm, key) })
      : oldMenuBtn(pctx, api, vm, makeTarget("row", { root: name, entity: key, value: mc.rows[key] })),
  ];
}

function fieldSpec(mc, key, f, extra = {}) {
  const { name, def } = mc;
  return {
    root: name,
    entity: key,
    field: f,
    meta: def?.fields?.[f] ?? null,
    value: mc.rows[key]?.[f],
    parents: mc.lockable ? [keyOf(name, key), keyOf(name)] : [],
    lockable: mc.lockable,
    ...extra,
  };
}

// 行的字段(卡片排版用):字段级锁、编辑、历史;未填字段列成一排"填写"按钮
function rowFields(mc, api, vm, key, order) {
  const { vctx, def } = mc;
  const r = mc.rows[key];
  const lines = [];
  const empties = [];
  for (const f of order) {
    if (isBlank(r[f])) {
      empties.push({ field: f, meta: def?.fields?.[f] ?? null });
      continue;
    }
    lines.push(fieldLine(vctx, api, vm, fieldSpec(mc, key, f)));
  }
  return [lines.length ? h("div", { class: "gp-fields" }, ...lines) : null, emptyFieldChips(vctx, api, vm, { root: mc.name, entity: key, fields: empties })];
}

// 表格单元格里的字段(宽屏排版用):与卡片同一套入口(字段级锁、编辑、历史、旧楼"…")
function cellOf(mc, api, vm, key, f, extra = {}) {
  return h("td", {}, fieldCell(mc.vctx, api, vm, fieldSpec(mc, key, f, extra)));
}

// ------------------------------------------------------------------ 页头与淘汰记录

function pageHead(mc, api, vm, title, extra = []) {
  const { pctx, name } = mc;
  const rootKey = keyOf(name);
  const create = mc.canEdit
    ? textBtn(
        "新建行",
        (e) => editEntry(api, "newRowDialog", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, module: name }),
        { iconName: "plus", entry: "new-row", primary: true, extraData: { gpModule: name } },
      )
    : pctx.oldEditable && mc.active
      ? textBtn(
          "仅订正本楼:新建行",
          (e) =>
            editEntry(api, "correctOldFloorDialog", {
              vm,
              msgId: pctx.idx,
              mode: "old",
              expect: pctx.expect,
              anchor: e.currentTarget,
              target: makeTarget("row", { root: name, intent: "add" }),
            }),
          { iconName: "plus", entry: "correct-new-row" },
        )
      : null;
  return h(
    "div",
    { class: "gp-page-head" },
    h("span", { class: "gp-page-title" }, title),
    tag(`${mc.keys.length} 行`, "muted"),
    mc.active ? null : tag("未启用", "muted", { title: "模块未启用:只读显示,只能删除", dataset: { gpInactive: "1" } }),
    // 根级锁(D7 七-乙(二)4);近期目标没有锁;未启用时只读
    mc.lockable ? lockBtn(mc.vctx, api, vm, { key: rootKey, scope: "module", label: name }) : null,
    ...extra,
    h("span", { class: "gp-spacer" }),
    create,
  );
}

function evictedList(mc, api, vm, { thisRound }) {
  const { pctx, name } = mc;
  const list = Array.isArray(pctx.srcMeta?.evicted?.[name]) ? pctx.srcMeta.evicted[name] : [];
  const R = pctx.round;
  const pick = list.filter((e) => isPlainObject(e) && (thisRound ? R !== null && Number(e.round) === R : !(R !== null && Number(e.round) === R)));
  return pick.map((e) =>
    h(
      "div",
      { class: "gp-row gp-wrap", dataset: { gpEvicted: String(e.key ?? "") } },
      h("span", { class: "gp-diff-del" }, String(e.key ?? "")),
      e.reason ? tag(String(e.reason), "muted") : null,
      Number.isFinite(e.round) ? h("span", { class: "gp-muted gp-small" }, `第 ${e.round} 轮`) : null,
      isPlainObject(e.row) && !isBlank(e.row.目标 ?? e.row.描述) ? h("span", { class: "gp-muted gp-small" }, fmtValue(e.row.目标 ?? e.row.描述)) : null,
      h("span", { class: "gp-spacer" }),
      pctx.editable && mc.active
        ? textBtn(
            "恢复",
            () =>
              entryOrCommit(
                api,
                pctx,
                "restoreEvictedAction",
                { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, module: name, key: e.key, entry: e },
                "restoreEvicted",
                { module: name, key: e.key },
              ),
            { iconName: "undo", entry: "restore" },
          )
        : null,
    ),
  );
}

function evictedBlock(mc, api, vm) {
  const now = evictedList(mc, api, vm, { thisRound: true });
  const old = evictedList(mc, api, vm, { thisRound: false });
  if (!now.length && !old.length) return null;
  return detailsBlock(`淘汰记录(${now.length + old.length})`, [
    now.length ? h("div", { class: "gp-sub-title" }, "本轮淘汰") : null,
    ...now,
    old.length ? h("div", { class: "gp-sub-title" }, "更早的淘汰") : null,
    ...old,
  ]);
}

// ------------------------------------------------------------------ 地点簿(D7 七 3,规格三9)

const PLACE_ORDER = Object.freeze(["所属", "类型", "描述", "重要度"]);

export function renderPlaceBook(vm, api) {
  ensurePageCss();
  const mc = modCtx(vm, api, PLACE);
  const { pctx, rows, keys, sysRows, def } = mc;
  const world = isPlainObject(pctx.view.世界) ? pctx.view.世界 : {};
  const here = matchCurrent(fmtValue(world.当前地点), keys);
  const typeMeta = def?.fields?.类型;
  const impMeta = def?.fields?.重要度;
  const groups = new Map();
  for (const k of keys) {
    const g = isBlank(rows[k].所属) ? "未归属" : fmtValue(rows[k].所属);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(k);
  }
  const visitTag = (k) => {
    const n = Number(sysRows?.[k]?.visits) || 0;
    return n > 0 ? tag(`已到访 ×${n}`, "ok") : tag("未到访", "muted");
  };
  const typeTag = (k) => (isBlank(rows[k].类型) ? tag("类型未填", "warn") : h("span", { class: "gp-row" }, icon("place"), enumTag(typeMeta, rows[k].类型)));
  const impTag = (k) => enumTag(impMeta, rows[k].重要度 ?? placeImportance(rows[k]), IMPORTANCE_TONE[placeImportance(rows[k])]);
  const whoHere = (k) => {
    const names = charactersAt(k, pctx.view);
    return names.length ? h("span", { class: "gp-row gp-wrap" }, h("span", { class: "gp-muted gp-small" }, "此处的角色"), ...names.map((n) => tag(n, "info"))) : null;
  };
  const marks = (k) => [k === here ? tag("〔此处〕", "accent", { title: "当前地点对应这一行" }) : null, sysRows?.[k]?.pin ? tag("钉选", "info") : null];

  // 宽屏表格
  const table = h(
    "div",
    { class: "gp-wide-only gp-table-wrap", dataset: { gpLayout: "table" } },
    h(
      "table",
      { class: "gp-table" },
      h("thead", {}, h("tr", {}, ...["行键", "类型", "所属", "描述", "重要度", "到访", "此处的角色", ""].map((t) => h("th", {}, t)))),
      h(
        "tbody",
        {},
        // 按 所属 分组:每组前一行组名(规格三9)
        ...[...groups].flatMap(([g, list]) => [
          h("tr", { dataset: { gpGroupRow: g } }, h("td", { colspan: "8", class: "gp-group-cell" }, icon("place"), ` ${g}`)),
          ...list.map((k) =>
            h(
              "tr",
              { dataset: { gpRow: k } },
              h("td", {}, h("span", { class: "gp-row-key" }, k), ...marks(k)),
              cellOf(mc, api, vm, k, "类型", { display: typeTag(k) }),
              cellOf(mc, api, vm, k, "所属"),
              cellOf(mc, api, vm, k, "描述"),
              cellOf(mc, api, vm, k, "重要度", { display: impTag(k) }),
              h("td", {}, visitTag(k)),
              h("td", {}, whoHere(k)),
              h("td", {}, h("span", { class: "gp-actions" }, ...rowControls(mc, api, vm, k))),
            ),
          ),
        ]),
      ),
    ),
  );
  // 窄屏卡片:按 所属 分组
  const cards = h(
    "div",
    { class: "gp-narrow-only", dataset: { gpLayout: "cards" } },
    ...[...groups].map(([g, list]) =>
      h(
        "div",
        { class: "gp-section" },
        h("div", { class: "gp-group-title" }, icon("place"), g),
        ...list.map((k) =>
          h(
            "div",
            { class: "gp-card gp-row-card", tabindex: "0", dataset: { gpRow: k } },
            h("div", { class: "gp-row-head" }, h("span", { class: "gp-row-key" }, k), ...marks(k), typeTag(k), impTag(k), visitTag(k), h("span", { class: "gp-spacer" }), ...rowControls(mc, api, vm, k)),
            ...rowFields(mc, api, vm, k, PLACE_ORDER),
            whoHere(k),
          ),
        ),
      ),
    ),
  );
  const cap = moduleParams()?.地点簿?.cap;
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "place" } },
    ...floorBanners(vm, api, pctx),
    pageHead(mc, api, vm, "地点簿", [Number.isFinite(cap) ? h("span", { class: "gp-hint" }, `上限 ${cap}`) : null]),
    keys.length ? h("div", { class: "gp-cq" }, table, cards) : emptyNote("地点簿还没有行"),
    evictedBlock(mc, api, vm),
  );
}

// ------------------------------------------------------------------ 势力簿(D7 七 3,规格二)

const FACTION_ORDER = Object.freeze(["描述", "领袖", "据点", "状态"]);

export function renderFactionBook(vm, api) {
  ensurePageCss();
  const mc = modCtx(vm, api, FACTION);
  const { pctx, rows, keys, sysRows, def } = mc;
  const core = buildHookCore(pctx.view);
  const statusMeta = def?.fields?.状态;
  const byTouched = (a, b) =>
    (Number(sysRows?.[b]?.touched) || 0) - (Number(sysRows?.[a]?.touched) || 0) || (Number(sysRows?.[b]?.born) || 0) - (Number(sysRows?.[a]?.born) || 0) || a.localeCompare(b);
  const alive = keys.filter((k) => factionState(rows[k]) === "存续").sort(byTouched);
  const dead = keys.filter((k) => factionState(rows[k]) === "覆灭").sort(byTouched);
  // 领袖旁的〔已死亡〕〔永久退场〕只在渲染时派生,不写入存储(规格二8)
  const leaderText = (k) => {
    const raw = rows[k].领袖;
    if (isBlank(raw)) return null;
    const name = resolveLeader(core, raw);
    const st = name ? core.retired.get(name) : null;
    return h("span", {}, fmtValue(raw), st ? h("span", { class: "gp-muted" }, `〔${st}〕`) : null);
  };
  const marks = (k) => [sysRows?.[k]?.check ? tag("待核对", "warn", { title: "领袖本轮刚退场,请核对这一行" }) : null, sysRows?.[k]?.pin ? tag("钉选", "info") : null];
  const card = (k) =>
    h(
      "div",
      { class: "gp-card gp-row-card", tabindex: "0", dataset: { gpRow: k } },
      h("div", { class: "gp-row-head" }, h("span", { class: "gp-row-key" }, k), enumTag(statusMeta, rows[k].状态 ?? "存续"), ...marks(k), h("span", { class: "gp-spacer" }), ...rowControls(mc, api, vm, k)),
      ...rowFields(mc, api, vm, k, FACTION_ORDER),
      leaderText(k) ? h("div", { class: "gp-small" }, h("span", { class: "gp-muted" }, "领袖 "), leaderText(k)) : null,
    );
  const tableOf = (list) =>
    h(
      "div",
      { class: "gp-table-wrap" },
      h(
        "table",
        { class: "gp-table" },
        h("thead", {}, h("tr", {}, ...["行键", "描述", "领袖", "据点", "状态", ""].map((t) => h("th", {}, t)))),
        h(
          "tbody",
          {},
          ...list.map((k) =>
            h(
              "tr",
              { dataset: { gpRow: k } },
              h("td", {}, h("span", { class: "gp-row-key" }, k), ...marks(k)),
              cellOf(mc, api, vm, k, "描述"),
              cellOf(mc, api, vm, k, "领袖", { display: leaderText(k) || undefined }),
              cellOf(mc, api, vm, k, "据点"),
              cellOf(mc, api, vm, k, "状态", { display: enumTag(statusMeta, rows[k].状态 ?? "存续") }),
              h("td", {}, h("span", { class: "gp-actions" }, ...rowControls(mc, api, vm, k))),
            ),
          ),
        ),
      ),
    );
  const softCap = moduleParams()?.势力簿?.soft_cap;
  const over = Number.isFinite(softCap) && keys.length > softCap;
  const deadBlock = dead.length
    ? detailsBlock(`已覆灭(${dead.length})`, [h("div", { class: "gp-wide-only" }, tableOf(dead)), h("div", { class: "gp-narrow-only" }, ...dead.map(card))], {
        attrs: { dataset: { gpDead: "1" } },
      })
    : null;
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "faction" } },
    ...floorBanners(vm, api, pctx),
    pageHead(mc, api, vm, "势力簿", [Number.isFinite(softCap) ? h("span", { class: "gp-hint" }, `软上限 ${softCap}`) : null]),
    over ? h("div", { class: "gp-hint" }, "势力簿暂时超出软上限:剩下的行都受保护,下一轮再淘汰") : null,
    keys.length
      ? h(
          "div",
          { class: "gp-cq" },
          alive.length ? h("div", { class: "gp-wide-only", dataset: { gpLayout: "table" } }, tableOf(alive)) : null,
          h("div", { class: "gp-narrow-only", dataset: { gpLayout: "cards" } }, ...alive.map(card)),
          alive.length ? null : emptyNote("没有存续的势力"),
          deadBlock,
        )
      : emptyNote("势力簿还没有行"),
    evictedBlock(mc, api, vm),
  );
}

// ------------------------------------------------------------------ 近期目标(D7 七 3,规格一(六)2、规格七4)

const GOAL_ORDER = Object.freeze(["目标", "进展", "锚词"]);

// "未命中 k/idle"小环:离闲置清理还差几条有效输入
function missRing(miss, idle) {
  const k = Math.max(0, Number(miss) || 0);
  const n = Math.max(1, Number(idle) || 1);
  const r = 6;
  const circ = 2 * Math.PI * r;
  const frac = Math.min(1, k / n);
  return h(
    "span",
    { class: "gp-miss", title: `未命中 ${k}/${n}:连续 ${n} 条有效输入没提到就清理` },
    h(
      "svg:svg",
      { class: "gp-miss-ring", viewBox: "0 0 16 16", "aria-hidden": "true" },
      h("svg:circle", { class: "gp-ring-track", cx: "8", cy: "8", r: String(r) }),
      h("svg:circle", { class: "gp-ring-value", cx: "8", cy: "8", r: String(r), "stroke-dasharray": circ.toFixed(2), "stroke-dashoffset": (circ * (1 - frac)).toFixed(2) }),
    ),
    `未命中 ${k}/${n}`,
  );
}

export function renderRecentGoals(vm, api) {
  ensurePageCss();
  const mc = modCtx(vm, api, GOAL);
  const { pctx, rows, keys, sysRows } = mc;
  const idle = moduleParams()?.近期目标?.idle_inputs ?? PARAM_RANGES.近期目标.idle_inputs.dflt;
  const active = Array.isArray(api?.activeModules) ? api.activeModules : Object.entries(vm?.modules || {}).filter(([, m]) => m?.active).map(([k]) => k);
  let inj = {};
  try {
    inj = PD.goalInjectionStatus(api?.chat ?? [], vm.idx, { pipeline: vm.pipeline, activeModules: active, bodyOf: api?.bodyOf });
  } catch (err) {
    console.error("[记恶面板] 近期目标注入重算出错", err);
    inj = {};
  }
  const statusOf = (k) => inj[k] || { injected: false, reason: "本楼新建" };
  const sysOf = (k) => (isPlainObject(sysRows?.[k]) ? sysRows[k] : {});
  const injTag = (k) => {
    const s = statusOf(k);
    return s.injected ? tag("本楼生成时:已注入", "ok") : tag(`未注入 · ${s.reason ?? "未命中"}`, "muted");
  };
  const goalCard = (k) => {
    const r = rows[k];
    const sys = sysOf(k);
    const anchors = Array.isArray(r.锚词) ? r.锚词 : isBlank(r.锚词) ? [] : [r.锚词];
    return h(
      "div",
      { class: "gp-card gp-row-card", tabindex: "0", dataset: { gpRow: k, gpInjected: statusOf(k).injected ? "1" : "0" } },
      h("div", { class: "gp-row-head" }, h("span", { class: "gp-row-key" }, k), injTag(k), h("span", { class: "gp-spacer" }), ...rowControls(mc, api, vm, k)),
      ...rowFields(mc, api, vm, k, GOAL_ORDER),
      h(
        "div",
        { class: "gp-row gp-wrap gp-small gp-muted" },
        anchors.length ? h("span", { class: "gp-row gp-wrap" }, "锚词", ...anchors.map((a) => tag(fmtValue(a), "info"))) : null,
        Number.isFinite(sys.born) ? h("span", {}, `诞生轮 ${sys.born}`) : null,
        Number.isFinite(sys.hit_round) ? h("span", {}, `命中轮 ${sys.hit_round}`) : null,
        missRing(sys.miss, idle),
        sys.src ? tag(`来源 ${sys.src}`, "muted") : null,
      ),
    );
  };
  // 宽屏表格(D7 七 3):行键、目标、进展、锚词、诞生轮、命中轮、未命中小环、注入状态、操作
  const goalTable = (list) =>
    h(
      "div",
      { class: "gp-table-wrap" },
      h(
        "table",
        { class: "gp-table" },
        h("thead", {}, h("tr", {}, ...["行键", "目标", "进展", "锚词", "诞生轮", "命中轮", "未命中", "注入", ""].map((t) => h("th", {}, t)))),
        h(
          "tbody",
          {},
          ...list.map((k) => {
            const sys = sysOf(k);
            return h(
              "tr",
              { dataset: { gpRow: k, gpInjected: statusOf(k).injected ? "1" : "0" } },
              h("td", {}, h("span", { class: "gp-row-key" }, k), sys.src ? h("div", { class: "gp-muted gp-tiny" }, `来源 ${sys.src}`) : null),
              cellOf(mc, api, vm, k, "目标"),
              cellOf(mc, api, vm, k, "进展"),
              cellOf(mc, api, vm, k, "锚词"),
              h("td", { class: "gp-num" }, Number.isFinite(sys.born) ? String(sys.born) : ""),
              h("td", { class: "gp-num" }, Number.isFinite(sys.hit_round) ? String(sys.hit_round) : ""),
              h("td", {}, missRing(sys.miss, idle)),
              h("td", {}, injTag(k)),
              h("td", {}, h("span", { class: "gp-actions" }, ...rowControls(mc, api, vm, k))),
            );
          }),
        ),
      ),
    );
  // 两种排版都生成,由共享样式按容器宽度切换
  const layout = (list) =>
    h(
      "div",
      { class: "gp-cq" },
      h("div", { class: "gp-wide-only", dataset: { gpLayout: "table" } }, goalTable(list)),
      h("div", { class: "gp-narrow-only gp-col", dataset: { gpLayout: "cards" } }, ...list.map(goalCard)),
    );
  const injectedKeys = keys.filter((k) => statusOf(k).injected);
  const otherKeys = keys.filter((k) => !statusOf(k).injected);
  const evNow = evictedList(mc, api, vm, { thisRound: true });
  const evOld = evictedList(mc, api, vm, { thisRound: false });
  // 默认折叠的"未注入"区:本楼未放行的行(可看、可编辑)与本楼的淘汰行(可恢复)(评审 R1-F11)
  const notInjected =
    otherKeys.length || evNow.length
      ? detailsBlock(
          `未注入(${otherKeys.length + evNow.length})`,
          [otherKeys.length ? layout(otherKeys) : null, evNow.length ? h("div", { class: "gp-sub-title" }, "本轮淘汰") : null, ...evNow],
          { attrs: { dataset: { gpNotInjected: "1" } } },
        )
      : null;
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "goals" } },
    ...floorBanners(vm, api, pctx),
    pageHead(mc, api, vm, "近期目标", [h("span", { class: "gp-hint" }, `闲置 ${idle} 条有效输入未命中即清理`)]),
    injectedKeys.length ? layout(injectedKeys) : emptyNote("本楼生成时没有注入近期目标"),
    notInjected,
    evOld.length ? h("div", { class: "gp-section" }, h("div", { class: "gp-sub-title" }, icon("history"), "更早的淘汰记录"), ...evOld) : null,
  );
}

// ------------------------------------------------------------------ 分派

export function renderModule(vm, api, module) {
  if (module === PLACE) return renderPlaceBook(vm, api);
  if (module === FACTION) return renderFactionBook(vm, api);
  if (module === GOAL) return renderRecentGoals(vm, api);
  return h("div", { class: "gp-page" }, emptyNote("未知模块"));
}

export function render(vm, api) {
  const byPage = { place: PLACE, faction: FACTION, goals: GOAL };
  return renderModule(vm, api, api?.module || byPage[api?.page] || PLACE);
}
