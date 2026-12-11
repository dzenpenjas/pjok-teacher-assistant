import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { COLLECTIONS, createInitialState } from "../src/data/schema.js";
import { createRepositoryContext } from "../src/repositories/repository-context.js";
import { stageWorkspaceCommand } from "../src/storage/storage.js";
import {
  openPjokDatabase,
  migrateLocalStorageToIndexedDB,
  getWorkspaceState,
  getWorkspaceView,
  initializeWorkspace,
  mutateWorkspace,
  saveWorkspaceStateAtomic,
  getOutboxEntries
} from "../src/storage/indexed-db-storage.js";
import { exportWorkspaceBackup, restoreWorkspaceBackup } from "../src/storage/workspace-backup.js";
import { recordEdit } from "../src/ui/form-controls.js";
import { renderClassesScreen } from "../src/ui/classes-screen.js";
import { installReportTestEnvironment, findReportButton } from "./helpers/report-test-environment.js";

const key = "pjokTeacherAssistant.state";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

function adapter(state) {
  const raw = typeof state === "string" ? state : (state ? JSON.stringify(state) : null);
  return { getItem: (name) => name === key ? raw : null };
}

function abortOnWrite(t, method, storeName) {
  const original = IDBObjectStore.prototype[method];
  let armed = true;
  t.after(() => { IDBObjectStore.prototype[method] = original; });
  IDBObjectStore.prototype[method] = function (...args) {
    const request = original.apply(this, args);
    if (armed && this.name === storeName) {
      armed = false;
      request.addEventListener("success", () => this.transaction.abort());
    }
    return request;
  };
}

