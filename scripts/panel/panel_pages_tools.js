// 工具页(D7 七 7):重新提取本楼、自然语言修改、基线重置、清理废弃字段、从当前剧情初始化地点簿 /
// 势力簿、对比任意两楼、复制为文本与导出 JSON、锁定清单、体积、副模型用量表、保存状态、打开记恶设置;
// v6 卡只显示不写数据的项,另给"本卡为 v6,升级后可编辑"入口。
// 指令预览与模块初始化必须在串行锁内调用 runner(D0 三 乙 4):只经 status_logic 的 runLockedPreview 进行,
// 缺席时拒绝预览(不退回任何会直接写楼的路径);基线重置与清理按 D4 十六 先 commit.previewDirect
// 预览,确认后 commitPreviewToken。纯渲染函数,无顶层副作用;按钮点下才动态加载引擎与 status_logic。
import { h } from "./panel_dom.js";
import { icon } from "./panel_icons.js";
import * as PD from "./panel_data.js";
import {
  COMMIT_LABELS,
  SCOPE_LABELS,
  changeLine,
  commitVia,
  editEntry,
  emptyNote,
  ensurePageCss,
  floorBanners,
  fmtValue,
  openPreviewDialog,
  pageCtx,
  pathLabel,
  say,
  tag,
  textBtn,
  uiState,
  undoRedo,
} from "./panel_bar.js";
import { reportIncidentMerged, objectToYaml } from "../utils.js";
import { isPlainObject } from "../status_roots.js";
import { RESET_SCOPES, buildEffectiveRegistry } from "../v7/registry.js";
import { getCardModuleConfig, getGlobalV7Config, isBriefActive } from "../status_v7_settings.js";

const TEN_MIN = 10 * 60 * 1000;
const INIT_MODULES = Object.freeze(["地点簿", "势力簿"]);

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

function tool(title, iconName, children, data = {}) {
  const kids = (Array.isArray(children) ? children : [children]).filter((x) => x !== null && x !== undefined && x !== false);
  return h("section", { class: "gp-tool", dataset: { gpTool: data.id || title } }, h("div", { class: "gp-tool-title" }, icon(iconName), title), ...kids);
}

// ------------------------------------------------------------------ 串行锁内的预览

let statusLogicPromise = null;
function loadStatusLogic() {
  if (!statusLogicPromise) {
    statusLogicPromise = import("../status_logic.js").catch((err) => {
      statusLogicPromise = null;
      console.error("[记恶面板] 状态模块加载失败", err);
      return null;
    });
  }
  return statusLogicPromise;
}

// kind:"directive" | "module_init";返回 PreviewResult。
// 只走 runLockedPreview + v7 runner 这一条路;任一缺席(v7 没加载成功、集成还没接上)一律不预览、不写入。
// 不退回 triggerDirectiveUpdate:它的非 v7 路径会直接调副模型并写楼,"预览"按钮绝不能在用户确认前写数据
// statusLogic 只供单测注入;缺省按需动态加载 status_logic
async function lockedPreview(api, kind, args, statusLogic = undefined) {
  const runner = typeof api?.getRunner === "function" ? await api.getRunner() : null;
  const sl = statusLogic === undefined ? await loadStatusLogic() : statusLogic;
  const fnName = kind === "directive" ? "runDirectivePreview" : "runModuleInit";
  if (sl && typeof sl.runLockedPreview === "function" && runner && typeof runner[fnName] === "function") {
    return sl.runLockedPreview(({ lockToken } = {}) => runner[fnName]({ ...args, lockToken }));
  }
  return { ok: false, code: "not_ready", reason: "预览入口尚未接入,没有调用模型,也没有写入", token: null, preview: null };
}

