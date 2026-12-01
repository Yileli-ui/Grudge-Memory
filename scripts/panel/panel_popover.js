// 面板浮层:行菜单、编辑抽屉、确认框、预览框。都不放在 .mes_block 里:.mes_block 裁剪溢出,
// #chat 的 backdrop-filter 会成为 fixed 定位的包含块,swipe 动画期间还带 transform(A5 零12、
// 七(六))。统一挂在 document.body 下一个带 shadow 的浮层宿主 div.grudge-pop-host 里,复用共享
// 样式表与触发它的宿主当前皮肤(D7 十三)。
// 按键:任何浮层打开期间在 window 上挂一个捕获阶段的 keydown 监听,目标不在浮层内的按键一律
// stopPropagation(不 preventDefault),Esc 关闭最上层浮层;全部关闭时移除。浮层宿主本身也在冒泡
// 阶段拦下 keydown/keyup/keypress。这样焦点落在 body 时方向键、Esc、Ctrl+Enter、Alt+Enter 也
// 不会交给酒馆去 swipe、停止生成、重生成或续写(D7 十三 3)。
// 本文件没有顶层副作用;document/window 在调用时才取。

import { adoptSharedStyles, applySkin, getCustomCss, SKIN_ATTR } from "./panel_style.js";

const KEY_EVENTS = ["keydown", "keyup", "keypress"];

let popHost = null; // div.grudge-pop-host
let popRoot = null; // 其 shadowRoot
let layerEl = null; // 影子根里的定位层
const stack = []; // 打开中的浮层记录,末尾为最上层
let windowKeyHandler = null;
let seq = 0;

function stopBubble(e) {
  e.stopPropagation();
}

function ensurePopHost() {
  if (popHost && popHost.isConnected && popRoot) return popRoot;
  const host = document.createElement("div");
  host.setAttribute("class", "grudge-pop-host");
  host.setAttribute("data-grudge-pop", "1");
  // 触摸事件在 document 层的 target 会被重定向成这个宿主,横滑手势据此忽略(A5 三(二))
  host.setAttribute("data-swipe-ignore", "true");
  host.style.setProperty("position", "fixed");
  host.style.setProperty("inset", "0");
  host.style.setProperty("pointer-events", "none");
  host.style.setProperty("z-index", "30000");
  const root = host.attachShadow({ mode: "open" });
  adoptSharedStyles(root);
  const layer = document.createElement("div");
  layer.setAttribute("class", "gp-pop-layer");
  root.appendChild(layer);
  for (const t of KEY_EVENTS) host.addEventListener(t, stopBubble);
  document.body.appendChild(host);
  popHost = host;
  popRoot = root;
  layerEl = layer;
  return root;
}

// 触发它的宿主当前皮肤:锚点所在影子根的宿主上的皮肤、减少动效与自定义 CSS。
// 自定义 CSS 经 applySkin 放进浮层根,与楼内宿主同一套排序(共享样式走 adoptedStyleSheets 时
// 自定义 CSS 也是数组末尾的一张表,否则是紧跟共享 <style> 的 <style>),保证它能覆盖共享样式
function copySkinFrom(anchor) {
  if (!popHost) return;
  let src = null;
  try {
    const rn = anchor?.getRootNode?.();
    src = rn && rn.host ? rn.host : null;
  } catch (_e) {
    src = null;
  }
  if (!src || src === popHost) return;
  applySkin(popHost, src.getAttribute?.(SKIN_ATTR), getCustomCss(src));
  const rm = src.getAttribute?.("data-reduce-motion");
  if (rm !== null && rm !== undefined) popHost.setAttribute("data-reduce-motion", rm);
}

// 焦点所在的最深元素(穿过影子根)
export function deepActiveElement() {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return a || null;
}

function isCoarsePointer() {
  try {
    if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return true;
  } catch (_e) {
    /* 无 matchMedia */
  }
  // iPadOS 发桌面 UA,isMobile() 不可信,只看触点数(A5 三(二))
  return typeof navigator !== "undefined" && Number(navigator.maxTouchPoints) > 0;
}

function isNarrow() {
  return typeof window !== "undefined" && Number(window.innerWidth) > 0 && window.innerWidth < 640;
}

const FOCUSABLE_TAGS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
function isFocusable(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.hasAttribute?.("disabled") || el.disabled) return false;
  if (el.getAttribute?.("hidden") !== null && el.getAttribute?.("hidden") !== undefined) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" && String(el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
  const ti = el.getAttribute?.("tabindex");
  if (ti !== null && ti !== undefined && ti !== "") return Number(ti) >= 0;
  if (FOCUSABLE_TAGS.has(tag)) return true;
  if (tag === "A" && el.getAttribute("href")) return true;
  if (el.getAttribute?.("contenteditable") === "true") return true;
  return false;
}

