// P1(状态通道止血)的纯函数单测:API 错误分类与用量归一、重试纠错说明、Zod 逐路径回退、
// 楼层写入身份核对、按 swipe 分份的 message 变量对齐、本楼 $meta 组装。
// 运行:在扩展目录下 node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  RATE_LIMIT_MAX_WAIT_MS,
  RATE_LIMIT_DEFAULT_WAIT_MS,
  TRANSIENT_RETRY_WAIT_MS,
  API_ERROR_LABELS,
  tagApiError,
  parseRetryAfter,
  classifyApiError,
  normalizeFinishReason,
  normalizeOpenAIUsage,
  normalizeGoogleUsage,
} from "../scripts/api_errors.js";
import {
  STATUS_PIPELINE,
  STATUS_META_VERSION,
  RETRY_NOTICE_MAX,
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
} from "../scripts/status_safety.js";
import { hashText, normalizeFloorBody } from "../scripts/utils.js";

const httpErr = (status, fields = {}) =>
  tagApiError(new Error(`错误码 ${status}`), { status, ...fields });

// ---------- API 错误分类 ----------
test("classifyApiError:请求错误、鉴权、余额、业务错误、无状态码与取消都不重发", () => {
  for (const s of [400, 404, 413, 422]) {
    assert.deepEqual(classifyApiError(httpErr(s)), {
      kind: "bad_request",
      status: s,
      retryable: false,
      waitMs: 0,
    });
  }
  for (const s of [401, 403]) assert.equal(classifyApiError(httpErr(s)).kind, "auth");
  assert.equal(classifyApiError(httpErr(402)).kind, "balance");
  for (const s of [401, 402, 403]) assert.equal(classifyApiError(httpErr(s)).retryable, false);

  assert.deepEqual(
    classifyApiError(tagApiError(new Error("API 业务错误"), { status: 200, kind: "business" })),
    { kind: "business", status: 200, retryable: false, waitMs: 0 },
  );
  // 插件内部抛的普通错误没有状态码
  assert.deepEqual(classifyApiError(new Error("回复内容为空")), {
    kind: "unknown",
    status: null,
    retryable: false,
    waitMs: 0,
  });
  const abort = new Error("请求已取消");
  abort.name = "AbortError";
  assert.equal(classifyApiError(abort).kind, "abort");
  assert.equal(classifyApiError(abort).retryable, false);
  assert.deepEqual(classifyApiError(httpErr(302)), {
    kind: "unknown",
    status: 302,
    retryable: false,
    waitMs: 0,
  });
  assert.equal(classifyApiError(null).kind, "unknown");
});

test("classifyApiError:限流、服务端、超时、网络、响应无法解析值得重发一次", () => {
  const NOW = Date.parse("2026-09-29T00:00:00Z");
  assert.deepEqual(classifyApiError(httpErr(429), NOW), {
    kind: "rate_limit",
    status: 429,
    retryable: true,
    waitMs: RATE_LIMIT_DEFAULT_WAIT_MS,
  });
  assert.equal(classifyApiError(httpErr(429, { retryAfter: "3" }), NOW).waitMs, 3000);
  assert.equal(classifyApiError(httpErr(429, { retryAfter: "0" }), NOW).waitMs, 0);
  // 等待封顶
  assert.equal(
    classifyApiError(httpErr(429, { retryAfter: "120" }), NOW).waitMs,
    RATE_LIMIT_MAX_WAIT_MS,
  );
  // HTTP-date 形式
  const inFour = new Date(NOW + 4000).toUTCString();
  assert.equal(classifyApiError(httpErr(429, { retryAfter: inFour }), NOW).waitMs, 4000);
  const inMinute = new Date(NOW + 60000).toUTCString();
  assert.equal(
    classifyApiError(httpErr(429, { retryAfter: inMinute }), NOW).waitMs,
    RATE_LIMIT_MAX_WAIT_MS,
  );

  for (const s of [500, 502, 503]) {
    assert.deepEqual(classifyApiError(httpErr(s)), {
      kind: "server",
      status: s,
      retryable: true,
      waitMs: TRANSIENT_RETRY_WAIT_MS,
    });
  }
  // 状态码是字符串时照样识别
  assert.equal(classifyApiError(httpErr("503")).status, 503);
  assert.equal(classifyApiError(httpErr(408)).kind, "timeout");
  // 后端代理错误头:超时类判超时,其余判网络(状态码仍是 500)
  assert.equal(
    classifyApiError(httpErr(500, { proxyError: "UND_ERR_HEADERS_TIMEOUT" })).kind,
    "timeout",
  );
  assert.equal(classifyApiError(httpErr(500, { proxyError: "ECONNRESET" })).kind, "network");
  // 浏览器连不上酒馆后端
  assert.equal(classifyApiError(httpErr(0)).kind, "network");
  assert.deepEqual(classifyApiError(tagApiError(new Error("x"), { kind: "bad_response" })), {
    kind: "bad_response",
    status: null,
    retryable: true,
    waitMs: TRANSIENT_RETRY_WAIT_MS,
  });
  // 流式中途断开
  assert.equal(classifyApiError(tagApiError(new Error("x"), { kind: "network" })).retryable, true);
});

