// 记恶主控制面板的公共组件(2026-11-28 面板重做)。
// 一律返回 HTML 字符串(各页模块沿用 jQuery 拼模板的写法),加几个行为函数:确认框、输入框、改动标记。
// 样式类名统一 gm- 开头,定义在 style.css 的"主面板"一节;颜色变量挂在 .gm-theme 上(面板和弹窗层都带它)。
//
// 约定(各页模块都按这个写):
//  · 卡片 card({...});卡里每个设置一行 row({...});低频的收进 more({...})。
//  · 作用范围徽章 scope('global'|'card'|'chat'|'floor'|'once')。
//  · 改了即生效的控件(开关自己会存的)加 data-instant,不会被标成"有改动未保存"。
//  · 卡片底部的保存按钮加 data-save;点了会清掉这张卡的改动标记。保存可能失败的,改加 data-save-manual,
//    存成功后自己调 clearDirty(卡片元素)。
//  · 会删数据、覆盖数据、整批调模型的操作,先 await confirm({...}),拿到 true 再做。
//  · 不再用浏览器原生 confirm()/prompt()/alert()。

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SCOPE_TEXT = { global: "全局", card: "本卡", chat: "本聊天", floor: "本楼", once: "一次性操作" };
export function scope(kind, title) {
  if (!kind) return "";
  const t = SCOPE_TEXT[kind] || kind;
  const tip = title || { global: "对所有聊天生效", card: "只对这张角色卡生效,存在角色卡里", chat: "只对当前这个聊天生效", floor: "只对某一楼生效", once: "点一次做一次,不保存设置" }[kind] || "";
  return `<span class="gm-scope ${esc(kind)}"${tip ? ` title="${esc(tip)}"` : ""}>${esc(t)}</span>`;
}

export function tag(text, cls = "") {
  return `<span class="gm-tag${cls ? " " + cls : ""}">${esc(text)}</span>`;
}

function attrs(obj) {
  if (!obj) return "";
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== false)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${esc(v)}"`))
    .join("");
}

// ---------- 控件 ----------
export function sw({ id, checked = false, instant = false, title, attrs: a } = {}) {
  return `<label class="gm-switch"${title ? ` title="${esc(title)}"` : ""}><input type="checkbox"${id ? ` id="${esc(id)}"` : ""}${checked ? " checked" : ""}${instant ? " data-instant" : ""}${attrs(a)}><span></span></label>`;
}

export function num({ id, value = "", min, max, step, placeholder, unit, width, instant = false, attrs: a } = {}) {
  const input = `<input type="number" class="gm-input num"${id ? ` id="${esc(id)}"` : ""} value="${esc(value)}"${min !== undefined ? ` min="${esc(min)}"` : ""}${max !== undefined ? ` max="${esc(max)}"` : ""}${step !== undefined ? ` step="${esc(step)}"` : ""}${placeholder ? ` placeholder="${esc(placeholder)}"` : ""}${width ? ` style="width:${esc(width)}"` : ""}${instant ? " data-instant" : ""}${attrs(a)}>`;
  return unit ? `${input}<span class="gm-unit">${esc(unit)}</span>` : input;
}

export function txt({ id, value = "", placeholder, wide = false, type = "text", instant = false, attrs: a } = {}) {
  return `<input type="${esc(type)}" class="gm-input${wide ? " wide" : ""}"${id ? ` id="${esc(id)}"` : ""} value="${esc(value)}"${placeholder ? ` placeholder="${esc(placeholder)}"` : ""}${instant ? " data-instant" : ""}${attrs(a)}>`;
}

// options: [{v, t}] 或 [[v, t]] 或 ["v"]
export function sel({ id, options = [], value, instant = false, attrs: a } = {}) {
  const opts = options
    .map((o) => {
      const v = Array.isArray(o) ? o[0] : typeof o === "object" ? o.v : o;
      const t = Array.isArray(o) ? o[1] : typeof o === "object" ? o.t : o;
      return `<option value="${esc(v)}"${String(v) === String(value) ? " selected" : ""}>${esc(t)}</option>`;
    })
    .join("");
  return `<select class="gm-select"${id ? ` id="${esc(id)}"` : ""}${instant ? " data-instant" : ""}${attrs(a)}>${opts}</select>`;
}

