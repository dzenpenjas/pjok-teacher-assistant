import test from 'node:test';
import assert from 'node:assert/strict';
import { installReportTestEnvironment, findReportButton, waitForReportBatch } from './helpers/report-test-environment.js';
import { createInitialState } from '../src/data/schema.js';
import { renderClassesScreen } from '../src/ui/classes-screen.js';
import { createFinalReportPage } from '../src/ui/final-report-page-builder.js';
import { formatAiDiagnosticText } from '../src/services/ai-diagnostic-service.js';
import { sharedAiRequestQueue } from '../src/services/ai-request-queue.js';
import {
  DEFAULT_GEMINI_MODEL,
  MODEL_CATALOG_CACHE_KEY,
  MODEL_CATALOG_TTL_MS,
  computeApiKeyFingerprint
} from '../src/services/gemini-model-service.js';

let serial = 0;
function fixture() {
  const n = ++serial;
  const classId = `class-test-${n}`;
  const data = createInitialState();
  data.classes = [{ id: classId, name: '1A', grade: 1, status: 'active' }];
  data.academicYears = [{ id: 'year-test', name: '2026-2027' }];
  data.semesters = [{ id: 'semester-test', name: '1', academicYearId: 'year-test' }];
  data.activeAcademicYearId = 'year-test';
  data.activeSemesterId = 'semester-test';
  data.students = Array.from({ length: 6 }, (_, i) => ({
    id: `student-test-${n}-${i}`,
    name: `Synthetic Student ${i + 1}`,
    classId,
    gender: 'male',
    birthDate: '2019-02-01'
  }));
  data.assessmentDefinitions = [{ id: 'def-test', method: 'rubric' }];
  data.assessmentSessions = ['Lisan', 'Praktik'].map((method, i) => ({
    id: `assessment-${n}-${i}`,
    classId,
    title: `UTS PJOK Kelas 1 - ${method}`,
    definitionId: 'def-test',
    date: '2026-09-01',
    itemsSnapshot: [
      {
        id: `item-${i}`,
        prompt: `Gerak uji ${i}`,
        rubricScale: 5,
        rubricLevels: [
          { level: 3, label: 'Berkembang', desc: `Deskripsi terpilih ${i}` },
          { level: 4, label: 'Baik', desc: 'Deskripsi lain tidak dipilih' }
        ]
      }
    ]
  }));
  data.assessmentResults = data.students.flatMap((s, index) =>
    index === 5
      ? []
      : data.assessmentSessions.map((a, i) => ({
          id: `result-${s.id}-${i}`,
          studentId: s.id,
          assessmentSessionId: a.id,
          definitionId: 'def-test',
          numericScore: 60,
          itemResults: [{ itemId: `item-${i}`, rubricLevel: 3, note: 'Perlu waktu menjelaskan konsep.' }],
          note: 'Latihan keseimbangan saat berdiri satu kaki.'
        }))
  );
  data.growthRecords = data.students.map((s) => ({
    id: `growth-${s.id}`,
    studentId: s.id,
    date: '2026-09-01',
    heightCm: '120',
    weightKg: '24'
  }));
  return data;
}

const narrative = {
  strengths: 'Capaian gerak yang tercatat.',
  developing: 'Latihan bertahap diperlukan.',
  teacherAction: 'Guru mendampingi latihan.',
  parentSupport: 'Keluarga mendukung latihan.',
  growth: 'Pengukuran tersedia untuk pemantauan.',
  nutritionAdvice: 'Kebiasaan sehat sesuai kebutuhan.',
  teacherNote: ''
};

function provider(body = narrative) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }]
    }),
    { status: 200 }
  );
}

function reject400(reason) {
  return new Response(
    JSON.stringify({
      error: {
        code: reason === 'API_KEY_INVALID' ? 'AUTH_ERROR' : 'INVALID_ARGUMENT',
        httpStatus: 400,
        isApiKeyError: reason === 'API_KEY_INVALID',
        status: 'INVALID_ARGUMENT',
        details: reason
          ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }]
          : [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'config.unknown' }] }],
        message: 'API error (400): [INVALID_ARGUMENT] Request contains an invalid argument.'
      }
    }),
    { status: 400 }
  );
}

