// 状态管线的验收单测(替代真机):用假的酒馆上下文 / 酒馆助手 / 副 API 跑真实的
// status_logic.js,覆盖 自动更新、GC、YAML 保存、楼层管理器保存、只写服饰tag,
// 以及宏、副模型提示词、思考引擎这些输出出口。
// 运行:在扩展目录下 node --test tests/*.test.mjs(依赖酒馆根目录 node_modules 里的 lodash 与 zod)
import test from "node:test";
import assert from "node:assert/strict";
import lodash from "lodash";
import { z } from "zod";

// ---------- 假环境(必须在 import status_logic.js 之前装好) ----------
const noop = () => {};
const USER = "玩家";
const chat = [];
const requests = [];
const replies = [];
const incidents = [];
const macros = [];
const logs = [];
const toasts = [];

const extensionSettings = {
  grudge_memory_system: {
    api: {
      status: { source: "openai", url: "http://127.0.0.1:9/v1", key: "test-dummy", model: "m", stream: false },
      llm: { source: "openai", url: "http://127.0.0.1:9/v1", key: "test-dummy", model: "m", stream: false },
    },
    status: {
      status_enabled: true,
      injection_settings: { enabled: false },
      update_management: { panel_enabled: false },
      regex_settings: {},
    },
    think: { enabled: true, channel: "status" },
  },
};

const ctx = {
  extensionSettings,
  saveSettingsDebounced: noop,
  eventSource: { on: noop, emit: noop, makeFirst: noop, makeLast: noop },
  event_types: new Proxy({}, { get: (_t, k) => String(k) }),
  chat,
  userName: USER,
  name1: USER,
  characterId: 0,
  characters: [
    {
      name: "旁白",
      description: "",
      data: { extensions: { grudge_beautify_template: { enabled: true, template: "<b>{{status}}</b>" } } },
    },
  ],
  powerUserSettings: { persona_name: USER, persona_description: "" },
  chatId: undefined, // 无世界书:syncStatusToWorldBook 直接返回
};

const view = (m) => ({
  message_id: m.message_id,
  is_user: m.is_user,
  role: m.is_user ? "user" : "assistant",
  name: m.name,
  message: m.message,
});

// message 变量:数组形态按 swipe 分份,取当前 swipe 那一份(与酒馆助手一致);普通对象形态整体就是当前这份
const curVars = (m) => (Array.isArray(m?.variables) ? m.variables[m.swipe_id ?? 0] : m?.variables);
const setCurVars = (m, v) => {
  if (Array.isArray(m.variables)) m.variables[m.swipe_id ?? 0] = v;
  else m.variables = v;
};

const TavernHelper = {
  getChatMessages(range) {
    if (typeof range === "number") return chat[range] ? [view(chat[range])] : [];
    const s = String(range);
    const m = s.match(/^(\d+)-(\d+|\{\{lastMessageId\}\})$/);
    if (m) {
      const end = m[2].startsWith("{{") ? chat.length - 1 : Number(m[2]);
      return chat.slice(Number(m[1]), end + 1).map(view);
    }
    const one = s.match(/^\d+$/);
    return one && chat[Number(s)] ? [view(chat[Number(s)])] : [];
  },
  getVariables({ type, message_id }) {
    if (type !== "message") return {};
    const m =
      message_id === undefined || message_id === "latest"
        ? chat.filter((x) => !x.is_system).at(-1)
        : chat.at(message_id);
    return structuredClone(curVars(m) ?? {});
  },
  updateVariablesWith(fn, option) {
    const vars = TavernHelper.getVariables(option);
    const result = fn(vars);
    setCurVars(chat.at(option.message_id), result);
    return result;
  },
  deleteVariable(name, { message_id }) {
    const v = curVars(chat.at(message_id));
    if (v && name in v) {
      delete v[name];
      return { delete_occurred: true };
    }
    return { delete_occurred: false };
  },
  setChatMessages(list) {
    for (const { message_id, message } of list) {
      if (message !== undefined) chat[message_id].message = message;
    }
  },
  registerMacroLike(regex, fn) {
    macros.push({ regex, fn });
  },
  updateTavernRegexesWith(fn) {
    fn([]);
  },
};

function $() {
  const o = new Proxy({}, { get: () => () => o });
  return o;
}
// 副 API 的假回复:字符串即正文;对象可带 content / finish_reason / usage / model,或
// http:{status, retryAfter, proxyError, body} 模拟后端转发失败(走 jQuery 的 error 回调)。
// before 在回复之前执行,模拟请求期间用户的操作
$.ajax = (opts) => {
  const jq = { abort: noop, fail: () => jq, done: () => jq };
  const url = String(opts.url);
  if (url.includes("/proxy/forward")) {
    requests.push(JSON.parse(opts.data).body);
    const r = replies.shift();
    const reply = r && typeof r === "object" ? r : { content: r };
    queueMicrotask(() => {
      reply.before?.();
      if (reply.http) {
        const h = reply.http;
        const headers = { "retry-after": h.retryAfter, "x-grudge-proxy-error": h.proxyError };
        opts.error(
          {
            status: h.status,
            responseText: h.body ?? "",
            getResponseHeader: (n) => headers[String(n).toLowerCase()] ?? null,
          },
          "error",
        );
        return;
      }
      opts.success({
        ...(reply.model ? { model: reply.model } : {}),
        choices: [
          {
            message: { content: reply.content },
            ...(reply.finish_reason ? { finish_reason: reply.finish_reason } : {}),
          },
        ],
        ...(reply.usage ? { usage: reply.usage } : {}),
      });
    });
  } else if (url.includes("/incident")) {
    incidents.push(JSON.parse(opts.data));
  }
  return jq;
};

globalThis.window = globalThis;
globalThis.SillyTavern = { getContext: () => ctx };
globalThis.TavernHelper = TavernHelper;
globalThis.$ = $;
globalThis.jQuery = $;
globalThis.toastr = {
  info: noop,
  success: noop,
  warning: (m) => toasts.push(["warning", String(m)]),
  error: (m) => toasts.push(["error", String(m)]),
};
globalThis.dispatchEvent = () => true;
// 被测代码里有不清理的超时计时器(思考引擎 withTimeout 等),不让它们拖住进程
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...a) => {
  const t = realSetTimeout(...a);
  t?.unref?.();
  return t;
};
// 等重发退避与排队补跑时用原生计时器撑住事件循环(被测代码的计时器都 unref 了)
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
async function hold(promise) {
  const keep = setInterval(noop, 20);
  try {
    return await promise;
  } finally {
    clearInterval(keep);
  }
}
async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("waitFor 超时");
    await sleep(10);
  }
}
globalThis.addEventListener = noop;
globalThis._ = lodash;
globalThis.z = z;
for (const k of ["log", "info", "warn", "error", "debug", "group", "groupEnd"]) {
  console[k] = (...a) => logs.push(a.map(String).join(" "));
}

const SL = await import("../scripts/status_logic.js");
const U = await import("../scripts/utils.js");
const TE = await import("../scripts/think_engine.js");
SL.initStatusMacro();

// ---------- 测试数据 ----------
const META0 = { 写入楼: 0, 标记: "META_SENTINEL_0" };
const META2 = { 写入楼: 2, 标记: "META_SENTINEL_2" };

function baseState(meta) {
  return {
    世界: { 天气: "晴", 时间: "2026/01/01 08:00", 当前地点: "城门" },
    _user: { 信息: "旅人", 持有金钱: 10 },
    女性角色: {
      甲: { 基本设定: "设定甲", 在场追踪: { 状态: "在场" }, 位置与活动: "城门口" },
    },
    男性角色: {},
    角色档案: { 甲: { 基调: "冷", DNA: "[a, b]" } },
    势力簿: {},
    地点簿: { 城门: { 描述: "石砌" } },
    ...(meta ? { $meta: meta } : {}),
  };
}

