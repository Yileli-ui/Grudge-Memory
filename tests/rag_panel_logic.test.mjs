// 记忆检索页(向量部分,R1)纯函数的用例:scripts/rag_panel_logic.js 不碰页面、不读酒馆全局,直接 import。
// 运行:在扩展目录下 node --test tests/rag_panel_logic.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  NUM_SPEC,
  readNum,
  ragGlobalView,
  strategyView,
  pickCardStrategy,
  applyStrategyForm,
  templateHints,
  libraryRows,
  exportRows,
  exportFileName,
  importLibName,
  safeLibName,
  cleanHoliday,
  legacyHolidayCount,
  holidayDateOk,
  cleanPeriodEvent,
  periodDateOk,
  periodEventsFromLegacy,
  cleanRules,
  rulesLabels,
  sanitizeStrategyImport,
  mergeImportedStrategy,
  describeStrategyImport,
  buildVectorQueryPreview,
  stepText,
  splitLabels,
} from "../scripts/rag_panel_logic.js";

test("readNum:0 是合法值时原样存 0;空着或不是数字用缺省值;超出范围夹回去并标出(毛病 54)", () => {
  assert.deepEqual(readNum("0", NUM_SPEC.echo_max_count), { value: 0, changed: false });
  assert.deepEqual(readNum("0", NUM_SPEC.recent_count), { value: 0, changed: false });
  assert.deepEqual(readNum("0", NUM_SPEC.order), { value: 0, changed: false });
  assert.deepEqual(readNum("0", NUM_SPEC.strategy_count), { value: 0, changed: false });
  assert.deepEqual(readNum("0", NUM_SPEC.max_inject_chars), { value: 0, changed: false });
  assert.deepEqual(readNum("", NUM_SPEC.base_count), { value: 2, changed: true });
  assert.deepEqual(readNum("abc", NUM_SPEC.rerank_count), { value: 30, changed: true });
  // 检索时 0 会被换成缺省值的几项:最小值挡住,框里显示实际存的值
  assert.deepEqual(readNum("0", NUM_SPEC.base_count), { value: 1, changed: true });
  assert.deepEqual(readNum("0", NUM_SPEC.min_score), { value: 0.01, changed: true });
  assert.deepEqual(readNum("0", NUM_SPEC.base_life), { value: 1, changed: true });
  assert.deepEqual(readNum("9999", NUM_SPEC.cooldown_minutes), { value: 1440, changed: true });
  assert.deepEqual(readNum("2.6", NUM_SPEC.floor_count), { value: 3, changed: true });
  assert.deepEqual(readNum(" 0.35 ", NUM_SPEC.min_score), { value: 0.35, changed: false });
});

test("ragGlobalView:显示值按检索时实际取值算;候选倍率先取 strategy_settings 里的(毛病 34)", () => {
  const v = ragGlobalView({
    base_count: 0,
    candidate_multiplier: 2,
    strategy_settings: { candidate_multiplier: 5 },
    echo_max_count: 0,
    base_life: 0,
    imp_life: 0,
    injection_settings: { max_inject_chars: 0, recent_count: 0, order: 0, depth: 0 },
  });
  assert.equal(v.base_count, 2, "rag_logic: base_count || 2");
  assert.equal(v.min_score, 0.2);
  assert.equal(v.candidate_multiplier, 5, "getEffectiveSettings 先取 strategy_settings.candidate_multiplier");
  assert.equal(v.echo_max_count, 0, "后端 max_count ?? 10,0 有效");
  assert.equal(v.base_life, 1, "后端 base_life || 1");
  assert.equal(v.imp_life, 2, "后端 imp_life || 2");
  assert.equal(v.injection.max_inject_chars, 0, "interceptor:0 = 不限");
  assert.equal(v.injection.max_inject_items, 0);
  assert.equal(v.injection.recent_count, 0);
  assert.equal(v.injection.order, 0);
  assert.equal(v.injection.depth, 0);
  // 一项都没存过:和各处的缺省值一致
  const d = ragGlobalView(undefined);
  assert.equal(d.rag_enabled, true);
  assert.equal(d.auto_vectorize, true);
  assert.equal(d.injection.template, "{{chatHistory}}");
  assert.equal(d.injection.max_inject_chars, 12000);
  assert.equal(d.injection.depth, 9999);
  assert.equal(d.injection.order, 100);
  assert.equal(d.injection.recent_count, 2);
  assert.equal(d.skip_layer_zero, false, "interceptor:没存时不跳过开场白");
  assert.deepEqual(d.vector_prompt, []);
  assert.equal(d.cooldown_minutes, 30);
  assert.equal(ragGlobalView({ candidate_multiplier: 4 }).candidate_multiplier, 4);
  assert.equal(ragGlobalView({ injection_settings: { selective_keys: ["回忆", "以前"] } }).injection.selective_keys, "回忆, 以前");
});

