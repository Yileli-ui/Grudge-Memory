// @ts-nocheck
// 「工具与排查」页(2026-11-28 重做):
//  · 最近的问题(读后端诊断日志,翻成大白话,只读)
//  · 最近一次注入的记忆(原顶栏卷轴弹窗;现在显示真正写进提示词的内容)
//  · 运行日志(原「神经连接日志」)
//  · 导入 ChatGPT 聊天记录(原「GPT 格式转换」)
//  · 分支收养检查与控制台命令
// 思考引擎、净化滤层、检索实验室搬去了记忆检索页(scripts/mainpanel/retrieval_extras.js)。
import { esc, card, row, btn, txt, modal, openModal, toast, callout, readout } from "./mainpanel/kit.js";
import { fetchIncidents, renderIncidentList } from "./mainpanel/incidents.js";
import { onPageShow } from "./mainpanel/shell.js";
import { getLastInjection } from "./interceptor.js";

// ======================= ChatGPT 记录转换(逻辑沿用旧版) =======================

// 机器看的时间:标准 ISO 8601(send_date 用)
function formatIsoDate(timestamp) {
  return new Date(timestamp * 1000).toISOString();
}

// 人看的时间:November 12, 2024 12:43am(写进正文)
function formatHumanDate(timestamp) {
  const date = new Date(timestamp * 1000);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  let hours = date.getHours();
  const minutes = date.getMinutes().toString().padStart(2, "0");
  const ampm = hours >= 12 ? "pm" : "am";
  hours = hours % 12;
  hours = hours ? hours : 12;
  return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()} ${hours}:${minutes}${ampm}`;
}

// 解析一个 ChatGPT 导出的对话 JSON,转成酒馆聊天 JSONL。返回 {blob, fileName};解析不了时抛错(带原因)
export function processGptJson(jsonContent, fileName, userName, charName) {
  let gptData;
  try {
    gptData = JSON.parse(jsonContent);
  } catch (e) {
    throw new Error("不是合法的 JSON");
  }
  const mapping = gptData?.mapping;
  if (!mapping || typeof mapping !== "object") throw new Error("里面没有 ChatGPT 对话结构(缺 mapping)");
  let currentNodeId = gptData.current_node;
  const messages = [];

  // 从当前节点倒着走回根,取出这条对话链
  while (currentNodeId) {
    const node = mapping[currentNodeId];
    if (node && node.message) {
      const msgData = node.message;
      if (msgData.content && msgData.content.parts && msgData.content.parts.length > 0 && msgData.content.parts[0] !== "") {
        messages.unshift(msgData);
      }
    }
    currentNodeId = node ? node.parent : null;
  }

  if (messages.length === 0) throw new Error("没有找到任何消息");

  const createTime = gptData.create_time || messages[0].create_time || Date.now() / 1000;
  const header = {
    user_name: userName || "User",
    character_name: charName || "Assistant",
    create_date: formatHumanDate(createTime),
    chat_metadata: { import_info: "Grudge-Memory - GPT Converter" },
  };
  const stLines = [JSON.stringify(header)];

  messages.forEach((msg) => {
    const role = msg.author?.role;
    let content = msg.content.parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join("\n");
    const msgTime = msg.create_time || createTime;
    const isoTimeStr = formatIsoDate(msgTime);
    const humanTimeStr = formatHumanDate(msgTime);
    // 只在你的消息开头加时间,作为每一轮的开始标记
    if (role === "user") content = `[${humanTimeStr}]\n${content}`;

    const stMsg = { name: "", is_user: false, is_system: false, send_date: isoTimeStr, mes: content, extra: {}, force_avatar: "" };
    if (role === "user") {
      stMsg.name = userName || "User";
      stMsg.is_user = true;
    } else if (role === "assistant") {
      stMsg.name = charName || "Assistant";
    } else if (role === "system" || role === "tool") {
      stMsg.name = "System";
      stMsg.is_system = true;
      stMsg.mes = role === "tool" ? `(Tool Output)\n${content}` : content;
    }
    stLines.push(JSON.stringify(stMsg));
  });

  const blob = new Blob([stLines.join("\n")], { type: "application/jsonl" });
  const dateObj = new Date(createTime * 1000);
  const timeStr = `${dateObj.getFullYear()}-${dateObj.getMonth() + 1}-${dateObj.getDate()}`;
  const safeCharName = (charName || "Assistant").replace(/[^a-z0-9一-龥]/gi, "_");
  return { blob, fileName: `${safeCharName}_${timeStr}_converted.jsonl` };
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(String(e.target.result || ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsText(file);
  });
}

function downloadBlob(blob, fileName) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

// ======================= 页面模板 =======================

function issuesCard() {
  return card({
    id: "gm-tools-issues",
    icon: "fa-triangle-exclamation",
    title: "最近的问题",
    jump: "最近的问题",
    sub: "记恶出错时会在后端记一笔诊断日志。这里读最近 20 条,翻成大白话。只读,不改任何东西。",
    headExtra: btn({ id: "gm-tools-issues-refresh", text: "刷新", icon: "fa-rotate", small: true, kind: "plain" }),
    body: `<div class="gm-btns" style="margin-bottom:6px"><label class="gm-checkline"><input type="checkbox" id="gm-tools-issues-thischat" data-instant>只看当前聊天</label></div>
      <div id="gm-tools-issues-list"><div class="gm-empty">读取中…</div></div>`,
  });
}

function injectCard() {
  return card({
    id: "gm-tools-inject",
    icon: "fa-scroll",
    title: "最近一次注入的记忆",
    jump: "最近一次注入的记忆",
    sub: "上一轮生成前,记忆检索真正放进提示词的内容(净化滤层和注入上限都已算上)。状态块走预设里的「记恶状态」条目,图谱摘要是另一个世界书条目,都不在这里。",
    body: `<div class="gm-btns">${btn({ id: "gm-tools-open-inject", text: "打开看看", icon: "fa-eye", kind: "primary" })}<span class="gm-unit" id="gm-tools-inject-brief"></span></div>`,
  });
}

function logCard() {
  return card({
    id: "gm-tools-log",
    icon: "fa-terminal",
    title: "运行日志",
    jump: "运行日志",
    sub: "只收带「记恶」或 grudge 字样的浏览器控制台日志,最多留最近 200 行;刷新网页就清空。",
    headExtra: `${btn({ id: "grudge_btn_clear_log", text: "清空", icon: "fa-trash", small: true, kind: "plain" })}${btn({ id: "grudge_btn_toggle_log", text: "展开", icon: "fa-chevron-down", small: true })}`,
    body: `<div id="grudge-console-container" class="gm-log" style="display:none"><div id="grudge-log-output"><div class="gm-log-wait">等待日志…</div></div></div>
      <div class="gm-btns" style="margin-top:6px"><label class="gm-checkline"><input type="checkbox" id="grudge_log_autoscroll" checked data-instant>有新日志时自动滚到底</label></div>`,
  });
}

function gptCard() {
  return card({
    id: "gm-tools-gpt",
    icon: "fa-file-import",
    title: "导入 ChatGPT 聊天记录",
    jump: "导入 ChatGPT 聊天记录",
    scope: "once",
    sub: "把 ChatGPT 导出的单个对话 JSON 转成酒馆的聊天文件(.jsonl),转好后浏览器直接下载;再到酒馆里用「导入聊天」导进角色。每条你的消息开头会加上发送时间。",
    body:
      row({ label: "你的名字", desc: "转出来的文件里,你的消息署这个名字。", ctrl: txt({ id: "grudge-tool-username", value: "User", instant: true }) }) +
      row({ label: "对方的名字", desc: "ChatGPT 的回复署这个名字(一般填角色名)。", ctrl: txt({ id: "grudge-tool-charname", value: "Assistant", instant: true }) }) +
      `<input type="file" id="grudge-gpt-upload" accept=".json" multiple style="display:none">
      <div class="gm-btns" style="margin-top:10px">${btn({ id: "grudge_btn_upload_json", text: "选择文件", icon: "fa-folder-open" })}${btn({ id: "grudge_btn_convert_json", text: "开始转换", icon: "fa-bolt", kind: "primary", attrs: { disabled: true } })}</div>
      <div id="grudge-file-list-container" class="gm-list" style="display:none"></div>`,
  });
}

function cmdCard() {
  return card({
    id: "gm-tools-cmd",
    icon: "fa-code",
    title: "分支收养与控制台命令",
    jump: "控制台命令",
    body:
      row({
        label: "重新检查分支收养",
        scope: "chat",
        desc: "当前聊天是从别的聊天分出来的分支时,重新问一次:接着用父聊天的记忆,还是从零开始。不是分支的聊天点了没反应。",
        ctrl: btn({ id: "gm-tools-adopt-check", text: "检查", icon: "fa-code-branch" }),
      }) +
      row({
        label: "控制台命令",
        stack: true,
        desc: "在酒馆页面按 F12 打开浏览器控制台,输入后回车。一般用不到,排查时备用。",
        ctrl: `<div class="gm-pre" style="width:100%">GrudgeAdoptBranch()            重新检查分支收养(同上面的按钮)
