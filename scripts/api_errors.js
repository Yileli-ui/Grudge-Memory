// 副 API 错误分类 + 响应元信息归一。纯函数,不碰任何浏览器全局,tests/ 下的单测直接 import。
// 分类口径由状态更新的重试循环与 GC 上报共用,检索侧要做同类分类时也应复用这一份。

// 429 最多等这么久:状态更新挂在生成结束之后,等太久不如交给下一轮
export const RATE_LIMIT_MAX_WAIT_MS = 5000;
// 429 没带 Retry-After 时的固定短退避
export const RATE_LIMIT_DEFAULT_WAIT_MS = 2000;
// 5xx / 超时 / 网络错误重发前的等待
export const TRANSIENT_RETRY_WAIT_MS = 1000;

// 事故 reason 与提示文案共用的中文类别名
export const API_ERROR_LABELS = Object.freeze({
  bad_request: "请求被拒绝",
  auth: "鉴权失败",
  balance: "余额不足",
  rate_limit: "限流",
  server: "服务端错误",
  timeout: "请求超时",
  network: "网络错误",
  bad_response: "响应无法解析",
  business: "业务错误",
  unknown: "未知错误",
  abort: "已取消",
});

// 在 Error 上挂结构化字段(status / retryAfter / proxyError / kind),message 不变,
// 旧调用方只看 message 的行为不受影响。空值不挂。
export function tagApiError(error, fields = {}) {
  if (!error || typeof error !== "object") return error;
  for (const [k, v] of Object.entries(fields || {})) {
    if (v !== undefined && v !== null && v !== "") error[k] = v;
  }
  return error;
}

// Retry-After 头:秒数或 HTTP-date,换算成毫秒;缺失或无法解析返回 null
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - now);
}

function toStatusCode(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

// 返回 {kind, status, retryable, waitMs}。retryable 只表示"值得重发一次",
// 重发几次由调用方控制。旧后端不带 X-Grudge-Proxy-Error 头,它把网络错误包成 500,
// 这种情况只能按 server 处理(同样重试一次)。
export function classifyApiError(err, now = Date.now()) {
  const status = toStatusCode(err?.status);
  const out = (kind, retryable, waitMs = 0) => ({ kind, status, retryable, waitMs });
  if (err?.name === "AbortError") return out("abort", false);
  const hint = err?.kind;
  const proxyError = String(err?.proxyError || "");
  if (hint === "business") return out("business", false);
  if (hint === "bad_response") return out("bad_response", true, TRANSIENT_RETRY_WAIT_MS);
  if (hint === "network") return out("network", true, TRANSIENT_RETRY_WAIT_MS);
  if (status === null) return out("unknown", false);
  if ([400, 404, 413, 422].includes(status)) return out("bad_request", false);
  if (status === 401 || status === 403) return out("auth", false);
  // DeepSeek 余额不足;重发只会再扣一次失败
  if (status === 402) return out("balance", false);
  if (status === 429) {
    const ra = parseRetryAfter(err?.retryAfter, now);
    return out(
      "rate_limit",
      true,
      Math.min(ra ?? RATE_LIMIT_DEFAULT_WAIT_MS, RATE_LIMIT_MAX_WAIT_MS),
    );
  }
  if (status === 408 || /TIMEOUT/i.test(proxyError))
    return out("timeout", true, TRANSIENT_RETRY_WAIT_MS);
  // status 0:浏览器连不上酒馆后端;带代理错误头:后端连不上上游
  if (status === 0 || proxyError) return out("network", true, TRANSIENT_RETRY_WAIT_MS);
  if (status >= 500) return out("server", true, TRANSIENT_RETRY_WAIT_MS);
  return out("unknown", false);
}

// 结束原因归一:OpenAI 兼容端原样小写;Gemini 的 MAX_TOKENS 对应 length、STOP 对应 stop
const GOOGLE_FINISH_REASONS = Object.freeze({ MAX_TOKENS: "length", STOP: "stop" });
export function normalizeFinishReason(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw);
  return Object.hasOwn(GOOGLE_FINISH_REASONS, s)
    ? GOOGLE_FINISH_REASONS[s]
    : s.toLowerCase();
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// 用量归一成同一形状,缺的字段填 null。DeepSeek 的缓存命中在 prompt_cache_hit_tokens,
// OpenAI 在 prompt_tokens_details.cached_tokens;思考用量在 completion_tokens_details.reasoning_tokens
export function normalizeOpenAIUsage(u) {
  if (!u || typeof u !== "object") return null;
  return {
    prompt_tokens: num(u.prompt_tokens),
    completion_tokens: num(u.completion_tokens),
    prompt_cache_hit_tokens:
      num(u.prompt_cache_hit_tokens) ?? num(u.prompt_tokens_details?.cached_tokens),
    prompt_cache_miss_tokens: num(u.prompt_cache_miss_tokens),
    reasoning_tokens: num(u.completion_tokens_details?.reasoning_tokens),
  };
}

export function normalizeGoogleUsage(u) {
  if (!u || typeof u !== "object") return null;
  return {
    prompt_tokens: num(u.promptTokenCount),
    completion_tokens: num(u.candidatesTokenCount),
    prompt_cache_hit_tokens: num(u.cachedContentTokenCount),
    prompt_cache_miss_tokens: null,
    reasoning_tokens: num(u.thoughtsTokenCount),
  };
}