async function setup({ fetchResponse = () => provider(), asyncSave = false, onSave, sourceState, aiRetryOptions, aiQueueOptions, apiKey = 'synthetic-key' } = {}) {
  const source = sourceState || fixture();
  if (sourceState) serial++;
  const env = installReportTestEnvironment(source);
  env.storage.setItem('pjok_gemini_api_key', apiKey);
  const app = await import(`../src/app.js?batch-test=${serial}`);
  const ui = {
    selectedClassId: source.classes[0].id,
    mode: 'detail',
    activeTab: 'reports',
    batchReportSelection: {
      assessmentSessionIds: source.assessmentSessions.map((a) => a.id),
      includeGrowth: true,
      includeObservations: false
    },
    batchScoringConfig: { enabled: false },
    batchReportDetails: { enabled: true, descriptions: true }
  };
  const state = { ...env.read(), uiState: { classes: ui } };
  const requests = [];
  const endpoints = [];
  let active = 0;
  let maxConcurrency = 0;
  const saved = [];
  globalThis.fetch = async (endpoint, options) => {
    endpoints.push(endpoint);
    const requestUrl = new URL(endpoint);
    assert.equal(requestUrl.origin, 'https://generativelanguage.googleapis.com');
    assert.match(requestUrl.pathname, /^\/v1beta\/models\/[\w.-]+:generateContent$/);
    assert.equal(options.headers['x-goog-api-key'], apiKey);
    active++;
    maxConcurrency = Math.max(maxConcurrency, active);
    try {
      const body = JSON.parse(options.body);
      const prompt = body.contents[0].parts[0].text;
      const context = JSON.parse(prompt.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
      requests.push(context);
      return await fetchResponse(context, requests.length, { env, state, ui, endpoint, options });
    } finally {
      active--;
    }
  };
  const save = (report) => {
    if (onSave) {
      const failure = onSave(report);
      if (failure) return failure;
    }
    const result = app.actions.saveStudentReport(report);
    if (result.success) saved.push(report);
    return result;
  };
  const screen = renderClassesScreen(state, {
    ...app.actions,
    aiRetryOptions: aiRetryOptions || { backoffMs: [5, 10, 15], maxJitterMs: 0 },
    aiQueueOptions: aiQueueOptions || { pacingMs: 0 },
    aiDiscoveryOptions: { autoDiscover: false },
    saveStudentReport: asyncSave
      ? async (report) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return save(report);
        }
      : save
  });
  return {
    source,
    env,
    ui,
    state,
    screen,
    requests,
    endpoints,
    saved,
    get maxConcurrency() {
      return maxConcurrency;
    },
    async click(label) {
      const button = findReportButton(screen, label);
      assert.ok(button, `Missing test action: ${label}`);
      await button.click();
      await waitForReportBatch(ui);
    }
  };
}

const originalFetch = globalThis.fetch;
const originalError = console.error;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalError;
  sharedAiRequestQueue._resetForTesting();
});

test('sequential batch builds exact contexts, awaits storage, and keeps detail evidence in final report', async () => {
  const h = await setup({ asyncSave: true });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.ui.batchState.failedCount, 0);
  assert.equal(h.maxConcurrency, 1);
  assert.equal(h.requests.length, 6);
  assert.ok(h.requests.every((context) => !('id' in context.student) && !('name' in context.student)));
  assert.equal(h.saved.length, 6);
  const stored = h.env.read().studentReports;
  assert.equal(stored.length, 6);
  for (const report of stored) {
    assert.equal(report.academicYearId, 'year-test');
    assert.equal(report.semesterId, 'semester-test');
    const c = report.reportContext;
    assert.ok(c.reportDetails.enabled && c.reportDetails.descriptions);
    assert.equal(c.observations.length, 0);
    assert.equal(c.reportScoring.enabled, false);
    assert.ok(c.assessments.every((a) => h.source.assessmentSessions.some((s) => s.id === a.assessmentSessionId)));
    for (const a of c.assessments) {
      assert.equal(a.items[0].rubricLevel, 3);
      assert.ok(a.items[0].rubricDescription.startsWith('Deskripsi terpilih'));
    }
    const page = createFinalReportPage({
      student: h.source.students.find((s) => s.id === report.studentId),
      draft: report.draft,
      reportContext: c
    });
    if (c.assessments.length) {
      assert.ok(page.textContent.includes('Detail Nilai Asesmen'));
      assert.ok(page.textContent.includes('Deskripsi terpilih'));
      assert.ok(page.textContent.includes('Latihan keseimbangan saat berdiri satu kaki.'));
    } else assert.equal(report.draft.strengths, '');
  }
});

