import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_MODEL,
  MODEL_CATALOG_CACHE_KEY,
  MODEL_PREFS_STORAGE_KEY,
  MODEL_CATALOG_TTL_MS,
  computeApiKeyFingerprint,
  discoverGeminiModels,
  ensureGeminiModelCatalog,
  getCachedGeminiModelCatalog,
  getGeminiModelPreferences,
  setGeminiModelPreferences,
  resolveGeminiModel,
  getAlternativeModelCandidates,
  validateAlternativeModelCandidate,
  evaluateModelCompatibility,
  recordGeminiModelCompatibility,
  clearGeminiModelCompatibilityCache,
  estimateRequiredTokens,
  classifyRateLimit,
  setApiKeyCooldown,
  getApiKeyCooldown,
  clearApiKeyCooldown,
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
  clearApiKeyCooldown();
  clearGeminiModelCompatibilityCache();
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
    'gemini-2.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-2.5-flash',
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

test('auto mode prefers stable Flash-Lite at cold start, retains its last success, and honors manual selection', () => {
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

  // Cached ranking values and the default id cannot override a compatible Flash-Lite cold start.
  const autoResolved = resolveGeminiModel({ apiKey: key, catalog, prefs: { mode: 'auto' } });
  assert.equal(autoResolved.modelId, 'gemini-2.5-flash-lite');
  assert.equal(autoResolved.mode, 'auto');
  assert.equal(autoResolved.isAvailable, true);
  const lastSuccess = resolveGeminiModel({
    apiKey: key,
    catalog,
    prefs: { mode: 'auto', lastSuccessfulModelId: 'gemini-2.5-flash-lite' }
  });
  assert.equal(lastSuccess.modelId, 'gemini-2.5-flash-lite');
  const lastFlashSuccess = resolveGeminiModel({
    apiKey: key,
    catalog,
    prefs: { mode: 'auto', lastSuccessfulModelId: 'gemini-2.5-flash' }
  });
  assert.equal(lastFlashSuccess.modelId, 'gemini-2.5-flash');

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

test('report auto mode retries 503 once, falls back once, and retains the successful model', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;
  const key = 'synthetic-report-fallback-key';
  setGeminiApiKey(key);
  storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify({
    keyFingerprint: computeApiKeyFingerprint(key),
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
    models: [
      { id: DEFAULT_GEMINI_MODEL, supportsJsonMode: true, inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-flash', supportsJsonMode: true, inputTokenLimit: 100000, outputTokenLimit: 8192 }
    ]
  }));
  const endpoints = [];
  globalThis.fetch = async (url) => {
    endpoints.push(url);
    if (endpoints.length <= 2) {
      return Response.json({ error: { status: 'UNAVAILABLE', message: 'Temporary provider outage' } }, { status: 503 });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ growth: 'Tumbuh sesuai hasil pengukuran.' }) }] } }] });
  };

  const draft = await generateStudentReportWithAI({
    apiKey: key,
    reportContext: { selectedSections: { learning: false, growth: true } },
    retryOptions: { backoffMs: [1, 1, 1], maxRetries: 3, maxJitterMs: 0, timeoutMs: 1000 },
    queueOptions: { pacingMs: 0 }
  });
  assert.deepEqual(endpoints.map((url) => url.match(/models\/([^:]+)/)[1]), [
    DEFAULT_GEMINI_MODEL,
    DEFAULT_GEMINI_MODEL,
    'gemini-2.5-flash'
  ]);
  assert.deepEqual(draft._aiMetadata.attemptedModels, [DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash']);
  assert.equal(draft._aiMetadata.model, 'gemini-2.5-flash');
  assert.equal(getGeminiModelPreferences(key).lastSuccessfulModelId, 'gemini-2.5-flash');
});

