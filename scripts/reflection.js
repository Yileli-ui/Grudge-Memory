// =============================================================================
// 记恶 反思/巩固轨 (Reflection Track) — P2 架构升级 (2026-06)
// =============================================================================
// 对标 2026 agent 记忆 SOTA(MemGPT/Letta 分层 + Generative Agents reflection):
// 总结轨产出的是 episodic 切片(发生了什么),本模块周期性跨多批切片做二次提炼,
// 产出 semantic 层(角色画像/关系演变/长期主线/角色认知),存世界书 constant 条目常驻注入。
// 2026-11-18:两段提示词改成"只写动作、不贴标签",挪到 reflection_prompts.js(纯函数,有单测)。
//
// 设计要点:
// - 触发:每 interval 个总结批次落盘后自动跑一次(挂在 runSummarizationTask 成功路径)
// - grounding:提示词强制每条归纳标注来源批次号,无依据不写(防 LLM 编造人设漂移)
// - 增量演化:上一版画像作为输入之一,新画像是"修订"而非重写,长期记忆得以延续
// - 失败安全:任何异常只 warn,绝不影响总结主流程
// =============================================================================

import { generateText } from "./api.js";
import {
  getVolumeSliceData,
  upsertVolumeEntry,
  getAllVolumeContents,
  pruneVolumeResidency,
} from "./worldbook_api.js";
import { getContextData, reportIncident } from "./utils.js";
import { saveGrudgeSnapshot } from "./snapshot.js";
import { insertMemory } from "./rag_logic.js";
// 提示词与【角色认知】固定说明在纯模块里(2026-11-18 用户定:只写动作、不贴标签;未了之事换成角色认知)
import {
  PORTRAIT_SECTIONS,
  buildPortraitMessages,
  buildVolumeMessages,
  insertCognitionNote,
} from "./reflection_prompts.js";

export const REFLECTION_ENTRY_NAME = "GRUDGE_Reflection_Container";

const DEFAULT_REFLECTION_SETTINGS = Object.freeze({
  enabled: true,
  volume_size: 4, // 一卷 = N 批(独立于切片 chapter 分组)。按用户规模校准:
  //               4 批≈40楼,让 60-180 楼的中长局也能用上鸟瞰层;短局碰不到也不需要
  keep_resident_volumes: 3, // 常驻最近 N 卷摘要,更老的熄灯(封存时已向量化,熄灯后走检索召回)
  max_chars: 2500, // 全局画像体积上限(提示词软约束);卷摘要取它的一半
  // 2026-11-18 用户试跑后只改人物画像:每人一段写特征(卷摘要的篇幅用户接受,没动)
  portrait_per_character: 120, // 人物画像每人一段的字数上限
});

export function getReflectionSettings() {
  const ext =
    SillyTavern.getContext().extensionSettings?.grudge_memory_system || {};
  return { ...DEFAULT_REFLECTION_SETTINGS, ...(ext.reflection || {}) };
}

// 剧情总结页「更多设置 › 卷与画像设置」保存(2026-11-28;以前没有界面,只能改设置文件)。
// 只改 patch 里给出的这五项,并进现有的 extension_settings.grudge_memory_system.reflection
const REFLECTION_KEYS = Object.keys(DEFAULT_REFLECTION_SETTINGS);
export function saveReflectionSettings(patch = {}) {
  const ctx = SillyTavern.getContext();
  const root = (ctx.extensionSettings.grudge_memory_system = ctx.extensionSettings.grudge_memory_system || {});
  if (!root.reflection || typeof root.reflection !== "object") root.reflection = {};
  const saved = [];
  for (const k of REFLECTION_KEYS) {
    if (Object.hasOwn(patch, k)) {
      root.reflection[k] = patch[k];
      saved.push(k);
    }
  }
  if (saved.length && typeof ctx.saveSettingsDebounced === "function") ctx.saveSettingsDebounced();
  return saved;
}

// 本聊天已封存的卷数(卷号连续,等于最后封存的卷号)
export function getSealedVolumeCount() {
  return getLastSealedVolume();
}

