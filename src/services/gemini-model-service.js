/**
 * Gemini Model Discovery, Catalog Cache, Compatibility Verifier, Cooldown & Model Resolver Service.
 * Browser, PWA, Capacitor Android, and Electron safe (zero Node-only dependencies).
 */

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-lite";
export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const MODEL_CATALOG_CACHE_KEY = "pjok_gemini_model_catalog_v1";
export const MODEL_PREFS_STORAGE_KEY = "pjok_gemini_model_prefs_v1";
export const MODEL_COMPAT_STORAGE_KEY = "pjok_gemini_model_compat_v1";
export const RATE_LIMIT_COOLDOWN_STORAGE_KEY = "pjok_gemini_rate_limit_cooldown_v1";
export const MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15000;
export const MAX_INLINE_COOLDOWN_WAIT_MS = 120000;
export const MODEL_TRANSIENT_COOLDOWN_MS = 60000;

const transientModelHealth = new Map();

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

export function hasPersistentCatalogStorage() {
  const storage = getStorage();
  return Boolean(storage && typeof storage.getItem === "function" && typeof storage.setItem === "function");
}

/**
 * Pure-JS deterministic non-reversible key fingerprint for isolating cached catalogs & cooldowns per API key.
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

export function estimateRequiredTokens({ promptChars = 0, requestBytes = 0, feature = "report" } = {}) {
  const effectiveChars = Math.max(Number(promptChars) || 0, Number(requestBytes) || 0);
  // Conservative estimation: ~3 chars per token + formatting/safety buffer
  const estimatedPromptTokens = effectiveChars > 0 ? Math.ceil(effectiveChars / 3) : (feature === "rubric" ? 1200 : 3500);
  const requiredInputTokens = Math.max(feature === "rubric" ? 1500 : 4000, estimatedPromptTokens + 512);
  const requiredOutputTokens = feature === "rubric" ? 1024 : 2048;
  return {
    requiredInputTokens,
    requiredOutputTokens
  };
}

function classifyModelCapabilities(rawModel) {
  const id = normalizeGeminiModelId(rawModel?.name || rawModel?.id || "");
  const lower = id.toLowerCase();
  const isLite = /lite/i.test(lower);
  const isFlash = /flash/i.test(lower) && !isLite;
  const isPro = /(?:^|-)pro(?:$|-)/i.test(lower);
  const isStable = !EXPERIMENTAL_PATTERN.test(lower);
  const versionScore = parseVersionScore(lower);

  const supportsJsonMode = versionScore >= 105 && !/gemini-1\.0/i.test(lower);
  const supportsJsonSchema = versionScore >= 200 && !/gemini-1\.0/i.test(lower);

  let tier = "other";
  if (isFlash) tier = "flash";
  else if (isLite) tier = "flash-lite";
  else if (isPro) tier = "pro";

  let autoScore = 0;
  if (tier === "flash-lite") autoScore += 5000;
  else if (tier === "flash") autoScore += 4500;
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

function readCompatMap(apiKey) {
  const fp = computeApiKeyFingerprint(apiKey);
  if (!fp) return {};
  const storage = getStorage();
  if (!storage || typeof storage.getItem !== "function") return {};
  try {
    const raw = storage.getItem(MODEL_COMPAT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.keyFingerprint !== fp) return {};
    return parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {};
  } catch {
    return {};
  }
}

export function getModelCompatibilityRecord(apiKey, modelId) {
  const safeId = normalizeGeminiModelId(modelId);
  if (!safeId) return null;
  const map = readCompatMap(apiKey);
  return map[safeId] || null;
}

export function classifyCompatibilityScope({
  httpStatus,
  googleStatus = "",
  googleReason = "",
  googleFields = [],
  googleMessage = "",
  responseText = ""
} = {}) {
  const status = Number(httpStatus);
  if (status === 404 || googleStatus === "NOT_FOUND" || googleReason === "MODEL_NOT_FOUND") {
    return "all";
  }
  if (status !== 400) {
    return "all";
  }

  const fields = Array.isArray(googleFields) ? googleFields : [];
  const text = `${googleMessage || ""} ${String(responseText || "").slice(0, 500)}`;
  const mentionsSchemaField = fields.some((f) =>
    /^generationConfig\.(responseJsonSchema|responseSchema)$/i.test(String(f || ""))
  );
  const mentionsGeneralCompatField = fields.some((f) =>
    /^(generationConfig\.(responseMimeType|thinkingConfig)|model)$/i.test(String(f || ""))
  );
  const mentionsSchemaText = /(responseJsonSchema|response_schema|responseSchema|structured output)/i.test(text);
  const mentionsGeneralCompatText = /(JSON mode is not enabled|response_mime_type|responseMimeType|Developer instruction is not enabled|model .* is not found|models\/.* is not supported)/i.test(text);

  if ((mentionsSchemaField || mentionsSchemaText) && !mentionsGeneralCompatField && !mentionsGeneralCompatText) {
    return "json_schema";
  }
  return "all";
}

export function recordGeminiModelCompatibility(
  apiKey,
  modelId,
  status,
  {
    reason = "",
    httpStatus = null,
    scope = null,
    googleStatus = "",
    googleReason = "",
    googleFields = [],
    googleMessage = "",
    latencyMs = null
  } = {}
) {
  const fp = computeApiKeyFingerprint(apiKey);
  const safeId = normalizeGeminiModelId(modelId);
  if (!fp || !safeId) return null;
  if (status !== "verified" && status !== "incompatible" && status !== "estimated") return null;

  const storage = getStorage();
  if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") {
    return null;
  }

  const resolvedScope = status === "incompatible"
    ? (scope === "json_schema" || scope === "all"
        ? scope
        : classifyCompatibilityScope({
            httpStatus,
            googleStatus,
            googleReason,
            googleFields,
            googleMessage: googleMessage || reason
          }))
    : "all";

  const currentEntries = readCompatMap(apiKey);
  const nextEntries = {
    ...currentEntries,
    [safeId]: {
      status,
      scope: resolvedScope,
      reason: typeof reason === "string" ? reason.slice(0, 180) : "",
      httpStatus: httpStatus != null ? Number(httpStatus) : null,
      latencyMs: latencyMs != null && Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : null,
      updatedAt: new Date().toISOString()
    }
  };
  try {
    storage.setItem(
      MODEL_COMPAT_STORAGE_KEY,
      JSON.stringify({ keyFingerprint: fp, entries: nextEntries })
    );
  } catch {
    // Ignore storage quota errors
  }
  return nextEntries[safeId];
}

export function clearGeminiModelCompatibilityCache({ keepVerified = false, apiKey = "" } = {}) {
  const storage = getStorage();
  if (!storage || typeof storage.removeItem !== "function") return false;
  if (keepVerified && apiKey && typeof storage.setItem === "function") {
    const fp = computeApiKeyFingerprint(apiKey);
    const current = readCompatMap(apiKey);
    const verifiedOnly = {};
    for (const [id, entry] of Object.entries(current)) {
      if (entry?.status === "verified") {
        verifiedOnly[id] = entry;
      }
    }
    try {
      storage.setItem(
        MODEL_COMPAT_STORAGE_KEY,
        JSON.stringify({ keyFingerprint: fp, entries: verifiedOnly })
      );
      return true;
    } catch {
      return false;
    }
  }
  try {
    storage.removeItem(MODEL_COMPAT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function evaluateModelCompatibility(model, {
  apiKey = "",
  requiresJsonSchema = false,
  requiredInputTokens = 0,
  requiredOutputTokens = 0,
  compatMap = null
} = {}) {
  if (!model || typeof model !== "object") {
    return {
      compatible: false,
      level: "incompatible",
      reason: "Metadata model tidak tersedia."
    };
  }

  const resolvedCompatMap = compatMap || readCompatMap(apiKey);
  const runtimeEntry = resolvedCompatMap?.[model.id] || null;
  if (runtimeEntry?.status === "incompatible") {
    const entryScope = runtimeEntry.scope || "all";
    if (entryScope !== "json_schema" || requiresJsonSchema) {
      return {
        compatible: false,
        level: "incompatible",
        reason: runtimeEntry.reason || `Model ${model.id} tercatat tidak kompatibel.`
      };
    }
  }

  if (model.supportsJsonMode === false) {
    return {
      compatible: false,
      level: "incompatible",
      reason: `Model ${model.id} tidak mendukung output JSON terstruktur.`
    };
  }
  if (requiresJsonSchema && model.supportsJsonSchema === false) {
    return {
      compatible: false,
      level: "incompatible",
      reason: `Model ${model.id} tidak mendukung skema JSON rubrik.`
    };
  }
  if (
    model.inputTokenLimit != null &&
    Number(requiredInputTokens) > 0 &&
    Number(model.inputTokenLimit) < Number(requiredInputTokens)
  ) {
    return {
      compatible: false,
      level: "incompatible",
      reason: `Kapasitas input token (${model.inputTokenLimit}) lebih kecil dari kebutuhan permintaan (${requiredInputTokens}).`
    };
  }
  if (
    model.outputTokenLimit != null &&
    Number(requiredOutputTokens) > 0 &&
    Number(model.outputTokenLimit) < Number(requiredOutputTokens)
  ) {
    return {
      compatible: false,
      level: "incompatible",
      reason: `Kapasitas output token (${model.outputTokenLimit}) lebih kecil dari kebutuhan permintaan (${requiredOutputTokens}).`
    };
  }

  if (runtimeEntry?.status === "verified" || model.compatibilityLevel === "verified") {
    return {
      compatible: true,
      level: "verified",
      reason: "Terverifikasi berhasil pada API key ini."
    };
  }

  return {
    compatible: true,
    level: "estimated",
    reason: "Diperkirakan kompatibel dari metadata model."
  };
}

export function rankDiscoveredModels(models = [], {
  preferredModelId = "",
  lastSuccessfulModelId = "",
  compatMap = null,
  cooldownMap = null
} = {}) {
  const normalized = (Array.isArray(models) ? models : []).map((m) =>
    classifyModelCapabilities(m)
  );

  return [...normalized].sort((a, b) => {
    const aCooling = Number(cooldownMap?.[a.id]?.cooldownUntilMs) > Date.now() ? 1 : 0;
    const bCooling = Number(cooldownMap?.[b.id]?.cooldownUntilMs) > Date.now() ? 1 : 0;
    if (aCooling !== bCooling) return aCooling - bCooling;

    const aRecent = lastSuccessfulModelId && a.id === lastSuccessfulModelId && a.isStable ? 1 : 0;
    const bRecent = lastSuccessfulModelId && b.id === lastSuccessfulModelId && b.isStable ? 1 : 0;
    if (aRecent !== bRecent) return bRecent - aRecent;

    const aEntry = compatMap?.[a.id];
    const bEntry = compatMap?.[b.id];
    const aRuntime = aEntry?.status || a.compatibilityLevel || "estimated";
    const bRuntime = bEntry?.status || b.compatibilityLevel || "estimated";
    const aIncompat = aRuntime === "incompatible" && (aEntry?.scope || "all") !== "json_schema" ? 1 : 0;
    const bIncompat = bRuntime === "incompatible" && (bEntry?.scope || "all") !== "json_schema" ? 1 : 0;
    if (aIncompat !== bIncompat) return aIncompat - bIncompat;

    const aLatency = aEntry?.latencyMs == null ? Number.NaN : Number(aEntry.latencyMs);
    const bLatency = bEntry?.latencyMs == null ? Number.NaN : Number(bEntry.latencyMs);
    if (Number.isFinite(aLatency) !== Number.isFinite(bLatency)) return Number.isFinite(aLatency) ? -1 : 1;
    if (Number.isFinite(aLatency) && Number.isFinite(bLatency) && aLatency !== bLatency) return aLatency - bLatency;

    const aTier = a.tier === "flash-lite" ? 0 : (a.tier === "flash" ? 1 : (a.tier === "pro" ? 2 : 3));
    const bTier = b.tier === "flash-lite" ? 0 : (b.tier === "flash" ? 1 : (b.tier === "pro" ? 2 : 3));
    if (aTier !== bTier) return aTier - bTier;

    const aVerified = aRuntime === "verified" ? 1 : 0;
    const bVerified = bRuntime === "verified" ? 1 : 0;
    if (aVerified !== bVerified) return bVerified - aVerified;

    if (b.autoScore !== a.autoScore) return b.autoScore - a.autoScore;
    const aPreferred = preferredModelId && a.id === preferredModelId ? 1 : 0;
    const bPreferred = preferredModelId && b.id === preferredModelId ? 1 : 0;
    if (aPreferred !== bPreferred) return bPreferred - aPreferred;
    return a.id.localeCompare(b.id);
  });
}

function getTransientModelHealthKey(apiKey, modelId) {
  const fingerprint = computeApiKeyFingerprint(apiKey);
  const safeId = normalizeGeminiModelId(modelId);
  return fingerprint && safeId ? `${fingerprint}:${safeId}` : "";
}

export function recordGeminiModelTransientFailure(apiKey, modelId, { reason = "", nowMs = Date.now() } = {}) {
  const key = getTransientModelHealthKey(apiKey, modelId);
  if (!key) return null;
  const entry = {
    modelId: normalizeGeminiModelId(modelId),
    cooldownUntilMs: nowMs + MODEL_TRANSIENT_COOLDOWN_MS,
    reason: typeof reason === "string" ? reason.slice(0, 120) : ""
  };
  transientModelHealth.set(key, entry);
  return entry;
}

export function getGeminiModelCooldowns(apiKey, nowMs = Date.now()) {
  const fingerprint = computeApiKeyFingerprint(apiKey);
  if (!fingerprint) return {};
  const prefix = `${fingerprint}:`;
  const result = {};
  for (const [key, entry] of transientModelHealth) {
    if (!key.startsWith(prefix)) continue;
    if (Number(entry.cooldownUntilMs) <= nowMs) {
      transientModelHealth.delete(key);
      continue;
    }
    result[entry.modelId] = { ...entry };
  }
  return result;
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

export function recordGeminiModelSuccess(modelId, apiKey = "", latencyMs = null) {
  const safeId = normalizeGeminiModelId(modelId);
  if (!safeId) return;
  const healthKey = getTransientModelHealthKey(apiKey, safeId);
  if (healthKey) transientModelHealth.delete(healthKey);
  setGeminiModelPreferences({ lastSuccessfulModelId: safeId, activeModelId: safeId }, apiKey);
  recordGeminiModelCompatibility(apiKey, safeId, "verified", {
    reason: "Berhasil menghasilkan respons valid pada API key ini.",
    latencyMs
  });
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

function createDiscoveryCancelError() {
  const err = new Error("Pemeriksaan daftar model dibatalkan oleh pengguna.");
  err.code = "BATCH_CANCELLED";
  err.isCancelled = true;
  err.stopReason = "Dibatalkan oleh pengguna";
  return err;
}

function createDiscoveryTimeoutError(timeoutMs) {
  const sec = Math.max(1, Math.round((Number(timeoutMs) || DEFAULT_DISCOVERY_TIMEOUT_MS) / 1000));
  const err = new Error(`Pemeriksaan daftar model melebihi batas waktu (${sec} detik).`);
  err.code = "AI_REQUEST_TIMEOUT";
  err.stopReason = `Discovery timeout (${sec} detik)`;
  return err;
}

/**
 * Discovers compatible text generation models using GET /v1beta/models with pagination,
 * bounded timeout, and AbortSignal support. Never passes API key in URL query string.
 */
