import { generateText } from "./api.js";
import {
  saveSummaryBatchToWorldbook,
  findBatchInfo,
  getPreviousSummaries,
  getLatestSummaryInfo,
  getSnappedHideBoundary,
  getTakenBatchIds,
  deleteSummaryItem,
  deleteSummaryBatch,
} from "./worldbook_api.js";
import {
  applyRegexRules,
  processMacros,
  getContextData,
  reportIncident,
} from "./utils.js";
import { computeAutoRange, pickAutoBatchIndex } from "./summary_rules.js";
import { confirm as gmConfirm, alertBox as gmAlert, toast as gmToast } from "./mainpanel/kit.js";
import { parseSummaryResponse } from "./summary_parse.js";
// 上游 3.3.6:词典变更改走后端增量重索引,triggerFullBm25Rebuild 不再从总结路径触发
import { autoUpdateDictionary } from "./bm25_logic.js";
import { findBaseStatus, RETIRED_STATES } from "./status_logic.js";
// status_logic 的新导出(清洗口径与配置指纹)按名取,缺了不影响总结
import * as statusLogic from "./status_logic.js";
import { hasBusiness } from "./v7/lineage.js";
import { collectRoundBriefs, buildRoundBriefsBlock } from "./v7/modules/brief.js";
import { isBriefActive } from "./status_v7_settings.js";
import {
  maybeRunMemoryConsolidation,
  markPortraitDirty,
  handleVolumeRollback,
  resealVolume,
} from "./reflection.js";
import { deleteBatchMemory, deleteMemory } from "./rag_logic.js";
import { maybeExtractGraph, refreshDigestEntry } from "./graph_logic.js";
import { getSmartCollectionId, isMasterEnabled } from "./utils.js";

export const MODULE_NAME = "grudge_memory_system";

// 🆕 P1(2026-06):状态锚点 —— 从状态轨取待总结范围末楼的结构化现状(时间/地点/
// 在场角色/进行中事件),作为 system 锚点喂给总结 LLM。总结轨此前与状态轨完全
// 隔离,LLM 只能从原文自行推断时空人物,易漂移且与状态轨结论不一致。
// 只取定位性字段,不喂全状态(体积与必要性考量)。
function buildStatusAnchor(anchorMsgId) {
  try {
    const base = findBaseStatus(anchorMsgId);
    const d = base && base.id !== -1 ? base.data : null;
    if (!d) return "";

    const lines = [];
    const world = d.世界 || {};
    if (world.时间) lines.push(`时间: ${world.时间}`);
    if (world.当前地点) lines.push(`地点: ${world.当前地点}`);

    const present = [];
    const retired = [];
    for (const group of [d.女性角色, d.男性角色]) {
      if (!group || typeof group !== "object") continue;
      for (const [name, ch] of Object.entries(group)) {
        // 注意:"不在场"也 includes("在场"),必须先排除否定词(不/离/无)
        const st = String(ch?.在场追踪?.状态 || "");
        const isPresent =
          st.includes("在场") &&
          !st.includes("不在场") &&
          !st.includes("离") &&
          !st.includes("无");
        if (isPresent) present.push(name);
        else if (RETIRED_STATES.includes(st)) retired.push(`${name}(${st})`);
      }
    }
    if (present.length) lines.push(`在场角色: ${present.join("、")}`);
    // 已死亡 / 永久退场也进锚点,防止总结把他们写成仍在活动
    if (retired.length) lines.push(`已退场角色: ${retired.join("、")}`);

    if (!lines.length) return "";
    return (
      "<status_anchor>\n以下是该段剧情结束时刻的权威状态快照(由状态追踪系统维护)。总结产出的时间、地点、人物必须与之一致,不得自行推断出与快照矛盾的时空或人物关系。\n" +
      lines.join("\n") +
      "\n</status_anchor>"
    );
  } catch (e) {
    console.warn("[记恶 Summary] 状态锚点构建失败(跳过,不影响总结):", e);
    return "";
  }
}
// 🆕 P5(每轮一句概览,D6 八 7):待总结范围内各 AI 楼的有效 grudge_brief(to 等于该格可信楼级 id,
// 克隆来的自动失效)按先后排成 <round_briefs>,只作时间顺序参考。开关关着或没有条目时返回空串。
// 格归属判定带与抽取相同的清洗口径与配置指纹,不和 runner 争判定缓存(实现期修订七 9)
function buildRoundBriefs(startId, endId) {
  try {
    if (!Number.isInteger(startId) || !Number.isInteger(endId) || startId > endId) return "";
    if (!isBriefActive()) return "";
    const chat = SillyTavern.getContext().chat || [];
    let opts = null;
    if (typeof statusLogic.statusClsOpts === "function") opts = statusLogic.statusClsOpts();
    if (!opts || typeof opts !== "object") {
      opts = {};
      if (typeof statusLogic.statusBodyFor === "function") {
        opts.bodyOf = (text, idx) => statusLogic.statusBodyFor(idx)(text);
      }
      const key =
        typeof statusLogic.getStatusBodyKey === "function"
          ? statusLogic.getStatusBodyKey()
          : null;
      if (typeof key === "string" && key) opts.bodyKey = `cfg:${key}`;
    }
    return buildRoundBriefsBlock(collectRoundBriefs(chat, startId, endId, opts));
  } catch (e) {
    console.warn("[记恶 Summary] 逐轮概览组装失败(跳过,不影响总结):", e);
    return "";
  }
}

// 🆕 audit 修(SOTA·场景吸附,2026-07):纯楼数硬切会把场景拦腰截断,切片跨
// 场景混杂降低嵌入判别度(SeCom:话题连贯段优于按轮/按窗切)。不做逐句语义
// 切块(成本不抵收益),用状态轨已落盘的 地点+日期 找场景断点,把批次末楼
// 吸附过去。零额外 LLM/嵌入调用。
// 场景签名 = 地点 + 天级日期(时分变化不算换场景,防误报)。
function sceneSignatureFromData(d) {
  try {
    const world = d?.世界 || {};
    const loc = String(world.当前地点 || "").trim();
    const timeStr = String(world.时间 || "");
    const dayMatch = timeStr.match(
      /\d{4}\s*[\/\-年]\s*\d{1,2}\s*[\/\-月]\s*\d{1,2}/,
    );
    const day = dayMatch ? dayMatch[0].replace(/\s+/g, "") : "";
    if (!loc && !day) return null;
    return `${loc}|${day}`;
  } catch {
    return null;
  }
}

function readFloorGrudgeData(msgId) {
  try {
    const vars = window.TavernHelper.getVariables({
      type: "message",
      message_id: msgId,
    });
    // 只剩系统根($meta)的楼不算有状态,否则会拿到空的场景签名(D0 三 甲 20)
    if (vars && hasBusiness(vars.grudge_data)) {
      return vars.grudge_data;
    }
  } catch {}
  return null;
}

// 在 [end-2, end+1] 窗口内找最近的场景断点,把批次末楼吸附到断点前的 AI 楼。
// 硬约束(与原有边界修正规则完全一致):新末楼必须是 AI 楼、> lastSummarizedId;
// 向上吸附需 latestId > 新末楼(挂起规则)。无断点/无状态数据 → 原值返回。
function snapEndToSceneBreak(targetEndId, lastSummarizedId, latestId) {
  try {
    if (!window.TavernHelper) return targetEndId;
    const lo = Math.max(lastSummarizedId + 1, targetEndId - 2);
    const hi = Math.min(latestId, targetEndId + 1);
    if (hi - lo < 1) return targetEndId;

    const msgs = window.TavernHelper.getChatMessages(`${lo}-${hi}`) || [];
    const sigs = []; // 窗口内 AI 楼的 {id, sig},按楼号升序
    for (const m of msgs) {
      if (!m || m.is_user || m.role === "user") continue;
      const d = readFloorGrudgeData(m.message_id);
      const sig = d ? sceneSignatureFromData(d) : null;
      if (sig) sigs.push({ id: m.message_id, sig });
    }
    if (sigs.length < 2) return targetEndId;

    // 相邻签名变化 = 新场景从 sigs[i].id 开始 → 批次应结束在它前一楼;
    // 多个断点取离原边界最近的。
    // 二次审查修:两个签名楼必须紧邻(间隔≤2,中间最多夹一个 user 楼)——
    // 隔着无 grudge_data 的 AI 楼(swipe 清空/状态写失败)时场景归属未知,
    // 断点位置不可靠,宁可不吸附。
    let best = null;
    for (let i = 1; i < sigs.length; i++) {
      if (sigs[i].id - sigs[i - 1].id > 2) continue;
      if (sigs[i].sig !== sigs[i - 1].sig) {
        const cand = sigs[i].id - 1;
        if (
          best === null ||
          Math.abs(cand - targetEndId) < Math.abs(best - targetEndId)
        ) {
          best = cand;
        }
      }
    }
    if (best === null || best === targetEndId) return targetEndId;
    if (best <= lastSummarizedId) return targetEndId;

    // 断点前一楼可能是 user 楼(换场景常由 user 发起)→ 向下找最近 AI 楼,
    // user 楼留给下一批作开头(与原有回退规则同款)
    let finalEnd = best;
    while (finalEnd > lastSummarizedId) {
      const mm = window.TavernHelper.getChatMessages(`${finalEnd}-${finalEnd}`);
      const m0 = mm && mm[0];
      if (m0 && !(m0.is_user || m0.role === "user")) break;
      finalEnd--;
    }
    if (finalEnd <= lastSummarizedId || finalEnd === targetEndId)
      return targetEndId;
    // 挂起规则:末楼为 AI 时必须有后续楼确认(防吸到正在生成/待重随的楼)
    if (latestId <= finalEnd) return targetEndId;

    console.log(
      `[记恶] 🎬 场景吸附:批次末楼 #${targetEndId} → #${finalEnd}(窗口内检测到场景断点)`,
    );
    return finalEnd;
  } catch (e) {
    console.warn("[记恶] 场景吸附失败(保持原边界):", e);
    return targetEndId;
  }
}

