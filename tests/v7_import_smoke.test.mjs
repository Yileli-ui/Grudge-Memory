// 导入冒烟(设计 D0 一 6、D9 U12、D11 二 1):
//  1. 本期全部新文件在没有任何酒馆全局的 Node 里逐个 import:不新增全局、不注册定时器与监听器,
//     每个导出在导入完成后都已定义(导入环会让导出停在暂时性死区),静态导入图没有环;
//  2. 改过的旧文件在假酒馆里逐个 import(index.js 的重依赖由 tests/harness/index_hooks.mjs 换成替身):
//     能加载,不注册定时器与窗口监听;index.js 只在 $(document).ready 上登记入口;
//  3. status_logic 导出齐全时,面板宿主的接线自检 panelHostWiring() 各项为真(两种接法:
//     面板自己按需加载 status_logic;index.js 按名注入)。
// 只读,不写任何文件。运行:在扩展目录下 node --test tests/v7_import_smoke.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";

const EXT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(EXT, "scripts");
const rel = (p) => relative(EXT, p).split(sep).join("/");
const jsIn = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .sort()
    .map((f) => join(dir, f));

const NEW_FILES = [
  ...jsIn(join(SCRIPTS, "v7")),
  ...jsIn(join(SCRIPTS, "v7", "modules")),
  ...jsIn(join(SCRIPTS, "panel")),
  ...[
    "summary_parse.js",
    "reflection_prompts.js",
    "recent_goals.js",
    "gen_lifecycle.js",
    "status_countdown.js",
    "status_project.js",
    "goal_scan.js",
    "status_v7_settings.js",
    "status_v7_ui.js",
    "status_upgrade.js",
    "status_upgrade_logic.js",
  ].map((f) => join(SCRIPTS, f)),
];
const CHANGED_OLD = [
  "scripts/utils.js",
  "scripts/status_roots.js",
  "scripts/status_zod.js",
  "scripts/status_logic.js",
  "scripts/summary_logic.js",
  "scripts/think_engine.js",
  "scripts/interceptor.js",
  "scripts/status_gc_ui.js",
  "scripts/status.js",
  "index.js",
].map((p) => join(EXT, p));

// 导入期间的副作用探针:定时器、window 与 document 监听、酒馆事件监听
function spyImports() {
  const seen = { timers: [], listeners: [] };
  const saved = {};
  const wrap = (obj, key, record) => {
    if (!obj) return;
    const had = Object.hasOwn(obj, key);
    const orig = obj[key];
    saved[`${key}@${obj === globalThis ? "g" : "d"}`] = () => {
      if (had) obj[key] = orig;
      else delete obj[key];
    };
    obj[key] = (...a) => {
      record(a);
      return typeof orig === "function" ? orig.apply(obj, a) : undefined;
    };
  };
  wrap(globalThis, "setTimeout", (a) => seen.timers.push(["setTimeout", String(a[1] ?? "")]));
  wrap(globalThis, "setInterval", (a) => seen.timers.push(["setInterval", String(a[1] ?? "")]));
  wrap(globalThis, "addEventListener", (a) => seen.listeners.push(`window:${a[0]}`));
  if (globalThis.document) wrap(globalThis.document, "addEventListener", (a) => seen.listeners.push(`document:${a[0]}`));
  return {
    seen,
    restore() {
      for (const f of Object.values(saved)) f();
    },
  };
}

// 每个导出都能读到值(导入环会让导出停在暂时性死区)
function undefinedExports(ns) {
  const bad = [];
  for (const k of Object.keys(ns)) {
    try {
      if (ns[k] === undefined) bad.push(k);
    } catch (e) {
      bad.push(`${k}(TDZ)`);
    }
  }
  return bad;
}

// ------------------------------------------------------------------ 1. 新文件

