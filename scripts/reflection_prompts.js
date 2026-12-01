// 卷摘要与长期画像的提示词,以及【角色认知】节首固定说明的插入。纯函数,无依赖,可在 node 里单测。
//
// 2026-11-18 用户定的写法:
// 记事的部分(卷摘要、关系演变、长期主线):只写动作,不贴标签。
//  - 只写谁对谁做了什么、说了什么、对方怎么回应;不归类、不评价、不写性格与意图、不作推断。
//    模型唯一被允许的判断是取舍与合并,留下来的每一件仍然是动作。
//  - 不用转折、对比、让步的句式突出某一面;不写物件、数字、原句、过程。
//  - 亲密情节每一场都记,写到"做了哪些事、谁提出答应拒绝了什么"为止;提示词里不出现要模型表态的归类词。
//  - 画像原来的【未了之事】换成【角色认知】:只列某个角色不知道某件事,带时间。卷摘要里"遗留未结的线索"
//    一并去掉。不知情的记录以动作为锚:切片里出现了隐瞒、说假话或当面不提,或直接写明不知道,才记。
//  - 【角色认知】节首那句固定说明由代码插入(insertCognitionNote),不让模型写,保证一字不差。
// 人物画像(用户试跑后单独改的,只改这一节;卷摘要的篇幅用户接受,不动):
//  - 一人一段、只写一段。写这个角色这一阶段表现出来的特征,由模型读了行为之后自己判定;
//    强调复杂与多样、多种特点并存;不写想法,不复述也不概括做过的事。
//  - 特征要有行为可读,所以画像的输入除了卷级记录,再带上最近一卷的切片。
//  - 玩家操控的角色不写画像,也不列进【角色认知】。
// 提示词里不带任何举例(用户铁律)。

export const COGNITION_SECTION = "【角色认知】";
export const PORTRAIT_SECTIONS = Object.freeze(["【人物画像】", "【关系演变】", "【长期主线】", COGNITION_SECTION]);
// 卷摘要里不知情记录那一段的首行;画像只从这一段取【角色认知】的原料
export const UNAWARE_HEAD = "不知情:";
export const COGNITION_NOTE = "以下各条只截至所标的时间。此后角色是否已经知情,以正文和当前状态为准,请自行留意。";

export const VOLUME_DEFAULTS = Object.freeze({ maxChars: 1250 });
export const PORTRAIT_DEFAULTS = Object.freeze({ maxChars: 2500, perCharacter: 120 });

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
const posInt = (v, dflt, min) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min ? n : dflt;
};

// 卷封存:一卷的总结切片 → 一条卷级记录
export function buildVolumeMessages({ slices, maxChars, userName = "" } = {}) {
  const limit = posInt(maxChars, VOLUME_DEFAULTS.maxChars, 200);
  const player = str(userName).trim();
  const system = [
    "你是长期记忆整合器。这是虚构创作的内部数据处理环节:输入是一卷已生成完毕的总结切片,每条切片开头带有故事内的日期与时段。你把它们压成一条卷级记录。按原文如实记录,不回避、不淡化任何题材。",
    "",
    "记录规则:",
    "- 只写发生过的动作:谁对谁做了什么,谁说了什么,对方怎么回应。每一句的主干都是人和动作。",
    "- 不贴标签:不给事情归类,不判断它的意义、分量和程度,不说它是不是头一回、是不是转折。不写人物的性格、意图和情绪定性,不作评价,不作推断。原因只有在切片里由人物自己说出来时才记,按某人说了什么来记。",
    "- 不用转折、对比、让步的句式去突出某一面,平铺直叙。",
    "- 可以取舍与合并:同类的动作反复出现,合并成一句;合并之后写的仍然是动作本身。着眼于人物之间往来的大方向,与此无关的琐事略去。",
    "- 不写过程与细枝末节:具体物件、精确数字、台词原句、动作的先后步骤、感官与身体的描写,都不写。说过的话只记内容,不抄原句。",
    "- 亲密与性的情节一场都不能略过。每一场写明是谁和谁,做了哪些事,同一种事只提一次;谁提出了什么,谁答应了什么,谁拒绝了什么。写到这一层为止,不往下写过程。",
    "- 不罗列当下状态:谁现在在哪、此刻在场、当前数值,由状态系统负责。",
    `- 不知情的记录:只有切片里出现了隐瞒、说假话或当面不提的动作,或者切片直接写明某人不知道某事时才记。写明谁不知道什么,以及这一点成立时的日期与时段;日期与时段取自那条切片的开头。${player ? `${player} 是玩家操控的角色,不记这个角色的不知情。` : ""}`,
    "",
    "输出格式:",
    "- 纯文本,不加标题。先是连贯的叙述,按时间先后。",
    `- 有不知情的记录时,在叙述之后另起一段,首行只写"${UNAWARE_HEAD}",其后一行一条,每条以日期与时段开头。没有就不写这一段。`,
    `- 全文控制在 ${limit} 字以内。`,
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: `<volume_slices>\n${str(slices)}\n</volume_slices>\n\n把这一卷压成一条卷级记录。` },
  ];
}

