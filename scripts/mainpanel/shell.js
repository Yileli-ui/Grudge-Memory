// 记恶主控制面板外壳(2026-11-28 重做):顶栏、左侧导航、8 个页面的容器、窄屏菜单、关闭前的未保存提示、页内跳转。
// 各页内容由各自模块渲染进页面里的容器(沿用旧容器 id:tab-api、tab-summary……),外壳只管框架。
import { esc, bindDirty, anyDirty, confirm, clearAllDirty } from "./kit.js";

export const PANEL_ID = "grudge-panel";

// 页面清单:id、导航名、图标、所在组、页首说明、页里装哪些模块容器
export const PAGES = [
  { id: "home", name: "总览", icon: "fa-house", group: "日常", desc: "记恶在这个聊天里在做什么、是不是正常。要改设置,点各块右下角的「去设置」。", slots: ["gm-home"] },
  { id: "status", name: "状态追踪", icon: "fa-user-pen", group: "日常", desc: "每轮回复后,让状态模型把时间、地点、角色的穿着与处境记成一份「当前状态」,下一轮交给主模型。日常查看和修改在每条回复末尾的面板里。", slots: ["tab-status"] },
  { id: "summary", name: "剧情总结", icon: "fa-feather-pointed", group: "日常", desc: "每攒够几楼,让总结模型把这段剧情写成总结存进本聊天的世界书;总结过的旧楼会被隐藏,不再整段发给主模型。", slots: ["tab-summary"] },
  { id: "retrieval", name: "记忆检索", icon: "fa-magnifying-glass", group: "记忆库", desc: "每轮生成前,从已有的总结里找出和眼下剧情相关的几段,放进提示词。两种找法一起用:按意思找(向量)、按关键词找。", slots: ["tab-rag", "tab-bm25", "tab-retrieval-extras"] },
  { id: "kb", name: "知识库", icon: "fa-book-atlas", group: "记忆库", desc: "把整理好的资料建成库,每轮按剧情查出相关的几段放进提示词。哪张卡用哪些库,按卡分别设。", slots: ["tab-knowledge"] },
  { id: "graph", name: "记忆图谱", icon: "fa-diagram-project", group: "记忆库", desc: "每写完一批总结,让状态模型从里面整理出人物、地点、事件和它们之间的关系,画成图。", slots: ["tab-graph"] },
  { id: "api", name: "模型接口", icon: "fa-plug", group: "设置", desc: "记恶自己调用的四个模型,和酒馆主对话用的模型分开设。", slots: ["tab-api"] },
  { id: "tools", name: "工具与排查", icon: "fa-stethoscope", group: "设置", desc: "出问题时看这里;也放了几个不常用的小工具。", slots: ["tab-tools"] },
];

const LAST_PAGE_KEY = "grudge_panel_last_page";

export function buildShellHtml() {
  const groups = [];
  for (const p of PAGES) {
    let g = groups.find((x) => x.name === p.group);
    if (!g) groups.push((g = { name: p.group, pages: [] }));
    g.pages.push(p);
  }
  const nav = groups
    .map(
      (g) =>
        `<div class="gm-nav-group">${esc(g.name)}</div>` +
        g.pages
          .map((p) => `<div class="gm-nav-item" data-page="${p.id}" role="button" tabindex="0"><i class="fa-solid ${p.icon}"></i><span class="gm-nav-label">${esc(p.name)}</span><span class="gm-dot" data-dot="${p.id}"></span></div>`)
          .join(""),
    )
    .join("");
  const pages = PAGES.map(
    (p) => `<section class="gm-page" id="gm-page-${p.id}" data-page="${p.id}">
      <div class="gm-page-head"><h1 class="gm-page-title"><i class="fa-solid ${p.icon}"></i>${esc(p.name)}</h1><p class="gm-page-desc">${esc(p.desc)}</p><div class="gm-jump" data-jump="${p.id}"></div></div>
      ${p.slots.map((s) => `<div id="${s}" class="gm-slot"></div>`).join("")}
    </section>`,
  ).join("");
  return `<div id="${PANEL_ID}" class="gm-theme gm-hidden" role="dialog" aria-label="记恶">
  <header class="gm-top">
    <button type="button" class="gm-icon-btn gm-menu-btn" id="grudge-toggle-sidebar" title="菜单"><i class="fa-solid fa-bars"></i></button>
    <div class="gm-seal">恶</div>
    <div class="gm-brand"><span class="gm-brand-name">记恶</span><span class="gm-brand-ctx" id="gm-brand-ctx">没有打开聊天</span></div>
    <div class="gm-top-spacer"></div>
    <label class="gm-master" id="grudge-master-wrap" title="关掉后:记忆检索、剧情总结、状态更新、删楼时退回总结、分支收养、图谱整理全部停用">
      <span class="gm-master-label"><span class="gm-master-text">记恶总开关 · </span><b id="gm-master-text">开</b></span>
      <span class="gm-switch"><input type="checkbox" id="grudge-master-switch" data-instant><span></span></span>
    </label>
    <button type="button" class="gm-icon-btn" id="grudge-close-btn" title="关闭"><i class="fa-solid fa-xmark"></i></button>
  </header>
  <div class="gm-body">
    <nav class="gm-nav" id="grudge-sidebar">${nav}</nav>
    <main class="gm-main" id="gm-main">${pages}</main>
  </div>
</div>`;
}

