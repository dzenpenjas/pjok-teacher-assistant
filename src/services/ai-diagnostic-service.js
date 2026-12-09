/**
 * AI Diagnostic Service for Report & Rubric Generation.
 * Provides stage constants, shared Gemini error extraction, user-facing stage labels,
 * and anonymized human-readable diagnostic text formatting.
 */
import {
  classifyRateLimit,
  isModelCompatibilityHttpError,
  parseRetryAfterSeconds
} from "./gemini-model-service.js";

export const RETRYABLE_HTTP_STATUSES = [502, 503, 504];
export const DEFAULT_RETRY_BACKOFF_MS = [2000, 4000, 8000];
export const DEFAULT_RETRY_JITTER_MS = 250;
export const PER_ATTEMPT_TIMEOUT_MS = 60000;

export const BATCH_STAGES = {
  BATCH_STARTED: "BATCH_STARTED",
  MODEL_DISCOVERY: "MODEL_DISCOVERY",
  STUDENT_SELECTED: "STUDENT_SELECTED",
  CONTEXT_BUILDING: "CONTEXT_BUILDING",
  CONTEXT_READY: "CONTEXT_READY",
  QUEUE_WAITING: "QUEUE_WAITING",
  QUEUE_PACING_WAITING: "QUEUE_PACING_WAITING",
  RATE_LIMIT_COOLDOWN_WAITING: "RATE_LIMIT_COOLDOWN_WAITING",
  API_REQUEST_START: "API_REQUEST_START",
  API_WAITING: "API_WAITING",
  API_RETRY_WAITING: "API_RETRY_WAITING",
  API_RESPONSE_RECEIVED: "API_RESPONSE_RECEIVED",
  RESPONSE_PARSING: "RESPONSE_PARSING",
  REPORT_SAVING: "REPORT_SAVING",
  STUDENT_DONE: "STUDENT_DONE",
  BATCH_DONE: "BATCH_DONE",
  BATCH_HALTED: "BATCH_HALTED",
  ERROR: "ERROR"
};

/**
 * Returns human-friendly live label for each stage.
 */
export function getDiagnosticStageLabel(stage) {
  switch (stage) {
    case BATCH_STAGES.MODEL_DISCOVERY:
      return "Memeriksa daftar model AI...";
    case BATCH_STAGES.CONTEXT_BUILDING:
      return "Menyiapkan data siswa...";
    case BATCH_STAGES.QUEUE_WAITING:
      return "Menunggu giliran antrean AI...";
    case BATCH_STAGES.QUEUE_PACING_WAITING:
      return "Menunggu antrean AI sebelum permintaan berikutnya...";
    case BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING:
      return "Menunggu masa jeda batas permintaan AI...";
    case BATCH_STAGES.API_WAITING:
      return "Menunggu respons AI...";
    case BATCH_STAGES.API_RETRY_WAITING:
      return "Menunggu percobaan ulang AI...";
    case BATCH_STAGES.RESPONSE_PARSING:
      return "Memproses hasil AI...";
    case BATCH_STAGES.REPORT_SAVING:
      return "Menyimpan laporan...";
    case BATCH_STAGES.BATCH_STARTED:
      return "Memulai proses batch...";
    case BATCH_STAGES.STUDENT_SELECTED:
      return "Memilih data siswa...";
    case BATCH_STAGES.CONTEXT_READY:
      return "Data siswa siap...";
    case BATCH_STAGES.API_REQUEST_START:
      return "Menghubungi layanan AI...";
    case BATCH_STAGES.API_RESPONSE_RECEIVED:
      return "Menerima respons AI...";
    case BATCH_STAGES.STUDENT_DONE:
      return "Selesai memproses siswa...";
    case BATCH_STAGES.BATCH_DONE:
      return "Semua laporan selesai diproses.";
    case BATCH_STAGES.BATCH_HALTED:
      return "Batch dihentikan sementara";
    case BATCH_STAGES.ERROR:
      return "Terjadi kendala pada proses.";
    default:
      return stage || "";
  }
}

export function isRetryableGeminiHttpStatus(httpStatus) {
  return RETRYABLE_HTTP_STATUSES.includes(Number(httpStatus));
}

export function getRetryReasonText(httpStatus) {
  const status = Number(httpStatus);
  if (status === 503) return "Layanan AI sedang tidak tersedia.";
  if (status === 502) return "Koneksi ke server AI bermasalah sementara.";
  if (status === 504) return "Gateway layanan AI lambat merespons.";
  return "Gangguan sementara pada layanan AI.";
}

export function calculateRetryDelayMs(retryIndex, options = {}) {
  const backoffList = Array.isArray(options.backoffMs) && options.backoffMs.length
    ? options.backoffMs
    : DEFAULT_RETRY_BACKOFF_MS;
  const clampedIdx = Math.max(0, Math.min(Number(retryIndex) || 0, backoffList.length - 1));
  const baseMs = Math.max(0, Number(backoffList[clampedIdx] ?? 0));
  const maxJitter = Number.isFinite(Number(options.maxJitterMs))
    ? Math.max(0, Number(options.maxJitterMs))
    : DEFAULT_RETRY_JITTER_MS;
  const randomFn = typeof options.random === "function" ? options.random : Math.random;
  const jitterMs = maxJitter > 0 ? Math.round(randomFn() * maxJitter) : 0;
  return baseMs + jitterMs;
}

/**
 * Categorizes AI diagnostic errors into teacher-friendly labels.
 */
