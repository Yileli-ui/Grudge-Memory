// 文件路径: Grudge-Memory/config/default_rag_strategy.js
// 用户自定义版本 v7(2026-05-26)
//
// v6 → v7 变更(2026-05-26):
//   - period 桶 label 从 Period(月经期)改成 Ovulation(排卵期/易孕期)
//   - duration 5 / range_before 0 / range_after 0(只用易孕期窗口本身,不要前后扩)
//   - virtual_time_mode: false → true(用 状态变量.世界.时间 算周期,不用现实时间)
//   - 总结预设需要把 [Period] tag 规则换成 [Ovulation] tag 规则(用户手动改 / 我可以帮)
//
// v5 → v6 变更:
//   - 重新启用 period 桶
//
// 历史:
// v4 → v5:删 period(用户当时说不要)
// v5 → v6:用户改主意要生理,重新启用 period
//
// period_config.events 字段说明(每条 = 一种周期):
//   label:触发的 tag(总结预设里需要给生理相关切片打这个 tag)
//   start_date:某次周期的开始日(YYYY-MM-DD 或 MM-DD 格式)
//   cycle_length:周期总长(天),默认 28(标准月经周期)
//   duration:经期活跃天数,默认 5
//   range_before:经前 PMS 天数,默认 2
//   range_after:经后 aftercare 天数,默认 2
//
// 当今天日期落在 (经前 / 经期 / 经后) 任一窗口内,记恶会触发该 label tag,
// 召回所有带此 tag 的总结切片
export const SCHEMA_VERSION = 7;
export const defaultRagStrategy = {
  version: 7,

  base_count: 4,
  min_score: 0.2,
  recent_weight: 0.05,

  strategy_settings: {
    candidate_multiplier: 5,

    important: {
      labels: ["Important"],
      count: 5,
    },
    period: {
      labels: ["Ovulation"],
      count: 1,    // v7:换成排卵期
    },
    status: {
      labels: ["Daily", "Event", "Mechanism", "Rule", "Sexual"],
      count: 3,
      rules: [
        { tag: "Daily",     path: "世界.氛围标签", op: "eq", value: "Daily" },
        { tag: "Event",     path: "世界.氛围标签", op: "eq", value: "Event" },
        { tag: "Mechanism", path: "世界.氛围标签", op: "eq", value: "Mechanism" },
        { tag: "Rule",      path: "世界.氛围标签", op: "eq", value: "Rule" },
        { tag: "Sexual",    path: "世界.氛围标签", op: "eq", value: "Sexual" },
      ],
    },
    special: {
      count: 1,
    },
    diversity: {
      count: 2,
    },
  },

  // 节日仍不用
  holidays: [],

  // v7:换成排卵期触发(易孕期窗口)
  // start_date 是 demo,用户需在记恶面板改成想要的排卵日起点
  period_config: {
    enabled: true,
    events: [
      {
        label: "Ovulation",
        start_date: "1-1",         // demo:排卵日锚点(请改成你想要的日期)
        cycle_length: 28,           // 标准月经周期
        duration: 5,                // 易孕期持续 5 天
        range_before: 0,
        range_after: 0,
      },
    ],
  },
  distributed_retrieval: true,
  // v7:虚拟时间模式默认开,记恶用状态变量里 世界.时间 算周期,不用现实时间
  virtual_time_mode: true,
};
