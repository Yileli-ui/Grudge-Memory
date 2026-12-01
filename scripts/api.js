import {
  tagApiError,
  normalizeFinishReason,
  normalizeOpenAIUsage,
  normalizeGoogleUsage,
} from "./api_errors.js";
export { classifyApiError } from "./api_errors.js";
import { esc, card, row, sw, sel, num, txt, btn, iconBtn, foot, saveBtn, tag, scope, callout, toast, confirm, prompt } from "./mainpanel/kit.js";
import { onPageShow } from "./mainpanel/shell.js";

// 1. 定义插件的唯一 ID (非常重要，不要和别的插件重复)
const MODULE_NAME = "grudge_memory_system";

// 2. 定义默认配置结构
const defaultSettings = {
  api: {
    llm: {
      source: "openai",
      url: "",
      key: "",
      model: "",
      stream: false,
      temperature: 1.0,
      max_output: 8192,
      current_channel: "默认渠道",
    },
    status: {
      source: "openai",
      url: "",
      key: "",
      model: "",
      stream: false,
      temperature: 0.5,
      max_output: 8192,
      current_channel: "默认渠道",
    },
    rag: {
      source: "openai",
      url: "",
      key: "",
      model: "",
      current_channel: "默认渠道",
    },
    rerank: {
      url: "",
      key: "",
      model: "",
      timeout: 15,
      current_channel: "默认渠道",
    },
  },
  // 🟢 新增：渠道预设仓库
  api_profiles: {
    llm: { 默认渠道: {} },
    status: { 默认渠道: {} },
    rag: { 默认渠道: {} },
    rerank: { 默认渠道: {} },
  },
};

/**
 * 核心：获取 SillyTavern 的扩展上下文
 * 这里包含了 settings 对象和保存函数
 */
function getStContext() {
  // @ts-ignore
  return window.SillyTavern.getContext();
}

function createAbortError() {
  if (typeof DOMException !== "undefined") {
    return new DOMException("请求已取消", "AbortError");
  }

  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function attachAbortHandler(signal, onAbort) {
  if (!signal) return () => {};

  if (signal.aborted) {
    onAbort();
    return () => {};
  }

  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * 🌐 纯后端代理请求函数
 * @param {string} targetUrl - 目标地址
 * @param {{method?: string, headers?: Record<string, string>, body?: any, isStream?: boolean, signal?: AbortSignal}} [options={}] - 请求配置
 */
async function proxyFetch(targetUrl, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    isStream = false,
    signal,
  } = options;
  const stWindow = /** @type {any} */ (window);
  throwIfAborted(signal);

  // 🚗 路线 A：非流式请求 (保持不变，绝对安全)
  if (!isStream) {
    return new Promise((resolve, reject) => {
      let finished = false;
      let removeAbortHandler = () => {};

      const finish = (callback) => {
        if (finished) return;
        finished = true;
        removeAbortHandler();
        callback();
      };

      const jqXHR = stWindow.$.ajax({
        url: "/api/plugins/grudge-rag/proxy/forward",
        type: "POST",
        contentType: "application/json",
        data: JSON.stringify({
          targetUrl,
          method,
          headers,
          body,
          isStream: false,
        }),
        success: function (/** @type {any} */ data) {
          finish(() => {
            resolve({
              ok: true,
              status: 200,
              json: async () => data,
              text: async () =>
                typeof data === "object" ? JSON.stringify(data) : data,
            });
          });
        },
        error: function (/** @type {any} */ jqXHR, textStatus) {
          if (textStatus === "abort" || signal?.aborted) {
            finish(() => reject(createAbortError()));
            return;
          }

          // Retry-After 与后端的代理错误头交给错误分类用;旧后端没有这两个头
          finish(() => {
            resolve({
              ok: false,
              status: jqXHR.status,
              retryAfter: jqXHR.getResponseHeader?.("Retry-After") || null,
              proxyError: jqXHR.getResponseHeader?.("X-Grudge-Proxy-Error") || null,
              text: async () => jqXHR.responseText || "请求失败",
            });
          });
        },
      });

      removeAbortHandler = attachAbortHandler(signal, () => {
        if (finished) return;
        jqXHR.abort();
        finish(() => reject(createAbortError()));
      });
    });
  }

  // 🚀 路线 B：流式请求 (挂载到 $.ajax，模拟 Fetch 的 ReadableStream)
  return new Promise((resolve, reject) => {
    let handledLength = 0;
    /** @type {ReadableStreamDefaultController | undefined} */
    let streamController;
    let responseResolved = false;
    let finished = false;
    let removeAbortHandler = () => {};

    const finish = (callback = null) => {
      if (finished) return;
      finished = true;
      removeAbortHandler();
      if (callback) callback();
    };

    // 构造一个标准的可读流，用来完美骗过后续的 response.body.getReader()
    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
    });

    const jqXHR = stWindow.$.ajax({
      url: "/api/plugins/grudge-rag/proxy/forward",
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({
        targetUrl,
        method,
        headers,
        body,
        isStream: true,
      }),
      xhr: function () {
        const xhr = new window.XMLHttpRequest();

        // 1. 监听 HTTP 状态 (当后端 Headers 响应完毕时触发)
        xhr.addEventListener("readystatechange", function () {
          if (signal?.aborted) return;

          if (xhr.readyState === 2 && !responseResolved) {
            if (xhr.status >= 200 && xhr.status < 300) {
              responseResolved = true;

              // 🟢 核心修复：直接使用浏览器的原生 Response 包装流
              // 这样包装出来的对象，天生自带 .json() / .text() 方法！
              resolve(
                new Response(stream, {
                  status: xhr.status,
                  statusText: xhr.statusText,
                }),
              );
            }
          }
        });

        // 2. 监听流式数据的增量进度
        xhr.addEventListener("progress", function () {
          if (signal?.aborted) return;

          if (xhr.status >= 200 && xhr.status < 300) {
            // 截取自上次处理之后的新文本
            const newText = xhr.responseText.substring(handledLength);
            handledLength = xhr.responseText.length;

            if (newText && streamController) {
              // 编码为 Uint8Array (与原生 Fetch 流保持数据类型一致)
              streamController.enqueue(new TextEncoder().encode(newText));
            }
          }
        });

        return xhr;
      },
      success: function () {
        if (signal?.aborted) return;

        // 请求正常结束，关闭流
        if (streamController) streamController.close();
        finish();
      },
      error: function (/** @type {any} */ jqXHR, textStatus) {
        if (textStatus === "abort" || signal?.aborted) {
          const abortError = createAbortError();
          if (!responseResolved) {
            finish(() => reject(abortError));
          } else if (streamController) {
            streamController.error(abortError);
            finish();
          }
          return;
        }

        // 🟢 顺手把这里的 any 也补上
        if (!responseResolved) {
          // 如果一开局就因为 403 CSRF 炸了，直接按 fetch 失败处理
          finish(() => {
            resolve({
              ok: false,
              status: jqXHR.status,
              retryAfter: jqXHR.getResponseHeader?.("Retry-After") || null,
              proxyError: jqXHR.getResponseHeader?.("X-Grudge-Proxy-Error") || null,
              text: async () => jqXHR.responseText || "流式请求连接失败",
            });
          });
        } else {
          // 如果是半路断网，向流抛出异常
          if (streamController)
            streamController.error(
              tagApiError(new Error("Stream terminated early"), { kind: "network" }),
            );
          finish();
        }
      },
    });

    removeAbortHandler = attachAbortHandler(signal, () => {
      if (finished) return;

      const abortError = createAbortError();
      jqXHR.abort();
      if (finished) return;

      if (!responseResolved) {
        finish(() => reject(abortError));
      } else if (streamController) {
        streamController.error(abortError);
        finish();
      }
    });
  });
}

/**
 * 获取当前插件的配置（对外暴露的辅助函数）
 * 如果没有配置，会自动初始化默认值
 */
export function getGrudgeConfig() {
  const { extensionSettings } = getStContext();
  if (!extensionSettings[MODULE_NAME]) {
    extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
  }
  const settings = extensionSettings[MODULE_NAME];

  if (!settings.api) settings.api = structuredClone(defaultSettings.api);

  // 🟢 确保 api_profiles 存在
  if (!settings.api_profiles) {
    settings.api_profiles = structuredClone(defaultSettings.api_profiles);
  }

  // 🟢 遍历 defaultSettings.api 来补全缺失字段
  for (const key of Object.keys(defaultSettings.api)) {
    // @ts-ignore
    if (!Object.hasOwn(settings.api, key)) {
      // @ts-ignore
      settings.api[key] = structuredClone(defaultSettings.api[key]);
    }
  }

  return settings;
}

/**
 * 将 API 错误响应整理成适合弹窗显示的纯文本。
 * @param {unknown} rawError - 原始报错内容
 * @returns {string}
 */
function cleanErrorMessage(rawError) {
  const message = extractErrorReason(rawError) || "未知错误";
  return limitErrorLength(message);
}

/**
 * @param {number | string} status
 * @param {unknown} rawError
 * @param {string} [fallbackReason]
 * @returns {string}
 */
