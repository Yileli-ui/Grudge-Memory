import { generateText } from "./api.js";
import { extractJsonResult, isMasterEnabled, reportIncident } from "./utils.js";
import { safeGetChatWorldbookName } from "./worldbook_api.js";

// ==========================================
// 🕸️ 记忆图谱 (graph_logic.js) 2026-07
// ==========================================
// 关系层记忆:节点(实体)+ 带类型/权重的边,由副 API(status 通道)在每个
// 总结批次落盘后抽取增量并合并。三条设计不变式:
//   1. 事实带出身:节点存 src_batches、关系存 src_batch(批次号)——
//      读取时做"惰性水位裁剪",丢弃 batch > 当前总结水位的事实。
//      删楼回滚/分支收养回退水位后,图谱自动正确,无需挂回滚链。
//   2. 存储进世界书单例条目 [GRUDGE_Memory_Graph]:大 JSON 在 extra.graph
//      (恒不注入);content 放紧凑摘要,由 inject 开关控制 enabled。
//      随分支收养的条目复制天然迁移(branch_adopt 的 GRUDGE_KINDS 已收编)。
//   3. 抽取 await 在总结锁内跑(挂在 maybeRunMemoryConsolidation 之后),
//      与下一批总结/删楼回滚天然互斥;失败只 warn,绝不阻塞主流程。

const TAG = "[记恶 图谱]";
export const GRAPH_ENTRY_NAME = "[GRUDGE_Memory_Graph]";
export const GRAPH_CREATED_BY = "grudge_graph";

export const NODE_TYPES = [
  "人物",
  "地点",
  "组织",
  "物品",
  "事件",
  "概念",
  "约定",
  "任务",
];
export const LINK_TYPES = [
  "参与",
  "位于",
  "属于",
  "持有",
  "导致",
  "敌对",
  "结盟",
  "爱慕",
  "知晓",
  "关联",
];

const DEFAULTS = {
  enabled: true, // 批次落盘后自动抽取
  inject: false, // 注入紧凑摘要到 prompt(默认关,面板可开)
  inject_max_nodes: 15,
  max_nodes: 400,
  max_links: 1200,
};

// 手改节点摘要的字数上限(面板显示字数并在超出时先问;这里的截断只是兜底)
export const NODE_SUMMARY_MAX = 200;

// 摘要字数检查(纯函数):len 现在几个字、over 是否超出、extra 超出几个字。
// 字数按 String.length 算,和保存时的截断口径一致。
export function summaryLimitInfo(text, max = NODE_SUMMARY_MAX) {
  const len = String(text ?? "").length;
  return { len, max, over: len > max, extra: Math.max(0, len - max) };
}

// ------------------------------------------------------------------
// 设置
// ------------------------------------------------------------------
export function getGraphSettings() {
  const root =
    SillyTavern.getContext().extensionSettings?.grudge_memory_system || {};
  return { ...DEFAULTS, ...(root.graph || {}) };
}

export function saveGraphSettings(patch) {
  const ctx = SillyTavern.getContext();
  const root = (ctx.extensionSettings.grudge_memory_system =
    ctx.extensionSettings.grudge_memory_system || {});
  root.graph = { ...getGraphSettings(), ...patch };
  if (typeof ctx.saveSettingsDebounced === "function")
    ctx.saveSettingsDebounced();
}

// ------------------------------------------------------------------
// 基础工具
// ------------------------------------------------------------------
export function normalizeId(name) {
  return String(name || "")
    .trim()
    .replace(/\s+/g, "")
    .toLowerCase();
}

// 批次水位。直读元数据键(与 summary_logic 的 getMetaKeyIndex 同键),
// 避免 graph_logic ↔ summary_logic 循环依赖。
function currentBatchWatermark() {
  const v = parseInt(
    SillyTavern.getContext().chatMetadata?.["grudge_last_summarized_index"],
  );
  return isNaN(v) ? 0 : v;
}

function emptyGraph() {
  return { version: 1, nodes: [], links: [] };
}

