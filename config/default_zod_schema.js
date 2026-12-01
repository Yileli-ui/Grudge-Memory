// 文件路径: Grudge-Memory/config/default_zod_schema.js
// 用户自定义版本 v4(2026-05-26):适配 status prompts schema v2
//
// v3→v4 变更:
//   - 数值字段支持新复合字符串格式 "数字 (等级原句)"
//   - 加「基本设定」字段(字符串)
//   - 加「在场追踪」字段(子对象:状态/上次在场时间/离场时长)
//   - 加「债务」字段(事件列表,不再是数值字典里的子项)
//   - 加「世界.时间」字段(字符串)
//   - 加「世界.事件追踪」字段(事件对象列表)
//   - 观念清理:删 抑制驱动 / 支配服从倾向 / 道德负债容忍度
//   - 心理弧线 main 字段不变,passthrough 兼容旧数据
//
// 设计原则(继承 v3):
//   - 已知字段类型仍严格(枚举/字符串/数字)
//   - 未知字段全部 .passthrough() 静默保留,不拦 AI
//   - 数值类型兼容老格式(纯数字/增量字符串)+ 新格式(复合字符串)
//
// v6(2026-06-02):系统性根治"期望 string 实际数组"拦截 —— 不再逐字段打地鼠,
//   所有 string 字段统一 stringFlex(数组自动 join("、"));所有 string 数组字段
//   统一 stringArrayLike(单字符串/字典自动转数组)。LLM 任何形态输出都不再误拦。
export const SCHEMA_VERSION = 7; // v7(2026-06):新增顶层 角色档案 区(chara_sheet 承接,DNA 方括号格式还原)
export const defaultZodScript = `
// v6 人际数值(好感度/怨恨/声誉)整组删除,观念字段也已删;老数据残留靠根 passthrough 不报错,GC 校准时清掉
// numOrLevel 仅 _user.持有金钱 还在用(数字/增量字符串/null)
const numOrLevel = z.union([
  z.number(),   // 不限整数:持有金钱 带小数(如 54031.27)完全合法。.int() 是旧人际数值(0-100)时代的残留假设,曾整轮拦截过真实更新
  z.string(),
]).nullable();

// 🛡️ 兜底:LLM(尤其 gemini-flash-lite)经常把"本应是数组"的字段(债务)
// 写成 object,触发 Zod "期望数组,实际 object" 拦截。这里 preprocess 自动把 object 转数组:
//   {evt1:{...}, evt2:{...}} 字典 → 取 values [{...},{...}]
//   {事件id:.., 标题:..}     单对象 → 包成 [{...}]
const arrayLike = (itemSchema) =>
  z.preprocess((val) => {
    if (val === null || val === undefined || Array.isArray(val)) return val;
    if (typeof val === "object") {
      const vals = Object.values(val);
      return vals.length && vals.every((v) => v && typeof v === "object") ? vals : [val];
    }
    return val;
  }, z.array(itemSchema).nullable().optional());

// 字符串数组兜底(环境设定/规则设定):
//   单字符串 → [字符串];字典 {0:"a",1:"b"} → 取 values;数组/null 原样
const stringArrayLike = z.preprocess((val) => {
  if (val === null || val === undefined || Array.isArray(val)) return val;
  if (typeof val === "string") return [val];
  if (typeof val === "object") return Object.values(val);
  return val;
}, z.array(z.string()).nullable().optional());

// 通用字符串兜底:LLM 对任何"语义上是多条内容"的字段(NSFW癖好/物品表/人情债/
// 防御机制可多选…)都可能输出数组,这是合理行为不该拦 —— 数组自动 join 成
// 顿号连接的单字符串。v7 起 schema 所有 string 字段统一用这个,不再逐个打地鼠。
const stringFlex = z.preprocess((val) => {
  if (Array.isArray(val)) return val.filter(Boolean).map(String).join("、");
  // object 兜底:LLM 偶尔把本应是字符串的字段写成 {a:..,b:..},取 values 顿号连接
  if (val && typeof val === "object") {
    const vals = Object.values(val).filter((v) => v != null && typeof v !== "object");
    if (vals.length) return vals.map(String).join("、");
  }
  return val;
}, z.string().nullish());

// 在场追踪:状态 / 上次在场时间 / 离场时长
const presenceTrackingSchema = z.object({
  状态: stringFlex,         // 在场 / 离场
  上次在场时间: stringFlex,
  离场时长: stringFlex,
}).partial().passthrough();

// 债务事件项:内容 / 方向 / 性质 / 发生时间
const debtEventSchema = z.object({
  内容: stringFlex,
  方向: stringFlex,
  性质: stringFlex,
  发生时间: stringFlex,
}).partial().passthrough();

// 女性角色 schema:加 基本设定 / 在场追踪 / 债务列表
const femaleCharSchema = z.object({
  基本设定: stringFlex,
  在场追踪: presenceTrackingSchema.optional(),
  身体状态: stringFlex,
  身体详情: stringFlex,
  穿着: stringFlex,
  衣柜: stringFlex,           // 累积服装清单(受删除保护)
  服饰tag: stringFlex,        // 由 outfit_state 代码写入的当前服装 Danbooru tag(受保护)
  妆容: stringFlex,
  认知: stringFlex,
  人情债: stringFlex,
  物品表: stringFlex,
  NSFW癖好: stringFlex,
  NSFW经历: stringFlex,
  位置与活动: stringFlex,
  债务: arrayLike(debtEventSchema),       // 事件列表(object 写法自动兜底转数组)
}).partial().passthrough().nullable();

// 男性角色 schema:同样加 基本设定 / 在场追踪 / 债务列表
const maleCharSchema = z.object({
  基本设定: stringFlex,
  在场追踪: presenceTrackingSchema.optional(),
  身体状态: stringFlex,
  穿着: stringFlex,
  衣柜: stringFlex,           // 累积服装清单(受删除保护)
  物品表: stringFlex,
  位置与活动: stringFlex,
  债务: arrayLike(debtEventSchema),
}).partial().passthrough().nullable();

// 世界 schema
const worldSchema = z.object({
  百科: stringFlex,
  环境设定: stringArrayLike,                                          // v6 新增:环境硬约束列表
  规则设定: stringArrayLike,                                          // v6 新增:规则/禁忌/机制列表
  力量动态: stringFlex,
  当前地点: stringFlex,
  社会事件: stringFlex,
  媒体焦点: stringFlex,
  天气: stringFlex,
  时间: stringFlex,                                          // 新增
  氛围标签: z.enum(['Daily', 'Event', 'Mechanism', 'Rule', 'Sexual']).optional(),
}).partial().passthrough();

// _user 3 字段
const userSchema = z.object({
  信息: stringFlex,
  持有物品: stringFlex,
  持有金钱: numOrLevel.optional(),
}).partial().passthrough();

// _char 兼容槽({{char}} 宏对应):完全不锁结构
const charSchema = z.object({}).passthrough().nullable();

// 角色档案(v7 新增):<chara_sheet> 块的逐字承接区。
// DNA 若被 LLM 输出成数组,按原文方括号格式还原 "[a, b, c]"(逐字优先,
// 不用顿号 join —— 它是下游生图系统的英文 tag 输入)
const dnaFlex = z.preprocess((val) => {
  if (Array.isArray(val)) return "[" + val.filter(Boolean).map(String).join(", ") + "]";
  if (val && typeof val === "object") {
    const vals = Object.values(val).filter((v) => v != null && typeof v !== "object");
    if (vals.length) return "[" + vals.map(String).join(", ") + "]";
  }
  return val;
}, z.string().nullish());

const charaSheetSchema = z.object({
  基调: stringFlex,
  记忆点: stringFlex,
  DNA: dnaFlex,
}).partial().passthrough().nullable();

// 根 schema:passthrough → AI 写新顶层不拦
return z.object({
  世界: worldSchema.optional(),
  _user: userSchema.optional(),
  _char: charSchema.optional(),
  女性角色: z.record(z.string(), femaleCharSchema).optional(),
  男性角色: z.record(z.string(), maleCharSchema).optional(),
  角色档案: z.record(z.string(), charaSheetSchema).optional(),
}).partial().passthrough();
`;
