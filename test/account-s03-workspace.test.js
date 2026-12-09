import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { ACCOUNT_A, ACCOUNT_B } from "./helpers/account-fixtures.js";
import { accountWorkspaceId } from "../src/services/account-auth.js";
import { createInitialState } from "../src/data/schema.js";
import {
  decideLegacyClaim, getLegacyClaimOffer, getOutboxEntries, getWorkspaceState, initializeWorkspace,
  isLegacyWorkspaceClaimed, migrateLocalStorageToIndexedDB, mutateWorkspace, openPjokDatabase
} from "../src/storage/indexed-db-storage.js";
import { exportWorkspaceBackup, restoreWorkspaceBackup } from "../src/storage/workspace-backup.js";

const a = accountWorkspaceId(ACCOUNT_A.id);
const b = accountWorkspaceId(ACCOUNT_B.id);

async function prepare() {
  globalThis.indexedDB = new IDBFactory();
  const startingState = { ...createInitialState(), students: [{ id: "shared-record", name: "Lokal" }] };
  const raw = JSON.stringify(startingState);
  await migrateLocalStorageToIndexedDB({ storageAdapter: { getItem: () => raw } });
  await initializeWorkspace(a);
  await initializeWorkspace(b);
  await mutateWorkspace((state) => ({ nextState: { ...state, students: [...state.students, { id: "pending" }] } }));
  return raw;
}

test("claim moves the outbox once, verifies state and recovery, and retains the source", async () => {
  const raw = await prepare();
  const offer = await getLegacyClaimOffer(a);
  assert.equal(offer.counts.students, 2);
  const before = await getWorkspaceState();
  const pending = await getOutboxEntries();
  assert.deepEqual(await decideLegacyClaim(a, { claim: true, expectedRevision: offer.revision }), { claimed: true });
  assert.deepEqual(await getWorkspaceState(a), before);
  assert.deepEqual(await getWorkspaceState(), before);
  assert.deepEqual(await getOutboxEntries(a), pending.map((entry) => ({ ...entry, workspaceId: a })));
  assert.deepEqual(await getOutboxEntries(), []);
  assert.equal(await isLegacyWorkspaceClaimed(), true);
  assert.equal(await getLegacyClaimOffer(b), null);
  await assert.rejects(decideLegacyClaim(b, { claim: true, expectedRevision: offer.revision }), /akun lain/);
  assert.equal((await decideLegacyClaim(a, { claim: true, expectedRevision: offer.revision })).claimed, true);
  assert.equal((await getOutboxEntries(a)).length, 1);
  await assert.rejects(mutateWorkspace((state) => ({ nextState: state })), /pra-login/);
  const db = await openPjokDatabase();
  const baseline = await new Promise((resolve, reject) => {
    const request = db.transaction("recovery").objectStore("recovery").get(`workspace:${a}:baseline`);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  assert.equal(baseline.raw, raw);
  assert.equal(baseline.state.students.length, 1);
});

test("declining leaves the legacy workspace available, and a populated destination cannot claim", async () => {
  await prepare();
  const offer = await getLegacyClaimOffer(a);
  assert.equal((await decideLegacyClaim(a, { claim: false })).claimed, false);
  assert.equal(await getLegacyClaimOffer(a), null);
  assert.equal((await getWorkspaceState(a)).students.length, 0);
  assert.ok(await getLegacyClaimOffer(b));
  await mutateWorkspace((state) => ({ nextState: { ...state, students: [{ id: "shared-record", name: "B" }] } }), { workspaceId: b });
  assert.equal(await getLegacyClaimOffer(b), null);
  await assert.rejects(decideLegacyClaim(b, { claim: true, expectedRevision: offer.revision }), /sudah memiliki data/);
  assert.equal((await getWorkspaceState(b)).students[0].name, "B");
  assert.equal(await isLegacyWorkspaceClaimed(), false);
});

test("interruption during claim rolls back workspace, outbox and ownership together", async (t) => {
  await prepare();
  const offer = await getLegacyClaimOffer(a);
  const old = IDBObjectStore.prototype.add;
  t.after(() => { IDBObjectStore.prototype.add = old; });
  let interrupted = false;
  IDBObjectStore.prototype.add = function (value) {
    const request = old.call(this, value);
    if (value.key === "legacy-workspace-owner" && !interrupted) {
      interrupted = true;
      request.addEventListener("success", () => this.transaction.abort());
    }
    return request;
  };
  await assert.rejects(decideLegacyClaim(a, { claim: true, expectedRevision: offer.revision }));
  assert.equal(await isLegacyWorkspaceClaimed(), false);
  assert.equal((await getWorkspaceState(a)).students.length, 0);
  assert.equal((await getOutboxEntries(a)).length, 0);
  assert.equal((await getOutboxEntries()).length, 1);
  assert.equal((await decideLegacyClaim(a, { claim: true, expectedRevision: offer.revision })).claimed, true);
});

test("backup and restore select the account namespace, including matching record IDs", async () => {
  await prepare();
  await restoreWorkspaceBackup(JSON.stringify({ ...createInitialState(), students: [{ id: "shared-record", name: "A" }] }), { workspaceId: a });
  await restoreWorkspaceBackup(JSON.stringify({ ...createInitialState(), students: [{ id: "shared-record", name: "B" }] }), { workspaceId: b });
  assert.equal(JSON.parse((await exportWorkspaceBackup(a)).json).students[0].name, "A");
  assert.equal(JSON.parse((await exportWorkspaceBackup(b)).json).students[0].name, "B");
  assert.equal((await getWorkspaceState()).students[0].name, "Lokal");
  assert.ok((await getOutboxEntries(a)).every((entry) => entry.workspaceId === a));
  assert.ok((await getOutboxEntries(b)).every((entry) => entry.workspaceId === b));
});