async function runPreview(api, label, producer, statusEl) {
  statusEl.textContent = `正在生成${label}预览…`;
  let res;
  try {
    res = await producer();
  } catch (err) {
    console.error(`[记恶面板] ${label}预览出错`, err);
    reportIncidentMerged("panel_commit", `${api?.chatId ?? ""}|preview_${label}`, TEN_MIN, "panel_preview_exception", String(err?.stack || err).slice(0, 2000));
    res = { ok: false, reason: String(err?.message || err) };
  }
  if (!res?.ok || !res.token) {
    statusEl.textContent = `未能生成预览:${res?.reason || COMMIT_LABELS[res?.code] || res?.code || "未知原因"}`;
    return null;
  }
  statusEl.textContent = "";
  openPreviewDialog(api, { title: `${label}预览`, result: res, onCommitted: () => (statusEl.textContent = "已写入") });
  return res;
}

// 基线重置与清理:按引擎的确定性函数算变更行,再经 commit.previewDirect 预览(D4 十六)
async function directPreview(api, pctx, { purpose, source, buildOps }) {
  let engine = null;
  try {
    engine = await import("../v7/engine.js");
  } catch (_e) {
    engine = null;
  }
  if (!engine) return { ok: false, code: "not_ready", reason: "v7 引擎尚未加载", token: null };
  // 与 runner、commit 同一口径的有效注册表:卡上配置 > 全局 > 代码(D1 六)
  const read = (fn, dflt) => {
    try {
      return fn();
    } catch (_e) {
      return dflt;
    }
  };
  const registry = buildEffectiveRegistry({
    cardConfig: read(getCardModuleConfig, null),
    globalConfig: read(getGlobalV7Config, null),
    activeModules: Array.isArray(api?.activeModules) ? api.activeModules : [],
    briefActive: read(isBriefActive, false) === true,
  });
  const ops = buildOps(engine, registry);
  if (!Array.isArray(ops)) return { ok: false, code: "not_ready", reason: "引擎缺少对应的函数", token: null };
  if (!ops.length) return { ok: false, code: "unchanged", reason: "没有可处理的字段", token: null };
  const commit = typeof api?.getCommit === "function" ? await api.getCommit() : null;
  if (!commit || typeof commit.previewDirect !== "function") return { ok: false, code: "not_ready", reason: "提交接口尚未就位", token: null };
  return commit.previewDirect({ msgId: pctx.idx, mode: pctx.mode, ops, metaOps: [], source, purpose, expect: pctx.expect });
}

// ------------------------------------------------------------------ 各工具

function syncTool(vm, api) {
  if (!vm?.isLatestAi && vm?.role !== "latest_ai_pending") return null;
  return tool("重新提取本楼", "refresh", [
    h("div", { class: "gp-hint" }, vm?.pipeline === "v7" ? "按血统重算本楼状态;手改与锁在重提取后保留" : "按 v6 管线重新同步本楼"),
    textBtn("立即同步本楼", () => api?.triggerSync?.(), { iconName: "refresh", entry: "sync" }),
  ], { id: "sync" });
}

function directiveTool(vm, api, pctx) {
  if (!pctx.isV7 || !(pctx.latest || vm?.role === "latest_ai_pending")) return null;
  const st = uiState(api, "tools", { text: "" });
  const status = h("div", { class: "gp-hint", role: "status" });
  const ta = h("textarea", {
    class: "gp-textarea",
    rows: "3",
    "aria-label": "自然语言修改",
    placeholder: "用自然语言描述要怎样改状态",
    value: st.text,
    oninput: (e) => (st.text = String(e.target?.value ?? "")),
  });
  return tool("自然语言修改", "edit", [
    h("div", { class: "gp-hint" }, "先预览变更(增删改与被拦原因),确认后才写入,确认时不再调用模型"),
    ta,
    h(
      "div",
      { class: "gp-row" },
      textBtn(
        "预览",
        () => {
          const text = String(st.text || "").trim();
          if (!text) {
            status.textContent = "请先写下要改什么";
            return;
          }
          runPreview(api, "自然语言修改", () => lockedPreview(api, "directive", { text }), status);
        },
        { iconName: "eye", entry: "directive-preview", primary: true },
      ),
    ),
    status,
  ], { id: "directive" });
}

