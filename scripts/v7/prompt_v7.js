// v7 请求组装(D3 四、D3 八):按缓存重排把各逻辑段拼成 [system, user] 两条消息。
// 静态段在同卡同启用模块时逐字不变,放在最前,让跨楼请求共享前缀缓存;状态、剧情、任务依次在后。
// 不加 UAUA 握手、不加 assistant 预填、不传 user_id;静态段不含时间戳与随机数。纯函数。
import { hashText } from "../utils.js";
import { defaultGCPrompts } from "../../config/default_gc_prompts.js";
import { buildEffectiveRegistry } from "./registry.js";
import {
  BRIEF_RULES,
  CARD_RULES_PREFACE,
  CHAR_RULES,
  CHAR_RULES_GC,
  DEFAULT_BACKGROUND_NOTE_V7,
  DEFAULT_JAILBREAK_V7,
  DEFAULT_PREMISE_V7,
  DIRECTIVE_WRAP,
  GC_JAILBREAK_TASK_LINE,
  HISTORY_NOTE_V7,
  historyRoundLabel,
  GC_OUTPUT,
  GC_RULES,
  GC_TASK,
  GC_TASK_LINE,
  MODULE_INIT_WRAP,
  MODULE_RULES,
  MODULE_SPEC_ORDER,
  SHEET_RULES,
  SHEET_RULES_CODE,
  SHEET_RULES_GC,
  STATE_EMPTY_TEXT,
  TASK_LINE,
  USER_RULES,
  USER_RULES_GC,
  WORLD_RULES,
  WORLD_INFO_NOTE_V7,
  WORLD_RULES_GC,
  booksGeneral,
  contractText,
} from "./rule_texts.js";

const DIRECTIVE_MAX = 2000;
const GOAL_ROOT = "近期目标";
// 【近两轮输出】最多两轮,每轮进请求时截 4000 字;存进 $meta.ops_text 时截 6000 字
const HISTORY_ROUNDS = 2;
const HISTORY_VIEW_MAX = 4000;
export const HISTORY_STORE_MAX = 6000;
// GC 只校准地点簿与势力簿;近期目标不进 GC(规格一(二)5)
const GC_MODULE_ORDER = ["地点簿", "势力簿"];
// 模块初始化只对这两个簿(D3 五 19);近期目标只能由用户输入建立,没有初始化
export const MODULE_INIT_TARGETS = Object.freeze(["地点簿", "势力簿"]);

function nonEmpty(s) {
  return typeof s === "string" && s.trim() !== "";
}

// 卡上导入的破限、前提、背景说明,没有就用代码缺省(D3 四 S1、S2)。注册表里这三项没导入时为 null,
// 任何调用方要拿"实际发给模型的文字"都经这里,不直接读 registry.jailbreak 等
export function resolveCardTexts(registry) {
  const pick = (v, dflt) => (nonEmpty(v) ? v : dflt);
  return {
    jailbreak: pick(registry?.jailbreak, DEFAULT_JAILBREAK_V7),
    premise: pick(registry?.premise, DEFAULT_PREMISE_V7),
    backgroundNote: pick(registry?.backgroundNote, DEFAULT_BACKGROUND_NOTE_V7),
  };
}

// 按字符截断,不把代理对截成半个
function clip(text, max) {
  const chars = Array.from(String(text ?? ""));
  return chars.length > max ? chars.slice(0, max).join("") : String(text ?? "");
}

// {{user}} {{char}} 逐字替换:纯字符串替换,不走 processMacros;替换用函数式回调,
// 名字里的 $ 不会被当成替换模式(A1 R16)。没给名字时保留宏原样。
function substituteNames(text, userName, charName) {
  let s = String(text ?? "");
  if (nonEmpty(userName)) s = s.replace(/\{\{user\}\}/gi, () => userName);
  if (nonEmpty(charName)) s = s.replace(/\{\{char\}\}/gi, () => charName);
  return s;
}

function activeOf(reg) {
  return Array.isArray(reg?.activeModules) ? reg.activeModules : [];
}

// 【本卡补充规则】:字段说明一行一条"【区名】字段名:说明"(子字段写 字段名.子字段,不写点号全路径,
// 免得模型照抄出两段路径);未启用模块的说明不出;额外规则逐条原文
function cardRulesText(reg, active) {
  const moduleRoots = new Set(MODULE_SPEC_ORDER);
  const notes = (reg.fieldNotes ?? [])
    .filter((n) => n && (!moduleRoots.has(n.root) || active.includes(n.root)))
    .map((n) => {
      const name = n.sub ? `${n.field}.${n.sub}` : n.field;
      return `【${n.root}】${name}:${String(n.text).replace(/\r\n|\r|\n/g, " ")}`;
    });
  const extras = (reg.extraRules ?? []).map((r) => String(r.content));
  if (!notes.length && !extras.length) return "";
  return ["【本卡补充规则】", CARD_RULES_PREFACE, ...notes, ...extras].join("\n");
}