export async function discoverGeminiModels({
  apiKey,
  forceRefresh = false,
  fetchImpl,
  signal,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  ttlMs = MODEL_CATALOG_TTL_MS
} = {}) {
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedKey) {
    const err = new Error("API key is required");
    err.code = "AUTH_ERROR";
    err.isApiKeyError = true;
    throw err;
  }

  if (signal?.aborted) {
    throw createDiscoveryCancelError();
  }

  if (!forceRefresh) {
    const cached = getCachedGeminiModelCatalog(trimmedKey);
    if (cached && cached.models.length > 0) {
      return {
        ...cached,
        fromCache: true,
        discoveryStatus: "CACHE_HIT"
      };
    }
  } else {
    // Explicit refresh clears previous incompatibility markers while keeping verified successes
    clearGeminiModelCompatibilityCache({ keepVerified: true, apiKey: trimmedKey });
  }

  const fetcher = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("Fetch API tidak tersedia untuk memeriksa daftar model.");
  }

  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_DISCOVERY_TIMEOUT_MS);
  const controller = new AbortController();
  let abortReason = null;
  const onExternalAbort = () => {
    abortReason = "cancelled";
    controller.abort();
  };
  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeoutId = setTimeout(() => {
    if (!abortReason) abortReason = "timeout";
    controller.abort();
  }, effectiveTimeoutMs);

  const collected = [];
  let pageToken = "";
  let pageGuard = 0;

  try {
    while (pageGuard < 20) {
      if (signal?.aborted || abortReason === "cancelled") {
        throw createDiscoveryCancelError();
      }
      if (abortReason === "timeout") {
        throw createDiscoveryTimeoutError(effectiveTimeoutMs);
      }
      pageGuard++;
      const url = pageToken
        ? `${GEMINI_API_BASE}/models?pageSize=100&pageToken=${encodeURIComponent(pageToken)}`
        : `${GEMINI_API_BASE}/models?pageSize=100`;

      let response;
      let text;
      try {
        response = await fetcher(url, {
          method: "GET",
          headers: {
            "x-goog-api-key": trimmedKey
          },
          signal: controller.signal
        });
        text = await response.text();
      } catch (networkErr) {
        if (signal?.aborted || abortReason === "cancelled") {
          throw createDiscoveryCancelError();
        }
        if (
          abortReason === "timeout" ||
          networkErr?.name === "AbortError" ||
          networkErr?.name === "TimeoutError" ||
          controller.signal.aborted
        ) {
          throw createDiscoveryTimeoutError(effectiveTimeoutMs);
        }
        const netErr = new Error("Gagal terhubung ke Google Gemini saat memeriksa daftar model.");
        netErr.code = "NETWORK_ERROR";
        throw netErr;
      }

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
  } finally {
    clearTimeout(timeoutId);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }

  const uniqueMap = new Map();
  for (const model of collected) {
    if (model.id && !uniqueMap.has(model.id)) {
      uniqueMap.set(model.id, model);
    }
  }

  const prefs = getGeminiModelPreferences(trimmedKey);
  const compatMap = readCompatMap(trimmedKey);
  const ranked = rankDiscoveredModels(Array.from(uniqueMap.values()), {
    lastSuccessfulModelId: prefs.lastSuccessfulModelId,
    compatMap,
    cooldownMap: getGeminiModelCooldowns(trimmedKey)
  });

  const saved = saveCachedGeminiModelCatalog(trimmedKey, ranked, { ttlMs });
  return {
    ...saved,
    fromCache: false,
    discoveryStatus: "DISCOVERED"
  };
}