export function getFriendlyErrorMessage(errorCode, originalError, httpStatus, googleStatus, googleMessage, extra = {}) {
  const safeGoogleMsg = typeof googleMessage === "string" && googleMessage.trim() && googleMessage.trim() !== "-"
    ? googleMessage.trim()
    : "";
  const retryAfterSec = extra?.retryAfterSeconds != null && Number.isFinite(Number(extra.retryAfterSeconds))
    ? Number(extra.retryAfterSeconds)
    : null;
  const rateLimitCategory = extra?.rateLimitCategory || "";

  if (httpStatus === 401 || httpStatus === 403 || errorCode === "AUTH_ERROR") {
    return safeGoogleMsg
      ? `Izin akses AI tidak valid (Periksa API Key). Detail Google: ${safeGoogleMsg}`
      : "Izin akses AI tidak valid (Periksa API Key).";
  }
  if (errorCode === "NO_COMPATIBLE_MODEL") {
    return originalError && typeof originalError === "string" && originalError.trim()
      ? originalError.trim()
      : "Tidak ada model AI yang kompatibel untuk format dan kapasitas permintaan ini. Periksa daftar model di Pengaturan → AI.";
  }
  if (errorCode === "MODEL_DISCOVERY_FAILED") {
    return safeGoogleMsg
      ? `Gagal memeriksa daftar model AI dari Google Gemini. Detail Google: ${safeGoogleMsg}`
      : (originalError && typeof originalError === "string" ? originalError : "Gagal memeriksa daftar model AI dari Google Gemini.");
  }
  if (httpStatus === 404 || errorCode === "MODEL_NOT_FOUND") {
    return safeGoogleMsg
      ? `Model AI tidak tersedia untuk project/kunci ini. Detail Google: ${safeGoogleMsg}`
      : "Model AI tidak tersedia untuk project/kunci ini.";
  }
  if (rateLimitCategory === "quota_billing") {
    return safeGoogleMsg
      ? `Kuota atau billing API key Gemini tidak mencukupi. Periksa paket dan penagihan proyek Anda. Detail Google: ${safeGoogleMsg}`
      : "Kuota atau billing API key Gemini tidak mencukupi. Periksa paket dan penagihan proyek Anda.";
  }
  if (rateLimitCategory === "quota_daily_exhausted") {
    return safeGoogleMsg
      ? `Kuota harian API key Gemini habis. Coba lagi setelah kuota harian direset atau gunakan API key lain. Detail Google: ${safeGoogleMsg}`
      : "Kuota harian API key Gemini habis. Coba lagi setelah kuota harian direset atau gunakan API key lain.";
  }
  if (errorCode === "QUOTA_EXHAUSTED" || extra?.isQuotaExhausted) {
    return safeGoogleMsg
      ? `Kuota API key Gemini habis (Quota exhausted). Periksa kuota atau billing API key Anda. Detail Google: ${safeGoogleMsg}`
      : "Kuota API key Gemini habis (Quota exhausted). Periksa kuota atau billing API key Anda.";
  }
  if (httpStatus === 429 || errorCode === "RATE_LIMIT_EXCEEDED") {
    const waitHint = retryAfterSec != null && retryAfterSec > 0
      ? ` Tunggu sekitar ${retryAfterSec} detik sebelum melanjutkan.`
      : " Tunggu sebentar sebelum melanjutkan.";
    if (rateLimitCategory === "quota_unidentified") {
      return safeGoogleMsg
        ? `Batas permintaan atau kuota AI tercapai (kategori kuota belum teridentifikasi).${waitHint} Detail Google: ${safeGoogleMsg}`
        : `Batas permintaan atau kuota AI tercapai (kategori kuota belum teridentifikasi).${waitHint}`;
    }
    return safeGoogleMsg
      ? `Terlalu banyak permintaan dalam waktu singkat (Rate limit per menit).${waitHint} Detail Google: ${safeGoogleMsg}`
      : `Terlalu banyak permintaan dalam waktu singkat (Rate limit per menit).${waitHint}`;
  }
  if (
    httpStatus === 400 ||
    errorCode === "INVALID_ARGUMENT" ||
    errorCode === "HTTP_400_ERROR" ||
    googleStatus === "INVALID_ARGUMENT" ||
    (typeof originalError === "string" && originalError.includes("INVALID_ARGUMENT"))
  ) {
    return safeGoogleMsg
      ? `Permintaan AI ditolak (HTTP 400 — ${googleStatus || "INVALID_ARGUMENT"}). Alasan Google: ${safeGoogleMsg}`
      : "Permintaan AI ditolak (HTTP 400 — INVALID_ARGUMENT). Periksa alasan dan field penolakan Google pada detail diagnostik.";
  }
  if (httpStatus >= 500 || errorCode === "AI_SERVER_ERROR") {
    return safeGoogleMsg
      ? `Kendala teknis pada server AI. Detail Google: ${safeGoogleMsg}`
      : "Kendala teknis pada server AI.";
  }

  switch (errorCode) {
    case "BATCH_CANCELLED":
      return "Proses batch dibatalkan oleh pengguna.";
    case "CONTEXT_BUILD_ERROR":
      return "Gagal menyusun konteks data siswa.";
    case "AI_REQUEST_TIMEOUT":
      return "Permintaan AI terlalu lama (Timeout).";
    case "INVALID_AI_RESPONSE":
      return "Format jawaban AI tidak sesuai yang diharapkan.";
    case "SAVE_ERROR":
      return "Gagal menyimpan laporan ke penyimpanan.";
    case "AI_REQUEST_ERROR":
      return safeGoogleMsg
        ? `Kendala teknis pada layanan AI. Detail Google: ${safeGoogleMsg}`
        : "Kendala teknis pada layanan AI.";
    case "NETWORK_ERROR":
      return "Kendala jaringan. Pastikan koneksi internet stabil.";
    default:
      if (originalError && typeof originalError === "string" && originalError.includes("Network")) {
        return "Kendala jaringan. Pastikan koneksi internet stabil.";
      }
      return originalError || "Kendala tidak dikenal.";
  }
}

/**
 * Sanitizes error messages for UI & clipboard diagnostic export.
 * Strips API keys, auth headers, student identifiers, raw payload echoes, HTML, and oversized text.
 */