let isSummarizing = false;
// 2026-11-28:wrapper_template 删掉(没有任何代码读它);group_size 固定 10、没有界面,保存时不再覆盖它
const DEFAULT_GLOBAL_SETTINGS = Object.freeze({
  trigger_interval: 30,
  hide_skip_count: 5,
  regex_strings: [],
  output_regex: [],
  skip_layer_zero: true,
  regex_skip_user: true,
  group_size: 10,
  auto_run: true, // 全局开关。旧版按聊天存过 chatMetadata.grudge_config.auto_run,新版不再读它(打开聊天时清掉)
  summary_messages: [
    {
      type: "char_info",
      role: "system",
      enabled: true,
    },
    {
      type: "user_info",
      role: "system",
      enabled: true,
    },
    { type: "prev_summaries", role: "system", count: 0 },
    {
      role: "system",
      content: "建议放置破限内容",
    },
    { role: "user", content: "{{context}}" },
    {
      role: "user",
      content: "建议放置总结的要求，如字数、格式等",
    },
  ],
});

// 按聊天存的只有这一项(chatMetadata.grudge_config.exclude_user):「不发送你的发言」
const DEFAULT_LOCAL_SETTINGS = Object.freeze({
  exclude_user: false,
});
const GLOBAL_KEYS = Object.keys(DEFAULT_GLOBAL_SETTINGS);
const LOCAL_KEYS = Object.keys(DEFAULT_LOCAL_SETTINGS);

// 清洗规则列表里旧版存过纯字符串(当提取规则用);运行时按 {regex, type} 读,字符串会被静默跳过 → 读的时候就地转好
function normalizeRuleList(list) {
  if (!Array.isArray(list)) return [];
  if (!list.some((it) => typeof it === "string")) return list;
  return list.map((it) => (typeof it === "string" ? { regex: it, type: "extract", enabled: true } : it));
}

export function getSummarySettings() {
  const context = SillyTavern.getContext();
  const { extensionSettings } = context;

  // -------------------------------------------------
  // 第一步：获取全局配置 (Extension Settings)
  // -------------------------------------------------
  if (!extensionSettings[MODULE_NAME]) extensionSettings[MODULE_NAME] = {};

  // 初始化全局配置
  if (!extensionSettings[MODULE_NAME].summary) {
    extensionSettings[MODULE_NAME].summary = structuredClone(
      DEFAULT_GLOBAL_SETTINGS,
    );
  }
  const globalSettings = extensionSettings[MODULE_NAME].summary;

  // 补全全局配置中缺失的键 (防止旧版配置缺少新字段);数组缺省值给新副本,免得几处共用同一个冻结对象里的数组
  for (const key of Object.keys(DEFAULT_GLOBAL_SETTINGS)) {
    if (!Object.hasOwn(globalSettings, key)) {
      const d = DEFAULT_GLOBAL_SETTINGS[key];
      globalSettings[key] = Array.isArray(d) || (d && typeof d === "object") ? structuredClone(d) : d;
    }
  }
  // 清洗规则里的旧字符串写法就地转成对象
  globalSettings.regex_strings = normalizeRuleList(globalSettings.regex_strings);
  globalSettings.output_regex = normalizeRuleList(globalSettings.output_regex);

  // --- 保留原来的兼容性检查逻辑 (检查 summary_messages) ---
  if (Array.isArray(globalSettings.summary_messages)) {
    const hasChar = globalSettings.summary_messages.some(
      (m) => m?.type === "char_info",
    );
    const hasUser = globalSettings.summary_messages.some(
      (m) => m?.type === "user_info",
    );

    if (!hasUser) {
      globalSettings.summary_messages.unshift({
        type: "user_info",
        role: "system",
        enabled: true,
      });
    }
    if (!hasChar) {
      globalSettings.summary_messages.unshift({
        type: "char_info",
        role: "system",
        enabled: true,
      });
    }

    const hasPrev = globalSettings.summary_messages.some(
      (m) => m?.type === "prev_summaries",
    );
    if (!hasPrev) {
      // 插入到 index 2 (即在 User Info 之后)
      globalSettings.summary_messages.splice(2, 0, {
        type: "prev_summaries",
        role: "system",
        count: 0,
      });
    }
  }

  // -------------------------------------------------
  // 第二步：本聊天的设置(只认 exclude_user)
  // 旧版按聊天存过 auto_run,会盖过全局「后台自动总结」(毛病 66):新版不再读它,打开聊天时由
  // cleanupLegacyChatAutoRun 清掉。grudge_config 里别的键也一概不读。
  // -------------------------------------------------
  const localSettings = { ...DEFAULT_LOCAL_SETTINGS };
  if (context.chatId && context.chatMetadata) {
    const metaConfig = context.chatMetadata["grudge_config"];
    if (metaConfig && typeof metaConfig === "object" && Object.hasOwn(metaConfig, "exclude_user")) {
      localSettings.exclude_user = metaConfig.exclude_user === true;
    }
  }

  // -------------------------------------------------
  // 第三步：合并返回(对外看是一个完整的设置对象;数组与全局设置共用引用,改它等于改全局)
  // -------------------------------------------------
  return { ...globalSettings, ...localSettings };
}

// 保存:只改 patch 里给出的键(2026-11-28 改,毛病 1、27):
//  · 全局键并进现有的 extension_settings.grudge_memory_system.summary(不再整份替换——以前会把没界面的
//    group_size 重置、把不认识的键丢掉;各卡片用打开页面时的旧副本整份写回,还会把别处刚存的值改回去)
//  · exclude_user 并进当前聊天的 chatMetadata.grudge_config(别的键原样留着),没打开聊天时不存
// 返回 {ok, savedGlobal, savedLocal, reason?}
export async function saveSummarySettings(patch = {}) {
  const context = SillyTavern.getContext();
  const { extensionSettings } = context;
  if (!extensionSettings[MODULE_NAME]) extensionSettings[MODULE_NAME] = {};
  const root = extensionSettings[MODULE_NAME];
  if (!root.summary || typeof root.summary !== "object") getSummarySettings(); // 先补出完整的全局设置

  const globalKeys = GLOBAL_KEYS.filter((k) => Object.hasOwn(patch, k));
  for (const k of globalKeys) root.summary[k] = patch[k];
  if (globalKeys.length && typeof context.saveSettingsDebounced === "function") context.saveSettingsDebounced();

  const localKeys = LOCAL_KEYS.filter((k) => Object.hasOwn(patch, k));
  if (!localKeys.length) return { ok: true, savedGlobal: globalKeys, savedLocal: [] };
  if (!context.chatId || !context.chatMetadata) {
    console.warn("[记恶] 没有打开聊天,本聊天的总结设置没存:", localKeys.join(","));
    return { ok: globalKeys.length > 0, savedGlobal: globalKeys, savedLocal: [], reason: "no_chat" };
  }
  const cur = context.chatMetadata["grudge_config"];
  const meta = cur && typeof cur === "object" ? cur : {};
  for (const k of localKeys) meta[k] = patch[k];
  context.chatMetadata["grudge_config"] = meta;
  if (typeof context.saveMetadata === "function") await context.saveMetadata();
  return { ok: true, savedGlobal: globalKeys, savedLocal: localKeys };
}

