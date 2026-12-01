// 假酒馆环境(从 tests/status_pipeline.test.mjs:10-246 复制并参数化;旧文件不动)。
// 用法:在 import status_logic.js 或任何读 SillyTavern 全局的模块之前
//   const env = await installFakeSt({ pipeline: "v7" });
// 装好 window、SillyTavern、TavernHelper、$、toastr、窗口事件、lodash、zod 等全局,返回句柄:
// 聊天数组、副 API 请求与假回复队列、事故上报、宏、日志、提示、窗口事件、酒馆事件、保存记录。
// 本文件只导出函数,import 时不装任何全局;lodash 与 zod 在安装时才动态加载(酒馆根目录
// node_modules)。夹具文字一律用占位符。
//
// 与真实酒馆、酒馆助手对齐的几处口径(D10 二 的管线用例、D10 四 3 的离线回放都拿它当真环境):
//  · 消息正文字段是 mes(ST 聊天 JSONL 里没有 message 与 message_id)。假 getChatMessages 的
//    message_id 取数组下标,message 取 mes;只有没有 mes 的旧 v6 夹具才退回 message 字段。
//  · message 变量按 swipe 分份:缺省(objectVarsMode "indexed")与酒馆助手一致,一律读写
//    variables[swipe_id ?? 0],普通对象形态也按下标键读,写入时转成数组(TH variables.ts:70、
//    128-147);floor_io.readFloorSlot 与 status_safety.ensureSwipeVariables 同一口径。
//    移植旧 v6 用例(variables 直接写 {grudge_data})时传 objectVarsMode:"whole",普通对象整体
//    当作当前那一份。v7 夹具一律用数组形态。
//  · 世界书接口有最小的内存实现:聊天没绑世界书时 getChatWorldbookName 返回 null;选项 chatWorldbook 与
//    switchChat 绑定的书不存在时先建一本空书(同 bindChatWorldbook)。
//  · getChatMessages 与酒馆助手相同:范围按 string_to_range 解析(负数从末尾数、越界截到 [0, 末楼]、
//    a-b 两端排序、{{lastMessageId}} 先替换),返回深拷贝(klona),改返回值不影响聊天。
const noop = () => {};

// message 变量的当前那一份。mode "indexed"(缺省,同酒馆助手)| "whole"(旧测试口径)
export const curVars = (m, mode = "indexed") => {
  const v = m?.variables;
  if (mode === "whole" && v && typeof v === "object" && !Array.isArray(v)) return v;
  return v?.[m?.swipe_id ?? 0];
};
export const setCurVars = (m, v, mode = "indexed") => {
  const cur = m.variables;
  if (mode === "whole" && cur && typeof cur === "object" && !Array.isArray(cur)) {
    m.variables = v;
    return;
  }
  // 与酒馆助手 replaceVariables 相同:没有就按 swipes 数建数组,普通对象按下标键转成数组
  const n = Array.isArray(m.swipes) && m.swipes.length ? m.swipes.length : 1;
  if (!cur || typeof cur !== "object") m.variables = Array.from({ length: n }, () => ({}));
  else if (!Array.isArray(cur)) m.variables = Array.from({ length: n }, (_x, i) => cur[i] ?? {});
  m.variables[m.swipe_id ?? 0] = v;
};

// 酒馆助手 getChatMessages 的单条视图(include_swipes 为假):message_id 是下标,正文取 mes
const view = (m, i, mode) => ({
  message_id: i,
  is_user: m.is_user,
  role: m.is_user ? "user" : "assistant",
  name: m.name,
  is_hidden: !!m.is_system,
  message: m.mes ?? m.message ?? "",
  data: curVars(m, mode) ?? {},
  swipe_id: m.swipe_id ?? 0,
});

let active = null;

