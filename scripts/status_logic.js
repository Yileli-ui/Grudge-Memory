import { validateStatusData } from "./status_zod.js";
import {
  getContextData,
  processMacros,
  deepMergeUpdates,
  objectToYaml,
  yamlToObject,
  applyRegexRules,
  createRenderContext,
  customMacroReplacers,
  reportIncident,
  reportIncidentMerged,
  toStatusView,
  isSystemStatusPath,
  isGoalStatusPath,
  normalizeFloorBody,
  hashText,
} from "./utils.js";
import {
  META_ROOT,
  MODULE_ROOTS,
  normalizeRootKeys,
  parseAndGuardStatusDelta,
  resolveEnabledModules,
  sanitizeEnabledModules,
  withFloorMeta,
  isSameStatusView,
  sanitizeStatusTemplate,
  stableJson,
} from "./status_roots.js";
import {
  STATUS_PIPELINE,
  buildRetryNotice,
  summarizeZodIssues,
  planZodRollback,
  applyZodRollback,
  captureFloorIdentity,
  verifyFloorIdentity,
  readSwipeGrudgeData,
  ensureSwipeVariables,
  alignSwipeVariables,
  buildStatusMeta,
  mergeStatusMeta,
} from "./status_safety.js";
import { generateText } from "./api.js";
import { classifyApiError, API_ERROR_LABELS } from "./api_errors.js";
import { safeGetChatWorldbookName } from "./worldbook_api.js";
import { defaultZodScript } from "../config/default_zod_schema.js";
import { defaultStatusPrompts } from "../config/default_status_prompts.js";
import { defaultGCPrompts } from "../config/default_gc_prompts.js";
import { defaultBeautifyTemplate } from "../config/default_beautify_template.js";
// v6 兼容补丁与 v7 接线共用的纯模块(静态加载,都没有顶层副作用,D0 一 6);runner 与 commit 只经 loadV7() 动态加载
import {
  resolveMainMacroText,
  stripModuleRoots,
  stripAuxOnlyRoots,
} from "./status_project.js";
import {
  hasBusiness,
  findLineageBase,
  readOwnSnapshot,
  currentSwipeId,
  slotSendDate,
  floorFingerprint,
} from "./v7/lineage.js";
import { renderStamps, materializeStamps } from "./v7/derive.js";
import { DEFAULT_STAMP_REGISTRY, buildEffectiveRegistry } from "./v7/registry.js";
import * as genLifecycle from "./gen_lifecycle.js";
import * as statusCountdown from "./status_countdown.js";
import { createFloorIo } from "./v7/floor_io.js";
import {
  resolvePipeline as resolveCardPipeline,
  isBriefActive as isBriefActiveSetting,
  getPanelSettings,
  getCardModuleConfig,
  getGlobalV7Config,
  carryOwnedKeys,
  setEnabledModulesReader,
} from "./status_v7_settings.js";
export {
  normalizeRootKeys,
  parseAndGuardStatusDelta,
  stripProtectedDeletions,
} from "./status_roots.js";
// 退场角色折叠的实现已移入 status_project.js(纯函数),这里原样转出(D0 三 乙 8)
export { foldRetiredCharacters } from "./status_project.js";

/**
 * @typedef {Object} ExtensionSettings
 * @property {Object} [grudge_status]
 */
const stWindow = window;
const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
const ROOT_KEY = "grudge_memory_system";
const SUB_KEY = "status";
const activeStatusUpdates = new Set();
const STATUS_ERROR_TOAST_DEDUPE_MS = 3000;
let lastStatusErrorToast = { message: "", timestamp: 0 };

function createStatusAbortError() {
  if (typeof DOMException !== "undefined") {
    return new DOMException("请求已取消", "AbortError");
  }

  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

// 总开关在请求进行中被关掉也按取消处理:不再重发、不再写入(落盘会把刚被总开关禁用的
// [grudge_status] 条目重新启用)
export function throwIfStatusSyncAborted(signal) {
  if (signal?.aborted || !isMasterEnabledSafe()) {
    throw createStatusAbortError();
  }
}

function isStatusAbortError(error) {
  return error?.name === "AbortError";
}

function showStatusErrorToast(message) {
  if (!window.toastr) return;

  const now = Date.now();
  if (
    lastStatusErrorToast.message === message &&
    now - lastStatusErrorToast.timestamp < STATUS_ERROR_TOAST_DEDUPE_MS
  ) {
    return;
  }

  lastStatusErrorToast = { message, timestamp: now };
  window.toastr.error(message);
}

export const DEFAULT_STATUS_SETTINGS = {
  status_enabled: false,
  current_status_yaml: "Status: Normal",
  prompt_rules: [
    // --- 新增：角色卡信息与用户设定默认占位 ---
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
    // 1. 状态插入位 (Status Placeholder) - 对应 UI 中的特殊栏
    // 这里 content 必须严格等于 "{{status}}"，status.js 才能渲染成那个带心跳图标的特殊条目
    {
      role: "system",
      title: "实时状态 (Real-time Status)",
      content: "{{status}}",
    },
    // 2. 增量剧情插入位 (Context Placeholder) - 对应 UI 中的蓝色特殊栏
    {
      role: "user",
      title: "增量剧情 (Auto Context)",
      content: "{{chat_context}}",
    },
  ],
  // 旧样式模板:卡上没存过时用默认模板(2026-11-28 起不再往角色卡里写默认模板)
  beautify_settings: {
    enabled: false,
    template: defaultBeautifyTemplate?.template || ``,
  },
  // 🆕 注入改造(2026-06):默认从 @D1(贴聊天历史末尾)改为「角色定义之后」——
  // 走酒馆原生 World Info (after) 锚点,可在提示词管理器里自由排序。状态块成为
  // "设定区"语义而非混进历史记录;模板带使用说明,告知主 API 这是权威快照。
  injection_settings: {
    position: "after_char",
    role: "system",
    depth: 1,
    order: 100,
    template:
      "<current_status>\n[使用说明:以下是由状态追踪系统逐轮维护的当前世界与角色的权威状态快照(YAML)。它代表【此时此刻】的最新事实,时效优先于聊天历史中的任何旧描述;正文叙事必须与之一致,不得复活已被其覆盖的过时状态。其中「角色档案」区是角色的固定设计档案,仅作形象与设定参考;DNA 行是图像系统的内部数据,禁止将其英文内容写入正文。带 [YYYY/MM/DD HH:MM] 尾戳的字段表示该信息更新于那一时刻,距今越久参考价值越低。]\n{{GRUDGE_BASE_STATUS}}\n</current_status>",
  },
  // 用户自定义新增:Zod 强校验默认 ON,脚本对应新 schema(4 顶层 / 6 维观念 / 数值 / 心理弧线)
  // 单卡可在 grudge_zod_config 里 override;不 override 则用这个默认
  zod_settings: {
    mode: "script",
    script_content: defaultZodScript,
  },
};

export function getStatusSettings() {
  // 1. 获取全局基础设置 (Master Switch, Injection 等)
  // 逻辑变更：从 grudge_memory_system.status 读取
  const rootParams = extensionSettings[ROOT_KEY] || {};
  let baseSettings =
    rootParams[SUB_KEY] || structuredClone(DEFAULT_STATUS_SETTINGS);

  let finalSettings = structuredClone(baseSettings);

  // 强制修正：注入配置始终从全局读 (如果全局没配置就用默认)
  // 这里的逻辑保持不变
  if (!finalSettings.injection_settings) {
    finalSettings.injection_settings = structuredClone(
      DEFAULT_STATUS_SETTINGS.injection_settings,
    );
  }

  const context = SillyTavern.getContext();
  const charId = context.characterId;

  // 4. 如果有角色卡，尝试从扩展字段读取配置并覆盖默认值
  if (charId !== undefined && charId !== null) {
    // --- 读取 Zod 配置 ---
    const cardZod = getSettingsFromCharacterCard("grudge_zod_config");
    if (cardZod) {
      finalSettings.zod_settings = cardZod;
    } else {
      // 关键：如果角色卡没存，这就应该重置为默认，而不是沿用全局的脏数据
      finalSettings.zod_settings = structuredClone(
        DEFAULT_STATUS_SETTINGS.zod_settings,
      );
    }

    // --- 读取 Prompt 规则 ---
    // 卡上没存过、或只有占位条目时,用默认状态提示词(套上全局的"新卡默认破限词");不往卡上写
    const cardPrompt = getSettingsFromCharacterCard("grudge_prompt_config");
    if (hasCustomStatusPrompts(cardPrompt)) {
      finalSettings.prompt_rules = cardPrompt;
    } else {
      finalSettings.prompt_rules = defaultStatusPromptRules(
        finalSettings.universal_status_jailbreak,
      );
    }

    const cardGC = getSettingsFromCharacterCard("grudge_gc_settings");
    if (cardGC) {
      finalSettings.gc_settings = cardGC;
    } else {
      // 如果角色卡没存过，给一套默认值
      finalSettings.gc_settings = {
        reuse_regex: true, // 默认开启复用全局正则
        skip_layer_zero: true,
        regex_skip_user: false,
        exclude_user: false,
        regex_list: [],
      };
    }

    // --- 读取 美化配置 ---
    const cardBeautify = getSettingsFromCharacterCard(
      "grudge_beautify_template",
    );
    if (cardBeautify) {
      finalSettings.beautify_settings = structuredClone(
        DEFAULT_STATUS_SETTINGS.beautify_settings,
      );
      Object.assign(finalSettings.beautify_settings, cardBeautify);
    } else {
      finalSettings.beautify_settings = structuredClone(
        DEFAULT_STATUS_SETTINGS.beautify_settings,
      );
    }

    // --- 读取 开场白预设 (Greeting Presets) ---
    const cardGreetings = getSettingsFromCharacterCard(
      "grudge_greeting_presets",
    );
    if (cardGreetings) {
      finalSettings.greeting_presets = cardGreetings;
    } else {
      finalSettings.greeting_presets = {};
    }
  } else {
    // 1. 强制重置 Zod 为代码默认值
    finalSettings.zod_settings = structuredClone(
      DEFAULT_STATUS_SETTINGS.zod_settings,
    );

    // 2. 强制重置 Prompt 规则为代码默认值
    finalSettings.prompt_rules = structuredClone(
      DEFAULT_STATUS_SETTINGS.prompt_rules,
    );

    finalSettings.gc_settings = {
      reuse_regex: true,
      skip_layer_zero: true,
      regex_skip_user: false,
      exclude_user: false,
      regex_list: [],
    };

    // 3. 强制重置 美化配置 为代码默认值
    // 这一步会把你代码里写的空字符串 (或你删改后的默认值) 覆盖掉全局里的那一大串脏数据
    finalSettings.beautify_settings = structuredClone(
      DEFAULT_STATUS_SETTINGS.beautify_settings,
    );

    // 4. 强制重置 开场白预设
    finalSettings.greeting_presets = {};
  }

  return finalSettings;
}

// ==========================================
// 状态清洗 (GC) 专属配置读取
// ==========================================
export const DEFAULT_GC_SETTINGS = {
  reuse_regex: true,
  skip_layer_zero: true,
  regex_skip_user: false,
  exclude_user: false,
  regex_list: [],
};

export const DEFAULT_GC_PROMPTS = [
  { type: "char_info", enabled: true, content: "系统自动提取角色卡信息..." },
  { type: "user_info", enabled: true, content: "系统自动提取用户设定..." },
  {
    type: "status_placeholder",
    content: "系统将在此处插入需要清洗的臃肿状态...",
  },
  {
    type: "chat_context_placeholder",
    floors: 30,
    content: "系统将在此处插入清洗后的聊天记录摘要/正文...",
  },
  {
    type: "normal",
    role: "system",
    title: "清洗指令",
    content: "请根据以上信息，清理并输出当前最新状态...",
  },
];

// ---- 卡上没存过提示词时用的默认值(2026-11-28 起不再在切聊天时偷偷写进角色卡)----
// 占位条目:角色卡信息、用户设定、状态插入位、剧情插入位。卡上只有这些等于没写过提示词
function isStatusPromptBoilerplate(rule) {
  if (!rule || typeof rule !== "object") return true;
  if (rule.type === "char_info" || rule.type === "user_info") return true;
  return rule.content === "{{status}}" || rule.content === "{{chat_context}}";
}
export function hasCustomStatusPrompts(rules) {
  return Array.isArray(rules) && rules.some((r) => !isStatusPromptBoilerplate(r));
}
const GC_BOILERPLATE_TYPES = new Set(["char_info", "user_info", "status_placeholder", "chat_context_placeholder"]);
export function hasCustomGcPrompts(rules) {
  return Array.isArray(rules) && rules.some((r) => r && typeof r === "object" && !GC_BOILERPLATE_TYPES.has(r.type));
}
// 标题以「✨破限词」开头的那一条换成全局"新卡默认破限词"(以前只认标题正好是「✨破限词」,状态默认标题对不上)
function applyDefaultJailbreak(list, jailbreak) {
  const jb = String(jailbreak ?? "").trim();
  if (!jb) return list;
  const i = list.findIndex((p) => typeof p?.title === "string" && p.title.trim().startsWith("✨破限词"));
  if (i !== -1) list[i].content = jb;
  return list;
}
export function defaultStatusPromptRules(jailbreak) {
  return applyDefaultJailbreak(structuredClone(defaultStatusPrompts), jailbreak);
}
export function defaultGcPromptRules(jailbreak) {
  return applyDefaultJailbreak(structuredClone(defaultGCPrompts), jailbreak);
}

export function getGCSettings() {
  let finalGC = structuredClone(DEFAULT_GC_SETTINGS);
  let finalPrompts = null;

  const context =
    typeof SillyTavern !== "undefined" ? SillyTavern.getContext() : null;
  const charId = context ? context.characterId : null;

  // 角色下标 0 也是有效角色(A4 三.6)
  if (charId !== undefined && charId !== null) {
    // 1. 读取专属清洗正则与开关
    const cardGC = getSettingsFromCharacterCard("grudge_gc_settings");
    if (cardGC) {
      Object.assign(finalGC, cardGC);
    }

    // 2. 读取专属清洗提示词 (与状态更新提示词完全隔离);卡上没有或只有占位条目时用默认校准提示词
    const cardPrompts = getSettingsFromCharacterCard("grudge_gc_prompts");
    if (hasCustomGcPrompts(cardPrompts)) {
      finalPrompts = cardPrompts;
    } else {
      let jb = "";
      try {
        jb = extensionSettings[ROOT_KEY]?.[SUB_KEY]?.universal_status_jailbreak || "";
      } catch (e) {
        jb = "";
      }
      finalPrompts = defaultGcPromptRules(jb);
    }
  }
  if (!finalPrompts) finalPrompts = structuredClone(DEFAULT_GC_PROMPTS);

  return { gcConfig: finalGC, gcPrompts: finalPrompts };
}

export function saveStatusSettings(settings) {
  // 确保根对象存在
  if (!extensionSettings[ROOT_KEY]) {
    extensionSettings[ROOT_KEY] = {};
  }
  // 调用方手里常是打开设置页时的旧快照:整份写回前先从实时对象带上 v7 设置自己管的键,
  // 免得把刚在新设置卡里改过的值改回旧值(A4 九.3)
  try {
    carryOwnedKeys(settings);
  } catch (e) {
    console.warn("[记恶] 带回 v7 设置键失败:", e);
  }
  // 保存到 status 子节点
  extensionSettings[ROOT_KEY][SUB_KEY] = settings;

  // ✅ 使用官方提供的防抖保存函数写入 settings.json
  saveSettingsDebounced();
}

// ==========================================
// 核心逻辑 1: 基准状态查找 (Backtracking)
// ==========================================

/**
 * 在 targetMsgId 之前寻找最近的一个有效状态作为“基准”
 * 这是给副 API 用的，目的是计算 "Old State + Delta = New State"
 * @returns {Object} { id: number, data: Object }
 */

export function findBaseStatus(targetMsgId) {
  if (!window.TavernHelper) return { id: -1, data: {} };

  const context = SillyTavern.getContext();
  const chatLen = context.chat ? context.chat.length : 0;
  if (chatLen === 0) return { id: -1, data: {} };

  const range = `0-${Math.max(0, chatLen - 1)}`;
  // 必须确保拿到 is_user 字段
  const allChat = window.TavernHelper.getChatMessages(range, {
    include_swipes: false,
  });

  if (!allChat || allChat.length === 0) return { id: -1, data: {} };

  const targetIndex = allChat.findIndex((m) => m.message_id === targetMsgId);
  let searchStartIndex =
    targetIndex !== -1 ? targetIndex - 1 : allChat.length - 1;

  for (let i = searchStartIndex; i >= 0; i--) {
    const msg = allChat[i];
    if (!msg) continue;

    // 🔥【新增修复】: 即使该楼层有 grudge_data，如果是 User 楼层也强制跳过！
    // 这能让系统从“4楼被误写”的错误中自我恢复，直接找到3楼
    const isUser =
      msg.is_user ||
      msg.role === "user" ||
      String(msg.name).toLowerCase() === "you";
    if (isUser) continue;

    const vars = window.TavernHelper.getVariables({
      type: "message",
      message_id: msg.message_id,
    });

    // 空对象与只剩系统根的楼(面板存回 {}、种子格)不当底座,继续往前找(修 A1 R3)
    if (vars && hasBusiness(vars.grudge_data)) {
      return { id: msg.message_id, data: vars.grudge_data };
    }
  }

  return { id: -1, data: {} };
}

/**
 * 核心寻址函数：从最新楼层开始往上回溯，找到最近的一个 AI/模型 楼层
 * @returns {Object|null} 返回消息对象，找不到则返回 null
 */
export function getTargetAIFloor() {
  if (!window.TavernHelper) return null;
  const allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
    include_swipes: false,
  });
  if (!allMsgs || allMsgs.length === 0) return null;

  const context = SillyTavern.getContext();
  const currentUserName = context.userName;

  for (let i = allMsgs.length - 1; i >= 0; i--) {
    const msg = allMsgs[i];
    const isUser =
      msg.is_user === true ||
      msg.role === "user" ||
      (msg.name && msg.name === currentUserName) ||
      (msg.name && String(msg.name).toLowerCase() === "you") ||
      (msg.name && msg.name === "User");

    // 只要不是 User，就是我们要找的 AI 楼层
    if (!isUser) {
      return msg;
    }
  }
  return null;
}

// ==========================================
// 核心逻辑 2: 增量上下文构建
// ==========================================

/**
 * 获取 (baseMsgId, targetMsgId] 之间的文本
 * @param {number} targetMsgId - 目标楼层 (包含)
 * @param {number} baseMsgId - 基准楼层 (不包含)
 * opts.targetBodyOverride:目标楼改用这段正文(v7 定向写回原 swipe 时取那一格的正文,不是当前格);
 * v6 调用不传,行为不变
 */
export async function getIncrementalChatContext(targetMsgId, baseMsgId, contextData, opts = {}) {
  const { charName, userName } = contextData;
  const bodyOverride =
    typeof opts?.targetBodyOverride === "string" ? opts.targetBodyOverride : null;
  const allChat = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
    include_swipes: false,
  });

  // 1. 确定索引范围
  let startIndex = 0;
  let targetIndex = allChat.findIndex((m) => m.message_id === targetMsgId);

  if (targetIndex === -1)
    return { text: "", range: { start: "--", end: "--", count: 0 } };

  if (baseMsgId !== -1) {
    const baseIndex = allChat.findIndex((m) => m.message_id === baseMsgId);
    if (baseIndex !== -1) {
      startIndex = baseIndex + 1; // 基准的下一楼开始
    }
  }

  // 2. 截取片段 (限制最大深度 20)
  if (targetIndex - startIndex > 20) startIndex = Math.max(0, targetIndex - 20);
  const incrementalMsgs = allChat.slice(startIndex, targetIndex + 1);

  // 3. 拼接文本
  const settings = getStatusSettings();
  const regexConfig = settings.regex_settings || {};
  const regexList = regexConfig.regex_list || [];
  let chatContext = "";

  incrementalMsgs.forEach((msg) => {
    let isUser = false;
    if (typeof msg.is_user === "boolean") isUser = msg.is_user;
    else if (msg.role === "user") isUser = true;
    else if (msg.name === userName) isUser = true;

    // 🔥 核心修正 1：只读 message
    let content =
      bodyOverride !== null && msg.message_id === targetMsgId
        ? bodyOverride
        : msg.message || "";
    if (!content) return;

    // 🔥 核心修正 2：强力去除 >
    content = content.replace(/^[\s\r\n]*>[\s\r\n]*/, "");

    // 🆕 角色档案块白名单(2026-06):<chara_sheet> 是角色档案的唯一继承通道
    // (主 API 提示词里它会被正则剥离,只有状态轨能接住)。清洗前提取,清洗后
    // 若被用户正则误删则原样补回 —— 不管正则怎么配,状态模型都必须看见它。
    const charaSheets =
      content.match(/<chara_sheet\b[^>]*>[\s\S]*?<\/chara_sheet>/g) || [];

    // 其他逻辑保持不变...
    const isLayerZero = msg.message_id === allChat[0]?.message_id;
    if (regexConfig.skip_layer_zero && isLayerZero) {
      // skip regex
    } else {
      if (isUser && regexConfig.exclude_user) return;
      if (!isUser || !regexConfig.regex_skip_user) {
        content = applyRegexRules(content, regexList);
      }
    }

    // 清洗后补回丢失的角色档案块
    for (const sheet of charaSheets) {
      if (!content.includes(sheet)) {
        content = content.trim() + "\n\n" + sheet;
      }
    }

    const displayName = isUser ? userName : "Assistant";
    // 再次 trim() 确保没有首尾空白
    if (content.trim()) chatContext += `${displayName}: ${content.trim()}\n\n`;
  });

  return {
    text: chatContext.trim(),
    range: {
      start: incrementalMsgs[0]?.message_id ?? "Start",
      end: incrementalMsgs[incrementalMsgs.length - 1]?.message_id ?? "End",
      count: incrementalMsgs.length,
    },
  };
}

// ==========================================
// 辅助函数：通用变量读取器
// ==========================================
function getVariableValueByString(scope, keyPath) {
  if (!window.TavernHelper) return "N/A (Helper Missing)";

  let vars = {};

  try {
    // 根据 scope 映射到 type
    switch (scope) {
      case "global":
        vars = window.TavernHelper.getVariables({ type: "global" });
        break;
      case "preset":
        vars = window.TavernHelper.getVariables({ type: "preset" });
        break;
      case "character":
        // 注意：如果没加载角色卡可能会报错，加个 try-catch
        vars = window.TavernHelper.getVariables({ type: "character" });
        break;
      case "chat":
        vars = window.TavernHelper.getVariables({ type: "chat" });
        break;
      case "message":
        // 关键点：对于 message 类型，我们默认获取 "latest"
        // 这样在预览和构建 Prompt 时，就能拿到最新的数据
        vars = window.TavernHelper.getVariables({
          type: "message",
          message_id: "latest",
        });
        break;
      default:
        return `[Unknown Scope: ${scope}]`;
    }
  } catch (e) {
    console.warn(`[记恶] Failed to get variables for scope ${scope}:`, e);
    return "N/A";
  }

  // grudge_data 下的系统根对外视为不存在;整块取 grudge_data 时去掉系统根
  if (scope === "message" && isSystemStatusPath(keyPath)) return "N/A";
  // 近期目标只经主模型宏的闸门放行,旁路读取一律零痕迹(规格一(六)8)
  if (scope === "message" && isGoalStatusPath(keyPath)) return "";
  const toOutput = (val) =>
    scope === "message" && keyPath === "grudge_data" ? stripAuxOnlyRoots(toStatusView(val)) : val;

  // 使用 lodash 的 _.get 来支持 "a.b.c" 这种深层路径
  // SillyTavern 全局环境中有 _ (lodash)
  const _ = /** @type {any} */ (window)["_"];
  if (_ && _.get) {
    const val = toOutput(_.get(vars, keyPath));
    if (val === undefined) return "N/A";
    return typeof val === "object" ? JSON.stringify(val) : String(val);
  } else {
    const val = toOutput(vars[keyPath]);
    if (val === undefined) return "N/A";
    return typeof val === "object" ? JSON.stringify(val) : String(val);
  }
}

