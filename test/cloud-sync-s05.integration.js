import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { randomUUID, webcrypto } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import { COLLECTIONS, createInitialState } from "../src/data/schema.js";
import { createCloudSync, projectV8Snapshot } from "../src/services/cloud-sync.js";
import {
  getOutboxEntries,
  getWorkspaceSyncMetadata,
  getWorkspaceState,
  initializeWorkspace,
  mutateWorkspace
} from "../src/storage/indexed-db-storage.js";

const STUDENT_COUNT = 101;
const INITIAL_RECORD_COUNT = STUDENT_COUNT + Object.keys(COLLECTIONS).length - 1;

function setting(name) {
  const value = process.env[name];
  assert.ok(value, `${name} must be provided by the disposable local Supabase workflow`);
  return value;
}

async function loadSupabaseSdk() {
  const source = await readFile(new URL("../vendor/supabase-2.120.0.js", import.meta.url), "utf8");
  const context = {
    AbortController,
    Blob,
    Buffer,
    Headers,
    Request,
    Response,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    WebSocket: globalThis.WebSocket,
    crypto: webcrypto,
    fetch: globalThis.fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  runInNewContext(source, context);
  assert.equal(typeof context.supabase?.createClient, "function", "vendored Supabase SDK must load");
  return context.supabase;
}

function createAuthenticatedClient(sdk, url, key, trace = {}) {
  let loseNextPushResponse = false;
  const client = sdk.createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const requestUrl = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (requestUrl.includes("/rpc/pjok_push_mutation_group") && body) {
          trace.pushRequests?.push(body);
        }
        if (requestUrl.includes("/rpc/pjok_pull_changes") && body) {
          trace.pullRequests?.push(body);
        }

        const response = await globalThis.fetch(input, init);
        if (requestUrl.includes("/rpc/pjok_push_mutation_group") && loseNextPushResponse) {
          loseNextPushResponse = false;
          assert.equal(response.ok, true, "lost-response case must follow a committed server response");
          await response.arrayBuffer();
          throw new TypeError("Synthetic response lost after server commit");
        }
        return response;
      }
    }
  });
  return {
    client,
    loseNextPushResponse() {
      loseNextPushResponse = true;
    }
  };
}

async function createUser(admin, suffix) {
  const email = `s05-${suffix}@example.test`;
  const password = `Synthetic-${randomUUID()}-only`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true
  });
  assert.ifError(error);
  assert.ok(data.user?.id, "local Supabase must create a synthetic test account");
  return { email, password, userId: data.user.id };
}

async function signIn(sdk, url, anonKey, account, trace) {
  const tracked = createAuthenticatedClient(sdk, url, anonKey, trace);
  const { error } = await tracked.client.auth.signInWithPassword({
    email: account.email,
    password: account.password
  });
  assert.ifError(error);
  return tracked;
}

async function createDevice(suffix, state, client, options = {}) {
  const workspaceId = `s05-e2e-${suffix}-${randomUUID()}`;
  await initializeWorkspace(workspaceId);
  if (Object.values(COLLECTIONS).some((name) => state[name].length > 0) ||
      state.activeAcademicYearId || state.activeSemesterId) {
    await mutateWorkspace(() => ({ nextState: state }), { workspaceId });
  }
  return {
    workspaceId,
    sync: createCloudSync({
      client,
      workspaceId,
      online: options.online ?? (() => true),
      onRemoteState: options.onRemoteState
    })
  };
}

function initialAccountState(prefix) {
  const state = createInitialState();
  for (const collectionName of Object.values(COLLECTIONS)) {
    state[collectionName] = collectionName === "students"
      ? Array.from({ length: STUDENT_COUNT }, (_, index) => ({
          id: `${prefix}-student-${String(index).padStart(3, "0")}`,
          label: `Synthetic student ${index}`,
          photo: index === 0 ? "data:image/png;base64,SYNTHETIC-LOCAL-ONLY" : ""
        }))
      : [{
          id: `${prefix}-${collectionName}-one`,
          label: `Synthetic ${collectionName}`
        }];
  }
  return state;
}

async function updateStudent(workspaceId, id, patch) {
  return mutateWorkspace((state) => ({
    nextState: {
      ...state,
      students: state.students.map((student) =>
        student.id === id ? { ...student, ...patch } : student
      )
    }
  }), { workspaceId });
}

async function readCloudSnapshot(client) {
  const latest = new Map();
  let cursor = 0;
  while (true) {
    const { data, error } = await client.rpc("pjok_pull_changes", {
      p_after_cursor: cursor,
      p_limit: 100
    });
    assert.ifError(error);
    assert.ok(Array.isArray(data.changes));
    for (const change of data.changes) {
      const key = `${change.collectionName}\u0000${change.recordId}`;
      if (change.deletedAt) latest.delete(key);
      else latest.set(key, change);
    }
    assert.ok(Number.isSafeInteger(data.nextCursor) && data.nextCursor >= cursor);
    cursor = data.nextCursor;
    if (!data.hasMore) break;
  }
  const state = createInitialState();
  for (const change of latest.values()) {
    if (change.collectionName === "academicContext") {
      state[change.recordId] = change.payload[change.recordId];
    } else {
      state[change.collectionName].push(change.payload);
    }
  }
  return projectV8Snapshot(state);
}

