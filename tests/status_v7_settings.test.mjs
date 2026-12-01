// v7 设置单键读写与写卡回读(scripts/status_v7_settings.js)单测,设计 D10 一 23 与 D9 U9;
// 另测卡升级向导的三段写卡序列(scripts/status_upgrade.js 的 performBackup、performUpgradeWrites、
// performRestore),它们只经本文件的写卡函数落盘。
// 假 context 按酒馆真实行为模拟:getContext() 每次返回新快照(characterId 是调用时刻的值,characters
// 是同一个会被原地重填的数组);writeExtensionField 按传入下标先改内存与 json_data、只在该下标此刻是
// 当前卡时同步 #character_json_data,再请求服务器,服务器按 src/util.js deepMerge 合并(对象逐键递归、
// 数组与标量整体替换、删不掉旧子键),失败时只打日志不抛错;/api/characters/get 返回服务器上的整卡,
// 读卡出错时回 200 加不带 data 与 avatar 的占位(processCharacter)。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/status_v7_settings.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../scripts/status_v7_settings.js";
import { checkUpgradePrompt, performBackup, performUpgradeWrites, performRestore, backupThenRestore } from "../scripts/status_upgrade.js";
import { planRestore } from "../scripts/status_upgrade_logic.js";
import { MODULE_ROOTS } from "../scripts/status_roots.js";

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// 与 src/util.js 的 deepMerge 同口径
function isObj(item) {
  return !!item && typeof item === "object" && !Array.isArray(item);
}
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

// ---- 全局假环境:窗口事件、事故上报、提示 ----
const incidents = [];
const events = [];
const toasts = [];
globalThis.$ = {
  ajax(o) {
    incidents.push(JSON.parse(o.data));
    return { fail() {} };
  },
};
const win = new EventTarget();
win.$ = globalThis.$;
globalThis.window = win;
for (const name of Object.values(S.EVENTS)) win.addEventListener(name, (e) => events.push({ name, detail: e.detail }));
globalThis.toastr = {
  warning: (t) => toasts.push(["warning", t]),
  error: (t) => toasts.push(["error", t]),
  success: (t) => toasts.push(["success", t]),
  info: (t) => toasts.push(["info", t]),
};

const AVATAR = "占位卡甲.png";
const AVATAR_B = "占位卡乙.png";
const AVATAR_C = "占位卡丙.png";

// 酒馆读卡出错时的占位返回(processCharacter 的 catch 分支)
const STUB_CARD = { date_added: 0, date_last_chat: 0, chat_size: 0 };
const RULES_PH = [{ role: "system", title: "占位标题", content: "占位规则" }];

const mkCard = (avatar, ext) => ({
  name: `名字${avatar}`,
  avatar,
  data: { extensions: clone(ext) },
  json_data: JSON.stringify({ name: `名字${avatar}`, data: { extensions: clone(ext) } }),
});

// 每条测试新装一套:status 为全局设置子树(null 表示设置尚未加载);cardExt 为内存与服务器共同的初值,
// serverExt 另给时服务器与内存不同(内存是旧的)
function makeEnv({ status = {}, cardExt = {}, serverExt = null, groupId = null, characterId = "0" } = {}) {
  incidents.length = 0;
  events.length = 0;
  toasts.length = 0;
  const env = {
    saves: 0,
    writes: [],
    fetches: [],
    dropWrites: false, // 服务器没存上(写请求失败只打日志,不抛错)
    readFail: false,
    writeThrows: false,
    stubReads: 0, // 接下来几次读卡返回占位
    onServerWrite: null, // (key, value, serverCard) → 改服务器存下的内容,模拟异常服务器
    onDuringWrite: null, // 写请求在途时(内存已改、服务器未存)执行一次
    onRead: null, // 读卡请求在途时执行一次
    server: new Map(),
    ta: { value: "" }, // #character_json_data
  };
  const cardA = mkCard(AVATAR, cardExt);
  const cardB = mkCard(AVATAR_B, {});
  env.server.set(AVATAR, { name: cardA.name, avatar: AVATAR, data: { extensions: clone(serverExt ?? cardExt) } });
  env.server.set(AVATAR_B, { name: cardB.name, avatar: AVATAR_B, data: { extensions: {} } });
  env.server.set(AVATAR_C, { name: `名字${AVATAR_C}`, avatar: AVATAR_C, data: { extensions: {} } });
  env.ctx = {
    extensionSettings: status === null ? {} : { grudge_memory_system: { status: clone(status) } },
    characters: [cardA, cardB],
    characterId,
    groupId,
    saveSettingsDebounced() {
      env.saves++;
    },
    getRequestHeaders() {
      return { "Content-Type": "application/json", "X-Placeholder": "占位" };
    },
    // 酒馆 extensions.js writeExtensionField 的行为:按传入下标先改内存与 json_data(该下标此刻是当前卡
    // 时同步编辑器表单),再请求服务器,失败只打日志
    async writeExtensionField(id, key, value) {
      if (env.writeThrows) throw new Error("占位异常");
      const ch = env.ctx.characters[id];
      env.writes.push({ id, avatar: ch.avatar, key, value: clone(value) });
      ch.data.extensions[key] = value;
      const j = JSON.parse(ch.json_data);
      j.data.extensions[key] = value;
      ch.json_data = JSON.stringify(j);
      if (Number(id) === Number(env.ctx.characterId)) env.ta.value = ch.json_data;
      await Promise.resolve();
      if (env.onDuringWrite) {
        const hook = env.onDuringWrite;
        env.onDuringWrite = null;
        hook();
      }
      if (env.dropWrites) return;
      const sc = env.server.get(ch.avatar);
      const merged = serverDeepMerge(sc, { data: { extensions: { [key]: clone(value) } } });
      if (env.onServerWrite) env.onServerWrite(key, value, merged);
      env.server.set(ch.avatar, merged);
    },
  };
  env.card = cardA;
  env.serverExt = () => env.server.get(AVATAR).data.extensions;
  // 酒馆切角色:改当前下标并把该卡的 json_data 填进编辑器表单
  env.select = (id) => {
    env.ctx.characterId = id;
    env.ta.value = env.ctx.characters[id]?.json_data ?? "";
  };
  // 酒馆重载角色列表:按服务器内容重建对象并原地重填同一个数组(下标随之移动),当前卡跟着移动
  env.reloadCharacters = (avatars) => {
    const curAvatar = env.ctx.characters[env.ctx.characterId]?.avatar;
    const fresh = avatars.map((a) => mkCard(a, env.server.get(a)?.data?.extensions ?? {}));
    env.ctx.characters.splice(0, env.ctx.characters.length, ...fresh);
    env.ctx.characterId = String(fresh.findIndex((c) => c.avatar === curAvatar));
  };
  env.byAvatar = (a) => env.ctx.characters.find((c) => c.avatar === a);
  env.select(characterId);
  globalThis.SillyTavern = { getContext: () => ({ ...env.ctx }) };
  globalThis.document = { getElementById: (id) => (id === "character_json_data" ? env.ta : null) };
  globalThis.fetch = async (url, opts) => {
    env.fetches.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    await Promise.resolve();
    if (env.onRead) {
      const hook = env.onRead;
      env.onRead = null;
      hook();
    }
    if (env.readFail) return { ok: false, status: 500, json: async () => ({}) };
    if (env.stubReads > 0) {
      env.stubReads--;
      return { ok: true, status: 200, json: async () => clone(STUB_CARD) };
    }
    const sc = env.server.get(JSON.parse(opts.body).avatar_url);
    if (!sc) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => clone(sc) };
  };
  S.setEnabledModulesReader(null);
  return env;
}