async function readSnapshot(key) {
  const db = await openPjokDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction("recovery").objectStore("recovery").get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

test("S02-1: IndexedDB connection and store initialization", async () => {
  const db = await openPjokDatabase();
  assert.ok(db, "Database connection must open successfully");
  assert.deepEqual([...db.objectStoreNames], ["metadata", "outbox", "recovery", "workspaces"]);
  db.close();
});

test("unavailable IndexedDB and a blocked upgrade report errors", async () => {
  const factory = globalThis.indexedDB;
  globalThis.indexedDB = undefined;
  await assert.rejects(openPjokDatabase(), /tidak tersedia/i);
  globalThis.indexedDB = factory;
  const first = await openPjokDatabase();
  first.onversionchange = null;
  globalThis.indexedDB = { open: (name) => factory.open(name, first.version + 1) };
  try {
    await assert.rejects(openPjokDatabase(), /diblokir/i);
  } finally {
    first.close();
    globalThis.indexedDB = factory;
  }
});

test("v2 to v3 upgrade preserves workspace data, outbox entries, and recovery snapshots", async () => {
  const factory = globalThis.indexedDB;
  const current = await openPjokDatabase();
  const databaseName = current.name;
  current.close();
  await new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(databaseName);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Fixture database deletion was blocked."));
  });

  const originalState = {
    ...createInitialState(),
    _storageRevision: 12,
    schools: [{ id: "school-v2", name: "Migration fixture" }]
  };
  const workspace = { id: "teacher-v2", state: originalState, updatedAt: "2026-12-09T00:00:00.000Z" };
  const outboxEntry = {
    operationId: "migration-group:0",
    mutationGroupId: "migration-group",
    workspaceId: workspace.id,
    status: "pending",
    localRevision: originalState._storageRevision,
    collectionName: "schools",
    recordId: "school-v2",
    operation: "create",
    payload: originalState.schools[0]
  };
  const recoverySnapshot = {
    key: "teacher-v2:recovery",
    state: originalState,
    recordedAt: "2026-12-09T00:00:00.000Z",
    purpose: "migration-test"
  };
  const legacyDb = await new Promise((resolve, reject) => {
    const request = factory.open(databaseName, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("workspaces", { keyPath: "id" });
      const outbox = db.createObjectStore("outbox", { keyPath: "operationId" });
      outbox.createIndex("status", "status");
      outbox.createIndex("workspaceId", "workspaceId");
      outbox.createIndex("workspaceStatus", ["workspaceId", "status"]);
      db.createObjectStore("metadata", { keyPath: "key" });
      db.createObjectStore("recovery", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const seed = legacyDb.transaction(["workspaces", "outbox", "recovery"], "readwrite");
  seed.objectStore("workspaces").put(workspace);
  seed.objectStore("outbox").put(outboxEntry);
  seed.objectStore("recovery").put(recoverySnapshot);
  await new Promise((resolve, reject) => {
    seed.oncomplete = resolve;
    seed.onabort = () => reject(seed.error ?? new Error("v2 fixture transaction aborted."));
    seed.onerror = () => reject(seed.error);
  });
  legacyDb.close();

  const upgraded = await openPjokDatabase();
  try {
    assert.equal(upgraded.version, 3);
    assert.ok(upgraded.transaction("outbox").objectStore("outbox").indexNames.contains("workspaceStatus"));
    const tx = upgraded.transaction(["workspaces", "outbox", "recovery"], "readonly");
    const read = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [savedWorkspace, savedOutbox, savedRecovery] = await Promise.all([
      read(tx.objectStore("workspaces").get(workspace.id)),
      read(tx.objectStore("outbox").get(outboxEntry.operationId)),
      read(tx.objectStore("recovery").get(recoverySnapshot.key))
    ]);
    assert.deepEqual(savedWorkspace, workspace);
    assert.deepEqual(savedOutbox, outboxEntry);
    assert.deepEqual(savedRecovery, recoverySnapshot);
  } finally {
    upgraded.close();
  }
});

test("S02-2: migration preserves all V8 records and context, verifies a baseline, and is idempotent", async () => {
  const initialState = {
    ...createInitialState(),
    _storageRevision: 7,
    activeAcademicYearId: "year-1",
    activeSemesterId: "sem-1",
    ...Object.fromEntries(Object.values(COLLECTIONS).map((name) => [name, [{ id: `${name}-1` }]])),
    academicYears: [{ id: "year-1" }],
    semesters: [{ id: "sem-1", academicYearId: "year-1" }],
    classes: [{ id: "c1" }],
    students: [{ id: "s1", name: "Budi Santoso", classId: "c1", photo: "data:image/png;base64,dGVzdA==" }],
    assessmentResults: [{ id: "score-1", studentId: "s1", itemResults: [{ itemId: "item-1", rubricLevel: 4 }] }],
    studentReports: [{ id: "report-1", studentId: "s1", narrative: "Perkembangan baik." }]
  };
  const storageAdapter = adapter(initialState);
  const res1 = await migrateLocalStorageToIndexedDB({ storageAdapter });
  assert.equal(res1.success, true);
  assert.equal(res1.migrated, true);

  const wsState = await getWorkspaceState("default-workspace");
  assert.ok(wsState);
  assert.equal(wsState.students.length, 1);
  assert.equal(wsState.students[0].name, "Budi Santoso");
  assert.deepEqual(wsState, initialState);
  const baseline = await readSnapshot("workspace:default-workspace:baseline");
  assert.equal(baseline.raw, storageAdapter.getItem(key));
  assert.deepEqual(baseline.state, initialState);
  assert.deepEqual(await getOutboxEntries(), []);

  const res2 = await migrateLocalStorageToIndexedDB({
    storageAdapter: { getItem() { throw new Error("Already migrated"); } }
  });
  assert.equal(res2.success, true);
  assert.equal(res2.alreadyMigrated, true);
  assert.deepEqual(await getWorkspaceState(), initialState);
});

test("S02-3: state and outbox commit together, with unique IDs and grouped tombstones", async () => {
  const prevState = {
    ...createInitialState(),
    _storageRevision: 1,
    students: [{ id: "std-1", name: "Andi", classId: "cls-1" }]
  };
  await migrateLocalStorageToIndexedDB({ storageAdapter: adapter(prevState) });
  const nextState = {
    ...prevState,
    _storageRevision: 2,
    students: [
      { id: "std-1", name: "Andi Update", classId: "cls-1" },
      { id: "std-2", name: "Siti Baru", classId: "cls-1" }
    ]
  };

  const saveRes = await saveWorkspaceStateAtomic({ workspaceId: "default-workspace", prevState, nextState });
  assert.equal(saveRes.success, true);
  assert.ok(saveRes.outboxCount >= 2);

  const pendingOutbox = await getOutboxEntries("default-workspace");
  assert.ok(pendingOutbox.length >= 2);
  const operations = pendingOutbox.map((entry) => entry.operation);
  assert.ok(operations.includes("update"));
  assert.ok(operations.includes("create"));
  assert.equal(new Set(pendingOutbox.map((entry) => entry.mutationGroupId)).size, 1);
  assert.equal(new Set(pendingOutbox.map((entry) => entry.operationId)).size, 2);
  assert.ok(pendingOutbox.every((entry) => entry.baseRevision === 1 && entry.localRevision === 2 && entry.status === "pending"));
  const reloaded = await import("../src/storage/indexed-db-storage.js?outbox-reload");
  assert.deepEqual(await reloaded.getOutboxEntries(), pendingOutbox);
});

test("migration rejects corrupt, incomplete and unreadable data without creating a workspace", async () => {
  for (const storageAdapter of [
    adapter("{bad json"),
    adapter({ schemaVersion: 8, students: [] }),
    { getItem: () => { throw new Error("LocalStorage blocked"); } }
  ]) {
    await assert.rejects(migrateLocalStorageToIndexedDB({ storageAdapter }));
    assert.equal(await getWorkspaceState(), null);
    assert.equal(await readSnapshot("workspace:default-workspace:baseline"), undefined);
  }
});

test("aborted migration leaves recovery reserve intact and can resume on reload", async (t) => {
  abortOnWrite(t, "put", "workspaces");
  const storageAdapter = adapter({ ...createInitialState(), students: [{ id: "s" }] });
  const raw = storageAdapter.getItem(key);
  await assert.rejects(migrateLocalStorageToIndexedDB({ storageAdapter }), /dibatalkan/i);
  assert.equal(storageAdapter.getItem(key), raw);
  assert.equal(await getWorkspaceState(), null);
  assert.equal(await readSnapshot("workspace:default-workspace:baseline"), undefined);
  await migrateLocalStorageToIndexedDB({ storageAdapter });
  assert.equal((await getWorkspaceState()).students[0].id, "s");
});

test("outbox abort rolls back state, revision, and earlier entries in the transaction", async (t) => {
  const { state } = await migrateLocalStorageToIndexedDB({ storageAdapter: adapter() });
  abortOnWrite(t, "add", "outbox");
  await assert.rejects(mutateWorkspace((current) => ({
    nextState: { ...current, students: [{ id: "s1" }, { id: "s2" }] }
  })));
  assert.deepEqual(await getWorkspaceState(), state);
  assert.deepEqual(await getOutboxEntries(), []);
  assert.equal((await getWorkspaceView()).pendingCount, 0);
});

test("concurrent commands re-read the latest state and stale whole-state writes fail", async () => {
  const { state } = await migrateLocalStorageToIndexedDB({ storageAdapter: adapter() });
  await Promise.all(["s1", "s2"].map((id) => mutateWorkspace((current) => ({
    nextState: { ...current, students: [...current.students, { id }] }
  }))));
  const current = await getWorkspaceState();
  assert.deepEqual(current.students.map((s) => s.id).sort(), ["s1", "s2"]);
  assert.equal(current._storageRevision, state._storageRevision + 2);
  await assert.rejects(saveWorkspaceStateAtomic({ prevState: state, nextState: state }), /konflik revisi/i);
  assert.deepEqual(await getWorkspaceState(), current);
});

test("repositories enforce historical protection without outbox mutations while dependency-free deletes group tombstones and context/UI differ", async () => {
  const initialState = {
    ...createInitialState(),
    classes: [{ id: "c" }, { id: "c-clean" }],
    students: [
      { id: "s", classId: "c" },
      { id: "s-clean", classId: "c-clean" }
    ],
    studentNotes: [{ id: "n", studentId: "s" }],
    growthRecords: [{ id: "g", studentId: "s" }]
  };
  await migrateLocalStorageToIndexedDB({ storageAdapter: adapter(initialState) });
  const repositories = createRepositoryContext();

  const blockedClass = await mutateWorkspace((current) =>
    stageWorkspaceCommand(current, () => repositories.classes.deleteCascade("c"))
  );
  assert.equal(blockedClass.value.success, false);
  assert.equal(blockedClass.value.data, null);
  assert.ok(blockedClass.value.error);
  assert.equal(blockedClass.committed, false);
  assert.equal(blockedClass.outboxCount, 0);

  const blockedStudent = await mutateWorkspace((current) =>
    stageWorkspaceCommand(current, () => repositories.students.deleteCascade("s"))
  );
  assert.equal(blockedStudent.value.success, false);
  assert.equal(blockedStudent.value.data, null);
  assert.ok(blockedStudent.value.error);
  assert.equal(blockedStudent.committed, false);
  assert.equal(blockedStudent.outboxCount, 0);
  assert.deepEqual(await getOutboxEntries(), []);

  const stateAfterRejection = await getWorkspaceState();
  assert.deepEqual(stateAfterRejection.classes.map((item) => item.id).sort(), ["c", "c-clean"]);
  assert.deepEqual(stateAfterRejection.students.map((item) => item.id).sort(), ["s", "s-clean"]);
  assert.equal(stateAfterRejection.studentNotes.length, 1);
  assert.equal(stateAfterRejection.growthRecords.length, 1);

  const result = await mutateWorkspace((current) =>
    stageWorkspaceCommand(current, () => {
      const studentRes = repositories.students.deleteCascade("s-clean");
      const classRes = repositories.classes.deleteCascade("c-clean");
      return { success: studentRes.success && classRes.success, studentRes, classRes };
    })
  );
  assert.equal(result.value.success, true);
  assert.equal(result.committed, true);
  const deleted = await getOutboxEntries();
  assert.deepEqual(deleted.map((entry) => entry.recordId).sort(), ["c-clean", "s-clean"]);
  assert.equal(new Set(deleted.map((entry) => entry.mutationGroupId)).size, 1);
  assert.ok(deleted.every((entry) => entry.operation === "delete" && entry.payload._tombstone));

  const stateAfterCleanDelete = await getWorkspaceState();
  assert.deepEqual(stateAfterCleanDelete.classes.map((item) => item.id), ["c"]);
  assert.deepEqual(stateAfterCleanDelete.students.map((item) => item.id), ["s"]);
  assert.equal(stateAfterCleanDelete.studentNotes.length, 1);
  assert.equal(stateAfterCleanDelete.growthRecords.length, 1);

  assert.equal((await mutateWorkspace((current) => ({ nextState: { ...current, currentScreen: "classes" } }))).outboxCount, 0);
  assert.equal((await mutateWorkspace((current) => ({ nextState: { ...current, activeSemesterId: "sem" } }))).outboxCount, 1);
  const context = (await getOutboxEntries()).find((entry) => entry.collectionName === "academicContext");
  assert.deepEqual(context.payload, { activeSemesterId: "sem" });
});

test("workspaces with matching business IDs have independent records, outbox, and revisions", async () => {
  await migrateLocalStorageToIndexedDB({ storageAdapter: adapter() });
  await initializeWorkspace("teacher-a");
  await initializeWorkspace("teacher-b");
  await Promise.all(["teacher-a", "teacher-b"].map((workspaceId) => mutateWorkspace((current) => ({
    nextState: { ...current, students: [{ id: "same-record", name: workspaceId }] }
  }), { workspaceId })));
  const entries = await Promise.all(["teacher-a", "teacher-b"].map(getOutboxEntries));
  assert.notEqual(entries[0][0].operationId, entries[1][0].operationId);
  assert.deepEqual((await getWorkspaceState()).students, []);
  assert.equal((await getWorkspaceState("teacher-a")).students[0].name, "teacher-a");
  assert.equal((await getWorkspaceState("teacher-b")).students[0].name, "teacher-b");
});

test("v1 outbox upgrades without rewriting entries and counts only pending in the requested workspace", async () => {
  const rows = [
    { operationId: "a-pending", workspaceId: "teacher-a", status: "pending" },
    { operationId: "a-sent", workspaceId: "teacher-a", status: "sent" },
    { operationId: "b-pending", workspaceId: "teacher-b", status: "pending" }
  ];
  await new Promise((resolve, reject) => {
    const request = indexedDB.open("pjok_teacher_assistant_db", 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("workspaces", { keyPath: "id" });
      db.createObjectStore("metadata", { keyPath: "key" });
      db.createObjectStore("recovery", { keyPath: "key" });
      const outbox = db.createObjectStore("outbox", { keyPath: "operationId" });
      outbox.createIndex("status", "status");
      outbox.createIndex("workspaceId", "workspaceId");
      rows.forEach((row) => outbox.add(row));
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });

  await initializeWorkspace("teacher-a");
  await initializeWorkspace("teacher-b");
  for (const workspaceId of ["teacher-a", "teacher-b"]) {
    assert.equal((await getWorkspaceView(workspaceId)).pendingCount, 1);
    assert.deepEqual(await getOutboxEntries(workspaceId), rows.filter((row) =>
      row.workspaceId === workspaceId && row.status === "pending"
    ));
  }
  const result = await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "new" }] }
  }), { workspaceId: "teacher-a" });
  assert.equal(result.pendingCount, 2);
  assert.equal((await getWorkspaceView("teacher-b")).pendingCount, 1);
  const db = await openPjokDatabase();
  try {
    const persisted = await new Promise((resolve, reject) => {
      const request = db.transaction("outbox").objectStore("outbox").get("a-sent");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    assert.deepEqual(persisted, rows[1]);
  } finally {
    db.close();
  }
});