function resetTool(vm, api, pctx) {
  if (!pctx.editable) return null;
  const st = uiState(api, "tools-reset", { scopes: null });
  const active = Array.isArray(api?.activeModules) ? api.activeModules : [];
  const scopes = Object.entries(RESET_SCOPES).filter(([, def]) => !def.module || active.includes(def.module));
  if (!st.scopes) st.scopes = Object.fromEntries(scopes.map(([k, def]) => [k, !!def.defaultOn]));
  const status = h("div", { class: "gp-hint", role: "status" });
  const labels = { 离场瞬时: "离场角色的瞬时字段(身体状态、身体详情)", 世界时事: "世界时事(社会事件、媒体焦点)", 近期目标清空: "清空近期目标" };
  return tool("基线重置", "broom", [
    ...scopes.map(([k]) =>
      h(
        "label",
        { class: "gp-check" },
        h("input", { type: "checkbox", checked: !!st.scopes[k], dataset: { gpScope: k }, onchange: (e) => (st.scopes[k] = !!e.target?.checked) }),
        labels[k] || k,
      ),
    ),
    h(
      "div",
      { class: "gp-row" },
      textBtn(
        "预览",
        () => {
          // 只取当前可见的范围:模块关掉后,之前勾过的"清空近期目标"不再参与
          const chosen = scopes.map(([k]) => k).filter((k) => st.scopes[k]);
          if (!chosen.length) {
            status.textContent = "请至少勾选一个范围";
            return;
          }
          runPreview(
            api,
            "基线重置",
            () =>
              directPreview(api, pctx, {
                purpose: "reset",
                source: "重置",
                buildOps: (engine, registry) => (typeof engine.buildBaselineResetOps === "function" ? engine.buildBaselineResetOps(vm.data, registry, chosen) : null),
              }),
            status,
          );
        },
        { iconName: "eye", entry: "reset-preview" },
      ),
    ),
    status,
  ], { id: "reset" });
}

function cleanupTool(vm, api, pctx) {
  if (!pctx.editable) return null;
  const status = h("div", { class: "gp-hint", role: "status" });
  return tool("清理废弃字段", "broom", [
    h("div", { class: "gp-hint" }, "删除字段表之外的旧字段、英文漂移键与下划线键;先预览将删除的路径"),
    textBtn(
      "预览",
      () =>
        runPreview(
          api,
          "清理废弃字段",
          () =>
            directPreview(api, pctx, {
              purpose: "cleanup",
              source: "你",
              buildOps: (engine, registry) => (typeof engine.buildDeprecatedCleanupOps === "function" ? engine.buildDeprecatedCleanupOps(vm.data, registry) : null),
            }),
          status,
        ),
      { iconName: "eye", entry: "cleanup-preview" },
    ),
    status,
  ], { id: "cleanup" });
}

function moduleInitTool(vm, api, pctx) {
  if (!pctx.isV7 || !(pctx.latest || vm?.role === "latest_ai_pending")) return null;
  const active = Array.isArray(api?.activeModules) ? api.activeModules : [];
  const mods = INIT_MODULES.filter((m) => active.includes(m));
  if (!mods.length) return null;
  const status = h("div", { class: "gp-hint", role: "status" });
  return tool("从当前剧情初始化", "bolt", [
    h("div", { class: "gp-hint" }, "按当前剧情为簿册建行;先预览,确认后写入"),
    h(
      "div",
      { class: "gp-row gp-wrap" },
      ...mods.map((m) =>
        textBtn(m, () => runPreview(api, `${m}初始化`, () => lockedPreview(api, "module_init", { module: m }), status), { iconName: "plus", entry: "module-init", extraData: { gpModule: m } }),
      ),
    ),
    status,
  ], { id: "module-init" });
}

