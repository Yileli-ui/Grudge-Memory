// =============================================================================
// 记恶 主动补读轨 (Recall Track) — 借鉴 Memory Wizard <recall> (2026-06)
// =============================================================================
// 主模型在回复里写 <recall>查询词</recall> 表示"我缺这段记忆,但没给我"。
// 记恶 拿查询词做一次额外向量检索 → 把结果追加进当前回复 → 调 ST 续写,
// 让主模型带着补读的记忆把当前轮写完(agentic retrieval:检索权部分交给主模型)。
//
// 防循环闸(防 continue 无限递归):
//   1. 重入锁 _isHandlingRecall:续写期间的 rendered 事件不再进入
//   2. 本轮查询去重 _recalledThisTurn
//   3. 每轮总配额 settings.max(跨 hop 累计)
//
// 2026-07 audit 修(记忆体系彻查):
//   - 补读检索带完整排除集:可见区切片 + recent 已注入 + 本轮主检索已注入 +
//     本轮已补读命中 —— 补读配额不再浪费在"上下文里已有的内容"上
//   - skipEcho=true:补读是离轴只读检索,不许覆盖主检索建立的回响状态
//   - 二跳:续写后模型若基于首跳结果再发新 <recall>,配额内继续补(多跳/时间
//     指涉类回忆是迭代检索收益最大的题型)
//   - 模板自带 PAST 属性标注 + 状态权威裁决语(补读绕开 RAG 容器的 CONFLICT
//     RULE 辖域,必须自带裁决方向)
// 失败安全:任何异常只 warn,绝不卡住主流程。
// =============================================================================

import {
  queryDual,
  getLastRetrievalPayload,
  getEffectiveSettings,
} from "./rag_logic.js";
import { getSmartCollectionId } from "./utils.js";
import { getChatRagFiles } from "./rag.js";
import { getKbSearchPayload } from "./knowledge.js";
import {
  getLastSummarizedId,
  getSummarySettings,
  getIsSummarizing,
} from "./summary_logic.js";
import {
  getLatestRecentSummaries,
  getVisibleRangeSliceIds,
  getResidentVolumeIds,
} from "./worldbook_api.js";

const DEFAULT_RECALL_SETTINGS = Object.freeze({
  enabled: true,
  tag: "recall", // <recall>...</recall>
  max: 2, // 一轮总补读配额(跨 hop 累计;audit:多跳检索对时间指涉类收益明显)
  // 补读内容格式:<recall_result> 自定界包裹(配合剥离正则);
  // 括注 = PAST 标注 + 状态权威裁决(抽象规则,禁带示例)
  template:
    "<recall_result>\n[系统补读 · {query}]（以下为事发当时的历史事实,若与当前状态块冲突,一律以当前状态块为准）\n{content}\n</recall_result>",
});

function getRecallSettings() {
  const ext =
    SillyTavern.getContext().extensionSettings?.grudge_memory_system || {};
  return { ...DEFAULT_RECALL_SETTINGS, ...(ext.recall || {}) };
}

let _isHandlingRecall = false;
const _recalledThisTurn = new Set(); // 本轮已补读的查询(防同轮重复)
const _turnHitIds = new Set(); // 本轮补读已命中的切片 id(跨 hop 去重)