// 审查修(XSS/脏数据):读取侧逐字段规整 —— 世界书条目可随分享的聊天/手编
// 数据进来,type 白名单回落、weight 钳制;未知 type 回落也顺带解决
// "类型不在枚举里的节点永久不可见"的过滤死角。
function normalizeGraph(g) {
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.links))
    return emptyGraph();
  const nodes = g.nodes
    .filter((n) => n && typeof n === "object" && n.id)
    .map((n) => ({
      ...n,
      name: String(n.name || n.id),
      type: NODE_TYPES.includes(n.type) ? n.type : "概念",
      summary: String(n.summary || ""),
    }));
  const ids = new Set(nodes.map((n) => n.id));
  const links = g.links
    .filter(
      (l) =>
        l && typeof l === "object" && ids.has(l.source) && ids.has(l.target),
    )
    .map((l) => ({
      ...l,
      type: LINK_TYPES.includes(l.type) ? l.type : "关联",
      weight: Math.min(5, Math.max(1, parseInt(l.weight) || 1)),
      note: String(l.note || ""),
    }));
  return { version: 1, nodes, links };
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error(`图谱抽取超时(${ms / 1000}s)`)), ms),
    ),
  ]);
}

// ------------------------------------------------------------------
// 惰性水位裁剪:图谱侧的"删楼/分支自动正确"全靠这一个函数
// ------------------------------------------------------------------
export function trimToWatermark(graph, watermark = currentBatchWatermark()) {
  const g = normalizeGraph(graph);
  const nodes = g.nodes.filter((n) => {
    if (n.manual) return true;
    const sb = Array.isArray(n.src_batches) ? n.src_batches : [];
    return sb.length === 0 || sb.some((b) => Number(b) <= watermark);
  });
  const ids = new Set(nodes.map((n) => n.id));
  const links = g.links.filter(
    (l) =>
      !(Number(l.src_batch) > watermark) &&
      ids.has(l.source) &&
      ids.has(l.target),
  );
  return { version: 1, nodes, links };
}

// ------------------------------------------------------------------
// 世界书 IO(单例条目,照画像容器范式)
// ------------------------------------------------------------------
async function findGraphEntry(entries) {
  return (entries || []).find(
    (e) => e.name === GRAPH_ENTRY_NAME && e.extra?.createdBy === GRAPH_CREATED_BY,
  );
}

// opts.rebind=false:只读的地方(面板显示、总览、导出)用 —— 聊天没绑世界书但有同名的那本时,
// 只拿来读,不顺手改绑定(safeGetChatWorldbookName 的选项;不认这个选项的旧版本会忽略它,照旧行为)
export async function loadGraphRaw(opts = {}) {
  if (!window.TavernHelper) return { wbName: null, graph: emptyGraph() };
  const wbName = await safeGetChatWorldbookName(opts && opts.rebind === false ? { rebind: false } : undefined);
  if (!wbName) return { wbName: null, graph: emptyGraph() };
  try {
    const entries = await window.TavernHelper.getWorldbook(wbName);
    const entry = await findGraphEntry(entries);
    return { wbName, graph: normalizeGraph(entry?.extra?.graph) };
  } catch (e) {
    console.warn(`${TAG} 读取失败:`, e);
    return { wbName, graph: emptyGraph() };
  }
}

// 面板/总览用的视图 = 原始数据 + 惰性裁剪(只读,不改世界书绑定)
export async function loadGraphView() {
  const { graph } = await loadGraphRaw({ rebind: false });
  return trimToWatermark(graph);
}

export function buildDigest(view, maxNodes = getGraphSettings().inject_max_nodes) {
  if (!view.nodes.length) return "";
  const deg = new Map();
  view.links.forEach((l) => {
    deg.set(l.source, (deg.get(l.source) || 0) + 1);
    deg.set(l.target, (deg.get(l.target) || 0) + 1);
  });
  const top = [...view.nodes]
    .sort((a, b) => (deg.get(b.id) || 0) - (deg.get(a.id) || 0))
    .slice(0, maxNodes);
  const topIds = new Set(top.map((n) => n.id));
  const lines = ["长期记忆关系图谱(自动维护;与正文或状态冲突时以正文与状态为准):"];
  for (const n of top) {
    lines.push(`- ${n.name}(${n.type})${n.summary ? ":" + n.summary : ""}`);
  }
  const nameOf = new Map(view.nodes.map((n) => [n.id, n.name]));
  const rel = view.links
    .filter((l) => topIds.has(l.source) && topIds.has(l.target))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, maxNodes * 2);
  if (rel.length) {
    lines.push("关系:");
    for (const l of rel) {
      lines.push(
        `- ${nameOf.get(l.source)} —${l.type}(${l.weight})→ ${nameOf.get(l.target)}${l.note ? ":" + l.note : ""}`,
      );
    }
  }
  return lines.join("\n");
}

