import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_STAGES,
  DEFAULT_RETRY_BACKOFF_MS,
  getDiagnosticStageLabel,
  getFriendlyErrorMessage,
  formatAiDiagnosticText,
  isRetryableGeminiHttpStatus,
  calculateRetryDelayMs,
  createGeminiHttpError,
  executeGeminiWithRetry
} from '../src/services/ai-diagnostic-service.js';

test('getDiagnosticStageLabel returns appropriate Indonesian labels', () => {
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.BATCH_HALTED), 'Batch dihentikan sementara');
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.API_WAITING), 'Menunggu respons AI...');
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.API_RETRY_WAITING), 'Menunggu percobaan ulang AI...');
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.RESPONSE_PARSING), 'Memproses hasil AI...');
});

test('isRetryableGeminiHttpStatus retries strictly for 502, 503, and 504', () => {
  for (const s of [502, 503, 504]) {
    assert.equal(isRetryableGeminiHttpStatus(s), true);
  }
  for (const s of [200, 400, 401, 403, 404, 429, 500]) {
    assert.equal(isRetryableGeminiHttpStatus(s), false);
  }
});

test('calculateRetryDelayMs uses 2s, 4s, 8s exponential backoff plus bounded jitter', () => {
  assert.deepEqual(DEFAULT_RETRY_BACKOFF_MS, [2000, 4000, 8000]);
  assert.equal(calculateRetryDelayMs(0, { maxJitterMs: 250, random: () => 0 }), 2000);
  assert.equal(calculateRetryDelayMs(1, { maxJitterMs: 250, random: () => 0.5 }), 4125);
  assert.equal(calculateRetryDelayMs(2, { maxJitterMs: 250, random: () => 1 }), 8250);
});

test('executeGeminiWithRetry retries 502/503/504 up to 3 times and skips retry on 400/401/403/404/429', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Recovers on 3rd attempt (2nd retry) for 503
    let calls = 0;
    const stages = [];
    globalThis.fetch = async () => {
      calls++;
      if (calls < 3) {
        return Response.json({ error: { status: 'UNAVAILABLE', message: 'Busy' } }, { status: 503 });
      }
      return Response.json({ ok: true }, { status: 200 });
    };
    const res = await executeGeminiWithRetry({
      endpoint: 'https://example.test/gemini',
      apiKey: 'synthetic-key',
      serializedBody: '{}',
      retryOptions: { backoffMs: [1, 2, 3], maxJitterMs: 0 },
      onDiagnosticStage: (stage, meta) => stages.push({ stage, meta })
    });
    assert.equal(res.attemptCount, 3);
    assert.equal(res.retryCount, 2);
    assert.equal(res.attemptHistory.length, 3);
    assert.equal(stages.filter(s => s.stage === 'API_RETRY_WAITING').length, 2);

    // Exhausts max 3 retries (4 total attempts) on persistent 504
    let persistCalls = 0;
    globalThis.fetch = async () => {
      persistCalls++;
      return Response.json({ error: { status: 'DEADLINE_EXCEEDED', message: 'Gateway timeout' } }, { status: 504 });
    };
    await assert.rejects(
      executeGeminiWithRetry({
        endpoint: 'https://example.test/gemini',
        apiKey: 'synthetic-key',
        serializedBody: '{}',
        retryOptions: { backoffMs: [1, 2, 3], maxJitterMs: 0 }
      }),
      err => err.httpStatus === 504 && err.attemptCount === 4 && err.retryCount === 3 && err.retryExhausted === true
    );
    assert.equal(persistCalls, 4);

    // Zero retries for non-retryable HTTP codes
    for (const status of [400, 401, 403, 404, 429]) {
      let nrCalls = 0;
      globalThis.fetch = async () => {
        nrCalls++;
        return Response.json({ error: { message: 'No retry' } }, { status });
      };
      await assert.rejects(
        executeGeminiWithRetry({
          endpoint: 'https://example.test/gemini',
          apiKey: 'synthetic-key',
          serializedBody: '{}',
          retryOptions: { backoffMs: [1, 2, 3], maxJitterMs: 0 }
        }),
        err => err.httpStatus === status && err.attemptCount === 1 && err.retryCount === 0 && err.retryExhausted === false
      );
      assert.equal(nrCalls, 1);
    }

    // AbortSignal immediately cancels pending retry wait
    const controller = new AbortController();
    let abortCalls = 0;
    globalThis.fetch = async () => {
      abortCalls++;
      return Response.json({ error: { status: 'UNAVAILABLE', message: 'Busy' } }, { status: 503 });
    };
    const started = Date.now();
    await assert.rejects(
      executeGeminiWithRetry({
        endpoint: 'https://example.test/gemini',
        apiKey: 'synthetic-key',
        serializedBody: '{}',
        signal: controller.signal,
        retryOptions: { backoffMs: [5000, 5000, 5000], maxJitterMs: 0 },
        onDiagnosticStage: (stage) => {
          if (stage === 'API_RETRY_WAITING') controller.abort();
        }
      }),
      err => err.code === 'BATCH_CANCELLED' && err.isCancelled === true
    );
    assert.equal(abortCalls, 1);
    assert.ok(Date.now() - started < 1000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getFriendlyErrorMessage classifies HTTP 400 INVALID_ARGUMENT accurately', () => {
  const msg = getFriendlyErrorMessage('INVALID_ARGUMENT', 'Request contains an invalid argument', 400, 'INVALID_ARGUMENT');
  assert.match(msg, /Permintaan AI ditolak \(HTTP 400 — INVALID_ARGUMENT\)/);
});

