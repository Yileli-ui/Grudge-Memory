// 总结自动化替身:auto_run 关,index.js 的自动总结检查一律不触发
export function runSummarizationTask() {}
export function getIsSummarizing() {
  return false;
}
export function getSummarySettings() {
  return { auto_run: false };
}
export async function rollbackSummariesIfNeeded() {}
export async function saveSummaryProgress() {}
export async function alignHiddenToWatermark() {}
