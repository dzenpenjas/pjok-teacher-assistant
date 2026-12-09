import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { COLLECTIONS, createInitialState } from "../src/data/schema.js";
import { createCloudSync, projectV8Snapshot } from "../src/services/cloud-sync.js";
import {
  acknowledgeSyncMutationGroup,
  acquireWorkspaceSyncLease,
  applyRemoteMutationGroup,
  completeInitialSyncUpload,
  finalizeWorkspaceSync,
  getOutboxEntries,
  getPendingSyncMutationRequest,
  getSyncConflictRecovery,
  getWorkspaceState,
  getWorkspaceSyncMetadata,
  initializeWorkspace,
  migrateLocalStorageToIndexedDB,
  mutateWorkspace,
  persistSyncMutationRequest,
  prepareInitialSync,
  recordSyncConflict,
  recordSyncStatus,
  recordSyncWorkspaceId,
  refreshSyncConflictReview,
  releaseWorkspaceSyncLease,
  resolveInitialSyncUsingCloud,
  resolvePullSyncConflict,
  resolvePushSyncConflict
} from "../src/storage/indexed-db-storage.js";

const workspaceId = "teacher-sync-test";
const remoteWorkspaceId = "00000000-0000-4000-8000-000000000001";
let leaseSequence = 0;

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

async function prepareWorkspace(state = createInitialState()) {
  await migrateLocalStorageToIndexedDB({
    storageAdapter: { getItem: () => JSON.stringify(state) }
  });
  await initializeWorkspace(workspaceId);
}

async function withSyncLease(operation) {
  const token = `test-sync-lease-${++leaseSequence}`;
  assert.equal(await acquireWorkspaceSyncLease(workspaceId, token, Date.now() + 60_000), true);
  try {
    return await operation(token);
  } finally {
    await releaseWorkspaceSyncLease(workspaceId, token);
  }
}

