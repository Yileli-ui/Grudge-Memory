import { generateText } from "./api.js";
import {
  extractJsonResult,
  isMasterEnabled,
  reportIncident,
  toStatusView,
} from "./utils.js";
import { hasBusiness } from "./v7/lineage.js";
import { GOAL_ROOT } from "./recent_goals.js";

// ==========================================
// 🧭 思考引擎 + 净化滤层 (think_engine.js) 2026-07
// ==========================================
// 吸收自 ArcFess 的 Egos 思考引擎与上下文压缩,按记恶架构本土化重铸:
//   · ArcFess 无结构化状态,场景识别要烧一次 LLM;记恶有状态变量与时空头,
//     直接喂给模型 —— 三步 COT 砍成一步(意图推断+关键词生成),省 2/3 调用
//   · 输出灌进现有双轨:关键词追加 BM25 词面、意图与关键词轻附向量检索词
//   · 净化滤层(默认关):检索融合后让副模型评估切片去留并压缩,时间戳/
//     批次标记必须原样保留 —— 记恶切片本就是摘要,收益小于 ArcFess 压原文,
//     故作为可选滤层供实验
// 全程 failsafe:任何失败返回 null/原样,检索管线照旧,绝不阻塞。

const TAG = "[记恶 思考引擎]";

const THINK_DEFAULTS = {
  enabled: true, // 检索前一次轻调用
  channel: "status", // 走哪个 API 通道(status=副API,llm=总结通道)
  feed_vector: true, // 意图+关键词是否轻附到向量检索词
  max_keywords: 8,
  timeout_ms: 30000,
};

const REFINE_DEFAULTS = {
  enabled: false, // 净化滤层(默认关)
  channel: "status",
  min_slices: 4, // 命中切片少于此数不值得烧一次调用
  timeout_ms: 45000,
};

export function getThinkSettings() {
  const root =
    SillyTavern.getContext().extensionSettings?.grudge_memory_system || {};
  return { ...THINK_DEFAULTS, ...(root.think || {}) };
}

export function saveThinkSettings(patch) {
  const ctx = SillyTavern.getContext();
  const root = (ctx.extensionSettings.grudge_memory_system =
    ctx.extensionSettings.grudge_memory_system || {});
  root.think = { ...getThinkSettings(), ...patch };
  if (typeof ctx.saveSettingsDebounced === "function")
    ctx.saveSettingsDebounced();
}

export function getRefineSettings() {
  const root =
    SillyTavern.getContext().extensionSettings?.grudge_memory_system || {};
  return { ...REFINE_DEFAULTS, ...(root.refine || {}) };
}

export function saveRefineSettings(patch) {
  const ctx = SillyTavern.getContext();
  const root = (ctx.extensionSettings.grudge_memory_system =
    ctx.extensionSettings.grudge_memory_system || {});
  root.refine = { ...getRefineSettings(), ...patch };
  if (typeof ctx.saveSettingsDebounced === "function")
    ctx.saveSettingsDebounced();
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error(`超时(${ms / 1000}s)`)), ms),
    ),
  ]);
}

// 读当前状态块(消息变量 grudge_data)与最新时空头,作为"场景"直供 ——
// 这正是相对 ArcFess 省掉一步 COT 的资本
function collectSceneGrounding() {
  const out = { status: "", spacetime: "" };
  try {
    const chat = SillyTavern.getContext().chat || [];
    for (let i = chat.length - 1, seen = 0; i >= 0 && seen < 3; i--) {
      const msg = chat[i];
      if (!msg || msg.is_user || msg.is_system) continue;
      seen++;
      const m = String(msg.mes || "").match(/『✨(.+?)✨』/);
      if (m) {
        out.spacetime = m[1].trim();
        break;
      }
    }
  } catch (e) {
    /* 时空头拿不到就空着 */
  }
  try {
    const vars = window.TavernHelper?.getVariables?.({ type: "message" });
    const ad = vars?.grudge_data;
    // 只剩系统根($meta)或空对象按没有状态处理
    if (hasBusiness(ad)) {
      // 系统根不进场景摘要;近期目标只经主模型闸门放行,思考引擎一律不带(规格一(六)5)
      const view = toStatusView(ad);
      delete view[GOAL_ROOT];
      if (Object.keys(view).length) {
        out.status = JSON.stringify(view).slice(0, 1600);
      }
    }
  } catch (e) {
    /* 状态拿不到就空着 */
  }
  return out;
}

const THINK_SYS = [
  "你是长线角色扮演记忆系统的检索导航员。任务:根据当前场景与最近对话,推断本轮生成最需要调取的历史记忆方向,输出严格 JSON,禁止输出 JSON 以外的任何文字与代码围栏。",
  "规则:",
  "- intent 用一句话概括本轮的叙事意图与情感走向,不超过三十字。",
  "- keywords 给出用于检索历史记忆的关键词,优先使用剧情中出现过的人名、地名、物件、事件的原文词汇;概念词其次。",
  "- 关键词彼此不重复,总数不超过给定上限。",
  "- 没有值得检索的内容时 keywords 给空数组。",
  '输出格式:{"intent":"","keywords":[""]}',
].join("\n");

