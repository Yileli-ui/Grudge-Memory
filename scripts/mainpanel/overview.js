// 总览页:六块状态牌(每个功能开没开、进行到哪)、快捷操作、最近的问题。只读,改设置都跳到对应页。
import { esc, card, btn } from "./kit.js";
import { fetchIncidents, renderIncidentList, hasRecentIncidents } from "./incidents.js";
import { onPageShow, setDotProvider, refreshNavDots } from "./shell.js";
import { getSummarySettings, getLastSummarizedId, getLastSummarizedIndex } from "../summary_logic.js";
import { getStatusSettings } from "../status_logic.js";
import { resolvePipelineInfo } from "../status_v7_settings.js";
import { getGraphSettings, loadGraphView } from "../graph_logic.js";
import { safeGetChatWorldbookName } from "../worldbook_api.js";
import { isMasterEnabled } from "../utils.js";
import { getActiveCooldowns } from "../rag.js";

const ROOT = "grudge_memory_system";

function settings() {
  try {
    return SillyTavern.getContext().extensionSettings?.[ROOT] || {};
  } catch (e) {
    return {};
  }
}

function ctx() {
  try {
    return SillyTavern.getContext();
  } catch (e) {
    return null;
  }
}

// 本聊天最新一个带状态的楼
function latestStatusFloor(chat) {
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m || m.is_user) continue;
    const sw = m.swipe_id ?? 0;
    const vars = Array.isArray(m.variables) ? m.variables[sw] : m.variables;
    const d = vars?.grudge_data;
    if (d && typeof d === "object" && Object.keys(d).some((k) => !k.startsWith("$"))) return i;
  }
  return null;
}

async function worldbookStats() {
  const out = { slices: 0, batches: 0, volumes: 0, portrait: false, ok: false };
  try {
    if (!window.TavernHelper) return out;
    // 总览只读:找不到绑定的书时不顺手把同名世界书绑回本聊天
    const name = await safeGetChatWorldbookName({ rebind: false, notify: false });
    if (!name) return out;
    const entries = (await window.TavernHelper.getWorldbook(name)) || [];
    const chatId = ctx()?.getCurrentChatId?.();
    const batches = new Set();
    for (const e of entries) {
      const ex = e.extra || {};
      if (ex.createdBy === "grudge_summary" && Array.isArray(ex.history)) {
        for (const h of ex.history) {
          if (h?.source_file && chatId && h.source_file !== chatId) continue;
          out.slices++;
          if (h?.batch_id !== undefined) batches.add(h.batch_id);
        }
      } else if (ex.createdBy === "grudge_volume" && e.content) out.volumes++;
      if (/GRUDGE_Reflection_Container/.test(e.name || e.comment || "") && String(e.content || "").trim()) out.portrait = true;
    }
    out.batches = batches.size;
    out.ok = true;
  } catch (e) {
    /* 读不到就显示 — */
  }
  return out;
}

function tile({ icon, name, state, stateCls, lines, tags = "", go }) {
  return `<div class="gm-tile">
    <div class="gm-tile-head"><i class="fa-solid ${icon}"></i><span class="gm-tile-name">${esc(name)}</span><span class="gm-state ${stateCls}">${esc(state)}</span></div>
    <div class="gm-tile-lines">${lines.map((l) => `<span>${l}</span>`).join("")}</div>
    <div class="gm-tile-foot"><span>${tags}</span><span class="gm-tile-link" data-go="${go}">去设置 →</span></div>
  </div>`;
}

const B = (s) => `<b>${esc(s)}</b>`;