function fakeCloud({
  loseNextPushResponse = false,
  loseNextUploadResponse = false,
  beforeUploadResponse,
  beforeStatusResponse,
  pushError = null
} = {}) {
  const records = new Map();
  const feed = [];
  const groups = new Map();
  const initialOperations = new Map();
  const calls = [];
  let uploaded = false;
  let statusCallCount = 0;
  let losePush = loseNextPushResponse;
  let loseUpload = loseNextUploadResponse;
  const keyOf = (collection, id) => `${collection}\u0000${id}`;
  const addChange = (groupId, index, size, collectionName, recordId, payload, revision, deleted = false) => {
    const change = {
      serverCursor: feed.length + 1,
      mutationGroupId: groupId,
      mutationIndex: index,
      mutationSize: size,
      collectionName,
      recordId,
      payload,
      serverRevision: revision,
      deletedAt: deleted ? "2026-01-01T00:00:00.000Z" : null,
      changedAt: "2026-01-01T00:00:00.000Z"
    };
    feed.push(change);
    return change;
  };
  const client = {
    async rpc(name, params) {
      calls.push({ name, params });
      if (name === "pjok_initialize_workspace") {
        return { data: { workspaceId: remoteWorkspaceId, schemaVersion: 8, serverCursor: feed.length, initialUploadRequired: !uploaded }, error: null };
      }
      if (name === "pjok_workspace_status") {
        statusCallCount++;
        if (beforeStatusResponse) await beforeStatusResponse(statusCallCount);
        return {
          data: {
            exists: true,
            workspaceId: remoteWorkspaceId,
            schemaVersion: 8,
            serverCursor: feed.length,
            recordCount: records.size,
            initialUploadRequired: !uploaded
          },
          error: null
        };
      }
      if (name === "pjok_upload_initial") {
        if (initialOperations.has(params.p_operation_id)) {
          return { data: initialOperations.get(params.p_operation_id), error: null };
        }
        if (uploaded) {
          return { data: { status: "conflict", code: "initial_upload_not_empty" }, error: null };
        }
        const snapshot = params.p_snapshot;
        const mutations = [];
        for (const collectionName of Object.values(COLLECTIONS)) {
          for (const payload of snapshot[collectionName]) {
            mutations.push({ collectionName, recordId: payload.id, payload });
          }
        }
        for (const field of ["activeAcademicYearId", "activeSemesterId"]) {
          mutations.push({ collectionName: "academicContext", recordId: field, payload: { [field]: snapshot[field] } });
        }
        const size = mutations.length;
        mutations.forEach((entry, index) => {
          records.set(keyOf(entry.collectionName, entry.recordId), { ...entry, revision: 1, deleted: false });
          addChange(params.p_operation_id, index + 1, size, entry.collectionName,
            entry.recordId, entry.payload, 1);
        });
        uploaded = true;
        if (beforeUploadResponse) await beforeUploadResponse();
        const response = {
          status: "applied",
          workspaceId: remoteWorkspaceId,
          serverCursor: feed.length,
          recordCount: records.size
        };
        initialOperations.set(params.p_operation_id, response);
        if (loseUpload) {
          loseUpload = false;
          throw new TypeError("initial upload response lost after server commit");
        }
        return {
          data: response,
          error: null
        };
      }
      if (name === "pjok_push_mutation_group") {
        if (pushError) return { data: null, error: pushError };
        if (groups.has(params.p_mutation_group_id)) return { data: groups.get(params.p_mutation_group_id), error: null };
        const mutations = params.p_mutations;
        const results = mutations.map((mutation, index) => {
          const recordKey = keyOf(mutation.collectionName, mutation.recordId);
          const current = records.get(recordKey);
          const revision = current ? current.revision + 1 : 1;
          const deleted = mutation.operation === "delete";
          const payload = mutation.payload;
          records.set(recordKey, { collectionName: mutation.collectionName, recordId: mutation.recordId, payload, revision, deleted });
          const change = addChange(params.p_mutation_group_id, index + 1, mutations.length,
            mutation.collectionName, mutation.recordId, payload, revision, deleted);
          return {
            ...change,
            deleted
          };
        });
        const response = { status: "applied", mutationGroupId: params.p_mutation_group_id, results };
        groups.set(params.p_mutation_group_id, response);
        if (losePush) {
          losePush = false;
          throw new TypeError("response lost after server commit");
        }
        return { data: response, error: null };
      }
      if (name === "pjok_pull_changes") {
        const page = feed.filter((entry) => entry.serverCursor > params.p_after_cursor)
          .slice(0, params.p_limit);
        const nextCursor = page.at(-1)?.serverCursor ?? params.p_after_cursor;
        return {
          data: {
            changes: page,
            nextCursor,
            hasMore: feed.some((entry) => entry.serverCursor > nextCursor),
            serverCursor: feed.length
          },
          error: null
        };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    }
  };
  function seedRemoteRecord(collectionName, recordId, payload) {
    uploaded = true;
    records.set(keyOf(collectionName, recordId), {
      collectionName,
      recordId,
      payload,
      revision: 1,
      deleted: false
    });
    addChange("external-seed", 1, 1, collectionName, recordId, payload, 1);
  }
  return { client, records, feed, groups, calls, seedRemoteRecord };
}

test("V8 cloud projection includes all collections and excludes runtime, credentials, and inline photos", () => {
  const state = {
    ...createInitialState(),
    _storageRevision: 42,
    currentScreen: "settings",
    [COLLECTIONS.students]: [{ id: "student-1", name: "Synthetic", photo: "data:image/png;base64,AAAA" }]
  };
  const snapshot = projectV8Snapshot(state);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "schemaVersion", "activeAcademicYearId", "activeSemesterId", ...Object.values(COLLECTIONS)
  ].sort());
  assert.ok(Object.values(COLLECTIONS).every((name) => Array.isArray(snapshot[name])));
  assert.equal(snapshot.students[0].photo, "");
  assert.equal(Object.hasOwn(snapshot, "_storageRevision"), false);
  assert.throws(() => projectV8Snapshot({
    ...state,
    students: [{ id: "student-1", auth: { refreshToken: "secret" } }]
  }), /kredensial/i);
});

test("initial upload snapshot is durable and only acknowledges mutations captured by it", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "before", name: "Synthetic A" }] }
  }), { workspaceId });
  const first = await withSyncLease((token) =>
    prepareInitialSync(workspaceId, "initial-operation-1", remoteWorkspaceId, token)
  );
  const laterSnapshot = await withSyncLease((token) =>
    prepareInitialSync(workspaceId, "ignored-retry-id", remoteWorkspaceId, token)
  );
  assert.equal(laterSnapshot.sync.initialUpload.operationId, "initial-operation-1");
  assert.deepEqual(laterSnapshot.snapshot.state, first.snapshot.state);

  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [...state.students, { id: "during-upload", name: "Synthetic B" }] }
  }), { workspaceId });
  const expectedCount = 2 + Object.values(COLLECTIONS)
    .reduce((count, name) => count + first.snapshot.state[name].length, 0);
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-operation-1", {
    status: "applied",
    workspaceId: remoteWorkspaceId,
    serverCursor: expectedCount,
    recordCount: expectedCount
  }, token));
  const pending = await getOutboxEntries(workspaceId);
  assert.deepEqual(pending.map((entry) => entry.recordId), ["during-upload"]);
  const metadata = await getWorkspaceSyncMetadata(workspaceId);
  assert.equal(metadata.baselineReady, true);
  assert.equal(metadata.serverCursor, expectedCount);
});

