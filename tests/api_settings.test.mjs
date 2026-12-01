// 「模型接口」页(scripts/api.js)的纯函数单测:保存只改有改动的卡、数字 0 能存、切连接不沿用上一套的模型、
// 获取模型列表不替你换模型、删连接至少留一套、密钥不进提示、默认设置里没有没人读的旧字段。
// 运行:在扩展目录下 node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  API_TYPES,
  DEAD_API_KEYS,
  DEFAULT_CHANNEL,
  normalizeApiCard,
  sameApiValues,
  validateApiCard,
  buildApiSave,
  channelValues,
  listChannels,
  checkChannelName,
  planDeleteChannel,
  mergeModelOptions,
  redactSecret,
  getGrudgeConfig,
} from "../scripts/api.js";

const llmCfg = (extra = {}) => ({
  source: "openai",
  url: "https://example.invalid/v1",
  key: "KEY_LLM_PLACEHOLDER",
  model: "MODEL_A",
  stream: false,
  temperature: 1,
  max_output: 8192,
  current_channel: DEFAULT_CHANNEL,
  ...extra,
});

test("normalizeApiCard:温度 0 能存;空着用默认值;超出范围夹到范围内并写明", () => {
  const zero = normalizeApiCard("llm", { temperature: "0", max_output: "", stream: true });
  assert.equal(zero.config.temperature, 0);
  assert.equal(zero.config.max_output, 8192);
  assert.equal(zero.config.stream, true);
  assert.deepEqual(zero.notes, []);

  // 状态模型空着时温度默认 0.5(和默认设置一致)
  assert.equal(normalizeApiCard("status", { temperature: "" }).config.temperature, 0.5);

  const over = normalizeApiCard("status", { temperature: "5", max_output: "0" });
  assert.equal(over.config.temperature, 2);
  assert.equal(over.config.max_output, 1);
  assert.equal(over.notes.length, 2);

  // 重排:超时 0 → 1(最少 1 秒),空着 → 15;没有接口类型、温度这些字段
  const rr = normalizeApiCard("rerank", { timeout: "0", url: "  https://example.invalid/v1/rerank  " });
  assert.equal(rr.config.timeout, 1);
  assert.equal(rr.config.url, "https://example.invalid/v1/rerank");
  assert.equal(normalizeApiCard("rerank", {}).config.timeout, 15);
  assert.ok(!("source" in rr.config) && !("temperature" in rr.config));

  // 向量模型只有地址、密钥、模型、接口类型;旧的 top_k / threshold / 上下文都不带
  const rag = normalizeApiCard("rag", { source: "weird", top_k: 9, threshold: 0.1, context_limit: 1 }).config;
  assert.deepEqual(Object.keys(rag).sort(), ["key", "model", "source", "url"]);
  assert.equal(rag.source, "openai");

  // 改回原样不算改动
  assert.ok(sameApiValues("llm", llmCfg(), { ...llmCfg(), temperature: "1", max_output: "8192" }));
  assert.ok(!sameApiValues("llm", llmCfg(), { ...llmCfg(), temperature: "0.9" }));
});

test("validateApiCard:密钥或地址带全角字符、地址缺 http 开头时拦下", () => {
  assert.equal(validateApiCard("llm", llmCfg()), null);
  assert.match(validateApiCard("llm", llmCfg({ key: "KEY，ABC" })), /密钥/);
  assert.match(validateApiCard("rag", { url: "https://example.invalid/v1：8080" }), /接口地址/);
  assert.match(validateApiCard("rerank", { url: "example.invalid/v1/rerank" }), /http/);
});

