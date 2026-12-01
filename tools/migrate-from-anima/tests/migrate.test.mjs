// 迁移脚本单元测试:node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  isBrandAt,
  hasBrand,
  replaceBrand,
  migrateMacros,
  migrateChatHeader,
  migrateMessage,
  migrateWorld,
  migrateCardJson,
  migrateSettings,
  migratePreset,
  findBrand,
} from "../lib.mjs";
import { readTextChunks, writeTextChunks, decodeCard, encodeCard, parseChunks } from "../png.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATE = path.join(HERE, "..", "migrate.mjs");
const RESTORE = path.join(HERE, "..", "restore.mjs");

test("品牌判定:animation/animal 不算,anima_data/ANIMA_/Anima 算", () => {
  assert.equal(hasBrand("requestAnimationFrame"), false);
  assert.equal(hasBrand("animation: fade 1s"), false);
  assert.equal(hasBrand("an animal"), false);
  assert.equal(hasBrand("ANIMATION"), false);
  assert.equal(hasBrand("anima_data"), true);
  assert.equal(hasBrand("{{ANIMA_STATUS::3}}"), true);
  assert.equal(hasBrand("Anima 状态"), true);
  assert.equal(hasBrand("animaTemplate"), true);
  assert.equal(isBrandAt("xanima-btn", 1), true);
});

test("replaceBrand 大小写跟随", () => {
  assert.equal(replaceBrand("anima_data"), "grudge_data");
  assert.equal(replaceBrand("Anima_RAG_Interceptor"), "Grudge_RAG_Interceptor");
  assert.equal(replaceBrand("[ANIMA_Memory_Graph]"), "[GRUDGE_Memory_Graph]");
  assert.equal(replaceBrand("vf-anima animation"), "vf-grudge animation");
});

test("宏:状态宏、底座宏带路径、变量宏;别的不碰", () => {
  const r = migrateMacros("正文\n\n{{ANIMA_STATUS::12}} 和 {{ANIMA_BASE_STATUS}} {{ANIMA_BASE_STATUS::近期目标}} {{get_message_variable::anima_data.世界.时间}} anima 原文");
  assert.equal(r.value, "正文\n\n{{GRUDGE_STATUS::12}} 和 {{GRUDGE_BASE_STATUS}} {{GRUDGE_BASE_STATUS::近期目标}} {{get_message_variable::grudge_data.世界.时间}} anima 原文");
  assert.equal(r.n, 4);
  assert.equal(migrateMacros("没有宏").n, 0);
});

test("聊天头:元数据键改名,位置不变,别的键不动", () => {
  const head = { user_name: "u", chat_metadata: { integrity: "x", anima_last_summarized_id: 5, foo: 1, anima_narrative_time: "t" } };
  const stats = {};
  const out = migrateChatHeader(head, stats, []);
  assert.deepEqual(Object.keys(out.chat_metadata), ["integrity", "grudge_last_summarized_id", "foo", "grudge_narrative_time"]);
  assert.equal(out.chat_metadata.grudge_last_summarized_id, 5);
  assert.equal(stats["聊天元数据键"], 2);
  assert.equal(head.chat_metadata.anima_last_summarized_id, 5, "原对象不被改");
});

test("聊天头:新旧同时在时保留新键、记冲突", () => {
  const conflicts = [];
  const out = migrateChatHeader({ chat_metadata: { anima_portrait_dirty: true, grudge_portrait_dirty: false } }, {}, conflicts);
  assert.deepEqual(out.chat_metadata, { grudge_portrait_dirty: false });
  assert.equal(conflicts.length, 1);
});