// 带文字的勾选框(一行里的小开关用 sw,列表里、按钮旁的勾选用这个)
export function chk({ id, checked = false, text = "", instant = false, title, attrs: a } = {}) {
  return `<label class="gm-checkline"${title ? ` title="${esc(title)}"` : ""}><input type="checkbox"${id ? ` id="${esc(id)}"` : ""}${checked ? " checked" : ""}${instant ? " data-instant" : ""}${attrs(a)}>${esc(text)}</label>`;
}

export function area({ id, value = "", placeholder, rows = 5, mono = true, instant = false, attrs: a } = {}) {
  return `<textarea class="gm-textarea${mono ? "" : " prose"}"${id ? ` id="${esc(id)}"` : ""} rows="${esc(rows)}"${placeholder ? ` placeholder="${esc(placeholder)}"` : ""}${instant ? " data-instant" : ""}${attrs(a)}>${esc(value)}</textarea>`;
}

// kind: '' | 'primary' | 'danger' | 'plain';small: 小号
export function btn({ id, text = "", icon, kind = "", small = false, title, save = false, saveManual = false, attrs: a } = {}) {
  const cls = ["gm-btn", kind, small ? "small" : ""].filter(Boolean).join(" ");
  return `<button type="button" class="${cls}"${id ? ` id="${esc(id)}"` : ""}${title ? ` title="${esc(title)}"` : ""}${save ? " data-save" : ""}${saveManual ? " data-save-manual" : ""}${attrs(a)}>${icon ? `<i class="fa-solid ${esc(icon)}"></i>` : ""}${text ? `<span>${esc(text)}</span>` : ""}</button>`;
}

export function iconBtn({ id, icon, title, kind = "plain", attrs: a } = {}) {
  return btn({ id, icon, title, kind, small: true, attrs: a });
}

// ---------- 版式 ----------
// label 可以是纯文字;desc 一句大白话说明;ctrl 是控件 HTML;stack=true 时控件在下面占满一行(文本框、列表)
export function row({ label, desc, scope: sc, ctrl = "", stack = false, id, cls = "", labelExtra = "", attrs: a } = {}) {
  return `<div class="gm-row${stack ? " stack" : ""}${cls ? " " + cls : ""}"${id ? ` id="${esc(id)}"` : ""}${attrs(a)}>
  <div class="gm-row-text"><div class="gm-row-label">${esc(label)}${sc ? " " + scope(sc) : ""}${labelExtra}</div>${desc ? `<div class="gm-row-desc">${desc}</div>` : ""}</div>
  <div class="gm-row-ctrl">${ctrl}</div>
</div>`;
}

export function subRows(html) {
  return `<div class="gm-sub-rows">${html}</div>`;
}

// 卡片:title 标题;sub 一句说明;scope 徽章;headExtra 标题栏右侧的控件(如总开关);body 内容;foot 底栏(foot() 生成)
export function card({ id, icon, title, sub, scope: sc, headExtra = "", body = "", foot: f = "", jump, cls = "", attrs: a } = {}) {
  return `<div class="gm-card${cls ? " " + cls : ""}"${id ? ` id="${esc(id)}"` : ""}${jump ? ` data-gm-jump="${esc(jump)}"` : ""}${attrs(a)}>
  <div class="gm-card-head"><div class="gm-grow"><h3 class="gm-card-title">${icon ? `<i class="fa-solid ${esc(icon)}"></i>` : ""}${esc(title)}</h3>${sub ? `<div class="gm-card-sub">${sub}</div>` : ""}</div>${sc ? scope(sc) : ""}${headExtra}</div>
  ${body ? `<div class="gm-card-body">${body}</div>` : ""}
  ${f}
</div>`;
}

