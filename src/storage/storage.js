import { APP_SCHEMA_VERSION, COLLECTIONS, createInitialState } from "../data/schema.js";
import { createSeedData } from "../data/seed.js";

const STORAGE_KEY = "pjokTeacherAssistant.state";
const SAFETY_SNAPSHOT_KEY = "pjokTeacherAssistant.safetySnapshot";

let customStorageAdapter = null;
let indexedReadModel;
let workspaceDraft = null;

// Synchronous repository commands run against a draft opened by the IndexedDB gateway.
// The draft is visible only during the request callback, never while a commit is pending.
export function setIndexedReadModel(state) {
  indexedReadModel = state;
}

export function stageWorkspaceCommand(current, command) {
  const draft = { state: current, changed: false, failure: null };
  workspaceDraft = draft;
  try {
    const value = command();
    if (value?.then) throw new Error("Perintah storage harus selesai dalam callback transaksi.");
    if (draft.failure) throw draft.failure;
    return { value, nextState: draft.changed && value?.success !== false ? draft.state : null };
  } finally {
    workspaceDraft = null;
  }
}

function resolveDefaultStorage() {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

/**
 * Storage Adapter boundary (S01/S01.1 synchronous gateway readiness for S02 IndexedDB + Outbox).
 *
 * KETERBATASAN ATOMIC LOCKING LINTAS TAB (LocalStorage):
 * `window.localStorage` hanya menjamin eksekusi sinkron per panggilan `getItem`/`setItem`,
 * tetapi TIDAK menyediakan compare-and-swap (CAS) atomik maupun transaksi ACID lintas tab.
 * Akibatnya, antara pembacaan revisi dan penulisan masih terdapat celah *race condition* (TOCTOU)
 * apabila dua tab menulis secara bersamaan. Pengecekan revisi optimistis (`_storageRevision`,
 * `expectedRevision`) dan inspeksi pra-rollback meminimalkan penimpaan basi (*stale overwrite*)
 * hingga S02+ menerapkan transaksi asinkron IndexedDB (+ Web Locks bila diperlukan).
 */
export function getStorageAdapter() {
  return customStorageAdapter || resolveDefaultStorage();
}

export function setStorageAdapter(adapter) {
  if (!adapter || typeof adapter.getItem !== "function" || typeof adapter.setItem !== "function") {
    throw new Error("Storage adapter harus memiliki metode getItem dan setItem.");
  }
  customStorageAdapter = adapter;
}

export function _resetStorageAdapterForTesting() {
  customStorageAdapter = null;
}

function adapterGetItem(key) {
  const adapter = getStorageAdapter();
  if (!adapter || typeof adapter.getItem !== "function") {
    throw new Error("Penyimpanan lokal tidak tersedia pada lingkungan ini.");
  }
  return adapter.getItem(key);
}

function adapterSetItem(key, value) {
  const adapter = getStorageAdapter();
  if (!adapter || typeof adapter.setItem !== "function") {
    throw new Error("Penyimpanan lokal tidak mendukung penulisan data.");
  }
  adapter.setItem(key, value);
}

function adapterRemoveItem(key) {
  const adapter = getStorageAdapter();
  if (adapter && typeof adapter.removeItem === "function") {
    adapter.removeItem(key);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function migrateState(rawState) {
  const state = { ...rawState };
  const currentVersion = Number(state.schemaVersion) || 1;

  if (currentVersion < 4) {
    const seed = createSeedData();

    state.sessionActivities = Array.isArray(state.sessionActivities) ? state.sessionActivities : [];
    state.assessmentDefinitions = Array.isArray(state.assessmentDefinitions) ? state.assessmentDefinitions : [];
    state.assessmentSessions = Array.isArray(state.assessmentSessions) ? state.assessmentSessions : [];
    state.assessmentResults = Array.isArray(state.assessmentResults) ? state.assessmentResults : [];
    state.growthRecords = Array.isArray(state.growthRecords) ? state.growthRecords : [];
    state.studentObservations = Array.isArray(state.studentObservations) ? state.studentObservations : [];

    if (state.assessmentDefinitions.length === 0 && Array.isArray(seed.assessmentDefinitions)) {
      state.assessmentDefinitions = [...seed.assessmentDefinitions];
    }

    if (Array.isArray(state.students) && state.growthRecords.length === 0) {
      const initialGrowth = [];
      state.students.forEach((student) => {
        if (!isPlainObject(student)) return;
        if (student.heightCm || student.weightKg) {
          const createdDate = typeof student.createdAt === "string" && student.createdAt.length >= 10
            ? student.createdAt.slice(0, 10)
            : new Date().toISOString().slice(0, 10);
          initialGrowth.push({
            id: `growth-migrated-${student.id || initialGrowth.length + 1}`,
            studentId: student.id || "",
            date: createdDate,
            heightCm: String(student.heightCm || ""),
            weightKg: String(student.weightKg || ""),
            bmi: null,
            bmiCategory: "-",
            note: "Data awal profil siswa",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
        }
      });
      if (initialGrowth.length > 0) {
        state.growthRecords = initialGrowth;
      }
    }

    state.schemaVersion = 4;
  }

  if (currentVersion < 5) {
    state.schedules = Array.isArray(state.schedules) ? state.schedules : [];
    if (!state.activeAcademicYearId && Array.isArray(state.academicYears)) {
      const activeYear = state.academicYears.find((y) => isPlainObject(y) && y.isActive);
      const firstYear = state.academicYears.find((y) => isPlainObject(y));
      state.activeAcademicYearId = activeYear ? activeYear.id : (firstYear?.id || null);
    }
    if (!state.activeSemesterId && Array.isArray(state.semesters)) {
      const activeSem = state.semesters.find((s) => isPlainObject(s) && s.isActive);
      const firstSem = state.semesters.find((s) => isPlainObject(s));
      state.activeSemesterId = activeSem ? activeSem.id : (firstSem?.id || null);
    }
    state.schemaVersion = 5;
  }

  if (currentVersion < 6) {
    if (Array.isArray(state.assessmentDefinitions)) {
      state.assessmentDefinitions = state.assessmentDefinitions
        .filter((def) => isPlainObject(def))
        .map((def) => ({
          ...def,
          assessmentType: def.assessmentType || "unspecified"
        }));
    }

    if (Array.isArray(state.assessmentResults)) {
      const assessmentSessions = Array.isArray(state.assessmentSessions) ? state.assessmentSessions : [];
      const sessionDefMap = new Map();
      assessmentSessions.forEach((sess) => {
        if (sess && sess.id && sess.definitionId) {
          sessionDefMap.set(sess.id, sess.definitionId);
        }
      });

      state.assessmentResults = state.assessmentResults
        .filter((res) => isPlainObject(res))
        .map((res) => {
          if (res.definitionId) {
            return res;
          }
          let recoveredDefId = "";
          if (res.assessmentSessionId && sessionDefMap.has(res.assessmentSessionId)) {
            recoveredDefId = sessionDefMap.get(res.assessmentSessionId);
          }
          return {
            ...res,
            definitionId: recoveredDefId
          };
        });
    }

    state.schemaVersion = 6;
  }

  if (currentVersion < 7) {
    if (Array.isArray(state.assessmentDefinitions)) {
      state.assessmentDefinitions = state.assessmentDefinitions
        .filter((def) => isPlainObject(def))
        .map((def) => {
          if (Array.isArray(def.items) && def.items.length > 0) {
            return def;
          }

          const items = Array.isArray(def.questions)
            ? def.questions.map((question, index) => ({
                id: `${def.id || "def"}-item-${index + 1}`,
                prompt: question,
                rubricScale: Number(def.rubricScale) || 5,
                rubricLevels: Array.isArray(def.rubricLevels)
                  ? def.rubricLevels.filter((level) => isPlainObject(level)).map((level) => ({
                      level: Number(level.level),
                      label: level.label || "",
                      desc: level.desc || ""
                    }))
                  : []
              }))
            : [];

          return {
            ...def,
            items
          };
        });
    }

    const defMap = new Map();
    if (Array.isArray(state.assessmentDefinitions)) {
      state.assessmentDefinitions.forEach((def) => {
        if (def && def.id) {
          defMap.set(def.id, def);
        }
      });
    }

    if (Array.isArray(state.assessmentSessions)) {
      state.assessmentSessions = state.assessmentSessions
        .filter((session) => isPlainObject(session))
        .map((session) => {
          if (Array.isArray(session.itemsSnapshot) && session.itemsSnapshot.length > 0) {
            return session;
          }

          if (Array.isArray(session.questions) && session.questions.length > 0) {
            return {
              ...session,
              itemsSnapshot: session.questions.map((question, index) => ({
                id: `${session.id || "sess"}-item-${index + 1}`,
                prompt: question,
                rubricScale: Number(session.rubricSnapshot?.scale) || 5,
                rubricLevels: Array.isArray(session.rubricSnapshot?.levels)
                  ? session.rubricSnapshot.levels.filter((level) => isPlainObject(level)).map((level) => ({
                      level: Number(level.level),
                      label: level.label || "",
                      desc: level.desc || ""
                    }))
                  : []
              }))
            };
          }

          const parentDef = session.definitionId ? defMap.get(session.definitionId) : null;
          if (parentDef && Array.isArray(parentDef.items) && parentDef.items.length > 0) {
            return {
              ...session,
              itemsSnapshot: parentDef.items.filter((item) => isPlainObject(item)).map((item) => ({
                id: item.id || "",
                prompt: item.prompt || "",
                rubricScale: Number(item.rubricScale) || 5,
                rubricLevels: Array.isArray(item.rubricLevels)
                  ? item.rubricLevels.filter((level) => isPlainObject(level)).map((level) => ({
                      level: Number(level.level),
                      label: level.label || "",
                      desc: level.desc || ""
                    }))
                  : []
              }))
            };
          }

          return {
            ...session,
            itemsSnapshot: []
          };
        });
    }

    if (Array.isArray(state.assessmentResults)) {
      state.assessmentResults = state.assessmentResults
        .filter((res) => isPlainObject(res))
        .map((res) => {
          const numericScore =
            res.numericScore !== undefined &&
            res.numericScore !== null &&
            !Number.isNaN(Number(res.numericScore))
              ? Number(res.numericScore)
              : null;

          return {
            ...res,
            itemResults: Array.isArray(res.itemResults) ? res.itemResults : [],
            averageRubricScore:
              res.averageRubricScore !== undefined &&
              res.averageRubricScore !== null &&
              !Number.isNaN(Number(res.averageRubricScore))
                ? Number(res.averageRubricScore)
                : null,
            numericScore
          };
        });
    }

    state.schemaVersion = 7;
  }

  if (currentVersion < 8) {
    state.studentReports = Array.isArray(state.studentReports) ? state.studentReports : [];
    state.schemaVersion = 8;
  }

  return state;
}

/**
 * Inspects parsed raw state BEFORE normalization/migration mutates or slices records.
 */
export function inspectStateIntegrity(rawParsed) {
  if (!isPlainObject(rawParsed)) {
    return {
      valid: false,
      unsupportedVersion: false,
      invalidVersion: true,
      needsMigration: false,
      sourceVersion: null,
      invariantConflicts: [],
      error: new Error("Format root data lokal bukan objek JSON yang valid.")
    };
  }

  const hasSchemaVersion = rawParsed.schemaVersion !== undefined && rawParsed.schemaVersion !== null;
  const sourceVersion = hasSchemaVersion ? Number(rawParsed.schemaVersion) : 1;

  if (!Number.isFinite(sourceVersion) || sourceVersion < 1) {
    return {
      valid: false,
      unsupportedVersion: false,
      invalidVersion: true,
      needsMigration: false,
      sourceVersion: rawParsed.schemaVersion,
      invariantConflicts: [],
      error: new Error("Versi skema data lokal (schemaVersion) tidak valid.")
    };
  }

  if (sourceVersion > APP_SCHEMA_VERSION) {
    return {
      valid: false,
      unsupportedVersion: true,
      invalidVersion: false,
      needsMigration: false,
      sourceVersion,
      invariantConflicts: [],
      error: new Error(
        `Data lokal menggunakan versi skema v${sourceVersion} yang lebih baru dari aplikasi (v${APP_SCHEMA_VERSION}).`
      )
    };
  }

  const invariantConflicts = [];
  if (Array.isArray(rawParsed.schools) && rawParsed.schools.length > 1) {
    invariantConflicts.push({
      type: "multiple_schools",
      count: rawParsed.schools.length,
      message: `Ditemukan ${rawParsed.schools.length} data sekolah (seharusnya maksimal 1 profil sekolah).`
    });
  }
  if (Array.isArray(rawParsed.teachers) && rawParsed.teachers.length > 1) {
    invariantConflicts.push({
      type: "multiple_teachers",
      count: rawParsed.teachers.length,
      message: `Ditemukan ${rawParsed.teachers.length} data guru (seharusnya maksimal 1 profil guru).`
    });
  }
  if (Array.isArray(rawParsed.sessions)) {
    const activeCount = rawParsed.sessions.filter((s) => s && s.status === "active").length;
    if (activeCount > 1) {
      invariantConflicts.push({
        type: "multiple_active_sessions",
        count: activeCount,
        message: `Ditemukan ${activeCount} sesi pembelajaran berstatus aktif secara bersamaan.`
      });
    }
  }

  return {
    valid: true,
    unsupportedVersion: false,
    invalidVersion: false,
    needsMigration: sourceVersion < APP_SCHEMA_VERSION,
    sourceVersion,
    invariantConflicts,
    error: null
  };
}

export function normalizeState(state) {
  if (!isPlainObject(state)) {
    return createInitialState();
  }

  const migrated = migrateState(state);

  const nextState = {
    ...createInitialState(),
    ...migrated,
    schemaVersion: APP_SCHEMA_VERSION,
    updatedAt: migrated.updatedAt || new Date().toISOString()
  };

  Object.values(COLLECTIONS).forEach((collectionName) => {
    nextState[collectionName] = Array.isArray(migrated[collectionName])
      ? migrated[collectionName]
      : [];
  });

  // Invariant 1: Singleton School - at most 1 school
  if (nextState.schools.length > 1) {
    nextState.schools = [nextState.schools[0]];
  }

  // Invariant 2: Singleton Teacher - at most 1 teacher
  if (nextState.teachers.length > 1) {
    nextState.teachers = [nextState.teachers[0]];
  }

  // Invariant 3: Single Active Session - at most 1 active session
  const activeSessions = (nextState.sessions || []).filter((s) => s && s.status === "active");
  if (activeSessions.length > 1) {
    const keepActiveId = activeSessions[activeSessions.length - 1].id;
    nextState.sessions = nextState.sessions.map((s) => {
      if (s && s.status === "active" && s.id !== keepActiveId) {
        return { ...s, status: "paused" };
      }
      return s;
    });
  }

  // Map legacy master-data screen to classes
  if (nextState.currentScreen === "master-data") {
    nextState.currentScreen = "classes";
  }

  // Strip transient runtime flags before returning/persisting
  delete nextState._storageStatus;
  delete nextState._storageReadOnly;
  delete nextState._storageError;

  // Preserve monotonic storage revision token when present
  if (
    migrated._storageRevision !== undefined &&
    migrated._storageRevision !== null &&
    migrated._storageRevision !== "" &&
    Number.isFinite(Number(migrated._storageRevision)) &&
    Number(migrated._storageRevision) >= 0
  ) {
    nextState._storageRevision = Number(migrated._storageRevision);
  } else {
    delete nextState._storageRevision;
  }

  return nextState;
}

function getPersistedRevisionFromRawStrict(rawState) {
  if (!rawState || typeof rawState !== "string") return null;
  try {
    const parsed = JSON.parse(rawState);
    if (!isPlainObject(parsed)) return null;
    const rawRev = parsed._storageRevision;
    if (rawRev === undefined || rawRev === null || rawRev === "") return null;
    const rev = Number(rawRev);
    return Number.isFinite(rev) && rev >= 0 ? rev : null;
  } catch {
    return null;
  }
}

function parseFiniteNonNegativeRevision(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function inspectStoredStorage() {
  let rawState = null;
  try {
    rawState = adapterGetItem(STORAGE_KEY);
  } catch (error) {
    return {
      status: "storage_unavailable",
      rawState: null,
      parsed: null,
      needsMigration: false,
      sourceVersion: null,
      invariantConflicts: [],
      revision: null,
      hasRevision: false,
      hasExistingData: false,
      readable: false,
      error
    };
  }

  if (rawState === null || rawState === undefined || rawState === "") {
    return {
      status: "empty",
      rawState: null,
      parsed: null,
      needsMigration: false,
      sourceVersion: null,
      invariantConflicts: [],
      revision: 0,
      hasRevision: false,
      hasExistingData: false,
      readable: true,
      error: null
    };
  }

  try {
    const parsed = JSON.parse(rawState);
    const integrity = inspectStateIntegrity(parsed);

    if (integrity.unsupportedVersion) {
      return {
        status: "unsupported_version",
        rawState,
        parsed,
        needsMigration: false,
        sourceVersion: integrity.sourceVersion,
        invariantConflicts: [],
        revision: null,
        hasRevision: false,
        hasExistingData: true,
        readable: true,
        error: integrity.error
      };
    }

    if (!integrity.valid) {
      throw integrity.error || new Error("Data lokal tidak valid.");
    }

    const parsedRev = parseFiniteNonNegativeRevision(parsed._storageRevision);
    const hasRevision = parsedRev !== null;
    const revision = hasRevision ? parsedRev : 0;
    const hasInvariantConflicts = integrity.invariantConflicts.length > 0;

    return {
      status: hasInvariantConflicts ? "invariant_conflict" : "ok",
      rawState,
      parsed,
      needsMigration: integrity.needsMigration,
      sourceVersion: integrity.sourceVersion,
      invariantConflicts: integrity.invariantConflicts,
      revision,
      hasRevision,
      hasExistingData: true,
      readable: true,
      error: hasInvariantConflicts
        ? new Error(integrity.invariantConflicts.map((c) => c.message).join(" "))
        : null
    };
  } catch (error) {
    return {
      status: "corrupt",
      rawState,
      parsed: null,
      needsMigration: false,
      sourceVersion: null,
      invariantConflicts: [],
      revision: null,
      hasRevision: false,
      hasExistingData: true,
      readable: false,
      error
    };
  }
}

export function loadStateWithStatus() {
  const inspection = inspectStoredStorage();

  if (inspection.status === "storage_unavailable") {
    console.warn("Penyimpanan lokal tidak dapat diakses saat startup.", inspection.error);
    return {
      status: "storage_unavailable",
      state: createInitialState(),
      rawState: null,
      needsMigration: false,
      invariantConflicts: [],
      revision: null,
      error: inspection.error
    };
  }

  if (inspection.status === "empty") {
    return {
      status: "empty",
      state: createInitialState(),
      rawState: null,
      needsMigration: false,
      invariantConflicts: [],
      revision: 0,
      error: null
    };
  }

  if (inspection.status === "unsupported_version") {
    return {
      status: "unsupported_version",
      state: createInitialState(),
      rawState: inspection.rawState,
      needsMigration: false,
      sourceVersion: inspection.sourceVersion,
      invariantConflicts: [],
      revision: null,
      error: inspection.error
    };
  }

  if (inspection.status === "corrupt") {
    console.warn("Data lokal tersimpan tidak dapat dibaca atau diproses saat startup.", inspection.error);
    return {
      status: "corrupt",
      state: createInitialState(),
      rawState: inspection.rawState,
      needsMigration: false,
      invariantConflicts: [],
      revision: null,
      error: inspection.error
    };
  }

  const normalized = normalizeState(inspection.parsed);
  normalized._storageRevision = inspection.revision;

  return {
    status: inspection.status,
    state: normalized,
    rawState: inspection.rawState,
    needsMigration: inspection.needsMigration,
    sourceVersion: inspection.sourceVersion,
    invariantConflicts: inspection.invariantConflicts,
    revision: inspection.revision,
    error: inspection.error
  };
}

export function loadState() {
  if (workspaceDraft || indexedReadModel !== undefined) {
    const state = workspaceDraft?.state ?? indexedReadModel;
    if (!state) throw new Error("IndexedDB belum siap.");
    return JSON.parse(JSON.stringify(state));
  }
  const inspection = inspectStoredStorage();

  if (inspection.status === "empty") {
    const fresh = createInitialState();
    fresh._storageRevision = 0;
    fresh._storageStatus = "empty";
    fresh._storageReadOnly = false;
    return fresh;
  }

  if (inspection.status === "ok" || inspection.status === "invariant_conflict") {
    const normalized = normalizeState(inspection.parsed);
    normalized._storageRevision = inspection.revision;
    normalized._storageStatus = inspection.status;
    normalized._storageReadOnly = false;
    return normalized;
  }

  console.warn(
    `Gagal membaca data lokal (status: ${inspection.status}). State baca-saja digunakan agar data tidak tertimpa.`,
    inspection.error
  );
  const readOnlyFallback = createInitialState();
  readOnlyFallback._storageRevision = null;
  readOnlyFallback._storageStatus = inspection.status;
  readOnlyFallback._storageReadOnly = true;
  readOnlyFallback._storageError = inspection.error;
  return readOnlyFallback;
}

function safeTryReadRaw(key) {
  try {
    return { ok: true, value: adapterGetItem(key), error: null };
  } catch (error) {
    return { ok: false, value: null, error };
  }
}

function rollbackStorageState({
  previousRaw,
  attemptedRaw,
  writeThrew,
  baseRevision = 0,
  attemptedRevision = 1
}) {
  const observedRead = safeTryReadRaw(STORAGE_KEY);
  if (!observedRead.ok) {
    return {
      success: false,
      verified: false,
      concurrentTabConflict: false,
      error: observedRead.error
    };
  }

  const observedRaw = observedRead.value;

  if (previousRaw === null || previousRaw === undefined) {
    if (observedRaw !== null && observedRaw !== undefined && observedRaw !== "" && observedRaw !== attemptedRaw) {
      return {
        success: false,
        verified: false,
        concurrentTabConflict: true,
        error: new Error("Rollback dibatalkan: terdeteksi data baru yang ditulis oleh tab lain.")
      };
    }

    if (observedRaw !== null && observedRaw !== undefined && observedRaw !== "") {
      try {
        adapterRemoveItem(STORAGE_KEY);
      } catch (rmErr) {
        return { success: false, verified: false, concurrentTabConflict: false, error: rmErr };
      }
      const afterClear = safeTryReadRaw(STORAGE_KEY);
      if (!afterClear.ok || (afterClear.value !== null && afterClear.value !== undefined && afterClear.value !== "")) {
        return {
          success: false,
          verified: false,
          concurrentTabConflict: false,
          error: afterClear.error || new Error("Verifikasi rollback gagal: penyimpanan tidak kembali kosong.")
        };
      }
    }

    return { success: true, verified: true, concurrentTabConflict: false, error: null };
  }

  if (observedRaw === previousRaw) {
    return {
      success: true,
      verified: true,
      concurrentTabConflict: false,
      skippedWrite: true,
      error: null
    };
  }

  if (observedRaw !== null && observedRaw !== previousRaw && observedRaw !== attemptedRaw) {
    const observedRev = getPersistedRevisionFromRawStrict(observedRaw);
    const baseRev = Number.isFinite(Number(baseRevision)) ? Number(baseRevision) : 0;
    const nextRev = Number.isFinite(Number(attemptedRevision)) ? Number(attemptedRevision) : baseRev + 1;

    if (
      (writeThrew && observedRev !== null && observedRev > baseRev) ||
      (!writeThrew && observedRev !== null && observedRev >= nextRev)
    ) {
      return {
        success: false,
        verified: false,
        concurrentTabConflict: true,
        error: new Error("Rollback dibatalkan: terdeteksi perubahan lebih baru dari tab lain.")
      };
    }
  }

  try {
    adapterSetItem(STORAGE_KEY, previousRaw);
  } catch (rollbackWriteErr) {
    return {
      success: false,
      verified: false,
      concurrentTabConflict: false,
      error: rollbackWriteErr
    };
  }

  const verifyRead = safeTryReadRaw(STORAGE_KEY);
  if (!verifyRead.ok || verifyRead.value !== previousRaw) {
    return {
      success: false,
      verified: false,
      concurrentTabConflict: false,
      error:
        verifyRead.error ||
        new Error("Verifikasi baca-ulang rollback gagal: data tersimpan tidak sesuai dengan state sebelumnya.")
    };
  }

  return { success: true, verified: true, concurrentTabConflict: false, error: null };
}

function buildStaleConflictResponse(inspection, error) {
  const persisted = inspection.parsed ? normalizeState(inspection.parsed) : createInitialState();
  persisted._storageRevision = inspection.revision ?? 0;
  return Object.assign(persisted, {
    success: false,
    staleConflict: true,
    readFailureBlocked: false,
    rolledBack: false,
    rollbackVerified: false,
    rollbackConflict: false,
    rollbackError: null,
    revision: inspection.revision ?? 0,
    error
  });
}

export function saveState(state, options = {}) {
  if (workspaceDraft) {
    const revision = workspaceDraft.state._storageRevision;
    const expected = options.expectedRevision ?? state?._storageRevision;
    if (expected !== revision) {
      const error = new Error("Revisi draf penyimpanan tidak cocok.");
      workspaceDraft.failure = error;
      return { success: false, staleConflict: true, error };
    }
    const next = normalizeState({ ...state, _storageRevision: revision });
    workspaceDraft.state = next;
    workspaceDraft.changed = true;
    return { ...next, success: true, revision, error: null };
  }
  if (indexedReadModel !== undefined) {
    return { success: false, error: new Error("Penulisan memerlukan transaksi IndexedDB.") };
  }
  const forceWrite = Boolean(options && options.force);

  if (!forceWrite && state && state._storageReadOnly === true) {
    const blockedErr =
      state._storageError ||
      new Error("State hasil kegagalan pembacaan bersifat baca-saja dan tidak dapat ditulis kembali.");
    const fallback = createInitialState();
    fallback._storageRevision = null;
    fallback._storageStatus = state._storageStatus || "read_only";
    fallback._storageReadOnly = true;
    return Object.assign(fallback, {
      success: false,
      staleConflict: false,
      readFailureBlocked: true,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      revision: null,
      error: blockedErr
    });
  }

  const inspection = inspectStoredStorage();

  if (inspection.status === "storage_unavailable") {
    console.error("Penyimpanan lokal tidak dapat diakses saat menyimpan data:", inspection.error);
    const fallback = createInitialState();
    fallback._storageRevision = null;
    fallback._storageStatus = "storage_unavailable";
    fallback._storageReadOnly = true;
    return Object.assign(fallback, {
      success: false,
      staleConflict: false,
      readFailureBlocked: true,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      revision: null,
      error: inspection.error
    });
  }

  if (!forceWrite && (inspection.status === "corrupt" || inspection.status === "unsupported_version")) {
    console.error(
      `Penulisan dibatalkan karena status data lokal saat ini: ${inspection.status}`,
      inspection.error
    );
    const fallback = createInitialState();
    fallback._storageRevision = null;
    fallback._storageStatus = inspection.status;
    fallback._storageReadOnly = true;
    return Object.assign(fallback, {
      success: false,
      staleConflict: false,
      readFailureBlocked: true,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      revision: null,
      error:
        inspection.error ||
        new Error("Data lokal tidak dapat dibaca atau menggunakan versi lebih baru; penulisan ditolak.")
    });
  }

  const previousRaw = inspection.rawState;
  const hasExistingData = inspection.hasExistingData;
  const currentRevision = Number.isFinite(inspection.revision) ? inspection.revision : 0;

  if (!forceWrite) {
    const expectedRevision = options?.expectedRevision;
    if (expectedRevision !== undefined && expectedRevision !== null) {
      const expNum = parseFiniteNonNegativeRevision(expectedRevision);
      if (expNum === null || expNum !== currentRevision) {
        return buildStaleConflictResponse(
          inspection,
          new Error(
            `Konflik penyimpanan: revisi data lokal berubah (diharapkan ${expectedRevision}, aktual ${currentRevision}).`
          )
        );
      }
    }

    const candidateRevision = parseFiniteNonNegativeRevision(state?._storageRevision);
    if (hasExistingData) {
      if (candidateRevision === null) {
        return buildStaleConflictResponse(
          inspection,
          new Error(
            `Konflik penyimpanan: snapshot state tidak memiliki revisi penyimpanan yang valid untuk data existing (revisi aktual ${currentRevision}).`
          )
        );
      }
      if (currentRevision > 0 && candidateRevision === 0) {
        return buildStaleConflictResponse(
          inspection,
          new Error(
            `Konflik penyimpanan: revisi state 0 sudah usang dibandingkan data tersimpan (revisi ${currentRevision}).`
          )
        );
      }
      if (candidateRevision !== currentRevision) {
        return buildStaleConflictResponse(
          inspection,
          new Error(
            `Konflik penyimpanan: snapshot state lebih lama atau tidak cocok (revisi ${candidateRevision}) dengan data tersimpan (revisi ${currentRevision}).`
          )
        );
      }
    } else if (candidateRevision !== null && candidateRevision > 0) {
      return buildStaleConflictResponse(
        inspection,
        new Error(
          `Konflik penyimpanan: snapshot state berevisi ${candidateRevision} tidak cocok dengan penyimpanan kosong.`
        )
      );
    }
  }

  const nextRevision = currentRevision + 1;
  const nextState = normalizeState({
    ...state,
    updatedAt: new Date().toISOString(),
    _storageRevision: nextRevision
  });

  let serialized = "";
  let writeSucceeded = false;

  try {
    serialized = JSON.stringify(nextState);
    adapterSetItem(STORAGE_KEY, serialized);
    writeSucceeded = true;

    // Read-after-write verification
    const rawReadBack = adapterGetItem(STORAGE_KEY);
    if (!rawReadBack) {
      throw new Error("Penyimpanan lokal kosong setelah penulisan data.");
    }

    const parsedReadBack = JSON.parse(rawReadBack);
    const normalizedReadBack = normalizeState(parsedReadBack);
    const integrity = verifyPersistedIntegrity(nextState, normalizedReadBack);
    if (!integrity.valid) {
      throw new Error(integrity.error || "Verifikasi integritas data setelah penulisan gagal.");
    }

    normalizedReadBack._storageRevision = nextRevision;

    return Object.assign(normalizedReadBack, {
      success: true,
      staleConflict: false,
      readFailureBlocked: false,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      revision: nextRevision,
      error: null
    });
  } catch (error) {
    const rollbackRes = rollbackStorageState({
      previousRaw,
      attemptedRaw: serialized,
      writeThrew: !writeSucceeded,
      baseRevision: currentRevision,
      attemptedRevision: nextRevision
    });

    if (error.name === "QuotaExceededError" || error.code === 22) {
      console.error("Local Storage kuota penuh saat menyimpan data.", error);
    } else {
      console.error("Gagal menyimpan data ke Local Storage:", error);
    }

    let persistedFallback;
    try {
      const currentAfterRollback = safeTryReadRaw(STORAGE_KEY);
      if (currentAfterRollback.ok && currentAfterRollback.value) {
        persistedFallback = normalizeState(JSON.parse(currentAfterRollback.value));
      } else {
        persistedFallback = previousRaw ? normalizeState(JSON.parse(previousRaw)) : createInitialState();
      }
    } catch {
      persistedFallback = createInitialState();
    }

    return Object.assign(persistedFallback, {
      success: false,
      staleConflict: false,
      readFailureBlocked: false,
      rolledBack: rollbackRes.success,
      rollbackVerified: rollbackRes.verified,
      rollbackConflict: Boolean(rollbackRes.concurrentTabConflict),
      rollbackError: rollbackRes.error || null,
      revision: currentRevision,
      error
    });
  }
}

export function getSafetySnapshotKey() {
  return SAFETY_SNAPSHOT_KEY;
}

export function createSafetySnapshot(existingRaw) {
  try {
    const raw = existingRaw !== undefined ? existingRaw : adapterGetItem(STORAGE_KEY);
    const snapshotValue = raw !== null && raw !== undefined ? raw : "__EMPTY__";
    adapterSetItem(SAFETY_SNAPSHOT_KEY, snapshotValue);

    const readBack = adapterGetItem(SAFETY_SNAPSHOT_KEY);
    if (readBack !== snapshotValue) {
      return {
        success: false,
        verified: false,
        error: new Error("Verifikasi baca-ulang snapshot pengaman gagal: isi snapshot tidak cocok.")
      };
    }

    return { success: true, verified: true, snapshot: snapshotValue };
  } catch (error) {
    console.error("Gagal menyimpan snapshot pengaman:", error);
    return { success: false, verified: false, error };
  }
}

export function restoreSafetySnapshot(options = {}) {
  try {
    const snapshotRaw = adapterGetItem(SAFETY_SNAPSHOT_KEY);
    if (snapshotRaw === null || snapshotRaw === undefined) {
      return {
        success: false,
        verified: false,
        concurrentTabConflict: false,
        error: new Error("Snapshot pengaman tidak ditemukan.")
      };
    }

    const previousRaw = snapshotRaw === "__EMPTY__" ? null : snapshotRaw;

    if (options && options.fromFailedOperation) {
      const rollbackRes = rollbackStorageState({
        previousRaw,
        ...options.fromFailedOperation
      });
      if (!rollbackRes.success || !rollbackRes.verified) {
        return {
          success: false,
          verified: false,
          concurrentTabConflict: Boolean(rollbackRes.concurrentTabConflict),
          error: rollbackRes.error || new Error("Gagal memulihkan snapshot pengaman secara terverifikasi.")
        };
      }
      return {
        success: true,
        verified: true,
        concurrentTabConflict: false,
        state: previousRaw === null ? createInitialState() : JSON.parse(previousRaw)
      };
    }

    const snapshotRev = previousRaw === null ? 0 : (getPersistedRevisionFromRawStrict(previousRaw) ?? 0);
    const observedRead = safeTryReadRaw(STORAGE_KEY);
    if (!observedRead.ok) {
      return {
        success: false,
        verified: false,
        concurrentTabConflict: false,
        error: observedRead.error
      };
    }

    const observedRaw = observedRead.value;
    if (!options?.force && observedRaw !== null && observedRaw !== previousRaw) {
      const observedRev = getPersistedRevisionFromRawStrict(observedRaw);
      const isExpectedAttempt = Boolean(options?.attemptedRaw && observedRaw === options.attemptedRaw);
      if (!isExpectedAttempt && observedRev !== null && observedRev > snapshotRev) {
        return {
          success: false,
          verified: false,
          concurrentTabConflict: true,
          error: new Error(
            "Pemulihan snapshot dibatalkan karena terdeteksi perubahan lebih baru dari tab lain."
          )
        };
      }
    }

    if (snapshotRaw === "__EMPTY__") {
      if (observedRaw === null || observedRaw === undefined || observedRaw === "") {
        return {
          success: true,
          verified: true,
          concurrentTabConflict: false,
          skippedWrite: true,
          state: createInitialState()
        };
      }
      adapterRemoveItem(STORAGE_KEY);
      const afterClear = safeTryReadRaw(STORAGE_KEY);
      if (!afterClear.ok || (afterClear.value !== null && afterClear.value !== undefined && afterClear.value !== "")) {
        return {
          success: false,
          verified: false,
          concurrentTabConflict: false,
          error: afterClear.error || new Error("Verifikasi rollback gagal: penyimpanan tidak kembali kosong.")
        };
      }
      return { success: true, verified: true, concurrentTabConflict: false, state: createInitialState() };
    }

    if (observedRaw === snapshotRaw) {
      return {
        success: true,
        verified: true,
        concurrentTabConflict: false,
        skippedWrite: true,
        state: JSON.parse(snapshotRaw)
      };
    }

    adapterSetItem(STORAGE_KEY, snapshotRaw);
    const readBack = adapterGetItem(STORAGE_KEY);
    if (readBack !== snapshotRaw) {
      return {
        success: false,
        verified: false,
        concurrentTabConflict: false,
        error: new Error("Verifikasi baca-ulang rollback gagal: data tersimpan tidak sesuai dengan snapshot pengaman.")
      };
    }

    return {
      success: true,
      verified: true,
      concurrentTabConflict: false,
      state: JSON.parse(snapshotRaw)
    };
  } catch (error) {
    console.error("Gagal memulihkan snapshot pengaman:", error);
    return { success: false, verified: false, concurrentTabConflict: false, error };
  }
}

export function getSafetySnapshot() {
  try {
    const raw = adapterGetItem(SAFETY_SNAPSHOT_KEY);
    if (!raw || raw === "__EMPTY__") return null;
    return raw;
  } catch {
    return null;
  }
}

export function hasSafetySnapshot() {
  try {
    const raw = adapterGetItem(SAFETY_SNAPSHOT_KEY);
    return Boolean(raw && raw !== "__EMPTY__");
  } catch {
    return false;
  }
}

export function clearSafetySnapshot() {
  try {
    adapterRemoveItem(SAFETY_SNAPSHOT_KEY);
  } catch {}
}

export function verifyPersistedIntegrity(candidate, readBack) {
  if (!candidate || !readBack) {
    return { valid: false, error: "Data kandidat atau data tersimpan kosong." };
  }

  if (candidate.schemaVersion !== readBack.schemaVersion) {
    return {
      valid: false,
      error: `Versi skema tidak sesuai: kandidat ${candidate.schemaVersion}, tersimpan ${readBack.schemaVersion}`
    };
  }

  if (candidate.activeAcademicYearId !== readBack.activeAcademicYearId) {
    return {
      valid: false,
      error: `activeAcademicYearId tidak sesuai: kandidat ${candidate.activeAcademicYearId}, tersimpan ${readBack.activeAcademicYearId}`
    };
  }
  if (candidate.activeSemesterId !== readBack.activeSemesterId) {
    return {
      valid: false,
      error: `activeSemesterId tidak sesuai: kandidat ${candidate.activeSemesterId}, tersimpan ${readBack.activeSemesterId}`
    };
  }

  const collectionsToCheck = Object.values(COLLECTIONS);
  for (const col of collectionsToCheck) {
    const candidateList = Array.isArray(candidate[col]) ? candidate[col] : [];
    const readBackList = Array.isArray(readBack[col]) ? readBack[col] : [];

    if (candidateList.length !== readBackList.length) {
      return {
        valid: false,
        error: `Jumlah data pada koleksi ${col} tidak sesuai: kandidat ${candidateList.length}, tersimpan ${readBackList.length}`
      };
    }

    const readBackMap = new Map();
    for (let idx = 0; idx < readBackList.length; idx++) {
      const item = readBackList[idx];
      const hasId = Boolean(item && typeof item.id === "string" && item.id.trim() !== "");
      const key = hasId ? item.id : `__idx_${idx}`;
      if (hasId && readBackMap.has(key)) {
        return {
          valid: false,
          error: `Integritas identitas duplikat pada koleksi ${col} (ID: ${key}) dalam data tersimpan.`
        };
      }
      readBackMap.set(key, item);
    }

    const seenCandidateIds = new Set();
    for (let i = 0; i < candidateList.length; i++) {
      const item = candidateList[i];
      const hasId = Boolean(item && typeof item.id === "string" && item.id.trim() !== "");
      const key = hasId ? item.id : `__idx_${i}`;
      if (hasId) {
        if (seenCandidateIds.has(key)) {
          return {
            valid: false,
            error: `Integritas identitas duplikat pada koleksi ${col} (ID: ${key}) dalam data kandidat.`
          };
        }
        seenCandidateIds.add(key);
      }

      const readBackItem = readBackMap.get(key);

      if (!readBackItem) {
        return {
          valid: false,
          error: `Entitas ${key} pada koleksi ${col} tidak ditemukan dalam data tersimpan.`
        };
      }

      if (JSON.stringify(item) !== JSON.stringify(readBackItem)) {
        return {
          valid: false,
          error: `Integritas konten data pada koleksi ${col} (ID: ${key}) tidak cocok dengan data tersimpan.`
        };
      }
    }
  }

  return { valid: true };
}

export function replaceState(state) {
  if (indexedReadModel !== undefined) {
    return { success: false, error: new Error("Pemulihan memerlukan transaksi IndexedDB.") };
  }
  let previousRaw = null;
  let currentRevision = 0;
  try {
    previousRaw = adapterGetItem(STORAGE_KEY);
    currentRevision = getPersistedRevisionFromRawStrict(previousRaw) ?? 0;
  } catch (readError) {
    console.error("Pembacaan data sebelumnya gagal saat replaceState:", readError);
    return {
      success: false,
      state: null,
      readFailureBlocked: true,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      error: readError
    };
  }

  const snapshotRes = createSafetySnapshot(previousRaw);
  if (!snapshotRes.success || !snapshotRes.verified) {
    return {
      success: false,
      state: null,
      readFailureBlocked: false,
      rolledBack: false,
      rollbackVerified: false,
      rollbackConflict: false,
      rollbackError: null,
      error: snapshotRes.error || new Error("Gagal menyimpan snapshot pengaman sebelum pemulihan.")
    };
  }

  const nextRevision = currentRevision + 1;
  let nextState;
  try {
    nextState = normalizeState({
      ...state,
      _storageRevision: nextRevision
    });
    nextState._storageRevision = nextRevision;
  } catch (normError) {
    const rollbackRes = restoreSafetySnapshot({
      fromFailedOperation: {
        attemptedRaw: "",
        writeThrew: true,
        baseRevision: currentRevision,
        attemptedRevision: nextRevision
      }
    });
    return {
      success: false,
      state: null,
      readFailureBlocked: false,
      rolledBack: rollbackRes.success,
      rollbackVerified: rollbackRes.verified,
      rollbackConflict: Boolean(rollbackRes.concurrentTabConflict),
      rollbackError: rollbackRes.error || null,
      error: normError
    };
  }

  let serializedNext = "";
  let writeSucceeded = false;

  try {
    serializedNext = JSON.stringify(nextState);
    adapterSetItem(STORAGE_KEY, serializedNext);
    writeSucceeded = true;

    const rawReadBack = adapterGetItem(STORAGE_KEY);
    if (!rawReadBack) {
      throw new Error("Penyimpanan lokal kosong setelah penulisan data.");
    }

    const parsedReadBack = JSON.parse(rawReadBack);
    const normalizedReadBack = normalizeState(parsedReadBack);

    const isVerified = verifyPersistedIntegrity(nextState, normalizedReadBack);
    if (!isVerified.valid) {
      throw new Error(isVerified.error || "Verifikasi integritas data tersimpan gagal.");
    }

    normalizedReadBack._storageRevision = nextRevision;

    return {
      success: true,
      state: normalizedReadBack,
      revision: nextRevision,
      error: null
    };
  } catch (error) {
    const rollbackRes = restoreSafetySnapshot({
      fromFailedOperation: {
        attemptedRaw: serializedNext,
        writeThrew: !writeSucceeded,
        baseRevision: currentRevision,
        attemptedRevision: nextRevision
      }
    });

    if (error.name === "QuotaExceededError" || error.code === 22) {
      console.error("Local Storage kuota hampir penuh saat memulihkan data.", error);
    } else {
      console.error("Gagal memperbarui data ke Local Storage:", error);
    }

    return {
      success: false,
      state: null,
      readFailureBlocked: false,
      rolledBack: rollbackRes.success,
      rollbackVerified: rollbackRes.verified,
      rollbackConflict: Boolean(rollbackRes.concurrentTabConflict),
      rollbackError: rollbackRes.error || null,
      error
    };
  }
}

export function runSafeStartupMigration(initialLoad) {
  if (!initialLoad || initialLoad.status !== "ok" || !initialLoad.needsMigration) {
    return {
      migrated: false,
      success: true,
      state: initialLoad?.state || null,
      status: initialLoad?.status || "skipped",
      error: null
    };
  }

  const snapRes = createSafetySnapshot(initialLoad.rawState);
  if (!snapRes.success || !snapRes.verified) {
    return {
      migrated: false,
      success: false,
      status: "migration_snapshot_failed",
      rawState: initialLoad.rawState,
      rolledBack: false,
      rollbackVerified: false,
      error: snapRes.error || new Error("Gagal membuat snapshot pengaman sebelum migrasi data.")
    };
  }

  const expectedRevision = parseFiniteNonNegativeRevision(initialLoad.revision) ?? 0;
  const migratedSave = saveState(initialLoad.state, { expectedRevision });
  if (!migratedSave || migratedSave.success === false) {
    let rolledBack = Boolean(migratedSave?.rolledBack);
    let rollbackVerified = Boolean(migratedSave?.rollbackVerified);
    let rollbackConflict = Boolean(migratedSave?.rollbackConflict || migratedSave?.staleConflict);

    if (!rollbackVerified && !rollbackConflict && !migratedSave?.staleConflict) {
      const snapRestore = restoreSafetySnapshot();
      rolledBack = Boolean(snapRestore.success);
      rollbackVerified = Boolean(snapRestore.verified);
      rollbackConflict = Boolean(snapRestore.concurrentTabConflict);
    }

    return {
      migrated: false,
      success: false,
      status: "migration_failed",
      rawState: initialLoad.rawState,
      rolledBack,
      rollbackVerified,
      rollbackConflict,
      error: migratedSave?.error || new Error("Gagal menyimpan hasil migrasi skema data lokal.")
    };
  }

  return {
    migrated: true,
    success: true,
    status: "migrated",
    state: migratedSave,
    error: null
  };
}

export function getStorageKey() {
  return STORAGE_KEY;
}