function assertSnapshotEquivalent(expected, actual, label) {
  assert.deepEqual(projectV8Snapshot(actual), expected, label);
}

test("S05 syncs two real Supabase accounts and devices against disposable S04", { timeout: 240_000 }, async () => {
  const url = setting("PJOK_SUPABASE_URL");
  const anonKey = setting("PJOK_SUPABASE_ANON_KEY");
  const serviceRoleKey = setting("PJOK_SUPABASE_SERVICE_ROLE_KEY");
  const parsedUrl = new URL(url);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(parsedUrl.hostname),
    "integration tests may only connect to a loopback Supabase URL");
  globalThis.indexedDB = new IDBFactory();

  const sdk = await loadSupabaseSdk();
  const admin = sdk.createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
  const suffix = randomUUID();
  const accounts = [];
  const clients = [];
  const devices = [];
  try {
    const accountA = await createUser(admin, `${suffix}-a`);
    accounts.push(accountA);
    const accountB = await createUser(admin, `${suffix}-b`);
    accounts.push(accountB);

    const traceA = { pushRequests: [], pullRequests: [] };
    const traceA2 = { pushRequests: [], pullRequests: [] };
    const traceB2 = { pushRequests: [], pullRequests: [] };
    const userA1 = await signIn(sdk, url, anonKey, accountA, traceA);
    const userA2 = await signIn(sdk, url, anonKey, accountA, traceA2);
    const userB1 = await signIn(sdk, url, anonKey, accountB, {});
    const userB2 = await signIn(sdk, url, anonKey, accountB, traceB2);
    clients.push(userA1, userA2, userB1, userB2);

    const stateA = initialAccountState(`${suffix}-a`);
    const deviceA = await createDevice("a1", stateA, userA1.client);
    devices.push(deviceA);
    assert.equal((await deviceA.sync.sync()).status, "initial-consent-required");
    assert.equal((await deviceA.sync.consentInitialUpload()).status, "synced");
    const accountACloud = await readCloudSnapshot(userA1.client);
    assert.equal(Object.values(COLLECTIONS).reduce(
      (total, name) => total + accountACloud[name].length, 0
    ), INITIAL_RECORD_COUNT, "initial upload must contain all 18 V8 collections");

    const stateA2 = createInitialState();
    let deviceA2Online = true;
    const deviceA2 = await createDevice("a2", stateA2, userA2.client, {
      online: () => deviceA2Online
    });
    devices.push(deviceA2);
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    const pages = traceA2.pullRequests.filter((request) => request.p_limit === 100);
    assert.ok(pages.some((request) => request.p_after_cursor === 0));
    assert.ok(pages.some((request) => request.p_after_cursor === 100),
      "the initial mutation group must be pulled across the real page boundary");

    const studentIds = stateA.students.map((student) => student.id);
    const originalRestoreRecord = stateA.students[6];
    await updateStudent(deviceA.workspaceId, studentIds[1], { label: "Update from device A" });
    assert.equal((await deviceA.sync.sync()).status, "synced");
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await getWorkspaceState(deviceA2.workspaceId)).students[1].label, "Update from device A");

    await updateStudent(deviceA2.workspaceId, studentIds[2], { label: "Update from device A2" });
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await deviceA.sync.sync()).status, "synced");

    const localPhoto = "data:image/png;base64,DEVICE-A2-PRIVATE";
    await updateStudent(deviceA2.workspaceId, studentIds[0], { photo: localPhoto });
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await getWorkspaceState(deviceA2.workspaceId)).students[0].photo, localPhoto);
    assert.equal((await readCloudSnapshot(userA1.client)).students[0].photo, "",
      "base64 photos must never be uploaded");
    assert.equal((await deviceA.sync.sync()).status, "synced");
    assert.equal((await getWorkspaceState(deviceA.workspaceId)).students[0].photo,
      "data:image/png;base64,SYNTHETIC-LOCAL-ONLY",
      "cloud application must preserve a device's local photo reference");

    const offlineStudentId = studentIds[3];
      deviceA2Online = false;
    await updateStudent(deviceA2.workspaceId, offlineStudentId, { label: "Offline local save" });
      assert.equal((await getOutboxEntries(deviceA2.workspaceId)).length, 1);
    assert.equal((await deviceA2.sync.sync()).status, "offline");
    assert.equal(deviceA2.sync.getStatus().pendingCount, 1);
      assert.equal((await getOutboxEntries(deviceA2.workspaceId)).length, 1);
    deviceA2Online = true;
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await deviceA.sync.sync()).status, "synced");

    const lostResponseStudentId = studentIds[4];
    await updateStudent(deviceA.workspaceId, lostResponseStudentId, { label: "Commit response lost" });
    const lostGroupId = traceA.pushRequests.length;
    userA1.loseNextPushResponse();
    assert.notEqual((await deviceA.sync.sync()).status, "synced");
    assert.equal(deviceA.sync.getStatus().pendingCount, 1,
      "outbox entries must remain until acknowledgement is durably stored");
    assert.equal((await deviceA.sync.sync()).status, "synced");
    const retryRequests = traceA.pushRequests.slice(lostGroupId);
    assert.equal(retryRequests.length, 2, "one real push and one idempotent retry are expected");
    assert.deepEqual(retryRequests[1], retryRequests[0],
      "retry must reuse the persisted request including operation and group IDs");
    deviceA.sync.dispose();
    deviceA.sync = createCloudSync({ client: userA1.client, workspaceId: deviceA.workspaceId });

    const conflictStudentId = studentIds[5];
    await updateStudent(deviceA.workspaceId, conflictStudentId, { label: "Device A conflict winner" });
    assert.equal((await deviceA.sync.sync()).status, "synced");
    await updateStudent(deviceA2.workspaceId, conflictStudentId, { label: "Device A2 reviewed choice" });
    assert.equal((await deviceA2.sync.sync()).status, "conflict");
    const metadata = await getWorkspaceSyncMetadata(deviceA2.workspaceId);
    const conflict = metadata.conflicts.find((item) => item.kind === "push");
    assert.ok(conflict, "stale concurrent update must be surfaced as a conflict");
    assert.equal((await deviceA2.sync.resolveConflict(conflict.id, "local")).status, "synced");
    assert.equal((await deviceA.sync.sync()).status, "synced");
    assert.equal((await getWorkspaceState(deviceA.workspaceId)).students[5].label, "Device A2 reviewed choice");

    const deletedRecord = (await getWorkspaceState(deviceA2.workspaceId)).students
      .find((student) => student.id === originalRestoreRecord.id);
    await mutateWorkspace((state) => ({
      nextState: { ...state, students: state.students.filter((student) => student.id !== deletedRecord.id) }
    }), { workspaceId: deviceA2.workspaceId });
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await deviceA.sync.sync()).status, "synced");
    await mutateWorkspace((state) => ({
      nextState: { ...state, students: [...state.students, originalRestoreRecord] }
    }), { workspaceId: deviceA2.workspaceId });
    assert.equal((await getOutboxEntries(deviceA2.workspaceId))[0].operation, "restore");
    assert.equal((await deviceA2.sync.sync()).status, "synced");
    assert.equal((await deviceA.sync.sync()).status, "synced");

    const stateB = createInitialState();
    stateB.students = [{ id: `${suffix}-b-private-student`, label: "Account B only", photo: "" }];
    const deviceB = await createDevice("b1", stateB, userB1.client);
    devices.push(deviceB);
    assert.equal((await deviceB.sync.sync()).status, "initial-consent-required");
    assert.equal((await deviceB.sync.consentInitialUpload()).status, "synced");
    const deviceB2 = await createDevice("b2", createInitialState(), userB2.client);
    devices.push(deviceB2);
    assert.equal((await deviceB2.sync.sync()).status, "synced");
    const finalCloudA = await readCloudSnapshot(userA1.client);
    const cloudB = await readCloudSnapshot(userB1.client);
    assert.deepEqual(cloudB.students.map((student) => student.id), [`${suffix}-b-private-student`]);
    assert.ok(finalCloudA.students.some((student) => student.id === studentIds[0]));
    assert.ok(finalCloudA.students.every((student) => !student.id.includes("-b-private-student")));
    const finalA1 = await getWorkspaceState(deviceA.workspaceId);
    const finalA2 = await getWorkspaceState(deviceA2.workspaceId);
    const finalB1 = await getWorkspaceState(deviceB.workspaceId);
    const finalB2 = await getWorkspaceState(deviceB2.workspaceId);
    assertSnapshotEquivalent(finalCloudA, finalA1, "device A1 must equal the final account A cloud state");
    assertSnapshotEquivalent(finalCloudA, finalA2, "device A2 must equal the final account A cloud state");
    assertSnapshotEquivalent(cloudB, finalB1, "device B1 must equal the final account B cloud state");
    assertSnapshotEquivalent(cloudB, finalB2, "device B2 must equal the final account B cloud state");
    for (const name of Object.values(COLLECTIONS)) {
      assert.ok(finalCloudA[name].length > 0, `final cloud snapshot must retain collection ${name}`);
    }
    assert.equal(finalA1.students.length, finalA2.students.length);
  } finally {
    for (const device of devices) device.sync.dispose();
    for (const tracked of clients) {
      await tracked.client.auth.signOut().catch(() => {});
    }
    for (const account of accounts) {
      await admin.auth.admin.deleteUser(account.userId).catch(() => {});
    }
    await admin.auth.signOut().catch(() => {});
  }
});
