import { getGrudgeConfig } from "./api.js";
import { getEffectiveSettings } from "./rag_logic.js";

const PLUGIN_API_URL = "/api/plugins/grudge-rag";

/**
 * 通用函数：调用后端向量插件 (jQuery 版 - 自动处理 CSRF)
 * @param {string} endpoint - 后端路由，例如 "/insert" 或 "/query"
 * @param {object} payload - 发送的数据
 */
// 检索守卫偏好(冷却/身份守卫);键缺失按开启处理。经 callBackend 发出的 POST 请求会自动带上;
// 直接用 $.ajax 调接口的入口需自行附带;不带的请求后端沿用最近一次收到的偏好
export function getGuardConfig() {
  let rag = {};
  try {
    rag =
      SillyTavern.getContext().extensionSettings?.grudge_memory_system?.rag ||
      {};
  } catch (e) {}
  const minutes = Number(rag.cooldown_minutes);
  return {
    cooldown_enabled: rag.cooldown_enabled !== false,
    cooldown_minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 30,
    embed_guard_enabled: rag.embed_guard_enabled !== false,
  };
}

// 冷却横幅刷新用:与 /query 相同的凭据范围(嵌入凭据 + 已启用的重排凭据),后端据此只列相关记录。
// 与其他检索请求一样只放在 POST 请求体里发给本地后端
export function getCooldownQueryPayload() {
  let cfg = {};
  let settings = {};
  try {
    cfg = getGrudgeConfig() || {};
  } catch (e) {}
  try {
    settings = getEffectiveSettings() || {};
  } catch (e) {}
  const rag = cfg?.api?.rag || {};
  const rerank = cfg?.api?.rerank || {};
  return {
    guardConfig: getGuardConfig(),
    apiConfig: { url: rag.url || "", model: rag.model || "", key: rag.key || "" },
    rerankConfig: {
      enabled: settings?.rerank_enabled === true,
      api: { url: rerank.url || "", model: rerank.model || "", key: rerank.key || "" },
    },
  };
}

// 事故/提示文字里出现当前嵌入或重排 key 原文时替换成 ***(不依赖 key 的格式)
export function redactKnownSecrets(text) {
  let s = String(text ?? "");
  let keys = [];
  try {
    const cfg = getGrudgeConfig() || {};
    keys = [cfg?.api?.rag?.key, cfg?.api?.rerank?.key];
  } catch (e) {}
  for (const k of keys) {
    const key = String(k || "");
    if (key.length < 4) continue;
    for (const form of new Set([key, encodeURIComponent(key)])) {
      s = s.split(form).join("***");
    }
  }
  return s;
}

