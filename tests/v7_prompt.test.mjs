// v7 提示词组装单测(D10 一 7)。夹具一律用占位符。
// 规格 v1.1 第六部分的原文逐字比对:规格文件不存在时跳过那几条。
// 运行:在扩展目录下 node --test tests/v7_prompt.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  assembleStatusMessages,
  assembleGcMessages,
  appendRetryNotice,
  resolveGcJailbreak,
  resolveCardTexts,
  MODULE_INIT_TARGETS,
  opsTextForHistory,
  HISTORY_STORE_MAX,
} from "../scripts/v7/prompt_v7.js";
import { buildSubModelView } from "../scripts/v7/view.js";
import { buildEffectiveRegistry } from "../scripts/v7/registry.js";
import * as T from "../scripts/v7/rule_texts.js";
import { defaultGCPrompts } from "../config/default_gc_prompts.js";
import { hashText } from "../scripts/utils.js";

const SPEC_FILE = process.env.GRUDGE_SPEC_FILE || "";
const ALL_MODULES = ["地点簿", "势力簿", "近期目标"];

// 重试说明:retry_v7.js(U1)在就用真的;加载不了时按 D3 六 1 的逐字说明句桩一份
let buildRetryNoticeV7;
try {
  ({ buildRetryNoticeV7 } = await import("../scripts/v7/retry_v7.js"));
} catch {
  buildRetryNoticeV7 = ({ code, anyModule }) => {
    const books = anyModule ? ",簿册写 簿名.行键.栏目名" : "";
    const rules = `每行只能是覆盖、追加、减少、删除四种写法之一;路径逐字沿用【当前状态】与【模块规格】中的写法,单例区写 区名.字段名,字典区写 区名.条目名.字段名${books};列表字段每行只写一项。`;
    const head = code === "all_invalid" ? "上一次回复的变更块中没有一行可用。" : "上一次回复的变更块中多数行不可用。";
    return head + rules;
  };
}

function reg(opts = {}) {
  return buildEffectiveRegistry(opts);
}

function baseInput(extra = {}) {
  return {
    registry: reg(),
    userName: "用户名占位",
    charName: "角色名占位",
    charDesc: "角色描述占位",
    persona: "用户设定占位",
    stateText: "世界.百科 = 百科文本",
    calcText: "本轮轮次:2",
    newPlotText: "剧情占位",
    userInputs: [],
    ...extra,
  };
}

function sub(text, user = "用户名占位", char = "角色名占位") {
  return text.replaceAll("{{user}}", user).replaceAll("{{char}}", char);
}

test("messages 恰为 [system, user] 两条:S1+S2+S3 在 system,S4+S5+S6 在 user;不加预填", () => {
  const { messages, segments } = assembleStatusMessages(baseInput());
  assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
  for (let i = 1; i < messages.length; i++) assert.notEqual(messages[i].role, messages[i - 1].role);
  assert.equal(segments.length, 6);
  assert.ok(segments.every((s) => typeof s === "string"));
  const [s1, s2, s3, s4, s5, s6] = segments;
  assert.equal(messages[0].content, [s1, s2, s3].join("\n\n"));
  assert.equal(messages[1].content, [s4, s6].join("\n\n"));
  assert.equal(s5, "");
  assert.equal(s3, "【当前状态】\n世界.百科 = 百科文本\n\n【系统计算】\n本轮轮次:2");
  assert.equal(s4, "<new_plot>\n剧情占位\n</new_plot>");
  assert.equal(s6, T.TASK_LINE);
  assert.equal(s2, ["<background_info>", T.DEFAULT_BACKGROUND_NOTE_V7, "角色描述占位", "用户设定占位", "</background_info>"].join("\n"));
});

test("S1 缺省全文:破限、前提、契约、【模块规格】的四个核心区;{{user}} 已替换", () => {
  const { segments } = assembleStatusMessages(baseInput());
  const expected = sub(
    [
      T.DEFAULT_JAILBREAK_V7,
      T.DEFAULT_PREMISE_V7,
      T.contractText(false, false),
      "【模块规格】\n" + [T.WORLD_RULES, T.USER_RULES, T.CHAR_RULES, T.SHEET_RULES].join("\n"),
    ].join("\n\n"),
  );
  assert.equal(segments[0], expected);
  assert.ok(!segments[0].includes("{{user}}"));
  assert.ok(!segments[0].includes("【簿册通则】"));
  assert.ok(!segments[0].includes("簿册写 簿名.行键.栏目名"));
  assert.ok(!segments[0].includes("九、"));
});

