// 卡升级向导纯函数层(scripts/status_upgrade_logic.js)单测,设计 D10 一 23。
// 真实输入取 config/default_status_prompts.js 的默认文本(只断言结构、分区与标记,不把文本抄进夹具);
// 自造夹具一律用占位符。禁用引导词与对错符号以码位构造,源文件里不出现字面。
// 运行:在扩展目录下 node --test tests/status_upgrade_logic.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as L from "../scripts/status_upgrade_logic.js";
import * as R from "../scripts/v7/registry.js";
import * as T from "../scripts/v7/rule_texts.js";
import { defaultStatusPrompts } from "../config/default_status_prompts.js";

const cp = (...codes) => String.fromCodePoint(...codes);
// 四种引导写法、另两个禁用词与六个对错符号
const LEAD_A = cp(0x4f8b, 0x5982);
const LEAD_B = cp(0x6bd4, 0x5982);
const LEAD_C = cp(0x5982) + ":";
const LEAD_C_FULL = cp(0x5982, 0xff1a);
const LEAD_D = cp(0x4f8b) + ":";
const WORD_E = cp(0x793a, 0x4f8b);
const WORD_F = cp(0x4e3e, 0x4f8b);
const MARKS = [0x2713, 0x2714, 0x2717, 0x2718, 0x274c, 0x2705].map((c) => cp(c));
// 三个英文引导写法同样以转义书写
const EN_A = "e\x2eg\x2e";
const EN_B = "for\x20example";
const EN_C = "such\x20as";

const BUILTIN_NOTES = [T.WORLD_RULES, T.USER_RULES, T.CHAR_RULES];
const extractDefault = () =>
  L.extractFromPromptConfig(defaultStatusPrompts, {
    registry: R,
    builtinNotes: BUILTIN_NOTES,
    replacementLine: T.DEFAULT_JAILBREAK_V7.split("\n").filter(Boolean).at(-1),
  });
const allCandidates = (r) => [...r.importable, ...r.builtin, ...r.conflicts, ...r.extras];

// 系统字段、派生字段(世界.时间 除外)与角色档案固定字段
const SYSTEM_PATHS = new Set(["服饰tag|", "在场追踪|上次在场时间", "在场追踪|离场时长", "债务|发生时间"]);
const SHEET_FIXED = new Set(["基调", "记忆点", "DNA"]);
const isSystemPath = (c) => SYSTEM_PATHS.has(`${c.field}|${c.sub ?? ""}`);
// 与 v7 冲突的指令词(设 null 删除、JSON、数组形态、时间戳、双引号与 YAML 安全输出)
const FORBIDDEN_INSTR = /\bnull\b|json|数组|\barray\b|时间戳|双引号|yaml|\[\s*YYYY/i;

// ---- 分区 ----

test("默认文本:四区结构、数量与各候选的基本不变量", () => {
  const r = extractDefault();
  for (const k of ["importable", "builtin", "conflicts", "extras"]) assert.ok(Array.isArray(r[k]), k);
  assert.deepEqual(r.found, { config: true, jailbreak: true, premise: true, background: true, rule10: true });
  assert.equal(r.charInfo, true);
  assert.equal(r.userInfo, true);
  // 默认文本变动时核对分区后更新这组数字(10/6 字段表去掉 认知、妆容:这两条从已内置区移到冲突区)
  assert.equal(r.importable.length, 0);
  assert.equal(r.builtin.length, 40);
  assert.equal(r.conflicts.length, 41);
  assert.equal(r.extras.length, 0);
  for (const f of ["认知", "妆容"]) {
    const c = allCandidates(r).find((x) => x.source === "schema" && x.root === "女性角色" && x.field === f);
    assert.ok(c, f);
    assert.equal(c.zone, "conflict", f);
  }
  const ids = allCandidates(r).map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "候选 id 唯一");
  for (const c of allCandidates(r)) {
    assert.equal(typeof c.example, "boolean");
    assert.deepEqual(c.flags, { example: c.example });
  }
  for (const c of r.conflicts) {
    assert.equal(c.zone, "conflict");
    assert.equal(c.checked, false);
    assert.ok(c.reason && c.reason.length > 0, "冲突候选附原因");
  }
  for (const c of r.builtin) {
    assert.equal(c.zone, "builtin");
    assert.equal(c.checked, false, "v7 已内置区默认不勾选");
    assert.equal(typeof c.builtinText, "string");
    assert.ok(c.builtinText.length > 0, "给出 v7 内置说明供并列对照");
  }
  for (const c of r.importable) assert.equal(c.checked, !c.example);
  for (const c of r.extras) assert.equal(c.checked, false);
});