/**
 * Ensures a non-expired model catalog is available when persistent storage is present.
 * Runs discovery once when missing or expired; never loops per student.
 */
export async function ensureGeminiModelCatalog({
  apiKey,
  signal,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  forceRefresh = false,
  fetchImpl,
  autoDiscover = true
} = {}) {
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!trimmedKey) return null;

  if (!forceRefresh) {
    const fresh = getCachedGeminiModelCatalog(trimmedKey);
    if (fresh && fresh.models.length > 0) {
      return { ...fresh, fromCache: true, discoveryStatus: "CACHE_HIT" };
    }
  }

  if (autoDiscover === false || !hasPersistentCatalogStorage()) {
    const fallbackCached = getCachedGeminiModelCatalog(trimmedKey, { allowExpired: true });
    if (!fallbackCached) return null;
    return {
      ...fallbackCached,
      fromCache: true,
      discoveryStatus: fallbackCached.isExpired ? "EXPIRED_CACHE" : "CACHE_HIT"
    };
  }

  return discoverGeminiModels({
    apiKey: trimmedKey,
    forceRefresh,
    fetchImpl,
    signal,
    timeoutMs
  });
}

/**
 * Resolves the active Gemini model based on user mode (auto vs manual), compatibility tier,
 * token capacity needs, and available catalog. Never silently falls back to incompatible models.
 */
