// 根键全集 / 增量守门 / 输出视图 / $meta 写回收口 的纯函数单测。
// 运行:在扩展目录下 node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  CORE_ROOTS,
  META_ROOT,
  MODULE_ROOTS,
  ALL_ROOTS,
  ROOT_ALIASES,
  normalizeRootKeys,
  parseAndGuardStatusDelta,
  stripProtectedDeletions,
  withFloorMeta,
  sanitizeEnabledModules,
  resolveEnabledModules,
  DEFAULT_ENABLED_MODULES,
  isSameStatusView,
  sanitizeStatusTemplate,
  isPlainObject,
  stableJson,
} from "../scripts/status_roots.js";
import {
  deepMergeUpdates,
  isSystemRootKey,
  isSystemStatusPath,
  toStatusView,
} from "../scripts/utils.js";

// 守门会对剥掉的键打 console.warn,测试里静音,需要时再断言
function quiet(fn) {
  const { warn, log } = console;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try {
    return { result: fn(), lines };
  } finally {
    console.warn = warn;
    console.log = log;
  }
}

const core6 = () => ({
  世界: { 天气: "晴" },
  _user: { 信息: "u" },
  _char: {},
  女性角色: { 甲: { 基本设定: "设定甲" } },
  男性角色: {},
  角色档案: { 甲: { 基调: "冷" } },
});

test("根键全集:核心 6 根 + $meta + 预留模块根,名单互不重叠", () => {
  assert.deepEqual(CORE_ROOTS, ["世界", "_user", "_char", "女性角色", "男性角色", "角色档案"]);
  assert.equal(META_ROOT, "$meta");
  for (const m of ["势力簿", "地点簿", "近期目标"]) assert.ok(MODULE_ROOTS.includes(m), m);
  assert.equal(ALL_ROOTS.length, CORE_ROOTS.length + 1 + MODULE_ROOTS.length);
  assert.equal(new Set(ALL_ROOTS).size, ALL_ROOTS.length);
  assert.ok(Object.isFrozen(ALL_ROOTS) && Object.isFrozen(ROOT_ALIASES));
});

test("落地归一:$meta 与空模块根都保留,噪音与陌生键被删,world 并进 世界", () => {
  const input = {
    ...core6(),
    $meta: { v: 1 },
    势力簿: {},
    地点簿: { 甲地: {} },
    近期目标: "非字典也保留",
    时间: "旧",
    Thinking: "x",
    world: { 风: "大" },
  };
  const { result: out } = quiet(() => normalizeRootKeys(input, { mode: "landing" }));
  for (const k of CORE_ROOTS) assert.ok(Object.hasOwn(out, k), k);
  assert.deepEqual(out.$meta, { v: 1 });
  assert.deepEqual(out.势力簿, {});
  assert.deepEqual(out.地点簿, { 甲地: {} });
  assert.equal(out.近期目标, "非字典也保留");
  assert.equal(out.世界.天气, "晴");
  assert.equal(out.世界.风, "大");
  assert.ok(!("时间" in out));
  assert.ok(!("Thinking" in out));
  assert.ok(!("world" in out));
});

test("落地归一:默认就是 landing 模式;陌生键的 null 保留;不改动入参", () => {
  const input = { 世界: { a: 1 }, $meta: { v: 1 }, 势力簿: {}, 旧根: null };
  const snapshot = structuredClone(input);
  const { result: out } = quiet(() => normalizeRootKeys(input));
  assert.deepEqual(out, { 世界: { a: 1 }, $meta: { v: 1 }, 势力簿: {}, 旧根: null });
  assert.deepEqual(input, snapshot);
});

test("落地归一:旧数据里的 用户/主角/_用户 顶层并进 _user(以前会被丢弃)", () => {
  const { result: out } = quiet(() =>
    normalizeRootKeys({ _user: { 信息: "旧", 持有金钱: 5 }, 用户: { 信息: "新" }, 主角: { 持有物品: "剑" } }),
  );
  assert.deepEqual(out, { _user: { 信息: "新", 持有金钱: 5, 持有物品: "剑" } });
});

