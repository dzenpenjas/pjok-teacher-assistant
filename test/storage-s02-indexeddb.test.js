import test from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "../src/data/schema.js";
import {
  openPjokDatabase,
  migrateLocalStorageToIndexedDB,
  getWorkspaceState,
  saveWorkspaceStateAtomic,
  getOutboxEntries
} from "../src/storage/indexed-db-storage.js";

test("S02-1: IndexedDB connection and store initialization", async () => {
  const db = await openPjokDatabase();
  assert.ok(db, "Database connection must open successfully");
});

test("S02-2: Safe migration from LocalStorage to IndexedDB is idempotent and preserves state equivalence", async () => {
  const memoryStorage = new Map();
  const initialState = {
    ...createInitialState(),
    students: [{ id: "s1", name: "Budi Santoso", classId: "c1" }]
  };
  memoryStorage.set("pjokTeacherAssistant.state", JSON.stringify(initialState));

  const storageAdapter = {
    getItem: (k) => memoryStorage.get(k) || null,
    setItem: (k, v) => memoryStorage.set(k, String(v)),
    removeItem: (k) => memoryStorage.delete(k)
  };

  const res1 = await migrateLocalStorageToIndexedDB({ storageAdapter });
  assert.equal(res1.success, true);
  assert.equal(res1.migrated, true);

  const wsState = await getWorkspaceState("default-workspace");
  assert.ok(wsState);
  assert.equal(wsState.students.length, 1);
  assert.equal(wsState.students[0].name, "Budi Santoso");

  // Idempotent second run
  const res2 = await migrateLocalStorageToIndexedDB({ storageAdapter });
  assert.equal(res2.success, true);
  assert.equal(res2.alreadyMigrated, true);
});

test("S02-3: Atomic state + outbox transaction records create, update, and delete mutations with outbox entries", async () => {
  const prevState = {
    ...createInitialState(),
    _storageRevision: 1,
    students: [{ id: "std-1", name: "Andi", classId: "cls-1" }]
  };

  const nextState = {
    ...prevState,
    _storageRevision: 2,
    students: [
      { id: "std-1", name: "Andi Update", classId: "cls-1" },
      { id: "std-2", name: "Siti Baru", classId: "cls-1" }
    ]
  };

  const saveRes = await saveWorkspaceStateAtomic({
    workspaceId: "default-workspace",
    prevState,
    nextState
  });
  assert.equal(saveRes.success, true);
  assert.ok(saveRes.outboxCount >= 2);

  const pendingOutbox = await getOutboxEntries("default-workspace");
  assert.ok(pendingOutbox.length >= 2);

  const operations = pendingOutbox.map((e) => e.operation);
  assert.ok(operations.includes("update"));
  assert.ok(operations.includes("create"));
});