// 保存整个图谱(单次 await 的 updateWorldbookWith,防并发丢写)
export async function saveGraph(graph) {
  if (!window.TavernHelper) return false;
  const ctx = SillyTavern.getContext();
  const chatId = ctx.chatId;
  if (!chatId) return false;
  let wbName = await safeGetChatWorldbookName();
  if (!wbName && window.TavernHelper.getOrCreateChatWorldbook) {
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      chatId.replace(/\.(json|jsonl)$/i, ""),
    );
  }
  if (!wbName) return false;
  if (SillyTavern.getContext().chatId !== chatId) return false;

  const settings = getGraphSettings();
  const digest = buildDigest(trimToWatermark(graph), settings.inject_max_nodes);
  const entries = await window.TavernHelper.getWorldbook(wbName);
  const exists = !!(await findGraphEntry(entries));

  if (SillyTavern.getContext().chatId !== chatId) return false;
  if (exists) {
    await window.TavernHelper.updateWorldbookWith(wbName, (cur) => {
      const t = cur.find(
        (x) =>
          x.name === GRAPH_ENTRY_NAME && x.extra?.createdBy === GRAPH_CREATED_BY,
      );
      if (t) {
        t.extra = t.extra || {};
        t.extra.graph = graph;
        t.extra.source_file = chatId;
        t.content = digest;
        t.enabled = !!(settings.inject && digest);
      }
      return cur;
    });
  } else {
    await window.TavernHelper.createWorldbookEntries(wbName, [
      {
        name: GRAPH_ENTRY_NAME,
        comment: GRAPH_ENTRY_NAME,
        keys: [],
        content: digest,
        enabled: !!(settings.inject && digest),
        strategy: { type: "constant" },
        position: { type: "at_depth", role: "system", depth: 9999, order: 128 },
        extra: {
          createdBy: GRAPH_CREATED_BY,
          source_file: chatId,
          graph,
        },
      },
    ]);
  }
  if (typeof document !== "undefined") document.dispatchEvent(new CustomEvent("grudge_graph_updated"));
  return true;
}

// inject 开关翻转后仅重写 content/enabled(不动图数据)。
// 当前聊天没绑世界书、图谱也是空的:没有可改的条目,什么都不做(不为切一下开关新建一本世界书)。
// 返回 true = 写过条目;false = 没写(没打开聊天、没有图谱、或写入失败)。
export async function refreshDigestEntry() {
  const { wbName, graph } = await loadGraphRaw();
  if (!wbName && !graph.nodes.length && !graph.links.length) return false;
  return saveGraph(graph);
}

