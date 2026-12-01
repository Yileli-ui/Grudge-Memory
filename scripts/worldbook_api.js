import { getOrInitNarrativeTime } from "./summary_logic.js";
import { getSmartCollectionId } from "./utils.js";
import { insertMemory, deleteMemory, deleteBatchMemory } from "./rag_logic.js";
import { triggerBm25BuildSingle } from "./bm25_logic.js";
import { batchIdOf, uniqueIdOf, isManualSlice, entryKeysFor } from "./summary_rules.js";

// 本聊天没绑世界书时,和聊天同名的那本(多半是以前绑过、后来掉了);没有返回 null
export function sameNameWorldbookOf(chatId) {
  if (!window.TavernHelper || !chatId) return null;
  const expectedName = String(chatId).replace(/\.(json|jsonl)$/i, "");
  try {
    const all = window.TavernHelper.getWorldbookNames?.() || [];
    return all.includes(expectedName) ? expectedName : null;
  } catch (e) {
    return null;
  }
}

const reboundNotified = new Set();

/**
 * 安全获取当前聊天的世界书名称
 * 聊天没绑世界书、但有一本和聊天同名的世界书时:
 *  · rebind=true(缺省,后台流程用):把它绑回本聊天,并提示一次(以前是不声不响地绑,毛病 77)
 *  · rebind=false(查看、预览这类只读的地方用):只返回它的名字拿来读,不改绑定
 */
export async function safeGetChatWorldbookName({ rebind = true, notify = true } = {}) {
  if (!window.TavernHelper) return null;

  const context = SillyTavern.getContext();
  const currentChatId = context.chatId;
  if (!currentChatId) return null;

  // 1. 尝试正常获取
  const wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (wbName) return wbName;

  // 2. 同名世界书
  const expectedName = sameNameWorldbookOf(currentChatId);
  if (!expectedName) return null;
  if (!rebind) return expectedName;

  console.log(`[记恶] 本聊天没绑世界书,把同名的「${expectedName}」绑回来...`);
  try {
    await window.TavernHelper.rebindChatWorldbook("current", expectedName);
    if (notify && !reboundNotified.has(currentChatId)) {
      reboundNotified.add(currentChatId);
      if (window.toastr) window.toastr.info(`本聊天没绑世界书,已把同名的「${expectedName}」绑回来(记恶的总结存在这本里)`, "记恶");
    }
    return expectedName;
  } catch (e) {
    console.error("[记恶] 绑回同名世界书失败:", e);
    return null;
  }
}

// 总结管理里的「现在绑回」按钮:把同名世界书绑到本聊天。成功返回书名
export async function rebindSameNameWorldbook() {
  const ctx = SillyTavern.getContext();
  const name = sameNameWorldbookOf(ctx.chatId);
  if (!name) return null;
  await window.TavernHelper.rebindChatWorldbook("current", name);
  return name;
}

// 读本聊天世界书里的全部总结段(只读,不改绑定)。
// 返回 {wbName, bound, slices}:slices 每项是 history 里的一项再加 entryUid / entryName / entrySource;
// chatId 给了就只留 source_file 等于它的段(entrySource 是条目级的旧字段,段上没有时用它)
export async function readSummarySlices({ chatId = null } = {}) {
  const out = { wbName: null, bound: false, slices: [] };
  if (!window.TavernHelper) return out;
  const ctx = SillyTavern.getContext();
  if (!ctx.chatId) return out;
  const bound = await window.TavernHelper.getChatWorldbookName("current");
  const wbName = bound || sameNameWorldbookOf(ctx.chatId);
  if (!wbName) return out;
  out.wbName = wbName;
  out.bound = !!bound;
  const entries = (await window.TavernHelper.getWorldbook(wbName)) || [];
  for (const e of entries) {
    if (!e?.extra || e.extra.createdBy !== "grudge_summary" || !Array.isArray(e.extra.history)) continue;
    for (const h of e.extra.history) {
      const src = h?.source_file ?? e.extra.source_file;
      if (chatId && src !== chatId) continue;
      out.slices.push({ ...h, entryUid: e.uid, entryName: e.name, entrySource: e.extra.source_file });
    }
  }
  return out;
}

// 世界书里已经用掉的批号(不分聊天:同一本书里同号的批次会被当成一批覆盖)
export async function getTakenBatchIds() {
  const taken = new Set();
  try {
    const { slices } = await readSummarySlices();
    for (const s of slices) {
      const b = batchIdOf(s);
      if (b !== null) taken.add(b);
    }
  } catch (e) {
    console.warn("[记恶] 读已用批号失败(按没有算):", e);
  }
  return taken;
}

// 第 N 批在不在世界书里:新数据按 batch_id、旧数据按 index 认(毛病 6:以前拿 "6" 去比 unique_id "6_1",
// 新数据永远比不上,手动总结 / 重新生成会不提示直接覆盖整批)。
// 返回 {exists, count, start, end, manualCount, entryName} 或 null
export async function findBatchInfo(batchId) {
  const b = Number(batchId);
  if (!Number.isFinite(b)) return null;
  const { slices } = await readSummarySlices();
  const own = slices.filter((s) => batchIdOf(s) === b);
  if (!own.length) return null;
  const real = own.filter((s) => !isManualSlice(s));
  const starts = real.map((s) => Number(s.range_start)).filter(Number.isFinite);
  const ends = real.map((s) => Number(s.range_end)).filter(Number.isFinite);
  return {
    exists: true,
    count: own.length,
    manualCount: own.length - real.length,
    start: starts.length ? Math.min(...starts) : null,
    end: ends.length ? Math.max(...ends) : null,
    entryName: own[0].entryName,
  };
}

// 🔴 总开关配套(2026-07;2026-11-28 改):一键停用/恢复当前聊天世界书里全部本插件条目。
// 停用时记下每个条目停用前是不是开着(按世界书记在全局设置 master_snapshots[书名] 里:分支聊天常和父聊天
// 共用一本书,按聊天记会在另一个聊天里对不上);重复扫掠只补记新条目,绝不用"已停用"覆盖真实记录。
// 恢复时只把"停用前开着、现在还关着"的条目打开:关闭期间你手动开过或关过的条目不动。
// 关闭期间切到别的聊天停用的条目,下次总开关开着时打开那个聊天会自动恢复(restoreMasterSnapshotIfAny)。
// 旧版把记录放在聊天元数据 grudge_master_snapshot 里,恢复时一并认。
function masterSnapshotStore(ctx, create) {
  const root = ctx.extensionSettings?.grudge_memory_system;
  if (!root) return null;
  if (!root.master_snapshots || typeof root.master_snapshots !== "object") {
    if (!create) return null;
    root.master_snapshots = {};
  }
  return root.master_snapshots;
}

const isGrudgeEntry = (e) =>
  (e.extra?.createdBy && String(e.extra.createdBy).startsWith("grudge")) ||
  /^\[?grudge_/i.test(String(e.name || ""));

export async function sweepGrudgeEntriesForMaster(disable) {
  if (!window.TavernHelper) return 0;
  const ctx = SillyTavern.getContext();
  const chatId = ctx.chatId;
  if (!chatId) return 0;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return 0;
  const legacy = ctx.chatMetadata?.grudge_master_snapshot;
  const legacySnap = legacy && typeof legacy === "object" ? legacy : null;
  let count = 0;
  if (disable) {
    const store = masterSnapshotStore(ctx, true);
    if (!store) return 0;
    const snapshot = { ...(legacySnap || {}), ...(store[wbName] || {}) };
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      entries.forEach((e) => {
        if (!isGrudgeEntry(e)) return;
        if (!Object.prototype.hasOwnProperty.call(snapshot, e.name)) {
          snapshot[e.name] = !!e.enabled;
        }
        if (e.enabled) {
          e.enabled = false;
          count++;
        }
      });
      return entries;
    });
    store[wbName] = snapshot;
    if (typeof ctx.saveSettingsDebounced === "function") ctx.saveSettingsDebounced();
  } else {
    const store = masterSnapshotStore(ctx, false);
    const own = store?.[wbName];
    if (!own && !legacySnap) return 0; // 这本书没被总开关停用过:不动世界书
    const snapshot = { ...(legacySnap || {}), ...(own || {}) };
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      entries.forEach((e) => {
        if (!isGrudgeEntry(e)) return;
        if (snapshot[e.name] === true && !e.enabled) {
          e.enabled = true;
          count++;
        }
      });
      return entries;
    });
    if (store && own) {
      delete store[wbName];
      if (typeof ctx.saveSettingsDebounced === "function") ctx.saveSettingsDebounced();
    }
    if (legacySnap && ctx.chatMetadata) {
      delete ctx.chatMetadata.grudge_master_snapshot;
      if (typeof ctx.saveMetadata === "function") await ctx.saveMetadata();
    }
  }
  return count;
}

// 切进聊天、总开关开着时调用:这本书若在总开关关着时被停用过,按记录恢复;没有记录就什么都不做
export async function restoreMasterSnapshotIfAny() {
  try {
    return await sweepGrudgeEntriesForMaster(false);
  } catch (e) {
    console.warn("[记恶 总开关] 恢复条目失败:", e);
    return 0;
  }
}

/**
 * 批量保存总结切片 (已修复：支持后台写入指定聊天)
 * @param {Array} summaryList
 * @param {number} batchId
 * @param {number} startId
 * @param {number} endId
 * @param {object} settings
 * @param {string} fixedChatId [新增参数] 强制指定要写入的聊天ID，防止切窗口导致写入错误
 */