const liveStatus = (env) => env.ctx.extensionSettings.grudge_memory_system?.status;
const eventsOf = (name) => events.filter((e) => e.name === name);
const incidentsOf = (module) => incidents.filter((i) => i.module === module);

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof S.CardWriteError, String(e));
    assert.equal(e.code, code);
    return true;
  });
}

// ---- 全局键 ----

test("V7_OWNED_KEYS 恰为 D8 一 1 的七个全局键", () => {
  assert.deepEqual(
    [...S.V7_OWNED_KEYS].sort(),
    ["api_thinking", "brief_enabled", "enabled_modules", "module_config", "panel", "pipeline_default", "v7"].sort(),
  );
});

test("全局默认管线可写(2026-10-01 用户要求):只收 v6、v7;没设卡键的卡按它运行,设过的卡不受影响;不写任何角色卡", () => {
  const env = makeEnv({ status: { status_enabled: true } });
  // 没写过时按代码缺省 v6
  assert.equal(S.resolvePipelineInfo().source, "default");
  assert.equal(S.resolvePipeline(), "v6");
  assert.equal(S.setGlobal("pipeline_default", "占位"), false, "只收 v6、v7");
  assert.equal(Object.hasOwn(liveStatus(env), "pipeline_default"), false);
  assert.equal(env.saves, 0);

  assert.equal(S.setGlobal("pipeline_default", "v7"), true);
  assert.equal(liveStatus(env).pipeline_default, "v7");
  assert.equal(env.saves, 1);
  assert.ok(events.some((e) => e.name === S.EVENTS.statusSettings), "派发设置变化事件");
  assert.deepEqual(env.writes, [], "不写角色卡");
  assert.deepEqual(S.resolvePipelineInfo(), { pipeline: "v7", source: "global", hasCard: true, cardValue: null, globalValue: "v7" });
  assert.equal(S.isCardV7(), true);

  // 卡上单独设过 v6 的不受全局影响
  env.ctx.characters[0].data.extensions.grudge_status_pipeline = "v6";
  assert.equal(S.resolvePipeline(), "v6");
  delete env.ctx.characters[0].data.extensions.grudge_status_pipeline;

  assert.equal(S.setGlobal("pipeline_default", "v6"), true);
  assert.equal(S.resolvePipeline(), "v6");
  assert.equal(S.resolvePipelineInfo().source, "global");
});

test("升级提示按实际生效的管线判断:全局默认 v7 时没设管线的卡不提示;卡上单独设了 v6 的照常提示", () => {
  makeEnv({ status: { status_enabled: true, pipeline_default: "v7" }, cardExt: { grudge_prompt_config: RULES_PH } });
  assert.equal(checkUpgradePrompt({}), false);
  assert.equal(toasts.length, 0);
  makeEnv({ status: { status_enabled: true, pipeline_default: "v7" }, cardExt: { grudge_prompt_config: RULES_PH, grudge_status_pipeline: "v6" } });
  assert.equal(checkUpgradePrompt({}), true);
  assert.equal(toasts.at(-1)?.[0], "info");
});

test("setGlobal 只收 v7 设置键:按键校验归一后改实时对象、保存并派发事件", () => {
  const env = makeEnv({ status: { status_enabled: true, 占位旧键: "占位" } });
  assert.equal(S.setGlobal("status_enabled", false), false, "不是 v7 设置键");
  assert.equal(liveStatus(env).status_enabled, true);

  assert.equal(S.setGlobal("enabled_modules", ["近期目标", "占位模块", "势力簿", "近期目标"]), true);
  assert.deepEqual(liveStatus(env).enabled_modules, ["势力簿", "近期目标"], "只认 MODULE_ROOTS 且按其顺序");
  assert.equal(env.saves, 1);
  assert.deepEqual(eventsOf(S.EVENTS.statusSettings).at(-1).detail, { keys: ["enabled_modules"], scope: "global" });

  assert.equal(S.setGlobal("api_thinking", "占位档"), false);
  assert.equal(S.setGlobal("api_thinking", "max"), true);
  assert.equal(liveStatus(env).api_thinking, "max");

  assert.equal(S.setGlobal("brief_enabled", true), true);
  assert.equal(liveStatus(env).brief_enabled, true);
  assert.equal(S.setGlobal("brief_enabled", "占位"), true);
  assert.equal(liveStatus(env).brief_enabled, false, "非 true 一律按关");

  assert.equal(S.setGlobal("v7", { chara_sheet_mode: "占位" }), false);
  assert.equal(S.setGlobal("v7", { chara_sheet_mode: "code" }), true);
  assert.deepEqual(liveStatus(env).v7, { chara_sheet_mode: "code" });

  assert.equal(
    S.setGlobal("module_config", { 近期目标: { idle_inputs: 99, active_cap: "2", 占位参数: 1 }, 地点簿: { cap: 3 }, 占位模块: { cap: 9 } }),
    true,
  );
  assert.deepEqual(liveStatus(env).module_config, { 近期目标: { idle_inputs: 10, active_cap: 2 }, 地点簿: { cap: 8 } });

  assert.equal(S.setGlobal("panel", { default_mode: "占位", max_floors: 99, show_inherited: "占位", countdown_display: "inline" }), true);
  assert.deepEqual(liveStatus(env).panel, { default_mode: "both", max_floors: 40, show_inherited: false, countdown_display: "inline" });
  assert.ok(eventsOf(S.EVENTS.panelSettings).length >= 1, "写 panel 另派发面板设置事件");

  assert.equal(liveStatus(env).占位旧键, "占位", "其他键不动");
});

test("设置对象尚未加载时拒绝写入,不凭空建对象", () => {
  const env = makeEnv({ status: null });
  assert.equal(S.setGlobal("brief_enabled", true), false);
  assert.equal(Object.hasOwn(env.ctx.extensionSettings, "grudge_memory_system"), false);
  assert.equal(env.saves, 0);
  assert.ok(toasts.some(([lv]) => lv === "warning"), "提示用户");
  assert.equal(S.getGlobal("brief_enabled", "缺省占位"), "缺省占位");
});

test("getGlobal 返回副本,改它不影响实时设置", () => {
  const env = makeEnv({ status: { enabled_modules: ["地点簿"], panel: { expand: "collapsed" } } });
  const list = S.getGlobal("enabled_modules");
  list.push("势力簿");
  const panel = S.getGlobal("panel");
  panel.expand = "latest";
  assert.deepEqual(liveStatus(env).enabled_modules, ["地点簿"]);
  assert.equal(liveStatus(env).panel.expand, "collapsed");
  assert.equal(S.getGlobal("占位缺失键", 7), 7);
});

