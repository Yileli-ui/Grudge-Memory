// 剧情总结页(2026-11-28 面板重做,代号 U)的用例:
//  一、scripts/summary_rules.js 的纯函数:数字设置(0 能存、超范围夹住)、自动批号跳过已有批次(毛病 9)、自动总结范围、
//      修改进度 / 手动总结 / 删一段时确认框里写的后果、按需关键词、导入总结提示词;
//  二、tests/harness/fake_st.mjs 假酒馆里跑真实的 summary_logic.js / worldbook_api.js:保存只改自己的键(毛病 1、27、55)、
//      旧聊天残留的单聊天自动总结开关(毛病 66)、批号冲突新旧格式都认(毛病 6)、回复读不出来 / 请求失败记诊断、
//      自动批号跳过已有批次、删一段并退进度(经他批准的行为改变)、预览和真正发送同一个拼法(毛病 73)、按需关键词(毛病 35)。
// 确认框 / 提示框走 kit 的测试钩子 globalThis.__gmAutoDialog。夹具文字一律用占位符。
// 运行:在扩展目录下 node --test tests/summary_page.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as R from "../scripts/summary_rules.js";

// ================================================================== 一、纯函数

test("数字设置:0 是合法值;空或非数字算没填;超出范围夹到范围内;小数四舍五入", () => {
  assert.deepEqual(R.clampInt("0", R.LIMITS.hide_skip_count), { value: 0, invalid: false, clamped: false });
  assert.deepEqual(R.clampInt("", R.LIMITS.hide_skip_count), { value: null, invalid: true, clamped: false });
  assert.deepEqual(R.clampInt("abc", R.LIMITS.trigger_interval), { value: null, invalid: true, clamped: false });
  assert.deepEqual(R.clampInt("3", R.LIMITS.trigger_interval), { value: 5, invalid: false, clamped: true }, "触发间隔最少 5 楼");
  assert.deepEqual(R.clampInt("0", R.LIMITS.trigger_interval), { value: 5, invalid: false, clamped: true }, "0 不再被换成 30");
  assert.deepEqual(R.clampInt("12.6", R.LIMITS.trigger_interval), { value: 13, invalid: false, clamped: true });
  assert.deepEqual(R.clampInt("40", R.LIMITS.trigger_interval), { value: 40, invalid: false, clamped: false });
  assert.equal(R.clampInt("99999", R.LIMITS.max_chars).value, R.LIMITS.max_chars.max);
});

test("自动批号:从已写到的批号 + 1 起,跳过世界书里已经有的批号(不再覆盖同号旧批)", () => {
  assert.equal(R.pickAutoBatchIndex(5, new Set([1, 2, 3, 4, 5])), 6);
  assert.equal(R.pickAutoBatchIndex(2, new Set([1, 2, 3, 4, 7])), 5, "进度被改小时跳过已有的 3、4");
  assert.equal(R.pickAutoBatchIndex(0, []), 1);
  assert.equal(R.pickAutoBatchIndex(-3, [1]), 2, "负数从 1 起");
  assert.equal(R.pickAutoBatchIndex(undefined, [1, 2]), 3);
});

test("自动总结的范围:楼数不够等着;末楼是你的发言退一楼;末楼是 AI 回复要等下一楼;吸附场景断点;读不到目标楼不总结", () => {
  const userAt = (ids) => (id) => ids.includes(id);
  assert.deepEqual(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 15, isUserFloor: userAt([]) }), { state: "not_yet", start: 10, end: 15, target: 19, need: 4 });
  assert.deepEqual(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 25, isUserFloor: userAt([19]) }), { state: "ok", start: 10, end: 18, target: 19 });
  assert.deepEqual(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 19, isUserFloor: userAt([]) }), { state: "wait_next", start: 10, end: 19, target: 19, need: 1 });
  assert.deepEqual(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 20, isUserFloor: userAt([]) }), { state: "ok", start: 10, end: 19, target: 19 });
  assert.equal(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 25, isUserFloor: userAt([]), snap: () => 17 }).end, 17);
  assert.equal(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 25, isUserFloor: () => null }).state, "unreadable");
  assert.equal(R.computeAutoRange({ lastId: -1, interval: 10, latestId: -1, isUserFloor: userAt([]) }).state, "empty");
  assert.equal(R.computeAutoRange({ lastId: 9, interval: 10, latestId: 25, isUserFloor: userAt([]), snap: () => 5 }).state, "invalid");
  assert.equal(R.computeAutoRange({ lastId: 9, interval: 0, latestId: 25, isUserFloor: userAt([]) }).state, "invalid");
});