test("backup exports committed V8 business data and restore atomically replaces it with older data", async (t) => {
  const migrated = {
    ...createInitialState(),
    geminiApiKey: "private",
    students: [{ id: "previous", accessToken: "sensitive", photo: "data:image/png;base64,AAAA" }]
  };
  const { state } = await migrateLocalStorageToIndexedDB({ storageAdapter: adapter(migrated) });
  assert.equal(state.students[0].accessToken, undefined);
  const { json } = await exportWorkspaceBackup();
  assert.equal(JSON.parse(json).schemaVersion, 8);
  assert.equal(JSON.parse(json).students[0].photo, migrated.students[0].photo);
  assert.doesNotMatch(json, /private|sensitive|outbox|_storageRevision/);

  const backup = JSON.stringify({ schemaVersion: 5, students: [{ id: "new" }] });
  abortOnWrite(t, "add", "outbox");
  await assert.rejects(restoreWorkspaceBackup(backup));
  assert.deepEqual(await getWorkspaceState(), state);
  assert.deepEqual(await getOutboxEntries(), []);
  assert.equal(await readSnapshot("workspace:default-workspace:before-restore"), undefined);

  await restoreWorkspaceBackup(backup);
  const recovery = await readSnapshot("workspace:default-workspace:before-restore");
  assert.deepEqual(recovery.state, state);
  assert.equal((await getWorkspaceState()).students[0].id, "new");
  const entries = await getOutboxEntries();
  assert.ok(entries.some((item) => item.recordId === "previous" && item.payload._tombstone));
  assert.ok(entries.some((item) => item.recordId === "new" && item.operation === "create"));
  assert.equal(new Set(entries.map((item) => item.mutationGroupId)).size, 1);
});