export async function saveSummaryBatchToWorldbook(
  summaryList,
  batchId,
  startId,
  endId,
  settings,
  fixedChatId = null,
  fixedWorldbookName = null, // ✨ 新增：从调用端传入准确的世界书名
) {
  if (!window.TavernHelper) throw new Error("TavernHelper missing");

  const context = SillyTavern.getContext();
  const targetChatId = fixedChatId || context.chatId;

  if (!targetChatId) throw new Error("未检测到有效 Chat ID");

  // 1. 确定世界书名称
  let wbName = fixedWorldbookName;

  // 如果没有传固定名，且是当前聊天，向 ST 查询绑定关系
  if (
    !wbName &&
    targetChatId === context.chatId &&
    window.TavernHelper.getChatWorldbookName
  ) {
    wbName = window.TavernHelper.getChatWorldbookName("current");
  }

  // 降级：如果实在不知道名字，假定为文件名
  if (!wbName) {
    wbName = targetChatId.replace(/\.(json|jsonl)$/i, "");
  }

  // 2. 确保世界书存在且绑定 (仅限当前聊天)
  try {
    if (targetChatId === context.chatId) {
      // ✨ 优化：使用 getOrCreate 确保如果不存在会自动创建并绑定到当前聊天
      // 如果 wbName 已经存在，它只会返回名字；如果不存在，它创建并绑定
      wbName = await window.TavernHelper.getOrCreateChatWorldbook(
        "current",
        wbName,
      );
    } else {
      // 后台写入：只能确保存在，无法修正绑定关系
      const existing = await window.TavernHelper.getWorldbook(wbName);
      if (!existing) {
        console.log(`[记恶] 目标世界书 ${wbName} 不存在，正在创建...`);
        await window.TavernHelper.createWorldbook(wbName);
      }
    }
  } catch (e) {
    console.error("世界书初始化失败", e);
    // 可以选择 throw 或继续尝试
  }

  // 根据 batchId 决定放在哪个 Chapter (Group Size)
  const groupSize = settings.group_size || 10;
  const chapterNum = Math.ceil(batchId / groupSize);
  const entryName = `chapter_${chapterNum}`;

  // 2. 准备基础元数据
  const narrativeTime = await getOrInitNarrativeTime();

  // 3. 获取现有条目 (如果不存在则准备创建)
  const existingEntries = await window.TavernHelper.getWorldbook(wbName);
  let targetEntry = existingEntries.find(
    (e) =>
      e.name === entryName && e.extra && e.extra.createdBy === "grudge_summary",
  );

  // ============================================================
  // ⚡ 核心逻辑：清理旧数据 (Clean Slate)
  // 修复：智能判断是否需要调用后端删除，防止全新 Batch 生成时卡死
  // ============================================================
  if (targetEntry) {
    let hasOldBatchData = false;
    if (Array.isArray(targetEntry.extra.history)) {
      hasOldBatchData = targetEntry.extra.history.some(
        (h) => h.batch_id === batchId,
      );
    }

    // B. 只有当确实存在旧数据，且有关联向量库时，才请求后端删除
    // 这样全新的总结（如 Batch 4）就会跳过此步骤，不再发生网络请求撞车
    if (hasOldBatchData) {
      const smartCollectionId = getSmartCollectionId();

      if (smartCollectionId) {
        console.log(
          `[记恶] 检测到 Batch ${batchId} 的旧数据，正在请求后端清理向量...`,
        );
        // 改为使用 smartCollectionId
        await deleteBatchMemory(smartCollectionId, batchId);
      } else {
        console.warn(
          `[记恶] 警告：无法获取合法的 Collection ID，后端旧批次可能残留。`,
        );
      }
    } else {
      console.log(`[记恶] Batch ${batchId} 为全新内容，跳过向量清理步骤。`);
    }

    // C. 清理 Worldbook 文本内容 (本地操作，保持不变)
    // 这里的逻辑很安全：如果是新 Batch，oldSlices 为空，循环不会执行，不会误删内容
    if (Array.isArray(targetEntry.extra.history)) {
      const oldSlices = targetEntry.extra.history.filter(
        (h) => h.batch_id === batchId,
      );

      if (oldSlices.length > 0) {
        let cleanContent = targetEntry.content;
        for (const slice of oldSlices) {
          // 确保有 unique_id (兼容旧数据用 index)
          const uid =
            slice.unique_id !== undefined ? slice.unique_id : slice.index;
          const regex = new RegExp(`<${uid}>[\\s\\S]*?<\\/${uid}>`, "g");
          cleanContent = cleanContent.replace(regex, "");
        }
        targetEntry.content = cleanContent.trim();

        // D. 清理 History 数组
        targetEntry.extra.history = targetEntry.extra.history.filter(
          (h) => h.batch_id !== batchId,
        );
      }
    }
  }

  // ============================================================
  // 🔨 构建新数据 (Build New Batch)
  // ============================================================
  let newContentBlock = "";
  let newHistoryItems = [];
  const timestamp = Date.now();

  // 🆕 建批次锚点指纹(range 首尾楼内容,用于删楼重映射;仅当目标=当前聊天可建)
  let anchorStart = null;
  let anchorEnd = null;
  try {
    const ctx = SillyTavern.getContext();
    if (!ctx.chatId || targetChatId === ctx.chatId) {
      const sM = window.TavernHelper.getChatMessages(`${startId}-${startId}`, {
        include_swipes: false,
      });
      const eM = window.TavernHelper.getChatMessages(`${endId}-${endId}`, {
        include_swipes: false,
      });
      anchorStart = floorFingerprint(sM && sM[0]);
      anchorEnd = floorFingerprint(eM && eM[0]);
    }
  } catch {}

  summaryList.forEach((item, idx) => {
    // Slice ID 从 1 开始
    const sliceId = idx + 1;

    // 生成唯一 ID (字符串格式: "Batch_Slice")
    // 例如: 5_1, 5_2
    const uniqueId = `${batchId}_${sliceId}`;

    // 1. 拼接文本块
    // <5_1>内容...</5_1>
    newContentBlock += `<${uniqueId}>${item.content}</${uniqueId}>\n\n`;

    // 2. 构建元数据对象
    newHistoryItems.push({
      unique_id: uniqueId,
      batch_id: batchId,
      slice_id: sliceId,
      range_start: startId,
      range_end: endId,
      anchor_start: anchorStart, // 🆕 删楼重映射锚点(range 首楼指纹)
      anchor_end: anchorEnd, //     range 尾楼指纹
      narrative_time: narrativeTime,
      last_modified: timestamp,
      tags: item.tags || [],
      source_file: targetChatId,
      vectorized: false,
      is_bm25_synced: false,
    });
  });

  // ============================================================
  // 💾 写入 Worldbook (Commit)
  // ============================================================

  if (targetEntry) {
    // === 更新模式 ===
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      const e = entries.find((x) => x.uid === targetEntry.uid);
      if (!e) return entries;

      // 应用之前清理过的文本 + 新追加的文本
      // 注意：targetEntry.content 在上面已经是清理过的了，但 updateWorldbookWith 重新获取了 e
      // 所以我们需要重新执行一次“清理+追加”的逻辑，或者直接利用 targetEntry 的状态

      // 为了安全起见，我们重新对 e 执行一次 replace (虽然有点低效，但最稳妥)
      // 因为上面的 targetEntry 只是副本，不是引用

      // 1. 再次清理旧文本 (正则匹配 <Batch_Any> 比较复杂，不如直接追加)
      // 实际上，我们只要确保 e.content 里没有旧的ID即可。
      // 由于新 ID (uniqueId) 肯定和旧的不同(如果Slice数量变了)，或者相同。
      // 既然我们要覆盖，最好的办法是：先把所有 batchId 相关的标签都洗掉
      // 这里的正则：匹配 <5_数字>...</5_数字>
      const batchRegex = new RegExp(
        `<${batchId}_\\d+>[\\s\\S]*?<\\/${batchId}_\\d+>`,
        "g",
      );
      e.content = e.content.replace(batchRegex, "").trim();

      // 2. 追加新内容
      e.content = e.content + "\n\n" + newContentBlock.trim();

      // 3. 更新 History
      if (!e.extra.history) e.extra.history = [];
      // 过滤掉旧 Batch
      e.extra.history = e.extra.history.filter((h) => h.batch_id !== batchId);
      // 推入新 Batch
      e.extra.history.push(...newHistoryItems);

      // 4. 排序 (Narrative Time -> BatchID -> SliceID)
      e.extra.history.sort((a, b) => {
        if (a.narrative_time !== b.narrative_time)
          return a.narrative_time - b.narrative_time;
        if (a.batch_id !== b.batch_id) return a.batch_id - b.batch_id;
        return a.slice_id - b.slice_id;
      });

      // 更新根属性
      e.extra.source_file = targetChatId;
      e.extra.narrative_time = narrativeTime;

      return entries;
    });
  } else {
    // === 新建模式 ===
    console.log(`[记恶] 新建分卷条目: ${entryName}`);

    // 动态计算 Order (Chapter 1 -> 101, Chapter 2 -> 102)
    const calculatedOrder = 100 + chapterNum;

    const newEntry = {
      keys: ["summary", "前情提要", entryName],
      content: newContentBlock.trim(),
      name: entryName,

      // 🔥 核心修改 1: 默认设为 false (因为假设 RAG 是开启的)
      // 如果 RAG 没开，下面的联动逻辑会在生成后把它修正回来，或者用户手动修正
      enabled: false,

      // 🔥 核心修改 2: 显式指定 constant
      strategy: { type: "constant" },

      // 🔥 核心修改 3: 沉底 + 动态排序
      position: {
        type: "at_depth",
        role: "system",
        depth: 9999,
        order: calculatedOrder,
      },

      extra: {
        createdBy: "grudge_summary",
        source_file: targetChatId,
        narrative_time: narrativeTime,
        history: newHistoryItems,
      },
    };
    await window.TavernHelper.createWorldbookEntries(wbName, [newEntry]);
  }

  // ============================================================
  // ⚡ 触发向量 & BM25 更新 (Trigger Vector & BM25)
  // ============================================================
  const settingsOld = context.extensionSettings?.grudge_rag || {};
  const settingsNew =
    context.extensionSettings?.["grudge_memory_system"]?.rag || {};
  // 合并配置，以新版为准
  const ragGlobalSettings = { ...settingsOld, ...settingsNew };

  // 默认值为 true
  const isRagEnabled = ragGlobalSettings.rag_enabled !== false;
  const isAutoVectorize = ragGlobalSettings.auto_vectorize !== false;

  // ✨ 获取 BM25 全局配置，判断是否需要同步构建 BM25
  const bm25GlobalSettings =
    context.extensionSettings?.grudge_memory_system?.bm25 || {};
  const isBm25Auto =
    bm25GlobalSettings.bm25_enabled !== false &&
    bm25GlobalSettings.auto_build !== false;

  // 向量和 BM25 是两条独立的同步链路。关闭向量化时只跳过向量，
  // 不能提前 return，否则会连带跳过已开启的 BM25 自动构建。
  const shouldAutoVectorize = isRagEnabled && isAutoVectorize;
  if (!shouldAutoVectorize) {
    console.log(
      `[记恶] 自动向量化已跳过 (总开关: ${isRagEnabled}, 自动: ${isAutoVectorize})`,
    );
    if (window.toastr) toastr.info("总结已保存(向量检索或自动向量化关着,没存进向量库)", "记恶");
  }

  // ✨ 为了给 BM25 提供准确的 entryUid，我们在数据落盘后重新查询一次当前分卷
  const entriesAfter = await window.TavernHelper.getWorldbook(wbName);
  const savedEntry = entriesAfter.find(
    (e) =>
      e.name === entryName && e.extra && e.extra.createdBy === "grudge_summary",
  );
  const entryUid = savedEntry ? savedEntry.uid : null;

  // 对新生成的每个切片，分别处理向量化和 BM25 索引。
  // 两条链路相互独立(上游 3.3.6:关向量不再连带跳过 BM25),
  // 且等待 BM25 完成后再返回，避免 UI 提前显示“待重构”。
  const successIds = [];
  for (const item of newHistoryItems) {
    // audit 修(#10 幽灵切片)与上游解耦的融合:
    // - 向量链路开启时,该切片必须向量写入成功才建 BM25 —— 向量失败时后端
    //   查无向量条目,BM25 文档会落成 slice_ 前缀兜底 id,按 GUID 的删除同步
    //   永远删不到它,删楼回滚后变成可注入的幽灵记忆;失败切片等重试向量化
    //   成功时自然补建。
    // - 向量链路整体关闭(BM25-only 模式)时独立放行 —— 此时全部文档都是
    //   兜底 id,删除由后端 deleteByBatchId 按批清扫兜底,不构成幽灵。
    let vectorOk = !shouldAutoVectorize;
    if (shouldAutoVectorize) {
      try {
        const result = await insertMemory(
          summaryList[item.slice_id - 1].content,
          item.tags,
          item.narrative_time,
          targetChatId,
          null,
          item.unique_id,
          batchId,
        );

        if (result && result.success === true) {
          console.log(`[记恶] 向量已存入: ${item.unique_id}`);
          successIds.push(item.unique_id);
          vectorOk = true;
        } else {
          console.warn(
            `[记恶] 向量存入失败: ${item.unique_id}`,
            result?.error,
          );
        }
      } catch (err) {
        console.error(`[记恶] 向量存入过程崩溃:`, err);
      }
    }

    if (isBm25Auto && entryUid && vectorOk) {
      try {
        await triggerBm25BuildSingle(
          item.unique_id,
          entryUid,
          batchId,
          item.tags,
        );
      } catch (err) {
        console.error(`[记恶] BM25 切片 ${item.unique_id} 构建过程崩溃:`, err);
      }
    }
  }

  // 更新世界书里的“绿标”同步状态
  if (successIds.length > 0) {
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      entries.forEach((entry) => {
        if (entry.extra && Array.isArray(entry.extra.history)) {
          entry.extra.history.forEach((h) => {
            if (successIds.includes(h.unique_id || h.index)) {
              h.vectorized = true;
            }
          });
        }
      });
      return entries;
    });
    console.log(`[记恶] 已更新 ${successIds.length} 条记录的同步状态为 True`);
  }
}

