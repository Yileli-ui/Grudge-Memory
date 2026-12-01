// 记忆检索页(向量部分)的纯函数(2026-11-28 面板重做,R1):
// 不碰页面、不读酒馆全局,只算"界面显示什么、保存时存什么",方便单元测试(tests/rag_panel_logic.test.mjs)。
// rag.js、rag_ui_components.js、rag_status.js 调用这里的函数。
//
// 口径约定:显示值一律按"检索时实际怎么取"来算(和 rag_logic.js、interceptor.js、worldbook_api.js、后端的取值同一套),
// 没存过的项显示实际会用的缺省值;保存只改调用方负责的那几项。

// 角色卡上只认这几项检索策略(和 rag_logic.RAG_CARD_KEYS 一致;用例里核对两边相同)
export const CARD_STRATEGY_KEYS = ["distributed_retrieval", "virtual_time_mode", "strategy_settings", "holidays", "period_config"];

// rag_logic.queryDual 里每一路缺省的标签和条数(卡上没写某一路时检索按这个来)
export const STRATEGY_DEFAULTS = {
  important: { labels: ["Important"], count: 1 },
  status: { labels: ["Sick"], count: 1 },
  period: { labels: ["Period"], count: 1 },
  special: { count: 1 },
  diversity: { count: 2 },
};

// 各数字框的范围(min/max 也写进输入框);int=取整;def=没填或填的不是数字时存的值
export const NUM_SPEC = {
  // 检索时 base_count || 2、min_score || 0.2(rag_logic.queryDual):填 0 会被换成缺省值,所以最小只能是 1 / 0.01
  base_count: { min: 1, max: 50, def: 2, int: true },
  min_score: { min: 0.01, max: 1, def: 0.2 },
  candidate_multiplier: { min: 1, max: 50, def: 2, int: true },
  rerank_count: { min: 1, max: 500, def: 30, int: true },
  depth: { min: 0, max: 99999, def: 9999, int: true },
  order: { min: -100000, max: 100000, def: 100, int: true },
  recent_count: { min: 0, max: 10, def: 2, int: true },
  recent_weight: { min: 0, max: 10, def: 0 },
  base_life: { min: 1, max: 50, def: 1, int: true },
  imp_life: { min: 1, max: 50, def: 2, int: true },
  echo_max_count: { min: 0, max: 200, def: 10, int: true },
  cooldown_minutes: { min: 1, max: 1440, def: 30, int: true },
  max_inject_items: { min: 0, max: 500, def: 0, int: true },
  max_inject_chars: { min: 0, max: 200000, def: 12000, int: true },
  floor_count: { min: 1, max: 100, def: 2, int: true },
  strategy_count: { min: 0, max: 50, def: 1, int: true },
  holiday_days: { min: 0, max: 366, def: 0, int: true },
  period_cycle: { min: 1, max: 400, def: 28, int: true },
  period_duration: { min: 1, max: 400, def: 5, int: true },
  period_range: { min: 0, max: 400, def: 0, int: true },
};

// 读一个数字框:不是有限数就用 def;int 时取整;夹到 [min, max]。
// 返回 {value, changed}:changed=存的值和框里写的不一样(调用方把框里的值改成 value)。0 是合法值时能原样存下。
export function readNum(raw, { min = -Infinity, max = Infinity, def = 0, int = false } = {}) {
  const s = typeof raw === "string" ? raw.trim() : raw;
  let n = s === "" || s === null || s === undefined ? NaN : Number(s);
  let changed = false;
  if (!Number.isFinite(n)) {
    n = def;
    changed = true;
  }
  if (int && Math.round(n) !== n) {
    n = Math.round(n);
    changed = true;
  }
  if (n < min) {
    n = min;
    changed = true;
  }
  if (n > max) {
    n = max;
    changed = true;
  }
  return { value: n, changed };
}