test("增量:$meta(对象或 null)与 _foo 一律剥掉,_user/_char 保留", () => {
  const { result: out, lines } = quiet(() =>
    normalizeRootKeys(
      { $meta: { a: 1 }, _foo: 1, _bar: null, _user: { 信息: "x" }, _char: { b: 1 }, 世界: { 天气: "雨" } },
      { mode: "delta" },
    ),
  );
  assert.deepEqual(out, { _user: { 信息: "x" }, _char: { b: 1 }, 世界: { 天气: "雨" } });
  assert.ok(lines.some((l) => l.includes("系统根")));
  const { result: out2 } = quiet(() => normalizeRootKeys({ $meta: null }, { mode: "delta" }));
  assert.deepEqual(out2, {});
});

test("增量:_用户/用户/主角/_User 先解析别名再判下划线,都并进 _user", () => {
  const { result: out } = quiet(() =>
    normalizeRootKeys(
      { _用户: { 信息: "a" }, 用户: { 持有物品: "b" }, 主角: { 持有金钱: 3 }, _User: { 状态: "c" } },
      { mode: "delta" },
    ),
  );
  assert.deepEqual(out, { _user: { 信息: "a", 持有物品: "b", 持有金钱: 3, 状态: "c" } });
});

test("增量:未启用模块根被剥,启用后接受;启用但值为 null/数组/字符串/空字典被剥", () => {
  const delta = { 势力簿: { 甲: { 规模: "小" } }, 世界: { 天气: "雨" } };
  const off = quiet(() => normalizeRootKeys(delta, { mode: "delta", enabledModules: [] })).result;
  assert.deepEqual(off, { 世界: { 天气: "雨" } });
  const on = quiet(() => normalizeRootKeys(delta, { mode: "delta", enabledModules: ["势力簿"] })).result;
  assert.deepEqual(on, delta);
  for (const bad of [null, [], "x", 3, {}]) {
    const r = quiet(() =>
      normalizeRootKeys({ 势力簿: bad, 世界: { a: 1 } }, { mode: "delta", enabledModules: ["势力簿"] }),
    ).result;
    assert.deepEqual(r, { 世界: { a: 1 } }, JSON.stringify(bad));
  }
});

test("增量:陌生键的 null 仍放行(GC 清旧 schema 残留),非 null 丢弃", () => {
  const r = quiet(() => normalizeRootKeys({ 时间: null, 待办列表: { a: 1 }, 世界: {} }, { mode: "delta" })).result;
  assert.deepEqual(r, { 时间: null, 世界: {} });
});

test("别名查找不会取到原型属性", () => {
  const r = quiet(() => normalizeRootKeys({ constructor: { a: 1 }, toString: "x", 世界: { a: 1 } })).result;
  assert.deepEqual(r, { 世界: { a: 1 } });
  const d = quiet(() => normalizeRootKeys({ constructor: { a: 1 }, 世界: { a: 1 } }, { mode: "delta" })).result;
  assert.deepEqual(d, { 世界: { a: 1 } });
});

test("sanitizeEnabledModules:只认模块根名单,去重,非数组为空", () => {
  assert.deepEqual(sanitizeEnabledModules(undefined), []);
  assert.deepEqual(sanitizeEnabledModules("势力簿"), []);
  assert.deepEqual(sanitizeEnabledModules(["势力簿", "世界", "$meta", "势力簿", "地点簿"]), ["势力簿", "地点簿"]);
});

test("resolveEnabledModules:键缺失取缺省清单(地点簿、势力簿),有键按设置归一;缺省清单是副本", () => {
  assert.deepEqual(resolveEnabledModules(undefined), ["势力簿", "地点簿"]);
  assert.deepEqual(resolveEnabledModules(null), ["势力簿", "地点簿"]);
  assert.deepEqual(resolveEnabledModules([]), []);
  assert.deepEqual(resolveEnabledModules(["近期目标", "占位"]), ["近期目标"]);
  assert.deepEqual(resolveEnabledModules("势力簿"), []);
  const a = resolveEnabledModules(undefined);
  a.push("近期目标");
  assert.deepEqual(DEFAULT_ENABLED_MODULES, ["势力簿", "地点簿"]);
});