// ------------------------------------------------------------------
// 合并增量(纯函数):同名/别名归并、关系去重、容量帽、合并前物理清水位
// ------------------------------------------------------------------
export function mergeDelta(
  graph,
  delta,
  batchId,
  settings = getGraphSettings(),
  // 审查修(critical):物理清水位与出身批次解耦 —— 手动重生成旧批次时
  // batchId 是旧号,若按它裁剪会把之后批次的全部图谱事实物理删光。
  // 调用方传 Math.max(batchId, 当前水位);默认回落 batchId 保持纯函数语义。
  trimWatermark = batchId,
) {
  const base = trimToWatermark(
    structuredClone(normalizeGraph(graph)),
    trimWatermark,
  );
  const g = { version: 1, nodes: base.nodes, links: base.links };

  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const aliasIndex = new Map();
  g.nodes.forEach((n) =>
    (n.aliases || []).forEach((a) => aliasIndex.set(normalizeId(a), n.id)),
  );
  const resolve = (name) => {
    const id = normalizeId(name);
    if (!id) return null;
    return byId.has(id) ? id : aliasIndex.get(id) || null;
  };

  const stats = { added: 0, updated: 0, addedLinks: 0, dropped: 0 };

  for (const raw of Array.isArray(delta.nodes) ? delta.nodes : []) {
    const name = String(raw?.name || "").trim();
    if (!name) continue;
    const type = NODE_TYPES.includes(raw.type) ? raw.type : "概念";
    const summary = String(raw.summary || "").slice(0, 120);
    const aliases = Array.isArray(raw.aliases)
      ? raw.aliases
          .map((a) => String(a).trim())
          .filter(Boolean)
          .slice(0, 6)
      : [];
    let id = resolve(name);
    if (!id) {
      id = normalizeId(name);
      const node = {
        id,
        name,
        type,
        summary,
        aliases,
        tags: [],
        src_batches: [batchId],
        manual: false,
      };
      g.nodes.push(node);
      byId.set(id, node);
      aliases.forEach((a) => aliasIndex.set(normalizeId(a), id));
      stats.added++;
    } else {
      const node = byId.get(id);
      // manual=true 表示用户手改过摘要,抽取不覆盖
      if (!node.manual && summary) node.summary = summary;
      if (!node.type) node.type = type;
      const aset = new Set([...(node.aliases || []), ...aliases]);
      aset.delete(node.name);
      node.aliases = [...aset].slice(0, 8);
      aliases.forEach((a) => aliasIndex.set(normalizeId(a), id));
      if (!Array.isArray(node.src_batches)) node.src_batches = [];
      if (!node.src_batches.includes(batchId)) node.src_batches.push(batchId);
      stats.updated++;
    }
  }

  const linkKey = (l) => `${l.source}→${l.target}#${l.type}`;
  const linkMap = new Map(g.links.map((l) => [linkKey(l), l]));
  for (const raw of Array.isArray(delta.links) ? delta.links : []) {
    const s = resolve(raw?.source);
    const t = resolve(raw?.target);
    if (!s || !t || s === t) {
      stats.dropped++;
      continue;
    }
    const type = LINK_TYPES.includes(raw.type) ? raw.type : "关联";
    const weight = Math.min(5, Math.max(1, parseInt(raw.weight) || 1));
    const note = String(raw.note || "").slice(0, 60);
    const key = `${s}→${t}#${type}`;
    const ex = linkMap.get(key);
    if (ex) {
      ex.weight = Math.max(Number(ex.weight) || 1, weight);
      if (note) ex.note = note;
      // 审查修:出身保留最早批次 —— 再观测不前移,否则回滚/收养会把
      // 早已成立的老关系误裁掉
      ex.src_batch = Math.min(Number(ex.src_batch) || batchId, batchId);
    } else {
      const l = { source: s, target: t, type, weight, note, src_batch: batchId };
      g.links.push(l);
      linkMap.set(key, l);
      stats.addedLinks++;
    }
  }

  // 容量帽:关系按 新近+权重 保留;节点按 手动>度数>新近 保留
  if (g.links.length > settings.max_links) {
    g.links.sort(
      (a, b) =>
        (Number(b.src_batch) || 0) - (Number(a.src_batch) || 0) ||
        b.weight - a.weight,
    );
    g.links = g.links.slice(0, settings.max_links);
  }
  if (g.nodes.length > settings.max_nodes) {
    const deg = new Map();
    g.links.forEach((l) => {
      deg.set(l.source, (deg.get(l.source) || 0) + 1);
      deg.set(l.target, (deg.get(l.target) || 0) + 1);
    });
    g.nodes.sort(
      (a, b) =>
        (b.manual ? 1 : 0) - (a.manual ? 1 : 0) ||
        (deg.get(b.id) || 0) - (deg.get(a.id) || 0) ||
        Math.max(0, ...(b.src_batches || [])) -
          Math.max(0, ...(a.src_batches || [])),
    );
    g.nodes = g.nodes.slice(0, settings.max_nodes);
    const ids = new Set(g.nodes.map((n) => n.id));
    g.links = g.links.filter((l) => ids.has(l.source) && ids.has(l.target));
  }

  return { graph: g, stats };
}

