import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AI_QUEUE_PACING_MS,
  createAiRequestQueue,
  sharedAiRequestQueue
} from "../src/services/ai-request-queue.js";
import { generateStudentReportWithAI } from "../src/services/report-ai-service.js";
import { generateRubricWithAI } from "../src/services/rubric-ai-service.js";
import { BATCH_STAGES, formatAiDiagnosticText } from "../src/services/ai-diagnostic-service.js";

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  sharedAiRequestQueue._resetForTesting();
});

test("DEFAULT_AI_QUEUE_PACING_MS defaults to 3000ms and first request starts with zero pacing delay", async () => {
  assert.equal(DEFAULT_AI_QUEUE_PACING_MS, 3000);

  const queue = createAiRequestQueue({ pacingMs: 80 });
  const events = [];
  const start = Date.now();
  let firstStartedAt = 0;

  await queue.enqueue({
    onQueueUpdate: (stage, meta) => events.push({ stage, ...meta }),
    task: async () => {
      firstStartedAt = Date.now();
      return "first";
    }
  });

  assert.ok(firstStartedAt - start < 40, "First request must not wait for pacing delay");
  assert.equal(events.some((e) => e.stage === "QUEUE_PACING_WAITING"), false);
});

test("mixed single report, batch report, and rubric calls execute sequentially with max concurrency 1 and pacing between jobs", async () => {
  sharedAiRequestQueue._resetForTesting();

  let active = 0;
  let maxActive = 0;
  const completedTimes = [];
  const startedTimes = [];
  const pacingEvents = [];

  globalThis.fetch = async (endpoint) => {
    active++;
    maxActive = Math.max(maxActive, active);
    startedTimes.push(Date.now());
    await new Promise((r) => setTimeout(r, 15));
    active--;
    completedTimes.push(Date.now());
    if (endpoint.includes("generateContent")) {
      return Response.json({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                strengths: "Kuat.",
                developing: "Berkembang.",
                teacherAction: "Guru bantu.",
                parentSupport: "Orang tua dukung.",
                growth: "Tumbuh baik.",
                nutritionAdvice: "Pola makan seimbang.",
                teacherNote: "",
                rubricLevels: [
                  { level: 1, label: "L1", desc: "D1" },
                  { level: 2, label: "L2", desc: "D2" },
                  { level: 3, label: "L3", desc: "D3" }
                ]
              })
            }]
          }
        }]
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const reportContext = { selectedSections: { learning: true, growth: true } };
  const queueOptions = { pacingMs: 60 };

  const p1 = generateStudentReportWithAI({
    apiKey: "synthetic-key",
    reportContext,
    queueScope: "batch:c1:r1",
    queueOptions
  });
  const p2 = generateRubricWithAI({
    apiKey: "synthetic-key",
    gradeLevel: "4",
    phase: "B",
    material: "Lari",
    purpose: "formatif",
    assessmentType: "practice",
    question: "Lari 50m",
    rubricScale: 3,
    queueScope: "rubric",
    queueOptions,
    onDiagnosticStage: (stage, meta) => {
      if (stage === "QUEUE_WAITING" || stage === "QUEUE_PACING_WAITING") {
        pacingEvents.push({ stage, ...meta });
      }
    }
  });
  const p3 = generateStudentReportWithAI({
    apiKey: "synthetic-key",
    reportContext,
    queueScope: "single-report",
    queueOptions
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.strengths, "Kuat.");
  assert.equal(r2.rubricLevels.length, 3);
  assert.equal(r3.strengths, "Kuat.");
  assert.equal(maxActive, 1);
  assert.ok(startedTimes[1] - completedTimes[0] >= 50, "Second job must respect pacing interval after first completion");
  assert.ok(startedTimes[2] - completedTimes[1] >= 50, "Third job must respect pacing interval after second completion");
  assert.ok(pacingEvents.some((e) => e.stage === "QUEUE_WAITING"));
  assert.ok(pacingEvents.some((e) => e.stage === "QUEUE_PACING_WAITING"));
});

