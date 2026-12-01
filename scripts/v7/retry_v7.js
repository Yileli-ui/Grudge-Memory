// v7 格式失败的重试说明(D3 六):接在 user 消息末尾,每次尝试从同一份 baseMessages 生成、不叠加。
// 只写抽象规则,不贴模型原文、不带行号(重试请求不含上次回复,行号对模型没有意义);
// 具体项只给路径与类别名,整段不超过 300 字(沿用 status_safety.js 的上限与截断方式)。
// 纯函数,不碰 window、DOM 与 SillyTavern。
import { decodePathKey, quoteSeg } from "./paths.js";

export const RETRY_NOTICE_MAX_V7 = 300;
const DETAIL_ITEMS = 3;
const DETAIL_PATH_MAX = 40;

// 失败码 → 原因名(v7 整次失败的全部取值;engine 由 runner 在引擎异常时记)
export const V7_FAIL_CODES = Object.freeze({
  empty: "回复为空",
  no_block: "缺少变更块",
  all_invalid: "没有可用的行",
  invalid_majority: "多数行不可用",
  truncated: "输出被截断",
  engine: "处理出错",
});

// 两种"行不可用"共用的写法提醒;簿册一句只在有模块启用时出现
function lineRules(anyModule) {
  const books = anyModule ? ",簿册写 簿名.行键.栏目名" : "";
  return (
    "每行只能是覆盖、追加、减少、删除四种写法之一;路径逐字沿用【当前状态】与【模块规格】中的写法," +
    "单例区写 区名.字段名,字典区写 区名.条目名.字段名" +
    books +
    ";列表字段每行只写一项。"
  );
}

// 各失败码的说明句(逐字全文见 D3 六 1)
export function retrySentencesV7({ anyModule = false } = {}) {
  return {
    empty: "上一次回复没有任何内容。本次必须输出变更块;本轮没有变化时,输出不含操作行的空块。",
    no_block:
      "上一次回复中没有找到变更块。本次只输出一个变更块,第一行是 <grudge_ops>,最后一行是 </grudge_ops>,块外不写任何文字。",
    all_invalid: "上一次回复的变更块中没有一行可用。" + lineRules(anyModule),
    invalid_majority: "上一次回复的变更块中多数行不可用。" + lineRules(anyModule),
    truncated:
      "上一次回复超出长度上限被截断。本次只写本轮发生变化的字段,不重复未变化的内容,并写出闭合的 </grudge_ops>。",
    engine: "上一次回复未能处理。本次严格按【输出契约】重新输出变更块。",
  };
}

// 具体项的类别名:丢弃原因码的中文名(D0 五(九)),另加解析层的超行与 JSON 守门原因
const CATEGORY_NAMES = Object.freeze({
  bad_syntax: "写法不符",
  no_operator: "缺少运算符",
  empty_value: "值为空",
  bad_path: "路径不合法",
  unknown_root: "未知区",
  unknown_field: "未知字段",
  bad_item_ref: "编号不存在",
  multi_item_ref: "多重编号",
  item_gone: "编号对应项已变",
  over_limit: "超出行数上限",
  system_field: "系统字段",
  locked: "已锁定",
  protected_delete: "受保护删除",
  module_disabled: "模块未启用",
  underscore_key: "下划线键",
  compat_slot: "兼容槽不可写",
  user_as_char: "主角写进角色区",
  needs_confirm: "需二次确认",
  bad_enum: "取值不在封闭集",
  ambiguous_enum: "取值有多个候选",
  bad_number: "不是数字",
  not_numeric: "当前值不是纯数字",
  bad_format: "格式不符",
  bad_operator: "运算符不适用",
  append_only: "只增不减",
  target_missing: "目标不存在",
  target_exists: "改名目标已存在",
  no_sheet_block: "本轮无档案块",
  too_long: "超长已截断",
  missing_required: "缺必填",
  overlay_conflict: "覆盖层重放失败",
});

// parseAndGuardStatusDelta 的失败码 → 类别名(no_block 且 JSON 守门失败时作具体项)
const GUARD_NAMES = Object.freeze({
  empty: "回复内容为空",
  json_parse: "JSON 语法不合法",
  error_body: "回复是错误信息",
  not_object: "更新内容的类型不对",
  unknown_roots: "顶层键无法识别",
  no_known_root: "缺少已知状态区",
});

// 类别名只取上面两张表;认不出的码返回 null,由调用方丢掉该项(类别名不自造)
function categoryName(code) {
  if (typeof code !== "string") return null;
  if (Object.hasOwn(CATEGORY_NAMES, code)) return CATEGORY_NAMES[code];
  if (Object.hasOwn(GUARD_NAMES, code)) return GUARD_NAMES[code];
  return null;
}

function clipText(s, max) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : t;
}

const KEY_MARK = /#(?:t:|new:|add:|rename)/;

// 路径文本:段数组按 quoteSeg 拼接;路径键先解码去掉项标记,只留段
function pathText(item) {
  const segs = Array.isArray(item.segs) ? item.segs : Array.isArray(item.path) ? item.path : null;
  if (segs) return segs.map(quoteSeg).join(".");
  if (typeof item.path !== "string" || !item.path) return "";
  if (KEY_MARK.test(item.path)) return decodePathKey(item.path).segs.map(quoteSeg).join(".");
  return item.path;
}

// 具体项:"<路径文本>(<类别名>)",没有路径时只给类别名;行号与原文一律不用。
// 字符串项与对象项的码都只认原因码与守门码,认不出的整项丢掉:
// 调用方误传的模型原文不会被带进重试说明,也不会出现设计之外的类别名
function formatItem(item) {
  if (typeof item === "string") return categoryName(item) || "";
  if (!item || typeof item !== "object") return "";
  const cat = categoryName(item.code);
  if (!cat) return "";
  const path = clipText(pathText(item), DETAIL_PATH_MAX);
  return path ? `${path}(${cat})` : cat;
}

// failure:{code, items, anyModule, jsonGuard}。items 为 {code, path|segs} 或原因码字符串;
// no_block 且带 jsonGuard(守门失败)时,具体项为守门原因类别名。
export function buildRetryNoticeV7(failure) {
  const code = failure?.code;
  const sentences = retrySentencesV7({ anyModule: !!failure?.anyModule });
  const known = Object.hasOwn(sentences, code);
  const head = known ? sentences[code] : sentences.engine;
  if (!known) return head;

  let raw = Array.isArray(failure?.items) ? failure.items : [];
  const guardCode = failure?.jsonGuard && !failure.jsonGuard.ok ? failure.jsonGuard.code : null;
  if (code === "no_block" && guardCode) raw = [guardCode];
  const items = [];
  for (const it of raw) {
    const text = formatItem(it);
    if (text && !items.includes(text)) items.push(text);
    if (items.length >= DETAIL_ITEMS) break;
  }
  const detail = items.length ? `,涉及 ${items.join("、")}` : "";
  const text = `${head}上次失败原因:${V7_FAIL_CODES[code]}${detail}。`;
  return text.length > RETRY_NOTICE_MAX_V7 ? text.slice(0, RETRY_NOTICE_MAX_V7 - 1) + "…" : text;
}