// ------------------------------------------------------------------
// 抽取
// ------------------------------------------------------------------
const SYS_PROMPT = [
  "你是长线角色扮演的记忆图谱抽取器。任务:从本批剧情总结中抽取对长期剧情有持续意义的实体节点与关系增量,输出严格 JSON,禁止输出 JSON 以外的任何文字与代码围栏。",
  `节点 type 只能取:${NODE_TYPES.join("、")}。`,
  `关系 type 只能取:${LINK_TYPES.join("、")}。`,
  "抽取规则:",
  "- 瞬时细节、一次性动作、纯氛围描写不入图;只收将来还会被引用的事实。",
  "- 名录中已有的实体必须沿用名录里的名字,不得改写;确属新实体才新建节点。",
  "- 每个节点的 summary 一句话概括其当前最新状态,不超过四十字。",
  "- 关系 weight 取一到五的整数,表示强度与确定性。",
  "- source 与 target 必须是本次输出节点或名录中的名字。",
  "- 没有可抽取内容时 nodes 与 links 都给空数组。",
  '输出格式:{"nodes":[{"name":"","type":"","summary":"","aliases":[]}],"links":[{"source":"","target":"","type":"","weight":1,"note":""}]}',
].join("\n");

let _graphRunning = false;
export function isGraphRunning() {
  return _graphRunning;
}

// 一次抽取的结果:{ok:true, stats} 或 {ok:false, code, reason}。
// code:master_off 总开关关着 | disabled 自动整理关着(只在自动抽取时) | busy 上一次还没结束 |
//       empty 这批没有总结文字 | chat_changed 聊天已切换 | model_error 状态模型调用失败 |
//       bad_reply 回复读不出来 | save_failed 没写进世界书
function extractFail(code, reason, extra = {}) {
  return { ok: false, code, reason, ...extra };
}

// 批次落盘后由 summary_logic 在总结锁内 await 调用;failsafe 不抛错(总结那边不看返回值)。
// opts.manual = true:面板「补整理最近一批」和控制台命令 GrudgeGraphExtractBatch 用 ——
// 那是你点名要整理,所以不看「总结后自动整理」开关;总开关照样拦。
// 返回实际结果(见 extractFail),面板据此提示,不再"没抽也说完成"。
export async function maybeExtractGraph(batchId, summaryList, fixedChatId = null, opts = {}) {
  const manual = !!opts?.manual;
  // 只有真正开跑的这一次才持有锁;前面这些检查不碰 _graphRunning
  // (旧写法在 try 里 return 也会走 finally 把别人的锁清掉)
  if (!isMasterEnabled()) return extractFail("master_off", "记恶总开关关着"); // 🔴 总开关
  const settings = getGraphSettings();
  if (!manual && !settings.enabled) return extractFail("disabled", "「总结后自动整理人物关系」关着");
  if (_graphRunning) return extractFail("busy", "上一次整理还没结束,稍后再试");
  if (!Array.isArray(summaryList) || !summaryList.length)
    return extractFail("empty", `第 ${batchId} 批没有总结文字`);
  const ctx = SillyTavern.getContext();
  const chatId = fixedChatId || ctx.chatId;
  if (!chatId || ctx.chatId !== chatId) {
    // 总结支持后台写锁定聊天,图谱抽取不支持 —— 本批跳过,
    // 切回后可在图谱面板按批号补抽(GrudgeGraphExtractBatch)
    console.warn(`${TAG} 聊天已切换,批次 ${batchId} 抽取跳过(可补抽)`);
    return extractFail("chat_changed", "聊天已经切换,这一批没整理");
  }

  _graphRunning = true;
  let stage = "prepare";
  try {
    const { graph } = await loadGraphRaw();
    const view = trimToWatermark(graph, batchId);
    const roster = view.nodes
      .slice(0, 200)
      .map((n) => `${n.name}|${n.type}`)
      .join("\n");
    const text = summaryList
      .map((s) => String(s?.content || ""))
      .join("\n\n")
      .slice(0, 12000);
    if (!text.trim()) return extractFail("empty", `第 ${batchId} 批没有总结文字`);

    const messages = [
      { role: "system", content: SYS_PROMPT },
      {
        role: "user",
        content: `【已有节点名录】\n${roster || "(空)"}\n\n【本批剧情总结】\n${text}`,
      },
    ];

    // status 副 API 通道(温度低利于结构化输出);generateText 无内建超时,自己加
    stage = "request";
    const raw = await withTimeout(generateText(messages, "status"), 90000);
    if (SillyTavern.getContext().chatId !== chatId)
      return extractFail("chat_changed", "等模型回复时聊天切换了,这一批没写入");

    stage = "parse";
    const parsed = extractJsonResult(String(raw || ""));
    const delta = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!delta || typeof delta !== "object") {
      console.warn(`${TAG} 批次 ${batchId} 抽取返回不可解析,本批跳过`);
      reportIncident("graph_extract", "状态模型的回复读不出来(不是要求的 JSON)", String(raw || "").slice(0, 2000), {
        channel: "status",
        batch: batchId,
        stage: "parse",
      });
      return extractFail("bad_reply", "状态模型的回复读不出来(不是要求的格式),这一批没写入");
    }

    // 审查修(critical):裁剪水位取 max(本批, 真实水位) —— 手动重生成旧批次时
    // 绝不按旧批号物理清掉之后批次的事实(与 maybeRunMemoryConsolidation 同款防护)
    const trimWm = Math.max(batchId, currentBatchWatermark());
    const { graph: merged, stats } = mergeDelta(
      graph,
      delta,
      batchId,
      settings,
      trimWm,
    );
    if (SillyTavern.getContext().chatId !== chatId)
      return extractFail("chat_changed", "聊天已经切换,这一批没写入");
    stage = "save";
    const saved = await saveGraph(merged);
    if (!saved) {
      reportIncident("graph_extract", "图谱没写进世界书(没打开聊天、聊天已切换或世界书不可用)", "", {
        channel: "status",
        batch: batchId,
        stage: "save",
      });
      return extractFail("save_failed", "图谱没写进世界书(聊天切换了或世界书不可用)");
    }
    console.log(
      `${TAG} ✅ 批次 ${batchId}:节点 +${stats.added}/更新 ${stats.updated},关系 +${stats.addedLinks},丢弃 ${stats.dropped}`,
    );
    return { ok: true, batch: batchId, stats };
  } catch (e) {
    console.warn(`${TAG} 抽取失败(不影响主流程,下批再试):`, e);
    reportIncident("graph_extract", e?.message || String(e), "", {
      channel: "status",
      batch: batchId,
      stage,
    });
    const msg = String(e?.message || e || "未知错误").slice(0, 200);
    return stage === "request"
      ? extractFail("model_error", `状态模型调用失败:${msg}`)
      : extractFail(stage === "save" ? "save_failed" : "error", `整理出错:${msg}`);
  } finally {
    _graphRunning = false;
  }
}