test('report auto mode falls back after timeout without retrying the timed-out model', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;
  const key = 'synthetic-report-timeout-key';
  setGeminiApiKey(key);
  storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify({
    keyFingerprint: computeApiKeyFingerprint(key),
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
    models: [
      { id: DEFAULT_GEMINI_MODEL, supportsJsonMode: true, inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-flash', supportsJsonMode: true, inputTokenLimit: 100000, outputTokenLimit: 8192 }
    ]
  }));
  const endpoints = [];
  globalThis.fetch = async (url, options) => {
    endpoints.push(url);
    if (url.includes(DEFAULT_GEMINI_MODEL)) {
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ growth: 'Tumbuh sesuai hasil pengukuran.' }) }] } }] });
  };

  const draft = await generateStudentReportWithAI({
    apiKey: key,
    reportContext: { selectedSections: { learning: false, growth: true } },
    retryOptions: { backoffMs: [1], maxRetries: 1, maxJitterMs: 0, timeoutMs: 10 },
    queueOptions: { pacingMs: 0 }
  });
  assert.deepEqual(endpoints.map((url) => url.match(/models\/([^:]+)/)[1]), [DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash']);
  assert.deepEqual(draft._aiMetadata.attemptedModels, [DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash']);
  assert.match(draft._aiMetadata.fallbackReason, /timeout/);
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

test('batch pauses on quota without rotation and retains an automatic fallback for later students', async () => {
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

  // Part B: A transient 503 retries the same model once, then succeeds on one alternate.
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
      JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
      calls.push({ url });
      if (url.includes(DEFAULT_GEMINI_MODEL) && calls.length >= 2 && calls.length <= 3) {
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

    assert.equal(ui.batchState.successCount, 3);
    assert.equal(ui.batchState.failedCount, 0);
    assert.equal(ui.batchState.unprocessedCount, 0);
    assert.deepEqual(calls.slice(0, 3).map((c) => c.url.includes(DEFAULT_GEMINI_MODEL)), [true, true, true]);
    assert.ok(calls.slice(3).every((c) => c.url.includes('gemini-2.5-flash')));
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

test('P2.1 pre-generate discovery runs once when missing/expired, never per student in batch, and respects timeout and AbortSignal', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  const key = 'synthetic-pre-discover-key';
  setGeminiApiKey(key);

  let discoveryCalls = 0;
  let generateCalls = 0;
  const stages = [];
  globalThis.fetch = async (url) => {
    if (url.includes('/v1beta/models?')) {
      discoveryCalls++;
      return Response.json({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent'],
            inputTokenLimit: 1048576,
            outputTokenLimit: 8192
          }
        ]
      });
    }
    generateCalls++;
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              strengths: 'Gerak seimbang.',
              developing: 'Tempo.',
              teacherAction: 'Latihan rutin.',
              parentSupport: 'Dukungan rumah.',
              growth: '',
              nutritionAdvice: '',
              teacherNote: ''
            })
          }]
        }
      }]
    });
  };

  // First call with missing catalog runs discovery once before generate
  const draft1 = await generateStudentReportWithAI({
    apiKey: key,
    reportContext: { selectedSections: { learning: true, growth: false } },
    queueOptions: { pacingMs: 0 },
    onDiagnosticStage: (stage) => stages.push(stage)
  });
  assert.equal(discoveryCalls, 1);
  assert.equal(generateCalls, 1);
  assert.ok(stages.includes('MODEL_DISCOVERY'));
  assert.equal(draft1._aiMetadata.model, 'gemini-2.5-flash');
  assert.equal(draft1._aiMetadata.compatibilityLevel, 'verified');

  // Second call uses fresh cached catalog (0 additional discovery calls)
  const ensuredFresh = await ensureGeminiModelCatalog({ apiKey: key });
  assert.equal(ensuredFresh.discoveryStatus, 'CACHE_HIT');
  await generateStudentReportWithAI({
    apiKey: key,
    reportContext: { selectedSections: { learning: true, growth: false } },
    queueOptions: { pacingMs: 0 }
  });
  assert.equal(discoveryCalls, 1);
  assert.equal(generateCalls, 2);

  // Expired catalog refreshes once via ensureGeminiModelCatalog
  const cachedEntry = JSON.parse(storage.getItem(MODEL_CATALOG_CACHE_KEY));
  cachedEntry.expiresAt = Date.now() - 1000;
  storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify(cachedEntry));
  const ensuredExpired = await ensureGeminiModelCatalog({ apiKey: key });
  assert.equal(ensuredExpired.discoveryStatus, 'DISCOVERED');
  assert.equal(discoveryCalls, 2);

  // Discovery timeout terminates cleanly without hanging
  storage.removeItem(MODEL_CATALOG_CACHE_KEY);
  globalThis.fetch = async (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  await assert.rejects(
    generateStudentReportWithAI({
      apiKey: key,
      reportContext: { selectedSections: { learning: false, growth: true } },
      discoveryOptions: { timeoutMs: 30 },
      queueOptions: { pacingMs: 0 }
    }),
    (err) => err.code === 'AI_REQUEST_TIMEOUT'
  );

  // AbortSignal cancels discovery cleanly
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(
    discoverGeminiModels({ apiKey: key, forceRefresh: true, signal: controller.signal, timeoutMs: 5000 }),
    (err) => err.code === 'BATCH_CANCELLED' && err.isCancelled === true
  );

  // Batch with missing catalog discovers ONLY ONCE before looping 3 students
  const source = createInitialState();
  const classId = 'cls-batch-disc';
  source.classes = [{ id: classId, name: '3A', grade: 3, status: 'active' }];
  source.academicYears = [{ id: 'y1', name: '2026' }];
  source.semesters = [{ id: 's1', name: '1', academicYearId: 'y1' }];
  source.activeAcademicYearId = 'y1';
  source.activeSemesterId = 's1';
  source.students = [
    { id: 'b-1', name: 'Satu', classId, gender: 'male', birthDate: '2017-01-01' },
    { id: 'b-2', name: 'Dua', classId, gender: 'female', birthDate: '2017-02-01' },
    { id: 'b-3', name: 'Tiga', classId, gender: 'male', birthDate: '2017-03-01' }
  ];
  source.assessmentDefinitions = [{ id: 'd1', method: 'rubric' }];
  source.assessmentSessions = [{
    id: 'as-disc',
    classId,
    title: 'Senam',
    definitionId: 'd1',
    date: '2026-09-01',
    itemsSnapshot: [{ id: 'i1', prompt: 'Guling', rubricScale: 3, rubricLevels: [{ level: 3, label: 'Baik', desc: 'Lancar' }] }]
  }];
  source.assessmentResults = source.students.map((s) => ({
    id: `r-${s.id}`,
    studentId: s.id,
    assessmentSessionId: 'as-disc',
    definitionId: 'd1',
    itemResults: [{ itemId: 'i1', rubricLevel: 3 }]
  }));

  const env = installReportTestEnvironment(source);
  setGeminiApiKey('synthetic-batch-disc-key');
  const app = await import(`../src/app.js?p21-batch-disc=${Date.now()}`);
  const ui = {
    selectedClassId: classId,
    mode: 'detail',
    activeTab: 'reports',
    batchReportSelection: { assessmentSessionIds: ['as-disc'], includeGrowth: false, includeObservations: false },
    batchScoringConfig: { enabled: false },
    batchReportDetails: { enabled: true, descriptions: true }
  };
  let batchDiscoveryCount = 0;
  let batchGenerateCount = 0;
  globalThis.fetch = async (url) => {
    if (url.includes('/v1beta/models?')) {
      batchDiscoveryCount++;
      return Response.json({
        models: [
          {
            name: 'models/gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            supportedGenerationMethods: ['generateContent'],
            inputTokenLimit: 1048576,
            outputTokenLimit: 8192
          }
        ]
      });
    }
    batchGenerateCount++;
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              strengths: 'Baik.',
              developing: 'Terus berlatih.',
              teacherAction: 'Pantau latihan.',
              parentSupport: 'Dukung latihan.',
              growth: '',
              nutritionAdvice: '',
              teacherNote: ''
            })
          }]
        }
      }]
    });
  };
  const screen = renderClassesScreen(
    { ...env.read(), uiState: { classes: ui } },
    { ...app.actions, aiRetryOptions: { backoffMs: [1], maxJitterMs: 0 }, aiQueueOptions: { pacingMs: 0 } }
  );
  await findReportButton(screen, 'Generate Semua Laporan').click();
  await waitForReportBatch(ui);
  assert.equal(batchDiscoveryCount, 1);
  assert.equal(batchGenerateCount, 3);
  assert.equal(ui.batchState.successCount, 3);
});