function finite(v) {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// 全局检索设置的显示值(extensionSettings.grudge_memory_system.rag)。raw 没有某项时给检索时实际会用的缺省值。
export function ragGlobalView(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const inj = r.injection_settings && typeof r.injection_settings === "object" ? r.injection_settings : {};
  const cdMin = Number(r.cooldown_minutes);
  const pos = ["at_depth", "before_character_definition", "after_character_definition"].includes(inj.position) ? inj.position : "at_depth";
  const tpl = typeof inj.template === "string" && inj.template ? inj.template : "{{chatHistory}}";
  return {
    rag_enabled: r.rag_enabled !== false,
    auto_vectorize: r.auto_vectorize !== false,
    // rag_logic.queryDual:base_count || 2、min_score || 0.2
    base_count: Number(r.base_count) || 2,
    min_score: Number(r.min_score) || 0.2,
    // rag_logic.getEffectiveSettings:strategy_settings.candidate_multiplier ?? candidate_multiplier ?? 2
    candidate_multiplier: finite(r.strategy_settings?.candidate_multiplier) ?? finite(r.candidate_multiplier) ?? 2,
    rerank_enabled: r.rerank_enabled === true,
    rerank_count: Number(r.rerank_count) || 30,
    fusion_rank_mode: r.fusion_rank_mode === "legacy" ? "legacy" : "relevance",
    recent_weight: Number(r.recent_weight) || 0,
    // 后端回响:base_life || 1、imp_life || 2、max_count ?? 10
    base_life: Number(r.base_life) || 1,
    imp_life: Number(r.imp_life) || 2,
    echo_max_count: finite(r.echo_max_count) ?? 10,
    cooldown_enabled: r.cooldown_enabled !== false,
    cooldown_minutes: Number.isFinite(cdMin) && cdMin > 0 ? cdMin : 30,
    embed_guard_enabled: r.embed_guard_enabled !== false,
    // interceptor.constructRagQuery:没存时不跳过开场白、你的发言照样清洗、检索词条目为空
    regex_strings: Array.isArray(r.regex_strings) ? r.regex_strings : [],
    skip_layer_zero: !!r.skip_layer_zero,
    regex_skip_user: !!r.regex_skip_user,
    vector_prompt: Array.isArray(r.vector_prompt) ? r.vector_prompt : [],
    injection: {
      strategy: inj.strategy === "selective" ? "selective" : "constant",
      position: pos,
      role: inj.role === "user" || inj.role === "assistant" ? inj.role : "system",
      depth: finite(inj.depth) ?? 9999,
      order: finite(inj.order) ?? 100,
      recent_count: finite(inj.recent_count) ?? 2,
      template: tpl,
      selective_keys: typeof inj.selective_keys === "string" ? inj.selective_keys : Array.isArray(inj.selective_keys) ? inj.selective_keys.join(", ") : "",
      // interceptor.formatMergedChat:条数 parseInt || 0(0=不限);字数 ===0 为不限,否则 parseInt || 12000
      max_inject_items: Math.max(0, parseInt(inj.max_inject_items, 10) || 0),
      max_inject_chars: inj.max_inject_chars === 0 ? 0 : Math.max(0, parseInt(inj.max_inject_chars, 10) || 12000),
    },
  };
}

function countOf(v, d) {
  const n = finite(v);
  return n === undefined ? d : Math.max(0, Math.round(n));
}

export function splitLabels(s) {
  const arr = Array.isArray(s) ? s : String(s ?? "").split(/[,，、\n]/);
  return [...new Set(arr.map((t) => String(t ?? "").trim()).filter(Boolean))];
}

// 一张卡实际生效的检索策略(传 rag_logic.getEffectiveSettings() 的结果),各路缺的按 queryDual 的缺省补齐
export function strategyView(eff) {
  const e = eff && typeof eff === "object" ? eff : {};
  const ss = e.strategy_settings && typeof e.strategy_settings === "object" ? e.strategy_settings : {};
  const sub = (k) => ({ ...STRATEGY_DEFAULTS[k], ...(ss[k] && typeof ss[k] === "object" ? ss[k] : {}) });
  const important = sub("important");
  const status = sub("status");
  const period = sub("period");
  const special = sub("special");
  const diversity = sub("diversity");
  const pc = e.period_config && typeof e.period_config === "object" ? e.period_config : {};
  return {
    distributed_retrieval: e.distributed_retrieval ?? true,
    virtual_time_mode: !!e.virtual_time_mode,
    strategy_settings: {
      important: { labels: splitLabels(important.labels), count: countOf(important.count, 1) },
      status: { labels: splitLabels(status.labels), count: countOf(status.count, 1), rules: Array.isArray(status.rules) ? status.rules : [] },
      period: { labels: splitLabels(period.labels), count: countOf(period.count, 1) },
      special: { count: countOf(special.count, 1) },
      diversity: { count: countOf(diversity.count, 2) },
    },
    holidays: Array.isArray(e.holidays) ? e.holidays : [],
    period_config: { enabled: pc.enabled !== false, events: Array.isArray(pc.events) ? pc.events : [] },
  };
}

// 只取卡上认的几项(写卡用);候选倍率是全局设置,不写进卡
export function pickCardStrategy(src) {
  const out = {};
  if (!src || typeof src !== "object") return out;
  for (const k of CARD_STRATEGY_KEYS) {
    if (Object.hasOwn(src, k) && src[k] !== undefined) out[k] = structuredClone(src[k]);
  }
  if (out.strategy_settings && typeof out.strategy_settings === "object") delete out.strategy_settings.candidate_multiplier;
  return out;
}

// 检索策略卡上的表单 → 新策略。base 是 strategyView 的结果;状态规则、周期事件、节日不在表单里,原样保留
// form: {distributed, virtualTime, importantLabels, counts:{important,status,period,special,diversity}}
export function applyStrategyForm(base, form) {
  const next = structuredClone(base);
  next.distributed_retrieval = !!form.distributed;
  next.virtual_time_mode = !!form.virtualTime;
  const ss = next.strategy_settings;
  // 「重要」的标签空着按 Important(和检索缺省一致),免得这一路什么都找不到
  const labels = splitLabels(form.importantLabels);
  ss.important.labels = labels.length ? labels : [...STRATEGY_DEFAULTS.important.labels];
  const c = form.counts || {};
  for (const k of ["important", "status", "period", "special", "diversity"]) {
    if (c[k] !== undefined) ss[k].count = c[k];
  }
  return next;
}

// ---------- 状态映射规则 ----------
export const RULE_OPS = [
  ["eq", "等于"],
  ["neq", "不等于"],
  ["gt", "大于"],
  ["lt", "小于"],
  ["gte", "大于等于"],
  ["lte", "小于等于"],
  ["includes", "包含"],
  ["not_includes", "不包含"],
  ["exists", "存在(有这一项就算)"],
];
const OP_SET = new Set(RULE_OPS.map((o) => o[0]));

// 整理弹窗里的规则行:标签和路径都填了才保存;返回 {rules, dropped:[行号(从 1 起)]}
export function cleanRules(rows) {
  const rules = [];
  const dropped = [];
  (rows || []).forEach((r, i) => {
    const tag = String(r?.tag ?? "").trim();
    const path = String(r?.path ?? "").trim();
    if (!tag || !path) {
      if (tag || path || String(r?.value ?? "").trim()) dropped.push(i + 1);
      return;
    }
    const op = OP_SET.has(r?.op) ? r.op : "eq";
    rules.push({ tag, path, op, value: op === "exists" ? "" : String(r?.value ?? "").trim() });
  });
  return { rules, dropped };
}

export function rulesLabels(rules) {
  return [...new Set((rules || []).map((r) => String(r?.tag ?? "").trim()).filter(Boolean))];
}

// ---------- 节日 ----------
export function holidayDateOk(s) {
  const m = String(s ?? "").trim().match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (!m) return false;
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
}

// 检索按 range_before / range_after 算节前节后(rag_logic.checkActiveHoliday);旧示例的 trigger_days 检索不认
export function cleanHoliday(h) {
  const days = (v) => readNum(v ?? 0, NUM_SPEC.holiday_days).value;
  return {
    date: String(h?.date ?? "").trim(),
    name: String(h?.name ?? "").trim(),
    range_before: days(h?.range_before),
    range_after: days(h?.range_after),
  };
}

// 带旧写法 trigger_days、又没写节前节后天数的节日条数(检索只在当天触发)
export function legacyHolidayCount(list) {
  return (list || []).filter((h) => h && h.trigger_days !== undefined && h.range_before === undefined && h.range_after === undefined).length;
}

// ---------- 周期事件 ----------
export function periodDateOk(s) {
  const t = String(s ?? "").trim();
  return /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(t) || /^\d{1,2}[-/]\d{1,2}$/.test(t);
}

// 检索时 cycle_length / duration 空或 0 分别按 28 / 5 算(rag_logic.checkPeriodState):这里直接存成实际用的数
export function cleanPeriodEvent(ev) {
  const pos = (v, d) => {
    const n = finite(v);
    return n === undefined || n <= 0 ? d : Math.min(400, Math.round(n));
  };
  const range = (v) => readNum(v ?? 0, NUM_SPEC.period_range).value;
  return {
    label: String(ev?.label ?? "").trim(),
    start_date: String(ev?.start_date ?? "").trim(),
    cycle_length: pos(ev?.cycle_length, 28),
    duration: pos(ev?.duration, 5),
    range_before: range(ev?.range_before),
    range_after: range(ev?.range_after),
  };
}

// 很早的卡把周期存成 {start_date, cycle_length…}(没有 events),检索不认;打开弹窗时转成一个事件供确认
export function periodEventsFromLegacy(pc) {
  if (!pc || typeof pc !== "object" || Array.isArray(pc.events) || !pc.start_date) return null;
  return [
    cleanPeriodEvent({
      label: "Period",
      start_date: pc.start_date,
      cycle_length: pc.cycle_length,
      duration: pc.duration,
      range_before: pc.range_before ?? 2,
      range_after: pc.range_after ?? 2,
    }),
  ];
}

// ---------- 导入检索策略(JSON 文件) ----------
const IGNORED_KEY_TEXT = {
  base_count: "每次至少找几条",
  min_score: "最低相关度",
  candidate_multiplier: "候选放大倍数",
  recent_weight: "本聊天的库加分",
  version: "版本号",
};

// 只收卡上认的那几项,逐项检查格式;返回 {strategy(只含文件里有、格式对的项), ignored:[说明], errors:[说明]}
export function sanitizeStrategyImport(obj) {
  const errors = [];
  const ignored = [];
  const strategy = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { strategy, ignored, errors: ["文件里不是一个 JSON 对象"] };
  for (const k of Object.keys(obj)) {
    if (!CARD_STRATEGY_KEYS.includes(k)) ignored.push(IGNORED_KEY_TEXT[k] ? `${IGNORED_KEY_TEXT[k]}(${k})` : k);
  }
  const bool = (k, name) => {
    if (!Object.hasOwn(obj, k)) return;
    if (typeof obj[k] === "boolean") strategy[k] = obj[k];
    else errors.push(`「${name}」应该是 true 或 false`);
  };
  bool("distributed_retrieval", "分几路额外找");
  bool("virtual_time_mode", "按剧情里的日期算");
  if (Object.hasOwn(obj, "strategy_settings")) {
    const ss = obj.strategy_settings;
    if (!ss || typeof ss !== "object" || Array.isArray(ss)) errors.push("「五路的标签和条数」(strategy_settings)格式不对");
    else {
      const out = {};
      for (const k of ["important", "status", "period", "special", "diversity"]) {
        const v = ss[k];
        if (v === undefined) continue;
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          errors.push(`strategy_settings.${k} 格式不对`);
          continue;
        }
        const o = {};
        if (v.count !== undefined) {
          const n = finite(v.count);
          if (n === undefined || n < 0) errors.push(`strategy_settings.${k}.count 应该是不小于 0 的数`);
          else o.count = Math.round(n);
        }
        if (v.labels !== undefined && k !== "special" && k !== "diversity") {
          if (Array.isArray(v.labels)) o.labels = splitLabels(v.labels);
          else errors.push(`strategy_settings.${k}.labels 应该是文字列表`);
        }
        if (k === "status" && v.rules !== undefined) {
          if (Array.isArray(v.rules)) {
            const { rules } = cleanRules(v.rules);
            o.rules = rules;
            o.labels = rulesLabels(rules);
          } else errors.push("strategy_settings.status.rules 应该是列表");
        }
        out[k] = o;
      }
      strategy.strategy_settings = out;
    }
  }
  if (Object.hasOwn(obj, "holidays")) {
    if (!Array.isArray(obj.holidays)) errors.push("「节日」(holidays)应该是列表");
    else {
      // 旧写法 trigger_days 检索不认,这里按检索实际的算法(节前节后 0 天)收下
      const list = obj.holidays.map(cleanHoliday).filter((h) => holidayDateOk(h.date) && h.name);
      if (list.length !== obj.holidays.length) errors.push(`节日里有 ${obj.holidays.length - list.length} 条日期或名称不对`);
      strategy.holidays = list;
    }
  }
  if (Object.hasOwn(obj, "period_config")) {
    const pc = obj.period_config;
    if (!pc || typeof pc !== "object" || Array.isArray(pc)) errors.push("「周期事件」(period_config)格式不对");
    else {
      const legacy = periodEventsFromLegacy(pc);
      const src = legacy || (Array.isArray(pc.events) ? pc.events : []);
      const events = src.map(cleanPeriodEvent).filter((e) => e.label && periodDateOk(e.start_date));
      if (events.length !== src.length) errors.push(`周期事件里有 ${src.length - events.length} 个标签或日期不对`);
      strategy.period_config = { enabled: pc.enabled !== false, events };
    }
  }
  if (!Object.keys(strategy).length && !errors.length) errors.push("文件里没有检索策略(分几路额外找、五路、节日、周期事件)");
  return { strategy, ignored, errors };
}

