import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import * as xlsxModule from "xlsx";
import { IDBFactory } from "fake-indexeddb";
import { createInitialState, SCREENS } from "../src/data/schema.js";
import { accountWorkspaceId } from "../src/services/account-auth.js";
import { getWorkspaceState, initializeWorkspace, migrateLocalStorageToIndexedDB, mutateWorkspace } from "../src/storage/indexed-db-storage.js";
import { canonicalAssessmentPackageToWorkbook } from "../src/services/assessment-xlsx-adapter.js";
import { ACCOUNT_A, ACCOUNT_B } from "./helpers/account-fixtures.js";
import { installReportTestEnvironment, ReportTestElement } from "./helpers/report-test-environment.js";

globalThis.XLSX = xlsxModule.read ? xlsxModule : xlsxModule.default || xlsxModule;

class AsyncMockFileReader {
  constructor() {
    this.result = null;
    this.onload = null;
    this.onerror = null;
    this._aborted = false;
  }

  abort() {
    this._aborted = true;
  }

  readAsArrayBuffer(file) {
    setTimeout(() => {
      if (this._aborted) return;
      if (file._failRead) {
        this.onerror?.({ target: this });
        return;
      }
      this.result = file._buffer;
      this.onload?.({ target: { result: this.result } });
    }, file._delayMs ?? 15);
  }

  readAsText(file) {
    setTimeout(() => {
      if (this._aborted) return;
      if (file._failRead) {
        this.onerror?.({ target: this });
        return;
      }
      this.result = file._text;
      this.onload?.({ target: { result: this.result } });
    }, file._delayMs ?? 15);
  }
}

function buildSampleWorkbookBuffer({
  externalCode = "PJOK-XLSX-01",
  name = "Passing Bola Basket",
  sourceVersion = "1.0"
} = {}) {
  const XLSX = globalThis.XLSX;
  const wb = canonicalAssessmentPackageToWorkbook({
    format: "pjok-assessment-package",
    formatVersion: 1,
    source: { name: "Korwil Test" },
    assessments: [
      {
        externalCode,
        sourceVersion,
        name,
        recommendedGrade: 5,
        purpose: "formative",
        assessmentType: "practice",
        category: "keterampilan",
        materials: ["Bola Basket"],
        instructions: "Lakukan chest pass berpasangan.",
        rubricScale: 3,
        items: [
          {
            number: 1,
            prompt: "Teknik tolakan dua tangan",
            rubricScale: 3,
            rubricLevels: [
              { level: 1, label: "Perlu Bimbingan", desc: "Dorongan kurang tepat" },
              { level: 2, label: "Cukup", desc: "Dorongan cukup lurus" },
              { level: 3, label: "Baik", desc: "Dorongan sangat akurat" }
            ]
          }
        ]
      }
    ]
  });
  return XLSX.write(wb, { type: "array", bookType: "xlsx" });
}

async function until(predicate, message = "Condition not met in time") {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(message);
}