// 对比任意两楼(diffViews,叶子级,列表按项对齐)
function compareTool(vm, api) {
  const floors = PD.buildTimeline(api?.chat ?? [], { bodyOf: api?.bodyOf }).filter((r) => r.own);
  if (floors.length < 2) return null;
  const st = uiState(api, "tools-compare", { a: null, b: null });
  const idxs = floors.map((r) => r.idx);
  if (!idxs.includes(st.b)) st.b = vm?.own && idxs.includes(vm.idx) ? vm.idx : idxs[idxs.length - 1];
  if (!idxs.includes(st.a)) st.a = idxs[Math.max(0, idxs.indexOf(st.b) - 1)];
  const out = h("div", { class: "gp-col", dataset: { gpCompare: "1" } });
  const sel = (which) =>
    h(
      "select",
      { class: "gp-select", "aria-label": which === "a" ? "对比楼甲" : "对比楼乙", value: String(st[which]), onchange: (e) => (st[which] = Number(e.target?.value)) },
      ...floors.map((r) => h("option", { value: String(r.idx) }, `#${r.idx}${r.time ? ` · ${r.time}` : ""}`)),
    );
  const run = () => {
    const a = PD.readSlot(api?.chat ?? [], st.a, { bodyOf: api?.bodyOf, lineage: false });
    const b = PD.readSlot(api?.chat ?? [], st.b, { bodyOf: api?.bodyOf, lineage: false });
    const diff = PD.diffViews(a?.data ?? {}, b?.data ?? {});
    out.replaceChildren(h("div", { class: "gp-muted gp-small" }, `#${st.a} → #${st.b}:${diff.length} 处不同`), ...(diff.length ? diff.map((c) => changeLine(c)) : [emptyNote("两楼业务数据相同")]));
  };
  return tool("对比任意两楼", "search", [h("div", { class: "gp-row gp-wrap" }, sel("a"), h("span", { class: "gp-muted" }, "→"), sel("b"), textBtn("对比", run, { iconName: "search", entry: "compare" })), out], { id: "compare" });
}

function exportTool(vm, api) {
  if (!isPlainObject(vm?.data)) return null;
  const copyYaml = () => {
    let text = "";
    try {
      // objectToYaml 读 window.jsyaml;没有浏览器全局时直接用 JSON
      text = typeof globalThis.window !== "undefined" ? objectToYaml(PD.stampedView(vm.data)) : "";
    } catch (_e) {
      text = "";
    }
    if (!text || text.startsWith("[object")) text = JSON.stringify(PD.stampedView(vm.data), null, 2);
    Promise.resolve(api?.copyText?.(text)).then((ok) => say(api, ok ? "已复制本楼状态" : "复制失败", ok ? "success" : "warning"));
  };
  const exportJson = () => api?.downloadJson?.(`grudge_data_${vm.dataFrom ?? vm.idx}.json`, vm.data);
  return tool("复制与导出", "export", [
    h("div", { class: "gp-hint" }, vm.own ? "本楼业务视图(时效按原格式渲染)与完整 grudge_data" : `本楼没有自有快照,内容取自 #${vm.dataFrom}`),
    h("div", { class: "gp-row gp-wrap" }, textBtn("复制为文本", copyYaml, { iconName: "copy", entry: "copy-yaml" }), textBtn("导出 JSON", exportJson, { iconName: "export", entry: "export-json" })),
  ], { id: "export" });
}

