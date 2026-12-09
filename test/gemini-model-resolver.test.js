import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_MODEL,
  MODEL_CATALOG_CACHE_KEY,
  MODEL_PREFS_STORAGE_KEY,
  MODEL_CATALOG_TTL_MS,
  computeApiKeyFingerprint,
  discoverGeminiModels,
  getCachedGeminiModelCatalog,
  getGeminiModelPreferences,
  setGeminiModelPreferences,
  resolveGeminiModel,
  parseRetryAfterSeconds,
  isQuotaExhaustedError,
  isModelCompatibilityHttpError
} from '../src/services/gemini-model-service.js';
import { setGeminiApiKey, removeGeminiApiKey } from '../src/services/gemini-api-key-storage.js';
import { generateStudentReportWithAI } from '../src/services/report-ai-service.js';
import { generateRubricWithAI } from '../src/services/rubric-ai-service.js';
import { sharedAiRequestQueue } from '../src/services/ai-request-queue.js';
import { installReportTestEnvironment, findReportButton, waitForReportBatch } from './helpers/report-test-environment.js';
import { createInitialState } from '../src/data/schema.js';
import { renderClassesScreen } from '../src/ui/classes-screen.js';
import { inspectBackupJson } from '../src/storage/backup.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;
const originalError = console.error;

test.afterEach(() => {
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  if (originalLocalStorage === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = originalLocalStorage;
  globalThis.fetch = originalFetch;
  console.error = originalError;
  sharedAiRequestQueue._resetForTesting();
});

test('discoverGeminiModels paginates, filters eligible generateContent models, and isolates cache by key fingerprint', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  const keyA = 'synthetic-alpha-key-111';
  const keyB = 'synthetic-beta-key-222';
  const requestedUrls = [];

  globalThis.fetch = async (url, opts) => {
    requestedUrls.push({ url, key: opts?.headers?.['x-goog-api-key'] });
    if (!url.includes('pageToken=')) {
      return Response.json({
        models: [
          {
            name: 'models/gemini-2.5-flash-lite',
            displayName: 'Gemini 2.5 Flash Lite',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/gemini-2.5-pro',
            displayName: 'Gemini 2.5 Pro',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/imagen-3.0-generate-002',
            displayName: 'Imagen 3',
            supportedGenerationMethods: ['predict', 'generateContent']
          },
          {
            name: 'models/gemini-2.5-flash-preview-tts',
            displayName: 'Gemini 2.5 Flash TTS',
            supportedGenerationMethods: ['generateContent']
          },
          {
            name: 'models/text-embedding-004',
            displayName: 'Embedding 004',
            supportedGenerationMethods: ['embedContent']
          }
        ],
        nextPageToken: 'page-2-token'
      });
    }
    return Response.json({
      models: [
        {
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          supportedGenerationMethods: ['generateContent']
        },
        {
          name: 'models/veo-2.0-generate-001',
          displayName: 'Veo 2',
          supportedGenerationMethods: ['generateContent']
        },
        {
          name: 'models/gemini-3.8-flash',
          displayName: 'Gemini 3.8 Flash',
          supportedGenerationMethods: ['generateContent']
        }
      ]
    });
  };

  setGeminiApiKey(keyA);
  const catalog = await discoverGeminiModels({ apiKey: keyA });
  assert.equal(catalog.fromCache, false);
  assert.equal(requestedUrls.length, 2);
  assert.ok(requestedUrls.every((r) => !r.url.includes(keyA) && r.key === keyA));

  const ids = catalog.models.map((m) => m.id);
  assert.deepEqual(ids, [
    'gemini-3.8-flash',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-pro'
  ]);

  // Never stores raw API key inside catalog or prefs storage
  const rawCatalogJson = storage.getItem(MODEL_CATALOG_CACHE_KEY);
  assert.ok(rawCatalogJson);
  assert.equal(rawCatalogJson.includes(keyA), false);
  assert.equal(catalog.keyFingerprint, computeApiKeyFingerprint(keyA));

  // Different API key cannot read keyA cache
  assert.equal(getCachedGeminiModelCatalog(keyB), null);

  // Switching key via setGeminiApiKey invalidates cached catalog and resets lastSuccessfulModelId
  setGeminiModelPreferences({ lastSuccessfulModelId: 'gemini-2.5-flash' }, keyA);
  assert.equal(getGeminiModelPreferences(keyA).lastSuccessfulModelId, 'gemini-2.5-flash');
  setGeminiApiKey(keyB);
  assert.equal(storage.getItem(MODEL_CATALOG_CACHE_KEY), null);
  assert.equal(getGeminiModelPreferences(keyB).lastSuccessfulModelId, '');

  // TTL expiration check
  const now = Date.now();
  setGeminiApiKey(keyA);
  await discoverGeminiModels({ apiKey: keyA, forceRefresh: true });
  assert.ok(getCachedGeminiModelCatalog(keyA, { now }));
  assert.equal(getCachedGeminiModelCatalog(keyA, { now: now + MODEL_CATALOG_TTL_MS + 1000 }), null);

  removeGeminiApiKey();
  assert.equal(storage.getItem(MODEL_CATALOG_CACHE_KEY), null);
});

