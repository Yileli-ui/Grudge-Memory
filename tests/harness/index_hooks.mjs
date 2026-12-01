// 在 Node 里加载真实 index.js 时用的解析钩子:只把 index.js 自己引用的重依赖(检索、总结、图谱、设置页等
// 与状态管线无关、又离不开浏览器的模块)换成 index_stubs/ 下的替身;status_logic、生命周期、倒计时、
// 血统等状态管线模块一律用真实文件,别的模块之间的引用也不动。
// 用法(测试文件里、import index.js 之前):register("./harness/index_hooks.mjs", import.meta.url)
const STUB = new URL("./index_stubs/", import.meta.url).href;
const MAP = {
  "./scripts/api.js": "api.mjs",
  "./scripts/status.js": "status.mjs",
  "./scripts/summary.js": "summary.mjs",
  "./scripts/summary_logic.js": "summary_logic.mjs",
  "./scripts/rag.js": "rag.mjs",
  "./scripts/recall.js": "recall.mjs",
  "./scripts/rag_logic.js": "rag_logic.mjs",
  "./scripts/knowledge.js": "knowledge.mjs",
  "./scripts/bm25.js": "bm25.mjs",
  "./scripts/interceptor.js": "interceptor.mjs",
  "./scripts/worldbook_api.js": "worldbook_api.mjs",
  "./scripts/tools.js": "tools.mjs",
  "./scripts/graph.js": "graph.mjs",
  "./scripts/branch_adopt.js": "branch_adopt.mjs",
  "./scripts/panel/panel_host.js": "dyn.mjs",
  "./scripts/panel/panel_edit.js": "dyn.mjs",
  "./scripts/status_upgrade.js": "dyn.mjs",
  "./scripts/goal_scan.js": "dyn.mjs",
  // 主控制面板(2026-11-28):总览与记忆检索附加块要读总结、图谱、检索等重模块,换成替身;外壳与组件是纯 DOM,用真实文件
  "./scripts/mainpanel/overview.js": "mainpanel.mjs",
  "./scripts/mainpanel/retrieval_extras.js": "mainpanel.mjs",
};

export async function resolve(specifier, context, next) {
  const parent = context.parentURL || "";
  if (/\/Grudge-Memory\/index\.js$/.test(parent) && Object.hasOwn(MAP, specifier)) {
    return { url: STUB + MAP[specifier], shortCircuit: true };
  }
  return next(specifier, context);
}