// 导入确认框里"会覆盖什么"的条目
export function describeStrategyImport(strategy) {
  const out = [];
  const onOff = (v) => (v ? "开" : "关");
  if (Object.hasOwn(strategy, "distributed_retrieval")) out.push(`分几路额外找:${onOff(strategy.distributed_retrieval)}`);
  if (Object.hasOwn(strategy, "virtual_time_mode")) out.push(`按剧情里的日期算节日和周期:${onOff(strategy.virtual_time_mode)}`);
  const ss = strategy.strategy_settings;
  if (ss) {
    const names = { important: "重要", status: "状态", period: "生理周期", special: "节日", diversity: "丰富度" };
    const parts = Object.keys(ss).filter((k) => names[k]).map((k) => names[k]);
    if (parts.length) out.push(`五路里「${parts.join("、")}」的标签和条数`);
    if (Array.isArray(ss.status?.rules)) out.push(`状态映射规则 ${ss.status.rules.length} 条`);
  }
  if (Array.isArray(strategy.period_config?.events)) out.push(`周期事件 ${strategy.period_config.events.length} 个(${strategy.period_config.enabled === false ? "停用" : "启用"})`);
  if (Array.isArray(strategy.holidays)) out.push(`节日 ${strategy.holidays.length} 个`);
  return out;
}

