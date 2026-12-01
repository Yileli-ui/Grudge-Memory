// 状态根键治理 + 模型增量守门 + 整块写回的 $meta 收口。
// 本文件只依赖 utils.js 里的纯函数,不碰任何浏览器全局,tests/ 下的单测直接 import。
import {
  deepMergeUpdates,
  extractJsonResult,
  isSystemRootKey,
  toStatusView,
} from "./utils.js";

// ---- 根键全集 ----
// 落地归一只保留白名单里的根(不管模块是否启用),名单外的非 null 顶层键会被删掉。
// 所以名字一旦写进过任何楼层的数据就不能从名单里移除,否则下一次落地就把那部分数据抹掉;
// 其它各期的"切回旧版"也依赖旧代码认得新数据。从未写入过数据的名字可以移除,没有迁移成本。
export const CORE_ROOTS = Object.freeze([
  "世界", "_user", "_char", "女性角色", "男性角色", "角色档案",
]);

// 系统专用根:模型看不见也写不了,只由代码按楼写入,不随快照从前一楼复制
export const META_ROOT = "$meta";

// 预留模块根:由 grudge_memory_system.status.enabled_modules 按名开启。
// 名字不能和角色字段同名:外层包裹破损时,守门会把捞到的角色内层对象误当成合法模块根。
export const MODULE_ROOTS = Object.freeze(["势力簿", "地点簿", "近期目标"]);

// 设置里没有 enabled_modules 时的缺省启用清单(2026-10-01 用户定:地点簿、势力簿默认开,近期目标默认关)。
// 只在代码里,不写进设置;设置里有这个键(哪怕是空数组)就以设置为准
export const DEFAULT_ENABLED_MODULES = Object.freeze(["势力簿", "地点簿"]);

export const ALL_ROOTS = Object.freeze([...CORE_ROOTS, META_ROOT, ...MODULE_ROOTS]);

// 思考/包裹类噪音键 —— 无论出现在增量还是落地数据里都该清掉
export const NOISE_ROOT_KEYS = Object.freeze([
  "Thinking", "thinking", "Reasoning", "reasoning", "思考", "分析",
  "JSON", "json", "mindful_prelude", "Analysis", "analysis",
]);

// 模型偶发的英文/变体键名 → 正名(中文 schema 下最高频的漂移就是 world/user)。
// 存储根键仍是字面 _user:createRenderContext 与 Zod 回写都依赖它。
export const ROOT_ALIASES = Object.freeze({
  world: "世界", World: "世界", WORLD: "世界",
  user: "_user", User: "_user", _User: "_user", USER: "_user",
  _用户: "_user", 用户: "_user", 主角: "_user",
  female_characters: "女性角色", FemaleCharacters: "女性角色",
  male_characters: "男性角色", MaleCharacters: "男性角色",
  chara_sheets: "角色档案", character_sheets: "角色档案", 档案: "角色档案",
});

// 导出给 v7 各模块共用(itemToken、metaCompareKey 等)
export function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// 下标取值必须走 hasOwn:constructor/toString 这类键会取到原型属性
function canonicalRootKey(k) {
  if (ALL_ROOTS.includes(k)) return k;
  return Object.hasOwn(ROOT_ALIASES, k) ? ROOT_ALIASES[k] : undefined;
}

// 设置里的启用清单只认 MODULE_ROOTS 里的名字;不是数组按未启用处理
export function sanitizeEnabledModules(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((m) => MODULE_ROOTS.includes(m)))];
}

// 读设置里的启用清单:键缺失(undefined 或 null)取缺省清单,否则按 sanitizeEnabledModules 归一
export function resolveEnabledModules(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_ENABLED_MODULES];
  return sanitizeEnabledModules(raw);
}