test("下一批读数与打开自动总结时欠几批", () => {
  assert.deepEqual(R.describeNextBatch({ chatOpen: true, lastId: 9, latestId: 15, interval: 10, autoRun: true }), { v: "第 19 楼", small: "还差 4 楼" });
  assert.match(R.describeNextBatch({ chatOpen: true, lastId: 9, latestId: 30, interval: 10, autoRun: false }).small, /后台自动总结关着/);
  assert.equal(R.describeNextBatch({ chatOpen: false }).small, "没有打开聊天");
  assert.deepEqual(R.estimatePendingBatches(9, 35, 10), { count: 2, from: 10, to: 29 });
  assert.deepEqual(R.estimatePendingBatches(9, 15, 10), { count: 0 });
});

// 一本世界书里的总结段(history 项)
const sl = (b, s, rs, re, extra = {}) => ({ unique_id: `${b}_${s}`, batch_id: b, slice_id: s, range_start: rs, range_end: re, anchor_start: { h: "x" }, anchor_end: { h: "y" }, source_file: "CHAT_S", ...extra });
const manualSl = (b, s) => ({ unique_id: `${b}_${s}`, batch_id: b, slice_id: s, range_start: 0, range_end: 0, source_file: "CHAT_S" });

test("手工补的总结:新写的带 manual;以前补的按 0-0 且没有首尾楼指纹认;总结第 0 楼的真批次不算手工", () => {
  assert.equal(R.isManualSlice({ manual: true, range_start: 3, range_end: 8 }), true);
  assert.equal(R.isManualSlice(manualSl(3, 1)), true);
  assert.equal(R.isManualSlice(sl(1, 1, 0, 0)), false, "带指纹的 0-0 是真总结了第 0 楼");
  assert.equal(R.isManualSlice({ index: 4 }), false, "旧数据没有楼层字段");
  assert.equal(R.sliceLabel(sl(6, 2, 1, 2)), "第 6 批第 2 段");
  assert.equal(R.sliceLabel({ index: 4 }), "第 4 批");
  const b = R.batchSummary([sl(5, 1, 10, 19), sl(5, 2, 10, 19), manualSl(5, 3)], 5);
  assert.deepEqual(b, { batchId: 5, exists: true, count: 3, manualCount: 1, start: 10, end: 19 });
  assert.deepEqual(R.batchSummary([manualSl(7, 1)], 7).start, null, "只有手工段的批次没有楼层,不能重新生成");
});

test("修改进度的后果(毛病 9):往前改写明跳过;往回改且后面还有批次写明会被改回;只改批号写明下一批跳过已有批号", () => {
  const slices = [sl(1, 1, 0, 9), sl(2, 1, 10, 19), sl(3, 1, 20, 29)];
  const taken = new Set([1, 2, 3]);
  const fwd = R.describeProgressEdit({ oldId: 29, oldIdx: 3, newId: 40, newIdx: 3, latestId: 60, slices, takenIds: taken });
  assert.equal(fwd.changed, true);
  assert.ok(fwd.items.some((x) => x.includes("第 30–40 楼会被跳过")), fwd.items.join("|"));
  const back = R.describeProgressEdit({ oldId: 29, oldIdx: 3, newId: 9, newIdx: 1, latestId: 60, slices, takenIds: taken });
  assert.equal(back.alignHidden, false);
  assert.ok(back.items.some((x) => x.includes("会把进度改回第 29 楼") && x.includes("第 2、3 批")), back.items.join("|"));
  assert.ok(back.items.some((x) => x.includes("第 2 批已经存在") && x.includes("第 4 批")), "下一批不会覆盖第 2 批");
  const clean = R.describeProgressEdit({ oldId: 39, oldIdx: 3, newId: 29, newIdx: 3, latestId: 60, slices, takenIds: taken });
  assert.equal(clean.alignHidden, true, "后面没有更靠后的批次:往回改要解除隐藏");
  assert.ok(clean.items.some((x) => x.includes("第 30–39 楼会重新总结")));
  assert.equal(R.describeProgressEdit({ oldId: 29, oldIdx: 3, newId: 29, newIdx: 3, slices, takenIds: taken }).changed, false);
  assert.equal(R.describeProgressEdit({ oldId: 29, oldIdx: 3, newId: -2, newIdx: 3, slices, takenIds: taken }).errors.length, 1);
});