// 把导入的策略并到卡上现有的策略上:文件里有的项覆盖,没有的项保留
export function mergeImportedStrategy(base, imported) {
  const next = structuredClone(base);
  for (const k of CARD_STRATEGY_KEYS) {
    if (!Object.hasOwn(imported, k)) continue;
    if (k === "strategy_settings") {
      for (const [sk, sv] of Object.entries(imported.strategy_settings)) {
        next.strategy_settings[sk] = { ...(next.strategy_settings[sk] || {}), ...structuredClone(sv) };
      }
    } else next[k] = structuredClone(imported[k]);
  }
  return next;
}

// ---------- 注入模板提示(毛病 36) ----------
// interceptor:模板空着按 {{chatHistory}};没写 {{chatHistory}}/{{rag}} 时检索结果接在末尾;
// 「另外固定带上的最新几条总结」大于 0 而模板没写 {{recent_history}} 时也接在末尾
export function templateHints(template, recentCount) {
  const t = String(template ?? "");
  const eff = t.trim() ? t : "{{chatHistory}}";
  const out = [];
  if (!t.trim()) out.push("模板空着:按只有 {{chatHistory}} 处理(找到的记忆原样放进去)。");
  if (!/\{\{(chatHistory|rag)\}\}/i.test(eff)) out.push("模板里没写 {{chatHistory}}(或 {{rag}}):找到的记忆会接在模板文字的末尾。");
  if (Number(recentCount) > 0 && !/\{\{recent_history\}\}/i.test(eff)) out.push("模板里没写 {{recent_history}}:「另外固定带上的最新几条总结」会接在末尾。");
  return out;
}