// 本聊天的人物画像:{exists, dirty};dirty = 删楼回退等原因标了"要重写",下次封卷或总结后重写
export async function getPortraitState() {
  const content = await getReflectionEntryContent();
  return { exists: !!String(content || "").trim(), dirty: isPortraitDirty() };
}

// ---------------------------------------------------------------------------
// 世界书容器条目(仿 updateKnowledgeEntry 模式:单条目,constant 常驻)
// ---------------------------------------------------------------------------
async function getReflectionEntryContent() {
  try {
    const wbName = window.TavernHelper.getChatWorldbookName("current");
    if (!wbName) return "";
    const entries = await window.TavernHelper.getWorldbook(wbName);
    const target = (entries || []).find(
      (e) => e.name === REFLECTION_ENTRY_NAME,
    );
    return target?.content || "";
  } catch {
    return "";
  }
}

async function updateReflectionEntry(content) {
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
  }

  const entries = await window.TavernHelper.getWorldbook(wbName);
  const exists = (entries || []).some(
    (e) => e.name === REFLECTION_ENTRY_NAME,
  );

  if (exists) {
    await window.TavernHelper.updateWorldbookWith(wbName, (currentEntries) => {
      const target = currentEntries.find(
        (e) => e.name === REFLECTION_ENTRY_NAME,
      );
      if (target) {
        target.content = content || "";
        target.enabled = !!content;
        target.comment = REFLECTION_ENTRY_NAME;
      }
      return currentEntries;
    });
  } else {
    if (!content) return;
    await window.TavernHelper.createWorldbookEntries(wbName, [
      {
        name: REFLECTION_ENTRY_NAME,
        comment: REFLECTION_ENTRY_NAME,
        content,
        enabled: true,
        keys: [],
        strategy: { type: "constant" }, // 蓝灯常驻:semantic 层是 core memory,不靠检索
        position: { type: "after_character_definition", order: 95 },
      },
    ]);
    console.log("[记恶 Reflection] 画像容器条目已创建");
  }
}

// ---------------------------------------------------------------------------
// 进度与脏标记(记在 chatMetadata,跟随聊天文件)
// ---------------------------------------------------------------------------
// 已封存到的卷号(L1 进度)
function getLastSealedVolume() {
  const meta = SillyTavern.getContext().chatMetadata || {};
  const v = parseInt(meta.grudge_last_sealed_volume);
  return isNaN(v) ? 0 : v;
}
async function saveLastSealedVolume(chapterNum) {
  const context = SillyTavern.getContext();
  if (!context.chatMetadata) return;
  context.chatMetadata.grudge_last_sealed_volume = chapterNum;
  if (typeof context.saveMetadata === "function") await context.saveMetadata();
}

// 画像脏标记:删楼级联删卷后置 true,下次任意落盘重建画像(避免幽灵滞留)
function isPortraitDirty() {
  return !!(SillyTavern.getContext().chatMetadata || {})
    .grudge_portrait_dirty;
}
export async function markPortraitDirty(v = true) {
  const context = SillyTavern.getContext();
  if (!context.chatMetadata) return;
  context.chatMetadata.grudge_portrait_dirty = v;
  if (typeof context.saveMetadata === "function") await context.saveMetadata();
}