test("手动总结的确认内容:新格式批号已存在写明整批覆盖(毛病 6);楼层重叠、跳过、已封卷都写明;留空批号取下一个空着的", () => {
  const slices = [sl(1, 1, 0, 9), sl(2, 1, 10, 19), sl(2, 2, 10, 19), manualSl(3, 1)];
  const base = { lastId: 19, lastIdx: 2, latestId: 40, keep: 5, volSize: 2, lastSealed: 1, slices, takenIds: new Set([1, 2, 3]) };
  const over = R.describeManualRun({ ...base, start: 10, end: 19, idx: 2, idxGiven: true });
  assert.deepEqual(over.errors, []);
  assert.ok(over.items.some((x) => x.includes("第 2 批已经存在") && x.includes("共 2 段") && x.includes("整批覆盖")), over.items.join("|"));
  assert.ok(over.items.some((x) => x.includes("已封存的第 1 卷")), "第 2 批在第 1 卷里");
  const auto = R.describeManualRun({ ...base, start: 25, end: 30, idxGiven: false });
  assert.equal(auto.idx, 4, "留空批号跳过手工写的第 3 批");
  assert.ok(auto.items.some((x) => x.includes("第 20–24 楼会被跳过")));
  assert.ok(auto.items.some((x) => x.includes("进度推到第 30 楼")));
  const dup = R.describeManualRun({ ...base, start: 5, end: 12, idx: 9, idxGiven: true });
  assert.ok(dup.items.some((x) => x.includes("已经总结过") && x.includes("第 1、2 批")));
  assert.ok(R.describeManualRun({ ...base, start: 12, end: 5 }).errors.length);
  assert.ok(R.describeManualRun({ ...base, start: 1, end: 99 }).errors.some((x) => x.includes("第 99 楼还不存在")));
});

test("删一段时能不能顺便退进度:最后一批能退(退到这一批之前);后面还有批次、手工补的、在进度之后都不能退", () => {
  const slices = [sl(1, 1, 0, 9), sl(2, 1, 10, 19), sl(2, 2, 10, 19), manualSl(5, 1)];
  const last = R.planSummaryDelete({ batchId: 2, slices, lastId: 19 });
  assert.equal(last.canRewind, true);
  assert.deepEqual(last.rewindTo, { id: 9, idx: 1 });
  assert.equal(last.onlySlice, false);
  const earlier = R.planSummaryDelete({ batchId: 1, slices, lastId: 19 });
  assert.equal(earlier.canRewind, false);
  assert.equal(earlier.reason, "later");
  assert.deepEqual(earlier.laterBatches, [2]);
  assert.equal(earlier.laterEnd, 19);
  assert.equal(R.planSummaryDelete({ batchId: 5, slices, lastId: 19 }).reason, "manual");
  assert.equal(R.planSummaryDelete({ batchId: 2, slices, lastId: 5 }).reason, "ahead");
});

test("按需注入的关键词(毛病 35):逗号、顿号、换行都能分;去空去重;没填时用原来写死的", () => {
  assert.deepEqual(R.parseSelectiveKeys("雨夜, 旧约\n钥匙，雨夜、 灯"), ["雨夜", "旧约", "钥匙", "灯"]);
  assert.deepEqual(R.parseSelectiveKeys(""), []);
  assert.deepEqual(R.entryKeysFor("selective", "甲,乙", ["DEF"]), ["甲", "乙"]);
  assert.deepEqual(R.entryKeysFor("selective", " ", ["DEF"]), ["DEF"]);
  assert.deepEqual(R.entryKeysFor("constant", "甲", ["DEF"]), ["DEF"]);
});

