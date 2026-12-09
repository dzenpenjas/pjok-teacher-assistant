import { COLLECTIONS } from "../data/schema.js";

export const SUBSTANTIAL_COLLECTION_NAMES = Object.freeze(Object.values(COLLECTIONS).sort());

const IGNORED_RECORD_KEYS = new Set(["updatedAt"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Produces a deterministic representation for structural comparison.
 * Strips non-substantive fields (like `updatedAt`) when requested.
 */
export function canonicalizeValue(value, { stripUpdatedAt = true, isRootRecord = false } = {}) {
  if (value === null || value === undefined) {
    return value === undefined ? undefined : null;
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      canonicalizeValue(item, { stripUpdatedAt, isRootRecord: false })
    );
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (isPlainObject(value)) {
    const sorted = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (stripUpdatedAt && isRootRecord && IGNORED_RECORD_KEYS.has(key)) {
        continue;
      }
      const prop = value[key];
      if (prop === undefined) continue;
      sorted[key] = canonicalizeValue(prop, { stripUpdatedAt, isRootRecord: false });
    }
    return sorted;
  }

  return value;
}

export function normalizeRecordForDiff(record) {
  if (!isPlainObject(record)) return record;
  return canonicalizeValue(record, { stripUpdatedAt: true, isRootRecord: true });
}

export function areRecordsSubstantivelyEqual(prevRecord, nextRecord) {
  if (prevRecord === nextRecord) return true;
  if (!prevRecord || !nextRecord) return false;
  return (
    JSON.stringify(normalizeRecordForDiff(prevRecord)) ===
    JSON.stringify(normalizeRecordForDiff(nextRecord))
  );
}

function getChangedRecordFields(prevRecord, nextRecord) {
  const prevNorm = normalizeRecordForDiff(prevRecord) || {};
  const nextNorm = normalizeRecordForDiff(nextRecord) || {};
  const allKeys = new Set([...Object.keys(prevNorm), ...Object.keys(nextNorm)]);
  const changed = [];

  for (const key of allKeys) {
    if (JSON.stringify(prevNorm[key]) !== JSON.stringify(nextNorm[key])) {
      changed.push(key);
    }
  }
  return changed.sort();
}

function indexCollectionById(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;

  list.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const key = item.id !== undefined && item.id !== null && String(item.id).trim() !== ""
      ? String(item.id)
      : `__anon_${index}`;
    map.set(key, item);
  });

  return map;
}

/**
 * Compares a single collection keyed by record ID (order-independent).
 */
export function diffCollectionById(prevList = [], nextList = []) {
  const prevMap = indexCollectionById(prevList);
  const nextMap = indexCollectionById(nextList);

  const created = [];
  const updated = [];
  const deleted = [];
  let unchangedCount = 0;

  for (const [id, nextRecord] of nextMap.entries()) {
    if (!prevMap.has(id)) {
      created.push({ id, record: nextRecord });
    } else {
      const prevRecord = prevMap.get(id);
      if (areRecordsSubstantivelyEqual(prevRecord, nextRecord)) {
        unchangedCount += 1;
      } else {
        updated.push({
          id,
          before: prevRecord,
          after: nextRecord,
          changedFields: getChangedRecordFields(prevRecord, nextRecord)
        });
      }
    }
  }

  for (const [id, prevRecord] of prevMap.entries()) {
    if (!nextMap.has(id)) {
      deleted.push({ id, record: prevRecord });
    }
  }

  return {
    created,
    updated,
    deleted,
    unchangedCount,
    hasChanges: created.length > 0 || updated.length > 0 || deleted.length > 0
  };
}

/**
 * Builds deterministic canonical payload of substantial business state across all 18 collections
 * plus active academic year and semester identity, independent of array ordering and non-substantive UI/timestamp fields.
 */
export function extractCanonicalSubstantialState(state) {
  if (!isPlainObject(state)) return {};

  const substantial = {};
  for (const col of SUBSTANTIAL_COLLECTION_NAMES) {
    const map = indexCollectionById(state[col]);
    const sortedEntries = [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, record]) => normalizeRecordForDiff(record));
    substantial[col] = sortedEntries;
  }

  substantial.activeAcademicYearId = state.activeAcademicYearId || null;
  substantial.activeSemesterId = state.activeSemesterId || null;

  return substantial;
}

export function getCanonicalSubstantialSignature(state) {
  return JSON.stringify(extractCanonicalSubstantialState(state));
}

/**
 * Record-level substantive change detection across all 18 collections and active academic context.
 * Strictly ignores UI navigation (currentScreen), root/record updatedAt without content changes,
 * activeSessionId pointer, and transient UI state. Never sends data off-device.
 */
export function detectSubstantialChanges(prevState, nextState) {
  const safePrev = isPlainObject(prevState) ? prevState : {};
  const safeNext = isPlainObject(nextState) ? nextState : {};

  const collections = {};
  const changedCollections = [];

  let totalCreated = 0;
  let totalUpdated = 0;
  let totalDeleted = 0;

  for (const col of SUBSTANTIAL_COLLECTION_NAMES) {
    const diff = diffCollectionById(safePrev[col], safeNext[col]);
    collections[col] = diff;
    if (diff.hasChanges) {
      changedCollections.push(col);
      totalCreated += diff.created.length;
      totalUpdated += diff.updated.length;
      totalDeleted += diff.deleted.length;
    }
  }

  const prevYearId = safePrev.activeAcademicYearId || null;
  const nextYearId = safeNext.activeAcademicYearId || null;
  const prevSemId = safePrev.activeSemesterId || null;
  const nextSemId = safeNext.activeSemesterId || null;

  const academicYearChanged = prevYearId !== nextYearId;
  const semesterChanged = prevSemId !== nextSemId;

  const hasChanges =
    changedCollections.length > 0 || academicYearChanged || semesterChanged;

  return {
    hasChanges,
    changedCollections,
    contextChanges: {
      activeAcademicYearId: {
        changed: academicYearChanged,
        before: prevYearId,
        after: nextYearId
      },
      activeSemesterId: {
        changed: semesterChanged,
        before: prevSemId,
        after: nextSemId
      }
    },
    collections,
    summary: {
      totalCreated,
      totalUpdated,
      totalDeleted,
      totalAffectedRecords: totalCreated + totalUpdated + totalDeleted,
      collectionsAffectedCount: changedCollections.length
    }
  };
}

/**
 * Summarizes cascade deletions across collections (useful for S02 tombstone generation).
 */
export function summarizeDeletedTombstones(prevState, nextState) {
  const diff = detectSubstantialChanges(prevState, nextState);
  const tombstones = [];

  for (const col of diff.changedCollections) {
    for (const del of diff.collections[col].deleted) {
      tombstones.push({
        collection: col,
        recordId: del.id,
        record: del.record
      });
    }
  }

  return tombstones;
}
