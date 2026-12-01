// 世界页与主角页(10/6 由原概览页拆分):世界页是本楼概览与世界字段,顶部是继承楼横幅、带入横幅与待确认删除
// (D7 七-乙(二)、D7 十 8、13);主角页是主角卡片。
// 纯渲染函数:render(vm, api) → Element,也用于浮层对话框里打开不在界面中的楼。字段值一律纯文本。
// 本文件没有顶层副作用。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import {
  atmoTag,
  banner,
  commitVia,
  editBtn,
  emptyFieldChips,
  emptyNote,
  ensurePageCss,
  entryOrCommit,
  fieldLine,
  floorBanners,
  isBlank,
  keyOf,
  lockBtn,
  makeTarget,
  oldFieldsBlock,
  pageCtx,
  pathLabel,
  sectionTitle,
  detailsBlock,
  tag,
  textBtn,
} from "./panel_bar.js";
import { isPlainObject } from "../status_roots.js";
import { decodePathKey } from "../v7/paths.js";
import { originOverlayCount } from "../v7/meta.js";
import { getModuleDef } from "../v7/registry.js";

// 世界字段的显示顺序:时间、地点、天气、氛围在前,百科默认折叠放最后(D7 七 1)
const WORLD_ORDER = Object.freeze(["时间", "当前地点", "天气", "氛围标签", "力量动态", "社会事件", "媒体焦点", "环境设定", "规则设定"]);
const USER_ORDER = Object.freeze(["信息", "持有物品", "持有金钱"]);

function activeModulesOf(vm, api) {
  if (Array.isArray(api?.activeModules)) return api.activeModules;
  return Object.entries(vm?.modules || {})
    .filter(([, m]) => m?.active)
    .map(([k]) => k);
}

// ------------------------------------------------------------------ 顶部横幅

// 带入横幅(D7 十 8):本格第一次抽取完成后,origin 记着上一个回复的手改而且还没带入时出现;
// 本格还没有快照但种子里有手改时,只提示"同步后可带入"。条数不计删除标记的 "#add:" 条目(实现期修订三 2)
function carryBannerEl(vm, api, pctx) {
  const origin = vm?.own && isPlainObject(vm.origin) ? vm.origin : null;
  const n = originOverlayCount(origin);
  if (origin && n > 0 && origin.carried !== true) {
    const common = { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, origin };
    const buttons = pctx.isV7
      ? [
          textBtn("带入", () => entryOrCommit(api, pctx, "carryBanner", { ...common, action: "carry" }, "carrySwipeEdits", {}), {
            iconName: "confirm",
            entry: "carry",
            primary: true,
          }),
          textBtn("不带入", () => entryOrCommit(api, pctx, "carryBanner", { ...common, action: "dismiss" }, "dismissCarry", {}), {
            iconName: "cancel",
            entry: "carry-dismiss",
          }),
        ]
      : [];
    return banner("info", [icon("undo"), h("span", {}, `上一个回复有 ${n} 处手改,可一键带入`), ...buttons], { dataset: { gpEntry: "carry-banner" } });
  }
  const seedOrigin = !vm?.own && isPlainObject(vm?.seed?.origin) ? vm.seed.origin : null;
  const m = originOverlayCount(seedOrigin);
  if (seedOrigin && m > 0) {
    return banner("info", [icon("undo"), h("span", {}, `上一个回复有 ${m} 处手改,同步后可带入`)], { dataset: { gpEntry: "carry-banner" } });
  }
  return null;
}

// 待确认删除(D0 五(五)24、D7 十 13):模型、指令、GC 对真角色的删除已转为永久退场,等你确认或忽略
function pendingDeleteBlock(vm, api, pctx) {
  const list = Array.isArray(vm?.pendingDelete) ? vm.pendingDelete.filter((p) => p && p.k) : [];
  if (!list.length) return null;
  const rows = list.map((p) => {
    const d = decodePathKey(String(p.k));
    const segs = Array.isArray(d?.segs) ? d.segs : [];
    const name = segs[1] ?? pathLabel(p.k);
    const root = segs[0] ?? "";
    const actions = pctx.editable
      ? [
          textBtn("确认删除", () => commitVia(api, pctx, "confirmPendingDelete", { entityKey: p.k }), { iconName: "delete", tone: "danger", entry: "pending-confirm" }),
          textBtn("忽略", () => commitVia(api, pctx, "dismissPendingDelete", { entityKey: p.k }), { iconName: "cancel", entry: "pending-dismiss" }),
        ]
      : [];
    return h(
      "div",
      { class: "gp-row gp-wrap", dataset: { gpPath: String(p.k) } },
      h("span", { class: "gp-strong" }, String(name)),
      root ? tag(root, "muted") : null,
      h("span", { class: "gp-muted gp-small" }, `由${p.from ?? "未知来源"}删除,已先标为永久退场${Number.isFinite(p.round) ? ` · 第 ${p.round} 轮` : ""}`),
      h("span", { class: "gp-spacer" }),
      ...actions,
    );
  });
  return banner("warn", [h("div", { class: "gp-col", style: { flex: "1 1 auto" } }, h("div", { class: "gp-strong" }, icon("warning"), " 待确认删除"), ...rows)], {
    dataset: { gpEntry: "pending-delete" },
  });
}

