// 面板读数纯函数单测(设计 D10 一 19,D7 五)。夹具一律用占位符。
// 运行:在扩展目录下 node --test tests/panel_data.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import * as PD from "../scripts/panel/panel_data.js";
import { hashText, normalizeFloorBody, toStatusView } from "../scripts/utils.js";
import { decodePathKey, encodePathKey } from "../scripts/v7/paths.js";
import { projectMain } from "../scripts/status_project.js";
import { AVATAR_PALETTE } from "../scripts/panel/panel_style.js";

// ---------------------------------------------------------------- 夹具

const rawHash = (t) => hashText(normalizeFloorBody(t));
// 模拟 statusBodyFor 的清洗口径(只去渲染标记),P1 body_hash 按它算
const bodyOf = (t) => normalizeFloorBody(t);

let uidSeq = 0;
const newUid = () => `f${String(++uidSeq).padStart(12, "0")}`;
let sdSeq = 0;
const newSd = () => `SD${++sdSeq}`;

function world(tag) {
  return { 时间: "2000/01/01 00:00", 当前地点: `地点${tag}`, 天气: `天气${tag}`, 氛围标签: "Daily" };
}

function biz(tag, extra = {}) {
  return { 世界: world(tag), _user: { 持有金钱: `金${tag}` }, ...extra };
}

// v7 自有快照(带 floor_uid 与 raw_hash)
function v7Data(body, bizObj, meta = {}) {
  return { ...bizObj, $meta: { v: 2, pipeline: "v7", floor_uid: newUid(), raw_hash: rawHash(body), round: 1, rev: 1, ...meta } };
}

function aiMsg(body, grudge, extra = {}) {
  const sd = newSd();
  const vars = grudge === undefined ? [{}] : [{ grudge_data: grudge }];
  return { is_user: false, name: "占位角色", mes: body, swipes: [body], swipe_id: 0, send_date: sd, swipe_info: [{ send_date: sd }], variables: vars, ...extra };
}

function userMsg(text, extra = {}) {
  return { is_user: true, name: "占位用户", mes: text, swipes: [text], swipe_id: 0, send_date: newSd(), variables: [{}], ...extra };
}

// ---------------------------------------------------------------- readSlot 与格归属

test("readSlot:对象形态的变量按下标键读,v7 自有快照为 own", () => {
  const body = "正文占位一";
  const data = v7Data(body, biz("A"));
  const m = aiMsg(body, undefined);
  m.variables = { 0: { grudge_data: data, grudge_brief: { v: 1, text: "概览占位", to: data.$meta.floor_uid } } };
  const chat = [m];
  const s = PD.readSlot(chat, 0);
  assert.equal(s.own, true);
  assert.equal(s.data, data, "直接读原对象,不拷贝");
  assert.equal(s.meta, data.$meta);
  assert.equal(s.cls.trustedV7, true);
  assert.equal(s.legacy, false);
  assert.equal(s.inheritedFrom, null);
  assert.equal(s.brief.text, "概览占位", "to 等于可信 floor_uid 的概览有效");
});

test("readSlot:v6 楼(无 $meta)与带 P1 body_hash 的旧楼都按自有快照显示", () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const b4 = "正文占位四";
  const chat = [
    aiMsg(b0, v7Data(b0, biz("A"))),
    userMsg("输入占位一"),
    aiMsg(b2, biz("B")), // v6:没有 $meta,业务与前一自有楼不同
    userMsg("输入占位二"),
    aiMsg(b4, { ...biz("C"), $meta: { v: 1, body_hash: hashText(bodyOf(b4)) } }), // P1 旧楼
  ];
  const v6 = PD.readSlot(chat, 2, { bodyOf });
  assert.equal(v6.own, true);
  assert.equal(v6.legacy, true);
  assert.equal(v6.meta, null, "没有 $meta 时 meta 为空");
  const p1 = PD.readSlot(chat, 4, { bodyOf });
  assert.equal(p1.own, true);
  assert.equal(p1.legacy, true);
  assert.equal(p1.v6Written, false);
});

test("readSlot:克隆槽按继承显示,inheritedFrom 指向血统底座", () => {
  const b0 = "正文占位零";
  const d0 = v7Data(b0, biz("A"));
  const b2 = "正文占位二";
  // 提示词模板把整份变量克隆进新楼:floor_uid 与更早的楼相同
  const clone = { ...biz("A"), $meta: { ...d0.$meta } };
  const b4 = "正文占位四";
  const chat = [
    aiMsg(b0, d0),
    userMsg("输入占位一"),
    aiMsg(b2, clone),
    userMsg("输入占位二"),
    aiMsg(b4, { ...biz("A") }), // 无 $meta 且业务与前一自有楼相同:克隆
  ];
  const s2 = PD.readSlot(chat, 2);
  assert.equal(s2.cls.kind, "clone");
  assert.equal(s2.own, false);
  assert.equal(s2.data, null);
  assert.equal(s2.inheritedFrom, 0);
  const s4 = PD.readSlot(chat, 4);
  assert.equal(s4.cls.kind, "clone");
  assert.equal(s4.inheritedFrom, 0);
  assert.equal(PD.readSlot(chat, 4, { lineage: false }).inheritedFrom, null, "lineage:false 不回溯");
});

test("latestStatusFloor:跳过用户楼、空对象、只剩 $meta 的楼与克隆槽,不跳过隐藏 AI 楼", () => {
  const b0 = "正文占位零";
  const d0 = v7Data(b0, biz("A"));
  const b2 = "正文占位二";
  const chat = [
    aiMsg(b0, d0),
    userMsg("输入占位一"),
    aiMsg(b2, v7Data(b2, biz("B")), { is_system: true }),
    userMsg("输入占位二"),
    aiMsg("正文占位四", {}),
    userMsg("输入占位三"),
    aiMsg("正文占位六", { $meta: { v: 2, floor_uid: newUid() } }),
    userMsg("输入占位四"),
    aiMsg("正文占位八", { ...biz("B"), $meta: { ...d0.$meta } }),
  ];
  assert.equal(PD.latestStatusFloor(chat), 2);
  assert.equal(PD.latestAiFloor(chat), 8);
  assert.equal(PD.hasBusiness({}), false);
  assert.equal(PD.hasBusiness({ $meta: { v: 2 } }), false);
});

// ---------------------------------------------------------------- 楼的角色

test("statusRoleOf:最新状态楼、最新 AI 楼无快照、倒计时与失败目标、自有与继承", () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const chat = [
    aiMsg(b0, v7Data(b0, biz("A"))),
    userMsg("输入占位一"),
    aiMsg(b2, v7Data(b2, biz("B"))),
    userMsg("输入占位二"),
    aiMsg("正文占位四"), // 没有快照,不是最新 AI 楼
    userMsg("输入占位三"),
    aiMsg("正文占位六"), // 最新 AI 楼,没有快照
  ];
  const ctx = { latestStatusIdx: PD.latestStatusFloor(chat), latestAiIdx: PD.latestAiFloor(chat) };
  assert.equal(PD.statusRoleOf(chat, 2, ctx), "latest_status");
  assert.equal(PD.statusRoleOf(chat, 6, ctx), "latest_ai_pending");
  assert.equal(PD.statusRoleOf(chat, 6, { ...ctx, targets: [6] }), "latest_ai_pending", "最新 AI 楼优先");
  assert.equal(PD.statusRoleOf(chat, 0, ctx), "own");
  assert.equal(PD.statusRoleOf(chat, 4, ctx), "inherited");
  assert.equal(PD.statusRoleOf(chat, 4, { ...ctx, targets: new Set([4]) }), "target", "倒计时或失败记录指向的楼");
  assert.equal(PD.statusRoleOf(chat, 0, { ...ctx, targets: [0] }), "target");
  // 不给 ctx 时现算
  assert.equal(PD.statusRoleOf(chat, 2), "latest_status");
  assert.equal(PD.statusRoleOf(chat, 6), "latest_ai_pending");
});

