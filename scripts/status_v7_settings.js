// v7 新设置的单键读写与写卡回读(设计 D8 一)。
// 全局键直接读写 extensionSettings.grudge_memory_system.status[key] 的实时对象,不经过
// getStatusSettings() 的合并副本,也不调用 saveStatusSettings():status.js 手里的旧快照整份写回时
// 会把新键改回旧值(A4 九.3),所以另给 carryOwnedKeys 供 saveStatusSettings 写回前补回新键。
// 卡键一律经 writeExtensionField 写出后再向服务器回读核对:酒馆在服务器失败时只打日志不抛错,
// 不回读就会"假成功"(A4 九.1)。从不使用 UNSET,从不先删后建。
// 写卡与内存还原一律按头像文件名定位卡,不用下标:写入与回读之间有 await,期间可能切卡或重载
// 角色列表(下标整体移动),按旧下标会把一张卡的数据写进另一张卡(A4 九.5)。
// 本文件被 status_logic.js 静态加载(读设置),所以只静态依赖 v6 本来就加载的纯模块;
// 读 SillyTavern 一律在函数调用时进行,无顶层副作用。末尾的浮层按键隔离放在这里,是因为它是
// 卡升级向导与设置卡两个界面模块唯一共同的静态依赖,两边的浮层要共用一个层栈。
import { MODULE_ROOTS, isPlainObject, resolveEnabledModules, sanitizeEnabledModules, stableJson } from "./status_roots.js";
import { PARAM_RANGES, clampParam } from "./v7/registry.js";
import { reportIncident } from "./utils.js";

// ---- 键名与取值集合 ----

const ROOT_KEY = "grudge_memory_system";
const SUB_KEY = "status";

// status 下归 v7 设置管的全局键(D8 一 1);saveStatusSettings 写回前从实时对象复制这些键
export const V7_OWNED_KEYS = Object.freeze([
  "pipeline_default",
  "enabled_modules",
  "module_config",
  "brief_enabled",
  "panel",
  "v7",
  "api_thinking",
]);

// 原设计全局默认管线只读(评审 R1-F3);2026-10-01 用户要求不经向导、不备份,一键让全部卡按 v7 运行,
// 改为状态内核卡上可切换(只认 v6、v7)。没有只读的全局键了,保留名单以便以后需要时再加
const READONLY_GLOBAL_KEYS = Object.freeze([]);

export const CARD_KEYS = Object.freeze({
  pipeline: "grudge_status_pipeline",
  moduleConfig: "grudge_module_config",
  panel: "grudge_panel_settings",
  backup: "grudge_v6_backup",
});

export const PIPELINES = Object.freeze(["v6", "v7"]);
export const THINKING_LEVELS = Object.freeze(["off", "low", "high", "max", "default"]);
export const CHARA_SHEET_MODES = Object.freeze(["model", "code"]);

// 面板设置的封闭取值(面板宿主与设置界面共用同一份)
export const PANEL_ENUMS = Object.freeze({
  mode: Object.freeze(["legacy", "panel", "both"]),
  skin: Object.freeze(["ink", "theme", "neon", "paper", "classic"]),
  expand: Object.freeze(["latest", "collapsed"]),
  reduce_motion: Object.freeze(["auto", "on", "off"]),
  countdown_display: Object.freeze(["floating", "inline", "both"]),
});
export const PANEL_MAX_FLOORS_RANGE = Object.freeze({ min: 5, max: 40, dflt: 20 });

// 全局面板缺省(D8 一 1、D11 一);设置里没有这些键时即为这些值,不预先写入
export const PANEL_DEFAULTS = Object.freeze({
  default_mode: "both",
  // 10/6:缺省皮肤改为记恶墨卷(用户嫌跟随主题与酒馆界面混成一块)
  default_skin: "ink",
  expand: "latest",
  show_inherited: false,
  nsfw_collapsed: true,
  max_floors: 20,
  reduce_motion: "auto",
  countdown_display: "both",
  auto_lock_on_edit: false,
});

export const EVENTS = Object.freeze({
  statusSettings: "grudge:status_settings_changed",
  panelSettings: "grudge:panel_settings_changed",
});

// 写卡失败:code 取 no_card、group_chat、card_changed、invalid_value、read_failed、unverified、write_failed
export class CardWriteError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = "CardWriteError";
    this.code = code;
    this.detail = detail;
  }
}