test('three failed auto candidates pause before the next student and expose anonymous diagnostics', async () => {
  console.error = () => {};
  const h = await setup({
    fetchResponse: () => Response.json(
      { error: { status: 'UNAVAILABLE', message: 'Temporary provider outage' } },
      { status: 503 }
    )
  });
  h.env.storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify({
    keyFingerprint: computeApiKeyFingerprint('synthetic-key'),
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
    models: [
      { id: DEFAULT_GEMINI_MODEL, inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-flash', inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-pro', inputTokenLimit: 100000, outputTokenLimit: 8192 }
    ]
  }));
  await h.click('Generate Semua Laporan');
  assert.equal(h.endpoints.length, 6);
  assert.deepEqual([...new Set(h.endpoints.map((url) => url.match(/models\/([^:]+)/)[1]))], [
    DEFAULT_GEMINI_MODEL,
    'gemini-2.5-flash',
    'gemini-2.5-pro'
  ]);
  assert.equal(h.ui.batchState.successCount, 0);
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 5);
  assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
  assert.equal(h.ui.batchState.diagnostic.attemptedModels.length, 3);
  assert.match(h.ui.batchState.diagnostic.pauseReason, /semua model kompatibel/);
  assert.ok(!JSON.stringify(h.ui.batchState.diagnostic).includes('Synthetic Student'));
  assert.ok(!('studentId' in h.ui.batchState.diagnostic));
  assert.ok(!('studentName' in h.ui.batchState.diagnostic));
});

test('timeouts cool down failed candidates and pause before requesting the next student', async () => {
  console.error = () => {};
  const apiKey = 'synthetic-key-timeout-batch';
  const h = await setup({
    apiKey,
    aiRetryOptions: { backoffMs: [1], maxRetries: 1, maxJitterMs: 0, timeoutMs: 10 },
    fetchResponse: (_context, _index, { options }) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })
  });
  h.env.storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify({
    keyFingerprint: computeApiKeyFingerprint(apiKey),
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
    models: [
      { id: DEFAULT_GEMINI_MODEL, inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-flash', inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-pro', inputTokenLimit: 100000, outputTokenLimit: 8192 }
    ]
  }));
  await h.click('Generate Semua Laporan');
  assert.equal(h.endpoints.length, 3);
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 5);
  assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
  assert.equal(h.ui.batchState.diagnostic.lastFailure.errorCode, 'AI_REQUEST_TIMEOUT');
  assert.equal(h.ui.batchState.diagnostic.attemptedModels.length, 3);
  assert.equal(h.ui.batchState.diagnostic.cooldownModels.length, 3);
});

test('three invalid requests halt; resume and retry retain frozen settings and finish all students', async () => {
  console.error = () => {};
  let fail = true;
  const h = await setup({ fetchResponse: () => (fail ? reject400() : provider()) });
  await h.click('Generate Semua Laporan');
  assert.equal(h.requests.length, 3);
  assert.equal(h.ui.batchState.failedCount, 3);
  assert.equal(h.ui.batchState.unprocessedCount, 3);
  assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
  assert.ok(formatAiDiagnosticText(h.ui.batchState.diagnostic).includes('config.unknown'));
  h.ui.batchReportSelection = { assessmentSessionIds: [], includeGrowth: false, includeObservations: true };
  h.ui.batchScoringConfig = { enabled: true, minScore: 80, maxScore: 90 };
  h.ui.batchReportDetails = { enabled: false, descriptions: false };
  fail = false;
  await h.click('Lanjutkan Belum Diproses');
  assert.equal(h.ui.batchState.successCount, 3);
  assert.equal(h.ui.batchState.failedCount, 3);
  assert.equal(h.ui.batchState.unprocessedCount, 0);
  await h.click('Coba Lagi yang Gagal');
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.ui.batchState.failedCount, 0);
  assert.equal(h.requests.length, 9);
  for (const c of h.requests) {
    assert.ok(c.growth.length > 0);
    assert.equal(c.observations.length, 0);
    assert.equal(c.reportScoring.enabled, false);
    assert.equal(c.reportDetails, undefined);
  }
  for (const report of h.saved) {
    assert.equal(report.reportContext.reportScoring.enabled, false);
    assert.ok(report.reportContext.reportDetails.enabled && report.reportContext.reportDetails.descriptions);
  }
});