// ---------------------------------------------------------------- 正文哈希自校验

test("selfCheck:只对自有快照做,继承楼为 skip;正文相符为 ok", () => {
  const b0 = "正文占位零";
  const chat = [aiMsg(b0, v7Data(b0, biz("A"))), userMsg("输入占位一"), aiMsg("正文占位二")];
  const own = PD.readSlot(chat, 0);
  assert.deepEqual(PD.selfCheck(chat[0], own), { state: "ok", via: "raw_hash" });
  const inh = PD.readSlot(chat, 2);
  assert.deepEqual(PD.selfCheck(chat[2], inh), { state: "skip" });
  // 渲染标记不影响哈希
  chat[0].mes = `${b0}\n\n{{GRUDGE_STATUS::0}}`;
  assert.equal(PD.selfCheck(chat[0], PD.readSlot(chat, 0)).state, "ok");
});

test("selfCheck:续写后同一格判为已过时,不是错位(评审 R3-F25)", () => {
  const a = "正文占位甲";
  const b = "正文占位乙";
  const m = aiMsg(a, undefined);
  m.swipes = [a, b];
  m.swipe_info = [{ send_date: "SDa" }, { send_date: "SDb" }];
  m.variables = [{ grudge_data: v7Data(a, biz("A")) }, { grudge_data: v7Data(b, biz("B")) }];
  const chat = [m];
  // 续写:同一格正文变长,send_date 也被改写
  m.mes = `${a}续写占位`;
  m.swipes[0] = m.mes;
  m.send_date = "SDc";
  m.swipe_info[0].send_date = "SDc";
  const r = PD.selfCheck(m, PD.readSlot(chat, 0));
  assert.equal(r.state, "stale_body");
  assert.equal(r.realignTo, undefined);
});

test("selfCheck:两格正文互换时为错位,指出对方格并判定互相匹配", () => {
  const a = "正文占位甲";
  const b = "正文占位乙";
  const m = aiMsg(b, undefined);
  // 分支预览器拖动排序:只交换正文,不动变量
  m.swipes = [b, a];
  m.variables = [{ grudge_data: v7Data(a, biz("A")) }, { grudge_data: v7Data(b, biz("B")) }];
  const r = PD.selfCheck(m, PD.readSlot([m], 0));
  assert.equal(r.state, "misaligned");
  assert.equal(r.realignTo, 1);
  assert.equal(r.mutual, true);
  assert.equal(r.orphan, false);
});

test("selfCheck:本格变量的正文已不在本楼时 orphan 为真;两格都声称当前正文时有歧义", () => {
  const gone = "正文占位已删";
  const cur = "正文占位现";
  const other = "正文占位他";
  const m = aiMsg(cur, undefined);
  m.swipes = [cur, other];
  m.variables = [{ grudge_data: v7Data(gone, biz("A")) }, { grudge_data: v7Data(cur, biz("B")) }];
  const r = PD.selfCheck(m, PD.readSlot([m], 0));
  assert.equal(r.state, "misaligned");
  assert.equal(r.realignTo, 1);
  assert.equal(r.mutual, false);
  assert.equal(r.orphan, true);

  const m2 = aiMsg(cur, undefined);
  m2.swipes = [cur, other, other];
  m2.variables = [
    { grudge_data: v7Data(gone, biz("A")) },
    { grudge_data: v7Data(cur, biz("B")) },
    { grudge_data: v7Data(cur, biz("C")) },
  ];
  const r2 = PD.selfCheck(m2, PD.readSlot([m2], 0));
  assert.equal(r2.state, "misaligned");
  assert.equal(r2.ambiguous, true);
  assert.equal(r2.realignTo, undefined, "有歧义时不给对齐目标");
});

test("selfCheck:只有 P1 body_hash 时用 bodyOfV6 判断,失配附正则变化的说明;没有哈希为 no_hash", () => {
  const b = "正文占位一";
  const m = aiMsg(b, { ...biz("A"), $meta: { v: 1, body_hash: hashText(bodyOf(b)) } });
  const chat = [m];
  const slot = PD.readSlot(chat, 0, { bodyOf });
  assert.equal(PD.selfCheck(m, slot, { bodyOfV6: bodyOf }).state, "ok");
  m.mes = "正文占位被编辑";
  const r = PD.selfCheck(m, PD.readSlot(chat, 0, { bodyOf: () => "不相关" }), { bodyOfV6: bodyOf });
  assert.equal(r.state, "stale_body");
  assert.equal(r.via, "body_hash");
  assert.equal(r.note, "可能因状态正则设置变化");
  assert.equal(PD.selfCheck(m, slot, {}).state, "no_hash", "没有清洗函数时不核对");

  const v6 = aiMsg("正文占位二", biz("B"));
  assert.deepEqual(PD.selfCheck(v6, PD.readSlot([v6], 0)), { state: "no_hash" });
});

test("selfCheck:当前 swipe_id 不小于 swipes.length 时为 pending", () => {
  const b = "正文占位一";
  const m = aiMsg(b, v7Data(b, biz("A")));
  m.swipe_id = 1;
  const r = PD.selfCheck(m, { own: true, swipeId: 1, idx: 0, meta: { raw_hash: rawHash(b) } });
  assert.equal(r.state, "pending");
});

// ---------------------------------------------------------------- 楼的视图模型

test("buildFloorVM:自有楼的读数、继承楼取底座读数,editable 只在 v7 的最新状态楼", () => {
  const b0 = "正文占位零";
  const d0 = v7Data(
    b0,
    biz("A", {
      女性角色: { 角色甲: { 在场追踪: { 状态: "在场" } }, 角色乙: { 在场追踪: { 状态: "已死亡" } } },
      男性角色: { 角色丙: { 在场追踪: { 状态: "离场" } } },
      地点簿: { 行甲: { 类型: "居所" } },
    }),
    { round: 3, locks: { "世界.天气": { scope: "field", until_round: null } }, changes_src: { "世界.天气": "m", "世界.时间": "u" } },
  );
  const chat = [aiMsg(b0, d0), userMsg("输入占位一"), aiMsg("正文占位二")];
  const vm = PD.buildFloorVM(chat, 0, { pipeline: "v7", activeModules: ["地点簿"] });
  assert.equal(vm.own, true);
  assert.equal(vm.role, "latest_status");
  assert.equal(vm.editable, true);
  assert.equal(vm.round, 3);
  assert.equal(vm.place, "地点A");
  assert.equal(vm.atmo.value, "Daily");
  assert.deepEqual(vm.presentChars.map((c) => c.name), ["角色甲"]);
  assert.deepEqual(vm.retiredChars.map((c) => c.name), ["角色乙"]);
  assert.equal(vm.locksCount, 1);
  assert.equal(vm.changesCount, 2);
  assert.equal(vm.modules.地点簿.active, true);
  assert.equal(vm.modules.地点簿.hasData, true);
  assert.equal(vm.modules.势力簿.hasData, false);
  assert.equal(vm.check.state, "ok");
  assert.equal(vm.sizeBytes, PD.sizeOf(d0));

  const v6vm = PD.buildFloorVM(chat, 0, { pipeline: "v6" });
  assert.equal(v6vm.editable, false, "v6 卡只读");

  const inh = PD.buildFloorVM(chat, 2, { pipeline: "v7" });
  assert.equal(inh.own, false);
  assert.equal(inh.role, "latest_ai_pending");
  assert.equal(inh.inheritedFrom, 0);
  assert.equal(inh.place, "地点A", "继承楼显示底座的读数");
  assert.equal(inh.editable, false);
  assert.equal(inh.check.state, "skip");
});

