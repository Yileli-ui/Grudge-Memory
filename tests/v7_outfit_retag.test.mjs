// 按改后的中文穿着重写服饰tag(10/6):消息组装、回复解析,以及面板动作(假模型、假提交)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/v7_outfit_retag.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { installFakeSt } from "./harness/fake_st.mjs";
import { buildRetagMessages, parseRetagReply, RETAG_MAX } from "../scripts/v7/outfit_retag.js";

await installFakeSt({ loadLibs: false, captureConsole: true, chatId: "CHAT_R", pipeline: "v7" });
const { retagOutfit, wearText, rememberWearEdit, wearBeforeEdit, forgetWearEdit } = await import("../scripts/panel/panel_retag.js");

// 与 v7_no_examples 同一套禁用写法(全部 Unicode 转义)
const BANNED = ["例如", "比如", "示例", "举例"];
const BANNED_RE = [/如[:：]/, /例[:：]/, /e\.g\./i, /for\s+example/i, /such\s+as/i, /[(（][如例]/];

test("消息:system 规则 + user 四段(角色、改前穿着、现有标签、改后穿着);空值写(无);规则不带样例", () => {
  const msgs = buildRetagMessages({ name: "角色甲", oldWear: "旧穿着占位", tags: "tag one, tag two", newWear: "新穿着占位" });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[1].role, "user");
  const u = msgs[1].content;
  assert.ok(u.includes("【角色】角色甲"));
  assert.ok(u.indexOf("【修改前的中文穿着】旧穿着占位") < u.indexOf("【现有的英文服装标签】tag one, tag two"));
  assert.ok(u.indexOf("【现有的英文服装标签】") < u.indexOf("【修改后的中文穿着】新穿着占位"));
  const empty = buildRetagMessages({ name: "角色甲", newWear: "新穿着占位" })[1].content;
  assert.ok(empty.includes("【修改前的中文穿着】(无)"));
  assert.ok(empty.includes("【现有的英文服装标签】(无)"));
  for (const t of [msgs[0].content, msgs[1].content]) {
    for (const b of BANNED) assert.ok(!t.includes(b), b);
    for (const re of BANNED_RE) assert.ok(!re.test(t), String(re));
  }
});

test("解析:去围栏与引号、取第一条英文行、全角逗号与下划线归一、逗号空格统一;中文、空回复判失败;截 2000 字", () => {
  assert.deepEqual(parseRetagReply("```\nwhite_shirt，black skirt ,  bare  feet\n```"), { ok: true, tags: "white shirt, black skirt, bare feet" });
  assert.deepEqual(parseRetagReply('"red dress, heels"'), { ok: true, tags: "red dress, heels" });
  assert.deepEqual(parseRetagReply("说明占位\nred dress, heels"), { ok: true, tags: "red dress, heels" });
  assert.equal(parseRetagReply("").ok, false);
  assert.equal(parseRetagReply("全是中文的回复").ok, false);
  assert.equal(parseRetagReply("红色 dress").ok, false);
  const long = parseRetagReply("a".repeat(RETAG_MAX + 50));
  assert.equal(long.ok, true);
  assert.equal(long.tags.length, RETAG_MAX);
});

const pctx = { idx: 4, editable: true, expect: null };
const api = { chatId: "CHAT_R", toast: () => {} };

test("面板动作:调模型时送出四段内容,解析后以「你」的身份写 女性角色.<名>.服饰tag", async () => {
  const sent = [];
  const commits = [];
  const res = await retagOutfit(
    api,
    pctx,
    { group: "女性角色", name: "角色甲", oldWear: "旧穿着占位", newWear: "新穿着占位", tags: "old tag" },
    {
      generate: async (messages) => {
        sent.push(messages);
        return "new tag, other tag";
      },
      commit: async (_api, p, fn, args, opts) => {
        commits.push({ p, fn, args, opts });
        return { ok: true, code: "ok" };
      },
    },
  );
  assert.equal(res.ok, true);
  assert.ok(sent[0][1].content.includes("【现有的英文服装标签】old tag"));
  assert.ok(sent[0][1].content.includes("【修改前的中文穿着】旧穿着占位"));
  assert.ok(sent[0][1].content.includes("【修改后的中文穿着】新穿着占位"));
  assert.equal(commits.length, 1);
  const c = commits[0];
  assert.equal(c.fn, "commitFloorOps");
  assert.equal(c.args.source, "你");
  assert.equal(c.args.mode, "latest");
  assert.deepEqual(c.args.ops[0].segs, ["女性角色", "角色甲", "服饰tag"]);
  assert.equal(c.args.ops[0].kind, "set");
  assert.equal(c.args.ops[0].value, "new tag, other tag");
});

test("面板动作:模型报错、回复不合格、标签没变、旧楼都不写", async () => {
  let commits = 0;
  const commit = async () => {
    commits++;
    return { ok: true };
  };
  const args = { name: "角色甲", oldWear: "旧", newWear: "新", tags: "same tag" };
  assert.equal(await retagOutfit(api, pctx, args, { generate: async () => { throw new Error("API_FAIL"); }, commit }), null);
  assert.equal(await retagOutfit(api, pctx, args, { generate: async () => "中文回复", commit }), null);
  assert.equal(await retagOutfit(api, pctx, args, { generate: async () => "same tag", commit }), null);
  assert.equal(await retagOutfit(api, { ...pctx, editable: false }, args, { generate: async () => "x", commit }), null);
  assert.equal(commits, 0);
});

test("穿着纯文字:剥掉值尾时效戳、两端空白;非字符串一律当空,送给模型的内容里不会出现 [object Object]", async () => {
  assert.equal(wearText("  穿着占位  "), "穿着占位");
  assert.equal(wearText("穿着占位 [2024/10/24 15:26]"), "穿着占位");
  assert.equal(wearText({ value: "穿着占位", stamp: null }), "");
  assert.equal(wearText(null), "");
  // 记下的改前穿着按聊天、楼、组、名分开,同一楼连改只留最早的原值;按成功后清掉
  rememberWearEdit("CHAT_R", 4, "女性角色", "角色乙", wearText("最早原值占位"));
  rememberWearEdit("CHAT_R", 4, "女性角色", "角色乙", wearText("第二次原值占位"));
  assert.equal(wearBeforeEdit("CHAT_R", 4, "女性角色", "角色乙"), "最早原值占位");
  assert.equal(wearBeforeEdit("CHAT_R", 5, "女性角色", "角色乙"), null);
  forgetWearEdit("CHAT_R", 4, "女性角色", "角色乙");
  assert.equal(wearBeforeEdit("CHAT_R", 4, "女性角色", "角色乙"), null);
  // 调用方误传对象时按空处理,不把对象字符串化送给模型
  const sent = [];
  await retagOutfit(api, { ...pctx, idx: 9 }, { name: "角色丙", oldWear: { value: "x" }, newWear: "新穿着占位", tags: "old tag" }, {
    generate: async (messages) => {
      sent.push(messages[1].content);
      return "new tag";
    },
    commit: async () => ({ ok: true }),
  });
  assert.ok(!sent[0].includes("[object Object]"));
  assert.ok(sent[0].includes("【修改前的中文穿着】(无)"));
});