// ==========================================
// 核心逻辑 3: Prompt 构建与执行
// ==========================================
async function constructStatusPrompt(statusConfig, contextData, targetMsgId) {
  const messages = [];

  // 1. 基准状态 (保持不变)
  const baseStatus = findBaseStatus(targetMsgId);
  // 🔴 旧代码：JSON 格式
  // const baseJsonStr = JSON.stringify(baseStatus.data || {});

  // 🟢 新代码：YAML 格式 (直接转换);系统根不给副模型看。
  // 时效戳按原格式补回(v7 楼把尾戳存在 $meta.ts);模块根只在 v7 下可用,v6 副模型不看(规格一(三)7)。
  // 纯 v6 数据没有时效表、没有模块根,输出逐字不变
  const baseYamlStr = objectToYaml(v6StatusView(baseStatus.data || {}));

  // 2. 增量文本 (保持不变)
  const incResult = await getIncrementalChatContext(
    targetMsgId,
    baseStatus.id,
    contextData,
  );
  const incrementalText = incResult.text;

  // 3. 准备规则
  const rules = statusConfig.prompt_rules || [];

  // 5. 遍历规则
  for (const rule of rules) {
    // --- 新增 1：如果条目被关闭，则直接跳过不发送 ---
    if (rule.enabled === false) continue;

    let finalContent = rule.content || "";
    const currentRole = rule.role || "system"; // 下方合并 messages 时用

    // --- 新增 2：拦截角色卡信息与用户设定，并注入上下文 ---
    if (rule.type === "char_info") {
      const charDesc = processMacros("{{description}}");
      // 如果解析后还是原宏（说明没匹配到）或为空，则跳过
      if (!charDesc || charDesc === "{{description}}") continue;

      finalContent = `${charDesc}`;
      // 不用再包一层 processMacros，因为 {{description}} 解析出的文本内部的宏会在后续步骤被处理
    } else if (rule.type === "user_info") {
      const userPersona = processMacros("{{persona}}");
      if (!userPersona || userPersona === "{{persona}}") continue;

      finalContent = `${userPersona}`;

      // A. 特殊占位符处理 (原有的逻辑改为 else if 承接)
    } else if (finalContent === "{{chat_context}}") {
      if (!incrementalText) continue;
      finalContent = `${incrementalText}`;
    } else if (
      finalContent === "{{status}}" ||
      finalContent.includes("{{status}}")
    ) {
      // 🟢【修改】纯净替换
      // 仅替换为 YAML 字符串，不添加任何 "[Current State]" 标题
      // 现在的逻辑是：{{status}} == 纯数据
      // 如果你需要标题，请在 UI 的 Prompt 规则里写：
      // "当前状态如下:\n{{status}}"
      finalContent = finalContent.replace("{{status}}", baseYamlStr);
    } else {
      // B. 普通文本的处理 (宏替换等)
      finalContent = finalContent.replace(
        /\{\{format_message_variable::([\w\.]+)\}\}/g,
        (match, keyPath) => {
          const val = getVariableValueByString("message", keyPath);
          return val !== "N/A" ? val : match;
        },
      );
      finalContent = processMacros(finalContent);
    }

    if (finalContent) {
      // 检查当前 messages 数组是否为空
      if (messages.length > 0) {
        const lastMsg = messages[messages.length - 1];

        // 如果上一条消息的 role 和当前的一致，则合并内容
        if (lastMsg.role === currentRole) {
          // 使用双换行符分隔不同的段落，保持清晰
          lastMsg.content += `\n\n${finalContent}`;
        } else {
          // role 不同，推入新消息
          messages.push({
            role: currentRole,
            content: finalContent,
          });
        }
      } else {
        // 数组为空，直接推入
        messages.push({
          role: currentRole,
          content: finalContent,
        });
      }
    }
  }

  return { messages, incResult, baseStatus };
}

// 🆕 T7(2026-06,借鉴小白X UAUA 协议):结构化输出稳定性增强。
// 原理:在请求 messages 尾部追加"模型自己说过"的合规承诺(伪对话握手,服从度
// 高于 system 指令)+ assistant 预填半截 JSON 锚定输出起点,物理上消灭开场白。
// 自适应回拼:provider 若真续写(输出不带 JSON 开头)则把预填拼回去;若当新轮
// (输出已是完整 JSON)则原样 —— 两种 provider 行为都安全。失败兜底:拼接后
// 仍非法的输出会被守门层拦截,绝不写脏数据。只写抽象规则,不带示例。
const UAUA_PREFILL = '{"updates":';

export function appendUAUATail(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  return [
    ...messages,
    {
      role: "assistant",
      content:
        "我已核对完输入的对话与当前状态。接下来我直接输出增量更新 JSON:首字符即 JSON 起始符,全程不包含任何说明文字、前言或代码块标记,所有字符串值使用双引号。",
    },
    { role: "user", content: "开始输出。" },
    { role: "assistant", content: UAUA_PREFILL },
  ];
}

// 思考块剥离(2026-09):模型偶尔把分析写进正文的 <thinking>…</thinking>。
// 只剥成对闭合的块;未闭合的交给提取器的迭代扫描跳过,不猜截断位置。
export function stripReasoningBlocks(text) {
  return String(text || "")
    .replace(/<(thinking|think|reasoning)>[\s\S]*?<\/\1>/gi, "")
    .trim();
}

export function reattachPrefill(rawOutput) {
  const t = (rawOutput || "").trim();
  if (!t) return rawOutput;
  // provider 把预填当上下文、输出完整 JSON(或带代码栏)→ 原样
  if (t.startsWith("{") || t.startsWith("[") || t.startsWith("```")) {
    return rawOutput;
  }
  // provider 真续写(输出是预填的后半截)→ 拼回预填
  return UAUA_PREFILL + rawOutput;
}

// 已启用的模块根:读全局设置 grudge_memory_system.status.enabled_modules,键缺失时取
// DEFAULT_ENABLED_MODULES(地点簿、势力簿)。默认值只在代码里,不写进设置;只认 MODULE_ROOTS 里的名字。
export function getEnabledStatusModules() {
  try {
    return resolveEnabledModules(
      SillyTavern.getContext().extensionSettings?.grudge_memory_system?.status
        ?.enabled_modules,
    );
  } catch {
    return [];
  }
}

// 🆕 角色保留(2026-09 用户拍板):死亡或永久退场的角色保留条目,不删。
export const RETIRED_STATES = ["已死亡", "永久退场"];

// 合并前调用(需要底座)。模型对整个角色设 null 时:
// - 底座里有 基本设定 的真角色 → 改为标记「永久退场」,其余数据原样保留
//   (死没死模型没说,不猜;提示词要求它自己写 已死亡);已是退场状态的不动
// - 底座里不存在、或没有 基本设定 的空壳/错放条目 → 照常删除,留给清理错误数据
// 整组(女性角色 / 男性角色)被设 null 一律拦下,没有正当用途。
export function retainCharactersOnDelete(updates, base) {
  if (!updates || typeof updates !== "object" || Array.isArray(updates))
    return updates;
  const u = structuredClone(updates);
  const kept = [];
  for (const group of ["女性角色", "男性角色"]) {
    if (u[group] === null) {
      delete u[group];
      kept.push(`整组${group}`);
      continue;
    }
    const g = u[group];
    if (!g || typeof g !== "object") continue;
    for (const name of Object.keys(g)) {
      if (g[name] !== null) continue;
      const old = base?.[group]?.[name];
      const isReal =
        old && typeof old === "object" && String(old.基本设定 ?? "").trim();
      if (!isReal) continue;
      const cur = String(old?.在场追踪?.状态 ?? "");
      g[name] = RETIRED_STATES.includes(cur)
        ? {}
        : { 在场追踪: { 状态: "永久退场" } };
      kept.push(name);
    }
  }
  if (kept.length) {
    console.log(
      `[记恶 守门] 🛡️ 拦截删除 ${kept.join("、")}:按设定保留(真角色改标永久退场,整组删除直接拦下)`,
    );
  }
  return u;
}

// 🔒 串行锁(2026-06):generation_ended / swipe / 手动刷新可能在极短时间内多次触发
// 状态更新,并发会基于同一旧 baseStatus 互相覆盖(后写的丢前写的)。加锁串行化。
// 锁占用时的排队规则(排队请求的参数原样保留,含指令本身与 signal):
// - 普通请求只补跑最后到的那一次(中间被跳过的旧楼无意义,状态机只认最后落点);
// - 指令请求按到达顺序逐个补跑,不合并也不被普通请求覆盖;调用方拿到的 Promise 在
//   这条指令真正跑完后才兑现,排队期间界面按钮保持禁用,不会被重复点击;
// - 预览请求不排队,直接拒绝:预览要看的是此刻的结果,排到后面就不是了。
// 补跑前先看总开关,关了就清空队列。锁在前后两次之间直接交接,中间不留空档,
// 别的请求只能继续排队,指令的先后顺序不会被打乱。
// 保留 signal 意味着:用户取消了的请求补跑时在入口直接返回,悬浮同步按钮的取消
// 也会连带取消它发起、正在排队的那一次。
let _statusUpdateLock = false;
let _pendingPlainUpdate = null;
const _pendingDirectiveUpdates = [];
// 正在执行的那一次(D5 七 1 running):runStatusUpdateLocked 记下,finally 清除
let _runningInfo = null;
// 持锁令牌(D0 三 乙 4):runLockedPreview 与 v7 指令队列条目执行期间记下,放锁时清除。
// 写入闸门对带这个令牌的调用豁免"抽取中",预览与排队的指令不会被自己的锁拦下(核验遗留 6)
let _lockHolder = null;
let _lockTokenSeq = 0;

function newLockToken() {
  _lockTokenSeq += 1;
  return `lk${Date.now().toString(36)}${_lockTokenSeq}`;
}

function dispatchStatusEvent(name, detail) {
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch (e) {
    // 事件派发失败不影响状态流程
  }
}

function safeStContext() {
  try {
    return SillyTavern.getContext();
  } catch (e) {
    return null;
  }
}

// 最新 AI 楼的下标(与 getTargetAIFloor 同一口径,直接读 chat,不拷贝)
function latestAiIndex(chat) {
  const userName = safeStContext()?.userName;
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m || typeof m !== "object") continue;
    const isUser =
      m.is_user === true ||
      (m.name && (m.name === userName || String(m.name).toLowerCase() === "you" || m.name === "User"));
    if (!isUser) return i;
  }
  return -1;
}

// 入队前补全(D5 一 2):管线在这一刻解析,补跑沿用,排队期间切卡不改变已排进来的这一次;
// chatId 与目标消息对象用于执行前核对聊天、删中间楼后重新定位
function normalizeSyncOptions(targetMsgId, options) {
  const o = options && typeof options === "object" ? { ...options } : {};
  const ctx = safeStContext();
  if (o.chatId === undefined) o.chatId = ctx?.chatId ?? null;
  if (!o.kind) {
    o.kind = o.directive ? "directive" : o.staleRetry ? "stale_retry" : o.preview ? "preview" : "auto";
  }
  if (o.pipeline !== "v6" && o.pipeline !== "v7") o.pipeline = resolveStatusPipeline();
  if (o.msgRef === undefined) {
    const m = Array.isArray(ctx?.chat) ? ctx.chat[Number(targetMsgId)] : null;
    o.msgRef = m && typeof m === "object" ? m : null;
  }
  return o;
}

export async function triggerStatusUpdate(targetMsgId, options = {}) {
  const opts = normalizeSyncOptions(targetMsgId, options);
  if (_statusUpdateLock) {
    if (opts.preview) {
      console.log(
        `[记恶 Status] ⏳ 状态更新锁占用中,预览请求直接拒绝 (Msg #${targetMsgId})`,
      );
      if (window.toastr)
        window.toastr.warning("状态更新进行中,暂时无法预览,请稍后再试", "记恶 状态");
      return false;
    }
    const queuedDetail = { msgId: targetMsgId, chatId: opts.chatId ?? null, kind: opts.kind };
    if (opts.directive) {
      console.log(
        `[记恶 Status] ⏳ 状态更新锁占用中,指令请求排队 (Msg #${targetMsgId})`,
      );
      if (window.toastr)
        window.toastr.info("状态更新进行中,指令已排队,当前任务完成后执行", "记恶 状态");
      return new Promise((resolve, reject) => {
        _pendingDirectiveUpdates.push({ targetMsgId, options: opts, resolve, reject });
        dispatchStatusEvent("grudge:status_sync_queued", queuedDetail);
      });
    }
    _pendingPlainUpdate = { targetMsgId, options: opts };
    dispatchStatusEvent("grudge:status_sync_queued", queuedDetail);
    console.log(
      `[记恶 Status] ⏳ 状态更新锁占用中,Msg #${targetMsgId} 入队,待当前完成后补跑最新楼`,
    );
    return false;
  }
  _statusUpdateLock = true;
  return runStatusUpdateLocked(targetMsgId, opts);
}

// 调用前锁必须已占上;跑完把锁交给队列里的下一个。这是两条管线唯一的分叉点(D5 一 3)
async function runStatusUpdateLocked(targetMsgId, options) {
  const opts = options || {};
  _runningInfo = {
    msgId: targetMsgId,
    kind: opts.kind ?? "auto",
    pipeline: opts.pipeline ?? "v6",
    chatId: opts.chatId ?? null,
    msgRef: opts.msgRef ?? null,
  };
  try {
    // 请求所属的聊天已不是当前聊天:楼号指的是那个聊天的楼,不执行(D5 六 4)
    if ((opts.chatId ?? null) !== (safeStContext()?.chatId ?? null)) {
      console.log(`[记恶 Status] 聊天已切换,丢弃属于原聊天的状态更新 (Msg #${targetMsgId})`);
      dispatchStatusEvent("grudge:status_sync_end", {
        msgId: targetMsgId,
        swipeId: null,
        chatId: opts.chatId ?? null,
        kind: opts.kind ?? "auto",
        pipeline: opts.pipeline ?? "v6",
        result: "stale",
        reason: "chat_changed",
        floorUid: null,
      });
      return false;
    }
    if (opts.pipeline === "v7") {
      const v7 = await loadV7();
      if (v7.ok) {
        if (opts.directive) return await runV7DirectiveLocked(v7, targetMsgId, opts);
        const res = await v7.runner.runExtract(targetMsgId, opts);
        return opts.preview ? res : res?.ok === true;
      }
      // 加载失败已上报 v7_load;本次按 v6 执行(数据双向可读,不丢状态,D5 一 4)
      _runningInfo.pipeline = "v6";
    }
    return await _triggerStatusUpdateInner(targetMsgId, opts);
  } finally {
    _runningInfo = null;
    _statusUpdateLock = false;
    drainStatusUpdateQueue();
  }
}

// 排队条目执行前的核对(D0 三 甲 7):不属于当前聊天的丢弃;按消息对象重新定位楼号(删了中间楼时
// 楼号会变),找不到丢弃;v7 的普通条目原目标已不是最新 AI 楼时改为最新 AI 楼(修 A1 R15),
// 过期补跑保留原目标;v6 条目不改目标
function settleQueuedEntry(entry) {
  if (!entry) return null;
  let opts = entry.options || {};
  const ctx = safeStContext();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  if ((opts.chatId ?? null) !== (ctx?.chatId ?? null)) {
    console.log(`[记恶 Status] 排队的状态更新属于已切走的聊天,丢弃 (Msg #${entry.targetMsgId})`);
    return null;
  }
  let targetMsgId = entry.targetMsgId;
  let msgRef = opts.msgRef ?? null;
  if (msgRef) {
    const idx = chat.indexOf(msgRef);
    if (idx < 0) {
      console.log(`[记恶 Status] 排队的状态更新目标楼已不在聊天里,丢弃 (Msg #${entry.targetMsgId})`);
      return null;
    }
    targetMsgId = idx;
  }
  const plainV7 =
    opts.pipeline === "v7" &&
    !opts.directive &&
    !opts.preview &&
    !opts.staleRetry &&
    opts.kind !== "stale_retry";
  if (plainV7) {
    const latest = latestAiIndex(chat);
    if (latest >= 0 && latest !== targetMsgId) {
      targetMsgId = latest;
      msgRef = chat[latest];
      // 改了目标楼,原来指定的格与原格核对不再适用
      opts = { ...opts, slot: undefined, expectSwipe: undefined };
    }
  }
  return { ...entry, targetMsgId, options: { ...opts, msgRef } };
}

function drainStatusUpdateQueue() {
  if (!_pendingDirectiveUpdates.length && !_pendingPlainUpdate) return;
  if (!isMasterEnabledSafe()) {
    console.log("[记恶 Status] 总开关已关闭,排队的状态更新全部作废,不补跑");
    _pendingPlainUpdate = null;
    for (const req of _pendingDirectiveUpdates.splice(0)) req.resolve(false);
    return;
  }
  let next = null;
  while (!next && (_pendingDirectiveUpdates.length || _pendingPlainUpdate)) {
    let cand;
    if (_pendingDirectiveUpdates.length) {
      cand = _pendingDirectiveUpdates.shift();
    } else {
      cand = _pendingPlainUpdate;
      _pendingPlainUpdate = null;
    }
    next = settleQueuedEntry(cand);
    if (!next) cand.resolve?.(false);
  }
  if (!next) return;
  _statusUpdateLock = true;
  // 跳出当前栈再补跑
  setTimeout(() => {
    runStatusUpdateLocked(next.targetMsgId, next.options).then(
      (result) => next.resolve?.(result),
      (err) => {
        console.error("[记恶 Status] 排队的状态更新执行出错:", err);
        next.reject?.(err);
      },
    );
  }, 0);
}

// 预览在串行锁内执行(D0 三 乙 4、D5 二-乙 一 1):锁空闲时同步占锁,生成持锁令牌记进 lockHolder,
// 以 fn({lockToken}) 执行,结束后放锁并补跑排队;锁被占直接返回 busy,不排队
export async function runLockedPreview(fn) {
  if (_statusUpdateLock) {
    return { ok: false, code: "busy", reason: "同步进行中,预览请稍后", token: null, preview: null };
  }
  if (typeof fn !== "function") {
    return { ok: false, code: "invalid_input", reason: "输入不合规", token: null, preview: null };
  }
  _statusUpdateLock = true;
  const lockToken = newLockToken();
  _lockHolder = { token: lockToken, purpose: "preview", since: Date.now() };
  try {
    return await fn({ lockToken });
  } finally {
    if (_lockHolder?.token === lockToken) _lockHolder = null;
    _statusUpdateLock = false;
    drainStatusUpdateQueue();
  }
}

// v7 卡上不带预览的指令(排队或直接执行,沿用 P1 语义):持有串行锁期间生成持锁令牌,
// 以同一令牌先预览、再立即按令牌提交(D5 二-乙 一 11),两步都不被自己的锁拦下
const DIRECTIVE_STALE_CODES = new Set([
  "token_expired",
  "token_mismatch",
  "chat_changed",
  "floor_missing",
  "floor_moved",
  "swipe_changed",
  "body_changed",
  "data_changed",
  "not_latest",
]);
function directivePreviewResult(code) {
  if (code === "api_failed" || code === "guard_failed" || code === "aborted") return code;
  if (code === "engine_error") return "exception";
  return "noop";
}
async function runV7DirectiveLocked(v7, targetMsgId, opts) {
  const lockToken = newLockToken();
  _lockHolder = { token: lockToken, purpose: "directive_queue", since: Date.now() };
  const chatId = opts.chatId ?? null;
  let msgId = targetMsgId;
  let swipeId = null;
  let floorUid = null;
  let result = "exception";
  let reason = "";
  dispatchStatusEvent("grudge:status_sync_start", {
    msgId,
    swipeId: null,
    chatId,
    kind: "directive",
    pipeline: "v7",
  });
  try {
    const pre = await v7.runner.runDirectivePreview({
      text: String(opts.directive ?? ""),
      signal: opts.signal ?? null,
      lockToken,
    });
    if (Number.isInteger(pre?.preview?.targetMsgId)) msgId = pre.preview.targetMsgId;
    floorUid = pre?.preview?.targetFloorUid ?? null;
    if (!pre?.ok || !pre.token) {
      result = directivePreviewResult(pre?.code);
      reason = pre?.reason || "";
      if (result !== "aborted" && window.toastr)
        window.toastr.warning(`指令未执行:${reason || pre?.code || "未知原因"}`, "记恶 状态");
      return false;
    }
    const res = await v7.commit.commitPreviewToken(pre.token, { lockToken });
    if (Number.isInteger(res?.swipeId)) swipeId = res.swipeId;
    reason = res?.reason || "";
    if (res?.ok) {
      result = res.code === "unchanged" ? "unchanged" : "written";
      return true;
    }
    result = DIRECTIVE_STALE_CODES.has(res?.code) ? "stale" : "noop";
    if (window.toastr)
      window.toastr.warning(`指令结果未写入:${reason || res?.code || "未知原因"}`, "记恶 状态");
    return false;
  } catch (e) {
    if (isStatusAbortError(e)) {
      result = "aborted";
      return false;
    }
    result = "exception";
    reason = e?.message || String(e);
    reportIncident("status_exception", reason, e?.stack || "", {
      msg_id: msgId,
      channel: "status",
      kind: "internal",
      flow: "directive_queue",
      pipeline: "v7",
    });
    showStatusErrorToast("指令执行异常: " + reason);
    return false;
  } finally {
    if (_lockHolder?.token === lockToken) _lockHolder = null;
    dispatchStatusEvent("grudge:status_sync_end", {
      msgId,
      swipeId,
      chatId,
      kind: "directive",
      pipeline: "v7",
      result,
      reason,
      floorUid,
    });
  }
}

// ---- "抽取中"统一查询(D5 七 1)的其余状态 ----

// armed 令牌:主槽生成结束到状态更新交接之间置真(index.js generation_ended 入口 armStatusSync()),
// handleStatusUpdate 在同步段内开出倒计时、占上锁或开始执行后自己清除;没走到交接的分支由调用方
// finally 里 disarmStatusSync(令牌) 清除;超过 15 秒视为未置真
const ARMED_MAX_MS = 15 * 1000;
let _armed = { active: false, since: 0, token: null };
let _armedSeq = 0;

export function armStatusSync() {
  _armedSeq += 1;
  const token = `arm${_armedSeq}`;
  _armed = { active: true, since: Date.now(), token };
  return token;
}

// token 不给时无条件清除(交接方与切聊天用);给了只清除同一令牌(后一次生成的令牌不被前一次的收尾清掉)
export function disarmStatusSync(token = null) {
  if (!_armed.active) return false;
  if (token !== null && token !== undefined && token !== _armed.token) return false;
  _armed = { active: false, since: _armed.since, token: null };
  return true;
}

function armedActiveNow(now) {
  return _armed.active && now - _armed.since <= ARMED_MAX_MS;
}

// GC 待写(runGcPreview 置真;commitGc、令牌作废、切聊天时清除;超过 10 分钟视为未置真)
const GC_PENDING_MAX_MS = 10 * 60 * 1000;
let _gcPending = { active: false, msgId: null, tokenId: null, since: 0 };

export function setGcPending(flag, info = {}) {
  if (flag) {
    _gcPending = {
      active: true,
      msgId: info?.msgId ?? null,
      tokenId: info?.tokenId ?? null,
      since: Date.now(),
    };
    return true;
  }
  if (!_gcPending.active) return false;
  // 只清自己那一次:给了令牌且与当前待写的令牌不同时不动
  if (info?.tokenId && _gcPending.tokenId && info.tokenId !== _gcPending.tokenId) return false;
  _gcPending = { active: false, msgId: null, tokenId: null, since: 0 };
  return true;
}