// ---------------------------------------------------------------- 时间线

test("buildTimeline:遍历全部 AI 楼(含被总结隐藏的),只收有效概览", () => {
  const b0 = "正文占位零";
  const d0 = v7Data(b0, biz("A"), { round: 1 });
  const b2 = "正文占位二";
  const d2 = v7Data(b2, biz("B"), { round: 2 });
  const b4 = "正文占位四";
  const d4 = v7Data(b4, biz("C"), { round: 3 });
  const m0 = aiMsg(b0, d0, { is_system: true });
  m0.variables[0].grudge_brief = { v: 1, text: "概览占位零", from: d0.$meta.floor_uid, to: d0.$meta.floor_uid, src: "模型" };
  const m2 = aiMsg(b2, d2);
  // 克隆来的概览:to 指向别的楼,无效
  m2.variables[0].grudge_brief = { v: 1, text: "概览占位克隆", from: d0.$meta.floor_uid, to: d0.$meta.floor_uid, src: "模型" };
  const m4 = aiMsg(b4, d4);
  m4.variables[0].grudge_brief = { v: 1, text: "概览占位四", from: d2.$meta.floor_uid, to: d4.$meta.floor_uid, src: "你" };
  const chat = [m0, userMsg("输入占位一"), m2, userMsg("输入占位二"), m4, userMsg("输入占位三"), aiMsg("正文占位六")];
  const tl = PD.buildTimeline(chat);
  assert.deepEqual(tl.map((r) => r.idx), [0, 2, 4, 6]);
  assert.equal(tl[0].hidden, true);
  assert.equal(tl[0].brief, "概览占位零");
  assert.equal(tl[0].round, 1);
  assert.equal(tl[0].place, "地点A");
  assert.equal(tl[1].brief, null, "克隆概览不收");
  assert.equal(tl[2].brief, "概览占位四");
  assert.equal(tl[2].briefFrom, 2, "覆盖多楼:起点按楼指纹找回楼号");
  assert.equal(tl[2].briefTo, 4);
  assert.equal(tl[2].src, "你");
  assert.equal(tl[3].own, false);
  assert.equal(tl[3].time, "");
  // 分批:from 与 limit
  assert.deepEqual(PD.buildTimeline(chat, { from: 2, limit: 2 }).map((r) => r.idx), [2, 4]);
});

// ---------------------------------------------------------------- 字段历史

test("fieldHistory:含 v6 楼与旧楼,相邻相同的值合并,来源取 changes_src", () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const b4 = "正文占位四";
  const b6 = "正文占位六";
  const chat = [
    aiMsg(b0, v7Data(b0, biz("A"), { round: 1, changes_src: { "世界.天气": "m" } })),
    userMsg("输入占位一"),
    aiMsg(b2, { ...biz("A"), _user: { 持有金钱: "金Z" } }), // v6 楼:天气同上一楼
    userMsg("输入占位二"),
    aiMsg(b4, v7Data(b4, biz("B"), { round: 3, changes_src: { "世界.天气": "u" }, ts: { "世界.天气": { t: "2000/01/02 00:00", r: 3 } } })),
    userMsg("输入占位三"),
    aiMsg(b6), // 没有快照的楼不列出
  ];
  const h = PD.fieldHistory(chat, encodePathKey(["世界", "天气"]));
  assert.equal(h.length, 2);
  assert.equal(h[0].idx, 0);
  assert.equal(h[0].value, "天气A");
  assert.equal(h[0].untilIdx, 2, "v6 楼与上一楼同值,合并");
  assert.equal(h[0].src, "模型");
  assert.equal(h[0].changed, false);
  assert.equal(h[1].idx, 4);
  assert.equal(h[1].value, "天气B");
  assert.equal(h[1].changed, true);
  assert.equal(h[1].src, "你");
  assert.equal(h[1].ts, "2000/01/02 00:00");
  // 取值变化的 v6 楼单列,来源为未知
  const money = PD.fieldHistory(chat, encodePathKey(["_user", "持有金钱"]));
  assert.deepEqual(money.map((x) => [x.idx, x.value]), [[0, "金A"], [2, "金Z"], [4, "金B"]]);
  assert.equal(money[1].src, "未知");
  // upto 截止
  assert.equal(PD.fieldHistory(chat, encodePathKey(["世界", "天气"]), { upto: 2 }).length, 1);
});

// ---------------------------------------------------------------- 差分

test("diffViews:叶子级新增、修改、删除,系统根不参与,列表项按 token 对齐", () => {
  const a = {
    世界: { 时间: "2000/01/01 00:00", 天气: "天气A", 环境设定: ["项P", "项Q"] },
    _user: { 持有金钱: "金A" },
    $meta: { v: 2, rev: 1 },
  };
  const b = {
    世界: { 时间: "2000/01/01 00:05", 当前地点: "地点A", 环境设定: ["项Q", "项R"] },
    _user: { 持有金钱: "金A" },
    $meta: { v: 2, rev: 9 },
  };
  const d = PD.diffViews(a, b);
  const by = (k) => d.find((x) => x.k === k);
  assert.equal(by("世界.时间").kind, "mod");
  assert.equal(by("世界.时间").before, "2000/01/01 00:00");
  assert.equal(by("世界.时间").after, "2000/01/01 00:05");
  assert.equal(by("世界.天气").kind, "del");
  assert.equal(by("世界.当前地点").kind, "add");
  const listOps = d.filter((x) => decodePathKey(x.k).item);
  assert.equal(listOps.length, 2, "只动了一删一增,共同项不出现");
  assert.deepEqual(listOps.map((x) => [x.kind, x.before ?? x.after]).sort(), [["add", "项R"], ["del", "项P"]]);
  for (const x of listOps) assert.equal(decodePathKey(x.k).item.kind, "t");
  assert.ok(!d.some((x) => x.k.startsWith("$meta")), "系统根不参与");
  assert.ok(!d.some((x) => x.k.startsWith("_user")), "相同的字段不出现");
  assert.deepEqual(PD.diffViews(a, a), []);
});

test("diffViews:一侧只有空容器(只建了根的 _user:{}、空列表)不记新增或删除", () => {
  const a = { 世界: { 时间: "2000/01/01 00:00" } };
  const b = { 世界: { 时间: "2000/01/01 00:00", 环境设定: [] }, _user: {} };
  assert.deepEqual(PD.diffViews(a, b), []);
  assert.deepEqual(PD.diffViews(b, a), []);
  const c = { 世界: { 时间: "2000/01/01 00:00" }, _user: { 持有金钱: "金A", 信息: {} } };
  assert.deepEqual(
    PD.diffViews(a, c).map((x) => [x.k, x.kind]),
    [["_user.持有金钱", "add"]],
    "空子对象同样不记,有值的叶子照常记",
  );
});

// ---------------------------------------------------------------- 本楼变更