// 把这本世界书里全部总结改记到 chatId 名下(总结管理发现总结都属于别的聊天、你选了「迁到本聊天」时用)。
// 记忆库同步标记清零:这些总结要到记忆检索页重新建库后才能被检索到。返回改了几段
export async function migrateSummaryOwnership(wbName, chatId) {
  if (!window.TavernHelper || !wbName || !chatId) return 0;
  let n = 0;
  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    for (const entry of entries) {
      if (!entry?.extra || entry.extra.createdBy !== "grudge_summary") continue;
      entry.extra.source_file = chatId;
      if (Array.isArray(entry.extra.history)) {
        for (const h of entry.extra.history) {
          h.source_file = chatId;
          h.vectorized = false;
          h.is_bm25_synced = false;
          n++;
        }
      }
    }
    return entries;
  });
  return n;
}

// 整批删掉本聊天的第 N 批(总结管理里删一段并勾了「退进度」时用):世界书里各条目中这一批的文字和记录,
// 再请后端删这一批的向量和关键词索引(旧数据没有 batch_id 的段按编号单删)。返回删掉的段数
export async function deleteSummaryBatch(wbName, batchId, chatId) {
  const b = Number(batchId);
  if (!window.TavernHelper || !wbName || !Number.isFinite(b)) return 0;
  const removed = [];
  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    for (const e of entries) {
      if (!e?.extra || e.extra.createdBy !== "grudge_summary" || !Array.isArray(e.extra.history)) continue;
      const keep = [];
      for (const h of e.extra.history) {
        const src = h?.source_file ?? e.extra.source_file;
        if (batchIdOf(h) === b && (!chatId || src === chatId)) {
          removed.push({ uid: uniqueIdOf(h), legacy: h.batch_id === undefined });
          const tag = uniqueIdOf(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          e.content = String(e.content || "").replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, "g"), "").trim();
        } else {
          keep.push(h);
        }
      }
      if (keep.length !== e.extra.history.length) {
        e.extra.history = keep;
        if (!keep.length && !String(e.content || "").trim()) e.enabled = false; // 整章删空就停用这个条目
      }
    }
    return entries;
  });
  if (removed.length) {
    try {
      const collectionId = getSmartCollectionId();
      if (collectionId) {
        await deleteBatchMemory(collectionId, b);
        for (const r of removed) if (r.legacy) await deleteMemory(collectionId, r.uid);
      }
    } catch (e) {
      console.warn("[记恶] 删除整批的向量时出错(世界书里已经删了):", e);
    }
  }
  return removed.length;
}

/**
 * 删除单条总结:世界书里这一段的文字和记录,以及后端里它的向量和关键词索引
 * (后端 /delete 不带 keepBm25 时两样一起删;向量检索关着时 rag_logic 会拦下删除请求,记忆库那边不动)
 */
export async function deleteSummaryItem(wbName, entryUid, targetIndex) {
  try {
    const currentEntries = await window.TavernHelper.getWorldbook(wbName);
    const targetEntry = currentEntries.find((x) => x.uid === entryUid);

    // === 🚀 修复核心：直接使用 getSmartCollectionId 获取精准的库名称 ===
    const collectionId = getSmartCollectionId();

    if (collectionId) {
      console.log(
        `[记恶] 正在请求后端删除向量: ID=${collectionId}, Index=${targetIndex}`,
      );

      // 调用 rag_logic.js 中的接口
      await deleteMemory(collectionId, targetIndex);

      console.log(`[记恶] 后端向量 #${targetIndex} 删除请求已发送`);
    } else {
      console.warn("[记恶] 找不到对应的 Collection ID，跳过后端的向量删除");
    }
  } catch (e) {
    console.error("尝试删除向量时出错 (不影响前端删除):", e);
  }

  // === 👇 下面删除世界书文本内容的逻辑保持完全不变 👇 ===
  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    const e = entries.find((x) => x.uid === entryUid);
    if (!e) return entries;

    // 1. 删除文本内容: <index>...</index>
    const regex = new RegExp(
      `<${targetIndex}>[\\s\\S]*?<\\/${targetIndex}>`,
      "g",
    );
    e.content = e.content.replace(regex, "").trim();

    // 2. 删除 Extra 元数据
    if (Array.isArray(e.extra.history)) {
      e.extra.history = e.extra.history.filter((h) => {
        const currentId = h.unique_id !== undefined ? h.unique_id : h.index;
        return String(currentId) !== String(targetIndex);
      });

      if (e.extra.history.length > 0) {
        const lastItem = e.extra.history[e.extra.history.length - 1];
        Object.assign(e.extra, lastItem);
      } else {
        delete e.extra.index;
        delete e.extra.range_start;
        delete e.extra.range_end;
      }
    }

    return entries;
  });
}

/**
 * 更新单条总结的内容和Tags
 */
export async function updateSummaryContent(
  wbName,
  entryUid,
  targetIndex,
  newContent,
  newTags,
) {
  let batchId = null; // ✨ 提取出来供 BM25 使用

  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    const e = entries.find((x) => x.uid === entryUid);
    if (!e) return entries;

    // 1. 更新文本内容
    const newBlock = `<${targetIndex}>${newContent}</${targetIndex}>`;
    const regex = new RegExp(`<${targetIndex}>[\\s\\S]*?<\\/${targetIndex}>`);

    if (regex.test(e.content)) {
      e.content = e.content.replace(regex, newBlock);
    } else {
      e.content = e.content + "\n\n" + newBlock;
    }

    // 2. 更新 Extra 中的 Tags 和 状态
    if (e.extra && Array.isArray(e.extra.history)) {
      const historyItem = e.extra.history.find(
        (h) => String(h.unique_id || h.index) === String(targetIndex),
      );
      if (historyItem) {
        historyItem.tags = newTags || [];
        historyItem.last_modified = Date.now();
        historyItem.vectorized = false;
        historyItem.is_bm25_synced = false;

        batchId = historyItem.batch_id; // ✨ 记录拿到 batchId
      }
    }

    return entries;
  });

  // 1. 触发原有的向量更新 (维持你原有的调度器)
  scheduleVectorUpdate(targetIndex);

  // 2. ✨ 直接触发 BM25 更新 (无需防抖，因为是点击保存按钮触发的)
  const context = SillyTavern.getContext();
  const bm25Settings =
    context.extensionSettings?.grudge_memory_system?.bm25 || {};

  if (
    bm25Settings.bm25_enabled !== false && // 和别处一致:没写过当作开(2026-11-28)
    bm25Settings.auto_build !== false && // 二次审查修:与 bm25_logic 对齐,缺省即开
    batchId !== null
  ) {
    // 抛到后台去执行单条重构，不用 await 卡住前端 UI
    triggerBm25BuildSingle(targetIndex, entryUid, batchId, newTags).catch(
      (e) => {
        console.error(`[记恶 BM25] 手动修正后自动构建失败:`, e);
      },
    );
  }
}

/**
 * 新增单条总结记录 (写入指定 Batch 卷并触发向量化)
 */