test('resolveGeminiModel prefers stable Flash in auto mode and honors strict selection in manual mode', () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  const key = 'synthetic-resolver-key';
  const catalog = {
    models: [
      { id: 'gemini-2.5-pro', tier: 'pro', isFlash: false, isPro: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 1900 },
      { id: 'gemini-2.5-flash-lite', tier: 'flash-lite', isFlash: false, isLite: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 2900 },
      { id: 'gemini-2.5-flash', tier: 'flash', isFlash: true, isLite: false, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 6600 }
    ]
  };

  // Auto mode picks stable Flash even when Pro / Flash-Lite exist
  const autoResolved = resolveGeminiModel({ apiKey: key, catalog, prefs: { mode: 'auto' } });
  assert.equal(autoResolved.modelId, 'gemini-2.5-flash');
  assert.equal(autoResolved.mode, 'auto');
  assert.equal(autoResolved.isAvailable, true);

  // Manual mode preserves explicit choice strictly
  const manualAvailable = resolveGeminiModel({
    apiKey: key,
    catalog,
    prefs: { mode: 'manual', manualModelId: 'gemini-2.5-pro' }
  });
  assert.equal(manualAvailable.modelId, 'gemini-2.5-pro');
  assert.equal(manualAvailable.mode, 'manual');
  assert.equal(manualAvailable.isAvailable, true);

  // Manual mode with unavailable model warns without silent override
  const manualUnavailable = resolveGeminiModel({
    apiKey: key,
    catalog,
    prefs: { mode: 'manual', manualModelId: 'gemini-unknown-9.0' }
  });
  assert.equal(manualUnavailable.modelId, 'gemini-unknown-9.0');
  assert.equal(manualUnavailable.mode, 'manual');
  assert.equal(manualUnavailable.isAvailable, false);
  assert.match(manualUnavailable.availabilityWarning, /tidak tersedia/);
});