test("changesForFloor:相对血统底座的变更与来源,丢弃记录四节分组,本轮淘汰与覆盖层冲突", () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  const d2 = v7Data(b2, biz("B"), {
    round: 4,
    changes_src: { "世界.当前地点": "m", "世界.天气": "u" },
    dropped: [
      { code: "locked", path: "世界.氛围标签" },
      { code: "bad_path", path: "" },
      { code: "bad_enum", path: "世界.氛围标签" },
      { code: "overlay_conflict", path: "世界.天气" },
      { code: "锚词非原文", policy: true, path: "近期目标.行甲.锚词" },
    ],
    evicted: { 地点簿: [{ key: "行旧", round: 4 }, { key: "行更旧", round: 2 }] },
    pending_delete: [{ k: "女性角色.角色甲", from: "模型", round: 4 }],
    derive_notes: [{ what: "离场时长", reason: "时间不可解析" }],
  });
  const chat = [aiMsg(b0, v7Data(b0, biz("A"))), userMsg("输入占位一"), aiMsg(b2, d2)];
  const r = PD.changesForFloor(chat, 2);
  assert.equal(r.own, true);
  assert.equal(r.baseIdx, 0);
  const place = r.changes.find((c) => c.k === "世界.当前地点");
  assert.equal(place.kind, "mod");
  assert.equal(place.src, "模型");
  assert.equal(r.changes.find((c) => c.k === "世界.天气").src, "你");
  assert.equal(r.dropped.locked.length, 1);
  assert.equal(r.dropped.parse.length, 1);
  assert.equal(r.dropped.other.length, 2);
  assert.equal(r.dropped.policy.length, 1);
  assert.equal(r.dropped.parse[0].label, "路径不合法");
  assert.equal(r.overlayConflicts.length, 1);
  assert.deepEqual(r.evictedThisRound.map((e) => e.key), ["行旧"]);
  assert.equal(r.pendingDelete.length, 1);
  assert.equal(r.deriveNotes.length, 1);
  assert.equal(r.v6Written, false);

  // 继承楼没有本楼变更
  const chat2 = [...chat, userMsg("输入占位二"), aiMsg("正文占位四")];
  const inh = PD.changesForFloor(chat2, 4);
  assert.equal(inh.own, false);
  assert.equal(inh.baseIdx, 2);
  assert.deepEqual(inh.changes, []);
});

test("classifySlot:v6 在同一正文上重写过的 v7 楼标 v6Written,仍为可信自有", () => {
  const b = "正文占位一";
  const d = v7Data(b, biz("A"));
  d.$meta.v = 1;
  d.$meta.pipeline = "v6";
  const chat = [aiMsg(b, d)];
  const s = PD.readSlot(chat, 0);
  assert.equal(s.own, true);
  assert.equal(s.v6Written, true);
  assert.equal(s.cls.trustedV7, true);
  assert.equal(PD.changesForFloor(chat, 0).v6Written, true);
});

// ---------------------------------------------------------------- 近期目标注入重算

function goalChat(userText) {
  const b0 = "正文占位零";
  const d0 = v7Data(
    b0,
    biz("A", {
      近期目标: {
        行甲: { 目标: "占位目标甲", 锚词: ["甲乙丙"] },
        行乙: { 目标: "占位目标乙", 锚词: ["己庚辛"] },
        _行丙: { 目标: "占位目标丙", 锚词: ["甲乙丙"] },
      },
    }),
    {
      round: 2,
      rows: {
        近期目标: {
          行甲: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" },
          行乙: { born: 1, hit_round: 1, miss: 0, last_hit: true, src: "模型" },
        },
      },
    },
  );
  return [aiMsg(b0, d0), userMsg("被隐藏的占位输入甲乙丙", { is_system: true }), userMsg(userText), aiMsg("正文占位三")];
}

const GOAL_ON = Object.freeze({ pipeline: "v7", activeModules: ["近期目标"] });

test("goalInjectionStatus:与主模型宏同一口径(同一底座、同一批输入、同一 projectMain)", () => {
  const text = "占位输入去甲乙丙那边走一趟";
  const chat = goalChat(text);
  const st = PD.goalInjectionStatus(chat, 3, GOAL_ON);
  assert.deepEqual(Object.keys(st).sort(), ["行乙", "行甲"], "下划线行键与非对象行不算行");
  assert.equal(st.行甲.injected, true);
  assert.equal(st.行乙.injected, false);
  assert.equal(st.行乙.reason, "未命中");
  assert.equal(st.行甲.recomputed, true);

  // 生成那一刻主模型宏的口径:聊天停在用户楼,闸门类型 normal,底座为第 0 楼
  const main = projectMain(chat[0].variables[0].grudge_data, {
    audience: "main",
    pipeline: "v7",
    activeModules: ["近期目标"],
    chat: chat.slice(0, 3),
    gateCtx: { type: "normal" },
    baseIdx: 0,
  });
  const mainKeys = main.modules.近期目标?.keys ?? [];
  const panelKeys = Object.keys(st).filter((k) => st[k].injected);
  assert.deepEqual(panelKeys.sort(), [...mainKeys].sort());
  for (const k of Object.keys(st)) {
    if (!st[k].injected) assert.equal(st[k].reason, main.gate.reasons[k] ?? "未命中");
  }
});

test("goalInjectionStatus:用户楼事后被编辑时按当前文本重算;模块未启用时全部未注入", () => {
  const chat = goalChat("占位输入去甲乙丙那边走一趟");
  chat[2].mes = "占位输入改成去己庚辛那边";
  const st = PD.goalInjectionStatus(chat, 3, GOAL_ON);
  assert.equal(st.行甲.injected, false);
  assert.equal(st.行乙.injected, true);
  const off = PD.goalInjectionStatus(chat, 3, { moduleActive: false });
  assert.equal(off.行甲.injected, false);
  assert.equal(off.行甲.reason, "模块未启用");
  // 否定分句不放行
  chat[2].mes = "占位输入不去甲乙丙那边了";
  assert.equal(PD.goalInjectionStatus(chat, 3, GOAL_ON).行甲.injected, false);
  // 底座没有近期目标时为空
  assert.deepEqual(PD.goalInjectionStatus([aiMsg("正文占位", v7Data("正文占位", biz("A")))], 0), {});
});

// ---------------------------------------------------------------- 体积与用量

test("sizeOf 不计 $meta;metaSizeOf 分项;chatSizeEstimate 按 UTF-8 字节估算", () => {
  const d = { 世界: { 天气: "天气A" }, $meta: { v: 2, overlay: { k: { v: "值" } }, oplog: [{ id: "o1" }] } };
  const bizBytes = Buffer.byteLength(JSON.stringify(toStatusView(d)), "utf8");
  assert.equal(PD.sizeOf(d), bizBytes);
  const big = { ...d, $meta: { ...d.$meta, oplog: new Array(200).fill({ id: "o" }) } };
  assert.equal(PD.sizeOf(big), bizBytes, "$meta 变大不影响业务字节数");
  const ms = PD.metaSizeOf(d.$meta);
  assert.equal(ms.total, Buffer.byteLength(JSON.stringify(d.$meta), "utf8"));
  assert.equal(ms.overlay, Buffer.byteLength(JSON.stringify(d.$meta.overlay), "utf8"));
  assert.equal(ms.oplog, Buffer.byteLength(JSON.stringify(d.$meta.oplog), "utf8"));
  assert.deepEqual(PD.metaSizeOf(null), { total: 0, overlay: 0, oplog: 0 });

  const m1 = aiMsg("正文占位", d);
  const m2 = userMsg("输入");
  const est = PD.chatSizeEstimate([m1, m2]);
  const vars = Buffer.byteLength(JSON.stringify(m1.variables[0]), "utf8") + Buffer.byteLength(JSON.stringify(m2.variables[0]), "utf8");
  const txt = Buffer.byteLength("正文占位", "utf8") + Buffer.byteLength("输入", "utf8");
  assert.equal(est.vars, vars);
  assert.equal(est.text, txt);
  assert.equal(est.total, vars + txt);
  assert.equal(est.estimated, true);
  assert.equal(PD.SIZE_WARN_BYTES, 64 * 1024);
});

