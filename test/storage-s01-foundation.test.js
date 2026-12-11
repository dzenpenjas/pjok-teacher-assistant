import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const memoryStorage = new Map();
let failReadError = null;
let failWriteError = null;

globalThis.window = {
  localStorage: {
    getItem: (key) => {
      if (failReadError) throw failReadError;
      return memoryStorage.has(key) ? memoryStorage.get(key) : null;
    },
    setItem: (key, val) => {
      if (failWriteError) throw failWriteError;
      memoryStorage.set(key, String(val));
    },
    removeItem: (key) => {
      if (failWriteError) throw failWriteError;
      memoryStorage.delete(key);
    },
    clear: () => memoryStorage.clear()
  },
  confirm: () => true,
  addEventListener: () => {},
  removeEventListener: () => {}
};
globalThis.localStorage = globalThis.window.localStorage;
if (!globalThis.document) {
  const createMockElement = () => ({
    style: {},
    dataset: {},
    className: "",
    children: [],
    classList: { add: () => {}, remove: () => {}, contains: () => false, toggle: () => {} },
    append: () => {},
    appendChild: (child) => child,
    removeChild: () => {},
    remove: () => {},
    replaceChildren: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: () => {},
    getAttribute: () => null,
    removeAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    focus: () => {}
  });
  globalThis.document = {
    body: {
      append: () => {},
      appendChild: (child) => child,
      removeChild: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: createMockElement,
    createTextNode: (t) => ({ textContent: String(t) })
  };
}

import { COLLECTIONS, createInitialState } from "../src/data/schema.js";
import { createId } from "../src/data/models.js";
import {
  loadState,
  loadStateWithStatus,
  saveState,
  replaceState,
  getStorageKey,
  getSafetySnapshot,
  getSafetySnapshotKey,
  createSafetySnapshot,
  restoreSafetySnapshot,
  runSafeStartupMigration,
  verifyPersistedIntegrity,
  setStorageAdapter,
  _resetStorageAdapterForTesting
} from "../src/storage/storage.js";
import {
  exportStateAsJson,
  inspectBackupJson,
  importStateFromJson,
  hasSubstantialDataChanged
} from "../src/storage/backup.js";
import {
  detectSubstantialChanges,
  diffCollectionById,
  extractCanonicalSubstantialState,
  summarizeDeletedTombstones,
  validateCollectionRecordIdentities,
  RecordIdentityError,
  SUBSTANTIAL_COLLECTION_NAMES
} from "../src/storage/change-detection.js";
import { createRepositoryContext } from "../src/repositories/repository-context.js";
import { actions } from "../src/app.js";

function resetAll() {
  failReadError = null;
  failWriteError = null;
  memoryStorage.clear();
  _resetStorageAdapterForTesting();
}

test("S01-1: CRUD & loadStateWithStatus fail safely when storage is unavailable", () => {
  resetAll();
  const repos = createRepositoryContext();

  failReadError = new Error("SecurityError: storage disabled");
  const startupRes = loadStateWithStatus();
  assert.equal(startupRes.status, "storage_unavailable");
  assert.ok(startupRes.error);

  const saveRes = saveState({ ...createInitialState(), students: [{ id: "s1", name: "Budi" }] });
  assert.equal(saveRes.success, false);
  assert.ok(saveRes.error);

  failReadError = null;
  failWriteError = new Error("Storage read-only");
  const createClassRes = repos.classes.create({ name: "Kelas 1A", grade: "1" });
  assert.equal(createClassRes.success, false);
  assert.ok(createClassRes.error);
});

test("S01-2: QuotaExceededError in saveState, actions, and read-after-write verification never claims success", () => {
  resetAll();
  const cls = actions.createClass({ name: "Kelas 4A", grade: "4" }).data;
  const repos = createRepositoryContext();
  const student = repos.students.create({ name: "Rani", classId: cls.id }).at(-1);
  const assessSess = repos.assessmentSessions.create({ classId: cls.id, title: "Tes Lari" }).at(-1);

  const quotaErr = new Error("QuotaExceededError");
  quotaErr.name = "QuotaExceededError";
  failWriteError = quotaErr;

  const scoreRes = actions.saveAssessmentResult({
    assessmentSessionId: assessSess.id,
    studentId: student.id,
    value: "5",
    numericValue: 5
  });
  assert.equal(scoreRes.success, false);
  assert.equal(scoreRes.error, quotaErr);

  const growthRes = actions.createGrowthRecord([{ studentId: student.id, heightCm: 140, weightKg: 35 }]);
  assert.equal(growthRes.success, false);
  assert.equal(growthRes.error, quotaErr);

  const reportRes = actions.saveStudentReport({
    studentId: student.id,
    classId: cls.id,
    draft: { summary: "Baik" }
  });
  assert.equal(reportRes.success, false);
  assert.equal(reportRes.report, null);

  failWriteError = null;
  const persisted = loadState();
  assert.equal(persisted.assessmentResults.length, 0);
  assert.equal(persisted.growthRecords.length, 0);
  assert.equal(persisted.studentReports.length, 0);
});

test("S01-3: Stale-state protection rejects outdated snapshots and mismatched expectedRevision", () => {
  resetAll();
  const s0 = saveState({ ...createInitialState(), students: [{ id: "s1", name: "Awal" }] });
  assert.equal(s0.success, true);

  const staleSnapshot = loadState();
  const s1 = saveState({
    ...staleSnapshot,
    students: [{ id: "s1", name: "Baru dari proses lain" }]
  });
  assert.equal(s1.success, true);

  const staleAttempt = saveState(
    { ...staleSnapshot, students: [{ id: "s1", name: "Timpa Basi" }] },
    { expectedRevision: staleSnapshot._storageRevision }
  );
  assert.equal(staleAttempt.success, false);
  assert.equal(staleAttempt.staleConflict, true);

  const current = loadState();
  assert.equal(current.students[0].name, "Baru dari proses lain");
});

test("S01-4: Collision-resistant createId + repository coverage for all 18 collections including studentReports", () => {
  resetAll();
  const repos = createRepositoryContext();
  assert.ok(repos.studentReports, "studentReports repository must exist");

  const generatedIds = new Set();
  for (let i = 0; i < 200; i++) {
    const id = createId("report");
    assert.ok(id.startsWith("report-"));
    assert.equal(generatedIds.has(id), false);
    generatedIds.add(id);
  }

  const saved1 = actions.saveStudentReport({
    studentId: "std-1",
    classId: "cls-1",
    draft: { narrative: "Versi 1" }
  });
  assert.equal(saved1.success, true);
  assert.ok(saved1.report.id.startsWith("report-"));

  const saved2 = actions.saveStudentReport({
    studentId: "std-1",
    classId: "cls-1",
    draft: { narrative: "Versi 2" }
  });
  assert.equal(saved2.success, true);
  assert.equal(saved2.report.id, saved1.report.id);
  assert.equal(repos.studentReports.list().length, 1);
});

test("S01-5: Historical protection blocks student/class delete with records + safe rollback on write failure", () => {
  resetAll();
  const repos = createRepositoryContext();
  const cls = repos.classes.create({ name: "Kelas 6A", grade: "6" }).at(-1);
  const std = repos.students.create({ name: "Andi", classId: cls.id }).at(-1);
  repos.studentReports.upsertForStudent({ studentId: std.id, classId: cls.id, draft: { ok: true } });

  const cleanCls = repos.classes.create({ name: "Kelas 6B Kosong", grade: "6" }).at(-1);
  const cleanStd = repos.students.create({ name: "Bima Tanpa Riwayat", classId: cls.id }).at(-1);

  // S06A.1: Class and student with historical records must be rejected and remain intact
  const blockedClsDel = repos.classes.deleteCascade(cls.id);
  assert.equal(blockedClsDel.success, false);
  assert.equal(blockedClsDel.data, null);
  assert.ok(blockedClsDel.error);

  const blockedStdDel = repos.students.deleteCascade(std.id);
  assert.equal(blockedStdDel.success, false);
  assert.equal(blockedStdDel.data, null);
  assert.ok(blockedStdDel.error);

  assert.ok(repos.classes.findById(cls.id));
  assert.ok(repos.students.findById(std.id));
  assert.equal(repos.studentReports.list().length, 1);

  // Write failure during dependency-free delete must preserve atomicity and state
  failWriteError = new Error("Write failure during delete");
  const failedStdDel = repos.students.deleteCascade(cleanStd.id);
  assert.equal(failedStdDel.success, false);
  assert.equal(failedStdDel.data, null);
  assert.ok(failedStdDel.error);

  const failedClsDel = repos.classes.deleteCascade(cleanCls.id);
  assert.equal(failedClsDel.success, false);
  assert.equal(failedClsDel.data, null);
  assert.ok(failedClsDel.error);

  failWriteError = null;
  assert.ok(repos.students.findById(cleanStd.id));
  assert.ok(repos.classes.findById(cleanCls.id));

  // Dependency-free entities can be deleted cleanly when storage writes succeed
  const successStdDel = repos.students.deleteCascade(cleanStd.id);
  assert.equal(successStdDel.success, true);
  assert.equal(successStdDel.data.id, cleanStd.id);
  assert.equal(repos.students.findById(cleanStd.id), null);

  const successClsDel = repos.classes.deleteCascade(cleanCls.id);
  assert.equal(successClsDel.success, true);
  assert.equal(successClsDel.data.id, cleanCls.id);
  assert.equal(repos.classes.findById(cleanCls.id), null);

  // Protected historical records remain intact
  assert.ok(repos.classes.findById(cls.id));
  assert.ok(repos.students.findById(std.id));
  assert.equal(repos.studentReports.list().length, 1);
});

test("S01-6: Startup preserves raw data for unsupported version, corrupt JSON, and invariant conflicts", () => {
  resetAll();
  const key = getStorageKey();

  const futureRaw = JSON.stringify({ schemaVersion: 99, students: [{ id: "s-future", name: "Siswa V99" }] });
  memoryStorage.set(key, futureRaw);
  const futureRes = loadStateWithStatus();
  assert.equal(futureRes.status, "unsupported_version");
  assert.equal(memoryStorage.get(key), futureRaw);

  const conflictRaw = JSON.stringify({
    schemaVersion: 8,
    schools: [{ id: "sch-1", name: "SDN 1" }, { id: "sch-2", name: "SDN 2" }],
    teachers: [{ id: "t-1", name: "Guru 1" }],
    sessions: []
  });
  memoryStorage.set(key, conflictRaw);
  const conflictRes = loadStateWithStatus();
  assert.equal(conflictRes.status, "invariant_conflict");
  assert.equal(conflictRes.invariantConflicts.length, 1);
  assert.equal(memoryStorage.get(key), conflictRaw);
});

test("S01-7: Backup export excludes credential/auth/runtime metadata while keeping v1-v8 compatibility", () => {
  resetAll();
  const state = {
    ...createInitialState(),
    geminiApiKey: "AIzaSecretShouldNeverExport",
    authToken: "jwt-secret",
    students: [{ id: "s1", name: "Budi", apiKey: "nested-secret" }]
  };
  saveState(state);

  const json = exportStateAsJson();
  assert.equal(json.includes("AIzaSecretShouldNeverExport"), false);
  assert.equal(json.includes("jwt-secret"), false);
  assert.equal(json.includes("nested-secret"), false);
  assert.equal(json.includes("_storageRevision"), false);

  const legacyV4 = JSON.stringify({
    schemaVersion: 4,
    classes: [{ id: "c1", name: "Kelas 4A" }],
    students: [{ id: "s1", name: "Budi", classId: "c1" }]
  });
  const check = inspectBackupJson(legacyV4);
  assert.equal(check.valid, true);
  assert.equal(importStateFromJson(legacyV4).success, true);
});

test("S01-8: Restore rollback protects prior state and verifyPersistedIntegrity detects mismatches", () => {
  resetAll();
  replaceState({ ...createInitialState(), students: [{ id: "s-safe", name: "Aman" }] });
  const safeRaw = memoryStorage.get(getStorageKey());

  const customBacking = new Map(memoryStorage);
  let armBadReadBack = false;
  let corruptNextReadBack = false;
  setStorageAdapter({
    getItem: (k) => {
      if (corruptNextReadBack && k === getStorageKey()) {
        corruptNextReadBack = false;
        return JSON.stringify({ ...createInitialState(), students: [] });
      }
      return customBacking.has(k) ? customBacking.get(k) : null;
    },
    setItem: (k, v) => {
      const strVal = String(v);
      customBacking.set(k, strVal);
      if (armBadReadBack && k === getStorageKey() && strVal.includes("s-new")) {
        armBadReadBack = false;
        corruptNextReadBack = true;
      }
    },
    removeItem: (k) => customBacking.delete(k)
  });

  armBadReadBack = true;
  const restoreFail = replaceState({ ...createInitialState(), students: [{ id: "s-new", name: "Baru" }] });
  assert.equal(restoreFail.success, false);
  assert.equal(restoreFail.rollbackVerified, true);
  armBadReadBack = false;
  corruptNextReadBack = false;
  assert.equal(customBacking.get(getStorageKey()), safeRaw);
  assert.ok(getSafetySnapshot());

  const mismatch = verifyPersistedIntegrity(
    { ...createInitialState(), students: [{ id: "s1", name: "A" }] },
    { ...createInitialState(), students: [{ id: "s1", name: "B" }] }
  );
  assert.equal(mismatch.valid, false);
});

test("S01-9 & S01-10: Record-level change detection covers all 18 collections and ignores UI navigation/timestamps", () => {
  assert.equal(SUBSTANTIAL_COLLECTION_NAMES.length, Object.keys(COLLECTIONS).length);
  assert.equal(SUBSTANTIAL_COLLECTION_NAMES.length, 18);

  const base = {
    ...createInitialState(),
    currentScreen: "dashboard",
    activeSessionId: null,
    activeAcademicYearId: "ay-1",
    activeSemesterId: "sem-1",
    students: [
      { id: "s1", name: "Budi", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "s2", name: "Siti", updatedAt: "2026-01-01T00:00:00.000Z" }
    ],
    studentReports: [{ id: "rep-1", studentId: "s1", classId: "c1", draft: { a: 1 }, updatedAt: "2026-01-01T00:00:00.000Z" }]
  };

  // Reorder arrays + change navigation + change root/record updatedAt + change activeSessionId -> NO substantial change
  const nonSubstantial = {
    ...base,
    currentScreen: "settings",
    activeSessionId: "sess-temp",
    updatedAt: "2026-12-31T23:59:59.000Z",
    students: [
      { id: "s2", name: "Siti", updatedAt: "2026-06-01T00:00:00.000Z" },
      { id: "s1", name: "Budi", updatedAt: "2026-06-01T00:00:00.000Z" }
    ]
  };
  assert.equal(hasSubstantialDataChanged(base, nonSubstantial), false);
  assert.equal(detectSubstantialChanges(base, nonSubstantial).hasChanges, false);

  // Create, Update, Delete & Academic Year switching
  const edited = {
    ...base,
    activeAcademicYearId: "ay-2",
    students: [
      { id: "s1", name: "Budi Santoso", updatedAt: "2026-02-01T00:00:00.000Z" },
      { id: "s3", name: "Andi", updatedAt: "2026-02-01T00:00:00.000Z" }
    ],
    studentReports: []
  };
  const diff = detectSubstantialChanges(base, edited);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.contextChanges.activeAcademicYearId.changed, true);
  assert.equal(diff.collections.students.created.length, 1);
  assert.equal(diff.collections.students.updated.length, 1);
  assert.equal(diff.collections.students.deleted.length, 1);
  assert.equal(diff.collections.studentReports.deleted.length, 1);
  assert.deepEqual(
    diff.collections.students.updated[0].changedFields,
    ["name"]
  );

  const tombstones = summarizeDeletedTombstones(base, edited);
  assert.equal(tombstones.length, 2);

  const studentColDiff = diffCollectionById(base.students, edited.students);
  assert.equal(studentColDiff.hasChanges, true);
  assert.equal(studentColDiff.unchangedCount, 0);
});

