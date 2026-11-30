import test from "node:test";
import assert from "node:assert/strict";

const memoryStorage = new Map();
let shouldFailStateWrite = false;
const docListeners = new Map();

class MockElement {
  constructor(tagName) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this.textContent = "";
    this.disabled = false;
    this.style = {};
    this.attributes = {};
    this.listeners = {};
    this.focused = false;
  }

  append(...items) {
    for (const item of items) {
      if (!item) continue;
      if (typeof item === "string") {
        const textNode = new MockElement("#text");
        textNode.textContent = item;
        textNode.parentNode = this;
        this.children.push(textNode);
      } else {
        item.parentNode = this;
        this.children.push(item);
      }
    }
  }

  appendChild(child) {
    this.append(child);
    return child;
  }

  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    if (child) child.parentNode = null;
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name];
  }

  addEventListener(name, callback) {
    (this.listeners[name] ||= []).push(callback);
  }

  focus() {
    this.focused = true;
    globalThis.document.activeElement = this;
  }

  click() {
    if (this.disabled) return;
    const handlers = this.listeners.click || [];
    for (const cb of handlers) {
      cb({
        preventDefault() {},
        stopPropagation() {},
        target: this
      });
    }
  }

  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (!(child instanceof MockElement)) continue;
      if (selector.startsWith(".")) {
        const targetClass = selector.slice(1);
        if (child.className.split(/\s+/).includes(targetClass)) {
          matches.push(child);
        }
      } else if (selector.startsWith("#")) {
        if (child.id === selector.slice(1)) {
          matches.push(child);
        }
      } else if (child.tagName === selector.toUpperCase()) {
        matches.push(child);
      }
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

const body = new MockElement("body");

globalThis.document = {
  body,
  activeElement: null,
  createElement: (tag) => new MockElement(tag),
  createTextNode: (text) => {
    const node = new MockElement("#text");
    node.textContent = String(text);
    return node;
  },
  querySelector: (selector) => body.querySelector(selector),
  querySelectorAll: (selector) => body.querySelectorAll(selector),
  addEventListener: (event, cb) => {
    if (!docListeners.has(event)) docListeners.set(event, new Set());
    docListeners.get(event).add(cb);
  },
  removeEventListener: (event, cb) => {
    docListeners.get(event)?.delete(cb);
  }
};

globalThis.window = {
  localStorage: {
    getItem: (key) => (memoryStorage.has(key) ? memoryStorage.get(key) : null),
    setItem: (key, val) => {
      if (shouldFailStateWrite && key === "pjokTeacherAssistant.state") {
        const err = new Error("QuotaExceededError: Storage penuh");
        err.name = "QuotaExceededError";
        throw err;
      }
      memoryStorage.set(key, String(val));
    },
    removeItem: (key) => memoryStorage.delete(key),
    clear: () => memoryStorage.clear()
  },
  confirm: () => {
    throw new Error("Ignored call to 'confirm()'. The document is sandboxed, and the 'allow-modals' keyword is not set.");
  },
  alert: () => {
    throw new Error("Ignored call to 'alert()'. The document is sandboxed, and the 'allow-modals' keyword is not set.");
  },
  addEventListener: () => {},
  removeEventListener: () => {}
};
globalThis.localStorage = globalThis.window.localStorage;

const { actions } = await import("../src/app.js");
const { loadState, replaceState } = await import("../src/storage/storage.js");
const { showConfirmModal, showInfoModal } = await import("../src/ui/feedback.js");

function createValidV8Backup({ studentName = "Siswa Baru Backup", withOrphan = false } = {}) {
  return JSON.stringify({
    schemaVersion: 8,
    schools: [{ id: "sch-1", name: "SDN 1" }],
    academicYears: [{ id: "ay-1", name: "2026/2027", isActive: true }],
    semesters: [{ id: "sem-1", name: "Ganjil", academicYearId: "ay-1", isActive: true }],
    teachers: [{ id: "t-1", name: "Guru PJOK" }],
    classes: [{ id: "cls-1", name: "Kelas 5A", grade: "5", status: "active" }],
    students: [{ id: "std-1", name: studentName, classId: "cls-1" }],
    studentNotes: withOrphan ? [{ id: "n-1", studentId: "std-missing", text: "Catatan yatim" }] : [],
    studentTags: [],
    sessions: [],
    schedules: [],
    attendanceRecords: [],
    sessionActivities: [],
    assessmentDefinitions: [{ id: "def-1", name: "Lari 50m", method: "numeric" }],
    assessmentSessions: [],
    assessmentResults: [{ id: "res-1", studentId: "std-1", score: 85 }],
    growthRecords: [{ id: "gw-1", studentId: "std-1", heightCm: "140", weightKg: "35" }],
    studentObservations: [],
    studentReports: [{ id: "rep-1", studentId: "std-1", classId: "cls-1" }]
  });
}