// timeoutMs:默认 30 秒;长任务端点(建库/全量重建等,后端单请求内逐块 embed,
// 合法耗时可达数分钟)传 0 = 不限时。2026-07 修:此前写死 30s,建大知识库必超时,
// 且超时被误报成"无法连接到后端"。
// opts.quiet:失败不弹通用红框,由调用方按错误类型自行提示。
// reject 的 Error 带 kind('timeout' | 'unreachable' | 'http')、status、textStatus、data,
// 调用方据此区分"后端连不上"与"后端返回了错误"。
export async function callBackend(
  endpoint,
  payload,
  method = "POST",
  timeoutMs = 30000,
  opts = {},
) {
  const settings = getGrudgeConfig();
  const apiCredentials = settings?.api?.rag || settings?.rag || {};

  // 🔍 调试日志：看看它到底读到了哪里 (修复后可注释掉)
  // console.log("[记恶 Debug] Config Source:", settings?.api?.rag ? "New (api.rag)" : "Old (rag)", apiCredentials);

  if (method === "POST" && (!apiCredentials.key || !apiCredentials.model)) {
    const errMsg = "缺少 API Key 或 Model 配置，请先在设置面板填写！";
    // 只打印有无,不打印凭据本身(key 在、model 缺时整个对象会带出 key)
    console.error(`[记恶 Debug] ❌ 前端拦截: ${errMsg}`, {
      has_key: !!apiCredentials.key,
      model: apiCredentials.model || "",
      url: apiCredentials.url || "",
    });
    // 强制弹窗
    if (window.toastr) toastr.error(errMsg, "记恶 API 拦截");
    throw new Error(errMsg);
  }

  // GET 的 data 会被拼进 URL 查询串,含 key 的 apiConfig 绝不能随 GET 发出
  const isGet = String(method).toUpperCase() === "GET";
  const requestBody = isGet
    ? { ...(payload || {}) }
    : {
        guardConfig: getGuardConfig(),
        ...payload,
        apiConfig: {
          source: apiCredentials.source,
          url: apiCredentials.url,
          key: apiCredentials.key,
          model: apiCredentials.model,
        },
      };
  const ajaxData = isGet
    ? Object.keys(requestBody).length
      ? requestBody
      : undefined
    : JSON.stringify(requestBody);

  return new Promise((resolve, reject) => {
    $.ajax({
      url: `${PLUGIN_API_URL}${endpoint}`,
      type: method,
      contentType: "application/json",
      data: ajaxData,
      timeout: timeoutMs, // 默认30秒;长任务端点传 0 不限时
      success: (data) => {
        resolve(data);
      },
      error: (jqXHR, textStatus, errorThrown) => {
        let errMsg = "未知错误";
        let kind = "http";
        let errData = null;

        // 修:timeout 时 jqXHR.status 也是 0,必须先判 timeout 再判连接失败,
        // 否则超时被误报成"无法连接到后端"
        if (textStatus === "timeout") {
          kind = "timeout";
          errMsg = `请求超过 ${Math.round(timeoutMs / 1000)}s 超时(后端任务可能仍在继续执行,稍后可刷新查看结果)。`;
        } else if (jqXHR.status === 0) {
          kind = "unreachable";
          errMsg = "无法连接到后端服务器 (请检查 Node.js 后端是否启动)。";
        } else {
          try {
            errData = JSON.parse(jqXHR.responseText);
            errMsg = errData.message || errData.error || errMsg;
          } catch (e) {
            const rawText = jqXHR.responseText || jqXHR.statusText || "";
            errMsg = rawText
              .replace(/<[^>]*>?/gm, "")
              .trim()
              .replace(/\s+/g, " ")
              .substring(0, 150);
            if (!errMsg) errMsg = `HTTP Error ${jqXHR.status}`;
          }
        }

        console.error(`[记恶 Debug] ❌ Backend Error:`, errMsg);
        // 失败直接弹窗
        if (!opts.quiet && window.toastr)
          toastr.error(errMsg, "记恶 向量接口报错");
        const err = new Error(errMsg);
        err.kind = kind;
        err.status = jqXHR.status;
        err.textStatus = textStatus;
        err.data = errData;
        reject(err);
      },
    });
  });
}

export async function getAvailableCollections() {
  const settings = getEffectiveSettings();
  if (settings && settings.rag_enabled === false) {
    return []; // 直接返回空数组
  }
  try {
    return await callBackend("/list", {}, "GET");
    // 注意：如果你之前的 callBackend 只支持 POST，
    // 你可能需要简单修改 callBackend 支持 GET，或者这里直接用 $.get
    // 下面是直接用 $.ajax 的写法，或者你修改 callBackend
  } catch (e) {
    console.error("获取列表失败", e);
    return [];
  }
}

// 服务器上的全部向量库名;读不到时抛错(带原因),界面据此区分"一个库都没有"和"读不到列表"(2026-11-28)
export async function listCollections() {
  const settings = getEffectiveSettings();
  if (settings && settings.rag_enabled === false) {
    throw new Error("记忆检索关着(检索开关卡里的「启用记忆检索」),打开后才能读库列表");
  }
  const res = await callBackend("/list", {}, "GET", 30000, { quiet: true });
  if (!Array.isArray(res)) throw new Error("后端返回的不是库列表");
  return res;
}

// 🟢 新增：物理删除整个 Collection 文件夹
export async function deleteCollection(collectionId) {
  const settings = getEffectiveSettings(); // 获取当前配置
  if (settings && settings.rag_enabled === false) {
    console.warn("[记恶 RAG] 总开关已关闭，拦截数据库删除。");
    return { success: false, message: "RAG Disabled" };
  }
  if (!collectionId) return;

  try {
    const response = await callBackend("/delete_collection", {
      collectionId: collectionId,
    });
    console.log(`[记恶 Client] 数据库删除响应:`, response);
    return response;
  } catch (err) {
    console.error("[记恶 Client] 数据库删除失败:", err);
    if (window.toastr) {
      toastr.error("后端删除失败: " + err.message);
    }
    return { success: false };
  }
}