// 旧聊天元数据里残留的单聊天「后台自动总结」开关:新版不读,打开聊天时删掉这一个键(别的键不动)。删了返回 true
export async function cleanupLegacyChatAutoRun() {
  try {
    const context = SillyTavern.getContext();
    const meta = context?.chatMetadata?.["grudge_config"];
    if (!context?.chatId || !meta || typeof meta !== "object" || !Object.hasOwn(meta, "auto_run")) return false;
    delete meta.auto_run;
    if (typeof context.saveMetadata === "function") await context.saveMetadata();
    console.log("[记恶] 清掉了旧版留在本聊天里的「后台自动总结」开关(现在只看全局开关)");
    return true;
  } catch (e) {
    console.warn("[记恶] 清理旧版单聊天自动总结开关失败:", e);
    return false;
  }
}

// 全局总结设置里没有代码读的旧键(wrapper_template)删掉。删了返回 true(调用方负责存盘)
export function cleanupLegacyGlobalSummaryKeys() {
  try {
    const s = SillyTavern.getContext().extensionSettings?.[MODULE_NAME]?.summary;
    if (s && typeof s === "object" && Object.hasOwn(s, "wrapper_template")) {
      delete s.wrapper_template;
      return true;
    }
  } catch (e) {
    /* 读不到就算了 */
  }
  return false;
}

/**
 * 核心逻辑修正：
 * 1. 若开启 exclude_user，则完全忽略 User 消息。
 * 2. 若开启 regex_skip_user，User 消息将保留“原始内容” (不经过正则清洗)。
 * 3. 否则，User 消息也会执行正则提取。
 * 4. 第 0 层 (开场白) 强制保留原文。
 */
export function processMessagesWithRegex(messages, settings) {
  // 🟢 1. 获取新设置 regex_skip_user
  const { exclude_user, regex_strings, skip_layer_zero, regex_skip_user } =
    settings;

  let resultArray = [];
  // processMacros 内部会处理名字，这里仅用于日志
  // const { charName, userName } = getContextData();

  console.groupCollapsed("记恶预处理日志");

  messages.forEach((msg, idx) => {
    const isUser = msg.is_user === true || msg.role === "user";
    const role = isUser ? "user" : "assistant";
    const msgId = msg.message_id !== undefined ? msg.message_id : -1;
    const logPrefix = `[#${msgId}] ${msg.name} (${role}):`;

    // 1. 彻底排除 User (最高优先级)
    if (exclude_user && isUser) {
      console.log(`${logPrefix} -> 排除 (User Excluded)`);
      return;
    }

    const rawContent = msg.message || "";
    // 先处理宏 ({{char}} -> 名字)
    let contentWithNames = processMacros(rawContent);

    let finalContent = contentWithNames;
    let isSkippedRegex = false; // 标记是否跳过了正则

    // 2. 特殊处理：第 0 层 (开场白) 豁免正则
    if (msgId === 0 && skip_layer_zero) {
      console.log(`${logPrefix} -> 保留原文 (Layer 0 Protected)`);
      isSkippedRegex = true; // Layer 0 也可以视作 RAW
    }
    // 🟢 3. User 消息处理逻辑 (受开关控制)
    else if (isUser) {
      if (regex_skip_user) {
        // 开关开启：跳过正则
        console.log(`${logPrefix} -> 保留原文 (User Raw - Skipped by Setting)`);
        isSkippedRegex = true;
      } else {
        // 开关关闭：执行正则
        finalContent = applyRegexRules(contentWithNames, regex_strings);
        if (finalContent !== contentWithNames) {
          console.log(`${logPrefix} -> 正则清洗完成 (User)`);
        }
      }
    }
    // 4. Assistant 消息 (始终执行正则)
    else {
      finalContent = applyRegexRules(contentWithNames, regex_strings);
      if (finalContent !== contentWithNames) {
        console.log(`${logPrefix} -> 正则清洗完成`);
      }
    }

    // 5. 存入结果 (去除空内容)
    if (finalContent && finalContent.trim()) {
      resultArray.push({
        role: role,
        content: finalContent.trim(),
        // 预览用:这一楼没过清洗规则(显示「没清洗」)、楼号
        skippedRegex: isSkippedRegex,
        id: msgId,
      });
    }
  });

  console.groupEnd();
  return resultArray;
}

// 检索文风规则:总结的每一段同时是日后检索的对象,代码层固定加在待总结内容之前(T5,2026-06)
const RETRIEVAL_STYLE_RULES =
  "<retrieval_style>\n总结分段同时是日后向量检索的索引对象,玩家将来即使只用一句口语隐约提起,也应能命中对应分段。为此:\n- 原文出现过的称呼、昵称、代称、暗号、物件名、地点名、身体特征、衣着、约定内容,一律保留原词,禁止替换为概括性同义词或统称。\n- 每个分段必须包含:具体人物、具体地点或场景、具体动作或言语、具体结果。\n- 禁止以抽象的关系结论或氛围判断替代具体发生的事实;禁止用概括性动词替代实际行为。\n- 事件之间存在因果或先后依赖时,须写明推动关系,禁止把有因果的事件并列罗列成互不相干的条目。\n- 涉及关系、身份、认知或处境的转变时,须同时写明转变前与转变后的具体状态,禁止只记结果。\n- 本区间内发出但尚未兑现的承诺、约定、威胁、悬而未决的冲突,须显式记入所属分段,禁止因未有结果而省略。\n</retrieval_style>";

// 按总结提示词条目拼出发给总结模型的各段(还没合并)。预览和真正发送共用这一个函数(毛病 73:以前预览
// 自己拼一份,缺代码自动加的三段)。每段 {kind, label, role, content, auto?, empty?}:
//  kind = char_info | user_info | prev | anchor | briefs | style | context | normal;auto=true 是代码自动加的
//  opts.rebind:读前文总结时,本聊天没绑世界书而有同名世界书,要不要顺手绑上(预览传 false,不改任何东西)
export async function buildSummaryPromptSegments(
  settings,
  contextMsgArray,
  currentTaskIndex = null,
  anchorMsgId = null,
  rangeStartId = null,
  opts = {},
) {
  const { charDesc, userName, userPersona } = getContextData();
  const lastIdx = getLastSummarizedIndex();
  const effectiveIndex = currentTaskIndex !== null ? currentTaskIndex : lastIdx + 1;
  const segments = [];
  const items = Array.isArray(settings?.summary_messages) ? settings.summary_messages : [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    // 角色卡信息 / 你的人设:关掉的跳过
    if ((item.type === "char_info" || item.type === "user_info") && item.enabled === false) continue;

    if (item.type === "char_info") {
      segments.push({ kind: "char_info", label: "角色卡信息", role: item.role || "system", content: `${processMacros(charDesc)}` });
      continue;
    }
    if (item.type === "user_info") {
      segments.push({ kind: "user_info", label: "你的人设", role: item.role || "system", content: `${processMacros(userPersona)}` });
      continue;
    }
    // 前文总结:按段数取本批之前最近的几段;一段都没有时不发
    if (item.type === "prev_summaries") {
      const count = parseInt(item.count) || 0;
      if (count > 0) {
        const prevText = await getPreviousSummaries(effectiveIndex, count, { rebind: opts.rebind !== false });
        if (prevText) segments.push({ kind: "prev", label: `前文总结(最近 ${count} 段)`, role: item.role || "system", content: prevText });
      }
      continue;
    }

    const text = String(item.content ?? "");
    // 待总结内容 {{context}}:前面自动加状态快照、每轮概览、检索文风要求三段
    if (text.includes("{{context}}")) {
      if (anchorMsgId !== null) {
        const anchor = buildStatusAnchor(anchorMsgId);
        if (anchor) segments.push({ kind: "anchor", label: "状态快照(自动加)", role: "system", content: anchor, auto: true });
        if (rangeStartId !== null) {
          const briefs = buildRoundBriefs(Number(rangeStartId), Number(anchorMsgId));
          if (briefs) segments.push({ kind: "briefs", label: "每轮概览(自动加)", role: "system", content: briefs, auto: true });
        }
      }
      segments.push({ kind: "style", label: "检索文风要求(自动加)", role: "system", content: RETRIEVAL_STYLE_RULES, auto: true });
      if (contextMsgArray && contextMsgArray.length > 0) {
        const mergedContextStr = contextMsgArray
          .map((msg) => `${msg.role === "user" ? `${userName}: ` : "assistant: "}${msg.content}`)
          .join("\n");
        // 楼层文本固定按 user 身份发送
        segments.push({ kind: "context", label: "要总结的剧情", role: "user", content: mergedContextStr });
      } else {
        segments.push({ kind: "context", label: "要总结的剧情", role: "user", content: "", empty: true });
      }
      continue;
    }

    // 普通条目:替换 {{user}} {{char}} 等宏
    segments.push({ kind: "normal", label: item.title || "未命名条目", role: item.role || "system", content: processMacros(text) });
  }
  return segments;
}

