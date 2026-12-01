export function escapeHtml(text) {
  if (!text) return text;
  return text
    .toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 获取当前的上下文数据 (User, Char, Persona 等)
 * 集中管理，方便所有模块调用
 */
export function getContextData() {
  const context = SillyTavern.getContext();

  // 1. 获取角色信息
  const charId = context.characterId;
  let charName = "Character";
  let charDesc = "";

  if (
    context.characters &&
    charId !== undefined &&
    context.characters[charId]
  ) {
    const charData = context.characters[charId];
    charName = charData.name || "Character";
    charDesc = charData.description || "";
  }

  // 2. 获取用户信息 (优先从 PowerUser 设置获取，其次全局变量)
  const powerSettings = context.powerUserSettings;
  let userName = "User";
  let userPersona = "";

  if (powerSettings) {
    userPersona = powerSettings.persona_description || "";
    userName = powerSettings.persona_name || context.name1 || "User";
  } else {
    userName = context.name1 || "User";
  }

  // 3. (可选) 获取群组信息
  let groupName = "";
  if (context.groupId && context.groups) {
    groupName = context.groups[context.groupId]?.name || "";
  }

  return { charName, charDesc, userName, userPersona, groupName };
}

/**
 * 创建标准化渲染上下文 (核心函数)
 * 将原始数据包装，并注入 _user, _char 等别名
 * * @param {Object} rawData - 原始 grudge_data (例如: { "Player": {HP:10}, "Alice": {HP:20} })
 * @returns {Object} - 注入了别名的新对象
 */
export function createRenderContext(rawData) {
  // 1. 浅拷贝原始数据，避免污染源数据
  // 注意：这里用浅拷贝是为了让 _user 和 源数据 指向同一个内存地址
  // 修改 _user.HP 会同步修改 Player.HP (如果在 JS 逻辑中操作的话)
  const context = { ...rawData };

  // 2. 获取当前的 User 和 Char 名字
  const { userName, charName } = getContextData();

  // 3. 注入 _user 别名
  // 🔥 修复(2026-06):v2 schema 用【字面 _user】作存储根键(4 顶层之一)。
  // 若 rawData 已含字面 _user,绝不能覆盖它 —— 否则下面 else 的 context._user={}
  // 会把真实的 信息/持有物品/持有金钱 清空,再被 status_zod 的 delete 抹掉→静默丢数据。
  // 仅当数据用【真名存储】(没有字面 _user)时,才建真名→_user 的别名。
  if (Object.prototype.hasOwnProperty.call(rawData, "_user")) {
    // 字面 _user 已存在(我们的 v2 schema),spread 已带入 context,原样保留
  } else if (userName && rawData[userName]) {
    Object.defineProperty(context, "_user", {
      value: rawData[userName],
      enumerable: true,
      writable: false,
    });
  } else {
    context["_user"] = {};
  }

  // 4. 注入 _char 别名(同理:字面 _char 已存在则保留)
  if (Object.prototype.hasOwnProperty.call(rawData, "_char")) {
    // 字面 _char 已存在,原样保留
  } else if (charName && rawData[charName]) {
    Object.defineProperty(context, "_char", {
      value: rawData[charName],
      enumerable: true,
      writable: false,
    });
  } else {
    context["_char"] = {};
  }

  return context;
}

// 顶层系统根:$ 开头的键(本插件的 $meta;酒馆助手的原生变量宏也会自动隐藏这类键),
// 以及除 _user、_char 以外所有下划线开头的键。只在顶层判定,嵌套的键(比如以 _ 开头的
// 角色名)不算。
const VISIBLE_UNDERSCORE_ROOTS = ["_user", "_char"];
export function isSystemRootKey(key) {
  return (
    typeof key === "string" &&
    (key.startsWith("$") ||
      (key.startsWith("_") && !VISIBLE_UNDERSCORE_ROOTS.includes(key)))
  );
}

// 状态的对外视图:去掉顶层系统根后的浅拷贝,不改动入参;非对象原样返回。
// 凡是把状态交给模型、宏、面板显示的出口都先过这里。不能并进 createRenderContext
// (Zod 用它生成要落盘的数据,放进去会在状态更新时抹掉 $meta)或 objectToYaml
// (通用序列化,其它作用域的变量也走它)。
export function toStatusView(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const view = { ...data };
  for (const key of Object.keys(view)) {
    if (isSystemRootKey(key)) delete view[key];
  }
  return view;
}

// message 变量路径是否直指 grudge_data 下的系统根。这类路径对外一律视为不存在。
export function isSystemStatusPath(keyPath) {
  const segs = String(keyPath || "").split(".");
  return segs[0] === "grudge_data" && segs.length > 1 && isSystemRootKey(segs[1]);
}

// 近期目标只经主模型宏的闸门放行;旁路读取(原生变量宏、processMacros、getVariableValueByString)
// 取 grudge_data.近期目标 及其子路径一律零痕迹(规格一(六)8)。酒馆助手的原生宏按 lodash 取值,
// 方括号写法(带引号或不带)与句点写法取到的是同一处,一并认
const GOAL_ROOT_KEY = "近期目标";
const GOAL_PATH_RE = /^grudge_data\s*(?:\.\s*|\[\s*['"]?\s*)近期目标(?:\s*['"]?\s*\])?\s*(?:$|[.[])/;
export function isGoalStatusPath(keyPath) {
  return GOAL_PATH_RE.test(String(keyPath || "").trim());
}

// 整块取 grudge_data 的旁路视图:去系统根,再去近期目标
function auxStatusView(data) {
  const view = toStatusView(data);
  if (!view || typeof view !== "object" || Array.isArray(view) || !(GOAL_ROOT_KEY in view)) return view;
  const out = { ...view };
  delete out[GOAL_ROOT_KEY];
  return out;
}

// grudge_data 有没有业务数据(去掉系统根后至少一个键);只剩 $meta 的对象与空对象都不算
function hasStatusBusiness(data) {
  const view = toStatusView(data);
  return !!view && typeof view === "object" && !Array.isArray(view) && Object.keys(view).length > 0;
}

export const customMacroReplacers = [];

/**
 * 宏替换核心函数 - 修复版 (支持 YAML/JSON 区分)
 * @param {string} text - 原始文本
 * @returns {string} - 替换后的文本
 */
export function processMacros(text) {
  if (!text) return "";
  // 预处理标准占位符
  let result = text.replace(
    /\{\{(status|grudge_data|GRUDGE_STATUS)\}\}/gi,
    "{{format_message_variable::grudge_data}}",
  );
  // ============================================================
  // ✨ 阶段 1.5: 执行 记恶 插件内部动态注册的自定义宏
  // ============================================================
  customMacroReplacers.forEach((rule) => {
    result = result.replace(rule.regex, rule.replacer);
  });

  // ============================================================

  // grudge_data 下的系统根路径一律按不存在处理。下面的通用正则不认 $(别的变量里 $ 开头的键
  // 留给酒馆助手自己的宏,它按惯例隐藏这类键),$meta 的路径只能在这里先拦掉。
  // 近期目标及其子路径在这里一律置空(零痕迹;方括号写法下面的通用正则不认,原样留下会由酒馆助手展开,
  // 所以也在这里拦)
  result = result.replace(
    /\{\{(?:get|format)_message_variable::(grudge_data\s*[.[][^}]*)\}\}/g,
    (match, keyPath) =>
      isGoalStatusPath(keyPath) ? "" : isSystemStatusPath(keyPath) ? "N/A" : match,
  );

  // 阶段 1: 拦截并处理 TavernHelper 变量宏

  // ============================================================
  // 【修改点 1】: 将 (?:get|format) 改为 (get|format) 以捕获操作类型
  // Group 1: operation (get|format)
  // Group 2: scope (global|preset|character|chat|message)
  // Group 3: key path
  const helperMacroRegex =
    /\{\{(get|format)_(global|preset|character|chat|message)_variable::([\w\.\u4e00-\u9fa5]+)\}\}/g;
  if (window.TavernHelper && result.match(helperMacroRegex)) {
    // 【修改点 2】: 增加 operation 参数
    result = result.replace(
      helperMacroRegex,
      (match, operation, scope, keyPath) => {
        try {
          let foundValue = undefined;
          // --- 情况 A: 处理 message 类型 (执行倒序查找) ---
          if (scope === "message") {
            if (isGoalStatusPath(keyPath)) return "";
            if (isSystemStatusPath(keyPath)) return "N/A";
            const context = SillyTavern.getContext();
            const chat = context.chat || [];
            if (chat.length === 0) return "N/A";
            // 取 grudge_data 的路径时跳过没有业务数据的楼(空对象、只剩系统根、种子格),与底座口径一致
            const grudgePath = keyPath === "grudge_data" || keyPath.startsWith("grudge_data.");
            // 倒序回溯查找
            for (
              let i = chat.length - 1;
              i >= Math.max(0, chat.length - 50);
              i--
            ) {
              const vars = window.TavernHelper.getVariables({
                type: "message",
                message_id: i,
              });
              if (grudgePath && !hasStatusBusiness(vars?.grudge_data)) continue;
              let val = undefined;
              if (vars && window._ && window._.get) {
                val = window._.get(vars, keyPath);
              } else if (vars) {
                val = vars[keyPath];
              }
              if (val !== undefined && val !== null) {
                foundValue = val;
                break;
              }
            }
            // 整块取 grudge_data 时去掉系统根与近期目标(get 与 format 两种都要过滤)
            if (keyPath === "grudge_data") foundValue = auxStatusView(foundValue);
          }
          // --- 情况 B: 其他类型 ---
          else {
            const rootVars = window.TavernHelper.getVariables({
              type: scope,
            });
            if (rootVars) {
              if (window._ && window._.get) {
                foundValue = window._.get(rootVars, keyPath);
              } else {
                foundValue = rootVars[keyPath];
              }
            }
          }
          if (foundValue === undefined) return "N/A";
          // 【修改点 3】: 根据 operation 类型决定输出格式
          if (typeof foundValue === "object") {
            if (operation === "format") {
              // 如果是 format_，尝试转为 YAML
              return objectToYaml(foundValue).trim();
            } else {
              // get_ 默认为 JSON
              return JSON.stringify(foundValue);
            }
          }
          return String(foundValue);
        } catch (e) {
          console.warn(`[记恶] Macro Error (${match}):`, e);
          return "[Error]";
        }
      },
    );
  }

  // ============================================================

  // 阶段 2: ST 官方宏兜底

  // ============================================================
  const context = SillyTavern.getContext();
  let stResult = null;

  if (context && context.substituteParams) {
    try {
      const val = context.substituteParams(result);
      // 核心防御：只有当返回的是【字符串】或【数字】时才采纳
      // 如果返回了对象（实验性引擎），直接丢弃，强制走下面的手动替换
      if (typeof val === "string") {
        stResult = val;
      } else if (typeof val === "number") {
        stResult = String(val);
      }
      // 如果 val 是 object，stResult 保持 null
    } catch (e) {
      // 忽略错误
    }
  }

  if (stResult !== null) {
    result = stResult;
  } else {
    // 🔥 兜底逻辑：手动正则替换
    // 只有走到这里，{{user}} 才能保证被替换成纯文本，而不会变成 [object Object]
    const { charName, userName } = getContextData();
    result = result
      .replace(/{{char}}/gi, charName)
      .replace(/{{user}}/gi, userName);
  }

  return result;
}

// ========================================================
// 下面的辅助函数保持不变 (解析正则、JSON、YAML 等工具函数)
// ========================================================

export function parseRegex(str) {
  // 🔥 修复：将 text 改为 str
  if (!str) return null;

  // 去掉首尾空格，防止用户复制粘贴时带入不可见字符
  const trimmedStr = str.trim();

  try {
    const match = trimmedStr.match(/^\/(.+)\/([a-z]*)$/);
    if (match) {
      let flags = match[2];
      // 强制补全 g 标志，因为 matchAll 必须要求全局匹配
      if (!flags.includes("g")) flags += "g";
      return new RegExp(match[1], flags);
    }
    // 如果用户没写斜杠，直接当做普通全局正则处理
    return new RegExp(trimmedStr, "g");
  } catch (e) {
    console.error("[记恶] Invalid Regex:", trimmedStr, e);
    return null;
  }
}

// 🆕 内建排除(2026-07 audit 修 · 检索污染回环):recall 补读块是插件自己追加的
// 【旧记忆复述】,绝不能被总结/检索词/状态三轨当正文吃回去(否则旧事件以新批次
// 二次入库、时间线错位、检索词被自我强化)。ST 侧正则只拦发送不改存档,插件走
// TavernHelper 读 raw mes 完全绕开它——必须在本清洗层剥净,先于一切用户规则执行。
const BUILTIN_EXCLUDE_PATTERNS = [
  /<recall_result>[\s\S]*?<\/recall_result>/gi,
  /<recall>[\s\S]*?<\/recall>/gi,
];

export function applyRegexRules(text, rules) {
  if (!text) return text;

  // 阶段零:内建排除(无条件,不依赖用户规则列表)
  for (const re of BUILTIN_EXCLUDE_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, "");
  }

  if (!rules || rules.length === 0) return text;

  // ✨ 新增：过滤掉 enabled 为 false 的规则 (兼容旧版没有 enabled 字段的数据)
  const activeRules = rules.filter((r) => r.enabled !== false);

  if (activeRules.length === 0) return text;

  // 1. 分离规则类型 (✨ 注意：将 rules 替换为过滤后的 activeRules)
  const excludeRules = activeRules.filter((r) => r.type === "exclude");
  const extractRules = activeRules.filter((r) => r.type !== "exclude"); // 默认为提取

  // ------------------------------------------------------
  // 阶段一：执行所有的“排除”规则
  // 这会对原始文本进行修改（清洗），供后续提取使用
  // ------------------------------------------------------
  let currentText = text;
  excludeRules.forEach((rule) => {
    const regex = parseRegex(rule.regex);
    if (regex) {
      // 排除即替换为空字符串
      currentText = currentText.replace(regex, "");
    }
  });

  // 如果没有“提取”规则，直接返回清洗后的文本
  if (extractRules.length === 0) {
    return currentText.trim();
  }

  // ------------------------------------------------------
  // 阶段二：并行执行所有的“提取”规则
  // 所有的提取规则都针对“阶段一”清洗后的 currentText 进行匹配
  // ------------------------------------------------------
  let allExtractedParts = [];

  extractRules.forEach((rule) => {
    const regex = parseRegex(rule.regex);
    if (!regex) return;

    regex.lastIndex = 0;
    const matches = [...currentText.matchAll(regex)];

    matches.forEach((m) => {
      // 【修改点 1】: 支持多捕获组
      // 如果正则中有捕获组 (m.length > 1)，则提取所有捕获组的内容
      // 如果没有捕获组 (m.length === 1)，则提取整体匹配 (m[0])
      if (m.length > 1) {
        // 从索引 1 开始遍历所有捕获组
        for (let i = 1; i < m.length; i++) {
          if (m[i]) {
            // 【修改点 2】: trim() 去除单个提取块首尾的多余换行
            allExtractedParts.push(m[i].trim());
          }
        }
      } else {
        // 没有捕获组，取整体
        allExtractedParts.push(m[0].trim());
      }
    });
  });

  // ------------------------------------------------------
  // 阶段三：合并结果
  // ------------------------------------------------------
  return allExtractedParts.filter(Boolean).join("\n");
}

/**
 * 终极 JSON 提取器 (Iterative Scanner)
 * 能够处理：
 * 1. Markdown 代码块包裹
 * 2. <thinking> 或其他标签包裹的杂音
 * 3. 前后任意纯文本干扰
 * 4. 杂音中包含混淆的括号 (如 "I will update [status]...")
 */
// 🔴 总开关(2026-07):关闭后本插件全部运行时功能熔断(检索注入/总结/
// 状态更新/删楼回滚/分支收养/图谱抽取),面板仅供查看与再次开启。
// 键缺失 = 开启(向后兼容旧存档)。
// 🩺 诊断落盘上报(2026-08):任何失败现场发到后端 /incident,逐行写
// plugins/grudge-rag/data/incidents.jsonl。fire-and-forget,自身永不抛错、
// 永不阻塞业务;后端不在或端点不存在时静默失败。
export function reportIncident(module, reason, raw, extra = null) {
  try {
    const ctx = SillyTavern.getContext();
    const api = ctx.extensionSettings?.grudge_memory_system?.api || {};
    const ch = extra?.channel || "status";
    const payload = {
      module: String(module || "unknown"),
      reason: String(reason || ""),
      chat: ctx.chatId || "",
      msg_id: extra?.msg_id ?? null,
      channel: ch,
      model: api?.[ch]?.model || "",
      raw: typeof raw === "string" ? raw : JSON.stringify(raw ?? ""),
      extra: extra || null,
    };
    if (window.$ && $.ajax) {
      $.ajax({
        url: "/api/plugins/grudge-rag/incident",
        type: "POST",
        contentType: "application/json",
        data: JSON.stringify(payload),
      }).fail(() => {});
    }
  } catch (e) {
    /* 诊断上报绝不影响主流程 */
  }
}

// 同类事故合并上报:同一 module+key 在 windowMs 内只发第一条,被压下的条数随下一条
// 发出时记进 extra.merged_count。后端 /incident 没有合并能力,只能在前端做。
// 返回 true 表示本次真的发出了(调用方据此决定要不要弹提示,避免刷屏)。
const MERGED_INCIDENT_STATE = new Map();
export function reportIncidentMerged(module, key, windowMs, reason, raw, extra = null) {
  const now = Date.now();
  const k = `${module}|${key}`;
  const st = MERGED_INCIDENT_STATE.get(k);
  if (st && now < st.until) {
    st.suppressed++;
    return false;
  }
  const merged = st?.suppressed || 0;
  if (MERGED_INCIDENT_STATE.size > 200) {
    for (const [kk, v] of MERGED_INCIDENT_STATE) {
      if (now >= v.until && !v.suppressed) MERGED_INCIDENT_STATE.delete(kk);
    }
  }
  MERGED_INCIDENT_STATE.set(k, { until: now + Math.max(0, windowMs || 0), suppressed: 0 });
  reportIncident(
    module,
    reason,
    raw,
    merged ? { ...(extra || {}), merged_count: merged } : extra,
  );
  return true;
}

// 楼层正文的比对形态:去掉本插件追加的 {{GRUDGE_STATUS::n}} 标记与首尾空白
export function normalizeFloorBody(text) {
  return String(text ?? "")
    .replace(/\{\{GRUDGE_STATUS::\d+\}\}/g, "")
    .trim();
}

// 同步 53 位字符串哈希(cyrb53),输出 14 位 16 进制。只用于判断正文是否变化,不做安全用途。
export function hashText(str) {
  const s = String(str ?? "");
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0))
    .toString(16)
    .padStart(14, "0");
}

export function isMasterEnabled() {
  try {
    const root =
      SillyTavern.getContext().extensionSettings?.grudge_memory_system;
    return !root || root.master_enabled !== false;
  } catch (e) {
    return true;
  }
}

// ---------------------------------------------------------------- 副模型 JSON 回复的提取与宽容修复
// 10/22 对照上游 PR#1 重做提取层(修复层沿用 7 月那套,只改引号闭合的判定):
//  · 开头的 <think>/<thinking> 块先剥掉(只剥前置的:JSON 字符串里的字面标签是内容,不碰);
//  · 整段就是 JSON 先直接解析;有围栏只认围栏里的,围栏里坏了就到此为止,不再往正文里扫;
//  · 扫描时一个候选解析失败就整段跳过,开头像 JSON 却配不平或解析不了的直接返回 null——
//    外层截断、整段坏掉时不会把内层某个完整的子对象(tags、nested)当成结果;
//  · 字符串里的引号是不是闭合看它后面:逗号或冒号(半角全角都算)之后还得接 JSON 记号才算闭合,
//    中文叙述里 "静默"，随后… 这种内容引号不再被误判成字符串结束。
// 修不了的(内容引号后面恰好接 JSON 记号、缺逗号、缺值、未闭合)照旧返回 null,绝不猜改语义;
// 调用方(总结、v6 状态守门、v7 的 JSON 兜底、图谱、心流)都已按 null 处理。

const LEADING_THINK = /^(?:\s*<(think|thinking)\b[^>]*>[\s\S]*?<\/\1\s*>)+/i;
const FENCE = /```(?:json)?\s*([\s\S]*?)```/gi;
// 开头像 JSON 结构:{ 后接引号、} 或文末;[ 后接括号、引号、数字、负号、true/false/null 或文末
const LOOKS_LIKE_JSON = /^(?:\{\s*(?:["}]|$)|\[\s*(?:[\[{"\]\d-]|true\b|false\b|null\b|$))/;
// 逗号或冒号之后能出现的 JSON 记号:引号、括号、数字、负号、true/false/null 的首字母、注释的斜杠
const JSON_TOKEN_START = /["{}\[\]\d\-tfn\/]/;
// JSON 字符串里反斜杠后面合法的字符;别的(路径里的 \s 之类)按字面反斜杠处理
const JSON_ESCAPES = /["\\\/bfnrtu]/;

function isSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

// 字符串里碰到一个未转义的引号:是闭合还是内容?from 为引号后一位。
//  · 跳过空白后是 }、] 或文末 → 闭合;
//  · 是逗号或冒号(半角、全角都算)→ 再看它之后第一个实字符:JSON 记号或文末 → 闭合,
//    别的(中文叙述、句号)→ 内容引号;
//  · 换了行之后直接是引号 → 闭合(下一键的开引号);同一行紧跟引号 → 内容引号;
//  · 其余 → 内容引号。
export function quoteCloses(str, from) {
  let j = from;
  let newline = false;
  while (j < str.length && isSpace(str[j])) {
    if (str[j] === "\n" || str[j] === "\r") newline = true;
    j++;
  }
  const nxt = str[j];
  if (nxt === undefined || nxt === "}" || nxt === "]") return true;
  if (nxt === "," || nxt === "，" || nxt === ":" || nxt === "：") {
    let k = j + 1;
    while (k < str.length && isSpace(str[k])) k++;
    return k >= str.length || JSON_TOKEN_START.test(str[k]);
  }
  return newline && nxt === '"';
}

// 回复看上去是不是 JSON(调用方据此决定:解析失败时报错,还是当纯文本收):剥掉前置思考块后,
// 有围栏取第一个以 { 或 [ 开头的围栏内容,否则取正文;开头像 JSON 结构才算
export function looksLikeJsonResponse(text) {
  if (!text || typeof text !== "string") return false;
  const output = text.replace(LEADING_THINK, "");
  const fence = [...output.matchAll(FENCE)].map((m) => m[1].trim()).find((b) => b[0] === "{" || b[0] === "[");
  return LOOKS_LIKE_JSON.test(fence ?? output.trim());
}

export function extractJsonResult(text) {
  if (!text || typeof text !== "string") return null;
  const output = text.replace(LEADING_THINK, "");
  // 1. 整段就是 JSON
  const trimmed = output.trim();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    const direct = tryParse(trimmed);
    if (direct) return direct;
  }
  // 2. 围栏:逐个试;都坏了就到此为止
  const fences = [...output.matchAll(FENCE)].map((m) => m[1].trim()).filter((b) => b[0] === "{" || b[0] === "[");
  if (fences.length) {
    for (const body of fences) {
      const result = tryParse(body);
      if (result) return result;
    }
    return null;
  }
  // 3. 正文里扫:像 JSON 的候选配不平或解析不了就返回 null;不像的([status] 这类)整段跳过
  for (let i = 0; i < output.length; i++) {
    const ch = output[i];
    if (ch !== "{" && ch !== "[") continue;
    const jsonLike = LOOKS_LIKE_JSON.test(output.slice(i));
    const candidate = extractBalancedString(output, i);
    if (!candidate) {
      if (jsonLike) return null;
      continue;
    }
    const result = tryParse(candidate);
    if (result) return result;
    if (jsonLike) return null;
    i += candidate.length - 1;
  }
  return null;
}

/**
 * 🆕 宽容修复(2026-07):LLM 输出 JSON 的三大隐形病 —— 尾逗号 / 字符串内
 * 裸换行 / 结构位全角冒号逗号。肉眼看着"就是该输出的东西",JSON.parse 全过不去,
 * 守门层就会报"payload 为空"。本修复做字符串感知扫描:只动结构字符,
 * 字符串值内容原样保留;修不了的照旧失败,绝不猜改语义。
 * 10/22:值内未转义引号的闭合判定改由 quoteCloses 按后文判;全角尾逗号也按尾逗号丢;
 * 字符串里的字面反斜杠(路径里的 \s 之类)补成合法转义。
 */
function repairJsonString(str) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        // 病种六:反斜杠后不是合法转义字符(路径 C:\ship),它是字面反斜杠,补一个
        const nx = str[i + 1];
        if (nx === undefined || !JSON_ESCAPES.test(nx)) {
          out += "\\\\";
          continue;
        }
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        // 病种四:值内未转义引号。是闭合还是内容按后文判(见 quoteCloses)
        if (quoteCloses(str, i + 1)) {
          inString = false;
          out += ch;
        } else {
          out += '\\"';
        }
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") continue;
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // 🆕 病种五:JSON 注释(deepseek 系模型爱加)。字符串外剥掉 // 与 /* */
    if (ch === "/" && str[i + 1] === "/") {
      while (i < str.length && str[i] !== "\n") i++;
      i--;
      continue;
    }
    if (ch === "/" && str[i + 1] === "*") {
      const end = str.indexOf("*/", i + 2);
      i = end === -1 ? str.length : end + 1;
      continue;
    }
    if (ch === "：") {
      out += ":";
      continue;
    }
    if (ch === "," || ch === "，") {
      // 尾逗号(半角、全角都算):逗号后只剩空白就闭括号 → 丢弃逗号
      let j = i + 1;
      while (j < str.length && isSpace(str[j])) j++;
      if (str[j] === "}" || str[j] === "]") continue;
      out += ",";
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 内部辅助:尝试解析 JSON 并归一化为数组
 * 严格解析失败时走一次宽容修复重试
 * @returns {Array|null} 解析成功返回数组,失败返回 null
 */
function tryParse(str) {
  const normalize = (result) => {
    if (Array.isArray(result)) return result;
    if (typeof result === "object" && result !== null) return [result];
    return null;
  };
  try {
    const r = normalize(JSON.parse(str));
    if (r) return r;
  } catch (e) {
    try {
      const repaired = repairJsonString(str);
      if (repaired !== str) {
        const r = normalize(JSON.parse(repaired));
        if (r) {
          console.warn(
            "[记恶] 🩹 JSON 宽容修复后解析成功(副模型原文有格式瑕疵:值内引号/尾逗号/裸换行/全角标点/注释)",
          );
          return r;
        }
      }
    } catch (e2) {
      // 修复后仍不合法,按失败处理
    }
  }
  return null;
}

// 从 startIndex 的 { 或 [ 起截出括号配平的一段;配不平、括号类型错配(截断、坏结构)返回 null。
// 字符串里的括号不算;字符串里未转义的引号按 quoteCloses 判闭合,值内的内容引号不会让后面的
// 结构被当成字符串内容(否则一个内容引号就让整段配不平)
function extractBalancedString(text, startIndex) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"' && quoteCloses(text, i + 1)) inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== (ch === "}" ? "{" : "[")) return null;
      if (stack.length === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

function isObject(item) {
  return (
    item && typeof item === "object" && !Array.isArray(item) && item !== null
  );
}

export function deepMergeUpdates(original, updates) {
  if (!original) original = {};

  // 🛡️ 兜底守门(2026-05-28):updates 必须是 plain object。
  // 若传入字符串/数组,下面的 for-in 会把字符串逐字符拆成 {0:'x',1:'y'} char map,
  // 数组则按下标合并,都会污染状态。非法增量直接原样返回 original,不合并。
  if (typeof updates !== "object" || updates === null || Array.isArray(updates)) {
    console.warn("[记恶] deepMergeUpdates 收到非对象 updates,跳过合并:", typeof updates);
    return original;
  }

  for (const key in updates) {
    if (!Object.hasOwn(updates, key)) continue;

    const updateValue = updates[key];
    const currentValue = original[key];

    // 1. 处理 null (直接删除当前层级的 key)
    if (updateValue === null) {
      delete original[key];
      continue;
    }

    // 2. 处理数值增减 (例如 "+10", "-5")
    if (typeof currentValue === "number" && typeof updateValue === "string") {
      const trimmed = updateValue.trim();
      if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
        const delta = parseFloat(trimmed);
        if (!isNaN(delta)) {
          original[key] = currentValue + delta;
          continue;
        }
      }
    }

    // 3. 处理嵌套对象 (🔥 修复的核心位置)
    if (isObject(updateValue)) {
      // 如果原状态中没有这个节点，或者它原本不是对象，我们就初始化一个空对象供其递归
      if (!isObject(currentValue)) {
        original[key] = {};
      }

      // 强制深入内部进行合并和清理
      deepMergeUpdates(original[key], updateValue);

      // 🔥 (可选优化) 如果递归清理完 null 之后，这个对象变成了空壳 {}，顺手把它也删掉
      // 避免状态面板里留下一堆诸如 "物品栏: {}" 的废话
      if (Object.keys(original[key]).length === 0) {
        delete original[key];
      }
      continue;
    }

    // 4. 其他基础类型情况，直接覆盖
    original[key] = updateValue;
  }

  return original;
}

export function objectToYaml(obj) {
  try {
    const yamlLib = window["jsyaml"];
    if (yamlLib && yamlLib.dump) {
      // ============================================================
      // lineWidth: -1     禁止自动换行,避免 >- 折叠样式
      // noRefs: true      不生成 &ref 锚点
      // forceQuotes: true 强制给所有字符串值加引号 —— 核心!
      //   解决"状态快照复制粘贴失败"问题:含冒号/括号/方括号的值(如时间戳
      //   [2026/03/04 12:15]、旧的复合字符串)不带引号时,yamlToObject 解析
      //   会把冒号当嵌套 mapping 而报错。强制引号后 round-trip 绝对安全。
      // quotingType: '"'  用双引号(用户视觉习惯,也兼容内容里的单引号)
      // 注:数字/布尔/null 不受 forceQuotes 影响,仍裸输出(好感度: 60)
      // ============================================================
      return yamlLib.dump(obj, {
        lineWidth: -1,
        noRefs: true,
        forceQuotes: true,
        quotingType: '"',
      });
    }
    return JSON.stringify(obj, null, 2);
  } catch (e) {
    console.error("YAML dump failed", e);
    return String(obj);
  }
}

export function yamlToObject(yamlStr) {
  // 1. 如果完全为空，按照原有逻辑返回 null，让业务层自己处理空值报错
  if (!yamlStr || !yamlStr.trim()) {
    return null;
  }

  try {
    const yamlLib = window["jsyaml"];
    if (yamlLib && yamlLib.load) {
      return yamlLib.load(yamlStr);
    }
    return JSON.parse(yamlStr);
  } catch (e) {
    throw e;
  }
}

export function smartFixYaml(rawYaml) {
  // 1. 绝对安全的修复：Tab 转 2 个空格
  let fixed = rawYaml.replace(/\t/g, "  ");

  // 2. 绝对安全的修复：用户可能直接粘贴了合法的 JSON
  try {
    const jsonObj = JSON.parse(rawYaml);
    return {
      success: true,
      fixedStr: objectToYaml(jsonObj),
      reason: "检测到 JSON 格式，已自动转换为 YAML",
    };
  } catch (e) {
    // 不是 JSON，不管它
  }

  // 判断仅仅替换 Tab 后是否就合法了
  try {
    const testObj = yamlToObject(fixed);
    if (testObj && typeof testObj === "object") {
      return {
        success: true,
        fixedStr: fixed,
        reason: "已自动将非法制表符(Tab)替换为空格",
      };
    }
  } catch (e) {
    return { success: false, error: e };
  }

  return { success: false, error: new Error("无法安全修复") };
}

/**
 * 获取标准化的数据库集合 ID
 * 解决中文角色文件名只显示日期的问题 (2025-7-29...) -> (角色名_2025-7-29...)
 */
export function getSmartCollectionId() {
  const context = SillyTavern.getContext();
  let filename = context.chatId; // 获取当前文件名 (e.g. "2025-1-1.jsonl")

  if (!filename) return null;

  // 去掉 .json 或 .jsonl 后缀
  filename = filename.replace(/\.jsonl?$/i, "");

  // 定义清洗函数（必须与后端逻辑保持一致：空格转下划线）
  const sanitizeName = (str) => {
    if (!str) return "";
    // 将所有非中文、非字母数字、非@.-的字符（包括空格）都替换为下划线
    return str.replace(/[^a-zA-Z0-9@\-\._\u4e00-\u9fa5]/g, "_");
  };

  // 尝试获取当前角色数据
  let charName = null;
  try {
    // 优先尝试 TavernHelper
    const charData = window.TavernHelper?.RawCharacter?.find({
      name: "current",
    });
    if (charData && charData.name) {
      charName = charData.name;
    }
    // 兜底：如果 TavernHelper 没拿到，尝试从 Context 直接读
    else if (
      context.characterId &&
      context.characters &&
      context.characters[context.characterId]
    ) {
      charName = context.characters[context.characterId].name;
    }
  } catch (e) {
    console.warn("[记恶 ID] 获取角色名失败:", e);
  }

  // 1. 先把文件名清洗一遍，确保没有空格干扰正则判断
  const cleanFilename = sanitizeName(filename);

  // 2. 如果拿到了角色名
  if (charName) {
    const cleanCharName = sanitizeName(charName);

    // 情况 A: 文件名已经包含了角色名 (ST有时会自动带上)
    if (cleanFilename.startsWith(cleanCharName)) {
      return cleanFilename;
    }

    // 情况 B: 文件名看起来像纯时间戳 (数字开头) -> 手动拼接
    // 使用更严格的正则，确保是日期格式 (例如 2025...)
    if (/^\d{4}/.test(cleanFilename)) {
      return `${cleanCharName}_${cleanFilename}`;
    }
  }

  // 3. 兜底：直接返回清洗后的文件名
  return cleanFilename;
}