test('getFriendlyErrorMessage distinguishes 401/403, 404, 429, timeout, network', () => {
  assert.match(getFriendlyErrorMessage('AUTH_ERROR', '', 401), /Izin akses AI tidak valid/);
  assert.match(getFriendlyErrorMessage('MODEL_NOT_FOUND', '', 404), /Model AI tidak tersedia/);
  assert.match(getFriendlyErrorMessage('RATE_LIMIT_EXCEEDED', '', 429), /Terlalu banyak permintaan/);
  assert.match(getFriendlyErrorMessage('AI_REQUEST_TIMEOUT', ''), /Timeout/);
  assert.match(getFriendlyErrorMessage('NETWORK_ERROR', 'Network error'), /koneksi internet/);
});

test('formatAiDiagnosticText formats safe metadata and retry history without leaking keys or student names', () => {
  const diag = {
    runId: 'run-123',
    stage: BATCH_STAGES.BATCH_HALTED,
    lastCompletedStage: BATCH_STAGES.API_REQUEST_START,
    failureStage: BATCH_STAGES.ERROR,
    studentName: 'Ahmad Siswa',
    studentIndex: 3,
    totalStudents: 10,
    apiModel: 'gemini-3.8-flash',
    apiEndpoint: 'v1beta/models/gemini-3.8-flash:generateContent',
    requestBytes: 1540,
    requestChars: 1540,
    elapsedMs: 14240,
    attemptCount: 4,
    retryCount: 3,
    attemptHistory: [
      { attempt: 1, httpStatus: 503, durationMs: 210, retryWaitMs: 2000 },
      { attempt: 2, httpStatus: 503, durationMs: 180, retryWaitMs: 4000 },
      { attempt: 3, httpStatus: 503, durationMs: 190, retryWaitMs: 8000 },
      { attempt: 4, httpStatus: 503, durationMs: 200, retryWaitMs: null }
    ],
    stopReason: 'Seluruh 3 percobaan ulang gagal (HTTP 503)',
    assessmentCount: 2,
    growthCount: 1,
    observationCount: 0,
    httpStatus: 503,
    googleStatus: 'UNAVAILABLE',
    consecutiveHttp400Count: 0,
    errorCode: 'AI_SERVER_ERROR',
    errorMessage: 'Service unavailable',
    lastFailure: {
      studentName: 'Ahmad Siswa',
      studentIndex: 3,
      stage: BATCH_STAGES.ERROR,
      errorCode: 'AI_SERVER_ERROR',
      errorMessage: 'Service unavailable',
      httpStatus: 503,
      googleStatus: 'UNAVAILABLE',
      consecutiveHttp400Count: 0,
      attemptCount: 4,
      retryCount: 3,
      attemptHistory: [
        { attempt: 1, httpStatus: 503, durationMs: 210, retryWaitMs: 2000 },
        { attempt: 4, httpStatus: 503, durationMs: 200, retryWaitMs: null }
      ],
      stopReason: 'Seluruh 3 percobaan ulang gagal (HTTP 503)',
      apiModel: 'gemini-3.8-flash',
      apiEndpoint: 'v1beta/models/gemini-3.8-flash:generateContent',
      requestBytes: 1540,
      requestChars: 1540,
      elapsedMs: 14240
    }
  };

  const text = formatAiDiagnosticText(diag);
  assert.match(text, /AI REPORT DIAGNOSTIC/);
  assert.match(text, /Run ID: run-123/);
  assert.match(text, /Tahap: Batch dihentikan sementara/);
  assert.match(text, /Model API: gemini-3.8-flash/);
  assert.match(text, /Ukuran Request: 1540 bytes/);
  assert.match(text, /Jumlah Percobaan: 4 \(3 percobaan ulang\)/);
  assert.match(text, /Riwayat Status HTTP & Durasi: #1 HTTP 503/);
  assert.match(text, /Alasan Penghentian: Seluruh 3 percobaan ulang gagal \(HTTP 503\)/);
  assert.match(text, /HTTP Status: 503/);
  assert.match(text, /Google Error Status: UNAVAILABLE/);
  assert.match(text, /LAST FAILURE/);

  // Security & anonymization checks: no student PII, API keys, or private headers
  assert.doesNotMatch(text, /Ahmad Siswa/);
  assert.doesNotMatch(text, /AIza/i);
  assert.doesNotMatch(text, /x-goog-api-key/i);
  assert.doesNotMatch(text, /Bearer/i);
});

test('diagnostic export retains safe rejection metadata and redacts modern key formats',()=>{
 const diag={stage:BATCH_STAGES.ERROR,httpStatus:400,errorCode:'INVALID_ARGUMENT',googleStatus:'INVALID_ARGUMENT',googleReason:'API_KEY_INVALID',googleFields:['generationConfig.syntheticField'],errorMessage:'Rejected AQ.synthetic-key-value'};
 const output=formatAiDiagnosticText(diag);
 assert.match(output,/Google Error Reason: API_KEY_INVALID/);
 assert.match(output,/Google Error Fields: generationConfig.syntheticField/);
 assert.doesNotMatch(output,/AQ\.synthetic/);
});

test('diagnostic export and friendly messages cover QUOTA_EXHAUSTED, Retry-After, and model switching metadata', () => {
  const quotaMsg = getFriendlyErrorMessage('QUOTA_EXHAUSTED', '', 429, 'RESOURCE_EXHAUSTED', 'Exceeded quota', { isQuotaExhausted: true });
  assert.match(quotaMsg, /Kuota API key Gemini habis/);

  const retryAfterMsg = getFriendlyErrorMessage('RATE_LIMIT_EXCEEDED', '', 429, 'RESOURCE_EXHAUSTED', '', { retryAfterSeconds: 45 });
  assert.match(retryAfterMsg, /45 detik/);

  const text = formatAiDiagnosticText({
    stage: BATCH_STAGES.BATCH_HALTED,
    httpStatus: 429,
    errorCode: 'RATE_LIMIT_EXCEEDED',
    retryAfterSeconds: 45,
    requestedModel: 'gemini-3.8-flash',
    actualModel: 'gemini-2.5-flash',
    modelSelectionMode: 'auto',
    modelSwitchReason: 'Model gemini-3.8-flash tidak tersedia (404), beralih ke gemini-2.5-flash',
    batchRecoveryStatus: 'AWAITING_MODEL_RECOVERY_CONSENT',
    queueStatus: 'PACING_WAIT',
    pacingMs: 3000
  });
  assert.match(text, /Mode Pemilihan Model: auto/);
  assert.match(text, /Model Diminta: gemini-3\.8-flash/);
  assert.match(text, /Model Aktual: gemini-2\.5-flash/);
  assert.match(text, /Alasan Penggantian Model: Model gemini-3\.8-flash tidak tersedia/);
  assert.match(text, /Status Pemulihan Batch: AWAITING_MODEL_RECOVERY_CONSENT/);
  assert.match(text, /Retry-After Header: 45 detik/);
});

test('P2.1 stages and compatibility errors map to clear Indonesian messages', () => {
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.MODEL_DISCOVERY), 'Memeriksa daftar model AI...');
  assert.equal(getDiagnosticStageLabel(BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING), 'Menunggu masa jeda batas permintaan AI...');
  assert.match(getFriendlyErrorMessage('NO_COMPATIBLE_MODEL', 'Tidak ada model yang cocok'), /Tidak ada model yang cocok/);
  assert.match(getFriendlyErrorMessage('MODEL_DISCOVERY_FAILED', '', 500, 'INTERNAL', 'Discovery error'), /Gagal memeriksa daftar model AI/);
});

