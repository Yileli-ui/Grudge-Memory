import { getGrudgeConfig } from "./api.js"; // 引用你在 api.js 写的配置获取函数
import { processMacros, createRenderContext } from "./utils.js";
import { callBackend, getGuardConfig, redactKnownSecrets } from "./db_api.js";
import {
  getSmartCollectionId,
  reportIncident as reportIncidentRaw,
  isMasterEnabled,
} from "./utils.js";

// 本模块写事故一律先把当前嵌入/重排 key 原文替换成 ***
function reportIncident(module, reason, raw, extra = null) {
  return reportIncidentRaw(
    module,
    redactKnownSecrets(reason),
    redactKnownSecrets(raw),
    extra,
  );
}
import { getBm25BackendConfig } from "./bm25_logic.js";
import { defaultRagStrategy } from "../config/default_rag_strategy.js";

// 角色卡上只认这几项检索策略,其余(数量、相关性、近因加权、候选倍率、注入……)一律以全局设置为准。
// 卡上没存过检索策略时,直接用代码里的默认策略——不再往角色卡里写(2026-11-28)。
export const RAG_CARD_KEYS = [
  "distributed_retrieval",
  "virtual_time_mode",
  "strategy_settings",
  "holidays",
  "period_config",
];

// 取一张卡实际生效的检索策略部分(只含 RAG_CARD_KEYS;候选倍率不从卡上取)
export function cardRagStrategy(charExt) {
  const has = charExt && typeof charExt === "object" && Object.keys(charExt).length > 0;
  const src = has ? charExt : defaultRagStrategy;
  const out = {};
  for (const k of RAG_CARD_KEYS) {
    if (Object.hasOwn(src, k)) out[k] = structuredClone(src[k]);
  }
  if (out.strategy_settings && typeof out.strategy_settings === "object") {
    delete out.strategy_settings.candidate_multiplier;
  }
  return out;
}

// 🟢 [新增] 全局状态：当前是否为重绘 (Swipe)
let _isSwipeMode = false;
let _lastRetrievalPayload = null;

// 检索总预算:后端嵌入/重排/读盘都从中扣,须小于 callBackend 的 30 秒超时
const RETRIEVAL_BUDGET_MS = 24000;

// 同类检索故障 10 分钟内只上报一次、只提示一次;上报与提示分开计时,
// 静默调用(补读/实验室)只报不弹,不占用提示窗口
const INCIDENT_WINDOW_MS = 10 * 60 * 1000;
const _reportGate = new Map();
const _toastGate = new Map();
// 库维度不符的提示:每个聊天每个库只弹一次
const _dimToastShown = new Set();

function passGate(gate, key, now = Date.now()) {
  const last = gate.get(key);
  if (last && now - last < INCIDENT_WINDOW_MS) return false;
  gate.set(key, now);
  return true;
}