// S1 静态段:破限、前提、输出契约、模块规格、本卡补充规则
function buildStaticSegment(reg) {
  const active = activeOf(reg);
  const anyModule = active.length > 0;
  const spec = [WORLD_RULES, USER_RULES, CHAR_RULES, reg.charaSheetMode === "code" ? SHEET_RULES_CODE : SHEET_RULES];
  if (anyModule) spec.push(booksGeneral(active));
  for (const m of MODULE_SPEC_ORDER) if (active.includes(m)) spec.push(MODULE_RULES[m]);
  if (reg.briefActive) spec.push(BRIEF_RULES);
  const texts = resolveCardTexts(reg);
  const parts = [
    texts.jailbreak,
    texts.premise,
    contractText(anyModule, reg.briefActive === true),
    "【模块规格】\n" + spec.join("\n"),
  ];
  const card = cardRulesText(reg, active);
  if (card) parts.push(card);
  return parts.join("\n\n");
}

// S2 / G2 背景段。worldInfoBefore 为酒馆世界书"角色定义前"的内容(只有状态请求传),前面加说明句;
// 世界书常驻条目不变时整段逐字不变,与静态段一起吃跨楼缓存
function buildBackgroundSegment(reg, { charDesc, persona, worldInfoBefore }) {
  const lines = ["<background_info>", resolveCardTexts(reg).backgroundNote];
  if (nonEmpty(worldInfoBefore)) lines.push(WORLD_INFO_NOTE_V7, String(worldInfoBefore).trim());
  if (reg.charInfo !== false && nonEmpty(charDesc)) lines.push(charDesc);
  if (reg.userInfo !== false && nonEmpty(persona)) lines.push(persona);
  lines.push("</background_info>");
  return lines.join("\n");
}

// 【近两轮输出】:history 为 [{round, text}],按先后排列,只取最后两轮;没有可用的输出时整段不出现
function buildHistorySegment(history) {
  const list = (Array.isArray(history) ? history : []).filter((h) => h && nonEmpty(h.text)).slice(-HISTORY_ROUNDS);
  if (!list.length) return "";
  return [HISTORY_NOTE_V7, ...list.map((h) => historyRoundLabel(h.round) + "\n" + clip(String(h.text).trim(), HISTORY_VIEW_MAX))].join("\n\n");
}

// 存进本楼 $meta.ops_text 的副模型输出:取最后一个完整变更块的块内内容(不含首尾两行标签);
// 没有完整块时取整段输出;去首尾空白,截 HISTORY_STORE_MAX 字
export function opsTextForHistory(rawText) {
  const s = String(rawText ?? "").replace(/\r\n?/g, "\n");
  let last = null;
  for (const m of s.matchAll(/<grudge_ops>([\s\S]*?)<\/grudge_ops>/gi)) last = m[1];
  return clip((last ?? s).trim(), HISTORY_STORE_MAX);
}

// userInputs 应为字符串数组;单个字符串按一条输入处理,不静默丢掉
function buildUserInputSegment(inputs) {
  const raw = typeof inputs === "string" ? [inputs] : Array.isArray(inputs) ? inputs : [];
  const list = raw.filter(nonEmpty);
  if (!list.length) return "";
  const body = list.length === 1 ? list[0] : list.map((t, i) => `第${i + 1}条：${t}`).join("\n\n");
  return "<user_input>\n" + body + "\n</user_input>";
}

// 模块初始化目标:空值表示普通抽取或指令;其余值只认 MODULE_INIT_TARGETS,
// 认不出就抛错,免得调用方传错名字时悄悄变成一次普通抽取,或把任意文字填进包裹句
function moduleInitOf(name) {
  if (name === undefined || name === null || name === "") return null;
  if (typeof name === "string" && MODULE_INIT_TARGETS.includes(name)) return name;
  throw new TypeError("moduleInitName 只能是 " + MODULE_INIT_TARGETS.join(" 或 "));
}

function buildTaskSegment({ directiveText }, initName) {
  if (initName) return MODULE_INIT_WRAP(initName);
  if (nonEmpty(directiveText)) return DIRECTIVE_WRAP + "\n" + clip(directiveText, DIRECTIVE_MAX);
  return TASK_LINE;
}