// 卡片底栏:left 左侧的次要按钮;right 右侧(一般是保存按钮)
export function foot({ left = "", right = "", note = "" } = {}) {
  return `<div class="gm-card-foot">${left}${note ? `<span class="gm-unit">${note}</span>` : ""}<span class="gm-dirty"><i class="fa-solid fa-circle-exclamation"></i>有改动未保存</span><span class="gm-grow"></span>${right}</div>`;
}

// 保存按钮的常用写法:global=保存(全局),card=保存到本卡
export function saveBtn({ id, scope: sc = "global", text, manual = false } = {}) {
  const t = text || (sc === "card" ? "保存到本卡" : "保存");
  return btn({ id, text: t, icon: sc === "card" ? "fa-id-card" : "fa-floppy-disk", kind: "primary", save: !manual, saveManual: manual });
}

// 折叠区:页底"更多设置"或卡内次要设置;title 标题;hint 一行灰字说明里面有什么
export function more({ id, title = "更多设置", hint = "", body = "", open = false, big = false, jump } = {}) {
  return `<details class="gm-more${big ? " gm-card big" : ""}"${id ? ` id="${esc(id)}"` : ""}${open ? " open" : ""}${jump ? ` data-gm-jump="${esc(jump)}"` : ""}><summary><span class="gm-more-title">${esc(title)}</span>${hint ? ` <span class="gm-more-hint">${esc(hint)}</span>` : ""}</summary><div class="gm-more-body">${body}</div></details>`;
}

// "更多设置"里的小节标题
export function sec({ title, desc, scope: sc, id } = {}) {
  return `<div class="gm-sec"${id ? ` id="${esc(id)}"` : ""}><div class="gm-sec-title">${esc(title)}${sc ? " " + scope(sc) : ""}</div>${desc ? `<div class="gm-sec-desc">${desc}</div>` : ""}</div>`;
}

export function callout(html, kind = "") {
  return `<div class="gm-callout${kind ? " " + kind : ""}"><i class="fa-solid ${kind === "warn" || kind === "danger" ? "fa-triangle-exclamation" : "fa-circle-info"}"></i><div>${html}</div></div>`;
}

export function readout(items) {
  return `<div class="gm-readout">${items
    .map((it) => `<div class="gm-readout-item"${it.id ? ` id="${esc(it.id)}"` : ""}><div class="k">${esc(it.k)}</div><div class="v">${it.v ?? "—"}${it.small ? ` <small>${it.small}</small>` : ""}</div></div>`)
    .join("")}</div>`;
}

export function btns(...items) {
  return `<div class="gm-btns">${items.join("")}</div>`;
}

export function list(innerHtml, { id, empty = "还没有内容" } = {}) {
  return `<div class="gm-list"${id ? ` id="${esc(id)}"` : ""}>${innerHtml || `<div class="gm-list-empty">${esc(empty)}</div>`}</div>`;
}

// 面板内弹窗(替代各页自己写的模态框):open/close 用 openModal/closeModal
export function modal({ id, title, icon, body = "", foot: f = "", width = 640, cls = "" } = {}) {
  return `<div class="gm-modal-mask gm-theme${cls ? " " + cls : ""}" id="${esc(id)}" style="display:none" data-gm-modal>
  <div class="gm-modal" style="width:min(${Number(width) || 640}px, calc(100vw - 24px))">
    <div class="gm-modal-head">${icon ? `<i class="fa-solid ${esc(icon)}"></i>` : ""}<span class="gm-modal-title">${esc(title)}</span><span class="gm-grow"></span><button type="button" class="gm-icon-btn" data-gm-close title="关闭"><i class="fa-solid fa-xmark"></i></button></div>
    <div class="gm-modal-body">${body}</div>
    ${f ? `<div class="gm-modal-foot">${f}</div>` : ""}
  </div>
</div>`;
}

export function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.parentElement !== layer()) layer().appendChild(el);
  el.style.display = "grid";
}
export function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = "none";
}

