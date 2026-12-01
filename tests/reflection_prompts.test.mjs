// 卷摘要与长期画像的提示词、【角色认知】固定说明的插入。运行:node --test tests/reflection_prompts.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  COGNITION_NOTE,
  COGNITION_SECTION,
  PORTRAIT_SECTIONS,
  UNAWARE_HEAD,
  buildPortraitMessages,
  buildVolumeMessages,
  insertCognitionNote,
} from "../scripts/reflection_prompts.js";

// 提示词里不许带举例(用户铁律)
const EXAMPLE_WORDS = ["例如", "比如", "示例", "举例", "譬如", "e.g.", "for example", "such as", "❌", "✅"];
// 这些是要模型表态的归类词,不能作为要求写进提示词(2026-11-18 用户指出)
const LABEL_FIELDS = ["性质", "越界", "约定", "关键转折", "未了", "遗留", "推测"];

function assertClean(text) {
  for (const w of EXAMPLE_WORDS) assert.ok(!text.toLowerCase().includes(w), `不该出现「${w}」`);
  for (const w of LABEL_FIELDS) assert.ok(!text.includes(w), `不该把「${w}」写成要求`);
  assert.ok(!/[((]/.test(text), "提示词里不用括号补充说明");
}

test("卷摘要提示词:只写动作、不贴标签、亲密情节每场都记、不知情以动作为锚;不带举例与归类栏目", () => {
  const m = buildVolumeMessages({ slices: "<1_1>占位切片</1_1>", maxChars: 1250, userName: "主角甲" });
  assert.equal(m.length, 2);
  assert.equal(m[0].role, "system");
  assert.equal(m[1].role, "user");
  const sys = m[0].content;
  assertClean(sys);
  assert.ok(sys.includes("只写发生过的动作"));
  assert.ok(sys.includes("不贴标签"));
  assert.ok(sys.includes("不用转折、对比、让步的句式"));
  assert.ok(sys.includes("亲密与性的情节一场都不能略过"));
  assert.ok(sys.includes("同一种事只提一次"));
  assert.ok(sys.includes("具体物件、精确数字、台词原句"));
  assert.ok(sys.includes("隐瞒、说假话或当面不提"));
  assert.ok(sys.includes(`首行只写"${UNAWARE_HEAD}"`));
  assert.ok(sys.includes("主角甲 是玩家操控的角色,不记这个角色的不知情"));
  assert.ok(sys.includes("全文控制在 1250 字以内"));
  assert.ok(!sys.includes("一个场合只写一句"), "卷摘要的篇幅用户接受,没有按场合卡句数");
  assert.ok(m[1].content.includes("<volume_slices>\n<1_1>占位切片</1_1>\n</volume_slices>"));
  // 没有玩家名时不写那一句;没给上限时用缺省值
  const m2 = buildVolumeMessages({ slices: "x", userName: "" });
  assert.ok(!m2[0].content.includes("玩家操控"));
  assert.ok(m2[0].content.includes("全文控制在 1250 字以内"));
});

test("画像提示词:只有人物画像换成一人一段写特征(复杂多样、不写想法、不复述行为),其余各节照旧只写动作;带最近一卷切片", () => {
  const m = buildPortraitMessages({ volumes: ["[卷#1]甲", "", "[卷#2]乙"], recentSlices: "占位切片", userName: "主角甲", charName: "某角色", maxChars: 2500, perCharacter: 120 });
  const sys = m[0].content;
  assertClean(sys);
  let last = -1;
  for (const s of PORTRAIT_SECTIONS) {
    const i = sys.indexOf(`\n${s}`);
    assert.ok(i > last, `${s} 要按顺序出现在分节说明里`);
    last = i;
  }
  assert.deepEqual([...PORTRAIT_SECTIONS], ["【人物画像】", "【关系演变】", "【长期主线】", "【角色认知】"]);
  assert.ok(sys.includes("【人物画像】一人一段,只写一段,段首写名字,每段不超过 120 字"));
  assert.ok(sys.includes("表现出来的特征"));
  assert.ok(sys.includes("这一阶段指最近一卷"));
  assert.ok(sys.includes("读过这个角色的行为之后自己判定"));
  assert.ok(sys.includes("把并存的多种特点都写出来"));
  assert.ok(sys.includes("多种特点并列着写,不用转折、对比、让步的句式"));
  assert.ok(sys.includes("不写角色的想法、动机和内心;不复述、不概括这个角色做过的事"));
  assert.ok(sys.includes("主角甲 是玩家操控的角色,不给这个角色写画像"));
  // 关系演变、长期主线照第一轮:只写动作,不限句数
  assert.ok(sys.includes("【关系演变】两个角色一组。每组按日期先后写这两个人之间发生过的事。"));
  assert.ok(sys.includes("【长期主线】跨卷延续的事,按时间先后写出经过。"));
  assert.ok(sys.includes("这两节的规则:"));
  assert.ok(sys.includes("不作评价,不作推断"));
  assert.ok(sys.includes("每条末尾用方括号标注来源卷号"));
  assert.ok(!sys.includes("至多两句") && !sys.includes("至多 4 件"));
  assert.ok(sys.includes("主角甲 只在别的角色的条目里作为动作的对象出现"));
  assert.ok(sys.includes("核心角色是 某角色"));
  assert.ok(sys.includes(`只取各卷"${UNAWARE_HEAD}"段落里的记录`));
  assert.ok(sys.includes("不列 主角甲。"));
  assert.ok(sys.includes("本节不写任何说明性的话"));
  assert.ok(!sys.includes(COGNITION_NOTE), "固定说明由代码插,不进提示词");
  assert.ok(sys.includes("全文控制在 2500 字以内"));
  assert.equal(m[1].content, "<volume_records>\n[卷#1]甲\n\n[卷#2]乙\n</volume_records>\n\n<recent_slices>\n占位切片\n</recent_slices>\n\n基于以上材料产出长期档案。");
  // 没有切片、没有名字时:不提切片,不写对应的句子,上限用缺省值
  const bareMsgs = buildPortraitMessages({ volumes: ["甲"] });
  const bare = bareMsgs[0].content;
  assert.ok(!bare.includes("切片") && bare.includes("依据卷级记录来判定"));
  assert.ok(!bareMsgs[1].content.includes("recent_slices"));
  assert.ok(bare.includes("每段不超过 120 字") && bare.includes("全文控制在 2500 字以内"));
  assert.ok(!bare.includes("玩家操控") && !bare.includes("核心角色是"));
});

test("insertCognitionNote:节名下插一次固定说明;没有条目不插;已插过不重复;没有这一节原样返回", () => {
  const base = "【人物画像】\n甲:做了某事[1]\n\n【关系演变】\n甲与乙:某日一起做了某事[1]\n\n【长期主线】\n某事的经过[1]\n\n";
  const withItems = `${base}${COGNITION_SECTION}\n甲,不知道某事,截至 2026/06/21 上午[1]\n乙,不知道另一件事,截至 2026/06/22 夜[1]`;
  const out = insertCognitionNote(withItems);
  assert.ok(out.startsWith(base.trimEnd()), "前三节原样保留");
  assert.ok(out.endsWith(`${COGNITION_SECTION}\n${COGNITION_NOTE}\n甲,不知道某事,截至 2026/06/21 上午[1]\n乙,不知道另一件事,截至 2026/06/22 夜[1]`));
  assert.equal(out.split(COGNITION_NOTE).length - 1, 1);
  assert.equal(insertCognitionNote(out), out, "再跑一遍不变");
  // 没有条目
  assert.ok(insertCognitionNote(`${base}${COGNITION_SECTION}\n无`).endsWith(`${COGNITION_SECTION}\n无`));
  assert.ok(insertCognitionNote(`${base}${COGNITION_SECTION}`).endsWith(`${COGNITION_SECTION}\n无`));
  assert.ok(!insertCognitionNote(`${base}${COGNITION_SECTION}\n无。`).includes(COGNITION_NOTE));
  // 没有这一节
  assert.equal(insertCognitionNote(base), base);
  assert.equal(insertCognitionNote(null), "");
});

test("insertCognitionNote:节名与正文同一行时正文挪到下一行;本节不在末尾时后面的节保留", () => {
  const sameLine = insertCognitionNote(`${COGNITION_SECTION}:甲,不知道某事,截至 2026/06/21 上午[1]`);
  assert.equal(sameLine, `${COGNITION_SECTION}\n${COGNITION_NOTE}\n甲,不知道某事,截至 2026/06/21 上午[1]`);
  const middle = insertCognitionNote(`${COGNITION_SECTION}\n甲,不知道某事,截至某日[1]\n\n【长期主线】\n经过[1]`);
  assert.equal(middle, `${COGNITION_SECTION}\n${COGNITION_NOTE}\n甲,不知道某事,截至某日[1]\n\n【长期主线】\n经过[1]`);
});
