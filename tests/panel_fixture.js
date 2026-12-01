// 面板静态测试页与页面单测共用的夹具(设计 D10 三 2)。全部文字是占位串;PROBE、PROBE_B 故意带尖括号,
// 面板必须把它们当文字显示,绝不能被解析成标签(静态自检与单测都查这一点)。
// 夹具聊天:12 个 AI 楼与其间的用户楼,含隐藏楼、多 swipe 楼、继承楼、错位楼、正文被编辑的楼、v6 写入的楼、
// 无 $meta 的旧楼、带待确认删除与带入横幅的最新状态楼、最新 AI 楼尚无快照的两个变体(倒计时中、抽取失败)、
// 未启用模块(势力簿)的残留数据;快照含全部核心根、三个模块、锁、覆盖层、淘汰记录、四类丢弃记录、时效表、
// 有效与无效的概览。
// 本文件还兼作静态测试页里的"假 status_logic":测试页用 import map 把 ../scripts/status_logic.js 指到这里,
// 面板宿主与工具页取到的就是本文件导出的同名函数,只记录调用、不写任何数据。
// 没有顶层副作用:假环境由 installFixtureEnv 显式装上。
import { hashText, normalizeFloorBody } from "../scripts/utils.js";
import { encodePathKey, itemToken } from "../scripts/v7/paths.js";
import { diffViews } from "../scripts/panel/panel_data.js";

export const PROBE_TAG = "gp-probe";
export const PROBE = "<gp-probe>占位探针</gp-probe>";
export const PROBE_B = '<b data-gp-probe="1">占位粗体</b>';
export const PROBES = Object.freeze([PROBE, PROBE_B]);

// 经典皮肤模板(卡上声明的原始 HTML;字段值由 panel_classic 转义代入)。百科里带尖括号探针:经典页也要把它
// 以文字显示,测试页的静态自检在经典页上同样有据可查
export const CLASSIC_TEMPLATE =
  '<style>.cls-box{border:1px dashed currentColor;padding:4px}</style><div class="cls-box">{{世界.时间}} · {{世界.当前地点}}</div><div class="cls-box">{{世界.百科}}</div>';

export const F1 = "占位女甲";
export const F2 = "占位女乙";
export const F3 = "占位女丙";
export const F4 = "占位女丁";
export const M1 = "占位男甲";
export const M2 = "占位男乙";
export const EXTRA_PRESENT = Object.freeze(["占位女戊", "占位女己", "占位女庚", "占位女辛", "占位女壬"]);
export const PLACE_A = "占位甲地";
export const FACTION_A = "占位甲派";
export const GOAL_A = "占位目标甲";
export const GOAL_B = "占位目标乙";
export const ANCHOR_A = "锚词甲";

export const IDX = Object.freeze({
  first: 0,
  legacy: 4,
  v6: 6,
  hidden: 8,
  inherited: 10,
  multiSwipe: 12,
  misaligned: 14,
  edited: 16,
  old: 18,
  latestStatus: 20,
  latestAi: 22,
});

const P = (s) => `占位-${s}`;
const K = (...segs) => encodePathKey(segs);
export const rawHash = (t) => hashText(normalizeFloorBody(t));
export const bodyOf = (t) => normalizeFloorBody(t);
const AT = "2000-01-01T00:00:00.000Z";

// "f" + 12 位小写十六进制
export function uidOf(n) {
  return `f${(0xa00000000000 + n).toString(16)}`;
}

export function sendDateOf(i, k = 0) {
  return `占位时刻-${i}-${k}`;
}

function timeOf(i) {
  const h = String(8 + (i % 12)).padStart(2, "0");
  return `2000/01/02 ${h}:00`;
}

// ------------------------------------------------------------------ 业务数据

function fullFemale(i, state) {
  return {
    别称: [P("别称一"), `${P("别称二")} ${PROBE_B}`],
    基本设定: `${P("基本设定")} ${PROBE}`,
    在场追踪: { 状态: state, 上次在场时间: timeOf(i), 离场时长: "" },
    身体状态: P(`身体状态${i}`),
    身体详情: P("身体详情"),
    穿着: P(`穿着${i}`),
    衣柜: `${P("衣柜一")}；${P("衣柜二")}、${P("衣柜三")}`,
    服饰tag: P("服饰tag"),
    妆容: P("妆容"),
    认知: P("认知"),
    人情债: P("人情债"),
    物品表: P("物品表"),
    NSFW癖好: P("癖好"),
    NSFW经历: P("经历"),
    位置与活动: `${P("位置")}·${PLACE_A}`,
    债务: [
      { 内容: `${P("债务一")} ${PROBE}`, 方向: `${P("主体")}_to_user`, 性质: "金钱", 发生时间: timeOf(i) },
      { 内容: P("债务二"), 方向: `user_to_${P("对象")}`, 性质: "恩情" },
    ],
    当前动机: P("旧字段动机"),
  };
}