function formatClockTime(ts) {
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return "?";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

const CATEGORY_LABELS = {
  auth: "鉴权",
  quota: "余额",
  rate_limit: "限流",
  bad_request: "请求错误",
  server: "服务端",
  timeout: "超时",
  network: "网络",
  contract: "契约错误",
  cooldown: "冷却中",
  aborted: "已中止",
  dim_mismatch: "维度不符",
  mixed_model: "混模型",
  orphan: "孤儿条目",
  bad_name: "库名非法",
  unreachable: "后端连不上",
  http: "后端报错",
  response: "响应异常",
};

export function describeRetrievalCategory(category) {
  return CATEGORY_LABELS[category] || category || "未知";
}

function reportRetrievalIssue(module, category, reason, raw, extra, toastText, isSilent) {
  const key = `${module}:${category || "unknown"}`;
  if (passGate(_reportGate, key)) {
    reportIncident(module, reason, raw, { ...extra, category });
  }
  if (!isSilent && toastText && window.toastr && passGate(_toastGate, key)) {
    toastr.warning(toastText, "记恶 检索");
  }
}

// 检索响应里的诊断:重排失败、嵌入失败、冷却、库身份不符 → 事故日志 + 一次性提示
function handleRetrievalDiag(diag, { isSilent = false } = {}) {
  if (!diag || typeof diag !== "object") return;

  const cooldowns = Array.isArray(diag.cooldown?.active)
    ? diag.cooldown.active
    : [];
  const cooledChannels = new Set(cooldowns.map((c) => c.channel));

  // 本轮真实失败先报:事故里要留 HTTP 状态码与服务商错误码;同类冷却提示随后只补弹窗
  const rr = diag.rerank;
  if (rr && rr.enabled && !rr.ok && rr.category && rr.category !== "aborted") {
    reportRetrievalIssue(
      "rag_rerank",
      rr.category,
      `重排失败(${describeRetrievalCategory(rr.category)}${rr.status ? ` HTTP ${rr.status}` : ""}${rr.code != null ? ` code ${rr.code}` : ""}),已回退向量分装盘`,
      JSON.stringify(rr),
      {
        channel: "rerank",
        status: rr.status ?? null,
        code: rr.code ?? null,
        until: rr.until ?? null,
      },
      COOLDOWN_LIKE.has(rr.category) && cooledChannels.has("rerank")
        ? null
        : `重排失败(${describeRetrievalCategory(rr.category)}),本轮已按向量分装盘`,
      isSilent,
    );
  }

  const em = diag.embed;
  if (
    em &&
    em.ok === false &&
    em.category &&
    em.category !== "cooldown" &&
    em.category !== "aborted"
  ) {
    // 地址或 key 没填同样归在鉴权类,但提示要说清是本地配置缺失;
    // HTML 拦截页(代理/防火墙)归网络类且不冷却,提示里写明原因
    const emLabel =
      em.reason === "missing_config"
        ? "地址或 key 未配置"
        : em.reason === "intercepted_html"
          ? "非服务商响应,疑似代理或防火墙拦截"
          : describeRetrievalCategory(em.category);
    reportRetrievalIssue(
      "rag_embed",
      em.category,
      `查询向量化失败(${emLabel}${em.status ? ` HTTP ${em.status}` : ""}${em.code != null ? ` code ${em.code}` : ""}),本轮仅用 BM25`,
      JSON.stringify(em),
      {
        channel: "rag",
        status: em.status ?? null,
        code: em.code ?? null,
        until: em.until ?? null,
      },
      COOLDOWN_LIKE.has(em.category) && cooledChannels.has("embed")
        ? null
        : `查询向量化失败(${emLabel}),本轮仅用 BM25`,
      isSilent,
    );
  }

  for (const cd of cooldowns) {
    const module = cd.channel === "rerank" ? "rag_rerank" : "rag_embed";
    const what = cd.channel === "rerank" ? "重排" : "检索";
    const tail = cd.channel === "rerank" ? "本轮按向量分装盘" : "本轮仅用 BM25";
    reportRetrievalIssue(
      module,
      cd.category,
      `${what}凭据冷却中(${describeRetrievalCategory(cd.category)}),至 ${formatClockTime(cd.until)}`,
      JSON.stringify(cd),
      { channel: cd.channel === "rerank" ? "rerank" : "rag", fp: cd.fp, until: cd.until },
      `${what}因余额或凭据问题暂停到 ${formatClockTime(cd.until)},${tail}`,
      isSilent,
    );
  }

  const skipped = Array.isArray(diag.embed_guard?.skipped)
    ? diag.embed_guard.skipped
    : [];
  let chatId = "";
  try {
    chatId = SillyTavern.getContext().chatId || "";
  } catch (e) {}
  for (const s of skipped) {
    if (passGate(_reportGate, `rag_embed:dim_mismatch:${s.lib}`)) {
      reportIncident(
        "rag_embed",
        `库 ${s.lib} 与当前嵌入模型不符(${s.reason}:库 ${s.lib_dim ?? "?"} 维 / 查询 ${s.query_dim ?? "?"} 维),已跳过`,
        JSON.stringify(s),
        { channel: "rag", category: "dim_mismatch", lib: s.lib },
      );
    }
    const sessKey = `${chatId}|${s.lib}`;
    if (!isSilent && window.toastr && !_dimToastShown.has(sessKey)) {
      _dimToastShown.add(sessKey);
      toastr.warning(
        s.reason === "model_mismatch"
          ? `库 ${s.lib} 由其他嵌入模型写入(探针不一致),已跳过`
          : `库 ${s.lib} 维度 ${s.lib_dim ?? "?"} 与当前模型 ${s.query_dim ?? "?"} 不符,已跳过`,
        "记恶 检索",
      );
    }
  }
  if (diag.embed_guard?.probe_error) {
    reportRetrievalIssue(
      "rag_embed",
      `probe:${diag.embed_guard.probe_error}`,
      `库身份探针嵌入失败(${describeRetrievalCategory(diag.embed_guard.probe_error)}),本轮只按维度核对`,
      JSON.stringify(diag.embed_guard),
      { channel: "rag" },
      null,
      true,
    );
  }
  const warned = Array.isArray(diag.embed_guard?.warned)
    ? diag.embed_guard.warned
    : [];
  if (warned.length) {
    console.warn("[记恶 RAG] 库身份告警(未跳过):", warned);
  }
  // 混维/混模型库不再整库跳过,但必须让用户知道:事故按库 10 分钟一条,提示每个聊天每个库一次
  for (const w of warned) {
    if (w.reason !== "mixed_dims" && w.reason !== "mixed_model") continue;
    const what =
      w.reason === "mixed_dims"
        ? `库内向量维度不一致(${Array.isArray(w.lib_dims) ? w.lib_dims.join("/") : "?"}),检索只用与当前模型同维度(${w.query_dim ?? "?"})的条目`
        : "库内混有不同嵌入模型写入的向量";
    if (passGate(_reportGate, `rag_embed:${w.reason}:${w.lib}`)) {
      reportIncident(
        "rag_embed",
        `库 ${w.lib} ${what},建议完整重建`,
        JSON.stringify(w),
        { channel: "rag", category: w.reason, lib: w.lib },
      );
    }
    const sessKey = `${chatId}|${w.lib}|${w.reason}`;
    if (!isSilent && window.toastr && !_dimToastShown.has(sessKey)) {
      _dimToastShown.add(sessKey);
      toastr.warning(`库 ${w.lib} ${what},建议完整重建`, "记恶 检索");
    }
  }

  if (cooldowns.length || diag.cooldown) {
    import("./rag.js")
      .then((ui) => {
        if (ui.updateCooldownBanner) ui.updateCooldownBanner(cooldowns);
      })
      .catch(() => {});
  }
}

// 鉴权/余额失败会同时在冷却列表里出现,由冷却提示统一说明,不重复弹
const COOLDOWN_LIKE = new Set(["auth", "quota"]);

export function getLastRetrievalPayload() {
  return _lastRetrievalPayload;
}

// 🟢 [新增] 供 index.js 调用的设置函数
export function setSwipeState(isSwipe) {
  _isSwipeMode = !!isSwipe;
  console.log(
    `[记恶 RAG] 🔄 生成模式切换: ${isSwipe ? "Swipe (重绘)" : "Normal (普通)"}`,
  );
}

// [新增] 统一配置获取函数：角色卡配置 > 全局配置
export function getEffectiveSettings() {
  const context = SillyTavern.getContext();

  // 1. 获取全局配置 (Key: grudge_memory_system -> rag)
  // 这是 settings.json 里的内容
  const globalRaw =
    context.extensionSettings?.["grudge_memory_system"]?.rag || {};

  // 兼容处理：如果你全局里的 candidate_multiplier 在根目录，但在逻辑里我们需要它在 strategy_settings 里
  // 我们手动构造一个标准化的 globalSettings
  const globalSettings = {
    ...globalRaw,
    strategy_settings: {
      ...(globalRaw.strategy_settings || {}),
      // 如果 strategy_settings 里没有 multiplier，就去根目录拿，还没有就默认 2
      candidate_multiplier:
        globalRaw.strategy_settings?.candidate_multiplier ??
        globalRaw.candidate_multiplier ??
        2,
    },
  };

  // 2. 角色卡上的检索策略(只认 RAG_CARD_KEYS;卡上没存过就用默认策略)。
  // 角色下标 0 也是有效角色;卡上残留的 base_count 等全局项不再盖过界面上的全局设置
  let charSettings = {};
  const cid = context.characterId;
  if (cid !== undefined && cid !== null && context.characters?.[cid]) {
    const charExt = context.characters[cid].data?.extensions?.["grudge_rag_settings"];
    charSettings = cardRagStrategy(charExt);
  }

  // 3. 合并(全局 < 角色卡策略);策略细项按子键合并,候选倍率始终取全局
  const mergedSettings = { ...globalSettings, ...charSettings };
  mergedSettings.strategy_settings = {
    ...(globalSettings.strategy_settings || {}),
    ...(charSettings.strategy_settings || {}),
    candidate_multiplier: globalSettings.strategy_settings.candidate_multiplier,
  };

  return mergedSettings;
}

// ==========================================
// 🧠 核心逻辑：状态数据与规则引擎 (新增)
// ==========================================

/**
 * 获取 记恶 状态数据 (JSON)
 * 通过宏 {{get_message_variable::grudge_data}} 获取，支持解析 Date/Time/Player 等字段
 */
function getGrudgeStatusData() {
  try {
    // 1. 获取变量字符串
    // 注意：这里假设 grudge_data 存储的是 JSON 字符串
    const rawJson = processMacros("{{get_message_variable::grudge_data}}");

    if (!rawJson || rawJson.trim() === "" || rawJson.includes("{{")) {
      return null;
    }

    // 2. 解析 JSON
    const data = JSON.parse(rawJson);

    // 3. 提取内层数据 (兼容 { grudge_data: {...} } 或直接 {...} 结构)
    return data.grudge_data || data;
  } catch (e) {
    // 变量可能未定义或非 JSON，静默失败即可
    return null;
  }
}

/**
 * 根据路径获取值 (支持 Player.HP 这种写法)
 */
function getValueByPath(obj, path) {
  if (!obj || !path) return undefined;
  return path
    .split(".")
    .reduce(
      (acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined),
      obj,
    );
}

/**
 * 智能类型比较
 */
function smartCompare(actual, op, targetStr) {
  let target = targetStr;

  // A. 自动类型推断 (Target Value)
  // Boolean
  if (typeof target === "string") {
    const lower = target.toLowerCase();
    if (lower === "true") target = true;
    else if (lower === "false") target = false;
    // Number
    else if (!isNaN(Number(target)) && target.trim() !== "") {
      target = Number(target);
    }
  }

  // B. 操作符逻辑
  switch (op) {
    case "exists":
      return actual !== undefined && actual !== null;
    case "eq":
      return actual == target; // 弱类型相等 (兼容 "50" == 50)
    case "neq":
      return actual != target;
    case "gt":
      return Number(actual) > Number(target);
    case "lt":
      return Number(actual) < Number(target);
    case "gte":
      return Number(actual) >= Number(target);
    case "lte":
      return Number(actual) <= Number(target);
    case "includes":
      if (Array.isArray(actual)) return actual.includes(target);
      if (typeof actual === "string") return actual.includes(String(target));
      return false;
    case "not_includes":
      if (Array.isArray(actual)) return !actual.includes(target);
      if (typeof actual === "string") return !actual.includes(String(target));
      return true;
    default:
      return false;
  }
}

/**
 * 执行状态映射规则
 * @param {Object} data - grudge_data JSON 对象
 * @param {Array} rules - 配置中的 rules 数组
 * @returns {Array} - 命中的 Tag 列表
 */
function evaluateStatusRules(data, rules) {
  if (!data || !Array.isArray(rules) || rules.length === 0) return [];

  // 🔥 [新增] 创建标准化上下文 (注入 _user, _char 别名)
  // 这样 getValueByPath(ctx, "_user.HP") 就能自动指向 data["Player"]["HP"]
  const contextData = createRenderContext(data);

  const triggeredTags = new Set();

  rules.forEach((rule) => {
    // 🔥 [修改] 这里传入 contextData 而不是原始 data
    const actualValue = getValueByPath(contextData, rule.path);

    // 2. 比对
    const isHit = smartCompare(actualValue, rule.op, rule.value);

    if (isHit && rule.tag) {
      triggeredTags.add(rule.tag);
      // console.log(`[记恶 Logic] Rule Hit: ${rule.path} (${actualValue}) ${rule.op} ${rule.value} -> +${rule.tag}`);
    }
  });

  return Array.from(triggeredTags);
}

// ==========================================
// 🕒 辅助逻辑：时间、生理与状态
// ==========================================
/**
 * 递归查找对象中的时间字段
 * 支持 keys: date, time, year/month/day, 日期, 时间, etc.
 */
function findDateRecursive(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 3) return null;

  // 1. 定义可能的 Key 名称 (正则: 忽略大小写)
  // 匹配: date, time, now, current, 日期, 时间
  const timeKeyRegex = /^(date|time|current.*|日期|当前日期|时间|当前时间)$/i;

  // 2. 遍历当前层级
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string") {
      if (timeKeyRegex.test(key)) {
        // 1. 尝试用正则提取中文格式 (例如 "2025年6月15日 下午2点" -> 提取 2025, 6, 15)
        const cnMatch = value.match(
          /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/,
        );

        let dateToParse = value;
        if (cnMatch) {
          // 如果匹配到中文，强制拼装成标准格式 YYYY/MM/DD
          dateToParse = `${cnMatch[1]}/${cnMatch[2]}/${cnMatch[3]}`;
        }

        // 2. 尝试解析 (此时标准的会原样解析，中文的已经被清洗)
        const date = new Date(dateToParse);

        // 3. 简单的有效性检查 (排除 Invalid Date)
        if (!isNaN(date.getTime())) return date;
      }
    }
  }

  // 3. 如果当前层没找到，尝试深入一层 (比如 "世界": { ... })
  for (const value of Object.values(obj)) {
    if (typeof value === "object" && value !== null) {
      const result = findDateRecursive(value, depth + 1);
      if (result) return result;
    }
  }

  return null;
}