// 未提交的编辑会话(面板经 panel_edit.configurePanelEdit 注入,YAML 编辑器直接调用;修订七 8)
const _editingSessions = new Map();

function editingIdOf(session) {
  const id = session && typeof session === "object" ? session.sessionId ?? session.id : session;
  return id === undefined || id === null || id === "" ? null : String(id);
}

export function registerEditing(session) {
  const id = editingIdOf(session);
  if (!id) return false;
  _editingSessions.set(id, {
    sessionId: id,
    hostId: session?.hostId ?? null,
    msgId: session?.msgId ?? null,
    mode: session?.mode === "old" ? "old" : "latest",
    openedAt: session?.openedAt ?? Date.now(),
  });
  return true;
}

export function unregisterEditing(session) {
  const id = editingIdOf(session);
  return id ? _editingSessions.delete(id) : false;
}

// 补读进行中(recall.js isHandlingRecall)。recall.js 拖着检索整条依赖链,不静态加载:浏览器里按需
// 动态取同一模块实例(index.js 早已加载过它),取到之前按空闲处理
let _recallModule = null;
let _recallLoading = false;
function readRecallBusy() {
  if (!_recallModule && !_recallLoading && inBrowserPage()) {
    _recallLoading = true;
    import("./recall.js")
      .then((m) => {
        _recallModule = m;
      })
      .catch(() => {
        _recallLoading = false;
      });
  }
  try {
    return !!_recallModule?.isHandlingRecall?.();
  } catch (e) {
    return false;
  }
}

const IDLE_COUNTDOWN = Object.freeze({
  active: false,
  paused: false,
  reasons: [],
  msgId: null,
  msgRef: null,
  chatId: null,
  remaining: 0,
  total: 0,
});

// 抽取中统一查询(D5 七 1,同步)。楼号按消息对象现场重新定位(删了中间楼后仍指对楼)
export function getStatusBusyInfo() {
  const now = Date.now();
  const ctx = safeStContext();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const locate = (msgId, msgRef) => {
    if (msgRef && typeof msgRef === "object") {
      const i = chat.indexOf(msgRef);
      if (i >= 0) return i;
    }
    return msgId;
  };
  const queuedOf = (q) => ({
    msgId: locate(q.targetMsgId, q.options?.msgRef),
    kind: q.options?.kind ?? "auto",
    chatId: q.options?.chatId ?? null,
    msgRef: q.options?.msgRef ?? null,
  });
  const queued = _pendingDirectiveUpdates.map(queuedOf);
  if (_pendingPlainUpdate) queued.push(queuedOf(_pendingPlainUpdate));
  let countdown = IDLE_COUNTDOWN;
  try {
    countdown = statusCountdown.getCountdownState();
  } catch (e) {
    countdown = IDLE_COUNTDOWN;
  }
  let generating = { active: false, type: null, targetFrom: null, targetIdx: null };
  try {
    const g = genLifecycle.getGenerationCtx();
    generating = {
      active: !!genLifecycle.isMainGenerationActive(now),
      type: g?.type ?? null,
      targetFrom: g?.targetFrom ?? null,
      targetIdx: g?.targetIdx ?? null,
    };
  } catch (e) {
    // 生命周期模块读不到时按没有生成处理
  }
  const gcActive = _gcPending.active && now - _gcPending.since <= GC_PENDING_MAX_MS;
  return {
    locked: _statusUpdateLock,
    running: _runningInfo
      ? { ..._runningInfo, msgId: locate(_runningInfo.msgId, _runningInfo.msgRef) }
      : null,
    queued,
    countdown,
    armed: { active: armedActiveNow(now), since: _armed.since },
    recallBusy: readRecallBusy(),
    generating,
    gcPending: {
      active: gcActive,
      msgId: gcActive ? _gcPending.msgId : null,
      tokenId: gcActive ? _gcPending.tokenId : null,
      since: gcActive ? _gcPending.since : 0,
    },
    editing: [..._editingSessions.values()].map((s) => ({ ...s })),
    lockHolder: _lockHolder ? { ..._lockHolder } : null,
  };
}

// chat_id_changed 时调用(D0 三 甲 25、D5 六 2、D5 七 1):静默取消倒计时(连同持有者登记)、作废全部预览令牌
// (恢复它们占用的倒计时暂停与 GC 待写)、丢弃两个队列里不属于当前聊天的条目(指令 resolve(false))、
// 清 GC 待写与 armed。各步都幂等,调用方另外单独调过其中某步也无妨。排队条目执行前本来也会按聊天核对,
// 这里是让忙碌查询立即反映切换。生成生命周期槽位与启用扫描复查不在这里(index.js 的职责)
export function onStatusChatChanged() {
  const chatId = safeStContext()?.chatId ?? null;
  try {
    statusCountdown.cancelCountdown({ silent: true, reason: "chat_changed" });
  } catch (e) {
    console.warn("[记恶] 切聊天取消倒计时出错:", e);
  }
  try {
    _v7?.commit?.onChatChanged?.();
  } catch (e) {
    console.warn("[记恶] 切聊天作废预览令牌出错:", e);
  }
  let dropped = 0;
  for (let i = _pendingDirectiveUpdates.length - 1; i >= 0; i--) {
    const q = _pendingDirectiveUpdates[i];
    if ((q.options?.chatId ?? null) !== chatId) {
      _pendingDirectiveUpdates.splice(i, 1);
      q.resolve?.(false);
      dropped++;
    }
  }
  if (_pendingPlainUpdate && (_pendingPlainUpdate.options?.chatId ?? null) !== chatId) {
    _pendingPlainUpdate = null;
    dropped++;
  }
  setGcPending(false);
  disarmStatusSync();
  return dropped;
}

// message_deleted 时调用(D5 六 3、修订七 2):倒计时按消息对象重新定位(找不到才取消并亮灯)、
// 作废目标楼已被删除的预览令牌。排队条目在执行前按消息对象重新定位,不必在这里处理
export function onStatusMessageDeleted() {
  let relocated = null;
  try {
    relocated = statusCountdown.relocateCountdown(safeStContext()?.chat);
  } catch (e) {
    console.warn("[记恶] 删楼后重定位倒计时出错:", e);
  }
  try {
    _v7?.commit?.pruneTokens?.();
  } catch (e) {
    console.warn("[记恶] 删楼后清理预览令牌出错:", e);
  }
  return relocated;
}

async function _triggerStatusUpdateInner(targetMsgId, options = {}) {
  const { signal } = options || {};
  // 每条退出路径都派发 grudge:status_sync_end(D5 七 3、4);结果码在各出口处设置,finally 统一派发
  const sync = {
    msgId: targetMsgId,
    swipeId: currentSwipeOf(targetMsgId),
    chatId: options?.chatId ?? safeStContext()?.chatId ?? null,
    kind: options?.kind ?? (options?.directive ? "directive" : "auto"),
    pipeline: "v6",
    result: "exception",
    reason: "",
    floorUid: null,
  };
  try {
    return await _triggerStatusUpdateInnerV6(targetMsgId, options, signal, sync);
  } finally {
    dispatchStatusEvent("grudge:status_sync_end", sync);
  }
}

function currentSwipeOf(msgId) {
  try {
    const m = SillyTavern.getContext().chat?.[msgId];
    return m && typeof m === "object" ? currentSwipeId(m) : null;
  } catch (e) {
    return null;
  }
}

async function _triggerStatusUpdateInnerV6(targetMsgId, options, signal, sync) {
  console.log(`[记恶 Status] 🚀 Trigger Update for Msg #${targetMsgId}`);
  dispatchStatusEvent("grudge:status_sync_start", {
    msgId: sync.msgId,
    swipeId: sync.swipeId,
    chatId: sync.chatId,
    kind: sync.kind,
    pipeline: "v6",
  });
  if (signal?.aborted) {
    sync.result = "aborted";
    return false;
  }
  const statusConfig = getStatusSettings();
  const contextData = getContextData();

  // 写入身份:发请求前记下目标楼(提示词读到的正是这一刻的正文),落盘前复核
  const floorIdent = captureStatusFloorIdentity(targetMsgId);

  // 构建 Prompt
  const { messages, baseStatus, incResult } = await constructStatusPrompt(
    statusConfig,
    contextData,
    targetMsgId,
  );

  // 🆕 空增量守卫(2026-08,诊断落盘实证):增量文本为空时 {{chat_context}}
  // 规则被整条跳过,发出去的提示词里没有任何剧情,末条用户消息只剩握手的
  // "开始输出。"——模型只能反问"缺少剧情输入",于是每轮报"状态更新异常"。
  // 本轮本就无新剧情可读,静默跳过才是正解(不烧 API、不弹错、不写状态)。
  if (!options?.directive && !String(incResult?.text || "").trim()) {
    console.log(
      `[记恶 Status] 本轮增量为空(无新剧情可读),跳过状态更新 (Msg #${targetMsgId})`,
    );
    sync.result = "empty_increment";
    return false;
  }

  // 🆕 操作者指令模式(2026-08):本轮不从楼层剧情提取变更,以指令为唯一
  // 依据生成增量;输出契约/守门/合并/落盘管线与常规更新完全一致。
  if (options?.directive) {
    messages.push({
      role: "user",
      content:
        "【操作者指令】本轮不从楼层剧情提取变更;以下述指令为唯一依据,基于当前状态生成对应的增量更新,仍严格遵守既有的输出格式与字段规范,不得虚构指令之外的新事件:\n" +
        String(options.directive).slice(0, 2000),
    });
    console.log(
      `[记恶 Status] 🪄 操作者指令模式 (Msg #${targetMsgId}): ${String(options.directive).slice(0, 80)}…`,
    );
  }

  if (activeStatusUpdates.has(targetMsgId)) {
    console.warn(
      `[记恶 Status] 跳过重复状态更新请求：Msg #${targetMsgId} 已在处理中`,
    );
    sync.result = "duplicate";
    return false;
  }
  activeStatusUpdates.add(targetMsgId);

  // 辅助函数：强制刷新 UI (显示未同步或错误状态)
  const forceRefreshUI = () => {
    window.dispatchEvent(
      new CustomEvent("grudge:status_updated", {
        detail: { msgId: targetMsgId, status: "failed_or_skipped" },
      }),
    );
    // 这会触发 status.js 里的 refreshStatusPanel()，从而检测到变量差异并显示"未同步"
    if (window.$) {
      $("#btn-refresh-status").trigger("click");
      console.log("[记恶] ⚠️ 检测到流程中断，已自动触发面板刷新");
    }
  };

  if (!messages || messages.length === 0) {
    activeStatusUpdates.delete(targetMsgId);
    sync.result = "noop";
    return false;
  }

  try {
    // 1. 请求 API(带一次强化重试)
    // 🆕 T7:UAUA 握手 + 预填(输出经 reattachPrefill 自适应回拼);
    // 合并上游 3.3.x:请求可取消(signal 贯穿前后)
    // 🆕 强化重试(2026-08,诊断落盘实证):小模型在高温下会无视预填改说人话
    // (返回寒暄/反问而非 JSON)。这是随机漂移,补发一次带纠正指令的请求即可,
    // 成本远低于让用户看到一次"状态更新异常"。两次都失败才算真失败。
    // 第 2 次的纠错说明按失败类型措辞,末尾附本次失败的具体项(键名或出错路径);它排在
    // messages 之后、UAUA 尾之前,两次请求的公共前缀覆盖整段 messages,不破坏前缀缓存。
    let responseText = "";
    let guard = null;
    // 思考档位(2026-09 用户拍板默认关):off / low / high / max / default(不发送)。
    // 只作用于状态更新这一处;同走 status 通道的图谱抽取与思考引擎不受影响。
    const thinkingLevel = getThinkingLevel();
    // 守门按本卡实际生效的模块(v6 卡恒为空,模块只在 v7 下可用),不用全局启用清单:
    // 地点簿、势力簿缺省开启后,用全局清单会让 v6 卡收下模型写的簿册数据
    const guardOptions = { enabledModules: getActiveModules() };
    // 本次状态更新的调用账:API 层重发整次只允许一次,与格式重试叠加最坏 3 次调用
    const run = { attempt: 0, apiCalls: 0, apiRetried: false, meta: null };
    // 本通道的事故都带上管线版本、实际发出的思考参数与结束原因
    const incidentExtra = (extra = {}) => ({
      msg_id: targetMsgId,
      channel: "status",
      directive: !!options?.directive,
      thinking: thinkingLevel,
      sent_thinking: run.meta?.sent_thinking ?? null,
      finish_reason: run.meta?.finish_reason ?? null,
      pipeline: STATUS_PIPELINE,
      ...extra,
    });
    let lastFailure = null;
    let verdict = null;
    let prepared = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      run.attempt = attempt;
      throwIfStatusSyncAborted(signal);
      const attemptMessages =
        attempt === 1
          ? appendUAUATail(messages)
          : appendUAUATail([
              ...messages,
              { role: "user", content: buildRetryNotice(lastFailure) },
            ]);
      const api = await requestStatusCompletion(attemptMessages, {
        signal,
        thinkingLevel,
        run,
        incidentExtra,
      });
      if (!api.ok) {
        showStatusErrorToast(describeStatusApiFailure(api));
        forceRefreshUI();
        sync.result = "api_failed";
        sync.reason = api.cls?.kind ?? "";
        return false; // ❌ 终止:API 失败不写入(已按类别上报)
      }
      run.meta = api.meta;
      const rawResponseText = api.meta.text;
      throwIfStatusSyncAborted(signal);
      const truncated = api.meta.finish_reason === "length";
      if (truncated) {
        // 宽容修复可能把截断的输出修成合法 JSON 照常落盘(末尾字段丢失),只能靠这条事故发现
        reportIncident(
          "status_truncated",
          `[尝试${attempt}/2] 输出达到长度上限`,
          rawResponseText,
          incidentExtra({
            attempt,
            usage: api.meta.usage,
            max_output: getStatusMaxOutput(),
          }),
        );
      }
      // 先剥思考块再判断是否回拼预填;拼了预填解析失败时,再按不拼的原文解读一次
      // (模型先写一段文字再给完整 JSON 时,硬拼预填会拼出永远配不平的括号)
      const cleanedText = stripReasoningBlocks(rawResponseText);
      responseText = reattachPrefill(cleanedText);
      console.log(
        `[记恶 Debug] 📡 副API 原始返回 (Raw${attempt > 1 ? " · 强化重试" : ""}):\n${rawResponseText}`,
      );
      guard = parseAndGuardStatusDelta(responseText, guardOptions);
      if (!guard.ok && responseText !== cleanedText) {
        const alt = parseAndGuardStatusDelta(cleanedText, guardOptions);
        if (alt.ok) {
          guard = alt;
          responseText = cleanedText;
        }
      }
      if (guard.ok) {
        // 写入身份复核:从这里一直到写入都是同步执行(中间没有 await),核对一次即可
        const ctxNow = SillyTavern.getContext();
        verdict = verifyFloorIdentity(floorIdent, ctxNow.chat, ctxNow.chatId, {
          bodyOf: statusBodyFor(targetMsgId),
        });
        if (verdict.verdict === "stale") {
          const requeue = shouldRequeueAfterStale(targetMsgId, verdict, options);
          discardStaleStatusResult(floorIdent, verdict, incidentExtra({ attempt, requeue }));
          forceRefreshUI();
          if (requeue) {
            console.log(
              `[记恶 Status] 🔁 目标楼正文在请求期间变了,按新正文补跑一次 (Msg #${targetMsgId})`,
            );
            // 锁仍在本次手里,这里只是入队:本次结束后由排队补跑执行(沿用本次的管线与所属聊天)
            triggerStatusUpdate(targetMsgId, {
              signal,
              staleRetry: true,
              kind: "stale_retry",
              pipeline: options?.pipeline,
              chatId: options?.chatId,
            });
          }
          sync.result = "stale";
          sync.reason = verdict.reason ?? "";
          return false; // ❌ 终止:结果已不属于当前楼,绝不写入
        }
        prepared = prepareStatusCandidate({
          guard,
          verdict,
          targetMsgId,
          baseStatus,
          message: ctxNow.chat?.[targetMsgId],
        });
        // Zod 失败只有在逐路径回退救不回来时才算整次失败,这时带着出错路径重试一次
        if (prepared.kind === "zod_failed" && prepared.retryable && attempt < 2) {
          const issues = summarizeZodIssues(prepared.issues);
          reportIncident(
            "status_zod",
            `[尝试${attempt}/2] ${prepared.reason},补发一次重试`,
            prepared.errorMessage,
            incidentExtra({ attempt, issues, will_retry: true }),
          );
          lastFailure = { code: "zod", detail: issues };
          prepared = null;
          continue;
        }
        if (attempt > 1)
          console.log("[记恶 Status] ✅ 强化重试成功,本轮状态正常更新");
        break;
      }
      // 截断导致的解析失败按截断措辞:要模型少写,而不只是强调格式
      lastFailure = {
        code: truncated ? "truncated" : guard.code,
        detail: guard.detail,
      };
      reportIncident(
        "status_guard",
        `[尝试${attempt}/2] ${guard.reason}`,
        rawResponseText,
        incidentExtra({
          attempt,
          code: guard.code ?? null,
          // 区分"思考吃光额度":正文为空而思考用量很大
          reasoning_tokens: api.meta.usage?.reasoning_tokens ?? null,
        }),
      );
      if (attempt === 1)
        console.warn("[记恶 Status] 守门拦截,补发一次强化指令重试...");
    }
    // 2-5. 🛡️ 统一守门层已在上方重试循环内执行(空文本/JSON解析/错误体/
    // 类型/空更新 一站式检查);两次尝试都不合法才走下面的失败分支。
    if (!guard || !guard.ok) {
      console.warn(
        `[记恶] ❌ 守门拦截(两次尝试均失败),跳过本轮(旧状态保留): ${guard?.reason}`,
      );
      // 🆕 现场留证(2026-07):原文自动存 localStorage,控制台执行
      // copy(localStorage.getItem('grudge_last_bad_status_raw')) 即可取走排查
      try {
        localStorage.setItem("grudge_last_bad_status_raw", responseText);
        console.error(
          `[记恶 守门现场] 解析失败的副API原文已留存 ↓↓↓\n${responseText}`,
        );
      } catch (e) {
        // 留证失败不影响守门流程
      }
      if (window.toastr) {
        window.toastr.warning(
          `本轮状态更新异常,已跳过(旧状态保留): ${guard.reason}`,
          "记恶 安全中心",
        );
      }
      forceRefreshUI();
      sync.result = "guard_failed";
      sync.reason = guard?.code ?? "";
      return false; // ❌ 终止:非法增量绝不写入
    }

    // 原 swipe 被切走但正文未变:定向写回那一份,当前 swipe 不动
    const moved = verdict?.verdict === "swipe_moved";
    const floorLabel = moved
      ? `#${targetMsgId} 的 swipe ${verdict.swipeId}`
      : `#${targetMsgId}`;
    // 本楼新 $meta = 本楼现有 $meta 上覆盖本次落盘的字段(在写入回调里读实时值)
    const freshMeta = buildStatusMeta({
      bodyHash: floorIdent?.bodyHash ?? null,
      model: run.meta?.model,
      attempts: run.apiCalls,
      formatAttempt: run.attempt,
      finishReason: run.meta?.finish_reason,
      usage: run.meta?.usage,
    });
    const writeOptions = {
      meta: (floorMeta) => mergeStatusMeta(floorMeta, freshMeta),
      incidentModule: "status_exception",
      incidentChannel: "status",
      // 楼层显示模式为"面板"时不再给正文追加旧美化宏标记
      suppressMarker: getPanelModeSafe() === "panel",
    };
    if (moved) sync.swipeId = verdict.swipeId;
    const land = (data, updateType) =>
      moved
        ? writeGrudgeDataToSwipe(targetMsgId, verdict.swipeId, data, writeOptions)
        : saveStatusToMessage(
            targetMsgId,
            { grudge_data: data },
            updateType,
            writeOptions,
          );

    // 空更新:合法但无变更 → 不写入,自动回溯继承旧楼数据
    if (prepared.kind === "noop") {
      console.log(
        "[记恶] ⚠️ 检测到空更新 (No Changes)，保持继承状态，不执行写入。",
      );
      forceRefreshUI(); // 刷新 UI 以去除加载状态
      sync.result = "noop";
      return true; // ✅ 流程结束
    }

    // 🆕 outfit_state 集成(2026-06):本楼服饰tag 与状态更新原子写入,
    // 不再独立后置(避免倒计时/串行锁竞态把服饰tag 覆盖)
    if (prepared.outfitOnly) {
      // 副API 无状态变更,但本轮有 outfit_state → 仍需写服饰tag(基于本楼现有/继承 base,不覆盖本楼已写)
      throwIfStatusSyncAborted(signal);
      if ((await land(prepared.data, "outfit")) === false) {
        showStatusErrorToast("状态写入失败,详见控制台");
        forceRefreshUI();
        sync.result = "exception";
        sync.reason = "write_failed";
        return false;
      }
      console.log(`[记恶 Outfit] 👗 空更新轮,服饰tag 已随状态写入 ${floorLabel}`);
      if (!moved) {
        window.dispatchEvent(
          new CustomEvent("grudge:status_updated", {
            detail: { msgId: targetMsgId, reason: "outfit_state" },
          }),
        );
      }
      sync.result = moved ? "swipe_writeback" : "outfit_only";
      return true;
    }

    // 7. Zod 校验(已随候选一起完成):出错路径已回退为底座值;回退也救不回来才不写入
    if (prepared.kind === "zod_failed") {
      console.error("[记恶] Zod 校验拦截 🛑:", prepared.errorMessage);
      reportIncident(
        "status_zod",
        `${prepared.reason},本轮不写入`,
        prepared.errorMessage,
        incidentExtra({
          issues: summarizeZodIssues(prepared.issues),
          will_retry: false,
        }),
      );
      if (window.toastr) {
        window.toastr.error(
          `状态更新被拦截: ${prepared.errorMessage}`,
          "记恶 安全中心",
        );
      }
      forceRefreshUI();
      sync.result = "zod_failed";
      return false; // ❌ 终止：校验失败不写入
    }
    if (prepared.rollback) {
      const rb = prepared.rollback;
      reportIncident(
        "status_zod",
        `按字段整体回退 ${rb.paths.length} 处为底座值(恢复旧值 ${rb.restored.length},底座无值而删除 ${rb.removed.length}),其余照写`,
        rb.errorMessage,
        incidentExtra({
          issues: summarizeZodIssues(rb.issues),
          paths: rb.paths,
          restored: rb.restored,
          removed: rb.removed,
          rolled_back: rb.paths.length,
        }),
      );
      console.warn(
        `[记恶] Zod 校验未通过的 ${rb.paths.length} 处已回退为底座值: ${rb.paths.join(", ")}`,
      );
      if (window.toastr) {
        window.toastr.warning(
          `状态更新有 ${rb.paths.length} 处字段不合规,已回退为原值,其余照写`,
          "记恶 安全中心",
        );
      }
    }
    console.log("[记恶] Zod 校验通过 ✅");
    showStatusChangeToast(prepared.updates);

    // 只比业务视图且与键序无关($meta 写入时取本楼现有值;Zod 会把未知根挪到已知根之后)
    if (prepared.kind === "unchanged") {
      console.log(
        "[记恶] 🛑 状态数值无实质变化 (Data Unchanged)，跳过写入操作。",
      );
      forceRefreshUI(); // 移除加载动画
      sync.result = "unchanged";
      return true; // 视为成功，但不产生副作用
    }
    // 8. 📝 最终写入 (只有这一行代码会修改数据库)
    throwIfStatusSyncAborted(signal);
    if ((await land(prepared.data, "auto")) === false) {
      showStatusErrorToast("状态写入失败,详见控制台");
      forceRefreshUI();
      sync.result = "exception";
      sync.reason = "write_failed";
      return false;
    }
    if (moved) {
      console.info(
        `[记恶 Status] 原 swipe 已被切走、正文未变,本轮状态定向写回 ${floorLabel}`,
      );
      sync.result = "swipe_writeback";
      return true;
    }

    // 9. 成功后的事件广播
    const event = new CustomEvent("grudge:status_updated", {
      detail: { msgId: targetMsgId },
    });
    window.dispatchEvent(event);
    console.log(`[记恶] Update Complete...`);
    sync.result = "written";
    return true;
  } catch (e) {
    if (isStatusAbortError(e)) {
      console.info(
        isMasterEnabledSafe()
          ? `[记恶 Status] 用户取消状态同步：Msg #${targetMsgId}`
          : `[记恶 Status] 总开关已关闭,本轮状态同步作废不写入：Msg #${targetMsgId}`,
      );
      forceRefreshUI();
      sync.result = "aborted";
      return false;
    }

    // 🔥【关键修复 Q2】异常捕获
    // 副 API 的报错已在调用处分类、上报并返回,走到这里的是本插件内部的意外异常。
    // 只要进入 catch，绝对不执行写入。
    console.error("[记恶] Update failed (Exception):", e);

    // 🩺 异常同样落盘
    reportIncident("status_exception", e?.message || String(e), e?.stack || "", {
      msg_id: targetMsgId,
      channel: "status",
      kind: "internal",
      pipeline: STATUS_PIPELINE,
    });

    showStatusErrorToast("状态更新异常: " + e.message);

    forceRefreshUI();
    sync.result = "exception";
    sync.reason = e?.message || String(e);
    return false; // ❌ 终止：报错不写入
  } finally {
    activeStatusUpdates.delete(targetMsgId);
  }
}

