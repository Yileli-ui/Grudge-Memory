// scripts/regex_ui.js —— 几页共用的「清洗规则」列表(2026-11-28 按新面板重做)
// 用在:剧情总结(送去总结前、模型回复后处理)、记忆检索(向量检索词、关键词检索词)、状态追踪(剧情清洗)。
//
// 用法:
//   const list = new RegexListComponent("容器id", () => 当前规则数组, (新数组) => 存起来);
//   list.render();                         // 画列表
//   await list.promptAdd("送去总结前");     // 弹出「添加清洗规则」小窗,确定后加到列表末尾并调 onSave
// 规则格式 {type: "extract"|"exclude", regex: "…", enabled: true|false};提取=只保留匹配到的部分,排除=删掉匹配到的部分。
// 列表上的开关、编辑、删除、拖动都会立刻调 onSave(由调用方决定 onSave 是立刻存盘还是只改暂存)。
import { esc, confirm, toast } from "./mainpanel/kit.js";
import { parseRegex } from "./utils.js";

const TYPE_TEXT = { extract: "提取", exclude: "排除" };
const TYPE_TIP = { extract: "提取:只保留匹配到的部分", exclude: "排除:删掉匹配到的部分" };

// 检查一条正则能不能用(写法和清洗时一样:/内容/标志 或 直接写内容)。返回错误说明,能用返回空串
export function checkRegex(str) {
  const t = String(str ?? "").trim();
  if (!t) return "正则不能为空";
  const m = t.match(/^\/(.+)\/([a-z]*)$/);
  try {
    if (m) new RegExp(m[1], m[2].includes("g") ? m[2] : m[2] + "g");
    else new RegExp(t, "g");
  } catch (e) {
    return `这条正则写得不对:${e.message}`;
  }
  return "";
}

export class RegexListComponent {
  /**
   * @param {string} containerId 列表容器的 id(不带 #)
   * @param {Function} getData () => 当前规则数组(每次现取,保证拿到最新引用)
   * @param {Function} onSave (新数组) => void
   */
  constructor(containerId, getData, onSave) {
    this.containerId = containerId;
    this.getData = getData;
    this.onSave = onSave;
  }

  get el() {
    return document.getElementById(this.containerId);
  }

  render() {
    const el = this.el;
    if (!el) return;
    el.classList.add("gm-list", "gm-regex-list");
    const list = this.getData() || [];
    if (!list.length) {
      el.innerHTML = `<div class="gm-list-empty">还没有规则</div>`;
      this._initSortable();
      return;
    }
    el.innerHTML = list
      .map((item, i) => {
        const type = item.type === "exclude" ? "exclude" : "extract";
        const on = item.enabled !== false;
        return `<div class="gm-list-row gm-regex-row${on ? "" : " is-off"}" data-idx="${i}">
          <div class="gm-regex-view">
            <i class="fa-solid fa-grip-vertical gm-handle" title="拖动调整顺序"></i>
            <span class="gm-tag ${type === "exclude" ? "danger" : "ok"}" title="${esc(TYPE_TIP[type])}">${TYPE_TEXT[type]}</span>
            <span class="gm-grow gm-regex-text" title="${esc(item.regex)}">${esc(item.regex)}</span>
            <label class="gm-switch" title="${on ? "点一下停用这条" : "点一下启用这条"}"><input type="checkbox" class="gm-regex-toggle" data-instant${on ? " checked" : ""}><span></span></label>
            <button type="button" class="gm-btn plain small gm-regex-edit" title="编辑"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="gm-btn plain small gm-regex-del" title="删除"><i class="fa-solid fa-trash"></i></button>
          </div>
          <div class="gm-regex-editor" style="display:none">
            <select class="gm-select gm-regex-type" data-instant><option value="extract"${type === "extract" ? " selected" : ""}>提取</option><option value="exclude"${type === "exclude" ? " selected" : ""}>排除</option></select>
            <input type="text" class="gm-input gm-regex-input" data-instant value="${esc(item.regex)}">
            <button type="button" class="gm-btn primary small gm-regex-ok" title="确定"><i class="fa-solid fa-check"></i></button>
            <button type="button" class="gm-btn small gm-regex-cancel" title="取消"><i class="fa-solid fa-xmark"></i></button>
          </div>
        </div>`;
      })
      .join("");
    el.querySelectorAll(".gm-regex-row").forEach((row) => this._bindRow(row, Number(row.dataset.idx)));
    this._initSortable();
  }

