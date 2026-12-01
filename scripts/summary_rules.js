// 剧情总结页用到的纯函数(2026-11-28 面板重做):不碰酒馆、不碰页面,单测直接调。
// summary.js(页面)、summary_logic.js(总结流程)、worldbook_api.js(世界书)都从这里取同一套规则,
// 免得"看看下一批会发什么"和真正自动总结、确认框里写的后果和实际做的对不上。
//
// 术语:一段总结 = 世界书条目 extra.history 里的一项(代码里叫切片 slice);批 = 一次总结产出的几段(batch_id)。
// 新数据 unique_id 形如 "6_1"(第 6 批第 1 段);旧数据只有 index(= 批号,没有段号)。

// ---------------------------------------------------------------- 数字设置的范围
// min/max:界面能存的范围(超出就夹到范围内,框里改成实际存的值);def:设置里没有时的缺省
export const LIMITS = Object.freeze({
  trigger_interval: Object.freeze({ min: 5, max: 1000, def: 30 }),
  hide_skip_count: Object.freeze({ min: 0, max: 999, def: 5 }),
  volume_size: Object.freeze({ min: 1, max: 100, def: 4 }),
  keep_resident_volumes: Object.freeze({ min: 0, max: 100, def: 3 }),
  max_chars: Object.freeze({ min: 200, max: 20000, def: 2500 }),
  portrait_per_character: Object.freeze({ min: 20, max: 2000, def: 120 }),
  prev_count: Object.freeze({ min: 0, max: 50, def: 0 }),
});

// 数字框的值 → {value, invalid, clamped}。0 是合法值(不再被 `|| 默认值` 吞掉);
// 空或不是数字 → invalid(调用方保留旧值、把旧值放回框里);小数四舍五入;超出范围夹到范围内(clamped=true)
export function clampInt(raw, { min = -Infinity, max = Infinity } = {}) {
  const s = String(raw ?? "").trim();
  if (s === "") return { value: null, invalid: true, clamped: false };
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: null, invalid: true, clamped: false };
  const v = Math.min(max, Math.max(min, Math.round(n)));
  return { value: v, invalid: false, clamped: v !== n };
}

// ---------------------------------------------------------------- 一段总结的统一读法(新旧数据都认)
export function batchIdOf(h) {
  const b = h?.batch_id !== undefined ? h.batch_id : h?.index;
  const n = Number(b);
  return b === undefined || b === null || b === "" || !Number.isFinite(n) ? null : n;
}

export function sliceIdOf(h) {
  if (h?.slice_id === undefined || h?.slice_id === null) return 0;
  const n = Number(h.slice_id);
  return Number.isFinite(n) ? n : 0;
}

export function uniqueIdOf(h) {
  const u = h?.unique_id !== undefined ? h.unique_id : h?.index;
  return u === undefined || u === null ? "" : String(u);
}

// 手工补的总结:新写入的带 manual:true;以前补的楼层记成 0-0、也没有首尾楼指纹(真总结第 0 楼会带指纹)
export function isManualSlice(h) {
  if (!h || typeof h !== "object") return false;
  if (h.manual === true) return true;
  return Number(h.range_start) === 0 && Number(h.range_end) === 0 && !h.anchor_start && !h.anchor_end;
}

// 人看的编号:"第 6 批第 1 段";旧数据没有段号时只写批号
export function sliceLabel(h) {
  const b = batchIdOf(h);
  const s = sliceIdOf(h);
  if (b === null) return `第 ${uniqueIdOf(h) || "?"} 段`;
  return s > 0 ? `第 ${b} 批第 ${s} 段` : `第 ${b} 批`;
}

// 一批的概况:有几段、真正的楼层范围(手工补的段不算)、手工补的有几段
export function batchSummary(slices, batchId) {
  const own = (slices || []).filter((s) => batchIdOf(s) === batchId);
  const real = own.filter((s) => !isManualSlice(s));
  const starts = real.map((s) => Number(s.range_start)).filter(Number.isFinite);
  const ends = real.map((s) => Number(s.range_end)).filter(Number.isFinite);
  return {
    batchId,
    exists: own.length > 0,
    count: own.length,
    manualCount: own.length - real.length,
    start: starts.length ? Math.min(...starts) : null,
    end: ends.length ? Math.max(...ends) : null,
  };
}

function rangeText(b) {
  return b.start !== null && b.end !== null ? `第 ${b.start}–${b.end} 楼,` : "";
}

function listBatches(ids, max = 5) {
  const u = [...new Set(ids)].sort((a, b) => a - b);
  const shown = u.slice(0, max).join("、");
  return u.length > max ? `第 ${shown} 等 ${u.length} 批` : `第 ${shown} 批`;
}