test('API_KEY_INVALID reason halts after one request and is retained in last failure', async () => {
  console.error = () => {};
  const h = await setup({ fetchResponse: () => reject400('API_KEY_INVALID') });
  await h.click('Generate Semua Laporan');
  assert.equal(h.requests.length, 1);
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 5);
  assert.equal(h.ui.batchState.diagnostic.errorCode, 'AUTH_ERROR');
  assert.equal(h.ui.batchState.diagnostic.lastFailure.googleReason, 'API_KEY_INVALID');
});

test('invalid narrative is not saved, and failed-only retry saves it once corrected', async () => {
  console.error = () => {};
  let fail = true;
  const h = await setup({
    fetchResponse: (c, index) => (fail && index === 2 ? provider({ ...narrative, strengths: '' }) : provider())
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.saved.length, 5);
  assert.equal(h.ui.batchState.diagnostic.lastFailure.failureStage, 'RESPONSE_PARSING');
  fail = false;
  await h.click('Coba Lagi yang Gagal');
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.env.read().studentReports.length, 6);
  assert.equal(h.requests.length, 7);
});

test('save failure is reported and retry restores persistence without duplicating reports', async () => {
  console.error = () => {};
  let fail = true;
  let failWrites = false;
  const h = await setup({
    onSave: (report) => {
      failWrites = fail && report.studentId.endsWith('-1');
    }
  });
  const setItem = h.env.storage.setItem;
  h.env.storage.setItem = (key, value) => {
    if (failWrites && key === 'pjokTeacherAssistant.state') throw new Error('Synthetic storage failure');
    setItem(key, value);
  };
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.env.read().studentReports.length, 5);
  assert.equal(h.ui.batchState.diagnostic.lastFailure.failureStage, 'REPORT_SAVING');
  fail = false;
  await h.click('Coba Lagi yang Gagal');
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.env.read().studentReports.length, 6);
});

test('period change during API wait cannot relabel reports into the new active period', async () => {
  const h = await setup({
    fetchResponse: (c, index, { env }) => {
      if (index === 1) {
        const state = env.read();
        state.activeAcademicYearId = 'other-year';
        state.activeSemesterId = 'other-semester';
        env.storage.setItem('pjokTeacherAssistant.state', JSON.stringify(state));
      }
      return provider();
    }
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.successCount, 6);
  assert.ok(h.env.read().studentReports.every((r) => r.academicYearId === 'year-test' && r.semesterId === 'semester-test'));
});

test('continuation rejects a changed active period without another API request', async () => {
  console.error = () => {};
  const h = await setup({ fetchResponse: () => reject400() });
  await h.click('Generate Semua Laporan');
  const state = h.env.read();
  state.activeSemesterId = 'different-semester';
  h.env.storage.setItem('pjokTeacherAssistant.state', JSON.stringify(state));
  h.state.activeSemesterId = 'different-semester';
  await h.click('Coba Lagi yang Gagal');
  assert.equal(h.requests.length, 3);
  assert.ok(globalThis.document.body.textContent.includes('periode telah berubah'));
});

test('429 stops immediately; one exhausted 503 retry pauses batch and preserves remaining students', async () => {
  console.error = () => {};
  for (const [status, expectedRequests] of [
    [429, 1],
    [503, 2]
  ]) {
    let fail = true;
    const h = await setup({
      fetchResponse: () =>
        fail
          ? new Response(
              JSON.stringify({
                error: {
                  code: status === 429 ? 'RATE_LIMIT_EXCEEDED' : 'AI_SERVER_ERROR',
                  httpStatus: status,
                  status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
                  message: 'Synthetic provider limit'
                }
              }),
              { status }
            )
          : provider()
    });
    await h.click('Generate Semua Laporan');
    assert.equal(h.requests.length, expectedRequests);
    assert.equal(h.ui.batchState.failedCount, 1);
    assert.equal(h.ui.batchState.unprocessedCount, 5);
    assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
    if (status === 503) {
      assert.equal(h.ui.batchState.diagnostic.lastFailure.retryCount, 1);
      assert.equal(h.ui.batchState.diagnostic.lastFailure.attemptCount, 2);
      assert.equal(h.ui.batchState.diagnostic.lastFailure.retryExhausted, true);
    }
    fail = false;
    await h.click('Lanjutkan Belum Diproses');
    await h.click('Coba Lagi yang Gagal');
    assert.equal(h.ui.batchState.successCount, 6);
    assert.equal(h.ui.batchState.unprocessedCount, 0);
  }
});

test('404 model failure retains Google metadata and never masquerades as authentication', async () => {
  console.error = () => {};
  const h = await setup({
    fetchResponse: () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'MODEL_NOT_FOUND',
            httpStatus: 404,
            status: 'NOT_FOUND',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'MODEL_NOT_FOUND' },
              { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'model' }] }
            ],
            message: 'Model unavailable'
          }
        }),
        { status: 404 }
      )
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.diagnostic.lastFailure.errorCode, 'MODEL_NOT_FOUND');
  assert.equal(h.ui.batchState.diagnostic.lastFailure.googleReason, 'MODEL_NOT_FOUND');
  assert.deepEqual(h.ui.batchState.diagnostic.lastFailure.googleFields, ['model']);
  assert.equal(h.requests.length, 1);
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 5);
  assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
});

