/**
 * Gemini Model Discovery, Catalog Cache, & Model Resolver Service.
 * Browser, PWA, and Capacitor Android safe (zero Node-only dependencies).
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const MODEL_CATALOG_CACHE_KEY = "pjok_gemini_model_catalog_v1";
export const MODEL_PREFS_STORAGE_KEY = "pjok_gemini_model_prefs_v1";
export const MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

const EXCLUDED_MODEL_PATTERN = /(image|imagen|veo|lyria|audio|tts|embedding|aqa|robotics|computer-use|native-audio|video|music|speech|gemma|bison|gecko|learnlm|realtime)/i;
const EXPERIMENTAL_PATTERN = /(exp|experimental|preview|alpha|beta|latest)/i;

function getStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined" && localStorage) {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Pure-JS deterministic non-reversible key fingerprint for isolating cached catalogs per API key.
 * Never stores or returns raw API key characters.
 */
export function computeApiKeyFingerprint(apiKey) {
  const normalized = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!normalized) return "";

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `fp_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function normalizeGeminiModelId(rawName) {
  if (typeof rawName !== "string") return "";
  return rawName.trim().replace(/^models\//i, "");
}

export function buildGeminiEndpoint(modelId = DEFAULT_GEMINI_MODEL) {
  const safeId = normalizeGeminiModelId(modelId) || DEFAULT_GEMINI_MODEL;
  const apiEndpoint = `v1beta/models/${safeId}:generateContent`;
  return {
    apiModel: safeId,
    apiEndpoint,
    endpoint: `https://generativelanguage.googleapis.com/${apiEndpoint}`
  };
}

function parseVersionScore(modelId) {
  const match = String(modelId || "").match(/gemini-(\d+)(?:\.(\d+))?/i);
  if (!match) return 0;
  const major = Number(match[1]) || 0;
  const minor = Number(match[2]) || 0;
  return major * 100 + minor;
}

function classifyModelCapabilities(rawModel) {
  const id = normalizeGeminiModelId(rawModel?.name || rawModel?.id || "");
  const lower = id.toLowerCase();
  const isLite = /lite/i.test(lower);
  const isFlash = /flash/i.test(lower) && !isLite;
  const isPro = /(?:^|-)pro(?:$|-)/i.test(lower);
  const isStable = !EXPERIMENTAL_PATTERN.test(lower);
  const versionScore = parseVersionScore(lower);

  // Conservative structured-output compatibility: do not blindly assume legacy/1.0/unknown models support responseJsonSchema
  const supportsJsonMode = versionScore >= 105 && !/gemini-1\.0/i.test(lower);
  const supportsJsonSchema = versionScore >= 200 && !/gemini-1\.0/i.test(lower);

  let tier = "other";
  if (isFlash) tier = "flash";
  else if (isLite) tier = "flash-lite";
  else if (isPro) tier = "pro";

  let autoScore = 0;
  if (id === DEFAULT_GEMINI_MODEL) autoScore += 10000;
  if (tier === "flash") autoScore += 5000;
  else if (tier === "flash-lite") autoScore += 2500;
  else if (tier === "pro") autoScore += 1500;
  else autoScore += 500;

  if (isStable) autoScore += 1000;
  if (supportsJsonSchema) autoScore += 400;
  else if (supportsJsonMode) autoScore += 200;
  autoScore += Math.min(versionScore, 999);

  return {
    id,
    name: rawModel?.name || `models/${id}`,
    displayName: rawModel?.displayName || id,
    description: typeof rawModel?.description === "string" ? rawModel.description.slice(0, 160) : "",
    version: rawModel?.version || "",
    tier,
    isFlash,
    isLite,
    isPro,
    isStable,
    supportsJsonMode,
    supportsJsonSchema,
    inputTokenLimit: Number.isFinite(Number(rawModel?.inputTokenLimit)) ? Number(rawModel.inputTokenLimit) : null,
    outputTokenLimit: Number.isFinite(Number(rawModel?.outputTokenLimit)) ? Number(rawModel.outputTokenLimit) : null,
    autoScore
  };
}