export async function addSingleSummaryItem(
  uniqueId,
  batchId,
  sliceId,
  content,
  tags,
  groupSize = 10,
) {
  if (!window.TavernHelper) return;

  const context = SillyTavern.getContext();
  const targetChatId = context.chatId;
  let wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (!wbName)
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      targetChatId.replace(/\.(json|jsonl)$/i, ""),
    );

  // 1. 计算要写入哪个 Chapter
  const chapterNum = Math.ceil(batchId / groupSize);
  const entryName = `chapter_${chapterNum}`;
  // audit 修(#14 时间混轴,上游 3.3.6 同结论):手动补片必须与自动切片同轴
  // (叙事时间),否则 Date.now() 恒大于文件创建时间,补片永久霸占
  // immediateHistory 第一席、被当作"最新剧情"注入,还扭曲后端时间线排序。
  const narrativeTime = await getOrInitNarrativeTime();

  const existingEntries = await window.TavernHelper.getWorldbook(wbName);
  let targetEntry = existingEntries.find(
    (e) =>
      e.name === entryName && e.extra && e.extra.createdBy === "grudge_summary",
  );

  const newBlock = `<${uniqueId}>${content}</${uniqueId}>`;
  const newHistoryItem = {
    unique_id: uniqueId,
    batch_id: batchId,
    slice_id: sliceId,
    manual: true, // 手工补的:没有对应楼层,不能「重新生成」,不算进度
    range_start: 0, // 手动新增的没有严格楼层概念
    range_end: 0,
    narrative_time: narrativeTime,
    last_modified: Date.now(),
    tags: tags || [],
    source_file: targetChatId,
    vectorized: false,
    is_bm25_synced: false,
  };

  if (targetEntry) {
    // 追加到现有分卷
    await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
      const e = entries.find((x) => x.uid === targetEntry.uid);
      if (!e) return entries;

      e.content = e.content + "\n\n" + newBlock;
      if (!e.extra.history) e.extra.history = [];
      e.extra.history.push(newHistoryItem);

      // 重新排序
      e.extra.history.sort((a, b) => {
        if (a.narrative_time !== b.narrative_time)
          return a.narrative_time - b.narrative_time;
        if (a.batch_id !== b.batch_id) return a.batch_id - b.batch_id;
        return a.slice_id - b.slice_id;
      });
      return entries;
    });
  } else {
    // 如果分卷不存在则创建新卷
    const calculatedOrder = 100 + chapterNum;
    const newEntry = {
      keys: ["summary", "前情提要", entryName],
      content: newBlock,
      name: entryName,
      enabled: false, // 假设 RAG 是主导，保持和批量生成行为一致
      strategy: { type: "constant" },
      position: {
        type: "at_depth",
        role: "system",
        depth: 9999,
        order: calculatedOrder,
      },
      extra: {
        createdBy: "grudge_summary",
        source_file: targetChatId,
        narrative_time: narrativeTime,
        history: [newHistoryItem],
      },
    };
    await window.TavernHelper.createWorldbookEntries(wbName, [newEntry]);
  }

  // 2. 写入世界书完成后，复用现有的向量化触发器
  // triggerVectorUpdate 内部会读取开关，如果开启会自动同步并变绿
  triggerVectorUpdate(uniqueId);
}

// worldbook_api.js

const RAG_KNOWLEDGE_ENTRY_NAME = "[GRUDGE_Knowledge_Container]";
const RAG_CHAT_ENTRY_NAME = "[GRUDGE_Chat_History_Container]";
// 注入条目原来写死的关键词(「按需」没填关键词时照旧用它们)
const KB_DEFAULT_KEYS = Object.freeze(["rag_knowledge"]);
const RAG_DEFAULT_KEYS = Object.freeze(["RAG_CONTAINER"]);

function setEntryKeys(entry, keys) {
  if (!entry.strategy) entry.strategy = {};
  entry.strategy.keys = [...keys];
  entry.keys = [...keys];
}

// 记忆检索注入条目的关键词:按需且填了 selective_keys 时用填的(rag.injection_settings.selective_keys)
function ragEntryKeys(strategy, selectiveKeys) {
  return entryKeysFor(strategy, selectiveKeys, RAG_DEFAULT_KEYS);
}

/**
 * 更新或创建知识库世界书条目
 * @param {string} content - 要写入的知识库内容
 */
export async function updateKnowledgeEntry(content) {
  const context = SillyTavern.getContext();
  const chatId = context.chatId;

  if (!chatId) return;

  let wbName = window.TavernHelper.getChatWorldbookName("current");

  if (!wbName) {
    if (!content) return;
    const newWbName = chatId.replace(/\.(json|jsonl)$/i, "");
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      newWbName,
    );
    console.log(`[记恶 KB] 自动创建/关联世界书: ${wbName}`);
  }

  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 🔴 [修改 1] 将 e.comment 改为 e.name
  const exists = entries.some((e) => e.name === RAG_KNOWLEDGE_ENTRY_NAME);

  const kbGlobalSettings =
    context.extensionSettings?.["grudge_memory_system"]?.kb_settings || {};
  const kbSettings = kbGlobalSettings.knowledge_injection || {};

  if (exists) {
    // A. 更新现有条目(注入设置每次都套一遍:「按需」关键词改了要马上生效,不等内容变)
    await window.TavernHelper.updateWorldbookWith(wbName, (currentEntries) => {
      // 🔴 [修改 2] 将 e.comment 改为 e.name
      const target = currentEntries.find(
        (e) => e.name === RAG_KNOWLEDGE_ENTRY_NAME,
      );
      if (target) {
        if (target.content !== content) {
          target.content = content || "";
          target.enabled = !!content;
        }
        applyEntrySettings(target, kbSettings);
        // 补个保险：确保 comment 也被更新（以防万一）
        target.comment = RAG_KNOWLEDGE_ENTRY_NAME;
      }
      return currentEntries;
    });
  } else {
    // B. 创建新条目
    if (!content) return;

    const newEntryStub = {
      name: RAG_KNOWLEDGE_ENTRY_NAME, // 主键
      comment: RAG_KNOWLEDGE_ENTRY_NAME, // 备注
      content: content,
      enabled: true,
      keys: [...KB_DEFAULT_KEYS],
      strategy: { keys: [...KB_DEFAULT_KEYS] },
      position: {},
    };

    applyEntrySettings(newEntryStub, kbSettings);

    await window.TavernHelper.createWorldbookEntries(wbName, [newEntryStub]);
    console.log(`[记恶 KB] 新条目已创建`);
  }
}

/**
 * 清理知识库条目 (置空并禁用)
 */
export async function clearKnowledgeEntry() {
  // 1. 获取当前世界书名称
  const wbName = window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) return;

  // 2. 预检查
  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 🔴 [修改 3] 将 e.comment 改为 e.name
  const target = entries.find((e) => e.name === RAG_KNOWLEDGE_ENTRY_NAME);

  // 如果条目不存在，或者已经是 (内容为空 且 禁用) 的状态，直接返回
  if (!target) return;
  if (
    (!target.content || target.content.trim() === "") &&
    target.enabled === false
  ) {
    return;
  }

  // 3. 执行清理
  await window.TavernHelper.updateWorldbookWith(
    wbName,
    (currentEntries) => {
      // 🔴 [修改 4] 将 e.comment 改为 e.name
      const entry = currentEntries.find(
        (e) => e.name === RAG_KNOWLEDGE_ENTRY_NAME,
      );
      if (entry) {
        entry.content = "";
        entry.enabled = true;
        entry.keys = ["rag_knowledge"];
      }
      return currentEntries;
    },
    { render: "immediate" },
  );

  console.log(`[记恶 KB] 条目已清理 (Immediate Render)`);
}

/**
 * 辅助：将 记恶 的配置映射到 SillyTavern 的 WorldbookEntry 结构
 * @param {Object} entry - SillyTavern 的条目对象 (Partial)
 * @param {Object} settings - 记恶 的注入配置
 */
function applyEntrySettings(entry, settings) {
  if (!settings) return;

  // 1. 映射激活策略 (Strategy)
  // 确保 strategy 对象存在
  if (!entry.strategy) entry.strategy = {};

  if (settings.strategy === "constant") {
    entry.strategy.type = "constant";
  } else if (settings.strategy === "selective") {
    entry.strategy.type = "selective";
    // 按需(绿灯)要有关键词才会触发:填了「出现这些词时才注入」就用填的,没填用原来写死的(毛病 35)。
    // 酒馆助手的条目把关键词放在 strategy.keys;外层 keys 照旧写一份(旧代码读它)
    setEntryKeys(entry, entryKeysFor("selective", settings.selective_keys, KB_DEFAULT_KEYS));
  }

  // 2. 映射插入位置 (Position)
  // 确保 position 对象存在
  if (!entry.position) entry.position = {};

  // 映射位置类型字符串
  const posMap = {
    before_character_definition: "before_character_definition",
    after_character_definition: "after_character_definition",
    at_depth: "at_depth",
  };

  // 默认为 after_character_definition
  entry.position.type =
    posMap[settings.position] || "after_character_definition";

  // 映射顺序/深度
  // 🩹 修(2026-08,prompt caching 审计):原用 `||`,把合法的 0 当成假值吞掉 ——
  // depth=0(@D0,唯一落在 Chat History 之后、可随每轮变化而不破坏缓存前缀的位置)
  // 会被静默改成 4(落回历史内部倒数第 4 条 = 缓存断点之前),且面板显示仍是 0,
  // 排查时完全看不出来。order=0 同理。改用显式有限数判定。
  const asNum = (v, fallback) => {
    const n = parseInt(v);
    return Number.isFinite(n) ? n : fallback;
  };
  entry.position.order = asNum(settings.order, 100);

  if (settings.position === "at_depth") {
    entry.position.depth = asNum(settings.depth, 4);
    entry.position.role = settings.role || "system";
  }
}

/**
 * 检查指定 Index 是否已存在，并返回其元数据
 */