function formatApiError(status, rawError, fallbackReason = "") {
  const reason = cleanErrorMessage(rawError || fallbackReason);
  const statusText = status || "未知";
  return `错误码 ${statusText}: ${reason}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function extractErrorReason(value) {
  if (value == null) return "";

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";

    const parsed = parseJsonLike(trimmed);
    if (parsed !== null) {
      const parsedReason = extractErrorReason(parsed);
      if (parsedReason) return parsedReason;
    }

    return cleanPlainText(trimmed);
  }

  if (value instanceof Error) {
    return extractErrorReason(value.message);
  }

  if (typeof value !== "object") {
    return String(value);
  }

  const data = /** @type {Record<string, any>} */ (value);
  const nestedError = data.error;

  if (nestedError) {
    if (typeof nestedError === "string") return extractErrorReason(nestedError);
    const nestedReason = extractErrorReason(nestedError);
    if (nestedReason) return nestedReason;
  }

  const directReason =
    data.message ||
    data.detail ||
    data.reason ||
    data.error_description ||
    data.statusText;
  const code = data.code || data.status || data.type;

  if (directReason && code) {
    return `${code}: ${extractErrorReason(directReason)}`;
  }
  if (directReason) return extractErrorReason(directReason);
  if (code) return String(code);

  const primitives = Object.entries(data)
    .filter(([, item]) => item == null || typeof item !== "object")
    .slice(0, 4)
    .map(([key, item]) => `${key}: ${String(item)}`);

  return primitives.join("; ");
}

/**
 * @param {string} text
 * @returns {unknown | null}
 */
function parseJsonLike(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
function cleanPlainText(text) {
  const trimmed = decodeHtmlEntities(text).trim();
  const lower = trimmed.toLowerCase();

  if (lower.startsWith("<!doctype") || lower.startsWith("<html")) {
    const title = getHtmlTagText(trimmed, "title");
    if (title) return `网关或路由错误: ${title}`;

    const heading = getHtmlTagText(trimmed, "h1");
    if (heading) return `网关或路由错误: ${heading}`;

    return "服务器返回了 HTML 错误页面，请检查 API URL 或后端路由";
  }

  return trimmed
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {string} html
 * @param {string} tag
 * @returns {string}
 */
function getHtmlTagText(html, tag) {
  const match = html.match(
    new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"),
  );
  return match ? cleanPlainText(match[1]) : "";
}

/**
 * @param {string} text
 * @returns {string}
 */
function decodeHtmlEntities(text) {
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = text;
    return textarea.value;
  }

  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * @param {string} text
 * @returns {string}
 */
function limitErrorLength(text) {
  return text.length > 300 ? text.substring(0, 300) + "..." : text;
}

/**
 * URL 清洗函数
 * @param {string} url - 原始 URL
 * @param {string} provider - API 提供商 (例如 "google", "openai")
 * @returns {string}
 */
function processApiUrl(url, provider) {
  if (!url) return "";
  url = url.trim().replace(/\/+$/, "");
  url = url.replace(/0\.0\.0\.0/g, "127.0.0.1");

  if (
    provider !== "google" &&
    !url.includes("/v1") &&
    !url.includes("/chat") &&
    !url.includes("/models")
  ) {
    if (url.split("/").length <= 3) {
      url = url + "/v1";
    }
  }
  return url;
}

// =====================================================================
// 「模型接口」页(2026-11-28 面板重做)
// =====================================================================
// 四张卡(总结模型、状态模型、向量模型、重排模型)平时收成一行摘要(连接 · 模型 · 地址),点开改;
// 页底一个「保存模型设置」:只保存有改动的卡,每张卡只写自己那一项(api.<类型>、api_profiles.<类型>)。
// 「连接」就是旧叫法里的"渠道":一套存好的地址、密钥、模型等。
//  · 选别的连接:只把它存的内容填进这张卡,点页底保存才换过去;这张卡有没保存的改动时先问。
//  · 新建连接:把框里现在的内容另存为一套新连接,页底保存后才真正存下(不再偷偷先存四张卡)。
//  · 删除连接:先确认,立即生效(至少留一套);只重载这一张卡,别的卡没保存的改动不动。
//  · 获取模型列表:只更新下拉里的选项,不替你换模型。
// 改动标记按"框里的值和已存的值比"算(改回原样就不算改动)。密钥框是密码样式;密钥不进日志、不进提示。

export const API_TYPES = ["llm", "status", "rag", "rerank"];
export const DEFAULT_CHANNEL = "默认渠道";
// 没有任何代码读的旧字段,保存时清掉:「上下文」context_limit(用户已批准删掉这一项)、向量模型的 top_k / threshold
export const DEAD_API_KEYS = ["context_limit", "top_k", "threshold"];

const TYPE_INFO = {
  llm: { name: "总结模型", icon: "fa-feather-pointed", source: true, gen: true, tempDefault: 1.0 },
  status: { name: "状态模型", icon: "fa-user-pen", source: true, gen: true, tempDefault: 0.5 },
  rag: { name: "向量模型", icon: "fa-cube", source: true },
  rerank: { name: "重排模型", icon: "fa-ranking-star", timeout: true },
};
const NUM_RULES = {
  temperature: { min: 0, max: 2, label: "温度" },
  max_output: { min: 1, max: 1000000, int: true, label: "最多输出多少" },
  timeout: { min: 1, max: 600, int: true, label: "超时" },
};
const MAX_OUTPUT_DEFAULT = 8192;
const RERANK_TIMEOUT_DEFAULT = 15;
const RESERVED_NAMES = ["__proto__", "constructor", "prototype"];

// ---------------------------------------------------------------- 纯函数(tests/api_settings.test.mjs 测这些)

function parseNum(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return NaN;
  const s = String(raw).trim();
  if (s === "") return NaN;
  return Number(s);
}

// 把一张卡的值(从输入框读来的,或已存的)整理成要存的样子:字符串去首尾空白,数字夹到范围内。
// 0 是合法值(温度 0 能存);空着就用默认值。返回 {config, notes}:notes 是"超出范围按多少存"的说明。
export function normalizeApiCard(type, raw = {}) {
  const info = TYPE_INFO[type];
  if (!info) throw new Error(`未知的模型类型:${type}`);
  const src = raw && typeof raw === "object" ? raw : {};
  const notes = [];
  const out = {};
  if (info.source) out.source = src.source === "google" ? "google" : "openai";
  out.url = String(src.url ?? "").trim();
  out.key = String(src.key ?? "").trim();
  out.model = String(src.model ?? "").trim();
  const num = (field, rule, def) => {
    let v = parseNum(src[field]);
    if (!Number.isFinite(v)) return def;
    if (rule.int) v = Math.round(v);
    const c = Math.min(rule.max, Math.max(rule.min, v));
    if (c !== v) notes.push(`${rule.label}超出 ${rule.min}–${rule.max},按 ${c} 存`);
    return c;
  };
  if (info.gen) {
    out.stream = src.stream === true || src.stream === "true";
    out.temperature = num("temperature", NUM_RULES.temperature, info.tempDefault);
    out.max_output = num("max_output", NUM_RULES.max_output, MAX_OUTPUT_DEFAULT);
  }
  if (info.timeout) out.timeout = num("timeout", NUM_RULES.timeout, RERANK_TIMEOUT_DEFAULT);
  return { config: out, notes };
}

// 两份值整理后是否一样(改动标记用)
export function sameApiValues(type, a, b) {
  return JSON.stringify(normalizeApiCard(type, a).config) === JSON.stringify(normalizeApiCard(type, b).config);
}

// 保存前的检查:返回一句错误说明,没问题返回 null。和 generateText 的检查同一口径(那边遇到会直接报错)
export function validateApiCard(type, raw) {
  const v = normalizeApiCard(type, raw).config;
  if (v.key && /[^\x20-\x7E]/.test(v.key)) return "密钥里有中文标点、全角空格之类的字符,调用时一定会失败";
  if (v.url && /[^\x20-\x7E]/.test(v.url)) return "接口地址里有中文标点、全角空格之类的字符";
  if (v.url && !/^https?:\/\//i.test(v.url)) return "接口地址要以 http:// 或 https:// 开头";
  return null;
}

export function stripDeadApiKeys(obj) {
  if (obj && typeof obj === "object") for (const k of DEAD_API_KEYS) delete obj[k];
  return obj;
}

// 现在在用的连接名
export function activeChannelOf(cfg) {
  return cfg && typeof cfg.current_channel === "string" && cfg.current_channel ? cfg.current_channel : DEFAULT_CHANNEL;
}

// 某套连接存的内容:在用的那套以当前配置为准(旧存档里 api_profiles 可能是空对象),别的取 api_profiles。
// 没存过的连接返回空对象 —— 载入后模型框是空的,不会沿用上一套的模型(毛病 14)
export function channelValues(cfg, profiles, channel) {
  if (channel === activeChannelOf(cfg)) return { ...(cfg || {}) };
  const p = profiles && Object.hasOwn(profiles, channel) ? profiles[channel] : null;
  return p && typeof p === "object" ? { ...p } : {};
}

// 下拉里的连接名:已存的 + 在用的(万一不在仓库里)+ 新建还没保存的那一个
export function listChannels(cfg, profiles, pendingNew = null) {
  const names = Object.keys(profiles && typeof profiles === "object" ? profiles : {});
  const active = activeChannelOf(cfg);
  if (!names.includes(active)) names.unshift(active);
  if (pendingNew && !names.includes(pendingNew)) names.push(pendingNew);
  return names;
}

// 新连接名检查:{ok, name} 或 {ok:false, reason}(reason 为空 = 留空,作罢不提示)
export function checkChannelName(name, existing = []) {
  const clean = String(name ?? "").trim();
  if (!clean) return { ok: false, reason: "" };
  if (clean.length > 40) return { ok: false, reason: "名字太长了,最多 40 个字" };
  if (RESERVED_NAMES.includes(clean)) return { ok: false, reason: "这个名字不能用,换一个" };
  if (existing.includes(clean)) return { ok: false, reason: `已经有叫「${clean}」的连接了,换个名字` };
  return { ok: true, name: clean };
}

// 页底保存:drafts = {类型: {channel, values}},只含有改动的卡。
// 只改这几张卡的 api.<类型> 和 api_profiles.<类型>.<连接>,别的类型、别的连接原样;
// 顺手把所有类型里没人读的旧字段(DEAD_API_KEYS)清掉。返回新的 {api, profiles}(深拷贝,不改传入的对象)
export function buildApiSave(api, profiles, drafts) {
  const nextApi = structuredClone(api && typeof api === "object" ? api : {});
  const nextProfiles = structuredClone(profiles && typeof profiles === "object" ? profiles : {});
  for (const type of API_TYPES) {
    stripDeadApiKeys(nextApi[type]);
    const ps = nextProfiles[type];
    if (ps && typeof ps === "object") for (const name of Object.keys(ps)) stripDeadApiKeys(ps[name]);
  }
  for (const [type, d] of Object.entries(drafts || {})) {
    if (!API_TYPES.includes(type) || !d) continue;
    const channel = String(d.channel || DEFAULT_CHANNEL);
    if (!nextProfiles[type] || typeof nextProfiles[type] !== "object") nextProfiles[type] = {};
    // 换到别的连接时,原来在用的那套若在仓库里没有存档(旧存档里可能是空对象),先把它存进去,免得换走就丢
    const oldCfg = nextApi[type];
    const oldActive = activeChannelOf(oldCfg);
    if (oldActive !== channel && oldCfg && typeof oldCfg === "object") {
      const kept = Object.hasOwn(nextProfiles[type], oldActive) ? nextProfiles[type][oldActive] : null;
      if (!kept || typeof kept !== "object" || !Object.keys(kept).length) {
        nextProfiles[type][oldActive] = stripDeadApiKeys({ ...structuredClone(oldCfg), current_channel: oldActive });
      }
    }
    const base = Object.hasOwn(nextProfiles[type], channel) && typeof nextProfiles[type][channel] === "object" ? nextProfiles[type][channel] : {};
    const cfg = stripDeadApiKeys({ ...base, ...structuredClone(d.values || {}), current_channel: channel });
    nextProfiles[type][channel] = structuredClone(cfg);
    nextApi[type] = cfg;
  }
  return { api: nextApi, profiles: nextProfiles };
}

// 删除一套已存连接:{ok:false, reason:'last'|'missing'} 或 {ok:true, profiles, api, active}。
// 删的是在用的那套时 api 是改用的那套(列表里剩下的第一套),否则 api 为 null(在用的不变)
export function planDeleteChannel(cfg, profiles, name) {
  const ps = profiles && typeof profiles === "object" ? profiles : {};
  const active = activeChannelOf(cfg);
  const names = listChannels(cfg, ps);
  if (!names.includes(name)) return { ok: false, reason: "missing" };
  if (names.length <= 1) return { ok: false, reason: "last" };
  const nextProfiles = structuredClone(ps);
  delete nextProfiles[name];
  if (name !== active) return { ok: true, profiles: nextProfiles, api: null, active };
  const fallback = names.find((n) => n !== name);
  const base = Object.hasOwn(nextProfiles, fallback) && typeof nextProfiles[fallback] === "object" ? nextProfiles[fallback] : {};
  const api = stripDeadApiKeys({ ...structuredClone(base), current_channel: fallback });
  return { ok: true, profiles: nextProfiles, api, active: fallback };
}

// 「获取模型列表」拿到列表后下拉怎么放:现在选的不变(不在列表里也留着),没选就停在"请选一个"(毛病 14)
export function mergeModelOptions(fetched, current) {
  const list = [...new Set((Array.isArray(fetched) ? fetched : []).map((m) => String(m ?? "").trim()).filter(Boolean))];
  const cur = String(current ?? "").trim();
  const options = list.map((m) => ({ value: m, label: m }));
  if (cur && !list.includes(cur)) options.unshift({ value: cur, label: `${cur}(现在选的,不在列表里)` });
  if (!cur) options.unshift({ value: "", label: "— 请选一个模型 —" });
  return { options, selected: cur };
}

// 把文字里的密钥换成 ***(提示、日志里绝不出现密钥):整串密钥、网址里的 key= 参数、Bearer 后面的令牌
export function redactSecret(text, ...secrets) {
  let s = String(text ?? "");
  for (const k of secrets) {
    const key = String(k ?? "");
    if (key.length >= 4) s = s.split(key).join("***");
  }
  s = s.replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"'<>]+/gi, "$1***");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=\-]{8,}/g, "$1***");
  return s;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (e) {
    return String(url || "").replace(/^https?:\/\//i, "").split("/")[0];
  }
}

// ---------------------------------------------------------------- 页面

const cardState = {}; // 类型 → {channel 下拉里选的连接, pendingNew 新建还没保存的连接名, expanded 展开没有}
let apiBound = false;
const pendingRefresh = new Set();

function storedType(type) {
  const root = getGrudgeConfig();
  const cfg = root.api?.[type] && typeof root.api[type] === "object" ? root.api[type] : {};
  const profiles = root.api_profiles?.[type] && typeof root.api_profiles[type] === "object" ? root.api_profiles[type] : {};
  return { cfg, profiles };
}

function el(type, part) {
  return document.getElementById(`grudge-${type}-${part}`);
}
function cardEl(type) {
  return document.getElementById(`gm-api-card-${type}`);
}

function urlDesc(type) {
  if (type === "rerank") return "完整的重排接口地址,要写到 /rerank,比如 https://api.siliconflow.cn/v1/rerank。这张卡没有接口类型,固定按 OpenAI 那种格式发。";
  if (type === "rag") return "向量化接口的基础地址,请求发到「地址/embeddings」;不会自动补 /v1,要写全,比如 https://api.siliconflow.cn/v1。";
  return "服务商的基础地址,比如 https://api.openai.com/v1;只写了域名时会自动补 /v1。接口类型选 Google Gemini 时,用官方接口可以空着,用反代就填反代的根地址。";
}

const MODEL_DESC = {
  llm: "剧情总结、卷与画像、状态校准都用它。先点「获取模型列表」再在下拉里选;列表里没有就「手填模型名」。",
  status: "状态更新、图谱整理、按穿着改服饰标签都用它;思考引擎和净化滤层缺省也用它。",
  rag: "聊天记忆库和知识库的向量化与检索都用它。",
  rerank: '记忆检索页开了「找到后重新排序」才会用到。<span class="gm-tile-link" data-go="retrieval" data-go-target="rag_rerank_switch">去看 →</span>',
};
const TEST_TITLE = {
  llm: "用框里现在填的内容发一句 Hi 试连(花一次调用,不用先保存)",
  status: "用框里现在填的内容发一句 Hi 试连(花一次调用,不用先保存)",
  rag: "用框里现在填的内容试一次向量化;成功会顺带解除出错暂停(不用先保存)",
  rerank: "用框里现在填的内容发一次打分请求试连(花一次调用,不用先保存)",
};

function apiCardHtml(type) {
  const info = TYPE_INFO[type];
  const t = type;
  const rows = [];
  rows.push(
    row({
      label: "选用哪套连接",
      desc: "每套连接存一份地址、密钥、模型等。选别的连接只是把它存的内容填进下面,点页底「保存模型设置」才换过去。",
      ctrl:
        sel({ id: `grudge-${t}-channel`, options: [] }) +
        iconBtn({ id: `btn-add-channel-${t}`, icon: "fa-plus", title: "新建一套连接:把下面现在填的内容另存为新连接" }) +
        iconBtn({ id: `btn-del-channel-${t}`, icon: "fa-trash", title: "删除这套连接(会先问;至少留一套)" }),
    }),
  );
  if (info.source) {
    rows.push(
      row({
        label: "接口类型",
        desc:
          t === "rag"
            ? "向量化请求一律按 OpenAI 那种格式发;这里只影响「获取模型列表」怎么拉。地址空着时,选了会自动填上官方地址。"
            : "OpenAI 兼容(大多数服务商和中转站)或 Google Gemini。地址空着时,选了会自动填上官方地址。",
        ctrl: sel({ id: `grudge-${t}-source`, options: [["openai", "OpenAI 兼容"], ["google", "Google Gemini"]], value: "openai" }),
      }),
    );
  }
  rows.push(
    row({
      label: t === "rerank" ? "接口地址(要写到 /rerank)" : "接口地址",
      desc: urlDesc(t),
      ctrl: txt({
        id: `grudge-${t}-url`,
        wide: true,
        placeholder: t === "rerank" ? "https://api.siliconflow.cn/v1/rerank" : "https://api.openai.com/v1",
        attrs: { spellcheck: "false", autocomplete: "off" },
      }),
    }),
  );
  rows.push(
    row({
      label: "密钥",
      desc: "服务商给的 API Key,不要带中文标点或全角空格。会明文存在酒馆的设置文件里。",
      ctrl: txt({ id: `grudge-${t}-key`, type: "password", wide: true, placeholder: "sk-...", attrs: { autocomplete: "new-password", spellcheck: "false" } }),
    }),
  );
  rows.push(
    row({
      label: "模型",
      desc: MODEL_DESC[t],
      ctrl:
        sel({ id: `grudge-${t}-model`, options: [["", "— 还没选 —"]], value: "" }) +
        btn({ id: `btn-connect-${t}`, text: "获取模型列表", icon: "fa-list", small: true, title: "用框里现在填的地址和密钥,从服务商拉模型列表(不会替你换模型)" }) +
        btn({ id: `btn-edit-${t}`, text: "手填模型名", icon: "fa-pen", small: true, kind: "plain", title: "列表里没有时,手动填模型 ID" }),
    }),
  );
  if (info.gen) {
    rows.push(
      row({
        label: "温度",
        desc: t === "llm" ? "越高越随机,0–2。剧情总结、卷与画像、状态校准共用这一个。" : "越高越随机,0–2。状态更新、图谱整理等共用这一个。",
        ctrl: num({ id: `grudge-${t}-temperature`, min: 0, max: 2, step: 0.1 }),
      }),
    );
    rows.push(
      row({
        label: "最多输出多少",
        desc: "单次回复的长度上限(token)。",
        ctrl: num({ id: `grudge-${t}-maxout`, min: 1, step: 1, width: "110px" }),
      }),
    );
    rows.push(
      row({
        label: "边生成边接收",
        desc: "开 = 流式接收(一段一段收);关 = 等模型写完一次性返回。有的中转站只支持其中一种。",
        ctrl: sw({ id: `grudge-${t}-stream` }),
      }),
    );
  }
  if (info.timeout) {
    rows.push(
      row({
        label: "超时(秒)",
        desc: "等重排结果最多几秒,超时这一轮就不重排。默认 15。",
        ctrl: num({ id: `grudge-${t}-timeout`, min: 1, max: 600, step: 1, unit: "秒" }),
      }),
    );
  }
  return card({
    id: `gm-api-card-${t}`,
    cls: "gm-api-card is-collapsed",
    icon: info.icon,
    title: info.name,
    sub: `<span class="gm-api-line" id="gm-api-line-${t}"></span>`,
    headExtra:
      `<span class="gm-dirty"><i class="fa-solid fa-circle-exclamation"></i>有改动未保存</span>` +
      btn({ id: `btn-test-${t}`, text: "测试连接", icon: "fa-vial", small: true, title: TEST_TITLE[t] }) +
      btn({ id: `gm-api-toggle-${t}`, text: "修改", icon: "fa-chevron-down", small: true, kind: "plain", attrs: { "aria-expanded": "false" } }),
    body: rows.join(""),
    attrs: { "data-api-type": t },
  });
}

function pageHtml() {
  return `<div id="gm-api-root">
    <div id="gm-api-who">${callout(
      `<b>谁用哪个:</b>总结模型 → 剧情总结、卷与画像、状态校准;状态模型 → 状态更新、图谱整理、按穿着改服饰标签,以及思考引擎和净化滤层(这两个缺省用状态模型,可以改用总结模型 <span class="gm-tile-link" data-go="retrieval" data-go-target="gm-ret-extras">去改 →</span>);向量模型 → 聊天记忆库和知识库;重排模型 → 检索结果重新排序。<br>这一页的设置对所有聊天都算 ${scope("global")}。改完点页底「保存模型设置」才生效;「测试连接」「获取模型列表」用的是框里现在填的内容,不用先保存。`,
    )}</div>
    ${API_TYPES.map(apiCardHtml).join("")}
    <div class="gm-card gm-api-savebar" id="gm-api-savebar">${foot({
      note: "四张卡的改动一起保存;没改过的卡不动。",
      right: saveBtn({ id: "gm-api-save", text: "保存模型设置", manual: true }),
    })}</div>
  </div>`;
}

// ---- 读写一张卡的输入框 ----
function readFields(type) {
  const info = TYPE_INFO[type];
  const out = {
    url: el(type, "url")?.value ?? "",
    key: el(type, "key")?.value ?? "",
    model: el(type, "model")?.value ?? "",
  };
  if (info.source) out.source = el(type, "source")?.value || "openai";
  if (info.gen) {
    out.temperature = el(type, "temperature")?.value ?? "";
    out.max_output = el(type, "maxout")?.value ?? "";
    out.stream = !!el(type, "stream")?.checked;
  }
  if (info.timeout) out.timeout = el(type, "timeout")?.value ?? "";
  return out;
}

function setModelOptions(type, options, selected) {
  const s = el(type, "model");
  if (!s) return;
  s.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
  s.value = selected;
}

// 填进去的是整理后的值(框里显示的就是实际会存、会用的值)
function fillFields(type, raw) {
  const info = TYPE_INFO[type];
  const v = normalizeApiCard(type, raw).config;
  const set = (part, val) => {
    const e = el(type, part);
    if (e) e.value = val;
  };
  if (info.source) set("source", v.source);
  set("url", v.url);
  set("key", v.key);
  setModelOptions(type, v.model ? [{ value: v.model, label: v.model }] : [{ value: "", label: "— 还没选 —" }], v.model);
  if (info.gen) {
    set("temperature", v.temperature);
    set("maxout", v.max_output);
    const st = el(type, "stream");
    if (st) st.checked = !!v.stream;
  }
  if (info.timeout) set("timeout", v.timeout);
}

function renderChannelOptions(type) {
  const s = el(type, "channel");
  if (!s) return;
  const { cfg, profiles } = storedType(type);
  const st = cardState[type];
  const names = listChannels(cfg, profiles, st.pendingNew);
  if (!names.includes(st.channel)) names.push(st.channel);
  const active = activeChannelOf(cfg);
  s.innerHTML = names
    .map((n) => `<option value="${esc(n)}">${esc(n)}${n === st.pendingNew ? "(新建,未保存)" : n === active ? "(在用)" : ""}</option>`)
    .join("");
  s.value = st.channel;
}

// 这张卡框里的内容和下拉里选的那套连接存的内容不一样(或者选的是新建还没保存的连接)
function hasUnsavedEdits(type) {
  const st = cardState[type];
  if (st.pendingNew && st.channel === st.pendingNew) return true;
  const { cfg, profiles } = storedType(type);
  return !sameApiValues(type, channelValues(cfg, profiles, st.channel), readFields(type));
}

// 有没有要保存的:换了连接(还没保存),或者框里改过
function isCardDirty(type) {
  const { cfg } = storedType(type);
  return cardState[type].channel !== activeChannelOf(cfg) || hasUnsavedEdits(type);
}

function renderLine(type) {
  const box = document.getElementById(`gm-api-line-${type}`);
  if (!box) return;
  const st = cardState[type];
  const v = normalizeApiCard(type, readFields(type)).config;
  const miss = (s) => `<span class="gm-api-miss">${esc(s)}</span>`;
  const host = v.url ? hostOf(v.url) : v.source === "google" ? "Google 官方地址" : "";
  const parts = [
    esc(st.channel) + (st.pendingNew && st.channel === st.pendingNew ? "(新建,未保存)" : ""),
    v.model ? esc(v.model) : miss("还没选模型"),
    host ? esc(host) : miss("还没填地址"),
  ];
  box.innerHTML = parts.join(`<span class="gm-api-sep">·</span>`) + (v.key ? "" : ` ${tag("没填密钥", "warn")}`);
}

function refreshSaveBar() {
  const bar = document.getElementById("gm-api-savebar");
  if (bar) bar.classList.toggle("is-dirty", API_TYPES.some((t) => cardEl(t)?.classList.contains("is-dirty")));
}

function refreshCardState(type) {
  const c = cardEl(type);
  if (!c || !cardState[type]) return;
  c.classList.toggle("is-dirty", isCardDirty(type));
  renderLine(type);
  refreshSaveBar();
}

// 外壳的改动标记是在输入事件冒泡到面板根时才打上的;等它打完再按真实情况重算一次
function scheduleRefresh(type) {
  if (pendingRefresh.has(type)) return;
  pendingRefresh.add(type);
  setTimeout(() => {
    pendingRefresh.delete(type);
    refreshCardState(type);
  }, 0);
}

function loadCardFromStore(type) {
  const { cfg, profiles } = storedType(type);
  cardState[type] = { expanded: false, ...(cardState[type] || {}), channel: activeChannelOf(cfg), pendingNew: null };
  renderChannelOptions(type);
  fillFields(type, channelValues(cfg, profiles, cardState[type].channel));
  refreshCardState(type);
}

function setExpanded(type, on) {
  const c = cardEl(type);
  if (!c) return;
  c.classList.toggle("is-collapsed", !on);
  if (cardState[type]) cardState[type].expanded = !!on;
  const b = document.getElementById(`gm-api-toggle-${type}`);
  if (b) {
    b.innerHTML = on ? `<i class="fa-solid fa-chevron-up"></i><span>收起</span>` : `<i class="fa-solid fa-chevron-down"></i><span>修改</span>`;
    b.setAttribute("aria-expanded", on ? "true" : "false");
  }
}

function setBusy(btnEl, busy, text) {
  if (!btnEl) return;
  if (busy) {
    btnEl.dataset.gmHtml = btnEl.innerHTML;
    btnEl.disabled = true;
    btnEl.classList.add("is-busy");
    btnEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${esc(text || "处理中…")}</span>`;
  } else {
    if (btnEl.dataset.gmHtml) btnEl.innerHTML = btnEl.dataset.gmHtml;
    delete btnEl.dataset.gmHtml;
    btnEl.disabled = false;
    btnEl.classList.remove("is-busy");
  }
}

