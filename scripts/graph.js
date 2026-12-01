import {
  loadGraphView,
  loadGraphRaw,
  getGraphSettings,
  saveGraphSettings,
  refreshDigestEntry,
  deleteGraphNode,
  updateGraphNode,
  clearGraph,
  extractBatchNow,
  extractResultMessage,
  isGraphRunning,
  summaryLimitInfo,
  buildGraphExport,
  graphExportFileName,
  getSummarizedBatch,
  NODE_TYPES,
  NODE_SUMMARY_MAX,
} from "./graph_logic.js";
import { getIsSummarizing } from "./summary_logic.js";
import { esc, card, row, sw, btn, txt, area, foot, saveBtn, tag, scope, toast, confirm, markDirty, clearDirty } from "./mainpanel/kit.js";
import { onPageShow, isPageVisible, refreshNavDots } from "./mainpanel/shell.js";

// ==========================================
// 「记忆图谱」页(2026-11-28 面板重做)
// ==========================================
//  · 卡「图谱开关」(全局,改了立即生效):总结后自动整理人物关系、把关系摘要加进提示词
//  · 卡「本聊天的图谱」:刷新、补整理最近一批、导出、清空图谱;按类型筛选、搜索;画布
//  · 卡「节点详情」(选中节点后出现,本聊天):摘要可改(显示字数和上限)、保存摘要、删除节点、关系列表
// 画布是纯 Canvas 力导向图,零外部依赖:拖节点 / 拖空白平移 / 滚轮缩放 / 点选看详情;
// 类型过滤 / 搜索高亮。画布尺寸在切到本页时才测量(页面隐藏时宽度是 0),并用 ResizeObserver 跟随。
// 用指针事件(pointer*),鼠标和触屏都能拖。

const TYPE_COLORS = {
  人物: "#e0779a",
  地点: "#5aa9e6",
  组织: "#f2a65a",
  物品: "#8ac926",
  事件: "#c084fc",
  概念: "#64d2c3",
  约定: "#f4d35e",
  任务: "#ef6461",
};
const PAGE = "graph";
const LABEL_FONT = '"Noto Sans SC", "Microsoft YaHei", sans-serif';

// ---- 模块态 ----
let view = { nodes: [], links: [] }; // 按总结进度裁过的图(画布上显示的就是它)
let sim = new Map(); // id -> {x,y,vx,vy}
let degree = new Map();
let transform = { x: 0, y: 0, k: 1 };
let alpha = 0; // 模拟热度
let rafId = null;
let selectedId = null;
let hoverId = null;
let activeTypes = new Set(NODE_TYPES);
let searchTerm = "";
let canvas = null;
let ctx2d = null;
let sized = false;
let dragging = null; // {mode:"node"|"pan", id?, sx, sy, ox, oy, moved}
let lastChatId; // 当前 view 属于哪个聊天(undefined = 还没读过)
let refreshSeq = 0;
let bound = false;

function currentChatId() {
  try {
    const ctx = SillyTavern.getContext();
    return ctx.getCurrentChatId?.() || ctx.chatId || null;
  } catch (e) {
    return null;
  }
}

function isTabActive() {
  // 面板关着或停在别的页时不画、不做命中测试(隐形画布上白跑 O(n²) 模拟)
  return isPageVisible(PAGE);
}

// 抽取/总结进行中拒绝面板写操作(90s 快照覆写窗口,审查修)
function writeBusy() {
  if (isGraphRunning() || getIsSummarizing()) {
    toast("warning", "正在写总结或整理图谱,等它做完再改");
    return true;
  }
  return false;
}