test("cloud group application is atomic, creates no outbox, and preserves local photo references", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: {
      ...state,
      students: [{ id: "student-1", name: "Local", photo: "data:image/png;base64,LOCAL" }]
    }
  }), { workspaceId });
  const prepared = await withSyncLease((token) =>
    prepareInitialSync(workspaceId, "initial-photo", remoteWorkspaceId, token)
  );
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-photo", {
    status: "applied",
    workspaceId: remoteWorkspaceId,
    serverCursor: 3,
    recordCount: 3
  }, token));
  const result = await withSyncLease((token) => applyRemoteMutationGroup(workspaceId, [{
    serverCursor: 4,
    mutationGroupId: "remote-update",
    mutationIndex: 1,
    mutationSize: 1,
    collectionName: "students",
    recordId: "student-1",
    payload: { id: "student-1", name: "Cloud update", photo: "" },
    serverRevision: 2,
    deletedAt: null
  }], 3, token));
  assert.equal(result.conflict, false);
  assert.equal(result.state.students[0].name, "Cloud update");
  assert.equal(result.state.students[0].photo, "data:image/png;base64,LOCAL");
  assert.deepEqual(await getOutboxEntries(workspaceId), []);
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).serverCursor, 4);
  assert.equal(prepared.snapshot.state.students[0].photo, "data:image/png;base64,LOCAL");
});

test("recreating a locally deleted cloud record emits an explicit restore operation", async () => {
  await prepareWorkspace();
  const student = { id: "restore-student", name: "Synthetic record" };
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [student] }
  }), { workspaceId });
  await withSyncLease((token) => prepareInitialSync(workspaceId, "initial-restore", remoteWorkspaceId, token));
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-restore", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 3, recordCount: 3
  }, token));
  await withSyncLease((token) => applyRemoteMutationGroup(workspaceId, [{
    serverCursor: 4,
    mutationGroupId: "remote-delete",
    mutationIndex: 1,
    mutationSize: 1,
    collectionName: "students",
    recordId: student.id,
    payload: { id: student.id, _tombstone: true },
    serverRevision: 2,
    deletedAt: "2026-01-01T00:00:00.000Z"
  }], 3, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [student] }
  }), { workspaceId });

  const [restore] = await getOutboxEntries(workspaceId);
  assert.equal(restore.operation, "restore");
  assert.equal(restore.payload.id, student.id);
  assert.equal(restore.payload._tombstone, undefined);
});

test("older pull echoes do not roll back an already acknowledged server revision", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "revision-student", name: "Baseline" }] }
  }), { workspaceId });
  await withSyncLease((token) => prepareInitialSync(workspaceId, "initial-revision-echo", remoteWorkspaceId, token));
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-revision-echo", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 3, recordCount: 3
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Newest server value" }] }
  }), { workspaceId });
  const [entry] = await getOutboxEntries(workspaceId);
  const request = {
    p_mutation_group_id: entry.mutationGroupId,
    p_mutations: [{
      operationId: entry.operationId,
      collectionName: entry.collectionName,
      recordId: entry.recordId,
      operation: entry.operation,
      expectedServerRevision: 1,
      payload: entry.payload
    }]
  };
  await withSyncLease((token) =>
    persistSyncMutationRequest(workspaceId, entry.mutationGroupId, request, token)
  );
  await withSyncLease((token) => acknowledgeSyncMutationGroup(workspaceId, entry.mutationGroupId, {
    status: "applied",
    mutationGroupId: entry.mutationGroupId,
    results: [{
      mutationGroupId: entry.mutationGroupId,
      collectionName: entry.collectionName,
      recordId: entry.recordId,
      serverRevision: 3,
      serverCursor: 5,
      mutationIndex: 1,
      mutationSize: 1,
      deleted: false
    }]
  }, token));

  const result = await withSyncLease((token) => applyRemoteMutationGroup(workspaceId, [{
    serverCursor: 4,
    mutationGroupId: "older-remote-echo",
    mutationIndex: 1,
    mutationSize: 1,
    collectionName: "students",
    recordId: entry.recordId,
    payload: { id: entry.recordId, name: "Stale server value" },
    serverRevision: 2,
    deletedAt: null
  }], 3, token));
  assert.equal(result.state.students[0].name, "Newest server value");
  assert.equal(result.sync.serverRevisions["students\u0000revision-student"].revision, 3);
  assert.equal(result.sync.serverCursor, 4);
});