test("楼层:每个 swipe 的变量、正文与 swipes 里的宏、别的插件字段里抄的正文", () => {
  const msg = {
    mes: "a\n\n{{ANIMA_STATUS::2}}",
    swipes: ["a\n\n{{ANIMA_STATUS::2}}", "b\n\n{{ANIMA_STATUS::2}}"],
    variables: [{ anima_data: { 世界: { 时间: "x" } }, anima_brief: { text: "概览" }, other: 1 }, { anima_seed: { floor_uid: "u" } }],
    extra: { reasoning: "思考里提到 anima 这个词" },
    _phone_lastContentHash: "开始\n\n{{ANIMA_STATUS::0}}",
  };
  const stats = {};
  const out = migrateMessage(msg, stats, []);
  assert.equal(out.mes, "a\n\n{{GRUDGE_STATUS::2}}");
  assert.deepEqual(out.swipes, ["a\n\n{{GRUDGE_STATUS::2}}", "b\n\n{{GRUDGE_STATUS::2}}"]);
  assert.deepEqual(Object.keys(out.variables[0]), ["grudge_data", "grudge_brief", "other"]);
  assert.deepEqual(out.variables[0].grudge_data, { 世界: { 时间: "x" } });
  assert.deepEqual(out.variables[1], { grudge_seed: { floor_uid: "u" } });
  assert.equal(out.extra.reasoning, "思考里提到 anima 这个词", "用户/模型正文里的普通词不碰");
  assert.equal(out._phone_lastContentHash, "开始\n\n{{GRUDGE_STATUS::0}}");
  assert.equal(stats["楼层变量键"], 3);
  assert.equal(stats["正文里的宏"], 4);
});

test("楼层:没有记恶内容时返回同一个对象(不重写这一行)", () => {
  const msg = { mes: "普通回复", variables: [{ x: 1 }] };
  assert.equal(migrateMessage(msg, {}, []), msg);
});

test("世界书:createdBy、条目名、关键词、批次锚点里的宏;用户条目不碰", () => {
  const w = {
    entries: {
      0: { uid: 0, comment: "[ANIMA_Memory_Graph]", content: "图谱", extra: { createdBy: "anima_graph" } },
      1: { uid: 1, comment: "chapter_1", content: "切片", extra: { createdBy: "anima_summary", history: [{ anchor_end: { t: "x\n\n{{ANIMA_STATUS::8}}", h: "y" } }] } },
      2: { uid: 2, comment: "ANIMA_Volume_1", content: "卷", extra: { createdBy: "anima_volume" } },
      3: { uid: 3, comment: "用户写的 Anima 设定", content: "一个叫 Anima 的角色", key: ["Anima"] },
      4: { uid: 4, comment: "[anima_status]", content: "{{ANIMA_BASE_STATUS}}", key: ["[anima_status]"] },
    },
  };
  const stats = {};
  const out = migrateWorld(w, stats);
  assert.equal(out.entries[0].comment, "[GRUDGE_Memory_Graph]");
  assert.equal(out.entries[0].extra.createdBy, "grudge_graph");
  assert.equal(out.entries[1].extra.createdBy, "grudge_summary");
  assert.equal(out.entries[1].extra.history[0].anchor_end.t, "x\n\n{{GRUDGE_STATUS::8}}");
  assert.equal(out.entries[2].comment, "GRUDGE_Volume_1");
  assert.deepEqual(out.entries[3], w.entries[3], "用户自己的条目原样");
  assert.equal(out.entries[4].comment, "[grudge_status]");
  assert.equal(out.entries[4].content, "{{GRUDGE_BASE_STATUS}}");
  assert.deepEqual(out.entries[4].key, ["[grudge_status]"]);
  assert.equal(stats["世界书条目 createdBy"], 3);
});

test("角色卡:扩展字段改名,记恶配置里的 class 与嵌套键也改,别的扩展不碰", () => {
  const card = {
    spec: "chara_card_v2",
    data: {
      name: "卡",
      description: "Anima 这个词出现在卡的描述里",
      extensions: {
        world: "书",
        anima_prompt_config: { prompts: [{ content: "看 anima_data" }] },
        anima_beautify_template: { template: '<details class="vf-anima"><style>.vf-anima{animation:x 1s}</style>' },
        anima_v6_backup: { "20261001": { keys: { anima_prompt_config: {}, anima_status_pipeline: "v6" } } },
        other_ext: { anima: "别的插件的值" },
      },
    },
  };
  const stats = {};
  const out = migrateCardJson(card, stats, []);
  const ext = out.data.extensions;
  assert.deepEqual(Object.keys(ext), ["world", "grudge_prompt_config", "grudge_beautify_template", "grudge_v6_backup", "other_ext"]);
  assert.equal(ext.grudge_prompt_config.prompts[0].content, "看 grudge_data");
  assert.equal(ext.grudge_beautify_template.template, '<details class="vf-grudge"><style>.vf-grudge{animation:x 1s}</style>');
  assert.deepEqual(Object.keys(ext.grudge_v6_backup["20261001"].keys), ["grudge_prompt_config", "grudge_status_pipeline"]);
  assert.deepEqual(ext.other_ext, { anima: "别的插件的值" });
  assert.equal(out.data.description, card.data.description);
});