// 顶层键归一化。两种用途不能混用:
// - landing(默认):整份状态落地(合并产物)。噪音删 → 别名并入正名 → 全集白名单
//   原样保留(含 $meta 与所有模块根,不看值类型、不看是否启用)→ 其余非 null 丢弃。
// - delta:模型增量。别名先解析(_User、_用户 才能归到 _user)→ 系统根一律剥掉
//   (值为 null 也剥,代码层禁止模型删 $meta)→ 模块根未启用、值不是字典、或是空
//   字典的剥掉(空字典在 deepMergeUpdates 里会把底座的空模块根整根带走;null 同理
//   禁止整根删除)→ 核心根照旧 → 陌生键非 null 丢弃。
// 两种模式下陌生顶层的 null 都保留:GC 清旧 schema 残留根要用。
// 别名与正名同时出现时 deepMerge,后出现者为新值覆盖旧。
export function normalizeRootKeys(obj, { mode = "landing", enabledModules = [] } = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const isDelta = mode === "delta";
  const enabled = isDelta ? sanitizeEnabledModules(enabledModules) : [];
  const out = {};
  const dropped = [];
  const systemStripped = [];
  const moduleDisabled = [];
  const moduleBadValue = [];
  for (const [k, v] of Object.entries(obj)) {
    if (NOISE_ROOT_KEYS.includes(k)) continue;
    const canonical = canonicalRootKey(k);
    if (isDelta) {
      const key = canonical ?? k;
      if (isSystemRootKey(key)) {
        systemStripped.push(k);
        continue;
      }
      if (MODULE_ROOTS.includes(key)) {
        if (!enabled.includes(key)) {
          moduleDisabled.push(k);
          continue;
        }
        if (!isPlainObject(v)) {
          moduleBadValue.push(k);
          continue;
        }
        if (Object.keys(v).length === 0) continue;
      }
    }
    if (canonical) {
      if (isPlainObject(out[canonical]) && isPlainObject(v)) {
        out[canonical] = deepMergeUpdates(out[canonical], v);
      } else {
        out[canonical] = v;
      }
    } else if (v === null) {
      out[k] = null; // 删除指令保留(GC 清旧 schema 残留用)
    } else {
      dropped.push(k);
    }
  }
  if (dropped.length) {
    console.warn(
      `[记恶 守门] 丢弃陌生顶层键: ${dropped.join(", ")}(若为模型新变体,请加入 ROOT_ALIASES)`,
    );
  }
  if (systemStripped.length) {
    console.warn(
      `[记恶 守门] 剥掉模型写入的系统根: ${systemStripped.join(", ")}(系统根只由代码写入)`,
    );
  }
  if (moduleDisabled.length) {
    console.warn(
      `[记恶 守门] 剥掉未启用的模块根: ${moduleDisabled.join(", ")}`,
    );
  }
  if (moduleBadValue.length) {
    console.warn(
      `[记恶 守门] 剥掉值不是字典的模块根: ${moduleBadValue.join(", ")}(模块根不可整根删除或改写成非字典)`,
    );
  }
  return out;
}

// 🛡️ 长期记忆字段:模型设 null 时拒绝删除(剥离该 null 指令 → deepMerge 保留旧值)。
// 角色档案(DNA等生图档案,逐字稳定)整区/单角色不可 null 删;角色的累积型长期
// 字段(基本设定锚点 / NSFW经历 / NSFW癖好)不可 null 删。
// 注意:整个角色(女性角色.X=null)的删除不在这里处理 —— 判断要看底座里是不是
// 真角色,见 status_logic.js 的 retainCharactersOnDelete(在合并前调用)。
const PROTECTED_CHAR_FIELDS = ["基本设定", "NSFW经历", "NSFW癖好", "衣柜", "服饰tag"];
// 世界级累积字段(按点累加,不可被 null 抹除)
const PROTECTED_WORLD_FIELDS = ["环境设定", "规则设定"];
export function stripProtectedDeletions(updates) {
  if (!updates || typeof updates !== "object" || Array.isArray(updates))
    return updates;
  const u = structuredClone(updates);
  let stripped = 0;

  // 世界累积字段被 null 删 → 撤销(环境设定/规则设定 是按点累加的长期约束)
  if (u.世界 && typeof u.世界 === "object") {
    for (const f of PROTECTED_WORLD_FIELDS) {
      if (u.世界[f] === null) {
        delete u.世界[f];
        stripped++;
      }
    }
  }

  // 角色档案:整区或单角色被 null 删 → 撤销
  if (u.角色档案 === null) {
    delete u.角色档案;
    stripped++;
  } else if (u.角色档案 && typeof u.角色档案 === "object") {
    for (const k of Object.keys(u.角色档案)) {
      if (u.角色档案[k] === null) {
        delete u.角色档案[k];
        stripped++;
      }
    }
    if (Object.keys(u.角色档案).length === 0) delete u.角色档案;
  }

  // 角色长期累积字段被 null 删 → 撤销(整个角色=null 不拦,那是退场)
  for (const group of ["女性角色", "男性角色"]) {
    if (!u[group] || typeof u[group] !== "object") continue;
    for (const name of Object.keys(u[group])) {
      const ch = u[group][name];
      if (!ch || typeof ch !== "object") continue; // null=删角色,放行
      for (const f of PROTECTED_CHAR_FIELDS) {
        if (ch[f] === null) {
          delete ch[f];
          stripped++;
        }
      }
    }
  }

  if (stripped > 0) {
    console.log(
      `[记恶 守门] 🛡️ 拦截 ${stripped} 处对长期字段(档案/基本设定/NSFW)的 null 删除,保留旧值`,
    );
  }
  return u;
}

