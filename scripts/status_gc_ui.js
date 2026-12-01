// 「状态追踪 › 更多设置 › 状态校准 › 校准规则…」弹窗(2026-11-28 按新面板重做)。
// 改动只在弹窗里,点「保存到本卡」才写进角色卡(grudge_gc_prompts、grudge_gc_settings 两项整份覆盖);
// 「取消」、右上角关闭、Esc 都是放弃全部改动。删除、导入先问一句。
// 以前把条目标题改成「✨破限词」会顺带改全局破限词(暗门),已去掉:新卡默认破限词改在
// 「更多设置 › 旧版(v6)专用 › 新卡默认用的破限词」里明着填。
// 另外导出两个小工具给 status.js 用:writeCardFields(写角色卡)、currentCardAvatar(当前卡的头像文件名)。
import { previewStatusPayload, getStatusSettings, getGCSettings } from "./status_logic.js";
import {
  processMacros,
  objectToYaml,
  applyRegexRules,
  getContextData,
  toStatusView,
  normalizeFloorBody,
  reportIncident,
} from "./utils.js";
// status_logic 的 v7 新导出按名字现取:集成期缺哪个只让预览退回 v6 写法,不拖垮整个设置页
import * as statusLogic from "./status_logic.js";
import { META_ROOT } from "./status_roots.js";
import { stripModuleRoots, projectGcView } from "./status_project.js";
import { renderStamps } from "./v7/derive.js";
import { DEFAULT_STAMP_REGISTRY, buildEffectiveRegistry } from "./v7/registry.js";
import { currentSwipeId, latestStatusFloor, readOwnSnapshot } from "./v7/lineage.js";
import { esc, scope, tag, sw, btn, row, sec, callout, modal, openModal, closeModal, confirm as kitConfirm, toast } from "./mainpanel/kit.js";

function slCall(name, ...args) {
  const f = statusLogic[name];
  if (typeof f !== "function") return undefined;
  try {
    return f(...args);
  } catch (e) {
    console.warn(`[记恶] ${name} 调用失败:`, e);
    return undefined;
  }
}

// ---- 写角色卡(status.js 也用)----

// 当前单个角色卡的头像文件名;群聊或没选角色返回 null
export function currentCardAvatar() {
  try {
    const ctx = SillyTavern.getContext();
    if (ctx?.groupId) return null;
    const id = ctx?.characterId;
    if (id === undefined || id === null || id === "") return null;
    const ch = ctx.characters?.[id];
    return ch ? ch.avatar || `#${id}` : null;
  } catch {
    return null;
  }
}

// 把几项写进当前角色卡的扩展字段。返回 {ok, reason};失败时记一条诊断日志
export async function writeCardFields(fields) {
  let ctx;
  try {
    ctx = SillyTavern.getContext();
  } catch {
    return { ok: false, reason: "酒馆还没准备好" };
  }
  const id = ctx?.characterId;
  if (ctx?.groupId || id === undefined || id === null || id === "") {
    return { ok: false, reason: "现在没有选中单个角色卡(群聊或没选角色)" };
  }
  if (typeof ctx.writeExtensionField !== "function") return { ok: false, reason: "这个版本的酒馆不支持写角色卡扩展字段" };
  const keys = Object.keys(fields || {});
  try {
    for (const k of keys) await ctx.writeExtensionField(id, k, fields[k]);
    return { ok: true, reason: "" };
  } catch (e) {
    console.error("[记恶] 写角色卡失败:", e);
    reportIncident("status_settings", "card_write_failed", String(e?.stack || e).slice(0, 1500), { keys });
    return { ok: false, reason: e?.message || String(e) };
  }
}

// ---- 状态插入位的预览 ----

// 格归属判定与 runner、commit 同一口径(实现期修订七 9):清洗按 statusBodyFor,缓存键带状态正则配置指纹
function v7ClsOpts() {
  const bodyFor = statusLogic.statusBodyFor;
  const key = slCall("getStatusBodyKey");
  return {
    bodyOf: (text, idx) => {
      try {
        const f = typeof bodyFor === "function" ? bodyFor(idx) : null;
        return typeof f === "function" ? f(text) : normalizeFloorBody(text);
      } catch {
        return normalizeFloorBody(text);
      }
    },
    bodyKey: typeof key === "string" && key ? `cfg:${key}` : "fn",
  };
}