test("settings:记恶设置块改名、状态宏隐藏正则、菜单顺序键、当前预设副本;构画的键不动", () => {
  const st = {
    extension_settings: {
      regex: [{ scriptName: "记恶状态宏隐藏", findRegex: "\\s*\\{\\{ANIMA_(STATUS::\\d+|BASE_STATUS(?:::[^}]+)?)\\}\\}" }, { scriptName: "别的", findRegex: "anima" }],
      anima_memory_system: { status: { injection_settings: { template: "x {{ANIMA_BASE_STATUS}}" }, beautify_settings: { template: '<div class="vf-anima">' } } },
      "schedule-planner": { useAnima: false, animaRecallCount: 20 },
      menu_cleaner3: { order: { extensionsMenu: { "#anima-wand-btn": 17, "#other": 3 } }, nativeOrder: { extensionsMenu: { "#anima-wand-btn": 17 } } },
    },
    oai_settings: { prompts: [{ name: "记恶状态", content: "{{ANIMA_BASE_STATUS}}" }] },
  };
  const stats = {}, conflicts = [];
  const out = migrateSettings(st, stats, conflicts);
  const es = out.extension_settings;
  assert.ok(!("anima_memory_system" in es));
  assert.equal(es.grudge_memory_system.status.injection_settings.template, "x {{GRUDGE_BASE_STATUS}}");
  assert.equal(es.grudge_memory_system.status.beautify_settings.template, '<div class="vf-grudge">');
  assert.equal(es.regex[0].findRegex, "\\s*\\{\\{GRUDGE_(STATUS::\\d+|BASE_STATUS(?:::[^}]+)?)\\}\\}");
  assert.equal(es.regex[1].findRegex, "anima", "别的正则不碰");
  assert.deepEqual(es["schedule-planner"], { useAnima: false, animaRecallCount: 20 });
  assert.deepEqual(es.menu_cleaner3.order.extensionsMenu, { "#grudge-wand-btn": 17, "#other": 3 });
  assert.deepEqual(es.menu_cleaner3.nativeOrder.extensionsMenu, { "#grudge-wand-btn": 17 });
  assert.equal(out.oai_settings.prompts[0].content, "{{GRUDGE_BASE_STATUS}}");
  assert.equal(conflicts.length, 0);
  const left = findBrand(out).map((x) => x.path);
  assert.deepEqual(left.filter((p) => !p.includes("schedule-planner") && !p.includes("regex[1]")), []);
});

test("settings:品牌化以前的旧正则名 Anima Status Hider 改成「记恶状态宏隐藏」", () => {
  const st = { extension_settings: { regex: [{ scriptName: "Anima Status Hider", findRegex: "\\s*\\{\\{ANIMA_(STATUS::\\d+)\\}\\}" }] } };
  const out = migrateSettings(st, {}, []);
  assert.equal(out.extension_settings.regex[0].scriptName, "记恶状态宏隐藏");
  assert.equal(out.extension_settings.regex[0].findRegex, "\\s*\\{\\{GRUDGE_(STATUS::\\d+)\\}\\}");
});

test("settings:新旧两块都在时默认致命、--settings-conflict 可选", () => {
  const st = { extension_settings: { anima_memory_system: { a: 1 }, grudge_memory_system: { a: 2 } } };
  const c1 = [];
  const o1 = migrateSettings(st, {}, c1);
  assert.ok(c1[0].startsWith("!致命"));
  assert.deepEqual(o1.extension_settings, st.extension_settings);
  const o2 = migrateSettings(st, {}, [], { settingsConflict: "old" });
  assert.deepEqual(o2.extension_settings, { grudge_memory_system: { a: 1 } });
  const o3 = migrateSettings(st, {}, [], { settingsConflict: "new" });
  assert.deepEqual(o3.extension_settings, { grudge_memory_system: { a: 2 } });
});