test('external backup: isolated class batch preserves settings, halts, resumes and saves without duplicates', { skip: !process.env.PJOK_REPORT_TEST_BACKUP }, async () => {
  console.error = () => {};
  const { readFile } = await import('node:fs/promises');
  const backup = JSON.parse(await readFile(process.env.PJOK_REPORT_TEST_BACKUP, 'utf8'));
  const room = backup.classes.find((c) => c.name === 'Kelas 1A');
  assert.ok(room);
  const source = structuredClone(backup);
  source.classes = [room];
  source.students = source.students.filter((s) => s.classId === room.id);
  source.assessmentSessions = source.assessmentSessions.filter(
    (s) => s.classId === room.id && /^UTS PJOK Kelas 1 - (Lisan|Praktik)$/.test(s.title)
  );
  assert.equal(source.assessmentSessions.length, 2);
  assert.ok(source.students.length > 3);
  for (const [status, limit] of [
    [429, 1],
    [503, 1]
  ]) {
    let fail = true;
    const h = await setup({
      sourceState: structuredClone(source),
      fetchResponse: () =>
        fail
          ? new Response(
              JSON.stringify({
                error: {
                  code: status === 429 ? 'RATE_LIMIT_EXCEEDED' : 'AI_SERVER_ERROR',
                  httpStatus: status,
                  status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
                  message: 'Synthetic provider failure'
                }
              }),
              { status }
            )
          : provider()
    });
    await h.click('Generate Semua Laporan');
    assert.deepEqual(
      [
        h.ui.batchState.successCount,
        h.ui.batchState.failedCount,
        h.ui.batchState.skippedCount,
        h.ui.batchState.unprocessedCount
      ],
      [0, limit, 0, source.students.length - limit]
    );
    assert.deepEqual(h.env.read().studentReports, backup.studentReports);
    h.ui.batchReportSelection = { assessmentSessionIds: [], includeGrowth: false, includeObservations: true };
    h.ui.batchReportDetails = { enabled: false, descriptions: false };
    h.ui.batchScoringConfig = { enabled: true, minScore: 80, maxScore: 90 };
    fail = false;
    await h.click('Lanjutkan Belum Diproses');
    const failedBeforeRetry = h.ui.batchState.failedCount;
    const before = h.requests.length;
    await h.click('Coba Lagi yang Gagal');
    assert.equal(h.requests.length - before, failedBeforeRetry);
    assert.deepEqual(
      [
        h.ui.batchState.successCount,
        h.ui.batchState.failedCount,
        h.ui.batchState.skippedCount,
        h.ui.batchState.unprocessedCount
      ],
      [source.students.length, 0, 0, 0]
    );
    for (const r of h.saved) {
      assert.equal(r.academicYearId, backup.activeAcademicYearId);
      assert.equal(r.semesterId, backup.activeSemesterId);
      assert.equal(r.reportContext.reportScoring.enabled, false);
      assert.equal(r.reportContext.observations.length, 0);
      assert.ok(r.reportContext.reportDetails.enabled && r.reportContext.reportDetails.descriptions);
    }
    const stored = h.env.read().studentReports;
    for (const student of source.students) {
      assert.equal(
        stored.filter(
          (r) =>
            r.studentId === student.id &&
            r.classId === room.id &&
            r.academicYearId === backup.activeAcademicYearId &&
            r.semesterId === backup.activeSemesterId
        ).length,
        1
      );
    }
    const untouched = (r) =>
      r.classId !== room.id ||
      r.academicYearId !== backup.activeAcademicYearId ||
      r.semesterId !== backup.activeSemesterId;
    assert.deepEqual(stored.filter(untouched), backup.studentReports.filter(untouched));
    console.log(
      `External backup MOCK HTTP ${status}: halted 0/${limit}/0/${source.students.length - limit}; resumed ${h.ui.batchState.successCount}/0/0/0; persisted ${h.saved.length}`
    );
  }
});