test("守门:模型增量里的 $meta 被剥,其余照常通过", () => {
  const g = quiet(() => parseAndGuardStatusDelta('{"updates":{"$meta":{"a":1},"世界":{"天气":"晴"}}}')).result;
  assert.equal(g.ok, true);
  assert.equal(g.isEmpty, false);
  assert.deepEqual(g.updates, { 世界: { 天气: "晴" } });
});

test("守门:只写未启用模块根判失败,启用后通过", () => {
  const off = quiet(() => parseAndGuardStatusDelta('{"势力簿":{"甲":{}}}')).result;
  assert.equal(off.ok, false);
  assert.match(off.reason, /无法识别/);
  const on = quiet(() => parseAndGuardStatusDelta('{"势力簿":{"甲":{}}}', { enabledModules: ["势力簿"] })).result;
  assert.equal(on.ok, true);
  assert.deepEqual(on.updates, { 势力簿: { 甲: {} } });
});

test("守门:GC 式输入里模块根与 $meta 的 null 被剥,旧根 null 与核心根保留", () => {
  const raw = JSON.stringify({ updates: { 势力簿: null, $meta: null, 时间: null, 世界: { 天气: "阴" } } });
  const g = quiet(() => parseAndGuardStatusDelta(raw)).result;
  assert.equal(g.ok, true);
  assert.deepEqual(g.updates, { 世界: { 天气: "阴" }, 时间: null });
  // 启用了也不许整根删
  const g2 = quiet(() => parseAndGuardStatusDelta(raw, { enabledModules: ["势力簿"] })).result;
  assert.deepEqual(g2.updates, { 世界: { 天气: "阴" }, 时间: null });
});

test("守门:只有受保护根的 null / 空模块根时返回合法空更新,不判失败", () => {
  for (const raw of ['{"势力簿":null,"$meta":null}', '{"updates":{"地点簿":{}}}', '{"Thinking":"x","近期目标":null}']) {
    const g = quiet(() => parseAndGuardStatusDelta(raw)).result;
    assert.equal(g.ok, true, raw);
    assert.equal(g.isEmpty, true, raw);
  }
  // 只写 $meta 实际内容算跑题
  const bad = quiet(() => parseAndGuardStatusDelta('{"$meta":{"a":1}}')).result;
  assert.equal(bad.ok, false);
});

test("守门:_用户 增量归到 _user 并通过", () => {
  const g = quiet(() => parseAndGuardStatusDelta('{"updates":{"_用户":{"信息":"新"}}}')).result;
  assert.equal(g.ok, true);
  assert.deepEqual(g.updates, { _user: { 信息: "新" } });
});

test("守门:原有拦截不变(空、非对象、错误体、不含已知区)", () => {
  assert.equal(parseAndGuardStatusDelta("").ok, false);
  assert.equal(quiet(() => parseAndGuardStatusDelta('{"updates":"abc"}')).result.ok, false);
  assert.equal(quiet(() => parseAndGuardStatusDelta('{"error":"boom"}')).result.ok, false);
  const g = quiet(() => parseAndGuardStatusDelta('{"时间":"x","氛围标签":"y"}')).result;
  assert.equal(g.ok, false);
});

test("stripProtectedDeletions 行为保持", () => {
  const { result: u } = quiet(() =>
    stripProtectedDeletions({
      世界: { 环境设定: null, 天气: null },
      角色档案: { 甲: null },
      女性角色: { 甲: { 基本设定: null, 穿着: null }, 乙: null },
    }),
  );
  assert.deepEqual(u, { 世界: { 天气: null }, 女性角色: { 甲: { 穿着: null }, 乙: null } });
});

