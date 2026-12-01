// 近期目标纯函数单测(设计 D10 一 13,规格一)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/recent_goals.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  GOAL_CONST,
  normalizeForMatch,
  effectiveLength,
  cleanUserText,
  anchorHit,
  goalStep,
  resolveGateInputs,
  resolveFloorGateInputs,
  collectRoundInputs,
  gateRecentGoals,
  validateGoalOps,
  goalLifecycle,
  formatGoalsForMain,
  rowTouchedBy,
} from "../scripts/recent_goals.js";
import { GOAL_HOOKS } from "../scripts/v7/modules/goal_hooks.js";
import { projectGcView, resolveMainMacroText, stripAuxOnlyRoots } from "../scripts/status_project.js";
import { scanForGoalLeaks } from "../scripts/goal_scan.js";
import { diffToOps } from "../scripts/v7/flatten.js";
import { itemRefs } from "../scripts/v7/paths.js";
import { toStatusView } from "../scripts/utils.js";

// ---------------------------------------------------------------- 夹具
const A1 = "甲乙丙";
const A2 = "丁戊己";
const A3 = "庚辛壬";
const HIT1 = `嗯嗯${A1}嗯嗯`;
const HIT2 = `嗯嗯${A2}嗯嗯`;
const MISS = "嗯嗯嗯嗯嗯嗯";
const SHORT = "嗯嗯";

const ai = (mes = "占位", extra = {}) => ({ is_user: false, mes, ...extra });
const user = (mes, extra = {}) => ({ is_user: true, mes, ...extra });
const row = (anchors, goal = "占位目标", prog) => {
  const r = { 目标: goal, 锚词: anchors };
  if (prog !== undefined) r.进展 = prog;
  return r;
};
const op = (entity, field, value, extra = {}) => ({
  root: "近期目标",
  entity,
  field,
  kind: "set",
  value,
  source: "模型",
  line: 1,
  raw: "",
  ...extra,
});
const codesOf = (dropped) => dropped.map((d) => d.code);

// ---------------------------------------------------------------- 归一与计数

test("normalizeForMatch:NFKC、小写、去零宽、去宏残留、去首尾标点与空白", () => {
  assert.equal(normalizeForMatch("ＡＢＣ"), "abc");
  assert.equal(normalizeForMatch("甲​乙﻿丙"), "甲乙丙");
  assert.equal(normalizeForMatch("甲{{user}}乙"), "甲乙");
  assert.equal(normalizeForMatch("  ，甲乙。 "), "甲乙");
  assert.equal(normalizeForMatch(null), "");
});

test("effectiveLength:去掉空白、标点与符号后计字", () => {
  assert.equal(effectiveLength("甲 乙，丙！"), 3);
  assert.equal(effectiveLength("……。。"), 0);
  assert.equal(effectiveLength("ab cd"), 4);
});

test("cleanUserText:逐行剥开头的 >,去掉标签本身保留文字,OOC 保留", () => {
  assert.equal(cleanUserText("> 甲乙\n>> 丙丁"), "甲乙\n丙丁");
  assert.equal(cleanUserText("<b>甲乙</b><br/>丙丁"), "甲乙丙丁");
  assert.equal(cleanUserText("(OOC: 占位)"), "(OOC: 占位)");
});

// ---------------------------------------------------------------- anchorHit

test("anchorHit:命中与首次出现位置", () => {
  const h = anchorHit(`嗯${A1}`, A1);
  assert.equal(h.hit, true);
  assert.equal(h.firstPos, 1);
  assert.equal(h.occ.length, 1);
  assert.equal(anchorHit(MISS, A1).hit, false);
  assert.equal(anchorHit(MISS, "").hit, false);
});

test("anchorHit:整分句否定——标记在锚词前后都算,分句外不算", () => {
  assert.equal(anchorHit(`不${A1}`, A1).hit, false);
  assert.equal(anchorHit(`${A1}嗯嗯不嗯`, A1).hit, false);
  assert.equal(anchorHit(`不嗯，${A1}`, A1).hit, true);
  assert.equal(anchorHit(`不嗯\n${A1}`, A1).hit, true);
  assert.equal(anchorHit(`${A1}；取消嗯`, A1).hit, true);
  // 被否定的出现仍记在 occ 里
  const h = anchorHit(`无需${A1}`, A1);
  assert.equal(h.hit, false);
  assert.equal(h.occ.length, 1);
  assert.equal(h.occ[0].negated, true);
});

test("anchorHit:推迟标记与否定同样处理", () => {
  for (const m of GOAL_CONST.DEFER_MARKERS) {
    assert.equal(anchorHit(`${m}${A1}`, A1).hit, false, m);
  }
});

test("anchorHit:落在豁免词内部的标记不算否定", () => {
  assert.equal(anchorHit(`不错${A1}`, A1).hit, true);
  assert.equal(anchorHit(`特别${A1}`, A1).hit, true);
  assert.equal(anchorHit(`未来${A1}`, A1).hit, true);
  // 豁免词之外另有标记照样否定
  assert.equal(anchorHit(`不错${A1}没`, A1).hit, false);
});

test("anchorHit:多处出现时取第一处未被否定的", () => {
  const h = anchorHit(`不${A1}，${A1}`, A1);
  assert.equal(h.hit, true);
  assert.equal(h.occ.length, 2);
  assert.equal(h.firstPos, h.occ[1].pos);
});

test("anchorHit:锚词自身含否定字时这处出现算被否定(整分句口径)", () => {
  assert.equal(anchorHit("甲不乙", "甲不乙").hit, false);
});

test("anchorHit:中文锚词去空白比对,拉丁锚词要求词边界且不分大小写", () => {
  assert.equal(anchorHit("甲 乙 丙", A1).hit, true);
  assert.equal(anchorHit("xabcx", "abc").hit, false);
  assert.equal(anchorHit("go ABC now", "abc").hit, true);
  assert.equal(anchorHit("甲abc乙", "abc").hit, true);
  assert.equal(anchorHit("ab  cd", "ab cd").hit, true);
});

// ---------------------------------------------------------------- goalStep

test("goalStep:短输入冻结,两个状态都不动", () => {
  const sys = { miss: 1, last_hit: false, hit_round: 2 };
  const r = goalStep(sys, SHORT, [A1], 9);
  assert.equal(r.counted, false);
  assert.equal(r.sys, sys);
});