test('P2.1 compatibility tiers, token capacity limits, NO_COMPATIBLE_MODEL removal of incompatible fallback, and candidate revalidation before consent', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  const key = 'synthetic-compat-tier-key';
  setGeminiApiKey(key);

  const needs = estimateRequiredTokens({ promptChars: 12000, feature: 'report' });
  assert.ok(needs.requiredInputTokens >= 4000);
  assert.ok(needs.requiredOutputTokens >= 2048);

  const smallModel = {
    id: 'gemini-2.5-flash-tiny',
    supportsJsonMode: true,
    supportsJsonSchema: true,
    inputTokenLimit: 2048,
    outputTokenLimit: 8192
  };
  const healthyModel = {
    id: 'gemini-2.5-flash',
    tier: 'flash',
    isFlash: true,
    isStable: true,
    supportsJsonMode: true,
    supportsJsonSchema: true,
    inputTokenLimit: 1048576,
    outputTokenLimit: 8192,
    autoScore: 6600
  };

  assert.equal(
    evaluateModelCompatibility(smallModel, { apiKey: key, requiredInputTokens: needs.requiredInputTokens, requiredOutputTokens: needs.requiredOutputTokens }).level,
    'incompatible'
  );
  assert.equal(
    evaluateModelCompatibility(healthyModel, { apiKey: key, requiredInputTokens: needs.requiredInputTokens, requiredOutputTokens: needs.requiredOutputTokens }).level,
    'estimated'
  );

  // When all catalog models are incompatible, resolveGeminiModel returns no_compatible_model and getAlternativeModelCandidates returns []
  const noCompatResolved = resolveGeminiModel({
    apiKey: key,
    catalog: { models: [smallModel] },
    prefs: { mode: 'auto' },
    requiredInputTokens: needs.requiredInputTokens,
    requiredOutputTokens: needs.requiredOutputTokens
  });
  assert.equal(noCompatResolved.availabilityStatus, 'no_compatible_model');
  assert.equal(noCompatResolved.isAvailable, false);
  assert.deepEqual(
    getAlternativeModelCandidates({
      apiKey: key,
      catalog: { models: [smallModel] },
      requiredInputTokens: needs.requiredInputTokens,
      requiredOutputTokens: needs.requiredOutputTokens
    }),
    []
  );

  // generateStudentReportWithAI throws NO_COMPATIBLE_MODEL when catalog contains only incompatible models
  storage.setItem(
    MODEL_CATALOG_CACHE_KEY,
    JSON.stringify({
      keyFingerprint: computeApiKeyFingerprint(key),
      fetchedAt: new Date().toISOString(),
      expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
      models: [smallModel]
    })
  );
  await assert.rejects(
    generateStudentReportWithAI({
      apiKey: key,
      reportContext: { selectedSections: { learning: true, growth: false } },
      queueOptions: { pacingMs: 0 }
    }),
    (err) => err.code === 'NO_COMPATIBLE_MODEL'
  );

  // Runtime incompatibility marking + catalog refresh on 404 + revalidation before user consent
  recordGeminiModelCompatibility(key, DEFAULT_GEMINI_MODEL, 'incompatible', { httpStatus: 404, reason: 'Not found' });
  const compatEval = evaluateModelCompatibility({ id: DEFAULT_GEMINI_MODEL, supportsJsonMode: true }, { apiKey: key });
  assert.equal(compatEval.level, 'incompatible');

  // Seed fresh catalog with gemini-2.5-flash, then simulate expired cache where refreshed catalog drops deprecated model
  storage.setItem(
    MODEL_CATALOG_CACHE_KEY,
    JSON.stringify({
      keyFingerprint: computeApiKeyFingerprint(key),
      fetchedAt: new Date(Date.now() - MODEL_CATALOG_TTL_MS - 5000).toISOString(),
      expiresAt: Date.now() - 1000,
      models: [healthyModel, { ...healthyModel, id: 'gemini-2.0-flash-deprecated', autoScore: 5000 }]
    })
  );
  globalThis.fetch = async (url) => {
    assert.ok(url.includes('/v1beta/models?'));
    return Response.json({
      models: [
        {
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          supportedGenerationMethods: ['generateContent'],
          inputTokenLimit: 1048576,
          outputTokenLimit: 8192
        }
      ]
    });
  };
  const invalidReval = await validateAlternativeModelCandidate({
    apiKey: key,
    modelId: 'gemini-2.0-flash-deprecated'
  });
  assert.equal(invalidReval.valid, false);
  const validReval = await validateAlternativeModelCandidate({
    apiKey: key,
    modelId: 'gemini-2.5-flash'
  });
  assert.equal(validReval.valid, true);
  assert.equal(validReval.model.id, 'gemini-2.5-flash');
});