test("Assessment import modal lifecycle survives sync renderApp(), preserves FileReader preview, prevents duplicates, handles errors, and isolates workspaces", async (t) => {
  const environment = installReportTestEnvironment(createInitialState());
  const root = new ReportTestElement("div");
  root.id = "app";
  const docListeners = new Map();
  let removedFromBodyCount = 0;

  // Instrument document.body removeChild to mimic MutationObserver watching unexpected detachments
  const origRemoveChild = document.body.removeChild.bind(document.body);
  document.body.removeChild = (child) => {
    if (child?.className?.includes("assessment-import-modal-backdrop")) {
      removedFromBodyCount++;
    }
    return origRemoveChild(child);
  };

  document.defaultView = window;
  document.querySelector = (selector) => (selector === "#app" ? root : document.body.querySelector(selector));
  document.querySelectorAll = (selector) => document.body.querySelectorAll(selector);
  document.addEventListener = (type, cb) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(cb);
  };
  document.removeEventListener = (type, cb) => {
    docListeners.get(type)?.delete(cb);
  };

  const winListeners = new Map();
  window.location = { href: "https://example.test/project/" };
  window.history = { state: null, pushState: () => {}, back: () => {} };
  window.setInterval = () => 1;
  window.addEventListener = (type, cb) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(cb);
  };
  window.removeEventListener = (type, cb) => {
    winListeners.get(type)?.delete(cb);
  };
  globalThis.FileReader = AsyncMockFileReader;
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

  let remoteChangesToSend = [];
  globalThis.supabase = {
    createClient: () => ({
      auth,
      async rpc(name) {
        if (name === "pjok_initialize_workspace") {
          return {
            data: {
              workspaceId: "00000000-0000-4000-8000-000000000001",
              schemaVersion: 8,
              serverCursor: 0,
              initialUploadRequired: true
            },
            error: null
          };
        }
        if (name === "pjok_pull_changes") {
          const changes = remoteChangesToSend;
          remoteChangesToSend = [];
          return { data: { changes, serverCursor: changes.length, hasMore: false }, error: null };
        }
        return {
          data: {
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
        shortCircuit: true,
        format: "module",
        source: 'export const supabaseConfig = { url: "https://fixture.supabase.co", publishableKey: "sb_publishable_fixture" };'
      };
    }
  });
  t.after(() => hooks.deregister());

  const wsA = accountWorkspaceId(ACCOUNT_A.id);
  const wsB = accountWorkspaceId(ACCOUNT_B.id);
  await initializeWorkspace(wsA);
  await mutateWorkspace((state) => ({
    nextState: {
      ...state,
      currentScreen: SCREENS.classes,
      schools: [{ id: "sch-1", name: "SDN 01" }],
      teachers: [{ id: "t-1", name: "Guru PJOK" }],
      classes: [
        { id: "cls-a1", name: "Kelas 5A", grade: "5", status: "active" },
        { id: "cls-a2", name: "Kelas 5B", grade: "5", status: "active" }
      ],
      students: [
        { id: "std-existing", name: "Budi Santoso", classId: "cls-a1" }
      ],
      assessmentDefinitions: [
        { id: "def-existing", name: "Lari 50m", method: "rubric", rubricScale: 3, items: [] }
      ],
      assessmentSessions: [
        { id: "sess-existing", classId: "cls-a1", definitionId: "def-existing", title: "Lari 50m" }
      ]
    }
  }), { workspaceId: wsA });

  await initializeWorkspace(wsB);
  await mutateWorkspace((state) => ({
    nextState: {
      ...state,
      currentScreen: SCREENS.classes,
      classes: [{ id: "cls-b1", name: "Kelas 6B", grade: "6", status: "active" }],
      students: [{ id: "std-b1", name: "Siti Workspace B", classId: "cls-b1" }]
    }
  }), { workspaceId: wsB });

  const app = await import("../src/app.js");
  await app.storageInitialization;
  t.after(async () => {
    await app.actions?.logout?.();
  });

  // Login to Account A
  const form = root.querySelector("form");
  const [emailInput, passwordInput] = form.querySelectorAll("input");
  emailInput.value = ACCOUNT_A.email;
  passwordInput.value = "synthetic-fixture";
  await form.listeners.submit[0]({ preventDefault() {} });
  await until(() => Boolean(app.actions.logout), "Account A login failed");

  // Open Class 5A -> Assessments tab
  const classCard = root.querySelectorAll(".class-summary-card").find((c) => c.textContent.includes("Kelas 5A"));
  assert.ok(classCard, "Class 5A card must exist");
  classCard.click();

  const assessTabBtn = root.querySelectorAll(".subnav-tab").find((b) => b.textContent.includes("Asesmen"));
  assert.ok(assessTabBtn, "Assessments tab button must exist");
  assessTabBtn.click();

  // Open Assessment Import Modal
  const importBtn = root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen"));
  assert.ok(importBtn, "Import Asesmen button must exist");
  importBtn.click();

  const modal = document.body.querySelector(".assessment-import-modal-backdrop");
  assert.ok(modal, "Modal must be mounted in stable body host");
  assert.equal(document.body.querySelectorAll(".assessment-import-modal-backdrop").length, 1, "Must not render duplicate modals");
  assert.equal(root.querySelector(".assessment-import-modal-backdrop"), null, "Modal must NOT live inside #app");

  // 1. Trigger file selection (async FileReader) AND simulate repeated renderApp() / sync status updates in mid-flight!
  const fileInput = modal.querySelector("input");
  assert.ok(fileInput, "File input must exist");
  const xlsxBuffer = buildSampleWorkbookBuffer({
    externalCode: "PJOK-BASKET-01",
    name: "Passing Bola Basket",
    sourceVersion: "1.0"
  });
  removedFromBodyCount = 0;

  fileInput.listeners.change[0]({
    target: {
      files: [
        {
          name: "paket_basket.xlsx",
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          _buffer: xlsxBuffer,
          _delayMs: 35
        }
      ]
    }
  });

  // Simulate multiple renderApp() and window focus/cloudSync calls while FileReader is reading
  app.renderApp();
  for (const cb of Array.from(winListeners.get("focus") || [])) {
    cb();
  }
  app.renderApp();
  await until(() => Boolean(modal.querySelector(".assessment-import-preview-card")), "Excel preview must appear after FileReader completes despite renderApp()");

  assert.equal(removedFromBodyCount, 0, "Modal must NOT be removed from DOM during renderApp()/sync");
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), modal, "Same modal DOM instance must remain mounted");
  assert.match(modal.textContent, /Passing Bola Basket/);
  assert.match(modal.textContent, /Baru/);

  // 2. Confirm import into Kelas 5A -> modal must close only after IndexedDB commit succeeds
  const confirmBtn = modal.querySelector(".assessment-import-btn-confirm");
  assert.ok(confirmBtn, "Confirm button must be rendered");
  confirmBtn.click();

  await until(() => document.body.querySelector(".assessment-import-modal-backdrop") === null, "Modal must close after successful persistence");

  const wsAAfterExcel = await getWorkspaceState(wsA);
  assert.equal(wsAAfterExcel.students.length, 1, "Existing student must remain intact");
  assert.equal(wsAAfterExcel.students[0].name, "Budi Santoso");
  assert.equal(wsAAfterExcel.assessmentDefinitions.length, 2, "New definition must be saved");
  assert.equal(wsAAfterExcel.assessmentSessions.length, 2, "New session must be saved to cls-a1");
  assert.equal(wsAAfterExcel.assessmentSessions[1].classId, "cls-a1");

  // 3. Re-import the exact same Excel file -> must be flagged "Sudah di kelas" and prevent duplicate creation
  const importBtn2 = root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen"));
  importBtn2.click();
  const modal2 = document.body.querySelector(".assessment-import-modal-backdrop");
  modal2.querySelector("input").listeners.change[0]({
    target: {
      files: [{ name: "paket_basket.xlsx", type: "", _buffer: xlsxBuffer, _delayMs: 5 }]
    }
  });
  await until(() => Boolean(modal2.querySelector(".assessment-import-preview-card")));
  assert.match(modal2.textContent, /Sudah di kelas/);
  assert.equal(modal2.querySelector(".assessment-import-btn-confirm").disabled, true, "Duplicate assessment already in class cannot be re-imported");

  // 4. Test invalid Excel file shows clear validation errors inside modal
  modal2.querySelector(".assessment-import-change-file-btn").click();
  const invalidWb = globalThis.XLSX.utils.book_new();
  globalThis.XLSX.utils.book_append_sheet(invalidWb, globalThis.XLSX.utils.aoa_to_sheet([["salah"]]), "RANDOM");
  const invalidBuffer = globalThis.XLSX.write(invalidWb, { type: "array", bookType: "xlsx" });
  modal2.querySelector("input").listeners.change[0]({
    target: {
      files: [{ name: "rusak.xlsx", type: "", _buffer: invalidBuffer, _delayMs: 5 }]
    }
  });
  await until(() => Boolean(modal2.querySelector(".assessment-import-error")));
  assert.match(modal2.textContent, /Sheet ASESMEN tidak ditemukan/);

  // 5. Test JSON import still works
  modal2.querySelector(".assessment-import-error").querySelector("button").click();
  const jsonPkg = {
    format: "pjok-assessment-package",
    formatVersion: 1,
    source: { name: "Paket JSON" },
    assessments: [
      {
        externalCode: "PJOK-JSON-01",
        sourceVersion: "1.0",
        name: "Senam Lantai Roll Depan",
        purpose: "posttest",
        assessmentType: "practice",
        method: "rubric",
        materials: ["Senam Lantai"],
        rubricScale: 3,
        items: [
          {
            number: 1,
            prompt: "Sikap awal jongkok",
            rubricScale: 3,
            rubricLevels: [
              { level: 1, label: "Kurang", desc: "Belum tepat" },
              { level: 2, label: "Cukup", desc: "Cukup tepat" },
              { level: 3, label: "Baik", desc: "Sangat tepat" }
            ]
          }
        ]
      }
    ]
  };
  modal2.querySelector("input").listeners.change[0]({
    target: {
      files: [{ name: "senam.json", type: "application/json", _text: JSON.stringify(jsonPkg), _delayMs: 5 }]
    }
  });
  await until(() => Boolean(modal2.querySelector(".assessment-import-preview-card")));
  assert.match(modal2.textContent, /Senam Lantai Roll Depan/);
  modal2.querySelector(".assessment-import-btn-confirm").click();
  await until(() => document.body.querySelector(".assessment-import-modal-backdrop") === null);

  const wsAAfterJson = await getWorkspaceState(wsA);
  assert.equal(wsAAfterJson.assessmentDefinitions.length, 3);
  assert.equal(wsAAfterJson.assessmentSessions.length, 3);
  assert.equal(wsAAfterJson.assessmentSessions[2].classId, "cls-a1");

  // 6. Test modal closes safely on Escape, screen navigation, and workspace switch / logout (no data leak to Account B)
  const importBtn3 = root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen"));
  importBtn3.click();
  const modal3 = document.body.querySelector(".assessment-import-modal-backdrop");
  assert.ok(modal3);
  for (const cb of Array.from(docListeners.get("keydown") || [])) {
    cb({ key: "Escape", preventDefault() {} });
  }
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null, "Escape must close modal");

  // Reopen, switch screen -> must close
  root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen")).click();
  assert.ok(document.body.querySelector(".assessment-import-modal-backdrop"));
  await app.actions.navigate(SCREENS.dashboard);
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null, "Navigating away from classes must close modal");

  // Reopen in Class 5A, then switch to Class 5B (cls-a2) -> must close
  await app.actions.navigate(SCREENS.classes);
  root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen")).click();
  assert.ok(document.body.querySelector(".assessment-import-modal-backdrop"));
  const backBtn = root.querySelectorAll("button").find((b) => b.textContent.includes("Kembali ke Daftar Kelas"));
  assert.ok(backBtn, "Back to class list button must exist");
  backBtn.click();
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null, "Returning to class list must close modal");
  const classCardB = root.querySelectorAll(".class-summary-card").find((c) => c.textContent.includes("Kelas 5B"));
  classCardB.click();
  root.querySelectorAll(".subnav-tab").find((b) => b.textContent.includes("Asesmen")).click();
  root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen")).click();
  assert.ok(document.body.querySelector(".assessment-import-modal-backdrop"));
  // Switch back to Class 5A via action/UI
  root.querySelectorAll("button").find((b) => b.textContent.includes("Kembali ke Daftar Kelas")).click();
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null);
  root.querySelectorAll(".class-summary-card").find((c) => c.textContent.includes("Kelas 5A")).click();
  root.querySelectorAll(".subnav-tab").find((b) => b.textContent.includes("Asesmen")).click();

  // Go back to Class 5A, open modal with pending file read, and logout -> must close & abort without leaking into Account B
  await app.actions.navigate(SCREENS.classes);
  root.querySelectorAll("button").find((b) => b.textContent.includes("Import Asesmen")).click();
  const modal4 = document.body.querySelector(".assessment-import-modal-backdrop");
  assert.ok(modal4);
  modal4.querySelector("input").listeners.change[0]({
    target: {
      files: [{ name: "pending.xlsx", type: "", _buffer: xlsxBuffer, _delayMs: 50 }]
    }
  });
  await app.actions.logout();
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null, "Logout must close modal and abort pending reads");

  // Wait past delayed FileReader to ensure aborted read doesn't remount anything
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(document.body.querySelector(".assessment-import-modal-backdrop"), null);

  // Login to Account B -> Account B must be completely isolated
  const formB = root.querySelector("form");
  const [emailB, passB] = formB.querySelectorAll("input");
  emailB.value = ACCOUNT_B.email;
  passB.value = "synthetic-fixture";
  await formB.listeners.submit[0]({ preventDefault() {} });
  await until(() => Boolean(app.actions.logout), "Account B login failed");

  const wsBFinal = await getWorkspaceState(wsB);
  assert.equal(wsBFinal.assessmentDefinitions.length, 0, "Account B must have zero leaked definitions from Account A");
  assert.equal(wsBFinal.assessmentSessions.length, 0, "Account B must have zero leaked sessions from Account A");
  assert.equal(wsBFinal.students[0].name, "Siti Workspace B");
});