// 报错信息翻成大白话,密钥一律换成 ***
function friendlyApiError(e, key) {
  const detail = cleanErrorMessage(e?.message || e || "未知错误");
  let hint = "";
  if (/\b401\b/.test(detail)) hint = "密钥不对或没有权限(检查密钥)";
  else if (/\b403\b/.test(detail)) hint = "被拒绝了(检查密钥,或服务商的白名单)";
  else if (/\b404\b/.test(detail)) hint = "地址不对(检查接口地址)";
  else if (/\b400\b/.test(detail)) hint = "请求参数不对(多半是模型名不对)";
  return redactSecret(hint ? `${hint} — ${detail}` : detail, key);
}

// ---- 连接:切换、新建、删除 ----
async function onChannelChange(type) {
  const s = el(type, "channel");
  const st = cardState[type];
  if (!s || !st) return;
  const next = s.value;
  const prev = st.channel;
  if (next === prev) return;
  if (hasUnsavedEdits(type)) {
    const pend = st.pendingNew && prev === st.pendingNew;
    const ok = await confirm({
      title: "丢掉这张卡没保存的改动?",
      items: [
        pend ? `新建的连接「${prev}」还没保存,换走它就没了` : `「${prev}」在框里改过的内容还没保存,换成「${next}」会丢掉`,
        "想留着就点「取消」,先点页底「保存模型设置」再换",
      ],
      okText: "丢掉,换过去",
    });
    if (!ok) {
      s.value = prev;
      refreshCardState(type);
      return;
    }
  }
  if (st.pendingNew && st.pendingNew !== next) st.pendingNew = null;
  st.channel = next;
  const { cfg, profiles } = storedType(type);
  renderChannelOptions(type);
  fillFields(type, channelValues(cfg, profiles, next));
  refreshCardState(type);
}