// 相邻、同一身份的几段合并成一条消息(实际发送的形状);空的"要总结的剧情"不发
export function mergeSummarySegments(segments) {
  const finalMessages = [];
  for (const seg of segments || []) {
    if (seg.empty) continue;
    const prev = finalMessages[finalMessages.length - 1];
    if (prev && prev.role === seg.role) prev.content += "\n\n" + seg.content;
    else finalMessages.push({ role: seg.role, content: seg.content });
  }
  return finalMessages;
}

export async function requestSummaryFromAPI(
  settings,
  contextMsgArray,
  currentTaskIndex = null,
  anchorMsgId = null,
  rangeStartId = null,
) {
  const segments = await buildSummaryPromptSegments(settings, contextMsgArray, currentTaskIndex, anchorMsgId, rangeStartId);
  const finalMessages = mergeSummarySegments(segments);
  if (finalMessages.length === 0) return null;
  console.log("[记恶] 发给总结模型的消息:", finalMessages);
  return await generateText(finalMessages, "llm");
}

function getMetaKeyId() {
  return "grudge_last_summarized_id";
}

function getMetaKeyIndex() {
  return "grudge_last_summarized_index";
}

export function getLastSummarizedId() {
  const context = SillyTavern.getContext();
  if (!context || !context.chatMetadata) return -1;
  return context.chatMetadata[getMetaKeyId()] ?? -1;
}

export function getLastSummarizedIndex() {
  const context = SillyTavern.getContext();
  if (!context || !context.chatMetadata) return 0;
  return context.chatMetadata[getMetaKeyIndex()] ?? 0;
}

// summary_logic.js

export async function saveSummaryProgress(id, index) {
  const context = SillyTavern.getContext();
  if (context && context.chatMetadata) {
    context.chatMetadata[getMetaKeyId()] = id;
    context.chatMetadata[getMetaKeyIndex()] = index;
    if (typeof context.saveMetadata === "function") await context.saveMetadata();
    console.log(`[记恶] 总结进度:已总结到第 ${id} 楼,第 ${index} 批`);
    if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("grudge_progress_updated"));
    }
  }
}

// =============================================================================
// 🆕 删楼自动回滚(2026-06,借鉴小白X水位线快照机制,适配 记恶 切片制)
// =============================================================================
// 用户删掉已总结楼层后,世界书切片/向量/进度指针仍指向已不存在的剧情("幽灵记忆"),
// 且对应楼层还被隐藏着。这里按切片的 range_end 水位回滚:
//   1. 删除 range_end > 当前最大楼层 的所有批次(世界书文本块 + history + 后端向量)
//   2. 进度指针回退到剩余切片的最大 range_end / batch_id
//   3. 解除新水位之后楼层的隐藏
// 容差:删除量 < 2 楼不触发(防 swipe 删尾楼误伤);异常只 warn 不阻塞调用方。
let _rollbackRunning = false;

