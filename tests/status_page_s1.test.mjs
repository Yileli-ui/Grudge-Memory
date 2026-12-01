// 「状态追踪」页(S1,scripts/status.js、scripts/status_gc_ui.js)的用例,在假酒馆 + 假 DOM 里跑真实的按钮处理函数:
//  · 毛病 2:任何保存都只改自己负责的键,不拿打开页面时的旧副本整份写回全局
//  · 毛病 47、25:本卡设置(输出校验、旧版提示词、旧样式模板开关)先改在页面上,点「保存到本卡」才写卡,不写全局
//  · 毛病 11:旧版卡删除历史楼层的状态先确认
//  · 毛病 89:「立即同步本楼状态」先确认
//  · 毛病 85:注入「保存并应用」在没有世界书时如实提示
//  · 毛病 50:规则测试台脚本模式不通过时写出原因
//  · 毛病 46:新版卡校准不把「角色卡信息」等特殊条目当破限
//  · 毛病 67:再调 initStatusSettings 不重画整页,全局卡没保存的输入留着,本卡的卡片按卡重读
//  · 毛病 81、82、83、84:几处说明文字与实际行为一致
//  · 没有界面的旧设置第 16 条:新卡默认破限词改成明面输入框,标题暗门去掉
// 夹具文字一律用占位符。运行:在扩展目录下 node --test tests/status_page_s1.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installFakeSt, aiFloor, userFloor } from "./harness/fake_st.mjs";
import { installFakeDom } from "./harness/fake_dom.mjs";

const env = await installFakeSt({
  pipeline: "v6",
  chatId: "CHAT_S1",
  captureConsole: true,
  status: {
    status_enabled: true,
    update_management: { panel_enabled: false, stop_sequence: "OLD_STOP", char_threshold: 2000 },
    injection_settings: { enabled: true, position: "after_char", role: "system", depth: 1, order: 100, template: "TPL_OLD" },
  },
});
const dom = installFakeDom(env);
globalThis.jsyaml = {};
// 面板外壳:让 isPanelOpen() 为真(状态全文与对比只在面板开着时算)
document.body.insertAdjacentHTML("beforeend", '<div id="grudge-panel"></div>');
// kit 的确认框不画界面,按这里的答案返回
let dialogAnswer = true;
const dialogs = [];
globalThis.__gmAutoDialog = (info) => {
  dialogs.push(info);
  return dialogAnswer;
};

const SL = await import("../scripts/status_logic.js");
SL.configureStatusHost({ isChatSaving: env.isChatSaving });
const S = await import("../scripts/status.js");
const P = await import("../scripts/v7/prompt_v7.js");
const { $, fire } = dom;
const statusCfg = () => env.extensionSettings.grudge_memory_system.status;
const lastToast = () => dom.toasts.at(-1)?.msg ?? "";

function twoFloorChat() {
  env.resetChat([
    aiFloor({ mes: "BODY_0。", sendDate: "SD_0", vars: [{ grudge_data: { 世界: { 当前地点: "PLACE_0" } } }] }),
    userFloor({ mes: "USER_1" }),
    aiFloor({ mes: "BODY_2。", sendDate: "SD_2", vars: [{ grudge_data: { 世界: { 当前地点: "PLACE_2" } } }] }),
  ]);
  dom.toasts.length = 0;
  dialogs.length = 0;
}

twoFloorChat();

test("发送规则保存只改自己的两个键;别处后改的值不被旧副本写回,也不往全局塞卡上的设置(毛病 2)", async () => {
  S.initStatusSettings();
  // 页面打开之后,别处改了注入模板
  statusCfg().injection_settings.template = "TPL_LATER";
  const keysBefore = Object.keys(statusCfg()).sort();
  $("#status_stop_sequence").val("<END>");
  $("#status_char_threshold").val("0");
  await fire("#btn-save-update-config");
  assert.equal(statusCfg().update_management.stop_sequence, "<END>");
  assert.equal(statusCfg().update_management.char_threshold, 0, "0 是合法值,能存 0");
  assert.equal(statusCfg().update_management.panel_enabled, false, "同一对象里别的子键不动");
  assert.equal(statusCfg().injection_settings.template, "TPL_LATER", "别处后改的值没被写回旧值");
  assert.deepEqual(Object.keys(statusCfg()).sort(), keysBefore, "没往全局里塞提示词、校验等卡上设置的副本");
  for (const k of ["prompt_rules", "zod_settings", "beautify_settings", "greeting_presets", "gc_settings"]) {
    assert.ok(!(k in statusCfg()), `全局里不该有 ${k}`);
  }
});