function resetChat({ floor2Data } = {}) {
  chat.length = 0;
  chat.push(
    { message_id: 0, is_user: false, name: "旁白", message: "开场", variables: { grudge_data: baseState(META0) } },
    { message_id: 1, is_user: true, name: USER, message: "我走进城门", variables: {} },
    { message_id: 2, is_user: false, name: "旁白", message: "天色转阴,甲看向你。", variables: floor2Data ? { grudge_data: floor2Data } : {} },
  );
  requests.length = 0;
  replies.length = 0;
  incidents.length = 0;
}

const promptText = (req) => req.messages.map((m) => m.content).join("\n");
const floorData = (id) => chat[id].variables.grudge_data;

// ---------- 自动更新 ----------
test("自动更新:前一楼 $meta 不复制到本楼,模型写的 $meta 与未启用模块被剥,空模块根仍在", async () => {
  resetChat();
  replies.push(
    JSON.stringify({
      updates: {
        世界: { 天气: "阴" },
        $meta: { hack: 1 },
        势力簿: { 乙: { 规模: "大" } },
        地点簿: null,
        _用户: { 信息: "疲惫的旅人" },
      },
    }),
  );
  logs.length = 0;
  const ok = await SL.triggerStatusUpdate(2);
  assert.equal(ok, true);
  assert.ok(logs.some((l) => l.includes("Zod 校验通过")), "默认 Zod schema 应真实执行");
  const d = floorData(2);
  assert.equal(d.世界.天气, "阴");
  assert.equal(d._user.信息, "疲惫的旅人");
  assert.deepEqual(d.势力簿, {});
  assert.deepEqual(d.地点簿, { 城门: { 描述: "石砌" } });
  // 本楼 $meta 只能来自本次写入(P1 每次落盘写一份),不得含前一楼的标记或模型写的字段
  assert.ok(d.$meta && d.$meta.pipeline === "v6" && d.$meta.v === 1, "本楼应写入本次生成的 $meta");
  assert.ok(!JSON.stringify(d.$meta).includes("META_SENTINEL"), "前一楼的 $meta 不应复制到本楼");
  assert.ok(!("hack" in d.$meta), "模型写的 $meta 字段应被剥掉");
  // 发给副模型的提示词里没有 $meta
  assert.equal(requests.length, 1);
  const p = promptText(requests[0]);
  assert.ok(!p.includes("META_SENTINEL"), "副模型提示词泄漏了 $meta");
  // 模块只在 v7 下可用:v6 卡的副模型视图剔除全部模块根(D0 三 甲 3)
  assert.ok(!p.includes("势力簿") && !p.includes("石砌"), "v6 卡的副模型视图不含模块根");
  // 正文尾加了渲染标记
  assert.match(chat[2].message, /\{\{GRUDGE_STATUS::2\}\}$/);
});

test("自动更新:本楼已有 $meta 时保留本楼的,不被底座或模型输出替换", async () => {
  resetChat({ floor2Data: baseState(META2) });
  replies.push(JSON.stringify({ updates: { 世界: { 天气: "雪" }, $meta: { 写入楼: 99 } } }));
  const ok = await SL.triggerStatusUpdate(2);
  assert.equal(ok, true);
  assert.equal(floorData(2).世界.天气, "雪");
  // 本楼原有 $meta 字段全部保留(模型写的 写入楼:99 不得生效),本次落盘的字段合并进来
  const meta = floorData(2).$meta;
  for (const [k, v] of Object.entries(META2)) {
    assert.deepEqual(meta[k], v, `本楼原有 $meta 字段 ${k} 应保留`);
  }
  assert.equal(meta.pipeline, "v6", "本次落盘应合并写入 $meta");
  assert.deepEqual(floorData(2).势力簿, {});
});

test("自动更新:只有键序变化(Zod 挪动未知根)时判无变化,不重写楼层", async () => {
  // 本楼数据的键序:模块根在前、已知根在后
  const s = baseState(META2);
  const reordered = { 势力簿: s.势力簿, 地点簿: s.地点簿, $meta: s.$meta, 世界: s.世界, _user: s._user, 女性角色: s.女性角色, 男性角色: s.男性角色, 角色档案: s.角色档案 };
  resetChat({ floor2Data: reordered });
  const before = chat[2].message;
  replies.push(JSON.stringify({ updates: { 世界: { 天气: "晴" } } }));
  logs.length = 0;
  const ok = await SL.triggerStatusUpdate(2);
  assert.equal(ok, true);
  assert.ok(logs.some((l) => l.includes("Zod 校验通过")), "默认 Zod schema 应真实执行");
  assert.ok(logs.some((l) => l.includes("无实质变化")));
  assert.equal(chat[2].message, before, "无业务变化不应重写正文标记");
  assert.deepEqual(Object.keys(floorData(2)), Object.keys(reordered));
});

test("自动更新:GC 式的 null 删除模块根与 $meta 被剥,返回合法空更新", async () => {
  resetChat({ floor2Data: baseState(META2) });
  replies.push(JSON.stringify({ updates: { 势力簿: null, 地点簿: null, $meta: null } }));
  const ok = await SL.triggerStatusUpdate(2);
  assert.equal(ok, true);
  assert.deepEqual(floorData(2), baseState(META2));
  assert.equal(incidents.filter((i) => i.module === "status_guard").length, 0);
});

test("只写服饰tag 的空更新轮:保留空模块根,不带入前一楼 $meta", async () => {
  resetChat();
  chat[2].message = "甲换了衣服。<outfit_state>甲: red dress</outfit_state>";
  replies.push(JSON.stringify({ updates: {} }));
  const ok = await SL.triggerStatusUpdate(2);
  assert.equal(ok, true);
  const d = floorData(2);
  assert.ok(d, "服饰tag 轮应写入本楼");
  assert.deepEqual(d.势力簿, {});
  assert.ok(!d.$meta || !JSON.stringify(d.$meta).includes("META_SENTINEL"), "不应带入前一楼 $meta");
});

// ---------- GC ----------
test("GC:模块根与 $meta 不会被整根删除,结果框不含 $meta,应用后本楼 $meta 仍在", async () => {
  resetChat({ floor2Data: baseState(META2) });
  replies.push(JSON.stringify({ updates: { 势力簿: null, 地点簿: null, $meta: null, 时间: null, 世界: { 天气: "阴" } } }));
  const result = await SL.executeGCProcess();
  assert.equal(result.targetMsgId, 2);
  assert.ok(!result.yaml.includes("META_SENTINEL"), "GC 结果框泄漏了 $meta");
  const p = promptText(requests[0]);
  assert.ok(!p.includes("META_SENTINEL"), "GC 提示词泄漏了 $meta");
  const shown = U.yamlToObject(result.yaml);
  assert.deepEqual(shown.势力簿, {});
  assert.deepEqual(shown.地点簿, { 城门: { 描述: "石砌" } });
  assert.equal(shown.世界.天气, "阴");
  // 等同 status.js 里"写入"按钮
  await SL.saveStatusToMessage(result.targetMsgId, { grudge_data: shown }, "manual_ui");
  assert.deepEqual(floorData(2).$meta, META2);
  assert.deepEqual(floorData(2).势力簿, {});
});

// ---------- 整块写回 ----------
test("YAML 编辑器保存(实时编辑):按面板视图写回,本楼 $meta 保留", async () => {
  resetChat({ floor2Data: baseState(META2) });
  const panelView = U.toStatusView(floorData(2));
  assert.ok(!("$meta" in panelView));
  panelView.世界.天气 = "雾";
  await SL.saveRealtimeStatusVariables({ grudge_data: panelView });
  assert.equal(floorData(2).世界.天气, "雾");
  assert.deepEqual(floorData(2).$meta, META2);
});

