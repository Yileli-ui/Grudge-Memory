import { queryDual, getEffectiveSettings } from "./rag_logic.js";
import {
  updateRagEntry,
  clearRagEntry,
  getLatestRecentSummaries,
  getVisibleRangeSliceIds,
  getResidentVolumeIds,
  updateKnowledgeEntry,
  clearKnowledgeEntry,
} from "./worldbook_api.js";
import {
  getLastSummarizedId,
  getSummarySettings,
} from "./summary_logic.js";
import {
  applyRegexRules,
  getSmartCollectionId,
  processMacros,
} from "./utils.js";
import { clearLastRetrievalResult, getChatRagFiles } from "./rag.js";
import { getChatKbFiles } from "./db_api.js";
import { getBm25BackendConfig, buildBm25Query, chatIdToLibName } from "./bm25_logic.js";
import { getKbSearchPayload } from "./knowledge.js";
import { findBaseStatus } from "./status_logic.js";

// =============================================================================
// 🆕 T8(2026-06,借鉴小白X entity-lexicon):实体词典 — 零 LLM 自举
// =============================================================================
// 角色名是 RP 检索最强信号,但向量模型对专名不敏感。从状态变量(grudge_data 的
// 女性角色/男性角色姓名键)自举可信实体池,对最新 user 消息做子串匹配提取
// 焦点实体;裁剪时焦点实体相关切片加权保护(用户点名问谁,谁的记忆绝不被裁)。
// 铁律(同小白X):user persona 名永不入池 —— 它出现在几乎每条记忆里,
// 入池等于全召回,焦点信号直接失效。
// 🆕 P5(D6 十):各角色 别称 的每一项也入池并指向该角色——用户用别称点名时,焦点实体里同时
// 带上正式姓名(切片多按正式姓名写)。已死亡与永久退场的角色照常在池里(D12 第 2 条:提到其名字时
// 仍要保护相关记忆;改为排除只需在下面按 RETIRED_STATES 跳过)。近期目标、势力簿、地点簿不入池。
// 返回 Map<词, Set<角色键>>:词为姓名或别称
function getTrustedEntities() {
  const pool = new Map();
  try {
    const context = SillyTavern.getContext();
    const chat = context.chat || [];
    if (!chat.length) return pool;
    const lastMsg = chat[chat.length - 1];
    const lastId =
      lastMsg.message_id !== undefined ? lastMsg.message_id : chat.length - 1;
    const base = findBaseStatus(lastId);
    const d = base && base.id !== -1 ? base.data : null;
    if (!d) return pool;

    const userName = (context.name1 || "").trim();
    // 排除 user persona 名 + 过短的名(单字误匹配率高)
    const add = (term, name) => {
      const t = String(term ?? "").trim();
      if (!t || t === userName || t.length < 2) return;
      if (!pool.has(t)) pool.set(t, new Set());
      pool.get(t).add(name);
    };
    for (const group of [d.女性角色, d.男性角色]) {
      if (!group || typeof group !== "object") continue;
      for (const [rawName, ch] of Object.entries(group)) {
        const n = rawName.trim();
        if (!n || n === userName || n.length < 2) continue;
        add(n, n);
        const aliases = ch?.别称;
        const list = Array.isArray(aliases) ? aliases : typeof aliases === "string" ? [aliases] : [];
        for (const a of list) if (typeof a === "string") add(a, n);
      }
    }
    return pool;
  } catch {
    return pool;
  }
}

function extractFocusEntities(chat) {
  try {
    const pool = getTrustedEntities();
    if (!pool.size) return [];
    // 取最新一条 user 消息文本(焦点=用户当下在问谁)
    let latestUserText = "";
    const arr = Array.isArray(chat) ? chat : [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i];
      if (m && (m.is_user === true || m.role === "user")) {
        latestUserText = m.mes || m.message || "";
        break;
      }
    }
    if (!latestUserText) return [];
    // 命中别称时,别称本身与它指向的正式姓名都算焦点(切片里两种写法都可能出现)
    const focus = new Set();
    for (const [term, names] of pool) {
      if (!latestUserText.includes(term)) continue;
      focus.add(term);
      for (const n of names) focus.add(n);
    }
    return [...focus];
  } catch {
    return [];
  }
}

