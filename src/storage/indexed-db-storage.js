/**
 * IndexedDB Storage Gateway & Persistent Outbox Service for PJOK Teacher Assistant (S02).
 * Provides offline-first authoritative storage, safe idempotent migration from LocalStorage,
 * and atomic state + outbox transactions.
 */
import { COLLECTIONS, createInitialState } from "../data/schema.js";
import { detectSubstantialChanges } from "./change-detection.js";

const DB_NAME = "pjok_teacher_assistant_db";
const DB_VERSION = 1;
const DEFAULT_WORKSPACE_ID = "default-workspace";
const STORAGE_KEY_LOCAL = "pjokTeacherAssistant.state";

let inMemoryDbFallback = null;

function getIndexedDbInstance() {
  if (typeof window !== "undefined" && window.indexedDB) {
    return window.indexedDB;
  }
  if (typeof globalThis !== "undefined" && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

class InMemoryIdbFallback {
  constructor() {
    this.stores = {
      workspaces: new Map(),
      outbox: new Map(),
      metadata: new Map(),
      recovery: new Map()
    };
  }
  async get(storeName, key) {
    return this.stores[storeName]?.get(key) || null;
  }
  async put(storeName, value) {
    const store = this.stores[storeName];
    if (!store) throw new Error(`Store ${storeName} not found`);
    const keyPath = storeName === "workspaces" ? "id" : storeName === "outbox" ? "operationId" : "key";
    const key = value[keyPath] || value.id || value.key;
    store.set(key, value);
    return key;
  }
  async delete(storeName, key) {
    this.stores[storeName]?.delete(key);
  }
  async getAll(storeName) {
    return Array.from(this.stores[storeName]?.values() || []);
  }
  async clear(storeName) {
    this.stores[storeName]?.clear();
  }
}

export function openPjokDatabase() {
  const idb = getIndexedDbInstance();
  if (!idb) {
    if (!inMemoryDbFallback) {
      inMemoryDbFallback = new InMemoryIdbFallback();
    }
    return Promise.resolve(inMemoryDbFallback);
  }

  return new Promise((resolve, reject) => {
    try {
      const request = idb.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB"));
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains("workspaces")) {
          db.createObjectStore("workspaces", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("outbox")) {
          const outboxStore = db.createObjectStore("outbox", { keyPath: "operationId" });
          outboxStore.createIndex("status", "status", { unique: false });
          outboxStore.createIndex("workspaceId", "workspaceId", { unique: false });
        }
        if (!db.objectStoreNames.contains("metadata")) {
          db.createObjectStore("metadata", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("recovery")) {
          db.createObjectStore("recovery", { keyPath: "key" });
        }
      };
      request.onsuccess = (event) => resolve(event.target.result);
    } catch (err) {
      if (!inMemoryDbFallback) {
        inMemoryDbFallback = new InMemoryIdbFallback();
      }
      resolve(inMemoryDbFallback);
    }
  });
}

export async function migrateLocalStorageToIndexedDB({ storageAdapter = null } = {}) {
  const db = await openPjokDatabase();
  
  let meta = null;
  try {
    meta = typeof db.get === "function" 
      ? await db.get("metadata", "migratedToIndexedDB")
      : await new Promise((res, rej) => {
          const tx = db.transaction("metadata", "readonly");
          const req = tx.objectStore("metadata").get("migratedToIndexedDB");
          req.onsuccess = () => res(req.result);
          req.onerror = () => rej(req.error);
        });
  } catch {
    meta = null;
  }

  if (meta && meta.completed) {
    return { migrated: false, alreadyMigrated: true, success: true };
  }

  let rawState = null;
  try {
    const adapter = storageAdapter || (typeof window !== "undefined" && window.localStorage);
    if (adapter && typeof adapter.getItem === "function") {
      rawState = adapter.getItem(STORAGE_KEY_LOCAL);
    }
  } catch (err) {
    console.warn("Gagal membaca LocalStorage saat migrasi IndexedDB:", err);
  }

  let stateToMigrate = createInitialState();
  if (rawState) {
    try {
      const parsed = JSON.parse(rawState);
      if (parsed && typeof parsed === "object") {
        stateToMigrate = parsed;
      }
    } catch (parseErr) {
      console.warn("Gagal parsing raw LocalStorage state saat migrasi:", parseErr);
    }
  }

  stateToMigrate._storageRevision = Number(stateToMigrate._storageRevision) || 1;

  const workspaceRecord = {
    id: DEFAULT_WORKSPACE_ID,
    state: stateToMigrate,
    updatedAt: new Date().toISOString()
  };

  const migrationMeta = {
    key: "migratedToIndexedDB",
    completed: true,
    migratedAt: new Date().toISOString(),
    revision: stateToMigrate._storageRevision
  };

  if (db instanceof InMemoryIdbFallback) {
    await db.put("workspaces", workspaceRecord);
    await db.put("metadata", migrationMeta);
  } else {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["workspaces", "metadata"], "readwrite");
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Migration transaction aborted"));
      tx.oncomplete = () => resolve(true);

      const wsStore = tx.objectStore("workspaces");
      const metaStore = tx.objectStore("metadata");

      wsStore.put(workspaceRecord);
      metaStore.put(migrationMeta);
    });
  }

  return { migrated: true, alreadyMigrated: false, success: true, state: stateToMigrate };
}

