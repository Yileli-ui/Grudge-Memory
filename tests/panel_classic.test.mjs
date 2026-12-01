// 经典皮肤(U8:scripts/panel/panel_classic.js)单测,对应设计 D10 一 21 的经典页部分与 D7 十一 5:
// 字段值默认转义、只有 classic_raw_paths 声明的路径代入原始值、以 <style> 开头的模板(FORCE_BODY)、净化配置、
// 模板语法(#each、#if、else、@key、@index、this、numOf、levelOf、_user. 与 _char. 前缀、key::、N/A)、值里的
// {{…}} 不被当成模板语法再解析、没有 DOMPurify 时不渲染 HTML。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/panel_classic.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  renderClassicHtml,
  renderClassic,
  classicPurifyConfig,
  escapeHtml,
  escapeAttrValue,
  parseTemplatePath,
  eventAttributeNames,
  tagContextSlots,
  defaultClassicYaml,
  CLASSIC_LIMITS,
} from "../scripts/panel/panel_classic.js";

// ---------------------------------------------------------------- 最小假 DOM(只够片段、容器与影子根)

class FNode {
  constructor(doc, type) {
    this.ownerDocument = doc;
    this.nodeType = type;
    this.parentNode = null;
    this.childNodes = [];
  }
  appendChild(child) {
    if (child.nodeType === 11) {
      for (const k of [...child.childNodes]) this.appendChild(k);
      child.childNodes = [];
      return child;
    }
    child.parentNode?.removeChild?.(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== "" && v !== null && v !== undefined) this.appendChild(this.ownerDocument.createTextNode(String(v)));
  }
}
class FText extends FNode {
  constructor(doc, data) {
    super(doc, 3);
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
}
class FElement extends FNode {
  constructor(doc, tag) {
    super(doc, 1);
    this.localName = String(tag).toLowerCase();
    this.attrs = new Map();
    const style = new Map();
    this.style = { setProperty: (k, v) => style.set(k, String(v)), getPropertyValue: (k) => style.get(k) ?? "" };
    this.shadow = null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  attachShadow() {
    this.shadow = new FNode(this.ownerDocument, 11);
    this.shadow.host = this;
    return this.shadow;
  }
  set innerHTML(v) {
    throw new Error(`不应写 innerHTML:${v}`);
  }
}
class FDocument {
  constructor() {
    this.imported = 0;
  }
  createElement(t) {
    return new FElement(this, t);
  }
  createTextNode(t) {
    return new FText(this, t);
  }
  createDocumentFragment() {
    return new FNode(this, 11);
  }
  importNode(node) {
    this.imported++;
    return node;
  }
}

const P = "占位";
const DATA = () => ({
  世界: { 时间: "0001/01/01 00:00", 天气: `${P}<b>天气</b>`, 百科: `${P}<i>百科</i>`, 环境设定: [`${P}设定甲<x>`, `${P}设定乙`] },
  _user: { 信息: `${P}主角"信息"&` },
  女性角色: {
    "占位女<甲>": { 基本设定: `${P}<u>设定</u>`, NSFW经历: `${P}<em>经历</em>`, 好感: "72 (亲近)" },
    占位女乙: { 基本设定: `${P}乙设定`, 好感: "15 (冷淡)" },
  },
});

// ---------------------------------------------------------------- 转义与原始值

test("字段值默认转义后代入:尖括号、引号与 & 都以实体出现,模板自己的标签原样保留", () => {
  const html = renderClassicHtml("<div class='gp-x'>{{世界.天气}}|{{_user.信息}}</div>", DATA());
  assert.equal(html, `<div class='gp-x'>${P}&lt;b&gt;天气&lt;/b&gt;|${P}主角&quot;信息&quot;&amp;</div>`);
  assert.equal(escapeHtml(`<a href="x">'&\``), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#96;");
});

test("classic_raw_paths:只有声明的绝对路径代入原始值;段可写 *;#each 里的 this.字段 按绝对路径比对", () => {
  const tpl = "{{世界.百科}}#{{世界.天气}}#{{#each 女性角色}}[{{this.基本设定}}/{{this.NSFW经历}}]{{/each}}";
  const plain = renderClassicHtml(tpl, DATA());
  assert.ok(!plain.includes("<i>") && !plain.includes("<u>") && !plain.includes("<em>"), "缺省全部转义");
  const raw = renderClassicHtml(tpl, DATA(), { rawPaths: ["世界.百科", "女性角色.*.NSFW经历"] });
  assert.ok(raw.includes(`${P}<i>百科</i>`), "声明的路径原样代入");
  assert.ok(raw.includes(`${P}&lt;b&gt;天气&lt;/b&gt;`), "未声明的仍转义");
  assert.ok(raw.includes(`${P}<em>经历</em>`), "通配段匹配每个角色");
  assert.ok(raw.includes(`${P}&lt;u&gt;设定&lt;/u&gt;`), "同一角色未声明的字段仍转义");
  // 前缀不算声明:只声明到条目,字段照样转义
  const prefix = renderClassicHtml("{{#each 女性角色}}{{this.基本设定}}{{/each}}", DATA(), { rawPaths: ["女性角色"] });
  assert.ok(!prefix.includes("<u>"));
});

test("@key 一律转义(键来自数据);@index 为序号;this 为标量时代入并转义", () => {
  const html = renderClassicHtml("{{#each 女性角色}}<li>{{@index}}:{{@key}}</li>{{/each}}|{{#each 世界.环境设定}}<p>{{this}}</p>{{/each}}", DATA());
  assert.ok(html.includes(`<li>0:${P}女&lt;甲&gt;</li>`));
  assert.ok(html.includes(`<li>1:${P}女乙</li>`));
  assert.ok(html.includes(`<p>${P}设定甲&lt;x&gt;</p><p>${P}设定乙</p>`));
});

test("以 <style> 开头的模板:代入与压缩之后仍以 <style> 开头;净化配置带 FORCE_BODY、RETURN_DOM_FRAGMENT、放行 style、禁 script 与全部 on* 属性", () => {
  const tpl = "<style>\n  .card { color: red; }\n</style>\n<div class=\"card\">\n  {{世界.时间}}\n</div>";
  const html = renderClassicHtml(tpl, DATA());
  assert.ok(html.startsWith("<style>"), html);
  assert.equal(html, "<style>.card { color: red; }</style><div class=\"card\">0001/01/01 00:00</div>");
  const cfg = classicPurifyConfig();
  assert.equal(cfg.FORCE_BODY, true);
  assert.equal(cfg.RETURN_DOM_FRAGMENT, true);
  assert.deepEqual(cfg.ADD_TAGS, ["style"]);
  assert.deepEqual(cfg.FORBID_TAGS, ["script"]);
  for (const a of ["onclick", "onerror", "onload", "onmouseover", "onfocus", "onanimationstart", "onpointerdown", "ontoggle"]) {
    assert.ok(cfg.FORBID_ATTR.includes(a), a);
  }
  assert.ok(eventAttributeNames().every((n) => /^on[a-z]+$/.test(n)));
});

test("renderClassic:整段交给净化器(配置同上),净化结果放进自带影子根的容器;不写 innerHTML", () => {
  const doc = new FDocument();
  const calls = [];
  const purify = {
    sanitize(html, cfg) {
      calls.push({ html, cfg });
      const f = doc.createDocumentFragment();
      f.appendChild(doc.createTextNode(`净化后:${html.length}`));
      return f;
    },
  };
  const tpl = "<style>.a{}</style><div>{{世界.天气}}</div>";
  const frag = renderClassic(tpl, DATA(), { rawPaths: [], purify, document: doc, userName: "占位主角", charName: "占位角色" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].html.startsWith("<style>"));
  assert.ok(calls[0].html.includes("&lt;b&gt;"), "交给净化器之前已转义");
  assert.equal(calls[0].cfg.FORCE_BODY, true);
  assert.equal(frag.nodeType, 11);
  const box = frag.childNodes[0];
  assert.equal(box.getAttribute("data-gp-classic"), "1");
  assert.ok(box.shadow, "容器自带影子根,模板样式只作用于容器内部");
  assert.ok(box.shadow.textContent.startsWith("净化后:"));
});

test("没有 DOMPurify 时不渲染任何 HTML,只给纯文本说明;净化器抛错同样只给说明", () => {
  const doc = new FDocument();
  const saved = globalThis.DOMPurify;
  const savedErr = console.error;
  console.error = () => {};
  delete globalThis.DOMPurify;
  try {
    const frag = renderClassic("<b>{{世界.天气}}</b>", DATA(), { document: doc, purify: null });
    assert.equal(frag.childNodes.length, 1);
    assert.equal(frag.childNodes[0].getAttribute("data-gp-classic-notice"), "1");
    assert.ok(!frag.textContent.includes("<b>"));
    const frag2 = renderClassic("<b>x</b>", DATA(), {
      document: doc,
      purify: {
        sanitize() {
          throw new Error("占位错误");
        },
      },
    });
    assert.equal(frag2.childNodes[0].getAttribute("data-gp-classic-notice"), "1");
  } finally {
    console.error = savedErr;
    if (saved !== undefined) globalThis.DOMPurify = saved;
  }
});

// ---------------------------------------------------------------- 模板语法(按 renderGrudgeTemplate 移植)

test("#if / else / 比较运算 / && 与 ||;嵌套 #if 的 else 按层配对", () => {
  const d = { 世界: { 时间: "0001/01/01 00:00", 数: "5" }, 标志: "true" };
  assert.equal(renderClassicHtml("{{#if 世界.时间}}有{{else}}无{{/if}}", d), "有");
  assert.equal(renderClassicHtml("{{#if 世界.不存在}}有{{else}}无{{/if}}", d), "无");
  assert.equal(renderClassicHtml("{{#if 世界.数 > 3}}大{{else}}小{{/if}}", d), "大");
  assert.equal(renderClassicHtml("{{#if 世界.数 == 5 && 标志 == true}}甲{{/if}}", d), "甲");
  assert.equal(renderClassicHtml("{{#if 世界.数 < 1 || 标志}}乙{{/if}}", d), "乙");
  assert.equal(renderClassicHtml("{{#if 世界.数}}{{#if 世界.无}}内有{{else}}内无{{/if}}{{else}}外无{{/if}}", d), "内无");
});

test("numOf 与 levelOf;#each 里取不到的字段回退到根;_user. 与 _char. 前缀按名字取同名根,取不到按字面键", () => {
  const html = renderClassicHtml("{{#each 女性角色}}{{numOf this.好感}}({{levelOf this.好感}}){{世界.时间}};{{/each}}", DATA());
  assert.equal(html, "72(亲近)0001/01/01 00:00;15(冷淡)0001/01/01 00:00;");
  const d = { 占位角色: { 心情: `${P}<心情>` }, _user: { 信息: `${P}字面` } };
  assert.equal(renderClassicHtml("{{_char.心情}}|{{_user.信息}}", d, { charName: "占位角色", userName: "占位主角" }), `${P}&lt;心情&gt;|${P}字面`);
});

test("第二遍:key:: 取键名、取不到的走宏兜底、最后 N/A;值里的 {{…}} 不会被当成模板语法再解析", () => {
  const d = { 世界: { 时间: "0001/01/01 00:00", 天气: "{{世界.时间}}" }, 注入: "{{#each 世界}}X{{/each}}" };
  assert.equal(renderClassicHtml("{{key::世界}}", d), "时间, 天气");
  assert.equal(renderClassicHtml("{{key::世界.时间}}", d), "时间");
  assert.equal(renderClassicHtml("{{不存在的路径}}", d), "N/A");
  assert.equal(renderClassicHtml("{{user}}", d, { resolveMacro: (t) => (t === "{{user}}" ? "占位<主角>" : t) }), "占位&lt;主角&gt;");
  assert.equal(renderClassicHtml("{{世界.天气}}", d), "{{世界.时间}}", "值原样出现,不被再次替换");
  assert.equal(renderClassicHtml("{{注入}}", d), "{{#each 世界}}X{{/each}}");
  assert.equal(renderClassicHtml("{{messageId}}", d, { msgId: 7 }), "7");
  assert.equal(renderClassicHtml("<pre>{{status}}</pre>", { a: "<x>" }, { toYaml: (o) => `a: ${o.a}` }), "<pre>a: &lt;x&gt;</pre>");
});

test("路径写法:句点分段与方括号(行键含句点时)", () => {
  assert.deepEqual(parseTemplatePath("女性角色.占位.基本设定"), ["女性角色", "占位", "基本设定"]);
  assert.deepEqual(parseTemplatePath('地点簿["占位.行"].描述'), ["地点簿", "占位.行", "描述"]);
  assert.deepEqual(parseTemplatePath("世界.环境设定[1]"), ["世界", "环境设定", "1"]);
  const d = { 地点簿: { "占位.行": { 描述: `${P}描述` } } };
  assert.equal(renderClassicHtml('{{地点簿["占位.行"].描述}}', d), `${P}描述`);
});

test("压缩与旧宏一致:去换行与标签之间、标签两侧的空白;模板里原有的私有区记号字符被剥掉", () => {
  const html = renderClassicHtml("<ul>\n  <li> {{世界.时间}} </li>\n</ul>", DATA());
  assert.equal(html, "<ul><li>0001/01/01 00:00</li></ul>");
});

// ---------------------------------------------------------------- 核验修复(第 1 轮)补充

test("值落在标签内没加引号的位置(不带引号的属性值、属性名):空白、= 与 / 转成字符引用,拆不出新属性;带引号的属性值、元素内容、<style> 里照常转义", () => {
  const d = { v: `${P} style=position:fixed;inset:0 onmouseover=alert(1)/x`, w: `${P} 值` };
  const html = renderClassicHtml("<span class={{v}}>{{w}}</span><i title=\"{{w}}\" data-a='{{v}}'>{{v}}</i><b {{v}}>x</b><style>.a{content:'{{w}}'}</style>{{w}}", d);
  const strict = `${P}&#32;style&#61;position:fixed;inset:0&#32;onmouseover&#61;alert(1)&#47;x`;
  assert.ok(html.includes(`<span class=${strict}>${P} 值</span>`), html);
  assert.ok(html.includes(`<i title="${P} 值" data-a='${P} style=position:fixed;inset:0 onmouseover=alert(1)/x'>${P} style=position:fixed;inset:0 onmouseover=alert(1)/x</i>`), html);
  assert.ok(html.includes(`<b ${strict}>x</b>`), html);
  assert.ok(html.includes(`<style>.a{content:'${P} 值'}</style>${P} 值`), html);
  // 引号里的值照常把引号转义,拆不出引号
  assert.ok(renderClassicHtml('<i title="{{q}}">x</i>', { q: '"><b>' }).includes('title="&quot;&gt;&lt;b&gt;"'));
  // #each 里的 @key 与字段同样按位置转义
  assert.equal(renderClassicHtml("{{#each 组}}<p class={{@key}}>{{@key}}</p>{{/each}}", { 组: { "占位 键": 1 } }), `<p class=占位&#32;键>占位 键</p>`);
  assert.equal(escapeAttrValue("a b=c/d\te"), "a&#32;b&#61;c&#47;d&#9;e");
});

test("tagContextSlots:标签名、属性名、不带引号的属性值在标签内;带引号的值、元素内容、注释、<style> 与 <textarea> 里的不在", () => {
  const T = (n) => `${n}`;
  const html = `<a${T(0)}><b ${T(1)} c=${T(2)} d="${T(3)}" e='${T(4)}' f=x${T(5)}>${T(6)}</b><!-- ${T(7)} --><style>.x{${T(8)}}</style><textarea>${T(9)}<b ${T(10)}></textarea><i/${T(11)}>`;
  assert.deepEqual([...tagContextSlots(html)].sort((a, b) => a - b), [0, 1, 2, 5, 11]);
});

test("值紧跟在 < 或 </ 之后(模板写成 <{{路径}}>):按标签名位置严格转义,拆不出属性;原始文本元素里同样严格转义", () => {
  const d = { v: `a style=position:fixed;inset:0 onmouseover=alert(1)`, w: "b" };
  const html = renderClassicHtml("<{{v}}>x</{{w}}><style>.a{}<{{v}}</style>", d);
  const strict = "a&#32;style&#61;position:fixed;inset:0&#32;onmouseover&#61;alert(1)";
  assert.ok(html.startsWith(`<${strict}>x</b>`), html);
  assert.ok(html.includes(`<style>.a{}<${strict}</style>`), html);
  const T = (n) => `${n}`;
  assert.deepEqual([...tagContextSlots(`<${T(0)}>x</${T(1)}><style><${T(2)} </${T(3)}</style>${T(4)}`)].sort((a, b) => a - b), [0, 1, 2, 3]);
});

test("{{…}} 标签线性扫描:'{{#each' 后接大段空白、未闭合的长串、大量标签都在 200ms 内完成;与旧正则同一口径(内文里另有 '{{' 的照样识别)", () => {
  const data = { 世界: { 时间: "t" }, a: { b: "x" } };
  const cases = [
    "{{#each " + " ".repeat(200000) + "x",
    "{{#each x" + " ".repeat(200000),
    "{{" + " ".repeat(200000) + "a",
    "{{x" + " ".repeat(200000),
    "{{numOf " + " ".repeat(200000) + "x",
    "{{#if a" + " ".repeat(200000) + "}}x{{/if}}",
    "{{#each x ".repeat(20000),
    "{{".repeat(100000) + "}}",
    "{{a.b}}".repeat(30000),
    " ".repeat(200000) + "<b>",
  ];
  for (const tpl of cases) {
    const t0 = Date.now();
    renderClassicHtml(tpl, data);
    const ms = Date.now() - t0;
    assert.ok(ms < 200, `${tpl.slice(0, 16)}… 用了 ${ms}ms`);
  }
  assert.equal(renderClassicHtml("{{#x {{世界.时间}}", data), "{{#x t");
  assert.equal(renderClassicHtml("{{a{{世界.时间}}", data), "N/A");
});

test("渲染上限:模板超过 256KB、块嵌套超过 64 层、#each 展开过多都只给纯文本说明,不渲染", () => {
  const doc = new FDocument();
  const purify = { sanitize: () => doc.createDocumentFragment() };
  const notes = [];
  for (const tpl of ["x".repeat(CLASSIC_LIMITS.templateMax + 1), "{{#if a}}".repeat(80) + "x" + "{{/if}}".repeat(80), "{{#each 组}}{{#each 组}}{{#each 组}}{{@index}}{{/each}}{{/each}}{{/each}}"]) {
    const frag = renderClassic(tpl, { a: "1", 组: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i])) }, { document: doc, purify });
    assert.equal(frag.childNodes[0].getAttribute("data-gp-classic-notice"), "1");
    notes.push(frag.textContent);
  }
  assert.ok(notes[0].includes("256KB") && notes[1].includes("64 层") && notes[2].includes("展开"), notes.join(" | "));
});