test("Assessment import modal stays open with clear error when persistence fails and closes only after retry succeeds", async () => {
  const { openAssessmentImportModal, closeWorkspaceAssessmentImport } = await import("../src/ui/assessment-import-modal.js");
  const env = installReportTestEnvironment(createInitialState());
  globalThis.FileReader = AsyncMockFileReader;
  document.defaultView = window;
  document.querySelector = (selector) => document.body.querySelector(selector);
  document.querySelectorAll = (selector) => document.body.querySelectorAll(selector);

  let shouldFail = true;
  const modal = openAssessmentImportModal({
    classRoom: { id: "cls-1", name: "Kelas 4A" },
    existingDefinitions: [],
    existingSessions: [],
    onImport: async () => {
      if (shouldFail) {
        return { success: false, error: new Error("Penyimpanan perangkat penuh.") };
      }
      return { success: true };
    }
  });

  assert.ok(modal);
  assert.equal(document.body.querySelectorAll(".assessment-import-modal-backdrop").length, 1);

  const xlsxBuffer = buildSampleWorkbookBuffer({
    externalCode: "PJOK-FAIL-RETRY",
    name: "Tes Kebugaran"
  });
  modal.querySelector("input").listeners.change[0]({
    target: {
      files: [{ name: "tes.xlsx", type: "", _buffer: xlsxBuffer, _delayMs: 5 }]
    }
  });

  await until(() => Boolean(modal.querySelector(".assessment-import-preview-card")));

  // Attempt save while failing
  modal.querySelector(".assessment-import-btn-confirm").click();
  await until(() => Boolean(modal.querySelector(".assessment-import-error")));
  assert.ok(document.body.querySelector(".assessment-import-modal-backdrop"), "Modal must stay open on save failure");
  assert.match(modal.textContent, /Penyimpanan perangkat penuh/);

  // Retry when save succeeds
  shouldFail = false;
  modal.querySelector(".assessment-import-btn-confirm").click();
  await until(() => document.body.querySelector(".assessment-import-modal-backdrop") === null);

  closeWorkspaceAssessmentImport();
  assert.ok(env);
});