test("YAML 编辑器保存:本楼没有数据时显示的是继承视图,保存后不带前一楼 $meta", async () => {
  resetChat();
  const inherited = U.toStatusView(SL.findBaseStatus(2).data);
  await SL.saveRealtimeStatusVariables({ grudge_data: inherited });
  assert.ok(!("$meta" in floorData(2)));
  assert.deepEqual(floorData(2).势力簿, {});
});

test("楼层快照管理器保存:数据里带着别楼的 $meta 也会被换成目标楼自己的", async () => {
  resetChat({ floor2Data: baseState(META2) });
  await SL.saveStatusToMessage(2, { grudge_data: baseState(META0) }, "manual_ui");
  assert.deepEqual(floorData(2).$meta, META2);
  await SL.saveStatusToMessage(0, { grudge_data: baseState(null) }, "manual_ui");
  assert.deepEqual(floorData(0).$meta, META0);
});

test("写回收口不动 grudge_data 以外的变量;拒写 user 楼照旧", async () => {
  resetChat({ floor2Data: baseState(META2) });
  chat[2].variables.别的插件 = { x: 1 };
  await SL.saveStatusToMessage(2, { grudge_data: { 世界: { 天气: "晴" } } }, "manual_ui");
  assert.deepEqual(chat[2].variables.别的插件, { x: 1 });
  assert.deepEqual(floorData(2), { 世界: { 天气: "晴" }, $meta: META2 });
  await SL.saveStatusToMessage(1, { grudge_data: { 世界: {} } }, "manual_ui");
  assert.ok(!("grudge_data" in chat[1].variables));
});

// ---------- 输出出口 ----------
test("{{GRUDGE_BASE_STATUS}}:整块与路径取值都不含 $meta,_user 正常", () => {
  resetChat({ floor2Data: baseState(META2) });
  chat.push({ message_id: 3, is_user: true, name: USER, message: "继续", variables: {} });
  const all = SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS}}", undefined);
  assert.ok(!all.includes("META_SENTINEL"));
  // v6 卡的主模型视图不输出模块根(D0 三 甲 14),其余逐字不变
  assert.ok(!all.includes("势力簿") && !all.includes("石砌") && all.includes("旅人"));
  assert.equal(SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS::$meta}}", "$meta"), "");
  assert.equal(SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS::$meta.写入楼}}", "$meta.写入楼"), "");
  assert.equal(SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS::_user.信息}}", "_user.信息"), "旅人");
  // processMacros 里的自定义宏同样走过滤
  assert.ok(!U.processMacros("{{GRUDGE_BASE_STATUS}}").includes("META_SENTINEL"));
});

test("processMacros:{{status}}、get/format grudge_data 去掉系统根,直取系统根返回 N/A", () => {
  resetChat({ floor2Data: baseState(META2) });
  for (const t of ["{{status}}", "{{grudge_data}}", "{{get_message_variable::grudge_data}}", "{{format_message_variable::grudge_data}}"]) {
    const out = U.processMacros(t);
    assert.ok(!out.includes("META_SENTINEL"), t);
    assert.ok(out.includes("旅人"), t);
  }
  assert.equal(U.processMacros("{{get_message_variable::grudge_data.$meta}}"), "N/A");
  assert.equal(U.processMacros("{{format_message_variable::grudge_data.$meta.标记}}"), "N/A");
  assert.equal(U.processMacros("{{get_message_variable::grudge_data._user.信息}}"), "旅人");
});

test("楼层美化 {{GRUDGE_STATUS::n}}:渲染上下文不含 $meta", () => {
  resetChat({ floor2Data: baseState(META2) });
  const m = macros.find((x) => x.regex.source.includes("GRUDGE_STATUS::"));
  assert.ok(m, "GRUDGE_STATUS 宏应已注册");
  const html = m.fn({}, "{{GRUDGE_STATUS::2}}", "2");
  assert.ok(html.includes("旅人"));
  assert.ok(!html.includes("META_SENTINEL"));
  // 只有 $meta 的楼按无数据处理
  chat[2].variables.grudge_data = { $meta: META2 };
  assert.match(m.fn({}, "{{GRUDGE_STATUS::2}}", "2"), /No Data/);
});

test("副模型提示词预览与思考引擎摘要都不含 $meta", async () => {
  resetChat({ floor2Data: baseState(META2) });
  const preview = await SL.previewStatusPayload();
  assert.ok(!preview.messages.map((x) => x.content).join("\n").includes("META_SENTINEL"));
  replies.push(JSON.stringify({ intent: "对话", keywords: ["城门"] }));
  const think = await TE.runThinkEngine("玩家:你好");
  assert.ok(think, "思考引擎应返回结果");
  const p = promptText(requests.at(-1));
  assert.ok(p.includes("【当前状态】"));
  assert.ok(!p.includes("META_SENTINEL"), "思考引擎摘要泄漏了 $meta");
});

test("历史楼层列表预览不列 $meta", () => {
  resetChat({ floor2Data: { $meta: META2, 世界: { a: 1 } } });
  const floors = SL.scanChatForStatus();
  const f2 = floors.find((f) => f.id === 2);
  assert.ok(f2 && !f2.preview.includes("$meta"));
});

// ---------- P1:副 API 错误分类与重发 ----------
const OK_UPDATE = JSON.stringify({ updates: { 世界: { 天气: "阴" } } });
const byModule = (m) => incidents.filter((i) => i.module === m);

test("P1 副 API 5xx:等 1 秒原样重发一次,成功照常写入;失败留证,$meta 记下调用次数", async () => {
  resetChat();
  replies.push({ http: { status: 503, body: "busy" } }, OK_UPDATE);
  assert.equal(await hold(SL.triggerStatusUpdate(2)), true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0], "API 层重发必须是同一个请求");
  const ex = byModule("status_exception");
  assert.equal(ex.length, 1);
  assert.equal(ex[0].extra.http_status, 503);
  assert.equal(ex[0].extra.kind, "server");
  assert.equal(ex[0].extra.will_retry, true);
  assert.equal(ex[0].extra.wait_ms, 1000);
  assert.equal(ex[0].extra.pipeline, "v6");
  const d = floorData(2);
  assert.equal(d.世界.天气, "阴");
  assert.equal(d.$meta.attempts, 2);
  assert.equal(d.$meta.format_attempt, 1);
  assert.equal(d.$meta.model, "m");
  assert.match(d.$meta.body_hash, /^[0-9a-f]{14}$/);
});

test("P1 副 API 401:不重发、不写入,事故带状态码与类别,提示指向 API Key", async () => {
  resetChat();
  toasts.length = 0;
  replies.push({ http: { status: 401, body: '{"error":{"message":"Authentication Fails"}}' } });
  assert.equal(await SL.triggerStatusUpdate(2), false);
  assert.equal(requests.length, 1);
  assert.ok(!chat[2].variables.grudge_data, "失败不得写入");
  const ex = byModule("status_exception");
  assert.equal(ex.length, 1);
  assert.equal(ex[0].extra.kind, "auth");
  assert.equal(ex[0].extra.http_status, 401);
  assert.equal(ex[0].extra.will_retry, false);
  assert.equal(byModule("status_guard").length, 0);
  assert.ok(
    toasts.some(([lvl, msg]) => lvl === "error" && msg.includes("鉴权失败") && msg.includes("API Key")),
    JSON.stringify(toasts),
  );
});