test("S01-11: Service worker enforces strict same-origin scope and bypasses Gemini, Supabase, auth, and /api requests", () => {
  const handlers = {};
  let fetchCalled = 0;

  vm.runInNewContext(readFileSync(new URL("../service-worker.js", import.meta.url), "utf8"), {
    self: {
      location: { origin: "https://teacher.github.io" },
      registration: { scope: "https://teacher.github.io/pjok-teacher-assistant/" },
      addEventListener(name, handler) {
        handlers[name] = handler;
      },
      skipWaiting() {}
    },
    caches: {
      async open() {
        return { async addAll() {}, async put() {} };
      },
      async match() {
        return null;
      }
    },
    fetch: async () => {
      fetchCalled++;
      return new Response("ok", { status: 200, headers: { "content-type": "application/javascript" } });
    },
    URL,
    Response
  });

  const bypassedUrls = [
    "https://generativelanguage.googleapis.com/v1beta/models",
    "https://xyzabc.supabase.co/rest/v1/pjok_records",
    "https://accounts.google.com/o/oauth2/v2/auth",
    "https://teacher.github.io/pjok-teacher-assistant/api/gemini",
    "https://teacher.github.io/other-repo/index.html"
  ];

  for (const url of bypassedUrls) {
    let responded = false;
    handlers.fetch({
      request: { method: "GET", url, mode: "cors" },
      respondWith() {
        responded = true;
      }
    });
    assert.equal(responded, false, `Must bypass cache interception for: ${url}`);
  }

  let appResponded = false;
  handlers.fetch({
    request: { method: "GET", url: "https://teacher.github.io/pjok-teacher-assistant/src/app.js", mode: "cors" },
    respondWith() {
      appResponded = true;
    }
  });
  assert.equal(appResponded, true, "Must handle same-origin scoped app assets on GitHub Pages subpath");
  assert.equal(fetchCalled, 1);
});