// ---------- 向量库列表 ----------
const normId = (id) => String(id ?? "").replace(/_/g, " ").trim();

// 「管理关联的库」:服务器上的聊天记忆库(知识库的 kb_ 库不列)+ 本聊天关联了但服务器上没有的(文件已丢失)。
// 已关联的打勾(毛病 8:以前按弹窗标题判断,永远不打勾,直接点确定就全部取消关联)
export function libraryRows(all, linked, selfId, { excludeKb = true } = {}) {
  const libs = (all || []).filter((id) => id && !(excludeKb && String(id).startsWith("kb_")));
  const linkedSet = new Set((linked || []).map(normId));
  const rows = libs.map((id) => ({ id, self: !!selfId && id === selfId, linked: linkedSet.has(normId(id)), orphan: false }));
  const onServer = new Set(libs.map(normId));
  for (const id of linked || []) {
    if (id && !onServer.has(normId(id))) rows.push({ id, self: !!selfId && id === selfId, linked: true, orphan: true });
  }
  return rows.map((r) => ({ ...r, checked: r.linked }));
}

// 「导出向量库」:列出全部库(含知识库),缺省只勾本聊天自己的库
export function exportRows(all, selfId) {
  return (all || []).filter(Boolean).map((id) => ({ id, self: !!selfId && id === selfId, checked: !!selfId && id === selfId, kb: String(id).startsWith("kb_") }));
}