test("isSystemRootKey / toStatusView:去掉 $meta、_x,保留 _user/_char 与模块根,不改入参", () => {
  assert.equal(isSystemRootKey("$meta"), true);
  assert.equal(isSystemRootKey("$x"), true);
  // 下划线规则照旧:改名前的 _meta 这类键同样按系统根处理
  assert.equal(isSystemRootKey("_meta"), true);
  assert.equal(isSystemRootKey("_x"), true);
  assert.equal(isSystemRootKey("_user"), false);
  assert.equal(isSystemRootKey("_char"), false);
  assert.equal(isSystemRootKey("世界"), false);
  const data = { ...core6(), $meta: { v: 1 }, _x: 2, 势力簿: {}, 女性角色: { _嵌套: { a: 1 } } };
  const snapshot = structuredClone(data);
  const view = toStatusView(data);
  assert.ok(!("$meta" in view) && !("_x" in view));
  assert.ok("_user" in view && "_char" in view && "势力簿" in view);
  assert.deepEqual(view.女性角色, { _嵌套: { a: 1 } }); // 只管顶层
  assert.deepEqual(data, snapshot);
  assert.notEqual(view, data);
  for (const v of [null, undefined, "s", 3, [1, 2]]) assert.equal(toStatusView(v), v);
});

test("isSystemStatusPath:只拦 grudge_data 下的顶层系统根路径", () => {
  assert.equal(isSystemStatusPath("grudge_data.$meta"), true);
  assert.equal(isSystemStatusPath("grudge_data.$meta.锁"), true);
  assert.equal(isSystemStatusPath("grudge_data.$foo"), true);
  assert.equal(isSystemStatusPath("grudge_data._foo"), true);
  assert.equal(isSystemStatusPath("grudge_data._user.信息"), false);
  assert.equal(isSystemStatusPath("grudge_data"), false);
  assert.equal(isSystemStatusPath("grudge_data.世界._x"), false);
  assert.equal(isSystemStatusPath("stat_data.$meta"), false);
});

test("withFloorMeta:一律取本楼 $meta,不复制前一楼的", () => {
  const next = { 世界: { a: 1 }, $meta: { 写入楼: 1 } };
  // 本楼有 $meta → 取本楼
  assert.deepEqual(withFloorMeta(next, { 世界: {}, $meta: { 写入楼: 2 } }), { 世界: { a: 1 }, $meta: { 写入楼: 2 } });
  // 本楼没有 → 结果没有
  assert.deepEqual(withFloorMeta(next, { 世界: {} }), { 世界: { a: 1 } });
  assert.deepEqual(withFloorMeta(next, undefined), { 世界: { a: 1 } });
  assert.deepEqual(withFloorMeta(next, "坏数据"), { 世界: { a: 1 } });
  assert.deepEqual(withFloorMeta(next, [1]), { 世界: { a: 1 } });
  // next 没有、本楼有 → 挂回
  assert.deepEqual(withFloorMeta({ 世界: { a: 1 } }, { $meta: { 写入楼: 2 } }), { 世界: { a: 1 }, $meta: { 写入楼: 2 } });
  // 显式 meta 优先
  assert.deepEqual(withFloorMeta(next, { $meta: { 写入楼: 2 } }, { meta: { 写入楼: 9 } }), { 世界: { a: 1 }, $meta: { 写入楼: 9 } });
  // 不改入参;非对象原样返回
  assert.deepEqual(next, { 世界: { a: 1 }, $meta: { 写入楼: 1 } });
  assert.equal(withFloorMeta(null, {}), null);
});