export function sanitizeDiagnosticErrorMessage(rawMsg, options = {}) {
  if (!rawMsg || typeof rawMsg !== "string") return "-";
  let str = rawMsg;

  const secretToRedact = typeof options === "string"
    ? options
    : (typeof options?.secretToRedact === "string" ? options.secretToRedact : "");
  const redactStrings = Array.isArray(options?.redactStrings) ? options.redactStrings : [];

  if (secretToRedact && secretToRedact.trim()) {
    str = str.split(secretToRedact.trim()).join("[REDACTED_API_KEY]");
  }

  for (const sensitive of redactStrings) {
    if (typeof sensitive !== "string") continue;
    const trimmed = sensitive.trim();
    if (trimmed.length < 3) continue;
    str = str.split(trimmed).join("[REDACTED]");
  }

  // Redact API keys and authorization headers
  str = str.replace(/AIza[0-9A-Za-z_-]{35}/g, "[REDACTED_API_KEY]");
  str = str.replace(/\bAQ\.[0-9A-Za-z_-]{8,}/g, "[REDACTED_API_KEY]");
  str = str.replace(/key=[^&\s"'`]+/gi, "key=[REDACTED]");
  str = str.replace(/x-goog-api-key\s*:\s*[^,\s"'`]+/gi, "x-goog-api-key: [REDACTED]");
  str = str.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  str = str.replace(/authorization\s*:\s*[^,\s"'`]+/gi, "authorization: [REDACTED]");

  // Strip raw JSON payloads / contents / prompts / student private data
  if (str.includes('"contents"') || str.includes('"parts"') || str.includes('"text"')) {
    str = str.replace(/\{[\s\S]*"contents"[\s\S]*\}/g, "[PAYLOAD_REDACTED]");
  }

  // Strip raw HTML error pages (e.g. <html>...</html> or <!DOCTYPE...)
  if (/<(!DOCTYPE|html|body|script)[\s\S]*>/i.test(str)) {
    str = "[RAW_HTML_RESPONSE_FILTERED]";
  }

  // If the message still looks like an unsanitized raw JSON response body
  if (str.trim().startsWith("{") && str.trim().endsWith("}")) {
    try {
      const parsed = JSON.parse(str);
      if (parsed?.error?.message) {
        str = sanitizeDiagnosticErrorMessage(String(parsed.error.message), options);
      } else {
        str = "[FILTERED_RAW_RESPONSE]";
      }
    } catch {
      str = "[FILTERED_RAW_RESPONSE]";
    }
  }

  // Ensure message is trimmed and not excessively long (max 220 chars) to prevent prompt leakage
  str = str.trim();
  if (str.length > 220) {
    str = str.slice(0, 220) + "...";
  }

  return str || "-";
}

/**
 * Extracts structured Google Gemini REST error metadata without leaking keys or payload PII.
 */
export function extractGoogleErrorMetadata(responseText, { httpStatus = null, secretToRedact = "", redactStrings = [] } = {}) {
  let parsedError = null;
  try {
    parsedError = typeof responseText === "string" ? JSON.parse(responseText) : null;
  } catch {
    parsedError = null;
  }

  const details = Array.isArray(parsedError?.error?.details) ? parsedError.error.details : [];
  const reason = details.find(detail => detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo")?.reason;
  const googleReason = typeof reason === "string" && /^[A-Z0-9_]{1,80}$/.test(reason) ? reason : null;
  const googleFields = details
    .filter(detail => detail?.["@type"] === "type.googleapis.com/google.rpc.BadRequest")
    .flatMap(detail => Array.isArray(detail.fieldViolations) ? detail.fieldViolations : [])
    .map(violation => violation?.field)
    .filter(field => typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.\[\]]{0,119}$/.test(field))
    .slice(0, 10);

  const rawStatus = parsedError?.error?.status;
  const googleStatus = typeof rawStatus === "string" && /^[A-Z_]{1,80}$/.test(rawStatus)
    ? rawStatus
    : (httpStatus === 404 ? "NOT_FOUND" : null);

  const rawMessage = typeof parsedError?.error?.message === "string" ? parsedError.error.message : "";
  const sanitizedMessage = rawMessage
    ? sanitizeDiagnosticErrorMessage(rawMessage, { secretToRedact, redactStrings })
    : "";
  const googleMessage = sanitizedMessage && sanitizedMessage !== "-" && sanitizedMessage !== "[RAW_HTML_RESPONSE_FILTERED]"
    ? sanitizedMessage
    : null;

  return {
    googleStatus,
    googleMessage,
    googleReason,
    googleFields,
    rawMessage
  };
}

/**
 * Classifies Gemini HTTP errors before constructing the final Error object.
 * Shared consistently across report-ai-service.js and rubric-ai-service.js.
 */
export function createGeminiHttpError({
  httpStatus,
  responseText = "",
  responseHeaders = null,
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
  requestBytes = null,
  requestChars = null,
  apiKey = "",
  feature = "AI",
  elapsedMs = null,
  redactStrings = []
}) {
  const {
    googleStatus,
    googleMessage,
    googleReason,
    googleFields,
    rawMessage
  } = extractGoogleErrorMetadata(responseText, {
    httpStatus,
    secretToRedact: apiKey,
    redactStrings
  });

  const combinedText = `${rawMessage} ${googleReason || ""} ${googleStatus || ""} ${String(responseText || "").slice(0, 500)}`;
  const rawRetryAfter = responseHeaders && typeof responseHeaders.get === "function"
    ? responseHeaders.get("retry-after")
    : (responseHeaders?.["retry-after"] ?? responseHeaders?.["Retry-After"] ?? null);
  const retryAfterSeconds = httpStatus === 429 ? parseRetryAfterSeconds(rawRetryAfter) : null;
  const rateLimitInfo = classifyRateLimit({
    httpStatus,
    googleStatus,
    googleReason,
    googleMessage,
    responseText,
    retryAfterSeconds
  });
  const rateLimitCategory = rateLimitInfo.category;
  const quotaExhausted = rateLimitInfo.isQuotaExhausted;
  const modelCompatibilityError = isModelCompatibilityHttpError({
    httpStatus,
    googleStatus,
    googleReason,
    googleFields,
    googleMessage,
    responseText
  });

  let code = "AI_REQUEST_ERROR";
  let isApiKeyError = false;

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    googleReason === "API_KEY_INVALID" ||
    /API_KEY_INVALID|API key not valid|INVALID_API_KEY|PERMISSION_DENIED/i.test(combinedText)
  ) {
    isApiKeyError = true;
    code = "AUTH_ERROR";
  } else if (httpStatus === 404) {
    code = "MODEL_NOT_FOUND";
  } else if (httpStatus === 400) {
    if (googleStatus === "INVALID_ARGUMENT" || /INVALID_ARGUMENT/i.test(combinedText)) {
      code = "INVALID_ARGUMENT";
    } else {
      code = "HTTP_400_ERROR";
    }
  } else if (httpStatus === 429) {
    code = quotaExhausted ? "QUOTA_EXHAUSTED" : "RATE_LIMIT_EXCEEDED";
  } else if (httpStatus >= 500) {
    code = "AI_SERVER_ERROR";
  }

  let message;
  if (code === "AUTH_ERROR") {
    const authStatus = googleReason || googleStatus || "AUTH_ERROR";
    message = googleMessage
      ? `API key tidak valid (${httpStatus} ${authStatus}): ${googleMessage}`
      : `API key tidak valid (${httpStatus} ${authStatus}). Periksa Gemini API Key di Pengaturan → AI.`;
  } else if (code === "MODEL_NOT_FOUND") {
    const detail = googleMessage || googleStatus || "NOT_FOUND";
    message = `Model Gemini tidak tersedia untuk API key/project ini. API error (404): ${detail}`;
  } else if (httpStatus === 429) {
    const detail = googleMessage || googleStatus || rateLimitCategory;
    if (rateLimitCategory === "quota_billing") {
      message = `Kuota atau billing API key Gemini tidak mencukupi (HTTP 429): ${detail}`;
    } else if (rateLimitCategory === "quota_daily_exhausted") {
      message = `Kuota harian API key Gemini habis (HTTP 429): ${detail}`;
    } else if (rateLimitCategory === "quota_unidentified") {
      message = `Batas kuota atau laju API key Gemini tercapai (HTTP 429, kategori belum teridentifikasi): ${detail}`;
    } else {
      message = `Batas permintaan per menit tercapai (HTTP 429): ${detail}`;
    }
  } else if (httpStatus === 400) {
    const metaParts = [
      googleReason ? `reason: ${googleReason}` : "",
      googleFields.length ? `fields: ${googleFields.join(", ")}` : ""
    ].filter(Boolean).join("; ");
    const baseStatus = googleStatus || "INVALID_ARGUMENT";
    if (googleMessage && googleMessage !== baseStatus) {
      message = `API error (400): ${baseStatus}${metaParts ? ` (${metaParts})` : ""} — ${googleMessage}`;
    } else if (metaParts) {
      message = `API error (400): ${baseStatus} (${metaParts})`;
    } else {
      message = `API error (400): ${googleStatus || "Request contains an invalid argument."}`;
    }
  } else {
    const detail = googleMessage
      ? `${googleStatus ? `[${googleStatus}] ` : ""}${googleMessage}`
      : (googleStatus || "Gemini menolak permintaan.");
    message = `API error (${httpStatus}): ${detail}`;
  }

  const error = new Error(message);
  error.httpStatus = httpStatus;
  error.status = httpStatus;
  error.code = code;
  error.isApiKeyError = isApiKeyError;
  error.isQuotaExhausted = quotaExhausted;
  error.isTemporaryRateLimit = rateLimitInfo.isTemporaryRateLimit;
  error.rateLimitCategory = rateLimitCategory;
  error.isModelCompatibilityError = modelCompatibilityError;
  error.retryAfterSeconds = retryAfterSeconds;
  error.googleStatus = googleStatus;
  error.googleMessage = googleMessage;
  error.googleReason = googleReason;
  error.googleFields = googleFields;
  error.apiModel = apiModel;
  error.apiEndpoint = apiEndpoint;
  error.requestBytes = requestBytes;
  error.requestChars = requestChars;
  error.elapsedMs = elapsedMs;
  error.feature = feature;
  return error;
}

export function createGeminiMissingApiKeyError({
  feature = "AI",
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent"
} = {}) {
  const error = new Error("API key is required");
  error.code = "AUTH_ERROR";
  error.isApiKeyError = true;
  error.feature = feature;
  error.apiModel = apiModel;
  error.apiEndpoint = apiEndpoint;
  return error;
}

export function createGeminiTransportError({
  aborted = false,
  feature = "AI",
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
  requestBytes = null,
  requestChars = null,
  elapsedMs = null
} = {}) {
  const error = new Error(
    aborted
      ? "AI request timed out after 60 seconds"
      : "Koneksi ke Gemini gagal."
  );
  error.code = aborted ? "AI_REQUEST_TIMEOUT" : "NETWORK_ERROR";
  error.apiModel = apiModel;
  error.apiEndpoint = apiEndpoint;
  error.requestBytes = requestBytes;
  error.requestChars = requestChars;
  error.elapsedMs = elapsedMs;
  error.feature = feature;
  return error;
}

export function createBatchCancelledError({
  feature = "AI",
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
  requestBytes = null,
  requestChars = null,
  attemptCount = 0,
  retryCount = 0,
  attemptHistory = [],
  elapsedMs = null
} = {}) {
  const error = new Error("Proses batch dibatalkan oleh pengguna.");
  error.code = "BATCH_CANCELLED";
  error.isCancelled = true;
  error.feature = feature;
  error.apiModel = apiModel;
  error.apiEndpoint = apiEndpoint;
  error.requestBytes = requestBytes;
  error.requestChars = requestChars;
  error.attemptCount = attemptCount;
  error.retryCount = retryCount;
  error.attemptHistory = attemptHistory;
  error.elapsedMs = elapsedMs;
  error.totalElapsedMs = elapsedMs;
  error.stopReason = "Batch dibatalkan oleh pengguna";
  return error;
}

function waitWithAbortSignal(delayMs, signal, onCancel) {
  if (signal?.aborted) {
    return Promise.reject(onCancel());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      reject(onCancel());
    };
    const timerId = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, delayMs);

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Shared sequential retry runner for Gemini REST calls.
 * Retries strictly for HTTP 502, 503, and 504 up to 3 times with exponential backoff (2s, 4s, 8s + small jitter).
 * Maintains a fresh 60s per-attempt timeout and immediately aborts retries when external signal cancels.
 */
export async function executeGeminiWithRetry({
  endpoint,
  apiKey,
  serializedBody,
  requestBytes = null,
  requestChars = null,
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
  feature = "AI",
  redactStrings = [],
  onDiagnosticStage,
  signal,
  retryOptions = {}
}) {
  const backoffMs = Array.isArray(retryOptions?.backoffMs) && retryOptions.backoffMs.length
    ? retryOptions.backoffMs
    : DEFAULT_RETRY_BACKOFF_MS;
  const maxRetries = Number.isInteger(retryOptions?.maxRetries)
    ? Math.max(0, retryOptions.maxRetries)
    : Math.min(3, backoffMs.length);
  const timeoutMs = Number(retryOptions?.timeoutMs) > 0
    ? Number(retryOptions.timeoutMs)
    : PER_ATTEMPT_TIMEOUT_MS;

  const attemptHistory = [];
  const overallStartedAt = Date.now();

  if (signal?.aborted) {
    throw createBatchCancelledError({
      feature,
      apiModel,
      apiEndpoint,
      requestBytes,
      requestChars,
      attemptCount: 0,
      retryCount: 0,
      attemptHistory: [],
      elapsedMs: 0
    });
  }

  for (let attemptIdx = 0; attemptIdx <= maxRetries; attemptIdx++) {
    const attemptNumber = attemptIdx + 1;

    if (signal?.aborted) {
      throw createBatchCancelledError({
        feature,
        apiModel,
        apiEndpoint,
        requestBytes,
        requestChars,
        attemptCount: attemptIdx,
        retryCount: Math.max(0, attemptIdx - 1),
        attemptHistory: [...attemptHistory],
        elapsedMs: Date.now() - overallStartedAt
      });
    }

    if (typeof onDiagnosticStage === "function") {
      onDiagnosticStage("API_REQUEST_START", {
        attempt: attemptNumber,
        maxAttempts: maxRetries + 1,
        retryAttempt: attemptIdx,
        maxRetries,
        attemptHistory: [...attemptHistory],
        requestBytes,
        requestChars,
        apiModel,
        apiEndpoint
      });
      onDiagnosticStage("API_WAITING", {
        attempt: attemptNumber,
        maxAttempts: maxRetries + 1,
        retryAttempt: attemptIdx,
        maxRetries,
        attemptHistory: [...attemptHistory],
        requestBytes,
        requestChars,
        apiModel,
        apiEndpoint
      });
    }

    const attemptController = new AbortController();
    let abortReason = null;
    const onExternalAbort = () => {
      abortReason = "cancelled";
      attemptController.abort();
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timeoutId = setTimeout(() => {
      if (!abortReason) abortReason = "timeout";
      attemptController.abort();
    }, timeoutMs);

    const attemptStartedAt = Date.now();
    let response;
    let responseText;

    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey.trim()
        },
        body: serializedBody,
        signal: attemptController.signal
      });
      responseText = await response.text();
    } catch (networkErr) {
      const attemptDurationMs = Date.now() - attemptStartedAt;

      if (signal?.aborted || abortReason === "cancelled") {
        attemptHistory.push({
          attempt: attemptNumber,
          httpStatus: null,
          errorCode: "BATCH_CANCELLED",
          googleStatus: null,
          durationMs: attemptDurationMs,
          retryWaitMs: null
        });
        throw createBatchCancelledError({
          feature,
          apiModel,
          apiEndpoint,
          requestBytes,
          requestChars,
          attemptCount: attemptNumber,
          retryCount: attemptIdx,
          attemptHistory: [...attemptHistory],
          elapsedMs: Date.now() - overallStartedAt
        });
      }

      const isAborted = abortReason === "timeout" ||
        networkErr?.name === "AbortError" ||
        networkErr?.name === "TimeoutError" ||
        attemptController.signal.aborted;

      const transportErr = createGeminiTransportError({
        aborted: isAborted,
        feature,
        apiModel,
        apiEndpoint,
        requestBytes,
        requestChars,
        elapsedMs: attemptDurationMs
      });

      attemptHistory.push({
        attempt: attemptNumber,
        httpStatus: null,
        errorCode: transportErr.code,
        googleStatus: null,
        durationMs: attemptDurationMs,
        retryWaitMs: null
      });

      transportErr.attemptCount = attemptNumber;
      transportErr.retryCount = attemptIdx;
      transportErr.retryExhausted = false;
      transportErr.attemptHistory = [...attemptHistory];
      transportErr.totalElapsedMs = Date.now() - overallStartedAt;
      transportErr.stopReason = transportErr.code === "AI_REQUEST_TIMEOUT"
        ? "Batas waktu permintaan (60 detik) tercapai"
        : "Kendala koneksi jaringan";
      throw transportErr;
    } finally {
      clearTimeout(timeoutId);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }

    const attemptDurationMs = Date.now() - attemptStartedAt;

    if (typeof onDiagnosticStage === "function") {
      onDiagnosticStage("API_RESPONSE_RECEIVED", {
        httpStatus: response.status,
        elapsedMs: attemptDurationMs,
        attempt: attemptNumber,
        maxAttempts: maxRetries + 1,
        retryAttempt: attemptIdx,
        maxRetries,
        apiModel,
        apiEndpoint,
        requestBytes,
        requestChars
      });
    }

    if (response.ok) {
      attemptHistory.push({
        attempt: attemptNumber,
        httpStatus: response.status,
        errorCode: null,
        googleStatus: "OK",
        durationMs: attemptDurationMs,
        retryWaitMs: null
      });
      return {
        response,
        responseText,
        elapsedMs: attemptDurationMs,
        totalElapsedMs: Date.now() - overallStartedAt,
        attemptCount: attemptNumber,
        retryCount: attemptIdx,
        attemptHistory: [...attemptHistory]
      };
    }

    const httpError = createGeminiHttpError({
      httpStatus: response.status,
      responseText,
      responseHeaders: response?.headers || null,
      apiModel,
      apiEndpoint,
      requestBytes,
      requestChars,
      apiKey,
      feature,
      elapsedMs: attemptDurationMs,
      redactStrings
    });

    const canRetry = isRetryableGeminiHttpStatus(response.status) &&
      attemptIdx < maxRetries &&
      !signal?.aborted;

    if (canRetry) {
      const waitMs = calculateRetryDelayMs(attemptIdx, {
        backoffMs,
        maxJitterMs: retryOptions?.maxJitterMs,
        random: retryOptions?.random
      });
      const waitSeconds = Math.max(1, Math.round(waitMs / 1000));
      const nextRetryAttempt = attemptIdx + 1;
      const reasonText = getRetryReasonText(response.status);

      attemptHistory.push({
        attempt: attemptNumber,
        httpStatus: response.status,
        errorCode: httpError.code,
        googleStatus: httpError.googleStatus,
        durationMs: attemptDurationMs,
        retryWaitMs: waitMs
      });

      if (typeof onDiagnosticStage === "function") {
        onDiagnosticStage("API_RETRY_WAITING", {
          retryAttempt: nextRetryAttempt,
          maxRetries,
          waitMs,
          waitSeconds,
          retryStartedAt: new Date().toISOString(),
          httpStatus: response.status,
          googleStatus: httpError.googleStatus,
          reasonText,
          attemptHistory: [...attemptHistory],
          apiModel,
          apiEndpoint,
          requestBytes,
          requestChars
        });
      }

      await waitWithAbortSignal(waitMs, signal, () =>
        createBatchCancelledError({
          feature,
          apiModel,
          apiEndpoint,
          requestBytes,
          requestChars,
          attemptCount: attemptNumber,
          retryCount: attemptIdx,
          attemptHistory: [...attemptHistory],
          elapsedMs: Date.now() - overallStartedAt
        })
      );
      continue;
    }

    attemptHistory.push({
      attempt: attemptNumber,
      httpStatus: response.status,
      errorCode: httpError.code,
      googleStatus: httpError.googleStatus,
      durationMs: attemptDurationMs,
      retryWaitMs: null
    });

    const retryExhausted = isRetryableGeminiHttpStatus(response.status) && attemptIdx >= maxRetries;
    const stopReason = signal?.aborted
      ? "Batch dibatalkan oleh pengguna"
      : retryExhausted
        ? `Seluruh ${maxRetries} percobaan ulang gagal (HTTP ${response.status})`
        : `HTTP ${response.status} (${httpError.code}) tidak dapat di-retry`;

    httpError.attemptCount = attemptNumber;
    httpError.retryCount = attemptIdx;
    httpError.retryExhausted = retryExhausted;
    httpError.attemptHistory = [...attemptHistory];
    httpError.totalElapsedMs = Date.now() - overallStartedAt;
    httpError.stopReason = stopReason;
    throw httpError;
  }
}

export function createGeminiInvalidResponseError(
  message,
  {
    httpStatus = 200,
    feature = "AI",
    apiModel = "gemini-3.8-flash",
    apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
    requestBytes = null,
    requestChars = null,
    elapsedMs = null,
    totalElapsedMs = null,
    attemptCount = 1,
    retryCount = 0,
    attemptHistory = []
  } = {}
) {
  const error = new Error(message);
  error.code = "INVALID_AI_RESPONSE";
  error.httpStatus = httpStatus;
  error.status = httpStatus;
  error.apiModel = apiModel;
  error.apiEndpoint = apiEndpoint;
  error.requestBytes = requestBytes;
  error.requestChars = requestChars;
  error.elapsedMs = elapsedMs;
  error.totalElapsedMs = totalElapsedMs ?? elapsedMs;
  error.attemptCount = attemptCount;
  error.retryCount = retryCount;
  error.attemptHistory = Array.isArray(attemptHistory) ? attemptHistory : [];
  error.stopReason = "Format respons AI tidak valid (tidak di-retry)";
  error.feature = feature;
  return error;
}

/**
 * Returns an anonymized student label so diagnostics never expose student PII.
 */
export function anonymizeDiagnosticStudent(entry, totalStudents = null) {
  if (!entry) return "-";
  if (entry.studentIndex != null && Number(entry.studentIndex) > 0) {
    const idx = Number(entry.studentIndex);
    const total = Number(totalStudents);
    return Number.isFinite(total) && total > 0 ? `Siswa #${idx} dari ${total}` : `Siswa #${idx}`;
  }
  if (entry.studentName || entry.studentId) {
    return "Siswa [Anonim]";
  }
  return "-";
}

/**
 * Builds a standardized, PII-safe diagnostic snapshot from a failed AI call.
 */
export function buildAiDiagnosticSnapshot({
  feature = "Laporan AI",
  stage = BATCH_STAGES.ERROR,
  lastCompletedStage = null,
  failureStage = null,
  studentIndex = null,
  totalStudents = null,
  assessmentCount = 0,
  growthCount = 0,
  observationCount = 0,
  error = null,
  requestStartedAt = null,
  responseReceivedAt = null,
  elapsedMs = null,
  totalElapsedMs = null,
  apiModel = "gemini-3.8-flash",
  apiEndpoint = "v1beta/models/gemini-3.8-flash:generateContent",
  requestBytes = null,
  requestChars = null,
  attemptCount = null,
  retryCount = null,
  retryExhausted = false,
  attemptHistory = null,
  stopReason = null,
  queueStatus = null,
  pacingMs = null,
  pacingWaitMs = null,
  queuePosition = null,
  queueLength = null,
  requestedModel = null,
  actualModel = null,
  modelSelectionMode = null,
  modelSwitchReason = null,
  batchRecoveryStatus = null,
  compatibilityLevel = null,
  discoveryStatus = null,
  rateLimitCategory = null,
  cooldownWaitMs = null,
  cooldownUntilMs = null
} = {}) {
  const resolvedStage = failureStage || stage || BATCH_STAGES.ERROR;
  const resolvedElapsed = elapsedMs ?? error?.elapsedMs ?? (requestStartedAt
    ? Math.max(0, Date.now() - new Date(requestStartedAt).getTime())
    : null);
  const resolvedHistory = Array.isArray(attemptHistory)
    ? attemptHistory
    : (Array.isArray(error?.attemptHistory) ? error.attemptHistory : []);
  const resolvedAttemptCount = attemptCount ?? error?.attemptCount ?? (resolvedHistory.length || null);
  const resolvedRetryCount = retryCount ?? error?.retryCount ?? (resolvedAttemptCount != null ? Math.max(0, resolvedAttemptCount - 1) : null);
  const resolvedActualModel = error?.actualModel || error?.apiModel || actualModel || apiModel;

  return {
    feature,
    stage: resolvedStage,
    lastCompletedStage: lastCompletedStage || null,
    failureStage: resolvedStage,
    studentIndex,
    totalStudents,
    assessmentCount,
    growthCount,
    observationCount,
    apiModel: resolvedActualModel,
    apiEndpoint: error?.apiEndpoint || apiEndpoint,
    requestedModel: requestedModel || error?.requestedModel || resolvedActualModel,
    actualModel: resolvedActualModel,
    modelSelectionMode: modelSelectionMode || error?.modelSelectionMode || null,
    modelSwitchReason: modelSwitchReason || error?.modelSwitchReason || null,
    batchRecoveryStatus: batchRecoveryStatus || error?.batchRecoveryStatus || null,
    compatibilityLevel: compatibilityLevel || error?.compatibilityLevel || null,
    discoveryStatus: discoveryStatus || error?.discoveryStatus || null,
    rateLimitCategory: rateLimitCategory || error?.rateLimitCategory || null,
    cooldownWaitMs: cooldownWaitMs ?? error?.cooldownWaitMs ?? null,
    cooldownUntilMs: cooldownUntilMs ?? error?.cooldownUntilMs ?? null,
    retryAfterSeconds: error?.retryAfterSeconds ?? null,
    isQuotaExhausted: Boolean(error?.isQuotaExhausted),
    isModelCompatibilityError: Boolean(error?.isModelCompatibilityError),
    queueStatus: queueStatus || error?.queueStatus || null,
    pacingMs: pacingMs ?? error?.pacingMs ?? null,
    pacingWaitMs: pacingWaitMs ?? error?.pacingWaitMs ?? null,
    queuePosition: queuePosition ?? error?.queuePosition ?? null,
    queueLength: queueLength ?? error?.queueLength ?? null,
    requestBytes: error?.requestBytes ?? requestBytes,
    requestChars: error?.requestChars ?? requestChars,
    requestStartedAt,
    responseReceivedAt,
    elapsedMs: resolvedElapsed,
    totalElapsedMs: totalElapsedMs ?? error?.totalElapsedMs ?? resolvedElapsed,
    attemptCount: resolvedAttemptCount,
    retryCount: resolvedRetryCount,
    retryExhausted: Boolean(retryExhausted || error?.retryExhausted),
    attemptHistory: resolvedHistory,
    stopReason: stopReason || error?.stopReason || null,
    httpStatus: error?.httpStatus ?? error?.status ?? null,
    googleStatus: error?.googleStatus || null,
    googleMessage: error?.googleMessage || null,
    googleReason: error?.googleReason || null,
    googleFields: Array.isArray(error?.googleFields) ? error.googleFields : [],
    errorCode: error?.code || (error?.isApiKeyError ? "AUTH_ERROR" : "AI_REQUEST_ERROR"),
    errorMessage: error?.message || "Kendala tidak dikenal."
  };
}

function formatAttemptHistoryText(attemptHistory) {
  if (!Array.isArray(attemptHistory) || attemptHistory.length === 0) {
    return "-";
  }
  return attemptHistory.map((item, idx) => {
    const attemptNo = item?.attempt ?? (idx + 1);
    const statusPart = item?.httpStatus != null
      ? `HTTP ${item.httpStatus}`
      : (item?.errorCode || "ERR");
    const durPart = item?.durationMs != null ? `${item.durationMs}ms` : "-";
    const waitPart = item?.retryWaitMs != null ? `, tunggu ${Math.round(item.retryWaitMs / 1000)}s` : "";
    return `#${attemptNo} ${statusPart} (${durPart}${waitPart})`;
  }).join(" | ");
}

/**
 * Formats diagnostic state into a clean, human-readable text block for clipboard.
 * Strictly excludes API keys, request headers, full prompt, student PII, and full report contents.
 */
export function formatAiDiagnosticText(diag) {
  if (!diag) return "AI REPORT DIAGNOSTIC\nNo diagnostic data available.";

  const feature = diag.feature || "Laporan AI";
  const runId = diag.runId || "-";
  const stageLabel = getDiagnosticStageLabel(diag.stage) || "-";
  const anonymizedStudent = anonymizeDiagnosticStudent(diag, diag.totalStudents);
  const progress = (diag.totalStudents != null && diag.totalStudents > 0)
    ? `${diag.studentIndex || 0} / ${diag.totalStudents}`
    : "-";

  let elapsed = "-";
  if (diag.elapsedMs != null) {
    elapsed = `${diag.elapsedMs}ms`;
  } else if (diag.requestStartedAt) {
    const ms = Date.now() - new Date(diag.requestStartedAt).getTime();
    elapsed = `${Math.max(0, ms)}ms`;
  }

  const httpStatus = diag.httpStatus != null ? String(diag.httpStatus) : "-";
  const googleStatus = diag.googleStatus || (diag.lastFailure?.googleStatus) || "-";
  const rawGoogleMsg = diag.googleMessage || diag.lastFailure?.googleMessage || "";
  const googleMessage = rawGoogleMsg ? sanitizeDiagnosticErrorMessage(rawGoogleMsg) : "-";
  const errorCode = diag.errorCode || "-";
  const rawError = diag.errorMessage || "-";
  const retryAfterSeconds = diag.retryAfterSeconds ?? diag.lastFailure?.retryAfterSeconds ?? null;
  const rateLimitCategory = diag.rateLimitCategory || diag.lastFailure?.rateLimitCategory || null;
  const compatibilityLevel = diag.compatibilityLevel || diag.lastFailure?.compatibilityLevel || "-";
  const discoveryStatus = diag.discoveryStatus || diag.lastFailure?.discoveryStatus || "-";
  const cooldownWaitMs = diag.cooldownWaitMs ?? diag.lastFailure?.cooldownWaitMs ?? null;
  const friendlyError = getFriendlyErrorMessage(
    diag.errorCode,
    diag.errorMessage,
    diag.httpStatus,
    diag.googleStatus,
    rawGoogleMsg,
    {
      retryAfterSeconds,
      isQuotaExhausted: diag.isQuotaExhausted || diag.lastFailure?.isQuotaExhausted,
      rateLimitCategory
    }
  );
  const sanitizedError = sanitizeDiagnosticErrorMessage(rawError);

  const apiModel = diag.actualModel || diag.apiModel || (diag.lastFailure?.actualModel || diag.lastFailure?.apiModel) || "gemini-3.8-flash";
  const requestedModel = diag.requestedModel || (diag.lastFailure?.requestedModel) || apiModel;
  const modelSelectionMode = diag.modelSelectionMode || (diag.lastFailure?.modelSelectionMode) || "-";
  const modelSwitchReason = diag.modelSwitchReason || (diag.lastFailure?.modelSwitchReason) || "-";
  const batchRecoveryStatus = diag.batchRecoveryStatus || (diag.lastFailure?.batchRecoveryStatus) || "-";
  const apiEndpoint = diag.apiEndpoint || (diag.lastFailure?.apiEndpoint) || `v1beta/models/${apiModel}:generateContent`;
  const requestBytes = diag.requestBytes != null
    ? `${diag.requestBytes} bytes (${diag.requestChars || diag.requestBytes} karakter)`
    : (diag.lastFailure?.requestBytes != null
        ? `${diag.lastFailure.requestBytes} bytes (${diag.lastFailure.requestChars || diag.lastFailure.requestBytes} karakter)`
        : "-");
  const failureStage = diag.failureStage || (diag.lastFailure?.stage) || (diag.stage === BATCH_STAGES.ERROR || diag.stage === BATCH_STAGES.BATCH_HALTED ? diag.stage : "-");
  const consecutiveCount = diag.consecutiveHttp400Count != null
    ? diag.consecutiveHttp400Count
    : (diag.lastFailure?.consecutiveHttp400Count != null ? diag.lastFailure.consecutiveHttp400Count : 0);

  const attemptHistory = (Array.isArray(diag.attemptHistory) && diag.attemptHistory.length)
    ? diag.attemptHistory
    : (Array.isArray(diag.lastFailure?.attemptHistory) ? diag.lastFailure.attemptHistory : []);
  const attemptCount = diag.attemptCount ?? diag.lastFailure?.attemptCount ?? (attemptHistory.length || null);
  const retryCount = diag.retryCount ?? diag.lastFailure?.retryCount ?? (attemptCount != null ? Math.max(0, attemptCount - 1) : null);
  const attemptSummary = attemptCount != null
    ? `${attemptCount} (${retryCount || 0} percobaan ulang)`
    : "-";
  const historyText = formatAttemptHistoryText(attemptHistory);
  const rawStopReason = diag.stopReason || diag.lastFailure?.stopReason || "";
  const stopReasonText = rawStopReason ? sanitizeDiagnosticErrorMessage(rawStopReason) : "-";

  const queueStatusText = diag.queueStatus || (diag.stage === BATCH_STAGES.QUEUE_WAITING
    ? "QUEUED"
    : diag.stage === BATCH_STAGES.QUEUE_PACING_WAITING
      ? "PACING_WAIT"
      : diag.stage === BATCH_STAGES.RATE_LIMIT_COOLDOWN_WAITING
        ? "COOLDOWN_WAIT"
        : (diag.lastFailure?.queueStatus || "-"));
  const pacingDurationText = diag.pacingMs != null
    ? `${diag.pacingMs}ms`
    : (diag.lastFailure?.pacingMs != null ? `${diag.lastFailure.pacingMs}ms` : "-");

  const lines = [
    "AI REPORT DIAGNOSTIC",
    `Fitur AI: ${feature}`,
    `Run ID: ${runId}`,
    `Tahap: ${stageLabel} (${diag.stage || "-"})`,
    `Tahap Terakhir: ${diag.lastCompletedStage || "-"}`,
    `Tahap Kegagalan: ${failureStage}`,
    `Siswa: ${anonymizedStudent}`,
    `Progres: ${progress}`,
    `Status Antrean: ${queueStatusText}`,
    `Durasi Pacing Antrean: ${pacingDurationText}`,
    ...(cooldownWaitMs != null ? [`Durasi Cooldown Rate Limit: ${Math.ceil(cooldownWaitMs / 1000)} detik (${cooldownWaitMs}ms)`] : []),
    `Mode Pemilihan Model: ${modelSelectionMode}`,
    `Status Discovery Model: ${discoveryStatus}`,
    `Tingkat Kompatibilitas Model: ${compatibilityLevel}`,
    `Model Diminta: ${requestedModel}`,
    `Model Aktual: ${apiModel}`,
    `Model API: ${apiModel}`,
    `Alasan Penggantian Model: ${modelSwitchReason}`,
    `Status Pemulihan Batch: ${batchRecoveryStatus}`,
    `Endpoint API: ${apiEndpoint}`,
    `Ukuran Request: ${requestBytes}`,
    `Durasi Permintaan: ${elapsed}`,
    `Jumlah Percobaan: ${attemptSummary}`,
    `Riwayat Status HTTP & Durasi: ${historyText}`,
    `Alasan Penghentian: ${stopReasonText}`,
    `Waktu Mulai Request: ${diag.requestStartedAt ? new Date(diag.requestStartedAt).toLocaleTimeString() : "-"}`,
    `Data: ${diag.assessmentCount || 0} asesmen, ${diag.growthCount || 0} pertumbuhan, ${diag.observationCount || 0} observasi`,
    `HTTP Status: ${httpStatus}`,
    ...(rateLimitCategory && rateLimitCategory !== "none" ? [`Kategori Rate Limit: ${rateLimitCategory}`] : []),
    ...(retryAfterSeconds != null ? [`Retry-After Header: ${retryAfterSeconds} detik`] : []),
    `Google Error Status: ${googleStatus}`,
    `Google Error Message: ${googleMessage}`,
    `Google Error Reason: ${diag.googleReason || diag.lastFailure?.googleReason || "-"}`,
    `Google Error Fields: ${(diag.googleFields || diag.lastFailure?.googleFields || []).join(", ") || "-"}`,
    `Kegagalan HTTP 400 Berturut-turut: ${consecutiveCount}`,
    `Kode Error: ${errorCode}`,
    `Kategori Kegagalan: ${friendlyError}`,
    `Deskripsi Error: ${friendlyError}`,
    `Detail Error: ${sanitizedError}`
  ];

  if (diag.lastFailure) {
    const lf = diag.lastFailure;
    const anonymizedLfStudent = anonymizeDiagnosticStudent(lf, diag.totalStudents);
    const lfProgress = (diag.totalStudents != null && diag.totalStudents > 0)
      ? `${lf.studentIndex || 0} / ${diag.totalStudents}`
      : (lf.studentIndex != null ? String(lf.studentIndex) : "-");
    const lfElapsed = lf.elapsedMs != null ? `${lf.elapsedMs}ms` : "-";
    const lfRequestBytes = lf.requestBytes != null
      ? `${lf.requestBytes} bytes (${lf.requestChars || lf.requestBytes} karakter)`
      : "-";
    const lfGoogleMessage = lf.googleMessage ? sanitizeDiagnosticErrorMessage(lf.googleMessage) : "-";
    const lfFriendlyError = getFriendlyErrorMessage(
      lf.errorCode,
      lf.errorMessage,
      lf.httpStatus,
      lf.googleStatus,
      lf.googleMessage,
      {
        retryAfterSeconds: lf.retryAfterSeconds ?? null,
        isQuotaExhausted: Boolean(lf.isQuotaExhausted),
        rateLimitCategory: lf.rateLimitCategory || null
      }
    );
    const sanitizedLfError = sanitizeDiagnosticErrorMessage(lf.errorMessage);
    const lfHistory = Array.isArray(lf.attemptHistory) ? lf.attemptHistory : [];
    const lfAttemptCount = lf.attemptCount ?? (lfHistory.length || null);
    const lfRetryCount = lf.retryCount ?? (lfAttemptCount != null ? Math.max(0, lfAttemptCount - 1) : null);
    const lfAttemptSummary = lfAttemptCount != null
      ? `${lfAttemptCount} (${lfRetryCount || 0} percobaan ulang)`
      : "-";
    const lfStopReason = lf.stopReason ? sanitizeDiagnosticErrorMessage(lf.stopReason) : "-";

    lines.push(
      "",
      "LAST FAILURE",
      `Siswa: ${anonymizedLfStudent}`,
      `Progres: ${lfProgress}`,
      `Tahap Kegagalan: ${getDiagnosticStageLabel(lf.stage) || lf.stage || "-"}`,
      `Tahap Sebelumnya: ${lf.lastCompletedStage || "-"}`,
      `Model API: ${lf.apiModel || apiModel}`,
      `Tingkat Kompatibilitas Model: ${lf.compatibilityLevel || compatibilityLevel}`,
      `Endpoint API: ${lf.apiEndpoint || apiEndpoint}`,
      `Ukuran Request: ${lfRequestBytes}`,
      `HTTP Status: ${lf.httpStatus != null ? String(lf.httpStatus) : "-"}`,
      ...(lf.rateLimitCategory && lf.rateLimitCategory !== "none" ? [`Kategori Rate Limit: ${lf.rateLimitCategory}`] : []),
      ...(lf.retryAfterSeconds != null ? [`Retry-After Header: ${lf.retryAfterSeconds} detik`] : []),
      `Google Error Status: ${lf.googleStatus || "-"}`,
      `Google Error Message: ${lfGoogleMessage}`,
      `Google Error Reason: ${lf.googleReason || "-"}`,
      `Google Error Fields: ${(lf.googleFields || []).join(", ") || "-"}`,
      `Kegagalan HTTP 400 Berturut-turut: ${lf.consecutiveHttp400Count != null ? lf.consecutiveHttp400Count : consecutiveCount}`,
      `Durasi Permintaan: ${lfElapsed}`,
      `Jumlah Percobaan: ${lfAttemptSummary}`,
      `Riwayat Status HTTP & Durasi: ${formatAttemptHistoryText(lfHistory)}`,
      `Alasan Penghentian: ${lfStopReason}`,
      `Kode Error: ${lf.errorCode || "-"}`,
      `Kategori Kegagalan: ${lfFriendlyError}`,
      `Deskripsi Error: ${lfFriendlyError}`,
      `Detail Error: ${sanitizedLfError}`
    );
  }

  return lines.join("\n");
}