test("strategyView:各路缺的按检索缺省补齐,条数 0 保留;pickCardStrategy 只留卡上认的几项、去掉候选倍率", () => {
  const v = strategyView({
    base_count: 9,
    strategy_settings: { candidate_multiplier: 5, important: { count: 0 }, diversity: { count: 0 } },
  });
  assert.equal(v.distributed_retrieval, true);
  assert.deepEqual(v.strategy_settings.important, { labels: ["Important"], count: 0 });
  assert.equal(v.strategy_settings.diversity.count, 0);
  assert.equal(v.strategy_settings.status.count, 1);
  assert.deepEqual(v.holidays, []);
  assert.deepEqual(v.period_config, { enabled: true, events: [] });
  const card = pickCardStrategy({ ...v, base_count: 9, min_score: 0.3, strategy_settings: { ...v.strategy_settings, candidate_multiplier: 5 } });
  assert.deepEqual(Object.keys(card).sort(), ["distributed_retrieval", "holidays", "period_config", "strategy_settings", "virtual_time_mode"]);
  assert.equal(card.strategy_settings.candidate_multiplier, undefined);
});

test("applyStrategyForm:只改表单里的几项,状态规则、周期事件、节日原样保留;「重要」标签空着按 Important", () => {
  const base = strategyView({
    strategy_settings: { status: { labels: ["Sick"], count: 2, rules: [{ tag: "Sick", path: "P.HP", op: "lt", value: "30" }] } },
    holidays: [{ date: "12-25", name: "Christmas", range_before: 1, range_after: 0 }],
    period_config: { enabled: false, events: [{ label: "Ovulation", start_date: "1-1", cycle_length: 28, duration: 5, range_before: 0, range_after: 0 }] },
  });
  const next = applyStrategyForm(base, {
    distributed: false,
    virtualTime: true,
    importantLabels: "  ,  ",
    counts: { important: 3, status: 0, period: 1, special: 2, diversity: 4 },
  });
  assert.equal(next.distributed_retrieval, false);
  assert.equal(next.virtual_time_mode, true);
  assert.deepEqual(next.strategy_settings.important, { labels: ["Important"], count: 3 });
  assert.equal(next.strategy_settings.status.count, 0);
  assert.deepEqual(next.strategy_settings.status.rules, base.strategy_settings.status.rules);
  assert.deepEqual(next.holidays, base.holidays);
  assert.deepEqual(next.period_config, base.period_config);
  assert.deepEqual(applyStrategyForm(base, { importantLabels: "A,B,A,,C", counts: {} }).strategy_settings.important.labels, ["A", "B", "C"]);
  assert.deepEqual(splitLabels("甲、乙,丙\n丁"), ["甲", "乙", "丙", "丁"]);
});

test("templateHints:模板没写 {{recent_history}} 而要带最新几条总结时提示会接在末尾(毛病 36)", () => {
  assert.deepEqual(templateHints("<m>{{chatHistory}}</m>{{recent_history}}", 2), []);
  const h = templateHints("<m>{{chatHistory}}</m>", 2);
  assert.equal(h.length, 1);
  assert.match(h[0], /recent_history/);
  assert.deepEqual(templateHints("<m>{{rag}}</m>", 0), [], "不带最新总结时不用提示");
  const noRag = templateHints("只有固定文字", 0);
  assert.equal(noRag.length, 1);
  assert.match(noRag[0], /chatHistory/);
  const empty = templateHints("   ", 3);
  assert.equal(empty.length, 2, "空模板按 {{chatHistory}} 处理,只提示空着和最新总结");
});