test("usageTable:最近各自有快照楼的用量、合计、finish_reason 分布与命中率中位数", () => {
  const mk = (tag, usage, fr) => {
    const body = `正文占位${tag}`;
    return aiMsg(body, v7Data(body, biz(tag), { usage, finish_reason: fr }));
  };
  const chat = [
    mk("A", { prompt_tokens: 100, prompt_cache_hit_tokens: 50, prompt_cache_miss_tokens: 50, completion_tokens: 10, reasoning_tokens: 0 }, "stop"),
    userMsg("输入占位一"),
    aiMsg("正文占位无用量", v7Data("正文占位无用量", biz("N"))),
    userMsg("输入占位二"),
    mk("B", { prompt_tokens: 200, prompt_cache_hit_tokens: 150, prompt_cache_miss_tokens: 50, completion_tokens: 20, reasoning_tokens: 5 }, "length"),
    userMsg("输入占位三"),
    mk("C", { prompt_tokens: 100, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 0, completion_tokens: 30, reasoning_tokens: 0 }, "stop"),
  ];
  const u = PD.usageTable(chat);
  assert.deepEqual(u.rows.map((r) => r.idx), [0, 4, 6], "按楼号升序,没有用量的楼不列");
  assert.equal(u.rows[1].cacheRate, 0.75);
  assert.equal(u.rows[1].finish_reason, "length");
  assert.deepEqual(u.sum, { prompt: 400, hit: 300, miss: 100, reasoning: 5, completion: 60 });
  assert.deepEqual(u.finishDist, { stop: 2, length: 1 });
  assert.equal(u.medianCacheRate, 0.75);
  assert.deepEqual(PD.usageTable(chat, { limit: 2 }).rows.map((r) => r.idx), [4, 6], "limit 取最近的楼");
});

// ---------------------------------------------------------------- 状态灯、失败、锁、头像色

test("computeLight:优先级;跳过本轮与已取消持续到下一次写入", () => {
  const now = 1_000_000;
  assert.equal(PD.computeLight({ generating: true, syncing: true }).state, "generating");
  assert.equal(PD.computeLight({ syncing: true, countdown: { active: true } }).state, "syncing");
  assert.equal(PD.computeLight({ countdown: { active: true, paused: true } }).detail, "已暂停");
  assert.equal(PD.computeLight({ own: true, failure: { ts: now, reason: "占位原因" }, lastWriteAt: now - 10 }).state, "failed");
  assert.equal(PD.computeLight({ own: true, failure: { ts: now - 10 }, lastWriteAt: now, now }).state, "ok", "失败之后又写入过");
  assert.equal(PD.computeLight({ own: true, role: "latest_status", unsaved: true, now }).state, "unsaved");
  assert.equal(PD.computeLight({ own: true, role: "own", unsaved: true, now }).state, "ok");
  assert.equal(PD.computeLight({ own: true, check: { state: "misaligned", ambiguous: true }, now }).state, "misaligned");
  assert.equal(PD.computeLight({ own: true, check: { state: "stale_body", note: "占位" }, now }).detail, "占位");
  assert.equal(PD.computeLight({ own: true, updatedAt: now - 100, now }).state, "updated");
  assert.equal(PD.computeLight({ own: true, updatedAt: now - PD.UPDATED_GLOW_MS - 1, now }).state, "ok");
  assert.equal(PD.computeLight({ own: false, skippedAt: now - 5, now }).state, "skipped");
  assert.equal(PD.computeLight({ own: true, skippedAt: now - 5, lastWriteAt: now - 50, now }).state, "skipped", "续写后被跳过的有快照楼");
  assert.equal(PD.computeLight({ own: true, skippedAt: now - 50, lastWriteAt: now - 5, now }).state, "ok");
  assert.equal(PD.computeLight({ own: false, cancelled: { at: now - 5, reason: "floor_missing" }, now }).state, "cancelled");
  assert.equal(PD.computeLight({ own: false, now }).state, "none");
  const tags = PD.computeLight({ own: true, legacy: true, v6Written: true, now }).tags;
  assert.deepEqual(tags, ["旧快照", "v6 写入"]);
});

test("failureForFloor:按楼指纹(floor_uid 或 sd:send_date)挂到失败的那一楼,取最新一条", () => {
  const b = "正文占位一";
  const d = v7Data(b, biz("A"));
  const chat = [aiMsg(b, d), userMsg("输入"), aiMsg("正文占位二")];
  const fails = [
    { floorFp: d.$meta.floor_uid, ts: 1, code: "no_block" },
    { floorFp: `sd:${chat[2].send_date}`, ts: 2, code: "truncated" },
    { floorFp: `sd:${chat[2].send_date}`, ts: 3, code: "all_invalid" },
    { floorFp: "sd:不存在", ts: 9, code: "empty" },
  ];
  assert.equal(PD.failureForFloor(chat, 0, fails).code, "no_block");
  assert.equal(PD.failureForFloor(chat, 2, fails).code, "all_invalid");
  assert.equal(PD.failureForFloor(chat, 2, []), null);
  assert.equal(PD.floorFingerprint(chat, 0, 0), d.$meta.floor_uid);
  assert.equal(PD.floorFingerprint(chat, 2, 0), `sd:${chat[2].send_date}`);
});

test("locksOf 与 avatarColor", () => {
  const meta = {
    round: 5,
    locks: {
      "世界.天气": { scope: "field", until_round: 8, at_round: 4 },
      "女性角色.角色甲": { scope: "row", until_round: null },
    },
  };
  const ls = PD.locksOf(meta);
  assert.deepEqual(ls.map((l) => l.k), ["女性角色.角色甲", "世界.天气"].sort(), "按键排序");
  assert.equal(ls.find((l) => l.k === "世界.天气").remaining, 3);
  assert.equal(ls.find((l) => l.k === "女性角色.角色甲").remaining, null);
  assert.deepEqual(PD.locksOf({}), []);

  const c1 = PD.avatarColor("角色甲", "女性角色");
  assert.equal(c1, PD.avatarColor("角色甲", "女性角色"), "同名同色");
  assert.ok(AVATAR_PALETTE.女.includes(c1));
  assert.ok(AVATAR_PALETTE.男.includes(PD.avatarColor("角色丙", "男性角色")));
});

test("presentChars / retiredChars 只认封闭取值;isMountable 排除用户楼、小型系统消息与工具调用楼", () => {
  const view = {
    女性角色: {
      角色甲: { 在场追踪: { 状态: "在场" } },
      角色乙: { 在场追踪: { 状态: "永久退场" } },
      角色丁: { 在场追踪: { 状态: "取值不明" } },
      _占位: { 在场追踪: { 状态: "在场" } },
    },
    男性角色: { 角色丙: { 在场追踪: { 状态: "已死亡" } } },
  };
  assert.deepEqual(PD.presentChars(view).map((c) => c.name), ["角色甲"]);
  assert.deepEqual(PD.retiredChars(view).map((c) => [c.name, c.group]), [["角色乙", "女性角色"], ["角色丙", "男性角色"]]);
  assert.equal(PD.isMountable(aiMsg("正文")), true);
  assert.equal(PD.isMountable(aiMsg("正文", undefined, { is_system: true })), true, "被总结隐藏的 AI 楼照样挂");
  assert.equal(PD.isMountable(userMsg("输入")), false);
  assert.equal(PD.isMountable(aiMsg("正文", undefined, { extra: { isSmallSys: true } })), false);
  assert.equal(PD.isMountable(aiMsg("正文", undefined, { extra: { tool_invocations: [] } })), false);
});