test("新文件:没有酒馆全局时逐个 import,不新增全局、不注册定时器与监听器,导出齐全", async () => {
  assert.equal(globalThis.SillyTavern, undefined, "本用例必须在装假酒馆之前跑");
  assert.ok(NEW_FILES.length >= 40, `新文件清单:${NEW_FILES.length}`);
  const before = new Set(Reflect.ownKeys(globalThis));
  const spy = spyImports();
  const failures = [];
  try {
    for (const f of NEW_FILES) {
      try {
        const ns = await import(pathToFileURL(f).href);
        const bad = undefinedExports(ns);
        if (bad.length) failures.push(`${rel(f)} 导出未定义:${bad.join(",")}`);
        if (!Object.keys(ns).length) failures.push(`${rel(f)} 没有导出`);
      } catch (e) {
        failures.push(`${rel(f)} 导入失败:${String(e?.message || e).split("\n")[0]}`);
      }
    }
  } finally {
    spy.restore();
  }
  const added = Reflect.ownKeys(globalThis).filter((k) => !before.has(k)).map(String);
  assert.deepEqual(failures, []);
  assert.deepEqual(added, [], "导入期间新增了全局");
  assert.deepEqual(spy.seen.timers, [], "导入期间注册了定时器");
  assert.deepEqual(spy.seen.listeners, [], "导入期间注册了监听器");
});

test("新文件:静态导入图没有环", () => {
  const IMPORT_RE = /^\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gm;
  const EXPORT_FROM_RE = /^\s*export\s+[^'"]*?\s+from\s+["']([^"']+)["']/gm;
  const graph = new Map();
  const scan = (file) => {
    if (graph.has(file)) return;
    let src = "";
    try {
      src = readFileSync(file, "utf8");
    } catch {
      graph.set(file, []);
      return;
    }
    const deps = [];
    for (const re of [IMPORT_RE, EXPORT_FROM_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src))) if (m[1].startsWith(".")) deps.push(resolve(dirname(file), m[1]));
    }
    graph.set(file, deps);
    for (const d of deps) if (d.startsWith(EXT)) scan(d);
  };
  for (const f of NEW_FILES) scan(resolve(f));
  // 深度优先找回边
  const state = new Map();
  const cycles = [];
  const stack = [];
  const visit = (v) => {
    state.set(v, 1);
    stack.push(v);
    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (state.get(w) === 1) cycles.push([...stack.slice(stack.indexOf(w)), w].map(rel).join(" → "));
      else if (!state.has(w)) visit(w);
    }
    stack.pop();
    state.set(v, 2);
  };
  for (const v of graph.keys()) if (!state.has(v)) visit(v);
  assert.deepEqual(cycles, []);
});

// ------------------------------------------------------------------ 2. 改过的旧文件

const { installFakeSt } = await import("./harness/fake_st.mjs");
const { installFakeDom } = await import("./harness/fake_dom.mjs");
let env = null;
let dom = null;