// ---- 小工具 ----

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function ctx() {
  try {
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch {
    return null;
  }
}

function warnToast(text) {
  try {
    globalThis.toastr?.warning?.(text);
  } catch {
    /* 提示失败不影响设置读写 */
  }
}

function dispatch(name, detail) {
  try {
    const w = globalThis.window;
    if (w && typeof w.dispatchEvent === "function" && typeof globalThis.CustomEvent === "function") {
      w.dispatchEvent(new globalThis.CustomEvent(name, { detail }));
    }
  } catch {
    /* 事件派发失败不影响写入结果 */
  }
}

export function emitStatusSettingsChanged(keys, scope = "global") {
  dispatch(EVENTS.statusSettings, { keys: [...keys], scope });
}

export function emitPanelSettingsChanged(scope, keys) {
  dispatch(EVENTS.panelSettings, { scope, keys: [...keys] });
}

// 写卡回读核对:value 的每个键在服务器值里都在且稳定 JSON 相同;对象逐键递归,数组与标量整体
// 比较;服务器多出的旧子键不算不一致(服务器按键合并,删不掉旧子键)。与 status_upgrade_logic
// 的 subsetEqual 同口径;这里不引那个文件,免得 v6 路径静态加载向导逻辑。
function subsetMatch(value, serverValue) {
  if (isPlainObject(value)) {
    if (!isPlainObject(serverValue)) return false;
    for (const k of Object.keys(value)) {
      if (value[k] === undefined) continue;
      if (!Object.hasOwn(serverValue, k)) return false;
      if (!subsetMatch(value[k], serverValue[k])) return false;
    }
    return true;
  }
  return stableJson(value) === stableJson(serverValue);
}

// ---- 全局键 ----

function liveStatus(c = ctx()) {
  const root = c?.extensionSettings?.[ROOT_KEY];
  return isPlainObject(root) && isPlainObject(root[SUB_KEY]) ? root[SUB_KEY] : null;
}

// 读实时值;对象与数组返回副本,调用方改它不会误改设置
export function getGlobal(key, dflt = undefined) {
  const st = liveStatus();
  if (!st || !Object.hasOwn(st, key) || st[key] === undefined) return dflt;
  const v = st[key];
  return v !== null && typeof v === "object" ? cloneJson(v) : v;
}

// 按键校验与归一;不合规返回 {ok:false}
function sanitizeGlobal(key, value) {
  switch (key) {
    case "enabled_modules":
      return { ok: true, value: MODULE_ROOTS.filter((m) => sanitizeEnabledModules(value).includes(m)) };
    case "brief_enabled":
      return { ok: true, value: value === true };
    case "pipeline_default":
      return PIPELINES.includes(value) ? { ok: true, value } : { ok: false };
    case "api_thinking":
      return THINKING_LEVELS.includes(value) ? { ok: true, value } : { ok: false };
    case "v7": {
      if (!isPlainObject(value)) return { ok: false };
      const mode = value.chara_sheet_mode;
      if (mode !== undefined && !CHARA_SHEET_MODES.includes(mode)) return { ok: false };
      return { ok: true, value: cloneJson(value) };
    }
    case "module_config":
      return isPlainObject(value) ? { ok: true, value: clampModuleConfig(value) } : { ok: false };
    case "panel":
      return isPlainObject(value) ? { ok: true, value: sanitizePanelGlobal(value) } : { ok: false };
    default:
      return { ok: false };
  }
}

// 写一个全局键;返回是否写入。只读名单里的键与不归 v7 管的键一律拒绝;
// 设置对象尚未加载(grudge_memory_system 或其 status 不存在)时拒绝并提示,不凭空建对象:
// 只含新键的 status 会让 getStatusSettings 读不到 v6 缺省(方案五3)。
export function setGlobal(key, value, { emit = true } = {}) {
  if (READONLY_GLOBAL_KEYS.includes(key)) {
    console.warn(`[记恶] ${key} 只读,界面不提供写入`);
    return false;
  }
  if (!V7_OWNED_KEYS.includes(key)) {
    console.warn(`[记恶] ${key} 不是 v7 设置键,拒绝写入`);
    return false;
  }
  const c = ctx();
  const st = liveStatus(c);
  if (!st) {
    warnToast("记恶设置尚未加载,暂时不能保存这项设置");
    return false;
  }
  const clean = sanitizeGlobal(key, value);
  if (!clean.ok) {
    console.warn(`[记恶] ${key} 的取值不合规,未写入`);
    return false;
  }
  st[key] = clean.value;
  try {
    c.saveSettingsDebounced?.();
  } catch (e) {
    console.warn("[记恶] 保存设置失败:", e);
  }
  if (emit) {
    emitStatusSettingsChanged([key], "global");
    if (key === "panel") emitPanelSettingsChanged("global", [key]);
  }
  return true;
}

// saveStatusSettings 写回前调用:把实时对象里的 V7_OWNED_KEYS 复制进将要写回的对象,
// 防止旧快照把新键改回旧值(D0 三 甲 27)
export function carryOwnedKeys(target) {
  const st = liveStatus();
  if (!st || !isPlainObject(target)) return target;
  for (const k of V7_OWNED_KEYS) {
    if (Object.hasOwn(st, k)) target[k] = st[k];
  }
  return target;
}

// ---- 当前卡 ----

// 当前单个角色卡:{characterId, character, avatar};群聊或未选角色返回 null
export function getCurrentCard(c = ctx()) {
  if (!c || c.groupId) return null;
  const id = c.characterId;
  if (id === undefined || id === null || id === "") return null;
  const character = c.characters?.[id];
  if (!character) return null;
  return { characterId: id, character, avatar: character.avatar ?? null };
}

export function isGroupChat() {
  return !!ctx()?.groupId;
}

// 读内存里的卡键(副本)
export function getCardKey(key) {
  const card = getCurrentCard();
  const v = card?.character?.data?.extensions?.[key];
  return v !== null && typeof v === "object" ? cloneJson(v) : v;
}

// 按头像文件名定位卡:写卡与回读都钉在同一张卡上,切聊天后不会对着新卡写旧卡的数据(A4 九.5)。
// 返回的 characterId 只在本次同步调用内有效,跨过 await 之后要重新定位
function resolveCard(avatar) {
  const c = ctx();
  if (!c) throw new CardWriteError("no_card", "未能取得酒馆上下文");
  if (c.groupId) throw new CardWriteError("group_chat", "群聊不支持写入角色卡设置");
  const cur = getCurrentCard(c);
  if (!cur || !cur.avatar) throw new CardWriteError("no_card", "当前没有角色卡");
  if (avatar != null && cur.avatar !== avatar) throw new CardWriteError("card_changed", "当前角色已切换,未写入");
  return { c, ...cur };
}

// 服务器上的整份 data.extensions(POST /api/characters/get)
export async function readCardExtensionsFromServer({ avatar = null } = {}) {
  const c = ctx();
  const target = avatar ?? getCurrentCard(c)?.avatar ?? null;
  if (!target) throw new CardWriteError("no_card", "当前没有角色卡");
  let res;
  try {
    res = await globalThis.fetch("/api/characters/get", {
      method: "POST",
      headers: typeof c?.getRequestHeaders === "function" ? c.getRequestHeaders() : { "Content-Type": "application/json" },
      body: JSON.stringify({ avatar_url: target }),
    });
  } catch (e) {
    throw new CardWriteError("read_failed", `回读角色卡失败:${e?.message || e}`);
  }
  if (!res || !res.ok) throw new CardWriteError("read_failed", `回读角色卡失败:HTTP ${res?.status ?? "?"}`);
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new CardWriteError("read_failed", "回读角色卡失败:返回内容不是 JSON");
  }
  // 酒馆读卡出错(PNG 被占用、解析失败)时仍回 200,内容是不带 data 与 avatar 的占位;
  // 把它当成"卡上什么都没有"会删掉内存里的键、生成空备份,所以一律按回读失败处理
  if (!isPlainObject(json) || !isPlainObject(json.data) || json.avatar !== target) {
    throw new CardWriteError("read_failed", "回读角色卡失败:服务器没有返回这张卡的数据");
  }
  const ext = json.data.extensions;
  return isPlainObject(ext) ? ext : {};
}