// opts:
//  userName、charName:主角名与卡名(缺省为占位串)
//  chatId:当前聊天 id(缺省 undefined,与原测试一致:无世界书时 syncStatusToWorldBook 直接返回)
//  pipeline:"v6" | "v7" | undefined —— 写进假卡 data.extensions.grudge_status_pipeline
//  status、api、think:覆盖 extensionSettings.grudge_memory_system 对应子树(浅合并)
//  cardExtensions:并入假卡 data.extensions
//  captureConsole:缺省 true,把 console 输出收进 logs
//  loadLibs:缺省 true,动态加载 lodash 与 zod 装到 _ 与 z(纯函数单测可关掉)
//  saveDelayMs:假 saveChat 的耗时(期间 isChatSaving() 为真),缺省 0
//  swipeState:getContext().swipe.state() 的返回值(缺省 "none";也可装好后改 env.setSwipeState)
//  document:装成全局 document 的对象(缺省不装;写入闸门查酒馆编辑框、悬浮窗挂载时用)
//  objectVarsMode:"indexed"(缺省,同酒馆助手)| "whole"(旧 v6 用例口径),见文件头
//  chatWorldbook:当前聊天绑定的世界书名(缺省 null;也可装好后改 env.bindChatWorldbook)
export async function installFakeSt(opts = {}) {
  if (active) active.uninstall();
  const USER = opts.userName ?? "USER_A";
  const CHAR = opts.charName ?? "CHAR_A";
  const varsMode = opts.objectVarsMode === "whole" ? "whole" : "indexed";
  const chat = [];
  const requests = [];
  const replies = [];
  const incidents = [];
  const macros = [];
  const logs = [];
  const toasts = [];
  const winEvents = [];
  const stEmits = [];
  const saves = [];
  const stListeners = new Map();
  let chatSaving = false;
  let swipeState = opts.swipeState ?? "none";

  const extensionSettings = {
    grudge_memory_system: {
      api: {
        status: { source: "openai", url: "http://127.0.0.1:9/v1", key: "test-dummy", model: "m", stream: false },
        llm: { source: "openai", url: "http://127.0.0.1:9/v1", key: "test-dummy", model: "m", stream: false },
        ...(opts.api || {}),
      },
      status: {
        status_enabled: true,
        injection_settings: { enabled: false },
        update_management: { panel_enabled: false },
        regex_settings: {},
        ...(opts.status || {}),
      },
      think: { enabled: true, channel: "status", ...(opts.think || {}) },
    },
  };

  const cardExt = {
    grudge_beautify_template: { enabled: true, template: "<b>{{status}}</b>" },
    ...(opts.pipeline ? { grudge_status_pipeline: opts.pipeline } : {}),
    ...(opts.cardExtensions || {}),
  };

  const eventSource = {
    on(name, fn) {
      if (!stListeners.has(name)) stListeners.set(name, []);
      stListeners.get(name).push(fn);
    },
    once(name, fn) {
      const wrap = (...a) => {
        eventSource.removeListener(name, wrap);
        return fn(...a);
      };
      eventSource.on(name, wrap);
    },
    makeFirst(name, fn) {
      if (!stListeners.has(name)) stListeners.set(name, []);
      stListeners.get(name).unshift(fn);
    },
    makeLast(name, fn) {
      eventSource.on(name, fn);
    },
    removeListener(name, fn) {
      const l = stListeners.get(name);
      if (l) stListeners.set(name, l.filter((x) => x !== fn));
    },
    // 与酒馆一致:emit 依次 await 各监听器;记录每次 emit
    async emit(name, ...args) {
      stEmits.push({ name, args });
      for (const fn of [...(stListeners.get(name) || [])]) await fn(...args);
    },
  };

  const ctx = {
    extensionSettings,
    saveSettingsDebounced: noop,
    eventSource,
    event_types: new Proxy({}, { get: (_t, k) => String(k) }),
    chat,
    userName: USER,
    name1: USER,
    name2: CHAR,
    characterId: 0,
    characters: [{ name: CHAR, description: "", avatar: "CHAR_A.png", data: { extensions: cardExt } }],
    powerUserSettings: { persona_name: USER, persona_description: "" },
    chatId: opts.chatId,
    getCurrentChatId: () => ctx.chatId,
    swipe: { state: () => swipeState },
    // 与 saveChatConditional 同形:记录一次落盘快照;耗时期间 isChatSaving() 为真
    async saveChat() {
      chatSaving = true;
      try {
        if (opts.saveDelayMs) await new Promise((r) => realSetTimeout(r, opts.saveDelayMs));
        saves.push({ chatId: ctx.chatId, chat: JSON.parse(JSON.stringify(chat)) });
      } finally {
        chatSaving = false;
      }
    },
    async writeExtensionField(_chid, key, value) {
      cardExt[key] = value;
    },
  };

  // 与酒馆助手相同:message_id 缺省或 "latest" 取最后一条非隐藏楼,其余按 chat.at(负数从末尾数)
  const msgAt = (message_id) =>
    message_id === undefined || message_id === "latest"
      ? chat.filter((x) => !x.is_system).at(-1)
      : chat.at(message_id);

  // 世界书:名 → 条目数组(内存);chatBook 为当前聊天绑定的那本(不存在时建一本空书)
  const worldbooks = new Map();
  let chatBook = opts.chatWorldbook ?? null;
  if (chatBook && !worldbooks.has(chatBook)) worldbooks.set(chatBook, []);
  let wbUid = 0;
  const bookOf = (name) => {
    if (!worldbooks.has(name)) throw new Error(`世界书不存在:${name}`);
    return worldbooks.get(name);
  };

  // 酒馆助手的 string_to_range(JS-Slash-Runner src/function/chat_message.ts):负数从末尾数,截到 [0, 末楼]
  const rangeOf = (range) => {
    if (!chat.length) return null;
    const max = chat.length - 1;
    const s = String(range).replace(/\{\{lastMessageId\}\}/g, String(max));
    const clamp = (v) => Math.min(Math.max(v < 0 ? max + v + 1 : v, 0), max);
    let m = s.match(/^(-?\d+)$/);
    if (m) {
      const x = clamp(Number(m[1]));
      return { start: x, end: x };
    }
    m = s.match(/^(-?\d+)-(-?\d+)$/);
    if (!m) return null;
    const [a, b] = [Number(m[1]), Number(m[2])].map(clamp).sort((x, y) => x - y);
    return { start: a, end: b };
  };

  const TavernHelper = {
    // message_id 取数组下标,与酒馆助手一致(夹具上不存 message_id);返回深拷贝
    getChatMessages(range) {
      const r = rangeOf(range);
      if (!r) return [];
      const out = [];
      for (let i = r.start; i <= r.end; i++) if (chat[i]) out.push(view(chat[i], i, varsMode));
      return structuredClone(out);
    },
    getVariables({ type, message_id }) {
      if (type !== "message") return {};
      return structuredClone(curVars(msgAt(message_id), varsMode) ?? {});
    },
    updateVariablesWith(fn, option) {
      const vars = TavernHelper.getVariables(option);
      const result = fn(vars);
      setCurVars(msgAt(option.message_id), result, varsMode);
      return result;
    },
    replaceVariables(vars, { message_id }) {
      setCurVars(msgAt(message_id), vars, varsMode);
    },
    deleteVariable(name, { message_id }) {
      const v = curVars(msgAt(message_id), varsMode);
      if (v && name in v) {
        delete v[name];
        return { delete_occurred: true };
      }
      return { delete_occurred: false };
    },
    // 与酒馆助手相同:message 写进 mes 与当前格的 swipes;只有 message 字段的旧 v6 夹具改 message
    setChatMessages(list) {
      for (const { message_id, message } of list) {
        if (message === undefined) continue;
        const m = chat[message_id];
        if ("mes" in m || !("message" in m)) {
          m.mes = message;
          if (Array.isArray(m.swipes)) m.swipes[m.swipe_id ?? 0] = message;
        } else {
          m.message = message;
        }
      }
    },
    registerMacroLike(regex, fn) {
      macros.push({ regex, fn });
    },
    updateTavernRegexesWith(fn) {
      fn([]);
    },
    // ---- 世界书(最小内存实现;形状按 status_logic、worldbook_api、goal_scan 用到的部分) ----
    getChatWorldbookName: () => chatBook,
    getCharWorldbookNames: () => ({ primary: null, additional: [] }),
    getGlobalWorldbookNames: () => [],
    getWorldbookNames: () => [...worldbooks.keys()],
    async getWorldbook(name) {
      return structuredClone(bookOf(name));
    },
    async updateWorldbookWith(name, fn) {
      const next = await fn(structuredClone(bookOf(name)));
      worldbooks.set(name, next);
      return structuredClone(next);
    },
    async createWorldbookEntries(name, entries) {
      const book = bookOf(name);
      const made = entries.map((e) => ({ uid: ++wbUid, ...structuredClone(e) }));
      book.push(...made);
      return { worldbook: structuredClone(book), new_entries: structuredClone(made) };
    },
    async getOrCreateChatWorldbook(_chat, name) {
      if (chatBook) return chatBook;
      const n = name ?? String(ctx.chatId ?? "CHAT_BOOK");
      if (!worldbooks.has(n)) worldbooks.set(n, []);
      chatBook = n;
      return n;
    },
    async rebindChatWorldbook(_chat, name) {
      chatBook = name;
    },
  };

  function $() {
    const o = new Proxy({}, { get: () => () => o });
    return o;
  }
  // 副 API 的假回复:字符串即正文;对象可带 content / finish_reason / usage / model,或
  // http:{status, retryAfter, proxyError, body} 模拟后端转发失败(走 jQuery 的 error 回调)。
  // before 在回复之前执行,模拟请求期间用户的操作
  $.ajax = (o) => {
    const jq = { abort: noop, fail: () => jq, done: () => jq };
    const url = String(o.url);
    if (url.includes("/proxy/forward")) {
      requests.push(JSON.parse(o.data).body);
      const r = replies.shift();
      const reply = r && typeof r === "object" ? r : { content: r };
      queueMicrotask(() => {
        reply.before?.();
        if (reply.http) {
          const h = reply.http;
          const headers = { "retry-after": h.retryAfter, "x-grudge-proxy-error": h.proxyError };
          o.error(
            {
              status: h.status,
              responseText: h.body ?? "",
              getResponseHeader: (n) => headers[String(n).toLowerCase()] ?? null,
            },
            "error",
          );
          return;
        }
        o.success({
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
      incidents.push(JSON.parse(o.data));
    }
    return jq;
  };

  // ---- 装全局(记下原值,uninstall 时恢复) ----
  const saved = {};
  const setGlobal = (k, v) => {
    if (!(k in saved)) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    globalThis[k] = v;
  };
  const realSetTimeout = globalThis.setTimeout;
  const winTarget = new EventTarget();

  setGlobal("window", globalThis);
  setGlobal("SillyTavern", { getContext: () => ctx });
  setGlobal("TavernHelper", TavernHelper);
  setGlobal("$", $);
  setGlobal("jQuery", $);
  setGlobal("toastr", {
    info: noop,
    success: noop,
    warning: (m) => toasts.push(["warning", String(m)]),
    error: (m) => toasts.push(["error", String(m)]),
  });
  setGlobal("dispatchEvent", (e) => {
    winEvents.push({ type: e?.type, detail: e?.detail });
    return winTarget.dispatchEvent(e);
  });
  setGlobal("addEventListener", (type, fn, o) => winTarget.addEventListener(type, fn, o));
  setGlobal("removeEventListener", (type, fn, o) => winTarget.removeEventListener(type, fn, o));
  // 被测代码里有不清理的超时计时器(思考引擎 withTimeout 等),不让它们拖住进程
  setGlobal("setTimeout", (...a) => {
    const t = realSetTimeout(...a);
    t?.unref?.();
    return t;
  });
  if (opts.document) setGlobal("document", opts.document);
  if (opts.loadLibs !== false) {
    const lodash = (await import("lodash")).default;
    const { z } = await import("zod");
    setGlobal("_", lodash);
    setGlobal("z", z);
  }
  const savedConsole = {};
  if (opts.captureConsole !== false) {
    for (const k of ["log", "info", "warn", "error", "debug", "group", "groupEnd"]) {
      savedConsole[k] = console[k];
      console[k] = (...a) => logs.push(a.map(String).join(" "));
    }
  }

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

  // 换一整段聊天并清空各记录;messages 为消息对象数组(直接放进 chat,不拷贝)
  function resetChat(messages = []) {
    chat.length = 0;
    chat.push(...messages);
    requests.length = 0;
    replies.length = 0;
    incidents.length = 0;
    winEvents.length = 0;
    stEmits.length = 0;
    saves.length = 0;
    toasts.length = 0;
  }

  // 切聊天:换 chatId、聊天内容与聊天世界书绑定,并按酒馆顺序发 chat_id_changed
  async function switchChat(chatId, messages = [], { chatWorldbook = null } = {}) {
    if (chatWorldbook && !worldbooks.has(chatWorldbook)) worldbooks.set(chatWorldbook, []);
    ctx.chatId = chatId;
    chatBook = chatWorldbook;
    chat.length = 0;
    chat.push(...messages);
    await eventSource.emit("chat_id_changed", chatId);
  }

  function uninstall() {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    for (const [k, f] of Object.entries(savedConsole)) console[k] = f;
    if (active === env) active = null;
  }

  const env = {
    USER,
    CHAR,
    ctx,
    chat,
    extensionSettings,
    cardExtensions: cardExt,
    TavernHelper,
    eventSource,
    requests,
    replies,
    incidents,
    macros,
    logs,
    toasts,
    winEvents,
    stEmits,
    saves,
    // 模拟"另一次保存正在进行":floor_io 注入 isChatSaving 时用
    isChatSaving: () => chatSaving,
    setChatSaving(flag) {
      chatSaving = !!flag;
    },
    setSwipeState(state) {
      swipeState = state ?? "none";
    },
    // 本环境的变量口径(见 objectVarsMode)
    objectVarsMode: varsMode,
    curVars: (m) => curVars(m, varsMode),
    setCurVars: (m, v) => setCurVars(m, v, varsMode),
    // 世界书(内存):名 → 条目数组;绑定当前聊天的世界书
    worldbooks,
    bindChatWorldbook(name, entries = []) {
      if (name && !worldbooks.has(name)) worldbooks.set(name, structuredClone(entries));
      chatBook = name ?? null;
    },
    emitSt: (name, ...args) => eventSource.emit(name, ...args),
    eventsOf: (type) => winEvents.filter((e) => e.type === type).map((e) => e.detail),
    sleep,
    hold,
    waitFor,
    resetChat,
    switchChat,
    uninstall,
  };
  active = env;
  return env;
}

// ---- 夹具构造(占位符) ----
// 形状同 ST 聊天 JSONL 里的消息:正文只在 mes(与 swipes[swipe_id]),不带 message 与 message_id
// AI 楼:swipes 缺省为 [mes];vars 为各格变量(数组形态,与 swipes 对齐)
export function aiFloor({ mes = "BODY_AI", swipes, swipeId = 0, sendDate = "SD_0", vars, extra = {} } = {}) {
  const sw = swipes ?? [mes];
  return {
    is_user: false,
    name: "CHAR_A",
    mes: sw[swipeId] ?? mes,
    swipes: [...sw],
    swipe_id: swipeId,
    send_date: sendDate,
    swipe_info: sw.map((_s, k) => ({ send_date: k === swipeId ? sendDate : `${sendDate}_${k}` })),
    variables: vars ?? sw.map(() => ({})),
    ...extra,
  };
}

export function userFloor({ mes = "BODY_USER", sendDate = "SD_U", extra = {} } = {}) {
  return {
    is_user: true,
    name: "USER_A",
    mes,
    send_date: sendDate,
    variables: [{}],
    ...extra,
  };
}