GrudgeGraphExtractBatch(批号)    对某一批总结重新抽一次图谱(会调用状态模型)
grudgeTest.query({...})          直接调检索接口(开发用)</div>`,
      }),
  });
}

// ======================= 最近一次注入的记忆 =======================

const INJECT_MODAL_ID = "gm-inject-modal";

function fmtClock(ms) {
  const d = new Date(ms);
  if (isNaN(d)) return "";
  const p2 = (n) => String(n).padStart(2, "0");
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

function currentChatId() {
  try {
    return SillyTavern.getContext().getCurrentChatId?.() || "";
  } catch (e) {
    return "";
  }
}

function itemBlock(item, { isChat, vecIds, bmIds, injectedText }) {
  const uid = String(item.index || item.id);
  const viaVec = vecIds.has(uid);
  const viaBm = bmIds.has(uid);
  let how;
  if (viaVec && viaBm) how = "两路都找到";
  else if (viaBm) how = "按关键词找到";
  else if (viaVec) how = "按意思找到";
  else how = String(item.type || "").toLowerCase() === "bm25" ? "按关键词找到" : "按意思找到";
  const text = String(item.text || item.content || "");
  // 注入上限会挡掉一部分:看它的正文在不在最终文字里
  const probe = text.replace(/\s+/g, " ").trim().slice(0, 40);
  const flatInjected = injectedText.replace(/\s+/g, " ");
  const inPrompt = !probe || flatInjected.includes(probe);
  const score = item.rerank_score != null ? `重排分 ${Number(item.rerank_score).toFixed(3)}` : item.score != null ? `相关度 ${Number(item.score).toFixed(3)}` : "";
  const src = isChat
    ? `来自 ${item.source || item._source_collection || "未知库"} · 第 ${uid} 段`
    : `${item.doc_name || "未知文档"} · 第 ${item.chunk_index ?? "?"} 块`;
  return `<div class="gm-inj-item${inPrompt ? "" : " is-dropped"}">
    <div class="gm-inj-meta"><span class="gm-tag info">${esc(how)}</span>${item._refined ? `<span class="gm-tag">筛选时压缩过</span>` : ""}${inPrompt ? "" : `<span class="gm-tag warn">超出注入上限,没放进去</span>`}<span class="gm-grow">${esc(src)} · ${text.length} 字</span><span class="gm-unit">${esc(score)}</span></div>
    <div class="gm-inj-text">${esc(text || "(空)")}</div>
  </div>`;
}

function renderInjectBody() {
  const rec = getLastInjection();
  const chatId = currentChatId();
  if (!rec || (chatId && rec.chatId && rec.chatId !== chatId)) {
    return `<div class="gm-empty">本聊天还没有记录:还没生成过,或者记忆检索没开。</div>`;
  }
  const chatItems = rec.chatItems || [];
  const kbItems = rec.kbItems || [];
  const vecChat = new Set(rec.vecChatIds || []);
  const bmChat = new Set(rec.bm25ChatIds || []);
  const vecKb = new Set(rec.vecKbIds || []);
  const bmKb = new Set(rec.bm25KbIds || []);
  const chatLen = (rec.chatText || "").length;
  const kbLen = (rec.kbText || "").length;
  let html = readout([
    { k: "时间", v: esc(fmtClock(rec.at)) },
    { k: "聊天记忆", v: esc(chatItems.length), small: "段" },
    { k: "知识库", v: esc(kbItems.length), small: "段" },
    { k: "放进提示词的字数", v: esc(chatLen + kbLen), small: "字" },
  ]);
  if (!chatItems.length && !kbItems.length && !rec.recentText) {
    return html + `<div class="gm-empty">这一轮检索没有找到要放的记忆。</div>`;
  }
  if (chatItems.length) {
    html += `<div class="gm-sec-title">来自聊天记忆(${chatItems.length})</div>`;
    html += chatItems.map((it) => itemBlock(it, { isChat: true, vecIds: vecChat, bmIds: bmChat, injectedText: rec.chatText || "" })).join("");
  }
  if (kbItems.length) {
    html += `<div class="gm-sec-title">来自知识库(${kbItems.length})</div>`;
    html += kbItems.map((it) => itemBlock(it, { isChat: false, vecIds: vecKb, bmIds: bmKb, injectedText: rec.kbText || "" })).join("");
  }
  html += `<details class="gm-more"><summary><span class="gm-more-title">真正写进提示词的原文</span> <span class="gm-more-hint">含注入模板、批次标头、「强制插入最新几个总结」</span></summary><div class="gm-more-body">
    <div class="gm-sec-title">聊天记忆条目</div><div class="gm-pre">${esc(rec.chatText || "(空)")}</div>
    <div class="gm-sec-title">知识库条目</div><div class="gm-pre">${esc(rec.kbText || "(空)")}</div>
  </div></details>`;
  return html;
}

function openInjectModal() {
  if (!document.getElementById(INJECT_MODAL_ID)) {
    document.body.insertAdjacentHTML("beforeend", modal({ id: INJECT_MODAL_ID, title: "最近一次注入的记忆", icon: "fa-scroll", width: 820 }));
  }
  const body = document.querySelector(`#${INJECT_MODAL_ID} .gm-modal-body`);
  if (body) body.innerHTML = renderInjectBody();
  openModal(INJECT_MODAL_ID);
}