test("buildApiSave:只改有改动的卡和选中的那套连接,别的类型、别的连接原样;清掉没人读的旧字段", () => {
  const api = {
    llm: llmCfg({ context_limit: 32000 }),
    status: { ...llmCfg({ model: "MODEL_S", temperature: 0.5, context_limit: 32000 }) },
    rag: { source: "openai", url: "u", key: "k", model: "E", top_k: 5, threshold: 0.4, current_channel: DEFAULT_CHANNEL },
    rerank: { url: "r", key: "k", model: "R", timeout: 15, current_channel: DEFAULT_CHANNEL },
  };
  const profiles = {
    llm: { [DEFAULT_CHANNEL]: llmCfg({ context_limit: 32000 }), 备用: llmCfg({ model: "MODEL_B", current_channel: "备用" }) },
    status: { [DEFAULT_CHANNEL]: { ...api.status } },
    rag: { [DEFAULT_CHANNEL]: { ...api.rag } },
    rerank: { [DEFAULT_CHANNEL]: { ...api.rerank } },
  };
  const before = JSON.stringify({ api, profiles });
  const values = normalizeApiCard("llm", { ...llmCfg(), temperature: "0", model: "MODEL_NEW" }).config;
  const next = buildApiSave(api, profiles, { llm: { channel: DEFAULT_CHANNEL, values } });

  // 传入的对象不被改动
  assert.equal(JSON.stringify({ api, profiles }), before);
  // 总结模型:温度 0 存下了,模型换了,在用的连接和仓库里那套一致
  assert.equal(next.api.llm.temperature, 0);
  assert.equal(next.api.llm.model, "MODEL_NEW");
  assert.equal(next.api.llm.current_channel, DEFAULT_CHANNEL);
  assert.deepEqual(next.profiles.llm[DEFAULT_CHANNEL], next.api.llm);
  // 别的连接原样
  assert.equal(next.profiles.llm.备用.model, "MODEL_B");
  // 别的类型的值原样(只是清掉了没人读的旧字段)
  assert.equal(next.api.status.model, "MODEL_S");
  assert.equal(next.api.status.temperature, 0.5);
  assert.equal(next.api.rag.model, "E");
  assert.equal(next.api.rerank.timeout, 15);
  for (const t of API_TYPES) {
    for (const k of DEAD_API_KEYS) {
      assert.ok(!(k in next.api[t]), `api.${t}.${k} 应该被清掉`);
      for (const p of Object.values(next.profiles[t])) assert.ok(!(k in p), `api_profiles.${t}.*.${k} 应该被清掉`);
    }
  }
});

test("buildApiSave:换到别的连接时,原来在用的那套在仓库里没有存档就先存进去", () => {
  const api = { llm: llmCfg({ model: "MODEL_OLD" }) };
  const profiles = { llm: { [DEFAULT_CHANNEL]: {} } }; // 旧存档:仓库里是空对象
  const values = normalizeApiCard("llm", llmCfg({ model: "MODEL_NEW" })).config;
  const next = buildApiSave(api, profiles, { llm: { channel: "新连接", values } });
  assert.equal(next.api.llm.current_channel, "新连接");
  assert.equal(next.api.llm.model, "MODEL_NEW");
  assert.equal(next.profiles.llm.新连接.model, "MODEL_NEW");
  assert.equal(next.profiles.llm[DEFAULT_CHANNEL].model, "MODEL_OLD");
});

test("channelValues / listChannels:切到没存模型的连接,模型是空的;在用的那套以当前配置为准(毛病 14)", () => {
  const cfg = llmCfg({ model: "MODEL_A" });
  const profiles = { [DEFAULT_CHANNEL]: {}, 空连接: { url: "https://example.invalid/v1", key: "K2" } };
  // 在用的那套:即使仓库里是空对象,也取当前配置
  assert.equal(channelValues(cfg, profiles, DEFAULT_CHANNEL).model, "MODEL_A");
  // 没存模型的连接:载入后模型框是空的,不沿用上一套
  const v = normalizeApiCard("llm", channelValues(cfg, profiles, "空连接")).config;
  assert.equal(v.model, "");
  assert.equal(v.key, "K2");
  // 仓库里没有的名字:空对象
  assert.deepEqual(channelValues(cfg, profiles, "不存在"), {});
  // 下拉:已存的 + 新建还没保存的
  assert.deepEqual(listChannels(cfg, profiles, "草稿"), [DEFAULT_CHANNEL, "空连接", "草稿"]);
  // 在用的连接不在仓库里时也列出来
  assert.deepEqual(listChannels(llmCfg({ current_channel: "旧名" }), { 甲: {} }), ["旧名", "甲"]);
});