test("classifyApiError 可能给出的每个类别都有中文名", () => {
  const abort = new Error("a");
  abort.name = "AbortError";
  const samples = [
    abort,
    tagApiError(new Error(), { kind: "business" }),
    tagApiError(new Error(), { kind: "bad_response" }),
    tagApiError(new Error(), { kind: "network" }),
    new Error(),
    httpErr(400),
    httpErr(401),
    httpErr(402),
    httpErr(429),
    httpErr(408),
    httpErr(0),
    httpErr(500),
  ];
  const kinds = new Set(samples.map((e) => classifyApiError(e).kind));
  assert.equal(kinds.size, 11);
  for (const k of kinds) assert.ok(API_ERROR_LABELS[k], `缺少类别名:${k}`);
});

test("parseRetryAfter:秒数、HTTP-date、缺失与无法解析", () => {
  const NOW = Date.parse("2026-09-29T00:00:00Z");
  for (const v of [undefined, null, "", "   "]) assert.equal(parseRetryAfter(v, NOW), null);
  assert.equal(parseRetryAfter("2", NOW), 2000);
  assert.equal(parseRetryAfter(" 7 ", NOW), 7000);
  assert.equal(parseRetryAfter("1.5", NOW), 1500);
  assert.equal(parseRetryAfter(3, NOW), 3000);
  assert.equal(parseRetryAfter(new Date(NOW + 9000).toUTCString(), NOW), 9000);
  // 已经过去的时间点不等
  assert.equal(parseRetryAfter(new Date(NOW - 9000).toUTCString(), NOW), 0);
  assert.equal(parseRetryAfter("soon", NOW), null);
});

test("tagApiError:只挂非空字段,message 不变,原对象返回", () => {
  const e = new Error("错误码 429: rpm");
  const out = tagApiError(e, { status: 429, retryAfter: null, proxyError: "", kind: undefined });
  assert.equal(out, e);
  assert.equal(e.message, "错误码 429: rpm");
  assert.equal(e.status, 429);
  for (const k of ["retryAfter", "proxyError", "kind"]) assert.ok(!(k in e), k);
  // 0 不是空值
  assert.equal(tagApiError(new Error(), { status: 0 }).status, 0);
  assert.equal(tagApiError("x", { status: 1 }), "x");
  assert.equal(tagApiError(null, { status: 1 }), null);
});

test("normalizeFinishReason:Gemini 两个名字对应到 OpenAI 口径,其余原样小写", () => {
  for (const v of [undefined, null, ""]) assert.equal(normalizeFinishReason(v), null);
  assert.equal(normalizeFinishReason("MAX_TOKENS"), "length");
  assert.equal(normalizeFinishReason("STOP"), "stop");
  assert.equal(normalizeFinishReason("length"), "length");
  assert.equal(normalizeFinishReason("SAFETY"), "safety");
  assert.equal(normalizeFinishReason("Content_Filter"), "content_filter");
});

test("normalizeOpenAIUsage:DeepSeek 与 OpenAI 两种缓存字段,0 不被吞", () => {
  assert.equal(normalizeOpenAIUsage(null), null);
  assert.equal(normalizeOpenAIUsage("x"), null);
  assert.deepEqual(
    normalizeOpenAIUsage({
      prompt_tokens: 1200,
      completion_tokens: 300,
      prompt_cache_hit_tokens: 1024,
      prompt_cache_miss_tokens: 176,
      completion_tokens_details: { reasoning_tokens: 0 },
    }),
    {
      prompt_tokens: 1200,
      completion_tokens: 300,
      prompt_cache_hit_tokens: 1024,
      prompt_cache_miss_tokens: 176,
      reasoning_tokens: 0,
    },
  );
  assert.deepEqual(
    normalizeOpenAIUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 64 },
    }),
    {
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_cache_hit_tokens: 64,
      prompt_cache_miss_tokens: null,
      reasoning_tokens: null,
    },
  );
  // DeepSeek 字段为 0 时不退回 OpenAI 字段
  assert.equal(
    normalizeOpenAIUsage({ prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 50 } })
      .prompt_cache_hit_tokens,
    0,
  );
  assert.equal(normalizeOpenAIUsage({ prompt_tokens: "100" }).prompt_tokens, null);
  assert.equal(normalizeOpenAIUsage({ prompt_tokens: NaN }).prompt_tokens, null);
});