/**
 * 获取当前模拟时间 (Virtual Time Logic) - 修复版
 */
function getSimulationDate(settings, grudgeData) {
  const isVirtual = settings.virtual_time_mode;

  if (isVirtual && grudgeData) {
    // 🟢 策略 1: 深度递归查找 JSON 中的时间
    const jsonDate = findDateRecursive(grudgeData);
    if (jsonDate) {
      console.log(
        `[记恶 RAG] 🕒 捕获虚拟时间 (JSON): ${jsonDate.toLocaleString()}`,
      );
      return jsonDate;
    }
  }

  if (isVirtual) {
    // 🟡 策略 2: 回退到 Context 正则查找
    const context = SillyTavern.getContext();
    const chat = context.chat || [];
    const recentMsgs = chat.slice(-10).reverse();
    // 扩充正则以支持 YYYY/MM/DD
    const timeRegex =
      /\[(?:Time|Date|时间|日期)\s*[:：]\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2})/i;

    for (const msg of recentMsgs) {
      const match = (msg.mes || "").match(timeRegex);
      if (match && match[1]) {
        return new Date(match[1]);
      }
    }
  }

  if (isVirtual) {
    console.warn(
      "[记恶 RAG] ⚠️ 虚拟时间获取失败: 变量或聊天记录中未找到有效时间，将跳过时间相关策略。",
    );
    return null;
  }

  // 如果没开启虚拟时间，默认用真实时间
  return new Date();
}