// ---------- 弹窗层(确认框/输入框):挂在 body 上,面板关着时也能用 ----------
function layer() {
  let el = document.getElementById("gm-layer");
  if (!el) {
    el = document.createElement("div");
    el.id = "gm-layer";
    el.className = "gm-theme";
    document.body.appendChild(el);
    el.addEventListener("click", (e) => {
      const close = e.target.closest("[data-gm-close]");
      if (close) {
        const m = close.closest("[data-gm-modal]");
        if (m) m.style.display = "none";
      }
    });
    // Esc 关掉最上面那个面板内弹窗(确认框/输入框有自己的 Esc 处理,先于这里)
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const open = [...el.querySelectorAll("[data-gm-modal]")].filter((m) => m.style.display !== "none");
      const top = open[open.length - 1];
      if (top) {
        e.stopImmediatePropagation(); // 别让外壳的 Esc 接着把整个面板也关了
        top.style.display = "none";
      }
    });
  }
  return el;
}

// 现在有没有开着的面板内弹窗或确认框(外壳据此决定 Esc 关不关整个面板)
export function anyModalOpen() {
  const el = document.getElementById("gm-layer");
  if (!el) return false;
  return [...el.children].some((m) => m.style.display !== "none" && (m.matches("[data-gm-modal]") || m.classList.contains("gm-modal-mask")));
}

// 测试钩子:Node 单元测试里没有真页面,设置 globalThis.__gmAutoDialog = (info) => 结果 后,确认框/输入框/多选框
// 不画界面、直接返回它给的结果(info = {kind:'confirm'|'prompt'|'alert'|'choose', title, ...})
function autoDialog(info) {
  const hook = globalThis.__gmAutoDialog;
  if (typeof hook !== "function") return undefined;
  try {
    return { value: hook(info) };
  } catch (e) {
    return { value: info.kind === "prompt" || info.kind === "choose" ? null : false };
  }
}

function dialog({ title, html, okText = "确定", cancelText = "取消", danger = false, icon, input }) {
  const auto = autoDialog({ kind: input ? "prompt" : cancelText ? "confirm" : "alert", title, html, input, okText });
  if (auto) return Promise.resolve(auto.value);
  return new Promise((resolve) => {
    const root = layer();
    const mask = document.createElement("div");
    mask.className = "gm-modal-mask gm-theme";
    mask.style.display = "grid";
    mask.innerHTML = `<div class="gm-modal" role="dialog" aria-modal="true" style="width:min(520px, calc(100vw - 24px))">
      <div class="gm-modal-head"><i class="fa-solid ${esc(icon || (danger ? "fa-triangle-exclamation" : "fa-circle-question"))}${danger ? " danger" : ""}"></i><span class="gm-modal-title">${esc(title)}</span></div>
      <div class="gm-modal-body">${html || ""}${input ? `<input class="gm-input wide gm-dialog-input" value="${esc(input.value || "")}" placeholder="${esc(input.placeholder || "")}">` : ""}</div>
      <div class="gm-modal-foot">${cancelText ? `<button type="button" class="gm-btn gm-dlg-cancel">${esc(cancelText)}</button>` : ""}<button type="button" class="gm-btn ${danger ? "danger" : "primary"} gm-dlg-ok">${esc(okText)}</button></div>
    </div>`;
    root.appendChild(mask);
    const inputEl = mask.querySelector(".gm-dialog-input");
    const done = (v) => {
      mask.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(input ? null : false);
      } else if (e.key === "Enter" && (input || document.activeElement === mask.querySelector(".gm-dlg-ok"))) {
        e.stopPropagation();
        done(input ? inputEl.value : true);
      }
    };
    document.addEventListener("keydown", onKey, true);
    mask.querySelector(".gm-dlg-ok").addEventListener("click", () => done(input ? inputEl.value : true));
    mask.querySelector(".gm-dlg-cancel")?.addEventListener("click", () => done(input ? null : false));
    setTimeout(() => (inputEl || mask.querySelector(".gm-dlg-ok")).focus(), 30);
  });
}