async function onAddChannel(type) {
  const st = cardState[type];
  if (!st) return;
  const { cfg, profiles } = storedType(type);
  const from = st.channel;
  const renaming = st.pendingNew && from === st.pendingNew;
  const text = renaming
    ? `会把还没保存的新连接「${from}」改成这个名字。点页底「保存模型设置」后才真正存下。`
    : hasUnsavedEdits(type)
      ? `新连接用框里现在填的内容(包括还没保存的改动);原来的「${from}」保持上次保存的样子。点页底「保存模型设置」后才真正存下。`
      : `新连接先照抄「${from}」现在的内容,改好后点页底「保存模型设置」存下。`;
  const name = await prompt({ title: "给新连接起个名字", text, placeholder: "比如:备用线路", okText: "新建" });
  if (name === null || name === undefined) return;
  const existing = listChannels(cfg, profiles, null).filter((n) => n !== st.pendingNew);
  const chk = checkChannelName(name, existing);
  if (!chk.ok) {
    if (chk.reason) toast("warning", chk.reason);
    return;
  }
  st.pendingNew = chk.name;
  st.channel = chk.name;
  renderChannelOptions(type);
  setExpanded(type, true);
  refreshCardState(type);
  toast("info", `已新建连接「${chk.name}」,还没保存:改好后点页底「保存模型设置」`);
}