test('a successful response resets the consecutive non-retryable 500 server failure counter', async () => {
  console.error = () => {};
  const h = await setup({
    fetchResponse: (_, index) =>
      [1, 2, 4, 5].includes(index)
        ? new Response(
            JSON.stringify({
              error: {
                code: 'AI_SERVER_ERROR',
                httpStatus: 500,
                status: 'INTERNAL',
                message: 'Synthetic server error'
              }
            }),
            { status: 500 }
          )
        : provider()
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.requests.length, 6);
  assert.equal(h.ui.batchState.successCount, 2);
  assert.equal(h.ui.batchState.failedCount, 4);
  assert.equal(h.ui.batchState.unprocessedCount, 0);
});

test('transient 503 recovers on retry mid-batch and saves once without duplicating reports', async () => {
  console.error = () => {};
  const apiKey = 'synthetic-key-transient-503-batch';
  const h = await setup({
    apiKey,
    fetchResponse: (_context, index) =>
      [2, 3].includes(index)
        ? Response.json(
            { error: { code: 'AI_SERVER_ERROR', status: 'UNAVAILABLE', message: 'Transient 503' } },
            { status: 503 }
          )
        : provider()
  });
  h.env.storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify({
    keyFingerprint: computeApiKeyFingerprint(apiKey),
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
    models: [
      { id: DEFAULT_GEMINI_MODEL, inputTokenLimit: 100000, outputTokenLimit: 8192 },
      { id: 'gemini-2.5-flash', inputTokenLimit: 100000, outputTokenLimit: 8192 }
    ]
  }));
  await h.click('Generate Semua Laporan');
  assert.equal(h.endpoints.length, 8);
  assert.deepEqual(
    h.endpoints.slice(1, 4).map((url) => url.match(/models\/([^:]+)/)[1]),
    [DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-2.5-flash']
  );
  assert.ok(h.endpoints.slice(3).every((url) => url.includes('gemini-2.5-flash')));
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.ui.batchState.failedCount, 0);
  assert.equal(h.saved.length, 6);
  assert.equal(h.env.read().studentReports.length, 6);
});

test('failing regeneration after retry exhaustion preserves previously saved report intact', async () => {
  console.error = () => {};
  const source = fixture();
  const student0 = source.students[0];
  const existingDraft = { ...narrative, strengths: 'Laporan tersimpan sebelumnya.' };
  source.studentReports = [
    {
      id: 'existing-rep-0',
      studentId: student0.id,
      classId: source.classes[0].id,
      academicYearId: 'year-test',
      semesterId: 'semester-test',
      draft: existingDraft,
      reportContext: { student: { id: student0.id }, selectedSections: { learning: true, growth: true } }
    }
  ];
  const h = await setup({
    sourceState: source,
    fetchResponse: () =>
      Response.json({ error: { status: 'UNAVAILABLE', message: 'Outage' } }, { status: 503 })
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.diagnostic.stage, 'BATCH_HALTED');
  const stored = h.env.read().studentReports;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].draft.strengths, 'Laporan tersimpan sebelumnya.');
});