test("slotDataFp:写入者换新对象时指纹变化,原样时不变", () => {
  const b = "正文占位一";
  const m = aiMsg(b, v7Data(b, biz("A")));
  const fp1 = PD.slotDataFp(m);
  assert.equal(PD.slotDataFp(m), fp1);
  m.variables[0] = { ...m.variables[0], grudge_data: { ...m.variables[0].grudge_data } };
  assert.notEqual(PD.slotDataFp(m), fp1);
  const fp2 = PD.slotDataFp(m);
  m.variables[0].grudge_brief = { v: 1, text: "概览" };
  assert.notEqual(PD.slotDataFp(m), fp2);
});

test("configurePanelData:注入的替身替换缺省的真实现,缺的函数保持真实现,传空对象恢复", () => {
  const calls = [];
  const fakeLineage = {
    classifySlot(chat, idx, swipeId, opts) {
      calls.push([idx, swipeId, typeof opts?.bodyOf]);
      return { kind: "own", uid: null, legacy: true, trustedV7: false, v6Written: false };
    },
  };
  try {
    const names = PD.configurePanelData({ lineage: fakeLineage });
    assert.deepEqual(names, ["classifySlot"]);
    const m = aiMsg("正文占位", { ...biz("A") });
    const s = PD.readSlot([m], 0, { bodyOf });
    assert.equal(s.own, true);
    assert.deepEqual(calls[0], [0, 0, "function"]);
    assert.ok(PD.panelDataLibInfo().injected.includes("classifySlot"));
  } finally {
    PD.configurePanelData({});
  }
  assert.deepEqual(PD.panelDataLibInfo().injected, []);
});

test("stampedView / classicView:不改快照本体;经典页口径删 近期目标", () => {
  const d = { ...biz("A"), 近期目标: { 行甲: { 目标: "占位" } }, $meta: { v: 2, ts: {}, round: 1 } };
  const v = PD.classicView(d);
  assert.equal(v.近期目标, undefined);
  assert.equal(v.$meta, undefined);
  assert.ok(d.近期目标, "原对象不动");
  assert.equal(PD.stampedView(null) && Object.keys(PD.stampedView(null)).length, 0);
});

// ---------------------------------------------------------------- 核验第 1 轮的回归用例

test("classifySlot(lineage 真实现):规则(4)迭代判定,3000 个连续旧快照楼不爆栈,结果与逐楼回看口径一致", () => {
  // 没有 floor_uid、没有 body_hash 的旧快照楼全靠规则(4);原先每往前一楼递归一层
  const chat = [];
  for (let i = 0; i < 3000; i++) {
    chat.push(userMsg(`输入占位${i}`));
    chat.push(aiMsg(`正文占位${i}`, biz(`T${i}`)));
  }
  assert.equal(PD.latestStatusFloor(chat), chat.length - 1);
  const s = PD.readSlot(chat, chat.length - 1);
  assert.equal(s.own, true);
  assert.equal(s.legacy, true);
  PD.invalidatePanelDataCache();
  // 从头往后问也一样
  assert.equal(PD.classifySlot(chat, 1, 0).kind, "own");
  assert.equal(PD.classifySlot(chat, chat.length - 1, 0).kind, "own");

  // 口径:与前一个自有楼业务相同 → 克隆;与其后某用户楼某格相同 → 克隆;克隆楼不当底座
  const u3 = userMsg("输入占位三");
  u3.variables = [{ grudge_data: biz("C") }];
  const small = [
    aiMsg("正文占位零", biz("A")), // 0 own
    userMsg("输入占位一"),
    aiMsg("正文占位二", biz("A")), // 2 clone(同 #0)
    u3, // 3 用户楼带 C
    aiMsg("正文占位四", biz("C")), // 4 clone(同 #3 用户楼)
    userMsg("输入占位五"),
    aiMsg("正文占位六", biz("D")), // 6 own
    userMsg("输入占位七"),
    aiMsg("正文占位八", biz("A")), // 8 own(前一个自有楼是 #6,#3 在 #6 之前不算)
    userMsg("输入占位九"),
    aiMsg("正文占位十", biz("A")), // 10 clone(同 #8)
  ];
  PD.invalidatePanelDataCache();
  const kinds = [0, 2, 4, 6, 8, 10].map((i) => PD.classifySlot(small, i, 0).kind);
  assert.deepEqual(kinds, ["own", "clone", "clone", "own", "own", "clone"]);
  PD.invalidatePanelDataCache();
  // 倒着问(先问最后一楼)得到同样结果
  const back = [10, 8, 6, 4, 2, 0].map((i) => PD.classifySlot(small, i, 0).kind);
  assert.deepEqual(back, ["clone", "own", "own", "clone", "clone", "own"]);
  assert.equal(PD.latestStatusFloor(small), 8);
  assert.equal(PD.readSlot(small, 10).inheritedFrom, 8);
});

test("selfCheck:对方格自己已对齐(两格正文相同)时不判 orphan,不自动交换,附说明", () => {
  const x = "正文占位同";
  const y = "正文占位已删";
  const m = aiMsg(x, undefined);
  m.swipes = [x, x];
  m.swipe_id = 1;
  m.variables = [{ grudge_data: v7Data(x, biz("X")) }, { grudge_data: v7Data(y, biz("Y")) }];
  const r = PD.selfCheck(m, PD.readSlot([m], 0));
  assert.equal(r.state, "misaligned");
  assert.equal(r.realignTo, 0);
  assert.equal(r.mutual, false);
  assert.equal(r.orphan, false, "对方格正文与其变量相符,换过去会搬走它正确的数据");
  assert.ok(r.note);
  const light = PD.computeLight({ own: true, check: r });
  assert.equal(light.state, "misaligned");
  assert.equal(light.detail, r.note);
});

test("stampedView:按 derive.renderStamps(与主模型宏同一实现)渲染时效戳", () => {
  const d = {
    世界: { 天气: "天气A", 社会事件: "事件A" },
    女性角色: { 角色甲: { 穿着: "衣着占位", 在场追踪: { 状态: "离场" } }, 角色乙: { 穿着: "衣着占位乙", 在场追踪: { 状态: "在场" } } },
    $meta: {
      v: 2,
      round: 9,
      ts: {
        "女性角色.角色甲.穿着": { t: "2000/01/02 03:04", r: 5 },
        "女性角色.角色乙.穿着": { t: "2000/01/02 03:05", r: 5 },
        "世界.天气": { t: "2000/01/01 00:00", r: 1 },
        "世界.社会事件": { t: "2000/01/01 00:01", r: 8 },
      },
    },
  };
  assert.deepEqual(PD.panelDataLibInfo().injected, []);
  const v = PD.stampedView(d);
  assert.equal(v.女性角色.角色甲.穿着, "衣着占位[2000/01/02 03:04]", "离场角色的时效字段带戳");
  assert.equal(v.女性角色.角色乙.穿着, "衣着占位乙", "在场角色不带戳");
  assert.equal(v.世界.天气, "天气A[2000/01/01 00:00]", "多轮未变的世界字段带戳");
  assert.equal(v.世界.社会事件, "事件A", "刚变过的世界字段不带戳");
  assert.equal(d.女性角色.角色甲.穿着, "衣着占位", "不改快照本体");
  assert.equal(PD.classicView(d).女性角色.角色甲.穿着, "衣着占位[2000/01/02 03:04]");
});