test("normalizeGoogleUsage:字段对应", () => {
  assert.equal(normalizeGoogleUsage(undefined), null);
  assert.deepEqual(
    normalizeGoogleUsage({
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      cachedContentTokenCount: 3,
      thoughtsTokenCount: 2,
    }),
    {
      prompt_tokens: 10,
      completion_tokens: 5,
      prompt_cache_hit_tokens: 3,
      prompt_cache_miss_tokens: null,
      reasoning_tokens: 2,
    },
  );
});

// ---------- 重试纠错说明 ----------
const ALL_CODES = [
  "empty",
  "json_parse",
  "error_body",
  "not_object",
  "unknown_roots",
  "no_known_root",
  "truncated",
  "zod",
];

test("buildRetryNotice:每类失败都有说明,不超长,不含举例", () => {
  const texts = new Set();
  for (const code of ALL_CODES) {
    const t = buildRetryNotice({ code, detail: [] });
    assert.ok(t.length > 0 && t.length <= RETRY_NOTICE_MAX, code);
    assert.ok(t.includes("上次失败原因"), code);
    assert.doesNotMatch(t, /例|比如|譬如|❌|✅/, code);
    texts.add(t);
  }
  assert.equal(texts.size, ALL_CODES.length, "各类失败的说明应互不相同");
  assert.match(buildRetryNotice({ code: "truncated" }), /截断/);
});

test("buildRetryNotice:具体项按类型给键名、实际类型或出错路径,最多 3 项,单项截断", () => {
  assert.ok(
    buildRetryNotice({ code: "unknown_roots", detail: ["世界观", "Thinking"] }).includes(
      "涉及顶层键 世界观、Thinking",
    ),
  );
  assert.ok(
    buildRetryNotice({ code: "no_known_root", detail: ["foo"] }).includes("涉及顶层键 foo"),
  );
  assert.ok(buildRetryNotice({ code: "not_object", detail: ["array"] }).includes("实际类型为数组"));
  assert.ok(buildRetryNotice({ code: "not_object", detail: ["object"] }).includes("实际类型为空值"));
  const zod = buildRetryNotice({
    code: "zod",
    detail: [
      { path: ["世界", "氛围标签"], code: "invalid_enum_value" },
      { path: ["_user", "持有金钱"], code: "invalid_union" },
      { path: [], code: "custom" },
      { path: ["第四项"], code: "invalid_type" },
    ],
  });
  assert.ok(zod.includes("世界.氛围标签(取值不在允许范围)"), zod);
  assert.ok(zod.includes("_user.持有金钱(类型不符)"), zod);
  assert.ok(zod.includes("整体结构(不符合规范)"), zod);
  assert.ok(!zod.includes("第四项"), "最多列 3 项");
  const long = buildRetryNotice({ code: "unknown_roots", detail: ["键".repeat(100)] });
  assert.ok(long.includes("键".repeat(40) + "…") && !long.includes("键".repeat(41)));
  // 空白压成一个空格
  assert.ok(buildRetryNotice({ code: "unknown_roots", detail: ["a \n\t b"] }).includes("a b"));
  // JSON 语法错不附具体项(不引用模型原文)
  const jp = buildRetryNotice({ code: "json_parse", detail: ["模型原文片段"] });
  assert.ok(!jp.includes("模型原文片段"));
  assert.ok(jp.endsWith("上次失败原因:JSON 语法不合法。"), jp);
  for (const code of ALL_CODES) {
    const t = buildRetryNotice({ code, detail: Array(10).fill("长".repeat(200)) });
    assert.ok(t.length <= RETRY_NOTICE_MAX, code);
  }
});

test("buildRetryNotice:未知失败类型用兜底说明,不写失败原因", () => {
  for (const f of [null, undefined, {}, { code: "别的" }]) {
    const t = buildRetryNotice(f);
    assert.ok(t.length > 0 && !t.includes("上次失败原因"));
  }
});

// ---------- Zod 逐路径回退 ----------
test("summarizeZodIssues:最多 limit 条,路径拼成点分,message 截到 200 字", () => {
  assert.deepEqual(summarizeZodIssues(null), []);
  const issues = [
    { path: ["世界", "天气"], code: "invalid_type", message: "m".repeat(300) },
    { path: "字符串路径", message: "x" },
    { path: ["a"] },
    { path: ["b"] },
  ];
  const s = summarizeZodIssues(issues);
  assert.equal(s.length, 3);
  assert.deepEqual(s[0], { path: "世界.天气", code: "invalid_type", message: "m".repeat(200) });
  assert.deepEqual(s[1], { path: "字符串路径", code: null, message: "x" });
  assert.deepEqual(s[2], { path: "a", code: null, message: "" });
  assert.equal(summarizeZodIssues(issues, 1).length, 1);
});