test("push conflict choices preserve a recovery copy and rekey local resolutions", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "student-1", name: "Original", photo: "data:image/png;base64,LOCAL" }] }
  }), { workspaceId });
  const prepared = await withSyncLease((token) =>
    prepareInitialSync(workspaceId, "initial-conflict-test", remoteWorkspaceId, token)
  );
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-conflict-test", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 3, recordCount: 3
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Local version" }] }
  }), { workspaceId });
  const original = (await getOutboxEntries(workspaceId))[0];
  await withSyncLease((token) => recordSyncConflict(workspaceId, {
    id: original.mutationGroupId,
    kind: "push",
    operationIds: [original.operationId],
    serverVersion: [{
      collectionName: "students",
      recordId: "student-1",
      currentServerRevision: 2,
      currentPayload: { id: "student-1", name: "Cloud version", photo: "" },
      deleted: false
    }]
  }, token));

  await withSyncLease((token) => resolvePushSyncConflict(workspaceId, original.mutationGroupId, "local", token));
  const rebased = (await getOutboxEntries(workspaceId))[0];
  assert.notEqual(rebased.mutationGroupId, original.mutationGroupId);
  assert.notEqual(rebased.operationId, original.operationId);
  assert.equal(rebased.operation, "update");
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).serverRevisions["students\u0000student-1"].revision, 2);

  const metadata = await getWorkspaceSyncMetadata(workspaceId);
  const nextId = rebased.mutationGroupId;
  await withSyncLease((token) => recordSyncConflict(workspaceId, {
    id: nextId,
    kind: "push",
    operationIds: [rebased.operationId],
    serverVersion: [{
      collectionName: "students",
      recordId: "student-1",
      currentServerRevision: 3,
      currentPayload: { id: "student-1", name: "Cloud winner", photo: "" },
      deleted: false
    }]
  }, token));
  await withSyncLease((token) => resolvePushSyncConflict(workspaceId, nextId, "server", token));
  const resolvedState = await getWorkspaceState(workspaceId);
  assert.equal(resolvedState.students[0].name, "Cloud winner");
  assert.equal(resolvedState.students[0].photo, "data:image/png;base64,LOCAL");
  assert.deepEqual(await getOutboxEntries(workspaceId), []);
  assert.deepEqual((await getWorkspaceSyncMetadata(workspaceId)).conflicts, []);
  assert.ok(metadata.serverRevisions);
  assert.equal(prepared.snapshot.state.students[0].photo, "data:image/png;base64,LOCAL");
});

test("pull conflicts remain durable until an explicit local or cloud choice", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "student-1", name: "Original", photo: "data:image/png;base64,LOCAL" }] }
  }), { workspaceId });
  await withSyncLease((token) =>
    prepareInitialSync(workspaceId, "initial-pull-conflict", remoteWorkspaceId, token)
  );
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-pull-conflict", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 3, recordCount: 3
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Local version" }] }
  }), { workspaceId });
  const original = (await getOutboxEntries(workspaceId))[0];
  const conflict = await withSyncLease((token) => applyRemoteMutationGroup(workspaceId, [{
    serverCursor: 4,
    mutationGroupId: "remote-group-4",
    mutationIndex: 1,
    mutationSize: 1,
    collectionName: "students",
    recordId: "student-1",
    payload: { id: "student-1", name: "Cloud version", photo: "" },
    serverRevision: 2,
    deletedAt: null
  }], 3, token));
  assert.equal(conflict.conflict, true);
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).serverCursor, 3);

  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Latest local edit" }] }
  }), { workspaceId });
  const staleResolution = await withSyncLease((token) =>
    resolvePullSyncConflict(workspaceId, "remote-group-4", "local", token)
  );
  assert.equal(staleResolution.needsReview, true);
  assert.equal(staleResolution.state.students[0].name, "Latest local edit");
  const reviewed = await withSyncLease((token) => refreshSyncConflictReview(
    workspaceId,
    "remote-group-4",
    {
      serverChanges: [{
        serverCursor: 4,
        mutationGroupId: "remote-group-4",
        mutationIndex: 1,
        mutationSize: 1,
        collectionName: "students",
        recordId: "student-1",
        payload: { id: "student-1", name: "Cloud version", photo: "" },
        serverRevision: 2,
        deletedAt: null
      }],
      serverCursorAtDetection: 4
    },
    token
  ));
  assert.equal(reviewed.needsReview, false);
  const reviewedRecovery = await getSyncConflictRecovery(workspaceId, "remote-group-4");
  const stableReview = await withSyncLease((token) => refreshSyncConflictReview(
    workspaceId,
    "remote-group-4",
    {
      serverChanges: reviewedRecovery.serverChanges,
      serverCursorAtDetection: reviewedRecovery.serverCursorAtDetection
    },
    token
  ));
  assert.equal(stableReview.needsReview, false);

  const resolution = await withSyncLease((token) =>
    resolvePullSyncConflict(workspaceId, "remote-group-4", "local", token)
  );
  assert.equal(resolution.sync.serverCursor, 4);
  assert.equal(resolution.sync.conflicts.length, 0);
  assert.equal(resolution.state.students[0].name, "Latest local edit");
  assert.equal(resolution.state.students[0].photo, "data:image/png;base64,LOCAL");
  const rebased = (await getOutboxEntries(workspaceId))[0];
  assert.equal(rebased.operation, "update");
  assert.notEqual(rebased.mutationGroupId, original.mutationGroupId);
  assert.notEqual(rebased.operationId, original.operationId);
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).serverRevisions["students\u0000student-1"].revision, 2);
});