/**
 * 修改版：只计算单个事件对象是否处于周期内
 * param: event { label, start_date, cycle_length, ... }
 */
function checkPeriodState(event, currentDate) {
  if (!event || !event.start_date) return false;

  let startDate;
  // 🛠️ 修复开始：处理不带年份的日期 (MM-DD)，强制绑定到当前虚拟年份
  // 避免因为年份不同 (如默认 2001) 导致的周期相位偏移
  const simpleDateRegex = /^(\d{1,2})[-/](\d{1,2})$/;
  const match = String(event.start_date).match(simpleDateRegex);

  if (match) {
    const year = currentDate.getFullYear(); // 使用当前虚拟时间的年份 (2025)
    const month = parseInt(match[1], 10) - 1; // JS 月份从 0 开始
    const day = parseInt(match[2], 10);
    startDate = new Date(year, month, day);
  } else {
    // 如果是完整日期 (2025-06-15)，则正常解析
    startDate = new Date(event.start_date);
  }
  // 🛠️ 修复结束

  if (isNaN(startDate.getTime())) return false;

  const cycleLength = event.cycle_length || 28;
  const duration = event.duration || 5;
  const rangeBefore = event.range_before || 0;
  const rangeAfter = event.range_after || 0;

  // 计算天数差
  const diffTime = currentDate.getTime() - startDate.getTime();
  const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

  // 计算当前处于周期的第几天 (0 ~ cycleLength-1)
  // 使用双重取模确保负数日期也能正确计算相位
  const dayInCycle = ((diffDays % cycleLength) + cycleLength) % cycleLength;

  // 1. 经前 (PMS)
  if (rangeBefore > 0 && dayInCycle >= cycleLength - rangeBefore) return true;
  // 2. 经期 (Duration)
  if (dayInCycle < duration) return true;
  // 3. 经后 (Aftercare)
  if (
    rangeAfter > 0 &&
    dayInCycle >= duration &&
    dayInCycle < duration + rangeAfter
  )
    return true;

  return false;
}

/**
 * 状态提取 (基于正则扫描最近上下文)
 * 修复：扫描范围跟随 UI 设置的 "vector_prompt" 中的 context.count
 */
function detectActiveStatus(labels, chatHistory) {
  if (!labels || labels.length === 0 || !chatHistory) return [];

  // 1. 获取全局配置
  const context = SillyTavern.getContext();
  const settings = context.extensionSettings?.["grudge_memory_system"]?.rag;

  // 2. 动态确定扫描行数
  let scanCount = 3; // 兜底默认值
  if (settings && Array.isArray(settings.vector_prompt)) {
    // 找到类型为 'context' 的配置项
    const ctxConfig = settings.vector_prompt.find(
      (item) => item.type === "context",
    );
    if (ctxConfig && ctxConfig.count) {
      scanCount = ctxConfig.count;
    }
  }

  // 3. 截取最近的 N 条消息
  const recentMsgs = chatHistory.slice(-scanCount);
  const recentText = recentMsgs.map((m) => m.mes).join("\n");

  const activeTags = [];

  // 英文标签按整词匹配(Sick 不会误中 Sickle);含中文等其它文字的标签按"包含"匹配——
  // 中文没有单词边界,原来一律按 \b 匹配,中文标签基本匹配不上(2026-11-28)
  const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lowerText = recentText.toLowerCase();
  labels.forEach((label) => {
    const lab = String(label ?? "").trim();
    if (!lab) return;
    const asciiWord = /^[A-Za-z0-9_\- ]+$/.test(lab);
    const hit = asciiWord
      ? new RegExp(`\\b${escRe(lab)}\\b`, "i").test(recentText)
      : lowerText.includes(lab.toLowerCase());
    if (hit) activeTags.push(label);
  });

  return activeTags;
}

