// index.js 按需动态加载的面板、编辑、卡升级提示、启用扫描的替身:只记录调用;scan 由测试设定扫描结果
export const calls = [];
export const scan = { sources: [], rawReads: [] };

export function initPanelHost(deps) {
  calls.push(["initPanelHost", deps]);
  return {};
}
export function panelHostWiring() {
  return {};
}
export function configurePanelEdit(d) {
  calls.push(["configurePanelEdit", d]);
}
export function checkUpgradePrompt(deps) {
  calls.push(["checkUpgradePrompt", deps]);
  return false;
}
export async function collectScanSources() {
  calls.push(["collectScanSources"]);
  return scan.sources;
}
export function scanForGoalLeaks(sources) {
  calls.push(["scanForGoalLeaks", sources]);
  return { rawReads: scan.rawReads, fixedLabels: [], notes: [] };
}