test("默认文本:系统字段、派生字段与角色档案固定字段一律进冲突区", () => {
  const r = extractDefault();
  const conflictKeys = new Set(r.conflicts.filter((c) => c.field).map((c) => `${c.root}|${c.field}|${c.sub ?? ""}`));
  for (const k of [
    "女性角色|服饰tag|",
    "女性角色|在场追踪|上次在场时间",
    "女性角色|在场追踪|离场时长",
    "女性角色|债务|发生时间",
    "男性角色|在场追踪|上次在场时间",
    "男性角色|在场追踪|离场时长",
    "男性角色|债务|发生时间",
    "角色档案|基调|",
    "角色档案|记忆点|",
    "角色档案|DNA|",
  ]) {
    assert.ok(conflictKeys.has(k), `冲突区应含 ${k}`);
  }
  for (const c of [...r.importable, ...r.builtin, ...r.extras]) {
    assert.ok(!isSystemPath(c), `非冲突区不应含系统字段 ${c.field}.${c.sub}`);
    assert.notEqual(c.root, "角色档案", "角色档案不进可导入与已内置区");
    assert.ok(!(c.roots || []).includes("角色档案"));
  }
});

test("默认文本:思考、格式、自检与 Step 3 的冲突主题都进冲突区", () => {
  const r = extractDefault();
  const bySource = (s) => r.conflicts.filter((c) => c.source === s);
  assert.ok(bySource("header").length >= 1, "开头的输出控制段");
  assert.ok(bySource("analyze").length >= 1, "Step 1 静默分析");
  assert.ok(bySource("format").length >= 1, "Step 2 格式要求");
  assert.ok(bySource("check").length >= 1, "Step 4 自检清单");
  const step3Reasons = new Set(bySource("step3").map((c) => c.reason));
  const expectReason = (re) => assert.ok([...step3Reasons].some((x) => re.test(x)), `Step 3 冲突原因应覆盖 ${re}`);
  expectReason(/null/);
  expectReason(/数组/);
  expectReason(/YAML|引号/);
  expectReason(/时间戳|时效/);
  expectReason(/每轮/);
  expectReason(/增量/);
  // 冲突候选的原文保留,供界面折叠显示
  for (const c of r.conflicts) assert.ok(String(c.original || c.text).length > 0);
});

test("按默认勾选导出的配置:不含系统字段与 null、JSON、数组、时间戳、双引号指令", () => {
  const cfg = L.buildModuleConfig(extractDefault(), { registryVersion: R.REGISTRY_VERSION });
  for (const n of cfg.field_notes) {
    assert.ok(!isSystemPath(n), `${n.field}.${n.sub}`);
    assert.notEqual(n.root, "角色档案");
    assert.ok(!SHEET_FIXED.has(n.field));
    assert.ok(!FORBIDDEN_INSTR.test(n.text), n.text);
  }
  for (const e of cfg.extra_rules) assert.ok(!FORBIDDEN_INSTR.test(e.content), e.content);
  // 破限与前提按默认勾选替换后不再要求 JSON 与 <outdated_data>
  assert.ok(!/json|schema|outdated_data/i.test(cfg.jailbreak));
  assert.ok(!/json|outdated_data/i.test(cfg.premise));
});

test("全部勾选(带样例标记的除外)导出的字段说明同样不含冲突指令", () => {
  const r = extractDefault();
  for (const c of [...r.importable, ...r.builtin, ...r.extras]) c.checked = !c.example;
  // 冲突区即使被误勾也不导出
  for (const c of r.conflicts) c.checked = true;
  const cfg = L.buildModuleConfig(r, { registryVersion: R.REGISTRY_VERSION });
  assert.ok(cfg.field_notes.length > 0);
  for (const n of cfg.field_notes) {
    assert.ok(!isSystemPath(n), `${n.field}.${n.sub}`);
    assert.notEqual(n.root, "角色档案");
    assert.ok(!FORBIDDEN_INSTR.test(n.text), n.text);
    assert.ok(!L.detectExampleMarks(n.text), "带样例标记的说明不导出");
  }
  for (const e of cfg.extra_rules) assert.ok(!FORBIDDEN_INSTR.test(e.content), e.content);
});