async function renderTiles() {
  const c = ctx();
  const s = settings();
  const chatOpen = !!c?.getCurrentChatId?.();
  const master = isMasterEnabled();
  const tiles = [];

  // 状态追踪
  let st = {};
  try {
    st = getStatusSettings() || {};
  } catch (e) {
    st = s.status || {};
  }
  const statusOn = st.status_enabled !== false;
  let pipe = { pipeline: "v6", source: "default" };
  try {
    pipe = resolvePipelineInfo();
  } catch (e) {
    /* 没有 v7 设置模块时按旧版 */
  }
  const floor = chatOpen ? latestStatusFloor(c.chat) : null;
  tiles.push(
    tile({
      icon: "fa-user-pen",
      name: "状态追踪",
      state: statusOn ? "● 开" : "○ 关",
      stateCls: statusOn ? "on" : "off",
      lines: [
        `本卡用 ${B(pipe.pipeline === "v7" ? "新版" : "旧版")}${chatOpen ? `,最新状态在 ${floor === null ? B("还没有") : B(`第 ${floor} 楼`)}` : ""}`,
        `状态模型:${esc(s.api?.status?.model || "没设")}`,
      ],
      tags: st.update_management?.panel_enabled ? `<span class="gm-tag">回复后先倒计时再更新</span>` : "",
      go: "status",
    }),
  );

  // 剧情总结
  let sum = {};
  try {
    sum = getSummarySettings() || {};
  } catch (e) {
    sum = s.summary || {};
  }
  const lastId = chatOpen ? getLastSummarizedId() : null;
  const lastIdx = chatOpen ? getLastSummarizedIndex() : null;
  const interval = Number(sum.trigger_interval) || 0;
  const hasProgress = typeof lastId === "number" && lastId >= 0;
  tiles.push(
    tile({
      icon: "fa-feather-pointed",
      name: "剧情总结",
      state: sum.auto_run ? "● 自动" : "○ 只手动",
      stateCls: sum.auto_run ? "on" : "off",
      lines: [
        chatOpen ? (hasProgress ? `已总结到 ${B(`第 ${lastId} 楼`)}(第 ${lastIdx} 批)` : "本聊天还没总结过") : "没有打开聊天",
        chatOpen && interval ? `下一批大约在第 ${hasProgress ? lastId + interval : interval} 楼 · 保留最近 ${esc(sum.hide_skip_count ?? "—")} 楼不隐藏` : "",
      ],
      tags: interval ? `<span class="gm-tag">每 ${interval} 楼一批</span>` : "",
      go: "summary",
    }),
  );

  const wb = chatOpen ? await worldbookStats() : null;
  const refl = s.reflection || {};
  const reflOn = refl.enabled !== false;
  tiles.push(
    tile({
      icon: "fa-scroll",
      name: "卷与画像",
      state: !reflOn ? "○ 关" : wb?.volumes ? `● ${wb.volumes} 卷` : "○ 还没封卷",
      stateCls: reflOn && wb?.volumes ? "on" : "off",
      lines: [`满 ${esc(refl.volume_size ?? 4)} 批封一卷,常驻最近 ${esc(refl.keep_resident_volumes ?? 3)} 卷`, `人物画像:${wb?.portrait ? "有" : "还没有"}`],
      go: "summary",
    }),
  );

  // 记忆检索
  const rag = s.rag || {};
  const ragOn = rag.rag_enabled !== false;
  const bm25On = s.bm25?.bm25_enabled !== false;
  tiles.push(
    tile({
      icon: "fa-magnifying-glass",
      name: "记忆检索",
      state: ragOn || bm25On ? "● 开" : "○ 关",
      stateCls: ragOn || bm25On ? "on" : "off",
      lines: [`按意思找 ${B(ragOn ? "开" : "关")} · 按关键词找 ${B(bm25On ? "开" : "关")} · 重排 ${B(rag.rerank_enabled ? "开" : "关")}`, chatOpen ? `本聊天有 ${wb?.ok ? B(`${wb.slices} 段总结`) : "—"}可供检索` : ""],
      tags: rag.base_count ? `<span class="gm-tag">每轮放 ${esc(rag.base_count)} 段</span>` : "",
      go: "retrieval",
    }),
  );

  // 知识库
  const kbOn = s.kb_settings?.kb_enabled !== false;
  let kbLibs = 0;
  try {
    const ch = c?.characters?.[c.characterId];
    const libs = ch?.data?.extensions?.grudge_kb_settings?.libs || [];
    kbLibs = libs.filter((l) => l && (l.enabled === undefined || l.enabled)).length;
  } catch (e) {
    kbLibs = 0;
  }
  tiles.push(
    tile({
      icon: "fa-book-atlas",
      name: "知识库",
      state: kbOn ? "● 开" : "○ 关",
      stateCls: kbOn ? "on" : "off",
      lines: [c?.characterId !== undefined ? `本卡启用 ${B(kbLibs)} 个库` : "没有选角色卡", ""],
      go: "kb",
    }),
  );

  // 记忆图谱
  let g = {};
  try {
    g = getGraphSettings() || {};
  } catch (e) {
    g = s.graph || {};
  }
  let nodes = null, links = null;
  if (chatOpen) {
    try {
      const view = await loadGraphView();
      nodes = view?.nodes?.length ?? 0;
      links = view?.links?.length ?? view?.edges?.length ?? 0;
    } catch (e) {
      /* 读不到就不显示数字 */
    }
  }
  tiles.push(
    tile({
      icon: "fa-diagram-project",
      name: "记忆图谱",
      state: g.enabled !== false ? "● 自动整理" : "○ 关",
      stateCls: g.enabled !== false ? "on" : "off",
      lines: [nodes === null ? (chatOpen ? "—" : "没有打开聊天") : `节点 ${B(nodes)} · 关系 ${B(links)}`, g.inject ? "关系摘要加进提示词" : "关系摘要不加进提示词"],
      go: "graph",
    }),
  );

  return `${master ? "" : `<div class="gm-callout warn"><i class="fa-solid fa-triangle-exclamation"></i><div>记恶总开关现在是<b>关</b>的:检索、总结、状态更新、删楼时退回总结、分支收养、图谱整理都停着。打开右上角的总开关就恢复。</div></div>`}<div class="gm-tiles">${tiles.join("")}</div>`;
}