test("changesForFloor / fieldHistory / diffViews:v6 楼的值尾戳与 v7 楼 $meta.ts 口径统一,不误报修改", () => {
  const b0 = "正文占位零";
  const b2 = "正文占位二";
  // v6 楼:戳写在值里
  const v6 = {
    世界: { ...world("A"), 天气: "天气A[2000/01/01 00:00]" },
    女性角色: { 角色甲: { 穿着: "衣着占位[2000/01/02 03:04]", 在场追踪: { 状态: "离场" } } },
  };
  // v7 楼:同样的业务,戳迁进 $meta.ts
  const v7 = v7Data(
    b2,
    {
      世界: { ...world("A"), 天气: "天气A" },
      女性角色: { 角色甲: { 穿着: "衣着占位", 在场追踪: { 状态: "在场" } } },
    },
    { ts: { "世界.天气": { t: "2000/01/01 00:00", r: 1 }, "女性角色.角色甲.穿着": { t: "2000/01/02 03:04", r: 1 } } },
  );
  const chat = [aiMsg(b0, v6), userMsg("输入占位一"), aiMsg(b2, v7)];
  const r = PD.changesForFloor(chat, 2);
  assert.equal(r.baseIdx, 0);
  assert.deepEqual(
    r.changes.map((c) => c.k),
    ["女性角色.角色甲.在场追踪.状态"],
    "只有真正变了的字段,带戳字段不误报",
  );
  const hist = PD.fieldHistory(chat, encodePathKey(["女性角色", "角色甲", "穿着"]));
  assert.equal(hist.length, 1, "相邻同值(只差戳的写法)合并");
  assert.equal(hist[0].value, "衣着占位");
  assert.equal(hist[0].ts, "2000/01/02 03:04", "v6 楼的时效取自值尾戳");
  assert.equal(hist[0].untilIdx, 2);
  // 不在时效字段表里的字段不剥
  const other = { 世界: { 时间: "2000/01/01 00:00", 当前地点: "地点[2000/01/01 00:00]" } };
  assert.equal(PD.stripStampTails(toStatusView(other)).世界.当前地点, "地点[2000/01/01 00:00]");
  // 显式要求保留戳时照常报修改
  assert.ok(PD.diffViews(v6, v7, { ignoreStamps: false }).some((c) => c.k === "世界.天气"));
  assert.ok(!PD.diffViews(v6, v7).some((c) => c.k === "世界.天气"));
});

test("goalInjectionStatus:调用方不传管线与启用模块时按未启用处理;v6 卡标明", () => {
  const chat = goalChat("占位输入去甲乙丙那边走一趟");
  const none = PD.goalInjectionStatus(chat, 3);
  assert.equal(none.行甲.injected, false, "漏传参数不会标成已注入");
  assert.equal(none.行甲.reason, "模块未启用");
  const v6 = PD.goalInjectionStatus(chat, 3, { pipeline: "v6", activeModules: ["近期目标"] });
  assert.equal(v6.行甲.injected, false);
  assert.equal(v6.行甲.reason, "本卡为 v6");
  const offMod = PD.goalInjectionStatus(chat, 3, { pipeline: "v7", activeModules: ["地点簿"] });
  assert.equal(offMod.行甲.reason, "模块未启用");
  assert.equal(PD.goalInjectionStatus(chat, 3, { moduleActive: true }).行甲.injected, true);
});

test("失败记录的 ts:数字、纯数字串、ISO 串都认;ISO 串的失败新于最近写入时亮红灯,多条按时刻取最新", () => {
  const t0 = Date.parse("2026-01-01T00:00:00.000Z");
  assert.equal(PD.toMs(t0), t0);
  assert.equal(PD.toMs(String(t0)), t0);
  assert.equal(PD.toMs("2026-01-01T00:00:00.000Z"), t0);
  assert.equal(PD.toMs("不是时刻"), null);
  assert.equal(PD.toMs(""), null);
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(PD.computeLight({ own: true, failure: { ts: iso(t0 + 1000) }, lastWriteAt: iso(t0) }).state, "failed");
  assert.equal(PD.computeLight({ own: true, failure: { ts: iso(t0 - 1000) }, lastWriteAt: iso(t0), now: t0 }).state, "ok");
  const b = "正文占位一";
  const d = v7Data(b, biz("A"));
  const chat = [aiMsg(b, d)];
  const fp = d.$meta.floor_uid;
  const fails = [
    { floorFp: fp, ts: iso(t0 + 5000), code: "later" },
    { floorFp: fp, ts: t0 + 1000, code: "earlier" },
  ];
  assert.equal(PD.failureForFloor(chat, 0, fails).code, "later");
});

test("cancelledForFloor:按楼指纹认楼;floor_missing、静默、用户跳过不算;别的聊天不算", () => {
  const b = "正文占位一";
  const d = v7Data(b, biz("A"));
  const chat = [aiMsg(b, d), userMsg("输入"), aiMsg("正文占位二")];
  const sd2 = `sd:${chat[2].send_date}`;
  const lc = { msgId: 2, floorFp: sd2, reason: "swipe_gone", byUser: false, silent: false, at: 5 };
  assert.equal(PD.cancelledForFloor(lc, chat, 2), lc);
  assert.equal(PD.cancelledForFloor(lc, chat, 0), null, "楼号不同、指纹不同");
  // 同一楼号上换成了别的楼(另一个聊天,或后来占到这个号的楼):指纹对不上
  const other = [aiMsg("正文占位甲"), userMsg("输入"), aiMsg("正文占位乙")];
  assert.equal(PD.cancelledForFloor(lc, other, 2), null);
  assert.equal(PD.cancelledForFloor({ ...lc, reason: "floor_missing" }, chat, 2), null, "那一楼已经不在");
  assert.equal(PD.cancelledForFloor({ ...lc, silent: true }, chat, 2), null);
  assert.equal(PD.cancelledForFloor({ ...lc, byUser: true }, chat, 2), null);
  assert.equal(PD.cancelledForFloor({ ...lc, chatId: "聊天甲" }, chat, 2, "聊天乙"), null);
  assert.equal(PD.cancelledForFloor({ ...lc, chatId: "聊天甲" }, chat, 2, "聊天甲").reason, "swipe_gone");
  // floor_uid 指纹认到该楼
  assert.ok(PD.cancelledForFloor({ ...lc, msgId: 9, floorFp: d.$meta.floor_uid }, chat, 0));
  // 只有楼号弱指纹时退回按楼号
  assert.ok(PD.cancelledForFloor({ ...lc, floorFp: "msg:2" }, chat, 2));
  assert.equal(PD.cancelledForFloor(null, chat, 2), null);
});