  _bindRow(row, index) {
    const view = row.querySelector(".gm-regex-view");
    const editor = row.querySelector(".gm-regex-editor");
    row.querySelector(".gm-regex-toggle")?.addEventListener("change", (e) => {
      const list = this.getData();
      if (!list[index]) return;
      list[index].enabled = e.target.checked;
      this.onSave(list);
      this.render();
    });
    row.querySelector(".gm-regex-del")?.addEventListener("click", async () => {
      const list = this.getData();
      const item = list[index];
      if (!item) return;
      const ok = await confirm({ title: "删除这条清洗规则?", items: [`规则:${item.regex}`, "删掉后这一步清洗不再用它"], okText: "删除" });
      if (!ok) return;
      const cur = this.getData();
      const at = cur.indexOf(item);
      if (at === -1) return;
      cur.splice(at, 1);
      this.onSave(cur);
      this.render();
    });
    row.querySelector(".gm-regex-edit")?.addEventListener("click", () => {
      view.style.display = "none";
      editor.style.display = "flex";
      editor.querySelector(".gm-regex-input")?.focus();
    });
    row.querySelector(".gm-regex-cancel")?.addEventListener("click", () => this.render());
    const commit = () => {
      const list = this.getData();
      if (!list[index]) return;
      const str = String(editor.querySelector(".gm-regex-input")?.value || "").trim();
      const err = checkRegex(str);
      if (err) {
        toast("warning", err);
        return;
      }
      list[index].type = editor.querySelector(".gm-regex-type")?.value === "exclude" ? "exclude" : "extract";
      list[index].regex = str;
      this.onSave(list);
      this.render();
    };
    row.querySelector(".gm-regex-ok")?.addEventListener("click", commit);
    editor.querySelector(".gm-regex-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        this.render();
      }
    });
  }

  _initSortable() {
    const $el = window.$ ? $(this.el) : null;
    if (!$el || typeof $el.sortable !== "function") return;
    if ($el.data("ui-sortable")) $el.sortable("destroy");
    const self = this;
    $el.sortable({
      handle: ".gm-handle",
      items: "> .gm-regex-row",
      stop() {
        const cur = self.getData();
        const next = [];
        $el.children(".gm-regex-row").each(function () {
          const old = Number(this.dataset.idx);
          if (cur[old]) next.push(cur[old]);
        });
        self.onSave(next);
        self.render();
      },
    });
  }

  // 加一条规则到末尾(供外部调用)
  addRule(regexStr, type) {
    const list = this.getData();
    list.push({ regex: String(regexStr).trim(), type: type === "exclude" ? "exclude" : "extract", enabled: true });
    this.onSave(list);
    this.render();
  }

  // 弹出「添加清洗规则」小窗;listLabel 写进标题,告诉你加到哪个列表。加成功返回 true
  async promptAdd(listLabel = "") {
    const r = await regexAddDialog(listLabel);
    if (!r) return false;
    this.addRule(r.regex, r.type);
    return true;
  }
}

// 「添加清洗规则」小窗:返回 {type, regex},取消返回 null。每次打开都是新的一份(不再几页共用同一个 id)
export function regexAddDialog(listLabel = "") {
  // 测试钩子(同 kit.js):返回 {type, regex} 就当作填好点了「添加」,别的值当作取消;正则照样要能用
  const hook = globalThis.__gmAutoDialog;
  if (typeof hook === "function") {
    let v = null;
    try {
      v = hook({ kind: "regex", title: `添加清洗规则${listLabel ? `(${listLabel})` : ""}`, listLabel });
    } catch (e) {
      v = null;
    }
    if (v && typeof v === "object" && !checkRegex(v.regex)) {
      return Promise.resolve({ type: v.type === "exclude" ? "exclude" : "extract", regex: String(v.regex).trim() });
    }
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let layer = document.getElementById("gm-layer");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "gm-layer";
      layer.className = "gm-theme";
      document.body.appendChild(layer);
    }
    const mask = document.createElement("div");
    mask.className = "gm-modal-mask gm-theme";
    mask.style.display = "grid";
    mask.innerHTML = `<div class="gm-modal" role="dialog" aria-modal="true" style="width:min(520px, calc(100vw - 24px))">
      <div class="gm-modal-head"><i class="fa-solid fa-filter"></i><span class="gm-modal-title">添加清洗规则${listLabel ? `(${esc(listLabel)})` : ""}</span></div>
      <div class="gm-modal-body">
        <div class="gm-row"><div class="gm-row-text"><div class="gm-row-label">做什么</div><div class="gm-row-desc">提取=只保留匹配到的部分;排除=删掉匹配到的部分。排除先做,提取后做。</div></div>
          <div class="gm-row-ctrl"><select class="gm-select gm-dlg-type"><option value="extract">提取</option><option value="exclude">排除</option></select></div></div>
        <div class="gm-row stack"><div class="gm-row-text"><div class="gm-row-label">正则</div><div class="gm-row-desc">可以写成 /内容/标志 的形式,也可以直接写内容;有括号分组时只取括号里的部分。</div></div>
          <div class="gm-row-ctrl"><input type="text" class="gm-input full gm-dlg-regex" placeholder="/&lt;content&gt;([\\s\\S]*?)&lt;\\/content&gt;/"></div></div>
        <div class="gm-dlg-err" style="color:var(--g-danger);font-size:12.5px;min-height:18px"></div>
      </div>
      <div class="gm-modal-foot"><button type="button" class="gm-btn gm-dlg-cancel">取消</button><button type="button" class="gm-btn primary gm-dlg-ok">添加</button></div>
    </div>`;
    layer.appendChild(mask);
    const input = mask.querySelector(".gm-dlg-regex");
    const errEl = mask.querySelector(".gm-dlg-err");
    const done = (v) => {
      document.removeEventListener("keydown", onKey, true);
      mask.remove();
      resolve(v);
    };
    const ok = () => {
      const regex = String(input.value || "").trim();
      const err = checkRegex(regex);
      if (err) {
        errEl.textContent = err;
        input.focus();
        return;
      }
      done({ type: mask.querySelector(".gm-dlg-type").value === "exclude" ? "exclude" : "extract", regex });
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(null);
      } else if (e.key === "Enter" && document.activeElement === input) {
        e.preventDefault();
        e.stopPropagation();
        ok();
      }
    };
    document.addEventListener("keydown", onKey, true);
    mask.querySelector(".gm-dlg-ok").addEventListener("click", ok);
    mask.querySelector(".gm-dlg-cancel").addEventListener("click", () => done(null));
    input.addEventListener("input", () => (errEl.textContent = ""));
    setTimeout(() => input.focus(), 30);
  });
}
