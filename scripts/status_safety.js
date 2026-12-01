// 状态通道的安全件:重试纠错说明、Zod 逐路径回退、楼层写入身份核对、删 swipe 时的
// message 变量对齐、本楼 $meta 组装。纯函数,不碰任何浏览器全局,tests/ 下的单测直接 import。
import { hashText, normalizeFloorBody, isSystemRootKey } from "./utils.js";
import { META_ROOT } from "./status_roots.js";

export const STATUS_PIPELINE = "v6";
export const STATUS_META_VERSION = 1;

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// ---- 重试纠错说明 ----
// 第 2 次尝试追加在 messages 之后、UAUA 尾之前:两次请求的公共前缀一直延伸到 messages 末尾,
// 不破坏前缀缓存。只写抽象规则,不举例、不枚举合法区名、不引用模型原文;具体原因只给
// 键名或出错路径,放在说明最末尾,整段不超过 RETRY_NOTICE_MAX 字。
export const RETRY_NOTICE_MAX = 300;
const RETRY_DETAIL_ITEMS = 3;
const RETRY_DETAIL_ITEM_MAX = 40;

const RETRY_NOTICE_BY_CODE = Object.freeze({
  empty:
    "上一次回复没有任何可用内容。本次必须直接输出增量更新 JSON 对象本身,不得留空。",
  json_parse:
    "上一次回复无法解析为合法 JSON。本次输出必须且只能是 JSON 对象本身:不得包含任何说明文字、反问、思考过程、前后缀或代码块标记;字符串值一律用双引号并正确转义。",
  error_body: "上一次回复是一段错误信息,不是状态增量。本次只输出状态增量 JSON 对象。",
  not_object:
    "上一次回复的更新内容不是 JSON 对象。本次的更新内容必须是以状态区名为键的 JSON 对象。",
  unknown_roots:
    "上一次回复的顶层键全部无法识别。顶层键只能沿用当前状态中已有的区名,不得自创、翻译或改写区名。",
  no_known_root:
    "上一次回复不含任何已知的状态区。顶层键只能沿用当前状态中已有的区名。",
  truncated:
    "上一次回复超出长度上限被截断。本次只输出发生变化的字段,不重复未变化的内容,并确保 JSON 完整闭合。",
  zod: "上一次回复中有字段的值不符合字段规范。本次保持各字段原有的类型与取值范围。",
});
const RETRY_NOTICE_FALLBACK =
  "上一次回复不合规。本次输出必须且只能是 JSON 对象本身,不得包含任何说明文字。";

const RETRY_REASON_BY_CODE = Object.freeze({
  empty: "回复内容为空",
  json_parse: "JSON 语法不合法",
  error_body: "回复是错误信息",
  not_object: "更新内容的类型不对",
  unknown_roots: "顶层键无法识别",
  no_known_root: "缺少已知状态区",
  truncated: "输出达到长度上限",
  zod: "字段值不符合规范",
});

const ZOD_ISSUE_CATEGORY = Object.freeze({
  invalid_type: "类型不符",
  invalid_enum_value: "取值不在允许范围",
  invalid_literal: "取值不在允许范围",
  invalid_union: "类型不符",
  too_big: "超出范围",
  too_small: "低于下限",
  invalid_string: "格式不符",
  invalid_date: "格式不符",
  not_finite: "不是有效数字",
});

function clipItem(s) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > RETRY_DETAIL_ITEM_MAX ? t.slice(0, RETRY_DETAIL_ITEM_MAX) + "…" : t;
}

const VALUE_TYPE_NAMES = Object.freeze({
  array: "数组",
  string: "字符串",
  number: "数字",
  boolean: "布尔值",
  undefined: "空值",
  object: "空值",
});

function formatDetailItem(item) {
  if (isPlainObject(item)) {
    const path = Array.isArray(item.path) ? item.path.join(".") : String(item.path ?? "");
    const cat = ZOD_ISSUE_CATEGORY[item.code] || "不符合规范";
    return clipItem(`${path || "整体结构"}(${cat})`);
  }
  return clipItem(item);
}