test("开关改了就存,只改自己的键;旁边没点保存的输入不跟着存", async () => {
  S.initStatusSettings();
  $("#status_stop_sequence").val("UNSAVED_STOP");
  $("#status_panel_enabled").prop("checked", true);
  await fire("#status_panel_enabled", "change");
  assert.equal(statusCfg().update_management.panel_enabled, true);
  assert.equal(statusCfg().update_management.stop_sequence, "<END>", "没点保存的输入不存");
  $("#status_master_switch").prop("checked", false);
  await fire("#status_master_switch", "change");
  assert.equal(statusCfg().status_enabled, false);
  assert.equal(statusCfg().update_management.panel_enabled, true);
  assert.ok(env.eventsOf("grudge:status_enabled_changed").some((d) => d?.on === false), "派发状态开关事件");
  $("#status_master_switch").prop("checked", true);
  await fire("#status_master_switch", "change");
  $("#status_panel_enabled").prop("checked", false);
  await fire("#status_panel_enabled", "change");
  assert.equal(statusCfg().status_enabled, true);
  assert.equal(statusCfg().update_management.panel_enabled, false);
});

test("剧情清洗规则的开关只改页面,点保存只写 regex_settings", async () => {
  S.initStatusSettings();
  $("#status_regex_exclude_user").prop("checked", true);
  await fire("#status_regex_exclude_user", "change");
  assert.ok(!statusCfg().regex_settings?.exclude_user, "没点保存不写");
  const injBefore = JSON.stringify(statusCfg().injection_settings);
  const umBefore = JSON.stringify(statusCfg().update_management);
  await fire("#gm-st-view-save");
  assert.equal(statusCfg().regex_settings.exclude_user, true);
  assert.equal(statusCfg().regex_settings.skip_layer_zero, true, "没动过的开关按原值(缺省开)存");
  assert.deepEqual(statusCfg().regex_settings.regex_list, []);
  assert.equal(JSON.stringify(statusCfg().injection_settings), injBefore);
  assert.equal(JSON.stringify(statusCfg().update_management), umBefore);
});

test("本卡设置先改在页面上,不写全局;点「保存到本卡」才写进角色卡;旧样式开关一拨不再写卡(毛病 47、25)", async () => {
  S.initStatusSettings();
  const before = JSON.stringify(statusCfg());
  // 输出校验:换校验方式(卡上没存过,缺省是脚本)
  $("#zod-mode-select").val("ui");
  await fire("#zod-mode-select", "change");
  // 旧样式模板:拨开关
  $("#toggle_beautify_enabled").prop("checked", false);
  await fire("#toggle_beautify_enabled", "change");
  assert.equal(JSON.stringify(statusCfg()), before, "全局设置一个字都没变");
  assert.equal(env.cardExtensions.grudge_zod_config, undefined, "还没写卡");
  assert.deepEqual(env.cardExtensions.grudge_beautify_template, { enabled: true, template: "<b>{{status}}</b>" }, "开关一拨不再写卡");
  await fire("#btn-save-zod-card");
  assert.equal(env.cardExtensions.grudge_zod_config?.mode, "ui");
  assert.ok(String(env.cardExtensions.grudge_zod_config?.script_content || "").length > 0, "没编辑过的脚本按原样存");
  $("#beautify-template-input").val("<i>{{status}}</i>");
  await fire("#btn-save-beautify-card");
  assert.deepEqual(env.cardExtensions.grudge_beautify_template, { enabled: false, template: "<i>{{status}}</i>" });
  assert.equal(JSON.stringify(statusCfg()), before, "保存到本卡也不碰全局");
});