export async function getIndexConflictInfo(targetIndex) {
  if (!window.TavernHelper) return null;

  const wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) return null; // 没绑定世界书肯定没冲突

  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 寻找包含该 index 的条目
  // 我们遍历所有 记恶 创建的条目，检查其 history 数组
  for (const entry of entries) {
    if (
      entry.extra &&
      entry.extra.createdBy === "grudge_summary" &&
      Array.isArray(entry.extra.history)
    ) {
      const targetStr = String(targetIndex);
      const historyItem = entry.extra.history.find(
        (h) =>
          String(h.unique_id !== undefined ? h.unique_id : h.index) ===
          targetStr,
      );

      if (historyItem) {
        return {
          exists: true,
          range_start: historyItem.range_start,
          range_end: historyItem.range_end,
          entryName: entry.name,
        };
      }
    }
  }
  return null;
}

/**
 * 获取指定 BatchID 之前的 N 个切片内容 (适配 Batch+Slice 架构)
 * @param {number} targetBatchId 当前准备生成的 BatchID (我们将获取比这个小的)
 * @param {number} count 需要往前查找的切片数量
 * @returns {Promise<string>} 格式化好的文本
 */
export async function getPreviousSummaries(targetBatchId, count, { rebind = true } = {}) {
  if (!count || count <= 0) return "";
  if (!window.TavernHelper) return "";

  const wbName = await safeGetChatWorldbookName({ rebind });
  if (!wbName) return "";

  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 1. 收集所有历史记录并扁平化
  let allHistory = [];
  entries.forEach((entry) => {
    if (
      entry.extra &&
      entry.extra.createdBy === "grudge_summary" &&
      Array.isArray(entry.extra.history)
    ) {
      entry.extra.history.forEach((h) => {
        // ✨ 适配新旧数据结构
        const batchId = h.batch_id !== undefined ? h.batch_id : h.index;
        const sliceId = h.slice_id !== undefined ? h.slice_id : 0;
        const uniqueId = h.unique_id !== undefined ? h.unique_id : h.index;

        allHistory.push({
          batch_id: Number(batchId),
          slice_id: Number(sliceId),
          unique_id: String(uniqueId),
          parentContent: entry.content,
        });
      });
    }
  });

  // 2. 筛选：只取 BatchID 小于当前目标 BatchID 的记录
  const validHistory = allHistory.filter((h) => h.batch_id < targetBatchId);

  // 3. 排序：BatchID 从小到大 -> SliceID 从小到大
  validHistory.sort((a, b) => {
    if (a.batch_id !== b.batch_id) {
      return a.batch_id - b.batch_id;
    }
    return a.slice_id - b.slice_id;
  });

  // 4. 截取最后 Count 个 (即最近的 N 个切片)
  const selected = validHistory.slice(-count);

  if (selected.length === 0) return "";

  // 5. 提取内容并拼接
  let rawContents = [];
  for (const item of selected) {
    // ✨ 修正：使用 unique_id 构建正则 (兼容 "6_1" 和旧的 "6")
    // 正则解释：匹配 <unique_id>...</unique_id> 标签内的内容
    const regex = new RegExp(
      `<${item.unique_id}>([\\s\\S]*?)<\\/${item.unique_id}>`,
    );
    const match = item.parentContent.match(regex);
    if (match) {
      rawContents.push(match[1].trim());
    }
  }

  // 使用双换行拼接
  return rawContents.join("\n\n");
}

/**
 * 惰性加载专用：根据 UID 和 Index 获取单条总结的文本内容
 */
// wbName 给了就读那本(总结管理传进来,不改绑定);不给按当前聊天找
export async function getSummaryTextFromEntry(entryUid, targetIndex, wbNameGiven = null) {
  if (!window.TavernHelper) return "";

  const wbName = wbNameGiven || (await safeGetChatWorldbookName());
  if (!wbName) return "";

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const entry = entries.find((e) => e.uid === entryUid);

  if (!entry) return "(条目已丢失)";

  // 执行正则提取
  const regex = new RegExp(`<${targetIndex}>([\\s\\S]*?)<\\/${targetIndex}>`);
  const match = entry.content.match(regex);

  return match ? match[1] : "(内容标签丢失或为空)";
}
const vectorUpdateTimers = {}; // 存储防抖定时器
// 提示里给人看的编号:"6_1" → 第 6 批第 1 段;旧数据 "6" → 第 6 批
function uidLabel(index) {
  const m = String(index ?? "").match(/^(\d+)_(\d+)$/);
  if (m) return `第 ${m[1]} 批第 ${m[2]} 段`;
  return /^\d+$/.test(String(index ?? "")) ? `第 ${index} 批` : `总结 ${index}`;
}
const DEBOUNCE_DELAY = 2000; // 默认延迟 5秒，后续可改为从 settings 读取

/**
 * 调度向量更新 (防抖)
 * 当总结被修改时调用此函数
 */
function scheduleVectorUpdate(index) {
  // 1. 清除旧的定时器 (如果用户还在持续修改，就一直重置倒计时)
  if (vectorUpdateTimers[index]) {
    clearTimeout(vectorUpdateTimers[index]);
  }

  console.log(
    `[记恶] Index ${index} 已变动，将在 ${DEBOUNCE_DELAY / 1000} 秒后触发向量更新...`,
  );

  // 2. 设置新的定时器
  vectorUpdateTimers[index] = setTimeout(() => {
    triggerVectorUpdate(index);
    delete vectorUpdateTimers[index]; // 执行完清理引用
  }, DEBOUNCE_DELAY);
}

/**
 * 实际触发向量更新
 * 修复：统一配置读取路径，确保正确读取 auto_vectorize
 */
export async function triggerVectorUpdate(index) {
  console.log(`⚡ [记恶 Vector] 触发增量更新检查: Index ${index}`);

  if (!window.TavernHelper) return;

  const context = SillyTavern.getContext();

  // 🔥 [核心修复]：兼容两种配置路径，优先读取 grudge_memory_system
  const settingsOld = context.extensionSettings?.grudge_rag || {};
  const settingsNew =
    context.extensionSettings?.["grudge_memory_system"]?.rag || {};

  // 合并配置，以新版为准
  const ragGlobalSettings = { ...settingsOld, ...settingsNew };

  // 获取开关状态 (默认为 true)
  const isRagEnabled = ragGlobalSettings.rag_enabled !== false;
  const isAutoVectorize = ragGlobalSettings.auto_vectorize !== false;

  // 拦截逻辑
  if (!isRagEnabled || !isAutoVectorize) {
    console.warn(
      `[记恶] 增量向量化被拦截 (总开关: ${isRagEnabled}, 自动: ${isAutoVectorize})`,
    );
    // 如果是因为自动同步关闭而拦截，给个提示
    if (isRagEnabled && !isAutoVectorize && window.toastr) {
      toastr.info(`${uidLabel(index)}已保存;自动向量化没开,向量库里还是旧的`, "记恶");
    }
    return;
  }

  // === 以下是执行逻辑，保持你原有代码不变 ===
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;

  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 查找条目
  let targetEntry = null;
  let historyItem = null;

  for (const entry of entries) {
    if (entry.extra && Array.isArray(entry.extra.history)) {
      const found = entry.extra.history.find(
        (h) => String(h.unique_id || h.index) === String(index),
      );
      if (found) {
        targetEntry = entry;
        historyItem = found;
        break;
      }
    }
  }

  if (!targetEntry || !historyItem) {
    console.warn(`[记恶] 未找到 Index ${index} 的世界书条目，跳过向量化。`);
    return;
  }

  const collectionId = targetEntry.extra.source_file;
  if (!collectionId) {
    console.error("[记恶] 条目缺少 source_file，无法定位向量库。");
    return;
  }

  // 提示用户后台开始工作了
  if (window.toastr) toastr.info(`正在后台把${uidLabel(index)}重新存进向量库…`, "记恶");

  const summaryText = await getSummaryTextFromEntry(targetEntry.uid, index);
  const tags = historyItem.tags || [];
  const timestamp = historyItem.narrative_time;
  const batchId =
    historyItem.batch_id !== undefined ? historyItem.batch_id : null;

  console.log(`[记恶] 正在推送到向量库: ${collectionId} (Index: ${index})`);

  // 调用 API
  const result = await insertMemory(
    summaryText,
    tags,
    timestamp,
    collectionId,
    null,
    index,
    batchId,
  );

  if (result && result.success === true) {
    console.log(`[记恶] ✅ 向量更新成功: Index ${index}`);

    // 更新世界书状态为 true
    await window.TavernHelper.updateWorldbookWith(wbName, (currEntries) => {
      const e = currEntries.find((x) => x.uid === targetEntry.uid);
      if (e && e.extra && Array.isArray(e.extra.history)) {
        const h = e.extra.history.find(
          (x) => String(x.unique_id || x.index) === String(index),
        );
        if (h) {
          h.vectorized = true; // 标记为已同步
        }
      }
      return currEntries;
    });

    if (window.toastr) toastr.success(`向量库里的${uidLabel(index)}已更新`, "记恶");
  } else {
    // 失败处理
    console.warn(`[记恶] ⛔ 向量更新失败: Index ${index}`, result?.error);
    // 此时 Toastr 显示干净的报错信息
    if (window.toastr)
      toastr.warning(
        `${uidLabel(index)}没存进向量库:${result?.error || "原因不明"}`,
        "记恶",
      );
  }
}
/**
 * [RAG专用] 更新或创建 RAG 容器条目
 * ⚡ 逻辑变更：优先使用传入 settings，但如果缺失，自动回退读取全局配置
 */
