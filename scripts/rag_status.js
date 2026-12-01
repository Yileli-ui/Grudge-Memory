// @ts-nocheck
// 「本聊天向量状态」弹窗(记忆检索页 › 卡B,2026-11-28 重做,R1):
// 逐段列出本聊天世界书里的总结有没有存进向量库;补存没存进去的、全部重新向量化、重存 / 只删某一段的向量。
// 「已存进向量库」看的是世界书里每段总结的 vectorized 记号(写总结、补存、重存时打上),不是去库里一条条核对。
// 补存、重存一律写进打开弹窗时本聊天自己的库;中途换了聊天就停下(免得写进别的聊天的库、关联到别的聊天)。
import { showRetModal } from "./rag.js";
import { getSummaryTextFromEntry, safeGetChatWorldbookName } from "./worldbook_api.js";
import { insertMemory, deleteMemory } from "./rag_logic.js";
import { getSmartCollectionId } from "./utils.js";
import { esc, tag, btn, readout, confirm, alertBox, toast, closeModal } from "./mainpanel/kit.js";

const MODAL_ID = "gm-ret-vecstatus-modal";
const PAGE_SIZE = 20;
let _page = 1;
let _data = [];
let _wbName = null;
let _lib = null;
let _busy = false;

const sameId = (a, b) => String(a) === String(b);
const histId = (h) => h?.unique_id || h?.index;
const isSummaryEntry = (e) => e?.extra && e.extra.createdBy === "grudge_summary" && Array.isArray(e.extra.history);

// 读世界书里本插件写的总结(每段一项),新的在前
async function loadSlices(wbName) {
  const entries = (await window.TavernHelper.getWorldbook(wbName)) || [];
  const out = [];
  for (const entry of entries) {
    if (!isSummaryEntry(entry)) continue;
    for (const h of entry.extra.history) {
      out.push({
        uid: entry.uid,
        uniqueId: histId(h),
        batchId: h.batch_id || null,
        range_start: h.range_start,
        range_end: h.range_end,
        tags: Array.isArray(h.tags) ? h.tags : [],
        narrative_time: h.narrative_time || entry.extra.narrative_time || new Date().toISOString(),
        isVectorized: h.vectorized !== false,
      });
    }
  }
  out.sort((a, b) => {
    if (a.batchId && b.batchId && a.batchId !== b.batchId) return b.batchId - a.batchId;
    return String(b.uniqueId).localeCompare(String(a.uniqueId), undefined, { numeric: true });
  });
  return out;
}

// 改世界书里某一段的「已存进向量库」记号;优先改 uid 对得上的那个条目。找到返回 true
export async function setVectorizedMark(wbName, uniqueId, value, preferUid) {
  let found = false;
  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    const has = (e) => isSummaryEntry(e) && e.extra.history.some((h) => sameId(histId(h), uniqueId));
    const target = entries.find((e) => preferUid !== undefined && e.uid === preferUid && has(e)) || entries.find(has);
    if (target) {
      for (const h of target.extra.history) {
        if (sameId(histId(h), uniqueId)) {
          h.vectorized = value;
          found = true;
        }
      }
    }
    return entries;
  });
  return found;
}

// 「只删这一段的向量」(毛病 12):后端只删向量文件(keepBm25),关键词库里这一段留着;
// 删成功后把世界书记号改回"没存进向量库",重开弹窗也显示没存
export async function deleteVectorOnly({ collectionId, uniqueId, wbName, uid }) {
  const res = await deleteMemory(collectionId, uniqueId, { keepBm25: true });
  if (!res || res.success !== true) return { ok: false, res };
  const marked = wbName ? await setVectorizedMark(wbName, uniqueId, false, uid) : false;
  return { ok: true, res, marked };
}

function counts() {
  const done = _data.filter((x) => x.isVectorized).length;
  return { done, todo: _data.length - done };
}