test("预设:只改宏;条目名改不改由开关定", () => {
  const p = { prompts: [{ name: "Anima 状态", content: "<s>\n{{ANIMA_BASE_STATUS}}\n</s>" }, { name: "别的", content: "无" }] };
  const o1 = migratePreset(p, {});
  assert.equal(o1.prompts[0].content, "<s>\n{{GRUDGE_BASE_STATUS}}\n</s>");
  assert.equal(o1.prompts[0].name, "Anima 状态");
  const o2 = migratePreset(p, {}, { renamePresetPromptName: true });
  assert.equal(o2.prompts[0].name, "记恶状态");
  assert.equal(o2.prompts[1], p.prompts[1]);
});

test("PNG:只换 chara/ccv3 两个文本块,其余字节不变,CRC 正确", () => {
  // 造一个最小 PNG:IHDR + tEXt chara + tEXt ccv3 + IDAT + IEND
  const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length); h.write(type, 4, "latin1"); const cb = Buffer.alloc(4); cb.writeUInt32BE(crc(Buffer.concat([Buffer.from(type, "latin1"), data]))); return Buffer.concat([h, data, cb]); };
  const card = { data: { name: "测试", extensions: { anima_prompt_config: { x: 1 } } } };
  const text = (k, obj) => Buffer.concat([Buffer.from(k, "latin1"), Buffer.from([0]), Buffer.from(encodeCard(obj), "latin1")]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    chunk("tEXt", text("chara", card)),
    chunk("tEXt", text("ccv3", card)),
    chunk("IDAT", Buffer.from([1, 2, 3])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const ch = readTextChunks(png);
  const migrated = migrateCardJson(decodeCard(ch.chara.text), {}, []);
  const out = writeTextChunks(png, { chara: encodeCard(migrated), ccv3: encodeCard(migrated) });
  const ch2 = readTextChunks(out);
  assert.deepEqual(decodeCard(ch2.chara.text).data.extensions, { grudge_prompt_config: { x: 1 } });
  assert.deepEqual(decodeCard(ch2.ccv3.text).data.extensions, { grudge_prompt_config: { x: 1 } });
  const types = parseChunks(out).map((c) => c.type);
  assert.deepEqual(types, ["IHDR", "tEXt", "tEXt", "IDAT", "IEND"]);
  for (const c of parseChunks(out)) assert.equal(c.crc, crc(Buffer.concat([Buffer.from(c.type, "latin1"), c.data])));
  assert.ok(parseChunks(out)[3].raw.equals(parseChunks(png)[3].raw), "IDAT 原样");
});

// ---------- 端到端:造一个假的用户数据目录,真改、再跑一次(幂等)、回滚 ----------
function makeFakeData(root) {
  const d = path.join(root, "default-user");
  fs.mkdirSync(path.join(d, "chats", "卡"), { recursive: true });
  fs.mkdirSync(path.join(d, "worlds"), { recursive: true });
  fs.mkdirSync(path.join(d, "characters"), { recursive: true });
  fs.mkdirSync(path.join(d, "OpenAI Settings"), { recursive: true });
  const settings = {
    extension_settings: {
      anima_memory_system: { summary: { trigger_interval: 10, hide_skip_count: 40 }, status: { injection_settings: { template: "{{ANIMA_BASE_STATUS}}" } } },
      regex: [{ scriptName: "记恶状态宏隐藏", findRegex: "\\s*\\{\\{ANIMA_(STATUS::\\d+|BASE_STATUS(?:::[^}]+)?)\\}\\}" }],
      "schedule-planner": { useAnima: false },
    },
    oai_settings: { prompts: [{ name: "记恶状态", content: "{{ANIMA_BASE_STATUS}}" }] },
  };
  fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify(settings, null, 4));
  const lines = [
    JSON.stringify({ user_name: "我", character_name: "卡", chat_metadata: { integrity: "i", anima_last_summarized_id: 9, anima_last_summarized_index: 9 } }),
    JSON.stringify({ name: "卡", is_user: false, mes: "开场\n\n{{ANIMA_STATUS::0}}", swipes: ["开场\n\n{{ANIMA_STATUS::0}}"], variables: [{ anima_data: { 世界: { 时间: "早" } } }] }),
    JSON.stringify({ name: "我", is_user: true, mes: "你好" }),
  ];
  fs.writeFileSync(path.join(d, "chats", "卡", "卡 - 1.jsonl"), lines.join("\n"));
  fs.writeFileSync(path.join(d, "chats", "卡", "无关.jsonl"), [JSON.stringify({ chat_metadata: { a: 1 } }), JSON.stringify({ mes: "x" })].join("\n"));
  fs.writeFileSync(path.join(d, "worlds", "卡 - 1.json"), JSON.stringify({ entries: { 0: { uid: 0, comment: "chapter_1", extra: { createdBy: "anima_summary" } } } }, null, 4));
  fs.writeFileSync(path.join(d, "OpenAI Settings", "预设.json"), JSON.stringify({ prompts: [{ name: "记恶状态", content: "{{ANIMA_BASE_STATUS}}" }] }, null, 4));
  return d;
}