// ------------------------------------------------------------------ 世界与主角

function worldSection(vm, api, pctx) {
  const root = "世界";
  const def = getModuleDef(root);
  const w = isPlainObject(pctx.view.世界) ? pctx.view.世界 : {};
  const rootKey = keyOf(root);
  const rows = [];
  const empties = [];
  for (const f of WORLD_ORDER) {
    const meta = def?.fields?.[f] ?? null;
    const v = w[f];
    let note = null;
    // 地点与天气旁小字显示正文时间轴抽取值作对照(D7 七 1)
    if (f === "当前地点" && vm?.timelinePlace) note = `正文时间轴:${vm.timelinePlace}`;
    if (f === "天气" && vm?.timelineWeather) note = `正文时间轴:${vm.timelineWeather}`;
    if (isBlank(v) && !note) {
      empties.push({ field: f, meta });
      continue;
    }
    const spec = { root, field: f, meta, value: v, parents: [rootKey], note };
    if (f === "氛围标签" && vm?.atmo) spec.display = atmoTag(vm.atmo);
    rows.push(fieldLine(pctx, api, vm, spec));
  }
  const cyclo = w.百科;
  const cycloBlock = !isBlank(cyclo)
    ? detailsBlock("百科", [h("div", { class: "gp-fields" }, fieldLine(pctx, api, vm, { root, field: "百科", meta: def?.fields?.百科, value: cyclo, parents: [rootKey] }))], {
        attrs: { dataset: { gpField: "百科" } },
      })
    : null;
  if (isBlank(cyclo)) empties.push({ field: "百科", meta: def?.fields?.百科 });
  return h(
    "section",
    { class: "gp-section", dataset: { gpSection: "world" } },
    sectionTitle("世界", { iconName: "weather", extras: [lockBtn(pctx, api, vm, { key: rootKey, scope: "module", label: "世界" })] }),
    rows.length ? h("div", { class: "gp-fields" }, ...rows) : emptyNote("没有世界字段"),
    cycloBlock,
    emptyFieldChips(pctx, api, vm, { root, fields: empties }),
    oldFieldsBlock(pctx, api, def, w),
  );
}

function userSection(vm, api, pctx) {
  const root = "_user";
  const def = getModuleDef(root);
  const u = isPlainObject(pctx.view._user) ? pctx.view._user : {};
  const rootKey = keyOf(root);
  const rows = [];
  const empties = [];
  for (const f of USER_ORDER) {
    const meta = def?.fields?.[f] ?? null;
    if (isBlank(u[f])) {
      empties.push({ field: f, meta });
      continue;
    }
    rows.push(fieldLine(pctx, api, vm, { root, field: f, meta, value: u[f], parents: [rootKey] }));
  }
  return h(
    "section",
    { class: "gp-section gp-card", dataset: { gpSection: "user" } },
    sectionTitle("主角", { iconName: "user", extras: [lockBtn(pctx, api, vm, { key: rootKey, scope: "module", label: "主角" })] }),
    rows.length ? h("div", { class: "gp-fields" }, ...rows) : emptyNote("主角没有记录"),
    emptyFieldChips(pctx, api, vm, { root, fields: empties }),
    oldFieldsBlock(pctx, api, def, u),
  );
}

// 本楼概览(grudge_brief;只认 to 等于本格可信 floor_uid 的那一份);最新状态楼可手改(commitBrief)
function briefSection(vm, api, pctx) {
  const b = vm?.brief || null;
  const target = makeTarget("brief", { root: "概览", pathKey: "概览", value: b?.text ?? "", intent: b ? "edit" : "add" });
  const pencil = vm?.own ? editBtn(pctx, api, vm, target, b ? "编辑本楼概览" : "写本楼概览") : null;
  return h(
    "section",
    { class: "gp-section", dataset: { gpSection: "brief" } },
    sectionTitle("本楼概览", { iconName: "clock", extras: [pencil] }),
    b
      ? h(
          "div",
          { class: "gp-row gp-wrap" },
          h("span", { class: "gp-pre" }, b.text),
          b.src ? tag(String(b.src), "muted", { title: "来源" }) : null,
          b.truncated ? tag("已截断", "warn") : null,
        )
      : emptyNote("本楼没有概览"),
  );
}

// ------------------------------------------------------------------ 入口

// "世界"页(页签 id 仍为 overview):本楼的提示横幅、本楼概览、世界字段。10/6 起主角单独成页,
// 地点簿、势力簿、近期目标各有页签不再在这里摘要,本轮变化在系统工具的"本楼变更"里看
export function renderOverview(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "overview" } },
    ...floorBanners(vm, api, pctx),
    carryBannerEl(vm, api, pctx),
    pendingDeleteBlock(vm, api, pctx),
    briefSection(vm, api, pctx),
    worldSection(vm, api, pctx),
  );
}

// "主角"页
export function renderUserPage(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  return h("div", { class: "gp-page", dataset: { gpView: "user" } }, userSection(vm, api, pctx));
}


export function render(vm, api) {
  return renderOverview(vm, api);
}