test("planZodRollback:路径截到第一个数字下标之前,去重,父路径吸收子路径", () => {
  assert.deepEqual(planZodRollback([]), { paths: [], unlocatable: true });
  assert.deepEqual(planZodRollback(undefined), { paths: [], unlocatable: true });
  assert.deepEqual(
    planZodRollback([{ path: ["女性角色", "甲", "债务", 2, "内容"] }]),
    { paths: [["女性角色", "甲", "债务"]], unlocatable: false },
  );
  assert.deepEqual(
    planZodRollback([
      { path: ["世界", "天气"] },
      { path: ["世界", "天气"] },
      { path: ["世界", "时间"] },
      { path: ["世界", "天"] },
    ]).paths,
    [
      ["世界", "天气"],
      ["世界", "时间"],
      ["世界", "天"],
    ],
  );
  assert.deepEqual(
    planZodRollback([{ path: ["世界", "天气"] }, { path: ["世界"] }]).paths,
    [["世界"]],
  );
});

test("planZodRollback:任一条定位不到(根对象出错或以下标开头)就整轮无法定位", () => {
  assert.equal(planZodRollback([{ path: [] }]).unlocatable, true);
  assert.equal(planZodRollback([{ path: [0, "x"] }]).unlocatable, true);
  assert.equal(planZodRollback([{}]).unlocatable, true);
  assert.equal(
    planZodRollback([{ path: ["世界", "天气"] }, { path: [] }]).unlocatable,
    true,
  );
});

test("planZodRollback:真名存储时 _user/_char 别名映射回真名", () => {
  const data = { 玩家: { 持有金钱: true }, 旁白: {} };
  assert.deepEqual(
    planZodRollback([{ path: ["_user", "持有金钱"] }, { path: ["_char", "x"] }], {
      data,
      userName: "玩家",
      charName: "旁白",
    }).paths,
    [
      ["玩家", "持有金钱"],
      ["旁白", "x"],
    ],
  );
  // 数据里本来就有 _user 键时不映射
  assert.deepEqual(
    planZodRollback([{ path: ["_user", "持有金钱"] }], {
      data: { _user: {}, 玩家: {} },
      userName: "玩家",
    }).paths,
    [["_user", "持有金钱"]],
  );
  // 真名不在数据里时不映射
  assert.deepEqual(
    planZodRollback([{ path: ["_user", "持有金钱"] }], { data: {}, userName: "玩家" }).paths,
    [["_user", "持有金钱"]],
  );
});

test("applyZodRollback:底座有值就恢复(深拷贝),没有就删掉,不改入参", () => {
  const candidate = {
    世界: { 天气: "坏值", 时间: "t2" },
    新根: { x: 1 },
    角色档案: { 甲: { DNA: "坏" } },
  };
  const base = { 世界: { 天气: "晴", 时间: "t1" }, 角色档案: { 甲: { DNA: "[a, b]", 基调: "冷" } } };
  const candSnap = structuredClone(candidate);
  const baseSnap = structuredClone(base);
  const rb = applyZodRollback(candidate, base, [["世界", "天气"], ["新根"], ["角色档案", "甲"]]);
  assert.deepEqual(rb.data, {
    世界: { 天气: "晴", 时间: "t2" },
    角色档案: { 甲: { DNA: "[a, b]", 基调: "冷" } },
  });
  assert.deepEqual(rb.restored, ["世界.天气", "角色档案.甲"]);
  assert.deepEqual(rb.removed, ["新根"]);
  assert.deepEqual(candidate, candSnap);
  assert.deepEqual(base, baseSnap);
  rb.data.角色档案.甲.基调 = "改";
  assert.equal(base.角色档案.甲.基调, "冷", "恢复的值必须是深拷贝");
});

test("applyZodRollback:中间层缺失时补建,父层不存在的删除不报错,空路径跳过", () => {
  assert.deepEqual(applyZodRollback({}, { 世界: { 天气: "晴" } }, [["世界", "天气"]]).data, {
    世界: { 天气: "晴" },
  });
  const rb = applyZodRollback({ a: 1 }, {}, [["不存在", "x"], [], null]);
  assert.deepEqual(rb.data, { a: 1 });
  assert.deepEqual(rb.removed, ["不存在.x"]);
  // 底座里是 undefined 按没有处理
  assert.deepEqual(applyZodRollback({ k: 2 }, { k: undefined }, [["k"]]).removed, ["k"]);
});

// ---------- 楼层写入身份 ----------
function floor(o) {
  return { is_user: false, ...o };
}

test("captureFloorIdentity:记下聊天、楼号、swipe、发送时间与去掉渲染标记后的正文哈希", () => {
  assert.equal(captureFloorIdentity(null, "c", 0), null);
  assert.equal(captureFloorIdentity([], "c", 0), null);
  const chat = [floor({ mes: "正文\n\n{{GRUDGE_STATUS::0}}", swipe_id: 1, send_date: "d1" })];
  assert.deepEqual(captureFloorIdentity(chat, "c1", 0), {
    chatId: "c1",
    msgId: 0,
    swipeId: 1,
    sendDate: "d1",
    bodyHash: hashText("正文"),
  });
  const bare = captureFloorIdentity([floor({ mes: "x", swipe_id: "坏" })], undefined, 0);
  assert.equal(bare.chatId, null);
  assert.equal(bare.swipeId, 0);
  assert.equal(bare.sendDate, null);
  assert.match(bare.bodyHash, /^[0-9a-f]{14}$/);
});

