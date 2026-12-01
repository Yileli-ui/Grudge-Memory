// 记忆检索页(向量部分,R1)读写设置的用例:在假酒馆里加载真实的 rag.js / rag_status.js,
// 核对"保存只改负责的几项"、显示值与检索实际取值一致、写本卡只写检索策略、「只删向量」的前后端口径。
// 运行:在扩展目录下 node --test tests/rag_panel_data.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const { installFakeSt } = await import("./harness/fake_st.mjs");
const { installFakeDom } = await import("./harness/fake_dom.mjs");
const env = await installFakeSt({ chatId: "CHAT_RAG", captureConsole: true });
installFakeDom(env);
globalThis.jsyaml = {};
// 向量接口要有密钥和模型才会发请求(假的,不会真的发出去)
env.extensionSettings.grudge_memory_system.api.rag = { source: "openai", url: "http://127.0.0.1:9/v1", key: "test-dummy", model: "m" };
// 确认框一律当"确定"
globalThis.__gmAutoDialog = () => true;

const rag = await import("../scripts/rag.js");
const ragStatus = await import("../scripts/rag_status.js");
const logic = await import("../scripts/rag_panel_logic.js");
const ragLogic = await import("../scripts/rag_logic.js");

const root = () => env.extensionSettings.grudge_memory_system;
const card = () => env.cardExtensions;

test("页面里认的卡上检索策略几项,和检索时 rag_logic 认的一致", () => {
  assert.deepEqual([...logic.CARD_STRATEGY_KEYS].sort(), [...ragLogic.RAG_CARD_KEYS].sort());
});

test("patchRagGlobal 只改给定的几项,别的键(检索词、注入设置、没界面的键)原样留着", () => {
  root().rag = {
    vector_prompt: [{ type: "context", count: 3 }],
    regex_strings: [{ type: "exclude", regex: "x", enabled: true }],
    injection_settings: { template: "T", max_inject_items: 8 },
    unknown_key: 1,
  };
  rag.patchRagGlobal({ auto_vectorize: false, rag_enabled: true });
  assert.equal(root().rag.auto_vectorize, false);
  assert.deepEqual(root().rag.vector_prompt, [{ type: "context", count: 3 }]);
  assert.equal(root().rag.injection_settings.max_inject_items, 8);
  assert.equal(root().rag.unknown_key, 1);
  // 存进去的是副本:之后改页面上的暂存,不会悄悄改到已存的设置(毛病 3 的根子)
  const draft = [{ type: "exclude", regex: "y", enabled: true }];
  rag.patchRagGlobal({ regex_strings: draft });
  draft.push({ type: "extract", regex: "z", enabled: true });
  assert.equal(root().rag.regex_strings.length, 1);
  // 第二次保存照样存得下(毛病 3:以前第一次保存之后再改就存不下)
  rag.patchRagGlobal({ regex_strings: draft });
  assert.equal(root().rag.regex_strings.length, 2);
});

test("保存注入设置并进现有的 injection_settings:手加的注入上限不被清掉(毛病 18),按需关键词存成字符串(毛病 35)", () => {
  root().rag = { injection_settings: { strategy: "constant", max_inject_items: 6, max_inject_chars: 0, template: "old" } };
  rag.patchInjectionSettings({ strategy: "selective", selective_keys: "回忆, 以前", template: "{{chatHistory}}", depth: 0, order: 0, recent_count: 0 });
  const inj = root().rag.injection_settings;
  assert.equal(inj.max_inject_items, 6);
  assert.equal(inj.max_inject_chars, 0);
  assert.equal(inj.strategy, "selective");
  assert.equal(inj.selective_keys, "回忆, 以前");
  assert.equal(inj.depth, 0);
  assert.equal(inj.order, 0);
  const v = rag.getRagView().injection;
  assert.equal(v.max_inject_chars, 0, "0 = 不限,显示也是 0");
  assert.equal(v.recent_count, 0);
  // 「回响与守卫」只改注入上限两项,别的注入设置不动
  rag.patchInjectionSettings({ max_inject_items: 0, max_inject_chars: 9000 });
  assert.equal(root().rag.injection_settings.template, "{{chatHistory}}");
  assert.equal(root().rag.injection_settings.max_inject_items, 0);
});