// 手动补抽:从世界书章节条目按批号提取切片原文(缺省最近一批;
// 审查修:参数化批号,切聊漏掉的历史批次也能补)。
// 返回 {ok:true, batch, count(这批几段总结), stats} 或 {ok:false, code, reason, batch?}
export async function extractBatchNow(batchId = null) {
  if (!isMasterEnabled()) return extractFail("master_off", "记恶总开关关着"); // 🔴
  const target =
    batchId !== null && batchId !== undefined && batchId !== "" && Number.isFinite(Number(batchId))
      ? Number(batchId)
      : currentBatchWatermark();
  if (target <= 0) return extractFail("no_batch", "这个聊天还没有写过总结,没有可整理的批次");
  if (target > currentBatchWatermark())
    return extractFail("beyond", `第 ${target} 批还没总结到(现在总结到第 ${currentBatchWatermark()} 批)`);
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return extractFail("no_worldbook", "当前聊天没有世界书(还没写过总结)");
  const entries = await window.TavernHelper.getWorldbook(wbName);
  const chatId = SillyTavern.getContext().chatId;
  const slices = [];
  for (const entry of entries || []) {
    if (!entry.extra || entry.extra.createdBy !== "grudge_summary") continue;
    if (entry.extra.source_file && entry.extra.source_file !== chatId) continue;
    for (const h of entry.extra.history || []) {
      if (Number(h.batch_id) !== target) continue;
      const uid = h.unique_id !== undefined ? h.unique_id : h.index;
      const m = String(entry.content || "").match(
        new RegExp(`<${uid}>([\\s\\S]*?)<\\/${uid}>`),
      );
      if (m && m[1].trim()) slices.push({ content: m[1].trim() });
    }
  }
  if (!slices.length)
    return extractFail("no_text", `第 ${target} 批总结在世界书里找不到文字`, { batch: target });
  const r = await maybeExtractGraph(target, slices, chatId, { manual: true });
  return r?.ok
    ? { ok: true, batch: target, count: slices.length, stats: r.stats }
    : { ...(r || extractFail("error", "整理没有返回结果")), batch: target, count: slices.length };
}