// 原始增量里不算实质内容的顶层项:噪音键、对系统根或模块根的 null、空字典的模块根。
// 只含这些时返回合法空更新 —— GC 提示词会让模型对非核心根输出 null,不能因此判整轮
// 失败;模型只写了未启用模块根的实际内容时仍判失败,保留重试与上报。
function isNoOpRootEntry(k, v) {
  if (NOISE_ROOT_KEYS.includes(k)) return true;
  const key = canonicalRootKey(k) ?? k;
  const isModule = MODULE_ROOTS.includes(key);
  if (v === null && (isModule || isSystemRootKey(key))) return true;
  return isModule && isPlainObject(v) && Object.keys(v).length === 0;
}

// 🛡️ 统一 LLM 输出守门层(2026-06 P1):状态更新与 GC 校准共用的单一收口。
// 历史上 char map 污染 / 数组拦截 / error JSON 透传等事故全因解析检查散落多处、
// 各路径不一致(GC 路径曾完全无类型守门)。今后任何"副 API 文本 → 状态增量"
// 都必须走这一个函数,新检查只加在这里。
// opts.enabledModules:当前启用的模块根,模型只能写这些模块。
// 返回:{ ok, updates, isEmpty, reason, code, detail }
//   code / detail:失败类型与具体项(键名最多 3 个),供重试纠错说明使用;reason 文案不变(GC 报错在用)
//   ok=false        → 输出非法,调用方必须放弃本轮(绝不写入)
//   ok=true,isEmpty → 合法但无变更,调用方按"无变化"处理
export function parseAndGuardStatusDelta(responseText, { enabledModules = [] } = {}) {
  if (
    !responseText ||
    typeof responseText !== "string" ||
    responseText.trim().length === 0
  ) {
    return { ok: false, code: "empty", reason: "副API返回内容为空" };
  }

  const rawResult = extractJsonResult(responseText);
  const payload =
    Array.isArray(rawResult) && rawResult.length > 0 ? rawResult[0] : rawResult;

  if (!payload) {
    return {
      ok: false,
      code: "json_parse",
      reason:
        "JSON 解析失败(宽容修复后仍不合法,多为引号未转义;可截控制台 Raw 原文排查)",
    };
  }

  // 模型把 API 错误体当结果吐回来({error:...} / {code:...} / {detail:...})
  if (
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    (payload.error || payload.code || payload.detail)
  ) {
    return {
      ok: false,
      code: "error_body",
      reason: "JSON 包含错误信息: " + JSON.stringify(payload).slice(0, 200),
    };
  }

  // 包裹形态下钻(2026-06 实测三连事故:Thinking+JSON 包裹 / world 英文键 /
  // updates 值为字符串或数组)。模型输出形态会持续漂移,这里把常见包裹键的
  // 三种值形态全兜住:plain object 直接用;字符串尝试 JSON.parse;数组取
  // 其中的对象元素浅合并(多元素=多段部分更新)。
  let updates = payload;
  if (typeof payload === "object" && !Array.isArray(payload)) {
    for (const wrapKey of ["updates", "Updates", "JSON", "json", "output", "result"]) {
      let inner = payload[wrapKey];
      if (inner == null) continue;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {
          continue;
        }
      }
      if (Array.isArray(inner)) {
        const objs = inner.filter(
          (e) => e && typeof e === "object" && !Array.isArray(e),
        );
        if (!objs.length) continue;
        inner = objs.reduce((acc, e) => ({ ...acc, ...e }), {});
      }
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        updates = inner;
        break;
      }
    }
  }

  // plain object 守门(2026-05-28 char map 污染 bug 的根治点):
  // 字符串会被下游 for-in 逐字符拆成 {0:'3',1:'4',...},数组语义也非法
  if (typeof updates !== "object" || updates === null || Array.isArray(updates)) {
    const actualType = Array.isArray(updates) ? "array" : typeof updates;
    return {
      ok: false,
      code: "not_object",
      detail: [actualType],
      reason: `提取的更新不是合法状态对象(类型 ${actualType})`,
    };
  }

  const enabled = sanitizeEnabledModules(enabledModules);
  // 键名归一化 + 噪音剥离 + 系统根/未启用模块剥离 + 陌生顶层丢弃(见 normalizeRootKeys)
  const rawUpdates = updates;
  const keysBeforeNorm = Object.keys(rawUpdates);
  updates = normalizeRootKeys(rawUpdates, { mode: "delta", enabledModules: enabled });
  // 🛡️ 删除保护(2026-06):长期记忆字段被模型 partial-update 误设 null 而消失
  //(实测 DNA档案/NSFW经历/基本设定 被无差别 null 删除)。这些字段要改只能给
  // 新值,不能靠 null 抹除 —— 剥离对它们的 null 删除指令,保留旧值。
  updates = stripProtectedDeletions(updates);

  if (Object.keys(updates).length === 0) {
    // 原本就空(或只有无操作项)→ 合法空更新;有实质键却被全部丢弃 → 模型跑题,显式拦截
    const hadSubstance = keysBeforeNorm.some(
      (k) => !isNoOpRootEntry(k, rawUpdates[k]),
    );
    if (hadSubstance) {
      return {
        ok: false,
        code: "unknown_roots",
        detail: keysBeforeNorm.slice(0, 3),
        reason: `增量顶层键全部无法识别(实际键: ${keysBeforeNorm.slice(0, 5).join(", ")})`,
      };
    }
    return { ok: true, updates: {}, isEmpty: true };
  }

  // 🛡️ root 键白名单检查:归一化后仍不含任何已知顶层区(且无删除指令)
  // → 不是状态输出,拦截。已知区只算核心根和已启用的模块。
  if (
    !Object.keys(updates).some(
      (k) => CORE_ROOTS.includes(k) || enabled.includes(k) || updates[k] === null,
    )
  ) {
    return {
      ok: false,
      code: "no_known_root",
      detail: Object.keys(updates).slice(0, 3),
      reason: `增量不含任何已知顶层区(实际键: ${Object.keys(updates).slice(0, 5).join(", ")})`,
    };
  }

  return { ok: true, updates, isEmpty: false };
}