function bizFor(i, { v6Stamp = false } = {}) {
  const away = {
    ...fullFemale(i, "离场"),
    在场追踪: { 状态: "离场", 上次在场时间: timeOf(i - 2), 离场时长: P("两小时") },
    身体状态: v6Stamp ? `${P("离场身体状态")}[2000/01/02 07:00]` : P("离场身体状态"),
  };
  const females = {
    [F1]: fullFemale(i, "在场"),
    [F2]: away,
    [F3]: { 别称: [P("丙别称")], 基本设定: P("丙设定"), 在场追踪: { 状态: "已死亡" } },
    [F4]: { 基本设定: P("丁设定"), 在场追踪: { 状态: P("怪状态") } },
  };
  for (const n of EXTRA_PRESENT) females[n] = { 基本设定: P(`${n}设定`), 在场追踪: { 状态: "在场" }, 位置与活动: P("别处") };
  return {
    世界: {
      百科: `${P("百科")} ${PROBE}`,
      环境设定: [P("环境设定一"), `${P("环境设定二")} ${PROBE_B}`, P("环境设定三")],
      规则设定: [P("规则设定一"), P("规则设定二")],
      力量动态: `${P("力量动态")} ${FACTION_A}`,
      当前地点: `${P("城")}·${PLACE_A}`,
      社会事件: P(`社会事件${i}`),
      媒体焦点: P("媒体焦点"),
      天气: P(`天气${i}`),
      时间: timeOf(i),
      氛围标签: i % 4 === 0 ? "Event" : "Daily",
      事件追踪: P("旧字段事件追踪"),
    },
    _user: { 信息: P("主角信息"), 持有物品: `${P("主角物品")} ${PROBE_B}`, 持有金钱: "100", 身体状态: P("主角旧字段") },
    女性角色: females,
    男性角色: {
      [M1]: { 别称: [P("男甲别称")], 基本设定: P("男甲设定"), 在场追踪: { 状态: "在场" }, 穿着: P("男甲穿着"), 认知: P("男甲认知") },
      [M2]: { 基本设定: P("男乙设定"), 在场追踪: { 状态: "永久退场" } },
    },
    角色档案: {
      [F1]: { 外观: P("外观"), 妆容: P("档案妆容"), DNA: `${P("DNA")} ${PROBE}` },
      占位孤档: { 外观: P("孤档外观") },
    },
    地点簿: {
      [PLACE_A]: { 所属: P("甲区"), 类型: "居所", 描述: `${P("甲地描述")} ${PROBE}`, 重要度: "核心" },
      占位乙地: { 所属: P("甲区"), 类型: "商业", 描述: P("乙地描述"), 重要度: "重要" },
      占位丙地: { 所属: "", 类型: P("怪类型"), 描述: P("丙地描述"), 重要度: "普通" },
    },
    // 势力簿在夹具设置里未启用:这是"未启用模块的残留数据"
    势力簿: {
      [FACTION_A]: { 描述: P("甲派描述"), 领袖: F3, 据点: P("甲派据点"), 状态: "存续" },
      占位乙派: { 描述: P("乙派描述"), 领袖: M1, 据点: P("乙派据点"), 状态: "存续" },
      占位丙派: { 描述: P("丙派描述"), 领袖: "", 据点: "", 状态: "覆灭" },
    },
    近期目标: {
      [GOAL_A]: { 目标: `${P("目标甲")} ${PROBE}`, 进展: P("进展甲"), 锚词: [ANCHOR_A] },
      [GOAL_B]: { 目标: P("目标乙"), 进展: "", 锚词: ["锚词乙", "锚词丙"] },
    },
  };
}

function rowsFor(R) {
  return {
    地点簿: {
      [PLACE_A]: { born: R - 5, touched: R, visit_round: R, visits: 3, pin: true },
      占位乙地: { born: R - 4, touched: R - 1, visit_round: null, visits: 0 },
      占位丙地: { born: R - 2, touched: R - 2, visit_round: null, visits: 0 },
    },
    势力簿: {
      [FACTION_A]: { born: R - 6, touched: R, ended: null, check: true },
      占位乙派: { born: R - 5, touched: R - 1, ended: null, check: false, pin: true },
      占位丙派: { born: R - 7, touched: R - 3, ended: R - 3, check: false },
    },
    近期目标: {
      [GOAL_A]: { born: R - 2, hit_round: R - 1, miss: 0, last_hit: true, src: "模型" },
      [GOAL_B]: { born: R - 3, hit_round: R - 3, miss: 2, last_hit: false, src: "你" },
    },
  };
}

function baseMeta(i, body, R, extra = {}) {
  return {
    v: 2,
    pipeline: "v7",
    rev: 1,
    floor_uid: uidOf(i),
    round: R,
    raw_hash: rawHash(body),
    send_date: sendDateOf(i, 0),
    swipe_id: 0,
    model: P("模型"),
    attempts: 1,
    finish_reason: i % 6 === 0 ? "length" : "stop",
    usage: {
      prompt_tokens: 4000 + i * 10,
      completion_tokens: 300 + i,
      prompt_cache_hit_tokens: 3000 + i * 10,
      prompt_cache_miss_tokens: 1000,
      reasoning_tokens: 0,
    },
    // 每楼都带一份锁、覆盖层、淘汰记录与四类丢弃记录(最新状态楼另有完整的一套)
    locks: { [K("地点簿", PLACE_A)]: { scope: "row", until_round: null, at_round: R, at: AT } },
    lock_ops: [],
    overlay: { [K("_user", "持有金钱")]: { v: "100", del: false, src: "你", at: AT, rev: 1 } },
    rows: rowsFor(R),
    evicted: { 地点簿: [{ key: "占位旧地", row: { 描述: P("旧地描述") }, sys: { born: R - 5 }, reason: "超上限", round: R, at: AT }] },
    dropped: [
      { code: "locked", path: K("地点簿", PLACE_A, "描述"), line: 2, raw: P("被锁行"), source: "模型", policy: false, counted: true },
      { code: "bad_path", path: "", line: 3, raw: `${P("坏路径行")} ${PROBE}`, source: "模型", policy: false, counted: true },
      { code: "append_only", path: K("女性角色", F1, "衣柜"), line: 4, raw: P("衣柜改写"), source: "模型", policy: false, counted: true },
      { code: "缺概览", path: "", line: 0, raw: "", source: "模型", policy: true, counted: false },
    ],
    changes_src: { [K("世界", "时间")]: "m", [K("世界", "天气")]: "m", [K("世界", "社会事件")]: "m" },
    oplog: [],
    ts: { [K("女性角色", F2, "身体状态")]: { t: "2000/01/02 07:00", r: R - 1 } },
    incomplete: {},
    derive_notes: [],
    at: AT,
    ...extra,
  };
}