test("导入总结提示词:只认数组;非对象跳过;没有「要总结的剧情」时补在末尾;报出缺的特殊条目", () => {
  assert.ok(R.normalizeImportedPrompts({}).error);
  const n = R.normalizeImportedPrompts([{ role: "system", title: "T", content: "C" }, 3, null, { role: "weird", content: 7 }]);
  assert.equal(n.dropped, 2);
  assert.equal(n.addedContext, true);
  assert.deepEqual(n.items.at(-1), { role: "user", content: "{{context}}" });
  assert.deepEqual(n.items[1], { role: "system", content: "7" });
  assert.deepEqual(n.missingSpecial, ["char_info", "user_info", "prev_summaries"]);
  const ok = R.normalizeImportedPrompts([{ type: "char_info", role: "system", enabled: false }, { role: "user", content: "看:{{context}}" }]);
  assert.equal(ok.addedContext, false);
  assert.equal(ok.items[0].enabled, false, "特殊条目原样留着");
  assert.equal(R.isContextItem({ role: "user", content: "{{context}}" }), true);
  assert.equal(R.isContextItem({ type: "char_info", content: "{{context}}" }), false);
});

// ================================================================== 二、假酒馆里跑真实模块

const { installFakeSt, aiFloor, userFloor } = await import("./harness/fake_st.mjs");
const env = await installFakeSt({ chatId: "CHAT_S", captureConsole: true });
console.groupCollapsed = () => {};
let metaSaves = 0;
env.ctx.chatMetadata = {};
env.ctx.saveMetadata = async () => {
  metaSaves++;
};
// 假酒馆的 setChatMessages 只认正文;总结要隐藏 / 解除隐藏楼层,这里补上 is_hidden(ST 的隐藏 = is_system)
const origSet = env.TavernHelper.setChatMessages;
env.TavernHelper.setChatMessages = (list, opts) => {
  for (const it of list || []) if (it && it.is_hidden !== undefined && env.chat[it.message_id]) env.chat[it.message_id].is_system = !!it.is_hidden;
  return origSet(list, opts);
};
// 总结写完后的副作用(向量化、关键词库、卷与画像、图谱)在这里都关掉,只看总结本身
const root = env.extensionSettings.grudge_memory_system;
root.rag = { rag_enabled: false };
root.bm25 = { bm25_enabled: false };
root.reflection = { enabled: false };
root.graph = { enabled: false };

const dialogs = [];
let dialogAnswer = () => true;
globalThis.__gmAutoDialog = (info) => {
  dialogs.push(info);
  return dialogAnswer(info);
};

const SUM = await import("../scripts/summary_logic.js");
const WB = await import("../scripts/worldbook_api.js");

const CTX_ONLY = [{ role: "user", content: "{{context}}" }];
function baseSummarySettings(extra = {}) {
  root.summary = {
    trigger_interval: 10,
    hide_skip_count: 5,
    regex_strings: [],
    output_regex: [],
    skip_layer_zero: true,
    regex_skip_user: true,
    group_size: 10,
    auto_run: true,
    summary_messages: [{ type: "char_info", role: "system", enabled: false }, { type: "user_info", role: "system", enabled: false }, { type: "prev_summaries", role: "system", count: 0 }, ...CTX_ONLY],
    ...extra,
  };
}
// n 楼聊天:偶数楼是你的发言、奇数楼是 AI 回复
function floors(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(i % 2 === 0 ? userFloor({ mes: `USER_${i}` }) : aiFloor({ mes: `AI_${i}` }));
  return out;
}
function chapter(uid, history) {
  return {
    uid,
    name: "chapter_1",
    enabled: false,
    content: history.map((h) => `<${h.unique_id}>TEXT_${h.unique_id}</${h.unique_id}>`).join("\n\n"),
    extra: { createdBy: "grudge_summary", source_file: "CHAT_S", history },
  };
}
const book = () => env.worldbooks.get("BOOK_S");
const waitIdle = () => env.waitFor(() => !SUM.getIsSummarizing(), 5000);
const reply = (...summaries) => JSON.stringify({ summaries: summaries.map((s) => ({ summary: s })) });