test("carryOwnedKeys:旧快照写回前补回实时的新键,其他键不动", () => {
  const env = makeEnv({ status: { status_enabled: true } });
  const snapshot = clone(liveStatus(env)); // status.js 手里的旧快照
  S.setGlobal("brief_enabled", true);
  S.setGlobal("enabled_modules", ["地点簿"]);
  snapshot.status_enabled = false; // 旧快照上用户改了别的键
  snapshot.brief_enabled = false; // 旧值
  const out = S.carryOwnedKeys(snapshot);
  assert.equal(out, snapshot);
  assert.equal(out.brief_enabled, true);
  assert.deepEqual(out.enabled_modules, ["地点簿"]);
  assert.equal(out.status_enabled, false, "非 v7 键保持快照上的值");
  assert.equal(Object.hasOwn(out, "panel"), false, "实时对象没有的键不补");
});

// ---- 派生读取 ----

test("resolvePipelineInfo:卡值 > 全局默认 > 代码缺省;群聊与无角色取全局默认", () => {
  makeEnv({ cardExt: { grudge_status_pipeline: "v7" } });
  assert.deepEqual(S.resolvePipelineInfo(), { pipeline: "v7", source: "card", hasCard: true, cardValue: "v7", globalValue: "v6" });
  assert.equal(S.isCardV7(), true);

  makeEnv({ cardExt: { grudge_status_pipeline: "占位" } });
  assert.equal(S.resolvePipeline(), "v6", "卡上非法值不算");
  assert.equal(S.resolvePipelineInfo().source, "default");

  makeEnv({ status: { pipeline_default: "v7" }, cardExt: {} });
  assert.equal(S.resolvePipelineInfo().source, "global", "卡上没设时按全局默认");
  assert.equal(S.resolvePipeline(), "v7");

  makeEnv({ cardExt: { grudge_status_pipeline: "v7" }, groupId: "占位群" });
  assert.equal(S.resolvePipeline(), "v6");
  assert.equal(S.resolvePipelineInfo().hasCard, false);

  makeEnv({ cardExt: { grudge_status_pipeline: "v7" }, characterId: null });
  assert.equal(S.resolvePipeline(), "v6");
});

test("缺省开关(2026-10-01 用户定):设置里没有键时地点簿、势力簿与每轮概览开,近期目标关;设置里有键以设置为准;v6 卡恒为空", () => {
  makeEnv({ status: { status_enabled: true }, cardExt: { grudge_status_pipeline: "v7" } });
  assert.deepEqual(S.getEnabledModules(), ["势力簿", "地点簿"]);
  assert.deepEqual(S.getActiveModules(), ["势力簿", "地点簿"]);
  assert.equal(S.isBriefEnabledSetting(), true);
  assert.equal(S.isBriefActive(), true);

  makeEnv({ status: { status_enabled: true, enabled_modules: [], brief_enabled: false }, cardExt: { grudge_status_pipeline: "v7" } });
  assert.deepEqual(S.getActiveModules(), [], "设置里明确为空就不开");
  assert.equal(S.isBriefActive(), false);

  makeEnv({ status: { status_enabled: true }, cardExt: { grudge_status_pipeline: "v6" } });
  assert.deepEqual(S.getActiveModules(), [], "v6 卡上恒为空");
  assert.equal(S.isBriefActive(), false);
});

test("getActiveModules = 启用清单 ∩ 本卡为 v7;isBriefActive 同理;注入的读取器为唯一来源", () => {
  makeEnv({ status: { enabled_modules: ["近期目标", "地点簿"], brief_enabled: true }, cardExt: { grudge_status_pipeline: "v6" } });
  assert.deepEqual(S.getEnabledModules(), ["地点簿", "近期目标"]);
  assert.deepEqual(S.getActiveModules(), [], "v6 卡上恒为空");
  assert.equal(S.isBriefActive(), false);

  makeEnv({ status: { enabled_modules: ["近期目标", "地点簿"], brief_enabled: true }, cardExt: { grudge_status_pipeline: "v7" } });
  assert.deepEqual(S.getActiveModules(), ["地点簿", "近期目标"]);
  assert.equal(S.isBriefActive(), true);
  S.setEnabledModulesReader(() => ["势力簿", "占位"]);
  assert.deepEqual(S.getActiveModules(), ["势力簿"]);
  S.setEnabledModulesReader(() => {
    throw new Error("占位");
  });
  assert.deepEqual(S.getActiveModules(), [], "读取器出错按未启用");
  S.setEnabledModulesReader(null);

  makeEnv({ status: { brief_enabled: "占位" }, cardExt: { grudge_status_pipeline: "v7" } });
  assert.equal(S.isBriefActive(), false, "只认 true");
});

test("getModuleParams:按 D1 四钳制,缺失与非法取缺省,硬顶为软上限两倍", () => {
  makeEnv({ status: { module_config: { 近期目标: { idle_inputs: 0, active_cap: "占位" }, 地点簿: { cap: 41 }, 势力簿: { soft_cap: "12" } } } });
  assert.deepEqual(S.getModuleParams(), {
    近期目标: { idle_inputs: 1, active_cap: 5 },
    地点簿: { cap: 40 },
    势力簿: { soft_cap: 12, hard_cap: 24 },
  });
  makeEnv({});
  assert.deepEqual(S.getModuleParams(), {
    近期目标: { idle_inputs: 3, active_cap: 5 },
    地点簿: { cap: 20 },
    势力簿: { soft_cap: 8, hard_cap: 16 },
  });
});

test("getPanelSettings:卡 > 全局 > 代码缺省,标出来源;非法取值回落", () => {
  makeEnv({});
  const d = S.getPanelSettings();
  assert.equal(d.mode, "both");
  assert.equal(d.skin, "ink");
  assert.equal(d.expand, "latest");
  assert.equal(d.max_floors, 20);
  assert.equal(d.nsfw_collapsed, true);
  assert.equal(d.countdown_display, "both");
  assert.equal(d.auto_lock_on_edit, false);
  assert.deepEqual(d.source, { mode: "code", skin: "code" });

  makeEnv({ status: { panel: { default_mode: "panel", default_skin: "paper", max_floors: 2, reduce_motion: "占位" } } });
  const g = S.getPanelSettings();
  assert.equal(g.mode, "panel");
  assert.equal(g.skin, "paper");
  assert.equal(g.max_floors, 5);
  assert.equal(g.reduce_motion, "auto");
  assert.deepEqual(g.source, { mode: "global", skin: "global" });

  makeEnv({
    status: { panel: { default_mode: "panel", default_skin: "paper" } },
    cardExt: { grudge_panel_settings: { v: 1, mode: "legacy", skin: "占位", custom_css: "占位样式", classic_raw_paths: ["世界.占位", " ", 3] } },
  });
  const c = S.getPanelSettings();
  assert.equal(c.mode, "legacy");
  assert.equal(c.skin, "paper", "卡上皮肤非法时回落到全局");
  assert.equal(c.custom_css, "占位样式");
  assert.deepEqual(c.classic_raw_paths, ["世界.占位"]);
  assert.deepEqual(c.source, { mode: "card", skin: "global" });
  assert.equal(S.getPanelMode(), "legacy");
});