test("S1 全部模块与概览:簿册通则、模块规格顺序 地点簿 → 势力簿 → 近期目标、每轮概览、契约第三条与第九条", () => {
  const r = reg({ activeModules: ["近期目标", "势力簿", "地点簿"], briefActive: true });
  const { segments } = assembleStatusMessages(baseInput({ registry: r }));
  const expected = sub(
    [
      T.DEFAULT_JAILBREAK_V7,
      T.DEFAULT_PREMISE_V7,
      T.contractText(true, true),
      "【模块规格】\n" +
        [
          T.WORLD_RULES, T.USER_RULES, T.CHAR_RULES, T.SHEET_RULES, T.BOOKS_GENERAL,
          T.PLACE_RULES, T.FACTION_RULES, T.GOAL_RULES, T.BRIEF_RULES,
        ].join("\n"),
    ].join("\n\n"),
  );
  assert.equal(segments[0], expected);
  assert.ok(segments[0].includes("字典区写 区名.条目名.字段名;簿册写 簿名.行键.栏目名;对象字段"));
  assert.ok(segments[0].includes("\n九、" + T.CONTRACT_BRIEF_ADDENDUM));
});

test("S1 部分模块:簿册通则只列启用的簿名;只开概览时不出簿册通则与簿册路径", () => {
  const onlyPlace = assembleStatusMessages(baseInput({ registry: reg({ activeModules: ["地点簿"] }) })).segments[0];
  assert.ok(onlyPlace.includes("【簿册通则】\n地点簿统称簿册。"));
  assert.ok(onlyPlace.includes(sub(T.PLACE_RULES)));
  assert.ok(!onlyPlace.includes("【势力簿】"));
  assert.ok(!onlyPlace.includes("【近期目标】"));
  const two = assembleStatusMessages(baseInput({ registry: reg({ activeModules: ["近期目标", "势力簿"] }) })).segments[0];
  assert.ok(two.includes("【簿册通则】\n势力簿、近期目标统称簿册。"));
  assert.ok(two.indexOf("【势力簿】") < two.indexOf("【近期目标】"));
  const briefOnly = assembleStatusMessages(baseInput({ registry: reg({ briefActive: true }) })).segments[0];
  assert.ok(!briefOnly.includes("【簿册通则】"));
  assert.ok(!briefOnly.includes("簿册写"));
  assert.ok(briefOnly.includes(T.BRIEF_RULES));
  assert.ok(briefOnly.endsWith(T.BRIEF_RULES));
  assert.ok(briefOnly.includes("九、" + T.CONTRACT_BRIEF_ADDENDUM));
});

test("角色档案规格按模式切换", () => {
  const code = assembleStatusMessages(baseInput({ registry: reg({ cardConfig: { chara_sheet_mode: "code" } }) })).segments[0];
  assert.ok(code.includes(T.SHEET_RULES_CODE));
  assert.ok(!code.includes(T.SHEET_RULES));
  const model = assembleStatusMessages(baseInput()).segments[0];
  assert.ok(model.includes(T.SHEET_RULES));
});

test("S1 同配置逐字不变,staticHash 稳定;状态、剧情、输入变化不影响静态段", () => {
  const r = reg({ activeModules: ALL_MODULES });
  const a = assembleStatusMessages(baseInput({ registry: r }));
  const b = assembleStatusMessages(
    baseInput({ registry: r, stateText: "世界.百科 = 另一文本", calcText: "本轮轮次:3", newPlotText: "剧情二", userInputs: ["输入一"] }),
  );
  assert.equal(a.segments[0], b.segments[0]);
  assert.equal(a.segments[1], b.segments[1]);
  assert.equal(a.staticHash, b.staticHash);
  assert.equal(a.staticHash, hashText(a.segments[0] + a.segments[1]));
  const c = assembleStatusMessages(baseInput({ registry: reg({ activeModules: ["地点簿"] }) }));
  assert.notEqual(a.staticHash, c.staticHash);
  // 两次请求的公共前缀延伸到 S6 末尾
  assert.equal(a.messages[0].content.startsWith(a.segments[0]), true);
});

test("{{user}} 与 {{char}} 逐字替换,名字里的 $ 不被当作替换模式", () => {
  const input = baseInput({ userName: "名$&占$1位$$", charName: "角$'色", charDesc: "{{char}} 与 {{user}}" });
  const { segments } = assembleStatusMessages(input);
  assert.ok(segments[0].includes("当前地点:名$&占$1位$$ 此刻所处的具体场所。"));
  assert.ok(segments[1].includes("角$'色 与 名$&占$1位$$"));
  assert.ok(!segments.join("").includes("{{user}}"));
  // 没给名字时宏保留原样
  const raw = assembleStatusMessages(baseInput({ userName: "", charName: undefined })).segments[0];
  assert.ok(raw.includes("{{user}}"));
});