export async function getWorkspaceState(workspaceId = DEFAULT_WORKSPACE_ID) {
  const db = await openPjokDatabase();
  if (db instanceof InMemoryIdbFallback) {
    const rec = await db.get("workspaces", workspaceId);
    return rec ? rec.state : null;
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction("workspaces", "readonly");
    const store = tx.objectStore("workspaces");
    const req = store.get(workspaceId);
    req.onsuccess = () => resolve(req.result ? req.result.state : null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveWorkspaceStateAtomic({
  workspaceId = DEFAULT_WORKSPACE_ID,
  prevState,
  nextState,
  mutationGroupId = `mut_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
}) {
  const db = await openPjokDatabase();
  
  const diffResult = detectSubstantialChanges(prevState || createInitialState(), nextState);
  const outboxEntries = [];
  const recordedAt = new Date().toISOString();
  const baseRev = Number(prevState?._storageRevision) || 0;
  const localRev = Number(nextState?._storageRevision) || baseRev + 1;

  for (const [colName, changes] of Object.entries(diffResult.collections || {})) {
    for (const item of (changes.created || [])) {
      outboxEntries.push({
        operationId: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        mutationGroupId,
        workspaceId,
        collectionName: colName,
        recordId: item.id,
        operation: "create",
        payload: item.record,
        baseRevision: baseRev,
        localRevision: localRev,
        status: "pending",
        recordedAt
      });
    }
    for (const item of (changes.updated || [])) {
      outboxEntries.push({
        operationId: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        mutationGroupId,
        workspaceId,
        collectionName: colName,
        recordId: item.id,
        operation: "update",
        payload: item.after,
        baseRevision: baseRev,
        localRevision: localRev,
        status: "pending",
        recordedAt
      });
    }
    for (const item of (changes.deleted || [])) {
      outboxEntries.push({
        operationId: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        mutationGroupId,
        workspaceId,
        collectionName: colName,
        recordId: item.id,
        operation: "delete",
        payload: { id: item.id, _tombstone: true, deletedAt: recordedAt },
        baseRevision: baseRev,
        localRevision: localRev,
        status: "pending",
        recordedAt
      });
    }
  }

  const workspaceRecord = {
    id: workspaceId,
    state: nextState,
    updatedAt: recordedAt
  };

  if (db instanceof InMemoryIdbFallback) {
    await db.put("workspaces", workspaceRecord);
    for (const entry of outboxEntries) {
      await db.put("outbox", entry);
    }
    return { success: true, outboxCount: outboxEntries.length };
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction(["workspaces", "outbox"], "readwrite");
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Atomic state + outbox transaction aborted"));
    tx.oncomplete = () => resolve({ success: true, outboxCount: outboxEntries.length });

    const wsStore = tx.objectStore("workspaces");
    const outboxStore = tx.objectStore("outbox");

    wsStore.put(workspaceRecord);
    for (const entry of outboxEntries) {
      outboxStore.put(entry);
    }
  });
}

export async function getOutboxEntries(workspaceId = DEFAULT_WORKSPACE_ID) {
  const db = await openPjokDatabase();
  if (db instanceof InMemoryIdbFallback) {
    const all = await db.getAll("outbox");
    return all.filter((e) => e.workspaceId === workspaceId && e.status === "pending");
  }

  return new Promise((resolve, reject) => {
    const tx = db.transaction("outbox", "readonly");
    const store = tx.objectStore("outbox");
    const req = store.getAll();
    req.onsuccess = () => {
      const all = Array.isArray(req.result) ? req.result : [];
      resolve(all.filter((e) => e.workspaceId === workspaceId && e.status === "pending"));
    };
    req.onerror = () => reject(req.error);
  });
}