// 确认框:items 是"会发生什么"的条目(纯文字,自动转义);html 可替代 items 直接给内容
export function confirm({ title, items = [], html, okText = "确定", cancelText = "取消", danger = true } = {}) {
  const body = html ?? (items.length ? `<div class="gm-dlg-lead">会发生这些事:</div><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  return dialog({ title, html: body, okText, cancelText, danger });
}

// 多个选项的确认框:buttons=[{value, text, kind:'primary'|'danger'|''}](按显示顺序,通常把推荐的放最后);
// 返回点中的 value;按 Esc 返回 escValue(缺省 null)
export function choose({ title, html = "", items = [], buttons = [], escValue = null, icon = "fa-circle-question" } = {}) {
  const auto = autoDialog({ kind: "choose", title, html, buttons: buttons.map((b) => b.value) });
  if (auto) return Promise.resolve(auto.value);
  return new Promise((resolve) => {
    const root = layer();
    const mask = document.createElement("div");
    mask.className = "gm-modal-mask gm-theme";
    mask.style.display = "grid";
    const body = html || (items.length ? `<ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
    mask.innerHTML = `<div class="gm-modal" role="dialog" aria-modal="true" style="width:min(580px, calc(100vw - 24px))">
      <div class="gm-modal-head"><i class="fa-solid ${esc(icon)}"></i><span class="gm-modal-title">${esc(title)}</span></div>
      <div class="gm-modal-body">${body}</div>
      <div class="gm-modal-foot">${buttons.map((b, i) => `<button type="button" class="gm-btn${b.kind ? " " + esc(b.kind) : ""}" data-choice="${i}">${esc(b.text)}</button>`).join("")}</div>
    </div>`;
    root.appendChild(mask);
    const done = (v) => {
      mask.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(escValue);
      }
    };
    document.addEventListener("keydown", onKey, true);
    mask.querySelectorAll("[data-choice]").forEach((btnEl) =>
      btnEl.addEventListener("click", () => done(buttons[Number(btnEl.dataset.choice)]?.value ?? escValue)),
    );
  });
}

// 输入框:返回输入的文字,取消返回 null
export function prompt({ title, text, value = "", placeholder = "", okText = "确定" } = {}) {
  return dialog({ title, html: text ? `<div class="gm-dlg-lead">${esc(text)}</div>` : "", okText, danger: false, icon: "fa-pen", input: { value, placeholder } });
}

// 提示框:只有一个按钮
export function alertBox({ title, text, html, okText = "知道了" } = {}) {
  return dialog({ title, html: html ?? `<div class="gm-dlg-lead">${esc(text || "")}</div>`, okText, cancelText: "", danger: false, icon: "fa-circle-info" });
}

export function toast(kind, text, title = "记恶") {
  const t = window.toastr;
  if (!t) return;
  (t[kind] || t.info).call(t, text, title);
}

// ---------- 改动标记 ----------
export function markDirty(cardEl) {
  cardEl?.classList?.add("is-dirty");
}
export function clearDirty(cardEl) {
  cardEl?.classList?.remove("is-dirty");
}
export function clearAllDirty(root = document) {
  root.querySelectorAll(".gm-card.is-dirty").forEach((c) => c.classList.remove("is-dirty"));
}
export function anyDirty(root) {
  const r = root || document.getElementById("grudge-panel");
  return !!r?.querySelector(".gm-card.is-dirty");
}
// 在面板根上挂一次:卡片里非 data-instant 的输入一改就标记;点 data-save 清掉标记
export function bindDirty(root) {
  if (!root || root.__gmDirtyBound) return;
  root.__gmDirtyBound = true;
  const onEdit = (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    if (!t.matches("input, select, textarea")) return;
    if (t.closest("[data-instant]") || t.closest("[data-gm-modal]")) return;
    if (t.type === "file") return;
    markDirty(t.closest(".gm-card"));
  };
  root.addEventListener("input", onEdit);
  root.addEventListener("change", onEdit);
  root.addEventListener("click", (e) => {
    const b = e.target instanceof Element ? e.target.closest("[data-save]") : null;
    if (b) setTimeout(() => clearDirty(b.closest(".gm-card")), 0);
  });
}