function briefOf(i, R, { to = uidOf(i), from = uidOf(i), src = "模型", text = null } = {}) {
  return { v: 1, text: text ?? `${P("概览")} #${i}`, round: R, from, to, range: [i, i], src, truncated: false, at: AT };
}

// 最新状态楼的完整 $meta:四级锁、覆盖层、淘汰、四类丢弃与覆盖层冲突、操作日志、带入来源、待确认删除
function latestMeta(i, body, R, envItem) {
  return baseMeta(i, body, R, {
    rev: 5,
    base_uid: uidOf(18),
    swipe_id: 1,
    send_date: sendDateOf(i, 1),
    locks: {
      [K("世界", "当前地点")]: { scope: "field", until_round: R + 3, at_round: R, at: AT },
      [K("世界")]: { scope: "module", until_round: null, at_round: R - 1, at: AT },
      [encodePathKey(["世界", "环境设定"], { atSeg: 1, kind: "t", id: itemToken(envItem) })]: { scope: "item", until_round: null, at_round: R, at: AT },
      [K("女性角色", F1)]: { scope: "row", until_round: null, at_round: R - 2, at: AT },
      [K("角色档案")]: { scope: "module", until_round: R + 1, at_round: R, at: AT },
      [K("地点簿", PLACE_A)]: { scope: "row", until_round: null, at_round: R, at: AT },
    },
    lock_ops: [{ k: K("世界", "当前地点"), op: "lock", scope: "field", until_round: R + 3 }],
    overlay: {
      [K("世界", "天气")]: { v: P(`天气${i}`), del: false, src: "你", at: AT, rev: 4 },
      [K("_user", "持有金钱")]: { v: "100", del: false, src: "你", at: AT, rev: 3 },
      [K("世界", "社会事件")]: { v: P(`社会事件${i}`), del: false, src: "指令", at: AT, rev: 5 },
      [K("世界", "氛围标签")]: { v: i % 4 === 0 ? "Event" : "Daily", del: false, src: "指令", at: AT, rev: 5 },
    },
    evicted: {
      地点簿: [{ key: "占位丁地", row: { 描述: P("丁地描述") }, sys: { born: R - 9 }, reason: "超上限", round: R, at: AT }],
      近期目标: [
        { key: "占位目标丙", row: { 目标: P("目标丙"), 锚词: ["锚词丁"] }, sys: { born: R - 4 }, reason: "闲置", round: R, at: AT },
        { key: "占位目标丁", row: { 目标: `${P("目标丁")} ${PROBE}`, 锚词: ["锚词戊"] }, sys: { born: R - 8 }, reason: "被取代", round: R - 3, at: AT },
      ],
    },
    dropped: [
      { code: "locked", path: K("世界", "当前地点"), line: 3, raw: `世界.当前地点 = ${PROBE}`, source: "模型", policy: false, counted: true },
      { code: "unknown_field", path: K("世界", "占位未知"), line: 4, raw: `${P("原始行")} ${PROBE_B}`, source: "模型", policy: false, counted: true },
      { code: "bad_enum", path: K("世界", "氛围标签"), line: 5, raw: P("坏枚举"), source: "模型", policy: false, counted: true },
      { code: "锚词非原文", path: K("近期目标", "占位目标戊"), line: 6, raw: P("策略行"), source: "模型", policy: true, counted: false },
      { code: "overlay_conflict", path: K("女性角色", F1, "穿着"), line: 0, raw: "", source: "你", policy: false, counted: true, detail: P("冲突说明") },
    ],
    changes_src: {
      [K("世界", "时间")]: "m",
      [K("世界", "天气")]: "u",
      [K("世界", "社会事件")]: "d",
      [K("世界", "氛围标签")]: "d",
      [K("女性角色", F1, "身体状态")]: "m",
      [K("女性角色", F1, "穿着")]: "m",
    },
    oplog: [
      {
        id: "op-占位-1",
        t: AT,
        src: "你",
        grp: null,
        grp_floors: null,
        rev_from: 3,
        rev_to: 4,
        undone: false,
        undo_of: null,
        big: false,
        ops: [{ k: K("世界", "天气"), b: P("旧天气"), a: P(`天气${i}`), bd: false, ad: false, ovb: null }],
      },
      // 一次自然语言修改同时改了两处:单条撤回只能动其中一处
      {
        id: "op-占位-2",
        t: AT,
        src: "指令",
        grp: null,
        grp_floors: null,
        rev_from: 4,
        rev_to: 5,
        undone: false,
        undo_of: null,
        big: false,
        ops: [
          { k: K("世界", "社会事件"), b: P("旧社会事件"), a: P(`社会事件${i}`), bd: false, ad: false, ovb: null },
          { k: K("世界", "氛围标签"), b: "Daily", a: i % 4 === 0 ? "Event" : "Daily", bd: false, ad: false, ovb: null },
        ],
      },
    ],
    derive_notes: [{ what: "世界.时间", reason: "时间以正文时间轴为准" }],
    origin: {
      kind: "swipe",
      from_floor_uid: uidOf(i),
      from_swipe: 0,
      from_send_date: sendDateOf(i, 0),
      from_raw_hash: rawHash(`正文占位 #${i}-0`),
      from_rev: 4,
      overlay_count: 2,
      overlay_copy: {},
      carried: false,
      at: AT,
    },
    pending_delete: [{ k: K("男性角色", M2), from: "模型", round: R, at: AT }],
  });
}