export function isEligibleTextGenerateModel(rawModel) {
  if (!rawModel || typeof rawModel !== "object") return false;
  const id = normalizeGeminiModelId(rawModel.name || rawModel.id || "");
  if (!id || !id.toLowerCase().startsWith("gemini-")) return false;

  const methods = Array.isArray(rawModel.supportedGenerationMethods)
    ? rawModel.supportedGenerationMethods
    : [];
  if (!methods.includes("generateContent")) return false;

  const checkText = `${id} ${rawModel.displayName || ""}`;
  if (EXCLUDED_MODEL_PATTERN.test(checkText)) return false;

  return true;
}

export function rankDiscoveredModels(models = [], { preferredModelId = DEFAULT_GEMINI_MODEL, lastSuccessfulModelId = "" } = {}) {
  const normalized = (Array.isArray(models) ? models : []).map((m) =>
    m && typeof m.autoScore === "number" ? m : classifyModelCapabilities(m)
  );

  return [...normalized].sort((a, b) => {
    const aPreferred = preferredModelId && a.id === preferredModelId ? 1 : 0;
    const bPreferred = preferredModelId && b.id === preferredModelId ? 1 : 0;
    if (aPreferred !== bPreferred) return bPreferred - aPreferred;

    const aRecent = lastSuccessfulModelId && a.id === lastSuccessfulModelId && a.isFlash && a.isStable ? 1 : 0;
    const bRecent = lastSuccessfulModelId && b.id === lastSuccessfulModelId && b.isFlash && b.isStable ? 1 : 0;
    if (aRecent !== bRecent) return bRecent - aRecent;

    if (b.autoScore !== a.autoScore) return b.autoScore - a.autoScore;
    return a.id.localeCompare(b.id);
  });
}