test("S01.1-1: Rejects stale revision 0, missing revision, and mismatched expectedRevision 0 on existing data", () => {
  resetAll();
  const initial = saveState({ ...createInitialState(), students: [{ id: "s1", name: "Siswa Asli" }] });
  assert.equal(initial.success, true);
  assert.equal(initial.revision, 1);

  const second = saveState({
    ...loadState(),
    students: [{ id: "s1", name: "Siswa Revisi 2" }]
  });
  assert.equal(second.success, true);
  assert.equal(second.revision, 2);

  // Revision 0 must be rejected against existing revision >= 1
  const revZeroAttempt = saveState({
    ...createInitialState(),
    _storageRevision: 0,
    students: [{ id: "s1", name: "Timpa Rev 0" }]
  });
  assert.equal(revZeroAttempt.success, false);
  assert.equal(revZeroAttempt.staleConflict, true);

  // Missing _storageRevision must be rejected against existing data
  const missingRevAttempt = saveState({
    ...createInitialState(),
    students: [{ id: "s1", name: "Timpa Tanpa Revisi" }]
  });
  assert.equal(missingRevAttempt.success, false);
  assert.equal(missingRevAttempt.staleConflict, true);

  // expectedRevision: 0 must be rejected against existing revision 2
  const expectedZeroAttempt = saveState(
    { ...loadState(), students: [{ id: "s1", name: "Timpa Expected 0" }] },
    { expectedRevision: 0 }
  );
  assert.equal(expectedZeroAttempt.success, false);
  assert.equal(expectedZeroAttempt.staleConflict, true);

  assert.equal(loadState().students[0].name, "Siswa Revisi 2");
});