export async function readCardKeyFromServer(key, opts = {}) {
  const ext = await readCardExtensionsFromServer(opts);
  return ext[key];
}

function validateCardValue(key, value) {
  if (value === undefined || value === null) return false;
  if (key === CARD_KEYS.pipeline) return PIPELINES.includes(value);
  if (key === CARD_KEYS.panel || key === CARD_KEYS.moduleConfig || key === CARD_KEYS.backup) return isPlainObject(value);
  return true;
}

function findCharacterByAvatar(c, avatar) {
  const list = c?.characters;
  const items = Array.isArray(list) ? list : isPlainObject(list) ? Object.values(list) : [];
  return items.find((ch) => ch && ch.avatar === avatar) ?? null;
}

// 写卡失败后把内存里的卡键改回(写入抛错时用写前的值,回读不一致时用回读到的服务器值)。
// writeExtensionField 先改内存与 json_data 再发请求,服务器没存上时内存却已是新值:
// 本会话会按没落盘的值运行,之后在角色编辑器里保存该卡还会把它写上去。这里只动内存副本,不写服务器。
// 按头像找卡(用最新的上下文):写入途中切卡或重载角色列表后,旧下标可能指向另一张卡。
// #character_json_data 只在目标卡此刻仍是当前卡时同步,它属于当前卡的编辑器表单。
// 备份键只增不删:只把 value 里的子键并进内存,不缩减,避免之后在编辑器里保存时抹掉备份。
function restoreMemoryKey(avatar, key, value) {
  const nextValue = (cur) => {
    if (key === CARD_KEYS.backup) {
      if (!isPlainObject(value)) return isPlainObject(cur) ? cur : undefined;
      return { ...(isPlainObject(cur) ? cur : {}), ...cloneJson(value) };
    }
    return value === undefined ? undefined : cloneJson(value);
  };
  const apply = (holder) => {
    if (!isPlainObject(holder.data)) holder.data = {};
    if (!isPlainObject(holder.data.extensions)) holder.data.extensions = {};
    const v = nextValue(holder.data.extensions[key]);
    if (v === undefined) delete holder.data.extensions[key];
    else holder.data.extensions[key] = v;
  };
  try {
    const c = ctx();
    const ch = avatar ? findCharacterByAvatar(c, avatar) : null;
    if (!ch) return;
    apply(ch);
    if (typeof ch.json_data === "string" && ch.json_data) {
      const j = JSON.parse(ch.json_data);
      apply(j);
      ch.json_data = JSON.stringify(j);
      if (getCurrentCard(c)?.avatar === avatar) {
        const ta = globalThis.document?.getElementById?.("character_json_data");
        if (ta) ta.value = ch.json_data;
      }
    }
  } catch (e) {
    console.warn("[记恶] 写卡失败后还原内存失败:", e);
  }
}