// 获取后端可用向量库列表
// 1. 存入向量
export async function insertMemory(
  text,
  tags,
  timestamp,
  collectionId, // 这里通常由 UI 传入 context.chatId
  oldUuid = null,
  index = null,
  batchId = null,
) {
  const context = SillyTavern.getContext();
  const settings = getEffectiveSettings();

  // ✨ [修改点] 智能覆盖 collectionId
  // 如果传入的 collectionId 和当前的 chatId 去掉后缀后一致，说明是在操作当前聊天
  // 此时我们应用智能命名逻辑。如果传入的是其他 ID (比如在处理后台任务)，则保持原样。
  const currentChatId = context.chatId
    ? context.chatId.replace(/\.jsonl?$/i, "")
    : "";

  // 如果没有传 collectionId，或者传入的就是当前文件名，则使用增强版 ID
  if (!collectionId || collectionId === currentChatId) {
    collectionId = getSmartCollectionId();
    console.log(`[记恶 ID] 写入目标重定向为: ${collectionId}`);
  }

  // 检查 1: 总开关
  if (settings && settings.rag_enabled === false) {
    console.warn("[记恶 Debug] ⛔ 写入被拦截: rag_enabled is false");
    return null;
  }

  text = processMacros(text);
  if (!text || text.trim() === "") {
    console.warn("[记恶 RAG] 拒绝写入：内容为空");
    if (window.toastr)
      toastr.warning("切片内容为空，已跳过向量存入。", "记恶 检索");
    return { success: false, error: "Empty text" };
  }
  try {
    console.log(
      `[记恶 Debug] 🚀 发起写入请求: ID=${index}, Collection=${collectionId}`,
    );

    const bm25ConfigPackage = getBm25BackendConfig(collectionId);

    const response = await callBackend(
      "/insert",
      {
        text,
        tags,
        timestamp,
        collectionId,
        uuid: oldUuid,
        index: index,
        batch_id: batchId,
        bm25Config: bm25ConfigPackage,
      },
      "POST",
      30000,
      { quiet: true },
    );

    if (response && response.vectorId) {
      console.log(`[记恶] ✅ 向量更新成功. ID: ${response.vectorId}`);
      const idInfo = response.identity || null;
      if (idInfo && idInfo.reason === "mixed_model") {
        // 同维度的另一个模型写进来了:照常写入,但该库需要重建;事故与提示按库 10 分钟一次
        reportRetrievalIssue(
          "rag_embed",
          `mixed_model:${collectionId}`,
          `库 ${collectionId}: ${response.warning || "当前嵌入模型与库记录不同"}`,
          JSON.stringify({ collectionId, identity: idInfo }),
          { channel: "rag", lib: collectionId, reason: "mixed_model" },
          `当前嵌入模型与库 ${collectionId} 记录的模型不同,需重建该库`,
          false,
        );
      } else if (response.warning) {
        // 新库身份文件的探针嵌入失败、守卫关闭时混维写入、模型未能核对等:不阻塞写入,只记事故日志
        reportRetrievalIssue(
          "rag_embed",
          "identity_warning",
          `库 ${collectionId} 身份文件: ${response.warning}`,
          JSON.stringify({ collectionId, warning: response.warning, identity: idInfo }),
          { channel: "rag" },
          null,
          true,
        );
      }
      if (window.toastr) {
        toastr.success(
          "向量化完成，已成功存入数据库！",
          "记恶 检索",
          { timeOut: 3000 }, // 3秒后消失
        );
      }
      try {
        if (context.chatId && context.chatMetadata) {
          // 读取当前关联列表 (如果没有则初始化为空数组)
          const activeFiles =
            context.chatMetadata["grudge_rag_active_files"] || [];

          // 如果列表中还没有这个 ID (注意：collectionId 已经是经过 getSmartCollectionId 处理过的带下划线的 ID)
          if (!activeFiles.includes(collectionId)) {
            console.log(
              `[记恶 Auto-Bind] 检测到新数据库连接: ${collectionId}，正在自动绑定...`,
            );

            // 1. 更新内存中的 metadata
            activeFiles.push(collectionId);
            context.chatMetadata["grudge_rag_active_files"] = activeFiles;

            // 2. 持久化保存 metadata
            await context.saveMetadata();

            // 3. (可选) 尝试通知 UI 刷新，如果 rag.js 已经加载
            // 使用动态导入避免循环依赖
            import("./rag.js")
              .then((ui) => {
                if (ui.initRagSettings && document.getElementById("tab-rag")) {
                  // 重新初始化以刷新列表显示
                  ui.initRagSettings();
                }
              })
              .catch((e) => console.warn("[记恶 Auto-Bind] UI 刷新跳过:", e));
          }
        }
      } catch (bindErr) {
        console.warn(
          "[记恶 Auto-Bind] 自动绑定失败，但不影响向量写入:",
          bindErr,
        );
      }
      return { success: true, vectorId: response.vectorId };
    } else {
      return { success: false, error: "后端未返回有效 ID" };
    }
  } catch (e) {
    console.error("[记恶 Debug] 💥 向量存入过程发生异常:", e);
    const category = e?.data?.category || null;
    if (category === "cooldown" || category === "auth" || category === "quota") {
      // 冷却期每条写入都会快速失败,逐条红框没有信息量:10 分钟内只提示一次
      const until = e?.data?.until;
      reportRetrievalIssue(
        "rag_embed",
        category,
        `向量写入失败(${describeRetrievalCategory(category)}): ${e.message}`,
        JSON.stringify(e.data || {}),
        { channel: "rag", until: until ?? null },
        `向量写入暂停${until ? `到 ${formatClockTime(until)}` : ""}(余额或凭据问题),本次切片未写入`,
        false,
      );
    } else {
      if (category === "dim_mismatch") {
        if (passGate(_reportGate, `rag_embed:insert_dim:${collectionId}`)) {
          reportIncident(
            "rag_embed",
            `向量写入被拒绝(维度不符): ${e.message}`,
            JSON.stringify(e.data || {}),
            { channel: "rag", category },
          );
        }
      } else {
        // 其余写入失败(限流/服务端/超时/网络/契约/后端连不上)同类 10 分钟记一条
        const kind = category || e?.kind || "unknown";
        if (passGate(_reportGate, `rag_embed:insert:${kind}`)) {
          reportIncident(
            "rag_embed",
            `向量写入失败(${describeRetrievalCategory(kind)}): ${e.message}`,
            JSON.stringify(e.data || {}),
            {
              channel: "rag",
              category,
              kind: e?.kind || null,
              status: e?.data?.status ?? null,
              code: e?.data?.code ?? null,
            },
          );
        }
      }
      if (window.toastr) {
        toastr.error("向量化失败: " + e.message, "记恶 检索错误");
      }
    }
    return { success: false, error: e.message, category };
  }
}
function sanitizeId(id) {
  if (!id) return "";
  // 这一步很关键：把空格和特殊符号都变成下划线，和后端逻辑保持一致
  return id.replace(/[^a-zA-Z0-9@\-\._\u4e00-\u9fa5]/g, "_");
}