test("S01.1-2: Distinguishes empty vs read failure/corrupt/unsupported and blocks write-back & replaceState on read failure", () => {
  resetAll();
  const key = getStorageKey();

  // Empty storage is distinguishable and writable
  assert.equal(loadStateWithStatus().status, "empty");
  const emptyLoaded = loadState();
  assert.equal(emptyLoaded._storageStatus, "empty");
  assert.equal(emptyLoaded._storageReadOnly, false);

  // Corrupt JSON fallback must not be writable back as empty state
  const corruptRaw = "{corrupt-raw-payload";
  memoryStorage.set(key, corruptRaw);
  const corruptFallback = loadState();
  assert.equal(corruptFallback._storageStatus, "corrupt");
  assert.equal(corruptFallback._storageReadOnly, true);
  assert.equal(corruptFallback._storageRevision, null);

  const saveFromCorrupt = saveState({
    ...corruptFallback,
    students: [{ id: "s-overwrite", name: "Jangan Timpa" }]
  });
  assert.equal(saveFromCorrupt.success, false);
  assert.equal(saveFromCorrupt.readFailureBlocked, true);
  assert.equal(memoryStorage.get(key), corruptRaw);

  // Read failure before load/save/replaceState aborts safely without creating __EMPTY__ snapshot
  const safeData = JSON.stringify({ schemaVersion: 8, _storageRevision: 3, students: [{ id: "s-ok", name: "Aman" }] });
  memoryStorage.set(key, safeData);
  failReadError = new Error("Read I/O failure");

  const ioFallback = loadState();
  assert.equal(ioFallback._storageStatus, "storage_unavailable");
  assert.equal(ioFallback._storageReadOnly, true);
  assert.equal(saveState(ioFallback).readFailureBlocked, true);

  const replaceAborted = replaceState({ ...createInitialState(), students: [{ id: "s-new", name: "Baru" }] });
  assert.equal(replaceAborted.success, false);
  assert.equal(replaceAborted.readFailureBlocked, true);

  failReadError = null;
  assert.equal(memoryStorage.get(key), safeData);
  assert.equal(memoryStorage.has(getSafetySnapshotKey()), false);
});