// 按文档顺序列出可聚焦元素(自己遍历,不依赖复杂选择器)
export function listFocusables(root) {
  const out = [];
  const walk = (node) => {
    const kids = node?.children ? Array.from(node.children) : [];
    for (const k of kids) {
      if (k.getAttribute?.("hidden") !== null && k.getAttribute?.("hidden") !== undefined) continue;
      if (isFocusable(k)) out.push(k);
      walk(k);
    }
  };
  walk(root);
  return out;
}

function firstInputOf(root) {
  const all = listFocusables(root);
  const input = all.find((el) => {
    const tag = String(el.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.getAttribute?.("contenteditable") === "true";
  });
  return input || null;
}

function focusSafe(el) {
  if (!el || typeof el.focus !== "function") return;
  try {
    el.focus({ preventScroll: true });
  } catch (_e) {
    try {
      el.focus();
    } catch (_e2) {
      /* 无法聚焦 */
    }
  }
}

// 事件目标是否在任一打开中的浮层里
function inAnyPopover(e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
  if (popHost && path.includes(popHost)) return true;
  return stack.some((rec) => path.includes(rec.el));
}

function onWindowKeydown(e) {
  if (!stack.length) return;
  const top = stack[stack.length - 1];
  // 输入法选词期间的 Esc 是取消候选,不关浮层;浮层外的仍照样拦下
  if ((e.key === "Escape" || e.key === "Esc") && !e.isComposing) {
    // Esc 只关最上层;不 preventDefault,但不再让它往下走(否则酒馆会停止生成)
    e.stopPropagation();
    top.close("escape");
    return;
  }
  if (!inAnyPopover(e)) {
    e.stopPropagation();
    // 焦点跑到浮层外时 Tab 拉回浮层(D7 十三 2:Tab 在浮层内循环)
    if (e.key === "Tab") {
      if (typeof e.preventDefault === "function") e.preventDefault();
      const list = listFocusables(top.el);
      focusSafe(list[0] || top.el);
    }
  }
}

function ensureWindowListener() {
  if (windowKeyHandler || typeof window === "undefined") return;
  windowKeyHandler = onWindowKeydown;
  window.addEventListener("keydown", windowKeyHandler, true);
}

function removeWindowListenerIfIdle() {
  if (stack.length || !windowKeyHandler) return;
  window.removeEventListener("keydown", windowKeyHandler, true);
  windowKeyHandler = null;
}

// 浮层内 Tab 循环
function trapTab(rec, e) {
  if (e.key !== "Tab") return;
  const list = listFocusables(rec.el);
  if (!list.length) {
    if (typeof e.preventDefault === "function") e.preventDefault();
    focusSafe(rec.el);
    return;
  }
  const active = popRoot?.activeElement || null;
  const idx = list.indexOf(active);
  let next = null;
  if (e.shiftKey) {
    if (idx <= 0) next = list[list.length - 1];
  } else if (idx === -1 || idx === list.length - 1) {
    next = list[0];
  }
  if (next) {
    if (typeof e.preventDefault === "function") e.preventDefault();
    focusSafe(next);
  }
}

// 菜单按锚点定位:默认在锚点下方左对齐,放不下就翻到上方、向左收
function positionMenu(el, anchor) {
  let r = null;
  try {
    r = anchor?.getBoundingClientRect?.() || null;
  } catch (_e) {
    r = null;
  }
  const vw = Number(window.innerWidth) || 1024;
  const vh = Number(window.innerHeight) || 768;
  let left = r ? r.left : vw / 2;
  let top = r ? r.bottom + 4 : vh / 3;
  let w = 0;
  let hgt = 0;
  try {
    const own = el.getBoundingClientRect();
    w = own.width || 0;
    hgt = own.height || 0;
  } catch (_e) {
    /* 尚未布局 */
  }
  if (w && left + w > vw - 8) left = Math.max(8, vw - 8 - w);
  if (hgt && r && top + hgt > vh - 8 && r.top - 4 - hgt >= 8) top = r.top - 4 - hgt;
  el.style.setProperty("left", `${Math.round(Math.max(8, left))}px`);
  el.style.setProperty("top", `${Math.round(Math.max(8, top))}px`);
}

// 底部抽屉跟随软键盘:bottom = innerHeight − (vv.height + vv.offsetTop),max-height 为可视高度的 90%
function followViewport(el) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const apply = () => {
    const bottom = Math.max(0, Number(window.innerHeight) - (Number(vv.height) + Number(vv.offsetTop || 0)));
    el.style.setProperty("bottom", `${Math.round(bottom)}px`);
    el.style.setProperty("max-height", `${Math.floor(Number(vv.height) * 0.9)}px`);
  };
  apply();
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  return () => {
    vv.removeEventListener("resize", apply);
    vv.removeEventListener("scroll", apply);
  };
}