// 状态请求:S1 静态、S2 背景、S3 状态合成 system;S4 剧情、S5 输入、S6 任务合成 user(评审 R5-R10)。
// input:{registry, userName, charName, charDesc, persona, worldInfoBefore(世界书"角色定义前"的内容),
//        stateText, calcText, history([{round, text}],前两轮副模型输出,接在 S3 末尾), newPlotText,
//        userInputs, directiveText, moduleInitName(只能是 地点簿 或 势力簿,其余非空值抛 TypeError)}
// 返回 {messages, staticHash, segments};segments 为六段实际发送的文字,供状态提示词预览按段显示
export function assembleStatusMessages(input = {}) {
  const reg = input.registry ?? buildEffectiveRegistry({});
  const active = activeOf(reg);
  const initName = moduleInitOf(input.moduleInitName);
  const s1 = buildStaticSegment(reg);
  const s2 = buildBackgroundSegment(reg, input);
  const calc = nonEmpty(input.calcText) ? "\n" + input.calcText : "";
  const hist = buildHistorySegment(input.history);
  const s3 =
    "【当前状态】\n" + (nonEmpty(input.stateText) ? input.stateText : STATE_EMPTY_TEXT) + "\n\n【系统计算】" + calc + (hist ? "\n\n" + hist : "");
  const s4 = "<new_plot>\n" + String(input.newPlotText ?? "") + "\n</new_plot>";
  // <user_input> 只在近期目标生效且本轮有用户楼时出现;没有用户楼时整块不出现(规格一(二)1)。
  // 模块初始化本轮输入为空(D5 二-乙 二 4),不论调用方传了什么都不出现
  const s5 = !initName && active.includes(GOAL_ROOT) ? buildUserInputSegment(input.userInputs) : "";
  const s6 = buildTaskSegment(input, initName);
  const [t1, t2, t3, t4, t5, t6] = [s1, s2, s3, s4, s5, s6].map((s) =>
    substituteNames(s, input.userName, input.charName),
  );
  const messages = [
    { role: "system", content: [t1, t2, t3].join("\n\n") },
    { role: "user", content: [t4, t5, t6].filter((s) => s !== "").join("\n\n") },
  ];
  // segments 按 S1 至 S6 的顺序给六段原文(S5 不出现时为空串);前三段在 system、后三段在 user
  return { messages, staticHash: hashText(t1 + t2), segments: [t1, t2, t3, t4, t5, t6] };
}

// 重试说明接在 user 消息末尾;每次都从同一份 baseMessages 生成,第 3 次尝试替换而不叠加。不改入参。
export function appendRetryNotice(messages, notice) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  if (!nonEmpty(notice)) return list;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === "user") {
      list[i].content = String(list[i].content ?? "") + "\n\n" + notice;
      return list;
    }
  }
  list.push({ role: "user", content: notice });
  return list;
}

// 卡上 grudge_gc_prompts 第 0 条是默认占位句或空时不算真实破限(A6:默认第 0 条是一句提示填写的占位)
const GC_PLACEHOLDER = String(defaultGCPrompts?.[0]?.content ?? "").trim();
function isRealJailbreak(text) {
  if (!nonEmpty(text)) return false;
  const t = text.trim();
  return t !== GC_PLACEHOLDER && !t.includes("请在此填入");
}

// 卡上校准提示词里哪一条当破限(毛病 46):以前直接取第 0 条,卡上没有校准提示词(默认第 0 条是「角色卡信息」)、
// 或「角色卡信息」被排到第 1 时,"系统自动提取角色卡信息..."会被当成破限发出去。现在:
//  1. 标题以「✨破限词」开头的那一条(和 status_logic 套用新卡默认破限词的认法一致);
//  2. 没有这条时,只有排在最前面的那条是普通条目才算(保留"第 1 条当破限"的老写法);
//  3. 角色卡信息、用户设定、状态插入位、剧情插入位这几种特殊条目永远不算。
// 返回那条的正文;没有时返回 null(由 resolveGcJailbreak 换成本卡新版破限)
const GC_SPECIAL_TYPES = new Set(["char_info", "user_info", "status_placeholder", "chat_context_placeholder"]);
function isGcNormalEntry(p) {
  return !!p && typeof p === "object" && !GC_SPECIAL_TYPES.has(p.type) && typeof p.content === "string";
}
export function pickGcJailbreak(gcPrompts) {
  if (!Array.isArray(gcPrompts) || !gcPrompts.length) return null;
  const titled = gcPrompts.find((p) => isGcNormalEntry(p) && typeof p.title === "string" && p.title.trim().startsWith("✨破限词"));
  if (titled) return titled.content;
  return isGcNormalEntry(gcPrompts[0]) ? gcPrompts[0].content : null;
}

