// 记忆检索页「按关键词找」(R2:scripts/bm25.js、scripts/bm25_logic.js)的单元测试(2026-11-28 面板重做)。
// 纯函数直接测;几个界面流程(新建/删除词典、保存词典)在假酒馆 + 假页面里调 __r2 导出的函数,
// 确认框、输入框用 globalThis.__gmAutoDialog 直接给答案。夹具文字一律用占位符。
import test from "node:test";
import assert from "node:assert/strict";
import { installFakeSt } from "./harness/fake_st.mjs";
import { installFakeDom } from "./harness/fake_dom.mjs";

async function setup(opts = {}) {
  const env = await installFakeSt({ captureConsole: true, loadLibs: false, ...opts });
  installFakeDom(env);
  const logic = await import("../scripts/bm25_logic.js");
  const ui = await import("../scripts/bm25.js");
  return { env, logic, ui, bm25: logic.ensureBm25Settings() };
}

function done(env) {
  delete globalThis.__gmAutoDialog;
  env.uninstall();
}

// ---------------- 纯函数 ----------------

test("关键词检索找几条:空着按默认 3,0 夹成 1,超过 20 夹成 20,小数取整,都说明原因(毛病 56)", async () => {
  const { env, logic } = await setup();
  try {
    assert.deepEqual(logic.clampBm25TopK(""), { value: 3, changed: true, reason: "blank" });
    assert.deepEqual(logic.clampBm25TopK("0"), { value: 1, changed: true, reason: "low" });
    assert.deepEqual(logic.clampBm25TopK("25"), { value: 20, changed: true, reason: "high" });
    assert.deepEqual(logic.clampBm25TopK("5"), { value: 5, changed: false, reason: null });
    assert.deepEqual(logic.clampBm25TopK("2.6"), { value: 3, changed: true, reason: "round" });
    assert.deepEqual(logic.clampBm25TopK("abc"), { value: 3, changed: true, reason: "nan" });
  } finally {
    done(env);
  }
});

test("检索词拼法和拦截器一致:先排除开场白和你的发言,再取最后 N 楼(毛病 72)", async () => {
  const { env, logic } = await setup();
  try {
    const msgs = [
      { message_id: 0, role: "assistant", message: "OPENING" },
      { message_id: 1, role: "user", message: "U1 XX" },
      { message_id: 2, role: "assistant", message: "A2 XX" },
      { message_id: 3, role: "user", message: "U3 XX" },
      { message_id: 4, role: "assistant", message: "A4 XX" },
    ];
    const helpers = {
      processMacros: (s) => s,
      applyRegexRules: (t, rules) => (rules.length ? t.replace(/ XX/g, "") : t),
    };
    const own = {
      reuse_rag_regex: false,
      regex_list: [{ type: "exclude", regex: "XX", enabled: true }],
      skip_layer_zero: true,
      regex_skip_user: false,
      exclude_user: true,
      prompt_items: [
        { type: "core", id: "floor_content", count: 2 },
        { type: "text", role: "system", title: "T", content: "FIXED_TEXT" },
      ],
    };
    const r = logic.buildBm25Query(msgs, own, {}, helpers);
    // 旧预览先取最后 2 楼再去掉你的发言,只剩第 4 楼;实际是先去掉再取,拿到第 2、4 楼
    assert.deepEqual(r.floors.map((f) => f.id), [2, 4]);
    assert.equal(r.text, "assistant: A2\nassistant: A4\n\nFIXED_TEXT");
    assert.equal(r.floorCount, 2);

    // 开场白:实际整楼不要(旧预览把它当成「没清洗」显示在里面)
    const r2 = logic.buildBm25Query(msgs, { ...own, exclude_user: false, prompt_items: [{ id: "floor_content", count: 9 }] }, {}, helpers);
    assert.ok(!r2.floors.some((f) => f.id === 0));
    assert.equal(r2.floors.length, 4);

    // 你的发言不清洗:你发的楼不跑清洗规则
    const r3 = logic.buildBm25Query(
      msgs,
      { ...own, exclude_user: false, regex_skip_user: true, prompt_items: [{ id: "floor_content", count: 2 }] },
      {},
      helpers,
    );
    assert.deepEqual(
      r3.floors.map((f) => [f.id, f.text, f.cleaned]),
      [
        [3, "U3 XX", false],
        [4, "A4", true],
      ],
    );

    // 沿用按意思找那套:清洗规则和两个开关取按意思找的,「不把你的发言算进去」按关处理
    const r4 = logic.buildBm25Query(
      msgs,
      { ...own, reuse_rag_regex: true, prompt_items: [{ id: "floor_content", count: 5 }] },
      { regex_strings: [], skip_layer_zero: false, regex_skip_user: false },
      helpers,
    );
    assert.deepEqual(r4.floors.map((f) => f.id), [0, 1, 2, 3, 4]);
    assert.equal(r4.settings.isReuse, true);
    assert.equal(r4.settings.excludeUser, false);
  } finally {
    done(env);
  }
});