test("getCharaSheetModeInfo:卡 > 全局 > 代码 model", () => {
  makeEnv({});
  assert.deepEqual(S.getCharaSheetModeInfo(), { mode: "model", source: "code" });
  makeEnv({ status: { v7: { chara_sheet_mode: "code" } } });
  assert.deepEqual(S.getCharaSheetModeInfo(), { mode: "code", source: "global" });
  makeEnv({ status: { v7: { chara_sheet_mode: "code" } }, cardExt: { grudge_module_config: { v: 1, chara_sheet_mode: "model" } } });
  assert.deepEqual(S.getCharaSheetModeInfo(), { mode: "model", source: "card" });
  makeEnv({ cardExt: { grudge_module_config: { v: 1, chara_sheet_mode: null } } });
  assert.equal(S.getCharaSheetMode(), "model", "卡上为 null 表示跟随全局");
  assert.equal(S.getThinkingLevelSetting(), "off");
});

test("getGlobalV7Config 与 getCardModuleConfig 返回副本", () => {
  const env = makeEnv({ status: { brief_enabled: true, status_enabled: true, v7: { chara_sheet_mode: "code" } }, cardExt: { grudge_module_config: { v: 1 } } });
  const g = S.getGlobalV7Config();
  assert.deepEqual(g, { brief_enabled: true, v7: { chara_sheet_mode: "code" } });
  g.v7.chara_sheet_mode = "model";
  assert.equal(liveStatus(env).v7.chara_sheet_mode, "code");
  const cfg = S.getCardModuleConfig();
  cfg.v = 9;
  assert.equal(env.card.data.extensions.grudge_module_config.v, 1);
});

// ---- 写卡与回读 ----

test("writeCardKey:回读子集核对,服务器多出的旧子键不算不一致", async () => {
  const env = makeEnv({
    cardExt: { grudge_module_config: { v: 1, 占位旧子键: "占位", field_notes: [{ root: "世界", field: "百科", sub: null, text: "占位旧" }] } },
  });
  const next = { v: 1, based_on: "registry@占位", jailbreak: null, field_notes: [], extra_rules: [{ title: "", content: "占位" }] };
  const res = await S.writeCardKey("grudge_module_config", next);
  assert.equal(res.ok, true);
  assert.equal(res.serverValue.占位旧子键, "占位", "服务器合并删不掉旧子键");
  assert.deepEqual(res.serverValue.field_notes, [], "数组整体替换");
  assert.equal(res.serverValue.jailbreak, null, "null 原样落盘");
  assert.deepEqual(env.writes.map((w) => w.key), ["grudge_module_config"]);
  assert.deepEqual(env.writes[0].value, next);
  const read = env.fetches.at(-1);
  assert.equal(read.url, "/api/characters/get");
  assert.deepEqual(read.body, { avatar_url: AVATAR });
  assert.equal(read.headers["X-Placeholder"], "占位", "用酒馆的请求头");
  assert.deepEqual(eventsOf(S.EVENTS.statusSettings).at(-1).detail, { keys: ["grudge_module_config"], scope: "card" });
  assert.equal(incidents.length, 0);
});

test("writeCardKey:服务器没存上(假成功)时抛 unverified、上报,并把内存与 json_data 改回服务器值", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  env.dropWrites = true;
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7"), "unverified");
  const inc = incidentsOf("card_write_unverified");
  assert.equal(inc.length, 1);
  assert.equal(inc[0].reason, "mismatch");
  assert.equal(inc[0].extra.key, "grudge_status_pipeline");
  assert.equal(env.serverExt().grudge_status_pipeline, "v6");
  assert.equal(env.card.data.extensions.grudge_status_pipeline, "v6", "内存不留没落盘的新值");
  assert.equal(JSON.parse(env.card.json_data).data.extensions.grudge_status_pipeline, "v6");
  assert.equal(S.resolvePipeline(), "v6");
  assert.equal(eventsOf(S.EVENTS.statusSettings).length, 0, "失败不派发设置事件");
});

test("writeCardKey:服务器上原本没有这个键且没存上时,内存里的新键也撤掉", async () => {
  const env = makeEnv({ cardExt: {} });
  env.dropWrites = true;
  await rejectsCode(S.writeCardKey("grudge_module_config", { v: 1 }), "unverified");
  assert.equal(Object.hasOwn(env.card.data.extensions, "grudge_module_config"), false);
  assert.equal(Object.hasOwn(JSON.parse(env.card.json_data).data.extensions, "grudge_module_config"), false);
});

test("writeCardKey:数组整体比较,服务器上的数组与写入不同即不一致", async () => {
  const env = makeEnv({ cardExt: { grudge_panel_settings: { v: 1, classic_raw_paths: ["世界.占位"] } } });
  env.onServerWrite = (key, _value, sc) => {
    sc.data.extensions[key].classic_raw_paths = [...sc.data.extensions[key].classic_raw_paths, "占位多余项"];
  };
  await rejectsCode(
    S.writeCardKey("grudge_panel_settings", { v: 1, mode: "panel", skin: "theme", custom_css: "", classic_raw_paths: ["世界.占位"] }),
    "unverified",
  );
  assert.equal(incidentsOf("card_write_unverified").length, 1);
});

test("writeCardKey:取值不合规、群聊、钉住的卡已切换时拒写,不发任何请求", async () => {
  let env = makeEnv({});
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "占位"), "invalid_value");
  await rejectsCode(S.writeCardKey("grudge_module_config", ["占位"]), "invalid_value");
  await rejectsCode(S.writeCardKey("grudge_v6_backup", null), "invalid_value");
  assert.equal(env.writes.length, 0);

  env = makeEnv({ groupId: "占位群" });
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7"), "group_chat");
  assert.equal(env.writes.length, 0);

  env = makeEnv({});
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7", { avatar: AVATAR_B }), "card_changed");
  assert.equal(env.writes.length, 0);
  assert.equal(env.fetches.length, 0);

  env = makeEnv({ characterId: null });
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7"), "no_card");
});

test("writeCardKey:回读失败抛 read_failed 并上报,内存不按猜测改(留着要写的值,不删键)", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  env.readFail = true;
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7"), "read_failed");
  assert.equal(incidentsOf("card_write_unverified")[0].reason, "readback_failed");
  assert.equal(env.card.data.extensions.grudge_status_pipeline, "v7");
  assert.equal(JSON.parse(env.card.json_data).data.extensions.grudge_status_pipeline, "v7");
  assert.equal(eventsOf(S.EVENTS.statusSettings).length, 0, "失败不派发设置事件");
});