test("背景段:卡上说明、角色描述与用户设定的开关", () => {
  const r = reg({ cardConfig: { background_note: "背景说明占位", char_info: false } });
  const { segments } = assembleStatusMessages(baseInput({ registry: r }));
  assert.equal(segments[1], ["<background_info>", "背景说明占位", "用户设定占位", "</background_info>"].join("\n"));
  const r2 = reg({ cardConfig: { user_info: false } });
  const s2 = assembleStatusMessages(baseInput({ registry: r2, charDesc: "  " })).segments[1];
  assert.equal(s2, ["<background_info>", T.DEFAULT_BACKGROUND_NOTE_V7, "</background_info>"].join("\n"));
});

test("卡上破限与前提取代缺省文字", () => {
  const r = reg({ cardConfig: { jailbreak: "破限占位", premise: "前提占位" } });
  const s1 = assembleStatusMessages(baseInput({ registry: r })).segments[0];
  assert.ok(s1.startsWith("破限占位\n\n前提占位\n\n【输出契约】"));
  assert.ok(!s1.includes(T.DEFAULT_PREMISE_V7));
});

test("【本卡补充规则】:前导句、【区名】字段名:说明 的格式、子字段写法、额外规则原文;未启用模块的说明不出", () => {
  const r = reg({
    cardConfig: {
      field_notes: [
        { root: "女性角色", field: "穿着", text: "说明占位一" },
        { root: "女性角色", field: "债务", sub: "方向", text: "说明占位二\n第二行" },
        { root: "地点簿", field: "描述", text: "说明占位三" },
      ],
      extra_rules: [{ title: "标题占位", content: "额外规则占位" }],
    },
  });
  const s1 = assembleStatusMessages(baseInput({ registry: r })).segments[0];
  assert.ok(
    s1.endsWith(
      "\n\n" +
        ["【本卡补充规则】", T.CARD_RULES_PREFACE, "【女性角色】穿着:说明占位一", "【女性角色】债务.方向:说明占位二 第二行", "额外规则占位"].join(
          "\n",
        ),
    ),
  );
  assert.ok(!s1.includes("说明占位三"));
  assert.ok(!s1.includes("标题占位"));
  assert.ok(!s1.includes("女性角色.债务.方向"));
  const withPlace = assembleStatusMessages(
    baseInput({ registry: reg({ activeModules: ["地点簿"], cardConfig: { field_notes: [{ root: "地点簿", field: "描述", text: "说明占位三" }] } }) }),
  ).segments[0];
  assert.ok(withPlace.includes("【地点簿】描述:说明占位三"));
  // 没有补充规则时整节不出
  assert.ok(!assembleStatusMessages(baseInput()).segments[0].includes("【本卡补充规则】"));
});

test("<user_input>:单条直接写原文,多条按条编号各占一段,没有输入或近期目标未启用时整块不出现", () => {
  const r = reg({ activeModules: ["近期目标"] });
  const one = assembleStatusMessages(baseInput({ registry: r, userInputs: ["输入一"] }));
  assert.equal(one.segments[4], "<user_input>\n输入一\n</user_input>");
  assert.equal(one.messages[1].content, [one.segments[3], one.segments[4], one.segments[5]].join("\n\n"));
  const two = assembleStatusMessages(baseInput({ registry: r, userInputs: ["输入一", "", "输入二"] }));
  assert.equal(two.segments[4], "<user_input>\n第1条：输入一\n\n第2条：输入二\n</user_input>");
  assert.equal(assembleStatusMessages(baseInput({ registry: r, userInputs: [] })).segments[4], "");
  assert.equal(assembleStatusMessages(baseInput({ registry: r })).segments[4], "");
  const off = assembleStatusMessages(baseInput({ userInputs: ["输入一"] }));
  assert.equal(off.segments[4], "");
  assert.ok(!off.messages[1].content.includes("<user_input>"));
});

test("指令模式:S6 为指令包裹接指令原文(截 2000 字);指令原文同时是 <user_input> 的最后一条", () => {
  const r = reg({ activeModules: ["近期目标"] });
  const directive = "指令占位";
  const { segments, messages } = assembleStatusMessages(
    baseInput({ registry: r, directiveText: directive, userInputs: ["输入一", directive] }),
  );
  assert.equal(segments[5], T.DIRECTIVE_WRAP + "\n" + directive);
  assert.ok(segments[4].endsWith("第2条：指令占位\n</user_input>"));
  assert.ok(messages[1].content.endsWith(T.DIRECTIVE_WRAP + "\n" + directive));
  const long = "占".repeat(2100);
  const s6 = assembleStatusMessages(baseInput({ directiveText: long })).segments[5];
  assert.equal(s6, T.DIRECTIVE_WRAP + "\n" + "占".repeat(2000));
});

test("模块初始化:S6 为 MODULE_INIT_WRAP,两处模块名都替换", () => {
  const r = reg({ activeModules: ["势力簿"] });
  const s6 = assembleStatusMessages(baseInput({ registry: r, moduleInitName: "势力簿" })).segments[5];
  assert.equal(s6, T.MODULE_INIT_WRAP("势力簿"));
  assert.ok(s6.includes("本轮只处理势力簿。"));
  assert.ok(s6.includes("中势力簿的建立规则"));
  assert.ok(!s6.includes("模块名"));
});