test("写回本卡关联列表时按名字保留各库原来记的词典(毛病 20)", async () => {
  const { env, logic } = await setup();
  try {
    const existing = [
      { name: "LIB_A", dict: "DICT_1", status: "normal" },
      { name: "LIB_B", dict: "DICT_2" },
    ];
    const out = logic.mergeBoundLibs(existing, ["LIB_B", { name: "LIB_C", dict: "DICT_3" }, { name: "LIB_A", dict: "" }, "LIB_B"]);
    assert.deepEqual(out, [
      { status: "normal", name: "LIB_B", dict: "DICT_2" },
      { status: "normal", name: "LIB_C", dict: "DICT_3" },
      { name: "LIB_A", dict: "DICT_1", status: "normal" },
    ]);
  } finally {
    done(env);
  }
});

test("库→词典映射:清洗过的库名和旧版没清洗的聊天 ID 都认,写时挪到清洗过的键上(毛病 58)", async () => {
  const { env, logic } = await setup();
  try {
    // 和后端一样:空格等字符换成 _,字母数字、中文和 @ - . _ 保留
    assert.equal(logic.chatIdToLibName("CHAR A - 2025-1-1 @12h.jsonl"), "CHAR_A_-_2025-1-1_@12h");
    assert.equal(logic.rawChatKey("CHAR A - 2025-1-1 @12h.jsonl"), "CHAR A - 2025-1-1 @12h");
    const mapping = { "CHAR A - X": { dict: "OLD_DICT", dirty: true } };
    const libName = logic.chatIdToLibName("CHAR A - X.jsonl");
    const rawKey = logic.rawChatKey("CHAR A - X.jsonl");
    assert.equal(logic.resolveChatDictName({ dictMapping: mapping, libName, rawKey, boundDict: "CARD_DICT" }), "OLD_DICT");
    assert.equal(logic.resolveChatDictName({ dictMapping: {}, libName, rawKey, boundDict: "CARD_DICT" }), "CARD_DICT");
    assert.equal(logic.migrateLegacyMapping(mapping, libName, rawKey), true);
    assert.deepEqual(mapping, { [libName]: { dict: "OLD_DICT", dirty: true } });
  } finally {
    done(env);
  }
});

test("管理弹窗只藏 kb_ 开头的知识库,名字以 kb 开头的聊天库照样列出(毛病 59)", async () => {
  const { env, logic } = await setup();
  try {
    assert.deepEqual(logic.filterChatLibNames(["kb_LORE", "kbd_CHAT", "CHAT_1", "kb", null]), ["kbd_CHAT", "CHAT_1", "kb"]);
  } finally {
    done(env);
  }
});

test("固定文字条目拖动排序:按新顺序排,没给到的条目按原顺序接在后面(毛病 42)", async () => {
  const { env, logic } = await setup();
  try {
    const items = [{ id: "floor_content" }, { title: "T1" }, { title: "T2" }];
    assert.deepEqual(logic.reorderPromptItems(items, [0, 2, 1]).map((x) => x.id || x.title), ["floor_content", "T2", "T1"]);
    assert.deepEqual(logic.reorderPromptItems(items, [2]).map((x) => x.id || x.title), ["T2", "floor_content", "T1"]);
  } finally {
    done(env);
  }
});

test("词条整理:中文逗号也当分隔、去重,没填「记成哪个词」的丢掉,同一个词合并触发词", async () => {
  const { env, logic } = await setup();
  try {
    const out = logic.normalizeDictWords([
      { trigger: "TA，TB, TA", index: " IX " },
      { trigger: "TC", index: "" },
      { trigger: "TD", index: "IX" },
      null,
    ]);
    assert.deepEqual(out, [{ trigger: "TA, TB, TD", index: "IX" }]);
    // 发给后端的词典包同样按中英文逗号拆;「按关键词找」关着时检索用的包是 enabled:false,建索引用的包照样带词典
    const bm25 = logic.ensureBm25Settings();
    bm25.custom_dicts.D1 = { words: [{ trigger: "TA，TB", index: "IX" }] };
    assert.deepEqual(logic.getBm25BackendConfig("D1").dictionary[0].triggers, ["TA", "TB", "IX"]);
    bm25.bm25_enabled = false;
    assert.deepEqual(logic.getBm25BackendConfig("D1"), { enabled: false });
    assert.equal(logic.dictionaryConfigFor("D1").dictionary.length, 1);
  } finally {
    done(env);
  }
});