test("initial cloud replacement requires a stored workspace id and preserves a recovery copy", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "local-student", name: "Synthetic local" }] }
  }), { workspaceId });
  await withSyncLease((token) => recordSyncWorkspaceId(workspaceId, remoteWorkspaceId, token));
  await withSyncLease((token) => recordSyncConflict(workspaceId, {
    id: "initial-workspace-conflict",
    kind: "initial",
    remoteWorkspaceId,
    serverVersion: { recordCount: 3, serverCursor: 3 }
  }, token));
  await withSyncLease((token) => recordSyncStatus(workspaceId, "initial-conflict", null, token));

  const resolution = await withSyncLease((token) => resolveInitialSyncUsingCloud(workspaceId, undefined, token));
  assert.equal(resolution.sync.remoteWorkspaceId, remoteWorkspaceId);
  assert.equal(resolution.sync.initialSyncMode, "download");
  assert.equal(resolution.sync.baselineReady, true);
  assert.deepEqual(resolution.state.students, []);
  assert.equal(resolution.pendingCount, 0);
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).conflicts.length, 0);
});

test("initial upload requires consent and lost push response retries with stable operation IDs", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "initial-student", name: "Synthetic" }] }
  }), { workspaceId });
  const server = fakeCloud({ loseNextPushResponse: true });
  const statuses = [];
  const sync = createCloudSync({
    client: server.client,
    workspaceId,
    isActive: () => true,
    online: () => true,
    onStatus: (status) => statuses.push(status.status)
  });
  try {
    assert.equal((await sync.sync()).status, "initial-consent-required");
    assert.equal(server.calls.some((call) => call.name === "pjok_upload_initial"), false);

    await sync.consentInitialUpload();
    assert.ok(server.calls.some((call) => call.name === "pjok_upload_initial"));

    await mutateWorkspace((state) => ({
      nextState: { ...state, students: [...state.students, { id: "after-upload", name: "Synthetic B" }] }
    }), { workspaceId });
    const pending = await getOutboxEntries(workspaceId);
    const operationIds = pending.map((entry) => entry.operationId);
    assert.equal((await sync.sync()).status, "failed");
    assert.equal(sync.getStatus().pendingCount, 1);
    assert.deepEqual((await getOutboxEntries(workspaceId)).map((entry) => entry.operationId), operationIds);
    const request = await getPendingSyncMutationRequest(workspaceId, pending[0].mutationGroupId);
    assert.deepEqual(request, server.calls.find((call) => call.name === "pjok_push_mutation_group").params);

    assert.equal((await sync.sync()).status, "synced");
    const pushes = server.calls.filter((call) => call.name === "pjok_push_mutation_group");
    assert.equal(pushes.length, 2);
    assert.deepEqual(pushes[0].params, pushes[1].params);
    assert.equal(await getPendingSyncMutationRequest(workspaceId, pending[0].mutationGroupId), null);
    assert.equal((await getOutboxEntries(workspaceId)).length, 0);
    assert.equal(server.records.get("students\u0000after-upload").revision, 1);
    assert.ok(statuses.includes("initial-consent-required"));
  } finally {
    sync.dispose();
  }
});