// 2. 查询向量 (双轨并发版：Chat + KB)
export async function queryDual({
  searchText,
  bm25SearchText,
  currentChatId,
  extraChatFiles,
  excludeIds,
  isSilent = false,
  skipEcho = false, // 🆕 audit 修(#7):recall 离轴补读只读不写回响状态,防清洗主检索的跨轮记忆
  bm25Configs,
  kbPayload, // ✨ 确保这一行加上了！
}) {
  const showToast = (msg, type = "info", title = "记恶 检索") => {
    if (!isSilent && window.toastr) {
      if (type === "error") toastr.error(msg, title);
      else if (type === "warning") toastr.warning(msg, title);
      else toastr.info(msg, title);
    }
  };

  const context = SillyTavern.getContext();
  const settings = getEffectiveSettings();

  // ============== 总开关拦截 ==============
  if (!isMasterEnabled()) {
    console.warn("[记恶 RAG] 插件总开关已关闭，阻断检索请求。");
    return { chat_results: [], kb_results: [] };
  }
  if (settings && settings.rag_enabled === false) {
    console.warn("[记恶 RAG] 总开关已关闭，阻断检索请求。");
    return { chat_results: [], kb_results: [] };
  }

  // ============== 2. ID 清洗与智能合并 ==============
  const clean = (id) => {
    if (!id) return "";
    return id.replace(/[^a-zA-Z0-9@\-\._\u4e00-\u9fa5]/g, "_");
  };

  let rawMainId = getSmartCollectionId() || currentChatId || "";
  let cleanMainId = clean(rawMainId);
  let finalChatIds = [];

  // 🔥 核心修改：判断优先级 🔥
  // 情况 A: 用户在 UI 上有明确配置 (extraChatFiles 是数组，哪怕是空数组)
  // 此时完全遵从 UI，不再强行添加当前聊天 ID
  if (Array.isArray(extraChatFiles)) {
    console.log(
      `[记恶 RAG] 🛡️ 采用 UI 绑定列表 (${extraChatFiles.length} 个)`,
    );
    // 清洗列表
    let cleanExtras = extraChatFiles.map((id) => clean(id));
    // 去重并过滤空值
    finalChatIds = [...new Set(cleanExtras)].filter(Boolean);
  }
  // 情况 B: 没有任何配置 (undefined)，通常是刚创建聊天且未打开过设置
  // 此时保持原有逻辑：默认检索当前聊天
  else {
    console.log(
      `[记恶 RAG] ⚠️ 无 UI 配置，回退至默认当前聊天: ${cleanMainId}`,
    );
    finalChatIds = [cleanMainId].filter(Boolean);
  }

  // 打印最终决定检索的列表
  console.log(`[记恶] 🟢 最终检索列表: [${finalChatIds.join(", ")}]`);

  // KB 清洗 (保持不变)
  const finalKbContext = kbPayload?.kbContext || { ids: [], strategy: {} };

  if (finalChatIds.length === 0 && finalKbContext.ids.length === 0) {
    console.warn("[记恶 RAG] 未指定任何数据库，跳过检索");
    showToast("当前未绑定任何聊天或知识库，跳过检索。", "info");
    return { chat_results: [], kb_results: [] };
  }

  // ============== 3. 空文本拦截 (最有可能的罪魁祸首) ==============
  searchText = processMacros(searchText || "");
  let finalBm25Text = bm25SearchText || "";
  if (
    (!searchText || searchText.trim() === "") &&
    (!finalBm25Text || finalBm25Text.trim() === "")
  ) {
    console.warn("[记恶 RAG] 提取到的检索词全部为空，跳过向后端发送请求。");
    showToast("检索文本全部为空 (正则可能填写错误)，跳过检索。", "warning");
    return { chat_results: [], kb_results: [] };
  }

  // ============================================
  // 🧠 构建 Chat 策略 (复用原有的复杂逻辑)
  // ============================================
  // 定义硬编码默认值
  const defaultStrat = {
    candidate_multiplier: 2,
    important: { labels: ["Important"], count: 1 },
    diversity: { count: 2 },
    special: { count: 1 },
    status: { labels: ["Sick"], count: 1 },
    period: { labels: ["Period"], count: 1 },
  };

  // 获取配置
  const userStrat = settings?.strategy_settings || {};
  const baseCount = settings?.base_count || 2;
  const minScore = settings?.min_score || 0.2;
  const isDistributed = settings?.distributed_retrieval ?? true;

  // 深度合并配置
  const stratConfig = {
    candidate_multiplier:
      userStrat.candidate_multiplier ?? defaultStrat.candidate_multiplier,
    important: { ...defaultStrat.important, ...userStrat.important },
    diversity: { ...defaultStrat.diversity, ...userStrat.diversity },
    special: { ...defaultStrat.special, ...userStrat.special },
    status: { ...defaultStrat.status, ...userStrat.status },
    period: { ...defaultStrat.period, ...userStrat.period },
  };

  // --- 智能感知模块 (Context Awareness) ---
  // 0. 获取状态数据
  const grudgeData = getGrudgeStatusData();

  // 1. 虚拟时间 (现在可能返回 null)
  const simDate = getSimulationDate(settings, grudgeData);

  // 2. 节日判定 (🔥 加个 if simDate)
  let activeHolidayTags = [];
  if (simDate) {
    activeHolidayTags = checkActiveHoliday(settings?.holidays, simDate);
  }

  // 3. 周期判定 (🔥 加个 if simDate)
  const pConfig = settings?.period_config || {};
  let activeTimeTags = [];
  let definedCyclicLabels = [];

  if (pConfig.enabled !== false && Array.isArray(pConfig.events)) {
    pConfig.events.forEach((event) => {
      if (event.label) definedCyclicLabels.push(event.label.toLowerCase());

      // 只有当 simDate 存在时，才去计算周期
      if (simDate && checkPeriodState(event, simDate)) {
        activeTimeTags.push(event.label);
      }
    });
  }
  // 4. 状态/正则判定
  const configuredStatusLabels = stratConfig.status?.labels || [];
  const regexTags = detectActiveStatus(configuredStatusLabels, context.chat);
  const ruleTags = evaluateStatusRules(grudgeData, stratConfig.status?.rules);
  let rawStatusTags = [...new Set([...regexTags, ...ruleTags])];

  // 5. 标签劫持逻辑
  const statusTagsToHijack = rawStatusTags.filter((t) =>
    definedCyclicLabels.includes(t.toLowerCase()),
  );
  const finalStatusTags = rawStatusTags.filter(
    (t) => !definedCyclicLabels.includes(t.toLowerCase()),
  );
  let finalCyclicTags = [
    ...new Set([...activeTimeTags, ...statusTagsToHijack]),
  ];
  let isPeriodActive = finalCyclicTags.length > 0;

  if (activeHolidayTags.length > 0) {
    console.log(`[记恶 RAG] 🎉 节日触发: ${activeHolidayTags.join(", ")}`);
  }

  // 2. 周期/事件日志
  if (isPeriodActive) {
    console.log(
      `[记恶 RAG] 🩸 周期/事件活跃 (Count=${stratConfig.period?.count}): ${finalCyclicTags.join(", ")}`,
    );
  }

  // 3. 状态触发日志
  if (finalStatusTags.length > 0) {
    console.log(
      `[记恶 RAG] 🚑 状态触发 (Count=${stratConfig.status?.count}): ${finalStatusTags.join(", ")}`,
    );
  }

  // 🆕 audit 修(时间衰减叙事轴):把当前最大批次号带给后端,衰减轴从墙钟改
  // 批距(RP 的"时间"是故事进度不是物理日历)。直接读 chatMetadata 避免
  // 反向 import summary_logic(它已 import 本模块,会加深循环依赖)。
  let currentMaxBatchId = -1;
  try {
    const rawIdx = context.chatMetadata?.grudge_last_summarized_index;
    if (Number.isFinite(Number(rawIdx))) currentMaxBatchId = Number(rawIdx);
  } catch {}

  // 构建 Chat 策略 Payload
  const chatStrategyPayload = {
    enabled: isDistributed,
    recent_weight: settings?.recent_weight || 0,
    current_session_id: cleanMainId,
    current_max_batch_id: currentMaxBatchId,
    global_multiplier: stratConfig.candidate_multiplier,
    min_score: minScore,
    // 融合名次:relevance=按相关度(缺省),legacy=旧的按列表位置
    fusion_rank: settings?.fusion_rank_mode ?? "relevance",
    steps: [
      { type: "base", count: baseCount },
      {
        type: "important",
        count: stratConfig.important.count,
        labels: stratConfig.important.labels,
      },
      {
        type: "status",
        count: stratConfig.status.count,
        labels: finalStatusTags,
      },
      {
        type: "period",
        count: isPeriodActive ? stratConfig.period.count : 0,
        labels: finalCyclicTags,
      },
      {
        type: "special",
        count: activeHolidayTags.length > 0 ? stratConfig.special.count : 0,
        labels: activeHolidayTags,
      },
      { type: "diversity", count: stratConfig.diversity.count },
    ],
  };

  // ============================================
  // 🚀 发送请求
  // ============================================
  try {
    const fullConfig = getGrudgeConfig(); // 获取包含 api 的总配置
    const embedApiConfig = fullConfig?.api?.rag || {};
    const rerankApiConfig = fullConfig?.api?.rerank || {}; // 提取重排 API 配置

    const isRerankEnabled = settings?.rerank_enabled === true;
    const rerankCount = settings?.rerank_count || 30;

    let response = null;
    let attempt = 0;
    const maxAttempts = 3;
    let lastError = null;

    while (attempt < maxAttempts) {
      try {
        response = await callBackend(
          "/query",
          {
            searchText,
            bm25SearchText: finalBm25Text,
            apiConfig: embedApiConfig,
            ignore_ids: excludeIds || [],
            sessionId: cleanMainId,
            is_swipe: _isSwipeMode,
            skip_echo: !!skipEcho, // 🆕 后端跳过 processEchoLogic+saveSession(只读检索)
            budget_ms: RETRIEVAL_BUDGET_MS,
            guardConfig: getGuardConfig(),
            rerankConfig: {
              enabled: isRerankEnabled,
              count: rerankCount,
              api: rerankApiConfig,
            },
            echoConfig: {
              max_count: settings?.echo_max_count ?? 10,
              base_life: settings?.base_life ?? 1,
              imp_life: settings?.imp_life ?? 2,
            },
            chatContext: {
              ids: finalChatIds,
              strategy: chatStrategyPayload,
            },
            kbContext: finalKbContext,
            bm25Configs: bm25Configs,
          },
          "POST",
          30000,
          { quiet: true },
        );
        if (!response) {
          throw new Error("后端未返回任何数据 (网络或服务异常)");
        }
        if (response.error || response.success === false) {
          throw new Error(
            response.error || response.message || "后端返回了失败状态",
          );
        }
        // 如果数据结构完全不对（连空数组都没有），同样视为崩溃
        if (
          !response.chat_results &&
          !response.kb_results &&
          !response.merged_chat_results
        ) {
          throw new Error("后端返回了异常的数据结构 (API可能已崩溃)");
        }
        break; // 请求成功，跳出重试循环
      } catch (e) {
        attempt++;
        lastError = e;
        // 使用 e.message 或 e 本身，防止拿到的是一个复杂对象
        const errorDetail =
          e.message || (typeof e === "string" ? e : "未知原因");
        console.warn(
          `[记恶 RAG] ⚠️ 检索请求尝试 ${attempt}/${maxAttempts} 失败(${e?.kind || "response"}):`,
          errorDetail,
        );

        // 只有后端本身连不上才重发:超时或后端报错时旧请求可能仍在后端执行,
        // 重发只会叠加请求;后端的降级结果是成功响应,不会走到这里
        if (e?.kind === "unreachable" && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1500)); // 静默等待1.5秒后重试
        } else {
          response = null; // 彻底失败后，清空 response 确保进入下方的拦截逻辑
          break;
        }
      }
    }

    if (!response) {
      console.error("[记恶 RAG] 💥 双轨检索失败，已放弃:", lastError);
      if (lastError) {
        const kind = lastError.kind || "response";
        const key = `rag_query:${kind}`;
        if (passGate(_reportGate, key)) {
          reportIncident(
            "rag_query",
            `检索请求失败(${kind}${lastError.status ? ` HTTP ${lastError.status}` : ""}): ${lastError.message}`,
            JSON.stringify(lastError.data || {}),
            { channel: "rag", kind, attempts: attempt },
          );
        }
      }
      return {
        chat_results: [],
        kb_results: [],
        bm25_chat_results: [],
        bm25_kb_results: [],
        _is_critical_failure: true, // 🟢 增加彻底失败标记供拦截器读取
        _error_msg: lastError ? lastError.message : "未知网络或服务错误",
        _error_kind: lastError?.kind || "response",
        _attempts: attempt,
      };
    }

    try {
      handleRetrievalDiag(response.diag, { isSilent });
    } catch (diagErr) {
      console.warn("[记恶 RAG] 检索诊断处理失败(不影响结果):", diagErr);
    }

    // audit 修(recall 离轴污染):skipEcho 的补读查询不许覆盖主检索快照——
    // 否则本轮第二次补读起,排除集读到的"主检索命中"已被补读自己顶掉,
    // 检索日志面板也会被离轴查询污染。
    if (!skipEcho) {
      _lastRetrievalPayload = {
        query: searchText,
        bm25Query: finalBm25Text,
        ...response,
      };
    }
    if (
      response &&
      response._debug_logs &&
      Array.isArray(response._debug_logs)
    ) {
      const logs = response._debug_logs;
      const totalCount =
        (response.chat_results?.length || 0) +
        (response.kb_results?.length || 0);

      /* console.groupCollapsed(
        `%c[记恶 RAG] 🕵️ 检索报告 | 命中: ${totalCount} | 日志: ${logs.length} 条`,
        "color: #22d3ee; font-weight: bold; background: #0f172a; padding: 2px 6px; border-radius: 4px;",
      ); */

      logs.forEach((log) => {
        // 🎨 样式区分：Echo 系统用紫色，普通检索用青色
        const isEcho = (log.step || "").includes("Echo");

        const stepColor = isEcho ? "#d8b4fe" : "#67e8f9"; // 紫色 vs 青色
        const stepLabel = `[${log.step}]`.padEnd(15, " ");

        // 构建元数据字符串 (库名 + 分数 + ID)
        let metaParts = [];
        if (log.library) metaParts.push(log.library);
        if (log.uniqueID && log.uniqueID !== "-")
          metaParts.push(`ID:${log.uniqueID}`);
        if (log.score && log.score !== "-") metaParts.push(`Sc:${log.score}`);
        const metaStr =
          metaParts.length > 0 ? `[${metaParts.join(" | ")}]` : "";

        // 打印
        console.log(
          `%c${stepLabel}%c ${metaStr} %c${log.tags || log.info || ""}`,
          `color: ${stepColor}; font-weight: bold; font-family: monospace;`, // Step 样式
          "color: #94a3b8; font-size: 0.9em;", // Meta 样式 (灰色)
          "color: inherit;", // 内容默认颜色
        );
      });

      console.groupEnd();
    }
    // 调试日志回传 UI (合并 Chat 和 KB 的日志，或者只传 Chat 的)
    // 目前后端只返回了 Chat 的 debug 记录在 _debug_logs 中，如果需要 KB 的也可以让后端加
    // audit 修:skipEcho 补读不顶掉全局检索日志面板(它应始终显示主检索)
    if (!skipEcho && response && response._debug_logs) {
      import("./rag.js")
        .then((uiModule) => {
          if (uiModule.updateLastRetrievalResult) {
            uiModule.updateLastRetrievalResult({
              query: searchText,
              ...response, // 🟢 [修改] 展开所有后端返回的字段（包含 vector_chat_results, _debug_logs 等）
            });
          }
        })
        .catch((e) => console.warn(e));
    }

    return {
      chat_results: response.chat_results || [],
      kb_results: response.kb_results || [],
      bm25_chat_results: response.bm25_chat_results || [],
      bm25_kb_results: response.bm25_kb_results || [],
      merged_chat_results: response.merged_chat_results || [],
      merged_kb_results: response.merged_kb_results || [],
      diag: response.diag || null,
    };
  } catch (e) {
    console.error("[记恶 RAG] 双轨检索发生致命异常:", e);
    return {
      chat_results: [],
      kb_results: [],
      bm25_chat_results: [],
      bm25_kb_results: [],
      _is_critical_failure: true, // 🟢 发生代码级别错误时同样拦截
      _error_msg: e.message,
    };
  }
}