// ==========================================
// 向量库身份("模型·维度"徽章)
// ==========================================
function escAttr(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 只发嵌入模型的 url 与模型名(后端据此给出当前维度),不发 key
export async function fetchEmbedMeta(ids) {
  const list = [...new Set((ids || []).filter(Boolean))];
  const empty = { libs: {}, current: null };
  if (!list.length) return empty;
  let cfg = {};
  try {
    cfg = getGrudgeConfig()?.api?.rag || {};
  } catch (e) {}
  return new Promise((resolve) => {
    $.ajax({
      url: `${PLUGIN_API_URL}/embed_meta`,
      type: "POST",
      contentType: "application/json",
      data: JSON.stringify({
        ids: list,
        apiConfig: { url: cfg.url || "", model: cfg.model || "" },
      }),
      timeout: 15000,
      success: (d) => resolve(d && d.libs ? d : empty),
      error: () => resolve(empty),
    });
  });
}

// 库身份徽章(面板配色的小标签 gm-tag;对不上当前向量模型时标黄)
export function renderEmbedIdentityBadge(info, current) {
  if (!info || info.exists === false) return "";
  if (info.empty) {
    return `<span class="gm-tag warn" title="空库:里面一条向量都没有">空库</span>`;
  }
  const rawModel = String(info.model || "unknown");
  const shortModel =
    rawModel === "unknown" ? "未知模型" : rawModel.split("/").pop();
  const dims = Array.isArray(info.dims) && info.dims.length ? info.dims : null;
  const dimText = info.mixed && dims ? dims.join("/") : info.dim ? `${info.dim}` : "维度未知";
  const curDim = current && current.dim ? current.dim : null;
  // 混维库只要库内有当前维度的条目就能检索(只用同维度条目)
  const mismatch = !!(
    curDim &&
    info.dim &&
    (info.mixed && dims ? !dims.includes(curDim) : info.dim !== curDim)
  );
  const warn = mismatch || info.legacy || info.mixed || info.mixed_model;
  const notes = [];
  if (mismatch)
    notes.push(
      info.mixed
        ? `库内没有当前嵌入模型维度 ${curDim} 的条目`
        : `与当前嵌入模型维度 ${curDim} 不符,检索时会被跳过`,
    );
  if (info.legacy) notes.push("旧版 3072 维遗留库");
  if (info.mixed) notes.push("库内向量维度不一致:检索只用与当前模型同维度的条目,建议完整重建");
  if (info.mixed_model) notes.push("库内混有其他嵌入模型写入的向量,建议用当前模型重建");
  if (info.backfilled) notes.push("身份由库内多数条目的维度回填,模型未知");
  const title = `存这个库用的向量模型:${rawModel} · ${dimText} 维${info.host ? ` @ ${info.host}` : ""}${notes.length ? `\n${notes.join("\n")}` : ""}`;
  return `<span class="gm-tag${warn ? " warn" : ""}" title="${escAttr(title)}">${escAttr(shortModel)}·${escAttr(dimText)}</span>`;
}

export function embedBadgePlaceholder(id) {
  return `<span class="grudge-embed-badge" data-lib="${escAttr(id)}"></span>`;
}

// 先渲染占位,再批量取身份回填,不拖慢列表首屏。root 可以是 jQuery 对象,也可以是页面元素
export async function fillEmbedBadges(root) {
  try {
    const els = root?.jquery ? root.find(".grudge-embed-badge").toArray() : [...(root?.querySelectorAll?.(".grudge-embed-badge") || [])];
    if (!els.length) return;
    const meta = await fetchEmbedMeta(els.map((el) => el.getAttribute("data-lib")));
    for (const el of els) {
      el.innerHTML = renderEmbedIdentityBadge(meta.libs?.[el.getAttribute("data-lib")], meta.current);
    }
  } catch (e) {
    console.warn("[记恶 RAG] 库身份徽章加载失败(不影响列表):", e);
  }
}

export function getChatKbFiles() {
  const context = SillyTavern.getContext();
  if (!context.chatId || !context.chatMetadata) return [];
  return context.chatMetadata["grudge_kb_active_files"] || [];
}