test("P1 副 API 429:按 Retry-After 退避后重发;两次都限流时只重发一次", async () => {
  resetChat();
  replies.push({ http: { status: 429, retryAfter: "1" } }, OK_UPDATE);
  const t0 = Date.now();
  assert.equal(await hold(SL.triggerStatusUpdate(2)), true);
  assert.ok(Date.now() - t0 >= 900, "应按 Retry-After 等待");
  const ex = byModule("status_exception");
  assert.equal(ex[0].extra.kind, "rate_limit");
  assert.equal(ex[0].extra.wait_ms, 1000);

  resetChat();
  replies.push({ http: { status: 429, retryAfter: "0" } }, { http: { status: 429, retryAfter: "0" } });
  assert.equal(await hold(SL.triggerStatusUpdate(2)), false);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    byModule("status_exception").map((i) => i.extra.will_retry),
    [true, false],
  );
  assert.ok(!chat[2].variables.grudge_data);
});

test("P1 API 重发与格式重试叠加最多 3 次调用:格式重试那次的 API 失败不再重发", async () => {
  resetChat();
  replies.push(
    { http: { status: 500, proxyError: "ECONNRESET" } },
    "我没法输出 JSON",
    { http: { status: 503 } },
  );
  assert.equal(await hold(SL.triggerStatusUpdate(2)), false);
  assert.equal(requests.length, 3);
  const ex = byModule("status_exception");
  assert.deepEqual(
    ex.map((i) => [i.extra.kind, i.extra.will_retry, i.extra.attempt]),
    [
      ["network", true, 1],
      ["server", false, 2],
    ],
  );
  assert.equal(ex[0].extra.proxy_error, "ECONNRESET");
  assert.equal(byModule("status_guard").length, 1);
  assert.ok(!chat[2].variables.grudge_data);
});

test("P1 关思考:直连 DeepSeek 时状态请求带 thinking disabled,失败事故记下实际发出的参数;思考引擎不受影响", async () => {
  resetChat();
  const api = extensionSettings.grudge_memory_system.api.status;
  const oldUrl = api.url;
  api.url = "https://api.deepseek.com";
  try {
    replies.push({ http: { status: 503 } }, OK_UPDATE);
    assert.equal(await hold(SL.triggerStatusUpdate(2)), true);
    assert.deepEqual(requests[0].thinking, { type: "disabled" });
    assert.ok(!("reasoning_effort" in requests[0]));
    const ex = byModule("status_exception")[0];
    assert.equal(ex.extra.thinking, "off");
    assert.deepEqual(ex.extra.sent_thinking, { thinking: { type: "disabled" }, reasoning_effort: null });

    resetChat();
    extensionSettings.grudge_memory_system.status.api_thinking = "high";
    replies.push(OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(2), true);
    assert.deepEqual(requests[0].thinking, { type: "enabled" });
    assert.equal(requests[0].reasoning_effort, "high");

    resetChat();
    extensionSettings.grudge_memory_system.status.api_thinking = "default";
    replies.push(OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(2), true);
    assert.ok(!("thinking" in requests[0]) && !("reasoning_effort" in requests[0]));

    // 同走 status 通道的思考引擎不发思考参数
    replies.push(JSON.stringify({ intent: "对话", keywords: ["城门"] }));
    assert.ok(await TE.runThinkEngine("玩家:你好"));
    assert.ok(!("thinking" in requests.at(-1)));
  } finally {
    api.url = oldUrl;
    delete extensionSettings.grudge_memory_system.status.api_thinking;
  }
});

// ---------- P1:截断、Zod 回退 ----------
test("P1 结束原因为 length:照常落盘但记 status_truncated;$meta 记下结束原因、模型与缓存命中", async () => {
  resetChat();
  replies.push({
    content: OK_UPDATE,
    finish_reason: "length",
    model: "deepseek-flash",
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 300,
      prompt_cache_hit_tokens: 1024,
      prompt_cache_miss_tokens: 176,
    },
  });
  assert.equal(await SL.triggerStatusUpdate(2), true);
  const tr = byModule("status_truncated");
  assert.equal(tr.length, 1);
  assert.equal(tr[0].extra.finish_reason, "length");
  assert.equal(tr[0].extra.usage.completion_tokens, 300);
  const meta = floorData(2).$meta;
  assert.equal(meta.finish_reason, "length");
  assert.equal(meta.model, "deepseek-flash");
  assert.equal(meta.cache_hit, 1024);
  assert.equal(meta.usage.prompt_tokens, 1200);
});

test("P1 思考吃光额度(正文为空且截断):第 2 次带截断纠错说明,排在 messages 之后、握手尾之前", async () => {
  resetChat();
  replies.push(
    {
      content: "",
      finish_reason: "length",
      usage: { completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 4096 } },
    },
    OK_UPDATE,
  );
  assert.equal(await SL.triggerStatusUpdate(2), true);
  assert.equal(requests.length, 2);
  const [a, b] = requests.map((r) => r.messages);
  const n = a.length;
  assert.equal(b.length, n + 1);
  assert.deepEqual(b.slice(0, n - 3), a.slice(0, n - 3), "两次请求的公共前缀应覆盖整段 messages");
  assert.deepEqual(b.slice(-3), a.slice(-3), "握手尾不变");
  assert.equal(b[n - 3].role, "user");
  assert.match(b[n - 3].content, /截断/);
  const guard = byModule("status_guard");
  assert.equal(guard.length, 1);
  assert.equal(guard[0].extra.reasoning_tokens, 4096);
  assert.equal(byModule("status_truncated").length, 1);
  assert.equal(floorData(2).$meta.format_attempt, 2);
  assert.equal(floorData(2).世界.天气, "阴");
});

test("P1 Zod 逐路径回退:只把出错字段回退为底座值,其余照写,不重试;事故写明回退了哪些", async () => {
  resetChat();
  replies.push(
    JSON.stringify({
      updates: {
        世界: { 天气: "阴", 氛围标签: "不存在的标签" },
        _user: { 持有金钱: true, 信息: "疲惫的旅人" },
      },
    }),
  );
  assert.equal(await SL.triggerStatusUpdate(2), true);
  assert.equal(requests.length, 1, "回退救得回来就不重试");
  const d = floorData(2);
  assert.equal(d.世界.天气, "阴");
  assert.ok(!("氛围标签" in d.世界));
  assert.equal(d._user.持有金钱, 10);
  assert.equal(d._user.信息, "疲惫的旅人");
  const zi = byModule("status_zod");
  assert.equal(zi.length, 1);
  assert.deepEqual(zi[0].extra.restored, ["_user.持有金钱"]);
  assert.deepEqual(zi[0].extra.removed, ["世界.氛围标签"]);
  assert.equal(zi[0].extra.rolled_back, 2);
});

test("P1 Zod 回退也救不回来(根对象出错):带出错路径重试一次,仍失败则不写入", async () => {
  resetChat();
  const ext = ctx.characters[0].data.extensions;
  ext.grudge_zod_config = {
    mode: "script",
    script_content: 'return z.object({}).passthrough().refine(() => false, { message: "根校验失败" });',
  };
  try {
    replies.push(OK_UPDATE, OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(2), false);
  } finally {
    delete ext.grudge_zod_config;
  }
  assert.equal(requests.length, 2);
  const n = requests[0].messages.length;
  assert.match(requests[1].messages[n - 3].content, /字段规范/);
  assert.deepEqual(
    byModule("status_zod").map((i) => i.extra.will_retry),
    [true, false],
  );
  assert.ok(!chat[2].variables.grudge_data);
});

// ---------- P1:写入身份 ----------
test("P1 写入身份:请求期间目标楼正文被改,结果丢弃;本楼仍是最新 AI 楼时按新正文补跑一次", async () => {
  resetChat();
  chat[2].mes = chat[2].message;
  replies.push(
    { content: OK_UPDATE, before: () => (chat[2].mes = chat[2].message = "被用户改过的正文") },
    JSON.stringify({ updates: { 世界: { 天气: "雪" } } }),
  );
  assert.equal(await SL.triggerStatusUpdate(2), false, "过期那次不得写入");
  await hold(waitFor(() => floorData(2)?.世界?.天气 === "雪"));
  assert.equal(requests.length, 2);
  const st = byModule("status_stale");
  assert.equal(st.length, 1);
  assert.equal(st[0].extra.stale_reason, "body_changed");
  assert.equal(st[0].extra.requeue, true);
});