export function resolveGeminiModel({
  apiKey = "",
  feature = "report",
  catalog = null,
  prefs = null,
  requiresJsonSchema = false,
  requiredInputTokens = 0,
  requiredOutputTokens = 0
} = {}) {
  const resolvedPrefs = prefs || getGeminiModelPreferences(apiKey);
  const resolvedCatalog = catalog || (apiKey ? getCachedGeminiModelCatalog(apiKey) : null);
  const models = Array.isArray(resolvedCatalog?.models) ? resolvedCatalog.models : [];
  const compatMap = apiKey ? readCompatMap(apiKey) : {};

  if (resolvedPrefs.mode === "manual") {
    const manualId = normalizeGeminiModelId(resolvedPrefs.manualModelId || "");
    if (!manualId) {
      return {
        modelId: DEFAULT_GEMINI_MODEL,
        requestedModel: DEFAULT_GEMINI_MODEL,
        mode: "manual",
        isAvailable: false,
        availabilityStatus: "missing_selection",
        compatibilityLevel: "incompatible",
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
        compatibilityLevel: "incompatible",
        availabilityWarning: `Model pilihan manual (${manualId}) tidak tersedia pada daftar model API key ini.`,
        supportsJsonMode: true,
        supportsJsonSchema: true,
        catalogModels: models
      };
    }

    const candidateObj = matched || classifyModelCapabilities({ name: `models/${manualId}` });
    const evalResult = evaluateModelCompatibility(candidateObj, {
      apiKey,
      requiresJsonSchema,
      requiredInputTokens,
      requiredOutputTokens,
      compatMap
    });

    if (!evalResult.compatible) {
      return {
        modelId: manualId,
        requestedModel: manualId,
        mode: "manual",
        isAvailable: false,
        availabilityStatus: "incompatible",
        compatibilityLevel: "incompatible",
        availabilityWarning: `Model pilihan manual (${manualId}) tidak kompatibel: ${evalResult.reason}`,
        supportsJsonMode: Boolean(candidateObj.supportsJsonMode),
        supportsJsonSchema: Boolean(candidateObj.supportsJsonSchema),
        modelInfo: matched || null,
        catalogModels: models
      };
    }

    return {
      modelId: manualId,
      requestedModel: manualId,
      mode: "manual",
      isAvailable: true,
      availabilityStatus: matched ? "available" : "unverified",
      compatibilityLevel: evalResult.level,
      compatibilityReason: evalResult.reason,
      availabilityWarning: null,
      supportsJsonMode: matched ? Boolean(matched.supportsJsonMode) : true,
      supportsJsonSchema: matched ? Boolean(matched.supportsJsonSchema) : true,
      modelInfo: matched || null,
      catalogModels: models
    };
  }

  // Mode: auto
  if (models.length === 0) {
    const fallbackAuto = resolvedPrefs.lastSuccessfulModelId || DEFAULT_GEMINI_MODEL;
    const defaultCompat = compatMap?.[fallbackAuto];
    const defaultCompatApplies =
      defaultCompat?.status === "incompatible" &&
      ((defaultCompat.scope || "all") !== "json_schema" || requiresJsonSchema);
    if (defaultCompatApplies) {
      return {
        modelId: fallbackAuto,
        requestedModel: fallbackAuto,
        mode: "auto",
        isAvailable: false,
        availabilityStatus: "no_compatible_model",
        compatibilityLevel: "incompatible",
        availabilityWarning: defaultCompat.reason || `Model ${fallbackAuto} tidak kompatibel dan belum ada daftar model pengganti. Perbarui daftar model di Pengaturan → AI.`,
        supportsJsonMode: true,
        supportsJsonSchema: true,
        catalogModels: models,
        feature
      };
    }
    const compatLevel = defaultCompat?.status === "verified" ? "verified" : "estimated";
    return {
      modelId: fallbackAuto,
      requestedModel: fallbackAuto,
      mode: "auto",
      isAvailable: true,
      availabilityStatus: "default",
      compatibilityLevel: compatLevel,
      compatibilityReason: compatLevel === "verified" ? "Terverifikasi berhasil pada API key ini." : "Standar awal sebelum daftar model dimuat.",
      availabilityWarning: null,
      supportsJsonMode: true,
      supportsJsonSchema: true,
      catalogModels: models,
      feature
    };
  }

  const annotatedPool = [];
  for (const m of models) {
    const evalResult = evaluateModelCompatibility(m, {
      apiKey,
      requiresJsonSchema,
      requiredInputTokens,
      requiredOutputTokens,
      compatMap
    });
    if (evalResult.compatible) {
      annotatedPool.push({
        model: m,
        compatibilityLevel: evalResult.level,
        compatibilityReason: evalResult.reason
      });
    }
  }

  // NEVER fall back to incompatible models
  if (annotatedPool.length === 0) {
    return {
      modelId: DEFAULT_GEMINI_MODEL,
      requestedModel: DEFAULT_GEMINI_MODEL,
      mode: "auto",
      isAvailable: false,
      availabilityStatus: "no_compatible_model",
      compatibilityLevel: "incompatible",
      availabilityWarning: "Tidak ada model Gemini yang kompatibel dengan format dan kapasitas permintaan ini. Perbarui daftar model atau periksa akses API key Anda di Pengaturan → AI.",
      supportsJsonMode: false,
      supportsJsonSchema: false,
      catalogModels: models,
      feature
    };
  }

  const poolModels = annotatedPool.map((item) => item.model);
  const ranked = rankDiscoveredModels(poolModels, {
    lastSuccessfulModelId: resolvedPrefs.lastSuccessfulModelId,
    compatMap,
    cooldownMap: getGeminiModelCooldowns(apiKey)
  });
  const cooldownMap = getGeminiModelCooldowns(apiKey);
  const healthyRanked = ranked.filter((model) =>
    !cooldownMap[model.id]
  );
  const chosen = healthyRanked[0] || ranked[0] || poolModels[0];

  const chosenEntry = annotatedPool.find((item) => item.model.id === chosen?.id);

  return {
    modelId: chosen?.id || DEFAULT_GEMINI_MODEL,
    requestedModel: chosen?.id || DEFAULT_GEMINI_MODEL,
    mode: "auto",
    isAvailable: Boolean(chosen),
    availabilityStatus: "available",
    compatibilityLevel: chosenEntry?.compatibilityLevel || "estimated",
    compatibilityReason: chosenEntry?.compatibilityReason || "Diperkirakan kompatibel.",
    availabilityWarning: null,
    supportsJsonMode: chosen ? Boolean(chosen.supportsJsonMode) : true,
    supportsJsonSchema: chosen ? Boolean(chosen.supportsJsonSchema) : true,
    modelInfo: chosen || null,
    catalogModels: models,
    feature
  };
}