export async function updateRagEntry(content, settings = {}) {
  if (!window.TavernHelper) return;

  const context = SillyTavern.getContext();
  const chatId = context.chatId;
  if (!chatId) return;

  // 获取或初始化聊天世界书
  let wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) {
    if (!content) return;
    const newWbName = chatId.replace(/\.(json|jsonl)$/i, "");
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      newWbName,
    );
  }

  const RAG_ENTRY_NAME = RAG_CHAT_ENTRY_NAME;

  // 主动读取全局配置，确保创建时与 UI 一致:参数 > 全局配置 > 默认值
  const globalSettings =
    context.extensionSettings?.["grudge_memory_system"]?.rag
      ?.injection_settings || {};

  const finalSettings = {
    strategy: settings.strategy || globalSettings.strategy || "constant",
    position: settings.position || globalSettings.position || "at_depth",
    role: settings.role || globalSettings.role || "system",
    depth:
      (settings.depth !== undefined ? settings.depth : globalSettings.depth) ??
      9999,
    order:
      (settings.order !== undefined ? settings.order : globalSettings.order) ??
      100,
    // 「按需」时出现这些词才注入(毛病 35);没填用原来写死的 RAG_CONTAINER
    selective_keys:
      settings.selective_keys !== undefined
        ? settings.selective_keys
        : globalSettings.selective_keys,
  };
  const keys = ragEntryKeys(finalSettings.strategy, finalSettings.selective_keys);

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const targetEntry = entries.find((e) => e.name === RAG_ENTRY_NAME);

  // 外层 role 用数字 (ST标准: 0=System, 1=User, 2=Assistant);酒馆助手的条目认 position.role(字符串)
  const resolveRole = (roleStr) => {
    if (roleStr === "user") return 1;
    if (roleStr === "assistant") return 2;
    return 0; // system
  };
  const roleStr = ["user", "assistant"].includes(finalSettings.role) ? finalSettings.role : "system";

  if (targetEntry) {
    // === A. 更新模式 ===
    await window.TavernHelper.updateWorldbookWith(wbName, (currentEntries) => {
      const e = currentEntries.find((x) => x.uid === targetEntry.uid);
      if (e) {
        e.content = content;
        e.enabled = true;

        // 覆盖属性
        if (!e.strategy) e.strategy = {};
        e.strategy.type = finalSettings.strategy;
        setEntryKeys(e, keys);

        if (!e.position) e.position = {};
        e.position.type = finalSettings.position;
        e.position.order = finalSettings.order;
        e.position.role = roleStr;

        if (finalSettings.position === "at_depth") {
          e.position.depth = finalSettings.depth;
        } else {
          e.position.depth = 0;
        }

        e.role = resolveRole(finalSettings.role);
      }
      return currentEntries;
    });
  } else {
    // === B. 新建模式 ===
    if (!content) return;

    const newEntry = {
      name: RAG_ENTRY_NAME,
      keys: [...keys],
      content: content,
      enabled: true,
      strategy: {
        type: finalSettings.strategy,
        keys: [...keys],
      },
      position: {
        type: finalSettings.position,
        role: roleStr,
        depth: finalSettings.depth,
        order: finalSettings.order,
      },
      role: resolveRole(finalSettings.role),
      extra: {
        createdBy: "grudge_rag",
      },
    };
    await window.TavernHelper.createWorldbookEntries(wbName, [newEntry]);
  }
}

/**
 * [RAG专用] 清空 RAG 条目内容
 * 安全清理：只有当条目存在时才执行，绝不自动创建
 */
export async function clearRagEntry() {
  if (!window.TavernHelper) return;

  // 1. 获取当前绑定的世界书，如果没有绑定，说明肯定没有 RAG 条目，直接跳过
  const wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) return;

  // 2. 检查条目是否存在
  const entries = await window.TavernHelper.getWorldbook(wbName);
  const RAG_ENTRY_NAME = "[GRUDGE_Chat_History_Container]";
  const targetEntry = entries.find((e) => e.name === RAG_ENTRY_NAME);

  // 3. 只有存在时才执行更新
  if (targetEntry) {
    await window.TavernHelper.updateWorldbookWith(wbName, (currentEntries) => {
      const e = currentEntries.find((x) => x.uid === targetEntry.uid);
      if (e) {
        e.content = ""; // 清空内容
        // e.enabled = false; // 可选：清理后是否禁用？通常保持启用但内容为空即可，避免频繁开关导致闪烁
      }
      return currentEntries;
    });
    console.log("[记恶] RAG 条目内容已清理");
  } else {
    // 条目不存在，什么都不做
  }
}

/**
 * 获取指定聊天世界书中最新的总结进度 (用于同步检查)
 * @returns {Promise<{maxEndId: number, maxBatchId: number} | null>}
 */
export async function getLatestSummaryInfo(chatId) {
  if (!window.TavernHelper || !chatId) return null;

  let wbName = null;
  const context = SillyTavern.getContext();

  // 1. 优先尝试获取当前聊天实际绑定的世界书名称
  if (chatId === context.chatId && window.TavernHelper.getChatWorldbookName) {
    wbName = await window.TavernHelper.getChatWorldbookName("current");
  }

  // 2. 如果没有获取到，再降级使用文件名推导
  if (!wbName) {
    wbName = chatId.replace(/\.(json|jsonl)$/i, "");
  }

  try {
    const entries = await window.TavernHelper.getWorldbook(wbName);
    if (!entries) return null;

    // 找到 记恶 的条目
    // 可能有多个 chapter 条目，我们需要遍历所有由 grudge_summary 创建的条目
    const grudgeEntries = entries.filter(
      (e) => e.extra && e.extra.createdBy === "grudge_summary",
    );

    if (grudgeEntries.length === 0) return null;

    let maxEndId = -1;
    let maxBatchId = 0;

    // 遍历所有条目的 history 寻找最大值(手工补的段没有楼层,不算进度)
    grudgeEntries.forEach((entry) => {
      if (Array.isArray(entry.extra.history)) {
        entry.extra.history.forEach((h) => {
          if (isManualSlice(h)) return;
          // 确保是数字
          const end = parseInt(h.range_end);
          const batch = parseInt(
            h.batch_id !== undefined ? h.batch_id : h.index,
          );

          if (!isNaN(end) && end > maxEndId) {
            maxEndId = end;
            maxBatchId = batch;
          }
        });
      }
    });

    if (maxEndId === -1) return null;

    return { maxEndId, maxBatchId };
  } catch (e) {
    console.error("[记恶] 读取世界书进度失败:", e);
    return null;
  }
}

/**
 * 获取最新的 N 个总结切片 (用于 RAG 注入的 recent_history)
 * @param {number} count 需要获取的数量
 * @returns {Promise<{text: string, ids: string[]}>} 返回格式化后的文本和这些切片的ID列表(用于去重)
 */
// 🆕 接力协议(2026-06):hideBoundary 非空时只取【已隐藏楼层】的切片
// (range_end <= hideBoundary)。此前批次刚总结完、楼层还可见时,其摘要就进
// immediateHistory —— 与楼内(可见区)内容双份重复。改后每层只接管上一层
// 看不见的部分。旧切片无 range_end 字段时按"已隐藏"处理(老数据早被隐藏)。
export async function getLatestRecentSummaries(count, hideBoundary = null) {
  if (!count || count <= 0) return { text: "", ids: [] };
  if (!window.TavernHelper) return { text: "", ids: [] };

  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return { text: "", ids: [] };

  const entries = await window.TavernHelper.getWorldbook(wbName);

  // 1. 收集所有历史记录 (记恶创建的)
  let allHistory = [];
  entries.forEach((entry) => {
    if (
      entry.extra &&
      entry.extra.createdBy === "grudge_summary" &&
      Array.isArray(entry.extra.history)
    ) {
      entry.extra.history.forEach((h) => {
        const batchId = h.batch_id !== undefined ? h.batch_id : h.index;
        const sliceId = h.slice_id !== undefined ? h.slice_id : 0;
        const uniqueId = h.unique_id !== undefined ? h.unique_id : h.index;

        // 接力去重:可见区(尚未隐藏)的切片不进 recent 注入
        if (
          hideBoundary !== null &&
          h.range_end !== undefined &&
          Number(h.range_end) > hideBoundary
        ) {
          return;
        }

        // 上游 3.3.6:narrative_time 鲁棒解析(数字 / 日期串 / 条目级回退)
        const rawNarrativeTime =
          h.narrative_time !== undefined
            ? h.narrative_time
            : entry.extra.narrative_time;
        const numericNarrativeTime = Number(rawNarrativeTime);
        const parsedNarrativeTime =
          Number.isFinite(numericNarrativeTime) && numericNarrativeTime > 0
            ? numericNarrativeTime
            : rawNarrativeTime !== undefined && rawNarrativeTime !== null
              ? new Date(rawNarrativeTime).getTime()
              : NaN;

        allHistory.push({
          batch_id: Number(batchId),
          slice_id: Number(sliceId),
          unique_id: String(uniqueId),
          parentContent: entry.content,
          narrative_time: Number.isFinite(parsedNarrativeTime)
            ? parsedNarrativeTime
            : null,
        });
      });
    }
  });

  if (allHistory.length === 0) return { text: "", ids: [] };

  // 2. 上游 3.3.6:先锁定最新聊天记忆库。
  // narrative_time 表示聊天文件时间；同一个聊天文件中的所有切片应共享它。
  // (对分支收养是纯增益:收养来的父线切片带父文件时间,分支产出自己的
  //  批次后父线切片即不再挤占 recent 席位;首批产出前则整体沿用父线尾部。)
  const narrativeTimes = allHistory
    .map((item) => item.narrative_time)
    .filter((time) => Number.isFinite(time));
  const latestNarrativeTime =
    narrativeTimes.length > 0 ? Math.max(...narrativeTimes) : null;
  const latestChatHistory =
    latestNarrativeTime === null
      ? allHistory
      : allHistory.filter(
          (item) => item.narrative_time === latestNarrativeTime,
        );

  // 3. 只在最新聊天记忆库内，按 Batch_Slice ID 选择最新切片。
  latestChatHistory.sort((a, b) => {
    if (a.batch_id !== b.batch_id) return b.batch_id - a.batch_id;
    return b.slice_id - a.slice_id;
  });

  // 4. 截取前 N 个
  const selected = latestChatHistory.slice(0, count);

  // 为了符合阅读习惯，虽然是倒序取出来的，但拼接文本时应该按“正序”拼
  // 比如取出 [5_2, 5_1]，拼接时应该是 "内容(5_1)\n\n内容(5_2)"
  selected.reverse();

  const ids = [];
  const textParts = [];

  for (const item of selected) {
    ids.push(item.unique_id);

    // 正则提取内容 <5_2>...</5_2>
    const regex = new RegExp(
      `<${item.unique_id}>([\\s\\S]*?)<\\/${item.unique_id}>`,
    );
    const match = item.parentContent.match(regex);
    if (match) {
      textParts.push(match[1].trim());
    }
  }

  return {
    text: textParts.join("\n\n"), // 用双换行连接
    ids: ids, // 返回 ID 数组用于后端去重
  };
}