test("删词典前算清后果,删时引用它的聊天库、知识库改用剩下的词典并标记要重建(毛病 22)", async () => {
  const { env, logic } = await setup();
  try {
    const bm25 = {
      custom_dicts: { DA: { words: [{ trigger: "", index: "W" }] }, DB: { words: [] } },
      dict_mapping: { LIB_1: { dict: "DA", dirty: false }, LIB_2: { dict: "DB" } },
      current_dict: "DA",
    };
    const kb = { dict_mapping: { kb_X: "DA", kb_Y: { dict: "DB", dirty: false } } };
    const characters = [{ name: "CARD_1", data: { extensions: { grudge_bm25_settings: { bound_dict: "DA" } } } }, { name: "CARD_2" }];
    const plan = logic.planDictionaryDelete({ bm25, kb, characters, dictName: "DA" });
    assert.equal(plan.replacement, "DB");
    assert.deepEqual(plan.chatLibs, ["LIB_1"]);
    assert.deepEqual(plan.kbLibs, ["kb_X"]);
    assert.deepEqual(plan.cards, [{ index: 0, name: "CARD_1" }]);
    assert.equal(plan.wordCount, 1);
    const res = logic.applyDictionaryDelete({ bm25, kb, dictName: "DA", replacement: "DB" });
    assert.equal(res.ok, true);
    assert.equal(bm25.custom_dicts.DA, undefined);
    assert.deepEqual(bm25.dict_mapping.LIB_1, { dict: "DB", dirty: true });
    assert.deepEqual(bm25.dict_mapping.LIB_2, { dict: "DB" });
    assert.deepEqual(kb.dict_mapping.kb_X, { dict: "DB", dirty: true });
    assert.equal(bm25.current_dict, "DB");
    // 最后一个词典没有替换的,删不了
    assert.equal(logic.planDictionaryDelete({ bm25, kb, characters, dictName: "DB" }).replacement, null);
  } finally {
    done(env);
  }
});

test("保存词典草稿时,把编辑期间总结自动并进来的新词合进去,你删掉的词不会被加回来", async () => {
  const { env, logic } = await setup();
  try {
    const base = [
      { trigger: "TA", index: "IX" },
      { trigger: "", index: "IW" },
    ];
    const saved = [
      { trigger: "TA, TB", index: "IX" },
      { trigger: "TN", index: "IW" },
      { trigger: "TC", index: "IY" },
    ];
    const draft = [{ trigger: "TA, TZ", index: "IX" }]; // 改了 IX、删了 IW
    assert.deepEqual(logic.mergeAutoCapturedWords(base, saved, draft), [
      { trigger: "TA, TZ, TB", index: "IX" },
      { trigger: "TC", index: "IY" },
    ]);
  } finally {
    done(env);
  }
});

test("导入时的重名改名:关键词库名不用括号(后端会换成 _),词典名加 _导入(n)", async () => {
  const { env, logic } = await setup();
  try {
    assert.equal(logic.uniqueLibName("MY LIB", ["MY_LIB"]), "MY_LIB_导入1");
    assert.equal(logic.uniqueLibName("MY LIB", ["MY_LIB", "MY_LIB_导入1"]), "MY_LIB_导入2");
    assert.equal(logic.uniqueDictName("D", ["D", "D_导入(1)"]), "D_导入(2)");
    assert.equal(logic.uniqueDictName("NEW", ["D"]), "NEW");
  } finally {
    done(env);
  }
});

test("设置对象:两个开关没写过时补成开,写过 false 的不动", async () => {
  const { env, logic } = await setup();
  try {
    env.extensionSettings.grudge_memory_system.bm25 = { custom_dicts: { default_dict: { words: [] } } };
    const s = logic.ensureBm25Settings();
    assert.equal(s.bm25_enabled, true);
    assert.equal(s.auto_build, true);
    assert.ok(s.content_settings && Array.isArray(s.content_settings.prompt_items));
    s.auto_build = false;
    assert.equal(logic.ensureBm25Settings().auto_build, false);
  } finally {
    done(env);
  }
});