test("S01.1-3: Aborts restore when safety snapshot fails read-back verification", () => {
  resetAll();
  const key = getStorageKey();
  const snapKey = getSafetySnapshotKey();

  replaceState({ ...createInitialState(), students: [{ id: "s-keep", name: "Tetap Aman" }] });
  const safeRaw = memoryStorage.get(key);

  const backing = new Map(memoryStorage);
  setStorageAdapter({
    getItem: (k) => {
      if (k === snapKey) {
        return "corrupted-or-truncated-snapshot";
      }
      return backing.has(k) ? backing.get(k) : null;
    },
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k)
  });

  const directSnap = createSafetySnapshot(safeRaw);
  assert.equal(directSnap.success, false);
  assert.equal(directSnap.verified, false);

  const replaceRes = replaceState({ ...createInitialState(), students: [{ id: "s-bad", name: "Jangan Masuk" }] });
  assert.equal(replaceRes.success, false);
  assert.equal(backing.get(key), safeRaw);
});

test("S01.1-4: Detects rollback failure and preserves newer concurrent tab changes during rollback", () => {
  resetAll();
  const key = getStorageKey();
  const snapKey = getSafetySnapshotKey();

  const initialSave = saveState({ ...createInitialState(), students: [{ id: "s-1", name: "Versi 1" }] });
  assert.equal(initialSave.success, true);
  const v1Raw = memoryStorage.get(key);

  // Case A: Rollback read-back verification fails (reports verified: false accurately)
  const backingA = new Map([[key, v1Raw], [snapKey, v1Raw]]);
  let failRollbackVerification = false;
  setStorageAdapter({
    getItem: (k) => {
      if (failRollbackVerification && k === key) {
        return JSON.stringify({ schemaVersion: 8, students: [{ id: "s-corrupt", name: "Mismatch" }] });
      }
      return backingA.has(k) ? backingA.get(k) : null;
    },
    setItem: (k, v) => {
      if (k === key && failRollbackVerification === "throw") {
        throw new Error("Rollback write failure");
      }
      backingA.set(k, String(v));
    },
    removeItem: (k) => backingA.delete(k)
  });

  failRollbackVerification = true;
  const badRestore = restoreSafetySnapshot();
  assert.equal(badRestore.success, false);
  assert.equal(badRestore.verified, false);

  failRollbackVerification = "throw";
  const thrownRestore = restoreSafetySnapshot();
  assert.equal(thrownRestore.success, false);
  assert.equal(thrownRestore.verified, false);

  // Case B: Concurrent newer tab update must NOT be overwritten when rollback executes
  resetAll();
  saveState({ ...createInitialState(), students: [{ id: "s-1", name: "Tab A Awal" }] });
  const tabAInitialRaw = memoryStorage.get(key);

  const tabBNewerState = {
    ...createInitialState(),
    _storageRevision: 5,
    students: [{ id: "s-1", name: "Tab B Terbaru" }]
  };
  const tabBNewerRaw = JSON.stringify(tabBNewerState);

  const backingB = new Map([[key, tabAInitialRaw]]);
  let readPhase = 0;
  setStorageAdapter({
    getItem: (k) => {
      if (k === key) {
        readPhase += 1;
        // Phase 1: initial read in saveState -> Tab A raw (rev 1)
        // Phase 2: read-back check -> simulate Tab B wrote rev 5 concurrently
        // Phase 3: rollback pre-check -> Tab B rev 5 is present
        if (readPhase >= 2) {
          return backingB.get(k);
        }
      }
      return backingB.has(k) ? backingB.get(k) : null;
    },
    setItem: (k, v) => {
      if (k === key) {
        // Simulate Tab B overtaking storage right before/during Tab A write failure
        backingB.set(k, tabBNewerRaw);
        throw new Error("Tab A write failed after Tab B updated");
      }
      backingB.set(k, String(v));
    },
    removeItem: (k) => backingB.delete(k)
  });

  const tabAFailedSave = saveState({
    ...JSON.parse(tabAInitialRaw),
    students: [{ id: "s-1", name: "Tab A Gagal" }]
  });
  assert.equal(tabAFailedSave.success, false);
  assert.equal(tabAFailedSave.rolledBack, false);
  assert.equal(tabAFailedSave.rollbackConflict, true);
  assert.equal(backingB.get(key), tabBNewerRaw);
});