function setBusy(el, busy, text) {
  if (!el) return;
  if (busy) {
    el.dataset.gmHtml = el.innerHTML;
    el.disabled = true;
    el.classList.add("is-busy");
    el.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${esc(text || "处理中…")}</span>`;
  } else {
    if (el.dataset.gmHtml) el.innerHTML = el.dataset.gmHtml;
    delete el.dataset.gmHtml;
    el.disabled = false;
    el.classList.remove("is-busy");
  }
}

// ------------------------------------------------------------------
// 页面模板
// ------------------------------------------------------------------
function switchesCard(settings) {
  return card({
    id: "gm-graph-switches",
    icon: "fa-toggle-on",
    title: "图谱开关",
    scope: "global",
    sub: "改了立即生效,对所有聊天都算;图谱数据按聊天分开存在各自的世界书里。",
    body:
      row({
        label: "总结后自动整理人物关系",
        desc: "每写完一批总结,多调一次状态模型,从这批总结里抽出人物、地点、事件等和它们之间的关系,存进本聊天的世界书。关掉后不再自动整理,已有的图谱留着。",
        ctrl: sw({ id: "grudge-graph-enable", checked: settings.enabled !== false, instant: true }),
      }) +
      row({
        label: "把关系摘要加进提示词",
        desc: `把图谱里关系最多的 ${esc(settings.inject_max_nodes || 15)} 个人物、事物和它们之间的关系写成一段摘要,每轮放进提示词。切换时<b>只立即改当前聊天</b>的摘要条目;别的聊天要等那边下次写图谱(整理完一批总结,或在那个聊天里改图谱、切一下这个开关)才跟上——所以关掉后,别的聊天里旧的摘要可能还会放进提示词。`,
        ctrl: sw({ id: "grudge-graph-inject", checked: !!settings.inject, instant: true }),
      }),
  });
}

function mainCard() {
  const chips = NODE_TYPES.map(
    (t) =>
      `<span class="gm-chip gm-graph-chip is-on" data-type="${esc(t)}" style="--chip:${TYPE_COLORS[t]}" role="button" tabindex="0" title="点一下隐藏或显示「${esc(t)}」;至少留一种">${esc(t)}</span>`,
  ).join("");
  return card({
    id: "gm-graph-main",
    icon: "fa-diagram-project",
    title: "本聊天的图谱",
    scope: "chat",
    headExtra: `<span class="gm-tag" id="grudge-graph-stats" title="按总结进度显示的节点数和关系数">--</span>`,
    sub: "拖动节点或空白处移动,滚轮缩放,点节点看详情;位置和缩放不保存。「补整理最近一批」会调一次状态模型;「导出」下载的是全部数据。",
    body: `<div class="gm-graph-tools">
        ${btn({ id: "grudge-graph-refresh", text: "刷新", icon: "fa-rotate", small: true, title: "重新读一遍本聊天的图谱" })}
        ${btn({ id: "grudge-graph-extract", text: "补整理最近一批", icon: "fa-wand-magic-sparkles", small: true, title: "让状态模型把最新一批总结再整理一次(调一次模型;没手改过的节点摘要会被更新)" })}
        ${btn({ id: "grudge-graph-export", text: "导出", icon: "fa-file-export", small: true, title: "下载本聊天图谱的全部数据(JSON 文件),包括画布上暂时不显示的部分" })}
        ${btn({ id: "grudge-graph-clear", text: "清空图谱", icon: "fa-trash", small: true, kind: "danger", title: "删掉本聊天图谱里的全部节点、关系和手改的摘要(会先问)" })}
      </div>
      <div class="gm-graph-filter">
        <span class="gm-unit">按类型筛选:</span>
        <div class="gm-graph-chips" id="grudge-graph-chips">${chips}</div>
        ${txt({ id: "grudge-graph-search", placeholder: "搜索名字或摘要(高亮,不筛掉别的)", instant: true })}
      </div>
      <div class="gm-graph-wrap" id="grudge-graph-wrap">
        <canvas id="grudge-graph-canvas"></canvas>
        <div class="gm-graph-tip" id="grudge-graph-tip"></div>
        <div class="gm-graph-empty" id="gm-graph-empty" style="display:none"></div>
      </div>`,
  });
}

function pageHtml() {
  return (
    switchesCard(getGraphSettings()) +
    mainCard() +
    // 节点详情:选中节点后才显示,内容由 renderDetail 填
    `<div class="gm-card gm-graph-detail" id="grudge-graph-detail" style="display:none"></div>`
  );
}

// ------------------------------------------------------------------
// 初始化(可以重复调用:第二次起只同步开关显示,不重画)
// ------------------------------------------------------------------
export function initGraphSettings() {
  const container = document.getElementById("tab-graph");
  if (!container) return;
  if (container.querySelector("#gm-graph-main")) {
    syncSwitches();
    return;
  }
  container.innerHTML = pageHtml();
  // kit 的 txt 给搜索框加了 gm-input 类;再加一个本页的类管宽度
  document.getElementById("grudge-graph-search")?.classList.add("gm-graph-search");

  canvas = document.getElementById("grudge-graph-canvas");
  ctx2d = canvas.getContext("2d");
  sized = false;
  bindEvents(container);

  if (!bound) {
    bound = true;
    // 切到图谱页时:测量画布(隐藏时宽度是 0)并重读图谱
    onPageShow(PAGE, () => {
      syncSwitches();
      if (currentChatId() !== lastChatId) resetForChat();
      ensureSized();
      if (!sized) requestAnimationFrame(() => ensureSized());
      refresh();
    });
    document.addEventListener("grudge_graph_updated", () => {
      if (isTabActive()) refresh();
    });
    // 切聊天:上一个聊天的选中节点和没保存的摘要作废
    try {
      const ctx = SillyTavern.getContext();
      const ev = ctx?.event_types?.CHAT_CHANGED || "chat_id_changed";
      ctx?.eventSource?.on?.(ev, () => {
        if (currentChatId() === lastChatId) return; // 同一个聊天的重复广播不算切换
        resetForChat();
        if (isTabActive()) refresh();
      });
    } catch (e) {
      /* 没有酒馆事件就靠切页时比对聊天 id */
    }
  }
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (isTabActive()) ensureSized(true);
    }).observe(document.getElementById("grudge-graph-wrap"));
  }
}

// 开关显示跟着已存设置走(别处改过设置、或保存失败后)
function syncSwitches() {
  const s = getGraphSettings();
  const en = document.getElementById("grudge-graph-enable");
  if (en) en.checked = s.enabled !== false;
  const inj = document.getElementById("grudge-graph-inject");
  if (inj) inj.checked = !!s.inject;
}

function resetForChat() {
  selectedId = null;
  hoverId = null;
  view = { nodes: [], links: [] };
  sim = new Map();
  degree = new Map();
  // 视图回到正中、不缩放(画布尺寸和聊天无关,不用重新测量)
  const wrap = document.getElementById("grudge-graph-wrap");
  const w = wrap?.clientWidth || 0;
  const h = wrap?.clientHeight || 0;
  transform = w > 0 && h > 0 ? { x: w / 2, y: h / 2, k: 1, init: true } : { x: 0, y: 0, k: 1 };
  hideTip();
  const detail = document.getElementById("grudge-graph-detail");
  if (detail) {
    clearDirty(detail);
    detail.style.display = "none";
    detail.innerHTML = "";
  }
  lastChatId = undefined;
}

function ensureSized(force = false) {
  const wrap = document.getElementById("grudge-graph-wrap");
  if (!wrap || !canvas) return;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  if (w <= 0 || h <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  if (!force && sized && canvas.width === Math.round(w * dpr) && canvas.height === Math.round(h * dpr)) return;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  sized = true;
  if (!transform.init) {
    transform = { x: w / 2, y: h / 2, k: 1, init: true };
  }
  requestDraw();
}

// ------------------------------------------------------------------
// 数据刷新与布局初始化(保留旧坐标,新节点圆环撒点)
// ------------------------------------------------------------------
async function refresh() {
  const seq = ++refreshSeq;
  const chatId = currentChatId();
  let next = { nodes: [], links: [] };
  if (chatId) {
    try {
      next = await loadGraphView();
    } catch (e) {
      console.warn("[记恶 图谱] 读取图谱失败:", e);
    }
  }
  if (seq !== refreshSeq) return; // 期间又刷新过,丢掉这次的旧结果
  view = next;
  lastChatId = chatId;
  degree = new Map();
  view.links.forEach((l) => {
    degree.set(l.source, (degree.get(l.source) || 0) + 1);
    degree.set(l.target, (degree.get(l.target) || 0) + 1);
  });
  const nextSim = new Map();
  let i = 0;
  const n = Math.max(1, view.nodes.length);
  for (const node of view.nodes) {
    const old = sim.get(node.id);
    if (old) {
      nextSim.set(node.id, old);
    } else {
      const ang = (i / n) * Math.PI * 2;
      const rad = 120 + (i % 5) * 36;
      nextSim.set(node.id, {
        x: Math.cos(ang) * rad,
        y: Math.sin(ang) * rad,
        vx: 0,
        vy: 0,
      });
    }
    i++;
  }
  sim = nextSim;
  if (selectedId && !sim.has(selectedId)) {
    selectedId = null;
    renderDetail();
  } else if (selectedId) {
    renderDetail({ keepDraft: true });
  }
  renderStats();
  renderEmpty();
  reheat(1);
}

function renderStats() {
  const stats = document.getElementById("grudge-graph-stats");
  if (!stats) return;
  if (!currentChatId()) {
    stats.textContent = "没有打开聊天";
    return;
  }
  const shown = visibleNodes().length;
  stats.textContent =
    `节点 ${view.nodes.length} · 关系 ${view.links.length}` +
    (shown !== view.nodes.length ? `(筛选后显示 ${shown} 个节点)` : "");
}

function renderEmpty() {
  const box = document.getElementById("gm-graph-empty");
  if (!box) return;
  let text = "";
  if (!currentChatId()) text = "没有打开聊天。";
  else if (!view.nodes.length) {
    text =
      getGraphSettings().enabled !== false
        ? "本聊天的图谱还是空的。每写完一批总结会自动整理一次;已经有总结的话,可以点「补整理最近一批」。"
        : "本聊天的图谱还是空的。「总结后自动整理人物关系」关着;可以点「补整理最近一批」手动整理一次。";
  } else if (!visibleNodes().length) text = "选中的类型里没有节点。";
  box.textContent = text;
  box.style.display = text ? "grid" : "none";
}

function radiusOf(id) {
  return 5 + Math.min(9, (degree.get(id) || 0) * 1.2);
}

function visibleNodes() {
  return view.nodes.filter((n) => activeTypes.has(n.type));
}

function nodeMatches(n) {
  const q = searchTerm.trim().toLowerCase();
  if (!q) return false;
  return n.name.toLowerCase().includes(q) || String(n.summary || "").toLowerCase().includes(q);
}

// ------------------------------------------------------------------
// 力导向模拟
// ------------------------------------------------------------------
function reheat(a = 0.6) {
  alpha = Math.max(alpha, a);
  requestDraw();
}

function tick() {
  const nodes = visibleNodes();
  const idSet = new Set(nodes.map((n) => n.id));
  const K_REP = 2600;
  const K_SPRING = 0.035;
  const REST = 90;
  const K_CENTER = 0.012;

  for (let i = 0; i < nodes.length; i++) {
    const a = sim.get(nodes[i].id);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = sim.get(nodes[j].id);
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1) d2 = 1;
      const f = K_REP / d2;
      const d = Math.sqrt(d2);
      dx /= d;
      dy /= d;
      a.vx += dx * f;
      a.vy += dy * f;
      b.vx -= dx * f;
      b.vy -= dy * f;
    }
  }
  for (const l of view.links) {
    if (!idSet.has(l.source) || !idSet.has(l.target)) continue;
    const a = sim.get(l.source);
    const b = sim.get(l.target);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
    const rest = REST - Math.min(30, l.weight * 5);
    const f = K_SPRING * (d - rest);
    const ux = dx / d;
    const uy = dy / d;
    a.vx += ux * f;
    a.vy += uy * f;
    b.vx -= ux * f;
    b.vy -= uy * f;
  }
  for (const n of nodes) {
    const p = sim.get(n.id);
    p.vx -= p.x * K_CENTER;
    p.vy -= p.y * K_CENTER;
    if (dragging?.mode === "node" && dragging.id === n.id) {
      p.vx = 0;
      p.vy = 0;
      continue;
    }
    p.vx *= 0.82;
    p.vy *= 0.82;
    p.x += p.vx * alpha;
    p.y += p.vy * alpha;
  }
  alpha *= 0.97;
}

// ------------------------------------------------------------------
// 绘制
// ------------------------------------------------------------------
function requestDraw() {
  if (rafId) return;
  rafId = requestAnimationFrame(loop);
}

function loop() {
  rafId = null;
  if (!canvas || !sized || !isTabActive()) return;
  if (alpha > 0.02) tick();
  draw();
  if (alpha > 0.02 || dragging) requestDraw();
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2d.clearRect(0, 0, w, h);
  ctx2d.save();
  ctx2d.translate(transform.x, transform.y);
  ctx2d.scale(transform.k, transform.k);

  const nodes = visibleNodes();
  const idSet = new Set(nodes.map((n) => n.id));
  const neighbor = new Set();
  if (selectedId) {
    for (const l of view.links) {
      if (l.source === selectedId) neighbor.add(l.target);
      if (l.target === selectedId) neighbor.add(l.source);
    }
  }

  // 边
  for (const l of view.links) {
    if (!idSet.has(l.source) || !idSet.has(l.target)) continue;
    const a = sim.get(l.source);
    const b = sim.get(l.target);
    const hot = selectedId && (l.source === selectedId || l.target === selectedId);
    ctx2d.strokeStyle = hot ? "rgba(237,229,212,0.78)" : selectedId ? "rgba(237,229,212,0.07)" : "rgba(237,229,212,0.18)";
    ctx2d.lineWidth = (hot ? 1.6 : 0.8) + l.weight * 0.25;
    ctx2d.beginPath();
    ctx2d.moveTo(a.x, a.y);
    ctx2d.lineTo(b.x, b.y);
    ctx2d.stroke();
  }

  // 节点
  const q = searchTerm.trim();
  for (const n of nodes) {
    const p = sim.get(n.id);
    const r = radiusOf(n.id);
    const isSel = n.id === selectedId;
    const isNb = neighbor.has(n.id);
    const isHit = q && nodeMatches(n);
    let alpha_ = 1;
    if (selectedId && !isSel && !isNb) alpha_ = 0.28;
    if (q && !isHit) alpha_ = Math.min(alpha_, 0.22);
    ctx2d.globalAlpha = alpha_;
    ctx2d.fillStyle = TYPE_COLORS[n.type] || "#9aa0a6";
    ctx2d.beginPath();
    ctx2d.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx2d.fill();
    if (isSel || isHit) {
      ctx2d.strokeStyle = "#fff3e6";
      ctx2d.lineWidth = 2;
      ctx2d.stroke();
    }
    // 标签:度数高 / 选中 / 邻居 / 命中 / 悬停 / 放大时
    if (isSel || isNb || isHit || n.id === hoverId || (degree.get(n.id) || 0) >= 3 || transform.k >= 1.6) {
      ctx2d.fillStyle = "rgba(237,229,212,0.9)";
      ctx2d.font = `${12 / Math.max(0.8, transform.k)}px ${LABEL_FONT}`;
      ctx2d.fillText(n.name, p.x + r + 3, p.y + 4);
    }
    ctx2d.globalAlpha = 1;
  }
  ctx2d.restore();
}

// ------------------------------------------------------------------
// 交互
// ------------------------------------------------------------------
function toWorld(px, py) {
  return {
    x: (px - transform.x) / transform.k,
    y: (py - transform.y) / transform.k,
  };
}

function hitTest(px, py) {
  const w = toWorld(px, py);
  let best = null;
  let bestD = Infinity;
  for (const n of visibleNodes()) {
    const p = sim.get(n.id);
    const r = radiusOf(n.id) + 4;
    const dx = w.x - p.x;
    const dy = w.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 <= r * r && d2 < bestD) {
      best = n.id;
      bestD = d2;
    }
  }
  return best;
}

function canvasPos(e) {
  const rect = canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function hideTip() {
  const tip = document.getElementById("grudge-graph-tip");
  if (tip) tip.style.display = "none";
}

function endDrag(selectOnClick) {
  if (!dragging) return;
  const wasClick = !dragging.moved;
  const mode = dragging.mode;
  const id = dragging.id;
  dragging = null;
  canvas.style.cursor = "grab";
  if (selectOnClick && wasClick) requestSelect(mode === "node" ? id : null);
  requestDraw();
}

function bindEvents(container) {
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return; // 只认左键(触屏也是 0),右键/中键不进入拖拽态
    const p = canvasPos(e);
    const id = hitTest(p.x, p.y);
    dragging = id
      ? { mode: "node", id, sx: p.x, sy: p.y, moved: false }
      : { mode: "pan", sx: p.x, sy: p.y, ox: transform.x, oy: transform.y, moved: false };
    try {
      canvas.setPointerCapture?.(e.pointerId); // 拖出画布也继续收到移动和松开
    } catch (err) {
      /* 拿不到捕获就算了 */
    }
    canvas.style.cursor = "grabbing";
    requestDraw();
  });

  canvas.addEventListener("pointermove", (e) => {
    const p = canvasPos(e);
    if (dragging) {
      const dx = p.x - dragging.sx;
      const dy = p.y - dragging.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) dragging.moved = true;
      if (dragging.mode === "node") {
        const sp = sim.get(dragging.id);
        if (sp) {
          const w = toWorld(p.x, p.y);
          sp.x = w.x;
          sp.y = w.y;
          reheat(0.35);
        }
      } else {
        transform.x = dragging.ox + dx;
        transform.y = dragging.oy + dy;
        requestDraw();
      }
      return;
    }
    if (!isTabActive() || !sized) return;
    const id = hitTest(p.x, p.y);
    const tip = document.getElementById("grudge-graph-tip");
    if (id !== hoverId) {
      hoverId = id;
      if (tip) {
        if (id) {
          const n = view.nodes.find((x) => x.id === id);
          tip.textContent = n ? `${n.name}(${n.type})` : "";
          tip.style.display = n ? "block" : "none";
          tip.style.left = `${p.x + 12}px`;
          tip.style.top = `${p.y + 12}px`;
        } else {
          tip.style.display = "none";
        }
      }
      requestDraw();
    } else if (id && tip) {
      tip.style.left = `${p.x + 12}px`;
      tip.style.top = `${p.y + 12}px`;
    }
  });

  canvas.addEventListener("pointerup", () => endDrag(true));
  canvas.addEventListener("pointercancel", () => endDrag(false));
  canvas.addEventListener("lostpointercapture", () => endDrag(false));
  canvas.addEventListener("pointerleave", () => {
    if (dragging) return;
    if (hoverId) {
      hoverId = null;
      requestDraw();
    }
    hideTip();
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault(); // 防止面板跟着滚动
      const p = canvasPos(e);
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const k = Math.min(4, Math.max(0.2, transform.k * factor));
      const w = toWorld(p.x, p.y);
      transform.x = p.x - w.x * k;
      transform.y = p.y - w.y * k;
      transform.k = k;
      requestDraw();
    },
    { passive: false },
  );

  // 类型过滤(至少留一种)
  const chipsBox = container.querySelector("#grudge-graph-chips");
  const toggleChip = (chip) => {
    const t = chip.dataset.type;
    if (activeTypes.has(t) && activeTypes.size > 1) {
      activeTypes.delete(t);
      chip.classList.remove("is-on");
    } else {
      activeTypes.add(t);
      chip.classList.add("is-on");
    }
    renderStats();
    renderEmpty();
    reheat(0.5);
  };
  chipsBox.addEventListener("click", (e) => {
    const chip = e.target.closest(".gm-graph-chip");
    if (chip) toggleChip(chip);
  });
  chipsBox.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const chip = e.target.closest(".gm-graph-chip");
    if (!chip) return;
    e.preventDefault();
    toggleChip(chip);
  });

  container.querySelector("#grudge-graph-search").addEventListener("input", (e) => {
    searchTerm = e.target.value || "";
    requestDraw();
  });

  // 开关:改了立即存(全局)
  container.querySelector("#grudge-graph-enable").addEventListener("change", (e) => {
    const on = e.target.checked;
    saveGraphSettings({ enabled: on });
    toast("info", on ? "每写完一批总结会自动整理一次图谱(多调一次状态模型)" : "不再自动整理图谱;需要时点「补整理最近一批」");
    renderEmpty();
    refreshNavDots();
  });

  container.querySelector("#grudge-graph-inject").addEventListener("change", async (e) => {
    const on = e.target.checked;
    if (writeBusy()) {
      e.target.checked = !on;
      return;
    }
    saveGraphSettings({ inject: on });
    try {
      await refreshDigestEntry();
    } catch (err) {
      console.warn("[记恶 图谱] 重写摘要条目失败:", err);
    }
    toast(
      "info",
      on
        ? "关系摘要会加进提示词。只立即改了当前聊天的条目;别的聊天要等那边下次写图谱才跟上。"
        : "关系摘要不再加进提示词。只立即停用了当前聊天的条目;别的聊天里旧的摘要要等那边下次写图谱才停用。",
    );
  });

  // 工具条
  container.querySelector("#grudge-graph-refresh").addEventListener("click", () => refresh());

  container.querySelector("#grudge-graph-extract").addEventListener("click", async (e) => {
    const el = e.currentTarget;
    if (getIsSummarizing() || isGraphRunning()) {
      toast("warning", "正在写总结或整理图谱,等它做完再试");
      return;
    }
    if (!currentChatId()) {
      toast("warning", "没有打开聊天");
      return;
    }
    setBusy(el, true, "整理中…");
    try {
      const r = await extractBatchNow();
      const m = extractResultMessage(r);
      toast(m.kind, m.text);
    } catch (err) {
      toast("error", `整理出错:${err?.message || err}`);
    } finally {
      setBusy(el, false);
    }
    await refresh();
  });

  container.querySelector("#grudge-graph-export").addEventListener("click", () => exportGraph());
  container.querySelector("#grudge-graph-clear").addEventListener("click", () => clearAll());
}

// ------------------------------------------------------------------
// 工具条:导出、清空
// ------------------------------------------------------------------
function downloadText(text, fileName) {
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function exportGraph() {
  const chatId = currentChatId();
  if (!chatId) {
    toast("warning", "没有打开聊天");
    return;
  }
  let raw;
  try {
    raw = await loadGraphRaw({ rebind: false }); // 只读:不顺手改世界书绑定
  } catch (e) {
    toast("error", `读取图谱失败:${e?.message || e}`);
    return;
  }
  const g = raw?.graph || { nodes: [], links: [] };
  if (!raw?.wbName || (!g.nodes.length && !g.links.length)) {
    toast("info", "本聊天的图谱是空的,没有可导出的");
    return;
  }
  const data = buildGraphExport({ raw: g, chatId, watermark: getSummarizedBatch(), exportedAt: new Date() });
  downloadText(JSON.stringify(data, null, 2), graphExportFileName(chatId));
  const c = data.counts;
  toast(
    "success",
    `已导出本聊天图谱的全部数据:节点 ${c.nodes} 个、关系 ${c.links} 条` +
      (c.nodes !== c.visible_nodes || c.links !== c.visible_links ? `(画布上显示 ${c.visible_nodes} 个、${c.visible_links} 条)` : ""),
  );
}

async function clearAll() {
  if (writeBusy()) return;
  if (!currentChatId()) {
    toast("warning", "没有打开聊天");
    return;
  }
  let raw;
  try {
    raw = await loadGraphRaw({ rebind: false }); // 只读:不顺手改世界书绑定
  } catch (e) {
    toast("error", `读取图谱失败:${e?.message || e}`);
    return;
  }
  const g = raw?.graph || { nodes: [], links: [] };
  if (!raw?.wbName || (!g.nodes.length && !g.links.length)) {
    toast("info", "本聊天的图谱本来就是空的");
    return;
  }
  const manualN = g.nodes.filter((n) => n.manual).length;
  const ok = await confirm({
    title: "清空本聊天的记忆图谱?",
    items: [
      `删掉本聊天图谱里的全部 ${g.nodes.length} 个节点、${g.links.length} 条关系${manualN ? `,其中 ${manualN} 个节点的摘要是你手改过的` : ""}`,
      "剧情总结和向量库不受影响",
      "不能撤销;开着「总结后自动整理人物关系」时,以后每批总结会重新整理出新的图谱",
    ],
    okText: "清空",
  });
  if (!ok || writeBusy()) return;
  let done = false;
  try {
    done = await clearGraph();
  } catch (e) {
    console.warn("[记恶 图谱] 清空失败:", e);
  }
  if (!done) {
    toast("error", "没清空:世界书写入失败(或聊天已经切换)");
    await refresh();
    return;
  }
  const detail = document.getElementById("grudge-graph-detail");
  if (detail) clearDirty(detail);
  selectedId = null;
  await refresh();
  renderDetail();
  toast("success", "本聊天的图谱已清空");
}

// ------------------------------------------------------------------
// 节点详情
// ------------------------------------------------------------------
async function requestSelect(id) {
  if (id === selectedId) return;
  const detail = document.getElementById("grudge-graph-detail");
  if (selectedId && detail?.classList.contains("is-dirty")) {
    const cur = view.nodes.find((x) => x.id === selectedId);
    const ok = await confirm({
      title: "摘要改了还没保存,丢掉吗?",
      items: [`「${cur?.name || "这个节点"}」的摘要改动还没保存,换看别的会丢掉`, "想留着就点「取消」,回去点「保存摘要」"],
      okText: "丢掉",
    });
    if (!ok) return;
    clearDirty(detail);
  }
  selectedId = id;
  renderDetail();
  requestDraw();
}

function relRows(n) {
  const nameOf = new Map(view.nodes.map((x) => [x.id, x.name]));
  return view.links
    .filter((l) => l.source === n.id || l.target === n.id)
    .sort((a, b) => b.weight - a.weight)
    .map((l) => {
      const out = l.source === n.id;
      const other = nameOf.get(out ? l.target : l.source) || "?";
      // 审查修(XSS):type/weight 也一律转义/数字化 —— 世界书数据可能来自外部分享
      const w = Number(l.weight) || 1;
      const dir = out ? `它 → ${esc(other)}` : `${esc(other)} → 它`;
      return `<div class="gm-graph-rel"><span class="gm-graph-rel-dir">${dir}</span>${tag(l.type, "info")}<span class="gm-unit">强度 ${w}</span>${l.note ? `<span class="gm-graph-rel-note">${esc(l.note)}</span>` : ""}</div>`;
    })
    .join("");
}

function updateCount() {
  const ta = document.getElementById("grudge-graph-node-summary");
  const box = document.getElementById("gm-graph-sum-count");
  if (!ta || !box) return;
  const info = summaryLimitInfo(ta.value);
  box.textContent = info.over ? `${info.len} / ${info.max} 字,超出 ${info.extra} 字(保存时会先问)` : `${info.len} / ${info.max} 字`;
  box.classList.toggle("over", info.over);
}

// keepDraft:同一个节点重画时(刷新、图谱更新),没保存的摘要改动留着
function renderDetail({ keepDraft = false } = {}) {
  const el = document.getElementById("grudge-graph-detail");
  if (!el) return;
  const n = selectedId ? view.nodes.find((x) => x.id === selectedId) : null;
  if (!n) {
    clearDirty(el);
    el.style.display = "none";
    el.innerHTML = "";
    return;
  }
  const wasDirty = el.classList.contains("is-dirty");
  const draft = keepDraft && wasDirty && el.dataset.nodeId === n.id ? el.querySelector("#grudge-graph-node-summary")?.value ?? null : null;

  const batches = (n.src_batches || []).filter((b) => b !== null && b !== undefined && b !== "");
  const info = [
    `<span class="gm-graph-dot" style="background:${esc(TYPE_COLORS[n.type] || "#999")}"></span>${esc(n.type)}`,
    n.manual ? `<span title="自动整理不再改它的摘要;删楼退回总结时它也不会被裁掉">手改过</span>` : "",
    batches.length ? `来自第 ${esc(batches.join("、"))} 批总结` : "来自哪批总结不明",
  ]
    .filter(Boolean)
    .join(" · ");
  const aliases = (n.aliases || []).length ? `<div class="gm-row-desc">别名:${esc(n.aliases.join(" / "))}</div>` : "";
  const rels = relRows(n);

  el.dataset.nodeId = n.id;
  el.style.display = "block";
  el.innerHTML = `
    <div class="gm-card-head"><div class="gm-grow"><h3 class="gm-card-title"><i class="fa-solid fa-circle-dot"></i>${esc(n.name)}</h3><div class="gm-card-sub">${info}</div>${aliases}</div>${scope("chat")}</div>
    <div class="gm-card-body">
      ${row({
        label: "摘要",
        stack: true,
        desc: `改完点「保存摘要」。保存后自动整理不再改它的摘要,删楼退回总结时这个节点也不会被裁掉。最多 ${NODE_SUMMARY_MAX} 字。`,
        ctrl: `${area({ id: "grudge-graph-node-summary", value: n.summary || "", rows: 3, mono: false })}<div class="gm-graph-count" id="gm-graph-sum-count"></div>`,
      })}
      ${row({
        label: "关系",
        stack: true,
        desc: "按强度从高到低;只列画布上显示的关系。",
        ctrl: `<div class="gm-graph-rel-list" id="gm-graph-rels">${rels || `<div class="gm-list-empty">暂无关系</div>`}</div>`,
      })}
    </div>
    ${foot({
      left: btn({ id: "grudge-graph-node-del", text: "删除节点", icon: "fa-trash", kind: "danger", small: true, title: "删掉这个节点和它的全部关系(会先问)" }),
      right: saveBtn({ id: "grudge-graph-node-save", text: "保存摘要", manual: true }),
    })}`;

  const ta = el.querySelector("#grudge-graph-node-summary");
  if (draft !== null && ta) {
    ta.value = draft;
    markDirty(el);
  } else {
    clearDirty(el);
  }
  updateCount();
  ta?.addEventListener("input", updateCount);
  el.querySelector("#grudge-graph-node-save")?.addEventListener("click", (e) => saveSummary(n, e.currentTarget));
  el.querySelector("#grudge-graph-node-del")?.addEventListener("click", () => deleteNode(n));
}