// ---- 状态通道的辅助件(P1 止血)----

// 写入身份与 $meta.body_hash 用的正文形态:与状态提示词里这一楼的清洗一致(去掉渲染标记与
// 行首 >、按状态正则清洗、补回角色档案块)。提示词本来就看不见的部分(补读标签、补读结果等)
// 被后处理改掉不算正文变化;清洗出错时退回只去渲染标记。
export function statusBodyFor(msgId) {
  let regexConfig = {};
  try {
    regexConfig = getStatusSettings().regex_settings || {};
  } catch (e) {}
  const skipRegex = !!regexConfig.skip_layer_zero && Number(msgId) === 0;
  return (text) => {
    try {
      let content = normalizeFloorBody(text).replace(/^[\s\r\n]*>[\s\r\n]*/, "");
      const sheets = content.match(/<chara_sheet\b[^>]*>[\s\S]*?<\/chara_sheet>/g) || [];
      if (!skipRegex) content = applyRegexRules(content, regexConfig.regex_list || []) || "";
      for (const sheet of sheets) {
        if (!content.includes(sheet)) content = content.trim() + "\n\n" + sheet;
      }
      return content.trim();
    } catch (e) {
      return normalizeFloorBody(text);
    }
  };
}

export function captureStatusFloorIdentity(msgId) {
  try {
    const ctx = SillyTavern.getContext();
    return captureFloorIdentity(ctx.chat, ctx.chatId, msgId, { bodyOf: statusBodyFor(msgId) });
  } catch (e) {
    return null;
  }
}

// 正文在请求期间变了(补读续写、别的扩展改写正文等)且本楼仍是最新 AI 楼:按新正文补跑一次。
// 指令与预览不补;补跑那次自己再过期就不再补,防止正文持续变化时反复重发
export function shouldRequeueAfterStale(targetMsgId, verdict, options) {
  if (verdict?.reason !== "body_changed") return false;
  if (options?.directive || options?.preview || options?.staleRetry) return false;
  const latest = getTargetAIFloor();
  return !!latest && latest.message_id === targetMsgId;
}

export function getStatusMaxOutput() {
  try {
    return (
      SillyTavern.getContext().extensionSettings?.grudge_memory_system?.api
        ?.status?.max_output ?? null
    );
  } catch (e) {
    return null;
  }
}

// 思考档位(2026-09 用户拍板默认关):off / low / high / max / default(不发送)。
// 只作用于状态更新这一处(两条管线共用);同走 status 通道的图谱抽取与思考引擎不受影响
export function getThinkingLevel() {
  try {
    return (
      SillyTavern.getContext().extensionSettings?.grudge_memory_system?.status
        ?.api_thinking ?? "off"
    );
  } catch (e) {
    return "off";
  }
}

// 可被 signal 打断的等待
function waitStatusRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createStatusAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createStatusAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// 状态通道的副 API 调用。拿完整返回(正文、结束原因、用量);内容为空不再退回取思维链,
// 空文本交给守门按空内容失败并上报。API 错误按类别处理,整次状态更新只重发一次:
// 400/404/413/422、401/403、402 与业务错误不重发;429 按 Retry-After 退避(最多 5 秒)
// 后重发;5xx、超时、网络错误、响应无法解析等 1 秒后重发。每次失败都写 status_exception,
// 带 HTTP 状态码与类别。返回 {ok:true, meta} 或 {ok:false, err, cls}(已上报)。
export async function requestStatusCompletion(
  attemptMessages,
  { signal, thinkingLevel, run, incidentExtra },
) {
  for (;;) {
    throwIfStatusSyncAborted(signal);
    run.apiCalls++;
    try {
      const res = await generateText(attemptMessages, "status", null, {
        signal,
        thinking: thinkingLevel,
        returnMeta: true,
        reasoningFallback: false,
      });
      const meta = res && typeof res === "object" ? res : { text: res };
      return {
        ok: true,
        meta: { ...meta, text: typeof meta.text === "string" ? meta.text : "" },
      };
    } catch (err) {
      if (isStatusAbortError(err)) throw err;
      const cls = classifyApiError(err);
      const willRetry = cls.retryable && !run.apiRetried;
      const label = API_ERROR_LABELS[cls.kind] || cls.kind;
      const httpPart = cls.status !== null ? ` · HTTP ${cls.status}` : "";
      // 格式尝试总数按调用方的 run.maxAttempts(v7 为 3);v6 不传,仍是 2
      reportIncident(
        "status_exception",
        `[尝试${run.attempt}/${run.maxAttempts ?? 2} · ${label}${httpPart}] ${err?.message || String(err)}`,
        err?.stack || "",
        incidentExtra({
          attempt: run.attempt,
          http_status: cls.status,
          kind: cls.kind,
          will_retry: willRetry,
          wait_ms: willRetry ? cls.waitMs : null,
          sent_thinking: err?.sentThinking ?? null,
          proxy_error: err?.proxyError ?? null,
        }),
      );
      if (!willRetry) return { ok: false, err, cls };
      run.apiRetried = true;
      console.warn(
        `[记恶 Status] 副 API ${label}${httpPart},${cls.waitMs}ms 后重发一次`,
      );
      await waitStatusRetry(cls.waitMs, signal);
    }
  }
}

const STATUS_API_FAILURE_HINTS = Object.freeze({
  auth: ",请检查状态通道的 API Key",
  balance: ",请检查账户余额",
  bad_request: ",请检查模型名与请求参数",
});
export function describeStatusApiFailure({ err, cls }) {
  const label = API_ERROR_LABELS[cls?.kind] || API_ERROR_LABELS.unknown;
  const httpPart = cls?.status !== null && cls?.status !== undefined ? ` HTTP ${cls.status}` : "";
  const hint = STATUS_API_FAILURE_HINTS[cls?.kind] || "";
  return `状态更新失败(${label}${httpPart})${hint}: ${err?.message || err}`;
}

// 过期结果丢弃:同一聊天同一原因 10 分钟内只报一条事故、只弹一次提示,被压下的条数随下一条上报
const STATUS_STALE_MERGE_MS = 10 * 60 * 1000;
const STALE_REASON_TEXT = Object.freeze({
  chat_changed: "聊天已切换",
  floor_missing: "目标楼已不存在",
  body_changed: "目标楼正文已变化",
  swipe_gone: "原 swipe 已不存在",
  swipe_ambiguous: "原 swipe 无法唯一确定",
});
export function discardStaleStatusResult(ident, verdict, extra) {
  const why = STALE_REASON_TEXT[verdict.reason] || verdict.reason;
  console.warn(
    `[记恶 Status] 🛑 本轮状态结果已过期(${why}),丢弃不写 (Msg #${ident?.msgId})`,
  );
  const sent = reportIncidentMerged(
    "status_stale",
    `${ident?.chatId ?? ""}|${verdict.reason}`,
    STATUS_STALE_MERGE_MS,
    `结果已过期,丢弃不写:${why}`,
    "",
    {
      ...extra,
      stale_reason: verdict.reason,
      orig_chat_id: ident?.chatId ?? null,
      orig_swipe_id: ident?.swipeId ?? null,
    },
  );
  if (sent && window.toastr) {
    window.toastr.warning(`本轮状态结果已过期(${why}),已丢弃`, "记恶 安全中心");
  }
}

// Zod 校验;失败时只把出错路径(截到第一个数组下标之前,数组字段整字段)回退为底座值,
// 再校验一次。返回 {ok:true, data, rollback} 或 {ok:false, reason, retryable, issues, errorMessage}。
// 校验脚本自身出错(语法错、没返回 schema)与模型输出无关,不重试。
function validateStatusWithRollback(candidate, base) {
  try {
    return { ok: true, data: validateStatusData(candidate, base), rollback: null };
  } catch (err) {
    const issues = Array.isArray(err?.zodIssues) ? err.zodIssues : [];
    const errorMessage = err?.message || String(err);
    if (!issues.length) {
      return { ok: false, reason: "校验脚本出错", retryable: false, issues, errorMessage };
    }
    const { userName, charName } = getContextData();
    const plan = planZodRollback(issues, { data: candidate, userName, charName });
    if (plan.unlocatable) {
      return { ok: false, reason: "无法定位出错路径", retryable: true, issues, errorMessage };
    }
    const rb = applyZodRollback(candidate, base, plan.paths);
    try {
      const data = validateStatusData(rb.data, base);
      return {
        ok: true,
        data,
        rollback: {
          issues,
          errorMessage,
          paths: plan.paths.map((p) => p.join(".")),
          restored: rb.restored,
          removed: rb.removed,
        },
      };
    } catch (err2) {
      const issues2 = Array.isArray(err2?.zodIssues) && err2.zodIssues.length ? err2.zodIssues : issues;
      return {
        ok: false,
        reason: "回退出错路径后仍未通过",
        retryable: true,
        issues: issues2,
        errorMessage: err2?.message || String(err2),
      };
    }
  }
}

// 由守门通过的增量算出本次要落盘的整份状态。写入底座与服饰tag 取自核对通过的那一份
// swipe:仍是当前 swipe 就照旧读当前楼;原 swipe 被切走就读 swipes[原下标] 的正文与
// variables[原下标] 的状态(没有则用前一楼底座)。全程同步。
// 返回 kind:noop(空更新且无服饰tag)| write | unchanged | zod_failed
function prepareStatusCandidate({ guard, verdict, targetMsgId, baseStatus, message }) {
  const moved = verdict?.verdict === "swipe_moved";
  const outfits = moved
    ? parseOutfitStateBlock(message?.swipes?.[verdict.swipeId])
    : readOutfitsForFloor(targetMsgId);
  // 底座来自 v7 楼时,时效戳存在 $meta.ts 里:先按渲染规则写回字段本身,v6 写出的楼仍是原格式
  // (D5 十 3);纯 v6 数据没有时效表,原样返回
  const writeBase = () => {
    const wb = moved
      ? readSwipeGrudgeData(message, verdict.swipeId) ||
        structuredClone(baseStatus && baseStatus.data ? baseStatus.data : {})
      : resolveWriteBase(targetMsgId, baseStatus);
    const meta = wb?.[META_ROOT];
    if (meta && typeof meta === "object" && meta.ts) {
      return materializeStamps(wb, meta.ts, meta.round, DEFAULT_STAMP_REGISTRY);
    }
    return wb;
  };

  if (guard.isEmpty) {
    if (!outfits) return { kind: "noop" };
    return { kind: "write", outfitOnly: true, data: mergeOutfitTags(writeBase(), outfits) };
  }

  // 6. 准备合并数据(audit 修:优先本楼现有 grudge_data,重复跑同楼不丢本楼已写字段)
  const oldGrudgeData = writeBase();
  const updates = retainCharactersOnDelete(guard.updates, oldGrudgeData);
  let candidateData = deepMergeUpdates(structuredClone(oldGrudgeData), updates);

  // 🆕 落地清污(2026-06):老状态里若残留 Thinking/JSON/world 等噪音或
  // 误名顶层(守门层加固前混入的),随本次成功更新归一/洗掉 —— 比如历史
  // world 键的内容会被并入 世界(新值覆盖旧),不丢数据。
  // 必须走 landing 模式:整份状态里的 $meta 与所有模块根(含未启用的)都要保留。
  candidateData = normalizeRootKeys(candidateData, { mode: "landing" });

  // 🆕 服饰tag 与状态原子合并(本楼 outfit_state)
  candidateData = mergeOutfitTags(candidateData, outfits);

  // 7. Zod 校验
  // $meta 不交给 Zod:卡上自定义的 schema 不是 passthrough 时会剥掉它,strict 时会直接报错
  const heldMeta = candidateData?.[META_ROOT];
  if (heldMeta !== undefined) {
    candidateData = { ...candidateData };
    delete candidateData[META_ROOT];
  }
  const zod = validateStatusWithRollback(candidateData, oldGrudgeData);
  if (!zod.ok) return { kind: "zod_failed", ...zod };
  const data = zod.data;
  if (heldMeta !== undefined && data && typeof data === "object") {
    data[META_ROOT] = heldMeta;
  }
  return {
    kind: isSameStatusView(data, oldGrudgeData) ? "unchanged" : "write",
    data,
    updates,
    rollback: zod.rollback,
  };
}

// 定向写回指定 swipe 的 message 变量。酒馆助手的接口只写当前 swipe,这里直接写
// chat[msgId].variables[swipeId](存储形态与酒馆助手一致)再保存聊天。该 swipe 不在屏上,
// 宏与世界书只读当前 swipe,所以不重绘、不同步世界书;{{GRUDGE_STATUS}} 标记直接补在
// swipes[swipeId] 的正文末尾,切回这份 swipe 时状态栏照常渲染。
// $meta 收口规则与 saveStatusToMessage 相同(options.meta);失败按 options.incidentModule 上报。
export async function writeGrudgeDataToSwipe(msgId, swipeId, grudgeData, options = {}) {
  const fail = (reason, raw = "") => {
    console.error(`[记恶 Status] 定向写回失败(#${msgId} swipe ${swipeId}): ${reason}`);
    if (options?.incidentModule) {
      reportIncident(options.incidentModule, `定向写回失败:${reason}`, raw, {
        msg_id: msgId ?? null,
        channel: options.incidentChannel || "status",
        swipe_id: swipeId,
        pipeline: STATUS_PIPELINE,
      });
    }
    return false;
  };
  const ctx = SillyTavern.getContext();
  const m = ctx.chat?.[msgId];
  if (!m || typeof m !== "object" || m.is_user) return fail("楼层不存在或是 user 楼");
  if (
    !Number.isInteger(swipeId) ||
    swipeId < 0 ||
    !Array.isArray(m.swipes) ||
    swipeId >= m.swipes.length
  ) {
    return fail("swipe 下标无效");
  }
  if (!grudgeData || typeof grudgeData !== "object" || Array.isArray(grudgeData)) {
    return fail("数据不是对象");
  }
  const vars = ensureSwipeVariables(m, swipeId);
  const cur =
    vars[swipeId] && typeof vars[swipeId] === "object" && !Array.isArray(vars[swipeId])
      ? vars[swipeId]
      : {};
  vars[swipeId] = {
    ...cur,
    grudge_data: withFloorMeta(grudgeData, cur.grudge_data, { meta: options?.meta }),
  };
  // 渲染标记格式与 saveStatusToMessage 相同;写入身份比对会先去掉它。
  // options.suppressMarker(楼层显示模式为"面板")时不补标记
  const tag = `{{GRUDGE_STATUS::${msgId}}}`;
  const body = typeof m.swipes[swipeId] === "string" ? m.swipes[swipeId] : "";
  if (!options?.suppressMarker && !body.includes(tag)) {
    m.swipes[swipeId] = body.replace(/\{\{GRUDGE_STATUS::\d+\}\}/g, "").trimEnd() + `\n\n${tag}`;
  }
  // 右划生成进行中(swipe_id 指向还没开格的新下标)不保存:ST 的 swipe() 为防越界的
  // swipe_id 落盘专门取消了防抖保存;回复落地后 ST 自己保存,内存里这份会一并写盘
  const pendingSwipe = Number(m.swipe_id) >= m.swipes.length;
  if (!pendingSwipe) {
    try {
      await ctx.saveChat?.();
    } catch (e) {
      // 内存里已写入,下次保存聊天时会一并落盘
      fail("已写入内存,保存聊天出错", e?.stack || String(e));
    }
  }
  window.dispatchEvent(
    new CustomEvent("grudge:status_updated", {
      detail: { msgId, swipeId, reason: "swipe_writeback" },
    }),
  );
  return true;
}

// 删 swipe 快速对齐(ST 1.19 的 message_swipe_deleted,载荷 {messageId, swipeId, newSwipeId}):
// ST 只删 swipes / swipe_info,不动按 swipe 分份存的 message 变量,被删下标之后的每一份都会
// 错位到别的 swipe 上。酒馆助手与提示词模板虽注册了处理器,但载荷形态对不上,实际什么都
// 不做。这里删掉被删那一份,每次对齐写一条审计事故;这会连带挪动其他扩展存在同一份里的
// 数据,正是它们各自处理器的本意。不能在这里保存聊天:ST 与分支预览器在事件之后自己保存,
// 分支预览器保存时撞上正在进行的保存会把整条消息回滚。
const SWIPE_ALIGN_MARKS = new WeakMap();
export function alignSwipeVariablesOnDelete(payload, legacySwipeId) {
  try {
    const isObj = !!payload && typeof payload === "object";
    const messageId = Number(isObj ? payload.messageId : payload);
    const swipeId = Number(isObj ? payload.swipeId : legacySwipeId);
    if (!Number.isInteger(messageId) || !Number.isInteger(swipeId)) return null;
    const m = SillyTavern.getContext().chat?.[messageId];
    const res = alignSwipeVariables(m, swipeId, SWIPE_ALIGN_MARKS, {
      bodyOf: statusBodyFor(messageId),
    });
    const extra = {
      msg_id: messageId,
      swipe_id: swipeId,
      new_swipe_id: isObj ? payload.newSwipeId ?? null : null,
      swipes_len_after: Array.isArray(m?.swipes) ? m.swipes.length : null,
      // 两条管线共用的处理器:记本卡实际管线
      pipeline: resolveStatusPipeline(),
    };
    if (res.action === "spliced") {
      reportIncident(
        "status_swipe_align",
        `删 swipe #${swipeId} 后同步删掉对应的一份 message 变量`,
        "",
        {
          ...extra,
          vars_len_before: res.varsLenBefore,
          vars_len_after: res.varsLenAfter,
          had_grudge_data: res.hadGrudgeData,
        },
      );
      console.log(
        `[记恶 Status] 🧹 楼层 #${messageId} 删掉 swipe #${swipeId},message 变量已同步对齐`,
      );
      // 等 ST 切完显示的 swipe 再刷新面板
      setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent("grudge:status_updated", {
            detail: { msgId: messageId, reason: "swipe_deleted" },
          }),
        );
      }, 300);
    } else if (res.action === "object_form") {
      reportIncident(
        "status_swipe_align",
        "message 变量是普通对象形态,未做对齐",
        "",
        extra,
      );
    } else if (res.why === "aligned_by_other") {
      // 说明别的扩展的同类处理器已经生效,这里的对齐可以考虑下线
      reportIncident(
        "status_swipe_align",
        `删 swipe #${swipeId} 后对应的一份已被别的处理器删过,跳过`,
        "",
        extra,
      );
    } else {
      console.log(`[记恶 Status] 删 swipe 对齐跳过 (#${messageId} swipe ${swipeId}): ${res.why}`);
    }
    return res;
  } catch (e) {
    console.warn("[记恶 Status] 删 swipe 对齐出错:", e);
    return null;
  }
}

/**
 * 【UI 专用】手动同步触发器
 * 逻辑：找到当前最新楼层，强制执行一次 update
 */
export async function triggerManualSync(options = {}) {
  // 🔴 总开关(上游新悬浮按钮的手动路径也统一熔断,给可见反馈)
  if (!isMasterEnabledSafe()) {
    if (window.toastr) toastr.warning("总开关已关闭,状态同步不可用", "记恶");
    return false;
  }
  const { signal } = options || {};
  const targetMsg = getTargetAIFloor();

  if (!targetMsg) {
    if (window.toastr) window.toastr.warning("未找到有效的 AI 回复，无法同步");
    return false;
  }

  const targetId = targetMsg.message_id;
  if (signal?.aborted) return false;

  if (window.toastr)
    window.toastr.info(`正在同步第 ${targetId} 楼的状态…`, "记恶");

  return await triggerStatusUpdate(targetId, { signal, kind: "manual" });
}

/**
 * 🆕【UI 专用】操作者指令改写(2026-08):走完整状态管线(副API→UAUA→
 * 守门→合并→落盘→世界书同步),但以给定指令为唯一依据,不从楼层剧情提取。
 * 写入目标 = 最新 AI 楼(与手动同步一致,每楼快照体系不破,可用楼层管理器回滚)。
 */
export async function triggerDirectiveUpdate(directiveText, options = {}) {
  if (!isMasterEnabledSafe()) {
    if (window.toastr) toastr.warning("总开关已关闭,指令改写不可用", "记恶");
    return false;
  }
  const directive = String(directiveText || "").trim();
  if (!directive) {
    if (window.toastr) toastr.warning("指令为空");
    return false;
  }
  // 指令预览(D0 三 乙 4):v7 卡在串行锁内调 runner.runDirectivePreview,只出预览与令牌、不写入,
  // 确认后由调用方 commitPreviewToken;锁被占返回 busy。返回 PreviewResult。
  // v6 没有"只预览不写"的指令流程,预览请求直接返回 not_v7,绝不在用户确认前写楼
  if (options?.preview) {
    if (resolveStatusPipeline() !== "v7") {
      return { ok: false, code: "not_v7", reason: "本卡不是 v7", token: null, preview: null };
    }
    const runner = await getV7Runner();
    if (!runner) {
      return { ok: false, code: "engine_error", reason: "v7 内核加载失败", token: null, preview: null };
    }
    return runLockedPreview(({ lockToken }) =>
      runner.runDirectivePreview({ text: directive, signal: options.signal ?? null, lockToken }),
    );
  }
  const targetMsg = getTargetAIFloor();
  if (!targetMsg) {
    if (window.toastr)
      window.toastr.warning("未找到有效的 AI 回复,无法执行指令");
    return false;
  }
  if (window.toastr)
    window.toastr.info(
      `正在执行操作者指令... (写入 #${targetMsg.message_id})`,
      "记恶 状态",
    );
  return await triggerStatusUpdate(targetMsg.message_id, {
    ...options,
    directive,
  });
}

// ==========================================
// 辅助功能
// ==========================================

export function getContext() {
  return SillyTavern.getContext();
}

export async function saveSettingsToCharacterCard(keyOrObj, data = null) {
  const context = getContext();
  const characterId = context.characterId;

  if (characterId === undefined || characterId === null) {
    if (window.toastr) toastr.warning("未检测到当前角色，无法保存到角色卡。");
    return false;
  }

  try {
    // 如果传入的是对象（批量保存模式）
    if (typeof keyOrObj === "object" && keyOrObj !== null) {
      for (const [k, v] of Object.entries(keyOrObj)) {
        await context.writeExtensionField(characterId, k, v);
      }
    } else {
      // 如果传入的是单个 Key（兼容旧模式）
      await context.writeExtensionField(characterId, keyOrObj, data);
    }

    if (window.toastr) toastr.success("配置已成功保存到角色卡！");
    return true;
  } catch (e) {
    console.error("Save to card failed:", e);
    return false;
  }
}