test("mergeModelOptions:获取模型列表不替你换模型(毛病 14)", () => {
  // 现在选的在列表里:不变
  let r = mergeModelOptions(["m1", "m2", "MODEL_A"], "MODEL_A");
  assert.equal(r.selected, "MODEL_A");
  assert.deepEqual(r.options.map((o) => o.value), ["m1", "m2", "MODEL_A"]);
  // 现在选的不在列表里:留着,放最前面
  r = mergeModelOptions(["m1", "m2"], "MODEL_X");
  assert.equal(r.selected, "MODEL_X");
  assert.equal(r.options[0].value, "MODEL_X");
  // 还没选:停在"请选一个",不自动选第一个
  r = mergeModelOptions(["m1", "m2", "m1", ""], "");
  assert.equal(r.selected, "");
  assert.deepEqual(r.options.map((o) => o.value), ["", "m1", "m2"]);
});

test("planDeleteChannel:至少留一套;删别的连接时在用的不变;删在用的那套改用剩下的第一套", () => {
  const cfg = llmCfg();
  assert.deepEqual(planDeleteChannel(cfg, { [DEFAULT_CHANNEL]: {} }, DEFAULT_CHANNEL), { ok: false, reason: "last" });
  assert.equal(planDeleteChannel(cfg, { [DEFAULT_CHANNEL]: {} }, "没有这套").reason, "missing");

  const profiles = { [DEFAULT_CHANNEL]: llmCfg(), 备用: llmCfg({ model: "MODEL_B", current_channel: "备用", top_k: 3 }) };
  const a = planDeleteChannel(cfg, profiles, "备用");
  assert.equal(a.ok, true);
  assert.equal(a.api, null);
  assert.deepEqual(Object.keys(a.profiles), [DEFAULT_CHANNEL]);
  assert.ok("备用" in profiles, "传入的仓库不被改动");

  const b = planDeleteChannel(cfg, profiles, DEFAULT_CHANNEL);
  assert.equal(b.ok, true);
  assert.equal(b.active, "备用");
  assert.equal(b.api.model, "MODEL_B");
  assert.equal(b.api.current_channel, "备用");
  assert.ok(!("top_k" in b.api));
});

test("checkChannelName:留空作罢、重名、太长、保留字", () => {
  assert.deepEqual(checkChannelName("  ", []), { ok: false, reason: "" });
  assert.match(checkChannelName("甲", ["甲"]).reason, /已经有/);
  assert.match(checkChannelName("x".repeat(41), []).reason, /太长/);
  assert.equal(checkChannelName("__proto__", []).ok, false);
  assert.deepEqual(checkChannelName(" 备用线路 ", ["甲"]), { ok: true, name: "备用线路" });
});

test("redactSecret:整串密钥、网址里的 key= 参数、Bearer 令牌都换成 ***", () => {
  const key = "SECRET_KEY_123456";
  const s = redactSecret(`错误码 401: bad key ${key} at https://host.invalid/v1beta/models?key=${key}&alt=sse Bearer ${key}`, key);
  assert.ok(!s.includes(key));
  assert.match(s, /\?key=\*\*\*&alt=sse/);
  // 没传密钥时也会遮住 key= 参数
  assert.equal(redactSecret("https://h.invalid/x?key=AIzaXYZ"), "https://h.invalid/x?key=***");
  // 太短的"密钥"不做整串替换(免得把正常文字换掉)
  assert.equal(redactSecret("abc", "ab"), "abc");
});

test("默认设置里没有「上下文」和向量模型的 top_k / threshold", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
  const ext = {};
  globalThis.window = { SillyTavern: { getContext: () => ({ extensionSettings: ext }) } };
  try {
    const cfg = getGrudgeConfig();
    for (const t of API_TYPES) for (const k of DEAD_API_KEYS) assert.ok(!(k in cfg.api[t]), `默认 api.${t} 不该有 ${k}`);
    // 补缺的类型用的是默认值的副本:改它不会改到默认值
    delete ext.grudge_memory_system.api.rerank;
    const again = getGrudgeConfig();
    again.api.rerank.model = "CHANGED";
    delete ext.grudge_memory_system;
    assert.equal(getGrudgeConfig().api.rerank.model, "");
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved);
    else delete globalThis.window;
  }
});