test("verifyFloorIdentity:unverified / chat_changed / floor_missing / same", () => {
  assert.deepEqual(verifyFloorIdentity(null, [], "c"), { verdict: "unverified" });
  const chat = [floor({ mes: "A", swipes: ["A"], swipe_id: 0, send_date: "d0" })];
  const ident = captureFloorIdentity(chat, "c", 0);
  assert.deepEqual(verifyFloorIdentity(ident, chat, "别的聊天"), {
    verdict: "stale",
    reason: "chat_changed",
  });
  assert.deepEqual(verifyFloorIdentity(ident, [], "c"), { verdict: "stale", reason: "floor_missing" });
  assert.deepEqual(verifyFloorIdentity(ident, [{ ...chat[0], is_user: true }], "c"), {
    verdict: "stale",
    reason: "floor_missing",
  });
  // 追加渲染标记、对象重建都不算变化
  const rebuilt = [floor({ mes: "A\n\n{{GRUDGE_STATUS::0}}", swipes: ["A"], swipe_id: 0, send_date: "d0" })];
  assert.deepEqual(verifyFloorIdentity(ident, rebuilt, "c"), { verdict: "same", swipeId: 0 });
  // chatId 的 undefined 与 null 视为同一个
  const noId = captureFloorIdentity(chat, undefined, 0);
  assert.equal(verifyFloorIdentity(noId, chat, null).verdict, "same");
});

test("verifyFloorIdentity:删掉前面的 swipe 使下标变化,仍判 same 并给出新下标", () => {
  const chat = [
    floor({ mes: "A", swipes: ["X", "A"], swipe_id: 1, send_date: "dA", swipe_info: [{ send_date: "dX" }, { send_date: "dA" }] }),
  ];
  const ident = captureFloorIdentity(chat, "c", 0);
  const after = [floor({ mes: "A", swipes: ["A"], swipe_id: 0, send_date: "dA", swipe_info: [{ send_date: "dA" }] })];
  assert.deepEqual(verifyFloorIdentity(ident, after, "c"), { verdict: "same", swipeId: 0 });
});

test("verifyFloorIdentity:请求期间用户划到新 swipe,原 swipe 还在就定向写回它", () => {
  const chat = [floor({ mes: "A", swipes: ["A"], swipe_id: 0, send_date: "d0", swipe_info: [{ send_date: "d0" }] })];
  const ident = captureFloorIdentity(chat, "c", 0);
  const swiped = [
    floor({ mes: "B", swipes: ["A", "B"], swipe_id: 1, send_date: "d1", swipe_info: [{ send_date: "d0" }, { send_date: "d1" }] }),
  ];
  assert.deepEqual(verifyFloorIdentity(ident, swiped, "c"), { verdict: "swipe_moved", swipeId: 0 });
  // 原 swipe 挪了下标(删掉它前面的 swipe 后又生成新的):在其余 swipe 里找回
  const chat2 = [
    floor({ mes: "A", swipes: ["X", "A"], swipe_id: 1, send_date: "dA", swipe_info: [{ send_date: "dX" }, { send_date: "dA" }] }),
  ];
  const ident2 = captureFloorIdentity(chat2, "c", 0);
  const shifted = [
    floor({ mes: "N", swipes: ["A", "N"], swipe_id: 1, send_date: "dN", swipe_info: [{ send_date: "dA" }, { send_date: "dN" }] }),
  ];
  assert.deepEqual(verifyFloorIdentity(ident2, shifted, "c"), { verdict: "swipe_moved", swipeId: 0 });
  // 新生成的 swipe 正文恰好相同,但发送时间不同:当前这份不是原来那份
  const sameText = [
    floor({ mes: "A", swipes: ["A", "A"], swipe_id: 1, send_date: "d1", swipe_info: [{ send_date: "d0" }, { send_date: "d1" }] }),
  ];
  assert.deepEqual(verifyFloorIdentity(ident, sameText, "c"), { verdict: "swipe_moved", swipeId: 0 });
});