export function getSettingsFromCharacterCard(key) {
  const context = getContext();
  const characterId = context.characterId;
  if (characterId === undefined || characterId === null) return null;
  const character = context.characters[characterId];
  return character.data?.extensions?.[key] || null;
}

// 防线检查
// status_logic.js

// 确保在文件顶部导入了获取设置的函数
// import { getStatusSettings } from "./status_logic.js";
// (如果都在同一个文件里就不需要 import)

export function checkReplyIntegrity(content) {
  // 1. 基础防空检查 (放宽到长度 1，避免拦截单个 emoji 回复)
  if (!content || content.trim().length < 1) {
    console.warn("[记恶 Defense] ⛔ 拦截：回复内容为空");
    return false;
  }

  const trimmedContent = content.trim();

  // ============================================================
  // A. 默认检测规则 (硬编码部分 - 你的原始列表)
  // ============================================================
  const defaultPunctuation = /[.!?。"”…—~>）\]\}＊*`]$/;
  if (defaultPunctuation.test(trimmedContent)) {
    return true; // 默认通过
  }

  // ============================================================
  // B. 自定义多符号检测规则 (UI 设置部分)
  // ============================================================
  const settings = getStatusSettings();
  const customStopRaw = settings.update_management?.stop_sequence || "";

  if (customStopRaw && customStopRaw.trim().length > 0) {
    // 1. 按逗号切割 (支持英文逗号 "," 和 中文逗号 "，")
    const customList = customStopRaw.split(/[,，]/);

    // 2. 遍历检查每一个自定义符号
    for (const item of customList) {
      const symbol = item.trim(); // 去除符号前后的空格

      // 跳过空项 (例如用户输入了 "a, ,b")
      if (!symbol) continue;

      // 3. 核心比对：检查回复是否以该符号结尾
      // 使用 endsWith 是最安全的，因为它不涉及正则转义问题
      if (trimmedContent.endsWith(symbol)) {
        // console.log(`[记恶 Defense] ✅ 通过自定义符号放行: [${symbol}]`);
        return true; // 只要匹配中一个，立即放行
      }
    }
  }

  // ============================================================
  // C. 均未通过 -> 拦截
  // ============================================================
  const lastChar = trimmedContent.slice(-1); // 获取最后一个字符用于日志
  console.warn(
    `[记恶 Defense] ⛔ 拦截：回复似乎被截断。结尾字符: [${lastChar}] (未匹配默认或自定义规则)`,
  );
  return false;
}

// status_logic.js -> saveStatusToMessage

// options.meta:要给本楼写的新 $meta(值或函数,见 withFloorMeta)。不传时一律保留本楼现有 $meta。
// options.incidentModule / incidentChannel:失败分支按调用方给的模块上报(状态更新落盘报
// status_exception,GC 写回报 status_gc);不给就只打日志。
// options.reattachRoots:这些根一律从本楼实时变量挂回,本楼没有就取前一楼底座的;两边都没有时保留
// 调用方数据里的(v6 卡上 GC 写回与开场白预设不会抹掉 v7 期间留下的模块数据,D6 四 1)。
// options.suppressMarker:为真时不在正文末尾追加 {{GRUDGE_STATUS::n}}、不为标记重绘。v6 调用方不传时行为不变。
// 返回 true 表示变量已写入(之后的标记、重绘、世界书同步出错也算写入,另行上报),false 表示没写成。
export async function saveStatusToMessage(
  msgId,
  fullStatusData,
  updateType = "auto",
  options = {},
) {
  const reportSaveFailure = (reason, raw = "", extra = null) => {
    if (!options?.incidentModule) return;
    reportIncident(options.incidentModule, reason, raw, {
      msg_id: msgId ?? null,
      channel: options.incidentChannel || "status",
      update_type: updateType,
      pipeline: STATUS_PIPELINE,
      ...(extra || {}),
    });
  };
  if (msgId === undefined || msgId === null) {
    console.error("[记恶 Debug] ❌ 写入失败：楼层 ID 无效 (undefined/null)");
    reportSaveFailure("写入失败:楼层 ID 无效");
    return false;
  }
  /*console.group(`[记恶 Trace] 正在尝试写入楼层 #${msgId}`);
  console.log("写入源 (updateType):", updateType);
  console.log("调用堆栈:", new Error().stack); // 🔥 这行代码会告诉你到底是谁调用的
  console.groupEnd();*/
  console.log(`[记恶 Debug] 💾 准备写入状态到楼层 #${msgId}`);
  if (window.TavernHelper) {
    try {
      // 1. 获取聊天记录
      const msgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
        include_swipes: false,
      });

      // 2. 找到目标消息
      const targetMsg = msgs.find(
        (m) => String(m.message_id) === String(msgId),
      );

      // 3. 【绝对防御】User 楼层禁写锁
      if (targetMsg) {
        const context = SillyTavern.getContext();
        const currentUserName = context.userName;

        // 判定是否为 User (名字匹配、Role匹配、is_user标志)
        const isUser =
          targetMsg.is_user === true ||
          targetMsg.role === "user" ||
          (targetMsg.name && targetMsg.name === currentUserName) ||
          (targetMsg.name && String(targetMsg.name).toLowerCase() === "you") || // 增加对 "You" 的检查
          (targetMsg.name && targetMsg.name === "User");

        if (isUser) {
          console.error(
            `[记恶 Security] 🛑 严重拦截：阻止了向 User 楼层 (#${msgId}) 写入变量！来源: ${updateType}`,
          );
          try {
            const dirtyVars = window.TavernHelper.getVariables({
              type: "message",
              message_id: msgId,
            });
            if (dirtyVars && dirtyVars.grudge_data) {
              console.warn(
                "[记恶 Security] 🚔 顺手牵羊：发现 User 楼层已有脏数据，正在没收...",
              );
              const clean = { ...dirtyVars };
              delete clean.grudge_data;
              window.TavernHelper.deleteVariable("grudge_data", {
                type: "message",
                message_id: msgId,
              });
            }
          } catch (e) {}
          // 可以在这里加个 toastr 提示调试
          // if (window.toastr) window.toastr.warning(`记恶拦截：试图写入User层 #${msgId}`);
          reportSaveFailure("写入被拦截:目标是 user 楼");
          return false;
        }
      }
    } catch (e) {
      // 这里的 catch 必须紧跟在 try 的 } 后面，不能有任何其他代码隔开
      console.warn("[记恶 Security] 安全检查时发生异常 (非致命):", e);
    }
  }

  if (!fullStatusData) {
    console.warn("[记恶 Debug] ❌ 数据为空，取消写入");
    reportSaveFailure("写入失败:数据为空");
    return false;
  }
  // ============================================================
  // 🔥 新增步骤 A: 在写入前，先获取旧数据 (作为快照)
  // ============================================================
  let oldGrudgeData = {};
  try {
    const oldVars = window.TavernHelper.getVariables({
      type: "message",
      message_id: msgId,
    });
    // 确保深拷贝，防止引用被后续操作修改
    if (oldVars && oldVars.grudge_data) {
      oldGrudgeData = JSON.parse(JSON.stringify(oldVars.grudge_data));
    }
  } catch (e) {
    console.warn("[记恶] 获取旧数据失败，将视为第一次初始化", e);
  }
  // 要挂回的根:本楼实时变量没有时的后备取前一楼底座(写入前取好,回调里不再读别的楼)
  const reattachRoots = Array.isArray(options?.reattachRoots)
    ? options.reattachRoots.filter((r) => typeof r === "string" && r)
    : [];
  let reattachFallback = null;
  if (reattachRoots.length) {
    try {
      reattachFallback = findBaseStatus(msgId).data || null;
    } catch (e) {
      reattachFallback = null;
    }
  }
  // ============================================================
  let writtenGrudgeData;
  let variablesWritten = false;
  try {
    // 1. 保存变量 (使用 variables.d.ts 中的 replaceVariables)
    // 注意：replaceVariables 在接口定义中返回 void (同步)，不需要 await，但加了也没事
    await window.TavernHelper.updateVariablesWith(
      (variables) => {
        // Object.assign 整体覆盖 grudge_data 等顶层键(候选数据已是完整状态),
        // 不删除 variables 里的其它键、也不做 grudge_data 内部 key 级删除。
        if (fullStatusData && typeof fullStatusData === "object") {
          const payload = { ...fullStatusData };
          // $meta 收口:所有整块写回都经过这里。调用方数据可能继承自前一楼,或来自
          // 不含 $meta 的面板视图,一律换成本楼现有的 $meta(或 options.meta)。
          // 本楼 $meta 必须从回调参数读(该楼当前 swipe 的实时克隆),不用上面预读的
          // oldGrudgeData,避免与并发写入竞态。
          const next = payload.grudge_data;
          if (next && typeof next === "object" && !Array.isArray(next)) {
            payload.grudge_data = withFloorMeta(next, variables?.grudge_data, {
              meta: options?.meta,
            });
            if (reattachRoots.length) {
              payload.grudge_data = reattachStatusRoots(
                payload.grudge_data,
                variables?.grudge_data,
                reattachFallback,
                reattachRoots,
              );
            }
          }
          writtenGrudgeData = payload.grudge_data;
          Object.assign(variables, payload);
        }
        return variables;
      },
      {
        type: "message",
        message_id: msgId,
      },
    );
    variablesWritten = true;
    console.log(`[记恶 Debug] ✅ 变量已保存到 Variable Manager`);
    // ============================================================
    // 🔥 新增步骤 B: 写入成功后，广播事件
    // ============================================================
    try {
      // 1. 从官方接口获取 eventSource
      const context = SillyTavern.getContext();
      const targetEventSource = context.eventSource;

      if (targetEventSource) {
        const newGrudgeData =
          writtenGrudgeData || fullStatusData.grudge_data || fullStatusData;

        // 2. 发射事件
        // 注意：官方文档推荐用 await，但这里我们不想阻塞主流程，直接调用即可
        targetEventSource.emit("GRUDGE_VARIABLE_UPDATE_ENDED", {
          type: updateType, // 🟢 修改 2: 这里使用传入的参数，不再写死 "auto"
          messageId: msgId,
          oldData: oldGrudgeData,
          newData: newGrudgeData,
          timestamp: Date.now(),
        });
        console.log("[记恶] 📡 已成功广播事件: GRUDGE_VARIABLE_UPDATE_ENDED");
      } else {
        console.warn(
          "[记恶] ⚠️ 依然找不到 eventSource，请检查 SillyTavern 版本",
        );
      }
    } catch (e) {
      console.warn("[记恶] 广播过程出错:", e);
    }
    // ============================================================
    // 2. 写入占位符到消息内容(楼层显示模式为"面板"时不追加:旧美化宏此时返回空,重绘也没有意义)
    const suppressMarker = !!options?.suppressMarker;
    let targetMsgs = suppressMarker ? [] : window.TavernHelper.getChatMessages(msgId);

    // 容错：如果按 ID 没拿到，尝试通过上下文刷新再找一次 (应对 Swipe 边缘情况)
    if (!suppressMarker && (!targetMsgs || targetMsgs.length === 0)) {
      console.warn(
        `[记恶 Debug] ⚠️ 初次未找到消息 #${msgId}，尝试通过上下文刷新...`,
      );
      const ctx = SillyTavern.getContext();
      if (ctx.chat) {
        const found = ctx.chat.find((m) => m.message_id === msgId);
        if (found) targetMsgs = [found];
      }
    }

    if (targetMsgs && targetMsgs.length > 0) {
      // 根据 chat_message.d.ts，字段名是 message
      let originalContent = targetMsgs[0].message || "";
      const MACRO_TAG = `\n\n{{GRUDGE_STATUS::${msgId}}}`;

      // 1. 构建期望的新文本 (先清理旧Tag，再追加新Tag)
      let cleanContent = originalContent
        .replace(/{{GRUDGE_STATUS::\d+}}/g, "")
        .trimEnd();
      let newContent = cleanContent + MACRO_TAG;

      // 2. 核心判断：文本是否真的变了？
      // 如果 Tag 本来就在，newContent 会等于 originalContent
      if (newContent !== originalContent) {
        console.log(`[记恶 Debug] 📝 内容有变化，执行文本更新...`);
        // 情况 A: 文本变了 (Tag 不存在或位置不对)，需要写入 message
        await window.TavernHelper.setChatMessages([
          {
            message_id: msgId,
            message: newContent,
          },
        ]); // refresh 默认为 'affected'
      } else {
        console.log(
          `[记恶 Debug] 🔄 内容无变化，执行强制重绘 (Variables Changed)...`,
        );
        // 情况 B: 文本没变 (Tag 已存在)，但变量变了。
        // 根据接口文档：仅传递 message_id 即可触发重绘 (Re-render)
        // 不要传 message 字段，否则可能会因为“内容相同”而被内部跳过
        await window.TavernHelper.setChatMessages([
          {
            message_id: msgId,
          },
        ]);
      }

      console.log(`[记恶 Debug] ✅ 消息 UI 刷新指令已发送`);
    } else if (!suppressMarker) {
      console.error(
        `[记恶 Debug] ❌ 严重错误: 无法在聊天记录中找到楼层 #${msgId}，Tag 写入失败！`,
      );
      reportSaveFailure("变量已写入,但找不到楼层,渲染标记未写入");
    }

    // 3. 同步世界书
    await syncStatusToWorldBook(null, true);
  } catch (e) {
    console.error("[记恶 Debug] 💥 写入过程发生异常:", e);
    reportSaveFailure(
      variablesWritten
        ? "变量已写入,之后的标记/重绘/世界书同步出错"
        : "变量写入失败",
      e?.stack || String(e),
      { error: e?.message || String(e), variables_written: variablesWritten },
    );
    return variablesWritten;
  }
  return true;
}

export async function syncStatusToWorldBook(
  explicitSettings = null,
  forceCreate = false,
) {
  // 总开关关闭时不碰世界书条目:关闭时已把条目禁用并快照,重新打开时按快照恢复
  if (!isMasterEnabledSafe()) return;
  const settings = explicitSettings || getStatusSettings();
  const injectConfig = settings.injection_settings || {};

  const context = SillyTavern.getContext();
  if (!context.chatId) return;

  // 🆕 内置注入开关(2026-06):enabled=false 时禁用 [grudge_status] 世界书条目
  // 并退出。供用户改用"预设锚点"方案:在提示词管理器自建条目写
  // {{GRUDGE_BASE_STATUS}}(全局宏,任意位置可展开),自由拖动排序;
  // 此时关掉内置注入避免状态块双注入。
  if (injectConfig.enabled === false) {
    try {
      const wbNameOff = await safeGetChatWorldbookName();
      if (wbNameOff) {
        const entriesOff = await window.TavernHelper.getWorldbook(wbNameOff);
        const target = (entriesOff || []).find(
          (e) => e.name === "[grudge_status]",
        );
        if (target && target.enabled) {
          await window.TavernHelper.updateWorldbookWith(
            wbNameOff,
            (entries) => {
              const e = entries.find((x) => x.name === "[grudge_status]");
              if (e) e.enabled = false;
              return entries;
            },
          );
          console.log("[记恶] 内置状态注入已关闭([grudge_status] 条目禁用)");
        }
      }
    } catch (e) {
      console.warn("[记恶] 禁用状态注入条目失败:", e);
    }
    return;
  }

  // 条目内容由酒馆助手原生宏展开,过滤不到系统根:整块取 grudge_data 的写法统一换成
  // {{GRUDGE_BASE_STATUS}}(见 sanitizeStatusTemplate)
  const finalContent = sanitizeStatusTemplate(
    injectConfig.template || "{{GRUDGE_BASE_STATUS}}",
  );

  let wbName = await safeGetChatWorldbookName();
  if (!wbName) {
    // 【核心修改点】
    // 如果没有绑定世界书，且 forceCreate 为 false，则直接“懒惰退出”
    if (!forceCreate) {
      console.log("[记恶] 世界书尚未建立，且非强制写入模式，跳过状态注入。");
      return;
    }

    // 只有 forceCreate 为 true 时，才执行创建
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      context.chatId.replace(/\.(json|jsonl)$/i, ""),
    );
  }

  // 🆕 position 映射(2026-06):UI 存短名(before_char/after_char),世界书 API
  // 要全名枚举。此前直接透传短名是非法值(at_depth 恰好同名所以默认档没炸)。
  const posMap = {
    at_depth: "at_depth",
    before_char: "before_character_definition",
    after_char: "after_character_definition",
    before_character_definition: "before_character_definition",
    after_character_definition: "after_character_definition",
  };

  const entryData = {
    keys: ["grudge_status", "status_injection"],
    content: finalContent,
    name: "[grudge_status]",
    enabled: settings.status_enabled !== false,
    strategy: { type: "constant" },
    position: {
      type: posMap[injectConfig.position] || "at_depth",
      depth: injectConfig.depth ?? 1,
      order: injectConfig.order ?? 100,
    },
    role:
      injectConfig.role === "user"
        ? 1
        : injectConfig.role === "assistant"
          ? 2
          : 0,
  };

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const existing = entries.find((e) => e.name === "[grudge_status]");

  if (existing) {
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      const e = entries.find((x) => x.uid === existing.uid);
      if (e) Object.assign(e, entryData);
      return entries;
    });
  } else {
    await window.TavernHelper.createWorldbookEntries(wbName, [entryData]);
  }
}

/**
 * 同步当前聊天世界书中状态注入条目的启用状态。
 * 只修改已有的 [grudge_status]，不创建世界书或条目。
 */
export async function syncStatusWorldbookEntryEnabled(isEnabled) {
  if (!window.TavernHelper) return false;

  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return false;

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const targetEntry = entries.find((item) => item.name === "[grudge_status]");
  if (!targetEntry) return false;
  if (targetEntry.enabled === isEnabled) return true;

  const updatedEntries = await window.TavernHelper.updateWorldbookWith(
    wbName,
    (entries) => {
      const entry = entries.find((item) => item.uid === targetEntry.uid);
      if (entry) {
        entry.enabled = isEnabled;
      }
      return entries;
    },
    { render: "immediate" },
  );

  const updatedEntry = updatedEntries.find(
    (item) => item.uid === targetEntry.uid,
  );
  if (!updatedEntry || updatedEntry.enabled !== isEnabled) {
    throw new Error(
      `世界书 [${wbName}] 的 [grudge_status] 条目未能立即切换为 ${isEnabled}`,
    );
  }

  console.log(
    `[记恶 Status] 当前聊天 [grudge_status] 条目已${isEnabled ? "启用" : "禁用"}`,
  );
  return true;
}

export async function previewStatusPayload() {
  const contextData = getContextData();

  // 🌟 核心修复：使用统一的寻址函数，确保预览和实际发送的目标锚点完全一致
  const targetMsg = getTargetAIFloor();

  if (!targetMsg) throw new Error("未找到有效的 AI 楼层，无法生成预览");

  const settings = getStatusSettings();

  const { messages, incResult, baseStatus } = await constructStatusPrompt(
    settings,
    contextData,
    targetMsg.message_id,
  );

  return {
    incremental: incResult,
    messages: messages,
    sourceFloorId: baseStatus.id !== -1 ? baseStatus.id : "Initial (None)",
  };
}

// ==========================================
// 自动化处理
// ==========================================
// 倒计时改由 status_countdown 控制器承担(两条管线共用,D5 七 5):目标楼号、消息对象、聊天与原格
// 由控制器保存,到点前核对(切聊天静默取消、楼被删取消、用户切到别的回复时按 send_date 定向原格);
// 悬浮窗是订阅倒计时事件的视图(外观沿用原 #grudge-status-countdown)。
// silent 为假表示用户取消(跳过本轮):记进跳过记录,取消回调里刷新设置页状态面板
export function cancelStatusTimer(silent = false) {
  statusCountdown.cancelCountdown({
    silent: !!silent,
    byUser: !silent,
    reason: silent ? "restart" : "user",
  });
}

// 🔴 总开关直读(与 utils.isMasterEnabled 同语义;本文件独立小函数,不动长 import 块)
function isMasterEnabledSafe() {
  try {
    const root =
      SillyTavern.getContext().extensionSettings?.grudge_memory_system;
    return !root || root.master_enabled !== false;
  } catch (e) {
    return true;
  }
}

// 悬浮倒计时:显示位置为"悬浮"或"两者"时显示;楼层显示为旧宏(没有面板承载内嵌倒计时环)时也显示。
// mountFloatingCountdown 自身幂等,每次开倒计时前调一次即可
function ensureFloatingCountdown() {
  try {
    statusCountdown.mountFloatingCountdown({
      shouldShow: () => {
        try {
          const ps = getPanelSettings();
          return ps.countdown_display !== "inline" || ps.mode === "legacy";
        } catch (e) {
          return true;
        }
      },
    });
  } catch (e) {
    console.warn("[记恶] 悬浮倒计时挂载失败:", e);
  }
}

// 倒计时被取消的收尾:用户取消(非静默)时沿用原行为,刷新设置页状态面板
function onCountdownCancelled({ silent } = {}) {
  if (silent || !window.$) return;
  setTimeout(() => {
    $("#btn-refresh-status").trigger("click");
    console.log("[记恶] 🛑 用户取消更新，已自动触发面板刷新");
  }, 50);
}

// 生成结束后的状态更新入口。开出倒计时、占上串行锁或排进队列即完成交接,交接后(以及所有早退)
// 在同步段内清除 armed 令牌(D5 七 1 (b));之后的忙碌状态由倒计时、锁与队列本身表达
export async function handleStatusUpdate() {
  let pending = null;
  try {
    pending = startStatusUpdateFlow();
  } finally {
    disarmStatusSync();
  }
  if (pending) await pending;
}

// 同步段:返回立即执行的那次更新的 Promise,开了倒计时或早退时返回 null
function startStatusUpdateFlow() {
  // 🔴 总开关
  if (!isMasterEnabledSafe()) return null;

  // 1. 清理旧状态
  cancelStatusTimer(true);

  // 2. 获取最新消息
  const msgs = window.TavernHelper.getChatMessages(-1);
  if (!msgs || msgs.length === 0) return null;
  const lastMsg = msgs[0];
  const settings = getStatusSettings();

  // 3. 基础检查：开关是否开启、是否是 AI 消息等
  if (!settings.status_enabled) return null;

  // 获取当前用户名，防止 is_user 字段缺失导致的误判
  const context = SillyTavern.getContext();
  const currentUserName = context.userName;

  // 综合判定：只要满足其中一条，就认为是 User 消息
  const isUser =
    lastMsg.is_user === true ||
    lastMsg.role === "user" ||
    (lastMsg.name && lastMsg.name === currentUserName) ||
    (lastMsg.name && String(lastMsg.name).toLowerCase() === "you");

  if (isUser) {
    console.warn(
      "[记恶 Security] 🛑 拦截：最新楼层被判定为 User，停止状态更新。",
    );
    return null; // ⛔ 绝对终止
  }

  // 检查回复完整性 (你的防线函数)
  if (!checkReplyIntegrity(lastMsg.message || "")) {
    return null;
  }

  if (window.dispatchEvent) {
    window.dispatchEvent(
      new CustomEvent("grudge:status_updated", {
        detail: { reason: "check_visibility" },
      }),
    );
  }

  const msgId = Number(lastMsg.message_id);
  const chat = Array.isArray(context.chat) ? context.chat : [];
  const msgRef = chat[msgId] && typeof chat[msgId] === "object" ? chat[msgId] : null;
  const chatId = context.chatId ?? null;

  // 4. 读取面板设置:开启时走倒计时,关闭时立即执行
  const updateConfig = settings.update_management || {};
  const isPanelEnabled = updateConfig.panel_enabled === true;

  if (isPanelEnabled) {
    const swipeId = msgRef ? currentSwipeId(msgRef) : null;
    const sendDate = msgRef ? slotSendDate(msgRef, swipeId) || null : null;
    let floorFp = null;
    try {
      floorFp = msgRef ? floorFingerprint(chat, msgId, swipeId, statusClsOpts()) || null : null;
    } catch (e) {
      floorFp = null;
    }
    ensureFloatingCountdown();
    statusCountdown.startCountdown({
      msgId,
      msgRef,
      chatId,
      swipeId,
      sendDate,
      seconds: 5,
      floorFp,
      // 到点时的实际目标:楼号、格号按消息对象与 send_date 重新定位过;用户切到别的回复时带着原格定向抽取
      onFire: (t) =>
        triggerStatusUpdate(t.msgId, {
          kind: "auto",
          chatId: t.chatId ?? chatId,
          msgRef: t.msgRef ?? null,
          ...(Number.isInteger(t.slot) ? { slot: t.slot } : {}),
          ...(t.expectSwipe ? { expectSwipe: t.expectSwipe } : {}),
        }),
      onCancel: onCountdownCancelled,
    });
    return null;
  }
  // B. 关闭面板 -> 立即执行 -> 不显示未同步按钮
  // 这里不派发 grudge:status_updated 事件，防止 UI 瞬间显示“未同步”按钮
  // 直接执行更新，更新完后 triggerStatusUpdate 内部会派发事件，UI 会刷新并显示最新数据
  return triggerStatusUpdate(msgId, { kind: "auto", chatId, msgRef });
}

