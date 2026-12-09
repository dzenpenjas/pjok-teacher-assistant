import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { IDBFactory } from "fake-indexeddb";
import { createInitialState } from "../src/data/schema.js";
import { accountWorkspaceId } from "../src/services/account-auth.js";
import { getOutboxEntries, getWorkspaceState, initializeWorkspace, migrateLocalStorageToIndexedDB, mutateWorkspace } from "../src/storage/indexed-db-storage.js";
import { ACCOUNT_A, ACCOUNT_B } from "./helpers/account-fixtures.js";
import { installReportTestEnvironment, ReportTestElement } from "./helpers/report-test-environment.js";

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Account transition did not finish");
}

test("browser account switching clears the screen, aborts stale AI actions, and keeps workspaces isolated", async (t) => {
  const environment = installReportTestEnvironment(createInitialState());
  const root = new ReportTestElement("div");
  document.defaultView = window;
  document.querySelector = (selector) => selector === "#app" ? root : document.body.querySelector(selector);
  window.location = { href: "https://example.test/project/" };
  window.setInterval = () => {};
  globalThis.indexedDB = new IDBFactory();
  await migrateLocalStorageToIndexedDB({ storageAdapter: environment.storage });
  let signedIn = null;
  const auth = {
    onAuthStateChange() {},
    async getUser() { return { data: { user: signedIn } }; },
    async signInWithPassword({ email }) {
      signedIn = [ACCOUNT_A, ACCOUNT_B].find((user) => user.email === email);
      return { data: { user: signedIn, session: { user: signedIn } } };
    },
    async signOut() { signedIn = null; return {}; }
  };
  globalThis.supabase = {
    createClient: () => ({
      auth,
      async rpc(name) {
        return {
          data: name === "pjok_initialize_workspace"
            ? {
                workspaceId: "00000000-0000-4000-8000-000000000001",
                schemaVersion: 8,
                serverCursor: 0,
                initialUploadRequired: true
              }
            : {
                exists: true,
                workspaceId: "00000000-0000-4000-8000-000000000001",
                schemaVersion: 8,
                serverCursor: 0,
                recordCount: 0,
                initialUploadRequired: true
              },
          error: null
        };
      }
    })
  };
  const configUrl = new URL("../src/config/supabase.js", import.meta.url).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url !== configUrl) return nextLoad(url, context);
      return {
        shortCircuit: true, format: "module",
        source: 'export const supabaseConfig = { url: "https://fixture.supabase.co", publishableKey: "sb_publishable_fixture" };'
      };
    }
  });
  t.after(() => hooks.deregister());
  for (const [account, name] of [[ACCOUNT_A, "Karakter A"], [ACCOUNT_B, "Karakter B"]]) {
    const workspaceId = accountWorkspaceId(account.id);
    await initializeWorkspace(workspaceId);
    await mutateWorkspace((state) => ({ nextState: {
      ...state,
      classes: [{ id: "same-class", name: "Kelas" }],
      students: [{ id: "same-student", name, classId: "same-class" }]
    } }), { workspaceId });
  }

  const app = await import("../src/app.js");
  await app.storageInitialization;
  function drawProbe() {
    app.renderApp({
      root,
      renderScreenFn: (state) => new ReportTestElement("main", state.students[0]?.name),
      createNavigationFn: () => new ReportTestElement("nav")
    });
    return root.textContent;
  }
  async function login(account) {
    const form = root.querySelector("form");
    assert.ok(form);
    const [emailInput, passwordInput] = form.querySelectorAll("input");
    emailInput.value = account.email;
    passwordInput.value = "synthetic-fixture";
    const pending = form.listeners.submit[0]({ preventDefault() {} });
    assert.doesNotMatch(drawProbe(), /Karakter [AB]/);
    await pending;
    await until(() => Boolean(app.actions.logout));
  }
  assert.doesNotMatch(drawProbe(), /Karakter [AB]/);
  await login(ACCOUNT_A);
  assert.match(drawProbe(), /Karakter A/);
  const old = app.actions;
  assert.equal((await old.saveStudentReport({ studentId: "same-student", classId: "same-class", note: "Draft A" })).success, true);
  const logout = old.logout();
  assert.doesNotMatch(drawProbe(), /Karakter A/);
  assert.equal(old.workspaceSignal.aborted, true);
  await logout;
  await login(ACCOUNT_B);
  assert.match(drawProbe(), /Karakter B/);
  const late = await old.saveStudentReport({ studentId: "same-student", classId: "same-class", note: "stale" });
  assert.equal(late.success, false);
  assert.equal(late.cancelled, true);
  assert.equal((await old.exportData()).success, false);
  const bWorkspace = await getWorkspaceState(accountWorkspaceId(ACCOUNT_B.id));
  assert.deepEqual(bWorkspace.studentReports, []);
  const aWorkspace = await getWorkspaceState(accountWorkspaceId(ACCOUNT_A.id));
  assert.equal(aWorkspace.studentReports[0].note, "Draft A");
  assert.ok((await getOutboxEntries(accountWorkspaceId(ACCOUNT_A.id))).some((entry) => entry.collectionName === "studentReports"));
});