test("重试说明接在 user 消息末尾;每次从同一份 baseMessages 生成,第 3 次替换而不叠加;不改入参", () => {
  const base = assembleStatusMessages(baseInput()).messages;
  const snapshot = JSON.stringify(base);
  const n1 = buildRetryNoticeV7({ code: "no_block", items: [] });
  const n2 = buildRetryNoticeV7({ code: "all_invalid", items: [], anyModule: false });
  const m2 = appendRetryNotice(base, n1);
  const m3 = appendRetryNotice(base, n2);
  assert.equal(JSON.stringify(base), snapshot);
  assert.deepEqual(m2.map((m) => m.role), ["system", "user"]);
  assert.equal(m2[0].content, base[0].content);
  assert.equal(m2[1].content, base[1].content + "\n\n" + n1);
  assert.equal(m3[1].content, base[1].content + "\n\n" + n2);
  assert.ok(!m3[1].content.includes(n1));
  assert.deepEqual(appendRetryNotice(base, ""), base);
  assert.notEqual(appendRetryNotice(base, ""), base);
});

test("contractText:有无模块两种;第九条只在概览开启时出现", () => {
  const noMod = T.contractText(false);
  const withMod = T.contractText(true);
  assert.ok(noMod.includes("字典区写 区名.条目名.字段名;对象字段的子字段接在字段名之后"));
  assert.ok(withMod.includes("字典区写 区名.条目名.字段名;簿册写 簿名.行键.栏目名;对象字段的子字段接在字段名之后"));
  assert.equal(noMod, T.CONTRACT_TEXT);
  assert.equal(noMod.split("\n").length, 9);
  assert.equal(T.contractText(true, true), withMod + "\n九、" + T.CONTRACT_BRIEF_ADDENDUM);
});

// ---- 空状态首抽与空簿模块初始化的组装(评审 R5-R4,核验遗留 5) ----

function assertContractSkeleton(system, anyModule) {
  for (const s of ['覆盖写"路径 = 值"', '追加写"路径 += 值"', '减少写"路径 -= 值"', '删除写"DEL 路径"', '"路径#编号"', '"路径#编号.子字段"']) {
    assert.ok(system.includes(s), s);
  }
  assert.ok(system.includes("单例区写 区名.字段名;字典区写 区名.条目名.字段名"));
  assert.equal(system.includes("簿册写 簿名.行键.栏目名"), anyModule);
}

function assertRetryTail(messages, anyModule) {
  for (const code of ["all_invalid", "invalid_majority"]) {
    const notice = buildRetryNoticeV7({ code, items: [], anyModule });
    const m = appendRetryNotice(messages, notice);
    assert.deepEqual(m.map((x) => x.role), ["system", "user"]);
    assert.ok(m[1].content.endsWith("\n\n" + notice), code);
    assert.ok(notice.includes("单例区写 区名.字段名"), code);
    assert.ok(notice.includes("字典区写 区名.条目名.字段名"), code);
    assert.equal(notice.includes("簿册写 簿名.行键.栏目名"), anyModule, code);
  }
}

test("空状态首抽:【当前状态】只有固定句,【系统计算】只出能算出的行,契约骨架齐全,仍是两条消息", () => {
  for (const active of [[], ALL_MODULES]) {
    const registry = reg({ activeModules: active });
    const view = buildSubModelView({ baseData: {}, registry, released: [], calc: { round: 1 } });
    assert.equal(view.stateText, T.STATE_EMPTY_TEXT);
    const expectedCalc = active.length ? ["本轮轮次:1", "簿册剩余容量:地点簿 20/20;势力簿 8/8"] : ["本轮轮次:1"];
    assert.equal(view.calcText, expectedCalc.join("\n"));
    const { messages, segments } = assembleStatusMessages(
      baseInput({ registry, stateText: view.stateText, calcText: view.calcText, userInputs: [] }),
    );
    assert.equal(segments[2], "【当前状态】\n" + T.STATE_EMPTY_TEXT + "\n\n【系统计算】\n" + view.calcText);
    assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
    assertContractSkeleton(messages[0].content, active.length > 0);
    assert.equal(messages[0].content.includes("【簿册通则】"), active.length > 0);
    assert.ok(!messages[1].content.includes("<user_input>"));
    assertRetryTail(messages, active.length > 0);
  }
  // stateText 缺省时同样落到固定句
  assert.ok(assembleStatusMessages(baseInput({ stateText: "" })).segments[2].startsWith("【当前状态】\n" + T.STATE_EMPTY_TEXT));
});

