// 知识库页(2026-11-28 面板重做,K):纯逻辑与每轮检索的知识库载荷。夹具一律用占位文字。
// 运行:在扩展目录下 node --test tests/knowledge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt } from "./harness/fake_st.mjs";

// 页面容器不存在(initKnowledgeSettings 应直接返回);knowledge.js 依赖的检索模块要在假酒馆里加载
const env = await installFakeSt({
  loadLibs: false,
  captureConsole: true,
  chatId: "CHAT_K",
  pipeline: "v7",
  document: { getElementById: () => null, querySelectorAll: () => [] },
});
const L = await import("../scripts/knowledge_logic.js");
const K = await import("../scripts/knowledge.js");

test("设置补全:只补缺的键,0 和空字符串原样保留,对象不换,顺手删掉没人读的 scan_floors", () => {
  const saved = {
    kb_enabled: false,
    knowledge_base: { search_top_k: 0, min_score: 0, delimiter: "", scan_floors: 3 },
    knowledge_injection: { order: 0 },
  };
  const out = L.fillKbDefaults(saved);
  assert.equal(out, saved);
  assert.equal(out.kb_enabled, false);
  assert.equal(out.knowledge_base.search_top_k, 0);
  assert.equal(out.knowledge_base.min_score, 0);
  assert.equal(out.knowledge_base.delimiter, "");
  assert.equal(out.knowledge_base.bm25_top_k, 3);
  assert.equal(out.knowledge_base.rotate_turns, 3);
  assert.equal(out.knowledge_base.season_lock, "auto");
  assert.equal("scan_floors" in out.knowledge_base, false);
  assert.equal(out.knowledge_injection.order, 0);
  assert.equal(out.knowledge_injection.position, "before_character_definition");
  assert.equal(out.knowledge_injection.selective_keys, "");
  assert.equal("scan_floors" in L.DEFAULT_KB_SETTINGS.knowledge_base, false);
  assert.equal(K.DEFAULT_KB_SETTINGS, L.DEFAULT_KB_SETTINGS);

  const fresh = L.fillKbDefaults(undefined);
  assert.equal(fresh.kb_enabled, true);
  fresh.knowledge_base.search_top_k = 9;
  assert.equal(L.DEFAULT_KB_SETTINGS.knowledge_base.search_top_k, 3, "默认值不能被改");
});

test("数字框取值:0 能存 0;空或乱填用原值;超出范围夹到范围内(毛病 56)", () => {
  assert.equal(L.clampNumber("0", { min: 0, max: 20, integer: true, fallback: 3 }), 0);
  assert.equal(L.clampNumber("0", { min: 0, max: 9999, integer: true, fallback: 100 }), 0);
  assert.equal(L.clampNumber("", { min: 0, max: 20, integer: true, fallback: 7 }), 7);
  assert.equal(L.clampNumber("abc", { min: 0, max: 20, fallback: 5 }), 5);
  assert.equal(L.clampNumber("99", { min: 0, max: 20, integer: true, fallback: 3 }), 20);
  assert.equal(L.clampNumber("-2", { min: 0, max: 9999, integer: true, fallback: 100 }), 0);
  assert.equal(L.clampNumber("0.333333", { min: 0, max: 1, decimals: 4, fallback: 0.5 }), 0.3333);
  assert.equal(L.clampNumber("12.6", { min: 0, max: 20, integer: true }), 13);
  assert.equal(L.clampNumber(undefined, { min: 50, max: 20000, integer: true, fallback: undefined }), 50);
});