// ------------------------------------------------------------------ 消息

function aiMsg(i, bodies, variables, { swipeId = 0, hidden = false } = {}) {
  return {
    name: "占位角色",
    is_user: false,
    is_system: hidden,
    mes: bodies[swipeId],
    swipes: bodies.slice(),
    swipe_id: swipeId,
    send_date: sendDateOf(i, swipeId),
    swipe_info: bodies.map((_, k) => ({ send_date: sendDateOf(i, k) })),
    variables,
    extra: {},
  };
}

function userMsg(i) {
  const text = `输入占位 ${i} ${ANCHOR_A} 的内容 ${PROBE}`;
  return { name: "占位用户", is_user: true, is_system: false, mes: text, swipes: [text], swipe_id: 0, send_date: sendDateOf(i, 0), variables: [{}], extra: {} };
}

function v7Floor(i, R, opts = {}) {
  const body = `正文占位 #${i} ${PROBE}`;
  const data = { ...bizFor(i), $meta: baseMeta(i, body, R, opts.meta || {}) };
  const entry = { grudge_data: data };
  if (opts.brief !== false) entry.grudge_brief = briefOf(i, R, opts.brief || {});
  return aiMsg(i, [body], [entry], { hidden: !!opts.hidden });
}

// buildFixtureChat({variant}) → {chat, info}。variant:"countdown"(最新 AI 楼什么都没有,测试页开倒计时)|
// "failed"(最新 AI 楼只有种子,配一条失败记录)
export function buildFixtureChat({ variant = "countdown" } = {}) {
  const chat = [];
  const push = (m) => chat.push(m);
  // 0:开场白楼
  push(v7Floor(0, 1, { brief: { src: "你" } }));
  push(userMsg(1));
  // 2:普通 v7 楼
  push(v7Floor(2, 2));
  push(userMsg(3));
  // 4:没有 $meta 的旧楼(业务与前一楼不同,按自有快照显示)
  {
    const body = `正文占位 #4 ${PROBE}`;
    push(aiMsg(4, [body], [{ grudge_data: bizFor(4) }]));
  }
  push(userMsg(5));
  // 6:v6 写入的楼(v6 把时效戳写回值尾)
  {
    const body = `正文占位 #6 ${PROBE}`;
    const data = { ...bizFor(6, { v6Stamp: true }), $meta: { v: 1, pipeline: "v6", floor_uid: uidOf(6), raw_hash: rawHash(body), at: AT } };
    push(aiMsg(6, [body], [{ grudge_data: data }]));
  }
  push(userMsg(7));
  // 8:被总结隐藏的楼
  push(v7Floor(8, 3, { hidden: true }));
  push(userMsg(9));
  // 10:继承楼(没有自有快照)
  push(aiMsg(10, [`正文占位 #10 ${PROBE}`], [{}]));
  push(userMsg(11));
  // 12:多 swipe 楼,当前第 1 格;概览覆盖 #10 到 #12
  {
    const bodies = [0, 1, 2].map((k) => `正文占位 #12-${k} ${PROBE}`);
    const vars = bodies.map((b, k) => {
      const data = { ...bizFor(12), $meta: baseMeta(12, b, 4, { swipe_id: k, send_date: sendDateOf(12, k) }) };
      data.世界 = { ...data.世界, 天气: P(`天气12-${k}`) };
      return { grudge_data: data, grudge_brief: briefOf(12, 4, { from: `sd:${sendDateOf(10, 0)}` }) };
    });
    push(aiMsg(12, bodies, vars, { swipeId: 1 }));
  }
  push(userMsg(13));
  // 14:错位楼:两格变量互相记着对方的正文
  {
    const bodies = [0, 1].map((k) => `正文占位 #14-${k} ${PROBE}`);
    const vars = [0, 1].map((k) => ({
      grudge_data: { ...bizFor(14), $meta: baseMeta(14, bodies[1 - k], 5, { swipe_id: k, send_date: sendDateOf(14, k) }) },
    }));
    push(aiMsg(14, bodies, vars, { swipeId: 0 }));
  }
  push(userMsg(15));
  // 16:正文被编辑过的楼(记下的哈希对不上任何一格)
  {
    const body = `正文占位 #16 已编辑 ${PROBE}`;
    const data = { ...bizFor(16), $meta: baseMeta(16, "正文占位 #16 原文", 6) };
    push(aiMsg(16, [body], [{ grudge_data: data, grudge_brief: briefOf(16, 6) }]));
  }
  push(userMsg(17));
  // 18:普通旧楼;概览无效(to 指向别的楼)
  push(v7Floor(18, 7, { brief: { to: uidOf(99) } }));
  push(userMsg(19));
  // 20:最新状态楼,两格,当前第 1 格是新 swipe(带入横幅);第 0 格是原回复(带覆盖层)
  {
    const R = 8;
    const bodies = [0, 1].map((k) => `正文占位 #20-${k} ${PROBE}`);
    const biz0 = bizFor(20);
    const old = { ...biz0, $meta: baseMeta(20, bodies[0], R, { overlay: { [K("世界", "天气")]: { v: P("手改天气"), del: false, src: "你", at: AT, rev: 2 } } }) };
    const biz1 = bizFor(20);
    const cur = { ...biz1, $meta: latestMeta(20, bodies[1], R, biz1.世界.环境设定[1]) };
    push(
      aiMsg(
        20,
        bodies,
        [{ grudge_data: old }, { grudge_data: cur, grudge_brief: briefOf(20, R, { text: `${P("本楼概览")} ${PROBE}` }) }],
        { swipeId: 1 },
      ),
    );
  }
  push(userMsg(21));
  // 22:最新 AI 楼,尚无快照
  {
    const body = `正文占位 #22 ${PROBE}`;
    const vars =
      variant === "failed"
        ? [
            {
              grudge_seed: {
                v: 2,
                pipeline: "v7",
                kind: "regenerate",
                floor_uid: uidOf(22),
                rev: 0,
                locks: { [K("世界", "当前地点")]: { scope: "field", until_round: null, at_round: 8, at: AT } },
                origin: { from_floor_uid: uidOf(22), from_swipe: 0, from_send_date: sendDateOf(22, 0), from_raw_hash: rawHash(body), from_rev: 1, overlay_count: 1, overlay_copy: {}, at: AT },
                at: AT,
              },
            },
          ]
        : [{}];
    push(aiMsg(22, [body], vars));
  }
  return {
    chat,
    info: { ...IDX, variant, residualModule: "势力簿", enabledModules: ["近期目标", "地点簿"] },
  };
}