function headHtml() {
  const { done, todo } = counts();
  return readout([
    { k: "世界书", v: esc(_wbName || "—") },
    { k: "总结", v: esc(_data.length), small: "段" },
    { k: "已存进向量库", v: esc(done), small: "段" },
    { k: "没存进去", v: esc(todo), small: "段" },
  ]);
}

function rowHtml(it) {
  return `<div class="gm-ret-vs-row" data-unique-id="${esc(it.uniqueId)}" data-uid="${esc(it.uid)}">
    <div class="gm-ret-vs-head" title="点开看这段总结的全文">
      <span class="gm-ret-vs-id">#${esc(it.uniqueId)}</span>
      <span class="gm-ret-vs-state">${it.isVectorized ? tag("已存进向量库", "ok") : tag("没存进向量库", "warn")}</span>
      <span class="gm-unit">第 ${esc(it.range_start ?? "?")}–${esc(it.range_end ?? "?")} 楼</span>
      <span class="gm-grow gm-ret-vs-tags">${it.tags.map((t) => tag(t)).join(" ")}</span>
      <button type="button" class="gm-btn plain small btn-refresh-vector" title="重新存这一条:重读正文再向量化一次"><i class="fa-solid fa-database"></i></button>
      <button type="button" class="gm-btn plain small btn-del-vector" title="只删这一条的向量(正文和关键词库都保留)"><i class="fa-solid fa-trash"></i></button>
      <i class="fa-solid fa-chevron-right gm-ret-vs-toggle"></i>
    </div>
    <div class="gm-ret-vs-body" data-loaded="false" style="display:none"></div>
  </div>`;
}

function renderList() {
  const box = document.getElementById("grudge-rag-list-container");
  const pager = document.getElementById("grudge-rag-pagination");
  const head = document.getElementById("gm-ret-vs-head");
  if (head) head.innerHTML = headHtml();
  if (!box) return;
  const pages = Math.max(1, Math.ceil(_data.length / PAGE_SIZE));
  if (_page > pages) _page = pages;
  const items = _data.slice((_page - 1) * PAGE_SIZE, _page * PAGE_SIZE);
  box.innerHTML = items.length ? items.map(rowHtml).join("") : `<div class="gm-list-empty">本聊天的世界书里还没有总结</div>`;
  if (pager) {
    pager.innerHTML =
      pages <= 1
        ? ""
        : `<button type="button" class="gm-btn small page-btn" data-action="prev"${_page === 1 ? " disabled" : ""}>‹ 上一页</button><span>${_page} / ${pages}</span><button type="button" class="gm-btn small page-btn" data-action="next"${_page === pages ? " disabled" : ""}>下一页 ›</button>`;
  }
}

function setBusy(on) {
  _busy = !!on;
  ["grudge-rag-btn-sync-dirty", "grudge-rag-btn-rebuild-all", "grudge-rag-btn-refresh-list"].forEach((id) => {
    const b = document.getElementById(id);
    if (b) b.disabled = _busy;
  });
}

function progress(text, percent) {
  const area = document.getElementById("grudge-rag-progress-area");
  if (!area) return;
  if (text === null) {
    setTimeout(() => (area.style.display = "none"), 1200);
    return;
  }
  area.style.display = "";
  const t = document.getElementById("grudge-rag-progress-text");
  const p = document.getElementById("grudge-rag-progress-percent");
  const bar = document.getElementById("grudge-rag-progress-bar");
  if (t) t.textContent = text;
  if (p) p.textContent = `${percent}%`;
  if (bar) bar.style.width = `${percent}%`;
}

// 弹窗打开以后换了聊天:不再往库里写
function chatStillSame() {
  if (getSmartCollectionId() === _lib) return true;
  toast("warning", "已经换了聊天,这个弹窗作废;要看新聊天请重新打开");
  closeModal(MODAL_ID);
  return false;
}

const isBadText = (text) => !text || text.includes("(条目已丢失)") || text === "(内容标签丢失或为空)";

