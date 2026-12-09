import { APP_SCHEMA_VERSION, COLLECTIONS, createInitialState } from "../data/schema.js";
import { createSeedData } from "../data/seed.js";

const STORAGE_KEY = "pjokTeacherAssistant.state";
const SAFETY_SNAPSHOT_KEY = "pjokTeacherAssistant.safetySnapshot";

let customStorageAdapter = null;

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
 * Storage Adapter boundary (S01 synchronous gateway readiness for future S02 IndexedDB + Outbox).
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

  // Preserve monotonic storage revision token when present
  if (Number.isFinite(Number(migrated._storageRevision)) && Number(migrated._storageRevision) >= 0) {
    nextState._storageRevision = Number(migrated._storageRevision);
  }

  return nextState;
}

function getPersistedRevisionFromRaw(rawState) {
  if (!rawState) return 0;
  try {
    const parsed = JSON.parse(rawState);
    const rev = Number(parsed?._storageRevision);
    return Number.isFinite(rev) && rev >= 0 ? rev : 0;
  } catch {
    return 0;
  }
}

export function loadStateWithStatus() {
  let rawState = null;
  try {
    rawState = adapterGetItem(STORAGE_KEY);
  } catch (error) {
    console.warn("Penyimpanan lokal tidak dapat diakses saat startup.", error);
    return {
      status: "storage_unavailable",
      state: createInitialState(),
      rawState: null,
      needsMigration: false,
      invariantConflicts: [],
      error
    };
  }

  if (!rawState) {
    return {
      status: "empty",
      state: createInitialState(),
      rawState: null,
      needsMigration: false,
      invariantConflicts: [],
      error: null
    };
  }

  try {
    const parsed = JSON.parse(rawState);
    const integrity = inspectStateIntegrity(parsed);

    if (integrity.unsupportedVersion) {
      return {
        status: "unsupported_version",
        state: createInitialState(),
        rawState,
        needsMigration: false,
        sourceVersion: integrity.sourceVersion,
        invariantConflicts: [],
        error: integrity.error
      };
    }

    if (!integrity.valid) {
      throw integrity.error || new Error("Data lokal tidak valid.");
    }

    const normalized = normalizeState(parsed);
    const hasInvariantConflicts = integrity.invariantConflicts.length > 0;

    return {
      status: hasInvariantConflicts ? "invariant_conflict" : "ok",
      state: normalized,
      rawState,
      needsMigration: integrity.needsMigration,
      sourceVersion: integrity.sourceVersion,
      invariantConflicts: integrity.invariantConflicts,
      error: hasInvariantConflicts
        ? new Error(integrity.invariantConflicts.map((c) => c.message).join(" "))
        : null
    };
  } catch (error) {
    console.warn("Data lokal tersimpan tidak dapat dibaca atau diproses saat startup.", error);
    return {
      status: "corrupt",
      state: createInitialState(),
      rawState,
      needsMigration: false,
      invariantConflicts: [],
      error
    };
  }
}

export function loadState() {
  try {
    const rawState = adapterGetItem(STORAGE_KEY);
    if (!rawState) {
      return createInitialState();
    }
    const parsed = JSON.parse(rawState);
    const normalized = normalizeState(parsed);
    if (!Number.isFinite(normalized._storageRevision)) {
      normalized._storageRevision = 0;
    }
    return normalized;
  } catch (error) {
    console.warn("Gagal membaca data lokal. State baru digunakan.", error);
    return createInitialState();
  }
}