// audit 修(#3):复用拦截器同款接力协议边界,算补读检索的排除集。
// 组成:recent 已注入切片 ∪ 可见区切片 ∪ 本轮主检索已注入 ∪ 本轮已补读命中。
// 失败退化为仅含已补读命中(宁可重复,不可漏检)。
async function computeRecallExcludeIds() {
  const ids = new Set();
  try {
    let hideBoundary = null;
    const lastSumId = getLastSummarizedId();
    const keepCount = getSummarySettings()?.hide_skip_count ?? 5;
    if (lastSumId >= 0) hideBoundary = lastSumId - keepCount;

    // audit 修:走 getEffectiveSettings(含角色卡 grudge_rag_settings 深合并),
    // 与拦截器实际注入的 recent 条数保持同一来源,排除集才对得上注入集
    const recentCount =
      getEffectiveSettings()?.injection_settings?.recent_count || 2;
    if (recentCount > 0) {
      const recentData = await getLatestRecentSummaries(
        recentCount,
        hideBoundary,
      );
      (recentData?.ids || []).forEach((id) => ids.add(id));
    }

    const visibleIds = await getVisibleRangeSliceIds(hideBoundary);
    (visibleIds || []).forEach((id) => ids.add(id));

    // 常驻卷正文已在 prompt(constant 条目),补读召回即双份
    const residentVolIds = await getResidentVolumeIds();
    (residentVolIds || []).forEach((id) => ids.add(id));

    // 本轮主检索已注入的切片(RAG 容器里已有,补读再捞=三重注入)
    const lastPayload = getLastRetrievalPayload();
    (lastPayload?.merged_chat_results || []).forEach((r) => {
      if (r && r.index != null) ids.add(r.index);
    });
  } catch (e) {
    console.warn("[记恶 Recall] 排除集计算失败(退化为最小排除):", e);
  }
  for (const id of _turnHitIds) ids.add(id);
  return [...ids];
}

// 一次补读检索,返回拼好的文本(失败返回空串)
async function recallSearch(query) {
  try {
    const excludeIds = await computeRecallExcludeIds();
    const payload = await queryDual({
      searchText: query,
      bm25SearchText: query,
      currentChatId: getSmartCollectionId(),
      extraChatFiles: getChatRagFiles() || [],
      excludeIds, // audit 修(#3):不再硬编码空数组
      bm25Configs: { chat: [], kb: [], chat_top_k: 3 },
      kbPayload: getKbSearchPayload(),
      isSilent: true, // 后台补读,不弹检索 toastr
      skipEcho: true, // audit 修(#7):只读检索,不覆盖回响状态
    });
    const chatHits = (payload?.merged_chat_results || [])
      .filter((r) => r && r.text)
      .slice(0, 6); // 只取实际注入的前 6 条
    // audit 修:只把【实际注入】的命中记入跨 hop 去重集 —— 第 7 条起从未
    // 进上下文,排除它等于白白压缩后续补读命中面(宁可重复,不可漏检)
    chatHits.forEach((r) => {
      if (r.index != null) _turnHitIds.add(r.index);
    });
    const chat = chatHits.map((r) => r.text).join("\n\n");
    const kb = (payload?.merged_kb_results || [])
      .map((r) => r.text)
      .filter(Boolean)
      .slice(0, 3)
      .join("\n\n");
    return [chat, kb].filter(Boolean).join("\n\n");
  } catch (e) {
    console.warn("[记恶 Recall] 检索失败:", e);
    return "";
  }
}

// 读某楼当前正文(读不到返回 null)
function readMes(messageId) {
  try {
    const msgs = window.TavernHelper.getChatMessages(
      `${messageId}-${messageId}`,
      { include_swipes: false },
    );
    return msgs && msgs[0] ? msgs[0].message || msgs[0].mes || "" : null;
  } catch {
    return null;
  }
}

// 收尾清理:剥净本楼残留的 recall 标签(不续写)。供各最终出口共用。
async function stripLeftoverTags(messageId, re) {
  try {
    const cur = readMes(messageId);
    if (!cur) return;
    re.lastIndex = 0;
    const clean = cur.replace(re, "").trim();
    if (clean !== cur.trim()) {
      await window.TavernHelper.setChatMessages(
        [{ message_id: messageId, message: clean }],
        { refresh: "affected" },
      );
    }
  } catch {}
}

// 供 index.js 重试链查询:补读进行中时重试应继续等,而不是撞锁被吞
export function isHandlingRecall() {
  return _isHandlingRecall;
}