test("P1 写入身份:补跑那次正文又变了就不再补跑,两次都不写入", async () => {
  resetChat();
  chat[2].mes = chat[2].message;
  replies.push(
    { content: OK_UPDATE, before: () => (chat[2].mes = chat[2].message = "改了一次") },
    { content: OK_UPDATE, before: () => (chat[2].mes = chat[2].message = "又改了一次") },
  );
  assert.equal(await SL.triggerStatusUpdate(2), false);
  await hold(waitFor(() => requests.length === 2));
  await sleep(50);
  assert.equal(requests.length, 2, "补跑最多一次");
  assert.ok(!chat[2].variables.grudge_data, "两次都过期,不得写入");
  // 同类过期在合并窗口内只报一条(上一条用例已报过同类时这里一条也不新增)
  assert.ok(byModule("status_stale").length <= 1);
});

test("P1 写入身份:补读只剥标签或插入补读结果(提示词本来就看不见)不算正文变化,照常写入", async () => {
  resetChat();
  chat[2].message = chat[2].mes = "天色转阴,甲看向你。<recall>初遇</recall>";
  replies.push({
    content: OK_UPDATE,
    before: () => (chat[2].mes = chat[2].message = "天色转阴,甲看向你。"),
  });
  assert.equal(await SL.triggerStatusUpdate(2), true);
  assert.equal(floorData(2).世界.天气, "阴");
  resetChat();
  chat[2].mes = chat[2].message;
  replies.push({
    content: OK_UPDATE,
    before: () =>
      (chat[2].mes = chat[2].message += "\n\n<recall_result>\n[系统补读 · 初遇]\n旧事\n</recall_result>"),
  });
  assert.equal(await SL.triggerStatusUpdate(2), true);
  assert.equal(floorData(2).世界.天气, "阴");
  assert.equal(requests.length, 1);
  assert.equal(byModule("status_stale").length, 0);
});

test("reportIncidentMerged:窗口内同类只发一条,被压下的条数随下一条发出", async () => {
  incidents.length = 0;
  const key = `merge-${Date.now()}`;
  assert.equal(U.reportIncidentMerged("t_merge", key, 30, "r1", ""), true);
  assert.equal(U.reportIncidentMerged("t_merge", key, 30, "r2", ""), false);
  assert.equal(U.reportIncidentMerged("t_merge", key, 30, "r3", ""), false);
  await sleep(40);
  assert.equal(U.reportIncidentMerged("t_merge", key, 30, "r4", "", { a: 1 }), true);
  const got = incidents.filter((i) => i.module === "t_merge");
  assert.deepEqual(got.map((i) => i.reason), ["r1", "r4"]);
  assert.equal(got[1].extra.merged_count, 2);
  assert.equal(got[1].extra.a, 1);
});

test("P1 写入身份:请求期间切换了聊天,结果丢弃", async () => {
  resetChat();
  replies.push({ content: OK_UPDATE, before: () => (ctx.chatId = "另一个聊天") });
  try {
    assert.equal(await SL.triggerStatusUpdate(2), false);
  } finally {
    ctx.chatId = undefined;
  }
  assert.equal(byModule("status_stale")[0].extra.stale_reason, "chat_changed");
  assert.ok(!chat[2].variables.grudge_data);
});

// 定向写回会保存聊天:计数用
function countSaves() {
  const box = { n: 0 };
  ctx.saveChat = async () => {
    box.n++;
  };
  return box;
}

test("P1 写入身份:请求期间划到新 swipe,结果定向写回原 swipe,当前 swipe 与正文不动", async () => {
  resetChat();
  const m = chat[2];
  Object.assign(m, {
    mes: m.message,
    swipes: [m.message],
    swipe_id: 0,
    send_date: "d0",
    swipe_info: [{ send_date: "d0" }],
    variables: [{}],
  });
  replies.push({
    content: OK_UPDATE,
    before: () => {
      m.swipes.push("另一个回复");
      m.swipe_info.push({ send_date: "d1" });
      m.variables.push({});
      m.swipe_id = 1;
      m.mes = m.message = "另一个回复";
      m.send_date = "d1";
    },
  });
  const saves = countSaves();
  try {
    assert.equal(await SL.triggerStatusUpdate(2), true);
  } finally {
    delete ctx.saveChat;
  }
  const d = m.variables[0].grudge_data;
  assert.equal(d.世界.天气, "阴");
  assert.equal(d.$meta.pipeline, "v6");
  assert.ok(!JSON.stringify(d.$meta).includes("META_SENTINEL"), "不得带入前一楼 $meta");
  assert.ok(!m.variables[1].grudge_data, "当前 swipe 不得被写");
  assert.equal(m.message, "另一个回复", "当前 swipe 的正文不动");
  assert.match(m.swipes[0], /\n\n\{\{GRUDGE_STATUS::2\}\}$/, "原 swipe 正文末尾补上渲染标记");
  assert.equal(m.swipes[1], "另一个回复");
  assert.equal(saves.n, 1, "定向写回后保存聊天");
  assert.equal(byModule("status_stale").length, 0);
});

test("P1 写入身份:右划生成窗口内(新 swipe 还没开格)落地,定向写回原 swipe,不替 ST 开格、不保存聊天", async () => {
  resetChat();
  const m = chat[2];
  Object.assign(m, {
    mes: m.message,
    swipes: [m.message],
    swipe_id: 0,
    send_date: "d0",
    swipe_info: [{ send_date: "d0" }],
    variables: [{}],
  });
  // ST swipe() 的越界分支:先把 swipe_id 指到 swipes.length,mes 与 send_date 等回复落地才换
  replies.push({ content: OK_UPDATE, before: () => (m.swipe_id = 1) });
  const saves = countSaves();
  try {
    assert.equal(await SL.triggerStatusUpdate(2), true);
  } finally {
    delete ctx.saveChat;
  }
  assert.equal(m.swipes.length, 1, "不得替 ST 补出新 swipe 的格子");
  assert.equal(m.variables[0].grudge_data.世界.天气, "阴");
  assert.ok(!m.variables[1]?.grudge_data, "新 swipe 那一份不得写");
  assert.match(m.swipes[0], /\{\{GRUDGE_STATUS::2\}\}$/);
  assert.equal(saves.n, 0, "生成进行中不保存聊天");
});

test("本楼只剩系统根时按没有数据处理:重同步以前一楼为底座,角色与档案不丢", async () => {
  resetChat({ floor2Data: { $meta: META2 } });
  replies.push(OK_UPDATE);
  assert.equal(await SL.triggerStatusUpdate(2), true);
  const d = floorData(2);
  assert.equal(d.世界.天气, "阴");
  assert.ok(d.女性角色?.甲, "角色应从前一楼底座继承");
  assert.ok(d.角色档案?.甲, "档案应从前一楼底座继承");
  assert.equal(d.$meta.pipeline, "v6");
  assert.ok(!JSON.stringify(d.$meta).includes("META_SENTINEL_0"), "不得带入前一楼 $meta");
});

