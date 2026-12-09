import { APP_SCHEMA_VERSION, COLLECTIONS, createInitialState } from "../data/schema.js";
import { createId } from "../data/models.js";
import { extractWorkspaceState } from "./backup.js";
import {
  areRecordsSubstantivelyEqual,
  detectSubstantialChanges,
  validateStateRecordIdentities
} from "./change-detection.js";
import { inspectStateIntegrity, normalizeState } from "./storage.js";

const DB_NAME = "pjok_teacher_assistant_db";
const DB_VERSION = 3;
export const LOCAL_WORKSPACE_ID = "default-workspace";
const STORAGE_KEY_LOCAL = "pjokTeacherAssistant.state";
const LEGACY_MIGRATION_KEY = "migratedToIndexedDB";

export function openPjokDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error("IndexedDB tidak tersedia pada perangkat ini."));
      return;
    }
    const request = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("IndexedDB diblokir oleh tab lain. Tutup tab aplikasi lain dan muat ulang."));
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (oldVersion === 0) {
        db.createObjectStore("workspaces", { keyPath: "id" });
        const outbox = db.createObjectStore("outbox", { keyPath: "operationId" });
        outbox.createIndex("status", "status");
        outbox.createIndex("workspaceId", "workspaceId");
        db.createObjectStore("metadata", { keyPath: "key" });
        db.createObjectStore("recovery", { keyPath: "key" });
      }
      const outbox = request.transaction.objectStore("outbox");
      if (!outbox.indexNames.contains("workspaceStatus")) {
        outbox.createIndex("workspaceStatus", ["workspaceId", "status"]);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

// Schedule dependent requests from request events to keep the transaction active in Safari.
async function transaction(stores, mode, run, signal, lease) {
  if (signal?.aborted) throw signal.reason ?? new Error("Sesi workspace telah berubah.");
  const db = await openPjokDatabase();
  try {
    if (signal?.aborted) throw signal.reason ?? new Error("Sesi workspace telah berubah.");
    return await new Promise((resolve, reject) => {
      const storeNames = lease ? [...new Set([...stores, "metadata"])] : stores;
      const tx = db.transaction(storeNames, mode);
      let result;
      let failure;
      const abort = () => {
        try { tx.abort(); } catch (error) {
          if (error.name !== "InvalidStateError") throw error;
        }
      };
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", abort);
        reject(failure || tx.error || new Error("Transaksi IndexedDB dibatalkan."));
      };
      signal?.addEventListener("abort", abort, { once: true });
      const guard = (callback) => {
        try {
          callback();
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      const read = (request, callback) => {
        request.onsuccess = () => guard(() => callback(request.result));
      };
      const start = () => guard(() => run(tx, read, (value) => { result = value; }));
      if (lease) {
        read(tx.objectStore("metadata").get(`${workspaceKey(lease.workspaceId)}:sync:lease`), (owner) => {
          if (!lease.token || owner?.token !== lease.token ||
              !Number.isSafeInteger(owner.expiresAt) || owner.expiresAt <= Date.now()) {
            throw new Error("Kunci sinkronisasi tidak lagi valid.");
          }
          start();
        });
      } else {
        start();
      }
    });
  } finally {
    db.close();
  }
}

function validateState(state, { complete = true } = {}) {
  const check = inspectStateIntegrity(state);
  if (!check.valid) throw check.error;
  if (check.invariantConflicts.length) throw new Error(check.invariantConflicts[0].message);
  if (complete && (state.schemaVersion !== APP_SCHEMA_VERSION ||
      Object.values(COLLECTIONS).some((name) => !Array.isArray(state[name])))) {
    throw new Error("State IndexedDB harus memuat seluruh koleksi V8.");
  }
  const identities = validateStateRecordIdentities(state);
  if (!identities.valid) throw new Error(identities.issues[0].message);
}

function verify(actual, expected, description) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Verifikasi ${description} gagal.`);
  }
}

function getRequiredState(record) {
  if (!record?.state || !Number.isSafeInteger(record.state._storageRevision) ||
      record.state._storageRevision < 0) {
    throw new Error("State atau revisi workspace IndexedDB tidak ditemukan.");
  }
  return record.state;
}

const workspaceKey = (workspaceId) => `workspace:${workspaceId}`;
const pendingOutbox = (tx) => tx.objectStore("outbox").index("workspaceStatus");

function verifyWorkspace(tx, read, record, done) {
  const store = tx.objectStore("workspaces");
  store.put(record);
  read(store.get(record.id), (saved) => {
    verify(saved, record, "workspace");
    done();
  });
}

function putSnapshot(tx, read, snapshot, done) {
  const store = tx.objectStore("recovery");
  store.put(snapshot);
  read(store.get(snapshot.key), (saved) => {
    verify(saved, snapshot, "snapshot pengaman");
    done();
  });
}

export function migrateLocalStorageToIndexedDB({ storageAdapter, onMigration } = {}) {
  const workspaceId = LOCAL_WORKSPACE_ID;
  return transaction(["workspaces", "metadata", "recovery"], "readwrite", (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const workspaces = tx.objectStore("workspaces");
    const key = workspaceKey(workspaceId);
    read(metadata.get(key), (marker) => {
      read(workspaces.get(workspaceId), (existing) => {
        if (marker?.completed) {
          const state = getRequiredState(existing);
          validateState(state);
          if (marker.revision !== state._storageRevision) throw new Error("Revisi workspace IndexedDB tidak cocok.");
          finish({ migrated: false, alreadyMigrated: true, success: true, state });
          return;
        }

        // Earlier S02 builds could write this marker before wiring IndexedDB into the app.
        read(metadata.get(LEGACY_MIGRATION_KEY), (legacyMarker) => {
          if (existing || legacyMarker?.completed) {
            throw new Error("Workspace dari migrasi IndexedDB yang belum terverifikasi ditemukan.");
          }

          const adapter = storageAdapter ?? globalThis.localStorage;
          if (!adapter) throw new Error("LocalStorage tidak dapat dibaca untuk migrasi.");
          const raw = adapter.getItem(STORAGE_KEY_LOCAL);
          onMigration?.(raw);
          const parsed = raw === null ? createInitialState() : JSON.parse(raw);
          const version = Number(parsed?.schemaVersion ?? 1);
          if (!Number.isInteger(version) || !parsed ||
              !Object.values(COLLECTIONS).some((collection) => Object.hasOwn(parsed, collection))) {
            throw new Error("Format data lokal tidak dikenali.");
          }
          validateState(parsed, { complete: version === APP_SCHEMA_VERSION });
          const state = extractWorkspaceState(version === APP_SCHEMA_VERSION ? parsed : normalizeState(parsed));
          const revision = Number(parsed._storageRevision ?? (raw === null ? 0 : 1));
          if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Revisi data lama tidak valid.");
          state._storageRevision = revision;
          validateState(state);
          const updatedAt = new Date().toISOString();
          const baseline = { key: `${key}:baseline`, raw, state, recordedAt: updatedAt };
          putSnapshot(tx, read, baseline, () => {
            verifyWorkspace(tx, read, { id: workspaceId, state, updatedAt }, () => {
              metadata.add({
                key, completed: true, revision: state._storageRevision,
                baselineRevision: state._storageRevision, baselineKey: baseline.key,
                initialUploadRequired: true
              });
              finish({ migrated: raw !== null, alreadyMigrated: false, success: true, state });
            });
          });
        });
      });
    });
  });
}

export function getWorkspaceState(workspaceId = LOCAL_WORKSPACE_ID) {
  return transaction(["workspaces"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("workspaces").get(workspaceId), (record) => {
      finish(record ? getRequiredState(record) : null);
    });
  });
}

export function getWorkspaceView(workspaceId = LOCAL_WORKSPACE_ID) {
  return transaction(["workspaces", "outbox"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("workspaces").get(workspaceId), (record) => {
      const state = getRequiredState(record);
      read(pendingOutbox(tx).count([workspaceId, "pending"]), (pendingCount) => {
        finish({ state, pendingCount });
      });
    });
  });
}

export function initializeWorkspace(workspaceId) {
  if (typeof workspaceId !== "string" || !workspaceId.trim() || workspaceId === LOCAL_WORKSPACE_ID) {
    throw new Error("Namespace workspace tidak valid.");
  }
  return transaction(["workspaces", "metadata", "recovery"], "readwrite", (tx, read, finish) => {
    read(tx.objectStore("workspaces").get(workspaceId), (existing) => {
      if (existing) {
        finish(getRequiredState(existing));
        return;
      }
      const key = workspaceKey(workspaceId);
      const state = { ...createInitialState(), _storageRevision: 0 };
      const updatedAt = new Date().toISOString();
      const baseline = { key: `${key}:baseline`, raw: null, state, recordedAt: updatedAt };
      putSnapshot(tx, read, baseline, () => {
        verifyWorkspace(tx, read, { id: workspaceId, state, updatedAt }, () => {
          tx.objectStore("metadata").add({
            key, completed: true, revision: 0, baselineRevision: 0, baselineKey: baseline.key,
            initialUploadRequired: true
          });
          finish(state);
        });
      });
    });
  });
}

const LEGACY_CLAIM_KEY = "legacy-workspace-owner";
const claimDecisionKey = (workspaceId) => `${workspaceKey(workspaceId)}:legacy-choice`;
const hasBusinessData = (state) => Boolean(state.activeAcademicYearId || state.activeSemesterId ||
  Object.values(COLLECTIONS).some((collection) => state[collection].length > 0));

export function getLegacyClaimOffer(workspaceId) {
  return transaction(["workspaces", "metadata", "outbox"], "readonly", (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const workspaces = tx.objectStore("workspaces");
    read(metadata.get(LEGACY_CLAIM_KEY), (owner) => {
      if (owner) return finish(null);
      read(metadata.get(claimDecisionKey(workspaceId)), (decision) => {
        if (decision) return finish(null);
        read(workspaces.get(workspaceId), (target) => {
          if (hasBusinessData(getRequiredState(target))) return finish(null);
          read(tx.objectStore("outbox").index("workspaceId").count(workspaceId), (count) => {
            if (count) return finish(null);
            read(workspaces.get(LOCAL_WORKSPACE_ID), (record) => {
              const source = getRequiredState(record);
              read(tx.objectStore("outbox").index("workspaceId").count(LOCAL_WORKSPACE_ID), (pendingHistory) => {
                if (!hasBusinessData(source) && !pendingHistory) return finish(null);
                finish({
                  revision: source._storageRevision,
                  counts: Object.fromEntries(Object.values(COLLECTIONS).map((name) => [name, source[name].length]))
                });
              });
            });
          });
        });
      });
    });
  });
}

export function isLegacyWorkspaceClaimed() {
  return transaction(["metadata"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("metadata").get(LEGACY_CLAIM_KEY), (owner) => finish(Boolean(owner)));
  });
}

export function recordWorkspaceExport(workspaceId, filename, assertActive) {
  return transaction(["metadata"], "readwrite", (tx, _read, finish) => {
    assertActive?.();
    tx.objectStore("metadata").put({
      key: `${workspaceKey(workspaceId)}:last-manual-export`,
      filename,
      recordedAt: new Date().toISOString()
    });
    finish();
  });
}

export function decideLegacyClaim(workspaceId, { claim, expectedRevision, assertActive = () => {}, signal }) {
  if (!/^supabase:[0-9a-f-]{36}$/.test(workspaceId)) throw new Error("Workspace akun tidak valid.");
  return transaction(["workspaces", "metadata", "outbox", "recovery"], "readwrite", (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const workspaces = tx.objectStore("workspaces");
    const outbox = tx.objectStore("outbox");
    const key = workspaceKey(workspaceId);
    const decisionKey = claimDecisionKey(workspaceId);
    const sourceKey = workspaceKey(LOCAL_WORKSPACE_ID);
    assertActive();
    read(metadata.get(LEGACY_CLAIM_KEY), (owner) => {
      assertActive();
      if (owner) {
        if (claim && owner.workspaceId !== workspaceId) throw new Error("Data lokal sudah dihubungkan ke akun lain.");
        finish({ claimed: claim && owner.workspaceId === workspaceId });
        return;
      }
      if (!claim) {
        metadata.put({ key: decisionKey, choice: "skip" });
        finish({ claimed: false });
        return;
      }
      read(workspaces.get(LOCAL_WORKSPACE_ID), (sourceRecord) => {
        const state = getRequiredState(sourceRecord);
        if (state._storageRevision !== expectedRevision) throw new Error("Data lokal berubah. Periksa ringkasan terbaru.");
        read(workspaces.get(workspaceId), (target) => {
          const targetState = getRequiredState(target);
          read(outbox.index("workspaceId").count(workspaceId), (count) => {
            if (hasBusinessData(targetState) || count) throw new Error("Workspace akun sudah memiliki data.");
            read(metadata.get(sourceKey), (sourceMeta) => {
              if (!sourceMeta?.completed || sourceMeta.revision !== state._storageRevision) {
                throw new Error("Baseline workspace sumber tidak dapat diverifikasi.");
              }
              validateState(state);
              const recordedAt = new Date().toISOString();
              const baselineKey = `${key}:baseline`;
              assertActive();
              const recovery = tx.objectStore("recovery");
              const transfer = () => verifyWorkspace(tx, read, { id: workspaceId, state, updatedAt: recordedAt }, () => {
                read(outbox.index("workspaceId").getAll(LOCAL_WORKSPACE_ID), (entries) => {
                  assertActive();
                  for (const entry of entries) outbox.put({ ...entry, workspaceId });
                  metadata.put({
                    key, completed: true, revision: state._storageRevision,
                    baselineRevision: sourceMeta.baselineRevision, baselineKey, initialUploadRequired: true
                  });
                  metadata.add({ key: LEGACY_CLAIM_KEY, workspaceId, recordedAt });
                  metadata.put({ key: decisionKey, choice: "claim" });
                  finish({ claimed: true });
                });
              });
              read(recovery.get(sourceMeta.baselineKey), (baseline) => {
                if (!baseline?.state) throw new Error("Snapshot baseline sumber tidak ditemukan.");
                putSnapshot(tx, read, { ...baseline, key: baselineKey }, () => {
                  read(recovery.get(`${sourceKey}:before-restore`), (previousRestore) => {
                    const saveClaimSnapshot = () => putSnapshot(tx, read, {
                      key: `${key}:legacy-claim`, state, recordedAt
                    }, transfer);
                    if (previousRestore) {
                      putSnapshot(tx, read, { ...previousRestore, key: `${key}:before-restore` }, saveClaimSnapshot);
                    } else saveClaimSnapshot();
                  });
                });
              });
            });
          });
        });
      });
    });
  }, signal);
}

function buildOutbox(previous, state, workspaceId, recordedAt, serverRevisions = {}) {
  const diff = detectSubstantialChanges(previous, state);
  const mutationGroupId = diff.hasChanges ? createId("mutation") : null;
  const entries = [];
  const add = (collectionName, recordId, operation, payload) => entries.push({
    operationId: `${mutationGroupId}:${entries.length}`,
    mutationGroupId,
    workspaceId,
    collectionName,
    recordId,
    operation,
    payload,
    baseRevision: previous._storageRevision,
    localRevision: state._storageRevision,
    status: "pending",
    recordedAt
  });
  for (const collection of diff.changedCollections) {
    const { created, updated, deleted } = diff.collections[collection];
    for (const { id, record } of created) {
      const deletedOnServer = serverRevisions[`${collection}\u0000${id}`]?.deleted === true;
      add(collection, id, deletedOnServer ? "restore" : "create", record);
    }
    for (const { id, after } of updated) add(collection, id, "update", after);
    for (const { id } of deleted) add(collection, id, "delete", { id, _tombstone: true, deletedAt: recordedAt });
  }
  for (const [field, change] of Object.entries(diff.contextChanges)) {
    if (change.changed) add("academicContext", field, "update", { [field]: change.after });
  }
  return entries;
}

export function mutateWorkspace(mutator, { workspaceId = LOCAL_WORKSPACE_ID, recovery = false, signal } = {}) {
  return transaction(["workspaces", "outbox", "metadata", "recovery"], "readwrite", (tx, read, finish) => {
    const key = workspaceKey(workspaceId);
    const metadata = tx.objectStore("metadata");
    read(metadata.get(key), (marker) => {
      read(tx.objectStore("workspaces").get(workspaceId), (record) => {
        const current = getRequiredState(record);
        if (!marker?.completed || marker.revision !== current._storageRevision) {
          throw new Error("Metadata atau revisi workspace IndexedDB tidak cocok.");
        }
        const stage = () => mutator(JSON.parse(JSON.stringify(current)));
        const apply = (staged) => {
          if (!staged || staged.then) throw new Error("Perubahan workspace harus selesai dalam callback transaksi.");
          const { nextState, value } = staged;
          const outbox = tx.objectStore("outbox");
          const resolveWithCount = (state, outboxCount, committed) => {
            read(pendingOutbox(tx).count([workspaceId, "pending"]), (pendingCount) => {
              finish({ state, value, outboxCount, committed, pendingCount });
            });
          };
          if (!nextState) {
            resolveWithCount(current, 0, false);
            return;
          }
          const revision = current._storageRevision + 1;
          if (!Number.isSafeInteger(revision)) throw new Error("Revisi workspace melampaui batas.");
          const updatedAt = new Date().toISOString();
          const state = { ...extractWorkspaceState(nextState), _storageRevision: revision, updatedAt };
          validateState(state);
          const applyWithServerRevisions = (serverRevisions) => {
            const entries = buildOutbox(current, state, workspaceId, updatedAt, serverRevisions);
            const save = () => verifyWorkspace(tx, read, { id: workspaceId, state, updatedAt }, () => {
              for (const entry of entries) outbox.add(entry);
              metadata.put({ ...marker, revision });
              resolveWithCount(state, entries.length, true);
            });
            if (recovery) {
              putSnapshot(tx, read, { key: `${key}:before-restore`, state: current, recordedAt: updatedAt }, save);
            } else {
              save();
            }
          };
          read(metadata.get(syncKey(workspaceId)), (sync) => applyWithServerRevisions(sync?.serverRevisions));
        };
        if (workspaceId === LOCAL_WORKSPACE_ID) {
          read(metadata.get(LEGACY_CLAIM_KEY), (owner) => {
            if (owner) throw new Error("Workspace pra-login sudah dihubungkan.");
            apply(stage());
          });
        } else {
          apply(stage());
        }
      });
    });
  }, signal);
}

export async function saveWorkspaceStateAtomic({ workspaceId = LOCAL_WORKSPACE_ID, prevState, nextState }) {
  const result = await mutateWorkspace((current) => {
    if (!prevState || prevState._storageRevision !== current._storageRevision) {
      throw new Error("Konflik revisi workspace. Muat ulang data dan coba lagi.");
    }
    return { nextState };
  }, { workspaceId });
  return { ...result, success: true };
}

export function getOutboxEntries(workspaceId = LOCAL_WORKSPACE_ID) {
  return transaction(["outbox"], "readonly", (tx, read, finish) => {
    read(pendingOutbox(tx).getAll([workspaceId, "pending"]), finish);
  });
}

const syncKey = (workspaceId) => `${workspaceKey(workspaceId)}:sync`;
const revisionKey = (collectionName, recordId) => `${collectionName}\u0000${recordId}`;
const syncTransaction = (stores, workspaceId, lease, run) => {
  const token = typeof lease === "string" ? lease : lease?.token;
  const signal = typeof lease === "object" ? lease.signal : undefined;
  return transaction(stores, "readwrite", run, signal, { workspaceId, token });
};

export function getWorkspaceSyncMetadata(workspaceId) {
  return transaction(["metadata"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("metadata").get(syncKey(workspaceId)), (record) => finish(record ?? null));
  });
}

export function getSyncConflictRecovery(workspaceId, conflictId) {
  const key = `${syncKey(workspaceId)}:conflict:${conflictId}`;
  return transaction(["recovery"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("recovery").get(key), (record) => finish(record ?? null));
  });
}

export function recordSyncWorkspaceId(workspaceId, remoteWorkspaceId, leaseToken) {
  if (typeof remoteWorkspaceId !== "string" || !remoteWorkspaceId) {
    throw new Error("ID workspace cloud tidak valid.");
  }
  return syncTransaction(["metadata"], workspaceId, leaseToken, (tx, read, finish) => {
    const store = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(store.get(key), (sync) => {
      if (sync?.baselineReady && sync.remoteWorkspaceId && sync.remoteWorkspaceId !== remoteWorkspaceId) {
        throw new Error("ID workspace cloud berbeda dari baseline tersimpan.");
      }
      const next = {
        ...(sync ?? { key, workspaceId, serverCursor: null, serverRevisions: {} }),
        remoteWorkspaceId
      };
      store.put(next);
      read(store.get(key), (saved) => {
        verify(saved, next, "ID workspace cloud");
        finish(saved);
      });
    });
  });
}

export function prepareInitialSync(
  workspaceId,
  operationId,
  remoteWorkspaceId,
  leaseToken,
  { requireEmpty = false } = {}
) {
  return syncTransaction(["workspaces", "metadata", "recovery", "outbox"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      read(tx.objectStore("workspaces").get(workspaceId), (record) => {
        const state = getRequiredState(record);
        if (sync?.initialUpload?.operationId) {
          read(tx.objectStore("recovery").get(sync.initialUpload.snapshotKey), (snapshot) => {
            if (!snapshot?.state || snapshot.state._storageRevision !== sync.initialUpload.localRevision) {
              throw new Error("Snapshot unggah awal tidak dapat diverifikasi.");
            }
            finish({ sync, snapshot });
          });
          return;
        }
        const prepare = () => {
          const snapshotKey = `${workspaceKey(workspaceId)}:before-cloud-upload`;
          const snapshot = {
            key: snapshotKey,
            state,
            recordedAt: new Date().toISOString(),
            purpose: "before-cloud-upload"
          };
          putSnapshot(tx, read, snapshot, () => {
            const next = {
              ...(sync ?? { key, workspaceId, serverCursor: null, serverRevisions: {} }),
              remoteWorkspaceId,
              initialUpload: {
                operationId,
                localRevision: state._storageRevision,
                snapshotKey,
                startedAt: snapshot.recordedAt
              }
            };
            metadata.put(next);
            read(metadata.get(key), (saved) => {
              verify(saved, next, "metadata unggah awal");
              finish({ sync: saved, snapshot });
            });
          });
        };
        if (requireEmpty) {
          read(tx.objectStore("outbox").index("workspaceStatus").count([workspaceId, "pending"]), (pendingCount) => {
            if (hasBusinessData(state) || pendingCount > 0) {
              const error = new Error("Data lokal muncul setelah pemeriksaan kosong; persetujuan unggah diperlukan.");
              error.code = "INITIAL_UPLOAD_CONSENT_REQUIRED";
              throw error;
            }
            prepare();
          });
        } else {
          prepare();
        }
      });
    });
  });
}

export function completeInitialSyncUpload(workspaceId, operationId, response, leaseToken) {
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      const upload = sync?.initialUpload;
      if (!upload || upload.operationId !== operationId) throw new Error("Unggah awal tidak cocok dengan operasi tersimpan.");
      read(tx.objectStore("recovery").get(upload.snapshotKey), (snapshot) => {
        if (!snapshot?.state || snapshot.state._storageRevision !== upload.localRevision) {
          throw new Error("Snapshot unggah awal tidak dapat diverifikasi.");
        }
        const expectedCount = 2 + Object.values(COLLECTIONS).reduce((count, name) => count + snapshot.state[name].length, 0);
        if (response?.status !== "applied" || response.workspaceId !== sync.remoteWorkspaceId ||
            !Number.isSafeInteger(response.serverCursor) || response.serverCursor < 0 ||
            response.serverCursor !== expectedCount || response.recordCount !== expectedCount) {
          throw new Error("Respons unggah awal tidak sesuai kontrak S04.");
        }
        const serverRevisions = { ...(sync.serverRevisions ?? {}) };
        for (const name of Object.values(COLLECTIONS)) {
          for (const record of snapshot.state[name]) {
            serverRevisions[revisionKey(name, record.id)] = { revision: 1, deleted: false };
          }
        }
        for (const field of ["activeAcademicYearId", "activeSemesterId"]) {
          serverRevisions[revisionKey("academicContext", field)] = { revision: 1, deleted: false };
        }
        const next = {
          ...sync,
          serverCursor: response.serverCursor,
          baselineReady: true,
          serverRevisions,
          initialUpload: { ...upload, completed: true, completedAt: new Date().toISOString() },
          status: "syncing",
          lastErrorCode: null
        };
        metadata.put(next);
        read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (entries) => {
          for (const entry of entries) {
            if (entry.localRevision <= upload.localRevision) tx.objectStore("outbox").delete(entry.operationId);
          }
          read(metadata.get(workspaceKey(workspaceId)), (marker) => {
            if (!marker?.completed) throw new Error("Metadata workspace tidak ditemukan setelah unggah awal.");
            const nextMarker = { ...marker, initialUploadRequired: false };
            metadata.put(nextMarker);
            read(metadata.get(key), (saved) => {
              verify(saved, next, "metadata unggah awal");
              finish({ sync: saved, acknowledgedRevision: upload.localRevision });
            });
          });
        });
      });
    });
  });
}

export function getPendingSyncMutationRequest(workspaceId, mutationGroupId) {
  return transaction(["metadata"], "readonly", (tx, read, finish) => {
    read(tx.objectStore("metadata").get(syncKey(workspaceId)), (sync) => {
      finish(sync?.pendingRequests?.[mutationGroupId] ?? null);
    });
  });
}

export function persistSyncMutationRequest(workspaceId, mutationGroupId, request, leaseToken) {
  return syncTransaction(["metadata", "outbox"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      if (!sync?.baselineReady || request?.p_mutation_group_id !== mutationGroupId ||
          !Array.isArray(request.p_mutations)) {
        throw new Error("Request grup mutasi belum memiliki baseline atau bentuk valid.");
      }
      read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
        const entries = pending.filter((entry) => entry.mutationGroupId === mutationGroupId)
          .sort((left, right) =>
            Number(left.operationId.slice(mutationGroupId.length + 1)) -
            Number(right.operationId.slice(mutationGroupId.length + 1)));
        const stored = sync.pendingRequests?.[mutationGroupId];
        const result = stored ?? request;
        if (!entries.length || result.p_mutation_group_id !== mutationGroupId ||
            !Array.isArray(result.p_mutations) || result.p_mutations.length !== entries.length) {
          throw new Error("Request tersimpan tidak cocok dengan grup outbox.");
        }
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index];
          const mutation = result.p_mutations[index];
          if (mutation?.operationId !== entry.operationId ||
              mutation.collectionName !== entry.collectionName ||
              mutation.recordId !== entry.recordId || mutation.operation !== entry.operation) {
            throw new Error("Request tersimpan tidak cocok dengan operasi outbox.");
          }
        }
        if (stored) {
          finish(stored);
          return;
        }
        const immutableRequest = JSON.parse(JSON.stringify(request));
        const next = {
          ...sync,
          pendingRequests: { ...(sync.pendingRequests ?? {}), [mutationGroupId]: immutableRequest }
        };
        metadata.put(next);
        read(metadata.get(key), (saved) => {
          verify(saved, next, "request grup mutasi tersimpan");
          finish(saved.pendingRequests[mutationGroupId]);
        });
      });
    });
  });
}

export function acknowledgeSyncMutationGroup(workspaceId, mutationGroupId, response, leaseToken) {
  return syncTransaction(["metadata", "outbox"], workspaceId, leaseToken, (tx, read, finish) => {
    const index = tx.objectStore("outbox").index("workspaceStatus");
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(index.getAll([workspaceId, "pending"]), (pending) => {
      const entries = pending.filter((entry) => entry.mutationGroupId === mutationGroupId)
        .sort((left, right) => Number(left.operationId.split(":").at(-1)) - Number(right.operationId.split(":").at(-1)));
      const results = response?.results;
      if (!entries.length || response?.status !== "applied" || response.mutationGroupId !== mutationGroupId ||
          !Array.isArray(results) || results.length !== entries.length) {
        throw new Error("Respons mutasi tidak cocok dengan grup outbox S04.");
      }
      const revisions = {};
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const result = results[i];
        if (result?.mutationGroupId !== mutationGroupId || result.collectionName !== entry.collectionName ||
            result.recordId !== entry.recordId || !Number.isSafeInteger(result.serverRevision) ||
            result.serverRevision < 1 || !Number.isSafeInteger(result.serverCursor) || result.serverCursor < 1 ||
            result.mutationIndex !== i + 1 || result.mutationSize !== entries.length) {
          throw new Error("Hasil operasi tidak cocok dengan grup outbox S04.");
        }
        revisions[revisionKey(entry.collectionName, entry.recordId)] = {
          revision: result.serverRevision,
          deleted: result.deleted === true
        };
      }
      read(metadata.get(key), (sync) => {
        if (!sync?.baselineReady || !Number.isSafeInteger(sync.serverCursor)) {
          throw new Error("Baseline sinkronisasi workspace belum tersedia.");
        }
        if (!sync.pendingRequests?.[mutationGroupId]) {
          throw new Error("Request grup mutasi tidak tersimpan sebelum acknowledgment.");
        }
        const pendingRequests = { ...sync.pendingRequests };
        delete pendingRequests[mutationGroupId];
        const next = {
          ...sync,
          pendingRequests,
          serverRevisions: { ...(sync.serverRevisions ?? {}), ...revisions },
          status: "syncing",
          lastErrorCode: null
        };
        metadata.put(next);
        for (const entry of entries) tx.objectStore("outbox").delete(entry.operationId);
        read(metadata.get(key), (saved) => {
          verify(saved, next, "metadata pengakuan mutasi");
          finish(saved);
        });
      });
    });
  });
}

export function finalizeWorkspaceSync(workspaceId, serverCursor, leaseToken) {
  if (!Number.isSafeInteger(serverCursor) || serverCursor < 0) {
    throw new Error("Batas cursor server tidak valid.");
  }
  return syncTransaction(["metadata", "outbox"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      if (!sync?.baselineReady || sync.serverCursor !== serverCursor ||
          (sync.conflicts ?? []).length > 0) {
        throw new Error("Workspace belum mencapai batas server tanpa konflik.");
      }
      read(tx.objectStore("outbox").index("workspaceStatus").count([workspaceId, "pending"]), (pendingCount) => {
        if (pendingCount !== 0) throw new Error("Workspace masih memiliki mutasi tertunda.");
        const next = {
          ...sync,
          status: "synced",
          retryable: false,
          lastErrorCode: null,
          verifiedServerCursor: serverCursor,
          lastSyncedAt: new Date().toISOString()
        };
        metadata.put(next);
        read(metadata.get(key), (saved) => {
          verify(saved, next, "finalisasi sinkronisasi");
          finish(saved);
        });
      });
    });
  });
}

export function recordSyncStatus(workspaceId, status, lastErrorCode = null, leaseToken, retryable = null) {
  if (status === "synced") throw new Error("Gunakan finalisasi cursor untuk menandai workspace tersinkron.");
  return syncTransaction(["metadata"], workspaceId, leaseToken, (tx, read, finish) => {
    const store = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(store.get(key), (sync) => {
      const next = {
        ...(sync ?? { key, workspaceId, serverCursor: null, serverRevisions: {} }),
        status,
        lastErrorCode,
        retryable
      };
      store.put(next);
      read(store.get(key), (saved) => {
        verify(saved, next, "status sinkronisasi");
        finish(saved);
      });
    });
  });
}

export function recordSyncConflict(workspaceId, conflict, leaseToken) {
  if (!conflict?.id || typeof conflict.id !== "string") throw new Error("ID konflik sinkronisasi tidak valid.");
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      read(tx.objectStore("workspaces").get(workspaceId), (workspace) => {
        const pending = tx.objectStore("outbox").index("workspaceStatus");
        read(pending.getAll([workspaceId, "pending"]), (entries) => {
          const localOperations = conflict.operationIds
            ? entries.filter((entry) => conflict.operationIds.includes(entry.operationId))
            : [];
          const recovery = {
            key: `${key}:conflict:${conflict.id}`,
            localState: getRequiredState(workspace),
            localOperations,
            serverVersion: conflict.serverVersion ?? null,
            serverChanges: conflict.serverChanges ?? null,
            request: conflict.request ?? null,
            serverCursorAtDetection: conflict.serverCursorAtDetection ??
              conflict.serverChanges?.at(-1)?.serverCursor ?? null,
            recordedAt: new Date().toISOString(),
            purpose: "cloud-sync-conflict"
          };
          const saveMetadata = () => {
            const summaries = (sync?.conflicts ?? []).filter((item) => item.id !== conflict.id &&
              !(conflict.kind === "initial" && ["initial", "initial-upload"].includes(item.kind)));
            summaries.push({ id: conflict.id, kind: conflict.kind, recordedAt: recovery.recordedAt });
            const next = {
              ...(sync ?? { key, workspaceId, serverCursor: null, serverRevisions: {} }),
              status: "conflict",
              lastErrorCode: "SYNC_CONFLICT",
              conflicts: summaries
            };
            metadata.put(next);
            read(metadata.get(key), (saved) => {
              verify(saved, next, "metadata konflik sinkronisasi");
              finish(saved);
            });
          };
          read(tx.objectStore("recovery").get(recovery.key), (existing) => {
            if (existing) saveMetadata();
            else putSnapshot(tx, read, recovery, saveMetadata);
          });
        });
      });
    });
  });
}

export function refreshSyncConflictReview(workspaceId, conflictId, {
  serverVersion,
  serverChanges,
  serverCursorAtDetection
} = {}, leaseToken) {
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken,
    (tx, read, finish) => {
      const metadata = tx.objectStore("metadata");
      const key = syncKey(workspaceId);
      read(metadata.get(key), (sync) => {
        const index = sync?.conflicts?.findIndex((item) => item.id === conflictId) ?? -1;
        if (index < 0) throw new Error("Konflik sinkronisasi tidak ditemukan.");
        const recoveryKey = `${key}:conflict:${conflictId}`;
        read(tx.objectStore("recovery").get(recoveryKey), (recovery) => {
          if (!recovery) throw new Error("Snapshot konflik tidak ditemukan.");
          read(tx.objectStore("workspaces").get(workspaceId), (record) => {
            const current = getRequiredState(record);
            read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
              const localChanged = current._storageRevision !== recovery.localState?._storageRevision;
              const remoteChanged = serverVersion !== undefined
                ? JSON.stringify(serverVersion) !== JSON.stringify(recovery.serverVersion)
                : serverChanges !== undefined &&
                  JSON.stringify(serverChanges) !== JSON.stringify(recovery.serverChanges);
              const needsReview = localChanged || remoteChanged;
              const nextRecovery = {
                ...recovery,
                localStateAtDetection: recovery.localStateAtDetection ?? recovery.localState,
                serverVersionAtDetection: recovery.serverVersionAtDetection ?? recovery.serverVersion,
                serverChangesAtDetection: recovery.serverChangesAtDetection ?? recovery.serverChanges,
                localState: current,
                localOperationsAtReview: pending,
                ...(serverVersion !== undefined ? { serverVersion } : {}),
                ...(serverChanges !== undefined ? { serverChanges } : {}),
                serverCursorAtDetection
              };
              const summaries = [...sync.conflicts];
              summaries[index] = {
                ...summaries[index],
                needsReview,
                reviewRevision: current._storageRevision,
                reviewServerCursor: serverCursorAtDetection
              };
              const nextSync = { ...sync, conflicts: summaries, status: "conflict" };
              const recoveryStore = tx.objectStore("recovery");
              recoveryStore.put(nextRecovery);
              metadata.put(nextSync);
              read(recoveryStore.get(recoveryKey), (savedRecovery) => {
                verify(savedRecovery, nextRecovery, "snapshot peninjauan konflik");
                read(metadata.get(key), (saved) => {
                  verify(saved, nextSync, "peninjauan ulang konflik");
                  finish({ needsReview, sync: saved, state: current, pendingCount: pending.length });
                });
              });
            });
          });
        });
      });
    });
}

function replaceStateRecord(state, collectionName, recordId, payload, deleted) {
  if (collectionName === "academicContext") {
    if (!["activeAcademicYearId", "activeSemesterId"].includes(recordId) ||
        !payload || !Object.hasOwn(payload, recordId)) {
      throw new Error("Konteks akademik konflik tidak valid.");
    }
    state[recordId] = payload[recordId];
    return;
  }
  const collection = state[collectionName];
  if (!Array.isArray(collection)) throw new Error("Koleksi konflik tidak termasuk V8.");
  const index = collection.findIndex((record) => record.id === recordId);
  if (deleted || !payload) {
    if (index >= 0) collection.splice(index, 1);
    return;
  }
  if (payload.id !== recordId) throw new Error("ID payload konflik tidak sesuai.");
  const next = { ...payload };
  if (collectionName === "students" && next.photo === "" && index >= 0 && collection[index].photo) {
    next.photo = collection[index].photo;
  }
  if (index >= 0) collection[index] = next;
  else collection.push(next);
}

export function resolvePushSyncConflict(workspaceId, conflictId, choice, leaseToken) {
  if (!["local", "server"].includes(choice)) throw new Error("Pilihan resolusi konflik tidak valid.");
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      const summary = sync?.conflicts?.find((item) => item.id === conflictId);
      if (!sync || summary?.kind !== "push") throw new Error("Konflik push tidak ditemukan.");
      if (summary.needsReview) throw new Error("Konflik push harus ditinjau ulang sebelum resolusi.");
      const recoveryKey = `${key}:conflict:${conflictId}`;
      read(tx.objectStore("recovery").get(recoveryKey), (recovery) => {
        if (!recovery?.localOperations?.length || !Array.isArray(recovery.serverVersion) ||
            !recovery.localState) {
          throw new Error("Versi konflik lokal dan server tidak lengkap.");
        }
        read(tx.objectStore("workspaces").get(workspaceId), (record) => {
          const current = getRequiredState(record);
          read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
            if (current._storageRevision !== recovery.localState._storageRevision) {
              const nextRecovery = {
                ...recovery,
                localStateAtDetection: recovery.localStateAtDetection ?? recovery.localState,
                localState: current,
                localOperationsAtReview: pending,
                reviewRevision: current._storageRevision
              };
              const summaries = sync.conflicts.map((item) => item.id === conflictId
                ? { ...item, needsReview: true, reviewRevision: current._storageRevision }
                : item);
              const nextSync = { ...sync, conflicts: summaries, status: "conflict" };
              const recoveryStore = tx.objectStore("recovery");
              recoveryStore.put(nextRecovery);
              metadata.put(nextSync);
              read(recoveryStore.get(recoveryKey), (savedRecovery) => {
                verify(savedRecovery, nextRecovery, "snapshot peninjauan konflik push");
                read(metadata.get(key), (saved) => {
                  verify(saved, nextSync, "peninjauan ulang konflik push");
                  finish({ needsReview: true, sync: saved, state: current, pendingCount: pending.length });
                });
              });
              return;
            }
          const oldOperations = recovery.localOperations;
          const conflicts = new Map(recovery.serverVersion.map((item) => [
            revisionKey(item.collectionName, item.recordId), item
          ]));
          const revisions = { ...(sync.serverRevisions ?? {}) };
          const state = JSON.parse(JSON.stringify(current));
          const conflictKeys = new Set(conflicts.keys());
          const originalGroupIds = new Set(oldOperations.map((entry) => entry.mutationGroupId));
          for (const conflict of conflicts.values()) {
            const recordKey = revisionKey(conflict.collectionName, conflict.recordId);
            const revision = conflict.currentServerRevision;
            if (revision === null) delete revisions[recordKey];
            else if (Number.isSafeInteger(revision) && revision > 0) {
              revisions[recordKey] = { revision, deleted: conflict.deleted === true };
            } else {
              throw new Error("Revisi server pada konflik tidak valid.");
            }
            if (choice === "server") {
              replaceStateRecord(state, conflict.collectionName, conflict.recordId,
                conflict.currentPayload, conflict.deleted === true);
            }
          }
          const groupsToRewrite = new Set(originalGroupIds);
          for (const entry of pending) {
            if (conflictKeys.has(revisionKey(entry.collectionName, entry.recordId))) {
              groupsToRewrite.add(entry.mutationGroupId);
            }
          }
          const rewritten = [];
          const removedIds = new Set();
          const pendingRequests = { ...(sync.pendingRequests ?? {}) };
          for (const groupId of groupsToRewrite) {
            const groupEntries = pending.filter((entry) => entry.mutationGroupId === groupId)
              .sort((left, right) =>
                Number(left.operationId.slice(groupId.length + 1)) -
                Number(right.operationId.slice(groupId.length + 1)));
            for (const entry of groupEntries) removedIds.add(entry.operationId);
            const survivors = [];
            for (const entry of groupEntries) {
              const recordKey = revisionKey(entry.collectionName, entry.recordId);
              const conflict = conflicts.get(recordKey);
              if (choice === "server" && conflict) continue;
              if (choice === "local" && conflict) {
                const version = revisions[recordKey];
                if (entry.operation === "delete" && (!version || version.deleted)) continue;
                let operation = entry.operation;
                if (entry.operation !== "delete") {
                  operation = !version ? "create" : version.deleted ? "restore" : "update";
                }
                survivors.push({ ...entry, operation });
              } else {
                survivors.push(entry);
              }
            }
            delete pendingRequests[groupId];
            if (survivors.length) {
              const replacementGroupId = createId("mutation-resolution");
              rewritten.push(...survivors.map((entry, index) => ({
                ...entry,
                operationId: `${replacementGroupId}:${index}`,
                mutationGroupId: replacementGroupId,
                status: "pending"
              })));
            }
          }
          const stateChanged = JSON.stringify(state) !== JSON.stringify(current);
          const nextState = stateChanged
            ? { ...state, _storageRevision: current._storageRevision + 1, updatedAt: new Date().toISOString() }
            : current;
          if (stateChanged) validateState(nextState);
          const remainingConflicts = sync.conflicts.filter((item) => item.id !== conflictId);
          const nextSync = {
            ...sync,
            pendingRequests,
            serverRevisions: revisions,
            conflicts: remainingConflicts,
            status: remainingConflicts.length ? "conflict" : "pending",
            lastErrorCode: remainingConflicts.length ? "SYNC_CONFLICT" : null,
            retryable: false
          };
          const saveResolution = () => {
            for (const operationId of removedIds) tx.objectStore("outbox").delete(operationId);
            for (const entry of rewritten) tx.objectStore("outbox").add(entry);
            metadata.put(nextSync);
            const saveSync = () => {
              read(tx.objectStore("outbox").index("workspaceStatus").count([workspaceId, "pending"]), (pendingCount) => {
                read(metadata.get(key), (saved) => {
                  verify(saved, nextSync, "resolusi konflik push");
                  finish({ sync: saved, state: nextState, pendingCount });
                });
              });
            };
            if (stateChanged) {
              verifyWorkspace(tx, read, { ...record, state: nextState, updatedAt: nextState.updatedAt }, () => {
                read(metadata.get(workspaceKey(workspaceId)), (marker) => {
                  if (!marker?.completed || marker.revision !== current._storageRevision) {
                    throw new Error("Metadata workspace berubah selama resolusi konflik.");
                  }
                  metadata.put({ ...marker, revision: nextState._storageRevision });
                  saveSync();
                });
              });
            } else {
              saveSync();
            }
          };
            saveResolution();
          });
        });
      });
    });
  });
}

export function resolveInitialSyncUsingCloud(workspaceId, conflictId = "initial-workspace-conflict", leaseToken) {
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const outbox = tx.objectStore("outbox");
    const syncKeyValue = syncKey(workspaceId);
    read(metadata.get(syncKeyValue), (sync) => {
      if (sync?.status !== "initial-conflict" || sync.remoteWorkspaceId == null ||
          !sync.conflicts?.some((item) => item.id === conflictId && item.kind === "initial")) {
        throw new Error("Konflik sinkronisasi awal tidak ditemukan.");
      }
      read(tx.objectStore("workspaces").get(workspaceId), (record) => {
        const current = getRequiredState(record);
        read(outbox.index("workspaceStatus").getAll([workspaceId, "pending"]), (entries) => {
          const recordedAt = new Date().toISOString();
          const recovery = {
            key: `${workspaceKey(workspaceId)}:before-cloud-replacement`,
            state: current,
            outbox: entries,
            recordedAt,
            purpose: "before-explicit-cloud-replacement"
          };
          putSnapshot(tx, read, recovery, () => {
            const state = { ...createInitialState(), _storageRevision: current._storageRevision + 1 };
            const updatedAt = new Date().toISOString();
            validateState(state);
            verifyWorkspace(tx, read, { ...record, state, updatedAt }, () => {
              const markerKey = workspaceKey(workspaceId);
              read(metadata.get(markerKey), (marker) => {
                if (!marker?.completed || marker.revision !== current._storageRevision) {
                  throw new Error("Metadata workspace berubah selama resolusi awal.");
                }
                metadata.put({ ...marker, revision: state._storageRevision, initialUploadRequired: true });
                for (const entry of entries) outbox.delete(entry.operationId);
                const nextSync = {
                  ...sync,
                  serverCursor: 0,
                  baselineReady: true,
                  initialSyncMode: "download",
                  downloadCompleted: false,
                  downloading: true,
                  serverRevisions: {},
                  conflicts: sync.conflicts.filter((item) =>
                    !["initial", "initial-upload"].includes(item.kind)),
                  status: "pending",
                  lastErrorCode: null
                };
                metadata.put(nextSync);
                read(metadata.get(syncKeyValue), (saved) => {
                  verify(saved, nextSync, "metadata resolusi awal");
                  finish({ state, pendingCount: 0, sync: saved });
                });
              });
            });
          });
        });
      });
    });
  });
}

export function resolvePullSyncConflict(workspaceId, conflictId, choice, leaseToken) {
  if (!["local", "server"].includes(choice)) throw new Error("Pilihan resolusi konflik tidak valid.");
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      const summary = sync?.conflicts?.find((item) => item.id === conflictId);
    if (!sync || summary?.kind !== "pull" || !Number.isSafeInteger(sync.serverCursor)) {
        throw new Error("Konflik pull tidak ditemukan.");
      }
    if (summary.needsReview) throw new Error("Konflik pull harus ditinjau ulang sebelum resolusi.");
      const recoveryKey = `${key}:conflict:${conflictId}`;
      read(tx.objectStore("recovery").get(recoveryKey), (recovery) => {
        if (!Array.isArray(recovery?.serverChanges) || !recovery.serverChanges.length) {
          throw new Error("Perubahan server untuk resolusi pull tidak lengkap.");
        }
        read(tx.objectStore("workspaces").get(workspaceId), (record) => {
          const current = getRequiredState(record);
          if (current._storageRevision !== recovery.localState?._storageRevision) {
            read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
              const nextRecovery = {
                ...recovery,
                localStateAtDetection: recovery.localStateAtDetection ?? recovery.localState,
                localState: current,
                localOperationsAtReview: pending,
                reviewRevision: current._storageRevision
              };
              const summaries = sync.conflicts.map((item) => item.id === conflictId
                ? { ...item, needsReview: true, reviewRevision: current._storageRevision }
                : item);
              const nextSync = { ...sync, conflicts: summaries, status: "conflict" };
              const recoveryStore = tx.objectStore("recovery");
              recoveryStore.put(nextRecovery);
              metadata.put(nextSync);
              read(recoveryStore.get(recoveryKey), (savedRecovery) => {
                verify(savedRecovery, nextRecovery, "snapshot peninjauan konflik pull");
                read(metadata.get(key), (saved) => {
                  verify(saved, nextSync, "peninjauan ulang konflik pull");
                  finish({ needsReview: true, sync: saved, state: current, pendingCount: pending.length });
                });
              });
            });
            return;
          }
          const state = JSON.parse(JSON.stringify(current));
          const changes = recovery.serverChanges;
          const touched = new Set(changes.map((change) => revisionKey(change.collectionName, change.recordId)));
          read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
            const localEntries = pending.filter((entry) => touched.has(revisionKey(entry.collectionName, entry.recordId)));
            const revised = { ...(sync.serverRevisions ?? {}) };
            const resolutionOperations = [];
            for (const change of changes) {
              const recordKey = revisionKey(change.collectionName, change.recordId);
              if (!Number.isSafeInteger(change.serverCursor) || !Number.isSafeInteger(change.serverRevision) ||
                  change.serverRevision < 1) {
                throw new Error("Revisi server pada konflik pull tidak valid.");
              }
              const localHasPending = localEntries.some((entry) =>
                revisionKey(entry.collectionName, entry.recordId) === recordKey);
              revised[recordKey] = {
                revision: change.serverRevision,
                deleted: Boolean(change.deletedAt)
              };
              if (choice === "local" && localHasPending) {
                if (change.collectionName === "academicContext") {
                  const field = change.recordId;
                  if (!Object.hasOwn(change.payload, field)) throw new Error("Konteks akademik server tidak valid.");
                  if (state[field] !== change.payload[field]) {
                    resolutionOperations.push({
                      collectionName: "academicContext",
                      recordId: field,
                      operation: "update",
                      payload: { [field]: state[field] }
                    });
                  }
                  continue;
                }
                const collection = state[change.collectionName];
                if (!Array.isArray(collection)) throw new Error("Koleksi konflik tidak termasuk V8.");
                const localRecord = collection.find((item) => item.id === change.recordId);
                const serverDeleted = Boolean(change.deletedAt);
                if (serverDeleted) {
                  if (localRecord) resolutionOperations.push({
                    collectionName: change.collectionName,
                    recordId: change.recordId,
                    operation: "restore",
                    payload: localRecord
                  });
                } else if (!localRecord) {
                  resolutionOperations.push({
                    collectionName: change.collectionName,
                    recordId: change.recordId,
                    operation: "delete",
                    payload: { id: change.recordId, _tombstone: true }
                  });
                } else {
                  const localComparable = { ...localRecord };
                  const serverComparable = { ...change.payload };
                  if (change.collectionName === "students" && serverComparable.photo === "" && localComparable.photo) {
                    localComparable.photo = "";
                    serverComparable.photo = "";
                  }
                  if (!areRecordsSubstantivelyEqual(localComparable, serverComparable)) {
                    resolutionOperations.push({
                      collectionName: change.collectionName,
                      recordId: change.recordId,
                      operation: "update",
                      payload: localRecord
                    });
                  }
                }
                continue;
              }
              replaceStateRecord(state, change.collectionName, change.recordId,
                change.payload, Boolean(change.deletedAt));
            }

            const affectedGroups = new Set(localEntries.map((entry) => entry.mutationGroupId));
            const rewritten = [];
            for (const groupId of affectedGroups) {
              const survivors = pending.filter((entry) =>
                entry.mutationGroupId === groupId &&
                !touched.has(revisionKey(entry.collectionName, entry.recordId))
              ).sort((left, right) =>
                Number(left.operationId.slice(groupId.length + 1)) -
                Number(right.operationId.slice(groupId.length + 1)));
              if (!survivors.length) continue;
              const replacementGroupId = createId("mutation-resolution");
              rewritten.push(...survivors.map((entry, index) => ({
                ...entry,
                operationId: `${replacementGroupId}:${index}`,
                mutationGroupId: replacementGroupId,
                status: "pending"
              })));
            }
            if (choice === "local" && resolutionOperations.length) {
              const groupId = createId("mutation-resolution");
              const recordedAt = new Date().toISOString();
              rewritten.push(...resolutionOperations.map((operation, index) => ({
                ...operation,
                operationId: `${groupId}:${index}`,
                mutationGroupId: groupId,
                workspaceId,
                baseRevision: current._storageRevision,
                localRevision: current._storageRevision + 1,
                status: "pending",
                recordedAt
              })));
            }
            const nextState = {
              ...state,
              _storageRevision: current._storageRevision + 1,
              updatedAt: new Date().toISOString()
            };
            validateState(nextState);
            const lastChange = changes.at(-1);
            if (lastChange.serverCursor <= sync.serverCursor) {
              throw new Error("Cursor konflik pull tidak lebih baru dari cursor lokal.");
            }
            const nextSync = {
              ...sync,
              serverCursor: lastChange.serverCursor,
              serverRevisions: revised,
              conflicts: sync.conflicts.filter((item) => item.id !== conflictId),
              status: sync.conflicts.length > 1 ? "conflict" : "pending",
              lastErrorCode: sync.conflicts.length > 1 ? "SYNC_CONFLICT" : null
            };
            verifyWorkspace(tx, read, { ...record, state: nextState, updatedAt: nextState.updatedAt }, () => {
              read(metadata.get(workspaceKey(workspaceId)), (marker) => {
                if (!marker?.completed || marker.revision !== current._storageRevision) {
                  throw new Error("Metadata workspace berubah selama resolusi pull.");
                }
                metadata.put({ ...marker, revision: nextState._storageRevision });
                for (const entry of localEntries) tx.objectStore("outbox").delete(entry.operationId);
                for (const entry of rewritten) tx.objectStore("outbox").add(entry);
                metadata.put(nextSync);
                read(metadata.get(key), (saved) => {
                  verify(saved, nextSync, "resolusi konflik pull");
                  finish({ state: nextState, pendingCount: pending.length - localEntries.length + rewritten.length, sync: saved });
                });
              });
            });
          });
        });
      });
    });
  });
}

export function acquireWorkspaceSyncLease(workspaceId, token, expiresAt) {
  return transaction(["metadata"], "readwrite", (tx, read, finish) => {
    const store = tx.objectStore("metadata");
    const key = `${syncKey(workspaceId)}:lease`;
    read(store.get(key), (lease) => {
      const now = Date.now();
      if (lease && lease.token !== token && lease.expiresAt > now) {
        finish(false);
        return;
      }
      const next = { key, token, expiresAt };
      store.put(next);
      read(store.get(key), (saved) => {
        verify(saved, next, "kunci sinkronisasi");
        finish(true);
      });
    });
  });
}

export function renewWorkspaceSyncLease(workspaceId, token, expiresAt) {
  return transaction(["metadata"], "readwrite", (tx, read, finish) => {
    const store = tx.objectStore("metadata");
    const key = `${syncKey(workspaceId)}:lease`;
    read(store.get(key), (lease) => {
      if (lease?.token !== token) {
        finish(false);
        return;
      }
      const next = { key, token, expiresAt };
      store.put(next);
      read(store.get(key), (saved) => {
        verify(saved, next, "perpanjangan kunci sinkronisasi");
        finish(true);
      });
    });
  });
}

export function releaseWorkspaceSyncLease(workspaceId, token) {
  return transaction(["metadata"], "readwrite", (tx, read, finish) => {
    const store = tx.objectStore("metadata");
    const key = `${syncKey(workspaceId)}:lease`;
    read(store.get(key), (lease) => {
      if (lease?.token === token) store.delete(key);
      finish();
    });
  });
}

export function applyRemoteMutationGroup(workspaceId, changes, expectedCursor, leaseToken, serverCursorAtDetection) {
  if (!Array.isArray(changes) || !changes.length) throw new Error("Grup perubahan cloud kosong.");
  return syncTransaction(["workspaces", "metadata", "outbox", "recovery"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      if (!sync?.baselineReady || sync.serverCursor !== expectedCursor) {
        throw new Error("Cursor sinkronisasi berubah sebelum penerapan grup cloud.");
      }
      read(tx.objectStore("workspaces").get(workspaceId), (record) => {
        const current = getRequiredState(record);
        read(tx.objectStore("outbox").index("workspaceStatus").getAll([workspaceId, "pending"]), (pending) => {
          const touched = new Set(changes.map((change) => revisionKey(change.collectionName, change.recordId)));
          const knownRevisions = sync.serverRevisions ?? {};
          const alreadyAppliedEchoes = new Set(changes
            .filter((change) => touched.has(revisionKey(change.collectionName, change.recordId)) &&
              knownRevisions[revisionKey(change.collectionName, change.recordId)]?.revision >= change.serverRevision)
            .map((change) => revisionKey(change.collectionName, change.recordId)));
          const localConflicts = pending.filter((entry) => {
            const key = revisionKey(entry.collectionName, entry.recordId);
            return touched.has(key) && !alreadyAppliedEchoes.has(key);
          });
          if (localConflicts.length) {
            const conflictId = changes[0].mutationGroupId;
            const recovery = {
              key: `${key}:conflict:${conflictId}`,
              localState: current,
              localOperations: localConflicts,
              serverChanges: changes,
              serverCursorAtDetection: serverCursorAtDetection ?? changes.at(-1).serverCursor,
              recordedAt: new Date().toISOString(),
              purpose: "cloud-sync-conflict"
            };
            const next = {
              ...sync,
              status: "conflict",
              lastErrorCode: "SYNC_CONFLICT",
              conflicts: [
                ...(sync.conflicts ?? []).filter((item) => item.id !== conflictId),
                { id: conflictId, kind: "pull", recordedAt: recovery.recordedAt }
              ]
            };
            const saveMetadata = () => {
              metadata.put(next);
              read(metadata.get(key), (saved) => finish({ conflict: true, sync: saved }));
            };
            read(tx.objectStore("recovery").get(recovery.key), (existing) => {
              if (existing) saveMetadata();
              else putSnapshot(tx, read, recovery, saveMetadata);
            });
            return;
          }
          const nextState = JSON.parse(JSON.stringify(current));
          const serverRevisions = { ...(sync.serverRevisions ?? {}) };
          for (const change of changes) {
            if (!Number.isSafeInteger(change.serverCursor) || !Number.isSafeInteger(change.serverRevision) ||
                change.serverRevision < 1 ||
                typeof change.collectionName !== "string" || typeof change.recordId !== "string" ||
                !change.payload || typeof change.payload !== "object" || Array.isArray(change.payload)) {
              throw new Error("Perubahan cloud tidak sesuai kontrak S04.");
            }
            const deleted = Boolean(change.deletedAt);
            const recordKey = revisionKey(change.collectionName, change.recordId);
            const knownRevision = serverRevisions[recordKey]?.revision;
            if (!Number.isSafeInteger(knownRevision) || change.serverRevision > knownRevision) {
              serverRevisions[recordKey] = { revision: change.serverRevision, deleted };
            }
            if (alreadyAppliedEchoes.has(recordKey)) continue;
            if (change.collectionName === "academicContext") {
              if (!["activeAcademicYearId", "activeSemesterId"].includes(change.recordId) ||
                  !Object.hasOwn(change.payload, change.recordId)) {
                throw new Error("Konteks akademik cloud tidak valid.");
              }
              nextState[change.recordId] = change.payload[change.recordId];
              continue;
            }
            if (!Object.hasOwn(nextState, change.collectionName) ||
                !Array.isArray(nextState[change.collectionName]) ||
                change.payload.id !== change.recordId) {
              throw new Error("Record cloud tidak sesuai koleksi V8.");
            }
            const collection = nextState[change.collectionName];
            const index = collection.findIndex((item) => item.id === change.recordId);
            if (deleted) {
              if (index >= 0) collection.splice(index, 1);
            } else {
              const incoming = { ...change.payload };
              if (change.collectionName === "students" && incoming.photo === "" &&
                  index >= 0 && collection[index].photo) {
                incoming.photo = collection[index].photo;
              }
              if (index >= 0) collection[index] = incoming;
              else collection.push(incoming);
            }
          }
          nextState._storageRevision = current._storageRevision + 1;
          nextState.updatedAt = new Date().toISOString();
          validateState(nextState);
          const last = changes.at(-1);
          const nextSync = {
            ...sync,
            serverCursor: last.serverCursor,
            serverRevisions,
            conflicts: sync.conflicts ?? [],
            lastPulledAt: new Date().toISOString(),
            status: "syncing",
            lastErrorCode: null
          };
          verifyWorkspace(tx, read, { ...record, state: nextState, updatedAt: nextState.updatedAt }, () => {
            const markerKey = workspaceKey(workspaceId);
            read(metadata.get(markerKey), (marker) => {
              if (!marker?.completed || marker.revision !== current._storageRevision) {
                throw new Error("Metadata ou revisi workspace IndexedDB tidak cocok.");
              }
              metadata.put({ ...marker, revision: nextState._storageRevision });
              metadata.put(nextSync);
              read(metadata.get(key), (saved) => {
                verify(saved, nextSync, "cursor pull cloud");
                finish({ conflict: false, state: nextState, pendingCount: pending.length, sync: saved });
              });
            });
          });
        });
      });
    });
  });
}

export function prepareInitialSyncDownload(workspaceId, remoteWorkspaceId, leaseToken) {
  return syncTransaction(["workspaces", "metadata", "recovery", "outbox"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(tx.objectStore("workspaces").get(workspaceId), (record) => {
      const state = getRequiredState(record);
      read(metadata.get(key), (sync) => {
        read(tx.objectStore("outbox").index("workspaceStatus").count([workspaceId, "pending"]), (count) => {
          if (count || hasBusinessData(state)) throw new Error("Unduhan awal tidak dapat mengganti data lokal.");
          const snapshot = {
            key: `${workspaceKey(workspaceId)}:before-cloud-download`,
            state,
            recordedAt: new Date().toISOString(),
            purpose: "before-cloud-download"
          };
          putSnapshot(tx, read, snapshot, () => {
            const next = {
              ...(sync ?? { key, workspaceId, serverCursor: 0, serverRevisions: {} }),
              remoteWorkspaceId,
              serverCursor: 0,
              baselineReady: true,
              initialSyncMode: "download",
              downloading: true
            };
            metadata.put(next);
            read(metadata.get(key), (saved) => finish({ sync: saved, snapshot }));
          });
        });
      });
    });
  });
}

export function completeInitialSyncDownload(workspaceId, leaseToken) {
  return syncTransaction(["metadata"], workspaceId, leaseToken, (tx, read, finish) => {
    const metadata = tx.objectStore("metadata");
    const key = syncKey(workspaceId);
    read(metadata.get(key), (sync) => {
      if (!sync?.baselineReady || sync.initialSyncMode !== "download" ||
          !Number.isSafeInteger(sync.serverCursor)) {
        throw new Error("Unduhan awal belum memiliki cursor terverifikasi.");
      }
      read(metadata.get(workspaceKey(workspaceId)), (marker) => {
        if (!marker?.completed) throw new Error("Metadata workspace tidak ditemukan setelah unduhan awal.");
        const next = { ...sync, downloading: false, downloadCompleted: true };
        metadata.put(next);
        metadata.put({ ...marker, initialUploadRequired: false });
        read(metadata.get(key), (saved) => {
          verify(saved, next, "metadata unduhan awal");
          finish(saved);
        });
      });
    });
  });
}