test("保存到本卡:列表里没显示的库原样保留;某种库的清单没读到时那一列沿用卡上原值(毛病 23)", () => {
  const existing = [
    { name: "kb_A", vector_enabled: true, bm25_enabled: true },
    { name: "kb_B", vector_enabled: true, bm25_enabled: false },
    { name: "kb_C", vector_enabled: false, bm25_enabled: true },
  ];
  // 关键词库的清单没读到,列表里只显示了 A(向量那一列已知、关键词那一列未知)
  const merged = L.mergeCardLibs(existing, [{ name: "kb_A", vector: false, bm25: null }], { vectorOk: true, bm25Ok: false });
  assert.deepEqual(merged.map((l) => l.name).sort(), ["kb_A", "kb_B", "kb_C"]);
  assert.deepEqual(
    merged.find((l) => l.name === "kb_A"),
    { name: "kb_A", vector_enabled: false, bm25_enabled: true },
  );

  // 两种清单都读到了:卡上记着、两种库都已不在的(kb_C)去掉;两个都关的不写进卡
  const m2 = L.mergeCardLibs(
    existing,
    [
      { name: "kb_A", vector: true, bm25: false },
      { name: "kb_B", vector: false, bm25: false },
      { name: "kb_D", vector: false, bm25: true },
    ],
    { vectorOk: true, bm25Ok: true },
  );
  assert.deepEqual(m2, [
    { name: "kb_A", vector_enabled: true, bm25_enabled: false },
    { name: "kb_D", vector_enabled: false, bm25_enabled: true },
  ]);

  // 卡上记录里别的字段不丢;坏条目跳过
  const m3 = L.mergeCardLibs([{ name: "kb_X", vector_enabled: true, bm25_enabled: false, note: "N" }, null, { name: "" }], [{ name: "kb_X", vector: true, bm25: true }]);
  assert.deepEqual(m3, [{ name: "kb_X", vector_enabled: true, bm25_enabled: true, note: "N" }]);
});

test("检索载荷:知识库关着时不给载荷;数量填 0 的那一路不查;最低相关度 0 发给后端时换成极小正数", () => {
  const settings = L.fillKbDefaults({});
  const charLibs = [
    { name: "kb_A", vector_enabled: true, bm25_enabled: true },
    { name: "kb_B", vector_enabled: false, bm25_enabled: true },
  ];
  const dictMapping = { kb_A: { dict: "D1", dirty: true }, kb_B: "D2" };
  const customDicts = { D1: { words: [{ trigger: "T1", index: "I1" }] }, D2: { words: [{ trigger: "", index: "I2" }] } };

  const p = L.buildKbSearchPayload({ settings, charLibs, dictMapping, customDicts, recentWindow: [], season: null });
  assert.deepEqual(p.kbContext.ids, ["kb_A"]);
  assert.deepEqual(p.bm25ConfigsKb, [
    { dbId: "kb_A", dictionary: customDicts.D1.words },
    { dbId: "kb_B", dictionary: customDicts.D2.words },
  ]);
  assert.equal(p.kbContext.strategy.min_score, 0.5);
  assert.notEqual(p.kbContext.strategy, settings.knowledge_base, "发给后端的是副本");

  const off = L.buildKbSearchPayload({ settings: { ...settings, kb_enabled: false }, charLibs, dictMapping, customDicts });
  assert.deepEqual(off.kbContext.ids, []);
  assert.deepEqual(off.bm25ConfigsKb, []);
  assert.deepEqual(Object.keys(off).sort(), ["bm25ConfigsKb", "kbContext"]);

  const zero = L.fillKbDefaults({ knowledge_base: { search_top_k: 0, bm25_top_k: 2, min_score: 0 } });
  const pz = L.buildKbSearchPayload({ settings: zero, charLibs, dictMapping, customDicts });
  assert.deepEqual(pz.kbContext.ids, [], "按意思找填 0:不查向量那一路");
  assert.equal(pz.bm25ConfigsKb.length, 2);
  assert.equal(pz.kbContext.strategy.min_score, L.KB_MIN_SCORE_ZERO);
  assert.ok(pz.kbContext.strategy.min_score > 0 && pz.kbContext.strategy.min_score < 0.001);
  assert.equal(zero.knowledge_base.min_score, 0, "存着的设置不改");

  const zb = L.fillKbDefaults({ knowledge_base: { bm25_top_k: 0 } });
  assert.deepEqual(L.buildKbSearchPayload({ settings: zb, charLibs, dictMapping, customDicts }).bm25ConfigsKb, [], "按关键词找填 0:不查关键词那一路");
});

