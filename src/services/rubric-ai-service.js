import {
  executeGeminiWithRetry,
  createGeminiMissingApiKeyError,
  createGeminiInvalidResponseError
} from "./ai-diagnostic-service.js";
import { sharedAiRequestQueue } from "./ai-request-queue.js";
import {
  DEFAULT_GEMINI_MODEL,
  buildGeminiEndpoint,
  resolveGeminiModel,
  getAlternativeModelCandidates,
  getCachedGeminiModelCatalog,
  ensureGeminiModelCatalog,
  discoverGeminiModels,
  estimateRequiredTokens,
  classifyCompatibilityScope,
  recordGeminiModelCompatibility,
  setApiKeyCooldown,
  waitForApiKeyCooldown,
  hasPersistentCatalogStorage,
  getGeminiModelPreferences,
  recordGeminiModelSuccess,
  normalizeGeminiModelId
} from "./gemini-model-service.js";

function createRubricRequestPayload(promptText, { supportsJsonMode = true, supportsJsonSchema = true } = {}) {
  const generationConfig = supportsJsonMode
    ? {
        responseMimeType: "application/json",
        ...(supportsJsonSchema
          ? {
              responseJsonSchema: {
                type: "object",
                properties: {
                  rubricLevels: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        level: { type: "integer" },
                        label: { type: "string" },
                        desc: { type: "string" }
                      },
                      required: ["level", "label", "desc"]
                    }
                  }
                },
                required: ["rubricLevels"]
              }
            }
          : {})
      }
    : undefined;

  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: promptText }]
      }
    ],
    ...(generationConfig ? { generationConfig } : {})
  };

  const serializedBody = JSON.stringify(requestBody);
  const requestBytes = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(serializedBody).length
    : serializedBody.length;
  return {
    serializedBody,
    requestBytes,
    requestChars: serializedBody.length
  };
}