test("空簿模块初始化:S6 两处模块名正确,【模块规格】含该模块规格与簿册通则,<user_input> 不出现,容量满额", () => {
  for (const mod of ["地点簿", "势力簿"]) {
    const registry = reg({ activeModules: [mod, "近期目标"] });
    const baseData = { 世界: { 百科: "百科文本", 时间: "2001/01/01 08:00" } };
    const placeSel = mod === "地点簿" ? { full: new Set(), others: [], matchedKey: null } : null;
    const view = buildSubModelView({ baseData, registry, released: [], placeSel, calc: { round: 4 } });
    const cap = mod === "地点簿" ? "地点簿 20/20" : "势力簿 8/8";
    assert.ok(view.calcText.split("\n").includes(`簿册剩余容量:${cap}`));
    assert.ok(!view.stateText.includes(mod));
    const { messages, segments } = assembleStatusMessages(
      baseInput({ registry, stateText: view.stateText, calcText: view.calcText, userInputs: [], moduleInitName: mod }),
    );
    assert.equal(segments[5], T.MODULE_INIT_WRAP(mod));
    assert.ok(segments[5].includes(`本轮只处理${mod}。`) && segments[5].includes(`中${mod}的建立规则`));
    const rules = sub(mod === "地点簿" ? T.PLACE_RULES : T.FACTION_RULES);
    assert.ok(messages[0].content.includes(rules));
    assert.ok(messages[0].content.includes(T.booksGeneral([mod, "近期目标"])));
    assert.equal(segments[4], "");
    assert.ok(!messages[1].content.includes("<user_input>"));
    assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
    assertContractSkeleton(messages[0].content, true);
    assertRetryTail(messages, true);
    // 模块初始化本轮输入为空:调用方误传了输入也不出现 <user_input>
    const withInputs = assembleStatusMessages(
      baseInput({ registry, stateText: view.stateText, calcText: view.calcText, userInputs: ["输入占位"], moduleInitName: mod }),
    );
    assert.equal(withInputs.segments[4], "");
    assert.ok(!withInputs.messages[1].content.includes("<user_input>"));
    assert.ok(!withInputs.messages[1].content.includes("输入占位"));
    assert.deepEqual(withInputs.messages, messages);
  }
});

// ---- 规格文件逐字比对 ----

function readSpecPartSix() {
  if (!fs.existsSync(SPEC_FILE)) return null;
  const lines = fs.readFileSync(SPEC_FILE, "utf8").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.startsWith("六、写给副模型的全部新增规则原文"));
  if (start < 0) return null;
  const items = new Map();
  let cur = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    const m = /^(\d+)\. (.*)$/.exec(l);
    // 只取第 1 至 6 条;第 7 条是主模型注入格式
    if (m && Number(m[1]) >= 7) break;
    if (m) {
      cur = { head: m[2], body: [] };
      items.set(Number(m[1]), cur);
      continue;
    }
    if (!cur) continue;
    if (l.trim() === "") {
      if (cur.body.length) cur = null;
      continue;
    }
    cur.body.push(l);
  }
  return items;
}

const specItems = readSpecPartSix();

test("规格六原文:契约增补、簿册通则(全部启用)、势力簿、地点簿、近期目标、每轮概览逐字相同", { skip: !specItems && "规格文件不存在" }, () => {
  assert.equal(specItems.get(1).body.join("\n"), T.CONTRACT_BRIEF_ADDENDUM);
  assert.ok(specItems.get(2).head.startsWith("【簿册通则】"));
  assert.equal("【簿册通则】\n" + specItems.get(2).body.join("\n"), T.BOOKS_GENERAL);
  assert.equal(T.booksGeneral(ALL_MODULES), T.BOOKS_GENERAL);
  const block = (n) => [specItems.get(n).head, ...specItems.get(n).body].join("\n");
  assert.equal(block(3), T.FACTION_RULES);
  assert.equal(block(4), T.PLACE_RULES);
  assert.equal(block(5), T.GOAL_RULES);
  assert.equal(block(6), T.BRIEF_RULES);
});

// ---- v7 GC ----

const GC_FORBIDDEN = ["DEL", "+=", "-=", "#编号", "【输出契约】", "【系统计算】", "变更块"];

function gcInput(extra = {}) {
  return {
    registry: reg(),
    userName: "用户名占位",
    charName: "角色名占位",
    charDesc: "角色描述占位",
    persona: "用户设定占位",
    gcViewYaml: "世界:\n  百科: 百科文本",
    recentPlotText: "最近剧情占位",
    ...extra,
  };
}