export function initStatusMacro() {
  if (!window.TavernHelper || !window.TavernHelper.registerMacroLike) return;
  const REGEX = /\{\{GRUDGE_STATUS::(\d+)\}\}/g;
  window.TavernHelper.registerMacroLike(REGEX, (context, match, capturedId) => {
    const msgId = Number(capturedId);
    // 楼层显示模式为"面板"时旧美化宏不输出
    if (getPanelModeSafe() === "panel") return "";
    const settings = getStatusSettings();
    // 1. 基础检查
    if (!settings.beautify_settings?.enabled) return "";
    // 2. 获取原始变量
    const variables = window.TavernHelper.getVariables({
      type: "message",
      message_id: msgId,
    });
    // 3. 提取核心数据 (grudge_data)
    // 这里做一个防御性处理，确保拿到的是对象
    let rawGrudgeData = {};
    if (variables && variables.grudge_data) {
      // 系统根不进楼层渲染;判空放在过滤之后
      rawGrudgeData = toStatusView(variables.grudge_data);
    }
    // 4. 【关键修改】先检查数据是否为空 (判空逻辑前提)
    // 必须在 createRenderContext 之前判断！因为 createRenderContext 会注入 _user 导致对象永远非空
    if (!rawGrudgeData || Object.keys(rawGrudgeData).length === 0) {
      return `<div style="font-size:12px; color:gray;">[记恶: No Data]</div>`;
    }
    // 5. 【核心修改】创建标准化渲染上下文 (注入 _user, _char)。
    // 交给它的是副本:先按原格式补回时效戳,再去掉近期目标(旁路出口零痕迹,规格一(六)7);
    // createRenderContext 本身不改(Zod 用它生成落盘数据)
    const rawMeta = variables.grudge_data?.[META_ROOT];
    const renderContext = createRenderContext(
      stripAuxOnlyRoots(
        renderStamps(rawGrudgeData, rawMeta?.ts, rawMeta?.round, stampRegistryForCard()),
      ),
    );
    // 6. 渲染模板
    const beautify = settings.beautify_settings || {};
    let template = beautify.template || "";
    // 此时传入的 renderContext 已经包含了 { "_user": ..., "Player": ... }
    template = renderGrudgeTemplate(template, renderContext);
    try {
      // 1. 变量替换
      let finalOutput = template.replace(/{{\s*([^\s}]+)\s*}}/g, (m, path) => {
        if (path.startsWith("key::")) {
          const targetPath = path.replace("key::", "").trim();

          // 尝试获取值
          let val = undefined;
          if (window["_"] && window["_"].get) {
            val = window["_"].get(renderContext, targetPath);
          } else {
            val = targetPath
              .split(".")
              .reduce((o, k) => (o || {})[k], renderContext);
          }

          // 情况 A: 这是一个对象 (且不是 null/数组)，说明它是个容器
          // 例如: key::世界 -> 返回 "时间, 当前地点, 天气"
          if (val && typeof val === "object" && !Array.isArray(val)) {
            return Object.keys(val).join(", ");
          }

          // 情况 B: 这是一个具体的值 (字符串/数字)，或者值不存在
          // 我们直接截取路径的最后一段作为 "Key名"
          // 例如: key::世界.时间 -> 返回 "时间"
          const segments = targetPath.split(".");
          return segments[segments.length - 1];
        }
        // A. 特殊硬编码路径处理
        if (path === "messageId") return msgId;
        if (path === "status" || path === "grudge_data")
          return objectToYaml(renderContext);

        // B. 尝试从 本地状态数据 (renderContext/YAML) 中查找
        let val = undefined;
        if (window["_"] && window["_"].get) {
          val = window["_"].get(renderContext, path);
        } else {
          val = path.split(".").reduce((o, k) => (o || {})[k], renderContext);
        }

        // 如果在状态里找到了，直接返回
        if (val !== undefined) return val;

        // C. 【核心修复】如果没找到，尝试调用 processMacros 解析 ST 原生宏
        // 我们需要把 path (例如 "user") 还原成完整标签 "{{user}}" 传进去
        try {
          const rawTag = `{{${path}}}`;
          // 调用引入的工具函数
          const processed = processMacros(rawTag);

          // 如果 processMacros 返回的结果和输入不一样，说明被成功替换了
          // (例如 "{{user}}" 变成了 "Player")
          // 同时也排除了 processMacros 返回空字符串的情况
          if (processed && processed !== rawTag) {
            return processed;
          }
        } catch (err) {
          console.warn("[记恶] Macro fallback failed:", err);
        }

        // D. 实在找不到，显示 N/A
        return "N/A";
      });

      // 2. HTML 压缩 (消除空行间隙)
      finalOutput = finalOutput
        .replace(/[\r\n]+/g, "") // 去除换行
        .replace(/>\s+</g, "><") // 去除标签间空白
        .replace(/[\t ]+</g, "<") // 去除标签前空白
        .replace(/>[\t ]+/g, ">"); // 去除标签后空白

      // 3. 返回结果 (移除 pre-wrap)
      return `<div style="font-family: inherit; line-height: 1.5;">${finalOutput}</div>`;
    } catch (e) {
      console.error("[记恶 Render Error]", e);
      return `<div style="color:red">Render Error: ${e.message}</div>`;
    }
  });
  // 酒馆助手宏注册:展开给主模型提示词,近期目标只在这一路经闸门放行(audience "main")。
  // 酒馆助手按 regex.source 去重、不替换回调,改了回调要整页刷新才生效(A2 E2e)
  window.TavernHelper.registerMacroLike(
    /\{\{GRUDGE_BASE_STATUS(?:::(.*?))?\}\}/g,
    (context, match, keyPath) => {
      return resolveBaseStatusMacro(match, keyPath, "main");
    },
  );
  // 本插件自己的 processMacros 路径(副模型、GC、思考引擎等旁路):近期目标一律剥掉(audience "aux")
  const baseStatusRegex = /\{\{GRUDGE_BASE_STATUS(?:::(.*?))?\}\}/g;
  const isRegistered = customMacroReplacers.some(
    (r) => r.regex.source === baseStatusRegex.source,
  );
  if (!isRegistered) {
    customMacroReplacers.push({
      regex: baseStatusRegex,
      replacer: (match, keyPath) => resolveBaseStatusMacro(match, keyPath, "aux"),
    });
  }

  console.log("[记恶] Base Status Macro Registered.");
  registerGrudgeHidingRegex();
  console.log("[记恶] Status Macro Registered.");
}

function registerGrudgeHidingRegex() {
  if (!window.TavernHelper || !window.TavernHelper.updateTavernRegexesWith)
    return;
  const REGEX_NAME = "记恶状态宏隐藏";
  // 连同标记前面的空白一起删:酒馆续写时把"只作用于提示词"的正则处理过的那条消息原样当续写前缀
  // 存回正文(script.js 的 continue_mag),只删标记会留下它前面的两个换行,续写内容就另起一段
  const REGEX_STRING = /\s*\{\{GRUDGE_(STATUS::\d+|BASE_STATUS(?:::[^}]+)?)\}\}/g
    .source;
  window.TavernHelper.updateTavernRegexesWith((regexes) => {
    let existing = regexes.find((r) => r.script_name === REGEX_NAME);
    if (existing) {
      existing.enabled = true;
      existing.find_regex = REGEX_STRING;
      existing.replace_string = "";
      existing.source.ai_output = true;
      existing.source.user_input = true;
      existing.destination.display = false;
      existing.destination.prompt = true;
    } else {
      regexes.push({
        id: Date.now().toString(),
        script_name: REGEX_NAME,
        enabled: true,
        run_on_edit: true,
        scope: "global",
        find_regex: REGEX_STRING,
        replace_string: "",
        source: {
          user_input: true,
          ai_output: true,
          slash_command: false,
          world_info: false,
        },
        destination: { display: false, prompt: true },
        min_depth: null,
        max_depth: null,
      });
    }
    return regexes;
  });
  console.log("[记恶] Prompt hiding regex registered.");
}

// ==========================================
// 补全：UI 交互与数据获取接口
// ==========================================

/**
 * 获取指定楼层的变量状态 (供 UI 和 History 模块使用)
 * @param {number} msgId
 */
export function getStatusFromMessage(msgId) {
  try {
    if (!window.TavernHelper) return null;
    // 必须指定 type: 'message'
    return window.TavernHelper.getVariables({
      type: "message",
      message_id: msgId,
    });
  } catch (e) {
    return null;
  }
}

// =============================================================================
// 🆕 outfit_state 服饰 tag 通道(2026-06)
// =============================================================================
// 主模型每轮末尾输出 <outfit_state>(在场女角的 Danbooru 服装 tag),格式:
//   <outfit_state>
//   角色名: tag1, tag2, ...
//   </outfit_state>
// 它在 </content> 之后,被 content-extract 自然挡在副 API 输入之外(副 API
// 看不到、不干扰);由代码逐字解析(生图 tag 不容副 API 篡改,同 DNA),
// 写入 女性角色.[名].服饰tag,随状态变量注入下一轮 → 主模型生图保持服装连贯。
function parseOutfitStateBlock(text) {
  const block = String(text || "").match(
    /<outfit_state>([\s\S]*?)<\/outfit_state>/i,
  );
  if (!block) return null;
  const result = {};
  for (const raw of block[1].split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(.+?)\s*[:：]\s*(.+)$/);
    if (!m) continue;
    const name = m[1].trim();
    const tags = m[2].trim();
    if (name && tags) result[name] = tags;
  }
  return Object.keys(result).length ? result : null;
}

// 把 outfit_state 解析结果合并进 grudge_data(女性角色.[名].服饰tag,覆盖式)
export function mergeOutfitTags(grudgeData, outfits) {
  if (!outfits) return grudgeData;
  if (!grudgeData.女性角色 || typeof grudgeData.女性角色 !== "object")
    grudgeData.女性角色 = {};
  for (const [name, tags] of Object.entries(outfits)) {
    if (
      !grudgeData.女性角色[name] ||
      typeof grudgeData.女性角色[name] !== "object"
    )
      grudgeData.女性角色[name] = {};
    grudgeData.女性角色[name].服饰tag = tags;
  }
  return grudgeData;
}

// 读目标楼原文的 outfit_state 块 → {名: tags}(供状态更新内部集成调用)
export function readOutfitsForFloor(targetMsgId) {
  try {
    if (!window.TavernHelper || targetMsgId == null) return null;
    const m = window.TavernHelper.getChatMessages(
      `${targetMsgId}-${targetMsgId}`,
      { include_swipes: false },
    );
    return parseOutfitStateBlock(m && m[0] ? m[0].message || m[0].mes || "" : "");
  } catch {
    return null;
  }
}

// 写入基底解析(2026-06 audit 修):优先用【本楼已有 grudge_data】,无则 findBaseStatus
// 回溯前一楼。修 outfit/updates 重复跑同一楼(swipe/手动同步/串行锁补跑)时用【前一楼
// base】整体覆盖本楼已写状态、丢增量的 bug。swipe 时本楼 grudge_data 被清空(已 backup)→
// 自然回退前一楼 base,行为不变;重复更新时则保留本楼已写,不丢。
function resolveWriteBase(targetMsgId, baseStatus) {
  try {
    const vars = getStatusFromMessage(targetMsgId);
    // 只剩系统根(面板存回 {} 后写回收口挂回的本楼 $meta)按没有数据处理,回退底座
    const view = vars?.grudge_data ? toStatusView(vars.grudge_data) : null;
    if (view && typeof view === "object" && Object.keys(view).length) {
      return structuredClone(vars.grudge_data);
    }
  } catch {}
  return structuredClone(baseStatus && baseStatus.data ? baseStatus.data : {});
}

/**
 * 扫描聊天记录，返回所有包含状态信息的楼层列表
 * 用于 History 模块的“选择楼层”弹窗
 */
export function scanChatForStatus() {
  if (!window.TavernHelper) return [];

  let chat = [];
  try {
    chat = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
      include_swipes: false,
    });
  } catch (e) {
    return [];
  }

  if (!chat || chat.length === 0) return [];

  const validFloors = [];

  // 倒序遍历
  for (let i = chat.length - 1; i >= 0; i--) {
    const msg = chat[i];
    const status = getStatusFromMessage(msg.message_id);

    // 历史状态列表只展示有业务数据的楼层:其他变量不算状态,空对象与只剩系统根的楼也不列
    if (status && hasBusiness(status.grudge_data)) {
      let preview = "Status Data";
      try {
        const keys = Object.keys(toStatusView(status.grudge_data))
          .slice(0, 3)
          .join(", ");
        preview = keys ? `{ ${keys}... }` : "Empty Object";
      } catch (e) {}

      validFloors.push({
        id: msg.message_id,
        role: msg.is_user ? "User" : "Char",
        preview: preview,
      });
    }
  }
  return validFloors;
}

/**
 * 保存实时变量到最新楼层 (修正融合版)
 * 1. 获取旧数据 (用于 Diff)
 * 2. 调用 saveStatusToMessage (确保 UI 刷新 & Tag 插入)
 * 3. 广播事件 (用于后端/世界书同步)
 * v7 卡改走 commit.commitSnapshotEdit(D5 四 W6):写入最新状态楼,按"打开编辑时展示的那一份"与新视图的
 * 差分进覆盖层。opts 可给 {msgId, shownView, expect}(编辑器打开时记下的);没给时以目标楼此刻的
 * 业务视图为展示值,Expect 不核对
 */
export async function saveRealtimeStatusVariables(statusObj, opts = {}) {
  try {
    if (!window.TavernHelper) throw new Error("TavernHelper not ready");
    const context = SillyTavern.getContext();

    if (resolveStatusPipeline() === "v7") {
      const commit = await getV7Commit();
      if (commit) return await saveRealtimeViaV7(commit, statusObj, opts);
      // v7 内核加载失败(已上报 v7_load):本次按 v6 写回,数据双向可读
    }

    // 使用新的寻址函数
    const targetMsg = getTargetAIFloor();
    if (!targetMsg) {
      throw new Error("未找到有效的 AI 楼层，无法写入状态");
    }

    const targetId = targetMsg.message_id;

    // ============================================================
    // 🔥 恢复步骤 A: 获取旧数据 (Old Data)
    // ============================================================
    let oldGrudgeData = {};
    try {
      // 建议直接用 targetId 获取，比 'latest' 更精准
      const oldVars = window.TavernHelper.getVariables({
        type: "message",
        message_id: targetId,
      });
      if (oldVars) {
        oldGrudgeData = JSON.parse(JSON.stringify(oldVars));
      }
    } catch (e) {
      console.warn("[记恶] 获取旧数据失败:", e);
    }

    // ============================================================
    // 🔥 核心修改: 使用 saveStatusToMessage
    // 替代了原本的 replaceVariables。
    // 作用：写入变量 + 强制 UI 重绘 + 自动补全 {{GRUDGE_STATUS}} Tag
    // ============================================================
    console.log(`[记恶] 实时状态编辑 -> 写入楼层 #${targetId}`);

    // 注意：saveStatusToMessage 内部会处理 grudge_data 包裹
    // 如果 statusObj 已经是 { grudge_data: ... }，请确保 saveStatusToMessage 能处理
    // 通常 saveStatusToMessage(id, data) 的 data 应该是不带 grudge_data 前缀的纯对象？
    // *修正*: 根据你之前的代码上下文，这里传入 statusObj 即可，
    // 如果 statusObj 包含了 grudge_data key，请确保 saveStatusToMessage 逻辑匹配。
    // 假设 statusObj 是 { 欧阳玥: {...} } 这种纯数据:
    await saveStatusToMessage(targetId, statusObj, "manual_ui");

    // ============================================================
    // 🔥 恢复步骤 B: 广播事件 (Broadcast)
    // ============================================================
    try {
      const targetEventSource = context.eventSource;

      if (targetEventSource) {
        targetEventSource.emit("GRUDGE_VARIABLE_UPDATE_ENDED", {
          type: "manual_ui",
          messageId: targetId, // 明确传 ID
          oldData: oldGrudgeData,
          newData: statusObj,
          timestamp: Date.now(),
        });
        console.log("[记恶] 📡 UI 手动更新事件已广播 (带 Diff 数据)");
      }
    } catch (e) {
      console.warn("[记恶] UI 广播出错:", e);
    }

    return true;
  } catch (e) {
    console.error("[记恶] Save Realtime failed:", e);
    throw e;
  }
}

/**
 * 【优化版】将增量对象美化并输出为 Toast 通知
 */
function showStatusChangeToast(updates) {
  const settings = getStatusSettings();
  const isPanelEnabled = settings.update_management?.panel_enabled === true;

  if (!isPanelEnabled) {
    console.log("[记恶] 状态更新面板已关闭，跳过变更通知弹窗");
    return;
  }
  if (!updates || Object.keys(updates).length === 0) {
    console.log("[记恶] 没有检测到变更内容，跳过通知");
    return;
  }

  console.log("[记恶] 准备显示变更通知:", updates);

  const changes = [];
  // 递归处理嵌套对象，展平路径 (例如 NPC.Sam.HP)
  const walk = (obj, path = "") => {
    for (let key in obj) {
      const newPath = path ? `${path}.${key}` : key;
      if (
        typeof obj[key] === "object" &&
        obj[key] !== null &&
        !Array.isArray(obj[key])
      ) {
        walk(obj[key], newPath);
      } else {
        if (key.startsWith("_")) continue;
        // 美化路径显示
        const displayName = `<span style="color: #ffffff; font-weight: bold;">${newPath}</span>`;
        changes.push(`${displayName}: ${obj[key]}`);
      }
    }
  };
  walk(updates);

  if (changes.length === 0) return;

  // 组装 HTML
  const htmlContent = `
        <div style="text-align: left; font-size: 13px; line-height: 1.5;">
            <div style="margin-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.2); padding-bottom: 4px; font-weight: bold; color:var(--grudge-primary);">
                <i class="fa-solid fa-bolt-lightning"></i> 状态数值变更
            </div>
            <div style="max-height: 80px; overflow-y: auto;">
                ${changes.join("<br>")}
            </div>
        </div>
    `;

  if (window.toastr) {
    // 使用 info 类型，并关闭重复过滤
    window.toastr.info(htmlContent, null, {
      progressBar: true,
      escapeHtml: false,
      preventDuplicates: false, // 允许显示重复内容的通知
      closeButton: true,
    });
  }
}

/**
 * 递归处理对象中的 ST 宏
 */
function deepProcessMacros(obj) {
  // 1. 如果是字符串，直接执行宏替换
  if (typeof obj === "string") {
    return processMacros(obj);
  }

  // 2. 如果是数组，递归处理每一项
  if (Array.isArray(obj)) {
    return obj.map((item) => deepProcessMacros(item));
  }

  // 3. 如果是对象，递归处理 Key 和 Value
  if (typeof obj === "object" && obj !== null) {
    const newObj = {};
    for (const key in obj) {
      // 🔥 核心修复：
      // 之前的代码是: newObj[key] = ... (导致 Key 里的宏没被替换)
      // 现在的代码是: 先把 Key 拿去跑一遍 processMacros
      const newKey = processMacros(key);

      // 递归处理值，并赋值给新的 Key
      newObj[newKey] = deepProcessMacros(obj[key]);
    }
    return newObj;
  }

  // 4. 其他类型直接返回
  return obj;
}

/**
 * 处理开场白 Swipe 事件 (核心逻辑)
 * @param {boolean} isSilent - 是否静默执行 (不显示 Toast)
 */
export async function handleGreetingSwipe(isSilent = false) {
  try {
    // 1. 获取 Layer 0 的当前内容
    const msgs = window.TavernHelper.getChatMessages(0);
    if (!msgs || msgs.length === 0) return;

    // 🟢 辅助函数：标准化文本 (移除 \r，统一换行符，移除首尾空白)
    const normalizeText = (str) => {
      if (!str) return "";
      return str.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    };

    // 获取聊天记录里的文本 (并标准化)
    const rawMsgContent = msgs[0].message || "";
    const targetText = normalizeText(rawMsgContent);

    // 2. 获取角色卡原始数据
    const charData = window.TavernHelper.getCharData("current");
    if (!charData) return;

    // 3. 比对文本，确定 Index
    let matchedIndex = -1;

    // 3.1 比对 First Message
    const rawFirstMes = charData.first_mes || "";
    // 先处理宏 (比如 {{user}})，再标准化
    const processedFirst = processMacros(rawFirstMes);

    // 🛠️ Debug: 如果还是匹配不上，可以在控制台打印这两行看看长度是否一致
    // console.log("Chat Len:", targetText.length, "Card Len:", normalizeText(processedFirst).length);

    if (normalizeText(processedFirst) === targetText) {
      matchedIndex = 0;
    } else if (
      charData.data &&
      Array.isArray(charData.data.alternate_greetings)
    ) {
      // 3.2 循环比对 Alternate Greetings
      for (let i = 0; i < charData.data.alternate_greetings.length; i++) {
        const rawAlt = charData.data.alternate_greetings[i] || "";
        const processedAlt = processMacros(rawAlt);

        if (normalizeText(processedAlt) === targetText) {
          matchedIndex = i + 1;
          break;
        }
      }
    }

    // 修正：如果比对完全失败，尝试一种“宽松模式” (可选)
    // 有时候 ST 会把 markdown 图片链接里的特殊符号转义，导致严格全等失败
    // 如果你的开场白非常长（像你提供的那个），可以用包含检测作为兜底
    if (matchedIndex === -1 && targetText.length > 50) {
      // 取前 50 个字符进行模糊匹配
      const shortTarget = targetText.substring(0, 50);

      const pFirst = normalizeText(processMacros(rawFirstMes));
      if (pFirst.startsWith(shortTarget)) matchedIndex = 0;
      else if (
        charData.data &&
        Array.isArray(charData.data.alternate_greetings)
      ) {
        for (let i = 0; i < charData.data.alternate_greetings.length; i++) {
          const pAlt = normalizeText(
            processMacros(charData.data.alternate_greetings[i] || ""),
          );
          if (pAlt.startsWith(shortTarget)) {
            matchedIndex = i + 1;
            break;
          }
        }
      }
    }

    // 如果连开场白索引都没匹配到
    if (matchedIndex === -1) {
      console.log("[记恶] 未匹配到已知开场白 (可能是自定义内容或宏解析差异)");
      // Debug: 打印出来对比
      console.log("Target (Chat):", targetText.substring(0, 20) + "...");
      return;
    }

    // 4. 读取预设配置
    const settings = getStatusSettings();
    const presets = settings.greeting_presets || {};
    const targetStatus = presets[matchedIndex];

    // 5. 注入状态 (如果有预设)
    if (targetStatus) {
      console.log(
        `[记恶] 应用 Index ${matchedIndex} 的开场白状态预设 (Silent: ${isSilent})`,
      );

      // ✅ 修改点：先进行深度宏替换，再写入
      // 这解决了 {{user}} 变成 [object Object] 或不被翻译的问题
      const processedStatus = deepProcessMacros(targetStatus);

      // v7 卡:经 commit 写第 0 楼(来源 预设,D5 四 W9);v7 内核加载失败时按 v6 写回
      let appliedViaV7 = false;
      if (resolveStatusPipeline() === "v7") {
        const commit = await getV7Commit();
        if (commit) {
          appliedViaV7 = true;
          const m0 = SillyTavern.getContext().chat?.[0];
          const res = await commit.applyGreetingPreset({
            swipeId: m0 ? currentSwipeId(m0) : null,
            newView: toStatusView(processedStatus),
          });
          if (!res?.ok) {
            console.warn(`[记恶] 开场白预设未写入:${res?.reason || res?.code}`);
            if (!isSilent && window.toastr)
              window.toastr.warning(`开场白 #${matchedIndex} 的初始状态未写入:${res?.reason || res?.code}`);
          } else if (!isSilent && window.toastr) {
            window.toastr.success(`已应用开场白 #${matchedIndex} 的初始状态`);
          }
        }
      }

      if (!appliedViaV7) {
        // 使用处理后的数据写入;模块根从本楼挂回,v6 卡上不会抹掉 v7 期间留下的模块数据(D6 四 1)
        await saveStatusToMessage(0, { grudge_data: processedStatus }, "auto", {
          reattachRoots: MODULE_ROOTS,
        });

        // 只有确实写入了数据且非静默模式，才弹窗提示成功
        if (!isSilent && window.toastr) {
          window.toastr.success(`已应用开场白 #${matchedIndex} 的初始状态`);
        }
      }
    } else {
      console.log(
        `[记恶] 开场白 #${matchedIndex} 未配置预设，准备刷新 UI 以反映空状态。`,
      );
    }

    // 6. 【核心修复】强制刷新 UI
    // 无论是否写入了新数据，都必须通知 UI 重新读取当前楼层
    // 如果写入了，UI 会显示新变量；如果没写入，UI 会清空显示并弹出同步按钮
    setTimeout(() => {
      const event = new CustomEvent("grudge:status_updated", {
        detail: { msgId: 0, reason: "greeting_swipe" },
      });
      window.dispatchEvent(event);
    }, 50);
  } catch (e) {
    console.error("[记恶] 处理开场白状态失败:", e);
  }
}

