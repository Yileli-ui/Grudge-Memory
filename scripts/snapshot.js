// =============================================================================
// 记恶 记忆快照轨 (Snapshot Track) — 借鉴 Memory Wizard 自动版本链 (2026-06)
// =============================================================================
// 把当前聊天的 记恶 记忆状态(世界书切片/卷/画像/知识 + 当前状态变量 + settings)
// 打包成带时间戳的 JSON,经后端存进 plugins/grudge-rag/data/snapshots/<chat>/,
// 滚动保留最近 30 份 —— 出问题可回滚到任意时点,替代手动 cp 备份。
// 直接 fetch(不走 callBackend,快照无需 API key)。失败只 warn 不阻塞。

const SNAP_API = "/api/plugins/grudge-rag";

// 收集当前聊天的 记恶 记忆逻辑快照(不含向量二进制——向量可从切片重建)
async function collectGrudgeSnapshot() {
  const out = { worldbook: [], status: null, settings: null };
  try {
    if (window.TavernHelper) {
      const wbName = window.TavernHelper.getChatWorldbookName("current");
      if (wbName) {
        const entries = await window.TavernHelper.getWorldbook(wbName);
        out.worldbook = (entries || [])
          .filter(
            (e) =>
              (e.extra &&
                (e.extra.createdBy === "grudge_summary" ||
                  e.extra.createdBy === "grudge_volume")) ||
              /^(GRUDGE_|chapter_|\[grudge)/i.test(e.name || ""),
          )
          .map((e) => ({
            name: e.name,
            comment: e.comment,
            content: e.content,
            extra: e.extra,
            keys: e.keys,
            enabled: e.enabled,
          }));
      }
    }
  } catch (e) {
    console.warn("[记恶 Snapshot] 世界书收集失败:", e);
  }
  try {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    const last = chat[chat.length - 1];
    if (last && window.TavernHelper) {
      const mid =
        last.message_id !== undefined ? last.message_id : chat.length - 1;
      const vars = window.TavernHelper.getVariables({
        type: "message",
        message_id: mid,
      });
      out.status = (vars && vars.grudge_data) || null;
    }
  } catch (e) {
    console.warn("[记恶 Snapshot] 状态收集失败:", e);
  }
  try {
    out.settings =
      SillyTavern.getContext().extensionSettings?.grudge_memory_system || null;
  } catch {}
  return out;
}

// 存一份快照(label 标注触发来源,如 'volume'/'manual')
export async function saveGrudgeSnapshot(label = "") {
  try {
    const chatId = SillyTavern.getContext().chatId;
    if (!chatId) return;
    const payload = await collectGrudgeSnapshot();
    // 空快照不存(世界书无 grudge 条目 + 无状态)
    if (!payload.worldbook.length && !payload.status) return;
    const r = await fetch(`${SNAP_API}/snapshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId, payload, label }),
    });
    if (r.ok) {
      const d = await r.json();
      console.log(
        `[记恶 Snapshot] 📸 已存(${label || "auto"}),共 ${d.total} 份`,
      );
    }
  } catch (e) {
    console.warn("[记恶 Snapshot] 保存失败(不影响主流程):", e);
  }
}

export async function listGrudgeSnapshots() {
  try {
    const chatId = SillyTavern.getContext().chatId;
    if (!chatId) return [];
    const r = await fetch(
      `${SNAP_API}/snapshot/list?chatId=${encodeURIComponent(chatId)}`,
    );
    return r.ok ? await r.json() : [];
  } catch {
    return [];
  }
}

export async function getGrudgeSnapshot(file) {
  try {
    const chatId = SillyTavern.getContext().chatId;
    if (!chatId || !file) return null;
    const r = await fetch(
      `${SNAP_API}/snapshot/get?chatId=${encodeURIComponent(chatId)}&file=${encodeURIComponent(file)}`,
    );
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}