function panel() {
  return document.getElementById(PANEL_ID);
}

export function isPanelOpen() {
  const p = panel();
  return !!p && !p.classList.contains("gm-hidden");
}

let onShowHooks = [];
// 各页在被切到时要刷新数据的,登记一个回调:onPageShow('home', fn)
export function onPageShow(pageId, fn) {
  onShowHooks.push({ pageId, fn });
}

export function currentPage() {
  return panel()?.querySelector(".gm-page.is-active")?.dataset.page || null;
}

export function showPage(id) {
  const p = panel();
  if (!p) return;
  if (!PAGES.some((x) => x.id === id)) id = "home";
  p.querySelectorAll(".gm-nav-item").forEach((n) => n.classList.toggle("is-active", n.dataset.page === id));
  p.querySelectorAll(".gm-page").forEach((s) => s.classList.toggle("is-active", s.dataset.page === id));
  p.classList.remove("nav-open");
  const main = document.getElementById("gm-main");
  if (main) main.scrollTop = 0;
  try {
    localStorage.setItem(LAST_PAGE_KEY, id);
  } catch (e) {
    /* 浏览器不让存就算了 */
  }
  buildJumpLinks(id);
  for (const h of onShowHooks) {
    if (h.pageId === id || h.pageId === "*") {
      try {
        h.fn(id);
      } catch (e) {
        console.warn("[记恶 面板] 页面刷新回调出错:", e);
      }
    }
  }
}

// 把元素露出来再滚过去:它自己是折叠区就展开;它在关着的折叠区里,就把外面一层层折叠区都展开
export function revealAndScroll(el) {
  if (!el) return;
  if (el.tagName === "DETAILS") el.open = true;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.tagName === "DETAILS" && !p.open) p.open = true;
  }
  el.scrollIntoView({ block: "start", behavior: "smooth" });
}

// 页首的跳转小标签:按页里带 data-gm-jump 的卡片自动生成
export function buildJumpLinks(id) {
  const p = panel();
  const page = p?.querySelector(`#gm-page-${id}`);
  const box = page?.querySelector(".gm-jump");
  if (!page || !box) return;
  const targets = [...page.querySelectorAll("[data-gm-jump]")].filter((el) => el.offsetParent !== null || el.tagName === "DETAILS");
  box.innerHTML = targets.map((el, i) => `<a data-jump-idx="${i}">${esc(el.dataset.gmJump)}</a>`).join("");
  box.querySelectorAll("a").forEach((a) =>
    a.addEventListener("click", () => {
      const el = targets[Number(a.dataset.jumpIdx)];
      if (el) revealAndScroll(el);
    }),
  );
}

// 面板开关的通知:打开派发 window 事件 grudge:panel_opened {page},关闭派发 grudge:panel_closed。
// 各页"等模型回来时面板已关就作废"之类的判断用 isPanelOpen() 或订阅 onPanelClosed(fn)(返回解除函数)
export function onPanelClosed(fn) {
  const h = () => {
    try {
      fn();
    } catch (e) {
      console.warn("[记恶 面板] 关闭回调出错:", e);
    }
  };
  window.addEventListener("grudge:panel_closed", h);
  return () => window.removeEventListener("grudge:panel_closed", h);
}

// 某一页现在是不是正显示着(面板开着且停在这一页)
export function isPageVisible(pageId) {
  return isPanelOpen() && currentPage() === pageId;
}