test("读卡拿到酒馆的出错占位或别的卡:按回读失败处理,不当成卡上什么都没有", async () => {
  // 写入其实成功、回读拿到占位:内存与 json_data 里的键都不能被删
  let env = makeEnv({ cardExt: { grudge_status_pipeline: "v7", grudge_prompt_config: RULES_PH } });
  env.stubReads = 1;
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v6"), "read_failed");
  assert.equal(env.serverExt().grudge_status_pipeline, "v6");
  assert.equal(env.card.data.extensions.grudge_status_pipeline, "v6");
  assert.equal(JSON.parse(env.card.json_data).data.extensions.grudge_status_pipeline, "v6");
  assert.deepEqual(env.card.data.extensions.grudge_prompt_config, RULES_PH, "其他键不动");

  // 直接读:占位与头像不符都抛 read_failed
  env = makeEnv({ cardExt: { grudge_status_pipeline: "v7" } });
  env.stubReads = 1;
  await rejectsCode(S.readCardKeyFromServer("grudge_status_pipeline"), "read_failed");
  env.server.set(AVATAR, { avatar: AVATAR_B, data: { extensions: { grudge_status_pipeline: "v6" } } });
  await rejectsCode(S.readCardExtensionsFromServer({ avatar: AVATAR }), "read_failed");
  // data 在但没有 extensions:按空扩展处理
  env.server.set(AVATAR, { avatar: AVATAR, data: {} });
  assert.deepEqual(await S.readCardExtensionsFromServer({ avatar: AVATAR }), {});
});

test("writeCardBackup:回读拿到占位时抛 read_failed,内存与 json_data 里的备份一个子键也不少", async () => {
  const oldBackup = {
    "20260101-000000": { taken_at: "占位一", keys: {} },
    "20260201-000000": { taken_at: "占位二", keys: {} },
  };
  const env = makeEnv({ cardExt: { grudge_v6_backup: oldBackup, grudge_status_pipeline: "v6" } });
  // 第一次读(取现值)正常;写入落盘之后的回读拿到占位
  env.onServerWrite = (key) => {
    if (key === "grudge_v6_backup") env.stubReads = 1;
  };
  await rejectsCode(S.writeCardBackup("20260929-010203", { taken_at: "占位三", keys: {} }), "read_failed");
  assert.equal(incidentsOf("card_write_unverified").at(-1).reason, "backup_readback_failed");
  const mem = env.card.data.extensions.grudge_v6_backup;
  const json = JSON.parse(env.card.json_data).data.extensions.grudge_v6_backup;
  for (const ts of ["20260101-000000", "20260201-000000", "20260929-010203"]) {
    assert.ok(Object.hasOwn(mem, ts), `内存保留 ${ts}`);
    assert.ok(Object.hasOwn(json, ts), `json_data 保留 ${ts}`);
  }
  assert.equal(env.card.data.extensions.grudge_status_pipeline, "v6");
  assert.equal(Object.keys(env.serverExt().grudge_v6_backup).length, 3, "服务器上也是三份");
});

test("performBackup:第一次取整卡拿到占位时停止,不生成空备份", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES_PH, grudge_gc_prompts: [{ content: "占位" }] } });
  env.stubReads = 1;
  await rejectsCode(performBackup({ avatar: AVATAR }), "read_failed");
  assert.equal(env.writes.length, 0);
  assert.equal(env.serverExt().grudge_v6_backup, undefined);
});

// ---- 写入途中切卡、重载角色列表(内存还原与备份都按头像钉在原卡上)----

test("writeCardKey:写入途中切到别的卡且服务器没存上:只还原原卡,不动当前卡的编辑器表单", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v7", grudge_prompt_config: RULES_PH } });
  const cardB = env.ctx.characters[1];
  cardB.data.extensions.grudge_prompt_config = [{ content: "占位乙规则" }];
  cardB.json_data = JSON.stringify({ name: cardB.name, data: { extensions: { grudge_prompt_config: [{ content: "占位乙规则" }] } } });
  env.dropWrites = true;
  env.onDuringWrite = () => env.select("1");
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v6", { avatar: AVATAR }), "unverified");
  // 编辑器表单属于乙卡,仍是乙卡自己的 json_data
  const form = JSON.parse(env.ta.value);
  assert.equal(form.name, cardB.name);
  assert.deepEqual(form.data.extensions.grudge_prompt_config, [{ content: "占位乙规则" }]);
  assert.equal(form.data.extensions.grudge_status_pipeline, undefined);
  // 甲卡内存改回服务器上的真实值,乙卡内存不受影响
  assert.equal(env.card.data.extensions.grudge_status_pipeline, "v7");
  assert.equal(JSON.parse(env.card.json_data).data.extensions.grudge_status_pipeline, "v7");
  assert.equal(cardB.data.extensions.grudge_status_pipeline, undefined);
});

test("writeCardKey:写入途中角色列表重载、下标整体后移:按头像还原原卡,排到前面的新卡不受影响", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v7" } });
  env.dropWrites = true;
  env.onDuringWrite = () => env.reloadCharacters([AVATAR_C, AVATAR, AVATAR_B]);
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v6", { avatar: AVATAR }), "unverified");
  assert.equal(env.byAvatar(AVATAR_C).data.extensions.grudge_status_pipeline, undefined, "丙卡没被写进甲的键");
  assert.equal(JSON.parse(env.byAvatar(AVATAR_C).json_data).data.extensions.grudge_status_pipeline, undefined);
  assert.equal(env.byAvatar(AVATAR).data.extensions.grudge_status_pipeline, "v7");
  assert.equal(env.ctx.characterId, "1", "当前卡仍是甲(新下标)");
  assert.equal(JSON.parse(env.ta.value).name, `名字${AVATAR}`, "表单仍是甲卡");
  assert.equal(env.server.get(AVATAR_C).data.extensions.grudge_status_pipeline, undefined);
});

test("writeCardBackup:取现值期间角色列表重载,备份按头像写回原卡", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES_PH } });
  env.onRead = () => env.reloadCharacters([AVATAR_C, AVATAR, AVATAR_B]);
  const res = await S.writeCardBackup("20260929-120000", { taken_at: "占位", keys: { grudge_prompt_config: RULES_PH } }, { avatar: AVATAR });
  assert.equal(res.ok, true);
  assert.deepEqual(env.writes.map((w) => w.avatar), [AVATAR]);
  assert.ok(env.serverExt().grudge_v6_backup?.["20260929-120000"], "备份落在甲卡");
  assert.equal(env.server.get(AVATAR_C).data.extensions.grudge_v6_backup, undefined, "丙卡没有被写入备份");
  assert.equal(env.byAvatar(AVATAR_C).data.extensions.grudge_v6_backup, undefined);
});

test("writeCardBackup:取现值期间切到别的卡时拒写 card_changed", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES_PH } });
  env.onRead = () => env.select("1");
  await rejectsCode(S.writeCardBackup("20260929-120000", { taken_at: "占位", keys: {} }, { avatar: AVATAR }), "card_changed");
  assert.equal(env.writes.length, 0);
  assert.equal(env.server.get(AVATAR_B).data.extensions.grudge_v6_backup, undefined);
});

test("writeCardKey:writeExtensionField 抛错时 write_failed;verify:false 不回读", async () => {
  let env = makeEnv({});
  env.writeThrows = true;
  await rejectsCode(S.writeCardKey("grudge_status_pipeline", "v7"), "write_failed");
  assert.equal(incidentsOf("card_write_unverified")[0].reason, "write_threw");

  env = makeEnv({});
  const res = await S.writeCardKey("grudge_status_pipeline", "v7", { verify: false });
  assert.equal(res.ok, true);
  assert.equal(env.fetches.length, 0);
});