function resetTestState() {
  shouldFailStateWrite = false;
  memoryStorage.clear();
  body.children = [];
  docListeners.clear();
  replaceState({
    schemaVersion: 8,
    classes: [{ id: "cls-orig", name: "Kelas Asli" }],
    students: [{ id: "std-orig", name: "Siswa Asli", classId: "cls-orig" }]
  });
}

function dispatchEscapeKey() {
  const handlers = Array.from(docListeners.get("keydown") || []);
  for (const cb of handlers) {
    cb({ key: "Escape", preventDefault() {} });
  }
}

test("Import backup works in sandboxed iframe without allow-modals: shows summary, warnings, restores on confirm, and handles repeated clicks once", async () => {
  resetTestState();
  const backupJson = createValidV8Backup({ studentName: "Siswa Dari Backup", withOrphan: true });

  const importPromise = actions.importData(backupJson);
  await new Promise((r) => setTimeout(r, 0));

  const confirmDialog = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(confirmDialog, "Internal HTML confirm modal must open");

  const titleEl = confirmDialog.querySelector(".modal-title");
  assert.equal(titleEl.textContent, "Pulihkan Data Cadangan");

  const bodyText = confirmDialog.querySelector(".confirm-dialog-body").children[0].textContent;
  assert.match(bodyText, /Kelas: 1/);
  assert.match(bodyText, /Siswa: 1/);
  assert.match(bodyText, /Perencanaan Asesmen: 1/);
  assert.match(bodyText, /Hasil Penilaian: 1/);
  assert.match(bodyText, /Catatan Pertumbuhan: 1/);
  assert.match(bodyText, /Laporan Siswa: 1/);
  assert.match(bodyText, /Peringatan referensi data \(1\)/);
  assert.match(bodyText, /MENGGANTI SELURUH DATA/);

  const buttons = confirmDialog.querySelectorAll("button");
  const cancelBtn = buttons.find((b) => b.textContent === "Batalkan");
  const confirmBtn = buttons.find((b) => b.textContent === "Pulihkan Data");
  assert.ok(cancelBtn, "Cancel button must say Batalkan");
  assert.ok(confirmBtn, "Confirm button must say Pulihkan Data");

  // Repeated clicks must only trigger restore once and not use "Menghapus..."
  confirmBtn.click();
  confirmBtn.click();
  assert.notEqual(confirmBtn.textContent, "Menghapus...");

  await new Promise((r) => setTimeout(r, 0));

  // Verify data restored
  const currentState = loadState();
  assert.equal(currentState.students[0].name, "Siswa Dari Backup");

  // Success info modal should appear and settle importPromise when closed
  const infoDialog = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(infoDialog, "Internal success info modal must open");
  assert.equal(infoDialog.querySelector(".modal-title").textContent, "Pemulihan Data Berhasil");
  infoDialog.querySelector(".primary-action").click();

  const res = await importPromise;
  assert.equal(res.success, true);
});

test("Import backup cancels safely on Batalkan or Escape without modifying existing data", async () => {
  resetTestState();
  const backupJson = createValidV8Backup({ studentName: "Tidak Boleh Masuk" });

  // 1. Cancel via Batalkan button
  const p1 = actions.importData(backupJson);
  await new Promise((r) => setTimeout(r, 0));
  const dialog1 = document.querySelector(".confirm-dialog-backdrop");
  const cancelBtn = dialog1.querySelectorAll("button").find((b) => b.textContent === "Batalkan");
  cancelBtn.click();
  const res1 = await p1;
  assert.equal(res1.success, false);
  assert.equal(res1.cancelled, true);
  assert.equal(loadState().students[0].name, "Siswa Asli");

  // 2. Cancel via Escape key
  const p2 = actions.importData(backupJson);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(document.querySelector(".confirm-dialog-backdrop"));
  dispatchEscapeKey();
  const res2 = await p2;
  assert.equal(res2.success, false);
  assert.equal(res2.cancelled, true);
  assert.equal(loadState().students[0].name, "Siswa Asli");
});