// ---------- P1:串行锁 ----------
test("P1 串行锁:预览直接拒绝;指令排队并保留指令文本、先于普通补跑;普通请求只补跑最新一个", async () => {
  resetChat({ floor2Data: baseState(META2) });
  replies.push(
    OK_UPDATE,
    JSON.stringify({ updates: { 世界: { 天气: "雪" } } }),
    JSON.stringify({ updates: { 世界: { 天气: "雾" } } }),
  );
  const first = SL.triggerStatusUpdate(2);
  assert.equal(await SL.triggerStatusUpdate(2, { preview: true }), false);
  const directive = SL.triggerStatusUpdate(2, { directive: "把天气改成雪" });
  assert.equal(await SL.triggerStatusUpdate(2), false);
  assert.equal(await SL.triggerStatusUpdate(2), false);
  assert.equal(await first, true);
  assert.equal(await hold(directive), true);
  await hold(waitFor(() => requests.length === 3 && floorData(2).世界.天气 === "雾"));
  const texts = requests.map(promptText);
  assert.ok(!texts[0].includes("【操作者指令】"));
  assert.ok(texts[1].includes("【操作者指令】") && texts[1].includes("把天气改成雪"));
  assert.ok(!texts[2].includes("【操作者指令】"));
  await sleep(50);
  assert.equal(requests.length, 3, "两个普通请求只补跑最新一个");
});

test("P1 总开关在请求进行中被关掉:本轮不写入,排队的指令作废返回 false,不再调用副 API", async () => {
  resetChat({ floor2Data: baseState(META2) });
  const before = structuredClone(floorData(2));
  // 请求已发出、回复到达之前关掉总开关
  replies.push({
    content: OK_UPDATE,
    before: () => (extensionSettings.grudge_memory_system.master_enabled = false),
  });
  const first = SL.triggerStatusUpdate(2);
  const directive = SL.triggerStatusUpdate(2, { directive: "把天气改成雪" });
  SL.triggerStatusUpdate(2);
  try {
    assert.equal(await first, false);
    assert.equal(await hold(directive), false);
    await sleep(30);
    assert.equal(requests.length, 1);
    assert.deepEqual(floorData(2), before, "总开关关掉后不得写入");
  } finally {
    delete extensionSettings.grudge_memory_system.master_enabled;
  }
});

test("P1 总开关在发请求之前已关掉:一次都不发", async () => {
  resetChat();
  replies.push(OK_UPDATE);
  const first = SL.triggerStatusUpdate(2);
  extensionSettings.grudge_memory_system.master_enabled = false;
  try {
    assert.equal(await first, false);
  } finally {
    delete extensionSettings.grudge_memory_system.master_enabled;
  }
  assert.equal(requests.length, 0);
});

test("P1 总开关在重发等待期间被关掉:不再重发", async () => {
  resetChat();
  replies.push({
    http: { status: 503 },
    before: () => (extensionSettings.grudge_memory_system.master_enabled = false),
  });
  try {
    assert.equal(await hold(SL.triggerStatusUpdate(2)), false);
  } finally {
    delete extensionSettings.grudge_memory_system.master_enabled;
  }
  assert.equal(requests.length, 1);
  assert.ok(!chat[2].variables.grudge_data);
});

test("总开关关闭时世界书同步不碰任何世界书接口", async () => {
  resetChat();
  const touched = [];
  const realTH = globalThis.TavernHelper;
  globalThis.TavernHelper = new Proxy(realTH, {
    get: (t, k) => {
      touched.push(String(k));
      return t[k];
    },
  });
  ctx.chatId = "有世界书的聊天";
  extensionSettings.grudge_memory_system.master_enabled = false;
  try {
    await SL.syncStatusToWorldBook(null, true);
    assert.deepEqual(touched, []);
  } finally {
    delete extensionSettings.grudge_memory_system.master_enabled;
    ctx.chatId = undefined;
    globalThis.TavernHelper = realTH;
  }
});

// ---------- P1:GC 与写回收口的失败上报 ----------
test("P1 GC:请求失败与守门拦截都记 status_gc 并原样抛给界面", async () => {
  resetChat({ floor2Data: baseState(META2) });
  replies.push({ http: { status: 500, body: "boom" } });
  await assert.rejects(SL.executeGCProcess());
  let gc = byModule("status_gc");
  assert.equal(gc.length, 1);
  assert.equal(gc[0].extra.stage, "request");
  assert.equal(gc[0].channel, "llm");
  incidents.length = 0;
  replies.push("我拒绝清洗");
  await assert.rejects(SL.executeGCProcess(), /守门/);
  gc = byModule("status_gc");
  assert.equal(gc.length, 1);
  assert.equal(gc[0].extra.stage, "guard");
  assert.ok(gc[0].raw.includes("我拒绝清洗"));
});

test("P1 写回收口:没写成返回 false,给了 incidentModule 才按它上报;写成返回 true", async () => {
  resetChat({ floor2Data: baseState(META2) });
  assert.equal(await SL.saveStatusToMessage(1, { grudge_data: { 世界: {} } }, "manual_ui"), false);
  assert.equal(incidents.length, 0);
  const opts = { incidentModule: "status_gc", incidentChannel: "llm" };
  assert.equal(await SL.saveStatusToMessage(1, { grudge_data: { 世界: {} } }, "manual_ui", opts), false);
  const gc = byModule("status_gc");
  assert.equal(gc.length, 1);
  assert.equal(gc[0].msg_id, 1);
  assert.equal(gc[0].channel, "llm");
  assert.equal(await SL.saveStatusToMessage(null, { grudge_data: {} }, "manual_ui", opts), false);
  assert.equal(byModule("status_gc").length, 2);
  assert.equal(await SL.saveStatusToMessage(2, { grudge_data: { 世界: { 天气: "晴" } } }, "manual_ui", opts), true);
  assert.equal(byModule("status_gc").length, 2);
});

// ---------- P1:删 swipe 对齐 ----------
test("P1 删 swipe 对齐:新旧两种载荷都认,删掉对应那一份并留审计;重复事件只处理一次", () => {
  resetChat();
  const m = chat[2];
  m.swipes = ["a", "c"];
  m.swipe_id = 0;
  m.variables = [{ grudge_data: { v: "A" } }, { grudge_data: { v: "B" } }, { grudge_data: { v: "C" } }];
  assert.equal(SL.alignSwipeVariablesOnDelete({ messageId: 2, swipeId: 1, newSwipeId: 0 }).action, "spliced");
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["A", "C"]);
  const al = byModule("status_swipe_align");
  assert.equal(al.length, 1);
  assert.deepEqual(
    [al[0].extra.vars_len_before, al[0].extra.vars_len_after, al[0].extra.had_grudge_data, al[0].extra.new_swipe_id],
    [3, 2, true, 0],
  );
  assert.equal(al[0].extra.pipeline, "v6", "v6 卡记 v6");
  assert.equal(SL.alignSwipeVariablesOnDelete({ messageId: 2, swipeId: 1, newSwipeId: 0 }).action, "skip");
  assert.equal(byModule("status_swipe_align").length, 1);
  // 旧载荷 (messageId, swipeId)
  m.swipes = ["c"];
  assert.equal(SL.alignSwipeVariablesOnDelete(2, 0).action, "spliced");
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["C"]);
  // 普通对象形态只留审计,不动数据
  m.variables = { grudge_data: { v: "X" } };
  assert.equal(SL.alignSwipeVariablesOnDelete({ messageId: 2, swipeId: 0 }).action, "object_form");
  assert.deepEqual(m.variables, { grudge_data: { v: "X" } });
  assert.equal(SL.alignSwipeVariablesOnDelete({}), null);
  assert.equal(SL.alignSwipeVariablesOnDelete(undefined), null);
  // 别的处理器已先删过:不再删,留一条审计
  incidents.length = 0;
  m.swipes = ["a", "c"];
  m.variables = [
    { grudge_data: { v: "A", $meta: { body_hash: U.hashText("a") } } },
    { grudge_data: { v: "C", $meta: { body_hash: U.hashText("c") } } },
  ];
  const r = SL.alignSwipeVariablesOnDelete({ messageId: 2, swipeId: 1, newSwipeId: 0 });
  assert.equal(r.why, "aligned_by_other");
  assert.deepEqual(m.variables.map((v) => v.grudge_data.v), ["A", "C"]);
  assert.match(byModule("status_swipe_align")[0].reason, /别的处理器/);
  // v7 卡:审计按本卡实际管线记 v7(两条管线共用这个处理器)
  const ext = ctx.characters[0].data.extensions;
  ext.grudge_status_pipeline = "v7";
  try {
    incidents.length = 0;
    m.swipes = ["a"];
    m.variables = [{ grudge_data: { v: "A" } }, { grudge_data: { v: "B" } }];
    assert.equal(SL.alignSwipeVariablesOnDelete({ messageId: 2, swipeId: 1, newSwipeId: 0 }).action, "spliced");
    assert.equal(byModule("status_swipe_align")[0].extra.pipeline, "v7");
  } finally {
    delete ext.grudge_status_pipeline;
  }
});