export function openPanel(pageId) {
  const p = panel();
  if (!p) return;
  const wasHidden = p.classList.contains("gm-hidden");
  p.classList.remove("gm-hidden");
  let id = pageId;
  if (!id) {
    try {
      id = localStorage.getItem(LAST_PAGE_KEY) || "home";
    } catch (e) {
      id = "home";
    }
  }
  showPage(id);
  refreshNavDots();
  refreshBrandContext();
  if (wasHidden) window.dispatchEvent(new CustomEvent("grudge:panel_opened", { detail: { page: currentPage() } }));
}

export async function closePanel({ force = false } = {}) {
  const p = panel();
  if (!p) return;
  if (!force && anyDirty(p)) {
    const ok = await confirm({
      title: "有改动还没保存",
      items: ["关掉面板后,这些没保存的改动会丢掉(下次打开显示的是已保存的值)", "想留着就点「取消」,回去点各卡片底部的保存"],
      okText: "不保存,关闭",
    });
    if (!ok) return;
    clearAllDirty(p);
  }
  const wasOpen = !p.classList.contains("gm-hidden");
  p.classList.add("gm-hidden");
  if (wasOpen) window.dispatchEvent(new CustomEvent("grudge:panel_closed"));
}

// 顶栏里的当前聊天
export function refreshBrandContext() {
  const el = document.getElementById("gm-brand-ctx");
  if (!el) return;
  try {
    const ctx = SillyTavern.getContext();
    const chatId = ctx.getCurrentChatId?.();
    if (!chatId) {
      el.textContent = "没有打开聊天";
      return;
    }
    const ch = ctx.characters?.[ctx.characterId];
    const name = ch?.name || (ctx.groupId ? "群聊" : "");
    el.textContent = `${name ? name + " · " : ""}${chatId} · ${ctx.chat?.length ?? 0} 楼`;
    el.title = el.textContent;
  } catch (e) {
    el.textContent = "";
  }
}

// 导航上的小圆点:绿=开、灰=关、黄=有问题;各页模块可以登记自己的判断
const dotProviders = new Map();
export function setDotProvider(pageId, fn) {
  dotProviders.set(pageId, fn);
}
export async function refreshNavDots() {
  const p = panel();
  if (!p) return;
  for (const [pageId, fn] of dotProviders) {
    const dot = p.querySelector(`[data-dot="${pageId}"]`);
    if (!dot) continue;
    let st = "";
    try {
      st = await fn();
    } catch (e) {
      st = "";
    }
    dot.className = "gm-dot" + (st ? " " + st : "");
  }
}

export function setMasterSwitchView(on) {
  const p = panel();
  if (!p) return;
  const input = document.getElementById("grudge-master-switch");
  if (input) input.checked = !!on;
  const t = document.getElementById("gm-master-text");
  if (t) t.textContent = on ? "开" : "关";
  document.getElementById("grudge-master-wrap")?.classList.toggle("is-off", !on);
  p.classList.toggle("master-off", !on);
}

// 外壳的事件:导航、窄屏菜单、关闭、键盘
export function bindShell() {
  const p = panel();
  if (!p || p.__gmShellBound) return;
  p.__gmShellBound = true;
  bindDirty(p);
  p.querySelectorAll(".gm-nav-item").forEach((n) => {
    n.addEventListener("click", () => showPage(n.dataset.page));
    n.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        showPage(n.dataset.page);
      }
    });
  });
  document.getElementById("grudge-toggle-sidebar")?.addEventListener("click", () => p.classList.toggle("nav-open"));
  document.getElementById("grudge-close-btn")?.addEventListener("click", () => closePanel());
  // 卡片、总览里的"去设置"等跳页链接:任何带 data-go 的元素
  p.addEventListener("click", (e) => {
    const go = e.target instanceof Element ? e.target.closest("[data-go]") : null;
    if (go && p.contains(go)) {
      e.preventDefault();
      showPage(go.dataset.go);
      const target = go.dataset.goTarget;
      if (target) {
        setTimeout(() => {
          const el = document.getElementById(target);
          if (el) revealAndScroll(el);
        }, 60);
      }
    }
  });
}

// 动态加载样式文件(插件只在 manifest 里登记了 style.css)
export function loadCss(basePath, rel) {
  const href = basePath.replace(/\/$/, "") + "/" + rel.replace(/^\//, "");
  if ([...document.querySelectorAll("link[rel=stylesheet]")].some((l) => l.href === href || l.getAttribute("href") === href)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.dataset.grudge = "1";
  document.head.appendChild(link);
}