/**
 * Returns ranked alternative compatible models excluding tried & incompatible models.
 * Strictly returns [] if no compatible models exist (no fallback to incompatible list).
 */
export function getAlternativeModelCandidates({
  apiKey = "",
  excludeModelIds = [],
  catalog = null,
  requiresJsonSchema = false,
  requiredInputTokens = 0,
  requiredOutputTokens = 0
} = {}) {
  const excludeSet = new Set((excludeModelIds || []).map(normalizeGeminiModelId).filter(Boolean));
  const resolvedCatalog = catalog || (apiKey ? getCachedGeminiModelCatalog(apiKey, { allowExpired: true }) : null);
  const models = Array.isArray(resolvedCatalog?.models) ? resolvedCatalog.models : [];
  if (models.length === 0) return [];

  const prefs = getGeminiModelPreferences(apiKey);
  const compatMap = apiKey ? readCompatMap(apiKey) : {};
  const cooldownMap = apiKey ? getGeminiModelCooldowns(apiKey) : {};
  const ranked = rankDiscoveredModels(
    models.filter((m) => !excludeSet.has(m.id)),
    {
      lastSuccessfulModelId: prefs.lastSuccessfulModelId,
      compatMap,
      cooldownMap
    }
  );

  const compatible = [];
  for (const m of ranked) {
    if (cooldownMap[m.id]) continue;
    const evalResult = evaluateModelCompatibility(m, {
      apiKey,
      requiresJsonSchema,
      requiredInputTokens,
      requiredOutputTokens,
      compatMap
    });
    if (evalResult.compatible) {
      compatible.push({
        ...m,
        compatibilityLevel: evalResult.level,
        compatibilityReason: evalResult.reason
      });
    }
  }
  return compatible;
}