// 锁定清单:最新状态楼的全部生效锁,可解锁、改到期(D7 七 7)
function locksTool(vm, api, pctx) {
  if (!pctx.latest || !pctx.own) return null;
  const locks = PD.locksOf(pctx.meta, { round: pctx.round });
  const rows = locks.map((l) =>
    h(
      "div",
      { class: "gp-row gp-wrap", dataset: { gpPath: l.k } },
      icon("lock"),
      h("span", { class: "gp-mono gp-small" }, pathLabel(l.k)),
      tag(SCOPE_LABELS[l.scope] || l.scope, "muted"),
      h("span", { class: "gp-muted gp-small" }, l.until_round === null ? "永久" : `到第 ${l.until_round} 轮${l.remaining !== null ? `(剩 ${l.remaining} 轮)` : ""}`),
      h("span", { class: "gp-spacer" }),
      pctx.editable ? textBtn("解锁", () => commitVia(api, pctx, "removeLock", { pathKey: l.k }), { iconName: "unlock", entry: "unlock" }) : null,
      pctx.editable
        ? textBtn(
            "改到期",
            (e) => editEntry(api, "openLockDialog", { vm, msgId: pctx.idx, mode: pctx.mode, expect: pctx.expect, anchor: e.currentTarget, pathKey: l.k, scope: l.scope, lock: pctx.locks[l.k] ?? null, round: pctx.round }),
            { iconName: "clock", entry: "lock-expiry" },
          )
        : null,
    ),
  );
  return tool(`锁定清单(${locks.length})`, "lock", rows.length ? rows : [emptyNote("没有生效的锁")], { id: "locks" });
}

function sizeTool(vm, api) {
  const size = vm?.own ? PD.sizeOf(vm.data) : 0;
  const meta = vm?.own ? PD.metaSizeOf(vm.meta) : { total: 0, overlay: 0, oplog: 0 };
  const est = PD.chatSizeEstimate(api?.chat ?? []);
  const warn = size >= PD.SIZE_WARN_BYTES;
  return tool("体积", "save", [
    h(
      "div",
      { class: "gp-kv-small" },
      h("span", { class: "gp-muted" }, "本楼业务"),
      h("span", { class: warn ? "gp-size-warn" : null }, vm?.own ? `${fmtBytes(size)}${warn ? "(超过 64KB,只告警)" : ""}` : "没有自有快照"),
      h("span", { class: "gp-muted" }, "$meta"),
      h("span", {}, `${fmtBytes(meta.total)}(覆盖层 ${fmtBytes(meta.overlay)} · 操作日志 ${fmtBytes(meta.oplog)})`),
      h("span", { class: "gp-muted" }, "聊天总体积"),
      h("span", {}, `${fmtBytes(est.total)}(估算:变量 ${fmtBytes(est.vars)} · 正文 ${fmtBytes(est.text)} · ${est.floors} 楼)`),
    ),
  ], { id: "size" });
}