test("libraryRows:已关联的库打开时就打勾,服务器上没有的标成文件已丢失,知识库的库不列(毛病 8)", () => {
  const rows = libraryRows(["A_chat", "B chat", "kb_衣柜", "C"], ["A_chat", "B_chat", "GONE"], "A_chat");
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by["A_chat"].checked, true);
  assert.equal(by["A_chat"].self, true);
  assert.equal(by["B chat"].checked, true, "下划线和空格按同一个库认(旧版的归一化)");
  assert.equal(by["C"].checked, false);
  assert.equal(by["kb_衣柜"], undefined);
  assert.equal(by["GONE"].orphan, true);
  assert.equal(by["GONE"].checked, true);
  const ex = exportRows(["A_chat", "kb_衣柜"], "A_chat");
  assert.deepEqual(ex.map((r) => [r.id, r.checked, r.kb]), [
    ["A_chat", true, false],
    ["kb_衣柜", false, true],
  ]);
});

test("导出文件名就是库名,原样导回去还是同一个库名;旧版的 _backup 后缀去掉(毛病 96)", () => {
  assert.equal(exportFileName("角色_2026-11-27"), "角色_2026-11-27.zip");
  assert.equal(importLibName(exportFileName("角色_2026-11-27")), "角色_2026-11-27");
  assert.equal(importLibName("角色_2026-11-27_backup.zip"), "角色_2026-11-27");
  assert.equal(importLibName("..evil.zip"), "evil", "开头的点去掉(只剩点的库名会指向向量根目录)");
  assert.equal(safeLibName("a b/c"), "a_b_c");
  assert.equal(safeLibName("...."), "");
});

test("节日:检索按 range_before / range_after 算,旧写法 trigger_days 不认,按 0 天显示(毛病 61)", () => {
  const legacy = { date: "12-25", name: "Christmas", trigger_days: 7 };
  assert.deepEqual(cleanHoliday(legacy), { date: "12-25", name: "Christmas", range_before: 0, range_after: 0 });
  assert.equal(legacyHolidayCount([legacy, { date: "1-1", name: "元旦", range_before: 1 }]), 1);
  assert.equal(holidayDateOk("06-15"), true);
  assert.equal(holidayDateOk("6/5"), true);
  assert.equal(holidayDateOk("2025-06-15"), false);
  assert.equal(holidayDateOk("13-01"), false);
  assert.deepEqual(cleanHoliday({ date: " 06-15 ", name: " 生日 ", range_before: "0", range_after: "2" }), { date: "06-15", name: "生日", range_before: 0, range_after: 2 });
});

test("周期事件:周期、持续天数空着或填 0 存成检索实际用的 28 / 5;旧写法转成一个事件", () => {
  assert.deepEqual(cleanPeriodEvent({ label: " P ", start_date: "1-1", cycle_length: 0, duration: "", range_before: "0", range_after: 3 }), {
    label: "P",
    start_date: "1-1",
    cycle_length: 28,
    duration: 5,
    range_before: 0,
    range_after: 3,
  });
  assert.equal(periodDateOk("2025-01-30"), true);
  assert.equal(periodDateOk("01-30"), true);
  assert.equal(periodDateOk("1月30日"), false);
  assert.deepEqual(periodEventsFromLegacy({ enabled: true, start_date: "2025-1-1", cycle_length: 30 })?.[0]?.cycle_length, 30);
  assert.equal(periodEventsFromLegacy({ enabled: true, events: [] }), null);
});

test("状态映射规则:标签和路径都填了才存,比较方式认不出按等于;标签从规则里取", () => {
  const { rules, dropped } = cleanRules([
    { tag: "Injury", path: "Player.HP", op: "lt", value: " 50 " },
    { tag: "", path: "", op: "eq", value: "" },
    { tag: "X", path: "", op: "eq", value: "1" },
    { tag: "Has", path: "Player.Item", op: "exists", value: "zzz" },
    { tag: "Injury", path: "Player.Stat", op: "bogus", value: "a" },
  ]);
  assert.deepEqual(dropped, [3], "全空的行不算没填完");
  assert.deepEqual(rules, [
    { tag: "Injury", path: "Player.HP", op: "lt", value: "50" },
    { tag: "Has", path: "Player.Item", op: "exists", value: "" },
    { tag: "Injury", path: "Player.Stat", op: "eq", value: "a" },
  ]);
  assert.deepEqual(rulesLabels(rules), ["Injury", "Has"]);
});