export async function rollbackSummariesIfNeeded(opts = {}) {
  // 🆕 分支收养改造(2026-07):返回 {ran, reason} 供调用方判断是否真正执行
  // (旧调用方忽略返回值,行为不变);tolerance 可调 —— 删楼路径保持默认 2
  // (防 swipe 误伤),分支收养路径传 0(分支场景任何超界切片都必错)。
  const tolerance = Number.isFinite(opts.tolerance) ? opts.tolerance : 2;
  if (_rollbackRunning) return { ran: false, reason: "busy" };
  // audit 修(#10):总结进行中绝不回滚——两者写同一份切片+进度指针,后写覆盖前写会
  // 造成水位错乱/幽灵记忆。跳过即可,下次删楼/总结收尾会重新收敛。
  if (getIsSummarizing()) return { ran: false, reason: "busy" };
  _rollbackRunning = true;
  let needPortraitRebuild = false; // 二次审查修(M6):画像重建延迟到临界区之外
  try {
    const context = SillyTavern.getContext();
    // 🆕 内部 chatId 守卫(审查修):本函数多处 await 期间用户可能切聊天。
    // 元数据/隐藏/向量删除绝不跨聊天执行;世界书操作用入口捕获的 wbName,跨切安全。
    const entryChatId = context.chatId;
    const stillHere = () => SillyTavern.getContext().chatId === entryChatId;
    const chat = context.chat || [];
    if (!chat.length) return { ran: false, reason: "no_chat" };

    const lastMsg = chat[chat.length - 1];
    const newLastId =
      lastMsg.message_id !== undefined ? lastMsg.message_id : chat.length - 1;

    const lastSummarizedId = getLastSummarizedId();
    // 容差:已总结水位超出现存楼层 ≥ tolerance 才触发
    if (lastSummarizedId === -1 || lastSummarizedId - newLastId < tolerance)
      return { ran: false, reason: "not_needed" };

    console.log(
      `[记恶 Rollback] 🔄 检测到已总结楼层被删除(水位 ${lastSummarizedId} > 现存 ${newLastId}),开始切片级回滚...`,
    );

    const wbName = window.TavernHelper.getChatWorldbookName("current");
    if (!wbName) return { ran: false, reason: "no_book" };

    const entries = await window.TavernHelper.getWorldbook(wbName);
    const staleBatches = new Set(); // 需删除的 batch_id
    let newWatermarkId = -1; // 剩余切片的最大 range_end
    let newWatermarkBatch = 0; // 对应 batch_id

    for (const entry of entries || []) {
      if (!entry.extra || entry.extra.createdBy !== "grudge_summary") continue;
      for (const h of entry.extra.history || []) {
        const end = Number(h.range_end);
        if (!isNaN(end) && end > newLastId) {
          staleBatches.add(h.batch_id);
        } else if (!isNaN(end)) {
          if (end > newWatermarkId) newWatermarkId = end;
          if (Number(h.batch_id) > newWatermarkBatch)
            newWatermarkBatch = Number(h.batch_id);
        }
      }
    }

    // 🆕 卷摘要级联(V3):卷摘要 covers.range_end 与切片同水位。超水位的卷
    // (源切片已被删)整条删除;其卷号回退 grudge_last_sealed_volume,使
    // 下次 consolidation 用剩余切片重新封存;并标画像 dirty(画像吃卷摘要集,
    // 卷变了画像必须重建)。
    const staleVolumeNames = [];
    let survivingSealedVol = 0;
    for (const entry of entries || []) {
      if (!entry.extra || entry.extra.createdBy !== "grudge_volume") continue;
      const re = Number(entry.extra.covers?.range_end);
      const vn = Number(entry.extra.volume_num);
      if (!isNaN(re) && re > newLastId) {
        staleVolumeNames.push(entry.name);
      } else if (!isNaN(vn) && vn > survivingSealedVol) {
        survivingSealedVol = vn;
      }
    }
    const volumesAffected = staleVolumeNames.length > 0;

    if (staleBatches.size === 0 && !volumesAffected) {
      // 世界书无超水位切片/卷(可能进度指针孤立超前):仅校正指针
      if (!stillHere()) return { ran: false, reason: "chat_switched" };
      await saveSummaryProgress(
        newWatermarkId,
        newWatermarkBatch,
      );
      // 二次审查修(M5):这条分支同样是"水位下移",隐藏状态必须跟着对齐,
      // 否则(新边界,旧边界]的楼层保持隐藏又被判可见区 → 三层失忆原样存在
      if (stillHere()) await alignHiddenToWatermark(newWatermarkId, newLastId);
      console.log(
        `[记恶 Rollback] 无超水位切片,进度指针校正为 ID=${newWatermarkId}, Batch=${newWatermarkBatch}`,
      );
      // 🕸️ 图谱审查修:水位下移后注入摘要必须重算,否则幽灵事实继续注入
      if (stillHere())
        refreshDigestEntry().catch((ge) =>
          console.warn("[记恶 Rollback] 图谱摘要刷新失败(下批自愈):", ge),
        );
      return { ran: true, trimmed: 0 };
    }

    // 1. 清世界书:删除 stale 批次的文本块 + history 条目 + 超水位卷摘要条目
    const staleVolSet = new Set(staleVolumeNames);
    await window.TavernHelper.updateWorldbookWith(wbName, (currentEntries) => {
      // 先删超水位卷摘要整条(源切片已删,卷摘要失效)
      const kept = currentEntries.filter((e) => !staleVolSet.has(e.name));
      for (const e of kept) {
        if (!e.extra || e.extra.createdBy !== "grudge_summary") continue;
        let touched = false;
        for (const bid of staleBatches) {
          const regex = new RegExp(
            `<${bid}_\\d+>[\\s\\S]*?<\\/${bid}_\\d+>`,
            "g",
          );
          if (regex.test(e.content)) {
            e.content = e.content.replace(regex, "").trim();
            touched = true;
          }
        }
        if (Array.isArray(e.extra.history)) {
          const before = e.extra.history.length;
          e.extra.history = e.extra.history.filter(
            (h) => !staleBatches.has(h.batch_id),
          );
          if (e.extra.history.length !== before) touched = true;
        }
        if (touched && !e.content.trim() && e.extra.history.length === 0) {
          e.enabled = false; // 整章被清空则禁用条目
        }
      }
      return kept;
    });

    // 1b. 卷受影响 → 回退卷封存指针 + 删卷向量 + 画像立即处理(audit 修 #2:
    // 不再只标脏等下一批 —— 全卷删光时旧逻辑的画像永不重建,幽灵画像每轮常驻注入)
    if (volumesAffected) {
      try {
        const ctxVol = SillyTavern.getContext();
        if (stillHere() && ctxVol.chatMetadata) {
          const cur = parseInt(ctxVol.chatMetadata.grudge_last_sealed_volume);
          if (isNaN(cur) || cur > survivingSealedVol) {
            ctxVol.chatMetadata.grudge_last_sealed_volume = survivingSealedVol;
          }
          if (typeof ctxVol.saveMetadata === "function")
            await ctxVol.saveMetadata();
        }
        // 删除被回滚卷的向量(卷封存时以 vol_N 入库,#12);切聊后不解析
        // 集合名(会解析到别的聊天的库),跳过删除
        const volCollectionId = stillHere() ? getSmartCollectionId() : null;
        if (volCollectionId) {
          for (const volName of staleVolumeNames) {
            const m = String(volName).match(/(\d+)\s*$/);
            if (!m) continue;
            try {
              await deleteMemory(volCollectionId, `vol_${m[1]}`);
            } catch (de) {
              console.warn(`[记恶 Rollback] 卷向量 vol_${m[1]} 清理失败:`, de);
            }
          }
        }
        // 二次审查修(M6):画像处理含 10-60s 的 LLM 调用,不能横在回滚临界区
        // 中间(拉宽竞态窗口三个数量级)——先标脏,重建挪到回滚全部完成后异步跑
        await markPortraitDirty(true);
        needPortraitRebuild = true;
        console.log(
          `[记恶 Rollback] 卷级联:删除 ${staleVolumeNames.length} 卷,封存指针回退至 #${survivingSealedVol},画像待回滚完成后处理`,
        );
      } catch (ve) {
        console.warn("[记恶 Rollback] 卷级联处理失败:", ve);
        try {
          await markPortraitDirty(true);
        } catch {}
      }
    }

    // 2. 清后端向量(逐批,失败不阻塞);切聊后不解析集合名,跳过
    const collectionId = stillHere() ? getSmartCollectionId() : null;
    if (collectionId) {
      for (const bid of staleBatches) {
        try {
          await deleteBatchMemory(collectionId, bid);
        } catch (e) {
          console.warn(`[记恶 Rollback] 批次 ${bid} 向量清理失败:`, e);
        }
      }
    }

    // 3/4. 指针与隐藏是"当前聊天"的元数据操作,切聊后绝不执行
    // (世界书已按捕获的 wbName 裁剪完,收养路径会重入收敛,删楼路径下次事件收敛)
    if (!stillHere()) {
      console.warn(
        "[记恶 Rollback] 聊天已切换,指针/隐藏对齐跳过(不跨聊天写)",
      );
      return { ran: false, reason: "chat_switched" };
    }
    await saveSummaryProgress(newWatermarkId, newWatermarkBatch);

    // 4. 解除隐藏,对齐新水位(audit 修 #9 边界黑洞)
    // 旧逻辑只解 newWatermarkId+1 之后,但正确的隐藏不变式是
    // 「隐藏区 ≡ 0..吸附边界(新水位−hide_skip_count)」——回退后
    // (新边界, 旧边界] 区间的楼层必须解隐藏,否则这些楼原文不在 prompt、
    // 切片又被判可见区双排除,最多 hide_skip_count 楼三层同时失忆。
    if (stillHere()) await alignHiddenToWatermark(newWatermarkId, newLastId);

    // 5. 画像处理(M6:回滚关键写全部落盘后,异步跑,不占回滚锁)
    if (needPortraitRebuild) {
      handleVolumeRollback().catch((pe) =>
        console.warn("[记恶 Rollback] 画像异步处理失败(脏标记仍在,下批重试):", pe),
      );
    }

    console.log(
      `[记恶 Rollback] ✅ 回滚完成:删除批次 [${[...staleBatches].join(", ")}],进度回退至 ID=${newWatermarkId}, Batch=${newWatermarkBatch}`,
    );
    if (window.toastr) {
      window.toastr.info(
        `删掉的楼里有总结过的:撤掉了 ${staleBatches.size} 批总结,进度退到第 ${newWatermarkBatch} 批(第 ${newWatermarkId} 楼)`,
        "记恶",
      );
    }
    // 🕸️ 图谱审查修:回滚后注入摘要按新水位重算(幽灵事实不再注入)
    if (stillHere())
      refreshDigestEntry().catch((ge) =>
        console.warn("[记恶 Rollback] 图谱摘要刷新失败(下批自愈):", ge),
      );
    return { ran: true, trimmed: staleBatches.size };
  } catch (e) {
    console.warn("[记恶 Rollback] 回滚检查失败(不影响主流程):", e);
    return { ran: false, reason: "error" };
  } finally {
    _rollbackRunning = false;
  }
}

// 🆕 audit 修(#9):把隐藏状态对齐到给定水位 —— 解除「吸附边界之后」所有楼层
// 的隐藏。供删楼回滚与指纹重映射两条路径共用;newLastId 缺省时现读聊天末楼。
// 只解不隐(隐藏由 handlePostSummary 正向推进时做),失败只 warn。
export async function alignHiddenToWatermark(watermarkId, newLastId = null) {
  try {
    if (!window.TavernHelper) return;
    if (newLastId == null) {
      const context = SillyTavern.getContext();
      const chat = context.chat || [];
      if (!chat.length) return;
      const lastMsg = chat[chat.length - 1];
      newLastId =
        lastMsg.message_id !== undefined ? lastMsg.message_id : chat.length - 1;
    }
    const keepCount = getSummarySettings()?.hide_skip_count ?? 5;
    const boundary = await getSnappedHideBoundary(
      Math.max(-1, (watermarkId ?? -1) - keepCount),
    );
    // 二次审查修(M4):null=世界书读取失败 → 什么都不动。绝不把读挂当
    // boundary=-1 处理(那会 unhideStart=0,整个聊天的隐藏全被解开)。
    if (boundary === null) {
      console.warn("[记恶] 隐藏水位对齐:世界书读取失败,本次不动隐藏状态");
      return;
    }
    const unhideStart = Math.max(0, boundary + 1);
    if (unhideStart > newLastId) return;
    const msgsToShow = window.TavernHelper.getChatMessages(
      `${unhideStart}-${newLastId}`,
    );
    const updates = (msgsToShow || [])
      .filter((m) => m && m.is_hidden)
      .map((m) => ({ message_id: m.message_id, is_hidden: false }));
    if (updates.length) {
      console.log(
        `[记恶] 隐藏水位对齐:解除 ${updates.length} 楼隐藏(边界 #${boundary})`,
      );
      await window.TavernHelper.setChatMessages(updates, {
        refresh: "affected",
      });
    }
  } catch (e) {
    console.warn("[记恶] 隐藏水位对齐失败:", e);
  }
}