test("verifyFloorIdentity:原 swipe 无法唯一确定、正文被改、原 swipe 被删,都判丢弃", () => {
  // 旧数据 swipe_info 没有发送时间,两份正文相同 → 无法唯一确定
  const ident = { chatId: "c", msgId: 0, swipeId: 2, sendDate: "dA", bodyHash: hashText("A") };
  const ambiguous = [
    floor({ mes: "B", swipes: ["A", "A", "B"], swipe_id: 2, send_date: "dB", swipe_info: [{}, {}, { send_date: "dB" }] }),
  ];
  assert.deepEqual(verifyFloorIdentity(ident, ambiguous, "c"), {
    verdict: "stale",
    reason: "swipe_ambiguous",
  });
  // 当前 swipe 的发送时间对得上、正文变了 → 正是那一份被改了
  const chat = [floor({ mes: "A", swipes: ["A"], swipe_id: 0, send_date: "d0", swipe_info: [{ send_date: "d0" }] })];
  const id0 = captureFloorIdentity(chat, "c", 0);
  const edited = [floor({ mes: "A 改", swipes: ["A 改"], swipe_id: 0, send_date: "d0", swipe_info: [{ send_date: "d0" }] })];
  assert.deepEqual(verifyFloorIdentity(id0, edited, "c"), { verdict: "stale", reason: "body_changed" });
  // 原 swipe 被删,剩下的是别的 swipe
  const two = [
    floor({ mes: "A", swipes: ["A", "B"], swipe_id: 0, send_date: "d0", swipe_info: [{ send_date: "d0" }, { send_date: "d1" }] }),
  ];
  const id1 = captureFloorIdentity(two, "c", 0);
  const gone = [floor({ mes: "B", swipes: ["B"], swipe_id: 0, send_date: "d1", swipe_info: [{ send_date: "d1" }] })];
  assert.deepEqual(verifyFloorIdentity(id1, gone, "c"), { verdict: "stale", reason: "swipe_gone" });
});

test("verifyFloorIdentity:右划生成窗口内(swipe_id 指向还没开格的新下标)不判 same,定向到原 swipe", () => {
  const chat = [floor({ mes: "A", swipes: ["A"], swipe_id: 0, send_date: "d0", swipe_info: [{ send_date: "d0" }] })];
  const ident = captureFloorIdentity(chat, "c", 0);
  chat[0].swipe_id = 1; // mes 与 send_date 仍是原 swipe 的
  assert.deepEqual(verifyFloorIdentity(ident, chat, "c"), { verdict: "swipe_moved", swipeId: 0 });
  // 没有 swipes 数组的旧楼不受影响
  const bare = [floor({ mes: "A", swipe_id: 0 })];
  const id2 = captureFloorIdentity(bare, "c", 0);
  assert.equal(verifyFloorIdentity(id2, bare, "c").verdict, "same");
});

test("captureFloorIdentity / verifyFloorIdentity:bodyOf 换成提示词同款清洗后,提示词看不见的改动不算正文变化", () => {
  const strip = (t) => normalizeFloorBody(t).replace(/<recall>[\s\S]*?<\/recall>/g, "").trim();
  const chat = [floor({ mes: "正文<recall>q</recall>", swipe_id: 0 })];
  const ident = captureFloorIdentity(chat, "c", 0, { bodyOf: strip });
  assert.equal(ident.bodyHash, hashText("正文"));
  chat[0].mes = "正文";
  assert.equal(verifyFloorIdentity(ident, chat, "c", { bodyOf: strip }).verdict, "same");
  chat[0].mes = "正文改了";
  assert.equal(verifyFloorIdentity(ident, chat, "c", { bodyOf: strip }).verdict, "stale");
  // 原 swipe 查找同样用 bodyOf
  const chat2 = [
    floor({ mes: "B", swipes: ["A<recall>q</recall>", "B"], swipe_id: 1, send_date: "d1", swipe_info: [{ send_date: "d0" }, { send_date: "d1" }] }),
  ];
  const ident2 = { chatId: "c", msgId: 0, swipeId: 0, sendDate: "d0", bodyHash: hashText("A") };
  assert.deepEqual(verifyFloorIdentity(ident2, chat2, "c", { bodyOf: strip }), { verdict: "swipe_moved", swipeId: 0 });
});

test("verifyFloorIdentity:发请求时没有发送时间,按下标区分正文被改与原 swipe 不在", () => {
  const ident = { chatId: "c", msgId: 0, swipeId: 0, sendDate: null, bodyHash: hashText("A") };
  assert.deepEqual(verifyFloorIdentity(ident, [floor({ mes: "A2", swipe_id: 0 })], "c"), {
    verdict: "stale",
    reason: "body_changed",
  });
  assert.deepEqual(verifyFloorIdentity(ident, [floor({ mes: "B", swipes: ["B", "C"], swipe_id: 1 })], "c"), {
    verdict: "stale",
    reason: "swipe_gone",
  });
  assert.equal(verifyFloorIdentity(ident, [floor({ mes: "A", swipe_id: 0 })], "c").verdict, "same");
});