test("writeCardKey:写面板键派发面板设置事件,emit:false 不派发", async () => {
  makeEnv({});
  await S.writeCardKey("grudge_panel_settings", { v: 1, mode: "panel", skin: "neon", custom_css: "", classic_raw_paths: [] });
  const ev = eventsOf(S.EVENTS.panelSettings).at(-1);
  assert.equal(ev.detail.scope, "card");
  assert.deepEqual(ev.detail.keys.sort(), ["classic_raw_paths", "custom_css", "mode", "skin", "v"].sort());
  events.length = 0;
  await S.writeCardKey("grudge_status_pipeline", "v7", { emit: false });
  assert.equal(events.length, 0);
});

test("writeCardPanelSettings:只合并卡上自己的值,继承来的全局皮肤不写进卡,不认识的值保留卡上原值(毛病 26)", async () => {
  const env = makeEnv({ status: { panel: { default_skin: "paper" } }, cardExt: { grudge_panel_settings: { v: 1, mode: "legacy" } } });
  await S.writeCardPanelSettings({ classic_raw_paths: [" 世界.占位 ", "", 5], mode: "占位" });
  const w = env.writes.at(-1);
  assert.equal(w.key, "grudge_panel_settings");
  assert.deepEqual(w.value, { v: 1, mode: "legacy", custom_css: "", classic_raw_paths: ["世界.占位"] });
  assert.equal(Object.hasOwn(w.value, "skin"), false, "卡上没设过皮肤:不写,继续跟随全局默认");
  await S.writeCardPanelSettings({ skin: "paper" });
  assert.deepEqual(env.writes.at(-1).value, { v: 1, mode: "legacy", skin: "paper", custom_css: "", classic_raw_paths: ["世界.占位"] }, "第二次只改皮肤:卡上已存的路径保留");
});

test("setGlobalPanel:与现值合并,派发两种设置事件", () => {
  const env = makeEnv({ status: { panel: { expand: "collapsed", max_floors: 12 } } });
  assert.equal(S.setGlobalPanel({ default_mode: "panel" }), true);
  assert.deepEqual(liveStatus(env).panel, { expand: "collapsed", max_floors: 12, default_mode: "panel" });
  assert.deepEqual(eventsOf(S.EVENTS.statusSettings).at(-1).detail, { keys: ["panel"], scope: "global" });
  assert.deepEqual(eventsOf(S.EVENTS.panelSettings).at(-1).detail, { scope: "global", keys: ["default_mode"] });
  assert.equal(S.getGlobalPanel().default_mode, "panel");
});

// ---- 备份 ----

test("writeCardBackup:以服务器现值合并,旧时间戳子键全部保留,内存、json_data 与服务器一致", async () => {
  const oldBackup = { "20260101-000000": { taken_at: "占位一", keys: { grudge_status_pipeline: "v6" } } };
  // 内存里还没有备份键(内存是旧的),服务器上已有一份
  const env = makeEnv({ cardExt: {}, serverExt: { grudge_v6_backup: oldBackup } });
  const entry = { taken_at: "占位二", ext_version: "1.5.0", keys: { grudge_status_pipeline: "v6" } };
  const res = await S.writeCardBackup("20260929-010203", entry);
  assert.equal(res.ok, true);
  assert.equal(res.ts, "20260929-010203");
  const server = env.serverExt().grudge_v6_backup;
  assert.deepEqual(Object.keys(server).sort(), ["20260101-000000", "20260929-010203"]);
  assert.deepEqual(server["20260929-010203"], entry);
  assert.deepEqual(server["20260101-000000"], oldBackup["20260101-000000"]);
  assert.deepEqual(env.card.data.extensions.grudge_v6_backup, server, "内存与服务器一致");
  assert.deepEqual(JSON.parse(env.card.json_data).data.extensions.grudge_v6_backup, server, "json_data 与服务器一致");
  assert.equal(env.writes.length, 1);
  assert.equal(env.writes[0].key, "grudge_v6_backup");
  assert.deepEqual(Object.keys(env.writes[0].value).sort(), Object.keys(server).sort(), "整体写出完整对象");
});

test("writeCardBackup:同一时间戳已存在时加序号,不覆盖旧备份", async () => {
  const oldBackup = { "20260929-010203": { taken_at: "占位一", keys: {} } };
  const env = makeEnv({ cardExt: { grudge_v6_backup: oldBackup } });
  const res = await S.writeCardBackup("20260929-010203", { taken_at: "占位二", keys: {} });
  assert.equal(res.ts, "20260929-010203-2");
  const server = env.serverExt().grudge_v6_backup;
  assert.equal(server["20260929-010203"].taken_at, "占位一");
  assert.equal(server["20260929-010203-2"].taken_at, "占位二");
  const again = await S.writeCardBackup("20260929-010203", { taken_at: "占位三", keys: {} });
  assert.equal(again.ts, "20260929-010203-3");
  assert.equal(Object.keys(env.serverExt().grudge_v6_backup).length, 3);
});

test("writeCardBackup:服务器丢了旧子键或没存上新子键时抛 unverified 并上报", async () => {
  const oldBackup = { "20260101-000000": { taken_at: "占位一", keys: {} } };
  let env = makeEnv({ cardExt: { grudge_v6_backup: oldBackup } });
  env.onServerWrite = (key, _v, sc) => {
    if (key === "grudge_v6_backup") delete sc.data.extensions[key]["20260101-000000"];
  };
  await assert.rejects(S.writeCardBackup("20260929-010203", { taken_at: "占位二", keys: {} }), (e) => {
    assert.equal(e.code, "unverified");
    assert.deepEqual(e.detail.lost, ["20260101-000000"]);
    return true;
  });
  const inc = incidentsOf("card_write_unverified");
  assert.equal(inc.at(-1).reason, "backup_mismatch");

  env = makeEnv({ cardExt: { grudge_v6_backup: oldBackup } });
  env.dropWrites = true;
  await rejectsCode(S.writeCardBackup("20260929-010203", { taken_at: "占位二", keys: {} }), "unverified");
  assert.deepEqual(Object.keys(env.serverExt().grudge_v6_backup), ["20260101-000000"]);
  // 备份键只增不删:内存与 json_data 只并入服务器上的子键,不缩减
  const mem = env.card.data.extensions.grudge_v6_backup;
  assert.ok(Object.hasOwn(mem, "20260101-000000"), "内存保留服务器上的旧备份");
  assert.ok(Object.hasOwn(JSON.parse(env.card.json_data).data.extensions.grudge_v6_backup, "20260101-000000"));
});

test("writeCardBackup:服务器上的备份比内存多时,内存按服务器补齐", async () => {
  const serverBackup = {
    "20260101-000000": { taken_at: "占位一", keys: {} },
    "20260201-000000": { taken_at: "占位二", keys: {} },
  };
  const env = makeEnv({ cardExt: {}, serverExt: { grudge_v6_backup: serverBackup } });
  // 写入被服务器吞掉新子键
  env.onServerWrite = (key, _v, sc) => {
    if (key === "grudge_v6_backup") sc.data.extensions[key] = clone(serverBackup);
  };
  await rejectsCode(S.writeCardBackup("20260929-010203", { taken_at: "占位三", keys: {} }), "unverified");
  const mem = env.card.data.extensions.grudge_v6_backup;
  assert.ok(Object.hasOwn(mem, "20260101-000000") && Object.hasOwn(mem, "20260201-000000"));
});