test("保存总结设置只改给出的键:group_size 与不认识的键不动、0 能存、wrapper_template 不在缺省里(毛病 1、27、55)", async () => {
  baseSummarySettings({ group_size: 7, foo: "KEEP", wrapper_template: "OLD" });
  const r = await SUM.saveSummarySettings({ hide_skip_count: 0 });
  assert.equal(r.ok, true);
  const g = root.summary;
  assert.equal(g.hide_skip_count, 0);
  assert.equal(g.group_size, 7, "没界面的 group_size 不再被重置");
  assert.equal(g.foo, "KEEP");
  assert.equal(g.trigger_interval, 10);
  assert.equal(SUM.getSummarySettings().hide_skip_count, 0);
  assert.equal(SUM.cleanupLegacyGlobalSummaryKeys(), true);
  assert.ok(!Object.hasOwn(g, "wrapper_template"));
  assert.equal(SUM.cleanupLegacyGlobalSummaryKeys(), false);
  delete root.summary;
  const fresh = SUM.getSummarySettings();
  assert.ok(!Object.hasOwn(fresh, "wrapper_template"), "缺省设置里没有 wrapper_template");
  assert.equal(fresh.group_size, 10);
  // 旧版字符串写法的清洗规则读的时候转成对象(运行时以前会被静默跳过)
  baseSummarySettings({ regex_strings: ["<a>(.*?)</a>"] });
  assert.deepEqual(SUM.getSummarySettings().regex_strings, [{ regex: "<a>(.*?)</a>", type: "extract", enabled: true }]);
});

test("旧聊天残留的单聊天「后台自动总结」开关:不再盖过全局;打开聊天时只删这个键;「不发送你的发言」按聊天存(毛病 66、76)", async () => {
  baseSummarySettings({ auto_run: true });
  env.ctx.chatMetadata = { grudge_config: { auto_run: false, exclude_user: true, other: 1 } };
  const s = SUM.getSummarySettings();
  assert.equal(s.auto_run, true, "全局开着就是开着");
  assert.equal(s.exclude_user, true);
  const before = metaSaves;
  assert.equal(await SUM.cleanupLegacyChatAutoRun(), true);
  assert.deepEqual(env.ctx.chatMetadata.grudge_config, { exclude_user: true, other: 1 });
  assert.equal(metaSaves, before + 1);
  assert.equal(await SUM.cleanupLegacyChatAutoRun(), false);
  const r = await SUM.saveSummarySettings({ exclude_user: false });
  assert.deepEqual(r.savedLocal, ["exclude_user"]);
  assert.deepEqual(env.ctx.chatMetadata.grudge_config, { exclude_user: false, other: 1 });
  assert.equal(root.summary.auto_run, true, "存本聊天的设置不碰全局");
  env.ctx.chatMetadata = {};
});

test("批号冲突新旧两种编号都认(毛病 6);手动总结没确认过时先问,取消就不发请求", async () => {
  baseSummarySettings();
  env.resetChat(floors(25));
  env.ctx.chatMetadata = {};
  env.bindChatWorldbook("BOOK_S", [chapter(1, [sl(6, 1, 10, 19)]), { uid: 2, name: "chapter_old", content: "<4>OLD</4>", extra: { createdBy: "grudge_summary", source_file: "CHAT_S", history: [{ index: 4, range_start: 0, range_end: 9 }] } }]);
  const info = await WB.findBatchInfo(6);
  assert.deepEqual({ exists: info.exists, count: info.count, start: info.start, end: info.end }, { exists: true, count: 1, start: 10, end: 19 });
  assert.equal((await WB.findBatchInfo(4))?.exists, true, "旧数据按 index 认");
  assert.equal(await WB.findBatchInfo(9), null);
  dialogs.length = 0;
  dialogAnswer = () => false;
  const r = await env.hold(SUM.runSummarizationTask({ force: true, customRange: { start: 10, end: 19 }, manualIndex: 6 }));
  assert.equal(r.reason, "cancelled");
  assert.equal(dialogs[0]?.kind, "confirm");
  assert.match(dialogs[0].title, /第 6 批已经存在/);
  assert.equal(env.requests.length, 0, "取消了就不调模型");
  dialogAnswer = () => true;
  await waitIdle();
});