// 🆕 audit 修(#1 记忆黑洞):隐藏边界吸附到批次边界。
// 切片元数据的 range 是整批共享的,recent 注入与检索排除都按"range_end>boundary
// 即视为可见区"整批判定;若逐楼隐藏边界切进某批中间,该批楼层已隐藏、切片却被
// 双排除 → 黑洞。解法:隐藏边界向下取整到「最大的 range_end ≤ rawBoundary」,
// 隐藏永不切进批内,两侧判定自动一致。
// 返回值语义(二次审查修 M4,三态分离):
//   -1   = 合法"无可隐藏批次"(rawBoundary<0 或世界书里没有 range_end≤raw 的批)
//   null = 读取失败(getWorldbook 异常等)—— 调用方必须按"什么都别动"处理:
//          隐藏路径跳过隐藏(安全方向),解隐藏路径直接返回(绝不因读挂把
//          全聊天隐藏楼层批量解开)
export async function getSnappedHideBoundary(rawBoundary) {
  if (rawBoundary == null || rawBoundary < 0) return -1;
  try {
    if (!window.TavernHelper) return null;
    const wbName = await safeGetChatWorldbookName();
    if (!wbName) return -1; // 无世界书 = 确实没有批次,合法 -1
    const entries = await window.TavernHelper.getWorldbook(wbName);
    let snapped = -1;
    for (const entry of entries || []) {
      if (
        !entry.extra ||
        entry.extra.createdBy !== "grudge_summary" ||
        !Array.isArray(entry.extra.history)
      )
        continue;
      for (const h of entry.extra.history) {
        const re = Number(h.range_end);
        if (!Number.isFinite(re) || re <= 0) continue; // 手动补片 range_end=0 不参与吸附
        if (re <= rawBoundary && re > snapped) snapped = re;
      }
    }
    return snapped;
  } catch (e) {
    console.warn("[记恶] 隐藏边界吸附读取失败(调用方按不动处理):", e);
    return null;
  }
}

// =============================================================================
// 🆕 删楼重映射:锚点指纹(2026-06)
// =============================================================================
// ST message_deleted 只传新长度,不告知删了哪楼。删中间楼后所有后续楼号前移,
// 切片的 range_start/end(绝对楼号)失配。解法(借鉴 Memory Wizard):存切片时
// 记其首尾楼的【内容指纹】,删楼后在新 chat 里按指纹重新定位 → 平移 range。
// 指纹 = 正文头48字 + 尾24字 + 长度 + 是否user,足够唯一且抗楼号变化。
export function floorFingerprint(msg) {
  if (!msg) return null;
  const body = String(msg.message || msg.mes || "");
  if (!body) return null;
  return {
    h: body.slice(0, 48),
    t: body.slice(-24),
    len: body.length,
    u: msg.is_user === true || msg.role === "user",
  };
}

export function findFloorByFingerprint(fp, chatMsgs) {
  if (!fp || !Array.isArray(chatMsgs)) return -1;
  for (const m of chatMsgs) {
    const body = String(m.message || m.mes || "");
    if (
      (m.is_user === true || m.role === "user") === fp.u &&
      body.length === fp.len &&
      body.slice(0, 48) === fp.h &&
      body.slice(-24) === fp.t
    ) {
      return m.message_id !== undefined ? Number(m.message_id) : -1;
    }
  }
  return -1;
}

// 删楼后用指纹重定位:平移所有【有指纹】切片的 range,重算卷 covers + 进度指针。
// 无指纹的老切片不动(渐进:新切片才有指纹)。返回 {remapped, newMaxEnd, newMaxBatch}。
export async function remapSummariesByFingerprint() {
  const result = { remapped: 0, newMaxEnd: -1, newMaxBatch: 0 };
  if (!window.TavernHelper) return result;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return result;
  let chatMsgs = [];
  try {
    chatMsgs =
      window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
        include_swipes: false,
      }) || [];
  } catch {
    return result;
  }
  if (!chatMsgs.length) return result;

  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    // 1. 切片 range 重映射
    for (const e of entries) {
      if (!e.extra || e.extra.createdBy !== "grudge_summary") continue;
      for (const h of e.extra.history || []) {
        if (!h.anchor_start && !h.anchor_end) continue;
        const ns = h.anchor_start
          ? findFloorByFingerprint(h.anchor_start, chatMsgs)
          : -1;
        const ne = h.anchor_end
          ? findFloorByFingerprint(h.anchor_end, chatMsgs)
          : -1;
        if (ns >= 0 && ns !== h.range_start) {
          h.range_start = ns;
          result.remapped++;
        }
        if (ne >= 0 && ne !== h.range_end) {
          h.range_end = ne;
          result.remapped++; // audit 修:尾锚平移也计数,否则只动尾楼时指针不校正
        }
      }
    }
    // 2. 卷 covers.range_end 跟着切片重算(按 batch 范围取 max range_end)
    for (const v of entries) {
      if (!v.extra || v.extra.createdBy !== "grudge_volume") continue;
      const bs = Number(v.extra.covers?.batch_start);
      const be = Number(v.extra.covers?.batch_end);
      if (isNaN(bs) || isNaN(be)) continue;
      let maxEnd = -1;
      for (const e of entries) {
        if (!e.extra || e.extra.createdBy !== "grudge_summary") continue;
        for (const h of e.extra.history || []) {
          const b = Number(h.batch_id);
          const re = Number(h.range_end);
          if (b >= bs && b <= be && re > maxEnd) maxEnd = re;
        }
      }
      if (maxEnd >= 0) v.extra.covers.range_end = maxEnd;
    }
    return entries;
  });

  // 3. 重算进度指针(剩余切片的最大 range_end / batch)
  const entries2 = await window.TavernHelper.getWorldbook(wbName);
  for (const e of entries2 || []) {
    if (!e.extra || e.extra.createdBy !== "grudge_summary") continue;
    for (const h of e.extra.history || []) {
      const re = Number(h.range_end);
      const b = Number(h.batch_id);
      if (!isNaN(re) && re > result.newMaxEnd) result.newMaxEnd = re;
      if (!isNaN(b) && b > result.newMaxBatch) result.newMaxBatch = b;
    }
  }
  if (result.remapped > 0) {
    console.log(
      `[记恶 Remap] 🔧 删楼重映射:平移 ${result.remapped} 处切片楼号,进度指针 → ID=${result.newMaxEnd}, Batch=${result.newMaxBatch}`,
    );
  }
  return result;
}

// =============================================================================
// 🆕 递归卷摘要存储层(2026-06 V1;2026-06-17 卷与 chapter 解绑)
// =============================================================================
// 卷(volume)= 连续 volumeSize 批,独立于切片的 chapter_N 存储分组。
// 卷号 volumeNum = ceil(batchId/volumeSize)。volumeSize 默认 4(≈40楼),
// 按用户真实对话规模(中位15楼/最长183楼)校准 —— 100楼/卷对短局永不触发。
// 卷摘要存独立条目 GRUDGE_Volume_N,createdBy="grudge_volume",与切片同库,
// covers.range_end 复用切片水位语义,删楼回滚精确同构。

export const VOLUME_ENTRY_PREFIX = "GRUDGE_Volume_";

// 从切片正文前缀提取剧情时间(总结提示词强制 "YYYY/MM/DD 时段: 正文")。
// 绝不用 narrative_time 字段 —— 那是聊天文件物理创建时间,对一个 chat 近似常量。
function extractStoryDates(text) {
  const matches = String(text || "").match(/\d{4}\/\d{1,2}\/\d{1,2}/g);
  return matches && matches.length ? { first: matches[0], last: matches[matches.length - 1] } : null;
}

// 收集某一卷的全部切片正文 + 覆盖范围 + 剧情时间跨度。
// 卷 V 覆盖 batch_id ∈ [(V-1)*volumeSize+1, V*volumeSize];因 volumeSize<groupSize,
// 一卷的批次可能跨多个 chapter_N 条目,故遍历全部 grudge_summary 条目按批次筛。
export async function getVolumeSliceData(volumeNum, volumeSize) {
  if (!window.TavernHelper) return null;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return null;
  const entries = await window.TavernHelper.getWorldbook(wbName);

  const batchLo = (volumeNum - 1) * volumeSize + 1;
  const batchHi = volumeNum * volumeSize;

  // 收集卷范围内的所有切片(可能散落在多个 chapter 条目)
  const slices = [];
  let rangeEnd = -1,
    batchStart = Infinity,
    batchEnd = -1;
  for (const entry of entries || []) {
    if (!entry.extra || entry.extra.createdBy !== "grudge_summary") continue;
    for (const h of entry.extra.history || []) {
      const b = Number(h.batch_id);
      if (isNaN(b) || b < batchLo || b > batchHi) continue;
      slices.push({
        batch_id: b,
        slice_id: Number(h.slice_id) || 0,
        unique_id: String(h.unique_id !== undefined ? h.unique_id : h.index),
        parentContent: entry.content || "",
      });
      if (b < batchStart) batchStart = b;
      if (b > batchEnd) batchEnd = b;
      const re = Number(h.range_end);
      // 手动补片写死 range_end:0,排除以免毒化水位(评审揪出的坑)
      if (!isNaN(re) && re > rangeEnd) rangeEnd = re;
    }
  }
  if (!slices.length) return null;

  // 按 batch→slice 升序拼接正文
  slices.sort((a, b) =>
    a.batch_id !== b.batch_id ? a.batch_id - b.batch_id : a.slice_id - b.slice_id,
  );
  const parts = [];
  for (const s of slices) {
    const m = s.parentContent.match(
      new RegExp(`<${s.unique_id}>([\\s\\S]*?)<\\/${s.unique_id}>`),
    );
    if (m) parts.push(m[1].trim());
  }
  if (!parts.length) return null;
  const content = parts.join("\n\n");

  return {
    volumeNum,
    content,
    covers: {
      batch_start: batchStart === Infinity ? null : batchStart,
      batch_end: batchEnd < 0 ? null : batchEnd,
      range_end: rangeEnd, // 回滚水位;全是脏补片时为 -1
    },
    storyDates: extractStoryDates(content),
  };
}