function emitCardKey(key, value) {
  if (key === CARD_KEYS.panel) {
    emitPanelSettingsChanged("card", isPlainObject(value) ? Object.keys(value) : [key]);
  } else {
    emitStatusSettingsChanged([key], "card");
  }
}

// 写一个卡键并向服务器回读核对。avatar 给出时钉在那张卡上(当前卡已不是它就拒写)。
// 返回 {ok:true, serverValue};失败抛 CardWriteError
export async function writeCardKey(key, value, { verify = true, avatar = null, emit = true } = {}) {
  if (!validateCardValue(key, value)) {
    throw new CardWriteError("invalid_value", `${key} 的取值不合规`);
  }
  // 定位与调用之间没有 await:writeExtensionField 在自己的第一个 await 之前就按这个下标改完内存
  const card = resolveCard(avatar);
  const payload = cloneJson(value);
  const before = cloneJson(card.character?.data?.extensions?.[key]);
  try {
    await card.c.writeExtensionField(card.characterId, key, payload);
  } catch (e) {
    restoreMemoryKey(card.avatar, key, before);
    reportIncident("card_write_unverified", "write_threw", String(e?.message || e), { key, avatar: card.avatar });
    throw new CardWriteError("write_failed", `写入角色卡失败:${e?.message || e}`);
  }
  let serverValue;
  if (verify) {
    try {
      serverValue = await readCardKeyFromServer(key, { avatar: card.avatar });
    } catch (e) {
      // 回读不可信时服务器可能已经存上,也可能没有:不按猜测改内存。内存里留的是调用方要写的值,
      // 最坏是之后经角色编辑器保存落盘;改回旧值反而可能在编辑器保存时盖掉已经落盘的新值
      reportIncident("card_write_unverified", "readback_failed", String(e?.message || e), { key, avatar: card.avatar });
      throw e instanceof CardWriteError ? e : new CardWriteError("read_failed", String(e?.message || e));
    }
    if (!subsetMatch(payload, serverValue)) {
      // 内存以服务器为准:回读到的就是卡上真实的值
      restoreMemoryKey(card.avatar, key, serverValue);
      reportIncident("card_write_unverified", "mismatch", stableJson(serverValue ?? null)?.slice(0, 2000) ?? "", {
        key,
        avatar: card.avatar,
      });
      throw new CardWriteError("unverified", `${key} 写入后回读不一致,服务器可能没有保存成功`, { serverValue });
    }
  }
  if (emit) emitCardKey(key, payload);
  return { ok: true, serverValue };
}