test("isSameStatusView:与键序无关,忽略系统根,undefined 字段按 JSON 规则省略", () => {
  const a = { 世界: { 天气: "晴", 时间: "t" }, 势力簿: {}, $meta: { v: 1 } };
  const b = { 势力簿: {}, 世界: { 时间: "t", 天气: "晴", 空: undefined }, $meta: { v: 2 } };
  assert.equal(isSameStatusView(a, b), true);
  assert.equal(isSameStatusView(a, { ...b, 世界: { 天气: "雨", 时间: "t" } }), false);
  assert.equal(isSameStatusView(undefined, {}), true);
  assert.equal(isSameStatusView({ 女性角色: { 甲: { 债务: [1, 2] } } }, { 女性角色: { 甲: { 债务: [2, 1] } } }), false);
});

test("sanitizeStatusTemplate:整块取 grudge_data 的宏换成 GRUDGE_BASE_STATUS,直取系统根置空", () => {
  assert.equal(sanitizeStatusTemplate("{{format_message_variable::grudge_data}}"), "{{GRUDGE_BASE_STATUS}}");
  assert.equal(sanitizeStatusTemplate("A{{get_message_variable::grudge_data}}B"), "A{{GRUDGE_BASE_STATUS}}B");
  assert.equal(sanitizeStatusTemplate("{{get_message_variable::grudge_data.$meta.x}}"), "");
  assert.equal(
    sanitizeStatusTemplate("{{get_message_variable::grudge_data.世界.天气}}"),
    "{{get_message_variable::grudge_data.世界.天气}}",
  );
  assert.equal(sanitizeStatusTemplate("<s>\n{{GRUDGE_BASE_STATUS}}\n</s>"), "<s>\n{{GRUDGE_BASE_STATUS}}\n</s>");
  assert.equal(sanitizeStatusTemplate("{{get_message_variable::stat_data}}"), "{{get_message_variable::stat_data}}");
});

test("组合:前一楼底座(含 $meta 与空模块根)→ 增量 → 落地 → 写回收口", () => {
  const prevFloor = { ...core6(), $meta: { 写入楼: 1 }, 势力簿: {}, 地点簿: { 甲地: { 描述: "x" } } };
  const g = quiet(() =>
    parseAndGuardStatusDelta(
      JSON.stringify({ updates: { 世界: { 天气: "雨" }, $meta: { hack: 1 }, 势力簿: null, 地点簿: { 乙地: { 描述: "y" } } } }),
    ),
  ).result;
  assert.equal(g.ok, true);
  const merged = deepMergeUpdates(structuredClone(prevFloor), g.updates);
  const landed = quiet(() => normalizeRootKeys(merged, { mode: "landing" })).result;
  assert.deepEqual(landed.势力簿, {});
  assert.deepEqual(landed.地点簿, { 甲地: { 描述: "x" } });
  assert.deepEqual(landed.$meta, { 写入楼: 1 });
  assert.equal(landed.世界.天气, "雨");
  // 本楼原本没有数据:前一楼的 $meta 不复制过来
  const fresh = withFloorMeta(landed, undefined);
  assert.ok(!("$meta" in fresh));
  assert.deepEqual(fresh.势力簿, {});
  // 本楼已有自己的 $meta:保留本楼的
  const own = withFloorMeta(landed, { 世界: {}, $meta: { 写入楼: 2 } });
  assert.deepEqual(own.$meta, { 写入楼: 2 });
  // 对外视图不含 $meta
  assert.ok(!("$meta" in toStatusView(own)));
  assert.deepEqual(toStatusView(own).势力簿, {});
});

test("导出冒烟:isPlainObject 只认非数组对象", () => {
  assert.equal(typeof isPlainObject, "function");
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ 甲: 1 }), true);
  for (const v of [null, undefined, [], "s", 0, true]) assert.equal(isPlainObject(v), false);
});

test("导出冒烟:stableJson 与键序无关,嵌套对象同样排序,数组保持顺序", () => {
  assert.equal(typeof stableJson, "function");
  assert.equal(stableJson({ b: 1, a: { d: 2, c: 3 } }), stableJson({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(stableJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.notEqual(stableJson([1, 2]), stableJson([2, 1]));
  assert.equal(stableJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableJson("占位"), '"占位"');
});