// 检索前思考:返回 {intent, keywords} 或 null(失败/关闭)
export async function runThinkEngine(recentContextText) {
  try {
    if (!isMasterEnabled()) return null;
    const settings = getThinkSettings();
    if (!settings.enabled) return null;
    const ctxText = String(recentContextText || "").slice(-6000);
    if (!ctxText.trim()) return null;

    const ground = collectSceneGrounding();
    const userMsg = [
      ground.spacetime ? `【当前时空】${ground.spacetime}` : "",
      ground.status ? `【当前状态】${ground.status}` : "",
      `【最近对话】\n${ctxText}`,
      `【关键词上限】${settings.max_keywords}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const raw = await withTimeout(
      generateText(
        [
          { role: "system", content: THINK_SYS },
          { role: "user", content: userMsg },
        ],
        settings.channel,
      ),
      settings.timeout_ms,
    );
    const parsed = extractJsonResult(String(raw || ""));
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!obj || typeof obj !== "object") return null;
    const intent = String(obj.intent || "").slice(0, 60);
    const keywords = (Array.isArray(obj.keywords) ? obj.keywords : [])
      .map((k) => String(k).trim())
      .filter((k) => k && k.length <= 24)
      .slice(0, settings.max_keywords);
    if (!intent && !keywords.length) return null;
    console.log(
      `${TAG} 🎯 意图: ${intent || "(空)"} | 关键词: ${keywords.join("、") || "(空)"}`,
    );
    return { intent, keywords };
  } catch (e) {
    console.warn(`${TAG} 失败(检索照常):`, e?.message || e);
    reportIncident("think_engine", e?.message || String(e), "", {
      channel: getThinkSettings().channel,
    });
    return null;
  }
}

// 把思考结果灌进双轨检索词(纯函数)
export function applyThinkToQueries(think, vectorQueryText, bm25QueryText) {
  if (!think) return { vectorQueryText, bm25QueryText };
  const settings = getThinkSettings();
  const kwLine = think.keywords.join(" ");
  let v = vectorQueryText;
  let b = bm25QueryText;
  if (kwLine) {
    // BM25 词面:关键词重复一次加权(词频即权重)
    b = `${b}\n${kwLine} ${kwLine}`.trim();
  }
  if (settings.feed_vector && (think.intent || kwLine)) {
    v = `${v}\n[检索焦点] ${think.intent} ${kwLine}`.trim();
  }
  return { vectorQueryText: v, bm25QueryText: b };
}

const REFINE_SYS = [
  "你是长线角色扮演记忆系统的注入前过滤器。输入是若干条编号的历史记忆切片与本轮检索意图。任务:判定每条切片对本轮生成是否有用,输出严格 JSON,禁止输出 JSON 以外的任何文字与代码围栏。",
  "规则:",
  "- 有用的切片保留:可原样保留,也可压缩为更精炼的版本,但时间标记、批次标记、人名、既定事实必须原样保留,不得改写、不得虚构。",
  "- 无用的切片直接不出现在输出里。",
  "- 拿不准的一律保留原文。",
  '输出格式:{"keep":[{"i":1,"text":""}]},i 为切片编号,text 为保留文本。',
].join("\n");

// 检索后净化:返回过滤/压缩后的 mergedList;任何失败返回原样
export async function refineMergedSlices(mergedList, intent, recentContextText) {
  try {
    if (!isMasterEnabled()) return mergedList;
    const settings = getRefineSettings();
    if (!settings.enabled) return mergedList;
    if (!Array.isArray(mergedList) || mergedList.length < settings.min_slices)
      return mergedList;

    const numbered = mergedList
      .map((it, i) => `#${i + 1}\n${String(it.text || "").slice(0, 1200)}`)
      .join("\n\n");
    const userMsg = [
      intent ? `【本轮检索意图】${intent}` : "",
      `【最近对话】\n${String(recentContextText || "").slice(-3000)}`,
      `【候选切片】\n${numbered}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const raw = await withTimeout(
      generateText(
        [
          { role: "system", content: REFINE_SYS },
          { role: "user", content: userMsg },
        ],
        settings.channel,
      ),
      settings.timeout_ms,
    );
    const parsed = extractJsonResult(String(raw || ""));
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    const keep = Array.isArray(obj?.keep) ? obj.keep : null;
    if (!keep) return mergedList;

    const out = [];
    for (const k of keep) {
      const idx = parseInt(k?.i) - 1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= mergedList.length)
        continue;
      const orig = mergedList[idx];
      const text = String(k?.text || "").trim();
      // 压缩文本过短视为异常,回退原文;防模型顺手清空
      out.push(
        text.length >= 20 ? { ...orig, text, _refined: true } : orig,
      );
    }
    // 全被丢弃(或解析对不上号)时保守回退原样 —— 滤层只做减法不做清空
    if (!out.length) return mergedList;
    console.log(
      `[记恶 净化滤层] ${mergedList.length} → ${out.length} 条(压缩 ${out.filter((o) => o._refined).length})`,
    );
    return out;
  } catch (e) {
    console.warn("[记恶 净化滤层] 失败(注入原样):", e?.message || e);
    reportIncident("refine_filter", e?.message || String(e), "", {
      channel: getRefineSettings().channel,
    });
    return mergedList;
  }
}
