import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createApp } from "../server.js";

function createDomNode(tagName) {
  return {
    tagName: String(tagName || "div").toUpperCase(),
    className: "",
    id: "",
    textContent: "",
    style: {},
    attributes: {},
    listeners: {},
    children: [],
    classList: {
      add: () => {},
      remove: () => {},
      contains: () => false
    },
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    },
    addEventListener(type, cb) {
      (this.listeners[type] ||= []).push(cb);
    },
    append(...items) {
      for (const item of items) {
        if (item) this.children.push(item);
      }
    },
    appendChild(item) {
      this.append(item);
      return item;
    },
    replaceChildren(...items) {
      this.children = items.filter(Boolean);
    },
    querySelectorAll(selector) {
      const cls = selector.startsWith(".") ? selector.slice(1) : null;
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (cls && typeof c.className === "string" && c.className.split(/\s+/).includes(cls)) {
            out.push(c);
          } else if (!cls && c.tagName === selector.toUpperCase()) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
}

test("Import graph completeness against service-worker.js APP_ASSETS (v53)", () => {
  const swText = fs.readFileSync(path.join(process.cwd(), "service-worker.js"), "utf8");
  const swMatch = swText.match(/APP_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(swMatch, "APP_ASSETS must exist in service-worker.js");
  const swAssets = [...swMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const swSet = new Set(swAssets);

  for (const asset of swAssets) {
    if (asset === "./" || asset === "/") continue;
    const rel = asset.replace(/^\.\//, "");
    assert.ok(fs.existsSync(rel), `SW APP_ASSET missing on disk: ${asset}`);
  }

  const visited = new Set();
  function resolveImport(fromFile, spec) {
    if (!spec.startsWith(".")) return null;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
    return resolved.startsWith("./") ? resolved : `./${resolved}`;
  }
  function visit(fileRel) {
    const norm = fileRel.startsWith("./") ? fileRel : `./${fileRel}`;
    if (visited.has(norm)) return;
    visited.add(norm);
    const disk = norm.slice(2);
    assert.ok(fs.existsSync(disk), `Imported module missing on disk: ${norm}`);
    const code = fs.readFileSync(disk, "utf8");
    const staticRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
    const bareRe = /import\s*["']([^"']+)["']/g;
    const dynRe = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const re of [staticRe, bareRe, dynRe]) {
      let m;
      while ((m = re.exec(code))) {
        const next = resolveImport(norm, m[1]);
        if (next) visit(next);
      }
    }
  }

  visit("./src/app.js");
  for (const mod of visited) {
    assert.ok(swSet.has(mod), `Module reachable from src/app.js missing from service-worker.js: ${mod}`);
  }
});

test("server returns 404 for missing static/JS module assets instead of index.html", async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const missingJs = await fetch(`http://127.0.0.1:${port}/src/services/nonexistent-module.js`);
    assert.equal(missingJs.status, 404);
    assert.ok(!missingJs.headers.get("content-type")?.includes("text/html"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("renderApp preserves last valid UI on re-render failure and shows safe diagnostic on empty root", async () => {
  const memoryStorage = new Map();
  const appEl = createDomNode("div");
  appEl.id = "app";

  globalThis.window = {
    localStorage: {
      getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
      setItem: (k, v) => memoryStorage.set(k, String(v)),
      removeItem: (k) => memoryStorage.delete(k),
      clear: () => memoryStorage.clear()
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { reload: () => {} }
  };
  globalThis.localStorage = globalThis.window.localStorage;
  globalThis.document = {
    body: createDomNode("body"),
    querySelector: (sel) => (sel === "#app" ? appEl : null),
    createElement: (tag) => createDomNode(tag),
    createTextNode: (t) => ({ tagName: "#text", textContent: String(t) }),
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  const { renderApp } = await import(`../src/app.js?t=${Date.now()}`);

  // 1. Healthy render
  const initialRes = renderApp({ root: appEl });
  assert.equal(initialRes.ok, true);
  assert.ok(appEl.children.length >= 2, "Valid UI should be rendered");
  const validSnapshot = [...appEl.children];

  // 2. Failing re-render must NOT clear last valid UI
  const failRerender = renderApp({
    root: appEl,
    renderScreenFn: () => {
      throw new Error("Simulated screen render crash");
    }
  });
  assert.equal(failRerender.ok, false);
  assert.equal(failRerender.stage, "render");
  assert.equal(failRerender.preserved, true);
  assert.deepEqual(appEl.children, validSnapshot);

  // 3. Failing createNavigation must also preserve UI
  const failNav = renderApp({
    root: appEl,
    createNavigationFn: () => {
      throw new Error("Simulated navigation crash");
    }
  });
  assert.equal(failNav.ok, false);
  assert.equal(failNav.preserved, true);
  assert.deepEqual(appEl.children, validSnapshot);

  // 4. Initial render failure on empty root shows safe render diagnostic without wiping storage
  const emptyRoot = createDomNode("div");
  const failInitial = renderApp({
    root: emptyRoot,
    renderScreenFn: () => {
      throw new Error("Initial render boom");
    }
  });
  assert.equal(failInitial.ok, false);
  assert.equal(failInitial.preserved, false);
  assert.equal(failInitial.stage, "render");
  const diagScreen = emptyRoot.children[0];
  assert.ok(diagScreen.className.includes("startup-diagnostic-screen"));
});

test("loadStateWithStatus preserves corrupt raw localStorage data without resetting and migrates legacy v3 state safely", async () => {
  const memoryStorage = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
      setItem: (k, v) => memoryStorage.set(k, String(v)),
      removeItem: (k) => memoryStorage.delete(k)
    }
  };

  const { loadStateWithStatus, normalizeState, getStorageKey } = await import("../src/storage/storage.js");
  const key = getStorageKey();

  // Corrupt JSON in localStorage must remain untouched
  const corruptPayload = "{broken-json-data";
  memoryStorage.set(key, corruptPayload);
  const corruptRes = loadStateWithStatus();
  assert.equal(corruptRes.status, "corrupt");
  assert.equal(corruptRes.rawState, corruptPayload);
  assert.equal(memoryStorage.get(key), corruptPayload, "Corrupt storage data must never be deleted or reset");

  // Legacy v3 state with sparse/null entries must migrate without crashing
  const legacyState = {
    schemaVersion: 3,
    schools: [{ id: "sch-1", name: "SDN Test" }],
    teachers: [{ id: "t-1", name: "Guru Test" }],
    academicYears: [null, { id: "ay-1", name: "2025/2026", isActive: true }],
    semesters: [null, { id: "sem-1", name: "Semester 1", academicYearId: "ay-1", isActive: true }],
    classes: [{ id: "c-1", name: "Kelas 5A", status: "active" }],
    students: [null, { id: "s-1", name: "Budi", classId: "c-1", heightCm: "140", weightKg: "35" }],
    assessmentDefinitions: [null, { id: "def-1", name: "Sprint", questions: ["Lari 40m"] }],
    assessmentSessions: [null, { id: "as-1", definitionId: "def-1" }],
    assessmentResults: [null, { id: "res-1", assessmentSessionId: "as-1", studentId: "s-1", value: "8" }]
  };
  const migrated = normalizeState(legacyState);
  assert.equal(migrated.schemaVersion, 8);
  assert.equal(migrated.schools[0].name, "SDN Test");
  assert.equal(migrated.growthRecords.length, 1);
  assert.equal(migrated.assessmentResults[0].definitionId, "def-1");
});