test('P2.1 createGeminiHttpError and diagnostic formatting distinguish all 4 HTTP 429 rate limit categories and record compat metadata', () => {
  const rpmErr = createGeminiHttpError({
    httpStatus: 429,
    responseText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric Generate requests per minute (RPM).' } }),
    responseHeaders: new Headers({ 'retry-after': '12' })
  });
  assert.equal(rpmErr.rateLimitCategory, 'rate_limit_per_minute');
  assert.equal(rpmErr.isQuotaExhausted, false);
  assert.equal(rpmErr.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(rpmErr.retryAfterSeconds, 12);

  const dailyErr = createGeminiHttpError({
    httpStatus: 429,
    responseText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'GenerateRequestsPerDayPerProjectPerModel exceeded: quota exceeded per day.' } })
  });
  assert.equal(dailyErr.rateLimitCategory, 'quota_daily_exhausted');
  assert.equal(dailyErr.isQuotaExhausted, true);
  assert.equal(dailyErr.code, 'QUOTA_EXHAUSTED');

  const billingErr = createGeminiHttpError({
    httpStatus: 429,
    responseText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.' } })
  });
  assert.equal(billingErr.rateLimitCategory, 'quota_billing');
  assert.equal(billingErr.isQuotaExhausted, true);

  const unidentifiedErr = createGeminiHttpError({
    httpStatus: 429,
    responseText: JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } })
  });
  assert.equal(unidentifiedErr.rateLimitCategory, 'quota_unidentified');
  assert.equal(unidentifiedErr.isQuotaExhausted, false);
  assert.equal(unidentifiedErr.code, 'RATE_LIMIT_EXCEEDED');
  assert.match(
    getFriendlyErrorMessage(unidentifiedErr.code, unidentifiedErr.message, 429, unidentifiedErr.googleStatus, unidentifiedErr.googleMessage, {
      rateLimitCategory: unidentifiedErr.rateLimitCategory
    }),
    /kategori kuota belum teridentifikasi/
  );

  const diagText = formatAiDiagnosticText({
    stage: BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING,
    httpStatus: 429,
    rateLimitCategory: 'quota_unidentified',
    compatibilityLevel: 'verified',
    discoveryStatus: 'DISCOVERED',
    cooldownWaitMs: 5000,
    errorCode: 'RATE_LIMIT_EXCEEDED'
  });
  assert.match(diagText, /Status Discovery Model: DISCOVERED/);
  assert.match(diagText, /Tingkat Kompatibilitas Model: verified/);
  assert.match(diagText, /Kategori Rate Limit: quota_unidentified/);
  assert.match(diagText, /Durasi Cooldown Rate Limit: 5 detik/);
});