test("注册表的三种给法(命名空间、有效注册表、不传即 registry.js 缺省定义)分区一致", () => {
  const zones = (r) => [r.importable.length, r.builtin.length, r.conflicts.length, r.extras.length].join(",");
  const a = L.extractFromPromptConfig(defaultStatusPrompts, { registry: R });
  const b = L.extractFromPromptConfig(defaultStatusPrompts, { registry: R.buildEffectiveRegistry({}) });
  const c = L.extractFromPromptConfig(defaultStatusPrompts);
  assert.equal(zones(a), zones(b));
  assert.equal(zones(a), zones(c));
});

// ---- 占位夹具 ----

const PH_SCHEMA = [
  "```yaml",
  "世界:",
  '  百科: "占位说明百科"',
  '  占位旧字段: "占位说明旧字段"',
  "男性角色:",
  "  [角色姓名]:",
  '    认知: "占位说明认知"',
  '    人情债: "占位说明人情债"',
  '    穿着: "占位说明穿着。每轮必填。"',
  "女性角色:",
  "  [角色姓名]:",
  '    服饰tag: "占位说明服饰"',
  "占位区:",
  '  甲: "占位说明甲"',
  "```",
].join("\n");

const phConfig = (rule10Body, extra = []) => [
  { role: "system", title: "破限占位", content: "[SYSTEM: 占位]\n- 占位行一\n- 占位行二 JSON 占位" },
  { role: "system", title: "前提", content: "<task>\n占位句一。占位句二 output JSON 占位。\n</task>" },
  { role: "system", title: "背景占位", content: "<background_info>\n占位背景说明" },
  { type: "char_info", role: "system", enabled: false },
  { type: "user_info", role: "system", enabled: true },
  { role: "system", title: "结构占位", content: "</background_info>\n<outdated_data>" },
  { role: "system", title: "状态占位", content: "{{status}}" },
  { role: "user", title: "剧情占位", content: "{{chat_context}}" },
  { role: "system", title: "状态更新提示词", content: `<response_format>\n${rule10Body}\n</response_format>` },
  ...extra,
];

test("占位夹具:开关、背景、自加条目与未知区、未知字段、兼容字段的分区", () => {
  const body = ["# Step 3 占位", "1. 「世界.百科」占位规则一句。", "2. 占位的通用规则一句。", PH_SCHEMA].join("\n");
  const r = L.extractFromPromptConfig(phConfig(body, [{ role: "system", title: "自加占位", content: "占位自加规则" }]), {
    registry: R,
    builtinNotes: BUILTIN_NOTES,
  });
  assert.equal(r.charInfo, false);
  assert.equal(r.userInfo, true);
  assert.deepEqual(r.background, { text: "占位背景说明", checked: true, example: false });
  const extraTitles = r.extras.map((c) => c.title);
  assert.ok(extraTitles.includes("自加占位"), "11 条之外的自加条目");
  assert.ok(r.extras.every((c) => c.checked === false), "自加条目默认不勾选");
  assert.ok(r.extras.some((c) => c.source === "step3" && c.text.includes("占位的通用规则")), "未指向字段的第 10 条规则");
  const find = (root, field) => allCandidates(r).find((c) => c.root === root && c.field === field);
  assert.equal(find("世界", "占位旧字段").zone, "conflict");
  assert.equal(find("女性角色", "服饰tag").zone, "conflict");
  assert.equal(find("占位区", "甲").zone, "conflict");
  // 男性角色的 人情债 是"接受写入、规则不宣传"的字段:不算内置,可导入
  const debt = find("男性角色", "人情债");
  assert.equal(debt.zone, "importable");
  assert.equal(debt.checked, true);
  // 认知 已从字段表去掉,按未知字段进冲突区
  assert.equal(find("男性角色", "认知").zone, "conflict");
  // 按句剔除冲突内容后剩下的仍按字段分区,剔除的句子附原因
  const wear = find("男性角色", "穿着");
  assert.equal(wear.zone, "builtin");
  assert.equal(wear.text, "占位说明穿着。");
  assert.equal(wear.removed.length, 1);
  assert.match(wear.removed[0].reason, /每轮/);
  // Step 3 中用「」标出字段的规则指向该字段
  const rule = allCandidates(r).find((c) => c.source === "step3" && c.field === "百科");
  assert.ok(rule, "「区.字段」标记的规则指向字段");
});

