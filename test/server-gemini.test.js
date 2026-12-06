import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';
import {
  GEMINI_MODEL,
  buildStudentReportPrompt,
  extractGeminiErrorDetails
} from '../server/gemini.js';

async function withServer(app, run) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await run(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('server prompt retains full educational instructions for ReportContext', () => {
  const prompt = buildStudentReportPrompt({ student: { id: 's1' }, selectedSections: { learning: true, growth: true } });
  for (const rule of [
    'EVIDENCE CONFLICT RULE',
    'PSYCHOLOGICAL & TRAIT GUARDRAIL',
    'DILARANG menghitung ulang z-score',
    'JANGAN membuat KKM'
  ]) {
    assert.ok(prompt.includes(rule), `Missing rule: ${rule}`);
  }
});

test('GET /api/gemini/status reports configuration state without exposing API key', async () => {
  const app = createApp({
    gemini: {
      getApiKey: () => 'AIzaSyntheticSecretKeyValue123456789012345'
    }
  });
  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/gemini/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { configured: true, model: GEMINI_MODEL });
    assert.ok(!JSON.stringify(body).includes('AIza'));
  });
});

test('POST /api/gemini/report uses safe non-intercepted wire status when server API key is missing', async () => {
  const app = createApp({
    gemini: {
      getApiKey: () => ''
    }
  });
  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/gemini/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reportContext: { student: { id: 's1' }, selectedSections: { learning: true, growth: false } } })
    });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, 'AI_NOT_CONFIGURED');
    assert.equal(body.error.httpStatus, 503);
  });
});

test('POST /api/gemini/report calls SDK model with structured output and enforces selectedSections', async () => {
  let capturedCall = null;
  const app = createApp({
    gemini: {
      getApiKey: () => 'AIzaSyntheticServerKeyValue1234567890123',
      createClient: () => ({
        models: {
          generateContent: async (params) => {
            capturedCall = params;
            return {
              text: JSON.stringify({
                strengths: 'Kekuatan gerak.',
                developing: 'Keseimbangan bertahap.',
                teacherAction: 'Guru membimbing.',
                parentSupport: 'Orang tua mendampingi.',
                growth: 'Seharusnya dikosongkan',
                nutritionAdvice: 'Seharusnya dikosongkan',
                teacherNote: ''
              })
            };
          }
        }
      })
    }
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/gemini/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportContext: {
          student: { id: 's1' },
          selectedSections: { learning: true, growth: false }
        }
      })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(capturedCall.model, GEMINI_MODEL);
    assert.equal(capturedCall.config.responseMimeType, 'application/json');
    assert.equal(capturedCall.config.thinkingConfig.thinkingLevel, 'LOW');
    assert.equal(body.draft.strengths, 'Kekuatan gerak.');
    assert.equal(body.draft.growth, '');
    assert.equal(body.draft.nutritionAdvice, '');
  });
});

test('upstream 503 retries once and falls back to wire 500 with httpStatus 503 so proxy does not return HTML', async () => {
  let attempts = 0;
  const app = createApp({
    gemini: {
      getApiKey: () => 'AIzaSyntheticServerKeyValue1234567890123',
      createClient: () => ({
        models: {
          generateContent: async () => {
            attempts++;
            const err = new Error('Model temporarily unavailable');
            err.status = 503;
            throw err;
          }
        }
      })
    }
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/gemini/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reportContext: { student: { id: 's1' }, selectedSections: { learning: true, growth: false } } })
    });
    assert.equal(attempts, 2);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, 'AI_SERVER_ERROR');
    assert.equal(body.error.httpStatus, 503);
  });
});

test('POST /api/gemini/rubric validates inputs and normalizes rubricLevels', async () => {
  const app = createApp({
    gemini: {
      getApiKey: () => 'AIzaSyntheticServerKeyValue1234567890123',
      createClient: () => ({
        models: {
          generateContent: async (params) => {
            assert.equal(params.model, GEMINI_MODEL);
            return {
              text: JSON.stringify({
                rubricLevels: [
                  { level: 1, label: 'Level 1', desc: 'Belum seimbang' },
                  { level: 2, label: 'Level 2', desc: 'Cukup seimbang' },
                  { level: 3, label: 'Level 3', desc: 'Sangat seimbang' }
                ]
              })
            };
          }
        }
      })
    }
  });

  await withServer(app, async (baseUrl) => {
    const invalidRes = await fetch(`${baseUrl}/api/gemini/rubric`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ material: '', question: 'Test', rubricScale: 3 })
    });
    assert.equal(invalidRes.status, 400);

    const res = await fetch(`${baseUrl}/api/gemini/rubric`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gradeLevel: 2,
        phase: 'Fase A',
        material: 'Keseimbangan',
        purpose: 'Formatif',
        assessmentType: 'practice',
        question: 'Berdiri satu kaki selama 10 detik',
        rubricScale: 3
      })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.rubricLevels.length, 3);
    assert.equal(body.rubricLevels[2].desc, 'Sangat seimbang');
  });
});

test('extractGeminiErrorDetails maps error metadata while redacting server secrets', () => {
  const secret = 'AIzaSyntheticSecretLeak1234567890123456789';
  const mapped = extractGeminiErrorDetails(
    {
      status: 400,
      message: JSON.stringify({
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: `Invalid request with ${secret}`,
          details: [
            { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' },
            { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'config.responseSchema' }] }
          ]
        }
      })
    },
    { secretToRedact: secret, apiEndpoint: '/api/gemini/report' }
  );
  assert.equal(mapped.httpStatus, 400);
  assert.equal(mapped.error.code, 'AUTH_ERROR');
  assert.equal(mapped.error.isApiKeyError, true);
  assert.equal(mapped.error.googleReason, 'API_KEY_INVALID');
  assert.deepEqual(mapped.error.googleFields, ['config.responseSchema']);
  assert.ok(!JSON.stringify(mapped).includes(secret));
});