// 很长的聊天(时间线分批单测用):n 个 AI 楼,每楼一份最小 v7 快照
export function buildLongChat(n) {
  const chat = [];
  for (let j = 0; j < n; j++) {
    const i = chat.length;
    const body = `正文占位 #${i}`;
    const data = { 世界: { 时间: timeOf(j), 当前地点: P(`地点${j}`) }, $meta: { v: 2, pipeline: "v7", floor_uid: uidOf(1000 + i), raw_hash: rawHash(body), round: j + 1, rev: 1 } };
    chat.push(aiMsg(i, [body], [{ grudge_data: data }]));
    chat.push(userMsg(chat.length));
  }
  return chat;
}

export function failureRecordFor(chat, idx, chatId) {
  return {
    chatId,
    floorFp: `sd:${chat[idx]?.send_date ?? sendDateOf(idx, 0)}`,
    msgId: idx,
    swipeId: 0,
    result: "failed",
    reason: `${P("失败原因")} ${PROBE}`,
    code: "all_invalid",
    finish_reason: "stop",
    ts: Date.now(),
    rawTail: `${P("原文末尾")} ${PROBE}`,
  };
}

// ------------------------------------------------------------------ 假酒馆上下文

export const FAKE_EVENT_TYPES = Object.freeze({
  CHARACTER_MESSAGE_RENDERED: "character_message_rendered",
  USER_MESSAGE_RENDERED: "user_message_rendered",
  MESSAGE_UPDATED: "message_updated",
  MESSAGE_EDITED: "message_edited",
  MESSAGE_SWIPED: "message_swiped",
  MESSAGE_SWIPE_DELETED: "message_swipe_deleted",
  MESSAGE_DELETED: "message_deleted",
  MORE_MESSAGES_LOADED: "more_messages_loaded",
  CHAT_CHANGED: "chat_id_changed",
  CHAT_LOADED: "chatLoaded",
  GENERATION_STARTED: "generation_started",
  GENERATION_ENDED: "generation_ended",
  GENERATION_STOPPED: "generation_stopped",
});