test("initial consent is cancelled when cloud data appears before upload", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "local-student", name: "Synthetic local" }] }
  }), { workspaceId });
  const server = fakeCloud();
  const sync = createCloudSync({
    client: server.client,
    workspaceId,
    isActive: () => true,
    online: () => true
  });
  try {
    assert.equal((await sync.sync()).status, "initial-consent-required");
    server.seedRemoteRecord("students", "cloud-student", { id: "cloud-student", name: "Synthetic cloud" });
    assert.equal((await sync.consentInitialUpload()).status, "initial-conflict");
    assert.equal(server.calls.some((call) => call.name === "pjok_upload_initial"), false);
    assert.equal((await getWorkspaceState(workspaceId)).students[0].id, "local-student");
    assert.equal((await getWorkspaceSyncMetadata(workspaceId)).conflicts[0].kind, "initial");
  } finally {
    sync.dispose();
  }
});

test("empty-workspace auto-upload requires consent when local data appears before snapshot preparation", async () => {
  await prepareWorkspace();
  let inserted = false;
  const server = fakeCloud({
    beforeStatusResponse: async (count) => {
      if (count !== 2 || inserted) return;
      inserted = true;
      await mutateWorkspace((state) => ({
        nextState: { ...state, students: [{ id: "late-local-student", name: "Synthetic" }] }
      }), { workspaceId });
    }
  });
  const sync = createCloudSync({
    client: server.client,
    workspaceId,
    isActive: () => true,
    online: () => true
  });
  try {
    assert.equal((await sync.sync()).status, "initial-consent-required");
    assert.equal(inserted, true);
    assert.equal(server.calls.some((call) => call.name === "pjok_upload_initial"), false);
    assert.equal((await getWorkspaceState(workspaceId)).students[0].id, "late-local-student");
    assert.equal((await getOutboxEntries(workspaceId)).length, 1);
    assert.equal((await getWorkspaceSyncMetadata(workspaceId)).initialUpload, undefined);
  } finally {
    sync.dispose();
  }
});

test("permanent push errors stop auto-retry but allow an explicit retry", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "initial-student", name: "Synthetic" }] }
  }), { workspaceId });
  const server = fakeCloud({ pushError: { code: "23505", status: 400 } });
  const sync = createCloudSync({
    client: server.client,
    workspaceId,
    isActive: () => true,
    online: () => true
  });
  try {
    assert.equal((await sync.sync()).status, "initial-consent-required");
    await sync.consentInitialUpload();
    await mutateWorkspace((state) => ({
      nextState: { ...state, students: [...state.students, { id: "pending-student", name: "Synthetic B" }] }
    }), { workspaceId });

    assert.equal((await sync.sync()).status, "failed");
    assert.equal(sync.getStatus().retryable, false);
    const firstAttemptCount = server.calls.filter((call) => call.name === "pjok_push_mutation_group").length;
    sync.schedule(0);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
    assert.equal(server.calls.filter((call) => call.name === "pjok_push_mutation_group").length, firstAttemptCount);

    assert.equal((await sync.sync()).status, "failed");
    assert.equal(server.calls.filter((call) => call.name === "pjok_push_mutation_group").length, firstAttemptCount + 1);
    assert.equal((await getOutboxEntries(workspaceId)).length, 1);
  } finally {
    sync.dispose();
  }
});

test("offline status retains the current local pending count", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "offline-student", name: "Synthetic" }] }
  }), { workspaceId });
  const server = fakeCloud();
  const sync = createCloudSync({
    client: server.client,
    workspaceId,
    isActive: () => true,
    online: () => false
  });
  try {
    assert.equal((await sync.sync()).status, "offline");
    assert.equal(sync.getStatus().pendingCount, 1);
    assert.equal((await getOutboxEntries(workspaceId)).length, 1);
    assert.equal(server.calls.length, 0);
  } finally {
    sync.dispose();
  }
});

test("expired sync lease fences writes from the previous owner", async () => {
  await prepareWorkspace();
  const staleToken = "stale-sync-owner";
  const currentToken = "current-sync-owner";
  assert.equal(await acquireWorkspaceSyncLease(workspaceId, staleToken, Date.now() + 60_000), true);
  assert.equal(await acquireWorkspaceSyncLease(workspaceId, staleToken, Date.now() - 1), true);
  assert.equal(await acquireWorkspaceSyncLease(workspaceId, currentToken, Date.now() + 60_000), true);

  await assert.rejects(
    recordSyncStatus(workspaceId, "failed", "STALE_WORKER", staleToken),
    /Kunci sinkronisasi/
  );
  await releaseWorkspaceSyncLease(workspaceId, staleToken);
  await recordSyncStatus(workspaceId, "pending", null, currentToken);
  const accountSwitch = new AbortController();
  accountSwitch.abort(new Error("account switched"));
  await assert.rejects(
    recordSyncStatus(workspaceId, "failed", "OLD_ACCOUNT", {
      token: currentToken,
      signal: accountSwitch.signal
    }),
    /account switched/
  );
  assert.equal((await getWorkspaceSyncMetadata(workspaceId)).status, "pending");
  await releaseWorkspaceSyncLease(workspaceId, currentToken);
});