// ---------------- 逻辑层 ----------------

test("词典词条改了并保存:用它的知识库标记「词典改过」,聊天库标记待重建(毛病 37)", async () => {
  const { env, logic, bm25 } = await setup({ chatId: "CHAT_1.jsonl" });
  try {
    bm25.auto_build = false;
    bm25.custom_dicts.DA = { words: [{ trigger: "", index: "W1" }] };
    bm25.dict_mapping.CHAT_OTHER = { dict: "DA", dirty: false };
    env.extensionSettings.grudge_memory_system.kb = { dict_mapping: { kb_LORE: { dict: "DA", dirty: false }, kb_ELSE: "DB" } };
    const res = await logic.saveDictionaryAndRebuild("DA", [{ trigger: "T2", index: "W1" }, { trigger: "", index: "W2" }], false);
    assert.equal(res.reason, "auto_build_off");
    assert.equal(res.isContentChanged, true);
    assert.deepEqual(res.kbDirtyLibs, ["kb_LORE"]);
    assert.deepEqual(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE, { dict: "DA", dirty: true });
    assert.equal(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_ELSE, "DB");
    assert.equal(bm25.dict_mapping.CHAT_OTHER.dirty, true);

    // 没改内容:什么都不标
    env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE.dirty = false;
    const res2 = await logic.saveDictionaryAndRebuild("DA", [{ trigger: "T2", index: "W1" }, { trigger: "", index: "W2" }], false);
    assert.equal(res2.isContentChanged, false);
    assert.equal(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE.dirty, false);
  } finally {
    done(env);
  }
});

test("新建词典接口:不覆盖同名、名字不能空、词条先整理;不动正在编辑的词典", async () => {
  const { env, logic, bm25 } = await setup();
  try {
    bm25.current_dict = "default_dict";
    assert.equal(logic.createDictionary("  ", []).reason, "empty");
    const r = logic.createDictionary(" NEW_D ", [{ trigger: "TA，TB", index: "IX" }, { index: "" }]);
    assert.deepEqual(r, { ok: true, name: "NEW_D" });
    assert.deepEqual(logic.getDictionaryWords("NEW_D"), [{ trigger: "TA, TB", index: "IX" }]);
    assert.equal(logic.createDictionary("NEW_D", []).reason, "exists");
    assert.equal(bm25.current_dict, "default_dict");
    assert.ok(logic.getDictionaryNames().includes("NEW_D"));
    assert.equal(logic.getDictionaryWords("NOT_THERE"), null);
  } finally {
    done(env);
  }
});

test("总结时自动并词:开关关着不并;开着并进本聊天的词典,用它的知识库标记「词典改过」", async () => {
  const { env, logic, bm25 } = await setup({ chatId: "CHAT_1.jsonl", cardExtensions: { grudge_bm25_settings: { bound_dict: "DA" } } });
  try {
    bm25.auto_build = false;
    bm25.custom_dicts.DA = { words: [] };
    env.extensionSettings.grudge_memory_system.kb = { dict_mapping: { kb_LORE: { dict: "DA", dirty: false } } };
    bm25.auto_capture_tags = false;
    assert.equal(await logic.autoUpdateDictionary([{ trigger: "TA", index: "IX" }]), false);
    assert.deepEqual(bm25.custom_dicts.DA.words, []);
    bm25.auto_capture_tags = true;
    assert.equal(await logic.autoUpdateDictionary([{ trigger: "TA，TB", index: "IX" }]), true);
    assert.deepEqual(bm25.custom_dicts.DA.words, [{ trigger: "TA, TB", index: "IX" }]);
    assert.equal(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE.dirty, true);
    assert.equal(bm25.dict_mapping.CHAT_1.dict, "DA");
  } finally {
    done(env);
  }
});

// ---------------- 界面流程(假页面) ----------------

test("初始化:没有宿主、没有 #tab-bm25 时不报错,可以重复调用", async () => {
  const { env, ui } = await setup();
  try {
    ui.initBm25Settings();
    ui.initBm25Settings();
    assert.ok(!env.logs.some((l) => l.includes("初始化失败")));
  } finally {
    done(env);
  }
});