test("goalStep:方向命中 = 原始命中且上条命中", () => {
  const a = goalStep({ miss: 2, last_hit: true, hit_round: 1 }, HIT1, [A1], 5);
  assert.deepEqual([a.raw, a.dir, a.sys.miss, a.sys.hit_round, a.sys.last_hit], [true, true, 0, 5, true]);
  const b = goalStep({ miss: 0, last_hit: false, hit_round: 1 }, HIT1, [A1], 5);
  assert.deepEqual([b.raw, b.dir, b.sys.miss, b.sys.hit_round, b.sys.last_hit], [true, false, 1, 1, true]);
  const c = goalStep({ miss: 0, last_hit: true, hit_round: 1 }, MISS, [A1], 5);
  assert.deepEqual([c.raw, c.dir, c.sys.miss, c.sys.last_hit], [false, false, 1, false]);
});

// ---------------------------------------------------------------- 本轮输入

test("resolveGateInputs:生成类型真值表", () => {
  const chatUserLast = [ai(), user(HIT1)];
  const chatAiLast = [ai(), user(HIT1), ai()];
  const cases = [
    [chatUserLast, { type: "normal" }, 1],
    [chatUserLast, { type: "regenerate" }, 1],
    [chatAiLast, { type: "normal" }, null],
    [chatAiLast, { type: "swipe" }, 1],
    [chatAiLast, { type: "continue" }, 1],
    [chatUserLast, { type: "impersonate" }, null],
    [chatUserLast, { type: "quiet" }, null],
    [chatUserLast, { type: "占位类型" }, null],
    [chatUserLast, null, 1],
    [chatAiLast, null, null],
  ];
  for (const [chat, ctx, lastIdx] of cases) {
    const r = resolveGateInputs(chat, ctx, 0);
    assert.equal(r.lastIdx, lastIdx, JSON.stringify(ctx));
    if (lastIdx === null) {
      assert.deepEqual(r.inputs, []);
      assert.equal(r.lastCounted, false);
    } else {
      assert.deepEqual(r.inputs, [HIT1]);
      assert.equal(r.lastCounted, true);
    }
  }
  assert.equal(resolveGateInputs(chatUserLast, null, 0).type, "normal");
  assert.equal(resolveGateInputs(chatAiLast, null, 0).type, "none");
});

test("resolveGateInputs:隐藏楼不算输入,范围 (base, last],短的最后一条不计入", () => {
  const chat = [ai(), user(HIT1), user(HIT2, { is_system: true }), ai(), user(MISS), user(SHORT)];
  const r = resolveGateInputs(chat, { type: "normal" }, 0);
  assert.deepEqual(r.inputs, [HIT1, MISS, SHORT]);
  assert.equal(r.lastCounted, false);
  const r2 = resolveGateInputs(chat, { type: "normal" }, 3);
  assert.deepEqual(r2.inputs, [MISS, SHORT]);
  // 末条是被隐藏的用户楼:normal 取不到最后一条输入
  const hiddenLast = [ai(), user(HIT1, { is_system: true })];
  assert.deepEqual(resolveGateInputs(hiddenLast, { type: "normal" }, 0).inputs, []);
  // swipe、continue:被重生成或续写的楼紧挨着的前一楼必须是未隐藏的用户楼(与第一次生成、regenerate 同口径)
  const swAi = [ai(), user(HIT1), ai(), ai()];
  assert.equal(resolveGateInputs(swAi, { type: "swipe" }, 0).lastIdx, null);
  for (const hidden of [ai("占位", { is_system: true }), user(HIT2, { is_system: true })]) {
    const chat = [ai(), user(HIT1), hidden, ai()];
    for (const type of ["swipe", "continue"]) {
      const r = resolveGateInputs(chat, { type }, 0);
      assert.equal(r.lastIdx, null, `${type} 跳过隐藏楼`);
      assert.deepEqual(r.inputs, []);
    }
    // 该楼第一次生成(normal)与对它 regenerate 时同样取不到输入
    assert.deepEqual(resolveGateInputs(chat.slice(0, 3), { type: "normal" }, 0).inputs, []);
    assert.deepEqual(resolveGateInputs(chat.slice(0, 3), { type: "regenerate" }, 0).inputs, []);
  }
});

test("swipe、continue、regenerate 与该楼第一次生成的闸门结果一致(随机聊天含隐藏的用户楼与 AI 楼)", () => {
  let seed = 20260929;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const pool = [HIT1, HIT2, MISS, SHORT, `不${A1}嗯嗯`, `${A1}，${A2}`];
  const rows = { 行甲: row([A1]), 行乙: row([A2]) };
  let compared = 0;
  for (let trial = 0; trial < 300; trial++) {
    const chat = [ai()];
    const sys = { 行甲: { miss: 0, last_hit: rnd() < 0.5 }, 行乙: { miss: 0, last_hit: true } };
    for (let step = 0; step < 6; step++) {
      const n = 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < n; i++) {
        const isUser = rnd() < 0.7;
        const hidden = rnd() < 0.3;
        chat.push(isUser ? user(pick(pool), { is_system: hidden }) : ai("占位", { is_system: hidden }));
      }
      // 第一次生成:聊天停在新 AI 楼之前
      const g0 = resolveGateInputs(chat, { type: "normal" }, 0);
      const r0 = gateRecentGoals(rows, sys, g0.inputs, { lastCounted: g0.lastCounted });
      chat.push(ai("占位回复"));
      for (const type of ["swipe", "continue"]) {
        const g = resolveGateInputs(chat, { type }, 0);
        assert.deepEqual(gateRecentGoals(rows, sys, g.inputs, { lastCounted: g.lastCounted }), r0, `${trial}/${step}/${type}`);
      }
      // regenerate:酒馆先删掉末条 AI 楼再生成
      const gr = resolveGateInputs(chat.slice(0, -1), { type: "regenerate" }, 0);
      assert.deepEqual(gateRecentGoals(rows, sys, gr.inputs, { lastCounted: gr.lastCounted }), r0);
      // 面板重算与第一次生成一致
      assert.deepEqual(resolveFloorGateInputs(chat, chat.length - 1, 0).inputs, g0.inputs);
      compared++;
    }
  }
  assert.equal(compared, 1800);
});

test("collectRoundInputs:(base, target] 内未隐藏用户楼的清洗原文", () => {
  const chat = [ai(), user(`> ${HIT1}`), ai(), user(HIT2, { is_system: true }), user(MISS), ai()];
  assert.deepEqual(collectRoundInputs(chat, 0, 5), [HIT1, MISS]);
  assert.deepEqual(collectRoundInputs(chat, 2, 5), [MISS]);
  assert.deepEqual(collectRoundInputs(chat, 5, 5), []);
});