async function onDelChannel(type) {
  const st = cardState[type];
  if (!st) return;
  const name = st.channel;
  const tname = TYPE_INFO[type].name;
  // 新建还没保存的连接:没有存过东西,直接放弃
  if (st.pendingNew && name === st.pendingNew) {
    st.pendingNew = null;
    const { cfg, profiles } = storedType(type);
    st.channel = activeChannelOf(cfg);
    renderChannelOptions(type);
    fillFields(type, channelValues(cfg, profiles, st.channel));
    refreshCardState(type);
    toast("info", `已放弃新建的连接「${name}」`);
    return;
  }
  const { cfg, profiles } = storedType(type);
  const plan = planDeleteChannel(cfg, profiles, name);
  if (!plan.ok) {
    toast("warning", plan.reason === "last" ? "这是最后一套连接,至少要留一套,删不了" : `找不到连接「${name}」`);
    return;
  }
  const items = [`这套连接存的地址、密钥、模型等会一起删掉,不能撤销`];
  if (plan.api) items.push(`它是${tname}现在在用的连接,删掉后改用「${plan.active}」(立即生效)`);
  if (hasUnsavedEdits(type)) items.push("这张卡上还没保存的改动也会丢掉");
  const ok = await confirm({ title: `删除连接「${name}」?`, items, okText: "删除" });
  if (!ok) return;
  // 确认期间别处可能改过设置:按最新的再算一遍
  const fresh = storedType(type);
  const plan2 = planDeleteChannel(fresh.cfg, fresh.profiles, name);
  if (!plan2.ok) {
    toast("warning", plan2.reason === "last" ? "这是最后一套连接,至少要留一套,删不了" : `找不到连接「${name}」`);
    return;
  }
  const root = getGrudgeConfig();
  if (!root.api_profiles || typeof root.api_profiles !== "object") root.api_profiles = {};
  root.api_profiles[type] = plan2.profiles;
  if (plan2.api) root.api[type] = plan2.api;
  try {
    getStContext().saveSettingsDebounced?.();
  } catch (e) {
    console.warn("[记恶 模型接口] 保存设置失败:", e?.message || e);
  }
  // 只重载这一张卡(载入现在在用的连接);别的卡没保存的改动不动
  loadCardFromStore(type);
  toast("success", plan2.api ? `已删除连接「${name}」,${tname}改用「${plan2.active}」` : `已删除连接「${name}」`);
}

// ---- 模型:获取列表、手填 ----
async function fetchModelList(type, source, url, key) {
  if (source === "google") {
    const isCustomUrl = url && !url.includes("googleapis.com");
    let fetchUrl;
    /** @type {Record<string, string>} */
    let headers = {};
    if (isCustomUrl) {
      // 反代:一般是 Bearer,路径按 /v1beta/models 试
      let baseUrl = url.trim().replace(/\/+$/, "");
      if (!baseUrl.endsWith("/models")) baseUrl = `${baseUrl}/v1beta/models`;
      fetchUrl = baseUrl;
      headers = { Authorization: `Bearer ${key}` };
    } else {
      fetchUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`;
    }
    const res = await proxyFetch(fetchUrl, { headers });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google 返回错误:${formatApiError(res.status, errText)}`);
    }
    const data = await res.json();
    return Array.isArray(data?.models) ? data.models.map((m) => String(m?.name || "").replace("models/", "")).filter(Boolean) : [];
  }
  // OpenAI 兼容:重排的地址通常以 /rerank 结尾,拉列表时退回到基础地址
  const base =
    type === "rerank" ? url.replace(/\/rerank\/?$/, "").replace(/\/v1\/?$/, "") + "/v1" : processApiUrl(url, source);
  const res = await proxyFetch(`${base}/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`获取模型失败:${formatApiError(res.status, errText)}`);
  }
  const data = await res.json();
  if (Array.isArray(data?.data)) return data.data.map((m) => m?.id).filter(Boolean);
  if (Array.isArray(data)) return data.map((m) => m?.id).filter(Boolean);
  return [];
}

async function onFetchModels(type, btnEl) {
  const v = normalizeApiCard(type, readFields(type)).config;
  const source = TYPE_INFO[type].source ? v.source : "openai";
  if (!v.key) return toast("warning", "先填密钥");
  if (!v.url && source !== "google") return toast("warning", "先填接口地址");
  const bad = validateApiCard(type, v);
  if (bad) return toast("error", bad);
  setBusy(btnEl, true, "获取中…");
  try {
    const models = await fetchModelList(type, source, v.url, v.key);
    if (!models.length) throw new Error("服务商没有返回任何模型");
    const cur = el(type, "model")?.value || "";
    const { options, selected } = mergeModelOptions(models, cur);
    setModelOptions(type, options, selected);
    setExpanded(type, true);
    toast(
      "success",
      selected
        ? `拿到 ${models.length} 个模型。现在选的「${selected}」没变;要换就在下拉里选,再点页底「保存模型设置」。`
        : `拿到 ${models.length} 个模型,请在下拉里选一个,再点页底「保存模型设置」。`,
    );
  } catch (e) {
    console.warn(`[记恶 模型接口] ${TYPE_INFO[type].name}获取模型列表失败:`, redactSecret(e?.message || e, v.key));
    toast("error", `获取模型列表失败:${friendlyApiError(e, v.key)}`);
  } finally {
    setBusy(btnEl, false);
    refreshCardState(type);
  }
}

async function onManualModel(type) {
  const val = await prompt({
    title: "手填模型名",
    text: "填列表里没有的模型 ID,比如 gpt-4o。会加进下拉并选中,点页底「保存模型设置」后生效。",
    placeholder: "模型 ID",
    okText: "加进列表",
  });
  if (val === null || val === undefined) return;
  const m = String(val).trim();
  if (!m) return;
  const s = el(type, "model");
  if (!s) return;
  if (![...s.options].some((o) => o.value === m)) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = `${m}(手填)`;
    s.appendChild(opt);
  }
  s.value = m;
  refreshCardState(type);
  toast("info", `已选「${m}」,点页底「保存模型设置」后生效`);
}

// ---- 测试连接(用框里现在的值,不保存) ----
async function onTest(type, btnEl) {
  const tname = TYPE_INFO[type].name;
  const v = normalizeApiCard(type, readFields(type)).config;
  const source = TYPE_INFO[type].source ? v.source : "openai";
  if (!v.key) return toast("warning", "先填密钥");
  if (!v.url && source !== "google") return toast("warning", "先填接口地址");
  if (!v.model) return toast("warning", "先选模型(点「获取模型列表」或「手填模型名」)");
  const bad = validateApiCard(type, v);
  if (bad) return toast("error", bad);
  setBusy(btnEl, true, "测试中…");
  try {
    if (type === "rerank") {
      const res = await proxyFetch(v.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${v.key}` },
        body: { model: v.model, query: "苹果", documents: ["红富士", "香蕉", "汽车"] },
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(formatApiError(res.status, errText));
      }
      const data = await res.json();
      const first = data?.results?.[0]?.relevance_score;
      toast("success", `${tname}连接成功${first !== undefined ? `,第一条的相关分 ${Number(first).toFixed(3)}` : ""}`);
    } else if (type === "rag") {
      const data = await new Promise((resolve, reject) => {
        // @ts-ignore 酒馆的 jQuery 会自动带上 CSRF 令牌
        $.ajax({
          type: "POST",
          url: "/api/plugins/grudge-rag/test_connection",
          data: JSON.stringify({ apiConfig: { source: v.source, url: v.url, key: v.key, model: v.model } }),
          contentType: "application/json",
          success: (response) => resolve(response),
          error: (jqXHR, _textStatus, errorThrown) => reject(new Error(jqXHR?.responseText || errorThrown || "连接请求被拒绝")),
        });
      });
      const dim = Number(data?.dimension);
      toast(
        "success",
        Number.isFinite(dim) && dim > 0
          ? `${tname}连接成功:向量维度 ${dim}${data?.cleared ? ",已解除出错暂停" : ""}`
          : `${tname}连接成功:${String(data?.message || "").replace(/[<>]/g, "")}`,
      );
    } else {
      const reply = await generateText([{ role: "user", content: "Hi" }], type, {
        source: v.source,
        url: v.url,
        key: v.key,
        model: v.model,
        stream: false,
        temperature: 0.5,
        max_output: 2000, // 测试只要很少的字
      });
      const short = String(reply || "").replace(/[<>]/g, "");
      toast("success", `${tname}连接成功,回复:${short.length > 30 ? short.slice(0, 30) + "…" : short}`);
    }
  } catch (e) {
    console.warn(`[记恶 模型接口] ${tname}测试失败:`, redactSecret(e?.message || e, v.key));
    toast("error", `${tname}连接失败:${friendlyApiError(e, v.key)}`);
  } finally {
    setBusy(btnEl, false);
  }
}

