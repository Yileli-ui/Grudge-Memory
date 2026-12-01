import { insertMemory } from "./rag_logic.js";
import { triggerBm25BuildSingle } from "./bm25_logic.js";
import {
  rollbackSummariesIfNeeded,
  getIsSummarizing,
  saveSummaryProgress,
  alignHiddenToWatermark,
} from "./summary_logic.js";
import { getSmartCollectionId, isMasterEnabled } from "./utils.js";
import { refreshDigestEntry } from "./graph_logic.js";
import { choose, esc } from "./mainpanel/kit.js";

// ==========================================
// 🌿 分支收养 (branch_adopt.js) 2026-07,经三视角对抗审查重写
// ==========================================
// ST 的"创建分支/存档点"行为:深拷贝 0..N 楼(含每楼 grudge_data 变量与隐藏
// 标记)、浅合并继承全部 chatMetadata(含水位/封卷指针、父聊天的世界书绑定、
// 激活库列表),并写 main_chat 指向父聊天。后果:分支挂在父书上(切片
// source_file 全是父 chatId,处处被过滤 = 分支失忆),指针带着"未来"的值,
// 0..N 楼顶着父线的隐藏标记,检索还打着父线的向量库。
//
// "收养" = 复制而非改绑(旧迁移是改绑,会把切片所有权从父线抢走):
//   in_progress 标记(带归属 chat + 父书名)先落盘 → 建本分支自己的书并改绑 →
//   清掉本书旧的 grudge 残拷(断点续养幂等)→ 按 lineage 复制章节+卷 →
//   等总结锁空闲后跑 rollbackSummariesIfNeeded({tolerance:0}) 剪未来 →
//   幸存切片/卷重新向量化(集合 id 进循环前固定)→ 清父线检索库残留 →
//   落 adopted 标记。任何一步中断,in_progress 标记使下次打开自动续跑。
//
// 审查确立的不变式:
//   A. rollbackSummariesIfNeeded 扫"当前绑定的书"且不按 source_file 过滤
//      —— 必须先改绑分支自己的书再回滚,顺序不可换
//   B. 标记必须带归属 chat:浅合并继承会把祖先的标记带给子分支,
//      chat 不匹配一律视为脏数据清除
//   C. nothing/declined 不借道回滚(其容差挡死贴水位分支),显式归零
//   D. 所有路径每个写操作前复验 chatId(m5 规范)
//   E. 集合 id 在长循环前解析固定,不依赖执行时刻的 context
// 手动重跑:面板「工具与排查 › 重新检查分支收养」,或控制台执行 window.GrudgeAdoptBranch()

const TAG = "[记恶 分支收养]";
const stripExt = (s) => String(s || "").replace(/\.jsonl?$/i, "");
const GRUDGE_KINDS = ["grudge_summary", "grudge_volume", "grudge_graph"];

// 与 utils.getSmartCollectionId 同一套清洗规则(用于推导父线集合 id)
const sanitizeName = (str) =>
  String(str || "").replace(/[^a-zA-Z0-9@\-\._一-龥]/g, "_");

function getCharNameSafe() {
  try {
    const charData = window.TavernHelper?.RawCharacter?.find({
      name: "current",
    });
    if (charData && charData.name) return charData.name;
    const ctx = SillyTavern.getContext();
    if (ctx.characterId !== undefined && ctx.characters?.[ctx.characterId])
      return ctx.characters[ctx.characterId].name;
  } catch (e) {
    /* 拿不到就算了,启用宽松匹配 */
  }
  return null;
}

// 父线智能集合 id 的候选形态(镜像 utils.getSmartCollectionId 的两种拼法)
function parentSmartIdCandidates(parentBookName) {
  const clean = sanitizeName(stripExt(parentBookName));
  const out = [clean];
  const charName = getCharNameSafe();
  if (charName) out.push(`${sanitizeName(charName)}_${clean}`);
  return out;
}

// 叙事时间兜底:镜像 reflection.js 原生写法 —— 读 chatMetadata.grudge_narrative_time
// (兼容 ISO 字符串),拿不到传显式 0。绝不用墙钟(会污染时间衰减轴)。
function readNarrativeTimeFallback() {
  try {
    const raw = SillyTavern.getContext().chatMetadata?.grudge_narrative_time;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw === "string") {
      const t = new Date(raw).getTime();
      if (Number.isFinite(t) && t > 0) return t;
    }
  } catch (e) {
    /* fallthrough */
  }
  return 0;
}