export function getGeminiModelPreferences(apiKey = "") {
  const storage = getStorage();
  const fp = computeApiKeyFingerprint(apiKey);
  const defaults = {
    keyFingerprint: fp,
    mode: "auto",
    manualModelId: "",
    lastSuccessfulModelId: "",
    activeModelId: DEFAULT_GEMINI_MODEL
  };

  if (!storage || typeof storage.getItem !== "function") {
    return defaults;
  }

  try {
    const raw = storage.getItem(MODEL_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaults;

    // If API key fingerprint is supplied and stored prefs belong to a different key, reset key-bound lastSuccessfulModelId
    const matchesKey = !fp || !parsed.keyFingerprint || parsed.keyFingerprint === fp;
    return {
      keyFingerprint: fp || parsed.keyFingerprint || "",
      mode: parsed.mode === "manual" ? "manual" : "auto",
      manualModelId: normalizeGeminiModelId(parsed.manualModelId || ""),
      lastSuccessfulModelId: matchesKey ? normalizeGeminiModelId(parsed.lastSuccessfulModelId || "") : "",
      activeModelId: matchesKey ? normalizeGeminiModelId(parsed.activeModelId || DEFAULT_GEMINI_MODEL) : DEFAULT_GEMINI_MODEL
    };
  } catch {
    return defaults;
  }
}

export function setGeminiModelPreferences(updates = {}, apiKey = "") {
  const storage = getStorage();
  const current = getGeminiModelPreferences(apiKey);
  const fp = computeApiKeyFingerprint(apiKey) || current.keyFingerprint || "";

  const next = {
    keyFingerprint: fp,
    mode: updates.mode === "manual" ? "manual" : (updates.mode === "auto" ? "auto" : current.mode),
    manualModelId: updates.manualModelId !== undefined
      ? normalizeGeminiModelId(updates.manualModelId)
      : current.manualModelId,
    lastSuccessfulModelId: updates.lastSuccessfulModelId !== undefined
      ? normalizeGeminiModelId(updates.lastSuccessfulModelId)
      : current.lastSuccessfulModelId,
    activeModelId: updates.activeModelId !== undefined
      ? normalizeGeminiModelId(updates.activeModelId)
      : current.activeModelId
  };

  if (!storage || typeof storage.setItem !== "function") {
    return next;
  }

  try {
    storage.setItem(MODEL_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota failure cleanly
  }
  return next;
}

export function recordGeminiModelSuccess(modelId, apiKey = "") {
  const safeId = normalizeGeminiModelId(modelId);
  if (!safeId) return;
  setGeminiModelPreferences({ lastSuccessfulModelId: safeId, activeModelId: safeId }, apiKey);
}

export function getCachedGeminiModelCatalog(apiKey, { allowExpired = false, now = Date.now() } = {}) {
  const fp = computeApiKeyFingerprint(apiKey);
  if (!fp) return null;

  const storage = getStorage();
  if (!storage || typeof storage.getItem !== "function") {
    return null;
  }

  try {
    const raw = storage.getItem(MODEL_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.keyFingerprint !== fp) return null;
    if (!Array.isArray(parsed.models)) return null;

    const isExpired = Number(parsed.expiresAt || 0) <= now;
    if (isExpired && !allowExpired) {
      return null;
    }

    return {
      keyFingerprint: fp,
      fetchedAt: parsed.fetchedAt || null,
      expiresAt: parsed.expiresAt || null,
      isExpired,
      models: parsed.models
    };
  } catch {
    return null;
  }
}

export function saveCachedGeminiModelCatalog(apiKey, models, { ttlMs = MODEL_CATALOG_TTL_MS, now = Date.now() } = {}) {
  const fp = computeApiKeyFingerprint(apiKey);
  if (!fp) return null;
  const storage = getStorage();
  const payload = {
    keyFingerprint: fp,
    fetchedAt: new Date(now).toISOString(),
    expiresAt: now + Math.max(0, Number(ttlMs) || MODEL_CATALOG_TTL_MS),
    models: Array.isArray(models) ? models : []
  };
  if (storage && typeof storage.setItem === "function") {
    try {
      storage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage write error
    }
  }
  return payload;
}

export function clearGeminiModelCatalogCache() {
  const storage = getStorage();
  if (!storage || typeof storage.removeItem !== "function") {
    return false;
  }
  try {
    storage.removeItem(MODEL_CATALOG_CACHE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function clearGeminiModelPreferences() {
  const storage = getStorage();
  if (!storage || typeof storage.removeItem !== "function") {
    return false;
  }
  try {
    storage.removeItem(MODEL_PREFS_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers compatible text generation models using GET /v1beta/models with pagination.
 * Never passes API key in URL query string.
 */
export async function discoverGeminiModels({
  apiKey,
  forceRefresh = false,
  fetchImpl,
  signal,
  ttlMs = MODEL_CATALOG_TTL_MS
} = {}) {
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedKey) {
    const err = new Error("API key is required");
    err.code = "AUTH_ERROR";
    err.isApiKeyError = true;
    throw err;
  }

  if (!forceRefresh) {
    const cached = getCachedGeminiModelCatalog(trimmedKey);
    if (cached && cached.models.length > 0) {
      return {
        ...cached,
        fromCache: true
      };
    }
  }

  const fetcher = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("Fetch API tidak tersedia untuk memeriksa daftar model.");
  }

  const collected = [];
  let pageToken = "";
  let pageGuard = 0;

  while (pageGuard < 20) {
    pageGuard++;
    const url = pageToken
      ? `${GEMINI_API_BASE}/models?pageSize=100&pageToken=${encodeURIComponent(pageToken)}`
      : `${GEMINI_API_BASE}/models?pageSize=100`;

    const response = await fetcher(url, {
      method: "GET",
      headers: {
        "x-goog-api-key": trimmedKey
      },
      signal
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const httpStatus = response.status;
      const errMsg = parsed?.error?.message || `Gagal memuat daftar model (HTTP ${httpStatus})`;
      const safeErrMsg = String(errMsg).split(trimmedKey).join("[REDACTED_API_KEY]");
      const err = new Error(safeErrMsg);
      err.httpStatus = httpStatus;
      err.status = httpStatus;
      err.googleStatus = parsed?.error?.status || null;
      err.code = (httpStatus === 401 || httpStatus === 403 || /API_KEY_INVALID|API key not valid/i.test(safeErrMsg))
        ? "AUTH_ERROR"
        : (httpStatus === 429 ? "RATE_LIMIT_EXCEEDED" : "MODEL_DISCOVERY_FAILED");
      err.isApiKeyError = err.code === "AUTH_ERROR";
      throw err;
    }

    const pageModels = Array.isArray(parsed?.models) ? parsed.models : [];
    for (const rawModel of pageModels) {
      if (isEligibleTextGenerateModel(rawModel)) {
        collected.push(classifyModelCapabilities(rawModel));
      }
    }

    const nextToken = typeof parsed?.nextPageToken === "string" ? parsed.nextPageToken.trim() : "";
    if (!nextToken) break;
    pageToken = nextToken;
  }

  // Deduplicate by normalized id
  const uniqueMap = new Map();
  for (const model of collected) {
    if (model.id && !uniqueMap.has(model.id)) {
      uniqueMap.set(model.id, model);
    }
  }

  const prefs = getGeminiModelPreferences(trimmedKey);
  const ranked = rankDiscoveredModels(Array.from(uniqueMap.values()), {
    preferredModelId: DEFAULT_GEMINI_MODEL,
    lastSuccessfulModelId: prefs.lastSuccessfulModelId
  });

  const saved = saveCachedGeminiModelCatalog(trimmedKey, ranked, { ttlMs });
  return {
    ...saved,
    fromCache: false
  };
}

/**
 * Resolves the active Gemini model based on user mode (auto vs manual) and available catalog.
 * Preserves user selection strictly in manual mode (never silently overrides).
 */
export function resolveGeminiModel({
  apiKey = "",
  feature = "report",
  catalog = null,
  prefs = null,
  requiresJsonSchema = false
} = {}) {
  const resolvedPrefs = prefs || getGeminiModelPreferences(apiKey);
  const resolvedCatalog = catalog || (apiKey ? getCachedGeminiModelCatalog(apiKey) : null);
  const models = Array.isArray(resolvedCatalog?.models) ? resolvedCatalog.models : [];

  if (resolvedPrefs.mode === "manual") {
    const manualId = normalizeGeminiModelId(resolvedPrefs.manualModelId || "");
    if (!manualId) {
      return {
        modelId: DEFAULT_GEMINI_MODEL,
        requestedModel: DEFAULT_GEMINI_MODEL,
        mode: "manual",
        isAvailable: false,
        availabilityStatus: "missing_selection",
        availabilityWarning: "Mode Manual aktif tetapi model belum dipilih. Pilih model di Pengaturan → AI.",
        supportsJsonMode: true,
        supportsJsonSchema: true,
        catalogModels: models
      };
    }

    const matched = models.find((m) => m.id === manualId);
    if (models.length > 0 && !matched) {
      return {
        modelId: manualId,
        requestedModel: manualId,
        mode: "manual",
        isAvailable: false,
        availabilityStatus: "unavailable",
        availabilityWarning: `Model pilihan manual (${manualId}) tidak tersedia pada daftar model API key ini.`,
        supportsJsonMode: true,
        supportsJsonSchema: true,
        catalogModels: models
      };
    }

    return {
      modelId: manualId,
      requestedModel: manualId,
      mode: "manual",
      isAvailable: true,
      availabilityStatus: matched ? "available" : "unverified",
      availabilityWarning: null,
      supportsJsonMode: matched ? Boolean(matched.supportsJsonMode) : true,
      supportsJsonSchema: matched ? Boolean(matched.supportsJsonSchema) : (requiresJsonSchema ? true : true),
      modelInfo: matched || null,
      catalogModels: models
    };
  }

  // Mode: auto
  if (models.length === 0) {
    const fallbackAuto = resolvedPrefs.lastSuccessfulModelId || DEFAULT_GEMINI_MODEL;
    return {
      modelId: fallbackAuto,
      requestedModel: fallbackAuto,
      mode: "auto",
      isAvailable: true,
      availabilityStatus: "default",
      availabilityWarning: null,
      supportsJsonMode: true,
      supportsJsonSchema: true,
      catalogModels: models
    };
  }

  const compatiblePool = models.filter((m) => {
    if (requiresJsonSchema && m.supportsJsonSchema === false) return false;
    if (m.supportsJsonMode === false) return false;
    return true;
  });
  const pool = compatiblePool.length > 0 ? compatiblePool : models;

  // Prefer lastSuccessfulModelId if still available and stable Flash, OR DEFAULT_GEMINI_MODEL if available, else highest autoScore
  const preferredDefault = pool.find((m) => m.id === DEFAULT_GEMINI_MODEL);
  const lastSuccess = resolvedPrefs.lastSuccessfulModelId
    ? pool.find((m) => m.id === resolvedPrefs.lastSuccessfulModelId)
    : null;

  let chosen = null;
  if (lastSuccess && (lastSuccess.isFlash || lastSuccess.id === DEFAULT_GEMINI_MODEL)) {
    chosen = lastSuccess;
  } else if (preferredDefault) {
    chosen = preferredDefault;
  } else {
    const ranked = rankDiscoveredModels(pool, {
      preferredModelId: DEFAULT_GEMINI_MODEL,
      lastSuccessfulModelId: resolvedPrefs.lastSuccessfulModelId
    });
    chosen = ranked[0] || pool[0];
  }

  return {
    modelId: chosen?.id || DEFAULT_GEMINI_MODEL,
    requestedModel: chosen?.id || DEFAULT_GEMINI_MODEL,
    mode: "auto",
    isAvailable: Boolean(chosen),
    availabilityStatus: "available",
    availabilityWarning: null,
    supportsJsonMode: chosen ? Boolean(chosen.supportsJsonMode) : true,
    supportsJsonSchema: chosen ? Boolean(chosen.supportsJsonSchema) : true,
    modelInfo: chosen || null,
    catalogModels: models,
    feature
  };
}

/**
 * Returns ranked alternative compatible models excluding any models already tried.
 */
export function getAlternativeModelCandidates({
  apiKey = "",
  excludeModelIds = [],
  catalog = null,
  requiresJsonSchema = false
} = {}) {
  const excludeSet = new Set((excludeModelIds || []).map(normalizeGeminiModelId).filter(Boolean));
  const resolvedCatalog = catalog || (apiKey ? getCachedGeminiModelCatalog(apiKey, { allowExpired: true }) : null);
  const models = Array.isArray(resolvedCatalog?.models) ? resolvedCatalog.models : [];
  if (models.length === 0) return [];

  const prefs = getGeminiModelPreferences(apiKey);
  const ranked = rankDiscoveredModels(
    models.filter((m) => !excludeSet.has(m.id)),
    { preferredModelId: DEFAULT_GEMINI_MODEL, lastSuccessfulModelId: prefs.lastSuccessfulModelId }
  );

  const compatible = ranked.filter((m) => {
    if (requiresJsonSchema && m.supportsJsonSchema === false) return false;
    return m.supportsJsonMode !== false;
  });

  return compatible.length > 0 ? compatible : ranked;
}

/**
 * Parses Retry-After HTTP header into seconds (number >= 1) or null.
 */
export function parseRetryAfterSeconds(retryAfterHeader, nowMs = Date.now()) {
  if (!retryAfterHeader || typeof retryAfterHeader !== "string") return null;
  const trimmed = retryAfterHeader.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? sec : null;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const diffSec = Math.ceil((targetMs - nowMs) / 1000);
    return diffSec >= 0 ? diffSec : 0;
  }
  return null;
}

/**
 * Distinguishes quota exhaustion (daily/billing/limit:0) from temporary rate limits on HTTP 429.
 */
export function isQuotaExhaustedError({ httpStatus, googleReason = "", googleMessage = "", responseText = "" } = {}) {
  if (Number(httpStatus) !== 429) return false;
  const text = `${googleReason || ""} ${googleMessage || ""} ${String(responseText || "").slice(0, 600)}`;
  if (/QUOTA_EXHAUSTED|RATE_LIMIT_QUOTA_EXCEEDED/i.test(text)) return true;
  return /(exceeded your current quota|daily limit|quota exceeded|billing|plan and billing|free_tier|limit:\s*0)/i.test(text);
}

/**
 * Distinguishes model/generationConfig compatibility HTTP 400 errors from bad payload/argument 400 errors.
 * Payload 400 errors MUST NOT trigger model switching.
 */
export function isModelCompatibilityHttpError({
  httpStatus,
  googleStatus = "",
  googleReason = "",
  googleFields = [],
  googleMessage = "",
  responseText = ""
} = {}) {
  const status = Number(httpStatus);
  if (status === 404 || googleStatus === "NOT_FOUND" || googleReason === "MODEL_NOT_FOUND") {
    return true;
  }
  if (status !== 400) return false;

  const fields = Array.isArray(googleFields) ? googleFields : [];
  const hasCompatibilityField = fields.some((f) =>
    /^(generationConfig\.(responseJsonSchema|responseSchema|responseMimeType|thinkingConfig)|model)$/i.test(String(f || ""))
  );
  if (hasCompatibilityField) return true;

  const text = `${googleMessage || ""} ${String(responseText || "").slice(0, 500)}`;
  return /(not supported for this model|JSON mode is not enabled|response_mime_type|responseMimeType|responseJsonSchema|response_schema|responseSchema|structured output|Developer instruction is not enabled|model .* is not found|models\/.* is not supported)/i.test(text);
}