test("卡C 的数量以全局为准;卡上残留的 base_count 等不盖过界面值;候选倍率两处一起写,显示和实际一致(毛病 34)", () => {
  root().rag = { base_count: 6, min_score: 0.3, candidate_multiplier: 2, strategy_settings: { candidate_multiplier: 5 }, vector_prompt: [{ type: "context", count: 2 }] };
  card().grudge_rag_settings = { base_count: 9, min_score: 0.9, distributed_retrieval: true, strategy_settings: { important: { labels: ["Important"], count: 2 } } };
  assert.equal(rag.getRagView().candidate_multiplier, 5);
  assert.equal(ragLogic.getEffectiveSettings().strategy_settings.candidate_multiplier, 5);
  assert.equal(ragLogic.getEffectiveSettings().base_count, 6);
  assert.equal(rag.getRagView().base_count, 6);
  rag.saveRetrievalCounts({ base_count: 4, min_score: 0.25, candidate_multiplier: 3, rerank_enabled: true, rerank_count: 20, fusion_rank_mode: "legacy" });
  assert.equal(root().rag.candidate_multiplier, 3);
  assert.equal(root().rag.strategy_settings.candidate_multiplier, 3);
  const eff = ragLogic.getEffectiveSettings();
  const view = rag.getRagView();
  assert.equal(eff.strategy_settings.candidate_multiplier, view.candidate_multiplier);
  assert.equal(eff.base_count, view.base_count);
  assert.equal(eff.min_score, view.min_score);
  assert.equal(view.rerank_enabled, true);
  assert.equal(view.fusion_rank_mode, "legacy");
  assert.deepEqual(root().rag.vector_prompt, [{ type: "context", count: 2 }], "别的全局设置不动");
  delete card().grudge_rag_settings;
});

test("写本卡的检索策略:卡上没存过时以默认策略为底,只写卡上认的几项,不写候选倍率和全局数量", async () => {
  delete card().grudge_rag_settings;
  root().rag = { strategy_settings: { candidate_multiplier: 7 }, base_count: 3 };
  assert.equal(rag.getCardContext().hasOwn, false);
  const def = rag.getStrategyView();
  await rag.writeCardStrategy((base) => {
    base.strategy_settings.status.rules = [{ tag: "T", path: "a.b", op: "eq", value: "1" }];
    base.strategy_settings.status.labels = ["T"];
    return base;
  });
  const saved = card().grudge_rag_settings;
  assert.deepEqual(Object.keys(saved).sort(), [...logic.CARD_STRATEGY_KEYS].sort());
  assert.equal(saved.strategy_settings.candidate_multiplier, undefined);
  assert.equal(saved.base_count, undefined);
  assert.deepEqual(saved.strategy_settings.status.rules, [{ tag: "T", path: "a.b", op: "eq", value: "1" }]);
  // 只改了规则:其余几路的条数照默认策略写进去,没有被冲掉(毛病 17 的数据面)
  assert.equal(saved.strategy_settings.important.count, def.strategy_settings.important.count);
  assert.equal(saved.distributed_retrieval, def.distributed_retrieval);
  assert.equal(rag.getCardContext().hasOwn, true);
  // 第二次只改节日:规则还在
  await rag.writeCardStrategy((base) => {
    base.holidays = [{ date: "12-25", name: "Christmas", range_before: 1, range_after: 0 }];
    return base;
  });
  assert.deepEqual(card().grudge_rag_settings.strategy_settings.status.rules, [{ tag: "T", path: "a.b", op: "eq", value: "1" }]);
  assert.equal(card().grudge_rag_settings.holidays.length, 1);
  delete card().grudge_rag_settings;
});

