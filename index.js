// 引入各个页面的管理器
import { initApiSettings } from "./scripts/api.js";
import { initStatusSettings, refreshStatusPanel } from "./scripts/status.js";
import {
  initSummarySettings,
  updateStatusInputs,
  refreshAutomationUI,
} from "./scripts/summary.js";
import {
  runSummarizationTask,
  getIsSummarizing,
  getSummarySettings,
  rollbackSummariesIfNeeded,
  saveSummaryProgress,
  alignHiddenToWatermark,
} from "./scripts/summary_logic.js";
import { initRagSettings, clearLastRetrievalResult } from "./scripts/rag.js";
import {
  handleRecallTag,
  resetRecallTurn,
  isHandlingRecall,
} from "./scripts/recall.js";
import {
  insertMemory,
  queryDual,
  setSwipeState,
} from "./scripts/rag_logic.js";
// @ts-ignore
import { initKnowledgeSettings } from "./scripts/knowledge.js";
import { initBm25Settings } from "./scripts/bm25.js";
import { initInterceptor } from "./scripts/interceptor.js";
import {
  clearRagEntry,
  clearKnowledgeEntry,
  syncRagSettingsToWorldbook,
  remapSummariesByFingerprint,
} from "./scripts/worldbook_api.js";
import {
  getStatusSettings,
  handleStatusUpdate,
  cancelStatusTimer,
  initStatusMacro,
  handleGreetingSwipe,
  checkInitialGreetingStatus,
  checkReplyIntegrity,
  syncStatusToWorldBook,
  alignSwipeVariablesOnDelete,
} from "./scripts/status_logic.js";
// v7 与面板的新导出(runner/commit 实例、写入闸门、忙碌查询等)按名从命名空间取:缺了哪个只当 v6 处理,
// 不会因为链接期找不到导出而让整个记恶加载失败
import * as statusLogic from "./scripts/status_logic.js";
// 以下是 D0 一 6 列出的纯模块(v6 兼容补丁也要用,无顶层副作用),静态加载;runner、commit、meta、
// 面板、设置界面与启用扫描一律按需动态加载
import {
  recordGenerationStart,
  recordAfterCommands,
  recordGenerationEnd,
  recordGenerationStop,
  clearOnChatChange,
  getGenerationCtx,
  getGoalGateCtx,
  readRegenCapture,
  MAIN_GEN_MAX_MS,
  NO_AFTER_COMMANDS_MS,
} from "./scripts/gen_lifecycle.js";
import {
  pauseCountdown,
  resumeCountdown,
  cancelCountdown,
  relocateCountdown,
  getCountdownState,
  getSkippedAt,
} from "./scripts/status_countdown.js";
import {
  classifySlot,
  readOwnSnapshot,
  readSeed,
  varsAt,
  currentSwipeId,
  slotBody,
  slotSendDate,
  hasBusiness,
  floorFingerprint,
  findLineageBase,
} from "./scripts/v7/lineage.js";
import { carriableOverlayCount, decodePathKey, getAt, itemRefs } from "./scripts/v7/paths.js";
import { cleanUserText, effectiveLength, GOAL_ROOT } from "./scripts/recent_goals.js";
import { projectMain } from "./scripts/status_project.js";
import {
  resolvePipeline as resolveCardPipeline,
  getActiveModules as readActiveModules,
} from "./scripts/status_v7_settings.js";
import { initToolsSettings } from "./scripts/tools.js";
import { initGraphSettings } from "./scripts/graph.js";
import { maybeAdoptBranch, isBranchUndecided } from "./scripts/branch_adopt.js";
import {
  escapeHtml,
  isMasterEnabled,
  hashText,
  normalizeFloorBody,
  reportIncident,
  reportIncidentMerged,
  toStatusView,
} from "./scripts/utils.js";
import { sweepGrudgeEntriesForMaster, restoreMasterSnapshotIfAny } from "./scripts/worldbook_api.js";
// 主控制面板(2026-11-28 重做):外壳、总览、记忆检索页的附加块、公共组件
import {
  PANEL_ID,
  buildShellHtml,
  bindShell,
  openPanel,
  closePanel,
  isPanelOpen,
  setMasterSwitchView,
  refreshBrandContext,
  refreshNavDots,
} from "./scripts/mainpanel/shell.js";
import { initOverview, refreshOverviewIfVisible } from "./scripts/mainpanel/overview.js";
import { initRetrievalExtras } from "./scripts/mainpanel/retrieval_extras.js";
import { anyModalOpen, confirm as gmConfirm, toast as gmToast } from "./scripts/mainpanel/kit.js";

