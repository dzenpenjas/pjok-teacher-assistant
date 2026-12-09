import test from "node:test";
import assert from "node:assert/strict";
import { getGeminiApiKey, setGeminiApiKey, removeGeminiApiKey } from "../src/services/gemini-api-key-storage.js";
import { generateRubricWithAI } from "../src/services/rubric-ai-service.js";
import { generateStudentReportWithAI } from "../src/services/report-ai-service.js";
import { sharedAiRequestQueue } from "../src/services/ai-request-queue.js";

test.afterEach(() => {
  sharedAiRequestQueue._resetForTesting();
});

const key = "synthetic-personal-key";

test("existing personal key can be read, replaced explicitly, and removed", () => {
  const values = new Map([["pjok_gemini_api_key", key]]);
  const storage = {
    getItem: name => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, value),
    removeItem: name => values.delete(name)
  };
  globalThis.window = { localStorage: storage };
  try {
    assert.equal(getGeminiApiKey(), key);
    assert.equal(setGeminiApiKey("  synthetic-replacement  "), true);
    assert.equal(getGeminiApiKey(), "synthetic-replacement");
    assert.equal(removeGeminiApiKey(), true);
    assert.equal(getGeminiApiKey(), "");
  } finally {
    delete globalThis.window;
  }
});

async function withFetch(mockFetch, action) {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await action();
  } finally {
    globalThis.fetch = original;
  }
}

test("personal Gemini key generates valid rubric levels at scales 3, 4 and 5", async () => {
  for (const scale of [3, 4, 5]) {
    const rubricLevels = Array.from({ length: scale }, (_, index) => ({
      level: index + 1, label: `Level ${index + 1}`, desc: "Indikator uji"
    }));
    await withFetch(async (url, options) => {
      assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\//);
      assert.equal(new URL(url).search, "");
      assert.equal(options.headers["x-goog-api-key"], key);
      assert.equal(JSON.parse(options.body).generationConfig.responseMimeType, "application/json");
      return Response.json({ candidates: [{ content: { parts: [
        { thought: true, text: "internal" }, { text: JSON.stringify({ rubricLevels }) }
      ] } }] });
    }, async () => {
      assert.deepEqual(await generateRubricWithAI({ apiKey: key, rubricScale: scale, queueOptions: { pacingMs: 0 } }), { rubricLevels });
    });
  }
});

test("non-retryable Gemini errors never expose the key or trigger a retry request", async () => {
  const reportContext = { selectedSections: { learning: false, growth: true } };
  const retryOptions = { backoffMs: [1, 2, 3], maxJitterMs: 0 };
  const queueOptions = { pacingMs: 0 };
  for (const status of [400, 401, 403, 404, 429]) {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return Response.json({ error: { message: `Request rejected for ${key}` } }, { status });
    }, async () => {
      await assert.rejects(generateStudentReportWithAI({ apiKey: key, reportContext, retryOptions, queueOptions }), err =>
        err.httpStatus === status && !err.message.includes(key) && err.attemptCount === 1);
      await assert.rejects(generateRubricWithAI({ apiKey: key, rubricScale: 3, retryOptions, queueOptions }), err =>
        err.httpStatus === status && !err.message.includes(key) && err.attemptCount === 1);
    });
    assert.equal(calls, 2);
  }
  await withFetch(async () => { throw new DOMException("timeout", "AbortError"); }, async () => {
    await assert.rejects(generateStudentReportWithAI({ apiKey: key, reportContext, retryOptions, queueOptions }), { code: "AI_REQUEST_TIMEOUT" });
    await assert.rejects(generateRubricWithAI({ apiKey: key, rubricScale: 3, retryOptions, queueOptions }), { code: "AI_REQUEST_TIMEOUT" });
  });
  let invalidCalls = 0;
  await withFetch(async () => {
    invalidCalls++;
    return new Response("<html>invalid</html>");
  }, async () => {
    await assert.rejects(generateStudentReportWithAI({ apiKey: key, reportContext, retryOptions, queueOptions }), { code: "INVALID_AI_RESPONSE" });
    await assert.rejects(generateRubricWithAI({ apiKey: key, rubricScale: 3, retryOptions, queueOptions }), /JSON/);
  });
  assert.equal(invalidCalls, 2);
});

test("transient 502/503/504 errors retry sequentially up to 3 times, recover when cleared, and never expose key", async () => {
  const reportContext = { selectedSections: { learning: false, growth: true } };
  const retryOptions = { backoffMs: [1, 2, 3], maxJitterMs: 0 };
  const queueOptions = { pacingMs: 0 };

  for (const status of [502, 503, 504]) {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return Response.json({ error: { status: "UNAVAILABLE", message: `Transient ${status} for ${key}` } }, { status });
    }, async () => {
      await assert.rejects(generateStudentReportWithAI({ apiKey: key, reportContext, retryOptions, queueOptions }), err =>
        err.httpStatus === status && err.attemptCount === 4 && err.retryCount === 3 && err.retryExhausted === true && !err.message.includes(key));
    });
    assert.equal(calls, 4);
  }

  let recoveryCalls = 0;
  await withFetch(async () => {
    recoveryCalls++;
    if (recoveryCalls < 3) {
      return Response.json({ error: { status: "UNAVAILABLE", message: "Busy" } }, { status: 503 });
    }
    return Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ growth: "Pertumbuhan terpantau.", nutritionAdvice: "Kebiasaan sehat." }) }] } }]
    });
  }, async () => {
    const result = await generateStudentReportWithAI({ apiKey: key, reportContext, retryOptions, queueOptions });
    assert.equal(result.growth, "Pertumbuhan terpantau.");
  });
  assert.equal(recoveryCalls, 3);
});