test("writeCardBackup:先读服务器失败时不写;备份对象不合规时拒绝", async () => {
  let env = makeEnv({});
  env.readFail = true;
  await rejectsCode(S.writeCardBackup("20260929-010203", { keys: {} }), "read_failed");
  assert.equal(env.writes.length, 0);
  assert.equal(incidentsOf("card_write_unverified")[0].reason, "backup_read_failed");
  env = makeEnv({});
  await rejectsCode(S.writeCardBackup("", { keys: {} }), "invalid_value");
  await rejectsCode(S.writeCardBackup("20260929-010203", null), "invalid_value");
  assert.equal(env.writes.length, 0);
});

test("readCardKeyFromServer:HTTP 失败抛 read_failed;没有卡时 no_card", async () => {
  let env = makeEnv({ cardExt: { grudge_status_pipeline: "v7" } });
  assert.equal(await S.readCardKeyFromServer("grudge_status_pipeline"), "v7");
  assert.equal(await S.readCardKeyFromServer("占位缺失键"), undefined);
  env.readFail = true;
  await rejectsCode(S.readCardKeyFromServer("grudge_status_pipeline"), "read_failed");
  env = makeEnv({ characterId: null });
  await rejectsCode(S.readCardKeyFromServer("grudge_status_pipeline"), "no_card");
});

// ---- 卡升级的三段写卡序列(status_upgrade.js)----

const RULES = [{ role: "system", title: "占位标题", content: "占位规则" }];

test("performBackup:备份对象取自服务器现值,管线缺失显式记 v6,只写 grudge_v6_backup", async () => {
  // 内存里的规则是旧的,服务器上的才是真值
  const env = makeEnv({
    cardExt: { grudge_prompt_config: [{ content: "占位旧内存" }] },
    serverExt: { grudge_prompt_config: RULES, grudge_gc_prompts: [{ content: "占位" }], 占位无关键: "占位" },
  });
  const now = new Date(2026, 8, 29, 1, 2, 3);
  const res = await performBackup({ avatar: AVATAR, now });
  assert.equal(res.ts, "20260929-010203");
  assert.deepEqual(env.writes.map((w) => w.key), ["grudge_v6_backup"]);
  const saved = env.serverExt().grudge_v6_backup["20260929-010203"];
  assert.equal(saved.ext_version, "1.5.0");
  assert.equal(saved.taken_at, now.toISOString());
  assert.deepEqual(saved.keys, {
    grudge_prompt_config: RULES,
    grudge_gc_prompts: [{ content: "占位" }],
    grudge_status_pipeline: "v6",
  });
  assert.deepEqual(env.serverExt().grudge_prompt_config, RULES, "旧键一字不改");
});

test("performUpgradeWrites:先写配置并回读,再写管线 v7;两键之外不动", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES, grudge_status_pipeline: "v6" } });
  const stages = [];
  const config = { v: 1, based_on: "registry@占位", field_notes: [], extra_rules: [] };
  const res = await performUpgradeWrites({ avatar: AVATAR, config, onStage: (k) => stages.push(k) });
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(env.writes.map((w) => w.key), ["grudge_module_config", "grudge_status_pipeline"], "管线键最后写");
  assert.deepEqual(stages, ["grudge_module_config", "grudge_status_pipeline"]);
  assert.equal(env.serverExt().grudge_status_pipeline, "v7");
  assert.deepEqual(env.serverExt().grudge_module_config, config);
  assert.deepEqual(env.serverExt().grudge_prompt_config, RULES);
  assert.equal(S.resolvePipeline(), "v7");
  // 回读次数与写入次数相同:每一步都核对
  assert.equal(env.fetches.length, 2);
});

test("performUpgradeWrites:配置回读不一致即停,管线键不写,卡仍为 v6", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES } });
  env.dropWrites = true;
  const res = await performUpgradeWrites({ avatar: AVATAR, config: { v: 1 } });
  assert.equal(res.ok, false);
  assert.equal(res.stage, "grudge_module_config");
  assert.equal(res.error.code, "unverified");
  assert.deepEqual(env.writes.map((w) => w.key), ["grudge_module_config"]);
  assert.equal(S.resolvePipeline(), "v6");
  assert.equal(env.serverExt().grudge_status_pipeline, undefined);
});

test("performUpgradeWrites:管线键回读失败时报管线阶段,配置已落盘,内存管线仍为 v6", async () => {
  const env = makeEnv({ cardExt: { grudge_prompt_config: RULES, grudge_status_pipeline: "v6" } });
  env.onServerWrite = (key, _v, sc) => {
    if (key === "grudge_status_pipeline") sc.data.extensions[key] = "v6";
  };
  const res = await performUpgradeWrites({ avatar: AVATAR, config: { v: 1 } });
  assert.equal(res.ok, false);
  assert.equal(res.stage, "grudge_status_pipeline");
  assert.deepEqual(env.serverExt().grudge_module_config, { v: 1 });
  assert.equal(env.serverExt().grudge_status_pipeline, "v6");
  assert.equal(S.resolvePipeline(), "v6", "没落盘的 v7 不留在内存");
});