// 备份只增不删:先取服务器现值,在客户端合出完整对象整体写出(内存、json_data 与服务器三者一致,
// 之后在角色编辑器里保存该卡也不会盖掉旧备份);回读核对新子键与全部旧子键(评审 R2-M12、R3-F10)。
// 同一秒重复备份时时间戳加序号,不覆盖已有子键。返回 {ok:true, ts, serverValue}
export async function writeCardBackup(ts, backupObj, { avatar = null } = {}) {
  if (!ts || !isPlainObject(backupObj)) throw new CardWriteError("invalid_value", "备份对象不合规");
  const pinned = resolveCard(avatar).avatar;
  let old;
  try {
    old = await readCardKeyFromServer(CARD_KEYS.backup, { avatar: pinned });
  } catch (e) {
    reportIncident("card_write_unverified", "backup_read_failed", String(e?.message || e), { avatar: pinned });
    throw e instanceof CardWriteError ? e : new CardWriteError("read_failed", String(e?.message || e));
  }
  // 先读用了 await:期间可能切了卡或重载了角色列表,写入前按头像重新定位(当前卡已换就拒写)
  const card = resolveCard(pinned);
  const base = isPlainObject(old) ? old : {};
  let key = String(ts);
  for (let n = 2; Object.hasOwn(base, key); n++) key = `${ts}-${n}`;
  const entry = cloneJson(backupObj);
  const merged = { ...cloneJson(base), [key]: entry };
  const before = cloneJson(card.character?.data?.extensions?.[CARD_KEYS.backup]);
  try {
    await card.c.writeExtensionField(card.characterId, CARD_KEYS.backup, merged);
  } catch (e) {
    restoreMemoryKey(pinned, CARD_KEYS.backup, before);
    reportIncident("card_write_unverified", "backup_write_threw", String(e?.message || e), { avatar: pinned });
    throw new CardWriteError("write_failed", `写入备份失败:${e?.message || e}`);
  }
  let server;
  try {
    server = await readCardKeyFromServer(CARD_KEYS.backup, { avatar: pinned });
  } catch (e) {
    // 回读不可信:不动内存(内存里是只多不少的合并结果),见 writeCardKey
    reportIncident("card_write_unverified", "backup_readback_failed", String(e?.message || e), { avatar: pinned });
    throw e instanceof CardWriteError ? e : new CardWriteError("read_failed", String(e?.message || e));
  }
  const okNew = isPlainObject(server) && stableJson(server[key]) === stableJson(entry);
  const lost = isPlainObject(server) ? Object.keys(base).filter((k) => !Object.hasOwn(server, k)) : Object.keys(base);
  if (!okNew || lost.length) {
    restoreMemoryKey(pinned, CARD_KEYS.backup, server);
    reportIncident("card_write_unverified", "backup_mismatch", "", { avatar: pinned, ts: key, lost });
    throw new CardWriteError("unverified", "备份写入后回读不一致,服务器可能没有保存成功", { lost });
  }
  return { ok: true, ts: key, serverValue: server };
}

// ---- 派生读取 ----

let enabledModulesReader = null;
// 模块开关的唯一来源是 status_logic 的 getEnabledStatusModules();集成时注入它,
// 以后要按卡只改那一处(评审 R1-F10)。未注入时按同一口径读同一个键。
export function setEnabledModulesReader(fn) {
  enabledModulesReader = typeof fn === "function" ? fn : null;
}

export function getEnabledModules() {
  try {
    if (enabledModulesReader) return MODULE_ROOTS.filter((m) => sanitizeEnabledModules(enabledModulesReader()).includes(m));
  } catch {
    return [];
  }
  return MODULE_ROOTS.filter((m) => resolveEnabledModules(getGlobal("enabled_modules")).includes(m));
}

// 管线与来源:卡值为 v6 或 v7 时取卡值,否则取全局默认(状态内核卡可切换,缺省 v6);群聊或无角色取全局默认
export function resolvePipelineInfo() {
  const g = getGlobal("pipeline_default");
  const globalValue = PIPELINES.includes(g) ? g : "v6";
  const globalSource = PIPELINES.includes(g) ? "global" : "default";
  const card = getCurrentCard();
  if (!card) return { pipeline: globalValue, source: globalSource, hasCard: false, cardValue: null, globalValue };
  const v = card.character?.data?.extensions?.[CARD_KEYS.pipeline];
  if (PIPELINES.includes(v)) return { pipeline: v, source: "card", hasCard: true, cardValue: v, globalValue };
  return { pipeline: globalValue, source: globalSource, hasCard: true, cardValue: null, globalValue };
}