// ---------------------------------------------------------------- 批号
// 自动总结下一批用的批号:从「已写到第几批 + 1」起,跳过世界书里已经有的批号——
// 以前只按进度加 1,进度被改小或手工写过更大的批号时,自动批次会悄悄整批覆盖同号的旧总结(毛病 9)
export function pickAutoBatchIndex(lastIdx, takenIds) {
  const taken = takenIds instanceof Set ? takenIds : new Set(takenIds || []);
  const base = Number(lastIdx);
  let n = (Number.isFinite(base) ? Math.floor(base) : 0) + 1;
  if (n < 1) n = 1;
  while (taken.has(n)) n++;
  return n;
}

// ---------------------------------------------------------------- 自动总结的下一批
// 与真正自动跑的同一套规则:够 interval 楼才总结;末楼是你的发言就退一楼(留给下一批开头);
// 末楼是 AI 回复时要等下一楼出现(防止这条还要重新生成);最后吸附到附近的场景断点。
// isUserFloor(id) → true/false,读不到这一楼返回 null;snap(end) → 吸附后的末楼(可省略)。
// 返回 {state, start, end, target, need}:state = ok | not_yet | wait_next | unreadable | invalid | empty
export function computeAutoRange({ lastId, interval, latestId, isUserFloor, snap } = {}) {
  const last = Number.isFinite(Number(lastId)) ? Number(lastId) : -1;
  const iv = Number(interval);
  if (!Number.isFinite(latestId) || latestId < 0) return { state: "empty" };
  if (!Number.isFinite(iv) || iv < 1) return { state: "invalid", start: last + 1, end: last, target: last };
  const target = last + iv;
  if (latestId < target) return { state: "not_yet", start: last + 1, end: latestId, target, need: target - latestId };
  const user = typeof isUserFloor === "function" ? isUserFloor(target) : null;
  if (user === null || user === undefined) return { state: "unreadable", start: last + 1, end: target, target };
  let end;
  if (user) {
    end = target - 1;
  } else {
    if (latestId === target) return { state: "wait_next", start: last + 1, end: target, target, need: 1 };
    end = target;
  }
  if (typeof snap === "function") end = snap(end);
  const start = last + 1;
  if (start > end) return { state: "invalid", start, end, target };
  return { state: "ok", start, end, target };
}

// 打开"后台自动总结"时本聊天大约欠几批(粗算:每 interval 楼一批,不算末楼修正)
export function estimatePendingBatches(lastId, latestId, interval) {
  const last = Number.isFinite(Number(lastId)) ? Number(lastId) : -1;
  const iv = Number(interval);
  if (!Number.isFinite(latestId) || latestId < 0 || !Number.isFinite(iv) || iv < 1) return { count: 0 };
  const gap = latestId - last;
  const count = gap >= iv ? Math.floor(gap / iv) : 0;
  return count ? { count, from: last + 1, to: last + count * iv } : { count: 0 };
}

// 卡A 读数"下一批大约在":{v, small}
export function describeNextBatch({ chatOpen = true, lastId = -1, latestId = -1, interval, autoRun = true } = {}) {
  if (!chatOpen) return { v: "—", small: "没有打开聊天" };
  const iv = Number(interval);
  if (!Number.isFinite(iv) || iv < 1) return { v: "—", small: "" };
  const last = Number.isFinite(Number(lastId)) ? Number(lastId) : -1;
  const target = last + iv;
  const off = autoRun ? "" : "(后台自动总结关着)";
  if (!Number.isFinite(latestId) || latestId < 0) return { v: `第 ${target} 楼`, small: `聊天还没有楼${off}` };
  if (latestId >= target) return { v: `第 ${target} 楼`, small: autoRun ? "楼数已经够了,随时会总结" : `楼数已经够了${off}` };
  return { v: `第 ${target} 楼`, small: `还差 ${target - latestId} 楼${off}` };
}