// ---------------------------------------------------------------------------
// L1:卷封存 —— 一卷写满,把该卷切片压成一条卷摘要(一次归纳)
// ---------------------------------------------------------------------------
async function sealVolume(volumeNum, settings) {
  const vol = await getVolumeSliceData(volumeNum, settings.volume_size);
  if (!vol || !vol.content) {
    console.log(`[记恶 Volume] 卷 #${volumeNum} 无切片可封存,跳过`);
    return false;
  }

  let playerName = "";
  try {
    playerName = getContextData()?.userName || "";
  } catch {
    playerName = "";
  }
  const messages = buildVolumeMessages({
    slices: vol.content,
    maxChars: Math.round(settings.max_chars / 2),
    userName: playerName,
  });

  const result = await generateText(messages, "llm");
  if (!result || typeof result !== "string" || result.trim().length < 30) {
    console.warn(`[记恶 Volume] 卷 #${volumeNum} 模型返回过短/空,放弃`);
    reportIncident("reflection_volume", "模型返回过短或为空", String(result ?? "").slice(0, 2000), { volume: volumeNum });
    return false;
  }
  // 结构门:卷摘要不分节,但拒答文本通常很短或含明显拒答词;长度+无拒答即可
  if (/我无法|我不能|抱歉|cannot|unable to/i.test(result.slice(0, 40))) {
    console.warn(`[记恶 Volume] 卷 #${volumeNum} 疑似拒答,放弃:`, result.slice(0, 80));
    reportIncident("reflection_volume", "疑似拒答", result.slice(0, 2000), { volume: volumeNum });
    return false;
  }

  await upsertVolumeEntry(volumeNum, result.trim(), vol.covers, vol.storyDates);
  await pruneVolumeResidency(settings.keep_resident_volumes);

  // 🆕 audit 修(#12):卷摘要向量化 —— 否则熄灯卷从注入与检索两侧同时消失,
  // "仍可被检索"是假承诺。uniqueId=vol_N(与切片 id 方案不冲突),tags 带
  // Important(吃 imp_life 回响)。常驻卷由 getResidentVolumeIds 并入排除集
  // 防双份;卷被回滚删除时由 rollback 卷级联同步删向量。失败不阻塞封存。
  try {
    // 与切片同轴的叙事时间(读 metadata 缓存,不 import summary_logic 防加深循环依赖)。
    // 二次审查修:兼容旧版 ISO 字符串缓存;彻底拿不到时传显式 0(后端已约定
    // 0=按最老处理),绝不传 null(null 会被后端 safeTimestamp 换成墙钟)。
    let volTimestamp = 0;
    try {
      const raw = SillyTavern.getContext().chatMetadata?.grudge_narrative_time;
      let t = Number(raw);
      if ((!Number.isFinite(t) || t <= 0) && typeof raw === "string") {
        t = new Date(raw).getTime(); // legacy ISO 字符串形态
      }
      if (Number.isFinite(t) && t > 0) volTimestamp = t;
    } catch {}
    const volRes = await insertMemory(
      result.trim(),
      ["Volume", "Important"],
      volTimestamp,
      null, // collectionId 空 → insertMemory 内部重定向到当前智能库 id
      null,
      `vol_${volumeNum}`,
      null,
    );
    if (volRes && volRes.success === true) {
      console.log(`[记恶 Volume] 卷 #${volumeNum} 摘要已向量化(vol_${volumeNum})`);
    } else {
      console.warn(`[记恶 Volume] 卷 #${volumeNum} 向量化失败(不影响封存):`, volRes?.error);
    }
  } catch (ve) {
    console.warn(`[记恶 Volume] 卷 #${volumeNum} 向量化异常(不影响封存):`, ve);
  }

  console.log(`[记恶 Volume] ✅ 卷 #${volumeNum} 已封存(${result.length} 字)`);
  return true;
}