test("新建词典:编辑器切到空草稿,接着保存不会把上一个词典的词条带进新词典(毛病 21)", async () => {
  const { env, ui, bm25 } = await setup();
  try {
    bm25.custom_dicts.DA = { words: [{ trigger: "TA", index: "IX" }] };
    ui.__r2.loadEditorDict("DA");
    assert.equal(ui.__r2.state.dict.draft.length, 1);
    globalThis.__gmAutoDialog = (info) => (info.kind === "prompt" ? "DB" : true);
    assert.equal(await ui.__r2.newDictionary(), true);
    assert.equal(ui.__r2.state.dict.name, "DB");
    assert.deepEqual(ui.__r2.state.dict.draft, []);
    assert.equal(await ui.__r2.saveDictOnly(), true);
    assert.deepEqual(bm25.custom_dicts.DB.words, []);
    assert.deepEqual(bm25.custom_dicts.DA.words, [{ trigger: "TA", index: "IX" }]);
  } finally {
    done(env);
  }
});

test("删除词典:确认后引用它的库、知识库、角色卡默认词典都改用剩下的词典(毛病 22)", async () => {
  const { env, ui, bm25 } = await setup({ chatId: "CHAT_1.jsonl", cardExtensions: { grudge_bm25_settings: { bound_dict: "DA", libs: [{ name: "LIB_1", dict: "DA" }] } } });
  try {
    bm25.custom_dicts = { DA: { words: [{ trigger: "", index: "W" }] }, DB: { words: [] } };
    bm25.dict_mapping = { LIB_1: { dict: "DA", dirty: false } };
    env.extensionSettings.grudge_memory_system.kb = { dict_mapping: { kb_LORE: { dict: "DA" } } };
    ui.__r2.loadEditorDict("DA");
    const asked = [];
    globalThis.__gmAutoDialog = (info) => {
      asked.push(info);
      return true;
    };
    assert.equal(await ui.__r2.deleteDictionary(), true);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].kind, "confirm");
    assert.match(asked[0].html, /LIB_1|1 个聊天关键词库/);
    assert.equal(bm25.custom_dicts.DA, undefined);
    assert.deepEqual(bm25.dict_mapping.LIB_1, { dict: "DB", dirty: true });
    assert.deepEqual(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE, { dict: "DB", dirty: true });
    assert.equal(env.cardExtensions.grudge_bm25_settings.bound_dict, "DB");
    // 角色卡上的关联列表原样留着
    assert.deepEqual(env.cardExtensions.grudge_bm25_settings.libs, [{ name: "LIB_1", dict: "DA" }]);
    assert.equal(ui.__r2.state.dict.name, "DB");
  } finally {
    done(env);
  }
});

test("删除词典:点了取消什么都不改", async () => {
  const { env, ui, bm25 } = await setup();
  try {
    bm25.custom_dicts = { DA: { words: [] }, DB: { words: [] } };
    ui.__r2.loadEditorDict("DA");
    globalThis.__gmAutoDialog = () => false;
    assert.equal(await ui.__r2.deleteDictionary(), false);
    assert.ok(bm25.custom_dicts.DA);
  } finally {
    done(env);
  }
});

test("保存词典:编辑中还没点 ✓ 的词条也收进来,只填了触发词的新行丢掉并计数", async () => {
  const { env, ui, bm25 } = await setup();
  try {
    bm25.custom_dicts.DA = { words: [] };
    ui.__r2.loadEditorDict("DA");
    ui.__r2.state.dict.draft = [
      { trigger: "TA", index: "IA" },
      { trigger: "", index: "", _isEditing: true, _isNew: true, _pt: "ONLY_TRIGGER", _pi: "" },
      { trigger: "TX", index: "IX", _isEditing: true, _pt: "TY", _pi: "" },
      { trigger: "", index: "", _isEditing: true, _isNew: true, _pt: "TZ", _pi: "IZ" },
      { trigger: "", index: "", _isEditing: true, _isNew: true },
    ];
    const { words, dropped } = ui.__r2.collectDraftWords();
    assert.equal(dropped, 1);
    assert.deepEqual(words, [
      { trigger: "TA", index: "IA" },
      { trigger: "TX", index: "IX" },
      { trigger: "TZ", index: "IZ" },
    ]);
  } finally {
    done(env);
  }
});

