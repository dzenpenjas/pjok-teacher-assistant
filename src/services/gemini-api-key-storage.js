import {
  clearGeminiModelCatalogCache,
  clearGeminiModelCompatibilityCache,
  clearApiKeyCooldown,
  setGeminiModelPreferences
} from "./gemini-model-service.js";

export const GEMINI_API_KEY_STORAGE_KEY = "pjok_gemini_api_key";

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

export function getGeminiApiKey() {
  const storage = getStorage();
  if (!storage || typeof storage.getItem !== "function") {
    return "";
  }
  try {
    const raw = storage.getItem(GEMINI_API_KEY_STORAGE_KEY);
    return typeof raw === "string" ? raw.trim() : "";
  } catch {
    return "";
  }
}

export function setGeminiApiKey(apiKey) {
  if (typeof apiKey !== "string") {
    return false;
  }
  const trimmed = apiKey.trim();
  if (!trimmed) {
    return false;
  }
  const storage = getStorage();
  if (!storage || typeof storage.setItem !== "function") {
    return false;
  }
  try {
    const previousKey = getGeminiApiKey();
    storage.setItem(GEMINI_API_KEY_STORAGE_KEY, trimmed);
    if (previousKey !== trimmed) {
      clearGeminiModelCatalogCache();
      clearGeminiModelCompatibilityCache();
      if (previousKey) {
        clearApiKeyCooldown(previousKey);
      }
      setGeminiModelPreferences({ lastSuccessfulModelId: "", activeModelId: "" }, trimmed);
    }
    return true;
  } catch {
    return false;
  }
}

export function removeGeminiApiKey() {
  const storage = getStorage();
  if (!storage || typeof storage.removeItem !== "function") {
    return false;
  }
  try {
    const previousKey = getGeminiApiKey();
    storage.removeItem(GEMINI_API_KEY_STORAGE_KEY);
    clearGeminiModelCatalogCache();
    clearGeminiModelCompatibilityCache();
    clearApiKeyCooldown(previousKey || "");
    setGeminiModelPreferences({ lastSuccessfulModelId: "", activeModelId: "" }, "");
    return true;
  } catch {
    return false;
  }
}