export function saveState(state, options = {}) {
  let previousRaw = null;
  let currentRevision = 0;

  try {
    previousRaw = adapterGetItem(STORAGE_KEY);
    currentRevision = getPersistedRevisionFromRaw(previousRaw);
  } catch (accessError) {
    console.error("Penyimpanan lokal tidak dapat diakses saat menyimpan data:", accessError);
    const fallback = createInitialState();
    return Object.assign(fallback, {
      success: false,
      staleConflict: false,
      revision: 0,
      error: accessError
    });
  }

  const forceWrite = Boolean(options && options.force);
  const expectedRevision = options?.expectedRevision;
  const candidateRevision = Number.isFinite(Number(state?._storageRevision))
    ? Number(state._storageRevision)
    : null;

  if (!forceWrite) {
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== currentRevision) {
      const conflictErr = new Error(
        `Konflik penyimpanan: revisi data lokal berubah (diharapkan ${expectedRevision}, aktual ${currentRevision}).`
      );
      const persisted = loadState();
      return Object.assign(persisted, {
        success: false,
        staleConflict: true,
        revision: currentRevision,
        error: conflictErr
      });
    }

    if (candidateRevision !== null && candidateRevision > 0 && candidateRevision < currentRevision) {
      const conflictErr = new Error(
        `Konflik penyimpanan: snapshot state lebih lama (revisi ${candidateRevision}) daripada data tersimpan (revisi ${currentRevision}).`
      );
      const persisted = loadState();
      return Object.assign(persisted, {
        success: false,
        staleConflict: true,
        revision: currentRevision,
        error: conflictErr
      });
    }
  }

  const nextRevision = currentRevision + 1;
  const nextState = normalizeState({
    ...state,
    updatedAt: new Date().toISOString(),
    _storageRevision: nextRevision
  });

  try {
    const serialized = JSON.stringify(nextState);
    adapterSetItem(STORAGE_KEY, serialized);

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
      revision: nextRevision,
      error: null
    });
  } catch (error) {
    // Rollback previous raw data if write partially mutated or read-back verification failed
    if (previousRaw !== null) {
      try {
        adapterSetItem(STORAGE_KEY, previousRaw);
      } catch (rollbackError) {
        console.error("Gagal mengembalikan state sebelumnya setelah error simpan:", rollbackError);
      }
    }

    if (error.name === "QuotaExceededError" || error.code === 22) {
      console.error("Local Storage kuota penuh saat menyimpan data.", error);
    } else {
      console.error("Gagal menyimpan data ke Local Storage:", error);
    }

    let persistedFallback;
    try {
      persistedFallback = previousRaw ? normalizeState(JSON.parse(previousRaw)) : createInitialState();
    } catch {
      persistedFallback = createInitialState();
    }

    return Object.assign(persistedFallback, {
      success: false,
      staleConflict: false,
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
    const snapshotValue = raw !== null ? raw : "__EMPTY__";
    adapterSetItem(SAFETY_SNAPSHOT_KEY, snapshotValue);
    return { success: true, snapshot: snapshotValue };
  } catch (error) {
    console.error("Gagal menyimpan snapshot pengaman:", error);
    return { success: false, error };
  }
}

export function restoreSafetySnapshot() {
  try {
    const snapshotRaw = adapterGetItem(SAFETY_SNAPSHOT_KEY);
    if (snapshotRaw === null) {
      return { success: false, error: new Error("Snapshot pengaman tidak ditemukan.") };
    }
    if (snapshotRaw === "__EMPTY__") {
      adapterRemoveItem(STORAGE_KEY);
      return { success: true, state: createInitialState() };
    }
    adapterSetItem(STORAGE_KEY, snapshotRaw);
    return { success: true, state: JSON.parse(snapshotRaw) };
  } catch (error) {
    console.error("Gagal memulihkan snapshot pengaman:", error);
    return { success: false, error };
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
    readBackList.forEach((item, idx) => {
      const key = item && item.id ? String(item.id) : `__idx_${idx}`;
      readBackMap.set(key, item);
    });

    for (let i = 0; i < candidateList.length; i++) {
      const item = candidateList[i];
      const key = item && item.id ? String(item.id) : `__idx_${i}`;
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
  let previousRaw = null;
  let currentRevision = 0;
  try {
    previousRaw = adapterGetItem(STORAGE_KEY);
    currentRevision = getPersistedRevisionFromRaw(previousRaw);
  } catch {}

  const snapshotRes = createSafetySnapshot(previousRaw);
  if (!snapshotRes.success) {
    return {
      success: false,
      state: null,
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
    restoreSafetySnapshot();
    return {
      success: false,
      state: null,
      error: normError
    };
  }

  try {
    adapterSetItem(STORAGE_KEY, JSON.stringify(nextState));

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
      error: null
    };
  } catch (error) {
    restoreSafetySnapshot();

    if (previousRaw !== null) {
      try {
        adapterSetItem(STORAGE_KEY, previousRaw);
      } catch (rollbackError) {
        console.error("Gagal mengembalikan state penyimpanan lokal sebelumnya:", rollbackError);
      }
    }

    if (error.name === "QuotaExceededError" || error.code === 22) {
      console.error("Local Storage kuota hampir penuh saat memulihkan data.", error);
    } else {
      console.error("Gagal memperbarui data ke Local Storage:", error);
    }

    return {
      success: false,
      state: null,
      error
    };
  }
}

export function getStorageKey() {
  return STORAGE_KEY;
}