// 3. 删除向量 (✨ 已修复：复用 callBackend，解决路径和权限问题)
// keepBm25:true =「仅删除向量文件」,关键词库里这一段留着;缺省连关键词索引一起删(删总结时用)
export async function deleteMemory(collectionId, index, { keepBm25 = false } = {}) {
  const context = SillyTavern.getContext();
  const settings = context.extensionSettings?.["grudge_memory_system"]?.rag;
  if (settings && settings.rag_enabled === false) {
    console.warn("[记恶 RAG] 总开关已关闭，阻断向量删除操作。");
    return null;
  }
  if (!collectionId || index === undefined) return;

  try {
    const response = await callBackend("/delete", {
      collectionId: collectionId,
      // 🔥 修改点：移除 parseInt，直接传 raw value
      // 这样 "1_1" 才能原样传给后端
      index: index,
      keepBm25: keepBm25 === true,
    });

    console.log(`[记恶 Client] 后端删除响应:`, response);
    return response;
  } catch (err) {
    console.error("[记恶 Client] 删除向量失败:", err);
    // 不抛出错误，以免阻断前端删除 UI，只弹窗警告
    if (window.toastr) {
      toastr.warning("删除这段记忆的向量失败:" + err.message, "记恶");
    }
  }
}

// 🔥 4. 新增：批量删除向量
export async function deleteBatchMemory(collectionId, batchId) {
  const context = SillyTavern.getContext();
  const settings = context.extensionSettings?.["grudge_memory_system"]?.rag;
  if (settings && settings.rag_enabled === false) {
    console.warn("[记恶 RAG] 总开关已关闭，阻断批量删除操作。");
    return null;
  }
  if (!collectionId || batchId === undefined) return;

  try {
    const response = await callBackend("/delete_batch", {
      collectionId: collectionId,
      batch_id: batchId,
    });

    console.log(`[记恶 Client] Batch ${batchId} 向量清理响应:`, response);
    return response;
  } catch (err) {
    console.error("[记恶 Client] 批量删除失败:", err);
    if (window.toastr) {
      toastr.warning("后端批量清理失败: " + err.message);
    }
  }
}