test("GC 组装:两条消息,G1 结构与顺序,G3 状态、G4 剧情、G5 任务", () => {
  const r = reg({ activeModules: ALL_MODULES });
  const { messages, segments, staticHash } = assembleGcMessages(gcInput({ registry: r }));
  assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
  const [g1, g2, g3, g4, g5] = segments;
  const jb = T.DEFAULT_JAILBREAK_V7.split("\n").map((l) => (l.includes("唯一任务") ? T.GC_JAILBREAK_TASK_LINE : l)).join("\n");
  const expectedG1 = sub(
    [
      jb,
      T.GC_TASK,
      T.GC_RULES,
      "【模块规格】\n" +
        [T.WORLD_RULES_GC, T.USER_RULES_GC, T.CHAR_RULES_GC, T.SHEET_RULES_GC, T.booksGeneral(["势力簿", "地点簿"]), T.PLACE_RULES, T.FACTION_RULES].join("\n"),
      T.GC_OUTPUT,
    ].join("\n\n"),
  );
  assert.equal(g1, expectedG1);
  assert.equal(g2, ["<background_info>", T.DEFAULT_BACKGROUND_NOTE_V7, "角色描述占位", "用户设定占位", "</background_info>"].join("\n"));
  assert.equal(g3, "【当前状态】\n世界:\n  百科: 百科文本");
  assert.equal(g4, "<recent_plot>\n最近剧情占位\n</recent_plot>");
  assert.equal(g5, T.GC_TASK_LINE);
  assert.equal(messages[0].content, [g1, g2, g3].join("\n\n"));
  assert.equal(messages[1].content, [g4, g5].join("\n\n"));
  assert.equal(staticHash, hashText(g1 + g2));
  // 近期目标不进 GC
  assert.ok(!g1.includes("【近期目标】"));
  assert.ok(!g1.includes("、近期目标统称簿册"));
});

test("GC 破限:占位句或缺失时用本卡 v7 破限并替换含唯一任务的那一行;真实破限原样使用;没有该行时末尾追加", () => {
  const dflt = assembleGcMessages(gcInput()).segments[0];
  assert.ok(dflt.startsWith(T.DEFAULT_JAILBREAK_V7.split("\n").slice(0, -1).join("\n") + "\n" + T.GC_JAILBREAK_TASK_LINE + "\n\n"));
  assert.ok(!dflt.includes("状态变更块"));
  const placeholder = assembleGcMessages(gcInput({ gcPrompts: defaultGCPrompts })).segments[0];
  assert.equal(placeholder, dflt);
  const real = assembleGcMessages(gcInput({ gcJailbreak: "卡上破限占位" })).segments[0];
  assert.ok(real.startsWith("卡上破限占位\n\n" + T.GC_TASK));
  const r = reg({ cardConfig: { jailbreak: "破限第一行\n破限第二行" } });
  assert.equal(resolveGcJailbreak(r, null), "破限第一行\n破限第二行\n" + T.GC_JAILBREAK_TASK_LINE);
  assert.equal(resolveGcJailbreak(r, "   "), "破限第一行\n破限第二行\n" + T.GC_JAILBREAK_TASK_LINE);
});

test("GC 静态段与 *_GC 常量不含变更块写法", () => {
  for (const active of [[], ["地点簿"], ALL_MODULES]) {
    const g1 = assembleGcMessages(gcInput({ registry: reg({ activeModules: active, briefActive: true }) })).segments[0];
    for (const bad of GC_FORBIDDEN) assert.ok(!g1.includes(bad), `${active.join("、")} 含 ${bad}`);
  }
  for (const name of ["WORLD_RULES_GC", "USER_RULES_GC", "CHAR_RULES_GC", "SHEET_RULES_GC", "GC_TASK", "GC_RULES", "GC_OUTPUT", "GC_TASK_LINE", "GC_JAILBREAK_TASK_LINE"]) {
    for (const bad of GC_FORBIDDEN) assert.ok(!T[name].includes(bad), `${name} 含 ${bad}`);
  }
  // 只启用近期目标时 GC 不出簿册通则
  const goalOnly = assembleGcMessages(gcInput({ registry: reg({ activeModules: ["近期目标"] }) })).segments[0];
  assert.ok(!goalOnly.includes("【簿册通则】"));
});

test("GC 模块规格变体与状态版只差设计列出的改动", () => {
  assert.ok(T.WORLD_RULES_GC.includes("\n时间:格式 YYYY/MM/DD HH:MM。\n"));
  assert.ok(!T.WORLD_RULES_GC.includes("每轮都写"));
  assert.ok(T.USER_RULES_GC.endsWith("持有金钱:{{user}} 的现金与账户余额。"));
  assert.ok(!T.CHAR_RULES_GC.includes("追加写法"));
  assert.ok(!T.CHAR_RULES_GC.includes("状态有变化时才写"));
  assert.ok(T.CHAR_RULES_GC.endsWith("离场角色字段的时效标记。"));
  assert.equal(T.WORLD_RULES_GC.split("\n").length, T.WORLD_RULES.split("\n").length);
  assert.equal(T.CHAR_RULES_GC.split("\n").length, T.CHAR_RULES.split("\n").length);
});

// ---- 核验修复第 1 轮 ----