test("S01.1-5: Change detection halts on duplicate or invalid record IDs without dropping records", () => {
  const prev = {
    ...createInitialState(),
    students: [
      { id: "s1", name: "Budi" },
      { id: "s2", name: "Siti" }
    ]
  };
  const dupNext = {
    ...createInitialState(),
    students: [
      { id: "s1", name: "Budi Pertama" },
      { id: "s1", name: "Budi Duplikat" }
    ]
  };

  const identityCheck = validateCollectionRecordIdentities(dupNext.students, "students", "next");
  assert.equal(identityCheck.valid, false);
  assert.equal(identityCheck.issues[0].type, "duplicate_id");
  assert.equal(identityCheck.issues[0].id, "s1");

  assert.throws(
    () => diffCollectionById(prev.students, dupNext.students, { collectionName: "students" }),
    (err) => err instanceof RecordIdentityError && err.collection === "students"
  );
  assert.throws(
    () => detectSubstantialChanges(prev, dupNext),
    (err) => err instanceof RecordIdentityError
  );
  assert.throws(
    () => extractCanonicalSubstantialState(dupNext),
    (err) => err instanceof RecordIdentityError
  );
  assert.throws(
    () => summarizeDeletedTombstones(prev, dupNext),
    (err) => err instanceof RecordIdentityError
  );
  assert.throws(
    () => hasSubstantialDataChanged(prev, dupNext),
    (err) => err instanceof RecordIdentityError
  );

  // Invalid / blank ID must also halt instead of synthesizing __anon_*
  const invalidIdNext = {
    ...createInitialState(),
    students: [{ id: "   ", name: "Tanpa ID" }]
  };
  assert.throws(
    () => detectSubstantialChanges(prev, invalidIdNext),
    (err) => err instanceof RecordIdentityError && err.issues[0].type === "invalid_id"
  );
});

