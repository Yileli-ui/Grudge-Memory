// "记恶状态宏隐藏"正则(只作用于提示词):连同标记前面的空白一起删。酒馆续写时把经过提示词正则的那条消息
// 原样当续写前缀存回正文(script.js 的 continue_mag),只删标记会留下两个换行,续写内容就另起一段。
// 运行:在扩展目录下 node --test tests/status_hiding_regex.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt } from "./harness/fake_st.mjs";

const env = await installFakeSt({ pipeline: "v6", chatId: "CHAT_HIDE", captureConsole: true });
const captured = [];
env.TavernHelper.updateTavernRegexesWith = (fn) => {
  const out = fn(captured);
  if (Array.isArray(out) && out !== captured) captured.splice(0, captured.length, ...out);
};
const SL = await import("../scripts/status_logic.js");
SL.initStatusMacro();

// 与酒馆 regexFromString 对没有斜杠包裹的字符串的处理一致:不带标志位
const hider = () => captured.find((r) => r.script_name === "记恶状态宏隐藏");
const apply = (text) => text.replace(new RegExp(hider().find_regex), hider().replace_string);

test("隐藏正则:只作用于提示词;删掉正文末尾的状态标记连同它前面的换行,续写前缀紧接原文", () => {
  const r = hider();
  assert.ok(r, "注册了隐藏正则");
  assert.equal(r.destination.prompt, true);
  assert.equal(r.destination.display, false);
  assert.equal(apply("正文占位。\n\n{{GRUDGE_STATUS::4}}"), "正文占位。");
  assert.equal(apply("正文占位。 {{GRUDGE_STATUS::12}}"), "正文占位。");
  assert.equal(apply("甲占位\n\n{{GRUDGE_BASE_STATUS}}\n乙占位"), "甲占位\n乙占位");
  assert.equal(apply("甲占位{{GRUDGE_BASE_STATUS::世界.天气}}"), "甲占位");
  assert.equal(apply("没有标记的正文\n\n第二段"), "没有标记的正文\n\n第二段");
});

test("隐藏正则:已存在的同名条目在启动时原地改成新写法,不另建一条", () => {
  captured.splice(0, captured.length, {
    id: "1",
    script_name: "记恶状态宏隐藏",
    enabled: false,
    find_regex: "\\{\\{GRUDGE_STATUS::\\d+\\}\\}",
    replace_string: "x",
    source: { user_input: false, ai_output: false },
    destination: { display: true, prompt: false },
  });
  SL.initStatusMacro();
  assert.equal(captured.length, 1);
  assert.equal(hider().id, "1");
  assert.equal(hider().enabled, true);
  assert.equal(apply("正文占位。\n\n{{GRUDGE_STATUS::4}}"), "正文占位。");
});

test("隐藏正则:别的名字的正则不碰(旧名改名交给插件外的迁移脚本)", () => {
  captured.splice(0, captured.length, { id: "9", script_name: "别人的正则", enabled: false, find_regex: "x", replace_string: "y", source: {}, destination: {} });
  SL.initStatusMacro();
  assert.equal(captured.length, 2);
  assert.equal(captured.find((r) => r.id === "9").script_name, "别人的正则");
  assert.equal(captured.find((r) => r.id === "9").enabled, false);
});