test('payload 400 never switches model; model compatibility 400/404 performs single bounded auto recovery', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  const key = 'synthetic-fallback-key';
  setGeminiApiKey(key);

  // Seed cached catalog with unavailable default + healthy flash fallback
  storage.setItem(
    MODEL_CATALOG_CACHE_KEY,
    JSON.stringify({
      keyFingerprint: computeApiKeyFingerprint(key),
      fetchedAt: new Date().toISOString(),
      expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
      models: [
        { id: DEFAULT_GEMINI_MODEL, tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 16000 },
        { id: 'gemini-2.5-flash', tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 6600 }
      ]
    })
  );

  // 1) Payload HTTP 400 must NEVER switch models
  let payloadCalls = 0;
  globalThis.fetch = async () => {
    payloadCalls++;
    return Response.json(
      {
        error: {
          status: 'INVALID_ARGUMENT',
          message: 'Invalid value at contents[0].parts[0].text',
          details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'contents[0].parts[0].text' }] }]
        }
      },
      { status: 400 }
    );
  };
  await assert.rejects(
    generateStudentReportWithAI({
      apiKey: key,
      reportContext: { selectedSections: { learning: false, growth: true } },
      queueOptions: { pacingMs: 0 }
    }),
    (err) => err.httpStatus === 400 && err.isModelCompatibilityError === false
  );
  assert.equal(payloadCalls, 1);

  // 2) Compatibility HTTP 400 on rubric triggers bounded single switch in auto mode
  const calledEndpoints = [];
  globalThis.fetch = async (url) => {
    calledEndpoints.push(url);
    if (url.includes(DEFAULT_GEMINI_MODEL)) {
      return Response.json(
        {
          error: {
            status: 'INVALID_ARGUMENT',
            message: 'responseJsonSchema is not supported for this model',
            details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'generationConfig.responseJsonSchema' }] }]
          }
        },
        { status: 400 }
      );
    }
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              rubricLevels: [
                { level: 1, label: 'Level 1', desc: 'Dasar' },
                { level: 2, label: 'Level 2', desc: 'Menengah' },
                { level: 3, label: 'Level 3', desc: 'Mahir' }
              ]
            })
          }]
        }
      }]
    });
  };

  const rubricOut = await generateRubricWithAI({
    apiKey: key,
    rubricScale: 3,
    material: 'Senam',
    purpose: 'Tes',
    assessmentType: 'practice',
    question: 'Lompat kangkang',
    queueOptions: { pacingMs: 0 }
  });
  assert.equal(rubricOut.rubricLevels.length, 3);
  assert.equal(calledEndpoints.length, 2);
  assert.ok(calledEndpoints[0].includes(DEFAULT_GEMINI_MODEL));
  assert.ok(calledEndpoints[1].includes('gemini-2.5-flash'));
  assert.equal(rubricOut._aiMetadata.requestedModel, DEFAULT_GEMINI_MODEL);
  assert.equal(rubricOut._aiMetadata.model, 'gemini-2.5-flash');
  assert.match(rubricOut._aiMetadata.modelSwitchReason, /beralih ke gemini-2\.5-flash/);

  // 3) Manual mode never silently overrides when model returns 404
  setGeminiModelPreferences({ mode: 'manual', manualModelId: DEFAULT_GEMINI_MODEL }, key);
  let manualCalls = 0;
  globalThis.fetch = async () => {
    manualCalls++;
    return Response.json({ error: { status: 'NOT_FOUND', message: 'Model not found' } }, { status: 404 });
  };
  await assert.rejects(
    generateStudentReportWithAI({
      apiKey: key,
      reportContext: { selectedSections: { learning: false, growth: true } },
      queueOptions: { pacingMs: 0 }
    }),
    (err) => err.httpStatus === 404 && err.modelSelectionMode === 'manual'
  );
  assert.equal(manualCalls, 1);
  assert.ok(storage.getItem(MODEL_PREFS_STORAGE_KEY));
});

test('parseRetryAfterSeconds, QUOTA_EXHAUSTED, and isModelCompatibilityHttpError classify accurately', () => {
  assert.equal(parseRetryAfterSeconds('45'), 45);
  assert.equal(parseRetryAfterSeconds(null), null);
  assert.equal(isQuotaExhaustedError({ httpStatus: 429, googleMessage: 'You exceeded your current quota, check plan and billing.' }), true);
  assert.equal(isQuotaExhaustedError({ httpStatus: 429, googleMessage: 'Rate limit exceeded per minute' }), false);
  assert.equal(isModelCompatibilityHttpError({ httpStatus: 400, googleFields: ['contents[0].parts'] }), false);
  assert.equal(isModelCompatibilityHttpError({ httpStatus: 400, googleFields: ['generationConfig.responseJsonSchema'] }), true);
  assert.equal(isModelCompatibilityHttpError({ httpStatus: 404, googleStatus: 'NOT_FOUND' }), true);
});