test("classifyConflict:系统字段、角色档案、未知区与未知字段冲突,普通字段不冲突", () => {
  const yes = (c) => assert.equal(L.classifyConflict(c, R).conflict, true, JSON.stringify(c));
  const no = (c) => assert.equal(L.classifyConflict(c, R).conflict, false, JSON.stringify(c));
  yes({ root: "女性角色", field: "服饰tag" });
  yes({ root: "女性角色", field: "在场追踪", sub: "上次在场时间" });
  yes({ root: "男性角色", field: "债务", sub: "发生时间" });
  yes({ root: "角色档案", field: "基调" });
  yes({ root: "占位区", field: "甲" });
  yes({ root: "世界", field: "占位旧字段" });
  // 别称 是系统字段(模型不写);认知、妆容 已从字段表去掉
  yes({ root: "女性角色", field: "别称" });
  yes({ root: "男性角色", field: "别称" });
  yes({ root: "男性角色", field: "认知" });
  yes({ root: "女性角色", field: "妆容" });
  no({ root: "世界", field: "时间" });
  no({ root: "世界", field: "百科" });
  no({ root: "男性角色", field: "人情债" });
  no({ roots: ["女性角色", "男性角色"], field: "在场追踪", sub: "状态" });
  no({ root: "世界" });
  const r = L.classifyConflict({ root: "女性角色", field: "服饰tag" }, R);
  assert.ok(r.reason.length > 0);
});

// ---- 样例标记 ----

test("detectExampleMarks:设计列出的标记全部识别,普通句子不误报", () => {
  for (const w of [LEAD_A, LEAD_B, LEAD_C, LEAD_C_FULL, LEAD_D, WORD_E, WORD_F, "正确", "错误", "对照", "正反" + cp(0x4f8b), "常用词"]) {
    assert.equal(L.detectExampleMarks(`占位${w}占位`), true, w);
  }
  for (const m of MARKS) assert.equal(L.detectExampleMarks(`占位 ${m}`), true, m.codePointAt(0).toString(16));
  assert.equal(L.detectExampleMarks("占位(" + cp(0x5982) + "占位)"), true, "左括号紧接引导字");
  assert.equal(L.detectExampleMarks("占位(" + cp(0x4f8b) + "占位)"), true);
  assert.equal(L.detectExampleMarks("占位(甲 / 乙)"), true, "括号内斜杠枚举");
  assert.equal(L.detectExampleMarks("占位（甲／乙）"), true, "全角括号与全角斜杠");
  assert.equal(L.detectExampleMarks("占位(甲、乙、丙)"), true, "括号内顿号枚举");
  for (const w of [EN_A, EN_B, EN_C]) assert.equal(L.detectExampleMarks(`占位 ${w} 占位`), true, w);
  assert.equal(L.detectExampleMarks("占位句一。占位句二(不含占位)。"), false);
  assert.equal(L.detectExampleMarks("占位甲、占位乙与占位丙"), false);
  assert.equal(L.detectExampleMarks(""), false);
  assert.equal(L.detectExampleMarks(null), false);
});

// ---- 破限与前提 ----

test("proposeJailbreakFix:与契约冲突的行给替换建议并默认勾选,其余原样", () => {
  const fix = L.proposeJailbreakFix("[SYSTEM: 占位]\n- 占位行一\n- 占位行二 schema JSON 占位", { replacementLine: "- 占位替换行" });
  assert.equal(fix.lines.length, 3);
  assert.equal(fix.lines[2].replace, "- 占位替换行");
  assert.equal(fix.lines[2].checked, true);
  assert.equal(fix.lines[0].replace, null);
  assert.equal(L.applyJailbreakFix(fix), "[SYSTEM: 占位]\n- 占位行一\n- 占位替换行");
  fix.lines[2].checked = false;
  assert.equal(L.applyJailbreakFix(fix), "[SYSTEM: 占位]\n- 占位行一\n- 占位行二 schema JSON 占位", "取消替换即保留原句");
  // 带样例标记的行默认不保留
  const ex = L.proposeJailbreakFix(`- 占位行${LEAD_A}占位\n- 占位行二`);
  assert.equal(ex.lines[0].example, true);
  assert.equal(ex.lines[0].keep, false);
  assert.equal(L.applyJailbreakFix(ex), "- 占位行二");
});