/**
 * Re-validates a candidate alternative model before user consent or batch resumption.
 * Refreshes catalog if missing or expired (or when forceRefresh requested).
 */
export async function validateAlternativeModelCandidate({
  apiKey = "",
  modelId = "",
  forceRefresh = false,
  requiresJsonSchema = false,
  requiredInputTokens = 0,
  requiredOutputTokens = 0,
  excludeModelIds = [],
  signal,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  fetchImpl,
  autoDiscover = true
} = {}) {
  const normalizedId = normalizeGeminiModelId(modelId);
  if (!normalizedId) {
    return {
      valid: false,
      model: null,
      compatibilityLevel: "incompatible",
      reason: "Belum ada model alternatif yang dipilih.",
      candidates: []
    };
  }

  let catalog = null;
  try {
    catalog = await ensureGeminiModelCatalog({
      apiKey,
      signal,
      timeoutMs,
      forceRefresh,
      fetchImpl,
      autoDiscover
    });
  } catch (err) {
    if (err?.isCancelled || err?.isApiKeyError) {
      throw err;
    }
    catalog = getCachedGeminiModelCatalog(apiKey, { allowExpired: true });
  }

  const candidates = getAlternativeModelCandidates({
    apiKey,
    excludeModelIds,
    catalog,
    requiresJsonSchema,
    requiredInputTokens,
    requiredOutputTokens
  });

  const matched = candidates.find((c) => c.id === normalizedId);
  if (!matched) {
    const rawMatched = (catalog?.models || []).find((m) => m.id === normalizedId);
    const reason = rawMatched
      ? evaluateModelCompatibility(rawMatched, {
          apiKey,
          requiresJsonSchema,
          requiredInputTokens,
          requiredOutputTokens
        }).reason
      : `Model ${normalizedId} tidak tersedia atau tidak kompatibel untuk permintaan ini.`;
    return {
      valid: false,
      model: null,
      compatibilityLevel: "incompatible",
      reason,
      catalog,
      candidates
    };
  }

  return {
    valid: true,
    model: matched,
    compatibilityLevel: matched.compatibilityLevel || "estimated",
    reason: matched.compatibilityReason || `Model ${matched.id} siap digunakan.`,
    catalog,
    candidates
  };
}

