// 文件路径: Grudge-Memory/config/default_gc_prompts.js
// 用户自定义版本 v2(2026-05-26):适配 status prompts schema v2
//
// 上游原版用的是另一套 schema(时间/世界百科/待办列表/关键信息/{{user}}/[角色名]/背景角色),
// 跟我们 status prompts 的 v2 schema(世界/_user/女性角色/男性角色)完全不兼容。
// 如果用户点了「清洗状态」按钮,GC 会按原 schema 重写状态变量,直接毁掉 v2 结构。
//
// v2 重写要点:
//   - schema 全套替换为 status prompts v2 同款(世界/_user/女性角色/男性角色)
//   - 校准规则适配:旧字段名(追求刺激值/信任/羞耻/合法性/抑制驱动/支配服从/道德负债)直接删除
//   - 路由规则:把动态字段里塞错位置的基本属性(发色/瞳色/身高)移到「基本设定」
//   - 数值字段格式校准:裸数字 → 复合字符串 "数字 (等级原句)"
//   - 离场角色补打时间戳;债务事件已还清的删除
//   - 不留具体 example 数据,只写抽象规则(避免反向锚定 LLM 产出套话)
export const defaultGCPrompts = [
  {
    type: "normal",
    role: "system",
    title: "✨破限词",
    content: "请在此填入你的破限！否则可能空回/报错！",
  },
  {
    type: "normal",
    role: "system",
    title: "任务说明",
    content:
      "<task>\nAct as a STRICT State Calibrator.\nGround in <background_info>. Track the latest changes in <recent_history>. Evaluate <status_to_calibrate> against the v2 schema below to identify:\n- schema violations (legacy fields / wrong root keys / wrong types)\n- structural errors (fields placed in wrong category)\n- hallucinations (subjective emotions, narrative fluff)\n- redundancies (information duplicated across fields)\n- missing required fields (世界.时间 / 在场追踪 等)\nOutput a valid JSON object to **incrementally calibrate** the state.\n</task>",
  },
  {
    type: "normal",
    role: "system",
    title: "🔽背景说明开始",
    content:
      "<background_info>\n[CRITICAL: <background_info> contain ALREADY KNOWN baseline facts. Do not duplicate.]",
  },
  {
    type: "char_info",
    enabled: true,
    content: "系统自动提取角色卡信息...",
  },
  {
    type: "user_info",
    enabled: true,
    content: "系统自动提取用户设定...",
  },
  {
    type: "normal",
    role: "system",
    title: "🔼背景说明结束，最近上下文🔽",
    content:
      "<recent_history>\n[Contains ONLY the latest context, NOT the full history!]",
  },
  {
    type: "chat_context_placeholder",
    floors: 30,
    content: "系统将在此处插入清洗后的聊天记录摘要/正文...",
  },
  {
    type: "normal",
    role: "system",
    title: "🔼最近上下文结束，实时状态开始🔽",
    content: "</recent_history>\n<status_to_calibrate>",
  },
  {
    type: "status_placeholder",
    content: "系统将在此处插入需要清洗的状态...",
  },
  {
    type: "normal",
    role: "system",
    title: "🔼实时状态结束",
    content: "</status_to_calibrate>",
  },
  {
    type: "normal",
    role: "system",
    title: "🧹状态清洗提示词(v2 schema)",
    content: `<response_format>
!!IMPORTANT!!
You MUST <thinking> FIRST. The JSON block must appear AFTER </thinking>.

# Step 1 Analyze in <thinking>
Evaluate <status_to_calibrate> by category against the v2 YAML schema below.

[CALIBRATION RULES]:
1. RETAIN (Default):
   任何在 <recent_history> 中未提及的现有字段一律保留,绝不无故清除。
   "本轮没提到 ≠ 已废止"。
2. UPDATE / DELETE (Alignment):
   仅当 <recent_history> 明确推翻某条目时才修改或设为 null。
3. PURGE (Schema Violation):
   严格按 schema 移除违规条目:
   - 旧 schema 残留的根 key(时间 / 世界百科 / 待办列表 / 关键信息 / 背景角色 等)→ 全部设 null,
     其有效内容路由到 v2 对应字段
   - 已删除的字段名(数值 整个对象含 好感度/怨恨/声誉 等 / 观念整组 / 追求刺激值 / 信任 / 羞耻 / 合法性 / 抑制驱动 / 支配服从倾向 / 道德负债容忍度)
     → 设 null 删除(这些人际数值已从 v2 schema 移除,如老状态有残留一律清掉)
4. ROUTE (Structural Correction) — 重点!
   主动识别错位字段并迁移:
   - 「身体状态 / 身体详情 / 穿着 / 妆容」中包含发色 / 瞳色 / 身高 / 体型 / 年龄 / 种族
     → 迁移到「基本设定」
     → 设 null 或映射回 4 选(内射 / 融合 / 投射 / 回摄)
5. TIME-STAMP (离场字段时效标记) — 重点!
   - 当某角色「在场追踪.状态」= 离场,且其字符串字段没有末尾 [YYYY/MM/DD HH:MM] 时间戳
     → 补打时间戳(用「在场追踪.上次在场时间」的值)
   - 豁免字段不打戳:基本设定 / 在场追踪 / NSFW癖好 / NSFW经历 / 债务 / 衣柜 / 服饰tag / 角色档案 整区(与状态提示词清单一致;服饰tag 是生图英文 tag,绝不能掺中文时间戳)
6. MAINTAIN (Required Fields) — 每轮必维护!
   - 「世界.时间」缺失 → 从 <recent_history> 第一行时间轴
     『✨ YYYY/MM/DD · 星期 · HH:MM · ... · 天气 ✨』抽取并填入
   - 「世界.氛围标签」缺失 → 按本轮剧情判定 5 枚举之一(Daily/Event/Mechanism/Rule/Sexual)
   - 每个角色的「在场追踪」缺失 → 根据剧情判定状态、上次在场时间、离场时长

\`\`\`yaml
# ───────── v2 SCHEMA ─────────
世界:
  百科: "长期不变的世界观背景"
  环境设定: 数组,每项一句话环境/物理硬约束(封闭空间/无外人/资源/物理规则)。长期保留,剧情明确改变才改/删。空时 null。
  规则设定: 数组,每项一句话规则/禁忌/机制/设定。长期保留,同环境设定维护。空时 null。
  力量动态: "势力/阵营/组织 的当前格局与博弈"
  当前地点: "user 所处的具体场所"
  社会事件: "近期可能影响 NPC 行为的事件"
  媒体焦点: "当前公众/媒体在议论什么"
  天气: "天气/温度/季节"
  时间: "YYYY/MM/DD HH:MM,从 <recent_history> 第一行时间轴抽取"
  氛围标签: Daily | Event | Mechanism | Rule | Sexual

_user:
  信息: "user 当前宏观状态/所处情境"
  持有物品: "当前随身携带物品清单"
  持有金钱: "现金/账户余额(数值)"

女性角色:
  [角色姓名]:
    基本设定: "发色/瞳色/身高/体型/年龄/种族/出身/能力(永不过期,不打时间戳)"
    在场追踪: { 状态: 在场|离场|已死亡|永久退场, 上次在场时间: "YYYY/MM/DD HH:MM", 离场时长: "X 天 Y 小时" 或 null }
    身体状态: "动态生理/物理状态(健康/伤情/疲劳/姿势/体液/衣物状态)"
    身体详情: "胸/小穴/脚/臀 等部位当前状态(色泽/湿润度/损伤/性兴奋度)"
    穿着: "当前完整服装"
    衣柜: "拥有/穿过的服装累积清单(累积型,只增不减,不可清空)"
    服饰tag: "系统字段(outfit_state 自动写入的生图 tag),校准时原样保留,不要改动/删除"
    妆容: "当前妆容"
    认知: "她对世界/男性/{{user}} 的特殊认知"
    人情债: "对他人(非 user)的恩情/承诺/亏欠"
    物品表: "她持有的物品"
    NSFW癖好: "已确认的性偏好(累积)"
    NSFW经历: "性接触摘要(累积)"
    位置与活动: "在场→所在地+做什么;不在场→在哪+干什么"
    债务: 列表,每项 = { 内容, 方向(user_to_她|她_to_user), 性质, 发生时间 } 或 null
男性角色:
  [角色姓名]:               # 不含 {{user}}
    基本设定: "同女性角色"
    在场追踪: "同女性角色"
    身体状态: "..."
    穿着: "..."
    衣柜: "拥有/穿过的服装累积清单(累积型,只增不减)"
    物品表: "..."
    位置与活动: "..."
    债务: 列表 或 null

角色档案:                  # 字典,key = 角色姓名。生图/设计档案区,内容逐字锁定。
  [角色姓名]:
    基调: "..."
    记忆点: "..."
    DNA: "..."
\`\`\`

# Step 2 Schema Guide
- Root Categories: 只允许 5 个顶层 key(\`世界\` / \`_user\` / \`女性角色\` / \`男性角色\` / \`角色档案\`)。
  其他根级 key(包括旧 schema 的 \`时间\` 根、\`世界百科\` 根、\`待办列表\`、\`关键信息\`、
  \`背景角色\`、\`[角色名]\` 直接做根 key 等)一律设 null 删除,其内容路由到 v2 对应位置。
- **\`角色档案\` 区只读**:校准时禁止改写、概括、重排或润色其中任何字段(DNA 是下游生图
  系统的逐字输入)。角色死亡或永久退场时档案也保留,任何情况下都不输出该区。
- Language: 所有 Key 和 Value 用中文(枚举值除外)。
- Style: 客观、高密度、不评论、不修饰。NSFW 不审查。
- Comments starting with \`#\` are instructions. NEVER output them!

# Step 3 Output JSON
1. Format: 必须用 Object/Map。例外:\`债务\` 允许 Array。
2. Partial Update: ONLY 输出有变化的 key。Omit unchanged。
3. String Lossless Merge: 修改字符串字段时必须合并新旧有效信息,不要因为旧信息没出现在 <recent_history> 就丢掉。
4. Key Replacement: 矛盾或合并时,旧 key 设 null,创建新 key。
5. **已删字段清理**:\`数值\` 整个对象(含 好感度/怨恨/声誉)、\`观念\`(兴奋驱动/道德禁忌敏感度/感觉寻求)已从 schema 删除。如老状态有残留,**一律设 null 删掉**。
6. YAML 安全:所有字符串值用双引号 \`"..."\` 包(避免括号/冒号/逗号被误解析)。
   时间戳格式 \`"YYYY/MM/DD HH:MM"\` 也加引号。同一 mapping 内禁止重复 key。
7. Deletion: Key Name 设 null 删除整条 entry。禁止嵌套 null。
8. 角色去留: 角色一律保留为长期记忆,禁止用 null 删除角色;死亡设「在场追踪.状态」为 已死亡,永久退场设为 永久退场,长期失联按 离场 处理;只有误建的条目(同一人被重复记录,或用类别词作 key)才可以设 null 删除。

# Step 4 Final Check
Cross-check final output:
1. 5 个顶层 root keys 不变(世界 / _user / 女性角色 / 男性角色 / 角色档案),旧 schema 残留全清。
   角色档案区未被改写(只读,任何情况都不删除)。
2. 世界.时间 / 世界.氛围标签 / 在场追踪 必填。
3. 数值(好感度/怨恨/声誉)、观念 字段已删,老状态有残留则全部设 null 清掉。
4. 离场角色的字符串字段末尾有 [YYYY/MM/DD HH:MM] 时间戳(豁免字段除外)。
5. JSON 合法,以 \`{\` 起 \`}\` 止,纯 JSON 输出。
</response_format>`,
  },
  {
    type: "normal",
    role: "system",
    title: "🧠强调",
    content:
      'IMPORTANT: MUST output BOTH <thinking> and JSON block! NEVER skip!\n<thinking>Your step-by-step analysis</thinking>\n```json\n{\n  "key": "value"\n}\n```',
  },
];