test("proposeJailbreakFix:默认破限的末句换成 v7 缺省破限的末句", () => {
  const r = extractDefault();
  const replaced = r.jailbreak.lines.filter((l) => l.replace);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].checked, true);
  const out = L.applyJailbreakFix(r.jailbreak);
  assert.equal(out.split("\n").at(-1), T.DEFAULT_JAILBREAK_V7.split("\n").at(-1));
  assert.equal(L.JAILBREAK_TASK_LINE_V7, T.DEFAULT_JAILBREAK_V7.split("\n").at(-1), "兜底替换句与 rule_texts 逐字相同");
});

test("proposePremiseFix:第一个冲突句给替换建议并默认勾选,其后的冲突句默认删除", () => {
  const fix = L.proposePremiseFix("<task>\n占位句一。占位句二 JSON 占位。占位句三 <outdated_data>。\n</task>");
  const conflicts = fix.sentences.filter((s) => s.conflict);
  assert.equal(conflicts.length, 2);
  assert.equal(conflicts[0].replace, L.PREMISE_FIX_SENTENCE_V7);
  assert.equal(conflicts[0].checked, true);
  assert.equal(conflicts[1].replace, null, "替换句只给一次");
  assert.equal(conflicts[1].keep, false, "其后的冲突句默认删除");
  assert.ok(conflicts[1].reason.length > 0);
  const out = L.applyPremiseFix(fix);
  assert.ok(!/json|outdated_data/i.test(out));
  assert.equal(out.split(L.PREMISE_FIX_SENTENCE_V7).length - 1, 1, "替换句只出现一次");
  assert.ok(out.startsWith("<task>\n占位句一。"));
  assert.ok(out.endsWith("\n</task>"), "删掉的句子后面的换行保留,段落结构不变");
  // 原文逐字可还原:取消全部替换并保留全部原句
  for (const s of fix.sentences) {
    s.checked = false;
    s.keep = true;
  }
  assert.equal(L.applyPremiseFix(fix), fix.original);
  // 默认前提:只有输出 JSON 的那句被替换
  const d = extractDefault().premise;
  assert.equal(d.sentences.filter((s) => s.replace).length, 1);
  assert.equal(d.sentences.filter((s) => s.conflict).length, 1);
});

test("多处冲突:破限与前提的替换句各只出现一次,手动保留的冲突原句照常导出", () => {
  const jb = L.proposeJailbreakFix("[SYSTEM: 占位]\n- 占位行一 JSON\n- 占位行二 schema\n- 占位行三 yaml\n- 占位行四", {
    replacementLine: "- 占位替换行",
  });
  assert.deepEqual(
    jb.lines.map((l) => [l.conflict, l.replace, l.checked, l.keep]),
    [
      [false, null, false, true],
      [true, "- 占位替换行", true, true],
      [true, null, false, false],
      [true, null, false, false],
      [false, null, false, true],
    ],
  );
  assert.equal(L.applyJailbreakFix(jb), "[SYSTEM: 占位]\n- 占位替换行\n- 占位行四");
  jb.lines[3].keep = true;
  assert.equal(L.applyJailbreakFix(jb), "[SYSTEM: 占位]\n- 占位替换行\n- 占位行三 yaml\n- 占位行四");
  // 手工拼出多条同句替换时也只留第一条
  jb.lines[2].replace = "- 占位替换行";
  jb.lines[2].checked = true;
  assert.equal(L.applyJailbreakFix(jb).split("- 占位替换行").length - 1, 1);

  const pm = L.proposePremiseFix("占位句一 JSON。占位句二 yaml。占位句三 <outdated_data>。占位句四。");
  assert.equal(pm.sentences.filter((s) => s.replace).length, 1);
  const out = L.applyPremiseFix(pm);
  assert.equal(out.split(L.PREMISE_FIX_SENTENCE_V7).length - 1, 1);
  assert.ok(!/json|yaml|outdated_data/i.test(out));
  assert.ok(out.endsWith("占位句四。"));
  // 经 buildModuleConfig 导出同样只有一次
  const cfg = L.buildModuleConfig({ jailbreak: L.proposeJailbreakFix("- 甲 JSON\n- 乙 schema\n- 丙 yaml"), premise: pm });
  assert.equal(cfg.jailbreak.split(L.JAILBREAK_TASK_LINE_V7).length - 1, 1);
  assert.equal(cfg.premise.split(L.PREMISE_FIX_SENTENCE_V7).length - 1, 1);
});