test("端到端:空跑不写盘;真改后数据完整、余项为零;再跑一次零改动;回滚恢复原字节", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "grudge-mig-"));
  const d = makeFakeData(root);
  const backupRoot = path.join(root, "备份");
  const snap = (p) => fs.readFileSync(path.join(d, p));
  const before = { s: snap("settings.json"), c: snap(path.join("chats", "卡", "卡 - 1.jsonl")), w: snap(path.join("worlds", "卡 - 1.json")), u: snap(path.join("chats", "卡", "无关.jsonl")) };

  const dry = execFileSync(process.execPath, [MIGRATE, "--data", d, "--label", "测试", "--backup-root", backupRoot], { encoding: "utf8" });
  assert.match(dry, /空跑/);
  assert.ok(snap("settings.json").equals(before.s), "空跑不改文件");

  const run = execFileSync(process.execPath, [MIGRATE, "--data", d, "--label", "测试", "--backup-root", backupRoot, "--apply"], { encoding: "utf8" });
  assert.match(run, /已写盘 4 个文件/);
  assert.match(run, /迁移后仍含 anima 字样的地方 0 处/);
  const st = JSON.parse(snap("settings.json"));
  assert.deepEqual(st.extension_settings.grudge_memory_system.summary, { trigger_interval: 10, hide_skip_count: 40 });
  const lines = snap(path.join("chats", "卡", "卡 - 1.jsonl")).toString().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].chat_metadata.grudge_last_summarized_id, 9);
  assert.deepEqual(lines[1].variables[0].grudge_data, { 世界: { 时间: "早" } });
  assert.equal(lines[1].mes, "开场\n\n{{GRUDGE_STATUS::0}}");
  assert.equal(snap(path.join("chats", "卡", "卡 - 1.jsonl")).toString().split("\n")[2], JSON.stringify({ name: "我", is_user: true, mes: "你好" }), "没改的行逐字不变");
  assert.ok(snap(path.join("chats", "卡", "无关.jsonl")).equals(before.u), "无关聊天不碰");

  const again = execFileSync(process.execPath, [MIGRATE, "--data", d, "--label", "测试", "--backup-root", backupRoot, "--apply"], { encoding: "utf8" });
  assert.match(again, /要改的文件 0 个/);
  assert.match(again, /没有要改的文件/);

  const bdir = fs.readdirSync(backupRoot).map((x) => path.join(backupRoot, x)).find((x) => fs.existsSync(path.join(x, "manifest.json")));
  const out = execFileSync(process.execPath, [RESTORE, "--from", bdir], { encoding: "utf8" });
  assert.match(out, /已放回 4 个文件/);
  assert.ok(snap("settings.json").equals(before.s));
  assert.ok(snap(path.join("chats", "卡", "卡 - 1.jsonl")).equals(before.c));
  assert.ok(snap(path.join("worlds", "卡 - 1.json")).equals(before.w));
  fs.rmSync(root, { recursive: true, force: true });
});
