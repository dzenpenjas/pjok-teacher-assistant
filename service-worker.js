const CACHE_NAME = "pjok-teacher-assistant-v65";

const APP_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./src/services/pwa-install-service.js",
  "./vendor/html2pdf.bundle.min.js",
  "./vendor/xlsx.full.min.js",
  "./vendor/supabase-2.120.0.js",
  "./src/config/supabase.js",
  "./src/services/account-auth.js",
  "./src/services/cloud-sync.js",
  "./src/ui/account-screen.js",
  "./src/app.js",
  "./src/styles.css",
  "./src/data/models.js",
  "./src/data/schema.js",
  "./src/data/seed.js",
  "./src/data/session-state.js",
  "./src/data/who-growth-reference-2007.js",
  "./src/data/growth-reference/who2007/bfa-boys.js",
  "./src/data/growth-reference/who2007/bfa-girls.js",
  "./src/data/growth-reference/who2007/hfa-boys.js",
  "./src/data/growth-reference/who2007/hfa-girls.js",
  "./src/data/growth-reference/who2007/wfa-boys.js",
  "./src/data/growth-reference/who2007/wfa-girls.js",
  "./src/storage/backup.js",
  "./src/storage/change-detection.js",
  "./src/storage/indexed-db-storage.js",
  "./src/storage/workspace-backup.js",
  "./src/storage/storage.js",
  "./src/repositories/academic-year-repository.js",
  "./src/repositories/base-repository.js",
  "./src/repositories/attendance-repository.js",
  "./src/repositories/class-repository.js",
  "./src/repositories/note-repository.js",
  "./src/repositories/repository-context.js",
  "./src/repositories/schedule-repository.js",
  "./src/repositories/session-repository.js",
  "./src/repositories/school-repository.js",
  "./src/repositories/semester-repository.js",
  "./src/repositories/student-repository.js",
  "./src/repositories/student-report-repository.js",
  "./src/repositories/tag-repository.js",
  "./src/repositories/teacher-repository.js",
  "./src/repositories/session-activity-repository.js",
  "./src/repositories/assessment-definition-repository.js",
  "./src/repositories/assessment-session-repository.js",
  "./src/repositories/assessment-result-repository.js",
  "./src/repositories/growth-record-repository.js",
  "./src/repositories/observation-repository.js",
  "./src/services/session-manager.js",
  "./src/services/camera-service.js",
  "./src/services/growth-analysis-service.js",
  "./src/services/growth-reference-service.js",
  "./src/services/who-growth-reference-service.js",
  "./src/services/rubric-ai-service.js",
  "./src/services/report-ai-service.js",
  "./src/services/gemini-api-key-storage.js",
  "./src/services/gemini-model-service.js",
  "./src/services/ai-request-queue.js",
  "./src/services/ai-diagnostic-service.js",
  "./src/services/assessment-package-service.js",
  "./src/services/assessment-xlsx-adapter.js",
  "./src/services/student-xlsx-adapter.js",
  "./src/services/report-score-xlsx-adapter.js",
  "./src/services/growth-xlsx-adapter.js",
  "./src/services/xlsx-runtime.js",
  "./src/ui/form-controls.js",
  "./src/ui/feedback.js",
  "./src/ui/first-run-setup.js",
  "./src/ui/classes-screen.js",
  "./src/ui/report-detail-controls.js",
  "./src/ui/report-pdf-layout.js",
  "./src/services/batch-report-selection.js",
  "./src/ui/final-report-page-builder.js",
  "./src/ui/students-screen.js",
  "./src/ui/settings-screen.js",
  "./src/ui/master-data-screen.js",
  "./src/ui/navigation.js",
  "./src/ui/screens.js",
  "./src/ui/icons.js",
  "./src/ui/assessment-import-modal.js",
  "./src/ui/student-detail-modal.js",
  "./src/ui/student-avatar.js",
  "./src/ui/student-photo-field.js",
  "./src/ui/camera-modal.js",
  "./src/session/session-screen.js",
  "./src/session/attendance-panel.js",
  "./src/session/activity-panel.js",
  "./src/session/assessment-panel.js",
  "./src/session/summary-panel.js",
  "./src/utils/date-utils.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) =>
      Promise.all(
        cacheNames
          .filter((cacheName) =>
            cacheName.startsWith("pjok-teacher-assistant-") && cacheName !== CACHE_NAME
          )
          .map((cacheName) => caches.delete(cacheName))
      )
    ).then(() => self.clients.claim())
  );
});

function shouldBypassCacheForRequest(request) {
  if (!request || request.method !== "GET") {
    return true;
  }

  let requestUrl;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return true;
  }

  if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") {
    return true;
  }

  const host = requestUrl.hostname.toLowerCase();
  if (
    host === "generativelanguage.googleapis.com" ||
    host.endsWith(".supabase.co") ||
    host.endsWith(".supabase.in") ||
    host.endsWith(".supabase.net") ||
    host === "accounts.google.com" ||
    host === "oauth2.googleapis.com"
  ) {
    return true;
  }

  const expectedOrigin =
    (typeof self !== "undefined" && self.location && self.location.origin) ||
    (typeof self !== "undefined" && self.registration?.scope
      ? new URL(self.registration.scope).origin
      : null);

  if (expectedOrigin && requestUrl.origin !== expectedOrigin) {
    return true;
  }

  const scopeUrl = typeof self !== "undefined" && self.registration?.scope ? self.registration.scope : null;
  if (scopeUrl) {
    const scopePrefix = scopeUrl.endsWith("/") ? scopeUrl : `${scopeUrl}/`;
    const scopeBaseNoSlash = scopePrefix.slice(0, -1);
    if (requestUrl.href !== scopeBaseNoSlash && !requestUrl.href.startsWith(scopePrefix)) {
      return true;
    }
  }

  const pathLower = requestUrl.pathname.toLowerCase();
  if (requestUrl.searchParams.has("recovery") || requestUrl.searchParams.has("code")) return true;
  if (
    pathLower.startsWith("/api/") ||
    pathLower.includes("/api/") ||
    pathLower.includes("/auth/") ||
    pathLower.includes("/oauth") ||
    pathLower.includes("/supabase/")
  ) {
    return true;
  }

  return false;
}

self.addEventListener("fetch", (event) => {
  if (shouldBypassCacheForRequest(event.request)) {
    return;
  }

  // Network-First, falling back to Cache (strictly same-origin app shell & static assets)
  const isNavigation = event.request.mode === "navigate";
  const isUnexpectedHtml = (response) =>
    !isNavigation && response.headers.get("content-type")?.includes("text/html");

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (isUnexpectedHtml(networkResponse)) {
          throw new Error("HTML received for an asset request");
        }
        // Cache the successful same-origin static/navigation response for offline availability
        if (networkResponse && networkResponse.status === 200) {
          const responseClone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        // If network request fails, fall back to cached copy
        return caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse && !isUnexpectedHtml(cachedResponse)) {
            return cachedResponse;
          }
          return isNavigation ? caches.match("./index.html") : Response.error();
        });
      })
  );
});