test("带样例标记的破限行与前提句:手动保留也不导出,改写去掉标记后才导出", () => {
  const jb = L.proposeJailbreakFix(`- 占位行一${LEAD_A}占位\n- 占位行二`);
  jb.lines[0].keep = true; // 界面绕过禁勾也不导出
  assert.equal(L.applyJailbreakFix(jb), "- 占位行二");
  jb.lines[0].text = "- 占位行一改写";
  assert.equal(L.applyJailbreakFix(jb), "- 占位行一改写\n- 占位行二");

  const pm = L.proposePremiseFix(`占位句一${EN_B}占位。占位句二。`);
  pm.sentences[0].keep = true;
  assert.equal(L.applyPremiseFix(pm), "占位句二。");
  pm.sentences[0].text = "占位句一改写。";
  assert.equal(L.applyPremiseFix(pm), "占位句一改写。占位句二。");
  // 第一个冲突行本身带标记:取消替换时原句也不保留
  const both = L.proposeJailbreakFix(`- 占位 JSON ${WORD_E}`, { replacementLine: "- 占位替换行" });
  assert.equal(both.lines[0].replace, "- 占位替换行");
  both.lines[0].checked = false;
  assert.equal(L.applyJailbreakFix(both), "");
});

test("splitSentences:拼接恒等于原文,括号内不断句", () => {
  const s = "占位一。占位(二。三)四!\n  占位五; 占位六. 占位七 1.5 占位";
  const parts = L.splitSentences(s);
  assert.equal(parts.map((p) => p.text + p.sep).join(""), s);
  assert.ok(parts.some((p) => p.text === "占位(二。三)四!"));
});

// ---- 生成配置 ----

test("buildModuleConfig:形状、based_on 与各区的导出规则", () => {
  const cfg = L.buildModuleConfig(
    {
      jailbreak: L.proposeJailbreakFix("- 占位破限"),
      premise: L.proposePremiseFix("占位前提。"),
      background: { text: "占位背景", checked: true },
      charInfo: false,
      userInfo: true,
      stampFields: ["穿着"],
      importable: [
        { zone: "importable", roots: ["世界"], field: "百科", sub: null, text: "占位说明一", checked: true },
        { zone: "importable", roots: ["女性角色", "男性角色"], field: "穿着", sub: null, text: "占位说明二", checked: true },
        { zone: "importable", roots: ["世界"], field: "天气", sub: null, text: `占位${LEAD_A}说明`, checked: true },
        { zone: "importable", roots: ["世界"], field: "媒体焦点", sub: null, text: "占位说明未勾", checked: false },
        { zone: "importable", roots: ["世界"], field: null, sub: null, text: "占位区级说明", checked: true },
      ],
      builtin: [{ zone: "builtin", roots: ["_user"], field: "信息", sub: null, text: "占位补充", checked: true }],
      conflicts: [{ zone: "conflict", roots: ["女性角色"], field: "服饰tag", sub: null, text: "占位冲突", checked: true }],
      extras: [
        { title: "占位标题", text: "占位自加", checked: true },
        { title: "占位未勾", text: "占位不导", checked: false },
      ],
    },
    { registryVersion: "9.9.9" },
  );
  assert.deepEqual(Object.keys(cfg), [
    "v",
    "based_on",
    "jailbreak",
    "premise",
    "background_note",
    "char_info",
    "user_info",
    "chara_sheet_mode",
    "stamp_fields",
    "field_notes",
    "extra_rules",
  ]);
  assert.equal(cfg.v, 1);
  assert.equal(cfg.based_on, "registry@9.9.9");
  assert.equal(cfg.jailbreak, "- 占位破限");
  assert.equal(cfg.premise, "占位前提。");
  assert.equal(cfg.background_note, "占位背景");
  assert.equal(cfg.char_info, false);
  assert.equal(cfg.user_info, true);
  assert.equal(cfg.chara_sheet_mode, null, "不指定时跟随全局");
  assert.deepEqual(cfg.stamp_fields, ["穿着"]);
  assert.deepEqual(cfg.field_notes, [
    { root: "世界", field: "百科", sub: null, text: "占位说明一" },
    { root: "女性角色", field: "穿着", sub: null, text: "占位说明二" },
    { root: "男性角色", field: "穿着", sub: null, text: "占位说明二" },
    { root: "_user", field: "信息", sub: null, text: "占位补充" },
  ]);
  assert.deepEqual(cfg.extra_rules, [
    { title: "【世界】", content: "【世界】占位区级说明" },
    { title: "占位标题", content: "占位自加" },
  ]);
  // 生成的配置能被有效注册表读进去
  const reg = R.buildEffectiveRegistry({ cardConfig: cfg });
  assert.equal(reg.fieldNotes.length, 4);
  assert.equal(reg.extraRules.length, 2);
  assert.equal(reg.charInfo, false);
});