// ---- 页底保存 ----
function onSaveAll() {
  const dirtyTypes = API_TYPES.filter((t) => cardState[t] && isCardDirty(t));
  if (!dirtyTypes.length) {
    API_TYPES.forEach((t) => refreshCardState(t));
    toast("info", "没有要保存的改动");
    return;
  }
  // 先全查一遍:有一张卡不对就一张都不存,并把那张卡展开
  for (const t of dirtyTypes) {
    const err = validateApiCard(t, readFields(t));
    if (err) {
      setExpanded(t, true);
      toast("error", `${TYPE_INFO[t].name}:${err}。这次什么都没保存。`);
      return;
    }
  }
  const drafts = {};
  const notes = [];
  for (const t of dirtyTypes) {
    const { config, notes: n } = normalizeApiCard(t, readFields(t));
    drafts[t] = { channel: cardState[t].channel, values: config };
    n.forEach((x) => notes.push(`${TYPE_INFO[t].name}的${x}`));
  }
  // 取最新的设置对象,只改有改动的几张卡(不用打开页面时的旧副本整份写回)
  const root = getGrudgeConfig();
  if (!root.api || typeof root.api !== "object") root.api = {};
  if (!root.api_profiles || typeof root.api_profiles !== "object") root.api_profiles = {};
  const next = buildApiSave(root.api, root.api_profiles, drafts);
  for (const t of API_TYPES) {
    if (next.api[t] !== undefined) root.api[t] = next.api[t];
    if (next.profiles[t] !== undefined) root.api_profiles[t] = next.profiles[t];
  }
  try {
    getStContext().saveSettingsDebounced?.();
  } catch (e) {
    console.warn("[记恶 模型接口] 保存设置失败:", e?.message || e);
    toast("error", `没保存上:${e?.message || e}`);
    return;
  }
  for (const t of dirtyTypes) {
    cardState[t].pendingNew = null;
    renderChannelOptions(t);
    fillFields(t, drafts[t].values); // 框里改成实际存下的值(超出范围的已夹好)
    refreshCardState(t);
  }
  refreshSaveBar();
  toast("success", `已保存:${dirtyTypes.map((t) => TYPE_INFO[t].name).join("、")}${notes.length ? `。${notes.join(";")}` : ""}`);
}

// ---- 初始化(可以重复调用:第二次起只把没改动的卡按已存设置重载) ----
export function initApiSettings() {
  const container = document.getElementById("tab-api");
  if (!container) return;
  if (!container.querySelector("#gm-api-root")) {
    container.innerHTML = pageHtml();
    for (const t of API_TYPES) loadCardFromStore(t);
  } else {
    reloadCleanCards();
  }
  if (apiBound) return;
  apiBound = true;

  container.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    // 跳到别的页的链接:目标在折叠区里时先把外面的折叠区展开(切页、滚动由外壳接着做)
    const go = target.closest("[data-go-target]");
    if (go) {
      const dest = document.getElementById(go.dataset.goTarget);
      for (let d = dest?.parentElement; d; d = d.parentElement) if (d.tagName === "DETAILS") d.open = true;
      return;
    }
    const b = target.closest("button");
    if (b && container.contains(b)) {
      const id = b.id || "";
      let m;
      if (id === "gm-api-save") onSaveAll();
      else if ((m = id.match(/^btn-test-(\w+)$/))) onTest(m[1], b);
      else if ((m = id.match(/^btn-connect-(\w+)$/))) onFetchModels(m[1], b);
      else if ((m = id.match(/^btn-edit-(\w+)$/))) onManualModel(m[1]);
      else if ((m = id.match(/^btn-add-channel-(\w+)$/))) onAddChannel(m[1]);
      else if ((m = id.match(/^btn-del-channel-(\w+)$/))) onDelChannel(m[1]);
      else if ((m = id.match(/^gm-api-toggle-(\w+)$/))) setExpanded(m[1], cardEl(m[1])?.classList.contains("is-collapsed"));
      return;
    }
    // 点卡片标题栏(按钮以外的地方)也能展开 / 收起
    const head = target.closest(".gm-api-card > .gm-card-head");
    if (head && !target.closest("a, .gm-tile-link")) {
      const c = head.parentElement;
      setExpanded(c.dataset.apiType, c.classList.contains("is-collapsed"));
    }
  });

  const typeOf = (node) => (node instanceof Element ? node.closest(".gm-api-card")?.dataset.apiType : null);
  container.addEventListener("change", (e) => {
    const type = typeOf(e.target);
    if (!type || !cardState[type]) return;
    const id = e.target.id || "";
    if (id === `grudge-${type}-channel`) {
      onChannelChange(type);
    } else if (id === `grudge-${type}-source`) {
      // 地址空着时填上官方地址(不覆盖你填的反代地址)
      const u = el(type, "url");
      // 向量模型的请求一律按 OpenAI 格式发到「地址/embeddings」,所以 Gemini 填它的 OpenAI 兼容地址
      const officialGoogle = type === "rag" ? "https://generativelanguage.googleapis.com/v1beta/openai" : "https://generativelanguage.googleapis.com";
      if (u && !u.value.trim()) u.value = e.target.value === "google" ? officialGoogle : "https://api.openai.com/v1";
    }
    scheduleRefresh(type);
  });
  container.addEventListener("input", (e) => {
    const type = typeOf(e.target);
    if (type && cardState[type]) scheduleRefresh(type);
  });

  // 切到本页时:没改动的卡按已存设置重载(关面板时选了"不保存"的改动就此作废)
  onPageShow("api", () => reloadCleanCards());
}

function reloadCleanCards() {
  for (const t of API_TYPES) {
    const c = cardEl(t);
    if (!c) continue;
    if (!cardState[t] || !c.classList.contains("is-dirty")) loadCardFromStore(t);
    else refreshCardState(t);
  }
  refreshSaveBar();
}

// 把错误对象里的密钥换成 ***(message 和 stack 都换;stack 里也带着 message)
function scrubSecretFromError(error, secret) {
  if (!error || typeof error !== "object") return error;
  try {
    if (typeof error.message === "string") error.message = redactSecret(error.message, secret);
    if (typeof error.stack === "string") error.stack = redactSecret(error.stack, secret);
  } catch (e) {
    /* 只读的错误对象就算了 */
  }
  return error;
}