test("performUpgradeWrites:向导打开后切到别的卡时拒写", async () => {
  const env = makeEnv({});
  env.ctx.characterId = "1";
  const res = await performUpgradeWrites({ avatar: AVATAR, config: { v: 1 } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "card_changed");
  assert.equal(env.writes.length, 0);
});

test("performRestore:按计划顺序写回,相同的规则键跳过,管线键一定显式写回", async () => {
  const backup = {
    keys: { grudge_prompt_config: RULES, grudge_gc_prompts: [{ content: "占位备份" }], grudge_module_config: { v: 1, jailbreak: "占位" } },
  };
  const env = makeEnv({
    cardExt: { grudge_prompt_config: RULES, grudge_gc_prompts: [{ content: "占位现值" }], grudge_status_pipeline: "v7" },
  });
  const plan = planRestore(backup, env.serverExt());
  const res = await performRestore({ avatar: AVATAR, plan });
  assert.equal(res.ok, true);
  assert.deepEqual(res.written, ["grudge_gc_prompts", "grudge_module_config", "grudge_status_pipeline"]);
  assert.deepEqual(env.writes.map((w) => w.key), res.written, "与现值相同的 grudge_prompt_config 不写");
  assert.equal(env.serverExt().grudge_status_pipeline, "v6", "旧备份缺管线键按 v6 写回");
  assert.deepEqual(env.serverExt().grudge_gc_prompts, [{ content: "占位备份" }]);

  // 管线键与现值相同时仍显式写回
  const env2 = makeEnv({ cardExt: { grudge_status_pipeline: "v6" } });
  const plan2 = planRestore({ keys: { grudge_status_pipeline: "v6" } }, env2.serverExt());
  const res2 = await performRestore({ avatar: AVATAR, plan: plan2 });
  assert.deepEqual(res2.written, ["grudge_status_pipeline"]);
});

test("backupThenRestore:恢复前先把卡上现在的设置备份一份再写回;现值和最新备份相同时不重复建(毛病 90)", async () => {
  const OLD = [{ role: "system", title: "占位标题", content: "占位旧规则" }];
  const NOW = [{ role: "system", title: "占位标题", content: "占位现规则" }];
  const env = makeEnv({
    cardExt: {
      grudge_prompt_config: NOW,
      grudge_status_pipeline: "v6",
      grudge_v6_backup: { "20260101-000000": { taken_at: "占位", ext_version: "1.5.0", keys: { grudge_prompt_config: OLD, grudge_status_pipeline: "v6" } } },
    },
  });
  const plan = planRestore(env.serverExt().grudge_v6_backup["20260101-000000"], env.serverExt());
  const res = await backupThenRestore({ avatar: AVATAR, plan, now: new Date(2026, 10, 28, 12, 0, 0) });
  assert.equal(res.ok, true);
  assert.equal(res.preBackupTs, "20261128-120000");
  assert.equal(res.preBackupSkipped, false);
  const backups = env.serverExt().grudge_v6_backup;
  assert.deepEqual(backups["20261128-120000"].keys.grudge_prompt_config, NOW, "恢复前的现值存进了新备份");
  assert.deepEqual(env.serverExt().grudge_prompt_config, OLD, "然后写回了备份里的旧值");

  // 现值和最新一份备份完全相同(刚备份完、还没改过的情况)时,恢复前不重复建
  const env2 = makeEnv({
    cardExt: {
      grudge_prompt_config: NOW,
      grudge_status_pipeline: "v6",
      grudge_v6_backup: {
        "20260101-000000": { taken_at: "占位", ext_version: "1.5.0", keys: { grudge_prompt_config: OLD, grudge_status_pipeline: "v6" } },
        "20260102-000000": { taken_at: "占位", ext_version: "1.5.0", keys: { grudge_prompt_config: NOW, grudge_status_pipeline: "v6" } },
      },
    },
  });
  const plan2 = planRestore(env2.serverExt().grudge_v6_backup["20260101-000000"], env2.serverExt());
  const r2 = await backupThenRestore({ avatar: AVATAR, plan: plan2, now: new Date(2026, 10, 28, 12, 9, 0) });
  assert.equal(r2.ok, true);
  assert.equal(r2.preBackupSkipped, true, "现值和最新一份备份相同,不重复建");
  assert.equal(r2.preBackupTs, "20260102-000000");
  assert.equal(Object.keys(env2.serverExt().grudge_v6_backup).length, 2);
  assert.deepEqual(env2.serverExt().grudge_prompt_config, OLD);
});

test("performRestore:中途写失败即停,报出已写回的键与失败阶段", async () => {
  const env = makeEnv({ cardExt: { grudge_status_pipeline: "v7" } });
  env.onServerWrite = (key, _v, sc) => {
    if (key === "grudge_module_config") sc.data.extensions[key] = { v: 0 };
  };
  const plan = planRestore(
    { keys: { grudge_gc_prompts: [{ content: "占位" }], grudge_module_config: { v: 1 }, grudge_status_pipeline: "v6" } },
    env.serverExt(),
  );
  const res = await performRestore({ avatar: AVATAR, plan });
  assert.equal(res.ok, false);
  assert.equal(res.stage, "grudge_module_config");
  assert.deepEqual(res.written, ["grudge_gc_prompts"]);
  assert.equal(env.serverExt().grudge_status_pipeline, "v7", "失败后不再写管线键");
});

// ---- 浮层按键隔离 ----

test("guardModalKeys:浮层打开期间在 window 捕获阶段拦下浮层外的按键,Esc 交给最上层,全部关闭后解绑", () => {
  const listeners = [];
  const fakeWin = {
    addEventListener: (t, fn, cap) => listeners.push({ t, fn, cap }),
    removeEventListener: (t, fn, cap) => {
      const i = listeners.findIndex((l) => l.t === t && l.fn === fn && l.cap === cap);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  const saved = globalThis.window;
  globalThis.window = fakeWin;
  try {
    const mkRoot = () => {
      const own = [];
      return {
        own,
        focused: false,
        attrs: {},
        style: {},
        addEventListener: (t, fn) => own.push({ t, fn }),
        removeEventListener: (t, fn) => {
          const i = own.findIndex((l) => l.t === t && l.fn === fn);
          if (i >= 0) own.splice(i, 1);
        },
        hasAttribute(k) {
          return Object.hasOwn(this.attrs, k);
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        focus() {
          this.focused = true;
        },
      };
    };
    const press = (key, path, type = "keydown") => {
      const ev = { type, key, target: path[0], isComposing: false, stopped: false, composedPath: () => path };
      ev.stopPropagation = () => {
        ev.stopped = true;
      };
      for (const l of listeners.filter((x) => x.t === type)) l.fn(ev);
      return ev;
    };
    const escapes = [];
    const lower = mkRoot();
    const upper = mkRoot();
    const releaseLower = S.guardModalKeys(lower, { onEscape: () => escapes.push("lower") });
    assert.deepEqual(listeners.map((l) => [l.t, l.cap]).sort(), [["keydown", true], ["keypress", true], ["keyup", true]]);
    assert.equal(lower.own.length, 3, "浮层根节点在冒泡阶段也拦");
    assert.equal(lower.focused, true, "焦点移进浮层");
    assert.equal(lower.attrs.tabindex, "-1");
    const releaseUpper = S.guardModalKeys(upper, { onEscape: () => escapes.push("upper") });
    assert.equal(listeners.length, 3, "多个浮层共用一组 window 监听");
    assert.equal(S.getGuardedLayerCount(), 2);

    const body = { closest: () => null };
    assert.equal(press("ArrowRight", [body]).stopped, true, "焦点在 body 时方向键被拦");
    assert.equal(press("Enter", [body], "keyup").stopped, true);
    assert.equal(press("ArrowRight", [{}, lower, body]).stopped, false, "浮层内的按键放行");
    const popTarget = { closest: (sel) => (sel === ".grudge-pop-host" ? {} : null) };
    assert.equal(press("ArrowRight", [popTarget, body]).stopped, false, "面板浮层自己处理按键");
    assert.equal(press("Escape", [body]).stopped, true);
    assert.deepEqual(escapes, ["upper"], "Esc 只交给最上层");

    releaseUpper();
    releaseUpper();
    assert.equal(S.getGuardedLayerCount(), 1, "释放可重复调用");
    press("Escape", [body]);
    assert.deepEqual(escapes, ["upper", "lower"]);
    releaseLower();
    assert.equal(listeners.length, 0, "全部关闭后移除 window 监听");
    assert.equal(lower.own.length, 0);
    assert.equal(press("ArrowRight", [body]).stopped, false, "没有浮层时不拦");
  } finally {
    globalThis.window = saved;
  }
});

test("模块根名单与设置层一致(enabled_modules 只认 MODULE_ROOTS)", () => {
  makeEnv({ status: { enabled_modules: [...MODULE_ROOTS, "概览"] } });
  assert.deepEqual(S.getEnabledModules(), [...MODULE_ROOTS]);
});