/**
 * 将后端排好序的 Chat 结果拼接成文本
 * 🆕 P1(2026-06):注入预算护栏。后端已按融合分排序,这里按序累加,超 top-N 或字数上限即停。
 * 防长会话里 echo+BM25+各桶并集后注入体积无限膨胀挤爆主上下文。
 * 上限可配(injection_settings.max_inject_items / max_inject_chars),默认宽松只防极端。
 * 中文约 1.5 字/token,默认 9000 字 ≈ 6000 token。
 */
function formatMergedChat(mergedList, injectCfg = {}, focusEntities = []) {
  if (!mergedList || mergedList.length === 0) return "";

  // 🆕 T9(2026-06):文本指纹去重 — 重总结/echo/旧批次残留可能产生
  // "不同 id 同内容"的切片,按归一化前 80 字指纹跨来源去重,保留先出现的。
  const seenFp = new Set();
  mergedList = mergedList.filter((it) => {
    const fp = String(it.text || "")
      .replace(/\s+/g, "")
      .slice(0, 80);
    if (!fp) return true;
    if (seenFp.has(fp)) {
      console.log(
        `[记恶] 🧹 注入去重:跳过重复切片 | ${fp.slice(0, 30)}…`,
      );
      return false;
    }
    seenFp.add(fp);
    return true;
  });

  const maxItems = parseInt(injectCfg.max_inject_items) || 0; // 0=不限
  const maxChars =
    injectCfg.max_inject_chars === 0
      ? 0
      : parseInt(injectCfg.max_inject_chars) || 12000; // 默认 12000 字(2026-06 拓展远层:近/远去重省出的预算投给召回)

  // 是否需要裁剪
  const totalChars = mergedList.reduce(
    (s, it) => s + (it.text || "").length,
    0,
  );
  const needTrim =
    (maxItems > 0 && mergedList.length > maxItems) ||
    (maxChars > 0 && totalChars > maxChars);

  let list = mergedList;

  if (needTrim) {
    // 🆕 P1:超预算时按 fused_score(后端 RRF 融合分,无则退回 rerank_score/score)
    // 降序选高相关度的,选够后再恢复原时间线顺序输出 —— 既保相关度又保时序可读。
    // 🆕 T8:焦点实体加权 — 用户当下点名的角色,其相关切片 ×1.5 优先保留。
    const scoreOf = (it) => {
      let s = it.fused_score ?? it.rerank_score ?? it.score ?? 0;
      if (
        focusEntities.length &&
        focusEntities.some((n) => (it.text || "").includes(n))
      ) {
        s *= 1.5;
      }
      return s;
    };
    const ranked = mergedList
      .map((it, i) => ({ it, i }))
      .sort((a, b) => scoreOf(b.it) - scoreOf(a.it));

    const picked = [];
    let acc = 0;
    for (const { it, i } of ranked) {
      const len = (it.text || "").length;
      if (maxItems > 0 && picked.length >= maxItems) break;
      if (maxChars > 0 && picked.length > 0 && acc + len > maxChars) continue; // 跳过超长的,继续找能放下的
      picked.push({ it, i });
      acc += len;
      if (maxChars > 0 && acc >= maxChars) break;
    }
    // 恢复原顺序(时间线)
    picked.sort((a, b) => a.i - b.i);
    list = picked.map((p) => p.it);

    console.log(
      `[记恶] 🪶 注入预算裁剪:${mergedList.length} → ${list.length} 条(${acc} 字,按相关度保留高分切片)`,
    );
  }

  // 🆕 批次序标头(2026-06 V4 修正):只标批次号(越小越早)给主模型排序依据。
  // 【已修 bug】原版还贴 item.timestamp 当"剧情时间",但 timestamp 源自入库的
  // narrative_time = 聊天文件物理创建时间,对一个 chat 近似常量 —— 等于给每条
  // 记忆贴同一个假时间,反而误导。真剧情时间在切片正文前缀(总结强制的
  // "YYYY/MM/DD 时段:"),正文自带,不在此重复提取。
  return list
    .map((item) => {
      const bid = Number(item.batch_id);
      const header = !isNaN(bid) && bid >= 0 ? `【记忆 · 批次#${bid}】\n` : "";
      return header + item.text;
    })
    .join("\n\n");
}