test("旧版状态提示词:添加条目只改页面,保存到本卡才写卡;换了卡就不写", async () => {
  delete env.cardExtensions.grudge_prompt_config;
  S.initStatusSettings();
  const before = JSON.stringify(statusCfg());
  await fire("#btn-add-status-prompt");
  assert.equal(env.cardExtensions.grudge_prompt_config, undefined, "还没写卡");
  await fire("#btn-save-prompt-card");
  const saved = env.cardExtensions.grudge_prompt_config;
  assert.equal(saved?.[0]?.title, "新条目");
  assert.ok(saved.some((r) => r.type === "char_info") && saved.some((r) => r.content === "{{chat_context}}"), "占位条目都在");
  assert.equal(JSON.stringify(statusCfg()), before, "全局不动");
  // 页面上又加一条,但角色卡换了:不写
  await fire("#btn-add-status-prompt");
  const prev = env.ctx.characters[0].avatar;
  env.ctx.characters[0].avatar = "OTHER_CARD.png";
  try {
    const snap = JSON.stringify(env.cardExtensions.grudge_prompt_config);
    dom.toasts.length = 0;
    await fire("#btn-save-prompt-card");
    assert.equal(JSON.stringify(env.cardExtensions.grudge_prompt_config), snap, "没写");
    assert.match(lastToast(), /角色卡已经换了/);
  } finally {
    env.ctx.characters[0].avatar = prev;
  }
});

test("旧版卡删除历史楼层的状态先确认;点取消就不删(毛病 11)", async () => {
  twoFloorChat();
  S.initStatusSettings();
  dom.htmlJqs.length = 0;
  await fire("#btn-open-history-modal");
  const item = dom.htmlJqs.find((x) => /gm-st-hist-item/.test(x.html) && /data-floor="2"/.test(x.html));
  assert.ok(item, dom.htmlJqs.map((x) => x.html.slice(0, 80)).join(" | "));
  assert.match(item.html, /第 2 楼/);
  for (const f of item.jq.__st.handlers.click || []) await f({ preventDefault() {} });
  assert.match($("#hist-yaml-content").val(), /PLACE_2/);
  dialogAnswer = false;
  dialogs.length = 0;
  await fire("#btn-hist-delete");
  assert.equal(dialogs.at(-1)?.kind, "confirm");
  assert.match(dialogs.at(-1).title, /删除第 2 楼的状态数据/);
  assert.match(dialogs.at(-1).html, /不能撤销/);
  assert.ok(env.curVars(env.chat[2]).grudge_data, "取消就不删");
  dialogAnswer = true;
  await fire("#btn-hist-delete");
  assert.equal(env.curVars(env.chat[2]).grudge_data, undefined, "确认后才删");
  assert.ok(env.curVars(env.chat[0]).grudge_data, "别的楼不动");
});

test("「立即同步本楼状态」先确认,点取消不调模型(毛病 89)", async () => {
  twoFloorChat();
  S.initStatusSettings();
  env.requests.length = 0;
  dialogAnswer = false;
  dialogs.length = 0;
  await fire("#btn-sync-status");
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].title, /提取本楼状态/);
  assert.match(dialogs[0].html, /状态模型/);
  assert.match(dialogs[0].html, /第 2 楼/);
  assert.equal(env.requests.length, 0, "取消就不请求");
  dialogAnswer = true;
});

test("注入「保存并应用」:深度 0 能存;本聊天没有世界书时如实说,有世界书时才说已更新(毛病 85)", async () => {
  twoFloorChat();
  S.initStatusSettings();
  env.bindChatWorldbook(null);
  $("#inject-enabled").prop("checked", true);
  $("#inject-position").val("at_depth");
  $("#inject-role").val("system");
  $("#inject-depth").val("0");
  $("#inject-order").val("100");
  $("#inject-template-input").val("TPL_NEW {{GRUDGE_BASE_STATUS}}");
  dom.toasts.length = 0;
  await fire("#btn-inject-save");
  assert.equal(statusCfg().injection_settings.depth, 0, "深度 0 能存");
  assert.equal(statusCfg().injection_settings.position, "at_depth");
  assert.equal(statusCfg().injection_settings.template, "TPL_NEW {{GRUDGE_BASE_STATUS}}");
  assert.match(lastToast(), /还没有世界书/);
  assert.doesNotMatch(lastToast(), /更新了/);
  env.bindChatWorldbook("WB_S1");
  await fire("#btn-inject-save");
  assert.ok(env.worldbooks.get("WB_S1").some((e) => e.name === "[grudge_status]"), "建了状态条目");
  assert.match(lastToast(), /更新了本聊天世界书里的状态条目/);
  // 关掉内置注入:说清楚改用预设条目
  $("#inject-enabled").prop("checked", false);
  await fire("#btn-inject-save");
  assert.equal(statusCfg().injection_settings.enabled, false);
  assert.match(lastToast(), /记恶状态/);
  // 暂存模板的提示说的是全局,不是角色卡(毛病 84)
  await fire("#btn-inject-confirm");
  assert.match(lastToast(), /保存并应用/);
  assert.doesNotMatch(lastToast(), /角色卡/);
  env.bindChatWorldbook(null);
});

