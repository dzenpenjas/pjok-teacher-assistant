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

export class RecordIdentityError extends Error {
  constructor(message, { collection = null, side = null, issues = [] } = {}) {
    super(message);
    this.name = "RecordIdentityError";
    this.collection = collection;
    this.side = side;
    this.issues = issues;
  }
}

/**
 * Validates every record in a collection BEFORE building a Map or delta.
 * Detects non-object records, missing/non-string/blank IDs, and duplicate IDs
 * without silently dropping or overwriting any record.
 */
export function validateCollectionRecordIdentities(list, collectionName = "collection", side = "state") {
  if (list === undefined || list === null) {
    return { valid: true, issues: [], count: 0 };
  }

  if (!Array.isArray(list)) {
    return {
      valid: false,
      issues: [
        {
          type: "invalid_collection",
          collection: collectionName,
          side,
          index: -1,
          message: `Koleksi ${collectionName} (${side}) harus berupa array.`
        }
      ],
      count: 0
    };
  }

  const issues = [];
  const seenIds = new Map();

  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    if (!isPlainObject(item)) {
      issues.push({
        type: "invalid_record",
        collection: collectionName,
        side,
        index,
        message: `Record tidak valid (bukan objek) pada koleksi ${collectionName} (${side}) indeks ${index}.`
      });
      continue;
    }

    if (typeof item.id !== "string" || item.id.trim() === "") {
      issues.push({
        type: "invalid_id",
        collection: collectionName,
        side,
        index,
        id: item.id,
        message: `Record pada koleksi ${collectionName} (${side}) indeks ${index} tidak memiliki ID string yang valid.`
      });
      continue;
    }

    if (seenIds.has(item.id)) {
      issues.push({
        type: "duplicate_id",
        collection: collectionName,
        side,
        index,
        id: item.id,
        firstIndex: seenIds.get(item.id),
        message: `ID duplikat "${item.id}" terdeteksi pada koleksi ${collectionName} (${side}) di indeks ${seenIds.get(item.id)} dan ${index}.`
      });
      continue;
    }

    seenIds.set(item.id, index);
  }

  return {
    valid: issues.length === 0,
    issues,
    count: list.length
  };
}

export function validateStateRecordIdentities(state, side = "state") {
  if (!isPlainObject(state)) {
    return { valid: true, issues: [] };
  }
  const allIssues = [];
  for (const col of SUBSTANTIAL_COLLECTION_NAMES) {
    const check = validateCollectionRecordIdentities(state[col], col, side);
    if (!check.valid) {
      allIssues.push(...check.issues);
    }
  }
  return {
    valid: allIssues.length === 0,
    issues: allIssues
  };
}

function indexCollectionById(list, collectionName = "collection", side = "state") {
  const check = validateCollectionRecordIdentities(list, collectionName, side);
  if (!check.valid) {
    throw new RecordIdentityError(check.issues[0].message, {
      collection: collectionName,
      side,
      issues: check.issues
    });
  }

  const map = new Map();
  if (!Array.isArray(list)) return map;

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    map.set(item.id, item);
  }

  return map;
}

/**
 * Compares a single collection keyed by record ID (order-independent).
 * Halts immediately with RecordIdentityError if duplicate or invalid record IDs are detected.
 */
export function diffCollectionById(prevList = [], nextList = [], options = {}) {
  const collectionName = options?.collectionName || "collection";
  const prevCheck = validateCollectionRecordIdentities(prevList, collectionName, "prev");
  const nextCheck = validateCollectionRecordIdentities(nextList, collectionName, "next");
  const combinedIssues = [...prevCheck.issues, ...nextCheck.issues];
  if (combinedIssues.length > 0) {
    throw new RecordIdentityError(combinedIssues[0].message, {
      collection: collectionName,
      side: combinedIssues[0].side,
      issues: combinedIssues
    });
  }

  const prevMap = indexCollectionById(prevList, collectionName, "prev");
  const nextMap = indexCollectionById(nextList, collectionName, "next");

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

  const identityCheck = validateStateRecordIdentities(state, "state");
  if (!identityCheck.valid) {
    const first = identityCheck.issues[0];
    throw new RecordIdentityError(first.message, {
      collection: first.collection,
      side: first.side,
      issues: identityCheck.issues
    });
  }

  const substantial = {};
  for (const col of SUBSTANTIAL_COLLECTION_NAMES) {
    const map = indexCollectionById(state[col], col, "state");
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
 * Halts delta formation if any collection has duplicate or invalid record IDs.
 */
export function detectSubstantialChanges(prevState, nextState) {
  const safePrev = isPlainObject(prevState) ? prevState : {};
  const safeNext = isPlainObject(nextState) ? nextState : {};

  const prevIdentityCheck = validateStateRecordIdentities(safePrev, "prev");
  const nextIdentityCheck = validateStateRecordIdentities(safeNext, "next");
  const combinedIssues = [...prevIdentityCheck.issues, ...nextIdentityCheck.issues];
  if (combinedIssues.length > 0) {
    const first = combinedIssues[0];
    throw new RecordIdentityError(first.message, {
      collection: first.collection,
      side: first.side,
      issues: combinedIssues
    });
  }

  const collections = {};
  const changedCollections = [];

  let totalCreated = 0;
  let totalUpdated = 0;
  let totalDeleted = 0;

  for (const col of SUBSTANTIAL_COLLECTION_NAMES) {
    const diff = diffCollectionById(safePrev[col], safeNext[col], { collectionName: col });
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