/**
 * 🟢 [极简版] 将后端排好序的 KB 结果拼接成文本
 */
function formatMergedKb(mergedList) {
  if (!mergedList || mergedList.length === 0) return "";

  let finalString = "";
  let currentDoc = "";

  mergedList.forEach((item) => {
    const docName = item.doc_name || "Unknown Document";
    if (docName !== currentDoc) {
      if (finalString !== "") finalString += "\n\n";
      finalString += `[Source: ${docName}]\n`;
      currentDoc = docName;
    } else {
      finalString += "\n...\n"; // 同一文件的不同切片用省略号隔开
    }
    finalString += item.text;
  });

  return finalString;
}

// ✨ 终极修复版：完美适配 Swipe 的 RAG 查询
function constructRagQuery(chat, settings) {
  const promptConfig = settings.vector_prompt || [];
  let finalQueryParts = [];

  let allMsgs = [];
  try {
    if (window.TavernHelper && window.TavernHelper.getChatMessages) {
      allMsgs =
        window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
          include_swipes: false,
        }) || [];
    } else {
      allMsgs = Array.isArray(chat) ? chat : [];
    }
  } catch (e) {
    console.error("[记恶 RAG] Interceptor 获取原始聊天记录失败:", e);
    allMsgs = Array.isArray(chat) ? chat : [];
  }

  // 先过滤出“纯净的聊天记录”
  let filteredChat = allMsgs.filter((msg, idx) => {
    if (msg.is_system && !msg.role) return false;
    if (
      settings.skip_layer_zero &&
      (String(msg.message_id) === "0" || idx === 0)
    )
      return false;
    if (!msg.mes && !msg.message) return false;
    return true;
  });

  for (const item of promptConfig) {
    if (item.type === "context") {
      const count = parseInt(item.count) || 5;

      // 安全截取最后 N 条
      const slicedChat = filteredChat.slice(-count);

      const textBlock = slicedChat
        .map((msg) => {
          let content = msg.message || msg.mes;
          const isUser = msg.role === "user" || msg.is_user === true;

          const shouldApplyRegex = !(isUser && settings.regex_skip_user);
          // 二次审查修(M7):不再按"规则列表非空"门控 —— applyRegexRules 的
          // 阶段零内建排除(recall 块剥离)必须无条件生效,空列表也要跑
          if (shouldApplyRegex) {
            content = applyRegexRules(content, settings.regex_strings || []);
          }

          content = content?.trim();
          if (!content) return null;

          const rolePrefix = isUser ? "user" : "assistant";
          return `${rolePrefix}: ${content}`;
        })
        .filter((t) => t !== null)
        .join("\n");

      if (textBlock) {
        finalQueryParts.push(textBlock);
      }
    } else {
      if (item.content && item.content.trim()) {
        let textContent = item.content.trim();
        if (typeof processMacros === "function") {
          textContent = processMacros(textContent);
        }
        finalQueryParts.push(textContent);
      }
    }
  }

  return finalQueryParts.join("\n\n").trim();
}

// ✨ 终极修复版：完美适配 Swipe 的 BM25 查询
async function constructBm25Query(chat, bm25Settings, ragSettings) {
  if (!bm25Settings || !bm25Settings.content_settings) return "";

  // 🔴 核心修复：同样只信任拦截器参数
  let allMsgs = [];
  try {
    if (window.TavernHelper && window.TavernHelper.getChatMessages) {
      allMsgs =
        window.TavernHelper.getChatMessages("0-{{lastMessageId}}", {
          include_swipes: false,
        }) || [];
    } else {
      allMsgs = Array.isArray(chat) ? chat : [];
    }
  } catch (e) {
    console.error("[记恶 BM25] Interceptor 获取原始聊天记录失败:", e);
    allMsgs = Array.isArray(chat) ? chat : [];
  }

  // 拼法和「记忆检索」页的预览共用一份(bm25_logic.buildBm25Query):以前两边各写一份,
  // 改了一边就对不上(毛病 72 的根,2026-11-28)
  return buildBm25Query(allMsgs, bm25Settings.content_settings, ragSettings).text;
}