test("规则测试台:脚本模式不通过时逐条写出原因;通过、自动修正也照实写(毛病 50)", () => {
  const bad = S.runZodTestLog({ mode: "script", script: "return z.object({ HP: z.number().max(10) });", inputJson: '{"HP": 50}', oldData: {} });
  const errs = bad.filter((l) => l.type === "error");
  assert.ok(errs.some((l) => /不通过/.test(l.msg)), JSON.stringify(bad));
  assert.ok(errs.some((l) => /HP/.test(l.msg)), "写出是哪一项");
  const good = S.runZodTestLog({ mode: "script", script: "return z.object({ HP: z.number().max(100) });", inputJson: '{"HP": 50}' });
  assert.ok(good.some((l) => l.type === "success" && /通过/.test(l.msg)), JSON.stringify(good));
  assert.ok(!good.some((l) => /_user|_char/.test(l.msg) && l.type === "warn"), "包装时加的别名不算改动");
  const dropped = S.runZodTestLog({ mode: "script", script: "return z.object({ HP: z.number() });", inputJson: '{"HP": 5, "MP": 3}' });
  assert.ok(dropped.some((l) => /MP/.test(l.msg) && /丢掉/.test(l.msg)), "校验对象里没写的项会被丢掉,照实说");
  const ui = S.runZodTestLog({ mode: "ui", rules: [{ path: "HP", type: "number", max: 10 }], inputJson: '{"HP": 50}' });
  assert.ok(ui.some((l) => /自动修正/.test(l.msg)), JSON.stringify(ui));
  const broken = S.runZodTestLog({ mode: "script", script: "return 1;", inputJson: "{}" });
  assert.ok(broken.some((l) => l.type === "error" && /Zod/.test(l.msg)), "脚本没返回校验对象时说清楚");
  const badJson = S.runZodTestLog({ mode: "ui", rules: [], inputJson: "{oops" });
  assert.ok(badJson.some((l) => l.type === "error" && /JSON/.test(l.msg)));
});

test("新版卡校准:角色卡信息等特殊条目不当破限(毛病 46)", () => {
  assert.equal(P.pickGcJailbreak(SL.DEFAULT_GC_PROMPTS), null, "没选角色时的默认组,第 0 条是角色卡信息");
  assert.equal(
    P.pickGcJailbreak([{ type: "char_info", content: "系统自动提取角色卡信息..." }, { type: "normal", role: "system", title: "✨破限词", content: "JB_A" }]),
    "JB_A",
    "标题以「✨破限词」开头的那条",
  );
  assert.equal(P.pickGcJailbreak([{ type: "normal", title: "自己起的标题", content: "JB_B" }, { type: "normal", title: "任务", content: "TASK" }]), "JB_B", "排第一的普通条目照旧算");
  assert.equal(P.pickGcJailbreak([{ type: "user_info", content: "系统自动提取用户设定..." }, { type: "normal", title: "任务说明", content: "TASK" }]), null);
  assert.equal(P.pickGcJailbreak(null), null);
  const g1 = P.assembleGcMessages({ gcPrompts: SL.DEFAULT_GC_PROMPTS, gcViewYaml: "世界: {}" }).segments[0];
  assert.ok(!g1.includes("系统自动提取角色卡信息"), "不再把角色卡信息的占位句当破限发出");
  const g1b = P.assembleGcMessages({ gcPrompts: [{ type: "char_info", content: "系统自动提取角色卡信息..." }, { type: "normal", title: "✨破限词", content: "JB_REAL" }], gcViewYaml: "" }).segments[0];
  assert.ok(g1b.startsWith("JB_REAL"), "真破限原样用");
});