// DeepSeek 思考档位(2026-09):由调用方按用途显式传入(状态更新 / 图谱 / 思考引擎
// 共用 status 通道,不能按通道设)。thinking 与 reasoning_effort 是 DeepSeek 私有
// 字段,只发给官方主机,别家 OpenAI 兼容端可能因未知字段直接 400。
// level: "off" 关闭 | "low" / "high" / "max" 开启并定档 | 缺省或 "default" 不发送
// 返回实际写进请求体的字段(事故里要记"实际发出的思考参数"),没写返回 null
function applyDeepSeekThinking(body, endpoint, level) {
  if (!level || level === "default") return null;
  let host = "";
  try {
    host = new URL(endpoint).hostname;
  } catch (e) {
    return null;
  }
  if (host !== "api.deepseek.com") return null;
  if (level === "off") {
    body.thinking = { type: "disabled" };
  } else if (["low", "high", "max"].includes(level)) {
    body.thinking = { type: "enabled" };
    body.reasoning_effort = level;
  } else {
    return null;
  }
  return { thinking: body.thinking, reasoning_effort: body.reasoning_effort ?? null };
}

/**
 * 🚀 核心功能：发送请求生成文本 (最终修正版)
 * 遵循原则：
 * 1. 外部直连 (Google) -> 使用 fetch，支持反代，兼容多种返回格式
 * 2. 内部转发 (OpenAI/ST) -> 使用 $.ajax，自动处理 CSRF，手动处理流式数据防止 502
 */