// 整块写回的 $meta 收口:结果一律带本楼现有的 $meta,调用方数据里自带的 $meta
// (可能继承自前一楼,或来自不含 $meta 的面板视图)一律丢掉。本楼没有 $meta 时结果
// 也没有。要给本楼写新的 $meta 只能经 opts.meta 显式传入:传值即整份替换;传函数时
// 以本楼现有 $meta 为参数、返回值为新 $meta(在写入回调里读实时值,供"只更新自己那几个
// 字段"的写入方使用)。不改动入参。
export function withFloorMeta(next, floorCurrent, { meta } = {}) {
  if (!isPlainObject(next)) return next;
  const out = { ...next };
  delete out[META_ROOT];
  const currentMeta = isPlainObject(floorCurrent) ? floorCurrent[META_ROOT] : undefined;
  const floorMeta =
    typeof meta === "function"
      ? meta(currentMeta)
      : meta !== undefined
        ? meta
        : currentMeta;
  if (floorMeta !== undefined) out[META_ROOT] = floorMeta;
  return out;
}

// 键序无关的 JSON 序列化(undefined 字段按 JSON 规则省略,与落盘后的形态一致)
export function stableJson(value) {
  return JSON.stringify(value, (_k, v) =>
    isPlainObject(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  );
}

// "无变化就跳过写入"的判定:只比业务视图,且与键序无关。$meta 写入时一律取本楼
// 现有值,不参与比较;Zod passthrough 会把未知根挪到已知根之后,按字符串直接比较
// 会把键序变化当成数据变化,每轮重复写楼。
export function isSameStatusView(a, b) {
  return stableJson(toStatusView(a ?? {})) === stableJson(toStatusView(b ?? {}));
}

// 世界书条目内容由酒馆助手原生宏展开,那边只排除 $ 开头的键,过滤不到系统根。
// 整块取 grudge_data 的宏换成走本插件过滤的 {{GRUDGE_BASE_STATUS}},直取系统根的宏置空,
// 直取近期目标的宏同样置空(近期目标只经主模型宏的闸门放行,规格一(六)6),取其余业务路径的宏原样保留。
// 子路径可以是句点写法,也可以是方括号写法(['键']、["键"]、[键]):酒馆助手按 lodash 取值,两种取到同一处
const MESSAGE_GRUDGE_MACRO =
  /\{\{(?:get|format)_message_variable::grudge_data((?:\s*[.[][^}]*)?)\}\}/g;
const SUB_FIRST_SEG = /^\s*(?:\.([^.[]*)|\[\s*(['"]?)([^\]]*?)\2\s*\])/;
const GOAL_ROOT_KEY = "近期目标";
export function sanitizeStatusTemplate(template) {
  return String(template ?? "").replace(MESSAGE_GRUDGE_MACRO, (m, sub) => {
    if (!sub) return "{{GRUDGE_BASE_STATUS}}";
    const hit = SUB_FIRST_SEG.exec(sub);
    const first = hit ? String(hit[1] ?? hit[3] ?? "").trim() : "";
    return isSystemRootKey(first) || first === GOAL_ROOT_KEY ? "" : m;
  });
}
