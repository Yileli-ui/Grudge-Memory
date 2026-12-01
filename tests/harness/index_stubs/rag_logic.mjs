// 检索逻辑的替身:只记 setSwipeState 的调用(旁路生成不能动主生成的重绘状态)
export const calls = [];
export function insertMemory() {}
export function queryDual() {}
export function setSwipeState(v) {
  calls.push(["setSwipeState", v]);
}
export function getLastRetrievalPayload() {
  return null;
}
