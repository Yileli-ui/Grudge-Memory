// 模块钩子汇总表(设计 D6 零)。registry 只存纯元数据,不持有钩子对象;引擎与 status_project
// 同时 import registry 与本文件,按模块名取钩子,避免 ESM 循环与 TDZ(评审 R3-F8)。
import { FACTION_HOOKS, buildHookCore, asCore, resolveLeader } from "./faction_book.js";
import { PLACE_HOOKS, matchCurrent, normalizePlace, charactersAt } from "./place_book.js";
import { GOAL_HOOKS } from "./goal_hooks.js";

export const MODULE_HOOKS = Object.freeze({
  势力簿: FACTION_HOOKS,
  地点簿: PLACE_HOOKS,
  近期目标: GOAL_HOOKS,
});

// 每个模块都必须实现的方法(不需要的返回空结果)
export const HOOK_METHODS = Object.freeze([
  "admitNew",
  "validateBatch",
  "derive",
  "prune",
  "selectForView",
  "selectForMain",
  "formatForMain",
  "calcLines",
  "rowSysDefault",
]);

// 主模型附属簿册的固定输出顺序(规格六7)
export const MODULE_MAIN_ORDER = Object.freeze(["地点簿", "势力簿", "近期目标"]);

export function getModuleHooks(name) {
  return Object.hasOwn(MODULE_HOOKS, name) ? MODULE_HOOKS[name] : null;
}

export { buildHookCore, asCore, resolveLeader, matchCurrent, normalizePlace, charactersAt };