test("总结模型的回复读不出来:记诊断 summary_parse(带楼段范围、不带 key)、弹提示框、这一批不写、进度不动", async () => {
  baseSummarySettings();
  env.resetChat(floors(12));
  env.ctx.chatMetadata = {};
  env.bindChatWorldbook("BOOK_S", []);
  env.worldbooks.set("BOOK_S", []);
  dialogs.length = 0;
  env.replies.push('{"summaries":[{"summary":"被截断的回复');
  const r = await env.hold(SUM.runSummarizationTask({ force: true, customRange: { start: 0, end: 5 }, manualIndex: 1, confirmed: true }));
  assert.equal(r.reason, "error");
  const inc = env.incidents.find((x) => x.module === "summary_parse");
  assert.ok(inc, JSON.stringify(env.incidents));
  assert.equal(inc.extra.range_start, 0);
  assert.equal(inc.extra.range_end, 5);
  assert.equal(inc.extra.batch, 1);
  assert.equal(inc.channel, "llm");
  assert.match(inc.reason, /第 0–5 楼/);
  assert.ok(!JSON.stringify(inc).includes("test-dummy"), "诊断里不带 key");
  const alert = dialogs.find((d) => d.kind === "alert");
  assert.equal(alert?.title, "总结失败:模型的回复看不懂");
  assert.match(alert.html, /没有写进世界书/);
  assert.equal(book().length, 0, "这一批没写入");
  assert.equal(SUM.getLastSummarizedId(), -1, "进度没动");
  await waitIdle();
});

test("总结模型请求失败:记诊断 summary_request,右上角提示", async () => {
  baseSummarySettings();
  env.resetChat(floors(12));
  env.ctx.chatMetadata = {};
  env.bindChatWorldbook("BOOK_S", []);
  env.replies.push({ http: { status: 400, body: "BAD_REQUEST_BODY" } });
  const r = await env.hold(SUM.runSummarizationTask({ force: true, customRange: { start: 2, end: 7 }, manualIndex: 1, confirmed: true }));
  assert.equal(r.reason, "error");
  const inc = env.incidents.find((x) => x.module === "summary_request");
  assert.ok(inc, JSON.stringify(env.incidents));
  assert.equal(inc.extra.range_start, 2);
  assert.equal(inc.extra.range_end, 7);
  assert.equal(inc.extra.mode, "manual");
  assert.ok(env.toasts.some(([lv, m]) => lv === "error" && m.includes("总结出错")), JSON.stringify(env.toasts));
  assert.equal(env.incidents.filter((x) => x.module === "summary_parse").length, 0);
  await waitIdle();
});

test("自动总结的批号跳过世界书里已有的批次(毛病 9):进度记到第 2 批、手工写过第 3 批 → 新一批写成第 4 批", async () => {
  baseSummarySettings({ trigger_interval: 10, hide_skip_count: 5 });
  env.resetChat(floors(22));
  env.ctx.chatMetadata = { grudge_last_summarized_id: 9, grudge_last_summarized_index: 2 };
  env.bindChatWorldbook("BOOK_S", []);
  env.worldbooks.set("BOOK_S", [chapter(1, [sl(2, 1, 0, 9), { ...manualSl(3, 1), manual: true }])]);
  env.replies.push(reply("SUMMARY_NEW"));
  const r = await env.hold(SUM.runSummarizationTask({ force: false }));
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.batches, 1);
  const hist = book()[0].extra.history;
  const fresh = hist.filter((h) => h.batch_id === 4);
  assert.equal(fresh.length, 1, JSON.stringify(hist));
  assert.equal(fresh[0].range_start, 10);
  assert.equal(fresh[0].range_end, 19);
  assert.ok(hist.some((h) => h.batch_id === 3 && h.manual === true), "手工写的第 3 批原样留着");
  assert.ok(book()[0].content.includes("<4_1>SUMMARY_NEW</4_1>"));
  assert.equal(SUM.getLastSummarizedId(), 19);
  assert.equal(SUM.getLastSummarizedIndex(), 4);
  await waitIdle();
});