// 导出文件名就是库名(毛病 96:以前叫「库名_backup.zip」,原样导回去变成新库名)
export function exportFileName(dbName) {
  return `${String(dbName ?? "").trim() || "vector_library"}.zip`;
}

// 库名只能有字母、数字、中文和 @ - . _(和后端同一规则),开头不能是点
export function safeLibName(s) {
  return String(s ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9@\-._一-龥]/g, "_")
    .replace(/^\.+/, "");
}

// 从文件名猜库名:去掉 .zip,也去掉旧版导出加的 _backup
export function importLibName(fileName) {
  let s = String(fileName ?? "").trim().replace(/\.zip$/i, "");
  s = s.replace(/_backup$/i, "");
  return safeLibName(s);
}

// ---------- 最近一次检索 ----------
// 后端「每一步」的英文步骤名 → 中文
export function stepText(step) {
  const s = String(step ?? "");
  const u = s.toUpperCase();
  if (u.includes("ECHO")) return "回响(之前留下的)";
  if (u.includes("RERANK")) return "重新排序";
  if (u.includes("IMPORTANT")) return "重要";
  if (u.includes("STATUS")) return "状态";
  if (u.includes("PERIOD")) return "生理周期";
  if (u.includes("HOLIDAY") || u.includes("SPECIAL")) return "节日";
  if (u.includes("DIVERSITY")) return "丰富度";
  if (u.includes("BASE")) return "基础(最相关的)";
  return s || "(未命名步骤)";
}

// ---------- 向量检索词预览 ----------
// 和 interceptor.js 的 constructRagQuery 同一套规则:跳过没身份的系统楼、空楼;开关开着时跳过第 0 楼;
// 「最近几楼」取最后 N 楼(没填按 5);你的发言按开关决定清不清洗;固定文字先去首尾空白再替换宏。
// messages:酒馆助手 getChatMessages 的结果(或聊天数组);fns.regex(text, rules)、fns.macros(text) 由调用方给
export function buildVectorQueryPreview(messages, s, fns = {}) {
  const regex = typeof fns.regex === "function" ? fns.regex : (x) => x;
  const macros = typeof fns.macros === "function" ? fns.macros : (x) => x;
  const list = Array.isArray(messages) ? messages : [];
  const filtered = [];
  list.forEach((m, idx) => {
    if (!m) return;
    if (m.is_system && !m.role) return;
    if (s.skip_layer_zero && (String(m.message_id) === "0" || idx === 0)) return;
    if (!m.mes && !m.message) return;
    filtered.push({ m, floor: m.message_id ?? idx });
  });
  const blocks = [];
  const parts = [];
  for (const item of s.vector_prompt || []) {
    if (item?.type === "context") {
      const count = parseInt(item.count, 10) || 5;
      const lines = [];
      for (const { m, floor } of filtered.slice(-count)) {
        let content = m.message || m.mes;
        const isUser = m.role === "user" || m.is_user === true;
        const clean = !(isUser && s.regex_skip_user);
        if (clean) content = regex(content, s.regex_strings || []);
        content = typeof content === "string" ? content.trim() : "";
        if (!content) continue;
        lines.push({ role: isUser ? "user" : "assistant", content, raw: !clean, floor });
      }
      const text = lines.map((l) => `${l.role}: ${l.content}`).join("\n");
      if (text) parts.push(text);
      blocks.push({ type: "context", count, lines, text });
    } else {
      const raw = String(item?.content ?? "").trim();
      const text = raw ? macros(raw) : "";
      if (text) parts.push(text);
      blocks.push({ type: "text", title: String(item?.title ?? ""), role: item?.role || "system", text });
    }
  }
  return { blocks, query: parts.join("\n\n").trim() };
}