test('batch keeps active model locked, stops on QUOTA_EXHAUSTED without model switch, and consent recovery resumes remaining students with aiMetadata', async () => {
  console.error = () => {};
  const classId = 'class-recovery-1';
  const source = createInitialState();
  source.classes = [{ id: classId, name: '2B', grade: 2, status: 'active' }];
  source.academicYears = [{ id: 'y1', name: '2026-2027' }];
  source.semesters = [{ id: 's1', name: '1', academicYearId: 'y1' }];
  source.activeAcademicYearId = 'y1';
  source.activeSemesterId = 's1';
  source.students = [
    { id: 'stu-1', name: 'Siswa Satu', classId, gender: 'male', birthDate: '2018-01-01' },
    { id: 'stu-2', name: 'Siswa Dua', classId, gender: 'female', birthDate: '2018-02-01' },
    { id: 'stu-3', name: 'Siswa Tiga', classId, gender: 'male', birthDate: '2018-03-01' }
  ];
  source.assessmentDefinitions = [{ id: 'd1', method: 'rubric' }];
  source.assessmentSessions = [{
    id: 'as-1',
    classId,
    title: 'Lari',
    definitionId: 'd1',
    date: '2026-09-01',
    itemsSnapshot: [{ id: 'i1', prompt: 'Sprint', rubricScale: 3, rubricLevels: [{ level: 3, label: 'Baik', desc: 'Cepat' }] }]
  }];
  source.assessmentResults = source.students.map((s) => ({
    id: `res-${s.id}`,
    studentId: s.id,
    assessmentSessionId: 'as-1',
    definitionId: 'd1',
    itemResults: [{ itemId: 'i1', rubricLevel: 3 }]
  }));

  const narrative = {
    strengths: 'Gerak seimbang.',
    developing: 'Konsistensi tempo.',
    teacherAction: 'Latihan lanjutan.',
    parentSupport: 'Dukung aktivitas rutin.',
    growth: '',
    nutritionAdvice: '',
    teacherNote: ''
  };

  // Part A: QUOTA_EXHAUSTED stops immediately with NO model switch recovery
  let serial = 0;
  {
    const env = installReportTestEnvironment(structuredClone(source));
    setGeminiApiKey('synthetic-quota-key');
    env.storage.setItem(
      MODEL_CATALOG_CACHE_KEY,
      JSON.stringify({
        keyFingerprint: computeApiKeyFingerprint('synthetic-quota-key'),
        fetchedAt: new Date().toISOString(),
        expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
        models: [
          { id: DEFAULT_GEMINI_MODEL, tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 16000 },
          { id: 'gemini-2.5-flash', tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 6600 }
        ]
      })
    );
    const app = await import(`../src/app.js?resolver-quota=${++serial}`);
    const ui = {
      selectedClassId: classId,
      mode: 'detail',
      activeTab: 'reports',
      batchReportSelection: { assessmentSessionIds: ['as-1'], includeGrowth: false, includeObservations: false },
      batchScoringConfig: { enabled: false },
      batchReportDetails: { enabled: true, descriptions: true }
    };
    const state = { ...env.read(), uiState: { classes: ui } };
    globalThis.fetch = async () =>
      Response.json(
        { error: { status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, check plan and billing.' } },
        { status: 429, headers: { 'retry-after': '120' } }
      );

    const screen = renderClassesScreen(state, {
      ...app.actions,
      aiRetryOptions: { backoffMs: [1, 1, 1], maxJitterMs: 0 },
      aiQueueOptions: { pacingMs: 0 }
    });
    await findReportButton(screen, 'Generate Semua Laporan').click();
    await waitForReportBatch(ui);
    assert.equal(ui.batchState.diagnostic.errorCode, 'QUOTA_EXHAUSTED');
    assert.equal(ui.batchState.modelRecovery?.canOfferModelSwitch, false);
    assert.equal(findReportButton(screen, 'Gunakan Model Alternatif'), undefined);
  }

  // Part B: Exhausted 503 pauses batch -> user consents to alternative model -> skips stu-1 (already Berhasil), persists aiMetadata cleanly, backup remains valid
  {
    const env = installReportTestEnvironment(structuredClone(source));
    setGeminiApiKey('synthetic-consent-key');
    env.storage.setItem(
      MODEL_CATALOG_CACHE_KEY,
      JSON.stringify({
        keyFingerprint: computeApiKeyFingerprint('synthetic-consent-key'),
        fetchedAt: new Date().toISOString(),
        expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
        models: [
          { id: DEFAULT_GEMINI_MODEL, tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 16000 },
          { id: 'gemini-2.5-flash', tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 6600 }
        ]
      })
    );
    const app = await import(`../src/app.js?resolver-consent=${++serial}`);
    const ui = {
      selectedClassId: classId,
      mode: 'detail',
      activeTab: 'reports',
      batchReportSelection: { assessmentSessionIds: ['as-1'], includeGrowth: false, includeObservations: false },
      batchScoringConfig: { enabled: false },
      batchReportDetails: { enabled: true, descriptions: true }
    };
    const state = { ...env.read(), uiState: { classes: ui } };
    const calls = [];

    globalThis.fetch = async (url, opts) => {
      const context = JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
      calls.push({ url, studentId: context.student.id });
      if (url.includes(DEFAULT_GEMINI_MODEL) && context.student.id === 'stu-2') {
        return Response.json({ error: { status: 'UNAVAILABLE', message: 'Temporary 503 outage' } }, { status: 503 });
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(narrative) }] } }] });
    };

    const screen = renderClassesScreen(state, {
      ...app.actions,
      aiRetryOptions: { backoffMs: [1, 1, 1], maxJitterMs: 0 },
      aiQueueOptions: { pacingMs: 0 }
    });
    await findReportButton(screen, 'Generate Semua Laporan').click();
    await waitForReportBatch(ui);

    // Locked on DEFAULT_GEMINI_MODEL during initial batch: did not auto-switch mid-batch
    assert.equal(ui.batchState.successCount, 1);
    assert.equal(ui.batchState.failedCount, 1);
    assert.equal(ui.batchState.unprocessedCount, 1);
    assert.equal(ui.batchState.modelRecovery?.canOfferModelSwitch, true);
    assert.ok(calls.every((c) => c.url.includes(DEFAULT_GEMINI_MODEL)));

    const consentBtn = findReportButton(screen, 'Gunakan Model Alternatif & Lanjutkan');
    assert.ok(consentBtn);

    const callsBeforeConsent = calls.length;
    await consentBtn.click();
    await waitForReportBatch(ui);

    const resumedCalls = calls.slice(callsBeforeConsent);
    assert.deepEqual(resumedCalls.map((c) => c.studentId), ['stu-2', 'stu-3']);
    assert.ok(resumedCalls.every((c) => c.url.includes('gemini-2.5-flash')));
    assert.equal(ui.batchState.successCount, 3);
    assert.equal(ui.batchState.failedCount, 0);
    assert.equal(ui.batchState.unprocessedCount, 0);

    const storedState = env.read();
    assert.equal(storedState.studentReports.length, 3);
    assert.equal(storedState.studentReports[0].aiMetadata.model, DEFAULT_GEMINI_MODEL);
    assert.equal(storedState.studentReports[1].aiMetadata.model, 'gemini-2.5-flash');
    assert.equal(storedState.studentReports[2].aiMetadata.model, 'gemini-2.5-flash');

    const backupCheck = inspectBackupJson(JSON.stringify(storedState));
    assert.equal(backupCheck.valid, true);
  }
});
