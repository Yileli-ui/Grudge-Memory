// 每轮一句概览(规格 v1.1 第四部分,设计 D6 八):grudge_brief 的结构、楼指纹、有效性判定、
// 总结用 <round_briefs> 组装。纯函数,不碰 window、DOM、SillyTavern。
// 有效性只认"to 等于该格可信 floor_uid":提示词模板会把整份变量克隆进新楼或新 swipe,
// 克隆来的概览因此自动失效(评审 R4-H9、R2-m5)。
// 格归属判定用 lineage.js 的 classifySlot(D9 U4 依赖);调用方可经 opts.classify 换成带清洗口径与配置指纹的
// 包装(runner、commit 这样传),opts.bodyOf、opts.bodyKey 原样转给它。
import { classifySlot } from "../lineage.js";

export const BRIEF_CONST = Object.freeze({
  MAX_CHARS: 40,
  COLLECT_MAX: 40,
  CLONE_LOOKBACK: 200,
});

// 规格四5 原文,逐字
export const ROUND_BRIEFS_HEAD =
  "以下为该段剧情的逐轮一句概览，由状态系统生成，仅作时间顺序参考；与原文不一致时以原文为准。";
export const ROUND_BRIEFS_OPEN = "<round_briefs>";
export const ROUND_BRIEFS_CLOSE = "</round_briefs>";