// 具体项的引导语随失败类型变化:键名、实际类型、出错路径
function formatDetailTail(code, items) {
  if (!items.length) return "";
  if (code === "unknown_roots" || code === "no_known_root") return `,涉及顶层键 ${items.join("、")}`;
  if (code === "not_object") return `,实际类型为${VALUE_TYPE_NAMES[items[0]] || items[0]}`;
  if (code === "zod") return `,涉及 ${items.join("、")}`;
  return "";
}

// failure: {code, detail}。detail 为字符串数组(键名、类型),或 Zod 问题 {path, code} 数组
export function buildRetryNotice(failure) {
  const code = failure?.code;
  const head = RETRY_NOTICE_BY_CODE[code] || RETRY_NOTICE_FALLBACK;
  const reason = RETRY_REASON_BY_CODE[code];
  const items = (Array.isArray(failure?.detail) ? failure.detail : [])
    .slice(0, RETRY_DETAIL_ITEMS)
    .map(formatDetailItem)
    .filter(Boolean);
  const tail = reason ? `上次失败原因:${reason}${formatDetailTail(code, items)}。` : "";
  const text = head + tail;
  return text.length > RETRY_NOTICE_MAX ? text.slice(0, RETRY_NOTICE_MAX - 1) + "…" : text;
}

// ---- Zod 逐路径回退 ----
// 事故与重试说明用的问题摘要:最多 limit 条 {path, code, message}
export function summarizeZodIssues(issues, limit = 3) {
  if (!Array.isArray(issues)) return [];
  return issues.slice(0, limit).map((i) => ({
    path: Array.isArray(i?.path) ? i.path.join(".") : String(i?.path ?? ""),
    code: i?.code ?? null,
    message: String(i?.message ?? "").slice(0, 200),
  }));
}

function mapAliasRoot(path, data, userName, charName) {
  const [head, ...rest] = path;
  const has = (k) => isPlainObject(data) && Object.hasOwn(data, k);
  // 校验对象是 createRenderContext 包过的:真名存储时 _user/_char 是别名,要映射回真名
  if (head === "_user" && !has("_user") && userName && has(userName)) return [userName, ...rest];
  if (head === "_char" && !has("_char") && charName && has(charName)) return [charName, ...rest];
  return path;
}

// 回退单元:ZodError 路径截到第一个数字下标之前(数组字段整字段回退)。
// 任一条问题的路径截完为空(根对象出错)就算无法定位,整轮按原行为处理。
// 返回 {paths: string[][], unlocatable}
export function planZodRollback(issues, { data, userName, charName } = {}) {
  if (!Array.isArray(issues) || issues.length === 0) return { paths: [], unlocatable: true };
  const seen = new Set();
  const paths = [];
  for (const it of issues) {
    const raw = Array.isArray(it?.path) ? it.path : [];
    const cut = [];
    for (const seg of raw) {
      if (typeof seg === "number") break;
      cut.push(String(seg));
    }
    if (cut.length === 0) return { paths: [], unlocatable: true };
    const mapped = mapAliasRoot(cut, data, userName, charName);
    const key = JSON.stringify(mapped);
    if (!seen.has(key)) {
      seen.add(key);
      paths.push(mapped);
    }
  }
  // 父路径整体回退时,子路径不用再单独处理
  const pruned = paths.filter(
    (p) => !paths.some((q) => q !== p && q.length < p.length && q.every((s, i) => s === p[i])),
  );
  return { paths: pruned, unlocatable: false };
}

function getPath(obj, path) {
  let cur = obj;
  for (const seg of path) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return { found: false };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

function setPath(obj, path, value) {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (!cur[seg] || typeof cur[seg] !== "object") cur[seg] = {};
    cur = cur[seg];
  }
  cur[path[path.length - 1]] = value;
}

function unsetPath(obj, path) {
  const parent = getPath(obj, path.slice(0, -1));
  if (parent.found && parent.value && typeof parent.value === "object") {
    delete parent.value[path[path.length - 1]];
  }
}