// ---------------------------------------------------------------- 修改进度(毛病 9:把后果算出来写进确认框)
// 输入:改前改后的楼号/批号、最新楼、本世界书里的全部总结段、已占用的批号。
// 返回 {errors, changed, items, alignHidden, nextIndex}:alignHidden=往回改且后面没有更靠后的批次,要解除隐藏
export function describeProgressEdit({ oldId, oldIdx, newId, newIdx, latestId, slices = [], takenIds } = {}) {
  const errors = [];
  if (!Number.isInteger(newId) || newId < -1) errors.push("「总结到第几楼」要填 -1 或更大的整数(-1 = 还没总结过)");
  if (!Number.isInteger(newIdx) || newIdx < 0) errors.push("「已写到第几批」要填 0 或更大的整数");
  if (errors.length) return { errors, changed: false, items: [], alignHidden: false, nextIndex: null };
  if (newId === oldId && newIdx === oldIdx) return { errors, changed: false, items: [], alignHidden: false, nextIndex: null };
  const items = [];
  let alignHidden = false;
  if (Number.isFinite(latestId) && newId > latestId) {
    items.push(`第 ${newId} 楼还不存在(最新是第 ${latestId} 楼),聊天写到那里之前不会自动总结`);
  }
  if (newId > oldId) {
    items.push(`第 ${oldId + 1}–${newId} 楼会被跳过:不会被总结,下次总结后还会和更早的楼一起被隐藏(两头都没有)`);
  } else if (newId < oldId) {
    const later = slices.filter((s) => !isManualSlice(s) && Number(s.range_end) > newId);
    if (later.length) {
      const maxEnd = Math.max(...later.map((s) => Number(s.range_end)));
      items.push(
        `世界书里还有总结到第 ${maxEnd} 楼的批次(${listBatches(later.map(batchIdOf).filter((x) => x !== null))}):下次自动总结开头会把进度改回第 ${maxEnd} 楼。真要重做这段,先在「总结管理」里删掉这些批次(删的时候可以勾「退进度」)`,
      );
    } else {
      items.push(`第 ${newId + 1}–${oldId} 楼会重新总结,这些楼的隐藏会先解除`);
      alignHidden = true;
    }
  }
  const nextIndex = pickAutoBatchIndex(newIdx, takenIds);
  if (nextIndex !== newIdx + 1) items.push(`第 ${newIdx + 1} 批已经存在:下一批不会覆盖它,会写成第 ${nextIndex} 批`);
  else if (newIdx !== oldIdx) items.push(`下一批写成第 ${nextIndex} 批`);
  items.push(`之后自动总结从第 ${newId + 1} 楼接着往下总结;进度只记在本聊天里`);
  return { errors, changed: true, items, alignHidden, nextIndex };
}

// ---------------------------------------------------------------- 手动总结一段(开始总结前的确认内容)
// idxGiven=false 时批号用 pickAutoBatchIndex 取下一个空着的(留空不会覆盖已有的批次)
export function describeManualRun({ start, end, idx, idxGiven = false, lastId = -1, lastIdx = 0, latestId, keep = 5, volSize = 4, lastSealed = 0, slices = [], takenIds } = {}) {
  const errors = [];
  if (!Number.isInteger(start) || !Number.isInteger(end)) errors.push("先填好从第几楼到第几楼");
  else {
    if (start < 0) errors.push("起始楼不能小于 0");
    if (start > end) errors.push("起始楼不能比终点楼大");
    if (Number.isFinite(latestId) && end > latestId) errors.push(`第 ${end} 楼还不存在(最新是第 ${latestId} 楼)`);
  }
  if (idxGiven && (!Number.isInteger(idx) || idx < 1)) errors.push("批号要填 1 或更大的整数(留空 = 接着上一批)");
  if (errors.length) return { errors, items: [], idx: null };
  const finalIdx = idxGiven ? idx : pickAutoBatchIndex(lastIdx, takenIds);
  const items = [`会调用一次总结模型,把第 ${start}–${end} 楼写成第 ${finalIdx} 批`];
  const existing = batchSummary(slices, finalIdx);
  if (existing.exists) {
    items.push(
      `第 ${finalIdx} 批已经存在(${rangeText(existing)}共 ${existing.count} 段${existing.manualCount ? `,其中 ${existing.manualCount} 段是手工补的` : ""}):会被新内容整批覆盖,原来的文字和向量一起删掉`,
    );
  }
  const overlapIds = [];
  for (const s of slices) {
    const b = batchIdOf(s);
    if (b === null || b === finalIdx || isManualSlice(s)) continue;
    const rs = Number(s.range_start);
    const re = Number(s.range_end);
    if (Number.isFinite(rs) && Number.isFinite(re) && rs <= end && re >= start) overlapIds.push(b);
  }
  if (overlapIds.length) items.push(`第 ${start}–${end} 楼里有一部分已经总结过(${listBatches(overlapIds)}),再写一批会重复`);
  if (end > lastId) {
    items.push(`总结完进度推到第 ${end} 楼(现在${lastId < 0 ? "还没总结过" : `是第 ${lastId} 楼`})`);
    if (start > lastId + 1) items.push(`第 ${lastId + 1}–${start - 1} 楼会被跳过,以后不会再自动总结`);
  } else {
    items.push("进度不变(这段在已经总结过的范围里)");
  }
  if (end - keep >= 0) items.push(`总结完按「保留最近 ${keep} 楼」隐藏更早的楼`);
  const vs = Number(volSize) || 4;
  const vol = Math.ceil(finalIdx / vs);
  if (Number(lastSealed) >= vol) items.push(`第 ${finalIdx} 批在已封存的第 ${vol} 卷里:写完还会重写这一卷的卷摘要(再调一次总结模型)`);
  return { errors, items, idx: finalIdx };
}