// 逐段存向量(补存 / 全部重新向量化);只写进打开弹窗时本聊天自己的库
async function runBatch(pick, verb) {
  if (_busy) return;
  setBusy(true);
  let ok = 0;
  let fail = 0;
  let stoppedAt = null;
  try {
    _data = await loadSlices(_wbName); // 先重读一遍,拿到最新的条目编号
    const items = _data.filter(pick);
    for (let i = 0; i < items.length; i++) {
      if (getSmartCollectionId() !== _lib) {
        stoppedAt = i;
        break;
      }
      const it = items[i];
      progress(`正在${verb}:${i + 1} / ${items.length}(第 ${it.uniqueId} 段)`, Math.round(((i + 1) / items.length) * 100));
      try {
        const text = await getSummaryTextFromEntry(it.uid, it.uniqueId);
        if (isBadText(text)) {
          fail++;
          continue;
        }
        const res = await insertMemory(text, it.tags, it.narrative_time, _lib, null, it.uniqueId, it.batchId);
        if (res && res.success === true) {
          ok++;
          it.isVectorized = true;
          await setVectorizedMark(_wbName, it.uniqueId, true, it.uid);
        } else fail++;
      } catch (err) {
        console.warn(`[记恶 检索] ${verb}第 ${it.uniqueId} 段失败:`, err);
        fail++;
      }
      if (i % 5 === 0) await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    setBusy(false);
    progress(null);
    renderList();
  }
  if (stoppedAt !== null) toast("warning", `已经换了聊天,${verb}在第 ${stoppedAt + 1} 段停下;停之前成功 ${ok} 段`);
  else if (fail) toast("warning", `${verb}完了:成功 ${ok} 段,失败 ${fail} 段(原因见「工具与排查 › 最近的问题」)`);
  else toast("success", `${verb}完了:${ok} 段都存好了`);
}

async function onSyncDirty() {
  if (!chatStillSame()) return;
  const todo = counts().todo;
  if (!todo) return toast("success", "每段都已经存进向量库了,不用补");
  const ok = await confirm({
    title: `把 ${todo} 段没存进向量库的总结补存进去?`,
    items: [`逐段调用向量模型(${todo} 次,耗额度),写进本聊天自己的库「${_lib}」`, "补的过程中别换聊天;换了会停下,已经补上的照样有效", "失败的那几段之后可以再点一次接着补"],
    okText: "开始补存",
    danger: false,
  });
  if (!ok) return;
  await runBatch((x) => !x.isVectorized, "补存");
}

async function onRebuildAll() {
  if (!chatStillSame()) return;
  if (!_data.length) return toast("info", "本聊天还没有总结");
  const ok = await confirm({
    title: `把全部 ${_data.length} 段总结重新存一遍向量?`,
    items: [
      `逐段重新调用向量模型(${_data.length} 次,耗额度,可能要好几分钟)`,
      `写进本聊天自己的库「${_lib}」;同一段的旧向量换成新算的`,
      "一般只在换了向量模型以后才需要",
      "中途停下时,还没处理到的那些保留旧向量",
    ],
    okText: "全部重新向量化",
  });
  if (!ok) return;
  await runBatch(() => true, "重新向量化");
}

async function onRowRefresh(rowEl, b) {
  if (!chatStillSame()) return;
  const uniqueId = rowEl.dataset.uniqueId;
  const it = _data.find((x) => sameId(x.uniqueId, uniqueId));
  if (!it) return;
  b.disabled = true;
  const stateEl = rowEl.querySelector(".gm-ret-vs-state");
  if (stateEl) stateEl.innerHTML = tag("处理中…", "info");
  try {
    // 条目编号可能变过:按这段的编号重新找它在哪个条目里
    const entries = (await window.TavernHelper.getWorldbook(_wbName)) || [];
    const host = entries.find((e) => isSummaryEntry(e) && e.extra.history.some((h) => sameId(histId(h), uniqueId)));
    if (!host) throw new Error("世界书里找不到这一段了,刷新列表看看是不是已经删了");
    const text = await getSummaryTextFromEntry(host.uid, uniqueId);
    if (isBadText(text)) throw new Error("读不到这一段的正文");
    const res = await insertMemory(text, it.tags, it.narrative_time, _lib, null, uniqueId, it.batchId);
    if (!res || res.success !== true) throw new Error(res?.error || "后端没说成功");
    await setVectorizedMark(_wbName, uniqueId, true, host.uid);
    it.uid = host.uid;
    rowEl.dataset.uid = String(host.uid);
    it.isVectorized = true;
    toast("success", `第 ${uniqueId} 段重新存好了`);
  } catch (err) {
    toast("error", `第 ${uniqueId} 段没存上:${err?.message || err}`);
  } finally {
    b.disabled = false;
    if (stateEl) stateEl.innerHTML = it.isVectorized ? tag("已存进向量库", "ok") : tag("没存进向量库", "warn");
    const head = document.getElementById("gm-ret-vs-head");
    if (head) head.innerHTML = headHtml();
  }
}

async function onRowDeleteVector(rowEl, b) {
  if (!chatStillSame()) return;
  const uniqueId = rowEl.dataset.uniqueId;
  const it = _data.find((x) => sameId(x.uniqueId, uniqueId));
  if (!it) return;
  const ok = await confirm({
    title: `只删第 ${uniqueId} 段的向量?`,
    items: [
      `向量库「${_lib}」里这一段的向量删掉,按意思找就找不到它了`,
      "世界书里的总结正文、关键词库里的这一段都保留,按关键词还能找到",
      "删完这一段标成「没存进向量库」;点「重新存这一条」或「补存没存进去的」就能补回来",
    ],
    okText: "删掉向量",
  });
  if (!ok) return;
  b.disabled = true;
  try {
    const r = await deleteVectorOnly({ collectionId: _lib, uniqueId, wbName: _wbName, uid: it.uid });
    if (!r.ok) {
      toast("error", r.res === null ? "记忆检索关着,删不了向量" : `第 ${uniqueId} 段的向量没删掉(后端没说成功)`);
      return;
    }
    it.isVectorized = false;
    const stateEl = rowEl.querySelector(".gm-ret-vs-state");
    if (stateEl) stateEl.innerHTML = tag("没存进向量库", "warn");
    const head = document.getElementById("gm-ret-vs-head");
    if (head) head.innerHTML = headHtml();
    toast("success", `第 ${uniqueId} 段的向量删掉了${r.marked ? "" : "(世界书里没找到这一段的记号)"}`);
  } catch (err) {
    toast("error", `没删掉:${err?.message || err}`);
  } finally {
    b.disabled = false;
  }
}

async function onToggleRow(rowEl) {
  const body = rowEl.querySelector(".gm-ret-vs-body");
  const icon = rowEl.querySelector(".gm-ret-vs-toggle");
  if (!body) return;
  if (body.style.display !== "none") {
    body.style.display = "none";
    if (icon) icon.style.transform = "";
    return;
  }
  body.style.display = "";
  if (icon) icon.style.transform = "rotate(90deg)";
  if (body.dataset.loaded === "true") return;
  body.textContent = "读取中…";
  const it = _data.find((x) => sameId(x.uniqueId, rowEl.dataset.uniqueId));
  try {
    const text = await getSummaryTextFromEntry(it ? it.uid : rowEl.dataset.uid, rowEl.dataset.uniqueId);
    body.textContent = text || "(空)";
  } catch (err) {
    body.textContent = "(读不到正文)";
  }
  body.dataset.loaded = "true";
}

function bindModal(el) {
  el.querySelector("#grudge-rag-btn-sync-dirty")?.addEventListener("click", () => onSyncDirty());
  el.querySelector("#grudge-rag-btn-rebuild-all")?.addEventListener("click", () => onRebuildAll());
  el.querySelector("#grudge-rag-btn-refresh-list")?.addEventListener("click", async () => {
    if (_busy || !chatStillSame()) return;
    _data = await loadSlices(_wbName);
    renderList();
  });
  el.querySelector("#grudge-rag-pagination")?.addEventListener("click", (e) => {
    const b = e.target.closest(".page-btn");
    if (!b) return;
    _page += b.dataset.action === "prev" ? -1 : 1;
    renderList();
  });
  el.querySelector("#grudge-rag-list-container")?.addEventListener("click", (e) => {
    const rowEl = e.target.closest(".gm-ret-vs-row");
    if (!rowEl) return;
    const b = e.target.closest("button");
    if (b?.classList.contains("btn-refresh-vector")) return onRowRefresh(rowEl, b);
    if (b?.classList.contains("btn-del-vector")) return onRowDeleteVector(rowEl, b);
    if (!b && e.target.closest(".gm-ret-vs-head")) return onToggleRow(rowEl);
  });
}

export async function showVectorStatusModal() {
  if (!window.TavernHelper) {
    toast("warning", "酒馆助手没加载,读不了世界书");
    return;
  }
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) {
    await alertBox({ title: "本聊天还没有总结", text: "本聊天还没绑定世界书,也就还没有总结可以存进向量库。" });
    return;
  }
  _wbName = wbName;
  _lib = getSmartCollectionId();
  _page = 1;
  _data = await loadSlices(wbName);
  const el = showRetModal({
    id: MODAL_ID,
    title: "本聊天向量状态",
    icon: "fa-list-check",
    width: 840,
    body: `<div id="gm-ret-vs-head">${headHtml()}</div>
      <div class="gm-row-desc">「已存进向量库」看的是世界书里每段总结的记号(写总结、补存、重存时打上),不是去库里一条条核对。补存和重存都写进本聊天自己的库「${esc(_lib || "(没打开聊天)")}」。</div>
      <div class="gm-btns" style="margin:8px 0">
        ${btn({ id: "grudge-rag-btn-sync-dirty", text: "补存没存进去的", icon: "fa-cloud-arrow-up", kind: "primary", small: true, title: "把没存进向量库的逐段补上(调用向量模型)" })}
        ${btn({ id: "grudge-rag-btn-rebuild-all", text: "全部重新向量化", icon: "fa-rotate", kind: "danger", small: true, title: "全部总结重新存一遍向量(耗额度)" })}
        ${btn({ id: "grudge-rag-btn-refresh-list", icon: "fa-rotate-right", small: true, kind: "plain", title: "刷新(重读世界书)" })}
      </div>
      <div id="grudge-rag-progress-area" class="gm-ret-progress" style="display:none"><div class="gm-ret-progress-text"><span id="grudge-rag-progress-text"></span><span id="grudge-rag-progress-percent"></span></div><div class="gm-progress"><i id="grudge-rag-progress-bar"></i></div></div>
      <div id="grudge-rag-list-container" class="gm-list"></div>
      <div id="grudge-rag-pagination" class="gm-pager"></div>`,
  });
  if (!el) return;
  bindModal(el);
  renderList();
}

// 打开记忆检索总开关时调用:有没存进向量库的总结就提醒一句(只提醒,不自动补)
export async function checkAndSyncDirtyVectors() {
  if (!window.TavernHelper) return;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;
  const entries = (await window.TavernHelper.getWorldbook(wbName)) || [];
  let n = 0;
  for (const e of entries) {
    if (!isSummaryEntry(e)) continue;
    for (const h of e.extra.history) if (h.vectorized === false) n++;
  }
  if (n) toast("warning", `本聊天有 ${n} 段总结还没存进向量库:到「记忆检索 › 本聊天向量状态」里点「补存没存进去的」`);
}