test("模块初始化目标只认 地点簿、势力簿:其他非空值抛错;空值按普通抽取", () => {
  assert.deepEqual([...MODULE_INIT_TARGETS], ["地点簿", "势力簿"]);
  const r = reg({ activeModules: ALL_MODULES });
  for (const bad of ["近期目标", "占位模块", " 地点簿", 1, {}]) {
    assert.throws(() => assembleStatusMessages(baseInput({ registry: r, moduleInitName: bad })), TypeError, String(bad));
  }
  for (const none of [undefined, null, ""]) {
    const { segments } = assembleStatusMessages(baseInput({ registry: r, moduleInitName: none, userInputs: ["输入一"] }));
    assert.equal(segments[5], T.TASK_LINE);
    assert.equal(segments[4], "<user_input>\n输入一\n</user_input>");
  }
});

test("userInputs 传成单个字符串时按一条输入处理", () => {
  const r = reg({ activeModules: ["近期目标"] });
  assert.equal(assembleStatusMessages(baseInput({ registry: r, userInputs: "输入一" })).segments[4], "<user_input>\n输入一\n</user_input>");
  assert.equal(assembleStatusMessages(baseInput({ registry: r, userInputs: "  " })).segments[4], "");
});

test("resolveCardTexts:卡值优先,没有或为空白时用缺省文字;组装与它口径一致", () => {
  assert.deepEqual(resolveCardTexts(reg()), {
    jailbreak: T.DEFAULT_JAILBREAK_V7,
    premise: T.DEFAULT_PREMISE_V7,
    backgroundNote: T.DEFAULT_BACKGROUND_NOTE_V7,
  });
  assert.deepEqual(resolveCardTexts(null), resolveCardTexts(reg()));
  const r = reg({ cardConfig: { jailbreak: "破限占位", background_note: "背景占位" } });
  assert.deepEqual(resolveCardTexts(r), { jailbreak: "破限占位", premise: T.DEFAULT_PREMISE_V7, backgroundNote: "背景占位" });
  // 手工拼的注册表里空串同样落到缺省
  assert.equal(resolveCardTexts({ jailbreak: " ", premise: "", backgroundNote: null }).premise, T.DEFAULT_PREMISE_V7);
  const { segments } = assembleStatusMessages(baseInput({ registry: r }));
  assert.ok(segments[0].startsWith("破限占位\n\n" + sub(T.DEFAULT_PREMISE_V7)));
  assert.ok(segments[1].startsWith("<background_info>\n背景占位\n"));
});

test("GC 破限:多行含唯一任务时只换第一行、其余删掉;含变更块的其他行删掉", () => {
  const r = reg({ cardConfig: { jailbreak: "行一 唯一任务\n行二 唯一任务\n行三\n行四 变更块\n行五" } });
  const jb = resolveGcJailbreak(r, null);
  assert.equal(jb, [T.GC_JAILBREAK_TASK_LINE, "行三", "行五"].join("\n"));
  assert.equal(jb.split("\n").filter((l) => l === T.GC_JAILBREAK_TASK_LINE).length, 1);
  const g1 = assembleGcMessages(gcInput({ registry: r })).segments[0];
  assert.ok(!g1.includes("变更块"));
  assert.ok(!g1.includes("唯一任务\n行二"));
  // 真实的卡上 GC 破限是用户内容,原样使用
  assert.equal(resolveGcJailbreak(r, "卡上破限 变更块"), "卡上破限 变更块");
});

test("GC 状态段:误传对象时抛错;YAML 里顶格的 近期目标 块被剔除,其余原样", () => {
  assert.throws(() => assembleGcMessages(gcInput({ gcViewYaml: { 世界: { 百科: "百科文本" } } })), TypeError);
  assert.throws(() => assembleGcMessages(gcInput({ gcViewYaml: undefined, stateYaml: 1 })), TypeError);
  const yaml = [
    "世界:",
    "  百科: 百科文本",
    "近期目标:",
    "  目标甲:",
    "    目标: 目标文本",
    "    锚词:",
    "      - 锚词一",
    "",
    "地点簿:",
    "  地点甲:",
    "    类型: 居所",
    '"近期目标": {}',
    "近期目标占位:",
    "  占位: 值",
  ].join("\n");
  const g3 = assembleGcMessages(gcInput({ gcViewYaml: yaml })).segments[2];
  assert.equal(
    g3,
    "【当前状态】\n" + ["世界:", "  百科: 百科文本", "地点簿:", "  地点甲:", "    类型: 居所", "近期目标占位:", "  占位: 值"].join("\n"),
  );
  assert.ok(!g3.includes("目标文本"));
  assert.ok(!g3.includes("锚词一"));
  // 没给状态时为空段,不抛错
  assert.equal(assembleGcMessages(gcInput({ gcViewYaml: undefined })).segments[2], "【当前状态】\n");
});