test("buildModuleConfig:空选择也整体写出全部子键", () => {
  const cfg = L.buildModuleConfig({});
  assert.equal(cfg.jailbreak, null);
  assert.equal(cfg.premise, null);
  assert.equal(cfg.background_note, null);
  assert.deepEqual(cfg.stamp_fields, []);
  assert.deepEqual(cfg.field_notes, []);
  assert.deepEqual(cfg.extra_rules, []);
  assert.equal(cfg.char_info, true);
  assert.equal(cfg.user_info, true);
});

test("时效清单:与代码默认不同才另存,豁免清单缺字段只作说明", () => {
  const body = [
    "# Step 3 占位",
    "1. **时效占位**:",
    "   - **打戳的字段**:穿着 / 妆容 / 人情债 / 物品表。",
    "   - **豁免不打戳的字段**:基本设定 / 衣柜。",
  ].join("\n");
  const r = L.extractFromPromptConfig(phConfig(body), { registry: R });
  // 字段表里没有的(已去掉的 妆容)不进清单
  assert.deepEqual(r.stampFields, ["穿着", "人情债", "物品表"]);
  assert.ok(r.stampNote && r.stampNote.includes("服饰tag"));
  const d = extractDefault();
  assert.deepEqual(d.stampFields, [], "默认清单与代码默认相同");
  assert.equal(d.stampNote, null);
});

// ---- 差异与比较 ----

test("lineDiff:按行 LCS,新增与删除分开,能还原两边原文", () => {
  const a = "甲\n乙\n丙\n丁";
  const b = "甲\n丙\n戊\n丁";
  const d = L.lineDiff(a, b);
  assert.deepEqual(d, [
    { op: " ", text: "甲" },
    { op: "-", text: "乙" },
    { op: " ", text: "丙" },
    { op: "+", text: "戊" },
    { op: " ", text: "丁" },
  ]);
  const left = d.filter((x) => x.op !== "+").map((x) => x.text).join("\n");
  const right = d.filter((x) => x.op !== "-").map((x) => x.text).join("\n");
  assert.equal(left, a);
  assert.equal(right, b);
  assert.deepEqual(L.lineDiff("甲", "甲"), [{ op: " ", text: "甲" }]);
  assert.deepEqual(L.lineDiff("", "乙"), [
    { op: "-", text: "" },
    { op: "+", text: "乙" },
  ]);
  // 超出规模上限时退化为整段删后增,结果仍可还原
  const big = L.lineDiff("甲\n乙\n丙", "丁\n戊", { maxCells: 1 });
  assert.equal(big.filter((x) => x.op !== "+").map((x) => x.text).join("\n"), "甲\n乙\n丙");
  assert.equal(big.filter((x) => x.op !== "-").map((x) => x.text).join("\n"), "丁\n戊");
});

test("stableEqual 与 subsetEqual:键序无关;服务器多出的旧子键不算不一致;数组整体比较", () => {
  assert.equal(L.stableEqual({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }), true);
  assert.equal(L.stableEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(L.subsetEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2, old: 9 }, old: 8 }), true);
  assert.equal(L.subsetEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } }), false);
  assert.equal(L.subsetEqual({ a: 1 }, { b: 1 }), false, "缺键");
  assert.equal(L.subsetEqual({ list: [1, 2] }, { list: [1, 2, 3] }), false, "数组整体比较");
  assert.equal(L.subsetEqual("v7", "v7"), true);
  assert.equal(L.subsetEqual("v7", "v6"), false);
  assert.equal(L.subsetEqual({ a: 1 }, null), false);
});

// ---- 备份与恢复 ----