// ---------- 按 swipe 分份的 message 变量 ----------
test("readSwipeGrudgeData:数组与普通对象两种形态,深拷贝,空的返回 null", () => {
  const m = { variables: [{ grudge_data: { a: 1 } }, { grudge_data: { b: { c: 2 } } }] };
  const got = readSwipeGrudgeData(m, 1);
  assert.deepEqual(got, { b: { c: 2 } });
  got.b.c = 9;
  assert.equal(m.variables[1].grudge_data.b.c, 2);
  assert.deepEqual(readSwipeGrudgeData({ variables: { 0: {}, 1: { grudge_data: { x: 1 } } } }, 1), { x: 1 });
  assert.equal(readSwipeGrudgeData({ variables: [{ grudge_data: {} }] }, 0), null);
  assert.equal(readSwipeGrudgeData({ variables: [{ grudge_data: [1] }] }, 0), null);
  assert.equal(readSwipeGrudgeData({ variables: [{}] }, 3), null);
  assert.equal(readSwipeGrudgeData(undefined, 0), null);
  assert.equal(readSwipeGrudgeData({ variables: "坏" }, 0), null);
  // 只剩系统根按没有数据处理
  assert.equal(readSwipeGrudgeData({ variables: [{ grudge_data: { $meta: { v: 1 } } }] }, 0), null);
  assert.deepEqual(readSwipeGrudgeData({ variables: [{ grudge_data: { $meta: {}, 世界: {} } }] }, 0), {
    $meta: {},
    世界: {},
  });
});

test("ensureSwipeVariables:缺失建数组,普通对象转数组,不足补到下标,原数组就地补齐", () => {
  const m1 = { swipes: ["a", "b", "c"] };
  const v1 = ensureSwipeVariables(m1, 0);
  assert.equal(v1, m1.variables);
  assert.deepEqual(v1, [{}, {}, {}]);
  assert.deepEqual(ensureSwipeVariables({}, 0), [{}]);
  const m2 = { swipes: ["a", "b"], variables: { 0: { x: 1 } } };
  assert.deepEqual(ensureSwipeVariables(m2, 0), [{ x: 1 }, {}]);
  assert.ok(Array.isArray(m2.variables));
  const arr = [{ x: 1 }];
  const m3 = { swipes: ["a"], variables: arr };
  assert.equal(ensureSwipeVariables(m3, 3), arr);
  assert.deepEqual(arr, [{ x: 1 }, {}, {}, {}]);
  const m4 = { swipes: ["a", "b"], variables: [null, { y: 1 }] };
  assert.deepEqual(ensureSwipeVariables(m4, 1), [{}, { y: 1 }]);
});

test("alignSwipeVariables:跳过的各种情况", () => {
  assert.deepEqual(alignSwipeVariables(null, 0), { action: "skip", why: "no_message" });
  assert.deepEqual(alignSwipeVariables({ variables: [] }, -1), { action: "skip", why: "bad_swipe_id" });
  assert.deepEqual(alignSwipeVariables({ variables: [] }, 1.5), { action: "skip", why: "bad_swipe_id" });
  assert.deepEqual(alignSwipeVariables({ variables: { 0: {} } }, 0), { action: "object_form" });
  assert.deepEqual(alignSwipeVariables({}, 0), { action: "skip", why: "no_variables" });
  assert.deepEqual(alignSwipeVariables({ swipes: ["a"], variables: [{}] }, 1), {
    action: "skip",
    why: "beyond_variables",
  });
});

test("alignSwipeVariables:删掉对应那一份;同一次删除重复到达只处理一次;之后的新删除照常处理", () => {
  const marks = new WeakMap();
  // ST 已删掉 swipes[1](b),variables 还是三份
  const m = {
    swipes: ["a", "c"],
    variables: [{ grudge_data: { v: "A" } }, { grudge_data: { v: "B" }, 别的插件: 1 }, { grudge_data: { v: "C" } }],
  };
  const res = alignSwipeVariables(m, 1, marks);
  assert.deepEqual(res, {
    action: "spliced",
    varsLenBefore: 3,
    varsLenAfter: 2,
    swipesLenAfter: 2,
    hadGrudgeData: true,
  });
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["A", "C"]);
  assert.deepEqual(alignSwipeVariables(m, 1, marks), { action: "skip", why: "already_aligned" });
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["A", "C"]);
  // 之后生成了新 swipe d 并写过变量,再删下标 1(c):形态变了,不当成重复
  m.swipes = ["a", "d"];
  m.variables.push({ grudge_data: { v: "D" } });
  const res2 = alignSwipeVariables(m, 1, marks);
  assert.equal(res2.action, "spliced");
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["A", "D"]);
  // 被删那一份没有 grudge_data
  const m2 = { swipes: ["b"], variables: [{ 别的: 1 }, { grudge_data: { v: "B" } }] };
  assert.equal(alignSwipeVariables(m2, 0).hadGrudgeData, false);
  assert.deepEqual(m2.variables, [{ grudge_data: { v: "B" } }]);
});