test("renderClassic:{{status}} 与 {{grudge_data}} 缺省与旧宏同用 objectToYaml(页面有 window.jsyaml 时,参数同旧宏),没有时退回 JSON;{{messageId}} 取 opts.msgId", () => {
  const doc = new FDocument();
  const got = [];
  const purify = {
    sanitize(html) {
      got.push(html);
      return doc.createDocumentFragment();
    },
  };
  const savedWin = globalThis.window;
  const dumps = [];
  globalThis.window = { jsyaml: { dump: (o, opts) => (dumps.push(opts), `占位YAML:${Object.keys(o).join(",")}`) } };
  try {
    renderClassic("<pre>{{status}}</pre>#{{messageId}}#{{grudge_data}}", { 世界: { 时间: "t" } }, { document: doc, purify, msgId: 7, userName: "占位主角", charName: "占位角色" });
    assert.equal(got[0], "<pre>占位YAML:世界,_user,_char</pre>#7#占位YAML:世界,_user,_char");
    assert.deepEqual(dumps[0], { lineWidth: -1, noRefs: true, forceQuotes: true, quotingType: '"' });
  } finally {
    if (savedWin === undefined) delete globalThis.window;
    else globalThis.window = savedWin;
  }
  renderClassic("<pre>{{status}}</pre>", { 世界: { 时间: "t" } }, { document: doc, purify, userName: "占位主角", charName: "占位角色" });
  // 值换成记号后才压缩,JSON 里的换行原样保留(与旧宏一样)
  assert.equal(got[1], `<pre>${escapeHtml(JSON.stringify({ 世界: { 时间: "t" }, _user: {}, _char: {} }, null, 2))}</pre>`);
  assert.equal(defaultClassicYaml({ a: 1 }), JSON.stringify({ a: 1 }, null, 2));
});