/**
 * 【新增】聊天加载时的初始检查
 * 逻辑：检查当前聊天是否只有 1 条消息 (Layer 0)，且是 Assistant 发送的。
 * 如果是，则尝试匹配并注入初始变量。
 */
export function checkInitialGreetingStatus() {
  // 1. 获取最新消息
  const latestMsgs = window.TavernHelper.getChatMessages("latest");

  // 如果读不到消息，返回 false，让调用方知道需要重试
  if (!latestMsgs || latestMsgs.length === 0) {
    // console.log("[记恶] Chat not ready yet...");
    return false;
  }

  const lastMsg = latestMsgs[0];
  const currentId = Number(lastMsg.message_id);

  // 调试日志：看看 ID 和 User 状态
  // console.log(`[记恶] Check Init: ID=${currentId}, User=${lastMsg.is_user}`);

  if (currentId === 0 && !lastMsg.is_user) {
    console.log("[记恶] 检测到初始开场白场景，执行状态检查...");
    handleGreetingSwipe(true);
    return true; // 成功执行
  }

  return true; // 读到了消息但条件不符，也算“检查完成”
}

/**
 * 增强型模板渲染器 (支持 {{#each}} 和 {{#if}} 条件判断)
 * @param {string} template - 原始模板字符串
 * @param {object} contextData - 完整的数据上下文 (root)
 */
// ============================================================
// renderGrudgeTemplate v3(2026-05-26 大改:stack-based 嵌套解析)
// 修复了 v2 引擎的三个 root bug:
//   1. 嵌套 {{#each}} 不支持(原非贪婪正则错配 → 用 stack 配对)
//   2. {{#each}} 内 {{this.xxx}} 路径访问失败(原 lodash 把 "this" 当属性名 → 自动剥 this. 前缀)
//   3. {{#each}} 内 {{#if}} 用错 ctx(原用顶层 contextData → 递归用 itemData 当内层 ctx)
//
// 设计:
//   - 主入口 renderGrudgeTemplate(tpl, ctx) → 调 renderInner(tpl, ctx, rootCtx)
//   - 内部递归:processEach → processIf → replaceFields
//   - 路径解析:支持 this.xxx 前缀(在当前 ctx 下解析)、_char./_user. 动态前缀
//   - 字段未在当前 ctx 找到时,fallback 到 rootCtx(支持 #each 内访问全局字段)
//   - helper {{numOf X}} / {{levelOf X}} 处理 "数字 (等级原句)" 复合字符串
// ============================================================
export function renderGrudgeTemplate(template, contextData) {
  if (!template) return "";

  // 动态路径前缀解析(_char / _user → 实际宏值)
  const resolveDynamicPath = (rawPath) => {
    let p = String(rawPath || "").trim();
    if (p.startsWith("_char.") && typeof processMacros !== "undefined") {
      const charName = processMacros("{{char}}");
      if (charName && charName !== "{{char}}") {
        p = p.replace("_char.", charName + ".");
      }
    } else if (p.startsWith("_user.") && typeof processMacros !== "undefined") {
      const userName = processMacros("{{user}}");
      if (userName && userName !== "{{user}}") {
        p = p.replace("_user.", userName + ".");
      }
    }
    return p;
  };

  // 路径解析:支持 this. 前缀(去掉后在当前 ctx 找)和 rootCtx fallback
  const resolveValue = (path, ctx, rootCtx) => {
    let p = resolveDynamicPath(path);
    if (p.startsWith("this.")) p = p.slice(5);
    if (p === "this" || p === "") return ctx;
    let v;
    if (window["_"] && window["_"].get) {
      v = window["_"].get(ctx, p);
    } else {
      v = p.split(".").reduce((o, k) => (o || {})[k], ctx);
    }
    if (v === undefined && rootCtx && rootCtx !== ctx) {
      if (window["_"] && window["_"].get) {
        v = window["_"].get(rootCtx, p);
      } else {
        v = p.split(".").reduce((o, k) => (o || {})[k], rootCtx);
      }
    }
    return v;
  };

  // stack-based 找配对块,返回最外层的 [{ openStart, openEnd, closeStart, closeEnd, head, content }]
  // openTagRegex 必须捕获组 1 = head(比如 each 的 path 或 if 的 condition)
  const findOuterBlocks = (tpl, openTagRegex, closeTag) => {
    const tags = [];
    const openRe = new RegExp(openTagRegex.source, "g");
    let m;
    while ((m = openRe.exec(tpl)) !== null) {
      tags.push({ kind: "open", start: m.index, end: m.index + m[0].length, head: m[1] });
    }
    const closeRe = new RegExp(closeTag.source || closeTag, "g");
    while ((m = closeRe.exec(tpl)) !== null) {
      tags.push({ kind: "close", start: m.index, end: m.index + m[0].length });
    }
    tags.sort((a, b) => a.start - b.start);

    const stack = [];
    const blocks = [];
    for (const t of tags) {
      if (t.kind === "open") {
        stack.push(t);
      } else {
        const o = stack.pop();
        if (!o) continue;
        if (stack.length === 0) {
          blocks.push({
            openStart: o.start,
            openEnd: o.end,
            closeStart: t.start,
            closeEnd: t.end,
            head: o.head,
            content: tpl.substring(o.end, t.start),
          });
        }
      }
    }
    return blocks;
  };

  // 评估单一条件(支持 ==/!=/>=/<=/>/<,无 op 则真值判断)
  const evaluateSingle = (singleCond, ctx, rootCtx) => {
    let path = singleCond.trim();
    let expected = undefined;
    let op = null;

    const opMatch = path.match(/(==|!=|>=|<=|>|<)/);
    if (opMatch) {
      op = opMatch[0];
      const parts = path.split(op);
      path = parts[0].trim();
      expected = parts[1].trim().replace(/^["']|["']$/g, "");
    }

    const targetData = resolveValue(path, ctx, rootCtx);

    if (op) {
      if (targetData === undefined || targetData === null) return false;
      let left = targetData, right = expected;
      const nL = Number(left), nR = Number(right);
      if (!isNaN(nL) && !isNaN(nR) && right !== "") {
        left = nL; right = nR;
      } else {
        left = String(left).trim();
        right = String(right).trim();
        if (right === "true") right = true;
        if (right === "false") right = false;
        if (left === "true") left = true;
        if (left === "false") left = false;
      }
      switch (op) {
        case "==": return left == right;
        case "!=": return left != right;
        case ">":  return left > right;
        case "<":  return left < right;
        case ">=": return left >= right;
        case "<=": return left <= right;
      }
    }
    return (
      targetData !== undefined &&
      targetData !== null &&
      targetData !== "" &&
      targetData !== "null" &&
      targetData !== "false" &&
      targetData !== "N/A"
    );
  };

  // 评估完整条件(支持 && / ||,&& 优先级高于 ||)
  const evaluateCondition = (condition, ctx, rootCtx) => {
    const orGroups = condition.split("||");
    for (const og of orGroups) {
      let groupOk = true;
      for (const ac of og.split("&&")) {
        if (!evaluateSingle(ac, ctx, rootCtx)) { groupOk = false; break; }
      }
      if (groupOk) return true;
    }
    return false;
  };

  // helper 处理(numOf / levelOf,支持 this 或 this.xxx 或 xxx)
  const applyHelpers = (tpl, ctx, rootCtx) => {
    // {{numOf this}} → 提取整段数字
    tpl = tpl.replace(/\{\{\s*numOf\s+([^}]+?)\s*\}\}/g, (m, p) => {
      const v = resolveValue(p, ctx, rootCtx);
      const sv = String(v ?? "");
      const mm = sv.match(/-?\d+/);
      return mm ? mm[0] : "0";
    });
    // {{levelOf this}} → 提取括号内文字
    tpl = tpl.replace(/\{\{\s*levelOf\s+([^}]+?)\s*\}\}/g, (m, p) => {
      const v = resolveValue(p, ctx, rootCtx);
      const sv = String(v ?? "");
      const mm = sv.match(/\(([^)]+)\)/);
      return mm ? mm[1] : sv;
    });
    return tpl;
  };

  // 字段替换({{this}} {{this.xxx}} {{xxx}} {{@key}} {{@index}})
  const replaceFields = (tpl, ctx, rootCtx, loopMeta) => {
    if (loopMeta) {
      tpl = tpl.replace(/\{\{\s*@key\s*\}\}/g, loopMeta.key);
      tpl = tpl.replace(/\{\{\s*@index\s*\}\}/g, loopMeta.index);
    }
    // {{this}}(只在 ctx 是非对象时替换)
    if (typeof ctx !== "object" || ctx === null) {
      tpl = tpl.replace(/\{\{\s*this\s*\}\}/g, String(ctx ?? ""));
    }
    // 通用 {{xxx}} —— 排除控制结构(#each / #if / /each / /if / else / @key / @index / numOf / levelOf)
    tpl = tpl.replace(/\{\{\s*([^\s}#/@][^}]*?)\s*\}\}/g, (m, rawPath) => {
      const p = rawPath.trim();
      if (
        p === "else" ||
        /^numOf\s/.test(p) ||
        /^levelOf\s/.test(p) ||
        p.startsWith("key::")
      ) return m;
      const v = resolveValue(p, ctx, rootCtx);
      return v !== undefined && v !== null ? String(v) : m;
    });
    return tpl;
  };

  // each 块处理
  const processEach = (tpl, ctx, rootCtx) => {
    const blocks = findOuterBlocks(
      tpl,
      /\{\{\s*#each\s+([^}]+?)\s*\}\}/,
      /\{\{\s*\/each\s*\}\}/
    );
    if (!blocks.length) return tpl;

    // 从后往前替换,避免索引错位
    let result = tpl;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      const targetData = resolveValue(b.head, ctx, rootCtx);

      if (!targetData || typeof targetData !== "object") {
        result = result.substring(0, b.openStart) + "" + result.substring(b.closeEnd);
        continue;
      }

      const keys = Object.keys(targetData);
      let loopOutput = "";
      keys.forEach((key, idx) => {
        const itemData = targetData[key];
        let inner = b.content;
        // 递归处理嵌套 each / if(以 itemData 为新 ctx,但 rootCtx 不变)
        inner = renderInner(inner, itemData, rootCtx, { key, index: idx });
        loopOutput += inner;
      });

      result = result.substring(0, b.openStart) + loopOutput + result.substring(b.closeEnd);
    }
    return result;
  };

  // if 块处理
  const processIf = (tpl, ctx, rootCtx) => {
    const blocks = findOuterBlocks(
      tpl,
      /\{\{\s*#if\s+([^}]+?)\s*\}\}/,
      /\{\{\s*\/if\s*\}\}/
    );
    if (!blocks.length) return tpl;

    let result = tpl;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      // 拆 true / false
      let trueContent = b.content;
      let falseContent = "";
      const elseIdx = b.content.indexOf("{{else}}");
      if (elseIdx !== -1) {
        trueContent = b.content.substring(0, elseIdx);
        falseContent = b.content.substring(elseIdx + 8);
      }
      const ok = evaluateCondition(b.head, ctx, rootCtx);
      const chosen = ok ? trueContent : falseContent;
      // 递归处理选中分支
      const rendered = renderInner(chosen, ctx, rootCtx);
      result = result.substring(0, b.openStart) + rendered + result.substring(b.closeEnd);
    }
    return result;
  };

  // 核心递归
  function renderInner(tpl, ctx, rootCtx, loopMeta) {
    if (!tpl) return "";
    tpl = processEach(tpl, ctx, rootCtx);
    tpl = processIf(tpl, ctx, rootCtx);
    tpl = applyHelpers(tpl, ctx, rootCtx);
    tpl = replaceFields(tpl, ctx, rootCtx, loopMeta);
    return tpl;
  }

  return renderInner(template, contextData, contextData, null);
}
// ==========================================
// 状态清洗 (GC) 核心执行逻辑
// ==========================================

/**
 * 1. 提取并清洗 GC 专属上下文 (严格复刻 status_gc_ui.js 逻辑)
 */
// opts.endIdx:只取这一楼及之前的楼(v7 GC 只看到目标楼为止的剧情,之后的剧情由下一次抽取读入);
// v6 调用不传,行为不变
export function getCleanedContextForGC(floors, gcConfig, opts = {}) {
  if (!window.TavernHelper) return [];
  let allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
    include_swipes: false,
  });
  if (!allMsgs || allMsgs.length === 0) return [];
  if (Number.isInteger(opts?.endIdx)) {
    allMsgs = allMsgs.filter((m) => Number(m.message_id) <= opts.endIdx);
    if (allMsgs.length === 0) return [];
  }

  const msgs = allMsgs.slice(-Math.abs(floors));
  if (msgs.length === 0) return [];

  let processedMsgs = [];
  let activeRegexList = [];
  let activeSkipZero = false;
  let activeSkipUser = false;
  let activeExcludeUser = false;

  if (gcConfig.reuse_regex) {
    const globalSettings = getStatusSettings();
    const globalRegexConfig = globalSettings.regex_settings || {};
    activeRegexList = globalRegexConfig.regex_list || [];
    activeSkipZero = globalRegexConfig.skip_layer_zero || false;
    activeSkipUser = globalRegexConfig.regex_skip_user || false;
    activeExcludeUser = globalRegexConfig.exclude_user || false;
  } else {
    activeRegexList = gcConfig.regex_list || [];
    activeSkipZero = gcConfig.skip_layer_zero || false;
    activeSkipUser = gcConfig.regex_skip_user || false;
    activeExcludeUser = gcConfig.exclude_user || false;
  }

  const validRegexes = [];
  activeRegexList.forEach((r) => {
    if (!r) return;
    let val =
      r.regex || r.content || r.pattern || (typeof r === "string" ? r : "");
    let type = r.type || "extract";
    if (val) validRegexes.push({ type: type, regex: String(val) });
  });

  msgs.forEach((msg) => {
    const isUser = msg.is_user || msg.role === "user";
    if (activeExcludeUser && isUser) return;

    let content = msg.message || "";
    if (content && typeof processMacros !== "undefined") {
      content = processMacros(content);
    }

    const cleanRegex = /^[\s\r\n]*(&gt;|>)[\s\r\n]*/i;
    while (cleanRegex.test(content)) {
      content = content.replace(cleanRegex, "");
    }
    content = content.trim();
    if (!content) return;

    let isSkipped = false;
    if (activeSkipZero && String(msg.message_id) === "0") isSkipped = true;
    if (activeSkipUser && isUser) isSkipped = true;

    // 二次审查修(M7):空规则列表也要跑(内建 recall 剥离无条件生效)
    if (!isSkipped) {
      if (typeof applyRegexRules !== "undefined") {
        content = applyRegexRules(content, validRegexes || []);
      }
      content = content.trim();
    }

    if (content) {
      processedMsgs.push({
        role: msg.role || (isUser ? "user" : "assistant"),
        displayContent: content,
      });
    }
  });

  return processedMsgs;
}

/**
 * 2. 组装发送给 LLM 的 Messages 数组与获取基准楼层
 */
export async function buildGCPayload() {
  const { gcConfig, gcPrompts } = getGCSettings();
  const messages = [];

  // 1. 获取基准楼层与状态
  let baseStatus = { id: -1, data: {} };
  let targetWriteId = -1; // 【新增】专门用于记录最终要写入的目标楼层

  const allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
    include_swipes: false,
  });

  if (allMsgs && allMsgs.length > 0) {
    // 【新增】智能寻找最近的 AI 楼层作为写入目标，防止触发你的 User 楼层禁写锁
    let targetMsg = allMsgs[allMsgs.length - 1];
    const context = SillyTavern.getContext();
    const currentUserName = context.userName;

    // 判定最新楼层是否为 User
    let isUser =
      targetMsg.is_user === true ||
      targetMsg.role === "user" ||
      (targetMsg.name && targetMsg.name === currentUserName) ||
      (targetMsg.name && String(targetMsg.name).toLowerCase() === "you");

    if (isUser) {
      // 如果最新是 User (比如玩家刚发完话就点清洗)，往上找一层 AI
      for (let i = allMsgs.length - 2; i >= 0; i--) {
        const m = allMsgs[i];
        const mIsUser =
          m.is_user === true ||
          m.role === "user" ||
          m.name === currentUserName ||
          String(m.name).toLowerCase() === "you";
        if (!mIsUser) {
          targetMsg = m;
          break;
        }
      }
    }

    targetWriteId = targetMsg.message_id;

    // 查找状态数据 (以 targetWriteId 为起点回溯)
    const vars = window.TavernHelper.getVariables({
      type: "message",
      message_id: targetWriteId,
    });

    // 目标楼自身有业务数据才当底座(只剩系统根的不算,修 A1 R3)
    if (vars && hasBusiness(vars.grudge_data)) {
      baseStatus = { id: targetWriteId, data: vars.grudge_data };
    } else {
      // 找不到就往上回溯，比如回溯到了 30 楼
      baseStatus = findBaseStatus(targetWriteId);
    }
  }

  // 时效戳按原格式补回;模块根只在 v7 下可用,v6 GC 不看(写回时由 reattachRoots 挂回)
  let currentStatusYaml =
    baseStatus.id !== -1
      ? objectToYaml(v6StatusView(baseStatus.data))
      : "# 初始状态 (Init)";

  // 2. 精准获取角色与用户数据
  const { charDesc, userPersona } = getContextData();

  // 3. 严格按照 GC UI 显示的内容组装
  for (const rule of gcPrompts) {
    if (rule.enabled === false) continue;

    let finalContent = "";
    let role = rule.role || "system";

    if (rule.type === "char_info") {
      role = "system";
      if (charDesc) finalContent = processMacros(charDesc);
    } else if (rule.type === "user_info") {
      role = "system";
      if (userPersona) finalContent = processMacros(userPersona);
    } else if (rule.type === "status_placeholder") {
      role = "system";
      finalContent = currentStatusYaml;
    } else if (rule.type === "chat_context_placeholder") {
      role = "user";
      // 这里的逻辑不用改，它本身就是截取最底部的最新 N 楼
      const contextArray = getCleanedContextForGC(rule.floors || 30, gcConfig);
      if (contextArray.length > 0) {
        finalContent = contextArray
          .map((m) => {
            const roleName = m.role ? m.role.toUpperCase() : "UNKNOWN";
            return `[${roleName}]\n${m.displayContent}`;
          })
          .join("\n\n");
      } else {
        finalContent = "⚠️ 无增量消息 (或已被正则完全过滤)";
      }
    } else {
      finalContent = processMacros(rule.content || "");
    }

    if (finalContent) {
      if (messages.length > 0 && messages[messages.length - 1].role === role) {
        messages[messages.length - 1].content += `\n\n${finalContent}`;
      } else {
        messages.push({ role, content: finalContent });
      }
    }
  }

  // 【修改】将 targetWriteId 一起返回给执行函数
  return { messages, baseStatus, targetWriteId };
}

/**
 * 3. 供前端 UI 调用的主执行函数
 */
export async function executeGCProcess() {
  // GC 的任何失败都先留证(status_gc)再原样抛给 UI;rawRef 记下已拿到的模型原文。
  // v7 路径的失败 runner 已按阶段上报过(err.reported),这里不重复
  const rawRef = { text: "" };
  try {
    return await runGCProcess(rawRef);
  } catch (err) {
    if (!err?.reported) {
      reportIncident("status_gc", String(err?.message || err), rawRef.text, {
        channel: "llm",
        stage: rawRef.text ? "guard" : "request",
        pipeline: resolveStatusPipeline(),
      });
    }
    throw err;
  }
}

// v7 卡的 GC(D0 三 乙 5、D5 二-乙 三):在串行锁内调 runner.runGcPreview,只出预览与令牌。
// 返回 {yaml, targetMsgId, pipeline:"v7", token, oldViewText, preview}:结果框显示 yaml,差异以 oldViewText
// 为旧值;"写入"调 commit.commitGc(token, 编辑后的 YAML 或 null),放弃与一切关闭方式调 commit.cancelPreviewToken(token)
async function runGcViaV7(runner) {
  const res = await runLockedPreview(({ lockToken }) => runner.runGcPreview({ lockToken }));
  if (!res?.ok || !res.token || !res.preview) {
    const err = new Error(res?.reason || res?.code || "校准预览失败");
    err.code = res?.code ?? null;
    // 请求、守门、引擎失败 runner 已报 status_gc;闸门与忙碌不是事故
    err.reported = true;
    throw err;
  }
  return {
    yaml: String(res.preview.viewText ?? ""),
    targetMsgId: res.preview.targetMsgId,
    pipeline: "v7",
    token: res.token,
    oldViewText: typeof res.oldViewText === "string" ? res.oldViewText : "",
    preview: res.preview,
  };
}