/**
 * Parses Retry-After HTTP header into seconds (number >= 0) or null.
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
 * Distinguishes per-minute rate limits, daily quota exhaustion, billing limits,
 * and unidentified quota limits on HTTP 429.
 */
export function classifyRateLimit({
  httpStatus,
  googleStatus = "",
  googleReason = "",
  googleMessage = "",
  responseText = "",
  retryAfterSeconds = null
} = {}) {
  if (Number(httpStatus) !== 429) {
    return {
      category: "none",
      isQuotaExhausted: false,
      isTemporaryRateLimit: false,
      label: ""
    };
  }

  const combined = `${googleStatus || ""} ${googleReason || ""} ${googleMessage || ""} ${String(responseText || "").slice(0, 700)}`;

  // 1. Billing / inactive plan / limit:0 check
  if (/(plan and billing|billing account|enable billing|\bbilling\b|limit:\s*0)/i.test(combined)) {
    return {
      category: "quota_billing",
      isQuotaExhausted: true,
      isTemporaryRateLimit: false,
      label: "Kuota / Billing Tidak Mencukupi"
    };
  }

  // 2. Explicit daily quota check (RPD / TPD / per day / daily limit)
  if (/(\bper day\b|\bdaily limit\b|requests per day|tokens per day|GenerateRequestsPerDay|\bRPD\b|\bTPD\b|PerDay)/i.test(combined)) {
    return {
      category: "quota_daily_exhausted",
      isQuotaExhausted: true,
      isTemporaryRateLimit: false,
      label: "Kuota Harian Habis"
    };
  }

  // 3. Explicit per-minute rate limit (RPM / TPM)
  if (/(\bper minute\b|requests per minute|tokens per minute|PerMinute|\bRPM\b|\bTPM\b|RATE_LIMIT_EXCEEDED|rate limit exceeded|rateLimitExceeded)/i.test(combined)) {
    return {
      category: "rate_limit_per_minute",
      isQuotaExhausted: false,
      isTemporaryRateLimit: true,
      label: "Batas Permintaan Per Menit (RPM/TPM)"
    };
  }

  // 4. Unidentified quota / generic RESOURCE_EXHAUSTED or "quota exceeded" without clear sub-type
  return {
    category: "quota_unidentified",
    isQuotaExhausted: false,
    isTemporaryRateLimit: true,
    label: "Pembatasan Kuota (Kategori Belum Teridentifikasi)"
  };
}

export function isQuotaExhaustedError(input = {}) {
  return classifyRateLimit(input).isQuotaExhausted;
}

const memoryCooldownMap = new Map();