function refreshInjectBrief() {
  const el = document.getElementById("gm-tools-inject-brief");
  if (!el) return;
  const rec = getLastInjection();
  const chatId = currentChatId();
  if (!rec || (chatId && rec.chatId && rec.chatId !== chatId)) el.textContent = "本聊天还没有记录";
  else el.textContent = `${fmtClock(rec.at)} · 聊天记忆 ${(rec.chatItems || []).length} 段 · 知识库 ${(rec.kbItems || []).length} 段`;
}

// ======================= 最近的问题 =======================

async function refreshIssues() {
  const box = document.getElementById("gm-tools-issues-list");
  if (!box) return;
  box.innerHTML = `<div class="gm-empty">读取中…</div>`;
  try {
    const onlyThis = document.getElementById("gm-tools-issues-thischat")?.checked;
    let chat;
    if (onlyThis) {
      try {
        chat = SillyTavern.getContext().chatId || undefined;
      } catch (e) {
        chat = undefined;
      }
    }
    const items = await fetchIncidents({ limit: 20, chat });
    box.innerHTML = renderIncidentList(items, { empty: onlyThis ? "当前聊天最近没有问题记录。" : "最近没有问题记录。" });
  } catch (e) {
    box.innerHTML = callout(esc(e?.message || String(e)), "danger");
  }
}