async function runGCProcess(rawRef) {
  if (resolveStatusPipeline() === "v7") {
    const runner = await getV7Runner();
    if (runner) return runGcViaV7(runner);
    // v7 内核加载失败(已上报 v7_load):本次按 v6 执行
  }
  // 【修改】接收 targetWriteId
  const { messages, baseStatus, targetWriteId } = await buildGCPayload();

  if (!messages || messages.length === 0) {
    throw new Error("生成的清洗提示词为空");
  }

  // 0. 严格调用 llm API (总结模型)
  // 🆕 T7:UAUA 握手 + 预填(同状态更新轨)
  const responseText = reattachPrefill(
    await generateText(appendUAUATail(messages), "llm"),
  );

  console.log("[记恶 GC] LLM 原始返回:", responseText);
  rawRef.text = responseText;

  // 1. 🛡️ 统一守门层(2026-06):GC 路径此前完全无类型守门 —— LLM 输出字符串/
  // 数组/错误体时 deepMergeUpdates 会静默吞掉返回原状态,GC 谎报"清洗成功"。
  // 现在与状态更新走同一收口,非法输出直接 throw 给上层 UI 报错。
  // 增量模式守门同时禁止 GC 整根删除模块根与 $meta(null 在这里被剥掉)。
  // 生效模块按本卡口径:v6 卡上为空,模块根在守门层被剥(D6 四 1)
  const guard = parseAndGuardStatusDelta(responseText, {
    enabledModules: getActiveModules(),
  });
  if (!guard.ok) {
    throw new Error(`GC 输出守门拦截: ${guard.reason}`);
  }
  // 空更新是合法输出(状态本就干净,模型无可校准):照常走 merge(结果=原状态),
  // 用户在确认界面看到无变化的 YAML 自行决定 —— 不报错(报错是误导)。
  if (guard.isEmpty) {
    console.log("[记恶 GC] 模型返回空更新(无可校准项),展示原状态。");
  }
  const updates = retainCharactersOnDelete(guard.updates, baseStatus.data || {});

  console.log("[记恶 GC] 提取到的增量更新 JSON:", updates);

  // 2. 将增量 JSON 与旧状态合并(+落地归一:洗掉/归位历史噪音顶层)
  const mergedData = normalizeRootKeys(
    deepMergeUpdates(structuredClone(baseStatus.data || {}), updates),
    { mode: "landing" },
  );

  // 3. 转换为 YAML 以便 UI 显示。结果框里的内容就是之后写回的内容,系统根不进去,
  // 写回时由 saveStatusToMessage 挂回目标楼自己的 $meta
  const cleanYaml = objectToYaml(toStatusView(mergedData));

  return {
    yaml: cleanYaml,
    // 【核心修改】将写入目标指向最新层 (如 32)，如果没找到最新层才兜底用旧层
    targetMsgId: targetWriteId !== -1 ? targetWriteId : baseStatus.id,
  };
}

// 主模型宏 {{GRUDGE_BASE_STATUS}} 与 {{GRUDGE_BASE_STATUS::<路径>}} 的取数(D6 二 1):底座不含末条自身
// (v7 卡按血统底座,v6 卡按 findBaseStatus,已按 hasBusiness 判空),其余投影与近期目标闸门都在
// status_project.resolveMainMacroText 里。audience 为 "main"(酒馆助手宏,主模型提示词)时近期目标经闸门
// 放行;"aux"(本插件 processMacros 等旁路)一律剥掉。全程同步;出错时整段不输出(fail-closed)
export function resolveBaseStatusMacro(match, keyPath, audience = "aux") {
  const ctx = SillyTavern.getContext();
  const chat = ctx.chat || [];
  if (chat.length === 0) return keyPath ? "" : "{}";
  const chatId = ctx.chatId ?? null;
  let pipeline = "v6";
  try {
    pipeline = resolveStatusPipeline();
    const lastIdx = chat.length - 1;
    let baseData = {};
    let baseIdx = -1;
    if (pipeline === "v7") {
      const base = findLineageBase(chat, lastIdx, statusClsOpts());
      baseIdx = base.idx;
      baseData = base.idx >= 0 && base.data ? base.data : {};
    } else {
      const lastMsg = chat[lastIdx];
      const currentId =
        lastMsg.message_id !== undefined ? lastMsg.message_id : lastIdx;
      const base = findBaseStatus(currentId);
      baseIdx = base.id;
      baseData = base.id !== -1 && base.data ? base.data : {};
    }
    const lodash = /** @type {any} */ (window)["_"];
    return resolveMainMacroText(baseData, keyPath, {
      audience: audience === "main" ? "main" : "aux",
      pipeline,
      activeModules: getActiveModules(),
      registry: pipeline === "v7" ? statusRegistry() : null,
      chat,
      chatId,
      baseIdx,
      gateCtx: genLifecycle.getGoalGateCtx(chatId, Date.now()),
      report: reportIncidentMerged,
      dumpYaml: objectToYaml,
      createRenderContext,
      getPath: lodash && lodash.get ? (obj, path) => lodash.get(obj, path) : undefined,
    });
  } catch (e) {
    console.error("[记恶] 主模型状态宏取值出错:", e);
    reportIncidentMerged(
      "status_exception",
      `${chatId ?? ""}|base_macro`,
      Infinity,
      "主模型状态宏取值出错,本次不输出",
      String(e?.stack || e).slice(0, 1500),
      { kind: "base_macro", audience, pipeline },
    );
    return keyPath && String(keyPath).trim() ? "" : "{}";
  }
}

// ==========================================
// v7 接入(D0 三 乙、D5 一、D0 七 六)
// ==========================================

// 管线(D5 一 1):卡键 grudge_status_pipeline 为 v6/v7 时取卡值,否则取全局 pipeline_default
// (界面只读,缺省 v6);群聊或无角色取全局默认
export function resolveStatusPipeline() {
  try {
    return resolveCardPipeline() === "v7" ? "v7" : "v6";
  } catch (e) {
    return "v6";
  }
}

// 实际生效的模块 = 启用清单 ∩ 本卡为 v7(v6 卡恒为空);开关的唯一来源仍是 getEnabledStatusModules()
export function getActiveModules() {
  return resolveStatusPipeline() === "v7" ? getEnabledStatusModules() : [];
}

// 每轮概览是否生效(全局开关且本卡为 v7)
export function isBriefActive() {
  try {
    return isBriefActiveSetting() === true;
  } catch (e) {
    return false;
  }
}

// 楼层显示模式:legacy | panel | both(卡 > 全局 > 缺省 both)
function getPanelModeSafe() {
  try {
    return getPanelSettings().mode || "both";
  } catch (e) {
    return "both";
  }
}

// 状态正则配置指纹(格归属判定缓存键的一部分,与 statusBodyFor 同一份输入;实现期修订三 4)。
// 直接读实时设置,不经 getStatusSettings 的整份拷贝:面板对账时每次判定都会读它
let _bodyKeyCache = { src: null, key: "" };
export function getStatusBodyKey() {
  let src = "";
  try {
    const rs = extensionSettings?.[ROOT_KEY]?.[SUB_KEY]?.regex_settings;
    src = JSON.stringify({ l: rs?.regex_list ?? [], z: !!rs?.skip_layer_zero });
  } catch (e) {
    src = "";
  }
  if (src !== _bodyKeyCache.src) _bodyKeyCache = { src, key: hashText(src) };
  return _bodyKeyCache.key;
}

// 与 runner、commit、floor_io、面板同一口径的格归属判定参数(修订七 9):清洗按楼,缓存键带配置指纹。
// 调 lineage 的判定函数(楼指纹、底座、最新状态楼等)时一律传它,各方共用同一份判定缓存
export function statusClsOpts() {
  const key = getStatusBodyKey();
  return {
    bodyOf: (text, idx) => statusBodyFor(idx)(text),
    bodyKey: key ? `cfg:${key}` : "fn",
  };
}

// v7 卡的有效注册表(卡 > 全局 > 代码);按输入指纹缓存,宏每次展开不必重建一份深冻结对象
let _registryCache = { key: null, reg: null };
function statusRegistry() {
  const input = {
    cardConfig: getCardModuleConfig(),
    globalConfig: getGlobalV7Config(),
    activeModules: getActiveModules(),
    briefActive: isBriefActive(),
  };
  const key = stableJson(input);
  if (_registryCache.key !== key) _registryCache = { key, reg: buildEffectiveRegistry(input) };
  return _registryCache.reg;
}

// 时效戳渲染用的注册表:v7 卡按本卡配置(卡上可改时效字段清单),其余用最小注册表
function stampRegistryForCard() {
  if (resolveStatusPipeline() !== "v7") return DEFAULT_STAMP_REGISTRY;
  try {
    return statusRegistry();
  } catch (e) {
    return DEFAULT_STAMP_REGISTRY;
  }
}

// v6 副模型 {{status}} 与 v6 GC 底座的视图:去系统根、时效戳按原格式补回、剔除全部模块根
// (模块只在 v7 下可用,规格一(三)7、二1、三1)。纯 v6 数据没有时效表与模块根,与改造前逐字相同
function v6StatusView(raw) {
  const meta = raw && typeof raw === "object" ? raw[META_ROOT] : null;
  return stripModuleRoots(
    renderStamps(toStatusView(raw), meta?.ts, meta?.round, DEFAULT_STAMP_REGISTRY),
  );
}

// 把 roots 从本楼实时数据挂回;本楼没有取后备(前一楼底座);两边都没有保留 next 里的。不改入参
function reattachStatusRoots(next, live, fallback, roots) {
  const out = { ...next };
  for (const root of roots) {
    if (live && typeof live === "object" && Object.hasOwn(live, root)) {
      out[root] = live[root];
    } else if (fallback && typeof fallback === "object" && Object.hasOwn(fallback, root)) {
      out[root] = structuredClone(fallback[root]);
    }
  }
  return out;
}

// ---- 宿主能力(注入 floor_io、runner、commit)----

// 测试与集成的覆盖入口:在首次取 floorIo 或加载 v7 之前调用,覆盖的键并入注入的 deps
// (isChatSaving、listCharacterChats、loadChatMessages 等在 Node 假环境里读不到真实现)
let _hostOverrides = {};
export function configureStatusHost(overrides = {}) {
  _hostOverrides = { ..._hostOverrides, ...(overrides && typeof overrides === "object" ? overrides : {}) };
  _floorIo = null;
  _v7 = null;
  _v7Load = null;
  _v7LoadError = null;
  return Object.keys(_hostOverrides);
}

// 酒馆本体 script.js 的活绑定(isChatSaving、streamingProcessor):只在浏览器里按需动态取同一模块实例
// (酒馆早已加载过它,不会重新执行);取到之前按"不在保存、没有流式"处理
let _stScript = null;
let _stScriptLoading = false;
function inBrowserPage() {
  try {
    return typeof document !== "undefined" && /^https?:$/.test(String(globalThis.location?.protocol ?? ""));
  } catch (e) {
    return false;
  }
}
function loadStScriptModule() {
  if (_stScript || _stScriptLoading || !inBrowserPage()) return;
  _stScriptLoading = true;
  import("../../../../../script.js")
    .then((m) => {
      _stScript = m;
    })
    .catch((e) => {
      console.warn("[记恶] 读取酒馆 script.js 失败,保存等待与流式判定退回缺省:", e);
    });
}
function readIsChatSaving() {
  if (typeof _hostOverrides.isChatSaving === "function") return !!_hostOverrides.isChatSaving();
  loadStScriptModule();
  try {
    return !!_stScript?.isChatSaving;
  } catch (e) {
    return false;
  }
}
function readStreamingActive() {
  loadStScriptModule();
  try {
    const sp = _stScript?.streamingProcessor;
    return !!sp && sp.isFinished === false;
  } catch (e) {
    return false;
  }
}

function toastText(message, level = "info") {
  const t = window.toastr;
  if (!t) return;
  const fn = typeof t[level] === "function" ? t[level] : t.info;
  if (typeof fn === "function") fn.call(t, String(message ?? ""), "记恶 状态");
}

// 三次格式尝试都失败时的原文留证(沿用 v6 的 localStorage 键)
function saveLastBadRaw(text) {
  try {
    localStorage.setItem("grudge_last_bad_status_raw", String(text ?? ""));
    console.error(`[记恶 守门现场] 解析失败的副API原文已留存 ↓↓↓\n${text}`);
  } catch (e) {
    // 留证失败不影响流程
  }
}

// v7 状态请求背景段的世界书(10/1 用户定:只读酒馆世界书"角色定义前"的内容)。
// 用酒馆自己的世界书引擎干跑一次:扫描到目标楼为止的聊天,聊天先按主回复的口径过提示词正则;
// 干跑不发事件、不写粘滞冷却,但会改写作者注释那条扩展提示词,调用前后原样恢复。
// 酒馆每次扫描后都会清空外部强制激活(酒馆助手脚本可设),这一项读不到也就无法恢复。
// 生成进行中不干跑(避免与酒馆的那次扫描抢同一份作者注释),沿用本聊天上次的结果。
// 记恶自己写进世界书的条目不算背景设定,剔除;拿不到时返回空串并上报
const WI_AN_PROMPT_KEY = "2_floating_prompt";
const _wiBeforeCache = new Map();
function isGrudgeOwnWorldEntry(e) {
  if (String(e?.extra?.createdBy ?? "").startsWith("grudge")) return true;
  return /^\[?grudge_/i.test(String(e?.comment ?? ""));
}
async function getWorldInfoBeforeForStatus(targetMsgId) {
  if (!inBrowserPage()) return "";
  const ctx = SillyTavern.getContext();
  const chatKey = String(ctx.chatId ?? "");
  const now = Date.now();
  if (genLifecycle.isMainGenerationActive(now) || genLifecycle.isSideGenerationActive(now)) {
    return _wiBeforeCache.get(chatKey) ?? "";
  }
  try {
    const [wi, rx, st] = await Promise.all([
      import("../../../../world-info.js"),
      import("../../../regex/engine.js"),
      import("../../../../../script.js"),
    ]);
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const last = Number.isInteger(targetMsgId) && targetMsgId >= 0 ? Math.min(targetMsgId, chat.length - 1) : chat.length - 1;
    const core = chat.slice(0, last + 1).filter((m) => m && !m.is_system);
    const scan = core
      .map((m, i) => {
        const placement = m.is_user ? rx.regex_placement.USER_INPUT : rx.regex_placement.AI_OUTPUT;
        const text = rx.getRegexedString(String(m.mes ?? ""), placement, { isPrompt: true, depth: core.length - i - 1 });
        return wi.world_info_include_names ? `${m.name}: ${text}` : text;
      })
      .reverse();
    const maxContext = typeof st.getMaxPromptTokens === "function" ? st.getMaxPromptTokens() : Number(ctx.maxContext) || 8192;
    const prompts = ctx.extensionPrompts;
    const hadAN = !!prompts && Object.prototype.hasOwnProperty.call(prompts, WI_AN_PROMPT_KEY);
    const savedAN = hadAN ? { ...prompts[WI_AN_PROMPT_KEY] } : null;
    let res;
    try {
      res = await wi.checkWorldInfo(scan, maxContext, true);
    } finally {
      if (prompts) {
        if (hadAN) prompts[WI_AN_PROMPT_KEY] = savedAN;
        else delete prompts[WI_AN_PROMPT_KEY];
      }
    }
    const before = [...(res?.allActivatedEntries ?? [])].filter((e) => e && e.position === wi.world_info_position.before);
    const kept = before.filter((e) => !isGrudgeOwnWorldEntry(e));
    let text;
    if (kept.length === before.length) {
      text = String(res?.worldInfoBefore ?? "");
    } else {
      // 剔除过记恶自己的条目时照酒馆的拼法重拼:按 order 从大到小逐条插到最前,过世界书正则,空的跳过
      const parts = [];
      for (const e of [...kept].sort((a, b) => b.order - a.order)) {
        const c = rx.getRegexedString(e.content, rx.regex_placement.WORLD_INFO, { depth: null, isMarkdown: false, isPrompt: true });
        if (c) parts.unshift(c);
      }
      text = parts.join("\n");
    }
    _wiBeforeCache.set(chatKey, text);
    return text;
  } catch (e) {
    reportIncidentMerged(
      "status_exception",
      `${chatKey}|world_info`,
      30 * 60 * 1000,
      `读取世界书"角色定义前"内容失败:${String(e?.message ?? e).slice(0, 300)}`,
      String(e?.stack ?? "").slice(0, 1500),
      { kind: "world_info", msg_id: Number.isInteger(targetMsgId) ? targetMsgId : null, pipeline: "v7" },
    );
    return _wiBeforeCache.get(chatKey) ?? "";
  }
}

// 回滚准备:本卡的聊天清单与其他聊天的消息(只读,经酒馆本地接口)
async function listCharacterChats() {
  const c = SillyTavern.getContext();
  if (c.groupId) return [];
  const ch = c.characters?.[c.characterId];
  if (!ch?.avatar) return [];
  const res = await fetch("/api/characters/chats", {
    method: "POST",
    headers: c.getRequestHeaders(),
    body: JSON.stringify({ avatar_url: ch.avatar, simple: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}
async function loadChatMessages(fileName) {
  const c = SillyTavern.getContext();
  const ch = c.characters?.[c.characterId];
  if (!ch?.avatar) return [];
  const res = await fetch("/api/chats/get", {
    method: "POST",
    headers: c.getRequestHeaders(),
    body: JSON.stringify({
      ch_name: ch.name,
      file_name: String(fileName ?? "").replace(/\.jsonl$/i, ""),
      avatar_url: ch.avatar,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

// floor_io:v7 与面板共用的底层读写,创建一次(D5 十三)
let _floorIo = null;
export function getFloorIo() {
  if (!_floorIo) {
    _floorIo = createFloorIo({
      getContext: () => SillyTavern.getContext(),
      reportIncident,
      reportIncidentMerged,
      isChatSaving: readIsChatSaving,
      syncWorldBook: () => syncStatusToWorldBook(null, true),
      emitEvent: (name, payload) => SillyTavern.getContext()?.eventSource?.emit?.(name, payload),
      statusBodyFor,
      getStatusBodyKey,
      getPanelMode: getPanelModeSafe,
      isBeautifyEnabled: () => getStatusSettings().beautify_settings?.enabled === true,
      redrawFloor: (msgId) => window.TavernHelper?.setChatMessages?.([{ message_id: msgId }]),
      ..._hostOverrides,
    });
  }
  return _floorIo;
}

// 注入 runner 与 commit 的依赖(D0 七 六、实现期修订五 1)。isFloorWriteBlocked 不注入:commit 用自己的闸门,
// runner 用 commit 的,三方同一实现
function buildV7Deps() {
  return {
    getContext: () => SillyTavern.getContext(),
    getContextData,
    getStatusSettings,
    resolveStatusPipeline,
    getActiveModules,
    isBriefActive,
    getCardModuleConfig: () => {
      try {
        return getCardModuleConfig();
      } catch (e) {
        return null;
      }
    },
    getGlobalV7Config: () => {
      try {
        return getGlobalV7Config();
      } catch (e) {
        return null;
      }
    },
    getPanelMode: getPanelModeSafe,
    isMasterEnabled: isMasterEnabledSafe,
    requestStatusCompletion,
    getThinkingLevel,
    getStatusMaxOutput,
    getIncrementalChatContext,
    getCleanedContextForGC,
    getGCSettings,
    statusBodyFor,
    getStatusBodyKey,
    discardStaleStatusResult,
    shouldRequeueAfterStale,
    triggerStatusUpdate,
    throwIfStatusSyncAborted,
    describeStatusApiFailure,
    toastText,
    generateText,
    validateStatusData,
    getZodConfig: () => getStatusSettings().zod_settings || {},
    reportIncident,
    reportIncidentMerged,
    objectToYaml,
    yamlToObject,
    floorIo: getFloorIo(),
    genLifecycle,
    countdown: statusCountdown,
    getBusyInfo: getStatusBusyInfo,
    setGcPending,
    saveLastBadRaw,
    listCharacterChats,
    loadChatMessages,
    getWorldInfoBefore: getWorldInfoBeforeForStatus,
    ..._hostOverrides,
  };
}

// runner 与 commit 一律动态加载(D11 二 1):任一文件求值出错只上报 v7_load 并退回 v6 行为,
// 不拖垮记恶整体。先建 commit,再以同一实例建 runner,面板与设置界面经 getV7Commit 拿到的也是它。
// 失败结果同样缓存,只上报一次
let _v7 = null;
let _v7Load = null;
let _v7LoadError = null;
export function loadV7() {
  if (_v7Load) return _v7Load;
  const load = (async () => {
    try {
      const [commitMod, runnerMod] = await Promise.all([
        import("./v7/commit.js"),
        import("./v7/runner.js"),
      ]);
      const deps = buildV7Deps();
      const commit = commitMod.createV7Commit(deps);
      const runner = runnerMod.createV7Runner({ ...deps, commit });
      _v7 = { runner, commit };
      _v7LoadError = null;
      return { ok: true, runner, commit, error: null };
    } catch (err) {
      _v7 = null;
      _v7LoadError = String(err?.message || err);
      console.error("[记恶] v7 内核加载失败,状态更新按 v6 执行:", err);
      reportIncident("v7_load", `v7 内核加载失败:${_v7LoadError}`.slice(0, 500), String(err?.stack || "").slice(0, 2000), {
        pipeline: "v7",
        stage: "runner_commit",
      });
      return { ok: false, runner: null, commit: null, error: _v7LoadError };
    }
  })();
  _v7Load = load;
  return load;
}

export function getV7Runner() {
  return loadV7().then((r) => (r.ok ? r.runner : null));
}

export function getV7Commit() {
  return loadV7().then((r) => (r.ok ? r.commit : null));
}

export function getV7LoadError() {
  return _v7LoadError;
}

// 写入闸门(D5 七 2):转出 commit 实例上的同名方法,同步返回 {blocked, code, reason}。
// commit 尚未加载完时一律按阻断返回(并触发加载),调用方稍后重试即可
export function isFloorWriteBlocked(msgId, opts = {}) {
  if (_v7?.commit && typeof _v7.commit.isFloorWriteBlocked === "function") {
    return _v7.commit.isFloorWriteBlocked(msgId, opts);
  }
  if (_v7LoadError) return { blocked: true, code: "engine_error", reason: "v7 内核加载失败" };
  loadV7();
  return { blocked: true, code: "busy", reason: "v7 内核加载中,请稍后" };
}

// v7 卡的实时编辑写回(saveRealtimeStatusVariables 的 v7 分支):写最新状态楼(或 opts.msgId 指定的有自有快照的楼)
async function saveRealtimeViaV7(commit, statusObj, opts = {}) {
  const src =
    statusObj && typeof statusObj === "object" && !Array.isArray(statusObj) && Object.hasOwn(statusObj, "grudge_data")
      ? statusObj.grudge_data
      : statusObj;
  const newView = toStatusView(src && typeof src === "object" && !Array.isArray(src) ? src : {});
  const target = commit.resolveDirectTarget({ explicitIdx: opts?.msgId ?? null });
  if (!target?.ok) throw new Error(target?.reason || "本聊天还没有状态快照");
  let shownView = opts?.shownView;
  if (!shownView || typeof shownView !== "object") {
    const chat = SillyTavern.getContext().chat || [];
    const m = chat[target.idx];
    const own = m ? readOwnSnapshot(chat, target.idx, currentSwipeId(m), statusClsOpts()) : null;
    shownView = toStatusView(own?.data ?? {});
  }
  console.log(`[记恶] 实时状态编辑(v7) -> 写入最新状态楼 #${target.idx}`);
  const res = await commit.commitSnapshotEdit({
    msgId: target.idx,
    shownView,
    newView,
    source: "你",
    expect: opts?.expect ?? null,
  });
  if (!res?.ok) throw new Error(res?.reason || res?.code || "写入失败");
  return true;
}

// ---- 模块加载时的接线(只登记读取函数,不读聊天、不发请求)----
// 模块开关的读取口径接到本文件(开关的唯一来源,评审 R1-F10);倒计时读聊天与本文件同一口径;
// 主生成是否仍在流式输出由酒馆 streamingProcessor 判定(D5 七 6 isMainGenerationActive)
try {
  setEnabledModulesReader(getEnabledStatusModules);
  statusCountdown.configureCountdown({
    getChatInfo: () => {
      const c = safeStContext();
      return c ? { chatId: c.chatId ?? null, chat: c.chat } : null;
    },
  });
  genLifecycle.setGenerationProbe({ streamingActive: readStreamingActive });
} catch (e) {
  console.warn("[记恶] 状态模块接线出错:", e);
}
