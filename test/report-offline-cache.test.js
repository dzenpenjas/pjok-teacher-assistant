import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';

test('service worker precaches report detail controls and final report builder', async () => {
  const handlers = {};
  let installedAssets;
  let cacheName;
  vm.runInNewContext(readFileSync(new URL('../service-worker.js', import.meta.url), 'utf8'), {
    self: { addEventListener(name, handler) { handlers[name] = handler; }, skipWaiting() {} },
    caches: { async open(name) { cacheName = name; return { async addAll(assets) { installedAssets = assets; } }; } }
  });
  let installation;
  handlers.install({ waitUntil(promise) { installation = promise; } });
  await installation;
  assert.notEqual(cacheName, 'pjok-teacher-assistant-v44');
  assert.equal(cacheName, 'pjok-teacher-assistant-v66');
  for (const asset of [
    './vendor/supabase-2.120.0.js',
    './src/services/account-auth.js',
    './src/services/cloud-sync.js',
    './src/ui/account-screen.js',
    './src/storage/indexed-db-storage.js',
    './src/storage/storage.js',
    './src/storage/change-detection.js',
    './src/storage/workspace-backup.js',
    './src/storage/backup.js',
    './src/ui/classes-screen.js',
    './src/ui/report-detail-controls.js',
    './src/ui/final-report-page-builder.js',
    './src/ui/report-pdf-layout.js',
    './src/services/batch-report-selection.js',
    './src/services/growth-xlsx-adapter.js',
    './src/services/ai-request-queue.js',
    './src/services/gemini-model-service.js'
  ]) {
    assert.ok(installedAssets.includes(asset), asset);
    assert.ok(existsSync(new URL('../' + asset, import.meta.url)), asset);
  }
});

test("a failed v66 precache preserves v61 until a successful activation", async () => {
  const handlers = {};
  const cacheNames = new Set(["pjok-teacher-assistant-v61"]);
  let shouldFail = true;
  let skipped = false;
  let claimed = false;
  vm.runInNewContext(readFileSync(new URL("../service-worker.js", import.meta.url), "utf8"), {
    self: {
      addEventListener(name, handler) { handlers[name] = handler; },
      skipWaiting() { skipped = true; },
      clients: { claim() { claimed = true; } }
    },
    caches: {
      async open(name) {
        cacheNames.add(name);
        return { async addAll() { if (shouldFail) throw new Error("offline asset unavailable"); } };
      },
      async keys() { return [...cacheNames]; },
      async delete(name) { return cacheNames.delete(name); }
    }
  });
  const run = (event) => {
    let completion;
    handlers[event]({ waitUntil(value) { completion = value; } });
    return completion;
  };
  await assert.rejects(run("install"), /offline asset unavailable/);
  assert.equal(skipped, false);
  assert.ok(cacheNames.has("pjok-teacher-assistant-v61"));
  shouldFail = false;
  await run("install");
  assert.equal(skipped, true);
  assert.ok(cacheNames.has("pjok-teacher-assistant-v61"));
  await run("activate");
  assert.deepEqual([...cacheNames], ["pjok-teacher-assistant-v66"]);
  assert.equal(claimed, true);
});