test("导入检索策略:只收卡上认的几项,全局设置不导入;格式不对的报出来;并到现有策略上", () => {
  const r = sanitizeStrategyImport({
    base_count: 9,
    min_score: 0.5,
    candidate_multiplier: 7,
    distributed_retrieval: false,
    virtual_time_mode: "yes",
    strategy_settings: { important: { labels: ["Imp"], count: 4 }, status: { rules: [{ tag: "T", path: "a.b", op: "eq", value: "1" }] } },
    holidays: [{ date: "12-25", name: "Christmas", trigger_days: 7 }, { date: "bad", name: "x" }],
  });
  assert.equal(r.strategy.base_count, undefined);
  assert.equal(r.strategy.virtual_time_mode, undefined);
  assert.equal(r.strategy.distributed_retrieval, false);
  assert.ok(r.ignored.some((s) => s.includes("base_count")));
  assert.ok(r.ignored.some((s) => s.includes("candidate_multiplier")));
  assert.ok(r.errors.some((s) => s.includes("按剧情里的日期算")));
  assert.ok(r.errors.some((s) => s.includes("节日里有 1 条")));
  assert.deepEqual(r.strategy.holidays, [{ date: "12-25", name: "Christmas", range_before: 0, range_after: 0 }]);
  assert.deepEqual(r.strategy.strategy_settings.status.labels, ["T"]);
  const base = strategyView({ strategy_settings: { diversity: { count: 3 } }, period_config: { enabled: true, events: [] } });
  const merged = mergeImportedStrategy(base, r.strategy);
  assert.equal(merged.distributed_retrieval, false);
  assert.deepEqual(merged.strategy_settings.important, { labels: ["Imp"], count: 4 });
  assert.equal(merged.strategy_settings.diversity.count, 3, "文件里没有的项保留");
  assert.deepEqual(merged.period_config, base.period_config);
  assert.ok(describeStrategyImport(r.strategy).some((s) => s.includes("状态映射规则 1 条")));
  assert.ok(sanitizeStrategyImport([]).errors.length);
  assert.ok(sanitizeStrategyImport({ base_count: 3 }).errors.length, "只有全局设置时没有可导入的");
});

test("检索词预览:和拦截器拼检索词同一套规则(跳过开场白、跳过没身份的系统楼、楼数缺省 5、你的发言可不清洗、宏只替换固定文字)", () => {
  const msgs = [
    { message_id: 0, role: "assistant", message: "开场白" },
    { message_id: 1, role: "user", message: " 你好 [x] " },
    { message_id: 2, role: "assistant", message: "回答 [x]" },
    { message_id: 3, is_system: true, mes: "系统提示" },
    { message_id: 4, role: "assistant", message: "" },
  ];
  const fns = { regex: (t) => String(t).replace(/\[x\]/g, ""), macros: (t) => t.replace("{{char}}", "角色") };
  const s = {
    skip_layer_zero: true,
    regex_skip_user: true,
    regex_strings: [{ type: "exclude", regex: "\\[x\\]" }],
    vector_prompt: [{ type: "text", role: "user", title: "T", content: "  关于{{char}}  " }, { type: "context", count: 0 }],
  };
  const { blocks, query } = buildVectorQueryPreview(msgs, s, fns);
  assert.equal(blocks[0].text, "关于角色");
  assert.equal(blocks[1].count, 5, "楼数没填或填 0 按 5(parseInt || 5)");
  assert.deepEqual(
    blocks[1].lines.map((l) => [l.role, l.content, l.raw, l.floor]),
    [
      ["user", "你好 [x]", true, 1],
      ["assistant", "回答", false, 2],
    ],
  );
  assert.equal(query, "关于角色\n\nuser: 你好 [x]\nassistant: 回答");
  const noSkip = buildVectorQueryPreview(msgs, { ...s, skip_layer_zero: false, vector_prompt: [{ type: "context", count: 1 }] }, fns);
  assert.equal(noSkip.query, "assistant: 回答");
  assert.equal(buildVectorQueryPreview(msgs, { vector_prompt: [] }, fns).query, "");
});

test("stepText:后端每一步的英文名翻成中文", () => {
  assert.equal(stepText("Base"), "基础(最相关的)");
  assert.equal(stepText("Echo System"), "回响(之前留下的)");
  assert.equal(stepText("Holiday"), "节日");
  assert.equal(stepText("SPECIAL"), "节日");
  assert.equal(stepText("Period"), "生理周期");
  assert.equal(stepText("Diversity"), "丰富度");
  assert.equal(stepText("WhoKnows"), "WhoKnows");
});