test("删一段:不退进度只删这一段;勾了退进度就整批删掉、进度退到这一批之前、解除这些楼的隐藏(经他批准)", async () => {
  baseSummarySettings({ hide_skip_count: 0 });
  env.resetChat(floors(25));
  for (let i = 0; i <= 19; i++) env.chat[i].is_system = true; // 第 0–19 楼已隐藏
  env.ctx.chatMetadata = { grudge_last_summarized_id: 19, grudge_last_summarized_index: 2 };
  env.bindChatWorldbook("BOOK_S", []);
  env.worldbooks.set("BOOK_S", [chapter(1, [sl(1, 1, 0, 9), sl(2, 1, 10, 19), sl(2, 2, 10, 19)])]);
  // 先删第 1 批第 1 段,不退进度
  let r = await SUM.deleteSummaryAndMaybeRewind({ wbName: "BOOK_S", entryUid: 1, uniqueId: "1_1", batchId: 1, rewind: false });
  assert.deepEqual(r, { ok: true, rewound: false });
  assert.equal(SUM.getLastSummarizedId(), 19, "不退进度");
  assert.ok(!book()[0].content.includes("<1_1>"));
  assert.equal(book()[0].extra.history.length, 2);
  // 再删第 2 批第 1 段并退进度:最后一批,能退到第 9 楼
  const { slices } = await WB.readSummarySlices({ chatId: "CHAT_S" });
  const plan = R.planSummaryDelete({ batchId: 2, slices, lastId: SUM.getLastSummarizedId() });
  assert.equal(plan.canRewind, true);
  r = await SUM.deleteSummaryAndMaybeRewind({ wbName: "BOOK_S", entryUid: 1, uniqueId: "2_1", batchId: 2, rewind: true, rewindTo: plan.rewindTo });
  assert.deepEqual(r, { ok: true, rewound: true });
  assert.equal(book()[0].extra.history.length, 0, "整批删掉(2_1、2_2)");
  assert.ok(!/<2_\d>/.test(book()[0].content));
  assert.equal(SUM.getLastSummarizedId(), 9);
  assert.equal(SUM.getLastSummarizedIndex(), 0, "前面没有别的真批次了");
  assert.equal(env.chat.slice(10, 20).some((m) => m.is_system), false, "第 10–19 楼解除隐藏");
  assert.equal(SUM.getIsSummarizing(), false, "删完立刻放开总结锁");
  // 退进度的参数不对时不动
  r = await SUM.deleteSummaryAndMaybeRewind({ wbName: "BOOK_S", entryUid: 1, uniqueId: "x", batchId: 9, rewind: true, rewindTo: null });
  assert.equal(r.reason, "bad_rewind");
});

test("预览和真正发送同一个拼法(毛病 73):自动加的检索文风要求在列表里,合并后的消息和发出去的一模一样", async () => {
  baseSummarySettings({
    summary_messages: [
      { type: "char_info", role: "system", enabled: false },
      { type: "user_info", role: "system", enabled: false },
      { type: "prev_summaries", role: "system", count: 0 },
      { role: "system", title: "要求", content: "REQ_{{user}}" },
      ...CTX_ONLY,
      { role: "user", content: "TAIL" },
    ],
  });
  env.resetChat(floors(6));
  env.ctx.chatMetadata = {};
  const ctxArr = SUM.processMessagesWithRegex(env.TavernHelper.getChatMessages("0-3"), SUM.getSummarySettings());
  assert.deepEqual(ctxArr.map((m) => m.id), [0, 1, 2, 3], "预览要的楼号");
  const segs = await SUM.buildSummaryPromptSegments(SUM.getSummarySettings(), ctxArr, 1, 3, 0, { rebind: false });
  assert.deepEqual(segs.map((s) => s.kind), ["normal", "style", "context", "normal"]);
  assert.equal(segs[0].label, "要求");
  assert.equal(segs[1].auto, true);
  env.replies.push("{}");
  await env.hold(SUM.requestSummaryFromAPI(SUM.getSummarySettings(), ctxArr, 1, 3, 0));
  const sent = env.requests.at(-1).messages.map((m) => ({ role: m.role, content: m.content }));
  assert.deepEqual(sent, SUM.mergeSummarySegments(segs));
  assert.ok(sent[0].content.startsWith(`REQ_${env.USER}`), "宏替换过");
  assert.ok(sent[0].content.includes("<retrieval_style>"), "相邻的系统段合并成一条");
});