// 把出错路径回退为底座值:底座有值就恢复(深拷贝),没有就删掉。不改动入参。
// 返回 {data, restored, removed}(后两者是点分路径)
export function applyZodRollback(candidate, base, paths) {
  const data = structuredClone(candidate);
  const restored = [];
  const removed = [];
  for (const p of paths || []) {
    if (!Array.isArray(p) || p.length === 0) continue;
    const old = getPath(base, p);
    if (old.found && old.value !== undefined) {
      setPath(data, p, structuredClone(old.value));
      restored.push(p.join("."));
    } else {
      unsetPath(data, p);
      removed.push(p.join("."));
    }
  }
  return { data, restored, removed };
}

// ---- 楼层写入身份 ----
function currentSwipeIndex(m) {
  const n = Number(m?.swipe_id);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// 正文比对形态:缺省只去掉渲染标记与首尾空白。调用方可传 bodyOf 换成与状态提示词一致的清洗,
// 提示词本来就看不见的部分(补读标签之类)被后处理改掉就不算正文变化
function bodyHasher(bodyOf) {
  const norm = typeof bodyOf === "function" ? bodyOf : normalizeFloorBody;
  return (text) => hashText(norm(text));
}

// 发请求前记下目标楼:聊天、楼号、swipe、该 swipe 的发送时间、正文哈希。
// chat 是酒馆的 chat 数组(下标即楼号,mes 为当前 swipe 正文)
export function captureFloorIdentity(chat, chatId, msgId, { bodyOf } = {}) {
  const m = Array.isArray(chat) ? chat[msgId] : undefined;
  if (!m || typeof m !== "object") return null;
  return {
    chatId: chatId ?? null,
    msgId,
    swipeId: currentSwipeIndex(m),
    sendDate: m.send_date ?? null,
    bodyHash: bodyHasher(bodyOf)(m.mes),
  };
}

// 落盘前复核。返回 {verdict, swipeId?, reason?}:
// - same:当前 swipe 就是发请求时那一份(swipe 下标可能因删掉前面的 swipe 而变了)
// - swipe_moved:原 swipe 被切走但正文未变,swipeId 为它现在的下标,应定向写回那一份
// - stale:聊天变了、楼不在了、正文变了或原 swipe 找不到,结果必须丢弃
// - unverified:发请求时没取到身份,按原路径写
// 只比哈希和发送时间,不比对象引用:同一聊天重载后对象重建不算变化;请求期间改一个字也算变化。
// 当前 swipe 对不上时先在其余 swipe 里找原来那一份,找不到才判丢弃:原 swipe 可能因删掉
// 它前面的 swipe 而挪了下标,新 swipe 又恰好占了它原来的下标。
// bodyOf 须与 capture 时相同。
export function verifyFloorIdentity(ident, chat, chatId, { bodyOf } = {}) {
  if (!ident) return { verdict: "unverified" };
  if ((chatId ?? null) !== ident.chatId) return { verdict: "stale", reason: "chat_changed" };
  const m = Array.isArray(chat) ? chat[ident.msgId] : undefined;
  if (!m || typeof m !== "object" || m.is_user) return { verdict: "stale", reason: "floor_missing" };
  const hashOf = bodyHasher(bodyOf);
  const sameBody = (text) => hashOf(text) === ident.bodyHash;
  const cur = currentSwipeIndex(m);
  const swipes = Array.isArray(m.swipes) ? m.swipes : [];
  // 右划生成新回复时,ST 先把 swipe_id 指到还没开格的新下标,mes 与 send_date 要等回复落地
  // 才换:这段时间当前 swipe 还不存在,mes 仍是原 swipe 的正文,不能判 same,要去原 swipe 找
  const pending = swipes.length > 0 && cur >= swipes.length;
  if (!pending && sameBody(m.mes) && (ident.sendDate === null || m.send_date === ident.sendDate)) {
    return { verdict: "same", swipeId: cur };
  }
  const info = Array.isArray(m.swipe_info) ? m.swipe_info : [];
  // 旧数据的 swipe_info 可能没有 send_date,这时只凭正文判定
  const sameDateAt = (k) => {
    const d = info[k]?.send_date;
    return ident.sendDate === null || d === undefined || d === null || d === ident.sendDate;
  };
  const matchesAt = (k) =>
    k !== cur && k >= 0 && k < swipes.length && sameBody(swipes[k]) && sameDateAt(k);
  if (matchesAt(ident.swipeId)) return { verdict: "swipe_moved", swipeId: ident.swipeId };
  const found = swipes.map((_s, k) => k).filter(matchesAt);
  if (found.length === 1) return { verdict: "swipe_moved", swipeId: found[0] };
  if (found.length > 1) return { verdict: "stale", reason: "swipe_ambiguous" };
  // 原 swipe 哪里都找不到:当前 swipe 的发送时间仍对得上,说明正是那一份被改了正文
  const curIsOriginal =
    ident.sendDate !== null ? m.send_date === ident.sendDate : cur === ident.swipeId;
  return { verdict: "stale", reason: curIsOriginal ? "body_changed" : "swipe_gone" };
}

// 读指定 swipe 那一份 message 变量里的 grudge_data(深拷贝);没有、或只剩系统根(面板存回 {}
// 后写回收口挂回的本楼 $meta)时返回 null,按没有数据回退底座。
// 普通对象形态的 variables(提示词模板旧写法)按下标键读,与酒馆助手的兼容规则一致。
export function readSwipeGrudgeData(message, swipeId) {
  const vars = message?.variables;
  const entry = Array.isArray(vars) || isPlainObject(vars) ? vars[swipeId] : undefined;
  const ad = isPlainObject(entry) ? entry.grudge_data : undefined;
  return isPlainObject(ad) && Object.keys(ad).some((k) => !isSystemRootKey(k))
    ? structuredClone(ad)
    : null;
}

// ---- 按 swipe 分份的 message 变量 ----
// 存储形态与酒馆助手一致:variables 是长度随 swipes 的数组,第 k 份属于第 k 个 swipe。
// 普通对象形态(提示词模板旧写法)按酒馆助手同样的规则转成数组;长度不足或有空洞时用 {} 补到 swipeId。
export function ensureSwipeVariables(message, swipeId) {
  const n = Array.isArray(message.swipes) && message.swipes.length ? message.swipes.length : 1;
  let vars = message.variables;
  if (Array.isArray(vars)) {
    // 原数组就地补齐
  } else if (isPlainObject(vars)) {
    const obj = vars;
    vars = Array.from({ length: n }, (_v, i) => obj[i] ?? {});
  } else {
    vars = Array.from({ length: n }, () => ({}));
  }
  for (let i = 0; i <= swipeId; i++) {
    if (vars[i] === undefined || vars[i] === null) vars[i] = {};
  }
  message.variables = vars;
  return vars;
}

// 删 swipe 后对齐:ST 删掉 swipes[swipeId] 时不动 variables,这里删掉对应那一份。
// doneMarks(WeakMap<message, 标记>)是一次性标记,防同一次删除被处理两次。标记记的是
// 对齐完成后的形态(被删下标、剩余 swipe 数、剩余 variables 份数、剩余正文哈希),同一次
// 删除再来一遍时形态完全一致;之后新生成的 swipe 写过变量再删同一下标,variables 份数
// 已经变了,不会被误判为重复。
// 酒馆助手与提示词模板也注册了这个事件的对齐处理器,目前因载荷形态不符不生效;它们哪天
// 修好并先于这里执行时,这一份已经被删过。variables 份数多于 swipes 说明还没人删;不多于时
// 可能已删过,也可能后来的 swipe 从没写过变量,这时看被删下标上那一份落盘时记下的正文哈希:
// 正属于现在占着这个下标的 swipe,就是已对齐,不再删。没有哈希(旧数据)时照删。
// 返回 {action: spliced | object_form | skip, ...}
function alignMark(swipeId, swipes, varsLen) {
  return `${swipeId}|${swipes.length}|${varsLen}|${hashText(swipes.join("\u0000"))}`;
}

function entryBelongsToSwipe(entry, swipeText, hashOf) {
  const h = isPlainObject(entry) ? entry.grudge_data?.[META_ROOT]?.body_hash : undefined;
  return (
    typeof h === "string" &&
    h !== "" &&
    typeof swipeText === "string" &&
    h === hashOf(swipeText)
  );
}

// bodyOf 须与落盘时算 body_hash 的清洗相同
export function alignSwipeVariables(message, swipeId, doneMarks, { bodyOf } = {}) {
  if (!message || typeof message !== "object") return { action: "skip", why: "no_message" };
  if (!Number.isInteger(swipeId) || swipeId < 0) return { action: "skip", why: "bad_swipe_id" };
  const vars = message.variables;
  if (isPlainObject(vars)) return { action: "object_form" };
  if (!Array.isArray(vars)) return { action: "skip", why: "no_variables" };
  if (swipeId >= vars.length) return { action: "skip", why: "beyond_variables" };
  const swipes = Array.isArray(message.swipes) ? message.swipes : [];
  if (doneMarks && doneMarks.get(message) === alignMark(swipeId, swipes, vars.length)) {
    return { action: "skip", why: "already_aligned" };
  }
  if (
    vars.length <= swipes.length &&
    entryBelongsToSwipe(vars[swipeId], swipes[swipeId], bodyHasher(bodyOf))
  ) {
    if (doneMarks) doneMarks.set(message, alignMark(swipeId, swipes, vars.length));
    return { action: "skip", why: "aligned_by_other" };
  }
  const varsLenBefore = vars.length;
  const hadGrudgeData = !!(isPlainObject(vars[swipeId]) && vars[swipeId].grudge_data);
  vars.splice(swipeId, 1);
  if (doneMarks) doneMarks.set(message, alignMark(swipeId, swipes, vars.length));
  return {
    action: "spliced",
    varsLenBefore,
    varsLenAfter: vars.length,
    swipesLenAfter: swipes.length,
    hadGrudgeData,
  };
}

// ---- 本楼 $meta ----
// 状态落盘写的每楼字段:不从前一楼继承,不经过模型输出与合并
export function buildStatusMeta({
  bodyHash = null,
  model = null,
  attempts = null,
  formatAttempt = null,
  finishReason = null,
  usage = null,
} = {}) {
  return {
    v: STATUS_META_VERSION,
    pipeline: STATUS_PIPELINE,
    body_hash: bodyHash,
    model: model || null,
    attempts,
    format_attempt: formatAttempt,
    finish_reason: finishReason ?? null,
    cache_hit: usage?.prompt_cache_hit_tokens ?? null,
    usage: usage
      ? {
          prompt_tokens: usage.prompt_tokens ?? null,
          completion_tokens: usage.completion_tokens ?? null,
          prompt_cache_hit_tokens: usage.prompt_cache_hit_tokens ?? null,
          prompt_cache_miss_tokens: usage.prompt_cache_miss_tokens ?? null,
          reasoning_tokens: usage.reasoning_tokens ?? null,
        }
      : null,
  };
}

// 本楼新 $meta = 本楼现有 $meta 上覆盖本次落盘的字段;保留其余字段,是为了让以后各期写进
// $meta 的本楼数据不被这一期的落盘抹掉。写回收口从不把别楼的 $meta 带进来,但提示词模板的
// 变量继承会把前一楼整份变量克隆进新楼或新 swipe;现有 $meta 记的正文哈希与本次不同,
// 就说明它属于别的正文,不继承它的字段。
export function mergeStatusMeta(floorMeta, fresh) {
  const cur = isPlainObject(floorMeta) ? floorMeta : {};
  const next = fresh || {};
  const otherBody =
    typeof cur.body_hash === "string" &&
    typeof next.body_hash === "string" &&
    cur.body_hash !== next.body_hash;
  return { ...(otherBody ? {} : cur), ...next };
}