// GC 破限(评审 R5-R8):卡上 GC 第 0 条为真实破限时原样使用;否则用本卡 v7 破限,
// 把第一行含"唯一任务"的换成 GC 口径,其余含"唯一任务"的行删掉(不重复出任务行);
// 没有这样的行就在末尾追加一行。含"变更块"的其他行也删掉:GC 输出 JSON,静态段不能出现变更块(D3 八)
export function resolveGcJailbreak(registry, cardGcJailbreak) {
  if (isRealJailbreak(cardGcJailbreak)) return cardGcJailbreak;
  const base = resolveCardTexts(registry).jailbreak;
  let replaced = false;
  const lines = [];
  for (const l of String(base).split("\n")) {
    if (l.includes("唯一任务")) {
      if (!replaced) lines.push(GC_JAILBREAK_TASK_LINE);
      replaced = true;
      continue;
    }
    if (l.includes("变更块")) continue;
    lines.push(l);
  }
  if (!replaced) lines.push(GC_JAILBREAK_TASK_LINE);
  return lines.join("\n");
}

// 近期目标不进 GC(规格一(二)5)。projectGcView 已剔除,这里再防一道:去掉顶格的 近期目标 键及其缩进子块
const GOAL_KEY_LINE = /^(["']?)近期目标\1\s*:/;
function stripGoalBlock(yaml) {
  const out = [];
  let skipping = false;
  for (const line of yaml.split("\n")) {
    if (GOAL_KEY_LINE.test(line)) {
      skipping = true;
      continue;
    }
    // 子块:空行、缩进行、顶格的序列项;遇到下一个顶格键结束
    if (skipping && (line.trim() === "" || /^[\s-]/.test(line))) continue;
    skipping = false;
    out.push(line);
  }
  return out.join("\n");
}

// v7 GC 请求:G1 静态、G2 背景、G3 状态合成 system;G4 剧情、G5 任务合成 user。GC 输出仍为 JSON。
// input:{registry, userName, charName, charDesc, persona, gcJailbreak(卡上当破限的那条文字)| gcPrompts(卡上整组,按 pickGcJailbreak 挑),
//        gcViewYaml(projectGcView 结果经 objectToYaml 得到的文本;也认 stateYaml、stateText), recentPlotText(也认 plotText)}
// 状态段必须是文本:误传投影对象时抛 TypeError,不组装出 "[object Object]"
export function assembleGcMessages(input = {}) {
  const reg = input.registry ?? buildEffectiveRegistry({});
  const active = activeOf(reg);
  const stateYaml = input.gcViewYaml ?? input.stateYaml ?? input.stateText ?? "";
  if (typeof stateYaml !== "string") throw new TypeError("assembleGcMessages 的 gcViewYaml 必须是 YAML 文本");
  const cardJb = input.gcJailbreak ?? pickGcJailbreak(input.gcPrompts);
  const gcModules = active.filter((m) => m !== GOAL_ROOT);
  const spec = [WORLD_RULES_GC, USER_RULES_GC, CHAR_RULES_GC, SHEET_RULES_GC];
  if (gcModules.length) spec.push(booksGeneral(gcModules));
  for (const m of GC_MODULE_ORDER) if (active.includes(m)) spec.push(MODULE_RULES[m]);
  const g1 = [resolveGcJailbreak(reg, cardJb), GC_TASK, GC_RULES, "【模块规格】\n" + spec.join("\n"), GC_OUTPUT].join("\n\n");
  const g2 = buildBackgroundSegment(reg, input);
  const g3 = "【当前状态】\n" + stripGoalBlock(stateYaml);
  const g4 = "<recent_plot>\n" + String(input.recentPlotText ?? input.plotText ?? "") + "\n</recent_plot>";
  const g5 = GC_TASK_LINE;
  const [t1, t2, t3, t4, t5] = [g1, g2, g3, g4, g5].map((s) => substituteNames(s, input.userName, input.charName));
  return {
    messages: [
      { role: "system", content: [t1, t2, t3].join("\n\n") },
      { role: "user", content: [t4, t5].join("\n\n") },
    ],
    staticHash: hashText(t1 + t2),
    // G1 至 G5 的原文,供卡升级向导与提示词预览按段显示
    segments: [t1, t2, t3, t4, t5],
  };
}
