import { APP_SCHEMA_VERSION, COLLECTIONS, createInitialState } from "../data/schema.js";
import { createId } from "../data/models.js";
import { extractWorkspaceState } from "./backup.js";
import { detectSubstantialChanges, validateStateRecordIdentities } from "./change-detection.js";
import { inspectStateIntegrity, normalizeState } from "./storage.js";

const DB_NAME = "pjok_teacher_assistant_db";
const DB_VERSION = 2;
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
      request.transaction.objectStore("outbox").createIndex("workspaceStatus", ["workspaceId", "status"]);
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
async function transaction(stores, mode, run) {
  const db = await openPjokDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      let failure;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure || tx.error || new Error("Transaksi IndexedDB dibatalkan."));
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
      guard(() => run(tx, read, (value) => { result = value; }));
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

function buildOutbox(previous, state, workspaceId, recordedAt) {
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
    for (const { id, record } of created) add(collection, id, "create", record);
    for (const { id, after } of updated) add(collection, id, "update", after);
    for (const { id } of deleted) add(collection, id, "delete", { id, _tombstone: true, deletedAt: recordedAt });
  }
  for (const [field, change] of Object.entries(diff.contextChanges)) {
    if (change.changed) add("academicContext", field, "update", { [field]: change.after });
  }
  return entries;
}

export function mutateWorkspace(mutator, { workspaceId = LOCAL_WORKSPACE_ID, recovery = false } = {}) {
  return transaction(["workspaces", "outbox", "metadata", "recovery"], "readwrite", (tx, read, finish) => {
    const key = workspaceKey(workspaceId);
    const metadata = tx.objectStore("metadata");
    read(metadata.get(key), (marker) => {
      read(tx.objectStore("workspaces").get(workspaceId), (record) => {
        const current = getRequiredState(record);
        if (!marker?.completed || marker.revision !== current._storageRevision) {
          throw new Error("Metadata atau revisi workspace IndexedDB tidak cocok.");
        }
        const staged = mutator(JSON.parse(JSON.stringify(current)));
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
        const entries = buildOutbox(current, state, workspaceId, updatedAt);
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
      });
    });
  });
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