test("browser app starts offline using IndexedDB, persists report drafts, and advances assessment only on commit", async (t) => {
  const initialState = {
    ...createInitialState(),
    classes: [{ id: "c", name: "Kelas 1" }],
    students: [{ id: "s1", name: "Siswa 1", classId: "c" }, { id: "s2", name: "Siswa 2", classId: "c" }],
    assessmentDefinitions: [{ id: "d", name: "Lari", method: "numeric" }],
    assessmentSessions: [{ id: "as", classId: "c", definitionId: "d", title: "Lari" }]
  };
  const environment = installReportTestEnvironment(initialState);
  document.defaultView = window;
  t.mock.method(globalThis, "fetch", () => { throw new Error("offline"); });
  const configUrl = new URL("../src/config/supabase.js", import.meta.url).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url !== configUrl) return nextLoad(url, context);
      return {
        shortCircuit: true,
        format: "module",
        source: 'export const supabaseConfig = Object.freeze({ url: "", publishableKey: "" });'
      };
    }
  });
  t.after(() => hooks.deregister());
  const { actions, storageInitialization } = await import("../src/app.js");
  await storageInitialization;

  const openedStudent = (await getWorkspaceState()).students[0];
  const firstEdits = await Promise.all([
    actions.updateStudent("s1", ...recordEdit(openedStudent, { name: "Nama baru" })),
    actions.updateStudent("s1", ...recordEdit(openedStudent, { photo: "data:image/png;base64,AAAA" }))
  ]);
  assert.ok(firstEdits.every((edit) => edit.success));
  const updated = (await getWorkspaceState()).students[0];
  assert.equal(updated.name, "Nama baru");
  assert.equal(updated.photo, "data:image/png;base64,AAAA");
  assert.equal(updated.classId, openedStudent.classId);
  assert.equal(updated.id, openedStudent.id);
  const beforeConflict = await getWorkspaceView();
  const conflict = await actions.updateStudent("s1", ...recordEdit(openedStudent, { name: "Nama dari tab lama" }));
  assert.equal(conflict.success, false);
  assert.equal(conflict.error.code, "RECORD_EDIT_CONFLICT");
  assert.deepEqual(await getWorkspaceView(), beforeConflict);

  const report = await actions.saveStudentReport({
    studentId: "s1", classId: "c", narrative: { summary: "Draf lokal" }, status: "draft"
  });
  assert.equal(report.success, true);
  assert.equal((await getWorkspaceState()).studentReports.length, 1);
  assert.ok((await getOutboxEntries()).some((entry) => entry.collectionName === "studentReports"));
  assert.deepEqual(environment.read(), initialState);

  const classes = {
    selectedClassId: "c", mode: "scoring", activeTab: "assessments", activeAssessmentSessionId: "as",
    activeAssessmentStudentIndex: 0, activeAssessmentItemIndex: 0
  };
  const screen = renderClassesScreen({ ...(await getWorkspaceState()), uiState: { classes } }, actions);
  const save = findReportButton(screen, "Simpan Nilai");
  assert.ok(save);
  screen.querySelector(".assess-num-input").value = "8";
  abortOnWrite(t, "add", "outbox");
  await save.click();
  assert.equal(classes.activeAssessmentStudentIndex, 0);
  assert.equal((await getWorkspaceState()).assessmentResults.length, 0);
  await save.click();
  assert.equal(classes.activeAssessmentStudentIndex, 1);
  assert.equal((await getWorkspaceState()).assessmentResults[0].value, "8");
  assert.equal(fetch.mock.callCount(), 0);
});