test("retries stay inside a single queued job without inserting pacing delay between retry attempts", async () => {
  sharedAiRequestQueue._resetForTesting();
  let calls = 0;
  const stages = [];
  const timestamps = [];

  globalThis.fetch = async () => {
    calls++;
    timestamps.push(Date.now());
    if (calls < 2) {
      return Response.json({ error: { status: "UNAVAILABLE", message: "Busy" } }, { status: 503 });
    }
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              strengths: "Kuat.",
              developing: "Berkembang.",
              teacherAction: "Guru bantu.",
              parentSupport: "Orang tua dukung.",
              growth: "Tumbuh baik.",
              nutritionAdvice: "Pola makan seimbang.",
              teacherNote: ""
            })
          }]
        }
      }]
    });
  };

  const result = await generateStudentReportWithAI({
    apiKey: "synthetic-key",
    reportContext: { selectedSections: { learning: true, growth: true } },
    retryOptions: { backoffMs: [10, 10, 10], maxJitterMs: 0 },
    queueOptions: { pacingMs: 400 },
    onDiagnosticStage: (stage) => stages.push(stage)
  });

  assert.equal(result.strengths, "Kuat.");
  assert.equal(calls, 2);
  assert.equal(stages.includes("QUEUE_PACING_WAITING"), false, "Pacing must not fire between retry attempts of the same job");
  assert.ok(timestamps[1] - timestamps[0] < 300, "Retry did not wait for 400ms pacing delay");
});

test("cancelling batch scope aborts queued batch jobs without cancelling unrelated rubric job, and failed job does not stall queue", async () => {
  const queue = createAiRequestQueue({ pacingMs: 10 });
  const batchController = new AbortController();
  const order = [];

  const batchJob1 = queue.enqueue({
    scopeId: "batch:c1:r1",
    signal: batchController.signal,
    task: async () => {
      await new Promise((r) => setTimeout(r, 25));
      order.push("batch-1-fail");
      throw new Error("Simulated failure");
    }
  });

  const batchJob2 = queue.enqueue({
    scopeId: "batch:c1:r1",
    signal: batchController.signal,
    task: async () => {
      order.push("batch-2-should-not-run");
      return "b2";
    }
  });

  const rubricJob = queue.enqueue({
    scopeId: "rubric",
    task: async () => {
      order.push("rubric-ok");
      return "rubric-done";
    }
  });

  const batch1Assertion = assert.rejects(batchJob1, /Simulated failure|dibatalkan/);
  const batch2Assertion = assert.rejects(
    batchJob2,
    (err) => err.code === "BATCH_CANCELLED" && err.isCancelled === true
  );

  batchController.abort();
  queue.cancelScope("batch:c1:r1");

  const [, , rubricResult] = await Promise.all([batch1Assertion, batch2Assertion, rubricJob]);
  assert.equal(rubricResult, "rubric-done");
  assert.deepEqual(order, ["batch-1-fail", "rubric-ok"]);
});

test("queue failure leaves subsequent independent queued job healthy", async () => {
  const queue = createAiRequestQueue({ pacingMs: 10 });
  const p1 = queue.enqueue({
    task: async () => {
      throw new Error("First job error");
    }
  });
  const p2 = queue.enqueue({
    task: async () => "second-ok"
  });

  await assert.rejects(p1, /First job error/);
  assert.equal(await p2, "second-ok");
});

test("diagnostic text includes queue status and pacing duration safely", () => {
  const text = formatAiDiagnosticText({
    stage: BATCH_STAGES.QUEUE_PACING_WAITING,
    queueStatus: "PACING_WAIT",
    pacingMs: 3000,
    studentIndex: 2,
    totalStudents: 5
  });
  assert.match(text, /Status Antrean: PACING_WAIT/);
  assert.match(text, /Durasi Pacing Antrean: 3000ms/);
});