import { isMasterEnabled } from "./utils.js";
import { confirm as gmConfirm } from "./mainpanel/kit.js";
import {
  runThinkEngine,
  applyThinkToQueries,
  refineMergedSlices,
} from "./think_engine.js";

// 最近一次真正放进提示词的检索内容(工具与排查页「最近一次注入的记忆」读它);带聊天 id,换了聊天就不显示
let _lastInjection = null;
export function getLastInjection() {
  return _lastInjection;
}

export async function initInterceptor() {
  globalThis.Grudge_RAG_Interceptor = async function (
    chat,
    contextSize,
    abort,
    type,
  ) {
    console.log(`[记恶 Debug] Interceptor Called! Type: ${type}`);

    const allowedTypes = ["chat", "impersonate", "swipe", "normal"];
    if (type && !allowedTypes.includes(type)) {
      console.log(`[记恶 Debug] 跳过非聊天类型: ${type}`);
      return;
    }

    // 🔴 总开关:关闭时不做任何检索与注入
    if (!isMasterEnabled()) {
      console.log("[记恶] 总开关关闭,拦截器直通");
      return;
    }

    const context = SillyTavern.getContext();
    const settings = getEffectiveSettings();

    if (settings.rag_enabled === false) {
      console.log("[记恶 Debug] RAG 开关已关闭");
      return;
    }

    try {
      clearLastRetrievalResult();

      // 1. 生成向量检索词
      let vectorQueryText = constructRagQuery(chat, settings);

      // 2. 获取 BM25 全局配置并生成独立的 BM25 检索词
      const extensionSettings =
        SillyTavern.getContext().extensionSettings || {};
      const bm25Settings = extensionSettings.grudge_memory_system?.bm25 || {};
      let bm25QueryText = await constructBm25Query(
        chat,
        bm25Settings,
        settings,
      );

      // 3. 只要两者有一个不为空就继续执行
      if (!vectorQueryText && !bm25QueryText) {
        console.log("[记恶] 检索文本全部为空，跳过");
        return;
      }
      console.log(
        `[记恶] 向量检索词 Length: ${vectorQueryText.length} | BM25检索词 Length: ${bm25QueryText.length}`,
      );

      // 🧭 思考引擎(2026-07,吸收 ArcFess Egos 本土化):状态块+时空头接地,
      // 一次轻调用产出 意图+关键词,灌进双轨。失败返回 null,检索照常。
      const think = await runThinkEngine(vectorQueryText);
      if (think) {
        const applied = applyThinkToQueries(
          think,
          vectorQueryText,
          bm25QueryText,
        );
        vectorQueryText = applied.vectorQueryText;
        bm25QueryText = applied.bm25QueryText;
      }

      // 检索词日志，Debug用
      console.log(
        `[记恶 Debug 最终检索词快照]\n\n=== 向量 RAG 检索词 ===\n${vectorQueryText}\n\n=== BM25 检索词 ===\n${bm25QueryText}\n\n========================`,
      );

      // 🆕 接力协议(2026-06):算隐藏边界 —— 楼层 id <= boundary 的已被隐藏。
      // recent 注入只接管已隐藏的批次;可见区切片从检索中排除。
      // 每层只负责上一层看不见的部分,近/远层零重复。
      let hideBoundary = null;
      try {
        const lastSumId = getLastSummarizedId();
        // 回退值须与全局默认 hide_skip_count(=5)一致,否则一旦 getSummarySettings
        // 返回不含该键的对象,接力边界会与实际隐藏边界错位(audit 修:14→5)。
        const keepCount = getSummarySettings()?.hide_skip_count ?? 5;
        if (lastSumId >= 0) hideBoundary = lastSumId - keepCount;
      } catch (e) {
        console.warn("[记恶] 隐藏边界计算失败(退回无去重行为):", e);
      }

      // 保留用户明确设置的 0：0 表示关闭强制插入最近切片。(上游 3.3.6 || → ??)
      const recentCount = settings.injection_settings?.recent_count ?? 2;
      let recentData = { text: "", ids: [] };

      if (recentCount > 0) {
        recentData = await getLatestRecentSummaries(recentCount, hideBoundary);
      }

      // 可见区切片 id(楼内已可见,召回即双份)并入排除集
      const visibleIds = await getVisibleRangeSliceIds(hideBoundary);
      if (visibleIds.length) {
        console.log(
          `[记恶 接力] 排除可见区切片 ${visibleIds.length} 个(边界 #${hideBoundary})`,
        );
      }
      // 🆕 常驻卷正文已在 prompt(constant 条目),其向量(vol_N)召回即双份;
      // 熄灯卷不在此列 → 真正可被检索(audit 修 #12 配套)
      const residentVolIds = await getResidentVolumeIds();
      const allExcludeIds = [
        ...new Set([...recentData.ids, ...visibleIds, ...residentVolIds]),
      ];

      // 🟢 1. 使用智能清洗 ID，确保和向量库名字完全一致
      const currentChatId = getSmartCollectionId();
      const extraChatFiles = getChatRagFiles() || [];

      // ✨ 核心修复：不再无脑读取所有文件，而是获取受开关严格控制的载荷
      const kbPayload = getKbSearchPayload();

      // 🟢 2. 构建 BM25 配置包供后端拦截使用
      // ✨ 将 kb 的 bm25 配置直接指向安全载荷
      const bm25Configs = {
        chat: [],
        kb: kbPayload.bm25ConfigsKb || [],
        chat_top_k: bm25Settings.search_top_k || 3,
      };
      const processedDbIds = new Set();

      // ✨ 获取全局的库到词典的映射表
      const dictMapping = bm25Settings.dict_mapping || {};
      const currentCharacterId = context.characterId;
      const roleDictName =
        currentCharacterId !== undefined
          ? context.characters[currentCharacterId]?.data?.extensions
              ?.grudge_bm25_settings?.bound_dict
          : null;

      // 关键词索引按聊天文件名建库(bm25_logic.chatIdToLibName)。和向量库名一般相同;只有文件名是纯日期开头的聊天,
      // 向量库名会多拼上角色名——以前按关键词找本聊天时用了向量库名,这类聊天查不到。这里按关键词库自己的名字查(2026-11-28)
      const bm25ChatDbId = context.chatId ? chatIdToLibName(context.chatId) : currentChatId;

      // 当前库映射优先；未映射的新库才回退到当前角色默认词典。
      const currentDictName =
        dictMapping[bm25ChatDbId]?.dict ||
        dictMapping[currentChatId]?.dict ||
        roleDictName ||
        null;
      const chatBm25Config = getBm25BackendConfig(currentDictName);

      if (chatBm25Config.enabled && bm25ChatDbId) {
        bm25Configs.chat.push({
          dbId: bm25ChatDbId,
          dictionary: chatBm25Config.dictionary,
        });
        processedDbIds.add(bm25ChatDbId);
        if (currentChatId) processedDbIds.add(currentChatId);
      }

      extraChatFiles.forEach((dbId) => {
        if (!processedDbIds.has(dbId)) {
          // 历史库保留各自映射；只有未映射库才使用角色默认词典。
          const dbDictName =
            dictMapping[dbId]?.dict ||
            roleDictName ||
            null;
          const cfg = getBm25BackendConfig(dbDictName);
          if (cfg.enabled) {
            bm25Configs.chat.push({ dbId, dictionary: cfg.dictionary });
            processedDbIds.add(dbId);
          }
        }
      });

      console.log(`[记恶] 🚀 发起双轨检索...`);

      // 🟢 调用新版 queryDual，接收完整的 payload
      const responsePayload = await queryDual({
        searchText: vectorQueryText,
        bm25SearchText: bm25QueryText,
        currentChatId: currentChatId,
        extraChatFiles: extraChatFiles,
        excludeIds: allExcludeIds,
        bm25Configs: bm25Configs,
        kbPayload: kbPayload, // ✨ 将知识库载荷传给逻辑层
      });

      // 🛑 致命错误检查:检索请求本身失败(后端连不上、超时或报错)时询问用户是否继续。
      // 冷却/降级属于成功响应,不会进入这里。
      if (responsePayload._is_critical_failure) {
        let userWantsToContinue = false;
        const errorMsg = responsePayload._error_msg || "未知网络异常";
        const kindLabel =
          {
            unreachable: "后端连不上",
            timeout: "请求超时",
            http: "后端报错",
            response: "响应异常",
          }[responsePayload._error_kind] ||
          responsePayload._error_kind ||
          "未知";
        // 问要不要不带记忆继续生成(面板样式的确认框;Esc 或「停止」都算中断)
        userWantsToContinue = await gmConfirm({
          title: "记忆检索失败",
          html: `<div class="gm-dlg-lead">这一轮去找相关记忆时出错了(${String(kindLabel).replace(/&/g, "&amp;").replace(/</g, "&lt;")}):</div>
            <div class="gm-pre" style="max-height:140px">${String(errorMsg).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>
            <ul><li>「不带记忆继续」:这一轮不放检索到的记忆,照常生成回复</li><li>「停止生成」:这一轮不生成</li></ul>`,
          okText: "不带记忆继续",
          cancelText: "停止生成",
          danger: false,
        });

        if (!userWantsToContinue) {
          console.warn("[记恶 Interceptor] 用户主动中断了生成流程。");
          if (typeof abort === "function") abort(); // 调用 ST 拦截器传来的 abort 中断机制

          // 清理空数据防止下一次对话遭遇幽灵注入
          await clearRagEntry();
          await clearKnowledgeEntry();
          return; // 强制退出当前拦截流程，终止请求！
        } else {
          console.log(
            "[记恶 Interceptor] 用户选择跳过检索，无 RAG 继续生成。",
          );
        }
      }

      const injectCfg = settings.injection_settings || {};

      // 🆕 T8:提取焦点实体(用户最新消息点名的角色,裁剪时其切片加权保护)
      const focusEntities = extractFocusEntities(chat);
      if (focusEntities.length) {
        console.log(`[记恶 实体词典] 🎯 焦点实体: ${focusEntities.join("、")}`);
      }

      // 🧼 净化滤层(2026-07,吸收 ArcFess 上下文压缩,默认关):
      // 副模型评估切片去留并压缩,时间/批次标记原样保留;失败注入原样
      responsePayload.merged_chat_results = await refineMergedSlices(
        responsePayload.merged_chat_results,
        think?.intent || "",
        vectorQueryText,
      );

      // 🟢 1. 直接使用后端处理好的 merged_chat_results 拼接文本(带注入预算护栏)
      const chatRagText = formatMergedChat(
        responsePayload.merged_chat_results,
        injectCfg,
        focusEntities,
      );

      const template = injectCfg.template || "{{chatHistory}}";

      let finalMemoryContent = "";
      const hasRag = chatRagText && chatRagText.trim().length > 0;
      const hasRecent = recentData.text && recentData.text.trim().length > 0;

      if (hasRag || hasRecent) {
        finalMemoryContent = template
          .replace(/\{\{chatHistory\}\}/gi, chatRagText)
          .replace(/\{\{rag\}\}/gi, chatRagText);
        finalMemoryContent = finalMemoryContent.replace(
          /\{\{recent_history\}\}/gi,
          recentData.text,
        );
        // 模板里没写对应占位符时接在末尾:「强制插入最新几个总结」已经从检索里排除了这几段,
        // 不放进来它们就既不检索也不注入(2026-11-28)
        if (hasRecent && !/\{\{recent_history\}\}/i.test(template)) {
          finalMemoryContent = `${finalMemoryContent}\n\n${recentData.text}`;
        }
        if (hasRag && !/\{\{(chatHistory|rag)\}\}/i.test(template)) {
          finalMemoryContent = `${finalMemoryContent}\n\n${chatRagText}`;
        }
      } else {
        finalMemoryContent = "";
      }

      await updateRagEntry(finalMemoryContent, injectCfg);

      // 🟢 2. 直接使用后端处理好的 merged_kb_results 拼接文本
      const formattedKbText = formatMergedKb(responsePayload.merged_kb_results);
      let injectedKbText = "";

      // ✨ 修复：读取 knowledge.js 的全局配置，并执行 {{knowledge}} 模板替换
      const kbSettings =
        extensionSettings.grudge_memory_system?.kb_settings
          ?.knowledge_injection || {};
      const kbTemplate =
        kbSettings.template || "以下是相关设定：\n{{knowledge}}";

      if (formattedKbText && formattedKbText.trim().length > 0) {
        // 执行模板替换;模板里没写 {{knowledge}} 时把查到的资料接在末尾(以前直接丢掉,2026-11-28)
        let finalKbContent = kbTemplate.replace(
          /\{\{knowledge\}\}/gi,
          formattedKbText,
        );
        if (!/\{\{knowledge\}\}/i.test(kbTemplate)) {
          finalKbContent = `${finalKbContent}\n\n${formattedKbText}`;
        }
        // 将带有提示词模板的最终文本写入 [GRUDGE_Knowledge_Container]
        await updateKnowledgeEntry(finalKbContent);
        injectedKbText = finalKbContent;

        // 🆕 KB 轮换冷却记账:记下本轮实际注入的块键(doc_name#chunk_index)。
        // 滚动窗口按楼层去重 —— swipe 重 roll 覆盖同楼记录,不虚耗冷却窗口。
        // 记账失败只降级为"本轮不轮换",绝不影响注入本身。
        try {
          const kbCfg =
            extensionSettings.grudge_memory_system?.kb_settings
              ?.knowledge_base || {};
          const rotateTurns = kbCfg.rotate_turns ?? 3;
          if (rotateTurns > 0) {
            const ctx = SillyTavern.getContext();
            const floorId = Array.isArray(chat)
              ? chat.length
              : (ctx.chat?.length ?? 0);
            const keys = (responsePayload.merged_kb_results || [])
              .map((it) => `${it.doc_name}#${it.chunk_index}`)
              .filter((k) => !k.startsWith("undefined#"));
            if (keys.length) {
              const win = ctx.chatMetadata["grudge_kb_recent_keys"] || [];
              if (win.length && win[win.length - 1]?.floor === floorId) {
                win[win.length - 1] = { floor: floorId, keys };
              } else {
                win.push({ floor: floorId, keys });
              }
              while (win.length > Math.max(rotateTurns, 1)) win.shift();
              ctx.chatMetadata["grudge_kb_recent_keys"] = win;
              if (typeof ctx.saveMetadata === "function")
                await ctx.saveMetadata();
            }
          }
        } catch (e) {
          console.warn("[记恶 KB 轮换] 记账失败(不影响本轮注入):", e);
        }
      } else {
        await updateKnowledgeEntry("");
      }

      // 记下这一轮真正写进注入条目的文字(净化滤层、注入上限都已生效),给「最近一次注入的记忆」看
      _lastInjection = {
        at: Date.now(),
        chatId: SillyTavern.getContext().getCurrentChatId?.() || "",
        chatText: finalMemoryContent || "",
        kbText: injectedKbText || "",
        chatItems: responsePayload.merged_chat_results || [],
        kbItems: responsePayload.merged_kb_results || [],
        recentText: recentData?.text || "",
        // 每段是哪一路找到的(按意思 / 按关键词),沿用旧弹窗的认法
        vecChatIds: (responsePayload.chat_results || []).map((i) => String(i.index || i.id)),
        bm25ChatIds: (responsePayload.bm25_chat_results || []).map((i) => String(i.index || i.id)),
        vecKbIds: (responsePayload.kb_results || []).map((i) => String(i.index || i.id)),
        bm25KbIds: (responsePayload.bm25_kb_results || []).map((i) => String(i.index || i.id)),
      };
    } catch (err) {
      console.error("[记恶 Interceptor] Critical Error:", err);
      await clearRagEntry();
      await clearKnowledgeEntry();
    }
  };

  console.log("[记恶] RAG 拦截器已就绪 (双轨支持版)");
}