async function waitForIdle(maxMs = 30000) {
  const start = Date.now();
  while (getIsSummarizing()) {
    if (Date.now() - start > maxMs) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return true;
}

async function writeFlag(guardChatId, flag) {
  const ctx = SillyTavern.getContext();
  if (ctx.chatId !== guardChatId || !ctx.chatMetadata) return false;
  ctx.chatMetadata.grudge_branch_adopted = flag;
  if (typeof ctx.saveMetadata === "function") await ctx.saveMetadata();
  return true;
}

// 从继承的 grudge_rag_active_files 里剔除父线的智能集合 id(否则检索
// 继续打父库,未来楼层的切片从检索侧原路漏回)。names 可传多个来源名
// (源书名+父聊天名 —— 旧改绑迁移出身的父线两者不同,都要清)
async function purgeParentActiveFiles(guardChatId, names) {
  const nameList = (Array.isArray(names) ? names : [names]).filter(Boolean);
  if (!nameList.length) return;
  const ctx = SillyTavern.getContext();
  if (ctx.chatId !== guardChatId || !ctx.chatMetadata) return;
  const list = ctx.chatMetadata["grudge_rag_active_files"];
  if (!Array.isArray(list) || !list.length) return;
  const candidates = nameList.flatMap((n) => parentSmartIdCandidates(n));
  const kept = list.filter((id) => !candidates.includes(String(id)));
  if (kept.length !== list.length) {
    ctx.chatMetadata["grudge_rag_active_files"] = kept;
    console.log(
      `${TAG} 已从检索激活列表剔除父线库 ${list.length - kept.length} 项`,
    );
  }
}

// ------------------------------------------------------------------
// 检测:返回 null(与我无关)/ {mode:"reset",...}(分支但无可收养)
//      / {mode:"adopt", sourceBook, lineage, chapterCount, resume}
// ------------------------------------------------------------------
async function detectBranchState(force = false) {
  if (typeof SillyTavern === "undefined" || !window.TavernHelper) return null;
  const ctx = SillyTavern.getContext();
  const chatId = ctx.chatId;
  const meta = ctx.chatMetadata;
  if (!chatId || !meta) return null;
  if (!meta.main_chat) return null; // 不是分支/存档点

  const flag = meta.grudge_branch_adopted;
  let resume = false;
  let flagParentBook = null;

  if (flag) {
    if (flag.chat !== chatId) {
      // 审查修 B:祖先的标记随浅合并继承下来 —— 视为脏数据,清除后继续检测
      console.log(`${TAG} 清除继承自祖先聊天的收养标记(${flag.chat})`);
      delete meta.grudge_branch_adopted;
    } else if (flag.mode === "in_progress") {
      // 上次收养中断:续跑
      resume = true;
      flagParentBook = flag.parent_book || null;
    } else if (!force) {
      return null; // 本聊天已有完结状态(adopted/declined/reset_only)
    } else {
      flagParentBook = flag.parent_book || null; // force 重来,用记录的父书
    }
  }

  const ownBookName = stripExt(chatId);
  const parentName = stripExt(meta.main_chat);
  let boundBook = null;
  try {
    boundBook = await window.TavernHelper.getChatWorldbookName("current");
  } catch (e) {
    console.warn(`${TAG} 读取绑定失败,中止本次检测(不落任何标记):`, e);
    return null;
  }
  if (SillyTavern.getContext().chatId !== chatId) return null;

  // 审查修 C3:源书解析阶梯 —— 绑定书(非自己) > 标记里记录的父书 > 父聊天同名书
  let sourceBook = null;
  if (boundBook && boundBook !== ownBookName) {
    sourceBook = boundBook;
  } else if (flagParentBook && flagParentBook !== ownBookName) {
    sourceBook = flagParentBook;
  } else {
    const names = window.TavernHelper.getWorldbookNames() || [];
    if (parentName && parentName !== ownBookName && names.includes(parentName))
      sourceBook = parentName;
  }

  // 完全找不到源:已绑自己的书且无父书线索 → 独立聊天,不掺和
  if (!sourceBook) {
    if (resume || force) {
      // 有未完成标记却找不到源书:降级为归零收尾,别让 in_progress 卡死
      return {
        mode: "reset",
        chatId,
        ownBookName,
        parentName,
        sourceBook: null,
        rebindSafe: !boundBook || boundBook === ownBookName,
      };
    }
    return null;
  }

  let entries;
  try {
    entries = await window.TavernHelper.getWorldbook(sourceBook);
  } catch (e) {
    // 审查修:瞬时读挂必须中止而非按 nothing 归零(那会永久放弃父线记忆)
    console.warn(`${TAG} 读取源书 ${sourceBook} 失败,中止本次(下次重检):`, e);
    return null;
  }
  if (SillyTavern.getContext().chatId !== chatId) return null;

  const grudge = (entries || []).filter(
    (e) => e.extra && GRUDGE_KINDS.includes(e.extra.createdBy),
  );
  // 源书里已有归属本分支的章节 → 用户用过旧"改绑迁移",不掺和
  if (
    !resume &&
    !force &&
    grudge.some(
      (e) =>
        e.extra.createdBy === "grudge_summary" &&
        e.extra.source_file === chatId,
    )
  )
    return null;

  // lineage 过滤(审查修 C11 放宽):章节归属 = 源书名 或 直接父聊天名
  const lineage = grudge.filter((e) => {
    if (e.extra.createdBy === "grudge_volume") return true;
    // 图谱单例条目随书走(收养后惰性水位裁剪会自动剪掉"未来"事实)
    if (e.extra.createdBy === "grudge_graph") return true;
    const sf = stripExt(e.extra.source_file);
    return sf === sourceBook || sf === parentName;
  });
  const chapterCount = lineage.filter(
    (e) => e.extra.createdBy === "grudge_summary",
  ).length;

  const bookHasGrudge = grudge.length > 0;
  // 改绑安全性(审查修 C9):源书属于本插件 lineage(有 grudge 条目或书名=父聊天)
  // 才允许把绑定切走;用户手绑的普通 lore 书绝不解绑
  const rebindSafe = bookHasGrudge || sourceBook === parentName;

  if (chapterCount === 0) {
    if (bookHasGrudge) {
      // 书里有别家 lineage 的章节但没有可收养的:告知,不动绑定,只归零指针
      console.warn(
        `${TAG} 源书 ${sourceBook} 内章节均不属于父线 lineage,仅归零指针`,
      );
      if (window.toastr)
        toastr.warning(
          "父线世界书里未找到可收养的记忆章节,已只做指针归零",
          "记恶 分支",
        );
    }
    return {
      mode: "reset",
      chatId,
      ownBookName,
      parentName,
      sourceBook,
      rebindSafe,
    };
  }

  return {
    mode: "adopt",
    chatId,
    ownBookName,
    parentName,
    sourceBook,
    lineage,
    chapterCount,
    rebindSafe,
    resume,
  };
}

// ------------------------------------------------------------------
// 显式归零(审查修 C4:不借道回滚,其容差会挡死贴水位分支):
// 水位指针 -1/0、封卷指针 0、解除全部继承隐藏、清父线检索库
// ------------------------------------------------------------------
async function resetToZero(state, mode) {
  const guard = () => SillyTavern.getContext().chatId === state.chatId;
  if (!guard()) return false;

  // 改绑自己的空书(仅当源书属于本插件 lineage;普通 lore 书保持不动)
  if (state.rebindSafe) {
    const names = window.TavernHelper.getWorldbookNames() || [];
    if (!names.includes(state.ownBookName)) {
      await window.TavernHelper.createWorldbook(state.ownBookName);
    }
    if (!guard()) return false;
    await window.TavernHelper.rebindChatWorldbook("current", state.ownBookName);
  }

  if (!guard()) return false;
  await saveSummaryProgress(-1, 0);

  const ctx = SillyTavern.getContext();
  if (!guard()) return false;
  if (ctx.chatMetadata) ctx.chatMetadata.grudge_last_sealed_volume = 0;

  const chat = ctx.chat || [];
  const lastId = chat.length
    ? (chat[chat.length - 1].message_id ?? chat.length - 1)
    : 0;
  if (!guard()) return false;
  await alignHiddenToWatermark(-1, lastId);

  await purgeParentActiveFiles(state.chatId, [
    state.sourceBook,
    state.parentName,
  ]);

  return writeFlag(state.chatId, {
    mode,
    chat: state.chatId,
    parent_book: state.sourceBook || null,
    at: Date.now(),
  });
}

// ------------------------------------------------------------------
// 重新向量化:幸存切片/卷以世界书原文为源写入分支自己的库。
// 集合 id 进循环前固定(审查修 E);逐条 await(含 BM25),循环内复验 chatId。
// ------------------------------------------------------------------
async function revectorizeAdopted(state) {
  const guard = () => SillyTavern.getContext().chatId === state.chatId;
  const fixedCollectionId = getSmartCollectionId();
  if (!fixedCollectionId) return { ok: 0, fail: 0, aborted: true };

  const entries = await window.TavernHelper.getWorldbook(state.ownBookName);
  let ok = 0;
  let fail = 0;
  let aborted = false;
  const okIds = [];
  const volNarrativeTime = readNarrativeTimeFallback();

  outer: for (const entry of entries || []) {
    if (!entry.extra) continue;

    if (
      entry.extra.createdBy === "grudge_summary" &&
      Array.isArray(entry.extra.history)
    ) {
      for (const h of entry.extra.history) {
        if (!guard()) {
          aborted = true;
          break outer;
        }
        if (h.vectorized !== false) continue;
        const uid = h.unique_id !== undefined ? h.unique_id : h.index;
        if (uid === undefined || uid === null) continue;
        const m = String(entry.content || "").match(
          new RegExp(`<${uid}>([\\s\\S]*?)<\\/${uid}>`),
        );
        if (!m || !m[1].trim()) {
          fail++;
          console.warn(`${TAG} 切片 ${uid} 在条目原文中找不到文本块,跳过`);
          continue;
        }
        try {
          const r = await insertMemory(
            m[1].trim(),
            h.tags || [],
            h.narrative_time,
            fixedCollectionId,
            null,
            uid,
            h.batch_id !== undefined ? h.batch_id : null,
          );
          if (r && r.success === true) {
            ok++;
            okIds.push(uid);
            // BM25 跟建改为逐条 await(fire-and-forget 会用实时 context,
            // 切聊后跨聊天污染;且与收尾标记的 updateWorldbookWith 并发丢写)。
            // 复核修:insertMemory 网络等待期间可能切聊,跟建前再验一次
            if (!guard()) {
              aborted = true;
              break outer;
            }
            try {
              await triggerBm25BuildSingle(
                uid,
                entry.uid,
                h.batch_id,
                h.tags || [],
              );
            } catch (be) {
              console.warn(`${TAG} BM25 跟建失败 ${uid}(不影响向量):`, be);
            }
          } else {
            fail++;
          }
        } catch (e) {
          fail++;
          console.warn(`${TAG} 切片 ${uid} 向量化异常:`, e);
        }
      }
    } else if (entry.extra.createdBy === "grudge_volume") {
      if (!guard()) {
        aborted = true;
        break;
      }
      const vn = Number(
        entry.extra.volume_num ??
          (String(entry.name || "").match(/(\d+)\s*$/) || [])[1],
      );
      const text = String(entry.content || "").trim();
      if (!Number.isFinite(vn) || !text) continue;
      try {
        const r = await insertMemory(
          text,
          ["Volume", "Important"],
          volNarrativeTime,
          fixedCollectionId,
          null,
          `vol_${vn}`,
          null,
        );
        if (r && r.success === true) ok++;
        else fail++;
      } catch (e) {
        fail++;
        console.warn(`${TAG} 卷 vol_${vn} 向量化异常:`, e);
      }
    }
  }

  // 只给"确认写进正确集合"的切片盖章(aborted 后剩余保持 false 可续跑)
  if (okIds.length && guard()) {
    await window.TavernHelper.updateWorldbookWith(state.ownBookName, (es) => {
      es.forEach((e) => {
        if (e.extra && Array.isArray(e.extra.history)) {
          e.extra.history.forEach((h) => {
            const uid = h.unique_id !== undefined ? h.unique_id : h.index;
            if (okIds.includes(uid)) h.vectorized = true;
          });
        }
      });
      return es;
    });
  }
  return { ok, fail, aborted };
}

// ------------------------------------------------------------------
// 收养主流程(可续跑:in_progress 标记先落盘,任何中断下次自动重入)
// ------------------------------------------------------------------
async function adoptNow(state) {
  const guard = () => SillyTavern.getContext().chatId === state.chatId;

  // 0. 先落 in_progress(带父书名)—— 审查修 C3:改绑后中断也能找回源头
  if (
    !(await writeFlag(state.chatId, {
      mode: "in_progress",
      chat: state.chatId,
      parent_book: state.sourceBook,
      at: Date.now(),
    }))
  )
    return { aborted: true };

  // 1. 建自己的书并改绑(必须先于回滚,不变式 A)
  const names = window.TavernHelper.getWorldbookNames() || [];
  if (!names.includes(state.ownBookName)) {
    await window.TavernHelper.createWorldbook(state.ownBookName);
  }
  if (!guard()) return { aborted: true };
  await window.TavernHelper.rebindChatWorldbook("current", state.ownBookName);

  // 2. 清掉本书旧的 grudge 残拷(断点续养/force 重来的幂等保证)
  if (!guard()) return { aborted: true };
  await window.TavernHelper.updateWorldbookWith(state.ownBookName, (es) =>
    es.filter((e) => !(e.extra && GRUDGE_KINDS.includes(e.extra.createdBy))),
  );

  // 3. 复制 lineage 条目(整条克隆,改归属置脏;uid 由 ST 重新分配)
  const copies = state.lineage.map((e) => {
    const c = structuredClone(e);
    delete c.uid;
    c.extra = c.extra || {};
    if (
      c.extra.createdBy === "grudge_summary" ||
      c.extra.createdBy === "grudge_graph"
    )
      c.extra.source_file = state.chatId;
    if (Array.isArray(c.extra.history)) {
      c.extra.history.forEach((h) => {
        h.source_file = state.chatId;
        h.vectorized = false;
        h.is_bm25_synced = false;
      });
    }
    return c;
  });
  if (!guard()) return { aborted: true };
  await window.TavernHelper.createWorldbookEntries(state.ownBookName, copies);

  // 4. 等总结锁空闲后跑回滚(审查修 C1:锁被占时回滚会静默跳过,必须
  // 等待+校验返回值,绝不能在未裁剪的状态下盖"已收养"章)
  if (!guard()) return { aborted: true };
  const idle = await waitForIdle(30000);
  if (!idle) {
    console.warn(`${TAG} 等待总结锁超时,中止(in_progress 保留,下次续跑)`);
    return { aborted: true };
  }
  if (!guard()) return { aborted: true };
  const rb = await rollbackSummariesIfNeeded({ tolerance: 0 });
  if (!rb || (rb.ran !== true && rb.reason !== "not_needed")) {
    console.warn(
      `${TAG} 回滚未执行(${rb ? rb.reason : "无返回"}),中止(下次续跑)`,
    );
    return { aborted: true };
  }

  // 5. 幸存切片/卷重新向量化
  if (!guard()) return { aborted: true };
  const report = await revectorizeAdopted(state);
  if (report.aborted) return { aborted: true };

  // 6. 剔除继承的父线检索库 + 图谱摘要按分支水位重算(复制来的 content
  // 还带着父线"未来"事实)+ 落最终标记
  await purgeParentActiveFiles(state.chatId, [
    state.sourceBook,
    state.parentName,
  ]);
  if (guard()) {
    try {
      await refreshDigestEntry();
    } catch (ge) {
      console.warn(`${TAG} 图谱摘要刷新失败(下批自愈):`, ge);
    }
  }
  const flagged = await writeFlag(state.chatId, {
    mode: "adopted",
    chat: state.chatId,
    parent_book: state.sourceBook,
    at: Date.now(),
    revectorized: { ok: report.ok, fail: report.fail },
  });
  if (!flagged) return { aborted: true };

  return report;
}

// ------------------------------------------------------------------
// 入口:CHAT_CHANGED 后延迟调用;force=true 手动重跑(不预删标记,
// 只在检测阶段无视完结状态 —— 审查修 C10)
// ------------------------------------------------------------------
let _adoptRunning = false;
// 问你怎么处理分支时(对话框开着)和你选了"先不处理"之后,这个聊天还挂在父聊天的世界书上:
// 这期间不能自动总结、不能删楼回退,否则会写进父聊天的书。index.js 据此暂停这两样(只在本次打开网页期间有效,
// 刷新后再打开这个聊天会重新问)
const _undecidedChats = new Set();
export function isBranchUndecided(chatId) {
  try {
    const id = chatId ?? SillyTavern.getContext().chatId;
    return !!id && _undecidedChats.has(id);
  } catch (e) {
    return false;
  }
}

// 三选一:收养父线记忆 / 从零开始 / 先不处理
async function askAdoptChoice(state) {
  return choose({
    title: "这是一个分支聊天",
    icon: "fa-code-branch",
    html: `<div class="gm-dlg-lead">这个聊天是从「${esc(state.sourceBook)}」分出来的,父聊天有 ${esc(state.chapterCount)} 段记忆。要怎么处理?</div>
      <ul>
        <li><b>收养父线记忆</b>:把父聊天的记忆复制一份给这个分支(父聊天的数据不动),剪掉这个分支楼层之后的"未来"记忆,重新建这个分支的检索库。</li>
        <li><b>从零开始</b>:这个分支不用父聊天的记忆——换绑一本空的世界书、总结进度归零、全部楼层解除隐藏。之后想收养,可以在「工具与排查 › 重新检查分支收养」再选。</li>
        <li><b>先不处理</b>:什么都不改,下次打开这个聊天再问。决定之前,这个聊天暂停自动总结和删楼时的总结回退(免得写进父聊天的世界书)。</li>
      </ul>`,
    buttons: [
      { value: "later", text: "先不处理" },
      { value: "reset", text: "从零开始", kind: "danger" },
      { value: "adopt", text: "收养父线记忆", kind: "primary" },
    ],
    escValue: "later",
  });
}

export async function maybeAdoptBranch(force = false) {
  if (_adoptRunning) return;
  _adoptRunning = true;
  try {
    // 🔴 总开关
    if (!isMasterEnabled()) {
      console.log(`${TAG} 总开关关闭,收养检测跳过`);
      return;
    }
    const state = await detectBranchState(force);
    if (!state) return;

    if (state.mode === "reset") {
      console.log(`${TAG} 分支无可收养的父线记忆,执行归零`);
      const done = await resetToZero(state, "reset_only");
      if (done)
        console.log(`${TAG} ✅ 归零完成(水位/封卷/隐藏/检索列表已复位)`);
      return;
    }

    // adopt 模式
    if (getIsSummarizing()) {
      console.log(`${TAG} 总结进行中,本次跳过(标记未动,下次切换重检)`);
      return;
    }

    let choice = "adopt";
    if (!state.resume) {
      _undecidedChats.add(state.chatId);
      try {
        choice = await askAdoptChoice(state);
      } catch (e) {
        choice = "later";
      }
      // 对话框开着时切走了聊天:这次什么都不做,回到那个聊天会再问
      if (SillyTavern.getContext().chatId !== state.chatId) return;
    } else {
      console.log(`${TAG} 检测到未完成的收养,自动续跑(源书 ${state.sourceBook})`);
      if (window.toastr)
        toastr.info("继续上次没做完的分支收养…", "记恶 分支");
    }

    if (choice === "later") {
      console.log(`${TAG} 先不处理(本次不改任何数据;决定前暂停本聊天的自动总结与删楼回退)`);
      if (window.toastr)
        toastr.info("先不处理。决定之前,这个聊天暂停自动总结;想好了到「工具与排查 › 重新检查分支收养」里选。", "记恶 分支");
      return;
    }
    _undecidedChats.delete(state.chatId);

    if (choice === "reset") {
      const done = await resetToZero(state, "declined");
      if (done && window.toastr)
        toastr.info(
          "已从零开始:这个分支从头记忆。想改成收养父线记忆,到「工具与排查 › 重新检查分支收养」。",
          "记恶 分支",
        );
      return;
    }

    if (window.toastr && !state.resume)
      toastr.info("正在收养父线记忆并剪到当前楼层,请稍候…", "记恶 分支");

    const report = await adoptNow(state);
    if (report.aborted) {
      console.warn(
        `${TAG} 收养未完成(标记保持 in_progress,下次打开该分支自动续跑;或「工具与排查 › 重新检查分支收养」)`,
      );
      return;
    }

    const msg = `分支收养完成:重建了 ${report.ok} 段记忆的向量${report.fail ? `,${report.fail} 段失败(保持"未同步",之后可以补)` : ""}`;
    console.log(`${TAG} ✅ ${msg}`);
    if (window.toastr) toastr.success(msg, "记恶 分支");
  } catch (e) {
    console.error(`${TAG} 收养流程异常:`, e);
    if (window.toastr)
      toastr.error(
        "分支收养失败(父聊天的数据没动);再次打开这个分支会自动接着做,或到「工具与排查 › 重新检查分支收养」",
        "记恶 分支",
      );
  } finally {
    _adoptRunning = false;
  }
}

// 手动重跑入口(拒绝过/失败后想再来一次)
// 控制台手动重跑分支收养:GrudgeAdoptBranch()
if (typeof window !== "undefined") {
  window.GrudgeAdoptBranch = () => maybeAdoptBranch(true);
}