test("sync cannot finalize as synced while local mutations remain", async () => {
  await prepareWorkspace();
  await withSyncLease((token) => prepareInitialSync(workspaceId, "initial-pending-finalize", remoteWorkspaceId, token));
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-pending-finalize", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 2, recordCount: 2
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "pending-student", name: "Synthetic" }] }
  }), { workspaceId });

  await assert.rejects(
    withSyncLease((token) => finalizeWorkspaceSync(workspaceId, 2, token)),
    /mutasi tertunda/
  );
  const metadata = await getWorkspaceSyncMetadata(workspaceId);
  assert.notEqual(metadata.status, "synced");
  assert.equal(metadata.lastSyncedAt ?? null, null);
});

test("push conflict review detects later local and server edits before rebasing", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "student-1", name: "Baseline" }] }
  }), { workspaceId });
  await withSyncLease((token) => prepareInitialSync(workspaceId, "initial-push-review", remoteWorkspaceId, token));
  await withSyncLease((token) => completeInitialSyncUpload(workspaceId, "initial-push-review", {
    status: "applied", workspaceId: remoteWorkspaceId, serverCursor: 3, recordCount: 3
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Local first edit" }] }
  }), { workspaceId });
  const firstOperation = (await getOutboxEntries(workspaceId))[0];
  await withSyncLease((token) => recordSyncConflict(workspaceId, {
    id: firstOperation.mutationGroupId,
    kind: "push",
    operationIds: [firstOperation.operationId],
    serverVersion: [{
      collectionName: "students",
      recordId: "student-1",
      currentServerRevision: 2,
      currentPayload: { id: "student-1", name: "Cloud first edit" },
      deleted: false
    }]
  }, token));
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ ...state.students[0], name: "Local latest edit" }] }
  }), { workspaceId });

  const firstReview = await withSyncLease((token) =>
    resolvePushSyncConflict(workspaceId, firstOperation.mutationGroupId, "local", token)
  );
  assert.equal(firstReview.needsReview, true);
  assert.equal(firstReview.state.students[0].name, "Local latest edit");
  assert.equal((await getOutboxEntries(workspaceId)).length, 2);

  const refreshed = await withSyncLease((token) => refreshSyncConflictReview(
    workspaceId,
    firstOperation.mutationGroupId,
    {
      serverVersion: [{
        collectionName: "students",
        recordId: "student-1",
        currentServerRevision: 3,
        currentPayload: { id: "student-1", name: "Cloud latest edit" },
        deleted: false
      }],
      serverCursorAtDetection: 4
    },
    token
  ));
  assert.equal(refreshed.needsReview, true);
  const savedRecovery = await getSyncConflictRecovery(workspaceId, firstOperation.mutationGroupId);
  assert.equal(savedRecovery.serverVersion[0].currentServerRevision, 3);
  const stableReview = await withSyncLease((token) => refreshSyncConflictReview(
    workspaceId,
    firstOperation.mutationGroupId,
    {
      serverVersion: savedRecovery.serverVersion,
      serverCursorAtDetection: savedRecovery.serverCursorAtDetection
    },
    token
  ));
  assert.equal(stableReview.needsReview, false);

  const resolution = await withSyncLease((token) =>
    resolvePushSyncConflict(workspaceId, firstOperation.mutationGroupId, "local", token)
  );
  assert.equal(resolution.state.students[0].name, "Local latest edit");
  assert.equal(resolution.pendingCount, 2);
  const rewritten = await getOutboxEntries(workspaceId);
  assert.ok(rewritten.every((entry) => entry.operation === "update"));
  assert.ok(rewritten.every((entry) => entry.operationId !== firstOperation.operationId));
});