// ---------------------------------------------------------------------------
// L_top:全局画像 —— 吃【卷摘要集】,纯函数投影,可重建。
// 2026-11-18:人物画像改成"读了行为之后判定特征",卷级记录太瘦读不出人,所以再带上最近一卷的切片。
// ---------------------------------------------------------------------------
async function rebuildPortrait(settings) {
  const volumes = await getAllVolumeContents();
  if (!volumes.length) {
    console.log("[记恶 Reflection] 无卷摘要,画像跳过");
    return false;
  }
  const { charName, userName } = getContextData();

  // 最近一卷的切片:取不到就只用卷级记录(不影响画像生成)
  let recentSlices = "";
  try {
    const last = getLastSealedVolume();
    if (last > 0) {
      const vol = await getVolumeSliceData(last, settings.volume_size);
      recentSlices = vol?.content || "";
    }
  } catch (e) {
    console.warn("[记恶 Reflection] 读取最近一卷切片失败,画像只用卷级记录:", e);
  }

  const messages = buildPortraitMessages({
    volumes,
    recentSlices,
    userName,
    charName,
    maxChars: settings.max_chars,
    perCharacter: settings.portrait_per_character,
  });

  const result = await generateText(messages, "llm");
  if (!result || typeof result !== "string" || result.trim().length < 50) {
    console.warn("[记恶 Reflection] 画像模型返回过短/空,放弃(画像保持原状)");
    reportIncident("reflection_portrait", "模型返回过短或为空", String(result ?? "").slice(0, 2000), { volumes: volumes.length });
    return false;
  }
  if (!PORTRAIT_SECTIONS.some((m) => result.includes(m))) {
    console.warn(
      "[记恶 Reflection] 画像输出无分节标记(疑似拒答/跑题),放弃,画像保持原状:",
      result.slice(0, 120),
    );
    reportIncident("reflection_portrait", "输出没有分节标记", result.slice(0, 2000), { volumes: volumes.length });
    return false;
  }

  // 【角色认知】节首的固定说明由代码插入,不让模型写(一字不差;本节没有条目时不插)
  await updateReflectionEntry(`[长期画像 | 综合 ${volumes.length} 卷]\n${insertCognitionNote(result.trim())}`);
  await markPortraitDirty(false);
  console.log(`[记恶 Reflection] ✅ 画像已重建(综合 ${volumes.length} 卷,${result.length} 字)`);
  if (window.toastr) window.toastr.success("人物画像已更新", "记恶");
  return true;
}

// ---------------------------------------------------------------------------
// 对外入口:总结批次落盘后调用(failsafe 包装,串行先卷后画像)
// ---------------------------------------------------------------------------
let _consolidationRunning = false;

export async function maybeRunMemoryConsolidation(currentBatchId) {
  try {
    const settings = getReflectionSettings();
    if (!settings.enabled) return;
    if (_consolidationRunning) return;
    _consolidationRunning = true;

    const vs = settings.volume_size || 4;
    // 当前批所属卷;只有"上一卷"完全写满(currentBatchId 进入新卷的首批)才封存上一卷
    const currentVol = Math.ceil(currentBatchId / vs);
    const lastSealed = getLastSealedVolume();

    let changed = false;
    // 封存所有"已写满但未封存"的卷(currentVol 仍在进行中,只封 < currentVol 的)
    for (let v = lastSealed + 1; v < currentVol; v++) {
      const ok = await sealVolume(v, settings);
      if (ok) {
        await saveLastSealedVolume(v);
        changed = true;
      } else {
        break; // 某卷封存失败,停在此处,下次重试(不跳号)
      }
    }

    // 画像重建:有新卷封存,或删楼标了脏 → 重建(纯函数投影,可随时重算)
    if (changed || isPortraitDirty()) {
      await rebuildPortrait(settings);
    } else {
      console.log(
        `[记恶 Consolidation] 卷进度 ${currentVol - 1}/${currentVol}(进行中),无新卷封存,画像不动`,
      );
    }

    // 🆕 封卷是低频大里程碑 → 顺手存一份记忆快照(自动版本链,失败不阻塞)
    if (changed) await saveGrudgeSnapshot(`vol${getLastSealedVolume()}`);
  } catch (e) {
    console.warn("[记恶 Consolidation] 失败(不影响总结主流程):", e);
  } finally {
    _consolidationRunning = false;
  }
}