test("按需注入的关键词写进条目的 strategy.keys(毛病 35):记忆检索、知识库、保存注入设置后的同步", async () => {
  env.ctx.chatMetadata = {};
  env.bindChatWorldbook("BOOK_S", []);
  env.worldbooks.set("BOOK_S", []);
  root.rag = { rag_enabled: false, injection_settings: { strategy: "selective", selective_keys: "雨夜, 旧约\n钥匙，雨夜", role: "user" } };
  await WB.updateRagEntry("CONTENT_1", root.rag.injection_settings);
  const rag = () => book().find((e) => e.name === "[GRUDGE_Chat_History_Container]");
  assert.equal(rag().strategy.type, "selective");
  assert.deepEqual(rag().strategy.keys, ["雨夜", "旧约", "钥匙"]);
  assert.deepEqual(rag().keys, ["雨夜", "旧约", "钥匙"]);
  assert.equal(rag().position.role, "user", "以什么身份插入写进 position.role");
  await WB.updateRagEntry("CONTENT_2", { strategy: "selective", selective_keys: "" });
  assert.deepEqual(rag().strategy.keys, ["RAG_CONTAINER"], "没填关键词时照旧用写死的");
  assert.equal(rag().content, "CONTENT_2");
  root.kb_settings = { knowledge_injection: { strategy: "selective", selective_keys: "设定A,设定B" } };
  await WB.updateKnowledgeEntry("KB_1");
  const kb = () => book().find((e) => e.name === "[GRUDGE_Knowledge_Container]");
  assert.deepEqual(kb().strategy.keys, ["设定A", "设定B"]);
  root.kb_settings.knowledge_injection.selective_keys = "设定C";
  root.rag.injection_settings.selective_keys = "钥匙";
  await WB.syncRagSettingsToWorldbook();
  assert.deepEqual(kb().strategy.keys, ["设定C"], "保存注入设置后不等下一轮生成就生效");
  assert.deepEqual(rag().strategy.keys, ["钥匙"]);
  root.kb_settings.knowledge_injection.selective_keys = "";
  await WB.updateKnowledgeEntry("KB_1");
  assert.deepEqual(kb().strategy.keys, ["rag_knowledge"], "知识库没填时用原来的 rag_knowledge");
  root.rag = { rag_enabled: false };
  delete root.kb_settings;
});

test("只读的地方不改世界书绑定(毛病 77):本聊天没绑、有同名世界书时 rebind:false 只拿来读;缺省绑回并提示一次", async () => {
  env.ctx.chatId = "CHAT_S";
  env.worldbooks.set("CHAT_S", [chapter(1, [sl(1, 1, 0, 9)])]);
  env.bindChatWorldbook(null);
  assert.equal(await WB.safeGetChatWorldbookName({ rebind: false }), "CHAT_S");
  assert.equal(env.TavernHelper.getChatWorldbookName("current"), null, "没有绑上");
  const r = await WB.readSummarySlices({ chatId: "CHAT_S" });
  assert.equal(r.bound, false);
  assert.equal(r.slices.length, 1);
  assert.equal(env.TavernHelper.getChatWorldbookName("current"), null);
  assert.equal(await WB.safeGetChatWorldbookName(), "CHAT_S");
  assert.equal(env.TavernHelper.getChatWorldbookName("current"), "CHAT_S", "后台流程照旧绑回");
  env.bindChatWorldbook("BOOK_S");
});

test("手工补的总结带 manual 标记,不算进度(世界书进度同步跳过它)", async () => {
  env.ctx.chatMetadata = {};
  env.bindChatWorldbook("BOOK_S", []);
  env.worldbooks.set("BOOK_S", []);
  await WB.addSingleSummaryItem("3_1", 3, 1, "MANUAL_TEXT", ["T"], 10);
  const h = book()[0].extra.history[0];
  assert.equal(h.manual, true);
  assert.equal(await WB.getLatestSummaryInfo("CHAT_S"), null, "只有手工段时没有进度可同步");
  assert.deepEqual([...(await WB.getTakenBatchIds())], [3]);
});
