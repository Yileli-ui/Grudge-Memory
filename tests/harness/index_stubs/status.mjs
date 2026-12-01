// index.js 引用的设置页入口替身(设置页本身由测试直接加载真实 status.js)
export const calls = [];
export function initStatusSettings(...a) {
  calls.push(["initStatusSettings", a]);
}
export function refreshStatusPanel(...a) {
  calls.push(["refreshStatusPanel", a]);
}