test("buildBackupObject:只收存在的键并深拷贝,管线键缺失时显式记 v6", () => {
  const ext = {
    grudge_prompt_config: [{ content: "占位" }],
    grudge_gc_prompts: [],
    grudge_zod_config: null,
    other_key: "占位",
  };
  const b = L.buildBackupObject(ext, { takenAt: "T", extVersion: "1.5.0" });
  assert.equal(b.taken_at, "T");
  assert.equal(b.ext_version, "1.5.0");
  assert.deepEqual(Object.keys(b.keys).sort(), ["grudge_gc_prompts", "grudge_prompt_config", "grudge_status_pipeline"].sort());
  assert.equal(b.keys.grudge_status_pipeline, "v6");
  ext.grudge_prompt_config[0].content = "改过";
  assert.equal(b.keys.grudge_prompt_config[0].content, "占位", "深拷贝");
  assert.equal(L.buildBackupObject({ grudge_status_pipeline: "v7" }).keys.grudge_status_pipeline, "v7");
});

test("planRestore:规则类键在前、管线键最后且一定写回;旧备份缺管线键按 v6 并注明", () => {
  const entry = {
    keys: {
      grudge_module_config: { v: 1 },
      grudge_prompt_config: [{ content: "占位" }],
      grudge_gc_prompts: [],
    },
  };
  const cur = { grudge_prompt_config: [{ content: "占位" }], grudge_status_pipeline: "v7" };
  const plan = L.planRestore(entry, cur);
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.items.map((x) => x.key),
    ["grudge_prompt_config", "grudge_gc_prompts", "grudge_module_config", "grudge_status_pipeline"],
  );
  assert.equal(plan.items[0].same, true);
  assert.equal(plan.items[1].same, false);
  const pipe = plan.items.at(-1);
  assert.equal(pipe.value, "v6");
  assert.equal(pipe.same, false);
  assert.ok(pipe.note && pipe.note.includes("v6"));
  const withPipe = L.planRestore({ keys: { grudge_status_pipeline: "v6" } }, { grudge_status_pipeline: "v6" });
  assert.equal(withPipe.items.at(-1).note, null);
  assert.equal(withPipe.items.at(-1).same, true);
  assert.equal(L.planRestore(null, cur).ok, false);
});

test("listBackups 与 formatBackupTs", () => {
  const list = L.listBackups({
    "20260101-000000": { taken_at: "T1", ext_version: "1.5.0", keys: { a: 1 } },
    "20260301-000000": { taken_at: "T2", keys: { a: 1, b: 2 } },
    bad: "占位",
  });
  assert.deepEqual(
    list.map((x) => [x.ts, x.keyCount]),
    [
      ["20260301-000000", 2],
      ["20260101-000000", 1],
    ],
  );
  assert.match(L.formatBackupTs(new Date(2026, 8, 29, 7, 5, 3)), /^20260929-070503$/);
});

test("findStaleFieldNotes:指向已不存在的路径才列出", () => {
  const stale = L.findStaleFieldNotes(
    {
      field_notes: [
        { root: "世界", field: "百科", sub: null, text: "占位" },
        { root: "世界", field: "占位旧字段", sub: null, text: "占位" },
        { root: "女性角色", field: "债务", sub: "占位子字段", text: "占位" },
        { root: "女性角色", field: "债务", sub: "内容", text: "占位" },
      ],
    },
    R,
  );
  assert.deepEqual(stale, [
    { root: "世界", field: "占位旧字段", sub: null },
    { root: "女性角色", field: "债务", sub: "占位子字段" },
  ]);
  assert.deepEqual(L.findStaleFieldNotes(null, R), []);
});

test("源文件不含禁用引导词与对错符号的字面", async () => {
  const fs = await import("node:fs");
  const url = await import("node:url");
  const files = [
    "../scripts/status_upgrade_logic.js",
    "../scripts/status_upgrade.js",
    "../scripts/status_v7_ui.js",
    "../scripts/status_v7_settings.js",
    "./status_upgrade_logic.test.mjs",
    "./status_v7_settings.test.mjs",
  ];
  const banned = [LEAD_A, LEAD_B, LEAD_C, LEAD_C_FULL, LEAD_D, WORD_E, WORD_F, ...MARKS];
  for (const f of files) {
    const text = fs.readFileSync(url.fileURLToPath(new URL(f, import.meta.url)), "utf8");
    for (const b of banned) assert.ok(!text.includes(b), `${f} 含 U+${b.codePointAt(0).toString(16)}`);
    const lower = text.toLowerCase();
    for (const b of [EN_A, EN_B, EN_C]) assert.ok(!lower.includes(b), `${f} 含英文引导写法字面`);
  }
});