// 写入/更新某卷的卷摘要条目
export async function upsertVolumeEntry(volumeNum, content, covers, storyDates) {
  const context = SillyTavern.getContext();
  if (!context.chatId) return;
  let wbName = window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) {
    if (!content) return;
    wbName = await window.TavernHelper.getOrCreateChatWorldbook(
      "current",
      context.chatId.replace(/\.(json|jsonl)$/i, ""),
    );
  }
  const name = `${VOLUME_ENTRY_PREFIX}${volumeNum}`;
  const span =
    storyDates && storyDates.first
      ? `${storyDates.first}${storyDates.last && storyDates.last !== storyDates.first ? "~" + storyDates.last : ""}`
      : `批次 ${covers.batch_start}-${covers.batch_end}`;
  const stamped = `[卷#${volumeNum} · ${span}]\n${content}`;

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const exists = (entries || []).some((e) => e.name === name);
  const extra = {
    createdBy: "grudge_volume",
    volume_num: volumeNum,
    covers,
  };

  if (exists) {
    await window.TavernHelper.updateWorldbookWith(wbName, (cur) => {
      const t = cur.find((e) => e.name === name);
      if (t) {
        t.content = stamped;
        t.enabled = true;
        t.comment = name;
        t.extra = { ...(t.extra || {}), ...extra };
      }
      return cur;
    });
  } else {
    await window.TavernHelper.createWorldbookEntries(wbName, [
      {
        name,
        comment: name,
        content: stamped,
        enabled: true,
        keys: [],
        extra,
        strategy: { type: "constant" },
        // 同 type 才可比 order:画像 94,卷按卷号升序排 95+
        position: { type: "after_character_definition", order: 95 + volumeNum },
      },
    ]);
    console.log(`[记恶 Volume] 卷摘要 #${volumeNum} 已创建`);
  }
}

// 读所有卷摘要正文(按卷号升序),供全局画像消费 —— 画像吃卷摘要集,非切片
export async function getAllVolumeContents() {
  if (!window.TavernHelper) return [];
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return [];
  const entries = await window.TavernHelper.getWorldbook(wbName);
  return (entries || [])
    .filter((e) => e.extra && e.extra.createdBy === "grudge_volume" && e.content)
    .sort((a, b) => (a.extra.volume_num || 0) - (b.extra.volume_num || 0))
    .map((e) => e.content.trim());
}

// 🆕 audit 修(#12 配套):常驻卷(enabled=true)的向量 id 列表。
// 卷摘要封存时已向量化(uniqueId=vol_N);常驻卷正文本就在 prompt 里
// (constant 条目),检索再召回即双份 → 必须并入 excludeIds。
// 熄灯卷不在此列 → 它们真正"仍可被检索"。
export async function getResidentVolumeIds() {
  if (!window.TavernHelper) return [];
  try {
    const wbName = await safeGetChatWorldbookName();
    if (!wbName) return [];
    const entries = await window.TavernHelper.getWorldbook(wbName);
    return (entries || [])
      .filter(
        (e) =>
          e.extra &&
          e.extra.createdBy === "grudge_volume" &&
          e.enabled !== false,
      )
      .map((e) => `vol_${e.extra.volume_num}`);
  } catch {
    return [];
  }
}

// 仅常驻最近 K 卷,更老的卷摘要 enabled=false(不吃 token;卷摘要封存时已
// 向量化,熄灯后仍可被检索召回/UI 回看 —— 2026-07 audit 修 #12 后此承诺为真)
export async function pruneVolumeResidency(keepRecent) {
  if (!window.TavernHelper) return;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;
  await window.TavernHelper.updateWorldbookWith(wbName, (cur) => {
    const vols = cur
      .filter((e) => e.extra && e.extra.createdBy === "grudge_volume")
      .sort((a, b) => (b.extra.volume_num || 0) - (a.extra.volume_num || 0));
    vols.forEach((e, i) => {
      e.enabled = i < keepRecent; // 最近 keepRecent 卷常驻,其余熄灯
    });
    return cur;
  });
}

// 🆕 接力协议(2026-06):收集【可见区】(楼层尚未隐藏)切片的 unique_id,
// 供检索 excludeIds 排除 —— 可见区内容主模型已经在楼内看到(原文或楼内摘要),
// 向量召回再捞它就是双份。无 range_end 的旧切片视为已隐藏,不排除。
export async function getVisibleRangeSliceIds(hideBoundary) {
  if (hideBoundary === null || hideBoundary === undefined) return [];
  if (!window.TavernHelper) return [];
  try {
    const wbName = await safeGetChatWorldbookName();
    if (!wbName) return [];
    const entries = await window.TavernHelper.getWorldbook(wbName);
    const ids = [];
    (entries || []).forEach((entry) => {
      if (
        entry.extra &&
        entry.extra.createdBy === "grudge_summary" &&
        Array.isArray(entry.extra.history)
      ) {
        entry.extra.history.forEach((h) => {
          if (h.range_end !== undefined && Number(h.range_end) > hideBoundary) {
            const uid = h.unique_id !== undefined ? h.unique_id : h.index;
            if (uid !== undefined) ids.push(String(uid));
          }
        });
      }
    });
    return ids;
  } catch (e) {
    console.warn("[记恶] 可见区切片收集失败(不影响检索):", e);
    return [];
  }
}

/**
 * 切换所有 记恶 总结条目的启用状态
 * @param {boolean} isRagEnabled - 当前向量总开关的状态
 */
export async function toggleAllSummariesState(isRagEnabled) {
  if (!window.TavernHelper) return;

  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;

  // 逻辑反转：RAG 开 -> 条目关；RAG 关 -> 条目开
  const targetState = !isRagEnabled;

  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    let modifiedCount = 0;
    entries.forEach((entry) => {
      // 筛选条件：由 grudge_summary 创建的 chapter 条目
      if (
        entry.extra &&
        entry.extra.createdBy === "grudge_summary" &&
        entry.name.startsWith("chapter_")
      ) {
        if (entry.enabled !== targetState) {
          entry.enabled = targetState;
          modifiedCount++;
        }
      }
    });

    if (modifiedCount > 0) {
      console.log(
        `[记恶] 联动切换: RAG=${isRagEnabled} -> ${modifiedCount} 个总结条目设为 ${targetState}`,
      );
      if (window.toastr)
        toastr.info(
          `已自动${targetState ? "启用" : "禁用"} ${modifiedCount} 个总结条目`,
        );
    }

    return entries;
  });
}

/**
 * [新增] 强制同步 RAG 配置到世界书条目 (用于在 UI 点击保存时调用)
 * 这将更新 [GRUDGE_Chat_History_Container] 和 [GRUDGE_Knowledge_Container] 的策略与位置，而不改变内容
 */
export async function syncRagSettingsToWorldbook() {
  if (typeof window.TavernHelper.getChatWorldbookName !== "function") {
    console.warn("[记恶 RAG] 请更新酒馆助手！");
    return;
  }
  if (!window.TavernHelper) return;

  const context = SillyTavern.getContext();
  const wbName = await window.TavernHelper.getChatWorldbookName("current");
  if (!wbName) return;

  const ragSettings =
    context.extensionSettings?.["grudge_memory_system"]?.rag || {};
  const kbGlobalSettings =
    context.extensionSettings?.["grudge_memory_system"]?.kb_settings || {};

  const chatSettings = ragSettings.injection_settings || {};
  const kbSettings = kbGlobalSettings.knowledge_injection || {};

  const targets = [
    { name: RAG_CHAT_ENTRY_NAME, settings: chatSettings, defaultKeys: RAG_DEFAULT_KEYS },
    { name: RAG_KNOWLEDGE_ENTRY_NAME, settings: kbSettings, defaultKeys: KB_DEFAULT_KEYS },
  ];

  await window.TavernHelper.updateWorldbookWith(
    wbName,
    (entries) => {
      let modified = false;

      targets.forEach(({ name, settings, defaultKeys }) => {
        const entry = entries.find((e) => e.name === name);
        if (entry && settings) {
          if (!entry.strategy) entry.strategy = {};
          if (settings.strategy) entry.strategy.type = settings.strategy;
          // 「按需」的关键词跟着设置走(毛病 35):保存注入设置后不用等下一轮生成就生效
          if (settings.strategy === "selective") {
            setEntryKeys(entry, entryKeysFor("selective", settings.selective_keys, defaultKeys));
          }

          if (!entry.position) entry.position = {};
          const posMap = {
            before_character_definition: "before_character_definition",
            after_character_definition: "after_character_definition",
            at_depth: "at_depth",
          };

          if (settings.position) {
            entry.position.type =
              posMap[settings.position] || "after_character_definition";
          }

          // 0 是合法值;空或不是数字时不动(以前会写进 NaN)
          const orderN = parseInt(settings.order);
          if (Number.isFinite(orderN)) entry.position.order = orderN;
          const depthN = parseInt(settings.depth);
          if (Number.isFinite(depthN)) entry.position.depth = depthN;

          // 🟢 修复：同时适配 ST 世界书两种不同的 Role 挂载位置规范
          if (settings.role) {
            const roleInt =
              settings.role === "user"
                ? 1
                : settings.role === "assistant"
                  ? 2
                  : 0;
            entry.role = roleInt; // 给外层兜底
            entry.position.role = settings.role; // 给 at_depth 使用
          }

          modified = true;
        }
      });

      if (modified) console.log("[记恶] 世界书条目配置已同步为最新 UI 设置");
      return entries;
    },
    { render: "immediate" },
  ); // 🔥 必须添加这一句，让 ST 的 UI 面板立刻更新
}

/**
 * [BM25专用] 将所有总结切片的 BM25 同步状态标记为 false (脏数据)
 * 适用场景：切换词典或词典规则发生改变时
 */
export async function markAllBm25Unsynced() {
  if (!window.TavernHelper) return;
  const wbName = await safeGetChatWorldbookName();
  if (!wbName) return;

  await window.TavernHelper.updateWorldbookWith(wbName, (entries) => {
    let modified = false;
    entries.forEach((entry) => {
      // 筛选出所有属于 记恶 总结的条目
      if (
        entry.extra &&
        entry.extra.createdBy === "grudge_summary" &&
        Array.isArray(entry.extra.history)
      ) {
        entry.extra.history.forEach((h) => {
          // 将同步状态全部置为 false
          if (h.is_bm25_synced !== false) {
            h.is_bm25_synced = false;
            modified = true;
          }
        });
      }
    });
    if (modified)
      console.log(
        "[记恶 BM25] 词典规则发生改变，已将所有切片的 BM25 状态标记为【未同步】",
      );
    return entries;
  });
}