export async function generateRubricWithAI({
  apiKey,
  gradeLevel,
  phase,
  material,
  purpose,
  assessmentType,
  question,
  rubricScale,
  onDiagnosticStage,
  signal,
  retryOptions,
  queueScope = null,
  queueOptions = {},
  useQueue = true,
  modelId = null,
  modelMode = null,
  allowAutoModelFallback = true,
  discoveryOptions = {}
}) {
  const defaultEp = buildGeminiEndpoint(modelId || DEFAULT_GEMINI_MODEL);

  if (!apiKey || !apiKey.trim()) {
    throw createGeminiMissingApiKeyError({
      feature: "Pembuatan Rubrik AI",
      apiModel: defaultEp.apiModel,
      apiEndpoint: defaultEp.apiEndpoint
    });
  }

  const scale = Number(rubricScale ?? 5);
  if (!Number.isInteger(scale) || scale < 3 || scale > 5) {
    throw new Error("Skala rubrik harus 3, 4, atau 5.");
  }

  const typeGuidance = {
    oral: "Nilai kualitas pemahaman/jawaban lisan siswa.",
    written: "Nilai kualitas pemahaman dan jawaban tertulis siswa.",
    practice: "Nilai kualitas pelaksanaan teknik gerakan, koordinasi, dan keterampilan fisik siswa.",
    observation: "Nilai perilaku, kerja sama, sportivitas, dan kinerja yang dapat diamati secara langsung."
  };

  const specificTypeGuidance = typeGuidance[assessmentType] || typeGuidance.practice;

  const promptText = `Anda adalah asisten ahli penyusunan asesmen PJOK (Pendidikan Jasmani, Olahraga, dan Kesehatan) untuk Sekolah Dasar (SD).
Tugas Anda adalah membuat rubrik penilaian bertingkat untuk satu butir pertanyaan/instrumen asesmen.

Informasi Asesmen:
- Tingkat Kelas: Kelas ${gradeLevel || "-"} (${phase || "Fase tidak diketahui"})
- Materi Pembelajaran: ${material}
- Tujuan Asesmen: ${purpose}
- Bentuk Asesmen: ${assessmentType} (${specificTypeGuidance})
- Butir Pertanyaan / Instrumen: "${question}"
- Jumlah Skala Rubrik: ${scale} level (dari Level 1 hingga Level ${scale})

Aturan Pembuatan Rubrik:
1. Deskripsi rubrik harus spesifik terhadap pertanyaan instrumen yang diajukan.
2. Sesuai dengan perkembangan gerak dan kognitif siswa tingkat ${gradeLevel || "-"} (${phase || "SD"}).
3. Sesuai dengan materi "${material}" dan bentuk asesmen "${assessmentType}".
4. Kriteria penilaian harus observable (dapat diamati secara nyata di lapangan/kelas).
5. Memiliki progresi yang jelas dan terukur dari Level 1 (belum menguasai/sangat dasar) sampai Level ${scale} (sangat mahir/sempurna).
6. Gunakan bahasa Indonesia yang sederhana, jelas, dan baku untuk guru PJOK.
7. Jangan sekadar menulis kata sifat generik seperti "kurang/cukup/baik/sangat baik", tetapi berikan deskripsi indikator perilaku/gerak yang spesifik.
8. Jangan mengubah pertanyaan dan jangan menambah kompetensi yang tidak ditanyakan.
9. Kembalikan TEPAT ${scale} level penilaian, berurutan dari level 1 hingga level ${scale}.

KEMBALIKAN HANYA JSON MURNI DENGAN FORMAT BERIKUT (tanpa markdown atau teks lainnya):
{
  "rubricLevels": [
    {
      "level": 1,
      "label": "Level 1",
      "desc": "deskripsi indikator level 1"
    }
  ]
}`;

  const { requiredInputTokens, requiredOutputTokens } = estimateRequiredTokens({
    promptChars: promptText.length,
    feature: "rubric"
  });

  const prefs = getGeminiModelPreferences(apiKey || "");
  const effectiveMode = modelMode || prefs.mode || "auto";

  let catalog = hasPersistentCatalogStorage()
    ? getCachedGeminiModelCatalog(apiKey, { allowExpired: false })
    : null;
  let discoveryStatus = catalog?.models?.length ? "CACHED" : "SKIPPED";

  if (
    !modelId &&
    discoveryOptions?.autoDiscover !== false &&
    hasPersistentCatalogStorage() &&
    (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0)
  ) {
    if (typeof onDiagnosticStage === "function") {
      onDiagnosticStage("MODEL_DISCOVERY", {
        feature: "Pembuatan Rubrik AI",
        modelSelectionMode: effectiveMode
      });
    }
    try {
      const discovered = await ensureGeminiModelCatalog({
        apiKey,
        signal,
        timeoutMs: discoveryOptions?.timeoutMs,
        autoDiscover: discoveryOptions?.autoDiscover
      });
      if (discovered?.models) {
        catalog = discovered;
        discoveryStatus = discovered.fromCache ? "CACHED" : "DISCOVERED";
      }
    } catch (discErr) {
      if (discErr && typeof discErr === "object") {
        discErr.discoveryStatus = discErr.code === "AI_REQUEST_TIMEOUT" ? "TIMEOUT" : "FAILED";
        discErr.feature = "Pembuatan Rubrik AI";
      }
      throw discErr;
    }
  } else if (!catalog && hasPersistentCatalogStorage()) {
    catalog = getCachedGeminiModelCatalog(apiKey, { allowExpired: true });
    if (catalog?.models?.length) {
      discoveryStatus = catalog.isExpired ? "EXPIRED_CACHE" : "CACHED";
    }
  }

  const resolved = modelId
    ? {
        modelId: normalizeGeminiModelId(modelId),
        requestedModel: normalizeGeminiModelId(modelId),
        mode: effectiveMode,
        isAvailable: true,
        compatibilityLevel: "estimated",
        supportsJsonMode: true,
        supportsJsonSchema: true
      }
    : resolveGeminiModel({
        apiKey: apiKey || "",
        feature: "rubric",
        catalog,
        prefs,
        requiresJsonSchema: true,
        requiredInputTokens,
        requiredOutputTokens
      });

  const initialModelId = resolved.modelId || DEFAULT_GEMINI_MODEL;
  const initialEp = buildGeminiEndpoint(initialModelId);

  if (!modelId && resolved.availabilityStatus === "no_compatible_model") {
    const compatErr = new Error(
      resolved.availabilityWarning || "Tidak ada model Gemini yang kompatibel untuk skema JSON dan kapasitas permintaan rubrik ini."
    );
    compatErr.code = "NO_COMPATIBLE_MODEL";
    compatErr.requestedModel = resolved.modelId;
    compatErr.actualModel = resolved.modelId;
    compatErr.apiModel = resolved.modelId;
    compatErr.apiEndpoint = initialEp.apiEndpoint;
    compatErr.modelSelectionMode = resolved.mode;
    compatErr.compatibilityLevel = "incompatible";
    compatErr.discoveryStatus = discoveryStatus;
    throw compatErr;
  }

  if (!modelId && resolved.mode === "manual" && resolved.isAvailable === false) {
    const manualErr = new Error(
      resolved.availabilityWarning || `Model pilihan manual (${resolved.modelId}) tidak tersedia.`
    );
    manualErr.code = resolved.availabilityStatus === "incompatible" ? "NO_COMPATIBLE_MODEL" : "MODEL_NOT_FOUND";
    manualErr.httpStatus = resolved.availabilityStatus === "incompatible" ? 400 : 404;
    manualErr.status = manualErr.httpStatus;
    manualErr.requestedModel = resolved.modelId;
    manualErr.actualModel = resolved.modelId;
    manualErr.apiModel = resolved.modelId;
    manualErr.apiEndpoint = initialEp.apiEndpoint;
    manualErr.modelSelectionMode = "manual";
    manualErr.compatibilityLevel = resolved.compatibilityLevel || "incompatible";
    manualErr.discoveryStatus = discoveryStatus;
    throw manualErr;
  }

  const initialMeta = createRubricRequestPayload(promptText, {
    supportsJsonMode: resolved.supportsJsonMode !== false,
    supportsJsonSchema: resolved.supportsJsonSchema !== false
  });

  const executeQueuedRubricCall = async (effectiveSignal, effectivePacingMs) => {
    const triedModels = [];
    let currentModelId = initialModelId;
    let currentSupportsJsonMode = resolved.supportsJsonMode !== false;
    let currentSupportsJsonSchema = resolved.supportsJsonSchema !== false;
    let currentCompatibilityLevel = resolved.compatibilityLevel || "estimated";
    let modelSwitchReason = null;
    let switchCount = 0;

    while (true) {
      triedModels.push(currentModelId);
      const ep = buildGeminiEndpoint(currentModelId);
      const payload = currentModelId === initialModelId && currentSupportsJsonSchema === (resolved.supportsJsonSchema !== false)
        ? initialMeta
        : createRubricRequestPayload(promptText, {
            supportsJsonMode: currentSupportsJsonMode,
            supportsJsonSchema: currentSupportsJsonSchema
          });

      try {
        await waitForApiKeyCooldown({
          apiKey,
          signal: effectiveSignal,
          onCooldownWaiting: (cooldownMeta) => {
            if (typeof onDiagnosticStage === "function") {
              onDiagnosticStage("RATE_LIMIT_COOLDOWN_WAITING", {
                ...cooldownMeta,
                requestedModel: initialModelId,
                actualModel: ep.apiModel,
                apiModel: ep.apiModel,
                apiEndpoint: ep.apiEndpoint,
                modelSelectionMode: resolved.mode,
                modelSwitchReason,
                compatibilityLevel: currentCompatibilityLevel,
                discoveryStatus,
                queueStatus: "COOLDOWN_WAIT",
                pacingMs: effectivePacingMs ?? null
              });
            }
          }
        });

        const result = await executeGeminiWithRetry({
          endpoint: ep.endpoint,
          apiKey,
          serializedBody: payload.serializedBody,
          requestBytes: payload.requestBytes,
          requestChars: payload.requestChars,
          apiModel: ep.apiModel,
          apiEndpoint: ep.apiEndpoint,
          feature: "Pembuatan Rubrik AI",
          onDiagnosticStage: typeof onDiagnosticStage === "function"
            ? (stageName, meta = {}) => onDiagnosticStage(stageName, {
                ...meta,
                requestedModel: initialModelId,
                actualModel: ep.apiModel,
                apiModel: ep.apiModel,
                apiEndpoint: ep.apiEndpoint,
                modelSelectionMode: resolved.mode,
                modelSwitchReason,
                compatibilityLevel: currentCompatibilityLevel,
                discoveryStatus,
                queueStatus: stageName === "API_RETRY_WAITING" ? "RETRY_WAIT" : "ACTIVE",
                pacingMs: effectivePacingMs ?? meta?.pacingMs ?? null
              })
            : undefined,
          signal: effectiveSignal,
          retryOptions
        });

        return {
          ...result,
          apiModel: ep.apiModel,
          apiEndpoint: ep.apiEndpoint,
          requestedModel: initialModelId,
          actualModel: ep.apiModel,
          modelSelectionMode: resolved.mode,
          modelSwitchReason,
          compatibilityLevel: "verified",
          discoveryStatus,
          requestBytes: payload.requestBytes,
          requestChars: payload.requestChars
        };
      } catch (err) {
        if (err && typeof err === "object") {
          if (err.pacingMs == null && effectivePacingMs != null) {
            err.pacingMs = effectivePacingMs;
          }
          if (!err.queueStatus) {
            err.queueStatus = err.isCancelled ? "CANCELLED" : "FAILED";
          }
          err.requestedModel = initialModelId;
          err.actualModel = ep.apiModel;
          err.modelSelectionMode = resolved.mode;
          err.modelSwitchReason = modelSwitchReason;
          err.compatibilityLevel = currentCompatibilityLevel;
          err.discoveryStatus = discoveryStatus;
        }

        if (err?.httpStatus === 429 && err?.retryAfterSeconds > 0) {
          setApiKeyCooldown(apiKey, {
            retryAfterSeconds: err.retryAfterSeconds,
            category: err.rateLimitCategory || "rate_limit_per_minute",
            reason: err.googleMessage || ""
          });
        }

        if (err?.isModelCompatibilityError) {
          recordGeminiModelCompatibility(apiKey, ep.apiModel, "incompatible", {
            reason: err.googleMessage || err.message,
            httpStatus: err.httpStatus,
            scope: classifyCompatibilityScope(err),
            googleStatus: err.googleStatus,
            googleReason: err.googleReason,
            googleFields: err.googleFields,
            googleMessage: err.googleMessage
          });
        }

        const canAutoFallback =
          allowAutoModelFallback !== false &&
          resolved.mode === "auto" &&
          switchCount < 1 &&
          !err?.isCancelled &&
          !err?.isApiKeyError &&
          !err?.isQuotaExhausted &&
          !err?.isTemporaryRateLimit &&
          err?.httpStatus !== 429 &&
          Boolean(err?.isModelCompatibilityError);

        if (canAutoFallback) {
          if (
            (err?.httpStatus === 404 || err?.code === "MODEL_NOT_FOUND") &&
            hasPersistentCatalogStorage() &&
            discoveryOptions?.autoDiscover !== false
          ) {
            try {
              const refreshed = await discoverGeminiModels({
                apiKey,
                forceRefresh: true,
                signal: effectiveSignal,
                timeoutMs: discoveryOptions?.timeoutMs
              });
              if (refreshed?.models) {
                catalog = refreshed;
                discoveryStatus = "REFRESHED";
              }
            } catch (refreshErr) {
              if (refreshErr?.isCancelled || refreshErr?.isApiKeyError) {
                throw refreshErr;
              }
            }
          }

          if (catalog?.models?.length) {
            const candidates = getAlternativeModelCandidates({
              apiKey,
              excludeModelIds: triedModels,
              catalog,
              requiresJsonSchema: false,
              requiredInputTokens,
              requiredOutputTokens
            });
            if (candidates.length > 0) {
              const nextCandidate = candidates[0];
              switchCount++;
              modelSwitchReason = err?.httpStatus === 404
                ? `Model ${currentModelId} tidak tersedia (404), beralih ke ${nextCandidate.id}`
                : `Model ${currentModelId} tidak kompatibel (${err?.httpStatus || err?.code}), beralih ke ${nextCandidate.id}`;
              currentModelId = nextCandidate.id;
              currentSupportsJsonMode = nextCandidate.supportsJsonMode !== false;
              currentSupportsJsonSchema = nextCandidate.supportsJsonSchema !== false;
              currentCompatibilityLevel = nextCandidate.compatibilityLevel || "estimated";
              continue;
            }
          }
        }
        throw err;
      }
    }
  };

  const execution = useQueue !== false
    ? await sharedAiRequestQueue.enqueue({
        signal,
        scopeId: queueScope,
        pacingMs: queueOptions?.pacingMs,
        onQueueUpdate: (stageName, meta = {}) => {
          if (typeof onDiagnosticStage === "function") {
            onDiagnosticStage(stageName, {
              ...meta,
              requestedModel: initialModelId,
              actualModel: initialModelId,
              apiModel: initialEp.apiModel,
              apiEndpoint: initialEp.apiEndpoint,
              modelSelectionMode: resolved.mode,
              compatibilityLevel: resolved.compatibilityLevel || "estimated",
              discoveryStatus,
              requestBytes: initialMeta.requestBytes,
              requestChars: initialMeta.requestChars
            });
          }
        },
        task: ({ signal: queuedSignal, pacingMs }) => executeQueuedRubricCall(queuedSignal, pacingMs)
      })
    : await executeQueuedRubricCall(signal, null);

  const {
    response,
    responseText,
    elapsedMs,
    totalElapsedMs,
    attemptCount,
    retryCount,
    attemptHistory,
    apiModel,
    apiEndpoint,
    requestedModel,
    actualModel,
    modelSelectionMode,
    modelSwitchReason,
    compatibilityLevel,
    requestBytes,
    requestChars
  } = execution;

  if (typeof onDiagnosticStage === "function") {
    onDiagnosticStage("RESPONSE_PARSING", {
      requestedModel,
      actualModel,
      apiModel,
      apiEndpoint,
      modelSelectionMode,
      modelSwitchReason,
      compatibilityLevel,
      discoveryStatus
    });
  }

  const invalidResponse = (message) => {
    const err = createGeminiInvalidResponseError(message, {
      httpStatus: response.status,
      feature: "Pembuatan Rubrik AI",
      apiModel,
      apiEndpoint,
      requestBytes,
      requestChars,
      elapsedMs,
      totalElapsedMs,
      attemptCount,
      retryCount,
      attemptHistory
    });
    err.requestedModel = requestedModel;
    err.actualModel = actualModel;
    err.modelSelectionMode = modelSelectionMode;
    err.modelSwitchReason = modelSwitchReason;
    return err;
  };

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw invalidResponse("Format respons HTTP Gemini bukan JSON yang valid.");
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.find((part) => !part.thought && typeof part.text === "string")?.text;

  if (!rawText) {
    throw invalidResponse("Empty response received from AI model");
  }

  let parsed;
  try {
    let cleaned = rawText.trim();
    if (cleaned.startsWith("```json")) {
      cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    } else if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```$/, "");
    }
    parsed = JSON.parse(cleaned);
  } catch {
    throw invalidResponse("Rubrik Gemini bukan JSON yang valid.");
  }

  if (!parsed || !Array.isArray(parsed.rubricLevels)) {
    throw invalidResponse("Invalid response format: rubricLevels array missing");
  }

  if (parsed.rubricLevels.length !== scale) {
    throw invalidResponse(`Invalid rubricLevels count: expected ${scale}, got ${parsed.rubricLevels.length}`);
  }

  const validatedLevels = [];
  for (let i = 0; i < scale; i++) {
    const expectedLevel = i + 1;
    const item = parsed.rubricLevels[i];
    if (!item) {
      throw invalidResponse(`Missing level ${expectedLevel} in AI response`);
    }
    const levelNum = Number(item.level);
    if (levelNum !== expectedLevel) {
      throw invalidResponse(
        `Urutan level rubrik tidak valid pada level ${expectedLevel}.`
      );
    }
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : `Level ${expectedLevel}`;
    const desc =
      typeof item.desc === "string"
        ? item.desc.trim()
        : "";
    if (!desc) {
      throw invalidResponse(`Empty description for level ${expectedLevel}`);
    }
    validatedLevels.push({
      level: levelNum,
      label,
      desc
    });
  }

  recordGeminiModelSuccess(actualModel, apiKey);

  const output = {
    rubricLevels: validatedLevels
  };

  Object.defineProperty(output, "_aiMetadata", {
    value: {
      model: actualModel,
      requestedModel,
      selectionMode: modelSelectionMode,
      modelSwitchReason,
      compatibilityLevel: compatibilityLevel || "verified",
      discoveryStatus,
      apiEndpoint
    },
    enumerable: false,
    configurable: true
  });

  return output;
}
