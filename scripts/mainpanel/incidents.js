// "最近的问题":读后端诊断日志(只读接口 /incident/query),翻成大白话。总览页和"工具与排查"页共用。
import { esc } from "./kit.js";

// 诊断日志里的功能代号 → 一句大白话标题
const MODULE_TEXT = {
  status_partial: "状态更新只写进了一部分",
  status_guard: "状态模型的回复格式不对,这一轮没写入",
  status_exception: "状态模型请求失败",
  status_write: "状态写入楼层失败",
  status_zod: "状态没通过输出校验",
  status_gc: "状态校准失败",
  status_sheet: "回复里的角色档案读不出来",
  status_macro_position: "状态宏的位置会让提示词缓存失效",
  status_ghost_kill: "清掉了残留的状态数据",
  v7_load: "状态内核加载失败",
  think_engine: "思考引擎失败(这一轮照常检索)",
  refine_filter: "净化滤层失败(这一轮的记忆原样放进提示词)",
  rag_embed: "向量检索失败,这一轮只用关键词检索",
  rag_query: "记忆检索失败",
  rerank: "重排失败",
  graph_extract: "图谱整理失败",
  card_write_unverified: "写角色卡后读回来不一致",
  card_upgrade: "卡升级出错",
  kb_manage: "知识库操作失败(建库、重建关键词库、删除或保存到本卡)",
  v7_rollback: "回滚与备份出错",
  rag_panel: "记忆检索页的设置没存上或没生效",
  status_settings: "状态追踪页的设置没存进去",
  bm25_rebuild: "关键词索引没建成",
  bm25_card: "关键词设置没写进角色卡",
  panel_commit: "面板里的修改没写进去",
  reflection_volume: "卷摘要没写成",
  reflection_portrait: "人物画像没写成",
  reflection_regenerate: "重写卷摘要与画像出错",
  goal_leak: "近期目标可能漏给主模型",
  outfit_retag: "按穿着改服饰标签失败",
  summary_parse: "总结模型的回复读不出来,这一批没写入",
  summary_request: "总结模型请求失败",
};

export function incidentTitle(module) {
  return MODULE_TEXT[module] || `其它问题(${module || "未知"})`;
}

function headers() {
  try {
    const h = SillyTavern.getContext().getRequestHeaders?.();
    return Object.assign({ "Content-Type": "application/json" }, h || {});
  } catch (e) {
    return { "Content-Type": "application/json" };
  }
}

export async function fetchIncidents({ limit = 20, chat, since } = {}) {
  const res = await fetch("/api/plugins/grudge-rag/incident/query", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ limit, chat, since }),
  });
  if (!res.ok) throw new Error(`诊断日志读取失败(HTTP ${res.status})`);
  const j = await res.json();
  return Array.isArray(j.items) ? j.items : [];
}

function fmtTime(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return "";
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`;
}

// 一条记录的细节行:楼号、模型、原因摘要(原因是插件自己写的中文,截短)
function detail(it) {
  const bits = [];
  if (it.msg_id !== null && it.msg_id !== undefined && it.msg_id !== "") bits.push(`第 ${it.msg_id} 楼`);
  if (it.model) bits.push(it.model);
  if (it.reason) bits.push(String(it.reason).slice(0, 120));
  return bits.join(" · ");
}

export function renderIncidentList(items, { empty = "最近没有问题记录。" } = {}) {
  if (!items.length) return `<div class="gm-empty">${esc(empty)}</div>`;
  return `<div class="gm-issues">${items
    .map((it) => `<div class="gm-issue"><time>${esc(fmtTime(it.ts))}</time><div class="what">${esc(incidentTitle(it.module))}<small>${esc(detail(it))}</small></div></div>`)
    .join("")}</div>`;
}

// 最近 24 小时有没有问题(导航上的黄点用)
export async function hasRecentIncidents(hours = 24) {
  try {
    const since = Date.now() - hours * 3600 * 1000;
    const items = await fetchIncidents({ limit: 1, since });
    return items.length > 0;
  } catch (e) {
    return false;
  }
}