test("Corrupted JSON and structurally incomplete v8 backup show internal error modal without native alert or restore", async () => {
  resetTestState();

  // 1. Corrupted JSON
  const pBad = actions.importData("{not-valid-json");
  await new Promise((r) => setTimeout(r, 0));
  const errModal1 = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(errModal1, "Error modal must open for corrupted JSON");
  assert.equal(errModal1.querySelector(".modal-title").textContent, "Data Cadangan Tidak Valid");
  errModal1.querySelector(".primary-action").click();
  const resBad = await pBad;
  assert.equal(resBad.success, false);
  assert.equal(loadState().students[0].name, "Siswa Asli");

  // 2. Structurally incomplete v8 backup
  const incompleteV8 = JSON.stringify({
    schemaVersion: 8,
    classes: [{ id: "cls-1", name: "Kelas 5A" }],
    students: [{ id: "std-1", name: "Baru" }]
  });
  const pInc = actions.importData(incompleteV8);
  await new Promise((r) => setTimeout(r, 0));
  const errModal2 = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(errModal2, "Error modal must open for incomplete v8 JSON");
  assert.match(errModal2.querySelector(".confirm-dialog-body").children[0].textContent, /tidak lengkap/i);
  errModal2.querySelector(".primary-action").click();
  const resInc = await pInc;
  assert.equal(resInc.success, false);
  assert.equal(loadState().students[0].name, "Siswa Asli");
});

test("Storage failure during restore shows internal error modal and rolls back safely", async () => {
  resetTestState();
  const backupJson = createValidV8Backup({ studentName: "Siswa Baru" });

  const p = actions.importData(backupJson);
  await new Promise((r) => setTimeout(r, 0));

  shouldFailStateWrite = true;
  const confirmDialog = document.querySelector(".confirm-dialog-backdrop");
  const confirmBtn = confirmDialog.querySelectorAll("button").find((b) => b.textContent === "Pulihkan Data");
  confirmBtn.click();

  await new Promise((r) => setTimeout(r, 0));
  shouldFailStateWrite = false;

  const errModal = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(errModal, "Failure info modal must open when storage write fails");
  assert.equal(errModal.querySelector(".modal-title").textContent, "Pemulihan Data Gagal");
  assert.match(errModal.querySelector(".confirm-dialog-body").children[0].textContent, /tetap dipertahankan secara utuh/);
  errModal.querySelector(".primary-action").click();

  const res = await p;
  assert.equal(res.success, false);
  assert.equal(loadState().students[0].name, "Siswa Asli");
});

test("showConfirmModal never auto-approves without DOM and settles previous dialog promise when replaced", async () => {
  body.children = [];
  docListeners.clear();

  // 1. Opening a second modal settles the first modal promise with false
  const firstPromise = showConfirmModal({ title: "Dialog 1", message: "Pesan 1" });
  const secondPromise = showInfoModal({ title: "Dialog 2", message: "Pesan 2" });

  const firstResult = await firstPromise;
  assert.equal(firstResult, false, "First dialog promise must settle to false instead of hanging");

  const activeDialog = document.querySelector(".confirm-dialog-backdrop");
  assert.ok(activeDialog);
  assert.equal(activeDialog.querySelector(".modal-title").textContent, "Dialog 2");
  activeDialog.querySelector(".primary-action").click();
  await secondPromise;

  // 2. Missing DOM must not auto-approve destructive/restore confirmations
  const prevDoc = globalThis.document;
  globalThis.document = undefined;
  try {
    const noDomResult = await showConfirmModal({ title: "Pulihkan", message: "Konfirmasi" });
    assert.equal(noDomResult, false);
  } finally {
    globalThis.document = prevDoc;
  }
});