const BRIEF_SRC = new Set(["模型", "你"]);

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function cpLen(s) {
  return [...String(s ?? "")].length;
}
function oneLine(v) {
  return v == null ? "" : String(v).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

// ---------------------------------------------------------------- 构造

// D6 八 1:text 超过 40 字截断并标 truncated;解析层已截断的(truncated 为真)照样标上
export function buildBrief({ text, truncated = false, R, fromFp, toFp, range, src = "模型", at } = {}) {
  const clean = oneLine(text);
  const chars = [...clean];
  const cut = chars.length > BRIEF_CONST.MAX_CHARS;
  const r = Array.isArray(range) && range.length === 2 ? [range[0], range[1]] : null;
  return {
    v: 1,
    text: cut ? chars.slice(0, BRIEF_CONST.MAX_CHARS).join("") : clean,
    round: typeof R === "number" && Number.isFinite(R) ? R : null,
    from: typeof fromFp === "string" && fromFp ? fromFp : null,
    to: typeof toFp === "string" && toFp ? toFp : null,
    range: r,
    src: BRIEF_SRC.has(src) ? src : "模型",
    truncated: truncated === true || cut,
    at: typeof at === "string" && at ? at : new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- 读格

// 变量为数组形态时按下标取,为对象形态时按下标键取(与 lineage.varsAt 同口径)
export function slotVars(message, swipeId) {
  const vars = message?.variables;
  if (Array.isArray(vars)) return isObj(vars[swipeId]) ? vars[swipeId] : null;
  if (isObj(vars)) {
    const v = vars[String(swipeId)];
    return isObj(v) ? v : null;
  }
  return null;
}

function currentSwipe(message) {
  const s = message?.swipe_id;
  return Number.isInteger(s) && s >= 0 ? s : 0;
}

function slotSendDate(message, swipeId) {
  const info = Array.isArray(message?.swipe_info) ? message.swipe_info[swipeId] : null;
  if (info && info.send_date != null) return String(info.send_date);
  if (swipeId === currentSwipe(message) && message?.send_date != null) return String(message.send_date);
  return "";
}

// 该格的可信 floor_uid(classifySlot 为自有且 trustedV7);opts.classify 给了就用它
function trustedUidVia(chat, idx, swipeId, opts) {
  const classify = typeof opts?.classify === "function" ? opts.classify : classifySlot;
  const clsOpts = { bodyOf: opts?.bodyOf };
  if (typeof opts?.bodyKey === "string") clsOpts.bodyKey = opts.bodyKey;
  return trustedUidOfCls(classify(chat, idx, swipeId, clsOpts));
}

// 该格的可信 floor_uid:自有快照(有业务数据)且 $meta 带 floor_uid、之前 200 楼内没出现过同一 uid;
// 判定就是 lineage.classifySlot
export function trustedUidAt(chat, idx, swipeId, opts = {}) {
  if (!Array.isArray(chat) || !chat[idx]) return null;
  return trustedUidVia(chat, idx, swipeId, opts);
}

function trustedUidOfCls(cls) {
  if (!isObj(cls) || cls.kind !== "own" || cls.trustedV7 !== true) return null;
  return typeof cls.uid === "string" && cls.uid ? cls.uid : null;
}

// ---------------------------------------------------------------- 指纹与有效性

// 楼指纹(D0 五(七)、D5 八 6):该格可信 floor_uid;没有时 "sd:" + 该格 send_date
export function floorFingerprintOf(chat, idx, swipeId, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const m = list[idx];
  if (!m) return null;
  const sw = Number.isInteger(swipeId) ? swipeId : currentSwipe(m);
  const uid = trustedUidVia(list, idx, sw, opts);
  return uid ?? "sd:" + slotSendDate(m, sw);
}

// 覆盖范围的起点:(底座, 目标] 内第一个 AI 楼当前格的楼指纹(D6 八 2)
export function firstAiFingerprint(chat, baseIdx, targetIdx, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const lo = Math.max(0, (Number.isInteger(baseIdx) ? baseIdx : -1) + 1);
  for (let i = lo; i <= targetIdx && i < list.length; i++) {
    if (list[i] && list[i].is_user !== true) return floorFingerprintOf(list, i, currentSwipe(list[i]), opts);
  }
  return null;
}

// D6 八 4:brief.to 等于该格可信 floor_uid 才有效。slotCls 为 classifySlot 的结果。
// 另要求 text 非空(设计原文只要求 to 匹配):空概览没有可收、可显示的内容,克隆清理时一并删掉
export function isBriefValid(brief, slotCls) {
  if (!isObj(brief) || typeof brief.to !== "string" || !brief.to) return false;
  if (typeof brief.text !== "string" || !brief.text.trim()) return false;
  const uid = trustedUidOfCls(slotCls);
  return uid != null && uid === brief.to;
}

// 某格的概览是否有效(不必先拿到 classifySlot 结果)
export function briefValidAt(chat, idx, swipeId, opts = {}) {
  const m = Array.isArray(chat) ? chat[idx] : null;
  const brief = slotVars(m, swipeId)?.grudge_brief;
  if (!isObj(brief)) return false;
  const uid = trustedUidVia(chat, idx, swipeId, opts);
  return uid != null && typeof brief.to === "string" && brief.to === uid && !!oneLine(brief.text);
}

// ---------------------------------------------------------------- 总结用

// D6 八 5:[startId, endId] 内各 AI 楼当前格的有效概览,按先后;超出只留最近 max 条。
// 被总结隐藏的 AI 楼有自己的快照,照样收;time 取该楼自有快照的 世界.时间
export function collectRoundBriefs(chat, startId, endId, opts = {}) {
  const list = Array.isArray(chat) ? chat : [];
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : BRIEF_CONST.COLLECT_MAX;
  const lo = Math.max(0, Number.isInteger(startId) ? startId : 0);
  const hi = Math.min(list.length - 1, Number.isInteger(endId) ? endId : list.length - 1);
  const out = [];
  for (let i = lo; i <= hi; i++) {
    const m = list[i];
    if (!m || m.is_user === true) continue;
    const sw = currentSwipe(m);
    const vars = slotVars(m, sw);
    const brief = vars?.grudge_brief;
    if (!isObj(brief)) continue;
    const uid = trustedUidVia(list, i, sw, opts);
    if (uid == null || brief.to !== uid) continue;
    const text = oneLine(brief.text);
    if (!text) continue;
    const t = vars.grudge_data?.世界?.时间;
    out.push({ idx: i, time: typeof t === "string" || typeof t === "number" ? oneLine(t) : "", text });
  }
  return out.length > max ? out.slice(out.length - max) : out;
}

// D6 八 6:给总结模型的独立块;没有条目时返回空串(调用方据此不推入)
export function buildRoundBriefsBlock(items) {
  const rows = [];
  for (const it of Array.isArray(items) ? items : []) {
    const text = oneLine(it?.text);
    if (!text) continue;
    const time = oneLine(it?.time);
    rows.push(time ? `${time} ${text}` : text);
  }
  if (!rows.length) return "";
  return [ROUND_BRIEFS_OPEN, ROUND_BRIEFS_HEAD, ...rows, ROUND_BRIEFS_CLOSE].join("\n");
}

// 面板显示用:概览字数(按字符计)
export function briefLength(brief) {
  return isObj(brief) ? cpLen(brief.text) : 0;
}