test("新卡默认破限词:明面输入框存全局,卡上没有校准提示词时套用;标题暗门的代码已去掉(没有界面的旧设置 16)", async () => {
  S.initStatusSettings();
  $("#gm-st-default-jb").val("JB_GLOBAL");
  await fire("#gm-st-jb-save");
  assert.equal(statusCfg().universal_status_jailbreak, "JB_GLOBAL");
  const gc = SL.getGCSettings();
  assert.equal(gc.gcPrompts.find((p) => String(p.title || "").startsWith("✨破限词"))?.content, "JB_GLOBAL");
  const src = ["../scripts/status.js", "../scripts/status_gc_ui.js"].map((p) => readFileSync(new URL(p, import.meta.url), "utf8")).join("\n");
  assert.ok(!/universal_status_jailbreak\s*=/.test(src), "不再有改全局破限词的赋值");
  assert.ok(!/===\s*"✨破限词"/.test(src), "不再按标题判断");
  assert.ok(!src.includes("getRegexModalHTML"), "状态页不再用旧的添加正则弹窗(毛病 98)");
  assert.ok(src.includes(".promptAdd("), "改用共用组件的 promptAdd");
  assert.ok(!/\bconfirm\(\s*["`]/.test(src) && !/\balert\(/.test(src) && !/\bprompt\(\s*["`]/.test(src), "不再用浏览器原生确认框");
});

test("说明文字和实际行为一致(毛病 81、82、83、84)", async () => {
  S.initStatusSettings();
  const html = dom.tabStatus.innerHTML;
  assert.ok(html.includes("回复后先倒计时再更新"));
  assert.ok(!html.includes("侧边面板"), "没有侧边面板这回事(毛病 81)");
  assert.ok(html.includes("最后一个字") && html.includes("留空 = 只认常见收尾符号"), "结尾标记按「以它结尾」说(毛病 82)");
  assert.ok(!html.includes("包含此字符串"));
  assert.ok(html.includes("暂存:先留在页面上,点「保存到本卡」才写进角色卡"), "旧样式模板的暂存按钮不再写「保存」(毛病 84)");
  assert.ok(!html.includes("btn-inject-save-card"), "注入的保存按钮不再叫 save-card");
  // 一键重置的说明跟着本卡版本变(毛病 83)
  assert.match($("#gm-st-baseline-desc").text(), /清空全部待办/);
  env.cardExtensions.grudge_status_pipeline = "v7";
  try {
    S.initStatusSettings();
    assert.match($("#gm-st-baseline-desc").text(), /离场角色/);
    assert.doesNotMatch($("#gm-st-baseline-desc").text(), /清空全部待办/);
  } finally {
    env.cardExtensions.grudge_status_pipeline = "v6";
    S.initStatusSettings();
  }
});

test("再调 initStatusSettings(切聊天、切卡):不重画整页;全局卡没保存的输入留着;本卡的卡片按卡重读(毛病 67)", async () => {
  S.initStatusSettings();
  // 前面用例留下的旧版提示词改动先存掉,让这一块是干净的
  await fire("#btn-save-prompt-card");
  dom.tabStatus.innerHTML = `${dom.tabStatus.innerHTML}<!--MARK-->`;
  $("#status_stop_sequence").val("TYPED_NOT_SAVED");
  // 本卡:页面上把校验方式改成脚本,没保存
  $("#zod-mode-select").val("script");
  await fire("#zod-mode-select", "change");
  // 别处写了卡:输出校验改成图形化规则,旧版提示词也换了
  env.cardExtensions.grudge_zod_config = { mode: "ui", rules: [{ path: "HP", type: "number" }], script_content: "" };
  env.cardExtensions.grudge_prompt_config = [{ role: "system", title: "OUTSIDE_TITLE", content: "OUTSIDE_BODY" }];
  // 同一张卡(比如切到这张卡的另一个聊天、改了版本):有没保存改动的那块留着,干净的那块跟上卡上的值
  S.initStatusSettings();
  assert.ok(dom.tabStatus.innerHTML.endsWith("<!--MARK-->"), "没有重画整页");
  assert.equal($("#status_stop_sequence").val(), "TYPED_NOT_SAVED", "全局卡里没保存的输入留着");
  assert.equal($("#zod-mode-select").val(), "script", "同一张卡:没保存的改动留着");
  await fire("#btn-save-prompt-card");
  assert.equal(env.cardExtensions.grudge_prompt_config.find((r) => r.title === "OUTSIDE_TITLE")?.content, "OUTSIDE_BODY", "干净的那块按卡上的新值重读了");
  // 换了一张卡:上一张卡没保存的改动作废,一律按新卡重读
  const prev = env.ctx.characters[0].avatar;
  env.ctx.characters[0].avatar = "CARD_B.png";
  try {
    S.initStatusSettings();
    assert.equal($("#zod-mode-select").val(), "ui", "换卡后按新卡的值");
    assert.equal($("#status_stop_sequence").val(), "TYPED_NOT_SAVED", "全局卡照样留着");
  } finally {
    env.ctx.characters[0].avatar = prev;
    S.initStatusSettings();
  }
  // 卡D(本聊天)的楼层选择清空
  assert.equal($("#hist-yaml-content").val(), "");
});

test("旧版卡状态校准:写入前先确认,取消不写(对照表第 596 号)", async () => {
  twoFloorChat();
  S.initStatusSettings();
  env.replies.push(JSON.stringify({ 世界: { 当前地点: "PLACE_GC" } }));
  await env.hold(fire("#btn-gc-execute"));
  const shown = JSON.parse($("#gc-result-content").val());
  assert.equal(shown.世界.当前地点, "PLACE_GC", JSON.stringify(dom.toasts));
  assert.equal(env.curVars(env.chat[2]).grudge_data.世界.当前地点, "PLACE_2", "写入前不动");
  dialogAnswer = false;
  dialogs.length = 0;
  await fire("#btn-gc-apply");
  assert.match(dialogs.at(-1)?.title || "", /校准结果/);
  assert.equal(env.curVars(env.chat[2]).grudge_data.世界.当前地点, "PLACE_2", "取消不写");
  dialogAnswer = true;
  await env.hold(fire("#btn-gc-apply"));
  assert.equal(env.curVars(env.chat[2]).grudge_data.世界.当前地点, "PLACE_GC", "确认后写进去");
});

test("当前状态的字数超过提醒阈值时标红,0 = 不提醒(对照表第 576 号)", async () => {
  twoFloorChat();
  S.initStatusSettings();
  $("#status_char_threshold").val("5");
  await fire("#btn-save-update-config");
  S.refreshStatusPanel();
  assert.equal($("#val-status-char-count").hasClass("gm-st-over"), true);
  assert.match($("#val-source-floor-id").text(), /第 2 楼/);
  $("#status_char_threshold").val("0");
  await fire("#btn-save-update-config");
  S.refreshStatusPanel();
  assert.equal($("#val-status-char-count").hasClass("gm-st-over"), false);
});

test("小工具:只合并给出的子键;数字框 0 合法、超范围夹住;占位条目补齐;注入提示文字", () => {
  const live = { a: { x: 1, y: 2 }, b: 3, keep: "K" };
  S.applyStatusPatch(live, { a: { y: 9 }, b: 4, c: { z: 1 } });
  assert.deepEqual(live, { a: { x: 1, y: 9 }, b: 4, keep: "K", c: { z: 1 } });
  assert.equal(S.readIntInput("0", { min: 0 }), 0);
  assert.equal(S.readIntInput("", { empty: "" }), "");
  assert.equal(S.readIntInput("  ", { empty: 7 }), 7);
  assert.equal(S.readIntInput("-5", { min: 0 }), 0);
  assert.equal(S.readIntInput("1200.9", { min: 0, max: 999 }), 999);
  assert.equal(S.readIntInput("abc"), null);
  const r = S.ensurePromptPlaceholders([{ role: "system", title: "T", content: "C" }]);
  assert.equal(r[0].type, "char_info");
  assert.equal(r[1].type, "user_info");
  assert.equal(r.at(-1).content, "{{chat_context}}");
  assert.equal(S.ensurePromptPlaceholders(r).length, r.length, "补过的不再补");
  assert.match(S.describeInjectApply({ enabled: true, hasWorldbook: false }), /还没有世界书/);
  assert.match(S.describeInjectApply({ enabled: true, hasWorldbook: true }), /更新了/);
  assert.match(S.describeInjectApply({ enabled: false, hasWorldbook: true }), /停用/);
});