// ======================= 运行日志 =======================

let isConsoleProxied = false;
const MAX_LOG_LINES = 200;
const TRUNCATE_TARGETS = ["[WI] Adding", "[QR2] calling", "传进来的消息:", "Google Request:"];

function setupLogInterceptor() {
  if (isConsoleProxied) return;
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };

  function processLog(type, args) {
    try {
      let msgStr = args
        .map((arg) => {
          if (arg instanceof Error) return arg.stack || arg.message;
          if (typeof arg === "object") {
            try {
              return JSON.stringify(arg);
            } catch (e) {
              return "[对象]";
            }
          }
          return String(arg);
        })
        .join(" ");
      // 几种特别长的酒馆日志只留头尾
      if (TRUNCATE_TARGETS.some((k) => msgStr.includes(k)) && msgStr.length > 250) {
        const HEAD_N = 120;
        const TAIL_N = 80;
        const folded = msgStr.length - HEAD_N - TAIL_N;
        if (folded > 0) msgStr = msgStr.substring(0, HEAD_N) + `\n…(中间省略 ${folded} 个字)…\n` + msgStr.substring(msgStr.length - TAIL_N);
      }
      if (!(msgStr.includes("记恶") || /grudge/i.test(msgStr))) return;
      const out = document.getElementById("grudge-log-output");
      if (!out) return;
      const wait = out.querySelector(".gm-log-wait");
      if (wait) wait.remove();
      const line = document.createElement("div");
      line.className = `gm-log-line ${type}`;
      line.innerHTML = `<span class="t">[${esc(new Date().toLocaleTimeString())}]</span> <span class="k">[${esc(type.toUpperCase())}]</span> ${esc(msgStr)}`;
      out.appendChild(line);
      while (out.children.length > MAX_LOG_LINES) out.firstElementChild?.remove();
      const box = document.getElementById("grudge-console-container");
      if (document.getElementById("grudge_log_autoscroll")?.checked && box && box.style.display !== "none") {
        setTimeout(() => (box.scrollTop = box.scrollHeight), 0);
      }
    } catch (e) {
      // 这里出错什么都别做:不能再调 console.error,否则会被自己拦截、无限循环
    }
  }

  for (const type of ["log", "warn", "error", "info"]) {
    console[type] = function (...args) {
      original[type].apply(console, args);
      processLog(type, args);
    };
  }
  isConsoleProxied = true;
  console.log("[记恶] 运行日志已接上");
}