/**
 * 检查日期是否命中节日 (修改版：支持同时触发多个节日)
 * 返回数组，例如 ["Birthday", "Christmas"]
 */
function checkActiveHoliday(holidays, currentDate) {
  if (!holidays || !Array.isArray(holidays) || holidays.length === 0) return []; // 返回空数组

  const activeHolidays = []; // 存储所有命中的节日
  const now = new Date(currentDate);
  now.setHours(0, 0, 0, 0);
  const currentYear = now.getFullYear();

  for (const h of holidays) {
    if (!h.date) continue;

    const [mm, dd] = h.date.split(/[-/]/).map(Number);
    if (!mm || !dd) continue;

    const targetDate = new Date(currentYear, mm - 1, dd);
    targetDate.setHours(0, 0, 0, 0);

    const diffTime = targetDate.getTime() - now.getTime();
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

    const rangeBefore = h.range_before || 0;
    const rangeAfter = h.range_after || 0;

    let isHit = false;
    if (diffDays === 0) {
      isHit = true;
    } else if (diffDays > 0) {
      if (diffDays <= rangeBefore) isHit = true;
    } else {
      if (Math.abs(diffDays) <= rangeAfter) isHit = true;
    }

    if (isHit) {
      activeHolidays.push(h.name);
      // 注意：这里删除了 return，继续循环检查下一个节日
    }
  }
  return activeHolidays;
}