// ---------- v6 兼容回归(D0 三 乙 15:时效渲染、reattachRoots、队列 chatId、倒计时跨聊天取消、
// 只剩 $meta 的前一楼不当底座、hasBusiness 判空)。本文件的假卡没有管线键,一律是 v6 卡 ----------
const R = await import("../scripts/status_roots.js");
const CD = await import("../scripts/status_countdown.js");

const STAMP_T = "2025/12/30 20:00";
// v7 写过的楼:时效戳已迁进 $meta.ts;甲 离场(角色受时效字段才渲染),世界.天气 已 4 轮未变(满 3 轮才渲染)
function stampedState() {
  const s = baseState(null);
  s.女性角色.甲.在场追踪 = { 状态: "离场" };
  s.$meta = {
    v: 2,
    pipeline: "v7",
    floor_uid: "f0000000000c0",
    rev: 1,
    round: 5,
    ts: {
      "女性角色.甲.位置与活动": { t: STAMP_T, r: 2 },
      "世界.天气": { t: STAMP_T, r: 1 },
    },
  };
  return s;
}

// 暂时把窗口事件收进数组(本文件的全局 dispatchEvent 是空实现)
function captureWindowEvents() {
  const seen = [];
  const orig = globalThis.dispatchEvent;
  globalThis.dispatchEvent = (e) => {
    seen.push({ type: e?.type, detail: e?.detail });
    return true;
  };
  return {
    of: (type) => seen.filter((x) => x.type === type).map((x) => x.detail),
    restore: () => (globalThis.dispatchEvent = orig),
  };
}

// 在串行锁上挂一个一直占着的预览,返回放锁函数与它的 Promise
function holdLock() {
  let release;
  const gate = new Promise((r) => (release = r));
  const held = SL.runLockedPreview(() => gate);
  return { release: () => release("done"), held };
}

test("v6 兼容 时效渲染:{{status}}、GC 底座、主模型宏按原格式补回尾戳,不出模块根", async () => {
  resetChat();
  chat[0].variables.grudge_data = stampedState();
  const pv = await SL.previewStatusPayload();
  const text = pv.messages.map((m) => m.content).join("\n");
  assert.ok(text.includes(`城门口[${STAMP_T}]`), "离场角色的受时效字段带尾戳");
  assert.ok(text.includes(`晴[${STAMP_T}]`), "世界字段满 3 轮带尾戳");
  assert.ok(!text.includes("石砌") && !text.includes("f0000000000c0"), "不含模块根与系统根");
  const gc = await SL.buildGCPayload();
  const gtext = gc.messages.map((m) => m.content).join("\n");
  assert.equal(gc.baseStatus.id, 0);
  assert.ok(gtext.includes(`城门口[${STAMP_T}]`) && !gtext.includes("石砌"));
  chat.push({ message_id: 3, is_user: true, name: USER, message: "继续", variables: {} });
  const main = SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS}}", undefined, "main");
  assert.ok(main.includes(`城门口[${STAMP_T}]`), main);
  assert.ok(!main.includes("石砌"));
  assert.equal(
    SL.resolveBaseStatusMacro("{{GRUDGE_BASE_STATUS::女性角色.甲.位置与活动}}", "女性角色.甲.位置与活动", "main"),
    `城门口[${STAMP_T}]`,
  );
});

test("v6 兼容 时效渲染:v6 写出时把时效表写回字段本身,存储形状与改造前一致", async () => {
  resetChat();
  chat[0].variables.grudge_data = stampedState();
  replies.push(JSON.stringify({ updates: { _user: { 持有金钱: 12 } } }));
  assert.equal(await SL.triggerStatusUpdate(2), true);
  const d = floorData(2);
  assert.equal(d.女性角色.甲.位置与活动, `城门口[${STAMP_T}]`);
  assert.equal(d.世界.天气, `晴[${STAMP_T}]`);
  assert.equal(d._user.持有金钱, 12);
  assert.equal(d.$meta.pipeline, "v6");
  assert.equal(d.$meta.ts, undefined, "前一楼的时效表不复制到本楼");
  assert.deepEqual(d.地点簿, { 城门: { 描述: "石砌" } }, "模块数据原样留在快照里");
  // 模型改写了的字段不再带旧戳
  resetChat();
  chat[0].variables.grudge_data = stampedState();
  replies.push(OK_UPDATE);
  assert.equal(await SL.triggerStatusUpdate(2), true);
  assert.equal(floorData(2).世界.天气, "阴");
});

test("v6 兼容 reattachRoots:模块根从本楼挂回,本楼没有取底座,两边都没有时保留传入的;不传时行为不变", async () => {
  resetChat({ floor2Data: { ...baseState(META2), 地点簿: { LIVE_ROW: { 描述: "LIVE" } } } });
  chat[0].variables.grudge_data.近期目标 = { GOAL_ROW: { 目标: "GOAL_TEXT" } };
  delete chat[2].variables.grudge_data.势力簿;
  delete chat[0].variables.grudge_data.势力簿;
  const incoming = { 世界: { 天气: "阴" }, 地点簿: { GC_ROW: { 描述: "GC" } }, 势力簿: { KEEP_ROW: {} } };
  const ok = await SL.saveStatusToMessage(2, { grudge_data: structuredClone(incoming) }, "manual_ui", {
    reattachRoots: R.MODULE_ROOTS,
  });
  assert.equal(ok, true);
  const d = floorData(2);
  assert.equal(d.世界.天气, "阴");
  assert.deepEqual(d.地点簿, { LIVE_ROW: { 描述: "LIVE" } }, "本楼的模块根挂回");
  assert.deepEqual(d.近期目标, { GOAL_ROW: { 目标: "GOAL_TEXT" } }, "本楼没有时取底座的");
  assert.deepEqual(d.势力簿, { KEEP_ROW: {} }, "两边都没有时保留传入的");
  assert.deepEqual(d.$meta, META2);
  resetChat({ floor2Data: { ...baseState(META2), 地点簿: { LIVE_ROW: { 描述: "LIVE" } } } });
  await SL.saveStatusToMessage(2, { grudge_data: structuredClone(incoming) }, "manual_ui");
  assert.deepEqual(floorData(2).地点簿, { GC_ROW: { 描述: "GC" } }, "不传 reattachRoots 时原样写入");
});