// 把一次整理的结果翻成一句提示(纯函数,面板用):{kind:'success'|'info'|'warning'|'error', text}
export function extractResultMessage(r) {
  if (!r || typeof r !== "object") return { kind: "error", text: "整理没有返回结果" };
  if (!r.ok) {
    const kind = r.code === "model_error" || r.code === "save_failed" || r.code === "error" ? "error" : "warning";
    return { kind, text: `没有整理:${r.reason || "原因不明"}` };
  }
  const s = r.stats || {};
  const added = Number(s.added) || 0;
  const updated = Number(s.updated) || 0;
  const links = Number(s.addedLinks) || 0;
  const dropped = Number(s.dropped) || 0;
  const head = `第 ${r.batch} 批总结整理完了`;
  if (!added && !updated && !links) {
    return { kind: "info", text: `${head},模型没有找到新的人物、事物或关系` };
  }
  return {
    kind: "success",
    text: `${head}:新增 ${added} 个、更新 ${updated} 个节点,新增 ${links} 条关系${dropped ? `;另有 ${dropped} 条关系对不上节点,没有收` : ""}`,
  };
}

// 控制台补抽入口:GrudgeGraphExtractBatch(批号)
if (typeof window !== "undefined") {
  window.GrudgeGraphExtractBatch = (b) => extractBatchNow(b);
}

// ------------------------------------------------------------------
// 面板用的维护操作(全部单次 await 落盘)
// ------------------------------------------------------------------
export async function deleteGraphNode(nodeId) {
  const { graph } = await loadGraphRaw();
  const before = graph.nodes.length;
  graph.nodes = graph.nodes.filter((n) => n.id !== nodeId);
  if (graph.nodes.length === before) return false;
  graph.links = graph.links.filter(
    (l) => l.source !== nodeId && l.target !== nodeId,
  );
  return saveGraph(graph);
}

export async function updateGraphNode(nodeId, patch) {
  const { graph } = await loadGraphRaw();
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return false;
  if (typeof patch.summary === "string") {
    // 面板保存前已显示字数、超出先问过;这里的截断只是兜底
    node.summary = patch.summary.slice(0, NODE_SUMMARY_MAX);
    node.manual = true; // 手改后抽取不再覆盖摘要
  }
  if (NODE_TYPES.includes(patch.type)) node.type = patch.type;
  return saveGraph(graph);
}

// 清空本聊天的图谱。当前聊天没绑世界书时本来就没有图谱:直接算清空了,不为此新建世界书。
export async function clearGraph() {
  const { wbName } = await loadGraphRaw();
  if (!wbName) return true;
  return saveGraph(emptyGraph());
}

// ------------------------------------------------------------------
// 导出(纯函数):导出的是本聊天图谱的全部原始数据,不是画布上按总结进度裁过的视图;
// 文件里写明这一点,并附上画布上显示的条数作对照。
// ------------------------------------------------------------------
export function buildGraphExport({ raw, chatId = "", watermark = 0, exportedAt = new Date() } = {}) {
  const full = normalizeGraph(raw);
  const view = trimToWatermark(full, watermark);
  return {
    format: "grudge_memory_graph",
    version: 1,
    note:
      "记恶记忆图谱:本聊天的全部数据。graph 里是存在世界书条目里的原样数据,包括画布上暂时不显示的部分" +
      "(来自删楼后退回的批次、还没被下一次整理清掉的)。counts.visible_* 是画布上显示的条数。",
    chat: String(chatId || ""),
    exported_at: new Date(exportedAt).toISOString(),
    summarized_batch: Number(watermark) || 0,
    counts: {
      nodes: full.nodes.length,
      links: full.links.length,
      visible_nodes: view.nodes.length,
      visible_links: view.links.length,
    },
    graph: full,
  };
}

// 导出文件名:记恶图谱_<聊天名>_<年月日-时分>.json(去掉文件名里不能用的字符)
export function graphExportFileName(chatId = "", date = new Date()) {
  const d = new Date(date);
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  const chat = String(chatId || "")
    .replace(/\.(json|jsonl)$/i, "")
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
    .trim()
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return `记恶图谱_${chat || "未命名聊天"}_${stamp}.json`;
}

// 当前总结进度(批号),面板导出时写进文件
export function getSummarizedBatch() {
  return currentBatchWatermark();
}