// 状态插入位的预览与校准实际发送一致(D0 三 甲 2、13):
// 旧版卡剔除全部模块根、时效戳按原格式补回;新版卡取最新状态楼的校准投影(不含近期目标、没开的模块与旧字段)
function gcStatusPreviewYaml(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  const meta = data[META_ROOT];
  const view = stripModuleRoots(renderStamps(toStatusView(data), meta?.ts, meta?.round, DEFAULT_STAMP_REGISTRY));
  return Object.keys(view).length > 0 ? objectToYaml(view) : "(这一楼没有状态数据)";
}

// 与 runner 同一口径的有效注册表(卡上配置 > 全局 > 代码);设置模块按需动态加载,加载失败时按代码缺省投影
async function v7EffectiveRegistry(activeModules) {
  try {
    const st = await import("./status_v7_settings.js");
    return buildEffectiveRegistry({
      cardConfig: st.getCardModuleConfig?.() ?? null,
      globalConfig: st.getGlobalV7Config?.() ?? null,
      activeModules,
      briefActive: slCall("isBriefActive") === true,
    });
  } catch {
    return null;
  }
}

async function v7GcStatusPreviewYaml() {
  const chat = SillyTavern.getContext()?.chat;
  const list = Array.isArray(chat) ? chat : [];
  const cls = v7ClsOpts();
  const idx = latestStatusFloor(list, cls);
  if (idx < 0) return "(还没有状态)";
  const own = readOwnSnapshot(list, idx, currentSwipeId(list[idx]), cls);
  const active = slCall("getActiveModules");
  const activeModules = Array.isArray(active) ? active : [];
  const view = projectGcView(own?.data ?? {}, { activeModules, registry: await v7EffectiveRegistry(activeModules) });
  return Object.keys(view).length > 0 ? objectToYaml(view) : "(这一楼没有状态数据)";
}

// ---- 弹窗 ----
const MODAL_ID = "grudge-gc-management-modal";
const ROLE_TEXT = { system: "系统", user: "你", assistant: "AI" };