// openPopover({anchor, kind:"menu"|"drawer"|"dialog", build, onClose, returnFocus, label}) → {close, el, root, id, kind}
// · build({close, container, root, kind}) 返回要放进浮层的节点(也可以自己往 container 里追加、返回空)
// · kind 为 drawer 时:粗指针或窄屏且支持 visualViewport 用底部抽屉,否则退回居中对话框
// · 关闭途径:close(reason)、点外部(pointerdown 落在遮罩上)、Esc、closeAllPopovers;
//   onClose(reason) 在每个浮层上恰好调用一次,调用方在里面经 closeEditor 收尾
// · 打开时聚焦第一个输入控件(没有就聚焦容器,容器 tabindex=-1);关闭时焦点还给打开它的元素
export function openPopover({ anchor = null, kind = "menu", build, onClose, returnFocus, label = "" } = {}) {
  const root = ensurePopHost();
  copySkinFrom(anchor);
  const opener = returnFocus || anchor || deepActiveElement();
  let actualKind = kind === "dialog" || kind === "drawer" ? kind : "menu";
  if (actualKind === "drawer" && !((isCoarsePointer() || isNarrow()) && window.visualViewport)) actualKind = "dialog";

  const id = `gp-pop-${++seq}`;
  const wrap = document.createElement("div");
  wrap.setAttribute("data-gp-pop-id", id);
  const shield = document.createElement("div");
  shield.setAttribute("class", actualKind === "menu" ? "gp-pop-catcher" : "gp-backdrop");
  const el = document.createElement("div");
  el.setAttribute("class", `gp-pop gp-${actualKind}`);
  el.setAttribute("tabindex", "-1");
  el.setAttribute("role", actualKind === "menu" ? "menu" : "dialog");
  if (actualKind !== "menu") el.setAttribute("aria-modal", "true");
  if (label) el.setAttribute("aria-label", String(label));
  wrap.appendChild(shield);
  wrap.appendChild(el);

  const rec = { id, kind: actualKind, el, wrap, opener, onClose, closed: false, cleanup: [] };
  rec.close = (reason = "close") => closeRecord(rec, reason);

  shield.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    rec.close("outside");
  });
  // 鼠标环境没有 pointer 事件时的兜底
  shield.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    rec.close("outside");
  });
  el.addEventListener("keydown", (e) => trapTab(rec, e));

  layerEl.appendChild(wrap);
  stack.push(rec);
  ensureWindowListener();

  try {
    const content = typeof build === "function" ? build({ close: rec.close, container: el, root, kind: actualKind }) : null;
    if (content && typeof content.nodeType === "number" && content.parentNode !== el) el.appendChild(content);
  } catch (err) {
    console.error("[记恶面板] 浮层内容构建失败", err);
    const msg = document.createElement("div");
    msg.setAttribute("class", "gp-pop-body gp-error-text");
    msg.textContent = "内容构建失败";
    el.appendChild(msg);
  }

  if (actualKind === "menu") positionMenu(el, anchor);
  if (actualKind === "drawer") rec.cleanup.push(followViewport(el));

  focusSafe(firstInputOf(el) || el);

  return { id, kind: actualKind, el, root, close: rec.close, isOpen: () => !rec.closed };
}

function closeRecord(rec, reason) {
  if (rec.closed) return;
  rec.closed = true;
  const i = stack.indexOf(rec);
  if (i >= 0) stack.splice(i, 1);
  for (const fn of rec.cleanup) {
    try {
      fn();
    } catch (_e) {
      /* 清理失败不影响关闭 */
    }
  }
  if (rec.wrap.parentNode) rec.wrap.parentNode.removeChild(rec.wrap);
  removeWindowListenerIfIdle();
  const before = new Set(stack);
  if (typeof rec.onClose === "function") {
    try {
      rec.onClose(reason);
    } catch (err) {
      console.error("[记恶面板] 浮层关闭回调出错", err);
    }
  }
  // onClose 里又开了新浮层(关闭后弹确认):焦点留在新浮层里,不还给打开者,否则回车会点到遮罩后面的按钮
  // (D7 十三 2)。新浮层的打开者已不在文档里或只是 body(旧浮层刚被移除)时,改由它关闭时还给这个打开者
  const reopened = stack.filter((r) => !before.has(r));
  if (reopened.length) {
    const body = globalThis.document?.body ?? null;
    for (const r of reopened) {
      if (!r.opener || r.opener.isConnected === false || r.opener === body) r.opener = rec.opener;
    }
    return;
  }
  // 焦点还给打开它的元素(仍在文档里才还)
  if (rec.opener && rec.opener.isConnected !== false) focusSafe(rec.opener);
}

// 从上到下关闭全部浮层(切聊天、销毁宿主、总开关关闭时调用)。
// 先对栈做快照,只关快照里的:某个 onClose 里又开了新浮层(关闭后弹确认之类)时,那个新浮层留着,
// 不会因为栈永远不空而卡死页面
export function closeAllPopovers(reason = "close_all") {
  const snap = stack.slice().reverse();
  for (const rec of snap) rec.close(reason);
  removeWindowListenerIfIdle();
}

export function openPopoverCount() {
  return stack.length;
}

// 浮层是否由面板打开并仍在(供宿主判断"点外部"之类的边界)
export function isInsidePopover(node) {
  if (!node || !popHost) return false;
  let n = node;
  while (n) {
    if (n === popHost) return true;
    n = n.parentNode || n.host || null;
  }
  return false;
}