test("initial upload retry uses the same durable operation after a lost response", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "initial-student", name: "Synthetic" }] }
  }), { workspaceId });
  const server = fakeCloud({ loseNextUploadResponse: true });
  const first = createCloudSync({ client: server.client, workspaceId, isActive: () => true, online: () => true });
  try {
    assert.equal((await first.sync()).status, "initial-consent-required");
    assert.equal((await first.consentInitialUpload()).status, "failed");
  } finally {
    first.dispose();
  }
  const operationId = (await getWorkspaceSyncMetadata(workspaceId)).initialUpload.operationId;
  const second = createCloudSync({ client: server.client, workspaceId, isActive: () => true, online: () => true });
  try {
    assert.equal((await second.sync()).status, "synced");
    const uploads = server.calls.filter((call) => call.name === "pjok_upload_initial");
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0].params.p_operation_id, operationId);
    assert.equal(uploads[1].params.p_operation_id, operationId);
    assert.equal(server.feed.length, 3);
    assert.equal((await getOutboxEntries(workspaceId)).length, 0);
  } finally {
    second.dispose();
  }
});

test("local edits made during initial upload remain queued and sync afterward", async () => {
  await prepareWorkspace();
  await mutateWorkspace((state) => ({
    nextState: { ...state, students: [{ id: "before-upload", name: "Synthetic A" }] }
  }), { workspaceId });
  let editedDuringUpload = false;
  const server = fakeCloud({
    beforeUploadResponse: async () => {
      if (editedDuringUpload) return;
      editedDuringUpload = true;
      await mutateWorkspace((state) => ({
        nextState: { ...state, students: [...state.students, { id: "during-upload", name: "Synthetic B" }] }
      }), { workspaceId });
    }
  });
  const sync = createCloudSync({ client: server.client, workspaceId, isActive: () => true, online: () => true });
  try {
    assert.equal((await sync.sync()).status, "initial-consent-required");
    assert.equal((await sync.consentInitialUpload()).status, "synced");
    assert.equal(server.records.get("students\u0000before-upload").payload.name, "Synthetic A");
    assert.equal(server.records.get("students\u0000during-upload").payload.name, "Synthetic B");
    assert.equal((await getOutboxEntries(workspaceId)).length, 0);
    assert.equal((await getWorkspaceState(workspaceId)).students.length, 2);
  } finally {
    sync.dispose();
  }
});

test("a new empty device applies a full initial mutation group split across pull pages", async () => {
  await prepareWorkspace();
  const server = fakeCloud();
  const snapshot = {
    ...createInitialState(),
    students: Array.from({ length: 101 }, (_, index) => ({ id: `student-${index}`, name: `Synthetic ${index}` }))
  };
  const size = snapshot.students.length + 2;
  for (const [index, entry] of [
    ...snapshot.students.map((payload) => ({ collectionName: "students", recordId: payload.id, payload })),
    ...["activeAcademicYearId", "activeSemesterId"].map((field) => ({
      collectionName: "academicContext", recordId: field, payload: { [field]: snapshot[field] }
    }))
  ].entries()) {
    server.records.set(`${entry.collectionName}\u0000${entry.recordId}`, { ...entry, revision: 1, deleted: false });
    server.feed.push({
      serverCursor: index + 1,
      mutationGroupId: "cloud-bootstrap",
      mutationIndex: index + 1,
      mutationSize: size,
      ...entry,
      serverRevision: 1,
      deletedAt: null,
      changedAt: "2026-01-01T00:00:00.000Z"
    });
  }
  server.client.rpc = async (name, params) => {
    if (name === "pjok_initialize_workspace") {
      return { data: { workspaceId: remoteWorkspaceId, schemaVersion: 8, serverCursor: size, initialUploadRequired: false }, error: null };
    }
    if (name === "pjok_workspace_status") {
      return { data: { exists: true, workspaceId: remoteWorkspaceId, schemaVersion: 8, serverCursor: size, recordCount: size, initialUploadRequired: false }, error: null };
    }
    if (name === "pjok_pull_changes") {
      const page = server.feed.filter((entry) => entry.serverCursor > params.p_after_cursor).slice(0, params.p_limit);
      const nextCursor = page.at(-1)?.serverCursor ?? params.p_after_cursor;
      return { data: { changes: page, nextCursor, hasMore: nextCursor < size, serverCursor: size }, error: null };
    }
    throw new Error(`Unexpected RPC: ${name}`);
  };
  const deviceWorkspace = "cloud-device";
  await initializeWorkspace(deviceWorkspace);
  const sync = createCloudSync({ client: server.client, workspaceId: deviceWorkspace, isActive: () => true, online: () => true });
  try {
    assert.equal((await sync.sync()).status, "synced");
    const state = await getWorkspaceState(deviceWorkspace);
    assert.equal(state.students.length, 101);
    assert.equal((await getWorkspaceSyncMetadata(deviceWorkspace)).serverCursor, size);
    assert.deepEqual(await getOutboxEntries(deviceWorkspace), []);
  } finally {
    sync.dispose();
  }
});