// 副模型用量表:最近 20 楼逐楼 token 与 finish_reason,另给合计、分布与命中率中位数(评审 R1-F13)
function usageTool(vm, api) {
  const u = PD.usageTable(api?.chat ?? [], { limit: 20, bodyOf: api?.bodyOf });
  if (!u.rows.length) return tool("副模型用量", "bolt", [emptyNote("最近的楼没有用量记录")], { id: "usage" });
  const num = (v) => (v === null || v === undefined ? "" : String(v));
  const pct = (v) => (v === null || v === undefined ? "" : `${Math.round(v * 100)}%`);
  const head = ["楼", "prompt", "命中", "未命中", "reasoning", "completion", "结束", "命中率"];
  return tool("副模型用量", "bolt", [
    h(
      "div",
      { class: "gp-table-wrap" },
      h(
        "table",
        { class: "gp-table", dataset: { gpUsage: "1" } },
        h("thead", {}, h("tr", {}, ...head.map((t, i) => h("th", { class: i > 0 && i < 6 ? "gp-num" : null }, t)))),
        h(
          "tbody",
          {},
          ...u.rows.map((r) =>
            h(
              "tr",
              {},
              h("td", {}, `#${r.idx}`),
              h("td", { class: "gp-num" }, num(r.prompt)),
              h("td", { class: "gp-num" }, num(r.hit)),
              h("td", { class: "gp-num" }, num(r.miss)),
              h("td", { class: "gp-num" }, num(r.reasoning)),
              h("td", { class: "gp-num" }, num(r.completion)),
              h("td", {}, fmtValue(r.finish_reason)),
              h("td", { class: "gp-num" }, pct(r.cacheRate)),
            ),
          ),
          h(
            "tr",
            {},
            h("td", { class: "gp-strong" }, "合计"),
            h("td", { class: "gp-num" }, num(u.sum.prompt)),
            h("td", { class: "gp-num" }, num(u.sum.hit)),
            h("td", { class: "gp-num" }, num(u.sum.miss)),
            h("td", { class: "gp-num" }, num(u.sum.reasoning)),
            h("td", { class: "gp-num" }, num(u.sum.completion)),
            h("td", {}, ""),
            h("td", { class: "gp-num" }, pct(u.medianCacheRate)),
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "gp-row gp-wrap gp-small" },
      h("span", { class: "gp-muted" }, "结束原因分布"),
      ...Object.entries(u.finishDist).map(([k, n]) => tag(`${k} ${n}`, k === "length" ? "warn" : "muted")),
      h("span", { class: "gp-muted" }, `命中率中位数 ${pct(u.medianCacheRate) || "无"}`),
    ),
  ], { id: "usage" });
}

function saveTool(vm, api) {
  const s = typeof api?.getSaveState === "function" ? api.getSaveState() : { unsaved: false };
  return tool("保存状态", "save", [
    s.unsaved
      ? h("div", { class: "gp-row" }, tag("未保存", "danger"), textBtn("重试保存", () => api?.retrySave?.(), { iconName: "save", entry: "save-retry" }))
      : h("div", { class: "gp-row" }, tag("已保存", "ok")),
  ], { id: "save" });
}

function undoTool(vm, api, pctx) {
  if (!pctx.editable) return null;
  return tool("撤销与重做", "undo", [
    h("div", { class: "gp-hint" }, "按本楼操作日志撤销或重做最后一次编辑;焦点在面板里时也可用 Ctrl+Z 与 Ctrl+Shift+Z"),
    h("div", { class: "gp-row" }, textBtn("撤销", () => undoRedo(api, "undo", vm.idx), { iconName: "undo", entry: "undo" }), textBtn("重做", () => undoRedo(api, "redo", vm.idx), { iconName: "redo", entry: "redo" })),
  ], { id: "undo" });
}

function settingsTool(vm, api, pctx) {
  return tool("设置", "filter", [
    h(
      "div",
      { class: "gp-row gp-wrap" },
      textBtn("打开记恶设置", () => api?.openSettings?.(), { iconName: "jump", entry: "open-settings" }),
      pctx.isV7 ? null : textBtn("本卡为 v6,升级后可编辑", () => api?.openUpgradeWizard?.(), { iconName: "bolt", entry: "upgrade", primary: true }),
    ),
  ], { id: "settings" });
}

// ------------------------------------------------------------------ 入口

export function renderTools(vm, api) {
  ensurePageCss();
  const pctx = pageCtx(vm, api);
  // v6 卡只显示不写数据的项(D7 七 7)
  const writeTools = pctx.isV7
    ? [directiveTool(vm, api, pctx), resetTool(vm, api, pctx), cleanupTool(vm, api, pctx), moduleInitTool(vm, api, pctx), undoTool(vm, api, pctx)]
    : [];
  return h(
    "div",
    { class: "gp-page", dataset: { gpView: "tools" } },
    ...floorBanners(vm, api, pctx),
    syncTool(vm, api),
    ...writeTools,
    compareTool(vm, api),
    exportTool(vm, api),
    locksTool(vm, api, pctx),
    sizeTool(vm, api),
    usageTool(vm, api),
    saveTool(vm, api),
    settingsTool(vm, api, pctx),
  );
}

export function render(vm, api) {
  return renderTools(vm, api);
}

// 仅供单测:串行锁内预览的取路(缺席时拒绝,不退回任何直接写楼的路径)
export const _toolsInternals = Object.freeze({ lockedPreview });