// ------------------------------------------------------------------ 背景段世界书与【近两轮输出】(10/1)

test("背景段:世界书'角色定义前'的内容接在卡上说明之后,前面是说明句;空白时这一段不出现;GC 背景段不受影响", () => {
  const s2 = assembleStatusMessages(baseInput({ worldInfoBefore: "  世界书占位一\n世界书占位二  " })).segments[1];
  assert.equal(
    s2,
    ["<background_info>", T.DEFAULT_BACKGROUND_NOTE_V7, T.WORLD_INFO_NOTE_V7, "世界书占位一\n世界书占位二", "角色描述占位", "用户设定占位", "</background_info>"].join("\n"),
  );
  for (const blank of [undefined, null, "", "  \n "]) {
    assert.equal(
      assembleStatusMessages(baseInput({ worldInfoBefore: blank })).segments[1],
      ["<background_info>", T.DEFAULT_BACKGROUND_NOTE_V7, "角色描述占位", "用户设定占位", "</background_info>"].join("\n"),
    );
  }
  const g2 = assembleGcMessages(gcInput()).segments[1];
  assert.ok(!g2.includes(T.WORLD_INFO_NOTE_V7));
});

test("背景段的世界书进静态哈希:同一内容逐字不变,内容变了哈希才变;状态与剧情变化不影响", () => {
  const a = assembleStatusMessages(baseInput({ worldInfoBefore: "世界书占位" }));
  const b = assembleStatusMessages(baseInput({ worldInfoBefore: "世界书占位", stateText: "世界.百科 = 另一段", newPlotText: "另一段剧情" }));
  const c = assembleStatusMessages(baseInput({ worldInfoBefore: "世界书占位改" }));
  assert.equal(a.staticHash, b.staticHash);
  assert.notEqual(a.staticHash, c.staticHash);
  assert.ok(a.messages[0].content.startsWith(a.segments[0] + "\n\n" + a.segments[1]));
});

test("【近两轮输出】接在【系统计算】之后:只取最后两轮、按先后、带轮次标题;空文本跳过;每轮截 4000 字;没有时 S3 不变", () => {
  const plain = assembleStatusMessages(baseInput()).segments[2];
  const history = [
    { round: 3, text: "输出占位三" },
    { round: 4, text: "  " },
    { round: 5, text: "输出占位五" },
    { round: 6, text: "输出占位六\n第二行占位" },
  ];
  const s3 = assembleStatusMessages(baseInput({ history })).segments[2];
  assert.equal(
    s3,
    plain + "\n\n" + [T.HISTORY_NOTE_V7, T.historyRoundLabel(5) + "\n输出占位五", T.historyRoundLabel(6) + "\n输出占位六\n第二行占位"].join("\n\n"),
  );
  assert.ok(!s3.includes("输出占位三"));
  // 只在 system 消息里,user 消息不变
  const withH = assembleStatusMessages(baseInput({ history }));
  assert.equal(withH.messages[1].content, assembleStatusMessages(baseInput()).messages[1].content);
  // 截断与缺轮次
  const long = "占".repeat(4100);
  const s3b = assembleStatusMessages(baseInput({ history: [{ round: null, text: long }] })).segments[2];
  assert.ok(s3b.includes(T.historyRoundLabel(null) + "\n" + "占".repeat(4000)));
  assert.ok(!s3b.includes("占".repeat(4001)));
  for (const none of [undefined, [], [{ round: 1, text: "" }], "不是数组"]) {
    assert.equal(assembleStatusMessages(baseInput({ history: none })).segments[2], plain);
  }
});

test("轮次标题:正整数写第几轮,其余写更早一轮", () => {
  assert.equal(T.historyRoundLabel(7), "第7轮的输出:");
  for (const r of [0, -1, 1.5, null, undefined, "7"]) assert.equal(T.historyRoundLabel(r), "更早一轮的输出:");
});

test("opsTextForHistory:取最后一个完整变更块的块内内容;没有完整块取整段;统一换行;截 6000 字", () => {
  assert.equal(opsTextForHistory("前言\n<grudge_ops>\n行一\n行二\n</grudge_ops>\n后记"), "行一\n行二");
  assert.equal(opsTextForHistory("<grudge_ops>\n旧块\n</grudge_ops>\n<grudge_ops>\r\n新块\r\n</grudge_ops>"), "新块");
  assert.equal(opsTextForHistory("  没有标签的输出\r\n第二行 "), "没有标签的输出\n第二行");
  assert.equal(opsTextForHistory("<grudge_ops>\n没有闭标签"), "<grudge_ops>\n没有闭标签");
  assert.equal(opsTextForHistory(null), "");
  assert.equal(opsTextForHistory("<grudge_ops>\n</grudge_ops>"), "");
  assert.equal(opsTextForHistory("字".repeat(HISTORY_STORE_MAX + 50)).length, HISTORY_STORE_MAX);
});