function quickHtml() {
  return card({
    icon: "fa-bolt",
    title: "快捷操作",
    body: `<div class="gm-quick">
      ${btn({ id: "gm-quick-sync", text: "立即同步本楼状态", icon: "fa-rotate" })}
      ${btn({ id: "gm-quick-inject", text: "看最近一次注入的记忆", icon: "fa-scroll" })}
      ${btn({ id: "gm-quick-history", text: "打开总结管理", icon: "fa-list-check" })}
      ${btn({ id: "gm-quick-retrieval", text: "看最近一次检索", icon: "fa-magnifying-glass-chart" })}
    </div>`,
  });
}

function issuesShell() {
  return card({
    id: "gm-home-issues",
    icon: "fa-triangle-exclamation",
    title: "最近的问题",
    sub: "从诊断日志里读最近几条,翻成大白话。没有问题时这里是空的。",
    headExtra: btn({ text: "全部 →", small: true, kind: "plain", attrs: { "data-go": "tools", "data-go-target": "gm-tools-issues" } }),
    body: `<div id="gm-home-issues-list"><div class="gm-empty">读取中…</div></div>`,
  });
}

let rendering = false;
export async function renderOverview() {
  const root = document.getElementById("gm-home");
  if (!root || rendering) return;
  rendering = true;
  try {
    const tiles = await renderTiles();
    root.innerHTML = tiles + quickHtml() + issuesShell();
    bindQuick(root);
    try {
      const items = await fetchIncidents({ limit: 5 });
      const box = document.getElementById("gm-home-issues-list");
      if (box) box.innerHTML = renderIncidentList(items);
    } catch (e) {
      const box = document.getElementById("gm-home-issues-list");
      if (box) box.innerHTML = `<div class="gm-empty">${esc(e.message || String(e))}</div>`;
    }
  } finally {
    rendering = false;
  }
}

// 快捷操作直接点对应页上的同一个按钮(功能只有一份,在那一页里)
function bindQuick(root) {
  const click = (sel) => {
    const el = document.querySelector(sel);
    if (el) el.click();
    else window.toastr?.warning("这个功能现在用不了(对应的页面还没加载好)", "记恶");
  };
  root.querySelector("#gm-quick-sync")?.addEventListener("click", () => click("#btn-sync-status"));
  root.querySelector("#gm-quick-inject")?.addEventListener("click", () => click("#gm-tools-open-inject"));
  root.querySelector("#gm-quick-history")?.addEventListener("click", () => click("#grudge-btn-view-history"));
  root.querySelector("#gm-quick-retrieval")?.addEventListener("click", () => click("#rag_btn_last_result"));
}

export function initOverview() {
  onPageShow("home", () => renderOverview());
  // 导航小圆点
  setDotProvider("status", () => {
    try {
      return getStatusSettings()?.status_enabled !== false ? "on" : "off";
    } catch (e) {
      return "";
    }
  });
  setDotProvider("summary", () => (getSummarySettings()?.auto_run ? "on" : "off"));
  setDotProvider("retrieval", () => {
    const s = settings();
    if (s.rag?.rag_enabled === false) return "off";
    // 检索的外部调用因为密钥、余额出错正在暂停(冷却)时标黄
    try {
      if (getActiveCooldowns().length) return "warn";
    } catch (e) {
      /* 读不到冷却状态就按开关显示 */
    }
    return "on";
  });
  setDotProvider("kb", () => (settings().kb_settings?.kb_enabled !== false ? "on" : "off"));
  setDotProvider("graph", () => (settings().graph?.enabled !== false ? "on" : "off"));
  setDotProvider("tools", async () => ((await hasRecentIncidents(24)) ? "warn" : ""));
}

// 切聊天后总览要重画(面板开着、正停在总览时)
export function refreshOverviewIfVisible() {
  const page = document.getElementById("gm-page-home");
  if (page?.classList.contains("is-active") && !document.getElementById("grudge-panel")?.classList.contains("gm-hidden")) {
    renderOverview();
  }
  refreshNavDots();
}