test("没有角色卡时写本卡报错,不写任何东西", async () => {
  const savedId = env.ctx.characterId;
  env.ctx.characterId = undefined;
  try {
    assert.equal(rag.getCardContext(), null);
    await assert.rejects(() => rag.writeCardStrategy((b) => b), /没有选角色卡/);
    assert.equal(card().grudge_rag_settings, undefined);
  } finally {
    env.ctx.characterId = savedId;
  }
});

test("「只删这一条的向量」:后端只删向量(keepBm25),删成功后世界书记号改回没存进向量库(毛病 12)", async () => {
  env.bindChatWorldbook("BOOK_RAG", [
    { uid: 1, name: "chapter_1", content: "<1_1>甲</1_1><1_2>乙</1_2>", extra: { createdBy: "grudge_summary", history: [{ unique_id: "1_1", vectorized: true }, { unique_id: "1_2", vectorized: true }] } },
    { uid: 2, name: "other", content: "", extra: { createdBy: "someone_else", history: [{ unique_id: "1_1", vectorized: true }] } },
  ]);
  const sent = [];
  const origAjax = globalThis.$.ajax;
  let reply = { success: true, count: 1 };
  globalThis.$.ajax = (o) => {
    if (String(o.url).endsWith("/grudge-rag/delete")) {
      sent.push(JSON.parse(o.data));
      queueMicrotask(() => o.success(reply));
      return { abort() {} };
    }
    return origAjax(o);
  };
  try {
    const r = await ragStatus.deleteVectorOnly({ collectionId: "LIB_X", uniqueId: "1_1", wbName: "BOOK_RAG", uid: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.marked, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].keepBm25, true, "只删向量文件,关键词库留着");
    assert.equal(sent[0].collectionId, "LIB_X");
    assert.equal(sent[0].index, "1_1");
    const book = env.worldbooks.get("BOOK_RAG");
    assert.equal(book[0].extra.history[0].vectorized, false);
    assert.equal(book[0].extra.history[1].vectorized, true, "别的段不动");
    assert.equal(book[1].extra.history[0].vectorized, true, "不是记恶总结的条目不动");
    // 后端没说成功:记号不改
    reply = { success: false };
    const r2 = await ragStatus.deleteVectorOnly({ collectionId: "LIB_X", uniqueId: "1_2", wbName: "BOOK_RAG", uid: 1 });
    assert.equal(r2.ok, false);
    assert.equal(env.worldbooks.get("BOOK_RAG")[0].extra.history[1].vectorized, true);
  } finally {
    globalThis.$.ajax = origAjax;
  }
});

test("改「已存进向量库」记号:条目编号变了也按段的编号找到它", async () => {
  env.bindChatWorldbook("BOOK_RAG2", [{ uid: 7, name: "chapter_1", content: "", extra: { createdBy: "grudge_summary", history: [{ index: 5, vectorized: false }] } }]);
  assert.equal(await ragStatus.setVectorizedMark("BOOK_RAG2", "5", true, 999), true);
  assert.equal(env.worldbooks.get("BOOK_RAG2")[0].extra.history[0].vectorized, true);
  assert.equal(await ragStatus.setVectorizedMark("BOOK_RAG2", "6", true), false);
});

test("本聊天关联的库:去重、去空值;没打开聊天时不写", async () => {
  env.ctx.chatMetadata = {};
  env.ctx.saveMetadata = async () => {};
  assert.equal(rag.getChatRagFiles(), undefined, "没存过时是 undefined(第一次打开这个聊天)");
  await rag.saveChatRagFiles(["A", "A", "", "B"]);
  assert.deepEqual(rag.getChatRagFiles(), ["A", "B"]);
  const savedChat = env.ctx.chatId;
  env.ctx.chatId = undefined;
  try {
    await rag.saveChatRagFiles(["C"]);
    assert.deepEqual(env.ctx.chatMetadata.grudge_rag_active_files, ["A", "B"]);
  } finally {
    env.ctx.chatId = savedChat;
  }
});

test("initRagSettings:页面容器还没有时直接返回,可以反复调用", () => {
  assert.doesNotThrow(() => rag.initRagSettings());
  assert.doesNotThrow(() => rag.initRagSettings());
});
