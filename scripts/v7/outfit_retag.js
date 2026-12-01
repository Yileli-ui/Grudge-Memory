// 按改后的中文穿着重写英文服饰tag(10/6 用户定):调一次副模型,给它看改前的中文穿着、现有的服饰tag、
// 改后的中文穿着,让它在现有标签的基础上改出新标签。本文件只放消息组装与回复解析,纯函数,没有顶层副作用;
// 请求与写入由面板经宿主完成。写给模型的文字不带任何样例。

export const RETAG_MAX = 2000;

const RETAG_SYSTEM = [
  "你是服装标签编辑员。任务:一位角色的中文穿着描述被修改了,按修改前后的差异,改写她现有的英文服装标签。",
  "规则:",
  "一、以现有的英文服装标签为底稿,只改与差异有关的部分;没有变化的标签原样保留,顺序不变。",
  "二、修改后新出现的服装、颜色、材质、配饰或穿着状态,写成对应的英文服装标签加进去;修改后已不存在的,删去对应的标签。",
  "三、现有标签为空时,按修改后的中文穿着写出完整的英文服装标签;修改前后的中文穿着相同时,按中文穿着核对现有标签,补上缺少的,删去对不上的。",
  "四、只写服装、配饰与穿着状态,不写发型、五官、身材与妆容。",
  "五、标签用英文,标签之间用英文逗号加一个空格分隔,单词之间用空格,不用下划线,不写通配符。",
  "六、只输出一行改写后的完整标签,不加任何说明、引号或代码围栏。",
].join("\n");

const NONE = "(无)";

function text(v) {
  return typeof v === "string" && v.trim() ? v.trim() : NONE;
}

// input:{name, oldWear, tags, newWear}
export function buildRetagMessages(input = {}) {
  const user = [
    `【角色】${text(input.name)}`,
    `【修改前的中文穿着】${text(input.oldWear)}`,
    `【现有的英文服装标签】${text(input.tags)}`,
    `【修改后的中文穿着】${text(input.newWear)}`,
    "请输出改写后的完整英文服装标签。",
  ].join("\n");
  return [
    { role: "system", content: RETAG_SYSTEM },
    { role: "user", content: user },
  ];
}

const CJK = /[㐀-鿿豈-﫿]/;

// 回复解析:去代码围栏与首尾引号,取第一条像标签的行;全角逗号换成英文逗号,多余空白收拢,
// 逗号前后统一成", "。含中文、没有英文字母或为空时判为失败
export function parseRetagReply(raw) {
  const s = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/```[a-z]*\n?/gi, "");
  const lines = s
    .split("\n")
    .map((l) => l.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim())
    .filter(Boolean);
  const line = lines.find((l) => /[a-z]/i.test(l) && !CJK.test(l));
  if (!line) {
    const reason = !lines.length ? "回复为空" : lines.some((l) => CJK.test(l)) ? "回复含中文,不是英文标签" : "回复里没有英文标签";
    return { ok: false, reason };
  }
  const tags = line
    .replace(/[，、]/g, ",")
    .split(",")
    .map((t) => t.replace(/_/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(", ");
  if (!tags) return { ok: false, reason: "回复里没有英文标签" };
  return { ok: true, tags: Array.from(tags).slice(0, RETAG_MAX).join("") };
}