export async function handlePostSummary(
  startId,
  endId,
  index,
  settings,
  lockedChatId = null,
) {
  const currentContextId = SillyTavern.getContext().chatId;
  if (lockedChatId && currentContextId !== lockedChatId) {
    console.log(
      `[记恶] 窗口已切换 (Target: ${lockedChatId}, Current: ${currentContextId})。跳过 UI 更新。`,
    );
    return;
  }

  // 1. 计算隐藏截止点
  // audit 修(#1 记忆黑洞):隐藏边界向下吸附到批次 range_end,永不切进批内。
  // 否则跨界批"楼层已隐藏 + 切片被 recent/检索双排除",最多 batch_size-1 楼
  // 在所有注入通道同时消失约一个批次周期。
  const keepCount = settings.hide_skip_count;
  const rawHideEnd = endId - keepCount;
  let hideEndId = await getSnappedHideBoundary(rawHideEnd);
  if (hideEndId === null) {
    // 二次审查修(M4):读取失败 → 本轮跳过隐藏(安全方向:多占上下文,不制造黑洞)
    console.warn("[记恶] 隐藏边界吸附读取失败,本轮跳过隐藏");
    hideEndId = -1;
  } else if (rawHideEnd >= 0 && hideEndId < rawHideEnd) {
    console.log(
      `[记恶] 隐藏边界吸附:${rawHideEnd} → ${hideEndId}(对齐批次边界,防记忆黑洞)`,
    );
  }

  // 2. ✅ 核心修复：更安全的增量隐藏逻辑
  // 不再使用索引遍历，而是向 ST 请求该范围内的“有效消息”
  if (hideEndId >= 0) {
    const updates = [];

    try {
      // 请求 0 到 hideEndId 的所有消息
      // ST 会自动处理越界问题：如果 hideEndId 是 1000 但只有 50 条消息，它只返回 50 条
      const msgsToCheck = window.TavernHelper.getChatMessages(`0-${hideEndId}`);

      if (msgsToCheck && Array.isArray(msgsToCheck)) {
        for (const msg of msgsToCheck) {
          // 双重检查：确保对象存在且当前未隐藏
          if (msg && !msg.is_hidden) {
            updates.push({
              message_id: msg.message_id,
              is_hidden: true,
            });
          }
        }
      }
    } catch (e) {
      console.warn("[记恶] 获取消息范围失败，跳过隐藏步骤:", e);
    }

    // 只有当列表不为空时才提交
    if (updates.length > 0) {
      console.log(`[记恶] 正在执行增量隐藏: ${updates.length} 条消息`);
      await window.TavernHelper.setChatMessages(updates, {
        refresh: "affected",
      });
    } else {
      // console.log("[记恶] 无需更新隐藏状态");
    }
  }

  // 3. 棘轮机制 (保持不变)
  const currentLastId = getLastSummarizedId();
  if (endId > currentLastId) {
    await saveSummaryProgress(endId, index);
  } else {
    console.log(
      `[记恶] Manual fill detected (End ${endId} <= Current ${currentLastId}). Metadata NOT updated.`,
    );
  }
}

/**
 * 获取或初始化叙事时间 (Narrative Time)
 * 优先级: 1. API获取文件真实创建时间 -> 2. Metadata缓存 -> 3. 文件名正则解析 -> 4. 当前时间兜底
 */
export async function getOrInitNarrativeTime() {
  const context = SillyTavern.getContext();
  if (!context) return Date.now();

  const chatId = context.chatId;
  const metadata = context.chatMetadata || {};
  let finalTime = null;

  // 1. 优先通过 API 获取底层的 create_date (真实物理时间)
  if (chatId) {
    try {
      const charId = context.characterId;
      // 确保是单人角色聊天
      if (
        charId !== undefined &&
        context.characters &&
        context.characters[charId]
      ) {
        const currentChar = context.characters[charId];

        const response = await $.post("/api/chats/get", {
          ch_name: currentChar.name,
          avatar_url: currentChar.avatar,
          file_name: chatId,
        });

        // 提取第 0 项的 Header 数据
        if (
          Array.isArray(response) &&
          response.length > 0 &&
          response[0].create_date
        ) {
          const createDateStr = response[0].create_date;

          // 将 "2026-02-03@16h00m48s" 转换为 "2026-02-03T16:00:48"
          const isoString = createDateStr
            .replace("@", "T")
            .replace("h", ":")
            .replace("m", ":")
            .replace("s", "");

          const apiTime = new Date(isoString).getTime();

          if (!isNaN(apiTime) && apiTime > 0) {
            console.log(
              "[记恶] 从底层 API 解析物理文件时间成功:",
              new Date(apiTime).toLocaleString(),
            );

            // ⚡ 核心修复：如果 API 获取的真实时间与 Metadata 记录的不一致，强行同步修正 Metadata
            if (metadata.grudge_narrative_time !== apiTime) {
              if (context.chatMetadata) {
                context.chatMetadata.grudge_narrative_time = apiTime;
                if (context.saveMetadata) await context.saveMetadata();
              }
              console.log(
                "[记恶] 发现时间戳偏移，Metadata 已自动修正为物理文件时间",
              );
            }

            return apiTime; // 直接返回最准确的 API 时间
          }
        }
      }
    } catch (error) {
      console.warn("[记恶] API 获取 create_date 失败，将尝试降级流程:", error);
    }
  }

  // 2. 降级方案 A：检查 Metadata 中是否已存在缓存
  if (
    metadata.grudge_narrative_time !== undefined &&
    metadata.grudge_narrative_time !== null
  ) {
    const savedTime = metadata.grudge_narrative_time;
    let parsedTime = Number(savedTime);

    // 兼容旧数据中可能存在的 ISO 字符串
    if (isNaN(parsedTime) && typeof savedTime === "string") {
      parsedTime = new Date(savedTime).getTime();
    }

    if (!isNaN(parsedTime) && parsedTime > 0) {
      return parsedTime;
    }
  }

  // 3. 降级方案 B：从文件名解析
  if (chatId && finalTime === null) {
    const name = chatId.replace(/\.(json|jsonl)$/i, "");
    // 尝试匹配常见格式: Role - YYYY-MM-DD @HHh MMm SSs MSms
    const match = name.match(
      /@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(\s*(\d{1,3})ms)?/,
    );

    if (match) {
      const dateMatch = name.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      const year = dateMatch ? parseInt(dateMatch[1]) : 1970;
      const month = dateMatch ? parseInt(dateMatch[2]) - 1 : 0;
      const day = dateMatch ? parseInt(dateMatch[3]) : 1;

      const h = parseInt(match[1]) || 0;
      const m = parseInt(match[2]) || 0;
      const s = parseInt(match[3]) || 0;
      const ms = match[5] ? parseInt(match[5]) : 0;

      finalTime = new Date(year, month, day, h, m, s, ms).getTime();

      if (isNaN(finalTime)) {
        finalTime = null; // 交给下一步兜底
      } else {
        console.log(
          "[记恶] (降级)从文件名解析时间成功:",
          new Date(finalTime).toLocaleString(),
        );
      }
    }
  }

  // 4. 终极兜底：当前时间
  if (finalTime === null) {
    console.warn(
      "[记恶] API 和文件名提取均失败，且无 Metadata 缓存，使用当前时间作为锚点",
    );
    finalTime = Date.now();
  }

  // 将降级获取到的时间写入 Metadata 持久化
  if (context.chatMetadata) {
    context.chatMetadata.grudge_narrative_time = finalTime;
    if (context.saveMetadata) await context.saveMetadata();
    console.log("[记恶] 降级 Narrative Time 已固化到 Metadata");
  }

  return finalTime;
}

// 读某一楼是不是你的发言:true / false;读不到返回 null
function readIsUserFloor(id) {
  try {
    const l = window.TavernHelper.getChatMessages(`${id}-${id}`);
    if (!l || !l.length) return null;
    return !!(l[0].is_user || l[0].role === "user");
  } catch (e) {
    return null;
  }
}

function logAutoState(plan, latestId) {
  switch (plan.state) {
    case "not_yet":
      return; // 楼数还不够,安静退出
    case "unreadable":
      console.log(`[记恶] 读不到目标楼层 #${plan.target},这次不总结。`);
      return;
    case "wait_next":
      console.log(`[记恶] 第 ${plan.target} 楼是 AI 回复,等下一楼出现再总结(防止这条还要重新生成)。最新 #${latestId}`);
      return;
    case "invalid":
      console.log(`[记恶] 这次算出的范围无效(${plan.start}-${plan.end}),等更多楼再说。`);
      return;
    default:
      return;
  }
}