test("检索载荷:轮换取最近 N 轮放进过的块,0 = 关;词典没记录或词典已不在时按空词典", () => {
  const win = [
    { floor: 1, keys: ["a#1", "b#2"] },
    { floor: 2, keys: ["b#2", "c#3"] },
    { floor: 3, keys: ["d#4"] },
  ];
  const s2 = L.fillKbDefaults({ knowledge_base: { rotate_turns: 2 } });
  const p = L.buildKbSearchPayload({
    settings: s2,
    charLibs: [{ name: "kb_A", bm25_enabled: true }],
    dictMapping: { kb_A: { dict: "NOPE" } },
    customDicts: {},
    recentWindow: win,
    season: "冬",
  });
  assert.deepEqual([...p.kbContext.exclude_keys].sort(), ["b#2", "c#3", "d#4"]);
  assert.equal(p.kbContext.season, "冬");
  assert.deepEqual(p.bm25ConfigsKb, [{ dbId: "kb_A", dictionary: [] }]);

  const s0 = L.fillKbDefaults({ knowledge_base: { rotate_turns: 0 } });
  assert.deepEqual(L.buildKbSearchPayload({ settings: s0, charLibs: [], recentWindow: win }).kbContext.exclude_keys, []);
});

test("getKbSearchPayload:总开关存成关以后不给知识库载荷,打开后按本卡勾选给(kb_enabled 真正生效)", () => {
  const root = env.extensionSettings.grudge_memory_system;
  env.cardExtensions.grudge_kb_settings = { libs: [{ name: "kb_A", vector_enabled: true, bm25_enabled: true }] };
  root.kb = { dict_mapping: { kb_A: { dict: "D1", dirty: false } } };
  root.bm25 = { custom_dicts: { D1: { words: [{ trigger: "T", index: "I" }] } } };
  root.kb_settings = { kb_enabled: false };

  const off = K.getKbSearchPayload();
  assert.deepEqual(off.kbContext.ids, []);
  assert.deepEqual(off.bm25ConfigsKb, []);

  root.kb_settings.kb_enabled = true;
  env.ctx.chatMetadata = { grudge_kb_recent_keys: [{ floor: 3, keys: ["doc#1"] }] };
  const on = K.getKbSearchPayload();
  assert.deepEqual(on.kbContext.ids, ["kb_A"]);
  assert.deepEqual(on.bm25ConfigsKb, [{ dbId: "kb_A", dictionary: [{ trigger: "T", index: "I" }] }]);
  assert.deepEqual(on.kbContext.exclude_keys, ["doc#1"]);
  assert.equal(on.kbContext.season, null);
  assert.equal("scan_floors" in root.kb_settings.knowledge_base, false);

  // 群聊等没有角色卡时:不查任何知识库
  const savedId = env.ctx.characterId;
  env.ctx.characterId = undefined;
  try {
    const none = K.getKbSearchPayload();
    assert.deepEqual(none.kbContext.ids, []);
    assert.deepEqual(none.bm25ConfigsKb, []);
  } finally {
    env.ctx.characterId = savedId;
  }
});

test("initKnowledgeSettings:没有页面容器时直接返回,可以反复调用", () => {
  assert.doesNotThrow(() => {
    K.initKnowledgeSettings();
    K.initKnowledgeSettings();
  });
});