export function resolvePipeline() {
  return resolvePipelineInfo().pipeline;
}

export function isCardV7() {
  return resolvePipeline() === "v7";
}

// 实际生效的模块 = 启用清单 ∩ 本卡为 v7(v6 卡上恒为空)
export function getActiveModules() {
  return isCardV7() ? getEnabledModules() : [];
}

// 每轮概览开关:设置里没有 brief_enabled 时取缺省(2026-10-01 用户定为默认开);设置里有就以设置为准
export const DEFAULT_BRIEF_ENABLED = true;
export function isBriefEnabledSetting() {
  return getGlobal("brief_enabled", DEFAULT_BRIEF_ENABLED) === true;
}

// 每轮概览的唯一读取函数(D1 七)
export function isBriefActive() {
  return isBriefEnabledSetting() && isCardV7();
}

// 模块参数按 D1 四 钳制;势力簿硬顶 = 2 × 软上限
export function getModuleParams() {
  const mc = getGlobal("module_config", {}) || {};
  const g = isPlainObject(mc.近期目标) ? mc.近期目标 : {};
  const p = isPlainObject(mc.地点簿) ? mc.地点簿 : {};
  const f = isPlainObject(mc.势力簿) ? mc.势力簿 : {};
  const softCap = clampParam(f.soft_cap, PARAM_RANGES.势力簿.soft_cap);
  return {
    近期目标: {
      idle_inputs: clampParam(g.idle_inputs, PARAM_RANGES.近期目标.idle_inputs),
      active_cap: clampParam(g.active_cap, PARAM_RANGES.近期目标.active_cap),
    },
    地点簿: { cap: clampParam(p.cap, PARAM_RANGES.地点簿.cap) },
    势力簿: { soft_cap: softCap, hard_cap: softCap * 2 },
  };
}

// module_config 只保留三个模块的已知参数并钳制;保留调用方没动的模块
function clampModuleConfig(value) {
  const out = {};
  for (const [mod, ranges] of Object.entries(PARAM_RANGES)) {
    const src = isPlainObject(value[mod]) ? value[mod] : null;
    if (!src) continue;
    const row = {};
    for (const [param, range] of Object.entries(ranges)) {
      if (src[param] !== undefined) row[param] = clampParam(src[param], range);
    }
    out[mod] = row;
  }
  return out;
}

function pick(list, v, dflt) {
  return list.includes(v) ? v : dflt;
}

function sanitizePanelGlobal(value) {
  const src = isPlainObject(value) ? value : {};
  const out = {};
  if (src.default_mode !== undefined) out.default_mode = pick(PANEL_ENUMS.mode, src.default_mode, PANEL_DEFAULTS.default_mode);
  if (src.default_skin !== undefined) out.default_skin = pick(PANEL_ENUMS.skin, src.default_skin, PANEL_DEFAULTS.default_skin);
  if (src.expand !== undefined) out.expand = pick(PANEL_ENUMS.expand, src.expand, PANEL_DEFAULTS.expand);
  if (src.reduce_motion !== undefined) out.reduce_motion = pick(PANEL_ENUMS.reduce_motion, src.reduce_motion, PANEL_DEFAULTS.reduce_motion);
  if (src.countdown_display !== undefined) {
    out.countdown_display = pick(PANEL_ENUMS.countdown_display, src.countdown_display, PANEL_DEFAULTS.countdown_display);
  }
  for (const k of ["show_inherited", "nsfw_collapsed", "auto_lock_on_edit"]) {
    if (src[k] !== undefined) out[k] = src[k] === true;
  }
  if (src.max_floors !== undefined) out.max_floors = clampParam(src.max_floors, PANEL_MAX_FLOORS_RANGE);
  return out;
}

// 全局面板设置(已补缺省)
export function getGlobalPanel() {
  return { ...PANEL_DEFAULTS, ...sanitizePanelGlobal(getGlobal("panel", {})) };
}

