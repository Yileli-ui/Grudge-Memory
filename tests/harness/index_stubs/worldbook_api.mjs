// 世界书接口的替身:只记检索条目清理的调用(旁路生成在主生成进行时不能清)
export const calls = [];
export async function clearRagEntry() {
  calls.push(["clearRagEntry"]);
}
export async function clearKnowledgeEntry() {
  calls.push(["clearKnowledgeEntry"]);
}
export async function syncRagSettingsToWorldbook() {}
export async function remapSummariesByFingerprint() {
  return { remapped: 0, newMaxEnd: -1 };
}
export async function sweepGrudgeEntriesForMaster() {
  return 0;
}

export async function restoreMasterSnapshotIfAny() {
  return 0;
}