test("仅保存词典:自动建关键词索引关着时,用它的知识库标记「词典改过」(毛病 37,界面入口)", async () => {
  const { env, ui, bm25 } = await setup({ chatId: "CHAT_1.jsonl" });
  try {
    bm25.auto_build = false;
    bm25.custom_dicts.DA = { words: [] };
    env.extensionSettings.grudge_memory_system.kb = { dict_mapping: { kb_LORE: { dict: "DA", dirty: false } } };
    ui.__r2.loadEditorDict("DA");
    ui.__r2.state.dict.draft = [{ trigger: "TA", index: "IA" }];
    assert.equal(await ui.__r2.saveDictOnly(), true);
    assert.deepEqual(bm25.custom_dicts.DA.words, [{ trigger: "TA", index: "IA" }]);
    assert.equal(env.extensionSettings.grudge_memory_system.kb.dict_mapping.kb_LORE.dirty, true);
    assert.equal(ui.__r2.state.dict.dirty, false);
  } finally {
    done(env);
  }
});

// 标签配对检查(Node 里没有真页面):开了的标签都要关上,关的顺序对得上
function assertBalanced(html, label) {
  const re = /<(\/?)(div|span|button|select|option|table|thead|tbody|tr|td|th|label|details|summary|textarea|b|i|ul|li|h3)\b[^>]*>/g;
  const stack = [];
  let m;
  while ((m = re.exec(html))) {
    if (!m[1]) stack.push(m[2]);
    else {
      const top = stack.pop();
      assert.equal(top, m[2], `${label}:</${m[2]}> 对不上 <${top}>`);
    }
  }
  assert.deepEqual(stack, [], `${label}:没关上的标签 ${stack.join(",")}`);
}

test("各块和弹窗的 HTML 标签都配对(宿主嵌在别人的卡片里,多一个、少一个 </div> 都会把版面撑坏)", async () => {
  const { env, ui, logic, bm25 } = await setup({ chatId: "CHAT_1.jsonl" });
  try {
    bm25.custom_dicts.DA = { words: [{ trigger: "TA", index: "IA" }] };
    for (const k of ["a", "b", "c", "e", "query", "dict"]) assertBalanced(ui.__r2.partHtml(k), k);
    assertBalanced(ui.__r2.manageBodyHtml(["CHAT_1", "OTHER"]), "manage");
    assertBalanced(ui.__r2.manageBodyHtml([]), "manage-empty");
    assertBalanced(ui.__r2.wordRowHtml({ trigger: "TA, TB", index: "IA" }, 0), "word");
    assertBalanced(ui.__r2.wordRowHtml({ trigger: "", index: "", _isEditing: true }, 1), "word-edit");
    assertBalanced(ui.__r2.promptRowHtml({ id: "floor_content", count: 2 }, 0), "prompt-core");
    assertBalanced(ui.__r2.promptRowHtml({ type: "text", role: "user", title: "T", content: "C", _open: true }, 1), "prompt");
    assertBalanced(ui.__r2.promptRowHtml({ type: "text", role: "user", title: "T", content: "C", _isEditing: true }, 2), "prompt-edit");
    assertBalanced(
      ui.__r2.sliceRowHtml({ unique_id: "1_1", entryUid: 3, batch_id: 1, tags: [], range_start: 1, range_end: 4, is_bm25_synced: false, fullText: "TA 正文" }, [{ trigger: "TA", index: "IA" }]),
      "slice",
    );
    const r = logic.buildBm25Query(
      [{ message_id: 1, role: "user", message: "U1" }],
      { prompt_items: [{ id: "floor_content", count: 2 }, { type: "text", title: "T", content: "C" }] },
      {},
      { processMacros: (s) => s, applyRegexRules: (t) => t },
    );
    assertBalanced(ui.__r2.previewHtml(r, 1), "preview");
    assertBalanced(ui.bm25LastSearchHtml(), "log-empty");
  } finally {
    done(env);
  }
});

test("检索词条目存进设置时去掉界面临时字段,楼数写进固定条目(没有就补在最前)", async () => {
  const { env, ui } = await setup();
  try {
    const out = ui.__r2.cleanPromptItems(
      [
        { type: "text", role: "user", title: "T1", content: "C1", _open: true },
        { type: "text", role: "system", title: "OLD", content: "OLD_C", _isEditing: true, _pt: " NEW ", _pc: "NEW_C", _pr: "assistant" },
      ],
      4,
    );
    assert.deepEqual(out, [
      { type: "core", id: "floor_content", count: 4 },
      { type: "text", role: "user", title: "T1", content: "C1" },
      { type: "text", role: "assistant", title: "NEW", content: "NEW_C" },
    ]);
  } finally {
    done(env);
  }
});
