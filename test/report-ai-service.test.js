import test from 'node:test';
import assert from 'node:assert/strict';
import { generateStudentReportWithAI } from '../src/services/report-ai-service.js';
import { generateRubricWithAI } from '../src/services/rubric-ai-service.js';

const context = { student: { id: 'synthetic-student' }, selectedSections: { learning: true, growth: true }, assessments: [], growth: [] };
const narrative = {
  strengths: 'Capaian yang tercatat.',
  developing: 'Latihan bertahap.',
  teacherAction: 'Guru membimbing latihan.',
  parentSupport: 'Keluarga mendampingi.',
  growth: 'Data pengukuran tersedia.',
  nutritionAdvice: 'Kebiasaan sehat.',
  teacherNote: ''
};

async function withFetch(fetchImpl, action) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await action();
  } finally {
    globalThis.fetch = original;
  }
}

test('400 API_KEY_INVALID is authentication failure even with a generic message', async () => {
  await withFetch(
    async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'AUTH_ERROR',
            httpStatus: 400,
            isApiKeyError: true,
            googleStatus: 'INVALID_ARGUMENT',
            googleReason: 'API_KEY_INVALID',
            message: 'API error (400): [INVALID_ARGUMENT] Request contains an invalid argument.'
          }
        }),
        { status: 400 }
      ),
    async () => {
      await assert.rejects(generateStudentReportWithAI({ reportContext: context }), (error) => {
        assert.equal(error.isApiKeyError, true);
        assert.equal(error.code, 'AUTH_ERROR');
        assert.equal(error.googleReason, 'API_KEY_INVALID');
        assert.equal(error.googleStatus, 'INVALID_ARGUMENT');
        return true;
      });
    }
  );
});

test('bad request retains structured field paths without raw payload descriptions', async () => {
  await withFetch(
    async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'INVALID_ARGUMENT',
            httpStatus: 400,
            googleStatus: 'INVALID_ARGUMENT',
            googleFields: ['config.testField'],
            message: 'API error (400): [INVALID_ARGUMENT] Invalid parameter'
          }
        }),
        { status: 400 }
      ),
    async () => {
      await assert.rejects(generateStudentReportWithAI({ reportContext: context }), (error) => {
        assert.equal(error.code, 'INVALID_ARGUMENT');
        assert.deepEqual(error.googleFields, ['config.testField']);
        assert.ok(!JSON.stringify(error).includes('raw student data'));
        return true;
      });
    }
  );
});

test('client calls server /api/gemini/report without API key headers and records safe diagnostics', async () => {
  const stages = [];
  await withFetch(
    async (endpoint, options) => {
      assert.equal(endpoint, '/api/gemini/report');
      assert.equal(options.headers['x-goog-api-key'], undefined);
      const body = JSON.parse(options.body);
      assert.deepEqual(body.reportContext, context);
      return new Response(JSON.stringify({ draft: narrative, meta: { apiModel: 'gemini-4-hydrogen', apiEndpoint: '/api/gemini/report' } }), { status: 200 });
    },
    async () => {
      const draft = await generateStudentReportWithAI({
        reportContext: context,
        onDiagnosticStage: (stage, meta) => stages.push({ stage, ...meta })
      });
      assert.equal(draft.strengths, narrative.strengths);
      assert.ok(stages[0].requestBytes > 0);
      assert.equal(stages[0].apiModel, 'gemini-4-hydrogen');
      assert.equal(stages[0].apiEndpoint, '/api/gemini/report');
      assert.ok(!JSON.stringify(stages).includes('synthetic-student'));
    }
  );
});

test('growth-only reports cannot retain unsupported learning narratives from the server response', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ draft: narrative }), { status: 200 }),
    async () => {
      const draft = await generateStudentReportWithAI({
        reportContext: { ...context, selectedSections: { learning: false, growth: true } }
      });
      for (const field of ['strengths', 'developing', 'teacherAction', 'parentSupport', 'summary', 'understanding', 'followUp', 'homeActivity']) {
        assert.equal(draft[field], '');
      }
      assert.equal(draft.growth, narrative.growth);
    }
  );
});

test('missing learning narrative and invalid JSON remain rejected', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ draft: { ...narrative, strengths: '' } }), { status: 200 }),
    () => assert.rejects(generateStudentReportWithAI({ reportContext: context }), { code: 'INVALID_AI_RESPONSE' })
  );
  await withFetch(
    async () => new Response('{invalid json}', { status: 200 }),
    () => assert.rejects(generateStudentReportWithAI({ reportContext: context }), { code: 'INVALID_AI_RESPONSE' })
  );
});

test('untrusted status cannot leak private payload into error metadata', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ error: { status: 'synthetic-key private payload', message: 'Request rejected' } }), { status: 400 }),
    () =>
      assert.rejects(generateStudentReportWithAI({ reportContext: context }), (error) => {
        assert.equal(error.googleStatus, null);
        return true;
      })
  );
});

test('rubric service calls server /api/gemini/rubric without client API key', async () => {
  const levels = [
    { level: 1, label: 'Level 1', desc: 'Indikator 1' },
    { level: 2, label: 'Level 2', desc: 'Indikator 2' },
    { level: 3, label: 'Level 3', desc: 'Indikator 3' }
  ];
  await withFetch(
    async (endpoint, options) => {
      assert.equal(endpoint, '/api/gemini/rubric');
      assert.equal(options.headers['x-goog-api-key'], undefined);
      const body = JSON.parse(options.body);
      assert.equal(body.material, 'Lokomotor');
      assert.equal(body.rubricScale, 3);
      return new Response(JSON.stringify({ rubricLevels: levels }), { status: 200 });
    },
    async () => {
      const res = await generateRubricWithAI({
        gradeLevel: 2,
        phase: 'Fase A',
        material: 'Lokomotor',
        purpose: 'Formatif',
        assessmentType: 'practice',
        question: 'Melakukan lari zig-zag',
        rubricScale: 3
      });
      assert.deepEqual(res.rubricLevels, levels);
    }
  );
});

test('HTML proxy warmup or auth response on 200 OK produces structured server/auth error instead of JSON parse error', async () => {
  await withFetch(
    async () =>
      new Response('<!doctype html><html><head><title>Starting Server...</title></head></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      }),
    () =>
      assert.rejects(generateStudentReportWithAI({ reportContext: context }), (err) => {
        assert.equal(err.code, 'AI_SERVER_ERROR');
        assert.equal(err.httpStatus, 503);
        return true;
      })
  );

  await withFetch(
    async () =>
      new Response('<!doctype html><html><head><title>Cookie check</title></head></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      }),
    () =>
      assert.rejects(generateStudentReportWithAI({ reportContext: context }), (err) => {
        assert.equal(err.code, 'AUTH_ERROR');
        assert.equal(err.httpStatus, 401);
        return true;
      })
  );
});