// ======================= 初始化 =======================

export function initToolsSettings() {
  const root = document.getElementById("tab-tools");
  if (!root) return;
  root.innerHTML = issuesCard() + injectCard() + logCard() + gptCard() + cmdCard();

  // 最近的问题
  $("#gm-tools-issues-refresh").on("click", () => refreshIssues());
  $("#gm-tools-issues-thischat").on("change", () => refreshIssues());

  // 最近一次注入的记忆
  $("#gm-tools-open-inject").on("click", () => openInjectModal());

  // 运行日志
  setupLogInterceptor();
  $("#grudge_btn_toggle_log").on("click", function () {
    const box = document.getElementById("grudge-console-container");
    if (!box) return;
    const show = box.style.display === "none";
    box.style.display = show ? "block" : "none";
    this.innerHTML = show ? `<i class="fa-solid fa-chevron-up"></i><span>收起</span>` : `<i class="fa-solid fa-chevron-down"></i><span>展开</span>`;
    if (show && document.getElementById("grudge_log_autoscroll")?.checked) box.scrollTop = box.scrollHeight;
  });
  $("#grudge_btn_clear_log").on("click", () => {
    const out = document.getElementById("grudge-log-output");
    if (out) out.innerHTML = `<div class="gm-log-wait">已清空,等待新日志…</div>`;
  });

  // 导入 ChatGPT 聊天记录
  const uploadInput = document.getElementById("grudge-gpt-upload");
  const listBox = document.getElementById("grudge-file-list-container");
  const convertBtn = document.getElementById("grudge_btn_convert_json");
  const uploadBtn = document.getElementById("grudge_btn_upload_json");
  const resetGpt = () => {
    uploadInput.value = "";
    listBox.innerHTML = "";
    listBox.style.display = "none";
    convertBtn.disabled = true;
    uploadBtn.innerHTML = `<i class="fa-solid fa-folder-open"></i><span>选择文件</span>`;
  };
  uploadBtn.addEventListener("click", () => uploadInput.click());
  uploadInput.addEventListener("change", () => {
    const files = Array.from(uploadInput.files || []);
    if (!files.length) return resetGpt();
    listBox.style.display = "block";
    listBox.innerHTML = files
      .map((f) => `<div class="gm-list-row"><i class="fa-solid fa-file-code"></i><span class="gm-grow">${esc(f.name)}</span><span class="gm-unit">${(f.size / 1024).toFixed(1)} KB</span></div>`)
      .join("");
    convertBtn.disabled = false;
    uploadBtn.innerHTML = `<i class="fa-solid fa-rotate"></i><span>重新选择(${files.length} 个)</span>`;
  });
  convertBtn.addEventListener("click", async () => {
    const files = Array.from(uploadInput.files || []);
    if (!files.length) return;
    const userName = String(document.getElementById("grudge-tool-username")?.value || "").trim();
    const charName = String(document.getElementById("grudge-tool-charname")?.value || "").trim();
    convertBtn.disabled = true;
    const ok = [];
    const failed = [];
    for (const file of files) {
      try {
        const text = await readFileText(file);
        const result = processGptJson(text, file.name, userName, charName);
        downloadBlob(result.blob, result.fileName);
        ok.push(file.name);
      } catch (e) {
        failed.push(`${file.name}(${e?.message || e})`);
      }
    }
    if (failed.length && ok.length) toast("warning", `转好 ${ok.length} 个,已开始下载;${failed.length} 个没转成:${failed.join("、")}`);
    else if (failed.length) toast("error", `一个都没转成:${failed.join("、")}`);
    else toast("success", `${ok.length} 个文件都转好了,已开始下载`);
    resetGpt();
  });

  // 分支收养检查
  $("#gm-tools-adopt-check").on("click", async () => {
    if (typeof window.GrudgeAdoptBranch !== "function") {
      toast("warning", "分支收养功能还没加载好");
      return;
    }
    try {
      await window.GrudgeAdoptBranch();
    } catch (e) {
      toast("error", `检查失败:${e?.message || e}`);
    }
  });

  onPageShow("tools", () => {
    refreshIssues();
    refreshInjectBrief();
  });
}