test("新建词典:真正写进词典池,不改正在编辑的词典;名字不能空、不能重名;有触发词没填「记成哪个词」报错(毛病 33)", () => {
  const bm25 = { custom_dicts: { OLD: { words: [] } }, current_dict: "OLD", dict_mapping: { chat1: { dict: "OLD" } } };
  assert.equal(L.createDictionary(bm25, "  ", []).ok, false);
  assert.match(L.createDictionary(bm25, "OLD", []).error, /已经有/);
  const bad = L.createDictionary(bm25, "NEW", [{ trigger: "T1", index: "" }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /第 1 行/);
  assert.equal("NEW" in bm25.custom_dicts, false, "出错时什么都不写");

  const ok = L.createDictionary(bm25, " NEW ", [
    { trigger: "T1，T2、T3", index: " I1 " },
    { trigger: "", index: "" },
    { trigger: "", index: "I2" },
    { trigger: "T1,T2,T3", index: "I1" },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.name, "NEW");
  assert.deepEqual(bm25.custom_dicts.NEW, {
    words: [
      { trigger: "T1, T2, T3", index: "I1" },
      { trigger: "", index: "I2" },
    ],
  });
  assert.equal(bm25.current_dict, "OLD");
  assert.deepEqual(bm25.dict_mapping, { chat1: { dict: "OLD" } });

  const fresh = {};
  assert.equal(L.createDictionary(fresh, "X", []).ok, true);
  assert.deepEqual(fresh.custom_dicts, { X: { words: [] } });
});

test("查看内容里的「记上的词」和后端建关键词库的规则一致;检索记录的命中词去掉噪声", () => {
  const words = [
    { trigger: "T1, T2", index: "I1" },
    { trigger: "", index: "I2" },
    { trigger: "T3", index: "I3" },
  ];
  assert.deepEqual(L.matchDictWords("xx T2 yy I2", words), ["I1", "I2"]);
  assert.deepEqual(L.matchDictWords("只出现了 I3", words), ["I3"]);
  assert.deepEqual(L.matchDictWords("什么都没有", words), []);
  assert.deepEqual(L.filterMatchedTerms(["a", "1", "!!", "回", "词条", "Word", ""]), ["词条", "Word"]);
});

test("季节:手动锁优先;auto 看最近三条 AI 回复的时间头,月份优先、再看天气词,看不出就不筛", () => {
  const ai = (mes) => ({ is_user: false, mes });
  assert.equal(L.detectSeasonFromChat([ai("『✨2024年7月 · 晴✨』")], "冬"), "冬");
  assert.equal(L.detectSeasonFromChat([ai("『✨2024年7月 · 晴✨』")], "off"), null);
  assert.equal(L.detectSeasonFromChat([ai("『✨2024年7月 · 晴✨』")], "auto"), "夏");
  assert.equal(L.detectSeasonFromChat([ai("『✨某日 · 大雪✨』")], "auto"), "冬");
  assert.equal(L.detectSeasonFromChat([ai("没有时间头")], "auto"), null);
  assert.equal(L.detectSeasonFromChat([ai("『✨12月3日✨』"), { is_user: true, mes: "『✨2024/06✨』" }], "auto"), "冬");
});

test("确认框文案和后端行为一致:重建关键词库保留向量库里没有的段、建好才替换(毛病 4);删了向量库还能从关键词库重建(毛病 92)", () => {
  const rb = L.bm25RebuildConfirmItems({ display: "A", dictLabel: "D", hasVector: true, hasBm25: true }).join("\n");
  assert.match(rb, /向量库里没有的段.*也会保留/);
  assert.match(rb, /中途失败的话,旧的关键词库和词典记录都原样不动/);
  assert.doesNotMatch(rb, /先删/);
  const rbNoVec = L.bm25RebuildConfirmItems({ display: "A", dictLabel: "D", hasVector: false, hasBm25: true }).join("\n");
  assert.match(rbNoVec, /原文取自现有的关键词库/);

  const dv = L.deleteConfirmItems("vector", { display: "A", hasVector: true, hasBm25: true }).join("\n");
  assert.match(dv, /从关键词库建向量库/);
  assert.doesNotMatch(dv, /无法再重建|不能再重建/);
  assert.match(L.deleteConfirmItems("vector", { display: "A", hasVector: true, hasBm25: false }).join("\n"), /原文就没了/);
  assert.match(L.deleteConfirmItems("bm25", { display: "A", hasVector: true, hasBm25: true }).join("\n"), /按词典重建关键词库/);

  const build = L.buildConfirmItems({
    names: ["kb_A", "kb_B"],
    existing: ["kb_B"],
    delimiter: "###",
    chunkSize: 500,
    writeVector: true,
    writeBm25: false,
    dictLabel: "D",
  }).join("\n");
  assert.match(build, /B 已经有了:它的向量库会先清空再重建/);
  assert.match(build, /字数设置不起作用/);
  assert.match(build, /默认不参与检索/);
  assert.doesNotMatch(build, /没读全/);
  const unknown = L.buildConfirmItems({ names: ["kb_A"], existing: [], listKnown: false, delimiter: "", chunkSize: 500, writeVector: false, writeBm25: true, dictLabel: "D" }).join("\n");
  assert.match(unknown, /库清单没读全/);
  assert.match(unknown, /每块大约 500 字/);
});

test("库名取文件名(和后端同一算法);词典记录兼容旧的纯字符串写法", () => {
  assert.equal(L.kbNameFromFile("资料 A.v2.txt"), "kb_资料_A.v2");
  assert.equal(L.kbNameFromFile("x/y?.md"), "kb_x_y_");
  assert.equal(L.kbDisplayName("kb_衣柜"), "衣柜");
  assert.deepEqual(L.readDictMapping("D"), { dict: "D", dirty: false });
  assert.deepEqual(L.readDictMapping({ dict: "D", dirty: true }), { dict: "D", dirty: true });
  assert.deepEqual(L.readDictMapping(undefined), { dict: "", dirty: false });
});