// 改全局面板的若干子键:与现值合并后整键写回,另派发 panel_settings_changed(scope global)
export function setGlobalPanel(patch) {
  if (!isPlainObject(patch)) return false;
  const merged = { ...sanitizePanelGlobal(getGlobal("panel", {})), ...patch };
  const ok = setGlobal("panel", merged, { emit: false });
  if (ok) {
    emitStatusSettingsChanged(["panel"], "global");
    emitPanelSettingsChanged("global", Object.keys(patch));
  }
  return ok;
}

// 卡上面板设置的完整对象(每次整体写出全部子键)
export function getCardPanelObject() {
  const raw = getCardKey(CARD_KEYS.panel);
  const src = isPlainObject(raw) ? raw : {};
  const g = getGlobalPanel();
  return {
    v: 1,
    mode: pick(PANEL_ENUMS.mode, src.mode, g.default_mode),
    skin: pick(PANEL_ENUMS.skin, src.skin, g.default_skin),
    custom_css: typeof src.custom_css === "string" ? src.custom_css : "",
    classic_raw_paths: Array.isArray(src.classic_raw_paths)
      ? src.classic_raw_paths.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim())
      : [],
  };
}

// 只合并卡上自己存过的值:卡上没设过的显示方式、皮肤不写(继续跟随全局默认);patch 里不认识的值不采用、保留卡上原值。
// 以前会先取"卡值或全局默认"再整体写回,把当时继承来的全局显示方式和皮肤写死进卡,之后改全局默认对这张卡无效(毛病 26)
export async function writeCardPanelSettings(patch, opts = {}) {
  const raw = getCardKey(CARD_KEYS.panel);
  const src = isPlainObject(raw) ? raw : {};
  const p = isPlainObject(patch) ? patch : {};
  const next = { v: 1 };
  const mode = PANEL_ENUMS.mode.includes(p.mode) ? p.mode : PANEL_ENUMS.mode.includes(src.mode) ? src.mode : null;
  const skin = PANEL_ENUMS.skin.includes(p.skin) ? p.skin : PANEL_ENUMS.skin.includes(src.skin) ? src.skin : null;
  if (mode) next.mode = mode;
  if (skin) next.skin = skin;
  const css = Object.hasOwn(p, "custom_css") ? p.custom_css : src.custom_css;
  next.custom_css = typeof css === "string" ? css : "";
  const paths = Object.hasOwn(p, "classic_raw_paths") ? p.classic_raw_paths : src.classic_raw_paths;
  next.classic_raw_paths = Array.isArray(paths)
    ? paths.filter((x) => typeof x === "string" && x.trim() !== "").map((x) => x.trim())
    : [];
  return writeCardKey(CARD_KEYS.panel, next, opts);
}

// 面板设置:卡 grudge_panel_settings > 全局 status.panel > 代码默认;source 标出 mode 与 skin 的来源
export function getPanelSettings() {
  const g = getGlobalPanel();
  const raw = getCardKey(CARD_KEYS.panel);
  const card = isPlainObject(raw) ? raw : {};
  const cardMode = PANEL_ENUMS.mode.includes(card.mode) ? card.mode : null;
  const cardSkin = PANEL_ENUMS.skin.includes(card.skin) ? card.skin : null;
  const globalRaw = sanitizePanelGlobal(getGlobal("panel", {}));
  const obj = getCardPanelObject();
  return {
    mode: obj.mode,
    skin: obj.skin,
    custom_css: obj.custom_css,
    classic_raw_paths: obj.classic_raw_paths,
    expand: g.expand,
    show_inherited: g.show_inherited,
    nsfw_collapsed: g.nsfw_collapsed,
    max_floors: g.max_floors,
    reduce_motion: g.reduce_motion,
    countdown_display: g.countdown_display,
    auto_lock_on_edit: g.auto_lock_on_edit,
    source: {
      mode: cardMode ? "card" : globalRaw.default_mode ? "global" : "code",
      skin: cardSkin ? "card" : globalRaw.default_skin ? "global" : "code",
    },
  };
}

export function getPanelMode() {
  return getPanelSettings().mode;
}

// 卡上的 v7 规则配置(内存副本);没有时为 null
export function getCardModuleConfig() {
  const v = getCardKey(CARD_KEYS.moduleConfig);
  return isPlainObject(v) ? v : null;
}