// 主入口:character_message_rendered 后调用
export async function handleRecallTag(messageId) {
  try {
    const settings = getRecallSettings();
    if (!settings.enabled) return;
    if (_isHandlingRecall) return; // 闸1:续写产生的 rendered 事件不再进入
    if (!window.TavernHelper) return;

    const tag = settings.tag || "recall";
    const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "gi");
    const maxTotal = settings.max || 2;

    // 快速探测:本楼没有 recall 标签就不进锁
    const probe = readMes(messageId);
    if (!probe || !probe.match(re)) return;

    // audit 修(重入窗口):确认有活儿后立刻上锁,统一在 finally 复位
    _isHandlingRecall = true;

    // hop 循环:每 hop 处理当前楼内"未补读过"的查询 → 写回 → 续写;
    // 续写后模型可能基于补读结果再发新 <recall>(二跳),配额内继续。
    let hop = 0;
    while (hop < 4) {
      // hop 上限只是安全阀,真正的配额是 _recalledThisTurn.size < maxTotal
      hop++;

      // audit 修(M3):hop1 的 continue 结束会经 generation_ended 启动自动总结;
      // 总结锁窗内绝不能继续改楼/续写(会与隐藏/落盘交叉写)。剥净标签退出。
      if (hop > 1 && getIsSummarizing()) {
        console.log(
          "[记恶 Recall] 总结已启动,放弃后续 hop(剥净残留标签退出)",
        );
        await stripLeftoverTags(messageId, re);
        return;
      }

      const mes = readMes(messageId);
      if (!mes) return;

      const matches = [...mes.matchAll(re)];
      if (!matches.length) return;

      // 闸2+3:去重 + 总配额
      const queries = [];
      for (const m of matches) {
        const q = (m[1] || "").trim();
        if (!q || _recalledThisTurn.has(q)) continue;
        if (_recalledThisTurn.size + queries.length >= maxTotal) break;
        queries.push(q);
      }

      // 检索每个查询
      let recalledText = "";
      for (const q of queries) {
        const found = await recallSearch(q);
        _recalledThisTurn.add(q);
        if (found) {
          recalledText +=
            settings.template
              .replace("{query}", q)
              .replace("{content}", found) + "\n\n";
        }
      }

      // 竞态防御:检索耗时几秒,期间状态轨可能已改写本楼(append 状态宏)。
      // 写回前重读最新 mes 基于它改,绝不用陈旧快照整段覆盖。
      let curMes = readMes(messageId);
      if (curMes == null) curMes = mes;

      const cleanMes = curMes.replace(re, "").trim();

      // 无补读内容(或配额耗尽没查询) → 仅剥残留标签,不续写
      if (!recalledText.trim()) {
        if (cleanMes !== curMes.trim()) {
          await window.TavernHelper.setChatMessages(
            [{ message_id: messageId, message: cleanMes }],
            { refresh: "affected" },
          );
        }
        console.log("[记恶 Recall] 未检索到新内容,不续写");
        return;
      }

      const newMes = cleanMes + "\n\n" + recalledText.trim();
      await window.TavernHelper.setChatMessages(
        [{ message_id: messageId, message: newMes }],
        { refresh: "affected" },
      );

      console.log(
        `[记恶 Recall] 🔎 hop${hop} 补读 ${queries.length} 条 → 追加进回复,触发续写(本轮配额 ${_recalledThisTurn.size}/${maxTotal})`,
      );

      // 续写:让主模型带着补读内容写完当前轮(重入锁保持持有)
      const context = SillyTavern.getContext();
      if (typeof context.generate === "function") {
        await context.generate("continue");
      } else if (typeof context.executeSlashCommands === "function") {
        await context.executeSlashCommands("/continue");
      }

      // 配额耗尽则不再看下一 hop(audit 修 m1:出口前剥净续写新发的标签)
      if (_recalledThisTurn.size >= maxTotal) {
        await stripLeftoverTags(messageId, re);
        return;
      }
      // 否则回到循环顶部,重读本楼看续写有没有发新 <recall>
    }
    // hop 安全阀耗尽出口:同样收尾剥净
    await stripLeftoverTags(messageId, re);
  } catch (e) {
    console.warn("[记恶 Recall] 补读处理失败(不影响主流程):", e);
  } finally {
    _isHandlingRecall = false;
  }
}

// 新一轮用户发言时清空本轮状态(由 index.js 在 user 消息时调用)
export function resetRecallTurn() {
  _recalledThisTurn.clear();
  _turnHitIds.clear();
}