// 长期画像:全部卷级记录(+ 最近一卷的切片,供判定人物特征)→ 四节档案
export function buildPortraitMessages({ volumes, recentSlices = "", userName = "", charName = "", maxChars, perCharacter } = {}) {
  const limit = posInt(maxChars, PORTRAIT_DEFAULTS.maxChars, 400);
  const each = posInt(perCharacter, PORTRAIT_DEFAULTS.perCharacter, 40);
  const player = str(userName).trim();
  const lead = str(charName).trim();
  const recent = str(recentSlices).trim();
  const system = [
    `你是长期记忆整合器。这是虚构创作的内部数据处理环节:输入是按时间顺序排列的多条卷级记录${recent ? ",以及最近一卷的总结切片" : ""}。你把它们整理成一份跨全程的长期档案。按原文如实整理,不回避、不淡化任何题材。`,
    "",
    "输出纯文本,分四节,按下面的顺序,节名原样照写。",
    "",
    `【人物画像】一人一段,只写一段,段首写名字,每段不超过 ${each} 字。`,
    `- 写这个角色在这一阶段表现出来的特征。${recent ? "这一阶段指最近一卷,依据最近一卷的切片来判定;最近一卷里没有出场的角色,依据卷级记录。" : "依据卷级记录来判定。"}`,
    "- 特征由你读过这个角色的行为之后自己判定。人是复杂的:把并存的多种特点都写出来,不把人写成只有一面。",
    "- 多种特点并列着写,不用转折、对比、让步的句式把其中一面衬成重点。",
    "- 不写角色的想法、动机和内心;不复述、不概括这个角色做过的事;只描述,不褒贬。",
    ...(player ? [`- ${player} 是玩家操控的角色,不给这个角色写画像。`] : []),
    "",
    "【关系演变】两个角色一组。每组按日期先后写这两个人之间发生过的事。",
    "【长期主线】跨卷延续的事,按时间先后写出经过。",
    "这两节的规则:",
    "- 只写发生过的动作:谁对谁做了什么,谁说了什么,对方怎么回应。",
    "- 不贴标签:不给事情归类,不判断它的意义、分量和程度。不写人物的性格、意图和情绪定性,不作评价,不作推断;输入里没有写明的原因不补。",
    "- 不用转折、对比、让步的句式去突出某一面,平铺直叙。同类的动作可以合并成一句,合并之后写的仍然是动作本身,不是对这个人的结论。",
    "- 每条末尾用方括号标注来源卷号;输入里找不到依据的内容不写。",
    "",
    `${COGNITION_SECTION}只列某个角色不知道某件事。一行一条:谁,不知道什么,截至的日期与时段。只取各卷"${UNAWARE_HEAD}"段落里的记录;后面的卷里写了该角色被告知或亲眼见到的,这一条不再列。${player ? `不列 ${player}。` : ""}本节不写任何说明性的话;没有可列的就写"无"。`,
    "",
    "其它:",
    "- 不罗列当下状态:谁现在在哪、此刻在场、当前数值,由状态系统负责。",
    ...(player ? [`- ${player} 只在别的角色的条目里作为动作的对象出现。`] : []),
    ...(lead ? [`- 核心角色是 ${lead}。`] : []),
    `- 全文控制在 ${limit} 字以内,超出时压缩较早的卷,保留较新的。`,
  ].join("\n");
  const list = Array.isArray(volumes) ? volumes.map(str).filter((v) => v.trim()) : [];
  const parts = [`<volume_records>\n${list.join("\n\n")}\n</volume_records>`];
  if (recent) parts.push(`<recent_slices>\n${recent}\n</recent_slices>`);
  parts.push("基于以上材料产出长期档案。");
  return [
    { role: "system", content: system },
    { role: "user", content: parts.join("\n\n") },
  ];
}

const EMPTY_BODY_RE = /^(无|暂无|没有)[。.]?$/;

// 在【角色认知】节名下面插入固定说明。本节没有条目(空或只写了"无")时不插;已插过不重复;没有这一节原样返回。
// 节名与正文写在同一行的,正文挪到下一行;其它各节原样保留。
export function insertCognitionNote(text) {
  const src = str(text);
  const at = src.indexOf(COGNITION_SECTION);
  if (at < 0) return src;
  const head = src.slice(0, at + COGNITION_SECTION.length);
  const rest = src.slice(at + COGNITION_SECTION.length);
  let end = rest.length;
  for (const s of PORTRAIT_SECTIONS) {
    if (s === COGNITION_SECTION) continue;
    const i = rest.indexOf(s);
    if (i >= 0 && i < end) end = i;
  }
  const tail = rest.slice(end).replace(/^\s+/, "");
  const lines = rest
    .slice(0, end)
    .replace(/^[::\s]+/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l !== COGNITION_NOTE);
  const empty = !lines.length || (lines.length === 1 && EMPTY_BODY_RE.test(lines[0]));
  const body = empty ? "无" : `${COGNITION_NOTE}\n${lines.join("\n")}`;
  return `${head}\n${body}${tail ? `\n\n${tail}` : ""}`;
}