test("alignSwipeVariables:别的处理器先删过时按落盘正文哈希识别,不再删第二次", () => {
  const entry = (v, body) => ({ grudge_data: { v, $meta: { body_hash: hashText(body) } } });
  // 别的处理器已删掉 b 那一份:下标 1 上是 c 自己的一份(正文带渲染标记也认)
  const done = { swipes: ["a", "c\n\n{{GRUDGE_STATUS::2}}"], variables: [entry("A", "a"), entry("C", "c")] };
  assert.deepEqual(alignSwipeVariables(done, 1, new WeakMap()), { action: "skip", why: "aligned_by_other" });
  assert.deepEqual(done.variables.map((x) => x.grudge_data.v), ["A", "C"]);
  // variables 份数多于 swipes:还没人删,照删(不看哈希)
  const fresh = { swipes: ["a", "c"], variables: [entry("A", "a"), entry("B", "b"), entry("C", "c")] };
  assert.equal(alignSwipeVariables(fresh, 1).action, "spliced");
  assert.deepEqual(fresh.variables.map((x) => x.grudge_data.v), ["A", "C"]);
  // 后来的 swipe 从没写过变量(份数不多于 swipes),被删下标上是被删那份:照删
  const short = { swipes: ["a", "c"], variables: [entry("A", "a"), entry("B", "b")] };
  assert.equal(alignSwipeVariables(short, 1).action, "spliced");
  assert.deepEqual(short.variables.map((x) => x.grudge_data.v), ["A"]);
  // 没有哈希的旧数据照删
  const old = { swipes: ["a", "c"], variables: [{ grudge_data: { v: "A" } }, { grudge_data: { v: "C" } }] };
  assert.equal(alignSwipeVariables(old, 1).action, "spliced");
  // 正文哈希按落盘时的清洗算:传同一个 bodyOf 才认得出
  const strip = (t) => normalizeFloorBody(t).replace(/<recall>[\s\S]*?<\/recall>/g, "").trim();
  const done2 = { swipes: ["a", "c<recall>q</recall>"], variables: [entry("A", "a"), entry("C", "c")] };
  assert.equal(alignSwipeVariables(done2, 1, null, { bodyOf: strip }).why, "aligned_by_other");
  const done3 = { swipes: ["a", "c<recall>q</recall>"], variables: [entry("A", "a"), entry("C", "c")] };
  assert.equal(alignSwipeVariables(done3, 1).action, "spliced");
});

// ---------- 本楼 $meta ----------
test("buildStatusMeta:缺省字段为 null,用量整理成固定形状,0 保留", () => {
  assert.deepEqual(buildStatusMeta(), {
    v: STATUS_META_VERSION,
    pipeline: STATUS_PIPELINE,
    body_hash: null,
    model: null,
    attempts: null,
    format_attempt: null,
    finish_reason: null,
    cache_hit: null,
    usage: null,
  });
  const meta = buildStatusMeta({
    bodyHash: "abc",
    model: "deepseek-flash",
    attempts: 2,
    formatAttempt: 1,
    finishReason: "stop",
    usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, 多余: 1 },
  });
  assert.equal(meta.cache_hit, 0);
  assert.deepEqual(meta.usage, {
    prompt_tokens: 100,
    completion_tokens: null,
    prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: null,
    reasoning_tokens: null,
  });
  assert.equal(meta.model, "deepseek-flash");
  assert.equal(buildStatusMeta({ model: "" }).model, null);
});

test("mergeStatusMeta:本楼其余字段保留,本次字段覆盖,不改入参", () => {
  const floorMeta = { 写入楼: 2, 标记: "S", pipeline: "旧" };
  const fresh = { pipeline: "v6", v: 1 };
  assert.deepEqual(mergeStatusMeta(floorMeta, fresh), { 写入楼: 2, 标记: "S", pipeline: "v6", v: 1 });
  assert.deepEqual(floorMeta, { 写入楼: 2, 标记: "S", pipeline: "旧" });
  for (const bad of [null, undefined, "x", [1]]) {
    assert.deepEqual(mergeStatusMeta(bad, fresh), fresh);
  }
  assert.deepEqual(mergeStatusMeta(floorMeta, null), floorMeta);
});

test("mergeStatusMeta:现有 $meta 记的是另一份正文(克隆来的前一楼变量)时不继承它的字段", () => {
  assert.deepEqual(mergeStatusMeta({ body_hash: "aaa", 旧字段: 1, v: 1 }, { body_hash: "bbb", v: 1 }), {
    body_hash: "bbb",
    v: 1,
  });
  assert.deepEqual(mergeStatusMeta({ body_hash: "aaa", 旧字段: 1 }, { body_hash: "aaa", v: 1 }), {
    body_hash: "aaa",
    旧字段: 1,
    v: 1,
  });
  // 本次没取到正文哈希时照旧合并
  assert.deepEqual(mergeStatusMeta({ body_hash: "aaa", 旧字段: 1 }, { body_hash: null, v: 1 }), {
    body_hash: null,
    旧字段: 1,
    v: 1,
  });
});