test('corrupt student context data fails in isolation without halting remaining students', async () => {
  console.error = () => {};
  const source = fixture();
  const h = await setup({ sourceState: source });
  Object.defineProperty(h.state.students[1], 'gender', {
    configurable: true,
    get() {
      throw new Error('Corrupt gender field');
    }
  });
  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.successCount, 5);
  assert.equal(h.ui.batchState.failedCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 0);
  assert.equal(h.ui.batchState.diagnostic.lastFailure.errorCode, 'CONTEXT_BUILD_ERROR');
  assert.equal(h.env.read().studentReports.length, 5);
});

test('resume and retry never re-process already succeeded students, and cancel aborts retry wait cleanly', async () => {
  console.error = () => {};
  const h = await setup({
    aiRetryOptions: { backoffMs: [200, 200, 200], maxJitterMs: 0 },
    fetchResponse: () => provider()
  });
  let retryWaitCount = 0;
  let requestIndex = 0;
  globalThis.fetch = async (endpoint, options) => {
    const body = JSON.parse(options.body);
    const context = JSON.parse(body.contents[0].parts[0].text.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
    h.requests.push(context);
    requestIndex++;
    if (requestIndex === 2) {
      retryWaitCount++;
      if (retryWaitCount === 1) {
        setTimeout(() => {
          const cancelBtn = findReportButton(h.screen, 'Batalkan Batch');
          if (cancelBtn) cancelBtn.click();
        }, 10);
      }
      return Response.json({ error: { status: 'UNAVAILABLE', message: 'Busy' } }, { status: 503 });
    }
    return provider();
  };

  await h.click('Generate Semua Laporan');
  assert.equal(h.ui.batchState.successCount, 1);
  assert.equal(h.ui.batchState.unprocessedCount, 5);
  assert.equal(h.ui.batchState.diagnostic.errorCode, 'BATCH_CANCELLED');

  // Switch fetch to healthy and resume; the already saved first student must not be re-requested.
  const requestsBeforeResume = h.requests.length;
  globalThis.fetch = async (endpoint, options) => {
    const body = JSON.parse(options.body);
    const context = JSON.parse(body.contents[0].parts[0].text.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
    h.requests.push(context);
    return provider();
  };
  await h.click('Lanjutkan Belum Diproses');
  assert.equal(h.requests.length - requestsBeforeResume, 5);
  assert.equal(h.ui.batchState.successCount, 6);
  assert.equal(h.env.read().studentReports.length, 6);
});

test('single student draft is saved with growth through the personal Gemini key', async () => {
  const source = fixture();
  const env = installReportTestEnvironment(source);
  env.storage.setItem('pjok_gemini_api_key', 'synthetic-key');
  const app = await import(`../src/app.js?single-test=${serial}`);
  const student = source.students[0];
  const state = {
    ...env.read(),
    uiState: {
      classes: {
        selectedClassId: source.classes[0].id,
        mode: 'report-student',
        reportStudentId: student.id,
        reportSelection: {
          assessmentSessionIds: [source.assessmentSessions[0].id],
          growthRecordIds: [source.growthRecords[0].id],
          observationIds: []
        }
      }
    }
  };
  let requests = 0;
  globalThis.fetch = async (endpoint, options) => {
    assert.match(endpoint, /^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'], 'synthetic-key');
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    const context = JSON.parse(prompt.split('Data ReportContext siswa:\n')[1].split('\n\nPRINSIP SINTESIS')[0]);
    assert.equal(context.selectedSections.growth, true);
    requests++;
    return provider();
  };

  const screen = renderClassesScreen(state, {
    ...app.actions,
    aiQueueOptions: { pacingMs: 0 },
    aiDiscoveryOptions: { autoDiscover: false }
  });
  const button = findReportButton(screen, '✨ Buat Laporan AI');
  assert.ok(button);
  assert.equal(button.disabled, false);
  button.click();
  for (let attempt = 0; attempt < 20 && !env.read().studentReports?.length; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(requests, 1);
  const [saved] = env.read().studentReports;
  assert.equal(saved.studentId, student.id);
  assert.equal(saved.draft.growth, narrative.growth);
});