export function createEventSource() {
  const map = new Map();
  return {
    on(name, fn) {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(fn);
    },
    makeLast(name, fn) {
      this.on(name, fn);
    },
    removeListener(name, fn) {
      const list = map.get(name) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    emit(name, ...args) {
      for (const fn of [...(map.get(name) || [])]) {
        try {
          fn(...args);
        } catch (err) {
          console.error("[夹具] 事件处理出错", name, err);
        }
      }
    },
  };
}

export function createFixtureContext({ chat, chatId, pipeline = "v7", enabledModules = ["近期目标", "地点簿"], eventSource = null, panel = {} } = {}) {
  let swipeState = "none";
  const ctx = {
    chat,
    chatId,
    characterId: 0,
    groupId: null,
    characters: [
      {
        name: "占位角色卡",
        avatar: "占位角色卡.png",
        data: {
          extensions: {
            grudge_status_pipeline: pipeline,
            grudge_panel_settings: { v: 1, mode: "both", skin: "theme", custom_css: "", classic_raw_paths: [] },
            grudge_beautify_template: { template: CLASSIC_TEMPLATE },
          },
        },
      },
    ],
    extensionSettings: {
      grudge_memory_system: {
        master_enabled: true,
        status: {
          status_enabled: true,
          enabled_modules: [...enabledModules],
          module_config: { 近期目标: { idle_inputs: 3, active_cap: 5 }, 地点簿: { cap: 20 }, 势力簿: { soft_cap: 4 } },
          panel: { default_mode: "both", default_skin: "theme", expand: "latest", show_inherited: true, nsfw_collapsed: true, max_floors: 40, ...panel },
        },
      },
    },
    eventSource: eventSource || createEventSource(),
    eventTypes: FAKE_EVENT_TYPES,
    event_types: FAKE_EVENT_TYPES,
    swipe: { state: () => swipeState },
    setSwipeState: (s) => {
      swipeState = s;
    },
    getRequestHeaders: () => ({ "Content-Type": "application/json" }),
    getCurrentChatId: () => ctx.chatId,
    saveChat: async () => true,
  };
  return ctx;
}

// ------------------------------------------------------------------ 假 runner、commit、floor_io

let ENV = null;
const FAKES = { runner: null, commit: null, floorIo: null };

function summarize(args) {
  if (!args || typeof args !== "object") return args ?? null;
  const out = {};
  for (const k of ["msgId", "mode", "pathKey", "scope", "module", "key", "entityKey", "purpose", "source", "text", "oplogId", "token"]) {
    if (args[k] !== undefined) out[k] = args[k];
  }
  if (Array.isArray(args.ops)) out.ops = args.ops.length;
  if (args.expect) out.expect = { chatId: args.expect.chatId ?? null, swipeId: args.expect.swipeId ?? null, mode: args.expect.mode ?? null, hasSlotRef: !!args.expect.slotRef };
  return out;
}

function record(env, who, name, args) {
  env.calls.push({ at: Date.now(), who, name, args: summarize(args) });
  if (env.calls.length > 200) env.calls.shift();
  try {
    globalThis.dispatchEvent?.(new globalThis.CustomEvent("fixture:call", { detail: { who, name } }));
  } catch (_e) {
    /* 非浏览器环境 */
  }
}

// 预览按引擎真函数算(D10 三 1):在最新状态楼自有快照上跑 applyDirect(preview),变更、被拦与淘汰都取引擎输出。
// 变更行:commit.previewDirect 用调用方给的 ops(工具页已按 buildBaselineResetOps / buildDeprecatedCleanupOps 算好);
// runner 的指令、模块初始化与 GC 不调模型,用一组占位变更行代替模型输出。引擎加载失败时退回下面的 diffViews 占位预览。
// 引擎按需动态加载:本文件被单测与测试页静态引用,不在导入时拉起引擎
let enginePromise = null;
function loadEngine() {
  if (!enginePromise) {
    enginePromise = Promise.all([import("../scripts/v7/engine.js"), import("../scripts/v7/registry.js")])
      .then(([engine, registry]) => ({ engine, registry }))
      .catch((err) => {
        console.warn("[夹具] 引擎加载失败,预览退回占位差分", err);
        return null;
      });
  }
  return enginePromise;
}

const NEW_ROW = "占位新行";

function placeholderOp(kind, segs, value, source) {
  return { kind, segs, item: null, value, line: 0, raw: "", source, flags: {} };
}

// runner 三种预览的占位"模型输出":一条能写进去的、一条会被锁拦下的(世界根在夹具里整区锁定)
function runnerOps(purpose, args) {
  if (purpose === "module_init") {
    const mod = args?.module || "地点簿";
    const ops = [placeholderOp("set", [mod, NEW_ROW, "描述"], `${P("新行描述")} ${PROBE}`, "模型")];
    if (mod === "地点簿") ops.push(placeholderOp("set", [mod, NEW_ROW, "类型"], "其他", "模型"));
    return ops;
  }
  const source = purpose === "gc" ? "GC" : "指令";
  return [placeholderOp("set", ["_user", "信息"], `${P("新主角信息")} ${PROBE}`, source), placeholderOp("set", ["世界", "天气"], `${P("新天气")} ${PROBE}`, source)];
}

function enginePreview(E, env, purpose, args, data) {
  const meta = data?.$meta && typeof data.$meta === "object" ? data.$meta : null;
  if (!meta) return null;
  const active = env.pipeline === "v7" ? [...(env.info.enabledModules || [])] : [];
  const registry = E.registry.buildEffectiveRegistry({ activeModules: active });
  let ops = Array.isArray(args?.ops) && args.ops.length ? args.ops : null;
  if (!ops && purpose === "reset") ops = E.engine.buildBaselineResetOps(data, registry, args?.scopes ?? null);
  if (!ops && purpose === "cleanup") ops = E.engine.buildDeprecatedCleanupOps(data, registry);
  if (!ops) ops = runnerOps(purpose, args);
  const copy = JSON.parse(JSON.stringify(data));
  const out = E.engine.applyDirect({
    mode: "direct",
    purpose: purpose || "user",
    base: { idx: env.info.latestStatusIdx, uid: meta.floor_uid ?? null, data: copy },
    current: { data: copy, meta: copy.$meta, legacy: false },
    ops,
    metaOps: Array.isArray(args?.metaOps) ? args.metaOps : [],
    viewMap: null,
    registry,
    activeModules: active,
    ctx: {
      round: meta.round,
      inputs: [],
      now: new Date().toISOString(),
      userNames: [],
      // 模块初始化的新行名要在剧情里有出处
      newPlotText: purpose === "module_init" ? `${P("剧情")} ${NEW_ROW}` : "",
      moduleInitTarget: purpose === "module_init" ? args?.module || "地点簿" : null,
    },
    options: { preview: true, confirmProtected: false },
  });
  if (!out?.ok) {
    console.warn("[夹具] 引擎预览出错,退回占位差分", out?.error);
    return null;
  }
  return { changes: out.changes, dropped: out.dropped, evicted: out.evicted, dataAfter: out.data, engine: true };
}

async function fakePreview(env, purpose, args) {
  const idx = env.info.latestStatusIdx;
  const msg = env.ctx.chat[idx];
  const before = msg?.variables?.[msg.swipe_id]?.grudge_data || {};
  const E = await loadEngine();
  let real = null;
  if (E) {
    try {
      real = enginePreview(E, env, purpose, args, before);
    } catch (err) {
      console.warn("[夹具] 引擎预览出错,退回占位差分", err);
      real = null;
    }
  }
  if (real) {
    return {
      ok: true,
      code: "ok",
      reason: "已生成预览(测试页,引擎真算)",
      token: `占位令牌-${++env.previewSeq}`,
      preview: {
        targetMsgId: idx,
        targetFloorUid: before?.$meta?.floor_uid ?? uidOf(idx),
        changes: real.changes,
        dropped: real.dropped,
        evicted: real.evicted,
        dataAfter: real.dataAfter,
        viewText: null,
        engine: true,
      },
    };
  }
  return diffPreview(env, purpose, args, before);
}

// 退路:在最新状态楼业务数据上做一处占位改动,用面板同一个 diffViews 算变更
function diffPreview(env, purpose, args, before) {
  const idx = env.info.latestStatusIdx;
  const after = JSON.parse(JSON.stringify(before));
  if (purpose === "module_init") {
    const mod = args?.module || "地点簿";
    after[mod] = { ...(after[mod] || {}), 占位新行: { 描述: `${P("新行描述")} ${PROBE}` } };
  } else if (purpose === "reset") {
    delete after.女性角色?.[F2]?.身体状态;
  } else if (purpose === "cleanup") {
    delete after.世界?.事件追踪;
  } else {
    after.世界 = { ...(after.世界 || {}), 天气: `${P("新天气")} ${PROBE}` };
  }
  const changes = diffViews(before, after).map((c) => ({ ...c, src: purpose === "reset" ? "重置" : purpose === "directive" ? "指令" : "你" }));
  const token = `占位令牌-${++env.previewSeq}`;
  return {
    ok: true,
    code: "ok",
    reason: "已生成预览(测试页)",
    token,
    preview: {
      targetMsgId: idx,
      targetFloorUid: uidOf(idx),
      changes,
      dropped: [{ code: "locked", path: encodePathKey(["世界", "当前地点"]), raw: `${P("被拦行")} ${PROBE}` }],
      evicted: [],
      dataAfter: after,
      viewText: null,
      engine: false,
    },
  };
}

const COMMIT_NAMES = Object.freeze([
  "commitFloorOps", "commitSnapshotEdit", "commitGc", "clearFloorBusiness", "undoClearFloor", "undoOplog", "redoLast", "undoGroup",
  "bringToLatest", "correctOldFloor", "propagateForward", "restoreEvicted", "carrySwipeEdits", "dismissCarry", "setLock", "removeLock",
  "setLockExpiry", "pinRow", "unpinRow", "renameEntity", "commitBrief", "removeOverlayEntry", "confirmPendingDelete",
  "dismissPendingDelete", "applyGreetingPreset",
]);

// env 可以是环境对象,也可以是返回当前环境的函数(测试页切换变体后,宿主缓存的实例仍指向新环境)
function envOf(env) {
  return typeof env === "function" ? env() : env;
}

export function createFakeCommit(envArg) {
  const env = new Proxy({}, { get: (_t, k) => envOf(envArg)?.[k], set: (_t, k, v) => ((envOf(envArg)[k] = v), true) });
  const blocked = () => (env.extracting ? { ok: false, code: "blocked_extracting", reason: "正在同步状态,草稿已保留(测试页)" } : null);
  const ok = (name, args) => ({
    ok: true,
    code: "ok",
    reason: `测试页:已记录 ${name},没有改数据`,
    msgId: args?.msgId ?? null,
    swipeId: null,
    oplogId: null,
    changes: [],
    dropped: [],
    warnings: [],
    conflicts: null,
  });
  const c = {};
  for (const n of COMMIT_NAMES) {
    c[n] = async (args) => {
      record(env, "commit", n, args);
      return blocked() || ok(n, args);
    };
  }
  c.previewDirect = async (args) => {
    record(env, "commit", "previewDirect", args);
    return blocked() || fakePreview(env, args?.purpose, args);
  };
  c.commitPreviewToken = async (token, opts) => {
    record(env, "commit", "commitPreviewToken", { token, ...(opts || {}) });
    return blocked() || ok("commitPreviewToken", {});
  };
  c.cancelPreviewToken = (token) => record(env, "commit", "cancelPreviewToken", { token });
  c.getPreviewToken = () => null;
  c.materializeChatStamps = async () => ({ floors: 0, done: true, stoppedReason: null });
  c.listChatsWithV7Floors = async () => [];
  return c;
}

export function createFakeRunner(envArg) {
  const env = new Proxy({}, { get: (_t, k) => envOf(envArg)?.[k], set: (_t, k, v) => ((envOf(envArg)[k] = v), true) });
  return {
    getRecentFailures: (chatId) => env.failures.filter((f) => !chatId || !f.chatId || f.chatId === chatId),
    runDirectivePreview: async (args) => {
      record(env, "runner", "runDirectivePreview", args);
      return fakePreview(env, "directive", args);
    },
    runModuleInit: async (args) => {
      record(env, "runner", "runModuleInit", args);
      return fakePreview(env, "module_init", args);
    },
    runGcPreview: async (args) => {
      record(env, "runner", "runGcPreview", args);
      return fakePreview(env, "gc", args);
    },
    buildPromptPreview: async (args) => {
      record(env, "runner", "buildPromptPreview", args);
      return { messages: [], staticHash: "" };
    },
    runExtract: async (idx) => {
      record(env, "runner", "runExtract", { msgId: idx });
      return { ok: false, code: "test_page", reason: "测试页不抽取" };
    },
  };
}

export function createFakeFloorIo(envArg) {
  const env = new Proxy({}, { get: (_t, k) => envOf(envArg)?.[k], set: (_t, k, v) => ((envOf(envArg)[k] = v), true) });
  return {
    realignSwipeVariables: async (args) => {
      record(env, "floorIo", "realignSwipeVariables", args);
      return { ok: false, code: "test_page" };
    },
    persistChat: async (args) => {
      record(env, "floorIo", "persistChat", args);
      env.unsaved = false;
      try {
        globalThis.dispatchEvent?.(new globalThis.CustomEvent("grudge:save_state", { detail: { unsaved: false, code: "saved" } }));
      } catch (_e) {
        /* 非浏览器环境 */
      }
      return { ok: true, code: "saved" };
    },
    getSaveState: () => ({ unsaved: !!env.unsaved, lastOkAt: null, lastCode: null }),
  };
}

// installFixtureEnv({variant, pipeline, eventSource}) → env:装上假上下文(globalThis.SillyTavern)与假实例
export function installFixtureEnv({ variant = "countdown", pipeline = "v7", eventSource = null, chatId = null } = {}) {
  const { chat, info } = buildFixtureChat({ variant });
  const ctx = createFixtureContext({ chat, chatId: chatId || `占位聊天-${variant}-${pipeline}`, pipeline, eventSource });
  const env = {
    variant,
    pipeline,
    ctx,
    info: { ...info, latestStatusIdx: IDX.latestStatus, latestAiIdx: IDX.latestAi },
    chatId: ctx.chatId,
    calls: [],
    extracting: false,
    unsaved: false,
    previewSeq: 0,
    failures: [],
  };
  if (variant === "failed") env.failures.push(failureRecordFor(chat, IDX.latestAi, ctx.chatId));
  // 假实例只建一次、始终读当前环境:宿主会缓存第一次取到的 runner 与 commit
  FAKES.runner = FAKES.runner || createFakeRunner(() => ENV);
  FAKES.commit = FAKES.commit || createFakeCommit(() => ENV);
  FAKES.floorIo = FAKES.floorIo || createFakeFloorIo(() => ENV);
  env.runner = FAKES.runner;
  env.commit = FAKES.commit;
  env.floorIo = FAKES.floorIo;
  ENV = env;
  globalThis.SillyTavern = { getContext: () => ENV.ctx };
  return env;
}

export function getFixtureEnv() {
  return ENV;
}

// ------------------------------------------------------------------ 假 status_logic(测试页经 import map 取用)

export function getStatusBusyInfo() {
  if (!ENV) return null;
  return {
    running: ENV.extracting ? { msgId: ENV.info.latestStatusIdx, chatId: ENV.chatId, kind: "auto", pipeline: ENV.pipeline } : null,
    queued: [],
    editing: [],
    lockHolder: null,
  };
}

export function isFloorWriteBlocked() {
  return ENV?.extracting ? { blocked: true, code: "blocked_extracting" } : { blocked: false, code: null };
}

export function getFloorIo() {
  return ENV?.floorIo ?? null;
}

export function triggerManualSync() {
  if (ENV) record(ENV, "statusLogic", "triggerManualSync", {});
  return Promise.resolve(false);
}

export function getV7Runner() {
  return Promise.resolve(ENV?.runner ?? null);
}

export function getV7Commit() {
  return Promise.resolve(ENV?.commit ?? null);
}

export async function runLockedPreview(fn) {
  if (!ENV) return { ok: false, code: "busy", reason: "测试环境未装上" };
  if (ENV.extracting) return { ok: false, code: "busy", reason: "同步进行中,预览请稍后" };
  record(ENV, "statusLogic", "runLockedPreview", {});
  return fn({ lockToken: "占位持锁令牌" });
}

// 只记录调用;工具页不再经它预览(预览只走 runLockedPreview + runner)
export async function triggerDirectiveUpdate(text, opts = {}) {
  if (!ENV) return false;
  record(ENV, "statusLogic", "triggerDirectiveUpdate", { text, preview: !!opts.preview });
  return false;
}

export function statusBodyFor() {
  return (t) => normalizeFloorBody(t);
}

// 状态正则配置指纹(status_logic.getStatusBodyKey 的同名假实现):格归属判定的缓存键
export function getStatusBodyKey() {
  return "fixture";
}

export function getStatusSettings() {
  return { beautify_settings: { template: CLASSIC_TEMPLATE } };
}

export function resolveStatusPipeline() {
  return ENV?.pipeline ?? "v6";
}

export function getActiveModules() {
  return ENV?.pipeline === "v7" ? [...(ENV.info.enabledModules || [])] : [];
}