test("改过的旧文件:假酒馆里逐个 import 成功,不注册定时器与窗口监听;index.js 只登记 ready 入口", async () => {
  register("./harness/index_hooks.mjs", import.meta.url);
  env = await installFakeSt({ pipeline: "v7", chatId: "CHAT_SMOKE", captureConsole: true });
  dom = installFakeDom(env);
  globalThis.jsyaml = {};
  const spy = spyImports();
  const failures = [];
  const readyBefore = dom.readyFns.length;
  try {
    for (const f of CHANGED_OLD) {
      try {
        const ns = await import(pathToFileURL(f).href);
        const bad = undefinedExports(ns);
        if (bad.length) failures.push(`${rel(f)} 导出未定义:${bad.join(",")}`);
      } catch (e) {
        failures.push(`${rel(f)} 导入失败:${String(e?.message || e).split("\n")[0]}`);
      }
    }
  } finally {
    spy.restore();
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(spy.seen.timers, [], "导入期间注册了定时器");
  assert.deepEqual(spy.seen.listeners, [], "导入期间注册了监听器");
  assert.equal(dom.readyFns.length - readyBefore, 1, "index.js 只登记一个 ready 入口");
  assert.equal(env.stEmits.length, 0, "导入期间没有派发酒馆事件");
  assert.equal(env.requests.length, 0, "导入期间没有请求");
});

test("status_logic 导出契约:各组按名取用的函数都在;死代码已删", async () => {
  const SL = await import("../scripts/status_logic.js");
  for (const n of [
    "resolveStatusPipeline",
    "loadV7",
    "getV7Runner",
    "getV7Commit",
    "getV7LoadError",
    "getFloorIo",
    "isFloorWriteBlocked",
    "getStatusBusyInfo",
    "registerEditing",
    "unregisterEditing",
    "setGcPending",
    "runLockedPreview",
    "triggerManualSync",
    "statusBodyFor",
    "getStatusBodyKey",
    "getEnabledStatusModules",
    "getActiveModules",
    "isBriefActive",
    "requestStatusCompletion",
    "captureStatusFloorIdentity",
    "discardStaleStatusResult",
    "getStatusMaxOutput",
    "getIncrementalChatContext",
    "shouldRequeueAfterStale",
    "throwIfStatusSyncAborted",
    "describeStatusApiFailure",
    "getThinkingLevel",
    "foldRetiredCharacters",
    "armStatusSync",
    "disarmStatusSync",
    "onStatusChatChanged",
    "onStatusMessageDeleted",
    "statusClsOpts",
    "configureStatusHost",
  ]) {
    assert.equal(typeof SL[n], "function", n);
  }
  assert.equal(SL.injectStatusToChat, undefined);
  assert.equal(SL.getRealtimeStatusVariables, undefined);
  // runner 与 commit 经动态 import 加载,共用同一个 commit 实例
  SL.configureStatusHost({ isChatSaving: env.isChatSaving });
  const [runner, commit] = await Promise.all([SL.getV7Runner(), SL.getV7Commit()]);
  assert.ok(runner && commit);
  assert.equal(runner.commit, commit);
  assert.equal(SL.getV7LoadError(), null);
  assert.equal(typeof SL.isFloorWriteBlocked(0, { mode: "latest" }).blocked, "boolean");
});

// ------------------------------------------------------------------ 3. 面板接线自检

test("panelHostWiring:面板自己按需加载 status_logic 时各项为真;按 index.js 的写法注入时各项同样为真", async () => {
  const SL = await import("../scripts/status_logic.js");
  const host = await import("../scripts/panel/panel_host.js");
  // 面板宿主初始化需要 document.body 与 MutationObserver(没有就跳过观察)
  const api = host.initPanelHost({});
  assert.ok(api, "有 document 时初始化");
  for (let i = 0; i < 50 && !host.panelHostWiring().getCommit; i++) await new Promise((r) => setImmediate(r));
  const auto = host.panelHostWiring();
  assert.deepEqual(Object.keys(auto).sort(), ["bodyKey", "bodyOf", "floorIo", "getBusyInfo", "getCommit", "getRunner", "isFloorWriteBlocked", "triggerManualSync"]);
  for (const [k, v] of Object.entries(auto)) assert.equal(v, true, `按需加载:${k}`);
  // index.js loadPanelHost 的注入写法
  const slFn = (n) => (typeof SL[n] === "function" ? SL[n] : undefined);
  const deps = {
    statusLogic: SL,
    isFloorWriteBlocked: slFn("isFloorWriteBlocked"),
    getBusyInfo: slFn("getStatusBusyInfo"),
    getStatusBodyKey: slFn("getStatusBodyKey"),
    triggerManualSync: slFn("triggerManualSync"),
    getRunner: slFn("getV7Runner"),
    getCommit: slFn("getV7Commit"),
    bodyOf: (text, idx) => SL.statusBodyFor(idx)(text),
    floorIo: SL.getFloorIo(),
  };
  host.initPanelHost(deps);
  for (const [k, v] of Object.entries(host.panelHostWiring())) assert.equal(v, true, `注入:${k}`);
  host.destroyAllHosts?.();
});