// ---------------------------------------------------------------- 总结管理里删一段(经他批准:可选退进度)
// 退进度 = 把整批删掉(之后重新总结时整批重写)、进度退到这一批第一楼之前、解除这些楼的隐藏。
// 只在这一批是"最后一批"时能退:后面还有更靠后的批次时,下次自动总结开头的进度同步会把进度改回去。
// 返回 {batch, onlySlice, canRewind, reason, laterBatches, laterEnd, rewindTo:{id, idx}}
//   reason:manual(手工补的,没有楼层)| later(后面还有批次)| ahead(这一批在进度之后,不用退)| null
export function planSummaryDelete({ batchId, slices = [], lastId = -1 } = {}) {
  const batch = batchSummary(slices, batchId);
  const out = { batch, onlySlice: batch.count <= 1, canRewind: false, reason: null, laterBatches: [], laterEnd: null, rewindTo: null };
  if (batch.start === null || batch.end === null) {
    out.reason = "manual";
    return out;
  }
  const later = slices.filter((s) => batchIdOf(s) !== batchId && !isManualSlice(s) && Number(s.range_end) > batch.end);
  if (later.length) {
    out.reason = "later";
    out.laterBatches = [...new Set(later.map(batchIdOf).filter((x) => x !== null))].sort((a, b) => a - b);
    out.laterEnd = Math.max(...later.map((s) => Number(s.range_end)));
    return out;
  }
  const id = batch.start - 1;
  if (!(id < lastId)) {
    out.reason = "ahead";
    return out;
  }
  let idx = 0;
  for (const s of slices) {
    const b = batchIdOf(s);
    if (b === null || b === batchId || isManualSlice(s)) continue;
    if (Number(s.range_end) <= id && b > idx) idx = b;
  }
  out.canRewind = true;
  out.rewindTo = { id, idx };
  return out;
}

// ---------------------------------------------------------------- 按需注入的关键词(毛病 35)
// 输入框里的字:逗号(半角全角)、顿号或换行分隔;去空、去重,保持先后
export function parseSelectiveKeys(text) {
  if (Array.isArray(text)) text = text.join(",");
  const out = [];
  for (const k of String(text ?? "").split(/[,，、\r\n]+/)) {
    const t = k.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

// 注入条目的关键词:按需(selective)且填了关键词时用填的;否则用原来写死的
export function entryKeysFor(strategy, selectiveKeys, fallback) {
  const keys = strategy === "selective" ? parseSelectiveKeys(selectiveKeys) : [];
  return keys.length ? keys : [...fallback];
}

// ---------------------------------------------------------------- 导入总结提示词
// 只认 JSON 数组;每条整理成 {role, title?, content}(三种特殊条目原样留着);没有"要总结的剧情"那条时补在末尾。
// 返回 {items, addedContext, dropped, missingSpecial:[...]} 或 {error}
const SPECIAL_TYPES = ["char_info", "user_info", "prev_summaries"];
export function normalizeImportedPrompts(json) {
  if (!Array.isArray(json)) return { error: "文件里不是总结提示词列表(要是一个 JSON 数组)" };
  const items = [];
  let dropped = 0;
  for (const it of json) {
    if (!it || typeof it !== "object" || Array.isArray(it)) {
      dropped++;
      continue;
    }
    if (SPECIAL_TYPES.includes(it.type)) {
      items.push({ ...it });
      continue;
    }
    const role = ["system", "user", "assistant"].includes(it.role) ? it.role : "system";
    const content = typeof it.content === "string" ? it.content : it.content == null ? "" : String(it.content);
    const o = { role, content };
    if (typeof it.title === "string") o.title = it.title;
    items.push(o);
  }
  const hasContext = items.some((i) => !i.type && i.content.includes("{{context}}"));
  if (!hasContext) items.push({ role: "user", content: "{{context}}" });
  const missingSpecial = SPECIAL_TYPES.filter((t) => !items.some((i) => i.type === t));
  return { items, addedContext: !hasContext, dropped, missingSpecial };
}

// 提示词条目是不是"要总结的剧情"那一条(和真正拼提示词时同一个判法:正文里有 {{context}})
export function isContextItem(item) {
  return !!item && !SPECIAL_TYPES.includes(item.type) && String(item.content ?? "").includes("{{context}}");
}
