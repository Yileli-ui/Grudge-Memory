// 按改后的中文穿着重写服饰tag(10/6 用户定):面板上的按键调这里。调一次副模型(状态通道),给它看改前的
// 中文穿着、现有的服饰tag、改后的中文穿着,回复解析成英文标签后以"你"的身份写进 <组>.<名>.服饰tag(可撤销)。
// 失败一律记事故(模块 outfit_retag)并提示;同一楼同一角色同时只跑一次。
import { generateText } from "../api.js";
import { reportIncidentMerged } from "../utils.js";
import { buildRetagMessages, parseRetagReply } from "../v7/outfit_retag.js";
import { stripStampTail } from "../v7/derive.js";
import { commitVia, say } from "./panel_bar.js";
import { userOp } from "./panel_edit_controls.js";

const RETAG_TIMEOUT_MS = 90000;
const REPORT_WINDOW_MS = 10 * 60 * 1000;
const busy = new Set();

// 你在面板里改穿着时记下改之前的中文(按 聊天|楼|组|名,只在内存里;同一楼连改多次保留最早的原值),
// 之后按"按穿着改"就拿它当"修改前的中文穿着"。按成功后清掉
const wearBefore = new Map();
// 穿着的纯文字:非字符串当空;值尾的时效戳剥掉(stripStampTail 返回 {value, stamp})
export function wearText(v) {
  return typeof v === "string" ? String(stripStampTail(v).value ?? "").trim() : "";
}
const wearKey = (chatId, idx, group, name) => `${chatId ?? ""}|${idx}|${group}|${name}`;
export function rememberWearEdit(chatId, idx, group, name, oldWear) {
  const k = wearKey(chatId, idx, group, name);
  if (!wearBefore.has(k)) wearBefore.set(k, String(oldWear ?? ""));
}
export function wearBeforeEdit(chatId, idx, group, name) {
  const k = wearKey(chatId, idx, group, name);
  return wearBefore.has(k) ? wearBefore.get(k) : null;
}
export function forgetWearEdit(chatId, idx, group, name) {
  wearBefore.delete(wearKey(chatId, idx, group, name));
}

export function isRetagBusy(pctx, group, name) {
  return busy.has(`${pctx?.idx}|${group}|${name}`);
}

// retagOutfit(api, pctx, {group, name, oldWear, newWear, tags}) → CommitResult | null
// deps 只在单测里替换:{generate(messages, signal) → 文本, commit(api, pctx, fnName, args, opts)}
export async function retagOutfit(api, pctx, { group = "女性角色", name, oldWear = "", newWear = "", tags = "" } = {}, deps = {}) {
  if (!name) return null;
  if (!pctx?.editable) {
    say(api, "只能在最新状态楼上改服饰tag", "info");
    return null;
  }
  const key = `${pctx.idx}|${group}|${name}`;
  if (busy.has(key)) return null;
  busy.add(key);
  const generate = deps.generate ?? ((messages, signal) => generateText(messages, "status", null, { signal }));
  const commit = deps.commit ?? commitVia;
  const report = (stage, reason, raw = "") =>
    reportIncidentMerged("outfit_retag", `${api?.chatId ?? ""}|${stage}`, REPORT_WINDOW_MS, `按穿着改服饰tag:${reason}`.slice(0, 300), String(raw ?? "").slice(0, 1500), {
      msg_id: pctx.idx,
      name,
      stage,
    });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RETAG_TIMEOUT_MS);
  say(api, `正在按穿着改 ${name} 的服饰tag…`, "info");
  try {
    let raw;
    try {
      raw = await generate(buildRetagMessages({ name, oldWear: wearText(oldWear), tags, newWear: wearText(newWear) }), ctl.signal);
    } catch (err) {
      const reason = ctl.signal.aborted ? `请求超时(${RETAG_TIMEOUT_MS / 1000} 秒)` : String(err?.message ?? err);
      report("request", reason, err?.stack ?? "");
      say(api, `服饰tag 没改成:${reason}`, "error");
      return null;
    }
    const text = typeof raw === "string" ? raw : String(raw?.text ?? "");
    const parsed = parseRetagReply(text);
    if (!parsed.ok) {
      report("parse", parsed.reason, text);
      say(api, `服饰tag 没改成:${parsed.reason}`, "warning");
      return null;
    }
    if (parsed.tags === String(tags ?? "").trim()) {
      say(api, "服饰tag 不需要改", "info");
      return null;
    }
    const res = await commit(
      api,
      pctx,
      "commitFloorOps",
      { mode: "latest", ops: [userOp("set", [group, name, "服饰tag"], parsed.tags)], metaOps: [], source: "你", purpose: "user" },
      { okText: `${name} 的服饰tag 已按穿着改好(可撤销)` },
    );
    if (res?.ok) forgetWearEdit(api?.chatId, pctx.idx, group, name);
    return res;
  } finally {
    clearTimeout(timer);
    busy.delete(key);
  }
}