// 诊断日志:总结模型请求失败 / 回复读不出来。range = {batch, range_start, range_end, mode};不带 key
function reportSummaryIncident(module, err, raw, range) {
  const msg = String(err?.message ?? err ?? "").split("\n")[0].slice(0, 300);
  const where = range ? `第 ${range.range_start}–${range.range_end} 楼(第 ${range.batch} 批,${range.mode === "manual" ? "手动" : "自动"})` : "";
  reportIncident(module, where ? `${where}:${msg}` : msg, String(raw ?? "").slice(0, 4000), {
    channel: "llm",
    msg_id: range?.range_end ?? null,
    batch: range?.batch ?? null,
    range_start: range?.range_start ?? null,
    range_end: range?.range_end ?? null,
    mode: range?.mode ?? null,
  });
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// 回复读不出来时的提示框(原来是浏览器 alert「记恶错误」):写明原因、这批没写入、附回复片段
function showParseFailure(err, range) {
  const text = String(err?.message ?? err ?? "");
  const cut = text.indexOf("API返回片段");
  const reason = (cut >= 0 ? text.slice(0, cut) : text).replace(/[。\s]+$/, "");
  const snippet = cut >= 0 ? text.slice(cut + "API返回片段".length).replace(/^[::\s]+/, "") : "";
  const where = range ? `第 ${range.batch} 批(第 ${range.range_start}–${range.range_end} 楼)` : "这一批";
  gmAlert({
    title: "总结失败:模型的回复看不懂",
    html:
      `<div class="gm-dlg-lead">${escHtml(where)}没有写进世界书,进度也没往后记;下次总结会重试这一段。</div>` +
      `<div style="margin:6px 0">原因:${escHtml(reason)}</div>` +
      (snippet ? `<div class="gm-dlg-lead">模型回复的开头和末尾:</div><div class="gm-pre">${escHtml(snippet)}</div>` : ""),
  });
}

/**
 * 执行总结核心任务
 * @param {object} opts
 *  force       手动总结 / 重新生成(不看后台自动总结开关)
 *  customRange {start, end} 手动指定楼层范围
 *  manualIndex 手动指定批号;null = 接着上一批(跳过世界书里已有的批号)
 *  confirmed   界面已经把后果(含"第 N 批已存在会被覆盖")确认过了,这里不再问
 * @returns {Promise<{ran:boolean, batches?:number, reason?:string}>}
 */
export async function runSummarizationTask({
  force = false,
  customRange = null,
  manualIndex = null,
  confirmed = false,
} = {}) {
  const settings = getSummarySettings();

  // 🔴 总开关
  if (!isMasterEnabled()) {
    console.log("[记恶] 总开关关闭,总结任务跳过");
    return { ran: false, reason: "master_off" };
  }

  // 🛑 1. 门卫检查
  if (isSummarizing) {
    console.log("[记恶] 已经在总结了,这次跳过。");
    return { ran: false, reason: "busy" };
  }
  // 二次审查修(m6):#10 的互斥补成双向 —— 删楼回滚/重映射进行中不开新总结,
  // 否则总结按回滚尚未下调的旧水位取 startId(重复总结)或与其写入交叉。
  // 跳过即可:回滚收尾后的下一次触发会自然补跑。
  if (_rollbackRunning) {
    console.log("[记恶] 删楼回滚进行中,本次总结让位。");
    return { ran: false, reason: "rollback" };
  }

  // 🛑 2. 配置检查
  if (!force && !settings.auto_run) return { ran: false, reason: "auto_off" };

  // 🔒 3. 锁定 Chat ID (关键：防止切窗后 ID 变化)
  const currentChatId = SillyTavern.getContext().chatId;
  if (!currentChatId) return { ran: false, reason: "no_chat" };

  // 🔒 4. 上锁
  isSummarizing = true;
  let batches = 0;
  let curRange = null;

  try {
    // =======================================================
    // 阶段 A:世界书里的进度比本聊天记的更靠后(切走又切回来等情况)→ 进度对齐到世界书,补发隐藏
    // =======================================================
    if (!customRange) {
      const currentMetaId = getLastSummarizedId();
      const wbInfo = await getLatestSummaryInfo(currentChatId);
      if (wbInfo && wbInfo.maxEndId > currentMetaId) {
        console.log(
          `[记恶] 🔄 同步检测: 世界书进度 (#${wbInfo.maxBatchId}, End:${wbInfo.maxEndId}) 领先于 Metadata (${currentMetaId})。正在补齐...`,
        );
        await saveSummaryProgress(wbInfo.maxEndId, wbInfo.maxBatchId);
        // 这里不传 currentChatId:现在肯定在当前窗口,必须执行隐藏
        await handlePostSummary(0, wbInfo.maxEndId, wbInfo.maxBatchId, settings);
        gmToast("info", `进度已按世界书里的总结对齐到第 ${wbInfo.maxBatchId} 批(第 ${wbInfo.maxEndId} 楼)`);
      }
    }

    // =======================================================
    // 阶段 B:还没有进度记录、但有隐藏楼层(旧数据)→ 按隐藏楼层推一个进度(兜底)
    // =======================================================
    let lastSummarizedId = getLastSummarizedId();
    if (lastSummarizedId === -1 && !customRange) {
      try {
        const hiddenMsgs = window.TavernHelper.getChatMessages(
          "0-{{lastMessageId}}",
          { hide_state: "hidden", include_swipes: false },
        );
        if (hiddenMsgs && hiddenMsgs.length > 0) {
          const maxHiddenId = hiddenMsgs[hiddenMsgs.length - 1].message_id;
          const interval = Math.max(1, settings.trigger_interval);
          const reservedIndex = Math.ceil(maxHiddenId / interval);
          console.log(`[记恶] 旧数据兜底:隐藏楼层到第 ${maxHiddenId} 楼,按它推进度。`);
          await saveSummaryProgress(maxHiddenId, reservedIndex);
          lastSummarizedId = maxHiddenId;
          gmToast("info", `按已隐藏的楼推定进度:已总结到第 ${maxHiddenId} 楼(第 ${reservedIndex} 批)`);
        }
      } catch (e) {
        console.error("[记恶] 旧数据进度兜底检查失败:", e);
      }
    }

    // =======================================================
    // 阶段 C:一批一批往下总结,追到最新
    // =======================================================
    let keepRunning = true;

    while (keepRunning) {
      lastSummarizedId = getLastSummarizedId();

      let startId, targetEndId, finalIndex;

      if (customRange) {
        // --- 手动模式 ---
        startId = customRange.start;
        targetEndId = customRange.end;
        finalIndex =
          manualIndex !== null && manualIndex !== undefined && !isNaN(manualIndex)
            ? manualIndex
            : pickAutoBatchIndex(getLastSummarizedIndex(), await getTakenBatchIds());
        keepRunning = false;
      } else {
        // --- 自动模式:范围规则见 summary_rules.computeAutoRange(预览"看看下一批会发什么"用同一套)---
        let lastMsgArray;
        try {
          lastMsgArray = window.TavernHelper.getChatMessages(-1);
        } catch (e) {}
        if (!lastMsgArray || !lastMsgArray.length) {
          keepRunning = false;
          break;
        }
        const latestId = lastMsgArray[0].message_id;
        const plan = computeAutoRange({
          lastId: lastSummarizedId,
          interval: settings.trigger_interval,
          latestId,
          isUserFloor: readIsUserFloor,
          // 🆕 audit 修(SOTA·场景吸附):末楼吸附到窗口内最近的场景断点(无断点保持原值)
          snap: (end) => snapEndToSceneBreak(end, lastSummarizedId, latestId),
        });
        if (plan.state !== "ok") {
          logAutoState(plan, latestId);
          keepRunning = false;
          break;
        }
        startId = plan.start;
        targetEndId = plan.end;
        // 批号接着上一批,跳过世界书里已经有的(毛病 9:不再悄悄覆盖同号旧批)
        finalIndex = pickAutoBatchIndex(getLastSummarizedIndex(), await getTakenBatchIds());
      }
      curRange = { batch: finalIndex, range_start: startId, range_end: targetEndId, mode: customRange ? "manual" : "auto" };

      // C. 批号冲突:新旧两种编号格式都认(毛病 6);界面已经确认过的不再问
      if (force && customRange && !confirmed) {
        const conflict = await findBatchInfo(finalIndex);
        if (conflict && conflict.exists) {
          const ok = await gmConfirm({
            title: `第 ${finalIndex} 批已经存在,覆盖吗?`,
            items: [
              `第 ${finalIndex} 批现在有 ${conflict.count} 段${conflict.start !== null ? `(第 ${conflict.start}–${conflict.end} 楼)` : ""},存在世界书条目「${conflict.entryName}」里`,
              `继续会用第 ${startId}–${targetEndId} 楼的新总结整批覆盖它,原来的文字和向量一起删掉,不能撤销`,
            ],
            okText: "覆盖",
          });
          if (!ok) return { ran: false, reason: "cancelled" };
        }
      }

      gmToast("info", `正在总结第 ${finalIndex} 批(第 ${startId}–${targetEndId} 楼)…`);

      // D. 获取消息
      const msgs = window.TavernHelper.getChatMessages(`${startId}-${targetEndId}`, { include_swipes: false });
      if (!msgs || !msgs.length) {
        if (customRange) gmToast("warning", `第 ${startId}–${targetEndId} 楼没有内容,没有总结`);
        keepRunning = false;
        break;
      }

      const contextMsgArray = processMessagesWithRegex(msgs, settings);

      // E. 清洗后为空:不调模型,但照样推进度、隐藏旧楼(这段没有可总结的内容)
      if (!contextMsgArray || contextMsgArray.length === 0) {
        console.log(`[记恶] 第 ${startId}-${targetEndId} 楼清洗后为空,不调模型。`);
        if (customRange) {
          gmToast("warning", `第 ${startId}–${targetEndId} 楼按清洗规则清完没有内容,没调用总结模型;进度照样往后记、旧楼照样隐藏`);
        }
        await handlePostSummary(startId, targetEndId, finalIndex, settings, currentChatId);
        continue;
      }

      // F. 请求总结模型(anchorMsgId = 范围末楼,供状态锚点定位;rangeStartId = 范围首楼,供逐轮概览取范围)
      let rawResult;
      try {
        rawResult = await requestSummaryFromAPI(settings, contextMsgArray, finalIndex, targetEndId, startId);
      } catch (e) {
        reportSummaryIncident("summary_request", e, e?.stack || e?.message || e, curRange);
        throw e;
      }
      if (!rawResult) {
        const e = new Error("总结模型没有返回内容");
        reportSummaryIncident("summary_request", e, "", curRange);
        throw e;
      }

      console.log("[记恶] 总结模型原始回复:", rawResult);

      // 解析与校验(summary_parse.js):JSON 形态的回复解析失败一律抛错,不当纯文本存;
      // 每条总结缺 summary 字段整批拒收;词典更新在校验通过之后才写
      let parsedSummary;
      try {
        parsedSummary = parseSummaryResponse(rawResult, { outputRegex: settings.output_regex });
      } catch (e) {
        e.__grudgeStage = "parse";
        reportSummaryIncident("summary_parse", e, rawResult, curRange);
        throw e;
      }
      const summaryBatch = parsedSummary.summaryBatch;
      if (parsedSummary.dictUpdates.length > 0) {
        await autoUpdateDictionary(parsedSummary.dictUpdates);
      }

      // 写进任务开始时锁定的那个聊天的世界书
      await saveSummaryBatchToWorldbook(summaryBatch, finalIndex, startId, targetEndId, settings, currentChatId);

      // 推进度、隐藏旧楼(用户切走了窗口时 handlePostSummary 内部会跳过)
      await handlePostSummary(startId, targetEndId, finalIndex, settings, currentChatId);
      batches++;

      console.log(`[记恶] 第 ${finalIndex} 批完成,看看还有没有要补的…`);
      gmToast("success", `第 ${finalIndex} 批总结已存进世界书`);
      if (typeof document !== "undefined") document.dispatchEvent(new CustomEvent("grudge_summary_written"));

      // 🆕 audit 修(#11 棘轮滞留)/ 二次审查修(m8/m9 改定点重封):手动重生成
      // 【已封卷】批次时,卷与画像仍叙述旧版剧情 —— 检测到重写落在已封卷覆盖区 → 只定点重封该卷。
      // 正常新批次时 lastSealed < volOfBatch 恒成立,零影响。
      try {
        const ctxNow = SillyTavern.getContext();
        const reflExt = ctxNow.extensionSettings?.grudge_memory_system?.reflection || {};
        const volSize = reflExt.volume_size || 4;
        const sealedRaw = parseInt(ctxNow.chatMetadata?.grudge_last_sealed_volume);
        const lastSealedVol = isNaN(sealedRaw) ? 0 : sealedRaw;
        const volOfBatch = Math.ceil(finalIndex / volSize);
        if (lastSealedVol >= volOfBatch) {
          console.log(`[记恶] 第 ${finalIndex} 批落在已封存的第 ${volOfBatch} 卷里,重封这一卷(不动别的卷)`);
          await resealVolume(volOfBatch);
        }
      } catch (re) {
        console.warn("[记恶] 重封检测失败(不影响主流程):", re);
      }

      // 🆕 P2 记忆巩固:批次落盘后串行先封卷(L1)后重建画像(L_top),failsafe 不阻塞不抛错。
      // 传当前最大批次号(手动重生成旧批次时 finalIndex 是旧号,须以真实水位驱动重封循环)。
      await maybeRunMemoryConsolidation(Math.max(finalIndex, getLastSummarizedIndex()));

      // 🕸️ 记忆图谱抽取:同款"落盘后串行副作用",await 在总结锁内,与下一批总结/删楼回滚天然互斥
      await maybeExtractGraph(finalIndex, summaryBatch, currentChatId);

      await new Promise((r) => setTimeout(r, 1000));
    }
    return { ran: true, batches };
  } catch (err) {
    console.error("[记恶 总结] 出错:", err);
    if (err?.__grudgeStage === "parse" || String(err?.message || "").includes("API返回片段")) {
      showParseFailure(err, curRange);
    } else {
      gmToast("error", `总结出错:${err?.message || err}`);
    }
    return { ran: batches > 0, batches, reason: "error", error: String(err?.message || err) };
  } finally {
    setTimeout(() => {
      isSummarizing = false;
      console.log("[记恶] 总结任务结束,锁已释放(延时)。");
    }, 1500);
  }
}

/**
 * 获取当前是否正在执行总结任务 (用于 UI 禁用按钮)
 */
export function getIsSummarizing() {
  return isSummarizing;
}

// 「看看下一批会发什么」用:按和自动总结同一套规则算出下一批的范围与批号,不调模型、不写任何东西
// 返回 computeAutoRange 的结果再加 {index, lastId, lastIdx, latestId, interval, autoRun};没打开聊天时 {state:"no_chat"}
export async function planNextAutoBatch() {
  const settings = getSummarySettings();
  const ctx = SillyTavern.getContext();
  if (!ctx.chatId) return { state: "no_chat" };
  let latestId = -1;
  try {
    const l = window.TavernHelper.getChatMessages(-1);
    if (l && l.length) latestId = l[0].message_id;
  } catch (e) {
    latestId = -1;
  }
  const lastId = getLastSummarizedId();
  const lastIdx = getLastSummarizedIndex();
  const plan = computeAutoRange({
    lastId,
    interval: settings.trigger_interval,
    latestId,
    isUserFloor: readIsUserFloor,
    snap: (end) => snapEndToSceneBreak(end, lastId, latestId),
  });
  let taken = new Set();
  try {
    taken = await getTakenBatchIds();
  } catch (e) {
    /* 读不到世界书就按空的算 */
  }
  return {
    ...plan,
    index: pickAutoBatchIndex(lastIdx, taken),
    lastId,
    lastIdx,
    latestId,
    interval: settings.trigger_interval,
    autoRun: !!settings.auto_run,
  };
}

// 总结管理里删一段(经他批准,毛病 10):
//  · rewind=false:只删这一段(世界书里的文字 + 记忆库里它的向量和关键词索引),进度不动
//  · rewind=true:整批删掉(之后重新总结时整批重写),进度退到 rewindTo {id, idx},解除这些楼的隐藏
//    (rewindTo 由 summary_rules.planSummaryDelete 算;只有这一批是最后一批时才允许退)
// 删的过程中挡住自动总结。返回 {ok, rewound, reason?}
export async function deleteSummaryAndMaybeRewind({ wbName, entryUid, uniqueId, batchId, rewind = false, rewindTo = null } = {}) {
  if (isSummarizing) return { ok: false, reason: "busy" };
  if (_rollbackRunning) return { ok: false, reason: "rollback" };
  const chatId = SillyTavern.getContext().chatId;
  if (!chatId || !wbName) return { ok: false, reason: "no_chat" };
  if (rewind && (!rewindTo || !Number.isInteger(rewindTo.id) || !Number.isInteger(rewindTo.idx))) return { ok: false, reason: "bad_rewind" };
  isSummarizing = true;
  try {
    if (!rewind) {
      await deleteSummaryItem(wbName, entryUid, uniqueId);
      return { ok: true, rewound: false };
    }
    await deleteSummaryBatch(wbName, batchId, chatId);
    // 进度与隐藏是当前聊天的事,删的过程中切了聊天就不动
    if (SillyTavern.getContext().chatId !== chatId) return { ok: true, rewound: false, reason: "chat_switched" };
    await saveSummaryProgress(rewindTo.id, rewindTo.idx);
    await alignHiddenToWatermark(rewindTo.id);
    refreshDigestEntry().catch((ge) => console.warn("[记恶] 退进度后图谱摘要刷新失败(下批自愈):", ge));
    return { ok: true, rewound: true };
  } finally {
    isSummarizing = false;
  }
}
