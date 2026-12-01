// 近期目标启用扫描(规格一(六)11,设计 D6 三):
//  · collectScanSources():取材(异步,读酒馆上下文与酒馆助手的世界书接口);
//  · scanForGoalLeaks(sources):纯判定,找两类问题——
//    原始变量读取(整块或 近期目标 子路径读 grudge_data 的宏、EJS 里读 grudge_data 的段落):启用时拒绝;
//    {{GRUDGE_BASE_STATUS::近期目标…}} 前面紧邻的固定文字:只警告。
// 记恶不改用户的预设与角色卡,这里只读。本文件无顶层副作用,取材时才碰全局。

const SNIPPET_SIDE = 20;
const GOAL_ROOT = "近期目标";

// TavernHelper 的消息变量宏;子路径在第一个 }} 之前
const VAR_MACRO = /\{\{\s*(get_message_variable|format_message_variable)\s*::\s*grudge_data([^}]*)\}\}/gi;
const EJS_SEGMENT = /<%[\s\S]*?%>/g;
const BASE_STATUS_GOAL = /\{\{GRUDGE_BASE_STATUS::\s*近期目标/g;
const ANY_MACRO = /\{\{[\s\S]*?\}\}/g;

function snippetAt(text, start, end) {
  const chars = [...text];
  // 位置按 UTF-16 下标给出,换算成字符下标再取前后各 20 字
  const s = [...text.slice(0, start)].length;
  const e = s + [...text.slice(start, end)].length;
  return chars
    .slice(Math.max(0, s - SNIPPET_SIDE), Math.min(chars.length, e + SNIPPET_SIDE))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

// grudge_data 之后的子路径首段:"" 表示整块;null 表示动态拼接、无法静态判定。
// 段里带模板插值(${、{、反引号)的是拼出来的路径,按动态处理;"$meta" 这种静态写法不算
function firstSubSegment(rest) {
  const r = String(rest ?? "");
  if (!r.trim()) return "";
  let seg = null;
  let m = /^\s*\.\s*([^.[\]'"`\s+(),;}]+)/.exec(r);
  if (m) seg = m[1];
  else {
    m = /^\s*\[\s*(['"`])([^'"`]+)\1\s*\]/.exec(r);
    if (m) seg = m[2];
  }
  if (seg == null || seg.includes("{") || seg.includes("`")) return null;
  return seg;
}

// 宏的子路径为空或首段为 近期目标 才算原始读取;其他字段与系统根子路径不报
function macroReadsGoals(rest) {
  const seg = firstSubSegment(rest);
  return seg === "" || seg === GOAL_ROOT;
}

// EJS 段里每处 grudge_data:后面跟着静态的其他字段(含系统根)的不报;整块读取、近期目标、
// 动态拼接的子路径都报(拼出来可能就是 近期目标)。可选链 ?. 与 ?.[ 按普通的 . 与 [ 看。
// 返回第一处该报的 grudge_data 在段内的下标,没有返回 -1
function ejsGoalReadAt(segment) {
  const re = /grudge_data/g;
  let m;
  while ((m = re.exec(segment))) {
    let after = segment.slice(m.index + m[0].length);
    if (/^[\w$]/.test(after)) continue; // grudge_data_xxx 之类的别名不是这个变量
    after = after.replace(/^\s*\?\.\s*(?=\[)/, "").replace(/^\s*\?\./, ".");
    const dotOrBracket = /^\s*[.[]/.test(after);
    if (!dotOrBracket) return m.index;
    const seg = firstSubSegment(after);
    if (seg === null || seg === GOAL_ROOT) return m.index;
  }
  return -1;
}

// 去掉宏与 EJS 段后仍有非空白字符,才算"固定文字"
function hasFixedText(s) {
  return String(s ?? "").replace(ANY_MACRO, "").replace(EJS_SEGMENT, "").trim() !== "";
}

// sources:[{where, text}];返回 {rawReads, fixedLabels, notes}(notes 为取材阶段记下的说明,
// 世界书接口不可用之类)。snippet 取命中处前后各 20 字,界面以纯文本显示。
export function scanForGoalLeaks(sources) {
  const rawReads = [];
  const fixedLabels = [];
  const notes = [];
  for (const src of Array.isArray(sources) ? sources : []) {
    if (!src) continue;
    if (src.note) notes.push({ where: String(src.where ?? ""), note: String(src.note) });
    const text = typeof src.text === "string" ? src.text : "";
    if (!text) continue;
    const where = String(src.where ?? "");

    for (const m of text.matchAll(VAR_MACRO)) {
      if (macroReadsGoals(m[2])) {
        rawReads.push({ where, snippet: snippetAt(text, m.index, m.index + m[0].length) });
      }
    }
    // EJS 段可能很长:片段以命中的 grudge_data 为中心取前后各 20 字,不整段显示
    for (const m of text.matchAll(EJS_SEGMENT)) {
      const at = ejsGoalReadAt(m[0]);
      if (at >= 0) {
        const start = m.index + at;
        rawReads.push({ where, snippet: snippetAt(text, start, start + "grudge_data".length) });
      }
    }

    for (const m of text.matchAll(BASE_STATUS_GOAL)) {
      const lineStart = text.lastIndexOf("\n", m.index - 1) + 1;
      const prefix = text.slice(lineStart, m.index);
      let fixed = hasFixedText(prefix);
      if (!fixed) {
        // 独占一行时看上一行:非空的纯文字行就是标签
        const lineEndIdx = text.indexOf("\n", m.index);
        const restOfLine = text.slice(m.index, lineEndIdx < 0 ? text.length : lineEndIdx);
        const alone = restOfLine.replace(ANY_MACRO, "").trim() === "";
        if (alone && lineStart > 0) {
          const prevEnd = lineStart - 1;
          const prevStart = text.lastIndexOf("\n", prevEnd - 1) + 1;
          const prevLine = text.slice(prevStart, prevEnd).replace(/\r$/, "");
          fixed = hasFixedText(prevLine);
        }
      }
      if (fixed) fixedLabels.push({ where, snippet: snippetAt(text, m.index, m.index + m[0].length) });
    }
  }
  return { rawReads, fixedLabels, notes };
}

// ---------------------------------------------------------------- 取材

function str(v) {
  return typeof v === "string" ? v : "";
}

function pushText(out, where, text) {
  const t = str(text);
  if (t.trim()) out.push({ where, text: t });
}

// 当前角色卡的头像文件名去扩展名(作者注释按它登记)
function charaFileName(ch) {
  const avatar = str(ch?.avatar);
  return avatar ? avatar.replace(/\.[^.]+$/, "") : "";
}

// 取材开始时的聊天 id:读世界书是异步的,期间切了聊天,调用方凭它丢弃过期结果
function chatIdOf(ctx) {
  try {
    const id = ctx?.chatId ?? (typeof ctx?.getCurrentChatId === "function" ? ctx.getCurrentChatId() : null);
    return id == null || id === "" ? null : String(id);
  } catch {
    return null;
  }
}

// 预设全部条目、当前角色卡各提示词字段、各层世界书、作者注释;EJS 段落就在这些文本里一并扫描。
// deps 可注入 {getContext, helper}(单测用),缺省读 globalThis.SillyTavern 与 globalThis.TavernHelper。
// 每条来源带 chatId(取材开始时的聊天 id,读不到为 null):chat_id_changed 复查时与当前聊天不同的
// 结果直接丢弃,旧聊天的扫描结果不会报到新聊天上
export async function collectScanSources(deps = {}) {
  const out = [];
  const getContext =
    typeof deps.getContext === "function" ? deps.getContext : () => globalThis.SillyTavern?.getContext?.();
  const helper = deps.helper ?? globalThis.TavernHelper ?? null;
  let ctx = null;
  try {
    ctx = getContext() ?? null;
  } catch {
    ctx = null;
  }
  if (!ctx) {
    out.push({ where: "酒馆上下文", text: "", note: "未能读取酒馆上下文", chatId: null });
    return out;
  }
  const chatId = chatIdOf(ctx);

  // 预设条目
  try {
    const prompts = ctx.chatCompletionSettings?.prompts;
    for (const p of Array.isArray(prompts) ? prompts : []) {
      pushText(out, "预设:" + (str(p?.name) || str(p?.identifier)), p?.content);
    }
  } catch {
    out.push({ where: "预设", text: "", note: "预设未能扫描" });
  }

  // 角色卡
  let ch = null;
  try {
    const id = ctx.characterId;
    ch = id !== undefined && id !== null ? ctx.characters?.[id] ?? null : null;
    if (ch) {
      const d = ch.data ?? {};
      pushText(out, "角色卡:description", ch.description ?? d.description);
      pushText(out, "角色卡:personality", ch.personality ?? d.personality);
      pushText(out, "角色卡:scenario", ch.scenario ?? d.scenario);
      pushText(out, "角色卡:first_mes", ch.first_mes ?? d.first_mes);
      pushText(out, "角色卡:mes_example", ch.mes_example ?? d.mes_example);
      pushText(out, "角色卡:system_prompt", d.system_prompt);
      pushText(out, "角色卡:post_history_instructions", d.post_history_instructions);
      const greetings = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
      greetings.forEach((g, i) => pushText(out, `角色卡:alternate_greetings#${i + 1}`, g));
      pushText(out, "角色卡:depth_prompt", d.extensions?.depth_prompt?.prompt);
      const entries = Array.isArray(d.character_book?.entries) ? d.character_book.entries : [];
      entries.forEach((e, i) =>
        pushText(out, `角色卡:内置世界书/${str(e?.comment) || str(e?.name) || i + 1}`, e?.content),
      );
    }
  } catch {
    out.push({ where: "角色卡", text: "", note: "角色卡未能扫描" });
  }

  // 世界书:全局启用、角色绑定(主与附加)、聊天绑定、persona 绑定
  const books = new Set();
  let bookApiOk = !!(helper && typeof helper.getWorldbook === "function");
  if (bookApiOk) {
    try {
      for (const n of helper.getGlobalWorldbookNames?.() ?? []) if (str(n)) books.add(n);
      const cw = helper.getCharWorldbookNames?.("current");
      if (cw?.primary) books.add(cw.primary);
      for (const n of Array.isArray(cw?.additional) ? cw.additional : []) if (str(n)) books.add(n);
      const chatBook = helper.getChatWorldbookName?.("current");
      if (str(chatBook)) books.add(chatBook);
    } catch {
      bookApiOk = false;
    }
  }
  const personaBook = str(ctx.powerUserSettings?.persona_description_lorebook);
  if (personaBook) books.add(personaBook);
  if (!bookApiOk) {
    out.push({ where: "世界书", text: "", note: "世界书未能扫描" });
  } else {
    for (const name of books) {
      try {
        const entries = await helper.getWorldbook(name);
        for (const e of Array.isArray(entries) ? entries : []) {
          pushText(out, `世界书:${name}/${str(e?.name) || String(e?.uid ?? "")}`, e?.content);
        }
      } catch {
        out.push({ where: `世界书:${name}`, text: "", note: "世界书未能扫描" });
      }
    }
  }

  // 作者注释:本聊天的与本角色的
  try {
    pushText(out, "作者注释:本聊天", ctx.chatMetadata?.note_prompt);
    const file = charaFileName(ch);
    const list = ctx.extensionSettings?.note?.chara;
    if (file && Array.isArray(list)) {
      for (const n of list) if (n?.name === file) pushText(out, "作者注释:本角色", n?.prompt);
    }
  } catch {
    out.push({ where: "作者注释", text: "", note: "作者注释未能扫描" });
  }
  for (const item of out) item.chatId = chatId;
  return out;
}