export async function generateText(
  promptOrMessages,
  purpose = "llm",
  overrideConfig = null,
  requestOptions = {},
) {
  // returnMeta:改为返回 {text, finish_reason, usage, model, sent_thinking},内容为空时不抛错,
  // 返回空文本交给调用方按空内容处理(调用方必须把空文本送进守门,不能当成功)。
  // reasoningFallback:content 为空时是否退回取 reasoning_content。
  // 两个默认值保持其他调用方的返回值与抛错行为不变。
  const {
    signal,
    thinking,
    returnMeta = false,
    reasoningFallback = true,
  } = requestOptions || {};
  // 报错信息里万一带着密钥(有的服务商会把收到的 key 回显在错误里),打日志、往外抛之前换成 ***
  let secretForLogs = "";

  try {
    throwIfAborted(signal);

    // 🟢 1. 拦截空数据，防止 map 崩溃
    if (!promptOrMessages) {
      throw new Error(
        `[致命错误] ${purpose} 模块传给 generateText 的消息是空的 (undefined)`,
      );
    }

    const config = overrideConfig || getGrudgeConfig().api[purpose];

    // 🟢 2. 打印看看当前到底读到了什么配置
    console.log(`[记恶 Debug] 发起 ${purpose} 请求...`);
    // key 不进控制台
    console.log(`[记恶 Debug] 读到的配置:`, {
      ...config,
      key: config?.key ? "***" : "",
    });
    console.log(`[记恶 Debug] 传进来的消息:`, promptOrMessages);

    if (!config || !config.key) {
      if (config.source !== "openai" && config.source !== "google") {
        // 允许无 key
      } else {
        throw new Error(
          `未配置 ${purpose.toUpperCase()} 的 API Key 或 URL (请检查设置面板)`,
        );
      }
    }

    const { source, key, model, stream } = config;
    secretForLogs = key || "";
    let { url } = config;
    if (key && /[^\x20-\x7E]/.test(key)) {
      throw new Error(
        "API Key 包含非法字符（如中文标点或全角空格），请重新检查！",
      );
    }
    if (url && /[^\x20-\x7E]/.test(url)) {
      throw new Error(
        "API URL 包含非法字符（如中文标点或全角空格），请重新检查！",
      );
    }
    // 获取高级参数 (赋予默认值以防万一)
    const temperature = Number(config.temperature ?? 1.0);
    const maxOutput = Number(config.max_output ?? 8192);

    // 🔥【关键修改 1】标准化数据格式
    // 无论传进来是字符串还是数组，统一转成数组处理
    let messages = [];
    if (typeof promptOrMessages === "string") {
      messages = [{ role: "user", content: promptOrMessages }];
    } else {
      messages = promptOrMessages; // 直接使用传入的数组
    }

    // ============================================================
    // 1. Google Gemini 处理逻辑
    // ============================================================
    if (source === "google") {
      let targetUrl;
      const headers = { "Content-Type": "application/json" };
      const isCustomUrl = url && !url.includes("googleapis.com");

      // 第一步：将所有角色映射为 user 或 model
      const rawGoogleContents = messages.map((msg) => {
        let gRole = "user";
        if (msg.role === "assistant") {
          gRole = "model"; // AI 回复映射为 model
        } else if (msg.role === "system") {
          gRole = "user"; // System 映射为 user
        } else {
          gRole = "user"; // User 保持 user
        }
        return {
          role: gRole,
          parts: [{ text: msg.content }],
        };
      });

      // 🔥【关键修改 2】第二步：强制合并相邻的同角色消息 (满足 Gemini 强制交替规则)
      const googleContents = [];
      rawGoogleContents.forEach((curr) => {
        if (
          googleContents.length > 0 &&
          googleContents[googleContents.length - 1].role === curr.role
        ) {
          // 如果当前角色和上一个角色相同，直接把文本用双换行拼接在一起
          googleContents[googleContents.length - 1].parts[0].text +=
            "\n\n" + curr.parts[0].text;
        } else {
          // 否则作为一个新的消息块推入数组
          googleContents.push(curr);
        }
      });

      // 构造请求体
      const requestBody = {
        contents: googleContents,
        safetySettings: [
          {
            category: "HARM_CATEGORY_HARASSMENT",
            threshold: "BLOCK_NONE",
          },
          {
            category: "HARM_CATEGORY_HATE_SPEECH",
            threshold: "BLOCK_NONE",
          },
          {
            category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            threshold: "BLOCK_NONE",
          },
          {
            category: "HARM_CATEGORY_DANGEROUS_CONTENT",
            threshold: "BLOCK_NONE",
          },
          {
            category: "HARM_CATEGORY_CIVIC_INTEGRITY",
            threshold: "BLOCK_NONE",
          },
        ],
        generationConfig: {
          temperature: temperature, // ✅ 应用温度
          topP: 0.98,
          topK: 60,
          maxOutputTokens: maxOutput, // ✅ 应用最大输出
        },
      };

      // 确定 Endpoint：流式 vs 非流式
      const methodAction = stream ? "streamGenerateContent" : "generateContent";

      if (isCustomUrl) {
        let baseUrl = url.trim().replace(/\/+$/, "");
        if (
          !baseUrl.includes("/models") &&
          !baseUrl.includes("/generateContent")
        ) {
          baseUrl = `${baseUrl}/v1beta/models/${model}:${methodAction}`;
        } else {
          // 如果用户填了 ...:generateContent，我们尝试根据开关替换成 ...:streamGenerateContent
          if (stream)
            baseUrl = baseUrl.replace(
              ":generateContent",
              ":streamGenerateContent",
            );
          else
            baseUrl = baseUrl.replace(
              ":streamGenerateContent",
              ":generateContent",
            );
        }
        targetUrl = baseUrl;
        headers["Authorization"] = `Bearer ${key}`;
      } else {
        targetUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${methodAction}?key=${key}`;
      }

      // 🔴 [DEBUG] 打印 Google 请求日志
      console.log(
        `[记恶 Debug] Google Request:`,
        // 官方地址里带着 ?key=密钥,打日志前换成 ***
        JSON.parse(JSON.stringify({ url: redactSecret(targetUrl, key), body: requestBody })),
      );

      try {
        throwIfAborted(signal);

        const response = await proxyFetch(targetUrl, {
          method: "POST",
          headers: headers,
          body: requestBody,
          isStream: stream,
          signal,
        });

        throwIfAborted(signal);

        if (!response.ok) {
          let rawError = response.statusText;
          try {
            // 兼容错误状态下的解析
            rawError = response.json
              ? await response.json()
              : await response.text();
          } catch (e) {}
          throw tagApiError(
            new Error(
              formatApiError(response.status, rawError, response.statusText),
            ),
            {
              status: response.status,
              retryAfter: response.retryAfter,
              proxyError: response.proxyError,
            },
          );
        }

        let text = "";
        // 结束原因与用量取最后一个带它们的块(流式时只有末块带)
        let googleFinish = null;
        let googleUsage = null;
        const noteGoogleMeta = (d) => {
          const c = d?.candidates?.[0];
          if (c?.finishReason) googleFinish = c.finishReason;
          if (d?.usageMetadata) googleUsage = d.usageMetadata;
        };

        if (!stream) {
          // 1. 非流式：直接调用 json()
          let data;
          try {
            throwIfAborted(signal);
            data = await response.json();
            throwIfAborted(signal);
          } catch (e) {
            if (e?.name === "AbortError") throw e;
            throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
          }

          noteGoogleMeta(data);
          text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!text) {
            text =
              data.choices?.[0]?.message?.content || data.choices?.[0]?.text;
          }
          if (!text && !returnMeta) throw new Error("回复内容为空");
        } else {
          // 2. 流式：使用 Reader 消费流并按 SSE 格式 (Server-Sent Events) 解析
          const reader = response.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";

          while (true) {
            throwIfAborted(signal);
            const { done, value } = await reader.read();
            throwIfAborted(signal);
            if (done) break;

            // 解码当前块并追加到缓冲区
            buffer += decoder.decode(value, { stream: true });

            // 按行分割处理，防止 JSON 被截断
            const lines = buffer.split("\n");
            // 弹出最后一行（可能是不完整的），留在 buffer 里等下一波数据拼接
            buffer = lines.pop();

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue; // 忽略空行

              // 检查是否是 SSE 格式的行
              if (trimmed.startsWith("data: ")) {
                const jsonStr = trimmed.slice(6); // 剥离 "data: "
                if (jsonStr === "[DONE]") continue; // 兼容部分网关会发出的结束符

                try {
                  const data = JSON.parse(jsonStr);

                  // 兼容可能被包成数组，也可能是单个对象的情况
                  if (Array.isArray(data)) {
                    data.forEach((chunk) => {
                      noteGoogleMeta(chunk);
                      const chunkText =
                        chunk.candidates?.[0]?.content?.parts?.[0]?.text;
                      if (chunkText) text += chunkText;
                    });
                  } else {
                    noteGoogleMeta(data);
                    const chunkText =
                      data.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (chunkText) text += chunkText;
                  }
                } catch (e) {
                  console.warn(
                    "[记恶 Debug] 单行 JSON 解析失败:",
                    e,
                    "Line:",
                    trimmed,
                  );
                  throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
                }
              }
              // 兼容非 SSE 格式（有些直连网关可能返回原生的数组流）
              else if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
                try {
                  const data = JSON.parse(trimmed);
                  noteGoogleMeta(data);
                  const chunkText =
                    data.candidates?.[0]?.content?.parts?.[0]?.text;
                  if (chunkText) text += chunkText;
                } catch (e) {
                  throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
                }
              }
            }
          }

          // 结束后，检查 buffer 中是否还有遗留的数据没处理
          const residual = buffer.trim();
          if (residual.startsWith("data: ")) {
            const jsonStr = residual.slice(6).trim();
            if (jsonStr === "[DONE]") {
              // 正常结束标记，不参与解析。
            } else if (jsonStr) {
              try {
                const data = JSON.parse(jsonStr);
                noteGoogleMeta(data);
                const chunkText =
                  data.candidates?.[0]?.content?.parts?.[0]?.text;
                if (chunkText) text += chunkText;
              } catch (e) {
                throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
              }
            }
          } else if (residual.startsWith("[") || residual.startsWith("{")) {
            try {
              const data = JSON.parse(residual);
              noteGoogleMeta(data);
              const chunkText = data.candidates?.[0]?.content?.parts?.[0]?.text;
              if (chunkText) text += chunkText;
            } catch (e) {
              throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
            }
          }
        }

        if (returnMeta) {
          return {
            text: text || "",
            finish_reason: normalizeFinishReason(googleFinish),
            usage: normalizeGoogleUsage(googleUsage),
            model: model || null,
            sent_thinking: null,
          };
        }
        if (!text) throw new Error("回复内容为空");
        return text;
      } catch (error) {
        throw error;
      }
    }

    // ============================================================
    // 2. 通用/OpenAI Compatible (浏览器直连模式 - 彻底解决 Auth 问题)
    // ============================================================
    else {
      let conversationStarted = false;
      // 1. 消息格式清洗
      messages = messages.map((msg, index) => {
        if (msg.role === "user" || msg.role === "assistant") {
          conversationStarted = true;
        }
        if (msg.role === "system") {
          if (index > 0 || conversationStarted) {
            return { ...msg, role: "user" };
          }
        }
        return msg;
      });

      // 2. URL 构造
      // processApiUrl 会自动处理 /v1 后缀
      let targetUrl = processApiUrl(url, source);
      // 防御性清理：去掉末尾的 /chat/completions 或 /，我们下面手动加
      targetUrl = targetUrl
        .replace(/\/chat\/completions\/?$/, "")
        .replace(/\/+$/, "");

      const endpoint = `${targetUrl}/chat/completions`;

      // 3. 构造请求体
      const requestBody = {
        model: model,
        messages: messages,
        temperature: temperature,
        max_tokens: maxOutput, // OpenAI 标准参数
        top_p: 1,
        stream: !!stream, // 根据开关决定是否流式
      };
      const sentThinking = applyDeepSeekThinking(requestBody, endpoint, thinking);

      // 4. 发起原生 Fetch 请求
      console.log(
        `[记恶 Debug] Backend Proxy Fetch to: ${endpoint}`,
        requestBody,
      );

      try {
        throwIfAborted(signal);

        const response = await proxyFetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
          },
          body: requestBody,
          isStream: !!stream,
          signal,
        });

        throwIfAborted(signal);

        if (!response.ok) {
          const errText = await response.text();

          // 抛出带有状态码的错误，这样 toastr 就能显示 "401: Invalid Key"
          throw tagApiError(new Error(formatApiError(response.status, errText)), {
            status: response.status,
            retryAfter: response.retryAfter,
            proxyError: response.proxyError,
          });
        }

        // ==========================================
        // 响应解析 (兼容流式和非流式)
        // ==========================================

        // A. 非流式
        if (!stream) {
          let data;
          try {
            throwIfAborted(signal);
            data = await response.json();
            throwIfAborted(signal);
          } catch (e) {
            if (e?.name === "AbortError") throw e;
            throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
          }

          // 🔥【新增】优先检查厂商返回的错误信息
          // 很多中转站或 API 会返回 200 OK 但 body 里包含 error
          if (data.error) {
            console.error("[记恶] API Error Details:", data.error);
            const errorMsg = cleanErrorMessage(data.error);
            throw tagApiError(new Error(`API 业务错误: ${errorMsg}`), {
              status: 200,
              kind: "business",
            });
          }

          const choice = data.choices?.[0];
          const message = choice?.message;

          // 优先取 content；如果为空，尝试取 reasoning_content（防止因 max_tokens 截断导致报错）；最后尝试 text
          // reasoningFallback 为 false 时不取思维链:思考吃光额度时它会被当成正文交给解析
          const content =
            message?.content ||
            (reasoningFallback ? message?.reasoning_content : undefined) ||
            choice?.text;

          // 🔥 2. HTTP 200 但内容为空的处理
          if (!content) {
            console.warn(
              "[记恶] Empty Content. Full Response:",
              JSON.stringify(data, null, 2),
            );
          }
          if (returnMeta) {
            return {
              text: content || "",
              finish_reason: normalizeFinishReason(choice?.finish_reason),
              usage: normalizeOpenAIUsage(data.usage),
              model: data.model || model || null,
              sent_thinking: sentThinking,
            };
          }
          if (!content) {
            // 交给调用方统一展示错误，避免同一个 API 错误弹出多次。
            throw new Error("回复内容为空");
          }
          return content;
        }

        // B. 流式解析 (SSE)
        // 即使是 summary 任务通常等待结果，我们也要正确消耗流
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let fullText = "";
        let buffer = "";
        // 结束原因只在末块出现;用量只有端点主动回传时才有(不额外请求 stream_options)
        let streamFinish = null;
        let streamUsage = null;
        let streamModel = null;
        const noteStreamMeta = (json) => {
          if (json?.choices?.[0]?.finish_reason)
            streamFinish = json.choices[0].finish_reason;
          if (json?.usage) streamUsage = json.usage;
          if (json?.model) streamModel = json.model;
        };

        while (true) {
          throwIfAborted(signal);
          const { done, value } = await reader.read();
          throwIfAborted(signal);
          if (done) break;

          // 解码当前块并追加到缓冲区
          buffer += decoder.decode(value, { stream: true });

          // 按行分割处理
          const lines = buffer.split("\n");
          // 数组最后一行可能不完整，留到下一次处理
          buffer = lines.pop();

          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith("data: ")) {
              const jsonStr = trimmed.slice(6);
              if (jsonStr === "[DONE]") continue;
              try {
                const json = JSON.parse(jsonStr);
                noteStreamMeta(json);
                const content =
                  json.choices?.[0]?.delta?.content ||
                  json.choices?.[0]?.text ||
                  json.content;
                if (content) fullText += content;
              } catch (e) {
                throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
              }
            }
          }
        }

        const residual = buffer.trim();
        if (residual.startsWith("data: ")) {
          const jsonStr = residual.slice(6).trim();
          if (jsonStr && jsonStr !== "[DONE]") {
            try {
              const json = JSON.parse(jsonStr);
              noteStreamMeta(json);
              const content =
                json.choices?.[0]?.delta?.content ||
                json.choices?.[0]?.text ||
                json.content;
              if (content) fullText += content;
            } catch (e) {
              throw tagApiError(new Error("内容不完整或解析错误"), { kind: "bad_response" });
            }
          }
        }

        if (returnMeta) {
          return {
            text: fullText,
            finish_reason: normalizeFinishReason(streamFinish),
            usage: normalizeOpenAIUsage(streamUsage),
            model: streamModel || model || null,
            sent_thinking: sentThinking,
          };
        }
        if (!fullText) throw new Error("回复内容为空");
        return fullText;
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        scrubSecretFromError(error, secretForLogs);
        console.error("[记恶] Direct API Error Details:", error);
        // 事故里要记"实际发出的思考参数":请求失败时它只在这里拿得到
        throw tagApiError(error, { sentThinking });
      }
    }
  } catch (error) {
    if (error?.name === "AbortError") {
      throw error;
    }

    scrubSecretFromError(error, secretForLogs);
    // 🟢 3. 捕捉真正的错误原因并打印到 F12
    console.error(
      `[记恶 崩溃现场] generateText 在处理 ${purpose} 时炸了:`,
      error.message,
    );
    throw error; // 继续向上抛出
  }
}