test("swipe 与 continue 的复现与第一次生成逐字一致", () => {
  const atNormal = [ai(), user(HIT1), ai(), user(HIT1)];
  const atSwipe = [...atNormal, ai("占位回复")];
  const rows = { 行甲: row([A1]) };
  const sys = { 行甲: { miss: 0, last_hit: true } };
  const g0 = resolveGateInputs(atNormal, { type: "normal" }, 0);
  const g1 = resolveGateInputs(atSwipe, { type: "swipe" }, 0);
  const g2 = resolveGateInputs(atSwipe, { type: "continue" }, 0);
  assert.deepEqual(g1.inputs, g0.inputs);
  assert.deepEqual(g2.inputs, g0.inputs);
  const r0 = gateRecentGoals(rows, sys, g0.inputs, { lastCounted: g0.lastCounted });
  const r1 = gateRecentGoals(rows, sys, g1.inputs, { lastCounted: g1.lastCounted });
  assert.deepEqual(r1, r0);
  assert.deepEqual(r0.released.map((x) => x.key), ["行甲"]);
  // 面板重算:按续写口径取该 AI 楼之前的用户楼
  assert.deepEqual(resolveFloorGateInputs(atSwipe, 4, 0).inputs, g0.inputs);
});

// ---------------------------------------------------------------- 闸门

test("gateRecentGoals:闸门真值表(原始命中 × 上条命中 × 否定 × 短输入)", () => {
  const rows = {
    行甲: row([A1]), // 上条命中为真,命中 → 放行
    行乙: row([A2]), // 上条命中为假,命中 → 仅单次命中
    行丙: row([A3]), // 未命中
    行丁: row(["癸子丑"]), // 被否定
  };
  const sys = {
    行甲: { miss: 0, last_hit: true },
    行乙: { miss: 0, last_hit: false },
    行丙: { miss: 0, last_hit: true },
    行丁: { miss: 0, last_hit: true },
  };
  const input = `${A1}，${A2}，不癸子丑`;
  const r = gateRecentGoals(rows, sys, [input], { lastCounted: true });
  assert.deepEqual(r.released.map((x) => x.key), ["行甲"]);
  assert.equal(r.reasons.行乙, "仅单次命中");
  assert.equal(r.reasons.行丙, "未命中");
  assert.equal(r.reasons.行丁, "锚词被否定");

  const short = gateRecentGoals(rows, sys, [HIT1, SHORT], { lastCounted: false });
  assert.deepEqual(short.released, []);
  assert.equal(short.reasons.行甲, "短输入");
  const none = gateRecentGoals(rows, sys, [], { lastCounted: false });
  assert.deepEqual(none.released, []);
  assert.equal(none.reasons.行甲, "无本轮输入");
});