function readCooldownStore() {
  const storage = getStorage();
  if (!storage || typeof storage.getItem !== "function") return null;
  try {
    const raw = storage.getItem(RATE_LIMIT_COOLDOWN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeCooldownStore(storeObj) {
  const storage = getStorage();
  if (!storage || typeof storage.setItem !== "function") return;
  try {
    storage.setItem(RATE_LIMIT_COOLDOWN_STORAGE_KEY, JSON.stringify(storeObj));
  } catch {
    // Ignore storage errors
  }
}

export function setApiKeyCooldown(apiKey, { retryAfterSeconds, category = "rate_limit_per_minute", reason = "" } = {}, nowMs = Date.now()) {
  const fp = computeApiKeyFingerprint(apiKey);
  const sec = Number(retryAfterSeconds);
  if (!fp || !Number.isFinite(sec) || sec <= 0) return null;

  const cooldownUntilMs = nowMs + Math.round(sec * 1000);
  const entry = {
    keyFingerprint: fp,
    cooldownUntilMs,
    retryAfterSeconds: sec,
    category,
    reason: typeof reason === "string" ? reason.slice(0, 160) : "",
    updatedAt: new Date(nowMs).toISOString()
  };

  memoryCooldownMap.set(fp, entry);
  const store = readCooldownStore();
  if (store) {
    store[fp] = entry;
    writeCooldownStore(store);
  }
  return entry;
}

export function getApiKeyCooldown(apiKey, nowMs = Date.now()) {
  const fp = computeApiKeyFingerprint(apiKey);
  if (!fp) return { active: false, remainingMs: 0, remainingSeconds: 0, cooldownUntilMs: 0, category: "none" };

  let entry = memoryCooldownMap.get(fp) || null;
  if (!entry) {
    const store = readCooldownStore();
    if (store && store[fp]) {
      entry = store[fp];
      memoryCooldownMap.set(fp, entry);
    }
  }

  if (!entry || !Number.isFinite(Number(entry.cooldownUntilMs))) {
    return { active: false, remainingMs: 0, remainingSeconds: 0, cooldownUntilMs: 0, category: "none" };
  }

  const remainingMs = Math.max(0, Number(entry.cooldownUntilMs) - nowMs);
  if (remainingMs <= 0) {
    clearApiKeyCooldown(apiKey);
    return { active: false, remainingMs: 0, remainingSeconds: 0, cooldownUntilMs: 0, category: "none" };
  }

  return {
    active: true,
    cooldownUntilMs: Number(entry.cooldownUntilMs),
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1000),
    retryAfterSeconds: entry.retryAfterSeconds ?? Math.ceil(remainingMs / 1000),
    category: entry.category || "rate_limit_per_minute",
    reason: entry.reason || ""
  };
}

export function clearApiKeyCooldown(apiKey = "") {
  if (apiKey) {
    const fp = computeApiKeyFingerprint(apiKey);
    if (fp) {
      memoryCooldownMap.delete(fp);
      const store = readCooldownStore();
      if (store && fp in store) {
        delete store[fp];
        writeCooldownStore(store);
      }
    }
    return;
  }
  memoryCooldownMap.clear();
  const storage = getStorage();
  if (storage && typeof storage.removeItem === "function") {
    try {
      storage.removeItem(RATE_LIMIT_COOLDOWN_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

/**
 * Enforces an active Retry-After cooldown for the given API key before dispatching a request.
 * Supports abort signals cleanly and emits RATE_LIMIT_COOLDOWN_WAITING status for live countdowns.
 */
export async function waitForApiKeyCooldown({
  apiKey,
  signal,
  onCooldownWaiting,
  maxWaitMs = MAX_INLINE_COOLDOWN_WAIT_MS
} = {}) {
  const status = getApiKeyCooldown(apiKey);
  if (!status.active || status.remainingMs <= 0) {
    return;
  }

  if (signal?.aborted) {
    throw createDiscoveryCancelError();
  }

  if (status.remainingMs > maxWaitMs) {
    const err = new Error(`Batas waktu tunggu Retry-After masih aktif (${status.remainingSeconds} detik lagi).`);
    err.code = status.category === "quota_daily_exhausted" || status.category === "quota_billing"
      ? "QUOTA_EXHAUSTED"
      : "RATE_LIMIT_EXCEEDED";
    err.httpStatus = 429;
    err.status = 429;
    err.retryAfterSeconds = status.remainingSeconds;
    err.rateLimitCategory = status.category;
    err.isQuotaExhausted = status.category === "quota_daily_exhausted" || status.category === "quota_billing";
    throw err;
  }

  if (typeof onCooldownWaiting === "function") {
    onCooldownWaiting({
      cooldownWaitMs: status.remainingMs,
      cooldownUntilMs: status.cooldownUntilMs,
      cooldownStartedAt: new Date().toISOString(),
      retryAfterSeconds: status.remainingSeconds,
      rateLimitCategory: status.category
    });
  }

  await new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createDiscoveryCancelError());
    };

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timerId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, status.remainingMs);
  });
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