export function openGCManagementModal() {
  document.getElementById(MODAL_ID)?.remove();
  const avatar = currentCardAvatar();
  if (!avatar) {
    toast("warning", "现在没有选中单个角色卡(群聊或没选角色),校准规则存在角色卡里,没法改");
    return;
  }

  // 深拷贝一份:取消就是丢掉这份
  const rawSettings = getGCSettings();
  const gcSettings = JSON.parse(JSON.stringify({ ...rawSettings.gcConfig, prompt_rules: rawSettings.gcPrompts }));
  if (!Array.isArray(gcSettings.regex_list)) gcSettings.regex_list = [];

  // 常驻条目缺了就补(补在前排对应位置)
  const ensureCorePromptsExist = () => {
    const corePrompts = [
      { type: "char_info", enabled: true },
      { type: "user_info", enabled: true },
      { type: "status_placeholder" },
      { type: "chat_context_placeholder", floors: 30 },
    ];
    if (!Array.isArray(gcSettings.prompt_rules)) gcSettings.prompt_rules = [];
    corePrompts.forEach((coreRule, index) => {
      if (!gcSettings.prompt_rules.some((r) => r.type === coreRule.type)) gcSettings.prompt_rules.splice(index, 0, coreRule);
    });
  };
  ensureCorePromptsExist();

  const body = `
    ${callout("这里的改动只在这个窗口里,点「保存到本卡」才写进角色卡;「取消」或关掉窗口就放弃。<br>新版卡只用其中三样:「读最近几楼」、清洗设置、标题以「✨破限词」开头的那一条(当破限;没有这条时,排在最前面的普通条目也算)。其余条目和「带上角色卡 / 你的人设」只对旧版卡有效。")}
    ${sec({ title: "校准时读剧情先怎么清洗" })}
    ${row({
      label: "沿用状态更新的清洗设置",
      desc: "开 = 用「状态模型看到什么」里那套剧情清洗规则和三个开关;关 = 用下面校准专用的这套。",
      ctrl: sw({ id: "gc_toggle_reuse_regex", checked: !!gcSettings.reuse_regex }),
    })}
    <div id="gc_custom_regex_section" class="gm-sub-rows"${gcSettings.reuse_regex ? ' style="display:none"' : ""}>
      ${row({
        label: "校准专用清洗规则",
        stack: true,
        desc: "提取 = 只保留匹配到的部分,排除 = 删掉匹配到的部分。改了下面的预览马上跟着变。",
        ctrl: `<div id="gc_regex_list_container" class="gm-list gm-st-gc-regex"></div><div class="gm-btns">${btn({ id: "btn-gc-add-regex", text: "添加专用清洗规则", icon: "fa-plus", small: true })}</div>`,
      })}
      ${row({ label: "开场白不清洗", desc: "第 0 楼原样读。", ctrl: sw({ id: "gc_skip_layer_zero", checked: !!gcSettings.skip_layer_zero }) })}
      ${row({ label: "你的发言不清洗", desc: "你发的楼原样读。", ctrl: sw({ id: "gc_regex_skip_user", checked: !!gcSettings.regex_skip_user }) })}
      ${row({ label: "不发送你的发言", desc: "只读 AI 的回复。", ctrl: sw({ id: "gc_exclude_user", checked: !!gcSettings.exclude_user }) })}
    </div>
    ${sec({ title: "校准提示词条目", desc: "点条目展开看内容。拖动调整顺序。" })}
    <div class="gm-btns" style="margin-bottom:6px">
      ${btn({ id: "btn-gc-add-prompt", text: "添加条目", icon: "fa-plus", small: true, title: "在末尾加一条空白条目" })}
      ${btn({ id: "btn-gc-import", text: "导入", icon: "fa-file-import", small: true, title: "用 JSON 替换校准提示词(会先问一句)" })}
      ${btn({ id: "btn-gc-export", text: "导出", icon: "fa-file-export", small: true, title: "下载当前的校准提示词" })}
    </div>
    <div id="gc_prompt_list_container" class="gm-list gm-st-gc-prompts"></div>`;
  const footHtml = `<span class="gm-unit">整份覆盖卡上的两项校准设置</span><span class="gm-grow"></span>${btn({ id: "btn-gc-cancel", text: "取消" })}${btn({ id: "btn-gc-save-config", text: "保存到本卡", icon: "fa-id-card", kind: "primary" })}`;
  document.body.insertAdjacentHTML("beforeend", modal({ id: MODAL_ID, title: "校准规则", icon: "fa-broom", width: 780, body, foot: footHtml }));
  const root = document.getElementById(MODAL_ID);
  if (!root) return;
  // 标题旁标一下作用范围
  root.querySelector(".gm-modal-title")?.insertAdjacentHTML("afterend", ` ${scope("card")}`);
  openModal(MODAL_ID);
  const $root = $(root);
  const q = (s) => $root.find(s);

  const closeAndRemove = () => {
    closeModal(MODAL_ID);
    setTimeout(() => document.getElementById(MODAL_ID)?.remove(), 0);
  };

  // ---- 专用清洗规则 ----
  const renderGCRegex = () => {
    const $container = q("#gc_regex_list_container");
    $container.empty();
    if (gcSettings.regex_list.length === 0) {
      $container.html(`<div class="gm-list-empty">还没有专用规则</div>`);
      return;
    }
    gcSettings.regex_list.forEach((rule, idx) => {
      const $item = $(`<div class="gm-list-row gm-st-gc-rrow" data-idx="${idx}">
        <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
        <select class="gm-select gc-regex-type"><option value="extract"${rule.type === "exclude" ? "" : " selected"}>提取</option><option value="exclude"${rule.type === "exclude" ? " selected" : ""}>排除</option></select>
        <input type="text" class="gm-input gc-regex-content" value="${esc(rule.content || "")}" placeholder="正则表达式,可以写成 /内容/标志">
        <button type="button" class="gm-btn plain small gc-regex-delete" title="删除这条规则"><i class="fa-solid fa-trash"></i></button>
      </div>`);
      $item.find(".gc-regex-type").on("change", function () {
        rule.type = $(this).val() === "exclude" ? "exclude" : "extract";
        renderGCPrompts();
      });
      $item.find(".gc-regex-content").on("input", function () {
        rule.content = String($(this).val() ?? "");
        renderGCPrompts();
      });
      $item.find(".gc-regex-delete").on("click", async () => {
        const ok = await kitConfirm({
          title: "删除这条专用清洗规则?",
          items: [`规则:${rule.content || "(空)"}`, "点「保存到本卡」之后才真正删掉;点「取消」可以反悔"],
          okText: "删除",
        });
        if (!ok) return;
        const at = gcSettings.regex_list.indexOf(rule);
        if (at === -1) return;
        gcSettings.regex_list.splice(at, 1);
        renderGCRegex();
        renderGCPrompts();
      });
      $container.append($item);
    });
    if (typeof $container.sortable === "function") {
      try {
        if ($container.data?.("ui-sortable")) $container.sortable("destroy");
        $container.sortable({
          handle: ".gm-handle",
          items: "> .gm-st-gc-rrow",
          stop() {
            const next = [];
            $container.children(".gm-st-gc-rrow").each(function () {
              const old = Number(this.dataset.idx);
              if (gcSettings.regex_list[old]) next.push(gcSettings.regex_list[old]);
            });
            if (next.length === gcSettings.regex_list.length) gcSettings.regex_list = next;
            renderGCRegex();
            renderGCPrompts();
          },
        });
      } catch {
        /* 没有 jQuery UI 时不能拖动 */
      }
    }
  };

  // ---- 预览数据 ----
  let cachedStatus = "读取中…";
  let cachedChar = "读取中…";
  let cachedUser = "读取中…";

  async function loadPreviewData() {
    try {
      const { userPersona, charDesc } = getContextData();
      cachedChar = charDesc || "(没读到角色卡描述)";
      cachedUser = userPersona || "(没读到你的人设)";
      if (slCall("resolveStatusPipeline") === "v7") {
        cachedStatus = await v7GcStatusPreviewYaml();
      } else {
        const result = await previewStatusPayload();
        if (result.sourceFloorId !== -1 && typeof result.sourceFloorId === "number") {
          const vars = window.TavernHelper.getVariables({ type: "message", message_id: result.sourceFloorId });
          // 预览与校准实际发送一致:系统根不给模型看
          cachedStatus = gcStatusPreviewYaml(vars.grudge_data || vars || {});
        } else {
          cachedStatus = "(还没有状态)";
        }
      }
      renderGCPrompts();
    } catch (e) {
      console.error("读预览数据失败:", e);
      cachedStatus = `(读状态失败:${e?.message || e})`;
      renderGCPrompts();
    }
  }

  // 按当前弹窗里的清洗设置清洗最近几楼(只给预览看)
  function getCleanedContext(floors) {
    if (!window.TavernHelper) return [];
    const allMsgs = window.TavernHelper.getChatMessages("0-{{lastMessageId}}", { include_swipes: false });
    if (!allMsgs || allMsgs.length === 0) return [];
    const msgs = allMsgs.slice(-Math.abs(floors));
    let activeRegexList = [];
    let activeSkipZero = false;
    let activeSkipUser = false;
    let activeExcludeUser = false;
    if (gcSettings.reuse_regex) {
      const globalRegexConfig = getStatusSettings()?.regex_settings || {};
      activeRegexList = globalRegexConfig.regex_list || [];
      activeSkipZero = !!globalRegexConfig.skip_layer_zero;
      activeSkipUser = !!globalRegexConfig.regex_skip_user;
      activeExcludeUser = !!globalRegexConfig.exclude_user;
    } else {
      activeRegexList = gcSettings.regex_list || [];
      activeSkipZero = !!gcSettings.skip_layer_zero;
      activeSkipUser = !!gcSettings.regex_skip_user;
      activeExcludeUser = !!gcSettings.exclude_user;
    }
    // 两种写法的规则(regex / content)统一成 applyRegexRules 认的 {type, regex}
    const validRegexes = [];
    activeRegexList.forEach((r) => {
      if (!r || r.enabled === false) return;
      const val = r.regex || r.content || r.pattern || (typeof r === "string" ? r : "");
      if (val) validRegexes.push({ type: r.type || "extract", regex: String(val) });
    });
    const out = [];
    msgs.forEach((msg) => {
      const isUser = msg.is_user || msg.role === "user";
      if (activeExcludeUser && isUser) return;
      let content = msg.message || "";
      if (content) content = processMacros(content);
      const cleanRegex = /^[\s\r\n]*(&gt;|>)[\s\r\n]*/i;
      while (cleanRegex.test(content)) content = content.replace(cleanRegex, "");
      content = content.trim();
      if (!content) return;
      let isSkipped = false;
      if (activeSkipZero && String(msg.message_id) === "0") isSkipped = true;
      if (activeSkipUser && isUser) isSkipped = true;
      // 空规则列表也要跑(内建 recall 剥离无条件生效,二次审查 M7)
      if (!isSkipped) content = String(applyRegexRules(content, validRegexes) || "").trim();
      if (content) out.push({ id: msg.message_id, isUser, isSkipped, content });
    });
    return out;
  }

  // ---- 提示词条目 ----
  const renderGCPrompts = () => {
    const $container = q("#gc_prompt_list_container");
    $container.empty();
    gcSettings.prompt_rules.forEach((rule, idx) => {
      let headHtml = "";
      let bodyHtml = "";
      let fixed = false;
      if (rule.type === "char_info" || rule.type === "user_info") {
        fixed = true;
        const isChar = rule.type === "char_info";
        headHtml = `<span class="gm-grow"><b>${isChar ? "带上角色卡" : "带上你的人设"}</b> ${tag("只对旧版卡有效", "old")}</span>
          <label class="gm-switch gc-prompt-toggle" title="开 = 放进旧版卡的校准请求"><input type="checkbox"${rule.enabled !== false ? " checked" : ""}><span></span></label>`;
        bodyHtml = `<div class="gm-pre">${esc(isChar ? cachedChar : cachedUser)}</div>`;
      } else if (rule.type === "status_placeholder") {
        fixed = true;
        headHtml = `<span class="gm-grow"><b>要校准的状态</b> <span class="gm-unit">锁定条目,这里换成要校准的状态</span></span><i class="fa-solid fa-lock gm-unit" title="锁定条目"></i>`;
        bodyHtml = `<div class="gm-pre">${esc(cachedStatus)}</div>`;
      } else if (rule.type === "chat_context_placeholder") {
        fixed = true;
        const floors = Number(rule.floors) > 0 ? Number(rule.floors) : 30;
        headHtml = `<span class="gm-grow"><b>读最近几楼</b> <span class="gm-unit">校准读的剧情,新旧两版都用</span></span>
          <span class="gm-btns gc-stop"><input type="number" class="gm-input num gc-prompt-floors" min="1" max="500" step="1" value="${esc(floors)}"><span class="gm-unit">楼</span></span>`;
        const ctx = getCleanedContext(floors);
        bodyHtml = ctx.length
          ? `<div class="gm-pre">${esc(ctx.map((m) => `[第 ${m.id} 楼 · ${m.isUser ? "你" : "AI"}${m.isSkipped ? " · 原文,没清洗" : ""}]\n${m.content}`).join("\n\n"))}</div>`
          : `<div class="gm-list-empty">没有剧情,或者全被清洗规则滤掉了</div>`;
      } else {
        const role = ["system", "user", "assistant"].includes(rule.role) ? rule.role : "system";
        headHtml = `<span class="gc-prompt-view gm-grow gm-btns">
            ${tag(ROLE_TEXT[role], "info")}<b class="gm-grow">${rule.title ? esc(rule.title) : '<span class="gm-unit">(没有标题)</span>'}</b>
            <span class="gm-btns gc-stop">
              <button type="button" class="gm-btn plain small gc-prompt-edit-btn" title="改身份和标题"><i class="fa-solid fa-pen"></i></button>
              <button type="button" class="gm-btn plain small gc-prompt-del-btn" title="删除这条"><i class="fa-solid fa-trash"></i></button>
            </span>
          </span>
          <span class="gc-prompt-edit gm-grow gm-btns gc-stop" style="display:none">
            <select class="gm-select gc-prompt-role">${Object.entries(ROLE_TEXT).map(([v, t]) => `<option value="${v}"${v === role ? " selected" : ""}>${t}</option>`).join("")}</select>
            <input type="text" class="gm-input gc-prompt-title" value="${esc(rule.title || "")}" placeholder="条目标题">
            <button type="button" class="gm-btn primary small gc-prompt-confirm-btn" title="确定"><i class="fa-solid fa-check"></i></button>
            <button type="button" class="gm-btn small gc-prompt-cancel-btn" title="取消"><i class="fa-solid fa-xmark"></i></button>
          </span>`;
        bodyHtml = `<textarea class="gm-textarea gc-prompt-content" rows="4" placeholder="条目正文,可以用酒馆宏">${esc(typeof rule.content === "string" ? rule.content : "")}</textarea>`;
      }
      const $item = $(`<div class="gm-list-row gm-st-gc-prow${fixed ? " fixed" : ""}" data-idx="${idx}">
        <div class="gc-prompt-header"><i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>${headHtml}<i class="fa-solid fa-chevron-down gm-unit toggle-icon"></i></div>
        <div class="gc-prompt-body" style="display:none">${bodyHtml}</div>
      </div>`);
      const $body = $item.find(".gc-prompt-body");
      $item.find(".gc-prompt-header").on("click", (e) => {
        if ($(e.target).closest(".gc-stop, button, input, select, .gm-switch").length > 0) return;
        $body.toggle();
        $item.toggleClass("is-open");
      });
      if (rule.type === "char_info" || rule.type === "user_info") {
        $item.find(".gc-prompt-toggle input").on("change", function () {
          rule.enabled = !!$(this).prop("checked");
        });
      }
      if (rule.type === "chat_context_placeholder") {
        $item.find(".gc-prompt-floors").on("change", function () {
          const n = Math.trunc(Number($(this).val()));
          // 0 或乱填都不算(校准时会退回 30 楼):夹到 1–500,框里显示实际存的值
          rule.floors = Number.isFinite(n) ? Math.min(500, Math.max(1, n)) : 30;
          renderGCPrompts();
        });
      }
      if (!fixed) {
        const $view = $item.find(".gc-prompt-view");
        const $edit = $item.find(".gc-prompt-edit");
        $item.find(".gc-prompt-edit-btn").on("click", () => {
          $view.hide();
          $edit.css("display", "flex");
        });
        $item.find(".gc-prompt-cancel-btn").on("click", () => {
          $item.find(".gc-prompt-role").val(rule.role || "system");
          $item.find(".gc-prompt-title").val(rule.title || "");
          $edit.hide();
          $view.css("display", "flex");
        });
        $item.find(".gc-prompt-confirm-btn").on("click", () => {
          // 只改这一条(以前标题恰为「✨破限词」会顺带改全局破限词,已去掉)
          rule.role = String($item.find(".gc-prompt-role").val() || "system");
          rule.title = String($item.find(".gc-prompt-title").val() ?? "");
          renderGCPrompts();
        });
        $item.find(".gc-prompt-del-btn").on("click", async () => {
          const ok = await kitConfirm({
            title: `删除条目「${rule.title || "(没有标题)"}」?`,
            items: ["从校准提示词里删掉这一条", "点「保存到本卡」之后才真正删掉;点「取消」可以反悔"],
            okText: "删除",
          });
          if (!ok) return;
          const at = gcSettings.prompt_rules.indexOf(rule);
          if (at === -1) return;
          gcSettings.prompt_rules.splice(at, 1);
          renderGCPrompts();
        });
        $item.find(".gc-prompt-content").on("input", function () {
          rule.content = String($(this).val() ?? "");
        });
      }
      $container.append($item);
    });
    if (typeof $container.sortable === "function") {
      try {
        if ($container.data?.("ui-sortable")) $container.sortable("destroy");
        $container.sortable({
          handle: ".gm-handle",
          items: "> .gm-st-gc-prow",
          stop() {
            const next = [];
            $container.children(".gm-st-gc-prow").each(function () {
              const old = Number(this.dataset.idx);
              if (gcSettings.prompt_rules[old]) next.push(gcSettings.prompt_rules[old]);
            });
            if (next.length === gcSettings.prompt_rules.length) gcSettings.prompt_rules = next;
            renderGCPrompts();
          },
        });
      } catch {
        /* 没有 jQuery UI 时不能拖动 */
      }
    }
  };

  // ---- 事件 ----
  q("#btn-gc-cancel").on("click", closeAndRemove);
  q("#gc_toggle_reuse_regex").on("change", function () {
    gcSettings.reuse_regex = !!$(this).prop("checked");
    q("#gc_custom_regex_section").toggle(!gcSettings.reuse_regex);
    renderGCPrompts();
  });
  q("#gc_skip_layer_zero").on("change", function () {
    gcSettings.skip_layer_zero = !!$(this).prop("checked");
    renderGCPrompts();
  });
  q("#gc_regex_skip_user").on("change", function () {
    gcSettings.regex_skip_user = !!$(this).prop("checked");
    renderGCPrompts();
  });
  q("#gc_exclude_user").on("change", function () {
    gcSettings.exclude_user = !!$(this).prop("checked");
    renderGCPrompts();
  });
  q("#btn-gc-export").on("click", () => {
    const blob = new Blob([JSON.stringify(gcSettings.prompt_rules, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `记恶_校准提示词_${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14)}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });
  q("#btn-gc-import").on("click", () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (event) => {
        let imported;
        try {
          imported = JSON.parse(String(event.target.result ?? ""));
        } catch {
          toast("error", "导入失败:文件不是合法的 JSON");
          return;
        }
        if (!Array.isArray(imported)) {
          toast("error", "导入失败:内容要是 JSON 数组");
          return;
        }
        const ok = await kitConfirm({
          title: "导入会替换校准提示词,继续?",
          items: ["弹窗里的校准提示词换成文件里的(缺的常驻条目会自动补上)", "建议先点「导出」备份一份", "点「保存到本卡」之后才写进角色卡"],
          okText: "导入",
        });
        if (!ok) return;
        gcSettings.prompt_rules = imported;
        ensureCorePromptsExist();
        renderGCPrompts();
        toast("success", "已导入;记得点「保存到本卡」");
      };
      reader.readAsText(file);
    };
    input.click();
  });
  q("#btn-gc-add-regex").on("click", () => {
    gcSettings.regex_list.push({ type: "extract", content: "" });
    renderGCRegex();
  });
  q("#btn-gc-add-prompt").on("click", () => {
    gcSettings.prompt_rules.push({ type: "normal", role: "system", title: "新条目", content: "" });
    renderGCPrompts();
  });
  q("#btn-gc-save-config").on("click", async function () {
    const now = currentCardAvatar();
    if (now !== avatar) {
      toast("warning", "角色卡已经换了,这些改动属于原来那张卡,没有写入");
      return;
    }
    const $b = $(this);
    $b.prop("disabled", true);
    const res = await writeCardFields({
      grudge_gc_prompts: gcSettings.prompt_rules,
      grudge_gc_settings: {
        reuse_regex: !!gcSettings.reuse_regex,
        skip_layer_zero: !!gcSettings.skip_layer_zero,
        regex_skip_user: !!gcSettings.regex_skip_user,
        exclude_user: !!gcSettings.exclude_user,
        regex_list: gcSettings.regex_list,
      },
    });
    $b.prop("disabled", false);
    if (!res.ok) {
      toast("error", `校准规则没写进角色卡:${res.reason}。窗口里的改动还在,可以再试一次`);
      return;
    }
    toast("success", "校准规则已保存到本卡");
    closeAndRemove();
  });

  renderGCRegex();
  renderGCPrompts();
  loadPreviewData();
}