test("busyFloorIndex:有 msgRef 时按消息对象重新定位(删中间楼后),找不到为 -1;没有时用 msgId", () => {
  const a = aiMsg("正文占位零");
  const u = userMsg("输入");
  const c = aiMsg("正文占位二");
  const chat = [a, u, c];
  assert.equal(PD.busyFloorIndex({ msgId: 2, msgRef: c }, chat), 2);
  chat.splice(1, 1);
  assert.equal(PD.busyFloorIndex({ msgId: 2, msgRef: c }, chat), 1, "删中间楼后跟着消息对象走");
  assert.equal(PD.busyFloorIndex({ msgId: 2, msgRef: new WeakRef(c) }, chat), 1, "WeakRef 也认");
  assert.equal(PD.busyFloorIndex({ msgId: 2, msgRef: aiMsg("不在聊天里") }, chat), -1);
  assert.equal(PD.busyFloorIndex({ msgId: 4 }, chat), 4);
  assert.equal(PD.busyFloorIndex(null, chat), -1);
});

test("清洗口径函数上挂的 bodyKey 随格归属判定与血统回溯传给 lineage(与抽取、提交同一缓存键)", () => {
  const seen = [];
  const fake = {
    classifySlot(_c, _i, _s, o) {
      seen.push(["cls", o?.bodyKey ?? null, typeof o?.bodyOf]);
      return { kind: "clone", uid: null, legacy: false, trustedV7: false, v6Written: false };
    },
    findLineageBase(_c, _t, o) {
      seen.push(["base", o?.bodyKey ?? null, typeof o?.bodyOf]);
      return { idx: -1, swipeId: null, data: {}, cls: null };
    },
  };
  try {
    PD.configurePanelData({ lineage: fake });
    const bodyOfKeyed = (t) => normalizeFloorBody(t);
    bodyOfKeyed.bodyKey = "cfg:KEY_A";
    PD.readSlot([aiMsg("正文占位", { ...biz("A") })], 0, { bodyOf: bodyOfKeyed });
    assert.deepEqual(seen, [
      ["cls", "cfg:KEY_A", "function"],
      ["base", "cfg:KEY_A", "function"],
    ]);
    seen.length = 0;
    PD.readSlot([aiMsg("正文占位", { ...biz("A") })], 0, { bodyOf });
    assert.deepEqual(seen.map((x) => x[1]), [null, null], "没挂 bodyKey 时不传");
  } finally {
    PD.configurePanelData({});
  }
});

test("cancelledForFloor:原格被删(swipe_gone)按取消记录里的消息对象认楼;别的聊天同楼号不算", async () => {
  const cd = await import("../scripts/status_countdown.js");
  const b = "正文占位一";
  const m = aiMsg("正文占位二A");
  m.swipes = ["正文占位二A", "正文占位二B"];
  m.swipe_info = [{ send_date: "SDA" }, { send_date: "SDB" }];
  m.send_date = "SDA";
  m.variables = [{}, {}];
  const chat = [aiMsg(b, v7Data(b, biz("A"))), userMsg("输入"), m];
  cd._resetCountdownForTests?.();
  cd.configureCountdown({ getChatInfo: () => ({ chatId: "聊天甲", chat }) });
  cd.startCountdown({ msgId: 2, msgRef: m, chatId: "聊天甲", swipeId: 0, sendDate: "SDA", seconds: 5, onFire: () => {} });
  // 删掉原格 0:当前格变成原来的格 1
  m.swipes.shift();
  m.swipe_info.shift();
  m.variables.shift();
  m.mes = "正文占位二B";
  m.send_date = "SDB";
  const r = cd.fireCountdown();
  assert.equal(r.fired, false);
  const lc = cd.getCountdownState().lastCancel;
  assert.equal(lc.reason, "swipe_gone");
  assert.equal(lc.chatId, "聊天甲");
  assert.equal(PD.cancelledForFloor(lc, chat, 2, "聊天甲"), lc, "该楼亮已取消");
  const other = [aiMsg("正文占位甲"), userMsg("输入"), aiMsg("正文占位乙")];
  assert.equal(PD.cancelledForFloor(lc, other, 2, "聊天乙"), null, "别的聊天同楼号不亮");
  assert.equal(PD.cancelledForFloor(lc, other, 2, "聊天甲"), null, "同聊天但不是那条消息");
  cd._resetCountdownForTests?.();
});

test("时效尾戳与引擎迁移同一写法:年份不是四位、月日时不补零的戳同样剥掉,v6 → v7 不误报修改,字段历史取到戳", async () => {
  const { migrateStamps } = await import("../scripts/v7/derive.js");
  const { DEFAULT_STAMP_REGISTRY } = await import("../scripts/v7/registry.js");
  for (const stamp of ["300/05/01 08:00", "2000/1/2 7:00", "12345/05/01 08:00"]) {
    const v6 = {
      世界: { ...world("A"), 天气: `天气A[${stamp}]` },
      女性角色: { 角色甲: { 穿着: `衣着占位 [${stamp}]`, 在场追踪: { 状态: "离场" } } },
    };
    const v7 = migrateStamps(structuredClone(v6), null, DEFAULT_STAMP_REGISTRY, 3).data;
    assert.equal(v7.女性角色.角色甲.穿着, "衣着占位", `引擎迁移后值里没有戳:${stamp}`);
    assert.deepEqual(PD.diffViews(v6, v7), [], `v6 → v7 不报修改:${stamp}`);
    const stripped = PD.stripStampTails(v6);
    assert.equal(stripped.世界.天气, "天气A");
    assert.equal(stripped.女性角色.角色甲.穿着, "衣着占位");
    const hist = PD.fieldHistory([aiMsg("正文占位零", v6)], encodePathKey(["女性角色", "角色甲", "穿着"]));
    assert.equal(hist[0].value, "衣着占位");
    assert.equal(hist[0].ts, stamp, "v6 楼的时效取自值尾戳");
  }
});

test("楼指纹、失败记录、取消记录按调用方的清洗口径判定格归属,与本楼读数共用缓存,对账时不来回重算", () => {
  let calls = 0;
  const clean = (t) => String(t).replace(/<占位标记>[\s\S]*?<\/占位标记>/g, "");
  const keyed = (t) => {
    calls++;
    return clean(normalizeFloorBody(t));
  };
  keyed.bodyKey = "cfg:占位指纹";
  // P1 旧楼:body_hash 只在清洗后的正文上相符,判定要走本楼的清洗口径
  const body = "<占位标记>略</占位标记>正文占位二";
  const p1 = { ...biz("B"), $meta: { v: 1, body_hash: hashText(clean(normalizeFloorBody(body))) } };
  const chat = [aiMsg("正文占位零", v7Data("正文占位零", biz("A"))), userMsg("输入"), aiMsg(body, p1)];
  const slot = PD.readSlot(chat, 2, { bodyOf: keyed });
  assert.equal(slot.own, true);
  assert.equal(slot.cls.via, "body_hash");
  const n = calls;
  const fp = PD.floorFingerprint(chat, 2, 0, { bodyOf: keyed });
  assert.equal(fp, `sd:${chat[2].send_date}`);
  assert.equal(PD.failureForFloor(chat, 2, [{ floorFp: fp, ts: 1, code: "占位失败" }], { bodyOf: keyed }).code, "占位失败");
  assert.equal(PD.cancelledForFloor({ msgId: 9, floorFp: fp, reason: "swipe_gone" }, chat, 2, null, { bodyOf: keyed })?.floorFp, fp);
  assert.equal(PD.readSlot(chat, 2, { bodyOf: keyed }).cls, slot.cls, "同一条缓存");
  assert.equal(calls, n, "楼指纹与失败、取消记录的认楼都没有重算清洗");
  const vm = PD.buildFloorVM(chat, 2, { slot, bodyOf: keyed });
  assert.equal(vm.floorFp, fp);
  assert.equal(calls, n);
});