test("闸门真值表:生成类型 × 原始命中 × 否定与推迟 × 上条命中 × 短输入冻结(取输入到放行全程)", () => {
  const TYPES = ["normal", "regenerate", "swipe", "continue", "impersonate", "quiet", null];
  // 最后一条输入的几种形态:命中、同分句否定、同分句推迟、未命中;短输入分命中与未命中两种
  const LAST = {
    hit: { text: HIT1, short: false, raw: true },
    negated: { text: `嗯不${A1}嗯`, short: false, raw: false, neg: true },
    deferred: { text: `改天${A1}嗯嗯`, short: false, raw: false, neg: true },
    miss: { text: MISS, short: false, raw: false },
    shortHit: { text: A1, short: true, raw: true },
    shortMiss: { text: SHORT, short: true, raw: false },
  };
  let cases = 0;
  for (const type of TYPES) {
    for (const aiLast of [false, true]) {
      for (const [name, last] of Object.entries(LAST)) {
        for (const prevHit of [true, false]) {
          const chat = [ai(), user(last.text)];
          if (aiLast) chat.push(ai("占位回复"));
          const g = resolveGateInputs(chat, type ? { type } : null, 0);
          const rows = { 行甲: row([A1]) };
          const sys = { 行甲: { miss: 0, last_hit: prevHit } };
          const r = gateRecentGoals(rows, sys, g.inputs, { lastCounted: g.lastCounted });
          // 这种生成类型能不能取到本轮最后一条输入
          const effType = type ?? (aiLast ? "none" : "normal");
          const hasInput =
            ((effType === "normal" || effType === "regenerate") && !aiLast) ||
            ((effType === "swipe" || effType === "continue") && aiLast);
          const expectRelease = hasInput && !last.short && last.raw && prevHit;
          const label = `${type}|${aiLast ? "ai末" : "user末"}|${name}|上条${prevHit}`;
          assert.equal(r.released.length, expectRelease ? 1 : 0, label);
          let reason;
          if (!hasInput) reason = "无本轮输入";
          else if (last.short) reason = "短输入";
          else if (last.raw) reason = prevHit ? undefined : "仅单次命中";
          else reason = last.neg ? "锚词被否定" : "未命中";
          assert.equal(r.reasons.行甲, reason, label);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 7 * 2 * 6 * 2);
});

test("gateRecentGoals:同一轮内连续两条命中才放行;中间的短输入冻结不打断", () => {
  const rows = { 行甲: row([A1]) };
  const sys = { 行甲: { miss: 0, last_hit: false } };
  assert.deepEqual(gateRecentGoals(rows, sys, [HIT1], { lastCounted: true }).released, []);
  assert.deepEqual(
    gateRecentGoals(rows, sys, [HIT1, HIT1], { lastCounted: true }).released.map((x) => x.key),
    ["行甲"],
  );
  assert.deepEqual(
    gateRecentGoals(rows, sys, [HIT1, SHORT, HIT1], { lastCounted: true }).released.map((x) => x.key),
    ["行甲"],
  );
  assert.deepEqual(gateRecentGoals(rows, sys, [HIT1, MISS, HIT1], { lastCounted: true }).released, []);
  // 系统字段缺失按缺省 {miss:0, last_hit:true}
  assert.equal(gateRecentGoals(rows, {}, [HIT1], { lastCounted: true }).released.length, 1);
});

test("gateRecentGoals:按锚词在最后一条输入中的位置排序,每轮最多 3 条", () => {
  const rows = {
    行一: row(["子丑寅"]),
    行二: row(["卯辰巳"]),
    行三: row(["申酉戌"]),
    行四: row(["亥午丙"]),
  };
  const input = "亥午丙，申酉戌，卯辰巳，子丑寅";
  const r = gateRecentGoals(rows, {}, [input], { lastCounted: true });
  assert.deepEqual(r.released.map((x) => x.key), ["行四", "行三", "行二"]);
  assert.equal(r.reasons.行一, "超出注入上限");
  assert.equal(GOAL_CONST.INJECT_CAP, 3);
});

test("gateRecentGoals:纯函数,不改入参,多次调用结果一致", () => {
  const rows = { 行甲: row([A1]) };
  const sys = { 行甲: { miss: 1, last_hit: true } };
  const snapshot = JSON.stringify({ rows, sys });
  const a = gateRecentGoals(rows, sys, [HIT1], { lastCounted: true });
  const b = gateRecentGoals(rows, sys, [HIT1], { lastCounted: true });
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify({ rows, sys }), snapshot);
});

// ---------------------------------------------------------------- 准入核验

function newRowOps(key, anchors, { goal = "占位目标", source = "模型" } = {}) {
  const ops = [];
  if (goal !== null) ops.push(op(key, "目标", goal, { source }));
  for (const a of anchors) ops.push(op(key, "锚词", a, { kind: "add", source }));
  return ops;
}

test("validateGoalOps:新建行的准入原因码", () => {
  const ctx = (extra = {}) => ({ source: "模型", inputs: [HIT1], released: new Set(), rows: {}, nameSet: [], R: 3, ...extra });

  let r = validateGoalOps(newRowOps("行甲", [A1]), ctx({ inputs: [] }));
  assert.deepEqual([...new Set(codesOf(r.dropped))], ["无本轮输入"]);
  assert.equal(r.accepted.length, 0);

  r = validateGoalOps(newRowOps("行甲", [A1], { goal: null }), ctx());
  assert.deepEqual([...new Set(codesOf(r.dropped))], ["缺目标"]);

  r = validateGoalOps(newRowOps("行".repeat(17), [A1]), ctx());
  assert.deepEqual([...new Set(codesOf(r.dropped))], ["行键过长"]);

  r = validateGoalOps(newRowOps("行甲", ["甲"]), ctx({ inputs: ["嗯嗯甲嗯嗯"] }));
  assert.ok(codesOf(r.dropped).includes("无有效锚词"));
  assert.equal(r.accepted.length, 0);

  r = validateGoalOps(newRowOps("行甲", [A2]), ctx());
  assert.equal(codesOf(r.dropped)[0], "锚词非原文");

  r = validateGoalOps(newRowOps("行甲", [A1]), ctx({ inputs: [`不${A1}`] }));
  assert.equal(codesOf(r.dropped)[0], "锚词被否定");

  r = validateGoalOps(newRowOps("行甲", [A1]), ctx({ nameSet: [`${A1}丁`] }));
  assert.equal(codesOf(r.dropped)[0], "锚词为人名");

  r = validateGoalOps(newRowOps("行甲", ["今天"]), ctx({ inputs: ["今天嗯嗯嗯"] }));
  assert.equal(codesOf(r.dropped)[0], "停用词");

  // 所有丢弃都是策略码,不计入 status_partial
  assert.ok(r.dropped.every((d) => d.policy === true && d.counted === false));
});

test("validateGoalOps:不合格锚词逐个丢掉,留下的有效锚词让整行通过", () => {
  const ops = newRowOps("行甲", [A1, A2]);
  const r = validateGoalOps(ops, { source: "模型", inputs: [HIT1], released: new Set(), rows: {}, nameSet: [], R: 1 });
  assert.equal(r.accepted.length, 2);
  assert.ok(r.accepted.some((o) => o.field === "目标"));
  assert.ok(r.accepted.some((o) => o.value === A1));
  assert.deepEqual(codesOf(r.dropped), ["锚词非原文"]);
});

test("validateGoalOps:一个有效锚词都不剩时整行拒收,其余行记 无有效锚词 并附最后原因", () => {
  const r = validateGoalOps(newRowOps("行甲", [A2]), {
    source: "模型", inputs: [HIT1], released: new Set(), rows: {}, nameSet: [], R: 1,
  });
  assert.equal(r.accepted.length, 0);
  const goalDrop = r.dropped.find((d) => d.op.field === "目标");
  assert.equal(goalDrop.code, "无有效锚词");
  assert.equal(goalDrop.detail.last, "锚词非原文");
});

test("validateGoalOps:指令原文作为最后一条输入时,锚词可取自指令", () => {
  const chat = [ai(), user(MISS), ai()];
  const directive = `嗯嗯${A2}嗯嗯`;
  const inputs = [...collectRoundInputs(chat, 0, 2), cleanUserText(directive)];
  const r = validateGoalOps(newRowOps("行甲", [A2], { source: "指令" }), {
    source: "指令", inputs, released: new Set(), rows: {}, nameSet: [], R: 1,
  });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.accepted.length, 2);
});

test("validateGoalOps:已有行——DEL 永远放行,目标与锚词只改进展,进展只在放行时可改", () => {
  const rows = { 行甲: row([A1]) };
  const base = { source: "模型", inputs: [HIT1], rows, nameSet: [], R: 2 };
  const del = { root: "近期目标", entity: "行甲", field: null, kind: "del", value: null, source: "模型", line: 1 };
  const goalEdit = op("行甲", "目标", "占位目标二");
  const anchorAdd = op("行甲", "锚词", A1, { kind: "add" });
  const prog = op("行甲", "进展", "占位进展");

  let r = validateGoalOps([goalEdit, anchorAdd, prog, del], { ...base, released: new Set() });
  assert.ok(r.accepted.includes(del));
  assert.equal(r.dropped.find((d) => d.op === goalEdit).code, "已有行只改进展");
  assert.equal(r.dropped.find((d) => d.op === anchorAdd).code, "已有行只改进展");
  assert.equal(r.dropped.find((d) => d.op === prog).code, "本轮未放行");

  r = validateGoalOps([prog], { ...base, released: new Set(["行甲"]) });
  assert.deepEqual(r.accepted, [prog]);

  // 你与预设改已有行放行(锚词仍须至少一个 2 至 8 字)
  const userGoal = op("行甲", "目标", "占位目标二", { source: "你" });
  const userBadAnchor = op("行甲", "锚词", ["甲"], { kind: "put", source: "你" });
  r = validateGoalOps([userGoal, userBadAnchor], { ...base, source: "你", released: new Set() });
  assert.ok(r.accepted.includes(userGoal));
  assert.equal(r.dropped.find((d) => d.op === userBadAnchor).code, "无有效锚词");
});

test("validateGoalOps:你与预设新建只要求至少一个 2 至 8 字锚词,不核原文", () => {
  const ctx = { source: "你", inputs: [], released: new Set(), rows: {}, nameSet: [], R: 1 };
  let r = validateGoalOps(newRowOps("行甲", [A2], { source: "你" }), ctx);
  assert.equal(r.dropped.length, 0);
  r = validateGoalOps(newRowOps("行甲", ["甲"], { source: "预设" }), { ...ctx, source: "预设" });
  assert.equal(r.accepted.length, 0);
  assert.ok(codesOf(r.dropped).includes("无有效锚词"));
});

test("validateGoalOps:新建行锚词与现有行锚词归一后相同 → 现有行进被取代名单,本批不删", () => {
  const rows = { 行旧: row([A1]), 行他: row([A3]) };
  const r = validateGoalOps(newRowOps("行新", [A1]), {
    source: "模型", inputs: [HIT1], released: new Set(), rows, nameSet: [], R: 4,
  });
  assert.deepEqual(r.superseded, ["行旧"]);
  assert.equal(r.accepted.length, 2);
});

test("validateGoalOps:新建行有效锚词超过 3 个时,第 4 个记 超上限(逐条写与整列写两种)", () => {
  const input = "子丑，寅卯，辰巳，申酉";
  const ctx = { source: "模型", inputs: [input], released: new Set(), rows: {}, nameSet: [], R: 1 };
  const anchors = ["子丑", "寅卯", "辰巳", "申酉"];
  let r = validateGoalOps(newRowOps("行甲", anchors), ctx);
  assert.deepEqual(r.accepted.filter((o) => o.field === "锚词").map((o) => o.value), anchors.slice(0, 3));
  assert.deepEqual(codesOf(r.dropped), ["超上限"]);
  assert.equal(r.dropped[0].op.value, "申酉");
  // 整列一次写 4 项:保留前 3 项,丢弃记录标 partial
  r = validateGoalOps([op("行甲", "目标", "占位目标"), op("行甲", "锚词", anchors, { kind: "put" })], ctx);
  assert.deepEqual(r.accepted.find((o) => o.field === "锚词").value, anchors.slice(0, 3));
  assert.deepEqual(codesOf(r.dropped), ["超上限"]);
  assert.equal(r.dropped[0].detail.partial, true);
});

test("validateGoalOps:released 直接传闸门输出([{key, pos}] 或整个闸门结果)也认", () => {
  const rows = { 行甲: row([A1]) };
  const gate = gateRecentGoals(rows, {}, [HIT1], { lastCounted: true });
  assert.deepEqual(gate.released.map((x) => x.key), ["行甲"]);
  const prog = op("行甲", "进展", "占位进展");
  const base = { source: "模型", inputs: [HIT1], rows, nameSet: [], R: 2 };
  for (const released of [gate.released, gate, ["行甲"], new Set(["行甲"])]) {
    const r = validateGoalOps([prog], { ...base, released });
    assert.deepEqual(r.accepted, [prog]);
    assert.deepEqual(r.dropped, []);
  }
  assert.equal(validateGoalOps([prog], { ...base, released: [{ key: "行乙", pos: 0 }] }).dropped[0].code, "本轮未放行");
});

test("validateGoalOps:同一批里 DEL 已有行之后用同一行键另建,按新建行核验", () => {
  const rows = { 行甲: row([A1]) };
  const del = op("行甲", null, null, { kind: "del" });
  const ctx = { source: "模型", inputs: [HIT2], released: new Set(), rows, nameSet: [], R: 2 };
  const goal = op("行甲", "目标", "占位目标二");
  const anchor = op("行甲", "锚词", A2, { kind: "add" });
  let r = validateGoalOps([del, goal, anchor], ctx);
  assert.deepEqual(r.accepted, [del, goal, anchor]);
  assert.deepEqual(r.dropped, []);
  // DEL 之后的新建照样逐字核验
  const badAnchor = op("行甲", "锚词", A3, { kind: "add" });
  r = validateGoalOps([del, goal, badAnchor], ctx);
  assert.deepEqual(r.accepted, [del]);
  assert.equal(r.dropped.find((d) => d.op === badAnchor).code, "锚词非原文");
  // DEL 之前的写入仍按已有行处理
  r = validateGoalOps([goal, del], ctx);
  assert.deepEqual(r.accepted, [del]);
  assert.equal(r.dropped[0].code, "已有行只改进展");
});

test("validateGoalOps:底座没有的行只有 DEL 时原样放行,交给引擎记 target_missing", () => {
  const ctx = { source: "模型", inputs: [HIT1], released: new Set(), rows: {}, nameSet: [], R: 2 };
  const rowDel = op("行无", null, null, { kind: "del" });
  const fieldDel = op("行无", "进展", null, { kind: "del" });
  const r = validateGoalOps([rowDel, fieldDel], ctx);
  assert.deepEqual(r.accepted, [rowDel, fieldDel]);
  assert.deepEqual(r.dropped, []);
  // 没有输入时同样不记 缺目标 或 无本轮输入
  assert.deepEqual(validateGoalOps([rowDel], { ...ctx, inputs: [] }).dropped, []);
});

test("validateGoalOps:新建行混合来源时每条按自己的来源判定", () => {
  const ctx = { source: "模型", inputs: [], released: new Set(), rows: {}, nameSet: [], R: 2 };
  const modelGoal = op("行新", "目标", "占位目标");
  const userAnchor = op("行新", "锚词", A1, { kind: "add", source: "你" });
  let r = validateGoalOps([modelGoal, userAnchor], ctx);
  assert.deepEqual(r.accepted, [userAnchor], "你写的锚词按宽松口径通过");
  assert.deepEqual(r.dropped.map((d) => [d.code, d.source]), [["无本轮输入", "模型"]]);
  // 你写目标、模型写锚词:有输入时模型的锚词仍须逐字出现
  const userGoal = op("行新", "目标", "占位目标", { source: "你" });
  const modelAnchor = op("行新", "锚词", A2, { kind: "add" });
  r = validateGoalOps([userGoal, modelAnchor, userAnchor], { ...ctx, inputs: [HIT1] });
  assert.deepEqual(r.accepted, [userGoal, userAnchor]);
  assert.deepEqual(codesOf(r.dropped), ["锚词非原文"]);
  // 模型的目标有了你写的锚词也不需要本轮输入以外的放宽:没有输入仍拒收模型那一条
  r = validateGoalOps([userGoal, modelAnchor], ctx);
  assert.deepEqual(r.accepted, []);
  assert.deepEqual(r.dropped.map((d) => [d.op === modelAnchor ? "模型" : "你", d.code]), [
    ["模型", "无本轮输入"],
    ["你", "无有效锚词"],
  ]);
});

test("validateGoalOps:你改已有行锚词时只数有效锚词,删掉唯一有效的那一项被拒", () => {
  const anchors = ["甲", A1];
  const rows = { 行甲: row(anchors) };
  const refs = itemRefs(anchors);
  const ctx = { source: "你", inputs: [], released: new Set(), rows, nameSet: [], R: 2 };
  const delItem = (i, extra = {}) =>
    op("行甲", "锚词", null, { kind: "del", source: "你", itemMark: { atSeg: 2, kind: "t", id: refs[i].ref }, ...extra });
  // 删有效项:只剩 1 字锚词,拒收
  let r = validateGoalOps([delItem(1)], ctx);
  assert.equal(r.accepted.length, 0);
  assert.equal(r.dropped[0].code, "无有效锚词");
  // 删无效项:放行
  r = validateGoalOps([delItem(0)], ctx);
  assert.equal(r.accepted.length, 1);
  // 删有效项的同时补一个有效项:放行
  const addOne = op("行甲", "锚词", A2, { kind: "add", source: "你" });
  r = validateGoalOps([delItem(1), addOne], ctx);
  assert.equal(r.accepted.length, 2);
  // 认不出是哪一项的删除按删掉有效项算
  const unknown = op("行甲", "锚词", null, { kind: "del", source: "你", itemMark: { atSeg: 2, kind: "t", id: "占位" } });
  assert.equal(validateGoalOps([unknown], ctx).dropped[0].code, "无有效锚词");
  // 把无效项改写成有效值,再删掉原有效项:仍剩一个有效
  const rewrite = op("行甲", "锚词", A2, { kind: "set", source: "你", itemMark: { atSeg: 2, kind: "t", id: refs[0].ref } });
  r = validateGoalOps([rewrite, delItem(1)], ctx);
  assert.equal(r.accepted.length, 2);
});

test("anchorHit:中文锚词被换行拆开也命中,换行仍是分句界", () => {
  const h = anchorHit(`嗯甲乙\n丙嗯`, A1);
  assert.equal(h.hit, true);
  assert.equal(h.firstPos, 1);
  assert.equal(anchorHit("go ab\ncd now", "ab cd").hit, true, "拉丁锚词空白含换行折叠为一个空格");
  assert.equal(anchorHit(`${A1}\n不嗯`, A1).hit, true, "换行后的否定不影响前一分句");
  assert.equal(anchorHit(`不嗯\n甲乙\n丙`, A1).hit, true);
  // 出现跨分句界时,并起来的范围里有否定标记即算否定
  assert.equal(anchorHit(`不嗯甲乙\n丙嗯`, A1).hit, false);
  assert.equal(anchorHit(`嗯甲乙\n丙不`, A1).hit, false);
  // 闸门与准入同一口径
  const rows = { 行甲: row([A1]) };
  assert.deepEqual(gateRecentGoals(rows, {}, ["嗯嗯甲乙\n丙嗯嗯"], { lastCounted: true }).released.map((x) => x.key), ["行甲"]);
  const r = validateGoalOps(newRowOps("行甲", [A1]), {
    source: "模型", inputs: ["嗯嗯甲乙\n丙嗯嗯"], released: new Set(), rows: {}, nameSet: [], R: 1,
  });
  assert.deepEqual(r.dropped, []);
});

test("anchorHit 与闸门:没有句读的长输入、满是豁免词的长分句都在线性时间内完成", () => {
  let t = performance.now();
  const h = anchorHit("甲乙".repeat(5000), "甲乙");
  assert.equal(h.occ.length, 5000);
  assert.equal(h.hit, true);
  assert.equal(anchorHit("甲乙丙".repeat(20000), "甲乙").occ.length, 20000);
  assert.equal(anchorHit("不错".repeat(5000) + A1, A1).hit, true);
  assert.ok(performance.now() - t < 2000, `anchorHit 用时 ${performance.now() - t}ms`);
  const rows = {};
  for (let i = 0; i < 5; i++) rows["行" + i] = row(["甲乙", "乙丙", "丙甲"]);
  const inp = "甲乙丙".repeat(7000);
  t = performance.now();
  const g = gateRecentGoals(rows, {}, [inp, inp, inp], { lastCounted: true });
  assert.equal(g.released.length, 3);
  assert.ok(performance.now() - t < 3000, `闸门用时 ${performance.now() - t}ms`);
});

// ---------------------------------------------------------------- 生命周期

test("goalLifecycle:参数为 null、空串、非数字时取缺省,与注册表 clampParam 同口径", () => {
  const rows = {};
  const sysRows = {};
  for (let i = 0; i < 8; i++) {
    rows["行" + i] = row([`子丑${i}`]);
    sysRows["行" + i] = { born: i, hit_round: i, miss: 2, last_hit: false };
  }
  for (const params of [{}, { idle_inputs: "", active_cap: "" }, { idle_inputs: null, active_cap: null }, { idle_inputs: "占位", active_cap: "占位" }]) {
    const r = goalLifecycle({ rows, sysRows, R: 9, params, phase: "prune" });
    assert.equal(Object.keys(r.rows).length, 5, JSON.stringify(params));
    assert.ok(r.evicted.every((e) => e.reason === "超上限"), "miss 2 不到缺省的 3,不按闲置删");
  }
  // 数字文字照常钳制;驼峰别名在下划线键为空时生效
  assert.equal(Object.keys(goalLifecycle({ rows, sysRows, R: 9, params: { active_cap: "2" }, phase: "prune" }).rows).length, 2);
  assert.equal(Object.keys(goalLifecycle({ rows, sysRows, R: 9, params: { active_cap: "", activeCap: 3 }, phase: "prune" }).rows).length, 3);
  assert.equal(Object.keys(goalLifecycle({ rows, sysRows, R: 9, params: { idle_inputs: 2 }, phase: "prune" }).rows).length, 0);
});

test("goalLifecycle 与闸门:下划线键与非对象条目不算行,原样保留", () => {
  const rows = { _说明: "占位说明", 行杂: "占位", 行一: row([A1]) };
  const c = goalLifecycle({ rows, sysRows: {}, inputs: [MISS, MISS, MISS], R: 2, phase: "count" });
  assert.deepEqual(Object.keys(c.sysRows), ["行一"]);
  const p = goalLifecycle({ rows, sysRows: c.sysRows, R: 2, phase: "prune", params: { idle_inputs: 3, active_cap: 1 } });
  assert.deepEqual(p.evicted.map((e) => [e.key, e.reason]), [["行一", "闲置"]]);
  assert.deepEqual(Object.keys(p.rows), ["_说明", "行杂"]);
  // goal_hooks.prune:只剩下划线键与杂项时整根保留(存储保留)
  const hp = GOAL_HOOKS.prune({ working: { 近期目标: rows }, sysRows: c.sysRows, R: 2, params: {}, newKeys: [], superseded: [], userWill: new Set() });
  assert.deepEqual(Object.keys(hp.working.近期目标), ["_说明", "行杂"]);
  const g = gateRecentGoals(rows, {}, [HIT1], { lastCounted: true });
  assert.deepEqual(Object.keys(g.reasons), []);
  assert.deepEqual(g.released.map((x) => x.key), ["行一"]);
});

test("goalLifecycle count:逐条计数、短输入冻结、新建行在计数之后初始化", () => {
  const rows = { 行甲: row([A1]), 行乙: row([A2]), 行新: row([A3]) };
  const sys = { 行甲: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" }, 行乙: { born: 1, hit_round: 1, miss: 1, last_hit: false, src: "你" } };
  const r = goalLifecycle({
    rows, sysRows: sys, inputs: [HIT1, SHORT, MISS], R: 5, newKeys: ["行新"], newSrc: new Map([["行新", "指令"]]), phase: "count",
  });
  assert.deepEqual(r.sysRows.行甲, { born: 1, hit_round: 5, miss: 1, last_hit: false, src: "模型" });
  assert.deepEqual(r.sysRows.行乙, { born: 1, hit_round: 1, miss: 3, last_hit: false, src: "你" });
  assert.deepEqual(r.sysRows.行新, { born: 5, hit_round: 5, miss: 0, last_hit: true, src: "指令" });
  assert.equal(r.rows, rows);
  // 没有输入时整轮冻结(只补齐缺省)
  const frozen = goalLifecycle({ rows, sysRows: sys, inputs: [], R: 6, newKeys: [], phase: "count" });
  assert.equal(frozen.sysRows.行乙.miss, 1);
  // rows 里有、数据里没有的系统行丢掉;数据里有、rows 里没有的按缺省补齐
  const extra = goalLifecycle({ rows: { 行甲: row([A1]) }, sysRows: { 行无: { miss: 0 } }, inputs: [], R: 7, phase: "count" });
  assert.deepEqual(Object.keys(extra.sysRows), ["行甲"]);
  assert.deepEqual(extra.sysRows.行甲, { born: 7, hit_round: 7, miss: 0, last_hit: true, src: "你" });
});

test("goalLifecycle prune:闲置按 idle_inputs(缺省 3)清理,被取代可按名单删除,userWill 与本轮新建不删", () => {
  const rows = { 行甲: row([A1]), 行乙: row([A2]), 行丙: row([A3]), 行丁: row(["子丑寅"]) };
  const sysRows = {
    行甲: { born: 1, hit_round: 1, miss: 3, last_hit: false },
    行乙: { born: 1, hit_round: 1, miss: 2, last_hit: false },
    行丙: { born: 1, hit_round: 1, miss: 0, last_hit: true },
    行丁: { born: 1, hit_round: 1, miss: 5, last_hit: false },
  };
  const r = goalLifecycle({
    rows, sysRows, R: 9, newKeys: [], params: {}, superseded: ["行丙"], phase: "prune",
    userWill: new Set(["近期目标.行丁.进展"]),
  });
  assert.deepEqual(Object.keys(r.rows), ["行乙", "行丁"]);
  assert.deepEqual(r.evicted.map((e) => [e.key, e.reason]), [["行甲", "闲置"], ["行丙", "被取代"]]);
  assert.deepEqual(r.evicted[0].row, rows.行甲);
  // 参数钳制与调小
  const r1 = goalLifecycle({ rows, sysRows, R: 9, params: { idle_inputs: 2 }, phase: "prune" });
  assert.deepEqual(Object.keys(r1.rows), ["行丙"]);
  const r0 = goalLifecycle({ rows, sysRows, R: 9, params: { idle_inputs: 0 }, phase: "prune" });
  assert.deepEqual(Object.keys(r0.rows), ["行丙"], "0 钳到 1");
});

test("goalLifecycle prune:顺序 闲置 → 被取代 → 超上限;超上限按 miss 降序、命中轮、诞生轮、行键", () => {
  const mk = (miss, hit, born) => ({ born, hit_round: hit, miss, last_hit: false });
  const rows = {};
  const sysRows = {};
  const spec = { 行一: [1, 5, 1], 行二: [2, 5, 1], 行三: [1, 3, 1], 行四: [1, 5, 0], 行五: [0, 9, 9], 行六: [0, 9, 9], 行七: [0, 9, 9] };
  for (const [k, v] of Object.entries(spec)) {
    rows[k] = row([k + "锚"]);
    sysRows[k] = mk(...v);
  }
  // 行二 同时在被取代名单里,但先被闲置删(idle 2)
  const r = goalLifecycle({ rows, sysRows, R: 10, params: { idle_inputs: 2, active_cap: 3 }, superseded: ["行二"], phase: "prune" });
  assert.equal(r.evicted[0].key, "行二");
  assert.equal(r.evicted[0].reason, "闲置");
  assert.deepEqual(
    r.evicted.slice(1).map((e) => [e.key, e.reason]),
    [["行三", "超上限"], ["行四", "超上限"], ["行一", "超上限"]],
  );
  assert.deepEqual(Object.keys(r.rows), ["行五", "行六", "行七"]);
});

test("goalLifecycle prune:剩下的全是本轮新建仍超限时拒收最晚新建的", () => {
  const rows = { 行一: row(["子丑寅"]), 行二: row(["卯辰巳"]), 行三: row(["申酉戌"]) };
  const r = goalLifecycle({
    rows, sysRows: {}, R: 3, newKeys: ["行一", "行二", "行三"], params: { active_cap: 2 }, phase: "prune",
  });
  assert.deepEqual(r.rejectedNew, ["行三"]);
  assert.deepEqual(Object.keys(r.rows), ["行一", "行二"]);
  assert.deepEqual(r.evicted, []);
});

test("模块关闭:连续 3 条有效输入未命中,生命周期照跑把行清掉,重新开启时已不在", () => {
  let working = { 近期目标: { 行甲: row([A1]) } };
  let sys = { 行甲: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" } };
  for (let R = 2; R <= 4; R++) {
    const d = GOAL_HOOKS.derive({ working, sysRows: sys, R, newKeys: [], newSrc: new Map(), inputs: [MISS], userWill: new Set() });
    sys = d.sysRows;
    const p = GOAL_HOOKS.prune({ working, sysRows: sys, R, params: {}, newKeys: [], superseded: [], userWill: new Set() });
    working = p.working;
    sys = p.sysRows;
    if (R < 4) assert.ok(working.近期目标?.行甲, `第 ${R} 轮仍在`);
  }
  assert.equal(working.近期目标, undefined, "行全部删掉时整根删除");
  assert.deepEqual(sys, {});
});

test("rows 经 $meta 逐楼继承:上一楼的计数结果作为下一楼的底座,只有 rows 变化也看得出来", () => {
  const rows = { 行甲: row([A1]) };
  const f1 = goalLifecycle({ rows, sysRows: {}, inputs: [], R: 1, newKeys: ["行甲"], newSrc: new Map([["行甲", "模型"]]), phase: "count" }).sysRows;
  const f2 = goalLifecycle({ rows, sysRows: f1, inputs: [MISS], R: 2, phase: "count" }).sysRows;
  const f3 = goalLifecycle({ rows, sysRows: f2, inputs: [HIT1], R: 3, phase: "count" }).sysRows;
  const f4 = goalLifecycle({ rows, sysRows: f3, inputs: [HIT1], R: 4, phase: "count" }).sysRows;
  assert.deepEqual(f2.行甲, { born: 1, hit_round: 1, miss: 1, last_hit: false, src: "模型" });
  assert.deepEqual(f3.行甲, { born: 1, hit_round: 1, miss: 2, last_hit: true, src: "模型" });
  assert.deepEqual(f4.行甲, { born: 1, hit_round: 4, miss: 0, last_hit: true, src: "模型" });
  // 业务数据没变,系统字段变了:引擎的比较集合含 rows,这一楼不会被"无变化跳过"
  assert.notDeepEqual(f2, f1);
});

test("rowTouchedBy:按路径键识别行本身与后代键,不把别的行误认", () => {
  const coll = new Set(["近期目标.行甲.进展", "近期目标.「行.乙」"]);
  assert.equal(rowTouchedBy(coll, "近期目标", "行甲"), true);
  assert.equal(rowTouchedBy(coll, "近期目标", "行.乙"), true);
  assert.equal(rowTouchedBy(coll, "近期目标", "行"), false);
  assert.equal(rowTouchedBy(null, "近期目标", "行甲"), false);
});

// ---------------------------------------------------------------- 注入格式

test("formatGoalsForMain:逐字格式,进展为空时连分隔符省略,锚词与系统字段不进入", () => {
  const lines = formatGoalsForMain([
    { key: "行甲", 目标: "占位目标", 进展: "占位进展", 锚词: [A1], miss: 0 },
    { key: "行乙", 目标: "占位目标二", 进展: "" },
    ["行丙", { 目标: "占位\n目标三", 锚词: [A2] }],
  ]);
  assert.deepEqual(lines, [
    "  行甲: 占位目标 · 进展 占位进展",
    "  行乙: 占位目标二",
    "  行丙: 占位 目标三",
  ]);
  assert.ok(!lines.join("").includes(A1));
});

// ---------------------------------------------------------------- 出口

const goalSnapshot = () => ({
  世界: { 时间: "时刻占位" },
  近期目标: { 行甲: { 目标: "占位目标", 进展: "占位进展", 锚词: [A1] } },
  $meta: { v: 2, round: 3, rows: { 近期目标: { 行甲: { born: 1, hit_round: 3, miss: 0, last_hit: true, src: "模型" } } } },
});

test("GC 写回后近期目标保留:结果框不含近期目标,手改差分不产生任何近期目标变更行", () => {
  const raw = goalSnapshot();
  const shown = projectGcView(raw, { activeModules: ["近期目标"] });
  assert.equal(shown.近期目标, undefined, "GC 看不到近期目标");
  // 用户在结果框里改了一个字段,近期目标根自然不在框里
  const edited = { ...shown, 世界: { ...shown.世界, 时间: "时刻占位二" } };
  const ops = diffToOps(shown, edited, { source: "你", excludeRoots: ["近期目标"], scope: "visible" });
  assert.ok(ops.length > 0);
  assert.ok(ops.every((o) => o.segs[0] !== "近期目标"), "不删也不改近期目标");
  // 即使有人在结果框里手写了近期目标根,也被 excludeRoots 挡掉
  const forged = { ...edited, 近期目标: { 行乙: { 目标: "占位" } } };
  const ops2 = diffToOps(shown, forged, { source: "你", excludeRoots: ["近期目标"], scope: "visible" });
  assert.ok(ops2.every((o) => o.segs[0] !== "近期目标"));
  assert.ok(raw.近期目标.行甲, "快照原样");
});

test("原始变量读取与内部宏路径都取不到目标:aux 宏、旁路剥离、启用扫描", () => {
  const raw = goalSnapshot();
  const opts = { pipeline: "v7", activeModules: ["近期目标"], audience: "aux", chat: [ai(), user(HIT1)], gateCtx: { type: "normal" }, baseIdx: 0 };
  for (const p of [undefined, "近期目标", "近期目标.行甲", "近期目标.行甲.目标", "近期目标[行甲].进展"]) {
    const out = resolveMainMacroText(raw, p, opts);
    assert.ok(!out.includes("占位目标") && !out.includes("占位进展"), String(p));
  }
  // 旁路出口(processMacros、getVariableValueByString、思考引擎、{{GRUDGE_STATUS::n}} 渲染副本)的共用剥离
  const aux = stripAuxOnlyRoots(toStatusView(raw));
  assert.equal(aux.近期目标, undefined);
  assert.ok(!JSON.stringify(aux).includes("占位目标"));
  // 用户预设里整块或子路径读 grudge_data 的原始读取,启用扫描能查出来
  const scan = scanForGoalLeaks([
    { where: "预设:占位", text: "{{get_message_variable::grudge_data}}" },
    { where: "预设:占位二", text: "{{format_message_variable::grudge_data.近期目标}}" },
  ]);
  assert.equal(scan.rawReads.length, 2);
});

test("validateGoalOps:丢弃记录与 $meta.dropped 同形,变更行不随记录序列化", () => {
  const r = validateGoalOps(newRowOps("行甲", [A2]), {
    source: "模型", inputs: [HIT1], released: new Set(), rows: {}, nameSet: [], R: 1,
  });
  assert.ok(r.dropped.length > 0);
  for (const d of r.dropped) {
    assert.deepEqual(Object.keys(d), ["code", "path", "line", "raw", "source", "policy", "counted", "detail"]);
    assert.ok(d.op, "引擎与面板可回查变更行");
    assert.ok(!JSON.stringify(d).includes('"op"'));
  }
});