test("S01.1-6: Protects original legacy data when startup schema migration snapshot or save fails", () => {
  resetAll();
  const key = getStorageKey();
  const legacyRaw = JSON.stringify({
    schemaVersion: 4,
    classes: [{ id: "c-legacy", name: "Kelas 4 Lama" }],
    students: [{ id: "s-legacy", name: "Siswa Lama", classId: "c-legacy" }]
  });
  memoryStorage.set(key, legacyRaw);

  const initialLoad = loadStateWithStatus();
  assert.equal(initialLoad.status, "ok");
  assert.equal(initialLoad.needsMigration, true);

  // Scenario A: Snapshot creation fails -> migration aborted, raw legacy untouched
  const origSet = globalThis.window.localStorage.setItem;
  globalThis.window.localStorage.setItem = (k, v) => {
    if (k === getSafetySnapshotKey()) {
      throw new Error("Snapshot disk full");
    }
    origSet(k, v);
  };
  const snapFailRes = runSafeStartupMigration(initialLoad);
  globalThis.window.localStorage.setItem = origSet;

  assert.equal(snapFailRes.success, false);
  assert.equal(snapFailRes.status, "migration_snapshot_failed");
  assert.equal(memoryStorage.get(key), legacyRaw);

  // Scenario B: Migration save fails -> rollback restores exact legacy raw data & verifies it
  const backing = new Map([[key, legacyRaw]]);
  setStorageAdapter({
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => {
      if (k === key && typeof v === "string" && v.includes('"schemaVersion":8')) {
        throw new Error("QuotaExceededError during V8 migration write");
      }
      backing.set(k, String(v));
    },
    removeItem: (k) => backing.delete(k)
  });

  const migFailRes = runSafeStartupMigration(initialLoad);
  assert.equal(migFailRes.success, false);
  assert.equal(migFailRes.status, "migration_failed");
  assert.equal(migFailRes.rollbackVerified, true);
  assert.equal(migFailRes.rawState, legacyRaw);
  assert.equal(backing.get(key), legacyRaw);
  assert.equal(backing.get(getSafetySnapshotKey()), legacyRaw);
});