test('P2.1 distinguishes 4 rate limit categories, enforces Retry-After cooldown across calls, and resets cooldown on key change', async () => {
  const storage = createMemoryStorage();
  globalThis.window = { localStorage: storage };
  globalThis.localStorage = storage;

  assert.equal(
    classifyRateLimit({ httpStatus: 429, googleMessage: 'Quota exceeded for quota metric Generate requests per minute' }).category,
    'rate_limit_per_minute'
  );
  assert.equal(
    classifyRateLimit({ httpStatus: 429, googleMessage: 'GenerateRequestsPerDay limit exceeded per day' }).category,
    'quota_daily_exhausted'
  );
  assert.equal(
    classifyRateLimit({ httpStatus: 429, googleMessage: 'You exceeded your current quota, check plan and billing.' }).category,
    'quota_billing'
  );
  // Generic quota exceeded must NOT overclaim as daily exhaustion
  const unid = classifyRateLimit({ httpStatus: 429, googleStatus: 'RESOURCE_EXHAUSTED', googleMessage: 'Quota exceeded.' });
  assert.equal(unid.category, 'quota_unidentified');
  assert.equal(unid.isQuotaExhausted, false);

  const key1 = 'synthetic-cooldown-key-1';
  const key2 = 'synthetic-cooldown-key-2';
  setGeminiApiKey(key1);
  storage.setItem(
    MODEL_CATALOG_CACHE_KEY,
    JSON.stringify({
      keyFingerprint: computeApiKeyFingerprint(key1),
      fetchedAt: new Date().toISOString(),
      expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
      models: [
        { id: DEFAULT_GEMINI_MODEL, tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 16000 },
        { id: 'gemini-2.5-flash', tier: 'flash', isFlash: true, isStable: true, supportsJsonMode: true, supportsJsonSchema: true, autoScore: 6600 }
      ]
    })
  );

  // 1) HTTP 429 with Retry-After: 1 must NOT switch models and sets cooldown for key1
  let callTimes = [];
  let attempt = 0;
  globalThis.fetch = async (url) => {
    assert.ok(url.includes(DEFAULT_GEMINI_MODEL));
    callTimes.push(Date.now());
    attempt++;
    if (attempt === 1) {
      return Response.json(
        { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } },
        { status: 429, headers: { 'retry-after': '1' } }
      );
    }
    return Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ growth: 'Terpantau.', nutritionAdvice: 'Aktif rutin.' }) }] } }]
    });
  };

  await assert.rejects(
    generateStudentReportWithAI({
      apiKey: key1,
      reportContext: { selectedSections: { learning: false, growth: true } },
      queueOptions: { pacingMs: 0 }
    }),
    (err) => err.httpStatus === 429 && err.rateLimitCategory === 'quota_unidentified' && err.retryAfterSeconds === 1
  );
  assert.equal(getApiKeyCooldown(key1).active, true);
  assert.equal(getApiKeyCooldown(key2).active, false);

  // Next request on key1 waits for Retry-After cooldown & emits RATE_LIMIT_COOLDOWN_WAITING
  const waitStages = [];
  const res = await generateStudentReportWithAI({
    apiKey: key1,
    reportContext: { selectedSections: { learning: false, growth: true } },
    queueOptions: { pacingMs: 0 },
    onDiagnosticStage: (stage) => waitStages.push(stage)
  });
  assert.equal(res.growth, 'Terpantau.');
  assert.ok(waitStages.includes('RATE_LIMIT_COOLDOWN_WAITING'));
  assert.ok(callTimes.length === 2 && callTimes[1] - callTimes[0] >= 800);

  // Explicit key change clears old cooldown
  setApiKeyCooldown(key1, { retryAfterSeconds: 30 });
  assert.equal(getApiKeyCooldown(key1).active, true);
  setGeminiApiKey(key2);
  assert.equal(getApiKeyCooldown(key1).active, false);
});

