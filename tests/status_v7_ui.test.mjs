// 状态追踪页新版三块(scripts/status_v7_ui.js)单测:2026-11-28 面板重做后的界面行为,以及毛病
// 26、51、52、53、67、86、87、88、90 的修复。自带一个最小 DOM(按 id、类名、属性查节点,事件会冒泡);
// 假酒馆上下文与 tests/status_v7_settings.test.mjs 同口径(写卡先改内存、服务器按 deepMerge 合并、回读核对)。
// kit 的确认框经 globalThis.__gmAutoDialog 直接给结果,不画界面。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/status_v7_ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

// ---------------------------------------------------------------- 最小 DOM

class MiniNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.childNodes = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this._text = "";
    this.style = {};
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.open = false;
    this.type = "";
    const self = this;
    this.classList = {
      contains: (c) => self._classes().includes(c),
      add: (...cs) => {
        const s = self._classes();
        for (const c of cs) if (!s.includes(c)) s.push(c);
        self.className = s.join(" ");
      },
      remove: (...cs) => {
        self.className = self._classes().filter((c) => !cs.includes(c)).join(" ");
      },
      toggle: (c, on) => {
        const want = on === undefined ? !self.classList.contains(c) : !!on;
        if (want) self.classList.add(c);
        else self.classList.remove(c);
        return want;
      },
    };
  }
  _classes() {
    return String(this.className || "").split(/\s+/).filter(Boolean);
  }
  get className() {
    return this._attrs.get("class") ?? "";
  }
  set className(v) {
    this._attrs.set("class", String(v));
  }
  get id() {
    return this._attrs.get("id") ?? "";
  }
  set id(v) {
    this._attrs.set("id", String(v));
  }
  get children() {
    return this.childNodes.filter((n) => n.tagName !== "#TEXT");
  }
  get parentElement() {
    return this.parentNode;
  }
  setAttribute(k, v) {
    this._attrs.set(k, String(v));
    if (k === "type") this.type = String(v);
  }
  getAttribute(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(k);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument.body;
  }
  _detach(node) {
    this.childNodes = this.childNodes.filter((c) => c !== node);
    node.parentNode = null;
  }
  append(...nodes) {
    for (const n of nodes) {
      const node = n instanceof MiniNode ? n : this.ownerDocument.createTextNode(String(n));
      node.parentNode?._detach(node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(n) {
    this.append(n);
    return n;
  }
  prepend(...nodes) {
    const keep = [...this.childNodes];
    for (const c of keep) this._detach(c);
    this.append(...nodes, ...keep);
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) this._detach(c);
    this.append(...nodes);
  }
  remove() {
    this.parentNode?._detach(this);
  }
  contains(n) {
    for (let c = n; c; c = c.parentNode) if (c === this) return true;
    return false;
  }
  get textContent() {
    if (this.tagName === "#TEXT") return this._text;
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of [...this.childNodes]) this._detach(c);
    if (this.tagName === "#TEXT") this._text = String(v);
    else if (String(v)) this.append(this.ownerDocument.createTextNode(String(v)));
  }
  addEventListener(t, fn) {
    if (!this._listeners.has(t)) this._listeners.set(t, []);
    this._listeners.get(t).push(fn);
  }
  removeEventListener(t, fn) {
    this._listeners.set(
      t,
      (this._listeners.get(t) || []).filter((f) => f !== fn),
    );
  }
  dispatch(type, extra = {}) {
    const ev = {
      type,
      target: this,
      stopped: false,
      preventDefault() {},
      stopPropagation() {
        this.stopped = true;
      },
      ...extra,
    };
    for (let n = this; n && !ev.stopped; n = n.parentNode) {
      ev.currentTarget = n;
      for (const f of [...(n._listeners.get(type) || [])]) f(ev);
    }
    return ev;
  }
  click() {
    return this.dispatch("click");
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  querySelectorAll(sel) {
    const t = compile(sel);
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (t(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  closest(sel) {
    const t = compile(sel);
    for (let n = this; n; n = n.parentNode) if (n.tagName !== "#TEXT" && t(n)) return n;
    return null;
  }
}

// 只支持不带空格的复合选择器(标签、#id、.类、[属性] 或 [属性=值]),逗号分隔多个
function compile(sel) {
  const parts = String(sel)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => {
      const tag = /^[a-zA-Z][\w-]*/.exec(p)?.[0]?.toUpperCase() ?? null;
      const ids = [...p.matchAll(/#([\w-]+)/g)].map((m) => m[1]);
      const classes = [...p.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
      const attrs = [...p.matchAll(/\[([\w-]+)(?:="?([^"\]]*)"?)?\]/g)].map((m) => [m[1], m[2]]);
      return (n) =>
        (!tag || n.tagName === tag) &&
        ids.every((id) => n.id === id) &&
        classes.every((c) => n.classList.contains(c)) &&
        attrs.every(([k, v]) => n.hasAttribute(k) && (v === undefined || n.getAttribute(k) === v));
    });
  return (n) => parts.some((f) => f(n));
}

function makeDocument() {
  const doc = {};
  doc.createElement = (t) => new MiniNode(t, doc);
  doc.createTextNode = (t) => {
    const n = new MiniNode("#text", doc);
    n._text = String(t);
    return n;
  };
  doc.body = new MiniNode("body", doc);
  doc.getElementById = (id) => doc.body.querySelector(`#${id}`);
  doc.querySelector = (s) => doc.body.querySelector(s);
  doc.querySelectorAll = (s) => doc.body.querySelectorAll(s);
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  return doc;
}

// ---------------------------------------------------------------- 全局假环境

const incidents = [];
const toasts = [];
const win = new EventTarget();
globalThis.window = win;
globalThis.Node = MiniNode;
globalThis.$ = {
  ajax(o) {
    incidents.push(JSON.parse(o.data));
    return { fail() {} };
  },
};
win.$ = globalThis.$;
globalThis.toastr = new Proxy(
  {},
  {
    get: (_t, level) => (msg) => toasts.push([String(level), String(msg)]),
  },
);
// 缺省一律确认;个别用例临时改
const dialogs = [];
let dialogAnswer = () => true;
globalThis.__gmAutoDialog = (info) => {
  dialogs.push(info);
  return dialogAnswer(info);
};

const S = await import("../scripts/status_v7_settings.js");
const UI = await import("../scripts/status_v7_ui.js");

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
function isObj(item) {
  return !!item && typeof item === "object" && !Array.isArray(item);
}
// 与酒馆 src/util.js 的 deepMerge 同口径
function serverDeepMerge(target, source) {
  const output = Object.assign({}, target);
  if (isObj(target) && isObj(source)) {
    for (const key of Object.keys(source)) {
      if (isObj(source[key])) {
        if (!(key in target)) Object.assign(output, { [key]: source[key] });
        else output[key] = serverDeepMerge(target[key], source[key]);
      } else {
        Object.assign(output, { [key]: source[key] });
      }
    }
  }
  return output;
}

const AVATAR = "占位卡甲.png";
const AVATAR_B = "占位卡乙.png";
const mkCard = (avatar, ext) => ({
  name: `名字${avatar}`,
  avatar,
  data: { extensions: clone(ext) },
  json_data: JSON.stringify({ name: `名字${avatar}`, data: { extensions: clone(ext) } }),
});

let doc = null;
function makeEnv({ status = {}, cardExt = {}, cardExtB = {}, groupId = null, characterId = "0", chatId = "占位聊天甲" } = {}) {
  UI._resetV7UiForTests();
  doc = makeDocument();
  globalThis.document = doc;
  incidents.length = 0;
  toasts.length = 0;
  dialogs.length = 0;
  dialogAnswer = () => true;
  const env = { writes: [], fetches: [], server: new Map(), dropWrites: false, readFail: false, refreshes: 0 };
  const cardA = mkCard(AVATAR, cardExt);
  const cardB = mkCard(AVATAR_B, cardExtB);
  env.server.set(AVATAR, { name: cardA.name, avatar: AVATAR, data: { extensions: clone(cardExt) } });
  env.server.set(AVATAR_B, { name: cardB.name, avatar: AVATAR_B, data: { extensions: clone(cardExtB) } });
  const evs = new Map();
  env.ctx = {
    extensionSettings: status === null ? {} : { grudge_memory_system: { status: clone(status) } },
    characters: [cardA, cardB],
    characterId,
    groupId,
    chatId,
    chat: [],
    saveSettingsDebounced() {},
    getRequestHeaders() {
      return { "Content-Type": "application/json" };
    },
    eventSource: {
      on(n, f) {
        if (!evs.has(n)) evs.set(n, []);
        evs.get(n).push(f);
      },
      removeListener(n, f) {
        evs.set(
          n,
          (evs.get(n) || []).filter((x) => x !== f),
        );
      },
      emit(n, ...a) {
        for (const f of [...(evs.get(n) || [])]) f(...a);
      },
    },
    event_types: { CHAT_CHANGED: "chat_id_changed" },
    // 酒馆 writeExtensionField:先改内存与 json_data,再请求服务器;失败只打日志不抛错
    async writeExtensionField(id, key, value) {
      const ch = env.ctx.characters[id];
      env.writes.push({ avatar: ch.avatar, key, value: clone(value) });
      ch.data.extensions[key] = value;
      const j = JSON.parse(ch.json_data);
      j.data.extensions[key] = value;
      ch.json_data = JSON.stringify(j);
      await Promise.resolve();
      if (env.dropWrites) return;
      const sc = env.server.get(ch.avatar);
      env.server.set(ch.avatar, serverDeepMerge(sc, { data: { extensions: { [key]: clone(value) } } }));
    },
  };
  env.serverExt = (a = AVATAR) => env.server.get(a).data.extensions;
  env.select = (id) => {
    env.ctx.characterId = id;
  };
  globalThis.SillyTavern = { getContext: () => ({ ...env.ctx }) };
  globalThis.fetch = async (url, opts) => {
    env.fetches.push({ url, body: JSON.parse(opts.body) });
    await Promise.resolve();
    if (env.readFail) return { ok: false, status: 500, json: async () => ({}) };
    const sc = env.server.get(JSON.parse(opts.body).avatar_url);
    if (!sc) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => clone(sc) };
  };
  delete globalThis.TavernHelper;
  S.setEnabledModulesReader(null);
  return env;
}

const liveStatus = (env) => env.ctx.extensionSettings.grudge_memory_system?.status;
const byId = (id) => doc.getElementById(id);
function mount(id, parent = null) {
  const el = doc.createElement("div");
  el.id = id;
  (parent || doc.body).append(el);
  return el;
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 30) {
  for (let i = 0; i < n; i++) await tick();
}
async function waitFor(fn, n = 2000) {
  for (let i = 0; i < n; i++) {
    const v = fn();
    if (v) return v;
    await tick();
  }
  return null;
}
function change(el, value) {
  if (el.type === "checkbox") el.checked = value;
  else el.value = value;
  el.dispatch("change");
}
function buttonIn(root, text) {
  return root.querySelectorAll("button").find((b) => b.textContent === text) ?? null;
}
const scopeOf = (rowId) => byId(rowId)?.querySelector(".gm-scope")?.textContent ?? null;
const isDirty = () => !!byId("gm-st-c")?.classList.contains("is-dirty");

// ---------------------------------------------------------------- 文案与纯函数

test("文案:这张卡用哪一版、写回结果、字段说明失效提示(毛病 87)", () => {
  assert.equal(UI.describePipeline({ pipeline: "v7", source: "card", hasCard: true }).text, "现在用新版(v7),这张卡单独指定。");
  assert.equal(UI.describePipeline({ pipeline: "v6", source: "default", hasCard: true }).source, "跟着全局默认");
  assert.match(UI.describePipeline({ pipeline: "v7", hasCard: false }).text, /没选单个角色.*按全局默认用新版/);

  assert.equal(UI.describeMaterializeResult({ floors: 0, done: 0, stoppedReason: "blocked_master" }), "没有执行:记恶总开关关着。");
  assert.equal(UI.describeMaterializeResult({ floors: 0, done: 0 }), "本聊天没有要写回的时间标记。");
  assert.match(UI.describeMaterializeResult({ floors: 5, done: 3 }), /处理了 3 个;有 2 个这次没处理/);
  assert.match(UI.describeMaterializeResult({ floors: 5, done: 2, stoppedReason: "chat_changed" }), /中途停下:中途换了聊天/);

  const stale = [{ root: "世界", field: "占位旧字段", sub: null }, { root: "女性角色", field: "债务", sub: "占位子字段" }];
  const onV7 = UI.describeStaleNotes(stale, { cardKeyIsV7: true });
  assert.match(onV7, /2 条字段说明/);
  assert.match(onV7, /【世界】占位旧字段、【女性角色】债务\.占位子字段/);
  assert.match(onV7, /先点上面的「切回旧版」/, "卡键已是新版时向导打不开,提示要写清先切回旧版");
  assert.doesNotMatch(UI.describeStaleNotes(stale, { cardKeyIsV7: false }), /切回旧版/);
  assert.equal(UI.describeStaleNotes([], {}), "");
});

test("卡C 暂存与写卡对象:「跟随全局默认」写成 null,不把继承来的值写死(毛病 26)", () => {
  assert.deepEqual(UI.panelDraftFromCard(undefined), { mode: "inherit", skin: "inherit", custom_css: "", raw_paths: "" });
  assert.deepEqual(UI.panelDraftFromCard({ mode: "panel", skin: "占位", custom_css: "占位样式", classic_raw_paths: [" 世界.占位 ", "", 3] }), {
    mode: "panel",
    skin: "inherit",
    custom_css: "占位样式",
    raw_paths: "世界.占位",
  });
  assert.deepEqual(UI.buildCardPanelPayload({ mode: "inherit", skin: "neon", custom_css: "", raw_paths: " 世界.占位\n\n 角色.* " }), {
    v: 1,
    mode: null,
    skin: "neon",
    custom_css: "",
    classic_raw_paths: ["世界.占位", "角色.*"],
  });
  assert.equal(UI.panelDraftEqual({ mode: "both", skin: "inherit", custom_css: "", raw_paths: "甲\n" }, { mode: "both", skin: "inherit", custom_css: "", raw_paths: " 甲" }), true);
  assert.equal(UI.panelDraftEqual({ mode: "both", skin: "inherit", custom_css: "", raw_paths: "" }, { mode: "panel", skin: "inherit", custom_css: "", raw_paths: "" }), false);
  assert.deepEqual(UI.parseRawPaths(" 甲 \r\n\r\n乙"), ["甲", "乙"]);
});

test("confirmDialog 兼容出口改走 kit 的确认框", async () => {
  makeEnv({});
  const ok = await UI.confirmDialog("占位问题?", { detail: "占位一\n占位二", danger: true, okText: "确认删除" });
  assert.equal(ok, true);
  const d = dialogs.at(-1);
  assert.equal(d.kind, "confirm");
  assert.equal(d.title, "占位问题?");
  assert.equal(d.okText, "确认删除");
  assert.match(d.html, /占位一<br>占位二/);
  dialogAnswer = () => false;
  assert.equal(await UI.confirmDialog("占位问题二?"), false);
});

// ---------------------------------------------------------------- 卡A 新版几行 + 回滚与备份

test("卡A 新版几行:版本行、角色档案显示实际生效值(毛病 52)、回滚与备份画进更多设置的宿主且状态追踪关着也能点(毛病 51、86)", () => {
  makeEnv({
    status: { status_enabled: false, v7: { chara_sheet_mode: "model" } },
    cardExt: { grudge_status_pipeline: "v7", grudge_module_config: { v: 1, chara_sheet_mode: "code" } },
  });
  const host = mount("grudge-v7-core-card");
  const rb = mount("gm-st-more-rollback");
  const api = UI.initStatusCoreCard(host, {});
  assert.equal(typeof api.refresh, "function");
  assert.equal(host.getAttribute("data-grudge-card"), "status-core", "面板「打开设置」按这个标记滚过来");

  const ver = byId("gm-st-v7-version");
  assert.ok(host.contains(ver));
  assert.match(ver.textContent, /现在用新版\(v7\),这张卡单独指定/);
  assert.equal(scopeOf("gm-st-v7-version"), "本卡");
  assert.ok(byId("gm-st-v7-to-v6"), "新版卡有「切回旧版」");
  assert.equal(byId("gm-st-v7-to-v7"), null);
  assert.equal(byId("gm-st-v7-reminder"), null, "新版卡不提醒升级");

  // 角色档案:下拉是全局值,旁边写明这张卡实际用的
  assert.equal(byId("gm-st-v7-sheet").value, "model");
  assert.match(byId("gm-st-v7-sheet-row").textContent, /这张卡实际用:代码原样抄录/);
  assert.match(byId("gm-st-v7-sheet-row").textContent, /以卡上为准/);
  assert.equal(scopeOf("gm-st-v7-sheet-row"), "全局");

  // 回滚与备份进了更多设置留的宿主(小节标题由状态追踪页画),卡A 里不再有折叠的那份
  assert.ok(rb.contains(byId("gm-st-v7-wizard")));
  assert.equal(rb.children[0].id, "gm-st-v7-wizard", "宿主里直接是几行,不重复画小节标题");
  assert.equal(byId("gm-st-v7-rollback-fold"), null);
  assert.equal(byId("gm-st-v7-open-wizard").disabled, true, "卡键已是新版,向导打不开");
  assert.match(byId("gm-st-v7-wizard").textContent, /先在「状态追踪」卡里点「切回旧版」/);
  assert.equal(scopeOf("gm-st-v7-materialize"), "本聊天", "写回时间标记只改本聊天");
  assert.equal(scopeOf("gm-st-v7-list-chats"), "本卡");
  assert.equal(scopeOf("gm-st-v7-restore"), "本卡");
  assert.equal(byId("gm-st-v7-open-restore").disabled, false, "状态追踪关着也能从备份恢复");
  assert.match(byId("gm-st-v7-restore").textContent, /恢复前会先把卡上现在的设置也备份一份/);

  // 没留倒计时位置时,「倒计时显示在哪」画在新版几行末尾
  assert.ok(host.contains(byId("gm-st-v7-countdown-row")));
});

test("卡A:回滚与备份的宿主也可以经 deps.rollbackHost 给;宿主断开后按 id 再找", () => {
  makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  const host = mount("grudge-v7-core-card");
  const more = mount("gm-st-more");
  const rb = mount("gm-st-占位宿主", more);
  const api = UI.initStatusCoreCard(host, { rollbackHost: rb });
  assert.ok(rb.contains(byId("gm-st-v7-restore")));
  assert.equal(byId("gm-st-v7-rollback-fold"), null);
  // 给的宿主不在页面上了(更多设置重画过),按 id 找新的
  rb.remove();
  const rb2 = mount("gm-st-more-rollback", more);
  api.refresh();
  assert.ok(rb2.contains(byId("gm-st-v7-restore")));
});

test("卡A:没留宿主时回滚与备份折叠在新版几行末尾;留了倒计时位置就画在那里", () => {
  makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  const host = mount("grudge-v7-core-card");
  const cd = mount("gm-st-v7-countdown-pos");
  UI.initStatusCoreCard(host, {});
  const fold = byId("gm-st-v7-rollback-fold");
  assert.ok(host.contains(fold));
  assert.equal(fold.tagName, "DETAILS");
  assert.equal(fold.open, false);
  assert.ok(fold.contains(byId("gm-st-v7-wizard")));
  assert.equal(byId("gm-st-v7-open-wizard").disabled, false, "旧版卡可以开向导");
  assert.ok(cd.contains(byId("gm-st-v7-countdown-row")));
  assert.equal(host.contains(byId("gm-st-v7-countdown-row")), false);
  change(byId("gm-st-v7-countdown"), "inline");
  assert.equal(S.getGlobalPanel().countdown_display, "inline");
});

test("卡A 旧版提醒(原页顶横幅):去升级跳到向导所在行并展开折叠;这次不再提示", () => {
  makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  const host = mount("grudge-v7-core-card");
  UI.initStatusCoreCard(host, {});
  assert.ok(byId("gm-st-v7-reminder"));
  assert.equal(byId("gm-st-v7-to-v7"), null, "全局默认旧版且卡上没有新版规则:没有「改回新版」");
  byId("gm-st-v7-goto-wizard").click();
  assert.equal(byId("gm-st-v7-rollback-fold").open, true, "跳转时把折叠区展开");
  assert.ok(byId("gm-st-v7-wizard").classList.contains("gm-v7-flash"));
  byId("gm-st-v7-dismiss").click();
  assert.equal(byId("gm-st-v7-reminder"), null);
  UI.initStatusCoreCard(host, {});
  assert.equal(byId("gm-st-v7-reminder"), null, "这次打开酒馆期间不再提醒这张卡");
  assert.equal(byId("gm-st-v7-rollback-fold").open, true, "重画后折叠区保持展开");
});

test("卡A 切回旧版 / 改回新版:先确认,取消不写;确认后写卡并刷新状态页", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v7", grudge_module_config: { v: 1 } } });
  const host = mount("grudge-v7-core-card");
  UI.initStatusCoreCard(host, { refreshStatusTab: () => env.refreshes++ });
  dialogAnswer = () => false;
  byId("gm-st-v7-to-v6").click();
  await settle();
  assert.equal(env.writes.length, 0, "取消不写");
  assert.equal(dialogs.at(-1).title, "这张卡改用旧版(v6)?");

  dialogAnswer = () => true;
  byId("gm-st-v7-to-v6").click();
  await settle();
  assert.deepEqual(
    env.writes.map((w) => [w.key, w.value]),
    [["grudge_status_pipeline", "v6"]],
  );
  assert.equal(env.serverExt().grudge_status_pipeline, "v6");
  assert.equal(env.refreshes, 1);
  // 写卡派发设置事件,卡A 跟着重画
  assert.match(byId("gm-st-v7-version").textContent, /现在用旧版\(v6\)/);
  assert.ok(byId("gm-st-v7-to-v7"), "卡上有新版规则,可以直接改回");
  assert.equal(byId("gm-st-v7-reminder"), null, "升级过的卡不再提醒升级");
  assert.equal(byId("gm-st-v7-open-wizard").disabled, false, "卡键是旧版,向导能开");

  byId("gm-st-v7-to-v7").click();
  await settle();
  assert.equal(env.serverExt().grudge_status_pipeline, "v7");
  assert.equal(dialogs.at(-1).title, "这张卡改回新版(v7)?");
  assert.ok(dialogs.at(-1).html.includes("沿用这张卡上已有的新版规则"));
});

test("卡A 全局默认版本:确认才改,取消退回原值", async () => {
  const env = makeEnv({ status: {} });
  const host = mount("grudge-v7-core-card");
  UI.initStatusCoreCard(host, { refreshStatusTab: () => env.refreshes++ });
  dialogAnswer = () => false;
  const sel = byId("gm-st-v7-global-pipe");
  change(sel, "v7");
  await settle();
  assert.equal(sel.value, "v6");
  assert.equal(liveStatus(env).pipeline_default, undefined);
  dialogAnswer = () => true;
  change(byId("gm-st-v7-global-pipe"), "v7");
  await settle();
  assert.equal(liveStatus(env).pipeline_default, "v7");
  assert.equal(env.refreshes, 1);
  assert.equal(byId("gm-st-v7-global-pipe").value, "v7");
  change(byId("gm-st-v7-thinking"), "max");
  assert.equal(liveStatus(env).api_thinking, "max");
});

test("卡A 字段说明失效:卡键已是新版时提示先切回旧版(毛病 87)", async () => {
  makeEnv({
    cardExt: {
      grudge_status_pipeline: "v7",
      grudge_module_config: { v: 1, field_notes: [{ root: "世界", field: "占位旧字段", sub: null, text: "占位" }] },
    },
  });
  const host = mount("grudge-v7-core-card");
  UI.initStatusCoreCard(host, {});
  const slot = await waitFor(() => (byId("gm-st-v7-stale")?.textContent ? byId("gm-st-v7-stale") : null));
  assert.ok(slot, "失效提示出现");
  assert.match(slot.textContent, /【世界】占位旧字段/);
  assert.match(slot.textContent, /先点上面的「切回旧版」/);
});

test("重复调用:同一个宿主不重复绑事件;换了宿主就把旧的解绑", () => {
  makeEnv({});
  const counts = new Map();
  const add = win.addEventListener.bind(win);
  const rem = win.removeEventListener.bind(win);
  win.addEventListener = (t, fn, o) => {
    counts.set(t, (counts.get(t) || 0) + 1);
    return add(t, fn, o);
  };
  win.removeEventListener = (t, fn, o) => {
    counts.set(t, (counts.get(t) || 0) - 1);
    return rem(t, fn, o);
  };
  try {
    const ev = S.EVENTS.statusSettings;
    const a = mount("grudge-v7-core-card");
    UI.initStatusCoreCard(a, {});
    const after1 = counts.get(ev) || 0;
    UI.initStatusCoreCard(a, {});
    assert.equal(counts.get(ev) || 0, after1, "同一个宿主再调一次不多绑");
    a.remove();
    const b = mount("grudge-v7-core-card");
    UI.initStatusCoreCard(b, {});
    assert.equal(counts.get(ev) || 0, after1, "换了宿主:旧的解绑、新的绑上");
    S.setGlobal("api_thinking", "low");
    assert.equal(byId("gm-st-v7-thinking").value, "low", "新宿主跟着设置事件重画");
  } finally {
    win.addEventListener = add;
    win.removeEventListener = rem;
  }
});

// ---------------------------------------------------------------- 从备份恢复

test("恢复前自动备份(毛病 90):现值与最新备份不同才建;没有备份时不建", async () => {
  const OLD = [{ role: "system", title: "占位标题", content: "占位旧规则" }];
  const NEW = [{ role: "system", title: "占位标题", content: "占位新规则" }];
  let env = makeEnv({
    cardExt: {
      grudge_prompt_config: NEW,
      grudge_status_pipeline: "v7",
      grudge_v6_backup: { "20260101-000000": { taken_at: "占位", ext_version: "1.5.0", keys: { grudge_prompt_config: OLD, grudge_status_pipeline: "v6" } } },
    },
  });
  const r1 = await UI.backupBeforeRestore({ avatar: AVATAR, now: new Date(2026, 10, 28, 12, 0, 0) });
  assert.equal(r1.ts, "20261128-120000");
  const saved = env.serverExt().grudge_v6_backup["20261128-120000"];
  assert.deepEqual(saved.keys, { grudge_prompt_config: NEW, grudge_status_pipeline: "v7" });
  assert.equal(saved.note, "恢复前自动备份");
  assert.ok(env.serverExt().grudge_v6_backup["20260101-000000"], "旧备份保留");
  const n = env.writes.length;
  const r2 = await UI.backupBeforeRestore({ avatar: AVATAR, now: new Date(2026, 10, 28, 12, 5, 0) });
  assert.equal(r2.skipped, "same_as_newest");
  assert.equal(env.writes.length, n, "和最新一份相同就不重复建");

  env = makeEnv({ cardExt: { grudge_prompt_config: NEW } });
  const r3 = await UI.backupBeforeRestore({ avatar: AVATAR });
  assert.equal(r3.skipped, "no_backup");
  assert.equal(env.writes.length, 0);
});

test("从备份恢复按钮:状态追踪关着也能打开(毛病 51);打开时不再先备份(改在确认恢复时备份,见 status_v7_settings 测试)", async () => {
  const OLD = [{ role: "system", title: "占位标题", content: "占位旧规则" }];
  const env = makeEnv({
    status: { status_enabled: false },
    cardExt: {
      grudge_prompt_config: [{ role: "system", title: "占位标题", content: "占位现规则" }],
      grudge_v6_backup: { "20260101-000000": { taken_at: "占位", ext_version: "1.5.0", keys: { grudge_prompt_config: OLD, grudge_status_pipeline: "v6" } } },
    },
  });
  const host = mount("grudge-v7-core-card");
  UI.initStatusCoreCard(host, { getStatusBusyInfo: () => null, refreshStatusTab: () => env.refreshes++ });
  byId("gm-st-v7-open-restore").click();
  const modal = await waitFor(() => doc.body.children.find((c) => c.classList.contains("gm-wizard")));
  assert.ok(modal, "从备份恢复的弹窗打开了");
  assert.equal(Object.keys(env.serverExt().grudge_v6_backup).length, 1, "只是打开窗口,不多存备份");
  // 关掉弹窗,按钮放开
  modal.querySelector(".gm-wiz-close").click();
  await waitFor(() => !modal.isConnected);
  await settle();
  assert.equal(byId("gm-st-v7-open-restore").disabled, false);
});

// ---------------------------------------------------------------- 卡B 附加记录

test("卡B:旧版卡提示且变灰;数量超范围存夹过的值、框里显示实际值;没确认的数字重画后保留", () => {
  const env = makeEnv({ status: { enabled_modules: ["地点簿"] }, cardExt: { grudge_status_pipeline: "v6" } });
  const host = mount("grudge-v7-modules-card");
  UI.initModulesCard(host, {});
  const card = byId("gm-st-b");
  assert.ok(host.contains(card));
  assert.equal(card.getAttribute("data-gm-jump"), "附加记录");
  assert.equal(card.querySelector(".gm-card-head")?.querySelector(".gm-scope")?.textContent, "全局", "整张卡是全局设置");
  assert.ok(byId("gm-st-b-v6"));
  assert.ok(card.querySelector(".gm-v7-dim"));
  assert.equal(byId("gm-st-place-init").disabled, true, "旧版卡不能初始化");
  assert.equal(scopeOf("gm-st-place-init-row"), "本聊天");
  assert.equal(byId("gm-st-mod-place").checked, true);
  assert.equal(byId("gm-st-mod-faction").checked, false);

  change(byId("gm-st-place-cap"), "99");
  assert.equal(liveStatus(env).module_config.地点簿.cap, 40);
  assert.equal(byId("gm-st-place-cap").value, "40");
  change(byId("gm-st-faction-soft"), "4");
  assert.equal(byId("gm-st-faction-hard").textContent, "8 行", "绝对上限自动等于 2 倍");

  const idle = byId("gm-st-goal-idle");
  idle.value = "7";
  idle.dispatch("input");
  S.setGlobal("brief_enabled", false);
  assert.equal(byId("gm-st-goal-idle").value, "7", "设置事件重画后,打了字还没确认的数字还在");
  change(byId("gm-st-goal-idle"), "7");
  assert.equal(liveStatus(env).module_config.近期目标.idle_inputs, 7);
});

test("卡B 近期目标:有原始读取不让开并列出位置;平时的复查把位置清单显示在卡上(毛病 88)", async () => {
  const env = makeEnv({ status: { enabled_modules: [] }, cardExt: { grudge_status_pipeline: "v7" } });
  env.ctx.chatCompletionSettings = { prompts: [{ name: "占位条目", content: "前文 {{get_message_variable::grudge_data}} 后文" }] };
  const host = mount("grudge-v7-modules-card");
  const api = UI.initModulesCard(host, {});
  change(byId("gm-st-mod-goal"), true);
  await waitFor(() => /所以没让开/.test(byId("gm-st-board-goal")?.textContent ?? ""));
  assert.equal(byId("gm-st-mod-goal").checked, false);
  assert.deepEqual(liveStatus(env).enabled_modules, []);
  assert.match(byId("gm-st-board-goal").textContent, /预设:占位条目/);

  // 改掉读取后能打开
  env.ctx.chatCompletionSettings.prompts[0].content = "{{GRUDGE_BASE_STATUS::近期目标}}";
  change(byId("gm-st-mod-goal"), true);
  await waitFor(() => (liveStatus(env).enabled_modules || []).includes("近期目标"));
  assert.deepEqual(liveStatus(env).enabled_modules, ["近期目标"]);
  assert.match(byId("gm-st-board-goal").textContent, /近期目标已打开/);
  assert.match(byId("gm-st-board-goal").textContent, /世界书/, "没扫到的来源也列出来");

  // 之后预设里又出现了原始读取:复查把位置清单直接显示在近期目标下面
  env.ctx.chatCompletionSettings.prompts.push({ name: "占位条目二", content: "{{format_message_variable::grudge_data.近期目标}}" });
  await api.scanGoals();
  assert.match(byId("gm-st-board-goal").textContent, /直接读取了整块状态数据/);
  assert.match(byId("gm-st-board-goal").textContent, /预设:占位条目二/);
  // 换了聊天:不显示上一个聊天的清单
  env.ctx.chatId = "占位聊天乙";
  api.refresh();
  assert.equal(byId("gm-st-board-goal").textContent, "");
});

test("卡B 从当前剧情初始化:预览即确认;面板关掉时预览作废、令牌作废;面板关着时结果回来不弹", async () => {
  makeEnv({ status: { enabled_modules: ["地点簿"] }, cardExt: { grudge_status_pipeline: "v7" } });
  const panel = mount("grudge-panel"); // 面板开着(没有 gm-hidden)
  const cancels = [];
  const commits = [];
  const commit = {
    cancelPreviewToken: (t) => cancels.push(t),
    commitPreviewToken: async (t) => {
      commits.push(t);
      return { ok: true, reason: "已写入" };
    },
  };
  const deps = {
    getV7Commit: async () => commit,
    runModuleInit: async ({ module }) => ({
      ok: true,
      token: "tk占位",
      preview: {
        targetMsgId: 2,
        changes: [{ kind: "add", k: `${module}.占位地点.描述`, after: "占位" }],
        dropped: [{ code: "bad_path", path: "地点簿.占位" }],
      },
    }),
  };
  const host = mount("grudge-v7-modules-card");
  UI.initModulesCard(host, deps);
  const isPreview = (c) => c.classList.contains("gm-v7-preview");

  byId("gm-st-place-init").click();
  let modal = await waitFor(() => doc.body.children.find(isPreview));
  assert.ok(modal);
  assert.match(modal.textContent, /新增地点簿\.占位地点\.描述 = 占位/);
  assert.match(modal.textContent, /第 2 楼/);
  assert.match(modal.textContent, /地点簿\.占位:路径不合法/, "丢掉的行写中文原因");
  assert.equal(byId("gm-st-place-init").disabled, true, "进行中按钮禁用");
  win.dispatchEvent(new CustomEvent("grudge:panel_closed"));
  await waitFor(() => !modal.isConnected);
  await settle();
  assert.deepEqual(cancels, ["tk占位"]);
  assert.deepEqual(commits, []);
  assert.match(byId("gm-st-board-place").textContent, /预览作废/);

  byId("gm-st-place-init").click();
  modal = await waitFor(() => doc.body.children.find(isPreview));
  buttonIn(modal, "确认写入").click();
  await waitFor(() => commits.length === 1);
  await settle();
  assert.deepEqual(commits, ["tk占位"]);
  assert.match(byId("gm-st-board-place").textContent, /已写入/);
  assert.equal(byId("gm-st-place-init").disabled, false);

  panel.classList.add("gm-hidden");
  byId("gm-st-place-init").click();
  await waitFor(() => cancels.length === 2);
  await settle();
  assert.equal(doc.body.children.find(isPreview), undefined, "面板关着不弹预览");
  assert.deepEqual(cancels, ["tk占位", "tk占位"]);
});

// ---------------------------------------------------------------- 卡C 正文尾面板

function legacyEditor({ ownSave = false } = {}) {
  const el = doc.createElement("div");
  el.id = "grudge-legacy-beautify-editor";
  const ta = doc.createElement("textarea");
  ta.id = "beautify-template-input";
  el.append(ta);
  if (ownSave) {
    const b = doc.createElement("button");
    b.id = "btn-save-beautify-card";
    el.append(b);
  }
  return { el, ta };
}

test("卡C:本卡改动点「保存到本卡」才写;选具体值只写那一项,继承的皮肤写 null 跟着全局默认走(毛病 26)", async () => {
  const env = makeEnv({ status: { panel: { default_mode: "both", default_skin: "ink" } }, cardExt: {} });
  const host = mount("grudge-floor-display-card");
  const { el: legacy } = legacyEditor();
  host.append(legacy);
  UI.initFloorDisplayCard(host, { legacyEditor: legacy });
  const card = byId("gm-st-c");
  assert.equal(host.getAttribute("data-grudge-card"), "floor-display");
  assert.ok(card.contains(legacy), "旧样式模板编辑器摆进卡C");
  assert.ok(legacy.closest("[data-instant]"), "没接合并保存:模板外面包 data-instant,输入不算卡C 的改动");
  assert.equal(byId("gm-st-floor-mode").value, "inherit");
  assert.equal(byId("gm-st-floor-skin").value, "inherit");
  assert.equal(byId("gm-st-floor-mode-global").disabled, true, "跟随全局默认时没什么可设为默认");
  assert.equal(scopeOf("gm-st-floor-mode-row"), "本卡");
  assert.equal(scopeOf("gm-st-floor-expand-row"), "全局");
  assert.equal(byId("gm-st-floor-mode").hasAttribute("data-instant"), false, "本卡的控件不是即时生效");
  assert.equal(byId("gm-st-floor-expand").hasAttribute("data-instant"), true, "面板行为即时生效");

  change(byId("gm-st-floor-mode"), "panel");
  assert.equal(env.writes.length, 0, "选了不立即写卡");
  assert.equal(isDirty(), true);
  assert.equal(byId("gm-st-floor-mode-global").disabled, false);
  byId("gm-st-floor-save").click();
  await settle();
  assert.deepEqual(env.writes.at(-1), {
    avatar: AVATAR,
    key: "grudge_panel_settings",
    value: { v: 1, mode: "panel", skin: null, custom_css: "", classic_raw_paths: [] },
  });
  assert.equal(isDirty(), false);
  assert.match(byId("gm-st-floor-status").textContent, /已保存到本卡/);
  assert.equal(byId("gm-st-floor-mode").value, "panel");

  // 改全局默认皮肤:这张卡没指定皮肤,跟着变
  S.setGlobalPanel({ default_skin: "paper" });
  assert.equal(S.getPanelSettings().skin, "paper");
  assert.equal(S.getPanelSettings().mode, "panel");
  assert.match(byId("gm-st-floor-skin").textContent, /跟随全局默认\(现在是:素笺浅色\)/);

  // 显示方式改回跟随全局默认:卡上写 null,之后改全局默认这张卡跟着变
  change(byId("gm-st-floor-mode"), "inherit");
  byId("gm-st-floor-save").click();
  await settle();
  assert.equal(env.serverExt().grudge_panel_settings.mode, null);
  S.setGlobalPanel({ default_mode: "legacy" });
  assert.equal(S.getPanelSettings().mode, "legacy");

  // 设为全局默认:马上改全局,不写卡
  const n = env.writes.length;
  change(byId("gm-st-floor-skin"), "neon");
  byId("gm-st-floor-skin-global").click();
  assert.equal(S.getGlobalPanel().default_skin, "neon");
  assert.equal(env.writes.length, n);
  assert.equal(isDirty(), true, "卡上的皮肤还没存");
  assert.equal(byId("gm-st-floor-skin").value, "neon", "重画后暂存的选择还在");
});

test("卡C:保存失败保留未保存标记与原因;宿主重建同一张卡暂存还在,换了卡作废(毛病 67)", async () => {
  const env = makeEnv({ cardExt: {}, cardExtB: { grudge_panel_settings: { v: 1, custom_css: "占位乙样式" } } });
  let host = mount("grudge-floor-display-card");
  UI.initFloorDisplayCard(host, {});
  const css = byId("gm-st-floor-css");
  css.value = "占位样式";
  css.dispatch("input");
  assert.equal(isDirty(), true);
  env.dropWrites = true;
  byId("gm-st-floor-save").click();
  await settle();
  assert.equal(isDirty(), true, "没存上:未保存标记留着");
  assert.match(byId("gm-st-floor-status").textContent, /没存上/);
  assert.ok(toasts.some(([lv]) => lv === "error"));
  assert.equal(byId("gm-st-floor-css").value, "占位样式");
  env.dropWrites = false;

  // 状态追踪页整块重画(新宿主):同一张卡的暂存放回
  host.remove();
  host = mount("grudge-floor-display-card");
  UI.initFloorDisplayCard(host, {});
  assert.equal(byId("gm-st-floor-css").value, "占位样式");
  assert.equal(isDirty(), true);

  // 换到另一张卡:暂存作废
  env.select("1");
  UI.initFloorDisplayCard(host, {});
  assert.equal(byId("gm-st-floor-css").value, "占位乙样式");
  assert.equal(isDirty(), false);
  assert.equal(byId("gm-st-floor-status").textContent, "", "上一张卡的保存提示不带过来");
  env.select("0");
  UI.initFloorDisplayCard(host, {});
  assert.equal(byId("gm-st-floor-css").value, "", "回到原来的卡:没保存的改动已作废");
});

test("卡C:关面板时选了「不保存」,暂存作废,再显示已保存的值", () => {
  makeEnv({ cardExt: { grudge_panel_settings: { v: 1, mode: "legacy" } } });
  const host = mount("grudge-floor-display-card");
  UI.initFloorDisplayCard(host, {});
  change(byId("gm-st-floor-mode"), "panel");
  assert.equal(isDirty(), true);
  // 外壳 closePanel:问过之后清掉所有未保存标记,再派发面板关闭
  byId("gm-st-c").classList.remove("is-dirty");
  win.dispatchEvent(new CustomEvent("grudge:panel_closed"));
  assert.equal(byId("gm-st-floor-mode").value, "legacy");
  assert.equal(isDirty(), false);
});

test("卡C 没选单个角色:两项全局默认即时生效,没存上时下拉退回实际值(毛病 53)", () => {
  const env = makeEnv({ status: { panel: { default_mode: "both" } }, characterId: null });
  const host = mount("grudge-floor-display-card");
  UI.initFloorDisplayCard(host, {});
  assert.ok(byId("gm-st-floor-nocard"));
  assert.equal(byId("gm-st-floor-save").disabled, true);
  assert.equal(byId("gm-st-floor-mode"), null, "没有本卡控件");
  change(byId("gm-st-floor-default-mode"), "panel");
  assert.equal(liveStatus(env).panel.default_mode, "panel");
  // 设置还没加载:写不进去,下拉退回实际存的值
  delete env.ctx.extensionSettings.grudge_memory_system;
  const skin = byId("gm-st-floor-default-skin");
  change(skin, "neon");
  assert.equal(skin.value, "ink");
  assert.match(byId("gm-st-floor-status").textContent, /退回原来的值/);
  const sw = byId("gm-st-floor-nsfw");
  change(sw, false);
  assert.equal(sw.checked, true, "开关也退回");
});

test("卡C 合并保存旧样式模板:模板改动算卡C 的改动,「保存到本卡」一起存;失败留着标记", async () => {
  const env = makeEnv({ cardExt: {} });
  const host = mount("grudge-floor-display-card");
  const { el: legacy, ta } = legacyEditor({ ownSave: true });
  host.append(legacy);
  const saves = [];
  let result = false;
  UI.initFloorDisplayCard(host, {
    legacyEditor: legacy,
    // 与 status.js 的 saveLegacyBeautify 同口径:写当前卡,返回是否写成(成败提示它自己弹)
    saveLegacyBeautify: async () => {
      saves.push(env.ctx.characterId);
      return result;
    },
  });
  assert.equal(legacy.closest("[data-instant]"), null, "合并保存时模板的输入算卡C 的改动");
  assert.ok(legacy.closest(".gm-v7-legacy-slot")?.classList.contains("is-merged"));
  assert.equal(byId("btn-save-beautify-card").style.display, "none", "模板自带的保存按钮并进卡C 的保存");
  assert.match(byId("gm-st-floor-classic").textContent, /旧样式模板/);
  ta.dispatch("input");
  assert.equal(isDirty(), true);
  byId("gm-st-floor-save").click();
  await settle();
  assert.deepEqual(saves, ["0"]);
  assert.equal(env.writes.length, 0, "显示方式这些没改,不写面板设置");
  assert.match(byId("gm-st-floor-status").textContent, /旧样式模板没存上/);
  assert.equal(isDirty(), true);
  result = true;
  byId("gm-st-floor-save").click();
  await settle();
  assert.equal(saves.length, 2);
  assert.equal(isDirty(), false);
  assert.match(byId("gm-st-floor-status").textContent, /已保存到本卡/);
  byId("gm-st-floor-save").click();
  await settle();
  assert.equal(saves.length, 2, "没有改动时不再存");
  assert.match(byId("gm-st-floor-status").textContent, /没有要保存的改动/);

  // 「暂存」按钮(程序改框里的字,不触发输入事件)也算改动
  const stash = doc.createElement("button");
  stash.id = "btn-beautify-confirm";
  legacy.append(stash);
  stash.click();
  assert.equal(isDirty(), true);
});

test("卡C 合并保存:status.js 给了 isLegacyBeautifyDirty 时也看它;没接合并时模板保存按钮留着", async () => {
  makeEnv({ cardExt: {} });
  const host = mount("grudge-floor-display-card");
  const { el: legacy, ta } = legacyEditor({ ownSave: true });
  host.append(legacy);
  let dirty = true;
  const saves = [];
  UI.initFloorDisplayCard(host, {
    legacyEditor: legacy,
    saveLegacyBeautify: async () => {
      saves.push(1);
      dirty = false;
      return true;
    },
    isLegacyBeautifyDirty: () => dirty,
  });
  assert.equal(isDirty(), true, "模板那边有没保存的改动,卡C 也标上");
  byId("gm-st-floor-save").click();
  await settle();
  assert.deepEqual(saves, [1]);
  assert.equal(isDirty(), false);
  // 编辑框里打了字还没「暂存」:status.js 那边不标未保存,这里看到了输入,照样一起存
  ta.dispatch("input");
  assert.equal(isDirty(), true);
  byId("gm-st-floor-save").click();
  await settle();
  assert.deepEqual(saves, [1, 1]);
  assert.equal(isDirty(), false);

  // 没给 saveLegacyBeautify:模板留着自己的保存按钮,外面包 data-instant
  host.remove();
  const host2 = mount("grudge-floor-display-card");
  const other = legacyEditor({ ownSave: true });
  UI.initFloorDisplayCard(host2, { legacyEditor: other.el });
  assert.ok(other.el.closest("[data-instant]"));
  assert.notEqual(other.el.querySelector("#btn-save-beautify-card").style.display, "none");
  assert.match(byId("gm-st-floor-classic").textContent, /有自己的「保存到本卡」/);

  // 编辑器本身是一张小卡(status.js 的写法)时不包 data-instant:kit 把它里面的改动标在它自己身上
  host2.remove();
  const host3 = mount("grudge-floor-display-card");
  const asCard = legacyEditor({ ownSave: true });
  asCard.el.className = "gm-card gm-st-sub gm-st-legacy";
  UI.initFloorDisplayCard(host3, { legacyEditor: asCard.el });
  assert.equal(asCard.el.closest("[data-instant]"), null);
  assert.ok(asCard.el.closest(".gm-v7-legacy-slot"));
});