// ---------------------------------------------------------------------------
// 🆕 audit 修(#2 幽灵画像):删楼回滚删卷后的画像处理。
// 旧行为只 markPortraitDirty(true),但重建唯一入口在下一个总结批次落盘后
// (可能 30+ 楼之后);若回滚删光全部卷,rebuildPortrait 因无卷提前 return,
// 永远走不到清脏/更新条目 —— 被废弃时间线的画像持续每轮常驻注入。
// 本入口由 rollbackSummariesIfNeeded 卷级联分支调用:
//   - 尚有存活卷 → 立即用存活卷重建(失败保持脏标记,下次批次重试)
//   - 全部删光 → 清空并禁用画像条目,清脏(新时间线封出新卷时自然重建)
// ---------------------------------------------------------------------------
export async function handleVolumeRollback() {
  // 二次审查修(M6 配套):持 consolidation 锁跑,防与批次落盘后的
  // maybeRunMemoryConsolidation 并发重建画像(双 LLM 调用 + 后写覆盖)
  if (_consolidationRunning) {
    try {
      await markPortraitDirty(true);
    } catch {}
    return;
  }
  _consolidationRunning = true;
  try {
    const volumes = await getAllVolumeContents();
    if (!volumes.length) {
      await updateReflectionEntry("");
      await markPortraitDirty(false);
      console.log(
        "[记恶 Reflection] 卷已全部回滚,画像条目已清空禁用(待新卷封存后重建)",
      );
      return;
    }
    await markPortraitDirty(true);
    const settings = getReflectionSettings();
    const ok = await rebuildPortrait(settings);
    if (!ok) {
      console.warn(
        "[记恶 Reflection] 回滚后画像立即重建失败,保持脏标记待下次批次重试",
      );
    }
  } catch (e) {
    console.warn("[记恶 Reflection] 卷回滚画像处理失败:", e);
    try {
      await markPortraitDirty(true);
    } catch {}
  } finally {
    _consolidationRunning = false;
  }
}

// 🆕 二次审查修(m8/m9):定点重封某一卷。手动重生成旧批次后只重封受影响的卷:
// - 不回退标量封存指针(指针回退会让 consolidation 把中间无辜卷也重封一遍,
//   白烧 LLM 且非确定性生成导致内容无谓漂移)
// - 不依赖封卷循环(水位=卷末批的边界情形下循环为空,目标卷永不重封)
// sealVolume 现读该卷全部切片重新压缩,天然幂等。
export async function resealVolume(volumeNum) {
  if (!volumeNum || volumeNum < 1) return false;
  if (_consolidationRunning) {
    try {
      await markPortraitDirty(true);
    } catch {}
    return false;
  }
  _consolidationRunning = true;
  try {
    const settings = getReflectionSettings();
    if (!settings.enabled) return false;
    const ok = await sealVolume(volumeNum, settings);
    // 卷内容已变(或待变),画像必须重建 —— 标脏交给下一次 consolidation
    await markPortraitDirty(true);
    if (ok) console.log(`[记恶 Volume] ♻️ 卷 #${volumeNum} 已定点重封`);
    return ok;
  } catch (e) {
    console.warn(`[记恶 Volume] 卷 #${volumeNum} 定点重封失败:`, e);
    try {
      await markPortraitDirty(true);
    } catch {}
    return false;
  } finally {
    _consolidationRunning = false;
  }
}

// 按当前规则把本聊天已封存的卷逐卷重写,再重建画像(提示词规则改了以后,让已有内容跟上;面板按钮调用)。
// 持 consolidation 锁,与批次落盘后的自动整合互斥。某一卷重写失败不动它原来的内容,继续下一卷。
// 返回 {ok, reason?, volumes, total, portrait}
export async function regenerateVolumesAndPortrait() {
  if (_consolidationRunning) return { ok: false, reason: "busy" };
  _consolidationRunning = true;
  try {
    const settings = getReflectionSettings();
    if (!settings.enabled) return { ok: false, reason: "disabled" };
    const total = getLastSealedVolume();
    if (total < 1) return { ok: false, reason: "no_volume" };
    let volumes = 0;
    for (let v = 1; v <= total; v++) {
      if (await sealVolume(v, settings)) volumes++;
    }
    const portrait = await rebuildPortrait(settings);
    if (!portrait) await markPortraitDirty(true);
    console.log(`[记恶 Reflection] ♻️ 按当前规则重写:卷 ${volumes}/${total},画像${portrait ? "已重建" : "未重建"}`);
    return { ok: volumes > 0 || portrait, reason: volumes > 0 || portrait ? null : "all_failed", volumes, total, portrait };
  } catch (e) {
    console.warn("[记恶 Reflection] 按当前规则重写失败:", e);
    reportIncident("reflection_regenerate", "重写过程出错", String(e?.stack || e).slice(0, 2000), null);
    return { ok: false, reason: String(e?.message ?? e) };
  } finally {
    _consolidationRunning = false;
  }
}

// 向后兼容别名(summary_logic 旧调用名;新名见上)
export const maybeRunReflection = maybeRunMemoryConsolidation;