test("v6 兼容 队列:排队条目带 chatId 与消息对象;切到别的聊天后执行前丢弃,指令返回 false,不发请求", async () => {
  resetChat({ floor2Data: baseState(META2) });
  const ev = captureWindowEvents();
  ctx.chatId = "CHAT_Q1";
  const lock = holdLock();
  try {
    assert.equal(await SL.triggerStatusUpdate(2), false);
    const directive = SL.triggerStatusUpdate(2, { directive: "DIRECTIVE_Q" });
    const busy = SL.getStatusBusyInfo();
    assert.equal(busy.queued.length, 2);
    for (const q of busy.queued) {
      assert.equal(q.chatId, "CHAT_Q1");
      assert.equal(q.msgRef, chat[2]);
      assert.equal(q.msgId, 2);
    }
    assert.deepEqual(
      ev.of("grudge:status_sync_queued").map((d) => [d.chatId, d.kind]),
      [
        ["CHAT_Q1", "auto"],
        ["CHAT_Q1", "directive"],
      ],
    );
    ctx.chatId = "CHAT_Q2";
    lock.release();
    assert.equal(await lock.held, "done");
    assert.equal(await hold(directive), false);
    await sleep(30);
    assert.equal(requests.length, 0, "属于原聊天的条目不执行");
    assert.equal(SL.getStatusBusyInfo().queued.length, 0);
  } finally {
    ctx.chatId = undefined;
    ev.restore();
  }
});

test("v6 兼容 队列:切聊天时 onStatusChatChanged 立即丢弃别的聊天的条目;删中间楼后按消息对象重新定位", async () => {
  resetChat({ floor2Data: baseState(META2) });
  ctx.chatId = "CHAT_Q3";
  let lock = holdLock();
  try {
    const directive = SL.triggerStatusUpdate(2, { directive: "DIRECTIVE_R" });
    SL.triggerStatusUpdate(2);
    ctx.chatId = "CHAT_Q4";
    assert.equal(SL.onStatusChatChanged(), 2);
    assert.equal(await directive, false);
    assert.equal(SL.getStatusBusyInfo().queued.length, 0);
    lock.release();
    await lock.held;
  } finally {
    ctx.chatId = undefined;
  }
  // 排队期间删掉中间的用户楼:条目按消息对象找到原楼(下标从 2 变成 1),照常执行(v6 不改目标楼)
  resetChat({ floor2Data: baseState(META2) });
  const target = chat[2];
  lock = holdLock();
  SL.triggerStatusUpdate(2);
  chat.splice(1, 1);
  target.message_id = 1;
  replies.push(OK_UPDATE);
  lock.release();
  await lock.held;
  await hold(waitFor(() => target.variables.grudge_data?.世界?.天气 === "阴"));
  assert.equal(requests.length, 1);
  assert.equal(chat[0].variables.grudge_data.世界.天气, "晴", "没写到别的楼上");
});

test("v6 兼容 倒计时:切到别的聊天后到点静默取消,不发请求;onStatusChatChanged 也会取消", async () => {
  const um = extensionSettings.grudge_memory_system.status.update_management;
  extensionSettings.grudge_memory_system.status.update_management = { panel_enabled: true };
  // 本文件的假 getChatMessages 不认负数下标;handleStatusUpdate 取末楼用的是 -1(与酒馆助手同义)
  const origGet = TavernHelper.getChatMessages;
  TavernHelper.getChatMessages = (range) => origGet(range === -1 ? chat.length - 1 : range);
  try {
    resetChat({ floor2Data: baseState(META2) });
    ctx.chatId = "CHAT_C1";
    await SL.handleStatusUpdate();
    let st = CD.getCountdownState();
    assert.equal(st.active, true);
    assert.equal(st.msgId, 2);
    assert.equal(st.chatId, "CHAT_C1");
    assert.equal(st.msgRef, chat[2]);
    ctx.chatId = "CHAT_C2";
    CD.fireCountdown();
    await sleep(30);
    assert.equal(CD.getCountdownState().active, false);
    assert.equal(requests.length, 0, "别的聊天的倒计时不触发抽取");
    ctx.chatId = "CHAT_C1";
    await SL.handleStatusUpdate();
    assert.equal(CD.getCountdownState().active, true);
    ctx.chatId = "CHAT_C3";
    SL.onStatusChatChanged();
    st = CD.getCountdownState();
    assert.equal(st.active, false);
    await sleep(30);
    assert.equal(requests.length, 0);
  } finally {
    CD.cancelCountdown({ silent: true });
    ctx.chatId = undefined;
    TavernHelper.getChatMessages = origGet;
    extensionSettings.grudge_memory_system.status.update_management = um;
  }
});

test("v6 兼容 底座:前一楼只剩 $meta 或是空对象时不当底座,回溯到更早的业务楼", async () => {
  for (const hollow of [{ $meta: META2 }, {}]) {
    resetChat({ floor2Data: structuredClone(hollow) });
    chat.push(
      { message_id: 3, is_user: true, name: USER, message: "我再往前走", variables: {} },
      { message_id: 4, is_user: false, name: "旁白", message: "甲跟了上来。", variables: {} },
    );
    assert.equal(SL.findBaseStatus(4).id, 0);
    replies.push(OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(4), true);
    assert.ok(promptText(requests[0]).includes("设定甲"), "提示词里的底座是 0 楼");
    const d = floorData(4);
    assert.equal(d.世界.天气, "阴");
    assert.equal(d.女性角色.甲.基本设定, "设定甲");
    assert.ok(d.角色档案?.甲, "档案从 0 楼继承");
  }
});

test("v6 兼容 hasBusiness 判空:楼层列表、GC 底座、变量宏回溯都跳过只剩 $meta 的楼", async () => {
  resetChat({ floor2Data: { $meta: META2 } });
  assert.deepEqual(
    SL.scanChatForStatus().map((f) => f.id),
    [0],
  );
  const gc = await SL.buildGCPayload();
  assert.equal(gc.targetWriteId, 2);
  assert.equal(gc.baseStatus.id, 0, "目标楼没有业务数据,按底座取");
  assert.equal(U.processMacros("{{get_message_variable::grudge_data.世界.天气}}"), "晴");
});

test("v6 兼容 事件:sync_start 带完整 detail,每条退出路径都派发 sync_end(pipeline v6)", async () => {
  const ev = captureWindowEvents();
  try {
    resetChat({ floor2Data: baseState(META2) });
    replies.push(OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(2), true);
    replies.push(JSON.stringify({ updates: {} }));
    assert.equal(await SL.triggerStatusUpdate(2), true);
    replies.push("PROSE_A", "PROSE_B");
    assert.equal(await SL.triggerStatusUpdate(2), false);
    replies.push({ http: { status: 401 } });
    assert.equal(await SL.triggerStatusUpdate(2), false);
    const starts = ev.of("grudge:status_sync_start");
    assert.equal(starts.length, 4);
    assert.deepEqual(Object.keys(starts[0]).sort(), ["chatId", "kind", "msgId", "pipeline", "swipeId"]);
    assert.equal(starts[0].pipeline, "v6");
    assert.equal(starts[0].kind, "auto");
    const ends = ev.of("grudge:status_sync_end");
    assert.deepEqual(
      ends.map((e) => e.result),
      ["written", "noop", "guard_failed", "api_failed"],
    );
    assert.ok(ends.every((e) => e.pipeline === "v6" && e.msgId === 2));
  } finally {
    ev.restore();
  }
});

test("v6 兼容 楼层显示为面板时:v6 写入不在正文末尾追加 {{GRUDGE_STATUS::n}}", async () => {
  const ext = ctx.characters[0].data.extensions;
  ext.grudge_panel_settings = { v: 1, mode: "panel" };
  try {
    resetChat();
    const before = chat[2].message;
    replies.push(OK_UPDATE);
    assert.equal(await SL.triggerStatusUpdate(2), true);
    assert.equal(floorData(2).世界.天气, "阴");
    assert.equal(chat[2].message, before, "不追加标记");
    const m = macros.find((x) => x.regex.source.includes("GRUDGE_STATUS::"));
    assert.equal(m.fn({}, "{{GRUDGE_STATUS::2}}", "2"), "", "旧美化宏在面板模式下不输出");
  } finally {
    delete ext.grudge_panel_settings;
  }
});