async function saveSummary(n, btnEl) {
  if (writeBusy()) return;
  const el = document.getElementById("grudge-graph-detail");
  const ta = document.getElementById("grudge-graph-node-summary");
  if (!el || !ta) return;
  let val = ta.value;
  const info = summaryLimitInfo(val);
  if (info.over) {
    const ok = await confirm({
      title: `摘要超过 ${info.max} 字,只存前 ${info.max} 字?`,
      items: [`现在 ${info.len} 字,只会存前 ${info.max} 字,后面 ${info.extra} 字会丢掉`, "想自己删短就点「取消」回去改"],
      okText: `只存前 ${info.max} 字`,
    });
    if (!ok || writeBusy()) return;
    val = val.slice(0, info.max);
  }
  setBusy(btnEl, true, "保存中…");
  let done = false;
  try {
    done = await updateGraphNode(n.id, { summary: val });
  } catch (e) {
    console.warn("[记恶 图谱] 保存摘要失败:", e);
  } finally {
    setBusy(btnEl, false);
  }
  if (!done) {
    toast("error", "没保存上:这个节点可能已经不在了,或世界书写入失败");
    return; // 改动标记留着
  }
  clearDirty(el);
  toast("success", "摘要已保存(以后自动整理不再改它)");
  await refresh();
}

async function deleteNode(n) {
  if (writeBusy()) return;
  const ok = await confirm({
    title: `删除「${n.name}」和它的全部关系?`,
    items: ["这个节点和所有连着它的关系都会删掉", "不能撤销", "以后的总结里如果又提到它,自动整理可能会把它重新整理出来"],
    okText: "删除",
  });
  if (!ok || writeBusy()) return;
  let done = false;
  try {
    done = await deleteGraphNode(n.id);
  } catch (e) {
    console.warn("[记恶 图谱] 删除节点失败:", e);
  }
  if (!done) {
    toast("error", "没删成:这个节点可能已经不在了,或世界书写入失败");
    await refresh();
    return;
  }
  const el = document.getElementById("grudge-graph-detail");
  if (el) clearDirty(el);
  selectedId = null;
  await refresh();
  renderDetail();
  toast("success", `已删除「${n.name}」`);
}
