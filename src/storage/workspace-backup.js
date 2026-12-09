import { exportStateAsJson, inspectBackupJson } from "./backup.js";
import { getWorkspaceState, mutateWorkspace } from "./indexed-db-storage.js";
import { inspectStateIntegrity, normalizeState } from "./storage.js";
import { COLLECTIONS } from "../data/schema.js";

export async function exportWorkspaceBackup(workspaceId) {
  const state = await getWorkspaceState(workspaceId);
  if (!state) throw new Error("Workspace IndexedDB tidak ditemukan.");
  return { state, json: exportStateAsJson(state) };
}

export async function restoreWorkspaceBackup(jsonText, { workspaceId, expectedRevision, assertActive, signal } = {}) {
  const backup = inspectBackupJson(jsonText);
  if (!backup.valid) throw new Error(backup.error);
  const inspection = inspectStateIntegrity(backup.data);
  if (!inspection.valid) throw inspection.error;
  if (inspection.invariantConflicts.length) throw new Error(inspection.invariantConflicts[0].message);
  if (!inspection.needsMigration &&
      Object.values(COLLECTIONS).some((collection) => !Array.isArray(backup.data[collection]))) {
    throw new Error("Semua koleksi cadangan V8 harus berupa array.");
  }
  const source = { ...backup.data };
  for (const [collection, singletonId] of [["schools", "school-singleton"], ["teachers", "teacher-singleton"]]) {
    const profile = source[collection];
    if (inspection.needsMigration && profile && !Array.isArray(profile)) {
      source[collection] = [{ ...profile, id: profile.id ?? singletonId }];
    }
  }
  const nextState = normalizeState(source);
  return mutateWorkspace((current) => {
    assertActive?.();
    if (expectedRevision !== undefined && current._storageRevision !== expectedRevision) {
      throw new Error("Data berubah selama konfirmasi. Buka kembali pemulihan cadangan.");
    }
    const resume = nextState.sessions.find((session) => session.status === "active") ??
      nextState.sessions.find((session) => session.status === "paused");
    return { nextState: { ...nextState, activeSessionId: resume?.id ?? null } };
  }, { workspaceId, recovery: true, signal });
}