(function () {
  // 1. 外壳 HTML 由 scripts/mainpanel/shell.js 的 buildShellHtml() 生成(顶栏、左侧导航、8 个页面容器)

  // ===== v7 与面板接线(D0 三 乙 10、D5 五、D5 七、D5 十二)=====
  // runner、commit、floor_io、写入闸门都由 status_logic.js 创建一次后导出,这里只按名取用;
  // 取不到(v7 内核没加载成功)时一律按 v6 行为走,不挂面板,不写种子

  // reportIncidentMerged 的窗口取无穷大即"会话内一次"
  const SESSION_ONCE_MS = Infinity;
  const TEN_MIN_MS = 10 * 60 * 1000;
  const GHOST_KILL_WINDOW_MS = 30 * 60 * 1000;
  // 用户楼零容忍:这三份都只可能是提示词模板克隆来的(评审 R4-H9)
  const USER_FLOOR_PURGE_KEYS = ["grudge_data", "grudge_brief", "grudge_seed"];
  // 压缩与缓存断点插件在最后一个聊天用户楼末尾追加的魔法串前缀(Input 断点;值可在该插件设置里改,前缀不变)
  const CACHE_MAGIC_PREFIX = "GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_";

  // 用户楼的消息变量里有没有要净化的键。nonEmptyData 沿用原判据:该处只把非空的 grudge_data 当脏数据
  function userFloorDirty(vars, { nonEmptyData = false } = {}) {
    if (!vars || typeof vars !== "object") return false;
    const d = vars.grudge_data;
    const dataDirty = nonEmptyData
      ? !!d && typeof d === "object" && Object.keys(d).length > 0
      : !!d;
    return dataDirty || vars.grudge_brief !== undefined || vars.grudge_seed !== undefined;
  }

  function purgeUserFloorKeys(vars) {
    for (const k of USER_FLOOR_PURGE_KEYS) delete vars[k];
    return vars;
  }

  // 两个队列里不属于当前聊天的条目丢弃(指令 resolve(false))、清 GC 待写与 armed(D0 三 甲 25、D5 六 2):
  // 队列在 status_logic 里,由它的 onStatusChatChanged 执行
  function dropForeignQueuedUpdates() {
    try {
      slFn("onStatusChatChanged")?.();
    } catch (e) {
      console.warn("[记恶] 切聊天时清理同步队列失败:", e);
    }
  }

  function stCtx() {
    try {
      return SillyTavern.getContext();
    } catch (e) {
      return null;
    }
  }

  function chatIdOf(c) {
    if (!c) return null;
    try {
      return c.chatId ?? c.getCurrentChatId?.() ?? null;
    } catch (e) {
      return null;
    }
  }

  function isPlainObj(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  function slFn(name) {
    return typeof statusLogic[name] === "function" ? statusLogic[name] : undefined;
  }

  // 本卡管线:与抽取同一口径(status_logic.resolveStatusPipeline);它还没导出时按 status_v7_settings 读
  function currentPipeline() {
    try {
      const f = slFn("resolveStatusPipeline");
      return (f ? f() : resolveCardPipeline()) === "v7" ? "v7" : "v6";
    } catch (e) {
      return "v6";
    }
  }

  function activeModulesNow() {
    try {
      const f = slFn("getActiveModules");
      const v = f ? f() : readActiveModules();
      return Array.isArray(v) ? v : [];
    } catch (e) {
      return [];
    }
  }

  function statusFeatureOn() {
    try {
      return !!getStatusSettings()?.status_enabled;
    } catch (e) {
      return false;
    }
  }

  // 格归属判定的清洗口径与配置指纹,与 runner、commit、floor_io、面板同一写法(实现期修订七 9):
  // 口径不同会让 lineage 的判定缓存互相顶掉。优先用 status_logic 给出的同一份
  function clsOpts() {
    try {
      const shared = slFn("statusClsOpts")?.();
      if (isPlainObj(shared)) return shared;
    } catch (e) {
      /* 退回本地拼法 */
    }
    const opts = {};
    const sbf = slFn("statusBodyFor");
    if (sbf) opts.bodyOf = (text, idx) => sbf(idx)(text);
    try {
      const k = slFn("getStatusBodyKey")?.();
      if (typeof k === "string" && k) opts.bodyKey = `cfg:${k}`;
    } catch (e) {
      /* 取不到指纹就不带,判定照常 */
    }
    return opts;
  }

  function floorIoNow() {
    try {
      const io = slFn("getFloorIo")?.();
      return io && typeof io === "object" ? io : null;
    } catch (e) {
      return null;
    }
  }

  // 生成被停止时的非破坏性清理(D5 五 3、8):只删最新 AI 楼当前格判定为克隆的数据与无效概览;
  // 续写的楼一律不删 grudge_data
  function clearClonedLatest(keepData) {
    try {
      const c = stCtx();
      const chat = Array.isArray(c?.chat) ? c.chat : [];
      const idx = chat.length - 1;
      const m = chat[idx];
      if (!m || m.is_user === true) return;
      floorIoNow()?.clearClonedSlot({ msgId: idx, swipeId: currentSwipeId(m), keepData: !!keepData });
    } catch (e) {
      console.warn("[记恶] 克隆数据清理失败:", e);
    }
  }

  // armed 令牌(D5 七 1):主生成结束到 handleStatusUpdate 开出倒计时、占锁或开始执行之间,写入闸门把
  // 这段也算"抽取中"。令牌存放与交接在 status_logic(handleStatusUpdate 交接后自己清);这里只在入口
  // 置真,在出口按令牌收尾——只清自己那一枚,下一次生成的令牌不被这次的收尾清掉
  function armStatusForGeneration() {
    try {
      return slFn("armStatusSync")?.() ?? null;
    } catch (e) {
      return null;
    }
  }

  function releaseStatusArmed(token) {
    if (token === null || token === undefined) return;
    try {
      slFn("disarmStatusSync")?.(token);
    } catch (e) {
      /* 硬超时 15 秒兜底 */
    }
  }

  // 右划生成窗口里推迟的保存:生成结束、停止、切 swipe 时提前补存一次(实现期修订四 4;不调也有轮询兜底)
  function flushDeferredSaveSoon() {
    try {
      const p = floorIoNow()?.flushDeferredSave?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {
      /* 补存失败有轮询兜底 */
    }
  }

  // 取 v7 提交口实例后执行;实例加载失败时 status_logic 已上报 v7_load,这里静默跳过
  function withV7Commit(fn) {
    let p;
    try {
      p = slFn("getV7Commit")?.();
    } catch (e) {
      return;
    }
    if (!p || typeof p.then !== "function") return;
    p.then((commit) => {
      if (commit) fn(commit);
    }).catch((e) => console.warn("[记恶] v7 提交口不可用:", e));
  }

  // meta.js 只在 v7 分支用(楼级 id 的分配),不进 v6 的静态加载面
  let metaModP = null;
  function loadMetaModule() {
    if (!metaModP) {
      metaModP = import("./scripts/v7/meta.js").catch((e) => {
        metaModP = null;
        reportIncidentMerged("v7_load", "index|meta", TEN_MIN_MS, "meta_load", String(e?.stack || e).slice(0, 2000), {
          pipeline: "v7",
        });
        return null;
      });
    }
    return metaModP;
  }

  // 锁定路径在来源格的值(种子的 lock_vals,{<锁键>: {found, v}}):新格血统重算以前一楼为底座,锁只挡模型
  // 改写,不记下来源格锁住的值,新回复首抽就会把它冻结成前一楼的值。引擎首抽时按它换上(与重提取本楼时
  // 以本楼现值为准同一规则);只记被锁路径的值,不含来源格其余业务数据。
  // 来源格最后一次是 v6 写的($meta.pipeline 为 v6):v6 不认锁,现值未必是锁住时的值,返回 null 不带 lock_vals,
  // 新格退回以血统底座为准(与引擎重提取本楼时 current 来源的口径一致)
  function captureLockValues(grudgeData, locks) {
    if (isPlainObj(grudgeData) && isPlainObj(grudgeData.$meta) && grudgeData.$meta.pipeline === "v6") return null;
    const out = {};
    if (!isPlainObj(locks)) return out;
    const view = toStatusView(isPlainObj(grudgeData) ? grudgeData : {}) ?? {};
    for (const k of Object.keys(locks)) {
      const dec = decodePathKey(k);
      if (dec.entityOp || !dec.segs.length) continue;
      if (dec.item) {
        if (dec.item.kind !== "t") continue;
        const list = getAt(view, dec.segs.slice(0, dec.item.atSeg + 1));
        const at =
          list.found && Array.isArray(list.value)
            ? itemRefs(list.value).findIndex((r) => r.ref === String(dec.item.id))
            : -1;
        out[k] = at >= 0 ? { found: true, v: structuredClone(list.value[at]) } : { found: false };
        continue;
      }
      const g = getAt(view, dec.segs);
      out[k] = g.found && g.value !== undefined ? { found: true, v: structuredClone(g.value) } : { found: false };
    }
    return out;
  }

  // regenerate 开始时同步读出旧楼当前格的锁、覆盖层副本、锁定值与身份(酒馆在事件之后才删旧楼,D5 七 6)
  function captureRegenFor(chat, idx) {
    const opts = clsOpts();
    const cap = readRegenCapture(chat, idx, { classify: (c, i, s) => classifySlot(c, i, s, opts) });
    if (cap && isPlainObj(cap.locks) && Object.keys(cap.locks).length) {
      try {
        const vals = captureLockValues(varsAt(chat[idx], cap.swipeId)?.grudge_data, cap.locks);
        if (vals) cap.lock_vals = vals;
      } catch (e) {
        /* 取不到锁定值时新楼退回按底座值,锁照样继承 */
      }
    }
    return cap;
  }

  // 主槽是否仍是未失效的 started(同 gen_lifecycle 的失效口径:10 分钟,或收不到 after_commands 超过 3 秒)。
  // 不只看 isMainGenerationActive:主生成组装期间结束的 quiet 会清掉 body.dataset.generating
  function mainGenerationLive(now = Date.now()) {
    const ctx = getGenerationCtx();
    if (!ctx || ctx.phase !== "started") return false;
    const age = now - ctx.ts;
    if (age > MAIN_GEN_MAX_MS) return false;
    return ctx.afterCommands || age <= NO_AFTER_COMMANDS_MS;
  }

  // 本次结束的生成类型:ctx 缺失、不是本聊天、超过 10 分钟、槽匹配给出 unknown 时一律按 unknown(D5 五 3)
  function effectiveEndType(endInfo, chatId, now) {
    const ctx = endInfo?.ctx;
    if (!endInfo || endInfo.unknown || !ctx) return "unknown";
    if ((ctx.chatId ?? null) !== (chatId ?? null)) return "unknown";
    if (now - ctx.ts > TEN_MIN_MS) return "unknown";
    return ctx.type || "unknown";
  }

  // 该楼是否在主槽 ctx 的目标范围内(与 isFloorGenerating 同口径)
  function mainTargetCovers(ctx, idx) {
    if (!ctx) return false;
    switch (ctx.type) {
      case "regenerate":
        return Number.isInteger(ctx.targetIdx) && idx >= ctx.targetIdx;
      case "swipe":
      case "continue":
        return idx === ctx.targetIdx;
      default:
        return Number.isInteger(ctx.targetFrom) && idx >= ctx.targetFrom;
    }
  }

  // 斩杀诊断(D5 五 2):进入清除分支前,无论管线都记一笔;同一聊天同一类型 30 分钟合并
  function reportGhostDiag({ chat, chatId, target, type, slotKind, pipeline }) {
    try {
      const m = chat?.[target];
      const sw = currentSwipeId(m);
      const ad = varsAt(m, sw)?.grudge_data;
      if (!ad) return;
      const meta = isPlainObj(ad) && isPlainObj(ad.$meta) ? ad.$meta : null;
      let cls = null;
      try {
        cls = classifySlot(chat, target, sw, clsOpts()).kind;
      } catch (e) {
        cls = "error";
      }
      const rawNow = hashText(normalizeFloorBody(slotBody(m, sw)));
      reportIncidentMerged(
        "status_ghost_kill",
        `${chatId ?? ""}|${type}`,
        GHOST_KILL_WINDOW_MS,
        pipeline === "v7" ? "v7_clone_check" : "v6_ghost_kill",
        "",
        {
          msg_id: target,
          type,
          slot: slotKind,
          target,
          swipe: sw,
          hasBusiness: hasBusiness(ad),
          hasMeta: !!meta,
          cls,
          rawHashMatch: typeof meta?.raw_hash === "string" ? meta.raw_hash === rawNow : null,
          pipeline,
        },
      );
    } catch (e) {
      /* 诊断失败不影响斩杀流程 */
    }
  }

  // 种子只要写进内存就够接下来的抽取读到;保存留给 floor_io 在后台完成,不拖住生成结束回调
  function settleSoon(p, chatId, kind) {
    const guarded = Promise.resolve(p).catch((e) => {
      reportIncidentMerged("status_write", `${chatId ?? ""}|seed_${kind}`, TEN_MIN_MS, "种子写入出错", String(e?.stack || e).slice(0, 2000), {
        pipeline: "v7",
        kind,
      });
      return null;
    });
    return Promise.race([guarded, new Promise((r) => setTimeout(r, 0))]);
  }

  // swipe 的真正来源格(附录第 17 条):开始时记下的下标那一格 send_date 对得上就是它;对不上(有扩展用
  // forceSwipeId 开新格,下标挪了)按开始时记下的 send_date 在其余各格里找唯一的一格;找不到返回 -1
  function swipeOriginSlot(m, slot, mainCtx) {
    const n = Array.isArray(m?.swipes) ? m.swipes.length : 0;
    const recorded = mainCtx?.originSwipeId;
    const want = mainCtx?.originSwipeSendDate;
    const sameDate = (k) => String(want ?? "") === String(slotSendDate(m, k) ?? "");
    if (Number.isInteger(recorded) && recorded >= 0 && recorded < n && recorded !== slot && sameDate(recorded)) return recorded;
    if (want === null || want === undefined || String(want) === "") return -1;
    const hits = [];
    for (let k = 0; k < n; k++) if (k !== slot && sameDate(k)) hits.push(k);
    return hits.length === 1 ? hits[0] : -1;
  }

  // swipe 种子(D5 五 5,实现期修订七 7):锁与覆盖层从来源格读,不读当前格。来源格认不出时不继承锁,
  // 也不留来源格的覆盖层副本与正文哈希(之后"带入"按正文哈希找格,会把别的回复的手改带进来),在 origin 里记一笔
  async function writeSwipeSeed(io, chat, chatId, target, slot, mainCtx) {
    const m = chat[target];
    if (!Number.isInteger(mainCtx?.originSwipeId) || !Array.isArray(m?.swipes)) return;
    const opts = clsOpts();
    if (readOwnSnapshot(chat, target, slot, opts) || readSeed(chat, target, slot)) return;
    const meta = await loadMetaModule();
    if (!meta) return;
    const from = swipeOriginSlot(m, slot, mainCtx);
    const found = from >= 0;
    const ocls = found ? classifySlot(chat, target, from, opts) : null;
    const trusted = !!ocls && ocls.kind === "own" && ocls.trustedV7 === true && !!ocls.uid;
    const oMeta = trusted ? varsAt(m, from)?.grudge_data?.$meta : null;
    const overlay = isPlainObj(oMeta?.overlay) ? oMeta.overlay : {};
    const rev = Number.isInteger(oMeta?.rev) ? oMeta.rev : null;
    const at = new Date().toISOString();
    const origin = found
      ? {
          from_floor_uid: trusted ? ocls.uid : null,
          from_swipe: from,
          from_send_date: slotSendDate(m, from) || null,
          from_raw_hash: hashText(normalizeFloorBody(slotBody(m, from))),
          from_rev: rev,
          // 删除标记的 "#add:" 条目不算可带入的手改(实现期修订三 2)
          overlay_count: carriableOverlayCount(overlay),
          overlay_copy: structuredClone(overlay),
          at,
        }
      : {
          from_floor_uid: null,
          from_swipe: null,
          from_send_date: mainCtx.originSwipeSendDate || null,
          from_raw_hash: null,
          from_rev: null,
          overlay_count: 0,
          overlay_copy: {},
          at,
          note: "来源回复核对不符,未继承锁与手改",
        };
    if (found && from !== mainCtx.originSwipeId) origin.note = "来源回复的位置已变,按发送时间认定";
    const seed = {
      v: 2,
      pipeline: "v7",
      kind: "swipe",
      // 同一楼各 swipe 共用楼级 id:原格可信就用它,否则按分配顺序取(D5 八 4)
      floor_uid: trusted ? ocls.uid : meta.allocateFloorUid(chat, target, slot, opts).uid,
      rev: rev ?? 0,
      locks: isPlainObj(oMeta?.locks) ? structuredClone(oMeta.locks) : {},
      origin,
      at,
    };
    if (Object.keys(seed.locks).length) {
      const vals = captureLockValues(varsAt(m, from)?.grudge_data, seed.locks);
      if (vals) seed.lock_vals = vals;
    }
    await settleSoon(
      io.writeSeed({ msgId: target, swipeId: slot, expect: { chatId, msgRef: m }, seed, reason: "swipe_seed" }),
      chatId,
      "swipe",
    );
  }

  // regenerate 种子:锁与覆盖层副本取自 generation_started 时读出的旧楼(regenCapture),新楼另发楼级 id
  async function writeRegenSeed(io, chat, chatId, target, slot, cap) {
    const m = chat[target];
    const opts = clsOpts();
    if (readOwnSnapshot(chat, target, slot, opts) || readSeed(chat, target, slot)) return;
    const meta = await loadMetaModule();
    if (!meta) return;
    const at = new Date().toISOString();
    const seed = {
      v: 2,
      pipeline: "v7",
      kind: "regenerate",
      floor_uid: meta.newFloorUid(),
      rev: 0,
      locks: isPlainObj(cap.locks) ? structuredClone(cap.locks) : {},
      origin: {
        from_floor_uid: cap.floor_uid ?? null,
        from_swipe: Number.isInteger(cap.swipeId) ? cap.swipeId : null,
        from_send_date: cap.send_date ?? null,
        from_raw_hash: cap.raw_hash ?? null,
        from_rev: Number.isInteger(cap.rev) ? cap.rev : null,
        overlay_count: Number.isFinite(cap.overlay_count) ? cap.overlay_count : 0,
        overlay_copy: isPlainObj(cap.overlay_copy) ? structuredClone(cap.overlay_copy) : {},
        at: cap.at ?? at,
      },
      at,
    };
    if (isPlainObj(cap.lock_vals) && Object.keys(seed.locks).length) seed.lock_vals = structuredClone(cap.lock_vals);
    await settleSoon(
      io.writeSeed({ msgId: target, swipeId: slot, expect: { chatId, msgRef: m }, seed, reason: "swipe_seed" }),
      chatId,
      "regenerate",
    );
  }

  // 幽灵斩杀的 v7 分支(D5 五 5):不做破坏性删除。只清判定为克隆的数据与无效概览(续写一律不删
  // grudge_data),swipe 与 regenerate 写种子;返回是否需要重抽:目标格没有自有快照,或自有快照的
  // raw_hash 与当前正文不同
  async function v7GenerationEnded(type, mainCtx, target) {
    const c = stCtx();
    const chat = Array.isArray(c?.chat) ? c.chat : null;
    const chatId = chatIdOf(c);
    const m = chat?.[target];
    if (!m || m.is_user === true) return false;
    const slot = currentSwipeId(m);
    // 目标不在这次主生成的范围内:只做克隆清理与重抽判断
    const t = type !== "unknown" && !mainTargetCovers(mainCtx, target) ? "unknown" : type;
    const io = floorIoNow();
    if (io) {
      try {
        io.clearClonedSlot({ msgId: target, swipeId: slot, keepData: t === "continue" });
      } catch (e) {
        reportIncidentMerged("status_write", `${chatId ?? ""}|ghost_v7`, TEN_MIN_MS, "克隆清理出错", String(e?.stack || e).slice(0, 2000), {
          pipeline: "v7",
          type: t,
        });
      }
      try {
        if (t === "swipe") await writeSwipeSeed(io, chat, chatId, target, slot, mainCtx);
        else if (t === "regenerate" && mainCtx?.regenCapture) {
          await writeRegenSeed(io, chat, chatId, target, slot, mainCtx.regenCapture);
        }
      } catch (e) {
        reportIncidentMerged("status_write", `${chatId ?? ""}|seed_${t}`, TEN_MIN_MS, "种子写入出错", String(e?.stack || e).slice(0, 2000), {
          pipeline: "v7",
          type: t,
        });
      }
    }
    // 期间切了聊天或楼被换掉:不交接抽取
    const c2 = stCtx();
    if (chatIdOf(c2) !== chatId || c2?.chat?.[target] !== m) return false;
    const sw = currentSwipeId(m);
    const own = readOwnSnapshot(c2.chat, target, sw, clsOpts());
    if (!own) return true;
    return own.meta?.raw_hash !== hashText(normalizeFloorBody(slotBody(m, sw)));
  }

  // 同一楼的补抽兜底在窗口内只做一次,这一楼窗口内抽取失败过(副 API 出错、守门不过等)也不做:频繁发起
  // 旁路生成的扩展会让同一楼反复请求副 API、反复弹倒计时;v6 的空更新楼同样只补一次
  const SIDE_FALLBACK_WINDOW_MS = 30 * 60 * 1000;
  const sideFallbackAt = new Map(); // `${chatId}|${楼指纹}` → 补抽时刻

  async function floorFailedRecently(chatId, fp, now) {
    if (currentPipeline() !== "v7") return false;
    try {
      const runner = await slFn("getV7Runner")?.();
      const list = runner?.getRecentFailures?.(chatId);
      // stale 是正文或回复在请求期间变了,不算这一楼抽不出来
      return (
        Array.isArray(list) &&
        list.some((f) => f?.floorFp === fp && f.result !== "stale" && now - (Number(f.ts) || 0) < SIDE_FALLBACK_WINDOW_MS)
      );
    } catch (e) {
      return false;
    }
  }

  // 旁路生成(quiet、impersonate)结束后的补抽兜底(D5 五 3,评审 R2-M3、R3-F4):最新 AI 楼没有自有快照、
  // 没有倒计时、不在排队与运行中、不是用户跳过的楼、没有主生成在进行,且状态功能开时才交给 handleStatusUpdate
  async function sideEndFallback() {
    try {
      const probe = () => {
        if (!statusFeatureOn()) return null;
        const c = stCtx();
        const chat = Array.isArray(c?.chat) ? c.chat : [];
        const idx = chat.length - 1;
        const m = chat[idx];
        if (!m || m.is_user === true) return null;
        const sw = currentSwipeId(m);
        const opts = clsOpts();
        if (readOwnSnapshot(chat, idx, sw, opts)) return null;
        if (getCountdownState().active) return null;
        const busy = slFn("getStatusBusyInfo")?.();
        if (busy && (busy.locked || busy.running || (Array.isArray(busy.queued) && busy.queued.length))) return null;
        const fp = floorFingerprint(chat, idx, sw, opts);
        if (getSkippedAt(fp)) return null;
        if (mainGenerationLive()) return null;
        const chatId = chatIdOf(c);
        return { chatId, fp, key: `${chatId ?? ""}|${fp}` };
      };
      const first = probe();
      if (!first) return;
      const now = Date.now();
      for (const [k, t] of sideFallbackAt) if (now - t >= SIDE_FALLBACK_WINDOW_MS) sideFallbackAt.delete(k);
      if (sideFallbackAt.has(first.key)) return;
      if (await floorFailedRecently(first.chatId, first.fp, now)) return;
      // 取 runner 期间情况可能变了(主生成开始、别处已经开出倒计时):同步条件再查一遍,且须仍是同一楼
      const again = probe();
      if (!again || again.key !== first.key || sideFallbackAt.has(again.key)) return;
      sideFallbackAt.set(again.key, now);
      console.log("[记恶] 后台生成结束,最新 AI 楼还没有状态,补一次同步。");
      Promise.resolve(handleStatusUpdate()).catch((e) => console.error("[记恶] 补抽失败:", e));
    } catch (e) {
      console.warn("[记恶] 旁路生成后的补抽检查出错:", e);
    }
  }

  function contentText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
        .join("\n");
    }
    return "";
  }

  // 最后一个聊天用户楼(未隐藏)的清洗原文前 200 字,用来在提示词里认出它
  function lastChatUserProbe(chat) {
    for (let k = chat.length - 1; k >= 0; k--) {
      const m = chat[k];
      if (!m || m.is_user !== true || m.is_system === true) continue;
      return [...cleanUserText(m.mes).trim()].slice(0, 200).join("");
    }
    return "";
  }

  // 宏位置检测(D5 十二 1,方案三(八)):展开之前在 GENERATE_AFTER_DATA 上只读地看一眼,
  // {{GRUDGE_BASE_STATUS}} 排在最后一个聊天用户楼(Input 缓存断点)之前时告警一次——每轮都变的状态
  // 落在断点之前,断点前的缓存前缀就每轮失效。定位不到用户楼只记诊断。同步、只读、出错不影响生成
  function checkMacroPosition(eventData, dryRun) {
    try {
      // 受总开关与状态功能约束(D11 五):状态功能关着时不提示
      if (dryRun === true || !isMasterEnabled() || !statusFeatureOn()) return;
      const prompt = eventData?.prompt;
      if (!Array.isArray(prompt) || !prompt.length) return;
      const texts = prompt.map((msg) => contentText(msg?.content));
      const i = texts.findIndex((t) => t.includes("{{GRUDGE_BASE_STATUS"));
      if (i < 0) return;
      const c = stCtx();
      const chat = Array.isArray(c?.chat) ? c.chat : [];
      const chatId = chatIdOf(c) ?? "";
      const probe = lastChatUserProbe(chat);
      let j = -1;
      if (probe) {
        for (let k = texts.length - 1; k >= 0; k--) {
          if (texts[k].includes(probe)) {
            j = k;
            break;
          }
        }
      }
      // 正文被正则或宏改过认不出时,认带断点魔法串的最后一条(Input 断点就打在最后一个聊天用户楼上)
      if (j < 0) {
        for (let k = texts.length - 1; k >= 0; k--) {
          if (texts[k].includes(CACHE_MAGIC_PREFIX)) {
            j = k;
            break;
          }
        }
      }
      if (j < 0) {
        reportIncidentMerged("status_macro_position", `${chatId}|unlocated`, SESSION_ONCE_MS, "unlocated", "", {
          macro_at: i,
          messages: texts.length,
        });
        return;
      }
      if (i < j) {
        const first = reportIncidentMerged("status_macro_position", chatId, SESSION_ONCE_MS, "before_last_user", "", {
          macro_at: i,
          user_at: j,
          messages: texts.length,
        });
        if (first && window.toastr) {
          toastr.warning(
            "状态宏 {{GRUDGE_BASE_STATUS}} 排在最后一条用户消息之前,每轮状态变化会让它之后的提示词缓存失效。建议在预设里把状态条目移到聊天记录之后。",
            "记恶",
          );
        }
      }
    } catch (e) {
      /* 只读检测,出错不影响生成 */
    }
  }

  // 出站泄漏自检(D5 十二 3,规格一(六)12):近期目标生效时,本次没放行的行的行键与目标原文
  // (不少于 4 字的才查)出现在出站消息里就上报。取数与主模型宏同一口径(status_project.projectMain),只报不改
  function checkGoalLeak(generateData) {
    try {
      if (!isMasterEnabled() || !statusFeatureOn()) return;
      const active = activeModulesNow();
      if (!active.includes(GOAL_ROOT)) return;
      const messages = generateData?.messages;
      if (!Array.isArray(messages) || !messages.length) return;
      const c = stCtx();
      const chat = Array.isArray(c?.chat) ? c.chat : [];
      const chatId = chatIdOf(c);
      const base = findLineageBase(chat, chat.length - 1, clsOpts());
      if (base.idx < 0) return;
      const rows = toStatusView(base.data)?.[GOAL_ROOT];
      if (!isPlainObj(rows) || !Object.keys(rows).length) return;
      const proj = projectMain(base.data, {
        audience: "main",
        pipeline: "v7",
        activeModules: active,
        chat,
        chatId,
        baseIdx: base.idx,
        gateCtx: getGoalGateCtx(chatId, Date.now()),
      });
      const injected = new Set(proj?.modules?.[GOAL_ROOT]?.keys ?? []);
      const outbound = messages.map((msg) => contentText(msg?.content)).join("\n");
      for (const [key, row] of Object.entries(rows)) {
        if (injected.has(key)) continue;
        for (const [field, text] of [
          ["行键", key],
          ["目标", typeof row?.目标 === "string" ? row.目标 : ""],
        ]) {
          const s = String(text ?? "").trim();
          if (effectiveLength(s) < 4 || !outbound.includes(s)) continue;
          reportIncidentMerged("goal_leak", `${chatId ?? ""}|${key}`, SESSION_ONCE_MS, "outbound", "", {
            key,
            field,
            pipeline: "v7",
          });
          break;
        }
      }
    } catch (e) {
      /* 只读自检,出错不影响请求 */
    }
  }

  // 近期目标启用扫描复查(D6 三 3):切聊天后重查原始变量读取,发现就警告并上报;不改用户的预设与角色卡
  async function recheckGoalScan(chatId) {
    try {
      // 受总开关与状态功能约束(D11 五;总开关已由调用处判过)
      if (!statusFeatureOn() || !activeModulesNow().includes(GOAL_ROOT)) return;
      const gs = await import("./scripts/goal_scan.js");
      const sources = await gs.collectScanSources();
      const same = (v) => String(v ?? "") === String(chatId ?? "");
      // 取材期间又切了聊天:旧聊天的结果不报到新聊天上
      if (!same(chatIdOf(stCtx()))) return;
      const { rawReads } = gs.scanForGoalLeaks((sources || []).filter((s) => same(s?.chatId)));
      if (!rawReads.length) return;
      const where = [...new Set(rawReads.map((r) => r.where))];
      const firstTime = reportIncidentMerged("goal_leak", `${chatId ?? ""}|raw_read`, SESSION_ONCE_MS, "raw_read", "", {
        count: rawReads.length,
        where: where.slice(0, 20),
      });
      // 同一聊天本次打开网页只提示一次(以前每次切进来都弹)。
      // 酒馆的 toastr 已开 escapeHtml(script.js 的 toastr.options),这里再转义会把 & 与尖括号显示成实体码
      if (firstTime && window.toastr) {
        toastr.warning(
          `发现 ${rawReads.length} 处按原始变量读取 grudge_data 的宏或模板(${where.slice(0, 3).join("、")}${where.length > 3 ? " 等" : ""}),近期目标可能经它们漏给主模型。位置清单见「状态追踪 › 附加记录 › 近期目标」。`,
          "记恶",
        );
      }
    } catch (e) {
      console.warn("[记恶] 近期目标启用扫描复查失败:", e);
    }
  }

  // 卡升级提示(D8 四 1):非阻塞 toastr 与状态页签横幅,向导按需加载
  function promptCardUpgrade() {
    import("./scripts/status_upgrade.js")
      .then((m) =>
        m.checkUpgradePrompt?.({
          getStatusBusyInfo: slFn("getStatusBusyInfo"),
          getV7Runner: slFn("getV7Runner"),
          refreshStatusTab: () => {
            initStatusSettings();
            refreshStatusPanel();
          },
        }),
      )
      .catch((e) =>
        reportIncidentMerged("v7_load", "index|status_upgrade", TEN_MIN_MS, "upgrade_load", String(e?.stack || e).slice(0, 2000), {}),
      );
  }

  // 生成生命周期的流式探针(setGenerationProbe)与倒计时读聊天的口径(configureCountdown)、倒计时被用户
  // 取消后刷新状态面板(onCancel)都由 status_logic.js 在模块加载时接好(实现期修订七 2),这里不重复接,
  // 免得两处口径互相覆盖

  // 正文尾面板(D7,D0 一 6):initPlugin 之后动态加载,失败只上报、不挂面板,不影响其他功能
  async function loadPanelHost() {
    try {
      const [host, edit] = await Promise.all([
        import("./scripts/panel/panel_host.js"),
        import("./scripts/panel/panel_edit.js").catch((e) => {
          reportIncidentMerged("v7_load", "panel|edit", TEN_MIN_MS, "panel_edit_load", String(e?.stack || e).slice(0, 2000), {});
          return null;
        }),
      ]);
      // 面板的编辑会话登记进 getStatusBusyInfo().editing,与 YAML 编辑器同一张表(实现期修订七 8)
      edit?.configurePanelEdit?.({
        registerEditing: slFn("registerEditing"),
        unregisterEditing: slFn("unregisterEditing"),
      });
      const deps = {
        statusLogic,
        isFloorWriteBlocked: slFn("isFloorWriteBlocked"),
        getBusyInfo: slFn("getStatusBusyInfo"),
        getStatusBodyKey: slFn("getStatusBodyKey"),
        triggerManualSync: slFn("triggerManualSync"),
        getRunner: slFn("getV7Runner"),
        getCommit: slFn("getV7Commit"),
      };
      const sbf = slFn("statusBodyFor");
      if (sbf) deps.bodyOf = (text, idx) => sbf(idx)(text);
      const io = floorIoNow();
      if (io) deps.floorIo = io;
      for (const k of Object.keys(deps)) if (deps[k] === undefined) delete deps[k];
      host.initPanelHost(deps);
      // 接线自检:缺哪项,面板的哪块功能就静默不工作,记一笔供排查
      const wiring = host.panelHostWiring?.() ?? {};
      const missing = Object.keys(wiring).filter((k) => !wiring[k]);
      if (missing.length) {
        console.warn("[记恶面板] 接线不全:", missing.join(", "));
        reportIncidentMerged("v7_load", "panel|wiring", SESSION_ONCE_MS, "panel_wiring_incomplete", "", { missing });
      }
    } catch (e) {
      console.warn("[记恶面板] 加载失败,本次不挂面板:", e);
      reportIncident("v7_load", "panel_host_load", String(e?.stack || e).slice(0, 2000), { stage: "index" });
    }
  }

  // 这次打开网页后有没有提示过"已就绪"(以前每次切聊天都弹)
  let readyToastShown = false;

  // 打开改名前格式的聊天时提示一次去跑迁移脚本(按数据格式认,不写旧名):
  // 楼层正文里状态宏的前缀不是 GRUDGE、楼层变量里有别的前缀的状态快照、聊天元数据里有别的前缀的记恶键
  const warnedOldFormat = new Set();
  const META_SUFFIX_RE = /^([a-z]+)_(rag_active_files|narrative_time|last_sealed_volume|kb_recent_keys|last_summarized_index|kb_active_files|branch_adopted)$/;
  function looksLikeOldFormatChat() {
    try {
      const ctx = SillyTavern.getContext();
      const meta = ctx.chatMetadata || {};
      for (const k of Object.keys(meta)) {
        const m = k.match(META_SUFFIX_RE);
        if (m && m[1] !== "grudge") return true;
      }
      const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
      for (let i = chat.length - 1, seen = 0; i >= 0 && seen < 40; i--, seen++) {
        const msg = chat[i];
        if (!msg || msg.is_user) continue;
        const mm = String(msg.mes || "").match(/\{\{\s*([A-Z]+)_STATUS::\d+/);
        if (mm && mm[1] !== "GRUDGE") return true;
        const sw = msg.swipe_id ?? 0;
        const vars = Array.isArray(msg.variables) ? msg.variables[sw] : null;
        if (vars && typeof vars === "object") {
          for (const k of Object.keys(vars)) {
            if (k !== "grudge_data" && /^[a-z]+_data$/.test(k) && vars[k]?.$meta?.floor_uid) return true;
          }
        }
      }
      // 设置里还有别的前缀的整套记恶设置(整份设置没迁移)
      const ext = ctx.extensionSettings || {};
      for (const k of Object.keys(ext)) {
        if (k !== "grudge_memory_system" && /^[a-z]+_memory_system$/.test(k) && ext[k] && typeof ext[k] === "object" && ext[k].status && ext[k].rag) return true;
      }
    } catch (e) {
      /* 检查失败就不提示 */
    }
    return false;
  }
  function warnIfOldFormatChat(chatId) {
    if (!chatId || warnedOldFormat.has(chatId)) return;
    setTimeout(() => {
      if (!looksLikeOldFormatChat()) return;
      warnedOldFormat.add(chatId);
      gmToast(
        "warning",
        "这个聊天还是改名前的旧格式,记恶读不到里面的状态、总结进度等数据。关掉酒馆,运行扩展目录下 tools/migrate-from-anima/ 里的迁移脚本(用法见 README)后再打开。",
      );
    }, 1500);
  }

  // 清掉浏览器里别的前缀留下的"状态模型坏回复"调试记录(本插件现在只用 grudge_ 开头的那条)
  function cleanupForeignDebugKeys() {
    try {
      const drop = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && /_last_bad_status_raw$/.test(k) && !k.startsWith("grudge_")) drop.push(k);
      }
      drop.forEach((k) => localStorage.removeItem(k));
    } catch (e) {
      /* 浏览器不让读写就算了 */
    }
  }

  // 2. 注入 HTML 并初始化各模块
  function initPlugin() {
    if (document.getElementById(PANEL_ID)) return;
    // 样式:style.css 顶部 @import 了 styles/ 下的面板样式,不用这里加载
    document.body.insertAdjacentHTML("beforeend", buildShellHtml());

    bindShell();
    bindGlobalEvents();

    // 🔴 总开关初始态
    setMasterSwitchView(isMasterEnabled());

    initApiSettings();
    initStatusSettings();
    initSummarySettings();
    initRagSettings();
    initKnowledgeSettings();
    initBm25Settings();
    initInterceptor();
    initStatusMacro();
    initToolsSettings();
    initGraphSettings();
    initRetrievalExtras();
    initOverview();
    cleanupForeignDebugKeys();

    window["grudgeTest"] = {
      insert: insertMemory,
      query: queryDual,
    };
    console.log("[记恶] RAG 测试工具已挂载，请输入 window.grudgeTest 查看");
    console.log("[记恶] Plugin initialized successfully.");
  }

  // 3. 全局事件绑定
  function bindGlobalEvents() {
    // 🔴 总开关:写设置 → 扫掠当前聊天的注入条目(关=禁用+快照,开=按快照恢复)
    $(document).on("change", "#grudge-master-switch", async function () {
      const on = $(this).prop("checked");
      try {
        const ctx = SillyTavern.getContext();
        const root = (ctx.extensionSettings.grudge_memory_system =
          ctx.extensionSettings.grudge_memory_system || {});
        root.master_enabled = on;
        if (typeof ctx.saveSettingsDebounced === "function")
          ctx.saveSettingsDebounced();
        setMasterSwitchView(on);
        // 面板据此移除或重建全部宿主,编辑会话经 closeEditor 收尾(D5 七 3)
        window.dispatchEvent(
          new CustomEvent("grudge:master_changed", { detail: { on } }),
        );
        const n = await sweepGrudgeEntriesForMaster(!on);
        if (window.toastr) {
          if (on)
            toastr.success(
              `记恶已开启:本聊天恢复了 ${n} 个记恶条目。建议重新打开当前聊天,让全部功能就位。`,
              "记恶",
            );
          else
            toastr.warning(
              `记恶已暂停:记忆检索、剧情总结、状态更新、删楼时退回总结、分支收养、图谱整理都停了;本聊天停用了 ${n} 个记恶条目。`,
              "记恶",
            );
        }
        refreshNavDots();
      } catch (e) {
        console.warn("[记恶 总开关] 切换处理失败:", e);
      }
    });

    let isGreetingSyncPending = false;

    // Esc 关面板(有弹窗开着时 Esc 先关弹窗;有未保存改动时先问)
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !isPanelOpen() || anyModalOpen()) return;
      closePanel();
    });

    const context = SillyTavern.getContext();
    if (context && context.eventSource) {
      // 🟢 1. 确保 debounceTimer 定义在这一层，让下面所有事件都能访问到
      let debounceTimer = null;
      let isGenerationActive = false;
      let preSwipeContent = null;
      const triggerAutomationCheck = (source, customDelay = 1000) => {
        const settings = getSummarySettings();
        if (!settings || !settings.auto_run) return;
        // 分支聊天还没决定怎么处理(还挂在父聊天的世界书上):不自动总结,免得写进父聊天的书
        if (isBranchUndecided()) return;

        // 🟢 2. 新增：如果正在生成中，直接无视所有渲染事件！
        // 这样即便 user_message_rendered 晚于 generation_started 触发，也会被这里拦截
        if (isGenerationActive) {
          console.log(
            `[记恶] 🔒 生成进行中，忽略来自 ${source} 的自动化请求。`,
          );
          return;
        }

        if (getIsSummarizing()) {
          // console.log(`[记恶] Ignored ${source}: Task already running.`);
          return;
        }

        if (debounceTimer) clearTimeout(debounceTimer);

        debounceTimer = setTimeout(() => {
          console.log(
            `[记恶] Triggering automation check from ${source} (Delay: ${customDelay}ms)...`,
          );
          runSummarizationTask();
        }, customDelay);
      };

      // --- 聊天切换事件 ---
      // 上一次看到的聊天 id:酒馆助手会用同一个 id 再发一次 chat_id_changed,那不算切聊天
      let lastSeenChatId;
      context.eventSource.on("chat_id_changed", async (chatId) => {
        // 以下几项是旧聊天的收尾,不受总开关约束(D5 六 2、实现期修订七 2):倒计时、生成槽位、
        // 预览令牌、排队的同步都属于旧聊天,留着会在新聊天里按旧楼号触发
        const switched = (chatId ?? null) !== (lastSeenChatId ?? null);
        lastSeenChatId = chatId ?? null;
        if (switched) {
          try {
            // 旧聊天的倒计时整个取消,旁路暂停随它一起清掉,不必逐个恢复
            clearOnChatChange();
            cancelCountdown({ silent: true, reason: "chat_changed" });
          } catch (e) {
            console.warn("[记恶] 切聊天时清理倒计时与生成槽位失败:", e);
          }
          dropForeignQueuedUpdates();
          withV7Commit((commit) => commit.onChatChanged?.());
        }
        // 🔴 总开关:关闭时跳过全部初始化,只确保这个聊天的注入条目也被禁用
        // (换聊天打开的书里可能还有 enabled 的旧条目)
        refreshBrandContext();
        if (!isMasterEnabled()) {
          console.log("[记恶] 总开关关闭,跳过聊天初始化(仅扫掠禁用注入条目)");
          sweepGrudgeEntriesForMaster(true).catch(() => {});
          refreshOverviewIfVisible();
          return;
        }
        console.log("[记恶] Chat Changed to:", chatId || "None (Closed)");
        if (chatId && switched) {
          // 总开关关着时打开过这本书、停用了里面的记恶条目:现在开着,按记录恢复(没有记录什么都不做)
          restoreMasterSnapshotIfAny().catch(() => {});
          warnIfOldFormatChat(chatId);
        }
        // audit 修(#9 跨聊天污染):删楼防抖定时器还挂着就切聊天,会让 remap/rollback
        // 在【新聊天】世界书上跑指纹平移+改总结水位,污染无辜聊天。切聊天先清掉它。
        if (window._grudgeRollbackTimer) {
          clearTimeout(window._grudgeRollbackTimer);
          window._grudgeRollbackTimer = null;
        }
        isGreetingSyncPending = true;
        // 1. 既然聊天变了（无论是换人还是关闭），RAG 缓存和配置必须“全量刷新”
        try {
          await clearRagEntry();
          await clearKnowledgeEntry();
        } catch (e) {
          console.warn(
            "[记恶] Failed to clear Worldbook entries on chat change:",
            e,
          );
        }

        clearLastRetrievalResult();
        initRagSettings();

        if (chatId) {
          // 以前这里会在角色卡上没有配置时,不提示地往卡里写默认状态提示词、校准提示词、检索策略和美化模板。
          // 2026-11-28 起不写:卡上没有时,各模块直接用代码里的默认值(status_logic.getStatusSettings /
          // getGCSettings、rag_logic.getEffectiveSettings);你在面板里点"保存到本卡"才写卡。
          // v6 卡的升级提示(不阻塞),近期目标生效时复查原始变量读取
          promptCardUpgrade();
          recheckGoalScan(chatId);

          try {
            // 这里不传参，让它按默认逻辑读取 (有卡读卡，没卡读全局)
            await syncStatusToWorldBook();
            console.log("[记恶] 状态注入条目已同步");
          } catch (e) {
            console.warn("[记恶] 状态注入同步失败:", e);
          }
          try {
            // 自动将目前的聊天总结/知识库条目设置应用到当前聊天世界书
            await syncRagSettingsToWorldbook();
            console.log("[记恶] RAG与知识库注入配置已自动同步至世界书");
          } catch (e) {
            console.warn("[记恶] RAG注入同步失败:", e);
          }
          if (!readyToastShown) {
            readyToastShown = true;
            toastr.success("记恶已就绪", "记恶");
          }
        }
        refreshOverviewIfVisible();

        // 2. 延时刷新 UI 与 初始状态检查 (维持原有状态变量逻辑)
        let attempts = 0;
        const maxAttempts = 10;

        const initCheckInterval = setInterval(() => {
          attempts++;

          if (attempts === 1) {
            initStatusSettings();
            updateStatusInputs();
            refreshStatusPanel();
            refreshAutomationUI();
          }

          if (!chatId) {
            clearInterval(initCheckInterval);
            return;
          }

          const isReady = checkInitialGreetingStatus();

          if (isReady || attempts >= maxAttempts) {
            clearInterval(initCheckInterval);
          }
        }, 500);

        if (chatId) {
          // 🌿 分支收养检测(2026-07):ST 分支会继承父线的书绑定/水位/隐藏标记,
          // 造成分支失忆+带着未来指针。详见 scripts/branch_adopt.js。
          // 审查修:收养未定(main_chat 存在且本聊天无完结标记)时不排开场
          // 自动总结 —— confirm 阻塞期间定时器到期会抢总结锁,让收养的回滚
          // 被静默跳过;总结由收养完成后的下一条消息自然触发,不缺席。
          // 复核修:必须现读 getContext() —— 外层 context 是初始化时的快照,
          // 切聊后其 chatMetadata 指向陈旧聊天,adoptPending 判定会失效
          const metaNow = SillyTavern.getContext().chatMetadata || {};
          const adoptFlag = metaNow.grudge_branch_adopted;
          const adoptSettled =
            adoptFlag &&
            adoptFlag.chat === chatId &&
            adoptFlag.mode !== "in_progress";
          const adoptPending = !!metaNow.main_chat && !adoptSettled;
          setTimeout(() => {
            maybeAdoptBranch().catch((e) =>
              console.warn("[记恶 分支收养] 检测异常:", e),
            );
          }, 1200);
          if (!adoptPending) {
            setTimeout(() => runSummarizationTask(), 2000);
          } else {
            console.log("[记恶] 分支收养待定,本次跳过开场自动总结");
          }
        }
      });

      context.eventSource.on("chat_deleted", async (chatName) => {
        if (!chatName) return;
        console.log(`[记恶] 监听到聊天删除: ${chatName}`);

        try {
          // 1. 获取当前所有世界书名称
          // 根据 d.ts，这是一个同步函数，返回 string[]
          const allWorldbooks = window.TavernHelper.getWorldbookNames();

          // 2. 检查是否存在同名世界书
          // 你的逻辑是：默认情况下插件生成的世界书名称 = 聊天文件名称
          if (allWorldbooks.includes(chatName)) {
            // 3. 问要不要一并删掉同名世界书(删了不能恢复)
            const shouldDelete = await gmConfirm({
              title: "一并删除这个聊天的记忆?",
              items: [
                `聊天「${chatName}」已经删除;还有一本同名的世界书,里面是这个聊天的总结、状态等记恶数据`,
                "点「删除世界书」会把这本世界书删掉,不能恢复",
                "点「保留」什么都不动,以后可以在酒馆的世界书页面手动删",
              ],
              okText: "删除世界书",
              cancelText: "保留",
            });

            if (shouldDelete) {
              // 4. 调用接口删除世界书
              // 根据 d.ts，这是一个 Promise，返回 boolean
              const success =
                await window.TavernHelper.deleteWorldbook(chatName);

              if (success) {
                toastr.success(`已自动删除关联世界书: ${chatName}`);
                console.log(`[记恶] 关联世界书已删除: ${chatName}`);
              } else {
                toastr.warning(
                  `删除世界书失败，可能文件已被占用或不存在: ${chatName}`,
                );
              }
            } else {
              console.log("[记恶] 用户取消删除关联世界书。");
            }
          } else {
            console.log(
              `[记恶] 未找到名为 "${chatName}" 的同名世界书，跳过删除流程。`,
            );
          }
        } catch (e) {
          console.error("[记恶] 处理聊天删除事件时出错:", e);
        }
        setTimeout(() => {
          // 1. 获取当前屏幕上的消息
          const msgs = window.TavernHelper.getChatMessages(0); // 只看第0层

          // 2. 检查是否为“刚创建的聊天”状态 (只有1条消息，且是AI发的，且是第0层)
          if (msgs && msgs.length === 1 && !msgs[0].is_user) {
            console.log(
              "[记恶] ♻️ 检测到聊天删除后的新窗口，强制执行开场白同步...",
            );

            // 3. 既然是强制触发，我们手动管理一下锁 (虽然 handleGreetingSwipe 内部有去重，但为了保险)
            isGreetingSyncPending = false; // 关锁，防止触发 render 监听器的死循环

            // 4. 直接执行同步
            handleGreetingSwipe(true);
          }
        }, 800); // 稍微延时一点，确保 ST 的 UI 切换动作完全结束
      });

      // --- 用户消息上屏 ---
      context.eventSource.on("user_message_rendered", async (messageId) => {
        if (!isMasterEnabled()) return; // 🔴 总开关
        // audit 修(#8):resetRecallTurn 只清一个 Set,与总结零冲突,必须在总结锁
        // 守卫【之前】执行——否则锁窗内的 user 消息跳过重置,下轮同词补读被静默去重丢弃
        resetRecallTurn(); // 🆕 新一轮:清空补读去重集
        if (getIsSummarizing()) return;
        // 🔥【新增】: 零容忍清洗。User 楼层绝对不允许持有 grudge_data。
        // 哪怕是 ST 核心或其他插件写进去的，只要是 User，一律删。
        try {
          const targetId = messageId || -1;
          let latestId = targetId;
          const msgs = window.TavernHelper.getChatMessages(-1);
          if (msgs && msgs.length) {
            latestId = msgs[0].message_id;
          }

          // 如果该消息距离最新消息超过 5 层，直接视为历史消息，跳过繁重的变量检查
          if (latestId - targetId > 5) {
            // 仅触发自动化检查（带防抖），跳过清洗逻辑
            triggerAutomationCheck("user_message_rendered (history)", 2500);
            return;
          }

          const vars = window.TavernHelper.getVariables({
            type: "message",
            message_id: targetId,
          });

          if (userFloorDirty(vars)) {
            console.warn(
              `[记恶] 🧹 发现 User 楼层(#${targetId}) 被非法注入变量，正在执行【瞬杀】...`,
            );
            // 概览与种子一并删(评审 R4-H9)
            const clean = purgeUserFloorKeys({ ...vars });

            await window.TavernHelper.replaceVariables(clean, {
              type: "message",
              message_id: targetId,
            });

            // 🔥【新增】: 杀完之后，告诉 UI 赶紧刷新，不要显示脏数据了
            window.dispatchEvent(
              new CustomEvent("grudge:status_updated", {
                detail: { msgId: targetId, reason: "user_cleanup" },
              }),
            );

            console.log("[记恶] ✅ User 楼层已净化并通知 UI 刷新。");
          }
        } catch (e) {
          console.warn("[记恶] User净化失败:", e);
        }

        // ... 原有的 triggerAutomationCheck 代码保持不变 ...
        triggerAutomationCheck("user_message_rendered", 2500);
      });

      let statusDebounceTimer = null;

      // --- AI 消息上屏 ---
      context.eventSource.on("character_message_rendered", (messageId) => {
        if (!isMasterEnabled()) return; // 🔴 总开关
        // audit 修(#8):总结锁窗内渲染的回复不能把 recall 静默吞掉(半截回复会
        // 永久定格且无重试)。锁着就延迟重试,等锁释放后补跑;上限 ~3 分钟。
        // 二次审查修(M2/m2):重试触发时校验上下文——聊天没切走、该楼仍是最新楼
        // (continue 语义是"续写最后一楼",世界变了就放弃,顶多损失一次补读);
        // 补读锁被别的楼占着就继续等,不撞锁被吞。
        if (getIsSummarizing()) {
          const queuedChatId = context.chatId;
          let recallRetry = 0;
          const retryRecall = () => {
            if (getIsSummarizing() || isHandlingRecall()) {
              if (++recallRetry < 90) setTimeout(retryRecall, 2000);
              return;
            }
            try {
              const nowCtx = SillyTavern.getContext();
              if (nowCtx.chatId !== queuedChatId) {
                console.log(
                  "[记恶 Recall] 排队期间聊天已切换,放弃补跑(防跨聊天误写)",
                );
                return;
              }
              const latest = window.TavernHelper.getChatMessages(-1);
              const latestId =
                latest && latest[0] ? latest[0].message_id : -1;
              if (Number(latestId) !== Number(messageId)) {
                console.log(
                  `[记恶 Recall] 排队期间楼层已推进(#${messageId} 已非最新楼 #${latestId}),放弃补跑`,
                );
                return;
              }
            } catch {
              return;
            }
            console.log(
              `[记恶 Recall] 总结锁已释放,补跑楼层 #${messageId} 的补读检测`,
            );
            handleRecallTag(messageId);
          };
          setTimeout(retryRecall, 2000);
          return;
        }
        triggerAutomationCheck("character_message_rendered", 1000);
        // 🆕 主动补读:主模型回复里写 <recall>查询</recall> → 检索补读 + 续写
        handleRecallTag(messageId);
        if (Number(messageId) === 0 && isGreetingSyncPending) {
          console.log("[记恶] 🟢 捕获到开场白渲染，且处于待同步状态...");

          let attempt = 0;
          const maxAttempts = 20;

          const trySyncGreeting = () => {
            // 如果在重试过程中，锁被外部关闭了（比如用户切走了），则停止
            if (!isGreetingSyncPending) return;

            attempt++;

            const charData = window.TavernHelper.getCharData("current");
            const layer0 = window.TavernHelper.getChatMessages(0);

            if (
              charData &&
              charData.name &&
              layer0 &&
              layer0.length > 0 &&
              layer0[0].message
            ) {
              console.log(`[记恶] ✅ 核心数据就绪，执行初始同步！`);

              // 🛑【关键】: 立即关锁！防止后续的 UI 刷新再次触发此逻辑
              isGreetingSyncPending = false;

              // 执行同步
              handleGreetingSwipe(true);
            } else {
              if (attempt < maxAttempts) {
                setTimeout(trySyncGreeting, 250);
              } else {
                console.warn("[记恶] ❌ 初始化同步超时，放弃。");
                // 超时也关锁，避免无意义的资源消耗
                isGreetingSyncPending = false;
              }
            }
          };

          setTimeout(trySyncGreeting, 200);
        }
      });

      let wasGenerationStopped = false;

      context.eventSource.on("generation_started", async (type, arg1, arg2) => {
        // 第一行(总开关判断之前):dry 判定挪到最前,记生成生命周期(D5 七 6)。旁路生成(quiet、
        // impersonate)进旁路槽,不覆盖主槽;regenerate 在 v7 卡上同步读出将被删掉的旧楼的锁与覆盖层
        const isDryRun = arg1 === true || arg2 === true;
        let genStart = null;
        try {
          const c0 = stCtx();
          genStart = recordGenerationStart(
            type,
            isPlainObj(arg1) ? arg1 : null,
            isDryRun,
            c0?.chat,
            chatIdOf(c0),
            currentPipeline() === "v7" ? { captureRegen: captureRegenFor } : {},
          );
        } catch (e) {
          console.warn("[记恶] 生成生命周期记录失败:", e);
        }
        if (!isMasterEnabled()) return; // 🔴 总开关
        console.log("[记恶 Debug] Generation Started Type:", type);
        // dry run 只组装提示词:不碰 swipe 状态、preSwipeContent 与 swipe 备份(修 A3 R3)
        if (isDryRun) {
          return;
        }
        const sideGen = genStart?.slot === "side";
        // 与进行中的主生成并行的旁路生成(主生成组装提示词期间发起的 quiet 等):检索的重绘状态、swipe 失败检测
        // 与"生成中"标记都属于那次主生成,这里不动(修 A3 R3 的 quiet 一半)。没有主生成时照旧,
        // impersonate 单独进行时检索照常注入,结束时要照常清理
        const sideDuringMain = sideGen && mainGenerationLive();

        // 🟢 [新增] 核心逻辑：设置 RAG 的重绘状态
        // 只要 type 是 "swipe"，我们就标记为 true
        if (typeof setSwipeState === "function" && !sideDuringMain) {
          const isSwipe = type === "swipe";
          setSwipeState(isSwipe);
        }

        if (type === "swipe") {
          const msgs = window.TavernHelper.getChatMessages(-1);
          if (msgs && msgs.length > 0) {
            preSwipeContent = msgs[0].message;

            // 🟢 v2.4 swipe 状态隔离:擦掉当前 message 的 grudge_data,
            // 让 MVU 回去拿前一条消息的状态作为干净基线
            // 避免重 roll 时新 swipe 在旧 swipe 的状态上叠加污染
            // v7 卡不做这份备份:新格的克隆数据在生成结束时按格归属判定清理,锁由种子带过去(D5 四 W11)
            if (currentPipeline() !== "v7") {
              try {
                const targetMsgId = msgs[0].message_id;
                const curVars = window.TavernHelper.getVariables({
                  type: "message",
                  message_id: targetMsgId,
                });
                if (curVars && curVars.grudge_data) {
                  const backup = JSON.parse(JSON.stringify(curVars.grudge_data));
                  const newVars = { ...curVars, _grudge_pre_swipe_backup: backup };
                  delete newVars.grudge_data;
                  await window.TavernHelper.replaceVariables(newVars, {
                    type: "message",
                    message_id: targetMsgId,
                  });
                  console.log(
                    `[记恶] 🔄 swipe 状态隔离:已备份并清空 message #${targetMsgId} 的 grudge_data`,
                  );
                }
              } catch (e) {
                console.warn("[记恶] swipe 状态隔离失败:", e);
              }
            }
          }
          setTimeout(() => {
            refreshStatusPanel();
          }, 50);
        } else if (!sideDuringMain) {
          // 如果是普通生成，重置该变量
          preSwipeContent = null;
        }

        if (!sideDuringMain) isGenerationActive = true;

        try {
          const msgs = window.TavernHelper.getChatMessages(-1);
          if (msgs && msgs.length > 0) {
            const userMsg = msgs[0];

            // 再次确认是 User
            const isUser =
              userMsg.is_user ||
              userMsg.role === "user" ||
              String(userMsg.name).toLowerCase() === "you";

            if (isUser) {
              const vars = window.TavernHelper.getVariables({
                type: "message",
                message_id: userMsg.message_id,
              });

              // 只要有 grudge_data，不管是不是一样的，直接删;概览与种子一并删(评审 R4-H9)
              if (userFloorDirty(vars)) {
                console.warn(
                  `[记恶] 🛑 发现 User 楼层(#${userMsg.message_id}) 携带脏数据，强制清除！`,
                );
                const cleanVars = purgeUserFloorKeys({ ...vars });

                // 注意：这里虽然在事件里用 await 可能阻塞不了 ST 核心，但值得一试
                await window.TavernHelper.replaceVariables(cleanVars, {
                  type: "message",
                  message_id: userMsg.message_id,
                });
                window.dispatchEvent(
                  new CustomEvent("grudge:status_updated", {
                    detail: {
                      msgId: userMsg.message_id,
                      reason: "pre_gen_cleanup",
                    },
                  }),
                );
              }
            }
          }
        } catch (e) {
          console.warn("[记恶] 净化逻辑异常:", e);
        }

        console.log("[记恶] 🔒 生成开始，锁定自动化触发器。");
        if (debounceTimer) {
          console.log("[记恶] 🚨 生成开始，强制取消挂起的自动化检查定时器。");
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }

        if (swipeCheckTimer) {
          console.log(
            "[记恶] 检测到真实生成 (Regenerate)，取消开场白状态注入。",
          );
          clearTimeout(swipeCheckTimer);
          swipeCheckTimer = null;
        }
        // B. 有效生成开始：重置中断状态
        wasGenerationStopped = false;

        // C. 旁路生成(quiet、impersonate)只暂停上一轮的倒计时,它结束或停止时恢复(D5 七 5);
        //    主生成照旧取消
        if (sideGen && genStart?.ctx) {
          console.log("[记恶] ⏸ 后台生成开始,倒计时暂停到它结束。");
          pauseCountdown(`gen_side:${genStart.ctx.seq}`);
        } else {
          console.log("[记恶] 🚨 检测到新请求，重置状态标志并取消倒计时。");
          cancelStatusTimer(true);
        }
      });

      // GENERATION_AFTER_COMMANDS:只给主槽置位;斜杠命令中止的生成收不到它(A3 R13)。
      // 只记录,放在总开关判断之前也没有副作用
      context.eventSource.on(
        context.eventTypes?.GENERATION_AFTER_COMMANDS || "GENERATION_AFTER_COMMANDS",
        (type, opts, dryRun) => {
          try {
            recordAfterCommands(type, opts, dryRun);
          } catch (e) {
            console.warn("[记恶] 生成生命周期记录失败:", e);
          }
        },
      );

      context.eventSource.on("generation_stopped", async () => {
        // 第一行(总开关判断之前):停止优先记给主槽;停的是旁路生成时恢复它开始时暂停的倒计时,
        // 随主槽一并结束的旁路同样恢复(D5 七 5、6)
        const mainWasLive = getGenerationCtx()?.phase === "started";
        let stopInfo = null;
        try {
          stopInfo = recordGenerationStop({ now: Date.now() });
          if (stopInfo?.slot === "side" && stopInfo.ctx) {
            resumeCountdown(`gen_side:${stopInfo.ctx.seq}`);
          }
          for (const seq of stopInfo?.sideClosed ?? []) resumeCountdown(`gen_side:${seq}`);
        } catch (e) {
          console.warn("[记恶] 生成生命周期记录失败:", e);
        }
        flushDeferredSaveSoon();
        if (!isMasterEnabled()) return; // 🔴 总开关
        console.log("[记恶] 🛑 用户手动取消了生成 (Generation Stopped)");
        wasGenerationStopped = true;
        isGenerationActive = false;
        // 既然停止了，自然也要取消倒计时（虽然此时通常还没开始倒计时，但作为防御）
        // 停的是旁路生成,或 ENDED 先到、这里只是补记停止时不取消:那只倒计时属于上一楼,旁路期间是暂停
        if (mainWasLive) cancelStatusTimer(true);

        // v7 卡不做 swipe 备份恢复,只清判定为克隆的数据与无效概览(D5 五 8);
        // 克隆清理属于斩杀流程,状态功能关着时整段不执行(D5 五 3、D11 五)
        if (currentPipeline() === "v7") {
          if (statusFeatureOn()) clearClonedLatest(stopInfo?.ctx?.type === "continue");
          return;
        }

        // 🟢 v2.4 swipe 状态隔离 — 生成被中断,从备份恢复 grudge_data,防止状态丢失
        try {
          const msgs = window.TavernHelper.getChatMessages(-1);
          if (msgs && msgs.length > 0) {
            const targetMsgId = msgs[0].message_id;
            const curVars = window.TavernHelper.getVariables({
              type: "message",
              message_id: targetMsgId,
            });
            if (curVars && curVars._grudge_pre_swipe_backup) {
              const newVars = { ...curVars };
              newVars.grudge_data = curVars._grudge_pre_swipe_backup;
              delete newVars._grudge_pre_swipe_backup;
              await window.TavernHelper.replaceVariables(newVars, {
                type: "message",
                message_id: targetMsgId,
              });
              console.log(
                `[记恶] 🔁 swipe 中断,已从备份恢复 message #${targetMsgId} 的 grudge_data`,
              );
            }
          }
        } catch (e) {
          console.warn("[记恶] swipe 备份恢复失败:", e);
        }
      });

      // 生成结束的主体(D5 五):旁路生成的结束不斩杀、不交给 handleStatusUpdate,只做补抽兜底;
      // 主生成按管线分叉——v6 卡保持原斩杀(另加三处保护),v7 卡不做破坏性删除
      const onGenerationEnded = async (endInfo, endAt) => {
        const sideEnd = endInfo?.slot === "side";
        // 主生成还在进行时结束的旁路生成(组装提示词期间结束的 quiet):检索的重绘状态、"生成中"标记、
        // swipe 备份、检索条目与总结自动化都属于那次主生成,一概不动(修 A3 R3 的 quiet 一半);
        // 补抽兜底在主生成进行时本来就不做,这里直接返回
        if (sideEnd && mainGenerationLive()) {
          console.log("[记恶] 后台生成在主生成进行中结束,不动主生成的状态。");
          return;
        }
        if (typeof setSwipeState === "function") {
          setSwipeState(false);
        }
        isGenerationActive = false;
        if (wasGenerationStopped) {
          console.log("[记恶] ⚠️ 检测到生成被中断，跳过所有自动化流程。");
          return;
        }

        // 🟢 v2.4 swipe 状态隔离 — 生成成功完成,删除备份字段(新 grudge_data 已稳定)
        try {
          const msgs = window.TavernHelper.getChatMessages(-1);
          if (msgs && msgs.length > 0) {
            const targetMsgId = msgs[0].message_id;
            const curVars = window.TavernHelper.getVariables({
              type: "message",
              message_id: targetMsgId,
            });
            if (curVars && curVars._grudge_pre_swipe_backup) {
              const newVars = { ...curVars };
              delete newVars._grudge_pre_swipe_backup;
              await window.TavernHelper.replaceVariables(newVars, {
                type: "message",
                message_id: targetMsgId,
              });
              console.log(
                `[记恶] ✅ swipe 完成,清除 message #${targetMsgId} 的备份`,
              );
            }
          }
        } catch (e) {
          console.warn("[记恶] swipe 备份清理失败:", e);
        }

        // 等待 ST 完成数组更新
        await new Promise((resolve) => setTimeout(resolve, 50));

        // 停止竞态复查(修 A3 R2):酒馆先发 ENDED、后发 STOPPED,开头那次检查可能还没看到停止。
        // 只认这次结束之后才记下的停止,更早那次生成留下的 stopped 不算
        const ctxNow = getGenerationCtx();
        if (
          wasGenerationStopped ||
          (ctxNow?.phase === "stopped" && (ctxNow.stoppedAt ?? 0) >= endAt)
        ) {
          console.log("[记恶] ⚠️ 生成结束后才收到停止，跳过所有自动化流程。");
          if (currentPipeline() === "v7" && statusFeatureOn()) clearClonedLatest(ctxNow?.type === "continue");
          return;
        }

        const latestMsgs = window.TavernHelper.getChatMessages(-1);
        if (!latestMsgs || latestMsgs.length === 0) {
          console.warn("[记恶] ⚠️ 无法获取最新消息，跳过检查。");
          return;
        }

        const lastMsg = latestMsgs[0];

        // 如果成功生成，latestMsgs[0]是AI，latestMsgs[1]是User
        // 如果生成失败，latestMsgs[0]是User
        // 我们通通扫描一遍最近的2条消息，只要发现 User 带着 grudge_data 就干掉

        try {
          const checkQueue = latestMsgs.slice(0, 2); // 检查最近两条
          for (const msg of checkQueue) {
            const isUser =
              msg.is_user ||
              msg.role === "user" ||
              String(msg.name).toLowerCase() === "you";
            if (isUser) {
              const vars = window.TavernHelper.getVariables({
                type: "message",
                message_id: msg.message_id,
              });
              // 概览与种子一并删(评审 R4-H9)
              if (userFloorDirty(vars, { nonEmptyData: true })) {
                console.warn(
                  `[记恶] 🧹 生成结束：检测到 User 楼层(#${msg.message_id}) 脏数据，执行清理。`,
                );
                const clean = purgeUserFloorKeys(JSON.parse(JSON.stringify(vars)));
                await window.TavernHelper.replaceVariables(clean, {
                  type: "message",
                  message_id: msg.message_id,
                });
              }
            }
          }
        } catch (e) {
          console.warn("[记恶] 回溯净化失败:", e);
        }

        // 1. 判断是否为 AI 消息
        // 兼容性写法：检查 role 或 is_user 状态
        const isAi = lastMsg.role === "assistant" || lastMsg.is_user === false;

        // 🔴【核心修复点】如果最新的消息不是 AI (说明生成失败被回滚了)，直接终止！
        if (!isAi) {
          console.log("[记恶] 🛑 最新消息不是 Assistant (生成出错回滚)。");

          // 🚑 检查当前 User 楼层是否莫名其妙带上了变量
          try {
            const ghostVars = window.TavernHelper.getVariables({
              type: "message",
              message_id: lastMsg.message_id,
            });

            if (userFloorDirty(ghostVars, { nonEmptyData: true })) {
              console.warn(
                "[记恶] 🧹 捕获到 User 楼层的幽灵变量 (Ghost Data)！正在执行强制净化...",
              );

              // 💥 强制清空该楼层的 grudge_data(连同概览与种子)
              // 注意：这里我们只清空这三个键，保留其他可能的插件数据
              // 如果你想彻底清空，传 {} 即可，但下面的写法更安全
              const cleanData = purgeUserFloorKeys({ ...ghostVars });

              await window.TavernHelper.replaceVariables(cleanData, {
                type: "message",
                message_id: lastMsg.message_id,
              });
              refreshStatusPanel();
              console.log("[记恶] ✅ 净化完成，User 楼层已恢复纯净。");
              if (window.toastr)
                window.toastr.info("已自动清理异常残留的变量数据");
            } else {
              console.log("[记恶] ✅ User 楼层干净，无异常。");
            }
          } catch (e) {
            console.error("[记恶] 净化过程出错:", e);
          }

          return; // ⛔ 终止后续流程
        }

        // 旁路生成的结束不是这次 swipe 的结果(主生成组装提示词期间结束的 quiet),不消费 swipe 失败检测
        if (!sideEnd && preSwipeContent !== null) {
          // 检查内容是否回滚（即内容没变）
          if (lastMsg.message === preSwipeContent) {
            console.warn("[记恶] 🛑 检测到 Swipe 失败/取消，内容已回滚。");

            // 1. 消费掉状态
            preSwipeContent = null;

            // 2. 🔥 强制 ST 重绘该楼层 🔥
            try {
              console.log("[记恶] 🔄 正在强制刷新 UI 以修复状态栏显示...");
              await window.TavernHelper.setChatMessages([
                {
                  message_id: lastMsg.message_id,
                },
              ]);
            } catch (e) {
              console.warn("[记恶] 强制刷新失败:", e);
            }

            return; // ⛔ 终止后续的状态更新流程 (Status Update)
          }
          // 内容变了，说明 Swipe 成功，重置变量并继续向下执行
          preSwipeContent = null;
        }

        // 幽灵斩杀(D5 五):状态功能关着时整段不执行(修 A3 R1);旁路生成的结束不斩杀
        let needExtract = true;
        if (isAi && !sideEnd && statusFeatureOn()) {
          const c = stCtx();
          const chat = Array.isArray(c?.chat) ? c.chat : [];
          const chatId = chatIdOf(c);
          const pipeline = currentPipeline();
          const type = effectiveEndType(endInfo, chatId, Date.now());
          const target = Number(lastMsg.message_id);
          reportGhostDiag({ chat, chatId, target, type, slotKind: endInfo?.slot ?? "main", pipeline });
          if (pipeline === "v7") {
            needExtract = await v7GenerationEnded(type, endInfo?.ctx ?? null, target);
          } else {
            // v6 卡:normal、regenerate、swipe、continue、unknown 保持原斩杀
            // (v6 靠斩杀让写入底座回退前一楼,A3 三(二))
            try {
              const ghostVars = window.TavernHelper.getVariables({
                type: "message",
                message_id: lastMsg.message_id,
              });

              if (ghostVars && ghostVars.grudge_data) {
                console.warn(
                  `[记恶] 👻 捕获 AI 楼层(#${lastMsg.message_id}) 的幽灵数据，执行无条件斩杀。`,
                );

                const cleanData = { ...ghostVars };
                delete cleanData.grudge_data;

                await window.TavernHelper.replaceVariables(cleanData, {
                  type: "message",
                  message_id: lastMsg.message_id,
                });

                // 🔥【新增】: 关键！通知 UI 刚才的数据是假的，现在它是白板了
                // UI 收到这个事件后，会重绘，发现当前楼层无数据 -> 显示“未同步/红色感叹号”
                window.dispatchEvent(
                  new CustomEvent("grudge:status_updated", {
                    detail: {
                      msgId: lastMsg.message_id,
                      reason: "ghost_cleanup",
                    },
                  }),
                );

                console.log("[记恶] ✅ AI 楼层已重置为白板状态并通知 UI。");
              }
            } catch (e) {
              console.warn("[记恶] 斩杀失败:", e);
            }
          }
        }
        // 2. 只有确认是 AI 后，才检查完整性
        // (之前的代码里 checkReplyIntegrity 如果不在 isAi 块里会报错，现在安全了)
        console.log(
          `[记恶 Debug] 完整性检查: ID=${lastMsg.message_id}, 长度=${lastMsg.message?.length || 0}`,
        );

        if (!checkReplyIntegrity(lastMsg.message)) {
          console.warn(
            "[记恶] 🛑 主模型回复未通过完整性检查(过短或截断)，停止自动更新状态。",
          );
          return;
        }

        // 旁路生成结束的处理期间主生成开始了:检索条目与自动化归那次主生成管
        if (sideEnd && mainGenerationLive()) return;

        console.log(
          "[记恶] Generation ended (Success). Triggering automation...",
        );

        // --- 1. 原有的 RAG 清理逻辑 (保留) ---
        await clearRagEntry();
        await clearKnowledgeEntry();

        // --- 2. 原有的总结自动化逻辑 (保留) ---
        triggerAutomationCheck("generation_ended", 1000);

        // --- 3. 新的状态更新逻辑 (保留) ---
        // 旁路生成结束:不开倒计时,只在最新 AI 楼还没有状态时补抽一次
        if (sideEnd) {
          await sideEndFallback();
          return;
        }
        // v7:目标格已有与当前正文一致的自有快照(续写没改正文、克隆清理后仍是本楼数据)就不重抽
        if (!needExtract) {
          console.log("[记恶] 最新楼已有与正文一致的状态快照,本轮不重抽。");
          return;
        }
        // outfit_state 服饰tag 已集成进 triggerStatusUpdate 内部原子写入,
        // 不再独立后置调用(避免倒计时/串行锁竞态覆盖服饰tag)
        try {
          await handleStatusUpdate(); // 执行逻辑层更新(含 outfit_state)
        } catch (e) {
          console.error("[记恶] Post-generation status update failed:", e);
        }
      };

      // --- 生成结束 (最可靠的触发点) ---
      // 建议：与其监听 character_message_rendered (可能会在编辑消息时多次触发)
      // 不如重点监听 generation_ended，这是 AI 回复完成的确切时间点
      context.eventSource.on("generation_ended", async () => {
        // 第一行(总开关判断之前):按槽匹配规则记下这次结束属于主生成还是旁路生成(D5 七 6);
        // 旁路结束恢复它开始时暂停的倒计时,随主生成一并结束的旁路同样恢复(D5 五 3)
        const endAt = Date.now();
        let endInfo = null;
        try {
          endInfo = recordGenerationEnd({ chat: stCtx()?.chat, now: endAt });
          if (endInfo?.slot === "side" && endInfo.ctx) {
            resumeCountdown(`gen_side:${endInfo.ctx.seq}`);
          }
          for (const seq of endInfo?.sideClosed ?? []) resumeCountdown(`gen_side:${seq}`);
        } catch (e) {
          console.warn("[记恶] 生成生命周期记录失败:", e);
        }
        flushDeferredSaveSoon();
        if (!isMasterEnabled()) return; // 🔴 总开关
        // armed(D5 七 1):只有主生成的结束置真;没交接给 handleStatusUpdate 的每条早退路径都由 finally 收尾
        const armToken = endInfo?.slot === "main" ? armStatusForGeneration() : null;
        try {
          await onGenerationEnded(endInfo, endAt);
        } finally {
          releaseStatusArmed(armToken);
        }
      });

      context.eventSource.on("message_edited", (payload) => {
        if (!isMasterEnabled()) return; // 🔴 总开关
        // payload 通常是 messageId
        console.log("[记恶] 检测到消息编辑，ID:", payload);
        // 未来可以在这里调用 status_logic 里的 checkAndShowRefreshButton(payload)
      });
      // --- 开场白切换监听 (Message Swiped) ---
      let swipeCheckTimer = null;

      context.eventSource.on("message_swiped", (msgId) => {
        // 切 swipe 时右划生成窗口可能刚关上:推迟的保存提前补一次(实现期修订四 4)
        flushDeferredSaveSoon();
        if (!isMasterEnabled()) return; // 🔴 总开关
        if (msgId !== 0) return;
        // console.log("[记恶] Swipe detected on Layer 0...");

        if (swipeCheckTimer) clearTimeout(swipeCheckTimer);

        // 延迟 500ms 执行，如果在中途检测到“真实生成”，则会被取消
        swipeCheckTimer = setTimeout(() => {
          handleGreetingSwipe(false); // false = 显示 Toast
          swipeCheckTimer = null;
        }, 500);
      });

      // --- 删 swipe 对齐 message 变量 ---
      // 不受总开关约束(同 chat_deleted 清理钩子):ST 删 swipe 只删 swipes/swipe_info,
      // 按 swipe 分份存的变量会错位;关闭期间不对齐,重开后会读到被删回复的状态且无任何报错。
      context.eventSource.on("message_swipe_deleted", (payload, legacySwipeId) => {
        alignSwipeVariablesOnDelete(payload, legacySwipeId);
      });

      // --- 楼层删除监听(2026-06-01 新增)---
      // 记恶 状态注入本身是实时回溯的(getTargetAIFloor 每次发送从最新楼往上找 AI 楼,
      // 读它的 grudge_data),所以删除最新楼后,下一轮发送会自动用前一楼的状态 —— 回退是有的。
      // 但原版没监听删除事件,导致删楼后状态面板/状态栏 UI 不刷新,显示还停在被删楼的状态,
      // 看着像"没回退"。这里补一个监听:删楼后刷新状态面板,让 UI 跟上底层的实时回退。
      context.eventSource.on("message_deleted", () => {
        // 删楼后楼号整体前移:倒计时按消息对象重新定位,找不到才取消并亮灯(D5 六 3);
        // 目标楼已被删的预览令牌作废(实现期修订七 2)。都是收尾,不受总开关约束
        try {
          relocateCountdown();
        } catch (e) {
          console.warn("[记恶] 倒计时重新定位失败:", e);
        }
        withV7Commit((commit) => commit.pruneTokens?.());
        if (!isMasterEnabled()) return; // 🔴 总开关(关闭期删楼不回滚,重开后下次删楼/总结自然收敛)
        console.log(
          "[记恶] 🗑️ 检测到楼层删除,刷新状态面板(底层注入已实时回溯到当前最新楼)",
        );
        setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent("grudge:status_updated", {
              detail: { reason: "message_deleted" },
            }),
          );
        }, 100);
        // 🆕 删楼处理(2026-06):500ms 防抖,批量删楼只在最后一次后跑一遍。
        //   ① 指纹重映射:删中间楼后,用切片首尾楼指纹重定位,平移所有切片
        //      range + 卷 covers + 进度指针(解决"删中间楼楼号错位")
        //   ② 切片级回滚:重映射后仍超界(内容真被删)的切片/卷删除 + 解隐藏
        if (window._grudgeRollbackTimer) clearTimeout(window._grudgeRollbackTimer);
        window._grudgeRollbackTimer = setTimeout(async function runDeleteHandler() {
          // audit 修(#10 删楼 vs 总结竞态):remap/rollback 与 runSummarizationTask
          // 写同一份世界书切片+进度指针,各有独立锁互不感知。若总结正在跑,推迟重排,
          // 等总结释放锁后再跑,避免后写覆盖前写导致水位错乱/幽灵记忆。
          if (getIsSummarizing()) {
            window._grudgeRollbackTimer = setTimeout(runDeleteHandler, 1000);
            return;
          }
          window._grudgeRollbackTimer = null;
          // 分支聊天还没决定怎么处理:世界书是父聊天的,不能按这个分支的楼层去平移、回退
          if (isBranchUndecided()) {
            console.log("[记恶] 分支聊天还没决定怎么处理,本次删楼不改总结");
            return;
          }
          // 二次审查修(m5):remap 的 await 期间用户可能切聊天,后续
          // saveSummaryProgress/align 全绑 'current' 会写进新聊天 —— 每个
          // 落盘点前复验 chatId 未变,变了立即放弃。
          const handlerChatId = SillyTavern.getContext().chatId; // 现读,防闭包捕获陈旧值
          const chatUnchanged = () =>
            SillyTavern.getContext().chatId === handlerChatId;
          try {
            const r = await remapSummariesByFingerprint();
            if (!chatUnchanged()) {
              console.log("[记恶] 删楼处理期间聊天已切换,放弃落盘(防跨聊天污染)");
              return;
            }
            if (r.remapped > 0 && r.newMaxEnd >= 0) {
              await saveSummaryProgress(r.newMaxEnd, r.newMaxBatch);
              // audit 修(#9):remap 使水位下移后必须对齐隐藏状态,
              // 否则(新边界,旧边界]的楼层保持隐藏又被判可见区 → 三层失忆
              if (chatUnchanged()) await alignHiddenToWatermark(r.newMaxEnd);
            }
          } catch (e) {
            console.warn("[记恶] 删楼重映射失败:", e);
          }
          if (!chatUnchanged()) return;
          await rollbackSummariesIfNeeded();
        }, 500);
      });

      // --- 两条只读出站监听(D5 十二):同步、不 await、不改任何数据,都受总开关约束 ---
      // 宏位置检测要在酒馆助手展开宏之前看到原样的 {{GRUDGE_BASE_STATUS}},所以排在最前
      const onAfterData = (generateData, dryRun) => checkMacroPosition(generateData, dryRun);
      const onSettingsReady = (generateData) => checkGoalLeak(generateData);
      if (typeof context.eventSource.makeFirst === "function") {
        context.eventSource.makeFirst("generate_after_data", onAfterData);
      } else {
        context.eventSource.on("generate_after_data", onAfterData);
      }
      // 泄漏自检看的是最终出站的消息,排在最后(其他扩展改完之后)
      if (typeof context.eventSource.makeLast === "function") {
        context.eventSource.makeLast("chat_completion_settings_ready", onSettingsReady);
      } else {
        context.eventSource.on("chat_completion_settings_ready", onSettingsReady);
      }
    }
  }

  // 5. 添加入口按钮
  function addExtensionButton() {
    const menuId = "extensionsMenu";
    const menu = document.getElementById(menuId);
    // 如果菜单还没加载出来，稍微等一下
    if (!menu) {
      setTimeout(addExtensionButton, 500);
      return;
    }
    if (document.getElementById("grudge-wand-btn")) return;

    const container = document.createElement("div");
    container.className = "extension_container interactable";
    container.innerHTML = `
            <div id="grudge-wand-btn" class="list-group-item flex-container flexGap5 interactable" title="打开记恶面板">
                <div class="fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton" style="color: #e2553c;"></div>
                <span>记恶</span>
            </div>
        `;
    container.addEventListener("click", () => openPanel());
    menu.appendChild(container);
  }

  /**
   * 获取当前插件的根目录路径
   * 基于 document.currentScript (如果同步加载) 或推断
   */
  function getExtensionBasePath() {
    // 1. 尝试在已加载的脚本中查找包含当前插件名的路径
    const scripts = document.querySelectorAll("script");
    const targetFolder = "Grudge-Memory"; // <--- 这里必须匹配你的文件夹名

    for (const script of scripts) {
      if (script.src && script.src.includes(`/${targetFolder}/index.js`)) {
        return script.src.replace("/index.js", "/");
      }
    }

    // 2. 如果自动检测失败，使用正确的硬编码路径
    console.warn(`[记恶] 路径自动检测失败，使用默认路径: ${targetFolder}`);
    return `scripts/extensions/third-party/${targetFolder}/`;
  }

  /**
   * 动态加载本地库文件
   */
  function loadLocalLibrary(relativePath) {
    return new Promise((resolve, reject) => {
      const basePath = getExtensionBasePath();
      // 确保路径拼接正确，去除多余的斜杠
      const finalUrl =
        basePath.replace(/\/$/, "") + "/" + relativePath.replace(/^\//, "");

      console.log(`[记恶] 正在加载依赖: ${finalUrl}`);

      const script = document.createElement("script");
      script.src = finalUrl;
      script.onload = () => {
        console.log(`[记恶] ✅ 库加载成功: ${relativePath}`);
        resolve();
      };
      script.onerror = (e) => {
        console.error(`[记恶] ❌ 本地库加载失败 (404): ${finalUrl}`);
        console.error(
          `请检查：文件是否位于 <ST>\\public\\scripts\\extensions\\third-party\\Grudge-Memory\\lib\\${relativePath}`,
        );
        resolve();
      };
      document.head.appendChild(script);
    });
  }

  async function startGrudge() {
    console.log("[记恶] 正在启动...");

    // 1. 加载依赖库
    // 只有当 window 对象上没有这些库时才加载
    if (typeof window.jsyaml === "undefined") {
      await loadLocalLibrary("lib/js-yaml.min.js");
    } else {
      console.log("[记恶] js-yaml 已存在，跳过加载。");
    }

    if (typeof window.z === "undefined") {
      await loadLocalLibrary("lib/zod.min.js");
    } else {
      console.log("[记恶] Zod 已存在，跳过加载。");
    }

    // 2. 初始化插件
    initPlugin();
    addExtensionButton();
    // 3. 正文尾面板:动态加载,失败不影响上面任何功能(D0 三 乙 10)
    loadPanelHost();
  }

  /**
   * 轮询检测 TavernHelper 是否就绪
   */
  function waitForTavernHelper(retryCount = 0) {
    const MAX_RETRIES = 30;

    if (typeof window.TavernHelper !== "undefined") {
      console.log("[记恶] TavernHelper 检测通过，启动插件。");
      startGrudge();
    } else {
      if (retryCount >= MAX_RETRIES) {
        toastr.error("记恶启动失败：等待 酒馆助手 超时。", "依赖缺失");
        return;
      }
      setTimeout(() => waitForTavernHelper(retryCount + 1), 500);
    }
  }

  // 入口点
  $(document).ready(function () {
    waitForTavernHelper();
  });
})();