// 供 buildEffectiveRegistry 的 globalConfig:只取 v7 相关的全局键(副本)
export function getGlobalV7Config() {
  const out = {};
  for (const k of V7_OWNED_KEYS) {
    const v = getGlobal(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// 角色档案来源:卡 grudge_module_config.chara_sheet_mode > 全局 status.v7.chara_sheet_mode > "model"
export function getCharaSheetModeInfo() {
  const card = getCardModuleConfig();
  if (CHARA_SHEET_MODES.includes(card?.chara_sheet_mode)) return { mode: card.chara_sheet_mode, source: "card" };
  const g = getGlobal("v7", {});
  if (CHARA_SHEET_MODES.includes(g?.chara_sheet_mode)) return { mode: g.chara_sheet_mode, source: "global" };
  return { mode: "model", source: "code" };
}

export function getCharaSheetMode() {
  return getCharaSheetModeInfo().mode;
}

export function getThinkingLevelSetting() {
  const v = getGlobal("api_thinking");
  return THINKING_LEVELS.includes(v) ? v : "off";
}

// ---- 浮层按键隔离(卡升级向导、备份恢复、确认框、预览框共用)----
// 这些浮层挂在 document.body 下,酒馆的 Popup.util.isPopupOpen() 不认它们。点了浮层空白处后焦点
// 落在 body,方向键、Ctrl+Enter 会冒泡到酒馆 document 级的按键处理,触发末楼右划生成或重新生成。
// 所以任一浮层打开期间在 window 捕获阶段拦下目标不在浮层内的按键(只 stopPropagation,不
// preventDefault),Esc 交给最上层浮层;全部关闭时移除监听。浮层根节点另在冒泡阶段拦下,焦点在
// 浮层内时按键也到不了 document。做法同 panel_popover。

const GUARD_KEY_EVENTS = Object.freeze(["keydown", "keyup", "keypress"]);
const guardedLayers = []; // {root, onEscape},末尾为最上层
let guardHandler = null;
let guardWindow = null;

function stopKeyBubble(e) {
  e.stopPropagation();
}

function isInPanelPopover(e) {
  try {
    return !!e.target?.closest?.(".grudge-pop-host");
  } catch {
    return false;
  }
}

function eventInsideGuarded(e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  for (const rec of guardedLayers) {
    if (path.length ? path.includes(rec.root) : typeof rec.root?.contains === "function" && rec.root.contains(e.target)) {
      return true;
    }
  }
  // 面板浮层有自己的按键处理
  return isInPanelPopover(e);
}

function onGuardedKey(e) {
  if (!guardedLayers.length) return;
  if (e.type === "keydown" && (e.key === "Escape" || e.key === "Esc") && !e.isComposing && !isInPanelPopover(e)) {
    // Esc 不再往下走(否则酒馆会停止生成),只关最上层
    e.stopPropagation();
    const top = guardedLayers[guardedLayers.length - 1];
    try {
      top.onEscape?.(e);
    } catch (err) {
      console.warn("[记恶] 浮层 Esc 处理出错:", err);
    }
    return;
  }
  if (!eventInsideGuarded(e)) e.stopPropagation();
}

// 登记一个浮层;返回释放函数(关闭浮层时调用,可重复调用)
export function guardModalKeys(root, { onEscape = null } = {}) {
  const rec = { root, onEscape };
  guardedLayers.push(rec);
  for (const t of GUARD_KEY_EVENTS) root?.addEventListener?.(t, stopKeyBubble);
  const w = globalThis.window;
  if (!guardHandler && w && typeof w.addEventListener === "function") {
    guardHandler = onGuardedKey;
    guardWindow = w;
    for (const t of GUARD_KEY_EVENTS) w.addEventListener(t, guardHandler, true);
  }
  // 焦点移进浮层:否则焦点还停在打开它的按钮上,Enter 会再点一次那个按钮
  try {
    if (root && !root.hasAttribute?.("tabindex")) root.setAttribute?.("tabindex", "-1");
    if (root?.style) root.style.outline = "none";
    root?.focus?.({ preventScroll: true });
  } catch {
    /* 无法聚焦时仍有捕获阶段的拦截 */
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const i = guardedLayers.indexOf(rec);
    if (i >= 0) guardedLayers.splice(i, 1);
    for (const t of GUARD_KEY_EVENTS) root?.removeEventListener?.(t, stopKeyBubble);
    if (!guardedLayers.length && guardHandler) {
      for (const t of GUARD_KEY_EVENTS) guardWindow?.removeEventListener?.(t, guardHandler, true);
      guardHandler = null;
      guardWindow = null;
    }
  };
}

export function getGuardedLayerCount() {
  return guardedLayers.length;
}
